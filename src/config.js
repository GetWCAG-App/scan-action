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
  return [...new Set(pages.length ? pages : ["/"])];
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
    apiUrl: parseHttpUrl(env.GETWCAG_API_URL || "https://api.getwcag.com", "api-url")
      .toString()
      .replace(/\/$/, ""),
    pages: parsePages(env.GETWCAG_PAGES),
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

module.exports = { ConfigError, readConfig, parsePages, parseHeaders, shouldFail, IMPACT_RANK };
