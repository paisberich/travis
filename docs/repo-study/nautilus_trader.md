# NautilusTrader — `nautechsystems/nautilus_trader`

Study snapshot: commit `9a877b0` (2026-12-19), branch `develop`, version `v2.0.0rc12`
(`version.json`, Cargo version 0.71.0), shallow clone at `/tmp/repo-study/nautilus_trader`.
This repository is very large (about 201 MB and 5,905 files including 228 Markdown docs and 3,217
Rust files). I read selected docs and source components only. No dependency was installed and no
code was run.

## Purpose and maturity

- `README.md` presents NautilusTrader as a production-grade, Rust-native, asset-class-agnostic
  engine for multi-asset, multi-venue trading. The v2 line has a Rust core with a Python control
  plane through PyO3; `MIGRATION_V2.md` describes the transition, and the README says v1 receives
  only critical security backports on `develop_v1`.
- The README claims that the same strategy and execution-algorithm code can run in backtest and
  live systems, with explicit caveats for venue, transport, timing, persistence, external activity
  and reconciliation. It has a Soundness Pledge and extensive concept documentation.
- This is the most mature project in this study: a large Rust workspace, API stability concerns,
  adapter ecosystem, event-sourced order model and live reconciliation. It is also a release
  candidate (v2.0.0rc12), so APIs can still change.
- The repository is LGPL-3.0-only. This study extracts design concepts only; no code was copied.

## License

GNU Lesser General Public License v3.0 only (`LGPL-3.0-only`): `LICENSE` contains the LGPL v3
text, and `Cargo.toml` declares `license = "LGPL-3.0-only"`.
Factual reuse note: LGPL obligations apply when distributing the library, modified versions or
combined works (source availability, notices and relinking rights under the LGPL); concepts and
independent reimplementations do not carry the code's license. This is not legal advice.

## Architecture

| Component | Paths | Role |
| --- | --- | --- |
| Kernel and system | `crates/system/`, `crates/common/` | `NautilusKernel`, message bus, cache, clock, actor model, configuration, throttlers. |
| Domain model | `crates/model/` | Instruments, orders, events, accounts, positions, enums (`OrderStatus`, `TradingState`). |
| Data engine | `crates/data/` | Subscriptions, data routing, historical/live data clients. |
| Execution engine | `crates/execution/` | Order manager, execution engine, order emulator, matching engine, reconciliation, fill/fee/latency models. |
| Risk engine | `crates/risk/` (`src/engine/mod.rs`, `config.rs`, `sizing.rs`) | Pre-trade checks, rate limits, trading state, reservations. |
| Portfolio | `crates/portfolio/` | Positions, accounts, PnL, exposure tracking. |
| Backtest and live | `crates/backtest/`, `crates/live/`, `crates/trading/` | Simulated exchange, live node, strategy/algorithm traits and controllers. |
| Adapters | `crates/adapters/` | Venue integrations (crypto exchanges, FX, equities, futures, betting). |
| Persistence and network | `crates/persistence/`, `crates/network/` | Cache/event stores, Redis/Postgres options, HTTP/WebSocket/TLS transport. |
| Python layer | `python/nautilus_trader/`, `docs/` | Python bindings and control plane, documentation. |

Key docs: `docs/concepts/architecture.md`, `docs/concepts/orders/index.md`,
`docs/concepts/execution/index.md`, `policies.md`, `reconciliation.md`,
`reconciliation_startup.md`, `reconciliation_runtime.md`, `docs/concepts/live.md`,
`docs/concepts/backtesting/execution-flow.md`, `docs/concepts/behavioral_models.md`.

## Specific questions

### Order state machine

- Statuses (`OrderStatus` in `crates/model/src/enums.rs`, line 1521): `INITIALIZED`, `EMULATED`,
  `RELEASED`, `SUBMITTED`, `PENDING_UPDATE`, `PENDING_CANCEL`, `ACCEPTED`, `TRIGGERED`,
  `PARTIALLY_FILLED`, `DENIED`, `REJECTED`, `CANCELED`, `EXPIRED`, `FILLED`, `VOIDED`.
- Classification is explicit: local active (`INITIALIZED`, `EMULATED`, `RELEASED`; see
  `LOCAL_ACTIVE_ORDER_STATUSES` in `crates/model/src/orders/mod.rs`, line 136), in-flight
  (`SUBMITTED`, `PENDING_UPDATE`, `PENDING_CANCEL`), open (`ACCEPTED`, `TRIGGERED`,
  `PENDING_UPDATE`, `PENDING_CANCEL`, `PARTIALLY_FILLED`) and closed (`DENIED`, `REJECTED`,
  `CANCELED`, `EXPIRED`, `FILLED`, `VOIDED`). `OrderStatus::is_open()` excludes `SUBMITTED`
  because it is in flight, not working; docs warn that reconciliation must check
  `is_open() || is_inflight()` or resting orders mapped to `SUBMITTED` are dropped.
- `crates/model/src/orders/mod.rs`: orders are state machines mutated by events through
  `OrderCore::apply` (line 887). It validates event identity against the order and account,
  rejects invalid transitions (`OrderError::InvalidStateTransition`), deduplicates fill events by
  `trade_id` (`DuplicateFill`), restates a fill price instead of double-counting quantity when a
  venue corrects a fill, updates fill totals and status (`update_fill_status`), and handles
  accepted, rejected, canceled, expired and pending events. Fill voids and reopen corrections are
  supported (`VOIDED` is terminal after an authoritative venue void/correction).
- `docs/concepts/execution/policies.md` explains the model: events are applied in application
  order, not sorted by timestamp; there is no global FIFO; order state is event-sourced; commands
  have three outcome classes (definite local denial, venue result, unknown live outcome). A
  command whose outcome is unknown stays in flight and is resolved by later venue evidence or
  reconciliation, never by assuming failure. Retries are allowed only where idempotent.

### Backtest/live code-path parity

- `README.md` lines 40-44 and `docs/concepts/live.md#backtest-and-live-differences`: one strategy
  API and one execution engine. "Live trading and backtesting use the same engine to apply order
  events" (`docs/concepts/execution/reconciliation.md`). Backtest, sandbox and live all run the
  RiskEngine (`docs/concepts/execution/index.md` lines 225-352). The same `crates/execution`
  order/portfolio/risk logic is shared; only clock, data clients, venue adapters and venue
  behavior differ.
- Documented differences: venue rules and latency, unknown transport outcomes, callback timing
  and interleaving, persistence timing, external activity and reconciliation. In backtest the
  engine drains all pending callbacks before advancing time; live limits callbacks per loop (1,024).
  Persistence is attempted before transport, but sending does not wait for durable storage
  (`docs/concepts/execution/policies.md`); persistence failures are logged and orders still go
  out. Live venue commands are not blindly retried after crashes; startup recovery reconciles
  against the venue.
- `docs/developer_guide/design_principles.md`: crash-only design (unrecoverable faults abort the
  process and a supervisor restarts it), fail fast on invalid data and overflow, checked
  arithmetic, no silent corruption, data integrity over availability, bounded resources.
- Backtest behavioral models (`docs/concepts/behavioral_models.md`): fill, fee, margin and
  latency models. `docs/concepts/backtesting/execution-flow.md` warns that the sandbox client's
  latency model delays inbound submits/modifies/cancels only; it does not delay market data or
  venue-generated events, so timing effects need care.

### Reconciliation

Sources: `docs/concepts/execution/reconciliation.md`, `reconciliation_startup.md`,
`reconciliation_runtime.md`; `crates/execution/src/reconciliation/` (`mod.rs`, `orders.rs`,
`positions.rs`, `ids.rs`, `types.rs`); `crates/live/src/execution/reconciliation.rs`,
`crates/live/src/node/reconciliation.rs`; configuration in `crates/execution/src/engine/config.rs`
and `docs/how_to/configure_live_trading.md`.

- Two modes: with cached state, venue reports generate missing events to align the cache; without
  a cache, orders and positions are rebuilt from venue reports.
- **Authoritative facts:** an explicit open or flat position report from the responsible venue is
  authoritative. A missing report, a null quantity, or a venue that does not publish positions is
  **not** proof of flat. Missing position reports count as flat only when coverage by the
  responsible execution clients is complete.
- Startup: fetch order and fill reports plus position reports from configured lookback, dedupe,
  sort by event time, reconcile orders/fills/positions, infer missing orders and fills, tag
  synthetic adjustments, validate positions and average entry prices, and reject unresolved
  discrepancies. Startup blocks trading when positions differ beyond tolerance. Repeating the
  startup reconciliation is idempotent (synthetic IDs are deterministic). Default
  `generate_missing_orders` is enabled; a startup delay of at least 10 seconds is recommended in
  production.
- Runtime: monitor in-flight orders past a threshold (default interval 2,000 ms, threshold
  5,000 ms, five retries), periodically check open orders and positions, audit the local order
  book against the venue; resolve timed-out in-flight orders with
  `INFLIGHT_TIMEOUT`; default `submission_recovery_policy` keeps unresolved orders in flight
  (`RetainUnresolved`); another policy can resolve locally but is not venue confirmation.
- Invariants from `reconciliation.md`: order status must be recovered exactly; an explicit
  position target is authoritative; missing position data at startup is unknown; missing runtime
  data is flat only with complete coverage; quantities and entry averages must match within
  tolerance; synthetic IDs must be deterministic.
- Other guards: position and fill tolerances, overfill control (default `allow_overfills=false`),
  mass status/snapshot freshness, fill voids, bounded lookback, retries stop on persistent
  discrepancy, and execution client gating.

### Risk engine

Source: `crates/risk/src/engine/mod.rs` (about 3,300 lines), `config.rs`, `sizing.rs`;
`docs/concepts/execution/index.md` lines 225-352; tests in `crates/risk/tests/risk_engine.rs`.

- The RiskEngine sits on the **submit and modify** paths in backtest, sandbox and live. Cancels and
  queries bypass pre-trade checks. It checks:
  - price and trigger price precision (tick size) and positivity (except instruments allowed to
    have negative prices);
  - quantity precision, minimum and maximum quantity, and GTD expiry being in the future;
  - reduce-only orders not increasing a position;
  - notional limits (`max_notional_per_order` per instrument and instrument min/max notional);
  - account cash balance for the order side;
  - submit and modify rate limits (default 100 per second each);
  - trading state restrictions.
- Failure produces `OrderDenied` / `OrderModifyDenied` with structured reason codes. Approved
  orders place reservations on account balances/quantities until the account state reflects the
  open order; reservations are released/updated on fills and cancels.
- `TradingState` (`crates/model/src/enums.rs`, line 2242): `ACTIVE` (all commands), `REDUCING`
  (only eligible reduce-only submits, cancels and queries), `HALTED` (cancels and queries only).
  `set_trading_state` (mod.rs line 419) publishes a state-change event. `handle_submit_order`
  (line 585) handles reduce-only checks and full-position-exit venues; `check_order` (line 1157)
  and `check_orders_risk` (line 1236) group checks.
- **Danger:** `RiskEngineConfig.bypass` disables risk checks, including trading-state and rate
  limits (`crates/risk/src/engine/config.rs`). Never expose such a switch in production code.
- The engine also has configurable throttling and a separate fixed-risk sizing module
  (`sizing.rs`), not studied in detail.

## Minimal Node designs for TRYN

Only concepts small enough for a Node + SQLite backend are listed. None require Rust or a new
dependency.

### 1. Order event model and reducer

- Keep a small status set: `PENDING_SUBMIT`, `SUBMITTED`, `ACCEPTED`, `PARTIALLY_FILLED`, `FILLED`,
  `CANCELED`, `REJECTED`, `EXPIRED`, with explicit open, in-flight and closed predicates. Open and
  closed are not complements (a submitted order is neither).
- Store orders as a projection and events in an append-only `paper_order_events` table. A pure
  function `applyOrderEvent(order, event)` checks allowed transitions, validates account/order
  IDs, rejects unknown or backward transitions and duplicate fills by trade ID, and updates
  filled quantity. Use an idempotency key (`client_order_id`, `trade_id`).
- SQLite design: one transaction appends the event and updates the order row; on startup, rebuild
  projections from events or verify the stored projection matches the fold. TRYN's paper flow is
  synchronous, so the event log can begin as an audit trail around existing orders rather than a
  rewrite.
- Tests: every allowed transition, invalid transitions, duplicate fill, late fill after cancel
  or expiry, partial fills, and projection rebuild equality.

### 2. Command outcome classification

- Record each command result as one of: `local_denied`, `accepted`, `rejected`, `unknown`.
- For PAPER mode fills are synchronous, so `unknown` is rare. Design for it now: a timeout or
  crash after send sets the order to in-flight, and startup reconciliation resolves it.
- Never blind-retry a non-idempotent submit. Retry only idempotent requests (queries, with a
  stable client order ID), and let reconciliation decide whether an unknown order exists.

### 3. Reconciliation gate

- TRYN already has read-only paper accounting reconciliation in
  `backend/paper/reconciliation.js::reconcilePaperAccounting` and it reports `ok: false` when no
  records exist ("unverified" is not "clean"). Extend it into a pre-entry gate rather than a new
  system:
  - reconcile before opening new paper entries (and at startup);
  - treat a missing or unsupported dataset as `unverified`, not flat or clean;
  - block new entries and allow exits/read-only controls when critical findings exist, with an
    explicit reason and journal entry;
  - keep repair separate: no silent auto-correction; any repair writes an audit event with
    provenance.
- If TRYN ever adds an external source of truth for paper positions, require an explicit
  authoritative snapshot; missing data is never proof of flat. Use exact/tolerance checks for
  quantities and cash like `closeEnough` in `backend/paper/reconciliation.js`.

### 4. Pre-trade risk gate with three states

- TRYN already has an independent risk gate (`backend/risk/engine.js::createRiskEngine`) and a
  durable kill switch (`backend/risk/state-store.js`), plus operational states in
  `backend/system/operational-state.js`. Do not replace them.
- Borrow the `ACTIVE` / `REDUCING` / `HALTED` vocabulary if the current mapping needs
  clarification: `HALTED` allows only exits, cancellations and reads; `REDUCING` allows only
  reduce-only exits; `ACTIVE` allows normal entries if all other checks pass. Map it to existing
  operational state and kill switch, keeping a deny-by-default rule.
- Add balance/quantity **reservations** only when order filling becomes asynchronous (for example
  a pending order that waits for a later observation). Reserve cash/quantity at approval and
  release on fill, cancel or expiry. Add per-operation rate limits and reason codes at the same
  time.
- Never implement a `bypass` flag.

### 5. Latency model and measurement

- `crates/execution/src/models/latency.rs` defines `LatencyModel` with base, insert (submit),
  update (modify) and delete (cancel) latency; `StaticLatencyModel` adds a base value to each
  operation. Timings are in nanoseconds. The sandbox client uses it to delay inbound commands.
- Minimal TRYN design: record monotonic timestamps at each boundary (request start, provider
  response, decision, risk verdict, simulated fill, Telegram send) in a `latency_samples` table
  with stage, operation, duration and timestamp. Keep rolling p50 and p95 per stage. For paper
  evaluation, inject delays explicitly from configured per-stage latency (base plus operation)
  so the simulation does not assume instant execution. Report measured latency instead of
  guessing.

### 6. Shared evaluation/paper path

- Use one pure `advancePaperSession` function for historical replay and the live paper scheduler:
  inputs are the observation snapshot, configuration and prior state; outputs are decisions,
  fills, positions and a session record. Inject clock, price source and storage. A test that runs
  the same fixture through replay and scheduler and compares records catches drift, like
  `aurum`'s paper/simulator parity test and Nautilus's shared execution path.
- At startup, reset any transient "running" flags, reconcile state, then resume. TRYN already
  resets operational `ON` to audited `OFF` on start (`docs/security.md`); keep that.

## Worth porting

### (a) TRYN trading backend

| Item | What and exact references | Effort | Risk | Port or reimplement |
| --- | --- | --- | --- | --- |
| Explicit order/fill event model | `OrderCore::apply` (`crates/model/src/orders/mod.rs` L887), `validate_event_identity`, duplicate fill rejection, `OrderStatus` and predicates (`crates/model/src/enums.rs` L1521), `docs/concepts/execution/policies.md`. | S to M | Medium: adds a second representation of orders; must keep projection and events consistent and migrate existing rows carefully. | Reimplement in Node; do not copy Rust or add dependencies. |
| Three-state risk gating and reservations | `TradingState` (`crates/model/src/enums.rs` L2242), `RiskEngine::set_trading_state` (mod.rs L419), `handle_submit_order` (L585), `check_order` (L1157); docs execution index lines 225-352. | S | Medium: overlapping responsibilities with TRYN's existing risk engine and operational state; centralize in one place. | Reimplement only vocabulary and reservations if async orders are added. No `bypass` flag. |
| Reconciliation invariants and fail-closed gate | `docs/concepts/execution/reconciliation.md` (invariants, missing data is not flat), `reconciliation_startup.md`, `crates/execution/src/reconciliation/`. | S to M | Medium: blocking entries on accounting findings can freeze paper trading; mark unsupported legacy cases precisely. | Reimplement as a pre-entry gate around TRYN's existing `reconcilePaperAccounting`. |
| Command outcome states | `docs/concepts/execution/policies.md` (local denial, venue result, unknown outcome; idempotent retry rules). | S | Low to medium: only matters once sends can time out; design and tests needed before live-like behavior. | Reimplement in paper order handling. |
| Latency measurement model | `crates/execution/src/models/latency.rs` (`LatencyModel`, `StaticLatencyModel` with base plus insert/update/delete); `docs/concepts/backtesting/execution-flow.md`. | S | Low: measurement overhead is small; simulated delays must not be confused with real execution. | Reimplement stage timers and optional simulated latency in Node/SQLite. |
| Parity harness and startup recovery | `README.md` lines 40-44; `docs/concepts/live.md#backtest-and-live-differences`; `docs/developer_guide/design_principles.md` (fail fast, crash-only). | S to M | Medium: requires refactoring paper flow into a pure function without changing behavior. | Reimplement as a golden-sequence test and pure session step. |

### (b) Discord knowledge/analysis bot

| Item | What and exact references | Effort | Risk | Port or reimplement |
| --- | --- | --- | --- | --- |
| "Missing is not safe/flat" data completeness rule | Reconciliation model in `docs/concepts/execution/reconciliation.md` (missing reports are not proof). Apply to analysis: missing holder, LP or authority data is "unknown", never a clean risk result. | S | Low: may make many theses abstain; that is the intended honest behavior. | Reimplement as a rule in the /analyze evidence pack and schema. |

No other Nautilus concept fits a read-only Discord bot. It is execution infrastructure, not a
research or language-model system.

## Not worth porting

- **The full engine and Rust/Python stack** (`crates/`, `python/`): far too large for a Node
  SQLite paper-trading process; binary wheels and PyO3 add deployment weight. LGPL code copying is
  unnecessary for the concepts.
- **Venue adapters and live trading** (`crates/adapters/`, `crates/live/`): TRYN is PAPER-only by
  design (`docs/security.md`), with no wallets or order broadcast.
- **Advanced order types and matching** (contingency orders OCO/OUO/OTO, icebergs, trailing
  stops, order emulator, matching engine): not needed for the current paper flow; large state
  space and test burden.
- **Full reconciliation synthetic order/fill machinery** (`crates/execution/src/reconciliation/`):
  designed for asynchronous venues with report variants, overfills, voids and mass status. TRYN
  has a local SQLite ledger and simulated fills; adopt the invariants, not the machinery.
- **Redis/Postgres event stores, message bus, actor runtime, nanosecond fixed-point arithmetic**:
  SQLite and milliseconds are sufficient for TRYN's paper use case.
- **RiskEngine bypass or full Rust risk engine**: TRYN has its own risk gate; do not port bypass
  semantics or duplicate checks.
- **Fixed-risk sizing and options/FX-specific models** (`crates/risk/src/sizing.rs`, other
  asset classes): not studied and not needed for memecoin paper trading.

## Dependencies and running costs

- Rust workspace (edition/MSRV specified in `Cargo.toml`; Cargo package version 0.71.0) plus a
  Python package with compiled PyO3 bindings. `docs/getting_started/installation.md` says wheels
  avoid a local Rust toolchain; building from source needs Rust and Python build tools. Optional
  Redis/Postgres and cloud storage backends. I did not install or build it.
- **No LLM calls and no prompt cost.** Runtime cost is local compute, memory and disk. No paid
  service is required by the core engine.
- **Data feeds can be paid:** adapters connect to venues and data vendors (for example Databento
  for historical data, `docs/how_to/data_catalog_databento.py`, or exchange APIs). Free options
  exist for some venues (public market data, testnets/demo environments), but live trading needs
  venue accounts and credentials. TRYN adds nothing from this stack, so it adds zero dependency
  and zero running cost.
- **Zero-cost verdict:** read-only concept extraction is free. Running Nautilus live or with paid
  historical feeds is not a zero-cost path and is outside TRYN's PAPER scope.

## Security observations

- **No LLM, no untrusted web content, no prompt-injection surface in the core engine.** The
  relevant security domain is live-trading correctness and credential handling.
- **Credentials:** adapters read credentials from environment variables or config objects (for
  example OKX credentials in `docs/how_to/run_rust_live_trading.md` lines 115-127; Databento reads
  `DATABENTO_API_KEY`). `docs/concepts/configuration.md` line 64 says configs holding secrets can
  omit their values from display. Data catalog `storage_options` can contain raw cloud credentials
  (examples in `docs/concepts/data/catalog.md`); do not put cloud secrets in plain config files.
  The networking layer supports TLS and mutual TLS (`docs/concepts/networking.md`), and adapters
  can register an auth tracker so a disconnect invalidates authentication.
- **Not verified:** I did not audit every adapter for secret redaction in logs or errors, nor the
  full persistence and deployment security of the live node. Treat that as out of scope and
  unverified.
- **Dangerous settings:** `RiskEngineConfig.bypass` disables risk checks, rate limits and trading
  state restrictions. This is incompatible with TRYN's risk controls. Live trading also carries
  real-money and transport-unknown risks; TRYN must remain PAPER-only unless a separate approved
  design exists.
- **Design safety ideas:** data integrity over availability, fail fast on invalid data, checked
  arithmetic, bounded resources, crash-only recovery through reconciliation and explicit
  authoritative state. If ported, these must be paired with TRYN's existing operator gate and
  durable kill switch, not replace them.

## Scope of this read

Read selectively: `README.md`, `SECURITY.md`, `docs/concepts/architecture.md`,
`docs/concepts/orders/index.md`, `docs/concepts/execution/index.md` (risk sections),
`docs/concepts/execution/policies.md`, `reconciliation.md`, `reconciliation_startup.md`,
`reconciliation_runtime.md`, `docs/concepts/live.md#backtest-and-live-differences`,
`docs/concepts/backtesting/execution-flow.md`, `docs/concepts/behavioral_models.md`,
`docs/how_to/configure_live_trading.md`, parts of `docs/concepts/execution/index.md`,
`docs/concepts/networking.md`, `docs/concepts/configuration.md`, selected source in
`crates/model/src/orders/mod.rs`, `crates/model/src/enums.rs`, `crates/risk/src/engine/mod.rs`,
`config.rs`, `latency.rs`, and headers of the reconciliation modules.

Not read: most of the 3,217 Rust files and 59 Python files, all venue adapters, matching engine,
order emulator, portfolio/account internals, persistence, Python control plane, full tests, and
the remaining docs. This is explicitly a skim of selected components, not a full read.
