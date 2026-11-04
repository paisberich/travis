const AUTONOMY_PAUSED_KEY = 'autonomy_paused';

function createAutonomyStateStore({ db, now = Date.now } = {}) {
  if (!db) throw new Error('A database connection is required for autonomy state.');
  const read = db.prepare('SELECT value, updated_at AS updatedAt FROM system_metadata WHERE key = ?');
  const write = db.prepare(`
    INSERT INTO system_metadata (key, value, updated_at) VALUES (@key, @value, @updatedAt)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  const insertEvent = db.prepare(`
    INSERT INTO autonomy_state_events (previous_paused, paused, actor, source, created_at)
    VALUES (@previousPaused, @paused, @actor, @source, @createdAt)
  `);
  function get() {
    const row = read.get(AUTONOMY_PAUSED_KEY);
    if (!row || !['true', 'false'].includes(row.value)) {
      return { paused: true, verified: false, persisted: Boolean(row), updatedAt: row?.updatedAt ?? null };
    }
    return { paused: row.value === 'true', verified: true, persisted: true, updatedAt: row.updatedAt };
  }
  function set(paused, { actor = 'system', source = 'internal', at = now() } = {}) {
    const previous = get();
    if (!previous.verified) throw new Error('Autonomy state is unavailable.');
    const value = Boolean(paused);
    const updatedAt = new Date(at).toISOString();
    const apply = db.transaction(() => {
      write.run({ key: AUTONOMY_PAUSED_KEY, value: String(value), updatedAt });
      insertEvent.run({ previousPaused: Number(previous.paused), paused: Number(value), actor, source, createdAt: updatedAt });
    });
    apply();
    return { paused: value, previousPaused: previous.paused, changed: previous.paused !== value, actor, source, updatedAt, persisted: true };
  }
  function getAuditLog({ limit = 20 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 20)));
    return db.prepare(`SELECT id, previous_paused AS previousPaused, paused, actor, source, created_at AS createdAt
      FROM autonomy_state_events ORDER BY id DESC LIMIT ?`).all(safeLimit);
  }
  return { get, set, getAuditLog };
}

module.exports = { AUTONOMY_PAUSED_KEY, createAutonomyStateStore };
