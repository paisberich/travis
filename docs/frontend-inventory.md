# Frontend inventory

This repository contains the original static TRAVIS SCOTT frontend, preserved in vanilla HTML/CSS/JavaScript. Selected operator and data surfaces now read from the TRYN backend; the live market-watch presentation and home account/activity tiles remain mock-driven. No build system, client-side framework, or frontend dependency was introduced.

## File-by-file overview

### Root files

- `index.html` — home screen for the TRAVIS SCOTT dashboard; shows power state, account metrics, recent activity, and the INTELLIGENCE SIGNALS section (`#signalsList`, `#signalsNote`, `#signalsGeneration`, `#signalsEmpty`, `#signalsRefresh`).
- `live.html` — market watch / live scanner page with a mock token scanner, chart, volume bars, analysis checklist, and activity feed.
- `positions.html` — paper positions dashboard with position cards, a recorded price chart per card, and a `SIMULATED · NOT REAL MONEY` section label with a REFRESH control (`#positionsNote`, `#positionsGeneration`, `#positionsRefresh`, `#positionsList`, `#emptyState`).
- `trades.html` — read-only paper trade history page rendering the persisted journal events from `GET /api/paper/journal` as cards with a `SIMULATED · NOT REAL MONEY` section label and a REFRESH control (`#tradesNote`, `#tradesGeneration`, `#tradesRefresh`, `#tradesList`, `#emptyState`). It shows no win rate or aggregate profitability: the journal stores events, not trade outcomes summaries.
- `wallet.html` — read-only wallet overview rendering the configured public address and the verified SOL balance from `GET /api/wallet` (no signing, no transfers, no mock data; the performance/allocation/chart panels of the old mock page were removed because the backend provides none of them).
- `settings.html` — read-only verified-configuration page: it renders the persisted operational state (the same authenticated ON/OFF write as the home page), the risk limits, trading parameters, provider availability, kill-switch state, operator-control/session surface and application version read from four existing public endpoints (`GET /api/system/mode`, `GET /api/intelligence/status`, `GET /api/version`, `GET /api/market/status`). In this phase no configurable-persistence mechanism exists, so every configuration value is displayed READ ONLY, secrets are shown only as CONFIGURED / NOT CONFIGURED labels, `LIVE TRADING DISABLED` stays explicit, and no fake save control exists.
- `style.css` — shared visual system for the entire frontend, including layout, typography, grid, buttons, rows, toggles, chart styling, and panels.
- `app.js` — shared SVG utility layer used by all pages; draws charts, toggles, sliders, and clipboard helpers.
- `mock-data.js` — remaining mock data for simulated presentation surfaces. It deliberately contains no `signals`, `positions`, `trades` or `wallet` section: those views read backend data and have no mock fallback on a failed read. Settings reads only backend-verified configuration.
- `api-client.js` — same-origin TRYN API client used by the home page: the ON/OFF control (session, CSRF), the public system state, and the read-only persisted intelligence records (`GET /api/intelligence/decisions`). It contains no credential and never calls a state-changing or work-starting route.
- `live.js` — live screen simulation including animated chart updates, volume bars, and activity feed.
- `positions.js` — renders the persisted paper positions and their recorded price curves read from the backend (`GET /api/paper/positions` plus `GET /api/paper/positions/:id/outcomes`). It is read-only and never opens, closes or marks a position.
- `trades.js` — renders the persisted paper trade events read from the backend (`GET /api/paper/journal`). It is read-only: it writes no journal entry, opens or closes no position and starts no scan or evaluation.
- `home.js` — home-page interaction logic for the power toggle and dashboard state. It also renders the signals section from real persisted backend records; the account metric tiles and the activity panel still read `mock-data.js`.
- `settings.js` — renders the verified read-only configuration snapshot and, as the page's single supported write, the persisted operational ON/OFF state through `POST /api/system/mode` (operator key, session, CSRF; persisted in SQLite with an audit trail). It never renders a control that changes a value the backend cannot persist.
- `wallet.js` — renders the backend wallet view: the configured public address (truncated, copyable in full), the verified SOL balance or an explicit fail-closed reason, the balance source label, the retrieval time, and the paper-only/trading-disabled indication. It is read-only and issues exactly one `GET /api/wallet` per load or refresh.

## Architectural observations

### Languages and stack

- HTML5 for pages and layout
- CSS for styling and design system
- vanilla JavaScript for behavior and DOM rendering
- no build system, bundler, framework, or package manager is currently used by the frontend

### Routing

- The app uses static pages and plain anchor navigation between `index.html`, `live.html`, `trades.html`, `positions.html`, `wallet.html`, and `settings.html`.
- `/api/trades` exists in the backend only as a documented placeholder; the real persisted trade-event history is `GET /api/paper/journal`, which the trades page reads.
- No client-side router is present.

### State management

- The frontend uses a global `window.TS` namespace for shared UI helpers.
- The frontend relies on `window.TS_MOCK` as the canonical in-memory state source.
- Backend-connected control surfaces use the same-origin `api-client.js`; server-side operator sessions carry authenticated writes. Other simulated presentation values remain in the existing mock data.

### Mock data and API assumptions

- Mock-driven presentation values remain in `mock-data.js`; the home power state/signals, positions, trades, wallet and settings views read their documented backend endpoints.
- Backend reads are same-origin and use the endpoint contracts documented per view; unbacked presentation remains simulated rather than fabricated as API data.
- The only network access is the same-origin `fetch` in `api-client.js`: `GET /api/system/mode`, `POST /api/system/mode`, `GET|POST|DELETE /api/auth/session`, the read-only `GET /api/intelligence/decisions`, `GET /api/paper/positions`, `GET /api/paper/positions/:id/outcomes`, `GET /api/paper/journal` and the read-only `GET /api/wallet` (one RPC `getBalance` round trip behind the backend). No WebSocket, signing or wallet connection code is present.

### Browser APIs

- DOM manipulation via JavaScript
- `navigator.clipboard` for copy-to-clipboard on wallet address
- `SVG` rendering for chart lines and graphs
- `setInterval` for simulated market updates
- CSS custom properties for theming and layout

### Styling system

- Dark monochrome UI with a minimal, high-contrast visual language
- `Barlow Condensed` and `Inter` font pairing
- Reusable `.panel`, `.row`, `.section`, `.chart-panel`, and `.status-dot` patterns
- Utility classes for toggles, volume bars, metrics, and account surfaces

### Integration boundary

The existing DOM, styles, navigation, and visual identity remain the source of truth. Each connected view renders backend records as documented above; remaining mock-driven areas are clearly presentation-only. Future API work should preserve that boundary and must not claim that a mock value is server-verified data.
