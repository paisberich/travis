TRYN — Agent Handoff Log

Handoff ID: HO-017

* Date: 2026-12-06
* Task ID: SEC-002 (Batch 1 final hardening micro-batch)
* From: Buffy (Freebuff agent)
* To: project owner / next TRYN engineering agent
* Status: OPEN — awaiting review; Batch 2 not started

Objective

Close only the verified Batch 1 follow-ups: audit aggregate flush on graceful shutdown, eviction
resistance for the per-source login limiter, and missing proxy/route coverage tests.

Repository state before edits

* Branch: `fix/security-batch-1`
* HEAD: `7e61bb47d52aed1f994dba9e2351d8141f3ca2b9`

Work Completed

* SEC-01: added `createAuditFlusher(app)` in `backend/index.js` and passed it to every shutdown
  controller. The aggregate is flushed after HTTP/background drain and before SQLite closes. The
  flush is synchronous, wrapped in try/catch and never aborts shutdown; repeated shutdown returns
  the first run and `flush()` resets its counters, so a rollover plus flush cannot double-count.
* SEC-03: login eviction now prefers the least-recently-used **unblocked** source. A blocked bucket
  survives rotation through one-shot sources. When every tracked source is blocked, the oldest
  blocked bucket is evicted to keep the map bounded; that residual is documented. No global failure
  cap was added, because a hard cap would allow an operator lockout.
* SEC-04: added explicit throttle tests for candidates, snapshots and reconciliation, plus HEAD,
  trailing slash, case variants and trusted-hop chains 0/1/2, including the mismatch that exposes
  the client-controlled prefix when `TRYN_TRUST_PROXY_HOPS` exceeds the real proxy chain. Health and
  readiness exclusions are unchanged.
* Documented graceful-flush behavior and the `SIGKILL`/crash loss of in-memory counters in
  `docs/security.md`, `docs/operations.md` and `docs/configuration.md`.

Verification

* `npm test`: **520 tests, 520 passed, 0 failed**, exit 0 (506 previous + 14 new).
* `npm audit` and `npm audit --omit=dev`: **0 vulnerabilities**, exit 0.
* `git diff --check`: clean, exit 0.
* GitHub Actions for `5512c0b`: run `47718699383` completed **success** for both
  `Test (Node.js 22)` and `Test (Node.js 24)`.

Remaining limitations

* `SIGKILL` or an abrupt crash still loses in-memory audit counters accumulated since the last
  persisted row/summary; graceful `SIGTERM`/`SIGINT` flushes them.
* Filling the login map entirely with blocked sources still evicts the oldest blocked bucket; the
  reset requires 10 * `TRYN_LOGIN_MAX_TRACKED_SOURCES` failed attempts at the defaults and is
  documented. Distributed per-source attempts are not globally capped by design.
* All counters and caches remain per process and in memory.

Handoff ID: HO-016

* Date: 2026-12-06
* Task ID: SEC-001 (security remediation batch 1)
* From: Buffy (Freebuff agent)
* To: project owner / next TRYN engineering agent
* Status: OPEN — awaiting review; Batch 2 not started

Objective

Remediate only SEC-01 (unauthorized-request journal flooding), SEC-02 (wallet RPC amplification),
SEC-03 (global login lockout) and SEC-04 (missing throttling for expensive reads) on a dedicated
branch from `main`, with deterministic regression tests and no change to PAPER/OFF boundaries.

Repository state before edits

* Branch created from `origin/main`: `98e88f52b7cd5732d50f834dae9514a150e6fc28`.
* Dedicated branch: `fix/security-batch-1`. No reset, rewrite or force-push of `main`.

Work Completed

* SEC-01: added `backend/system/security-audit.js`. Refused-control journal rows are deduplicated
  per `(source hash, reason, route)` in a bounded window; repeats are counted and reported in a
  window-cap or window-summary aggregate row, so persistence is bounded (at most
  `maxEventsPerWindow + 2` rows per window) without silently dropping security events. The append is
  wired through `auditRejectedControl`; no credential is recorded and sources are stored as a short
  SHA-256 reference.
* SEC-02: added TTL caching and single-flight coalescing to `backend/wallet/view.js`. Concurrent
  reads share one RPC call; successful values keep their original `retrievedAt` and are marked
  `cached: true` with `cacheAgeMs`; failures get a shorter negative TTL and are never replaced by a
  stale balance; `invalidate()` and process restart clear the cache.
* SEC-03: the login limiter is now per request source (`backend/system/client-source.js`), with a
  bounded least-recently-seen source map and per-source reset on success. An abusive source cannot
  lock out another source. Proxy trust is opt-in (`TRYN_TRUST_PROXY_HOPS`, default `0`), so
  `X-Forwarded-For` cannot rotate the bucket unless a trusted proxy is explicitly configured.
* SEC-04: added `backend/system/read-throttle.js`, one sliding-window middleware mounted on
  decisions, paper journal, reconciliation, market candidates, market snapshots, wallet and their
  Mini App equivalents. Per-source and global ceilings, bounded source map, `429 rate_limited` with
  `Retry-After`. Health, readiness, status and system-mode reads are excluded; internal service
  calls bypass HTTP. No second limiter was added to evaluate.
* Configuration, `.env.example`, security/configuration/operations documentation updated. One
  existing test was updated to the new SEC-01 semantics (12 distinct audit rows plus 6 counted
  repeats, instead of 18 rows), and the suppressed count is asserted.

Verification

* `npm test`: **506 tests, 506 passed, 0 failed**, exit 0 (486 existing + 20 new).
* `npm audit` and `npm audit --omit=dev`: **0 vulnerabilities**, exit 0.
* `git diff --check`: clean, exit 0.
* New regression files cover HTTP and unit behavior, concurrent wallet requests, TTL expiry,
  negative caching, invalidation/restart, per-source login isolation, spoofed-header resistance,
  bounded maps, Mini App routes, and preservation of the CSRF contract.
* GitHub Actions on `fix/security-batch-1`: run `47716365791` completed **success** for both
  `Test (Node.js 22)` and `Test (Node.js 24)` (commit `9f91e0a`).
* Not verified: a deployed host, real RPC latency/failure behavior, and a multi-process deployment
  (all limiters are per process).

Remaining limitations

* All counters and caches are in memory and per instance; a fleet needs a shared store.
* Distributed login attempts across many real source addresses are bounded per source, not
  globally; credential strength (SEC-05) remains a separate Batch 2 control.
* A pending audit-window aggregate is flushed on the next request in a later window; a crash before
  that loses the in-memory count, though writes remain bounded.
* Batch 2 was intentionally not started.

Handoff ID: HO-014

* Date: 2026-10-23
* Task ID: TRYN Wispbyte assigned-port configuration
* From: Buffy (Freebuff agent)
* To: project owner / next TRYN engineering agent
* Status: OPEN

Objective

Safely configure the existing Express backend to bind Wispbyte's assigned port where no `PORT` or `TRYN_API_PORT` environment value is supplied automatically, preserving local port 4100 and validating the port value.

Repository state before edits

* Branch: `feat/phase7-zero-cost-hosting`
* HEAD: `3860934b1098b8941e4558b45fd9f01dfc394c7d` (`Add isolated Railway startup checkpoints`)
* The working tree already contained extensive staged, unstaged, and untracked work, including a staged archive rename set and changes to backend, tests, docs, frontend, and `data/`. These pre-existing changes were preserved.
* A dedicated branch `fix/wispbyte-port-binding` was created from the starting branch without committing or staging files.

Evidence and implementation

* Existing config selected `TRYN_API_PORT || PORT || 4100` without validating values, and `backend/index.js` already explicitly binds Express to `0.0.0.0` through `app.listen(config.apiPort, BIND_HOST, ...)`.
* Wispbyte official [static website guide](https://wispbyte.com/kb/static-web-server) tells users to find and copy the server port; its documented example binds to `0.0.0.0`. [Startup settings](https://wispbyte.com/kb/startup-settings) documents panel startup configuration. The official material reviewed does not promise automatic `PORT` injection, or prove that an assigned port alone guarantees public reachability/forwarding.
* Previous runtime observation supplied by the owner found both `PORT` and `TRYN_API_PORT` NOT_SET on Wispbyte; this is an owner-provided observation, not a new runtime test here.
* Changed `backend/config/index.js` to select `TRYN_API_PORT`, then `PORT`, then `4100`, with strict decimal-integer validation in the valid TCP port range 1–65535. Invalid values now produce a clear error naming the configured variable.
* Kept server binding explicit on `0.0.0.0`; added/updated port config tests for local default, precedence, assigned port, and invalid inputs. The child-process port test now simulates the Wispbyte scenario with only `TRYN_API_PORT` set and `PORT` absent.
* Updated `docs/deployment.md` to instruct configuring `TRYN_API_PORT` to the Wispbyte panel-assigned port if no environment value is injected, and warns that app port configuration does not confirm network mapping/reachability.

Files changed for HO-014

* `backend/config/index.js`
* `tests/phase5-oracle-readiness.test.js`
* `docs/deployment.md`
* This handoff entry in `coordination/HANDOFF.md`

Verification

* `node --test tests/phase5-oracle-readiness.test.js` — **22 passed, 0 failed** after the port validator correction; port-specific tests pass for precedence, 1–65535 validation, local default 4100, and a child process configured with `TRYN_API_PORT` while `PORT` is absent.
* Final pre-commit verification: focused port tests **3/3 passed**; related archived Railway/hosting tests **10/10 passed**; full `npm test` **466/466 passed**. The archived diagnostic path and hosting-documentation assertion maintenance fixes remain separate from the port-binding commit scope.
* `git diff --check && git diff --cached --check` passed.
* No secret values were read or emitted. No hosting setting was changed, and no deployment or external network/API call was made.
* Existing safety defaults were not changed: PAPER remains default, LIVE remains rejected, and Telegram polling retains its explicit-off-by-default behavior.

Current state and uncertainty

* Required deployment configuration if Wispbyte does not inject port env: set `TRYN_API_PORT` in Wispbyte's startup/environment settings to the exact port displayed by the panel, e.g. `14677`; do not set a Wispbyte-specific literal in general application code.
* External reachability remains unverified: provider documentation and this source change cannot establish whether the Wispbyte panel routes the assigned port to public ingress, whether extra forwarding is necessary, or whether the selected server type permits the chosen HTTP service. Verify that mapping with Wispbyte panel configuration/official support docs before claiming public deployment success. No deployment is authorized by this task.

Required next action

The full suite and focused checks are green. Commit only the Wispbyte port-binding hunks from `backend/config/index.js`, `tests/phase5-oracle-readiness.test.js`, `docs/deployment.md`, and this HO-014 entry on `fix/wispbyte-port-binding`; leave all other staged/unstaged/untracked work untouched. Public Wispbyte reachability remains unverified.

Acceptance criteria

* `TRYN_API_PORT` supports explicit assigned port; `PORT` fallback continues to work; absent values preserve local 4100.
* Invalid values fail config creation clearly; the listener binds to `0.0.0.0`.
* Focused readiness passes; the full suite must be green before a narrowly scoped commit. No external deployment occurs.

⸻

Handoff ID: HO-015

* Date: 2026-12-06
* Task ID: CI-001
* From: Buffy (Freebuff agent)
* To: project owner / next TRYN engineering agent
* Status: OPEN

Objective

Establish a reproducible Node.js >= 22 CI baseline for the existing TRYN suite and document the security boundaries the README already referenced, without changing application behaviour, the trading strategy, mocks or any credential.

Repository state before edits

* Branch: `freebuff/1f97677b1c1cc26c6beb0335`
* HEAD: `7daf5fcb24704a3c58d64fe8bb2b47863c8a0e33` (Merge origin/main into PAPER-only hardening)
* Working tree clean; the repository had no `.github` directory.

Work Completed

* Added `.github/workflows/ci.yml`: `npm ci` then `npm test` on `pull_request`, `push` and `workflow_dispatch`, on Node.js 22 and 24 (`ubuntu-latest`), with read-only token permissions, per-ref concurrency cancellation and a 15-minute job timeout. No secret or external service is referenced.
* Confirmed the suite needs no real credentials or network: it uses deterministic provider mocks, temporary SQLite databases and the fixed test-only token in `tests/helpers/operator.js`, and Telegram polling stays off.
* Added `docs/security.md`, which README already linked and `tests/phase7-hosting-decision.test.js` asserts. It records the implemented authorization, session, Telegram, provider, logging and secret-handling boundaries and their per-process limitations. No application code changed.
* Patched two vulnerable transitive packages with `npm audit fix`: `body-parser` 2.3.0 -> 2.4.0 (GHSA-27r3-jxmh-p828, high) and `qs` 6.16.0 -> 6.17.1 (GHSA-6pq8-jhm2-2vcw, moderate). Both remain inside express 5.2.1's declared ranges (`^2.2.1`, `^6.14.0`); `express` and `package.json` are unchanged.

Files Changed

* `.github/workflows/ci.yml` (new)
* `docs/security.md` (new)
* `package-lock.json` (two transitive versions only)
* `README.md`, `coordination/TASK.md`, `coordination/STATUS.md`, `coordination/HANDOFF.md`

Verification

* Checks performed: `npm ci` before and after the lockfile update, full `npm test`, `npm audit`, and a YAML parse of the workflow file.
* Actual results: `npm ci` exit 0 both times (Node v24.22.1 / npm 11.19.1). Baseline `npm test`: 486 tests, 485 passed, 1 failed with `ENOENT docs/security.md`. After the fix: 486 tests, 486 passed, 0 failed, exit 0. `npm audit` reported 2 vulnerabilities before and 0 after.
* Checks not performed: the workflow has not run on GitHub Actions (the branch was not pushed from this environment), Node.js 22 was not executed locally, and no deployed host, real provider, Telegram account or browser rendering was exercised.

Current State

The suite is green locally and the CI definition parses as valid YAML. Remote CI is not yet proven: the first run requires a push or pull request.

Blockers

None in the repository. The first GitHub Actions run stays unverified until the branch is pushed or a pull request is opened.

Required Next Action

Push the branch (or open a pull request) and confirm both matrix jobs pass on GitHub; record the run reference here.

Acceptance Criteria

* `npm ci` installs from `package-lock.json` on Node.js 22 and 24 without extra secrets.
* `npm test` passes in both matrix jobs.
* No application behaviour, trading strategy, mock or LIVE constraint changes in this intervention.

Additional Context

README (Install and run), `docs/security.md`, `docs/live-readiness.md`, CI-001 in `coordination/TASK.md`.

⸻


Purpose

This file records asynchronous handoffs between development agents.

Every handoff must provide enough information for another agent to continue without relying on private chat history or assumptions.

Handoff Rules

1. Record a handoff whenever a task changes owner, reaches review, becomes blocked, or requires another agent’s action.
2. Reference the task ID from TASKS.md.
3. Describe observed facts separately from assumptions and recommendations.
4. List the exact files changed.
5. Report only tests and checks that were actually performed.
6. Never include credentials, private keys, seed phrases, or other secrets.
7. The receiving agent must acknowledge the handoff by updating the relevant task or creating a new handoff entry.
8. A handoff does not automatically trigger or notify another agent unless a supported integration is configured.

Handoff Template

Copy this template for each new handoff.

⸻

Handoff ID: HO-XXX

* Date: YYYY-MM-DD
* Task ID: COORD-XXX
* From: Agent name
* To: Agent name or project owner
* Status: OPEN / ACKNOWLEDGED / RESOLVED

Objective

Describe the task and the intended outcome.

Work Completed

List the actual changes completed.

Files Changed

List repository-relative paths.

Verification

* Checks or tests performed:
* Actual results:
* Checks not performed:

Current State

Describe the current implementation state and any known limitations.

Blockers

List unresolved problems, missing permissions, dependencies, or required decisions.

Write None if no blockers are known.

Required Next Action

State one specific action for the receiving agent.

Acceptance Criteria

List the conditions that must be met before the task can be considered complete.

Additional Context

Include relevant documentation or coordination-file references. Do not paste secrets or unnecessary chat history.

⸻

Open Handoffs

Handoff ID: HO-001

* Date: 2026-10-12
* Task ID: COORD-001 (Phase 3 security remediation; no ID exists in TASKS.md yet)
* From: Buffy (Freebuff agent)
* To: project owner / next agent reviewing PR #2
* Status: OPEN

Objective

Remediate the Phase 3 audit findings R1 (state-changing endpoints were unauthenticated), R2
(the operator surface must fail closed) and R3 (configuration was incompletely documented), under
a strict zero-cost policy, without enabling LIVE mode and without touching the frontend.

Work Completed

* Every state-changing route now sits behind one fail-closed operator gate: it answers
  `503 control_disabled` when `TRYN_CONTROL_TOKEN` is not configured, `401 unauthorized` (journaled
  without the presented value) when the `x-tryn-control-token` header is missing or wrong, and
  behaves as before when the token matches. The check runs before body validation and before the
  evaluate rate/concurrency guard, so an anonymous caller cannot probe limits or consume the
  bounded-resource window.
* `GET /api/status` and `GET /api/intelligence/status` publish the header name, the protected-route
  list and `failClosed: true` — never the credential. Read-only routes remain public.
* Added `docs/configuration.md`: every environment variable with its default, the provider mapping
  for each service the operator named, the operator-control contract, and the free-tier status of
  every provider. README and docs/architecture.md updated to match.
* Added regression tests for both findings and extended the smoke script.

Files Changed

* `backend/app.js`
* `tests/phase3-operator-auth.test.js` (new)
* `tests/helpers/operator.js` (new)
* `tests/phase3.test.js`, `tests/phase3-remediation.test.js`, `tests/phase3-hardening.test.js`,
  `tests/market-intelligence.test.js` (operator credential wired through existing tests; no
  assertion was changed, weakened or removed)
* `scripts/smoke-phase3-hardening.js`
* `docs/configuration.md` (new), `docs/architecture.md`, `README.md`

Verification

* Checks performed: `npm test` and `node scripts/smoke-phase3-hardening.js`.
* Actual results: 118 tests passed, 0 failed, exit 0; smoke printed `SMOKE OK`, exit 0.
* Checks not performed: no live provider call, no credential verification against a real account,
  and no LIVE-mode run (prohibited for this task).

Current State

Phase 3 is closed with an authenticated, fail-closed control surface. The workspace has no
configured environment file, so every credential is unset here and all state-changing routes are
disabled until the operator sets `TRYN_CONTROL_TOKEN`.

Blockers

`.env.example` cannot be edited from this environment (the host protects `.env*` files), so the
new variables are documented in `docs/configuration.md` and README instead of the template. The
operator must add secrets through Settings -> Environment, not to that file.

Required Next Action

Configure `TRYN_CONTROL_TOKEN` in the runtime environment, then review PR #2 with the operator
credential in place and confirm the state-changing routes answer `401`/`200` as documented.

Acceptance Criteria

* Operator token configured and the documented status codes reproduced against a running server.
* Free-tier limits for Helius and the decision provider confirmed in their own dashboards.

Additional Context

`README.md` (operator control boundary), `docs/configuration.md`, `docs/architecture.md`.

Handoff ID: HO-002

* Date: 2026-10-12
* Task ID: COORD-002 (Phase 4 component 1: persistent backend-controlled ON/OFF; no ID exists in TASKS.md yet)
* From: Buffy (Freebuff agent)
* To: project owner / next agent working on Phase 4
* Status: OPEN

Objective

Replace the frontend's local-only ON/OFF button with a persistent, backend-controlled operational
state, add a secure browser path to the existing operator authority, and connect the existing home
page without redesigning it — on a dedicated Phase 4 branch, at zero cost, and without the ability
to enable live trading.

Work Completed

* Persisted operational state in SQLite (`system_metadata`, key `operational_state`) with an
  append-only audit table `operational_state_events` in migration `0006-phase4-operational-state`.
  A new or unrecorded installation starts OFF, the recorded value survives a restart, and an
  unreadable value reads back as OFF with a `stateError` (fail closed).
* `GET /api/system/mode` (public, read-only) and `POST /api/system/mode` (operator authority,
  `400 invalid_mode` / `401 unauthorized` / `403 invalid_csrf` / `503 control_disabled`).
* OFF blocks new discovery scans and new evaluation cycles (`409 system_off`, plus a pipeline-level
  block and an entry guard), so no new paper position can be opened. OFF is flatten-only: open paper
  positions stay open and accounted for, and monitoring/closing them stays available. The risk gate,
  the kill switch and the LIVE rejection are untouched and independent.
* Browser session: `POST /api/auth/session` exchanges the operator credential for an `HttpOnly`,
  `SameSite=Strict` cookie plus a CSRF value echoed in `x-tryn-csrf`; `GET` reports the session and
  `DELETE` ends it. Only SHA-256 digests are stored, failed logins are throttled, and the credential
  is never embedded in, sent to or stored by the browser.
* Same-origin serving of the existing assets from an explicit allowlist, so the session cookie needs
  no cross-origin policy and `.env`, the database and the backend sources stay unreachable.
* The home power button renders the backend state, shows a pending state while saving, updates only
  after the server confirms, keeps the last confirmed state on failure, and reveals an operator-key
  form on `401`/`403`. Visual design unchanged.

Files Changed

* `backend/system/operational-state.js` (new), `backend/auth/sessions.js` (new),
  `backend/frontend/assets.js` (new)
* `backend/db/index.js`, `backend/config/index.js`, `backend/app.js`, `backend/index.js`,
  `backend/intelligence/index.js`
* `api-client.js` (new), `home.js`, `index.html`, `style.css`
* `tests/phase4-operational-state.test.js` (new), `tests/phase4-operator-session.test.js` (new),
  `scripts/smoke-phase4-state.js` (new), `scripts/smoke-phase3-hardening.js` (extended)
* `README.md`, `docs/configuration.md`, `docs/architecture.md`, `coordination/HANDOFF.md`

Verification

* Checks performed: `npm test`, `node scripts/smoke-phase3-hardening.js` and
  `node scripts/smoke-phase4-state.js`.
* Actual results: recorded by the coordinator in this component's final report; not restated here.
* Checks not performed: no live provider call, no deployed-environment test, and no LIVE-mode run
  (prohibited for this task).

Current State

Component 1 is implemented on `feat/phase4-operational-state`, branched from the Phase 3 head
`d3149c6`. PR #2 stays open, draft and unmerged. The operational state is OFF for a fresh database,
and in an environment with no configured `TRYN_CONTROL_TOKEN` every state-changing route is disabled,
so the control panel can read state but not change it.

Blockers

None. `.env.example` still cannot be edited from this environment (the host protects `.env*` files),
so the new variables are documented in `docs/configuration.md`; the operator adds secrets through
Settings -> Environment, not to that file.

Required Next Action

Set `TRYN_CONTROL_TOKEN` in the runtime environment and confirm the control panel reads OFF, switches
to ON with an operator session, and reports a recoverable error when the credential is wrong.

Acceptance Criteria

* The mode survives a restart and every change appears in the audit trail without any credential.
* An unauthorized caller cannot change the state or start a scan or evaluation.
* The remaining Phase 4 components (per-operator identity, Telegram, orchestrator) are not started
  in this branch.

Additional Context

`README.md` (operational state and operator control boundary), `docs/configuration.md` (operational
state and browser session sections), `docs/architecture.md`.

Handoff ID: HO-003

* Date: 2026-10-13
* Task ID: COORD-003 (Phase 4 component 2: real intelligence signals on the existing home page)
* From: Buffy (Freebuff agent)
* To: project owner / next agent working on Phase 4
* Status: OPEN

Objective

Surface the real persisted backend intelligence records on the existing home page without
redesigning it, without inventing a route or a schema, without any mock fallback, and without
starting a scan, an evaluation, an AI provider call or a paper entry — on a dedicated branch based
on the Phase 4 component 1 head, at zero cost, with LIVE mode still impossible.

Work Completed

* Added an INTELLIGENCE SIGNALS section to `index.html` between RECENT ACTIVITY and the bottom
  spacer. The TRAVIS SCOTT wordmark, header, status row, ON/OFF control, metric grid, activity
  panel, navigation and scripts are unchanged, and no separate page or navigation entry exists.
* Source of truth (inspected, not assumed): `GET /api/intelligence/decisions`, a public read-only
  route added in Phase 3, returning `{ liveTradingEnabled, decisions, riskDecisions }` from the
  persisted `decision_records` and `risk_decisions` tables. One row per persisted decision record;
  the newest recorded risk verdict for the same mint is shown next to it. Absent fields stay
  absent, the displayed risk words are the recorded `allowed`/`executable` flags themselves, and
  nothing is labelled approved to trade.
* Empty, error and malformed states are distinct: a successful read with no records shows an empty
  panel, an unreachable backend or a refused request shows the failure (including the server's own
  message), and a 200 with an unexpected body is reported as unreadable. No mock signals exist to
  fall back to (`mock-data.js` has no `signals` section).
* Refresh merges by the record's own id, so a refresh cannot duplicate a record. The section states
  whether new signals can be generated, so stored history is not mistaken for activity while OFF or
  while the operational state is unverified.
* The ON/OFF operational gate, the operator gate, the browser session, the risk gate and the kill
  switch are untouched; the page reads and never calls a state-changing or work-starting route.

Files Changed

* `index.html`, `style.css`, `home.js`, `api-client.js`
* `tests/phase4-home-signals.test.js` (new), `tests/phase4-frontend-dom.test.js` (the page now makes
  one extra read-only request; its assertions were extended, none weakened)
* `README.md`, `docs/frontend-inventory.md`, `coordination/HANDOFF.md`

Verification

* Checks performed: `npm test` (including the 13 new signals tests), `node scripts/smoke-phase3-hardening.js`
  and `node scripts/smoke-phase4-state.js`.
* Actual results: recorded by the coordinator in this component's final report; not restated here.
* Checks not performed: no live provider call, no deployed-environment test, no browser rendering
  of the real page (the shipped scripts run against a stub DOM in the tests) and no LIVE-mode run
  (prohibited for this task).

Current State

Implemented on `feat/phase4-home-signals`, branched from `1c804f2` (the Phase 4 component 1 head).
`main` is untouched, PR #2 stays open and unmerged, and no dependency, credential or paid service
was added.

Blockers

None. Note that the section shows the stored history the backend already has: with a fresh database
it is empty until an operator turns the system ON and an evaluation records a decision.

Required Next Action

Review the section on a running instance with a persisted record (turn the state ON, run one
bounded evaluation, then load the home page) and confirm the row matches that record.

Acceptance Criteria

* The row values equal the persisted `decision_records` and `risk_decisions` values for the shown
  record, including the mint, classification, confidence, rationale and recorded timestamp.
* No reading of the page adds a decision, a risk or a paper row, and the gated routes still refuse
  new work while OFF.
* The remaining Phase 4 components (per-operator identity, Telegram, orchestrator) are not started
  in this branch.

Additional Context

`README.md` (Phase 4 handoff and known limitations), `docs/frontend-inventory.md`,
`tests/phase4-home-signals.test.js`.

Handoff ID: HO-004

* Date: 2026-10-13
* Task ID: COORD-004 (Phase 4 component 3: Positions page on real paper-trading data)
* From: Buffy (Freebuff agent)
* To: project owner / next agent working on Phase 4
* Status: OPEN

Objective

Connect the existing Positions page to the persisted paper-trading positions, read-only, without
creating, modifying, closing or fabricating anything, without redesigning the page, and at zero
cost.

Work Completed

* Source of truth (inspected, not assumed): `GET /api/paper/positions` (existing public read-only
  route) returns `{ simulated, liveTradingEnabled, openPositions, recentPositions }` from the
  persisted `paper_positions` table, and `GET /api/paper/positions/:positionId/outcomes` returns the
  recorded checkpoints of one position. No endpoint was added and no backend file was changed.
* Each card is one persisted position: stored mint, stored symbol (only when the record has one),
  stored status (OPEN/CLOSED from the record), entry price, quantity, committed notional, marked or
  exit price, entry fee, unrealized P&L for open rows, realized P&L and exit reason for closed rows,
  and the opened/closed/updated timestamps. An absent value renders as `—`, never as zero, and no
  figure is recomputed.
* The chart is drawn only from recorded outcome checkpoints (the stored entry fill price plus every
  checkpoint with a real observation). A position without one shows an explicit note instead of a
  line, and a failed outcomes read is reported as unavailable.
* Empty, error and unreadable states are distinct; the page never falls back to a mock position
  (the mock `positions` section was removed from `mock-data.js`), refreshing merges by position id
  so nothing is duplicated, and the section states whether new positions can be opened at all.
* Read-only throughout: loading or refreshing the page issues only `GET`s to the two paper routes
  and the public system-mode read, and a no-mutation test asserts every pipeline table is unchanged.

Files Changed

* `positions.html`, `positions.js`, `style.css`, `api-client.js`, `mock-data.js`
* `tests/phase4-positions.test.js` (new)
* `README.md`, `docs/frontend-inventory.md`, `coordination/HANDOFF.md`

Verification

* Checks performed: `npm test` (including the 14 new positions tests),
  `node scripts/smoke-phase3-hardening.js` and `node scripts/smoke-phase4-state.js`.
* Actual results: recorded by the coordinator in this component's final report; not restated here.
* Checks not performed: no live provider call, no deployed-environment test, no browser rendering of
  the real page (the shipped scripts run against a stub DOM in the tests) and no LIVE-mode run.

Current State

Implemented on `feat/phase4-positions`, branched from `7e35d47` (the component 2 head). `main` is
untouched, PR #2 stays open and unmerged, and no dependency, credential or paid service was added.

Blockers

None. With a fresh database the page is empty until an operator turns the system ON and a bounded
evaluation opens a paper position.

Required Next Action

Review the page on a running instance with one open and one closed paper position and confirm each
card matches its `paper_positions` row.

Acceptance Criteria

* Every displayed value equals the persisted row or the recorded checkpoint it comes from, with
  simulated P&L labelled as paper and no recomputed or invented figure.
* Reading or refreshing the page mutates no table and starts no scan, evaluation, provider call,
  open, close or mark-to-market.
* The Trades, Wallet and Settings pages are not started in this branch.

Additional Context

`README.md` (Phase 4 handoff and known limitations), `docs/frontend-inventory.md`,
`tests/phase4-positions.test.js`.

Do not infer that another agent has received or completed work unless that has been verified.

Resolution Rules

A handoff can be marked RESOLVED only when:

* The receiving agent has addressed the requested action.
* Relevant changes are recorded in GitHub.
* Verification results are documented.
* The associated task status is updated in TASKS.md.

If the work cannot proceed, keep the handoff open and record the blocker.

Conflict Handling

If the receiving agent finds conflicting changes or ambiguous instructions:

1. Stop edits to the affected files.
2. Document the conflict.
3. Refer to DECISIONS.md.
4. Request clarification from the project owner when necessary.
5. Resume only when ownership and scope are clear.
