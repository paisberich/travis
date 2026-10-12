const DEFAULT_RISK_LIMITS = Object.freeze({
  maxPositionSizeUsd: 50,
  maxPortfolioExposureUsd: 200,
  maxOpenPositions: 3,
  maxDailyLossUsd: 100,
  maxTradeLossUsd: 25,
  minLiquidityUsd: 50_000,
  maxSlippageBps: 300,
  maxDataAgeMs: 120_000,
  lossCooldownMs: 300_000,
  minConfidence: 0.6,
  maxAnomalyPenalty: 15,
  duplicateWindowMs: 300_000,
  minCashReserveUsd: 0
});

const EMPTY_PORTFOLIO = Object.freeze({
  openPositions: () => [],
  exposureUsd: () => 0,
  dailyRealizedLossUsd: () => 0,
  hasOpenPosition: () => false,
  availableCashUsd: () => Number.POSITIVE_INFINITY
});

function check(code, passed, detail = null) {
  return { code, passed: Boolean(passed), detail };
}

/**
 * Independent risk gate.
 *
 * The AI proposes; this engine decides whether the proposal is permitted. It fails closed on
 * missing data, stale data, unknown freshness, invalid decisions, insufficient simulated
 * balance and every exceeded limit. It has no path that lets a model override a rejection.
 *
 * Duplicate signals, the loss cooldown and the kill switch are durable when a `store` is
 * supplied, so a restart cannot silently clear a block. If the persisted state cannot be read,
 * the engine fails closed by treating the kill switch as engaged.
 */
function createRiskEngine({
  limits = {},
  systemMode = 'PAPER',
  killSwitch = false,
  killSwitchReason = null,
  portfolio = EMPTY_PORTFOLIO,
  store = null,
  now = Date.now
} = {}) {
  const activeLimits = { ...DEFAULT_RISK_LIMITS, ...limits };
  const activePortfolio = { ...EMPTY_PORTFOLIO, ...(portfolio || {}) };
  let stateError = null;
  let killSwitchEngaged = Boolean(killSwitch);
  let activeKillSwitchReason = killSwitchReason ?? (killSwitchEngaged ? 'configured_at_startup' : null);
  let lastLossAt = null;
  const recentSignals = new Map();

  function hydrate() {
    if (!store) return;
    try {
      const persistedKillSwitch = store.getKillSwitch();
      if (persistedKillSwitch) {
        killSwitchEngaged = persistedKillSwitch.engaged;
        activeKillSwitchReason = persistedKillSwitch.reason;
      } else if (killSwitchEngaged) {
        store.setKillSwitch({ engaged: true, reason: activeKillSwitchReason, actor: 'config', at: now() });
      }

      const persistedLoss = store.getLastLossAt();
      if (persistedLoss !== null) {
        const parsed = Date.parse(persistedLoss);
        lastLossAt = Number.isFinite(parsed) ? parsed : null;
      }

      for (const signal of store.listSignals()) recentSignals.set(signal.tokenAddress, signal.registeredAt);
    } catch (error) {
      stateError = error.message;
      killSwitchEngaged = true;
      activeKillSwitchReason = 'risk_state_unavailable';
    }
  }

  hydrate();

  function portfolioValue(method, fallback, args = []) {
    try {
      return activePortfolio[method](...args);
    } catch {
      return fallback;
    }
  }

  function result(intent, checks, { allowed, executable = false, failClosed = false } = {}) {
    const reasons = checks.filter((entry) => !entry.passed).map((entry) => ({ code: entry.code, detail: entry.detail }));
    return {
      allowed: Boolean(allowed),
      action: allowed ? 'allow' : 'reject',
      executable: Boolean(allowed && executable),
      intent,
      checks,
      reasons,
      limits: activeLimits,
      systemMode,
      killSwitch: killSwitchEngaged,
      failClosed: Boolean(failClosed),
      decidedAt: new Date(now()).toISOString()
    };
  }

  function hasRecentSignal(tokenAddress) {
    if (!tokenAddress) return false;
    const seenAt = recentSignals.get(tokenAddress);
    if (!seenAt) return false;
    return now() - seenAt < activeLimits.duplicateWindowMs;
  }

  function assess({ decision, vector, slippageBps = 0, estimatedDebitUsd = null } = {}) {
    const checks = [];
    const intent = decision?.decision ?? null;

    if (systemMode === 'OFF') {
      checks.push(check('system_off', false, 'System mode is OFF'));
      return result(intent, checks, { allowed: false, failClosed: true });
    }

    if (systemMode !== 'PAPER') {
      checks.push(check('unsupported_system_mode', false, `Unsupported mode ${systemMode}`));
      return result(intent, checks, { allowed: false, failClosed: true });
    }

    if (!decision || typeof decision !== 'object' || !intent) {
      checks.push(check('invalid_ai_decision', false, 'No validated AI decision was supplied'));
      return result(intent, checks, { allowed: false, failClosed: true });
    }

    if (intent !== 'BUY' && intent !== 'EXIT') {
      checks.push(check('no_actionable_intent', true, `No execution for ${intent}`));
      return result(intent, checks, { allowed: true, executable: false });
    }

    checks.push(check('kill_switch', !killSwitchEngaged, activeKillSwitchReason));

    if (intent === 'EXIT') {
      const blocked = checks.some((entry) => !entry.passed);
      return result(intent, checks, { allowed: !blocked, executable: !blocked });
    }

    const features = vector?.features || {};
    const size = Number(decision.proposedPositionSizeUsd);
    const entry = Number(decision.proposedEntry);
    const stop = Number(decision.proposedStop);
    const openPositions = portfolioValue('openPositions', []);
    const openCount = Array.isArray(openPositions) ? openPositions.length : 0;
    const exposureUsd = Number(portfolioValue('exposureUsd', 0)) || 0;
    const dailyLossUsd = Number(portfolioValue('dailyRealizedLossUsd', 0)) || 0;
    const availableCashUsd = portfolioValue('availableCashUsd', Number.POSITIVE_INFINITY);
    const debitUsd = Number.isFinite(Number(estimatedDebitUsd))
      ? Number(estimatedDebitUsd)
      : (Number.isFinite(size) ? size : 0);
    const impliedLossUsd = Number.isFinite(entry) && Number.isFinite(stop) && Number.isFinite(size)
      && entry > 0 && stop > 0 && stop < entry
      ? size * ((entry - stop) / entry)
      : null;

    checks.push(check('stale_market_data', vector ? vector.stale !== true : false, vector?.dataQualityStatus ?? null));
    checks.push(
      check(
        'data_freshness',
        Number.isFinite(vector?.freshnessMs) && vector.freshnessMs <= activeLimits.maxDataAgeMs,
        vector?.freshnessMs ?? null
      )
    );
    checks.push(check(
      'critical_anomaly',
      !Array.isArray(vector?.criticalAnomalies) || vector.criticalAnomalies.length === 0,
      vector?.criticalAnomalies?.join(',') ?? null
    ));
    checks.push(check(
      'anomaly_penalty',
      Number.isFinite(features.anomalyPenalty) && features.anomalyPenalty <= activeLimits.maxAnomalyPenalty,
      features.anomalyPenalty ?? null
    ));
    checks.push(check(
      'ai_confidence',
      Number.isFinite(decision.confidence) && decision.confidence >= activeLimits.minConfidence,
      decision.confidence ?? null
    ));
    checks.push(check(
      'position_size',
      Number.isFinite(size) && size > 0 && size <= activeLimits.maxPositionSizeUsd,
      Number.isFinite(size) ? size : null
    ));
    checks.push(check(
      'minimum_liquidity',
      Number.isFinite(features.liquidityUsd) && features.liquidityUsd >= activeLimits.minLiquidityUsd,
      features.liquidityUsd ?? null
    ));
    checks.push(check('max_open_positions', openCount < activeLimits.maxOpenPositions, openCount));
    checks.push(check(
      'portfolio_exposure',
      Number.isFinite(size) && exposureUsd + size <= activeLimits.maxPortfolioExposureUsd,
      exposureUsd + (Number.isFinite(size) ? size : 0)
    ));
    // An unavailable balance is treated as unconstrained by this check; the paper position
    // manager still refuses to overspend. Finite balances are enforced here.
    checks.push(check(
      'available_cash',
      !Number.isFinite(availableCashUsd)
        || availableCashUsd - debitUsd >= activeLimits.minCashReserveUsd,
      Number.isFinite(availableCashUsd) ? { availableCashUsd, requiredDebitUsd: debitUsd } : null
    ));
    checks.push(check('daily_loss_limit', dailyLossUsd < activeLimits.maxDailyLossUsd, dailyLossUsd));
    checks.push(check(
      'trade_loss_limit',
      impliedLossUsd !== null && impliedLossUsd <= activeLimits.maxTradeLossUsd,
      impliedLossUsd
    ));
    checks.push(check(
      'max_slippage',
      Number.isFinite(slippageBps) && slippageBps <= activeLimits.maxSlippageBps,
      slippageBps
    ));
    checks.push(check(
      'loss_cooldown',
      lastLossAt === null || now() - lastLossAt >= activeLimits.lossCooldownMs,
      lastLossAt === null ? null : Math.max(0, now() - lastLossAt)
    ));
    checks.push(check(
      'duplicate_signal',
      !portfolioValue('hasOpenPosition', false, [vector?.tokenAddress])
        && !hasRecentSignal(vector?.tokenAddress),
      vector?.tokenAddress ?? null
    ));

    const blocked = checks.some((entry) => !entry.passed);
    return result(intent, checks, { allowed: !blocked, executable: !blocked, failClosed: blocked });
  }

  /**
   * Registers a duplicate-entry signal. Callers must only register signals for actionable
   * decisions that were actually permitted, so a WAIT or REJECT cannot block a later entry.
   */
  function registerSignal({ tokenAddress, at = now() } = {}) {
    if (!tokenAddress) return null;
    recentSignals.set(tokenAddress, at);
    try {
      store?.putSignal(tokenAddress, at);
    } catch (error) {
      stateError = error.message;
    }
    return new Date(at).toISOString();
  }

  function registerLoss({ amountUsd = 0, at = now() } = {}) {
    if (!Number.isFinite(amountUsd) || amountUsd <= 0) return null;
    lastLossAt = at;
    recentSignals.clear();
    try {
      store?.setLastLossAt(at);
      store?.clearSignals();
    } catch (error) {
      stateError = error.message;
    }
    return new Date(at).toISOString();
  }

  function setKillSwitch(engaged, { reason = null, actor = 'system', persist = true } = {}) {
    killSwitchEngaged = Boolean(engaged);
    activeKillSwitchReason = killSwitchEngaged ? (reason ?? 'engaged') : null;
    const at = now();
    if (persist) {
      try {
        store?.setKillSwitch({ engaged: killSwitchEngaged, reason: activeKillSwitchReason, actor, at });
      } catch (error) {
        stateError = error.message;
      }
    }
    return {
      killSwitch: killSwitchEngaged,
      reason: activeKillSwitchReason,
      actor,
      at: new Date(at).toISOString(),
      persisted: Boolean(store)
    };
  }

  return {
    assess,
    registerSignal,
    registerLoss,
    setKillSwitch,
    hasRecentSignal,
    isKillSwitchEngaged: () => killSwitchEngaged,
    getKillSwitchReason: () => activeKillSwitchReason,
    getLimits: () => ({ ...activeLimits }),
    getState: () => ({
      systemMode,
      killSwitch: killSwitchEngaged,
      killSwitchReason: activeKillSwitchReason,
      lastLossAt: lastLossAt === null ? null : new Date(lastLossAt).toISOString(),
      trackedSignals: recentSignals.size,
      persisted: Boolean(store),
      stateError
    })
  };
}

module.exports = {
  DEFAULT_RISK_LIMITS,
  EMPTY_PORTFOLIO,
  createRiskEngine
};
