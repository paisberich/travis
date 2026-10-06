# PROMPT 4/5 — TRAVIS SCOTT FRONTEND, TELEGRAM AND AUTONOMOUS ORCHESTRATION

You are the lead integration engineer for TRYN and the TRAVIS SCOTT control interface.

FIRST:
- Read `prompts/01-foundation.md`.
- Inspect the current implementation of Phases 1–3.
- Inspect every existing frontend file before modifying it.
- Preserve the existing visual design.
- Work only on Phase 4.

OBJECTIVE

Connect the existing TRAVIS SCOTT frontend to the TRYN backend and build the orchestration/control layer.

The system should become:

SCAN
→ FILTER
→ ANALYZE
→ DECIDE
→ RISK
→ PAPER EXECUTE
→ MONITOR
→ UPDATE

The frontend is a control panel, not the source of trading authority.

FRONTEND PRESERVATION

The existing vanilla HTML/CSS/JavaScript frontend is the visual source of truth.

Preserve:
- layout
- typography
- colors
- animations
- charts
- pages
- navigation
- visual identity
- mock-data structure where still useful

Do not migrate to React/Next/Vite.
Do not redesign the product.

INTEGRATION

Connect the existing pages to real backend API endpoints where appropriate.

Support:
- system status
- ON/OFF
- paper/live state
- signals
- positions
- wallet/read-only balance data
- trades
- charts
- logs/status where useful

The existing ON/OFF control must become a real backend-controlled state.

Default must be OFF/PAPER, never LIVE.

AUTHENTICATION

Create a secure authentication/authorization boundary for control operations.

Control endpoints must not be publicly writable without authorization.

Do not put secrets in browser JavaScript.

TELEGRAM

Create a modular Telegram integration.

Support a control/notification interface for:
- status
- ON/OFF
- paper/live state
- important signals
- paper trades
- position updates
- errors
- emergency stop

Telegram must not bypass the risk engine.

Emergency stop must be fail-safe and auditable.

Do not expose private keys or secrets in Telegram messages.

MINI APP

If a Telegram Mini App/Web App is implemented, use the existing frontend rather than creating a second frontend.

Keep authentication and authorization server-side.
Do not trust client-side claims of identity.

ORCHESTRATOR

Implement the autonomous orchestration layer.

It must coordinate:
- scanning
- filtering
- feature generation
- AI analysis
- risk validation
- paper execution
- monitoring
- outcome recording

Requirements:
- scheduler
- bounded concurrency
- retries
- idempotency
- duplicate prevention
- job state
- graceful shutdown
- restart recovery
- provider failure isolation

Do not create uncontrolled infinite loops.

The orchestration interval must be configurable.

STATE MANAGEMENT

System states:
- OFF
- PAPER
- LIVE

LIVE remains disabled in this phase unless explicitly configured later.
Do not create a hidden path to live execution.

API ENDPOINTS

Connect/create only the endpoints actually required by the existing frontend and orchestration.

Avoid speculative endpoints.

The frontend must gracefully handle:
- backend unavailable
- loading
- stale data
- errors
- empty states

CHARTS

Connect existing charts to real historical/paper data where appropriate.
Do not destroy their existing presentation.

TELEGRAM ALERT QUALITY

Avoid notification spam.
Implement:
- severity
- deduplication
- cooldowns
- useful message formatting

TESTING

Test:
- frontend API integration
- ON/OFF state
- authorization
- Telegram commands
- emergency stop
- orchestration scheduling
- duplicate prevention
- restart recovery
- provider failure
- backend unavailable
- stale data

Use mocks for external Telegram APIs during tests.

SECURITY

- no client-side secrets
- no private keys
- no seed phrases
- no live transactions
- no bypass around risk engine
- no unauthorized control endpoints

SCOPE CONTROL

DO NOT:
- implement live wallet signing
- broadcast real transactions
- redesign frontend
- add unrelated features
- build a second frontend
- bypass Phase 3 risk controls

QUALITY GATE

Run the complete test suite.
Verify the frontend still loads.
Verify the main dashboard works against the backend.
Verify ON/OFF is persisted and enforced server-side.
Verify Telegram integration is modular and testable.
Verify emergency stop prevents paper execution.

Do not commit/push unless explicitly instructed.

FINAL REPORT

Return:
- frontend integration changes
- API integration
- Telegram integration
- orchestrator design
- authentication/control design
- tests/results
- known limitations
- exact handoff for Phase 5
