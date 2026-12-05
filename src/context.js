const fs = require("fs");

/** What we need to know about the GitHub event that triggered the workflow. */
function readGithubContext(env = process.env) {
  let event = {};
  try {
    event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    // Not running in GitHub Actions (or no event file): fall back to env.
  }

  const eventName = String(env.GITHUB_EVENT_NAME || "push").toLowerCase();
  const pr = event.pull_request || null;
  const deployment = eventName === "deployment_status" ? event.deployment || null : null;

  const commitSha = pr?.head?.sha || deployment?.sha || env.GITHUB_SHA || "";
  const branch = pr
    ? pr.head?.ref || env.GITHUB_HEAD_REF || ""
    : deployment?.ref || env.GITHUB_REF_NAME || "";
  const repository = env.GITHUB_REPOSITORY || event.repository?.full_name || "";
  const isFork = Boolean(
    pr && pr.head?.repo?.full_name && pr.head.repo.full_name !== repository,
  );

  return {
    eventName,
    commitSha,
    branch,
    defaultBranch: event.repository?.default_branch || "",
    prNumber: pr?.number ?? null,
    repository,
    isFork,
    githubApiUrl: (env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, ""),
    runUrl:
      env.GITHUB_SERVER_URL && repository && env.GITHUB_RUN_ID
        ? `${env.GITHUB_SERVER_URL}/${repository}/actions/runs/${env.GITHUB_RUN_ID}`
        : "",
  };
}

module.exports = { readGithubContext };
