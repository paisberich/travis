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

test('health and status endpoints report the safe system state', async () => {
  const config = createConfig({
    TRYN_SYSTEM_MODE: 'PAPER',
    TRYN_LOG_LEVEL: 'info',
    TRYN_API_PORT: '4100'
  });

  const app = createApp({ ...config, allowUnverifiedOperationalState: true });
  const response = await request(app).get('/api/health');
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'ok');

  const statusResponse = await request(app).get('/api/status');
  assert.equal(statusResponse.status, 200);
  assert.equal(statusResponse.body.systemMode, 'PAPER');
  assert.equal(statusResponse.body.liveTradingEnabled, false);
});
