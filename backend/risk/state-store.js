const KILL_SWITCH_KEY = 'kill_switch';
const LAST_LOSS_KEY = 'last_loss_at';

/**
 * Durable risk state.
 *
 * Duplicate-signal registrations, the loss-cooldown timestamp and the kill-switch state are
 * persisted so a process restart cannot silently re-enable entries that were just blocked.
 */
function createRiskStateStore({ db, now = Date.now } = {}) {
  if (!db) throw new Error('A database connection is required for persistent risk state.');

  const selectState = db.prepare('SELECT key, value, updated_at AS updatedAt FROM risk_state WHERE key = ?');
  const upsertState = db.prepare(`
    INSERT INTO risk_state (key, value, updated_at) VALUES (@key, @value, @updatedAt)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  const deleteState = db.prepare('DELETE FROM risk_state WHERE key = ?');
  const readBootstrapState = db.prepare('SELECT value FROM system_metadata WHERE key = ?');
  const insertKillSwitchEvent = db.prepare(`
    INSERT INTO risk_state_events (previous_engaged, engaged, reason, actor, source, created_at)
    VALUES (@previousEngaged, @engaged, @reason, @actor, @source, @createdAt)
  `);
  const selectSignals = db.prepare('SELECT token_address AS tokenAddress, registered_at AS registeredAt FROM risk_signals');
  const selectSignal = db.prepare('SELECT registered_at AS registeredAt FROM risk_signals WHERE token_address = ?');
  const upsertSignal = db.prepare(`
    INSERT INTO risk_signals (token_address, registered_at) VALUES (@tokenAddress, @registeredAt)
    ON CONFLICT(token_address) DO UPDATE SET registered_at = excluded.registered_at
  `);
  const deleteSignal = db.prepare('DELETE FROM risk_signals WHERE token_address = ?');
  const deleteAllSignals = db.prepare('DELETE FROM risk_signals');
  const PERSISTENCE_VERIFY_INTERVAL_MS = 1_000;
  let persistenceVerifiedAt = null;

  function getKillSwitch() {
    const bootstrap = readBootstrapState.get('risk_state_bootstrap');
    if (!bootstrap || bootstrap.value !== 'initialized') {
      throw new Error('Risk-state initialization is missing, incomplete, or malformed.');
    }
    const row = selectState.get(KILL_SWITCH_KEY);
    if (!row) {
      // Missing data is never a value. Only initializeDatabase's explicit fresh-database
      // bootstrap writes the initial row; risk hydration must not turn a pending marker into a
      // disengaged state, even after a partially initialized database is reopened.
      throw new Error('Persisted kill-switch state is missing or unavailable.');
    }

    let parsed;
    try {
      if (typeof row.value !== 'string') throw new TypeError('Kill-switch state is not text.');
      parsed = JSON.parse(row.value);
    } catch (error) {
      throw new Error('Persisted kill-switch state is corrupt.', { cause: error });
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || typeof parsed.engaged !== 'boolean'
      || (parsed.reason !== undefined && parsed.reason !== null && typeof parsed.reason !== 'string')
      || (parsed.actor !== undefined && parsed.actor !== null && typeof parsed.actor !== 'string')
      || !Number.isFinite(Date.parse(row.updatedAt ?? ''))) {
      throw new Error('Persisted kill-switch state is malformed.');
    }

    return {
      engaged: parsed.engaged,
      reason: parsed.reason ?? null,
      actor: parsed.actor ?? null,
      updatedAt: row.updatedAt
    };
  }

  /**
   * Bounded SQLite durability probe: commit an idempotent update of the current safety row,
   * then read it back after the transaction has committed. It writes no audit/history rows and
   * is throttled to at most once per second per store instance.
   */
  function verifyPersistence({ force = false } = {}) {
    const checkedAt = now();
    if (!force && persistenceVerifiedAt !== null && checkedAt - persistenceVerifiedAt < PERSISTENCE_VERIFY_INTERVAL_MS) {
      const current = getKillSwitch();
      return { ok: true, state: current, checkedAt: persistenceVerifiedAt, cached: true };
    }
    const before = getKillSwitch();
    const writeAndVerify = db.transaction(() => {
      const write = upsertState.run({
        key: KILL_SWITCH_KEY,
        value: JSON.stringify({ engaged: before.engaged, reason: before.reason, actor: before.actor }),
        updatedAt: before.updatedAt
      });
      if (write.changes !== 1) throw new Error('Risk-state persistence probe did not update exactly one row.');
    });
    writeAndVerify();
    const after = getKillSwitch();
    if (after.engaged !== before.engaged || after.reason !== before.reason || after.actor !== before.actor
      || after.updatedAt !== before.updatedAt) {
      throw new Error('Risk-state persistence probe read-back was inconsistent.');
    }
    persistenceVerifiedAt = checkedAt;
    return { ok: true, state: after, checkedAt, cached: false };
  }

  function setKillSwitch({ engaged, reason = null, actor = 'system', source = 'internal', at = now() }) {
    if (typeof engaged !== 'boolean') throw new TypeError('Kill-switch state must be a boolean.');
    if (typeof actor !== 'string' || !actor || typeof source !== 'string' || !source) {
      throw new TypeError('Kill-switch changes require an actor and source.');
    }
    if (reason !== null && typeof reason !== 'string') throw new TypeError('Kill-switch reason must be text or null.');
    const updatedAt = new Date(at).toISOString();
    const previous = getKillSwitch();
    const apply = db.transaction(() => {
      const result = upsertState.run({
        key: KILL_SWITCH_KEY,
        value: JSON.stringify({ engaged, reason, actor }),
        updatedAt
      });
      if (result.changes !== 1) throw new Error('Kill-switch state was not durably written.');
      insertKillSwitchEvent.run({
        previousEngaged: previous ? Number(previous.engaged) : null,
        engaged: Number(engaged), reason, actor, source, createdAt: updatedAt
      });
      const persisted = getKillSwitch();
      if (persisted.engaged !== engaged || persisted.reason !== reason || persisted.actor !== actor
        || persisted.updatedAt !== updatedAt) {
        throw new Error('Persisted kill-switch state did not match the requested durable state.');
      }
      return persisted;
    });
    const persisted = apply();
    const committed = getKillSwitch();
    if (committed.engaged !== engaged || committed.reason !== reason || committed.actor !== actor
      || committed.updatedAt !== updatedAt) {
      throw new Error('Committed kill-switch state did not match the requested durable state.');
    }
    persistenceVerifiedAt = Number(at);
    return { ...committed, source, persisted: true };
  }

  function recoverKillSwitch({ engaged = true, reason = 'authorized_recovery', actor, source, at = now() } = {}) {
    if (engaged !== true) throw new Error('Recovery must establish an engaged kill switch.');
    if (typeof actor !== 'string' || !actor || typeof source !== 'string' || !source) {
      throw new TypeError('Kill-switch recovery requires an authorized actor and source.');
    }
    const updatedAt = new Date(at).toISOString();
    const apply = db.transaction(() => {
      // Explicit recovery is the sole path allowed to establish missing safety metadata. It
      // writes the conservative engaged state and the initialized marker atomically with audit.
      db.prepare(`INSERT INTO system_metadata (key, value, updated_at)
        VALUES ('risk_state_bootstrap', 'initialized', @updatedAt)
        ON CONFLICT(key) DO UPDATE SET value = 'initialized', updated_at = excluded.updated_at`).run({ updatedAt });
      db.prepare(`INSERT INTO system_metadata (key, value, updated_at)
        VALUES ('risk_state_bootstrap_origin', 'initialized', @updatedAt)
        ON CONFLICT(key) DO UPDATE SET value = 'initialized', updated_at = excluded.updated_at`).run({ updatedAt });
      const result = upsertState.run({
        key: KILL_SWITCH_KEY,
        value: JSON.stringify({ engaged: true, reason, actor }),
        updatedAt
      });
      if (result.changes !== 1) throw new Error('Kill-switch recovery was not durably written.');
      insertKillSwitchEvent.run({
        previousEngaged: null, engaged: 1, reason, actor, source, createdAt: updatedAt
      });
      const persisted = getKillSwitch();
      if (persisted.engaged !== true || persisted.reason !== reason || persisted.actor !== actor
        || persisted.updatedAt !== updatedAt) {
        throw new Error('Recovered kill-switch state did not match the durable engaged state.');
      }
      return persisted;
    });
    const persisted = apply();
    const committed = getKillSwitch();
    if (committed.engaged !== true || committed.reason !== reason || committed.actor !== actor
      || committed.updatedAt !== updatedAt) {
      throw new Error('Committed recovered kill-switch state was inconsistent.');
    }
    persistenceVerifiedAt = Number(at);
    return { ...committed, source, persisted: true, recovered: true };
  }

  function getKillSwitchAuditLog({ limit = 20 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 20)));
    return db.prepare(`SELECT id, previous_engaged AS previousEngaged, engaged, reason, actor, source,
      created_at AS createdAt FROM risk_state_events ORDER BY id DESC LIMIT ?`).all(safeLimit);
  }

  function getLastLossAt() {
    return selectState.get(LAST_LOSS_KEY)?.value ?? null;
  }

  function setLastLossAt(at = now()) {
    const updatedAt = new Date(at).toISOString();
    upsertState.run({ key: LAST_LOSS_KEY, value: updatedAt, updatedAt });
    return updatedAt;
  }

  function clearLastLoss() {
    deleteState.run(LAST_LOSS_KEY);
  }

  function listSignals() {
    return selectSignals.all().map((row) => ({
      tokenAddress: row.tokenAddress,
      registeredAt: Date.parse(row.registeredAt)
    })).filter((row) => Number.isFinite(row.registeredAt));
  }

  function getSignal(tokenAddress) {
    if (!tokenAddress) return null;
    const row = selectSignal.get(tokenAddress);
    if (!row) return null;
    const parsed = Date.parse(row.registeredAt);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function putSignal(tokenAddress, at = now()) {
    if (!tokenAddress) return null;
    const registeredAt = new Date(at).toISOString();
    upsertSignal.run({ tokenAddress, registeredAt });
    return registeredAt;
  }

  function clearSignals() {
    deleteAllSignals.run();
  }

  return {
    getKillSwitch,
    verifyPersistence,
    setKillSwitch,
    recoverKillSwitch,
    getKillSwitchAuditLog,
    getLastLossAt,
    setLastLossAt,
    clearLastLoss,
    listSignals,
    getSignal,
    putSignal,
    clearSignals
  };
}

module.exports = {
  KILL_SWITCH_KEY,
  LAST_LOSS_KEY,
  createRiskStateStore
};
