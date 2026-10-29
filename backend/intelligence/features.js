const FEATURE_KEYS = Object.freeze([
  'liquidityUsd',
  'volume5mUsd',
  'volume1hUsd',
  'transactions5mTotal',
  'buyRatio',
  'priceChange5mPct',
  'priceChange1hPct',
  'ageMinutes',
  'marketCapUsd',
  'valuationRatio',
  'dataFreshnessMs',
  'dataCompleteness',
  'anomalyPenalty',
  'rankingScore'
]);

const ANOMALY_PENALTY_WEIGHTS = Object.freeze({ critical: 15, warning: 5, info: 1 });

function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

function anomalyPenaltyFor(anomalies) {
  return (Array.isArray(anomalies) ? anomalies : []).reduce(
    (total, anomaly) => total + (ANOMALY_PENALTY_WEIGHTS[anomaly?.severity] ?? ANOMALY_PENALTY_WEIGHTS.info),
    0
  );
}

function resolveFreshnessMs(candidate, now) {
  const observedAt = Date.parse(candidate?.timestamps?.observedAt ?? '');
  if (Number.isFinite(observedAt) && now >= observedAt) return now - observedAt;
  return finiteOrNull(candidate?.dataQuality?.freshnessMs);
}

/**
 * Builds an explainable feature vector from a Phase 2 normalized market candidate.
 *
 * Unavailable values stay `null` and are listed in `missingFeatures`; this layer never
 * invents provider data or substitutes defaults for unknown metrics.
 */
function extractFeatures(candidate, { maxFreshnessMs = 120_000, now = Date.now() } = {}) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new TypeError('A normalized market candidate object is required to extract features.');
  }

  const market = candidate.market || {};
  const timestamps = candidate.timestamps || {};
  const dataQuality = candidate.dataQuality || {};
  const transactions5m = market.transactions?.m5 || {};
  const buys = finiteOrNull(transactions5m.buys);
  const sells = finiteOrNull(transactions5m.sells);
  const total = finiteOrNull(transactions5m.total) ?? (buys !== null && sells !== null ? buys + sells : null);
  const liquidityUsd = finiteOrNull(market.liquidityUsd);
  const marketCapUsd = finiteOrNull(market.marketCapUsd) ?? finiteOrNull(market.fdvUsd);
  const freshnessMs = resolveFreshnessMs(candidate, now);
  const anomalies = Array.isArray(candidate.anomalies) ? candidate.anomalies : [];

  const features = {
    liquidityUsd,
    volume5mUsd: finiteOrNull(market.volume?.m5),
    volume1hUsd: finiteOrNull(market.volume?.h1),
    transactions5mTotal: total,
    buyRatio: buys !== null && sells !== null && buys + sells > 0 ? buys / (buys + sells) : null,
    priceChange5mPct: finiteOrNull(market.priceChange?.m5),
    priceChange1hPct: finiteOrNull(market.priceChange?.h1),
    ageMinutes: finiteOrNull(timestamps.ageMinutes),
    marketCapUsd,
    valuationRatio: marketCapUsd !== null && liquidityUsd !== null && liquidityUsd > 0
      ? marketCapUsd / liquidityUsd
      : null,
    dataFreshnessMs: freshnessMs,
    dataCompleteness: finiteOrNull(dataQuality.completeness),
    anomalyPenalty: anomalyPenaltyFor(anomalies),
    rankingScore: finiteOrNull(candidate.ranking?.score)
  };

  const missingFeatures = FEATURE_KEYS.filter((key) => features[key] === null);
  const criticalAnomalies = anomalies
    .filter((anomaly) => anomaly?.severity === 'critical')
    .map((anomaly) => anomaly.code)
    .filter(Boolean);
  const stale = dataQuality.status === 'stale'
    || (freshnessMs !== null && freshnessMs > maxFreshnessMs)
    || dataQuality.status === 'invalid';

  return {
    tokenAddress: candidate.token?.address ?? null,
    pairAddress: candidate.pair?.address ?? null,
    symbol: candidate.token?.symbol ?? null,
    dex: candidate.pair?.dex ?? null,
    observedAt: timestamps.observedAt ?? null,
    features,
    missingFeatures,
    freshnessMs,
    stale,
    dataQualityStatus: dataQuality.status ?? null,
    anomalyCodes: anomalies.map((anomaly) => anomaly.code).filter(Boolean),
    criticalAnomalies,
    rankingScore: features.rankingScore
  };
}

module.exports = {
  FEATURE_KEYS,
  ANOMALY_PENALTY_WEIGHTS,
  anomalyPenaltyFor,
  extractFeatures
};
