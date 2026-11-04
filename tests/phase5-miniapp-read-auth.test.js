/**
 * Phase 5, component 4 — server-side Mini App read authorization.
 *
 * The Mini App bearer session issued by `POST /api/telegram/session` must be enforced by the
 * server before any Mini App data is returned. These tests run the real app over a real in-memory
 * SQLite database and the real session store, and prove:
 *
 *   - a valid session reads every protected surface (all six Mini App surfaces);
 *   - missing, malformed, unknown, expired, revoked and modified tokens are all refused with one
 *     uniform, non-revealing 401, before any read handler runs;
 *   - expiry and revocation are re-checked on every request, not just at issue time;
 *   - a Mini App session authorizes no operator write, control, or trading route;
 *   - the public dashboard reads keep their exact contracts (the protected routes return the
 *     same bodies, because they are the same handlers);
 *   - no token, initData or credential appears in any error response or captured log line.
 *
 * Everything is synthetic: fabricated bot token, fabricated initData, a synthetic user id and
 * in-memory SQLite. No network call, no real credential, no environment secret is read or printed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');

const { createConfig } = require('../backend/config');
const { initializeDatabase } = require('../backend/db');
const { createApp } = require('../backend/app');
const { createOperationalStateStore } = require('../backend/system/operational-state');
const { createSessionManager } = require('../backend/auth/sessions');
const { createRequestGuard } = require('../backend/intelligence/rate-limit');
const { createMiniAppSessionStore } = require('../backend/telegram/miniapp-session');
const { OPERATOR_HEADER, OPERATOR_TOKEN, operatorConfig } = require('./helpers/operator');

const ROOT = path.join(__dirname, '..');

/** Synthetic test-only values. Never real credentials. */
const TEST_BOT_TOKEN = '1234567890:SYNTHETIC-MINIAPP-TOKEN-DO-NOT-USE';
const ALLOWED_USER_ID = 424242;
const OTHER_USER_ID = 999999;
const FIXED_TTL_MS = 900_000;
const FIXED_CLOCK = Date.parse('2026-06-01T12:00:00.000Z');
const MINT = 'So11111111111111111111111111111111111111112';

/** A marker inside fixture data: if a refusal body ever leaks handler data, this shows up. */
const MARKER = 'FIXTURE-MARKER-7f3b';

/** The one, uniform refusal. Every failure mode must be indistinguishable from this. */
const REFUSAL = {
  error: 'miniapp_unauthorized',
  message: 'A valid Mini App session is required.',
  liveTradingEnabled: false
};

// ---------------------------------------------------------------------------
// Backend harness — real app, real database, real session store, stubbed data sources
// ---------------------------------------------------------------------------

async function withBackend(run) {
  const db = await initializeDatabase(':memory:');
  try {
    const config = createConfig(operatorConfig({
      TRYN_SYSTEM_MODE: 'PAPER',
      TRYN_LOG_LEVEL: 'error',
      TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
      TRYN_TELEGRAM_CHAT_IDS: String(ALLOWED_USER_ID),
      TRYN_MINIAPP_SESSION_TTL_MS: String(FIXED_TTL_MS)
    }));

    const clock = { at: FIXED_CLOCK };
    const operationalState = createOperationalStateStore({ db });
    const sessionManager = createSessionManager({ db, operatorToken: config.control.token });
    const sessions = createMiniAppSessionStore({ db, now: () => clock.at, ttlMs: FIXED_TTL_MS });

    // Every stub method counts its calls: a refused request must leave the count untouched.
    const counters = { reads: 0, walletReads: 0, scans: 0 };
    const bump = (fn) => (...args) => { counters.reads += 1; return fn(...args); };

    const positionRow = {
      id: 1, tokenAddress: MINT, pairAddress: '11111111111111111111111111111111', symbol: 'TST',
      status: 'open', entryPrice: 1, currentPrice: 1.2, exitPrice: null, quantity: 10, sizeUsd: 25,
      entryFeeUsd: 0.25, stopPrice: 0.8, targetPrices: [1.5], unrealizedPnlUsd: 2,
      realizedPnlUsd: null, exitReason: null, openedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:05:00.000Z', closedAt: null, simulated: true
    };
    const decisionRow = {
      id: 1, tokenAddress: MINT, pairAddress: '11111111111111111111111111111111',
      provider: 'tryn-heuristic-v1', model: 'tryn-heuristic-v1', decision: 'BUY', confidence: 0.8,
      rationale: `Recorded rationale ${MARKER}`, createdAt: '2026-01-01T00:00:00.000Z',
      payload: { ok: true, decision: { timeframeMinutes: 15 }, fallback: false }
    };
    const riskRow = {
      id: 1, tokenAddress: MINT, intent: 'BUY', allowed: true, executable: true, failClosed: false,
      reasons: [], createdAt: '2026-01-01T00:00:00.000Z'
    };
    const journalRow = {
      id: 5, stage: 'position_opened', positionId: 1, tokenAddress: MINT,
      summary: `Paper position opened ${MARKER}`, payload: { position: { symbol: 'TST' } },
      createdAt: '2026-01-01T00:00:00.000Z'
    };

    const intelligencePipeline = {
      getStatus: bump(() => ({
        systemMode: 'PAPER', paperTradingOnly: true, liveTradingEnabled: false,
        killSwitch: false, killSwitchReason: null,
        provider: { name: 'heuristic', model: 'tryn-heuristic-v1' },
        limits: { maxPositionSizeUsd: 50, minConfidence: 0.6 },
        monitoring: { enabled: true, maxPositionsPerCycle: 10, takeProfitTargetIndex: 0 },
        priceSource: { maxAgeMs: 120000 },
        outcomeCheckpointsMinutes: [1, 5, 15, 30, 60]
      })),
      getRecentDecisions: bump(() => [decisionRow]),
      getRecentRiskDecisions: bump(() => [riskRow]),
      positions: {
        getOpenPositions: bump(() => [positionRow]),
        listPositions: bump(() => [positionRow]),
        getPosition: bump((id) => (id === 1 ? positionRow : null))
      },
      getOutcomes: bump(() => [
        { checkpointMinutes: 1, status: 'recorded', priceUsd: 1.1, recordedAt: '2026-01-01T00:01:00.000Z' },
        { checkpointMinutes: 5, status: 'recorded', priceUsd: 1.2, recordedAt: '2026-01-01T00:05:00.000Z' }
      ]),
      journal: { getRecent: bump(() => [journalRow]) }
    };

    const walletReader = {
      getWalletView: async () => {
        counters.walletReads += 1;
        return {
          available: true, reason: null,
          address: 'WALLETADDRESS123456789abcdefghijklmnop',
          network: 'solana', source: 'solana-rpc', retrievedAt: '2026-01-01T00:00:00.000Z',
          balance: { value: 0, symbol: 'SOL', verified: true },
          tokens: { supported: false, reason: 'not supported' }
        };
      }
    };

    const marketIntelligence = {
      scan: async () => {
        counters.scans += 1;
        return { status: 'ok', scannedAt: new Date().toISOString(), candidates: [], rejected: [], warnings: [] };
      },
      getLatestScan: () => null,
      providers: { dexScreener: {}, helius: { enabled: false } },
      snapshots: { getRecentForToken: () => [] }
    };

    const app = createApp({
      ...config,
      db,
      operationalState,
      sessionManager,
      marketIntelligence,
      intelligencePipeline,
      walletReader,
      miniAppSessions: sessions,
      // A permissive exchange guard, as in the session tests: these tests exercise authorization,
      // not the exchange rate limit (which is covered by tests/phase5-miniapp-session.test.js).
      miniAppSessionGuard: createRequestGuard({ minIntervalMs: 0, maxConcurrent: 8 })
    });

    return await run({ app, db, sessions, clock, counters, operationalState, sessionManager });
  } finally {
    db.close();
  }
}

/** Issues a real session for the allowlisted synthetic user through the real store. */
function issueSession(sessions, userId = ALLOWED_USER_ID) {
  const result = sessions.issue({ userId });
  assert.equal(result.ok, true, 'the synthetic session must issue');
  return result;
}

function bearer(token) {
  return { Authorization: `Bearer ${token}` };
}

/** Drops fields that legitimately differ between two otherwise identical reads. */
function stable(body) {
  const clone = { ...body };
  delete clone.timestamp;
  return clone;
}

// The six surfaces and the protected route each one reads from. Every entry is a real route.
const PROTECTED_ROUTES = [
  { surface: 'home', url: '/api/telegram/miniapp/system/mode', check: (b) => b.liveTradingEnabled === false && typeof b.mode === 'string' },
  { surface: 'home', url: '/api/telegram/miniapp/status', check: (b) => b.controlSurface === 'operator_token_required' },
  { surface: 'home', url: '/api/telegram/miniapp/intelligence/decisions?limit=3', check: (b) => b.decisions.length === 1 },
  { surface: 'signals', url: '/api/telegram/miniapp/intelligence/decisions?limit=10', check: (b) => b.decisions.length === 1 && b.riskDecisions.length === 1 },
  { surface: 'positions', url: '/api/telegram/miniapp/paper/positions?limit=10', check: (b) => b.openPositions.length === 1 && b.simulated === true },
  { surface: 'positions', url: '/api/telegram/miniapp/paper/positions/1/outcomes', check: (b) => b.outcomes.length === 2 && b.simulated === true },
  { surface: 'trades', url: '/api/telegram/miniapp/paper/journal?limit=50', check: (b) => b.entries.length === 1 && b.simulated === true },
  { surface: 'wallet', url: '/api/telegram/miniapp/wallet', check: (b) => b.wallet.available === true && b.simulated === true },
  { surface: 'settings', url: '/api/telegram/miniapp/intelligence/status', check: (b) => b.killSwitch === false && b.liveTradingEnabled === false },
  { surface: 'settings', url: '/api/telegram/miniapp/version', check: (b) => b.name === 'TRYN' && b.phase === 3 },
  { surface: 'settings', url: '/api/telegram/miniapp/market/status', check: (b) => b.status === 'configured'
    && b.providers.dexscreener === true && b.verification.dexscreener === 'unverified'
    && b.liveTradingEnabled === false }
];

// ---------------------------------------------------------------------------
// 1. A valid session reads every protected surface
// ---------------------------------------------------------------------------

test('a valid Mini App bearer session reads every protected surface for all six views', async () => {
  await withBackend(async ({ app, sessions, counters }) => {
    const { token } = issueSession(sessions);
    const seenSurfaces = new Set();

    for (const route of PROTECTED_ROUTES) {
      const res = await request(app).get(route.url).set(bearer(token));
      assert.equal(res.status, 200, `${route.url} must be readable with a valid session`);
      assert.equal(route.check(res.body), true, `${route.url} must carry its real payload`);
      assert.ok(JSON.stringify(res.body).includes(MARKER) || route.url !== '/api/telegram/miniapp/paper/journal?limit=50',
        'the journal surface returns the stored record');
      seenSurfaces.add(route.surface);
    }

    assert.deepEqual([...seenSurfaces].sort(), ['home', 'positions', 'settings', 'signals', 'trades', 'wallet']);
    assert.ok(counters.reads > 0, 'the read handlers actually ran');
  });
});

// ---------------------------------------------------------------------------
// 2–4. Missing, malformed and unknown tokens
// ---------------------------------------------------------------------------

test('a missing Authorization header is refused uniformly on every protected route', async () => {
  await withBackend(async ({ app, sessions, counters }) => {
    issueSession(sessions); // a live session exists — it must not help an unauthenticated caller
    for (const route of PROTECTED_ROUTES) {
      const res = await request(app).get(route.url);
      assert.equal(res.status, 401, `${route.url} must refuse a missing header`);
      assert.deepEqual(res.body, REFUSAL, `${route.url} must answer with the uniform refusal`);
    }
    assert.equal(counters.reads, 0, 'no read handler ran');
    assert.equal(counters.walletReads, 0, 'no wallet read ran');
  });
});

test('malformed Authorization headers are refused exactly like a missing one', async () => {
  await withBackend(async ({ app, sessions, counters }) => {
    const { token } = issueSession(sessions);
    const malformed = [
      '',
      'Bearer',
      'Bearer ',
      'Bearer two tokens here',
      `Basic ${Buffer.from('user:pass').toString('base64')}`,
      `Token ${token}`,
      `bearer ${token}`,
      `Bearer\t${token}`,
      `Bearer  ${token}`,
      `Bearer ${token} trailing`
    ];
    for (const header of malformed) {
      const res = await request(app).get('/api/telegram/miniapp/status').set('Authorization', header);
      assert.equal(res.status, 401, `"${header}" must be refused`);
      assert.deepEqual(res.body, REFUSAL, `"${header}" must answer with the uniform refusal`);
    }
    assert.equal(counters.reads, 0, 'no read handler ran for a malformed header');
  });
});

test('an unknown bearer token is refused without revealing that it is unknown', async () => {
  await withBackend(async ({ app, counters }) => {
    for (const token of ['f'.repeat(64), '0'.repeat(64), 'not-a-real-token', 'x']) {
      const res = await request(app).get('/api/telegram/miniapp/status').set(bearer(token));
      assert.equal(res.status, 401);
      // Byte-identical to the missing-header refusal: nothing distinguishes the failure modes.
      assert.deepEqual(res.body, REFUSAL);
    }
    assert.equal(counters.reads, 0);
  });
});

// ---------------------------------------------------------------------------
// 5–7. Expiry, revocation and substitution
// ---------------------------------------------------------------------------

test('expiry is enforced on every request, not only when the session is issued', async () => {
  await withBackend(async ({ app, sessions, clock }) => {
    const first = issueSession(sessions);
    const second = issueSession(sessions);
    assert.equal(first.expiresAt, new Date(FIXED_CLOCK + FIXED_TTL_MS).toISOString());

    // The same session is fine while it is live…
    const live = await request(app).get('/api/telegram/miniapp/status').set(bearer(first.token));
    assert.equal(live.status, 200);

    // …and refused on the very next request once its lifetime has elapsed. The store detects
    // and revokes the expired row on first sight, so the HTTP path and the store path are
    // probed with two separate sessions.
    clock.at = FIXED_CLOCK + FIXED_TTL_MS + 1_000;
    const expired = await request(app).get('/api/telegram/miniapp/status').set(bearer(first.token));
    assert.equal(expired.status, 401);
    assert.deepEqual(expired.body, REFUSAL);

    const storeCheck = sessions.verify(second.token);
    assert.equal(storeCheck.ok, false);
    assert.equal(storeCheck.code, 'expired_session');
    assert.equal((await request(app).get('/api/telegram/miniapp/status').set(bearer(second.token))).status, 401);
  });
});

test('a revoked session is refused immediately', async () => {
  await withBackend(async ({ app, sessions }) => {
    const { token } = issueSession(sessions);
    const before = await request(app).get('/api/telegram/miniapp/wallet').set(bearer(token));
    assert.equal(before.status, 200);

    assert.equal(sessions.revoke(token), true, 'the live session revokes');

    const after = await request(app).get('/api/telegram/miniapp/wallet').set(bearer(token));
    assert.equal(after.status, 401);
    assert.deepEqual(after.body, REFUSAL);
    assert.equal(sessions.verify(token).code, 'revoked_session');
  });
});

test('a modified, uppercased or concatenated token cannot stand in for a valid one', async () => {
  await withBackend(async ({ app, sessions }) => {
    const first = issueSession(sessions);
    const second = issueSession(sessions, OTHER_USER_ID);

    // Both genuine tokens work, each for itself.
    assert.equal((await request(app).get('/api/telegram/miniapp/version').set(bearer(first.token))).status, 200);
    assert.equal((await request(app).get('/api/telegram/miniapp/version').set(bearer(second.token))).status, 200);

    const substituted = [
      (first.token[0] === 'a' ? 'b' : 'a') + first.token.slice(1), // one flipped hex character
      first.token.slice(1),                                        // truncated
      first.token.toUpperCase(),                                   // different bytes
      first.token + second.token,                                  // two tokens concatenated
      second.token + first.token,
      first.token + '0'
    ];
    for (const token of substituted) {
      const res = await request(app).get('/api/telegram/miniapp/version').set(bearer(token));
      assert.equal(res.status, 401, `substituted token ${token.slice(0, 12)}… must be refused`);
      assert.deepEqual(res.body, REFUSAL);
    }

    // Revoking one session must never affect the other.
    assert.equal(sessions.revoke(first.token), true);
    assert.equal((await request(app).get('/api/telegram/miniapp/version').set(bearer(first.token))).status, 401);
    assert.equal((await request(app).get('/api/telegram/miniapp/version').set(bearer(second.token))).status, 200);
  });
});

// ---------------------------------------------------------------------------
// 8. Authentication happens before the handlers return data
// ---------------------------------------------------------------------------

test('authentication runs before any protected handler returns data', async () => {
  await withBackend(async ({ app, sessions, counters }) => {
    const { token } = issueSession(sessions);
    const tampered = (token[0] === 'a' ? 'b' : 'a') + token.slice(1);

    for (const route of PROTECTED_ROUTES) {
      for (const header of [undefined, bearer(tampered)]) {
        const req = request(app).get(route.url);
        if (header) req.set(header);
        const res = await req;
        assert.equal(res.status, 401, `${route.url} must reject ${header ? 'a tampered session' : 'a missing session'}`);
        // The body is exactly the refusal: no partial payload, no fixture data, no route detail.
        assert.deepEqual(res.body, REFUSAL);
        assert.ok(!JSON.stringify(res.body).includes(MARKER), `${route.url} leaked handler data`);
      }
    }

    assert.equal(counters.reads, 0, 'not one read handler ran');
    assert.equal(counters.walletReads, 0, 'the wallet handler never ran');
    assert.equal(counters.scans, 0, 'no scan is ever started by a read');

    // The handler does run once the same request carries the valid session.
    const ok = await request(app).get('/api/telegram/miniapp/paper/journal?limit=50').set(bearer(token));
    assert.equal(ok.status, 200);
    assert.ok(counters.reads > 0);
  });
});

// ---------------------------------------------------------------------------
// 9. A Mini App session is never operator authority
// ---------------------------------------------------------------------------

test('a Mini App session cannot authorize any operator write, control or trading route', async () => {
  await withBackend(async ({ app, sessions, operationalState }) => {
    const { token } = issueSession(sessions);

    const writeRoutes = [
      ['post', '/api/system/mode', { mode: 'ON' }],
      ['post', '/api/scan', null],
      ['post', '/api/intelligence/evaluate', { limit: 1 }],
      ['post', '/api/paper/monitor', { limit: 1 }],
      ['post', '/api/paper/positions/1/close', {}],
      ['post', '/api/control/kill-switch', { engaged: true }]
    ];
    for (const [method, url, body] of writeRoutes) {
      const asBearer = request(app)[method](url).set(bearer(token));
      const res = body ? await asBearer.send(body) : await asBearer;
      assert.equal(res.status, 401, `${url} must refuse a Mini App bearer token`);
      assert.ok(!JSON.stringify(res.body).includes(token), 'the refusal never echoes the token');
    }

    // The bearer value is also not an operator credential in the operator header.
    const asControl = await request(app)
      .post('/api/system/mode')
      .set(OPERATOR_HEADER, token)
      .send({ mode: 'ON' });
    assert.equal(asControl.status, 401);

    // Nor is it the operator credential for the operator session exchange.
    const asLogin = await request(app).post('/api/auth/session').send({ token });
    assert.equal(asLogin.status, 401);
    assert.equal(asLogin.body.authenticated, false);

    // Nothing changed: the operational state is untouched by all of the above.
    assert.equal(operationalState.get().mode, 'OFF');
  });
});

// ---------------------------------------------------------------------------
// 10. The public dashboard reads keep their exact behavior
// ---------------------------------------------------------------------------

test('the public dashboard read routes keep their behavior and contracts', async () => {
  await withBackend(async ({ app, sessions }) => {
    const { token } = issueSession(sessions);

    // For every shared read, the anonymous public route and the protected Mini App route return
    // the identical contract: same handlers, mounted twice.
    const pairs = [
      ['/api/system/mode', '/api/telegram/miniapp/system/mode'],
      ['/api/status', '/api/telegram/miniapp/status'],
      ['/api/intelligence/status', '/api/telegram/miniapp/intelligence/status'],
      ['/api/intelligence/decisions?limit=3', '/api/telegram/miniapp/intelligence/decisions?limit=3'],
      ['/api/paper/positions?limit=10', '/api/telegram/miniapp/paper/positions?limit=10'],
      ['/api/paper/positions/1/outcomes', '/api/telegram/miniapp/paper/positions/1/outcomes'],
      ['/api/paper/journal?limit=50', '/api/telegram/miniapp/paper/journal?limit=50'],
      ['/api/wallet', '/api/telegram/miniapp/wallet'],
      ['/api/version', '/api/telegram/miniapp/version'],
      ['/api/market/status', '/api/telegram/miniapp/market/status']
    ];
    for (const [publicPath, protectedPath] of pairs) {
      const anon = await request(app).get(publicPath);
      assert.equal(anon.status, 200, `${publicPath} must stay readable for the dashboard`);
      const authed = await request(app).get(protectedPath).set(bearer(token));
      assert.equal(authed.status, 200);
      assert.deepEqual(stable(anon.body), stable(authed.body), `${publicPath} and ${protectedPath} must answer identically`);
    }

    // The placeholder surface is untouched and still non-trading.
    const placeholder = await request(app).get('/api/trades');
    assert.equal(placeholder.status, 200);
    assert.equal(placeholder.body.status, 'placeholder');
    assert.equal(placeholder.body.liveTradingEnabled, false);
  });
});

// ---------------------------------------------------------------------------
// 12–15. The Mini App frontend: protected routes only, no placeholder, no mock data
// ---------------------------------------------------------------------------

test('the Mini App frontend reads only the protected surface and never the placeholder', () => {
  const source = fs.readFileSync(path.join(ROOT, 'backend', 'frontend', 'miniapp.js'), 'utf8');

  assert.ok(source.includes("const MINI = '/api/telegram/miniapp'"), 'the protected prefix is defined');

  // No legacy public read path and no placeholder may appear as a request path in the app.
  for (const forbidden of [
    "'/api/system/mode'", "'/api/status'", "'/api/intelligence/decisions",
    "'/api/paper/", "'/api/wallet'", "'/api/intelligence/status'", "'/api/version'",
    "'/api/market/status'", "'/api/trades'", "'/api/signals'", "'/api/positions'", "'/api/settings'"
  ]) {
    assert.ok(!source.includes(forbidden), `${forbidden} must not be used by the Mini App`);
  }

  // The session exchange stays the one unauthenticated call, and no write route exists.
  assert.ok(source.includes("session: '/api/telegram/session'"));
  assert.ok(!/initDataUnsafe\s*[.[]/.test(source), 'initDataUnsafe is never accessed');
  for (const forbidden of ['POST /api/system/mode', '/api/scan', '/api/intelligence/evaluate',
    '/api/paper/monitor', '/api/control/kill-switch', '/api/paper/positions/']) {
    assert.ok(!source.includes(forbidden), `${forbidden} must not appear in the Mini App`);
  }
  assert.ok(!/\b(localStorage|sessionStorage)\s*[.[]/.test(source), 'no browser storage API is used');
});

// ---------------------------------------------------------------------------
// 14. No credential material in error responses or logs
// ---------------------------------------------------------------------------

test('no token, initData or credential appears in error responses or captured logs', async () => {
  await withBackend(async ({ app, sessions }) => {
    const captured = [];
    const levels = ['log', 'info', 'warn', 'error', 'debug'];
    const original = {};
    for (const level of levels) {
      original[level] = console[level];
      console[level] = (...args) => {
        captured.push(args.map((a) => {
          try { return typeof a === 'string' ? a : JSON.stringify(a); } catch { return String(a); }
        }).join(' '));
      };
    }

    const results = [];
    const { token } = issueSession(sessions);
    try {
      const initData = 'query_id=AAE-synthetic&user=%7B%22id%22%3A424242%7D&auth_date=1767225600&hash=deadbeef';

      results.push(await request(app).post('/api/telegram/session').send({ initData }));
      results.push(await request(app).post('/api/telegram/session').send({ initData: 'bad-init-data' }));
      results.push(await request(app).get('/api/telegram/miniapp/status'));
      results.push(await request(app).get('/api/telegram/miniapp/status').set(bearer('f'.repeat(64))));
      results.push(await request(app).get('/api/telegram/miniapp/status').set(bearer(token)));
      results.push(await request(app).get('/api/telegram/miniapp/wallet').set(bearer('a'.repeat(64))));
    } finally {
      for (const level of levels) console[level] = original[level];
    }

    const logText = captured.join('\n');
    assert.ok(!logText.includes(token), 'the issued bearer token never reaches a log line');
    assert.ok(!logText.includes('query_id=AAE-synthetic'), 'initData never reaches a log line');
    assert.ok(!logText.includes(TEST_BOT_TOKEN), 'the bot token never reaches a log line');

    for (const res of results) {
      const body = JSON.stringify(res.body ?? {});
      assert.ok(!body.includes('query_id=AAE-synthetic'), 'initData is never echoed in a response');
      assert.ok(!body.includes(TEST_BOT_TOKEN), 'the bot token is never echoed in a response');
      if (res.status >= 400) {
        assert.ok(!body.includes('f'.repeat(64)), 'an error response never echoes the presented token');
        assert.ok(!body.includes('a'.repeat(64)), 'an error response never echoes the presented token');
      }
    }

    // The only response that may carry the raw token is the one-time exchange success.
    const exchange = results[0];
    assert.equal(exchange.status, 401, 'the synthetic initData has an invalid signature and is refused');
    assert.equal(exchange.body.error, 'miniapp_session_denied');
    assert.equal(exchange.body.authenticated, undefined, 'the refusal carries no session record');
  });
});

// ---------------------------------------------------------------------------
// The session exchange itself requires no pre-existing Mini App token
// ---------------------------------------------------------------------------

test('the session exchange reaches its own validation without any Mini App token', async () => {
  await withBackend(async ({ app }) => {
    // No Authorization header at all: the exchange must answer its own strict body validation,
    // not the Mini App bearer refusal. It issues nothing without verified initData.
    const res = await request(app).post('/api/telegram/session').send({});
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_request');

    const empty = await request(app).post('/api/telegram/session');
    assert.equal(empty.status, 400);
    assert.equal(empty.body.error, 'invalid_request');
  });
});
