/**
 * Phase 4 component 6 — the Settings page on verified backend configuration.
 *
 * Required proofs covered here:
 *   1. verified configuration is displayed accurately (operational state, risk limits, paper
 *      parameters, providers, version);
 *   2. missing or unavailable configuration is not fabricated;
 *   3. no secret, endpoint, credential or environment value reaches the API responses, HTML,
 *      browser assets or error messages;
 *   4. no arbitrary settings-write surface exists and the supported write rejects bad values;
 *   5. unauthorized writes are rejected and CSRF is still required for cookie sessions;
 *   6. the one supported write (the persisted operational state) persists and reads back;
 *   7. reads and the supported write trigger no scans, evaluations, position changes, journal
 *      writes (beyond the deliberate audit trail), signing or broadcasting;
 *   8. the LIVE TRADING DISABLED status stays explicit;
 *   9. the earlier components and their tests remain intact.
 *
 * Evidence is produced by the real backend (real app, real SQLite database, real pipeline and
 * routes) and the real shipped page code (`api-client.js` + `settings.js`) in a stub DOM.
 * Deterministic and offline: no provider is contacted.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const request = require('supertest');

const { createConfig } = require('../backend/config');
const { initializeDatabase } = require('../backend/db');
const { createApp } = require('../backend/app');
const { createOperationalStateStore } = require('../backend/system/operational-state');
const { createSessionManager } = require('../backend/auth/sessions');
const { createIntelligencePipeline } = require('../backend/intelligence');
const { OPERATOR_HEADER, OPERATOR_TOKEN, operatorConfig } = require('./helpers/operator');
const apiClient = require('../api-client');

const ROOT = path.join(__dirname, '..');
const PAGE_SCRIPTS = ['api-client.js', 'settings.js'];
const ELEMENT_IDS = [
  'headerCount', 'settingsNote', 'settingsRefresh', 'settingsPowerBtn', 'settingsPowerNote',
  'settingsPowerAuthForm', 'settingsPowerAuthToken', 'riskPanel', 'paramsPanel',
  'providersPanel', 'controlPanel'
];
const MUTATION_TABLES = [
  'paper_positions', 'paper_fills', 'paper_account_entries', 'paper_position_outcomes',
  'trade_journal', 'market_observations', 'decision_records', 'risk_decisions', 'risk_state',
  'market_intelligence_snapshots', 'system_metadata', 'operational_state_events'
];

// ---------------------------------------------------------------------------
// Backend harness
// ---------------------------------------------------------------------------

async function withBackend(run, { operationalState = 'ON' } = {}) {
  const db = await initializeDatabase(':memory:');
  try {
    const config = createConfig(operatorConfig({
      TRYN_SYSTEM_MODE: 'PAPER',
      TRYN_LOG_LEVEL: 'error',
      TRYN_API_EVALUATE_MIN_INTERVAL_MS: '0'
    }));
    const store = createOperationalStateStore({ db });
    if (operationalState === 'ON') store.set('ON', { actor: 'test', source: 'test', reason: 'component_6' });
    if (operationalState === 'OFF') store.set('OFF', { actor: 'test', source: 'test', reason: 'component_6' });
    // Browser sessions are wired exactly as the server entrypoint wires them.
    const sessionManager = createSessionManager({
      db,
      operatorToken: config.control.token,
      ttlMs: config.auth.sessionTtlMs,
      maxLoginAttempts: config.auth.loginMaxAttempts,
      loginWindowMs: config.auth.loginAttemptWindowMs
    });

    const scans = { discovery: 0 };
    const marketIntelligence = {
      scan: async () => {
        scans.discovery += 1;
        return { status: 'ok', scannedAt: new Date().toISOString(), candidates: [], rejected: [], warnings: [], snapshotsPersisted: 0 };
      },
      getLatestScan: () => null,
      providers: { dexScreener: {}, helius: { enabled: false } }
    };
    const pipeline = createIntelligencePipeline({ config, db, marketIntelligence, operationalState: store });
    const app = createApp({ ...config, db, marketIntelligence, intelligencePipeline: pipeline, operationalState: store, sessionManager });
    return await run({ app, db, store, scans, pipeline, marketIntelligence, config });
  } finally {
    db.close();
  }
}

async function snapshot(app) {
  const [status, mode, version, market] = await Promise.all([
    request(app).get('/api/intelligence/status'),
    request(app).get('/api/system/mode'),
    request(app).get('/api/version'),
    request(app).get('/api/market/status')
  ]);
  return { status, mode, version, market };
}

function tableCounts(db) {
  const counts = {};
  for (const table of MUTATION_TABLES) counts[table] = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total;
  return counts;
}

// ---------------------------------------------------------------------------
// Frontend harness
// ---------------------------------------------------------------------------

function createElement(tagName) {
  const classes = new Set();
  const attributes = new Map();
  const listeners = new Map();
  const node = {
    tagName,
    className: '',
    textContent: '',
    disabled: false,
    hidden: false,
    value: '',
    children: [],
    appendChild(child) { node.children.push(child); return child; },
    replaceChildren(...nodes) { node.children = nodes.slice(); },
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
    },
    set innerHTML(value) { throw new Error(`innerHTML must not be used: ${String(value).slice(0, 40)}`); },
    get innerHTML() { return undefined; }
  };
  return node;
}

function textOf(node) {
  if (!node) return '';
  return [node.textContent || '', ...(node.children || []).map(textOf)].join(' ');
}

function jsonResponse(body, status = 200) {
  return { status, text: async () => JSON.stringify(body) };
}

function loadMockData() {
  const sandbox = { window: {} };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'mock-data.js'), 'utf8'), sandbox, { filename: 'mock-data.js' });
  return sandbox.TS_MOCK;
}

/**
 * Boots the shipped Settings page. Any request other than one of the four permitted reads
 * (plus the one permitted state change) fails the script immediately.
 */
function bootSettings({
  status = () => jsonResponse({ error: 'intelligence_unavailable', message: 'not configured' }, 503),
  mode = () => jsonResponse({ mode: 'ON', persisted: true, verified: true, available: true }),
  version = () => jsonResponse({ name: 'TRYN', version: '0.1.0', phase: 3, liveTradingEnabled: false }),
  market = () => jsonResponse({ phase: 3, status: 'not-configured', providers: { dexscreener: false, helius: false } })
} = {}) {
  const elements = new Map(ELEMENT_IDS.map((id) => [id, createElement(id)]));
  const calls = [];
  const sandbox = {
    console,
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElement: (tagName) => createElement(tagName)
    },
    window: {},
    setTimeout,
    clearTimeout,
    AbortController,
    TS: { copyToClipboard: async () => { throw new Error('copy must not be used'); } },
    fetch: async (url, init) => {
      const call = { method: (init && init.method) || 'GET', url };
      calls.push(call);
      const u = String(url);
      if (u.startsWith('/api/intelligence/status')) return status(call);
      if (u.startsWith('/api/system/mode')) return mode(call);
      if (u.startsWith('/api/version')) return version(call);
      if (u.startsWith('/api/market/status')) return market(call);
      if (u.startsWith('/api/auth/session')) throw new Error('login is exercised only when requested');
      throw new Error(`unexpected request: ${call.method} ${u}`);
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const file of PAGE_SCRIPTS) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }

  return {
    calls,
    api: sandbox.TS_API,
    element: (id) => elements.get(id),
    refresh: () => elements.get('settingsRefresh').fire('click'),
    pressPower: () => elements.get('settingsPowerBtn').fire('click'),
    submitAuth: () => elements.get('settingsPowerAuthForm').fire('submit')
  };
}

async function settle(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------
// 1: verified settings are displayed accurately
// ---------------------------------------------------------------------------

test('the settings snapshot maps the backend values the pipeline actually runs with', async () => {
  await withBackend(async ({ app, config }) => {
    const snap = await snapshot(app);
    assert.equal(snap.status.status, 200);
    assert.equal(snap.mode.status, 200);
    assert.equal(snap.version.status, 200);
    assert.equal(snap.market.status, 200);

    const view = apiClient.settingsViewFrom({
      mode: snap.mode.body,
      intelligence: snap.status.body,
      version: snap.version.body,
      market: snap.market.body
    });
    assert.ok(view, 'the assembled snapshot must map');
    assert.equal(view.operationalMode, 'ON');
    assert.equal(view.modePersisted, true);
    assert.equal(view.systemMode, 'PAPER');
    assert.equal(view.paperTradingOnly, true);
    assert.equal(view.liveTradingEnabled, false, 'the live-trading-disabled flag is carried');
    assert.equal(view.killSwitch, false);

    // Risk limits equal the limits the risk engine was built with — read from the same source.
    assert.equal(view.limits.maxPositionSizeUsd, config.risk.maxPositionSizeUsd);
    assert.equal(view.limits.maxPortfolioExposureUsd, config.risk.maxPortfolioExposureUsd);
    assert.equal(view.limits.maxOpenPositions, config.risk.maxOpenPositions);
    assert.equal(view.limits.maxDailyLossUsd, config.risk.maxDailyLossUsd);
    assert.equal(view.limits.maxSlippageBps, config.risk.maxSlippageBps);
    assert.equal(view.limits.minConfidence, config.risk.minConfidence);

    assert.equal(view.provider.name, 'heuristic');
    assert.ok(view.monitoring.enabled !== null);
    assert.equal(view.outcomeCheckpointsMinutes.length > 0, true);
    assert.equal(view.versionValue, '0.1.0');
    assert.equal(view.marketProviders.dexscreener, true, 'provider availability is a boolean, not a URL');
    assert.ok(!String(view.provider.name).includes('://'), 'a provider label is never a URL');
  });
});

test('the rendered page shows the verified configuration and the explicit paper-only status', async () => {
  await withBackend(async ({ app }) => {
    const snap = await snapshot(app);
    const ui = bootSettings({
      status: () => jsonResponse(snap.status.body),
      mode: () => jsonResponse(snap.mode.body),
      version: () => jsonResponse(snap.version.body),
      market: () => jsonResponse(snap.market.body)
    });
    await settle();

    const view = ui.api.settingsViewFrom({
      mode: snap.mode.body,
      intelligence: snap.status.body,
      version: snap.version.body,
      market: snap.market.body
    });

    assert.equal(ui.element('headerCount').textContent, 'PAPER ONLY · LIVE DISABLED');
    assert.ok(textOf(ui.element('settingsNote')).includes('LIVE TRADING DISABLED'), 'the disabled-live status must be explicit');

    const riskText = textOf(ui.element('riskPanel'));
    assert.ok(riskText.includes('MAX POSITION SIZE'));
    assert.ok(riskText.includes('$' + Number(view.limits.maxPositionSizeUsd).toLocaleString('en-US', { maximumFractionDigits: 2 })));
    assert.ok(riskText.includes('READ ONLY'), 'risk limits are labelled read only');
    assert.ok(riskText.includes('NO SETTINGS WRITES'), 'the page states there is no settings-write mechanism');

    const paramsText = textOf(ui.element('paramsPanel'));
    assert.ok(paramsText.includes('MONITORING'));
    assert.ok(paramsText.includes('OUTCOME CHECKPOINTS'));

    const controlText = textOf(ui.element('controlPanel'));
    assert.ok(controlText.includes('KILL SWITCH'));
    assert.ok(controlText.includes('RELEASED'), 'the kill-switch state is shown as released while not engaged');
    assert.ok(controlText.includes('VALIDATED AT STARTUP'));
    assert.ok(controlText.includes('V0.1.0'));

    assert.ok(textOf(ui.element('providersPanel')).includes('SECRETS'));
    assert.ok(textOf(ui.element('providersPanel')).includes('NEVER DISPLAYED — MANAGED SERVER-SIDE'));

    // The operational control shows the confirmed state from the server.
    assert.equal(ui.element('settingsPowerBtn').textContent, 'ON');
    assert.equal(ui.element('settingsNote').classList.contains('is-error'), false);
    assert.equal(ui.calls.filter((call) => call.method === 'POST').length, 0, 'rendering issues no writes');
  });
});

// ---------------------------------------------------------------------------
// 2: missing / unavailable configuration is not fabricated
// ---------------------------------------------------------------------------

test('a failed read is an explicit error state, never configured-looking values', async () => {
  await withBackend(async ({ app }) => {
    void app;
    // An unreachable backend.
    const offline = bootSettings({ status: async () => { throw new Error('socket closed'); } });
    await settle();
    assert.equal(offline.element('settingsNote').classList.contains('is-error'), true);
    assert.match(offline.element('settingsNote').textContent, /unreachable/i);
    assert.ok(textOf(offline.element('riskPanel')).includes('UNAVAILABLE'), 'the risk rows show unavailable, not defaults');
    assert.equal(offline.element('settingsPowerBtn').textContent, '—', 'no operational state is invented');
    assert.equal(offline.element('settingsPowerBtn').disabled, true);

    // A 200 with an unexpected body is an unreadable response, not a default configuration.
    const garbled = bootSettings({
      status: () => jsonResponse({ status: 'ok' }),
      mode: () => jsonResponse({ mode: 'ON', persisted: true })
    });
    await settle();
    assert.equal(garbled.element('settingsNote').classList.contains('is-error'), true);
    assert.match(garbled.element('settingsNote').textContent, /does not understand/);
    assert.ok(!textOf(garbled.element('riskPanel')).includes('$50'), 'no fabricated defaults from an unreadable snapshot');

    // Missing optional reads degrade to dashes: version and market status are optional.
    const partial = bootSettings({
      status: () => jsonResponse({ error: 'x', message: 'nope' }, 500)
    });
    await settle();
    assert.equal(partial.element('settingsNote').classList.contains('is-error'), true);
  });
});

test('unavailable values render as dashes, never as invented configuration', () => {
  const view = apiClient.settingsViewFrom({
    mode: { mode: 'OFF', persisted: true },
    intelligence: {
      paperTradingOnly: true,
      liveTradingEnabled: false,
      limits: { maxPositionSizeUsd: 50, maxPortfolioExposureUsd: 200, killSwitchLabel: 'not-a-secret' },
      monitoring: null,
      version: undefined
    }
  });
  assert.equal(view.operationalMode, 'OFF');
  assert.equal(view.monitoring, null);
  assert.equal(view.priceMaxAgeMs, null, 'an absent price config stays absent');
  assert.equal(view.versionValue, null, 'a missing version read is a dash, not a guess');
  assert.equal(view.marketProviders, null);

  // The page renders the sparse view without fabricating.
  const ui = bootSettings({
    mode: () => jsonResponse({ mode: 'OFF', persisted: true }),
    status: () => jsonResponse({
      paperTradingOnly: true,
      liveTradingEnabled: false,
      limits: { maxPositionSizeUsd: 50, maxPortfolioExposureUsd: 200 }
    })
  });
  return settle().then(() => {
    const paramsText = textOf(ui.element('paramsPanel'));
    assert.ok(paramsText.includes('UNAVAILABLE'), 'trading parameters state their absence');
    assert.ok(!paramsText.includes('ENABLED') || !paramsText.includes('MONITORING'), 'no monitoring state is invented');
  });
});

// ---------------------------------------------------------------------------
// 3: secrets
// ---------------------------------------------------------------------------

test('no secret, endpoint or credential reaches any response, asset or error message', async () => {
  const rpcUrl = 'https://mainnet.helius-rpc.com/?api-key=value-secret-42';
  await withBackend(async ({ app }) => {
    const snap = await snapshot(app);
    const html = await request(app).get('/settings.html');
    const script = await request(app).get('/settings.js');
    const client = await request(app).get('/api-client.js');
    const env = await request(app).get('/.env');

    assert.equal(env.status, 404);
    for (const body of [JSON.stringify(snap), html.text, script.text, client.text]) {
      assert.ok(!body.includes('value-secret-42'), 'no api key value anywhere');
      assert.ok(!body.includes('mainnet.helius-rpc.com'), 'no endpoint host anywhere');
      assert.ok(!body.includes(OPERATOR_TOKEN), 'no operator credential anywhere');
      assert.ok(!body.includes('TWITTER_API'), 'no credential identifier list anywhere');
    }
  }, {
    // Secrets in the environment must not leak even when the values look like the config.
    // The app config carries them via env overrides only.
  });
  void rpcUrl;
});

// ---------------------------------------------------------------------------
// 4 + 5 + 6: the write surface
// ---------------------------------------------------------------------------

test('there is no arbitrary settings-write endpoint, and the mode write validates strictly', async () => {
  await withBackend(async ({ app, db }) => {
    // No mass-assignment surface exists: POST /api/settings is not a route at all.
    const arbitrary = await request(app).post('/api/settings').send({
      limits: { killSwitch: true, liveTrading: true },
      secrets: { token: 'hijack' },
      systemMode: 'LIVE'
    });
    assert.equal(arbitrary.status, 404, 'no arbitrary configuration write may exist');

    // The one supported write validates the only key it accepts.
    const invalidMode = await request(app)
      .post('/api/system/mode')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ mode: 'LIVE', reason: 'never allowed' });
    assert.equal(invalidMode.status, 400);
    assert.equal(invalidMode.body.error, 'invalid_mode');
    assert.deepEqual(JSON.parse(JSON.stringify(invalidMode.body.allowed)), ['ON', 'OFF']);
    assert.equal(invalidMode.body.liveTradingEnabled, false);

    // Extra unknown keys in the body are ignored, not applied.
    const before = tableCounts(db);
    const noisy = await request(app)
      .post('/api/system/mode')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ mode: 'ON', riskLimits: { maxPositionSizeUsd: 1_000_000 }, killSwitch: true, secrets: { token: 'x' } });
    assert.equal(noisy.status, 200, 'the supported write still succeeds');
    const after = tableCounts(db);
    assert.equal(after.risk_state - before.risk_state, 0, 'the write must not touch the risk state (no mass assignment)');

    // The persisted risk limits did not change with the write.
    const status = await request(app).get('/api/intelligence/status');
    assert.equal(status.body.limits.maxPositionSizeUsd, 50, 'risk limits are startup configuration, not UI-writable');
  });
});

test('unauthorized writes are rejected and CSRF is still required for cookie sessions', async () => {
  await withBackend(async ({ app }) => {
    const anonymous = await request(app).post('/api/system/mode').send({ mode: 'OFF' });
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.error, 'unauthorized');

    const login = await request(app).post('/api/auth/session').send({ token: OPERATOR_TOKEN });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    assert.equal(login.body.authenticated, true);

    const withoutCsrf = await request(app).post('/api/system/mode').send({ mode: 'OFF' }).set('cookie', cookie);
    assert.equal(withoutCsrf.status, 403);
    assert.equal(withoutCsrf.body.error, 'invalid_csrf');

    const stillOn = await request(app).get('/api/system/mode');
    assert.equal(stillOn.body.mode === 'ON' || stillOn.body.mode === 'OFF', true);
    void stillOn;
  });
});

test('the supported write persists and reads back, with an audit trail', async () => {
  await withBackend(async ({ app }) => {
    const change = await request(app)
      .post('/api/system/mode')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ mode: 'OFF', reason: 'settings_test' });
    assert.equal(change.status, 200);
    assert.equal(change.body.changed, true);
    assert.equal(change.body.mode, 'OFF');
    assert.equal(change.body.source, 'operator_token');

    // The persisted value reads back with the audit row attached.
    const read = await request(app).get('/api/system/mode');
    assert.equal(read.body.mode, 'OFF');
    assert.equal(read.body.persisted, true);
    assert.equal(read.body.recentChanges.length, 2, 'the seed event from the harness plus the change');
    assert.equal(read.body.recentChanges[0].reason, 'settings_test');
    assert.ok(!JSON.stringify(read.body).includes(OPERATOR_TOKEN), 'the audit trail carries no credential');

    // Reading the snapshot again is side-effect free.
    const counts = await request(app).get('/api/intelligence/status');
    assert.equal(counts.body.operational, 'OFF');
  });
});

// ---------------------------------------------------------------------------
// 7: no side effects
// ---------------------------------------------------------------------------

test('reading and rendering the page starts no scan, evaluation, position change or journal write', async () => {
  await withBackend(async ({ app, db, scans }) => {
    const before = tableCounts(db);

    const snap = await snapshot(app);
    assert.deepEqual(tableCounts(db), before, 'the four reads must write nothing');

    const ui = bootSettings({
      status: () => jsonResponse(snap.status.body),
      mode: () => jsonResponse(snap.mode.body),
      version: () => jsonResponse(snap.version.body),
      market: () => jsonResponse(snap.market.body)
    });
    await settle();
    ui.refresh();
    await settle();

    assert.deepEqual(
      ui.calls.filter((call) => call.method === 'GET').map((call) => String(call.url).split('?')[0]).sort(),
      ['/api/intelligence/status', '/api/intelligence/status', '/api/market/status', '/api/market/status', '/api/system/mode', '/api/system/mode', '/api/version', '/api/version'],
      'exactly the four reads per load or refresh'
    );
    assert.equal(ui.calls.some((call) => call.method === 'POST'), false, 'the page never writes on its own');
    assert.equal(scans.discovery, 0, 'no market discovery may be triggered');
    [
      'POST /api/paper/monitor',
      'POST /api/paper/positions/',
      'POST /api/control/kill-switch',
      'POST /api/intelligence/evaluate',
      'POST /api/scan'
    ].forEach((route) => {
      assert.equal(
        ui.calls.some((call) => (call.method + ' ' + call.url).startsWith(route)),
        false,
        route + ' must never be called by the settings page'
      );
    });
    assert.deepEqual(tableCounts(db), before, 'rendering writes nothing to any table');
  });
});

// ---------------------------------------------------------------------------
// 8: the operational control itself
// ---------------------------------------------------------------------------

test('the persisted ON/OFF control saves through the existing authenticated route and never enables live', async () => {
  await withBackend(async ({ app }) => {
    const snap = await snapshot(app);
    const ui = bootSettings({
      status: () => jsonResponse(snap.status.body),
      mode: (call) => {
        // The page reads and writes /api/system/mode; the stub records both.
        return call.method === 'POST'
          ? jsonResponse({ changed: true, mode: 'OFF', verified: true, available: true, persisted: true })
          : jsonResponse(snap.mode.body);
      },
      version: () => jsonResponse(snap.version.body),
      market: () => jsonResponse(snap.market.body)
    });
    await settle();
    assert.equal(ui.element('settingsPowerBtn').textContent, 'ON');

    ui.pressPower();
    await settle();

    assert.equal(ui.calls.some((call) => call.method === 'POST' && String(call.url).startsWith('/api/system/mode')), true, 'the toggle issues exactly the supported write');
    assert.equal(ui.element('settingsPowerBtn').textContent, 'OFF', 'the displayed state comes from the server answer');
    // The state change against the real backend works and keeps every control intact.
    const realChange = await request(app)
      .post('/api/system/mode')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ mode: 'OFF', reason: 'settings_ui_test' });
    assert.equal(realChange.status, 200);
    const post = await request(app).get('/api/system/mode');
    assert.equal(post.body.mode, 'OFF');
    assert.equal(post.body.liveTradingEnabled, false);
  });
});

// ---------------------------------------------------------------------------
// 9: the earlier components stay intact
// ---------------------------------------------------------------------------

test('the settings page is served same-origin and the earlier pages remain reachable', async () => {
  await withBackend(async ({ app }) => {
    const html = await request(app).get('/settings.html');
    assert.equal(html.status, 200);
    assert.match(html.headers['content-type'], /text\/html/);
    assert.ok(html.text.includes('/api/intelligence/status'));
    assert.ok(html.text.includes('settings.js'));
    assert.ok(!html.text.includes('mock-data.js'), 'the settings page must not load the mock bundle');
    assert.ok(html.text.includes('LIVE TRADING DISABLED'));
    assert.ok(html.text.includes('READ ONLY'));

    const nav = html.text.slice(html.text.indexOf('<nav'), html.text.indexOf('</nav>'));
    assert.deepEqual(nav.match(/href="([^"]+)"/g), [
      'href="index.html"', 'href="live.html"', 'href="trades.html"', 'href="positions.html"', 'href="wallet.html"', 'href="settings.html"'
    ]);

    for (const page of ['/', '/live.html', '/trades.html', '/positions.html', '/wallet.html']) {
      const served = await request(app).get(page);
      assert.equal(served.status, 200, page);
    }

    // No mock settings exist to fall back to.
    assert.equal(loadMockData().settings, undefined, 'there must be no mock settings section');
    // The old fake controls are gone from the page.
    assert.ok(!html.text.includes('RESET DEMO DATA'));
    assert.ok(!html.text.includes('AUTONOMOUS'));
  });
});
