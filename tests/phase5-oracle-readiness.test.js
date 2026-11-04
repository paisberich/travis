/**
 * Oracle readiness (Phase 5 preparation) — graceful shutdown, explicit binding and
 * fail-closed startup behavior.
 *
 * Everything is deterministic and offline: synthetic credentials, temporary SQLite databases,
 * fake lifecycle collaborators for the ordering/timeout cases, and child processes of the real
 * `backend/index.js` for real signal delivery. No test reaches Telegram, any other external
 * service, a cloud account, or a real credential — the Telegram driver is forced `off` in every
 * child process, and the one test that starts a real polling heartbeat injects a fake fetch.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const request = require('supertest');

const {
  startServer,
  createShutdownController,
  installSignalHandlers,
  BIND_HOST,
  SHUTDOWN_TIMEOUT_MS
} = require('../backend/index');
const { createConfig } = require('../backend/config');
const { createTelegramGateway } = require('../backend/telegram/gateway');
const { initializeDatabase } = require('../backend/db');
const { createApp } = require('../backend/app');
const { createOperationalStateStore } = require('../backend/system/operational-state');
const { createIntelligencePipeline } = require('../backend/intelligence');

const ROOT = path.resolve(__dirname, '..');

/** Synthetic, obviously fake values. Never real credentials; never read from the environment. */
const FAKE_CONTROL_TOKEN = 'SYNTHETIC-READINESS-CONTROL-TOKEN-NOT-A-SECRET';
const FAKE_CHAT_ID = '987654321';
const FAKE_BOT_TOKEN = '1234567890:SYNTHETIC-READINESS-TOKEN-DO-NOT-USE';

const silentLogger = { info() {}, error() {} };

function captureLogger() {
  const lines = [];
  const errors = [];
  return { lines, errors, info: (m) => lines.push(String(m)), error: (m) => errors.push(String(m)) };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = async () => { await new Promise((resolve) => setImmediate(resolve)); };

// ---------------------------------------------------------------------------
// Liveness and readiness: required dependencies versus optional capabilities
// ---------------------------------------------------------------------------

test('an uninitialized app reports unhealthy and not ready without claiming trading readiness', async () => {
  const config = createConfig({ NODE_ENV: 'test', TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' });
  const app = createApp(config);
  const health = await request(app).get('/api/health');
  const readiness = await request(app).get('/api/ready');
  assert.equal(health.status, 503);
  assert.equal(health.body.status, 'unavailable');
  assert.deepEqual(health.body.checks, { database: 'unavailable', operationalState: 'unavailable' });
  assert.equal(readiness.status, 503);
  assert.equal(readiness.body.ready, false);
  assert.deepEqual(readiness.body.checks, {
    database: false, intelligence: false, operationalState: false, riskState: false
  });
  assert.equal(readiness.body.optional.telegram.status, 'unconfigured');
  assert.equal(readiness.body.optional.telegram.connectivity, 'unverified');
});

test('readiness requires verified initialized state but optional integrations stay explicitly unverified', async () => {
  const db = await initializeDatabase(':memory:');
  try {
    const config = createConfig({ NODE_ENV: 'test', TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' });
    const operationalState = createOperationalStateStore({ db });
    const marketIntelligence = { async scan() { return { status: 'unavailable', candidates: [] }; }, getLatestScan() { return null; } };
    const intelligencePipeline = createIntelligencePipeline({ config, db, marketIntelligence, operationalState });
    const app = createApp({
      ...config, db, operationalState, intelligencePipeline,
      marketProviderHealth: { status: 'configured', connectivity: 'unverified' },
      telegramHealth: { status: 'disabled', polling: false, connectivity: 'unverified' }
    });
    app.locals.marketProviderHealth = { status: 'configured', connectivity: 'unverified' };
    app.locals.telegramHealth = { status: 'disabled', polling: false, connectivity: 'unverified' };

    const response = await request(app).get('/api/ready');
    assert.equal(response.status, 200);
    assert.equal(response.body.ready, true);
    assert.deepEqual(response.body.checks, {
      database: true, intelligence: true, operationalState: true, riskState: true
    });
    assert.equal(response.body.optional.marketProvider.connectivity, 'unverified');
    assert.equal(response.body.optional.telegram.status, 'disabled');
    assert.equal(response.body.optional.telegram.polling, false);
    assert.equal(response.body.optional.telegram.connectivity, 'unverified');

    const degradedApp = createApp({
      ...config, db,
      operationalState: { status: () => ({ available: false, verified: false }) },
      intelligencePipeline: { getStatus: () => ({
        liveTradingEnabled: false, paperTradingOnly: true, account: { simulated: true },
        riskState: { stateVerified: false, persistenceAvailable: false }
      }) }
    });
    const degraded = await request(degradedApp).get('/api/ready');
    assert.equal(degraded.status, 503);
    assert.equal(degraded.body.checks.operationalState, false);
    assert.equal(degraded.body.checks.riskState, false);
  } finally {
    db.close();
  }
});

test('configured integrations are not surfaced as connected without verified connectivity', async () => {
  const config = createConfig({ NODE_ENV: 'test', TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' });
  const app = createApp({ ...config, marketProviderHealth: { status: 'configured', connectivity: 'unverified' }, telegramHealth: { status: 'configured', polling: true, connectivity: 'unverified' } });
  app.locals.marketProviderHealth = { status: 'configured', connectivity: 'unverified' };
  app.locals.telegramHealth = { status: 'configured', polling: true, connectivity: 'unverified' };
  const status = await request(app).get('/api/status');
  const ready = await request(app).get('/api/ready');
  assert.equal(status.body.telegram.status, 'configured');
  assert.equal(status.body.telegram.connectivity, 'unverified');
  assert.equal(status.body.marketProvider.status, 'configured');
  assert.equal(status.body.marketProvider.connectivity, 'unverified');
  assert.equal(ready.body.optional.telegram.status, 'configured');
  assert.equal(ready.body.optional.marketProvider.connectivity, 'unverified');
});

// ---------------------------------------------------------------------------
// Shutdown controller: ordering, idempotency, timeout, failure (in-process)
// ---------------------------------------------------------------------------

test('shutdown stops telegram polling, then the HTTP listener, then SQLite — in that order', async () => {
  const events = [];
  const server = {
    listening: true,
    close(callback) {
      events.push('server.close:start');
      // The listener closes only after in-flight work finishes (async, like the real server).
      setTimeout(() => {
        events.push('server.close:done');
        callback();
      }, 20);
    }
  };
  const telegram = { stopPolling() { events.push('telegram.stop'); } };
  const db = { close() { events.push('db.close'); } };

  const controller = createShutdownController({ server, telegram, db, logger: silentLogger });
  const result = await controller.run('SIGTERM');

  assert.deepEqual(result, { ok: true, failures: [] });
  // SQLite closes only after polling stopped and the listener fully closed.
  assert.deepEqual(events, [
    'telegram.stop',
    'server.close:start',
    'server.close:done',
    'db.close'
  ]);
});

test('a listen bind error uses the server error event, cleans initialized resources, and exits nonzero', async () => {
  const events = [];
  const server = new EventEmitter();
  server.listening = false;
  server.close = (callback) => { events.push('server.close'); callback(); };
  const scheduler = { enabled: false, stop: () => { events.push('scheduler.stop'); return Promise.resolve(); }, start: () => ({ started: false, reason: 'disabled' }) };
  const telegram = { status: { status: 'disabled', polling: false, connectivity: 'unverified' }, startPolling: () => ({ ok: false, reason: 'driver_off' }), stopPolling: () => { events.push('telegram.stop'); return Promise.resolve(); } };
  const logger = captureLogger();
  const exits = [];
  const config = createConfig({ NODE_ENV: 'test', TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error', DATABASE_URL: ':memory:' });
  const app = await startServer({
    config,
    logger,
    processTarget: new EventEmitter(),
    exit: (code) => exits.push(code),
    schedulerFactory: () => scheduler,
    telegramFactory: () => telegram,
    serverFactory: () => server
  });
  assert.ok(app.locals.db.open, 'database remains open while the server is being initialized');
  server.emit('error', Object.assign(new Error('address already in use'), { code: 'EADDRINUSE' }));
  for (let i = 0; i < 8; i += 1) await flush();
  assert.deepEqual(exits, [1]);
  assert.deepEqual(events, ['scheduler.stop', 'telegram.stop']);
  assert.equal(app.locals.db.open, false, 'SQLite closes only after the initialized background resources stop');
  assert.ok(logger.errors.some((line) => line.includes('failed to listen')));
});

test('startup construction failure drains initialized scheduler resources and closes SQLite', async () => {
  const events = [];
  const config = createConfig({ NODE_ENV: 'test', TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error', DATABASE_URL: ':memory:' });
  const scheduler = { enabled: false, start: () => ({ started: false, reason: 'disabled' }), stop: () => { events.push('scheduler.stop'); return Promise.resolve(); } };
  await assert.rejects(startServer({
    config,
    logger: silentLogger,
    processTarget: new EventEmitter(),
    schedulerFactory: () => scheduler,
    telegramFactory: () => { throw new Error('synthetic telegram construction failure'); },
    serverFactory: () => { throw new Error('server must not be constructed'); }
  }), /synthetic telegram construction failure/);
  assert.deepEqual(events, ['scheduler.stop']);
});

test('repeated shutdown requests never run the cleanup twice concurrently', async () => {
  const log = captureLogger();
  let cleanups = 0;
  const server = {
    listening: true,
    close(callback) { cleanups += 1; setTimeout(callback, 15); }
  };
  const telegram = { stopPolling() { /* counted via server closes for simplicity */ } };
  const db = { close() {} };

  const controller = createShutdownController({ server, telegram, db, logger: log });
  const first = controller.run('SIGTERM');
  const second = controller.run('SIGINT');
  const third = controller.run('SIGTERM');

  // Every later call returns the original promise — the cleanup cannot start again.
  assert.strictEqual(second, first);
  assert.strictEqual(third, first);
  assert.equal(controller.inProgress, true);

  const results = await Promise.all([first, second, third]);
  assert.strictEqual(results[0], results[1]);
  assert.strictEqual(results[1], results[2]);
  assert.equal(cleanups, 1);
  assert.equal(log.lines.filter((line) => line.includes('shutdown initiated')).length, 1);
  assert.equal(log.lines.filter((line) => line.includes('ignoring repeated signal')).length, 2);
});

test('a stuck connection is bounded by the timeout: sockets destroyed, SQLite left open, failure reported', async () => {
  const log = captureLogger();
  let forced = false;
  let dbClosed = false;
  let pollingStopped = false;
  const server = {
    listening: true,
    close() { /* never calls back — simulates a stuck in-flight connection */ },
    closeAllConnections() { forced = true; }
  };
  const telegram = { stopPolling() { pollingStopped = true; } };
  const db = { close() { dbClosed = true; } };

  const controller = createShutdownController({ server, telegram, db, logger: log, timeoutMs: 50 });
  const startedAt = Date.now();
  const result = await controller.run('SIGTERM');
  const elapsed = Date.now() - startedAt;

  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, ['http_close_timeout']);
  assert.equal(forced, true, 'remaining connections are destroyed');
  assert.equal(pollingStopped, true, 'polling stops even when the listener is stuck');
  assert.equal(dbClosed, false, 'SQLite is never closed while a request may still need it');
  assert.ok(elapsed < 5_000, `shutdown stayed bounded (took ${elapsed}ms)`);
  assert.ok(log.errors.some((line) => line.includes('timed out after 50ms')));
  assert.ok(log.errors.some((line) => line.includes('SQLite left open')));
});

test('a failing SQLite close is reported as a failed shutdown, not swallowed', async () => {
  const log = captureLogger();
  const server = { listening: true, close(callback) { setTimeout(callback, 0); } };
  const db = { close() { throw new Error('synthetic close failure'); } };

  const controller = createShutdownController({ server, db, logger: log, timeoutMs: 500 });
  const result = await controller.run('SIGTERM');

  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, ['database_close_failed']);
  assert.ok(log.errors.some((line) => line.includes('synthetic close failure')));
});

test('a listener that was never accepting connections still shuts down cleanly', async () => {
  const controller = createShutdownController({
    server: { listening: false, close() { throw new Error('must not be called'); } },
    telegram: { stopPolling() {} },
    db: { close() {} },
    logger: silentLogger
  });
  const result = await controller.run('SIGINT');
  assert.deepEqual(result, { ok: true, failures: [] });
});

// ---------------------------------------------------------------------------
// Signal wiring: both signals, single scheduled exit, correct exit codes
// ---------------------------------------------------------------------------

test('SIGTERM and SIGINT both start the idempotent shutdown and schedule exactly one exit code', async () => {
  const handlers = {};
  const processTarget = { on: (name, fn) => { handlers[name] = fn; } };
  const exits = [];
  const runs = [];
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  const shutdown = { run: (reason) => { runs.push(reason); return promise; } };

  installSignalHandlers({
    shutdown,
    logger: silentLogger,
    processTarget,
    scheduleExit: (code) => exits.push(code)
  });

  assert.equal(typeof handlers.SIGTERM, 'function');
  assert.equal(typeof handlers.SIGINT, 'function');

  handlers.SIGTERM();
  handlers.SIGTERM();
  handlers.SIGINT();
  await flush();
  release({ ok: true, failures: [] });
  await flush();
  await flush();

  assert.deepEqual(runs, ['SIGTERM', 'SIGTERM', 'SIGINT']);
  // Three signals, one cleanup, one scheduled successful exit.
  assert.deepEqual(exits, [0]);
});

test('a failed shutdown schedules a nonzero exit code', async () => {
  const handlers = {};
  const processTarget = { on: (name, fn) => { handlers[name] = fn; } };
  const exits = [];
  const shutdown = { run: () => Promise.resolve({ ok: false, failures: ['http_close_timeout'] }) };

  installSignalHandlers({ shutdown, logger: silentLogger, processTarget, scheduleExit: (code) => exits.push(code) });
  handlers.SIGTERM();
  await flush();
  await flush();
  assert.deepEqual(exits, [1]);
});

test('a shutdown that throws still terminates nonzero instead of hanging', async () => {
  const handlers = {};
  const processTarget = { on: (name, fn) => { handlers[name] = fn; } };
  const exits = [];
  const errors = [];
  const shutdown = { run: () => Promise.reject(new Error('synthetic shutdown explosion')) };
  const logger = { error: (m) => errors.push(String(m)) };

  installSignalHandlers({ shutdown, logger, processTarget, scheduleExit: (code) => exits.push(code) });
  handlers.SIGINT();
  await flush();
  await flush();
  assert.deepEqual(exits, [1]);
  assert.ok(errors.some((line) => line.includes('synthetic shutdown explosion')));
});

// ---------------------------------------------------------------------------
// Telegram heartbeat: the controller really stops a running gateway (no network)
// ---------------------------------------------------------------------------

test('the shutdown controller stops a running Telegram polling heartbeat', async () => {
  let fetchCalls = 0;
  const gateway = createTelegramGateway({
    appConfig: {
      telegram: { driver: 'polling', operatorChatIds: [FAKE_CHAT_ID] },
      secrets: { telegramBotToken: FAKE_BOT_TOKEN }
    },
    offsetStore: { get: () => 0, set: (offset) => ({ ok: true, offset }) },
    // Fake API confirms an empty queue and then waits for clean shutdown.
    fetchImpl: async (_url, init) => {
      fetchCalls += 1;
      if (fetchCalls === 1) return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true }));
    }
  });

  assert.equal((await gateway.startPolling()).ok, true);
  assert.equal(gateway.isPolling(), true);

  const controller = createShutdownController({ telegram: gateway, logger: silentLogger });
  const result = await controller.run('SIGTERM');

  assert.deepEqual(result, { ok: true, failures: [] });
  assert.equal(gateway.isPolling(), false, 'gateway heartbeat interval cleared');
  assert.equal(gateway.bot.isPolling(), false, 'bot polling flag cleared');

  // The long-poll loop makes one immediate request, then shutdown aborts it and prevents retries.
  await sleep(1_100);
  assert.equal(fetchCalls, 2, 'boundary request and one long poll ran; shutdown prevented additional polls');
});

// ---------------------------------------------------------------------------
// Port resolution and explicit binding (config level)
// ---------------------------------------------------------------------------

test('port precedence uses explicit TRYN_API_PORT, then PORT, then local default 4100', () => {
  assert.equal(createConfig({ TRYN_API_PORT: '14677', PORT: '4200' }).apiPort, 14677);
  assert.equal(createConfig({ TRYN_API_PORT: '', PORT: '4200' }).apiPort, 4200);
  assert.equal(createConfig({ TRYN_API_PORT: '', PORT: '' }).apiPort, 4100);
  assert.equal(createConfig({ TRYN_API_PORT: ' 14677 ' }).apiPort, 14677);
  assert.equal(BIND_HOST, '0.0.0.0');
  assert.equal(typeof SHUTDOWN_TIMEOUT_MS, 'number');
  assert.ok(SHUTDOWN_TIMEOUT_MS > 0);
});

test('invalid listen-port values fail config creation with the responsible variable named', () => {
  for (const value of ['0', '65536', '-1', '1.5', 'NaN', '0x1234', '14677/tcp']) {
    assert.throws(
      () => createConfig({ TRYN_API_PORT: value, PORT: '4200' }),
      /TRYN_API_PORT must be a decimal integer between 1 and 65535/
    );
  }
  for (const value of ['0', '65536', '1.5', 'NaN']) {
    assert.throws(
      () => createConfig({ TRYN_API_PORT: '', PORT: value }),
      /PORT must be a decimal integer between 1 and 65535/
    );
  }
});

// ---------------------------------------------------------------------------
// Real signal delivery against the real entrypoint (child processes)
// ---------------------------------------------------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function spawnBackend(env) {
  const child = spawn(process.execPath, [path.join(ROOT, 'backend', 'index.js')], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  return {
    child,
    getStdout: () => stdout,
    getStderr: () => stderr,
    output: () => stdout + stderr
  };
}

function childEnv({ port, databasePath, portVar = 'TRYN_API_PORT', extra = {} }) {
  return {
    PATH: process.env.PATH,
    NODE_ENV: 'development',
    TRYN_LOG_LEVEL: 'info',
    TRYN_SYSTEM_MODE: 'PAPER',
    DATABASE_URL: databasePath,
    // Polling is forced off in every child so no test can reach Telegram; the heartbeat
    // lifecycle itself is covered in-process above with an injected transport.
    TRYN_TELEGRAM_DRIVER: 'off',
    TELEGRAM_BOT_TOKEN: '',
    TRYN_TELEGRAM_CHAT_IDS: FAKE_CHAT_ID,
    TRYN_CONTROL_TOKEN: FAKE_CONTROL_TOKEN,
    [portVar]: String(port),
    ...extra
  };
}

async function waitForHealth(port, proc) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (proc.child.exitCode !== null) {
      throw new Error(`backend exited before becoming ready (code ${proc.child.exitCode}):\n${proc.output()}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return response;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      throw new Error(`backend never became healthy on port ${port}:\n${proc.output()}`);
    }
    await sleep(100);
  }
}

function waitForExit(child, ms = 20_000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('child process did not exit within the allowed time'));
    }, ms);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function cleanup(proc, dir) {
  try {
    if (proc && proc.child.exitCode === null) proc.child.kill('SIGKILL');
  } catch { /* already gone */ }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* best effort */ }
}

test('SIGTERM shuts the real server down gracefully with exit code 0 and logs no credentials', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tryn-readiness-'));
  const databasePath = path.join(dir, 'tryn.db');
  const port = await freePort();
  const proc = spawnBackend(childEnv({ port, databasePath }));
  try {
    const response = await waitForHealth(port, proc);
    const body = await response.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.liveTradingEnabled, false);
    const readiness = await fetch(`http://127.0.0.1:${port}/api/ready`);
    const readinessBody = await readiness.json();
    assert.equal(readiness.status, 200);
    assert.equal(readinessBody.ready, true);
    assert.deepEqual(readinessBody.checks, {
      database: true, intelligence: true, operationalState: true, riskState: true
    });
    assert.equal(readinessBody.optional.telegram.status, 'disabled');
    assert.equal(readinessBody.optional.telegram.connectivity, 'unverified');
    assert.equal(readinessBody.optional.marketProvider.connectivity, 'unverified');

    // Explicit binding and config-resolved port appear in the startup log.
    assert.match(proc.getStdout(), new RegExp(`TRYN running on http://0\\.0\\.0\\.0:${port}\\b`));

    proc.child.kill('SIGTERM');
    const code = await waitForExit(proc.child);
    assert.equal(code, 0, `output:\n${proc.output()}`);

    const out = proc.output();
    assert.match(out, /shutdown initiated \(SIGTERM\)/);
    assert.match(out, /shutdown: telegram polling stopped; draining active updates/);
    assert.match(out, /shutdown: Telegram update handlers drained/);
    assert.match(out, /shutdown: HTTP listener closed; in-flight requests finished/);
    assert.match(out, /shutdown: SQLite connection closed/);
    assert.match(out, /shutdown complete/);

    // No credential, allowlist value or environment value is ever logged.
    assert.ok(!out.includes(FAKE_CONTROL_TOKEN), 'control token never logged');
    assert.ok(!out.includes(FAKE_CHAT_ID), 'chat-id allowlist never logged');
    assert.ok(!out.includes(FAKE_BOT_TOKEN), 'bot token never logged');
  } finally {
    cleanup(proc, dir);
  }
});

test('SIGINT shuts down cleanly with a panel-configured TRYN_API_PORT when PORT is absent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tryn-readiness-'));
  const databasePath = path.join(dir, 'tryn.db');
  const port = await freePort();
  // Wispbyte runtime observation showed neither port variable was injected, so configure only
  // TRYN_API_PORT and verify the process binds that panel-assigned port.
  const proc = spawnBackend(childEnv({
    port,
    databasePath,
    portVar: 'TRYN_API_PORT',
    extra: { PORT: '' }
  }));
  try {
    await waitForHealth(port, proc);
    assert.match(proc.getStdout(), new RegExp(`TRYN running on http://0\\.0\\.0\\.0:${port}\\b`));

    proc.child.kill('SIGINT');
    const code = await waitForExit(proc.child);
    assert.equal(code, 0, `output:\n${proc.output()}`);
    assert.match(proc.output(), /shutdown initiated \(SIGINT\)/);
    assert.match(proc.output(), /shutdown complete/);
  } finally {
    cleanup(proc, dir);
  }
});

test('repeated signals run one shutdown and still exit 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tryn-readiness-'));
  const databasePath = path.join(dir, 'tryn.db');
  const port = await freePort();
  const proc = spawnBackend(childEnv({ port, databasePath }));
  try {
    await waitForHealth(port, proc);

    // Three signals back-to-back; the idempotent controller must start the cleanup once.
    proc.child.kill('SIGTERM');
    proc.child.kill('SIGTERM');
    proc.child.kill('SIGINT');

    const code = await waitForExit(proc.child);
    assert.equal(code, 0, `output:\n${proc.output()}`);

    const initiated = proc.output().match(/shutdown initiated/g) || [];
    assert.equal(initiated.length, 1, `exactly one shutdown run:\n${proc.output()}`);
    const completed = proc.output().match(/shutdown complete/g) || [];
    assert.equal(completed.length, 1, `exactly one completion:\n${proc.output()}`);
  } finally {
    cleanup(proc, dir);
  }
});

test('startup stays fail-closed: an unsupported system mode exits nonzero and never listens', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tryn-readiness-'));
  const databasePath = path.join(dir, 'tryn.db');
  const port = await freePort();
  const proc = spawnBackend(childEnv({ port, databasePath, extra: { TRYN_SYSTEM_MODE: 'LIVE' } }));
  try {
    const code = await waitForExit(proc.child, 8_000);
    assert.equal(code, 1, `output:\n${proc.output()}`);
    assert.match(proc.getStderr(), /Failed to start TRYN backend/);
    assert.match(proc.output(), /LIVE trading is disabled/);
    assert.ok(!proc.getStdout().includes('TRYN running'), 'never reports a healthy listener');
  } finally {
    cleanup(proc, dir);
  }
});

test('a database initialization failure exits nonzero and never looks healthy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tryn-readiness-'));
  const blocker = path.join(dir, 'regular-file');
  fs.writeFileSync(blocker, 'not a directory');
  // The database path nests under a regular file, so the directory cannot be created.
  const databasePath = path.join(blocker, 'nested', 'tryn.db');
  const port = await freePort();
  const proc = spawnBackend(childEnv({ port, databasePath }));
  try {
    const code = await waitForExit(proc.child, 8_000);
    assert.equal(code, 1, `output:\n${proc.output()}`);
    assert.match(proc.getStderr(), /Failed to start TRYN backend/);
    assert.ok(!proc.getStdout().includes('TRYN running'), 'never reports a healthy listener');
    assert.ok(!proc.output().includes(FAKE_CONTROL_TOKEN), 'no credential in the failure path');
  } finally {
    cleanup(proc, dir);
  }
});

test('the database and its migrations survive a controlled restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tryn-readiness-'));
  const databasePath = path.join(dir, 'tryn.db');
  const Database = require('better-sqlite3');
  const portOne = await freePort();
  const first = spawnBackend(childEnv({ port: portOne, databasePath }));
  try {
    await waitForHealth(portOne, first);
    assert.match(first.getStdout(), new RegExp(`TRYN running on http://0\\.0\\.0\\.0:${portOne}\\b`));
    first.child.kill('SIGTERM');
    assert.equal(await waitForExit(first.child), 0, `output:\n${first.output()}`);
    assert.ok(fs.existsSync(databasePath), 'database file persisted after a clean shutdown');

    const reader = new Database(databasePath, { readonly: true });
    const applied = reader.prepare('SELECT id FROM schema_migrations ORDER BY id').all().map((row) => row.id);
    reader.close();
    assert.equal(applied.length, 13, 'all thirteen migration records are recorded exactly once');
    assert.equal(applied.at(-1), '0013-phase8-scan-lifecycle');

    // Second run over the same file: migrations re-run as no-ops and the service comes back.
    const portTwo = await freePort();
    const second = spawnBackend(childEnv({ port: portTwo, databasePath }));
    try {
      await waitForHealth(portTwo, second);
      second.child.kill('SIGTERM');
      assert.equal(await waitForExit(second.child), 0, `output:\n${second.output()}`);

      const again = new Database(databasePath, { readonly: true });
      const appliedAgain = again.prepare('SELECT id FROM schema_migrations ORDER BY id').all().map((row) => row.id);
      again.close();
      assert.deepEqual(appliedAgain, applied, 'restart applied no duplicate migrations');
    } finally {
      cleanup(second, null);
    }
  } finally {
    cleanup(first, dir);
  }
});
