const { ConfigError, readConfig, shouldFail } = require("./config");
const { readGithubContext } = require("./context");
const { createApi, VERSION } = require("./api");
const { startServer, waitForUrl } = require("./server");
const { launchBrowser, scanPage, mapPool } = require("./scan");
const { FINGERPRINT_VERSION } = require("./issueFingerprint");
const { buildMarkdown, buildSkippedMarkdown } = require("./report");
const gh = require("./github");

const PAGE_CONCURRENCY = 3;

async function report(config, context, markdown) {
  gh.writeSummary(markdown);
  if (!config.comment || !config.githubToken || !context.repository) return;

  const github = gh.createGithub({ token: config.githubToken, apiUrl: context.githubApiUrl });
  try {
    const prNumber =
      context.prNumber ??
      (context.eventName === "deployment_status" && context.commitSha
        ? await github.findPullRequest(context.repository, context.commitSha)
        : null);
    if (!prNumber) return;
    await github.upsertComment(context.repository, prNumber, markdown);
  } catch (error) {
    gh.warning(
      error.status === 403 || error.status === 404
        ? "Couldn't comment on the pull request. Add `permissions: pull-requests: write` to the workflow job."
        : `Couldn't comment on the pull request: ${error.message}`,
    );
  }
}

async function scanAll(config, run, api) {
  const browser = await launchBrowser(gh.log);
  try {
    await mapPool(run.allowedPages, PAGE_CONCURRENCY, async (path) => {
      const url = `${config.baseUrl}${path}`;
      const started = Date.now();
      try {
        const page = await scanPage(browser, url, { origin: config.origin, headers: config.headers });
        await api.savePage(run.runId, { path, url, ...page });
        gh.log(`Scanned ${path}: ${Object.keys(page.impacts).length} issues (${Date.now() - started} ms)`);
      } catch (error) {
        const message = String(error?.message || error).split("\n")[0].slice(0, 300);
        gh.warning(`Couldn't scan ${path}: ${message}`);
        await api.savePage(run.runId, { path, url, fingerprintVersion: FINGERPRINT_VERSION, error: message });
      }
    });
  } finally {
    await browser.close().catch(() => {});
  }
}

async function main() {
  let config;
  try {
    config = readConfig();
  } catch (error) {
    gh.error(error instanceof ConfigError ? error.message : `Invalid settings: ${error.message}`);
    gh.setOutput("result", "error");
    return 1;
  }
  gh.mask(config.apiKey);
  if (config.headers) Object.values(config.headers).forEach(gh.mask);

  const context = readGithubContext();

  if (!config.apiKey) {
    if (context.isFork) {
      gh.notice("Skipped: pull requests from forks don't get repository secrets, so there's no getWCAG key.");
      gh.setOutput("result", "skipped");
      return 0;
    }
    gh.error("api-key is empty. Add your getWCAG CI key as a secret and pass it as api-key.");
    gh.setOutput("result", "error");
    return 1;
  }
  if (!/^[a-f0-9]{7,64}$/i.test(context.commitSha)) {
    gh.error("Couldn't tell which commit this is. Run the action from a push, pull_request or deployment_status event.");
    gh.setOutput("result", "error");
    return 1;
  }

  const api = createApi({ apiUrl: config.apiUrl, apiKey: config.apiKey });
  let server = null;

  try {
    if (config.start) {
      gh.log(`Starting your app: ${config.start}`);
      server = startServer(config.start);
    }
    if (config.waitFor) {
      gh.log(`Waiting for ${config.waitFor}`);
      await waitForUrl(config.waitFor, config.waitTimeoutMs, server);
    }

    let run = await api.startRun({
      commitSha: context.commitSha,
      branch: context.branch || "unknown",
      defaultBranch: context.defaultBranch,
      event: context.eventName.replace(/[^a-z_]/g, "_").slice(0, 40) || "push",
      prNumber: context.prNumber,
      repository: context.repository || undefined,
      pages: config.pages,
      actionVersion: VERSION,
    });

    if (run.skipped) {
      gh.warning(`getWCAG check skipped: ${run.message}`);
      await report(config, context, buildSkippedMarkdown(run));
      gh.setOutput("result", "skipped");
      return 0;
    }

    gh.setOutput("run-id", run.runId);
    if (run.status !== "complete") {
      gh.log(`Checking ${run.allowedPages.length} pages on ${config.baseUrl}`);
      await scanAll(config, run, api);
      run = await api.completeRun(run.runId);
    } else {
      gh.log("This commit was already checked. Showing that result.");
    }

    const result = run.result;
    const failed = shouldFail(result.newByImpact, config.failOn);
    await report(config, context, buildMarkdown({ run, result, failed, failOn: config.failOn, context }));

    gh.setOutput("new-issues", result.totals.new);
    gh.setOutput("fixed-issues", result.totals.fixed);
    gh.setOutput("result", failed ? "failed" : "passed");

    if (failed) {
      gh.error(
        `getWCAG found ${result.totals.new} new accessibility ${result.totals.new === 1 ? "issue" : "issues"} at ${config.failOn} level or worse.`,
      );
      return 1;
    }
    const scanned = run.allowedPages?.length ?? 0;
    if (scanned > 0 && (result.failedPages?.length ?? 0) >= scanned) {
      gh.warning(
        `None of the ${scanned} pages could be scanned on ${config.baseUrl}, so nothing was compared. Check that the paths in pages exist.`,
      );
    }
    gh.log(`Done: ${result.totals.new} new, ${result.totals.fixed} fixed, ${result.totals.existing} still open.`);
    return 0;
  } catch (error) {
    const message = String(error?.message || error);
    gh.setOutput("result", "error");
    // A setup problem on the customer's side (app didn't start, bad key) is theirs to fix.
    const theirs = [400, 401, 409].includes(error?.status) || /start command|didn't answer/.test(message);
    if (config.failOnError || theirs) {
      gh.error(`getWCAG check couldn't finish: ${message}`);
      return 1;
    }
    gh.warning(`getWCAG check couldn't finish, so it isn't blocking this change: ${message}`);
    return 0;
  } finally {
    server?.stop();
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    gh.error(`Unexpected error: ${error?.stack || error}`);
    process.exit(1);
  },
);
