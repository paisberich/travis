const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

const { OPERATOR_HEADER, OPERATOR_TOKEN, operatorConfig } = require('./helpers/operator');
const { createVerifiedRiskStore } = require('./helpers/risk');
const { createConfig } = require('../backend/config');
const { initializeDatabase, runMigrations, MIGRATIONS, CURRENT_SCHEMA_VERSION } = require('../backend/db');
const { createApp } = require('../backend/app');
const {
  createIntelligencePipeline,
  createPositionManager,
  createPriceSource,
  createRiskEngine,
  DEFAULT_RISK_LIMITS,
  createPaperAccount,
  extractFeatures,
  evaluatePositionActions,
  EMPTY_PORTFOLIO
} = require('../backend/intelligence');
const { createRiskStateStore } = require('../backend/risk/state-store');

const TOKEN_ADDRESS = 'So11111111111111111111111111111111111111112';
const OTHER_TOKEN_ADDRESS = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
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
    token: { address: tokenAddress, symbol: 'TEST', name: 'Test Token' },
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

/**
 * A real risk engine for manager-level tests: opening a position is only reachable through the
 * risk gate (L-14), so these tests supply one instead of weakening that requirement.
 */
function riskGateFor(db, limits = {}) {
  return createRiskEngine({
    systemMode: 'PAPER',
    limits: { ...DEFAULT_RISK_LIMITS, ...limits },
    store: createRiskStateStore({ db })
  });
}

function openTestPosition(manager, { candidate = makeCandidate(), decision = decisionFixture(), writeAudit = null } = {}) {
  const at = Date.now();
  const observedAt = new Date(at).toISOString();
  const eligibleCandidate = { ...candidate, timestamps: { ...candidate.timestamps, providerFetchedAt: observedAt, observedAt } };
  return manager.openPosition({
    decision,
    candidate: eligibleCandidate,
    vector: extractFeatures(eligibleCandidate, { now: at }),
    entryObservation: { ...observationFor(eligibleCandidate.token.address, eligibleCandidate.market.priceUsd, at), liquidityUsd: eligibleCandidate.market.liquidityUsd },
    at,
    ...(writeAudit ? { writeAudit } : {})
  });
}

function decisionFixture(overrides = {}) {
  return {
    decision: 'BUY',
    confidence: 0.8,
    rationale: 'Deterministic remediation-test decision.',
    supportingSignals: [],
    timeframeMinutes: 15,
    invalidationConditions: ['stale_market_data'],
    proposedEntry: 1,
    proposedStop: 0.75,
    proposedTargets: [1.5, 2],
    proposedPositionSizeUsd: 25,
    timestamp: new Date().toISOString(),
    provider: 'test',
    model: 'test-model',
    ...overrides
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

function clockedPipeline({ db, candidates, configOverrides = {}, extra = {} }) {
  let clock = Date.now();
  const now = () => clock;
  const scanState = { candidates };
  // State-changing routes require the operator token, so the shared builder supplies one and
  // every HTTP call against it sends the header. Tests that need the fail-closed path build
  // their own token-less config instead.
  const config = createConfig(operatorConfig({
    TRYN_SYSTEM_MODE: 'PAPER',
    TRYN_LOG_LEVEL: 'error',
    TRYN_PAPER_PRICE_MAX_AGE_MS: '3600000',
    ...configOverrides
  }));
  const pipeline = createIntelligencePipeline({
    config,
    db,
    allowUnverifiedOperationalState: true,
    marketIntelligence: { getLatestScan: () => ({ status: 'ok', scannedAt: new Date(clock).toISOString(), candidates: scanState.candidates }) },
    now,
    ...extra
  });
  return {
    pipeline,
    config,
    now,
    advance: (ms) => { clock += ms; },
    setCandidates: (candidates) => { scanState.candidates = candidates; },
    at: () => clock
  };
}

function observationFor(tokenAddress, priceUsd, at) {
  const observedAt = new Date(at).toISOString();
  return {
    tokenAddress, priceUsd, observedAt, providerFetchedAt: observedAt,
    qualityStatus: 'good', cacheState: 'fresh', provenance: 'remediation_test', source: 'remediation_test'
  };
}

// ---------------------------------------------------------------------------
// H-1 trusted exit prices
// ---------------------------------------------------------------------------

test('H-1: the close route ignores a client-supplied exit price', async () => {
  await withDatabase(async (db) => {
    const { pipeline, config, now, setCandidates } = clockedPipeline({ db, candidates: [makeCandidate()] });
    const app = createApp({ ...config, db, intelligencePipeline: pipeline, allowUnverifiedOperationalState: true });

    const evaluate = await request(app).post('/api/intelligence/evaluate').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ limit: 1 });
    const positionId = evaluate.body.evaluations[0].execution.position.id;

    setCandidates([]);
    pipeline.priceSource.recordObservation({
      tokenAddress: TOKEN_ADDRESS,
      priceUsd: 2,
      observedAt: new Date(now()).toISOString(),
      providerFetchedAt: new Date(now()).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'trusted_feed',
      source: 'trusted_feed'
    });

    const attack = await request(app)
      .post(`/api/paper/positions/${positionId}/close`)
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ priceUsd: 1_000_000, reason: 'attack' });

    assert.equal(attack.status, 200);
    // The trusted observation carries no pool depth, so the documented unknown-depth fallback
    // (150 bps) is charged on top of the base spread (150 bps): 2 * (1 - 0.03).
    assert.equal(attack.body.fill.depth, 'unknown_fallback');
    assert.equal(attack.body.position.exitPrice, 1.94);
    assert.ok(attack.body.realizedPnlUsd < 25, `realized P&L was influenced by the client price: ${attack.body.realizedPnlUsd}`);

    const stored = pipeline.positions.getPosition(positionId);
    assert.equal(stored.exitPrice, 1.94);
  });
});

test('H-1: closing without a usable trusted observation fails closed with machine-readable codes', async () => {
  await withDatabase(async (db) => {
    const { pipeline, now, advance } = clockedPipeline({ db, candidates: [makeCandidate()] });
    const bought = await pipeline.evaluateLatestScan({ limit: 1 });
    const positionId = bought.evaluations[0].execution.position.id;

    // No source knows this token, so no price can be resolved for it.
    const noSource = pipeline.priceSource.getTrustedPrice({ tokenAddress: OTHER_TOKEN_ADDRESS, at: now() });
    assert.equal(noSource.ok, false);
    assert.equal(noSource.code, 'price_unavailable');

    // A price source with no observation store entries and no market service cannot price anything.
    const isolatedSource = createPriceSource({ db, now, maxAgeMs: 1_000 });
    assert.equal(isolatedSource.getTrustedPrice({ tokenAddress: TOKEN_ADDRESS, at: now() }).code, 'price_unavailable');

    const viaScan = pipeline.priceSource.getTrustedPrice({ tokenAddress: TOKEN_ADDRESS, at: now() });
    assert.equal(viaScan.ok, true, 'the scan candidate is a legitimate trusted source');
    assert.equal(viaScan.source, 'scan:dexscreener');

    const closed = pipeline.closeAtTrustedPrice(positionId, { reason: 'manual' });
    assert.equal(closed.closed, true, 'the scan candidate closes the position at a trusted price');

    // Stale observation only.
    advance(10 * 60_000);
    const stalePipeline = clockedPipeline({ db, candidates: [], configOverrides: { TRYN_PAPER_PRICE_MAX_AGE_MS: '1000' } });
    const staleObservation = {
      tokenAddress: TOKEN_ADDRESS,
      priceUsd: 1.2,
      observedAt: new Date(stalePipeline.at() - 60_000).toISOString(),
      providerFetchedAt: new Date(stalePipeline.at() - 60_000).toISOString(),
      qualityStatus: 'good', cacheState: 'fresh', provenance: 'stale_feed', source: 'stale_feed'
    };
    const rejectedStale = stalePipeline.pipeline.priceSource.recordObservation(staleObservation);
    assert.deepEqual(rejectedStale, { recorded: false, code: 'stale_observation' });
    const invalidObservations = [
      [{ ...observationFor(TOKEN_ADDRESS, 1.2, stalePipeline.at() - 60_000), providerFetchedAt: new Date(stalePipeline.at() - 60_000).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'x', source: 'x' }, 'stale_provider_observation'],
      [{ ...observationFor(TOKEN_ADDRESS, 1.2, stalePipeline.at()), qualityStatus: 'degraded', cacheState: 'fresh', provenance: 'x', source: 'x' }, 'degraded_observation'],
      [{ ...observationFor(TOKEN_ADDRESS, 1.2, stalePipeline.at()), providerFetchedAt: new Date(stalePipeline.at() + 1).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'x', source: 'x' }, 'future_provider_timestamp'],
      [{ ...observationFor(TOKEN_ADDRESS, 1.2, stalePipeline.at()), providerFetchedAt: new Date(stalePipeline.at() - 60_000).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'x', source: 'x' }, 'stale_provider_observation'],
      [{ ...observationFor(TOKEN_ADDRESS, 1.2, stalePipeline.at()), providerFetchedAt: new Date(stalePipeline.at()).toISOString(), qualityStatus: 'good', cacheState: 'stale', provenance: 'x', source: 'x' }, 'degraded_observation'],
      [{ tokenAddress: TOKEN_ADDRESS, priceUsd: 1.2, observedAt: new Date(stalePipeline.at()).toISOString(), providerFetchedAt: new Date(stalePipeline.at()).toISOString(), qualityStatus: 'good', cacheState: 'fresh', source: 'x' }, 'unverified_provenance'],
      [{ ...observationFor(OTHER_TOKEN_ADDRESS, 1.2, stalePipeline.at()), providerFetchedAt: new Date(stalePipeline.at()).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'x', source: 'x' }, 'token_mismatch']
    ];
    for (const [observation, code] of invalidObservations) {
      const invalid = stalePipeline.pipeline.priceSource.validateObservation({
        observation, tokenAddress: TOKEN_ADDRESS, at: stalePipeline.at()
      });
      assert.equal(invalid.ok, false, code);
      assert.equal(invalid.code, code);
    }
    const stalePrice = stalePipeline.pipeline.priceSource.getTrustedPrice({ tokenAddress: TOKEN_ADDRESS, at: stalePipeline.at() });
    assert.equal(stalePrice.ok, false);
    assert.equal(stalePrice.code, 'price_unavailable');

    // Malformed observation values are rejected, never coerced.
    const malformedPrice = stalePipeline.pipeline.priceSource.getTrustedPrice({ tokenAddress: TOKEN_ADDRESS, at: stalePipeline.at() });
    assert.equal(malformedPrice.ok, false);
    const malformed = stalePipeline.pipeline.priceSource.validateObservation({
      observation: { tokenAddress: TOKEN_ADDRESS, priceUsd: 'not-a-number', observedAt: new Date().toISOString(), providerFetchedAt: new Date().toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'x', source: 'x' },
      tokenAddress: TOKEN_ADDRESS,
      at: stalePipeline.at()
    });
    assert.equal(malformed.code, 'invalid_price');
    const badTimestamp = stalePipeline.pipeline.priceSource.validateObservation({
      observation: { tokenAddress: TOKEN_ADDRESS, priceUsd: 1, observedAt: 'yesterday-ish', providerFetchedAt: 'yesterday-ish', qualityStatus: 'good', cacheState: 'fresh', provenance: 'x', source: 'x' },
      tokenAddress: TOKEN_ADDRESS,
      at: stalePipeline.at()
    });
    assert.equal(badTimestamp.code, 'invalid_timestamp');
    const missingObservation = stalePipeline.pipeline.priceSource.validateObservation({ observation: null, tokenAddress: TOKEN_ADDRESS, at: stalePipeline.at() });
    assert.equal(missingObservation.code, 'missing_observation');
  });
});

test('H-1: token identity is enforced for every observation', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db });
    const at = Date.now();
    priceSource.recordObservation({ tokenAddress: OTHER_TOKEN_ADDRESS, priceUsd: 1.5, observedAt: new Date(at).toISOString(), providerFetchedAt: new Date(at).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'other', source: 'other' });

    const mismatch = priceSource.validateObservation({
      observation: observationFor(OTHER_TOKEN_ADDRESS, 1.5, at),
      tokenAddress: TOKEN_ADDRESS,
      at
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'token_mismatch');

    const wrongToken = priceSource.getTrustedPrice({ tokenAddress: TOKEN_ADDRESS, at });
    assert.equal(wrongToken.ok, false);
    assert.notEqual(wrongToken.code, 'ok');

    const invalidToken = priceSource.recordObservation({ tokenAddress: 'not-a-solana-address', priceUsd: 1, source: 'x' });
    assert.equal(invalidToken.recorded, false);
    assert.equal(invalidToken.code, 'invalid_token_address');
  });
});

test('H-1: a future-dated observation beyond the skew allowance is rejected', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db });
    const at = Date.now();
    const future = priceSource.validateObservation({
      observation: observationFor(TOKEN_ADDRESS, 1.5, at + 10 * 60_000),
      tokenAddress: TOKEN_ADDRESS,
      at
    });
    assert.equal(future.ok, false);
    assert.equal(future.code, 'future_provider_timestamp');
  });
});

// ---------------------------------------------------------------------------
// H-2 mark-to-market, stop/target and outcomes
// ---------------------------------------------------------------------------

test('H-2: the monitoring cycle marks positions and records due outcome checkpoints', async () => {
  await withDatabase(async (db) => {
    const { pipeline, now, advance } = clockedPipeline({ db, candidates: [makeCandidate()] });
    const bought = await pipeline.evaluateLatestScan({ limit: 1, at: now() });
    const positionId = bought.evaluations[0].execution.position.id;
    assert.equal(bought.evaluations[0].execution.executed, true);

    advance(2 * 60_000);
    pipeline.priceSource.recordObservation({ tokenAddress: TOKEN_ADDRESS, priceUsd: 0.9, observedAt: new Date(now()).toISOString(), providerFetchedAt: new Date(now()).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'feed', source: 'feed' });

    const cycle = await pipeline.monitorOpenPositions({ at: now() });
    assert.equal(cycle.status, 'ok');
    assert.equal(cycle.liveTradingEnabled, false);
    assert.equal(cycle.cycle.length, 1);

    const entry = cycle.cycle[0];
    assert.equal(entry.status, 'marked');
    assert.equal(entry.priceUsd, 0.9);
    assert.equal(entry.action, 'hold');
    assert.equal(entry.closed, undefined);

    const marked = pipeline.positions.getPosition(positionId);
    assert.equal(marked.currentPrice, 0.9);
    assert.ok(marked.unrealizedPnlUsd < 0, 'a lower trusted price must reduce unrealized P&L');

    const oneMinute = entry.outcomes.find((outcome) => outcome.checkpointMinutes === 1);
    assert.equal(oneMinute.status, 'recorded');
    assert.equal(oneMinute.priceUsd, 0.9);
    assert.equal(entry.outcomes.find((outcome) => outcome.checkpointMinutes === 5).status, 'not_due');
  });
});

test('H-2: stop-loss and take-profit close at trusted prices', async () => {
  await withDatabase(async (db) => {
    const stopRun = clockedPipeline({ db, candidates: [makeCandidate()] });
    const stopBuy = await stopRun.pipeline.evaluateLatestScan({ limit: 1, at: stopRun.now() });
    const stopPositionId = stopBuy.evaluations[0].execution.position.id;
    stopRun.advance(60_000);
    stopRun.pipeline.priceSource.recordObservation({ tokenAddress: TOKEN_ADDRESS, priceUsd: 0.7, observedAt: new Date(stopRun.now()).toISOString(), providerFetchedAt: new Date(stopRun.now()).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'feed', source: 'feed' });

    const stopCycle = await stopRun.pipeline.monitorOpenPositions({ at: stopRun.now() });
    assert.equal(stopCycle.cycle[0].action, 'stop_loss');
    assert.equal(stopCycle.cycle[0].closed, true);
    const stopped = stopRun.pipeline.positions.getPosition(stopPositionId);
    assert.equal(stopped.status, 'closed');
    assert.equal(stopped.exitReason, 'stop_loss');
    // Unknown pool depth on the exit leg charges the documented fallback: 0.7 * (1 - 0.03).
    assert.equal(stopped.exitPrice, 0.679);
    assert.ok(stopped.realizedPnlUsd < 0);
    assert.ok(stopRun.pipeline.positions.dailyRealizedLossUsd() > 0);
    assert.equal(stopRun.pipeline.positions.getFills(stopPositionId).length, 2);
    assert.equal(stopRun.pipeline.risk.getState().lastLossAt !== null, true);
  });
});

test('H-2: take-profit closes at the first configured target', async () => {
  await withDatabase(async (db) => {
    const run = clockedPipeline({ db, candidates: [makeCandidate()] });
    const bought = await run.pipeline.evaluateLatestScan({ limit: 1, at: run.now() });
    const positionId = bought.evaluations[0].execution.position.id;
    run.advance(60_000);
    run.pipeline.priceSource.recordObservation({ tokenAddress: TOKEN_ADDRESS, priceUsd: 1.6, observedAt: new Date(run.now()).toISOString(), providerFetchedAt: new Date(run.now()).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'feed', source: 'feed' });

    const cycle = await run.pipeline.monitorOpenPositions({ at: run.now() });
    assert.equal(cycle.cycle[0].action, 'take_profit');
    assert.equal(cycle.cycle[0].closed, true);
    const closed = run.pipeline.positions.getPosition(positionId);
    assert.equal(closed.exitReason, 'take_profit');
    assert.ok(closed.realizedPnlUsd > 0);
  });
});

test('H-2: a missing or stale observation is reported and never invented', async () => {
  await withDatabase(async (db) => {
    const run = clockedPipeline({ db, candidates: [makeCandidate()] });
    const bought = await run.pipeline.evaluateLatestScan({ limit: 1, at: run.now() });
    const positionId = bought.evaluations[0].execution.position.id;
    run.setCandidates([]);

    run.advance(30 * 60_000);
    const cycle = await run.pipeline.monitorOpenPositions({ at: run.now() });
    assert.equal(cycle.cycle[0].status, 'price_unavailable');
    assert.equal(cycle.cycle[0].marked, false);
    assert.equal(cycle.cycle[0].action, undefined);

    const position = run.pipeline.positions.getPosition(positionId);
    assert.equal(position.status, 'open');
    assert.equal(position.currentPrice, position.entryPrice);
    assert.ok(cycle.cycle[0].outcomes.every((outcome) => outcome.status !== 'recorded'));
    assert.equal(cycle.cycle[0].outcomes.every((outcome) => outcome.priceUsd === null), true);
  });
});

test('H-2: a later valid observation recovers a data_unavailable checkpoint and stays idempotent', async () => {
  await withDatabase(async (db) => {
    const run = clockedPipeline({ db, candidates: [makeCandidate()] });
    const bought = await run.pipeline.evaluateLatestScan({ limit: 1, at: run.now() });
    const positionId = bought.evaluations[0].execution.position.id;
    run.setCandidates([]);

    run.advance(2 * 60_000);
    await run.pipeline.monitorOpenPositions({ at: run.now() });
    const first = run.pipeline.getOutcomes(positionId).find((outcome) => outcome.checkpointMinutes === 1);
    assert.equal(first.status, 'data_unavailable');
    assert.equal(first.priceUsd, null);

    // The 1-minute checkpoint window is [t+1m, t+31m]; a late observation inside it must recover the row.
    run.pipeline.priceSource.recordObservation({
      tokenAddress: TOKEN_ADDRESS,
      priceUsd: 1.4,
      observedAt: new Date(run.at() - 30_000).toISOString(),
      providerFetchedAt: new Date(run.at() - 30_000).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'late_feed',
      source: 'late_feed'
    });
    await run.pipeline.monitorOpenPositions({ at: run.now() });
    const recovered = run.pipeline.getOutcomes(positionId).find((outcome) => outcome.checkpointMinutes === 1);
    assert.equal(recovered.status, 'recorded');
    assert.equal(recovered.priceUsd, 1.4);
    // Entry is the slippage-inclusive fill price 1.0152, so the return is (1.4 - 1.0152) / 1.0152.
    assert.ok(Math.abs(recovered.returnPct - 37.9038) < 0.001, `unexpected return ${recovered.returnPct}`);

    const rowsBefore = run.pipeline.getOutcomes(positionId).length;
    await run.pipeline.monitorOpenPositions({ at: run.now() });
    const rowsAfter = run.pipeline.getOutcomes(positionId);
    assert.equal(rowsAfter.length, rowsBefore, 'checkpoints must stay idempotent');
    assert.equal(rowsAfter.filter((outcome) => outcome.checkpointMinutes === 1).length, 1);
  });
});

test('H-2: the monitoring cycle is bounded and can be disabled', async () => {
  await withDatabase(async (db) => {
    const run = clockedPipeline({ db, candidates: [makeCandidate()] });
    await run.pipeline.evaluateLatestScan({ limit: 1, at: run.now() });
    run.pipeline.priceSource.recordObservation({ tokenAddress: TOKEN_ADDRESS, priceUsd: 1.1, observedAt: new Date(run.now()).toISOString(), providerFetchedAt: new Date(run.now()).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'feed', source: 'feed' });

    const bounded = await run.pipeline.monitorOpenPositions({ limit: 0, at: run.now() });
    assert.equal(bounded.cycle.length, 1, 'a limit below one is clamped to one position per cycle');

    const disabled = clockedPipeline({ db, candidates: [], configOverrides: { TRYN_PAPER_MONITOR_ENABLED: 'false' } });
    const result = await disabled.pipeline.monitorOpenPositions({ at: disabled.now() });
    assert.equal(result.status, 'disabled');
    assert.deepEqual(result.cycle, []);
    assert.equal(disabled.pipeline.getStatus().monitoring.enabled, false);
  });
});

test('H-2: evaluatePositionActions is pure and reports hold/stop/target exactly', () => {
  const position = { status: 'open', stopPrice: 0.75, targetPrices: [1.5, 2] };
  assert.equal(evaluatePositionActions({ position, priceUsd: 1 }).action, 'hold');
  assert.equal(evaluatePositionActions({ position, priceUsd: 0.75 }).action, 'stop_loss');
  assert.equal(evaluatePositionActions({ position, priceUsd: 1.5 }).action, 'take_profit');
  assert.equal(evaluatePositionActions({ position, priceUsd: 1.5, targetIndex: 1 }).action, 'hold');
  assert.equal(evaluatePositionActions({ position, priceUsd: 0 }).action, 'none');
  assert.equal(evaluatePositionActions({ position: { status: 'closed' }, priceUsd: 1 }).action, 'none');
  assert.equal(evaluatePositionActions({}).action, 'none');
});

// ---------------------------------------------------------------------------
// H-3 duplicate-signal semantics
// ---------------------------------------------------------------------------

test('H-3: a WAIT does not block a later valid BUY inside the former duplicate window', async () => {
  await withDatabase(async (db) => {
    const run = clockedPipeline({
      db,
      candidates: [makeCandidate({ priceChange1hPct: 0.2, buys: 50, sells: 50 })],
      configOverrides: { TRYN_RISK_DUPLICATE_WINDOW_MS: '60000' }
    });

    const waited = await run.pipeline.evaluateLatestScan({ limit: 1, at: run.now() });
    assert.equal(waited.evaluations[0].decision.decision, 'WAIT');
    assert.equal(waited.evaluations[0].execution.executed, false);

    // Same token, same clock, now a valid setup: the earlier WAIT must not consume the window.
    run.setCandidates([makeCandidate({ observedAt: new Date(run.now()).toISOString() })]);
    const bought = await run.pipeline.evaluateLatestScan({ limit: 1, at: run.now() });
    assert.equal(bought.evaluations[0].decision.decision, 'BUY');
    assert.equal(bought.evaluations[0].risk.allowed, true);
    assert.equal(bought.evaluations[0].execution.executed, true);
    assert.equal(run.pipeline.getStatus().openPositions, 1);
  });
});

test('H-3: repeated actionable entries and re-entry after a close are still blocked, then released', async () => {
  await withDatabase(async (db) => {
    const run = clockedPipeline({
      db,
      candidates: [makeCandidate()],
      configOverrides: { TRYN_RISK_DUPLICATE_WINDOW_MS: '60000' }
    });

    const first = await run.pipeline.evaluateLatestScan({ limit: 1, at: run.now() });
    assert.equal(first.evaluations[0].execution.executed, true);
    const positionId = first.evaluations[0].execution.position.id;

    // A second actionable attempt while the position is open is still refused.
    const second = await run.pipeline.evaluateLatestScan({ limit: 1, at: run.now() });
    assert.equal(second.evaluations[0].risk.allowed, false);
    assert.ok(second.evaluations[0].risk.reasons.some((reason) => reason.code === 'duplicate_signal'));

    run.pipeline.priceSource.recordObservation({ tokenAddress: TOKEN_ADDRESS, priceUsd: 1.4, observedAt: new Date(run.now()).toISOString(), providerFetchedAt: new Date(run.now()).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'feed', source: 'feed' });
    const closed = run.pipeline.closeAtTrustedPrice(positionId, { reason: 'test_close' });
    assert.equal(closed.closed, true);
    assert.ok(closed.realizedPnlUsd > 0, 'a profitable close must not start a loss cooldown');

    // Re-entry is still blocked inside the window started by the actionable entry.
    const reentry = await run.pipeline.evaluateLatestScan({ limit: 1, at: run.now() });
    assert.equal(reentry.evaluations[0].risk.allowed, false);
    assert.ok(reentry.evaluations[0].risk.reasons.some((reason) => reason.code === 'duplicate_signal'));

    // After the window expires a new actionable signal is permitted.
    run.advance(61_000);
    run.setCandidates([makeCandidate({ observedAt: new Date(run.now()).toISOString() })]);
    const later = await run.pipeline.evaluateLatestScan({ limit: 1, at: run.now() });
    assert.equal(later.evaluations[0].risk.allowed, true, JSON.stringify(later.evaluations[0].risk.reasons));
    assert.equal(later.evaluations[0].execution.executed, true);
  });
});

// ---------------------------------------------------------------------------
// H-4 atomicity and concurrency
// ---------------------------------------------------------------------------

test('H-4: a failed audit write rolls back the position, its fill and the account debit', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db });
    const manager = createPositionManager({ db, priceSource, riskGate: riskGateFor(db) });
    const vector = extractFeatures(makeCandidate());

    assert.throws(
      () => openTestPosition(manager, { writeAudit: () => { throw new Error('audit write failed'); } }),
      /audit write failed/
    );
    assert.equal(manager.getOpenPositions().length, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_fills').get().n, 0);
    assert.equal(manager.account.availableCashUsd(), 1000);
    assert.equal(manager.exposureUsd(), 0);

    const opened = openTestPosition(manager);
    assert.equal(opened.opened, true);
    const cashAfterOpen = manager.account.availableCashUsd();

    assert.throws(
      () => manager.closePosition(opened.position.id, {
        observation: observationFor(TOKEN_ADDRESS, 1.5, Date.now()),
        writeAudit: () => { throw new Error('close audit failed'); }
      }),
      /close audit failed/
    );
    assert.equal(manager.getPosition(opened.position.id).status, 'open');
    assert.equal(manager.getFills(opened.position.id).length, 1);
    assert.equal(manager.account.availableCashUsd(), cashAfterOpen);
    assert.equal(manager.getPosition(opened.position.id).realizedPnlUsd, null);
  });
});

test('H-4: duplicate and competing closes cannot create two sell fills', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db });
    const managerA = createPositionManager({ db, priceSource, riskGate: riskGateFor(db) });
    const managerB = createPositionManager({ db, priceSource, riskGate: riskGateFor(db) });
    const opened = openTestPosition(managerA);
    const observation = observationFor(TOKEN_ADDRESS, 1.5, Date.now());

    const first = managerA.closePosition(opened.position.id, { observation, reason: 'first' });
    const competing = managerB.closePosition(opened.position.id, { observation, reason: 'second' });
    const repeated = managerA.closePosition(opened.position.id, { observation, reason: 'third' });

    assert.equal(first.closed, true);
    assert.equal(competing.closed, false);
    assert.equal(competing.reason, 'position_not_open');
    assert.equal(repeated.closed, false);
    assert.equal(repeated.reason, 'position_not_open');

    const fills = managerA.getFills(opened.position.id);
    assert.equal(fills.filter((fill) => fill.side === 'sell').length, 1);
    assert.equal(managerA.getPosition(opened.position.id).exitReason, 'first');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_fills WHERE side = ?').get('sell').n, 1);
  });
});

test('H-4: a rejected fill leaves no partial state', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db });
    // The manager rejects the fill on its own ceiling; the gate is configured loosely enough that
    // the rejection under test comes from the fill, not from an earlier risk decision.
    const manager = createPositionManager({
      db,
      priceSource,
      maxSlippageBps: 10,
      candidateFilters: { ...require('../backend/market/filters').DEFAULT_FILTERS, minLiquidityUsd: 0 },
      riskGate: riskGateFor(db, { maxSlippageBps: 5_000, minLiquidityUsd: 0, maxTradeLossUsd: 1_000 })
    });
    const vector = extractFeatures(makeCandidate({ liquidityUsd: 20 }));

    const opened = openTestPosition(manager, { decision: decisionFixture({ proposedPositionSizeUsd: 25 }), candidate: makeCandidate({ liquidityUsd: 20 }) });
    assert.equal(opened.opened, false);
    assert.equal(opened.reason, 'slippage_exceeds_limit');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_positions').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_fills').get().n, 0);
    assert.equal(manager.account.availableCashUsd(), 1000);
  });
});

// ---------------------------------------------------------------------------
// M-5 simulated balance
// ---------------------------------------------------------------------------

test('M-5: simulated balance is persisted, debited, credited and never overspent', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db });
    const manager = createPositionManager({ db, priceSource, initialBalanceUsd: 25, riskGate: riskGateFor(db) });
    const vector = extractFeatures(makeCandidate());

    const initial = manager.account.getBalance();
    assert.equal(initial.cashUsd, 25);
    assert.equal(initial.initialBalanceUsd, 25);
    assert.equal(initial.simulated, true);
    assert.ok(manager.account.getEntries().some((entry) => entry.entryType === 'initial_balance'));

    const tooBig = openTestPosition(manager, { decision: decisionFixture({ proposedPositionSizeUsd: 25 }) });
    assert.equal(tooBig.opened, false);
    assert.equal(tooBig.reason, 'insufficient_paper_balance');
    assert.equal(tooBig.detail.availableUsd, 25);
    assert.equal(manager.getOpenPositions().length, 0);

    const affordable = openTestPosition(manager, {
      decision: decisionFixture({ proposedPositionSizeUsd: 20 }),
      candidate: makeCandidate()
    });
    assert.equal(affordable.opened, true);
    assert.ok(Math.abs(manager.account.availableCashUsd() - (25 - affordable.fill.totalDebitUsd)) < 1e-9);

    const closed = manager.closePosition(affordable.position.id, {
      observation: observationFor(TOKEN_ADDRESS, 1.5, Date.now()),
      reason: 'profit'
    });
    assert.equal(closed.closed, true);
    const settled = manager.account.getBalance();
    assert.equal(settled.realizedPnlUsd, closed.realizedPnlUsd);
    assert.ok(settled.cashUsd > 30 - affordable.fill.totalDebitUsd);
    assert.ok(settled.totalFeesUsd >= affordable.fill.feeUsd);
    assert.equal(manager.equityUsd(), settled.cashUsd);
  });
});

test('M-5: the risk gate blocks an entry the simulated balance cannot fund', () => {
  const engine = createRiskEngine({
    systemMode: 'PAPER',
    store: createVerifiedRiskStore(),
    portfolio: { ...EMPTY_PORTFOLIO, availableCashUsd: () => 10 }
  });
  const assessment = engine.assess({
    vector: extractFeatures(makeCandidate()),
    decision: decisionFixture(),
    slippageBps: 100,
    estimatedDebitUsd: 25.25
  });
  assert.equal(assessment.allowed, false);
  assert.ok(assessment.reasons.some((reason) => reason.code === 'available_cash'));

  const funded = createRiskEngine({
    systemMode: 'PAPER',
    store: createVerifiedRiskStore(),
    portfolio: { ...EMPTY_PORTFOLIO, availableCashUsd: () => 1000 }
  });
  assert.equal(funded.assess({
    vector: extractFeatures(makeCandidate()),
    decision: decisionFixture(),
    slippageBps: 100,
    estimatedDebitUsd: 25.25
  }).allowed, true);

  const reserveEngine = createRiskEngine({
    systemMode: 'PAPER',
    limits: { minCashReserveUsd: 990 },
    portfolio: { ...EMPTY_PORTFOLIO, availableCashUsd: () => 1000 }
  });
  const reserve = reserveEngine.assess({
    vector: extractFeatures(makeCandidate()),
    decision: decisionFixture(),
    slippageBps: 100,
    estimatedDebitUsd: 25.25
  });
  assert.equal(reserve.allowed, false);
  assert.ok(reserve.reasons.some((reason) => reason.code === 'available_cash'));
});

test('M-5: the account ledger records every simulated movement', async () => {
  await withDatabase((db) => {
    const account = createPaperAccount({ db, initialBalanceUsd: 500 });
    account.ensureInitialized();
    account.debit({ amountUsd: 10, feeUsd: 0.1, detail: 'entry' });
    account.credit({ amountUsd: 12, feeUsd: 0.12, entryCostUsd: 10.1, detail: 'exit' });

    const entries = account.getEntries();
    assert.deepEqual(entries.map((entry) => entry.entryType), ['exit_credit', 'entry_debit', 'initial_balance']);
    assert.equal(entries[0].balanceAfterUsd, account.availableCashUsd());
    assert.ok(Math.abs(account.getBalance().realizedPnlUsd - (12 - 0.12 - 10.1)) < 1e-9);

    assert.throws(() => account.debit({ amountUsd: 10_000 }), /Insufficient simulated balance/);
  });
});

// ---------------------------------------------------------------------------
// M-6 persisted risk state
// ---------------------------------------------------------------------------

test('M-6: duplicate signals, loss cooldown and kill switch survive a process restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tryn-risk-state-'));
  const dbPath = path.join(dir, 'state.db');
  const config = createConfig({
    TRYN_SYSTEM_MODE: 'PAPER',
    TRYN_LOG_LEVEL: 'error',
    TRYN_PAPER_PRICE_MAX_AGE_MS: '3600000',
    TRYN_RISK_DUPLICATE_WINDOW_MS: '600000',
    TRYN_RISK_LOSS_COOLDOWN_MS: '600000'
  });
  let clock = Date.now();
  const marketIntelligence = { getLatestScan: () => ({ status: 'ok', scannedAt: new Date(clock).toISOString(), candidates: [makeCandidate({ observedAt: new Date(clock).toISOString() })] }) };
  const now = () => clock;

  let db = await initializeDatabase(dbPath);
  try {
    const first = createIntelligencePipeline({ config, db, marketIntelligence, now, allowUnverifiedOperationalState: true });
    const bought = await first.evaluateLatestScan({ limit: 1 });
    assert.equal(bought.evaluations[0].execution.executed, true, JSON.stringify(bought.evaluations[0]));
    const positionId = bought.evaluations[0].execution.position.id;
    assert.equal(first.setKillSwitch(true, { reason: 'audit_restart_test', actor: 'operator' }).killSwitch, true);
    assert.ok(first.journal.getRecent({ limit: 10, stage: 'system' }).length >= 1);

    db.close();
    db = await initializeDatabase(dbPath);

    const restarted = createIntelligencePipeline({ config, db, marketIntelligence, now, allowUnverifiedOperationalState: true });
    const state = restarted.risk.getState();
    assert.equal(state.persisted, true);
    assert.equal(state.killSwitch, true, 'the kill switch must survive a restart');
    assert.equal(state.killSwitchReason, 'audit_restart_test');
    assert.equal(state.trackedSignals, 1, 'duplicate signals must survive a restart');
    assert.equal(restarted.positions.getPosition(positionId).status, 'open');

    const controlledOther = makeCandidate({ tokenAddress: OTHER_TOKEN_ADDRESS, observedAt: new Date(clock).toISOString() });
    restarted.priceSource.recordObservation({ tokenAddress: OTHER_TOKEN_ADDRESS, priceUsd: 1, observedAt: new Date(clock).toISOString(), providerFetchedAt: new Date(clock).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'restart_kill_switch_fixture', source: 'restart_kill_switch_fixture' });
    const blocked = await restarted.evaluateCandidate(controlledOther, { at: clock });
    assert.equal(blocked.risk.allowed, false);
    assert.ok(blocked.risk.reasons.some((reason) => reason.code === 'kill_switch'), JSON.stringify(blocked.risk.reasons));

    restarted.setKillSwitch(false, { reason: 'cleared', actor: 'operator' });
    const stillDuplicate = await restarted.evaluateCandidate(makeCandidate({ observedAt: new Date(clock).toISOString() }), { at: clock });
    assert.equal(stillDuplicate.risk.allowed, false);
    assert.ok(stillDuplicate.risk.reasons.some((reason) => reason.code === 'duplicate_signal'), JSON.stringify(stillDuplicate.risk.reasons));

    // A loss cooldown is persisted too and blocks a fresh token after restart.
    restarted.priceSource.recordObservation({ tokenAddress: TOKEN_ADDRESS, priceUsd: 0.5, observedAt: new Date(clock).toISOString(), providerFetchedAt: new Date(clock).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'feed', source: 'feed' });
    const losing = await restarted.closeAtTrustedPrice(positionId, { reason: 'stop_loss', at: clock });
    assert.ok(losing.realizedPnlUsd < 0);
    assert.ok(restarted.risk.getState().lastLossAt);

    db.close();
    db = await initializeDatabase(dbPath);
    const third = createIntelligencePipeline({
      config,
      db,
      now,
      allowUnverifiedOperationalState: true,
      marketIntelligence: { getLatestScan: () => ({ status: 'ok', scannedAt: new Date(clock).toISOString(), candidates: [makeCandidate({ tokenAddress: OTHER_TOKEN_ADDRESS, observedAt: new Date(clock).toISOString() })] }) }
    });
    assert.ok(third.risk.getState().lastLossAt, 'the loss cooldown must survive a restart');
    const cooldown = await third.evaluateLatestScan({ limit: 1 });
    assert.equal(cooldown.evaluations[0].risk.allowed, false);
    assert.ok(cooldown.evaluations[0].risk.reasons.some((reason) => reason.code === 'loss_cooldown'));
  } finally {
    try { db.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M-6: a kill switch persisted by an operator overrides the configured default', async () => {
  await withDatabase(async (db) => {
    const quietConfig = createConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' });
    const first = createIntelligencePipeline({ config: quietConfig, db, allowUnverifiedOperationalState: true, marketIntelligence: { getLatestScan: () => null } });
    first.setKillSwitch(true, { reason: 'operator_halt', actor: 'operator' });

    const second = createIntelligencePipeline({ config: quietConfig, db, allowUnverifiedOperationalState: true, marketIntelligence: { getLatestScan: () => null } });
    assert.equal(second.getStatus().killSwitch, true);
    assert.equal(second.getStatus().killSwitchReason, 'operator_halt');
  });
});

// ---------------------------------------------------------------------------
// M-7 migration reliability
// ---------------------------------------------------------------------------

test('M-7: migrations are recorded in a ledger and are idempotent', async () => {
  await withDatabase((db) => {
    const applied = db.all('SELECT id FROM schema_migrations ORDER BY id').map((row) => row.id);
    assert.deepEqual(applied, MIGRATIONS.map((migration) => migration.id));
    const version = db.prepare("SELECT value FROM system_metadata WHERE key = 'schema_version'").get();
    assert.equal(version.value, CURRENT_SCHEMA_VERSION);

    const repeat = runMigrations(db);
    assert.deepEqual(repeat.applied, []);
    assert.equal(db.all('SELECT id FROM schema_migrations').length, MIGRATIONS.length);
  });
});

test('M-7: an existing database without a ledger is replayed without data loss', async () => {
  await withDatabase((db) => {
    db.prepare(`
      INSERT INTO trade_journal (stage, position_id, token_address, summary, payload_json, created_at)
      VALUES ('system', NULL, NULL, 'pre-existing row', NULL, ?)
    `).run(new Date().toISOString());
    db.prepare('DELETE FROM schema_migrations').run();

    const result = runMigrations(db);
    assert.deepEqual(result.applied, MIGRATIONS.map((migration) => migration.id));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM trade_journal').get().n, 1);
    assert.equal(db.prepare("SELECT value FROM system_metadata WHERE key = 'schema_version'").get().value, CURRENT_SCHEMA_VERSION);
  });
});

test('M-7: a failing migration rolls back and the schema version is not advanced', async () => {
  const db = await initializeDatabase(':memory:');
  try {
    const broken = [
      ...MIGRATIONS,
      { id: '9999-broken', statements: ['CREATE TABLE should_not_persist (id INTEGER)', 'THIS IS NOT VALID SQL'] }
    ];
    assert.throws(() => runMigrations(db, { migrations: broken, schemaVersion: '99' }), /9999-broken failed and was rolled back/);

    const tables = db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name);
    assert.ok(!tables.includes('should_not_persist'), 'the failing migration must be rolled back entirely');
    assert.ok(!db.prepare('SELECT id FROM schema_migrations WHERE id = ?').get('9999-broken'));
    const version = db.prepare("SELECT value FROM system_metadata WHERE key = 'schema_version'").get();
    assert.ok(!version || version.value !== '99', 'the schema version must not report a failed migration');

    // A corrected migration resumes from the recorded ledger.
    const corrected = [
      ...MIGRATIONS,
      { id: '9999-broken', statements: ['CREATE TABLE fixed_migration (id INTEGER PRIMARY KEY)'] }
    ];
    const resumed = runMigrations(db, { migrations: corrected, schemaVersion: '99' });
    assert.deepEqual(resumed.applied, ['9999-broken']);
    assert.equal(db.prepare("SELECT value FROM system_metadata WHERE key = 'schema_version'").get().value, '99');
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// M-8 kill switch and audit journal
// ---------------------------------------------------------------------------

test('M-8: the kill-switch route is disabled without an operator token and rejects a wrong one', async () => {
  await withDatabase(async (db) => {
    const disabledConfig = createConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' });
    const pipeline = createIntelligencePipeline({ config: disabledConfig, db, allowUnverifiedOperationalState: true, marketIntelligence: { getLatestScan: () => null } });
    const disabledApp = createApp({ ...disabledConfig, db, intelligencePipeline: pipeline, allowUnverifiedOperationalState: true });

    const disabled = await request(disabledApp).post('/api/control/kill-switch').send({ engaged: true });
    assert.equal(disabled.status, 503);
    assert.equal(disabled.body.error, 'control_disabled');
    assert.equal(pipeline.getStatus().killSwitch, false);

    const token = 'operator-token-abcdefghijklmnop';
    const enabledConfig = createConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error', TRYN_CONTROL_TOKEN: token });
    const guardedPipeline = createIntelligencePipeline({ config: enabledConfig, db, allowUnverifiedOperationalState: true, marketIntelligence: { getLatestScan: () => null } });
    const app = createApp({ ...enabledConfig, db, intelligencePipeline: guardedPipeline, allowUnverifiedOperationalState: true });

    const anonymous = await request(app).post('/api/control/kill-switch').send({ engaged: true });
    assert.equal(anonymous.status, 401);
    const wrong = await request(app).post('/api/control/kill-switch').set('x-tryn-control-token', 'short-token').send({ engaged: true });
    assert.equal(wrong.status, 401);

    const badBody = await request(app).post('/api/control/kill-switch').set('x-tryn-control-token', token).send({ engaged: 'yes' });
    assert.equal(badBody.status, 400);

    const engaged = await request(app).post('/api/control/kill-switch').set('x-tryn-control-token', token).send({ engaged: true, reason: 'operator_halt' });
    assert.equal(engaged.status, 200);
    assert.equal(engaged.body.killSwitch, true);
    assert.equal(engaged.body.reason, 'operator_halt');

    const status = await request(app).get('/api/intelligence/status');
    assert.equal(status.body.killSwitch, true);
    assert.ok(!JSON.stringify(status.body).includes(token), 'the control token must never be disclosed');

    const journal = guardedPipeline.journal.getRecent({ limit: 20, stage: 'system' });
    assert.ok(journal.some((entry) => /Kill switch engaged/.test(entry.summary)));

    const released = await request(app).post('/api/control/kill-switch').set('x-tryn-control-token', token).send({ engaged: false });
    assert.equal(released.status, 200);
    assert.equal(released.body.killSwitch, false);
  });
});

test('M-8: blocked execution attempts and kill-switch changes are audited', async () => {
  await withDatabase(async (db) => {
    const run = clockedPipeline({ db, candidates: [makeCandidate()] });
    run.pipeline.setKillSwitch(true, { reason: 'audit_block_test', actor: 'operator' });

    const blocked = await run.pipeline.evaluateLatestScan({ limit: 1, at: run.now() });
    assert.equal(blocked.evaluations[0].execution.executed, false);
    assert.equal(blocked.evaluations[0].execution.reason, 'risk_rejected');

    const blockedEntries = run.pipeline.journal.getRecent({ limit: 20, stage: 'execution_blocked' });
    assert.equal(blockedEntries.length, 1);
    assert.ok(blockedEntries[0].payload.reasons.some((reason) => reason.code === 'kill_switch'));
    assert.equal(blockedEntries[0].payload.killSwitch, true);

    const systemEntries = run.pipeline.journal.getRecent({ limit: 20, stage: 'system' });
    assert.equal(systemEntries.length, 1);
    assert.match(systemEntries[0].summary, /Kill switch engaged/);
    assert.equal(run.pipeline.getStatus().openPositions, 0);

    run.pipeline.setKillSwitch(false, { reason: 'cleared', actor: 'operator' });
    assert.equal(run.pipeline.journal.getRecent({ limit: 20, stage: 'system' }).length, 2);
  });
});

test('M-8: the kill switch stays fail-closed when the persistent state cannot be read', async () => {
  await withDatabase((db) => {
    const brokenStore = {
      getKillSwitch: () => { throw new Error('state store unavailable'); },
      setKillSwitch: () => { throw new Error('state store unavailable'); },
      getLastLossAt: () => { throw new Error('state store unavailable'); },
      setLastLossAt: () => { throw new Error('state store unavailable'); },
      listSignals: () => { throw new Error('state store unavailable'); },
      putSignal: () => { throw new Error('state store unavailable'); },
      clearSignals: () => { throw new Error('state store unavailable'); }
    };
    const engine = createRiskEngine({ systemMode: 'PAPER', store: brokenStore });
    const state = engine.getState();
    assert.equal(state.killSwitch, true);
    assert.equal(state.killSwitchReason, 'risk_state_unavailable');
    assert.ok(state.stateError);

    const assessment = engine.assess({
      vector: extractFeatures(makeCandidate()),
      decision: decisionFixture(),
      slippageBps: 100
    });
    assert.equal(assessment.allowed, false);
    assert.ok(assessment.reasons.some((reason) => reason.code === 'kill_switch'));
  });
});

// ---------------------------------------------------------------------------
// L-10 database dependency
// ---------------------------------------------------------------------------

test('L-10: the outcomes route works without app.locals.db and never returns an unexpected 500', async () => {
  await withDatabase(async (db) => {
    const { pipeline, config } = clockedPipeline({ db, candidates: [makeCandidate()] });
    const app = createApp({ ...config, intelligencePipeline: pipeline, allowUnverifiedOperationalState: true });
    assert.equal(app.locals.db, null);

    const evaluate = await request(app).post('/api/intelligence/evaluate').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ limit: 1 });
    assert.equal(evaluate.status, 200);
    const positionId = evaluate.body.evaluations[0].execution.position.id;

    const outcomes = await request(app).get(`/api/paper/positions/${positionId}/outcomes`);
    assert.equal(outcomes.status, 200);
    assert.deepEqual(outcomes.body.outcomes, []);

    const monitor = await request(app).post('/api/paper/monitor').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ limit: 5 });
    assert.equal(monitor.status, 200);
    assert.equal(monitor.body.liveTradingEnabled, false);

    // Deliberately credential-free: with no pipeline and no operator token every
    // state-changing route must still answer 503 (never a 500), which is what this asserts.
    const bareApp = createApp({
      ...config,
      control: { token: '', enabled: false },
      secrets: { ...config.secrets, controlToken: '' }
    });
    for (const path of ['/api/paper/positions/1/outcomes', '/api/paper/positions']) {
      const response = await request(bareApp).get(path);
      assert.equal(response.status, 503, path);
      assert.equal(response.body.error, 'intelligence_unavailable');
    }
    assert.equal((await request(bareApp).post('/api/paper/monitor').send({})).status, 503);
    assert.equal((await request(bareApp).post('/api/paper/positions/1/close').send({})).status, 503);
    assert.equal((await request(bareApp).post('/api/control/kill-switch').send({ engaged: true })).status, 503);
  });
});

test('Phase 9: partial close retries are idempotent across HTTP timestamps and reconciliation is read-only', async () => {
  await withDatabase(async (db) => {
    const run = clockedPipeline({ db, candidates: [makeCandidate()] });
    const app = createApp({ ...run.config, db, intelligencePipeline: run.pipeline, allowUnverifiedOperationalState: true });
    const evaluated = await request(app).post('/api/intelligence/evaluate')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ limit: 1 });
    const positionId = evaluated.body.evaluations[0].execution.position.id;
    const originalQuantity = run.pipeline.positions.getPosition(positionId).quantity;
    const halfQuantity = originalQuantity / 2;
    const responseAt = run.now();
    run.pipeline.priceSource.recordObservation({
      tokenAddress: TOKEN_ADDRESS, priceUsd: 1.2,      observedAt: new Date(responseAt).toISOString(), providerFetchedAt: new Date(responseAt).toISOString(),
      qualityStatus: 'good', cacheState: 'fresh', provenance: 'phase9_partial_http_test',
      source: 'phase9_partial_http_test', liquidityUsd: 120_000

    });

    const first = await request(app).post(`/api/paper/positions/${positionId}/close`)
      .set(OPERATOR_HEADER, OPERATOR_TOKEN).set('Idempotency-Key', 'phase9-partial-1')
      .send({ quantity: halfQuantity, reason: 'phase9_partial' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.partial, true);
    assert.equal(first.body.closed, false);
    assert.ok(Math.abs(first.body.position.remainingQuantity - halfQuantity) < 1e-12);
    const fillsAfterFirst = db.prepare('SELECT COUNT(*) AS n FROM paper_fills WHERE position_id = ?').get(positionId).n;
    const ledgerAfterFirst = db.prepare('SELECT COUNT(*) AS n FROM paper_account_entries WHERE position_id = ?').get(positionId).n;

    // Server time moves forward; the idempotency identity is the caller key, not a timestamp.
    run.advance(2_000);
    const retry = await request(app).post(`/api/paper/positions/${positionId}/close`)
      .set(OPERATOR_HEADER, OPERATOR_TOKEN).set('Idempotency-Key', 'phase9-partial-1')
      .send({ quantity: halfQuantity, reason: 'phase9_partial' });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.idempotent, true);
    assert.equal(retry.body.reason, 'duplicate_close_request');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_fills WHERE position_id = ?').get(positionId).n, fillsAfterFirst);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_account_entries WHERE position_id = ?').get(positionId).n, ledgerAfterFirst);

    const conflict = await request(app).post(`/api/paper/positions/${positionId}/close`)
      .set(OPERATOR_HEADER, OPERATOR_TOKEN).set('Idempotency-Key', 'phase9-partial-1')
      .send({ quantity: halfQuantity / 2, reason: 'phase9_partial' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, 'idempotency_key_conflict');

    // A distinct, valid second partial exit reduces the remaining position again.
    run.advance(1_000);
    const secondPartialAt = run.now();
    run.pipeline.priceSource.recordObservation({
      tokenAddress: TOKEN_ADDRESS, priceUsd: 1.35, observedAt: new Date(secondPartialAt).toISOString(),
      providerFetchedAt: new Date(secondPartialAt).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'phase9_second_partial_test',
      source: 'phase9_second_partial_test', liquidityUsd: 120_000
    });
    const secondPartialQuantity = halfQuantity / 2;
    const secondPartial = await request(app).post(`/api/paper/positions/${positionId}/close`)
      .set(OPERATOR_HEADER, OPERATOR_TOKEN).set('Idempotency-Key', 'phase9-partial-2')
      .send({ quantity: secondPartialQuantity, reason: 'phase9_partial_2' });
    assert.equal(secondPartial.status, 200, JSON.stringify(secondPartial.body));
    assert.equal(secondPartial.body.partial, true);
    assert.equal(secondPartial.body.position.status, 'open');
    assert.ok(Math.abs(secondPartial.body.position.remainingQuantity - (originalQuantity - halfQuantity - secondPartialQuantity)) < 1e-12);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM paper_fills WHERE position_id = ? AND side = 'sell'").get(positionId).n, 2);

    run.advance(1_000);
    const finalAt = run.now();
    run.pipeline.priceSource.recordObservation({
      tokenAddress: TOKEN_ADDRESS, priceUsd: 1.5, observedAt: new Date(finalAt).toISOString(),
      providerFetchedAt: new Date(finalAt).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'phase9_final_http_test',
      source: 'phase9_final_http_test', liquidityUsd: 120_000
    });
    const finalClose = await request(app).post(`/api/paper/positions/${positionId}/close`)
      .set(OPERATOR_HEADER, OPERATOR_TOKEN).set('Idempotency-Key', 'phase9-final-1')
      .send({ reason: 'phase9_final' });
    assert.equal(finalClose.status, 200, JSON.stringify(finalClose.body));
    assert.equal(finalClose.body.closed, true);
    assert.equal(finalClose.body.position.status, 'closed');
    assert.equal(finalClose.body.position.remainingQuantity, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM paper_fills WHERE position_id = ? AND side = 'sell'").get(positionId).n, 3);
    const before = JSON.stringify({
      positions: db.prepare('SELECT * FROM paper_positions ORDER BY id').all(),
      fills: db.prepare('SELECT * FROM paper_fills ORDER BY id').all(),
      ledger: db.prepare('SELECT * FROM paper_account_entries ORDER BY id').all(),
      orders: db.prepare('SELECT * FROM paper_orders ORDER BY id').all()
    });
    const reconciliation = run.pipeline.reconcileAccounting();
    assert.equal(reconciliation.readOnly, true);
    assert.equal(reconciliation.ok, true, JSON.stringify(reconciliation.findings));
    assert.equal(JSON.stringify({
      positions: db.prepare('SELECT * FROM paper_positions ORDER BY id').all(),
      fills: db.prepare('SELECT * FROM paper_fills ORDER BY id').all(),
      ledger: db.prepare('SELECT * FROM paper_account_entries ORDER BY id').all(),
      orders: db.prepare('SELECT * FROM paper_orders ORDER BY id').all()
    }), before, 'reconciliation must not repair or mutate ledger records');
  });
});

test('L-10: closing a position without a trusted price returns 503 with a machine-readable code', async () => {
  await withDatabase(async (db) => {
    const { pipeline, config } = clockedPipeline({ db, candidates: [makeCandidate()] });
    const app = createApp({ ...config, intelligencePipeline: pipeline, allowUnverifiedOperationalState: true });
    const evaluate = await request(app).post('/api/intelligence/evaluate').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ limit: 1 });
    const positionId = evaluate.body.evaluations[0].execution.position.id;

    // Remove every trusted source for this token so the close cannot resolve a price.
    const isolated = createApp({
      ...config,
      intelligencePipeline: createIntelligencePipeline({
        config,
        db,
        marketIntelligence: { getLatestScan: () => null }
      })
    });
    const response = await request(isolated).post(`/api/paper/positions/${positionId}/close`).set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ priceUsd: 9_999 });
    assert.equal(response.status, 503);
    assert.equal(response.body.error, 'price_unavailable');
    assert.equal(response.body.liveTradingEnabled, false);

    const position = pipeline.positions.getPosition(positionId);
    assert.equal(position.status, 'open');
    assert.equal(response.body.priceUsd, undefined);
  });
});
