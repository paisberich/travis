const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
const diagnosticPath = path.join(ROOT, 'scripts', 'diagnose-railway-segfault.js');
const diagnosticSource = fs.readFileSync(diagnosticPath, 'utf8');

test('Railway startup diagnostic reaches the entrypoint and real SQLite migration path safely', () => {
  const result = spawnSync(process.execPath, [diagnosticPath], {
    // Keep dotenv from reading a project .env; the probe should use only this explicit,
    // non-secret test environment and the in-memory database.
    cwd: os.tmpdir(),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      TRYN_SYSTEM_MODE: 'PAPER',
      TRYN_AUTONOMY_ENABLED: 'false',
      TRYN_TELEGRAM_DRIVER: 'off',
      DATABASE_URL: '/path/that/must/not/be/opened/tryn.db'
    },
    timeout: 15_000
  });

  assert.equal(result.error, undefined, result.error && result.error.message);
  assert.equal(result.signal, null, `diagnostic terminated by ${result.signal}`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /TRYN_DIAG stage=runtime node=\d+\.\d+\.\d+ platform=[^ ]+ arch=[^ ]+ abi=[^ ]+ napi=[^ ]+ result=observed/);
  assert.match(result.stdout, /TRYN_DIAG stage=database-module-import result=ok/);
  assert.match(result.stdout, /TRYN_DIAG stage=entrypoint-import result=ok/);
  assert.match(result.stdout, /TRYN_DIAG stage=configuration-parse result=ok/);
  assert.match(result.stdout, /TRYN_DIAG stage=sqlite-native-open-and-migrations result=ok/);
  assert.match(result.stdout, /TRYN_DIAG stage=sqlite-memory-close result=ok/);
  assert.match(result.stdout, /TRYN_DIAG stage=diagnostic-complete result=ok/);
  assert.doesNotMatch(result.stdout, /\/path\/that\/must\/not\/be\/opened/);
});

test('Railway startup diagnostic omits configuration values and never opens the configured persistent database', () => {
  assert.match(diagnosticSource, /initializeDatabase\('\:memory:'\)/);
  assert.match(diagnosticSource, /await require\('\.\.\/backend\/db'\)\.initializeDatabase/);
  assert.doesNotMatch(diagnosticSource, /initializeDatabase\(config\.databaseUrl/);
  assert.match(diagnosticSource, /mark\(`runtime node=\$\{runtime\.node\}/);
  assert.match(diagnosticSource, /Deliberately omit exception messages\/stacks/);
  assert.doesNotMatch(diagnosticSource, /console\.(log|error)\(process\.env/);
});
