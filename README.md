# TRYN

TRYN is the technical backend for the TRAVIS SCOTT product. The existing vanilla HTML/CSS/JavaScript frontend preserves mock-driven presentation surfaces while connected operator, signals, positions, trades, wallet, and settings views use backend data. Phase 2 adds Solana market discovery, normalized market data, configurable screening, explainable ranking, snapshots, and deterministic data-quality anomaly signals. Phase 3 adds a deterministic feature layer, a schema-validated AI decision layer, an independent risk gate, and a simulated paper-trading engine with position, outcome and journal records.

## Current status

- Development and PAPER operations are documented as staged, evidence-based checklists in [`docs/live-readiness.md`](docs/live-readiness.md); this repository is **not live-ready**, and LIVE mode remains rejected.
- Security boundaries and known limitations are in [`docs/security.md`](docs/security.md); local startup, readiness, controls, shutdown, and recovery guidance are in [`docs/operations.md`](docs/operations.md).
- Foundation, market intelligence, decision/risk/PAPER trading, connected frontend views, fail-closed operator sessions, Telegram controls, and the opt-in PAPER scheduler are implemented and locally tested. Phase 5 external deployment checks remain unverified.
- The scanner only prioritizes market-data candidates. Market ranking is not a trade signal.
- The AI decision layer proposes `BUY`, `WAIT`, `REJECT` or `EXIT`. The independent risk engine decides whether a `BUY` is permitted and can reject it; the AI cannot override the risk engine.
- Paper execution is simulated only. The system still has no wallet signing, no transaction broadcasting, no real order placement and no live trading.
- `LIVE` remains rejected by configuration. The default mode is `PAPER`. Operational `OFF` refuses new scans, evaluation cycles and paper entries; monitoring and trusted-price management of already-open paper positions remain available.
- Every route that changes server state requires the operator credential `TRYN_CONTROL_TOKEN`. Without a configured token they are disabled (`503 control_disabled`); with one, a missing or wrong token is `401 unauthorized`. Read-only routes stay public.
- The scanning and paper-trading workflow is controlled by a persisted operational state (`GET /api/system/mode`, `POST /api/system/mode`). A new installation starts `OFF`; OFF starts no new discovery scan and no new evaluation cycle, so no new paper position can be opened. Already-open paper positions stay open and fully accounted for. It is not the kill switch, and turning it ON never bypasses the risk gate or enables LIVE.
- Paper exits can only happen at a server-side trusted price. A price supplied by an API caller is ignored, and a missing or stale price fails the close instead of closing at a made-up value.
- Simulated paper capital is tracked as a local accounting number with a ledger. It is not real money and implies no custody, wallet or settlement.
- The existing TRAVIS SCOTT visual identity is preserved. Selected control and data views are connected to backend APIs; the live market-watch presentation and home account/activity mock tiles remain simulated.

## Install and run

Requires Node.js 22 or newer.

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

Continuous integration (`.github/workflows/ci.yml`) installs with `npm ci` and runs `npm test` for every push, pull request and manual dispatch on Node.js 22 and 24. It uses no repository secret or external service.

Tests use deterministic provider mocks and need no API keys or network access. The Phase 3 suite covers features, decision schema validation, provider failures, every risk limit, paper fills, position lifecycle, outcomes and the HTTP API.

## Configuration

Copy `.env.example` to `.env`. `.env` and other `.env.*` files are ignored by Git; `.env.example` is intentionally tracked.

`docs/configuration.md` is the complete reference: every environment variable with its default, which service each one belongs to, the operator-control contract, and the free-tier status of every provider. Runtime providers are chosen to allow a zero-cost local setup: the default decision provider is deterministic and offline, and market discovery needs no key. No production hosting provider has been selected or verified; review [`docs/phase7-hosting-decision.md`](docs/phase7-hosting-decision.md) for provider-neutral runtime and persistence requirements. Historical Railway setup and diagnostic material is preserved under [`archive/railway/`](archive/railway/).

`.env.example` is a partial template that predates Phase 3; `docs/configuration.md` is the authoritative and complete list, and the backend runs on its documented defaults when a variable is absent. Add secrets through the environment (Freebuff: Settings → Environment), not to that file.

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

## Operations and readiness

`docs/operations.md` explains local startup, side-effect-free health/readiness checks, authorized PAPER controls, graceful shutdown, and database recovery boundaries. `docs/security.md` records the current authorization, session, Telegram, provider, logging, and secret-handling boundaries. `docs/live-readiness.md` separates development, PAPER evaluation, and any future controlled live-evaluation proposal; its current status is **not live-ready**. The Oracle deployment material in `docs/deployment.md` remains proposal-only and does not authorize hosting or deployment.

## API and service interfaces

Market intelligence:

- `GET /api/health` — backend health.
- `GET /api/status` — safe system status; LIVE remains disabled.
- `GET /api/market/status` — market provider availability without credentials.
- `POST /api/scan` — manually run a bounded discovery scan. Operator credential required.
- `GET /api/market/candidates` — most recent scan result, including filter reasons, rankings, freshness, and warnings.
- `GET /api/market/snapshots/:tokenAddress` — recent normalized snapshots for a validated Solana address.

Decisions, risk and paper trading:

- `GET /api/intelligence/status` — mode, provider, risk limits, kill-switch state, open paper positions and exposure.
- `POST /api/intelligence/evaluate` — evaluate up to 20 candidates from the most recent scan through features, AI decision, risk gate and paper execution (default 3). Operator credential required.
- `GET /api/intelligence/decisions` — recent AI decisions and risk decisions with their reasons and limits.
- `GET /api/paper/positions` — open and recent simulated positions.
- `GET /api/paper/positions/:positionId/outcomes` — recorded outcome checkpoints for a position.
- `POST /api/paper/positions/:positionId/close` — close a simulated position at a server-side trusted price. Any `priceUsd` in the request body is ignored; `503 price_unavailable` means no usable trusted observation exists. Operator credential required.
- `POST /api/paper/monitor` — run one bounded monitoring cycle: mark open positions with trusted observations, enforce stop-loss and take-profit, and record outcome checkpoints. It never starts a market-discovery scan. Operator credential required.
- `GET /api/paper/journal` — append-only journal of features, decisions, risk outcomes, blocked attempts, fills, lifecycles and kill-switch changes.
- `POST /api/control/kill-switch` — engage or release the kill switch. Both directions require the operator credential. Operator credential required.

System state and operator session:

- `GET /api/system/mode` — public, read-only operational state: the current mode (`ON`, `OFF`, `UNKNOWN` when the persisted state cannot be verified, or `UNMANAGED` when the instance carries no store), `available`/`verified`, when and how it last changed, the semantics of that state, the resolved `controlGate` decision, the authentication contract and the last five audit entries. It never contains a credential.
- `POST /api/system/mode` — set the state to `ON` or `OFF` (`{ "mode": "ON" }`). Operator credential required; anything else is `400 invalid_mode` with `allowed: ["ON", "OFF"]`.
- `POST /api/scan` and `POST /api/intelligence/evaluate` answer `409 system_off` while the state is a verified `OFF`, and `503 operational_state_unavailable` when the state is missing, unreadable or malformed. Neither answer reaches a market provider.
- `GET /api/auth/session` — whether the caller currently holds a live operator session.
- `POST /api/auth/session` — exchange the operator credential for an `HttpOnly`, `SameSite=Strict` session cookie (plus `Secure` over TLS) and the CSRF value the browser must echo in `x-tryn-csrf`. The credential arrives in the request body and is never stored or echoed.
- `DELETE /api/auth/session` — end the session and clear the cookie.
- The backend serves the existing TRAVIS SCOTT assets same-origin from an explicit allowlist (`TRYN_SERVE_FRONTEND=false` disables it), so `.env`, the SQLite database and the backend sources are never reachable over HTTP.

The same functionality is available to later backend phases through `createMarketIntelligence()` in `backend/market` and `createIntelligencePipeline()` in `backend/intelligence`. The scanner coalesces concurrent runs; subsequent calls can create new snapshots when provider data has refreshed.

### Operator control boundary

Every state-changing route is behind one operator credential, loaded from a private file outside the repository (`~/.config/tryn/operator-token`, or the absolute path in `TRYN_CONTROL_TOKEN_FILE`) or, for compatibility, from `TRYN_CONTROL_TOKEN`; a non-empty environment value takes precedence. The credential is sent in the `x-tryn-control-token` header (or exchanged for a browser session):

- Not configured server-side: the route is disabled with `503 control_disabled`. An unauthenticated destructive surface never exists just because the environment is incomplete.
- Configured, but the header is missing or wrong: `401 unauthorized`, recorded in the journal (never with the presented value).
- Configured and correct: the route behaves exactly as documented above.

The check runs before body validation and before the evaluate rate/concurrency guard, so an anonymous caller cannot probe the accepted range or occupy a bounded-resource window. `GET /api/intelligence/status` publishes the header name, the protected-route list and `failClosed: true` — never the value. Read-only routes stay public so the frontend can render state without a credential.

This is a single shared credential with no per-operator identity, and Phase 4 component 1 adds a browser path to that same authority rather than a second credential. The operator types the credential once into the control panel; the server compares it in constant time and answers with an `HttpOnly`, `SameSite=Strict` session cookie (plus `Secure` over TLS) and a CSRF value that the browser echoes in the `x-tryn-csrf` header on state-changing requests. Only SHA-256 digests of the session and CSRF values are persisted, so reading the database cannot replay a session, and failed logins are throttled with `429 too_many_attempts`. The credential is never sent to, stored by, or embedded in the browser; there is no default password and no fallback credential, and hiding a button is never the authorization mechanism. Per-operator identity and role scoping are still to come.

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
- A configured credential enables every state-changing route (`/api/scan`, `/api/intelligence/evaluate`, `/api/paper/monitor`, `/api/paper/positions/:id/close`, `/api/control/kill-switch`, `/api/system/mode`). Without one they all answer `503 control_disabled`, so no unauthenticated destructive control exists, and `/api/auth/session` cannot issue a browser session. Provision it with `node backend/auth/operator-credential.js bootstrap` (hidden input, atomic, private permissions) or the `TRYN_CONTROL_TOKEN` environment variable. It is not a provider credential and costs nothing. See `docs/wispbyte-deployment.md`.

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

## Phase 4 operational state (component 1)

The home-page power button is no longer local browser state. `GET /api/system/mode` returns the persisted state and `POST /api/system/mode` changes it. The frontend renders the state the server reports, shows a pending state while saving, updates the displayed state only after the server confirms, keeps the last confirmed state when a request fails, and reveals an operator-key form on `401`/`403`.

- The state is persisted in SQLite (`system_metadata`, key `operational_state`) by migration `0006-phase4-operational-state`. A new or unrecorded installation starts `OFF`, and a persisted `ON` is reset to a verified `OFF` (audited as `restart_reset`) at every process start so a restart never resumes activity automatically.
- ON means only that the scanning and paper-trading workflow may run. OFF prevents new discovery scans and new evaluation cycles, so no new paper position can be opened. OFF does not close, erase or re-price an already-open paper position: open positions stay open and fully accounted for, and monitoring or closing them at a trusted price remains available.
- OFF is not the kill switch. The risk gate and the kill switch stay independent authorities and are never bypassed by turning the state ON. `LIVE` remains rejected by configuration.
- Every authorized change appends an audit row to `operational_state_events` with the previous mode, the new mode, actor, source, reason and timestamp. No credential is recorded.
- If the persisted value cannot be read or parsed, the state reports `OFF` with a `stateError`: the read fails closed.
- `TRYN_SESSION_TTL_MS` (28800000 = 8 hours, bounds 60000 to 30 days), `TRYN_LOGIN_MAX_ATTEMPTS` (10) and `TRYN_LOGIN_ATTEMPT_WINDOW_MS` (300000) configure the browser session, and `TRYN_SERVE_FRONTEND` (true) controls same-origin asset serving. `TRYN_API_PORT` now falls back to the platform-provided `PORT`, then `4100`.

## Phase 4 security fix 1 — the operational gate fails closed

An instance that cannot *verify* its operational state must not run new work. `createOperationalGate()` in `backend/system/operational-state.js` is the single place that decision is made, and the HTTP routes and the orchestration path both use it, so they can never disagree:

- `ON` (verified) permits new scans and evaluation cycles. The risk gate and the kill switch still decide every individual action.
- `OFF` (verified) refuses new work with `409 system_off`.
- Anything else — no store, a store whose read throws, a malformed value or a missing row — refuses new work with `503 operational_state_unavailable`. It is never read as `ON`, never silently initialised, and never published as a verified `OFF`: `GET /api/system/mode` reports `mode: 'UNKNOWN'` with `available: false`/`verified: false`.

The gate is applied at four points, so no path can bypass it: the operator gate first (authentication is never relaxed by an unknown state), then the route gate on `POST /api/scan` and `POST /api/intelligence/evaluate`, then `evaluateLatestScan`/`evaluateCandidate` (a direct in-process call is refused before any candidate, decision or risk assessment), and finally the entry branch itself, which refuses the simulated buy as the last line of defence. Monitoring and the trusted-price close stay available, so an existing paper position keeps its accounting and can still be marked, stopped out or closed — the gate stops new exposure, it never erases, re-prices or fabricates an outcome.

A new installation is a verified `OFF`: migration `0006` seeds the value, so the control has to be turned on deliberately by an authorized operator. A state that was never recorded is *not* a new installation — it is unverifiable, and it fails closed.

`allowUnverifiedOperationalState` is an explicit, construction-time opt-out for library and test contexts that deliberately run without a store. It is not a configuration key, it is never derived from the environment, and it is ignored when `nodeEnv` is `production`, so it cannot become a deployed execution bypass.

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
- `backend/system` — persisted operational state with its append-only audit trail (`operational-state.js`).
- `backend/auth` — server-managed operator sessions with CSRF, TTL and a login throttle (`sessions.js`).
- `backend/frontend` — explicit asset allowlist for same-origin serving of the TRAVIS SCOTT pages.
- `backend/db` — SQLite schema initialization (additive migrations).
- `backend/app.js` — health, status, system-state, session, market, decision, risk and paper API routes.
- `tests` — deterministic backend, market-intelligence and paper-trading tests.
- `scripts/smoke-phase3-hardening.js` — boots the API on a temporary SQLite database, exercises the Phase 3 routes and removes the database (`node scripts/smoke-phase3-hardening.js`; makes no external requests).
- Root HTML, CSS, and browser JavaScript files — preserved TRAVIS SCOTT frontend; `api-client.js` carries the session/state client used by the home page.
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
- The autonomous paper scheduler is opt-in and per process. Monitoring can be scheduled while OFF/unverified, but new scans and evaluations require verified ON; providers and trusted prices can still be unavailable. Scheduler jobs and in-flight work are not persisted for resume after process restart; inspect persisted rows and the read-only accounting reconciliation after an interrupted operation.
- Scheduler jobs and in-flight work are not persisted for resume after process restart; inspect persisted rows and the read-only accounting reconciliation after an interrupted operation.
- Operator control is a single shared credential with no per-operator identity, scoping, rotation or lockout. Anyone holding the token has full control authority; Phase 4 replaces this with real identity.
- The operator gate, like the evaluate guard, is per process and in memory: it protects one instance, and a refused attempt is journaled only when a pipeline (and therefore a journal) is available.
- Operator control is still one shared credential, now with a browser session in front of it: there is no per-operator identity, scoping or rotation, and a session carries exactly the same authority as the credential itself.
- The login throttle and the session cleanup are per process and in memory, so they bound one instance rather than a fleet.
- The operational gate fails closed (Phase 4 security fix 1). An instance that cannot verify its state — no store, an unreadable store, a malformed value or a missing row — refuses new scans, new evaluation cycles and new paper entries with `503 operational_state_unavailable` and never reports itself as safely `OFF` or as `ON`. The server entrypoint always injects the store; `allowUnverifiedOperationalState` is an explicit, construction-time opt-out for library and test contexts only, is never read from the environment, and is ignored in production.
- OFF blocks new scans and new evaluation cycles by design while monitoring and closing an already-open paper position stay available, so an open position can still be marked, stopped out or closed at a trusted price while the system is OFF.
- The home signals section shows stored history, not a live feed: it re-reads the persisted records when the page loads and when REFRESH is pressed, and it does not poll.
- A persisted `decision_records` row carries no token symbol (`token_address`, `pair_address` and the decision are what the pipeline stores), so a signal row shows the mint and never guesses a symbol from another table.
- The risk assessment on a signal row is the newest recorded `risk_decisions` verdict for that mint, because the two tables share no evaluation id; a record whose mint has no recorded verdict shows `NOT RECORDED` rather than a favourable default.
- The Positions page lists the most recent positions (at most 10 are read and 10 are rendered), so a longer paper-trading history beyond that window is not shown; the endpoint itself accepts a bounded `limit`.
- Position exposure on a card is the stored `size_usd` (the notional committed at entry). The backend publishes no separate per-position exposure figure: gross exposure exists only as an aggregate in `GET /api/status`, and the page does not derive one.
- No per-position return percentage is displayed. A `paper_positions` row does not persist one, and the recorded percentages live in the per-position outcome checkpoints, which the page uses only for the price chart.
- The chart needs at least two recorded points, so a position opened moments ago shows an explicit "no recorded price history yet" note instead of a line, and a checkpoint whose observation window has not closed is never plotted.

## Phase 6B autonomous paper scheduler

The backend scheduler reuses the existing market scanner, trusted-price position monitor, intelligence pipeline, queue-free evaluation guard, and risk-gated paper-entry path. It is disabled unless `TRYN_AUTONOMY_ENABLED=true`; enabling it schedules monitoring, scans and evaluations on independent bounded intervals. Defaults are 60 seconds for monitoring and 300 seconds each for scans and evaluations. Each interval must be an integer from 1,000 ms through 86,400,000 ms:

- `TRYN_AUTONOMY_ENABLED` (`false`): explicit opt-in switch.
- `TRYN_AUTONOMY_MONITOR_INTERVAL_MS` (`60000`): bounded open-position monitoring cadence.
- `TRYN_AUTONOMY_SCAN_INTERVAL_MS` (`300000`): bounded market scan cadence.
- `TRYN_AUTONOMY_EVALUATE_INTERVAL_MS` (`300000`): bounded evaluation cadence.

Monitoring may proceed while operational state is OFF or unverifiable; the existing pipeline uses only trusted/fresh observations and never fabricates prices. Scans and evaluations require a verified ON at scheduler entry, the pipeline repeats its own gate, and the independent risk engine and kill switch remain authoritative. An evaluation consumes only a valid, completed scan produced by the scheduler, and refuses it if a newer scan superseded it. Failures are sanitized and isolated per task, without retries or queues. Shutdown clears timers, prevents new cycles and drains active work under the existing 10-second shutdown bound; a drain timeout fails shutdown and keeps SQLite open. No live execution path is added.

## Phase 4 handoff

Component 3 of Phase 4 (branch `feat/phase4-positions`) connects the existing Positions page to the persisted paper-trading positions through the already-verified read-only endpoints `GET /api/paper/positions` and `GET /api/paper/positions/:id/outcomes`. Every card is one persisted `paper_positions` row: the stored mint and symbol, the stored status (OPEN vs CLOSED from the record itself), entry price, quantity, the committed notional (`size_usd`), the marked or exit price, the entry fee, the backend's own unrealized P&L for open rows and realized P&L plus exit reason for closed rows, and the opened/closed/updated timestamps. Nothing is recomputed or substituted, an absent value is rendered as `—` rather than as zero, simulated P&L is labelled `· PAPER` on every card, the price chart is drawn only from recorded outcome checkpoints (entry fill plus checkpoints with a real observation), an empty result shows the empty state, a failed read is an error state and never a mock position (the mock `positions` section was removed), and refreshing merges by position id so no row is duplicated. The existing design, navigation, header and card layout are preserved; the page is read-only and starts no scan, evaluation, provider call, open, close or mark-to-market.

Component 2 of Phase 4 (branch `feat/phase4-home-signals`) adds the INTELLIGENCE SIGNALS section to the existing home page and fills it from the already-verified read-only endpoint `GET /api/intelligence/decisions`, which returns the persisted `decision_records` and `risk_decisions` rows. One row is rendered per persisted decision record (`id`, `tokenAddress`, `decision`, `confidence`, `rationale`, `provider`, `model`, `createdAt`) with the newest recorded risk verdict for the same mint (`allowed`, `executable`, `failClosed`, `reasons`). Absent fields stay absent, the risk words shown are the recorded flags themselves, an empty result is distinguished from an unreadable backend, a malformed body is a third state, and no scan, evaluation, AI provider call or paper entry is triggered by reading the page. The section also states whether new signals can be generated, so stored history is never mistaken for live activity while OFF or while the operational state is unverified. No page, navigation entry, dependency, credential or paid service was added.

Phase 4 connects selected TRAVIS SCOTT pages to persisted read-only backend views and adds the persisted operational state, server-managed operator sessions, and same-origin asset serving. Phase 5 adds the allowlisted Telegram bot and read-only Mini App sessions. Phase 6 adds the opt-in PAPER scheduler, durable autonomy pause, Telegram operational controls, and read-only accounting reconciliation. Per-operator identity, role scoping, and credential rotation remain limitations. The risk engine remains the decision authority; no phase enables LIVE mode.

## Phase 5 — Telegram bot (component 1; read and operational controls)

The initial `feat/phase5-telegram-readonly` implementation was read-only and fail-closed. Batch 2 adds five allowlisted private-chat controls alongside those reads: `/on`, `/off`, `/pause`, `/resume`, and `/stop`.

- **Startup is fail-closed.** The bot is inert unless all three are configured: `TRYN_TELEGRAM_DRIVER=polling`, `TELEGRAM_BOT_TOKEN` (server-side secret; never printed, never echoed into an error), and `TRYN_TELEGRAM_CHAT_IDS` (comma-separated numeric chat ids). A missing allowlist reports `operator_allowlist_missing` and nothing listens — there is no fallback identity and the reason string carries no value.
- **Allowlisted controls only.** `/on` and `/off` use persisted operational state; `/pause` and `/resume` operate a separate persisted autonomy pause; `/stop` uses the same durable emergency kill switch as the risk engine. `/resume` never releases the kill switch. Every accepted or failed operation journals actor, action, timestamp and outcome; unauthorized chats and groups cannot mutate state. No control signs, broadcasts, or directly opens/closes a position.
- **Real data only.** Read commands use the already-verified operational, pipeline, position, journal and wallet accessors. Empty or unavailable sources are reported honestly; bot credentials are not included in messages or journal payloads.
- **Event notifications are not implemented.** Commands remain request-driven and the bot sends no unsolicited messages; no event delivery or notification reliability is claimed.
- **Backend independence.** Polling is one cycle at a time, every transport failure is absorbed with bounded backoff (cap 30s) and never escalates, so `Telegram` can be down or misconfigured without affecting the analysis or monitoring cycle.

Runtime keys: `TRYN_TELEGRAM_DRIVER` (default `off`), `TRYN_TELEGRAM_CHAT_IDS` (private operator chat-id allowlist; required when the driver is `polling`), and `TELEGRAM_BOT_TOKEN` (secret). Use `/scheduler` to inspect persistent job/recovery status. No dependency was added; the Bot API client uses a bounded `fetch` wrapper. Existing command, single-flight polling and shutdown behavior are covered by deterministic fake-transport tests; a real Telegram account has not been connected.

## Phase 6 — PAPER lifecycle validation, reconciliation and Telegram controls

Batch 2 adds `tests/phase3-lifecycle-reconciliation.test.js`, which drives the real scanner, decision pipeline, risk engine, position manager, trusted price observations, monitor and close services against migrated in-memory SQLite. It also adds `backend/paper/reconciliation.js` and `pipeline.reconcileAccounting()` as a read-only diagnostic. Reconciliation checks position/fill/ledger/journal references, quantities, simulated flags, cash balance and realized P&L against the persisted account semantics; schema-level unsupported fill-to-decision ids are reported explicitly. No reconciliation check repairs data.

Migration `0008-phase6-telegram-controls` seeds a durable autonomy pause in the safe state. `/on` changes only operational PAPER permission, `/off` blocks new scans/evaluations, `/pause` persists an autonomy-only pause, `/resume` requires verified operational ON, PAPER mode, verified risk persistence and a released kill switch, and `/stop` requires a successful durable kill-switch write. `/on` never auto-resumes autonomy. Polling remains explicit opt-in and single-flight. Migration `0010-phase6-scheduler-jobs` records scheduled monitor/scan/evaluate runs; on startup any abandoned `running` task is marked `interrupted` and is never automatically replayed. `/scheduler` exposes bounded recent status.

## Knowledge library

A bounded knowledge-ingestion module lives in `backend/knowledge/`. It stores sources, documents and breaking-news items in SQLite with an FTS5 index over `title` and `content_md`. Migrations are additive and idempotent (`0014-knowledge-library`).

- Source registry: versioned JSON at `config/knowledge-sources.json` (and `backend/config/knowledge-sources.json`), types `rss | github_releases | status_page | docs_page`.
- Change detection runs before scraping: RSS/Atom parsing, ETag / If-Modified-Since, GitHub releases feeds, content hashing. Full content is fetched only for new or changed items.
- Firecrawl client is a thin `fetch` wrapper (no SDK): `FIRECRAWL_API_KEY` is never logged; monthly credit counter persisted in `system_metadata` with hard cap `FIRECRAWL_MONTHLY_CREDIT_CAP` (default 800). At the cap it falls back to plain fetch + HTML-to-markdown and surfaces the state in `/fresh`. Max pages per run is bounded by `KNOWLEDGE_MAX_PAGES_PER_RUN` (default 20).
- Web content is treated as data: HTML comments, hidden elements and zero-width characters are stripped before storage; provenance (source, URL, fetched_at, content_hash) is stored. Retrieved text is wrapped in explicit delimiters and cited; it is never used as system/developer instructions.
- Breaking news is classified by keyword rules, deduped by content hash, and alerted (informational only, no trade signals) to `KNOWLEDGE_ALERT_CHAT_ID`.
- Commands: `/ask <question>` (deferred response, FTS5 search, answer with top sources), `/fresh` (last fetch per source + credits), `/sources` (configured sources).
- Ingestion runs separately: `npm run ingest`. Choice: a separate one-shot entrypoint triggered by the host scheduler (cron/systemd timer), not an in-process timer, because the TRYN runtime is a single long-lived process and keeping ingestion out-of-process avoids coupling it to the trading process. An in-process timer remains optional via `KNOWLEDGE_INGEST_INTERVAL_MS` if desired.

## Phase 5 — Mini App initData validation and read-only sessions (component 2)

Branch `feat/phase5-miniapp-auth` adds `backend/telegram/miniapp-auth.js`, a pure, fail-closed
validator for Telegram Mini App `initData` implementing Telegram's official HMAC-SHA-256 algorithm
exactly (decoded pairs, `hash` excluded, sorted data-check string, `WebAppData` HMAC key,
`crypto.timingSafeEqual` after strict hash format/length validation), with a configurable freshness
window (default 10 minutes, our policy — Telegram mandates no specific age) and a documented 60-second
clock-skew allowance. Duplicate fields are rejected outright, every failure is a safe result with no
secret material, and only the verified numeric user id is exposed after signature and freshness both
succeed. Nothing is logged and nothing but `node:crypto` is used.

Branch `feat/phase5-miniapp-session` adds `POST /api/telegram/session` and
`backend/telegram/miniapp-session.js`: a short-lived, read-only Mini App session issued only after
successful initData verification and an allowlist match on the verified user id. The opaque bearer
token (256 bits, returned exactly once) is stored as a SHA-256 digest only in `miniapp_sessions`
(migration `0007-phase5-miniapp-sessions`); the lifetime is bounded and configurable
(`TRYN_MINIAPP_SESSION_TTL_MS`, default 15 minutes), the exchange is rate limited by the standard
request guard, and wrong signature, stale data and non-allowlisted identities all receive one
generic `401 miniapp_session_denied`. The Mini App session is never operator authority: it cannot
satisfy `requireOperator`, the operator token, browser operator sessions or CSRF, and no existing
gate, Mini App read endpoint or dashboard behavior changed.
