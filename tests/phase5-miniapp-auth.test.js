/**
 * Phase 5, component 2 — Telegram Mini App `initData` validation.
 *
 * Every vector is synthetic: a fabricated bot token and fabricated Telegram payloads computed
 * with an independent HMAC construction taken from Telegram's official documentation. No real
 * credential, environment secret or network access appears anywhere in this file.
 *
 * The reference builder below re-implements the documented algorithm (decode pairs, exclude
 * `hash`, sort by key, join with `\n`, HMAC key "WebAppData" over the token, HMAC of the
 * data-check string) so the module under test is checked against the specification rather than
 * against itself. Everything is deterministic: an injected clock, no timers, no I/O.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  DEFAULT_MAX_AGE_MS,
  DEFAULT_FUTURE_SKEW_MS,
  FAILURE_REASONS,
  verifyInitData
} = require('../backend/telegram/miniapp-auth');

/** Synthetic test-only tokens. Fabricated strings, never real credentials. */
const TEST_TOKEN = '1234567890:SYNTHETIC-TEST-TOKEN-DO-NOT-USE-0000';
const WRONG_TOKEN = '9876543210:SYNTHETIC-WRONG-TOKEN-DO-NOT-USE-1111';

/** Fixed clock: 2026-01-01T00:00:00Z. */
const NOW_MS = Date.parse('2026-01-01T00:00:00.000Z');
const NOW_SEC = Math.floor(NOW_MS / 1000);

/** Distinctive marker so leakage assertions have something concrete to search for. */
const MARKER_RAW_USER = '{"id":99,"first_name":"LEAKMARK","username":"leakmark"}';

// ---------------------------------------------------------------------------
// Independent reference implementation of Telegram's documented algorithm
// ---------------------------------------------------------------------------

/** Builds the official data-check string from decoded pairs: exclude hash, sort, join with \n. */
function referenceDataCheckString(pairs) {
  return pairs
    .filter(([key]) => key !== 'hash')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

/** Official secret derivation and expected-hash computation. */
function referenceHash(token, dataCheckString) {
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  return crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
}

/**
 * Builds a complete initData query string from *decoded* field values (the semantic values
 * Telegram signs). Returns the query string and the signature so tests can tamper with either.
 */
function buildInitData({
  token = TEST_TOKEN,
  userRaw = MARKER_RAW_USER,
  authDateSec = NOW_SEC,
  queryId = 'AAE-test-query-id',
  omit = [],
  hashOverride = null
} = {}) {
  const decoded = [];
  if (!omit.includes('query_id')) decoded.push(['query_id', queryId]);
  if (!omit.includes('user')) decoded.push(['user', userRaw]);
  if (!omit.includes('auth_date')) decoded.push(['auth_date', String(authDateSec)]);

  const hash = hashOverride ?? referenceHash(token, referenceDataCheckString(decoded));
  const withHash = [...decoded, ['hash', hash]];
  const queryString = withHash.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  return { queryString, decoded, hash };
}

/** Asserts a safe failure result and that it leaks no secret material. */
function assertSafeFailure(result, reason, { hash = null, queryString = null, userRaw = MARKER_RAW_USER } = {}) {
  assert.equal(result.ok, false);
  assert.equal(result.reason, reason);
  assert.equal(typeof result.message, 'string');
  assert.ok(result.message.length > 0);
  const asText = JSON.stringify(result) + String(result.message);
  assert.ok(!asText.includes(TEST_TOKEN), 'failure must not contain the bot token');
  assert.ok(!asText.includes(WRONG_TOKEN), 'failure must not contain any bot token');
  if (hash) assert.ok(!asText.includes(hash), 'failure must not contain the supplied hash');
  if (queryString) assert.ok(!asText.includes(queryString), 'failure must not contain the raw initData');
  assert.ok(!asText.includes(userRaw), 'failure must not contain the raw user payload');
  assert.ok(!asText.includes('LEAKMARK'), 'failure must not contain decoded user fields');
  return result;
}

// ---------------------------------------------------------------------------
// Documented defaults and the happy path
// ---------------------------------------------------------------------------

test('documents the freshness defaults without claiming a Telegram mandate', () => {
  assert.equal(DEFAULT_MAX_AGE_MS, 10 * 60 * 1000);
  assert.equal(DEFAULT_FUTURE_SKEW_MS, 60 * 1000);
  assert.ok(Array.isArray(FAILURE_REASONS));
  for (const reason of ['invalid_signature', 'stale_auth_date', 'duplicate_field', 'malformed_user']) {
    assert.ok(FAILURE_REASONS.includes(reason));
  }
});

test('valid initData with a test-only token verifies and returns only the user id', () => {
  const { queryString } = buildInitData({ userRaw: '{"id":424242,"first_name":"Test"}' });
  const result = verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS });

  assert.equal(result.ok, true);
  assert.deepEqual(result.user, { id: 424242 });
  assert.equal(result.authDate, new Date(NOW_SEC * 1000).toISOString());
  // Minimum verified fields only: the id and nothing else from the signed payload.
  assert.deepEqual(Object.keys(result.user), ['id']);
  assert.ok(!('first_name' in result.user));
  assert.ok(!('queryId' in result));
});

test('a fixed injected now (number) is accepted for deterministic tests', () => {
  const { queryString } = buildInitData();
  const result = verifyInitData(queryString, { botToken: TEST_TOKEN, now: NOW_MS });
  assert.equal(result.ok, true);
  assert.deepEqual(result.user, { id: 99 });
});

// ---------------------------------------------------------------------------
// Data-check-string construction (decoding and sorting)
// ---------------------------------------------------------------------------

test('percent-encoded values are decoded before the data-check string is built', () => {
  // The user JSON and a query id containing reserved characters arrive percent-encoded.
  const userRaw = '{"id":7,"first_name":"A B&C=D%E"}';
  const { queryString } = buildInitData({ userRaw, queryId: 'AAE+query/id?x=1&y=2' });

  // The reference signature is computed over the DECODED pairs; the module must reproduce it.
  const result = verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS });
  assert.equal(result.ok, true);
  assert.deepEqual(result.user, { id: 7 });
});

test('pairs are sorted by key before signing, whatever order they arrive in', () => {
  // Emitted in reverse alphabetical order on purpose.
  const decoded = [
    ['user', '{"id":11}'],
    ['query_id', 'AAE'],
    ['auth_date', String(NOW_SEC)]
  ];
  const hash = referenceHash(TEST_TOKEN, referenceDataCheckString(decoded));
  const queryString = [...decoded, ['hash', hash]]
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

  const result = verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS });
  assert.equal(result.ok, true);
  assert.deepEqual(result.user, { id: 11 });
});

test('a bare plus in a raw value decodes as a space, matching the official reference parsing', () => {
  // referenceDataCheckString operates on decoded values, so "a b" is what must be signed.
  const decoded = [
    ['query_id', 'a b'],
    ['user', '{"id":5}'],
    ['auth_date', String(NOW_SEC)]
  ];
  const hash = referenceHash(TEST_TOKEN, referenceDataCheckString(decoded));
  const queryString = `query_id=a+b&user=%7B%22id%22%3A5%7D&auth_date=${NOW_SEC}&hash=${hash}`;

  const result = verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS });
  assert.equal(result.ok, true);
  assert.deepEqual(result.user, { id: 5 });
});

test('values containing "=" survive the query-string split', () => {
  const { queryString } = buildInitData({ userRaw: '{"id":3,"note":"x=y&z"}', queryId: 'AAE=x=y' });
  const result = verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS });
  assert.equal(result.ok, true);
  assert.deepEqual(result.user, { id: 3 });
});

// ---------------------------------------------------------------------------
// Signature validation
// ---------------------------------------------------------------------------

test('tampered user data fails signature verification', () => {
  const original = buildInitData({ userRaw: '{"id":99,"first_name":"LEAKMARK"}' });
  // Replace the signed user payload after signing: the signature no longer matches.
  const tampered = original.queryString.replace(
    encodeURIComponent('{"id":99,"first_name":"LEAKMARK"}'),
    encodeURIComponent('{"id":99,"first_name":"TAMPERED"}')
  );
  assertSafeFailure(
    verifyInitData(tampered, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'invalid_signature',
    { hash: original.hash, queryString: original.queryString }
  );
});

test('tampered auth_date fails signature verification', () => {
  const original = buildInitData({ authDateSec: NOW_SEC });
  const tampered = original.queryString.replace(`auth_date=${NOW_SEC}`, `auth_date=${NOW_SEC + 1}`);
  assertSafeFailure(
    verifyInitData(tampered, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'invalid_signature',
    { hash: original.hash, queryString: original.queryString }
  );
});

test('a signature computed with the wrong bot token is rejected', () => {
  const { queryString, hash } = buildInitData({ token: WRONG_TOKEN });
  assertSafeFailure(
    verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'invalid_signature',
    { hash, queryString }
  );
});

test('a well-formed 64-hex hash that does not match is rejected as invalid_signature', () => {
  const { queryString, hash } = buildInitData({ hashOverride: 'a'.repeat(64) });
  assertSafeFailure(
    verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'invalid_signature',
    { hash, queryString }
  );
});

test('an uppercase-hex correct hash still verifies (byte comparison, case-insensitive)', () => {
  const { queryString, hash } = buildInitData();
  const upper = queryString.replace(`hash=${hash}`, `hash=${hash.toUpperCase()}`);
  const result = verifyInitData(upper, { botToken: TEST_TOKEN, now: () => NOW_MS });
  assert.equal(result.ok, true);
  assert.deepEqual(result.user, { id: 99 });
});

// ---------------------------------------------------------------------------
// Missing token, missing hash, malformed input
// ---------------------------------------------------------------------------

test('missing or empty bot token fails closed with token_missing', () => {
  const { queryString, hash } = buildInitData();
  for (const botToken of [undefined, null, '', '   ', 42, {}]) {
    assertSafeFailure(
      verifyInitData(queryString, { botToken, now: () => NOW_MS }),
      'token_missing',
      { hash, queryString }
    );
  }
});

test('missing initData fails closed with init_data_missing', () => {
  for (const raw of [undefined, null, '', '   ', 42, {}, []]) {
    assertSafeFailure(
      verifyInitData(raw, { botToken: TEST_TOKEN, now: () => NOW_MS }),
      'init_data_missing'
    );
  }
});

test('missing hash fails closed with hash_missing', () => {
  const { queryString } = buildInitData();
  const withoutHash = queryString.split('&hash=')[0];
  assertSafeFailure(
    verifyInitData(withoutHash, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'hash_missing',
    { queryString: withoutHash }
  );
});

test('malformed query strings fail closed with malformed_init_data', () => {
  const cases = [
    'not-a-query-string',
    '&&&',
    'user%ZZ=1&hash=abc',
    '=only-value&hash=abc',
    'novalue&hash=abc',
    'user=%E0%A4%A&hash=abc'
  ];
  for (const raw of cases) {
    assertSafeFailure(
      verifyInitData(raw, { botToken: TEST_TOKEN, now: () => NOW_MS }),
      'malformed_init_data',
      { queryString: raw }
    );
  }
});

test('oversized initData is rejected before any parsing work', () => {
  const huge = ('a=' + 'x'.repeat(20_000));
  assertSafeFailure(
    verifyInitData(huge, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'malformed_init_data'
  );
});

// ---------------------------------------------------------------------------
// Duplicate / ambiguous security-critical fields
// ---------------------------------------------------------------------------

test('duplicate hash is rejected outright, even when one interpretation matches', () => {
  const { queryString, hash } = buildInitData();
  // The second hash is the exact correct value, so a lenient parser that keeps the last (or
  // first) value would verify. The module must refuse the ambiguity instead of guessing.
  const duplicate = `${queryString}&hash=${encodeURIComponent(hash)}`;
  assertSafeFailure(
    verifyInitData(duplicate, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'duplicate_field',
    { hash, queryString }
  );
});

test('duplicate auth_date is rejected outright', () => {
  const { queryString, hash } = buildInitData();
  const duplicate = queryString.replace(
    `auth_date=${NOW_SEC}`,
    `auth_date=${NOW_SEC}&auth_date=${NOW_SEC}`
  );
  assertSafeFailure(
    verifyInitData(duplicate, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'duplicate_field',
    { hash, queryString }
  );
});

test('duplicate user is rejected outright', () => {
  const { queryString, hash } = buildInitData();
  const encodedUser = encodeURIComponent(MARKER_RAW_USER);
  const duplicate = queryString.replace(
    `user=${encodedUser}`,
    `user=${encodedUser}&user=${encodeURIComponent('{"id":1}')}`
  );
  assertSafeFailure(
    verifyInitData(duplicate, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'duplicate_field',
    { hash, queryString }
  );
});

test('duplicate query_id is rejected as ambiguous', () => {
  const { queryString, hash } = buildInitData();
  const duplicate = queryString.replace(
    'query_id=AAE-test-query-id',
    'query_id=AAE-test-query-id&query_id=other'
  );
  assertSafeFailure(
    verifyInitData(duplicate, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'duplicate_field',
    { hash, queryString }
  );
});

// ---------------------------------------------------------------------------
// auth_date validation
// ---------------------------------------------------------------------------

test('invalid auth_date values fail closed with malformed_auth_date', () => {
  const cases = ['0', '-5', '1.5', 'abc', '12345678901234567890', '+100', ''];
  for (const authDate of cases) {
    const { queryString, hash } = buildInitData({ authDateSec: authDate });
    assertSafeFailure(
      verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS }),
      'malformed_auth_date',
      { hash, queryString }
    );
  }
});

test('missing auth_date fails closed with auth_date_missing', () => {
  const { queryString, hash } = buildInitData({ omit: ['auth_date'] });
  assertSafeFailure(
    verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'auth_date_missing',
    { hash, queryString }
  );
});

test('stale auth_date fails closed with stale_auth_date (default 10-minute window)', () => {
  const staleSec = NOW_SEC - Math.floor(DEFAULT_MAX_AGE_MS / 1000) - 10;
  const { queryString, hash } = buildInitData({ authDateSec: staleSec });
  assertSafeFailure(
    verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'stale_auth_date',
    { hash, queryString }
  );
});

test('maxAgeMs is configurable and respected', () => {
  const { queryString } = buildInitData({ authDateSec: NOW_SEC - 30 });
  assert.equal(
    verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS, maxAgeMs: 60_000 }).ok,
    true
  );
  assertSafeFailure(
    verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS, maxAgeMs: 10_000 }),
    'stale_auth_date'
  );
});

test('auth_date far in the future fails closed with future_auth_date', () => {
  const { queryString, hash } = buildInitData({ authDateSec: NOW_SEC + 3_600 });
  assertSafeFailure(
    verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'future_auth_date',
    { hash, queryString }
  );
});

test('the documented clock-skew allowance accepts a slightly future auth_date and is configurable', () => {
  const withinSkew = buildInitData({ authDateSec: NOW_SEC + Math.floor(DEFAULT_FUTURE_SKEW_MS / 1000) - 5 });
  assert.equal(
    verifyInitData(withinSkew.queryString, { botToken: TEST_TOKEN, now: () => NOW_MS }).ok,
    true
  );

  const beyond = buildInitData({ authDateSec: NOW_SEC + 30 });
  assert.equal(
    verifyInitData(beyond.queryString, { botToken: TEST_TOKEN, now: () => NOW_MS, futureSkewMs: 60_000 }).ok,
    true
  );
  assertSafeFailure(
    verifyInitData(beyond.queryString, { botToken: TEST_TOKEN, now: () => NOW_MS, futureSkewMs: 5_000 }),
    'future_auth_date'
  );
});

test('a non-finite injected clock fails closed with invalid_verification_time', () => {
  const { queryString, hash } = buildInitData();
  assertSafeFailure(
    verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NaN }),
    'invalid_verification_time',
    { hash, queryString }
  );
});

// ---------------------------------------------------------------------------
// Malformed signed user JSON
// ---------------------------------------------------------------------------

test('malformed signed user payloads fail closed with malformed_user', () => {
  const cases = [
    'not-json',
    '{"id":',
    '[]',
    'null',
    '"just-a-string"',
    '{"first_name":"no-id"}',
    '{"id":"123"}',
    '{"id":-1}',
    '{"id":0}',
    '{"id":1.5}',
    '{"id":1e20}'
  ];
  for (const userRaw of cases) {
    const { queryString, hash } = buildInitData({ userRaw });
    assertSafeFailure(
      verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS }),
      'malformed_user',
      { hash, queryString, userRaw }
    );
  }
});

test('an oversized signed user payload fails closed with malformed_user', () => {
  const userRaw = `{"id":1,"pad":"${'x'.repeat(5_000)}"}`;
  const { queryString, hash } = buildInitData({ userRaw });
  assertSafeFailure(
    verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'malformed_user',
    { hash, queryString }
  );
});

test('missing user fails closed with user_missing', () => {
  const { queryString, hash } = buildInitData({ omit: ['user'] });
  assertSafeFailure(
    verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'user_missing',
    { hash, queryString }
  );
});

// ---------------------------------------------------------------------------
// Comparison safety, leakage, logging and module purity
// ---------------------------------------------------------------------------

test('hash format and length are validated before crypto.timingSafeEqual runs', () => {
  const { queryString, hash } = buildInitData();
  const malformedHashes = ['abc', 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), '', hash.slice(0, -1) + 'z'];

  for (const bad of malformedHashes) {
    const tampered = queryString.replace(`hash=${hash}`, `hash=${encodeURIComponent(bad)}`);
    // crypto.timingSafeEqual THROWS on a length mismatch, so a malformed hash must be stopped
    // by format/length validation first and surface as a safe failure result instead.
    const result = verifyInitData(tampered, { botToken: TEST_TOKEN, now: () => NOW_MS });
    assertSafeFailure(result, 'malformed_hash', { hash, queryString });
  }

  // A well-formed wrong hash is a signature failure, not a format failure.
  const wrongButWellFormed = queryString.replace(`hash=${hash}`, `hash=${'b'.repeat(64)}`);
  assertSafeFailure(
    verifyInitData(wrongButWellFormed, { botToken: TEST_TOKEN, now: () => NOW_MS }),
    'invalid_signature',
    { queryString }
  );
});

test('failures never throw and never leak the token, hash, initData or user payload', () => {
  const { queryString, hash } = buildInitData();
  const adversarial = [
    queryString.replace(`hash=${hash}`, `hash=${hash.slice(1)}`),
    'user=%7B%22id%22%3A99%7D&user=x&hash=abc',
    'garbage',
    'a'.repeat(20_000),
    queryString + '&extra=1'
  ];
  for (const raw of adversarial) {
    let result;
    assert.doesNotThrow(() => {
      result = verifyInitData(raw, { botToken: TEST_TOKEN, now: () => NOW_MS });
    });
    assertSafeFailure(result, result.reason, { hash, queryString });
    assert.ok(!('user' in result));
  }

  // Even the success result exposes no token, no hash and no raw payload.
  const good = verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS });
  const goodText = JSON.stringify(good);
  assert.ok(!goodText.includes(TEST_TOKEN));
  assert.ok(!goodText.includes(hash));
  assert.ok(!goodText.includes('LEAKMARK'));
  assert.ok(!goodText.includes(queryString));
});

test('the module logs nothing at all', () => {
  const calls = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level];
    console[level] = (...args) => { calls.push(level); void args; };
    try {
      const { queryString } = buildInitData();
      verifyInitData(queryString, { botToken: TEST_TOKEN, now: () => NOW_MS });
      verifyInitData('garbage', { botToken: TEST_TOKEN, now: () => NOW_MS });
    } finally {
      console[level] = original;
    }
  }
  assert.deepEqual(calls, []);
});

test('a user id is returned only after complete validation succeeds', () => {
  const good = buildInitData({ userRaw: '{"id":424242}' });
  const okResult = verifyInitData(good.queryString, { botToken: TEST_TOKEN, now: () => NOW_MS });
  assert.deepEqual(okResult.user, { id: 424242 });

  // A stale payload with a VALID signature must not return a user id.
  const stale = buildInitData({ userRaw: '{"id":424242}', authDateSec: NOW_SEC - 86_400 });
  const staleResult = verifyInitData(stale.queryString, { botToken: TEST_TOKEN, now: () => NOW_MS });
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.reason, 'stale_auth_date');
  assert.ok(!('user' in staleResult));
});

test('the module is pure: node:crypto only, no network, database or express imports', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'backend', 'telegram', 'miniapp-auth.js'),
    'utf8'
  );
  const requires = [...source.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
  assert.deepEqual(requires, ['node:crypto']);
  assert.ok(!/fetch\s*\(/.test(source), 'the module must not perform network requests');
});
