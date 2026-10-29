const ALLOWED_DECISIONS = Object.freeze(['BUY', 'WAIT', 'REJECT', 'EXIT']);
const ALLOWED_TIMEFRAMES = Object.freeze([1, 5, 15, 30, 60, 240, 1440]);
const MAX_RATIONALE_LENGTH = 500;
const MAX_SIGNALS = 20;
const MAX_TARGETS = 5;

function text(value, maxLength) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : null;
}

function ratio(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function positivePrice(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

function timestamp(value, fallbackNow) {
  if (value === undefined || value === null) return new Date(fallbackNow).toISOString();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function signalList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      if (typeof entry === 'string') return text(entry, 160);
      if (entry && typeof entry === 'object') {
        const label = text(entry.label ?? entry.code ?? entry.name, 80);
        if (!label) return null;
        return { label, value: Number.isFinite(entry.value) ? entry.value : null };
      }
      return null;
    })
    .filter(Boolean)
    .slice(0, MAX_SIGNALS);
}

/**
 * Validates and normalizes a raw AI decision object.
 *
 * Returns `{ ok: true, decision }` only when the payload is structurally safe.
 * Anything else returns `{ ok: false, errors }` so callers can fail closed
 * instead of acting on malformed model output.
 */
function normalizeDecision(raw, { now = Date.now(), maxRationaleLength = MAX_RATIONALE_LENGTH } = {}) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['invalid_decision_payload'] };
  }

  const decision = String(raw.decision ?? '').trim().toUpperCase();
  if (!ALLOWED_DECISIONS.includes(decision)) errors.push('unsupported_decision');

  const confidence = ratio(Number(raw.confidence));
  if (confidence === null) errors.push('invalid_confidence');

  const rationale = text(raw.rationale, maxRationaleLength);
  if (!rationale) errors.push('missing_rationale');

  const decidedAt = timestamp(raw.timestamp, now);
  if (!decidedAt) errors.push('invalid_timestamp');

  const rawTimeframe = raw.timeframeMinutes;
  const timeframeText = rawTimeframe === undefined || rawTimeframe === null ? '' : String(rawTimeframe).trim();
  const timeframeProvided = timeframeText !== '';
  const timeframeValue = Number(timeframeText);
  const timeframeValid = timeframeProvided
    && Number.isInteger(timeframeValue)
    && ALLOWED_TIMEFRAMES.includes(timeframeValue);

  const normalized = {
    decision: ALLOWED_DECISIONS.includes(decision) ? decision : null,
    confidence,
    rationale,
    supportingSignals: signalList(raw.supportingSignals ?? raw.signals),
    timeframeMinutes: timeframeValid ? timeframeValue : null,
    invalidationConditions: signalList(raw.invalidationConditions),
    proposedEntry: positivePrice(Number(raw.proposedEntry)),
    proposedStop: positivePrice(Number(raw.proposedStop)),
    proposedTargets: (Array.isArray(raw.proposedTargets) ? raw.proposedTargets : [])
      .map((target) => positivePrice(Number(target)))
      .filter((target) => target !== null)
      .slice(0, MAX_TARGETS),
    proposedPositionSizeUsd: Number.isFinite(Number(raw.proposedPositionSizeUsd))
      && Number(raw.proposedPositionSizeUsd) > 0
      ? Number(raw.proposedPositionSizeUsd)
      : null,
    timestamp: decidedAt,
    provider: text(raw.provider, 64) ?? null,
    model: text(raw.model, 128) ?? null
  };

  // Executable decisions must carry an in-policy timeframe. A missing, zero, negative,
  // non-integer or out-of-policy value can never become an executable decision.
  if (normalized.decision === 'BUY' || normalized.decision === 'EXIT') {
    if (!timeframeProvided) errors.push('missing_timeframe');
    else if (!timeframeValid) errors.push('invalid_timeframe');
  }

  if (normalized.decision === 'BUY') {
    if (normalized.proposedEntry === null) errors.push('missing_proposed_entry');
    if (normalized.proposedStop === null) errors.push('missing_proposed_stop');
    if (normalized.proposedTargets.length === 0) errors.push('missing_proposed_targets');
    if (normalized.proposedPositionSizeUsd === null) errors.push('missing_proposed_position_size');
    if (normalized.proposedEntry !== null && normalized.proposedStop !== null
      && normalized.proposedStop >= normalized.proposedEntry) {
      errors.push('invalid_stop_above_entry');
    }
    if (normalized.proposedEntry !== null
      && normalized.proposedTargets.some((target) => target <= normalized.proposedEntry)) {
      errors.push('invalid_target_below_entry');
    }
  }

  if (errors.length) return { ok: false, errors, partial: normalized };
  return { ok: true, decision: normalized, errors: [] };
}

/**
 * Parses a model response body (JSON text or object) and validates it.
 * Malformed JSON is reported rather than thrown so the pipeline can fail closed.
 */
function parseDecisionText(body, options) {
  if (typeof body !== 'string') return normalizeDecision(body, options);
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, errors: ['invalid_json'] };
  }
  return normalizeDecision(parsed, options);
}

module.exports = {
  ALLOWED_DECISIONS,
  ALLOWED_TIMEFRAMES,
  MAX_RATIONALE_LENGTH,
  normalizeDecision,
  parseDecisionText
};
