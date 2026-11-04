/**
 * Phase 4 component 2 — the home page's INTELLIGENCE SIGNALS section.
 *
 * The section is required to show real persisted backend intelligence records and nothing else:
 * one row per genuine record, no duplicate rows on refresh, no mock fallback, an empty result
 * distinguished from an error, and no side effects (no scan, no evaluation, no paper position).
 *
 * This file proves that by pairing the real backend with the real shipped page code:
 *   1. a real app, a real SQLite database and a real intelligence pipeline produce records;
 *   2. `GET /api/intelligence/decisions` is read and its mapped rows are compared field by field
 *      with the rows the pipeline persisted;
 *   3. `mock-data.js`, `api-client.js` and `home.js` are evaluated in a stub DOM and render that
 *      exact response body, so the assertions are about the shipped page rather than a re-model.
 *
 * Deterministic and offline: the decision provider is the local heuristic one and the market
 * source is a stub, so no request leaves the process.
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
const { createIntelligencePipeline } = require('../backend/intelligence');
const { OPERATOR_HEADER, OPERATOR_TOKEN, operatorConfig } = require('./helpers/operator');
const { TOKEN_ADDRESS, OTHER_TOKEN_ADDRESS, makeCandidate } = require('./helpers/market');
const apiClient = require('../api-client');

const ROOT = path.join(__dirname, '..');
const RECORDS_PATH = '/api/intelligence/decisions';
const HOME_SCRIPTS = ['mock-data.js', 'api-client.js', 'home.js'];
const PAPER_ACCOUNT_FIXTURES = {
  '/api/intelligence/status': { liveTradingEnabled: false, paperTradingOnly: true, account: { simulated: true, cashUsd: 1_000, realizedPnlUsd: 0 } },
  '/api/paper/positions?limit=10': { liveTradingEnabled: false, simulated: true, openPositions: [] },
  '/api/paper/journal?limit=50': { liveTradingEnabled: false, simulated: true, entries: [] }
};
function accountResponse(url) {
  return PAPER_ACCOUNT_FIXTURES[url] ? jsonResponse(PAPER_ACCOUNT_FIXTURES[url]) : null;
}
const ELEMENT_IDS = [
  'powerBtn', 'powerNote', 'powerAuthForm', 'powerAuthToken', 'statusDot', 'statusText',
  'metricBalance', 'metricPnl', 'metricPositions', 'metricWinRate', 'activityMessage', 'activityTimestamp',
  'signalsRefresh', 'signalsNote', 'signalsGeneration', 'signalsList', 'signalsEmpty'
];

// ---------------------------------------------------------------------------
// Backend harness — a real app, database and pipeline, with a stubbed market source.
// ---------------------------------------------------------------------------

async function withBackend(run, { operationalState = 'ON', candidates = [makeCandidate()] } = {}) {
  const db = await initializeDatabase(':memory:');
  try {
    const config = createConfig(operatorConfig({
      TRYN_SYSTEM_MODE: 'PAPER',
      TRYN_LOG_LEVEL: 'error',
      TRYN_API_EVALUATE_MIN_INTERVAL_MS: '0'
    }));
    const store = createOperationalStateStore({ db });
    if (operationalState === 'ON') store.set('ON', { actor: 'test', source: 'test', reason: 'component_2' });

    // The stub counts its calls so a test can prove that reading a page starts no work.
    const scans = { discovery: 0 };
    const marketIntelligence = {
      scan: async () => {
        scans.discovery += 1;
        return { status: 'ok', scannedAt: new Date().toISOString(), candidates, rejected: [], warnings: [], snapshotsPersisted: 0 };
      },
      getLatestScan: () => ({ status: 'ok', scannedAt: new Date().toISOString(), candidates })
    };

    const intelligencePipeline = createIntelligencePipeline({ config, db, marketIntelligence, operationalState: store });
    const app = createApp({ ...config, db, marketIntelligence, intelligencePipeline, operationalState: store });
    return await run({ app, db, store, scans, pipeline: intelligencePipeline });
  } finally {
    db.close();
  }
}

function countRows(db, table) {
  return db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total;
}

function evaluateLatest(app, limit = 1) {
  return request(app).post('/api/intelligence/evaluate').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ limit });
}

function storedDecisions(db) {
  return db.prepare(`
    SELECT id, token_address AS tokenAddress, decision, confidence, rationale, provider, model,
      created_at AS createdAt
    FROM decision_records ORDER BY id DESC
  `).all();
}

function storedRisks(db) {
  return db.prepare(`
    SELECT id, token_address AS tokenAddress, intent, allowed, executable, fail_closed AS failClosed,
      reasons_json AS reasonsJson, created_at AS createdAt
    FROM risk_decisions ORDER BY id DESC
  `).all();
}

function jsonResponse(body, status = 200) {
  return { status, text: async () => JSON.stringify(body) };
}

// ---------------------------------------------------------------------------
// Frontend harness — the shipped page code in a stub DOM with a scripted fetch.
// ---------------------------------------------------------------------------

/** Minimal element, deliberately rich enough for `home.js` and hostile to `innerHTML`. */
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
    // Backend values are text, never markup: writing one as HTML fails the test immediately.
    set innerHTML(value) { throw new Error(`innerHTML must not be used: ${String(value).slice(0, 40)}`); },
    get innerHTML() { return undefined; }
  };
  return node;
}

/** All text rendered in a subtree, so a row can be asserted as a whole. */
function textOf(node) {
  if (!node) return '';
  return [node.textContent || '', ...(node.children || []).map(textOf)].join(' ');
}

function bootHome({ records = () => jsonResponse({ liveTradingEnabled: false, decisions: [], riskDecisions: [] }), mode = () => jsonResponse({ mode: 'ON', operational: true, persisted: true, liveTradingEnabled: false }) } = {}) {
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
    fetch: async (url, init) => {
      const call = { method: (init && init.method) || 'GET', url, init };
      calls.push(call);
      if (String(url).startsWith(RECORDS_PATH)) return records(call);
      if (url === '/api/system/mode') return mode(call);
      const account = accountResponse(url);
      if (account) return account;
      throw new Error(`unexpected request: ${call.method} ${url}`);
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const file of HOME_SCRIPTS) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }

  return {
    calls,
    api: sandbox.TS_API,
    element: (id) => elements.get(id),
    rows: () => elements.get('signalsList').children,
    refresh: () => elements.get('signalsRefresh').fire('click')
  };
}

/** Lets the async load chains settle. */
async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------
// The data source and the field mapping
// ---------------------------------------------------------------------------

test('each signal row is one persisted decision record read from the verified endpoint', async () => {
  await withBackend(async ({ app, db }) => {
    const evaluated = await evaluateLatest(app);
    assert.equal(evaluated.status, 200);
    assert.equal(evaluated.body.evaluations[0].execution.executed, true, 'the fixture must produce a real record');

    const decisions = storedDecisions(db);
    const risks = storedRisks(db);
    assert.equal(decisions.length, 1);

    const response = await request(app).get(`${RECORDS_PATH}?limit=10`);
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.body).sort(), ['decisions', 'liveTradingEnabled', 'riskDecisions']);
    assert.equal(response.body.liveTradingEnabled, false);

    const rows = apiClient.signalRowsFrom(response.body);
    assert.equal(rows.length, decisions.length, 'one row per persisted record');

    const record = decisions[0];
    const row = rows[0];
    assert.equal(row.recordId, record.id);
    assert.equal(row.mint, record.tokenAddress);
    assert.equal(row.mint, TOKEN_ADDRESS);
    assert.equal(row.classification, record.decision);
    assert.equal(row.confidence, record.confidence);
    assert.equal(row.rationale, record.rationale);
    assert.equal(row.provider, record.provider);
    assert.equal(row.model, record.model);
    assert.equal(row.recordedAt, record.createdAt);
    assert.equal(row.evaluated, true, 'a validated decision is reported as evaluated');

    // The risk assessment is the recorded risk row for the same mint, not an inference.
    const risk = risks.find((entry) => entry.tokenAddress === record.tokenAddress);
    assert.ok(risk, 'a risk record must exist for the evaluated mint');
    assert.equal(row.risk.allowed, Boolean(risk.allowed));
    assert.equal(row.risk.executable, Boolean(risk.executable));
    assert.equal(row.risk.failClosed, Boolean(risk.failClosed));
    assert.equal(row.risk.verdict, risk.executable
      ? 'EXECUTABLE'
      : (risk.allowed ? 'NOT EXECUTABLE' : 'REJECTED'));
    assert.deepEqual(row.risk.reasons, JSON.parse(risk.reasonsJson).map((reason) => reason.code));
  });
});

test('reading the records starts no scan, no evaluation and no paper entry', async () => {
  await withBackend(async ({ app, db, scans }) => {
    assert.equal((await evaluateLatest(app)).status, 200);

    const before = {
      decisions: countRows(db, 'decision_records'),
      risks: countRows(db, 'risk_decisions'),
      positions: countRows(db, 'paper_positions'),
      journal: countRows(db, 'trade_journal'),
      discovery: scans.discovery
    };
    assert.equal(before.discovery, 0, 'an evaluation reuses the latest scan, it does not run one');

    for (let i = 0; i < 3; i += 1) {
      const response = await request(app).get(`${RECORDS_PATH}?limit=10`);
      assert.equal(response.status, 200);
      assert.equal(response.body.decisions.length, 1);
    }

    assert.deepEqual({
      decisions: countRows(db, 'decision_records'),
      risks: countRows(db, 'risk_decisions'),
      positions: countRows(db, 'paper_positions'),
      journal: countRows(db, 'trade_journal'),
      discovery: scans.discovery
    }, before, 'reading persisted records must not write anything or start work');
  });
});

test('reading stored records never loosens the operational, auth or risk gates', async () => {
  await withBackend(async ({ app, db, store, scans }) => {
    assert.equal((await evaluateLatest(app)).status, 200);
    const whileOn = await request(app).get(RECORDS_PATH);
    assert.equal(whileOn.body.decisions.length, 1);

    // The frontend never calls a state-changing route, and the auth gate still holds.
    const anonymousScan = await request(app).post('/api/scan');
    assert.equal(anonymousScan.status, 401);
    const anonymousChange = await request(app).post('/api/system/mode').send({ mode: 'ON' });
    assert.equal(anonymousChange.status, 401);

    store.set('OFF', { actor: 'test', source: 'test', reason: 'component_2' });

    const refusedScan = await request(app).post('/api/scan').set(OPERATOR_HEADER, OPERATOR_TOKEN);
    assert.equal(refusedScan.status, 409);
    assert.equal(refusedScan.body.error, 'system_off');
    const refusedEvaluate = await evaluateLatest(app);
    assert.equal(refusedEvaluate.status, 409);
    assert.equal(refusedEvaluate.body.error, 'system_off');
    assert.equal(scans.discovery, 0, 'OFF must still refuse new discovery work');

    // Reading the stored history stays available and stays unchanged.
    const whileOff = await request(app).get(RECORDS_PATH);
    assert.equal(whileOff.status, 200);
    assert.deepEqual(whileOff.body.decisions, whileOn.body.decisions);
    assert.equal(countRows(db, 'decision_records'), 1);
  });
});

test('the risk verdict is only ever the recorded flags, never a favourable inference', () => {
  const recordedAt = new Date().toISOString();
  // The persisted `decision_records` shape, not a page row: the mapper must do the mapping.
  const decisions = [{
    id: 7,
    tokenAddress: TOKEN_ADDRESS,
    decision: 'BUY',
    confidence: 0.5,
    rationale: 'fixture',
    provider: 'heuristic',
    model: 'heuristic-v1',
    createdAt: recordedAt,
    payload: { ok: true, fallback: false }
  }];

  // A decision with no recorded risk row shows no verdict at all.
  const withoutRisk = apiClient.signalRowsFrom({ decisions, riskDecisions: [] });
  assert.equal(withoutRisk[0].risk, null);

  // The newest recorded verdict for the mint is the one shown.
  const rejected = apiClient.signalRowsFrom({
    decisions,
    riskDecisions: [
      { id: 1, tokenAddress: TOKEN_ADDRESS, intent: 'BUY', allowed: true, executable: true, failClosed: false, reasons: [], createdAt: recordedAt },
      { id: 2, tokenAddress: TOKEN_ADDRESS, intent: 'BUY', allowed: false, executable: false, failClosed: true, reasons: [{ code: 'kill_switch', detail: 'engaged' }], createdAt: recordedAt }
    ]
  });
  assert.equal(rejected[0].risk.verdict, 'REJECTED', 'an older approval must not override a later refusal');
  assert.deepEqual(rejected[0].risk.reasons, ['kill_switch']);

  const allowedNotExecutable = apiClient.signalRowsFrom({
    decisions,
    riskDecisions: [{ id: 3, tokenAddress: TOKEN_ADDRESS, intent: 'WAIT', allowed: true, executable: false, failClosed: false, reasons: [], createdAt: recordedAt }]
  });
  assert.equal(allowedNotExecutable[0].risk.verdict, 'NOT EXECUTABLE');

  // A different mint's verdict is never reused.
  const other = apiClient.signalRowsFrom({
    decisions,
    riskDecisions: [{ id: 4, tokenAddress: OTHER_TOKEN_ADDRESS, allowed: true, executable: true, failClosed: false, reasons: [], createdAt: recordedAt }]
  });
  assert.equal(other[0].risk, null);
});

test('malformed and partial records are degraded safely, never invented', () => {
  assert.equal(apiClient.signalRowsFrom(null), null);
  assert.equal(apiClient.signalRowsFrom({}), null);
  assert.equal(apiClient.signalRowsFrom({ decisions: 'nope' }), null);
  assert.deepEqual(apiClient.signalRowsFrom({ decisions: [] }), []);

  const rows = apiClient.signalRowsFrom({
    decisions: [
      { id: 'not-a-number', tokenAddress: TOKEN_ADDRESS },
      { id: 5 },
      { id: 6, tokenAddress: '<img src=x onerror="boom()">', decision: 'WAIT', confidence: 'high', rationale: '', createdAt: 'not-a-date', payload: { ok: false, fallback: true } }
    ],
    riskDecisions: 'nope'
  });
  assert.equal(rows.length, 2, 'a record without a usable id cannot be identified and is skipped');

  const byId = new Map(rows.map((row) => [row.recordId, row]));
  const missing = byId.get(5);
  const hostile = byId.get(6);
  assert.equal(missing.mint, null);
  assert.equal(missing.classification, null);
  assert.equal(missing.confidence, null);
  assert.equal(missing.rationale, null);
  assert.equal(missing.recordedAt, null);
  assert.equal(missing.risk, null);

  // Untrusted text is kept as text and an absent field stays absent.
  assert.equal(hostile.mint, '<img src=x onerror="boom()">');
  assert.equal(hostile.confidence, null, 'a non-numeric confidence is not coerced');
  assert.equal(hostile.rationale, null);
  assert.equal(hostile.recordedAt, null);
  assert.equal(hostile.classification, 'WAIT');
  assert.equal(hostile.evaluated, false);
  assert.equal(hostile.fallback, true);
  assert.equal(apiClient.formatRecordedAt('not-a-date'), null);
});

// ---------------------------------------------------------------------------
// The rendered section
// ---------------------------------------------------------------------------

test('the home page renders the exact records the backend returned', async () => {
  await withBackend(async ({ app, db }) => {
    assert.equal((await evaluateLatest(app)).status, 200);
    const response = await request(app).get(`${RECORDS_PATH}?limit=10`);
    const record = storedDecisions(db)[0];

    const ui = bootHome({ records: () => jsonResponse(response.body) });
    await settle();

    const rendered = ui.rows();
    assert.equal(rendered.length, response.body.decisions.length);
    const text = textOf(rendered[0]);
    assert.ok(text.includes(record.tokenAddress), 'the real mint must be shown');
    assert.ok(text.includes(record.decision), 'the recorded classification must be shown');
    assert.ok(text.includes(record.confidence.toFixed(2)), 'the recorded confidence must be shown');
    assert.ok(text.includes(record.rationale), 'the recorded rationale must be shown');
    assert.ok(text.includes('TRYN DECISION RECORD #' + record.id), 'the row must name its record');
    assert.ok(text.includes(apiClient.formatRecordedAt(record.createdAt)), 'the recorded time must be shown');
    assert.ok(/EXECUTABLE|NOT EXECUTABLE|REJECTED/.test(text), 'the recorded risk verdict must be shown');

    assert.equal(rendered[0].getAttribute('data-record-id'), String(record.id));
    assert.equal(ui.element('signalsEmpty').hidden, true);
    assert.equal(ui.element('signalsNote').classList.contains('is-error'), false);
    assert.match(ui.element('signalsNote').textContent, /1 RECORD READ FROM THE TRYN BACKEND/);

    // Nothing is read from `mock-data.js`, and mock values never appear.
    const mock = fs.readFileSync(path.join(ROOT, 'mock-data.js'), 'utf8');
    assert.ok(!/signals\s*:/.test(mock), 'there must be no mock signals section to fall back to');
    assert.ok(!text.includes('$TOKEN'), 'mock token copy must not reach the row');
    assert.ok(!JSON.stringify(ui.api).includes('$TOKEN'));
  });
});

test('the page only reads persisted records and never writes backend text as HTML', async () => {
  await withBackend(async ({ app }) => {
    assert.equal((await evaluateLatest(app)).status, 200);
    const response = await request(app).get(`${RECORDS_PATH}?limit=10`);

    const ui = bootHome({ records: () => jsonResponse(response.body) });
    await settle();
    ui.refresh();
    await settle();

    for (const call of ui.calls) {
      assert.equal(call.method, 'GET', `${call.method} ${call.url} is not a read`);
      assert.ok(call.url === '/api/system/mode' || call.url.startsWith(RECORDS_PATH) || Object.hasOwn(PAPER_ACCOUNT_FIXTURES, call.url), `unexpected read: ${call.url}`);
    }
    assert.equal(ui.calls.filter((call) => call.url.startsWith(RECORDS_PATH)).length, 2, 'the refresh re-reads the records');
    // `innerHTML` throws in the stub, so reaching this point proves no assignment happened.
  });
});

test('refreshing repeats no record, even when the backend answers with duplicates', async () => {
  const candidates = [
    makeCandidate(),
    makeCandidate({ tokenAddress: OTHER_TOKEN_ADDRESS, symbol: 'OTH' })
  ];
  await withBackend(async ({ app, db }) => {
    assert.equal((await evaluateLatest(app, 2)).status, 200);
    assert.equal(storedDecisions(db).length, 2, 'the fixture must persist two distinct records');

    const response = await request(app).get(`${RECORDS_PATH}?limit=10`);
    assert.equal(response.body.decisions.length, 2);
    assert.equal(new Set(response.body.decisions.map((row) => row.id)).size, 2);

    let payload = response.body;
    const ui = bootHome({ records: () => jsonResponse(payload) });
    await settle();
    assert.equal(ui.rows().length, 2);

    // The same records again, with one of them repeated: refreshing repeats nothing.
    payload = {
      liveTradingEnabled: false,
      decisions: [response.body.decisions[0], response.body.decisions[0], response.body.decisions[1]],
      riskDecisions: response.body.riskDecisions
    };
    ui.refresh();
    await settle();

    const ids = ui.rows().map((row) => row.getAttribute('data-record-id'));
    assert.equal(ids.length, 2, 'a refresh must not duplicate a persisted record');
    assert.equal(new Set(ids).size, 2);
    assert.ok(textOf(ui.rows()[0]).includes(response.body.decisions[0].rationale));
  }, { candidates });
});

test('an empty result and a failed read are different states, and neither shows a signal', async () => {
  await withBackend(async ({ app }) => {
    const empty = await request(app).get(RECORDS_PATH);
    assert.deepEqual(empty.body.decisions, []);
    assert.deepEqual(apiClient.signalRowsFrom(empty.body), []);

    const ok = bootHome({ records: () => jsonResponse(empty.body) });
    await settle();
    assert.equal(ok.element('signalsEmpty').hidden, false, 'a successful empty read shows the empty state');
    assert.equal(ok.rows().length, 0);
    assert.equal(ok.element('signalsNote').classList.contains('is-error'), false);
    assert.match(ok.element('signalsNote').textContent, /NO INTELLIGENCE RECORDS YET/);

    // An unreachable backend.
    const offline = bootHome({ records: async () => { throw new Error('socket closed'); } });
    await settle();
    assert.equal(offline.rows().length, 0, 'no record may be shown when the backend cannot be read');
    assert.equal(offline.element('signalsEmpty').hidden, true, 'a failure is not an empty result');
    assert.equal(offline.element('signalsNote').classList.contains('is-error'), true);
    assert.match(offline.element('signalsNote').textContent, /unreachable/i);

    // A server-side refusal (503 from an unconfigured pipeline) reports the server's own message.
    const refused = bootHome({ records: () => jsonResponse({ error: 'intelligence_unavailable', message: 'The Phase 3 decision, risk and paper-trading pipeline is not configured.' }, 503) });
    await settle();
    assert.equal(refused.rows().length, 0);
    assert.equal(refused.element('signalsEmpty').hidden, true);
    assert.equal(refused.element('signalsNote').textContent, 'The Phase 3 decision, risk and paper-trading pipeline is not configured.');

    // A 200 with an unexpected body is an unreadable response, not "no signals".
    const garbled = bootHome({ records: () => jsonResponse({ decisions: 'nope' }) });
    await settle();
    assert.equal(garbled.rows().length, 0);
    assert.equal(garbled.element('signalsEmpty').hidden, true);
    assert.equal(garbled.element('signalsNote').classList.contains('is-error'), true);
    assert.match(garbled.element('signalsNote').textContent, /does not understand/);

    // A missing session is reported as such; the read-only section never asks for a credential.
    const unauthorized = bootHome({ records: () => jsonResponse({ error: 'unauthorized' }, 401) });
    await settle();
    assert.equal(unauthorized.rows().length, 0);
    assert.equal(unauthorized.element('powerAuthForm').hidden, true);
    assert.match(unauthorized.element('signalsNote').textContent, /session is missing or expired/i);
  });
});

test('an unconfigured pipeline is reported as an error, not as an empty result', async () => {
  const config = createConfig(operatorConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' }));
  const db = await initializeDatabase(':memory:');
  try {
    const app = createApp({ ...config, db, allowUnverifiedOperationalState: true });
    const response = await request(app).get(RECORDS_PATH);
    assert.equal(response.status, 503);
    assert.equal(response.body.error, 'intelligence_unavailable');

    const ui = bootHome({ records: () => jsonResponse(response.body, response.status) });
    await settle();
    assert.equal(ui.rows().length, 0);
    assert.equal(ui.element('signalsEmpty').hidden, true);
    assert.equal(ui.element('signalsNote').textContent, response.body.message);
  } finally {
    db.close();
  }
});

test('the section states whether new signals can be generated, and gated routes stay gated', async () => {
  await withBackend(async ({ app }) => {
    assert.equal((await evaluateLatest(app)).status, 200);
    const response = await request(app).get(RECORDS_PATH);

    const online = bootHome({ records: () => jsonResponse(response.body), mode: () => jsonResponse({ mode: 'ON', operational: true, available: true, verified: true, persisted: true, liveTradingEnabled: false, paperTradingOnly: true }) });
    await settle();
    assert.match(online.element('signalsGeneration').textContent, /A NEW RECORD IS PERSISTED/);
    assert.equal(online.rows().length, 1);
  });

  await withBackend(async ({ app, store }) => {
    assert.equal((await evaluateLatest(app)).status, 200);
    const response = await request(app).get(RECORDS_PATH);
    store.set('OFF', { actor: 'test', source: 'test', reason: 'component_2' });

    const offline = bootHome({ records: () => jsonResponse(response.body), mode: () => jsonResponse({ mode: 'OFF', operational: false, available: true, verified: true, persisted: true, liveTradingEnabled: false, paperTradingOnly: true }) });
    await settle();
    assert.match(offline.element('signalsGeneration').textContent, /NO NEW SIGNALS ARE BEING GENERATED/);
    assert.equal(offline.rows().length, 1, 'stored history stays readable while OFF');
  });

  // An instance that cannot verify its control state says so instead of implying activity.
  const config = createConfig(operatorConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' }));
  const db = await initializeDatabase(':memory:');
  try {
    const app = createApp({ ...config, db, allowUnverifiedOperationalState: true });
    const mode = await request(app).get('/api/system/mode');
    assert.equal(mode.body.mode, 'UNMANAGED');

    const unmanaged = bootHome({ records: () => jsonResponse({ decisions: [], riskDecisions: [] }), mode: () => jsonResponse(mode.body) });
    await settle();
    assert.match(unmanaged.element('signalsGeneration').textContent, /OPERATIONAL STATE NOT VERIFIED/);
  } finally {
    db.close();
  }
});

test('the client did not load: the section says so instead of showing signals', async () => {
  const elements = new Map(ELEMENT_IDS.map((id) => [id, createElement(id)]));
  const sandbox = {
    console,
    document: { getElementById: (id) => elements.get(id) || null, createElement: (tagName) => createElement(tagName) },
    window: {},
    fetch: async () => { throw new Error('the page must not read records without a client'); }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const file of ['mock-data.js', 'home.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }
  await settle();

  assert.equal(elements.get('signalsList').children.length, 0);
  assert.equal(elements.get('signalsEmpty').hidden, true);
  assert.equal(elements.get('signalsRefresh').disabled, true);
  assert.match(elements.get('signalsNote').textContent, /API CLIENT DID NOT LOAD/);
});

// ---------------------------------------------------------------------------
// The page still is the home page: same section, no new page, no navigation change
// ---------------------------------------------------------------------------

test('the signals section lives on the existing home page and adds no page or navigation entry', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  for (const id of ['signalsRefresh', 'signalsNote', 'signalsGeneration', 'signalsList', 'signalsEmpty']) {
    assert.match(html, new RegExp(`id="${id}"`), `${id} must exist in the home page markup`);
  }
  assert.match(html, /<p class="section-label">INTELLIGENCE SIGNALS<\/p>/);
  assert.ok(!fs.existsSync(path.join(ROOT, 'signals.html')), 'no separate signals page');
  assert.ok(!fs.existsSync(path.join(ROOT, 'signals.js')), 'no separate signals script');

  // The existing page is untouched apart from the added section.
  assert.match(html, /id="powerBtn"/);
  assert.match(html, /<script src="home\.js"><\/script>/);
  assert.equal((html.match(/<nav/g) || []).length, 1);
  const nav = html.slice(html.indexOf('<nav'), html.indexOf('</nav>'));
  assert.deepEqual(nav.match(/href="([^"]+)"/g), [
    'href="index.html"', 'href="live.html"', 'href="trades.html"', 'href="positions.html"', 'href="wallet.html"', 'href="settings.html"'
  ], 'navigation must not change beyond the trades entry the Phase 4 trades component added');

  // The section reads the persisted records endpoint and nothing that starts work.
  const client = fs.readFileSync(path.join(ROOT, 'api-client.js'), 'utf8');
  assert.match(client, /'\/api\/intelligence\/decisions\?limit='/);
  for (const forbidden of ['/api/scan', '/api/intelligence/evaluate']) {
    assert.ok(!client.includes(`request('${forbidden}`), `the page client must not call ${forbidden}`);
  }
  assert.ok(!/localStorage|sessionStorage/.test(fs.readFileSync(path.join(ROOT, 'home.js'), 'utf8')));

  // Same-origin asset serving is unchanged: the section ships in existing files only.
  const config = createConfig(operatorConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' }));
  const db = await initializeDatabase(':memory:');
  try {
    const app = createApp({ ...config, db, allowUnverifiedOperationalState: true });
    const served = await request(app).get('/');
    assert.equal(served.status, 200);
    assert.ok(served.text.includes('INTELLIGENCE SIGNALS'));
    assert.ok(!served.text.includes(OPERATOR_TOKEN));
    assert.equal((await request(app).get('/home.js')).status, 200);
    assert.equal((await request(app).get('/signals.js')).status, 404);
    assert.equal((await request(app).get('/signals.html')).status, 404);
  } finally {
    db.close();
  }
});
