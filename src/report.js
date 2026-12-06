const MARKER = "<!-- getwcag-ci -->";
const MAX_ROWS = 10;
const IMPACT_LABEL = { critical: "Critical", serious: "Serious", moderate: "Moderate", minor: "Minor" };

/** Plain text that can't break out of markdown or inject HTML. */
const text = (value, max = 160) => {
  const clean = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const clipped = clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  return clipped.replace(/[\\`*_{}[\]()<>#|!~&]/g, (char) => `&#${char.charCodeAt(0)};`);
};

/** Inline code for HTML snippets and selectors; backticks and pipes are swapped out. */
const code = (value, max = 90) => {
  const clean = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/`/g, "'")
    .replace(/\|/g, "¦");
  if (!clean) return "";
  return `\`${clean.length > max ? `${clean.slice(0, max - 1)}…` : clean}\``;
};

const safeUrl = (value) => (/^https:\/\/[^\s<>()]+$/.test(String(value ?? "")) ? value : "");

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

/**
 * True when this run becomes the baseline: a run on the baseline branch where
 * most pages could be checked (the same rule the GetWCAG backend uses).
 */
function setsBaseline(run, result) {
  const pages = (run.allowedPages || []).length;
  return Boolean(run.isBaseline) && pages > 0 && (result.failedPages || []).length / pages <= 0.5;
}

function headline(run, result, failed) {
  const { totals, newByImpact } = result;
  if (!result.hasBaseline) {
    return setsBaseline(run, result)
      ? `GetWCAG: baseline set, ${plural(totals.current, "issue", "issues")} found`
      : "GetWCAG: baseline not set yet";
  }
  if (totals.new === 0) return "GetWCAG: no new accessibility issues";
  const worst = ["critical", "serious", "moderate", "minor"].find((impact) => newByImpact[impact] > 0);
  const detail = worst ? ` (${newByImpact[worst]} ${worst})` : "";
  return `GetWCAG: ${plural(totals.new, "new accessibility issue", "new accessibility issues")}${detail}${
    failed ? "" : ", not blocking"
  }`;
}

/** How-to-fix guide on getWCAG for an axe rule id, else axe's own help page. */
function guideUrl(issue) {
  if (/^[a-z0-9-]{1,80}$/.test(issue.ruleId || "")) {
    return `https://getwcag.com/en/accessibility-guide/${issue.ruleId}`;
  }
  return safeUrl(issue.helpUrl) ? issue.helpUrl : null;
}

function issueRow(issue) {
  const url = guideUrl(issue);
  const title = url
    ? `[${text(issue.help || issue.ruleId)}](${url})`
    : text(issue.help || issue.ruleId);
  const pages = issue.pages.map((page) => code(page, 40)).join(" ");
  return `| ${IMPACT_LABEL[issue.impact] || "Minor"} | ${title} | ${pages} | ${code(issue.html || issue.target)} |`;
}

/**
 * Markdown for the pull request comment and the job summary.
 * Everything that comes from the scanned site is escaped or put in code.
 */
/** One line on how the pages were chosen, when the action found them itself. */
function discoveryLine(run, discovery) {
  if (!discovery || discovery.source === "none") return null;
  const checked = (run.allowedPages || []).length;
  const names = { sitemap: "your sitemap", links: "links on your site", "rendered links": "links on your site" };
  const from = [...new Set((discovery.sources || [discovery.source]).map((source) => names[source]).filter(Boolean))].join(
    " and ",
  );
  const pinned = discovery.pinned ? `, including ${plural(discovery.pinned, "pinned page", "pinned pages")}` : "";
  return `Checked ${checked} of ${discovery.found} pages found in ${from}: up to a few of each of ${plural(
    discovery.templates,
    "kind of page",
    "kinds of page",
  )}${pinned}.`;
}

/** "Ignored by your settings: #cookie, .chat (4 elements on 2 pages)". */
function ignoredLine(ignored) {
  if (!ignored || ignored.selectors.length === 0) return null;
  const list = ignored.selectors.slice(0, 8).map((sel) => code(sel, 60)).join(", ");
  const more = ignored.selectors.length > 8 ? ` and ${ignored.selectors.length - 8} more` : "";
  const counts = ignored.counted
    ? ignored.elements > 0
      ? ` (${plural(ignored.elements, "element", "elements")} on ${plural(ignored.pages, "page", "pages")})`
      : " (not found on the pages checked)"
    : "";
  return `Ignored by your settings: ${list}${more}${counts}.`;
}

/** "Page lists set in GetWCAG: 2 pages always checked, 1 never checked." */
function appListsLine(fromApp) {
  if (!fromApp || (!fromApp.always && !fromApp.never)) return null;
  const parts = [];
  if (fromApp.always) parts.push(`${plural(fromApp.always, "page", "pages")} always checked`);
  if (fromApp.never) parts.push(`${plural(fromApp.never, "path", "paths")} never checked`);
  return `Page lists set in GetWCAG: ${parts.join(", ")}.`;
}

function buildMarkdown({ run, result, failed, failOn, context, discovery = null, ignored = null, fromApp = null }) {
  const lines = [MARKER];
  const icon = failed ? "❌" : result.totals.new > 0 ? "⚠️" : "✅";
  lines.push(`### ${icon} ${headline(run, result, failed)}`, "");

  if (!result.hasBaseline) {
    lines.push(
      `Found ${plural(result.totals.current, "issue", "issues")} on ${plural(
        result.unbaselinedPages.length,
        "page",
        "pages",
      )}. ${
        setsBaseline(run, result)
          ? "This run is now the baseline: pull requests are compared with it, and only new issues are reported."
          : "New issues are reported once a run on your baseline branch has finished, which sets the baseline."
      }`,
      "",
    );
  } else {
    lines.push("| New | Fixed | Still open |", "| --- | --- | --- |");
    lines.push(`| ${result.totals.new} | ${result.totals.fixed} | ${result.totals.existing} |`, "");
    const sha = result.baseline?.commitSha ? code(result.baseline.commitSha.slice(0, 7)) : "the default branch";
    lines.push(
      `Compared with ${sha} on ${plural(result.comparedPages.length, "page", "pages")}. Fails on new ${
        failOn === "none" ? "issues: off" : `${failOn} issues or worse`
      }.`,
      "",
    );
  }

  const pagesLine = discoveryLine(run, discovery);
  if (pagesLine) lines.push(pagesLine, "");
  const appLine = appListsLine(fromApp);
  if (appLine) lines.push(appLine, "");
  const ignoreLine = ignoredLine(ignored);
  if (ignoreLine) lines.push(ignoreLine, "");

  if (result.newIssues.length > 0) {
    lines.push("**New issues**", "", "| Impact | Issue | Pages | Element |", "| --- | --- | --- | --- |");
    result.newIssues.slice(0, MAX_ROWS).forEach((issue) => lines.push(issueRow(issue)));
    if (result.totals.new > MAX_ROWS) lines.push("", `And ${result.totals.new - MAX_ROWS} more in GetWCAG.`);
    lines.push("");
  }

  if (result.fixedIssues.length > 0) {
    lines.push(
      `<details><summary>Fixed (${result.totals.fixed})</summary>`,
      "",
      "| Impact | Issue | Pages | Element |",
      "| --- | --- | --- | --- |",
    );
    result.fixedIssues.slice(0, MAX_ROWS).forEach((issue) => lines.push(issueRow(issue)));
    lines.push("", "</details>", "");
  }

  const notes = [];
  if (result.hasBaseline && result.unbaselinedPages.length > 0) {
    notes.push(
      `Not compared yet (not in the baseline): ${result.unbaselinedPages.map((p) => code(p, 40)).join(" ")}`,
    );
  }
  if (result.failedPages.length > 0) {
    notes.push(
      `Couldn't scan: ${result.failedPages.map((p) => `${code(p.path, 40)} (${text(p.error, 80)})`).join(", ")}`,
    );
  }
  // With discovery, picking fewer pages than were found is expected and shown above.
  if (run.trimmedPages > 0 && !discoveryLine(run, discovery)) {
    notes.push(`${plural(run.trimmedPages, "page was", "pages were")} left out to stay within the plan's pages per check.`);
  }
  notes.forEach((note) => lines.push(`- ${note}`));
  if (notes.length) lines.push("");

  const links = [];
  if (safeUrl(run.appUrl)) links.push(`[Open in GetWCAG](${run.appUrl})`);
  if (safeUrl(context.runUrl)) links.push(`[Workflow run](${context.runUrl})`);
  if (links.length) lines.push(links.join(" | "));

  return lines.join("\n");
}

function buildSkippedMarkdown(run) {
  const lines = [MARKER, "### ⚠️ GetWCAG: check skipped", "", text(run.message, 300)];
  if (safeUrl(run.appUrl)) lines.push("", `[Upgrade or manage CI in GetWCAG](${run.appUrl})`);
  return lines.join("\n");
}

module.exports = { MARKER, buildMarkdown, buildSkippedMarkdown, setsBaseline, text, code };
