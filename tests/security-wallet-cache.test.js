/**
 * SEC-02 regression tests: wallet reads are cached with explicit freshness, concurrent identical
 * reads share one RPC call, failures never serve stale data as fresh, and restart clears the cache.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createConfig } = require('../backend/config');
const { createApp } = require('../backend/app');
const { createWalletReader } = require('../backend/wallet/view');
const { TOKEN_ADDRESS } = require('./helpers/market');
const { operatorConfig } = require('./helpers/operator');

function reply(lamports = 1_500_000_000) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({ jsonrpc: '2.0', id: 1, result: { context: { slot: 7 }, value: lamports } })
  };
}

function failingFetch() {
  return async () => { throw new Error('socket closed'); };
}

test('SEC-02: concurrent identical reads coalesce into one provider call', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const reader = createWalletReader({
    secrets: { walletPublicKey: TOKEN_ADDRESS, solanaRpcUrl: 'https://rpc.example' },
    fetchImpl: async () => {
      calls += 1;
      await gate;
      return reply();
    },
    cacheTtlMs: 1_000
  });

  const pending = Array.from({ length: 5 }, () => reader.getWalletView());
  release();
  const views = await Promise.all(pending);

  assert.equal(calls, 1, 'one RPC round trip for five concurrent reads');
  for (const view of views) {
    assert.equal(view.available, true);
    assert.equal(view.cached, false);
    assert.equal(view.balance.value, 1.5);
  }
  assert.equal(new Set(views.map((view) => view.retrievedAt)).size, 1);
});

test('SEC-02: a cached value keeps its retrieval time and is marked cached, then expires', async () => {
  let clock = 1_700_000_000_000;
  let calls = 0;
  const reader = createWalletReader({
    secrets: { walletPublicKey: TOKEN_ADDRESS, solanaRpcUrl: 'https://rpc.example' },
    fetchImpl: async () => { calls += 1; return reply(2_000_000_000); },
    cacheTtlMs: 1_000,
    now: () => clock
  });

  const first = await reader.getWalletView();
  assert.equal(first.cached, false);
  assert.equal(calls, 1);

  clock += 999;
  const cached = await reader.getWalletView();
  assert.equal(calls, 1, 'within the TTL no provider call is made');
  assert.equal(cached.cached, true);
  assert.equal(cached.retrievedAt, first.retrievedAt, 'stale data is never relabelled as fresh');
  assert.equal(cached.cacheAgeMs, 999);

  clock += 2;
  const refreshed = await reader.getWalletView();
  assert.equal(calls, 2, 'an expired value is fetched again');
  assert.equal(refreshed.cached, false);
  assert.notEqual(refreshed.retrievedAt, first.retrievedAt);
});

test('SEC-02: an RPC failure is cached briefly but never replaced by a stale balance', async () => {
  let clock = 1_700_000_000_000;
  let calls = 0;
  let healthy = false;
  const reader = createWalletReader({
    secrets: { walletPublicKey: TOKEN_ADDRESS, solanaRpcUrl: 'https://rpc.example' },
    fetchImpl: async () => {
      calls += 1;
      if (!healthy) throw new Error('socket closed');
      return reply(3_000_000_000);
    },
    cacheTtlMs: 10_000,
    errorCacheTtlMs: 500,
    now: () => clock
  });

  const failed = await reader.getWalletView();
  assert.equal(failed.available, false);
  assert.equal(failed.reason, 'rpc_unreachable');
  assert.equal(failed.balance, null);

  clock += 400;
  const repeated = await reader.getWalletView();
  assert.equal(calls, 1, 'the failure branch is bounded too');
  assert.equal(repeated.available, false);
  assert.equal(repeated.balance, null, 'a failure never becomes a cached balance');

  healthy = true;
  clock += 200;
  const recovered = await reader.getWalletView();
  assert.equal(calls, 2);
  assert.equal(recovered.available, true);
  assert.equal(recovered.balance.value, 3);
});

test('SEC-02: invalidation and a new process do not reuse in-memory data', async () => {
  let calls = 0;
  const make = () => createWalletReader({
    secrets: { walletPublicKey: TOKEN_ADDRESS, solanaRpcUrl: 'https://rpc.example' },
    fetchImpl: async () => { calls += 1; return reply(4_000_000_000); },
    cacheTtlMs: 60_000
  });

  const reader = make();
  await reader.getWalletView();
  await reader.getWalletView();
  assert.equal(calls, 1);

  reader.invalidate();
  await reader.getWalletView();
  assert.equal(calls, 2, 'invalidation forces the next read to fetch');

  const restarted = make();
  await restarted.getWalletView();
  assert.equal(calls, 3, 'a new reader (process restart) starts with no cache');
});

test('SEC-02: GET /api/wallet serves a cached value with explicit metadata', async () => {
  let calls = 0;
  const reader = createWalletReader({
    secrets: { walletPublicKey: TOKEN_ADDRESS, solanaRpcUrl: 'https://rpc.example' },
    fetchImpl: async () => { calls += 1; return reply(5_000_000_000); },
    cacheTtlMs: 60_000
  });
  const config = createConfig(operatorConfig({ TRYN_LOG_LEVEL: 'error' }));
  const app = createApp({ ...config, walletReader: reader });

  const first = await request(app).get('/api/wallet');
  const second = await request(app).get('/api/wallet');
  const third = await request(app).get('/api/wallet');

  assert.equal(first.status, 200);
  assert.equal(calls, 1, 'three HTTP reads make one RPC call inside the TTL');
  assert.equal(first.body.wallet.cached, false);
  assert.equal(second.body.wallet.cached, true);
  assert.equal(third.body.wallet.cached, true);
  assert.equal(second.body.wallet.retrievedAt, first.body.wallet.retrievedAt);
  assert.equal(second.body.wallet.balance.value, 5);
});
