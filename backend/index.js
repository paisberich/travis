const { createConfig } = require('./config');
const { createApp } = require('./app');
const { initializeDatabase } = require('./db');
const { createLogger } = require('./logging/logger');
const { createMarketIntelligence } = require('./market');
const { createIntelligencePipeline } = require('./intelligence');
const { createOperationalStateStore } = require('./system/operational-state');
const { createSessionManager } = require('./auth/sessions');
const { createWalletReader } = require('./wallet/view');
const { createTelegramGateway } = require('./telegram/gateway');
const { createAutonomyScheduler } = require('./system/autonomy-scheduler');
const { createAutonomyStateStore } = require('./system/autonomy-state');
const { createSchedulerJobStore } = require('./system/scheduler-job-store');
const { createTelegramUpdateOffsetStore } = require('./telegram/update-offset-store');

/**
 * The single bind address, stated explicitly so no platform default is involved: the service
 * must accept connections on all interfaces (a reverse proxy on the same host reaches it via
 * the loopback address, a container platform via the container interface). The port is never
 * hardcoded here; it still resolves through configuration: TRYN_API_PORT || PORT || 4100.
 */
const BIND_HOST = '0.0.0.0';

/** Hard upper bound for one graceful shutdown before remaining connections are destroyed. */
const SHUTDOWN_TIMEOUT_MS = 10_000;

/**
 * How long the process may linger after a finished (or failed) shutdown so pending stdout
 * writes can flush. The timer is unref'd, so a clean shutdown still exits as soon as the
 * event loop drains; it only forces termination when something else keeps the loop alive.
 */
const SHUTDOWN_EXIT_GRACE_MS = 3_000;

// A shared injected handle must never be closed by a second application instance that did not
// acquire its ownership. Normal initializeDatabase calls return distinct handles, but embedders
// may deliberately supply an already-owned connection.
const activeDatabaseHandles = new WeakSet();

/**
 * Best-effort flush of the bounded refused-control audit aggregate (SEC-01). The flusher is
 * deliberately small and synchronous so shutdown can call it while SQLite is still open; it never
 * throws into the shutdown path. `flush()` resets the in-memory counters, so a second call after a
 * rollover appends nothing and cannot double-count.
 */
function createAuditFlusher(app) {
  return function flushAudit() {
    const audit = app?.locals?.controlAudit;
    const journal = app?.locals?.intelligencePipeline?.journal;
    if (!audit || typeof audit.flush !== 'function' || !journal || typeof journal.append !== 'function') {
      return { flushed: 0 };
    }
    const entries = audit.flush();
    if (!Array.isArray(entries) || entries.length === 0) return { flushed: 0 };
    for (const entry of entries) journal.append(entry);
    return { flushed: entries.length };
  };
}

/**
 * Idempotent, bounded, ordered shutdown.
 *
 * Order matters and is fixed:
 *   1. Telegram polling stops first, so no new poll cycle can start work or read the database.
 *   2. The HTTP server stops accepting new connections and waits for in-flight requests to
 *      finish, bounded by `timeoutMs`. On expiry the remaining sockets are destroyed so a
 *      stuck connection can never hang the process — but SQLite is then deliberately NOT
 *      closed, because a handler may still be running and closing the database underneath it
 *      is exactly what must never happen (WAL recovers on the next start instead).
 *   3. SQLite closes last, only when the listener closed cleanly and nothing can use it.
 *
 * Repeated calls return the first run's promise, so repeated signals never run the cleanup
 * concurrently or twice. The controller never throws: it resolves to `{ ok, failures }` and
 * logs only lifecycle facts — never credentials, tokens, initData or environment values.
 */
function createShutdownController({
  server = null,
  telegram = null,
  scheduler = null,
  db = null,
  logger = null,
  flushAudit = null,
  timeoutMs = SHUTDOWN_TIMEOUT_MS
} = {}) {
  const log = logger || { info() {}, error() {} };
  let current = null;

  function closeHttpServer() {
    return new Promise((resolve) => {
      if (!server || typeof server.close !== 'function' || server.listening === false) {
        resolve({ ok: true, timedOut: false, skipped: true, error: null });
        return;
      }
      let settled = false;
      const timer = setTimeout(() => settle({ ok: false, timedOut: true, skipped: false, error: null }), timeoutMs);
      function settle(value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }
      try {
        server.close((error) => {
          // Node ≥19 reports ERR_SERVER_NOT_RUNNING through the callback; that means the
          // server was already closed, which is the state we wanted.
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') {
            settle({ ok: false, timedOut: false, skipped: false, error });
          } else {
            settle({ ok: true, timedOut: false, skipped: false, error: null });
          }
        });
      } catch (error) {
        settle({ ok: false, timedOut: false, skipped: false, error });
      }
    });
  }

  async function execute(reason) {
    const failures = [];
    log.info(`shutdown initiated (${String(reason)}) — ordered cleanup: telegram polling, HTTP listener, SQLite`);

    // 1. Stop scheduler timers and Telegram polling before closing the listener or database.
    //    Both stop methods synchronously prevent new work and return drains for active work.
    let schedulerStopFailed = false;
    let telegramStopFailed = false;
    let schedulerDrain;
    let telegramDrain;
    try {
      schedulerDrain = Promise.resolve(scheduler && typeof scheduler.stop === 'function' ? scheduler.stop() : null)
        .catch(() => { schedulerStopFailed = true; return null; });
    } catch {
      schedulerStopFailed = true;
      schedulerDrain = Promise.resolve(null);
    }
    try {
      telegramDrain = Promise.resolve(telegram && typeof telegram.stopPolling === 'function' ? telegram.stopPolling() : null)
        .catch(() => { telegramStopFailed = true; return null; });
    } catch {
      telegramStopFailed = true;
      telegramDrain = Promise.resolve(null);
    }
    if (!schedulerStopFailed && !telegramStopFailed) {
      log.info('shutdown: telegram polling stopped; draining active updates');
    }

    // 2. HTTP listener: stop accepting connections, let in-flight requests finish (bounded).
    const httpResult = await closeHttpServer();
    if (httpResult.skipped) {
      log.info('shutdown: HTTP listener was not accepting connections');
    } else if (httpResult.ok) {
      log.info('shutdown: HTTP listener closed; in-flight requests finished');
    } else if (httpResult.timedOut) {
      failures.push('http_close_timeout');
      log.error(`shutdown: timed out after ${timeoutMs}ms waiting for in-flight requests; destroying remaining connections`);
      try {
        if (server && typeof server.closeAllConnections === 'function') server.closeAllConnections();
      } catch {
        // Best effort: the process exits regardless and SQLite WAL recovers on the next start.
      }
    } else {
      failures.push('http_close_failed');
      log.error(`shutdown: closing the HTTP listener failed: ${httpResult.error ? httpResult.error.message : 'unknown_error'}`);
    }

    // 3. Drain scheduler cycles and Telegram handlers before SQLite closes. They may both use
    //    the shared database. One bounded wait covers the combined drain budget.
    let backgroundDrainTimedOut = false;
    let backgroundDrainFailed = false;
    let drainTimer;
    try {
      const drains = await Promise.race([
        Promise.all([schedulerDrain, telegramDrain]).then((results) => Promise.allSettled(results.map((result) => result))),
        new Promise((resolve) => {
          drainTimer = setTimeout(() => {
            backgroundDrainTimedOut = true;
            resolve(null);
          }, timeoutMs);
        })
      ]);
      if (drains) {
        for (const [index, result] of drains.entries()) {
          if (result.status !== 'rejected') continue;
          backgroundDrainFailed = true;
          const task = index === 0 ? 'autonomy scheduler' : 'Telegram updates';
          failures.push(index === 0 ? 'scheduler_drain_failed' : 'telegram_drain_failed');
          log.error(`shutdown: draining ${task} failed: ${result.reason?.message || 'unknown_error'}`);
        }
      }
    } finally {
      if (drainTimer) clearTimeout(drainTimer);
    }
    if (schedulerStopFailed) {
      failures.push('scheduler_stop_failed');
      backgroundDrainFailed = true;
      log.error('shutdown: stopping autonomy scheduler failed');
    }
    if (telegramStopFailed) {
      failures.push('telegram_stop_failed');
      backgroundDrainFailed = true;
      log.error('shutdown: stopping telegram polling failed');
    }
    if (backgroundDrainTimedOut) {
      failures.push('background_drain_timeout');
      log.error(`shutdown: timed out after ${timeoutMs}ms draining scheduler and Telegram work`);
    }
    if (!backgroundDrainTimedOut && !backgroundDrainFailed) {
      log.info('shutdown: Telegram update handlers drained');
      if (scheduler) log.info('shutdown: autonomy scheduler tasks drained');
    }

    // 3b. Flush the bounded audit aggregate while SQLite is still open. This is best effort: a
    // failure is logged and never blocks shutdown, and a repeated shutdown uses the first run.
    if (typeof flushAudit === 'function') {
      try {
        const flushed = flushAudit();
        if (flushed && flushed.flushed > 0) {
          log.info(`shutdown: flushed ${flushed.flushed} pending security-audit row(s)`);
        }
      } catch (error) {
        log.error(`shutdown: security-audit flush failed (best effort): ${error.message}`);
      }
    }

    // 4. SQLite last — never while in-flight HTTP, Telegram, or scheduler work may still use it.
    if (failures.includes('http_close_timeout') || backgroundDrainTimedOut || backgroundDrainFailed
      || failures.includes('scheduler_stop_failed') || failures.includes('telegram_stop_failed')) {
      log.error('shutdown: SQLite left open because in-flight work may still require it; WAL recovers on the next start');
    } else {
      try {
        if (db && typeof db.close === 'function') {
          db.close();
          activeDatabaseHandles.delete(db);
          log.info('shutdown: SQLite connection closed');
        }
      } catch (error) {
        failures.push('database_close_failed');
        log.error(`shutdown: closing the SQLite connection failed: ${error.message}`);
      }
    }

    if (failures.length === 0) {
      log.info('shutdown complete');
    } else {
      log.error(`shutdown finished with failures: ${failures.join(', ')}`);
    }
    return { ok: failures.length === 0, failures };
  }

  return {
    /** Starts the cleanup once; every later call returns the same promise. */
    run(reason) {
      if (current) {
        log.info(`shutdown already in progress; ignoring repeated signal (${String(reason)})`);
        return current;
      }
      current = execute(reason);
      return current;
    },
    get inProgress() {
      return current !== null;
    }
  };
}

/**
 * Sets the exit code first so a clean shutdown exits naturally (flushing pending stdout
 * writes), then guarantees termination within SHUTDOWN_EXIT_GRACE_MS even if a stray handle
 * keeps the event loop alive. The timer is unref'd so it never delays a clean exit.
 */
function scheduleProcessExit(code) {
  process.exitCode = code;
  const timer = setTimeout(() => process.exit(code), SHUTDOWN_EXIT_GRACE_MS);
  timer.unref();
}

/**
 * SIGTERM and SIGINT both start the same idempotent shutdown; the exit code is 0 only when
 * every cleanup step succeeded. Injectable targets keep this testable without real signals.
 */
function installSignalHandlers({
  shutdown,
  logger,
  processTarget = process,
  scheduleExit = scheduleProcessExit
} = {}) {
  let exitScheduled = false;
  const handle = (signal) => {
    Promise.resolve()
      .then(() => shutdown.run(signal))
      .then((result) => {
        if (exitScheduled) return;
        exitScheduled = true;
        scheduleExit(result.ok ? 0 : 1);
      })
      .catch((error) => {
        // A shutdown that throws must terminate nonzero rather than hang. The message is the
        // controller's own failure text; no credential ever passes through this path.
        logger.error(`shutdown failed unexpectedly: ${error.message}`);
        if (exitScheduled) return;
        exitScheduled = true;
        scheduleExit(1);
      });
  };
  const onSigterm = () => handle('SIGTERM');
  const onSigint = () => handle('SIGINT');
  processTarget.on('SIGTERM', onSigterm);
  processTarget.on('SIGINT', onSigint);
  handle.remove = () => {
    processTarget.removeListener?.('SIGTERM', onSigterm);
    processTarget.removeListener?.('SIGINT', onSigint);
  };
  return handle;
}

async function startServer({
  config: suppliedConfig = null,
  logger: suppliedLogger = null,
  databaseInitializer = initializeDatabase,
  appFactory = createApp,
  serverFactory = null,
  schedulerFactory = createAutonomyScheduler,
  telegramFactory = createTelegramGateway,
  processTarget = process,
  exit = (code) => process.exit(code)
} = {}) {
  const config = suppliedConfig || createConfig({}, { loadCredentialFile: true });
  const logger = suppliedLogger || createLogger(config.logLevel);
  if (!config.control?.enabled && config.control?.configurationError && typeof logger.warn === 'function') {
    logger.warn({ reason: config.control.configurationError }, 'operator control credential unavailable; protected routes remain disabled');
  }
  let db = null;
  let ownsDatabaseHandle = true;
  let operationalState = null;
  let sessionManager = null;
  let marketIntelligence = null;
  let intelligencePipeline = null;
  let app = null;
  let autonomyScheduler = null;
  let telegram = null;
  let server = null;
  let shutdown = null;
  let signalHandlersInstalled = null;
  try {
  // Initialization happens inside the same startup guard as the dependent resources. The
  // initializer closes handles it opened on migration failure; db is assigned only on success.
  db = await databaseInitializer(config.databaseUrl, {
    initialKillSwitchEngaged: config.risk?.killSwitch === true
  });
  if (activeDatabaseHandles.has(db)) {
    ownsDatabaseHandle = false;
    throw new Error('Database handle is already owned by another running application instance.');
  }
  // Persisted operational state and the operator session store are initialized inside the
  // guarded startup block so a partial failure still closes SQLite.
  operationalState = createOperationalStateStore({ db });
  // Restart safety: activity never resumes automatically. A persisted ON is downgraded to a
  // verified OFF with an audit row before any component can read it, so an operator must enable
  // the system again explicitly after every process start. The kill switch and the autonomy pause
  // remain independent and keep their own persisted state.
  const restoredOperationalState = operationalState.get();
  if (restoredOperationalState.verified && restoredOperationalState.mode === 'ON') {
    operationalState.set('OFF', {
      actor: 'system',
      source: 'startup',
      reason: 'restart_reset'
    });
  }
  sessionManager = createSessionManager({
    db,
    operatorToken: config.control.token,
    ttlMs: config.auth.sessionTtlMs,
    maxLoginAttempts: config.auth.loginMaxAttempts,
    loginWindowMs: config.auth.loginAttemptWindowMs,
    maxLoginTrackedSources: config.auth.loginMaxTrackedSources
  });
  sessionManager.pruneExpired();

  marketIntelligence = createMarketIntelligence({ config, db });
  intelligencePipeline = createIntelligencePipeline({ config, db, marketIntelligence, operationalState });
  app = appFactory({
    ...config,
    db,
    marketIntelligence,
    intelligencePipeline,
    operationalState,
    sessionManager,
    walletReader: createWalletReader({
      secrets: config.secrets,
      cacheTtlMs: config.wallet.cacheTtlMs,
      errorCacheTtlMs: config.wallet.errorCacheTtlMs
    })
  });

  app.locals.db = db;
  app.locals.logger = logger;

  // Telegram remains explicit opt-in (polling driver + token + allowlist); its controls
  // route through the same persisted operational state, autonomy scheduler and risk engine.
  const autonomyState = createAutonomyStateStore({ db });
  const schedulerJobStore = createSchedulerJobStore({ db });
  autonomyScheduler = schedulerFactory({
    config,
    marketIntelligence,
    intelligencePipeline,
    operationalState,
    autonomyPaused: autonomyState.get().paused,
    safetyState: () => intelligencePipeline.getStatus().riskState,
    evaluateGuard: app.locals.evaluateGuard,
    jobStore: schedulerJobStore,
    logger
  });
  app.locals.autonomyScheduler = autonomyScheduler;
  telegram = telegramFactory({
    appConfig: config,
    operationalState,
    intelligencePipeline,
    walletReader: app.locals.walletReader,
    scheduler: autonomyScheduler,
    autonomyState,
    logger,
    offsetStore: createTelegramUpdateOffsetStore({ db })
  });
  app.locals.telegram = telegram;
  const autonomyStateNow = autonomyState.get();
  app.locals.marketProviderHealth = {
    status: marketIntelligence?.providers?.dexScreener ? 'configured' : 'not-configured',
    connectivity: 'unverified',
    providers: {
      dexscreener: { configured: Boolean(marketIntelligence?.providers?.dexScreener), connectivity: 'unverified' },
      helius: { configured: Boolean(marketIntelligence?.providers?.helius?.enabled), connectivity: 'unverified' }
    }
  };
  app.locals.telegramHealth = telegram.status || { status: 'unverified', polling: false, connectivity: 'unverified' };
  app.locals.autonomy = {
    enabled: autonomyScheduler.enabled === true,
    running: false,
    paused: autonomyStateNow.paused === true,
    recoveryVerified: autonomyScheduler.isRecoveryVerified !== false,
    persistenceAvailable: autonomyScheduler.isPersistenceAvailable,
    recentJobs: autonomyScheduler.recentJobs || [],
    status: autonomyScheduler.enabled === true ? 'not_started' : 'disabled'
  };

  // The server handle is retained (and bound explicitly) so shutdown closes this exact
  // listener instead of relying on an event the Express app itself never emits.
  const listenCallback = () => {
    const telegramStart = telegram.startPolling();
    const publishTelegramStatus = (result) => {
      app.locals.telegramHealth = {
        ...(telegram.status || {}),
        status: telegram.isPolling?.() ? 'polling' : (result?.reason === 'driver_off' ? 'disabled' : 'unconfigured'),
        polling: telegram.isPolling?.() === true,
        connectivity: 'unverified',
        ...(result?.ok === false ? { reason: result.reason } : {})
      };
      logger.info(`TRYN Telegram ${result?.ok ? 'polling initialized' : `polling unavailable (${result?.reason || 'startup_failed'})`}`);
    };
    if (telegramStart && typeof telegramStart.then === 'function') {
      telegramStart.then(publishTelegramStatus, () => publishTelegramStatus({ ok: false, reason: 'startup_failed' }));
    } else {
      publishTelegramStatus(telegramStart);
    }
    const schedulerStart = autonomyScheduler.start();
    app.locals.autonomy = {
      enabled: autonomyScheduler.enabled === true,
      running: schedulerStart.started === true,
      paused: autonomyStateNow.paused === true,
      recoveryVerified: autonomyScheduler.isRecoveryVerified !== false,
      persistenceAvailable: autonomyScheduler.isPersistenceAvailable,
      recentJobs: autonomyScheduler.recentJobs || [],
      recoveredJobs: autonomyScheduler.lastRecoveredJobs || 0,
      status: schedulerStart.started ? 'active' : schedulerStart.reason === 'disabled' ? 'disabled' : schedulerStart.reason || 'stopped'
    };
    if (schedulerStart.started) logger.info('autonomy scheduler enabled (paper only)');
    logger.info(
      `TRYN running on http://${BIND_HOST}:${config.apiPort} (mode ${config.systemMode}, operational ${operationalState.describe().mode}, paper only, LIVE disabled; telegram ${telegramStart && typeof telegramStart.then === 'function' ? 'initializing safely' : telegramStart.ok ? 'polling initialized' : `not started (${telegramStart.reason})`})`
    );
  };
  server = typeof serverFactory === 'function'
    ? serverFactory(app, config.apiPort, BIND_HOST, listenCallback)
    : app.listen(config.apiPort, BIND_HOST, listenCallback);

  // Listen failures are emitted as `error` events by Node; the listen callback has no error
  // parameter. Cleanup starts immediately and exits nonzero only after any initialized resources
  // have been stopped/drained and SQLite has closed last.
  server.once('error', (error) => {
    logger.error(`TRYN failed to listen on http://${BIND_HOST}:${config.apiPort}: ${error.message}`);
    if (!shutdown) {
      shutdown = createShutdownController({
        server,
        telegram,
        scheduler: autonomyScheduler,
        db,
        logger,
        flushAudit: createAuditFlusher(app)
      });
    }
    const cleanup = shutdown.run('listen_error');
    cleanup.then(() => exit(1), (cleanupError) => {
      logger.error(`TRYN startup cleanup failed: ${cleanupError.message}`);
      exit(1);
    });
  });

  // Safety net for any path that closes this listener outside the shutdown controller.
  server.once('close', () => {
    try {
      autonomyScheduler.stop();
    } catch {
      // The process-level shutdown controller owns bounded draining and DB closure.
    }
    try {
      telegram.stopPolling();
    } catch {
      // Already stopped or never started; polling is a no-op after stopPolling anyway.
    }
  });

  shutdown = createShutdownController({
    server,
    telegram,
    scheduler: autonomyScheduler,
    db,
    logger,
    flushAudit: createAuditFlusher(app)
  });
  signalHandlersInstalled = installSignalHandlers({ shutdown, logger, processTarget });
  activeDatabaseHandles.add(db);

  return app;
  } catch (error) {
    // Any partially initialized timer-bearing component is stopped before SQLite closes.
    if (shutdown) {
      try { await shutdown.run('startup_failure'); } catch { /* preserve the original startup error */ }
    } else {
      let schedulerStopped = true;
      let telegramStopped = true;
      try { if (autonomyScheduler && typeof autonomyScheduler.stop === 'function') await autonomyScheduler.stop(); } catch { schedulerStopped = false; }
      try { if (telegram && typeof telegram.stopPolling === 'function') await telegram.stopPolling(); } catch { telegramStopped = false; }
      let serverClosed = !server || server.listening === false;
      try {
        if (server && server.listening && typeof server.close === 'function') {
          await new Promise((resolve, reject) => server.close((closeError) => closeError ? reject(closeError) : resolve()));
          serverClosed = true;
        }
      } catch { serverClosed = false; }
      if (ownsDatabaseHandle && db && db.open !== false && typeof db.close === 'function'
        && schedulerStopped && telegramStopped && serverClosed) {
        try { db.close(); activeDatabaseHandles.delete(db); } catch { /* retain startup error */ }
      }
    }
    if (signalHandlersInstalled && typeof signalHandlersInstalled.remove === 'function') {
      signalHandlersInstalled.remove();
    }
    throw error;
  }
}

if (require.main === module) {
  startServer().catch((error) => {
    // Startup and database failures stay loud and nonzero: a deployment must never look
    // healthy when initialization failed. The message is the validator's own text (variable
    // names and invalid values only — never a credential).
    console.error('Failed to start TRYN backend:', error.message);
    process.exit(1);
  });
}

module.exports = {
  startServer,
  createShutdownController,
  createAuditFlusher,
  installSignalHandlers,
  scheduleProcessExit,
  BIND_HOST,
  SHUTDOWN_TIMEOUT_MS,
  SHUTDOWN_EXIT_GRACE_MS,
  activeDatabaseHandles
};
