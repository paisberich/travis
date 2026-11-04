const test = require('node:test');
const assert = require('node:assert/strict');

const { initializeDatabase } = require('../backend/db');
const { createOperationalStateStore } = require('../backend/system/operational-state');
const { createAutonomyStateStore } = require('../backend/system/autonomy-state');
const { createIntelligencePipeline } = require('../backend/intelligence');
const { createAutonomyScheduler } = require('../backend/system/autonomy-scheduler');
const { createTelegramGateway } = require('../backend/telegram/gateway');
const { createConfig } = require('../backend/config');
const { makeCandidate, TOKEN_ADDRESS } = require('./helpers/market');

const CHAT = '111222333';
const BOT_TOKEN = 'FAKE_TELEGRAM_TOKEN_FOR_LOCAL_TESTS';
const NOW = Date.parse('2026-10-18T12:00:00.000Z');

function update(text, chat = CHAT) {
  return { update_id: 1, message: { text, chat: { id: Number(chat), type: 'private' } } };
}

function fetchFixture() {
  return async (_url, init) => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, result: [] })
  });
}

async function setup({ failKillWrite = false, enabled = true } = {}) {
  const db = await initializeDatabase(':memory:');
  const operationalState = createOperationalStateStore({ db, now: () => NOW });
  const autonomyState = createAutonomyStateStore({ db, now: () => NOW });
  autonomyState.set(true, { actor: 'startup_default', source: 'test', at: NOW });
  const initialMode = operationalState.get().mode;
  if (initialMode !== 'ON') operationalState.set('ON', { actor: 'fixture', source: 'test', at: NOW });
  let scanCalls = 0;
  let latest = null;
  let version = 0;
  const candidate = makeCandidate({ observedAt: new Date(NOW).toISOString() });
  const marketIntelligence = {
    async scan() {
      scanCalls += 1;
      latest = { status: 'ok', scannedAt: new Date(NOW + version).toISOString(), candidates: [candidate] };
      version += 1;
      return latest;
    },
    getLatestScan: () => latest,
    getLatestScanVersion: () => version
  };
  const config = createConfig({ NODE_ENV: 'test', TRYN_SYSTEM_MODE: 'PAPER', TRYN_AUTONOMY_ENABLED: String(enabled), TRYN_PAPER_PRICE_MAX_AGE_MS: '3600000' });
  const pipeline = createIntelligencePipeline({
    db, config, operationalState, marketIntelligence, now: () => NOW,
    provider: { name: 'control-fixture', model: 'fixture', enabled: true, async decide() {
      return { decision: 'BUY', confidence: 0.8, rationale: 'fixture', timeframeMinutes: 15,
        proposedEntry: 1, proposedStop: 0.75, proposedTargets: [1.5], proposedPositionSizeUsd: 25,
        timestamp: new Date(NOW).toISOString() };
    } }
  });
  if (failKillWrite) {
    db.exec(`CREATE TRIGGER fail_kill_switch_write BEFORE INSERT ON risk_state
      WHEN NEW.key = 'kill_switch' BEGIN SELECT RAISE(ABORT, 'injected kill-switch write failure'); END`);
  }
  const scheduler = createAutonomyScheduler({
    config,
    marketIntelligence,
    intelligencePipeline: pipeline,
    operationalState,
    autonomyPaused: autonomyState.get().paused,
    safetyState: () => pipeline.getStatus().riskState,
    evaluateGuard: { acquire: () => ({ ok: true, release() {} }) },
    jobStore: require('../backend/system/scheduler-job-store').createSchedulerJobStore({ db }),
    timers: { setInterval: () => 1, clearInterval() {} }
  });
  scheduler.start();
  const gateway = createTelegramGateway({
    appConfig: { telegram: { driver: 'polling', operatorChatIds: [CHAT] }, secrets: { telegramBotToken: BOT_TOKEN } },
    operationalState,
    intelligencePipeline: pipeline,
    scheduler,
    autonomyState,
    offsetStore: require('../backend/telegram/update-offset-store').createTelegramUpdateOffsetStore({ db }),
    fetchImpl: fetchFixture(),
    now: () => NOW
  });
  return { db, operationalState, autonomyState, pipeline, scheduler, gateway, getScanCalls: () => scanCalls };
}

async function command(gateway, text, chat = CHAT) {
  return gateway.bot.handleUpdate(update(text, chat));
}

function auditFor(pipeline, action) {
  return pipeline.journal.getRecent({ limit: 100, stage: 'system' })
    .find((row) => row.payload?.source === 'telegram' && row.payload.action === action);
}

test('authorized /on and /off use the persisted operational state and accurately report PAPER-only semantics', async (t) => {
  const ctx = await setup();
  t.after(async () => { await ctx.scheduler.stop(); ctx.db.close(); });
  assert.match(await command(ctx.gateway, '/off'), /TRYN is OFF/);
  assert.equal(ctx.operationalState.get().mode, 'OFF');
  assert.deepEqual(await ctx.scheduler.trigger('scan'), { ok: false, reason: 'operational_state_blocked' });
  assert.match(await command(ctx.gateway, '/on'), /PAPER processing is ON/);
  assert.equal(ctx.operationalState.get().mode, 'ON');
  assert.equal(ctx.scheduler.isAutonomyPaused, true, '/on does not resume autonomy');
  assert.equal(ctx.pipeline.getStatus().killSwitch, false, '/on does not operate emergency stop');
  assert.equal(ctx.operationalState.getAuditLog({ limit: 10 })[0].source, 'telegram');
});

test('authorized /pause and gated /resume persist distinct autonomy state and scheduler honors it', async (t) => {
  const ctx = await setup();
  t.after(async () => { await ctx.scheduler.stop(); ctx.db.close(); });
  assert.equal(ctx.autonomyState.get().paused, true, 'autonomy is fail-closed paused at startup');
  assert.match(await command(ctx.gateway, '/resume'), /Autonomy resumed/);
  assert.equal(ctx.autonomyState.get().paused, false);
  assert.equal((await ctx.scheduler.trigger('scan')).ok, true);
  assert.equal(ctx.getScanCalls(), 1);
  assert.match(await command(ctx.gateway, '/pause'), /paused/);
  assert.equal(ctx.autonomyState.get().paused, true);
  assert.deepEqual(await ctx.scheduler.trigger('scan'), { ok: false, reason: 'autonomy_paused' });
  assert.deepEqual(await ctx.scheduler.trigger('evaluate'), { ok: false, reason: 'autonomy_paused' });
  assert.equal(ctx.getScanCalls(), 1);
  const pauseAudit = ctx.autonomyState.getAuditLog({ limit: 10 })[0];
  assert.equal(pauseAudit.actor, `telegram:${CHAT}`);
  assert.equal(pauseAudit.paused, 1);
});

test('authorized /stop durably engages kill switch and real pipeline blocks new PAPER entries', async (t) => {
  const ctx = await setup();
  t.after(async () => { await ctx.scheduler.stop(); ctx.db.close(); });
  const reply = await command(ctx.gateway, '/stop');
  assert.match(reply, /durably persisted/);
  assert.equal(ctx.pipeline.getStatus().killSwitch, true);
  const observedAt = new Date(NOW).toISOString();
  ctx.pipeline.priceSource.recordObservation({
    tokenAddress: TOKEN_ADDRESS, priceUsd: 1, observedAt, providerFetchedAt: observedAt,
    qualityStatus: 'good', cacheState: 'fresh', provenance: 'telegram_test', source: 'telegram_test'
  });
  const result = await ctx.pipeline.evaluateCandidate(makeCandidate({ observedAt: new Date(NOW).toISOString() }), { at: NOW });
  assert.equal(result.execution.executed, false);
  assert.equal(result.execution.reason, 'risk_rejected');
  assert.equal(ctx.pipeline.positions.getOpenPositions().length, 0);
});

test('failed kill-switch persistence reports failure and preserves a process-local fail-closed block', async (t) => {
  const ctx = await setup({ failKillWrite: true });
  t.after(async () => { await ctx.scheduler.stop(); ctx.db.close(); });
  await command(ctx.gateway, '/stop');
  const audit = auditFor(ctx.pipeline, 'stop');
  assert.equal(audit.payload.outcome, 'failure');
  assert.equal(ctx.pipeline.risk.isKillSwitchEngaged(), true);
  assert.match(audit.summary, /failure/);
  const reply = ctx.gateway.bot.sentLog.at(-1).text;
  assert.match(reply, /persistence failed/i);
  assert.equal(ctx.pipeline.risk.isKillSwitchEngaged(), true);
  assert.equal(audit.payload.actor, `telegram:${CHAT}`);
});

test('unauthorized and non-private commands cannot change operational, autonomy or kill-switch state', async (t) => {
  const ctx = await setup();
  t.after(async () => { await ctx.scheduler.stop(); ctx.db.close(); });
  const mode = ctx.operationalState.get().mode;
  const pause = ctx.autonomyState.get().paused;
  const state = ctx.pipeline.getStatus().killSwitch;
  for (const text of ['/on', '/off', '/pause', '/resume', '/stop']) {
    await command(ctx.gateway, text, '999888777');
  }
  const group = update('/off');
  group.message.chat.type = 'group';
  await ctx.gateway.bot.handleUpdate(group);
  assert.equal(ctx.operationalState.get().mode, mode);
  assert.equal(ctx.autonomyState.get().paused, pause);
  assert.equal(ctx.pipeline.getStatus().killSwitch, state);
  assert.equal(ctx.operationalState.getAuditLog({ limit: 20 }).length, 1, 'only setup change exists; unauthorized requests wrote no state audit');
  assert.equal(ctx.autonomyState.getAuditLog({ limit: 20 }).length, 1, 'only the fail-closed startup pause exists; unauthorized requests add no state audit');
});

test('/resume cannot release emergency stop and records a failed outcome', async (t) => {
  const ctx = await setup();
  t.after(async () => { await ctx.scheduler.stop(); ctx.db.close(); });
  assert.equal(ctx.pipeline.setKillSwitch(true, { actor: 'test_setup', reason: 'test' }).ok, true);
  await command(ctx.gateway, '/pause');
  const reply = await command(ctx.gateway, '/resume');
  assert.match(reply, /failed \(emergency_stop_engaged\)/);
  assert.equal(ctx.pipeline.getStatus().killSwitch, true);
  assert.equal(ctx.autonomyState.get().paused, true);
  const audit = auditFor(ctx.pipeline, 'resume');
  assert.equal(audit.payload.outcome, 'failure');
  assert.equal(audit.payload.actor, `telegram:${CHAT}`);
  assert.equal(audit.payload.timestamp, new Date(NOW).toISOString());
});

test('Telegram operations audit actor, action, outcome and injected timestamp', async (t) => {
  const ctx = await setup();
  t.after(async () => { await ctx.scheduler.stop(); ctx.db.close(); });
  await command(ctx.gateway, '/off');
  const audit = auditFor(ctx.pipeline, 'off');
  assert.equal(audit.payload.actor, `telegram:${CHAT}`);
  assert.equal(audit.payload.action, 'off');
  assert.equal(audit.payload.outcome, 'success');
  assert.equal(audit.payload.timestamp, new Date(NOW).toISOString());
  assert.equal(audit.createdAt, new Date(NOW).toISOString());
  assert.equal(JSON.stringify(audit).includes(BOT_TOKEN), false);
});

test('OFF, paused autonomy and emergency stop independently suppress scheduler scan/evaluation', async (t) => {
  const ctx = await setup();
  t.after(async () => { await ctx.scheduler.stop(); ctx.db.close(); });
  await command(ctx.gateway, '/resume');
  assert.equal((await ctx.scheduler.trigger('scan')).ok, true);
  await command(ctx.gateway, '/off');
  assert.deepEqual(await ctx.scheduler.trigger('scan'), { ok: false, reason: 'operational_state_blocked' });
  assert.deepEqual(await ctx.scheduler.trigger('evaluate'), { ok: false, reason: 'operational_state_blocked' });
  await command(ctx.gateway, '/on');
  await command(ctx.gateway, '/pause');
  assert.deepEqual(await ctx.scheduler.trigger('scan'), { ok: false, reason: 'autonomy_paused' });
  await command(ctx.gateway, '/resume');
  await command(ctx.gateway, '/stop');
  assert.deepEqual(await ctx.scheduler.trigger('scan'), { ok: false, reason: 'emergency_stop_engaged' }, 'the emergency stop takes precedence and blocks scheduler work');
  assert.deepEqual(await ctx.scheduler.trigger('evaluate'), { ok: false, reason: 'emergency_stop_engaged' });
  assert.deepEqual(ctx.pipeline.risk.assess({
    decision: { decision: 'BUY', confidence: 0.8, proposedEntry: 1, proposedStop: 0.75, proposedTargets: [1.5], proposedPositionSizeUsd: 25 },
    vector: { tokenAddress: TOKEN_ADDRESS, stale: false, freshnessMs: 0, criticalAnomalies: [], features: { liquidityUsd: 120000, anomalyPenalty: 0 } }
  }).allowed, false);
});

test('existing read-only commands and fake polling/shutdown boundary still work', async (t) => {
  const ctx = await setup();
  t.after(async () => { await ctx.scheduler.stop(); await ctx.gateway.stopPolling(); ctx.db.close(); });
  const help = await command(ctx.gateway, '/help');
  assert.match(help, /\/stop/);
  assert.match(await command(ctx.gateway, '/status'), /LIVE TRADING: DISABLED/);
  assert.match(await command(ctx.gateway, '/positions'), /NO PAPER POSITIONS YET/);
  assert.equal(ctx.gateway.bot.readOnly.includes('/health'), true);
  assert.equal(ctx.gateway.bot.controls.includes('/stop'), true);
  const schedulerStatus = await command(ctx.gateway, '/scheduler');
  assert.match(schedulerStatus, /PERSISTENT JOB STORE: AVAILABLE/);
  assert.match(schedulerStatus, /RECOVERY VERIFIED: YES/);
  assert.equal((await ctx.gateway.startPolling()).ok, true);
  const poll = await ctx.gateway.bot.pollCycle({ wait: false });
  assert.equal(poll.ok, true);
  assert.deepEqual(await ctx.gateway.stopPolling(), { ok: true, updates: 0 });
});
