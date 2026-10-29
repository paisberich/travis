const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
const diagnosticPath = path.join(ROOT, 'scripts', 'diagnose-railway-segfault.js');
const diagnosticSource = fs.readFileSync(diagnosticPath, 'utf8');
const secretSentinel = 'DIAGNOSTIC_SECRET_SENTINEL_DO_NOT_PRINT';

function runDiagnostic(args = []) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tryn-railway-diagnostic-'));
  const persistentDb = path.join(cwd, 'must-not-open', 'production.sqlite');
  const result = spawnSync(process.execPath, [diagnosticPath, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      TRYN_SYSTEM_MODE: 'LIVE',
      TRYN_AUTONOMY_ENABLED: 'true',
      TRYN_TELEGRAM_DRIVER: 'polling',
      TELEGRAM_BOT_TOKEN: secretSentinel,
      TRYN_CONTROL_TOKEN: secretSentinel,
      DATABASE_URL: persistentDb
    },
    timeout: 15_000
  });
  return { cwd, persistentDb, result };
}

function assertCompleted(result) {
  assert.equal(result.error, undefined, result.error && result.error.message);
  assert.equal(result.signal, null, `diagnostic terminated by ${result.signal}`);
  assert.equal(result.status, 0, result.stderr);
}

test('Railway startup diagnostic checkpoints runtime, native SQLite, configuration, migrations, and app construction', () => {
  const { cwd, persistentDb, result } = runDiagnostic();
  try {
    assertCompleted(result);
    assert.match(result.stdout, /TRYN_DIAG stage=runtime node=\d+\.\d+\.\d+ platform=[^ ]+ arch=[^ ]+ abi=[^ ]+ napi=[^ ]+ result=observed/);
    for (const stage of [
      'configuration-module-import',
      'application-module-import',
      'native-sqlite-module-load',
      'database-module-import',
      'logger-import',
      'market-import',
      'intelligence-import',
      'operational-state-import',
      'sessions-import',
      'wallet-import',
      'telegram-import',
      'scheduler-import',
      'entrypoint-import',
      'sqlite-memory-open',
      'sqlite-memory-query',
      'sqlite-memory-close',
      'configuration-parse',
      'isolated-migrations-open',
      'isolated-migrations-apply',
      'isolated-migrations-close',
      'application-construction'
    ]) {
      assert.match(result.stdout, new RegExp(`TRYN_DIAG stage=${stage} result=ok`), `missing successful checkpoint: ${stage}`);
    }
    assert.match(result.stdout, /TRYN_DIAG stage=loopback-health result=skipped/);
    assert.match(result.stdout, /TRYN_DIAG stage=diagnostic-complete result=ok/);
    assert.equal(fs.existsSync(persistentDb), false, 'configured database path must remain untouched');
    assert.doesNotMatch(result.stdout + result.stderr, /DIAGNOSTIC_SECRET_SENTINEL_DO_NOT_PRINT/);
    assert.doesNotMatch(result.stdout + result.stderr, /production\.sqlite/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('Railway startup diagnostic can optionally serve and check health on loopback only', () => {
  const { cwd, persistentDb, result } = runDiagnostic(['--loopback']);
  try {
    assertCompleted(result);
    for (const stage of [
      'application-construction',
      'loopback-listener-start',
      'readiness-database-open',
      'loopback-health-request',
      'loopback-listener-close',
      'readiness-database-close',
      'diagnostic-complete'
    ]) {
      assert.match(result.stdout, new RegExp(`TRYN_DIAG stage=${stage} result=ok`), `missing successful checkpoint: ${stage}`);
    }
    assert.equal(fs.existsSync(persistentDb), false, 'configured database path must remain untouched');
    assert.doesNotMatch(result.stdout + result.stderr, /DIAGNOSTIC_SECRET_SENTINEL_DO_NOT_PRINT/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('diagnostic uses only literal in-memory SQLite paths and does not start production services', () => {
  assert.match(diagnosticSource, /new Database\(':memory:'\)/);
  assert.match(diagnosticSource, /runMigrations\(migrationDb\)/);
  assert.doesNotMatch(diagnosticSource, /initializeDatabase\(config\.databaseUrl/);
  assert.doesNotMatch(diagnosticSource, /startServer\(/);
  assert.doesNotMatch(diagnosticSource, /startPolling\(/);
  assert.doesNotMatch(diagnosticSource, /autonomyScheduler\.start\(/);
  assert.match(diagnosticSource, /app\.listen\(0, '127\.0\.0\.1'/);
  assert.doesNotMatch(diagnosticSource, /process\.env\s*\)/);
  assert.doesNotMatch(diagnosticSource, /console\.(log|error)\(process\.env/);
});
