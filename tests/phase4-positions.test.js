/**
 * Phase 4 component 3 — the Positions page on real persisted paper-trading data.
 *
 * Required proofs covered here:
 *   1. the page reads the actual persisted `paper_positions` rows;
 *   2. every displayed field equals the backend response;
 *   3. OPEN and CLOSED are mapped from the stored status;
 *   4. an empty result shows an empty state;
 *   5. a failed read never shows a mock position as real data;
 *   6. missing optional fields are handled safely;
 *   7. refreshing duplicates no position;
 *   8. reading positions mutates nothing;
 *   9. reading positions starts no scan, evaluation, provider call, open or close;
 *  10. the operational gate, authentication, risk gate and kill switch still hold.
 *
 * The evidence is produced by the real backend (real app, real SQLite database, real pipeline,
 * real routes) and rendered by the real shipped page code (`api-client.js` + `positions.js`) in a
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
const { TOKEN_ADDRESS, OTHER_TOKEN_ADDRESS, makeCandidate } = require('./helpers/market');
const apiClient = require('../api-client');

const ROOT = path.join(__dirname, '..');
const POSITIONS_PATH = '/api/paper/positions';
const PAGE_SCRIPTS = ['mock-data.js', 'api-client.js', 'positions.js'];
const ELEMENT_IDS = ['positionsList', 'emptyState', 'headerCount', 'positionsNote', 'positionsGeneration', 'positionsRefresh'];
/** Every table the paper-trading and intelligence pipeline writes to. */
const MUTATION_TABLES = [
  'paper_positions', 'paper_fills', 'paper_account_entries', 'paper_position_outcomes',
  'trade_journal', 'market_observations', 'decision_records', 'risk_decisions', 'risk_state',
  'market_intelligence_snapshots', 'system_metadata', 'operational_state_events'
];

// ---------------------------------------------------------------------------
// Backend harness
// ---------------------------------------------------------------------------

/** Two distinct mints, so one evaluation can open the open/closed pair the page must show. */
function defaultCandidates() {
  return [
    makeCandidate(),
    makeCandidate({ tokenAddress: OTHER_TOKEN_ADDRESS, symbol: 'OTH' })
  ];
}

async function withBackend(run, { candidates = defaultCandidates(), operationalState = 'ON' } = {}) {
  const db = await initializeDatabase(':memory:');
  try {
    const config = createConfig(operatorConfig({
      TRYN_SYSTEM_MODE: 'PAPER',
      TRYN_LOG_LEVEL: 'error',
      TRYN_API_EVALUATE_MIN_INTERVAL_MS: '0'
    }));
    const store = createOperationalStateStore({ db });
    if (operationalState === 'ON') store.set('ON', { actor: 'test', source: 'test', reason: 'component_3' });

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
    return await run({ app, db, store, scans, pipeline });
  } finally {
    db.close();
  }
}

function evaluate(app, limit = 1) {
  return request(app).post('/api/intelligence/evaluate').set(OPERATOR_HEADER, OPERATOR_TOKEN).send({ limit });
}

function storedPositions(db) {
  return db.prepare(`
    SELECT id, token_address AS tokenAddress, pair_address AS pairAddress, symbol, status,
      entry_price AS entryPrice, current_price AS currentPrice, quantity, size_usd AS sizeUsd,
      stop_price AS stopPrice, target_prices_json AS targetPricesJson, entry_fee_usd AS entryFeeUsd,
      exit_price AS exitPrice, exit_reason AS exitReason, realized_pnl_usd AS realizedPnlUsd,
      unrealized_pnl_usd AS unrealizedPnlUsd, opened_at AS openedAt, updated_at AS updatedAt,
      closed_at AS closedAt
    FROM paper_positions ORDER BY id ASC
  `).all();
}

function tableCounts(db) {
  const counts = {};
  for (const table of MUTATION_TABLES) counts[table] = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total;
  return counts;
}

async function readPositions(app, { query = '?limit=10' } = {}) {
  const response = await request(app).get(POSITIONS_PATH + query);
  return response;
}

/**
 * Opens two real paper positions and closes the first one at a trusted price, so the database
 * holds one open and one closed position — the two states the page must distinguish.
 */
async function seedOpenAndClosed({ app, db, pipeline }) {
  const opened = await evaluate(app, 2);
  assert.equal(opened.status, 200);
  const rows = storedPositions(db);
  assert.equal(rows.length, 2, 'the fixture must open two positions');

  pipeline.priceSource.recordObservation({
    tokenAddress: rows[0].tokenAddress,
    priceUsd: 1.5,
    observedAt: new Date(Date.now() - 1_000).toISOString(),
    providerFetchedAt: new Date(Date.now() - 1_000).toISOString(), qualityStatus: 'good', cacheState: 'fresh', provenance: 'positions_test',
    source: 'positions_test'
  });
  const closed = await request(app)
    .post(`/api/paper/positions/${rows[0].id}/close`)
    .set(OPERATOR_HEADER, OPERATOR_TOKEN)
    .send({ reason: 'positions_page_test' });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.closed, true);

  const after = storedPositions(db);
  assert.equal(after.filter((row) => row.status === 'open').length, 1);
  assert.equal(after.filter((row) => row.status === 'closed').length, 1);
  return { open: after.find((row) => row.status === 'open'), closed: after.find((row) => row.status === 'closed') };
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
 * Boots the shipped Positions page code with scripted responses.
 * `buildLineChart` is stubbed and records the series it is handed, so a test can prove the chart
 * is drawn from recorded backend prices and not from a mock series.
 */
function bootPositions({ positions, outcomes = () => jsonResponse({ simulated: true, outcomes: [] }), mode = () => jsonResponse({ mode: 'ON' }) } = {}) {
  const elements = new Map(ELEMENT_IDS.map((id) => [id, createElement(id)]));
  const calls = [];
  const charts = [];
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
    TS: { buildLineChart: (svg, series) => { charts.push(series); return { min: Math.min(...series), max: Math.max(...series) }; } },
    fetch: async (url, init) => {
      const call = { method: (init && init.method) || 'GET', url, init };
      calls.push(call);
      if (String(url).startsWith('/api/paper/positions/')) return outcomes(call);
      if (String(url).startsWith(POSITIONS_PATH)) return positions(call);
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
    charts,
    api: sandbox.TS_API,
    element: (id) => elements.get(id),
    cards: () => elements.get('positionsList').children.filter((child) => child.tagName === 'article'),
    list: () => elements.get('positionsList').children,
    refresh: () => elements.get('positionsRefresh').fire('click')
  };
}

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------
// 1 + 2 + 3: the data source, the field mapping and the two states
// ---------------------------------------------------------------------------

test('the page reads the persisted paper positions and its fields match the stored rows', async () => {
  await withBackend(async ({ app, db, pipeline }) => {
    const { open, closed } = await seedOpenAndClosed({ app, db, pipeline });

    const response = await readPositions(app);
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.body).sort(), ['liveTradingEnabled', 'openPositions', 'recentPositions', 'simulated']);
    assert.equal(response.body.simulated, true, 'the backend marks the payload as simulated');
    assert.equal(response.body.liveTradingEnabled, false);
    assert.equal(response.body.openPositions.length, 1);
    // The open position is also recent: the two lists overlap and must not become two rows.
    assert.equal(response.body.recentPositions.length, 2);

    const rows = apiClient.positionRowsFrom(response.body);
    assert.equal(rows.length, 2, 'one row per persisted position, not one per list entry');
    assert.equal(new Set(rows.map((row) => row.positionId)).size, 2);
    assert.deepEqual(rows.map((row) => row.positionId), [open.id, closed.id], 'open positions come first');

    const openRow = rows[0];
    assert.equal(openRow.isOpen, true);
    assert.equal(openRow.status, 'open');
    assert.equal(openRow.mint, open.tokenAddress);
    assert.equal(openRow.symbol, open.symbol, 'the stored symbol is used when the record has one');
    assert.equal(openRow.entryPrice, open.entryPrice);
    assert.equal(openRow.quantity, open.quantity);
    assert.equal(openRow.sizeUsd, open.sizeUsd);
    assert.equal(openRow.currentPrice, open.currentPrice);
    assert.equal(openRow.unrealizedPnlUsd, open.unrealizedPnlUsd);
    assert.equal(openRow.entryFeeUsd, open.entryFeeUsd);
    assert.equal(openRow.openedAt, open.openedAt);
    assert.equal(openRow.closedAt, null);
    assert.equal(openRow.realizedPnlUsd, open.realizedPnlUsd);
    assert.equal(openRow.simulated, true);

    const closedRow = rows[1];
    assert.equal(closedRow.isOpen, false);
    assert.equal(closedRow.status, 'closed');
    assert.equal(closedRow.statusLabel, 'CLOSED');
    assert.equal(closedRow.mint, closed.tokenAddress);
    assert.equal(closedRow.entryPrice, closed.entryPrice);
    assert.equal(closedRow.exitPrice, closed.exitPrice);
    assert.equal(closedRow.realizedPnlUsd, closed.realizedPnlUsd);
    assert.equal(closedRow.exitReason, closed.exitReason);
    assert.equal(closedRow.closedAt, closed.closedAt);
    assert.equal(closedRow.unrealizedPnlUsd, closed.unrealizedPnlUsd);
  });
});

test('the rendered cards show the stored values, labelled as simulated', async () => {
  await withBackend(async ({ app, db, pipeline }) => {
    const { open, closed } = await seedOpenAndClosed({ app, db, pipeline });
    const response = await readPositions(app);

    const ui = bootPositions({ positions: () => jsonResponse(response.body) });
    await settle();

    assert.equal(ui.cards().length, 2);
    assert.deepEqual(ui.cards().map((card) => card.getAttribute('data-position-id')), [String(open.id), String(closed.id)]);
    assert.deepEqual(ui.cards().map((card) => card.getAttribute('data-status')), ['open', 'closed']);

    const openText = textOf(ui.cards()[0]);
    assert.ok(openText.includes(open.tokenAddress), 'the stored mint must be shown in full');
    assert.ok(openText.includes(open.symbol), 'the stored symbol must be shown');
    assert.ok(openText.includes(apiClient.formatPrice(open.entryPrice)));
    assert.ok(openText.includes(apiClient.formatQuantity(open.quantity)));
    assert.ok(openText.includes(apiClient.formatUsd(open.sizeUsd)));
    assert.ok(openText.includes(apiClient.formatUsd(open.unrealizedPnlUsd)));
    assert.ok(openText.includes(apiClient.formatRecordedAt(open.openedAt)));
    assert.ok(openText.includes('UNREALIZED P&L · PAPER'), 'simulated P&L must be labelled');
    assert.ok(openText.includes('PAPER · SIMULATED'));
    assert.ok(openText.includes('OPEN'));

    const closedText = textOf(ui.cards()[1]);
    assert.ok(closedText.includes(apiClient.formatPrice(closed.exitPrice)));
    assert.ok(closedText.includes(apiClient.formatUsd(closed.realizedPnlUsd)));
    assert.ok(closedText.includes(apiClient.formatRecordedAt(closed.closedAt)));
    assert.ok(closedText.includes(closed.exitReason.toUpperCase()));
    assert.ok(closedText.includes('REALIZED P&L · PAPER'));
    assert.ok(closedText.includes('CLOSED'));

    assert.deepEqual(ui.list().map((node) => node.className), ['positions-group', 'position', 'positions-group', 'position']);
    assert.match(ui.element('headerCount').textContent, /^1 OPEN · 1 CLOSED$/);
    assert.match(ui.element('positionsNote').textContent, /1 OPEN · 1 CLOSED · READ FROM THE TRYN BACKEND/);
    assert.equal(ui.element('emptyState').classList.contains('is-visible'), false);
    assert.equal(ui.element('positionsNote').classList.contains('is-error'), false);
  });
});

test('the chart is drawn only from recorded backend checkpoint prices', async () => {
  await withBackend(async ({ app, db, pipeline }) => {
    const { open } = await seedOpenAndClosed({ app, db, pipeline });
    const response = await readPositions(app);

    // One recorded checkpoint, one not-yet-due checkpoint: only the recorded price is plottable.
    const outcomes = {
      simulated: true,
      outcomes: [
        { checkpointMinutes: 1, status: 'recorded', priceUsd: 1.25, observationAt: new Date(Date.parse(open.openedAt) + 60_000).toISOString(), grossReturnPct: 25 },
        { checkpointMinutes: 5, status: 'not_due', priceUsd: null, observationAt: null }
      ]
    };
    const ui = bootPositions({
      positions: () => jsonResponse(response.body),
      outcomes: (call) => (call.url.includes(`/${open.id}/`) ? jsonResponse(outcomes) : jsonResponse({ simulated: true, outcomes: [] }))
    });
    await settle();

    assert.equal(ui.charts.length, 1, 'only the open position with a recorded checkpoint has a series');
    // Spread into a host array: the plotted series is created inside the page's vm context.
    assert.deepEqual([...ui.charts[0]], [open.entryPrice, 1.25], 'the series is the stored entry price plus the recorded checkpoint');
    const openText = textOf(ui.cards()[0]);
    assert.ok(openText.includes('ENTRY'));
    assert.ok(openText.includes('+1M'));
    assert.ok(openText.includes('2 RECORDED CHECKPOINTS'));

    // A position without a recorded checkpoint gets no line at all.
    const empty = bootPositions({ positions: () => jsonResponse(response.body) });
    await settle();
    assert.equal(empty.charts.length, 0);
    assert.ok(textOf(empty.cards()[0]).includes('NO RECORDED PRICE HISTORY YET'));
  });
});

// ---------------------------------------------------------------------------
// 4 + 5: the empty state and the failure states
// ---------------------------------------------------------------------------

test('an empty result shows the empty state and no card', async () => {
  await withBackend(async ({ app }) => {
    const response = await readPositions(app);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.openPositions, []);
    assert.deepEqual(response.body.recentPositions, []);
    assert.deepEqual(apiClient.positionRowsFrom(response.body), []);

    const ui = bootPositions({ positions: () => jsonResponse(response.body) });
    await settle();

    assert.equal(ui.cards().length, 0);
    assert.equal(ui.element('emptyState').classList.contains('is-visible'), true);
    assert.equal(ui.element('positionsNote').classList.contains('is-error'), false);
    assert.equal(ui.element('positionsNote').textContent, 'NO PAPER POSITIONS YET');
    assert.equal(ui.element('headerCount').textContent, 'NO PAPER POSITIONS');
  });
});

test('a failed read is never filled with mock positions', async () => {
  await withBackend(async ({ app }) => {
    const stored = await readPositions(app);

    // An unreachable backend.
    const offline = bootPositions({ positions: async () => { throw new Error('socket closed'); } });
    await settle();
    assert.equal(offline.cards().length, 0, 'no position may be shown when the backend cannot be read');
    assert.equal(offline.element('emptyState').classList.contains('is-visible'), false, 'a failure is not an empty result');
    assert.equal(offline.element('positionsNote').classList.contains('is-error'), true);
    assert.match(offline.element('positionsNote').textContent, /unreachable/i);

    // A server-side refusal: the pipeline is not configured.
    const refused = bootPositions({ positions: () => jsonResponse({ error: 'intelligence_unavailable', message: 'The Phase 3 decision, risk and paper-trading pipeline is not configured.' }, 503) });
    await settle();
    assert.equal(refused.cards().length, 0);
    assert.equal(refused.element('emptyState').classList.contains('is-visible'), false);
    assert.equal(refused.element('positionsNote').textContent, 'The Phase 3 decision, risk and paper-trading pipeline is not configured.');

    // A 200 with an unexpected body is an unreadable response, not "no positions".
    const garbled = bootPositions({ positions: () => jsonResponse({ openPositions: 'nope', recentPositions: [] }) });
    await settle();
    assert.equal(garbled.cards().length, 0);
    assert.equal(garbled.element('emptyState').classList.contains('is-visible'), false);
    assert.match(garbled.element('positionsNote').textContent, /does not understand/);
    assert.equal(garbled.element('positionsNote').classList.contains('is-error'), true);

    // Neither path may render a mock position: the bundle has none, and none is invented.
    assert.equal(loadMockData().positions, undefined, 'there must be no mock positions section to fall back to');
    for (const ui of [offline, refused, garbled]) {
      assert.ok(!textOf(ui.element('positionsList')).includes('$TOKEN'), 'mock token copy must not reach the page');
    }
    assert.ok(!JSON.stringify(stored.body).includes('$TOKEN'));
  });
});

test('a missing client leaves the page inert instead of showing positions', async () => {
  const elements = new Map(ELEMENT_IDS.map((id) => [id, createElement(id)]));
  const sandbox = {
    console,
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElement: (tagName) => createElement(tagName),
      createElementNS: (_namespace, tagName) => createElement(tagName)
    },
    window: {},
    TS: { buildLineChart: () => ({}) },
    fetch: async () => { throw new Error('the page must not read positions without a client'); }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const file of ['mock-data.js', 'positions.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }
  await settle();

  assert.equal(elements.get('positionsList').children.length, 0);
  assert.equal(elements.get('emptyState').classList.contains('is-visible'), false);
  assert.equal(elements.get('positionsRefresh').disabled, true);
  assert.match(elements.get('positionsNote').textContent, /API CLIENT DID NOT LOAD/);
});

// ---------------------------------------------------------------------------
// 6: optional fields
// ---------------------------------------------------------------------------

test('missing optional fields degrade to a dash and never crash the page', () => {
  const rows = apiClient.positionRowsFrom({
    simulated: true,
    openPositions: [],
    recentPositions: [
      { id: 4, tokenAddress: TOKEN_ADDRESS, status: 'open' },
      { id: 5, tokenAddress: '<img src=x onerror="boom()">', symbol: '', status: 'closed', entryPrice: 0, quantity: 0, sizeUsd: 0, currentPrice: null, exitPrice: null, realizedPnlUsd: null, entryFeeUsd: null, openedAt: 'not-a-date', closedAt: null, exitReason: null, targetPrices: null },
      { tokenAddress: TOKEN_ADDRESS, status: 'open' }
    ]
  });
  assert.equal(rows.length, 2, 'a position without a usable id cannot be identified and is skipped');

  const byId = new Map(rows.map((row) => [row.positionId, row]));
  const sparse = byId.get(4);
  assert.equal(sparse.symbol, null, 'a symbol the record does not store is not invented');
  assert.equal(sparse.entryPrice, null);
  assert.equal(sparse.quantity, null);
  assert.equal(sparse.sizeUsd, null);
  assert.equal(sparse.currentPrice, null);
  assert.equal(sparse.unrealizedPnlUsd, null);
  assert.equal(sparse.openedAt, null);
  assert.equal(sparse.isOpen, true);

  const hostile = byId.get(5);
  assert.equal(hostile.mint, '<img src=x onerror="boom()">', 'untrusted text is kept as text');
  assert.equal(hostile.symbol, null, 'an empty symbol is absent, not an empty label');
  assert.equal(hostile.openedAt, null);
  assert.equal(hostile.exitPrice, null);
  assert.equal(hostile.targets.length, 0);

  // A stored zero is still a stored zero: it is not the same as an absent value.
  assert.equal(apiClient.formatPrice(0), '$0.00');
  assert.equal(apiClient.formatPrice(null), null);
  assert.equal(apiClient.formatUsd(0), '$0.00');
  assert.equal(apiClient.formatUsd(null), null);
  assert.equal(apiClient.formatQuantity(null), null);

  // And the page renders those records without throwing.
  const ui = bootPositions({
    positions: () => jsonResponse({
      simulated: true,
      openPositions: [],
      recentPositions: [
        { id: 4, tokenAddress: TOKEN_ADDRESS, status: 'open' },
        { id: 5, tokenAddress: '<img src=x onerror="boom()">', status: 'closed' }
      ]
    })
  });
  return settle().then(() => {
    assert.equal(ui.cards().length, 2);
    assert.ok(textOf(ui.cards()[0]).includes('—'));
    assert.ok(!ui.element('positionsList').innerHTML);
  });
});

// ---------------------------------------------------------------------------
// 7: refreshing
// ---------------------------------------------------------------------------

test('refreshing repeats no position, even when the lists overlap or repeat a row', async () => {
  await withBackend(async ({ app, db, pipeline }) => {
    const { open, closed } = await seedOpenAndClosed({ app, db, pipeline });
    const response = await readPositions(app);

    const repeated = {
      simulated: true,
      liveTradingEnabled: false,
      // The same position twice, and an open position that is also in `recentPositions`.
      openPositions: [response.body.openPositions[0], response.body.openPositions[0]],
      recentPositions: [response.body.recentPositions[0], response.body.recentPositions[0], response.body.recentPositions[1]]
    };
    let payload = response.body;
    const ui = bootPositions({ positions: () => jsonResponse(payload) });
    await settle();
    assert.equal(ui.cards().length, 2);

    payload = repeated;
    ui.refresh();
    await settle();

    const ids = ui.cards().map((card) => card.getAttribute('data-position-id'));
    assert.deepEqual(ids, [String(open.id), String(closed.id)], 'a refresh must not duplicate a position');

    // A position that closed since the first read updates its row instead of adding one.
    payload = {
      simulated: true,
      liveTradingEnabled: false,
      openPositions: [],
      recentPositions: [{ ...response.body.openPositions[0], status: 'closed', exitPrice: 1.4, realizedPnlUsd: 1.25, closedAt: new Date().toISOString(), exitReason: 'stop_loss' }]
    };
    ui.refresh();
    await settle();

    assert.equal(ui.cards().length, 2, 'the closed position replaced its open row');
    assert.deepEqual(ui.cards().map((card) => card.getAttribute('data-status')), ['closed', 'closed']);
    assert.match(ui.element('headerCount').textContent, /^0 OPEN · 2 CLOSED$/);
  });
});

// ---------------------------------------------------------------------------
// 8 + 9: no mutations and no work started
// ---------------------------------------------------------------------------

test('reading positions mutates nothing and starts no scan, evaluation, provider call or trade', async () => {
  await withBackend(async ({ app, db, pipeline, scans }) => {
    await seedOpenAndClosed({ app, db, pipeline });
    const before = tableCounts(db);
    assert.equal(scans.discovery, 0, 'an evaluation reuses the latest scan, it does not run one');

    for (let i = 0; i < 3; i += 1) {
      const response = await readPositions(app);
      assert.equal(response.status, 200);
      const rows = apiClient.positionRowsFrom(response.body);
      for (const row of rows) {
        const outcomes = await request(app).get(`/api/paper/positions/${row.positionId}/outcomes`);
        assert.equal(outcomes.status, 200);
      }
    }

    assert.deepEqual(tableCounts(db), before, 'reading positions and outcomes must not write anything');
    assert.equal(scans.discovery, 0, 'no discovery scan may start');
  });
});

test('loading and refreshing the page issues read-only requests only', async () => {
  await withBackend(async ({ app, db, pipeline }) => {
    const { open, closed } = await seedOpenAndClosed({ app, db, pipeline });
    const response = await readPositions(app);
    const outcomes = { id: open.id, tokenAddress: open.tokenAddress, simulated: true, outcomes: [] };

    const ui = bootPositions({
      positions: () => jsonResponse(response.body),
      outcomes: () => jsonResponse({ simulated: true, outcomes: [] })
    });
    await settle();
    ui.refresh();
    await settle();

    assert.ok(ui.calls.length >= 4, 'the page read positions, outcomes and the operational state');
    for (const call of ui.calls) {
      assert.equal(call.method, 'GET', `${call.method} ${call.url} is not a read`);
      const allowed = call.url === '/api/system/mode'
        || call.url.startsWith(POSITIONS_PATH);
      assert.ok(allowed, `unexpected request: ${call.url}`);
    }
    assert.equal(ui.calls.filter((call) => call.url.startsWith(POSITIONS_PATH + '?')).length, 2, 'the refresh re-reads the positions');
    assert.equal(ui.calls.filter((call) => call.url.endsWith('/outcomes')).length, 4, 'each read refreshes the recorded checkpoints too');
    assert.ok(ui.calls.some((call) => call.url.includes(`/${open.id}/outcomes`)));
    assert.ok(ui.calls.some((call) => call.url.includes(`/${closed.id}/outcomes`)));
    assert.ok(!ui.calls.some((call) => /scan|evaluate|monitor|close|kill-switch/.test(call.url)));

    // And the client has no code path that could start work, even though one was never called.
    const client = fs.readFileSync(path.join(ROOT, 'api-client.js'), 'utf8');
    for (const forbidden of ['/api/scan', '/api/intelligence/evaluate', '/api/paper/monitor', '/close', '/api/control/kill-switch']) {
      assert.ok(!client.includes(`request('${forbidden}`), `the client must not call ${forbidden}`);
    }
    assert.ok(!/localStorage|sessionStorage/.test(fs.readFileSync(path.join(ROOT, 'positions.js'), 'utf8')));
    void outcomes;
  });
});

// ---------------------------------------------------------------------------
// 10: the operational state, authentication, risk gate and kill switch
// ---------------------------------------------------------------------------

test('positions stay readable while OFF, and the gates still refuse new work', async () => {
  await withBackend(async ({ app, db, store, pipeline, scans }) => {
    const { open, closed } = await seedOpenAndClosed({ app, db, pipeline });
    const whileOn = await readPositions(app);

    // Authentication still gates every state-changing route.
    assert.equal((await request(app).post('/api/scan')).status, 401);
    assert.equal((await request(app).post('/api/control/kill-switch').send({ engaged: true })).status, 401);
    assert.equal((await request(app).post(`/api/paper/positions/${open.id}/close`).send({})).status, 401);

    store.set('OFF', { actor: 'test', source: 'test', reason: 'component_3' });

    // OFF still refuses new work...
    const refusedScan = await request(app).post('/api/scan').set(OPERATOR_HEADER, OPERATOR_TOKEN);
    assert.equal(refusedScan.status, 409);
    assert.equal(refusedScan.body.error, 'system_off');
    const refusedEvaluate = await evaluate(app);
    assert.equal(refusedEvaluate.status, 409);
    assert.equal(refusedEvaluate.body.error, 'system_off');
    assert.equal(scans.discovery, 0);

    // ...while the stored positions remain readable, unchanged, and are labelled as history.
    const whileOff = await readPositions(app);
    assert.equal(whileOff.status, 200);
    assert.deepEqual(whileOff.body.openPositions, whileOn.body.openPositions);
    assert.deepEqual(whileOff.body.recentPositions, whileOn.body.recentPositions);

    const ui = bootPositions({ positions: () => jsonResponse(whileOff.body), mode: () => jsonResponse({ mode: 'OFF' }) });
    await settle();
    assert.equal(ui.cards().length, 2, 'stored positions stay visible while OFF');
    assert.match(ui.element('positionsGeneration').textContent, /NO NEW POSITIONS CAN BE OPENED/);
    assert.ok(!/NEW POSITION IS RECORDED|A POSITION IS RECORDED ONLY WHEN/.test(ui.element('positionsGeneration').textContent));
  });
});

test('an unverifiable operational state is reported and opens nothing', async () => {
  const config = createConfig(operatorConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' }));
  const db = await initializeDatabase(':memory:');
  try {
    const app = createApp({ ...config, db, allowUnverifiedOperationalState: true });
    const mode = await request(app).get('/api/system/mode');
    assert.equal(mode.body.mode, 'UNMANAGED');

    const ui = bootPositions({
      positions: () => jsonResponse({ simulated: true, liveTradingEnabled: false, openPositions: [], recentPositions: [] }),
      mode: () => jsonResponse(mode.body)
    });
    await settle();
    assert.match(ui.element('positionsGeneration').textContent, /OPERATIONAL STATE NOT VERIFIED/);
    assert.equal(ui.cards().length, 0);
    assert.equal(ui.element('emptyState').classList.contains('is-visible'), true);
  } finally {
    db.close();
  }
});

test('the kill switch still blocks new positions while stored ones stay readable', async () => {
  await withBackend(async ({ app, db, pipeline }) => {
    const { open, closed } = await seedOpenAndClosed({ app, db, pipeline });
    const before = await readPositions(app);

    const engaged = await request(app)
      .post('/api/control/kill-switch')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ engaged: true, reason: 'positions_page_test' });
    assert.equal(engaged.status, 200);
    assert.equal(engaged.body.killSwitch, true);

    // A new evaluation is refused by the risk gate, so no position is opened.
    const evaluated = await evaluate(app, 2);
    assert.equal(evaluated.status, 200);
    assert.ok(evaluated.body.evaluations.every((entry) => entry.execution.executed !== true), 'the kill switch must block new entries');
    assert.equal(storedPositions(db).length, 2, 'no new paper position may be opened while the kill switch is engaged');

    const after = await readPositions(app);
    assert.equal(after.status, 200);
    assert.deepEqual(after.body.recentPositions.map((row) => row.id), before.body.recentPositions.map((row) => row.id));
  });
});

// ---------------------------------------------------------------------------
// The page is still the Positions page
// ---------------------------------------------------------------------------

test('the positions page keeps its design, navigation and read-only source', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'positions.html'), 'utf8');
  for (const id of ELEMENT_IDS) assert.match(html, new RegExp(`id="${id}"`), `${id} must exist in the page markup`);
  assert.match(html, /<p class="header-sub">PAPER POSITIONS<\/p>/);
  assert.match(html, /SIMULATED · NOT REAL MONEY/);
  assert.match(html, /<script src="api-client\.js"><\/script>/);

  // Navigation and the rest of the page are untouched.
  const nav = html.slice(html.indexOf('<nav'), html.indexOf('</nav>'));
  assert.deepEqual(nav.match(/href="([^"]+)"/g), [
    'href="index.html"', 'href="live.html"', 'href="trades.html"', 'href="positions.html"', 'href="wallet.html"', 'href="settings.html"'
  ]);
  assert.match(html, /class="wordmark"/);
  assert.equal((html.match(/<nav/g) || []).length, 1);

  // The read-only source, and no page or asset added.
  assert.match(html, /TRYN \/api\/paper\/positions · READ ONLY/);
  assert.ok(!fs.existsSync(path.join(ROOT, 'paper-positions.html')), 'no separate page was added');

  const config = createConfig(operatorConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' }));
  const db = await initializeDatabase(':memory:');
  try {
    const app = createApp({ ...config, db, allowUnverifiedOperationalState: true });
    const served = await request(app).get('/positions.html');
    assert.equal(served.status, 200);
    assert.ok(served.text.includes('PAPER POSITIONS'));
    assert.ok(!served.text.includes(OPERATOR_TOKEN), 'the served page must not carry a credential');

    const script = await request(app).get('/positions.js');
    assert.equal(script.status, 200);
    assert.ok(script.text.includes('PAPER · SIMULATED'));
  } finally {
    db.close();
  }
});
