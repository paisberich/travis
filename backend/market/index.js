const { TtlCache } = require('./cache');
const { HttpJsonClient, ProviderError, RateLimiter } = require('./provider-client');
const { DexScreenerProvider } = require('./dexscreener');
const { HeliusProvider, buildEndpoint } = require('./helius');
const { createSnapshotStore } = require('./snapshot-store');
const { createMarketScanner } = require('./scanner');
const { createScanLifecycleStore } = require('./scan-lifecycle');
const { DEFAULT_FILTERS, evaluateFilters } = require('./filters');
const { DEFAULT_RANKING_WEIGHTS, rankCandidates, scoreCandidate } = require('./ranking');
const { detectAnomalies, detectProviderConflict } = require('./anomalies');
const { normalizeDexPair, safePairUrl } = require('./normalize');

function createMarketIntelligence({ config, db, fetchImpl, now = Date.now } = {}) {
  if (!config?.market || !config?.secrets) {
    throw new Error('Validated application configuration is required for market intelligence.');
  }
  const marketConfig = config.market;
  const dexClient = new HttpJsonClient({
    provider: 'dexscreener',
    fetchImpl,
    now,
    timeoutMs: marketConfig.providerTimeoutMs,
    retries: marketConfig.providerRetries,
    retryBaseMs: marketConfig.retryBaseMs,
    maxBackoffMs: marketConfig.maxBackoffMs,
    cache: new TtlCache({ now }),
    cacheTtlMs: marketConfig.cacheTtlMs,
    staleCacheTtlMs: marketConfig.staleCacheTtlMs,
    minIntervalMs: marketConfig.dexRateLimitMs
  });
  const heliusClient = new HttpJsonClient({
    provider: 'helius',
    fetchImpl,
    now,
    timeoutMs: marketConfig.providerTimeoutMs,
    retries: marketConfig.providerRetries,
    retryBaseMs: marketConfig.retryBaseMs,
    maxBackoffMs: marketConfig.maxBackoffMs,
    cache: new TtlCache({ now }),
    cacheTtlMs: marketConfig.cacheTtlMs,
    staleCacheTtlMs: marketConfig.staleCacheTtlMs,
    minIntervalMs: marketConfig.heliusRateLimitMs
  });
  const dexScreener = new DexScreenerProvider({
    baseUrl: config.secrets.dexscreenerApiUrl,
    httpClient: dexClient,
    maxDiscoveryTokens: marketConfig.maxDiscoveryTokens,
    batchSize: marketConfig.tokenBatchSize,
    maxPairsPerScan: marketConfig.maxPairsPerScan,
    cacheTtlMs: marketConfig.cacheTtlMs,
    staleCacheTtlMs: marketConfig.staleCacheTtlMs,
    staleAfterMs: marketConfig.maxFreshnessMs,
    now
  });
  const helius = new HeliusProvider({
    apiKey: config.secrets.heliusApiKey,
    heliusRpcUrl: config.secrets.heliusRpcUrl,
    solanaRpcUrl: config.secrets.solanaRpcUrl,
    httpClient: heliusClient,
    cacheTtlMs: marketConfig.cacheTtlMs,
    staleCacheTtlMs: marketConfig.staleCacheTtlMs,
    now
  });
  const snapshots = db
    ? createSnapshotStore(db, { retentionDays: marketConfig.snapshotRetentionDays, now })
    : null;
  const scanLifecycle = db ? createScanLifecycleStore({ db, now }) : null;
  const scanner = createMarketScanner({
    dexScreener,
    helius,
    snapshotStore: snapshots,
    lifecycle: scanLifecycle,
    filters: marketConfig.filters,
    rankingWeights: marketConfig.rankingWeights,
    maxEnrichmentTokens: marketConfig.maxEnrichmentTokens,
    maxFreshnessMs: marketConfig.maxFreshnessMs,
    now
  });

  function providerSnapshot(client, enabled) {
    const health = typeof client.getHealth === 'function' ? client.getHealth() : { status: 'unverified' };
    return {
      configured: Boolean(enabled),
      connectivity: enabled ? health.status : 'disabled',
      lastAttemptAt: health.lastAttemptAt ?? null,
      lastSuccessAt: health.lastSuccessAt ?? null,
      lastFailureAt: health.lastFailureAt ?? null,
      lastErrorCode: health.lastErrorCode ?? null,
      consecutiveFailures: health.consecutiveFailures ?? 0
    };
  }

  /** Live connectivity derived from completed provider requests, never from configuration alone. */
  function getProviderHealth() {
    const providers = {
      dexscreener: providerSnapshot(dexClient, true),
      helius: providerSnapshot(heliusClient, helius.enabled)
    };
    const entries = Object.values(providers).filter((entry) => entry.configured);
    const unreachable = entries.some((entry) => entry.connectivity === 'unreachable');
    const reachable = entries.some((entry) => entry.connectivity === 'reachable');
    return {
      status: unreachable ? 'degraded' : reachable ? 'reachable' : entries.length ? 'configured' : 'not-configured',
      connectivity: unreachable ? 'unreachable' : reachable ? 'reachable' : 'unverified',
      providers
    };
  }

  return {
    scan: scanner.scan,
    getLatestScan: scanner.getLatestScan,
    getLatestScanVersion: scanner.getLatestScanVersion,
    scanner,
    snapshots,
    scanLifecycle,
    getRecentScans: (limit) => (scanLifecycle ? scanLifecycle.getRecent(limit) : []),
    getLatestCompletedScan: () => (scanLifecycle ? scanLifecycle.getLatestCompleted() : null),
    getProviderHealth,
    providers: {
      dexScreener,
      helius: { enabled: helius.enabled }
    }
  };
}

module.exports = {
  createMarketIntelligence,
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
  DEFAULT_RANKING_WEIGHTS,
  evaluateFilters,
  normalizeDexPair,
  safePairUrl,
  rankCandidates,
  scoreCandidate,
  detectAnomalies,
  detectProviderConflict
};
