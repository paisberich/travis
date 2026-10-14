/**
 * Same-origin serving of the existing TRAVIS SCOTT assets (Phase 4, component 1).
 *
 * The frontend is served by the backend so a session cookie is same-origin: the alternative is a
 * cross-origin cookie policy, which is a larger security surface for no benefit.
 *
 * Serving is an explicit allowlist of known asset filenames. There is deliberately no directory
 * serving, so a request cannot reach `.env`, the SQLite database under `data/`, the backend
 * sources, `package.json` or anything else that happens to live in the repository root. Asset
 * names are internal constants, never caller input, so a path-traversal value can never match.
 */
const path = require('node:path');

const FRONTEND_ROOT = path.resolve(__dirname, '..', '..');

const CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
});

/** The complete set of browser assets. Anything absent from this list is not servable. */
const FRONTEND_ASSETS = Object.freeze([
  'index.html',
  'live.html',
  'positions.html',
  'trades.html',
  'wallet.html',
  'settings.html',
  'style.css',
  'app.js',
  'api-client.js',
  'home.js',
  'live.js',
  'positions.js',
  'trades.js',
  'settings.js',
  'wallet.js',
  'mock-data.js',
  // The Telegram Mini App (Phase 5, component 3) lives under backend/frontend/ and is served
  // under its own clean names below. It loads no mock data: `mock-data.js` is not part of it.
  'backend/frontend/miniapp.html',
  'backend/frontend/miniapp.js'
]);

function contentTypeFor(file) {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

const ROUTES = new Map();
for (const file of FRONTEND_ASSETS) {
  ROUTES.set(`/${file}`, file);
}
// The landing page is the same document as /index.html.
ROUTES.set('/', 'index.html');
// Clean Mini App URLs; the same two files are also reachable under their allowlisted paths.
ROUTES.set('/miniapp.html', 'backend/frontend/miniapp.html');
ROUTES.set('/miniapp.js', 'backend/frontend/miniapp.js');

/**
 * Resolves a request path to a servable asset.
 * Returns null for anything that is not on the allowlist.
 */
function resolveFrontendAsset(requestPath) {
  const file = ROUTES.get(requestPath);
  if (!file) return null;

  const absolute = path.join(FRONTEND_ROOT, file);
  // Defence in depth: an allowlisted constant cannot escape the root, but never hand express a
  // path outside it even if the list is edited carelessly later.
  if (absolute !== FRONTEND_ROOT && !absolute.startsWith(`${FRONTEND_ROOT}${path.sep}`)) return null;

  return { file, absolute, contentType: contentTypeFor(file), cacheable: file !== 'index.html' };
}

module.exports = {
  FRONTEND_ROOT,
  FRONTEND_ASSETS,
  CONTENT_TYPES,
  contentTypeFor,
  resolveFrontendAsset
};
