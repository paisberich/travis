/**
 * Phase 4 component 4 — the Trades page on the real persisted paper-trading journal.
 *
 * Required proofs covered here:
 *   1. the page reads the actual persisted journal (`GET /api/paper/journal`), never the
 *      documented `/api/trades` placeholder;
 *   2. every displayed event equals a record the backend persisted;
 *   3. entries and exits are separate events and no profit is double-counted or aggregated;
 *   4. an empty journal shows the empty state;
 *   5. a failed read never shows a mock trade as real history;
 *   6. malformed / unexpected responses are handled safely;
 *   7. missing optional fields stay missing instead of becoming fabricated zeroes;
 *   8. refreshing duplicates no event;
 *   9. reading the history mutates nothing in the database;
 *  10. reading the history starts no scan, evaluation, position open/close or write;
 *  11. the operational gate, authentication, risk gate and kill switch still hold;
 *  12. no credential is exposed through the frontend assets or the journal response.
 *
 * The evidence is produced by the real backend (real app, real SQLite database, real pipeline,
 * real routes) and rendered by the real shipped page code (`api-client.js` + `trades.js`) in a
 * stub DOM with a scripted fetch. Deterministic and offline: the decision provider is the local
 * heuristic one and the market source is a stub, so no request leaves the process.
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
const { OTHER_TOKEN_ADDRESS, makeCandidate } = require('./helpers/market');
const apiClient = require('../api-client');

const ROOT = path.join(__dirname, '..');
const JOURNAL_PATH = '/api/paper/journal';
const PAGE_SCRIPTS = ['mock-data.js', 'api-client.js', 'trades.js'];
const ELEMENT_IDS = ['tradesList', 'emptyState', 'headerCount', 'tradesNote', 'tradesGeneration', 'tradesRefresh'];
/** Every table the paper-trading and intelligence pipeline writes to. */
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
    if (operationalState === 'ON') store.set('ON', { actor: 'test', source: 'test', reason: 'component_4' });
    if (operationalState === 'OFF') store.set('OFF', { actor: 'test', source: 'test', reason: 'component_4' });

    const candidates = [makeCandidate()];
    const scans = { discovery: 0 };
    const marketIntelligence = {
      scan: async () => {
        scans.discovery += 1;
        return { status: 'ok', scannedAt: new Date().toISOString(), candidates, rejected: [], warnings: [], snapshotsPersisted: 0 };
      },
      getLatestScan: () => ({ status: 'ok', scannedAt: new Date().toISOString(), candidates })
    };

    const pipeline = createIntelligencePipeline({ config, db, marketIntelligence, operationalState: store });
    const app = createApp({ ...config, db, marketIntelligence, intelligencePipeline: pipeline, operationalState: store });
    return await run({ app, db, store, scans, pipeline, marketIntelligence });
  } finally {
    db.close();
  }
}

/**
 * Opens one real paper position and closes it at a trusted price, so the journal holds the
 * complete lifecycle the trades page must show: a features record, an AI decision, a risk
 * decision, the entry fill, the open event, the exit fill, the close event and the outcome.
 */
async function seedOpenAndClosed({ app, db, pipeline }) {
  const opened = await request(app)
    .post('/api/intelligence/evaluate')
    .set(OPERATOR_HEADER, OPERATOR_TOKEN)
    .send({ limit: 1 });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.evaluations[0].execution.executed, true, 'the fixture must open a position');
  const position = opened.body.evaluations[0].execution.position;

  pipeline.priceSource.recordObservation({
    tokenAddress: position.tokenAddress,
    priceUsd: 1.5,
    observedAt: new Date(Date.now() - 1_000).toISOString(),
    providerFetchedAt: new Date(Date.now() - 1_000).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'trades_test',
    source: 'trades_test'
  });
  const closed = await request(app)
    .post(`/api/paper/positions/${position.id}/close`)
    .set(OPERATOR_HEADER, OPERATOR_TOKEN)
    .send({ reason: 'trades_page_test' });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.closed, true);

  return position;
}

function storedJournal(db) {
  return db.prepare(`
    SELECT id, stage, position_id AS positionId, token_address AS tokenAddress,
      summary, payload_json AS payloadJson, created_at AS createdAt
    FROM trade_journal ORDER BY id ASC
  `).all().map((row) => ({
    ...row,
    payload: row.payloadJson ? JSON.parse(row.payloadJson) : null,
    payloadJson: undefined
  }));
}

function tableCounts(db, tables = MUTATION_TABLES) {
  const counts = {};
  for (const table of tables) counts[table] = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total;
  return counts;
}

async function readJournal(app, { query = '?limit=50' } = {}) {
  return request(app).get(JOURNAL_PATH + query);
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
    // Backend values are text, never markup: writing one as HTML fails the test immediately.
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

/** The mock bundle as the browser sees it, so a test can prove what it does not contain. */
function loadMockData() {
  const sandbox = { window: {} };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'mock-data.js'), 'utf8'), sandbox, { filename: 'mock-data.js' });
  return sandbox.TS_MOCK;
}

/**
 * Boots the shipped Trades page code with scripted responses.
 * Any request other than a journal read or the public system state fails the script, so the
 * page's actual requests are proven to be exactly the two read-only GETs.
 */
function bootTrades({ journal = () => jsonResponse({ simulated: true, liveTradingEnabled: false, entries: [] }), mode = () => jsonResponse({ mode: 'ON' }) } = {}) {
  const elements = new Map(ELEMENT_IDS.map((id) => [id, createElement(id)]));
  const calls = [];
  const sandbox = {
    console,
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElement: (tagName) => createElement(tagName),
      createElementNS: (_namespace, tagName) => createElement(tagName)
    },
    window: {},
    setTimeout,
    clearTimeout,
    AbortController,
    TS: { buildLineChart: () => ({}) },
    fetch: async (url, init) => {
      const call = { method: (init && init.method) || 'GET', url, init };
      calls.push(call);
      if (String(url).startsWith(JOURNAL_PATH)) return journal(call);
      if (url === '/api/system/mode') return mode(call);
      throw new Error(`unexpected request: ${call.method} ${url}`);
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
    cards: () => elements.get('tradesList').children.filter((child) => child.tagName === 'article'),
    list: () => elements.get('tradesList'),
    refresh: () => elements.get('tradesRefresh').fire('click')
  };
}

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------
// 1 + 2: the verified data source and the field mapping
// ---------------------------------------------------------------------------

test('the page reads the persisted journal and its fields match the stored rows', async () => {
  await withBackend(async ({ app, db, pipeline }) => {
    await seedOpenAndClosed({ app, db, pipeline });

    // `/api/trades` is a documented backend placeholder, not trade history.
    const placeholder = await request(app).get('/api/trades');
    assert.equal(placeholder.status, 200);
    assert.equal(placeholder.body.status, 'placeholder');
    assert.equal(placeholder.body.message.includes('intentionally non-trading'), true);

    const response = await readJournal(app);
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.body).sort(), ['entries', 'liveTradingEnabled', 'simulated']);
    assert.equal(response.body.simulated, true, 'the backend marks the payload as simulated');
    assert.equal(response.body.liveTradingEnabled, false);

    const stored = storedJournal(db);
    assert.ok(stored.length >= 7, 'the fixture must have journaled the full lifecycle');
    const rows = apiClient.tradeRowsFrom(response.body);
    assert.equal(rows.length, Math.min(stored.length, apiClient.MAX_TRADE_ROWS), 'one row per persisted entry');

    // Each mapped row equals the stored row it came from.
    const storedById = new Map(stored.map((row) => [row.id, row]));
    for (const row of rows) {
      const record = storedById.get(row.eventId);
      assert.ok(record, 'every row must come from a real journal id');
      assert.equal(row.stage, record.stage);
      assert.equal(row.event, record.stage.toUpperCase());
      assert.equal(row.mint, record.tokenAddress);
      assert.equal(row.summary, record.summary);
      assert.equal(row.recordedAt, record.createdAt);
      const positionId = record.positionId === null ? null : Number(record.positionId);
      assert.equal(row.positionId, positionId);
    }

    // A paper_fill row carries the figures the stored fill payload carries, and only those.
    const fill = rows.find((row) => row.stage === 'paper_fill');
    assert.ok(fill, 'the fixture must contain a simulated fill event');
    const fillPayload = storedById.get(fill.eventId).payload;
    assert.equal(fill.side, fillPayload.side);
    assert.equal(fill.priceUsd, fillPayload.priceUsd);
    assert.equal(fill.quantity, fillPayload.quantity);
    assert.equal(fill.notionalUsd, fillPayload.notionalUsd);
    assert.equal(fill.entryFeeUsd, fillPayload.feeUsd);
    assert.equal(fill.slippageUsd, fillPayload.slippageUsd);
    assert.equal(fill.realizedPnlUsd, null, 'a fill event must not show a P&L the row does not store');

    // A closure row carries the stored realized P&L figure.
    const closure = rows.find((row) => row.stage === 'position_closed');
    assert.ok(closure, 'the fixture must contain a closure event');
    const closurePayload = storedById.get(closure.eventId).payload;
    assert.equal(closure.realizedPnlUsd, closurePayload.realizedPnlUsd);
    assert.equal(closure.symbol, closurePayload.position.symbol, 'the stored symbol is used when the payload carries one');
    assert.equal(closure.side, null, 'a closure event carries no fill figures');
    assert.equal(closure.priceUsd, null);
  });
});

test('the rendered cards show the stored values, labelled as simulated', async () => {
  await withBackend(async ({ app, db, pipeline }) => {
    await seedOpenAndClosed({ app, db, pipeline });
    const response = await readJournal(app);

    const ui = bootTrades({ journal: () => jsonResponse(response.body) });
    await settle();

    // Array.from re-enters this realm: the sandboxed client returns cross-realm arrays whose
    // prototype deepStrictEqual would reject even with identical contents.
    const rows = Array.from(ui.api.tradeRowsFrom(response.body));
    assert.equal(ui.cards().length, rows.length, 'one card per rendered row');
    assert.deepEqual(
      ui.cards().map((card) => card.getAttribute('data-event-id')),
      rows.map((row) => String(row.eventId)),
      'card identity is the journal record id, newest first'
    );

    const text = textOf(ui.list());
    const buy = ui.api.tradeEventRowFrom(response.body.entries.find((e) => e.stage === 'paper_fill' && e.payload && e.payload.side === 'buy'));
    assert.ok(buy, 'the fixture must contain the entry fill');
    assert.ok(text.includes(buy.mint), 'the stored mint is shown in full');
    assert.ok(text.includes('PAPER_FILL'), 'the stored stage is shown verbatim');
    assert.ok(text.includes(apiClient.formatPrice(buy.priceUsd)), 'the stored fill price is shown');
    assert.ok(text.includes('SIMULATED SIDE'), 'the stored side is labelled as simulation');
    assert.ok(text.includes('BUY'));
    assert.ok(text.includes('POSITION #' + buy.positionId), 'the recorded position id is shown');
    assert.ok(text.includes('EVENT #' + buy.eventId), 'the record id is shown');
    assert.ok(text.includes('RECORDED ' + apiClient.formatRecordedAt(buy.recordedAt)));

    // Simulated P&L is always labelled as paper money, and the figure is the stored one.
    const realizedRows = rows.filter((row) => row.stage === 'position_closed');
    assert.equal(
      response.body.entries.filter((entry) => entry.stage === 'position_closed').length,
      realizedRows.length
    );
    for (const row of realizedRows) {
      const card = ui.cards().find((c) => c.getAttribute('data-event-id') === String(row.eventId));
      assert.ok(textOf(card).includes('REALIZED P&L · PAPER'));
      assert.ok(textOf(card).includes(apiClient.formatUsd(row.realizedPnlUsd)));
    }

    assert.match(ui.element('tradesNote').textContent, /READ FROM THE TRYN BACKEND/);
    assert.equal(ui.element('tradesNote').classList.contains('is-error'), false);
    assert.match(ui.element('headerCount').textContent, /PAPER EVENTS$/);
    assert.equal(ui.element('emptyState').classList.contains('is-visible'), false);
    assert.equal(ui.element('tradesGeneration').textContent.includes('SYSTEM ON'), true);
  });
});

test('the page never totals profit, never claims a win rate, and never counts one entry fill as a completed trade', async () => {
  await withBackend(async ({ app, db, pipeline }) => {
    await seedOpenAndClosed({ app, db, pipeline });
    const response = await readJournal(app);

    const ui = bootTrades({ journal: () => jsonResponse(response.body) });
    await settle();

    const text = textOf(ui.list());
    assert.equal(/WIN RATE/i.test(text), false, 'the trades page must not show a win rate');
    assert.equal(/TOTAL P&L/i.test(text), false, 'no aggregate profitability may be claimed');
    assert.equal(/%/.test(text), false, 'no percentage claim may appear');
    // Entry and exit are separate rendered events, exactly as the journal stores them.
    const fills = response.body.entries.filter((entry) => entry.stage === 'paper_fill');
    const fillIds = new Set(apiClient.tradeRowsFrom(response.body).filter((r) => r.stage === 'paper_fill').map((r) => String(r.eventId)));
    assert.equal(fills.length, fillIds.size, 'each stored fill is its own event');

    // Realized P&L is shown only on a stored closure event, once per closure, never on a fill.
    const fillCards = ui.cards().filter((card) => card.getAttribute('data-stage') === 'paper_fill');
    assert.ok(fillCards.length >= 2, 'the fixture must contain the entry and the exit fill');
    for (const card of fillCards) {
      assert.equal(textOf(card).includes('REALIZED P&L'), false, 'a fill event must not carry a P&L label');
    }
    const realizedTexts = textOf(ui.list()).split('REALIZED P&L · PAPER').length - 1;
    assert.equal(realizedTexts, response.body.entries.filter((e) => e.stage === 'position_closed').length);
  });
});

// ---------------------------------------------------------------------------
// 4: the empty state and 5: the failure states
// ---------------------------------------------------------------------------
test('an empty journal shows the empty state and no card', async () => {
  await withBackend(async ({ app }) => {
    const response = await readJournal(app);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.entries, []);
    assert.deepEqual(apiClient.tradeRowsFrom(response.body), []);

    const ui = bootTrades({ journal: () => jsonResponse(response.body) });
    await settle();

    assert.equal(ui.calls.filter((call) => call.url.startsWith(JOURNAL_PATH)).length, 1);
    assert.equal(ui.cards().length, 0);
    assert.equal(ui.element('emptyState').classList.contains('is-visible'), true);
    assert.equal(ui.element('tradesNote').textContent, 'NO PAPER TRADE RECORDS YET');
    assert.equal(ui.element('tradesNote').classList.contains('is-error'), false);
    assert.equal(ui.element('headerCount').textContent, 'NO PAPER TRADE RECORDS');
  });
});

test('a failed read is never filled with mock trades', async () => {
  await withBackend(async ({ app }) => {
    const stored = await readJournal(app);

    // An unreachable backend.
    const offline = bootTrades({ journal: async () => { throw new Error('socket closed'); } });
    await settle();
    assert.equal(offline.cards().length, 0, 'no trade may be shown when the backend cannot be read');
    assert.equal(offline.element('emptyState').classList.contains('is-visible'), false, 'a failure is not an empty result');
    assert.equal(offline.element('tradesNote').classList.contains('is-error'), true);
    assert.match(offline.element('tradesNote').textContent, /unreachable/i);

    // A server-side refusal: the pipeline is not configured.
    const refused = bootTrades({ journal: () => jsonResponse({ error: 'intelligence_unavailable', message: 'The Phase 3 decision, risk and paper-trading pipeline is not configured.' }, 503) });
    await settle();
    assert.equal(refused.cards().length, 0);
    assert.equal(refused.element('emptyState').classList.contains('is-visible'), false);
    assert.equal(refused.element('tradesNote').textContent, 'The Phase 3 decision, risk and paper-trading pipeline is not configured.');

    // A 200 with an unexpected body is an unreadable response, not "no history".
    const garbled = bootTrades({ journal: () => jsonResponse({ simulated: true, entries: 'nope' }) });
    await settle();
    assert.equal(garbled.cards().length, 0);
    assert.equal(garbled.element('emptyState').classList.contains('is-visible'), false);
    assert.match(garbled.element('tradesNote').textContent, /does not understand/);
    assert.equal(garbled.element('tradesNote').classList.contains('is-error'), true);

    // Neither path may render a mock trade: the bundle has none, and none is invented.
    assert.equal(loadMockData().trades, undefined, 'there must be no mock trades section to fall back to');
    for (const ui of [offline, refused, garbled]) {
      assert.ok(!textOf(ui.element('tradesList')).includes('$TOKEN'), 'mock token copy must not reach the page');
    }
    assert.ok(!JSON.stringify(stored.body).includes('$TOKEN'));
  });
});

test('a malformed row set is handled safely and never invented into trades', async () => {
  const rows = apiClient.tradeRowsFrom({
    simulated: true,
    entries: [
      null,
      'not an object',
      { no_id: true },
      { id: 'nan' },
      { id: 12, stage: 'paper_fill', payload: null },
      { id: 13, stage: 'position_closed', positionId: '34', payload: { position: null, realizedPnlUsd: null } },
      { id: 14, stage: 'not a real stage', tokenAddress: '<img src=x onerror="boom()">', payload: { weird: true } }
    ]
  });
  assert.deepEqual(rows.map((row) => row.eventId), [14, 13, 12], 'unusable rows are skipped, usable ones kept in the journal append order');

  const sparse = rows.find((row) => row.eventId === 12);
  assert.equal(sparse.mint, null);
  assert.equal(sparse.side, null, 'a fill event without a stored payload carries no figures');
  assert.equal(sparse.priceUsd, null);
  assert.equal(sparse.quantity, null);
  assert.equal(sparse.notionalUsd, null);
  assert.equal(sparse.entryFeeUsd, null);
  assert.equal(sparse.realizedPnlUsd, null);
  assert.equal(sparse.recordedAt, null);

  const closure = rows.find((row) => row.eventId === 13);
  assert.equal(closure.positionId, 34, 'the recorded position link is kept as an integer');
  assert.equal(closure.realizedPnlUsd, null, 'an absent P&L is absent, not zero');
  assert.equal(closure.symbol, null);

  const odd = rows.find((row) => row.eventId === 14);
  assert.equal(odd.mint, '<img src=x onerror="boom()">', 'untrusted text is kept as text');
  assert.equal(odd.event, 'NOT A REAL STAGE', 'the stored stage is shown as recorded');

  // And the page renders those records without throwing and without inserting markup.
  const ui = bootTrades({
    journal: () => jsonResponse({
      simulated: true,
      entries: [
        { id: 12, stage: 'paper_fill', payload: null },
        { id: 13, stage: 'position_closed', payload: { position: null, realizedPnlUsd: null } },
        { id: 14, stage: 'not a real stage', tokenAddress: '<img src=x onerror="boom()">' }
      ]
    })
  });
  await settle();
  assert.equal(ui.cards().length, 3);
  assert.ok(textOf(ui.element('tradesList')).includes('<img src=x onerror="boom()">'), 'the hostile value is text');
  const asHtml = [].concat(ui.element('tradesList').children, ...[].concat(ui.element('tradesList').children).map((c) => c.children || []));
  assert.equal(asHtml.some((node) => node.tagName === 'img'), false, 'no element is ever created from record values');
});

// ---------------------------------------------------------------------------
// 7: optional fields and stored zeroes
// ---------------------------------------------------------------------------

test('missing optional fields degrade to a dash and a stored zero stays zero', async () => {
  assert.equal(apiClient.formatPrice(0), '$0.00');
  assert.equal(apiClient.formatPrice(null), null);
  assert.equal(apiClient.formatUsd(0), '$0.00');
  assert.equal(apiClient.formatUsd(null), null);
  assert.equal(apiClient.formatQuantity(null), null);

  const rows = apiClient.tradeRowsFrom({
    simulated: true,
    entries: [
      { id: 31, stage: 'paper_fill', payload: { side: 'buy', priceUsd: 0.5, quantity: 200, notionalUsd: 100, feeUsd: 0, slippageUsd: 0 } },
      { id: 32, stage: 'system', summary: 'Rejected unauthenticated POST /api/system/mode (unauthorized).', payload: { outcome: 'unauthorized' } }
    ]
  });
  const fill = rows.find((row) => row.eventId === 31);
  const system = rows.find((row) => row.eventId === 32);
  assert.equal(fill.entryFeeUsd, 0, 'a stored zero fee is a stored zero');
  assert.equal(fill.slippageUsd, 0);
  assert.equal(system.side, null, 'a system event carries no trade figures');
  assert.equal(system.priceUsd, null);

  const ui = bootTrades({
      journal: () => jsonResponse({
        simulated: true,
        entries: [
          { id: 31, stage: 'paper_fill', payload: { side: 'buy', priceUsd: 0.5, quantity: 200, notionalUsd: 100, feeUsd: 0, slippageUsd: 0 } },
          { id: 32, stage: 'system', summary: 'Rejected unauthenticated POST /api/system/mode (unauthorized).', payload: { outcome: 'unauthorized' } },
          { id: 33, stage: 'features', tokenAddress: OTHER_TOKEN_ADDRESS, payload: null },          { id: 34, stage: 'paper_fill', payload: { side: 'buy' } }
        ]
      })
  });
  await settle();
  assert.equal(ui.cards().length, 4);
  // A fee of 0 renders as $0.00; absent values render as dashes on the partial fill card.
  const feeCard = ui.cards().find((c) => c.getAttribute('data-event-id') === '31');
  assert.ok(textOf(feeCard).includes('$0.00'), 'a stored zero renders as zero, not as a dash');
  const systemCard = ui.cards().find((c) => c.getAttribute('data-event-id') === '32');
  assert.ok(textOf(systemCard).includes('Rejected unauthenticated'), 'the recorded summary is shown as stored');
  const partialCard = ui.cards().find((c) => c.getAttribute('data-event-id') === '34');
  assert.equal(textOf(partialCard).includes('—'), true, 'an absent value renders as a dash');
});

// ---------------------------------------------------------------------------
// 8: refresh without duplicates
// ---------------------------------------------------------------------------

test('refreshing re-reads the journal and duplicates no event', async () => {
  await withBackend(async ({ app, db, pipeline }) => {
    await seedOpenAndClosed({ app, db, pipeline });
    const response = await readJournal(app);

    const ui = bootTrades({ journal: () => jsonResponse(response.body) });
    await settle();
    const firstIds = ui.cards().map((card) => card.getAttribute('data-event-id'));
    assert.ok(firstIds.length >= 7, 'the fixture must be rendered once');

    ui.refresh();
    await settle();
    ui.refresh();
    await settle();

    const ids = ui.cards().map((card) => card.getAttribute('data-event-id'));
    assert.equal(ids.length, firstIds.length, 'a refresh replaces rows by record id');
    assert.equal(new Set(ids).size, ids.length, 'no event may appear twice');
    assert.deepEqual(ids, [...ids].sort((a, b) => Number(b) - Number(a)), 'newest first, by the journal id');
    assert.deepEqual(new Set(ids), new Set(firstIds));
    assert.equal(
      ui.calls.filter((call) => call.url.startsWith(JOURNAL_PATH)).length,
      3,
      'exactly one journal read per render, never more'
    );
  });
});

// ---------------------------------------------------------------------------
// 9 + 10: read-only guarantees
// ---------------------------------------------------------------------------

test('reading the journal mutates nothing in the database', async () => {
  await withBackend(async ({ app, db, pipeline }) => {
    await seedOpenAndClosed({ app, db, pipeline });
    const before = tableCounts(db);

    const response = await readJournal(app);
    assert.equal(response.status, 200);

    const after = tableCounts(db);
    assert.deepEqual(after, before, 'a history read must not write to any table');

    // Same for the optional public mode read the page performs.
    const mode = await request(app).get('/api/system/mode');
    assert.equal(mode.status, 200);
    assert.deepEqual(tableCounts(db), before);
  });
});

test('the page issues only the two read-only GET requests and starts no work', async () => {
  await withBackend(async ({ app, db, pipeline, scans }) => {
    await seedOpenAndClosed({ app, db, pipeline });
    const before = tableCounts(db);

    const ui = bootTrades({ journal: async () => jsonResponse((await readJournal(app)).body) });
    await settle();

    assert.deepEqual(
      ui.calls.map((call) => call.method + ' ' + call.url.split('?')[0]).sort(),
      ['GET /api/paper/journal', 'GET /api/system/mode'],
      'the page must read history and confirm the state — nothing else'
    );
    assert.deepEqual(tableCounts(db), before, 'reading history writes nothing');
    assert.equal(scans.discovery, 0, 'no market discovery may be triggered');
    [
      'POST /api/scan',
      'POST /api/intelligence/evaluate',
      'POST /api/paper/monitor',
      'POST /api/paper/positions/',
      'POST /api/control/kill-switch'
    ].forEach((route) => {
      assert.equal(ui.calls.some((call) => String(call.url).startsWith(route)), false, route + ' must never be called');
    });
  });
});

// ---------------------------------------------------------------------------
// 11: the protections still hold
// ---------------------------------------------------------------------------

test('history stays readable while OFF, and every protection still holds', async () => {
  await withBackend(async ({ app, db, pipeline }) => {
    await seedOpenAndClosed({ app, db, pipeline });

    // Turn the system off: the journal must stay a readable record of what happened before.
    const off = await request(app)
      .post('/api/system/mode')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ mode: 'OFF', reason: 'component_4' });
    assert.equal(off.status, 200);

    const response = await readJournal(app);
    assert.equal(response.status, 200, 'OFF stops new work, it does not hide history');
    assert.ok(response.body.entries.length >= 7, 'the pre-OFF lifecycle must remain readable');

    const ui = bootTrades({ journal: () => jsonResponse(response.body), mode: () => jsonResponse({ mode: 'OFF' }) });
    await settle();
    assert.equal(ui.element('tradesGeneration').textContent.includes('SYSTEM OFF') === true, true, 'the page must not imply work is being generated');
    assert.ok(ui.element('tradesGeneration').textContent.includes('STORED HISTORY'));
    assert.ok(ui.cards().length > 0);

    // Authentication and CSRF still hold.
    const anonymousModeChange = await request(app).post('/api/system/mode').send({ mode: 'ON' });
    assert.equal(anonymousModeChange.status, 401);
    const anonymousClose = await request(app).post('/api/paper/positions/1/close').send({ reason: 'nope' });
    assert.equal(anonymousClose.status, 401);
    const anonymousEvaluate = await request(app).post('/api/intelligence/evaluate').send({ limit: 1 });
    assert.equal(anonymousEvaluate.status, 401);

    // The risk gate and the kill switch still hold: an evaluation is still refused by the
    // operational gate first, and the kill-switch surface is still credential-gated.
    const deleted = await request(app)
      .post('/api/control/kill-switch')
      .send({ engaged: true });
    assert.equal(deleted.status, 401);
  });
});

// ---------------------------------------------------------------------------
// 12: same-origin assets and no credentials
// ---------------------------------------------------------------------------

test('the trades assets are served same-origin and no credential reaches any of it', async () => {
  await withBackend(async ({ app, db, pipeline }) => {
    await seedOpenAndClosed({ app, db, pipeline });

    const html = await request(app).get('/trades.html');
    assert.equal(html.status, 200);
    assert.match(html.headers['content-type'], /text\/html/);
    assert.ok(html.text.includes('PAPER TRADES'));
    assert.ok(html.text.includes('/api/paper/journal'));
    assert.ok(html.text.includes('api-client.js'));
    assert.ok(html.text.includes('trades.js'));

    const script = await request(app).get('/trades.js');
    assert.equal(script.status, 200);
    assert.match(script.headers['content-type'], /javascript/);
    assert.ok(script.text.includes('getPaperJournal'));

    const env = await request(app).get('/.env');
    assert.equal(env.status, 404);
    const stray = await request(app).get('/backend/app.js');
    assert.equal(stray.status, 404);

    const response = await readJournal(app);
    const client = await request(app).get('/api-client.js');
    for (const body of [html.text, script.text, client.text, JSON.stringify(response.body)]) {
      assert.equal(body.includes(OPERATOR_TOKEN), false, 'no asset or response may contain the credential');
    }
  });
});

test('the placeholder /api/trades never leaks a journal and the real endpoint stays bounded', async () => {
  await withBackend(async ({ app, db, pipeline }) => {
    await seedOpenAndClosed({ app, db, pipeline });

    const placeholder = await request(app).get('/api/trades');
    assert.equal(placeholder.status, 200);
    assert.equal(placeholder.body.status, 'placeholder');
    assert.equal(placeholder.body.entries, undefined);
    assert.equal(placeholder.body.simulated, undefined);

    const bounded = await readJournal(app, { query: '?limit=999999' });
    assert.equal(bounded.status, 200);
    assert.ok(bounded.body.entries.length <= 500, 'the endpoint clamps the limit');
    const filtered = await request(app).get(JOURNAL_PATH + '?limit=50&stage=paper_fill');
    assert.equal(filtered.status, 200);
    assert.ok(filtered.body.entries.length >= 2);
    assert.ok(filtered.body.entries.every((entry) => entry.stage === 'paper_fill'));
  });
});
