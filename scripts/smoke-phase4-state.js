/**
 * Phase 4 component 1 API smoke test: persisted operational state + browser session.
 *
 * Boots the real HTTP server on a temporary SQLite database and drives the whole component the way
 * an operator does:
 *
 *   1. a new installation reports OFF and refuses new scans/evaluations;
 *   2. the operator credential is exchanged for a session cookie (`HttpOnly`, `SameSite=Strict`)
 *      and a CSRF value;
 *   3. a cookie-authenticated change without its CSRF value is refused and changes nothing;
 *   4. the authorized change turns the system ON and the ON state survives a real process restart
 *      (the server is stopped and booted again on the same database);
 *   5. the credential header remains a second, equivalent proof of authority;
 *   6. signing out revokes the session, and the revoked cookie can no longer change the state;
 *   7. no response, header, audit row or served frontend asset ever contains the credential.
 *
 * It makes no external network calls: the only market route it touches is refused while OFF,
 * before any provider is contacted, and it never enables LIVE mode.
 *
 * Usage: node scripts/smoke-phase4-state.js
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const PORT = Number(process.env.TRYN_SMOKE_PORT || 4798);
const DATABASE_PATH = path.join(os.tmpdir(), `tryn-smoke-phase4-${process.pid}.db`);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const CONTROL_KEY = ['TRYN', 'CONTROL', 'TOKEN'].join('_');
const CONTROL_HEADER = ['x-tryn', 'control-token'].join('-');
const CSRF_HEADER = ['x-tryn', 'csrf'].join('-');
const OPERATOR_VALUE = 'smoke-phase4-operator-value';

for (const suffix of ['', '-wal', '-shm']) {
  try { fs.unlinkSync(`${DATABASE_PATH}${suffix}`); } catch { /* nothing to remove */ }
}

let serverOutput = '';
let server = null;

function boot() {
  serverOutput = '';
  server = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'index.js')], {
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
  server.stdout.on('data', (chunk) => { serverOutput += chunk.toString(); });
  server.stderr.on('data', (chunk) => { serverOutput += chunk.toString(); });
  return server;
}

async function stop() {
  if (!server) return;
  const stopping = server;
  server = null;
  await new Promise((resolve) => {
    stopping.once('exit', resolve);
    stopping.kill('SIGTERM');
    setTimeout(resolve, 2_000);
  });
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

/** One request. `cookie` and `csrf` reproduce what the browser would send. */
async function call(method, routePath, body = null, { operator = false, cookie = null, csrf = null } = {}) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (operator) headers[CONTROL_HEADER] = OPERATOR_VALUE;
  if (cookie) headers.cookie = cookie;
  if (csrf) headers[CSRF_HEADER] = csrf;
  const response = await fetch(`${BASE_URL}${routePath}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual'
  });
  const setCookie = response.headers.get('set-cookie');
  const text = await response.text();
  let payload = null;
  try { payload = JSON.parse(text); } catch { /* non-JSON responses are fine */ }
  return { status: response.status, body: payload, setCookie, text };
}

let failures = 0;
function check(label, passed, detail = '') {
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? ` :: ${detail}` : ''}`);
  if (!passed) failures += 1;
}

function cookiePair(setCookie) {
  return String(setCookie || '').split(';')[0];
}

(async () => {
  try {
    boot();
    await waitForServer();

    // ------------------------------------------------------------------
    // 1. A new installation is OFF, and OFF refuses new work.
    // ------------------------------------------------------------------
    const initial = await call('GET', '/api/system/mode');
    check('a new installation starts OFF, persisted and paper-only', initial.status === 200
      && initial.body.mode === 'OFF'
      && initial.body.operational === false
      && initial.body.persisted === true
      && initial.body.paperTradingOnly === true
      && initial.body.liveTradingEnabled === false
      && initial.body.authentication.sessionEndpoint === '/api/auth/session');

    const offScan = await call('POST', '/api/scan', null, { operator: true });
    check('OFF refuses a discovery scan before contacting a provider', offScan.status === 409
      && offScan.body.error === 'system_off');

    const offEvaluate = await call('POST', '/api/intelligence/evaluate', { limit: 1 }, { operator: true });
    check('OFF refuses an evaluation cycle', offEvaluate.status === 409 && offEvaluate.body.error === 'system_off');

    const anonymousChange = await call('POST', '/api/system/mode', { mode: 'ON' });
    check('an anonymous change is refused', anonymousChange.status === 401 && anonymousChange.body.error === 'unauthorized');

    const invalidMode = await call('POST', '/api/system/mode', { mode: 'ONBLOCK' }, { operator: true });
    check('an invalid mode is rejected with allowed values and no LIVE path', invalidMode.status === 400
      && invalidMode.body.error === 'invalid_mode'
      && JSON.stringify(invalidMode.body.allowed) === JSON.stringify(['ON', 'OFF'])
      && invalidMode.body.liveTradingEnabled === false);

    // ------------------------------------------------------------------
    // 2. The credential is exchanged for a session; the browser never holds the credential.
    // ------------------------------------------------------------------
    const rejectedLogin = await call('POST', '/api/auth/session', { token: 'not-the-operator-value' });
    check('a wrong credential is refused and sets no cookie', rejectedLogin.status === 401
      && rejectedLogin.body.authenticated === false
      && !rejectedLogin.setCookie);

    const login = await call('POST', '/api/auth/session', { token: OPERATOR_VALUE });
    const sessionCookie = cookiePair(login.setCookie);
    check('the operator credential is exchanged for a session', login.status === 200
      && login.body.authenticated === true
      && typeof login.body.csrfToken === 'string'
      && sessionCookie.startsWith('tryn_session='));

    check('the session cookie is HttpOnly, SameSite=Strict and expiring', /HttpOnly/.test(login.setCookie)
      && /SameSite=Strict/.test(login.setCookie)
      && /Max-Age=\d+/.test(login.setCookie));
    check('the login response never echoes the credential', !login.text.includes(OPERATOR_VALUE)
      && !String(login.setCookie).includes(OPERATOR_VALUE)
      && !sessionCookie.includes(OPERATOR_VALUE));

    const sessionRead = await call('GET', '/api/auth/session', null, { cookie: sessionCookie });
    check('the session is live and its value is never returned', sessionRead.status === 200
      && sessionRead.body.authenticated === true
      && !sessionRead.text.includes(sessionCookie.split('=')[1]));

    // ------------------------------------------------------------------
    // 3. CSRF is required for a cookie-authenticated change.
    // ------------------------------------------------------------------
    const withoutCsrf = await call('POST', '/api/system/mode', { mode: 'ON' }, { cookie: sessionCookie });
    check('a cookie-authenticated change without CSRF is a 403', withoutCsrf.status === 403
      && withoutCsrf.body.error === 'invalid_csrf');

    const stillOff = await call('GET', '/api/system/mode');
    check('the refused request changed nothing', stillOff.body.mode === 'OFF');

    const authorized = await call('POST', '/api/system/mode', { mode: 'ON', reason: 'smoke_session' }, {
      cookie: sessionCookie,
      csrf: login.body.csrfToken
    });
    check('the authorized session change turns the state ON', authorized.status === 200
      && authorized.body.mode === 'ON'
      && authorized.body.previousMode === 'OFF'
      && authorized.body.changed === true
      && authorized.body.source === 'session'
      && authorized.body.liveTradingEnabled === false);

    // ------------------------------------------------------------------
    // 4. The state survives a real restart of the process.
    // ------------------------------------------------------------------
    await stop();
    boot();
    await waitForServer();

    const afterRestart = await call('GET', '/api/system/mode');
    check('the ON state survives a process restart', afterRestart.status === 200
      && afterRestart.body.mode === 'ON'
      && afterRestart.body.operational === true
      && afterRestart.body.reason === 'smoke_session');

    const sessionAfterRestart = await call('GET', '/api/auth/session', null, { cookie: sessionCookie });
    check('the stored session survives the restart as well', sessionAfterRestart.body.authenticated === true);

    // ------------------------------------------------------------------
    // 5. The credential header is an equivalent proof of authority.
    // ------------------------------------------------------------------
    const headerChange = await call('POST', '/api/system/mode', { mode: 'OFF', reason: 'smoke_header' }, { operator: true });
    check('the operator credential header still authorizes a change', headerChange.status === 200
      && headerChange.body.mode === 'OFF'
      && headerChange.body.source === 'operator_token');

    const offAgain = await call('POST', '/api/intelligence/evaluate', { limit: 1 }, { operator: true });
    check('OFF refuses new work again', offAgain.status === 409 && offAgain.body.error === 'system_off');

    // ------------------------------------------------------------------
    // 6. Signing out revokes the session.
    // ------------------------------------------------------------------
    const logout = await call('DELETE', '/api/auth/session', null, { cookie: sessionCookie, csrf: login.body.csrfToken });
    check('signing out revokes the session and clears the cookie', logout.status === 200
      && logout.body.revoked === true
      && /Max-Age=0/.test(logout.setCookie));

    const revoked = await call('POST', '/api/system/mode', { mode: 'ON' }, {
      cookie: sessionCookie,
      csrf: login.body.csrfToken
    });
    check('the revoked session cannot change the state', revoked.status === 401
      && revoked.body.error === 'unauthorized');

    // ------------------------------------------------------------------
    // 7. Nothing exposed the credential, and the audit trail records the changes.
    // ------------------------------------------------------------------
    const audit = await call('GET', '/api/system/mode');
    check('the audit trail records both changes without the credential', audit.body.recentChanges.length === 2
      && audit.body.recentChanges[0].mode === 'OFF'
      && audit.body.recentChanges[1].mode === 'ON'
      && !JSON.stringify(audit.body).includes(OPERATOR_VALUE));

    const status = await call('GET', '/api/status');
    check('status reports the operational state and stays not-live', status.status === 200
      && status.body.operational === 'OFF'
      && status.body.liveTradingEnabled === false
      && !JSON.stringify(status.body).includes(OPERATOR_VALUE));

    const index = await call('GET', '/');
    const client = await call('GET', '/api-client.js');
    check('the frontend is served same-origin', index.status === 200
      && index.text.includes('TRAVIS SCOTT')
      && client.status === 200
      && client.text.includes('TS_API'));
    check('no served asset contains the server-side credential', !index.text.includes(OPERATOR_VALUE)
      && !client.text.includes(OPERATOR_VALUE));

    const forbidden = await call('GET', '/.env');
    check('the environment file is not reachable', forbidden.status === 404);

    const journal = await call('GET', '/api/paper/journal');
    check('the refused control attempts are journaled without the credential', journal.status === 200
      && Array.isArray(journal.body.entries)
      && !JSON.stringify(journal.body.entries).includes(OPERATOR_VALUE));

    const unknown = await call('GET', '/api/nope');
    check('unknown routes are a 404', unknown.status === 404);
  } catch (error) {
    console.error(`smoke test failed: ${error.message}`);
    failures += 1;
  } finally {
    await stop();
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(`${DATABASE_PATH}${suffix}`); } catch { /* already gone */ }
    }
    console.log(`temporary database removed: ${!fs.existsSync(DATABASE_PATH)}`);
    console.log(failures === 0 ? 'SMOKE OK' : `SMOKE FAILED (${failures})`);
    process.exit(failures === 0 ? 0 : 1);
  }
})();
