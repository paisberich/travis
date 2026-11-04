const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../backend/app');
const { initializeDatabase } = require('../backend/db');
const { createRiskStateStore } = require('../backend/risk/state-store');
const { createRiskEngine } = require('../backend/risk/engine');
const { createConfig } = require('../backend/config');
const { createIntelligencePipeline } = require('../backend/intelligence');
const { createOperationalStateStore } = require('../backend/system/operational-state');
const { makeCandidate } = require('./helpers/market');

async function withDb(run) {
  const db = await initializeDatabase(':memory:');
  try { await run(db); } finally { if (db.open) db.close(); }
}

const buy = {
  decision: 'BUY', confidence: 0.9, proposedPositionSizeUsd: 10, proposedEntry: 1,
  proposedStop: 0.8, proposedTargets: [1.2], timeframeMinutes: 15
};
const vector = {
  tokenAddress: 'So11111111111111111111111111111111111111112', stale: false,
  freshnessMs: 10, features: { anomalyPenalty: 0, liquidityUsd: 100000 }
};

test('fresh database bootstraps a verified disengaged kill switch; existing OFF state persists', async () => {
  await withDb(async (db) => {
    const store = createRiskStateStore({ db });
    assert.equal(store.getKillSwitch().engaged, false);
    const engine = createRiskEngine({ store, systemMode: 'PAPER' });
    assert.deepEqual({ verified: engine.getState().stateVerified, engaged: engine.getState().killSwitch }, { verified: true, engaged: false });
    assert.equal(engine.getState().killSwitch, false, 'an existing verified disengaged state remains released');
    engine.setKillSwitch(true, { actor: 'operator', source: 'test' });
    const restarted = createRiskEngine({ store, systemMode: 'PAPER' });
    assert.equal(restarted.getState().killSwitch, true);
    assert.equal(restarted.getState().killSwitchReason, 'engaged');
  });
});

test('repeated OFF requests are idempotent only while the persisted state remains verified OFF', async () => {
  await withDb(async (db) => {
    const store = createRiskStateStore({ db });
    const engine = createRiskEngine({ store, systemMode: 'PAPER' });
    const auditCountBefore = store.getKillSwitchAuditLog().length;

    const first = engine.setKillSwitch(false, { actor: 'operator', source: 'operator_api' });
    const repeated = engine.setKillSwitch(false, { actor: 'operator', source: 'operator_api' });

    assert.equal(first.ok, true);
    assert.equal(first.killSwitch, false);
    assert.equal(first.persisted, true);
    assert.equal(repeated.ok, true);
    assert.equal(repeated.killSwitch, false);
    assert.equal(repeated.persisted, true);
    assert.equal(repeated.changed, false);
    assert.equal(engine.getState().killSwitch, false);
    assert.equal(engine.getState().stateVerified, true);
    assert.equal(engine.getState().persistenceAvailable, true);
    assert.equal(store.getKillSwitchAuditLog().length, auditCountBefore,
      'no-op requests do not add durable state-transition audit events');
  });
});

test('a repeated OFF request fails closed if its forced durability verification cannot write', async () => {
  await withDb(async (db) => {
    const store = createRiskStateStore({ db });
    const engine = createRiskEngine({ store, systemMode: 'PAPER' });
    assert.equal(engine.getState().stateVerified, true);
    assert.equal(engine.getState().persistenceAvailable, true);

    db.exec(`CREATE TRIGGER refuse_noop_probe BEFORE UPDATE ON risk_state
      WHEN OLD.key = 'kill_switch' BEGIN SELECT RAISE(ABORT, 'probe write unavailable'); END`);
    const result = engine.setKillSwitch(false, { actor: 'operator', source: 'operator_api' });

    assert.equal(result.ok, false);
    assert.equal(engine.isKillSwitchEngaged(), true);
    assert.equal(engine.getState().stateVerified, false);
    assert.equal(engine.getState().persistenceAvailable, false);
    assert.equal(engine.assess({ decision: buy, vector }).allowed, false);
  });
});

test('authorized HTTP OFF when already OFF and ON-to-OFF transition both return success', async () => {
  await withDb(async (db) => {
    const config = createConfig({
      NODE_ENV: 'test', TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error',
      TRYN_CONTROL_TOKEN: 'test-operator-token-abcdefghijklmnop'
    });
    const operationalState = createOperationalStateStore({ db });
    const pipeline = createIntelligencePipeline({ config, db, operationalState, marketIntelligence: { getLatestScan: () => null } });
    const app = createApp({ ...config, db, operationalState, intelligencePipeline: pipeline });
    const operatorHeader = 'x-tryn-control-token';
    const operatorToken = config.control.token;

    const noOp = await request(app).post('/api/control/kill-switch')
      .set(operatorHeader, operatorToken).send({ engaged: false });
    assert.equal(noOp.status, 200);
    assert.equal(noOp.body.ok, true);
    assert.equal(noOp.body.killSwitch, false);
    assert.equal(noOp.body.persisted, true);
    assert.equal(pipeline.getStatus().riskState.stateVerified, true);
    assert.equal(pipeline.getStatus().riskState.persistenceAvailable, true);

    const engaged = await request(app).post('/api/control/kill-switch')
      .set(operatorHeader, operatorToken).send({ engaged: true, reason: 'regression_test' });
    assert.equal(engaged.status, 200);
    assert.equal(engaged.body.killSwitch, true);

    const released = await request(app).post('/api/control/kill-switch')
      .set(operatorHeader, operatorToken).send({ engaged: false });
    assert.equal(released.status, 200);
    assert.equal(released.body.killSwitch, false);
    assert.equal(released.body.persisted, true);
  });
});

test('an unverified startup state cannot be released through the repeated-OFF no-op path', async () => {
  await withDb(async (db) => {
    const store = createRiskStateStore({ db });
    db.prepare("DELETE FROM risk_state WHERE key = 'kill_switch'").run();
    const engine = createRiskEngine({ store, systemMode: 'PAPER' });
    const result = engine.setKillSwitch(false, { actor: 'operator', source: 'operator_api' });

    assert.equal(result.ok, false);
    assert.equal(result.persisted, false);
    assert.equal(engine.isKillSwitchEngaged(), true);
    assert.equal(engine.getState().stateVerified, false);
    assert.equal(engine.getState().persistenceAvailable, false);
    assert.equal(engine.assess({ decision: buy, vector }).allowed, false);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM risk_state WHERE key='kill_switch'").get().n, 0);
  });
});

test('missing kill-switch row in an initialized database fails closed and cannot be released ordinarily', async () => {
  await withDb(async (db) => {
    const store = createRiskStateStore({ db });
    store.setKillSwitch({ engaged: true, actor: 'operator', source: 'test' });
    db.prepare("DELETE FROM risk_state WHERE key = 'kill_switch'").run();
    const engine = createRiskEngine({ store, systemMode: 'PAPER' });
    assert.equal(engine.getState().stateVerified, false);
    assert.equal(engine.getState().killSwitch, true);
    assert.equal(engine.assess({ decision: buy, vector }).allowed, false);
    const reducingExit = engine.assess({ decision: { decision: 'EXIT' }, vector });
    assert.equal(reducingExit.allowed, true);
    assert.equal(reducingExit.executable, true);
    assert.equal(engine.setKillSwitch(false, { actor: 'operator', source: 'test' }).ok, false);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM risk_state WHERE key='kill_switch'").get().n, 0);
    const recovered = engine.setKillSwitch(true, { actor: 'operator', source: 'operator_api', recover: true });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.killSwitch, true);
    const released = engine.setKillSwitch(false, { actor: 'operator', source: 'operator_api' });
    assert.equal(released.ok, true);
    assert.equal(released.killSwitch, false);
    assert.equal(store.getKillSwitchAuditLog().length >= 3, true);
  });
});

test('malformed state and read failures are unverified; BUY is blocked while safe operation remains readable', async () => {
  await withDb(async (db) => {
    const store = createRiskStateStore({ db });
    db.prepare("UPDATE risk_state SET value = '{broken' WHERE key='kill_switch'").run();
    assert.throws(() => store.getKillSwitch(), /corrupt/);
    const engine = createRiskEngine({ store, systemMode: 'PAPER' });
    assert.equal(engine.assess({ decision: buy, vector }).allowed, false);
    assert.equal(engine.getState().stateVerified, false);
    const unreadable = createRiskEngine({ store: { getKillSwitch() { throw new Error('read failure'); } } });
    assert.equal(unreadable.assess({ decision: buy, vector }).allowed, false);
    assert.equal(unreadable.getState().killSwitch, true);
  });
});

test('failed engage and failed release writes never claim persistence and always retain the block', async () => {
  let engaged = false;
  const store = {
    getKillSwitch: () => ({ engaged, reason: null, updatedAt: new Date().toISOString() }), getLastLossAt: () => null, listSignals: () => [],
    setKillSwitch: ({ engaged: next }) => { if (next === false) throw new Error('release write failed'); throw new Error('engage write failed'); },
    recoverKillSwitch: () => ({ engaged: true, persisted: true })
  };
  const engine = createRiskEngine({ store, systemMode: 'PAPER' });
  const failedEngage = engine.setKillSwitch(true, { actor: 'operator' });
  assert.equal(failedEngage.ok, false);
  assert.equal(failedEngage.persisted, false);    assert.equal(engine.getState().killSwitch, true);
    // First recover with a durable engaged write; the subsequent release attempt fails in the store.
  store.recoverKillSwitch = () => ({ engaged: true, persisted: true });
  const recovered = engine.setKillSwitch(true, { actor: 'operator', source: 'operator_api', recover: true });
  assert.equal(recovered.ok, true);
  store.setKillSwitch = ({ engaged: next }) => { if (next === false) throw new Error('release write failed'); return { engaged: next, persisted: true }; };
  const failedRelease = engine.setKillSwitch(false, { actor: 'operator', source: 'operator_api' });
  assert.equal(failedRelease.ok, false);
  assert.equal(failedRelease.killSwitch, true);
  assert.equal(engine.assess({ decision: buy, vector }).allowed, false);
});

test('missing state fails shut through direct pipeline entry and reports not-ready', async () => {
  await withDb(async (db) => {
    db.prepare("DELETE FROM risk_state WHERE key='kill_switch'").run();
    const config = createConfig({ NODE_ENV: 'test', TRYN_SYSTEM_MODE: 'PAPER' });
    const operationalState = createOperationalStateStore({ db });
    operationalState.set('ON', { actor: 'test', source: 'test' });
    const candidate = makeCandidate({ observedAt: new Date().toISOString() });
    const marketIntelligence = { getLatestScan: () => ({ status: 'ok', scannedAt: new Date().toISOString(), candidates: [candidate] }) };
    const pipeline = createIntelligencePipeline({
      config, db, operationalState, marketIntelligence,
      provider: { name: 'fixture', model: 'fixture', enabled: true, async decide() { return buy; } }
    });
    const result = await pipeline.evaluateLatestScan({ limit: 1 });
    assert.notEqual(result.evaluations[0].execution.executed, true);
    assert.equal(pipeline.getStatus().riskState.stateVerified, false);
    assert.equal(pipeline.getStatus().killSwitch, true);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM paper_positions').get().n, 0);
  });
});

test('a read-success/write-failure is not healthy persistence; explicit recovery re-establishes an engaged stop', async () => {
  await withDb(async (db) => {
    const store = createRiskStateStore({ db });
    const engine = createRiskEngine({ store, systemMode: 'PAPER' });
    assert.equal(engine.getState().stateVerified, true);
    assert.equal(engine.getState().persistenceAvailable, true);

    // Reads still succeed, but an update trigger models a disk/read-only/SQLite write failure.
    db.exec(`CREATE TRIGGER refuse_risk_state_update BEFORE UPDATE ON risk_state
      WHEN OLD.key = 'kill_switch' BEGIN SELECT RAISE(ABORT, 'risk-state writes unavailable'); END`);
    assert.deepEqual(store.getKillSwitch().engaged, false);
    const failedWrite = engine.setKillSwitch(true, { actor: 'operator', source: 'operator_api' });
    assert.equal(failedWrite.ok, false);
    assert.equal(engine.getState().killSwitch, true, 'write failure retains the safety block');
    assert.equal(engine.getState().stateVerified, false);
    assert.equal(engine.getState().persistenceAvailable, false, 'a succeeding read cannot erase a failed durability verification');
    const operationalState = require('../backend/system/operational-state').createOperationalStateStore({ db });
    operationalState.set('ON', { actor: 'test', source: 'regression' });
    const config = createConfig({ NODE_ENV: 'test', TRYN_SYSTEM_MODE: 'PAPER' });
    const app = createApp({
      ...config,
      db,
      operationalState,
      intelligencePipeline: {
        getStatus: () => ({
          liveTradingEnabled: false, paperTradingOnly: true, account: { simulated: true },
          riskState: engine.getState()
        })
      }
    });
    const readinessWhileWriteFails = await request(app).get('/api/ready');
    assert.equal(readinessWhileWriteFails.status, 503);
    assert.equal(readinessWhileWriteFails.body.checks.riskState, false,
      'readiness cannot be healthy just because the risk state row can still be selected');
    const blocked = engine.assess({ decision: buy, vector });
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.reasons.some((reason) => reason.code === 'kill_switch'));

    db.exec('DROP TRIGGER refuse_risk_state_update');
    const recovery = engine.setKillSwitch(true, { actor: 'operator', source: 'operator_api', recover: true });
    assert.equal(recovery.ok, true);
    assert.equal(store.getKillSwitch().engaged, true);
    assert.equal(engine.getState().stateVerified, true);
    assert.equal(engine.getState().persistenceAvailable, true);
    const readinessAfterRecovery = await request(app).get('/api/ready');
    assert.equal(readinessAfterRecovery.status, 200);
    assert.equal(readinessAfterRecovery.body.checks.riskState, true);
  });
});

test('an initialized database with absent safety metadata never gets an automatic disengaged seed', async () => {
  const db = await initializeDatabase(':memory:');
  try {
    db.prepare("DELETE FROM risk_state WHERE key='kill_switch'").run();
    db.prepare("DELETE FROM system_metadata WHERE key='risk_state_bootstrap'").run();
    const state = createRiskEngine({ store: createRiskStateStore({ db }) }).getState();
    assert.equal(state.stateVerified, false);
    assert.equal(state.killSwitch, true);
  } finally { db.close(); }
});
