/**
 * Request source identity for abuse controls (security remediation batch 1).
 *
 * `req.ip` is only attacker-controlled when Express is explicitly configured to trust a proxy.
 * The default deployment (no `TRYN_TRUST_PROXY_HOPS`) therefore resolves the socket address, so a
 * client cannot rotate its bucket by sending `X-Forwarded-For`. When hop trust is configured,
 * Express applies its rightmost-untrusted rule and ignores client-supplied prefixes.
 */
const UNKNOWN_SOURCE = 'unknown';
const MAX_SOURCE_LENGTH = 64;

function normalizeClientSource(value) {
  if (typeof value !== 'string') return UNKNOWN_SOURCE;
  let normalized = value.trim().toLowerCase();
  if (!normalized) return UNKNOWN_SOURCE;
  if (normalized.startsWith('::ffff:')) normalized = normalized.slice('::ffff:'.length);
  if (!normalized) return UNKNOWN_SOURCE;
  return normalized.slice(0, MAX_SOURCE_LENGTH);
}

function resolveClientSource(req) {
  if (!req) return UNKNOWN_SOURCE;
  const candidate = typeof req.ip === 'string' && req.ip
    ? req.ip
    : (req.socket && typeof req.socket.remoteAddress === 'string' ? req.socket.remoteAddress : '');
  return normalizeClientSource(candidate);
}

module.exports = { UNKNOWN_SOURCE, MAX_SOURCE_LENGTH, normalizeClientSource, resolveClientSource };
