const { ConfigError, readConfig, shouldFail } = require("./config");
const { readGithubContext } = require("./context");
const { createApi, VERSION } = require("./api");
const { mergePageLists } = require("./pagelists");
const { startServer, waitForUrl } = require("./server");
const { launchBrowser, scanPage, renderLinks, mapPool, RESULT_VERSION } = require("./scan");
const { discoverPages } = require("./discover");
const { buildMarkdown, buildSkippedMarkdown, setsBaseline } = require("./report");
const gh = require("./github");
const { redactMessage, redactText } = require("./redact");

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

async function scanAll(config, run, api, getBrowser, stats) {
  const browser = await getBrowser();
  await mapPool(run.allowedPages, PAGE_CONCURRENCY, async (path) => {
    const url = `${config.baseUrl}${path}`;
    const started = Date.now();
    try {
      const { elements, ignored, ...page } = await scanPage(browser, url, {
        origin: config.origin,
        headers: config.headers,
        hideText: config.hideText,
        ignore: config.ignore,
      });
      if (ignored) {
        stats.ignoredElements += ignored.elements;
        if (ignored.elements > 0) stats.ignoredPages += 1;
        for (const selector of ignored.invalid) stats.invalidIgnore.add(selector);
      }
      await api.savePage(run.runId, { path, url, ...page });
      gh.log(
        `Scanned ${path}: ${elements} failing ${elements === 1 ? "element" : "elements"} (${Date.now() - started} ms)`,
      );
    } catch (error) {
      const message = redactMessage(String(error?.message || error).split("\n")[0]).slice(0, 300);
      gh.warning(`Couldn't scan ${path}: ${message}`);
      await api.savePage(run.runId, { path, url, fingerprintVersion: RESULT_VERSION, error: message });
    }
  });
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
      gh.notice("Skipped: pull requests from forks don't get repository secrets, so there's no GetWCAG key.");
      gh.setOutput("result", "skipped");
      return 0;
    }
    gh.error("api-key is empty. Add your GetWCAG CI key as a secret and pass it as api-key.");
    gh.setOutput("result", "error");
    return 1;
  }
  if (!/^[a-f0-9]{7,64}$/i.test(context.commitSha)) {
    gh.error("Couldn't tell which commit this is. Run the action from a push, pull_request or deployment_status event.");
    gh.setOutput("result", "error");
    return 1;
  }

  const api = createApi({ apiUrl: config.apiUrl, apiKey: config.apiKey });

  // Page lists set in GetWCAG. Asked for first, so a wrong key stops the job
  // before the app is started.
  let fromApp = { always: 0, never: 0 };
  try {
    const merged = mergePageLists(config, await api.getConfig());
    config.pages = merged.pages;
    config.exclude = merged.exclude;
    fromApp = merged.fromApp;
    if (fromApp.always || fromApp.never) {
      gh.log(
        `Page lists from GetWCAG: ${fromApp.always} always checked, ${fromApp.never} never checked.`,
      );
    }
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      gh.error(`GetWCAG didn't accept the key: ${redactMessage(error.message)}. Check the api-key secret.`);
      gh.setOutput("result", "error");
      return 1;
    }
    gh.warning(`Couldn't read the page lists from GetWCAG, continuing without them: ${redactMessage(error.message)}`);
  }
  let server = null;
  // One browser for finding pages and checking them, started only when needed.
  let browserPromise = null;
  const getBrowser = () => (browserPromise ??= launchBrowser(gh.log));

  try {
    if (config.start) {
      gh.log(`Starting your app: ${config.start}`);
      server = startServer(config.start);
    }
    if (config.waitFor) {
      gh.log(`Waiting for ${config.waitFor}`);
      await waitForUrl(config.waitFor, config.waitTimeoutMs, server);
    }

    let pages = config.pages.length ? config.pages : ["/"];
    let discovery = null;
    if (config.discover) {
      try {
        const found = await discoverPages({
          baseUrl: config.baseUrl,
          headers: config.headers,
          pinned: config.pages,
          exclude: config.exclude,
          perTemplate: config.perTemplate,
          log: gh.log,
          render: async (path) => {
            const url = `${config.baseUrl}${path}`;
            const page = await renderLinks(await getBrowser(), url, { origin: config.origin, headers: config.headers });
            if (!page.ok) return page;
            const { toPath } = require("./discover");
            const base = new URL(`${config.baseUrl}/`);
            return { ...page, finalPath: toPath(page.finalUrl, base) };
          },
        });
        if (found.pages.length > 0) pages = found.pages;
        discovery = found.summary;
      } catch (error) {
        gh.warning(`Couldn't find pages automatically, checking ${pages.join(", ")}: ${redactMessage(error.message)}`);
      }
    }

    const ignoreStats = { ignoredElements: 0, ignoredPages: 0, invalidIgnore: new Set(), scanned: false };
    let run = await api.startRun({
      commitSha: context.commitSha,
      branch: context.branch || "unknown",
      defaultBranch: context.defaultBranch,
      event: context.eventName.replace(/[^a-z_]/g, "_").slice(0, 40) || "push",
      prNumber: context.prNumber,
      repository: context.repository || undefined,
      // Cleaned like everything else that's sent: no emails, tokens or long numbers.
      title: context.title ? redactText(context.title).slice(0, 120) : undefined,
      pages,
      actionVersion: `action/${VERSION}`,
      fingerprintVersion: RESULT_VERSION,
      // 2 or more when someone clicked "Re-run jobs": then the pages are checked again.
      attempt: Math.max(1, Number.parseInt(process.env.GITHUB_RUN_ATTEMPT || "1", 10) || 1),
    });

    if (run.skipped) {
      gh.warning(`GetWCAG check skipped: ${run.message}`);
      await report(config, context, buildSkippedMarkdown(run));
      gh.setOutput("result", "skipped");
      return 0;
    }

    gh.setOutput("run-id", run.runId);
    if (run.status !== "complete") {
      gh.log(`Checking ${run.allowedPages.length} pages on ${config.baseUrl}`);
      ignoreStats.scanned = true;
      await scanAll(config, run, api, getBrowser, ignoreStats);
      for (const selector of ignoreStats.invalidIgnore) {
        gh.warning(`ignore: "${selector}" isn't a valid CSS selector, so it was left out.`);
      }
      run = await api.completeRun(run.runId);
    } else {
      gh.log('This commit was already checked. Showing that result. Use "Re-run jobs" in GitHub to check it again.');
    }

    const result = run.result;
    const ignored = config.ignore.length
      ? {
          selectors: config.ignore.filter((sel) => !ignoreStats.invalidIgnore.has(sel)),
          elements: ignoreStats.ignoredElements,
          pages: ignoreStats.ignoredPages,
          // A reused result wasn't scanned now, so there are no counts to show.
          counted: ignoreStats.scanned,
        }
      : null;
    const failed = shouldFail(result.newByImpact, config.failOn);
    await report(
      config,
      context,
      buildMarkdown({ run, result, failed, failOn: config.failOn, context, discovery, ignored, fromApp }),
    );

    gh.setOutput("new-issues", result.totals.new);
    gh.setOutput("fixed-issues", result.totals.fixed);
    gh.setOutput("result", failed ? "failed" : "passed");

    if (failed) {
      gh.error(
        `GetWCAG found ${result.totals.new} new accessibility ${result.totals.new === 1 ? "issue" : "issues"} at ${config.failOn} level or worse.`,
      );
      return 1;
    }
    const scanned = run.allowedPages?.length ?? 0;
    if (scanned > 0 && (result.failedPages?.length ?? 0) >= scanned) {
      gh.warning(
        `None of the ${scanned} pages could be scanned on ${config.baseUrl}, so nothing was compared. Check that the paths in pages exist.`,
      );
    }
    const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    if (!result.hasBaseline) {
      // Nothing to compare with yet, so there's no "new" or "fixed": say what was found.
      gh.log(
        `Done: ${count(result.totals.current, "issue", "issues")} found. ${
          setsBaseline(run, result)
            ? "This run is now the baseline that pull requests are compared with."
            : "New issues are reported once a run on your baseline branch has finished."
        }`,
      );
    } else {
      gh.log(`Done: ${result.totals.new} new, ${result.totals.fixed} fixed, ${result.totals.existing} still open.`);
    }
    return 0;
  } catch (error) {
    const message = String(error?.message || error);
    gh.setOutput("result", "error");
    // A setup problem on the customer's side (app didn't start, bad key) is theirs to fix.
    const theirs = [400, 401, 409].includes(error?.status) || /start command|didn't answer/.test(message);
    if (config.failOnError || theirs) {
      gh.error(`GetWCAG check couldn't finish: ${message}`);
      return 1;
    }
    gh.warning(`GetWCAG check couldn't finish, so it isn't blocking this change: ${message}`);
    return 0;
  } finally {
    if (browserPromise) await browserPromise.then((browser) => browser.close()).catch(() => {});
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
