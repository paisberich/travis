/**
 * Phase 4 component 1 — the delivered frontend, rendered.
 *
 * Acceptance criterion 9 says the control must render the state the backend returns, show a
 * pending state while saving, update only after the server confirms, and report a recoverable
 * error instead of a false success. The state machine is covered by `phase4-operator-session.test.js`;
 * this file executes the actual shipped files (`mock-data.js`, `api-client.js`, `home.js`) against a
 * minimal stub DOM and a scripted `fetch`, so the claim is about the real page code rather than a
 * re-implementation of it.
 *
 * No dependency is added: the DOM stub is ~40 lines and the scripts are evaluated with `node:vm`.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const SCRIPTS = ['mock-data.js', 'api-client.js', 'home.js'];
const ELEMENT_IDS = [
  'powerBtn', 'powerNote', 'powerAuthForm', 'powerAuthToken', 'statusDot', 'statusText',
  'metricBalance', 'metricPnl', 'metricPositions', 'metricWinRate', 'activityMessage', 'activityTimestamp',
  'signalsRefresh', 'signalsNote', 'signalsGeneration', 'signalsList', 'signalsEmpty'
];
const OPERATOR_VALUE = 'test-operator-token-abcdefghijklmnop';
const OFF_NOTE = 'SYSTEM OFF — NO NEW SCANS OR PAPER ENTRIES';
const ON_NOTE = 'SYSTEM ON — PAPER ONLY, LIVE DISABLED';

/** Minimal element the shipped scripts can render into and fire events at. */
function createElement(id) {
  const classes = new Set();
  const attributes = new Map();
  const listeners = new Map();
  return {
    id,
    className: '',
    textContent: '',
    disabled: false,
    hidden: false,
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

/**
 * Boots the real frontend scripts in a sandbox with a stub DOM and a scripted `fetch`.
 * The handler is installed *before* the scripts run, because `home.js` reads the state as it loads.
 */
/** The documented empty response for `GET /api/intelligence/decisions`. */
function emptyRecordsHandler() {
  return {
    status: 200,
    text: async () => JSON.stringify({ liveTradingEnabled: false, decisions: [], riskDecisions: [] })
  };
}

function bootFrontend(handler) {
  const elements = new Map(ELEMENT_IDS.map((id) => [id, createElement(id)]));
  const document = {
    getElementById: (id) => elements.get(id) || null,
    createElement: (tagName) => createElement(tagName)
  };
  const calls = [];
  let current = handler || null;
  let recordsHandler = emptyRecordsHandler;

  const sandbox = {
    console,
    document,
    window: {},
    setTimeout,
    clearTimeout,
    AbortController,
    fetch: (url, init) => {
      const call = { method: (init && init.method) || 'GET', url, init };
      calls.push(call);
      // Dashboard reads have independent safe fixtures; state-machine cases only need to
      // answer the system control and decision routes.
      if (String(url).startsWith('/api/intelligence/decisions')) return recordsHandler(call);
      if (url === '/api/intelligence/status') return Promise.resolve({ status: 200, text: async () => JSON.stringify({ account: { simulated: true, cashUsd: 0, realizedPnlUsd: 0 } }) });
      if (String(url).startsWith('/api/paper/positions')) return Promise.resolve({ status: 200, text: async () => JSON.stringify({ simulated: true, openPositions: [] }) });
      if (String(url).startsWith('/api/paper/journal')) return Promise.resolve({ status: 200, text: async () => JSON.stringify({ simulated: true, entries: [] }) });
      if (!current) throw new Error(`unexpected request: ${call.method} ${url}`);
      return current(call);
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);

  for (const file of SCRIPTS) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }

  return {
    calls,
    api: sandbox.TS_API,
    element: (id) => elements.get(id),
    respondWith: (fn) => { current = fn; },
    respondWithRecords: (fn) => { recordsHandler = fn; }
  };
}

/** Lets the async load/toggle chains settle. */
async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** A 200 response for `GET /api/system/mode`. */
function modeHandler(mode) {
  return async () => ({
    status: 200,
    text: async () => JSON.stringify({ mode, operational: mode === 'ON', available: true, verified: true, persisted: true, paperTradingOnly: true, liveTradingEnabled: false })
  });
}

/** A response with a caller-controlled resolution, to observe the in-flight state. */
function deferredHandler() {
  let resolveResponse;
  const promise = new Promise((resolve) => { resolveResponse = resolve; });
  return {
    respond(status, body) { resolveResponse({ status, text: async () => JSON.stringify(body) }); },
    handler: () => promise
  };
}

test('criterion 9: the page renders the state the backend returns, never a local boolean', async () => {
  const ui = bootFrontend(modeHandler('OFF'));
  await settle();

  // Loading the page reads state and persisted records and nothing else: no scan, no evaluation.
  assert.deepEqual(ui.calls.map((call) => call.url).sort(), [
    '/api/intelligence/decisions?limit=10',
    '/api/intelligence/status',
    '/api/paper/journal?limit=50',
    '/api/paper/positions?limit=10',
    '/api/system/mode'
  ]);
  assert.ok(ui.calls.every((call) => call.method === 'GET'), 'loading the page must only read');
  const modeCall = ui.calls.find((call) => call.url === '/api/system/mode');
  assert.equal(modeCall.method, 'GET');
  assert.equal(modeCall.init.credentials, 'same-origin');

  const button = ui.element('powerBtn');
  assert.equal(button.textContent, 'OFF');
  assert.equal(button.classList.contains('is-on'), false);
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.equal(button.getAttribute('aria-busy'), 'false');
  assert.equal(button.disabled, false, 'the control is usable once the state is known');
  assert.equal(ui.element('statusText').textContent, 'OFFLINE');
  assert.equal(ui.element('powerNote').textContent, OFF_NOTE);
  assert.equal(ui.element('powerAuthForm').hidden, true, 'no key is asked for until a 401 or 403');
  // The figures follow the confirmed state rather than any local guess.
  assert.equal(ui.element('activityMessage').textContent, 'NO PERSISTED PAPER ACTIVITY');
  assert.equal(ui.element('metricBalance').textContent, '$0.00 · PAPER');
  assert.equal(ui.element('metricWinRate').textContent, 'UNAVAILABLE');

  // A second page load answering ON renders ON: the display is driven by the response.
  const online = bootFrontend(modeHandler('ON'));
  await settle();
  assert.equal(online.element('powerBtn').textContent, 'ON');
  assert.equal(online.element('powerBtn').getAttribute('aria-pressed'), 'true');
  assert.equal(online.element('statusText').textContent, 'OPERATIONAL · PAPER');
  assert.equal(online.element('powerNote').textContent, ON_NOTE);
  assert.equal(online.element('activityMessage').textContent, 'NO PERSISTED PAPER ACTIVITY');
});

test('HOME mode rejects HTTP 200 responses without authoritative persisted PAPER mode confirmation', async (t) => {
  const invalidBodies = [
    ['missing mode', { operational: true, available: true, verified: true, persisted: true, paperTradingOnly: true, liveTradingEnabled: false }],
    ['missing persistence verification', { mode: 'ON', operational: true, paperTradingOnly: true, liveTradingEnabled: false }],
    ['contradictory operational flag', { mode: 'ON', operational: false, available: true, verified: true, persisted: true, paperTradingOnly: true, liveTradingEnabled: false }],
    ['unexpected LIVE mode', { mode: 'LIVE', operational: true, available: true, verified: true, persisted: true, paperTradingOnly: true, liveTradingEnabled: false }]
  ];
  for (const [label, body] of invalidBodies) {
    await t.test(label, async () => {
      const ui = bootFrontend(modeHandler('OFF'));
      await settle();
      ui.respondWith(async (call) => call.method === 'POST' && call.url === '/api/system/mode'
        ? { status: 200, text: async () => JSON.stringify(body) }
        : modeHandler('OFF')());
      ui.element('powerBtn').fire('click');
      await settle();
      assert.equal(ui.element('powerBtn').textContent, 'OFF', 'the previous authoritative state is retained');
      assert.equal(ui.element('powerBtn').getAttribute('aria-pressed'), 'false');
      assert.equal(ui.element('powerNote').classList.contains('is-error'), true);
      assert.match(ui.element('powerNote').textContent, /UNVERIFIED|INCONSISTENT/);
    });
  }
});

test('HOME mode accepts only a validated explicit PAPER-mode confirmation for the requested transition', async () => {
  const ui = bootFrontend(modeHandler('OFF'));
  await settle();
  ui.respondWith(async (call) => call.method === 'POST' && call.url === '/api/system/mode'
    ? { status: 200, text: async () => JSON.stringify({ mode: 'ON', operational: true, available: true, verified: true, persisted: true, paperTradingOnly: true, liveTradingEnabled: false }) }
    : modeHandler('OFF')());
  ui.element('powerBtn').fire('click');
  await settle();
  assert.equal(ui.element('powerBtn').textContent, 'ON');
  assert.equal(ui.element('powerBtn').getAttribute('aria-pressed'), 'true');
  assert.equal(ui.element('powerNote').textContent, ON_NOTE);
});

test('criterion 9: a pending save shows a pending state and does not display the new state yet', async () => {
  const ui = bootFrontend(modeHandler('OFF'));
  await settle(30);

  const deferred = deferredHandler();
  ui.respondWith(deferred.handler);
  const button = ui.element('powerBtn');

  button.fire('click');
  await settle(1);

  assert.equal(button.textContent, 'OFF', 'the display must not change before the server confirms');
  assert.equal(button.classList.contains('is-on'), false);
  assert.equal(button.getAttribute('aria-busy'), 'true', 'the pending state must be visible');
  assert.equal(button.disabled, true, 'a second click cannot be sent while saving');
  assert.equal(ui.element('powerNote').textContent, 'SAVING…');

  // A click while a save is in flight must not issue another request.
  const pendingCalls = ui.calls.length;
  button.fire('click');
  await settle(1);
  assert.equal(ui.calls.length, pendingCalls, 'a click during a save is ignored');

  deferred.respond(200, { mode: 'ON', operational: true, available: true, verified: true, persisted: true, paperTradingOnly: true, liveTradingEnabled: false, changed: true });
  await settle();

  const saves = ui.calls.filter((call) => call.method === 'POST');
  assert.equal(saves.length, 1);
  assert.equal(saves[0].url, '/api/system/mode');
  assert.deepEqual(JSON.parse(saves[0].init.body), { mode: 'ON' });
  assert.equal(button.textContent, 'ON', 'the confirmed state is what the server returned');
  assert.equal(button.getAttribute('aria-busy'), 'false');
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  assert.equal(button.disabled, false);
  assert.equal(ui.element('powerNote').textContent, ON_NOTE);
  assert.equal(ui.element('statusText').textContent, 'OPERATIONAL · PAPER');
});

test('criterion 9: a failed request keeps the last confirmed state and reports a recoverable error', async () => {
  const ui = bootFrontend(modeHandler('OFF'));
  await settle();
  const button = ui.element('powerBtn');
  const note = ui.element('powerNote');

  // A server-side refusal.
  ui.respondWith(async () => ({
    status: 503,
    text: async () => JSON.stringify({ error: 'control_disabled', message: 'Operator control is disabled on the server.' })
  }));
  button.fire('click');
  await settle();
  assert.equal(button.textContent, 'OFF', 'a failed save must never show a success');
  assert.equal(button.classList.contains('is-on'), false);
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.equal(note.textContent, 'Operator control is disabled on the server.');
  assert.equal(note.classList.contains('is-error'), true, 'the failure must be visible');
  assert.equal(ui.element('statusText').textContent, 'LAST CONFIRMED · OFF');
  assert.equal(ui.element('powerAuthForm').hidden, true, 'a server refusal is not a missing session');

  // An unreachable backend.
  ui.respondWith(async () => { throw new Error('socket closed'); });
  button.fire('click');
  await settle();
  assert.equal(button.textContent, 'OFF');
  assert.match(note.textContent, /unreachable/i);
  assert.equal(note.classList.contains('is-error'), true);
  assert.equal(button.disabled, false, 'the operator can retry: the failure is recoverable');

  // A failing state read reports the same way instead of showing a state it never got.
  const offline = bootFrontend(async () => { throw new Error('socket closed'); });
  await settle();
  assert.equal(offline.element('powerBtn').textContent, '—');
  assert.equal(offline.element('powerBtn').disabled, false);
  assert.match(offline.element('powerNote').textContent, /unreachable/i);
});

test('criterion 9: an unauthorized change reveals the key form, and the typed key is used once', async () => {
  const ui = bootFrontend(modeHandler('OFF'));
  await settle();

  const button = ui.element('powerBtn');
  const form = ui.element('powerAuthForm');
  const input = ui.element('powerAuthToken');
  let authenticated = false;

  ui.respondWith(async (call) => {
    if (call.url === '/api/auth/session' && call.method === 'POST') {
      const body = JSON.parse(call.init.body);
      if (body.token !== OPERATOR_VALUE) {
        return { status: 401, text: async () => JSON.stringify({ error: 'unauthorized', authenticated: false }) };
      }
      authenticated = true;
      return {
        status: 200,
        text: async () => JSON.stringify({
          authenticated: true,
          csrfToken: 'csrf-value',
          expiresAt: new Date(Date.now() + 60_000).toISOString()
        })
      };
    }
    if (call.method === 'POST' && call.url === '/api/system/mode') {
      if (!authenticated) return { status: 401, text: async () => JSON.stringify({ error: 'unauthorized' }) };
      return { status: 200, text: async () => JSON.stringify({ mode: 'ON', operational: true, available: true, verified: true, persisted: true, paperTradingOnly: true, liveTradingEnabled: false, changed: true }) };
    }
    return modeHandler(authenticated ? 'ON' : 'OFF')();
  });

  button.fire('click');
  await settle();

  assert.equal(button.textContent, 'OFF', 'an unauthorized change must not display a success');
  assert.equal(form.hidden, false, 'the operator is asked for the key');
  assert.equal(ui.element('powerNote').textContent, 'The operator session is missing or expired. Sign in again.');

  // A wrong key is refused and the form stays open.
  input.value = 'wrong-key';
  const rejected = form.fire('submit');
  await settle();
  assert.equal(rejected.prevented, true, 'the form must not navigate');
  assert.equal(form.hidden, false);
  assert.equal(button.textContent, 'OFF');
  assert.equal(input.value, '', 'the typed key is cleared from the field');
  assert.equal(ui.api.getCsrfToken(), null, 'a refused key leaves no session material behind');

  // The correct key is exchanged for a session and the state is re-read from the server.
  input.value = OPERATOR_VALUE;
  form.fire('submit');
  await settle(6);

  // Exactly one request per submitted key: the refused one sent the wrong key, this one the right
  // key, and nothing was retried automatically.
  const loginCalls = ui.calls.filter((call) => call.method === 'POST' && call.url === '/api/auth/session');
  assert.equal(loginCalls.length, 2, 'one request per submitted key');
  assert.deepEqual(JSON.parse(loginCalls[0].init.body), { token: 'wrong-key' });
  assert.deepEqual(JSON.parse(loginCalls[1].init.body), { token: OPERATOR_VALUE });
  assert.equal(input.value, '', 'the key is never left in the field');
  assert.equal(form.hidden, true, 'the form closes only after the server accepts the key');
  assert.equal(button.textContent, 'ON', 'the state comes from the re-read, not from the click');
  assert.equal(ui.element('powerNote').textContent, ON_NOTE);
  assert.equal(ui.api.getCsrfToken(), 'csrf-value', 'the browser keeps only the session CSRF value');
  // The key exists in no client-side state the page can read back.
  assert.equal(JSON.stringify(ui.api).includes(OPERATOR_VALUE), false);
});

test('criterion 9: the page stays inert rather than pretending to be online when the client is absent', async () => {
  const elements = new Map(ELEMENT_IDS.map((id) => [id, createElement(id)]));
  const sandbox = {
    console,
    document: { getElementById: (id) => elements.get(id) || null },
    window: {},
    fetch: async () => { throw new Error('the client must not make requests without an API client'); }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  // The API client is deliberately not loaded.
  for (const file of ['mock-data.js', 'home.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }
  await settle();

  const button = elements.get('powerBtn');
  assert.equal(button.textContent, '—');
  assert.equal(button.classList.contains('is-on'), false);
  assert.equal(button.disabled, true);
  assert.equal(elements.get('powerNote').textContent, 'CONTROL CLIENT UNAVAILABLE');
});
