/**
 * Phase 5, component 2 — read-only Telegram Mini App session exchange.
 *
 * Everything is synthetic and deterministic: fabricated bot token, fabricated signed initData
 * computed with an independent reference implementation of Telegram's documented HMAC algorithm,
 * an in-memory SQLite database, injected clocks and injected request guards. No network, no real
 * credential, no environment secret is read or printed anywhere in this file.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');

const { createConfig } = require('../backend/config');
const { initializeDatabase } = require('../backend/db');
const { createApp } = require('../backend/app');
const { createOperationalStateStore } = require('../backend/system/operational-state');
const { createSessionManager } = require('../backend/auth/sessions');
const { createRequestGuard } = require('../backend/intelligence/rate-limit');
const {
  DEFAULT_MINIAPP_SESSION_TTL_MS,
  MIN_MINIAPP_SESSION_TTL_MS,
  MAX_MINIAPP_SESSION_TTL_MS,
  normalizeOperatorIds,
  createMiniAppSessionStore
} = require('../backend/telegram/miniapp-session');
const { OPERATOR_HEADER, OPERATOR_TOKEN, operatorConfig } = require('./helpers/operator');

/** Synthetic test-only credentials and identities. Never real values. */
const TEST_BOT_TOKEN = '1234567890:SYNTHETIC-MINIAPP-TOKEN-DO-NOT-USE';
const ALLOWED_USER_ID = 424242;
const OTHER_USER_ID = 999999;
const FIXED_TTL_MS = 900_000;

// ---------------------------------------------------------------------------
// Independent reference implementation of Telegram's initData signing
// ---------------------------------------------------------------------------

function referenceDataCheckString(pairs) {
  return pairs
    .filter(([key]) => key !== 'hash')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

function referenceHash(token, dataCheckString) {
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  return crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
}

function buildInitData({
  token = TEST_BOT_TOKEN,
  userId = ALLOWED_USER_ID,
  authDateSec = Math.floor(Date.now() / 1000),
  hashOverride = null
} = {}) {
  const decoded = [
    ['query_id', 'AAE-synthetic-query'],
    ['user', JSON.stringify({ id: userId, first_name: 'Synthetic', username: 'synthetic' })],
    ['auth_date', String(authDateSec)]
  ];
  const hash = hashOverride ?? referenceHash(token, referenceDataCheckString(decoded));
  return [...decoded, ['hash', hash]]
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

async function withDatabase(run) {
  const db = await initializeDatabase(':memory:');
  try {
    return await run(db);
  } finally {
    db.close();
  }
}

/**
 * Real app over a real in-memory database. Telegram configuration is always set explicitly (the
 * synthetic token and allowlist below), so a workspace .env can never influence these tests.
 */
function harness({ db, configOverrides = {}, miniAppSessionGuard = undefined, miniAppSessions = undefined } = {}) {
  const config = createConfig(operatorConfig({
    TRYN_SYSTEM_MODE: 'PAPER',
    TRYN_LOG_LEVEL: 'error',
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    TRYN_TELEGRAM_CHAT_IDS: String(ALLOWED_USER_ID),
    TRYN_MINIAPP_SESSION_TTL_MS: String(FIXED_TTL_MS),
    ...configOverrides
  }));
  const operationalState = createOperationalStateStore({ db });
  const sessionManager = createSessionManager({ db, operatorToken: config.control.token });
  const scans = { count: 0 };
  const marketIntelligence = {
    scan: async () => {
      scans.count += 1;
      return { status: 'ok', scannedAt: new Date().toISOString(), candidates: [], rejected: [], warnings: [] };
    },
    getLatestScan: () => null,
    providers: { helius: { enabled: false } },
    snapshots: { getRecentForToken: () => [] }
  };
  const app = createApp({
    ...config,
    db,
    operationalState,
    sessionManager,
    marketIntelligence,
    ...(miniAppSessionGuard ? { miniAppSessionGuard } : {}),
    ...(miniAppSessions ? { miniAppSessions } : {})
  });
  return { app, config, operationalState, sessionManager, scans };
}

/** A permissive guard so ordinary tests are not throttled by the default exchange guard. */
function permissiveGuard() {
  return createRequestGuard({ minIntervalMs: 0, maxConcurrent: 8 });
}

function exchange(app, body) {
  return request(app).post('/api/telegram/session').send(body);
}

// ---------------------------------------------------------------------------
// The exchange: happy path
// ---------------------------------------------------------------------------

test('valid signed initData for an allowlisted synthetic user issues a read-only session', async () => {
  await withDatabase(async (db) => {
    const { app } = harness({ db, miniAppSessionGuard: permissiveGuard() });
    const initData = buildInitData();
    const response = await exchange(app, { initData });

    assert.equal(response.status, 200);
    assert.equal(response.body.authenticated, true);
    assert.equal(response.body.readOnly, true);
    assert.equal(response.body.tokenType, 'bearer');
    assert.equal(response.body.liveTradingEnabled, false);
    assert.match(response.body.token, /^[0-9a-f]{64}$/);

    // Explicit expiry: an ISO timestamp exactly one configured TTL in the future.
    const expiresAt = Date.parse(response.body.expiresAt);
    assert.ok(Number.isFinite(expiresAt));
    assert.ok(Math.abs(expiresAt - (Date.now() + FIXED_TTL_MS)) < 5_000);

    // The response echoes no launch data and no identity beyond the session itself.
    const asText = JSON.stringify(response.body);
    assert.ok(!asText.includes(TEST_BOT_TOKEN));
    assert.ok(!asText.includes(initData));
    assert.ok(!('user' in response.body));
  });
});

// ---------------------------------------------------------------------------
// Fail-closed verification and configuration
// ---------------------------------------------------------------------------

test('an invalid signature and an expired auth_date get the identical generic refusal', async () => {
  await withDatabase(async (db) => {
    const { app } = harness({ db, miniAppSessionGuard: permissiveGuard() });

    const badSignature = await exchange(app, { initData: buildInitData({ token: '9876543210:SYNTHETIC-WRONG-TOKEN' }) });
    const stale = await exchange(app, {
      initData: buildInitData({ authDateSec: Math.floor(Date.now() / 1000) - 7_200 })
    });

    assert.equal(badSignature.status, 401);
    assert.equal(stale.status, 401);
    assert.equal(badSignature.body.error, 'miniapp_session_denied');
    // Byte-identical bodies: nothing distinguishes why verification failed.
    assert.deepEqual(stale.body, badSignature.body);
  });
});

test('missing or empty bot token configuration disables the exchange entirely', async () => {
  await withDatabase(async (db) => {
    for (const tokenValue of ['', '   ']) {
      const { app } = harness({
        db,
        configOverrides: { TELEGRAM_BOT_TOKEN: tokenValue },
        miniAppSessionGuard: permissiveGuard()
      });
      const response = await exchange(app, { initData: buildInitData() });
      assert.equal(response.status, 503);
      assert.equal(response.body.error, 'miniapp_disabled');
      assert.equal(response.body.liveTradingEnabled, false);
    }
  });
});

test('missing or malformed allowlist configuration disables the exchange entirely', async () => {
  await withDatabase(async (db) => {
    for (const allowlist of ['', 'abc', '424242,abc', '424242.5', '1e3', ',,']) {
      const { app } = harness({
        db,
        configOverrides: { TRYN_TELEGRAM_CHAT_IDS: allowlist },
        miniAppSessionGuard: permissiveGuard()
      });
      const response = await exchange(app, { initData: buildInitData() });
      assert.equal(response.status, 503, `allowlist ${JSON.stringify(allowlist)} must fail closed`);
      assert.equal(response.body.error, 'miniapp_disabled');
    }
  });
});

test('a non-allowlisted identity gets the same generic refusal as a forged signature', async () => {
  await withDatabase(async (db) => {
    const { app } = harness({ db, miniAppSessionGuard: permissiveGuard() });

    const forged = await exchange(app, { initData: buildInitData({ hashOverride: 'a'.repeat(64) }) });
    const stranger = await exchange(app, { initData: buildInitData({ userId: OTHER_USER_ID }) });

    assert.equal(stranger.status, 401);
    // Identical response: the endpoint never reveals whether a Telegram id is allowlisted.
    assert.deepEqual(stranger.body, forged.body);
  });
});

// ---------------------------------------------------------------------------
// Strict body schema and size
// ---------------------------------------------------------------------------

test('missing, malformed and oversized request bodies are rejected with 400', async () => {
  await withDatabase(async (db) => {
    const { app } = harness({ db, miniAppSessionGuard: permissiveGuard() });
    const valid = buildInitData();

    const cases = [
      { body: undefined },
      { body: null },
      { body: {} },
      { body: { initData: '' } },
      { body: { initData: 123 } },
      { body: { initData: null } },
      { body: { initData: valid, extra: 'x' } },
      { body: { other: 'x' } },
      { body: { initData: 'a='.padEnd(20_000, 'x') } }
    ];
    for (const { body } of cases) {
      const response = await exchange(app, body);
      assert.equal(response.status, 400, `body ${JSON.stringify(body)?.slice(0, 60)} must be rejected`);
      assert.equal(response.body.error, 'invalid_request');
    }

    // A schema-valid but unverifiable initData string is an authorization failure, not a 400.
    const garbage = await exchange(app, { initData: 'garbage' });
    assert.equal(garbage.status, 401);
    assert.equal(garbage.body.error, 'miniapp_session_denied');
  });
});

// ---------------------------------------------------------------------------
// Token quality and persistence
// ---------------------------------------------------------------------------

test('session tokens are random, unique and high-entropy', async () => {
  await withDatabase(async (db) => {
    const { app } = harness({ db, miniAppSessionGuard: permissiveGuard() });
    const tokens = [];
    for (let i = 0; i < 3; i += 1) {
      const response = await exchange(app, { initData: buildInitData() });
      assert.equal(response.status, 200);
      tokens.push(response.body.token);
    }
    for (const token of tokens) {
      assert.match(token, /^[0-9a-f]{64}$/);
    }
    assert.equal(new Set(tokens).size, tokens.length, 'every issued token must be unique');
  });
});

test('only the SHA-256 digest is persisted — the raw token never touches the database', async () => {
  await withDatabase(async (db) => {
    const { app } = harness({ db, miniAppSessionGuard: permissiveGuard() });
    const response = await exchange(app, { initData: buildInitData() });
    const rawToken = response.body.token;

    const rows = db.prepare('SELECT * FROM miniapp_sessions').all();
    assert.equal(rows.length, 1);
    const row = rows[0];

    // The stored hash is exactly the digest of the raw token…
    const digest = crypto.createHash('sha256').update(rawToken).digest('hex');
    assert.equal(row.token_hash, digest);
    assert.equal(row.telegram_user_id, ALLOWED_USER_ID);
    assert.ok(Number.isFinite(Date.parse(row.expires_at)));

    // …and no raw token, bot token or initData fragment appears in ANY stored value.
    for (const value of Object.values(row)) {
      const text = String(value);
      assert.ok(!text.includes(rawToken), 'the raw bearer token must never be persisted');
      assert.ok(!text.includes(TEST_BOT_TOKEN), 'the bot token must never be persisted');
    }
  });
});

// ---------------------------------------------------------------------------
// Session store: expiry, verification and bounded lifetime
// ---------------------------------------------------------------------------

test('expired sessions are rejected and pruned at the session-manager level', async () => {
  await withDatabase(async (db) => {
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    let clock = start;
    const store = createMiniAppSessionStore({ db, now: () => clock, ttlMs: 60_000 });

    const issued = store.issue({ userId: ALLOWED_USER_ID });
    assert.equal(issued.ok, true);
    assert.equal(issued.expiresAt, new Date(start + 60_000).toISOString());
    assert.equal(issued.readOnly, true);

    // Live before expiry.
    clock = start + 59_000;
    assert.equal(store.verify(issued.token).ok, true);

    // Rejected after expiry, with an explicit code and no credential material.
    clock = start + 61_000;
    const expired = store.verify(issued.token);
    assert.equal(expired.ok, false);
    assert.equal(expired.code, 'expired_session');
    assert.ok(!JSON.stringify(expired).includes(issued.token));

    // And the expired row is pruned from the table.
    assert.equal(store.pruneExpired(), 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM miniapp_sessions').get().n, 0);
  });
});

test('the store fails closed for absent, unknown and revoked tokens and bad user ids', async () => {
  await withDatabase(async (db) => {
    const store = createMiniAppSessionStore({ db, now: () => Date.parse('2026-01-01T00:00:00.000Z') });

    assert.equal(store.verify('').code, 'no_session');
    assert.equal(store.verify(null).code, 'no_session');
    assert.equal(store.verify('a'.repeat(64)).code, 'unknown_session');

    assert.deepEqual(store.issue({ userId: 0 }), { ok: false, reason: 'invalid_user' });
    assert.deepEqual(store.issue({ userId: -5 }), { ok: false, reason: 'invalid_user' });
    assert.deepEqual(store.issue({ userId: '424242' }), { ok: false, reason: 'invalid_user' });

    const issued = store.issue({ userId: ALLOWED_USER_ID });
    assert.equal(store.revoke(issued.token), true);
    assert.equal(store.verify(issued.token).code, 'revoked_session');
    assert.equal(store.revoke(issued.token), false);

    // getState() and issue() expose no digest and no raw token.
    assert.deepEqual(store.getState(), { ttlMs: DEFAULT_MINIAPP_SESSION_TTL_MS, readOnly: true, tokenStorage: 'sha256-digest-only' });
  });
});

test('the session lifetime is bounded and configurable', async () => {
  await withDatabase(async (db) => {
    assert.equal(DEFAULT_MINIAPP_SESSION_TTL_MS, 15 * 60 * 1000);
    assert.equal(MIN_MINIAPP_SESSION_TTL_MS, 60_000);
    assert.equal(MAX_MINIAPP_SESSION_TTL_MS, 8 * 60 * 60 * 1000);

    // Out-of-range values are clamped to the documented bounds, never trusted blindly.
    assert.equal(createMiniAppSessionStore({ db, ttlMs: 1_000 }).ttlMs, MIN_MINIAPP_SESSION_TTL_MS);
    assert.equal(createMiniAppSessionStore({ db, ttlMs: 999_999_999 }).ttlMs, MAX_MINIAPP_SESSION_TTL_MS);
    assert.equal(createMiniAppSessionStore({ db, ttlMs: 'nonsense' }).ttlMs, DEFAULT_MINIAPP_SESSION_TTL_MS);

    // And the endpoint honours the configured TTL end to end.
    const { app } = harness({ db, configOverrides: { TRYN_MINIAPP_SESSION_TTL_MS: '300000' }, miniAppSessionGuard: permissiveGuard() });
    const response = await exchange(app, { initData: buildInitData() });
    assert.equal(response.status, 200);
    assert.ok(Math.abs(Date.parse(response.body.expiresAt) - (Date.now() + 300_000)) < 5_000);
  });
});

test('the operator allowlist normalizer fails closed on any malformed entry', () => {
  assert.deepEqual(normalizeOperatorIds(['424242']), { ok: true, ids: [ALLOWED_USER_ID] });
  assert.deepEqual(normalizeOperatorIds(['424242', '424242']), { ok: true, ids: [ALLOWED_USER_ID] });
  assert.deepEqual(normalizeOperatorIds([424242]), { ok: true, ids: [ALLOWED_USER_ID] });
  assert.deepEqual(normalizeOperatorIds(['-100123']), { ok: true, ids: [-100123] });

  for (const values of [[], null, undefined, 'x', ['abc'], ['424242', 'abc'], ['1.5'], [''], [{}], ['99999999999999999999']]) {
    const normalized = normalizeOperatorIds(values);
    assert.equal(normalized.ok, false, `allowlist ${JSON.stringify(values)} must fail closed`);
    assert.deepEqual(normalized.ids, []);
  }
});

// ---------------------------------------------------------------------------
// Rate limiting, authority boundaries and non-regression
// ---------------------------------------------------------------------------

test('the exchange endpoint is rate limited by the request guard', async () => {
  await withDatabase(async (db) => {
    // Default guard: no injection, exactly as the app wires it in production.
    const { app } = harness({ db });

    const first = await exchange(app, { initData: buildInitData() });
    assert.equal(first.status, 200);

    const second = await exchange(app, { initData: buildInitData() });
    assert.equal(second.status, 429);
    assert.ok(second.body.error === 'rate_limited' || second.body.error === 'concurrency_limited');
    assert.equal(second.body.liveTradingEnabled, false);
    assert.ok(second.headers['retry-after'] !== undefined);
    assert.ok(!('token' in second.body));
  });
});

test('a Mini App session can never authorize an operator-protected route', async () => {
  await withDatabase(async (db) => {
    const { app, operationalState, scans } = harness({ db, miniAppSessionGuard: permissiveGuard() });
    const response = await exchange(app, { initData: buildInitData() });
    const miniAppToken = response.body.token;
    assert.ok(miniAppToken);

    const attempts = [
      request(app).post('/api/system/mode').set(OPERATOR_HEADER, miniAppToken).send({ mode: 'ON' }),
      request(app).post('/api/system/mode').set('authorization', `Bearer ${miniAppToken}`).send({ mode: 'ON' }),
      request(app).post('/api/system/mode').set('cookie', `tryn_session=${miniAppToken}`).send({ mode: 'ON' }),
      request(app).post('/api/scan').set(OPERATOR_HEADER, miniAppToken),
      request(app).post('/api/paper/monitor').set(OPERATOR_HEADER, miniAppToken),
      request(app).post('/api/control/kill-switch').set(OPERATOR_HEADER, miniAppToken).send({ engaged: true }),
      request(app).post('/api/system/mode').set('cookie', `tryn_session=${miniAppToken}`).set('x-tryn-csrf', miniAppToken).send({ mode: 'ON' })
    ];
    for (const attempt of attempts) {
      const result = await attempt;
      assert.equal(result.status, 401, `${result.request.method} ${result.request.path} must refuse a Mini App session`);
      assert.equal(result.body.error, 'unauthorized');
    }

    // Nothing happened behind the scenes: no state change, no scan, live still disabled.
    assert.equal(operationalState.get().mode, 'OFF');
    assert.equal(scans.count, 0);

    // The security-gate order is unchanged: authentication is refused BEFORE the operational
    // gate, so an unauthenticated caller never learns the operational state from a 409.
    const unordered = await request(app).post('/api/scan').set(OPERATOR_HEADER, 'wrong-token');
    assert.equal(unordered.status, 401);
  });
});

test('no bot token, raw initData or hash leaks in responses, errors or logs', async () => {
  await withDatabase(async (db) => {
    const { app } = harness({ db, miniAppSessionGuard: permissiveGuard() });
    const initData = buildInitData();
    const hash = initData.split('&hash=')[1];

    const consoleCalls = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const original = console[level];
      console[level] = (...args) => { consoleCalls.push([level, args]); };
      try {
        const outcomes = [
          await exchange(app, { initData }),
          await exchange(app, { initData: buildInitData({ hashOverride: 'a'.repeat(64) }) }),
          await exchange(app, { initData: 'garbage' }),
          await exchange(app, {}),
          await exchange(app, { initData: buildInitData({ userId: OTHER_USER_ID }) })
        ];
        for (const outcome of outcomes) {
          const text = JSON.stringify(outcome.body);
          assert.ok(!text.includes(TEST_BOT_TOKEN), 'the bot token must never appear in a response');
          assert.ok(!text.includes(initData), 'the raw initData must never be echoed');
          assert.ok(!text.includes(hash), 'the supplied hash must never appear in a response');
        }
      } finally {
        console[level] = original;
      }
    }
    assert.deepEqual(consoleCalls, []);
  });
});

test('existing operator session and CSRF behavior is unchanged', async () => {
  await withDatabase(async (db) => {
    const { app, operationalState } = harness({ db, miniAppSessionGuard: permissiveGuard() });

    // Operator login still works exactly as before.
    const login = await request(app).post('/api/auth/session').send({ token: OPERATOR_TOKEN });
    assert.equal(login.status, 200);
    assert.equal(login.body.authenticated, true);
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    const csrf = login.body.csrfToken;
    assert.ok(cookie.startsWith('tryn_session='));

    // Cookie-authenticated writes still require the CSRF header.
    const withoutCsrf = await request(app).post('/api/system/mode').set('cookie', cookie).send({ mode: 'ON' });
    assert.equal(withoutCsrf.status, 403);
    assert.equal(withoutCsrf.body.error, 'invalid_csrf');

    const withCsrf = await request(app)
      .post('/api/system/mode')
      .set('cookie', cookie)
      .set('x-tryn-csrf', csrf)
      .send({ mode: 'ON' });
    assert.equal(withCsrf.status, 200);
    assert.equal(operationalState.get().mode, 'ON');

    // And the operator token header route is unchanged.
    const withToken = await request(app)
      .post('/api/system/mode')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ mode: 'OFF' });
    assert.equal(withToken.status, 200);

    // A read-only Mini App session cannot even revoke an operator session.
    const miniApp = await exchange(app, { initData: buildInitData() });
    const denied = await request(app)
      .delete('/api/auth/session')
      .set('cookie', cookie)
      .set('x-tryn-csrf', miniApp.body.token);
    assert.equal(denied.body.revoked, false);
  });
});
