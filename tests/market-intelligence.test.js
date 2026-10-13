const test = require('node:test');
const assert = require('node:assert/strict');

const { initializeDatabase } = require('../backend/db');
const { createConfig } = require('../backend/config');
const { createApp } = require('../backend/app');
const { operatorConfig, withOperator } = require('./helpers/operator');
const {
  TtlCache,
  HttpJsonClient,
  ProviderError,
  RateLimiter,
  DexScreenerProvider,
  HeliusProvider,
  buildEndpoint,
  createSnapshotStore,
  createMarketScanner,
  DEFAULT_FILTERS,
  evaluateFilters,
  normalizeDexPair,
  rankCandidates,
  scoreCandidate,
  detectAnomalies,
  detectProviderConflict
} = require('../backend/market');

const NOW = Date.parse('2026-10-06T12:00:00.000Z');
const TOKEN_A = '11111111111111111111111111111111';
const TOKEN_B = '33333333333333333333333333333333';
const PAIR_A = '22222222222222222222222222222222';
const PAIR_B = '44444444444444444444444444444444';
const QUOTE_TOKEN = 'So11111111111111111111111111111111111111112';

function makeDexPair({
  tokenAddress = TOKEN_A,
  pairAddress = PAIR_A,
  liquidityUsd = 100_000,
  volume1hUsd = 50_000,
  transactions5m = 30,
  ageMinutes = 60,
  priceUsd = '0.01',
  priceChange1h = 5,
  extra = {}
} = {}) {
  return {
    chainId: 'solana',
    dexId: 'raydium',
    pairAddress,
    baseToken: { address: tokenAddress, symbol: 'TRY', name: 'Tryn Token' },
    quoteToken: { address: QUOTE_TOKEN, symbol: 'SOL', name: 'Solana' },
    priceUsd,
    priceNative: '0.0001',
    priceChange: { m5: 1, h1: priceChange1h, h6: 4, h24: 8 },
    liquidity: { usd: liquidityUsd, base: '1000000', quote: '50' },
    fdv: '1000000',
    marketCap: '800000',
    volume: { m5: 2_000, h1: volume1hUsd, h6: 100_000, h24: 500_000 },
    txns: {
      m5: { buys: Math.ceil(transactions5m / 2), sells: Math.floor(transactions5m / 2) },
      h1: { buys: 40, sells: 35 },
      h6: { buys: 180, sells: 150 },
      h24: { buys: 900, sells: 800 }
    },
    pairCreatedAt: NOW - ageMinutes * 60_000,
    url: `https://dexscreener.com/solana/${pairAddress}`,
    ...extra
  };
}

function normalizeFixture(options = {}, overrides = {}) {
  return normalizeDexPair(makeDexPair(options), {
    fetchedAt: NOW,
    observedAt: NOW,
    staleAfterMs: 120_000,
    ...overrides
  }).candidate;
}

function jsonResponse(data, { status = 200, retryAfter = null } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => name.toLowerCase() === 'retry-after' ? retryAfter : null },
    json: async () => data
  };
}

test('normalization produces a provider-independent Solana market model', () => {
  const { candidate, issues } = normalizeDexPair(makeDexPair(), {
    fetchedAt: NOW,
    observedAt: NOW,
    staleAfterMs: 120_000
  });

  assert.deepEqual(issues, []);
  assert.equal(candidate.token.address, TOKEN_A);
  assert.equal(candidate.pair.chain, 'solana');
  assert.equal(candidate.pair.dex, 'raydium');
  assert.equal(candidate.market.priceUsd, 0.01);
  assert.equal(candidate.market.liquidityUsd, 100_000);
  assert.equal(candidate.market.transactions.m5.total, 30);
  assert.equal(candidate.dataQuality.status, 'good');
  assert.equal(candidate.dataQuality.completeness, 100);
  assert.equal(Object.hasOwn(candidate, 'raw'), false);
  assert.equal(candidate.provider.source, 'dexscreener');

  const unsafeUrl = normalizeFixture({
    extra: { url: 'https://dexscreener.com/solana/pair?key=hidden' }
  });
  assert.equal(unsafeUrl.pair.url, null);
});

test('normalization rejects malformed identifiers and marks invalid or missing metrics', () => {
  const badAddress = normalizeDexPair(makeDexPair({ tokenAddress: 'not-a-solana-address' }), {
    fetchedAt: NOW,
    observedAt: NOW
  });
  assert.equal(badAddress.candidate, null);
  assert.deepEqual(badAddress.issues, ['invalid_token_address']);

  const invalidMetric = normalizeFixture({
    extra: {},
    liquidityUsd: -10,
    priceUsd: '0',
    transactions5m: -4,
    extra: { volume: { m5: 100, h1: -1, h6: 200, h24: 500 } }
  });
  assert.equal(invalidMetric.market.priceUsd, null);
  assert.equal(invalidMetric.market.liquidityUsd, null);
  assert.equal(invalidMetric.market.volume.h1, null);
  assert.ok(invalidMetric.dataQuality.issues.includes('invalid_price_usd'));
  assert.ok(invalidMetric.dataQuality.issues.includes('invalid_liquidity_usd'));
  assert.equal(invalidMetric.dataQuality.status, 'invalid');
  assert.equal(evaluateFilters(invalidMetric).status, 'failed');

  const malformedNumber = normalizeFixture({ extra: { priceUsd: 'not-a-number' } });
  assert.equal(malformedNumber.market.priceUsd, null);
  assert.ok(malformedNumber.dataQuality.issues.includes('invalid_price_usd'));

  const missing = makeDexPair({
    extra: { liquidity: undefined, volume: undefined, txns: undefined, pairCreatedAt: undefined }
  });
  const partial = normalizeDexPair(missing, { fetchedAt: NOW, observedAt: NOW }).candidate;
  assert.equal(partial.dataQuality.status, 'partial');
  assert.equal(partial.market.volume.h1, null);
});

test('normalization and filters explicitly flag stale and missing market data', () => {
  const stale = normalizeFixture({}, { fetchedAt: NOW - 180_000 });
  assert.equal(stale.dataQuality.status, 'stale');
  assert.equal(evaluateFilters(stale).status, 'stale');

  const missing = normalizeFixture({ extra: { volume: { m5: 1, h1: null, h6: 2, h24: 3 } } });
  assert.equal(evaluateFilters(missing).status, 'missing');
  assert.ok(evaluateFilters(missing).reasons.some((reason) => reason.field === 'volume1hUsd'));

  const failed = normalizeFixture({ liquidityUsd: 1_000 });
  assert.equal(evaluateFilters(failed).status, 'failed');
  assert.ok(evaluateFilters(failed).reasons.some((reason) => reason.field === 'liquidityUsd'));
  assert.equal(evaluateFilters(normalizeFixture()).status, 'passed');
  assert.deepEqual(DEFAULT_FILTERS, {
    minLiquidityUsd: 50_000,
    minVolume1hUsd: 25_000,
    minTransactions5m: 20,
    maxAgeMinutes: 1_440,
    maxFreshnessMs: 120_000
  });
});

test('ranking is deterministic, explainable, and uses observable inputs only', () => {
  const candidate = normalizeFixture();
  const score = scoreCandidate(candidate);
  assert.ok(score.score >= 0 && score.score <= 100);
  assert.equal(score.label, 'market_intelligence_score');
  assert.ok(score.factors.liquidity);
  assert.ok(score.factors.volume);

  const ties = rankCandidates([
    { ...candidate, token: { ...candidate.token, address: TOKEN_B } },
    candidate
  ]);
  assert.equal(ties.length, 2);
  assert.ok(ties[0].ranking.score >= ties[1].ranking.score);
  assert.equal(ties[0].token.address, TOKEN_A);

  const missingMarket = scoreCandidate({ market: {}, timestamps: {}, dataQuality: {} });
  assert.equal(missingMarket.score, 0);
  assert.equal(missingMarket.unavailableFactors.length, 8);
});

test('deterministic anomaly detection flags stale data, collapses, spikes and provider conflicts', () => {
  const candidate = normalizeFixture();
  const previous = structuredClone(candidate);
  previous.market.liquidityUsd = 200_000;
  previous.market.volume.h1 = 2_000;
  previous.market.transactions.m5.total = 5;
  candidate.market.liquidityUsd = 50_000;
  candidate.market.volume.h1 = 30_000;
  candidate.market.transactions.m5.total = 100;

  const anomalies = detectAnomalies(candidate, previous, { now: NOW });
  assert.ok(anomalies.some((item) => item.code === 'sudden_liquidity_collapse'));
  assert.ok(anomalies.some((item) => item.code === 'extreme_volume_spike'));
  assert.ok(anomalies.some((item) => item.code === 'abnormal_transaction_spike'));
  assert.deepEqual(detectProviderConflict(candidate, {
    ...candidate,
    market: { ...candidate.market, priceUsd: candidate.market.priceUsd * 2 }
  }, { now: NOW }).map((item) => item.code), ['provider_data_conflict']);
});

test('TTL cache deduplicates concurrent requests and serves bounded stale data after failure', async () => {
  let currentTime = NOW;
  let requestCount = 0;
  let finishFetch;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const gate = new Promise((resolve) => { finishFetch = resolve; });
  const client = new HttpJsonClient({
    provider: 'mock',
    timeoutMs: 1_000,
    retries: 0,
    now: () => currentTime,
    cache: new TtlCache({ now: () => currentTime }),
    cacheTtlMs: 100,
    staleCacheTtlMs: 100,
    fetchImpl: async () => {
      requestCount += 1;
      markStarted();
      await gate;
      return jsonResponse({ value: 7 });
    }
  });

  const first = client.requestJson({ url: 'https://provider.test/data', cacheKey: 'same' });
  await started;
  const second = client.requestJson({ url: 'https://provider.test/data', cacheKey: 'same' });
  finishFetch();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(requestCount, 1);
  assert.deepEqual(firstResult.data, { value: 7 });
  assert.deepEqual(secondResult.data, { value: 7 });

  currentTime += 101;
  client.fetchImpl = async () => { throw new Error('private endpoint details must not leak'); };
  const stale = await client.requestJson({ url: 'https://provider.test/data', cacheKey: 'same' });
  assert.equal(stale.cacheState, 'stale');
  assert.deepEqual(stale.data, { value: 7 });
  assert.equal(stale.warning.code, 'stale_cache_used');
});

test('provider client retries rate limits with a bounded delay and rejects malformed JSON', async () => {
  const delays = [];
  let attempts = 0;
  const client = new HttpJsonClient({
    provider: 'dexscreener',
    timeoutMs: 1_000,
    retries: 1,
    retryBaseMs: 25,
    maxBackoffMs: 100,
    sleep: async (delay) => { delays.push(delay); },
    fetchImpl: async () => {
      attempts += 1;
      return attempts === 1
        ? jsonResponse({}, { status: 429, retryAfter: '0.05' })
        : jsonResponse({ pairs: [] });
    }
  });

  const response = await client.requestJson({ url: 'https://provider.test/data', cache: false });
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [50]);
  assert.deepEqual(response.data, { pairs: [] });

  const malformed = new HttpJsonClient({
    provider: 'mock',
    retries: 2,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error('invalid'); } })
  });
  await assert.rejects(
    malformed.requestJson({ url: 'https://provider.test/data', cache: false }),
    (error) => error instanceof ProviderError && error.code === 'malformed_json'
  );
});

test('provider timeout covers stalled response bodies and is retried only within the configured bound', async () => {
  let attempts = 0;
  const client = new HttpJsonClient({
    provider: 'mock',
    timeoutMs: 5,
    retries: 1,
    retryBaseMs: 0,
    sleep: async () => {},
    fetchImpl: async () => {
      attempts += 1;
      return { ok: true, status: 200, json: () => new Promise(() => {}) };
    }
  });
  await assert.rejects(
    client.requestJson({ url: 'https://provider.test/slow', cache: false }),
    (error) => error instanceof ProviderError && error.code === 'timeout'
  );
  assert.equal(attempts, 2);
});

test('rate limiter enforces a minimum interval between provider requests', async () => {
  let currentTime = 0;
  const waits = [];
  const limiter = new RateLimiter({
    minIntervalMs: 10,
    now: () => currentTime,
    sleep: async (ms) => {
      waits.push(ms);
      currentTime += ms;
    }
  });
  await limiter.acquire();
  await limiter.acquire();
  await limiter.acquire();
  assert.deepEqual(waits, [10, 10]);
});

test('DexScreener discovers, batches, normalizes, and deduplicates Solana pairs', async () => {
  const requested = [];
  const fakeHttp = {
    requestJson: async ({ url }) => {
      requested.push(url);
      if (url.includes('token-profiles')) {
        return {
          data: [
            { chainId: 'solana', tokenAddress: TOKEN_A },
            { chainId: 'ethereum', tokenAddress: TOKEN_B },
            { chainId: 'solana', tokenAddress: TOKEN_A }
          ],
          fetchedAt: NOW,
          cacheState: 'fresh'
        };
      }
      if (url.includes('token-boosts')) {
        return { data: [{ chainId: 'solana', tokenAddress: TOKEN_A }], fetchedAt: NOW, cacheState: 'fresh' };
      }
      return {
        data: [makeDexPair(), makeDexPair()],
        fetchedAt: NOW,
        cacheState: 'fresh'
      };
    }
  };
  const provider = new DexScreenerProvider({ httpClient: fakeHttp, now: () => NOW });
  const result = await provider.discover();

  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].token.address, TOKEN_A);
  assert.equal(result.candidates[0].provider.source, 'dexscreener');
  assert.equal(requested.filter((url) => url.includes('/tokens/v1/')).length, 1);
});

test('DexScreener enforces the configured pair limit', async () => {
  const fakeHttp = {
    requestJson: async ({ url }) => {
      if (url.includes('token-profiles')) {
        return {
          data: [
            { chainId: 'solana', tokenAddress: TOKEN_A },
            { chainId: 'solana', tokenAddress: TOKEN_B }
          ],
          fetchedAt: NOW,
          cacheState: 'fresh'
        };
      }
      if (url.includes('token-boosts')) {
        return { data: [], fetchedAt: NOW, cacheState: 'fresh' };
      }
      return {
        data: [
          makeDexPair({ tokenAddress: TOKEN_A, pairAddress: PAIR_A }),
          makeDexPair({ tokenAddress: TOKEN_B, pairAddress: PAIR_B })
        ],
        fetchedAt: NOW,
        cacheState: 'fresh'
      };
    }
  };
  const provider = new DexScreenerProvider({
    httpClient: fakeHttp,
    maxPairsPerScan: 1,
    now: () => NOW
  });
  const result = await provider.discover();
  assert.equal(result.candidates.length, 1);
  assert.ok(result.warnings.some((item) => item.code === 'pair_limit_reached'));
});

test('Helius enrichment uses bounded RPC fields and never returns raw provider payloads', async () => {
  const calls = [];
  const provider = new HeliusProvider({
    apiKey: 'test-secret',
    httpClient: {
      requestJson: async (request) => {
        calls.push(request);
        return {
          fetchedAt: NOW,
          cacheState: 'fresh',
          data: {
            result: {
              content: { metadata: { name: 'Tryn Token' } },
              token_info: {
                symbol: 'TRY',
                decimals: 6,
                supply: '1000000',
                price_info: { price_per_token: '0.012' }
              }
            }
          }
        };
      }
    },
    now: () => NOW
  });
  const result = await provider.enrichToken(TOKEN_A);

  assert.equal(calls[0].body.method, 'getAsset');
  assert.equal(result.token.symbol, 'TRY');
  assert.equal(result.token.supply, 1_000_000);
  assert.equal(result.token.priceUsd, 0.012);
  assert.equal(Object.hasOwn(result, 'raw'), false);
  assert.equal(JSON.stringify(result).includes('test-secret'), false);
  assert.equal(buildEndpoint({ apiKey: '', heliusRpcUrl: '', solanaRpcUrl: 'https://rpc.example' }), 'https://rpc.example');
});

test('snapshot store persists normalized snapshots idempotently and prunes by retention', async () => {
  const db = await initializeDatabase(':memory:');
  const store = createSnapshotStore(db, { retentionDays: 30, now: () => NOW });
  const candidate = normalizeFixture();

  assert.deepEqual(store.saveMany([candidate]), { inserted: 1, pruned: 0 });
  const repeated = structuredClone(candidate);
  repeated.timestamps.observedAt = new Date(NOW + 1).toISOString();
  assert.deepEqual(store.saveMany([repeated]), { inserted: 0, pruned: 0 });
  assert.equal(store.getRecentForToken(TOKEN_A).length, 1);
  assert.equal(store.getPreviousForPair(PAIR_A).token.address, TOKEN_A);

  const old = structuredClone(candidate);
  old.timestamps.observedAt = new Date(NOW - 31 * 24 * 60 * 60 * 1000).toISOString();
  old.timestamps.providerFetchedAt = new Date(NOW - 31 * 24 * 60 * 60 * 1000).toISOString();
  assert.deepEqual(store.saveMany([old]), { inserted: 1, pruned: 1 });
  assert.equal(store.getRecentForToken(TOKEN_A).length, 1);
  db.close();
});

test('scanner filters, enriches only selected candidates, deduplicates and snapshots once per source update', async () => {
  const highLiquidity = normalizeFixture({ pairAddress: PAIR_A, liquidityUsd: 100_000 });
  const bestPool = normalizeFixture({ pairAddress: PAIR_B, liquidityUsd: 200_000 });
  const saved = [];
  let enrichmentCalls = 0;
  const scanner = createMarketScanner({
    dexScreener: {
      discover: async () => ({ candidates: [highLiquidity, highLiquidity, bestPool], warnings: [] })
    },
    helius: {
      enabled: true,
      enrichToken: async (tokenAddress) => {
        enrichmentCalls += 1;
        return { provider: 'helius', token: { address: tokenAddress, symbol: 'TRY', priceUsd: 0.05 } };
      }
    },
    snapshotStore: {
      getPreviousForPair: () => null,
      saveMany: (candidates) => {
        saved.push(...candidates);
        return { inserted: candidates.length, pruned: 0 };
      }
    },
    maxEnrichmentTokens: 1,
    now: () => NOW
  });

  const result = await scanner.scan();
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].pair.address, PAIR_B);
  assert.equal(enrichmentCalls, 1);
  assert.equal(result.snapshotsPersisted, 1);
  assert.equal(saved.length, 1);
  assert.ok(result.warnings.some((item) => item.code === 'duplicate_pairs_removed'));
  assert.ok(result.warnings.some((item) => item.code === 'duplicate_tokens_removed'));
  assert.ok(result.candidates[0].anomalies.some((item) => item.code === 'provider_data_conflict'));
  assert.equal(scanner.getLatestScan().candidates[0].pair.address, PAIR_B);
});

test('scanner coalesces overlapping scans and degrades cleanly on provider failures', async () => {
  let providerCalls = 0;
  let finishDiscovery;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const gate = new Promise((resolve) => { finishDiscovery = resolve; });
  const scanner = createMarketScanner({
    dexScreener: {
      discover: async () => {
        providerCalls += 1;
        markStarted();
        await gate;
        return { candidates: [normalizeFixture()], warnings: [] };
      }
    },
    snapshotStore: { getPreviousForPair: () => null, saveMany: () => ({ inserted: 1 }) },
    now: () => NOW
  });
  const first = scanner.scan();
  await started;
  const second = scanner.scan();
  finishDiscovery();
  await Promise.all([first, second]);
  assert.equal(providerCalls, 1);

  const unavailable = createMarketScanner({
    dexScreener: { discover: async () => { throw new Error('provider credentials must not leak'); } },
    now: () => NOW
  });
  const result = await unavailable.scan();
  assert.equal(result.status, 'unavailable');
  assert.equal(result.warnings[0].code, 'discovery_unavailable');
  assert.equal(JSON.stringify(result).includes('credentials'), false);
});

test('configuration exposes filters and ranking controls without exposing provider secrets', () => {
  const config = createConfig({
    TRYN_SYSTEM_MODE: 'PAPER',
    TRYN_MARKET_MIN_LIQUIDITY_USD: '70000',
    TRYN_MARKET_MAX_AGE_MINUTES: '900',
    TRYN_RANK_WEIGHT_VOLUME: '0.25',
    HELIUS_API_KEY: 'secret-value',
    HELIUS_RPC_URL: 'https://rpc.example/?api-key=secret-value',
    DEXSCREENER_API_URL: 'https://api.dexscreener.com'
  });
  assert.equal(config.market.filters.minLiquidityUsd, 70_000);
  assert.equal(config.market.filters.maxAgeMinutes, 900);
  assert.equal(config.market.rankingWeights.volume, 0.25);
  assert.equal(config.secrets.heliusApiKey, 'secret-value');
  assert.equal(JSON.stringify(config.publicConfig).includes('secret-value'), false);
  assert.throws(() => createConfig({ TRYN_MARKET_MIN_TRANSACTIONS_5M: '-1' }), /TRYN_MARKET_MIN_TRANSACTIONS_5M/);
  assert.throws(() => createConfig({
    TRYN_RANK_WEIGHT_LIQUIDITY: '0',
    TRYN_RANK_WEIGHT_VOLUME: '0',
    TRYN_RANK_WEIGHT_ACTIVITY: '0',
    TRYN_RANK_WEIGHT_MOMENTUM: '0',
    TRYN_RANK_WEIGHT_BUY_SELL: '0',
    TRYN_RANK_WEIGHT_AGE: '0',
    TRYN_RANK_WEIGHT_VALUATION: '0',
    TRYN_RANK_WEIGHT_QUALITY: '0'
  }), /At least one/);
});

test('market API exposes scan results and snapshots without enabling LIVE mode', async () => {
  const candidate = normalizeFixture();
  const scanResult = {
    status: 'ok',
    scannedAt: new Date(NOW).toISOString(),
    candidates: [candidate],
    rejected: [],
    warnings: [],
    snapshotsPersisted: 1
  };
  const config = {
    ...createConfig(operatorConfig({ TRYN_SYSTEM_MODE: 'PAPER' })),
    marketIntelligence: {
      scan: async () => scanResult,
      getLatestScan: () => scanResult,
      providers: { helius: { enabled: false } },
      snapshots: { getRecentForToken: () => [{ candidate }] }
    }
  };
  const app = createApp({ ...config, allowUnverifiedOperationalState: true });

  const scan = await withOperator(require('supertest')(app).post('/api/scan'));
  assert.equal(scan.status, 200);
  assert.equal(scan.body.candidates[0].token.address, TOKEN_A);
  const candidates = await require('supertest')(app).get('/api/market/candidates');
  assert.equal(candidates.status, 200);
  const snapshots = await require('supertest')(app).get(`/api/market/snapshots/${TOKEN_A}`);
  assert.equal(snapshots.status, 200);
  assert.equal(snapshots.body.snapshots.length, 1);
  assert.equal((await require('supertest')(app).get('/api/market/snapshots/nope')).status, 400);
  const status = await require('supertest')(app).get('/api/market/status');
  assert.equal(status.body.providers.helius, false);
  assert.equal(status.body.liveTradingEnabled, false);
});
