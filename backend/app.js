const crypto = require('node:crypto');
const express = require('express');
const pkg = require('../package.json');
const { createLogger } = require('./logging/logger');
const { address } = require('./market/normalize');
const { createRequestGuard } = require('./intelligence/rate-limit');
const { resolveClientSource } = require('./system/client-source');
const { createSecurityAuditThrottle } = require('./system/security-audit');
const { createReadThrottle, createReadThrottleMiddleware } = require('./system/read-throttle');
const {
  SESSION_COOKIE,
  CSRF_HEADER,
  serializeSessionCookie,
  clearSessionCookie,
  readCookie
} = require('./auth/sessions');
const {
  OPERATIONAL_MODES,
  OPERATIONAL_STATE_UNAVAILABLE,
  SYSTEM_OFF,
  normalizeOperationalMode,
  createOperationalGate
} = require('./system/operational-state');
const { resolveFrontendAsset, FRONTEND_ROOT } = require('./frontend/assets');
const { createWalletReader } = require('./wallet/view');
const { verifyInitData, MAX_INIT_DATA_LENGTH } = require('./telegram/miniapp-auth');
const { createMiniAppSessionStore, normalizeOperatorIds } = require('./telegram/miniapp-session');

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
  'POST /api/control/kill-switch',
  'POST /api/system/mode'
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
  app.disable('x-powered-by');
  // Proxy trust is opt-in and explicit: without it, Express ignores X-Forwarded-For and every
  // abuse control keys on the unspoofable socket address.
  const trustProxyHops = Number.isInteger(config.api?.trustProxyHops) ? config.api.trustProxyHops : 0;
  if (trustProxyHops > 0) app.set('trust proxy', trustProxyHops);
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
  // Bounded admission for refused-control audit rows (SEC-01).
  app.locals.controlAudit = config.controlAudit ?? createSecurityAuditThrottle({
    ...(config.api?.securityAudit || {})
  });
  // One shared throttle for every expensive read route (SEC-04). Internal service calls never
  // pass through this middleware; health and readiness routes are deliberately excluded.
  const readThrottle = config.readThrottle ?? createReadThrottle(config.api?.readThrottle || {});
  app.locals.readThrottle = readThrottle;
  const readThrottleMiddleware = createReadThrottleMiddleware({ throttle: readThrottle });
  const THROTTLED_READS = new Set([
    'readIntelligenceDecisions',
    'readPaperJournal',
    'readPaperReconciliation',
    'readWallet'
  ]);
  app.locals.marketIntelligence = config.marketIntelligence || null;
  app.locals.intelligencePipeline = config.intelligencePipeline || null;
  app.locals.db = config.db || null;
  // Read-only wallet reader; constructible here so tests can inject a stub.
  app.locals.walletReader = config.walletReader || (config.secrets ? createWalletReader({
    secrets: config.secrets,
    cacheTtlMs: config.wallet?.cacheTtlMs,
    errorCacheTtlMs: config.wallet?.errorCacheTtlMs
  }) : null);

  // Read-only Telegram Mini App sessions (Phase 5, component 2). This store is deliberately
  // separate from the operator session manager above: a Mini App session is a weaker, short-lived
  // read-only credential and can never become operator authority.
  app.locals.miniAppSessions = config.miniAppSessions
    || (config.db ? createMiniAppSessionStore({ db: config.db, ttlMs: config.telegram?.miniAppSessionTtlMs }) : null);
  // Bounded, queue-free protection for the unauthenticated session-exchange endpoint, in the
  // same style as the evaluate guard below. Per process and in memory.
  app.locals.miniAppSessionGuard = config.miniAppSessionGuard ?? createRequestGuard({
    minIntervalMs: config.api?.miniAppSessionMinIntervalMs ?? 1_000,
    maxConcurrent: config.api?.miniAppSessionMaxConcurrent ?? 1
  });

  // Single shared operator credential for this phase. It is read from configuration only, is
  // never serialized into a response and is never written to the journal.
  const operatorToken = config.control?.token || config.secrets?.controlToken || '';
  const sessionManager = config.sessionManager || null;
  const operationalState = config.operationalState || null;
  // The same fail-closed gate the orchestration path uses. Without a persisted store, or with one
  // that cannot be read, new scans and new evaluation cycles are refused with
  // `503 operational_state_unavailable` instead of being allowed because the state is unknown.
  // `allowUnverifiedOperationalState` is a construction-time opt-out for test/library use only; it
  // is never read from the environment and is ignored in production.
  const operationalGate = config.operationalGate || createOperationalGate({
    operationalState,
    allowUnverifiedOperationalState: config.allowUnverifiedOperationalState === true,
    nodeEnv: config.nodeEnv
  });
  app.locals.operatorControl = Object.freeze({
    enabled: Boolean(operatorToken),
    header: OPERATOR_TOKEN_HEADER,
    csrfHeader: CSRF_HEADER,
    sessionCookie: SESSION_COOKIE,
    sessionEndpoint: '/api/auth/session',
    protectedRoutes: OPERATOR_PROTECTED_ROUTES,
    operationalGateFailClosed: true,
    failClosed: true
  });
  app.locals.sessionManager = sessionManager;
  app.locals.operationalState = operationalState;
  app.locals.operationalGate = operationalGate;
  app.locals.allowUnverifiedOperationalState = operationalGate.allowUnverifiedOperationalState === true;

  /**
   * Connectivity is derived from completed provider requests when the market service supports it.
   * The configured startup snapshot remains the fallback, so a response never claims measured
   * connectivity that was not observed.
   */
  function currentProviderHealth() {
    try {
      const service = app.locals.marketIntelligence;
      if (service && typeof service.getProviderHealth === 'function') return service.getProviderHealth();
    } catch {
      // Fall through to the configured snapshot.
    }
    return app.locals.marketProviderHealth || { status: 'unverified', connectivity: 'unverified', providers: {} };
  }

  /** True when the request arrived over TLS, directly or through a trusted proxy. */
  function isSecureRequest(req) {
    if (req.secure) return true;
    const forwarded = req.get('x-forwarded-proto');
    return typeof forwarded === 'string' && forwarded.split(',')[0].trim().toLowerCase() === 'https';
  }

  /**
   * Fail-closed operator authority for the state-changing surface (audit findings R1/R2).
   *
   * Two server-side proofs are accepted:
   * - the operator credential in the `x-tryn-control-token` header, for operators, scripts and
   *   server-to-server callers;
   * - a live operator session cookie plus its matching CSRF header, for the browser.
   *
   * The credential itself is never sent to or stored by the browser: the browser only ever holds
   * the opaque session cookie, and hiding a control in the UI is never an authorization mechanism.
   *
   * - No operator token configured server-side: `503 control_disabled`. An unauthenticated
   *   destructive surface never exists just because the environment is incomplete.
   * - Missing or wrong proof: `401 unauthorized` (a mismatched CSRF value is `403 invalid_csrf`),
   *   recorded in the journal without the presented value.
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

    const presentedToken = req.get(OPERATOR_TOKEN_HEADER);
    if (presentedToken) {
      if (!controlTokenMatches(presentedToken, operatorToken)) {
        auditRejectedControl(req, 'invalid_operator_token');
        return res.status(401).json({
          error: 'unauthorized',
          message: `A valid operator control token is required in the ${OPERATOR_TOKEN_HEADER} header.`,
          controlSurface: 'operator_token_required',
          liveTradingEnabled: false
        });
      }
      req.operatorAuthority = { via: 'operator_token' };
      return next();
    }

    const sessionCookie = readCookie(req.get('cookie'), SESSION_COOKIE);
    if (sessionManager && sessionCookie) {
      const verified = sessionManager.verify(sessionCookie);
      if (verified.ok) {
        if (!sessionManager.csrfMatches(verified.session, req.get(CSRF_HEADER))) {
          auditRejectedControl(req, 'invalid_csrf');
          return res.status(403).json({
            error: 'invalid_csrf',
            message: `A cookie-authenticated control request must send its CSRF value in the ${CSRF_HEADER} header.`,
            liveTradingEnabled: false
          });
        }
        req.operatorAuthority = { via: 'session', sessionExpiresAt: verified.session.expiresAt };
        return next();
      }
      auditRejectedControl(req, verified.code);
      res.set('Set-Cookie', clearSessionCookie({ secure: isSecureRequest(req) }));
      return res.status(401).json({
        error: 'unauthorized',
        code: verified.code,
        message: 'The operator session is missing, expired or revoked. Sign in again.',
        controlSurface: 'operator_token_required',
        liveTradingEnabled: false
      });
    }

    auditRejectedControl(req, 'missing_credentials');
    return res.status(401).json({
      error: 'unauthorized',
      message: `A valid operator credential or session is required (header ${OPERATOR_TOKEN_HEADER}, or a session from /api/auth/session).`,
      controlSurface: 'operator_token_required',
      liveTradingEnabled: false
    });
  }

  /**
   * Operational gate: no new discovery scan and no new evaluation cycle may start unless the
   * persisted state verifies as ON, so no new paper position can be opened. It is applied after
   * the operator gate (authentication is never bypassed by an unknown state) and before input
   * validation, any provider work and the rate-guard lease.
   *
   * Two refusals are possible and they are deliberately different:
   * - `409 system_off` — the state was read and is OFF. An operator can turn it back on.
   * - `503 operational_state_unavailable` — there is no persisted state, or it cannot be read or
   *   parsed. The system cannot verify its own control state, so it refuses new work and says so
   *   explicitly instead of claiming to be safely OFF.
   */
  function operationalRefusal(res, decision) {
    const state = operationalState ? operationalState.describe() : null;
    if (decision.code === SYSTEM_OFF) {
      return res.status(409).json({
        error: SYSTEM_OFF,
        message: 'TRYN is not operational. Turn it on through POST /api/system/mode before starting new scans or evaluations. Open paper positions are unaffected.',
        operationalState: state,
        liveTradingEnabled: false
      });
    }
    return res.status(503).json({
      error: OPERATIONAL_STATE_UNAVAILABLE,
      message: 'TRYN cannot verify its operational state, so no new scan, evaluation or paper entry may start. This is not OFF: the state is unknown. Restore the persisted operational state before running new work.',
      operationalState: state,
      controlAvailable: false,
      liveTradingEnabled: false
    });
  }

  function requireOperational(req, res, next) {
    const decision = operationalGate.check();
    if (decision.allowed) return next();
    return operationalRefusal(res, decision);
  }

  /**
   * Records a refused control attempt. The presented value is never part of the record.
   * SEC-01: admission is bounded per window; repeats are counted and reported in an aggregate row
   * instead of writing an unbounded number of journal rows from an anonymous caller.
   */
  function auditRejectedControl(req, reason = 'unauthorized') {
    const journal = app.locals.intelligencePipeline?.journal;
    if (!journal) return;
    try {
      const admission = app.locals.controlAudit.record({
        source: resolveClientSource(req),
        reason,
        method: req.method,
        path: req.path,
        controlSurface: app.locals.operatorControl.enabled ? 'operator_token_required' : 'disabled'
      });
      for (const entry of admission.events) journal.append(entry);
    } catch (error) {
      logger.error({ err: error.message, path: req.path }, 'failed to journal a rejected control request');
    }
  }

  // Bounded request bodies and baseline security headers for every response, including parser
  // failures. Framing headers are deliberately omitted: the Telegram Mini App may be embedded by
  // Telegram, and a blanket DENY would break that documented surface.
  const maxBodyBytes = Number.isFinite(Number(config.api?.maxBodyBytes)) && Number(config.api.maxBodyBytes) > 0
    ? Number(config.api.maxBodyBytes)
    : 100 * 1024;
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Permitted-Cross-Domain-Policies', 'none');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Cross-Origin-Resource-Policy', 'same-origin');
    res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (req.path === '/api' || req.path.startsWith('/api/')) {
      res.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      res.set('Cache-Control', 'no-store');
    }
    if (isSecureRequest(req)) res.set('Strict-Transport-Security', 'max-age=15552000');
    next();
  });
  app.use(express.json({ limit: maxBodyBytes }));

  app.use((req, res, next) => {
    logger.info({ method: req.method, path: req.originalUrl }, 'incoming request');
    next();
  });

  /**
   * Read-surface registry (Phase 5, component 4).
   *
   * Every public read handler is registered through this helper so that the exact same
   * function can be mounted a second time behind the Mini App bearer session. The public
   * route keeps its existing contract for the web dashboard; no business logic is copied.
   */
  const readHandlers = Object.create(null);
  function mountRead(name, path, handler) {
    readHandlers[name] = handler;
    const guards = THROTTLED_READS.has(name) ? [readThrottleMiddleware] : [];
    app.get(path, ...guards, handler);
  }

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

  // Minimal dependency health: the process can answer, SQLite is queryable and the persisted
  // operational state is verified. It deliberately does not claim provider, Telegram or trading
  // readiness; `/api/ready` is the fuller local readiness gate. A 200 never implies safe trading.
  app.get('/api/health', (req, res) => {
    const checks = { database: 'unavailable', operationalState: 'unavailable' };
    try {
      if (app.locals.db?.prepare('SELECT 1 AS ready').get()?.ready === 1) checks.database = 'ok';
    } catch {
      // Fail closed without exposing database errors or configuration.
    }
    try {
      const state = app.locals.operationalState?.status();
      if (state?.available === true && state?.verified === true) checks.operationalState = 'ok';
    } catch {
      // An unverifiable persisted OFF/ON state is not a healthy state.
    }

    const healthy = Object.values(checks).every((check) => check === 'ok');
    return res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'unavailable',
      name: 'TRYN',
      timestamp: new Date().toISOString(),
      phase: 3,
      checks,
      liveTradingEnabled: false
    });
  });

  // Local, side-effect-free readiness: required dependencies only, no provider or Telegram call.
  app.get('/api/ready', (req, res) => {
    const intelligence = app.locals.intelligencePipeline;
    let operational = null;
    try {
      operational = operationalState && typeof operationalState.status === 'function'
        ? operationalState.status()
        : null;
    } catch {
      operational = null;
    }
    let risk = null;
    try { risk = intelligence?.getStatus?.().riskState ?? null; } catch { risk = null; }
    let intelligenceStatus = null;
    try { intelligenceStatus = intelligence?.getStatus?.() ?? null; } catch { intelligenceStatus = null; }
    const operationalBypass = !operationalState
      && config.allowUnverifiedOperationalState === true
      && String(config.nodeEnv ?? process.env.NODE_ENV ?? '').toLowerCase() !== 'production';
    const checks = {
      database: Boolean(app.locals.db && app.locals.db.open !== false),
      intelligence: Boolean(intelligenceStatus && intelligenceStatus.liveTradingEnabled === false
        && intelligenceStatus.paperTradingOnly === true && intelligenceStatus.account?.simulated === true),
      operationalState: operationalBypass || Boolean(operational && operational.available === true && operational.verified === true),
      riskState: Boolean(risk && risk.stateVerified === true && risk.persistenceAvailable === true)
    };
    const ready = Object.values(checks).every(Boolean);
    return res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      ready,
      checks,
      optional: {
        marketProvider: currentProviderHealth(),
        telegram: app.locals.telegramHealth || { status: 'unconfigured', connectivity: 'unverified' }
      },
      liveTradingEnabled: false
    });
  });

  mountRead('readVersion', '/api/version', (req, res) => {
    res.json({
      name: 'TRYN',
      version: pkg.version,
      phase: 3,
      frontend: 'TRAVIS SCOTT',
      liveTradingEnabled: false
    });
  });

  mountRead('readStatus', '/api/status', (req, res) => {
    const intelligence = app.locals.intelligencePipeline;
    const marketProvider = currentProviderHealth();
    const latestScanRun = (() => {
      try { return app.locals.marketIntelligence?.getRecentScans?.(1)?.[0] ?? null; } catch { return null; }
    })();
    res.json({
      systemMode: config.systemMode || 'PAPER',
      liveTradingEnabled: false,
      frontend: 'TRAVIS SCOTT',
      phase: 3,
      status: 'safe_mode',
      autonomousMode: Boolean(app.locals.autonomy && app.locals.autonomy.enabled && app.locals.autonomy.running),
      autonomy: app.locals.autonomy || { enabled: config.autonomy?.enabled === true, running: false, status: config.autonomy?.enabled === true ? 'not_started' : 'disabled' },
      telegram: app.locals.telegramHealth || { status: 'unconfigured' },
      timestamp: new Date().toISOString(),
      database: app.locals.db && app.locals.db.open !== false ? 'initialized' : 'unavailable',
      marketIntelligence: marketProvider.status || 'unverified',
      marketProvider,
      latestScan: latestScanRun,
      intelligence: intelligence ? 'available' : 'not-configured',
      paperTrading: intelligence ? 'paper_only' : 'not-configured',
      monitoring: config.paper?.monitorEnabled === false ? 'disabled' : 'enabled',
      // The persisted operational state is independent of the kill switch and of the system mode:
      // OFF stops new work, it does not override the risk gate. `unavailable` means new work is
      // refused because the state could not be verified; it is never reported as ON or as OFF.
      operational: operationalState ? (operationalState.isVerifiedOn() ? 'ON' : (operationalState.status().available ? 'OFF' : 'unavailable')) : (config.allowUnverifiedOperationalState === true && String(config.nodeEnv ?? process.env.NODE_ENV ?? '').toLowerCase() !== 'production' ? 'UNMANAGED' : 'unavailable'),
      operationalControl: operationalState ? (operationalState.status().available ? 'available' : 'unavailable') : (config.allowUnverifiedOperationalState === true && String(config.nodeEnv ?? process.env.NODE_ENV ?? '').toLowerCase() !== 'production' ? 'unmanaged' : 'unavailable'),
      operationalUpdatedAt: operationalState ? operationalState.get().updatedAt : null,
      riskState: (() => {
        try {
          const state = intelligence?.getStatus?.().riskState;
          return state && state.stateVerified === true && state.persistenceAvailable === true
            ? { available: true, verified: true, killSwitch: state.killSwitch === true, reason: state.killSwitchReason ?? null }
            : { available: false, verified: false, killSwitch: true, reason: 'risk_state_unavailable' };
        } catch {
          return { available: false, verified: false, killSwitch: true, reason: 'risk_state_unavailable' };
        }
      })(),
      sessions: sessionManager ? 'available' : 'not-configured',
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

  mountRead('readIntelligenceStatus', '/api/intelligence/status', (req, res) => {
    const intelligence = app.locals.intelligencePipeline;
    if (!intelligence) return intelligenceUnavailable(res);
    return res.json({
      ...intelligence.getStatus(),
      // Published so the frontend knows how to authenticate without guessing, and never the value.
      operatorControl: app.locals.operatorControl,
      liveTradingEnabled: false
    });
  });

  mountRead('readIntelligenceDecisions', '/api/intelligence/decisions', (req, res) => {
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
   * cannot probe the accepted range or occupy the rate/concurrency window. The operational gate
   * runs second: while TRYN is OFF no new evaluation cycle starts at all.
   */
  app.post('/api/intelligence/evaluate', requireOperator, requireOperational, async (req, res, next) => {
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

  mountRead('readPaperPositions', '/api/paper/positions', (req, res) => {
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

  mountRead('readPositionOutcomes', '/api/paper/positions/:positionId/outcomes', (req, res) => {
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

  mountRead('readPaperJournal', '/api/paper/journal', (req, res) => {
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
   * Read-only accounting reconciliation. The same check gates new paper entries inside the
   * intelligence pipeline; inconsistent records block new exposure and are never rewritten.
   */
  mountRead('readPaperReconciliation', '/api/paper/reconciliation', (req, res, next) => {
    const intelligence = app.locals.intelligencePipeline;
    if (!intelligence) return intelligenceUnavailable(res);
    try {
      const report = typeof intelligence.getAccountingIntegrity === 'function'
        ? intelligence.getAccountingIntegrity()
        : intelligence.reconcileAccounting();
      return res.json({ simulated: true, liveTradingEnabled: false, ...report });
    } catch (error) {
      return next(error);
    }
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

    const quantity = req.body?.quantity === undefined ? null : Number(req.body.quantity);
    if (quantity !== null && (!Number.isFinite(quantity) || quantity <= 0)) {
      return res.status(400).json({ error: 'invalid_close_quantity', message: 'quantity must be a positive finite number.', simulated: true });
    }
    const idempotencyKey = req.get('idempotency-key') ?? null;
    if (idempotencyKey !== null && (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey))) {
      return res.status(400).json({ error: 'invalid_idempotency_key', message: 'A valid Idempotency-Key header is required.', simulated: true });
    }

    try {
      const result = intelligence.closeAtTrustedPrice(positionId, {
        reason: typeof req.body?.reason === 'string' && req.body.reason ? req.body.reason : 'manual_paper_close',
        quantity,
        idempotencyKey
      });
      if (!result.closed && (result.partial || result.idempotent)) {
        return res.json({ simulated: true, liveTradingEnabled: false, ...result });
      }
      if (!result.closed) {
        if (['idempotency_key_required', 'idempotency_key_conflict', 'invalid_idempotency_key'].includes(result.reason)) {
          return res.status(409).json({ error: result.reason, message: 'A stable, unique idempotency key is required for partial close retries.', simulated: true });
        }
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
        actor: `operator:${req.operatorAuthority?.via || 'unknown'}`,
        source: 'operator_api',
        recover: req.body?.recovery === true
      });
      if (state.ok === false) {
        return res.status(503).json({ ...state, liveTradingEnabled: false });
      }
      return res.json({ ...state, liveTradingEnabled: false });
    } catch (error) {
      return next(error);
    }
  });

  /**
   * Read-only operational state.
   *
   * Public because the control panel has to render the real state before any credential exists,
   * and because the state is not a secret. It never contains the operator credential, a session
   * value or any provider key.
   */
  mountRead('readSystemMode', '/api/system/mode', (req, res) => {
    const gate = operationalGate.check();
    res.json({
      ...(operationalState ? operationalState.describe() : {
        mode: 'UNMANAGED',
        operational: null,
        available: false,
        verified: false,
        persisted: false,
        updatedAt: null,
        changedBy: null,
        source: 'unmanaged',
        reason: 'no_persisted_operational_state',
        controlAvailable: false,
        semantics: 'This instance carries no persisted operational state, so its control state cannot be verified. New scans, evaluation cycles and paper entries are refused with 503 operational_state_unavailable until one is injected. The server entrypoint always injects the persisted state.',
        liveTradingEnabled: false,
        paperTradingOnly: true
      }),
      controlGate: {
        decision: gate.decision,
        allowed: gate.allowed,
        failClosed: true,
        unavailableError: OPERATIONAL_STATE_UNAVAILABLE,
        offError: SYSTEM_OFF
      },
      authentication: {
        required: true,
        sessionEndpoint: '/api/auth/session',
        operatorHeader: OPERATOR_TOKEN_HEADER,
        changeEndpoint: 'POST /api/system/mode'
      },
      recentChanges: operationalState ? operationalState.getAuditLog({ limit: 5 }) : []
    });
  });

  /**
   * Changes the persisted operational state to ON or OFF.
   *
   * ON only means the scanning and paper-trading workflow may run; the risk engine and the kill
   * switch remain the authority over every individual action, and LIVE stays rejected by
   * configuration. The change and its audit record are written in one transaction.
   */
  app.post('/api/system/mode', requireOperator, (req, res, next) => {
    if (!operationalState) {
      return res.status(503).json({
        error: 'operational_state_unavailable',
        message: 'This instance carries no persisted operational state.',
        liveTradingEnabled: false
      });
    }

    const requested = req.body?.mode;
    const mode = normalizeOperationalMode(requested);
    if (!mode) {
      return res.status(400).json({
        error: 'invalid_mode',
        message: `mode must be one of ${OPERATIONAL_MODES.join(', ')}.`,
        allowed: OPERATIONAL_MODES,
        liveTradingEnabled: false
      });
    }

    try {
      const result = operationalState.set(mode, {
        actor: 'operator',
        source: req.operatorAuthority?.via ?? 'unknown',
        reason: typeof req.body?.reason === 'string' ? req.body.reason : null
      });
      return res.json({
        changed: result.changed,
        previousMode: result.previousMode,
        auditId: result.auditId,
        ...operationalState.describe()
      });
    } catch (error) {
      return next(error);
    }
  });

  /**
   * Exchanges the operator credential for a browser session.
   *
   * The credential arrives in the request body, is compared in constant time, and is never stored
   * or echoed. The response carries an opaque session cookie (`HttpOnly`, `SameSite=Strict`, and
   * `Secure` over TLS) plus the CSRF value the browser must echo on state-changing requests.
   */
  app.post('/api/auth/session', (req, res, next) => {
    if (!sessionManager) {
      return res.status(503).json({
        error: 'sessions_unavailable',
        message: 'Operator sessions are not configured on this instance.',
        authenticated: false,
        liveTradingEnabled: false
      });
    }

    try {
      const result = sessionManager.login({
        token: typeof req.body?.token === 'string' ? req.body.token : '',
        source: resolveClientSource(req)
      });
      if (!result.ok) {
        if (result.code === 'too_many_attempts') {
          res.set('Retry-After', String(Math.max(1, Math.ceil((result.retryAfterMs ?? 0) / 1_000))));
        }
        auditRejectedControl(req, result.code);
        const status = result.code === 'control_disabled' ? 503 : result.code === 'too_many_attempts' ? 429 : 401;
        return res.status(status).json({
          error: result.code,
          message: result.message,
          authenticated: false,
          liveTradingEnabled: false
        });
      }

      sessionManager.pruneExpired();
      res.set('Set-Cookie', serializeSessionCookie(result.cookieValue, {
        maxAgeMs: result.ttlMs,
        secure: isSecureRequest(req)
      }));
      return res.json({
        authenticated: true,
        expiresAt: result.expiresAt,
        csrfToken: result.csrfToken,
        csrfHeader: CSRF_HEADER,
        liveTradingEnabled: false
      });
    } catch (error) {
      return next(error);
    }
  });

  /** Reports whether the caller currently holds a live session. Never returns the session value. */
  app.get('/api/auth/session', (req, res) => {
    if (!sessionManager) {
      return res.json({ authenticated: false, sessionsAvailable: false, liveTradingEnabled: false });
    }
    const verified = sessionManager.verify(readCookie(req.get('cookie'), SESSION_COOKIE));
    if (!verified.ok) {
      return res.json({ authenticated: false, reason: verified.code, csrfHeader: CSRF_HEADER, liveTradingEnabled: false });
    }
    return res.json({
      authenticated: true,
      expiresAt: verified.session.expiresAt,
      csrfHeader: CSRF_HEADER,
      liveTradingEnabled: false
    });
  });

  /**
   * Ends the caller's session.
   *
   * Revoking a stored session requires the caller's own authority: the operator credential, or the
   * live session cookie together with its CSRF value. An anonymous caller can only clear the cookie
   * it already holds, which changes no server state.
   */
  app.delete('/api/auth/session', (req, res) => {
    const cookieValue = readCookie(req.get('cookie'), SESSION_COOKIE);
    let revoked = false;

    if (sessionManager && cookieValue) {
      const viaToken = Boolean(operatorToken) && controlTokenMatches(req.get(OPERATOR_TOKEN_HEADER), operatorToken);
      if (viaToken) {
        revoked = sessionManager.revoke(cookieValue);
      } else {
        const verified = sessionManager.verify(cookieValue);
        if (verified.ok && sessionManager.csrfMatches(verified.session, req.get(CSRF_HEADER))) {
          revoked = sessionManager.revoke(cookieValue);
        }
      }
    }

    res.set('Set-Cookie', clearSessionCookie({ secure: isSecureRequest(req) }));
    return res.json({ authenticated: false, revoked, liveTradingEnabled: false });
  });

  /**
   * Telegram Mini App session exchange (Phase 5, component 2).
   *
   * Exchanges raw Telegram Mini App `initData` for a short-lived, read-only bearer session. The
   * chain is deliberately strict and fail-closed:
   *
   *   1. rate/concurrency guard — this endpoint is unauthenticated by design, so bounded work
   *      is claimed before any parsing or crypto;
   *   2. strict body schema — exactly one `initData` string, bounded in length;
   *   3. configuration — the bot token and the numeric operator allowlist come from server-side
   *      configuration only. Missing or malformed configuration means no session exists to
   *      issue (`503 miniapp_disabled`); neither value is ever accepted from, or echoed to, the
   *      request;
   *   4. `verifyInitData` — Telegram's signature and freshness, from the existing validator;
   *   5. allowlist — the verified Telegram user id must match the configured operator id list.
   *
   * Steps 4 and 5 return one generic refusal (`401 miniapp_session_denied`) so a caller cannot
   * probe whether an arbitrary Telegram account is on the allowlist: a wrong signature, stale
   * data and a non-allowlisted identity are indistinguishable from outside.
   *
   * The issued token is a cryptographically random opaque value returned exactly once; only its
   * SHA-256 digest is stored. The session is read-only and is never operator authority: it does
   * not satisfy `requireOperator`, the operator token header, a browser operator session or the
   * CSRF contract, and no existing gate is relaxed for it.
   */
  function miniAppSessionRefusal(res) {
    return res.status(401).json({
      error: 'miniapp_session_denied',
      message: 'A Mini App session could not be issued.',
      liveTradingEnabled: false
    });
  }

  app.post('/api/telegram/session', (req, res) => {
    const lease = app.locals.miniAppSessionGuard.acquire();
    if (!lease.ok) {
      res.set('Retry-After', String(Math.max(1, Math.ceil(lease.retryAfterMs / 1_000))));
      return res.status(429).json({
        error: lease.code,
        message: lease.code === 'concurrency_limited'
          ? 'Another Mini App session request is already in progress.'
          : 'Mini App session requests are rate limited.',
        retryAfterMs: lease.retryAfterMs,
        liveTradingEnabled: false
      });
    }

    try {
      // Strict schema: exactly one `initData` string field, bounded in length. Nothing else.
      const body = req.body;
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      if (keys.length !== 1 || keys[0] !== 'initData' || typeof body.initData !== 'string' || !body.initData) {
        return res.status(400).json({
          error: 'invalid_request',
          message: 'The request body must contain exactly one non-empty initData string.',
          liveTradingEnabled: false
        });
      }
      const initData = body.initData;
      if (initData.length > MAX_INIT_DATA_LENGTH) {
        return res.status(400).json({
          error: 'invalid_request',
          message: 'The initData string exceeds the accepted size.',
          liveTradingEnabled: false
        });
      }

      // Server-side configuration only. The bot token never leaves this process, and a missing
      // or malformed allowlist means the whole exchange is disabled, never open.
      const botToken = config.secrets?.telegramBotToken || '';
      const operatorIds = normalizeOperatorIds(config.telegram?.operatorChatIds);
      const sessions = app.locals.miniAppSessions;
      if (!botToken.trim() || !operatorIds.ok || !sessions) {
        return res.status(503).json({
          error: 'miniapp_disabled',
          message: 'Mini App sessions are disabled until the Telegram bot configuration is complete.',
          liveTradingEnabled: false
        });
      }

      const verification = verifyInitData(initData, { botToken });
      if (!verification.ok || !operatorIds.ids.includes(verification.user.id)) {
        return miniAppSessionRefusal(res);
      }

      const session = sessions.issue({ userId: verification.user.id });
      if (!session.ok) return miniAppSessionRefusal(res);

      // The raw token is returned exactly once, to the authorized client only. It is never
      // logged, never persisted and never included in an error path.
      return res.json({
        authenticated: true,
        readOnly: true,
        tokenType: 'bearer',
        token: session.token,
        expiresAt: session.expiresAt,
        liveTradingEnabled: false
      });
    } finally {
      lease.release();
    }
  });

  mountRead('readMarketStatus', '/api/market/status', (req, res) => {
    const service = app.locals.marketIntelligence;
    const providerHealth = currentProviderHealth();
    const recentScans = (() => {
      try { return service?.getRecentScans?.(20) ?? []; } catch { return []; }
    })();
    res.json({
      phase: 3,
      status: service ? 'configured' : 'not-configured',
      providers: {
        dexscreener: Boolean(service),
        helius: Boolean(service?.providers?.helius?.enabled)
      },
      verification: {
        dexscreener: providerHealth.providers?.dexscreener?.connectivity ?? 'unverified',
        helius: providerHealth.providers?.helius?.connectivity ?? 'unverified'
      },
      providerHealth,
      scans: { latest: recentScans[0] ?? null, recent: recentScans },
      liveTradingEnabled: false
    });
  });

  /**
   * Discovery scans only run while TRYN is operational. OFF and an unverifiable state both refuse
   * before any provider work, and the operator gate runs first so an unknown state never becomes
   * an unauthenticated control surface.
   */
  app.post('/api/scan', requireOperator, requireOperational, async (req, res, next) => {
    const scanner = app.locals.marketIntelligence;
    if (!scanner) {
      return res.status(503).json({
        error: 'market_intelligence_unavailable',
        message: 'Market intelligence is not configured.'
      });
    }

    try {
      const result = await scanner.scan({ source: 'api', actor: req.operatorAuthority?.via ?? 'operator' });
      return res.status(result.status === 'unavailable' ? 503 : 200).json(result);
    } catch (error) {
      return next(error);
    }
  });

  app.get('/api/market/candidates', readThrottleMiddleware, (req, res) => {
    const latestScan = app.locals.marketIntelligence?.getLatestScan?.();
    if (!latestScan) {
      return res.status(404).json({
        error: 'scan_not_run',
        message: 'Run POST /api/scan before requesting discovered candidates.'
      });
    }
    return res.json(latestScan);
  });

  /** Durable scan-run history: requested, running, completed, failed or cancelled. */
  mountRead('readMarketScans', '/api/market/scans', (req, res) => {
    const service = app.locals.marketIntelligence;
    if (!service || typeof service.getRecentScans !== 'function') {
      return res.status(503).json({
        error: 'market_intelligence_unavailable',
        message: 'Market intelligence is not configured.'
      });
    }
    const requestedLimit = Number(req.query.limit ?? 20);
    return res.json({
      scans: service.getRecentScans(Number.isFinite(requestedLimit) ? requestedLimit : 20),
      liveTradingEnabled: false
    });
  });

  app.get('/api/market/snapshots/:tokenAddress', readThrottleMiddleware, (req, res, next) => {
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

  /**
   * Read-only wallet view (Phase 4, component 5).
   *
   * The only wallet data this system can expose without a key-management flow: the configured
   * public address and a verified public SOL balance read from the operator's own configured
   * RPC endpoint. The route itself is a single JSON-RPC `getBalance` read; it writes nothing,
   * starts no scan, evaluates nothing, moves no position, journals nothing and cannot sign or
   * broadcast anything. The reader fails closed: a missing public address or a missing RPC
   * configuration is an explicit reason, an RPC failure is never a zero balance, and no
   * secret, endpoint URL or provider error detail ever reaches the response.
   */
  mountRead('readWallet', '/api/wallet', async (req, res, next) => {
    const walletReader = app.locals.walletReader || null;
    if (!walletReader) {
      return res.status(503).json({
        error: 'wallet_reader_unavailable',
        message: 'The wallet reader is not configured on this instance.',
        simulated: true,
        liveTradingEnabled: false
      });
    }
    try {
      const wallet = await walletReader.getWalletView();
      return res.json({ simulated: true, liveTradingEnabled: false, wallet });
    } catch (error) {
      return next(error);
    }
  });

  /** The placeholder list no longer includes /api/wallet: it is a real read-only route now. */
  // ------------------------------------------------------------------
  // Mini App protected read surface (Phase 5, component 4)
  //
  // Every Mini App data read is served by these routes only: each one requires a valid
  // Mini App bearer session (verified against the database on every request) before the
  // shared read handler runs. The handlers above are reused verbatim, so the response
  // contracts are identical to the public dashboard reads. The public routes keep their
  // exact behavior for the web dashboard; Mini App sessions authorize nothing else.
  // ------------------------------------------------------------------

  /**
   * Uniform, non-revealing refusal for the Mini App read surface. Missing, malformed,
   * unknown, expired, revoked, and store-unavailable sessions all fail identically, so
   * the response cannot be used to probe for valid users or tokens. Never echoes the
   * presented credential.
   */
  function miniAppUnauthorized(res) {
    return res.status(401).json({
      error: 'miniapp_unauthorized',
      message: 'A valid Mini App session is required.',
      liveTradingEnabled: false
    });
  }

  /**
   * Mini App bearer-session gate for read-only data.
   *
   * Accepts only the documented `Authorization: Bearer <opaque token>` form. The raw
   * token is verified through the same Mini App session store that issued it (same
   * SHA-256 digest, same expiry and revocation checks, evaluated on every request),
   * so no new session format, signing algorithm, or store is introduced. The token is
   * never logged, echoed, or attached to anything persisted.
   */
  function requireMiniAppSession(req, res, next) {
    const sessions = app.locals.miniAppSessions;
    const header = req.get('authorization');
    const match = typeof header === 'string' ? header.match(/^Bearer ([A-Za-z0-9_-]+)$/) : null;
    if (!sessions || !match) {
      return miniAppUnauthorized(res);
    }
    let verified = { ok: false };
    try {
      verified = sessions.verify(match[1]);
    } catch {
      // Fail closed like any other refusal; no error detail is returned.
    }
    if (!verified.ok) {
      return miniAppUnauthorized(res);
    }
    req.miniAppSession = verified.session;
    return next();
  }

  const MINIAPP_PREFIX = '/api/telegram/miniapp';
  for (const [name, readPath] of [
    ['readVersion', '/version'],
    ['readStatus', '/status'],
    ['readIntelligenceStatus', '/intelligence/status'],
    ['readIntelligenceDecisions', '/intelligence/decisions'],
    ['readPaperPositions', '/paper/positions'],
    ['readPositionOutcomes', '/paper/positions/:positionId/outcomes'],
    ['readPaperJournal', '/paper/journal'],
    ['readSystemMode', '/system/mode'],
    ['readMarketStatus', '/market/status'],
    ['readWallet', '/wallet']
  ]) {
    const guards = THROTTLED_READS.has(name) ? [readThrottleMiddleware] : [];
    app.get(`${MINIAPP_PREFIX}${readPath}`, ...guards, requireMiniAppSession, readHandlers[name]);
  }

  /**
   * Same-origin serving of the existing TRAVIS SCOTT assets, from an explicit allowlist.
   * Registered after the API routes and before the 404 handler, so an API path can never be
   * shadowed by a file and a file outside the allowlist can never be reached.
   */
  if (config.frontend?.serveAssets !== false) {
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const asset = resolveFrontendAsset(req.path);
      if (!asset) return next();
      res.set('X-Content-Type-Options', 'nosniff');
      res.type(asset.contentType);
      if (!asset.cacheable) res.set('Cache-Control', 'no-cache');
      return res.sendFile(asset.file, { root: FRONTEND_ROOT }, (error) => (error ? next(error) : undefined));
    });
  }

  app.use((req, res) => {
    res.status(404).json({
      error: 'not_found',
      message: 'Route not found in the TRYN backend.',
      path: req.originalUrl
    });
  });

  app.use((error, req, res, next) => {
    if (error?.type === 'entity.too.large' || error?.status === 413) {
      return res.status(413).json({
        error: 'payload_too_large',
        message: `The request body exceeds the ${maxBodyBytes}-byte limit.`,
        liveTradingEnabled: false
      });
    }
    if (error?.type === 'entity.parse.failed' || (error instanceof SyntaxError && error?.status === 400)) {
      return res.status(400).json({
        error: 'invalid_json',
        message: 'The request body is not valid JSON.',
        liveTradingEnabled: false
      });
    }
    if (error?.type === 'encoding.unsupported' || error?.status === 415) {
      return res.status(415).json({
        error: 'unsupported_encoding',
        message: 'The request body encoding is not supported.',
        liveTradingEnabled: false
      });
    }
    logger.error({ err: error.message, stack: error.stack }, 'Unhandled server error');
    res.status(error.status >= 400 && error.status < 500 ? error.status : 500).json({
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
