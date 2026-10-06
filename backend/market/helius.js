const { HttpJsonClient, ProviderError } = require('./provider-client');
const { cleanText, finiteNumber } = require('./normalize');

function buildEndpoint({ apiKey, heliusRpcUrl, solanaRpcUrl }) {
  if (heliusRpcUrl) return heliusRpcUrl;
  if (apiKey) {
    const url = new URL('https://mainnet.helius-rpc.com/');
    url.searchParams.set('api-key', apiKey);
    return url.toString();
  }
  return solanaRpcUrl || null;
}

class HeliusProvider {
  constructor({
    apiKey = '',
    heliusRpcUrl = '',
    solanaRpcUrl = '',
    httpClient,
    cacheTtlMs = 60_000,
    staleCacheTtlMs = 120_000,
    now = Date.now
  } = {}) {
    this.endpoint = buildEndpoint({ apiKey, heliusRpcUrl, solanaRpcUrl });
    this.useDAS = Boolean(apiKey || heliusRpcUrl);
    this.cacheTtlMs = cacheTtlMs;
    this.staleCacheTtlMs = staleCacheTtlMs;
    this.httpClient = httpClient || new HttpJsonClient({
      provider: 'helius',
      cacheTtlMs: 60_000,
      staleCacheTtlMs: 120_000,
      minIntervalMs: 250
    });
    this.now = now;
  }

  get enabled() {
    return Boolean(this.endpoint);
  }

  async enrichToken(tokenAddress) {
    if (!this.enabled) return null;

    const method = this.useDAS ? 'getAsset' : 'getTokenSupply';
    const params = this.useDAS
      ? { id: tokenAddress, displayOptions: { showFungible: true } }
      : [tokenAddress, { commitment: 'confirmed' }];
    const response = await this.httpClient.requestJson({
      url: this.endpoint,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: { jsonrpc: '2.0', id: 1, method, params },
      cacheKey: `${method}:${tokenAddress}`,
      cacheTtlMs: this.cacheTtlMs,
      staleCacheTtlMs: this.staleCacheTtlMs
    });

    if (response.data?.error) {
      throw new ProviderError('helius', 'rpc_error', 'Helius returned an RPC error.');
    }

    const result = response.data?.result;
    if (!result || typeof result !== 'object') {
      throw new ProviderError('helius', 'malformed_response', 'Helius returned an invalid enrichment response.');
    }

    if (!this.useDAS) {
      const value = result.value;
      const decimals = finiteNumber(value?.decimals);
      const supply = finiteNumber(value?.uiAmountString ?? value?.uiAmount);
      return {
        provider: 'helius',
        fetchedAt: new Date(response.fetchedAt || this.now()).toISOString(),
        source: 'solana_rpc',
        token: {
          address: tokenAddress,
          name: null,
          symbol: null,
          decimals: Number.isSafeInteger(decimals) ? decimals : null,
          supply: supply !== null && supply >= 0 ? supply : null
        },
        cacheState: response.cacheState
      };
    }

    const tokenInfo = result.token_info || {};
    const supply = finiteNumber(tokenInfo.supply);
    const decimals = finiteNumber(tokenInfo.decimals);
    const priceUsd = finiteNumber(tokenInfo.price_info?.price_per_token);
    return {
      provider: 'helius',
      fetchedAt: new Date(response.fetchedAt || this.now()).toISOString(),
      source: 'helius_das',
      token: {
        address: tokenAddress,
        name: cleanText(result.content?.metadata?.name),
        symbol: cleanText(tokenInfo.symbol, 32),
        decimals: Number.isSafeInteger(decimals) && decimals >= 0 ? decimals : null,
        supply: supply !== null && supply >= 0 ? supply : null,
        priceUsd: priceUsd !== null && priceUsd > 0 ? priceUsd : null
      },
      cacheState: response.cacheState
    };
  }
}

module.exports = { HeliusProvider, buildEndpoint };
