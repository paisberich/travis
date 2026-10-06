const { HttpJsonClient, ProviderError } = require('./provider-client');
const { address, normalizeDexPair } = require('./normalize');

function appendPath(baseUrl, path) {
  return `${String(baseUrl).replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

class DexScreenerProvider {
  constructor({
    baseUrl = 'https://api.dexscreener.com',
    httpClient,
    maxDiscoveryTokens = 90,
    batchSize = 30,
    maxPairsPerScan = 500,
    cacheTtlMs = 15_000,
    staleCacheTtlMs = 120_000,
    staleAfterMs = 120_000,
    now = Date.now
  } = {}) {
    this.baseUrl = baseUrl;
    this.httpClient = httpClient || new HttpJsonClient({ provider: 'dexscreener' });
    this.maxDiscoveryTokens = Math.max(1, Math.min(500, maxDiscoveryTokens));
    this.batchSize = Math.max(1, Math.min(30, batchSize));
    this.maxPairsPerScan = Math.max(1, Math.min(5_000, maxPairsPerScan));
    this.cacheTtlMs = cacheTtlMs;
    this.staleCacheTtlMs = staleCacheTtlMs;
    this.staleAfterMs = staleAfterMs;
    this.now = now;
  }

  async #request(path, cacheKey) {
    return this.httpClient.requestJson({
      url: appendPath(this.baseUrl, path),
      cacheKey,
      cacheTtlMs: this.cacheTtlMs,
      staleCacheTtlMs: this.staleCacheTtlMs
    });
  }

  async discover() {
    const warnings = [];
    let invalidTokenRefs = 0;
    let truncatedDiscoveryRefs = false;
    const sources = await Promise.allSettled([
      this.#request('/token-profiles/latest/v1', 'latest-token-profiles'),
      this.#request('/token-boosts/latest/v1', 'latest-token-boosts')
    ]);
    const tokenRefs = new Map();

    for (let index = 0; index < sources.length; index += 1) {
      const result = sources[index];
      const label = index === 0 ? 'token_profiles' : 'token_boosts';
      if (result.status === 'rejected') {
        warnings.push({ code: 'discovery_source_failed', source: label });
        continue;
      }
      if (result.value.cacheState === 'stale') {
        warnings.push({ code: 'stale_discovery_source', source: label });
      }
      if (!Array.isArray(result.value.data)) {
        warnings.push({ code: 'malformed_discovery_source', source: label });
        continue;
      }
      const rows = result.value.data.slice(0, this.maxDiscoveryTokens * 5);
      if (result.value.data.length > rows.length) truncatedDiscoveryRefs = true;
      for (const row of rows) {
        if (String(row?.chainId || '').toLowerCase() !== 'solana') continue;
        const tokenAddress = address(row?.tokenAddress);
        if (tokenAddress && !tokenRefs.has(tokenAddress)) tokenRefs.set(tokenAddress, result.value);
        else if (row?.chainId && String(row.chainId).toLowerCase() === 'solana') invalidTokenRefs += 1;
      }
    }
    if (invalidTokenRefs) warnings.push({ code: 'invalid_discovery_tokens_rejected', count: invalidTokenRefs });
    if (truncatedDiscoveryRefs) warnings.push({ code: 'discovery_source_truncated' });

    const addresses = [...tokenRefs.keys()].slice(0, this.maxDiscoveryTokens);
    if (addresses.length === 0) {
      if (sources.every((result) => result.status === 'rejected')) {
        throw new ProviderError('dexscreener', 'discovery_unavailable', 'DexScreener discovery sources are unavailable.');
      }
      return { candidates: [], warnings };
    }

    const pairsByAddress = new Map();
    const bestPairByToken = new Map();
    const seenPairAddresses = new Set();
    let processedPairCount = 0;
    for (let offset = 0; offset < addresses.length; offset += this.batchSize) {
      const batch = addresses.slice(offset, offset + this.batchSize);
      const ref = tokenRefs.get(batch[0]);
      const path = `/tokens/v1/solana/${batch.join(',')}`;
      try {
        const response = await this.#request(path, `tokens:${batch.join(',')}`);
        if (response.cacheState === 'stale') warnings.push({ code: 'stale_market_batch' });
        const rows = Array.isArray(response.data)
          ? response.data
          : Array.isArray(response.data?.pairs)
            ? response.data.pairs
            : null;
        if (!rows) {
          warnings.push({ code: 'malformed_market_batch' });
          continue;
        }

        for (const rawPair of rows) {
          if (processedPairCount >= this.maxPairsPerScan) {
            warnings.push({ code: 'pair_limit_reached', limit: this.maxPairsPerScan });
            return { candidates: [...pairsByAddress.values()], warnings };
          }
          processedPairCount += 1;
          const normalized = normalizeDexPair(rawPair, {
            fetchedAt: response.fetchedAt || ref.fetchedAt,
            cacheState: response.cacheState,
            observedAt: this.now(),
            staleAfterMs: this.staleAfterMs
          });
          if (!normalized.candidate) {
            warnings.push({ code: 'invalid_pair_rejected', issues: normalized.issues });
            continue;
          }
          const pairKey = normalized.candidate.pair.address;
          if (seenPairAddresses.has(pairKey)) continue;
          seenPairAddresses.add(pairKey);
          const tokenKey = normalized.candidate.token.address;
          const existingPairKey = bestPairByToken.get(tokenKey);
          const existing = existingPairKey ? pairsByAddress.get(existingPairKey) : null;
          if (existing) {
            const liquidity = normalized.candidate.market.liquidityUsd ?? -1;
            const currentLiquidity = existing.market.liquidityUsd ?? -1;
            if (liquidity > currentLiquidity
              || (liquidity === currentLiquidity && pairKey < existingPairKey)) {
              pairsByAddress.delete(existingPairKey);
              pairsByAddress.set(pairKey, normalized.candidate);
              bestPairByToken.set(tokenKey, pairKey);
            }
          } else {
            pairsByAddress.set(pairKey, normalized.candidate);
            bestPairByToken.set(tokenKey, pairKey);
          }
        }
      } catch {
        warnings.push({ code: 'market_batch_failed', batchSize: batch.length });
      }
    }

    return { candidates: [...pairsByAddress.values()], warnings };
  }
}

module.exports = { DexScreenerProvider, appendPath };
