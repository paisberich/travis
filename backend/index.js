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
  app.once('close', () => { telegram.stopPolling(); });

  app.listen(config.apiPort, () => {
    logger.info(
      `TRYN running on http://0.0.0.0:${config.apiPort} (mode ${config.systemMode}, operational ${operationalState.describe().mode}, paper only, LIVE disabled; telegram ${telegramStart.ok ? 'polling started (read-only commands)' : `not started (${telegramStart.reason})`})`
    );
  });

  return app;
}

if (require.main === module) {
  startServer().catch((error) => {
    console.error('Failed to start TRYN backend:', error.message);
    process.exit(1);
  });
}

module.exports = {
  startServer
};
