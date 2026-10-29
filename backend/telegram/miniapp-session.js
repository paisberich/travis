/**
 * Read-only Telegram Mini App sessions (Phase 5, component 2).
 *
 * A Mini App session is a deliberately separate, deliberately weaker credential than the operator
 * session in `backend/auth/sessions.js`:
 *
 *   - it is issued only after `verifyInitData` (backend/telegram/miniapp-auth.js) has validated
 *     Telegram's signature and freshness AND the verified Telegram user id matches the configured
 *     operator allowlist;
 *   - it is a cryptographically random opaque bearer token returned to the client exactly once,
 *     and only its SHA-256 digest is persisted, so a database read cannot replay a live session;
 *   - it is short-lived (bounded, configurable) and read-only. It is NEVER operator authority: it
 *     cannot satisfy `requireOperator`, the `x-tryn-control-token` check, a browser operator
 *     session or the CSRF contract, and this module cannot issue any of those;
 *   - the session table stores no secret of any kind: no bot token, no raw initData, no raw
 *     bearer token, no user payload. Just the digest, the verified numeric user id and
 *     timestamps.
 *
 * Persistence follows the `operator_sessions` conventions: `expires_at` is always explicit, an
 * expired row is rejected and pruned, a revoked row can never verify, and every failure is a
 * machine-readable code with no credential material.
 */
const crypto = require('node:crypto');

/** Documented default Mini App session lifetime: 15 minutes. */
const DEFAULT_MINIAPP_SESSION_TTL_MS = 15 * 60 * 1_000;

/** Bounds for the configurable lifetime (TRYN_MINIAPP_SESSION_TTL_MS). */
const MIN_MINIAPP_SESSION_TTL_MS = 60_000;
const MAX_MINIAPP_SESSION_TTL_MS = 8 * 60 * 60 * 1_000;

/** 32 random bytes, hex-encoded: 256 bits of entropy in a 64-character opaque token. */
const TOKEN_BYTES = 32;

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function boundedTtl(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_MINIAPP_SESSION_TTL_MS;
  return Math.max(MIN_MINIAPP_SESSION_TTL_MS, Math.min(MAX_MINIAPP_SESSION_TTL_MS, Math.floor(parsed)));
}

/**
 * Validates the configured operator allowlist for identity matching.
 *
 * Every entry must be a canonical integer string (Telegram ids are integers). A missing list or a
 * single malformed entry makes the whole configuration unusable, so it fails closed with
 * `{ ok: false }` and the caller refuses to issue sessions. Valid entries are returned as safe
 * integers; this function never guesses what a malformed entry "probably" meant.
 */
function normalizeOperatorIds(values) {
  if (!Array.isArray(values) || values.length === 0) return { ok: false, ids: [] };
  const ids = [];
  for (const value of values) {
    const text = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
    if (!/^-?[0-9]+$/.test(text)) return { ok: false, ids: [] };
    const id = Number(text);
    if (!Number.isSafeInteger(id)) return { ok: false, ids: [] };
    ids.push(id);
  }
  return { ok: true, ids: [...new Set(ids)] };
}

/**
 * Creates the Mini App session store over the shared SQLite connection.
 *
 * `issue()` mints one opaque token and persists only its digest; `verify()` resolves a presented
 * token to its session or fails closed; `revoke()` and `pruneExpired()` keep the table bounded.
 * `now` is injectable so expiry is testable without sleeping.
 */
function createMiniAppSessionStore({ db, now = Date.now, ttlMs = DEFAULT_MINIAPP_SESSION_TTL_MS } = {}) {
  if (!db) throw new Error('A database connection is required for Mini App sessions.');

  const sessionTtlMs = boundedTtl(ttlMs);

  const insertSession = db.prepare(`
    INSERT INTO miniapp_sessions (token_hash, telegram_user_id, created_at, expires_at, last_seen_at)
    VALUES (@tokenHash, @telegramUserId, @createdAt, @expiresAt, @lastSeenAt)
  `);
  const selectByHash = db.prepare(`
    SELECT id, telegram_user_id AS telegramUserId, created_at AS createdAt,
      expires_at AS expiresAt, revoked_at AS revokedAt
    FROM miniapp_sessions WHERE token_hash = ?
  `);
  const touchSession = db.prepare('UPDATE miniapp_sessions SET last_seen_at = ? WHERE id = ?');
  const revokeSession = db.prepare('UPDATE miniapp_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL');
  const deleteExpired = db.prepare(
    'DELETE FROM miniapp_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)'
  );

  /**
   * Issues one read-only session for an already-verified Telegram user id.
   * The raw token is returned exactly once and never persisted or logged.
   */
  function issue({ userId, at = now() } = {}) {
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return { ok: false, reason: 'invalid_user' };
    }
    pruneExpired({ at });

    const value = crypto.randomBytes(TOKEN_BYTES).toString('hex');
    const createdAt = new Date(at).toISOString();
    const expiresAt = new Date(at + sessionTtlMs).toISOString();
    insertSession.run({
      tokenHash: sha256(value),
      telegramUserId: userId,
      createdAt,
      expiresAt,
      lastSeenAt: createdAt
    });
    return { ok: true, token: value, expiresAt, ttlMs: sessionTtlMs, readOnly: true };
  }

  /** Resolves a presented token to a live session, or fails closed with a machine-readable code. */
  function verify(token, { at = now() } = {}) {
    if (typeof token !== 'string' || !token) return { ok: false, code: 'no_session' };

    let row;
    try {
      row = selectByHash.get(sha256(token));
    } catch (error) {
      return { ok: false, code: 'session_store_unavailable', stateError: error.message };
    }
    if (!row) return { ok: false, code: 'unknown_session' };
    if (row.revokedAt) return { ok: false, code: 'revoked_session' };

    const expiresAt = Date.parse(row.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= at) {
      revokeSession.run(new Date(at).toISOString(), row.id);
      return { ok: false, code: 'expired_session' };
    }

    touchSession.run(new Date(at).toISOString(), row.id);
    return {
      ok: true,
      session: {
        id: row.id,
        userId: row.telegramUserId,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt,
        readOnly: true
      }
    };
  }

  /** Revokes one session by token value. Returns whether a live session was actually revoked. */
  function revoke(token, { at = now() } = {}) {
    if (typeof token !== 'string' || !token) return false;
    const row = selectByHash.get(sha256(token));
    if (!row) return false;
    const result = revokeSession.run(new Date(at).toISOString(), row.id);
    return result.changes === 1;
  }

  /** Bounded cleanup of expired and long-revoked rows. */
  function pruneExpired({ at = now() } = {}) {
    const atIso = new Date(at).toISOString();
    const result = deleteExpired.run(atIso, new Date(at - 24 * 60 * 60 * 1_000).toISOString());
    return result.changes;
  }

  /** Non-secret store description. Never contains a token, digest or user id. */
  function getState() {
    return { ttlMs: sessionTtlMs, readOnly: true, tokenStorage: 'sha256-digest-only' };
  }

  return { issue, verify, revoke, pruneExpired, getState, ttlMs: sessionTtlMs };
}

module.exports = {
  DEFAULT_MINIAPP_SESSION_TTL_MS,
  MIN_MINIAPP_SESSION_TTL_MS,
  MAX_MINIAPP_SESSION_TTL_MS,
  normalizeOperatorIds,
  createMiniAppSessionStore
};
