/**
 * Telegram Mini App `initData` validation (Phase 5, component 2).
 *
 * Pure, dependency-free verification of the launch data a Telegram Mini App sends to a backend,
 * implementing Telegram's official algorithm exactly — no variant, no shortcut:
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 *
 * The algorithm, in full:
 *   1. `initData` is a query string of percent-encoded `key=value` pairs joined by `&`.
 *   2. The data-check string is built from the *decoded* pairs, excluding `hash`, sorted by key,
 *      formatted as `key=value` and joined with a line feed (`\n`).
 *   3. The secret key is `HMAC_SHA256(key = "WebAppData", message = <bot token>)`.
 *   4. The expected hash is `HMAC_SHA256(key = <secret key>, message = <data-check string>)` in
 *      hex, compared to the supplied `hash` with `crypto.timingSafeEqual`.
 *
 * Trust model:
 *   - Only the *signed* fields of `initData` carry identity. `initDataUnsafe`, a query parameter,
 *     a header or any other client-supplied claim is never consulted. A user id is returned only
 *     after the signature AND the freshness check AND the user-payload parse all succeed.
 *   - Every failure returns `{ ok: false, reason, message }` with a machine-readable reason and a
 *     static message. Failure results and thrown errors never contain the bot token, the supplied
 *     hash, the raw `initData` string, the decoded values or the raw user payload. This module
 *     never logs anything at all.
 *
 * Fail-closed rules (all produce a safe failure result, never a guess):
 *   - missing bot token, missing or non-string `initData`, missing `hash`;
 *   - a malformed query string: an empty segment, a segment without `=`, an empty key, invalid
 *     percent-encoding, or an input above the size bound;
 *   - any duplicate field. Duplicate `hash`, `auth_date` or `user` are ambiguous
 *     security-critical fields and are rejected outright — even when one interpretation of the
 *     input would produce a matching signature, accepting it would mean guessing which value the
 *     signer signed. Duplicates of any other field are rejected for the same reason.
 *   - a `hash` that is not exactly 64 hex characters (format and length are validated *before*
 *     `crypto.timingSafeEqual`, which throws on a length mismatch);
 *   - a signature mismatch;
 *   - an `auth_date` that is missing, not a positive integer, older than `maxAgeMs`, or further
 *     in the future than the small clock-skew allowance `futureSkewMs`;
 *   - a `user` field that is missing, not a JSON object, oversized, or without a numeric
 *     positive-integer `id`.
 *
 * Freshness windows are this application's policy, not a Telegram mandate: Telegram requires the
 * `auth_date` to be checked but prescribes no specific maximum age. The defaults here are
 * `DEFAULT_MAX_AGE_MS` (10 minutes) and `DEFAULT_FUTURE_SKEW_MS` (60 seconds), both overridable
 * per call.
 *
 * This module is deliberately pure: no network access, no polling, no database, no Express route,
 * no session or cookie issuance, no operator credential and no elevated permission of any kind.
 * Verification is a precondition only; authorization decisions belong to the caller.
 */
const crypto = require('node:crypto');

/** Documented default freshness window. This is our choice, not a Telegram requirement. */
const DEFAULT_MAX_AGE_MS = 10 * 60 * 1_000;

/** Documented default clock-skew allowance for an `auth_date` slightly in the future. */
const DEFAULT_FUTURE_SKEW_MS = 60 * 1_000;

/** A valid Telegram `hash` is exactly 64 hex characters (32 bytes). */
const HASH_PATTERN = /^[0-9a-fA-F]{64}$/;

/** `auth_date` is whole seconds since the epoch: digits only, positive, no sign or fraction. */
const AUTH_DATE_PATTERN = /^[0-9]+$/;

/** Bounded input sizes so a hostile caller cannot turn verification into unbounded work. */
const MAX_INIT_DATA_LENGTH = 16_384;
const MAX_USER_FIELD_LENGTH = 4_096;

const FAILURE_MESSAGES = Object.freeze({
  token_missing: 'Verification is unavailable: no bot token is configured on this server.',
  init_data_missing: 'The Mini App launch data is missing and cannot be verified.',
  malformed_init_data: 'The Mini App launch data is malformed and cannot be verified.',
  duplicate_field: 'The Mini App launch data is ambiguous and cannot be verified.',
  hash_missing: 'The Mini App launch data is missing its signature and cannot be verified.',
  malformed_hash: 'The Mini App launch data carries a malformed signature and cannot be verified.',
  invalid_signature: 'The Mini App launch data failed signature verification.',
  auth_date_missing: 'The Mini App launch data is missing its timestamp and cannot be verified.',
  malformed_auth_date: 'The Mini App launch data carries a malformed timestamp and cannot be verified.',
  stale_auth_date: 'The Mini App launch data has expired and cannot be verified.',
  future_auth_date: 'The Mini App launch data is dated in the future and cannot be verified.',
  invalid_verification_time: 'Freshness cannot be verified: the server clock reading is unusable.',
  user_missing: 'The Mini App launch data carries no user identity and cannot be verified.',
  malformed_user: 'The Mini App launch data carries a malformed user identity and cannot be verified.'
});

/** The complete, frozen set of machine-readable failure reasons. */
const FAILURE_REASONS = Object.freeze(Object.keys(FAILURE_MESSAGES));

/** Builds a failure result from the frozen reason table. No input value is ever echoed. */
function failure(reason) {
  return { ok: false, reason, message: FAILURE_MESSAGES[reason] };
}

/**
 * Percent-decodes one query-string component with `+` treated as a space, which is exactly what
 * the official reference implementations do (`urlparse.parse_qs` in the Python example,
 * `parse_str` in the PHP example). Throws `URIError` on invalid percent-encoding; the caller
 * converts that into a fail-closed result.
 */
function decodeComponent(raw) {
  return decodeURIComponent(raw.replace(/\+/g, '%20'));
}

/**
 * Parses the raw query string into decoded fields.
 * Fails closed on every malformed or ambiguous shape; returns `{ ok: true, fields: Map }`
 * only for a clean set of distinct `key=value` pairs.
 */
function parseInitData(rawInitData) {
  if (typeof rawInitData !== 'string' || !rawInitData.trim()) {
    return failure('init_data_missing');
  }
  if (rawInitData.length > MAX_INIT_DATA_LENGTH) {
    return failure('malformed_init_data');
  }

  const fields = new Map();
  for (const segment of rawInitData.split('&')) {
    // A trailing/empty segment or a segment without '=' has no unambiguous key/value reading.
    const separator = segment.indexOf('=');
    if (separator <= 0) return failure('malformed_init_data');

    let key;
    let value;
    try {
      key = decodeComponent(segment.slice(0, separator));
      value = decodeComponent(segment.slice(separator + 1));
    } catch {
      return failure('malformed_init_data');
    }
    if (!key) return failure('malformed_init_data');
    // Any duplicate key is ambiguous (which value did the signer sign?), and for hash /
    // auth_date / user that ambiguity is security-critical. Reject rather than pick.
    if (fields.has(key)) return failure('duplicate_field');
    fields.set(key, value);
  }
  return { ok: true, fields };
}

/**
 * Builds the official data-check string: decoded pairs, `hash` excluded, sorted by key,
 * `key=value` joined with `\n`.
 */
function buildDataCheckString(fields) {
  return [...fields.entries()]
    .filter(([key]) => key !== 'hash')
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

/** Official secret derivation: HMAC-SHA-256 with key "WebAppData" over the bot token. */
function computeExpectedHash(botToken, dataCheckString) {
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  return crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
}

/** Accepts an injected clock (a function or a fixed epoch-ms number) for deterministic tests. */
function resolveNowMs(now) {
  if (typeof now === 'function') return Number(now());
  if (typeof now === 'number') return Number(now);
  return Number(Date.now());
}

/**
 * Verifies Mini App `initData` end to end and returns a fail-closed result.
 *
 *   verifyInitData(rawInitData, {
 *     botToken,             // required: the server-side bot token (never returned or logged)
 *     now,                  // optional: () => epoch-ms, or a fixed epoch-ms number
 *     maxAgeMs,             // optional: freshness window (default DEFAULT_MAX_AGE_MS)
 *     futureSkewMs          // optional: clock-skew allowance (default DEFAULT_FUTURE_SKEW_MS)
 *   })
 *
 * Success:  { ok: true, user: { id }, authDate: '<ISO-8601>' }
 *           `user` deliberately carries the verified numeric id and nothing else; more verified
 *           fields may be added here when a consumer genuinely needs them.
 * Failure:  { ok: false, reason, message } with `reason` one of FAILURE_REASONS.
 *
 * Never throws for any input, and never emits secret material in a result, a message or a log.
 */
function verifyInitData(rawInitData, options = {}) {
  const botToken = typeof options.botToken === 'string' ? options.botToken : '';
  if (!botToken.trim()) return failure('token_missing');

  const parsed = parseInitData(rawInitData);
  if (!parsed.ok) return parsed;
  const fields = parsed.fields;

  // 1. Signature: format and length first, then the constant-time comparison.
  if (!fields.has('hash')) return failure('hash_missing');
  const providedHash = fields.get('hash');
  if (!HASH_PATTERN.test(providedHash)) return failure('malformed_hash');

  const expectedHash = computeExpectedHash(botToken, buildDataCheckString(fields));
  const providedBytes = Buffer.from(providedHash.toLowerCase(), 'hex');
  const expectedBytes = Buffer.from(expectedHash, 'hex');
  // crypto.timingSafeEqual throws on a length mismatch, so the 64-hex-char format check above
  // plus this explicit guard are what make the comparison safe. The comparison itself is
  // constant-time.
  const lengthMatches = providedBytes.length === expectedBytes.length;
  const signatureMatches = lengthMatches && crypto.timingSafeEqual(providedBytes, expectedBytes);
  if (!signatureMatches) return failure('invalid_signature');

  // 2. Freshness: only reached for data whose integrity just verified.
  if (!fields.has('auth_date')) return failure('auth_date_missing');
  const rawAuthDate = fields.get('auth_date');
  if (!AUTH_DATE_PATTERN.test(rawAuthDate)) return failure('malformed_auth_date');
  const authDateSeconds = Number(rawAuthDate);
  if (!Number.isSafeInteger(authDateSeconds) || authDateSeconds <= 0) return failure('malformed_auth_date');
  const authDateMs = authDateSeconds * 1000;

  const nowMs = resolveNowMs(options.now);
  if (!Number.isFinite(nowMs)) return failure('invalid_verification_time');

  const maxAgeMs = Number.isFinite(Number(options.maxAgeMs)) && Number(options.maxAgeMs) >= 0
    ? Number(options.maxAgeMs)
    : DEFAULT_MAX_AGE_MS;
  const futureSkewMs = Number.isFinite(Number(options.futureSkewMs)) && Number(options.futureSkewMs) >= 0
    ? Number(options.futureSkewMs)
    : DEFAULT_FUTURE_SKEW_MS;

  if (nowMs - authDateMs > maxAgeMs) return failure('stale_auth_date');
  if (authDateMs - nowMs > futureSkewMs) return failure('future_auth_date');

  // 3. Identity: parsed only from the signed `user` field, and only the verified id is exposed.
  if (!fields.has('user')) return failure('user_missing');
  const rawUser = fields.get('user');
  if (!rawUser || rawUser.length > MAX_USER_FIELD_LENGTH) return failure('malformed_user');

  let user = null;
  try {
    user = JSON.parse(rawUser);
  } catch {
    return failure('malformed_user');
  }
  if (!user || typeof user !== 'object' || Array.isArray(user)) return failure('malformed_user');
  const id = user.id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return failure('malformed_user');

  return {
    ok: true,
    user: { id },
    authDate: new Date(authDateMs).toISOString()
  };
}

module.exports = {
  DEFAULT_MAX_AGE_MS,
  DEFAULT_FUTURE_SKEW_MS,
  FAILURE_REASONS,
  // Exported so callers (the session-exchange route) can reject oversized input early with the
  // same bound this module enforces, without duplicating the constant.
  MAX_INIT_DATA_LENGTH,
  verifyInitData
};
