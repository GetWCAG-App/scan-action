const zlib = require("zlib");

/**
 * Finds the pages to check on the site running in CI, so customers don't
 * have to keep a list up to date.
 *
 * 1. Collect paths from the site's sitemaps. When those give too few pages
 *    that work in this copy of the site, follow links from the home page, two
 *    levels deep. When the plain HTML has no links (an app rendered in the
 *    browser), follow the links a real browser sees instead.
 * 2. Group them by kind of page: /product/oak-chair and /product/sofa are the
 *    same template, so a couple of them stand in for all of them.
 * 3. Order them so the first pages cover as many kinds as possible. The plan's
 *    pages-per-run limit then keeps the most useful ones.
 *
 * Only GET requests, only to the site itself, never links that change state.
 */

const SITEMAP_LOCATIONS = ["/sitemap.xml", "/sitemap_index.xml", "/sitemap-index.xml", "/wp-sitemap.xml", "/sitemap.xml.gz"];
const MAX_SITEMAPS = 15;
const MAX_SITEMAP_URLS = 5000;
const MAX_CRAWL_PAGES = 60;
const MAX_RENDERED_PAGES = 25;
const MAX_CRAWL_DEPTH = 2;
const MAX_CANDIDATES = 500;
const ENOUGH_PAGES = 5;
const REQUEST_TIMEOUT_MS = 10000;
const MAX_BODY_BYTES = 10_000_000;
const CONCURRENCY = 6;

// Never followed or checked: links that change state or aren't pages.
const UNSAFE_PATH =
  /(^|[/_-])(log-?out|sign-?out|log-?off|delete|destroy|remove|unsubscribe|deactivate|cancel-account|reset-password)([/_.-]|$)/i;
const NOT_A_PAGE =
  /\.(pdf|zip|gz|rar|7z|tar|png|jpe?g|gif|svg|webp|avif|ico|bmp|tiff?|heic|xml|json|txt|csv|tsv|xlsx?|docx?|pptx?|odt|ods|rtf|epub|mp[34]|m4[av]|wav|ogg|flac|mov|avi|mkv|webm|woff2?|ttf|otf|eot|css|js|mjs|map|rss|atom|ics|vcf|apk|dmg|exe|msi|deb|rpm|iso)$/i;
// "en", "sv", "en-US", "pt-br": a language prefix, not a section.
const LOCALE = /^[a-z]{2}(?:[-_][a-z]{2,4})?$/i;
// Segments that are an id rather than a name: 123, 5f2a9c..., uuids, @user.
const DYNAMIC_SEGMENT = /^(\d+|[a-f0-9]{8,}|[0-9a-f]{8}-[0-9a-f-]{27,}|@.+)$/i;

function decodeEntities(value) {
  return String(value)
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&#x2f;/gi, "/");
}

/**
 * Path of a page on the site, relative to the base, or null when it's not a
 * page to check. `hosts` are other addresses of the same site (its production
 * domain, used in sitemaps and absolute links). `file` allows sitemap files.
 */
function toPath(raw, base, { from = base.href, hosts = null, anyHost = false, file = false } = {}) {
  let url;
  try {
    url = new URL(decodeEntities(String(raw).trim()), from);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const sameSite =
    url.origin === base.origin || anyHost || Boolean(hosts && hosts.has(url.hostname.replace(/^www\./, "")));
  if (!sameSite) return null;
  let path = url.pathname || "/";
  const root = base.pathname.replace(/\/+$/, "");
  if (root && !(path === root || path.startsWith(`${root}/`))) return null;
  if (root) path = path.slice(root.length) || "/";
  path = path.replace(/\/{2,}/g, "/");
  if (path.length > 1) path = path.replace(/\/+$/, "");
  if (!path.startsWith("/") || path.length > 300 || /[\s\\]/.test(path)) return null;
  if (!file && (NOT_A_PAGE.test(path) || UNSAFE_PATH.test(path))) return null;
  return path;
}

function compileExclude(patterns) {
  return patterns.map((pattern) => {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    // "/admin" excludes /admin and everything under it; "*" works as a wildcard.
    return new RegExp(`^${escaped}${pattern.endsWith("*") ? "" : "(/.*)?"}$`, "i");
  });
}

/** Language prefix most pages use (like "en"), when most pages have one. */
function mainLocale(paths) {
  const counts = new Map();
  let withLocale = 0;
  let total = 0;
  for (const path of paths) {
    const first = path.split("/").filter(Boolean)[0];
    if (!first) continue;
    total += 1;
    if (LOCALE.test(first)) {
      withLocale += 1;
      const key = first.toLowerCase();
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  if (total < 4 || withLocale / total < 0.6 || counts.size < 2) return null;
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
}

/**
 * Kind of page: the section and depth of the path. /blog/a and /blog/b are one
 * kind (/blog/*); top-level pages like /pricing are each their own kind.
 */
function templateOf(path, locale) {
  let segments = path.split("/").filter(Boolean);
  let prefix = "";
  if (locale && segments[0] && segments[0].toLowerCase() === locale) {
    prefix = `/${segments[0]}`;
    segments = segments.slice(1);
  }
  if (segments.length === 0) return `${prefix}/`;
  if (segments.length === 1) {
    return DYNAMIC_SEGMENT.test(segments[0]) ? `${prefix}/*` : `${prefix}/${segments[0]}`;
  }
  const section = DYNAMIC_SEGMENT.test(segments[0]) ? "*" : segments[0];
  return `${prefix}/${section}${"/*".repeat(segments.length - 1)}`;
}

/**
 * Orders paths so the first ones cover the most kinds of page: the start page,
 * then one page of every kind (largest kinds first), then a second one, and so
 * on up to perTemplate. The same input always gives the same order.
 */
function prioritize(paths, { perTemplate = 2, locale = null, home = null } = {}) {
  const unique = [...new Set(paths)].sort();
  const start = home && unique.includes(home) ? home : null;
  const groups = new Map();
  for (const path of unique) {
    if (path === start) continue;
    const key = templateOf(path, locale);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(path);
  }
  const homeKey = locale ? `/${locale}/` : "/";
  const ordered = [...groups.entries()].sort(
    ([aKey, a], [bKey, b]) =>
      (aKey === homeKey ? -1 : 0) - (bKey === homeKey ? -1 : 0) || b.length - a.length || aKey.localeCompare(bKey),
  );
  const result = start ? [start] : [];
  for (let round = 0; round < perTemplate; round++) {
    for (const [, members] of ordered) {
      if (members[round]) result.push(members[round]);
    }
  }
  return { paths: result, templates: ordered.length + (start ? 1 : 0), found: unique.length };
}

const pageUrl = (base, path) => new URL(path.replace(/^\//, ""), base.href.endsWith("/") ? base.href : `${base.href}/`);

function createFetcher({ base, headers = {} }) {
  const empty = { status: 0, type: "", body: "", finalPath: null, finalUrl: "" };
  return async function get(path) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(pageUrl(base, path), {
        headers: {
          "user-agent": "getwcag-ci (+https://getwcag.com)",
          accept: "text/html,application/xml;q=0.9,*/*;q=0.8",
          ...headers,
        },
        redirect: "follow",
        signal: controller.signal,
      });
      // A redirect to another site isn't a page of this one.
      if (new URL(response.url).origin !== base.origin) return empty;
      const type = response.headers.get("content-type") || "";
      let body = "";
      if (/gzip/i.test(type) || /\.gz$/i.test(new URL(response.url).pathname)) {
        // A .xml.gz sitemap: fetch only unpacks gzip announced in the headers.
        const buffer = Buffer.from(await response.arrayBuffer());
        try {
          body = zlib.gunzipSync(buffer, { maxOutputLength: MAX_BODY_BYTES }).toString("utf8");
        } catch {
          body = buffer.toString("utf8");
        }
      } else if (/html|xml|text\//i.test(type) || !type) {
        body = (await response.text()).slice(0, MAX_BODY_BYTES);
      }
      return { status: response.status, type, body, finalPath: toPath(response.url, base), finalUrl: response.url };
    } catch {
      return empty;
    } finally {
      clearTimeout(timer);
    }
  };
}

async function mapPool(items, limit, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

const locs = (xml) =>
  [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?\s*<\/loc>/gi)].map((m) => decodeEntities(m[1]));

const isHtml = (response) => response.status >= 200 && response.status < 400 && /html/i.test(response.type);

/** Paths from the sitemaps (robots.txt's, then the usual names), and the site's hostnames in them. */
async function fromSitemaps(get, base) {
  const queue = [...SITEMAP_LOCATIONS];
  const robots = await get("/robots.txt");
  if (robots.status === 200) {
    const declared = [];
    for (const match of robots.body.matchAll(/^\s*sitemap:\s*(\S+)/gim)) {
      const path = toPath(match[1], base, { anyHost: true, file: true });
      if (path && !declared.includes(path)) declared.push(path);
    }
    queue.unshift(...declared);
  }
  const seen = new Set();
  const paths = new Set();
  const hosts = new Set();
  while (queue.length && seen.size < MAX_SITEMAPS && paths.size < MAX_SITEMAP_URLS) {
    const sitemap = queue.shift();
    if (seen.has(sitemap)) continue;
    seen.add(sitemap);
    const response = await get(sitemap);
    if (response.status !== 200 || !/<(urlset|sitemapindex)\b/i.test(response.body)) continue;
    const isIndex = /<sitemapindex\b/i.test(response.body);
    for (const loc of locs(response.body)) {
      if (isIndex) {
        const child = toPath(loc, base, { anyHost: true, file: true });
        if (child && !seen.has(child)) queue.push(child);
        continue;
      }
      try {
        hosts.add(new URL(loc).hostname.replace(/^www\./, ""));
      } catch {
        // A relative loc is on this site anyway.
      }
      const path = toPath(loc, base, { anyHost: true });
      if (path) paths.add(path);
      if (paths.size >= MAX_SITEMAP_URLS) break;
    }
  }
  return { paths: [...paths], hosts };
}

/** Links in plain HTML, and the site's own address from its canonical link. */
function readHtml(html) {
  const links = [...html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)].map(
    (m) => m[1] ?? m[2] ?? m[3],
  );
  const canonical =
    html.match(/<link\b[^>]*\brel\s*=\s*["']?canonical["']?[^>]*\bhref\s*=\s*["']([^"']+)/i)?.[1] ||
    html.match(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*\brel\s*=\s*["']?canonical/i)?.[1] ||
    html.match(/<meta\b[^>]*\bproperty\s*=\s*["']og:url["'][^>]*\bcontent\s*=\s*["']([^"']+)/i)?.[1] ||
    "";
  return { links, canonical };
}

/**
 * Follows links breadth-first, two levels deep. `open(path)` returns
 * { ok, finalPath, finalUrl, links }: a plain request or a page rendered in
 * the browser.
 */
async function crawl(open, base, hosts, maxPages) {
  const queued = new Set(["/"]);
  const pages = new Set();
  let home = "/";
  let level = ["/"];
  for (let depth = 0; depth <= MAX_CRAWL_DEPTH && level.length && pages.size < maxPages; depth++) {
    const next = [];
    await mapPool(level.slice(0, maxPages - pages.size), CONCURRENCY, async (path) => {
      const page = await open(path).catch(() => ({ ok: false }));
      if (!page.ok) return;
      const landed = page.finalPath || path;
      pages.add(landed);
      if (path === "/") home = landed;
      if (depth === MAX_CRAWL_DEPTH) return;
      for (const href of page.links || []) {
        // Relative links are resolved from where the page ended up after redirects.
        const link = toPath(href, base, { from: page.finalUrl || pageUrl(base, path).href, hosts });
        if (link && !queued.has(link)) {
          queued.add(link);
          next.push(link);
        }
      }
    });
    level = next.sort();
  }
  return { paths: [...pages], home };
}

/** Keeps only pages that answer with an HTML page, in the same order. Each page is requested once. */
async function keepWorking(get, paths, checked) {
  await mapPool(
    paths.filter((path) => !checked.has(path)),
    CONCURRENCY,
    async (path) => {
      const response = await get(path);
      // A page that redirects elsewhere is checked under its own address, if listed.
      checked.set(path, isHtml(response) && (!response.finalPath || response.finalPath === path));
    },
  );
  return paths.filter((path) => checked.get(path));
}

/**
 * Pages to send to getWCAG, pinned pages first. `render(path)` opens a page in
 * the browser and returns its links; it's used for sites whose HTML has none.
 */
async function discoverPages({ baseUrl, headers, pinned = [], exclude = [], perTemplate = 2, render = null, log = () => {} }) {
  const base = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const get = createFetcher({ base, headers });
  const excluded = compileExclude(exclude);
  const allowed = (path) => !excluded.some((pattern) => pattern.test(path));
  const sources = [];
  const checked = new Map();
  let home = "/";
  let locale = null;

  // 1. Sitemaps. Entries may not exist in this copy of the site (test data,
  // or content from production), so only pages that open here count.
  const sitemap = await fromSitemaps(get, base);
  const hosts = sitemap.hosts;
  let paths = [];
  const listed = sitemap.paths.filter(allowed);
  if (listed.length) {
    locale = mainLocale(listed);
    const inLanguage = locale ? listed.filter((p) => templateOf(p, locale).startsWith(`/${locale}`)) : listed;
    // Check the pages that would be picked; drop kinds whose pages don't open.
    const sample = prioritize(inLanguage, { perTemplate, locale, home: locale ? `/${locale}` : "/" }).paths;
    const working = new Set(await keepWorking(get, sample.slice(0, MAX_CANDIDATES), checked));
    const broken = new Set(sample.filter((p) => !working.has(p)));
    paths = inLanguage.filter((p) => !broken.has(p));
    if (working.size) sources.push("sitemap");
    else {
      paths = [];
      locale = null;
    }
  }

  // 2. Links, when the sitemap gave too little.
  if (paths.length < ENOUGH_PAGES) {
    const plain = async (path) => {
      const response = await get(path);
      if (!isHtml(response)) return { ok: false };
      const { links, canonical } = readHtml(response.body);
      if (canonical) {
        try {
          hosts.add(new URL(canonical).hostname.replace(/^www\./, ""));
        } catch {
          // A relative canonical adds nothing.
        }
      }
      return { ok: true, finalPath: response.finalPath, finalUrl: response.finalUrl, links };
    };
    let crawled = await crawl(plain, base, hosts, MAX_CRAWL_PAGES);
    let via = "links";
    // An app rendered in the browser has (almost) no links in its HTML.
    if (crawled.paths.length < 3 && render) {
      const rendered = await crawl(render, base, hosts, MAX_RENDERED_PAGES);
      if (rendered.paths.length > crawled.paths.length) {
        crawled = rendered;
        via = "rendered links";
      }
    }
    const added = crawled.paths.filter(allowed);
    if (added.length) sources.push(via);
    if (!sources.includes("sitemap")) home = crawled.home;
    paths = [...new Set([...paths, ...added])];
  }

  // The language found in the sitemap, or in the links when there was none.
  locale = locale || mainLocale(paths);
  if (locale) {
    paths = paths.filter((path) => templateOf(path, locale).startsWith(`/${locale}`));
    home = `/${locale}`;
  }

  const { paths: ordered, templates, found } = prioritize(paths, { perTemplate, locale, home });
  const pinnedSet = new Set(pinned);
  const candidates = ordered.filter((path) => !pinnedSet.has(path)).slice(0, MAX_CANDIDATES);
  // Sitemap pages beyond the sample checked above still need to open here.
  const working = sources.includes("sitemap") ? await keepWorking(get, candidates, checked) : candidates;

  const names = { sitemap: "your sitemap", links: "links on your site", "rendered links": "links on your site" };
  const fromText = [...new Set(sources.map((s) => names[s]))].join(" and ");
  log(
    found
      ? `Found ${found} pages from ${fromText}: ${templates} kinds of page${locale ? ` (language: ${locale})` : ""}.`
      : "Found no pages to add automatically. Checking the pinned pages, or the home page.",
  );

  return {
    pages: [...pinned, ...working].slice(0, MAX_CANDIDATES),
    summary: { source: sources[0] || "none", sources, found, templates, locale, pinned: pinned.length },
  };
}

module.exports = {
  discoverPages,
  prioritize,
  templateOf,
  mainLocale,
  toPath,
  compileExclude,
  readHtml,
  locs,
  crawl,
};
