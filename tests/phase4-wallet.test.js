/**
 * Phase 4 component 5 — the Wallet page on the configured public address and a verified RPC balance.
 *
 * Required proofs covered here:
 *   1. the configured public address is displayed (truncated, with the full value for copy);
 *   2. a real zero balance is distinguishable from an unavailable balance;
 *   3. a missing public address is reported, never derived and never shown as a fabricated value;
 *   4. a missing RPC configuration is reported explicitly;
 *   5. an RPC failure, an RPC error and a malformed reply never render as a zero balance;
 *   6. no private key, seed phrase, RPC credential or provider secret reaches the UI;
 *   7. loading and refreshing issue only the one permitted read;
 *   8. reading the wallet mutates nothing in the database;
 *   9. no scan, evaluation, position change, journal write, signing or broadcast occurs;
 *  10. the page states that live trading is disabled and the system is paper/simulated;
 *  11. the existing controls still hold (authentication, operational gate);
 *  12. navigation and the earlier components remain intact.
 *
 * The evidence is produced by the real backend (real app, real SQLite database, real route) with
 * the real wallet reader pointed at a scripted RPC, and rendered by the real shipped page code
 * (`api-client.js` + `wallet.js`) in a stub DOM. Deterministic and offline.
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
const { createWalletReader } = require('../backend/wallet/view');
const { OPERATOR_HEADER, OPERATOR_TOKEN, operatorConfig } = require('./helpers/operator');
const { TOKEN_ADDRESS, OTHER_TOKEN_ADDRESS } = require('./helpers/market');
const apiClient = require('../api-client');

const ROOT = path.join(__dirname, '..');
const WALLET_PATH = '/api/wallet';
const PAGE_SCRIPTS = ['api-client.js', 'wallet.js'];
const ELEMENT_IDS = [
  'solBalance', 'balanceNote', 'headerCount', 'walletNote', 'walletRefresh',
  'walletAddress', 'copyBtn', 'walletNetwork', 'walletSource',
  'walletRetrieved', 'walletTokens', 'walletTrading'
];
const MUTATION_TABLES = [
  'paper_positions', 'paper_fills', 'paper_account_entries', 'paper_position_outcomes',
  'trade_journal', 'market_observations', 'decision_records', 'risk_decisions', 'risk_state',
  'market_intelligence_snapshots', 'system_metadata', 'operational_state_events'
];

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/** A scripted JSON-RPC transport for the wallet reader. */
function rpcStub(responses) {
  const calls = [];
  async function fetchImpl(url, init) {
    const body = init && init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: body ? body.method : null });
    const respond = responses.method ? responses : responses.default;
    const reply = typeof respond === 'function' ? respond(body, url) : respond;
    if (reply instanceof Error) throw reply;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: reply.json ? reply.json : async () => reply
    };
  }
  fetchImpl.calls = calls;
  return fetchImpl;
}

function balanceReply(lamports, slot = 123) {
  return { jsonrpc: '2.0', id: 1, result: { context: { slot }, value: lamports } };
}

/** Real backend, with the wallet reader wired through the same path the server uses. */
async function withBackend(run, { secrets = {}, reader = null, operationalState = 'ON' } = {}) {
  const db = await initializeDatabase(':memory:');
  try {
    const config = createConfig(operatorConfig({
      TRYN_SYSTEM_MODE: 'PAPER',
      TRYN_LOG_LEVEL: 'error',
      TRYN_API_EVALUATE_MIN_INTERVAL_MS: '0'
    }));
    const store = createOperationalStateStore({ db });
    if (operationalState === 'ON') store.set('ON', { actor: 'test', source: 'test', reason: 'component_5' });
    if (operationalState === 'OFF') store.set('OFF', { actor: 'test', source: 'test', reason: 'component_5' });

    const scans = { discovery: 0 };
    const marketIntelligence = {
      scan: async () => {
        scans.discovery += 1;
        return { status: 'ok', scannedAt: new Date().toISOString(), candidates: [], rejected: [], warnings: [], snapshotsPersisted: 0 };
      },
      getLatestScan: () => null
    };
    const pipeline = createIntelligencePipeline({ config, db, marketIntelligence, operationalState: store });
    const walletReader = reader || createWalletReader({ secrets: { ...secrets }, fetchImpl: rpcStub({ default: balanceReply(1_500_000_000) }) });
    const app = createApp({
      ...config,
      db,
      marketIntelligence,
      intelligencePipeline: pipeline,
      operationalState: store,
      walletReader
    });
    return await run({ app, db, store, scans, pipeline, walletReader });
  } finally {
    db.close();
  }
}

function tableCounts(db) {
  const counts = {};
  for (const table of MUTATION_TABLES) counts[table] = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total;
  return counts;
}

async function readWallet(app) {
  return request(app).get(WALLET_PATH);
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

/** The mock bundle as the browser sees it, so a test can prove what it does not contain. */
function loadMockData() {
  const sandbox = { window: {} };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'mock-data.js'), 'utf8'), sandbox, { filename: 'mock-data.js' });
  return sandbox.TS_MOCK;
}

/** Boots the shipped Wallet page code with a scripted response and clipboard recorder. */
function bootWallet({ wallet = () => jsonResponse({ simulated: true, liveTradingEnabled: false, wallet: { available: false, reason: 'public_key_not_configured', address: null, balance: null } }) } = {}) {
  const elements = new Map(ELEMENT_IDS.map((id) => [id, createElement(id)]));
  const calls = [];
  const copied = [];
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElement: (tagName) => createElement(tagName)
    },
    window: {},
    TS: {
      copyToClipboard: async (text, btn) => {
        copied.push(text);
        btn.textContent = 'COPIED';
      }
    },
    fetch: async (url, init) => {
      const call = { method: (init && init.method) || 'GET', url };
      calls.push(call);
      if (String(url).startsWith(WALLET_PATH)) return wallet(call);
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
    copied,
    api: sandbox.TS_API,
    element: (id) => elements.get(id),
    refresh: () => elements.get('walletRefresh').fire('click'),
    copy: () => elements.get('copyBtn').fire('click')
  };
}

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------
// 1 + 2: the configured address and the verified balance
// ---------------------------------------------------------------------------

test('the configured public address and a verified balance are displayed as stored', async () => {
  const rpc = rpcStub({ default: balanceReply(2_500_000_000) });
  await withBackend(async ({ app, walletReader }) => {
    assert.equal(walletReader.configuration().addressConfigured, true);
    assert.equal(walletReader.configuration().rpcConfigured, true);

    const response = await readWallet(app);
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.body).sort(), ['liveTradingEnabled', 'simulated', 'wallet']);
    assert.equal(response.body.simulated, true);
    assert.equal(response.body.liveTradingEnabled, false);

    const view = apiClient.walletViewFrom(response.body);
    assert.ok(view, 'the payload must map');
    assert.equal(view.available, true);
    assert.equal(view.reason, null);
    assert.equal(view.address, TOKEN_ADDRESS, 'the configured public address is returned in full for copying');
    assert.equal(view.network, 'solana-mainnet');
    assert.equal(view.source, 'helius_rpc');
    assert.equal(view.balanceVerified, true);
    assert.equal(view.balanceValue, 1.5, 'lamports are converted by the backend, once');
    assert.equal(view.balanceSymbol, 'SOL');
    assert.equal(view.tokens.supported, false, 'token holdings are declared unsupported');
    assert.ok(view.retrievedAt, 'the retrieval time is carried');

    // The response never carries the endpoint or any credential.
    assert.ok(!JSON.stringify(response.body).includes('rpc.helius'), 'no endpoint URL in the response');
    assert.ok(!JSON.stringify(response.body).includes('api-key'), 'no api key in the response');

    const ui = bootWallet({ wallet: () => jsonResponse(response.body) });
    await settle();

    assert.equal(ui.element('solBalance').textContent, '1.5 SOL');
    assert.match(ui.element('balanceNote').textContent, /VERIFIED PUBLIC BALANCE/);
    assert.equal(ui.element('walletAddress').textContent, shortOf(TOKEN_ADDRESS));
    assert.equal(ui.element('walletAddress').getAttribute('title'), TOKEN_ADDRESS, 'the full value stays available to the copy button');
    assert.equal(ui.element('walletNetwork').textContent, 'solana-mainnet');
    assert.match(ui.element('walletRetrieved').textContent, /Z$/);
    assert.equal(ui.element('headerCount').textContent, 'VERIFIED · PAPER');
    assert.equal(ui.element('walletTrading').textContent, 'PAPER ONLY · LIVE DISABLED');
    assert.ok(textOf(ui.element('walletNote')).includes('PAPER · SIMULATED'));

    // Copying uses the full public address, never a truncated one and never nothing.
    ui.copy();
    await settle();
    assert.deepEqual(ui.copied, [TOKEN_ADDRESS]);
  }, { secrets: { walletPublicKey: TOKEN_ADDRESS, heliusRpcUrl: 'https://rpc.helius/?api-key=secret-value' }, reader: null });
});

test('a real zero balance is verified data, not an unavailable balance', async () => {
  await withBackend(async ({ app }) => {
    const response = await readWallet(app);
    const view = apiClient.walletViewFrom(response.body);
    assert.equal(view.available, true, 'zero lamports is a successful read');
    assert.equal(view.balanceValue, 0, 'the verified zero is zero');
    assert.equal(view.balanceVerified, true);

    const ui = bootWallet({ wallet: () => jsonResponse(response.body) });
    await settle();
    assert.equal(ui.element('solBalance').textContent, '0 SOL', 'a verified zero is shown, not a dash');
    assert.match(ui.element('balanceNote').textContent, /VERIFIED PUBLIC BALANCE/);
    assert.equal(ui.element('walletNote').classList.contains('is-error'), false);
  }, {
    secrets: { walletPublicKey: OTHER_TOKEN_ADDRESS, solanaRpcUrl: 'https://free-rpc.example' },
    reader: createWalletReader({
      secrets: { walletPublicKey: OTHER_TOKEN_ADDRESS, solanaRpcUrl: 'https://free-rpc.example' },
      fetchImpl: rpcStub({ default: balanceReply(0) })
    })
  });
});

// ---------------------------------------------------------------------------
// 3 + 4: missing configuration
// ---------------------------------------------------------------------------

test('a missing public address is reported and nothing is derived or fabricated', async () => {
  await withBackend(async ({ app }) => {
    const response = await readWallet(app);
    assert.equal(response.status, 200);
    const view = apiClient.walletViewFrom(response.body);
    assert.equal(view.available, false);
    assert.equal(view.reason, 'public_key_not_configured');
    assert.equal(view.address, null);
    assert.equal(view.balanceValue, null, 'no balance may exist without a configured address');

    const ui = bootWallet({ wallet: () => jsonResponse(response.body) });
    await settle();
    assert.equal(ui.element('solBalance').textContent, '—', 'an absent balance is a dash, never $0 or 0 SOL');
    assert.match(ui.element('balanceNote').textContent, /NO PUBLIC WALLET ADDRESS IS CONFIGURED/);
    assert.equal(ui.element('walletAddress').textContent, '—');
    assert.equal(ui.element('copyBtn').disabled, true);
    assert.equal(ui.element('headerCount').textContent, 'BALANCE UNVERIFIED');
    assert.equal(ui.element('walletNote').classList.contains('is-error'), true);
  }, { secrets: {} });
});

test('an invalid configured address fails closed as well', async () => {
  await withBackend(async ({ app }) => {
    const view = apiClient.walletViewFrom((await readWallet(app)).body);
    assert.equal(view.available, false);
    assert.equal(view.reason, 'public_key_invalid');
    assert.equal(view.address, null);
  }, { secrets: { walletPublicKey: 'not-a-base58-solana-address!!' } });
});

test('a missing RPC configuration is reported explicitly', async () => {
  await withBackend(async ({ app }) => {
    const response = await readWallet(app);
    const view = apiClient.walletViewFrom(response.body);
    assert.equal(view.available, false);
    assert.equal(view.reason, 'rpc_not_configured');
    assert.equal(view.address, OTHER_TOKEN_ADDRESS, 'the configured address is still shown');
    assert.equal(view.balanceValue, null, 'the balance is absent, not zero');

    const ui = bootWallet({ wallet: () => jsonResponse(response.body) });
    await settle();
    assert.equal(ui.element('solBalance').textContent, '—');
    assert.match(ui.element('balanceNote').textContent, /NO SOLANA RPC ENDPOINT IS CONFIGURED/);
    assert.equal(ui.element('walletAddress').textContent, shortOf(OTHER_TOKEN_ADDRESS));
  }, {
    secrets: { walletPublicKey: OTHER_TOKEN_ADDRESS },
    reader: createWalletReader({
      secrets: { walletPublicKey: OTHER_TOKEN_ADDRESS },
      fetchImpl: rpcStub({ default: balanceReply(0) })
    })
  });
});

// ---------------------------------------------------------------------------
// 5: RPC failure and malformed replies
// ---------------------------------------------------------------------------

test('a failed RPC read is explicitly not a zero balance', async () => {
  for (const [label, fetchImpl, expectedReason] of [
    ['unreachable', rpcStub({ default: new Error('socket closed') }), 'rpc_unreachable'],
    ['rpc error', rpcStub({ default: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'boom' } } }), 'rpc_error'],
    ['malformed', rpcStub({ default: { jsonrpc: '2.0', id: 1, result: 'weird' } }), 'malformed_response']
  ]) {
    const reader = createWalletReader({
      secrets: { walletPublicKey: TOKEN_ADDRESS, solanaRpcUrl: 'https://maybe-down.example' },
      fetchImpl
    });
    const view = await reader.getWalletView();
    assert.equal(view.available, false, label);
    assert.equal(view.reason, expectedReason, label);
    assert.equal(view.balance, null, label);
  }

  await withBackend(async ({ app }) => {
    const response = await readWallet(app);
    const view = apiClient.walletViewFrom(response.body);
    assert.equal(view.available, false);
    assert.equal(view.reason, 'rpc_unreachable');
    assert.equal(view.balanceValue, null);

    const ui = bootWallet({ wallet: () => jsonResponse(response.body) });
    await settle();
    assert.equal(ui.element('solBalance').textContent, '—', 'the failure must not read as 0 SOL');
    assert.ok(!ui.element('solBalance').textContent.includes('0 SOL'), 'no zero figure on a failed read');
    assert.match(ui.element('balanceNote').textContent, /THIS IS NOT A ZERO BALANCE/);
  }, {
    secrets: { walletPublicKey: TOKEN_ADDRESS, solanaRpcUrl: 'https://down.example' },
    reader: createWalletReader({
      secrets: { walletPublicKey: TOKEN_ADDRESS, solanaRpcUrl: 'https://down.example' },
      fetchImpl: rpcStub({ default: new Error('socket closed') })
    })
  });
});

// ---------------------------------------------------------------------------
// 6: no secrets anywhere
// ---------------------------------------------------------------------------

test('no private key, seed phrase, RPC credential or provider secret reaches the UI', async () => {
  const rpcUrl = 'https://mainnet.helius-rpc.com/?api-key=super-secret-key-value';
  await withBackend(async ({ app }) => {
    const response = await readWallet(app);
    const html = await request(app).get('/wallet.html');
    const script = await request(app).get('/wallet.js');
    const client = await request(app).get('/api-client.js');
    const env = await request(app).get('/.env');

    assert.equal(env.status, 404);
    for (const body of [JSON.stringify(response.body), html.text, script.text, client.text]) {
      assert.ok(!body.includes('super-secret-key-value'), 'no api key value in the response or assets');
      assert.ok(!body.includes('mainnet.helius-rpc.com'), 'no endpoint host in the response or assets');
      assert.ok(!body.includes('seed'), 'no seed-phrase material anywhere');
    }
    // The view exposes the source label and never the URL.
    const view = apiClient.walletViewFrom(response.body);
    assert.equal(view.source, 'helius_rpc');
    assert.equal(JSON.stringify(view).includes('https://'), false);
    assert.equal(JSON.stringify(view).includes('https%3A'), false);
  }, {
    secrets: { walletPublicKey: TOKEN_ADDRESS, heliusRpcUrl: rpcUrl },
    reader: createWalletReader({
      secrets: { walletPublicKey: TOKEN_ADDRESS, heliusRpcUrl: rpcUrl },
      fetchImpl: rpcStub({ default: balanceReply(1_000_000_000) })
    })
  });
});

// ---------------------------------------------------------------------------
// 7 + 8 + 9: read-only guarantees
// ---------------------------------------------------------------------------

test('loading and refreshing issue only the one permitted read and start no work', async () => {
  await withBackend(async ({ app, db, scans, pipeline }) => {
    const before = tableCounts(db);

    const ui = bootWallet({ wallet: async () => jsonResponse((await readWallet(app)).body) });
    await settle();
    ui.refresh();
    await settle();
    ui.refresh();
    await settle();

    assert.deepEqual(
      ui.calls.map((call) => call.method + ' ' + call.url.split('?')[0]),
      ['GET /api/wallet', 'GET /api/wallet', 'GET /api/wallet'],
      'exactly one wallet read per load or refresh — nothing else'
    );
    assert.equal(scans.discovery, 0, 'no market discovery may be triggered');
    [
      'POST /api/scan',
      'POST /api/intelligence/evaluate',
      'POST /api/paper/monitor',
      'POST /api/paper/positions/',
      'POST /api/control/kill-switch',
      'DELETE /api/auth/session'
    ].forEach((route) => {
      assert.equal(ui.calls.some((call) => (call.method + ' ' + call.url).startsWith(route)), false, route + ' must never be called');
    });

    // The route performs one RPC read per request and nothing more.
    assert.deepEqual(tableCounts(db), before, 'a wallet read must not write to any table');

    // The journal and the positions are untouched by the wallet read.
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM trade_journal').get().total, before.trade_journal);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM paper_positions').get().total, before.paper_positions);
    void pipeline;
  }, {
    secrets: { walletPublicKey: TOKEN_ADDRESS, solanaRpcUrl: 'https://wallet-rpc.example' },
    reader: null
  });
});

// ---------------------------------------------------------------------------
// 11: protections still hold
// ---------------------------------------------------------------------------

test('the wallet read is public but every control surface stays gated', async () => {
  await withBackend(async ({ app, db }) => {
    // Reading the wallet must not require credentials and must not change the state.
    const before = tableCounts(db);
    const wallet = await readWallet(app);
    assert.equal(wallet.status, 200);
    assert.deepEqual(tableCounts(db), before);

    // OFF keeps history readable and still refuses all control changes.
    const off = await request(app)
      .post('/api/system/mode')
      .set(OPERATOR_HEADER, OPERATOR_TOKEN)
      .send({ mode: 'OFF', reason: 'component_5' });
    assert.equal(off.status, 200);

    const afterOff = tableCounts(db);
    const walletWhileOff = await readWallet(app);
    assert.equal(walletWhileOff.status, 200, 'OFF stops trading, it does not hide the wallet view');
    assert.deepEqual(tableCounts(db), afterOff, 'the OFF wallet read writes nothing either');

    const anonymousChange = await request(app).post('/api/system/mode').send({ mode: 'ON' });
    assert.equal(anonymousChange.status, 401);
    const anonymousClose = await request(app).post('/api/paper/positions/1/close').send({});
    assert.equal(anonymousClose.status, 401);
    const anonymousKillSwitch = await request(app).post('/api/control/kill-switch').send({ engaged: true });
    assert.equal(anonymousKillSwitch.status, 401);
  });
});

// ---------------------------------------------------------------------------
// 12: navigation and the earlier components stay intact
// ---------------------------------------------------------------------------

test('the wallet page is served same-origin and the earlier components are untouched', async () => {
  await withBackend(async ({ app }) => {
    const html = await request(app).get('/wallet.html');
    assert.equal(html.status, 200);
    assert.match(html.headers['content-type'], /text\/html/);
    assert.ok(html.text.includes('/api/wallet'));
    assert.ok(html.text.includes('api-client.js'));
    assert.ok(html.text.includes('wallet.js'));
    assert.ok(!html.text.includes('mock-data.js'), 'the wallet page must not load the mock bundle');
    assert.ok(html.text.includes('SIMULATED · NOT REAL MONEY'));
    assert.ok(html.text.includes('NO SIGNING, NO TRANSFERS'));

    const nav = html.text.slice(html.text.indexOf('<nav'), html.text.indexOf('</nav>'));
    assert.deepEqual(nav.match(/href="([^"]+)"/g), [
      'href="index.html"', 'href="live.html"', 'href="trades.html"', 'href="positions.html"', 'href="wallet.html"', 'href="settings.html"'
    ]);

    const trades = await request(app).get('/trades.html');
    assert.equal(trades.status, 200);
    const positions = await request(app).get('/positions.html');
    assert.equal(positions.status, 200);
    const home = await request(app).get('/');
    assert.equal(home.status, 200);

    // No mock wallet section exists to fall back to.
    assert.equal(loadMockData().wallet, undefined, 'there must be no mock wallet to render');
  });
});

test('a malformed wallet response is handled safely and never invented into a balance', async () => {
  // Missing wallet object, non-object wallet and a missing `available` flag are all invalid.
  assert.equal(apiClient.walletViewFrom(null), null);
  assert.equal(apiClient.walletViewFrom({ simulated: true }), null);
  assert.equal(apiClient.walletViewFrom({ simulated: true, wallet: 'text' }), null);
  assert.equal(apiClient.walletViewFrom({ simulated: true, wallet: { address: TOKEN_ADDRESS } }), null);

  const ui = bootWallet({
    wallet: () => jsonResponse({
      simulated: true,
      wallet: { available: true, address: '<img src=x onerror="boom()">' }
    })
  });
  await settle();
  assert.ok(ui.element('solBalance').textContent === '—', 'a response without a verified balance renders a dash');
  assert.equal(ui.element('walletAddress').textContent, shortOf('<img src=x onerror="boom()">'));
  assert.ok(String(ui.element('walletAddress').getAttribute('title')).includes('onerror'), 'the hostile value stays text in an attribute');

  const view = apiClient.walletViewFrom({
    simulated: true,
    liveTradingEnabled: false,
    wallet: {
      available: true,
      address: '<img src=x onerror="boom()">',
      network: 'solana-mainnet',
      balance: { verified: true, symbol: 'SOL', value: 1.5 },
      tokens: null
    }
  });
  assert.equal(view.address, '<img src=x onerror="boom()">', 'untrusted text is kept as text');
  assert.equal(view.balanceValue, 1.5);
  assert.equal(view.tokens.supported, false, 'an absent token object is unsupported, not fabricated');

  const unavailable = apiClient.walletViewFrom({
    simulated: true,
    liveTradingEnabled: false,
    wallet: { available: false, reason: 'rpc_unreachable', address: TOKEN_ADDRESS, balance: { verified: true, symbol: 'SOL', value: 0 } }
  });
  assert.equal(unavailable.balanceValue, null, 'a failed wallet must not carry a renderable balance');
  assert.equal(unavailable.available, false);
});

test('a failed refresh keeps the verified balance and reports the failure', async () => {
  await withBackend(async ({ app }) => {
    const good = await readWallet(app);
    assert.equal(good.status, 200);

    let served = false;
    const ui = bootWallet({
      wallet: () => {
        // The first read succeeds; the refresh is refused by the backend.
        if (served) return jsonResponse({ error: 'wallet_reader_unavailable', message: 'The wallet reader is not configured on this instance.' }, 503);
        served = true;
        return jsonResponse(good.body);
      }
    });
    await settle();
    assert.equal(ui.element('solBalance').textContent, '1.5 SOL', 'the verified balance is shown');

    ui.refresh();
    await settle();
    assert.equal(ui.element('solBalance').textContent, '1.5 SOL', 'a failed refresh must not blank a verified figure');
    assert.ok(!(/0/).test(ui.element('solBalance').textContent), 'the kept figure must not become zero');
    assert.equal(ui.element('walletNote').classList.contains('is-error'), true);
    assert.match(ui.element('walletNote').textContent, /wallet reader/i);
  }, {
    secrets: { walletPublicKey: TOKEN_ADDRESS, solanaRpcUrl: 'https://x.example' },
    reader: null
  });
});

function shortOf(value) {
  return value.length <= 12 ? value : value.slice(0, 4) + '…' + value.slice(-4);
}
