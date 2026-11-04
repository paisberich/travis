const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const request = require('supertest');

const { PROJECT_ENV_PATH, createConfig, validateSystemMode } = require('../backend/config');
const { FILE_ENV, defaultCredentialPath } = require('../backend/auth/operator-credential');
const { initializeDatabase } = require('../backend/db');
const { createApp } = require('../backend/app');

test('operator credential defaults to a private path outside the repository and remains fail-closed when absent', () => {
  const config = createConfig({ TRYN_CONTROL_TOKEN: '', [FILE_ENV]: '/definitely-missing/tryn-operator-token' });
  assert.equal(config.control.token, '');
  assert.equal(config.control.enabled, false);
  assert.equal(config.control.configurationError, 'missing_file');
  assert.equal(defaultCredentialPath('/srv/container'), '/srv/container/.config/tryn/operator-token');
});

test('the env file is resolved from the project root, not from the startup working directory', () => {
  const expected = path.join(path.resolve(__dirname, '..'), '.env');
  assert.equal(PROJECT_ENV_PATH, expected);
  const printed = execFileSync(process.execPath, [
    '-e',
    'process.stdout.write(require(process.argv[1]).PROJECT_ENV_PATH)',
    path.join(__dirname, '..', 'backend', 'config')
  ], { cwd: os.tmpdir(), encoding: 'utf8' });
  assert.equal(printed, expected);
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
