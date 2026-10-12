/**
 * Phase 3 API smoke test.
 *
 * Boots the real HTTP server on a temporary SQLite database, exercises the Phase 3 routes and
 * removes the database afterwards. It makes no external network calls (no market provider and no
 * decision provider is contacted) and never enables LIVE mode.
 *
 * Every state-changing route is operator-gated and fails closed, so the mutating calls below send
 * the configured test token and the script also proves that an anonymous call is refused without
 * touching a control route.
 *
 * Phase 4 makes the operational state persisted and default OFF, so the script first proves that
 * default and turns the system ON through `POST /api/system/mode` before exercising the Phase 3
 * routes, then turns it OFF again and proves that new work is refused.
 *
 * Usage: node scripts/smoke-phase3-hardening.js
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const PORT = Number(process.env.TRYN_SMOKE_PORT || 4799);
const DATABASE_PATH = path.join(os.tmpdir(), `tryn-smoke-${process.pid}.db`);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const CONTROL_KEY = ['TRYN', 'CONTROL', 'TOKEN'].join('_');
const CONTROL_HEADER = ['x-tryn', 'control-token'].join('-');
const OPERATOR_VALUE = 'smoke-operator-value';

for (const suffix of ['', '-wal', '-shm']) {
  try { fs.unlinkSync(`${DATABASE_PATH}${suffix}`); } catch { /* nothing to remove */ }
}

const server = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'index.js')], {
  cwd: path.join(__dirname, '..'),
  env: {
    PATH: process.env.PATH,
    NODE_ENV: 'development',
    TRYN_SYSTEM_MODE: 'PAPER',
    TRYN_LOG_LEVEL: 'error',
    TRYN_API_PORT: String(PORT),
    TRYN_API_EVALUATE_MIN_INTERVAL_MS: '0',
    DATABASE_URL: DATABASE_PATH,
    [CONTROL_KEY]: OPERATOR_VALUE
  },
  stdio: ['ignore', 'pipe', 'pipe']
});

let serverOutput = '';
server.stdout.on('data', (chunk) => { serverOutput += chunk.toString(); });
server.stderr.on('data', (chunk) => { serverOutput += chunk.toString(); });

async function call(method, routePath, body = null, { operator = false } = {}) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (operator) headers[CONTROL_HEADER] = OPERATOR_VALUE;
  const response = await fetch(`${BASE_URL}${routePath}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
  let payload = null;
  try { payload = await response.json(); } catch { /* non-JSON responses are fine */ }
  return { status: response.status, body: payload };
}

async function waitForServer() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${BASE_URL}/api/health`);
      if (response.ok) return;
    } catch { /* not listening yet */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`the server did not become ready:\n${serverOutput}`);
}

let failures = 0;
function check(label, passed, detail = '') {
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? ` :: ${detail}` : ''}`);
  if (!passed) failures += 1;
}

(async () => {
  try {
    await waitForServer();

    const health = await call('GET', '/api/health');
    check('health is 200 and not live', health.status === 200 && health.body.liveTradingEnabled === false);

    const status = await call('GET', '/api/status');
    check('status reports PAPER and an operator-gated control surface', status.status === 200
      && status.body.systemMode === 'PAPER'
      && status.body.liveTradingEnabled === false
      && status.body.controlSurface === 'operator_token_required');

    const intelligence = await call('GET', '/api/intelligence/status');
    check('intelligence status publishes the exit and request policy', intelligence.status === 200
      && intelligence.body.exitExecution.unknownDepthFallbackBps === 150
      && intelligence.body.exitExecution.requireExitLiquidity === false
      && intelligence.body.outcomeMetrics.net === 'netReturnPct'
      && intelligence.body.requestProtection.evaluateMaxCandidates === 20
      && intelligence.body.account.cashUsd === 1000
      && intelligence.body.operatorControl.enabled === true
      && intelligence.body.operatorControl.header === CONTROL_HEADER
      && intelligence.body.operatorControl.failClosed === true);

    // Phase 4: a new installation is OFF, and OFF blocks new work before any provider call.
    const initialState = await call('GET', '/api/system/mode');
    check('a new installation reports the persisted state OFF', initialState.status === 200
      && initialState.body.mode === 'OFF'
      && initialState.body.operational === false
      && initialState.body.persisted === true
      && initialState.body.liveTradingEnabled === false);

    const anonymousModeChange = await call('POST', '/api/system/mode', { mode: 'ON' });
    check('changing the operational state requires the operator credential', anonymousModeChange.status === 401
      && anonymousModeChange.body.error === 'unauthorized');

    const invalidMode = await call('POST', '/api/system/mode', { mode: 'LIVE' }, { operator: true });
    check('an unsupported mode is rejected and never enables LIVE', invalidMode.status === 400
      && invalidMode.body.error === 'invalid_mode'
      && invalidMode.body.liveTradingEnabled === false);

    const offScan = await call('POST', '/api/scan', null, { operator: true });
    check('OFF refuses a discovery scan with system_off', offScan.status === 409
      && offScan.body.error === 'system_off'
      && offScan.body.liveTradingEnabled === false);

    const offEvaluate = await call('POST', '/api/intelligence/evaluate', { limit: 1 }, { operator: true });
    check('OFF refuses an evaluation cycle with system_off', offEvaluate.status === 409
      && offEvaluate.body.error === 'system_off');

    const turnedOn = await call('POST', '/api/system/mode', { mode: 'ON', reason: 'smoke' }, { operator: true });
    check('an authorized change turns the persisted state ON', turnedOn.status === 200
      && turnedOn.body.mode === 'ON'
      && turnedOn.body.previousMode === 'OFF'
      && turnedOn.body.changed === true
      && turnedOn.body.source === 'operator_token'
      && turnedOn.body.liveTradingEnabled === false);

    const modeReadBack = await call('GET', '/api/system/mode');
    check('the change is readable and audited without the credential', modeReadBack.status === 200
      && modeReadBack.body.mode === 'ON'
      && modeReadBack.body.operational === true
      && Array.isArray(modeReadBack.body.recentChanges)
      && modeReadBack.body.recentChanges.length === 1
      && !JSON.stringify(modeReadBack.body).includes(OPERATOR_VALUE));

    // The state-changing surface must refuse an anonymous caller before it validates anything.
    const anonymousEvaluate = await call('POST', '/api/intelligence/evaluate', { limit: 1 });
    check('evaluate requires the operator credential', anonymousEvaluate.status === 401
      && anonymousEvaluate.body.error === 'unauthorized'
      && anonymousEvaluate.body.liveTradingEnabled === false);

    const anonymousScan = await call('POST', '/api/scan');
    check('scan requires the operator credential without contacting a provider', anonymousScan.status === 401
      && anonymousScan.body.error === 'unauthorized');

    const anonymousMonitor = await call('POST', '/api/paper/monitor', { limit: 1 });
    check('monitor requires the operator credential', anonymousMonitor.status === 401
      && anonymousMonitor.body.error === 'unauthorized');

    const zeroLimit = await call('POST', '/api/intelligence/evaluate', { limit: 0 }, { operator: true });
    check('evaluate rejects limit=0 with invalid_limit', zeroLimit.status === 400 && zeroLimit.body.error === 'invalid_limit');

    const bigLimit = await call('POST', '/api/intelligence/evaluate', { limit: 21 }, { operator: true });
    check('evaluate rejects limit=21 with invalid_limit', bigLimit.status === 400 && bigLimit.body.error === 'invalid_limit');

    const noScan = await call('POST', '/api/intelligence/evaluate', { limit: 1 }, { operator: true });
    check('evaluate without a completed scan is a 409', noScan.status === 409 && noScan.body.error === 'scan_not_run');

    const monitor = await call('POST', '/api/paper/monitor', { limit: 3 }, { operator: true });
    check('monitor cycle responds and is not live', monitor.status === 200 && monitor.body.liveTradingEnabled === false);

    const badMonitor = await call('POST', '/api/paper/monitor', { limit: 0 }, { operator: true });
    check('monitor rejects limit=0 with invalid_limit', badMonitor.status === 400 && badMonitor.body.error === 'invalid_limit');

    const killSwitch = await call('POST', '/api/control/kill-switch', { engaged: true });
    check('kill switch requires the operator credential', killSwitch.status === 401 && killSwitch.body.error === 'unauthorized');

    const close = await call('POST', '/api/paper/positions/1/close', {}, { operator: true });
    check('closing a missing position is a 404', close.status === 404 && close.body.error === 'position_not_found');

    const journal = await call('GET', '/api/paper/journal');
    check('journal responds with entries', journal.status === 200 && Array.isArray(journal.body.entries));

    const refused = JSON.stringify(journal.body.entries);
    check('the operator credential is never written to the journal', !refused.includes(OPERATOR_VALUE));

    // Phase 4: returning to OFF is durable and closes the workflow again.
    const turnedOff = await call('POST', '/api/system/mode', { mode: 'OFF', reason: 'smoke_done' }, { operator: true });
    check('the authorized change back to OFF is persisted', turnedOff.status === 200
      && turnedOff.body.mode === 'OFF'
      && turnedOff.body.previousMode === 'ON');

    const offAgain = await call('POST', '/api/scan', null, { operator: true });
    check('OFF refuses new work again without contacting a provider', offAgain.status === 409
      && offAgain.body.error === 'system_off');

    const unknown = await call('GET', '/api/nope');
    check('unknown routes are a 404', unknown.status === 404);
  } catch (error) {
    console.error(`smoke test failed: ${error.message}`);
    failures += 1;
  } finally {
    server.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(`${DATABASE_PATH}${suffix}`); } catch { /* already gone */ }
    }
    console.log(`temporary database removed: ${!fs.existsSync(DATABASE_PATH)}`);
    console.log(failures === 0 ? 'SMOKE OK' : `SMOKE FAILED (${failures})`);
    process.exit(failures === 0 ? 0 : 1);
  }
})();
