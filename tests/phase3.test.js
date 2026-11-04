const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createConfig } = require('../backend/config');
const { initializeDatabase } = require('../backend/db');
const { createApp } = require('../backend/app');
const {
  extractFeatures,
  FEATURE_KEYS,
  createHeuristicProvider,
  createHttpDecisionProvider,
  createDecisionService,
  normalizeDecision,
  createRiskEngine,
  DEFAULT_RISK_LIMITS,
  createPositionManager,
  createTradeJournal,
  createIntelligencePipeline,
  quoteSlippageBps,
  simulateFill,
  recordOutcomes,
  planOutcomes,
  getOutcomes,
  OUTCOME_CHECKPOINTS_MINUTES,
  createPriceSource
} = require('../backend/intelligence');
const { parseDecisionText } = require('../backend/intelligence/decision-schema');
const { createHeuristicProvider: heuristicFromProviders } = require('../backend/intelligence/providers');
const { operatorConfig, withOperator } = require('./helpers/operator');
const { createVerifiedRiskStore } = require('./helpers/risk');

const TOKEN_ADDRESS = 'So11111111111111111111111111111111111111112';
const PAIR_ADDRESS = '11111111111111111111111111111111';

function iso(offsetMs = 0) {
  return new Date(Date.now() + offsetMs).toISOString();
}

function makeCandidate({
  priceUsd = 1,
  liquidityUsd = 120_000,
  volume1hUsd = 90_000,
  volume5mUsd = 5_000,
  buys = 60,
  sells = 40,
  priceChange1hPct = 6,
  priceChange5mPct = 1,
  ageMinutes = 10,
  qualityStatus = 'good',
  completeness = 100,
  issues = [],
  anomalies = [],
  rankingScore = 70,
  tokenAddress = TOKEN_ADDRESS,
  symbol = 'TEST'
} = {}) {
  const observedAt = iso();
  return {
    token: { address: tokenAddress, symbol, name: 'Test Token' },
    pair: { address: PAIR_ADDRESS, chain: 'solana', dex: 'raydium', quoteToken: null, url: null },
    market: {
      priceUsd,
      priceNative: 0.01,
      priceChange: { m5: priceChange5mPct, h1: priceChange1hPct, h6: 10, h24: 20 },
      liquidityUsd,
      marketCapUsd: 900_000,
      fdvUsd: 950_000,
      volume: { m5: volume5mUsd, h1: volume1hUsd, h6: 200_000, h24: 500_000 },
      transactions: {
        m5: { buys, sells, total: buys + sells },
        h1: { buys: 300, sells: 200, total: 500 },
        h6: { buys: 900, sells: 800, total: 1_700 },
        h24: { buys: 3_000, sells: 2_900, total: 5_900 }
      }
    },
    pool: { baseAmount: null, quoteAmount: null },
    timestamps: {
      pairCreatedAt: iso(-ageMinutes * 60_000),
      providerFetchedAt: observedAt,
      observedAt,
      ageMinutes
    },
    provider: { source: 'dexscreener', cacheState: 'fresh' },
    dataQuality: { status: qualityStatus, completeness, freshnessMs: 0, issues },
    enrichment: null,
    anomalies,
    filter: { status: 'passed', passed: true, reasons: [] },
    ranking: { score: rankingScore, label: 'market_intelligence_score', factors: {}, unavailableFactors: [], anomalyPenalty: 0 }
  };
}

function decisionFixture(overrides = {}) {
  return {
    decision: 'BUY',
    confidence: 0.8,
    rationale: 'Deterministic test decision.',
    supportingSignals: [{ label: 'liquidityUsd', value: 120_000 }],
    timeframeMinutes: 15,
    invalidationConditions: ['stale_market_data'],
    proposedEntry: 1,
    proposedStop: 0.75,
    proposedTargets: [1.5, 2],
    proposedPositionSizeUsd: 25,
    timestamp: iso(),
    provider: 'test',
    model: 'test-model',
    ...overrides
  };
}

const EMPTY_PORTFOLIO = {
  openPositions: () => [],
  exposureUsd: () => 0,
  dailyRealizedLossUsd: () => 0,
  hasOpenPosition: () => false
};

function fakeMarketIntelligence(candidates) {
  return { getLatestScan: () => ({ status: 'ok', scannedAt: iso(), candidates }) };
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
 * A real risk engine for manager-level tests.
 *
 * Position opening is only reachable through the risk gate (L-14), so these tests supply one
 * instead of weakening the requirement.
 */
/** Unit engines still need a verified kill-switch store: no store is fail-closed by design. */
function testEngine(options = {}) {
  return createRiskEngine({ systemMode: 'PAPER', store: createVerifiedRiskStore(), ...options });
}

function riskGateFor(limits = {}) {
  return testEngine({ limits: { ...DEFAULT_RISK_LIMITS, ...limits } });
}

function openTestPosition(manager, { candidate = makeCandidate(), decision = decisionFixture() } = {}) {
  const at = Date.now();
  const observedAt = new Date(at).toISOString();
  const eligibleCandidate = { ...candidate, timestamps: { ...candidate.timestamps, providerFetchedAt: observedAt, observedAt } };
  return manager.openPosition({
    decision,
    candidate: eligibleCandidate,
    vector: extractFeatures(eligibleCandidate, { now: at }),
    entryObservation: {
      tokenAddress: eligibleCandidate.token.address,
      priceUsd: eligibleCandidate.market.priceUsd,
      liquidityUsd: eligibleCandidate.market.liquidityUsd,
      observedAt,
      providerFetchedAt: observedAt,
      qualityStatus: 'good',
      cacheState: 'fresh',
      provenance: 'phase3_deterministic_fixture',
      source: 'phase3_deterministic_fixture'
    },
    at
  });
}

// ---------------------------------------------------------------------------
// Feature layer
// ---------------------------------------------------------------------------

test('feature extraction keeps unavailable metrics null instead of inventing data', () => {
  const vector = extractFeatures(makeCandidate());
  assert.equal(vector.features.liquidityUsd, 120_000);
  assert.equal(vector.features.volume1hUsd, 90_000);
  assert.equal(vector.features.transactions5mTotal, 100);
  assert.equal(vector.features.buyRatio, 0.6);
  assert.equal(vector.missingFeatures.length, 0);
  assert.equal(vector.stale, false);

  const partial = makeCandidate();
  delete partial.market.volume.m5;
  delete partial.market.priceChange.h1;
  const partialVector = extractFeatures(partial);
  assert.equal(partialVector.features.volume5mUsd, null);
  assert.equal(partialVector.features.priceChange1hPct, null);
  assert.ok(partialVector.missingFeatures.includes('volume5mUsd'));
  assert.ok(partialVector.missingFeatures.includes('priceChange1hPct'));
  assert.ok(FEATURE_KEYS.every((key) => key in partialVector.features));

  assert.throws(() => extractFeatures(null), /normalized market candidate/i);
});

test('feature extraction flags stale data and critical anomalies', () => {
  const stale = extractFeatures(makeCandidate({ qualityStatus: 'stale' }));
  assert.equal(stale.stale, true);

  const noTimestamp = makeCandidate();
  noTimestamp.timestamps.observedAt = 'not-a-date';
  noTimestamp.dataQuality.freshnessMs = null;
  const unknown = extractFeatures(noTimestamp);
  assert.equal(unknown.freshnessMs, null);
  assert.equal(unknown.stale, false);

  const anomalous = extractFeatures(makeCandidate({
    anomalies: [
      { code: 'sudden_liquidity_collapse', severity: 'critical', metric: 'liquidityUsd', value: 1, baseline: 100, detectedAt: iso() },
      { code: 'extreme_volume_spike', severity: 'warning', metric: 'volume.h1', value: 1, baseline: 1, detectedAt: iso() }
    ]
  }));
  assert.deepEqual(anomalous.criticalAnomalies, ['sudden_liquidity_collapse']);
  assert.equal(anomalous.features.anomalyPenalty, 20);
});

// ---------------------------------------------------------------------------
// Decision schema
// ---------------------------------------------------------------------------

test('decision schema rejects malformed AI output', () => {
  assert.equal(normalizeDecision(null).ok, false);
  assert.deepEqual(parseDecisionText('{not json').errors, ['invalid_json']);
  assert.ok(normalizeDecision(decisionFixture({ decision: 'MOON' })).errors.includes('unsupported_decision'));
  assert.ok(normalizeDecision(decisionFixture({ confidence: 1.5 })).errors.includes('invalid_confidence'));
  assert.ok(normalizeDecision(decisionFixture({ rationale: '   ' })).errors.includes('missing_rationale'));
  assert.ok(normalizeDecision(decisionFixture({ timestamp: 'yesterday' })).errors.includes('invalid_timestamp'));
  assert.ok(normalizeDecision(decisionFixture({ proposedStop: 2 })).errors.includes('invalid_stop_above_entry'));
  assert.ok(normalizeDecision(decisionFixture({ proposedTargets: [0.5] })).errors.includes('invalid_target_below_entry'));
  assert.ok(normalizeDecision(decisionFixture({ proposedTargets: [] })).errors.includes('missing_proposed_targets'));
  assert.ok(normalizeDecision(decisionFixture({ proposedPositionSizeUsd: null })).errors.includes('missing_proposed_position_size'));
});

test('decision schema accepts a complete plan and normalizes optional fields', () => {
  const result = normalizeDecision(decisionFixture());
  assert.equal(result.ok, true);
  assert.equal(result.decision.decision, 'BUY');
  assert.equal(result.decision.confidence, 0.8);
  assert.equal(result.decision.proposedEntry, 1);
  assert.deepEqual(result.decision.proposedTargets, [1.5, 2]);
  assert.equal(result.decision.timeframeMinutes, 15);
  assert.ok(Array.isArray(result.decision.invalidationConditions));

  const wait = normalizeDecision({ decision: 'WAIT', confidence: 0.4, rationale: 'No entry conditions met.' });
  assert.equal(wait.ok, true);
  assert.equal(wait.decision.proposedEntry, null);
  assert.deepEqual(wait.decision.proposedTargets, []);
  assert.equal(wait.decision.timeframeMinutes, null);
});

// ---------------------------------------------------------------------------
// Decision providers
// ---------------------------------------------------------------------------

test('heuristic provider produces a deterministic, explainable BUY plan', async () => {
  const provider = createHeuristicProvider();
  const candidate = makeCandidate();
  const vector = extractFeatures(candidate);

  const first = await provider.decide({ vector, candidate });
  const second = await provider.decide({ vector, candidate });
  assert.deepEqual(first, second);

  const normalized = normalizeDecision(first);
  assert.equal(normalized.ok, true);
  assert.equal(normalized.decision.decision, 'BUY');
  assert.ok(normalized.decision.confidence >= 0.6 && normalized.decision.confidence <= 0.95);
  assert.ok(normalized.decision.proposedStop < normalized.decision.proposedEntry);
  assert.ok(normalized.decision.proposedTargets.every((target) => target > normalized.decision.proposedEntry));
  assert.equal(normalized.decision.proposedPositionSizeUsd, 25);

  const exported = heuristicFromProviders();
  assert.deepEqual(await exported.decide({ vector, candidate }), first);
});

test('heuristic provider refuses stale data and waits on incomplete data', async () => {
  const provider = createHeuristicProvider();

  const staleCandidate = makeCandidate({ qualityStatus: 'stale' });
  const staleDecision = await provider.decide({ vector: extractFeatures(staleCandidate), candidate: staleCandidate });
  assert.equal(staleDecision.decision, 'REJECT');

  const thinCandidate = makeCandidate({ liquidityUsd: 1_000 });
  const thinDecision = await provider.decide({ vector: extractFeatures(thinCandidate), candidate: thinCandidate });
  assert.equal(thinDecision.decision, 'REJECT');

  const incomplete = makeCandidate();
  delete incomplete.market.volume.h1;
  const incompleteDecision = await provider.decide({ vector: extractFeatures(incomplete), candidate: incomplete });
  assert.equal(incompleteDecision.decision, 'WAIT');

  const flat = makeCandidate({ priceChange1hPct: 0.2, buys: 50, sells: 50 });
  const flatDecision = await provider.decide({ vector: extractFeatures(flat), candidate: flat });
  assert.equal(flatDecision.decision, 'WAIT');
});

test('decision service fails closed on provider errors, timeouts and malformed output', async () => {
  const vector = extractFeatures(makeCandidate());
  const candidate = makeCandidate();

  const throwing = createDecisionService({
    provider: { name: 'test', model: 'test', enabled: true, decide: async () => { throw Object.assign(new Error('boom'), { code: 'decision_provider_timeout' }); } }
  });
  const timeoutResult = await throwing.decide({ vector, candidate });
  assert.equal(timeoutResult.ok, false);
  assert.equal(timeoutResult.fallback, true);
  assert.equal(timeoutResult.decision.decision, 'WAIT');
  assert.equal(timeoutResult.decision.confidence, 0);
  assert.deepEqual(timeoutResult.errors, ['decision_provider_timeout']);

  const malformed = createDecisionService({
    provider: { name: 'test', model: 'test', enabled: true, decide: async () => ({ decision: 'BUY', confidence: 5 }) }
  });
  const malformedResult = await malformed.decide({ vector, candidate });
  assert.equal(malformedResult.ok, false);
  assert.equal(malformedResult.decision.decision, 'WAIT');

  const disabled = createDecisionService({
    provider: createHttpDecisionProvider({ apiUrl: '', fetchImpl: async () => { throw new Error('must not be called'); } })
  });
  const disabledResult = await disabled.decide({ vector, candidate });
  assert.equal(disabledResult.fallback, true);
  assert.deepEqual(disabledResult.errors, ['decision_provider_not_configured']);
});

test('http decision provider uses injected fetch and never leaks credentials in errors', async () => {
  const vector = extractFeatures(makeCandidate());
  const candidate = makeCandidate();

  const calls = [];
  const okProvider = createHttpDecisionProvider({
    apiUrl: 'https://model.invalid/v1/decide',
    apiKey: 'secret-key-value',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { status: 200, text: async () => JSON.stringify(decisionFixture()) };
    }
  });
  const service = createDecisionService({ provider: okProvider });
  const result = await service.decide({ vector, candidate });
  assert.equal(result.ok, true);
  assert.equal(result.decision.decision, 'BUY');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer secret-key-value');
  assert.ok(!JSON.stringify(calls[0].options.body).includes('secret-key-value'));

  for (const fetchImpl of [
    async () => ({ status: 500, text: async () => 'server error' }),
    async () => ({ status: 200, text: async () => 'not json' }),
    async () => { throw new Error('network down'); }
  ]) {
    const provider = createHttpDecisionProvider({ apiUrl: 'https://model.invalid/v1/decide', apiKey: 'secret-key-value', fetchImpl });
    const failed = await createDecisionService({ provider }).decide({ vector, candidate });
    assert.equal(failed.ok, false);
    assert.equal(failed.decision.decision, 'WAIT');
    assert.ok(failed.errors[0].startsWith('decision_provider_'));
    assert.ok(!JSON.stringify(failed).includes('secret-key-value'));
  }
});

// ---------------------------------------------------------------------------
// Risk engine
// ---------------------------------------------------------------------------

function riskInput(overrides = {}) {
  const candidate = overrides.candidate ?? makeCandidate();
  return {
    vector: overrides.vector ?? extractFeatures(candidate),
    decision: 'decision' in overrides ? overrides.decision : decisionFixture(),
    slippageBps: overrides.slippageBps ?? 100
  };
}

function portfolioStub(overrides = {}) {
  return { ...EMPTY_PORTFOLIO, ...overrides };
}

test('risk engine allows a compliant paper proposal and records its checks', () => {
  const engine = testEngine({ systemMode: 'PAPER' });
  const assessment = engine.assess(riskInput());
  assert.equal(assessment.allowed, true);
  assert.equal(assessment.executable, true);
  assert.equal(assessment.action, 'allow');
  assert.equal(assessment.failClosed, false);
  assert.deepEqual(assessment.reasons, []);
  assert.ok(assessment.checks.length >= 14);
  assert.ok(assessment.checks.every((check) => typeof check.code === 'string' && typeof check.passed === 'boolean'));
});

const riskRejectionCases = [
  ['system mode OFF blocks every action', { engine: { systemMode: 'OFF' } }, 'system_off'],
  ['invalid AI decision fails closed', { input: { decision: null } }, 'invalid_ai_decision'],
  ['position size above the limit', { input: { decision: decisionFixture({ proposedPositionSizeUsd: 500 }) } }, 'position_size'],
  ['confidence below the minimum', { input: { decision: decisionFixture({ confidence: 0.2 }) } }, 'ai_confidence'],
  ['liquidity below the minimum', { input: { candidate: makeCandidate({ liquidityUsd: 5_000 }) } }, 'minimum_liquidity'],
  ['stale market data', { input: { vector: { ...extractFeatures(makeCandidate()), stale: true } } }, 'stale_market_data'],
  ['unknown data freshness', { input: { vector: { ...extractFeatures(makeCandidate()), freshnessMs: null } } }, 'data_freshness'],
  ['critical anomaly', { input: { vector: { ...extractFeatures(makeCandidate()), criticalAnomalies: ['sudden_liquidity_collapse'] } } }, 'critical_anomaly'],
  ['stop distance implying excessive trade loss', { input: { decision: decisionFixture({ proposedPositionSizeUsd: 50, proposedStop: 0.1 }) } }, 'trade_loss_limit'],
  ['slippage above the ceiling', { input: { slippageBps: 900 } }, 'max_slippage']
];

for (const [name, options, expectedReason] of riskRejectionCases) {
  test(`risk engine rejects: ${name}`, () => {
    const engine = testEngine({ systemMode: 'PAPER', ...(options.engine ?? {}) });
    const assessment = engine.assess(riskInput(options.input ?? {}));
    assert.equal(assessment.allowed, false);
    assert.equal(assessment.executable, false);
    assert.equal(assessment.failClosed, true);
    assert.ok(
      assessment.reasons.some((reason) => reason.code === expectedReason),
      `expected ${expectedReason}, received ${assessment.reasons.map((reason) => reason.code).join(',')}`
    );
  });
}

test('risk engine enforces portfolio exposure, position count, daily loss and duplicate rules', () => {
  const exposureEngine = testEngine({
    systemMode: 'PAPER',
    portfolio: portfolioStub({ exposureUsd: () => DEFAULT_RISK_LIMITS.maxPortfolioExposureUsd - 1 })
  });
  assert.ok(exposureEngine.assess(riskInput()).reasons.some((reason) => reason.code === 'portfolio_exposure'));

  const countEngine = testEngine({
    systemMode: 'PAPER',
    portfolio: portfolioStub({ openPositions: () => new Array(DEFAULT_RISK_LIMITS.maxOpenPositions).fill({ id: 1 }) })
  });
  assert.ok(countEngine.assess(riskInput()).reasons.some((reason) => reason.code === 'max_open_positions'));

  const lossEngine = testEngine({
    systemMode: 'PAPER',
    portfolio: portfolioStub({ dailyRealizedLossUsd: () => DEFAULT_RISK_LIMITS.maxDailyLossUsd })
  });
  assert.ok(lossEngine.assess(riskInput()).reasons.some((reason) => reason.code === 'daily_loss_limit'));

  const duplicatePositionEngine = testEngine({
    systemMode: 'PAPER',
    portfolio: portfolioStub({ hasOpenPosition: (tokenAddress) => tokenAddress === TOKEN_ADDRESS })
  });
  assert.ok(duplicatePositionEngine.assess(riskInput()).reasons.some((reason) => reason.code === 'duplicate_signal'));

  const duplicateSignalEngine = testEngine({ systemMode: 'PAPER' });
  duplicateSignalEngine.registerSignal({ tokenAddress: TOKEN_ADDRESS });
  assert.ok(duplicateSignalEngine.assess(riskInput()).reasons.some((reason) => reason.code === 'duplicate_signal'));
});

test('risk engine enforces the kill switch, loss cooldown and AI-override rejection', () => {
  const killEngine = testEngine({ systemMode: 'PAPER', killSwitch: true });
  const killed = killEngine.assess(riskInput());
  assert.equal(killed.allowed, false);
  assert.ok(killed.reasons.some((reason) => reason.code === 'kill_switch'));

  assert.equal(killEngine.setKillSwitch(false, { reason: 'operator_clear', actor: 'test' }).killSwitch, false);
  assert.equal(killEngine.assess(riskInput()).allowed, true);
  assert.equal(killEngine.setKillSwitch(true, { reason: 'operator_halt', actor: 'test' }).reason, 'operator_halt');

  const cooldownEngine = testEngine({ systemMode: 'PAPER' });
  cooldownEngine.registerLoss({ amountUsd: 12 });
  const cooldown = cooldownEngine.assess(riskInput());
  assert.equal(cooldown.allowed, false);
  assert.ok(cooldown.reasons.some((reason) => reason.code === 'loss_cooldown'));
  assert.ok(cooldownEngine.getState().lastLossAt);

  // A maximally confident AI proposal still cannot override an exceeded hard limit.
  const overrideEngine = testEngine({ systemMode: 'PAPER' });
  const override = overrideEngine.assess(riskInput({
    decision: decisionFixture({ confidence: 0.99, proposedPositionSizeUsd: DEFAULT_RISK_LIMITS.maxPositionSizeUsd + 1 })
  }));
  assert.equal(override.allowed, false);
  assert.ok(override.reasons.some((reason) => reason.code === 'position_size'));
});

test('risk engine treats WAIT/REJECT as non-executable but allowed, and EXIT as risk-reducing', () => {
  const engine = testEngine({ systemMode: 'PAPER' });

  const wait = engine.assess(riskInput({ decision: decisionFixture({ decision: 'WAIT' }) }));
  assert.equal(wait.allowed, true);
  assert.equal(wait.executable, false);
  assert.equal(wait.failClosed, false);

  const reject = engine.assess(riskInput({ decision: decisionFixture({ decision: 'REJECT' }) }));
  assert.equal(reject.executable, false);

  const exit = engine.assess(riskInput({ decision: decisionFixture({ decision: 'EXIT', proposedStop: null, proposedTargets: [] }) }));
  assert.equal(exit.allowed, true);
  assert.equal(exit.executable, true);

  const offExit = testEngine({ systemMode: 'OFF' }).assess(riskInput({ decision: decisionFixture({ decision: 'EXIT' }) }));
  assert.equal(offExit.allowed, false);
});

// ---------------------------------------------------------------------------
// Paper execution and positions
// ---------------------------------------------------------------------------

test('paper fill model applies deterministic slippage and fees', () => {
  const quote = quoteSlippageBps({ sizeUsd: 25, liquidityUsd: 100_000 });
  assert.equal(quote.baseBps, 150);
  assert.equal(quote.impactBps, 3);
  assert.equal(quote.bps, 153);

  const bigger = quoteSlippageBps({ sizeUsd: 2_500, liquidityUsd: 100_000 });
  assert.ok(bigger.bps > quote.bps);
  assert.equal(quoteSlippageBps({ sizeUsd: null, liquidityUsd: null }).bps, 150);

  const fill = simulateFill({ side: 'buy', priceUsd: 1, sizeUsd: 25, liquidityUsd: 100_000 });
  assert.equal(fill.status, 'filled');
  assert.equal(fill.simulated, true);
  assert.equal(fill.slippageBps, 153);
  assert.equal(fill.priceUsd, 1.0153);
  assert.equal(fill.notionalUsd, 25);
  assert.equal(fill.feeUsd, 0.25);
  assert.equal(fill.totalDebitUsd, 25.25);
  assert.ok(Math.abs(fill.quantity - 25 / 1.0153) < 1e-9);

  const sell = simulateFill({ side: 'sell', priceUsd: 1, quantity: fill.quantity, liquidityUsd: null });
  assert.equal(sell.status, 'filled');
  assert.equal(sell.slippageBps, 150);
  assert.equal(sell.priceUsd, 0.985);
  assert.ok(Math.abs(sell.netProceedsUsd - (sell.notionalUsd - sell.feeUsd)) < 1e-9);

  const rejected = simulateFill({ side: 'buy', priceUsd: 1, sizeUsd: 25, liquidityUsd: 10 });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reason, 'slippage_exceeds_limit');

  assert.throws(() => simulateFill({ side: 'buy', priceUsd: 0, sizeUsd: 25 }), /positive reference price/i);
  assert.throws(() => simulateFill({ side: 'hold', priceUsd: 1, sizeUsd: 25 }), /unsupported paper fill side/i);
});

test('paper position manager persists simulated fills, exposure and realized P&L', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db });
    const manager = createPositionManager({ db, priceSource, riskGate: riskGateFor() });
    const decision = decisionFixture();
    const vector = extractFeatures(makeCandidate());
    const observationAt = new Date(Date.now() - 500).toISOString();
    const observation = {
      tokenAddress: TOKEN_ADDRESS,
      priceUsd: 1.5,
      observedAt: observationAt,
      providerFetchedAt: observationAt,
      qualityStatus: 'good',
      cacheState: 'fresh',
      provenance: 'test',
      source: 'test'
    };

    const opened = openTestPosition(manager, { candidate: makeCandidate(), decision });
    assert.equal(opened.opened, true);
    assert.equal(opened.position.status, 'open');
    // Base slippage 150 bps plus pool impact of round(25 / 120000 * 10000) = 2 bps.
    assert.equal(opened.fill.slippageBps, 152);
    assert.equal(opened.position.entryPrice, 1.0152);
    assert.equal(opened.position.sizeUsd, 25);
    assert.equal(opened.position.entryFeeUsd, 0.25);
    assert.equal(opened.position.stopPrice, 0.75);
    assert.equal(manager.getFills(opened.position.id).length, 1);
    assert.equal(manager.getFills(opened.position.id)[0].side, 'buy');
    assert.equal(manager.getFills(opened.position.id)[0].simulated, 1);
    assert.equal(manager.exposureUsd(), 25);
    assert.equal(manager.hasOpenPosition(TOKEN_ADDRESS), true);

    const marked = manager.markToMarket({ tokenAddress: TOKEN_ADDRESS, observation });
    assert.equal(marked.updated, 1);
    assert.ok(marked.positions[0].unrealizedPnlUsd > 0);

    const closed = manager.closePosition(opened.position.id, { observation, reason: 'test_exit' });
    assert.equal(closed.closed, true);
    assert.equal(closed.position.status, 'closed');
    assert.equal(closed.position.exitReason, 'test_exit');
    assert.ok(closed.realizedPnlUsd > 0);
    assert.equal(manager.getFills(opened.position.id).length, 2);
    assert.equal(manager.exposureUsd(), 0);
    assert.equal(manager.hasOpenPosition(TOKEN_ADDRESS), false);
    assert.equal(manager.dailyRealizedLossUsd(), 0);

    const reopened = manager.closePosition(opened.position.id, { observation });
    assert.equal(reopened.closed, false);
    assert.equal(reopened.reason, 'position_not_open');
    assert.equal(manager.closePosition(999).reason, 'position_not_found');
  });
});

test('paper position manager fails closed without a trusted price source', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db });
    const opener = createPositionManager({ db, priceSource, riskGate: riskGateFor() });
    const manager = createPositionManager({ db, riskGate: riskGateFor() });
    const opened = openTestPosition(opener);

    const closed = manager.closePosition(opened.position.id, {
      observation: { tokenAddress: TOKEN_ADDRESS, priceUsd: 1.5, observedAt: iso(), source: 'test' },
      reason: 'no_price_source'
    });
    assert.equal(closed.closed, false);
    assert.equal(closed.reason, 'price_validation_unavailable');
    assert.equal(manager.getPosition(opened.position.id).status, 'open');
    assert.equal(manager.getFills(opened.position.id).length, 1);

    const marked = manager.markToMarket({ positionId: opened.position.id, observation: { priceUsd: 1.5 } });
    assert.equal(marked.updated, 0);
    assert.equal(marked.code, 'price_validation_unavailable');
  });
});

test('losing paper trades are tracked as daily realized loss', async () => {
  await withDatabase((db) => {
    const priceSource = createPriceSource({ db });
    const manager = createPositionManager({ db, priceSource, riskGate: riskGateFor() });
    const opened = openTestPosition(manager);
    const closed = manager.closePosition(opened.position.id, {
      observation: { tokenAddress: TOKEN_ADDRESS, priceUsd: 0.5, observedAt: iso(), providerFetchedAt: iso(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'test', source: 'test' },
      reason: 'stop_loss'
    });

    assert.ok(closed.realizedPnlUsd < 0);
    assert.ok(manager.dailyRealizedLossUsd() > 0);
    assert.equal(manager.listPositions({ status: 'closed' }).length, 1);
    assert.equal(manager.getPosition(opened.position.id).realizedPnlUsd, closed.realizedPnlUsd);
  });
});

// ---------------------------------------------------------------------------
// Outcomes and journal
// ---------------------------------------------------------------------------

test('outcome checkpoints record unavailable data instead of invented prices', () => {
  const opened = iso();
  const openedAt = Date.parse(opened);

  const plan = planOutcomes({ openedAt: opened, at: openedAt });
  assert.deepEqual(plan.map((entry) => entry.minutes), [...OUTCOME_CHECKPOINTS_MINUTES]);
  assert.ok(plan.every((entry) => entry.status === 'not_due'));

  const none = recordOutcomes({ openedAt: opened, entryPrice: 1, observations: [], at: openedAt + 120 * 60_000 });
  assert.equal(none.length, 5);
  assert.ok(none.every((outcome) => outcome.status === 'data_unavailable'));
  assert.ok(none.every((outcome) => outcome.priceUsd === null && outcome.returnPct === null));

  const mixed = recordOutcomes({
    positionId: 7,
    openedAt: opened,
    entryPrice: 1,
    observations: [{ priceUsd: 2, at: iso(61 * 60_000) }],
    at: openedAt + 120 * 60_000
  });
  const sixty = mixed.find((outcome) => outcome.checkpointMinutes === 60);
  assert.equal(sixty.status, 'recorded');
  assert.equal(sixty.priceUsd, 2);
  assert.equal(sixty.returnPct, 100);
  assert.equal(mixed.find((outcome) => outcome.checkpointMinutes === 30).status, 'data_unavailable');

  const early = recordOutcomes({
    openedAt: opened,
    entryPrice: 1,
    observations: [{ priceUsd: 1.1, at: iso(60_000) }],
    at: openedAt + 2 * 60_000
  });
  assert.equal(early.find((outcome) => outcome.checkpointMinutes === 1).status, 'recorded');
  assert.equal(early.find((outcome) => outcome.checkpointMinutes === 5).status, 'not_due');

  assert.throws(() => recordOutcomes({ openedAt: opened, entryPrice: 0 }), /positive entry price/i);
  assert.throws(() => planOutcomes({ openedAt: 'nope' }), /openedAt timestamp/i);
});

test('journal is append-only, validated and queryable', async () => {
  await withDatabase((db) => {
    const journal = createTradeJournal({ db });
    const first = journal.append({ stage: 'features', tokenAddress: TOKEN_ADDRESS, summary: 'features', payload: { ok: true } });
    journal.append({ stage: 'ai_decision', tokenAddress: TOKEN_ADDRESS, summary: 'WAIT', payload: { decision: 'WAIT' } });
    journal.append({ stage: 'system', summary: 'test' });

    assert.equal(first.stage, 'features');
    const recent = journal.getRecent({ limit: 2 });
    assert.equal(recent.length, 2);
    assert.equal(recent[0].stage, 'system');
    assert.equal(journal.getRecent({ stage: 'ai_decision' }).length, 1);
    assert.deepEqual(journal.getRecent({ stage: 'features' })[0].payload, { ok: true });
    assert.throws(() => journal.append({ stage: 'unknown_stage' }), /unsupported journal stage/i);
  });
});

// ---------------------------------------------------------------------------
// Pipeline and API
// ---------------------------------------------------------------------------

test('pipeline runs a complete paper lifecycle and identifies every journal stage', async () => {
  await withDatabase(async (db) => {
    const config = createConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' });
    const scanState = { candidates: [makeCandidate()] };
    const marketIntelligence = { getLatestScan: () => ({ status: 'ok', scannedAt: new Date().toISOString(), candidates: scanState.candidates }) };
    const pipeline = createIntelligencePipeline({
      config,
      db,
      allowUnverifiedOperationalState: true,
      marketIntelligence
    });

    const evaluation = await pipeline.evaluateLatestScan({ limit: 1 });
    assert.equal(evaluation.status, 'ok');
    assert.equal(evaluation.liveTradingEnabled, false);
    assert.equal(evaluation.evaluations.length, 1);

    const first = evaluation.evaluations[0];
    assert.equal(first.decision.decision, 'BUY');
    assert.equal(first.decision.fallback, false);
    assert.equal(first.risk.allowed, true);
    assert.equal(first.execution.executed, true);
    assert.equal(first.execution.action, 'paper_buy');
    assert.equal(first.execution.position.status, 'open');
    assert.equal(first.execution.fill.simulated, true);

    const stages = new Set(pipeline.journal.getRecent({ limit: 50 }).map((entry) => entry.stage));
    for (const stage of ['features', 'ai_decision', 'risk_decision', 'paper_fill', 'position_opened']) {
      assert.ok(stages.has(stage), `journal is missing stage ${stage}`);
    }
    assert.equal(pipeline.getRecentDecisions({ limit: 5 }).length, 1);
    assert.equal(pipeline.getRecentRiskDecisions({ limit: 5 }).length, 1);

    const status = pipeline.getStatus();
    assert.equal(status.phase, 3);
    assert.equal(status.systemMode, 'PAPER');
    assert.equal(status.liveTradingEnabled, false);
    assert.equal(status.paperTradingOnly, true);
    assert.equal(status.openPositions, 1);
    assert.equal(status.exposureUsd, 25);
    assert.equal(status.provider.name, 'heuristic');

    const positionId = first.execution.position.id;
    scanState.candidates = [];
    const exitAt = Date.now();
    pipeline.priceSource.recordObservation({
      tokenAddress: TOKEN_ADDRESS,
      priceUsd: 1.5,
      observedAt: new Date(exitAt - 1_000).toISOString(),
      providerFetchedAt: new Date(exitAt - 1_000).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'test_exit',
      source: 'test_exit'
    });
    const closed = pipeline.closeAtTrustedPrice(positionId, { reason: 'ai_exit', at: exitAt });
    assert.equal(closed.closed, true);
    assert.ok(closed.realizedPnlUsd > 0);
    assert.equal(closed.outcomes.length, 5);
    assert.ok(closed.outcomes.every((outcome) => ['not_due', 'data_unavailable'].includes(outcome.status)));

    const outcomes = getOutcomes(db, positionId);
    assert.equal(outcomes.length, 5);
    assert.ok(outcomes.every((outcome) => outcome.status !== 'recorded'));

    const finalStatus = pipeline.getStatus();
    assert.equal(finalStatus.openPositions, 0);
    assert.equal(finalStatus.exposureUsd, 0);
    const closingStages = new Set(pipeline.journal.getRecent({ limit: 50, stage: 'position_closed' }).map((entry) => entry.stage));
    assert.ok(closingStages.has('position_closed'));

    // Duplicate prevention: the same refreshed candidate cannot be re-entered inside the window.
    scanState.candidates = [makeCandidate({ observedAt: new Date(Date.now()).toISOString() })];
    const repeat = await pipeline.evaluateLatestScan({ limit: 1 });
    assert.equal(repeat.evaluations[0].risk.allowed, false);
    assert.ok(repeat.evaluations[0].risk.reasons.some((reason) => reason.code === 'duplicate_signal'));
    assert.equal(repeat.evaluations[0].execution.executed, false);
    assert.equal(pipeline.getStatus().openPositions, 0);
  });
});

test('pipeline refuses to execute when the kill switch is engaged or mode is OFF', async () => {
  await withDatabase(async (db) => {
    const killedConfig = createConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error', TRYN_RISK_KILL_SWITCH: 'true' });
    const killed = createIntelligencePipeline({
      config: killedConfig,
      db,
      allowUnverifiedOperationalState: true,
      marketIntelligence: fakeMarketIntelligence([makeCandidate()])
    });
    const killedResult = await killed.evaluateLatestScan({ limit: 1 });
    assert.equal(killedResult.evaluations[0].risk.allowed, false);
    assert.equal(killedResult.evaluations[0].execution.executed, false);
    assert.equal(killedResult.evaluations[0].execution.reason, 'risk_rejected');
    assert.ok(killedResult.evaluations[0].execution.reasons.includes('kill_switch'));
    assert.equal(killed.getStatus().openPositions, 0);

    const offConfig = createConfig({ TRYN_SYSTEM_MODE: 'OFF', TRYN_LOG_LEVEL: 'error' });
    const off = createIntelligencePipeline({
      config: offConfig,
      db,
      allowUnverifiedOperationalState: true,
      marketIntelligence: fakeMarketIntelligence([makeCandidate()])
    });
    const offResult = await off.evaluateLatestScan({ limit: 1 });
    assert.equal(offResult.evaluations[0].execution.executed, false);
    assert.ok(offResult.evaluations[0].execution.reasons.includes('system_off'));
    assert.equal(offResult.evaluations[0].risk.failClosed, true);
  });
});

test('pipeline reports unavailable market intelligence instead of inventing a scan', async () => {
  await withDatabase(async (db) => {
    const config = createConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' });
    const withoutMarket = createIntelligencePipeline({ config, db, allowUnverifiedOperationalState: true });
    const unavailable = await withoutMarket.evaluateLatestScan();
    assert.equal(unavailable.status, 'unavailable');
    assert.deepEqual(unavailable.evaluations, []);

    const empty = createIntelligencePipeline({ config, db, allowUnverifiedOperationalState: true, marketIntelligence: { getLatestScan: () => null } });
    const noScan = await empty.evaluateLatestScan();
    assert.equal(noScan.status, 'no_scan');
    assert.equal(noScan.reason, 'scan_not_run');
  });
});

test('phase 3 configuration keeps LIVE disabled and rejects unsafe provider settings', () => {
  assert.throws(() => createConfig({ TRYN_SYSTEM_MODE: 'LIVE' }), /LIVE trading is disabled/i);
  assert.throws(() => createConfig({ TRYN_DECISION_PROVIDER: 'wild' }), /Unsupported TRYN_DECISION_PROVIDER/i);
  assert.throws(() => createConfig({ TRYN_DECISION_PROVIDER: 'http', TRYN_DECISION_API_URL: '' }), /requires TRYN_DECISION_API_URL/i);

  const config = createConfig({ TRYN_SYSTEM_MODE: 'PAPER' });
  assert.equal(config.systemMode, 'PAPER');
  assert.equal(config.publicConfig.liveTradingEnabled, false);
  assert.equal(config.decision.provider, 'heuristic');
  assert.equal(config.risk.maxPositionSizeUsd, DEFAULT_RISK_LIMITS.maxPositionSizeUsd);
  assert.equal(config.paper.slippageBps, 150);
  assert.equal('apiKey' in config.decision, true);
  const serialized = JSON.stringify(config.publicConfig);
  assert.ok(!serialized.includes('apiKey'));
});

test('paper API exposes simulated data only and enforces bounded, validated requests', async () => {
  await withDatabase(async (db) => {
    const config = createConfig(operatorConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' }));
    const scanState = { candidates: [makeCandidate()] };
    const marketIntelligence = { getLatestScan: () => ({ status: 'ok', scannedAt: new Date().toISOString(), candidates: scanState.candidates }) };
    const intelligencePipeline = createIntelligencePipeline({ config, db, marketIntelligence, allowUnverifiedOperationalState: true });
    const app = createApp({ ...config, db, marketIntelligence, intelligencePipeline, allowUnverifiedOperationalState: true });

    const status = await request(app).get('/api/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.phase, 3);
    assert.equal(status.body.liveTradingEnabled, false);
    assert.equal(status.body.intelligence, 'available');

    const intelligenceStatus = await request(app).get('/api/intelligence/status');
    assert.equal(intelligenceStatus.status, 200);
    assert.equal(intelligenceStatus.body.liveTradingEnabled, false);
    assert.equal(intelligenceStatus.body.paperTradingOnly, true);

    const evaluate = await withOperator(request(app).post('/api/intelligence/evaluate')).send({ limit: 1 });
    assert.equal(evaluate.status, 200);
    assert.equal(evaluate.body.evaluations[0].execution.executed, true);
    const positionId = evaluate.body.evaluations[0].execution.position.id;

    const positions = await request(app).get('/api/paper/positions');
    assert.equal(positions.status, 200);
    assert.equal(positions.body.simulated, true);
    assert.equal(positions.body.openPositions.length, 1);

    const journal = await request(app).get('/api/paper/journal');
    assert.equal(journal.status, 200);
    assert.ok(journal.body.entries.length > 0);

    const decisions = await request(app).get('/api/intelligence/decisions');
    assert.equal(decisions.status, 200);
    assert.equal(decisions.body.liveTradingEnabled, false);
    assert.equal(decisions.body.decisions.length, 1);
    assert.equal(decisions.body.riskDecisions.length, 1);

    // No outcome row exists before a checkpoint is evaluated; nothing is invented at open time.
    const outcomesBefore = await request(app).get(`/api/paper/positions/${positionId}/outcomes`);
    assert.equal(outcomesBefore.status, 200);
    assert.deepEqual(outcomesBefore.body.outcomes, []);

    // A supplied price is ignored: the exit price comes from the trusted server-side source.
    scanState.candidates = [];
    intelligencePipeline.priceSource.recordObservation({
      tokenAddress: TOKEN_ADDRESS,
      priceUsd: 1.5,
      observedAt: new Date(Date.now() - 500).toISOString(),
      providerFetchedAt: new Date(Date.now() - 500).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'api_test',
      source: 'api_test'
    });
    const closed = await withOperator(request(app).post(`/api/paper/positions/${positionId}/close`))
      .send({ priceUsd: 1_000_000, reason: 'api_test_close' });
    assert.equal(closed.status, 200);
    assert.equal(closed.body.closed, true);
    assert.equal(closed.body.simulated, true);
    // The recorded observation has no pool depth, so the exit charges the documented
    // unknown-depth fallback on top of the base spread: 1.5 * (1 - 0.03).
    assert.equal(closed.body.fill.depth, 'unknown_fallback');
    assert.equal(closed.body.position.exitPrice, 1.455);
    assert.ok(closed.body.realizedPnlUsd < 20, `client price influenced realized P&L: ${closed.body.realizedPnlUsd}`);

    const closedAgain = await withOperator(request(app).post(`/api/paper/positions/${positionId}/close`)).send({});
    assert.equal(closedAgain.status, 409);

    const badId = await withOperator(request(app).post('/api/paper/positions/abc/close')).send({});
    assert.equal(badId.status, 400);
    assert.equal((await request(app).get('/api/paper/positions/abc/outcomes')).status, 400);
    assert.equal((await request(app).get('/api/paper/positions/424242/outcomes')).status, 404);

    const outcomesAfter = await request(app).get(`/api/paper/positions/${positionId}/outcomes`);
    assert.equal(outcomesAfter.body.outcomes.length, 5);
    assert.ok(outcomesAfter.body.outcomes.every((outcome) => outcome.status === 'not_due'));
    assert.ok(outcomesAfter.body.outcomes.every((outcome) => outcome.priceUsd === null && outcome.returnPct === null));
  });
});

test('paper API degrades safely when the pipeline is not configured', async () => {
  const config = createConfig(operatorConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' }));
  const app = createApp({ ...config, allowUnverifiedOperationalState: true });

  for (const endpoint of ['/api/intelligence/status', '/api/intelligence/decisions', '/api/paper/positions', '/api/paper/journal']) {
    const response = await request(app).get(endpoint);
    assert.equal(response.status, 503, endpoint);
    assert.equal(response.body.error, 'intelligence_unavailable');
  }

  const evaluate = await withOperator(request(app).post('/api/intelligence/evaluate')).send({});
  assert.equal(evaluate.status, 503);
});
