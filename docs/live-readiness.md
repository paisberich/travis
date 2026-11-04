# TRYN staged readiness checklist

**Current conclusion: TRYN is not live-ready. LIVE mode is rejected by configuration, and no real-money execution path is implemented.** This checklist is a planning and evidence record, not a live enablement mechanism, certification, or promise of safety or returns. A passing test suite alone does not authorize real capital.

## Stage 1 — Development-ready

The repository may be treated as development-ready for local engineering only when all applicable items are verified on the exact worktree/revision:

- [ ] Node.js `>=22` dependencies install reproducibly with `npm ci`.
- [ ] `npm test` passes, including deterministic unit, API, database, security, paper-lifecycle, scheduler, and Telegram-control tests.
- [ ] Backend starts locally in safe configuration; `/api/health` reports process/database/state health and `/api/ready` checks local dependencies.
- [ ] PAPER is the only accepted configured system mode; `LIVE` startup is rejected.
- [ ] A new database starts operationally OFF; autonomy and Telegram polling default to disabled.
- [ ] No private-key signing, transaction broadcasting, or real order placement exists in the examined code.
- [ ] Existing TRAVIS SCOTT pages and mock-data surfaces remain intact, with connected pages displaying only backend records.

**Repository evidence:** the automated tests and configuration cover many of these requirements. The checklist remains unchecked for a specific candidate build until the checks are actually run and recorded. Local checks do not verify a production host.

## Stage 2 — PAPER-trading-ready

Before using persistent PAPER operations beyond isolated development, an operator must verify each item against the exact deployed/runtime configuration:

- [ ] `GET /api/ready` returns 200 and `GET /api/system/mode` reports verified persisted state; the initial state is deliberately OFF.
- [ ] An authorized operator has reviewed and configured risk limits, trusted-price freshness, simulated account balance, the durable kill switch, and the procedures for turning work OFF.
- [ ] Deterministic end-to-end lifecycle tests pass for trusted entry, monitoring, stop/target exits, accounting reconciliation, restart recovery, malformed/stale prices, database failures, and provider failures.
- [ ] Scheduler job history is durable; any task interrupted by restart is visibly marked interrupted and is not automatically replayed. Inspect interrupted status and reconcile accounting before any follow-up PAPER operation.
- [ ] Market/provider data quality, rate limits, account-specific quotas, and actual outbound connectivity are tested without exceeding the zero-cost policy.
- [ ] PAPER records, audit events, and WAL-consistent backups are retained and access-controlled; a recovery drill on a separate copy succeeds without overwriting the working database.
- [ ] Exactly one application instance is running. Shutdown, restart, and SQLite durability are verified in the target runtime.
- [ ] Operator authentication, HTTPS, public read-surface exposure, log redaction, host secrets, and network ingress have been reviewed for that target.
- [ ] The operator understands that all fills, slippage, fees, P&L, positions, and outcomes are simulations and are not predictions of real execution.

**Current evidence boundary:** offline tests exercise a deterministic in-memory/local PAPER lifecycle, reconciliation, and scheduler-job interruption handling. They do not verify live provider quality, real execution costs, production persistence, host security, or uninterrupted availability.

## Stage 3 — Controlled live-evaluation discussion (not authorized or implemented)

TRYN cannot enter this stage today. There is no live execution path, LIVE is rejected, and this checklist does not authorize building, configuring, or using one. Any future proposal would require a separate explicit decision by the project owner and a new security/risk review. At minimum, that review would require:

- [ ] Independently reviewed threat model, architecture, dependencies, code, and failure-recovery controls for the exact proposed live design.
- [ ] Explicit written authorization defining the permitted assets, account, maximum capital at risk, duration, operator authority, and stop conditions.
- [ ] A separately designed and audited transaction-signing boundary with hardware/key custody protections; no private keys or seed phrases in this repository or ordinary application environment.
- [ ] Independent risk approval, bounded exposure/loss limits, kill-switch semantics, idempotency, replay protection, reconciliation, auditability, and manual approval before any transaction.
- [ ] Verified market data, venue/route behavior, transaction simulation, slippage/fees, and safe handling of chain/provider outages.
- [ ] Legal, tax, operational, account, and hosting review, including an approved budget and paid-service authorization if any cost is involved.
- [ ] Successful staged tests using mocks and then a separately authorized non-production test environment; no real capital until those gates are reviewed and approved.

Until every future approval and technical gate is explicit, keep LIVE rejected and use only isolated PAPER simulations. A readiness status must never be inferred from the existence of this document.