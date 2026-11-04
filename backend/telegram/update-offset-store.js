function createTelegramUpdateOffsetStore({ db } = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof db.transaction !== 'function') {
    throw new Error('A database connection is required for Telegram update offset persistence.');
  }

  const read = db.prepare("SELECT value FROM system_metadata WHERE key = 'telegram_update_offset'");
  const write = db.prepare(`
    INSERT INTO system_metadata (key, value, updated_at)
    VALUES ('telegram_update_offset', @value, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `);
  const saveTransaction = db.transaction((offset) => write.run({ value: String(offset) }));

  function get() {
    const row = read.get();
    if (!row) return 0;
    const offset = Number(row.value);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('telegram_update_offset_invalid');
    }
    return offset;
  }

  function set(offset) {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('telegram_update_offset_invalid');
    }
    saveTransaction(offset);
    return { ok: true, offset };
  }

  return Object.freeze({ get, set });
}

module.exports = { createTelegramUpdateOffsetStore };
