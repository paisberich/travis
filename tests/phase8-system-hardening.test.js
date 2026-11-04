/**
 * Phase 8 system hardening.
 *
 * Covers the controls added on top of the existing 945-test baseline:
 * - bounded request bodies and baseline security headers;
 * - a durable market-scan lifecycle (requested → running → completed/failed) that fails closed;
 * - provider connectivity measured from completed requests rather than configuration;
 * - an accounting reconciliation gate immediately before a new paper entry.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const request = require('supertest');

const { startServer } = require('../backend/index');
const { createOperationalStateStore } = require('../backend/system/operational-state');

const { initializeDatabase } = require('../backend/db');
const { createConfig } = require('../backend/config');
const { createApp } = require('../backend/app');
const { createMarketScanner } = require('../backend/market/scanner');
const { createScanLifecycleStore } = require('../backend/market/scan-lifecycle');
const { HttpJsonClient } = require('../backend/market/provider-client');
const {
  createIntelligencePipeline,
  createPriceSource,
  createRiskEngine,
  createRiskStateStore,
  extractFeatures
} = require('../backend/intelligence');
const { createPositionManager } = require('../backend/paper/positions');
const { makeCandidate, TOKEN_ADDRESS, OTHER_TOKEN_ADDRESS, PAIR_ADDRESS } = require('./helpers/market');
const { OPERATOR_HEADER, OPERATOR_TOKEN, operatorConfig } = require('./helpers/operator');

const FIXED_TIME = Date.parse('2026-05-01T12:00:00.000Z');

async function withDb(fn) {
  const db = await initializeDatabase(':memory:');
  try { await fn(db); } finally { db.close(); }
}

function candidate(overrides = {}) {
  const observedAt = new Date(FIXED_TIME).toISOString();
  return makeCandidate({ observedAt, ...overrides });
}

function buildApp({ db = null, marketIntelligence = null, intelligencePipeline = null, api = {} } = {}) {
  const config = createConfig(operatorConfig({
    NODE_ENV: 'test',
    TRYN_SYSTEM_MODE: 'PAPER',
    TRYN_LOG_LEVEL: 'error',
    ...api
  }));
  return createApp({
    ...config,
    db,
    marketIntelligence,
    intelligencePipeline,
    allowUnverifiedOperationalState: true,
    nodeEnv: 'test',
    logLevel: 'error'
  });
}

function scannerFixture(db, { discover, now = () => FIXED_TIME } = {}) {
  const lifecycle = createScanLifecycleStore({ db, now });
  const scanner = createMarketScanner({
    dexScreener: { discover },
    lifecycle,
    snapshotStore: { getPreviousForPair: () => null, saveMany: () => ({ inserted: 1 }) },
    now
  });
  return { lifecycle, scanner };
}

test('scan lifecycle records requested, running and completed with counts', async () => {
  await withDb(async (db) => {
    const { lifecycle, scanner } = scannerFixture(db, {
      discover: async () => ({ candidates: [candidate()], warnings: [] })
    });
    const result = await scanner.scan({ source: 'api', actor: 'operator_token' });
    assert.equal(result.status, 'ok');
    assert.equal(typeof result.scanRunId, 'number');

    const run = lifecycle.get(result.scanRunId);
    assert.equal(run.status, 'completed');
    assert.equal(run.source, 'api');
    assert.equal(run.requestedBy, 'operator_token');
    assert.equal(run.discoveredCount, 1);
    assert.equal(run.candidateCount, 1);
    assert.equal(run.rejectedCount, 0);
    assert.ok(run.requestedAt);
    assert.ok(run.startedAt);
    assert.ok(run.finishedAt);
    assert.equal(lifecycle.getRecent().length, 1);
  });
});

test('provider discovery failure is persisted as a failed run, never as a successful empty scan', async () => {
  await withDb(async (db) => {
    const { lifecycle, scanner } = scannerFixture(db, {
      discover: async () => { throw new Error('provider down'); }
    });
    const result = await scanner.scan();
    assert.equal(result.status, 'unavailable');
    assert.deepEqual(result.candidates, []);
    assert.equal(result.warnings[0].code, 'discovery_unavailable');

    const run = lifecycle.get(result.scanRunId);
    assert.equal(run.status, 'failed');
    assert.equal(run.errorCode, 'discovery_unavailable');
    assert.equal(run.candidateCount, 0);
    assert.equal(lifecycle.getLatestCompleted(), null);
  });
});

test('overlapping scans coalesce into one provider call and one lifecycle record', async () => {
  await withDb(async (db) => {
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { lifecycle, scanner } = scannerFixture(db, {
      discover: async () => {
        calls += 1;
        await gate;
        return { candidates: [candidate()], warnings: [] };
      }
    });
    const first = scanner.scan({ source: 'api', actor: 'first' });
    const second = scanner.scan({ source: 'autonomy', actor: 'second' });
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(calls, 1);
    assert.equal(a.scanRunId, b.scanRunId);
    assert.equal(lifecycle.getRecent().length, 1);
    assert.equal(lifecycle.getRecent()[0].requestedBy, 'first');
  });
});

test('an unrecordable scan lifecycle fails closed instead of returning an unaudited success', async () => {
  const scanner = createMarketScanner({
    dexScreener: { discover: async () => ({ candidates: [candidate()], warnings: [] }) },
    lifecycle: { begin() { throw new Error('audit store unavailable'); } }
  });
  assert.throws(() => scanner.scan(), /audit store unavailable/);
  assert.equal(scanner.getLatestScan(), null);
});

test('scan lifecycle store rejects invalid terminal statuses and supports cancellation', async () => {
  await withDb(async (db) => {
    const lifecycle = createScanLifecycleStore({ db, now: () => FIXED_TIME });
    const id = lifecycle.begin({ source: 'api', requestedBy: 'operator' });
    lifecycle.markStarted(id);
    assert.throws(() => lifecycle.finish(id, { status: 'running' }), /Unsupported terminal scan status/);
    lifecycle.cancel(id, { reason: 'operator_cancel' });
    assert.equal(lifecycle.get(id).status, 'cancelled');
    assert.equal(lifecycle.get(id).errorCode, 'operator_cancel');
  });
});

test('provider health is unverified until a request completes, then reachable or unreachable', async () => {
  let mode = 'fail';
  let calls = 0;
  const client = new HttpJsonClient({
    provider: 'fixture',
    retries: 0,
    minIntervalMs: 0,
    fetchImpl: async () => {
      calls += 1;
      if (mode === 'fail') throw new Error('network down');
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    now: () => FIXED_TIME
  });

  assert.equal(client.getHealth().status, 'unverified');
  await assert.rejects(client.requestJson({ url: 'https://example.invalid/a', cache: false }));
  const failed = client.getHealth();
  assert.equal(failed.status, 'unreachable');
  assert.equal(failed.lastErrorCode, 'network_error');
  assert.equal(failed.consecutiveFailures, 1);
  assert.equal(failed.lastSuccessAt, null);

  mode = 'ok';
  const response = await client.requestJson({ url: 'https://example.invalid/b', cache: false });
  assert.deepEqual(response.data, { ok: true });
  const healthy = client.getHealth();
  assert.equal(healthy.status, 'reachable');
  assert.equal(healthy.lastErrorCode, null);
  assert.equal(healthy.consecutiveFailures, 0);
  assert.ok(healthy.lastSuccessAt);
  assert.equal(calls, 2);
  assert.equal(JSON.stringify(healthy).includes('example.invalid'), false, 'health never exposes the URL');
});

test('HTTP surface sets baseline security headers and never advertises Express', async () => {
  const app = buildApp();
  const response = await request(app).get('/api/health');
  assert.equal(response.status, 200);
  assert.equal(response.headers['x-powered-by'], undefined);
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.equal(response.headers['x-permitted-cross-domain-policies'], 'none');
  assert.match(response.headers['content-security-policy'], /default-src 'none'/);
  assert.equal(response.headers['cache-control'], 'no-store');

  const secure = await request(app).get('/api/health').set('x-forwarded-proto', 'https');
  assert.match(secure.headers['strict-transport-security'], /max-age=/);
});

test('oversized and malformed JSON bodies are rejected with safe error codes', async () => {
  const app = buildApp();
  const oversized = await request(app)
    .post('/api/auth/session')
    .set('content-type', 'application/json')
    .send(JSON.stringify({ token: 'x'.repeat(150 * 1024) }));
  assert.equal(oversized.status, 413);
  assert.equal(oversized.body.error, 'payload_too_large');
  assert.equal(JSON.stringify(oversized.body).includes('x'.repeat(1_000)), false);

  const malformed = await request(app)
    .post('/api/auth/session')
    .set('content-type', 'application/json')
    .send('{"token":');
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error, 'invalid_json');
});

test('the authenticated scan route records its lifecycle and exposes bounded history', async () => {
  await withDb(async (db) => {
    const { lifecycle, scanner } = scannerFixture(db, {
      discover: async () => ({ candidates: [candidate()], warnings: [] })
    });
    const marketIntelligence = {
      scan: (...args) => scanner.scan(...args),
      getLatestScan: scanner.getLatestScan,
      getLatestScanVersion: scanner.getLatestScanVersion,
      getRecentScans: (limit) => lifecycle.getRecent(limit),
      getProviderHealth: () => ({
        status: 'configured',
        connectivity: 'unverified',
        providers: {
          dexscreener: { configured: true, connectivity: 'unverified' },
          helius: { configured: false, connectivity: 'disabled' }
        }
      }),
      providers: { dexScreener: {}, helius: { enabled: false } }
    };
    const app = buildApp({ db, marketIntelligence });

    const scan = await request(app).post('/api/scan').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({});
    assert.equal(scan.status, 200);
    assert.equal(scan.body.status, 'ok');
    assert.equal(typeof scan.body.scanRunId, 'number');

    const history = await request(app).get('/api/market/scans');
    assert.equal(history.status, 200);
    assert.equal(history.body.scans.length, 1);
    assert.equal(history.body.scans[0].status, 'completed');
    assert.equal(history.body.scans[0].requestedBy, 'operator_token');
    assert.equal(history.body.liveTradingEnabled, false);

    const status = await request(app).get('/api/market/status');
    assert.equal(status.body.scans.latest.id, history.body.scans[0].id);
    assert.equal(status.body.providerHealth.providers.helius.connectivity, 'disabled');

    const overview = await request(app).get('/api/status');
    assert.equal(overview.body.latestScan.status, 'completed');
    assert.equal(overview.body.marketProvider.connectivity, 'unverified');
  });
});

test('a provider outage returns 503 and leaves a failed audit record, not fabricated candidates', async () => {
  await withDb(async (db) => {
    const { lifecycle, scanner } = scannerFixture(db, {
      discover: async () => { throw new Error('provider down'); }
    });
    const app = buildApp({
      db,
      marketIntelligence: {
        scan: (...args) => scanner.scan(...args),
        getLatestScan: scanner.getLatestScan,
        getLatestScanVersion: scanner.getLatestScanVersion,
        getRecentScans: (limit) => lifecycle.getRecent(limit),
        providers: { dexScreener: {}, helius: { enabled: false } }
      }
    });
    const scan = await request(app).post('/api/scan').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({});
    assert.equal(scan.status, 503);
    assert.deepEqual(scan.body.candidates, []);
    const history = await request(app).get('/api/market/scans');
    assert.equal(history.body.scans[0].status, 'failed');
    assert.equal(history.body.scans[0].errorCode, 'discovery_unavailable');
  });
});

function buildPipeline(db, { candidateValue, decision }) {
  let clock = FIXED_TIME;
  const fixture = { current: candidateValue };
  const config = createConfig(operatorConfig({
    NODE_ENV: 'test',
    TRYN_SYSTEM_MODE: 'PAPER',
    TRYN_LOG_LEVEL: 'error'
  }));
  const pipeline = createIntelligencePipeline({
    config,
    db,
    allowUnverifiedOperationalState: true,
    now: () => clock,
    marketIntelligence: {
      getLatestScan: () => ({
        status: 'ok',
        scannedAt: new Date(clock).toISOString(),
        candidates: [fixture.current]
      })
    },
    provider: {
      name: 'fixture',
      model: 'fixture',
      enabled: true,
      decide: async () => decision
    }
  });
  return { pipeline, fixture };
}

test('a corrupted ledger blocks the next paper entry instead of adding exposure', async () => {
  await withDb(async (db) => {
    const observedAt = new Date(FIXED_TIME).toISOString();
    const decision = {
      decision: 'BUY',
      confidence: 0.8,
      rationale: 'Fixture decision.',
      timeframeMinutes: 15,
      proposedEntry: 1,
      proposedStop: 0.7,
      proposedTargets: [1.5, 2],
      proposedPositionSizeUsd: 25,
      timestamp: observedAt
    };
    const run = buildPipeline(db, { candidateValue: candidate({ priceUsd: 1, observedAt }), decision });
    run.pipeline.priceSource.recordObservation({
      tokenAddress: TOKEN_ADDRESS,
      priceUsd: 1,
      observedAt,
      source: 'fixture_trusted'
    });

    const first = await run.pipeline.evaluateLatestScan({ limit: 1, at: FIXED_TIME });
    assert.equal(first.evaluations[0].execution.executed, true, JSON.stringify(first.evaluations[0].execution));
    assert.equal(run.pipeline.getAccountingIntegrity().ok, true);

    db.prepare('UPDATE paper_account SET cash_usd = cash_usd + 100 WHERE id = 1').run();
    const broken = run.pipeline.getAccountingIntegrity();
    assert.equal(broken.ok, false);
    assert.ok(broken.blockingFindings >= 1);
    assert.ok(broken.findings.some((finding) => finding.entity === 'account'));

    const second = candidate({
      tokenAddress: OTHER_TOKEN_ADDRESS,
      symbol: 'SECOND',
      priceUsd: 1,
      observedAt
    });
    second.pair = { ...second.pair, address: PAIR_ADDRESS };
    run.fixture.current = second;
    run.pipeline.priceSource.recordObservation({
      tokenAddress: OTHER_TOKEN_ADDRESS,
      priceUsd: 1,
      observedAt,
      source: 'fixture_trusted'
    });

    const result = await run.pipeline.evaluateLatestScan({ limit: 1, at: FIXED_TIME });
    assert.equal(result.evaluations[0].execution.executed, false);
    assert.equal(result.evaluations[0].execution.reason, 'accounting_integrity_failed');
    assert.equal(run.pipeline.positions.getOpenPositions().length, 1);
    assert.ok(run.pipeline.journal.getRecent({ limit: 5 })
      .some((entry) => entry.summary.includes('paper accounting reconciliation')));
  });
});

test('a persisted ON is reset to an audited OFF during server startup', async () => {
  const db = await initializeDatabase(':memory:');
  const store = createOperationalStateStore({ db });
  store.set('ON', { actor: 'operator', source: 'session', reason: 'before_restart' });
  assert.equal(store.get().mode, 'ON');

  const server = new EventEmitter();
  server.listening = true;
  server.close = (done) => { server.listening = false; done(); };
  const scheduler = {
    enabled: false,
    isPersistenceAvailable: true,
    isRecoveryVerified: true,
    recentJobs: [],
    start: () => ({ started: false, reason: 'disabled' }),
    stop: () => Promise.resolve()
  };
  const telegram = {
    status: { status: 'disabled', polling: false, connectivity: 'unverified' },
    startPolling: () => ({ ok: false, reason: 'driver_off' }),
    stopPolling: () => Promise.resolve()
  };
  try {
    const app = await startServer({
      config: createConfig(operatorConfig({
        NODE_ENV: 'test',
        TRYN_SYSTEM_MODE: 'PAPER',
        TRYN_LOG_LEVEL: 'error'
      })),
      logger: { info() {}, warn() {}, error() {} },
      databaseInitializer: async () => db,
      serverFactory: (application, port, host, onListen) => { setImmediate(onListen); return server; },
      schedulerFactory: () => scheduler,
      telegramFactory: () => telegram,
      processTarget: new EventEmitter(),
      exit: () => {}
    });

    assert.equal(app.locals.operationalState.get().mode, 'OFF');
    assert.equal(app.locals.operationalState.status().operational, false);
    assert.equal(app.locals.operationalState.status().verified, true);
    const audit = app.locals.operationalState.getAuditLog({ limit: 5 });
    assert.equal(audit[0].mode, 'OFF');
    assert.equal(audit[0].previousMode, 'ON');
    assert.equal(audit[0].source, 'startup');
    assert.equal(audit[0].reason, 'restart_reset');

    const status = await request(app).get('/api/system/mode');
    assert.equal(status.body.mode, 'OFF');
    assert.equal(status.body.operational, false);
  } finally {
    db.close();
  }
});

test('reconciliation is exposed read-only and reports an empty account as consistent', async () => {
  await withDb(async (db) => {
    const run = buildPipeline(db, {
      candidateValue: candidate({ observedAt: new Date(FIXED_TIME).toISOString() }),
      decision: { decision: 'HOLD', confidence: 0.5, rationale: 'fixture', timestamp: new Date(FIXED_TIME).toISOString() }
    });
    const app = buildApp({ db, intelligencePipeline: run.pipeline });
    const response = await request(app).get('/api/paper/reconciliation');
    assert.equal(response.status, 200);
    assert.equal(response.body.readOnly, true);
    assert.equal(response.body.simulated, true);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.blockingFindings, 0);
    assert.equal(response.body.liveTradingEnabled, false);
  });
});
