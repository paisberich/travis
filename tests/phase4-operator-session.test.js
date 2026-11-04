/**
 * Phase 4 component 1 — browser authentication for the control surface.
 *
 * Acceptance criteria covered here: 3 (unauthorized requests cannot change the state),
 * 9 (the frontend renders the backend state and never shows a false success) and
 * 10 (no server-side credential reaches the browser, a response, a log or an audit record).
 *
 * The session is the only browser-compatible proof of operator authority; the credential itself is
 * never stored by the frontend. All of this is deterministic and offline.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createConfig } = require('../backend/config');
const { initializeDatabase } = require('../backend/db');
const { createApp } = require('../backend/app');
const { createOperationalStateStore } = require('../backend/system/operational-state');
const {
  createSessionManager,
  sha256,
  SESSION_COOKIE,
  CSRF_HEADER
} = require('../backend/auth/sessions');
const { OPERATOR_HEADER, OPERATOR_TOKEN, operatorConfig } = require('./helpers/operator');
const { makeCandidate } = require('./helpers/market');
const apiClient = require('../api-client');

async function withDatabase(run) {
  const db = await initializeDatabase(':memory:');
  try {
    return await run(db);
  } finally {
    db.close();
  }
}

/** Extracts the cookie value from a Set-Cookie header. */
function cookieValueFrom(setCookie) {
  const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  assert.ok(typeof header === 'string' && header.length > 0, 'expected a Set-Cookie header');
  return header.split(';')[0].split('=').slice(1).join('=');
}

function sessionHarness({ db, operatorToken = OPERATOR_TOKEN, ttlMs = 60 * 60 * 1_000, now = Date.now, maxLoginAttempts = 10, loginWindowMs = 5 * 60 * 1_000 }) {
  const overrides = {
    TRYN_SYSTEM_MODE: 'PAPER',
    TRYN_LOG_LEVEL: 'error',
    ...(operatorToken ? {} : { TRYN_CONTROL_TOKEN: '' })
  };
  const config = createConfig(operatorToken ? operatorConfig(overrides) : overrides);
  const operationalState = createOperationalStateStore({ db });
  const sessionManager = createSessionManager({ db, operatorToken, ttlMs, now, maxLoginAttempts, loginWindowMs });
  const candidates = [makeCandidate()];
  const marketIntelligence = {
    scan: async () => ({ status: 'ok', scannedAt: new Date().toISOString(), candidates, rejected: [], warnings: [], snapshotsPersisted: 0 }),
    getLatestScan: () => ({ status: 'ok', scannedAt: new Date().toISOString(), candidates })
  };
  const { createIntelligencePipeline } = require('../backend/intelligence');
  const pipeline = createIntelligencePipeline({ config, db, marketIntelligence, operationalState });
  const app = createApp({ ...config, db, marketIntelligence, intelligencePipeline: pipeline, operationalState, sessionManager });
  return { app, config, operationalState, sessionManager, pipeline };
}

// ---------------------------------------------------------------------------
// Session creation and cookie handling
// ---------------------------------------------------------------------------

test('a session is created from the operator credential and stored only as a digest', async () => {
  await withDatabase(async (db) => {
    const { app } = sessionHarness({ db });

    const login = await request(app).post('/api/auth/session').send({ token: OPERATOR_TOKEN });
    assert.equal(login.status, 200);
    assert.equal(login.body.authenticated, true);
    assert.ok(Number.isFinite(Date.parse(login.body.expiresAt)));
    assert.equal(login.body.csrfHeader, CSRF_HEADER);
    assert.ok(typeof login.body.csrfToken === 'string' && login.body.csrfToken.length >= 32);
    assert.ok(!JSON.stringify(login.body).includes(OPERATOR_TOKEN), 'the response must not echo the credential');

    const setCookie = login.headers['set-cookie'];
    assert.ok(setCookie, 'a session cookie is required');
    const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    assert.match(header, new RegExp(`^${SESSION_COOKIE}=`));
    assert.match(header, /HttpOnly/);
    assert.match(header, /SameSite=Strict/);
    assert.match(header, /Path=\//);
    assert.match(header, /Max-Age=\d+/);
    assert.ok(!header.includes(OPERATOR_TOKEN), 'the cookie must not carry the credential');

    const cookie = cookieValueFrom(setCookie);
    assert.notEqual(cookie, OPERATOR_TOKEN);
    assert.ok(cookie.length >= 64, 'a session value must be high entropy');

    // Only a digest is persisted: a database read cannot replay the session.
    const row = db.prepare('SELECT token_hash AS tokenHash, csrf_hash AS csrfHash FROM operator_sessions').get();
    assert.equal(row.tokenHash, sha256(cookie));
    assert.notEqual(row.tokenHash, cookie);
    assert.notEqual(row.csrfHash, login.body.csrfToken);

    const stored = JSON.stringify(db.prepare('SELECT * FROM operator_sessions').all());
    assert.ok(!stored.includes(cookie));
    assert.ok(!stored.includes(login.body.csrfToken));
    assert.ok(!stored.includes(OPERATOR_TOKEN));
  });
});

test('the session cookie is marked Secure when the request arrives over TLS', async () => {
  await withDatabase(async (db) => {
    const { app } = sessionHarness({ db });
    const login = await request(app)
      .post('/api/auth/session')
      .set('x-forwarded-proto', 'https')
      .send({ token: OPERATOR_TOKEN });
    const header = Array.isArray(login.headers['set-cookie']) ? login.headers['set-cookie'][0] : login.headers['set-cookie'];
    assert.match(header, /Secure/);

    const insecure = await request(app).post('/api/auth/session').send({ token: OPERATOR_TOKEN });
    const insecureHeader = Array.isArray(insecure.headers['set-cookie']) ? insecure.headers['set-cookie'][0] : insecure.headers['set-cookie'];
    assert.ok(!/;\s*Secure/.test(insecureHeader));
  });
});

test('an invalid credential is refused, reported and never stored', async () => {
  await withDatabase(async (db) => {
    const { app, operationalState } = sessionHarness({ db });

    for (const token of ['', 'wrong-token', OPERATOR_TOKEN.slice(0, 10), undefined]) {
      const response = await request(app).post('/api/auth/session').send({ token });
      assert.equal(response.status, 401, `token=${JSON.stringify(token)} must be refused`);
      assert.equal(response.body.error, 'unauthorized');
      assert.equal(response.body.authenticated, false);
      assert.ok(!response.headers['set-cookie'], 'a refused login must not set a session cookie');
    }

    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM operator_sessions').get().count, 0);
    assert.equal(operationalState.get().mode, 'OFF');
  });
});

test('repeated failed logins are throttled before the credential can be guessed', async () => {
  await withDatabase(async (db) => {
    let clock = Date.now();
    const { app } = sessionHarness({ db, maxLoginAttempts: 3, loginWindowMs: 60_000, now: () => clock });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await request(app).post('/api/auth/session').send({ token: 'wrong' });
      assert.equal(response.status, 401);
    }

    const throttled = await request(app).post('/api/auth/session').send({ token: 'wrong' });
    assert.equal(throttled.status, 429);
    assert.equal(throttled.body.error, 'too_many_attempts');
    assert.ok(Number(throttled.headers['retry-after']) >= 1);

    // The correct credential is refused while the throttle is active.
    const stillThrottled = await request(app).post('/api/auth/session').send({ token: OPERATOR_TOKEN });
    assert.equal(stillThrottled.status, 429);

    clock += 61_000;
    const allowed = await request(app).post('/api/auth/session').send({ token: OPERATOR_TOKEN });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.authenticated, true);
  });
});

test('with no operator credential configured, sessions are disabled and no session can exist', async () => {
  await withDatabase(async (db) => {
    const { app } = sessionHarness({ db, operatorToken: '' });
    const login = await request(app).post('/api/auth/session').send({ token: 'anything' });
    assert.equal(login.status, 503);
    assert.equal(login.body.error, 'control_disabled');

    const status = await request(app).get('/api/auth/session');
    assert.equal(status.status, 200);
    assert.equal(status.body.authenticated, false);

    const change = await request(app).post('/api/system/mode').send({ mode: 'ON' });
    assert.equal(change.status, 503);
  });
});

// ---------------------------------------------------------------------------
// Using the session, CSRF and expiry
// ---------------------------------------------------------------------------

test('a cookie-authenticated request changes the state only with its CSRF value', async () => {
  await withDatabase(async (db) => {
    const { app, operationalState } = sessionHarness({ db });
    const login = await request(app).post('/api/auth/session').send({ token: OPERATOR_TOKEN });
    const cookie = cookieValueFrom(login.headers['set-cookie']);
    const csrfToken = login.body.csrfToken;

    // Without the CSRF header the request is refused and nothing changes.
    const withoutCsrf = await request(app)
      .post('/api/system/mode')
      .set('Cookie', `${SESSION_COOKIE}=${cookie}`)
      .send({ mode: 'ON' });
    assert.equal(withoutCsrf.status, 403);
    assert.equal(withoutCsrf.body.error, 'invalid_csrf');
    assert.equal(operationalState.get().mode, 'OFF');

    const wrongCsrf = await request(app)
      .post('/api/system/mode')
      .set('Cookie', `${SESSION_COOKIE}=${cookie}`)
      .set(CSRF_HEADER, 'x'.repeat(csrfToken.length))
      .send({ mode: 'ON' });
    assert.equal(wrongCsrf.status, 403);
    assert.equal(operationalState.get().mode, 'OFF');

    const authorized = await request(app)
      .post('/api/system/mode')
      .set('Cookie', `${SESSION_COOKIE}=${cookie}`)
      .set(CSRF_HEADER, csrfToken)
      .send({ mode: 'ON', reason: 'browser_session' });
    assert.equal(authorized.status, 200);
    assert.equal(authorized.body.mode, 'ON');
    assert.equal(authorized.body.source, 'session');
    assert.equal(operationalState.get().mode, 'ON');

    // The audit trail names the transport, not the credential.
    const audit = operationalState.getAuditLog({ limit: 5 })[0];
    assert.equal(audit.source, 'session');
    assert.ok(!JSON.stringify(audit).includes(OPERATOR_TOKEN));
    assert.ok(!JSON.stringify(audit).includes(cookie));
  });
});

test('an expired session is refused, cleared and cannot change the state', async () => {
  await withDatabase(async (db) => {
    let clock = Date.now();
    const { app, operationalState } = sessionHarness({ db, ttlMs: 60_000, now: () => clock });
    const login = await request(app).post('/api/auth/session').send({ token: OPERATOR_TOKEN });
    const cookie = cookieValueFrom(login.headers['set-cookie']);
    const csrfToken = login.body.csrfToken;

    const beforeExpiry = await request(app).get('/api/auth/session').set('Cookie', `${SESSION_COOKIE}=${cookie}`);
    assert.equal(beforeExpiry.body.authenticated, true);

    clock += 61_000;

    const expired = await request(app)
      .post('/api/system/mode')
      .set('Cookie', `${SESSION_COOKIE}=${cookie}`)
      .set(CSRF_HEADER, csrfToken)
      .send({ mode: 'ON' });
    assert.equal(expired.status, 401);
    assert.equal(expired.body.error, 'unauthorized');
    assert.equal(expired.body.code, 'expired_session');
    assert.match(expired.headers['set-cookie'].join(';'), /Max-Age=0/, 'an expired session must be cleared');
    assert.equal(operationalState.get().mode, 'OFF');

    // Reading the session again confirms it is gone. The refusal above already revoked the expired
    // row, so this second read reports the row as revoked rather than expired; either way it is
    // not authenticated.
    const after = await request(app).get('/api/auth/session').set('Cookie', `${SESSION_COOKIE}=${cookie}`);
    assert.equal(after.body.authenticated, false);
    assert.ok(
      ['expired_session', 'revoked_session'].includes(after.body.reason),
      `unexpected reason: ${after.body.reason}`
    );
  });
});

test('signing out revokes the stored session and clears the cookie', async () => {
  await withDatabase(async (db) => {
    const { app, operationalState } = sessionHarness({ db });
    const login = await request(app).post('/api/auth/session').send({ token: OPERATOR_TOKEN });
    const cookie = cookieValueFrom(login.headers['set-cookie']);
    const csrfToken = login.body.csrfToken;

    const logout = await request(app)
      .delete('/api/auth/session')
      .set('Cookie', `${SESSION_COOKIE}=${cookie}`)
      .set(CSRF_HEADER, csrfToken);
    assert.equal(logout.status, 200);
    assert.equal(logout.body.authenticated, false);
    assert.equal(logout.body.revoked, true);
    assert.match(logout.headers['set-cookie'].join(';'), /Max-Age=0/);

    const reused = await request(app)
      .post('/api/system/mode')
      .set('Cookie', `${SESSION_COOKIE}=${cookie}`)
      .set(CSRF_HEADER, csrfToken)
      .send({ mode: 'ON' });
    assert.equal(reused.status, 401);
    assert.equal(operationalState.get().mode, 'OFF');

    // An anonymous sign-out clears only its own cookie and changes no server state.
    const anonymous = await request(app).delete('/api/auth/session').send();
    assert.equal(anonymous.status, 200);
    assert.equal(anonymous.body.revoked, false);
  });
});

test('the operator credential header still authorizes without a session', async () => {
  await withDatabase(async (db) => {
    const { app, operationalState } = sessionHarness({ db });
    const change = await request(app)
      .post('/api/system/mode')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ mode: 'ON' });
    assert.equal(change.status, 200);
    assert.equal(operationalState.get().mode, 'ON');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM operator_sessions').get().count, 0);
  });
});

// ---------------------------------------------------------------------------
// Criterion 9 — the frontend state machine and client never show a false success
// ---------------------------------------------------------------------------

test('criterion 9: the power state machine only shows a state the server confirmed', () => {
  let state = apiClient.initialPowerState();
  assert.equal(state.phase, 'loading');
  assert.equal(state.confirmedMode, null);
  assert.equal(state.needsAuth, false);

  state = apiClient.powerReducer(state, { type: 'LOAD_OK', mode: 'OFF' });
  assert.equal(state.phase, 'idle');
  assert.equal(state.confirmedMode, 'OFF');

  // Clicking while idle requests the change but must not display it yet.
  state = apiClient.powerReducer(state, { type: 'TOGGLE_REQUESTED', target: 'ON' });
  assert.equal(state.phase, 'saving');
  assert.equal(state.pendingMode, 'ON');
  assert.equal(state.confirmedMode, 'OFF', 'the displayed state must not change before the server confirms');

  // A failed save keeps the previous confirmed state: no false success.
  const failed = apiClient.powerReducer(state, { type: 'SAVE_FAILED', message: 'TRYN is not operational.', needsAuth: false });
  assert.equal(failed.phase, 'error');
  assert.equal(failed.confirmedMode, 'OFF');
  assert.equal(failed.pendingMode, null);
  assert.match(failed.message, /not operational/);

  // An authorization failure asks for a session and still shows no success.
  const unauthorized = apiClient.powerReducer(state, { type: 'SAVE_FAILED', message: 'Sign in again.', needsAuth: true });
  assert.equal(unauthorized.phase, 'error');
  assert.equal(unauthorized.needsAuth, true);
  assert.equal(unauthorized.confirmedMode, 'OFF');

  // Only a confirmed save updates the displayed state.
  const saved = apiClient.powerReducer(state, { type: 'SAVE_OK', mode: 'ON' });
  assert.equal(saved.phase, 'idle');
  assert.equal(saved.confirmedMode, 'ON');
  assert.equal(saved.needsAuth, false);

  // A state the backend cannot confirm (unmanaged or unknown) is never shown as running.
  const unmanaged = apiClient.powerReducer(apiClient.initialPowerState(), { type: 'LOAD_OK', mode: 'UNMANAGED' });
  assert.equal(unmanaged.confirmedMode, null);
  assert.equal(unmanaged.phase, 'error');
  assert.match(unmanaged.message, /unverified/i);

  // A toggle is ignored while a save is in flight, and a no-op toggle is ignored too.
  const saving = apiClient.powerReducer(apiClient.powerReducer(apiClient.initialPowerState(), { type: 'LOAD_OK', mode: 'OFF' }), { type: 'TOGGLE_REQUESTED', target: 'ON' });
  assert.equal(apiClient.powerReducer(saving, { type: 'TOGGLE_REQUESTED', target: 'OFF' }), saving);
  const idleOff = apiClient.powerReducer(apiClient.initialPowerState(), { type: 'LOAD_OK', mode: 'OFF' });
  assert.equal(apiClient.powerReducer(idleOff, { type: 'TOGGLE_REQUESTED', target: 'OFF' }), idleOff);
});

test('criterion 9: a failed request resolves as a failure and never throws', async () => {
  apiClient.clearAuth();

  apiClient.setFetchImpl(async () => ({
    status: 401,
    text: async () => JSON.stringify({ error: 'unauthorized', message: 'The operator session is missing, expired or revoked. Sign in again.' })
  }));
  const unauthorized = await apiClient.setSystemMode('ON');
  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.error.code, 'unauthorized');
  assert.equal(apiClient.isAuthError(unauthorized), true);

  apiClient.setFetchImpl(async () => ({
    status: 409,
    text: async () => JSON.stringify({ error: 'system_off', message: 'TRYN is not operational.' })
  }));
  const off = await apiClient.setSystemMode('ON');
  assert.equal(off.ok, false);
  assert.equal(off.error.code, 'system_off');

  apiClient.setFetchImpl(async () => { throw new Error('socket closed'); });
  const network = await apiClient.getSystemMode();
  assert.equal(network.ok, false);
  assert.equal(network.status, 0);
  assert.equal(network.error.code, 'network_error');

  apiClient.setFetchImpl(null);
});

test('criterion 9: the browser client holds only the session CSRF value, never the credential', async () => {
  apiClient.clearAuth();
  assert.equal(apiClient.getCsrfToken(), null);

  const calls = [];
  apiClient.setFetchImpl(async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/api/auth/session') && init.method === 'POST') {
      return { status: 200, text: async () => JSON.stringify({ authenticated: true, csrfToken: 'csrf-value', expiresAt: new Date(Date.now() + 1000).toISOString() }) };
    }
    return { status: 200, text: async () => JSON.stringify({ mode: 'ON', operational: true, liveTradingEnabled: false }) };
  });

  const login = await apiClient.login('typed-operator-credential');
  assert.equal(login.ok, true);
  assert.equal(apiClient.getCsrfToken(), 'csrf-value');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.deepEqual(JSON.parse(calls[0].init.body), { token: 'typed-operator-credential' });

  const change = await apiClient.setSystemMode('ON', 'browser_test');
  assert.equal(change.ok, true);
  assert.equal(calls[1].url, '/api/system/mode');
  assert.equal(calls[1].init.method, 'POST');
  assert.equal(calls[1].init.credentials, 'same-origin');
  assert.equal(calls[1].init.headers[apiClient.CSRF_HEADER], 'csrf-value');
  assert.deepEqual(JSON.parse(calls[1].init.body), { mode: 'ON', reason: 'browser_test' });

  const read = await apiClient.getSystemMode();
  assert.equal(read.ok, true);
  assert.equal(read.data.mode, 'ON');

  await apiClient.logout();
  assert.equal(apiClient.getCsrfToken(), null, 'signing out must drop the CSRF value');

  apiClient.setFetchImpl(null);
});

test('criterion 10: no response, header or stored row exposes the credential or a session value', async () => {
  await withDatabase(async (db) => {
    const { app } = sessionHarness({ db });
    const login = await request(app).post('/api/auth/session').send({ token: OPERATOR_TOKEN });
    const cookie = cookieValueFrom(login.headers['set-cookie']);
    const csrfToken = login.body.csrfToken;

    // Perform a real authorized change so the audit trail and the responses are not empty.
    const change = await request(app)
      .post('/api/system/mode')
      .set('Cookie', `${SESSION_COOKIE}=${cookie}`)
      .set(CSRF_HEADER, csrfToken)
      .send({ mode: 'ON', reason: 'criterion_10' });
    assert.equal(change.status, 200);

    const responses = [JSON.stringify(change.body), JSON.stringify(change.headers)];
    for (const routePath of ['/api/system/mode', '/api/auth/session', '/api/status', '/api/intelligence/status']) {
      const response = await request(app).get(routePath).set('Cookie', `${SESSION_COOKIE}=${cookie}`);
      responses.push(JSON.stringify(response.body));
      responses.push(JSON.stringify(response.headers));
    }
    const events = db.prepare('SELECT * FROM operational_state_events').all();
    // `SELECT *` returns the raw audit columns.
    assert.equal(events.length, 1, 'the change must be audited');
    assert.equal(events[0].mode, 'ON');
    assert.equal(events[0].previous_mode, 'OFF');
    responses.push(JSON.stringify(events));
    responses.push(JSON.stringify(db.prepare('SELECT * FROM operator_sessions').all()));

    for (const payload of responses) {
      assert.ok(!payload.includes(OPERATOR_TOKEN), 'the operator credential leaked');
      assert.ok(!payload.includes(cookie), 'the session value leaked');
      assert.ok(!payload.includes(csrfToken), 'the CSRF value leaked');
    }
  });
});
