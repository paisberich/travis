const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const ids = ['headerCount', 'settingsNote', 'settingsRefresh', 'settingsPowerBtn', 'settingsPowerNote', 'settingsPowerAuthForm', 'settingsPowerAuthToken', 'riskPanel', 'paramsPanel', 'providersPanel', 'controlPanel'];
function element(id) {
  const events = new Map(); const attrs = new Map();
  return { id, textContent: '', disabled: false, hidden: false, value: '', children: [], classList: { toggle() {} }, setAttribute(k,v) { attrs.set(k,v); }, getAttribute(k) { return attrs.get(k); }, replaceChildren(...nodes) { this.children = nodes; }, appendChild(n) { this.children.push(n); }, addEventListener(type, fn) { events.set(type, fn); }, fire(type) { return events.get(type)?.({ preventDefault() {} }); } };
}
function response(status, data) { return { status, text: async () => JSON.stringify(data) }; }
async function boot({ writeResponse, writeError = null }) {
  const els = new Map(ids.map((id) => [id, element(id)])); const calls = [];
  let postCount = 0;
  const sandbox = { console, document: { getElementById: (id) => els.get(id) || null, createElement: (tag) => element(tag) }, window: {}, setTimeout, clearTimeout, AbortController,
    fetch: async (url, init = {}) => {
      calls.push({ url, method: init.method || 'GET' });
      if (url === '/api/system/mode' && init.method === 'POST') {
        postCount += 1;
        if (writeError) throw writeError;
        return writeResponse?.deferred ? writeResponse.deferred : writeResponse;
      }
      if (url === '/api/system/mode') return response(200, { mode: 'OFF', operational: false, verified: true, available: true, persisted: true, paperTradingOnly: true, liveTradingEnabled: false });
      if (url === '/api/intelligence/status') return response(200, { paperTradingOnly: true, liveTradingEnabled: false, systemMode: 'PAPER', killSwitch: false, killSwitchReason: null, limits: {}, monitoring: {}, priceSource: {}, outcomeCheckpointsMinutes: [] });
      if (url === '/api/version') return response(200, { name: 'TRYN', version: '0.1.0', phase: 3, liveTradingEnabled: false });
      if (url === '/api/market/status') return response(200, { providers: { dexscreener: false, helius: false } });
      throw new Error(`unexpected ${init.method} ${url}`);
    }
  };
  sandbox.window = sandbox; vm.createContext(sandbox);
  for (const file of ['api-client.js', 'settings.js']) vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
  const button = els.get('settingsPowerBtn');
  button.fire('click');
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
  return { els, calls, postCount: () => postCount };
}

test('Settings accepts only a persisted and verified exact requested ON/OFF backend transition', async () => {
  const ui = await boot({ writeResponse: response(200, { mode: 'ON', operational: true, changed: true, verified: true, available: true, persisted: true, paperTradingOnly: true, liveTradingEnabled: false }) });
  assert.equal(ui.els.get('settingsPowerBtn').textContent, 'ON');
  assert.equal(ui.els.get('settingsPowerBtn').disabled, false);
});

test('Settings refuses HTTP success without authoritative persistence confirmation and blocks duplicate requests', async () => {
  let release;
  const deferredResponse = { deferred: new Promise((resolve) => { release = resolve; }) };
  const ui = await boot({ writeResponse: deferredResponse });
  ui.els.get('settingsPowerBtn').fire('click');
  assert.equal(ui.postCount(), 1, 'while a transition is pending, a duplicate click does not issue another POST');
  assert.equal(ui.els.get('settingsPowerBtn').disabled, true);
  release(response(200, { mode: 'ON', operational: true, changed: true, verified: true, available: true, persisted: true, paperTradingOnly: true, liveTradingEnabled: false }));
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
  assert.equal(ui.els.get('settingsPowerBtn').textContent, 'ON');
  assert.equal(ui.els.get('settingsPowerBtn').disabled, false);
  for (const data of [
    { mode: 'ON', changed: true },
    { mode: 'ON', operational: true, changed: true, available: true, persisted: true, paperTradingOnly: true, liveTradingEnabled: false },
    { mode: 'ON', operational: true, changed: true, verified: true, persisted: true, paperTradingOnly: true, liveTradingEnabled: false },
    { mode: 'ON', operational: true, changed: true, verified: true, available: true, paperTradingOnly: true, liveTradingEnabled: false }
  ]) {
    const invalid = await boot({ writeResponse: response(200, data) });
    assert.equal(invalid.els.get('settingsPowerBtn').textContent, 'OFF');
    assert.match(invalid.els.get('settingsPowerNote').textContent, /UNVERIFIED|INCONSISTENT/i);
  }
});

test('Settings rejects missing payload, missing mode, invalid mode, and mismatched mode without fabricating success', async (t) => {
  const cases = [
    ['empty payload', {}],
    ['missing mode', { changed: true }],
    ['invalid mode', { mode: 'LIVE', changed: true }],
    ['mismatched transition', { mode: 'OFF', changed: true }]
  ];
  for (const [name, data] of cases) await t.test(name, async () => {
    const ui = await boot({ writeResponse: response(200, data) });
    assert.equal(ui.els.get('settingsPowerBtn').textContent, 'OFF');
    assert.match(ui.els.get('settingsPowerNote').textContent, /UNVERIFIED|INCONSISTENT/i);
    assert.equal(ui.els.get('settingsPowerBtn').disabled, false);
  });
});

test('Settings handles HTTP and transport failures while preserving the last confirmed mode', async (t) => {
  for (const [name, options] of [
    ['HTTP failure', { writeResponse: response(503, { error: 'unavailable' }) }],
    ['transport failure', { writeError: new Error('network down'), writeResponse: null }]
  ]) await t.test(name, async () => {
    const ui = await boot(options);
    assert.equal(ui.els.get('settingsPowerBtn').textContent, 'OFF');
    assert.equal(ui.els.get('settingsPowerBtn').disabled, false);
    assert.equal(ui.calls.filter((call) => call.method === 'POST').length, 1);
  });
});
