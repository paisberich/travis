/**
 * Final Batch 1 hardening follow-ups.
 *
 * Covers: the bounded security-audit aggregate on graceful shutdown (SEC-01), the login
 * limiter's eviction behavior (SEC-03), and trust-proxy / expensive-read route coverage (SEC-04).
 * Deterministic and offline; no real proxy, provider or credential is used.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createConfig } = require('../backend/config');
const { createApp } = require('../backend/app');
const { createSecurityAuditThrottle } = require('../backend/system/security-audit');
const { createReadThrottle } = require('../backend/system/read-throttle');
const { createLoginLimiter } = require('../backend/auth/sessions');
const { createShutdownController, createAuditFlusher } = require('../backend/index');
const { TOKEN_ADDRESS } = require('./helpers/market');
const { operatorConfig } = require('./helpers/operator');

function silentLogger() {
  return { info() {}, error() {} };
}

// ---------------------------------------------------------------------------
// SEC-01: audit flush on shutdown
// ---------------------------------------------------------------------------

test('SEC-01: flush writes one aggregate, then is idempotent', () => {
  let clock = 1_700_000_000_000;
  const audit = createSecurityAuditThrottle({ windowMs: 60_000, maxEventsPerWindow: 20, now: () => clock });

  const detail = audit.record({ source: '10.20.0.1', reason: 'missing_credentials', method: 'POST', path: '/api/scan' });
  assert.equal(detail.persisted, true);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    audit.record({ source: '10.20.0.1', reason: 'missing_credentials', method: 'POST', path: '/api/scan' });
  }

  const first = audit.flush();
  assert.equal(first.length, 1);
  assert.equal(first[0].payload.suppressed, 5);
  assert.equal(first[0].payload.suppressedTotal, 5);
  assert.deepEqual(audit.flush(), [], 'a second flush has nothing left to write');
  assert.equal(audit.getState().suppressed, 0);
});

test('SEC-01: a rollover followed by flush does not double-count', () => {
  let clock = 1_700_000_000_000;
  const audit = createSecurityAuditThrottle({ windowMs: 60_000, maxEventsPerWindow: 20, now: () => clock });

  audit.record({ source: '10.21.0.1', reason: 'invalid_operator_token', method: 'POST', path: '/api/scan' });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    audit.record({ source: '10.21.0.1', reason: 'invalid_operator_token', method: 'POST', path: '/api/scan' });
  }
  clock += 60_001;
  const rollover = audit.record({ source: '10.21.0.1', reason: 'invalid_operator_token', method: 'POST', path: '/api/scan' });
  assert.equal(rollover.events.length, 2, 'one previous-window summary plus the new detail row');
  assert.equal(rollover.events[0].payload.suppressed, 4);
  assert.deepEqual(audit.flush(), [], 'the rollover already consumed the aggregate');
});

test('SEC-01: the audit flusher appends the aggregate before SQLite closes', async () => {
  const order = [];
  const audit = {
    flush() {
      order.push('audit');
      return [{ stage: 'system', summary: 'aggregate', payload: { outcome: 'suppressed' } }];
    }
  };
  const app = {
    locals: {
      controlAudit: audit,
      intelligencePipeline: { journal: { append() { order.push('append'); } } }
    }
  };
  const server = { listening: true, close(callback) { order.push('http'); callback(); } };
  const db = { close() { order.push('db'); } };

  const controller = createShutdownController({
    server,
    db,
    flushAudit: createAuditFlusher(app),
    logger: silentLogger()
  });
  const first = controller.run('test');
  const second = controller.run('test');
  assert.strictEqual(first, second, 'repeated shutdown returns the first run');
  await first;

  assert.deepEqual(order, ['http', 'audit', 'append', 'db']);
});

test('SEC-01: a failing audit flush is best effort and never blocks shutdown', async () => {
  const order = [];
  let errors = 0;
  const server = { listening: true, close(callback) { order.push('http'); callback(); } };
  const db = { close() { order.push('db'); } };
  const controller = createShutdownController({
    server,
    db,
    flushAudit() { order.push('audit'); throw new Error('journal unavailable'); },
    logger: { info() {}, error() { errors += 1; } }
  });

  const result = await controller.run('test');
  assert.equal(result.ok, true);
  assert.deepEqual(order, ['http', 'audit', 'db']);
  assert.equal(errors, 1);
});

test('SEC-01: the flusher is a no-op when audit or journal is unavailable', () => {
  const flusher = createAuditFlusher({ locals: {} });
  assert.deepEqual(flusher(), { flushed: 0 });
});

// ---------------------------------------------------------------------------
// SEC-03: eviction preserves blocked buckets where possible
// ---------------------------------------------------------------------------

test('SEC-03: a blocked source survives eviction pressure from unblocked sources', () => {
  let clock = 1_700_000_000_000;
  const limiter = createLoginLimiter({
    maxAttempts: 3,
    windowMs: 60_000,
    maxTrackedSources: 2,
    now: () => clock
  });

  for (let attempt = 0; attempt < 3; attempt += 1) limiter.recordFailure('10.22.0.1');
  assert.equal(limiter.check('10.22.0.1').allowed, false);

  // One-shot sources are the eviction victims, not the blocked bucket.
  limiter.recordFailure('10.22.0.2');
  limiter.recordFailure('10.22.0.3');
  limiter.recordFailure('10.22.0.4');
  assert.equal(limiter.check('10.22.0.1').allowed, false, 'the blocked source was not reset');
  assert.equal(limiter.getState().trackedSources, 2);
});

test('SEC-03: the documented all-blocked fallback resets only after the map is filled', () => {
  let clock = 1_700_000_000_000;
  const limiter = createLoginLimiter({
    maxAttempts: 3,
    windowMs: 60_000,
    maxTrackedSources: 2,
    now: () => clock
  });

  for (let attempt = 0; attempt < 3; attempt += 1) limiter.recordFailure('10.23.0.1');
  for (let attempt = 0; attempt < 3; attempt += 1) limiter.recordFailure('10.23.0.2');
  limiter.recordFailure('10.23.0.3');

  // Every tracked bucket was blocked, so the oldest blocked bucket is the only possible victim.
  assert.equal(limiter.check('10.23.0.1').allowed, true, 'documented residual, not a silent guarantee');
  assert.equal(limiter.check('10.23.0.2').allowed, false);
});

test('SEC-03: shared sources do not reset another source and new sources remain isolated', () => {
  let clock = 1_700_000_000_000;
  const limiter = createLoginLimiter({ maxAttempts: 2, windowMs: 60_000, maxTrackedSources: 10, now: () => clock });

  for (let attempt = 0; attempt < 2; attempt += 1) limiter.recordFailure('10.24.0.1');
  assert.equal(limiter.check('10.24.0.1').allowed, false);
  assert.equal(limiter.check('10.24.0.2').allowed, true, 'a different source is unaffected');
  assert.equal(limiter.check('10.24.0.1').allowed, false, 'the shared-source bucket is still blocked');
});

// ---------------------------------------------------------------------------
// SEC-04: route coverage and trust-proxy semantics
// ---------------------------------------------------------------------------

function buildReadApp({ maxPerSource = 1, trustProxyHops = 0 } = {}) {
  const config = createConfig(operatorConfig({ TRYN_LOG_LEVEL: 'error' }));
  const throttle = createReadThrottle({ windowMs: 60_000, maxPerSource, maxTotal: 100 });
  const app = createApp({
    ...config,
    api: { ...config.api, trustProxyHops },
    readThrottle: throttle,
    intelligencePipeline: {
      journal: { getRecent: () => [] },
      getStatus: () => ({ liveTradingEnabled: false, paperTradingOnly: true, account: { simulated: true }, riskState: null }),
      getAccountingIntegrity: () => ({ consistent: true, differences: [] })
    },
    marketIntelligence: {
      getLatestScan: () => ({ status: 'ok', candidates: [] }),
      snapshots: { getRecentForToken: () => [] },
      getRecentScans: () => []
    },
    walletReader: {
      getWalletView: async () => ({ available: false, reason: 'rpc_not_configured' })
    }
  });
  return { app, throttle };
}

test('SEC-04: candidates, snapshots and reconciliation share the expensive-read throttle', async () => {
  for (const path of [
    '/api/market/candidates',
    `/api/market/snapshots/${TOKEN_ADDRESS}`,
    '/api/paper/reconciliation'
  ]) {
    const { app } = buildReadApp();
    const first = await request(app).get(path);
    assert.equal(first.status, 200, `${path} should be reachable once`);
    const second = await request(app).get(path);
    assert.equal(second.status, 429, `${path} must be throttled after the bound`);
    assert.ok(Number(second.headers['retry-after']) >= 1, `${path} carries Retry-After`);
  }
});

test('SEC-04: HEAD, trailing slash and case variants stay on the same protected route', async () => {
  for (const variant of ['head', 'slash', 'case']) {
    const { app } = buildReadApp();
    let first;
    if (variant === 'head') first = await request(app).head('/api/paper/journal');
    if (variant === 'slash') first = await request(app).get('/api/paper/journal/');
    if (variant === 'case') first = await request(app).get('/API/PAPER/JOURNAL');
    assert.equal(first.status, 200, `${variant} must resolve to the protected read`);
    const second = await request(app).get('/api/paper/journal');
    assert.equal(second.status, 429, `${variant} must consume the same source bucket`);
  }
});

test('SEC-04: zero trusted hops ignores X-Forwarded-For', async () => {
  const { app } = buildReadApp({ trustProxyHops: 0 });
  assert.equal((await request(app).get('/api/paper/journal').set('x-forwarded-for', '10.25.0.1')).status, 200);
  assert.equal((await request(app).get('/api/paper/journal').set('x-forwarded-for', '10.25.0.2')).status, 429);
});

test('SEC-04: one trusted hop uses the rightmost forwarded address', async () => {
  const { app } = buildReadApp({ trustProxyHops: 1 });
  assert.equal((await request(app).get('/api/paper/journal').set('x-forwarded-for', '1.1.1.1, 203.0.113.7')).status, 200);
  assert.equal((await request(app).get('/api/paper/journal').set('x-forwarded-for', '9.9.9.9, 203.0.113.7')).status, 429);
  assert.equal((await request(app).get('/api/paper/journal').set('x-forwarded-for', '9.9.9.9, 203.0.113.8')).status, 200);
});

test('SEC-04: two trusted hops use the second address from the right', async () => {
  const { app } = buildReadApp({ trustProxyHops: 2 });
  assert.equal((await request(app).get('/api/paper/journal').set('x-forwarded-for', '1.1.1.1, 203.0.113.7, 198.51.100.10')).status, 200);
  assert.equal((await request(app).get('/api/paper/journal').set('x-forwarded-for', '9.9.9.9, 203.0.113.7, 198.51.100.10')).status, 429);
  assert.equal((await request(app).get('/api/paper/journal').set('x-forwarded-for', '1.1.1.1, 203.0.113.8, 198.51.100.10')).status, 200);
});

test('SEC-04: a proxy-topology mismatch exposes the client-controlled prefix', async () => {
  // hops=2 but only one appended address: Express selects the leftmost value, which the client
  // supplied. Rotating it creates a new bucket. This documents why TRYN_TRUST_PROXY_HOPS must
  // match the real proxy chain exactly; the default 0 is not affected.
  const { app } = buildReadApp({ trustProxyHops: 2 });
  assert.equal((await request(app).get('/api/paper/journal').set('x-forwarded-for', '6.6.6.6, 203.0.113.7')).status, 200);
  assert.equal((await request(app).get('/api/paper/journal').set('x-forwarded-for', '7.7.7.7, 203.0.113.7')).status, 200);
});
