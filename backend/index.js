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

    // 4. SQLite last — never while in-flight HTTP, Telegram, or scheduler work may still use it.
    if (failures.includes('http_close_timeout') || backgroundDrainTimedOut || backgroundDrainFailed
      || failures.includes('scheduler_stop_failed') || failures.includes('telegram_stop_failed')) {
      log.error('shutdown: SQLite left open because in-flight work may still require it; WAL recovers on the next start');
    } else {
      try {
        if (db && typeof db.close === 'function') {
          db.close();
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
  processTarget.on('SIGTERM', () => handle('SIGTERM'));
  processTarget.on('SIGINT', () => handle('SIGINT'));
  return handle;
}

async function startServer() {
  const config = createConfig();
  const logger = createLogger(config.logLevel);
  const db = await initializeDatabase(config.databaseUrl);

  // Persisted operational state and the operator session store are created here, so every HTTP
  // route and the pipeline share the same authoritative state.
  const operationalState = createOperationalStateStore({ db });
  const sessionManager = createSessionManager({
    db,
    operatorToken: config.control.token,
    ttlMs: config.auth.sessionTtlMs,
    maxLoginAttempts: config.auth.loginMaxAttempts,
    loginWindowMs: config.auth.loginAttemptWindowMs
  });
  sessionManager.pruneExpired();

  const marketIntelligence = createMarketIntelligence({ config, db });
  const intelligencePipeline = createIntelligencePipeline({ config, db, marketIntelligence, operationalState });
  const app = createApp({
    ...config,
    db,
    marketIntelligence,
    intelligencePipeline,
    operationalState,
    sessionManager,
    walletReader: createWalletReader({ secrets: config.secrets })
  });

  app.locals.db = db;
  app.locals.logger = logger;

  // Read-only Telegram support: enabled only when the operator explicitly sets
  // TRYN_TELEGRAM_DRIVER=polling AND a token AND an operator chat-id allowlist exist. Gated
  // separately from every control path, and independently tested (tests/phase5-telegram-*.js).
  const telegram = createTelegramGateway({
    appConfig: config,
    operationalState,
    intelligencePipeline,
    walletReader: app.locals.walletReader
  });
  app.locals.telegram = telegram;
  const telegramStart = telegram.startPolling();

  const autonomyScheduler = createAutonomyScheduler({
    config,
    marketIntelligence,
    intelligencePipeline,
    operationalState,
    evaluateGuard: app.locals.evaluateGuard,
    logger
  });
  app.locals.autonomyScheduler = autonomyScheduler;

  // The server handle is retained (and bound explicitly) so shutdown closes this exact
  // listener instead of relying on an event the Express app itself never emits.
  const server = app.listen(config.apiPort, BIND_HOST, (error) => {
    if (error) {
      // A failed bind must not leave scheduler or Telegram timers running while the process exits.
      try {
        autonomyScheduler.stop();
      } catch {
        // Nothing further to release; the nonzero exit below is what matters.
      }
      try {
        telegram.stopPolling();
      } catch {
        // Nothing further to release; the nonzero exit below is what matters.
      }
      logger.error(`TRYN failed to listen on http://${BIND_HOST}:${config.apiPort}: ${error.message}`);
      process.exit(1);
      return;
    }
    const schedulerStart = autonomyScheduler.start();
    if (schedulerStart.started) logger.info('autonomy scheduler enabled (paper only)');
    logger.info(
      `TRYN running on http://${BIND_HOST}:${config.apiPort} (mode ${config.systemMode}, operational ${operationalState.describe().mode}, paper only, LIVE disabled; telegram ${telegramStart.ok ? 'polling started (read-only commands)' : `not started (${telegramStart.reason})`})`
    );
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

  const shutdown = createShutdownController({ server, telegram, scheduler: autonomyScheduler, db, logger });
  installSignalHandlers({ shutdown, logger });

  return app;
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
  installSignalHandlers,
  scheduleProcessExit,
  BIND_HOST,
  SHUTDOWN_TIMEOUT_MS,
  SHUTDOWN_EXIT_GRACE_MS
};
