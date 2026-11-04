const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { initializeDatabase } = require('../backend/db');
const { createConfig } = require('../backend/config');
const { createApp } = require('../backend/app');
const { createIntelligencePipeline, createPriceSource, createRiskEngine, createRiskStateStore, extractFeatures } = require('../backend/intelligence');
const { createPositionManager } = require('../backend/paper/positions');
const { OPERATOR_HEADER, OPERATOR_TOKEN, operatorConfig } = require('./helpers/operator');

const TOKEN = 'So11111111111111111111111111111111111111112';
const PAIR = '11111111111111111111111111111111';
const nowIso = () => new Date(Date.now()).toISOString();

function candidate({ priceUsd = 10, observedAt = nowIso(), tokenAddress = TOKEN } = {}) {
  return {
    token: { address: tokenAddress, symbol: 'TEST', name: 'Test Token' },
    pair: { address: PAIR, chain: 'solana', dex: 'raydium' },
    market: {
      priceUsd, liquidityUsd: 120_000, marketCapUsd: 900_000,
      priceChange: { m5: 1, h1: 6 }, volume: { m5: 5000, h1: 90_000 },
      transactions: { m5: { buys: 60, sells: 40, total: 100 } }
    },
    timestamps: { observedAt, providerFetchedAt: observedAt, ageMinutes: 10 },
    provider: { source: 'fixture', cacheState: 'fresh' },
    dataQuality: { status: 'good', completeness: 100, freshnessMs: 0, issues: [] },
    filter: { status: 'passed', passed: true, reasons: [] },
    anomalies: [], ranking: { score: 70 }
  };
}

function buyDecision(overrides = {}) {
  return {
    decision: 'BUY', confidence: 0.8, rationale: 'Fixture decision.', timeframeMinutes: 15,
    proposedEntry: 2, proposedStop: 7.5, proposedTargets: [15, 20], proposedPositionSizeUsd: 25,
    timestamp: nowIso(), ...overrides
  };
}

async function withDb(fn) {
  const db = await initializeDatabase(':memory:');
  try { await fn(db); } finally { db.close(); }
}

function buildPipeline(db, { candidateValue = candidate(), decision = buyDecision(), maxAgeMs = 60_000, now = Date.now } = {}) {
  let clock = now();
  const fixture = { current: candidateValue };
  const config = createConfig(operatorConfig({
    TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error',
    TRYN_PAPER_PRICE_MAX_AGE_MS: String(maxAgeMs)
  }));
  const pipeline = createIntelligencePipeline({
    config, db, allowUnverifiedOperationalState: true, now: () => clock,
    marketIntelligence: { getLatestScan: () => ({ status: 'ok', scannedAt: new Date(clock).toISOString(), candidates: [fixture.current] }) },
    provider: { name: 'fixture', model: 'fixture', enabled: true, decide: async () => decision }
  });
  return { pipeline, config, setTime: (at) => { clock = at; }, fixture };
}

function recordTrusted(pipeline, priceUsd, at = Date.now(), tokenAddress = TOKEN) {
  return pipeline.priceSource.recordObservation({ tokenAddress, priceUsd, observedAt: new Date(at).toISOString(), source: 'fixture_trusted' });
}

test('trusted entry price replaces AI proposal consistently across risk, fill, position and accounting', async () => {
  await withDb(async (db) => {
    const at = Date.now();
    const run = buildPipeline(db, { candidateValue: candidate({ priceUsd: 10, observedAt: new Date(at).toISOString() }), decision: buyDecision({ proposedEntry: 12, proposedStop: 5, proposedTargets: [15, 20] }), now: () => at });
    recordTrusted(run.pipeline, 10, at);
    const result = await run.pipeline.evaluateLatestScan({ limit: 1, at });
    const evaluation = result.evaluations[0];
    assert.equal(evaluation.decision.proposedEntry, 12, 'provider contract stays unchanged in the recorded decision');
    assert.equal(evaluation.execution.executed, true, JSON.stringify(evaluation.execution));
    const { position, fill } = evaluation.execution;
    assert.equal(evaluation.risk.checks.find((check) => check.code === 'trade_loss_limit').detail, 12.5);
    assert.equal(fill.referencePriceUsd, 10);
    assert.equal(position.entryPrice, fill.priceUsd);
    assert.equal(position.stopPrice, 5);
    assert.deepEqual(position.targetPrices, [15, 20]);
    assert.ok(Math.abs(position.quantity - (25 / fill.priceUsd)) < 1e-12);
    assert.equal(run.pipeline.positions.getFills(position.id)[0].referencePriceUsd, 10);
    assert.equal(run.pipeline.positions.exposureUsd(), 25);
    assert.ok(run.pipeline.account.availableCashUsd() < 1000);
  });
});

test('BUY is blocked without a trusted observation, including absent source', async () => {
  await withDb(async (db) => {
    const at = Date.now();
    const run = buildPipeline(db, {
      candidateValue: candidate({ observedAt: new Date(at).toISOString() }),
      decision: buyDecision({ proposedStop: 1, proposedTargets: [15, 20] }),
      now: () => at
    });
    run.pipeline.priceSource.getTrustedPrice = () => ({ ok: false, code: 'price_unavailable' });
    const result = await run.pipeline.evaluateLatestScan({ limit: 1, at });
    assert.equal(result.evaluations[0].execution.executed, false);
    assert.equal(result.evaluations[0].execution.reason, 'price_unavailable');
    assert.equal(result.evaluations[0].execution.reason, 'price_unavailable');
    assert.equal(run.pipeline.positions.getOpenPositions().length, 0);
    assert.equal(run.pipeline.positions.exposureUsd(), 0);
    assert.equal(run.pipeline.account.availableCashUsd(), 1000);
  });
});



test('BUY is blocked for a stale trusted observation', async () => {
  await withDb(async (db) => {
    const at = Date.now();
    const run = buildPipeline(db, { candidateValue: candidate({ observedAt: new Date(at).toISOString() }), decision: buyDecision({ proposedStop: 5, proposedTargets: [15, 20] }), maxAgeMs: 1000, now: () => at });
    recordTrusted(run.pipeline, 10, at - 5000);
    const result = await run.pipeline.evaluateLatestScan({ limit: 1, at });
    assert.equal(result.evaluations[0].execution.executed, false);
    assert.equal(result.evaluations[0].execution.reason, 'risk_rejected');
    assert.equal(run.pipeline.positions.getOpenPositions().length, 0);
  });
});

test('BUY is blocked for invalid trusted price and mismatched token identity', async () => {
  await withDb(async (db) => {
    const at = Date.now();
    const run = buildPipeline(db, { candidateValue: candidate({ observedAt: new Date(at).toISOString() }), decision: buyDecision({ proposedStop: 5, proposedTargets: [15, 20] }), now: () => at });
    assert.equal(run.pipeline.priceSource.validateObservation({
      observation: { tokenAddress: TOKEN, priceUsd: 0, observedAt: new Date(at).toISOString() }, tokenAddress: TOKEN, at
    }).code, 'invalid_price');
    recordTrusted(run.pipeline, 10, at, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    const result = await run.pipeline.evaluateLatestScan({ limit: 1, at });
    assert.equal(result.evaluations[0].execution.executed, false);
    assert.equal(run.pipeline.positions.getOpenPositions().length, 0);
    assert.equal(run.pipeline.account.availableCashUsd(), 1000);
    const invalidPrice = run.pipeline.priceSource.recordObservation({ tokenAddress: TOKEN, priceUsd: 0, observedAt: new Date(at).toISOString(), source: 'invalid' });
    assert.equal(invalidPrice.recorded, false);
    assert.equal(invalidPrice.code, 'invalid_price');
  });
});

test('position manager risk gate receives trusted entry rather than the AI-proposed entry', async () => {
  await withDb(async (db) => {
    const at = Date.now();
    const prices = createPriceSource({ db, maxAgeMs: 10_000, now: () => at });
    const observedAt = new Date(at).toISOString();
    const fixtureCandidate = candidate({ observedAt });
    const vector = extractFeatures(fixtureCandidate, { now: at });
    let assessmentInput = null;
    const manager = createPositionManager({
      db,
      priceSource: prices,
      now: () => at,
      riskGate: {
        assess: (input) => {
          assessmentInput = input;
          return { executable: true };
        }
      }
    });
    const opened = manager.openPosition({
      decision: buyDecision({ proposedEntry: 2, proposedStop: 5, proposedTargets: [15] }),
      vector,
      candidate: fixtureCandidate,
      entryObservation: {
        tokenAddress: TOKEN, priceUsd: 10, observedAt, source: 'fixture_trusted',
        provenance: 'fixture', qualityStatus: 'good', cacheState: 'fresh', providerFetchedAt: observedAt
      },
      at
    });
    assert.equal(opened.opened, true);
    assert.equal(assessmentInput.decision.proposedEntry, 10);
    assert.equal(assessmentInput.vector.trustedEntryPriceUsd, 10);
    assert.equal(assessmentInput.vector.tokenAddress, TOKEN);
    assert.equal(opened.fill.referencePriceUsd, 10);
  });
});

test('position manager rejects missing or unverifiable entry observations without accounting writes', async () => {
  await withDb(async (db) => {
    const at = Date.now();
    const prices = createPriceSource({ db, maxAgeMs: 10_000, now: () => at });
    const observedAt = new Date(at).toISOString();
    const fixtureCandidate = candidate({ observedAt });
    const vector = extractFeatures(fixtureCandidate, { now: at });
    const gate = createRiskEngine({ systemMode: 'PAPER' });
    const manager = createPositionManager({ db, priceSource: prices, riskGate: gate, now: () => at });
    const observation = (overrides = {}) => ({
      tokenAddress: TOKEN, priceUsd: 10, observedAt, source: 'fixture',
      provenance: 'fixture', qualityStatus: 'good', cacheState: 'fresh', providerFetchedAt: observedAt,
      ...overrides
    });
    const opened = manager.openPosition({ decision: buyDecision(), vector, candidate: fixtureCandidate, at });
    assert.deepEqual(opened, { opened: false, reason: 'missing_observation' });
    const invalid = manager.openPosition({
      decision: buyDecision(), vector, candidate: fixtureCandidate, at,
      entryObservation: observation({ priceUsd: 0 })
    });
    assert.deepEqual(invalid, { opened: false, reason: 'invalid_price' });
    const mismatched = manager.openPosition({
      decision: buyDecision(), vector, candidate: fixtureCandidate, at,
      entryObservation: observation({ tokenAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' })
    });
    assert.deepEqual(mismatched, { opened: false, reason: 'token_mismatch' });
    const staleAt = new Date(at - 20_000).toISOString();
    const stale = manager.openPosition({
      decision: buyDecision(), vector, candidate: fixtureCandidate, at,
      entryObservation: observation({ observedAt: staleAt, providerFetchedAt: staleAt })
    });
    assert.deepEqual(stale, { opened: false, reason: 'stale_provider_observation' });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_positions').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_fills').get().n, 0);
    assert.equal(manager.account.availableCashUsd(), 1000);
  });
});

test('risk-state store persists a safe fresh default and fails closed on missing or corrupt records', async () => {
  await withDb(async (db) => {
    const store = createRiskStateStore({ db });
    const initial = createRiskEngine({ systemMode: 'PAPER', store });
    assert.equal(initial.getState().killSwitch, false);
    assert.equal(initial.getState().stateVerified, true);
    const initialAssessment = initial.assess({ decision: buyDecision({ proposedStop: 1, proposedTargets: [15] }), vector: extractFeatures(candidate()), slippageBps: 150 });
    assert.equal(initialAssessment.allowed, true);
    assert.equal(store.getKillSwitch().engaged, false, 'fresh databases persist their explicit disengaged bootstrap state');

    db.prepare('DELETE FROM risk_state WHERE key = ?').run('kill_switch');
    assert.throws(() => store.getKillSwitch(), /missing|unavailable/);
    const missing = createRiskEngine({ systemMode: 'PAPER', store });
    assert.equal(missing.getState().killSwitch, true);
    assert.equal(missing.getState().stateVerified, false);
    const blocked = missing.assess({ decision: buyDecision(), vector: extractFeatures(candidate()), slippageBps: 150 });
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.reasons.some((reason) => reason.code === 'kill_switch'));

    const recovered = missing.setKillSwitch(true, { actor: 'operator', source: 'operator_api', recover: true });
    assert.equal(recovered.ok, true, 'explicit recovery durably establishes an engaged stop');
    assert.equal(store.getKillSwitch().engaged, true);
    store.setKillSwitch({ engaged: false, actor: 'operator', source: 'operator_api' });
    const released = createRiskEngine({ systemMode: 'PAPER', store });
    assert.equal(released.getState().killSwitch, false);
    assert.equal(released.getState().stateVerified, true);
    const disengagedAssessment = released.assess({ decision: buyDecision({ proposedStop: 1, proposedTargets: [15] }), vector: extractFeatures(candidate()), slippageBps: 150 });
    assert.equal(disengagedAssessment.allowed, true);
    assert.equal(released.setKillSwitch(false, { persist: false }).ok, false, 'an unpersisted request must not claim success');

    db.prepare('UPDATE risk_state SET value = ? WHERE key = ?').run('{broken', 'kill_switch');
    assert.throws(() => store.getKillSwitch(), /corrupt/);
    const corrupt = createRiskEngine({ systemMode: 'PAPER', store });
    assert.equal(corrupt.getState().killSwitch, true);
    assert.equal(corrupt.getState().stateVerified, false);
    const result = corrupt.assess({ decision: buyDecision(), vector: extractFeatures(candidate()), slippageBps: 150 });
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.some((reason) => reason.code === 'kill_switch'));
  });
});

test('kill-switch read/write failures fail closed and failed release survives engine recreation', async () => {
  await withDb(async (db) => {
    const real = createRiskStateStore({ db });
    let failRead = false;
    let failWrite = false;
    const store = {
      ...real,
      getKillSwitch: () => { if (failRead) throw new Error('read unavailable'); return real.getKillSwitch(); },
      setKillSwitch: (input) => { if (failWrite) throw new Error('write unavailable'); return real.setKillSwitch(input); }
    };
    const engine = createRiskEngine({ systemMode: 'PAPER', store });
    failWrite = true;
    const engage = engine.setKillSwitch(true, { reason: 'failed-engage' });
    assert.equal(engage.ok, false);
    assert.equal(engage.persisted, false);
    assert.equal(engine.isKillSwitchEngaged(), true);
    assert.equal(engine.assess({ decision: buyDecision(), vector: extractFeatures(candidate()), slippageBps: 150 }).allowed, false);

    // Clear the injected error only to establish a durable engaged record through the explicit
    // recovery path, which is required after the failed write made the in-memory state unverified.
    failWrite = false;
    assert.equal(engine.setKillSwitch(true, { reason: 'durable-halt', actor: 'operator', source: 'operator_api', recover: true }).ok, true);
    failWrite = true;
    const release = engine.setKillSwitch(false);
    assert.equal(release.ok, false);
    assert.equal(release.killSwitch, true);
    assert.equal(engine.isKillSwitchEngaged(), true);
    assert.equal(engine.assess({ decision: buyDecision(), vector: extractFeatures(candidate()), slippageBps: 150 }).allowed, false);
    const reloaded = createRiskEngine({ systemMode: 'PAPER', store: real });
    assert.equal(reloaded.getState().killSwitch, true);
    assert.equal(reloaded.getState().killSwitchReason, 'durable-halt');

    failRead = true;
    const unreadable = createRiskEngine({ systemMode: 'PAPER', store });
    assert.equal(unreadable.getState().killSwitch, true);
    assert.equal(unreadable.getState().stateVerified, false);
    const uncertainRelease = unreadable.setKillSwitch(false);
    assert.equal(uncertainRelease.ok, false);
    assert.equal(unreadable.isKillSwitchEngaged(), true);
  });
});

test('kill-switch route returns an error rather than claiming a failed release succeeded', async () => {
  await withDb(async (db) => {
    const at = Date.now();
    const run = buildPipeline(db, { candidateValue: candidate({ observedAt: new Date(at).toISOString() }), now: () => at });
    const set = run.pipeline.setKillSwitch(true, { reason: 'durable-halt', actor: 'operator' });
    assert.equal(set.ok, true);
    const store = createRiskStateStore({ db });
    // Inject a failure at the pipeline control boundary while preserving the production route and
    // its persistence-failure response handling.
    let fail = true;
    const original = run.pipeline.setKillSwitch.bind(run.pipeline);
    run.pipeline.setKillSwitch = (...args) => {
      if (fail) return { ok: false, persisted: false, error: 'kill_switch_persistence_failed', killSwitch: true, reason: 'durable-halt' };
      return original(...args);
    };
    const app = createApp({ ...run.config, db, intelligencePipeline: run.pipeline });
    const response = await request(app).post('/api/control/kill-switch').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ engaged: false });
    assert.equal(response.status, 503);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.killSwitch, true);
    assert.equal(response.body.liveTradingEnabled, false);
    assert.equal(store.getKillSwitch().engaged, true);
  });
});

