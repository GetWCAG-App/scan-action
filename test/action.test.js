const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { readConfig, parsePages, parseHeaders, shouldFail, ConfigError } = require("../src/config");
const { readGithubContext } = require("../src/context");
const { buildMarkdown, buildSkippedMarkdown, MARKER } = require("../src/report");

test("pages: commas, new lines, missing slash, duplicates", () => {
  assert.deepEqual(parsePages("/, pricing\n/pricing\n\n /checkout "), ["/", "/pricing", "/checkout"]);
  // Empty means nothing pinned: discovery (on by default) finds the pages.
  assert.deepEqual(parsePages(""), []);
});

test("headers: name: value lines, values may contain colons", () => {
  assert.deepEqual(parseHeaders("x-vercel-protection-bypass: abc:123\nX-Test: 1"), {
    "x-vercel-protection-bypass": "abc:123",
    "x-test": "1",
  });
  assert.throws(() => parseHeaders("not a header"), ConfigError);
  assert.throws(() => parseHeaders("bad name: 1"), ConfigError);
});

test("config: url mode doesn't wait, localhost mode waits", () => {
  const urlMode = readConfig({ GETWCAG_URL: "https://staging.acme.com/app/", GETWCAG_API_KEY: "k" });
  assert.equal(urlMode.baseUrl, "https://staging.acme.com/app");
  assert.equal(urlMode.origin, "https://staging.acme.com");
  assert.equal(urlMode.waitFor, null);

  const localMode = readConfig({ GETWCAG_START: "npm start", GETWCAG_WAIT_FOR: "http://localhost:4000" });
  assert.equal(localMode.baseUrl, "http://localhost:4000");
  assert.equal(localMode.waitFor, "http://localhost:4000/");

  // wait-for can be a page; pages are still from the site root, not under it.
  const pageWait = readConfig({ GETWCAG_START: "npm start", GETWCAG_WAIT_FOR: "http://localhost:3000/en" });
  assert.equal(pageWait.baseUrl, "http://localhost:3000");
  assert.equal(pageWait.waitFor, "http://localhost:3000/en");
});

test("config: rejects bad values", () => {
  assert.throws(() => readConfig({ GETWCAG_FAIL_ON: "everything" }), ConfigError);
  assert.throws(() => readConfig({ GETWCAG_URL: "ftp://x" }), ConfigError);
  assert.throws(() => readConfig({ GETWCAG_URL: "staging.acme.com" }), ConfigError);
  assert.throws(() => readConfig({ GETWCAG_WAIT_TIMEOUT: "0" }), ConfigError);
});

test("fail-on threshold", () => {
  const counts = { critical: 0, serious: 0, moderate: 2, minor: 1 };
  assert.equal(shouldFail(counts, "serious"), false);
  assert.equal(shouldFail(counts, "moderate"), true);
  assert.equal(shouldFail(counts, "minor"), true);
  assert.equal(shouldFail({ critical: 1 }, "none"), false);
  assert.equal(shouldFail({ critical: 1 }, "serious"), true);
});

function withEvent(event, env) {
  const file = path.join(os.tmpdir(), `event-${Date.now()}-${Math.random()}.json`);
  fs.writeFileSync(file, JSON.stringify(event));
  return readGithubContext({ GITHUB_EVENT_PATH: file, ...env });
}

test("context: pull request uses the head commit, not the merge commit", () => {
  const ctx = withEvent(
    {
      pull_request: { number: 12, head: { sha: "a".repeat(40), ref: "feature", repo: { full_name: "acme/web" } } },
      repository: { default_branch: "main", full_name: "acme/web" },
    },
    { GITHUB_EVENT_NAME: "pull_request", GITHUB_SHA: "b".repeat(40), GITHUB_REPOSITORY: "acme/web" },
  );
  assert.equal(ctx.commitSha, "a".repeat(40));
  assert.equal(ctx.branch, "feature");
  assert.equal(ctx.prNumber, 12);
  assert.equal(ctx.defaultBranch, "main");
  assert.equal(ctx.isFork, false);
});

test("context: fork pull requests are detected", () => {
  const ctx = withEvent(
    {
      pull_request: { number: 3, head: { sha: "c".repeat(40), ref: "x", repo: { full_name: "someone/web" } } },
      repository: { default_branch: "main", full_name: "acme/web" },
    },
    { GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "acme/web" },
  );
  assert.equal(ctx.isFork, true);
});

test("context: push to main", () => {
  const ctx = withEvent(
    { repository: { default_branch: "main", full_name: "acme/web" } },
    { GITHUB_EVENT_NAME: "push", GITHUB_SHA: "d".repeat(40), GITHUB_REF_NAME: "main", GITHUB_REPOSITORY: "acme/web" },
  );
  assert.equal(ctx.branch, "main");
  assert.equal(ctx.prNumber, null);
});

const issue = (overrides) => ({
  key: "image-alt__abcdefabcdef",
  ruleId: "image-alt",
  impact: "serious",
  help: "Images must have alternative text",
  helpUrl: "https://dequeuniversity.com/rules/axe/4.10/image-alt",
  wcag: ["1.1.1"],
  html: '<img src="/logo.svg">',
  target: "header > img",
  failureSummary: "",
  count: 1,
  pages: ["/pricing"],
  ...overrides,
});

const baseResult = {
  hasBaseline: true,
  comparedPages: ["/", "/pricing"],
  unbaselinedPages: [],
  failedPages: [],
  totals: { new: 1, fixed: 0, existing: 5, current: 6 },
  newByImpact: { critical: 0, serious: 1, moderate: 0, minor: 0 },
  newIssues: [issue()],
  fixedIssues: [],
  baseline: { runId: "x", commitSha: "e".repeat(40) },
};
const run = { trimmedPages: 0, appUrl: "https://app.getwcag.com/dashboard/project/p1" };
const context = { runUrl: "https://github.com/acme/web/actions/runs/1" };

test("markdown: starts with the marker and lists new issues", () => {
  const md = buildMarkdown({ run, result: baseResult, failed: true, failOn: "serious", context });
  assert.ok(md.startsWith(MARKER));
  assert.match(md, /1 new accessibility issue \(1 serious\)/);
  assert.match(md, /\| 1 \| 0 \| 5 \|/);
  assert.match(md, /`<img src="\/logo.svg">`/);
  assert.match(md, /\[Open in GetWCAG\]\(https:\/\/app\.getwcag\.com/);
});

test("markdown: site content can't inject markdown, HTML, links or break tables", () => {
  const evil = issue({
    help: "<img src=x onerror=alert(1)> [click](https://evil.example) | `x`",
    helpUrl: "javascript:alert(1)",
    html: "<a>`|</a>\n<script>",
    pages: ["/a`b"],
  });
  const md = buildMarkdown({
    run,
    result: { ...baseResult, newIssues: [evil], failedPages: [{ path: "/x", error: "<b>boom</b>\n# heading" }] },
    failed: true,
    failOn: "serious",
    context,
  });
  assert.doesNotMatch(md, /<img src=x/);
  assert.doesNotMatch(md, /\]\(https:\/\/evil/);
  assert.doesNotMatch(md, /javascript:/);
  assert.doesNotMatch(md, /<b>boom/);
  assert.doesNotMatch(md, /\n# heading/);
  // Each table row keeps exactly 5 pipes (4 cells).
  const row = md.split("\n").find((line) => line.startsWith("| Serious"));
  assert.equal(row.split("|").length - 1, 5);
});

test("markdown: no baseline yet", () => {
  const md = buildMarkdown({
    run,
    result: {
      ...baseResult,
      hasBaseline: false,
      comparedPages: [],
      unbaselinedPages: ["/", "/pricing"],
      totals: { new: 0, fixed: 0, existing: 0, current: 7 },
      newIssues: [],
      baseline: null,
    },
    failed: false,
    failOn: "serious",
    context,
  });
  assert.match(md, /baseline not set yet/);
  assert.match(md, /Found 7 issues on 2 pages/);
});

test("markdown: skipped run", () => {
  const md = buildSkippedMarkdown({ message: "This project has used all 300 CI checks for this month.", appUrl: run.appUrl });
  assert.match(md, /check skipped/);
  assert.match(md, /300 CI checks/);
});

test("redaction: secrets in snippets never reach the comment", () => {
  const { redactHtml } = require("../src/redact");
  const out = redactHtml('<input type="password" value="hunter2"><a href="/reset?token=abc">anna@x.se</a>');
  assert.ok(!/hunter2|token=abc|anna@x\.se/.test(out));
});

test("config: the key only travels over https", () => {
  assert.throws(() => readConfig({ GETWCAG_API_URL: "http://api.getwcag.com", GETWCAG_URL: "https://x.se" }), ConfigError);
  assert.doesNotThrow(() => readConfig({ GETWCAG_API_URL: "http://127.0.0.1:4010", GETWCAG_URL: "https://x.se" }));
});

test("sent results: cleaned, identical elements merged, worst impact first, capped", () => {
  const { cleanResults } = require("../src/scan");
  const node = (html, target) => ({ html, target: [target], failureSummary: "Fix: anna@x.se" });
  const { violations, elements } = cleanResults([
    { id: "color-contrast", impact: "serious", help: "c", helpUrl: "", tags: [], nodes: [node('<p class="m">a</p>', "p.m"), node('<p class="m">a</p>', "p.m")] },
    { id: "label", impact: "critical", help: "l", helpUrl: "", tags: [], nodes: [node('<input type="password" value="hunter2">', "#pw")] },
  ]);
  assert.equal(violations[0].id, "label");
  assert.equal(violations[1].nodes.length, 1);
  assert.equal(violations[1].nodes[0].count, 2);
  assert.equal(elements, 2);
  const sent = JSON.stringify(violations);
  assert.ok(!sent.includes("hunter2") && !sent.includes("anna@x.se"));

  const many = Array.from({ length: 3000 }, (_, i) => node(`<div class="c${i}">`, `.c${i}`));
  assert.equal(cleanResults([{ id: "region", impact: "moderate", nodes: many }]).elements, 2000);
});

test("hide-text leaves page text out of what's sent", () => {
  const { cleanResults } = require("../src/scan");
  const { violations } = cleanResults(
    [{ id: "button-name", impact: "critical", nodes: [{ html: '<button title="Anna Svensson">Anna Svensson</button>', target: ["button"] }] }],
    { hideText: true },
  );
  assert.ok(!JSON.stringify(violations).includes("Anna"));
});

test("a run that sets the baseline says so instead of reporting zeros", () => {
  const { buildMarkdown } = require("../src/report");
  const result = {
    hasBaseline: false, totals: { new: 0, fixed: 0, existing: 0, current: 4 }, newByImpact: {},
    newIssues: [], fixedIssues: [], failedPages: [], unbaselinedPages: ["/", "/shop"], comparedPages: [],
  };
  const main = buildMarkdown({ run: { isBaseline: true, allowedPages: ["/", "/shop"] }, result, failed: false, failOn: "serious", context: {} });
  assert.match(main, /baseline set, 4 issues found/);
  assert.match(main, /This run is now the baseline/);
  const pr = buildMarkdown({ run: { isBaseline: false, allowedPages: ["/"] }, result, failed: false, failOn: "serious", context: {} });
  assert.match(pr, /baseline not set yet/);
});
