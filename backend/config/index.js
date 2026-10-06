const path = require('node:path');
const dotenv = require('dotenv');

dotenv.config();

const VALID_SYSTEM_MODES = new Set(['OFF', 'PAPER', 'LIVE']);

function validateSystemMode(mode) {
  const normalized = String(mode || 'PAPER').trim().toUpperCase();

  if (!VALID_SYSTEM_MODES.has(normalized)) {
    throw new Error(`Unsupported TRYN_SYSTEM_MODE: ${mode}. Expected OFF, PAPER, or LIVE.`);
  }

  if (normalized === 'LIVE') {
    throw new Error('LIVE trading is disabled in this Phase 1 foundation. Use OFF or PAPER only.');
  }

  return normalized;
}

function createConfig(overrides = {}) {
  const env = { ...process.env, ...overrides };
  const systemMode = validateSystemMode(env.TRYN_SYSTEM_MODE || 'PAPER');
  const databaseUrl = env.DATABASE_URL || path.join(process.cwd(), 'data', 'tryn.db');

  return {
    nodeEnv: env.NODE_ENV || 'development',
    apiPort: Number(env.TRYN_API_PORT || 4100),
    logLevel: env.TRYN_LOG_LEVEL || 'info',
    systemMode,
    databaseUrl,
    publicConfig: {
      appName: 'TRYN',
      frontendName: 'TRAVIS SCOTT',
      phase: 1,
      autonomousMode: false,
      liveTradingEnabled: false
    },
    secrets: {
      heliusApiKey: env.HELIUS_API_KEY || '',
      dexscreenerApiUrl: env.DEXSCREENER_API_URL || '',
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
  validateSystemMode,
  createConfig
};
