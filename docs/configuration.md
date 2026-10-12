# TRYN configuration and provider reference

This document is the complete list of environment variables the backend reads, which service each
one belongs to, and whether that service is usable on a genuinely free tier. It exists because the
configuration template (`.env.example`) cannot carry every Phase 3 key and cannot explain operator
control or free-tier status.

Nothing here is a secret value. Credentials are supplied by the operator through the environment
(Freebuff: **Settings → Environment**; locally: `.env`). Never paste a credential into chat, an
issue, a commit, a log or a source file.

## Zero-cost policy

TRYN must run on existing user-owned APIs and genuinely free tiers only.

- No paid subscription, paid API plan, credit purchase, payment method or credit card may be
  introduced for TRYN to function.
- A paid tier is never activated automatically, and nothing here upgrades a provider.
- When a capability is only available on a paid tier, it is listed as **NOT FREE** below and is
  left unimplemented, with a zero-cost alternative noted. The alternative is preferred over
  spending.
- The backend must stay fully usable with **no** commercial credential at all: the default decision
  provider is deterministic and offline, market discovery uses a keyless public API, and operator
  control uses a locally generated token. No Phase 4 feature requires a paid service.

## Operator control (audit findings R1 and R2)

Every route that changes server state is behind a single operator credential.

- Header: `x-tryn-control-token`.
- Variable: `TRYN_CONTROL_TOKEN` (server-side only; generate a long random value locally, for
  example with `openssl rand -hex 32`). This is not a provider credential and costs nothing.
- Protected routes: `POST /api/scan`, `POST /api/intelligence/evaluate`, `POST /api/paper/monitor`,
  `POST /api/paper/positions/:positionId/close`, `POST /api/control/kill-switch`.
- Read-only routes (`GET /api/health`, `/api/status`, `/api/intelligence/status`,
  `/api/intelligence/decisions`, `/api/paper/positions`, `/api/paper/positions/:id/outcomes`,
  `/api/paper/journal`, `/api/market/*`) stay public so the frontend can read state without a
  credential.

Behaviour is fail-closed in both directions:

| Situation | Response |
|---|---|
| `TRYN_CONTROL_TOKEN` not configured | `503 control_disabled` on every protected route |
| Token configured, header missing or wrong | `401 unauthorized`, journaled without the presented value |
| Token configured and correct | The route runs exactly as documented |

The check runs before body validation and before the evaluate rate/concurrency guard, so an
anonymous caller cannot probe the accepted range or occupy a bounded-resource window. The
emergency stop is therefore operable by an operator who holds the token, and cannot be engaged or
cancelled by anyone else. `GET /api/intelligence/status` publishes the header name, the protected
route list and `failClosed: true` — never the token.

A single shared token is the Phase 3 boundary. Phase 4 replaces it with per-operator identity and
role scoping on top of the same fail-closed gate; until then, treat the token as a high-value
secret and rotate it if it is ever exposed.

## Provider mapping

Each service named by the operator, mapped to what actually exists in this repository. "No adapter"
means the repository has no code path that talks to that service, so nothing can leak or be billed.

| Service | What exists in the repository | Environment variables | Cost status |
|---|---|---|---|
| **DexScreener** | `backend/market/dexscreener.js` adapter, wired through `createMarketIntelligence()`. Used for discovery and market data. | `DEXSCREENER_API_URL` (default `https://api.dexscreener.com`), `DEXSCREENER_RATE_LIMIT_MS` | **FREE**, no credential. Keyless public API; the code paces requests and respects the published rate limit. |
| **Solana RPC** | `backend/market/helius.js` — when no Helius endpoint is configured it falls back to a standard JSON-RPC `getTokenSupply` call. | `SOLANA_RPC_URL` | **FREE**. A public RPC endpoint works without a key at low rate. |
| **Helius** | Same adapter; enables DAS `getAsset` metadata (`useDAS`), otherwise token-supply enrichment only. Optional: failure degrades to a structured warning. | `HELIUS_API_KEY`, `HELIUS_RPC_URL` (either enables DAS), `HELIUS_RATE_LIMIT_MS` | **Free tier available** (no card required). Exact monthly credits and requests-per-second **UNKNOWN — confirm in the Helius dashboard** before relying on it for volume. |
| **AI model provider** (Gemini key supplied by the operator) | `backend/intelligence/providers.js`: `createHttpDecisionProvider` (provider `http`) and the default offline `heuristic` provider. | `TRYN_DECISION_PROVIDER`, `TRYN_DECISION_API_URL`, `TRYN_DECISION_API_KEY` (falls back to `GEMINI_API_KEY`), `TRYN_DECISION_MODEL`, `TRYN_DECISION_TIMEOUT_MS`, `TRYN_DECISION_MAX_RATIONALE_LENGTH` | **UNKNOWN**. Google publishes no fixed free-tier RPM/RPD; the quota is per project and visible only in AI Studio. The endpoint contract is provider-agnostic, so Gemini or any compatible endpoint can be used. **Zero-cost default:** leave `TRYN_DECISION_PROVIDER=heuristic` — no credential, no network, no spend. |
| **Telegram** | Bot API: **no adapter yet** (`TELEGRAM_BOT_TOKEN` is read into config but nothing consumes it). Phase 4 adds the integration. | `TELEGRAM_BOT_TOKEN` | **FREE** (Bot API has no fee). A chat/target id variable does not exist yet — Phase 4 must add one. |
| **X / Twitter** | **No adapter.** `TWITTER_API_KEY` / `TWITTER_API_SECRET` are placeholders read into config only. | `TWITTER_API_KEY`, `TWITTER_API_SECRET` | **NOT FREE.** X's API requires a paid plan for meaningful read access. Under the zero-cost policy: **do not integrate**; leave the placeholders unset. Zero-cost alternative: none needed — Phase 4 does not require X data. |
| **Bird** | **No adapter and no environment variable.** | none | **UNKNOWN / ambiguous.** The name maps either to the `bird` npm X/Twitter client (a library, not a service) or to Bird (formerly MessageBird), whose email plan has a free allowance (1,000 emails/month, 50/day, no card) while SMS and WhatsApp are pay-as-you-go. **Do not integrate**; if it is ever needed, confirm the exact product and tier first. |
| **GNews** | **No adapter and no environment variable.** | none | **Free tier exists** (100 requests/day, 1 request/second, 10 articles per request, 12-hour delay, non-commercial use only). Optional and not required by Phase 4; if used, it must stay inside these limits. |
| **Wallet** | Public key only, read into config; no key material, no signing, no broadcasting anywhere in the codebase. | `WALLET_PUBLIC_KEY` | Free. Read-only identity value. Unused by any code path today. |
| **Jupiter** *(not in the operator's list, present in config)* | `JUPITER_API_URL` is read into config and **not consumed by any code path**. Jupiter is the live-execution route. | `JUPITER_API_URL` | **Do not enable.** Left unset: the repository has no swap-execution path and must not gain one before an explicit, separately authorized LIVE phase. |

## Environment variables

`Default` is what the backend uses when the variable is absent. "Required" means the system loses a
documented capability without it; nothing except operator control is hard-required at boot.

### Runtime and database

| Variable | Default | Notes |
|---|---|---|
| `NODE_ENV` | `development` | `production` sets the production flag. |
| `TRYN_SYSTEM_MODE` | `PAPER` | `OFF` or `PAPER` only. `LIVE` is rejected at boot — this is deliberate and must not be relaxed. |
| `TRYN_API_PORT` | `4100` | HTTP listen port. |
| `TRYN_LOG_LEVEL` | `info` | `error` keeps test output quiet. |
| `TRYN_DEBUG` | `false` | Development debug flag. |
| `TRYN_STRICT_MODE` | `false` | Production strict flag. |
| `DATABASE_URL` | `./data/tryn.db` | SQLite file; `:memory:` is used by the tests. |
| `TRYN_CONTROL_TOKEN` | *(unset)* | Operator credential. Unset ⇒ every state-changing route is `503 control_disabled`. |

### Market intelligence (Phase 2)

| Variable | Default | Notes |
|---|---|---|
| `TRYN_MARKET_MIN_LIQUIDITY_USD` | `50000` | Discovery filters, not trading rules. |
| `TRYN_MARKET_MIN_VOLUME_1H_USD` | `25000` | |
| `TRYN_MARKET_MIN_TRANSACTIONS_5M` | `20` | |
| `TRYN_MARKET_MAX_AGE_MINUTES` | `1440` | |
| `TRYN_MARKET_MAX_FRESHNESS_MS` | `120000` | Older data is marked stale and rejected by screening. |
| `TRYN_MARKET_CACHE_TTL_MS` | `15000` | |
| `TRYN_MARKET_STALE_CACHE_TTL_MS` | `120000` | Bounded stale-cache fallback. |
| `TRYN_MARKET_PROVIDER_TIMEOUT_MS` | `8000` | Request timeout per provider call. |
| `TRYN_MARKET_PROVIDER_RETRIES` | `2` | Bounded retries with backoff. |
| `TRYN_MARKET_RETRY_BASE_MS` | `250` | |
| `TRYN_MARKET_MAX_BACKOFF_MS` | `2000` | |
| `DEXSCREENER_RATE_LIMIT_MS` | `100` | Minimum spacing between DexScreener calls. |
| `HELIUS_RATE_LIMIT_MS` | `250` | Minimum spacing between Helius calls. |
| `TRYN_MARKET_MAX_DISCOVERY_TOKENS` | `90` | Discovery bound per scan. |
| `TRYN_MARKET_TOKEN_BATCH_SIZE` | `30` | Maximum accepted by the provider API. |
| `TRYN_MARKET_MAX_PAIRS_PER_SCAN` | `500` | |
| `TRYN_MARKET_MAX_ENRICHMENT_TOKENS` | `10` | Bounds optional Helius enrichment per scan. |
| `TRYN_MARKET_SNAPSHOT_RETENTION_DAYS` | `30` | Pruning window for normalized snapshots. |
| `TRYN_RANK_WEIGHT_LIQUIDITY` | `0.17` | Relative weights; they need not sum to 1. Weights are measurable market factors, not AI predictions. |
| `TRYN_RANK_WEIGHT_VOLUME` | `0.18` | |
| `TRYN_RANK_WEIGHT_ACTIVITY` | `0.16` | |
| `TRYN_RANK_WEIGHT_MOMENTUM` | `0.10` | |
| `TRYN_RANK_WEIGHT_BUY_SELL` | `0.08` | |
| `TRYN_RANK_WEIGHT_AGE` | `0.10` | |
| `TRYN_RANK_WEIGHT_VALUATION` | `0.08` | |
| `TRYN_RANK_WEIGHT_QUALITY` | `0.13` | At least one weight must be greater than zero. |

### Risk gate (Phase 3)

| Variable | Default | Notes |
|---|---|---|
| `TRYN_RISK_MAX_POSITION_USD` | `50` | |
| `TRYN_RISK_MAX_EXPOSURE_USD` | `200` | |
| `TRYN_RISK_MAX_OPEN_POSITIONS` | `3` | |
| `TRYN_RISK_MAX_DAILY_LOSS_USD` | `100` | |
| `TRYN_RISK_MAX_TRADE_LOSS_USD` | `25` | |
| `TRYN_RISK_MIN_LIQUIDITY_USD` | `50000` | |
| `TRYN_RISK_MAX_SLIPPAGE_BPS` | `300` | A quote above this ceiling rejects the fill. |
| `TRYN_RISK_MAX_DATA_AGE_MS` | `120000` | Stale data cannot pass the gate. |
| `TRYN_RISK_LOSS_COOLDOWN_MS` | `300000` | |
| `TRYN_RISK_MIN_CONFIDENCE` | `0.6` | Minimum decision confidence. |
| `TRYN_RISK_MAX_ANOMALY_PENALTY` | `15` | Data-quality anomaly budget. |
| `TRYN_RISK_DUPLICATE_WINDOW_MS` | `300000` | Duplicate-signal window. |
| `TRYN_RISK_MIN_CASH_RESERVE_USD` | `0` | Simulated cash floor. |
| `TRYN_RISK_KILL_SWITCH` | `false` | `true` blocks every executable action and persists in risk state. |

### Decision layer

| Variable | Default | Notes |
|---|---|---|
| `TRYN_DECISION_PROVIDER` | `heuristic` | `heuristic` (offline, zero cost) or `http`. `http` requires `TRYN_DECISION_API_URL`. |
| `TRYN_DECISION_MODEL` | `tryn-heuristic-v1` | Model id sent to an HTTP provider. |
| `TRYN_DECISION_API_URL` | *(unset)* | Required for the `http` provider; without it the provider is disabled and decisions become a non-executable `WAIT`. |
| `TRYN_DECISION_API_KEY` | *(unset)* | Sent as `Authorization: Bearer <key>`. Falls back to `GEMINI_API_KEY` when unset. |
| `TRYN_DECISION_TIMEOUT_MS` | `8000` | |
| `TRYN_DECISION_MAX_RATIONALE_LENGTH` | `500` | |
| `TRYN_DECISION_MIN_LIQUIDITY_USD` | `50000` | Tunes the deterministic provider only. |
| `TRYN_DECISION_MIN_VOLUME_1H_USD` | `25000` | |
| `TRYN_DECISION_MIN_TRANSACTIONS_5M` | `20` | |
| `TRYN_DECISION_MOMENTUM_THRESHOLD_PCT` | `3` | |
| `TRYN_DECISION_MIN_BUY_RATIO` | `0.55` | |
| `TRYN_DECISION_STOP_LOSS_PCT` | `0.25` | |
| `TRYN_DECISION_TARGET_PCT` | `0.5` | |

### Paper trading, pricing and outcomes

| Variable | Default | Notes |
|---|---|---|
| `TRYN_PAPER_POSITION_SIZE_USD` | `25` | Simulated notional per position. |
| `TRYN_PAPER_SLIPPAGE_BPS` | `150` | Simulated base spread, both legs. |
| `TRYN_PAPER_FEE_BPS` | `100` | Simulated fee, both legs. |
| `TRYN_PAPER_INITIAL_BALANCE_USD` | `1000` | Seeds the simulated account. |
| `TRYN_PAPER_PRICE_MAX_AGE_MS` | `120000` | Maximum age of a trusted price. |
| `TRYN_PAPER_MONITOR_ENABLED` | `true` | `false` disables monitoring entirely. |
| `TRYN_PAPER_MAX_POSITIONS_PER_CYCLE` | `10` | Bounds one monitoring cycle. |
| `TRYN_PAPER_TAKE_PROFIT_TARGET_INDEX` | `0` | Which configured target closes a position. |
| `TRYN_PAPER_UNKNOWN_DEPTH_FALLBACK_BPS` | `150` | Extra spread when an exit has no measured pool depth. |
| `TRYN_PAPER_REQUIRE_EXIT_LIQUIDITY` | `false` | `true` rejects such an exit instead of charging the fallback. |
| `TRYN_PAPER_OUTCOME_MAX_GRACE_MS` | `90000` | Late tolerance for an outcome checkpoint. |

### Request protection for the evaluate endpoint

| Variable | Default | Notes |
|---|---|---|
| `TRYN_API_EVALUATE_BUDGET_MS` | `15000` | Wall-clock budget; over budget returns `504 evaluate_timeout` with the partial result. |
| `TRYN_API_EVALUATE_MIN_INTERVAL_MS` | `1000` | Minimum spacing; over limit returns `429 rate_limited`. |
| `TRYN_API_EVALUATE_MAX_CONCURRENT` | `1` | Over limit returns `429 concurrency_limited`. |
| `TRYN_API_EVALUATE_MAX_CANDIDATES` | `20` | Accepted range of the request `limit`; outside it returns `400 invalid_limit`. |

The guard is per process and in memory, so it bounds a single instance rather than a fleet.

## Adding a new integration

Before wiring a service, confirm three things and record the answer in the table above: it has a
genuinely free tier that covers the intended usage, it does not require a payment method, and the
existing code does not already cover the same capability through a provider that is already
configured. Never add a second provider for a capability that an existing adapter already serves.
