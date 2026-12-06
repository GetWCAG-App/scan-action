const IMPACT_RANK = { minor: 1, moderate: 2, serious: 3, critical: 4 };
const FAIL_ON_VALUES = ["critical", "serious", "moderate", "minor", "none"];

class ConfigError extends Error {}

const truthy = (value) => /^(true|1|yes)$/i.test(String(value ?? "").trim());

function parsePages(raw) {
  const pages = String(raw ?? "")
    .split(/[\n,]/)
    .map((page) => page.trim())
    .filter(Boolean)
    .map((page) => (page.startsWith("/") ? page : `/${page}`));
  return [...new Set(pages)];
}

const MAX_IGNORE = 30;

/**
 * "#cookie, .chat" or one per line -> ["#cookie", ".chat"]. Commas inside
 * (), [] or quotes belong to the selector, like :is(a, b) or [data-x="a,b"].
 */
function parseIgnore(raw) {
  const selectors = [];
  for (const line of String(raw ?? "").split("\n")) {
    let depth = 0;
    let quote = null;
    let current = "";
    for (const ch of line) {
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "(" || ch === "[") depth++;
      else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        selectors.push(current);
        current = "";
        continue;
      }
      current += ch;
    }
    selectors.push(current);
  }
  const clean = [...new Set(selectors.map((s) => s.trim()).filter(Boolean))];
  if (clean.length > MAX_IGNORE) throw new ConfigError(`ignore can list up to ${MAX_IGNORE} selectors`);
  for (const selector of clean) {
    if (selector.length > 300) throw new ConfigError(`ignore: "${selector.slice(0, 40)}…" is too long`);
  }
  return clean;
}

/** "Name: value" lines -> { name: value }. Values can contain ":". */
function parseHeaders(raw) {
  const headers = {};
  for (const line of String(raw ?? "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf(":");
    if (index < 1) throw new ConfigError(`headers: "${trimmed.split(":")[0]}" needs the form "Name: value"`);
    const name = trimmed.slice(0, index).trim();
    if (!/^[A-Za-z0-9-]+$/.test(name)) throw new ConfigError(`headers: "${name}" isn't a valid header name`);
    headers[name.toLowerCase()] = trimmed.slice(index + 1).trim();
  }
  return headers;
}

function parseHttpUrl(value, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${name} must be a full URL, like https://staging.example.com`);
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new ConfigError(`${name} must start with http:// or https://`);
  }
  return url;
}

function parsePerTemplate(raw) {
  const value = Number(String(raw ?? "").trim() || 2);
  if (!Number.isInteger(value) || value < 1 || value > 10) {
    throw new ConfigError("per-template must be a whole number from 1 to 10");
  }
  return value;
}

/** The key may only travel over HTTPS. Plain HTTP is allowed for a local test API only. */
function parseApiUrl(value) {
  const url = parseHttpUrl(value, "api-url");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== "https:" && !local)) {
    throw new ConfigError("api-url must use https, so your key isn't sent unencrypted.");
  }
  return url;
}

function readConfig(env = process.env) {
  const failOn = String(env.GETWCAG_FAIL_ON || "serious").trim().toLowerCase();
  if (!FAIL_ON_VALUES.includes(failOn)) {
    throw new ConfigError(`fail-on must be one of: ${FAIL_ON_VALUES.join(", ")}`);
  }

  const start = String(env.GETWCAG_START || "").trim();
  const rawUrl = String(env.GETWCAG_URL || "").trim();
  const waitFor = String(env.GETWCAG_WAIT_FOR || "http://localhost:3000").trim();
  // With url: scan that site, keeping its path so sites under a sub path work.
  // Without it: scan the app at wait-for (from start, or one an earlier step
  // started). Only its origin is the base: wait-for can be a page like
  // http://localhost:3000/en, and the paths in pages are from the site root.
  const base = rawUrl
    ? parseHttpUrl(rawUrl, "url")
    : new URL(parseHttpUrl(waitFor, "wait-for").origin);

  const waitTimeout = Number(env.GETWCAG_WAIT_TIMEOUT || 120);
  if (!Number.isFinite(waitTimeout) || waitTimeout < 1 || waitTimeout > 1800) {
    throw new ConfigError("wait-timeout must be a number of seconds between 1 and 1800");
  }

  return {
    apiKey: String(env.GETWCAG_API_KEY || "").trim(),
    apiUrl: parseApiUrl(env.GETWCAG_API_URL || "https://api.getwcag.com")
      .toString()
      .replace(/\/$/, ""),
    // Pinned pages are always checked. With discover on (the default), the
    // action finds the rest itself; with it off and nothing pinned, just "/".
    pages: parsePages(env.GETWCAG_PAGES),
    discover: !["false", "0", "no", "off"].includes(String(env.GETWCAG_DISCOVER ?? "true").trim().toLowerCase()),
    exclude: parsePages(env.GETWCAG_EXCLUDE),
    // Elements never checked, like a third-party cookie banner or chat widget.
    ignore: parseIgnore(env.GETWCAG_IGNORE),
    perTemplate: parsePerTemplate(env.GETWCAG_PER_TEMPLATE),
    // Leave all page text out of what's sent, for pages with personal data.
    hideText: ["true", "1", "yes", "on"].includes(String(env.GETWCAG_HIDE_TEXT ?? "").trim().toLowerCase()),
    // Base URL without a trailing slash, so sites under a sub path work: https://x.com/app + /pricing
    baseUrl: base.toString().replace(/\/$/, ""),
    origin: base.origin,
    start,
    waitFor: start || !rawUrl ? parseHttpUrl(waitFor, "wait-for").toString() : null,
    waitTimeoutMs: waitTimeout * 1000,
    failOn,
    headers: parseHeaders(env.GETWCAG_HEADERS),
    comment: truthy(env.GETWCAG_COMMENT ?? "true"),
    failOnError: truthy(env.GETWCAG_FAIL_ON_ERROR),
    githubToken: String(env.GETWCAG_GITHUB_TOKEN || "").trim(),
  };
}

/** True when new issues at or above the fail-on level were found. */
function shouldFail(newByImpact, failOn) {
  if (failOn === "none") return false;
  const threshold = IMPACT_RANK[failOn];
  return Object.entries(newByImpact || {}).some(
    ([impact, count]) => (IMPACT_RANK[impact] || 0) >= threshold && Number(count) > 0,
  );
}

module.exports = { ConfigError, readConfig, parsePages, parseHeaders, parseIgnore, shouldFail, IMPACT_RANK };
