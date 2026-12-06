const zlib = require("zlib");
const VERSION = require("../package.json").version;

// Larger uploads are gzipped: HTML snippets compress 5 to 10 times.
const COMPRESS_FROM_BYTES = 32 * 1024;

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Small client for the getWCAG CI API, with timeouts and retries. */
function createApi({ apiUrl, apiKey, timeoutMs = 30000, retries = 3 }) {
  async function request(method, path, body) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const json = body === undefined ? undefined : JSON.stringify(body);
        const compress = json !== undefined && json.length >= COMPRESS_FROM_BYTES;
        const response = await fetch(`${apiUrl}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            ...(compress ? { "content-encoding": "gzip" } : {}),
            "user-agent": `getwcag-scan-action/${VERSION}`,
          },
          body: compress ? zlib.gzipSync(json) : json,
          signal: controller.signal,
        });
        const text = await response.text();
        let data = {};
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          data = {};
        }

        if (response.ok) return data;

        const message = data.msg || data.error || `GetWCAG API returned ${response.status}`;
        const retryable = response.status === 429 || response.status >= 500;
        if (!retryable || attempt === retries) throw new ApiError(message, response.status);

        const retryAfter = Number(response.headers.get("retry-after"));
        lastError = new ApiError(message, response.status);
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt);
      } catch (error) {
        if (error instanceof ApiError) throw error;
        lastError = error;
        if (attempt === retries) break;
        await sleep(1000 * 2 ** attempt);
      } finally {
        clearTimeout(timer);
      }
    }
    throw new ApiError(
      `Couldn't reach GetWCAG (${lastError?.name === "AbortError" ? "timed out" : lastError?.message || "network error"})`,
      0,
    );
  }

  return {
    getConfig: () => request("GET", "/ci/v1/config"),
    startRun: (body) => request("POST", "/ci/v1/runs", body),
    savePage: (runId, body) => request("PUT", `/ci/v1/runs/${runId}/pages`, body),
    completeRun: (runId) => request("POST", `/ci/v1/runs/${runId}/complete`, {}),
  };
}

module.exports = { createApi, ApiError, VERSION };
