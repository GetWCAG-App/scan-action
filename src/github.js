const fs = require("fs");
const { MARKER } = require("./report");

function createGithub({ token, apiUrl }) {
  async function request(method, path, body) {
    const response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "content-type": "application/json",
        "user-agent": "getwcag-scan-action",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      const error = new Error(`GitHub API ${method} ${path.split("?")[0]} returned ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.status === 204 ? null : response.json();
  }

  /** For deployment_status events: the open pull request for a commit, if any. */
  async function findPullRequest(repository, sha) {
    const pulls = await request("GET", `/repos/${repository}/commits/${sha}/pulls`);
    const open = (pulls || []).find((pull) => pull.state === "open");
    return open?.number ?? null;
  }

  /** One comment per pull request, updated on every push instead of piling up. */
  async function upsertComment(repository, prNumber, body) {
    for (let page = 1; page <= 10; page++) {
      const comments = await request(
        "GET",
        `/repos/${repository}/issues/${prNumber}/comments?per_page=100&page=${page}`,
      );
      const existing = (comments || []).find((comment) => String(comment.body || "").startsWith(MARKER));
      if (existing) {
        await request("PATCH", `/repos/${repository}/issues/comments/${existing.id}`, { body });
        return "updated";
      }
      if (!comments || comments.length < 100) break;
    }
    await request("POST", `/repos/${repository}/issues/${prNumber}/comments`, { body });
    return "created";
  }

  return { findPullRequest, upsertComment };
}

// Workflow commands and files (https://docs.github.com/actions/reference/workflow-commands)
const escapeData = (value) => String(value).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const log = (message) => console.log(message);
const notice = (message) => console.log(`::notice::${escapeData(message)}`);
const warning = (message) => console.log(`::warning::${escapeData(message)}`);
const error = (message) => console.log(`::error::${escapeData(message)}`);
const mask = (value) => value && console.log(`::add-mask::${escapeData(value)}`);

function setOutput(name, value) {
  if (!process.env.GITHUB_OUTPUT) return;
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${String(value).replace(/[\r\n]/g, " ")}\n`);
}

function writeSummary(markdown) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

module.exports = { createGithub, log, notice, warning, error, mask, setOutput, writeSummary };
