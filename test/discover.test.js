const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { discoverPages, prioritize, templateOf, mainLocale, toPath, compileExclude } = require("../src/discover");

test("kinds of page: sections and depth, ids grouped, top-level pages on their own", () => {
  assert.equal(templateOf("/"), "/");
  assert.equal(templateOf("/pricing"), "/pricing");
  assert.equal(templateOf("/product/oak-chair"), "/product/*");
  assert.equal(templateOf("/product/123"), "/product/*");
  assert.equal(templateOf("/blog/2024/my-post"), "/blog/*/*");
  assert.equal(templateOf("/@anna"), "/*");
  assert.equal(templateOf("/en/pricing", "en"), "/en/pricing");
  assert.equal(templateOf("/en/blog/post", "en"), "/en/blog/*");
});

test("order: home first, then one of each kind (biggest first), then seconds", () => {
  const paths = ["/", "/pricing", "/about", "/product/a", "/product/b", "/product/c", "/blog/x", "/blog/y"];
  const { paths: ordered, templates } = prioritize(paths, { perTemplate: 2 });
  assert.equal(templates, 5);
  assert.deepEqual(ordered.slice(0, 5), ["/", "/product/a", "/blog/x", "/about", "/pricing"]);
  assert.deepEqual(ordered.slice(5), ["/product/b", "/blog/y"]);
  assert.deepEqual(prioritize([...paths].reverse(), { perTemplate: 2 }).paths, ordered, "same order every run");
});

test("language: the main locale is used when most pages have one", () => {
  assert.equal(mainLocale(["/en", "/en/a", "/en/b", "/sv", "/sv/a", "/de/a"]), "en");
  assert.equal(mainLocale(["/about", "/pricing", "/blog/a", "/us"]), null);
});

test("unsafe links, files, other sites and excluded paths are skipped", () => {
  const base = new URL("http://localhost:3000/");
  assert.equal(toPath("/logout", base), null);
  assert.equal(toPath("/account/delete?id=1", base), null);
  assert.equal(toPath("/files/report.pdf", base), null);
  assert.equal(toPath("https://twitter.com/x", base), null);
  assert.equal(toPath("mailto:a@b.se", base), null);
  assert.equal(toPath("/pricing/?ref=a#top", base), "/pricing");
  assert.equal(toPath("https://www.example.com/blog/a", base, { anyHost: true }), "/blog/a");
  const [admin, wild] = compileExclude(["/admin", "/preview/*"]);
  assert.ok(admin.test("/admin") && admin.test("/admin/users") && !admin.test("/administer"));
  assert.ok(wild.test("/preview/x") && !wild.test("/previews"));
});

function serve(routes) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const path = req.url.split("?")[0];
      const route = routes[path];
      if (!route) {
        res.writeHead(404, { "content-type": "text/html" });
        return res.end("not found");
      }
      const [status, type, body, extra] = route;
      res.writeHead(status, { "content-type": type, ...(extra || {}) });
      res.end(body);
    });
    server.listen(0, () => resolve(server));
  });
}
const page = (links = []) => `<html><body>${links.map((l) => `<a href="${l}">x</a>`).join("")}</body></html>`;
const html = (links) => [200, "text/html", page(links)];

test("sitemap: index, production domain, locales, pages missing in CI dropped, pinned first", async () => {
  const products = Array.from({ length: 50 }, (_, i) => `/en/product/item-${i}`);
  const site = (paths) =>
    `<?xml version="1.0"?><urlset>${paths.map((p) => `<url><loc>https://www.shop.com${p}</loc></url>`).join("")}</urlset>`;
  const routes = {
    "/robots.txt": [200, "text/plain", "User-agent: *\nSitemap: https://www.shop.com/sitemap-index.xml"],
    "/sitemap-index.xml": [200, "application/xml", `<sitemapindex><sitemap><loc>https://www.shop.com/sitemap-en.xml</loc></sitemap><sitemap><loc>https://www.shop.com/sitemap-sv.xml</loc></sitemap></sitemapindex>`],
    "/sitemap-en.xml": [200, "application/xml", site(["/en", "/en/pricing", "/en/blog/a", "/en/blog/b", "/en/blog/c", "/en/gone/x", ...products])],
    "/sitemap-sv.xml": [200, "application/xml", site(["/sv", "/sv/priser", "/sv/blogg/a"])],
    "/en": html(), "/en/pricing": html(), "/en/blog/a": html(), "/en/blog/b": html(), "/en/blog/c": html(), "/en/checkout": html(),
  };
  for (const p of products) routes[p] = html();
  const server = await serve(routes);
  const { port } = server.address();
  try {
    const { pages, summary } = await discoverPages({
      baseUrl: `http://127.0.0.1:${port}`,
      pinned: ["/en/checkout"],
      perTemplate: 2,
    });
    assert.equal(summary.source, "sitemap");
    assert.equal(summary.locale, "en");
    assert.equal(pages[0], "/en/checkout");
    assert.equal(pages[1], "/en");
    assert.ok(!pages.some((p) => p.startsWith("/sv")), "other languages left out");
    assert.ok(!pages.includes("/en/gone/x"), "pages that don't exist in CI dropped");
    assert.equal(pages.filter((p) => p.startsWith("/en/product/")).length, 2, "two products, not fifty");
    assert.equal(pages.filter((p) => p.startsWith("/en/blog/")).length, 2);
    assert.ok(pages.includes("/en/pricing"));
  } finally {
    server.close();
  }
});

test("no sitemap: follows links two levels deep, never unsafe links", async () => {
  let loggedOut = false;
  const routes = {
    "/": [302, "text/html", "", { location: "/home" }],
    "/home": html(["/about", "/blog", "/logout", "/files/a.pdf", "https://elsewhere.com/", "mailto:x@y.se"]),
    "/about": html(["/team"]),
    "/blog": html(["/blog/a", "/blog/b", "/blog/c"]),
    "/blog/a": html(["/blog/deep"]), "/blog/b": html(), "/blog/c": html(), "/team": html(),
    "/blog/deep": html(),
  };
  const server = http.createServer((req, res) => {
    if (req.url === "/logout") loggedOut = true;
    const route = routes[req.url];
    if (!route) { res.writeHead(404); return res.end(); }
    const [status, type, body, extra] = route;
    res.writeHead(status, { "content-type": type, ...(extra || {}) });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, r));
  try {
    const { pages, summary } = await discoverPages({ baseUrl: `http://127.0.0.1:${server.address().port}`, exclude: ["/team"] });
    assert.equal(summary.source, "links");
    assert.equal(loggedOut, false, "never requested /logout");
    assert.equal(pages[0], "/home");
    assert.ok(pages.includes("/about") && pages.includes("/blog"));
    assert.ok(!pages.includes("/team"), "excluded");
    assert.ok(!pages.includes("/blog/deep"), "deeper than two levels");
    assert.equal(pages.filter((p) => p.startsWith("/blog/")).length, 2);
  } finally {
    server.close();
  }
});

async function withSite(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}
const respond = (res, status, type, body) => {
  res.writeHead(status, { "content-type": type });
  res.end(body);
};

test("WordPress sitemap name and gzipped sitemaps are found", async () => {
  const zlib = require("node:zlib");
  const urlset = (paths) => `<urlset>${paths.map((p) => `<url><loc>https://shop.se${p}</loc></url>`).join("")}</urlset>`;
  await withSite((req, res) => {
    if (req.url === "/wp-sitemap.xml") return respond(res, 200, "application/xml", `<sitemapindex><sitemap><loc>https://shop.se/posts.xml.gz</loc></sitemap></sitemapindex>`);
    if (req.url === "/posts.xml.gz") {
      res.writeHead(200, { "content-type": "application/x-gzip" });
      return res.end(zlib.gzipSync(urlset(["/", "/about", "/news/a", "/news/b", "/news/c", "/shop"])));
    }
    if (["/", "/about", "/news/a", "/news/b", "/news/c", "/shop"].includes(req.url)) return respond(res, 200, "text/html", "<p>ok</p>");
    respond(res, 404, "text/html", "no");
  }, async (baseUrl) => {
    const { pages, summary } = await discoverPages({ baseUrl });
    assert.equal(summary.source, "sitemap");
    assert.deepEqual(pages, ["/", "/news/a", "/about", "/shop", "/news/b"]);
  });
});

test("sitemap from production whose pages don't exist in CI: falls back to links", async () => {
  await withSite((req, res) => {
    if (req.url === "/sitemap.xml") return respond(res, 200, "application/xml", `<urlset><url><loc>https://shop.se/product/only-in-production</loc></url></urlset>`);
    if (req.url === "/") return respond(res, 200, "text/html", page(["/about", "/contact"]));
    if (req.url === "/about" || req.url === "/contact") return respond(res, 200, "text/html", page());
    respond(res, 404, "text/html", "no");
  }, async (baseUrl) => {
    const { pages, summary } = await discoverPages({ baseUrl });
    assert.equal(summary.source, "links");
    assert.deepEqual(pages, ["/", "/about", "/contact"]);
  });
});

test("absolute links to the site's production address count as the same site", async () => {
  await withSite((req, res) => {
    if (req.url === "/") {
      return respond(res, 200, "text/html", `<link rel="canonical" href="https://www.shop.se/">${page(["https://www.shop.se/pricing", "https://shop.se/about", "https://other.com/x"])}`);
    }
    if (req.url === "/pricing" || req.url === "/about") return respond(res, 200, "text/html", page());
    respond(res, 404, "text/html", "no");
  }, async (baseUrl) => {
    const { pages } = await discoverPages({ baseUrl });
    assert.deepEqual(pages, ["/", "/about", "/pricing"]);
  });
});

test("apps rendered in the browser: links are read from the rendered page", async () => {
  const shell = '<div id="root"></div><script src="/app.js"></script>';
  await withSite((req, res) => respond(res, 200, "text/html", shell), async (baseUrl) => {
    const rendered = {
      "/": ["/dashboard", "/settings", "/reports"],
      "/dashboard": ["/reports/1", "/reports/2"],
    };
    const render = async (path) => ({
      ok: true,
      finalUrl: `${baseUrl}${path}`,
      finalPath: path,
      links: (rendered[path] || []).map((p) => `${baseUrl}${p}`),
    });
    const { pages, summary } = await discoverPages({ baseUrl, render });
    assert.equal(summary.source, "rendered links");
    assert.ok(pages.includes("/dashboard") && pages.includes("/settings"));
    assert.equal(pages.filter((p) => p.startsWith("/reports/")).length, 2);
  });
});

test("a site that can't be reached yields no pages instead of an error", async () => {
  const { pages, summary } = await discoverPages({ baseUrl: "http://127.0.0.1:1" });
  assert.deepEqual(pages, []);
  assert.equal(summary.source, "none");
});

test("site under a sub path: paths stay relative to it", () => {
  const base = new URL("https://x.se/app/");
  assert.equal(toPath("/app/settings", base), "/settings");
  assert.equal(toPath("/app", base), "/");
  assert.equal(toPath("/other", base), null);
  assert.equal(toPath("reports/1", base, { from: "https://x.se/app/dashboard/" }), "/dashboard/reports/1");
});
