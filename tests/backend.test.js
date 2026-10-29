const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createConfig, validateSystemMode } = require('../backend/config');
const { initializeDatabase } = require('../backend/db');
const { createApp } = require('../backend/app');

test('system mode validation disables live trading', () => {
  assert.throws(() => validateSystemMode('LIVE'), /LIVE trading is disabled/i);
  assert.equal(validateSystemMode('PAPER'), 'PAPER');
  assert.equal(validateSystemMode('OFF'), 'OFF');
});

test('database initializes safely with migration metadata', async () => {
  const db = await initializeDatabase(':memory:');
  const tables = db.all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
  const names = tables.map((row) => row.name);

  assert.ok(names.includes('system_metadata'));
  assert.ok(names.includes('system_events'));
  assert.ok(names.includes('market_snapshots'));
  db.close();
});

test('health and status endpoints report verified backend readiness and safe system state', async () => {
  const config = createConfig({
    TRYN_SYSTEM_MODE: 'PAPER',
    TRYN_LOG_LEVEL: 'info',
    TRYN_API_PORT: '4100'
  });
  const db = await initializeDatabase(':memory:');
  const { createOperationalStateStore } = require('../backend/system/operational-state');
  const operationalState = createOperationalStateStore({ db });
  const app = createApp({ ...config, db, operationalState });

  const response = await request(app).get('/api/health');
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'ok');
  assert.deepEqual(response.body.checks, { database: 'ok', operationalState: 'ok' });

  const statusResponse = await request(app).get('/api/status');
  assert.equal(statusResponse.status, 200);
  assert.equal(statusResponse.body.systemMode, 'PAPER');
  assert.equal(statusResponse.body.liveTradingEnabled, false);
  db.close();

  const closedDatabaseResponse = await request(app).get('/api/health');
  assert.equal(closedDatabaseResponse.status, 503);
  assert.equal(closedDatabaseResponse.body.status, 'unavailable');
  assert.deepEqual(closedDatabaseResponse.body.checks, { database: 'unavailable', operationalState: 'unavailable' });
});

test('health endpoint fails closed when persistence or operational state cannot be verified', async () => {
  const config = createConfig({
    TRYN_SYSTEM_MODE: 'PAPER',
    TRYN_LOG_LEVEL: 'info',
    TRYN_API_PORT: '4100'
  });
  const noDependencies = createApp(config);
  const missingResponse = await request(noDependencies).get('/api/health');
  assert.equal(missingResponse.status, 503);
  assert.equal(missingResponse.body.status, 'unavailable');
  assert.deepEqual(missingResponse.body.checks, { database: 'unavailable', operationalState: 'unavailable' });

  const db = await initializeDatabase(':memory:');
  const { createOperationalStateStore } = require('../backend/system/operational-state');
  const operationalState = createOperationalStateStore({ db });
  const readyApp = createApp({ ...config, db, operationalState });
  db.prepare("DELETE FROM system_metadata WHERE key = 'operational_state'").run();
  const unverifiedResponse = await request(readyApp).get('/api/health');
  assert.equal(unverifiedResponse.status, 503);
  assert.equal(unverifiedResponse.body.status, 'unavailable');
  assert.deepEqual(unverifiedResponse.body.checks, { database: 'ok', operationalState: 'unavailable' });
  db.close();
});
