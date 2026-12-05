const { execFileSync } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");
const { AxeBuilder } = require("@axe-core/playwright");
const { buildPageIssues, issueFingerprint } = require("./issueFingerprint");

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

async function runAxe(page) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const builder = new AxeBuilder({ page }).withTags(AXE_WCAG_TAGS).options(AXE_OPTIONS);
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
 * Scans one page and returns what the API needs: every fingerprint with its
 * impact, plus details for the top issues.
 */
async function scanPage(browser, url, { origin, headers = {} } = {}) {
  const context = await browser.newContext({ viewport: VIEWPORT });
  try {
    if (Object.keys(headers).length > 0) {
      // Extra headers (like a preview bypass secret) only go to the site itself,
      // never to analytics, CDNs or other third parties the page loads.
      await context.route("**/*", (route) => {
        const request = route.request();
        let sameOrigin = false;
        try {
          sameOrigin = new URL(request.url()).origin === origin;
        } catch {
          sameOrigin = false;
        }
        return sameOrigin
          ? route.continue({ headers: { ...request.headers(), ...headers } })
          : route.continue();
      });
    }

    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: "load", timeout: NAVIGATION_TIMEOUT_MS });
    const status = response?.status() ?? 0;
    if (status >= 400) throw new Error(`The page answered with HTTP ${status}`);
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});

    const results = await runAxe(page);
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

    const impacts = {};
    for (const violation of report.violationsByCategory) {
      const impact = violation.impact || "minor";
      for (const node of violation.nodes) {
        const key = issueFingerprint(violation.id, node);
        if ((IMPACT_RANK[impact] || 0) > (IMPACT_RANK[impacts[key]] || 0)) impacts[key] = impact;
      }
    }

    const pageIssues = buildPageIssues(report, url);
    return {
      fingerprintVersion: pageIssues.fingerprintVersion,
      impacts,
      issues: pageIssues.issues.map(({ nodeIndexes, category, ...issue }) => issue),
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

module.exports = { launchBrowser, scanPage, mapPool, AXE_WCAG_TAGS };
