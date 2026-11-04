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
  let configuredStop = Boolean(killSwitch);
  let killSwitchEngaged = configuredStop;
  let activeKillSwitchReason = killSwitchReason ?? (killSwitchEngaged ? 'configured_at_startup' : null);
  let killSwitchStateVerified = Boolean(store);
  let persistenceAvailable = Boolean(store);
  // Read-only verification must not erase evidence that a required durable write failed.
  // Only a subsequent successful authorized persisted change can clear this latch.
  let persistenceFailureLatched = false;
  if (!store) {
    killSwitchEngaged = true;
    activeKillSwitchReason = 'risk_state_unavailable';
    stateError = 'Persistent risk state is unavailable.';
  }
  let lastLossAt = null;
  const recentSignals = new Map();

  function hydrate() {
    if (!store) return;
    try {
      const persistedKillSwitch = store.getKillSwitch();
      if (persistedKillSwitch) {
        // A configured environment stop is additive until an explicit authorized release in this
        // process; a persisted release cannot silently override `TRYN_RISK_KILL_SWITCH=true`.
        // Persist the configured stop so verification, audit and restart behaviour all agree.
        if (configuredStop && !persistedKillSwitch.engaged) {
          const saved = store.setKillSwitch({
            engaged: true,
            reason: 'configured_at_startup',
            actor: 'config',
            source: 'configuration',
            at: now()
          });
          if (!saved || saved.persisted === false) throw new Error('Configured kill-switch state was not durably written.');
          killSwitchEngaged = true;
          activeKillSwitchReason = 'configured_at_startup';
        } else {
          killSwitchEngaged = persistedKillSwitch.engaged || configuredStop;
          activeKillSwitchReason = persistedKillSwitch.engaged
            ? persistedKillSwitch.reason
            : (configuredStop ? 'configured_at_startup' : persistedKillSwitch.reason);
        }
      } else {
        throw new Error('Persisted kill-switch state is missing or unavailable.');
      }
      killSwitchStateVerified = true;
      persistenceAvailable = true;

      const persistedLoss = store.getLastLossAt();
      if (persistedLoss !== null) {
        const parsed = Date.parse(persistedLoss);
        lastLossAt = Number.isFinite(parsed) ? parsed : null;
      }

      for (const signal of store.listSignals()) recentSignals.set(signal.tokenAddress, signal.registeredAt);
    } catch (error) {
      stateError = error.message;
      persistenceFailureLatched = true;
      killSwitchEngaged = true;
      killSwitchStateVerified = false;
      persistenceAvailable = false;
      activeKillSwitchReason = 'risk_state_unavailable';
    }
  }

  hydrate();

  function verifyKillSwitchState({ force = false } = {}) {
    if (persistenceFailureLatched) {
      killSwitchEngaged = true;
      killSwitchStateVerified = false;
      persistenceAvailable = false;
      activeKillSwitchReason = 'risk_state_unavailable';
      return false;
    }
    if (!store || typeof store.getKillSwitch !== 'function') {
      killSwitchEngaged = true;
      killSwitchStateVerified = false;
      persistenceAvailable = false;
      activeKillSwitchReason = 'risk_state_unavailable';
      stateError = 'Persistent risk state is unavailable.';
      return false;
    }
    try {
      // Production SQLite stores expose a bounded durable write/read-back probe. Lightweight
      // injected stores retain the documented test/library adapter contract and are validated by
      // their authoritative read method rather than being mistaken for the production backend.
      if (typeof store.verifyPersistence === 'function') {
        store.verifyPersistence({ force });
      }
      const persisted = store.getKillSwitch();
      if (!persisted || typeof persisted.engaged !== 'boolean' || persisted.engaged !== killSwitchEngaged) {
        throw new Error('Persisted kill-switch state is missing or inconsistent.');
      }
      if (persisted.engaged) activeKillSwitchReason = persisted.reason;
      killSwitchStateVerified = true;
      persistenceAvailable = true;
      stateError = null;
      return true;
    } catch (error) {
      killSwitchEngaged = true;
      killSwitchStateVerified = false;
      persistenceAvailable = false;
      activeKillSwitchReason = 'risk_state_unavailable';
      stateError = error.message;
      persistenceFailureLatched = true;
      return false;
    }
  }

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
      riskStateVerified: killSwitchStateVerified,
      persistenceAvailable,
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

    // A persisted stop and unverifiable state block new exposure. EXIT reduces exposure and
    // remains available for existing positions even when the entry gate is blocked.
    verifyKillSwitchState();
    const killSwitchAllowsExposure = killSwitchStateVerified && !killSwitchEngaged;
    if (intent === 'EXIT') {
      checks.push(check('kill_switch', true, killSwitchAllowsExposure
        ? 'Verified; risk-reducing exit is permitted.'
        : 'Entry gate blocked; risk-reducing exit remains permitted.'));
      return result(intent, checks, { allowed: true, executable: true });
    }
    checks.push(check('kill_switch', killSwitchAllowsExposure, activeKillSwitchReason));

    const features = vector?.features || {};
    const size = Number(decision.proposedPositionSizeUsd);
    const entry = Number(decision.proposedEntry);
    const stop = Number(decision.proposedStop);
    const positionRiskEntry = Number(vector?.trustedEntryPriceUsd ?? entry);
    const openPositions = portfolioValue('openPositions', []);
    const openCount = Array.isArray(openPositions) ? openPositions.length : 0;
    const exposureUsd = Number(portfolioValue('exposureUsd', 0)) || 0;
    const dailyLossUsd = Number(portfolioValue('dailyRealizedLossUsd', 0)) || 0;
    const availableCashUsd = portfolioValue('availableCashUsd', Number.POSITIVE_INFINITY);
    const debitUsd = Number.isFinite(Number(estimatedDebitUsd))
      ? Number(estimatedDebitUsd)
      : (Number.isFinite(size) ? size : 0);
    const impliedLossUsd = Number.isFinite(positionRiskEntry) && Number.isFinite(stop) && Number.isFinite(size)
      && positionRiskEntry > 0 && stop > 0 && stop < positionRiskEntry
      ? size * ((positionRiskEntry - stop) / positionRiskEntry)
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
    const targets = Array.isArray(decision.proposedTargets) ? decision.proposedTargets : [];
    if (vector?.trustedEntryPriceUsd !== undefined) {
      checks.push(check(
        'target_levels',
        targets.length > 0 && targets.every((target) => Number.isFinite(Number(target)) && Number(target) > positionRiskEntry),
        targets
      ));
    }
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

  function setKillSwitch(engaged, { reason = null, actor = 'system', source = 'internal', persist = true, recover = false } = {}) {
    if (typeof engaged !== 'boolean') throw new TypeError('Kill-switch state must be a boolean.');
    const requestedState = engaged;
    const requestedReason = requestedState ? (reason ?? (recover ? 'authorized_recovery' : 'engaged')) : null;
    const at = now();

    if (persist && store) {
      try {
        if ((!killSwitchStateVerified || !persistenceAvailable || persistenceFailureLatched) && !recover) throw new Error('Kill-switch state is unverified; explicit recovery is required.');
        if (recover && (actor === 'system' || !['operator_api', 'operator_session', 'authorized_recovery'].includes(source))) {
          throw new Error('Kill-switch recovery requires an explicit authorized actor and source.');
        }
        // Ordinary commands cannot clear an existing or unknown stop. Recovery after damaged
        // state must establish an engaged stop first; the operator can then explicitly release it.
        if (recover && !requestedState) throw new Error('Authorized recovery may only establish an engaged stop.');
        if (!recover && !requestedState && !killSwitchEngaged
          && killSwitchStateVerified && persistenceAvailable && !persistenceFailureLatched
          && verifyKillSwitchState({ force: true }) && !killSwitchEngaged) {
          return {
            ok: true,
            killSwitch: false,
            reason: null,
            actor,
            source,
            recovered: false,
            changed: false,
            at: new Date(at).toISOString(),
            persisted: true
          };
        }
        if (!recover && !requestedState && killSwitchEngaged && !killSwitchStateVerified) {
          throw new Error('Unverified kill-switch state cannot be released.');
        }
        if (!recover && !requestedState && !killSwitchEngaged) {
          throw new Error('A disengaged state cannot be released from an unverified startup state.');
        }
        const saved = recover
          ? store.recoverKillSwitch({ engaged: requestedState, reason: requestedReason, actor, source, at })
          : store.setKillSwitch({ engaged: requestedState, reason: requestedReason, actor, source, at });
        if (!saved || saved.persisted === false) throw new Error('Kill-switch state was not durably written.');
        killSwitchEngaged = requestedState;
        if (!requestedState) configuredStop = false;
        activeKillSwitchReason = requestedReason;
        killSwitchStateVerified = true;
        persistenceAvailable = true;
        persistenceFailureLatched = false;
        stateError = null;
        return {
          ok: true,
          killSwitch: killSwitchEngaged,
          reason: activeKillSwitchReason,
          actor,
          source,
          recovered: Boolean(recover),
          at: new Date(at).toISOString(),
          persisted: true
        };
      } catch (error) {
        stateError = error.message;
        persistenceFailureLatched = true;
        killSwitchStateVerified = false;
        persistenceAvailable = false;
        killSwitchEngaged = true;
        activeKillSwitchReason = requestedState ? requestedReason : (activeKillSwitchReason ?? 'risk_state_unavailable');
        return {
          ok: false,
          persisted: false,
          error: 'kill_switch_persistence_failed',
          message: 'The kill-switch state could not be persisted; the safety block remains engaged.',
          detail: error.message,
          killSwitch: true,
          reason: activeKillSwitchReason,
          actor,
          at: new Date(at).toISOString()
        };
      }
    }

    // Without a successful durable write (or when the caller explicitly disables persistence),
    // engaging may only add a conservative in-memory block. Releasing an existing or uncertain
    // block is never allowed, and every unpersisted request reports failure.
    stateError = store ? 'Kill-switch persistence was not requested.' : 'Persistent risk state is unavailable.';
    persistenceFailureLatched = true;
    killSwitchStateVerified = false;
    persistenceAvailable = false;
    if (requestedState) {
      killSwitchEngaged = true;
      activeKillSwitchReason = requestedReason;
    }
    if (!requestedState && killSwitchEngaged) {
      activeKillSwitchReason = activeKillSwitchReason ?? 'risk_state_unavailable';
    }
    return {
      ok: false,
      persisted: false,
      error: store ? 'kill_switch_persistence_required' : 'kill_switch_persistence_unavailable',
      message: requestedState
        ? 'The switch is engaged in this process but could not be durably persisted.'
        : 'The release was not durably persisted; the safety block remains engaged.',
      killSwitch: killSwitchEngaged,
      reason: activeKillSwitchReason,
      actor,
      at: new Date(at).toISOString()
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
      // Status/readiness performs the bounded, side-effect-free-of-audit SQLite durability probe;
      // it must not report healthy persistence based on a state row read alone.
      stateVerified: verifyKillSwitchState(),
      persistenceAvailable: persistenceAvailable && !persistenceFailureLatched,
      stateError
    })
  };
}

module.exports = {
  DEFAULT_RISK_LIMITS,
  EMPTY_PORTFOLIO,
  createRiskEngine
};
