const express = require('express');
const supertest = require('supertest');
const pkg = require('../package.json');
const { createLogger } = require('./logging/logger');

function createApp(config = {}) {
  const app = express();
  const logger = createLogger(config.logLevel || 'info');

  app.locals.config = config;
  app.locals.logger = logger;

  app.use(express.json());

  app.use((req, res, next) => {
    logger.info({ method: req.method, path: req.originalUrl }, 'incoming request');
    next();
  });

  app.get('/api', (req, res) => {
    res.json({
      name: 'TRYN',
      frontend: 'TRAVIS SCOTT',
      phase: 1,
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
      phase: 1,
      liveTradingEnabled: false
    });
  });

  app.get('/api/version', (req, res) => {
    res.json({
      name: 'TRYN',
      version: pkg.version,
      phase: 1,
      frontend: 'TRAVIS SCOTT',
      liveTradingEnabled: false
    });
  });

  app.get('/api/status', (req, res) => {
    res.json({
      systemMode: config.systemMode || 'PAPER',
      liveTradingEnabled: false,
      frontend: 'TRAVIS SCOTT',
      phase: 1,
      status: 'safe_mode',
      autonomousMode: false,
      timestamp: new Date().toISOString(),
      database: config.databaseUrl ? 'configured' : 'not-configured'
    });
  });

  const endpoints = [
    '/api/scan',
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
        phase: 1,
        liveTradingEnabled: false,
        message: 'This endpoint is reserved for future TRYN development and is intentionally non-trading.'
      });
    });
  });

  app.use((req, res) => {
    res.status(404).json({
      error: 'not_found',
      message: 'Route not found in the TRYN Phase 1 foundation.',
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
