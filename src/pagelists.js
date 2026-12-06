const { compileExclude } = require("./discover");

const MAX_RULES = 50;

/** Paths from GetWCAG's response, cleaned the same way as the workflow's. */
function cleanList(raw, { wildcard }) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const path = item.trim();
    if (!path.startsWith("/") || path.startsWith("//") || path.length > 300 || /[\s\\]/.test(path)) continue;
    if (!wildcard && path.includes("*")) continue;
    seen.add(path);
    if (seen.size >= MAX_RULES) break;
  }
  return [...seen];
}

/**
 * Combines the page lists set in GetWCAG (project settings, CI checks) with
 * the workflow's pages and exclude. Both apply; neither replaces the other.
 * A page on either "never" list is never checked, even when it's pinned.
 */
function mergePageLists({ pages = [], exclude = [] }, remote = {}) {
  const always = cleanList(remote.alwaysPages, { wildcard: false });
  const never = cleanList(remote.neverPages, { wildcard: true });
  const allExclude = [...new Set([...exclude, ...never])];
  const excluded = compileExclude(allExclude);
  const isExcluded = (path) => excluded.some((pattern) => pattern.test(path));
  const pinned = [...new Set([...pages, ...always])].filter((path) => !isExcluded(path));
  return {
    pages: pinned,
    exclude: allExclude,
    fromApp: { always: always.length, never: never.length },
  };
}

module.exports = { mergePageLists };
