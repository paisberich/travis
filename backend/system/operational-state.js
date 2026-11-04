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
 *
 * The read path is fail-closed in two distinct ways, and the difference matters:
 *
 * - a state that is read and understood as OFF is `system_off` (409): the system is deliberately
 *   switched off and an operator can turn it back on;
 * - a state that is missing, unreadable or malformed is *unavailable* (503): the system cannot
 *   verify its own control state, so it must not run new work and it must never report itself as
 *   safely OFF or as ON. `createOperationalGate()` is the single place that decision is made, and
 *   both the HTTP routes and the orchestration path use it.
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

/**
 * The third, non-operational state: the control state could not be verified. It is deliberately
 * not OFF, because OFF would claim the system is intentionally and safely stopped.
 */
const UNVERIFIED_SEMANTICS =
  'The operational state could not be verified, so no new discovery scan, evaluation cycle or paper entry may start. This is not OFF: the state is unknown. Restore the persisted state before running new work.';

const OPERATIONAL_STATE_UNAVAILABLE = 'operational_state_unavailable';
const SYSTEM_OFF = 'system_off';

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
 * The read path fails closed: `get()` still reports the non-operational `OFF` mode for a value that
 * cannot be read or parsed, but it also flags it `verified: false`, and `status()`/`describe()`
 * publish it as `available: false` with `mode: 'UNKNOWN'`. A caller can therefore always tell
 * "switched off on purpose" from "cannot be verified", and nothing here ever assumes the system is
 * operational.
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
  const selectModeAudit = db.prepare(`
    SELECT previous_mode AS previousMode, mode, actor, source, reason, created_at AS createdAt
    FROM operational_state_events WHERE id = ?
  `);

  function readState() {
    let row;
    try {
      row = selectState.get(OPERATIONAL_STATE_KEY);
    } catch (error) {
      // Fail closed: an unreadable state is OFF, never ON, and it is flagged as unverified so a
      // caller can tell "switch off on purpose" from "cannot tell".
      return { mode: 'OFF', verified: false, actor: 'system', source: 'unavailable', reason: null, updatedAt: null, persisted: false, stateError: error.message };
    }
    if (!row) {
      // No recorded row. Not verified: a state that was never stored cannot be trusted as OFF.
      return { mode: 'OFF', verified: false, actor: 'system', source: 'unrecorded', reason: null, updatedAt: null, persisted: false };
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
      return { mode: 'OFF', verified: false, actor: 'system', source: 'unreadable', reason: null, updatedAt: row.updatedAt ?? null, persisted: true, stateError: 'unreadable_operational_state' };
    }

    return {
      mode,
      verified: true,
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

  /**
   * Fail-closed control status.
   *
   * `available` is true only when the persisted value was read and understood. `operational` is
   * true only for a verified ON. A state that cannot be verified reports `available: false` and
   * `mode: 'UNKNOWN'` rather than pretending to be OFF.
   */
  function status() {
    return controlFromState(readState());
  }

  function controlFromState(state) {
    if (!state.verified) {
      return {
        available: false,
        verified: false,
        operational: false,
        mode: 'UNKNOWN',
        persisted: state.persisted,
        updatedAt: state.updatedAt ?? null,
        source: state.source,
        reason: state.stateError ?? state.source,
        semantics: UNVERIFIED_SEMANTICS
      };
    }
    return {
      available: true,
      verified: true,
      operational: state.mode === 'ON',
      mode: state.mode,
      persisted: true,
      updatedAt: state.updatedAt ?? null,
      source: state.source,
      reason: state.reason,
      actor: state.actor,
      semantics: MODE_SEMANTICS[state.mode]
    };
  }

  /** True only for a state that was read successfully and is ON. */
  function isVerifiedOn() {
    return status().operational;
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
    const committed = readState();
    const audit = selectModeAudit.get(auditId);
    if (!committed.verified || committed.mode !== normalized || committed.updatedAt !== updatedAt
      || !audit || audit.mode !== normalized || audit.previousMode !== previous.mode
      || audit.actor !== actor || audit.source !== source || audit.createdAt !== updatedAt) {
      throw new Error('The operational mode change could not be verified after commit.');
    }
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

  /**
   * Public description used by the read-only endpoints. Never includes credentials.
   *
   * A state that cannot be verified is published as `mode: 'UNKNOWN'` with `available: false` and
   * `verified: false`, so neither an operator nor the frontend can mistake it for a verified OFF.
   */
  function describe() {
    const raw = readState();
    const control = controlFromState(raw);
    return {
      mode: control.mode,
      operational: control.operational,
      available: control.available,
      verified: control.verified,
      persisted: control.persisted,
      updatedAt: control.updatedAt,
      changedBy: control.verified ? control.actor : null,
      source: control.source,
      reason: control.reason,
      controlAvailable: control.available,
      ...(raw.stateError ? { stateError: raw.stateError } : {}),
      semantics: control.semantics,
      liveTradingEnabled: false,
      paperTradingOnly: true
    };
  }

  return {
    get,
    isOn,
    isVerifiedOn,
    status,
    set,
    getAuditLog,
    describe
  };
}

/**
 * Fail-closed operational gate (Phase 4, security fix 1).
 *
 * This is the one place that decides whether new work may start, and it is shared by the HTTP
 * routes and by the orchestration path so the two can never disagree. Three outcomes exist:
 *
 * - `on` — a persisted state verified as ON; new work is permitted (the risk gate and the kill
 *   switch still decide every individual action);
 * - `off` — a persisted state verified as OFF; new work is refused with `409 system_off`;
 * - `unavailable` — no store, or a state that cannot be read or understood; new work is refused
 *   with `503 operational_state_unavailable`. It is never treated as ON and never reported as OFF.
 *
 * `allowUnverifiedOperationalState` is an explicit, construction-time opt-out for library and test
 * contexts that deliberately run without a store. It is not derived from the environment, it is
 * ignored when `nodeEnv` is `production`, and it must never be enabled in a deployed instance.
 */
function createOperationalGate({ operationalState = null, allowUnverifiedOperationalState = false, nodeEnv = null } = {}) {
  const environment = String(nodeEnv ?? process.env.NODE_ENV ?? '').toLowerCase();
  const bypassAllowed = allowUnverifiedOperationalState === true && environment !== 'production';

  function check() {
    if (!operationalState) {
      if (bypassAllowed) {
        return { allowed: true, decision: 'unverified_allowed', code: null, status: null, state: null };
      }
      return { allowed: false, decision: 'unavailable', code: OPERATIONAL_STATE_UNAVAILABLE, status: 503, state: null };
    }

    let state = null;
    try {
      state = typeof operationalState.status === 'function' ? operationalState.status() : null;
    } catch {
      // A store whose read throws is unverifiable, never ON and never OFF.
      state = null;
    }
    if (!state || state.available === false || state.verified === false) {
      return { allowed: false, decision: 'unavailable', code: OPERATIONAL_STATE_UNAVAILABLE, status: 503, state };
    }
    if (state.operational) {
      return { allowed: true, decision: 'on', code: null, status: null, state };
    }
    return { allowed: false, decision: 'off', code: SYSTEM_OFF, status: 409, state };
  }

  return {
    check,
    /** True only for a store that is present and verifies as ON. */
    isOperational: () => check().allowed,
    allowUnverifiedOperationalState: bypassAllowed
  };
}

module.exports = {
  OPERATIONAL_MODES,
  OPERATIONAL_STATE_KEY,
  MODE_SEMANTICS,
  UNVERIFIED_SEMANTICS,
  OPERATIONAL_STATE_UNAVAILABLE,
  SYSTEM_OFF,
  DEFAULT_AUDIT_LIMIT,
  MAX_AUDIT_LIMIT,
  InvalidOperationalModeError,
  normalizeOperationalMode,
  createOperationalStateStore,
  createOperationalGate
};
