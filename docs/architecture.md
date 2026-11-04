# TRYN Architecture

## Boundaries

TRYN's backend is a Node.js 22+ Express application using SQLite through `better-sqlite3`. The existing TRAVIS SCOTT frontend remains vanilla HTML/CSS/JavaScript and is served same-origin from an explicit asset allowlist. Connected control and data views consume backend records; the market-watch presentation and selected home dashboard tiles remain simulated. Operational state, operator sessions, Telegram controls and scheduler activity are server-authoritative; browser state is not execution authority.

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

## Phase 2 API and service interface

- `POST /api/scan` manually invokes the scanner.
- `GET /api/market/candidates` reads the most recent in-memory scan result.
- `GET /api/market/snapshots/:tokenAddress` reads persisted normalized history.
- `GET /api/market/status` reports whether market services and optional Helius enrichment are configured.

`createMarketIntelligence({ config, db })` exposes the same `scan`, `getLatestScan`, `scanner`, `snapshots`, and provider-availability interfaces to backend modules. The Phase 3 consumer should use this normalized contract rather than parsing provider payloads.

The scan route is not authenticated in Phase 2. It is bounded and non-trading, but deployments should keep it behind trusted access until a later phase establishes an authorization boundary.

## Phase 3 decision, risk and paper-trading pipeline

```text
normalized candidate (Phase 2)
  -> deterministic feature vector (no invented values)
  -> AI decision proposal (BUY / WAIT / REJECT / EXIT, schema validated)
  -> independent risk gate (may reject the proposal)
  -> simulated paper fill (slippage + fees, no transaction)
  -> paper position lifecycle
  -> outcome checkpoints (1 / 5 / 15 / 30 / 60 minutes)
  -> append-only trade journal
```

`createIntelligencePipeline({ config, db, marketIntelligence })` in `backend/intelligence` wires the stages together. It is the only Phase 3 entry point; every stage can also be used independently in tests.

### Feature layer

`backend/intelligence/features.js` converts a normalized candidate into an explicit feature vector (liquidity, volumes, transaction activity, buy ratio, price changes, age, market cap and valuation ratio, freshness, completeness, anomaly penalty, market score). Missing provider data stays `null` and is listed in `missingFeatures`; the layer never substitutes defaults for unknown metrics. Freshness is recomputed from the observation timestamp so stale input is visible even when the provider claimed a fresh cache state.

### AI decision boundary

`backend/intelligence/providers.js` defines the model boundary. Two providers ship:

- `createHeuristicProvider` — deterministic, offline and explainable. It derives BUY/WAIT/REJECT/EXIT from observable features and returns the factor values it used. It makes no accuracy or profitability claim.
- `createHttpDecisionProvider` — provider-agnostic HTTP client with an injectable `fetch`, request timeout, and credentials supplied only through configuration. A missing URL or fetch implementation means the provider is disabled rather than silently substituted.

`createDecisionService` validates every response with `backend/intelligence/decision-schema.js`. A schema violation, timeout, HTTP error, malformed JSON or disabled provider yields a non-executable `WAIT` with `fallback: true` and the error codes recorded; malformed model output can never become an execution instruction. A `BUY` must carry entry, stop, at least one target above entry, and a position size before it is considered valid.

### Risk boundary

`backend/risk/engine.js` is independent of the AI. It evaluates each proposal against configurable limits and fails closed: `OFF` mode, an invalid decision, stale data, unknown freshness, a critical anomaly, insufficient confidence, an oversized position, illiquid markets, exhausted position or exposure budgets, daily or per-trade loss limits, excessive slippage, an active loss cooldown, duplicate signals and the kill switch all produce `allowed: false`. The engine returns the full check list plus machine-readable reasons, and it exposes no path for a model to override a rejection. `WAIT` and `REJECT` are allowed but never executable; `EXIT` reduces exposure and only needs the mode and kill-switch checks.

### Paper execution and positions

`backend/paper/execution.js` models fills deterministically: a configurable base spread plus size-dependent pool impact, capped by the market risk ceiling, plus a fee in basis points. Quoted slippage above `maxSlippageBps` rejects the fill instead of assuming a favourable price. `backend/paper/positions.js` persists positions and fills, marks to market, and records realized and unrealized P&L, exposure and daily realized loss. Every row is marked as simulated; there is no signing, broadcasting or wallet access anywhere on this path.

### Outcomes and journal

`backend/paper/outcomes.js` plans the 1/5/15/30/60-minute checkpoints. A checkpoint that is not yet due is `not_due`; a due checkpoint without an observation inside its window is `data_unavailable` with a null price and return. Nothing is fabricated.

Returns are published under explicit names: `grossReturnPct` (price move from the slippage-inclusive entry fill, fees excluded), `netReturnPct` (the simulated round trip after the exit fee and exit slippage against the fully loaded entry cost) and `returnPct` as an alias of gross. Net is reported as `null` with a `netUnavailableReason` — never as zero — when the quantity, cost basis, exit model or required pool depth is unavailable. Each checkpoint owns the observation window `[dueAt, windowClosesAt]`, where the grace is `min(intervalMinutes, TRYN_PAPER_OUTCOME_MAX_GRACE_MS)`, so a 1-minute checkpoint cannot be satisfied by a price 30 minutes late. `backend/paper/journal.js` is append-only and records features, AI decisions, risk decisions, fills, position lifecycle events and outcomes, validated against a fixed stage list.

### Phase 3 storage

Phase 3 adds `decision_records`, `risk_decisions`, `paper_positions`, `paper_fills`, `paper_position_outcomes` and `trade_journal`. Migrations are additive: no Phase 1 or Phase 2 table is altered or dropped, and `schema_version` advances to `3`.

### Trusted pricing invariant (remediation)

Every exit, mark-to-market value and outcome checkpoint resolves its price through
`createPriceSource` in `backend/paper/price-source.js`, which merges recorded observations, the
latest market scan and persisted Phase 2 snapshots, then validates price, token identity,
timestamp and freshness. `createPositionManager` refuses to close or mark without a validated
observation (`price_validation_unavailable`), so a caller — including an HTTP route — cannot
introduce a price. `POST /api/paper/positions/:positionId/close` ignores any client `priceUsd`
and answers `503 price_unavailable` when nothing usable exists.

### Atomic paper operations (remediation)

Opening a position commits its position row, entry fill, account debit and audit writes in one
`db.transaction`, and closing commits a `status = 'open'`-guarded update, the exit fill, the
account credit and the journal entries in another. A changed-row check aborts the close when the
row is no longer open, so competing closes cannot both record a sell fill.

### Exit pool impact and the risk-gate boundary (hardening)

Exit legs are modelled, not assumed free. `createPositionManager` charges pool impact from the
depth carried by the trusted observation, and when that depth is unknown it adds
`TRYN_PAPER_UNKNOWN_DEPTH_FALLBACK_BPS` to the base spread — or rejects the exit with
`exit_liquidity_unavailable` when `TRYN_PAPER_REQUIRE_EXIT_LIQUIDITY` is set. A quote above the
risk ceiling rejects the fill and leaves the position open.

The manager can only open a position through a risk gate: without one it returns
`risk_gate_unavailable`, and when the gate does not return an executable assessment it returns
`risk_rejected`, before any fill, position row or account debit exists. The pipeline builds the
gate from the risk engine and the manager's own portfolio, and exports a frozen read-only view
of positions plus a read-only account facade, so an exported handle exposes neither
`openPosition`/`closePosition` nor `debit`/`credit`.

`normalizeDecision` requires a policy-valid `timeframeMinutes` (`1, 5, 15, 30, 60, 240, 1440`)
on every executable decision; a response that omits it, or carries a malformed, zero, negative or
out-of-policy value, is reported as `missing_timeframe`/`invalid_timeframe` and downgraded to a
non-executable `WAIT` fallback by `createDecisionService`.

### Monitoring, stops and outcomes (remediation)

`monitorOpenPositions` runs one bounded cycle over at most `TRYN_PAPER_MAX_POSITIONS_PER_CYCLE`
open positions: it resolves a trusted price, marks the position, records the 1/5/15/30/60-minute
checkpoints from real observations, and closes on a stop or the configured take-profit target.
There is no internal timer and no discovery scan is triggered, so a caller decides when work
happens and how much. A checkpoint without an observation is `data_unavailable` and is upgraded
by a later valid observation inside its window.

### Simulated account, durable risk state and migrations (remediation)

`backend/paper/account.js` keeps a persisted simulated balance with an append-only ledger; the
risk gate also checks available cash and an optional reserve, and the position manager rejects an
overspend even if the gate were bypassed.

Risk state (`backend/risk/state-store.js`) persists duplicate-signal registrations, the loss
cooldown timestamp and the kill-switch state, and `createRiskEngine` hydrates them on startup;
if that state cannot be read the engine fails closed with the kill switch engaged. Duplicate
signals are registered only for an actionable entry that was actually permitted, so a `WAIT` or
`REJECT` never consumes the window.

`backend/db/index.js` applies ordered migrations recorded in `schema_migrations`, each inside its
own transaction. A failing migration rolls back, aborts the run and leaves `schema_version`
untouched, and re-running initialization on an existing database replays only missing ids. A
migration statement may be a function receiving the connection, which is how the hardening
migration adds columns idempotently on a database that already carries them (SQLite has no
`ADD COLUMN IF NOT EXISTS`).

### Phase 3 API

`GET /api/intelligence/status`, `POST /api/intelligence/evaluate`, `GET /api/intelligence/decisions`, `GET /api/paper/positions`, `GET /api/paper/positions/:id/outcomes`, `POST /api/paper/positions/:id/close` and `GET /api/paper/journal`. Evaluation is bounded to 20 candidates per request, closes only simulated positions, and reports `liveTradingEnabled: false` everywhere.

### Operator control boundary (remediation)

Every state-changing route sits behind one operator gate in `backend/app.js`: `POST /api/scan`,
`POST /api/intelligence/evaluate`, `POST /api/paper/monitor`,
`POST /api/paper/positions/:positionId/close`, `POST /api/control/kill-switch` and
`POST /api/system/mode`. It is fail-closed: with no credential configured the route answers `503
control_disabled`, and
with one configured a missing or wrong `x-tryn-control-token` header answers `401 unauthorized`
and is journaled without the presented value. The comparison is constant-time and refuses a
length mismatch before comparing. The gate runs before body validation and before the evaluate
rate/concurrency guard, so an anonymous caller cannot probe the accepted limits or consume a
bounded-resource window. Read-only routes remain public for the frontend, and
`GET /api/intelligence/status` publishes the header name, the protected route list and
`failClosed: true` — never the credential. This is a single shared credential by design; Phase 4
adds per-operator identity and scoping on top of the same gate.

### Persistent operational state and operator sessions (Phase 4, component 1)

`backend/system/operational-state.js` owns the answer to "is TRYN operational?". The value lives in
`system_metadata` under `operational_state` and each change appends a row to
`operational_state_events` (previous mode, new mode, actor, source, reason, timestamp) inside one
transaction; migration `0006-phase4-operational-state` creates the audit table and the session
table. Migration seeding is idempotent, so a new or unrecorded installation starts `OFF`. A
persisted `ON` is downgraded to a verified `OFF` by `startServer()` at every process start and the
reset is audited (`source: startup`, `reason: restart_reset`), so a restart cannot silently resume
activity; the operator must enable the system again. The read path fails closed: an unreadable or
unparseable value, and a value that was never recorded at all, are *unverifiable* — reported as
`mode: 'UNKNOWN'` with `available: false`, never as a verified `OFF` and never as `ON`.

`createOperationalGate()` resolves the state to exactly one of `on`, `off` or `unavailable`, and
both the routes and the orchestration path call it, so the two can never disagree. A verified `ON`
permits new work (the risk gate and the kill switch still decide every action); a verified `OFF`
refuses with `409 system_off`; anything unverifiable refuses with `503
operational_state_unavailable`. The gate is enforced at four points, so no orchestration path can
open new exposure: the operator gate runs first (an unknown state never relaxes authentication),
then the route gate on `POST /api/scan` and `POST /api/intelligence/evaluate`, then
`evaluateLatestScan`/`evaluateCandidate` (a direct in-process call is refused before any candidate,
decision or risk assessment), and finally the entry branch of the pipeline, which refuses the
simulated buy as a last line of defence. Unverifiable is flatten-only, like `OFF`: monitoring and
the close route stay available so an open position can still be marked, stopped out or closed at a
trusted price, and nothing is closed, erased or re-priced by the state change itself.

The state is injected by `startServer()`. A pipeline or app built without it is unmanaged and
fails closed rather than continuing; the only way to run without a store is the explicit,
construction-time `allowUnverifiedOperationalState` opt-out that the library/test harnesses use. It
is not a configuration key, it is never read from the environment and it is ignored in production.

`backend/auth/sessions.js` is the browser path to the same operator authority. `POST
/api/auth/session` compares the operator credential in constant time and issues a random session
value in an `HttpOnly`, `SameSite=Strict` cookie (`Secure` when the request is HTTPS), returning a
CSRF value the browser echoes in `x-tryn-csrf` on state-changing requests. Only SHA-256 digests of
the session and CSRF values are stored, so a database read cannot replay a session; expired or
revoked rows are pruned, and failed attempts are throttled per process. The credential itself never
reaches the browser and there is no fallback credential: until a private credential file (see
`backend/auth/operator-credential.js`) or `TRYN_CONTROL_TOKEN` is configured, session creation
answers `503 control_disabled`. Rotation revokes existing sessions by changing the stored
credential fingerprint. `backend/frontend/assets.js` serves the existing
TRAVIS SCOTT pages same-origin from an explicit filename allowlist with no directory serving, so the
session cookie needs no cross-origin policy and `.env`, the SQLite database, the backend sources
and package files are never reachable over HTTP.

`POST /api/intelligence/evaluate` is guarded in order: the requested `limit` must be an integer
inside `[1, TRYN_API_EVALUATE_MAX_CANDIDATES]` (`400 invalid_limit`, never clamped); a queue-free
in-process guard bounds rate and concurrency (`429 rate_limited` / `429 concurrency_limited` with a
`Retry-After` header); and the pipeline stops after the wall-clock budget
(`504 evaluate_timeout` with the partial result). The endpoint reads the latest completed scan and
never triggers a discovery scan. The guard is per process and in memory, so it bounds one instance
rather than a fleet.

## Safety and deliberate exclusions

`LIVE` remains rejected by the system-mode validator, and no phase adds a route, provider or configuration path that can enable it. No phase adds wallet handling, private-key signing, transaction broadcasting, Jupiter/Jito execution, real order placement or live positions. Operational `OFF`/`ON`, persisted autonomy pause and the durable kill switch are distinct controls: turning operational state ON does not start disabled autonomy, clear its pause, release the risk kill switch or enable LIVE.

The Phase 4 frontend is connected selectively to persisted state, decision, paper position, trade journal and read-only wallet views; the existing vanilla design and remaining mock-driven presentation surfaces are retained. Operator authentication is a single shared token with an HttpOnly browser session and CSRF protection, not per-person identity or scoped roles. Telegram is opt-in polling: allowlisted private chats can read backend data and issue `/on`, `/off`, `/pause`, `/resume` and `/stop`; outbound notifications are not implemented. The Mini App validates Telegram `initData` server-side and receives a short-lived read-only token; it cannot authorize operator controls.

The Phase 6 scheduler is opt-in and process-local. It coordinates monitoring, scan and evaluation on bounded single-flight timers, requires a fresh scheduler scan before evaluation, checks persisted operational/autonomy/risk gates, and drains active tasks during shutdown. Migration `0010-phase6-scheduler-jobs` records bounded durable job outcomes; abandoned `running` jobs are marked `interrupted` on restart and are never automatically replayed. If recovery persistence is unavailable, enabled scheduler startup fails closed. PAPER lifecycle/accounting is simulated and reconciled read-only; provider, Telegram, HTTPS, durable-host storage and deployed backup/restore remain unverified until separately exercised.

Tests use deterministic fixtures and injected transports. The full local test suite, two real local HTTP/SQLite smoke scripts, and code-level checks do not prove external provider or Telegram connectivity, production ingress, durability across host failure, or suitability for real capital. See `docs/security.md`, `docs/operations.md`, `docs/live-readiness.md` and `docs/phase7-hosting-decision.md` for observed boundaries and deferred verification.
