function makeSignal(code, severity, metric, value, baseline, now) {
  return {
    code,
    severity,
    metric,
    value: value ?? null,
    baseline: baseline ?? null,
    detectedAt: new Date(now).toISOString()
  };
}

function detectAnomalies(candidate, previous = null, {
  now = Date.now(),
  maxFreshnessMs = 120_000,
  maxHistoryGapMs = 6 * 60 * 60 * 1000,
  liquidityCollapseRatio = 0.3,
  activitySpikeRatio = 10
} = {}) {
  const anomalies = [];
  const freshnessMs = candidate?.dataQuality?.freshnessMs;
  const previousObservedAt = Date.parse(previous?.timestamps?.observedAt || '');
  const previousIsRecent = Number.isFinite(previousObservedAt)
    && now >= previousObservedAt
    && now - previousObservedAt <= maxHistoryGapMs;

  if (candidate?.dataQuality?.status === 'stale'
    || (Number.isFinite(freshnessMs) && freshnessMs > maxFreshnessMs)) {
    anomalies.push(makeSignal('stale_market_data', 'warning', 'freshnessMs', freshnessMs, maxFreshnessMs, now));
  }

  for (const issue of candidate?.dataQuality?.issues || []) {
    if (issue.startsWith('invalid_') || issue.startsWith('future_')) {
      anomalies.push(makeSignal('invalid_market_metric', 'critical', issue, null, null, now));
    }
  }

  const currentLiquidity = candidate?.market?.liquidityUsd;
  const priorLiquidity = previousIsRecent ? previous?.market?.liquidityUsd : null;
  if (Number.isFinite(currentLiquidity) && Number.isFinite(priorLiquidity)
    && priorLiquidity >= 10_000 && currentLiquidity <= priorLiquidity * liquidityCollapseRatio) {
    anomalies.push(makeSignal('sudden_liquidity_collapse', 'critical', 'liquidityUsd', currentLiquidity, priorLiquidity, now));
  }

  const currentVolume = candidate?.market?.volume?.h1;
  const priorVolume = previousIsRecent ? previous?.market?.volume?.h1 : null;
  if (Number.isFinite(currentVolume) && Number.isFinite(priorVolume)
    && priorVolume >= 1_000 && currentVolume >= priorVolume * activitySpikeRatio) {
    anomalies.push(makeSignal('extreme_volume_spike', 'warning', 'volume.h1', currentVolume, priorVolume, now));
  }

  const currentTransactions = candidate?.market?.transactions?.m5?.total;
  const priorTransactions = previousIsRecent ? previous?.market?.transactions?.m5?.total : null;
  if (Number.isFinite(currentTransactions) && Number.isFinite(priorTransactions)
    && priorTransactions >= 5 && currentTransactions >= priorTransactions * activitySpikeRatio) {
    anomalies.push(makeSignal('abnormal_transaction_spike', 'warning', 'transactions.m5.total', currentTransactions, priorTransactions, now));
  }

  return anomalies;
}

function detectProviderConflict(first, second, { now = Date.now(), relativeTolerance = 0.2 } = {}) {
  if (!first || !second || first.token?.address !== second.token?.address) return [];
  const conflicts = [];
  for (const [metric, left, right] of [
    ['priceUsd', first.market?.priceUsd, second.market?.priceUsd],
    ['liquidityUsd', first.market?.liquidityUsd, second.market?.liquidityUsd]
  ]) {
    if (!Number.isFinite(left) || !Number.isFinite(right) || Math.max(left, right) === 0) continue;
    const delta = Math.abs(left - right) / Math.max(left, right);
    if (delta > relativeTolerance) {
      conflicts.push(makeSignal('provider_data_conflict', 'warning', metric, left, right, now));
    }
  }
  return conflicts;
}

module.exports = { detectAnomalies, detectProviderConflict };
