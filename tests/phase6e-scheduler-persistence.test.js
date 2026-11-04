const test = require('node:test');
const assert = require('node:assert/strict');

const { initializeDatabase } = require('../backend/db');
const { createSchedulerJobStore } = require('../backend/system/scheduler-job-store');
const { createAutonomyScheduler } = require('../backend/system/autonomy-scheduler');

function timers() {
  let id = 0;
  return { setInterval() { return ++id; }, clearInterval() {} };
}

function config() {
  return {
    autonomy: { enabled: true, monitorIntervalMs: 1_000, scanIntervalMs: 1_000, evaluateIntervalMs: 1_000 },
    api: { evaluateBudgetMs: 1_000, evaluateMaxCandidates: 5 }
  };
}

function schedulerFor({ db, monitor = async () => ({ status: 'ok' }), store = createSchedulerJobStore({ db }) }) {
  const scheduler = createAutonomyScheduler({
    config: config(),
    timers: timers(),
    operationalState: { status: () => ({ available: true, verified: true, operational: true, mode: 'ON' }) },
    intelligencePipeline: { monitorOpenPositions: monitor },
    marketIntelligence: null,
    jobStore: store
  });
  return { scheduler, store };
}

test('scheduler job store persists terminal outcomes, bounds result codes, and rejects invalid/repeated completion', async () => {
  const db = await initializeDatabase(':memory:');
  try {
    const store = createSchedulerJobStore({ db, now: () => Date.parse('2026-10-20T10:00:00Z') });
    const started = store.begin({ task: 'monitor' });
    assert.equal(started.status, 'running');
    assert.deepEqual(store.finish(started.id, { status: 'failed', code: 'secret-provider-response' }), {
      ok: true, id: started.id, status: 'failed', resultCode: null, finishedAt: '2026-10-20T10:00:00.000Z'
    });
    assert.deepEqual(store.finish(started.id, { status: 'succeeded' }), { ok: false, reason: 'job_not_running' });
    assert.deepEqual(store.finish(started.id, { status: 'running' }), { ok: false, reason: 'invalid_job_result' });
    assert.equal(store.getRecent()[0].resultCode, null);
  } finally {
    db.close();
  }
});

test('scheduler records jobs and does not repeat a same-task call while it is in flight', async () => {
  const db = await initializeDatabase(':memory:');
  let release;
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const { scheduler, store } = schedulerFor({
    db,
    monitor: async () => { calls += 1; started(); await gate; return { status: 'ok' }; }
  });
  try {
    assert.equal(scheduler.start().started, true);
    const first = scheduler.trigger('monitor');
    await startedPromise;
    const duplicate = scheduler.trigger('monitor');
    assert.strictEqual(first, duplicate);
    const running = store.getRecent()[0];
    assert.equal(running.status, 'running');
    assert.equal(calls, 1);
    release();
    assert.equal((await first).ok, true);
    assert.equal(store.getRecent()[0].status, 'succeeded');
    assert.equal(calls, 1);
  } finally {
    await scheduler.stop();
    db.close();
  }
});

test('restart marks an interrupted job unreplayable and recovers it as explicit status, never rerunning it', async () => {
  const db = await initializeDatabase(':memory:');
  try {
    const firstStore = createSchedulerJobStore({ db });
    const interrupted = firstStore.begin({ task: 'evaluate' });
    const { scheduler, store } = schedulerFor({ db, monitor: async () => ({ status: 'ok' }) });
    assert.equal(scheduler.start().started, true);
    assert.equal(scheduler.lastRecoveredJobs, 1);
    assert.equal(store.getRecent()[0].status, 'interrupted');
    assert.equal(store.getRecent()[0].resultCode, 'process_restart');
    assert.equal((await scheduler.trigger('monitor')).ok, true);
    const recovered = store.getRecent().find((job) => job.id === interrupted.id);
    assert.equal(recovered.status, 'interrupted', 'recovery is a terminal record and is never replayed');
    assert.equal(recovered.resultCode, 'process_restart');
    assert.equal(store.getRecent().length, 2, 'only the independent monitor cycle was added');
    await scheduler.stop();
  } finally {
    db.close();
  }
});

test('durable store refuses a second in-flight task if a duplicate process tries to start', async () => {
  const db = await initializeDatabase(':memory:');
  try {
    const store = createSchedulerJobStore({ db });
    const active = store.begin({ task: 'monitor' });
    assert.throws(() => store.begin({ task: 'monitor' }), /scheduler_job_already_running/);
    assert.equal(store.getRecent().length, 1);
    assert.equal(store.getRecent()[0].id, active.id);
    assert.deepEqual(store.recoverInterrupted({ at: '2026-10-20T10:00:00.000Z' }), {
      ok: true, recovered: 1, at: '2026-10-20T10:00:00.000Z'
    });
    assert.equal(store.getRecent()[0].status, 'interrupted');
    const next = store.begin({ task: 'scan' });
    assert.notEqual(next.id, active.id, 'a fresh process may run only after recording old work interrupted');
  } finally {
    db.close();
  }
});

test('scheduler does not start when interrupted-job recovery persistence is unavailable', async () => {
  let intervals = 0;
  const scheduler = createAutonomyScheduler({
    config: config(),
    timers: { setInterval() { intervals += 1; return intervals; }, clearInterval() {} },
    jobStore: {
      begin() { throw new Error('must not run'); },
      finish() { return { ok: false }; },
      recoverInterrupted() { throw new Error('database unavailable'); },
      getRecent() { return []; }
    }
  });
  assert.deepEqual(scheduler.start(), { ok: false, started: false, reason: 'scheduler_state_unavailable' });
  assert.equal(intervals, 0);
  assert.equal(scheduler.isRecoveryVerified, false);
});
