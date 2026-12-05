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

function headline(result, failed) {
  const { totals, newByImpact } = result;
  if (!result.hasBaseline) return "getWCAG: baseline not set yet";
  if (totals.new === 0) return "getWCAG: no new accessibility issues";
  const worst = ["critical", "serious", "moderate", "minor"].find((impact) => newByImpact[impact] > 0);
  const detail = worst ? ` (${newByImpact[worst]} ${worst})` : "";
  return `getWCAG: ${plural(totals.new, "new accessibility issue", "new accessibility issues")}${detail}${
    failed ? "" : ", not blocking"
  }`;
}

function issueRow(issue) {
  const title = safeUrl(issue.helpUrl)
    ? `[${text(issue.help || issue.ruleId)}](${issue.helpUrl})`
    : text(issue.help || issue.ruleId);
  const pages = issue.pages.map((page) => code(page, 40)).join(" ");
  return `| ${IMPACT_LABEL[issue.impact] || "Minor"} | ${title} | ${pages} | ${code(issue.html || issue.target)} |`;
}

/**
 * Markdown for the pull request comment and the job summary.
 * Everything that comes from the scanned site is escaped or put in code.
 */
function buildMarkdown({ run, result, failed, failOn, context }) {
  const lines = [MARKER];
  const icon = failed ? "❌" : result.totals.new > 0 ? "⚠️" : "✅";
  lines.push(`### ${icon} ${headline(result, failed)}`, "");

  if (!result.hasBaseline) {
    lines.push(
      `Found ${plural(result.totals.current, "issue", "issues")} on ${plural(
        result.unbaselinedPages.length,
        "page",
        "pages",
      )}. New issues are reported once a run on the default branch has finished, which sets the baseline.`,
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

  if (result.newIssues.length > 0) {
    lines.push("**New issues**", "", "| Impact | Issue | Pages | Element |", "| --- | --- | --- | --- |");
    result.newIssues.slice(0, MAX_ROWS).forEach((issue) => lines.push(issueRow(issue)));
    if (result.totals.new > MAX_ROWS) lines.push("", `And ${result.totals.new - MAX_ROWS} more in getWCAG.`);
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
  if (run.trimmedPages > 0) {
    notes.push(`${plural(run.trimmedPages, "page was", "pages were")} left out to stay within the plan's pages per check.`);
  }
  notes.forEach((note) => lines.push(`- ${note}`));
  if (notes.length) lines.push("");

  const links = [];
  if (safeUrl(run.appUrl)) links.push(`[Open in getWCAG](${run.appUrl})`);
  if (safeUrl(context.runUrl)) links.push(`[Workflow run](${context.runUrl})`);
  if (links.length) lines.push(links.join(" | "));

  return lines.join("\n");
}

function buildSkippedMarkdown(run) {
  const lines = [MARKER, "### ⚠️ getWCAG: check skipped", "", text(run.message, 300)];
  if (safeUrl(run.appUrl)) lines.push("", `[Upgrade or manage CI in getWCAG](${run.appUrl})`);
  return lines.join("\n");
}

module.exports = { MARKER, buildMarkdown, buildSkippedMarkdown, text, code };
