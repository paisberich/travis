# TRYN security boundaries

This document records the security boundaries that exist in the code today. It is a description of
implemented behaviour, not a certification, penetration-test report or hosting approval. Where a
boundary is only verified by the local deterministic test suite, that is stated. Nothing here
authorizes LIVE trading, wallet operations or a deployment; `docs/live-readiness.md` records the
staged readiness checklist and its current conclusion.

## Operating mode

- `TRYN_SYSTEM_MODE` accepts only `PAPER`; a configured `LIVE` value is rejected at startup by
  configuration validation. The default is `PAPER`.
- There is no wallet signing, no transaction broadcasting and no real order placement in the
  codebase. Paper fills, fees, slippage, P&L and outcomes are simulations.
- A new database starts with the operational state `OFF`, autonomy disabled, Telegram polling
  disabled and a durable kill switch in the safe state. A persisted `ON` is reset to an audited
  `OFF` at every process start, so a restart never resumes work automatically.

## Operator authorization

- Every state-changing route sits behind **one single shared credential** (`TRYN_CONTROL_TOKEN`, or
  a private credential file at `TRYN_CONTROL_TOKEN_FILE` / `~/.config/tryn/operator-token`). A
  non-empty environment value takes precedence over the file.
- The gate fails closed. With no credential configured the route answers `503 control_disabled`;
  with one configured, a missing or wrong credential answers `401 unauthorized` and the attempt is
  journaled without the presented value. The comparison uses a constant-time equality check.
- The credential file is validated before use: it must be a regular file owned by the running user
  with no group/other permissions, inside directories with no group/other permissions, and without
  symlinked path components.
- There is no default password, no fallback credential and no per-operator identity, scoping,
  rotation or lockout. Anyone holding the credential has full control authority. Hiding a control in
  the UI is never treated as authorization.

## Browser operator sessions

- `POST /api/auth/session` exchanges the credential, sent in a request body, for an opaque session
  value in an `HttpOnly`, `SameSite=Strict` cookie (plus `Secure` over TLS) and a CSRF value the
  browser must echo in the `x-tryn-csrf` header on state-changing requests.
- Only SHA-256 digests of the session and CSRF values are persisted, so reading the database does
  not yield a replayable session. A credential change revokes existing sessions.
- The session lifetime is bounded (`TRYN_SESSION_TTL_MS`, default 8 hours, 1 minute to 30 days).
  Failed logins are throttled **per request source** with `429 too_many_attempts`, so an abusive
  source cannot lock the operator out globally. The source is the socket address unless
  `TRYN_TRUST_PROXY_HOPS` explicitly enables a trusted proxy; `X-Forwarded-For` is ignored by
  default. The source map is bounded (least-recently-seen source evicted), and a successful login
  clears only its own source. The throttle state is **per process** and in memory.
- The credential is never sent to, stored by, or embedded in the browser.

## Telegram

- Polling is opt-in (`TRYN_TELEGRAM_DRIVER=polling`) and additionally requires the server-side
  `TELEGRAM_BOT_TOKEN` and a numeric private-chat allowlist (`TRYN_TELEGRAM_CHAT_IDS`). A missing
  allowlist reports `operator_allowlist_missing` and nothing listens; there is no fallback identity.
- Telegram Mini App `initData` is verified with Telegram's HMAC-SHA-256 algorithm, a freshness window
  and duplicate-field rejection. After verification and an allowlist match, the exchange issues a
  short-lived, read-only bearer session (digest stored only, default 15 minutes). That session can
  never satisfy the operator gate, the operator token, a browser operator session or CSRF.
- The bot token is never printed and never echoed into errors or journal payloads. Event
  notifications are not implemented; no real Telegram account has been verified in this repository.

## Public read endpoints

The following are deliberately public and unauthenticated, because the frontend must render real
state before an operator signs in and because the values are not secrets: `GET /api/health`,
`GET /api/ready`, `GET /api/status`, `GET /api/system/mode`, `GET /api/market/*`,
`GET /api/intelligence/status`, `GET /api/intelligence/decisions`, `GET /api/paper/positions`,
`GET /api/paper/positions/:positionId/outcomes`, `GET /api/paper/journal`, `GET /api/auth/session`
(whether the caller holds a session) and the read-only Mini App views behind their bearer session.
These routes never return the operator credential, a session value, a provider key or a wallet
secret. The expensive subset listed under **HTTP surface** is publicly readable but throttled;
`GET /api/wallet` additionally coalesces concurrent reads and caches the verified balance for a
short, explicit TTL (`TRYN_WALLET_CACHE_TTL_MS`, default 15 seconds). A cached response keeps its
original `retrievedAt` and is marked `cached: true`; an expired entry is never served, and a failed
read is never replaced by a stale balance.

## HTTP surface

- The Express version banner is disabled and baseline security headers are set by the application.
- JSON bodies are size-bounded; oversized or malformed bodies are rejected with safe error codes.
- Same-origin asset serving uses an explicit allowlist. `.env`, the SQLite database, `data/` and the
  backend sources are not reachable over HTTP.
- The evaluate route validates its candidate limit and applies a queue-free rate/concurrency guard
  plus a wall-clock budget (`400 invalid_limit`, `429 rate_limited` / `429 concurrency_limited`,
  `504 evaluate_timeout`). These limits, like the login throttle, are **per process** and in memory:
  they bound one instance, not a fleet.
- One shared sliding-window throttle (SEC-04) covers the documented expensive reads:
  `GET /api/intelligence/decisions`, `/api/paper/journal`, `/api/paper/reconciliation`,
  `/api/market/candidates`, `/api/market/snapshots/:tokenAddress`, `/api/wallet` and their Mini App
  equivalents. It returns `429 rate_limited` with `Retry-After`, enforces both a per-source and a
  global ceiling, and keeps a bounded source map. `GET /api/health`, `/api/ready`, `/api/status`,
  `/api/system/mode` and other light reads are not mounted on it, and internal service calls never
  pass through HTTP middleware.
- No CORS policy is configured; the frontend and API are intended to be served from one origin.
- TLS termination is not implemented in the application. Behind a reverse proxy the session cookie
  is marked `Secure` from the forwarded proto header; HTTPS, host hardening and network ingress have
  not been verified on a deployed host.

## Providers and outbound calls

- Market data (DexScreener) needs no key. Helius/Solana RPC enrichment, the optional HTTP decision
  provider and Telegram are only used when explicitly configured.
- Provider credentials remain server-side and are never included in API responses. Provider
  requests have timeouts, bounded retries/backoff, pacing and cache bounds; provider failures
  produce structured warnings instead of fabricating data.
- Readiness checks make no provider or Telegram network call, so a health `200` is not proof of
  external connectivity.

## Logging and secrets

- Application logs are console-only lifecycle and diagnostic facts. Provider response bodies,
  request headers, cookies, credentials and database contents are not logged.
- The trade journal records actor, action, timestamp and outcome for accepted and refused control
  actions; it never records the presented credential value. Refused-control audit rows are
  deduplicated per source, reason and route within a window and capped (SEC-01): repeats are
  counted, not written row by row, and an aggregate row reports the suppressed count and reasons.
  Source identities are stored as a short SHA-256 reference, not a raw address.
- Secrets belong in the runtime environment or a private file outside the repository. `.env` and
  `.env.*` files are gitignored except the placeholder `.env.example`, which contains no real
  values. No production hosting provider has been selected or verified.

## Known limitations

- Operator control is a single shared credential with a browser session in front of it: no
  per-operator identity, role scoping or credential rotation.
- Login throttling, the expensive-read throttle, the audit cap, session cleanup, the evaluate
  guard and kill-switch hydration are per process and in memory. The read/audit maps and failure
  counters do not survive a restart; a restart also clears the wallet cache by design.
- The login limiter evicts the least-recently-used **unblocked** source first, so rotating through
  one-shot sources does not reset a blocked bucket. When every tracked source is blocked, the
  oldest blocked bucket is still evicted to keep memory bounded; that residual reset requires
  filling the map with blocked sources. Distributed attempts across many real source addresses
  remain per-source, not globally capped: a hard global cap would let an attacker lock the
  operator out, so the limit is documented rather than enforced with a fragile control.
- A graceful shutdown flushes the pending audit aggregate before SQLite closes. A `SIGKILL` or any
  abrupt crash can still lose in-memory counters accumulated since the last row or window summary;
  already persisted audit rows remain.
- The application is a single-instance architecture by design (SQLite, one Telegram polling
  consumer); it has no distributed leader election.
- The security boundaries above are verified by deterministic local tests only. Host security,
  HTTPS, secret-manager integration, backup access control and real Telegram/provider connectivity
  remain unverified until a deployment is explicitly approved and tested.
