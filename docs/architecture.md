# TRYN Phase 2 Market-Intelligence Architecture

## Boundaries

TRYN's backend is a Node.js 18+ Express application using SQLite through `better-sqlite3`. The existing TRAVIS SCOTT frontend is an independent, static, mock-driven UI. Phase 2 does not change its files or connect it to live data.

The backend market layer is isolated under `backend/market` and depends on provider interfaces instead of leaking DexScreener or Helius response objects into scanner and ranking code.

## Scan data flow

```text
DexScreener profiles + boosts
  -> bounded Solana token batches
  -> provider adapter + schema normalization
  -> pair/token deduplication
  -> freshness and threshold filters
  -> optional bounded Helius/Solana enrichment
  -> deterministic anomaly detection
  -> explainable candidate ranking
  -> normalized SQLite snapshots
  -> API response / internal service result
```

The scanner's `scan()` method is safe to call repeatedly. Concurrent calls share one in-flight scan. A later call is allowed to run after the earlier one completes so refreshed market data can be compared and stored.

## Provider adapters

### DexScreener

The provider reads the latest token profiles and latest token boosts, keeps Solana addresses only, deduplicates them, and fetches pair data in batches of up to 30. Discovery is capped by `TRYN_MARKET_MAX_DISCOVERY_TOKENS`; normalized pair rows are capped by `TRYN_MARKET_MAX_PAIRS_PER_SCAN`. When multiple pools exist for one token, the highest-liquidity pool is retained. Invalid token/pair addresses and malformed rows are rejected with bounded, structured warnings.

The adapter converts provider pairs into the internal candidate model:

- Token identity: address, symbol, name
- Pair identity: address, chain, DEX, quote token, URL
- Market data: USD/native price, price changes, liquidity, market cap/FDV, volume, transactions
- Pool metrics: base and quote amounts when present
- Timestamps: pair creation, provider fetch, observation, and calculated age
- Quality: completeness, freshness, cache state, and validation issues

Missing optional provider fields stay `null`; values are not invented.

### Helius / Solana RPC

When configured, the provider enriches only up to `TRYN_MARKET_MAX_ENRICHMENT_TOKENS` filter-passing candidates in a scan. Helius DAS `getAsset` is used with a Helius key or configured Helius RPC URL. A generic `SOLANA_RPC_URL` uses bounded `getTokenSupply` enrichment. No account crawler, signing, or transaction requests are implemented.

Enrichment returns selected metadata only. Raw provider payloads, RPC errors, API keys, and URLs containing credentials do not leave the adapter.

## Reliability

`HttpJsonClient` centralizes provider timeouts (including response-body parsing), bounded retries, capped exponential backoff, `Retry-After`, rate pacing, response validation, TTL caching, request coalescing, and short stale-cache fallback. Provider errors have safe codes and messages; request URLs and response bodies are not copied into error messages.

Each provider has a separate cache and rate limiter. Discovery can continue from one source when the other source fails. Failed pair batches and enrichment calls become structured warnings. Stale cache data is retained only to make failure visible; normalization marks it stale and the scanner rejects it.

## Filtering and ranking

The configurable initial filters default to $50,000 liquidity, $25,000 one-hour volume, 20 five-minute transactions, and a 1,440-minute maximum pair age. Results have explicit `passed`, `failed`, `missing`, or `stale` filter states and machine-readable reasons.

The deterministic market-intelligence score uses liquidity, volume, transaction activity, momentum, buy/sell balance, pair age, valuation ratio, data quality, and anomaly penalties. Its factor values and weights are returned with the score. Weights can be changed through `TRYN_RANK_WEIGHT_*` configuration. The score is neither an AI forecast nor a trade signal.

## Anomaly signals

Signals are deterministic and describe observable data conditions only:

- Invalid/impossible normalized metric values
- Stale data
- Sudden liquidity collapse relative to the prior stored pair snapshot
- Extreme volume or transaction-count increases
- Conflicting price/liquidity values from compatible provider models

When Helius returns an independent token price with its DAS metadata, the scanner compares it with the DexScreener price and records a conflict signal when the relative difference exceeds the configured comparison tolerance.

Signals do not label a token as fraudulent or make execution decisions.

## Snapshot storage

Phase 2 adds `market_intelligence_snapshots` without deleting or rewriting Phase 1 tables. It stores normalized candidate JSON, selected queryable numeric metrics, data-quality status, source, pair/token identifiers, source-fetch time, and observation time.

An index supports recent reads by token and pair. A unique `(pair_address, source_fetched_at)` key prevents rescanning the same cached provider observation from creating duplicate history. Retention is controlled by `TRYN_MARKET_SNAPSHOT_RETENTION_DAYS` and cleanup runs on snapshot writes, including empty scans.

## API and Phase 3 interface

- `POST /api/scan` manually invokes the scanner.
- `GET /api/market/candidates` reads the most recent in-memory scan result.
- `GET /api/market/snapshots/:tokenAddress` reads persisted normalized history.
- `GET /api/market/status` reports whether market services and optional Helius enrichment are configured.

`createMarketIntelligence({ config, db })` exposes the same `scan`, `getLatestScan`, `scanner`, `snapshots`, and provider-availability interfaces to backend modules. The Phase 3 consumer should use this normalized contract rather than parsing provider payloads.

The scan route is not authenticated in Phase 2. It is bounded and non-trading, but deployments should keep it behind trusted access until a later phase establishes an authorization boundary.

## Safety and deliberate exclusions

`LIVE` remains rejected by the Phase 1 system-mode validator. Phase 2 does not add wallet handling, signing, broadcasting, Jupiter/Jito execution, positions, paper trading, AI decisions, or trade-risk controls. `PAPER` remains the existing safe configuration label; no paper execution engine is present.

Provider tests use mocked fetch responses. Running the test suite requires no API keys and makes no live market requests.
