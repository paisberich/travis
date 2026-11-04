const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createConfig } = require('../backend/config');
const { initializeDatabase } = require('../backend/db');
const { createApp } = require('../backend/app');
// Every state-changing route is behind the fail-closed operator gate, so the app under test must
// carry the operator token and each mutating request must send it.
const { operatorConfig, withOperator } = require('./helpers/operator');
const { createVerifiedRiskStore } = require('./helpers/risk');
const {
  createIntelligencePipeline,
  createPositionManager,
  createPriceSource,
  createRiskEngine,
  createRequestGuard,
  createDecisionService,
  createHeuristicProvider,
  extractFeatures,
  normalizeDecision,
  recordOutcomes,
  saveOutcomes,
  getOutcomes,
  planOutcomes,
  DEFAULT_RISK_LIMITS,
  DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS,
  DEFAULT_MAX_GRACE_MS,
  OUTCOME_CHECKPOINTS_MINUTES
} = require('../backend/intelligence');

const TOKEN_ADDRESS = 'So11111111111111111111111111111111111111112';
const OTHER_TOKEN_ADDRESS = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PAIR_ADDRESS = '11111111111111111111111111111111';

function iso(offsetMs = 0) {
  return new Date(Date.now() + offsetMs).toISOString();
}

function round(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function makeCandidate({
  tokenAddress = TOKEN_ADDRESS,
  symbol = 'HARD',
  priceUsd = 1,
  liquidityUsd = 120_000,
  volume1hUsd = 90_000,
  buys = 60,
  sells = 40,
  priceChange1hPct = 6,
  observedAt = new Date().toISOString()
} = {}) {
  return {
    token: { address: tokenAddress, symbol, name: 'Hardening Test Token' },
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

function decisionFixture(overrides = {}) {
  return {
    decision: 'BUY',
    confidence: 0.8,
    rationale: 'Deterministic hardening-test decision.',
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

function riskGateFor(limits = {}) {
  return createRiskEngine({
    systemMode: 'PAPER',
    limits: { ...DEFAULT_RISK_LIMITS, ...limits },
    store: createVerifiedRiskStore()
  });
}

function observationFor(tokenAddress, priceUsd, at, liquidityUsd = null) {
  return {
    tokenAddress,
    priceUsd,
    liquidityUsd,
    observedAt: new Date(at).toISOString(),
    providerFetchedAt: new Date(at).toISOString(),
    qualityStatus: 'good',
    cacheState: 'fresh',
    provenance: 'hardening_test',
    source: 'hardening_test'
  };
}

function openTestPosition(manager, { decision = decisionFixture(), candidate = makeCandidate(), writeAudit = null } = {}) {
  const at = Date.now();
  const observedAt = new Date(at).toISOString();
  const eligibleCandidate = {
    ...candidate,
    timestamps: { ...candidate.timestamps, providerFetchedAt: observedAt, observedAt }
  };
  return manager.openPosition({
    decision,
    candidate: eligibleCandidate,
    vector: extractFeatures(eligibleCandidate, { now: at }),
    entryObservation: observationFor(candidate.token.address, candidate.market.priceUsd, at, candidate.market.liquidityUsd),
    at,
    ...(writeAudit ? { writeAudit } : {})
  });
}

/** Pipeline with an injected clock so every lifecycle step is deterministic. */
function clockedPipeline({ db, candidates = [makeCandidate()], configOverrides = {}, extra = {} } = {}) {
  let clock = Date.now();
  const scanState = { candidates };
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
    marketIntelligence: {
      getLatestScan: () => ({ status: 'ok', scannedAt: new Date(clock).toISOString(), candidates: scanState.candidates })
    },
    now: () => clock,
    ...extra
  });
  return {
    pipeline,
    config,
    now: () => clock,
    advance: (ms) => { clock += ms; },
    setCandidates: (next) => { scanState.candidates = next; }
  };
}

async function waitFor(predicate, message, timeoutMs = 2_000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`Timed out waiting for: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ---------------------------------------------------------------------------
// M-9 exit slippage and pool impact
// ---------------------------------------------------------------------------

test('M-9: an exit with known pool depth charges measured impact, never zero', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db, maxAgeMs: 3_600_000 });
    const manager = createPositionManager({ db, priceSource, riskGate: riskGateFor() });
    const opened = openTestPosition(manager);
    assert.equal(opened.opened, true);
    const quantity = opened.fill.quantity;

    const shallow = manager.closePosition(opened.position.id, {
      observation: observationFor(TOKEN_ADDRESS, 2, Date.now(), 10_000),
      reason: 'm9_shallow'
    });
    assert.equal(shallow.closed, true);
    assert.equal(shallow.fill.depth, 'known');
    assert.equal(shallow.fill.slippage.usedLiquidity, true);

    // Documented model: base spread plus round(notional / depth * 10_000) bps of pool impact.
    const expectedBps = 150 + Math.round(((quantity * 2) / 10_000) * 10_000);
    assert.equal(shallow.fill.slippageBps, expectedBps);
    assert.ok(shallow.fill.slippage.impactBps > 0, 'known depth must produce non-zero pool impact');
    assert.equal(shallow.fill.priceUsd, round(2 * (1 - expectedBps / 10_000), 8));
  });
});

test('M-9: a shallower exit pool always costs more than a deeper one at the same price', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db, maxAgeMs: 3_600_000 });
    const manager = createPositionManager({ db, priceSource, riskGate: riskGateFor() });
    const vector = extractFeatures(makeCandidate());

    function exitAt(depthUsd) {
      const opened = openTestPosition(manager, { candidate: makeCandidate() });
      assert.equal(opened.opened, true, `entry rejected: ${opened.reason}`);
      const closed = manager.closePosition(opened.position.id, {
        observation: observationFor(TOKEN_ADDRESS, 2, Date.now(), depthUsd),
        reason: `depth_${depthUsd}`
      });
      return { opened, closed };
    }

    const deep = exitAt(1_000_000).closed;
    const medium = exitAt(120_000).closed;
    const thinner = exitAt(6_000).closed;
    assert.equal(deep.closed, true);
    assert.equal(medium.closed, true);
    assert.equal(thinner.closed, true);

    assert.ok(medium.fill.slippageBps > deep.fill.slippageBps);
    assert.ok(thinner.fill.slippageBps > medium.fill.slippageBps);
    assert.ok(thinner.fill.priceUsd < medium.fill.priceUsd);
    assert.ok(medium.fill.priceUsd < deep.fill.priceUsd);

    // A pool thin enough to exceed the configured slippage ceiling rejects the exit outright.
    const refused = exitAt(2_000);
    assert.equal(refused.closed.closed, false);
    assert.equal(refused.closed.reason, 'slippage_exceeds_limit');
    assert.equal(refused.closed.fill.status, 'rejected');
    assert.equal(manager.getPosition(refused.opened.position.id).status, 'open');
    assert.equal(manager.getFills(refused.opened.position.id).length, 1);
    // A deeper pool converges on the base spread alone.
    assert.equal(deep.fill.slippageBps, 150);
    assert.equal(deep.fill.priceUsd, 1.97);
  });
});

test('M-9: an exit without pool depth charges the documented fallback instead of assuming zero impact', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db, maxAgeMs: 3_600_000 });
    const manager = createPositionManager({ db, priceSource, riskGate: riskGateFor() });
    const opened = openTestPosition(manager);
    assert.equal(opened.opened, true);

    const closed = manager.closePosition(opened.position.id, {
      observation: observationFor(TOKEN_ADDRESS, 2, Date.now()),
      reason: 'm9_unknown_depth'
    });
    assert.equal(closed.closed, true);
    assert.equal(closed.fill.depth, 'unknown_fallback');
    assert.equal(closed.fill.slippage.impactBps, 0);
    assert.equal(closed.fill.slippageBps, 150 + DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS);
    assert.equal(closed.fill.priceUsd, round(2 * (1 - (150 + DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS) / 10_000), 8));
    assert.equal(closed.fill.priceUsd, 1.94);
  });
});

test('M-9: a configured exit-depth policy rejects the exit instead of guessing', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db, maxAgeMs: 3_600_000 });
    const manager = createPositionManager({
      db,
      priceSource,
      riskGate: riskGateFor(),
      requireExitLiquidity: true
    });
    const opened = openTestPosition(manager);
    assert.equal(opened.opened, true);

    const refused = manager.closePosition(opened.position.id, {
      observation: observationFor(TOKEN_ADDRESS, 2, Date.now()),
      reason: 'm9_policy'
    });
    assert.equal(refused.closed, false);
    assert.equal(refused.reason, 'exit_liquidity_unavailable');
    assert.equal(manager.getPosition(opened.position.id).status, 'open');
    assert.equal(manager.getFills(opened.position.id).length, 1);

    const allowed = manager.closePosition(opened.position.id, {
      observation: observationFor(TOKEN_ADDRESS, 2, Date.now(), 50_000),
      reason: 'm9_policy_with_depth'
    });
    assert.equal(allowed.closed, true);
    assert.equal(allowed.fill.depth, 'known');
  });
});

test('M-9: the exit-depth policy is enforced end to end on the paper close route', async () => {
  await withDatabase(async (db) => {
    const { pipeline, config, now } = clockedPipeline({
      db,
      configOverrides: { TRYN_PAPER_REQUIRE_EXIT_LIQUIDITY: 'true' }
    });
    const app = createApp({ ...config, db, intelligencePipeline: pipeline, allowUnverifiedOperationalState: true });

    const bought = await pipeline.evaluateLatestScan({ limit: 1 });
    const positionId = bought.evaluations[0].execution.position.id;

    // A trusted price with no pool depth is not enough under this policy.
    const thinObservation = pipeline.priceSource.recordObservation({ tokenAddress: TOKEN_ADDRESS, priceUsd: 2, observedAt: new Date(now()).toISOString(), providerFetchedAt: new Date(now()).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'thin_feed', source: 'thin_feed' });
    assert.equal(thinObservation.recorded, true);
    const refused = await withOperator(request(app).post(`/api/paper/positions/${positionId}/close`)).send({ reason: 'policy' });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'exit_liquidity_unavailable');
    assert.equal(pipeline.positions.getPosition(positionId).status, 'open');

    // The same exit is allowed once a trusted observation carries pool depth.
    pipeline.priceSource.recordObservation({
      tokenAddress: TOKEN_ADDRESS,
      priceUsd: 2,
      liquidityUsd: 80_000,
      observedAt: new Date(now()).toISOString(),
      providerFetchedAt: new Date(now()).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'deep_feed',
      source: 'deep_feed'
    });
    const allowed = await withOperator(request(app).post(`/api/paper/positions/${positionId}/close`)).send({ reason: 'policy' });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.fill.depth, 'known');
    assert.equal(allowed.body.closed, true);
  });
});

test('M-9: a round trip at an unchanged price is never free', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db, maxAgeMs: 3_600_000 });
    const manager = createPositionManager({ db, priceSource, riskGate: riskGateFor() });
    const opened = openTestPosition(manager);
    assert.equal(opened.opened, true);

    const closed = manager.closePosition(opened.position.id, {
      observation: observationFor(TOKEN_ADDRESS, 1, Date.now(), 120_000),
      reason: 'm9_round_trip'
    });
    assert.equal(closed.closed, true);

    const costs = closed.fill.feeUsd + opened.fill.feeUsd + opened.fill.slippageUsd + closed.fill.slippageUsd;
    assert.ok(costs > 0, 'a round trip must cost fees and slippage');
    assert.ok(closed.realizedPnlUsd < 0, `round trip P&L should be negative, got ${closed.realizedPnlUsd}`);
    assert.equal(closed.realizedPnlUsd, round(closed.fill.netProceedsUsd - (opened.position.sizeUsd + opened.position.entryFeeUsd), 6));
  });
});

// ---------------------------------------------------------------------------
// L-11 outcome semantics
// ---------------------------------------------------------------------------

const EXIT_MODEL = Object.freeze({
  feeBps: 100,
  baseSlippageBps: 150,
  maxSlippageBps: 300,
  unknownDepthFallbackBps: 150
});

function outcomeAt({ observations, exitModel = EXIT_MODEL, at = null, openedAt = null }) {
  const opened = openedAt ?? iso(-10 * 60_000);
  return recordOutcomes({
    positionId: 1,
    openedAt: opened,
    entryPrice: 1.0152,
    quantity: 24.6258,
    entryCostUsd: 25.25,
    exitModel,
    observations,
    at: at ?? Date.parse(opened) + 10 * 60_000
  });
}

test('L-11: returns are published gross and net under explicit names', () => {
  const openedAt = iso(-10 * 60_000);
  // Derived from the same `openedAt` the fixture is built on, so two independent clock reads cannot
  // drift the observation's checkpoint age by a millisecond.
  const observation = { priceUsd: 2, liquidityUsd: 120_000, observedAt: new Date(Date.parse(openedAt) + 90_000).toISOString() };
  // `openedAt` is passed explicitly: the helper must measure the checkpoint against the same
  // timestamp the fixture was built from, not a second reading of the clock.
  const [oneMinute] = outcomeAt({ observations: [observation], openedAt });

  assert.equal(oneMinute.checkpointMinutes, 1);
  assert.equal(oneMinute.status, 'recorded');
  assert.equal(oneMinute.returnPct, oneMinute.grossReturnPct);
  assert.equal(oneMinute.grossReturnPct, round(((2 - 1.0152) / 1.0152) * 100, 4));
  assert.equal(oneMinute.observationAgeMs, 30_000);

  // Net is the same exit after its simulated fee and slippage against the loaded entry cost.
  assert.equal(oneMinute.netReturnAvailable, true);
  assert.equal(oneMinute.netUnavailableReason, null);
  assert.equal(oneMinute.exitDepth, 'known');
  assert.ok(oneMinute.exitFeeUsd > 0);
  assert.ok(oneMinute.exitSlippageUsd > 0);
  assert.equal(oneMinute.exitSlippageBps, 150 + Math.round(((24.6258 * 2) / 120_000) * 10_000));
  assert.ok(oneMinute.netReturnPct < oneMinute.grossReturnPct, 'net must be below gross once costs are applied');
  assert.ok(oneMinute.grossReturnPct - oneMinute.netReturnPct > 1, 'round-trip costs must be visible in the net figure');
  assert.ok(oneMinute.netReturnPct > 0);
});

test('L-11: net returns are reported as unavailable, never as zero, without the data to compute them', () => {
  const openedAt = iso(-10 * 60_000);
  // Derived from the same `openedAt` the fixture is built on, so two independent clock reads cannot
  // drift the observation's checkpoint age by a millisecond.
  const observation = { priceUsd: 2, liquidityUsd: 120_000, observedAt: new Date(Date.parse(openedAt) + 90_000).toISOString() };

  // No cost basis and no exit model.
  const [withoutBasis] = recordOutcomes({
    openedAt,
    entryPrice: 1,
    observations: [observation],
    at: Date.parse(openedAt) + 10 * 60_000
  });
  assert.equal(withoutBasis.status, 'recorded');
  assert.ok(Number.isFinite(withoutBasis.grossReturnPct));
  assert.equal(withoutBasis.netReturnPct, null);
  assert.equal(withoutBasis.netReturnAvailable, false);
  assert.equal(withoutBasis.netUnavailableReason, 'missing_cost_basis');

  // Policy demands a measured exit pool and the observation has none.
  const [strict] = outcomeAt({
    exitModel: { ...EXIT_MODEL, requireExitLiquidity: true },
    observations: [{ priceUsd: 2, observedAt: iso(-10 * 60_000 + 90_000) }]
  });
  assert.ok(Number.isFinite(strict.grossReturnPct));
  assert.equal(strict.netReturnPct, null);
  assert.equal(strict.netReturnAvailable, false);
  assert.equal(strict.netUnavailableReason, 'exit_liquidity_unavailable');
});

test('L-11: an unknown exit pool lowers the net return through the documented fallback', () => {
  const openedAt = iso(-10 * 60_000);
  const at = Date.parse(openedAt) + 10 * 60_000;
  const [known] = outcomeAt({
    observations: [{ priceUsd: 2, liquidityUsd: 120_000, observedAt: iso(-10 * 60_000 + 90_000) }],
    at
  });
  const [unknown] = outcomeAt({
    observations: [{ priceUsd: 2, observedAt: iso(-10 * 60_000 + 90_000) }],
    at
  });

  assert.equal(unknown.status, 'recorded');
  assert.equal(unknown.netReturnAvailable, true);
  assert.equal(unknown.exitDepth, 'unknown_fallback');
  assert.equal(unknown.exitSlippageBps, 150 + EXIT_MODEL.unknownDepthFallbackBps);
  assert.ok(unknown.netReturnPct < known.netReturnPct, 'an unmeasured pool must not look cheaper than a measured one');
});

test('L-11: a checkpoint only accepts an observation inside its own window', () => {
  const openedAt = iso();
  const openedMs = Date.parse(openedAt);
  const [planEntry] = planOutcomes({ openedAt, at: openedMs });

  assert.equal(planEntry.minutes, 1);
  assert.equal(planEntry.graceMs, 60_000);
  assert.ok(planEntry.graceMs <= DEFAULT_MAX_GRACE_MS);
  assert.equal(Date.parse(planEntry.windowClosesAt) - Date.parse(planEntry.dueAt), 60_000);

  // Offsets are measured from this position's own open time so the window edges are exact.
  function checkpointFor(observationOffsetMs, evaluationOffsetMs) {
    return outcomeAt({
      openedAt,
      at: openedMs + evaluationOffsetMs,
      observations: [{ priceUsd: 1.5, observedAt: new Date(openedMs + observationOffsetMs).toISOString() }]
    })[0];
  }

  // The due instant and the closing edge are inside the window.
  assert.equal(checkpointFor(60_000, 60_000).status, 'recorded');
  assert.equal(checkpointFor(120_000, 120_000).status, 'recorded');

  // One millisecond later the window has closed and no price is invented.
  const late = checkpointFor(120_001, 125_000);
  assert.equal(late.status, 'data_unavailable');
  assert.equal(late.detail, 'observation_window_expired');
  assert.equal(late.priceUsd, null);
  assert.equal(late.returnPct, null);
  assert.equal(late.netReturnAvailable, false);
  assert.equal(late.netUnavailableReason, 'no_observation_in_window');

  // The former 30-minute tolerance is gone: a 30-minute-late price cannot fill a 1-minute checkpoint.
  const veryLate = checkpointFor(30 * 60_000, 31 * 60_000);
  assert.equal(veryLate.status, 'data_unavailable');
  assert.equal(veryLate.detail, 'observation_window_expired');
  assert.equal(veryLate.priceUsd, null);
});

test('L-11: checkpoints stay idempotent and a recovered checkpoint is recorded exactly once', async () => {
  await withDatabase((db) => {
    const openedAt = iso(-10 * 60_000);
    const openedMs = Date.parse(openedAt);
    const at = openedMs + 10 * 60_000;
    const model = { ...EXIT_MODEL };
    const observation = { priceUsd: 1.2, liquidityUsd: 120_000, observedAt: new Date(openedMs + 65_000).toISOString() };

    function save(observations, evaluationAt = at) {
      return saveOutcomes(db, recordOutcomes({
        positionId: 42,
        openedAt,
        entryPrice: 1,
        quantity: 10,
        entryCostUsd: 10.5,
        exitModel: model,
        observations,
        at: evaluationAt
      }));
    }

    const first = save([]);
    assert.equal(first, OUTCOME_CHECKPOINTS_MINUTES.length);
    const initial = getOutcomes(db, 42);
    assert.equal(initial.length, OUTCOME_CHECKPOINTS_MINUTES.length);
    assert.equal(initial.filter((row) => row.status === 'data_unavailable').length, 2);
    assert.equal(initial.filter((row) => row.status === 'not_due').length, 3);

    // Re-running with no usable data writes the same rows again, not new ones.
    save([]);
    assert.equal(getOutcomes(db, 42).length, OUTCOME_CHECKPOINTS_MINUTES.length);

    // A later valid observation inside the window upgrades the 1-minute checkpoint.
    save([observation]);
    const recovered = getOutcomes(db, 42).find((row) => row.checkpointMinutes === 1);
    assert.equal(recovered.status, 'recorded');
    assert.equal(recovered.grossReturnPct, 20);
    assert.ok(recovered.netReturnPct !== null);
    assert.equal(getOutcomes(db, 42).find((row) => row.checkpointMinutes === 5).status, 'data_unavailable');

    save([observation]);
    const again = getOutcomes(db, 42).find((row) => row.checkpointMinutes === 1);
    assert.deepEqual(again, recovered);
    assert.equal(getOutcomes(db, 42).length, OUTCOME_CHECKPOINTS_MINUTES.length);
  });
});

// ---------------------------------------------------------------------------
// L-12 decision schema
// ---------------------------------------------------------------------------

test('L-12: every executable decision requires an in-policy timeframeMinutes', () => {
  const base = decisionFixture();

  const valid = normalizeDecision({ ...base });
  assert.equal(valid.ok, true);
  assert.equal(valid.decision.timeframeMinutes, 15);

  const rejected = [
    [undefined, 'missing_timeframe'],
    [null, 'missing_timeframe'],
    ['', 'missing_timeframe'],
    ['   ', 'missing_timeframe'],
    [0, 'invalid_timeframe'],
    [-15, 'invalid_timeframe'],
    [7, 'invalid_timeframe'],
    [1_441, 'invalid_timeframe'],
    [2.5, 'invalid_timeframe'],
    ['fifteen', 'invalid_timeframe'],
    [NaN, 'invalid_timeframe'],
    [Infinity, 'invalid_timeframe']
  ];

  for (const [value, code] of rejected) {
    for (const decision of ['BUY', 'EXIT']) {
      const result = normalizeDecision({ ...base, decision, timeframeMinutes: value });
      assert.equal(result.ok, false, `${decision} with timeframeMinutes=${String(value)} must not be accepted`);
      assert.ok(
        result.errors.includes(code),
        `expected ${code} for ${decision}/${String(value)}, got ${result.errors.join(', ')}`
      );
      assert.equal(result.decision, undefined);
    }
  }

  // Every policy timeframe is accepted, and a non-executable decision neither needs nor gains one.
  for (const minutes of [1, 5, 15, 30, 60, 240, 1_440]) {
    assert.equal(normalizeDecision({ ...base, timeframeMinutes: minutes }).decision.timeframeMinutes, minutes);
  }
  const wait = normalizeDecision({ ...base, decision: 'WAIT', timeframeMinutes: undefined });
  assert.equal(wait.ok, true);
  assert.equal(wait.decision.timeframeMinutes, null);
  assert.equal(wait.decision.decision, 'WAIT');
  assert.equal(normalizeDecision({ ...base, decision: 'REJECT', timeframeMinutes: 0 }).ok, true);
});

test('L-12: a provider payload without a valid timeframe becomes a non-executable fallback', async () => {
  let payload = null;
  const provider = {
    name: 'schema-test',
    model: 'schema-test',
    enabled: true,
    decide: async () => payload
  };
  const service = createDecisionService({ provider });

  payload = { ...decisionFixture(), timeframeMinutes: undefined };
  const missing = await service.decide({ vector: {}, candidate: {} });
  assert.equal(missing.ok, false);
  assert.equal(missing.fallback, true);
  assert.ok(missing.errors.includes('missing_timeframe'));
  assert.equal(missing.decision.decision, 'WAIT');
  assert.equal(missing.decision.timeframeMinutes, null);

  payload = { ...decisionFixture(), timeframeMinutes: 0 };
  const zero = await service.decide({ vector: {}, candidate: {} });
  assert.equal(zero.ok, false);
  assert.ok(zero.errors.includes('invalid_timeframe'));
  assert.equal(zero.decision.decision, 'WAIT');

  payload = decisionFixture();
  const valid = await service.decide({ vector: {}, candidate: {} });
  assert.equal(valid.ok, true);
  assert.equal(valid.decision.timeframeMinutes, 15);
});

test('L-12: a decision missing its timeframe never reaches paper execution', async () => {
  await withDatabase(async (db) => {
    const provider = {
      name: 'schema-pipeline',
      model: 'schema-pipeline',
      enabled: true,
      decide: async () => ({ ...decisionFixture(), timeframeMinutes: null })
    };
    const { pipeline } = clockedPipeline({ db, extra: { provider } });
    const result = await pipeline.evaluateLatestScan({ limit: 1 });

    const [evaluation] = result.evaluations;
    assert.equal(evaluation.decision.decision, 'WAIT');
    assert.equal(evaluation.decision.fallback, true);
    assert.ok(evaluation.decision.errors.includes('missing_timeframe'));
    assert.equal(evaluation.execution.executed, false);
    assert.equal(pipeline.getStatus().openPositions, 0);
    assert.equal(pipeline.getRecentDecisions({ limit: 1 })[0].decision, 'WAIT');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_positions').get().n, 0);
  });
});

test('L-12: the built-in provider emits schema-valid timeframes on its executable decisions', async () => {
  const provider = createHeuristicProvider({});

  const buyCandidate = makeCandidate();
  const buy = normalizeDecision(await provider.decide({ vector: extractFeatures(buyCandidate), candidate: buyCandidate }));
  assert.equal(buy.ok, true);
  assert.equal(buy.decision.decision, 'BUY');
  assert.equal(buy.decision.timeframeMinutes, 15);

  const exitCandidate = makeCandidate({ priceChange1hPct: -8 });
  const exit = normalizeDecision(await provider.decide({
    vector: extractFeatures(exitCandidate),
    candidate: exitCandidate,
    position: { status: 'open' }
  }));
  assert.equal(exit.ok, true);
  assert.equal(exit.decision.decision, 'EXIT');
  assert.equal(exit.decision.timeframeMinutes, 15);
});

// ---------------------------------------------------------------------------
// L-13 evaluate endpoint protection
// ---------------------------------------------------------------------------

function evaluateApp({ db, configOverrides = {}, extra = {}, guard = null } = {}) {
  const clocked = clockedPipeline({ db, configOverrides, extra });
  const app = createApp({
    ...clocked.config,
    db,
    intelligencePipeline: clocked.pipeline,
    allowUnverifiedOperationalState: true,
    ...(guard ? { evaluateGuard: guard } : {})
  });
  return { ...clocked, app };
}

test('L-13: an out-of-range candidate count is rejected predictably instead of clamped', async () => {
  await withDatabase(async (db) => {
    const { app, config, setCandidates } = evaluateApp({ db });
    assert.equal(config.api.evaluateMaxCandidates, 20);

    for (const limit of [0, -1, 21, 100, 2.5, 'abc', [], 1_000]) {
      const response = await withOperator(request(app).post('/api/intelligence/evaluate')).send({ limit });
      assert.equal(response.status, 400, `limit=${JSON.stringify(limit)} was not rejected`);
      assert.equal(response.body.error, 'invalid_limit');
      assert.deepEqual(response.body.allowed, { min: 1, max: 20 });
      assert.equal(response.body.liveTradingEnabled, false);
    }

    // A missing limit falls back to the default of three rather than the maximum.
    setCandidates([
      makeCandidate({ tokenAddress: TOKEN_ADDRESS }),
      makeCandidate({ tokenAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }),
      makeCandidate({ tokenAddress: 'So11111111111111111111111111111111111111113' }),
      makeCandidate({ tokenAddress: 'So11111111111111111111111111111111111111114' })
    ]);
    const fallback = await withOperator(request(app).post('/api/intelligence/evaluate')).send({});
    assert.equal(fallback.status, 200);
    assert.equal(fallback.body.evaluatedCount, 3);
  });
});

test('L-13: a concurrent evaluate request is refused without queueing', async () => {
  await withDatabase(async (db) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const heuristic = createHeuristicProvider({});
    const blockingProvider = {
      name: 'blocking-test',
      model: 'blocking-test',
      enabled: true,
      decide: async (input) => {
        await gate;
        return heuristic.decide(input);
      }
    };
    const guard = createRequestGuard({ minIntervalMs: 0, maxConcurrent: 1 });
    const { app } = evaluateApp({ db, extra: { provider: blockingProvider }, guard });

    const inFlight = withOperator(request(app).post('/api/intelligence/evaluate')).send({ limit: 1 }).then((response) => response);
    await waitFor(() => guard.getState().inFlight === 1, 'the first request to occupy the guard');

    const concurrent = await withOperator(request(app).post('/api/intelligence/evaluate')).send({ limit: 1 });
    assert.equal(concurrent.status, 429);
    assert.equal(concurrent.body.error, 'concurrency_limited');
    assert.equal(concurrent.body.liveTradingEnabled, false);
    assert.ok(Number(concurrent.headers['retry-after']) >= 1);

    release();
    const first = await inFlight;
    assert.equal(first.status, 200);
    assert.equal(first.body.evaluatedCount, 1);
    assert.equal(guard.getState().inFlight, 0);
  });
});

test('L-13: repeated evaluate requests are rate limited with a machine-readable retry hint', async () => {
  await withDatabase(async (db) => {
    let clock = 1_000;
    const guard = createRequestGuard({ minIntervalMs: 5_000, maxConcurrent: 1, now: () => clock });
    const { app } = evaluateApp({ db, guard });

    const first = await withOperator(request(app).post('/api/intelligence/evaluate')).send({ limit: 1 });
    assert.equal(first.status, 200);

    const blocked = await withOperator(request(app).post('/api/intelligence/evaluate')).send({ limit: 1 });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error, 'rate_limited');
    assert.equal(blocked.body.retryAfterMs, 5_000);
    assert.equal(blocked.headers['retry-after'], '5');

    // Forward the injected clock past the interval and the endpoint serves the request again.
    clock += 5_000;
    const allowed = await withOperator(request(app).post('/api/intelligence/evaluate')).send({ limit: 1 });
    assert.equal(allowed.status, 200);
  });
});

test('L-13: an over-budget request returns a machine-readable timeout with a partial result', async () => {
  await withDatabase(async (db) => {
    const candidates = [
      makeCandidate({ tokenAddress: TOKEN_ADDRESS }),
      makeCandidate({ tokenAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }),
      makeCandidate({ tokenAddress: 'So11111111111111111111111111111111111111113' })
    ];
    let budgetClockMs = 1_000_000;
    const budgetClock = () => {
      const current = budgetClockMs;
      budgetClockMs += 50;
      return current;
    };
    let scansTriggered = 0;
    const config = createConfig(operatorConfig({
      TRYN_SYSTEM_MODE: 'PAPER',
      TRYN_LOG_LEVEL: 'error',
      TRYN_API_EVALUATE_BUDGET_MS: '10',
      TRYN_PAPER_PRICE_MAX_AGE_MS: '3600000'
    }));
    assert.equal(config.api.evaluateBudgetMs, 10);

    const pipeline = createIntelligencePipeline({
      config,
      db,
      allowUnverifiedOperationalState: true,
      budgetClock,
      marketIntelligence: {
        scan: async () => { scansTriggered += 1; throw new Error('the evaluate endpoint must never start a scan'); },
        getLatestScan: () => ({ status: 'ok', scannedAt: iso(), candidates })
      }
    });
    const app = createApp({ ...config, db, intelligencePipeline: pipeline, allowUnverifiedOperationalState: true });

    const response = await withOperator(request(app).post('/api/intelligence/evaluate')).send({ limit: 3 });
    assert.equal(response.status, 504);
    assert.equal(response.body.error, 'evaluate_timeout');
    assert.equal(response.body.budgetMs, 10);
    assert.equal(response.body.evaluatedCount, 1);
    assert.equal(response.body.skippedCount, 2);
    assert.equal(response.body.evaluations.length, 1);
    assert.equal(response.body.liveTradingEnabled, false);
    assert.equal(scansTriggered, 0);

    // A zero budget stops after the first candidate instead of reporting a false success.
    const zeroBudgetConfig = createConfig(operatorConfig({
      TRYN_SYSTEM_MODE: 'PAPER',
      TRYN_LOG_LEVEL: 'error',
      TRYN_API_EVALUATE_BUDGET_MS: '0',
      TRYN_PAPER_PRICE_MAX_AGE_MS: '3600000'
    }));
    const zeroApp = createApp({
      ...zeroBudgetConfig,
      db,
      allowUnverifiedOperationalState: true,
      intelligencePipeline: createIntelligencePipeline({
        config: zeroBudgetConfig,
        db,
        allowUnverifiedOperationalState: true,
        budgetClock: () => 1_000_000,
        marketIntelligence: { getLatestScan: () => ({ status: 'ok', scannedAt: iso(), candidates }) }
      })
    });
    const zeroResponse = await withOperator(request(zeroApp).post('/api/intelligence/evaluate')).send({ limit: 3 });
    assert.equal(zeroResponse.status, 504);
    assert.equal(zeroResponse.body.error, 'evaluate_timeout');
    assert.equal(zeroResponse.body.evaluatedCount, 1);
  });
});

test('L-13: the evaluate protections are published in the status payload', async () => {
  await withDatabase(async (db) => {
    const { app } = evaluateApp({ db });
    const status = await request(app).get('/api/intelligence/status');

    assert.equal(status.status, 200);
    assert.equal(status.body.liveTradingEnabled, false);
    assert.equal(status.body.requestProtection.evaluateBudgetMs, 15_000);
    assert.equal(status.body.requestProtection.evaluateMaxCandidates, 20);
    assert.equal(status.body.requestProtection.evaluateMaxConcurrent, 1);
    assert.equal(status.body.exitExecution.unknownDepthFallbackBps, DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS);
    assert.equal(status.body.exitExecution.requireExitLiquidity, false);
    assert.equal(status.body.outcomeMetrics.net, 'netReturnPct');
    assert.equal(status.body.outcomeMetrics.gross, 'grossReturnPct');
  });
});

// ---------------------------------------------------------------------------
// L-14 risk-gate encapsulation
// ---------------------------------------------------------------------------

test('L-14: a position manager without a risk gate cannot open a position at all', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db, maxAgeMs: 3_600_000 });
    const manager = createPositionManager({ db, priceSource });
    const attempt = openTestPosition(manager);

    assert.equal(attempt.opened, false);
    assert.equal(attempt.reason, 'risk_gate_unavailable');
    assert.equal(manager.getOpenPositions().length, 0);
    assert.equal(manager.getFills(1).length, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_positions').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_fills').get().n, 0);
    assert.equal(manager.account.availableCashUsd(), 1_000);
  });
});

test('Phase 9: direct manager entries reject malformed and ineligible market candidates before writes', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db, maxAgeMs: 3_600_000 });
    const manager = createPositionManager({ db, priceSource, riskGate: riskGateFor() });
    const at = Date.now();
    const base = makeCandidate({ observedAt: new Date(at).toISOString() });
    const entryObservation = observationFor(TOKEN_ADDRESS, base.market.priceUsd, at, base.market.liquidityUsd);
    const vector = extractFeatures(base, { now: at });
    const variants = [
      ['token_mismatch', (candidate) => { candidate.token.address = OTHER_TOKEN_ADDRESS; }],
      ['invalid_token_address', (candidate) => { candidate.token.address = 'not-a-solana-address'; }],
      ['missing_pair_address', (candidate) => { candidate.pair.address = null; }],
      ['missing_provider', (candidate) => { candidate.provider.source = ''; }],
      ['stale_provider_time', (candidate) => { candidate.timestamps.providerFetchedAt = new Date(at - 3_600_001).toISOString(); }],
      ['future_observation_time', (candidate) => { candidate.timestamps.observedAt = new Date(at + 1).toISOString(); }],
      ['degraded_quality', (candidate) => { candidate.dataQuality.status = 'degraded'; }],
      ['stale_cache', (candidate) => { candidate.provider.cacheState = 'stale'; }],
      ['filter_bypass', (candidate) => { candidate.filter.passed = true; candidate.market.liquidityUsd = 1; }],
      ['missing_required_metric', (candidate) => { candidate.market.volume.h1 = null; }],
      ['incomplete_quality_score', (candidate) => { candidate.dataQuality.completeness = 50; }],
      ['missing_feature', (candidate) => { candidate.market.priceChange.m5 = null; }]
    ];

    for (const [name, mutate] of variants) {
      const candidate = structuredClone(base);
      mutate(candidate);
      const attempt = manager.openPosition({
        decision: decisionFixture(), candidate, vector, entryObservation, at
      });
      assert.equal(attempt.opened, false, name);
      assert.equal(attempt.reason, 'market_candidate_ineligible', name);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_positions').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_orders').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_fills').get().n, 0);
    assert.equal(manager.account.availableCashUsd(), 1_000);
  });
});

test('L-14: the manager refuses an entry the risk gate rejects', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db, maxAgeMs: 3_600_000 });
    const blocked = createPositionManager({
      db,
      priceSource,
      riskGate: createRiskEngine({ systemMode: 'PAPER', killSwitch: true })
    });
    const candidate = makeCandidate();
    const at = Date.now();
    const entryObservation = observationFor(TOKEN_ADDRESS, candidate.market.priceUsd, at, candidate.market.liquidityUsd);
    const attempt = blocked.openPosition({ decision: decisionFixture(), candidate, vector: extractFeatures(candidate, { now: at }), entryObservation, at });
    assert.equal(attempt.opened, false);
    assert.equal(attempt.reason, 'risk_rejected');
    assert.equal(attempt.assessment.allowed, false);
    assert.equal(attempt.assessment.executable, false);
    assert.ok(attempt.assessment.reasons.some((reason) => reason.code === 'kill_switch'));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_positions').get().n, 0);

    // The refusal above is the gate: the identical input opens once the gate permits it.
    const permitted = createPositionManager({ db, priceSource, riskGate: riskGateFor() });
    const opened = permitted.openPosition({ decision: decisionFixture(), candidate, vector: extractFeatures(candidate, { now: at }), entryObservation, at });
    assert.equal(opened.opened, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_positions').get().n, 1);
  });
});

test('L-14: the pipeline exports a read-only position view with no opening path', async () => {
  await withDatabase((db) => {
    const { pipeline } = clockedPipeline({ db });
    const view = pipeline.positions;

    assert.equal(Object.isFrozen(view), true);
    for (const forbidden of ['openPosition', 'closePosition', 'markToMarket', 'portfolio', 'readonly']) {
      assert.equal(typeof view[forbidden], 'undefined', `the exported handle must not expose ${forbidden}()`);
    }
    for (const allowed of [
      'getPosition',
      'getOpenPositions',
      'listPositions',
      'getFills',
      'exposureUsd',
      'dailyRealizedLossUsd',
      'hasOpenPosition',
      'equityUsd',
      'account'
    ]) {
      assert.notEqual(typeof view[allowed], 'undefined', `the exported handle must still expose ${allowed}`);
    }

    // The exposed account keeps its read methods but loses every balance-moving path.
    assert.equal(Object.isFrozen(view.account), true);
    for (const forbidden of ['debit', 'credit', 'ensureInitialized']) {
      assert.equal(typeof view.account[forbidden], 'undefined', `the exported account must not expose ${forbidden}()`);
    }
    assert.equal(typeof view.account.getBalance, 'function');
    assert.equal(view.account.availableCashUsd(), 1_000);

    // A bypass attempt through the exported handle is a TypeError, not a position.
    assert.throws(() => pipeline.positions.openPosition({ decision: decisionFixture() }), TypeError);
    assert.throws(() => pipeline.positions.account.credit({ amountUsd: 1_000 }), TypeError);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_positions').get().n, 0);
    assert.equal(pipeline.positions.account.availableCashUsd(), 1_000);
  });
});

test('L-14: the pipeline opens only through its own gate and account checks', async () => {
  await withDatabase(async (db) => {
    const { pipeline } = clockedPipeline({ db });
    const vector = extractFeatures(makeCandidate());

    // A size above the configured limit is refused by the gate itself.
    const oversized = pipeline.risk.assess({
      decision: decisionFixture({ proposedPositionSizeUsd: 100_000 }),
      vector,
      slippageBps: 152,
      estimatedDebitUsd: 100_000
    });
    assert.equal(oversized.allowed, false);
    assert.ok(oversized.reasons.some((reason) => reason.code === 'position_size'));

    // The configured path goes through the gate and lands in the simulated account.
    const bought = await pipeline.evaluateLatestScan({ limit: 1 });
    assert.equal(bought.evaluations[0].execution.executed, true, JSON.stringify(bought.evaluations[0].execution));
    const position = bought.evaluations[0].execution.position;
    assert.equal(pipeline.positions.getPosition(position.id).status, 'open');
    assert.ok(pipeline.positions.account.availableCashUsd() < 1_000);
    assert.equal(pipeline.positions.exposureUsd(), position.sizeUsd);
  });
});

// ---------------------------------------------------------------------------
// Configuration for the new hardening controls
// ---------------------------------------------------------------------------

test('configuration exposes and validates the hardening controls', () => {
  const defaults = createConfig({ TRYN_SYSTEM_MODE: 'PAPER' });
  assert.equal(defaults.paper.unknownDepthFallbackBps, DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS);
  assert.equal(defaults.paper.requireExitLiquidity, false);
  assert.equal(defaults.paper.outcomeMaxGraceMs, DEFAULT_MAX_GRACE_MS);
  assert.equal(defaults.api.evaluateBudgetMs, 15_000);
  assert.equal(defaults.api.evaluateMinIntervalMs, 1_000);
  assert.equal(defaults.api.evaluateMaxConcurrent, 1);
  assert.equal(defaults.api.evaluateMaxCandidates, 20);
  assert.equal(defaults.publicConfig.liveTradingEnabled, false);

  const configured = createConfig({
    TRYN_PAPER_REQUIRE_EXIT_LIQUIDITY: 'true',
    TRYN_PAPER_UNKNOWN_DEPTH_FALLBACK_BPS: '400',
    TRYN_PAPER_OUTCOME_MAX_GRACE_MS: '45000',
    TRYN_API_EVALUATE_BUDGET_MS: '2500',
    TRYN_API_EVALUATE_MAX_CANDIDATES: '5'
  });
  assert.equal(configured.paper.requireExitLiquidity, true);
  assert.equal(configured.paper.unknownDepthFallbackBps, 400);
  assert.equal(configured.paper.outcomeMaxGraceMs, 45_000);
  assert.equal(configured.api.evaluateBudgetMs, 2_500);
  assert.equal(configured.api.evaluateMaxCandidates, 5);

  // Invalid values are rejected at startup rather than silently defaulted.
  assert.throws(() => createConfig({ TRYN_API_EVALUATE_BUDGET_MS: 'soon' }), /TRYN_API_EVALUATE_BUDGET_MS/);
  assert.throws(() => createConfig({ TRYN_API_EVALUATE_MIN_INTERVAL_MS: '-1' }), /TRYN_API_EVALUATE_MIN_INTERVAL_MS/);
  assert.throws(() => createConfig({ TRYN_API_EVALUATE_MAX_CANDIDATES: '21' }), /TRYN_API_EVALUATE_MAX_CANDIDATES/);
  assert.throws(() => createConfig({ TRYN_PAPER_OUTCOME_MAX_GRACE_MS: '10' }), /TRYN_PAPER_OUTCOME_MAX_GRACE_MS/);
  assert.throws(() => createConfig({ TRYN_PAPER_UNKNOWN_DEPTH_FALLBACK_BPS: '99999' }), /TRYN_PAPER_UNKNOWN_DEPTH_FALLBACK_BPS/);
});
