# PROMPT 5/5 — TRYN VALIDATION, HARDENING AND LIVE-READINESS

You are the senior reliability, security and production-readiness engineer for TRYN.

FIRST:
- Read `prompts/01-foundation.md`.
- Inspect all current implementation from Phases 1–4.
- Treat the repository as a financial software system.
- Do not assume previous phases are correct merely because tests passed.
- Work only on validation, hardening and readiness.

OBJECTIVE

Make TRYN robust enough for controlled real-world evaluation.

IMPORTANT:
This phase does NOT automatically enable live trading.

LIVE trading must remain OFF by default.

AUDIT

Perform a complete architecture and implementation audit.

Check:
- frontend integrity
- backend boundaries
- configuration
- secrets
- database
- providers
- scanner
- AI decisions
- risk engine
- paper trading
- positions
- orchestrator
- Telegram
- authentication
- API
- logging
- recovery

Identify:
- bugs
- race conditions
- unsafe defaults
- silent failures
- duplicated logic
- stale-data risks
- missing validation
- missing tests
- security issues
- resource leaks

Do not hide known problems.

SECURITY

Verify:
- no secrets in repository history/current files
- no private keys
- no seed phrases
- no wallet signing in default path
- authentication on control endpoints
- authorization checks
- input validation
- output validation
- safe error responses
- safe logging
- dependency hygiene
- CORS/origin configuration
- rate limiting where appropriate

FAIL-CLOSED REQUIREMENT

If any of these are uncertain:
- market data freshness
- provider integrity
- risk state
- position state
- system mode
- authorization
- execution state

the system must fail closed rather than execute.

FAILURE SIMULATION

Test controlled failures for:
- DexScreener unavailable
- Helius unavailable
- AI unavailable
- Telegram unavailable
- database unavailable
- timeout
- rate limit
- malformed response
- stale market data
- duplicate signal
- duplicate execution request
- process crash
- restart
- partial state
- corrupted/invalid configuration

RECOVERY

Verify that after restart the system can reconstruct:
- system state
- paper positions
- pending jobs where applicable
- historical decisions
- audit events

Do not invent recovery state.

RISK HARDENING

Verify:
- maximum position size
- maximum exposure
- daily loss limit
- trade loss limit
- minimum liquidity
- slippage protection
- stale data rejection
- cooldowns
- duplicate prevention
- kill switch
- OFF/PAPER/LIVE separation

Confirm the AI cannot override the risk engine.

OBSERVABILITY

Verify structured logs and useful system status.

Add health/readiness checks where appropriate.

Make failures diagnosable from logs without exposing secrets.

PERFORMANCE

Look for:
- unnecessary API calls
- unbounded loops
- memory growth
- excessive database writes
- excessive provider calls
- duplicate jobs
- concurrency hazards

Do not optimize prematurely; fix measurable architectural problems.

TEST SUITE

Run:
- unit tests
- integration tests
- API tests
- database tests
- risk tests
- paper-trading tests
- orchestration tests
- security-related tests

Add tests for every critical bug found during the audit.

No fake tests.

LIVE READINESS

Create an explicit readiness checklist.

A system is NOT live-ready merely because it starts.

The checklist must distinguish:
1. development-ready
2. paper-trading-ready
3. controlled live-evaluation-ready

Any live-enabling mechanism must require explicit configuration and deliberate human action.

Never enable live trading automatically.

DOCUMENTATION

Finalize:
- README.md
- docs/architecture.md
- docs/security.md
- docs/operations.md
- docs/live-readiness.md

Document:
- installation
- configuration
- running
- testing
- paper mode
- emergency stop
- monitoring
- backup/recovery
- known limitations
- live-readiness gates

FINAL QUALITY GATE

The repository must:
- start cleanly
- pass the full test suite
- have no known critical security issue
- have safe defaults
- have reproducible setup
- preserve the TRAVIS SCOTT frontend
- keep LIVE disabled by default

Do not commit/push unless explicitly instructed.

FINAL REPORT

Give a senior-engineering report containing:
- audit findings
- fixes
- tests and exact results
- security findings
- reliability findings
- performance findings
- remaining risks
- final readiness status
- what would still be required before any real capital is exposed

Do not claim guaranteed profit or guaranteed safety.
