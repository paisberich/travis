const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const IDS = [
  'backendDot', 'backendStatus', 'readinessStatus', 'scannerStatus', 'scanTimestamp', 'scannerNote',
  'marketProvider', 'autonomyStatus', 'telegramStatus', 'historyNote', 'volumeNote',
  'analysisNote', 'analysisPanel', 'activityNote', 'logPanel'
];

function element() {
  const classes = new Set();
  return {
    textContent: '', className: '', children: [],
    classList: { toggle(name, force) { if (force) classes.add(name); else classes.delete(name); }, contains(name) { return classes.has(name); } },
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...children) { this.children = children; }
  };
}

function response(body, status = 200) {
  return { status, text: async () => JSON.stringify(body) };
}

async function settle() {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function boot(payloads = {}) {
  const elements = new Map(IDS.map((id) => [id, element()]));
  const calls = [];
  const sandbox = {
    console, setTimeout, clearTimeout, AbortController,
    document: { getElementById: (id) => elements.get(id) || null, createElement: () => element() },
    fetch: async (url, init) => {
      calls.push({ url, method: init?.method || 'GET' });
      const [route] = String(url).split('?');
      const result = payloads[route];
      if (result instanceof Error) throw result;
      if (!result) return response({ error: 'unavailable' }, 503);
      return result;
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const file of ['api-client.js', 'live.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }
  return { elements, calls };
}

test('live page renders only returned reachability, readiness, scanner, provider, and persisted records', async () => {
  const scannedAt = '2026-01-02T03:04:05.000Z';
  const ui = boot({
    '/api/health': response({ status: 'ok', liveness: 'alive' }),
    '/api/ready': response({ ready: true }),
    '/api/status': response({
      operational: 'ON', autonomy: { enabled: true, running: true },
      telegram: { status: 'configured', polling: true, connectivity: 'unverified' },
      marketProvider: { status: 'configured', connectivity: 'unverified' }
    }),
    '/api/market/status': response({ status: 'configured', providers: { dexscreener: true, helius: false }, verification: { dexscreener: 'unverified' } }),
    '/api/intelligence/status': response({ riskState: { stateVerified: true, persistenceAvailable: true } }),
    '/api/market/candidates': response({ scannedAt, candidates: [] }),
    '/api/intelligence/decisions': response({ decisions: [], riskDecisions: [] }),
    '/api/paper/journal': response({ simulated: true, entries: [{ id: 7, stage: 'position_opened', summary: 'Persisted event', createdAt: scannedAt }] })
  });
  await settle();

  const text = (id) => ui.elements.get(id).textContent;
  assert.equal(text('backendStatus'), 'BACKEND REACHABLE');
  assert.equal(text('readinessStatus'), 'READY');
  assert.equal(text('scannerStatus'), 'SCHEDULER RUNNING');
  assert.match(text('scanTimestamp'), /2026/);
  assert.equal(text('marketProvider'), 'CONFIGURED · NOT PROBED');
  assert.equal(text('telegramStatus'), 'CONFIGURED · NOT VERIFIED');
  assert.match(text('analysisNote'), /NO PERSISTED DECISIONS/);
  assert.match(text('activityNote'), /1 PERSISTED PAPER JOURNAL ENTRIES/);
  assert.ok(ui.elements.get('logPanel').children.length > 0);
  assert.equal(ui.calls.length, 8);
  assert.ok(ui.calls.every((call) => call.method === 'GET'));
});

test('failed and empty reads show unavailable states and never claim online or connected', async () => {
  const ui = boot({
    '/api/health': new Error('offline'),
    '/api/ready': response({ ready: false }, 503),
    '/api/status': new Error('offline'),
    '/api/market/status': new Error('offline'),
    '/api/intelligence/status': new Error('offline'),
    '/api/market/candidates': response({ error: 'scan_not_run' }, 404),
    '/api/intelligence/decisions': response({ decisions: [], riskDecisions: [] }),
    '/api/paper/journal': response({ simulated: true, entries: [] })
  });
  await settle();
  const text = (id) => ui.elements.get(id).textContent;
  assert.equal(text('backendStatus'), 'BACKEND UNAVAILABLE');
  assert.equal(text('readinessStatus'), 'NOT READY');
  assert.equal(text('scannerStatus'), 'UNVERIFIED');
  assert.equal(text('marketProvider'), 'STATUS UNAVAILABLE');
  assert.equal(text('telegramStatus'), 'UNVERIFIED');
  assert.match(text('scanTimestamp'), /NO SCAN RECORDED/);
  assert.match(text('analysisNote'), /NO PERSISTED DECISIONS/);
  assert.match(text('activityNote'), /NO PERSISTED PAPER ACTIVITY/);
  for (const value of ['ONLINE', 'CONNECTED', 'LIVE SCANNER']) {
    assert.ok(!ui.calls.some((call) => call.url.includes(value.toLowerCase())));
    assert.ok(!Object.values(IDS).some((id) => text(id).includes(value)));
  }
});

test('live page contains no random chart ticks or invented activity and keeps its navigation', () => {
  const script = fs.readFileSync(path.join(ROOT, 'live.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'live.html'), 'utf8');
  assert.doesNotMatch(script, /Math\.random|setInterval|buildLineChart|buildBars/);
  assert.doesNotMatch(script, /LIVE SCANNER|\bONLINE\b|\bCONNECTED\b/);
  assert.match(html, /href="index\.html"/);
  assert.match(html, /href="trades\.html"/);
  assert.match(html, /href="positions\.html"/);
  assert.match(html, /TRAVIS SCOTT/);
});
