const test = require('node:test');
const assert = require('node:assert/strict');

const { createConfig } = require('../backend/config');
const { createAutonomyScheduler } = require('../backend/system/autonomy-scheduler');
const { createShutdownController } = require('../backend/index');
const { initializeDatabase } = require('../backend/db');
const { createIntelligencePipeline } = require('../backend/intelligence');
const { createOperationalStateStore } = require('../backend/system/operational-state');
const { makeCandidate } = require('./helpers/market');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeTimers() {
  let nextId = 1;
  const intervals = new Map();
  return {
    intervals,
    setInterval(callback, delay) {
      const id = nextId++;
      intervals.set(id, { callback, delay });
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
    tick(delay) {
      for (const interval of [...intervals.values()]) {
        if (interval.delay === delay) interval.callback();
      }
    }
  };
}

function enabledConfig(overrides = {}) {
  return {
    autonomy: {
      enabled: true,
      monitorIntervalMs: 10_000,
      scanIntervalMs: 20_000,
      evaluateIntervalMs: 30_000,
      ...overrides
    },
    api: { evaluateMaxCandidates: 7, evaluateBudgetMs: 5_000 }
  };
}

function operationalState(mode = 'ON') {
  return { status: () => ({ available: true, verified: true, operational: mode === 'ON', mode }) };
}

function services(overrides = {}) {
  const events = [];
  const scans = { result: null, version: 0 };
  return {
    events,
    scans,
    marketIntelligence: {
      async scan() {
        events.push('scan');
        scans.result = { status: 'ok', scannedAt: `2026-02-03T04:05:${String(6 + scans.version).padStart(2, '0')}.000Z`, candidates: [{ id: scans.version + 1 }] };
        scans.version += 1;
        return scans.result;
      },
      getLatestScan() { return scans.result; },
      getLatestScanVersion() { return scans.version; },
      ...overrides.marketIntelligence
    },
    intelligencePipeline: {
      async monitorOpenPositions() { events.push('monitor'); return { status: 'ok' }; },
      async evaluateLatestScan(options) { events.push(['evaluate', options]); return { status: 'ok', evaluatedCount: 1 }; },
      ...overrides.intelligencePipeline
    }
  };
}

function schedulerFor({ config = enabledConfig(), timers = fakeTimers(), state = operationalState(), svc = services(), evaluateGuard = { acquire: () => ({ ok: true, release() {} }) }, logger = { info() {}, warn() {}, error() {} } } = {}) {
  const scheduler = createAutonomyScheduler({
    config,
    timers,
    autonomyPaused: false,
    operationalState: state,
    marketIntelligence: svc.marketIntelligence,
    intelligencePipeline: svc.intelligencePipeline,
    evaluateGuard,
    logger
  });
  return { scheduler, timers, svc };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

test('scheduler is disabled by default and validated config exposes safe intervals', () => {
  const config = createConfig({ NODE_ENV: 'test' });
  assert.deepEqual(config.autonomy, {
    enabled: false,
    monitorIntervalMs: 60_000,
    scanIntervalMs: 300_000,
    evaluateIntervalMs: 300_000
  });
  const { scheduler, timers } = schedulerFor({ config });
  assert.deepEqual(scheduler.start(), { ok: true, started: false, reason: 'disabled' });
  assert.equal(timers.intervals.size, 0);
});

test('explicitly enabled scheduler starts exactly the intended timers once', async () => {
  const { scheduler, timers } = schedulerFor();
  assert.deepEqual(scheduler.start(), { ok: true, started: true });
  assert.deepEqual([...timers.intervals.values()].map((entry) => entry.delay), [10_000, 20_000, 30_000]);
  assert.deepEqual(scheduler.start(), { ok: true, started: true, alreadyStarted: true });
  assert.equal(timers.intervals.size, 3);
  const stopping = scheduler.stop();
  assert.strictEqual(scheduler.stop(), stopping);
  await stopping;
  assert.equal(timers.intervals.size, 0);
});

test('a second enabled scheduler instance cannot start while the first is active', async () => {
  const first = schedulerFor();
  const second = schedulerFor();
  assert.equal(first.scheduler.start().started, true);
  assert.deepEqual(second.scheduler.start(), { ok: false, started: false, reason: 'scheduler_already_running' });
  await first.scheduler.stop();
  assert.equal(second.scheduler.start().started, true);
  await second.scheduler.stop();
});

test('same-task timer triggers are single-flight and stop prevents further triggers', async () => {
  const gate = deferred();
  let calls = 0;
  const svc = services({ intelligencePipeline: {
    async monitorOpenPositions() { calls += 1; await gate.promise; return { status: 'ok' }; }
  } });
  const { scheduler, timers } = schedulerFor({ svc });
  scheduler.start();
  const first = scheduler.trigger('monitor');
  const second = scheduler.trigger('monitor');
  assert.strictEqual(first, second);
  await flush();
  assert.equal(calls, 1);
  const draining = scheduler.stop();
  timers.tick(10_000);
  assert.deepEqual(await scheduler.trigger('monitor'), { ok: false, reason: 'scheduler_stopped' });
  gate.resolve();
  assert.deepEqual(await draining, { ok: true });
  assert.equal(timers.intervals.size, 0);
});

test('one task failure is sanitized and does not stop unrelated scheduled work', async () => {
  const logs = [];
  const svc = services({ intelligencePipeline: {
    async monitorOpenPositions() { throw new Error('sensitive provider data must not be logged'); }
  } });
  const { scheduler } = schedulerFor({ svc, logger: { info() {}, warn(meta) { logs.push(meta); }, error() {} } });
  scheduler.start();
  assert.deepEqual(await scheduler.trigger('monitor'), { ok: false, reason: 'task_failed' });
  assert.equal((await scheduler.trigger('scan')).ok, true);
  assert.deepEqual((await scheduler.trigger('evaluate')).ok, true);
  assert.equal(logs.length, 1);
  assert.equal(JSON.stringify(logs).includes('sensitive'), false);
  await scheduler.stop();
});

test('monitoring remains eligible while operational state is verified OFF', async () => {
  const svc = services();
  const { scheduler } = schedulerFor({ state: operationalState('OFF'), svc });
  scheduler.start();
  assert.equal((await scheduler.trigger('monitor')).ok, true);
  assert.deepEqual(svc.events, ['monitor']);
  await scheduler.stop();
});

test('scans and evaluations fail closed in OFF or unverifiable state', async () => {
  for (const state of [operationalState('OFF'), null, { status() { throw new Error('unavailable'); } }, { isVerifiedOn() { return false; } }]) {
    const svc = services();
    const { scheduler } = schedulerFor({ state, svc });
    scheduler.start();
    try {
      assert.deepEqual(await scheduler.trigger('scan'), { ok: false, reason: 'operational_state_blocked' });
      assert.deepEqual(await scheduler.trigger('evaluate'), { ok: false, reason: 'operational_state_blocked' });
      assert.deepEqual(svc.events, []);
    } finally {
      await scheduler.stop();
    }
  }
});

test('evaluation requires the latest valid scheduler scan and scan failures do not reuse stale data', async () => {
  const svc = services();
  const { scheduler } = schedulerFor({ svc });
  scheduler.start();
  try {
    assert.deepEqual(await scheduler.trigger('evaluate'), { ok: false, reason: 'no_new_scheduler_scan' });
    assert.equal((await scheduler.trigger('scan')).ok, true);
    assert.equal((await scheduler.trigger('evaluate')).ok, true);
    assert.equal((await scheduler.trigger('evaluate')).reason, 'no_new_scheduler_scan');
    svc.marketIntelligence.scan = async () => {
      svc.events.push('scan');
      return { status: 'unavailable', candidates: [], scannedAt: null };
    };
    assert.equal((await scheduler.trigger('scan')).reason, 'scan_not_usable');
    assert.equal((await scheduler.trigger('evaluate')).reason, 'no_new_scheduler_scan');
    assert.equal(svc.events.filter((event) => Array.isArray(event) && event[0] === 'evaluate').length, 1);
  } finally {
    await scheduler.stop();
  }
});

test('a superseding external scan invalidates the scheduler scan before evaluation', async () => {
  const svc = services();
  const { scheduler } = schedulerFor({ svc });
  scheduler.start();
  await scheduler.trigger('scan');
  const externalResult = { status: 'ok', scannedAt: '2026-02-03T04:05:07.000Z', candidates: [{ id: 'external' }] };
  svc.scans.version += 1;
  svc.scans.result = externalResult;
  try {
    assert.equal((await scheduler.trigger('evaluate')).reason, 'scheduler_scan_superseded');
  } finally {
    await scheduler.stop();
  }
});

test('evaluation uses the existing queue-free guard and pipeline risk-gated entry path', async () => {
  const svc = services();
  let guardCalls = 0;
  let releaseCalls = 0;
  const guard = { acquire() { guardCalls += 1; return { ok: true, release() { releaseCalls += 1; } }; } };
  const { scheduler } = schedulerFor({ svc, evaluateGuard: guard });
  scheduler.start();
  await scheduler.trigger('scan');
  assert.equal((await scheduler.trigger('evaluate')).ok, true);
  assert.equal(guardCalls, 1);
  assert.equal(releaseCalls, 1);
  assert.deepEqual(svc.events.find((event) => Array.isArray(event)), ['evaluate', { limit: 7, budgetMs: 5_000 }]);
  await scheduler.stop();
});

test('the real pipeline risk gate still rejects an entry when the kill switch is engaged', async () => {
  const db = await initializeDatabase(':memory:');
  try {
    const state = createOperationalStateStore({ db });
    state.set('ON', { actor: 'test_setup', source: 'test' });
    const now = Date.now();
    const candidate = makeCandidate({ observedAt: new Date(now).toISOString() });
    let version = 0;
    let latest = null;
    const marketIntelligence = {
      async scan() {
        latest = { status: 'ok', scannedAt: new Date(now).toISOString(), candidates: [candidate] };
        version += 1;
        return latest;
      },
      getLatestScan() { return latest; },
      getLatestScanVersion() { return version; },
      snapshots: { getPreviousForPair: () => null },
      providers: { helius: { enabled: false } }
    };
    const config = createConfig({
      NODE_ENV: 'test',
      TRYN_SYSTEM_MODE: 'PAPER',
      TRYN_API_EVALUATE_MIN_INTERVAL_MS: '0',
      TRYN_PAPER_PRICE_MAX_AGE_MS: '3600000'
    });
    const pipeline = createIntelligencePipeline({ config, db, marketIntelligence, operationalState: state });
    pipeline.setKillSwitch(true, { reason: 'phase6b_test' });
    const { scheduler } = schedulerFor({
      config: enabledConfig({ ...config.autonomy, enabled: true }),
      state,
      svc: { marketIntelligence, intelligencePipeline: pipeline }
    });
    scheduler.start();
    try {
      assert.equal((await scheduler.trigger('scan')).ok, true);
      const evaluation = await scheduler.trigger('evaluate');
      assert.equal(evaluation.ok, true);
      assert.equal(pipeline.positions.getOpenPositions().length, 0);
      assert.equal(pipeline.getRecentRiskDecisions({ limit: 1 })[0].allowed, false);
    } finally {
      await scheduler.stop();
    }
  } finally {
    db.close();
  }
});

test('shutdown drains scheduler work before SQLite closes and stop remains idempotent', async () => {
  const gate = deferred();
  const started = deferred();
  const svc = services({ intelligencePipeline: {
    async monitorOpenPositions() { started.resolve(); await gate.promise; return { status: 'ok' }; }
  } });
  const { scheduler } = schedulerFor({ svc });
  scheduler.start();
  const active = scheduler.trigger('monitor');
  await started.promise;
  const events = [];
  const shutdown = createShutdownController({
    scheduler,
    telegram: null,
    server: null,
    db: { close() { events.push('db.close'); } },
    logger: { info() {}, error(message) { events.push(String(message)); } },
    timeoutMs: 100
  });
  const first = shutdown.run('test');
  assert.strictEqual(shutdown.run('SIGTERM'), first);
  await flush();
  assert.equal(events.includes('db.close'), false);
  assert.deepEqual(await scheduler.trigger('scan'), { ok: false, reason: 'scheduler_stopped' });
  gate.resolve();
  assert.equal((await active).ok, true);
  assert.deepEqual(await first, { ok: true, failures: [] });
  assert.equal(events.filter((event) => event === 'db.close').length, 1);
});

test('a scheduler drain timeout fails shutdown and deliberately leaves SQLite open', async () => {
  const gate = deferred();
  const started = deferred();
  const svc = services({ intelligencePipeline: {
    async monitorOpenPositions() { started.resolve(); await gate.promise; return { status: 'ok' }; }
  } });
  const { scheduler } = schedulerFor({ svc });
  scheduler.start();
  const active = scheduler.trigger('monitor');
  await started.promise;
  const events = [];
  const shutdown = createShutdownController({
    scheduler,
    server: null,
    db: { close() { events.push('db.close'); } },
    logger: { info() {}, error(message) { events.push(String(message)); } },
    timeoutMs: 10
  });
  const result = await shutdown.run('test');
  assert.equal(result.ok, false);
  assert.ok(result.failures.includes('background_drain_timeout'));
  assert.equal(events.includes('db.close'), false);
  gate.resolve();
  await active;
});

test('configuration rejects malformed or out-of-bounds scheduler intervals', () => {
  assert.throws(() => createConfig({ TRYN_AUTONOMY_ENABLED: 'yes' }), /TRYN_AUTONOMY_ENABLED/);
  assert.throws(() => createConfig({ TRYN_AUTONOMY_SCAN_INTERVAL_MS: '999' }), /TRYN_AUTONOMY_SCAN_INTERVAL_MS/);
  assert.throws(() => createConfig({ TRYN_AUTONOMY_EVALUATE_INTERVAL_MS: '86400001' }), /TRYN_AUTONOMY_EVALUATE_INTERVAL_MS/);
  assert.throws(() => createAutonomyScheduler({ config: { autonomy: { enabled: true, scanIntervalMs: 1.5 } } }), /scan interval/i);
});

test('all timer handles are removed on stop and task rejections never escape as unhandled', async () => {
  const svc = services({ marketIntelligence: { async scan() { throw new Error('offline fake scanner'); } } });
  const { scheduler, timers } = schedulerFor({ svc });
  scheduler.start();
  const failures = [];
  const onUnhandled = (error) => failures.push(error);
  process.on('unhandledRejection', onUnhandled);
  try {
    timers.tick(20_000);
    await flush();
    await scheduler.stop();
    await flush();
    assert.equal(timers.intervals.size, 0);
    assert.deepEqual(failures, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
