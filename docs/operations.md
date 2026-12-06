# TRYN operations guide

This guide covers safe local operation of the Node.js backend and explains which production procedures remain proposals. No host, service account, database volume, backup target, public URL, or deployment is created by these instructions. Do not perform a paid action or expose the service publicly without separate authorization and a verified hosting plan.

## Local setup and start

Requires Node.js `>=22` and npm.

```sh
npm ci
npm start
```

The backend listens on `TRYN_API_PORT`, then the platform-provided `PORT`, then `4100`. It binds to `0.0.0.0`. The SQLite database defaults to `./data/tryn.db`; for a disposable test or local run, configure a location appropriate to the environment. Application secrets should be injected through the runtime environment, not committed to the repository. See `docs/configuration.md` for names, defaults, and fail-closed behavior.

Safe defaults are PAPER mode, autonomy disabled, Telegram polling disabled, a new persisted operational state OFF, and no operator control until a server-side credential is configured. The preferred source is a private file outside the repository (`~/.config/tryn/operator-token` or `TRYN_CONTROL_TOKEN_FILE`); `TRYN_CONTROL_TOKEN` remains supported and takes precedence. See `docs/wispbyte-deployment.md` for provisioning. LIVE mode is rejected. The API cannot make real transactions.

## Health and state checks

- `GET /api/health` checks that the process answers, SQLite is queryable, and the persisted operational state is verified. A verified OFF is healthy; an unverifiable state or unreadable database is `503`. It does not check providers, Telegram or trading readiness.
- `GET /api/ready` checks local required dependencies (database, intelligence, verified operational state, and verified risk persistence) without making provider or Telegram network calls. A `503` means not ready; do not treat a health `200` as proof of readiness.
- `GET /api/status` reports operational state and whether optional capabilities are configured. Configured does not mean externally reachable or verified.
- `GET /api/system/mode` reports whether the persisted operational state is verified ON/OFF or unknown. Unknown state refuses new scans/evaluations.
- `GET /api/intelligence/status` reports PAPER-only status, risk-state verification, and kill-switch status.
- `GET /api/market/status` reports configured providers, connectivity measured from completed provider requests, and recent scan runs. `GET /api/market/scans` returns the durable scan lifecycle (`requested`, `running`, `completed`, `failed`, `cancelled`) with bounded counts and warning codes.
- `GET /api/paper/reconciliation` runs the read-only ledger/fill/position/journal reconciliation. The same check gates every new PAPER entry; inconsistencies block new exposure instead of being rewritten.

Do not infer provider health, durable storage, successful backup, or public HTTPS from these local endpoints. Review safe logs without printing environment variables, headers, cookies, database contents, or provider response bodies.

## Authorized PAPER controls

Every state-changing API call requires the configured operator credential or a valid operator browser session with CSRF protection. The kill switch blocks executable risk-approved PAPER actions; releasing it is also an authenticated action and must not be treated as routine recovery. The operational state and kill switch are distinct: OFF prevents new scans/evaluations while leaving existing paper positions available for trusted-price monitoring and closure; `/stop` engages the durable kill switch. Telegram commands are disabled unless polling, token, and the private-chat allowlist are all configured.

For a deliberate local PAPER evaluation:

1. Confirm `GET /api/ready` returns ready and `GET /api/system/mode` reports a verified state.
2. Confirm the configured mode is PAPER, the kill switch is released only if authorized, autonomy remains disabled unless specifically intended, and Telegram remains off unless configured for the test.
3. Use the existing authenticated bounded scan/evaluation/monitor interfaces. The operator should review returned warnings, freshness, risk checks, paper account and position records.
4. Stop by setting operational state OFF and, when needed, engaging the kill switch. OFF is not a substitute for the kill switch.

No command in this guide authorizes a live transaction, external spend, provider upgrade, or deployment.

## Abuse controls and 429 responses

Expensive read routes return `429 rate_limited` with a `Retry-After` header once the per-source or
global window is exhausted. The covered routes are decisions, paper journal, reconciliation, market
candidates, market snapshots, wallet and their Mini App equivalents; health, readiness, status and
system-mode reads remain available for monitoring. Login failures are throttled per source, so a
blocked source does not prevent the operator from signing in from another source.

The source is the socket address by default. Set `TRYN_TRUST_PROXY_HOPS` only when a known reverse
proxy overwrites or appends `X-Forwarded-For`; otherwise leave it at `0`. Wallet reads are coalesced
and cached briefly, and a cached response is marked `cached: true` while keeping its original
`retrievedAt`. All limits, counters and caches are per process and in memory, so a restart clears
them; they bound one instance, not a fleet.

## Database lifecycle and recovery

SQLite runs in WAL mode. Keep the database and its `-wal`/`-shm` sidecars together and on the same durable filesystem. Migrations are additive and ordered, and startup fails if migration or persistent risk-state initialization cannot be verified. Never copy only the main database file while it is actively being written.

`docs/deployment.md` is a proposal-only deployment plan and describes a proposed WAL-consistent online backup and restore procedure for a future VM. It has not been exercised on a deployed host. Before relying on backups, an authorized operator must choose an approved storage destination, restrict access, verify retention and off-instance availability, and perform a restore drill against a separate disposable copy. Do not overwrite the current database as part of an unverified restore test.

The current process reconstructs persisted risk state, paper positions, account ledger, journal, outcomes, Telegram autonomy pause and scheduler job history from SQLite. **Operational state is deliberately reset to a verified OFF at every startup** (audited as `restart_reset`, `source: startup`), so a restart or redeploy never resumes scanning or paper entries automatically; the operator must turn it ON again. Scheduler timers and in-flight actions are not resumed after restart: migration `0010-phase6-scheduler-jobs` records each bounded task and, on the next start, marks stale `running` rows `interrupted` with `process_restart` rather than replaying them. Scheduler startup fails closed if this recovery cannot be persisted. An interrupted operation must be inspected via persisted records, recent job status, and read-only accounting reconciliation before further PAPER work.

## Graceful shutdown

On `SIGTERM` or `SIGINT`, the backend prevents new scheduler/Telegram work, stops accepting new HTTP connections, drains in-flight HTTP and background work within bounded limits, flushes the pending security-audit aggregate while SQLite is still open, then closes SQLite last. The audit flush is best effort: a failure is logged and does not block shutdown. The shutdown controller is idempotent, so a repeated signal does not write the aggregate twice. If draining times out or fails, it leaves SQLite open for process termination/WAL recovery and reports nonzero status rather than closing a database that active work may still use. A `SIGKILL` or abrupt crash bypasses this path and can lose in-memory audit counters accumulated since the last persisted row or summary.

For a local process, use the terminal's normal interrupt/termination mechanism. Do not kill the process with an unbounded command or delete the database while it is running.

## Operational limitations

- Runtime behavior, native module installation, networking, HTTPS, persistence, backup/restore, and Telegram connectivity have not been verified on a production host.
- Rate limiting and login throttling are per process; use exactly one instance. A SQLite single in-flight job lease and the process-level scheduler singleton prevent overlapping local/duplicate scheduler starts, but this is not a distributed leader election protocol. Scheduler singleton and coordination state are process-local outside this SQLite lease.
- Optional providers can be unavailable even when configured, and no provider call is part of readiness.
- Automated event notifications are not implemented; Telegram is command-driven and polling is opt-in.
- Live trading and real wallet operations are not implemented and remain prohibited by the current configuration.
