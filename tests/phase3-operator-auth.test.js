/**
 * Phase 3 operator-control regression tests (audit findings R1 and R2).
 *
 * R1: every state-changing route must be authenticated.
 * R2: the operator surface must fail closed when no credential is configured, and the emergency
 *     stop must be operable (and auditable) once one is.
 *
 * These tests use a deterministic in-memory SQLite database and an injected market stub. They
 * make no network calls, contact no provider and never enable LIVE mode.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createConfig, validateSystemMode } = require('../backend/config');
const { initializeDatabase } = require('../backend/db');
const { createApp, OPERATOR_TOKEN_HEADER, OPERATOR_PROTECTED_ROUTES } = require('../backend/app');
const { createIntelligencePipeline } = require('../backend/intelligence');
const { createOperationalStateStore } = require('../backend/system/operational-state');
const { OPERATOR_TOKEN, operatorConfig } = require('./helpers/operator');

const TOKEN_ADDRESS = 'So11111111111111111111111111111111111111112';
const PAIR_ADDRESS = '11111111111111111111111111111111';

function makeCandidate({
  tokenAddress = TOKEN_ADDRESS,
  priceUsd = 1,
  liquidityUsd = 120_000,
  volume1hUsd = 90_000,
  buys = 60,
  sells = 40,
  priceChange1hPct = 6,
  observedAt = new Date().toISOString()
} = {}) {
  return {
    token: { address: tokenAddress, symbol: 'AUTH', name: 'Operator Auth Token' },
    pair: { address: PAIR_ADDRESS, chain: 'solana', dex: 'raydium', quoteToken: null, url: null },
    market: {
      priceUsd,
      priceNative: 0.01,
      priceChange: { m5: 1, h1: priceChange1hPct, h6: 10, h24: 20 },
      liquidityUsd,
      marketCapUsd: 900_000,
      fdvUsd: 950_000,
      volume: { m5: 5_000, h1: volume1hUsd, h6: 200_000, h24: 500_000 },
      transactions: {
        m5: { buys, sells, total: buys + sells },
        h1: { buys: 300, sells: 200, total: 500 },
        h6: { buys: 900, sells: 800, total: 1_700 },
        h24: { buys: 3_000, sells: 2_900, total: 5_900 }
      }
    },
    pool: { baseAmount: null, quoteAmount: null },
    timestamps: {
      pairCreatedAt: new Date(Date.parse(observedAt) - 600_000).toISOString(),
      providerFetchedAt: observedAt,
      observedAt,
      ageMinutes: 10
    },
    provider: { source: 'dexscreener', cacheState: 'fresh' },
    dataQuality: { status: 'good', completeness: 100, freshnessMs: 0, issues: [] },
    enrichment: null,
    anomalies: [],
    filter: { status: 'passed', passed: true, reasons: [] },
    ranking: { score: 70, label: 'market_intelligence_score', factors: {}, unavailableFactors: [], anomalyPenalty: 0 }
  };
}

async function withDatabase(run) {
  const db = await initializeDatabase(':memory:');
  try {
    return await run(db);
  } finally {
    db.close();
  }
}

/**
 * Builds a real Phase 3 pipeline plus an app around it.
 * `operatorToken: null` produces a deliberately credential-free app (the fail-closed case).
 */
function harness({ db, operatorToken = OPERATOR_TOKEN, candidates = [makeCandidate()], configOverrides = {}, guard = null } = {}) {
  const overrides = {
    TRYN_SYSTEM_MODE: 'PAPER',
    TRYN_LOG_LEVEL: 'error',
    TRYN_PAPER_PRICE_MAX_AGE_MS: '3600000',
    ...(operatorToken === null ? { TRYN_CONTROL_TOKEN: '' } : {}),
    ...configOverrides
  };
  const config = operatorToken === null ? createConfig(overrides) : createConfig(operatorConfig(overrides));
  const marketIntelligence = {
    scan: async () => ({ status: 'ok', scannedAt: new Date().toISOString(), candidates, rejected: [], warnings: [], snapshotsPersisted: 0 }),
    getLatestScan: () => ({ status: 'ok', scannedAt: new Date().toISOString(), candidates }),
    providers: { helius: { enabled: false } },
    snapshots: { getRecentForToken: () => [] }
  };
  const operationalState = createOperationalStateStore({ db });
  operationalState.set('ON', { actor: 'test', source: 'phase3-operator-auth' });
  const pipeline = createIntelligencePipeline({ config, db, marketIntelligence, operationalState });
  const app = createApp({
    ...config,
    db,
    marketIntelligence,
    intelligencePipeline: pipeline,
    operationalState,
    ...(guard ? { evaluateGuard: guard } : {})
  });
  return { app, pipeline, config, marketIntelligence };
}

/** State-changing routes, with a body that would otherwise be valid. */
const MUTATING_ROUTES = [
  ['/api/scan', {}],
  ['/api/intelligence/evaluate', { limit: 1 }],
  ['/api/paper/monitor', { limit: 1 }],
  ['/api/paper/positions/1/close', {}],
  ['/api/control/kill-switch', { engaged: true }],
  ['/api/system/mode', { mode: 'ON' }]
];

// ---------------------------------------------------------------------------
// R2: fail closed when no operator credential is configured
// ---------------------------------------------------------------------------

test('R1/R2: every state-changing route is disabled without a configured operator token', async () => {
  await withDatabase(async (db) => {
    const { app, pipeline } = harness({ db, operatorToken: null });

    for (const [path, body] of MUTATING_ROUTES) {
      const response = await request(app).post(path).send(body);
      assert.equal(response.status, 503, `${path} was reachable without a credential`);
      assert.equal(response.body.error, 'control_disabled', path);
      assert.equal(response.body.controlSurface, 'disabled', path);
      assert.equal(response.body.liveTradingEnabled, false, path);
    }

    // A refused request must not have changed any state, and must not be journaled as an action.
    assert.equal(pipeline.getStatus().killSwitch, false);
    assert.equal(pipeline.getStatus().openPositions, 0);
    assert.deepEqual(pipeline.journal.getRecent({ limit: 50 }), []);
  });
});

test('R1/R2: the fail-closed gate runs before routing decisions, not after them', async () => {
  await withDatabase(async (db) => {
    const { app } = harness({ db, operatorToken: null });

    // A missing position and a malformed id would otherwise answer 404 / 400; the disabled
    // control surface answers first, so an anonymous caller learns nothing about the state.
    const missing = await request(app).post('/api/paper/positions/4242/close').send({});
    assert.equal(missing.status, 503);
    assert.equal(missing.body.error, 'control_disabled');

    const malformed = await request(app).post('/api/paper/positions/not-a-number/close').send({});
    assert.equal(malformed.status, 503);
    assert.equal(malformed.body.error, 'control_disabled');
  });
});

// ---------------------------------------------------------------------------
// R1: an incorrect credential is refused and audited
// ---------------------------------------------------------------------------

test('R1: a missing, wrong or length-mismatched operator token is a 401 that changes nothing', async () => {
  await withDatabase(async (db) => {
    const { app, pipeline } = harness({ db });
    const wrongToken = 'x'.repeat(OPERATOR_TOKEN.length);

    for (const [path, body] of MUTATING_ROUTES) {
      const absent = await request(app).post(path).send(body);
      assert.equal(absent.status, 401, `${path} accepted an anonymous request`);
      assert.equal(absent.body.error, 'unauthorized', path);
      assert.equal(absent.body.liveTradingEnabled, false, path);

      const wrong = await request(app).post(path).set(OPERATOR_TOKEN_HEADER, wrongToken).send(body);
      assert.equal(wrong.status, 401, `${path} accepted a wrong token`);

      // A shorter value exercises the length guard in the constant-time comparison: it must be
      // refused, not throw a length error that becomes a 500.
      const short = await request(app).post(path).set(OPERATOR_TOKEN_HEADER, 'short').send(body);
      assert.equal(short.status, 401, `${path} mishandled a short token`);
    }

    assert.equal(pipeline.getStatus().killSwitch, false);
    assert.equal(pipeline.getStatus().openPositions, 0);

    // Refusals are auditable and never contain the presented credential. SEC-01 bounds the
    // persistence: each distinct (source, reason, route) is recorded once per window, while
    // repeated attempts are counted and reported in aggregate rather than written row by row.
    const rejected = pipeline.journal.getRecent({ limit: 50, stage: 'system' })
      .filter((entry) => entry.payload?.outcome === 'unauthorized');
    assert.equal(rejected.length, MUTATING_ROUTES.length * 2,
      'missing and invalid credentials are each audited once per route');
    assert.equal(app.locals.controlAudit.getState().suppressed, MUTATING_ROUTES.length,
      'the repeated invalid-credential attempts are counted, not silently dropped');
    const auditText = JSON.stringify(pipeline.journal.getRecent({ limit: 200 }));
    assert.ok(!auditText.includes(wrongToken), 'the presented token was written to the journal');
    assert.ok(!auditText.includes(OPERATOR_TOKEN), 'the configured token was written to the journal');
  });
});

test('R1: the credential check precedes body validation and the bounded request guard', async () => {
  await withDatabase(async (db) => {
    // A one-minute minimum interval makes an consumed window obvious.
    const { app, pipeline } = harness({ db, configOverrides: { TRYN_API_EVALUATE_MIN_INTERVAL_MS: '60000' } });

    // Validation must not run for an anonymous caller, so an out-of-range limit is a 401, not 400.
    const invalid = await request(app).post('/api/intelligence/evaluate').send({ limit: 0 });
    assert.equal(invalid.status, 401);
    assert.equal(invalid.body.error, 'unauthorized');

    // Three anonymous requests with a *valid* body must not occupy the rate window.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const anonymous = await request(app).post('/api/intelligence/evaluate').send({ limit: 1 });
      assert.equal(anonymous.status, 401);
    }

    const authorized = await request(app)
      .post('/api/intelligence/evaluate')
      .set(OPERATOR_TOKEN_HEADER, OPERATOR_TOKEN)
      .send({ limit: 1 });
    assert.equal(authorized.status, 200, 'an anonymous request consumed the bounded request window');
    assert.equal(authorized.body.evaluations[0].execution.executed, true);
    assert.equal(pipeline.getStatus().openPositions, 1);
  });
});

// ---------------------------------------------------------------------------
// R2: the emergency stop is operable and auditable with the credential
// ---------------------------------------------------------------------------

test('R2: the kill switch can be engaged and released only with the operator token', async () => {
  await withDatabase(async (db) => {
    const { app, pipeline, config } = harness({ db });

    const anonymousRelease = await request(app).post('/api/control/kill-switch').send({ engaged: false });
    assert.equal(anonymousRelease.status, 401);

    const engaged = await request(app)
      .post('/api/control/kill-switch')
      .set(OPERATOR_TOKEN_HEADER, OPERATOR_TOKEN)
      .send({ engaged: true, reason: 'operator_halt' });
    assert.equal(engaged.status, 200);
    assert.equal(engaged.body.killSwitch, true);
    assert.equal(engaged.body.reason, 'operator_halt');

    // While engaged, an authorized evaluation must not open a position.
    const blocked = await request(app)
      .post('/api/intelligence/evaluate')
      .set(OPERATOR_TOKEN_HEADER, OPERATOR_TOKEN)
      .send({ limit: 1 });
    assert.equal(blocked.status, 200);
    assert.equal(blocked.body.evaluations[0].execution.executed, false);
    assert.equal(blocked.body.evaluations[0].execution.reason, 'risk_rejected');
    assert.equal(pipeline.getStatus().openPositions, 0);

    // An anonymous caller cannot cancel the halt either.
    const anonymousReleaseAgain = await request(app).post('/api/control/kill-switch').send({ engaged: false });
    assert.equal(anonymousReleaseAgain.status, 401);
    assert.equal(pipeline.getStatus().killSwitch, true);

    const released = await request(app)
      .post('/api/control/kill-switch')
      .set(OPERATOR_TOKEN_HEADER, OPERATOR_TOKEN)
      .send({ engaged: false });
    assert.equal(released.status, 200);
    assert.equal(released.body.killSwitch, false);

    const systemEntries = pipeline.journal.getRecent({ limit: 20, stage: 'system' });
    assert.ok(systemEntries.some((entry) => /Kill switch engaged/.test(entry.summary)));
    assert.ok(systemEntries.some((entry) => /Kill switch released/.test(entry.summary)));
    assert.ok(!JSON.stringify(systemEntries).includes(config.control.token));
  });
});

test('R2: a persistent environment kill switch still blocks execution and stays one-way for callers', async () => {
  await withDatabase(async (db) => {
    const { app, pipeline } = harness({ db, configOverrides: { TRYN_RISK_KILL_SWITCH: 'true' } });

    assert.equal(pipeline.getStatus().killSwitch, true);

    const anonymous = await request(app).post('/api/control/kill-switch').send({ engaged: false });
    assert.equal(anonymous.status, 401);
    assert.equal(pipeline.getStatus().killSwitch, true);

    const refused = await request(app)
      .post('/api/paper/monitor')
      .set(OPERATOR_TOKEN_HEADER, OPERATOR_TOKEN)
      .send({ limit: 1 });
    assert.equal(refused.status, 200);
    assert.equal(refused.body.liveTradingEnabled, false);
  });
});

// ---------------------------------------------------------------------------
// R1/R2: the authorized path still works, and the surface is published without secrets
// ---------------------------------------------------------------------------

test('R1: an authorized request still performs the documented action', async () => {
  await withDatabase(async (db) => {
    const { app, pipeline } = harness({ db });

    const scan = await request(app).post('/api/scan').set(OPERATOR_TOKEN_HEADER, OPERATOR_TOKEN).send({});
    assert.equal(scan.status, 200);

    const evaluate = await request(app)
      .post('/api/intelligence/evaluate')
      .set(OPERATOR_TOKEN_HEADER, OPERATOR_TOKEN)
      .send({ limit: 1 });
    assert.equal(evaluate.status, 200);
    assert.equal(evaluate.body.liveTradingEnabled, false);
    const positionId = evaluate.body.evaluations[0].execution.position.id;
    assert.ok(positionId > 0);

    const monitor = await request(app)
      .post('/api/paper/monitor')
      .set(OPERATOR_TOKEN_HEADER, OPERATOR_TOKEN)
      .send({ limit: 5 });
    assert.equal(monitor.status, 200);
    assert.equal(monitor.body.liveTradingEnabled, false);

    pipeline.priceSource.recordObservation({
      tokenAddress: TOKEN_ADDRESS,
      priceUsd: 1.5,
      observedAt: new Date(Date.now() - 500).toISOString(),
      providerFetchedAt: new Date(Date.now() - 500).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'operator_auth_test',
      source: 'operator_auth_test'
    });
    const close = await request(app)
      .post(`/api/paper/positions/${positionId}/close`)
      .set(OPERATOR_TOKEN_HEADER, OPERATOR_TOKEN)
      .send({ reason: 'operator_authorized_close' });
    assert.equal(close.status, 200);
    assert.equal(close.body.closed, true);
    assert.equal(close.body.simulated, true);
    assert.equal(pipeline.getStatus().openPositions, 0);
  });
});

test('R1: the published control surface exposes the header name and never the credential', async () => {
  await withDatabase(async (db) => {
    const guarded = harness({ db });
    const status = await request(guarded.app).get('/api/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.liveTradingEnabled, false);
    assert.equal(status.body.controlSurface, 'operator_token_required');

    const intelligence = await request(guarded.app).get('/api/intelligence/status');
    assert.equal(intelligence.status, 200);
    assert.equal(intelligence.body.operatorControl.enabled, true);
    assert.equal(intelligence.body.operatorControl.header, 'x-tryn-control-token');
    assert.equal(intelligence.body.operatorControl.failClosed, true);
    assert.deepEqual(intelligence.body.operatorControl.protectedRoutes, OPERATOR_PROTECTED_ROUTES);
    assert.equal(OPERATOR_PROTECTED_ROUTES.length, 6);
    assert.ok(OPERATOR_PROTECTED_ROUTES.every((route) => route.startsWith('POST ')));

    for (const payload of [status.body, intelligence.body]) {
      assert.ok(!JSON.stringify(payload).includes(OPERATOR_TOKEN), 'a response disclosed the operator token');
    }

    const unguarded = harness({ db, operatorToken: null });
    const unguardedStatus = await request(unguarded.app).get('/api/status');
    assert.equal(unguardedStatus.body.controlSurface, 'disabled');
    const unguardedIntelligence = await request(unguarded.app).get('/api/intelligence/status');
    assert.equal(unguardedIntelligence.body.operatorControl.enabled, false);
  });
});

test('R1: read-only routes stay public so the frontend can read state without a credential', async () => {
  await withDatabase(async (db) => {
    const { app } = harness({ db });

    for (const path of [
      '/api/health',
      '/api/status',
      '/api/intelligence/status',
      '/api/intelligence/decisions',
      '/api/paper/positions',
      '/api/paper/journal',
      '/api/market/status'
    ]) {
      const response = await request(app).get(path);
      assert.equal(response.status, 200, `${path} must stay readable`);
      if (path === '/api/health') {
        assert.deepEqual(response.body.checks, { database: 'ok', operationalState: 'ok' });
      }
      assert.equal(response.body.liveTradingEnabled, false, path);
    }
  });
});

test('R1: LIVE mode remains rejected by configuration regardless of the operator credential', () => {
  assert.throws(() => validateSystemMode('LIVE'), /LIVE trading is disabled/);
  assert.throws(
    () => createConfig(operatorConfig({ TRYN_SYSTEM_MODE: 'LIVE', TRYN_LOG_LEVEL: 'error' })),
    /LIVE trading is disabled/
  );
  const config = createConfig(operatorConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' }));
  assert.equal(config.systemMode, 'PAPER');
  assert.equal(config.publicConfig.liveTradingEnabled, false);
});
