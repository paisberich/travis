# TRYN

TRYN is the technical backend for the TRAVIS SCOTT product. The existing vanilla HTML/CSS/JavaScript frontend remains a mock-data-only presentation layer. Phase 2 adds Solana market discovery, normalized market data, configurable screening, explainable ranking, snapshots, and deterministic data-quality anomaly signals.

## Current status

- Phase 1 foundation and Phase 2 market intelligence are implemented.
- The scanner only prioritizes market-data candidates. It does not make AI predictions or trading decisions.
- The system has no wallet signing, transaction broadcasting, trade execution, paper trading, or live trading.
- `LIVE` remains rejected by configuration. The default mode is `PAPER`; this does not mean paper trading is implemented.
- The TRAVIS SCOTT frontend remains unchanged and is not connected to the backend.

## Install and run

Requires Node.js 18 or newer.

```sh
npm ci
cp .env.example .env
npm start
```

The backend listens on `TRYN_API_PORT` (default `4100`). The SQLite database defaults to `./data/tryn.db`.

Run the complete test suite with:

```sh
npm test
```

Tests use deterministic provider mocks and need no API keys or network access.

## Configuration

Copy `.env.example` to `.env`. `.env` and other `.env.*` files are ignored by Git; `.env.example` is intentionally tracked.

DexScreener is used without an API key. Set `DEXSCREENER_API_URL` only to change its API base URL. Helius enrichment is optional:

- `HELIUS_API_KEY` enables Helius DAS `getAsset` metadata.
- `HELIUS_RPC_URL` can point to a Helius JSON-RPC endpoint.
- `SOLANA_RPC_URL` can provide a standard Solana RPC endpoint for token-supply enrichment when Helius DAS is not configured.

Provider credentials remain server-side and are never included in API responses. Market thresholds, cache and retry timing, request pacing, batch/enrichment limits, snapshot retention, and ranking weights are all configurable in `.env.example`.

Initial scanner filters are configurable and default to:

- Liquidity at least $50,000
- One-hour volume at least $25,000
- At least 20 transactions in five minutes
- Pair age no greater than 1,440 minutes

These are discovery filters, not trading rules.

## API and service interfaces

- `GET /api/health` — backend health.
- `GET /api/status` — safe system status; LIVE remains disabled.
- `GET /api/market/status` — market provider availability without credentials.
- `POST /api/scan` — manually run a bounded discovery scan.
- `GET /api/market/candidates` — most recent scan result, including filter reasons, rankings, freshness, and warnings.
- `GET /api/market/snapshots/:tokenAddress` — recent normalized snapshots for a validated Solana address.

The same functionality is available to later backend phases through `createMarketIntelligence()` in `backend/market`. The scanner coalesces concurrent runs; subsequent calls can create new snapshots when provider data has refreshed.

The scan endpoint is not an authenticated control surface. Before exposing the API publicly, place it behind an access control layer; authentication and orchestration controls are outside Phase 2.

## Market-data behavior

- DexScreener latest token profiles and boosts are bounded, deduplicated, and fetched in batches of at most 30 token addresses. The default cap is 90 discovery tokens and 500 normalized pairs per scan; if a token has multiple pools, the highest-liquidity pool is retained.
- Helius/Solana RPC enrichment is optional and limited to a configured number of filter-passing tokens per scan.
- Provider requests have timeouts, bounded retries/backoff, rate pacing, TTL caching, request coalescing, and bounded stale-cache fallback.
- Stale data is marked and rejected by screening. Provider failures produce structured warnings rather than taking down the API.
- Snapshots contain normalized fields and provider metadata, are idempotent for the same pair/source fetch timestamp, and are pruned by configurable retention.
- Rankings use measurable market factors only. They are not AI predictions and do not imply profitability.

## Repository map

- `backend/config` — safe system mode and validated market configuration.
- `backend/market` — providers, normalization, filters, ranking, anomalies, scanner, cache, and snapshot service.
- `backend/db` — SQLite schema initialization.
- `backend/app.js` — health, status, and market-intelligence API routes.
- `tests` — deterministic backend and market-intelligence tests.
- Root HTML, CSS, and browser JavaScript files — preserved TRAVIS SCOTT demo frontend.
- `01-foundation.md`–`05-hardening.md` — phase scope documents.

## Phase 3 handoff

Phase 3 may consume the normalized candidate objects, filter results, ranking breakdowns, anomaly signals, and snapshot history exposed by the market service. It must implement AI decisions, risk controls, and paper trading in its own scope. It must not treat this market ranking as a BUY/SELL decision or enable LIVE mode.
