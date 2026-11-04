const { DEFAULT_FILTERS, evaluateFilters } = require('./filters');
const { DEFAULT_RANKING_WEIGHTS, rankCandidates } = require('./ranking');
const { detectAnomalies, detectProviderConflict } = require('./anomalies');
const { address } = require('./normalize');

function warning(code, extra = {}) {
  return { code, ...extra };
}

function createMarketScanner({
  dexScreener,
  helius = null,
  snapshotStore = null,
  lifecycle = null,
  filters = DEFAULT_FILTERS,
  rankingWeights = DEFAULT_RANKING_WEIGHTS,
  maxEnrichmentTokens = 10,
  maxFreshnessMs = filters.maxFreshnessMs ?? DEFAULT_FILTERS.maxFreshnessMs,
  now = Date.now
}) {
  if (!dexScreener || typeof dexScreener.discover !== 'function') {
    throw new Error('A DexScreener-compatible discovery provider is required.');
  }

  const activeFilters = { ...DEFAULT_FILTERS, ...filters };
  let activeScan = null;
  let latestScan = null;
  let latestScanVersion = 0;

  async function runScan() {
    const scannedAt = new Date(now()).toISOString();
    const warnings = [];
    let discovery;

    try {
      discovery = await dexScreener.discover();
    } catch {
      return {
        status: 'unavailable',
        scannedAt,
        discoveredCount: 0,
        deduplicatedPairCount: 0,
        candidates: [],
        rejected: [],
        warnings: [warning('discovery_unavailable', { source: 'dexscreener' })],
        snapshotsPersisted: 0
      };
    }

    if (!discovery || !Array.isArray(discovery.candidates)) {
      discovery = { candidates: [], warnings: [...(discovery?.warnings || []), warning('malformed_discovery_result')] };
    }
    warnings.push(...(discovery.warnings || []));

    const byPair = new Map();
    let duplicatePairs = 0;
    const duplicatePairAddresses = new Set();
    for (const candidate of discovery.candidates) {
      if (!address(candidate?.token?.address) || !address(candidate?.pair?.address)) {
        warnings.push(warning('invalid_candidate_rejected'));
        continue;
      }
      const pairAddress = candidate.pair.address;
      if (byPair.has(pairAddress)) {
        duplicatePairs += 1;
        duplicatePairAddresses.add(pairAddress);
        continue;
      }
      byPair.set(pairAddress, structuredClone(candidate));
    }
    if (duplicatePairs) warnings.push(warning('duplicate_pairs_removed', { count: duplicatePairs }));

    const bestByToken = new Map();
    let duplicateTokens = 0;
    const duplicateTokenAddresses = new Set();
    for (const candidate of byPair.values()) {
      const tokenAddress = candidate.token.address;
      const current = bestByToken.get(tokenAddress);
      if (!current) {
        bestByToken.set(tokenAddress, candidate);
        continue;
      }
      duplicateTokens += 1;
      duplicateTokenAddresses.add(tokenAddress);
      const candidateLiquidity = candidate.market?.liquidityUsd ?? -1;
      const currentLiquidity = current.market?.liquidityUsd ?? -1;
      if (candidateLiquidity > currentLiquidity
        || (candidateLiquidity === currentLiquidity && candidate.pair.address < current.pair.address)) {
        bestByToken.set(tokenAddress, candidate);
      }
    }
    if (duplicateTokens) warnings.push(warning('duplicate_tokens_removed', { count: duplicateTokens }));

    const normalizedCandidates = [...bestByToken.values()];
    for (const candidate of normalizedCandidates) {
      candidate.filter = evaluateFilters(candidate, activeFilters);
      if (duplicatePairAddresses.has(candidate.pair.address)
        || duplicateTokenAddresses.has(candidate.token.address)) {
        candidate.anomalies = [{
          code: 'duplicate_market_record',
          severity: 'info',
          metric: 'token_or_pair_identity',
          value: candidate.pair.address,
          baseline: null,
          detectedAt: new Date(now()).toISOString()
        }];
      }
      let previous = null;
      try {
        previous = snapshotStore?.getPreviousForPair(candidate.pair.address) || null;
      } catch {
        warnings.push(warning('snapshot_history_unavailable', { pairAddress: candidate.pair.address }));
      }
      candidate.anomalies = [
        ...(candidate.anomalies || []),
        ...detectAnomalies(candidate, previous, {
          now: now(),
          maxFreshnessMs
        })
      ];
    }

    const eligible = normalizedCandidates
      .filter((candidate) => candidate.filter.passed)
      .sort((left, right) => (right.market.liquidityUsd || 0) - (left.market.liquidityUsd || 0)
        || String(left.token.address).localeCompare(String(right.token.address)));
    const enrichmentLimit = Math.max(0, Math.min(100, Math.floor(maxEnrichmentTokens)));

    if (helius?.enabled && typeof helius.enrichToken === 'function') {
      for (const candidate of eligible.slice(0, enrichmentLimit)) {
        try {
          candidate.enrichment = await helius.enrichToken(candidate.token.address);
          const independentPrice = candidate.enrichment?.token?.priceUsd;
          if (Number.isFinite(independentPrice) && independentPrice > 0) {
            candidate.anomalies.push(...detectProviderConflict(candidate, {
              token: candidate.token,
              market: { priceUsd: independentPrice, liquidityUsd: null }
            }, { now: now() }));
          }
        } catch {
          warnings.push(warning('onchain_enrichment_failed', { tokenAddress: candidate.token.address }));
        }
      }
    }

    const rankedCandidates = rankCandidates(eligible, rankingWeights);
    const rejected = normalizedCandidates.filter((candidate) => !candidate.filter.passed);
    let snapshotsPersisted = 0;

    if (snapshotStore) {
      try {
        const saved = snapshotStore.saveMany(normalizedCandidates);
        snapshotsPersisted = saved.inserted;
      } catch {
        warnings.push(warning('snapshot_persistence_failed'));
      }
    } else {
      warnings.push(warning('snapshot_store_unavailable'));
    }

    return {
      status: warnings.length ? 'degraded' : 'ok',
      scannedAt,
      discoveredCount: discovery.candidates.length,
      deduplicatedPairCount: duplicatePairs + duplicateTokens,
      candidates: rankedCandidates,
      rejected,
      warnings,
      snapshotsPersisted
    };
  }

  /**
   * Runs, or joins, the single in-flight discovery scan.
   *
   * A caller that joins an in-flight scan does not create a second lifecycle row: exactly one
   * provider run and one durable record exist for the shared result. Lifecycle writes are
   * fail-closed: if the run cannot be recorded or finalized, the scan rejects instead of being
   * reported as a success without an audit record.
   */
  function scan({ source = 'api', actor = 'operator' } = {}) {
    if (activeScan) return activeScan;
    let runId = null;
    if (lifecycle) {
      runId = lifecycle.begin({ source, requestedBy: actor, at: now() });
      lifecycle.markStarted(runId, now());
    }
    let current;
    current = runScan().then((result) => {
      if (runId !== null) {
        const status = result.status === 'unavailable' ? 'failed' : 'completed';
        lifecycle.finish(runId, {
          status,
          at: now(),
          discoveredCount: result.discoveredCount ?? null,
          candidateCount: Array.isArray(result.candidates) ? result.candidates.length : 0,
          rejectedCount: Array.isArray(result.rejected) ? result.rejected.length : 0,
          warnings: result.warnings,
          errorCode: status === 'failed' ? (result.warnings?.[0]?.code ?? 'scan_unavailable') : null
        });
        result.scanRunId = runId;
      }
      latestScan = structuredClone(result);
      latestScanVersion += 1;
      return result;
    }).catch((error) => {
      if (runId !== null) {
        try {
          lifecycle.finish(runId, { status: 'failed', at: now(), errorCode: 'scan_error' });
        } catch {
          // The original scan failure is more useful than a secondary lifecycle failure.
        }
      }
      throw error;
    }).finally(() => {
      if (activeScan === current) activeScan = null;
    });
    activeScan = current;
    return current;
  }

  return {
    scan,
    getLatestScan: () => latestScan ? structuredClone(latestScan) : null,
    getLatestScanVersion: () => latestScanVersion
  };
}

module.exports = { createMarketScanner };
