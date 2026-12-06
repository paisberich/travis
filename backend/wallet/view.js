/**
 * Read-only Solana wallet view (Phase 4, component 5).
 *
 * The only wallet information TRYN can expose without a key-management flow is the public
 * address the operator already configured (`WALLET_PUBLIC_KEY`) and the public SOL balance the
 * operator's already-configured RPC endpoint (`HELIUS_RPC_URL` / `HELIUS_API_KEY` /
 * `SOLANA_RPC_URL`) reports for it. Nothing here signs, transfers, swaps, approves or mutates
 * anything: the module exports no write path, and it never reads, stores or returns a private
 * key, seed phrase or credential of any kind.
 *
 * Fail-closed in every direction:
 * - no configured public address → `public_key_not_configured` (never a derived address, and
 *   never a fabricated zero);
 * - no configured RPC endpoint → `rpc_not_configured`;
 * - an RPC failure, timeout or malformed reply → an explicit reason with `balance: null`. An
 *   RPC error is never reported as a zero balance: "cannot read the balance" is not "no funds".
 * A real `getBalance` answer of `0` lamports is a verified zero and is returned as `0`.
 *
 * The RPC endpoint itself (which may embed an api key) is never returned, logged or echoed —
 * only a source label and the retrieval time travel to the UI.
 */
const { HttpJsonClient, ProviderError } = require('../market/provider-client');
const { buildEndpoint } = require('../market/helius');
const { address } = require('../market/normalize');

const LAMPORTS_PER_SOL = 1_000_000_000;

/** One JSON-RPC read round trip; bounded like every other provider call in this codebase. */
function createWalletReader({
  secrets = {},
  fetchImpl = undefined,
  timeoutMs = 8_000,
  cacheTtlMs = 15_000,
  errorCacheTtlMs = 5_000,
  now = Date.now
} = {}) {
  const freshnessMs = Math.max(0, Math.min(300_000, Math.floor(Number(cacheTtlMs) || 0)));
  const errorFreshnessMs = Math.max(0, Math.min(60_000, Math.floor(Number(errorCacheTtlMs) || 0)));
  let cache = null;
  let inFlight = null;
  const configuredAddress = String(secrets.walletPublicKey ?? '').trim();
  const publicKey = address(configuredAddress);
  const endpointConfig = buildEndpoint({
    apiKey: secrets.heliusApiKey ?? '',
    heliusRpcUrl: secrets.heliusRpcUrl ?? '',
    solanaRpcUrl: secrets.solanaRpcUrl ?? ''
  });
  const sourceLabel = secrets.heliusRpcUrl || secrets.heliusApiKey ? 'helius_rpc' : (endpointConfig ? 'solana_rpc' : null);

  const httpClient = new HttpJsonClient({
    provider: 'wallet_rpc',
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
    timeoutMs,
    retries: 0,
    cacheTtlMs: 0,
    staleCacheTtlMs: 0,
    minIntervalMs: 0,
    now
  });

  /** Public, secret-free description of what is configured. Never carries the endpoint URL. */
  function configuration() {
    return {
      addressConfigured: Boolean(configuredAddress),
      addressValid: Boolean(publicKey),
      rpcConfigured: Boolean(endpointConfig),
      sourceLabel
    };
  }

  /**
   * The verified balance, or an explicit failure reason. `balance` is null whenever the value
   * did not come from a successful RPC answer, so a failure can never masquerade as zero.
   */
  async function readBalance() {
    if (!endpointConfig) {
      return { ok: false, reason: 'rpc_not_configured' };
    }

    let response;
    try {
      response = await httpClient.requestJson({
        url: endpointConfig,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'getBalance',
          params: [publicKey, { commitment: 'confirmed' }]
        },
        cache: false // a wallet read must not serve a stale cached balance as fresh
      });
    } catch (error) {
      // Only a machine-readable reason travels onward; the cause (which could name the
      // endpoint or a network path) is deliberately not included in the public view.
      const reason = error instanceof ProviderError ? error.code : 'rpc_unreachable';
      return { ok: false, reason: reason === 'network_error' || reason === 'timeout' ? 'rpc_unreachable' : reason };
    }

    if (!response || typeof response !== 'object' || !response.data || typeof response.data !== 'object') {
      return { ok: false, reason: 'malformed_response' };
    }
    if (response.data && response.data.error) {
      return { ok: false, reason: 'rpc_error' };
    }

    const result = response.data && typeof response.data === 'object' ? response.data.result : null;
    const envelope = result && typeof result === 'object' && result.context && typeof result.context === 'object'
      ? result
      : null;
    // A correct getBalance reply carries { context: { slot }, value: lamports }.
    const lamports = envelope ? Number(envelope.value) : NaN;
    if (envelope === null || !Number.isSafeInteger(lamports) || lamports < 0) {
      return { ok: false, reason: 'malformed_response' };
    }

    const slot = Number(envelope.context.slot);
    return {
      ok: true,
      lamports,
      sol: lamports / LAMPORTS_PER_SOL,
      slot: Number.isSafeInteger(slot) ? slot : null,
      source: sourceLabel ?? 'solana_rpc',
      retrievedAt: new Date(response.fetchedAt ?? now()).toISOString()
    };
  }

  /**
   * The complete read-only view for `GET /api/wallet`.
   * Public information only: the configured public address, a verified balance or an explicit
   * reason, the source label, and the retrieval time. No secret, endpoint, credential or
   * error detail is ever included.
   */
  async function buildWalletView() {
    if (!configuredAddress || !publicKey) {
      return {
        available: false,
        simulated: true,
        liveTradingEnabled: false,
        reason: !configuredAddress ? 'public_key_not_configured' : 'public_key_invalid',
        address: null,
        network: null,
        source: null,
        balance: null,
        tokens: { supported: false, reason: 'token_balances_not_supported_yet' },
        retrievedAt: null
      };
    }

    const balance = await readBalance();
    return {
      available: balance.ok,
      simulated: true,
      liveTradingEnabled: false,
      reason: balance.ok ? null : balance.reason,
      // The public address is public information; the UI truncates it for display and can copy
      // the full value. It is not a credential and cannot move funds.
      address: publicKey,
      network: 'solana-mainnet',
      source: balance.ok ? balance.source : (sourceLabel ?? null),
      balance: balance.ok ? { verified: true, symbol: 'SOL', value: balance.sol, lamports: balance.lamports } : null,
      tokens: { supported: false, reason: 'token_balances_not_supported_yet' },
      retrievedAt: balance.ok ? balance.retrievedAt : null
    };
  }

  function withCacheMetadata(view, at, cached) {
    return {
      ...view,
      cached,
      cacheAgeMs: cached && cache ? Math.max(0, at - cache.storedAt) : 0
    };
  }

  /**
   * Cached, single-flight wallet read (SEC-02).
   *
   * - concurrent identical reads share one RPC round trip;
   * - a successful value is served for `cacheTtlMs`, keeping its original `retrievedAt` and
   *   marking the response `cached: true`, so stale data is never presented as fresh;
   * - an explicit failure is cached for a shorter `errorCacheTtlMs` to bound RPC traffic during an
   *   outage; an expired cache is never used as a fallback;
   * - `invalidate()` clears the value (for credential/configuration rotation or tests).
   */
  async function getWalletView() {
    const at = now();
    if (cache && at - cache.storedAt >= 0 && at - cache.storedAt < cache.ttlMs) {
      return withCacheMetadata(cache.view, at, true);
    }
    if (inFlight) return inFlight;

    const pending = buildWalletView()
      .then((view) => {
        const completedAt = now();
        const ttlMs = view.available ? freshnessMs : errorFreshnessMs;
        cache = ttlMs > 0 ? { view, storedAt: completedAt, ttlMs } : null;
        return withCacheMetadata(view, completedAt, false);
      })
      .finally(() => {
        if (inFlight === pending) inFlight = null;
      });
    inFlight = pending;
    return pending;
  }

  function invalidate() {
    cache = null;
  }

  return {
    configuration,
    getWalletView,
    invalidate,
    // Exposed for tests only: proves the reader cannot sign, send or build a transaction.
    readOnly: true
  };
}

module.exports = { LAMPORTS_PER_SOL, createWalletReader };
