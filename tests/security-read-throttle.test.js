/**
 * SEC-04 regression tests: one bounded throttle for expensive reads, source isolation, global cap,
 * and no throttling of health/readiness or unrelated light reads.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createConfig } = require('../backend/config');
const { createApp } = require('../backend/app');
const { createReadThrottle } = require('../backend/system/read-throttle');
const { operatorConfig } = require('./helpers/operator');

function createAppWithThrottle({ throttle, trustProxyHops = 1 }) {
  const config = createConfig(operatorConfig({ TRYN_LOG_LEVEL: 'error' }));
  const journal = { getRecent: () => [] };
  return createApp({
    ...config,
    api: { ...config.api, trustProxyHops },
    intelligencePipeline: {
      journal,
      getStatus: () => ({ liveTradingEnabled: false, paperTradingOnly: true, account: { simulated: true }, riskState: null }),
      getAccountingIntegrity: () => ({ consistent: true, differences: [] })
    },
    walletReader: {
      getWalletView: async () => ({ available: true, reason: null, address: 'So11111111111111111111111111111111111111112', balance: null })
    },
    readThrottle: throttle
  });
}

test('SEC-04: per-source window bound returns 429 with Retry-After', async () => {
  const throttle = createReadThrottle({ windowMs: 60_000, maxPerSource: 2, maxTotal: 100 });
  const app = createAppWithThrottle({ throttle });

  assert.equal((await request(app).get('/api/paper/journal')).status, 200);
  assert.equal((await request(app).get('/api/paper/journal')).status, 200);
  const limited = await request(app).get('/api/paper/journal');
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error, 'rate_limited');
  assert.equal(limited.body.reason, 'source_limit');
  assert.ok(Number(limited.headers['retry-after']) >= 1);
  assert.equal(limited.body.liveTradingEnabled, false);
});

test('SEC-04: health, readiness and light reads are not throttled by the expensive-read policy', async () => {
  const throttle = createReadThrottle({ windowMs: 60_000, maxPerSource: 1, maxTotal: 100 });
  const app = createAppWithThrottle({ throttle });

  await request(app).get('/api/paper/journal');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.notEqual((await request(app).get('/api/health')).status, 429);
    assert.notEqual((await request(app).get('/api/ready')).status, 429);
    assert.equal((await request(app).get('/api/status')).status, 200);
    assert.equal((await request(app).get('/api/system/mode')).status, 200);
  }
});

test('SEC-04: distinct sources have independent budgets when a trusted proxy is configured', async () => {
  const throttle = createReadThrottle({ windowMs: 60_000, maxPerSource: 1, maxTotal: 100 });
  const app = createAppWithThrottle({ throttle, trustProxyHops: 1 });

  assert.equal((await request(app).get('/api/paper/journal').set('x-forwarded-for', '10.3.0.1')).status, 200);
  assert.equal((await request(app).get('/api/paper/journal').set('x-forwarded-for', '10.3.0.1')).status, 429);
  assert.equal((await request(app).get('/api/paper/journal').set('x-forwarded-for', '10.3.0.2')).status, 200);
});

test('SEC-04: forwarded headers cannot rotate the source without explicit proxy trust', async () => {
  const throttle = createReadThrottle({ windowMs: 60_000, maxPerSource: 1, maxTotal: 100 });
  const app = createAppWithThrottle({ throttle, trustProxyHops: 0 });

  assert.equal((await request(app).get('/api/paper/journal').set('x-forwarded-for', '10.4.0.1')).status, 200);
  const rotated = await request(app).get('/api/paper/journal').set('x-forwarded-for', '10.4.0.2');
  assert.equal(rotated.status, 429, 'a spoofed header must not create a new bucket');
});

test('SEC-04: Mini App read routes obey the same bound before session verification', async () => {
  const throttle = createReadThrottle({ windowMs: 60_000, maxPerSource: 1, maxTotal: 100 });
  const app = createAppWithThrottle({ throttle });

  assert.equal((await request(app).get('/api/telegram/miniapp/paper/journal')).status, 401);
  const limited = await request(app).get('/api/telegram/miniapp/paper/journal');
  assert.equal(limited.status, 429);
});

test('SEC-04: a global ceiling stops a distributed source set', () => {
  let clock = 1_700_000_000_000;
  const throttle = createReadThrottle({
    windowMs: 10_000,
    maxPerSource: 10,
    maxTotal: 3,
    maxTrackedSources: 2,
    now: () => clock
  });

  assert.equal(throttle.check('10.5.0.1').allowed, true);
  assert.equal(throttle.check('10.5.0.2').allowed, true);
  assert.equal(throttle.check('10.5.0.3').allowed, true);
  const denied = throttle.check('10.5.0.4');
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'global_limit');
  assert.equal(throttle.getState().trackedSources, 2, 'the bucket map stays bounded');

  clock += 10_001;
  assert.equal(throttle.check('10.5.0.4').allowed, true, 'the window resets');
});
