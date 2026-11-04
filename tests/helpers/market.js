/**
 * Shared market-candidate fixture for the Phase 4 tests.
 *
 * It mirrors the normalized candidate shape produced by Phase 2 (`backend/market/normalize.js`) and
 * is tuned so the deterministic heuristic provider returns `BUY`: liquidity and volume above the
 * documented minimums, a positive one-hour change and buy pressure.
 */
const TOKEN_ADDRESS = 'So11111111111111111111111111111111111111112';
const OTHER_TOKEN_ADDRESS = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PAIR_ADDRESS = '11111111111111111111111111111111';

function makeCandidate({
  tokenAddress = TOKEN_ADDRESS,
  symbol = 'INIT',
  priceUsd = 1,
  liquidityUsd = 120_000,
  volume1hUsd = 90_000,
  buys = 60,
  sells = 40,
  priceChange1hPct = 6,
  observedAt = new Date().toISOString()
} = {}) {
  return {
    token: { address: tokenAddress, symbol, name: 'Operational State Token' },
    pair: { address: PAIR_ADDRESS, chain: 'solana', dex: 'raydium', quoteToken: null, url: null },
    market: {
      priceUsd,
      priceNative: 0.01,
      priceChange: { m5: 1, h1: priceChange1hPct, h6: 10, h24: 20 },
      liquidityUsd,
      marketCapUsd: 900_000,
      fdvUsd: 950_000,
      volume: { m5: 5_000, h1: volume1hUsd, h6: 200_000, h24: 500_000 },
      transactions: {
        m5: { buys, sells, total: buys + sells },
        h1: { buys: 300, sells: 200, total: 500 },
        h6: { buys: 900, sells: 800, total: 1_700 },
        h24: { buys: 3_000, sells: 2_900, total: 5_900 }
      }
    },
    pool: { baseAmount: null, quoteAmount: null },
    timestamps: {
      pairCreatedAt: new Date(Date.parse(observedAt) - 600_000).toISOString(),
      providerFetchedAt: observedAt,
      observedAt,
      ageMinutes: 10
    },
    provider: { source: 'dexscreener', cacheState: 'fresh' },
    dataQuality: { status: 'good', completeness: 100, freshnessMs: 0, issues: [] },
    filter: { status: 'passed', passed: true, reasons: [] },
    enrichment: null,
    anomalies: [],
    filter: { status: 'passed', passed: true, reasons: [] },
    ranking: { score: 70, label: 'market_intelligence_score', factors: {}, unavailableFactors: [], anomalyPenalty: 0 }
  };
}

module.exports = {
  TOKEN_ADDRESS,
  OTHER_TOKEN_ADDRESS,
  PAIR_ADDRESS,
  makeCandidate
};
