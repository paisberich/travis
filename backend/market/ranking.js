const DEFAULT_RANKING_WEIGHTS = Object.freeze({
  liquidity: 0.17,
  volume: 0.18,
  activity: 0.16,
  momentum: 0.10,
  buySell: 0.08,
  age: 0.10,
  valuation: 0.08,
  quality: 0.13
});

function clamp(value, minimum = 0, maximum = 1) {
  return Math.min(maximum, Math.max(minimum, value));
}

function ratioScore(value, target) {
  return Number.isFinite(value) && value >= 0 ? clamp(value / target) : null;
}

function scoreCandidate(candidate, weights = DEFAULT_RANKING_WEIGHTS) {
  const { market = {}, timestamps = {}, dataQuality = {} } = candidate || {};
  const totalTransactions = market.transactions?.m5?.total;
  const buys = market.transactions?.m5?.buys;
  const sells = market.transactions?.m5?.sells;
  const liquidity = market.liquidityUsd;
  const volume = market.volume?.h1;
  const age = timestamps.ageMinutes;
  const marketCap = market.marketCapUsd ?? market.fdvUsd;

  const factors = {
    liquidity: ratioScore(liquidity, 150_000),
    volume: ratioScore(volume, 125_000),
    activity: ratioScore(totalTransactions, 100),
    momentum: Number.isFinite(market.priceChange?.h1)
      ? clamp((market.priceChange.h1 + 10) / 40)
      : null,
    buySell: Number.isFinite(buys) && Number.isFinite(sells) && buys + sells > 0
      ? clamp(buys / (buys + sells))
      : null,
    age: Number.isFinite(age)
      ? age < 5 ? 0.3
        : age < 30 ? 0.75
          : age <= 360 ? 1
            : age <= 720 ? 0.8
              : 0.5
      : null,
    valuation: Number.isFinite(marketCap) && Number.isFinite(liquidity) && liquidity > 0
      ? clamp(1 - Math.abs(Math.log10(Math.max(marketCap / liquidity, 0.01) / 20)) / 2)
      : null,
    quality: Number.isFinite(dataQuality.completeness)
      ? clamp(dataQuality.completeness / 100) * (dataQuality.status === 'good' ? 1 : 0.7)
      : null
  };

  let weightedScore = 0;
  let availableWeight = 0;
  const breakdown = {};
  for (const [factor, value] of Object.entries(factors)) {
    const weight = Number(weights[factor]);
    if (!Number.isFinite(weight) || weight <= 0 || value === null) continue;
    weightedScore += value * weight;
    availableWeight += weight;
    breakdown[factor] = {
      value: Number(value.toFixed(4)),
      weight,
      contribution: Number((value * weight).toFixed(4))
    };
  }

  const anomalyPenalty = (candidate?.anomalies || []).reduce((total, anomaly) => {
    if (anomaly.severity === 'critical') return total + 15;
    if (anomaly.severity === 'warning') return total + 5;
    return total + 1;
  }, 0);
  const score = availableWeight === 0
    ? 0
    : clamp((weightedScore / availableWeight) * 100 - anomalyPenalty, 0, 100);

  return {
    score: Number(score.toFixed(2)),
    label: 'market_intelligence_score',
    factors: breakdown,
    unavailableFactors: Object.keys(factors).filter((factor) => factors[factor] === null),
    anomalyPenalty
  };
}

function rankCandidates(candidates, weights = DEFAULT_RANKING_WEIGHTS) {
  return [...candidates]
    .map((candidate) => ({ ...candidate, ranking: scoreCandidate(candidate, weights) }))
    .sort((left, right) => right.ranking.score - left.ranking.score
      || String(left.token?.address).localeCompare(String(right.token?.address))
      || String(left.pair?.address).localeCompare(String(right.pair?.address)));
}

module.exports = { DEFAULT_RANKING_WEIGHTS, scoreCandidate, rankCandidates };
