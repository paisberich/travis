const test = require('node:test');
const assert = require('node:assert/strict');

const { initializeDatabase } = require('../backend/db');
const { createPriceSource } = require('../backend/paper/price-source');
const { createAutonomyScheduler } = require('../backend/system/autonomy-scheduler');

const TOKEN = '11111111111111111111111111111111';

function fakeTimers() {
  let nextId = 0;
  const intervals = new Map();
  return {
    intervals,
    setInterval(callback, delay) {
      const id = ++nextId;
      intervals.set(id, { callback, delay });
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
    tick(delay) {
      for (const timer of [...intervals.values()]) {
        if (timer.delay === delay) timer.callback();
      }
    }
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function enabledConfig() {
  return {
    autonomy: {
      enabled: true,
      monitorIntervalMs: 1_000,
      scanIntervalMs: 2_000,
      evaluateIntervalMs: 3_000
    },
    api: { evaluateMaxCandidates: 5, evaluateBudgetMs: 1_000 }
  };
}

test('malformed trusted-price observation timestamps are rejected without throwing or persisting', async () => {
  const db = await initializeDatabase(':memory:');
  try {
    let now = Date.parse('2026-10-15T12:00:00.000Z');
    const prices = createPriceSource({ db, now: () => now });

    const malformed = prices.recordObservation({
      tokenAddress: TOKEN,
      priceUsd: 1.25,
      observedAt: 'not-a-date',
      source: 'phase6c_validation'
    });
    assert.deepEqual(malformed, { recorded: false, code: 'invalid_timestamp' });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM market_observations').get().count, 0);
    assert.deepEqual(prices.getTrustedPrice({ tokenAddress: TOKEN }), {
      ok: false,
      code: 'price_unavailable',
      tokenAddress: TOKEN
    });

    const valid = prices.recordObservation({
      tokenAddress: TOKEN,
      priceUsd: 1.25,
      observedAt: new Date(now).toISOString(),
      providerFetchedAt: new Date(now).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'phase6c_validation',
      source: 'phase6c_validation'
    });
    assert.equal(valid.recorded, true);
    assert.equal(prices.getTrustedPrice({ tokenAddress: TOKEN }).priceUsd, 1.25);
    now += 120_001;
    assert.equal(prices.getTrustedPrice({ tokenAddress: TOKEN }).ok, false, 'expired prices cannot be trusted');
  } finally {
    db.close();
  }
});

test('accelerated multi-cycle soak isolates failures, respects ON/OFF/unknown, and drains cleanly', async () => {
  const timers = fakeTimers();
  const events = [];
  const warnings = [];
  const state = { mode: 'ON' };
  const scanState = { latest: null, version: 0, attempts: 0 };
  const gate = { promise: null, release: null, started: null };
  let monitorCalls = 0;
  let activeMonitors = 0;
  let maxActiveMonitors = 0;
  let entries = 0;
  let evaluations = 0;

  const marketIntelligence = {
    async scan() {
      scanState.attempts += 1;
      events.push(`scan:${state.mode}:${scanState.attempts}`);
      if (scanState.attempts === 1) throw new Error('synthetic transient provider failure');
      scanState.latest = {
        status: 'ok',
        scannedAt: `2026-10-15T12:00:0${scanState.attempts}.000Z`,
        candidates: [{ id: scanState.attempts }]
      };
      scanState.version += 1;
      return scanState.latest;
    },
    getLatestScan() { return scanState.latest; },
    getLatestScanVersion() { return scanState.version; }
  };
  const intelligencePipeline = {
    async monitorOpenPositions() {
      monitorCalls += 1;
      activeMonitors += 1;
      maxActiveMonitors = Math.max(maxActiveMonitors, activeMonitors);
      events.push(`monitor:${state.mode}`);
      try {
        if (gate.promise) {
          gate.started();
          await gate.promise;
          gate.promise = null;
        }
        return { status: 'ok' };
      } finally {
        activeMonitors -= 1;
      }
    },
    async evaluateLatestScan(options) {
      evaluations += 1;
      events.push(`evaluate:${state.mode}:${options.limit}:${options.budgetMs}`);
      if (state.mode !== 'ON') throw new Error('scheduler incorrectly evaluated while not ON');
      entries += 1;
      return { status: 'ok', evaluatedCount: 1 };
    }
  };
  const scheduler = createAutonomyScheduler({
    config: enabledConfig(),
    timers,
    operationalState: { status: () => state.mode === 'unavailable'
      ? { available: false, verified: false, operational: false, mode: null }
      : { available: true, verified: true, operational: state.mode === 'ON', mode: state.mode } },
    marketIntelligence,
    intelligencePipeline,
    evaluateGuard: { acquire: () => ({ ok: true, release() {} }) },
    logger: { info() {}, warn(meta) { warnings.push(meta); }, error() {} }
  });

  assert.equal(scheduler.start().started, true);
  assert.equal(timers.intervals.size, 3);

  // Two timer firings in the same interval share one active monitor task.
  timers.tick(1_000);
  timers.tick(1_000);
  await flush();
  assert.equal(monitorCalls, 1);
  assert.equal(maxActiveMonitors, 1);

  // A transient provider failure does not end future cycles or authorize stale evaluation.
  timers.tick(2_000);
  await flush();
  timers.tick(3_000);
  await flush();
  assert.equal(evaluations, 0);

  timers.tick(2_000);
  await flush();
  timers.tick(3_000);
  await flush();
  assert.equal(evaluations, 1);
  assert.equal(entries, 1);

  // Existing-position monitoring remains independent; scans and evaluations fail closed in OFF.
  state.mode = 'OFF';
  timers.tick(1_000);
  timers.tick(2_000);
  timers.tick(3_000);
  await flush();
  assert.equal(monitorCalls, 2);
  assert.equal(evaluations, 1);
  assert.equal(entries, 1);

  // An unverifiable state has the same no-new-work behavior while monitoring remains eligible.
  state.mode = 'unavailable';
  timers.tick(1_000);
  timers.tick(2_000);
  timers.tick(3_000);
  await flush();
  assert.equal(monitorCalls, 3);
  assert.equal(evaluations, 1);
  assert.equal(entries, 1);

  // Returning to verified ON resumes at a fresh scan; then stop drains a deliberately held task.
  state.mode = 'ON';
  timers.tick(2_000);
  await flush();
  timers.tick(3_000);
  await flush();
  assert.equal(evaluations, 2);
  assert.equal(entries, 2);

  gate.started = null;
  gate.promise = new Promise((resolve) => { gate.release = resolve; });
  const monitorStarted = new Promise((resolve) => { gate.started = resolve; });
  timers.tick(1_000);
  await monitorStarted;
  const draining = scheduler.stop();
  assert.equal(timers.intervals.size, 0);
  timers.tick(1_000);
  assert.deepEqual(await scheduler.trigger('monitor'), { ok: false, reason: 'scheduler_stopped' });
  gate.release();
  await draining;
  assert.equal(activeMonitors, 0);
  assert.equal(scheduler.activeTasks.length, 0);
  assert.equal(timers.intervals.size, 0);
  assert.ok(warnings.some(({ task }) => task === 'scan'));
  assert.equal(JSON.stringify(warnings).includes('synthetic transient'), false);
  assert.deepEqual(events.filter((event) => event.startsWith('evaluate:')), [
    'evaluate:ON:5:1000',
    'evaluate:ON:5:1000'
  ]);
});
