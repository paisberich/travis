const path = require('node:path');
const dotenv = require('dotenv');
const { loadOperatorCredential, FILE_ENV: OPERATOR_CREDENTIAL_FILE_ENV } = require('../auth/operator-credential');
const { DEFAULT_FILTERS } = require('../market/filters');
const { DEFAULT_RANKING_WEIGHTS } = require('../market/ranking');
const { DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS } = require('../paper/positions');
const { DEFAULT_MAX_GRACE_MS } = require('../paper/outcomes');
const {
  DEFAULT_SESSION_TTL_MS,
  DEFAULT_MAX_LOGIN_ATTEMPTS,
  DEFAULT_LOGIN_WINDOW_MS,
  DEFAULT_MAX_LOGIN_SOURCES
} = require('../auth/sessions');
const {
  DEFAULT_AUDIT_WINDOW_MS,
  DEFAULT_AUDIT_MAX_EVENTS,
  DEFAULT_AUDIT_MAX_SOURCES
} = require('../system/security-audit');
const {
  DEFAULT_MINIAPP_SESSION_TTL_MS,
  MIN_MINIAPP_SESSION_TTL_MS,
  MAX_MINIAPP_SESSION_TTL_MS
} = require('../telegram/miniapp-session');

// Resolve `.env` against this file, not `process.cwd()`. Hosting panels that start Node from a
// different directory otherwise load nothing and log `injected env (0) from .env`. Values already
// present in the real environment keep precedence, exactly as before. The operator credential has
// its own file/private-path resolution and does not depend on this file being parsed.
const PROJECT_ENV_PATH = path.join(path.resolve(__dirname, '..', '..'), '.env');
dotenv.config({ path: PROJECT_ENV_PATH, quiet: true });

const VALID_SYSTEM_MODES = new Set(['OFF', 'PAPER', 'LIVE']);
const DEFAULT_AUTONOMY_INTERVALS = Object.freeze({
  monitorIntervalMs: 60_000,
  scanIntervalMs: 300_000,
  evaluateIntervalMs: 300_000
});

function autonomyConfig(env) {
  const enabledRaw = env.TRYN_AUTONOMY_ENABLED;
  if (enabledRaw !== undefined && !['true', 'false'].includes(String(enabledRaw).trim().toLowerCase())) {
    throw new Error('TRYN_AUTONOMY_ENABLED must be true or false.');
  }
  return {
    enabled: String(enabledRaw || 'false').trim().toLowerCase() === 'true',
    monitorIntervalMs: numericSetting(env, 'TRYN_AUTONOMY_MONITOR_INTERVAL_MS', DEFAULT_AUTONOMY_INTERVALS.monitorIntervalMs, {
      min: 1_000, max: 86_400_000, integer: true
    }),
    scanIntervalMs: numericSetting(env, 'TRYN_AUTONOMY_SCAN_INTERVAL_MS', DEFAULT_AUTONOMY_INTERVALS.scanIntervalMs, {
      min: 1_000, max: 86_400_000, integer: true
    }),
    evaluateIntervalMs: numericSetting(env, 'TRYN_AUTONOMY_EVALUATE_INTERVAL_MS', DEFAULT_AUTONOMY_INTERVALS.evaluateIntervalMs, {
      min: 1_000, max: 86_400_000, integer: true
    })
  };
}

function numericSetting(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER, integer = false } = {}) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`${name} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max}.`);
  }
  return value;
}

function apiPortSetting(env) {
  // Keep the explicit deployment override, platform fallback and local default easy to audit.
  const raw = env.TRYN_API_PORT || env.PORT || 4100;
  const name = env.TRYN_API_PORT ? 'TRYN_API_PORT' : env.PORT ? 'PORT' : null;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${name || 'API port'} must be a decimal integer between 1 and 65535.`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) {
    throw new Error(`${name || 'API port'} must be a decimal integer between 1 and 65535.`);
  }
  return value;
}

function validateSystemMode(mode) {
  const normalized = String(mode || 'PAPER').trim().toUpperCase();

  if (!VALID_SYSTEM_MODES.has(normalized)) {
    throw new Error(`Unsupported TRYN_SYSTEM_MODE: ${mode}. Expected OFF, PAPER, or LIVE.`);
  }

  if (normalized === 'LIVE') {
    throw new Error('LIVE trading is disabled. Use OFF or PAPER only.');
  }

  return normalized;
}

const DECISION_PROVIDERS = new Set(['heuristic', 'http']);

function parseChatIds(raw) {
  // Telegram chat ids are arbitrary integers, so keep them as strings; the comparison layer is
  // string-based. Empty and malformed values are dropped, never coerced into a false authority.
  return Array.from(new Set(String(raw || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)));
}

function decisionProvider(env) {
  const provider = String(env.TRYN_DECISION_PROVIDER || 'heuristic').trim().toLowerCase();
  if (!DECISION_PROVIDERS.has(provider)) {
    throw new Error(`Unsupported TRYN_DECISION_PROVIDER: ${provider}. Expected heuristic or http.`);
  }
  if (provider === 'http' && !String(env.TRYN_DECISION_API_URL || '').trim()) {
    throw new Error('TRYN_DECISION_PROVIDER=http requires TRYN_DECISION_API_URL.');
  }
  return provider;
}

function createConfig(overrides = {}, { loadCredentialFile = false } = {}) {
  const env = { ...process.env, ...overrides };
  const credentialConfiguredExplicitly = Object.hasOwn(overrides, 'TRYN_CONTROL_TOKEN')
    || Object.hasOwn(overrides, OPERATOR_CREDENTIAL_FILE_ENV);
  const operatorCredential = loadCredentialFile || credentialConfiguredExplicitly
    ? loadOperatorCredential({ env })
    : {
      token: typeof env.TRYN_CONTROL_TOKEN === 'string' ? env.TRYN_CONTROL_TOKEN : '',
      source: env.TRYN_CONTROL_TOKEN ? 'environment' : 'unresolved',
      error: null
    };
  const systemMode = validateSystemMode(env.TRYN_SYSTEM_MODE || 'PAPER');
  const databaseUrl = env.DATABASE_URL || path.join(process.cwd(), 'data', 'tryn.db');
  const marketFreshnessMs = numericSetting(env, 'TRYN_MARKET_MAX_FRESHNESS_MS', DEFAULT_FILTERS.maxFreshnessMs, {
    min: 1_000,
    max: 3_600_000,
    integer: true
  });
  const rankingWeights = Object.fromEntries(
    Object.entries(DEFAULT_RANKING_WEIGHTS).map(([factor, defaultValue]) => [
      factor,
      numericSetting(env, `TRYN_RANK_WEIGHT_${factor.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`, defaultValue, {
        min: 0,
        max: 1
      })
    ])
  );
  if (Object.values(rankingWeights).every((weight) => weight === 0)) {
    throw new Error('At least one TRYN market ranking weight must be greater than zero.');
  }

  return {
    nodeEnv: env.NODE_ENV || 'development',
    // TRYN_API_PORT is explicitly configurable for panels that do not inject PORT.
    apiPort: apiPortSetting(env),
    logLevel: env.TRYN_LOG_LEVEL || 'info',
    systemMode,
    databaseUrl,
    market: {
      filters: {
        minLiquidityUsd: numericSetting(env, 'TRYN_MARKET_MIN_LIQUIDITY_USD', DEFAULT_FILTERS.minLiquidityUsd),
        minVolume1hUsd: numericSetting(env, 'TRYN_MARKET_MIN_VOLUME_1H_USD', DEFAULT_FILTERS.minVolume1hUsd),
        minTransactions5m: numericSetting(env, 'TRYN_MARKET_MIN_TRANSACTIONS_5M', DEFAULT_FILTERS.minTransactions5m, {
          integer: true
        }),
        maxAgeMinutes: numericSetting(env, 'TRYN_MARKET_MAX_AGE_MINUTES', DEFAULT_FILTERS.maxAgeMinutes, {
          integer: true
        }),
        maxFreshnessMs: marketFreshnessMs
      },
      maxFreshnessMs: marketFreshnessMs,
      cacheTtlMs: numericSetting(env, 'TRYN_MARKET_CACHE_TTL_MS', 15_000, { min: 0, max: 300_000, integer: true }),
      staleCacheTtlMs: numericSetting(env, 'TRYN_MARKET_STALE_CACHE_TTL_MS', 120_000, { min: 0, max: 3_600_000, integer: true }),
      providerTimeoutMs: numericSetting(env, 'TRYN_MARKET_PROVIDER_TIMEOUT_MS', 8_000, { min: 100, max: 120_000, integer: true }),
      providerRetries: numericSetting(env, 'TRYN_MARKET_PROVIDER_RETRIES', 2, { min: 0, max: 5, integer: true }),
      retryBaseMs: numericSetting(env, 'TRYN_MARKET_RETRY_BASE_MS', 250, { min: 0, max: 30_000, integer: true }),
      maxBackoffMs: numericSetting(env, 'TRYN_MARKET_MAX_BACKOFF_MS', 2_000, { min: 0, max: 60_000, integer: true }),
      dexRateLimitMs: numericSetting(env, 'DEXSCREENER_RATE_LIMIT_MS', 100, { min: 0, max: 60_000, integer: true }),
      heliusRateLimitMs: numericSetting(env, 'HELIUS_RATE_LIMIT_MS', 250, { min: 0, max: 60_000, integer: true }),
      maxDiscoveryTokens: numericSetting(env, 'TRYN_MARKET_MAX_DISCOVERY_TOKENS', 90, { min: 1, max: 500, integer: true }),
      tokenBatchSize: numericSetting(env, 'TRYN_MARKET_TOKEN_BATCH_SIZE', 30, { min: 1, max: 30, integer: true }),
      maxPairsPerScan: numericSetting(env, 'TRYN_MARKET_MAX_PAIRS_PER_SCAN', 500, { min: 1, max: 5_000, integer: true }),
      maxEnrichmentTokens: numericSetting(env, 'TRYN_MARKET_MAX_ENRICHMENT_TOKENS', 10, { min: 0, max: 100, integer: true }),
      snapshotRetentionDays: numericSetting(env, 'TRYN_MARKET_SNAPSHOT_RETENTION_DAYS', 30, { min: 1, max: 3_650, integer: true }),
      rankingWeights
    },
    risk: {
      maxPositionSizeUsd: numericSetting(env, 'TRYN_RISK_MAX_POSITION_USD', 50, { min: 1, max: 1_000_000 }),
      maxPortfolioExposureUsd: numericSetting(env, 'TRYN_RISK_MAX_EXPOSURE_USD', 200, { min: 1, max: 10_000_000 }),
      maxOpenPositions: numericSetting(env, 'TRYN_RISK_MAX_OPEN_POSITIONS', 3, { min: 0, max: 100, integer: true }),
      maxDailyLossUsd: numericSetting(env, 'TRYN_RISK_MAX_DAILY_LOSS_USD', 100, { min: 1, max: 10_000_000 }),
      maxTradeLossUsd: numericSetting(env, 'TRYN_RISK_MAX_TRADE_LOSS_USD', 25, { min: 0.01, max: 1_000_000 }),
      minLiquidityUsd: numericSetting(env, 'TRYN_RISK_MIN_LIQUIDITY_USD', 50_000, { min: 0, max: 100_000_000 }),
      maxSlippageBps: numericSetting(env, 'TRYN_RISK_MAX_SLIPPAGE_BPS', 300, { min: 1, max: 10_000, integer: true }),
      maxDataAgeMs: numericSetting(env, 'TRYN_RISK_MAX_DATA_AGE_MS', 120_000, { min: 1_000, max: 3_600_000, integer: true }),
      lossCooldownMs: numericSetting(env, 'TRYN_RISK_LOSS_COOLDOWN_MS', 300_000, { min: 0, max: 86_400_000, integer: true }),
      minConfidence: numericSetting(env, 'TRYN_RISK_MIN_CONFIDENCE', 0.6, { min: 0, max: 1 }),
      maxAnomalyPenalty: numericSetting(env, 'TRYN_RISK_MAX_ANOMALY_PENALTY', 15, { min: 0, max: 1_000 }),
      duplicateWindowMs: numericSetting(env, 'TRYN_RISK_DUPLICATE_WINDOW_MS', 300_000, { min: 0, max: 86_400_000, integer: true }),
      minCashReserveUsd: numericSetting(env, 'TRYN_RISK_MIN_CASH_RESERVE_USD', 0, { min: 0, max: 10_000_000 }),
      killSwitch: env.TRYN_RISK_KILL_SWITCH === 'true'
    },
    decision: {
      provider: decisionProvider(env),
      model: env.TRYN_DECISION_MODEL || 'tryn-heuristic-v1',
      apiUrl: env.TRYN_DECISION_API_URL || '',
      apiKey: env.TRYN_DECISION_API_KEY || env.GEMINI_API_KEY || '',
      timeoutMs: numericSetting(env, 'TRYN_DECISION_TIMEOUT_MS', 8_000, { min: 100, max: 120_000, integer: true }),
      maxRationaleLength: numericSetting(env, 'TRYN_DECISION_MAX_RATIONALE_LENGTH', 500, { min: 40, max: 2_000, integer: true }),
      heuristic: {
        minLiquidityUsd: numericSetting(env, 'TRYN_DECISION_MIN_LIQUIDITY_USD', 50_000, { min: 0, max: 100_000_000 }),
        minVolume1hUsd: numericSetting(env, 'TRYN_DECISION_MIN_VOLUME_1H_USD', 25_000, { min: 0, max: 100_000_000 }),
        minTransactions5m: numericSetting(env, 'TRYN_DECISION_MIN_TRANSACTIONS_5M', 20, { min: 0, max: 100_000, integer: true }),
        momentumThresholdPct: numericSetting(env, 'TRYN_DECISION_MOMENTUM_THRESHOLD_PCT', 3, { min: 0, max: 1_000 }),
        minBuyRatio: numericSetting(env, 'TRYN_DECISION_MIN_BUY_RATIO', 0.55, { min: 0, max: 1 }),
        stopLossPct: numericSetting(env, 'TRYN_DECISION_STOP_LOSS_PCT', 0.25, { min: 0.01, max: 0.95 }),
        targetPct: numericSetting(env, 'TRYN_DECISION_TARGET_PCT', 0.5, { min: 0.01, max: 10 }),
        defaultPositionSizeUsd: numericSetting(env, 'TRYN_PAPER_POSITION_SIZE_USD', 25, { min: 1, max: 1_000_000 }),
        timeframeMinutes: 15
      }
    },
    paper: {
      positionSizeUsd: numericSetting(env, 'TRYN_PAPER_POSITION_SIZE_USD', 25, { min: 1, max: 1_000_000 }),
      slippageBps: numericSetting(env, 'TRYN_PAPER_SLIPPAGE_BPS', 150, { min: 0, max: 10_000, integer: true }),
      feeBps: numericSetting(env, 'TRYN_PAPER_FEE_BPS', 100, { min: 0, max: 10_000, integer: true }),
      initialBalanceUsd: numericSetting(env, 'TRYN_PAPER_INITIAL_BALANCE_USD', 1_000, { min: 1, max: 100_000_000 }),
      priceMaxAgeMs: numericSetting(env, 'TRYN_PAPER_PRICE_MAX_AGE_MS', 120_000, { min: 1_000, max: 3_600_000, integer: true }),
      monitorEnabled: env.TRYN_PAPER_MONITOR_ENABLED !== 'false',
      maxPositionsPerCycle: numericSetting(env, 'TRYN_PAPER_MAX_POSITIONS_PER_CYCLE', 10, { min: 1, max: 100, integer: true }),
      takeProfitTargetIndex: numericSetting(env, 'TRYN_PAPER_TAKE_PROFIT_TARGET_INDEX', 0, { min: 0, max: 4, integer: true }),
      // Exit legs never assume zero pool impact. When an observation carries no pool depth, this
      // extra spread is charged on top of the base spread instead of silently using zero.
      unknownDepthFallbackBps: numericSetting(
        env,
        'TRYN_PAPER_UNKNOWN_DEPTH_FALLBACK_BPS',
        DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS,
        { min: 0, max: 10_000, integer: true }
      ),
      // When true, an exit without a known pool depth is rejected instead of using the fallback.
      requireExitLiquidity: env.TRYN_PAPER_REQUIRE_EXIT_LIQUIDITY === 'true',
      // A checkpoint never accepts an observation this far past its due time.
      outcomeMaxGraceMs: numericSetting(
        env,
        'TRYN_PAPER_OUTCOME_MAX_GRACE_MS',
        DEFAULT_MAX_GRACE_MS,
        { min: 1_000, max: 1_800_000, integer: true }
      ),
      outcomeCheckpoints: [1, 5, 15, 30, 60]
    },
    autonomy: autonomyConfig(env),
    api: {
      // Time budget and bounded concurrency/rate protection for POST /api/intelligence/evaluate.
      // The provider path is sequential and unbounded in duration, so the endpoint must bound it.
      evaluateBudgetMs: numericSetting(env, 'TRYN_API_EVALUATE_BUDGET_MS', 15_000, {
        min: 0,
        max: 120_000,
        integer: true
      }),
      evaluateMinIntervalMs: numericSetting(env, 'TRYN_API_EVALUATE_MIN_INTERVAL_MS', 1_000, {
        min: 0,
        max: 600_000,
        integer: true
      }),
      evaluateMaxConcurrent: numericSetting(env, 'TRYN_API_EVALUATE_MAX_CONCURRENT', 1, {
        min: 1,
        max: 8,
        integer: true
      }),
      evaluateMaxCandidates: numericSetting(env, 'TRYN_API_EVALUATE_MAX_CANDIDATES', 20, {
        min: 1,
        max: 20,
        integer: true
      }),
      // Only keep proxy forwarding when the deployment has explicitly configured it. With the
      // default 0, Express ignores X-Forwarded-For and abuse controls use the socket address.
      trustProxyHops: numericSetting(env, 'TRYN_TRUST_PROXY_HOPS', 0, {
        min: 0,
        max: 10,
        integer: true
      }),
      // One bounded policy for expensive reads; see docs/configuration.md.
      readThrottle: {
        enabled: env.TRYN_READ_THROTTLE_ENABLED !== 'false',
        windowMs: numericSetting(env, 'TRYN_READ_THROTTLE_WINDOW_MS', 10_000, {
          min: 1_000,
          max: 600_000,
          integer: true
        }),
        maxPerSource: numericSetting(env, 'TRYN_READ_MAX_PER_SOURCE', 60, {
          min: 1,
          max: 100_000,
          integer: true
        }),
        maxTotal: numericSetting(env, 'TRYN_READ_MAX_TOTAL', 600, {
          min: 1,
          max: 1_000_000,
          integer: true
        }),
        maxTrackedSources: numericSetting(env, 'TRYN_READ_MAX_TRACKED_SOURCES', 1_000, {
          min: 1,
          max: 100_000,
          integer: true
        })
      },
      // Bounded persistence for refused control attempts (SEC-01).
      securityAudit: {
        windowMs: numericSetting(env, 'TRYN_SECURITY_AUDIT_WINDOW_MS', DEFAULT_AUDIT_WINDOW_MS, {
          min: 1_000,
          max: 3_600_000,
          integer: true
        }),
        maxEventsPerWindow: numericSetting(env, 'TRYN_SECURITY_AUDIT_MAX_EVENTS', DEFAULT_AUDIT_MAX_EVENTS, {
          min: 1,
          max: 500,
          integer: true
        }),
        maxTrackedSources: numericSetting(env, 'TRYN_SECURITY_AUDIT_MAX_SOURCES', DEFAULT_AUDIT_MAX_SOURCES, {
          min: 1,
          max: 5_000,
          integer: true
        })
      }
    },
    wallet: {
      // A short public-balance cache bounds RPC amplification; cached values keep their original
      // retrieval time and are marked `cached: true`.
      cacheTtlMs: numericSetting(env, 'TRYN_WALLET_CACHE_TTL_MS', 15_000, {
        min: 0,
        max: 300_000,
        integer: true
      }),
      errorCacheTtlMs: numericSetting(env, 'TRYN_WALLET_ERROR_CACHE_TTL_MS', 5_000, {
        min: 0,
        max: 60_000,
        integer: true
      })
    },
    control: {
      // Environment configuration remains supported; otherwise use a private file outside the
      // repository. Any missing/unsafe file produces an empty credential and a disabled surface.
      token: operatorCredential.token,
      enabled: Boolean(operatorCredential.token),
      source: operatorCredential.source,
      configurationError: operatorCredential.error,
      credentialFileEnv: OPERATOR_CREDENTIAL_FILE_ENV
    },
    auth: {
      // Browser sessions are only a transport for the same operator authority: they can only be
      // created from TRYN_CONTROL_TOKEN and are never a second credential.
      sessionTtlMs: numericSetting(env, 'TRYN_SESSION_TTL_MS', DEFAULT_SESSION_TTL_MS, {
        min: 60_000,
        max: 30 * 24 * 60 * 60 * 1_000,
        integer: true
      }),
      loginMaxAttempts: numericSetting(env, 'TRYN_LOGIN_MAX_ATTEMPTS', DEFAULT_MAX_LOGIN_ATTEMPTS, {
        min: 1,
        max: 1_000,
        integer: true
      }),
      loginAttemptWindowMs: numericSetting(env, 'TRYN_LOGIN_ATTEMPT_WINDOW_MS', DEFAULT_LOGIN_WINDOW_MS, {
        min: 1_000,
        max: 60 * 60 * 1_000,
        integer: true
      }),
      loginMaxTrackedSources: numericSetting(env, 'TRYN_LOGIN_MAX_TRACKED_SOURCES', DEFAULT_MAX_LOGIN_SOURCES, {
        min: 1,
        max: 100_000,
        integer: true
      })
    },
    telegram: {
      // Telegram polling is explicit opt-in and private-chat controls use the existing
      // operational, autonomy and risk services through the backend gateway.
      driver: String(env.TRYN_TELEGRAM_DRIVER || 'off').trim().toLowerCase(),
      operatorChatIds: parseChatIds(env.TRYN_TELEGRAM_CHAT_IDS),
      // Bounded lifetime of a read-only Mini App session (POST /api/telegram/session). The
      // session is a weaker credential than an operator session and never carries operator
      // authority, so its lifetime is short by default and capped well below the operator TTL.
      miniAppSessionTtlMs: numericSetting(env, 'TRYN_MINIAPP_SESSION_TTL_MS', DEFAULT_MINIAPP_SESSION_TTL_MS, {
        min: MIN_MINIAPP_SESSION_TTL_MS,
        max: MAX_MINIAPP_SESSION_TTL_MS,
        integer: true
      })
    },
    frontend: {
      // The backend serves the existing TRAVIS SCOTT assets same-origin by default, from an
      // explicit allowlist, so the session cookie works without a cross-origin cookie policy.
      // Set to false when the assets are hosted elsewhere.
      serveAssets: env.TRYN_SERVE_FRONTEND !== 'false'
    },
    publicConfig: {
      appName: 'TRYN',
      frontendName: 'TRAVIS SCOTT',
      phase: 3,
      autonomousMode: false,
      liveTradingEnabled: false
    },
    secrets: {
      heliusApiKey: env.HELIUS_API_KEY || '',
      heliusRpcUrl: env.HELIUS_RPC_URL || '',
      dexscreenerApiUrl: env.DEXSCREENER_API_URL || 'https://api.dexscreener.com',
      geminiApiKey: env.GEMINI_API_KEY || '',
      telegramBotToken: env.TELEGRAM_BOT_TOKEN || '',
      solanaRpcUrl: env.SOLANA_RPC_URL || '',
      jupiterApiUrl: env.JUPITER_API_URL || '',
      walletPublicKey: env.WALLET_PUBLIC_KEY || '',
      twitterApiKey: env.TWITTER_API_KEY || '',
      twitterApiSecret: env.TWITTER_API_SECRET || '',
      controlToken: operatorCredential.token
    },
    development: {
      enabled: env.NODE_ENV !== 'production',
      debug: env.TRYN_DEBUG === 'true'
    },
    production: {
      enabled: env.NODE_ENV === 'production',
      strictMode: env.TRYN_STRICT_MODE === 'true'
    }
  };
}

module.exports = {
  VALID_SYSTEM_MODES,
  DECISION_PROVIDERS,
  PROJECT_ENV_PATH,
  numericSetting,
  validateSystemMode,
  decisionProvider,
  autonomyConfig,
  DEFAULT_AUTONOMY_INTERVALS,
  createConfig
};
