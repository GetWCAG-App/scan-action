const test = require("node:test");
const assert = require("node:assert/strict");
const { mergePageLists } = require("../src/pagelists");
const { buildMarkdown } = require("../src/report");

test("page lists: GetWCAG's lists are added to the workflow's", () => {
  const merged = mergePageLists(
    { pages: ["/checkout"], exclude: ["/admin"] },
    { alwaysPages: ["/signup", "/checkout"], neverPages: ["/preview*"] },
  );
  assert.deepEqual(merged.pages, ["/checkout", "/signup"]);
  assert.deepEqual(merged.exclude, ["/admin", "/preview*"]);
  assert.deepEqual(merged.fromApp, { always: 2, never: 1 });
});

test("page lists: never wins over always, in either place", () => {
  const merged = mergePageLists(
    { pages: ["/admin/users", "/pricing"], exclude: [] },
    { alwaysPages: ["/beta"], neverPages: ["/admin", "/beta"] },
  );
  assert.deepEqual(merged.pages, ["/pricing"]);
});

test("page lists: bad entries from the response are dropped", () => {
  const merged = mergePageLists(
    { pages: [], exclude: [] },
    { alwaysPages: ["no-slash", "//evil.com", "/ok", "/has space", "/wild*", 5], neverPages: "nope" },
  );
  assert.deepEqual(merged.pages, ["/ok"]);
  assert.deepEqual(merged.fromApp, { always: 1, never: 0 });
});

test("page lists: an empty or missing response changes nothing", () => {
  const config = { pages: ["/a"], exclude: ["/b"] };
  assert.deepEqual(mergePageLists(config, {}), { pages: ["/a"], exclude: ["/b"], fromApp: { always: 0, never: 0 } });
  assert.deepEqual(mergePageLists(config, undefined).pages, ["/a"]);
});

test("report: names the lists set in GetWCAG", () => {
  const run = { allowedPages: ["/"], isBaseline: false };
  const result = {
    hasBaseline: true,
    totals: { new: 0, fixed: 0, existing: 0, current: 0 },
    newIssues: [],
    fixedIssues: [],
    comparedPages: ["/"],
    unbaselinedPages: [],
    failedPages: [],
    newByImpact: {},
    baseline: { commitSha: "abcdef1234" },
  };
  const md = buildMarkdown({ run, result, failed: false, failOn: "serious", context: {}, fromApp: { always: 2, never: 1 } });
  assert.match(md, /Page lists set in GetWCAG: 2 pages always checked, 1 path never checked\./);
  const none = buildMarkdown({ run, result, failed: false, failOn: "serious", context: {} });
  assert.doesNotMatch(none, /Page lists set in GetWCAG/);
});
