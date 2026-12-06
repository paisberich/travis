/**
 * Bounded security-audit admission (SEC-01).
 *
 * Every refused control request used to append one `trade_journal` row, so an anonymous caller
 * could grow the database without bound. This module keeps the audit meaningful while bounding
 * persistence:
 *
 * - the first refusal for each `(source, reason, method, path)` window is recorded in full;
 * - repeated refusals in the same window are counted, not written row by row;
 * - the window has a hard cap of detailed rows, after which one aggregate row states how many
 *   attempts were suppressed;
 * - when the window rolls over, one final aggregate row reports the remaining suppressed counts.
 *
 * A window therefore writes at most `maxEventsPerWindow + 2` rows. Suppression is never silent:
 * the aggregate row carries the suppressed count and a per-reason breakdown. Source identities are
 * hashed with SHA-256 so attacker addresses do not become durable public journal data.
 */
const crypto = require('node:crypto');
const { normalizeClientSource } = require('./client-source');

const DEFAULT_AUDIT_WINDOW_MS = 60_000;
const DEFAULT_AUDIT_MAX_EVENTS = 20;
const DEFAULT_AUDIT_MAX_SOURCES = 200;
const MIN_AUDIT_WINDOW_MS = 1_000;
const MAX_AUDIT_WINDOW_MS = 3_600_000;

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.floor(parsed)));
}

function sourceReference(source) {
  return crypto.createHash('sha256').update(source).digest('hex').slice(0, 12);
}

function createSecurityAuditThrottle({
  windowMs,
  maxEventsPerWindow,
  maxTrackedSources,
  now = Date.now
} = {}) {
  const settings = {
    windowMs: boundedInteger(windowMs, DEFAULT_AUDIT_WINDOW_MS, MIN_AUDIT_WINDOW_MS, MAX_AUDIT_WINDOW_MS),
    maxEventsPerWindow: boundedInteger(maxEventsPerWindow, DEFAULT_AUDIT_MAX_EVENTS, 1, 500),
    maxTrackedSources: boundedInteger(maxTrackedSources, DEFAULT_AUDIT_MAX_SOURCES, 1, 5_000)
  };

  let windowStart = null;
  let persistedEvents = 0;
  let suppressed = 0;
  let suppressedSinceSummary = 0;
  let capSummarySent = false;
  const keys = new Set();
  const trackedSources = new Set();
  const suppressedReasons = new Map();

  function startWindow(at) {
    windowStart = at;
    persistedEvents = 0;
    suppressed = 0;
    suppressedSinceSummary = 0;
    capSummarySent = false;
    keys.clear();
    trackedSources.clear();
    suppressedReasons.clear();
  }

  function summaryEvent(at, label) {
    const reasons = Object.fromEntries(suppressedReasons);
    const count = suppressedSinceSummary;
    const payload = {
      outcome: 'suppressed',
      reason: 'audit_throttle',
      detail: label,
      windowStartedAt: new Date(windowStart).toISOString(),
      windowEndedAt: new Date(at).toISOString(),
      suppressed: count,
      suppressedTotal: suppressed,
      persistedEvents,
      reasons
    };
    return {
      stage: 'system',
      summary: `Security audit ${label}: ${count} unauthorized control attempt(s) suppressed (${persistedEvents} recorded this window).`,
      payload
    };
  }

  function rollover(at) {
    const events = [];
    if (windowStart === null) {
      startWindow(at);
      return events;
    }
    if (at - windowStart < settings.windowMs) return events;
    if (suppressedSinceSummary > 0) events.push(summaryEvent(at, 'window summary'));
    startWindow(at);
    return events;
  }

  /**
   * Admits one refused control attempt. Returns the journal entries to append (0-2) and whether
   * this attempt was recorded in detail or only counted in an aggregate.
   */
  function record({
    source = 'unknown',
    reason = 'unauthorized',
    method = '',
    path = '',
    controlSurface = 'disabled',
    at = now()
  } = {}) {
    const events = rollover(at);
    const normalizedSource = normalizeClientSource(source);
    const canTrackSource = trackedSources.has(normalizedSource) || trackedSources.size < settings.maxTrackedSources;
    const sourceKey = canTrackSource ? normalizedSource : 'overflow';
    if (canTrackSource) trackedSources.add(normalizedSource);

    const key = `${sourceKey}|${reason}|${method}|${path}`;
    if (!keys.has(key) && persistedEvents < settings.maxEventsPerWindow) {
      keys.add(key);
      persistedEvents += 1;
      events.push({
        stage: 'system',
        summary: `Rejected unauthenticated ${method} ${path} (${reason}).`,
        payload: {
          outcome: reason === 'invalid_csrf' ? 'invalid_csrf' : 'unauthorized',
          reason,
          method,
          path,
          controlSurface,
          sourceRef: sourceReference(normalizedSource)
        }
      });
      return { persisted: true, events };
    }

    suppressed += 1;
    suppressedSinceSummary += 1;
    const reasonKey = String(reason).slice(0, 64);
    suppressedReasons.set(reasonKey, (suppressedReasons.get(reasonKey) ?? 0) + 1);

    // One aggregate row reports the suppressed attempts as soon as the detail cap is reached.
    if (persistedEvents >= settings.maxEventsPerWindow && !capSummarySent) {
      capSummarySent = true;
      events.push(summaryEvent(at, 'window cap'));
      suppressedSinceSummary = 0;
    }
    return { persisted: false, events };
  }

  /** Forces the current window summary (used by shutdown hooks and deterministic tests). */
  function flush(at = now()) {
    const events = [];
    if (windowStart === null) return events;
    if (suppressedSinceSummary > 0) events.push(summaryEvent(at, 'window summary'));
    startWindow(at);
    return events;
  }

  function getState() {
    return {
      windowStartedAt: windowStart === null ? null : new Date(windowStart).toISOString(),
      windowMs: settings.windowMs,
      maxEventsPerWindow: settings.maxEventsPerWindow,
      persistedEvents,
      suppressed,
      suppressedSinceLastSummary: suppressedSinceSummary,
      trackedSources: trackedSources.size,
      capReached: persistedEvents >= settings.maxEventsPerWindow
    };
  }

  return { record, flush, getState, settings: Object.freeze({ ...settings }) };
}

module.exports = {
  DEFAULT_AUDIT_WINDOW_MS,
  DEFAULT_AUDIT_MAX_EVENTS,
  DEFAULT_AUDIT_MAX_SOURCES,
  createSecurityAuditThrottle
};
