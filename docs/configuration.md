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
  spending.- The backend must stay fully usable with **no** commercial credential at all: the default decision provider is deterministic and offline, market discovery uses a keyless public API, and operator control uses a locally generated token. No Phase 4 feature requires a paid service.
- Browser authentication adds no dependency and no vendor: operator sessions are stored in the existing SQLite database and generated with `node:crypto`. No paid identity provider, no new package.

## Operator control (audit findings R1 and R2)

Every route that changes server state is behind a single operator credential.

- Header: `x-tryn-control-token`.
- Preferred Wispbyte-compatible source: a private credential file outside the repository at
  `~/.config/tryn/operator-token` (or the absolute path in `TRYN_CONTROL_TOKEN_FILE`). The file
  contains one URL-safe random token (32–512 characters), must be owned by the backend user, and
  must have mode `0600`; its parent directory must be owned by that user with mode `0700`.
- Environment compatibility: a non-empty `TRYN_CONTROL_TOKEN` takes precedence over the file. If
  neither source yields a valid credential, operator control stays disabled (`503 control_disabled`).
- Environment file loading: the backend reads the repository-root `.env` explicitly rather than
  resolving it against the process working directory, so a panel that starts Node elsewhere cannot
  silently skip it. Real environment values still take precedence. This load is independent of the
  operator credential file, so a `.env` that parses to nothing cannot disable control without a
  sanitized startup reason (`missing_file`, `unreadable_file`, …).
- **Wispbyte file-manager method (only if its permissions support it):** from the `tryn-main`
  directory, navigate to the backend service user's home directory (one level above the project
  if `/home/container/tryn-main` is still the configured path). Create `.config/tryn/` there and
  create `operator-token` containing one high-entropy URL-safe token, with no extra lines. Set the
  directory mode to `0700`, the file mode to `0600`, and verify both are owned by the same Linux
  user that runs Node. A token can be generated on a trusted local machine with
  `openssl rand -hex 32`; paste it only into the private file editor, never into a URL, frontend,
  repository, or shared/public console output. If the file manager cannot show hidden paths,
  traverse outside the project, and enforce/verify owner and modes, stop: this method is not safe
  or available on that server.
- **Interactive terminal alternative:** from the project directory run
  `node backend/auth/operator-credential.js bootstrap`; it prompts without echoing input and
  creates the default private path. For a custom absolute location, set `TRYN_CONTROL_TOKEN_FILE`
  for that process before running the helper. For rotation use the same command with `rotate` in
  place of `bootstrap`; it checks the old file then atomically replaces it. The backend must be
  restarted after either initial provisioning or rotation.
- **File-manager rotation:** replace the file contents while the backend is running, retain the
  same owner and `0600` mode, then restart the backend only after the complete replacement is in
  place. On startup, sessions issued under the former credential are revoked.
- Wispbyte's public material reviewed does not establish that its File Manager supports those
  paths/modes or that Console offers an interactive shell. Do not fall back to a committed file
  or weaken authentication; if neither route is supported, use a Wispbyte-provided secret
  environment setting if one becomes available. Otherwise protected operations remain disabled.
- Protected routes: `POST /api/scan`, `POST /api/intelligence/evaluate`, `POST /api/paper/monitor`,
  `POST /api/paper/positions/:positionId/close`, `POST /api/control/kill-switch`, and
  `POST /api/system/mode`.
- Read-only routes (`GET /api/health`, `/api/status`, `/api/intelligence/status`,
  `/api/intelligence/decisions`, `/api/paper/positions`, `/api/paper/positions/:id/outcomes`,
  `/api/paper/journal`, `/api/market/*`) stay public so the frontend can read state without a
  credential.

Behaviour is fail-closed in both directions:

| Situation | Response |
|---|---|
| Neither a valid `TRYN_CONTROL_TOKEN` nor a valid private credential file is configured | `503 control_disabled` on every protected route |
| Token configured, header missing or wrong | `401 unauthorized`, journaled without the presented value |
| Token configured and correct | The route runs exactly as documented |

The check runs before body validation and before the evaluate rate/concurrency guard, so an
anonymous caller cannot probe the accepted range or occupy a bounded-resource window. The
emergency stop is therefore operable by an operator who holds the token, and cannot be engaged or
cancelled by anyone else. `GET /api/intelligence/status` publishes the header name, the protected
route list and `failClosed: true` — never the token.

A single shared token is the boundary, and browser sessions do not replace it: they are a second
route to the same authority. Per-operator identity and role scoping are not implemented. Session
rows are revoked on backend startup when the configured master-token fingerprint changes; only the
fingerprint, never the token, is persisted.

### Browser session

The credential is a server-side secret and must never reach the browser, so the control panel does
not hold it. Instead the operator types it once and the server issues a session:

| Endpoint | Purpose |
|---|---|
| `POST /api/auth/session` with `{ token }` | Compares the credential in constant time and, on success, sets an `HttpOnly`, `SameSite=Strict` cookie (plus `Secure` over TLS) and returns the CSRF value |
| `GET /api/auth/session` | Reports whether the caller holds a live session; never returns the session value |
| `DELETE /api/auth/session` | Ends the session and clears the cookie; revoking a stored session needs the caller's own authority |

- Cookie-authenticated state-changing requests must send the CSRF value in `x-tryn-csrf`; a
  mismatch is `403 invalid_csrf`. Requests authenticated by the `x-tryn-control-token` header are
  not cookie-based and need no CSRF value.
- Only SHA-256 digests of the session and CSRF values are stored, so reading the database cannot
  replay a live session. Sessions expire (`TRYN_SESSION_TTL_MS`) and expired or revoked rows are
  pruned.
- Failed attempts are throttled: `429 too_many_attempts` with a `Retry-After` hint. The throttle is
  per process and in memory.
- There is no default password or browser fallback credential: a session can only be created from
  the configured operator token, and no session can exist while it is unavailable (`503
  control_disabled`). Hiding a control in the UI is never an authorization mechanism.

## Operational state (Phase 4 component 1)

The operational state decides whether new work may start. It is persisted in SQLite
(`system_metadata`, key `operational_state`) by migration `0006-phase4-operational-state`, with an
append-only audit table `operational_state_events`. A new or unrecorded installation starts **OFF**,
and a persisted `ON` is reset to a verified `OFF` (audited as `restart_reset`) when the process starts, so a restart never resumes activity automatically. A read that fails or cannot be parsed is
*unverifiable*: it is reported as `mode: 'UNKNOWN'` with `available: false` and a `stateError`, and
new work is refused with `503 operational_state_unavailable`. It is never reported as a verified
`OFF` and never as `ON`.

| Endpoint | Notes |
|---|---|
| `GET /api/system/mode` | Public and read-only: `mode` (`ON`/`OFF`/`UNKNOWN` when unverifiable/`UNMANAGED` when this instance carries no store), `operational`, `available`, `verified`, `persisted`, `updatedAt`, `changedBy`, `source`, `reason`, `semantics`, the resolved `controlGate` decision, the `authentication` contract, the five most recent `recentChanges`, and always `liveTradingEnabled: false` |
| `POST /api/system/mode` with `{ mode, reason? }` | Requires operator authority (token header, or session cookie with its CSRF header). `400 invalid_mode` with `allowed: ["ON","OFF"]`, `401 unauthorized`, `403 invalid_csrf`, `503 control_disabled`. Writes the change and its audit row in one transaction |

| Situation | Result |
|---|---|
| `POST /api/scan` while OFF | `409 system_off`; no provider request is made |
| `POST /api/intelligence/evaluate` while OFF | `409 system_off`; no candidate is read, no decision is recorded |
| `POST /api/scan` or `POST /api/intelligence/evaluate` when the state cannot be verified | `503 operational_state_unavailable`; no provider request is made |
| New paper entry while OFF | Not possible: discovery and evaluation are the only paths that open a position, and the pipeline refuses the entry as a last line of defence |
| Already-open paper position while OFF | Left open, untouched and fully accounted for; it is never closed, erased or re-priced. `POST /api/paper/monitor` and the close route stay available so it can still be marked, stopped out or closed at a trusted price |
| Kill switch or risk gate | Unchanged and independent. Turning the state ON never bypasses either, and an action is still judged by the risk engine alone |
| `LIVE` mode | Still rejected by the configuration validator; this state is not a path to live execution |
| No persisted state at all (unmanaged instance) | `GET /api/system/mode` reports `UNMANAGED` and new scans/evaluations are refused with `503 operational_state_unavailable`. The server entrypoint always injects the store; only an explicit, test/library-only `allowUnverifiedOperationalState` opt-out (never environmental, ignored in production) restores Phase 3 behaviour |
| A state that was never recorded, is unreadable or is malformed | Unverifiable, so it fails closed exactly like a missing store: `503 operational_state_unavailable`, `mode: 'UNKNOWN'`. It is never treated as `ON` and never published as a verified `OFF` |

Every authorized change records the previous mode, the new mode, actor, source, reason and
timestamp. No credential, session value or key is ever written to the audit trail.

## Provider mapping

Each service named by the operator, mapped to what actually exists in this repository. "No adapter"
means the repository has no code path that talks to that service, so nothing can leak or be billed.

| Service | What exists in the repository | Environment variables | Cost status |
|---|---|---|---|
| **DexScreener** | `backend/market/dexscreener.js` adapter, wired through `createMarketIntelligence()`. Used for discovery and market data. | `DEXSCREENER_API_URL` (default `https://api.dexscreener.com`), `DEXSCREENER_RATE_LIMIT_MS` | **FREE**, no credential. Keyless public API; the code paces requests and respects the published rate limit. |
| **Solana RPC** | `backend/market/helius.js` — when no Helius endpoint is configured it falls back to a standard JSON-RPC `getTokenSupply` call. | `SOLANA_RPC_URL` | **FREE**. A public RPC endpoint works without a key at low rate. |
| **Helius** | Same adapter; enables DAS `getAsset` metadata (`useDAS`), otherwise token-supply enrichment only. Optional: failure degrades to a structured warning. | `HELIUS_API_KEY`, `HELIUS_RPC_URL` (either enables DAS), `HELIUS_RATE_LIMIT_MS` | **Free tier available** (no card required). Exact monthly credits and requests-per-second **UNKNOWN — confirm in the Helius dashboard** before relying on it for volume. |
| **AI model provider** (Gemini key supplied by the operator) | `backend/intelligence/providers.js`: `createHttpDecisionProvider` (provider `http`) and the default offline `heuristic` provider. | `TRYN_DECISION_PROVIDER`, `TRYN_DECISION_API_URL`, `TRYN_DECISION_API_KEY` (falls back to `GEMINI_API_KEY`), `TRYN_DECISION_MODEL`, `TRYN_DECISION_TIMEOUT_MS`, `TRYN_DECISION_MAX_RATIONALE_LENGTH` | **UNKNOWN**. Google publishes no fixed free-tier RPM/RPD; the quota is per project and visible only in AI Studio. The endpoint contract is provider-agnostic, so Gemini or any compatible endpoint can be used. **Zero-cost default:** leave `TRYN_DECISION_PROVIDER=heuristic` — no credential, no network, no spend. |
| **Telegram** | Explicitly opted-in bot (`backend/telegram/bot.js`, `backend/telegram/gateway.js`): eight read-only commands plus allowlisted `/on`, `/off`, `/pause`, `/resume`, and `/stop` operational controls. It cannot sign, broadcast, or directly modify a paper position. Push notifications are not implemented. | `TELEGRAM_BOT_TOKEN` (secret), `TRYN_TELEGRAM_DRIVER`, `TRYN_TELEGRAM_CHAT_IDS` | **FREE** (Bot API has no fee). |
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
| `TRYN_API_PORT` | `4100` | HTTP listen port. Falls back to the platform-provided `PORT`, then `4100`. |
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

### Abuse controls (security remediation batch 1)

One shared throttle covers expensive reads: decisions, paper journal, reconciliation, market
candidates, market snapshots, wallet, and their Mini App equivalents. Health, readiness, status and
system-mode reads are excluded, and internal service calls do not use HTTP middleware. Over the
limit returns `429 rate_limited` with `Retry-After`. Both a per-source and a global ceiling apply;
the source map is bounded. Failed logins are throttled per source, not globally.

| Variable | Default | Notes |
|---|---|---|
| `TRYN_TRUST_PROXY_HOPS` | `0` | `0` ignores `X-Forwarded-For` and uses the socket address for abuse controls. Set only when a known reverse proxy overwrites/appends the header; then Express applies its rightmost-untrusted rule. Accepted range 0–10. |
| `TRYN_READ_THROTTLE_ENABLED` | `true` | `false` disables the expensive-read throttle (not recommended in production). |
| `TRYN_READ_THROTTLE_WINDOW_MS` | `10000` | Sliding window for the read throttle. |
| `TRYN_READ_MAX_PER_SOURCE` | `60` | Allowed expensive reads per source per window. |
| `TRYN_READ_MAX_TOTAL` | `600` | Global ceiling per window across all sources. |
| `TRYN_READ_MAX_TRACKED_SOURCES` | `1000` | Bound on the in-memory source map; idle sources are evicted. |
| `TRYN_SECURITY_AUDIT_WINDOW_MS` | `60000` | Window for bounded refused-control journal rows. |
| `TRYN_SECURITY_AUDIT_MAX_EVENTS` | `20` | Maximum detailed audit rows per window; further attempts are counted and reported in an aggregate row. |
| `TRYN_SECURITY_AUDIT_MAX_SOURCES` | `200` | Bound on tracked sources for audit deduplication; overflow is aggregated. |
| `TRYN_LOGIN_MAX_TRACKED_SOURCES` | `1000` | Bound on per-source login failure counters; the least-recently-seen source is evicted. |
| `TRYN_WALLET_CACHE_TTL_MS` | `15000` | Successful wallet read cache; cached responses keep their original `retrievedAt` and are marked `cached: true`. `0` disables caching but not concurrent-request coalescing. |
| `TRYN_WALLET_ERROR_CACHE_TTL_MS` | `5000` | Short cache for an explicit wallet failure, bounding RPC calls during an outage. An expired entry is never used as a fallback. |

All of these counters and caches are per process and in memory; a restart clears them. A graceful
shutdown flushes the pending audit aggregate before SQLite closes, but a `SIGKILL` or abrupt crash
can still lose counters accumulated in memory. The login limiter evicts unblocked sources first and
documents the all-blocked fallback instead of imposing a global cap that could lock the operator out.

### Operator session and operational state (Phase 4)

| Variable | Default | Notes |
|---|---|---|
| `TRYN_SESSION_TTL_MS` | `28800000` (8 hours) | Browser session lifetime. Accepted range 60000 to 30 days. |
| `TRYN_LOGIN_MAX_ATTEMPTS` | `10` | Failed credential attempts allowed **per source** inside the window before `429 too_many_attempts`. Per process and in memory; one source cannot lock out another. |
| `TRYN_LOGIN_ATTEMPT_WINDOW_MS` | `300000` (5 minutes) | Window for the failed-attempt throttle. |
| `TRYN_LOGIN_MAX_TRACKED_SOURCES` | `1000` | Bound on per-source failure counters; the least-recently-seen source is evicted. |
| `TRYN_SERVE_FRONTEND` | `true` | Serves the TRAVIS SCOTT assets same-origin from the explicit allowlist in `backend/frontend/assets.js`, so the session cookie needs no cross-origin policy. Set `false` when the assets are hosted elsewhere. |

The operational state itself has no variable: it is persisted in the database and changed through
`POST /api/system/mode`, never through the environment.

### Telegram bot (Phase 5)

| Variable | Default | Notes |
|---|---|---|
| `TRYN_TELEGRAM_DRIVER` | `off` | The only value that enables the bot is `polling`. Anything else keeps the integration completely inert (no fetch, no listener). |
| `TRYN_TELEGRAM_CHAT_IDS` | *(unset)* | Comma-separated numeric chat ids allowed to use the bot. Required when the driver is `polling`: with no allowlist the bot fails closed with `operator_allowlist_missing` and never starts. Not configured ⇒ no fallback identity of any kind. |
| `TELEGRAM_BOT_TOKEN` | *(unset)* | Bot API secret supplied by the operator; never printed, never echoed into an error or a reply. |

The bot accepts commands only in private chats whose numeric id is on the allowlist. Read-only
commands `/start`, `/help`, `/status`, `/scheduler`, `/signals`, `/positions`, `/trades`, `/wallet`, and `/health`
read persisted backend state. `/scheduler` reports whether autonomy is configured/running/paused, recovery and durable job-store status, and recent job outcomes; it does not start or resume work. `/on` and `/off` change the persisted operational state; `/pause` and
`/resume` control the separate persisted autonomy pause, with resume gated on verified safe state;
`/stop` engages the durable emergency kill switch and cannot be reversed by `/resume`. Controls are
audited and cannot sign, broadcast, or directly mutate a paper position. An empty, malformed or
unreachable data source is reported as unavailable, and an unauthorized or unknown message receives
a generic rate-limited refusal with no system data. Scheduler runs are recorded in SQLite as running/succeeded/failed/interrupted; a process restart marks prior running work interrupted and never replays it. Push notifications are not implemented.

### Mini App sessions (Phase 5 component 2)

`POST /api/telegram/session` exchanges raw Telegram Mini App `initData` for a short-lived,
read-only bearer session. The initData signature and freshness are verified with the existing
validator (`backend/telegram/miniapp-auth.js`, Telegram's official HMAC algorithm), the verified
Telegram user id must match `TRYN_TELEGRAM_CHAT_IDS`, and the bot token and allowlist come from
server-side configuration only. A wrong signature, stale data and a non-allowlisted identity all
receive one generic `401 miniapp_session_denied`, so the endpoint never reveals whether a Telegram
account is allowlisted; missing or malformed configuration is `503 miniapp_disabled`. The exchange
is rate limited like the evaluate endpoint (queue-free, `Retry-After`, per process and in memory).

The issued token is a cryptographically random opaque value returned exactly once; only its
SHA-256 digest is stored (`miniapp_sessions`, migration `0007-phase5-miniapp-sessions`). The
session is read-only and is never operator authority: it cannot satisfy `requireOperator`, the
operator token header, a browser operator session or the CSRF contract.

| Variable | Default | Notes |
|---|---|---|
| `TRYN_MINIAPP_SESSION_TTL_MS` | `900000` (15 minutes) | Mini App session lifetime. Accepted range 60000 (1 min) to 28800000 (8 h); out-of-range values are rejected at boot by the configuration validator. |

## Adding a new integration

Before wiring a service, confirm three things and record the answer in the table above: it has a
genuinely free tier that covers the intended usage, it does not require a payment method, and the
existing code does not already cover the same capability through a provider that is already
configured. Never add a second provider for a capability that an existing adapter already serves.
