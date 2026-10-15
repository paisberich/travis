const { address } = require('../market/normalize');

const MAX_FUTURE_SKEW_MS = 60_000;
const DEFAULT_MAX_CANDIDATES = 50;
const MAX_SOURCE_LENGTH = 64;

function round(value, decimals) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function boundedLimit(value, fallback, maximum) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(maximum, Math.floor(parsed)));
}

/**
 * Trusted market-price source for paper execution.
 *
 * Exit prices, mark-to-market values and outcome checkpoints are read from server-side
 * observations only: explicitly recorded observations, the most recent market scan, and
 * persisted Phase 2 snapshots. Client-supplied prices are never accepted as a price source,
 * and an unusable price is reported as a machine-readable failure instead of a fallback.
 */
function createPriceSource({
  db,
  marketIntelligence = null,
  maxAgeMs = 120_000,
  maxCandidates = DEFAULT_MAX_CANDIDATES,
  now = Date.now
} = {}) {
  if (!db) throw new Error('A database connection is required for the trusted price source.');
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    throw new Error('A positive maximum price age is required for the trusted price source.');
  }

  const insertObservation = db.prepare(`
    INSERT OR IGNORE INTO market_observations (
      token_address, pair_address, price_usd, observed_at, source, liquidity_usd, created_at
    ) VALUES (
      @tokenAddress, @pairAddress, @priceUsd, @observedAt, @source, @liquidityUsd, @createdAt
    )
  `);

  const selectObservations = db.prepare(`
    SELECT token_address AS tokenAddress, pair_address AS pairAddress, price_usd AS priceUsd,
      observed_at AS observedAt, source, liquidity_usd AS liquidityUsd
    FROM market_observations
    WHERE token_address = ?
    ORDER BY observed_at DESC, id DESC
    LIMIT ?
  `);

  function finiteLiquidity(value) {
    const liquidity = Number(value);
    return Number.isFinite(liquidity) && liquidity > 0 ? liquidity : null;
  }

  function recordObservation({
    tokenAddress,
    pairAddress = null,
    priceUsd,
    liquidityUsd = null,
    observedAt = new Date(now()).toISOString(),
    source = 'internal'
  } = {}) {
    const validatedToken = address(tokenAddress);
    if (!validatedToken) return { recorded: false, code: 'invalid_token_address' };

    const price = Number(priceUsd);
    if (!Number.isFinite(price) || price <= 0) return { recorded: false, code: 'invalid_price' };

    let observedAtMs;
    try {
      observedAtMs = new Date(observedAt).getTime();
    } catch {
      return { recorded: false, code: 'invalid_timestamp' };
    }
    if (!Number.isFinite(observedAtMs)) return { recorded: false, code: 'invalid_timestamp' };
    const observedAtIso = new Date(observedAtMs).toISOString();

    const sourceLabel = String(source ?? '').trim().slice(0, MAX_SOURCE_LENGTH);
    if (!sourceLabel) return { recorded: false, code: 'invalid_source' };

    const result = insertObservation.run({
      tokenAddress: validatedToken,
      pairAddress: address(pairAddress),
      priceUsd: round(price, 12),
      observedAt: observedAtIso,
      source: sourceLabel,
      liquidityUsd: finiteLiquidity(liquidityUsd),
      createdAt: new Date(now()).toISOString()
    });

    return {
      recorded: result.changes > 0,
      observation: {
        tokenAddress: validatedToken,
        pairAddress: address(pairAddress),
        priceUsd: round(price, 12),
        observedAt: observedAtIso,
        source: sourceLabel,
        liquidityUsd: finiteLiquidity(liquidityUsd)
      }
    };
  }

  /**
   * Validates a candidate observation against a token identity and a freshness window.
   * Every rejection is a named code so callers can fail closed without guessing.
   */
  function validateObservation({ observation, tokenAddress = null, at = now() } = {}) {
    if (!observation || typeof observation !== 'object') return { ok: false, code: 'missing_observation' };

    const price = Number(observation.priceUsd);
    if (!Number.isFinite(price) || price <= 0) return { ok: false, code: 'invalid_price' };

    const observedAtMs = Date.parse(observation.observedAt ?? '');
    if (!Number.isFinite(observedAtMs)) return { ok: false, code: 'invalid_timestamp' };

    const expectedToken = address(tokenAddress ?? observation.tokenAddress);
    if (!expectedToken) return { ok: false, code: 'invalid_token_address' };
    if (observation.tokenAddress && address(observation.tokenAddress) !== expectedToken) {
      return { ok: false, code: 'token_mismatch' };
    }

    const ageMs = at - observedAtMs;
    if (ageMs < -MAX_FUTURE_SKEW_MS) return { ok: false, code: 'future_observation' };
    if (ageMs > maxAgeMs) return { ok: false, code: 'stale_observation', ageMs };

    return {
      ok: true,
      priceUsd: price,
      observedAt: new Date(observedAtMs).toISOString(),
      ageMs: Math.max(0, ageMs),
      source: String(observation.source ?? 'unknown').slice(0, MAX_SOURCE_LENGTH),
      tokenAddress: expectedToken,
      liquidityUsd: finiteLiquidity(observation.liquidityUsd)
    };
  }

  function scanCandidates(tokenAddress) {
    if (!marketIntelligence || typeof marketIntelligence.getLatestScan !== 'function') return [];
    try {
      const latest = marketIntelligence.getLatestScan();
      const candidates = Array.isArray(latest?.candidates) ? latest.candidates : [];
      return candidates
        .filter((candidate) => address(candidate?.token?.address) === tokenAddress)
        .map((candidate) => ({
          tokenAddress,
          priceUsd: candidate?.market?.priceUsd,
          liquidityUsd: candidate?.market?.liquidityUsd,
          observedAt: candidate?.timestamps?.observedAt,
          source: `scan:${candidate?.provider?.source ?? 'unknown'}`
        }));
    } catch {
      return [];
    }
  }

  function snapshotCandidates(tokenAddress) {
    if (!marketIntelligence?.snapshots || typeof marketIntelligence.snapshots.getRecentForToken !== 'function') return [];
    try {
      return marketIntelligence.snapshots.getRecentForToken(tokenAddress, boundedLimit(maxCandidates, DEFAULT_MAX_CANDIDATES, 200))
        .map((row) => ({
          tokenAddress,
          priceUsd: row?.candidate?.market?.priceUsd ?? row?.priceUsd ?? null,
          liquidityUsd: row?.candidate?.market?.liquidityUsd ?? row?.liquidityUsd ?? null,
          observedAt: row?.capturedAt ?? row?.candidate?.timestamps?.observedAt ?? null,
          source: 'market_snapshot'
        }));
    } catch {
      return [];
    }
  }

  function storedCandidates(tokenAddress) {
    return selectObservations.all(tokenAddress, boundedLimit(maxCandidates, DEFAULT_MAX_CANDIDATES, 500))
      .map((row) => ({
        tokenAddress: row.tokenAddress,
        priceUsd: row.priceUsd,
        liquidityUsd: row.liquidityUsd,
        observedAt: row.observedAt,
        source: `observation:${row.source}`
      }));
  }

  /**
   * Resolves the freshest valid server-side observation for a token.
   * Returns `{ ok: false, code }` when nothing usable exists — never a substituted price.
   */
  function getTrustedPrice({ tokenAddress, at = now() } = {}) {
    const validatedToken = address(tokenAddress);
    if (!validatedToken) return { ok: false, code: 'invalid_token_address' };

    const candidates = [
      ...storedCandidates(validatedToken),
      ...scanCandidates(validatedToken),
      ...snapshotCandidates(validatedToken)
    ];
    if (candidates.length === 0) return { ok: false, code: 'price_unavailable', tokenAddress: validatedToken };

    const valid = [];
    const codes = new Set();
    for (const candidate of candidates) {
      const checked = validateObservation({ observation: candidate, tokenAddress: validatedToken, at });
      if (checked.ok) valid.push(checked);
      else codes.add(checked.code);
    }
    if (valid.length === 0) {
      const code = codes.has('invalid_price') || codes.has('invalid_timestamp') ? 'invalid_price_observation' : 'stale_price';
      return { ok: false, code, tokenAddress: validatedToken, rejected: [...codes] };
    }

    valid.sort((left, right) => Date.parse(right.observedAt) - Date.parse(left.observedAt));
    return { ok: true, tokenAddress: validatedToken, ...valid[0] };
  }

  /**
   * Historical observations for a token, used for outcome checkpoints.
   * Sources are merged and de-duplicated by (observedAt, source).
   */
  function observationsFor({ tokenAddress, since = null, until = null, limit = 200 } = {}) {
    const validatedToken = address(tokenAddress);
    if (!validatedToken) return [];

    const sinceMs = since === null ? null : Date.parse(since);
    const untilMs = until === null ? now() : Date.parse(until);
    const merged = [
      ...storedCandidates(validatedToken),
      ...snapshotCandidates(validatedToken),
      ...scanCandidates(validatedToken)
    ];

    const seen = new Set();
    const usable = [];
    for (const candidate of merged) {
      const observedAtMs = Date.parse(candidate.observedAt ?? '');
      const price = Number(candidate.priceUsd);
      if (!Number.isFinite(observedAtMs) || !Number.isFinite(price) || price <= 0) continue;
      if (Number.isFinite(untilMs) && observedAtMs > untilMs) continue;
      if (sinceMs !== null && Number.isFinite(sinceMs) && observedAtMs < sinceMs) continue;
      const key = `${candidate.observedAt}|${candidate.source}`;
      if (seen.has(key)) continue;
      seen.add(key);
      usable.push({
        tokenAddress: validatedToken,
        priceUsd: price,
        liquidityUsd: finiteLiquidity(candidate.liquidityUsd),
        observedAt: new Date(observedAtMs).toISOString(),
        source: candidate.source
      });
    }

    usable.sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt));
    return usable.slice(-boundedLimit(limit, 200, 1_000));
  }

  return {
    recordObservation,
    validateObservation,
    getTrustedPrice,
    observationsFor,
    maxAgeMs
  };
}

module.exports = {
  MAX_FUTURE_SKEW_MS,
  createPriceSource
};
