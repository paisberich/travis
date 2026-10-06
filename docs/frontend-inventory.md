# Frontend inventory

This repository currently contains a static, mock-driven TRAVIS SCOTT frontend with no backend or live API integration. The UI is intentionally a presentation layer only, and the backend foundation in Phase 1 is designed to sit beside it without changing the existing flow.

## File-by-file overview

### Root files

- `index.html` — home screen for the TRAVIS SCOTT dashboard; shows power state, account metrics, and recent activity.
- `live.html` — market watch / live scanner page with a mock token scanner, chart, volume bars, analysis checklist, and activity feed.
- `positions.html` — open positions dashboard with position cards and intraday charts.
- `wallet.html` — wallet and capital overview with balance summary, performance metrics, allocation list, and copyable wallet address.
- `settings.html` — mock configuration page for system status, risk controls, trading parameters, notifications, and reset action.
- `style.css` — shared visual system for the entire frontend, including layout, typography, grid, buttons, rows, toggles, chart styling, and panels.
- `app.js` — shared SVG utility layer used by all pages; draws charts, toggles, sliders, and clipboard helpers.
- `mock-data.js` — single source of mock data for the entire frontend; all values are generated here so backend replacement can happen later without rewriting the UI.
- `home.js` — home-page interaction logic for the power toggle and dashboard state.
- `live.js` — live screen simulation including animated chart updates, volume bars, and activity feed.
- `positions.js` — renders active positions and their price curves.
- `settings.js` — renders configuration cards and reset demo values without touching any backend.
- `wallet.js` — renders wallet totals, performance rows, allocation, and balance chart.

## Architectural observations

### Languages and stack

- HTML5 for pages and layout
- CSS for styling and design system
- vanilla JavaScript for behavior and DOM rendering
- no build system, bundler, framework, or package manager is currently used by the frontend

### Routing

- The app uses static pages and plain anchor navigation between `index.html`, `live.html`, `positions.html`, `wallet.html`, and `settings.html`.
- No client-side router is present.

### State management

- The frontend uses a global `window.TS` namespace for shared UI helpers.
- The frontend relies on `window.TS_MOCK` as the canonical in-memory state source.
- There is no persisted browser state, no network data layer, and no server-backed session data.

### Mock data and API assumptions

- All displayed values are populated from `mock-data.js`.
- The frontend comments explicitly describe a future migration from mock data to a TRYN API response model.
- No actual fetch, AJAX, WebSocket, or wallet connection code is present.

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

### Notes for future backend integration

The current frontend is already structured to accommodate a backend replacement by consolidating all content in `mock-data.js` and preserving the DOM rendering patterns in the page scripts. In later phases, the mock data can be swapped for API responses without redesigning the product identity or changing the page flow.
