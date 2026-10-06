const DEFAULT_FILTERS = Object.freeze({
  minLiquidityUsd: 50_000,
  minVolume1hUsd: 25_000,
  minTransactions5m: 20,
  maxAgeMinutes: 1_440,
  maxFreshnessMs: 120_000
});

function evaluateFilters(candidate, filters = DEFAULT_FILTERS) {
  const reasons = [];
  const stale = candidate?.dataQuality?.status === 'stale'
    || (Number.isFinite(candidate?.dataQuality?.freshnessMs)
      && candidate.dataQuality.freshnessMs > filters.maxFreshnessMs);

  if (stale) {
    reasons.push({ code: 'stale_data', field: 'dataQuality.freshnessMs' });
  }
  if (candidate?.dataQuality?.status === 'invalid') {
    reasons.push({ code: 'invalid_data', field: 'dataQuality.issues' });
  }

  const checks = [
    ['liquidityUsd', candidate?.market?.liquidityUsd, filters.minLiquidityUsd, 'minimum'],
    ['volume1hUsd', candidate?.market?.volume?.h1, filters.minVolume1hUsd, 'minimum'],
    ['transactions5m', candidate?.market?.transactions?.m5?.total, filters.minTransactions5m, 'minimum'],
    ['ageMinutes', candidate?.timestamps?.ageMinutes, filters.maxAgeMinutes, 'maximum']
  ];

  for (const [field, actual, threshold, direction] of checks) {
    if (!Number.isFinite(actual)) {
      reasons.push({ code: 'missing_data', field });
      continue;
    }
    const failed = direction === 'minimum' ? actual < threshold : actual > threshold;
    if (failed) {
      reasons.push({ code: 'threshold_not_met', field, direction, threshold, actual });
    }
  }

  const status = stale
    ? 'stale'
    : reasons.some((reason) => reason.code === 'invalid_data')
      ? 'failed'
      : reasons.some((reason) => reason.code === 'missing_data')
        ? 'missing'
        : reasons.length
          ? 'failed'
          : 'passed';

  return { status, passed: status === 'passed', reasons };
}

module.exports = { DEFAULT_FILTERS, evaluateFilters };
