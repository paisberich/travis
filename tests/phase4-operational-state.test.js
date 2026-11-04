/**
 * Phase 4 component 1 — persistent backend-controlled ON/OFF.
 *
 * Acceptance criteria covered here: 1 (new installation starts OFF), 2 (state survives a restart),
 * 3 (unauthorized callers cannot change it), 4 (invalid modes are rejected), 5 (authorized changes
 * are persisted and audited), 6 (the kill switch and risk gate stay effective while ON),
 * 7 (OFF blocks new scans and new paper entries through the orchestration path), 8 (open paper
 * positions keep their accounting when OFF is activated) and 10 (no credential leaks).
 *
 * Everything is deterministic: an in-memory or temporary SQLite database, an injected market stub
 * and no network access. LIVE is never enabled.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

const { createConfig } = require('../backend/config');
const { initializeDatabase } = require('../backend/db');
const { createApp } = require('../backend/app');
const { createIntelligencePipeline } = require('../backend/intelligence');
const { createOperationalStateStore, OPERATIONAL_MODES } = require('../backend/system/operational-state');
const { createSessionManager } = require('../backend/auth/sessions');
const { FRONTEND_ASSETS, FRONTEND_ROOT } = require('../backend/frontend/assets');
const { OPERATOR_HEADER, OPERATOR_TOKEN, operatorConfig } = require('./helpers/operator');
const { TOKEN_ADDRESS, makeCandidate } = require('./helpers/market');

async function withDatabase(run) {
  const db = await initializeDatabase(':memory:');
  try {
    return await run(db);
  } finally {
    db.close();
  }
}

/**
 * A real Phase 3 pipeline plus a real Phase 4 operational gate in front of it.
 * `operatorToken: null` builds a deliberately credential-free app (the fail-closed case).
 */
function harness({
  db,
  operatorToken = OPERATOR_TOKEN,
  mode = null,
  candidates = [makeCandidate()],
  configOverrides = {},
  sessionManager = undefined
} = {}) {
  const overrides = {
    TRYN_SYSTEM_MODE: 'PAPER',
    TRYN_LOG_LEVEL: 'error',
    TRYN_PAPER_PRICE_MAX_AGE_MS: '3600000',
    // These tests issue several evaluate cycles in one process, so the minimum-interval guard for
    // that endpoint is switched off here; its own limits are covered by the Phase 3 route tests.
    TRYN_API_EVALUATE_MIN_INTERVAL_MS: '0',
    ...(operatorToken === null ? { TRYN_CONTROL_TOKEN: '' } : {}),
    ...configOverrides
  };
  const config = operatorToken === null ? createConfig(overrides) : createConfig(operatorConfig(overrides));

  const operationalState = createOperationalStateStore({ db });
  if (mode) operationalState.set(mode, { actor: 'test_setup', source: 'test' });

  const sessions = sessionManager !== undefined
    ? sessionManager
    : (operatorToken === null ? null : createSessionManager({ db, operatorToken }));

  const scans = { count: 0 };
  const marketIntelligence = {
    scan: async () => {
      scans.count += 1;
      return { status: 'ok', scannedAt: new Date().toISOString(), candidates, rejected: [], warnings: [], snapshotsPersisted: 0 };
    },
    getLatestScan: () => ({ status: 'ok', scannedAt: new Date().toISOString(), candidates }),
    providers: { helius: { enabled: false } },
    snapshots: { getRecentForToken: () => [] }
  };

  const pipeline = createIntelligencePipeline({ config, db, marketIntelligence, operationalState });
  const app = createApp({
    ...config,
    db,
    marketIntelligence,
    intelligencePipeline: pipeline,
    operationalState,
    sessionManager: sessions
  });

  return { app, config, pipeline, operationalState, sessionManager: sessions, scans };
}

function sampleCount(db) {
  return {
    fills: db.prepare('SELECT COUNT(*) AS count FROM paper_fills').get().count,
    positions: db.prepare('SELECT COUNT(*) AS count FROM paper_positions').get().count,
    decisions: db.prepare('SELECT COUNT(*) AS count FROM decision_records').get().count,
    outcomes: db.prepare('SELECT COUNT(*) AS count FROM paper_position_outcomes').get().count
  };
}

// ---------------------------------------------------------------------------
// Criterion 1 — a new installation starts OFF
// ---------------------------------------------------------------------------

test('criterion 1: a new installation starts OFF, persisted and non-operational', async () => {
  await withDatabase(async (db) => {
    const store = createOperationalStateStore({ db });
    assert.equal(store.get().mode, 'OFF');
    assert.equal(store.get().persisted, true, 'the migration must seed the state, not leave it absent');
    assert.equal(store.isOn(), false);
    // The migration seeds the row (plain `OFF`); a later authorized change rewrites it as a JSON
    // record. Both forms must read back as OFF.
    const seeded = db.prepare("SELECT value FROM system_metadata WHERE key = 'operational_state'").get().value;
    assert.ok(
      seeded === 'OFF' || JSON.parse(seeded).mode === 'OFF',
      `the seeded operational state must be OFF, got ${seeded}`
    );
    assert.equal(createOperationalStateStore({ db }).get().mode, 'OFF');

    const { app } = harness({ db });
    const response = await request(app).get('/api/system/mode');
    assert.equal(response.status, 200);
    assert.equal(response.body.mode, 'OFF');
    assert.equal(response.body.operational, false);
    assert.equal(response.body.persisted, true);
    assert.equal(response.body.liveTradingEnabled, false);
    assert.equal(response.body.paperTradingOnly, true);
    assert.equal(response.body.authentication.required, true);
    assert.equal(response.body.authentication.sessionEndpoint, '/api/auth/session');
    assert.match(response.body.semantics, /no new paper position/i);
    assert.deepEqual(response.body.recentChanges, []);
  });
});

test('criterion 1: a fresh database file is seeded OFF as well', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tryn-phase4-fresh-'));
  const databasePath = path.join(directory, 'tryn.db');
  try {
    const db = await initializeDatabase(databasePath);
    try {
      assert.equal(createOperationalStateStore({ db }).get().mode, 'OFF');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Criterion 2 — the state survives a restart
// ---------------------------------------------------------------------------

test('criterion 2: an authorized change survives an application restart', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tryn-phase4-restart-'));
  const databasePath = path.join(directory, 'tryn.db');
  try {
    const first = await initializeDatabase(databasePath);
    const firstStore = createOperationalStateStore({ db: first });
    assert.equal(firstStore.get().mode, 'OFF');
    const change = firstStore.set('ON', { actor: 'operator', source: 'session', reason: 'restart_test' });
    assert.equal(change.mode, 'ON');
    assert.equal(change.previousMode, 'OFF');
    first.close();

    // A second initialization is what a process restart does: migrations replay and must not reset
    // the recorded state.
    const second = await initializeDatabase(databasePath);
    try {
      const secondStore = createOperationalStateStore({ db: second });
      assert.equal(secondStore.get().mode, 'ON', 'the recorded state must survive a restart');

      const { app } = harness({ db: second, operatorToken: null, sessionManager: null });
      const status = await request(app).get('/api/system/mode');
      assert.equal(status.body.mode, 'ON');
      assert.equal(status.body.operational, true);

      // Returning to OFF is durable as well.
      secondStore.set('OFF', { actor: 'operator', source: 'session' });
      second.close();

      const third = await initializeDatabase(databasePath);
      try {
        assert.equal(createOperationalStateStore({ db: third }).get().mode, 'OFF');
      } finally {
        third.close();
      }
    } catch (error) {
      second.close();
      throw error;
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Criterion 3 — unauthorized requests cannot change the state
// ---------------------------------------------------------------------------

test('criterion 3: an unauthorized caller cannot change the state', async () => {
  await withDatabase(async (db) => {
    const { app, operationalState } = harness({ db });

    const anonymous = await request(app).post('/api/system/mode').send({ mode: 'ON' });
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.error, 'unauthorized');

    const wrong = await request(app)
      .post('/api/system/mode')
      .set(OPERATOR_HEADER, 'x'.repeat(OPERATOR_TOKEN.length))
      .send({ mode: 'ON' });
    assert.equal(wrong.status, 401);

    const shortToken = await request(app).post('/api/system/mode').set(OPERATOR_HEADER, 'short').send({ mode: 'ON' });
    assert.equal(shortToken.status, 401);

    assert.equal(operationalState.get().mode, 'OFF');
    assert.deepEqual(operationalState.getAuditLog({ limit: 10 }), []);
  });
});

test('criterion 3: with no operator credential configured the control surface is disabled entirely', async () => {
  await withDatabase(async (db) => {
    const { app, operationalState } = harness({ db, operatorToken: null, sessionManager: null });

    for (const body of [{ mode: 'ON' }, { mode: 'OFF' }]) {
      const response = await request(app).post('/api/system/mode').send(body);
      assert.equal(response.status, 503);
      assert.equal(response.body.error, 'control_disabled');
    }

    assert.equal(operationalState.get().mode, 'OFF', 'a disabled control surface must not change the state');
    // The read-only endpoint stays available so the UI can explain the state.
    const status = await request(app).get('/api/system/mode');
    assert.equal(status.status, 200);
    assert.equal(status.body.mode, 'OFF');
  });
});

// ---------------------------------------------------------------------------
// Criterion 4 — invalid mode values are rejected
// ---------------------------------------------------------------------------

test('criterion 4: invalid mode values are rejected with a consistent error', async () => {
  await withDatabase(async (db) => {
    const { app, operationalState } = harness({ db });

    for (const mode of ['LIVE', 'PAPER', 'TRUE', 'ONN', '', '   ', null, 42, true, {}, []]) {
      const response = await request(app)
        .post('/api/system/mode')
        .set(OPERATOR_HEADER, OPERATOR_TOKEN)
        .send({ mode });
      assert.equal(response.status, 400, `mode=${JSON.stringify(mode)} must be rejected`);
      assert.equal(response.body.error, 'invalid_mode');
      assert.deepEqual(response.body.allowed, OPERATIONAL_MODES);
      assert.equal(response.body.liveTradingEnabled, false);
    }

    assert.equal(operationalState.get().mode, 'OFF');
    assert.deepEqual(operationalState.getAuditLog({ limit: 10 }), []);

    // LIVE can never be reached through this endpoint, and the identifier is reported, not applied.
    const live = await request(app).post('/api/system/mode').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ mode: 'LIVE' });
    assert.equal(live.status, 400);
    assert.equal(operationalState.get().mode, 'OFF');
  });
});

test('criterion 4: a case-insensitive value is normalized to the canonical mode', async () => {
  await withDatabase(async (db) => {
    const { app, operationalState } = harness({ db });
    const response = await request(app)
      .post('/api/system/mode')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ mode: ' on ' });
    assert.equal(response.status, 200);
    assert.equal(response.body.mode, 'ON');
    assert.equal(operationalState.get().mode, 'ON');
  });
});

// ---------------------------------------------------------------------------
// Criterion 5 — authorized changes are persisted and audited
// ---------------------------------------------------------------------------

test('criterion 5: an authorized change is persisted and audited without recording credentials', async () => {
  await withDatabase(async (db) => {
    const { app, operationalState } = harness({ db });

    const response = await request(app)
      .post('/api/system/mode')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ mode: 'ON', reason: 'operator_turn_on' });

    assert.equal(response.status, 200);
    assert.equal(response.body.mode, 'ON');
    assert.equal(response.body.previousMode, 'OFF');
    assert.equal(response.body.changed, true);
    assert.equal(response.body.liveTradingEnabled, false);
    assert.equal(response.body.changedBy, 'operator');
    assert.equal(response.body.source, 'operator_token');
    assert.equal(response.body.reason, 'operator_turn_on');
    assert.ok(Number.isInteger(response.body.auditId) && response.body.auditId > 0);
    assert.ok(Number.isFinite(Date.parse(response.body.updatedAt)));

    assert.equal(operationalState.get().mode, 'ON');
    assert.equal(
      JSON.parse(db.prepare("SELECT value FROM system_metadata WHERE key = 'operational_state'").get().value).mode,
      'ON'
    );

    const audit = operationalState.getAuditLog({ limit: 10 });
    assert.equal(audit.length, 1);
    assert.equal(audit[0].previousMode, 'OFF');
    assert.equal(audit[0].mode, 'ON');
    assert.equal(audit[0].actor, 'operator');
    assert.equal(audit[0].source, 'operator_token');
    assert.equal(audit[0].reason, 'operator_turn_on');
    assert.ok(Number.isFinite(Date.parse(audit[0].createdAt)));
    assert.ok(!JSON.stringify(audit).includes(OPERATOR_TOKEN), 'the audit trail must never record a credential');

    // The public read endpoint reports the change and its audit entry.
    const status = await request(app).get('/api/system/mode');
    assert.equal(status.body.mode, 'ON');
    assert.equal(status.body.operational, true);
    assert.equal(status.body.changedBy, 'operator');
    assert.equal(status.body.recentChanges.length, 1);
    assert.equal(status.body.recentChanges[0].mode, 'ON');

    // Turning it back off is audited as a second change, and a redundant request is recorded but
    // reported as unchanged.
    const off = await request(app).post('/api/system/mode').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ mode: 'OFF' });
    assert.equal(off.status, 200);
    assert.equal(off.body.previousMode, 'ON');
    assert.equal(off.body.changed, true);

    const redundant = await request(app).post('/api/system/mode').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ mode: 'OFF' });
    assert.equal(redundant.body.changed, false);
    assert.equal(operationalState.getAuditLog({ limit: 10 }).length, 3);
    assert.equal(operationalState.get().mode, 'OFF');
  });
});

// ---------------------------------------------------------------------------
// Criterion 6 — the kill switch and the risk gate stay effective while ON
// ---------------------------------------------------------------------------

test('criterion 6: the kill switch still blocks execution while the operational state is ON', async () => {
  await withDatabase(async (db) => {
    const { app, pipeline, operationalState } = harness({ db, mode: 'ON' });
    assert.equal(operationalState.get().mode, 'ON');

    const engaged = await request(app)
      .post('/api/control/kill-switch')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ engaged: true, reason: 'criterion_6' });
    assert.equal(engaged.status, 200);
    assert.equal(engaged.body.killSwitch, true);

    const evaluation = await request(app)
      .post('/api/intelligence/evaluate')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ limit: 1 });
    assert.equal(evaluation.status, 200, 'ON still runs the cycle, so the refusal comes from the risk gate');
    assert.equal(evaluation.body.evaluations[0].execution.executed, false);
    assert.equal(evaluation.body.evaluations[0].execution.reason, 'risk_rejected');
    assert.ok(evaluation.body.evaluations[0].risk.reasons.some((reason) => reason.code === 'kill_switch'));
    assert.equal(pipeline.getStatus().openPositions, 0);

    // Turning the system ON did not and cannot bypass the kill switch, and the kill switch did not
    // change the operational state either.
    assert.equal(operationalState.get().mode, 'ON');

    const released = await request(app)
      .post('/api/control/kill-switch')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ engaged: false });
    assert.equal(released.body.killSwitch, false);
    const after = await request(app).post('/api/intelligence/evaluate').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ limit: 1 });
    assert.equal(after.body.evaluations[0].execution.executed, true);
  });
});

test('criterion 6: the risk gate still rejects an unsafe candidate while the operational state is ON', async () => {
  await withDatabase(async (db) => {
    const thin = makeCandidate({ liquidityUsd: 1_000, volume1hUsd: 500 });
    const { app, pipeline } = harness({ db, mode: 'ON', candidates: [thin] });

    const evaluation = await request(app)
      .post('/api/intelligence/evaluate')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ limit: 1 });
    assert.equal(evaluation.status, 200);
    assert.equal(evaluation.body.evaluations[0].execution.executed, false);
    assert.ok(evaluation.body.evaluations[0].risk.allowed === false || evaluation.body.evaluations[0].risk.executable === false);
    assert.equal(pipeline.getStatus().openPositions, 0);
  });

  await withDatabase(async (db) => {
    // A persistent environment kill switch keeps blocking even though the operational state is ON.
    const { app, pipeline } = harness({ db, mode: 'ON', configOverrides: { TRYN_RISK_KILL_SWITCH: 'true' } });
    const evaluation = await request(app)
      .post('/api/intelligence/evaluate')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ limit: 1 });
    assert.equal(evaluation.status, 200);
    assert.equal(evaluation.body.evaluations[0].execution.executed, false);
    assert.equal(pipeline.getStatus().openPositions, 0);
    assert.equal(pipeline.getStatus().killSwitch, true);
  });
});

// ---------------------------------------------------------------------------
// Criterion 7 — OFF blocks new scans and new paper entries
// ---------------------------------------------------------------------------

test('criterion 7: OFF blocks new scans and new evaluations through the orchestration path', async () => {
  await withDatabase(async (db) => {
    const { app, pipeline, operationalState, scans } = harness({ db });
    assert.equal(operationalState.get().mode, 'OFF');

    const scan = await request(app).post('/api/scan').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({});
    assert.equal(scan.status, 409);
    assert.equal(scan.body.error, 'system_off');
    assert.equal(scan.body.liveTradingEnabled, false);
    assert.equal(scans.count, 0, 'no provider work may happen while OFF');

    const evaluation = await request(app)
      .post('/api/intelligence/evaluate')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ limit: 3 });
    assert.equal(evaluation.status, 409);
    assert.equal(evaluation.body.error, 'system_off');

    // The pipeline refuses the cycle directly as well, so a caller that bypasses the route cannot
    // start one either.
    const direct = await pipeline.evaluateLatestScan({ limit: 3 });
    assert.equal(direct.status, 'blocked');
    assert.equal(direct.reason, 'system_off');
    assert.deepEqual(direct.evaluations, []);

    const counts = sampleCount(db);
    assert.deepEqual(counts, { fills: 0, positions: 0, decisions: 0, outcomes: 0 });
    assert.equal(pipeline.getStatus().openPositions, 0);
    assert.equal(pipeline.getStatus().operational, 'OFF');

    // Turning the system ON through the authorized endpoint restores the workflow.
    const on = await request(app).post('/api/system/mode').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ mode: 'ON' });
    assert.equal(on.status, 200);

    const rescanned = await request(app).post('/api/scan').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({});
    assert.equal(rescanned.status, 200);
    assert.equal(scans.count, 1);

    const evaluated = await request(app)
      .post('/api/intelligence/evaluate')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ limit: 1 });
    assert.equal(evaluated.status, 200);
    assert.equal(evaluated.body.evaluations[0].execution.executed, true);
    assert.equal(pipeline.getStatus().openPositions, 1);
  });
});

test('criterion 7: OFF blocks a new entry even when a decision would otherwise be executable', async () => {
  await withDatabase(async (db) => {
    const { pipeline, operationalState } = harness({ db, mode: 'ON' });
    // Open one position while ON to prove the gate only stops *new* work.
    const first = await pipeline.evaluateLatestScan({ limit: 1 });
    assert.equal(first.evaluations[0].execution.executed, true);
    const positionId = first.evaluations[0].execution.position.id;

    operationalState.set('OFF', { actor: 'operator', source: 'test' });
    const blocked = await pipeline.evaluateLatestScan({ limit: 1 });
    assert.equal(blocked.status, 'blocked');

    const counts = sampleCount(db);
    assert.equal(counts.positions, 1, 'OFF must not create another position');
    assert.equal(pipeline.getStatus().openPositions, 1);
    assert.equal(pipeline.positions.getPosition(positionId).status, 'open');
  });
});

// ---------------------------------------------------------------------------
// Criterion 8 — open positions keep their accounting when OFF is activated
// ---------------------------------------------------------------------------

test('criterion 8: activating OFF leaves open paper positions untouched and blocks only new work', async () => {
  await withDatabase(async (db) => {
    const { app, pipeline, operationalState } = harness({ db, mode: 'ON' });

    const opened = await request(app)
      .post('/api/intelligence/evaluate')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ limit: 1 });
    assert.equal(opened.body.evaluations[0].execution.executed, true);
    const positionId = opened.body.evaluations[0].execution.position.id;

    const before = {
      position: pipeline.positions.getPosition(positionId),
      account: pipeline.account.getBalance(),
      exposure: pipeline.positions.exposureUsd(),
      counts: sampleCount(db),
      journal: pipeline.journal.getRecent({ limit: 200 }).length
    };
    assert.equal(before.position.status, 'open');

    const off = await request(app)
      .post('/api/system/mode')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ mode: 'OFF', reason: 'criterion_8' });
    assert.equal(off.status, 200);
    assert.equal(off.body.mode, 'OFF');

    const after = {
      position: pipeline.positions.getPosition(positionId),
      account: pipeline.account.getBalance(),
      exposure: pipeline.positions.exposureUsd(),
      counts: sampleCount(db),
      journal: pipeline.journal.getRecent({ limit: 200 }).length
    };

    // Nothing was erased, re-priced or fabricated: the position is the same open position and the
    // simulated account is unchanged by the state switch.
    assert.equal(after.position.status, 'open');
    assert.equal(after.position.exitPrice, null);
    assert.equal(after.position.exitReason, null);
    assert.equal(after.position.realizedPnlUsd, null);
    assert.deepEqual(after.position.quantity, before.position.quantity);
    assert.deepEqual(after.position.entryPrice, before.position.entryPrice);
    assert.deepEqual(after.account, before.account);
    assert.equal(after.exposure, before.exposure);
    assert.deepEqual(after.counts, before.counts);
    assert.equal(after.journal, before.journal, 'the state switch is audited separately, not in the trade journal');
    assert.deepEqual(pipeline.getOutcomes(positionId), [], 'no outcome may be invented by switching OFF');

    // New work is refused.
    const blockedEntry = await request(app)
      .post('/api/intelligence/evaluate')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ limit: 1 });
    assert.equal(blockedEntry.status, 409);
    assert.equal(blockedEntry.body.error, 'system_off');

    // The open position stays manageable: monitoring marks it and a trusted price can still close it
    // (flatten-only semantics — OFF stops new exposure, it does not strand existing risk).
    // An unchanged trusted price: monitoring marks the position and takes no stop or exit action,
    // so the operator — not the state switch — decides when the position closes.
    pipeline.priceSource.recordObservation({
      tokenAddress: TOKEN_ADDRESS,
      priceUsd: before.position.entryPrice,
      observedAt: new Date(Date.now() - 500).toISOString(),
      providerFetchedAt: new Date(Date.now() - 500).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'criterion_8',
      source: 'criterion_8'
    });
    const monitored = await request(app)
      .post('/api/paper/monitor')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ limit: 5 });
    assert.equal(monitored.status, 200);
    assert.equal(monitored.body.status, 'ok');
    assert.equal(monitored.body.cycle[0].action, 'hold');
    assert.equal(
      pipeline.positions.getPosition(positionId).status,
      'open',
      'switching OFF must neither close the position nor invent an exit'
    );

    const closed = await request(app)
      .post(`/api/paper/positions/${positionId}/close`)
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ reason: 'operator_flatten_while_off' });
    assert.equal(closed.status, 200);
    assert.equal(closed.body.closed, true);
    assert.equal(pipeline.getStatus().openPositions, 0);

    // Closing while OFF is a real, audited paper exit and it did not change the operational state.
    assert.equal(operationalState.get().mode, 'OFF');
    const status = await request(app).get('/api/system/mode');
    assert.equal(status.body.mode, 'OFF');
  });
});

// ---------------------------------------------------------------------------
// Criterion 10 — no credential leaks
// ---------------------------------------------------------------------------

test('criterion 10: the operator credential never appears in responses, audit records or assets', async () => {
  await withDatabase(async (db) => {
    const { app, operationalState, pipeline } = harness({ db });

    const bodies = [];
    for (const routePath of ['/api/system/mode', '/api/status', '/api/intelligence/status', '/api/auth/session', '/api/health']) {
      const response = await request(app).get(routePath);
      bodies.push({ routePath, body: JSON.stringify(response.body), headers: JSON.stringify(response.headers) });
    }

    const failedLogin = await request(app).post('/api/auth/session').send({ token: 'not-the-operator-credential' });
    assert.equal(failedLogin.status, 401);
    bodies.push({ routePath: 'POST /api/auth/session', body: JSON.stringify(failedLogin.body), headers: JSON.stringify(failedLogin.headers) });

    const unauthorizedChange = await request(app).post('/api/system/mode').send({ mode: 'ON' });
    assert.equal(unauthorizedChange.status, 401);
    bodies.push({ routePath: 'POST /api/system/mode', body: JSON.stringify(unauthorizedChange.body), headers: JSON.stringify(unauthorizedChange.headers) });

    await request(app).post('/api/system/mode').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ mode: 'ON' });

    for (const entry of bodies) {
      assert.ok(!entry.body.includes(OPERATOR_TOKEN), `${entry.routePath} disclosed the operator credential in its body`);
      assert.ok(!entry.headers.includes(OPERATOR_TOKEN), `${entry.routePath} disclosed the operator credential in its headers`);
    }

    // The audit trail and the trade journal record the rejected attempt without the value.
    assert.ok(!JSON.stringify(operationalState.getAuditLog({ limit: 50 })).includes(OPERATOR_TOKEN));
    const journal = JSON.stringify(pipeline.journal.getRecent({ limit: 200 }));
    assert.ok(!journal.includes(OPERATOR_TOKEN), 'the journal must not record the credential');
    assert.ok(journal.includes('unauthorized'), 'a refused control attempt must still be auditable');
  });
});

test('criterion 10: no frontend asset embeds the operator credential or a credential literal', async () => {
  await withDatabase(async (db) => {
    const { app } = harness({ db });

    for (const file of FRONTEND_ASSETS) {
      const source = fs.readFileSync(path.join(FRONTEND_ROOT, file), 'utf8');
      assert.ok(!source.includes(OPERATOR_TOKEN), `${file} embeds the operator credential`);
      // A hardcoded credential would look like `x-tryn-control-token: '<literal>'`.
      assert.ok(
        !/x-tryn-control-token['"]?\s*[:=]\s*['"][^'"]+['"]/i.test(source),
        `${file} appears to assign a literal control credential`
      );
      const browserStorageAccess = /(\blocalStorage\b|\bsessionStorage\b)\s*[.[]/.test(source);
      if (file === 'app.js') {
        assert.ok(
          !browserStorageAccess || (source.includes("const STORAGE_KEY = 'tryn-floating-timer-v1'") && /window\.localStorage\.(getItem|setItem)\(STORAGE_KEY\)/.test(source)),
          'app.js may persist only the non-sensitive floating timer state'
        );
      } else {
        assert.ok(!browserStorageAccess, `${file} must not persist anything in browser storage`);
      }
    }
  });
});

test('criterion 10: the same-origin asset allowlist exposes only the frontend', async () => {
  await withDatabase(async (db) => {
    const { app } = harness({ db });

    const index = await request(app).get('/');
    assert.equal(index.status, 200);
    assert.match(index.headers['content-type'], /text\/html/);
    assert.match(index.text, /TRAVIS SCOTT/);
    assert.equal(index.headers['x-content-type-options'], 'nosniff');

    const client = await request(app).get('/api-client.js');
    assert.equal(client.status, 200);
    assert.match(client.headers['content-type'], /javascript/);

    // Nothing outside the allowlist is reachable, in particular not the environment file, the
    // database, the backend sources or the package metadata.
    for (const forbidden of [
      '/.env',
      '/.env.example',
      '/package.json',
      '/package-lock.json',
      '/backend/app.js',
      '/backend/config/index.js',
      '/data/tryn.db',
      '/tests/phase4-operational-state.test.js',
      '/README.md'
    ]) {
      const response = await request(app).get(forbidden);
      assert.equal(response.status, 404, `${forbidden} must not be reachable`);
      assert.ok(!/TRYN_SYSTEM_MODE|DATABASE_URL|"name": "tryn"/.test(response.text || ''), `${forbidden} leaked file contents`);
    }
  });
});

test('criterion 10: an instance that cannot verify its operational state reports it and refuses new work', async () => {
  await withDatabase(async (db) => {
    // The programmatic path: an app built without the persisted store. It must not claim to be ON,
    // it must not claim to be safely OFF, and — since Phase 4 security fix 1 — it must refuse new
    // work instead of continuing as Phase 3 did. `allowUnverifiedOperationalState` is the explicit,
    // test/library-only isolation for a store-less instance; a deployed instance never sets it.
    const config = createConfig(operatorConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' }));
    const app = createApp({ ...config, db });
    const status = await request(app).get('/api/system/mode');
    assert.equal(status.status, 200);
    assert.equal(status.body.mode, 'UNMANAGED');
    assert.equal(status.body.operational, null);
    assert.equal(status.body.available, false);
    assert.equal(status.body.verified, false);
    assert.equal(status.body.controlGate.allowed, false);
    assert.equal(status.body.controlGate.decision, 'unavailable');
    assert.equal(status.body.liveTradingEnabled, false);

    for (const path of ['/api/scan', '/api/intelligence/evaluate']) {
      const refused = await request(app).post(path).set(OPERATOR_HEADER, OPERATOR_TOKEN).send({});
      assert.equal(refused.status, 503, path);
      assert.equal(refused.body.error, 'operational_state_unavailable', path);
      assert.equal(refused.body.controlAvailable, false, path);
      assert.equal(refused.body.liveTradingEnabled, false, path);
    }

    const change = await request(app)
      .post('/api/system/mode')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ mode: 'ON' });
    assert.equal(change.status, 503);
    assert.equal(change.body.error, 'operational_state_unavailable');
  });
});
