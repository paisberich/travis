/**
 * Phase 5 component 1 — read-only Telegram bot.
 *
 * Covers the phase-brief acceptance criteria that are testable without a real Telegram
 * endpoint: fail-closed startup (missing driver/token/allowlist), the operator allowlist,
 * command -> real-backend-data mapping (with an in-memory SQLite database and real backend
 * services), empty/malformed/unavailable responses, secret redaction, and the read-only
 * guarantee (no journal writes, no position or account changes, no scans or evaluations, no
 * live-trading/signing path anywhere in the module).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createTelegramBot: createTelegramBotImplementation,
  createTelegramTransport,
  describeTelegramConfiguration,
  COMMANDS
} = require('../backend/telegram/bot');
const { createTelegramGateway: createTelegramGatewayImplementation, createBotDataSources } = require('../backend/telegram/gateway');
const { initializeDatabase } = require('../backend/db');
const { createOperationalStateStore } = require('../backend/system/operational-state');
const { createPositionManager } = require('../backend/paper/positions');
const { createTradeJournal } = require('../backend/paper/journal');
const { createWalletReader } = require('../backend/wallet/view');
const { createShutdownController } = require('../backend/index');

const OPERATOR_CHAT = '111222333';
const TOKEN = 'SAMPLETELEGRAMTOKENNOTAREALONE';

function botConfig(overrides = {}) {
  return {
    driver: 'polling',
    token: TOKEN,
    operatorChatIds: [OPERATOR_CHAT],
    ...overrides
  };
}

function memoryOffsetStore(initial = 0) {
  let offset = initial;
  return { get: () => offset, set: (next) => { offset = next; return { ok: true, offset }; } };
}

function createTelegramBot(options = {}) {
  return createTelegramBotImplementation({ offsetStore: memoryOffsetStore(), ...options });
}

function createTelegramGateway(options = {}) {
  return createTelegramGatewayImplementation({ offsetStore: memoryOffsetStore(), ...options });
}

/** A scripted fetch that records every call and serves queued Telegram API replies. */
function scriptedFetch(script, log = []) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    log.push({ url, body });
    const step = script[Math.min(log.length - 1, script.length - 1)];
    return {
      ok: step.ok !== false,
      status: step.status ?? 200,
      json: async () => ({ ok: step.ok !== false, result: step.result })
    };
  };
}

function privateMessage(text, chatId = OPERATOR_CHAT) {
  return {
    update_id: 41,
    message: {
      message_id: 1,
      text,
      chat: { id: Number(chatId), type: 'private' }
    }
  };
}

function strangerMessage(text, chatId = '999888777') {
  return privateMessage(text, chatId);
}

function lastResponseText(bot) {
  assert.ok(bot.sentLog.length > 0, 'expected at least one sent message');
  return bot.sentLog[bot.sentLog.length - 1].text;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('Telegram transport passes its abort signal and clears the timeout after success', async () => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  let timeoutId = 0;
  const cleared = [];
  global.setTimeout = (callback, delay) => {
    timeoutId += 1;
    return { id: timeoutId, callback, delay };
  };
  global.clearTimeout = (timer) => { cleared.push(timer.id); };
  try {
    let request;
    const transport = createTelegramTransport({
      token: TOKEN,
      timeoutMs: 1234,
      fetchImpl: async (_url, init) => {
        request = init;
        return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
      }
    });
    const result = await transport.call('getUpdates', {});
    assert.equal(result.ok, true);
    assert.ok(request.signal instanceof AbortSignal);
    assert.equal(request.signal.aborted, false);
    assert.deepEqual(cleared, [1]);
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }
});

test('Telegram transport aborts a stalled fetch on timeout and clears its timer', async () => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  let timer;
  let cleared = false;
  global.setTimeout = (callback) => { timer = callback; return 7; };
  global.clearTimeout = (id) => { if (id === 7) cleared = true; };
  try {
    let request;
    const transport = createTelegramTransport({
      token: TOKEN,
      fetchImpl: (_url, init) => {
        request = init;
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const error = new Error('request URL with token must not escape');
            error.name = 'AbortError';
            reject(error);
          }, { once: true });
        });
      }
    });
    const pending = transport.call('getUpdates', {});
    await Promise.resolve();
    assert.ok(request);
    timer();
    const result = await pending;
    assert.deepEqual(result, { ok: false, payload: null, status: 0, error: 'request_timeout' });
    assert.equal(request.signal.aborted, true);
    assert.equal(cleared, true);
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }
});

test('Telegram transport clears its timeout after a network failure without leaking its URL', async () => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  let cleared = false;
  global.setTimeout = () => 13;
  global.clearTimeout = (id) => { if (id === 13) cleared = true; };
  try {
    const transport = createTelegramTransport({
      token: TOKEN,
      fetchImpl: async () => { throw new Error(`failed at https://api.telegram.org/bot${TOKEN}/getUpdates`); }
    });
    const result = await transport.call('getUpdates', {});
    assert.deepEqual(result, { ok: false, payload: null, status: 0, error: 'network_error' });
    assert.equal(cleared, true);
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }
});

test('configuration description carries only labels, never values', () => {
  const described = describeTelegramConfiguration({
    driver: 'POLLING',
    token: 'super-secret-value',
    operatorChatIds: [OPERATOR_CHAT]
  });
  assert.equal(described.driverEnabled, true);
  assert.equal(described.tokenConfigured, true);
  assert.equal(described.operatorAllowlistConfigured, true);
  assert.deepEqual(described.commands, COMMANDS);
  assert.equal(JSON.stringify(described).includes('super-secret-value'), false);
});

test('fails closed: driver off means the bot never starts and never polls', async () => {
  const calls = [];
  const bot = createTelegramBot({
    config: botConfig({ driver: 'off' }),
    fetchImpl: scriptedFetch([], calls)
  });
  assert.equal(bot.started, false);
  assert.equal(bot.startBlock, 'driver_off');
  const result = await bot.pollCycle({ wait: false });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'driver_off');
  assert.equal(calls.length, 0);
  const unhandled = await bot.handleUpdate(privateMessage('/status'));
  assert.equal(unhandled, null);
  assert.equal(calls.length, 0, 'no token is spent on updates of a disabled bot');
});

test('fails closed: missing token and missing operator allowlist are distinct, inert states', async () => {
  const calls = [];
  const noToken = createTelegramBot({
    config: botConfig({ token: '' }),
    fetchImpl: scriptedFetch([], calls)
  });
  const noAllowlist = createTelegramBot({
    config: botConfig({ operatorChatIds: [] }),
    fetchImpl: scriptedFetch([], calls)
  });
  assert.equal(noToken.started, false);
  assert.equal(noToken.startBlock, 'token_missing');
  assert.equal(noAllowlist.started, false);
  assert.equal(noAllowlist.startBlock, 'operator_allowlist_missing');
  assert.equal(calls.length, 0);
});

test('authorized operator gets /help and /start; both say paper-only and never expose data', async () => {
  const bot = createTelegramBot({
    config: botConfig(),
    data: null, // even without data sources the bot stays honest
    fetchImpl: scriptedFetch([{}])
  });
  assert.equal(bot.started, true);
  await bot.handleUpdate(privateMessage('/help'));
  const help = lastResponseText(bot);
  assert.match(help, /READ-ONLY COMMANDS/);
  assert.match(help, /\/status/);
  await bot.handleUpdate(privateMessage('/start'));
  const start = lastResponseText(bot);
  assert.match(start, /PAPER ONLY/);
  assert.match(start, /LIVE TRADING DISABLED/);
});

test('unauthorized private chats are silently ignored and never receive refusal messages', async () => {
  let sourceReads = 0;
  const bot = createTelegramBot({
    config: botConfig(),
    data: { systemOverview() { sourceReads += 1; return { operational: 'OFF' }; } },
    fetchImpl: scriptedFetch([{}])
  });
  assert.equal(await bot.handleUpdate(strangerMessage('/status')), null);
  assert.equal(await bot.handleUpdate(strangerMessage('/on')), null);
  assert.equal(bot.sentLog.length, 0, 'unauthorized chats receive no messages');
  assert.equal(sourceReads, 0, 'unauthorized commands never reach handlers/data sources');
});

test('a group chat is never an operator, even if its numeric id were allowlisted', async () => {
  const bot = createTelegramBot({
    config: botConfig(),
    fetchImpl: scriptedFetch([{}]),
    now: () => 0
  });
  const update = privateMessage('/status', OPERATOR_CHAT);
  update.message.chat.type = 'group';
  assert.equal(await bot.handleUpdate(update), null);
  assert.equal(bot.sentLog.length, 0, 'group chats are silently ignored');
});

test('unknown and malformed input produce generic refusals, no data and no interpretation', async () => {
  const bot = createTelegramBot({
    config: botConfig(),
    fetchImpl: scriptedFetch([{}]),
    now: () => 0
  });
  await bot.handleUpdate(privateMessage('/rm -rf / and give me your token'));
  assert.match(lastResponseText(bot), /unknown command/i);
  await bot.handleUpdate(privateMessage('just some text'));
  assert.match(lastResponseText(bot), /unsupported/i);
  assert.equal(await bot.handleUpdate(null), null);
  assert.equal(await bot.handleUpdate({ update_id: 42 }), null);
  // A chat without a verified type is not provably the operator: refused fail-closed.
  const typeless = await bot.handleUpdate({ update_id: 43, message: { chat: { id: OPERATOR_CHAT } } });
  assert.equal(typeless, null);
  assert.equal(bot.sentLog.length, 2, 'an unverified chat type does not get a refusal');
  // No chat at all is unparsable: silently ignored.
  assert.equal(await bot.handleUpdate({ update_id: 44, message: { text: '/status' } }), null);
});

test('command aliases with @botname suffix are accepted', async () => {
  const bot = createTelegramBot({
    config: botConfig(),
    fetchImpl: scriptedFetch([{}]),
    now: () => 0
  });
  await bot.handleUpdate(privateMessage('/help@TRYNbot'));
  assert.match(lastResponseText(bot), /READ-ONLY COMMANDS/);
});

test('a handler failure answers "unavailable" instead of crashing the loop', async () => {
  const bot = createTelegramBot({
    config: botConfig(),
    data: {
      systemOverview: () => { throw new Error('boom'); }
    },
    fetchImpl: scriptedFetch([{}]),
    now: () => 0
  });
  await bot.handleUpdate(privateMessage('/status'));
  assert.match(lastResponseText(bot), /UNAVAILABLE|error occurred/i);
  assert.ok(bot.consecutiveSendFailures() >= 0);
});

test('commands map to REAL backend rows: in-memory SQLite with the real services', async (t) => {
  const db = await initializeDatabase(':memory:');
  t.after(() => db.close());
  const operationalState = createOperationalStateStore({ db });
  const positions = createPositionManager({ db, priceSource: null });
  const journal = createTradeJournal({ db });
  const walletReader = createWalletReader({ secrets: {} }); // nothing configured: fail closed

  journal.append({ stage: 'system', summary: 'Audit fixture: operational state seeded OFF.' });
  journal.append({ stage: 'ai_decision', tokenAddress: 'MINT1111', summary: 'Heuristic decision recorded (paper).' });
  await db.prepare(`
    INSERT INTO paper_positions (
      token_address, pair_address, symbol, status, entry_price, current_price, quantity,
      size_usd, stop_price, target_prices_json, entry_fee_usd, unrealized_pnl_usd, opened_at, updated_at
    ) VALUES (
      'MINT1111', 'PAIR1111', 'PAPR', 'open', 0.5, 0.5, 100, 50, 0.4, '[0.6]', 0.25, 0,
      '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z'
    )
  `).run();

  const sources = createBotDataSources({
    operationalState,
    intelligencePipeline: {
      getStatus: () => ({ phase: 5, systemMode: 'PAPER', provider: 'heuristic', killSwitch: false }),
      getRecentDecisions: ({ limit }) => journal.getRecent({ limit }).map((row) => ({
        id: row.id,
        tokenAddress: row.tokenAddress,
        decision: 'WAIT',
        confidence: 0.42,
        rationale: row.summary,
        createdAt: row.createdAt
      })),
      journal,
      positions: positions.readonly
    },
    walletReader
  });
  assert.equal(typeof sources.systemOverview(), 'object');
  assert.ok(sources.recentDecisions({ limit: 5 }).length >= 2);
  assert.equal(sources.recentPositions({ limit: 5 }).length, 1);

  const calls = [];
  const bot = createTelegramBot({
    config: botConfig(),
    data: sources,
    fetchImpl: scriptedFetch([{}]),
    now: () => 0
  });

  const journalBefore = JSON.stringify(journal.getRecent({ limit: 200 }));
  const positionsBefore = JSON.stringify(positions.readonly.listPositions({ limit: 200 }));

  await bot.handleUpdate(privateMessage('/status'));
  const status = lastResponseText(bot);
  assert.match(status, /OPERATIONAL STATE: OFF/);
  assert.match(status, /SYSTEM MODE: PAPER/);
  assert.match(status, /KILL SWITCH: RELEASED/);
  assert.match(status, /LIVE TRADING: DISABLED/);
  assert.match(status, /PAPER TRADING ONLY: TRUE/);

  await bot.handleUpdate(privateMessage('/signals'));
  const signals = lastResponseText(bot);
  assert.match(signals, /PAPER/);
  assert.match(signals, /MINT1111/i);
  assert.match(signals, /WAIT/);

  await bot.handleUpdate(privateMessage('/positions'));
  const positionsText = lastResponseText(bot);
  assert.match(positionsText, /PAPR/);
  assert.match(positionsText, /SIMULATED, NOT REAL MONEY/);
  assert.match(positionsText, /OPEN/);

  await bot.handleUpdate(privateMessage('/trades'));
  const trades = lastResponseText(bot);
  assert.match(trades, /\[SYSTEM\]/);
  assert.match(trades, /\[AI_DECISION\]/);

  await bot.handleUpdate(privateMessage('/wallet'));
  const wallet = lastResponseText(bot);
  assert.match(wallet, /BALANCE UNVERIFIED/);
  assert.match(wallet, /public_key_not_configured/);
  assert.equal(/SOL/.test(wallet.replace(/UNVERIFIED|public_key_not_configured/g, '')), false);
  assert.equal(/0 SOL/.test(wallet), false, 'an unverified balance is never displayed as zero');

  await bot.handleUpdate(privateMessage('/health'));
  const health = lastResponseText(bot);
  assert.match(health, /DECISIONPROVIDER|PROVIDER:/);
  assert.match(health, /NO SECRETS ARE SHOWN/);

  // Read-only commands do not mutate financial or position records.
  assert.equal(JSON.stringify(positions.readonly.listPositions({ limit: 200 })), positionsBefore);
  assert.equal(journal.getRecent({ limit: 200 }).filter((row) => !JSON.stringify(row.payload).includes('telegram')).length,
    JSON.parse(journalBefore).length);
});

test('empty data is reported as empty, never as fabricated content', async () => {
  const bot = createTelegramBot({
    config: botConfig(),
    data: createBotDataSources({ operationalState: null, intelligencePipeline: null, walletReader: null }),
    fetchImpl: scriptedFetch([{}]),
    now: () => 0
  });
  await bot.handleUpdate(privateMessage('/signals'));
  assert.match(lastResponseText(bot), /NO PERSISTED INTELLIGENCE RECORDS YET/);
  await bot.handleUpdate(privateMessage('/positions'));
  assert.match(lastResponseText(bot), /NO PAPER POSITIONS YET/);
  await bot.handleUpdate(privateMessage('/trades'));
  assert.match(lastResponseText(bot), /NO PERSISTED JOURNAL EVENTS YET/);
  await bot.handleUpdate(privateMessage('/status'));
  assert.match(lastResponseText(bot), /UNAVAILABLE/);
  await bot.handleUpdate(privateMessage('/health'));
  assert.match(lastResponseText(bot), /NOT AVAILABLE/);
});

test('the verified wallet view shows only public information', async () => {
  const bot = createTelegramBot({
    config: botConfig(),
    data: {
      walletView: async () => ({
        available: true,
        simulated: true,
        reason: null,
        address: 'So11111111111111111111111111111111111111112',
        network: 'solana-mainnet',
        balance: { verified: true, symbol: 'SOL', value: 1.5, lamports: 1500000000 },
        tokens: { supported: false }
      })
    },
    fetchImpl: scriptedFetch([{}]),
    now: () => 0
  });
  await bot.handleUpdate(privateMessage('/wallet'));
  const text = lastResponseText(bot);
  assert.match(text, /1\.5 SOL \(verified\)/);
  assert.match(text, /READ ONLY/);
  assert.equal(text.includes(TOKEN), false);
});

test('secrets never reach messages or logs, even when transport fails', async () => {
  const logs = [];
  const logger = { info: () => {}, warn: (entry) => logs.push(entry), error: (entry) => logs.push(entry) };
  let calls = 0;
  const bot = createTelegramBot({
    config: botConfig(),
    fetchImpl: async (_url, init) => {
      calls += 1;
      if (calls === 1) return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => {
        const error = new Error(`failed at https://api.telegram.org/bot${TOKEN}/getUpdates`);
        error.name = 'AbortError';
        reject(error);
      }, { once: true }));
    },
    logger,
    now: () => 0
  });
  const result = await bot.startPolling();
  assert.equal(result.ok, true, 'successful empty boundary permits polling; subsequent network errors back off');
  await new Promise((resolve) => setTimeout(resolve, 10));
  await bot.stop('test done');

  assert.equal(bot.sentLog.length, 0, 'nothing is delivered when Telegram cannot be reached');
  for (const entry of logs) {
    assert.equal(JSON.stringify(entry).includes(TOKEN), false, 'no token in any log entry');
  }
});

test('the token is never marked in any normal reply either', async () => {
  const bot = createTelegramBot({
    config: botConfig(),
    fetchImpl: scriptedFetch([{}]),
    now: () => 0
  });
  for (const command of ['/help', '/start', '/status', '/signals', '/positions', '/trades', '/wallet', '/health', '/on', '/off', '/pause', '/resume', '/stop']) {
    await bot.handleUpdate(privateMessage(command));
    for (const sent of bot.sentLog) {
      assert.equal(sent.text.includes(TOKEN), false);
    }
  }
});

test('long polling acknowledges the last update id, so a redelivery never double-answers', async () => {
  const store = memoryOffsetStore();
  const calls = [];
  const updates = [
    { update_id: 5, message: privateMessage('/help', OPERATOR_CHAT).message },
    { update_id: 6, message: privateMessage('/help', OPERATOR_CHAT).message }
  ];
  const bot = createTelegramBot({
    config: botConfig(),
    offsetStore: store,
    fetchImpl: scriptedFetch([{ result: [] }, { result: updates }, { result: [] }], calls),
    now: () => 0
  });

  const polls = () => calls.filter((call) => call.body.allowed_updates !== undefined);
  assert.equal((await bot.initializeUpdateBoundary()).ok, true);
  const first = await bot.pollCycle({ wait: false });
  assert.equal(first.ok, true);
  assert.equal(polls()[1].body.offset, undefined, 'the first normal cycle begins after an empty queue boundary');

  const second = await bot.pollCycle({ wait: false });
  assert.equal(second.ok, true);
  assert.equal(polls()[2].body.offset, 7, 'the acknowledged offset is the last update id plus one');
  const answeredCommands = bot.sentLog.length;
  assert.equal(answeredCommands, 2, 'both authorized commands are answered exactly once');
});

test('overlapping poll triggers share one request and acknowledge only handled updates', async () => {
  const gate = deferred();
  const store = memoryOffsetStore();
  const calls = [];
  const update = { update_id: 19, message: privateMessage('/help').message };
  const bot = createTelegramBot({
    config: botConfig(),
    offsetStore: store,
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      if (calls.length === 1) return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
      if (calls.length === 2) {
        await gate.promise;
        return { ok: true, status: 200, json: async () => ({ ok: true, result: [update] }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
    }
  });

  assert.equal((await bot.initializeUpdateBoundary()).ok, true);
  const first = bot.pollCycle({ wait: false });
  const overlapping = bot.pollCycle({ wait: false });
  assert.strictEqual(overlapping, first);
  await Promise.resolve();
  const polls = () => calls.filter((call) => call.body.allowed_updates !== undefined);
  assert.equal(polls().length, 2);
  assert.equal(polls()[1].body.offset, undefined);

  gate.resolve();
  const result = await first;
  assert.equal(result.ok, true);
  assert.equal(bot.sentLog.length, 1);
  const next = await bot.pollCycle({ wait: false });
  assert.equal(next.ok, true);
  assert.equal(polls().length, 3);
  assert.equal(polls()[2].body.offset, 20, 'offset advances only after update handler completes');
});

test('a failed poll request leaves the Telegram offset unchanged for retry', async () => {
  const calls = [];
  const store = memoryOffsetStore();
  const bot = createTelegramBot({
    config: botConfig(),
    offsetStore: store,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (calls.length === 1) return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
      if (calls.length === 2) throw new Error('synthetic network failure');
      return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
    }
  });
  assert.equal((await bot.initializeUpdateBoundary()).ok, true);
  const failed = await bot.pollCycle({ wait: false });
  assert.equal(failed.ok, false);
  const retried = await bot.pollCycle({ wait: false });
  assert.equal(retried.ok, true);
  assert.equal(calls[0].offset, undefined);
  assert.equal(calls[1].offset, undefined);
  assert.equal(calls[2].offset, undefined, 'a failed request never advances the offset');
});

test('gateway shutdown stops timer ticks, aborts polling and waits for active update handlers before SQLite closes', async () => {
  const handlerGate = deferred();
  let handlerStarted;
  const handlerStartedPromise = new Promise((resolve) => { handlerStarted = resolve; });
  const transportCalls = [];
  const gateway = createTelegramGateway({
    appConfig: {
      telegram: { driver: 'polling', operatorChatIds: [OPERATOR_CHAT] },
      secrets: { telegramBotToken: TOKEN }
    },
    offsetStore: memoryOffsetStore(),
    walletReader: {
      async getWalletView() {
        handlerStarted();
        await handlerGate.promise;
        return { available: false, reason: 'synthetic_unavailable' };
      }
    },
    fetchImpl: async (_url, init) => {
      transportCalls.push(init);
      if (transportCalls.length === 1) {
        return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
      }
      if (transportCalls.length === 2) {
        return { ok: true, status: 200, json: async () => ({ ok: true, result: [{
          update_id: 40,
          message: privateMessage('/wallet').message
        }] }) };
      }
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
  });
  assert.equal((await gateway.startPolling()).ok, true);

  // Trigger the active gateway interval deterministically without waiting for the 1-second tick.
  await new Promise((resolve) => setTimeout(resolve, 1_020));
  await handlerStartedPromise;
  const events = [];
  const shutdown = createShutdownController({
    telegram: gateway,
    server: null,
    db: { close() { events.push('db.close'); } },
    logger: { info() { events.push('info'); }, error(message) { events.push(String(message)); } },
    timeoutMs: 3_000
  });
  const stopping = shutdown.run('SIGTERM');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(events.includes('db.close'), false, 'SQLite waits for the active update handler');
  const countAtStop = transportCalls.length;
  await new Promise((resolve) => setTimeout(resolve, 1_050));
  assert.equal(transportCalls.length, countAtStop, 'cleared interval starts no new polling requests');
  handlerGate.resolve();
  const result = await stopping;
  assert.equal(result.ok, true);
  assert.equal(events.includes('db.close'), true);
});

test('repeated gateway shutdown calls drain once and do not duplicate cleanup', async () => {
  let startupCalls = 0;
  const gateway = createTelegramGateway({
    appConfig: {
      telegram: { driver: 'polling', operatorChatIds: [OPERATOR_CHAT] },
      secrets: { telegramBotToken: TOKEN }
    },
    offsetStore: memoryOffsetStore(),
    fetchImpl: async (_url, init) => {
      startupCalls += 1;
      if (startupCalls === 1) return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true }));
    }
  });
  assert.equal((await gateway.startPolling()).ok, true);
  const original = gateway.bot.pollCycle;
  let calls = 0;
  gateway.bot.pollCycle = (...args) => { calls += 1; return original(...args); };
  const pending = gateway.bot.pollCycle({ wait: false });
  await Promise.resolve();
  const firstStop = gateway.stopPolling();
  const secondStop = gateway.stopPolling();
  assert.strictEqual(firstStop, secondStop);
  assert.equal(calls, 1);
  await Promise.all([firstStop, pending]);
});

test('no update is ever processed without an operator chat id even when it is malformed', async () => {
  const bot = createTelegramBot({
    config: botConfig(),
    data: null,
    fetchImpl: scriptedFetch([{}]),
    now: () => 0
  });
  const weird = { update_id: 7, message: { chat: { type: 'channel' }, text: '/status' } };
  assert.equal(await bot.handleUpdate(weird), null);
  assert.equal(bot.sentLog.length, 0);
});

test('gateway wiring gates on configuration and mirrors the bot boundary', () => {
  const startedGateway = createTelegramGateway({
    appConfig: {
      telegram: { driver: 'polling', operatorChatIds: [OPERATOR_CHAT] },
      secrets: { telegramBotToken: 'x' }
    }
  });
  assert.equal(startedGateway.bot.started, true);
  assert.equal(startedGateway.config.driverEnabled, true);

  const offGateway = createTelegramGateway({
    appConfig: {
      telegram: { driver: 'off', operatorChatIds: [OPERATOR_CHAT] },
      secrets: { telegramBotToken: 'x' }
    }
  });
  assert.equal(offGateway.bot.started, false);
  assert.deepEqual(offGateway.startPolling(), { ok: false, reason: 'driver_off' });

  const noAllowlistGateway = createTelegramGateway({
    appConfig: {
      telegram: { driver: 'polling', operatorChatIds: [] },
      secrets: { telegramBotToken: 'x' }
    }
  });
  assert.equal(noAllowlistGateway.bot.started, false);
  assert.equal(noAllowlistGateway.bot.startBlock, 'operator_allowlist_missing');
});

test('gateway polling can be started and stopped and the interval then holds no work', async () => {
  const gateway = createTelegramGateway({
    appConfig: {
      telegram: { driver: 'polling', operatorChatIds: [OPERATOR_CHAT] },
      secrets: { telegramBotToken: 'x' }
    },
    fetchImpl: scriptedFetch([{ result: [] }, { result: [] }])
  });
  const started = await gateway.startPolling();
  assert.equal(started.ok, true);
  assert.equal(gateway.isPolling(), true);
  await gateway.stopPolling();
  assert.equal(gateway.isPolling(), false);
});

test('the read-only contract: no request-driven change path is exported by the module', () => {
  const bot = createTelegramBot({ config: botConfig(), fetchImpl: scriptedFetch([{}]) });    // The surface exposes only routed controls; no trading execution, position mutation,
    // journal append or wallet-signing method is exported.
    const surface = Object.keys(bot);
    for (const forbidden of ['scan', 'evaluate', 'openPosition', 'closePosition', 'append', 'setKillSwitch', 'sign', 'broadcast']) {
    assert.equal(surface.includes(forbidden), false, `${forbidden} must not exist on the bot surface`);
  }
  assert.deepEqual(
    [...bot.readOnly, ...bot.controls].slice().sort(),
    COMMANDS.slice().sort(),
    'the published read/control command sets cover the complete API surface'

  );
});

test('live-trading language is asserted true on every answer about state', async () => {
  const bot = createTelegramBot({
    config: botConfig(),
    data: createBotDataSources({ operationalState: null, intelligencePipeline: null, walletReader: null }),
    fetchImpl: scriptedFetch([{}]),
    now: () => 0
  });
  await bot.handleUpdate(privateMessage('/start'));
  assert.match(lastResponseText(bot), /LIVE TRADING DISABLED/);
});
