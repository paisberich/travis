/**
 * Bounded request guard for expensive endpoints.
 *
 * It is deliberately queue-free: an over-limit request is refused immediately with a
 * machine-readable code and a retry hint rather than being parked in an unbounded backlog.
 * State is per process and in memory, so it protects a single instance, not a fleet.
 */
function createRequestGuard({ minIntervalMs = 1_000, maxConcurrent = 1, now = Date.now } = {}) {
  const interval = Number.isFinite(minIntervalMs) && minIntervalMs > 0 ? minIntervalMs : 0;
  const concurrency = Number.isFinite(maxConcurrent) && maxConcurrent >= 1 ? Math.floor(maxConcurrent) : 1;

  let inFlight = 0;
  let lastStartedAt = null;

  function acquire() {
    if (inFlight >= concurrency) {
      return { ok: false, code: 'concurrency_limited', retryAfterMs: 0 };
    }
    if (lastStartedAt !== null && interval > 0) {
      const elapsed = now() - lastStartedAt;
      if (elapsed < interval) {
        return { ok: false, code: 'rate_limited', retryAfterMs: interval - elapsed };
      }
    }

    inFlight += 1;
    lastStartedAt = now();
    let released = false;

    return {
      ok: true,
      release() {
        if (released) return;
        released = true;
        inFlight = Math.max(0, inFlight - 1);
      }
    };
  }

  return {
    acquire,
    getState: () => ({ inFlight, lastStartedAt, minIntervalMs: interval, maxConcurrent: concurrency })
  };
}

module.exports = {
  createRequestGuard
};
