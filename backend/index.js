const { createConfig } = require('./config');
const { createApp } = require('./app');
const { initializeDatabase } = require('./db');
const { createLogger } = require('./logging/logger');
const { createMarketIntelligence } = require('./market');

const BIND_HOST = '0.0.0.0';

async function startServer() {
  const config = createConfig();
  const logger = createLogger(config.logLevel);
  const db = await initializeDatabase(config.databaseUrl);
  const marketIntelligence = createMarketIntelligence({ config, db });
  const app = createApp({ ...config, db, marketIntelligence });

  app.locals.db = db;
  app.locals.logger = logger;

  app.listen(config.apiPort, BIND_HOST, () => {
    logger.info(`TRYN phase 2 market intelligence running on http://${BIND_HOST}:${config.apiPort}`);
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
  startServer,
  BIND_HOST
};
