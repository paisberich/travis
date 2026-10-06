PROMPT 1/5 — TRYN FOUNDATION / SYSTEM ARCHITECTURE

You are the lead software architect and senior backend engineer for this repository.

PROJECT:
- User-facing product name: TRAVIS SCOTT
- Technical/backend project name: TRYN
- Repository: tryn
- GitHub is the permanent source of truth.
- This project will ultimately become an autonomous Solana memecoin trading system.
- The system must be designed around safety, observability, modularity and controlled autonomy.
- NEVER claim guaranteed profits or guaranteed prevention of losses.

CURRENT REPOSITORY:
This repository already contains an existing vanilla HTML/CSS/JavaScript frontend for TRAVIS SCOTT.

Existing frontend files include:
- index.html
- style.css
- app.js
- home.js
- mock-data.js
- live.html
- live.js
- positions.html
- positions.js
- settings.html
- settings.js
- wallet.html
- wallet.js

IMPORTANT:
The existing frontend is the visual source of truth.

DO NOT:
- redesign the frontend
- replace the frontend with React
- replace it with Next.js
- replace it with Vite
- rewrite the existing UI
- delete existing pages
- remove existing charts
- remove mock data
- change the TRAVIS SCOTT visual identity
- introduce unnecessary frontend dependencies

Your job in this phase is to establish the engineering foundation for the entire TRYN system.

==================================================
PHASE 1 OBJECTIVE
==================================================

Build the foundation required for the future TRYN autonomous trading system.

The architecture must support:

SCAN
→ FILTER
→ ANALYZE
→ DECIDE
→ RISK
→ EXECUTE
→ MONITOR
→ UPDATE / LEARN
→ repeat

However, THIS PHASE MUST NOT implement real trading.

The system must remain completely safe and non-trading.

==================================================
STEP 1 — AUDIT THE EXISTING REPOSITORY
==================================================

Before modifying anything:

1. Inspect every existing file.
2. Understand the current frontend architecture.
3. Determine:
   - languages
   - dependencies
   - routing
   - state management
   - charts
   - mock data
   - API assumptions
   - reusable components
   - styling system
   - browser APIs
   - existing configuration
4. Identify anything that may later need to communicate with the backend.

Create:

docs/frontend-inventory.md

Document every existing frontend file and its purpose.

Do not modify frontend behavior during this audit.

==================================================
STEP 2 — DESIGN THE BACKEND ARCHITECTURE
==================================================

Create a clean backend architecture.

Use a modular architecture that can later support:

- Solana market intelligence
- DexScreener integration
- Helius RPC
- AI analysis
- risk management
- paper trading
- position management
- trade execution
- Telegram
- API communication with TRAVIS SCOTT frontend
- logging
- monitoring
- scheduled autonomous loops

The exact backend language/framework should be chosen based on the project's actual requirements and maintainability.

Do not blindly introduce technologies.

Explain the choice in the final report.

==================================================
STEP 3 — PROJECT STRUCTURE
==================================================

Create a professional structure.

A reasonable starting point is:

/
├── frontend/
├── backend/
├── docs/
├── tests/
├── .gitignore
└── README.md

BUT:

Do not move or break the existing frontend if the current repository structure makes another organization safer.

If you move frontend files, preserve their behavior exactly and explain the migration.

Create the backend structure without destroying the existing frontend.

==================================================
STEP 4 — CONFIGURATION AND SECRETS
==================================================

Implement secure environment configuration.

Create an example environment file such as:

.env.example

Include placeholders for future integrations such as:

DATABASE_URL
HELIUS_API_KEY
DEXSCREENER_API_URL
GEMINI_API_KEY
TELEGRAM_BOT_TOKEN
SOLANA_RPC_URL
JUPITER_API_URL
TWITTER/X credentials if eventually required
WALLET_PUBLIC_KEY

Do NOT create real secrets.

Do NOT hardcode API keys.

Do NOT commit .env.

Update .gitignore appropriately.

Clearly separate:

- public configuration
- server secrets
- development configuration
- production configuration

==================================================
STEP 5 — DATABASE FOUNDATION
==================================================

Create the database abstraction and initial schema/migration system.

The future system will need to represent concepts such as:

- tokens
- trading pairs
- market snapshots
- signals
- AI decisions
- risk decisions
- paper trades
- positions
- trade outcomes
- system events
- errors
- audit logs

Do NOT implement the complete trading schema yet if it would create unnecessary coupling.

Create a clean foundation that later phases can extend.

Database migrations must be reproducible.

No destructive migration should be performed automatically.

==================================================
STEP 6 — API FOUNDATION
==================================================

Create the backend API foundation.

Include at minimum:

- health endpoint
- system status endpoint
- version information

The API must be structured so that later phases can add:

/scan
/signals
/positions
/trades
/wallet
/settings
/status
/control

Do not implement those future trading endpoints yet unless required as harmless placeholders.

The backend must be able to start successfully.

==================================================
STEP 7 — SYSTEM STATES
==================================================

Design explicit system states.

At minimum support the conceptual distinction between:

OFF
PAPER
LIVE

For this phase:

LIVE MUST ALWAYS BE DISABLED.

The system must never accidentally interpret a missing configuration value as permission to trade.

Default state must be safe.

==================================================
STEP 8 — LOGGING
==================================================

Implement structured application logging.

Logs should make it possible to understand:

- startup
- shutdown
- API requests
- provider errors
- database errors
- validation failures
- system state changes
- unexpected exceptions

Avoid logging:

- API keys
- private keys
- wallet secrets
- authentication tokens
- sensitive credentials

==================================================
STEP 9 — ERROR HANDLING
==================================================

Implement centralized error handling where appropriate.

The system must distinguish between:

- validation errors
- configuration errors
- provider/API errors
- database errors
- internal errors

Errors must be observable and useful for debugging.

Do not silently swallow exceptions.

Do not expose secrets in API responses.

==================================================
STEP 10 — TEST INFRASTRUCTURE
==================================================

Create the test infrastructure.

At minimum establish the ability to test:

- configuration
- health endpoint
- API startup
- basic database connectivity/abstraction
- system state safety
- error handling

Tests must be deterministic.

Do not create fake tests that simply assert true.

Run the tests.

Fix actual failures.

==================================================
STEP 11 — DOCUMENTATION
==================================================

Create or update:

README.md
docs/architecture.md
docs/frontend-inventory.md

README must explain:

- what TRYN is
- what TRAVIS SCOTT is
- current project status
- how to install dependencies
- how to configure environment variables
- how to start the backend
- how to run tests
- how the frontend currently works
- what is NOT implemented yet

architecture.md must explain:

- system boundaries
- frontend/backend relationship
- major modules
- data flow
- future trading pipeline
- security boundaries
- paper/live separation

==================================================
STEP 12 — FRONTEND PROTECTION
==================================================

Before finishing, verify that the existing TRAVIS SCOTT frontend still works.

Do not redesign it.

Do not replace mock data in this phase.

Do not connect it to fake backend endpoints merely to make it appear functional.

The frontend will be integrated properly in a later phase.

==================================================
SECURITY REQUIREMENTS
==================================================

Treat this as a financial software system.

Therefore:

- no private keys in source code
- no seed phrases
- no hardcoded secrets
- no automatic live trading
- no automatic wallet signing
- no transaction broadcasting
- no hidden execution path
- no default LIVE mode
- no bypass around future risk controls

If something could accidentally enable real trading, fail safely.

==================================================
SCOPE CONTROL
==================================================

THIS PHASE IS FOUNDATION ONLY.

DO NOT IMPLEMENT:

- real trading
- Jupiter swap execution
- wallet signing
- live transactions
- autonomous money movement
- real position opening
- real position closing
- production trading
- sophisticated AI trading decisions
- final risk strategy
- Telegram control system
- full market scanner
- social trading signals

Those belong to later phases.

==================================================
ENGINEERING QUALITY
==================================================

Before finishing:

1. Run the backend.
2. Run the test suite.
3. Check for syntax errors.
4. Check imports.
5. Check configuration validation.
6. Check that the frontend files remain intact.
7. Check git diff.
8. Remove temporary/debug files.
9. Do not leave broken placeholders.
10. Make the repository understandable to another senior engineer.

If you encounter an architectural ambiguity, choose the safest maintainable solution and document the decision instead of guessing silently.

==================================================
GIT DISCIPLINE
==================================================

Do not make unrelated changes.

Keep changes limited to this phase.

At the end provide:

1. files created
2. files modified
3. files intentionally untouched
4. architecture decisions
5. dependencies added
6. tests executed
7. test results
8. known limitations
9. what Phase 2 should implement

DO NOT commit or push unless I explicitly ask you to do so.

==================================================
FINAL REQUIREMENT
==================================================

Do the work directly in this repository.

Do not merely describe what should be done.

Inspect the repository first, then implement the foundation.

When finished, give me a concise engineering report with the exact changes made and test results.

Remember:

TRAVIS SCOTT is the frontend/product identity.
TRYN is the technical/backend system.

The existing frontend is valuable and must be preserved.

Live trading is OFF and MUST remain OFF.
