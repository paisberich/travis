/**
 * SEC-01 regression tests: refused-control audit persistence is bounded, deduplicated and still
 * reports suppressed security events in aggregate.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createConfig } = require('../backend/config');
const { createApp } = require('../backend/app');
const { createSecurityAuditThrottle } = require('../backend/system/security-audit');
const { OPERATOR_TOKEN, operatorConfig } = require('./helpers/operator');

function createJournal() {
  const entries = [];
  return {
    entries,
    append(entry) { entries.push(entry); },
    getRecent({ limit = 50, stage = null } = {}) {
      return entries.filter((entry) => !stage || entry.stage === stage).slice(-limit);
    }
  };
}

function buildApp({ audit, trustProxyHops = 1 }) {
  const config = createConfig(operatorConfig({ TRYN_LOG_LEVEL: 'error' }));
  const journal = createJournal();
  const app = createApp({
    ...config,
    api: { ...config.api, trustProxyHops },
    intelligencePipeline: { journal },
    controlAudit: audit
  });
  return { app, journal };
}

test('SEC-01: identical anonymous refusals are deduplicated and capped per window', async () => {
  let clock = 1_700_000_000_000;
  const audit = createSecurityAuditThrottle({
    windowMs: 60_000,
    maxEventsPerWindow: 3,
    maxTrackedSources: 10,
    now: () => clock
  });
  const { app, journal } = buildApp({ audit });

  for (let attempt = 0; attempt < 25; attempt += 1) {
    const response = await request(app)
      .post('/api/scan')
      .set('x-forwarded-for', '10.0.0.1')
      .send({});
    assert.equal(response.status, 401);
  }
  for (const source of ['10.0.0.2', '10.0.0.3', '10.0.0.4', '10.0.0.4']) {
    const response = await request(app)
      .post('/api/scan')
      .set('x-forwarded-for', source)
      .send({});
    assert.equal(response.status, 401);
  }

  assert.equal(journal.entries.filter((entry) => entry.payload?.outcome === 'unauthorized').length, 3,
    'one detail row per distinct source, not one per attempt');
  assert.equal(journal.entries.length, 4, 'three detail rows plus one window-cap aggregate');
  const capSummary = journal.entries.find((entry) => entry.payload?.outcome === 'suppressed');
  assert.ok(capSummary, 'suppression is reported, never silent');
  assert.ok(capSummary.payload.suppressed >= 1);
  assert.ok(journal.entries.every((entry) => entry.stage === 'system'));
  assert.ok(!JSON.stringify(journal.entries).includes(OPERATOR_TOKEN));
  assert.equal(audit.getState().suppressed, 26, 'every attempt is accounted for');

  // A later window flushes the remaining suppressed count and starts recording again.
  clock += 60_001;
  const next = await request(app)
    .post('/api/scan')
    .set('x-forwarded-for', '10.0.0.1')
    .send({});
  assert.equal(next.status, 401);
  assert.equal(journal.entries.length, 6, 'final aggregate plus one fresh detail row');
  const finalSummary = journal.entries.find((entry) => entry.summary.includes('window summary'));
  assert.ok(finalSummary);
  assert.equal(finalSummary.payload.suppressed, 1);
});

test('SEC-01: distinct routes and reasons each keep one meaningful audit row', () => {
  let clock = 1_700_000_000_000;
  const audit = createSecurityAuditThrottle({
    windowMs: 60_000,
    maxEventsPerWindow: 20,
    now: () => clock
  });

  const first = audit.record({ source: '10.1.0.1', reason: 'invalid_operator_token', method: 'POST', path: '/api/scan' });
  assert.equal(first.persisted, true);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const repeat = audit.record({ source: '10.1.0.1', reason: 'invalid_operator_token', method: 'POST', path: '/api/scan' });
    assert.equal(repeat.persisted, false);
    assert.equal(repeat.events.length, 0);
  }
  const otherRoute = audit.record({ source: '10.1.0.1', reason: 'invalid_operator_token', method: 'POST', path: '/api/system/mode' });
  assert.equal(otherRoute.persisted, true);
  const otherReason = audit.record({ source: '10.1.0.1', reason: 'invalid_csrf', method: 'POST', path: '/api/scan' });
  assert.equal(otherReason.persisted, true);

  const state = audit.getState();
  assert.equal(state.persistedEvents, 3);
  assert.equal(state.suppressed, 50);
  assert.equal(state.trackedSources, 1);
});

test('SEC-01: source tracking stays bounded and overflow is counted, not silently dropped', () => {
  let clock = 1_700_000_000_000;
  const audit = createSecurityAuditThrottle({
    windowMs: 60_000,
    maxEventsPerWindow: 50,
    maxTrackedSources: 2,
    now: () => clock
  });

  for (const source of ['10.2.0.1', '10.2.0.2', '10.2.0.3', '10.2.0.4']) {
    audit.record({ source, reason: 'missing_credentials', method: 'POST', path: '/api/scan' });
  }

  const state = audit.getState();
  assert.equal(state.trackedSources, 2, 'the source map cannot grow without bound');
  assert.ok(state.suppressed >= 1, 'overflow sources still contribute to the aggregate count');
});

test('SEC-01: a disabled control surface does not create audit noise', async () => {
  const config = createConfig({ TRYN_SYSTEM_MODE: 'PAPER', TRYN_CONTROL_TOKEN: '', TRYN_LOG_LEVEL: 'error' });
  const journal = createJournal();
  const app = createApp({ ...config, intelligencePipeline: { journal } });

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const response = await request(app).post('/api/scan').send({});
    assert.equal(response.status, 503);
  }
  assert.deepEqual(journal.entries, []);
});
