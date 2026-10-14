/**
 * Phase 5, component 3 — the shipped Telegram Mini App frontend, rendered.
 *
 * Executes the actual delivered files (`api-client.js` and `backend/frontend/miniapp.js`) in a
 * `node:vm` sandbox against a minimal stub DOM and a scripted `fetch`, so the assertions are
 * about the real page code rather than a re-implementation. `mock-data.js` is deliberately not
 * loaded: this app has no mock fallback, and the tests prove it.
 *
 * Everything is synthetic: a fake Telegram.WebApp, synthetic initData, a synthetic bearer token
 * and fixture payloads shaped exactly like the documented API responses. No dependency, no
 * network, no real credential, no environment secret.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const SCRIPTS = ['api-client.js', path.join('backend', 'frontend', 'miniapp.js')];

const INIT_DATA = 'query_id=AAE-synthetic&user=%7B%22id%22%3A424242%7D&auth_date=1767225600&hash=deadbeef';
const BEARER_TOKEN = 'synthetic-bearer-token-0123456789abcdef';
const MINT = 'So11111111111111111111111111111111111111112';

const ELEMENT_IDS = [
  'gate', 'gateTitle', 'gateNote', 'gateRetry',
  'miniapp', 'miniappStatusDot', 'miniappStatus', 'liveBanner',
  'view-home', 'view-signals', 'view-positions', 'view-trades', 'view-wallet', 'view-settings',
  'homeStatusList', 'homeStatusNote', 'homeSignalsList', 'homeSignalsEmpty', 'homeSignalsNote', 'homeRefresh',
  'signalsNote', 'signalsList', 'signalsEmpty', 'signalsRefresh',
  'positionsNote', 'positionsList', 'positionsEmpty', 'positionsRefresh',
  'tradesNote', 'tradesList', 'tradesEmpty', 'tradesRefresh',
  'walletNote', 'walletRows', 'walletRefresh',
  'settingsNote', 'settingsList', 'settingsEmpty', 'settingsRefresh',
  'nav-home', 'nav-signals', 'nav-positions', 'nav-trades', 'nav-wallet', 'nav-settings'
];

/** Minimal element the shipped scripts can render into and fire events at. */
function createElement(id) {
  const classes = new Set();
  const attributes = new Map();
  const listeners = new Map();
  return {
    id,
    className: '',
    textContent: '',
    hidden: false,
    disabled: false,
    value: '',
    children: [],
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...nodes) { this.children = nodes.slice(); },
    classList: {
      add: (name) => { classes.add(name); },
      remove: (name) => { classes.delete(name); },
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name); else classes.delete(name);
        return on;
      }
    },
    style: { setProperty() {}, getPropertyValue: () => '' },
    setAttribute: (name, value) => { attributes.set(name, String(value)); },
    getAttribute: (name) => (attributes.has(name) ? attributes.get(name) : null),
    addEventListener: (type, listener) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    fire: (type) => {
      const event = { type, prevented: false, preventDefault() { this.prevented = true; } };
      for (const listener of listeners.get(type) || []) listener(event);
      return event;
    }
  };
}

/** A response carrying both parsing shapes the two clients use. */
function json(status, body) {
  return { status, json: async () => body, text: async () => JSON.stringify(body) };
}

/** Boots the shipped scripts with a scripted fetch installed before they run. */
function boot({ telegram, handler, scripts = SCRIPTS } = {}) {
  const elements = new Map(ELEMENT_IDS.map((id) => [id, createElement(id)]));
  const document = {
    getElementById: (id) => elements.get(id) || null,
    createElement: (tagName) => createElement(tagName)
  };
  const calls = [];
  const storageWrites = [];
  const storage = (name) => ({
    setItem: (key, value) => { storageWrites.push([name, String(key), String(value)]); },
    getItem: () => null,
    removeItem: () => {},
    clear: () => {}
  });
  let current = handler;

  const sandbox = {
    console,
    document,
    window: null,
    localStorage: storage('localStorage'),
    sessionStorage: storage('sessionStorage'),
    fetch: (url, init) => {
      const call = { method: (init && init.method) || 'GET', url: String(url), init };
      calls.push(call);
      return current(call);
    },
    ...(telegram ? { Telegram: telegram } : {})
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);

  for (const file of scripts) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }

  return {
    calls,
    storageWrites,
    element: (id) => elements.get(id),
    sandbox,
    respondWith: (fn) => { current = fn; }
  };
}

function webApp(initData) {
  return { WebApp: { initData, ready() {}, expand() {}, themeParams: { bg_color: '#000000' } } };
}

/** Lets the async load chains settle. */
async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Collects the rendered text of a stub-DOM subtree (stub textContent does not aggregate). */
function textOf(node) {
  if (!node) return '';
  const own = typeof node.textContent === 'string' ? node.textContent : '';
  const childText = (node.children || []).map(textOf).filter(Boolean).join(' ');
  return [own, childText].filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// Fixtures shaped exactly like the documented real API responses
// ---------------------------------------------------------------------------

const MODE_PAYLOAD = {
  mode: 'ON', operational: true, available: true, verified: true, persisted: true,
  updatedAt: '2026-01-01T00:00:00.000Z', changedBy: 'operator', source: 'api', reason: null,
  semantics: 'Scanning and paper-trading cycles are permitted.',
  liveTradingEnabled: false, paperTradingOnly: true
};
const STATUS_PAYLOAD = {
  systemMode: 'PAPER', liveTradingEnabled: false, status: 'safe_mode', autonomousMode: false,
  database: 'configured', marketIntelligence: 'available', intelligence: 'available',
  paperTrading: 'paper_only', monitoring: 'enabled', operational: 'ON'
};
const RECORDS_PAYLOAD = {
  liveTradingEnabled: false,
  decisions: [{
    id: 7, tokenAddress: MINT, pairAddress: '11111111111111111111111111111111',
    provider: 'tryn-heuristic-v1', model: 'tryn-heuristic-v1', decision: 'BUY', confidence: 0.8,
    rationale: 'Recorded rationale.', createdAt: '2026-01-01T00:00:00.000Z',
    payload: { ok: true, decision: { timeframeMinutes: 15 }, fallback: false }
  }],
  riskDecisions: [{
    id: 3, tokenAddress: MINT, intent: 'BUY', allowed: true, executable: true, failClosed: false,
    reasons: [], createdAt: '2026-01-01T00:00:00.000Z'
  }]
};
const EMPTY_RECORDS_PAYLOAD = { liveTradingEnabled: false, decisions: [], riskDecisions: [] };
const POSITION_ROW = {
  id: 1, tokenAddress: MINT, pairAddress: '11111111111111111111111111111111', symbol: 'TST',
  status: 'open', entryPrice: 1, currentPrice: 1.2, exitPrice: null, quantity: 10, sizeUsd: 25,
  entryFeeUsd: 0.25, stopPrice: 0.8, targetPrices: [1.5], unrealizedPnlUsd: 2, realizedPnlUsd: null,
  exitReason: null, openedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:05:00.000Z',
  closedAt: null, simulated: true
};
const POSITIONS_PAYLOAD = {
  simulated: true, liveTradingEnabled: false,
  openPositions: [POSITION_ROW], recentPositions: [POSITION_ROW]
};
const OUTCOMES_PAYLOAD = {
  positionId: 1, simulated: true,
  outcomes: [
    { checkpointMinutes: 1, status: 'recorded', priceUsd: 1.1, recordedAt: '2026-01-01T00:01:00.000Z' },
    { checkpointMinutes: 5, status: 'recorded', priceUsd: 1.2, recordedAt: '2026-01-01T00:05:00.000Z' }
  ]
};
const JOURNAL_PAYLOAD = {
  simulated: true, liveTradingEnabled: false,
  entries: [{
    id: 5, stage: 'position_opened', positionId: 1, tokenAddress: MINT,
    summary: 'Paper position opened.', payload: { position: { symbol: 'TST' } },
    createdAt: '2026-01-01T00:00:00.000Z'
  }]
};
const WALLET_VERIFIED = {
  simulated: true, liveTradingEnabled: false,
  wallet: {
    available: true, reason: null, address: 'WALLETADDRESS123456789abcdefghijklmnop',
    network: 'solana', source: 'solana-rpc', retrievedAt: '2026-01-01T00:00:00.000Z',
    balance: { value: 0, symbol: 'SOL', verified: true },
    tokens: { supported: false, reason: 'not supported' }
  }
};
const WALLET_UNAVAILABLE = {
  simulated: true, liveTradingEnabled: false,
  wallet: {
    available: false, reason: 'rpc_unreachable', address: 'WALLETADDRESS123456789abcdefghijklmnop',
    network: 'solana', source: null, retrievedAt: null, balance: null,
    tokens: { supported: false, reason: 'not supported' }
  }
};
const VERSION_PAYLOAD = { name: 'TRYN', version: '0.1.0', phase: 3, frontend: 'TRAVIS SCOTT', liveTradingEnabled: false };
const MARKET_PAYLOAD = {
  phase: 3, status: 'available', providers: { dexscreener: true, helius: false }, liveTradingEnabled: false
};
const INTELLIGENCE_PAYLOAD = {
  systemMode: 'PAPER', liveTradingEnabled: false, paperTradingOnly: true, killSwitch: false,
  killSwitchReason: null,
  limits: {
    maxPositionSizeUsd: 50, maxPortfolioExposureUsd: 200, maxOpenPositions: 3,
    maxDailyLossUsd: 100, maxTradeLossUsd: 25, maxSlippageBps: 300, minConfidence: 0.6
  },
  provider: { name: 'heuristic', model: 'tryn-heuristic-v1' },
  monitoring: { enabled: true, maxPositionsPerCycle: 10, takeProfitTargetIndex: 0 },
  priceSource: { maxAgeMs: 120000 },
  outcomeCheckpointsMinutes: [1, 5, 15, 30, 60],
  operatorControl: { enabled: true }
};

/** Routes fixture responses by URL prefix, exactly like the real read endpoints. */
function fixtureRouter(overrides = {}) {
  const routes = {
    '/api/telegram/session': json(200, {
      authenticated: true, readOnly: true, tokenType: 'bearer',
      token: BEARER_TOKEN, expiresAt: '2026-01-01T00:15:00.000Z', liveTradingEnabled: false
    }),
    '/api/telegram/miniapp/system/mode': json(200, MODE_PAYLOAD),
    '/api/telegram/miniapp/status': json(200, STATUS_PAYLOAD),
    '/api/telegram/miniapp/intelligence/decisions?limit=3': json(200, RECORDS_PAYLOAD),
    '/api/telegram/miniapp/intelligence/decisions?limit=10': json(200, RECORDS_PAYLOAD),
    '/api/telegram/miniapp/paper/positions?limit=10': json(200, POSITIONS_PAYLOAD),
    '/api/telegram/miniapp/paper/positions/1/outcomes': json(200, OUTCOMES_PAYLOAD),
    '/api/telegram/miniapp/paper/journal?limit=50': json(200, JOURNAL_PAYLOAD),
    '/api/telegram/miniapp/wallet': json(200, WALLET_VERIFIED),
    '/api/telegram/miniapp/intelligence/status': json(200, INTELLIGENCE_PAYLOAD),
    '/api/telegram/miniapp/version': json(200, VERSION_PAYLOAD),
    '/api/telegram/miniapp/market/status': json(200, MARKET_PAYLOAD),
    ...overrides
  };
  return async (call) => {
    for (const [prefix, responder] of Object.entries(routes)) {
      if (call.url.startsWith(prefix)) return typeof responder === 'function' ? responder(call) : responder;
    }
    throw new Error(`unexpected request: ${call.method} ${call.url}`);
  };
}

// ---------------------------------------------------------------------------
// Entry states: no Telegram SDK, no initData — and never a data request
// ---------------------------------------------------------------------------

test('without the Telegram SDK the app shows the entry state and makes zero requests', async () => {
  const ui = boot({ handler: fixtureRouter() });
  await settle();

  assert.deepEqual(ui.calls, [], 'no request at all outside Telegram');
  assert.equal(ui.element('gate').hidden, false, 'the entry gate is shown');
  assert.equal(ui.element('gateTitle').textContent, 'OPEN TRYN FROM TELEGRAM');
  assert.equal(ui.element('gateRetry').hidden, true, 'there is nothing to retry yet');
});

test('a Telegram client without initData is the same safe entry state, still with zero requests', async () => {
  const ui = boot({ telegram: webApp(''), handler: fixtureRouter() });
  await settle();

  assert.deepEqual(ui.calls, []);
  assert.equal(ui.element('gateTitle').textContent, 'OPEN TRYN FROM TELEGRAM');
});

// ---------------------------------------------------------------------------
// The session exchange: ordering, contract, and the memory-only bearer token
// ---------------------------------------------------------------------------

test('a successful exchange sends raw initData, then loads home data with the bearer token', async () => {
  const ui = boot({ telegram: webApp(INIT_DATA), handler: fixtureRouter() });
  await settle();

  // Exactly one exchange, with the raw initData as the request contract specifies.
  const exchange = ui.calls.filter((call) => call.url === '/api/telegram/session');
  assert.equal(exchange.length, 1);
  assert.equal(exchange[0].method, 'POST');
  assert.deepEqual(JSON.parse(exchange[0].init.body), { initData: INIT_DATA });

  // Every data read is a GET carrying the in-memory bearer token.
  const reads = ui.calls.filter((call) => call.url !== '/api/telegram/session');
  assert.ok(reads.length >= 3, 'home reads mode, status and the signal preview');
  for (const read of reads) {
    assert.equal(read.method, 'GET');
    assert.equal(read.init.headers.authorization, 'Bearer ' + BEARER_TOKEN);
  }
  assert.deepEqual(reads.map((call) => call.url).sort(), [
    '/api/telegram/miniapp/intelligence/decisions?limit=3',
    '/api/telegram/miniapp/status',
    '/api/telegram/miniapp/system/mode'
  ]);

  // The gate is gone and home shows real backend values.
  assert.equal(ui.element('gate').hidden, true);
  const statusText = textOf(ui.element('homeStatusList'));
  assert.match(statusText, /OPERATIONAL STATE/);
  assert.match(statusText, /ON/);
  assert.match(statusText, /PAPER/);
  assert.match(statusText, /LIVE TRADING/);
  assert.match(statusText, /DISABLED/);
  // The signal preview renders the persisted record and its recorded risk verdict.
  const preview = textOf(ui.element('homeSignalsList'));
  assert.match(preview, /BUY/);
  assert.match(preview, /EXECUTABLE/);
  assert.match(preview, /DECISION RECORD #7/);
});

test('no data request happens before the session exchange has succeeded', async () => {
  let resolveExchange;
  const pending = new Promise((resolve) => { resolveExchange = resolve; });
  const fixture = fixtureRouter({ '/api/telegram/session': () => pending });
  const ui = boot({ telegram: webApp(INIT_DATA), handler: fixture });
  await settle(2);

  assert.equal(ui.calls.length, 1, 'only the exchange is in flight');
  assert.equal(ui.calls[0].url, '/api/telegram/session');
  assert.equal(ui.element('gate').hidden, false, 'the gate stays up while exchanging');

  resolveExchange(json(200, {
    authenticated: true, readOnly: true, tokenType: 'bearer',
    token: BEARER_TOKEN, expiresAt: '2026-01-01T00:15:00.000Z', liveTradingEnabled: false
  }));
  await settle();
  assert.ok(ui.calls.length > 1, 'data reads start only after the exchange resolves');
});

test('a failed or expired session shows a safe error, loads no data, and offers retry', async () => {
  const ui = boot({
    telegram: webApp(INIT_DATA),
    handler: fixtureRouter({
      '/api/telegram/session': json(401, { error: 'miniapp_session_denied', message: 'A Mini App session could not be issued.' })
    })
  });
  await settle();

  assert.equal(ui.element('gate').hidden, false);
  assert.equal(ui.element('gateTitle').textContent, 'SESSION NOT ESTABLISHED');
  assert.equal(ui.element('gateRetry').hidden, false, 'a retry action is offered');
  assert.deepEqual(
    ui.calls.map((call) => call.url),
    ['/api/telegram/session'],
    'no data fetch happens after a failed exchange'
  );

  // Retry re-runs the exchange and, once it succeeds, loads real data.
  ui.respondWith(fixtureRouter());
  ui.element('gateRetry').fire('click');
  await settle();
  assert.equal(ui.element('gate').hidden, true);
  assert.ok(ui.calls.length > 1);
  assert.equal(ui.calls.filter((call) => call.url === '/api/telegram/session').length, 2, 'one request per retry');
});

// ---------------------------------------------------------------------------
// The six surfaces, each on its real endpoint contract
// ---------------------------------------------------------------------------

test('all six surfaces read their real endpoints and no placeholder or write route', async () => {
  const ui = boot({ telegram: webApp(INIT_DATA), handler: fixtureRouter() });
  await settle();

  for (const surface of ['signals', 'positions', 'trades', 'wallet', 'settings']) {
    ui.element('nav-' + surface).fire('click');
    await settle();
  }
  // Refresh everywhere, to prove re-reads stay on the same read-only surface.
  for (const surface of ['home', 'signals', 'positions', 'trades', 'wallet', 'settings']) {
    ui.element(surface + 'Refresh').fire('click');
    await settle();
  }

  const urls = ui.calls.map((call) => call.url);
  for (const expected of [
    '/api/telegram/miniapp/system/mode', '/api/telegram/miniapp/status',
    '/api/telegram/miniapp/intelligence/decisions?limit=3', '/api/telegram/miniapp/intelligence/decisions?limit=10',
    '/api/telegram/miniapp/paper/positions?limit=10', '/api/telegram/miniapp/paper/positions/1/outcomes',
    '/api/telegram/miniapp/paper/journal?limit=50', '/api/telegram/miniapp/wallet',
    '/api/telegram/miniapp/intelligence/status', '/api/telegram/miniapp/version',
    '/api/telegram/miniapp/market/status'
  ]) {
    assert.ok(urls.includes(expected), `missing read of ${expected}`);
  }

  // Every data read goes through the protected Mini App surface — the session exchange is the
  // only request outside it, and no public read path is used for Mini App data.
  for (const url of urls) {
    assert.ok(
      url === '/api/telegram/session' || url.startsWith('/api/telegram/miniapp/'),
      `${url} must be a protected Mini App route`
    );
  }

  // Placeholders, public read paths and write/control routes are never touched.
  for (const forbidden of ['/api/signals', '/api/positions', '/api/trades', '/api/settings', '/api/control',
    '/api/scan', '/api/intelligence/evaluate', '/api/paper/monitor', '/api/auth/session',
    '/api/system/mode', '/api/status', '/api/intelligence/decisions', '/api/paper/positions',
    '/api/paper/journal', '/api/wallet', '/api/intelligence/status', '/api/version', '/api/market/status']) {
    assert.ok(!urls.some((url) => url.startsWith(forbidden)), `${forbidden} must never be called`);
  }
  const writes = ui.calls.filter((call) => call.method !== 'GET');
  assert.deepEqual(writes.map((call) => call.method + ' ' + call.url), ['POST /api/telegram/session'],
    'the session exchange is the only non-GET request this app can make');

  // Surfaces render their real rows.
  assert.match(textOf(ui.element('signalsList')), /BUY/);
  assert.match(textOf(ui.element('positionsList')), /TST/);
  assert.match(textOf(ui.element('tradesList')), /Paper position opened/);
  assert.match(textOf(ui.element('walletRows')), /WALLETADDRESS/);
  assert.match(textOf(ui.element('settingsList')), /READ ONLY/);
});

// ---------------------------------------------------------------------------
// Empty vs unavailable vs malformed — three different, truthful states
// ---------------------------------------------------------------------------

async function signalsScenario(overrides) {
  const ui = boot({ telegram: webApp(INIT_DATA), handler: fixtureRouter(overrides) });
  await settle();
  ui.element('nav-signals').fire('click');
  await settle();
  return ui;
}

test('empty, unavailable and malformed signal reads render three distinct states', async () => {
  // Empty: the backend answered, and stored nothing.
  const emptyUi = await signalsScenario({ '/api/telegram/miniapp/intelligence/decisions?limit=10': json(200, EMPTY_RECORDS_PAYLOAD) });
  assert.equal(emptyUi.element('signalsEmpty').hidden, false, 'a successful empty read shows the empty state');
  const emptyNote = emptyUi.element('signalsNote').textContent;
  assert.match(emptyNote, /NO INTELLIGENCE RECORDS YET/);
  assert.equal(emptyUi.element('signalsNote').classList.contains('is-error'), false);

  // Unavailable: the read failed. That is not "no records".
  const unavailableUi = await signalsScenario({ '/api/telegram/miniapp/intelligence/decisions?limit=10': () => { throw new Error('socket closed'); } });
  const unavailableNote = unavailableUi.element('signalsNote').textContent;
  assert.match(unavailableNote, /UNREACHABLE/);
  assert.equal(unavailableUi.element('signalsNote').classList.contains('is-error'), true);
  assert.equal(unavailableUi.element('signalsEmpty').hidden, true, 'a failed read claims no empty state');

  // Malformed: a 200 whose body is not the documented shape. That is not "no records" either.
  const malformedUi = await signalsScenario({ '/api/telegram/miniapp/intelligence/decisions?limit=10': json(200, { nope: true }) });
  const malformedNote = malformedUi.element('signalsNote').textContent;
  assert.match(malformedNote, /does not understand/i);
  assert.equal(malformedUi.element('signalsNote').classList.contains('is-error'), true);
  assert.equal(malformedUi.element('signalsEmpty').hidden, true);

  // Three different states, never collapsed into one.
  assert.notEqual(emptyNote, unavailableNote);
  assert.notEqual(emptyNote, malformedNote);
  assert.notEqual(unavailableNote, malformedNote);
});

// ---------------------------------------------------------------------------
// No mock fallback, token hygiene, wallet truthfulness, shipped-file guarantees
// ---------------------------------------------------------------------------

test('a failed read renders an error state and never fabricated rows — there is no mock fallback', async () => {
  const failing = async () => { throw new Error('socket closed'); };
  const ui = boot({
    telegram: webApp(INIT_DATA),
    handler: fixtureRouter({
      '/api/telegram/miniapp/system/mode': failing,
      '/api/telegram/miniapp/status': failing,
      '/api/telegram/miniapp/paper/positions?limit=10': failing
    })
  });
  await settle();
  ui.element('nav-positions').fire('click');
  await settle();

  assert.equal(ui.element('positionsList').children.length, 0, 'no position is ever invented');
  assert.equal(ui.element('positionsNote').classList.contains('is-error'), true);
  assert.equal(typeof ui.sandbox.TS_MOCK, 'undefined', 'the mock data source is not loaded at all');
});

test('the bearer token stays in memory: no storage, no URL, no DOM', async () => {
  const ui = boot({ telegram: webApp(INIT_DATA), handler: fixtureRouter() });
  await settle();
  for (const surface of ['signals', 'positions', 'trades', 'wallet', 'settings']) {
    ui.element('nav-' + surface).fire('click');
    await settle();
  }

  assert.deepEqual(ui.storageWrites, [], 'localStorage and sessionStorage are never written');
  for (const call of ui.calls) {
    assert.ok(!call.url.includes(BEARER_TOKEN), 'the token never appears in a URL');
    // The only place the token may exist is the authorization header of a request.
    const headers = JSON.stringify(call.init.headers || {});
    for (const [name, value] of Object.entries(call.init.headers || {})) {
      if (name !== 'authorization') assert.ok(!String(value).includes(BEARER_TOKEN));
    }
    assert.ok(headers.length > 0);
  }
  for (const id of ELEMENT_IDS) {
    const node = ui.element(id);
    assert.ok(!textOf(node).includes(BEARER_TOKEN), `element ${id} must not contain the token`);
    for (const name of ['value', 'id', 'className']) {
      assert.ok(!String(node[name]).includes(BEARER_TOKEN));
    }
  }
});

test('the wallet distinguishes a verified zero from an unavailable balance', async () => {
  const zeroUi = boot({ telegram: webApp(INIT_DATA), handler: fixtureRouter() });
  await settle();
  zeroUi.element('nav-wallet').fire('click');
  await settle();
  assert.match(textOf(zeroUi.element('walletRows')), /0 SOL/, 'a verified zero is a real figure');
  assert.match(zeroUi.element('walletNote').textContent, /VERIFIED PUBLIC BALANCE/);

  const downUi = boot({
    telegram: webApp(INIT_DATA),
    handler: fixtureRouter({ '/api/telegram/miniapp/wallet': json(200, WALLET_UNAVAILABLE) })
  });
  await settle();
  downUi.element('nav-wallet').fire('click');
  await settle();
  assert.ok(!textOf(downUi.element('walletRows')).includes('0 SOL'), 'an unavailable balance is never a zero');
  assert.match(downUi.element('walletNote').textContent, /NOT A ZERO BALANCE/);
  // No secret surface: no RPC URL, key or token is rendered anywhere.
  const walletText = textOf(downUi.element('walletRows')) + downUi.element('walletNote').textContent;
  assert.ok(!walletText.includes('http'));
});

test('the shipped Mini App files carry the required labels, the Telegram SDK and no mock script', () => {
  const html = fs.readFileSync(path.join(ROOT, 'backend', 'frontend', 'miniapp.html'), 'utf8');
  assert.match(html, /telegram\.org\/js\/telegram-web-app\.js/, 'the official SDK script URL');
  assert.ok(html.includes('style.css') && html.includes('api-client.js') && html.includes('miniapp.js'));
  assert.ok(!/<script[^>]*src="mock-data/.test(html), 'no mock-data script tag');
  assert.ok(html.includes('LIVE TRADING DISABLED'));
  assert.ok(html.includes('SIMULATED'));
  for (const label of ['HOME', 'SIGNALS', 'POSITIONS', 'TRADES', 'WALLET', 'SETTINGS']) {
    assert.ok(html.includes(label), `nav label ${label}`);
  }

  // The script reads identity from initData only and has no write route.
  const source = fs.readFileSync(path.join(ROOT, 'backend', 'frontend', 'miniapp.js'), 'utf8');
  assert.ok(!/initDataUnsafe\s*[.[]/.test(source), 'initDataUnsafe is never accessed');
  for (const forbidden of ['POST /api/system/mode', '/api/scan', '/api/intelligence/evaluate', '/api/paper/monitor', '/api/control/kill-switch']) {
    assert.ok(!source.includes(forbidden), `${forbidden} must not appear in the Mini App`);
  }
  // Usage (property access), not the words in the security comment above.
  assert.ok(!/\b(localStorage|sessionStorage)\s*[.[]/.test(source), 'no browser storage API is used');
});
