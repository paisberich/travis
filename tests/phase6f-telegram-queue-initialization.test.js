const test = require('node:test');
const assert = require('node:assert/strict');

const { createTelegramBot, createTelegramTransport } = require('../backend/telegram/bot');
const { createTelegramGateway } = require('../backend/telegram/gateway');
const { initializeDatabase } = require('../backend/db');
const { createTelegramUpdateOffsetStore } = require('../backend/telegram/update-offset-store');

const TOKEN = 'FAKE_TELEGRAM_TOKEN_FOR_QUEUE_TESTS';
const OPERATOR = '123456789';
const CONFIG = { driver: 'polling', token: TOKEN, operatorChatIds: [OPERATOR] };

function offsetStore(initial = 0) {
  let offset = initial;
  return {
    get() { return offset; },
    set(next) { offset = next; return { ok: true, offset }; }
  };
}

function response(result, ok = true) {
  return { ok, status: ok ? 200 : 503, json: async () => ({ ok, result }) };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('startup discards queued unauthorized updates and authorized control commands without replies or handlers', async () => {
  const store = offsetStore();
  const calls = [];
  const logs = [];
  let controls = 0;
  const queue = [
    { update_id: 5, message: { text: '/stop', chat: { id: 555, type: 'private' } } },
    { update_id: 6, message: { text: '/on', chat: { id: Number(OPERATOR), type: 'private' } } }
  ];
  const bot = createTelegramBot({
    config: CONFIG,
    offsetStore: store,
    controls: { setOperationalMode() { controls += 1; } },
    logger: { info: (...args) => logs.push(args), warn: (...args) => logs.push(args), error: (...args) => logs.push(args) },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (calls.length === 1) return response(queue);
      if (calls.length === 2) return response([]); // proves the acknowledged queue is empty
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    }
  });

  const started = await bot.startPolling();
  assert.equal(started.ok, true);
  assert.equal(bot.boundaryInitialized, true);
  assert.equal(bot.currentOffset, 7);
  assert.equal(store.get(), 7);
  assert.equal(controls, 0);
  assert.equal(bot.sentLog.length, 0);
  const logText = JSON.stringify(logs);
  assert.equal(logText.includes(TOKEN), false);
  assert.equal(logText.includes('555'), false);
  assert.equal(logText.includes('/stop'), false);
  assert.equal(logText.includes('/on'), false);
  assert.deepEqual(calls.map((call) => call.offset), [undefined, 7, 7]);
  assert.equal(calls[0].timeout, 0);
  assert.equal(calls[0].limit, 100);
  await bot.stop();
});

test('boundary scans all batches up to the cap and leaves messages ineligible for command dispatch', async () => {
  const store = offsetStore();
  let requests = 0;
  let sent = 0;
  const bot = createTelegramBot({
    config: CONFIG,
    offsetStore: store,
    fetchImpl: async (_url, init) => {
      requests += 1;
      if (requests === 1) return response(Array.from({ length: 100 }, (_, i) => ({ update_id: i + 10, message: { text: '/stop', chat: { id: Number(OPERATOR), type: 'private' } } })));
      if (requests === 2) return response([{ update_id: 200, message: { text: '/on', chat: { id: 999, type: 'private' } } }]);
      if (requests === 3) return response([]);
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    }
  });
  const result = await bot.startPolling();
  assert.equal(result.ok, true);
  assert.equal(requests, 4);
  assert.equal(store.get(), 201);
  assert.equal(bot.sentLog.length, 0);
  await bot.stop();
});

test('API error or timeout does not start polling and does not advance offset', async () => {
  for (const failingFetch of [
    async () => response(null, false),
    async () => { throw new Error(`url included token ${TOKEN}`); }
  ]) {
    const store = offsetStore(25);
    const bot = createTelegramBot({ config: CONFIG, offsetStore: store, fetchImpl: failingFetch });
    const result = await bot.startPolling();
    assert.equal(result.ok, false);
    assert.equal(bot.isPolling(), false);
    assert.equal(bot.boundaryInitialized, false);
    assert.equal(bot.currentOffset, 25);
    assert.equal(store.get(), 25);
  }
});

test('boundary timeout fails closed and preserves the old persisted offset', async () => {
  const store = offsetStore(12);
  const bot = createTelegramBot({
    config: CONFIG,
    offsetStore: store,
    transportTimeoutMs: 5,
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const error = new Error('timeout; request URL must not escape');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    })
  });
  const result = await bot.startPolling();
  assert.deepEqual(result, { ok: false, reason: 'request_timeout' });
  assert.equal(bot.isPolling(), false);
  assert.equal(store.get(), 12);
});

test('offset persistence failure after boundary response fails closed before normal polls', async () => {
  const calls = [];
  const bot = createTelegramBot({
    config: CONFIG,
    offsetStore: { get: () => 0, set() { throw new Error('db failed'); } },
    fetchImpl: async (_url, init) => {
      calls.push(JSON.parse(init.body));
      return response([{ update_id: 34, message: { text: '/stop', chat: { id: Number(OPERATOR), type: 'private' } } }]);
    }
  });
  const result = await bot.startPolling();
  assert.deepEqual(result, { ok: false, reason: 'offset_state_unavailable' });
  assert.equal(calls.length, 1);
  assert.equal(bot.isPolling(), false);
});

test('a process restart resumes from the persisted boundary and never replays the discarded batch', async () => {
  const store = offsetStore();
  let firstCalls = 0;
  const first = createTelegramBot({
    config: CONFIG,
    offsetStore: store,
    fetchImpl: async (_url, init) => {
      firstCalls += 1;
      if (firstCalls === 1) return response([{ update_id: 50, message: { text: '/stop', chat: { id: Number(OPERATOR), type: 'private' } } }]);
      if (firstCalls === 2) return response([]);
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    }
  });
  assert.equal((await first.startPolling()).ok, true);
  await first.stop();
  assert.equal(store.get(), 51);

  const secondCalls = [];
  const restarted = createTelegramBot({
    config: CONFIG,
    offsetStore: store,
    fetchImpl: async (_url, init) => {
      secondCalls.push(JSON.parse(init.body));
      if (secondCalls.length === 1) return response([]);
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    }
  });
  assert.equal((await restarted.startPolling()).ok, true);
  assert.equal(secondCalls[0].offset, 51);
  await restarted.stop();
});

test('overlapping start requests share one initialization and no duplicate poll loop starts', async () => {
  const gate = deferred();
  const calls = [];
  const bot = createTelegramBot({
    config: CONFIG,
    offsetStore: offsetStore(),
    fetchImpl: async (_url, init) => {
      calls.push(JSON.parse(init.body));
      if (calls.length === 1) {
        await gate.promise;
        return response([]);
      }
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    }
  });
  const first = bot.startPolling();
  const duplicate = bot.startPolling();
  assert.equal((await duplicate).reason, 'already_polling');
  gate.resolve();
  assert.equal((await first).ok, true);
  assert.equal(calls.length, 2, 'one boundary and one long-poll request only');
  await bot.stop();
});

test('a boundary that remains full through the configured scan cap fails closed', async () => {
  const { MAX_UPDATE_BOUNDARY_BATCHES, UPDATE_BOUNDARY_BATCH_SIZE } = require('../backend/telegram/bot');
  let requests = 0;
  const bot = createTelegramBot({
    config: CONFIG,
    offsetStore: offsetStore(),
    fetchImpl: async (_url, init) => {
      requests += 1;
      const offset = JSON.parse(init.body).offset || 0;
      return response(Array.from({ length: UPDATE_BOUNDARY_BATCH_SIZE }, (_, i) => ({ update_id: offset + i + 1 })));
    }
  });
  const result = await bot.startPolling();
  assert.deepEqual(result, { ok: false, reason: 'update_boundary_limit_reached' });
  assert.equal(requests, MAX_UPDATE_BOUNDARY_BATCHES);
  assert.equal(bot.isPolling(), false);
});

test('SQLite offset store validates and persists only the numeric cursor across recreation', async () => {
  const db = await initializeDatabase(':memory:');
  try {
    const first = createTelegramUpdateOffsetStore({ db });
    first.set(1234);
    assert.equal(createTelegramUpdateOffsetStore({ db }).get(), 1234);
    db.prepare("UPDATE system_metadata SET value = 'not-a-cursor' WHERE key = 'telegram_update_offset'").run();
    assert.throws(() => createTelegramUpdateOffsetStore({ db }).get(), /telegram_update_offset_invalid/);
  } finally {
    db.close();
  }
});

test('no unauthorized chat gets a refusal if a fresh message races after initialization', async () => {
  const store = offsetStore();
  const calls = [];
  let handlerCalls = 0;
  const bot = createTelegramBot({
    config: CONFIG,
    offsetStore: store,
    data: { systemOverview() { handlerCalls += 1; return { operational: 'OFF' }; } },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (calls.length === 1) return response([]);
      if (calls.length === 2) return response([{ update_id: 10, message: { text: '/stop', chat: { id: 777, type: 'private' } } }]);
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    }
  });
  assert.equal((await bot.startPolling()).ok, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(handlerCalls, 0);
  assert.equal(bot.sentLog.length, 0);
  assert.equal(store.get(), 11);
  await bot.stop();
});

test('startup/shutdown overlap aborts initialization and does not launch polling afterward', async () => {
  const calls = [];
  const store = offsetStore();
  const bot = createTelegramBot({
    config: CONFIG,
    offsetStore: store,
    fetchImpl: async (_url, init) => {
      calls.push(JSON.parse(init.body));
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
  });
  const starting = bot.startPolling();
  await bot.stop();
  assert.equal((await starting).ok, false);
  assert.equal(calls.length, 1);
  assert.equal(bot.isPolling(), false);
});
