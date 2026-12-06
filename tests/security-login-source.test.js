/**
 * SEC-03 regression tests: login throttling is per source, cannot lock out another source, does
 * not trust spoofable forwarding headers by default, keeps a bounded source map and preserves the
 * CSRF contract.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createConfig } = require('../backend/config');
const { initializeDatabase } = require('../backend/db');
const { createApp } = require('../backend/app');
const { createOperationalStateStore } = require('../backend/system/operational-state');
const {
  createLoginLimiter,
  createSessionManager,
  SESSION_COOKIE,
  CSRF_HEADER
} = require('../backend/auth/sessions');
const { OPERATOR_TOKEN, operatorConfig } = require('./helpers/operator');

async function withBackend(run, { trustProxyHops = 1, maxTrackedSources = 100, clock } = {}) {
  const db = await initializeDatabase(':memory:');
  try {
    const now = () => clock.current;
    const sessionManager = createSessionManager({
      db,
      operatorToken: OPERATOR_TOKEN,
      maxLoginAttempts: 3,
      loginWindowMs: 60_000,
      maxLoginTrackedSources: maxTrackedSources,
      now
    });
    const config = createConfig(operatorConfig({ TRYN_LOG_LEVEL: 'error' }));
    const operationalState = createOperationalStateStore({ db });
    operationalState.set('OFF', { actor: 'test', source: 'sec-03', reason: 'test' });
    const app = createApp({
      ...config,
      api: { ...config.api, trustProxyHops },
      db,
      sessionManager,
      operationalState
    });
    return await run({ app, db, sessionManager });
  } finally {
    db.close();
  }
}

function loginRequest(app, token, source) {
  return request(app).post('/api/auth/session').set('x-forwarded-for', source).send({ token });
}

test('SEC-03: one abusive source cannot lock out the legitimate operator on another source', async () => {
  const clock = { current: 1_700_000_000_000 };
  await withBackend(async ({ app }) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assert.equal((await loginRequest(app, 'wrong', '10.6.0.1')).status, 401);
    }
    const throttled = await loginRequest(app, 'wrong', '10.6.0.1');
    assert.equal(throttled.status, 429);
    assert.equal(throttled.body.error, 'too_many_attempts');
    assert.ok(Number(throttled.headers['retry-after']) >= 1);

    // The correct credential from the abusive source stays blocked for this window.
    assert.equal((await loginRequest(app, OPERATOR_TOKEN, '10.6.0.1')).status, 429);

    // A different source is not affected: no global lockout.
    const otherSource = await loginRequest(app, OPERATOR_TOKEN, '10.6.0.2');
    assert.equal(otherSource.status, 200);
    assert.equal(otherSource.body.authenticated, true);
    assert.ok(otherSource.body.csrfToken);

    clock.current += 60_001;
    const recovered = await loginRequest(app, OPERATOR_TOKEN, '10.6.0.1');
    assert.equal(recovered.status, 200);
  }, { clock });
});

test('SEC-03: X-Forwarded-For cannot rotate the bucket without explicit proxy trust', async () => {
  const clock = { current: 1_700_000_000_000 };
  await withBackend(async ({ app }) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await loginRequest(app, 'wrong', `10.7.0.${attempt + 1}`);
      assert.equal(response.status, 401);
    }
    const rotated = await loginRequest(app, OPERATOR_TOKEN, '10.7.0.99');
    assert.equal(rotated.status, 429, 'the socket source is shared, so rotating the header does not help');
  }, { clock, trustProxyHops: 0 });
});

test('SEC-03: a successful login clears only its own source', async () => {
  const clock = { current: 1_700_000_000_000 };
  await withBackend(async ({ app }) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await loginRequest(app, 'wrong', '10.8.0.1');
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await loginRequest(app, 'wrong', '10.8.0.2');
    }
    assert.equal((await loginRequest(app, OPERATOR_TOKEN, '10.8.0.1')).status, 200);
    assert.equal((await loginRequest(app, 'wrong', '10.8.0.2')).status, 429,
      'source 2 was not reset by source 1 logging in');
  }, { clock });
});

test('SEC-03: the per-source failure map is bounded', () => {
  let clock = 1_700_000_000_000;
  const limiter = createLoginLimiter({
    maxAttempts: 2,
    windowMs: 60_000,
    maxTrackedSources: 2,
    now: () => clock
  });

  for (const source of ['10.9.0.1', '10.9.0.2', '10.9.0.3', '10.9.0.4']) {
    limiter.recordFailure(source);
  }
  const state = limiter.getState();
  assert.equal(state.trackedSources, 2);
  assert.equal(state.maxAttempts, 2);
  assert.equal(state.maxTrackedSources ?? state.trackedSources, 2);
});

test('SEC-03: session login still requires the CSRF value for cookie-authenticated changes', async () => {
  const clock = { current: 1_700_000_000_000 };
  await withBackend(async ({ app }) => {
    const login = await loginRequest(app, OPERATOR_TOKEN, '10.10.0.1');
    assert.equal(login.status, 200);
    const cookie = Array.isArray(login.headers['set-cookie']) ? login.headers['set-cookie'][0] : login.headers['set-cookie'];
    const cookieValue = cookie.split(';')[0].slice(`${SESSION_COOKIE}=`.length);

    const noCsrf = await request(app)
      .post('/api/system/mode')
      .set('Cookie', `${SESSION_COOKIE}=${cookieValue}`)
      .send({ mode: 'ON' });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.body.error, 'invalid_csrf');

    const withCsrf = await request(app)
      .post('/api/system/mode')
      .set('Cookie', `${SESSION_COOKIE}=${cookieValue}`)
      .set(CSRF_HEADER, login.body.csrfToken)
      .send({ mode: 'ON', reason: 'sec_03_test' });
    assert.equal(withCsrf.status, 200);
    assert.equal(withCsrf.body.source, 'session');
  }, { clock });
});
