# TRYN

TRYN is the technical backend for the TRAVIS SCOTT product. The existing vanilla HTML/CSS/JavaScript frontend remains a mock-data-only presentation layer. Phase 2 adds Solana market discovery, normalized market data, configurable screening, explainable ranking, snapshots, and deterministic data-quality anomaly signals. Phase 3 adds a deterministic feature layer, a schema-validated AI decision layer, an independent risk gate, and a simulated paper-trading engine with position, outcome and journal records.

## Current status

- Phase 1 foundation, Phase 2 market intelligence and Phase 3 decision/risk/paper trading are implemented.
- The scanner only prioritizes market-data candidates. Market ranking is not a trade signal.
- The AI decision layer proposes `BUY`, `WAIT`, `REJECT` or `EXIT`. The independent risk engine decides whether a `BUY` is permitted and can reject it; the AI cannot override the risk engine.
- Paper execution is simulated only. The system still has no wallet signing, no transaction broadcasting, no real order placement and no live trading.
- `LIVE` remains rejected by configuration. The default mode is `PAPER`. A system in `OFF` rejects every action.
- Paper exits can only happen at a server-side trusted price. A price supplied by an API caller is ignored, and a missing or stale price fails the close instead of closing at a made-up value.
- Simulated paper capital is tracked as a local accounting number with a ledger. It is not real money and implies no custody, wallet or settlement.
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

Tests use deterministic provider mocks and need no API keys or network access. The Phase 3 suite covers features, decision schema validation, provider failures, every risk limit, paper fills, position lifecycle, outcomes and the HTTP API.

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

Market intelligence:

- `GET /api/health` — backend health.
- `GET /api/status` — safe system status; LIVE remains disabled.
- `GET /api/market/status` — market provider availability without credentials.
- `POST /api/scan` — manually run a bounded discovery scan.
- `GET /api/market/candidates` — most recent scan result, including filter reasons, rankings, freshness, and warnings.
- `GET /api/market/snapshots/:tokenAddress` — recent normalized snapshots for a validated Solana address.

Decisions, risk and paper trading:

- `GET /api/intelligence/status` — mode, provider, risk limits, kill-switch state, open paper positions and exposure.
- `POST /api/intelligence/evaluate` — evaluate up to 20 candidates from the most recent scan through features, AI decision, risk gate and paper execution (default 3).
- `GET /api/intelligence/decisions` — recent AI decisions and risk decisions with their reasons and limits.
- `GET /api/paper/positions` — open and recent simulated positions.
- `GET /api/paper/positions/:positionId/outcomes` — recorded outcome checkpoints for a position.
- `POST /api/paper/positions/:positionId/close` — close a simulated position at a server-side trusted price. Any `priceUsd` in the request body is ignored; `503 price_unavailable` means no usable trusted observation exists.
- `POST /api/paper/monitor` — run one bounded monitoring cycle: mark open positions with trusted observations, enforce stop-loss and take-profit, and record outcome checkpoints. It never starts a market-discovery scan.
- `GET /api/paper/journal` — append-only journal of features, decisions, risk outcomes, blocked attempts, fills, lifecycles and kill-switch changes.
- `POST /api/control/kill-switch` — engage or release the kill switch. Disabled (`503 control_disabled`) until `TRYN_CONTROL_TOKEN` is configured server-side, and it then requires that token in the `x-tryn-control-token` header.

The same functionality is available to later backend phases through `createMarketIntelligence()` in `backend/market` and `createIntelligencePipeline()` in `backend/intelligence`. The scanner coalesces concurrent runs; subsequent calls can create new snapshots when provider data has refreshed.

None of these endpoints is an authenticated control surface. They are non-trading and bounded, but before exposing the API publicly place them behind an access control layer; authentication and orchestration controls are outside Phase 3.

## Market-data behavior

- DexScreener latest token profiles and boosts are bounded, deduplicated, and fetched in batches of at most 30 token addresses. The default cap is 90 discovery tokens and 500 normalized pairs per scan; if a token has multiple pools, the highest-liquidity pool is retained.
- Helius/Solana RPC enrichment is optional and limited to a configured number of filter-passing tokens per scan.
- Provider requests have timeouts, bounded retries/backoff, rate pacing, TTL caching, request coalescing, and bounded stale-cache fallback.
- Stale data is marked and rejected by screening. Provider failures produce structured warnings rather than taking down the API.
- Snapshots contain normalized fields and provider metadata, are idempotent for the same pair/source fetch timestamp, and are pruned by configurable retention.
- Rankings use measurable market factors only. They are not AI predictions and do not imply profitability.

## Phase 3 configuration

Phase 3 uses safe defaults and needs no API keys. `TRYN_DECISION_PROVIDER` defaults to `heuristic`, a deterministic offline decision provider, so the pipeline runs without any model credentials.

Risk controls (all server-side):

- `TRYN_RISK_MAX_POSITION_USD` (default 50), `TRYN_RISK_MAX_EXPOSURE_USD` (200), `TRYN_RISK_MAX_OPEN_POSITIONS` (3)
- `TRYN_RISK_MAX_DAILY_LOSS_USD` (100), `TRYN_RISK_MAX_TRADE_LOSS_USD` (25)
- `TRYN_RISK_MIN_LIQUIDITY_USD` (50000), `TRYN_RISK_MAX_SLIPPAGE_BPS` (300), `TRYN_RISK_MAX_DATA_AGE_MS` (120000)
- `TRYN_RISK_LOSS_COOLDOWN_MS` (300000), `TRYN_RISK_MIN_CONFIDENCE` (0.6), `TRYN_RISK_DUPLICATE_WINDOW_MS` (300000)
- `TRYN_RISK_KILL_SWITCH` (default `false`; `true` blocks every executable action)

Decision layer:

- `TRYN_DECISION_PROVIDER` (`heuristic` or `http`), `TRYN_DECISION_MODEL`, `TRYN_DECISION_TIMEOUT_MS`, `TRYN_DECISION_MAX_RATIONALE_LENGTH`
- `TRYN_DECISION_API_URL` and `TRYN_DECISION_API_KEY` are required for the `http` provider; without a configured URL the provider is disabled and decisions fall back to a non-executable `WAIT`.
- `TRYN_DECISION_MIN_LIQUIDITY_USD`, `TRYN_DECISION_MIN_VOLUME_1H_USD`, `TRYN_DECISION_MIN_TRANSACTIONS_5M`, `TRYN_DECISION_MOMENTUM_THRESHOLD_PCT`, `TRYN_DECISION_MIN_BUY_RATIO`, `TRYN_DECISION_STOP_LOSS_PCT`, `TRYN_DECISION_TARGET_PCT` tune the deterministic provider only.

Paper trading and pricing:

- `TRYN_PAPER_POSITION_SIZE_USD` (25), `TRYN_PAPER_SLIPPAGE_BPS` (150 base spread), `TRYN_PAPER_FEE_BPS` (100).
- `TRYN_PAPER_INITIAL_BALANCE_USD` (1000) seeds the simulated paper account, `TRYN_PAPER_PRICE_MAX_AGE_MS` (120000) is the maximum age of a trusted price, `TRYN_PAPER_MAX_POSITIONS_PER_CYCLE` (10) bounds one monitoring cycle and `TRYN_PAPER_TAKE_PROFIT_TARGET_INDEX` (0) selects which configured target closes a position. `TRYN_PAPER_MONITOR_ENABLED=false` disables monitoring entirely.
- `TRYN_RISK_MIN_CASH_RESERVE_USD` (0) keeps a floor of simulated cash unused.
- `TRYN_CONTROL_TOKEN` enables the kill-switch route. Without it the route answers `503 control_disabled`, so no unauthenticated destructive control exists.

Exit execution and pool impact:

- Both legs are modelled, never assumed free. A known pool depth charges the configured base spread plus `round(notional / depth * 10000)` bps of impact, capped by `TRYN_RISK_MAX_SLIPPAGE_BPS`; a quote above that ceiling rejects the fill.
- `TRYN_PAPER_UNKNOWN_DEPTH_FALLBACK_BPS` (150) is the extra spread charged on an exit leg when the trusted observation carries no pool depth, so an unmeasured exit is never priced at zero impact. `TRYN_PAPER_REQUIRE_EXIT_LIQUIDITY=true` rejects the exit with `exit_liquidity_unavailable` instead of charging the fallback.

Request protection for the decision endpoint:

- `TRYN_API_EVALUATE_BUDGET_MS` (15000) is the wall-clock budget for one `POST /api/intelligence/evaluate`; an over-budget request returns `504 evaluate_timeout` with the partial result instead of hanging.
- `TRYN_API_EVALUATE_MIN_INTERVAL_MS` (1000) and `TRYN_API_EVALUATE_MAX_CONCURRENT` (1) bound request rate and concurrency. Over-limit requests are refused immediately with `429 rate_limited` / `429 concurrency_limited` and a `Retry-After` header; nothing is queued.
- `TRYN_API_EVALUATE_MAX_CANDIDATES` (20) is the allowed range for the request's `limit`; an out-of-range value is rejected with `400 invalid_limit` rather than silently clamped. The endpoint never starts a market scan.

Outcome checkpoints are fixed at 1, 5, 15, 30 and 60 minutes. A checkpoint without an observation is stored as `data_unavailable`, never as an invented price, and a later valid observation inside the checkpoint window recovers the row.

Return semantics are published under explicit names: `grossReturnPct` is the price move from the slippage-inclusive entry fill with fees excluded, `netReturnPct` is the simulated round trip after the exit fee and exit slippage against the fully loaded entry cost, and `returnPct` remains an alias of `grossReturnPct`. `netReturnPct` is reported as `null` with a `netUnavailableReason` when the cost basis, the exit model or the required pool depth is missing — never as zero.

Each checkpoint owns an observation window `[dueAt, windowClosesAt]` with a grace of `min(interval, TRYN_PAPER_OUTCOME_MAX_GRACE_MS)`, so the 1-minute checkpoint accepts an observation at most one minute late rather than the former 30-minute tolerance. Every executable decision (`BUY`/`EXIT`) must carry an `timeframeMinutes` value from `1, 5, 15, 30, 60, 240, 1440`; a missing, malformed, zero, negative or out-of-policy value makes the decision non-executable and the pipeline falls back to `WAIT`.

## Simulated accounting convention

The paper account is bookkeeping for a simulation. It starts at `TRYN_PAPER_INITIAL_BALANCE_USD` and every movement is written to an append-only ledger:

- an entry debits the fill notional plus the simulated entry fee and is rejected when the resulting cash or the cash reserve would go negative;
- an exit credits the exit notional minus the simulated exit fee;
- realized P&L is the exit credit minus the fully loaded entry cost (entry notional plus entry fee) and is accumulated on the account;
- reported equity is cash plus the marked value of open positions, gross of exit fees.

Paper capital is not real money. There is no wallet, custody or settlement, and no code path can turn simulated cash into a real position.

## Repository map

- `backend/config` — safe system mode and validated market, risk, decision and paper configuration.
- `backend/market` — providers, normalization, filters, ranking, anomalies, scanner, cache, and snapshot service.
- `backend/intelligence` — feature layer, decision schema, decision providers and the paper pipeline.
- `backend/risk` — independent risk engine, limits and durable risk state (`state-store.js`).
- `backend/paper` — simulated fills, position lifecycle, trusted price source, monitoring actions, outcome checkpoints, paper account ledger and the trade journal.
- `backend/db` — SQLite schema initialization (additive migrations).
- `backend/app.js` — health, status, market, decision, risk and paper API routes.
- `tests` — deterministic backend, market-intelligence and paper-trading tests.
- `scripts/smoke-phase3-hardening.js` — boots the API on a temporary SQLite database, exercises the Phase 3 routes and removes the database (`node scripts/smoke-phase3-hardening.js`; makes no external requests).
- Root HTML, CSS, and browser JavaScript files — preserved TRAVIS SCOTT demo frontend.
- `01-foundation.md`–`05-hardening.md` — phase scope documents.

## Phase 3 hardening sprint (M-9, L-11, L-12, L-13, L-14)

- **M-9 exit slippage.** The exit leg charges measured pool impact when the trusted observation carries depth, and the documented fallback (`TRYN_PAPER_UNKNOWN_DEPTH_FALLBACK_BPS`) or a rejection (`TRYN_PAPER_REQUIRE_EXIT_LIQUIDITY`) when it does not. An exit whose quoted slippage exceeds `TRYN_RISK_MAX_SLIPPAGE_BPS` is rejected and the position stays open. Round-trip cost is covered by tests.
- **L-11 outcome semantics.** Gross and net returns are both published under explicit names, net is computed from the simulated exit fee and slippage whenever the data exists, and missing data reports a reason instead of a zero. Checkpoint windows are tightened to at most one interval (90-second ceiling on the late tolerance), with boundary and idempotency tests.
- **L-12 decision schema.** `timeframeMinutes` is required and policy-validated for every executable decision; a provider response that violates it becomes a non-executable `WAIT` fallback and can never open a position.
- **L-13 endpoint protection.** `POST /api/intelligence/evaluate` validates its `limit`, applies a queue-free rate/concurrency guard and a wall-clock budget, and answers `400 invalid_limit`, `429 rate_limited` / `429 concurrency_limited` or `504 evaluate_timeout`. Clamping and unbounded provider time are gone, and no request triggers a market scan.
- **L-14 risk-gate encapsulation.** A position can only be opened through a risk gate: the manager refuses to open without one (`risk_gate_unavailable`) and refuses when the gate rejects (`risk_rejected`). The pipeline exports a frozen, read-only position view and a read-only account facade, so no exported handle exposes `openPosition`, `closePosition`, `debit` or `credit`.

## Known limitations after the hardening sprint

- Exit impact is a deterministic simulation model, not a measurement of real execution quality; the model has not been calibrated against live pool data.
- Net outcome returns are simulated fees and slippage on the recorded observation, not a realized fill, and they are unavailable when the observation has no pool depth.
- Rate and concurrency limits are per process and in memory: they bound a single instance, not a fleet, and the guard state is not shared between workers.
- The single evaluate budget measures wall-clock time only; a provider that never resolves is bounded by the budget check between candidates rather than by cancelling the in-flight request.
- Anonymous `WAIT`/`REJECT` results still consume the minimum-interval window of the evaluate route.
- Duplicate-signal state, the loss cooldown and the kill switch are durable; the in-memory duplicate map is hydrated on startup, so a restart is consistent but not transactional with an in-flight evaluation.
- There is still no scheduler: monitoring runs when `POST /api/paper/monitor` is called.

## Phase 4 handoff

Phase 4 consumes the decision, risk, paper position and journal interfaces exposed by `createIntelligencePipeline()`, connects the TRAVIS SCOTT frontend to those read-only endpoints, and adds the authorization boundary for control operations plus Telegram and the orchestrator. Phase 4 must keep the risk engine as the decision authority, must not treat market ranking or AI output as an execution instruction, and must not enable LIVE mode.
