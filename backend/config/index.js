const path = require('node:path');
const dotenv = require('dotenv');
const { DEFAULT_FILTERS } = require('../market/filters');
const { DEFAULT_RANKING_WEIGHTS } = require('../market/ranking');

dotenv.config();

const VALID_SYSTEM_MODES = new Set(['OFF', 'PAPER', 'LIVE']);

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
  const configured = [
    ['TRYN_API_PORT', env.TRYN_API_PORT],
    ['PORT', env.PORT]
  ].find(([, value]) => value !== undefined && String(value).trim() !== '');
  const [name, raw] = configured || ['API port', 4100];
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${name} must be a decimal integer between 1 and 65535.`);
  }
  const port = Number(text);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${name} must be a decimal integer between 1 and 65535.`);
  }
  return port;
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

function createConfig(overrides = {}) {
  const env = { ...process.env, ...overrides };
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
    publicConfig: {
      appName: 'TRYN',
      frontendName: 'TRAVIS SCOTT',
      phase: 2,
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
      twitterApiSecret: env.TWITTER_API_SECRET || ''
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
  numericSetting,
  validateSystemMode,
  createConfig
};
