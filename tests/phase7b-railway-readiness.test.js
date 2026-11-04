const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const guide = fs.readFileSync(path.join(ROOT, 'docs', 'railway-trial-setup.md'), 'utf8');
const appSource = fs.readFileSync(path.join(ROOT, 'backend', 'app.js'), 'utf8');
const configSource = fs.readFileSync(path.join(ROOT, 'backend', 'config', 'index.js'), 'utf8');
const entrySource = fs.readFileSync(path.join(ROOT, 'backend', 'index.js'), 'utf8');
const dbSource = fs.readFileSync(path.join(ROOT, 'backend', 'db', 'index.js'), 'utf8');
const packageJson = require(path.join(ROOT, 'package.json'));

test('Railway guide uses the actual Node start command, version, host/PORT, health route, and SQLite path contract', () => {
  assert.equal(packageJson.scripts.start, 'node backend/index.js');
  assert.equal(packageJson.engines.node, '>=22');
  assert.equal(require('better-sqlite3/package.json').engines.node, '>=22');
  assert.match(entrySource, /const BIND_HOST = '0\.0\.0\.0'/);
  assert.match(configSource, /env\.TRYN_API_PORT \|\| env\.PORT \|\| 4100/);
  assert.match(appSource, /app\.get\('\/api\/health'/);
  assert.match(appSource, /liveTradingEnabled: false/);
  assert.match(dbSource, /path\.isAbsolute\(databaseUrl\)/);
  assert.match(guide, /`npm start`/);
  assert.match(guide, /`\/data\/tryn\.db`/);
  assert.match(guide, /`\/api\/health`/);
});

test('Railway guide keeps live trading rejected and all risky workers disabled until explicit operator action', () => {
  assert.match(configSource, /LIVE trading is disabled/);
  assert.match(configSource, /TRYN_AUTONOMY_ENABLED/);
  assert.match(configSource, /env\.TRYN_TELEGRAM_DRIVER \|\| 'off'/);
  assert.match(guide, /TRYN_SYSTEM_MODE.*PAPER/);
  assert.match(guide, /TRYN_AUTONOMY_ENABLED.*false/);
  assert.match(guide, /TRYN_TELEGRAM_DRIVER.*off/);
  assert.match(guide, /operational state OFF/i);
  assert.match(guide, /resets a prior `ON` to a verified `OFF` at every process start/i);
  assert.match(guide, /State-changing routes require `TRYN_CONTROL_TOKEN`/);
  assert.match(guide, /GET routes do not require authentication/);
  assert.match(guide, /No Railway account data was inspected, no resource was created or changed, and no deployment/i);
});

test('Railway instructions identify Trial credit and account-specific networking/persistence limitations', () => {
  assert.match(guide, /one-time \*\*\$5 usage credit\*\*/);
  assert.match(guide, /up to 30 days/i);
  assert.match(guide, /exhausting the credit sooner can end the Trial before day 30/i);
  assert.match(guide, /Limited Trial.*restricted outbound/i);
  assert.match(guide, /deletion of Trial volumes 30 days after the Trial credit expires/i);
  assert.match(guide, /Hobby plan is not the Trial/i);
  assert.match(guide, /do not.*upgrade/i);
  assert.match(guide, /one replica only/i);
});
