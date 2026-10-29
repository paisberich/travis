/**
 * Phase 4 — security fix 1: the operational gate fails closed.
 *
 * An instance that cannot *verify* its operational state must not run new discovery scans, new
 * evaluation cycles or open new paper positions. This suite proves that for every shape of
 * "cannot verify": no store at all, a store whose read throws, a malformed value, a missing row
 * and a state that becomes unverifiable in the middle of a cycle.
 *
 * It also proves the surrounding guarantees did not regress: a verified OFF is still `system_off`,
 * a verified ON still lets the risk gate and the kill switch decide (and never overrides them),
 * open positions keep their accounting while new work is refused, and authentication, session and
 * CSRF protection stay effective — an unknown state is never an unauthenticated control surface.
 *
 * Everything is deterministic: an in-memory SQLite database, an injected market stub and an
 * offline decision provider. No network access, no provider credential, LIVE never enabled.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createConfig } = require('../backend/config');
const { initializeDatabase } = require('../backend/db');
const { createApp } = require('../backend/app');
const { createIntelligencePipeline, createHeuristicProvider } = require('../backend/intelligence');
const {
  createOperationalStateStore,
  createOperationalGate,
  OPERATIONAL_STATE_UNAVAILABLE,
  SYSTEM_OFF
} = require('../backend/system/operational-state');
const { createSessionManager, SESSION_COOKIE, CSRF_HEADER } = require('../backend/auth/sessions');
const { OPERATOR_HEADER, OPERATOR_TOKEN, operatorConfig } = require('./helpers/operator');
const { TOKEN_ADDRESS, makeCandidate } = require('./helpers/market');

const UNAVAILABLE_ERROR = 'operational_state_unavailable';

async function withDatabase(run) {
  const db = await initializeDatabase(':memory:');
  try {
    return await run(db);
  } finally {
    db.close();
  }
}

function counts(db) {
  return {
    positions: db.prepare('SELECT COUNT(*) AS count FROM paper_positions').get().count,
    fills: db.prepare('SELECT COUNT(*) AS count FROM paper_fills').get().count,
    decisions: db.prepare('SELECT COUNT(*) AS count FROM decision_records').get().count
  };
}

/** Breaks the persisted value so it can no longer be understood. */
function corruptState(db) {
  db.prepare("UPDATE system_metadata SET value = 'YES' WHERE key = 'operational_state'").run();
}

/** Removes the persisted row entirely: the state was never recorded. */
function deleteState(db) {
  db.prepare("DELETE FROM system_metadata WHERE key = 'operational_state'").run();
}

/** Makes the read itself throw, which is what an unavailable store looks like. */
function breakStateRead(db) {
  db.exec('ALTER TABLE system_metadata RENAME TO system_metadata_hidden');
}

/**
 * A managed app + pipeline around a real store, plus a market stub that counts provider work so a
 * refused request can be proven never to have called out.
 *
 * `operationalState: null` builds the store-less (unmanaged) instance, which is exactly the case
 * this security fix is about.
 */
function harness({
  db,
  mode = null,
  store = undefined,
  provider = null,
  sessionManager = null,
  candidates = [makeCandidate()],
  configOverrides = {},
  operatorToken = OPERATOR_TOKEN
} = {}) {
  const overrides = {
    TRYN_SYSTEM_MODE: 'PAPER',
    TRYN_LOG_LEVEL: 'error',
    TRYN_PAPER_PRICE_MAX_AGE_MS: '3600000',
    TRYN_API_EVALUATE_MIN_INTERVAL_MS: '0',
    ...(operatorToken === null ? { TRYN_CONTROL_TOKEN: '' } : {}),
    ...configOverrides
  };
  const config = createConfig(operatorToken === null ? overrides : operatorConfig(overrides));

  const operationalState = store === undefined ? createOperationalStateStore({ db }) : store;
  if (operationalState && mode) operationalState.set(mode, { actor: 'test_setup', source: 'test' });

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

  const pipeline = createIntelligencePipeline({
    config,
    db,
    marketIntelligence,
    operationalState,
    provider
  });
  const app = createApp({
    ...config,
    db,
    marketIntelligence,
    intelligencePipeline: pipeline,
    operationalState,
    sessionManager
  });

  return { app, config, pipeline, operationalState, scans, db };
}

/** A login helper: exchanges the credential for the session cookie + CSRF value. */
async function login(app) {
  const response = await request(app).post('/api/auth/session').send({ token: OPERATOR_TOKEN });
  assert.equal(response.status, 200);
  const header = Array.isArray(response.headers['set-cookie']) ? response.headers['set-cookie'][0] : response.headers['set-cookie'];
  const cookie = header.split(';')[0];
  assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=`));
  return { cookie, csrfToken: response.body.csrfToken };
}

// ---------------------------------------------------------------------------
// Criteria 1, 2 and 4 — a missing state store rejects new scans and new evaluations
// ---------------------------------------------------------------------------

test('criterion 1/2: an instance without a state store refuses new scans and never calls the provider', async () => {
  await withDatabase(async (db) => {
    const { app, pipeline, scans } = harness({ db, store: null });

    const scan = await request(app).post('/api/scan').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({});
    assert.equal(scan.status, 503);
    assert.equal(scan.body.error, UNAVAILABLE_ERROR);
    assert.equal(scan.body.controlAvailable, false);
    assert.equal(scan.body.liveTradingEnabled, false);
    assert.equal(scans.count, 0, 'no provider work may happen while the state cannot be verified');
    assert.deepEqual(counts(db), { positions: 0, fills: 0, decisions: 0 });

    // The state is unknown, not OFF: the published mode must not claim a verified OFF.
    const mode = await request(app).get('/api/system/mode');
    assert.equal(mode.status, 200);
    assert.equal(mode.body.mode, 'UNMANAGED');
    assert.equal(mode.body.verified, false);
    assert.equal(mode.body.controlGate.allowed, false);
    assert.equal(mode.body.controlGate.decision, 'unavailable');
    assert.equal(mode.body.liveTradingEnabled, false);

    assert.equal(pipeline.getStatus().operational, 'unavailable');
    assert.equal(pipeline.getStatus().openPositions, 0);
  });
});

test('criterion 2: an instance without a state store refuses new evaluation cycles', async () => {
  await withDatabase(async (db) => {
    const { app, pipeline } = harness({ db, store: null });

    const evaluation = await request(app)
      .post('/api/intelligence/evaluate')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ limit: 3 });
    assert.equal(evaluation.status, 503);
    assert.equal(evaluation.body.error, UNAVAILABLE_ERROR);
    assert.equal(evaluation.body.liveTradingEnabled, false);
    assert.deepEqual(counts(db), { positions: 0, fills: 0, decisions: 0 });

    const direct = await pipeline.evaluateLatestScan({ limit: 3 });
    assert.equal(direct.status, 'blocked');
    assert.equal(direct.reason, UNAVAILABLE_ERROR);
    assert.deepEqual(direct.evaluations, []);
    assert.deepEqual(counts(db), { positions: 0, fills: 0, decisions: 0 });
  });
});

// ---------------------------------------------------------------------------
// Criterion 3 — an unknown or malformed operational state fails closed
// ---------------------------------------------------------------------------

test('criterion 3: a malformed, missing or unreadable operational state is never treated as ON or OFF', async () => {
  for (const [label, breakIt] of [
    ['a malformed value', corruptState],
    ['a missing row', deleteState],
    ['an unreadable store', breakStateRead]
  ]) {
    await withDatabase(async (db) => {
      const { app, pipeline, operationalState, scans } = harness({ db, mode: 'ON' });
      // While the state is readable and ON the workflow is available, so the break below is the
      // only reason anything is refused.
      assert.equal(pipeline.getStatus().operational, 'ON');

      breakIt(db);

      assert.equal(operationalState.isOn(), false, `${label}: an unverifiable state must never read as ON`);
      assert.equal(operationalState.isVerifiedOn(), false, label);
      assert.equal(operationalState.status().available, false, label);
      assert.equal(operationalState.status().mode, 'UNKNOWN', `${label}: it must not be reported as OFF`);
      assert.equal(pipeline.getStatus().operational, 'unavailable', label);

      const published = await request(app).get('/api/system/mode');
      assert.equal(published.body.mode, 'UNKNOWN', label);
      assert.equal(published.body.verified, false, label);
      assert.equal(published.body.operational, false, label);

      const scan = await request(app).post('/api/scan').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({});
      assert.equal(scan.status, 503, label);
      assert.equal(scan.body.error, UNAVAILABLE_ERROR, label);
      assert.notEqual(scan.body.error, SYSTEM_OFF, `${label}: an unknown state is not OFF`);

      const evaluation = await request(app)
        .post('/api/intelligence/evaluate')
        .set(OPERATOR_HEADER, OPERATOR_TOKEN)
        .send({ limit: 1 });
      assert.equal(evaluation.status, 503, label);
      assert.equal(evaluation.body.error, UNAVAILABLE_ERROR, label);

      assert.equal(scans.count, 0, label);
      assert.deepEqual(counts(db), { positions: 0, fills: 0, decisions: 0 }, label);
    });
  }
});

test('criterion 3: the gate reports ON / OFF / unavailable explicitly', () => {
  const on = createOperationalGate({ operationalState: { status: () => ({ available: true, verified: true, operational: true, mode: 'ON' }) } });
  assert.deepEqual(
    { decision: on.check().decision, allowed: on.check().allowed },
    { decision: 'on', allowed: true }
  );

  const off = createOperationalGate({ operationalState: { status: () => ({ available: true, verified: true, operational: false, mode: 'OFF' }) } });
  assert.deepEqual(
    { decision: off.check().decision, allowed: off.check().allowed, code: off.check().code, status: off.check().status },
    { decision: 'off', allowed: false, code: SYSTEM_OFF, status: 409 }
  );

  for (const unverified of [
    { status: () => ({ available: false, verified: false, operational: false, mode: 'UNKNOWN' }) },
    { status: () => { throw new Error('state read failed'); } },
    null
  ]) {
    const gate = createOperationalGate({ operationalState: unverified });
    const decision = gate.check();
    assert.equal(decision.allowed, false);
    assert.equal(decision.decision, 'unavailable');
    assert.equal(decision.code, OPERATIONAL_STATE_UNAVAILABLE);
    assert.equal(decision.status, 503);
    assert.equal(gate.isOperational(), false);
  }
});

test('criterion 3: the store-less opt-out is explicit, never environmental and ignored in production', () => {
  const storeless = createOperationalGate({ operationalState: null });
  assert.equal(storeless.check().allowed, false, 'the default must fail closed');

  const optedOut = createOperationalGate({ operationalState: null, allowUnverifiedOperationalState: true });
  assert.equal(optedOut.check().allowed, true, 'the explicit library/test opt-out is honoured');
  assert.equal(optedOut.check().decision, 'unverified_allowed');

  const inProduction = createOperationalGate({
    operationalState: null,
    allowUnverifiedOperationalState: true,
    nodeEnv: 'production'
  });
  assert.equal(inProduction.check().allowed, false, 'production must never opt out of the gate');

  // The flag is not read from the environment: an instance that only sets an env var still fails
  // closed.
  const previous = process.env.TRYN_ALLOW_UNVERIFIED_OPERATIONAL_STATE;
  process.env.TRYN_ALLOW_UNVERIFIED_OPERATIONAL_STATE = 'true';
  try {
    const fromEnv = createOperationalGate({ operationalState: null });
    assert.equal(fromEnv.check().allowed, false, 'no environment variable may open the gate');
  } finally {
    if (previous === undefined) delete process.env.TRYN_ALLOW_UNVERIFIED_OPERATIONAL_STATE;
    else process.env.TRYN_ALLOW_UNVERIFIED_OPERATIONAL_STATE = previous;
  }
});

test('criterion 3: the entrypoint wiring gates a new installation, and a missed injection fails closed', async () => {
  // This mirrors backend/index.js exactly: a fresh database, a real store injected, and no
  // unverified opt-out anywhere in the configuration.
  const db = await initializeDatabase(':memory:');
  try {
    const config = createConfig({
      TRYN_SYSTEM_MODE: 'PAPER',
      TRYN_LOG_LEVEL: 'error',
      TRYN_CONTROL_TOKEN: OPERATOR_TOKEN,
      TRYN_API_EVALUATE_MIN_INTERVAL_MS: '0'
    });
    assert.equal(
      config.allowUnverifiedOperationalState,
      undefined,
      'no configuration key may open the operational gate'
    );

    const scans = { count: 0 };
    const candidates = [makeCandidate()];
    const marketIntelligence = {
      scan: async () => {
        scans.count += 1;
        return { status: 'ok', scannedAt: new Date().toISOString(), candidates, rejected: [], warnings: [], snapshotsPersisted: 0 };
      },
      getLatestScan: () => ({ status: 'ok', scannedAt: new Date().toISOString(), candidates })
    };

    const operationalState = createOperationalStateStore({ db });
    assert.equal(operationalState.get().verified, true, 'a new installation has a verified state');
    assert.equal(operationalState.get().mode, 'OFF');

    const pipeline = createIntelligencePipeline({ config, db, marketIntelligence, operationalState });
    const app = createApp({ ...config, db, marketIntelligence, intelligencePipeline: pipeline, operationalState });

    const scan = await request(app).post('/api/scan').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({});
    assert.equal(scan.status, 409);
    assert.equal(scan.body.error, SYSTEM_OFF);
    assert.equal(scans.count, 0);

    // A future orchestrator that constructs the app and forgets to inject the store must not run
    // unguarded: the gates refuse instead of allowing the work.
    const forgotten = createIntelligencePipeline({ config, db, marketIntelligence });
    const unguarded = createApp({ ...config, db, marketIntelligence, intelligencePipeline: forgotten });
    const refused = await request(unguarded).post('/api/scan').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({});
    assert.equal(refused.status, 503);
    assert.equal(refused.body.error, UNAVAILABLE_ERROR);
    assert.equal(scans.count, 0);
    assert.deepEqual(counts(db), { positions: 0, fills: 0, decisions: 0 });
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// Criterion 4 — a database or state-read error rejects new work
// ---------------------------------------------------------------------------

test('criterion 4: a state-read error refuses new work and reports the control as unavailable', async () => {
  await withDatabase(async (db) => {
    const { app, pipeline, scans } = harness({ db, mode: 'ON' });
    breakStateRead(db);

    const status = await request(app).get('/api/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.operational, 'unavailable');
    assert.equal(status.body.operationalControl, 'unavailable');
    assert.equal(status.body.liveTradingEnabled, false);

    const scan = await request(app).post('/api/scan').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({});
    assert.equal(scan.status, 503);
    assert.equal(scan.body.error, UNAVAILABLE_ERROR);
    assert.equal(scan.body.operationalState.verified, false);
    assert.ok(scan.body.operationalState.stateError, 'the refusal must name the read failure');
    assert.equal(scans.count, 0);

    const direct = await pipeline.evaluateLatestScan({ limit: 1 });
    assert.equal(direct.status, 'blocked');
    assert.equal(direct.reason, UNAVAILABLE_ERROR);
    assert.deepEqual(counts(db), { positions: 0, fills: 0, decisions: 0 });
  });
});

// ---------------------------------------------------------------------------
// Criterion 5 — direct pipeline calls cannot bypass the gate
// ---------------------------------------------------------------------------

test('criterion 5: a direct pipeline call cannot start a cycle, a decision or a position', async () => {
  await withDatabase(async (db) => {
    const { pipeline } = harness({ db, store: null });

    const evaluation = await pipeline.evaluateCandidate(makeCandidate());
    assert.equal(evaluation.blocked, true);
    assert.equal(evaluation.reason, UNAVAILABLE_ERROR);
    assert.equal(evaluation.execution.executed, false);
    assert.equal(evaluation.execution.reason, UNAVAILABLE_ERROR);

    // No decision provider ran and no record was written: the refusal happens before the cycle.
    assert.deepEqual(counts(db), { positions: 0, fills: 0, decisions: 0 });
    assert.deepEqual(pipeline.journal.getRecent({ limit: 50 }), []);
  });
});

test('criterion 5: a monitor cycle can never open new exposure even while the state is unknown', async () => {
  await withDatabase(async (db) => {
    const { app, pipeline } = harness({ db, store: null });

    const monitored = await request(app).post('/api/paper/monitor').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ limit: 5 });
    assert.equal(monitored.status, 200, 'monitoring stays available: it can only mark or close');
    assert.equal(monitored.body.status, 'ok');
    assert.equal(monitored.body.monitored, 0);
    assert.deepEqual(counts(db), { positions: 0, fills: 0, decisions: 0 });
    assert.equal(pipeline.getStatus().openPositions, 0);
    assert.ok(!('openPosition' in pipeline.positions), 'no exported handle may open a position');
  });
});

// ---------------------------------------------------------------------------
// Criterion 6 — no new paper position while the state is unknown
// ---------------------------------------------------------------------------

test('criterion 6: a state that becomes unverifiable mid-cycle is refused at the entry itself', async () => {
  await withDatabase(async (db) => {
    // The decision provider breaks the persisted state while the cycle is in flight, which is the
    // only way to reach the last line of defence in front of a new paper entry.
    const heuristic = createHeuristicProvider({});
    const provider = {
      name: heuristic.name,
      model: heuristic.model,
      enabled: true,
      offline: true,
      async decide(input) {
        corruptState(db);
        return heuristic.decide(input);
      }
    };

    const { pipeline } = harness({ db, mode: 'ON', provider });
    const result = await pipeline.evaluateLatestScan({ limit: 1 });

    assert.equal(result.evaluations.length, 1);
    const [evaluation] = result.evaluations;
    assert.equal(evaluation.execution.executed, false, 'no position may be opened');
    assert.equal(evaluation.execution.reason, UNAVAILABLE_ERROR);
    assert.equal(counts(db).positions, 0);
    assert.equal(counts(db).fills, 0, 'no simulated fill may be written');
    // The AI decision was produced while the state was still ON, so the cycle did start; the entry
    // was refused at the last line.
    assert.equal(counts(db).decisions, 1);
    assert.equal(pipeline.getStatus().openPositions, 0);
  });
});

test('criterion 6: a store-less pipeline cannot open a position even with an executable decision', async () => {
  await withDatabase(async (db) => {
    const { pipeline } = harness({ db, store: null });
    const direct = await pipeline.evaluateCandidate(makeCandidate());
    assert.equal(direct.blocked, true);
    assert.equal(direct.execution.executed, false);
    assert.equal(counts(db).positions, 0);
  });
});

// ---------------------------------------------------------------------------
// Criterion 7 — a verified OFF still blocks new work
// ---------------------------------------------------------------------------

test('criterion 7: a verified OFF answers system_off, calls no provider and opens nothing', async () => {
  await withDatabase(async (db) => {
    const { app, pipeline, operationalState, scans } = harness({ db, mode: 'OFF' });
    assert.equal(operationalState.get().verified, true);
    assert.equal(operationalState.get().mode, 'OFF');

    const scan = await request(app).post('/api/scan').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({});
    assert.equal(scan.status, 409);
    assert.equal(scan.body.error, SYSTEM_OFF);
    assert.equal(scan.body.operationalState.mode, 'OFF');
    assert.equal(scan.body.operationalState.verified, true);
    assert.equal(scans.count, 0);

    const evaluation = await request(app)
      .post('/api/intelligence/evaluate')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ limit: 1 });
    assert.equal(evaluation.status, 409);
    assert.equal(evaluation.body.error, SYSTEM_OFF);

    const direct = await pipeline.evaluateLatestScan({ limit: 1 });
    assert.equal(direct.status, 'blocked');
    assert.equal(direct.reason, SYSTEM_OFF);
    assert.equal(pipeline.getStatus().operational, 'OFF');
    assert.deepEqual(counts(db), { positions: 0, fills: 0, decisions: 0 });
  });
});

// ---------------------------------------------------------------------------
// Criterion 8 — a verified ON allows eligible work only when the risk gate and kill switch permit
// ---------------------------------------------------------------------------

test('criterion 8: ON permits an eligible paper entry only while the risk gate and kill switch allow it', async () => {
  await withDatabase(async (db) => {
    const allowed = harness({ db, mode: 'ON' });
    const opened = await allowed.pipeline.evaluateLatestScan({ limit: 1 });
    assert.equal(opened.evaluations[0].execution.executed, true);
    assert.equal(counts(db).positions, 1);
    assert.equal(allowed.pipeline.getStatus().operational, 'ON');
  });

  await withDatabase(async (db) => {
    // The same ON state cannot override the independent risk authority.
    const halted = harness({ db, mode: 'ON', configOverrides: { TRYN_RISK_KILL_SWITCH: 'true' } });
    const blocked = await halted.pipeline.evaluateLatestScan({ limit: 1 });
    assert.equal(blocked.evaluations.length, 1);
    assert.equal(blocked.evaluations[0].execution.executed, false);
    assert.ok(
      blocked.evaluations[0].risk.allowed === false || blocked.evaluations[0].risk.executable === false,
      'the risk gate must still reject while the operational state is ON'
    );
    assert.ok(blocked.evaluations[0].risk.reasons.some((reason) => reason.code === 'kill_switch'));
    assert.equal(halted.pipeline.getStatus().killSwitch, true);
    assert.equal(counts(db).positions, 0);

    // Engaging the kill switch through the route is still an operator action, and it is not
    // gated by the operational state (an emergency stop must always be reachable).
    const engaged = await request(halted.app)
      .post('/api/control/kill-switch')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ engaged: true, reason: 'fail_closed_suite' });
    assert.equal(engaged.status, 200);
    assert.equal(engaged.body.killSwitch, true);

    // And the route refuses an unauthorized emergency stop even with the state ON.
    const anonymous = await request(halted.app).post('/api/control/kill-switch').send({ engaged: false });
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.error, 'unauthorized');
    assert.equal(halted.pipeline.getStatus().killSwitch, true, 'an anonymous release must not work');
  });
});

// ---------------------------------------------------------------------------
// Criterion 9 — existing positions keep their accounting when new work is blocked
// ---------------------------------------------------------------------------

test('criterion 9: open positions keep their accounting while new work is refused as unknown', async () => {
  await withDatabase(async (db) => {
    const { app, pipeline } = harness({ db, mode: 'ON' });

    const opened = await pipeline.evaluateLatestScan({ limit: 1 });
    assert.equal(opened.evaluations[0].execution.executed, true);
    const positionId = opened.evaluations[0].execution.position.id;

    const before = {
      position: pipeline.positions.getPosition(positionId),
      account: pipeline.account.getBalance(),
      exposure: pipeline.positions.exposureUsd(),
      counts: counts(db)
    };
    assert.equal(before.position.status, 'open');

    corruptState(db);

    const refusedScan = await request(app).post('/api/scan').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({});
    assert.equal(refusedScan.status, 503);
    const refusedEvaluation = await request(app)
      .post('/api/intelligence/evaluate')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ limit: 1 });
    assert.equal(refusedEvaluation.status, 503);

    const after = {
      position: pipeline.positions.getPosition(positionId),
      account: pipeline.account.getBalance(),
      exposure: pipeline.positions.exposureUsd(),
      counts: counts(db)
    };

    assert.equal(after.position.status, 'open');
    assert.equal(after.position.exitPrice, null);
    assert.equal(after.position.exitReason, null);
    assert.equal(after.position.realizedPnlUsd, null);
    assert.deepEqual(after.position.quantity, before.position.quantity);
    assert.deepEqual(after.position.entryPrice, before.position.entryPrice);
    assert.deepEqual(after.account, before.account);
    assert.equal(after.exposure, before.exposure);
    assert.deepEqual(after.counts, before.counts, 'nothing may be invented while the state is unknown');
    assert.deepEqual(pipeline.getOutcomes(positionId), []);

    // Monitoring and a trusted-price close stay available: an unknown state freezes new exposure,
    // it does not strand existing risk.
    pipeline.priceSource.recordObservation({
      tokenAddress: TOKEN_ADDRESS,
      priceUsd: before.position.entryPrice,
      observedAt: new Date(Date.now() - 500).toISOString(),
      providerFetchedAt: new Date(Date.now() - 500).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'fail_closed_suite',
      source: 'fail_closed_suite'
    });
    const monitored = await request(app).post('/api/paper/monitor').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ limit: 5 });
    assert.equal(monitored.status, 200);
    assert.equal(monitored.body.status, 'ok');
    assert.equal(pipeline.positions.getPosition(positionId).status, 'open');

    const closed = await request(app)
      .post(`/api/paper/positions/${positionId}/close`)
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ reason: 'operator_flatten_while_unknown' });
    assert.equal(closed.status, 200);
    assert.equal(closed.body.closed, true);
    assert.equal(pipeline.getStatus().openPositions, 0);
    // A read-only operational view stays public while the state is unknown.
    const published = await request(app).get('/api/system/mode');
    assert.equal(published.status, 200);
    assert.equal(published.body.mode, 'UNKNOWN');
  });
});

// ---------------------------------------------------------------------------
// Criterion 10 — existing authentication, session and CSRF protections stay effective
// ---------------------------------------------------------------------------

test('criterion 10: an unknown state is never an unauthenticated control surface', async () => {
  await withDatabase(async (db) => {
    // Nothing about an unverifiable state may relax the operator gate.
    const { app, scans } = harness({ db, store: null });

    for (const path of ['/api/scan', '/api/intelligence/evaluate']) {
      const anonymous = await request(app).post(path).send({});
      assert.equal(anonymous.status, 401, path);
      assert.equal(anonymous.body.error, 'unauthorized', path);

      const wrong = await request(app).post(path).set(OPERATOR_HEADER, 'x'.repeat(OPERATOR_TOKEN.length)).send({});
      assert.equal(wrong.status, 401, path);
      assert.equal(wrong.body.error, 'unauthorized', path);
    }
    assert.equal(scans.count, 0);
    assert.deepEqual(counts(db), { positions: 0, fills: 0, decisions: 0 });
  });

  await withDatabase(async (db) => {
    // With no credential configured server-side the control surface stays disabled — never a
    // fail-open and never a fail-unknown that leaks the difference.
    const { app } = harness({ db, store: null, operatorToken: null });
    const response = await request(app).post('/api/scan').send({});
    assert.equal(response.status, 503);
    assert.equal(response.body.error, 'control_disabled');
  });
});

test('criterion 10: a cookie-authenticated request still needs its CSRF value, and an unknown state still refuses', async () => {
  await withDatabase(async (db) => {
    const store = createOperationalStateStore({ db });
    const sessionManager = createSessionManager({ db, operatorToken: OPERATOR_TOKEN });
    const { app } = harness({ db, mode: 'ON', store, sessionManager });

    const session = await login(app);

    const withoutCsrf = await request(app)
      .post('/api/system/mode')
      .set('Cookie', session.cookie)
      .send({ mode: 'OFF' });
    assert.equal(withoutCsrf.status, 403);
    assert.equal(withoutCsrf.body.error, 'invalid_csrf');

    const withCsrf = await request(app)
      .post('/api/system/mode')
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER, session.csrfToken)
      .send({ mode: 'OFF' });
    assert.equal(withCsrf.status, 200);
    assert.equal(withCsrf.body.mode, 'OFF');

    // Break the state. An unknown state is refused for new work, the CSRF requirement is still
    // enforced, and authority does not substitute for a verifiable state.
    corruptState(db);

    const publishedUnknown = await request(app).get('/api/system/mode');
    assert.equal(publishedUnknown.body.mode, 'UNKNOWN');
    assert.equal(publishedUnknown.body.verified, false);

    const authorizedButUnknown = await request(app)
      .post('/api/scan')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({});
    assert.equal(authorizedButUnknown.status, 503);
    assert.equal(authorizedButUnknown.body.error, UNAVAILABLE_ERROR);

    const stillNeedsCsrf = await request(app)
      .post('/api/scan')
      .set('Cookie', session.cookie)
      .send({});
    assert.equal(stillNeedsCsrf.status, 403);
    assert.equal(stillNeedsCsrf.body.error, 'invalid_csrf');

    // The mode-change route stays the documented recovery path: an authorized, CSRF-correct change
    // re-establishes a verified state instead of leaving the instance stranded.
    const recovered = await request(app)
      .post('/api/system/mode')
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER, session.csrfToken)
      .send({ mode: 'ON', reason: 'operator_recovery' });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.mode, 'ON');
    assert.equal(recovered.body.verified, true);

    const afterRecovery = await request(app).post('/api/scan').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({});
    assert.equal(afterRecovery.status, 200);

    // The audit trail and responses never carry a credential or a session value.
    const responses = JSON.stringify([withCsrf.body, authorizedButUnknown.body, recovered.body]);
    assert.ok(!responses.includes(OPERATOR_TOKEN));
    assert.ok(!responses.includes(session.csrfToken));
    assert.ok(!responses.includes(session.cookie.split('=')[1]));
  });
});
