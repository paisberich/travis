const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { EventEmitter } = require('node:events');
const { initializeDatabase, runMigrations, MIGRATIONS } = require('../backend/db');
const { startServer } = require('../backend/index');
const { createConfig } = require('../backend/config');

test('migration failure after SQLite opens closes the partial handle and propagates its migration error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tryn-db-init-'));
  const filename = path.join(dir, 'failure.db');
  try {
    await assert.rejects(initializeDatabase(filename, {
      now: () => Date.parse('2026-10-19T12:00:00.000Z'),
      migrations: [{
        id: '0001-failing-fixture',
        statements: ['CREATE TABLE first_partial (id INTEGER)', 'INVALID MIGRATION SQL']
      }]
    }), (error) => {
      assert.match(error.message, /Migration 0001-failing-fixture failed and was rolled back/);
      return true;
    });
    const probe = new Database(filename);
    assert.equal(probe.open, true, 'a new independent handle can open the database after failed initialization');
    probe.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('startServer closes a database if post-open startup construction fails and preserves the thrown error', async () => {
  let db;
  const config = createConfig({ NODE_ENV: 'test', TRYN_SYSTEM_MODE: 'PAPER', DATABASE_URL: ':memory:' });
  const processTarget = new EventEmitter();
  await assert.rejects(startServer({
    config,
    logger: { info() {}, error() {} },
    processTarget,
    databaseInitializer: async () => {
      db = await initializeDatabase(':memory:');
      return db;
    },
    appFactory() { throw new Error('startup fixture failure'); }
  }), /startup fixture failure/);
  assert.equal(db.open, false, 'the connection is released after guarded startup fails');
  assert.equal(processTarget.listenerCount('SIGTERM'), 0);
});

test('database initialization preserves the original migration error when cleanup close fails', async () => {
  let closed = 0;
  await assert.rejects(initializeDatabase(':memory:', {
    migrations: [{ id: '0001-failing-close-fixture', statements: ['INVALID MIGRATION SQL'] }],
    databaseFactory(filename) {
      const db = new Database(filename);
      const close = db.close.bind(db);
      db.close = () => {
        closed += 1;
        close();
        throw new Error('secondary cleanup failure');
      };
      return db;
    }
  }), (error) => {
    assert.match(error.message, /Migration 0001-failing-close-fixture failed and was rolled back/);
    assert.doesNotMatch(error.message, /secondary cleanup failure/);
    return true;
  });
  assert.equal(closed, 1);
});

test('normal migration runner handles an applied migration set without altering ownership or duplicate records', async () => {
  const db = await initializeDatabase(':memory:');
  try {
    const before = db.prepare('SELECT id FROM schema_migrations ORDER BY id').all().map((row) => row.id);
    const result = runMigrations(db, { migrations: MIGRATIONS });
    assert.deepEqual(result.applied, []);
    assert.deepEqual(db.prepare('SELECT id FROM schema_migrations ORDER BY id').all().map((row) => row.id), before);
    assert.equal(db.open, true, 'a shared, initialized caller handle remains open');
  } finally { db.close(); }
});

test('normal in-memory initialization remains usable and closable', async () => {
  const db = await initializeDatabase(':memory:');
  assert.equal(db.open, true);
  assert.equal(db.prepare("SELECT value FROM system_metadata WHERE key='schema_version'").get().value, '11');
  db.close();
  assert.equal(db.open, false);
});
