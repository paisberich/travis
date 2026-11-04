const { createHash } = require('node:crypto');
const { TtlCache } = require('./cache');

class ProviderError extends Error {
  constructor(provider, code, message, { status = null, retryable = false } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.provider = provider;
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

function retryAfterMs(value, now, maxBackoffMs) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.min(maxBackoffMs, Math.max(0, seconds * 1000));
  const date = Date.parse(value);
  if (!Number.isFinite(date)) return null;
  return Math.min(maxBackoffMs, Math.max(0, date - now()));
}

class RateLimiter {
  constructor({ minIntervalMs = 0, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.now = now;
    this.sleep = sleep;
    this.nextAllowedAt = 0;
  }

  async acquire() {
    const now = this.now();
    const delay = Math.max(0, this.nextAllowedAt - now);
    this.nextAllowedAt = Math.max(now, this.nextAllowedAt) + this.minIntervalMs;
    if (delay > 0) await this.sleep(delay);
  }
}

class HttpJsonClient {
  constructor({
    provider,
    fetchImpl = globalThis.fetch,
    timeoutMs = 8_000,
    retries = 2,
    retryBaseMs = 250,
    maxBackoffMs = 2_000,
    cache = new TtlCache(),
    cacheTtlMs = 15_000,
    staleCacheTtlMs = 60_000,
    minIntervalMs = 0,
    now = Date.now,
    sleep
  }) {
    if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required.');
    this.provider = provider;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.retries = retries;
    this.retryBaseMs = retryBaseMs;
    this.maxBackoffMs = maxBackoffMs;
    this.cache = cache;
    this.cacheTtlMs = cacheTtlMs;
    this.staleCacheTtlMs = staleCacheTtlMs;
    this.now = now;
    this.sleep = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.rateLimiter = new RateLimiter({ minIntervalMs, now, sleep: this.sleep });
    // Connectivity is derived from real completed requests only. A cache hit is deliberately not
    // treated as fresh provider health, and an unsuccessful request is never reported as zero data.
    this.health = {
      status: 'unverified',
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastErrorCode: null,
      consecutiveFailures: 0,
      lastLatencyMs: null
    };
  }

  /** Sanitized provider health for read-only status endpoints. Never includes URLs or payloads. */
  getHealth() {
    return { provider: this.provider, ...this.health };
  }

  async requestJson({ url, method = 'GET', headers = {}, body, cacheKey, cacheTtlMs, staleCacheTtlMs, cache = true }) {
    const bodyText = body === undefined ? '' : JSON.stringify(body);
    const requestHash = createHash('sha256').update(`${method}:${url}:${bodyText}`).digest('hex');
    const key = `${this.provider}:${cacheKey || requestHash}`;
    const loader = () => this.#loadJson({ url, method, headers, bodyText });

    if (!cache) return loader();

    return this.cache.getOrLoad(key, loader, {
      ttlMs: cacheTtlMs ?? this.cacheTtlMs,
      staleTtlMs: staleCacheTtlMs ?? this.staleCacheTtlMs
    });
  }

  async #loadJson(request) {
    const startedAt = this.now();
    try {
      const result = await this.#loadJsonInner(request);
      const completedAt = this.now();
      this.health.status = 'reachable';
      this.health.lastAttemptAt = new Date(startedAt).toISOString();
      this.health.lastSuccessAt = new Date(completedAt).toISOString();
      this.health.lastErrorCode = null;
      this.health.consecutiveFailures = 0;
      this.health.lastLatencyMs = Math.max(0, completedAt - startedAt);
      return result;
    } catch (error) {
      this.health.status = 'unreachable';
      this.health.lastAttemptAt = new Date(startedAt).toISOString();
      this.health.lastFailureAt = new Date(this.now()).toISOString();
      this.health.lastErrorCode = typeof error?.code === 'string' ? error.code : 'unknown_error';
      this.health.consecutiveFailures += 1;
      this.health.lastLatencyMs = null;
      throw error;
    }
  }

  async #loadJsonInner({ url, method, headers, bodyText }) {
    let lastError;

    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      await this.rateLimiter.acquire();
      const controller = new AbortController();
      let rejectOnAbort;
      const abortPromise = new Promise((resolve, reject) => {
        rejectOnAbort = () => {
          const error = new Error('Request timed out.');
          error.name = 'AbortError';
          reject(error);
        };
        controller.signal.addEventListener('abort', rejectOnAbort, { once: true });
      });
      const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
      let response;

      try {
        response = await Promise.race([this.fetchImpl(url, {
          method,
          headers: { accept: 'application/json', ...headers },
          body: bodyText || undefined,
          signal: controller.signal
        }), abortPromise]);
      } catch (error) {
        clearTimeout(timeout);
        controller.signal.removeEventListener('abort', rejectOnAbort);
        const timedOut = error?.name === 'AbortError' || controller.signal.aborted;
        lastError = new ProviderError(
          this.provider,
          timedOut ? 'timeout' : 'network_error',
          timedOut ? `${this.provider} request timed out.` : `${this.provider} network request failed.`,
          { retryable: true }
        );
        if (attempt < this.retries) {
          await this.sleep(Math.min(this.maxBackoffMs, this.retryBaseMs * (2 ** attempt)));
          continue;
        }
        throw lastError;
      }

      if (!response?.ok) {
        clearTimeout(timeout);
        controller.signal.removeEventListener('abort', rejectOnAbort);
        const status = Number(response?.status) || 0;
        const retryable = status === 429 || status >= 500 || status === 0;
        lastError = new ProviderError(
          this.provider,
          status === 429 ? 'rate_limited' : 'http_error',
          status === 429 ? `${this.provider} rate limit reached.` : `${this.provider} returned an HTTP error.`,
          { status, retryable }
        );
        if (retryable && attempt < this.retries) {
          const serverDelay = retryAfterMs(response.headers?.get?.('retry-after'), this.now, this.maxBackoffMs);
          const delay = serverDelay ?? Math.min(this.maxBackoffMs, this.retryBaseMs * (2 ** attempt));
          await this.sleep(delay);
          continue;
        }
        throw lastError;
      }

      try {
        const data = await Promise.race([response.json(), abortPromise]);
        clearTimeout(timeout);
        controller.signal.removeEventListener('abort', rejectOnAbort);
        return { data, fetchedAt: this.now() };
      } catch (error) {
        clearTimeout(timeout);
        controller.signal.removeEventListener('abort', rejectOnAbort);
        const timedOut = error?.name === 'AbortError' || controller.signal.aborted;
        if (timedOut) {
          lastError = new ProviderError(
            this.provider,
            'timeout',
            `${this.provider} request timed out.`,
            { retryable: true }
          );
          if (attempt < this.retries) {
            await this.sleep(Math.min(this.maxBackoffMs, this.retryBaseMs * (2 ** attempt)));
            continue;
          }
          throw lastError;
        }
        throw new ProviderError(this.provider, 'malformed_json', `${this.provider} returned malformed JSON.`);
      }
    }

    throw lastError || new ProviderError(this.provider, 'unknown_error', `${this.provider} request failed.`);
  }
}

module.exports = { HttpJsonClient, ProviderError, RateLimiter };
