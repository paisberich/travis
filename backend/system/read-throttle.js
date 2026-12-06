/**
 * Shared sliding-window throttle for expensive read endpoints (SEC-02 / SEC-04).
 *
 * One instance is mounted on the documented expensive reads, so the policy cannot drift between
 * routes and there are no overlapping limiters on the same request. It is per process and in
 * memory, like the existing evaluate guard. Health and readiness routes are deliberately not
 * mounted, and internal service-to-service calls never pass through HTTP middleware.
 */
const { normalizeClientSource, resolveClientSource } = require('./client-source');

const DEFAULT_READ_WINDOW_MS = 10_000;
const DEFAULT_READ_MAX_PER_SOURCE = 60;
const DEFAULT_READ_MAX_TOTAL = 600;
const DEFAULT_READ_MAX_SOURCES = 1_000;

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.floor(parsed)));
}

function createReadThrottle({
  enabled = true,
  windowMs,
  maxPerSource,
  maxTotal,
  maxTrackedSources,
  now = Date.now
} = {}) {
  const settings = {
    enabled: enabled !== false,
    windowMs: boundedInteger(windowMs, DEFAULT_READ_WINDOW_MS, 1_000, 600_000),
    maxPerSource: boundedInteger(maxPerSource, DEFAULT_READ_MAX_PER_SOURCE, 1, 100_000),
    maxTotal: boundedInteger(maxTotal, DEFAULT_READ_MAX_TOTAL, 1, 1_000_000),
    maxTrackedSources: boundedInteger(maxTrackedSources, DEFAULT_READ_MAX_SOURCES, 1, 100_000)
  };

  const buckets = new Map();
  let globalWindowStart = null;
  let globalCount = 0;

  function rollGlobal(at) {
    if (globalWindowStart === null || at - globalWindowStart >= settings.windowMs) {
      globalWindowStart = at;
      globalCount = 0;
    }
  }

  function rollBucket(source, at) {
    const existing = buckets.get(source);
    const bucket = existing && at - existing.windowStart < settings.windowMs
      ? existing
      : { windowStart: at, count: 0 };
    return bucket;
  }

  /** Consumes one unit for `source` when allowed. Never throws and never stores unbounded state. */
  function check(source = 'unknown', at = now()) {
    if (!settings.enabled) return { allowed: true, reason: null, retryAfterMs: 0, remaining: null };

    const sourceKey = normalizeClientSource(source);
    rollGlobal(at);
    const bucket = rollBucket(sourceKey, at);

    if (globalCount >= settings.maxTotal) {
      return {
        allowed: false,
        reason: 'global_limit',
        retryAfterMs: Math.max(1, settings.windowMs - (at - globalWindowStart)),
        remaining: 0
      };
    }
    if (bucket.count >= settings.maxPerSource) {
      return {
        allowed: false,
        reason: 'source_limit',
        retryAfterMs: Math.max(1, settings.windowMs - (at - bucket.windowStart)),
        remaining: 0
      };
    }

    bucket.count += 1;
    globalCount += 1;
    // Refresh recency so the bounded map evicts idle sources, not the ones currently active.
    buckets.delete(sourceKey);
    buckets.set(sourceKey, bucket);
    while (buckets.size > settings.maxTrackedSources) {
      buckets.delete(buckets.keys().next().value);
    }
    return {
      allowed: true,
      reason: null,
      retryAfterMs: 0,
      remaining: Math.min(settings.maxPerSource - bucket.count, settings.maxTotal - globalCount)
    };
  }

  function getState(at = now()) {
    rollGlobal(at);
    return {
      ...settings,
      trackedSources: buckets.size,
      windowCount: globalCount,
      windowStartedAt: globalWindowStart === null ? null : new Date(globalWindowStart).toISOString()
    };
  }

  function reset() {
    buckets.clear();
    globalWindowStart = null;
    globalCount = 0;
  }

  return { check, getState, reset, settings: Object.freeze({ ...settings }) };
}

function createReadThrottleMiddleware({ throttle, sourceResolver = resolveClientSource } = {}) {
  if (!throttle || typeof throttle.check !== 'function') {
    throw new Error('A read throttle instance is required.');
  }
  return function readThrottleMiddleware(req, res, next) {
    const decision = throttle.check(sourceResolver(req));
    if (decision.allowed) return next();
    const retryAfterMs = Math.max(1, Math.ceil(decision.retryAfterMs));
    res.set('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1_000))));
    return res.status(429).json({
      error: 'rate_limited',
      message: 'Too many expensive read requests. Retry after the indicated delay.',
      reason: decision.reason,
      retryAfterMs,
      liveTradingEnabled: false
    });
  };
}

module.exports = {
  DEFAULT_READ_WINDOW_MS,
  DEFAULT_READ_MAX_PER_SOURCE,
  DEFAULT_READ_MAX_TOTAL,
  DEFAULT_READ_MAX_SOURCES,
  createReadThrottle,
  createReadThrottleMiddleware
};
