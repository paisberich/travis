const { normalizeDecision } = require('./decision-schema');

const HEURISTIC_MODEL = 'tryn-heuristic-v1';
const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_POSITION_SIZE_USD = 25;

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function reject(rationale, { confidence = 0.8, provider, model, signals = [], invalidation = [] } = {}) {
  return {
    decision: 'REJECT',
    confidence,
    rationale,
    supportingSignals: signals,
    invalidationConditions: invalidation,
    provider,
    model
  };
}

function wait(rationale, { confidence = 0.5, provider, model, signals = [] } = {}) {
  return {
    decision: 'WAIT',
    confidence,
    rationale,
    supportingSignals: signals,
    invalidationConditions: [],
    provider,
    model
  };
}

/**
 * Deterministic, offline decision provider.
 *
 * It is intentionally explainable: every decision is derived from observable Phase 2
 * features and returns the factor values it used. It never claims forecast accuracy.
 */
function createHeuristicProvider({
  minLiquidityUsd = 50_000,
  minVolume1hUsd = 25_000,
  minTransactions5m = 20,
  momentumThresholdPct = 3,
  minBuyRatio = 0.55,
  stopLossPct = 0.25,
  targetPct = 0.5,
  defaultPositionSizeUsd = DEFAULT_MAX_POSITION_SIZE_USD,
  timeframeMinutes = 15
} = {}) {
  const provider = 'heuristic';
  const model = HEURISTIC_MODEL;

  async function decide({ vector, candidate, position = null } = {}) {
    if (!vector || typeof vector !== 'object') {
      return wait('No feature vector was supplied, so no action is proposed.', { confidence: 0.4, provider, model });
    }

    const features = vector.features || {};
    const priceUsd = Number(candidate?.market?.priceUsd);
    const signals = [
      { label: 'liquidityUsd', value: features.liquidityUsd },
      { label: 'volume1hUsd', value: features.volume1hUsd },
      { label: 'transactions5mTotal', value: features.transactions5mTotal },
      { label: 'buyRatio', value: features.buyRatio },
      { label: 'priceChange1hPct', value: features.priceChange1hPct },
      { label: 'anomalyPenalty', value: features.anomalyPenalty }
    ].filter((signal) => Number.isFinite(signal.value));

    if (vector.stale) {
      return reject('Market data is stale, so no entry proposal is allowed.', {
        confidence: 0.9,
        provider,
        model,
        signals,
        invalidation: ['fresh_market_data']
      });
    }

    if (Array.isArray(vector.criticalAnomalies) && vector.criticalAnomalies.length) {
      return reject(`Critical market-data anomalies present: ${vector.criticalAnomalies.join(', ')}.`, {
        confidence: 0.9,
        provider,
        model,
        signals: [...signals, { label: 'criticalAnomalies', value: vector.criticalAnomalies.length }],
        invalidation: ['anomalies_cleared']
      });
    }

    const essentialMissing = ['liquidityUsd', 'volume1hUsd', 'transactions5mTotal']
      .filter((key) => features[key] === null || features[key] === undefined);
    if (essentialMissing.length || !Number.isFinite(priceUsd) || priceUsd <= 0) {
      return wait(
        `Insufficient market data for a decision: ${[...essentialMissing, Number.isFinite(priceUsd) ? null : 'priceUsd'].filter(Boolean).join(', ')}.`,
        { confidence: 0.4, provider, model, signals }
      );
    }

    if (features.liquidityUsd < minLiquidityUsd) {
      return reject(`Liquidity ${features.liquidityUsd} is below the ${minLiquidityUsd} minimum.`, {
        confidence: 0.75,
        provider,
        model,
        signals
      });
    }

    const stronglyNegative = Number.isFinite(features.priceChange1hPct)
      && features.priceChange1hPct <= -momentumThresholdPct;

    if (stronglyNegative) {
      if (position) {
        return {
          decision: 'EXIT',
          confidence: 0.7,
          rationale: `One-hour change ${features.priceChange1hPct}% is below the exit threshold.`,
          supportingSignals: signals,
          invalidationConditions: ['momentum_recovers'],
          proposedEntry: priceUsd,
          timeframeMinutes,
          provider,
          model
        };
      }
      return reject(`One-hour change ${features.priceChange1hPct}% is below the entry threshold.`, {
        confidence: 0.7,
        provider,
        model,
        signals
      });
    }

    const bullishMomentum = Number.isFinite(features.priceChange1hPct)
      && features.priceChange1hPct >= momentumThresholdPct;
    const buyPressure = Number.isFinite(features.buyRatio) && features.buyRatio >= minBuyRatio;
    const active = Number.isFinite(features.transactions5mTotal)
      && features.transactions5mTotal >= minTransactions5m;
    const volumeOk = Number.isFinite(features.volume1hUsd) && features.volume1hUsd >= minVolume1hUsd;

    if (!bullishMomentum || !buyPressure || !active || !volumeOk) {
      const unmet = [
        !bullishMomentum ? 'momentum' : null,
        !buyPressure ? 'buy_pressure' : null,
        !active ? 'transaction_activity' : null,
        !volumeOk ? 'volume' : null
      ].filter(Boolean).join(', ');
      return wait(`Entry conditions not met (${unmet}).`, { confidence: 0.5, provider, model, signals });
    }

    const confidence = clamp(
      0.5
        + Math.min(0.2, (features.priceChange1hPct - momentumThresholdPct) / 100)
        + Math.min(0.15, (features.buyRatio - minBuyRatio))
        + Math.min(0.1, (features.transactions5mTotal - minTransactions5m) / 500),
      0.5,
      0.95
    );

    return {
      decision: 'BUY',
      confidence: Number(confidence.toFixed(4)),
      rationale: `Liquidity ${features.liquidityUsd}, 1h volume ${features.volume1hUsd}, ${features.transactions5mTotal} 5m transactions, buy ratio ${Number(features.buyRatio.toFixed(4))}, 1h change ${features.priceChange1hPct}%.`,
      supportingSignals: signals,
      invalidationConditions: ['stale_market_data', 'stop_price_touched', 'liquidity_below_minimum'],
      proposedEntry: priceUsd,
      proposedStop: Number((priceUsd * (1 - stopLossPct)).toFixed(8)),
      proposedTargets: [
        Number((priceUsd * (1 + targetPct)).toFixed(8)),
        Number((priceUsd * (1 + targetPct * 2)).toFixed(8))
      ],
      proposedPositionSizeUsd: defaultPositionSizeUsd,
      timeframeMinutes,
      provider,
      model
    };
  }

  return { name: provider, model, offline: true, enabled: true, decide };
}

/**
 * Provider-agnostic HTTP decision provider.
 *
 * The model endpoint, request shape and auth header are configurable; a missing URL or
 * fetch implementation yields a disabled provider rather than a silent fallback call.
 */
function createHttpDecisionProvider({
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  apiUrl = '',
  apiKey = '',
  model = 'external-model',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  authHeader = 'Authorization',
  authScheme = 'Bearer',
  now = Date.now
} = {}) {
  const enabled = Boolean(apiUrl && fetchImpl);
  const provider = 'http';

  async function decide({ vector, candidate, position = null } = {}) {
    if (!enabled) throw new ProviderUnavailableError('decision_provider_not_configured');

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers[authHeader] = authScheme ? `${authScheme} ${apiKey}` : apiKey;

    try {
      const response = await fetchImpl(apiUrl, {
        method: 'POST',
        headers,
        signal: controller?.signal,
        body: JSON.stringify({
          model,
          input: {
            features: vector?.features ?? {},
            missingFeatures: vector?.missingFeatures ?? [],
            stale: Boolean(vector?.stale),
            criticalAnomalies: vector?.criticalAnomalies ?? [],
            token: vector?.tokenAddress ? { address: vector.tokenAddress, symbol: vector.symbol ?? null } : null,
            market: candidate ? { priceUsd: candidate.market?.priceUsd ?? null, liquidityUsd: candidate.market?.liquidityUsd ?? null } : null,
            openPosition: position ? { entryPrice: position.entryPrice, stopPrice: position.stopPrice } : null
          }
        })
      });

      if (!response || typeof response.status !== 'number') throw new ProviderUnavailableError('decision_provider_bad_response');
      if (response.status < 200 || response.status >= 300) {
        throw new ProviderUnavailableError('decision_provider_http_error', response.status);
      }

      const body = typeof response.text === 'function' ? await response.text() : JSON.stringify(await response.json());
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        throw new ProviderUnavailableError('decision_provider_invalid_json');
      }
      const candidatePayload = parsed?.decision && typeof parsed.decision === 'object' ? parsed.decision : parsed;
      return { ...candidatePayload, provider, model, timestamp: candidatePayload.timestamp ?? new Date(now()).toISOString() };
    } catch (error) {
      if (error instanceof ProviderUnavailableError) throw error;
      if (error?.name === 'AbortError') throw new ProviderUnavailableError('decision_provider_timeout');
      throw new ProviderUnavailableError('decision_provider_request_failed');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return { name: provider, model, enabled, offline: false, decide };
}

class ProviderUnavailableError extends Error {
  constructor(code, status = null) {
    super(code);
    this.name = 'ProviderUnavailableError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Validates provider output and converts failures into non-executable fallback decisions.
 *
 * A provider error, timeout, invalid JSON or schema violation never produces an executable
 * decision; the fallback is always WAIT with `fallback: true`.
 */
function createDecisionService({ provider, now = Date.now, maxRationaleLength } = {}) {
  if (!provider || typeof provider.decide !== 'function') {
    throw new Error('A decision provider with a decide() method is required.');
  }

  function fallback(errors, detail) {
    return {
      ok: false,
      fallback: true,
      errors,
      decision: {
        decision: 'WAIT',
        confidence: 0,
        rationale: `No actionable decision was produced: ${detail}.`,
        supportingSignals: [],
        timeframeMinutes: null,
        invalidationConditions: [],
        proposedEntry: null,
        proposedStop: null,
        proposedTargets: [],
        proposedPositionSizeUsd: null,
        timestamp: new Date(now()).toISOString(),
        provider: provider.name ?? 'unknown',
        model: provider.model ?? null
      }
    };
  }

  async function decide(input = {}) {
    if (!provider.enabled) return fallback(['decision_provider_not_configured'], 'provider not configured');

    let raw;
    try {
      raw = await provider.decide(input);
    } catch (error) {
      const code = error?.code ?? 'decision_provider_failed';
      return fallback([code], code);
    }

    const normalized = normalizeDecision(raw, { now: now(), maxRationaleLength });
    if (!normalized.ok) return fallback(normalized.errors, normalized.errors.join(', '));
    return { ok: true, fallback: false, errors: [], decision: normalized.decision };
  }

  return {
    decide,
    provider: { name: provider.name, model: provider.model, enabled: Boolean(provider.enabled), offline: Boolean(provider.offline) }
  };
}

module.exports = {
  HEURISTIC_MODEL,
  DEFAULT_TIMEOUT_MS,
  ProviderUnavailableError,
  createHeuristicProvider,
  createHttpDecisionProvider,
  createDecisionService
};
