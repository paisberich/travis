/**
 * Operator browser sessions (Phase 4, component 1).
 *
 * The control credential (`TRYN_CONTROL_TOKEN`) is a server-side secret and must never reach the
 * browser: not in JavaScript, HTML, CSS, a configuration file, an API response, a log or a commit.
 * A browser therefore cannot be trusted with it, and hiding a button is not authorization.
 *
 * The smallest secure browser-compatible mechanism is a server-managed session:
 *
 * 1. The operator types the control credential once into the UI. It travels in a request body to
 *    `POST /api/auth/session`, is compared server-side in constant time, and is never stored by the
 *    frontend.
 * 2. The server answers with an opaque, high-entropy session value in an `HttpOnly` + `SameSite`
 *    cookie. JavaScript cannot read it, so a cross-site script cannot exfiltrate it.
 * 3. Only a SHA-256 digest of the session value and of the matching CSRF value is persisted, so
 *    reading the database does not yield a replayable session.
 * 4. State-changing requests authenticated by cookie must also send the CSRF value in a header,
 *    which defends against cross-site request forgery on top of `SameSite=Strict`.
 *
 * There is no default password and no fallback credential: sessions can only be created from the
 * operator credential the operator already owns, and no session can exist while that credential is
 * unconfigured.
 */
const crypto = require('node:crypto');

const SESSION_COOKIE = 'tryn_session';
const CSRF_HEADER = 'x-tryn-csrf';
const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60 * 1_000;
const DEFAULT_MAX_LOGIN_ATTEMPTS = 10;
const DEFAULT_LOGIN_WINDOW_MS = 5 * 60 * 1_000;
const MIN_SESSION_TTL_MS = 60_000;
const MAX_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

/** Constant-time string comparison that refuses a length mismatch without throwing. */
function constantTimeEquals(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) return false;
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  if (providedBuffer.length !== expectedBuffer.length) return false;
  return crypto.timingSafeEqual(providedBuffer, expectedBuffer);
}

function bounded(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.floor(parsed)));
}

/**
 * Bounded, queue-free throttle for failed credential attempts.
 * State is per process and in memory, so it bounds one instance rather than a fleet.
 */
function createLoginLimiter({ maxAttempts = DEFAULT_MAX_LOGIN_ATTEMPTS, windowMs = DEFAULT_LOGIN_WINDOW_MS, now = Date.now } = {}) {
  let failures = [];

  function prune(at) {
    failures = failures.filter((attempt) => at - attempt < windowMs);
  }

  return {
    check(at = now()) {
      prune(at);
      if (failures.length < maxAttempts) return { allowed: true, retryAfterMs: 0 };
      const oldest = failures[0];
      return { allowed: false, retryAfterMs: Math.max(0, windowMs - (at - oldest)) };
    },
    recordFailure(at = now()) {
      prune(at);
      failures.push(at);
    },
    reset() {
      failures = [];
    },
    getState(at = now()) {
      prune(at);
      return { failures: failures.length, maxAttempts, windowMs };
    }
  };
}

function createSessionManager({
  db,
  operatorToken = '',
  ttlMs = DEFAULT_SESSION_TTL_MS,
  maxLoginAttempts = DEFAULT_MAX_LOGIN_ATTEMPTS,
  loginWindowMs = DEFAULT_LOGIN_WINDOW_MS,
  now = Date.now
} = {}) {
  if (!db) throw new Error('A database connection is required for operator sessions.');

  const sessionTtlMs = bounded(ttlMs, DEFAULT_SESSION_TTL_MS, MIN_SESSION_TTL_MS, MAX_SESSION_TTL_MS);
  const limiter = createLoginLimiter({
    maxAttempts: bounded(maxLoginAttempts, DEFAULT_MAX_LOGIN_ATTEMPTS, 1, 1_000),
    windowMs: bounded(loginWindowMs, DEFAULT_LOGIN_WINDOW_MS, 1_000, 60 * 60 * 1_000),
    now
  });

  const selectByHash = db.prepare(`
    SELECT id, csrf_hash AS csrfHash, created_at AS createdAt, expires_at AS expiresAt, revoked_at AS revokedAt
    FROM operator_sessions WHERE token_hash = ?
  `);
  const insertSession = db.prepare(`
    INSERT INTO operator_sessions (token_hash, csrf_hash, created_at, expires_at, last_seen_at)
    VALUES (@tokenHash, @csrfHash, @createdAt, @expiresAt, @lastSeenAt)
  `);
  const touchSession = db.prepare('UPDATE operator_sessions SET last_seen_at = ? WHERE id = ?');
  const revokeSession = db.prepare('UPDATE operator_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL');
  const deleteExpired = db.prepare('DELETE FROM operator_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)');
  const selectCredentialFingerprint = db.prepare("SELECT value FROM system_metadata WHERE key = 'operator_credential_fingerprint'");
  const saveCredentialFingerprint = db.prepare(`
    INSERT INTO system_metadata (key, value, updated_at)
    VALUES ('operator_credential_fingerprint', ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `);
  const currentCredentialFingerprint = sha256(operatorToken);
  const storedCredentialFingerprint = selectCredentialFingerprint.get()?.value;
  if (storedCredentialFingerprint !== currentCredentialFingerprint) {
    const invalidate = db.transaction(() => {
      db.prepare('UPDATE operator_sessions SET revoked_at = ? WHERE revoked_at IS NULL')
        .run(new Date(now()).toISOString());
      saveCredentialFingerprint.run(currentCredentialFingerprint);
    });
    invalidate();
  }

  function getState() {
    return { enabled: Boolean(operatorToken), ttlMs: sessionTtlMs, limiter: limiter.getState() };
  }

  /**
   * Exchanges the operator credential for a session.
   * Never returns the credential, and never echoes it anywhere.
   */
  function login({ token, at = now() } = {}) {
    if (!operatorToken) {
      return { ok: false, code: 'control_disabled', message: 'Operator sessions are disabled until TRYN_CONTROL_TOKEN is configured server-side.' };
    }
    const gate = limiter.check(at);
    if (!gate.allowed) {
      return { ok: false, code: 'too_many_attempts', retryAfterMs: gate.retryAfterMs, message: 'Too many failed credential attempts. Try again later.' };
    }
    if (!constantTimeEquals(token, operatorToken)) {
      limiter.recordFailure(at);
      return { ok: false, code: 'unauthorized', message: 'A valid operator control token is required.' };
    }

    limiter.reset();
    const value = crypto.randomBytes(32).toString('hex');
    const csrfToken = crypto.randomBytes(32).toString('hex');
    const createdAt = new Date(at).toISOString();
    const expiresAt = new Date(at + sessionTtlMs).toISOString();
    insertSession.run({
      tokenHash: sha256(value),
      csrfHash: sha256(csrfToken),
      createdAt,
      expiresAt,
      lastSeenAt: createdAt
    });

    return {
      ok: true,
      cookieValue: value,
      csrfToken,
      expiresAt,
      ttlMs: sessionTtlMs,
      session: { expiresAt }
    };
  }

  /** Resolves a cookie value to a live session, pruning it when it is expired or revoked. */
  function verify(cookieValue, { at = now() } = {}) {
    if (typeof cookieValue !== 'string' || !cookieValue) return { ok: false, code: 'no_session' };

    let row;
    try {
      row = selectByHash.get(sha256(cookieValue));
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
    return { ok: true, session: { id: row.id, csrfHash: row.csrfHash, expiresAt: row.expiresAt, createdAt: row.createdAt } };
  }

  /** CSRF check for cookie-authenticated state-changing requests. */
  function csrfMatches(session, provided) {
    if (!session || typeof session.csrfHash !== 'string') return false;
    if (typeof provided !== 'string' || !provided) return false;
    return constantTimeEquals(sha256(provided), session.csrfHash);
  }

  function revoke(cookieValue, { at = now() } = {}) {
    if (typeof cookieValue !== 'string' || !cookieValue) return false;
    const row = selectByHash.get(sha256(cookieValue));
    if (!row) return false;
    const result = revokeSession.run(new Date(at).toISOString(), row.id);
    return result.changes === 1;
  }

  function pruneExpired({ at = now() } = {}) {
    const atIso = new Date(at).toISOString();
    const result = deleteExpired.run(atIso, new Date(at - 24 * 60 * 60 * 1_000).toISOString());
    return result.changes;
  }

  return {
    login,
    verify,
    csrfMatches,
    revoke,
    pruneExpired,
    getState,
    ttlMs: sessionTtlMs,
    enabled: Boolean(operatorToken)
  };
}

/** Builds the Set-Cookie value for a live session. */
function serializeSessionCookie(value, { maxAgeMs, secure = false } = {}) {
  const parts = [
    `${SESSION_COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.max(0, Math.floor(Number(maxAgeMs) / 1_000))}`
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/** Builds the Set-Cookie value that clears the session cookie. */
function clearSessionCookie({ secure = false } = {}) {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/** Reads one cookie value from a Cookie header without a parser dependency. */
function readCookie(cookieHeader, name = SESSION_COOKIE) {
  if (typeof cookieHeader !== 'string' || !cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return null;
}

module.exports = {
  SESSION_COOKIE,
  CSRF_HEADER,
  DEFAULT_SESSION_TTL_MS,
  MIN_SESSION_TTL_MS,
  MAX_SESSION_TTL_MS,
  DEFAULT_MAX_LOGIN_ATTEMPTS,
  DEFAULT_LOGIN_WINDOW_MS,
  sha256,
  constantTimeEquals,
  createLoginLimiter,
  createSessionManager,
  serializeSessionCookie,
  clearSessionCookie,
  readCookie
};
