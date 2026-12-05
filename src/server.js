const { spawn } = require("child_process");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts the customer's app in the background (its own process group, so we can stop all of it). */
function startServer(command, cwd = process.env.GITHUB_WORKSPACE || process.cwd()) {
  const output = [];
  const keep = (chunk) => {
    output.push(...String(chunk).split("\n").filter(Boolean));
    if (output.length > 40) output.splice(0, output.length - 40);
  };

  const child = spawn("bash", ["-c", command], {
    cwd,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GETWCAG_API_KEY: "", GETWCAG_GITHUB_TOKEN: "" },
  });
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);

  let exitCode = null;
  child.on("exit", (code) => {
    exitCode = code ?? -1;
  });

  return {
    get exited() {
      return exitCode !== null;
    },
    exitCode: () => exitCode,
    lastOutput: () => {
      const tail = output.slice(-15).join("\n");
      return tail ? `\nLast output from your app:\n${tail}` : "";
    },
    stop() {
      if (exitCode !== null) return;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    },
  };
}

/** Waits until the URL answers (any status below 500). */
async function waitForUrl(url, timeoutMs, server) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server?.exited) {
      throw new Error(
        `Your start command stopped (exit code ${server.exitCode()}) before ${url} answered.${server.lastOutput()}`,
      );
    }
    try {
      const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
      if (response.status < 500) return;
    } catch {
      // Not up yet.
    }
    await sleep(500);
  }
  throw new Error(
    `${url} didn't answer within ${Math.round(timeoutMs / 1000)} seconds.${server ? server.lastOutput() : ""}`,
  );
}

module.exports = { startServer, waitForUrl };
