const MIN_INTERVAL_MS = 1_000;
const MAX_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const TASKS = Object.freeze(['monitor', 'scan', 'evaluate']);
const SAFE_FAILURE_CODES = new Set([
  'task_failed', 'monitor_unavailable', 'monitoring_disabled', 'operational_state_blocked',
  'market_intelligence_unavailable', 'scan_not_usable', 'evaluation_unavailable',
  'no_new_scheduler_scan', 'scheduler_scan_superseded', 'evaluation_guard_unavailable',
  'evaluation_guard_blocked', 'rate_limited', 'concurrency_limited', 'evaluation_not_completed',
  'scheduler_stopped', 'unknown_task'
]);

let runningScheduler = null;

function isVerifiedOn(operationalState) {
  if (!operationalState) return false;
  try {
    if (typeof operationalState.status === 'function') {
      const state = operationalState.status();
      return Boolean(state && state.available === true && state.verified === true
        && state.operational === true && state.mode === 'ON');
    }
    return typeof operationalState.isVerifiedOn === 'function' && operationalState.isVerifiedOn() === true;
  } catch {
    return false;
  }
}

function safeFailureCode(error) {
  const code = typeof error?.code === 'string' ? error.code.toLowerCase() : '';
  return SAFE_FAILURE_CODES.has(code) ? code : 'task_failed';
}

function safeResultCode(reason) {
  return SAFE_FAILURE_CODES.has(reason) ? reason : 'task_failed';
}

function createAutonomyScheduler({
  config = {},
  marketIntelligence = null,
  intelligencePipeline = null,
  operationalState = null,
  evaluateGuard = null,
  logger = null,
  timers = globalThis
} = {}) {
  const options = config.autonomy ?? {};
  const enabled = options.enabled === true;
  const intervals = {
    monitor: options.monitorIntervalMs ?? 60_000,
    scan: options.scanIntervalMs ?? 300_000,
    evaluate: options.evaluateIntervalMs ?? 300_000
  };
  for (const [task, interval] of Object.entries(intervals)) {
    if (!Number.isSafeInteger(interval) || interval < MIN_INTERVAL_MS || interval > MAX_INTERVAL_MS) {
      throw new RangeError(`Invalid autonomy ${task} interval.`);
    }
  }

  const log = logger || { info() {}, warn() {}, error() {} };
  const activeCycles = new Map();
  let handles = [];
  let started = false;
  let stopped = false;
  let stopPromise = null;
  let schedulerScan = null;
  let scanSequence = 0;
  let evaluatedSequence = 0;

  function reportFailure(task, code) {
    try {
      if (typeof log.warn === 'function') log.warn({ task, code }, 'autonomy scheduler task failed');
    } catch {
      // Logging must not turn a handled scheduler failure into an unhandled rejection.
    }
  }

  async function runMonitor() {
    if (!intelligencePipeline || typeof intelligencePipeline.monitorOpenPositions !== 'function') {
      return { ok: false, reason: 'monitor_unavailable' };
    }
    // Monitoring existing positions is safe in OFF/unknown mode; the pipeline validates every
    // observation with its trusted-price source and never creates new exposure in this method.
    const result = await intelligencePipeline.monitorOpenPositions();
    if (result?.status === 'disabled') return { ok: true, status: 'disabled' };
    if (result?.status !== 'ok') return { ok: false, reason: 'monitor_unavailable' };
    if (Array.isArray(result.cycle) && result.cycle.some((position) => position?.marked === false)) {
      return { ok: false, reason: 'monitor_unavailable' };
    }
    return { ok: true, result };
  }

  async function runScan() {
    schedulerScan = null;
    if (!isVerifiedOn(operationalState)) return { ok: false, reason: 'operational_state_blocked' };
    if (!marketIntelligence || typeof marketIntelligence.scan !== 'function'
      || typeof marketIntelligence.getLatestScan !== 'function'
      || typeof marketIntelligence.getLatestScanVersion !== 'function') {
      return { ok: false, reason: 'market_intelligence_unavailable' };
    }

    const result = await marketIntelligence.scan();
    const latest = marketIntelligence.getLatestScan();
    const version = marketIntelligence.getLatestScanVersion();
    if (!result || result.status !== 'ok' || !Array.isArray(result.candidates)
      || !Number.isFinite(Date.parse(result.scannedAt))
      || !latest || latest.status !== 'ok' || latest.scannedAt !== result.scannedAt
      || !Array.isArray(latest.candidates) || version === null || version === undefined) {
      return { ok: false, reason: 'scan_not_usable' };
    }

    scanSequence += 1;
    schedulerScan = { sequence: scanSequence, scannedAt: result.scannedAt, version };
    return { ok: true, scannedAt: result.scannedAt, candidates: result.candidates.length };
  }

  async function runEvaluation() {
    if (!isVerifiedOn(operationalState)) {
      schedulerScan = null;
      return { ok: false, reason: 'operational_state_blocked' };
    }
    if (!schedulerScan || schedulerScan.sequence <= evaluatedSequence) {
      return { ok: false, reason: 'no_new_scheduler_scan' };
    }
    if (!marketIntelligence || typeof marketIntelligence.getLatestScan !== 'function'
      || typeof marketIntelligence.getLatestScanVersion !== 'function'
      || typeof intelligencePipeline?.evaluateLatestScan !== 'function') {
      return { ok: false, reason: 'evaluation_unavailable' };
    }

    const latest = marketIntelligence.getLatestScan();
    if (!latest || latest.status !== 'ok' || latest.scannedAt !== schedulerScan.scannedAt
      || marketIntelligence.getLatestScanVersion() !== schedulerScan.version
      || !Array.isArray(latest.candidates)) {
      schedulerScan = null;
      return { ok: false, reason: 'scheduler_scan_superseded' };
    }

    // Consume the scan before awaiting anything: errors or guard refusals never create a retry
    // queue. A later successful scan makes the next bounded evaluation attempt eligible.
    evaluatedSequence = schedulerScan.sequence;
    if (!evaluateGuard || typeof evaluateGuard.acquire !== 'function') {
      return { ok: false, reason: 'evaluation_guard_unavailable' };
    }
    let lease;
    try {
      lease = evaluateGuard.acquire();
    } catch {
      return { ok: false, reason: 'evaluation_guard_blocked' };
    }
    if (!lease?.ok) return { ok: false, reason: lease?.code || 'evaluation_guard_blocked' };

    try {
      const result = await intelligencePipeline.evaluateLatestScan({
        limit: config.api?.evaluateMaxCandidates ?? 20,
        budgetMs: config.api?.evaluateBudgetMs ?? 15_000
      });
      return result?.status === 'ok' || result?.status === 'timeout'
        ? { ok: true, status: result.status, evaluatedCount: result.evaluatedCount ?? 0 }
        : { ok: false, reason: 'evaluation_not_completed' };
    } finally {
      if (typeof lease.release === 'function') lease.release();
    }
  }

  const runTaskImpl = { monitor: runMonitor, scan: runScan, evaluate: runEvaluation };

  function trigger(task) {
    if (!TASKS.includes(task)) return Promise.resolve({ ok: false, reason: 'unknown_task' });
    if (!started || stopped) return Promise.resolve({ ok: false, reason: 'scheduler_stopped' });
    if (activeCycles.has(task)) return activeCycles.get(task);

    let cycle;
    cycle = Promise.resolve()
      .then(() => runTaskImpl[task]())
      .then((result) => {
        if (result && result.ok === false) reportFailure(task, safeResultCode(result.reason));
        return result;
      })
      .catch((error) => {
        const code = safeFailureCode(error);
        reportFailure(task, code);
        if (task === 'scan') schedulerScan = null;
        return { ok: false, reason: code };
      })
      .finally(() => {
        if (activeCycles.get(task) === cycle) activeCycles.delete(task);
      });
    activeCycles.set(task, cycle);
    return cycle;
  }

  function start() {
    if (!enabled) return { ok: true, started: false, reason: 'disabled' };
    if (started) return { ok: true, started: true, alreadyStarted: true };
    if (stopped) return { ok: false, started: false, reason: 'scheduler_stopped' };
    if (runningScheduler && runningScheduler !== scheduler) {
      return { ok: false, started: false, reason: 'scheduler_already_running' };
    }
    if (typeof timers.setInterval !== 'function' || typeof timers.clearInterval !== 'function') {
      return { ok: false, started: false, reason: 'timer_api_unavailable' };
    }

    runningScheduler = scheduler;
    started = true;
    handles = TASKS.map((task) => timers.setInterval(() => {
      // trigger always resolves safely; retain a terminal catch for hostile injected collaborators.
      trigger(task).catch(() => reportFailure(task, 'task_failed'));
    }, intervals[task]));
    try {
      if (typeof log.info === 'function') log.info('autonomy scheduler started (paper only)');
    } catch {
      // Logging is best-effort only.
    }
    return { ok: true, started: true };
  }

  function stop() {
    if (stopPromise) return stopPromise;
    stopped = true;
    if (started) {
      for (const handle of handles) timers.clearInterval(handle);
      handles = [];
      started = false;
    }
    stopPromise = Promise.all([...activeCycles.values()]).then(() => {
      if (runningScheduler === scheduler) runningScheduler = null;
      return { ok: true };
    });
    return stopPromise;
  }

  const scheduler = {
    enabled,
    intervals: Object.freeze({ ...intervals }),
    start,
    stop,
    trigger,
    get isRunning() { return started && !stopped; },
    get activeTasks() { return [...activeCycles.keys()]; }
  };
  return scheduler;
}

module.exports = {
  MIN_INTERVAL_MS,
  MAX_INTERVAL_MS,
  createAutonomyScheduler
};
