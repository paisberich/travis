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
  const selectSignals = db.prepare('SELECT token_address AS tokenAddress, registered_at AS registeredAt FROM risk_signals');
  const selectSignal = db.prepare('SELECT registered_at AS registeredAt FROM risk_signals WHERE token_address = ?');
  const upsertSignal = db.prepare(`
    INSERT INTO risk_signals (token_address, registered_at) VALUES (@tokenAddress, @registeredAt)
    ON CONFLICT(token_address) DO UPDATE SET registered_at = excluded.registered_at
  `);
  const deleteSignal = db.prepare('DELETE FROM risk_signals WHERE token_address = ?');
  const deleteAllSignals = db.prepare('DELETE FROM risk_signals');

  function getKillSwitch() {
    const row = selectState.get(KILL_SWITCH_KEY);
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value ?? 'null');
      if (!parsed || typeof parsed !== 'object') return null;
      return {
        engaged: Boolean(parsed.engaged),
        reason: parsed.reason ?? null,
        actor: parsed.actor ?? null,
        updatedAt: row.updatedAt
      };
    } catch {
      return null;
    }
  }

  function setKillSwitch({ engaged, reason = null, actor = 'system', at = now() }) {
    const updatedAt = new Date(at).toISOString();
    upsertState.run({
      key: KILL_SWITCH_KEY,
      value: JSON.stringify({ engaged: Boolean(engaged), reason, actor }),
      updatedAt
    });
    return { engaged: Boolean(engaged), reason, actor, updatedAt };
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
    setKillSwitch,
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
