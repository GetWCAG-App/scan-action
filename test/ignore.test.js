const test = require("node:test");
const assert = require("node:assert/strict");
const { parseIgnore, readConfig, ConfigError } = require("../src/config");
const { buildMarkdown } = require("../src/report");

test("ignore splits on commas and new lines, but not inside selectors", () => {
  assert.deepEqual(parseIgnore("#cookie, .chat-widget"), ["#cookie", ".chat-widget"]);
  assert.deepEqual(parseIgnore("#cookie\n.chat\n\n"), ["#cookie", ".chat"]);
  assert.deepEqual(parseIgnore(':is(.a, .b), [data-x="1,2"], iframe[src*=\'youtube\']'), [
    ":is(.a, .b)",
    '[data-x="1,2"]',
    "iframe[src*='youtube']",
  ]);
  assert.deepEqual(parseIgnore("#a, #a"), ["#a"]);
  assert.deepEqual(parseIgnore(""), []);
  assert.throws(() => parseIgnore(Array.from({ length: 31 }, (_, i) => `#x${i}`).join(",")), ConfigError);
});

test("ignore is read from the action input", () => {
  const config = readConfig({ GETWCAG_API_KEY: "k", GETWCAG_IGNORE: "#cookie-banner, .chat" });
  assert.deepEqual(config.ignore, ["#cookie-banner", ".chat"]);
});

const base = {
  run: { status: "complete", allowedPages: ["/"], trimmedPages: 0 },
  result: {
    hasBaseline: true,
    totals: { new: 0, fixed: 0, existing: 0, current: 0 },
    newIssues: [],
    fixedIssues: [],
    comparedPages: ["/"],
    unbaselinedPages: [],
    failedPages: [],
    baseline: { commitSha: "abcdef1234" },
  },
  failed: false,
  failOn: "serious",
  context: {},
};

test("the comment says what was ignored", () => {
  const md = buildMarkdown({ ...base, ignored: { selectors: ["#cookie", ".chat"], elements: 4, pages: 2, counted: true } });
  assert.match(md, /Ignored by your settings: `#cookie`, `\.chat` \(4 elements on 2 pages\)\./);
  const none = buildMarkdown({ ...base, ignored: { selectors: ["#gone"], elements: 0, pages: 0, counted: true } });
  assert.match(none, /not found on the pages checked/);
  const reused = buildMarkdown({ ...base, ignored: { selectors: ["#cookie"], elements: 0, pages: 0, counted: false } });
  assert.match(reused, /Ignored by your settings: `#cookie`\.$/m);
  assert.doesNotMatch(buildMarkdown({ ...base }), /Ignored/);
});
