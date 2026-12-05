/**
 * Issue fingerprints: one stable key per "this rule fails on this piece of
 * code", so the same component (header, footer, cookie banner...) found on
 * many pages becomes a single issue.
 *
 *   key = `${ruleId}__${first 12 hex of sha1(version | html | selector)}`
 *
 * The element's HTML and CSS selector are normalised first so values that
 * change from page to page (generated ids/classes, query strings, numbers in
 * URLs, inner text) don't split one component into many issues.
 */
const crypto = require("crypto");

// Bump when the normalisation rules change, so new scans don't silently mix
// with fingerprints made under the old rules.
const FINGERPRINT_VERSION = "v1";

const MAX_ISSUES_PER_PAGE = 100;
const MAX_HTML_LENGTH = 300;
const MAX_SUMMARY_LENGTH = 400;
const MAX_NODE_INDEXES = 500;

const DROP_ATTRIBUTE =
  /^(style|nonce|srcset|sizes|integrity|data-[\w.:-]+|csrf[\w-]*|_token|aria-describedby|aria-labelledby|aria-controls|aria-owns|for)$/i;
const LINK_ATTRIBUTE = /^(href|action|formaction)$/i;
const ASSET_ATTRIBUTE = /^(src|poster|data)$/i;
// CSS-in-JS / CSS-module class names: css-1x2y3z, sc-abc12, jsx-123, svelte-xyz, Foo_bar__a1B2c
const GENERATED_CLASS =
  /^(css|sc|jsx|emotion|svelte|tw)-[\w-]+$|__[\w-]*\d[\w-]*$|^[a-z]{1,3}\d[\w-]{3,}$/i;
const IMPACT_RANK = { critical: 4, serious: 3, moderate: 2, minor: 1 };

const truncate = (value, max) => {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const stripUrl = (value) =>
  String(value)
    .trim()
    .split(/[?#]/)[0]
    .replace(/^https?:\/\/[^/]+/i, "");

/** Assets keep their file name (it identifies the component): /a/#/#/logo.svg */
const normalizeAssetUrl = (value) =>
  stripUrl(value)
    .replace(/[a-f0-9]{8,}/gi, "*")
    .replace(/\d+/g, "#");

/** Links keep only their first folder: /products/red-chair-12 -> /products/* */
const normalizeLinkUrl = (value) => {
  const raw = String(value).trim();
  if (/^(mailto|tel|javascript):/i.test(raw)) return `${raw.split(":")[0]}:`;
  if (/^#/.test(raw)) return "#";
  const external = /^https?:\/\//i.test(raw) && !raw.startsWith("/");
  const segments = stripUrl(raw).split("/").filter(Boolean);
  const shape = segments.length
    ? `/${segments[0].replace(/\d+/g, "#")}${segments.length > 1 ? "/*" : ""}`
    : "/";
  return external ? `external:${shape}` : shape;
};

const parseAttributes = (source) => {
  const attributes = [];
  const pattern = /([^\s=\/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;
  let match;
  while ((match = pattern.exec(source))) {
    attributes.push([match[1], match[2] ?? match[3] ?? match[4] ?? ""]);
  }
  return attributes;
};

/** Normalised opening tag of the failing element. */
function normalizeHtml(html) {
  const opening = String(html ?? "").match(/^\s*<\s*([a-z][\w:-]*)([^>]*)>?/i);
  if (!opening) return "";
  const tag = opening[1].toLowerCase();

  const kept = parseAttributes(opening[2])
    .map(([name, value]) => [name.toLowerCase(), value])
    .filter(([name, value]) => {
      if (DROP_ATTRIBUTE.test(name)) return false;
      if (name === "id" && /\d/.test(value)) return false; // generated ids
      return true;
    })
    .map(([name, value]) => {
      if (name === "class") {
        const classes = value
          .split(/\s+/)
          .filter((c) => c && !GENERATED_CLASS.test(c))
          .sort();
        return `class="${classes.join(" ")}"`;
      }
      if (LINK_ATTRIBUTE.test(name)) return `${name}="${normalizeLinkUrl(value)}"`;
      if (ASSET_ATTRIBUTE.test(name)) return `${name}="${normalizeAssetUrl(value)}"`;
      // Free text (alt, title, aria-label, value, placeholder) varies per page.
      if (/^(alt|title|aria-label|value|placeholder|content)$/.test(name)) {
        return `${name}="${value ? "…" : ""}"`;
      }
      return `${name}="${value.replace(/\d+/g, "#")}"`;
    })
    .sort();

  return `<${tag}${kept.length ? ` ${kept.join(" ")}` : ""}>`;
}

/** Normalised CSS selector (axe `target`), without positions and generated ids. */
function normalizeSelector(target) {
  return []
    .concat(target ?? [])
    .flat(Infinity)
    .map(String)
    .join(" ")
    .replace(/:nth-(child|of-type|last-child|last-of-type)\([^)]*\)/g, "")
    .replace(/#[\w-]*\d[\w-]*/g, "")
    .replace(/\.(?:css|sc|jsx|svelte)-[\w-]+/g, "")
    .replace(/\[[^\]]*\d[^\]]*\]/g, "")
    .replace(/\s*>\s*/g, " > ")
    .replace(/(^|\s)>\s*(?=>|$)/g, "$1")
    .replace(/^\s*>\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function issueFingerprint(ruleId, node) {
  const basis = `${FINGERPRINT_VERSION}|${normalizeHtml(node?.html)}|${normalizeSelector(node?.target)}`;
  const hash = crypto.createHash("sha1").update(basis).digest("hex").slice(0, 12);
  return `${ruleId}__${hash}`;
}

/** axe tags like "wcag111" / "wcag1410" -> "1.1.1" / "1.4.10". */
const wcagCriteria = (tags = []) =>
  [
    ...new Set(
      tags
        .map((tag) => String(tag).match(/^wcag(\d)(\d)(\d+)$/))
        .filter(Boolean)
        .map(([, a, b, c]) => `${a}.${b}.${c}`),
    ),
  ];

/**
 * Build the PageIssues document for one scanned page from its report.
 * Same-key elements on a page are counted once with their occurrence count.
 */
function buildPageIssues(report, url) {
  const byKey = new Map();

  for (const violation of report?.violationsByCategory || []) {
    const criteria = wcagCriteria(violation.tags);
    // axe category, e.g. "cat.color", for grouping issues by category.
    const category =
      (violation.tags || []).find((tag) => String(tag).startsWith("cat.")) || null;
    (violation.nodes || []).forEach((node, nodeIndex) => {
      const key = issueFingerprint(violation.id, node);
      const existing = byKey.get(key);
      if (existing) {
        existing.count += 1;
        if (existing.nodeIndexes.length < MAX_NODE_INDEXES) {
          existing.nodeIndexes.push(nodeIndex);
        }
        return;
      }
      byKey.set(key, {
        key,
        ruleId: violation.id,
        impact: violation.impact || "minor",
        help: truncate(violation.help, 200),
        helpUrl: violation.helpUrl || "",
        wcag: criteria,
        category,
        html: truncate(node.html, MAX_HTML_LENGTH),
        target: truncate([].concat(node.target ?? []).flat(Infinity).join(" "), 300),
        failureSummary: truncate(node.failureSummary, MAX_SUMMARY_LENGTH),
        count: 1,
        // Position of each occurrence in this rule's nodes on the page report.
        // The page report's issue id is built from it (`${ruleId}-node-${i}`),
        // so a group status can be applied to every page.
        nodeIndexes: [nodeIndex],
      });
    });
  }

  const all = [...byKey.values()].sort(
    (a, b) =>
      (IMPACT_RANK[b.impact] || 0) - (IMPACT_RANK[a.impact] || 0) ||
      b.count - a.count,
  );
  const issues = all.slice(0, MAX_ISSUES_PER_PAGE);

  return {
    url,
    fingerprintVersion: FINGERPRINT_VERSION,
    keys: issues.map((issue) => issue.key),
    issues,
    totalIssues: all.length,
    truncated: all.length > issues.length,
  };
}

module.exports = {
  FINGERPRINT_VERSION,
  issueFingerprint,
  buildPageIssues,
  normalizeHtml,
  normalizeSelector,
  wcagCriteria,
};
