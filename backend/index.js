const { createConfig } = require('./config');
const { createApp } = require('./app');
const { initializeDatabase } = require('./db');
const { createLogger } = require('./logging/logger');
const { createMarketIntelligence } = require('./market');
const { createIntelligencePipeline } = require('./intelligence');

async function startServer() {
  const config = createConfig();
  const logger = createLogger(config.logLevel);
  const db = await initializeDatabase(config.databaseUrl);
  const marketIntelligence = createMarketIntelligence({ config, db });
  const intelligencePipeline = createIntelligencePipeline({ config, db, marketIntelligence });
  const app = createApp({ ...config, db, marketIntelligence, intelligencePipeline });

  app.locals.db = db;
  app.locals.logger = logger;

  app.listen(config.apiPort, () => {
    logger.info(`TRYN phase 3 paper pipeline running on http://localhost:${config.apiPort}`);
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
