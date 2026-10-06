const express = require('express');
const pkg = require('../package.json');
const { createLogger } = require('./logging/logger');
const { address } = require('./market/normalize');

function createApp(config = {}) {
  const app = express();
  const logger = createLogger(config.logLevel || 'info');

  app.locals.config = config;
  app.locals.logger = logger;
  app.locals.marketIntelligence = config.marketIntelligence || null;

  app.use(express.json());

  app.use((req, res, next) => {
    logger.info({ method: req.method, path: req.originalUrl }, 'incoming request');
    next();
  });

  app.get('/api', (req, res) => {
    res.json({
      name: 'TRYN',
      frontend: 'TRAVIS SCOTT',
      phase: 2,
      status: 'bootstrapped',
      mode: config.systemMode || 'PAPER',
      liveTradingEnabled: false
    });
  });

  app.get('/api/health', (req, res) => {
    res.json({
      status: 'ok',
      name: 'TRYN',
      timestamp: new Date().toISOString(),
      phase: 2,
      liveTradingEnabled: false
    });
  });

  app.get('/api/version', (req, res) => {
    res.json({
      name: 'TRYN',
      version: pkg.version,
      phase: 2,
      frontend: 'TRAVIS SCOTT',
      liveTradingEnabled: false
    });
  });

  app.get('/api/status', (req, res) => {
    res.json({
      systemMode: config.systemMode || 'PAPER',
      liveTradingEnabled: false,
      frontend: 'TRAVIS SCOTT',
      phase: 2,
      status: 'safe_mode',
      autonomousMode: false,
      timestamp: new Date().toISOString(),
      database: config.databaseUrl ? 'configured' : 'not-configured',
      marketIntelligence: config.marketIntelligence ? 'available' : 'not-configured'
    });
  });

  app.get('/api/market/status', (req, res) => {
    const service = app.locals.marketIntelligence;
    res.json({
      phase: 2,
      status: service ? 'available' : 'not-configured',
      providers: {
        dexscreener: Boolean(service),
        helius: Boolean(service?.providers?.helius?.enabled)
      },
      liveTradingEnabled: false
    });
  });

  app.post('/api/scan', async (req, res, next) => {
    const scanner = app.locals.marketIntelligence;
    if (!scanner) {
      return res.status(503).json({
        error: 'market_intelligence_unavailable',
        message: 'Market intelligence is not configured.'
      });
    }

    try {
      const result = await scanner.scan();
      return res.status(result.status === 'unavailable' ? 503 : 200).json(result);
    } catch (error) {
      return next(error);
    }
  });

  app.get('/api/market/candidates', (req, res) => {
    const latestScan = app.locals.marketIntelligence?.getLatestScan?.();
    if (!latestScan) {
      return res.status(404).json({
        error: 'scan_not_run',
        message: 'Run POST /api/scan before requesting discovered candidates.'
      });
    }
    return res.json(latestScan);
  });

  app.get('/api/market/snapshots/:tokenAddress', (req, res, next) => {
    const snapshots = app.locals.marketIntelligence?.snapshots;
    if (!address(req.params.tokenAddress)) {
      return res.status(400).json({
        error: 'invalid_token_address',
        message: 'A valid Solana token address is required.'
      });
    }
    if (!snapshots) {
      return res.status(503).json({
        error: 'snapshot_store_unavailable',
        message: 'Market snapshot storage is not configured.'
      });
    }
    try {
      return res.json({
        tokenAddress: req.params.tokenAddress,
        snapshots: snapshots.getRecentForToken(req.params.tokenAddress)
      });
    } catch (error) {
      return next(error);
    }
  });

  const endpoints = [
    '/api/signals',
    '/api/positions',
    '/api/trades',
    '/api/wallet',
    '/api/settings',
    '/api/control'
  ];

  endpoints.forEach((endpoint) => {
    app.get(endpoint, (req, res) => {
      res.status(200).json({
        endpoint,
        status: 'placeholder',
        phase: 2,
        liveTradingEnabled: false,
        message: 'This endpoint is reserved for future TRYN development and is intentionally non-trading.'
      });
    });
  });

  app.use((req, res) => {
    res.status(404).json({
      error: 'not_found',
      message: 'Route not found in the TRYN Phase 2 foundation.',
      path: req.originalUrl
    });
  });

  app.use((error, req, res, next) => {
    logger.error({ err: error.message, stack: error.stack }, 'Unhandled server error');
    res.status(error.status || 500).json({
      error: 'internal_server_error',
      message: 'TRYN hit an unexpected error while processing the request.'
    });
  });

  return app;
}

module.exports = {
  createApp
};
