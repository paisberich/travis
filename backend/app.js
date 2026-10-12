const crypto = require('node:crypto');
const express = require('express');
const pkg = require('../package.json');
const { createLogger } = require('./logging/logger');
const { address } = require('./market/normalize');
const { createRequestGuard } = require('./intelligence/rate-limit');

const PRICE_FAILURE_CODES = new Set([
  'price_unavailable',
  'price_validation_unavailable',
  'invalid_price_observation',
  'invalid_token_address'
]);

/** Header that carries the operator credential on every state-changing route. */
const OPERATOR_TOKEN_HEADER = 'x-tryn-control-token';

/**
 * Every route that changes server state, spends an external provider request or moves a paper
 * position. They all sit behind the operator gate: a read-only surface stays public, a
 * state-changing one never does. Phase 4 adds per-operator identity on top of this boundary.
 */
const OPERATOR_PROTECTED_ROUTES = Object.freeze([
  'POST /api/scan',
  'POST /api/intelligence/evaluate',
  'POST /api/paper/monitor',
  'POST /api/paper/positions/:positionId/close',
  'POST /api/control/kill-switch'
]);

/** Constant-time comparison so a control token cannot be probed by timing. */
function controlTokenMatches(provided, expected) {
  if (typeof provided !== 'string' || !provided || !expected) return false;
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  if (providedBuffer.length !== expectedBuffer.length) return false;
  return crypto.timingSafeEqual(providedBuffer, expectedBuffer);
}

function createApp(config = {}) {
  const app = express();
  const logger = createLogger(config.logLevel || 'info');

  app.locals.config = config;
  app.locals.logger = logger;
  app.locals.evaluateLimits = Object.freeze({
    minCandidates: 1,
    maxCandidates: config.api?.evaluateMaxCandidates ?? 20,
    budgetMs: config.api?.evaluateBudgetMs ?? 15_000
  });
  // Bounded, queue-free protection for the one endpoint that calls an external decision provider.
  app.locals.evaluateGuard = config.evaluateGuard ?? createRequestGuard({
    minIntervalMs: config.api?.evaluateMinIntervalMs ?? 1_000,
    maxConcurrent: config.api?.evaluateMaxConcurrent ?? 1
  });
  app.locals.marketIntelligence = config.marketIntelligence || null;
  app.locals.intelligencePipeline = config.intelligencePipeline || null;
  app.locals.db = config.db || null;

  // Single shared operator credential for this phase. It is read from configuration only, is
  // never serialized into a response and is never written to the journal.
  const operatorToken = config.control?.token || config.secrets?.controlToken || '';
  app.locals.operatorControl = Object.freeze({
    enabled: Boolean(operatorToken),
    header: OPERATOR_TOKEN_HEADER,
    protectedRoutes: OPERATOR_PROTECTED_ROUTES,
    failClosed: true
  });

  /**
   * Fail-closed operator gate for the state-changing surface (audit findings R1/R2).
   *
   * - No operator token configured server-side: the route is disabled with `503
   *   control_disabled`. An unauthenticated destructive surface never exists just because the
   *   environment is incomplete.
   * - Token configured but absent or wrong: `401 unauthorized`, recorded in the journal without
   *   the presented value.
   * - It runs before body validation and before the evaluate rate/concurrency guard, so an
   *   anonymous caller can neither probe the limits nor consume a bounded-resource window.
   */
  function requireOperator(req, res, next) {
    if (!operatorToken) {
      return res.status(503).json({
        error: 'control_disabled',
        message: 'State-changing routes are disabled until TRYN_CONTROL_TOKEN is configured server-side.',
        controlSurface: 'disabled',
        liveTradingEnabled: false
      });
    }
    if (!controlTokenMatches(req.get(OPERATOR_TOKEN_HEADER), operatorToken)) {
      auditRejectedControl(req);
      return res.status(401).json({
        error: 'unauthorized',
        message: `A valid operator control token is required in the ${OPERATOR_TOKEN_HEADER} header.`,
        controlSurface: 'operator_token_required',
        liveTradingEnabled: false
      });
    }
    return next();
  }

  /** Records a refused control attempt. The presented token is never part of the record. */
  function auditRejectedControl(req) {
    const journal = app.locals.intelligencePipeline?.journal;
    if (!journal) return;
    try {
      journal.append({
        stage: 'system',
        summary: `Rejected unauthenticated ${req.method} ${req.path}.`,
        payload: {
          outcome: 'unauthorized',
          method: req.method,
          path: req.path,
          controlSurface: app.locals.operatorControl.enabled ? 'operator_token_required' : 'disabled'
        }
      });
    } catch (error) {
      logger.error({ err: error.message, path: req.path }, 'failed to journal a rejected control request');
    }
  }

  app.use(express.json());

  app.use((req, res, next) => {
    logger.info({ method: req.method, path: req.originalUrl }, 'incoming request');
    next();
  });

  app.get('/api', (req, res) => {
    res.json({
      name: 'TRYN',
      frontend: 'TRAVIS SCOTT',
      phase: 3,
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
      phase: 3,
      liveTradingEnabled: false
    });
  });

  app.get('/api/version', (req, res) => {
    res.json({
      name: 'TRYN',
      version: pkg.version,
      phase: 3,
      frontend: 'TRAVIS SCOTT',
      liveTradingEnabled: false
    });
  });

  app.get('/api/status', (req, res) => {
    const intelligence = app.locals.intelligencePipeline;
    res.json({
      systemMode: config.systemMode || 'PAPER',
      liveTradingEnabled: false,
      frontend: 'TRAVIS SCOTT',
      phase: 3,
      status: 'safe_mode',
      autonomousMode: false,
      timestamp: new Date().toISOString(),
      database: config.databaseUrl ? 'configured' : 'not-configured',
      marketIntelligence: config.marketIntelligence ? 'available' : 'not-configured',
      intelligence: intelligence ? 'available' : 'not-configured',
      paperTrading: intelligence ? 'paper_only' : 'not-configured',
      monitoring: config.paper?.monitorEnabled === false ? 'disabled' : 'enabled',
      controlSurface: app.locals.operatorControl.enabled ? 'operator_token_required' : 'disabled',
      operatorControl: {
        enabled: app.locals.operatorControl.enabled,
        header: OPERATOR_TOKEN_HEADER,
        failClosed: true,
        protectedRoutes: OPERATOR_PROTECTED_ROUTES
      },
      outcomeCheckpointsMinutes: config.paper?.outcomeCheckpoints || [1, 5, 15, 30, 60]
    });
  });

  function intelligenceUnavailable(res) {
    return res.status(503).json({
      error: 'intelligence_unavailable',
      message: 'The Phase 3 decision, risk and paper-trading pipeline is not configured.'
    });
  }

  app.get('/api/intelligence/status', (req, res) => {
    const intelligence = app.locals.intelligencePipeline;
    if (!intelligence) return intelligenceUnavailable(res);
    return res.json({
      ...intelligence.getStatus(),
      // Published so the frontend knows how to authenticate without guessing, and never the value.
      operatorControl: app.locals.operatorControl,
      liveTradingEnabled: false
    });
  });

  app.get('/api/intelligence/decisions', (req, res) => {
    const intelligence = app.locals.intelligencePipeline;
    if (!intelligence) return intelligenceUnavailable(res);
    const limit = Number(req.query.limit ?? 20);
    return res.json({
      liveTradingEnabled: false,
      decisions: intelligence.getRecentDecisions({ limit: Number.isFinite(limit) ? limit : 20 }),
      riskDecisions: intelligence.getRecentRiskDecisions({ limit: Number.isFinite(limit) ? limit : 20 })
    });
  });

  /**
   * Bounded evaluation of the latest completed scan.
   *
   * Guards, in order: input validation (an out-of-range candidate count is rejected, never
   * clamped silently), a queue-free concurrency/rate guard, and a wall-clock request budget.
   * An over-budget request returns 504 `evaluate_timeout` with the partial result, and an
   * over-limit request returns 429 with a machine-readable code and a retry hint.
   * This endpoint never triggers a market-discovery scan and never queues work.
   *
   * The operator gate runs first: an unauthenticated caller is refused before validation, so it
   * cannot probe the accepted range or occupy the rate/concurrency window.
   */
  app.post('/api/intelligence/evaluate', requireOperator, async (req, res, next) => {
    const intelligence = app.locals.intelligencePipeline;
    if (!intelligence) return intelligenceUnavailable(res);

    const limits = app.locals.evaluateLimits;
    const rawLimit = req.body?.limit;
    let limit = Math.min(3, limits.maxCandidates);
    if (rawLimit !== undefined && rawLimit !== null) {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < limits.minCandidates || parsed > limits.maxCandidates) {
        return res.status(400).json({
          error: 'invalid_limit',
          message: `limit must be an integer between ${limits.minCandidates} and ${limits.maxCandidates}.`,
          allowed: { min: limits.minCandidates, max: limits.maxCandidates },
          liveTradingEnabled: false
        });
      }
      limit = parsed;
    }

    const lease = app.locals.evaluateGuard.acquire();
    if (!lease.ok) {
      res.set('Retry-After', String(Math.max(1, Math.ceil(lease.retryAfterMs / 1_000))));
      return res.status(429).json({
        error: lease.code,
        message: lease.code === 'concurrency_limited'
          ? 'Another evaluation request is already in progress.'
          : 'Evaluation requests are rate limited.',
        retryAfterMs: lease.retryAfterMs,
        liveTradingEnabled: false
      });
    }

    try {
      const result = await intelligence.evaluateLatestScan({ limit, budgetMs: limits.budgetMs });
      if (result.status === 'timeout') {
        return res.status(504).json({
          error: 'evaluate_timeout',
          message: 'The evaluation request exceeded its time budget and was stopped with a partial result.',
          budgetMs: result.budgetMs,
          evaluatedCount: result.evaluatedCount,
          skippedCount: result.skippedCount,
          liveTradingEnabled: false,
          evaluations: result.evaluations
        });
      }
      if (result.status === 'unavailable' || result.status === 'no_scan') {
        return res.status(409).json({
          error: result.status === 'no_scan' ? 'scan_not_run' : 'market_intelligence_unavailable',
          message: result.status === 'no_scan'
            ? 'Run POST /api/scan before evaluating candidates.'
            : 'Market intelligence is not configured.',
          liveTradingEnabled: false
        });
      }
      return res.json(result);
    } catch (error) {
      return next(error);
    } finally {
      lease.release();
    }
  });

  app.get('/api/paper/positions', (req, res) => {
    const intelligence = app.locals.intelligencePipeline;
    if (!intelligence) return intelligenceUnavailable(res);
    const requestedLimit = Number(req.query.limit ?? 50);
    const limit = Number.isFinite(requestedLimit) ? requestedLimit : 50;
    return res.json({
      simulated: true,
      liveTradingEnabled: false,
      openPositions: intelligence.positions.getOpenPositions(),
      recentPositions: intelligence.positions.listPositions({ limit })
    });
  });

  app.get('/api/paper/positions/:positionId/outcomes', (req, res) => {
    const intelligence = app.locals.intelligencePipeline;
    if (!intelligence) return intelligenceUnavailable(res);
    const positionId = Number(req.params.positionId);
    if (!Number.isInteger(positionId) || positionId <= 0) {
      return res.status(400).json({ error: 'invalid_position_id', message: 'A numeric paper position id is required.' });
    }
    const position = intelligence.positions.getPosition(positionId);
    if (!position) return res.status(404).json({ error: 'position_not_found', message: 'No paper position exists for that id.' });
    return res.json({
      positionId,
      simulated: true,
      outcomes: intelligence.getOutcomes(positionId)
    });
  });

  app.get('/api/paper/journal', (req, res) => {
    const intelligence = app.locals.intelligencePipeline;
    if (!intelligence) return intelligenceUnavailable(res);
    const requestedLimit = Number(req.query.limit ?? 50);
    const limit = Number.isFinite(requestedLimit) ? requestedLimit : 50;
    const stage = typeof req.query.stage === 'string' && req.query.stage ? req.query.stage : null;
    return res.json({
      simulated: true,
      liveTradingEnabled: false,
      entries: intelligence.journal.getRecent({ limit, stage })
    });
  });

  /**
   * Closes a paper position at a server-side trusted price.
   * Any client-supplied price is ignored: the exit price is resolved from recorded
   * observations, the latest scan or persisted snapshots, and a missing or stale price
   * returns a machine-readable error instead of closing.
   */
  app.post('/api/paper/positions/:positionId/close', requireOperator, (req, res, next) => {
    const intelligence = app.locals.intelligencePipeline;
    if (!intelligence) return intelligenceUnavailable(res);
    const positionId = Number(req.params.positionId);
    if (!Number.isInteger(positionId) || positionId <= 0) {
      return res.status(400).json({ error: 'invalid_position_id', message: 'A numeric paper position id is required.' });
    }

    try {
      const result = intelligence.closeAtTrustedPrice(positionId, {
        reason: typeof req.body?.reason === 'string' && req.body.reason ? req.body.reason : 'manual_paper_close'
      });
      if (!result.closed) {
        if (result.reason === 'position_not_found') {
          return res.status(404).json({ error: result.reason, message: 'No paper position exists for that id.', simulated: true });
        }
        if (result.reason === 'position_not_open') {
          return res.status(409).json({ error: result.reason, message: 'Only open paper positions can be closed.', simulated: true });
        }
        if (PRICE_FAILURE_CODES.has(result.reason)) {
          return res.status(503).json({
            error: result.reason,
            message: 'No trusted server-side price is available for this position.',
            simulated: true,
            liveTradingEnabled: false
          });
        }
        return res.status(409).json({ error: result.reason, message: 'The paper position could not be closed at a trusted price.', simulated: true });
      }
      return res.json({ simulated: true, liveTradingEnabled: false, ...result });
    } catch (error) {
      return next(error);
    }
  });

  /**
   * Bounded monitoring cycle: marks open paper positions with trusted observations and
   * enforces stop-loss / take-profit. It never starts a market-discovery scan.
   */
  app.post('/api/paper/monitor', requireOperator, async (req, res, next) => {
    const intelligence = app.locals.intelligencePipeline;
    if (!intelligence) return intelligenceUnavailable(res);
    const rawLimit = req.body?.limit;
    if (rawLimit !== undefined && rawLimit !== null) {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        return res.status(400).json({
          error: 'invalid_limit',
          message: 'limit must be an integer between 1 and 100.',
          allowed: { min: 1, max: 100 },
          liveTradingEnabled: false
        });
      }
    }
    const limit = rawLimit === undefined || rawLimit === null ? null : Number(rawLimit);
    try {
      const result = await intelligence.monitorOpenPositions({ limit });
      return res.json(result);
    } catch (error) {
      return next(error);
    }
  });

  /**
   * Kill-switch control.
   *
   * Fail-closed on two levels: it is disabled (503) until an operator token is configured, and
   * both engaging and releasing require that token, so the emergency stop cannot be operated or
   * cancelled anonymously. Phase 4 adds per-operator identity on top of this boundary.
   */
  app.post('/api/control/kill-switch', requireOperator, (req, res, next) => {
    const intelligence = app.locals.intelligencePipeline;
    if (!intelligence) return intelligenceUnavailable(res);
    if (typeof req.body?.engaged !== 'boolean') {
      return res.status(400).json({ error: 'invalid_request', message: 'engaged must be a boolean.', liveTradingEnabled: false });
    }
    try {
      const state = intelligence.setKillSwitch(req.body.engaged, {
        reason: typeof req.body?.reason === 'string' && req.body.reason ? req.body.reason : null,
        actor: 'operator'
      });
      return res.json({ ...state, liveTradingEnabled: false });
    } catch (error) {
      return next(error);
    }
  });

  app.get('/api/market/status', (req, res) => {
    const service = app.locals.marketIntelligence;
    res.json({
      phase: 3,
      status: service ? 'available' : 'not-configured',
      providers: {
        dexscreener: Boolean(service),
        helius: Boolean(service?.providers?.helius?.enabled)
      },
      liveTradingEnabled: false
    });
  });

  app.post('/api/scan', requireOperator, async (req, res, next) => {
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
        phase: 3,
        liveTradingEnabled: false,
        message: 'This endpoint is reserved for future TRYN development and is intentionally non-trading.'
      });
    });
  });

  app.use((req, res) => {
    res.status(404).json({
      error: 'not_found',
      message: 'Route not found in the TRYN Phase 3 backend.',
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
  OPERATOR_TOKEN_HEADER,
  OPERATOR_PROTECTED_ROUTES,
  createApp
};
