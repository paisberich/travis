/**
 * Persistent operational state (Phase 4, component 1).
 *
 * This is the single backend-owned answer to "is TRYN operational?". It decides whether new
 * discovery scans and new evaluation cycles may start, and therefore whether a new simulated
 * position can be opened at all. It is deliberately NOT a trading switch:
 *
 * - It never enables real-money trading, wallet signing, transaction broadcasting or live
 *   execution. `LIVE` mode remains rejected by the configuration validator, independently.
 * - It never overrides the risk gate or the kill switch. With the state ON, every action still
 *   has to pass the independent risk engine, which is the decision authority.
 * - OFF does not erase, re-price or fabricate a closure of an already-open paper position. It
 *   stops new work; open positions stay open and fully accounted for.
 *
 * The state is persisted in SQLite (`system_metadata`) so it survives a restart, and every
 * authorized change appends an audit row (`operational_state_events`). No credential, token or
 * session value is ever written to either.
 */
const OPERATIONAL_MODES = Object.freeze(['ON', 'OFF']);
const OPERATIONAL_STATE_KEY = 'operational_state';
const DEFAULT_AUDIT_LIMIT = 20;
const MAX_AUDIT_LIMIT = 200;

/** Published so an operator and the frontend can distinguish OFF from the kill switch. */
const MODE_SEMANTICS = Object.freeze({
  ON: 'Scanning and paper-trading cycles are permitted. The risk gate and the kill switch still decide every individual action.',
  OFF: 'No new discovery scan and no new evaluation cycle may start, so no new paper position can be opened. Already-open paper positions are left untouched and remain fully accounted for; monitoring and closing them at a trusted price stay available.'
});

class InvalidOperationalModeError extends Error {
  constructor(value) {
    super(`Unsupported operational mode: ${value}. Expected ON or OFF.`);
    this.name = 'InvalidOperationalModeError';
    this.code = 'invalid_mode';
  }
}

/** Accepts 'on' / ' ON ' / 'OFF' and returns the canonical value, or null when unsupported. */
function normalizeOperationalMode(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toUpperCase();
  return OPERATIONAL_MODES.includes(normalized) ? normalized : null;
}

/**
 * Durable operational state with an append-only audit trail.
 *
 * The read path fails closed: if the persisted value cannot be read or parsed, the state is
 * reported as OFF with a `stateError` instead of assuming the system is operational.
 */
function createOperationalStateStore({ db, now = Date.now } = {}) {
  if (!db) throw new Error('A database connection is required for the operational state.');

  const selectState = db.prepare('SELECT value, updated_at AS updatedAt FROM system_metadata WHERE key = ?');
  const upsertState = db.prepare(`
    INSERT INTO system_metadata (key, value, updated_at) VALUES (@key, @value, @updatedAt)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  const insertEvent = db.prepare(`
    INSERT INTO operational_state_events (previous_mode, mode, actor, source, reason, created_at)
    VALUES (@previousMode, @mode, @actor, @source, @reason, @createdAt)
  `);
  const selectEvents = db.prepare(`
    SELECT id, previous_mode AS previousMode, mode, actor, source, reason, created_at AS createdAt
    FROM operational_state_events ORDER BY id DESC LIMIT ?
  `);

  function readState() {
    let row;
    try {
      row = selectState.get(OPERATIONAL_STATE_KEY);
    } catch (error) {
      // Fail closed: an unreadable state is OFF, never ON.
      return { mode: 'OFF', actor: 'system', source: 'unavailable', reason: null, updatedAt: null, persisted: false, stateError: error.message };
    }
    if (!row) {
      return { mode: 'OFF', actor: 'system', source: 'unrecorded', reason: null, updatedAt: null, persisted: false };
    }

    let parsed = null;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      parsed = null;
    }
    const record = parsed && typeof parsed === 'object' ? parsed : { mode: row.value };
    const mode = normalizeOperationalMode(record.mode);
    if (!mode) {
      return { mode: 'OFF', actor: 'system', source: 'unreadable', reason: null, updatedAt: row.updatedAt ?? null, persisted: true, stateError: 'unreadable_operational_state' };
    }

    return {
      mode,
      actor: typeof record.actor === 'string' && record.actor ? record.actor : 'system',
      source: typeof record.source === 'string' && record.source ? record.source : 'unknown',
      reason: typeof record.reason === 'string' && record.reason ? record.reason : null,
      updatedAt: row.updatedAt ?? null,
      persisted: true
    };
  }

  function get() {
    return readState();
  }

  function isOn() {
    return readState().mode === 'ON';
  }

  /** Persists a new state and appends the matching audit row in one transaction. */
  function set(mode, { actor = 'operator', source = 'api', reason = null, at = now() } = {}) {
    const normalized = normalizeOperationalMode(mode);
    if (!normalized) throw new InvalidOperationalModeError(mode);

    const previous = readState();
    const updatedAt = new Date(at).toISOString();
    const safeReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 200) : null;

    const write = db.transaction(() => {
      upsertState.run({
        key: OPERATIONAL_STATE_KEY,
        value: JSON.stringify({ mode: normalized, actor, source, reason: safeReason }),
        updatedAt
      });
      const result = insertEvent.run({
        previousMode: previous.mode,
        mode: normalized,
        actor,
        source,
        reason: safeReason,
        createdAt: updatedAt
      });
      return Number(result.lastInsertRowid);
    });

    const auditId = write();
    return {
      previousMode: previous.mode,
      mode: normalized,
      changed: previous.mode !== normalized,
      actor,
      source,
      reason: safeReason,
      updatedAt,
      auditId
    };
  }

  /** Bounded, read-only audit trail. Contains no credential material of any kind. */
  function getAuditLog({ limit = DEFAULT_AUDIT_LIMIT } = {}) {
    const parsed = Number(limit);
    const safeLimit = Number.isFinite(parsed) ? Math.max(1, Math.min(MAX_AUDIT_LIMIT, Math.floor(parsed))) : DEFAULT_AUDIT_LIMIT;
    return selectEvents.all(safeLimit);
  }

  /** Public description used by the read-only endpoints. Never includes credentials. */
  function describe() {
    const state = readState();
    return {
      mode: state.mode,
      operational: state.mode === 'ON',
      persisted: state.persisted,
      updatedAt: state.updatedAt,
      changedBy: state.actor,
      source: state.source,
      reason: state.reason,
      ...(state.stateError ? { stateError: state.stateError } : {}),
      semantics: MODE_SEMANTICS[state.mode],
      liveTradingEnabled: false,
      paperTradingOnly: true
    };
  }

  return {
    get,
    isOn,
    set,
    getAuditLog,
    describe
  };
}

module.exports = {
  OPERATIONAL_MODES,
  OPERATIONAL_STATE_KEY,
  MODE_SEMANTICS,
  DEFAULT_AUDIT_LIMIT,
  MAX_AUDIT_LIMIT,
  InvalidOperationalModeError,
  normalizeOperationalMode,
  createOperationalStateStore
};
