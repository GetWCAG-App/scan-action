const { execFileSync } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");
const { AxeBuilder } = require("@axe-core/playwright");
const { redactHtml, redactSelector, redactText } = require("./redact");

// getWCAG decides which issues are the same (fingerprints v2): the action
// sends cleaned axe results and nothing else.
const RESULT_VERSION = "v2";
const MAX_ELEMENTS_PER_PAGE = 2000;

/**
 * Same rules and viewport as the getWCAG cloud scanner, so fingerprints
 * match what customers see in the app.
 */
const AXE_WCAG_TAGS = [
  "wcag2a",
  "wcag2aa",
  "wcag2aaa",
  "wcag21a",
  "wcag21aa",
  "wcag22aa",
  "best-practice",
];
const AXE_OPTIONS = { iframes: true, resultTypes: ["violations"] };
const VIEWPORT = { width: 1280, height: 720 };
const NAVIGATION_TIMEOUT_MS = 60000;
const AXE_TIMEOUT_MS = 90000;
const IMPACT_RANK = { minor: 1, moderate: 2, serious: 3, critical: 4 };

/** Uses the Chrome that GitHub runners already have; downloads Chromium only if it's missing. */
async function launchBrowser(log = console.log) {
  try {
    return await chromium.launch({ channel: "chrome", headless: true });
  } catch {
    log("Chrome not found on this runner, installing Chromium (one time per job)...");
    const cli = path.join(path.dirname(require.resolve("playwright-core/package.json")), "cli.js");
    execFileSync(process.execPath, [cli, "install", "--with-deps", "chromium"], {
      stdio: "inherit",
    });
    return chromium.launch({ headless: true });
  }
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const isTransient = (error) =>
  /Execution context was destroyed|Cannot find context|Frame was detached|timed out/i.test(
    error?.message || "",
  );

async function runAxe(page, ignore = []) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const builder = new AxeBuilder({ page }).withTags(AXE_WCAG_TAGS).options(AXE_OPTIONS);
      for (const selector of ignore) builder.exclude(selector);
      return await withTimeout(builder.analyze(), AXE_TIMEOUT_MS, "Accessibility check timed out");
    } catch (error) {
      lastError = error;
      if (!isTransient(error)) throw error;
      await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(800).catch(() => {});
    }
  }
  throw lastError;
}

/**
 * What's sent to getWCAG for a page: each failing rule with its elements,
 * cleaned of values, tokens, emails and long numbers. Identical elements are
 * sent once with a count, worst impact first, at most 2,000 per page.
 */
function cleanResults(violations, { hideText = false } = {}) {
  const ordered = [...violations].sort(
    (a, b) => (IMPACT_RANK[b.impact] || 0) - (IMPACT_RANK[a.impact] || 0),
  );
  let elements = 0;
  const out = [];
  for (const violation of ordered) {
    const nodes = new Map();
    for (const node of violation.nodes) {
      const html = redactHtml(String(node.html ?? "").slice(0, 4000), { hideText }).slice(0, 300);
      const target = redactSelector([].concat(node.target ?? []).flat(Infinity).join(" ")).slice(0, 300);
      const key = `${html}\u0000${target}`;
      const existing = nodes.get(key);
      if (existing) {
        existing.count += 1;
        continue;
      }
      if (elements >= MAX_ELEMENTS_PER_PAGE) continue;
      elements += 1;
      nodes.set(key, {
        html,
        target,
        failureSummary: redactText(node.failureSummary).slice(0, 400),
        count: 1,
      });
    }
    if (nodes.size === 0) continue;
    out.push({
      id: violation.id,
      impact: violation.impact || "minor",
      help: violation.help,
      helpUrl: violation.helpUrl,
      tags: violation.tags,
      nodes: [...nodes.values()],
    });
  }
  return { violations: out, elements };
}

/**
 * Opens a page in the browser and returns the links it shows, for sites that
 * build their pages with JavaScript (their HTML alone has no links).
 */
async function renderLinks(browser, url, { origin, headers = {} } = {}) {
  const context = await browser.newContext({ viewport: VIEWPORT });
  try {
    await sendHeadersToSiteOnly(context, origin, headers);
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: "load", timeout: 30000 });
    const status = response?.status() ?? 0;
    if (status >= 400 || new URL(page.url()).origin !== origin) return { ok: false };
    await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
    const links = await page.evaluate(() =>
      Array.from(document.querySelectorAll("a[href]"), (a) => a.href).slice(0, 2000),
    );
    return { ok: true, finalUrl: page.url(), links };
  } catch {
    return { ok: false };
  } finally {
    await context.close().catch(() => {});
  }
}

/** Extra headers (like a preview bypass secret) go to the site itself, never to third parties. */
async function sendHeadersToSiteOnly(context, origin, headers) {
  if (Object.keys(headers).length === 0) return;
  await context.route("**/*", (route) => {
    const request = route.request();
    let sameOrigin = false;
    try {
      sameOrigin = new URL(request.url()).origin === origin;
    } catch {
      sameOrigin = false;
    }
    return sameOrigin ? route.continue({ headers: { ...request.headers(), ...headers } }) : route.continue();
  });
}

/**
 * Scans one page and returns what the API needs: every fingerprint with its
 * impact, plus details for the top issues.
 */
/**
 * How many elements each ignore selector matches on the page. A selector the
 * browser can't parse is reported, not used: axe would fail the whole page.
 */
async function countIgnored(page, ignore) {
  if (!ignore.length) return { valid: [], invalid: [], elements: 0 };
  const counts = await page.evaluate((selectors) =>
    selectors.map((s) => {
      try {
        return document.querySelectorAll(s).length;
      } catch {
        return -1;
      }
    }),
  ignore);
  return {
    valid: ignore.filter((_, i) => counts[i] >= 0),
    invalid: ignore.filter((_, i) => counts[i] < 0),
    elements: counts.filter((n) => n > 0).reduce((sum, n) => sum + n, 0),
  };
}

async function scanPage(browser, url, { origin, headers = {}, hideText = false, ignore = [] } = {}) {
  const context = await browser.newContext({ viewport: VIEWPORT });
  try {
    await sendHeadersToSiteOnly(context, origin, headers);

    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: "load", timeout: NAVIGATION_TIMEOUT_MS });
    const status = response?.status() ?? 0;
    if (status >= 400) throw new Error(`The page answered with HTTP ${status}`);
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});

    const ignored = await countIgnored(page, ignore);
    const results = await runAxe(page, ignored.valid);
    const report = {
      violationsByCategory: results.violations.map((violation) => ({
        id: violation.id,
        help: violation.help,
        helpUrl: violation.helpUrl,
        impact: violation.impact,
        tags: violation.tags,
        nodes: violation.nodes.map((node) => ({
          html: node.html,
          target: node.target,
          failureSummary: node.failureSummary,
        })),
      })),
    };

    return {
      fingerprintVersion: RESULT_VERSION,
      ...cleanResults(report.violationsByCategory, { hideText }),
      ignored: { elements: ignored.elements, invalid: ignored.invalid },
    };
  } finally {
    await context.close().catch(() => {});
  }
}

/** Runs fn over items with a small concurrency limit. */
async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

module.exports = { launchBrowser, scanPage, renderLinks, mapPool, cleanResults, AXE_WCAG_TAGS, RESULT_VERSION };
