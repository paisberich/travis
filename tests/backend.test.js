const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');

const { createConfig, validateSystemMode } = require('../backend/config');
const { BIND_HOST } = require('../backend/index');
const serverSource = fs.readFileSync(path.join(__dirname, '../backend/index.js'), 'utf8');
const { initializeDatabase } = require('../backend/db');
const { createApp } = require('../backend/app');

test('listen port uses TRYN_API_PORT, then PORT, then local default 4100', () => {
  assert.equal(createConfig({ TRYN_API_PORT: '14677', PORT: '4200' }).apiPort, 14677);
  assert.equal(createConfig({ TRYN_API_PORT: '', PORT: '4200' }).apiPort, 4200);
  assert.equal(createConfig({ TRYN_API_PORT: '', PORT: '' }).apiPort, 4100);
});

test('listen port rejects invalid values with the responsible setting named', () => {
  for (const value of ['0', '65536', '-1', '1.5', 'NaN', '0x1234', '14677/tcp']) {
    assert.throws(() => createConfig({ TRYN_API_PORT: value, PORT: '4200' }),
      /TRYN_API_PORT must be a decimal integer between 1 and 65535/);
  }
  for (const value of ['0', '65536', '-1', '1.5', 'NaN']) {
    assert.throws(() => createConfig({ TRYN_API_PORT: '', PORT: value }),
      /PORT must be a decimal integer between 1 and 65535/);
  }
});

test('HTTP server binds the listener to the explicit all-interface host', () => {
  assert.equal(BIND_HOST, '0.0.0.0');
  assert.match(serverSource, /app\.listen\(config\.apiPort, BIND_HOST,/);
});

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

  const app = createApp(config);
  const response = await request(app).get('/api/health');
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'ok');

  const statusResponse = await request(app).get('/api/status');
  assert.equal(statusResponse.status, 200);
  assert.equal(statusResponse.body.systemMode, 'PAPER');
  assert.equal(statusResponse.body.liveTradingEnabled, false);
});
