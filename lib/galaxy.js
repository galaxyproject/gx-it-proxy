// Asks Galaxy for the lifecycle state of an entry point the proxy cannot reach, so that it can tell the user whether
// the Interactive Tool is starting, stopping or has ended.

const { errorName } = require("./util");

const STATES = new Set([
  "starting",
  "running",
  "stopping",
  "ended",
  "not_found",
]);

// Galaxy's job states. Anything else Galaxy might send is dropped rather than shown to users.
const JOB_STATES = new Set([
  "new",
  "resubmitted",
  "upload",
  "waiting",
  "queued",
  "running",
  "finishing",
  "ok",
  "error",
  "failed",
  "paused",
  "deleting",
  "deleted",
  "stop",
  "stopped",
  "skipped",
]);

const GalaxyStateClient = function (options) {
  const base = options.galaxyUrl.endsWith("/")
    ? options.galaxyUrl
    : options.galaxyUrl + "/";
  this.baseUrl = base;
  this.cacheMs = options.cacheMs ?? 5000;
  this.timeoutMs = options.timeoutMs ?? 3000;
  this.cache = new Map();
  this.lastOk = null;
  this.lastError = null;
  this.lastErrorAt = null;
};

// Resolves to {state, jobState}, or null if Galaxy could not answer. Answers, including null, are cached so that
// many open tabs polling the same Interactive Tool do not each reach Galaxy.
GalaxyStateClient.prototype.state = function (key, token) {
  const now = Date.now();
  const cacheKey = key + ":" + token;
  const cached = this.cache.get(cacheKey);
  if (cached && cached.expires > now) {
    return cached.promise;
  }
  this.evictExpired(now);
  const promise = this.fetchState(key, token);
  this.cache.set(cacheKey, { expires: now + this.cacheMs, promise });
  return promise;
};

GalaxyStateClient.prototype.evictExpired = function (now) {
  for (const [cacheKey, cached] of this.cache) {
    if (cached.expires <= now) {
      this.cache.delete(cacheKey);
    }
  }
};

GalaxyStateClient.prototype.fetchState = async function (key, token) {
  // Galaxy reads a "key" query parameter as an API key, so the entry point's key goes in the path.
  const url = new URL(
    `api/entry_points/${encodeURIComponent(key)}/proxy_state`,
    this.baseUrl,
  );
  url.searchParams.set("token", token);
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      throw Object.assign(new Error(`Galaxy returned ${response.status}`), {
        code: `HTTP ${response.status}`,
      });
    }
    const body = await response.json();
    if (!STATES.has(body.state)) {
      throw Object.assign(new Error(`Unknown state ${body.state}`), {
        code: "BadState",
      });
    }
    this.lastOk = new Date();
    return {
      state: body.state,
      jobState: JOB_STATES.has(body.job_state) ? body.job_state : null,
    };
  } catch (err) {
    this.lastError = errorName(err);
    this.lastErrorAt = new Date();
    console.log(`Galaxy entry point state lookup failed: ${err.message}`);
    return null;
  }
};

GalaxyStateClient.prototype.status = function () {
  return {
    url_configured: true,
    last_ok: this.lastOk && this.lastOk.toISOString(),
    last_error: this.lastError,
    last_error_at: this.lastErrorAt && this.lastErrorAt.toISOString(),
  };
};

exports.GalaxyStateClient = GalaxyStateClient;
