const { extractFeatures, FEATURE_KEYS } = require('./features');
const {
  createDecisionService,
  createHeuristicProvider,
  createHttpDecisionProvider
} = require('./providers');
const { normalizeDecision, ALLOWED_DECISIONS } = require('./decision-schema');
const { createRequestGuard } = require('./rate-limit');
const { DEFAULT_RISK_LIMITS, EMPTY_PORTFOLIO, createRiskEngine } = require('../risk/engine');
const { createRiskStateStore } = require('../risk/state-store');
const { createOperationalGate } = require('../system/operational-state');
const { createPositionManager, DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS } = require('../paper/positions');
const { address } = require('../market/normalize');
const { DEFAULT_FILTERS, evaluateFilters } = require('../market/filters');
const { reconcilePaperAccounting } = require('../paper/reconciliation');
const { createPaperAccount } = require('../paper/account');
const { createTradeJournal, JOURNAL_STAGES } = require('../paper/journal');
const {
  OUTCOME_CHECKPOINTS_MINUTES,
  DEFAULT_MAX_GRACE_MS,
  planOutcomes,
  recordOutcomes,
  saveOutcomes,
  getOutcomes
} = require('../paper/outcomes');
const { createPriceSource } = require('../paper/price-source');
const { evaluatePositionActions, ACTIONS } = require('../paper/monitor');
const {
  quoteSlippageBps,
  simulateFill,
  DEFAULT_FEE_BPS,
  DEFAULT_SLIPPAGE_BPS
} = require('../paper/execution');

const MAX_MONITOR_LIMIT = 100;
/** Wall-clock ceiling for one evaluate request when no configuration is supplied. */
const DEFAULT_EVALUATE_BUDGET_MS = 15_000;

function buildProvider(config = {}, provider = null) {
  if (provider) return provider;
  const decisionConfig = config.decision ?? {};
  if (decisionConfig.provider === 'http' && decisionConfig.apiUrl) {
    return createHttpDecisionProvider({
      fetchImpl: decisionConfig.fetchImpl,
      apiUrl: decisionConfig.apiUrl,
      apiKey: decisionConfig.apiKey,
      model: decisionConfig.model,
      timeoutMs: decisionConfig.timeoutMs
    });
  }
  return createHeuristicProvider(decisionConfig.heuristic ?? {});
}

function boundedInteger(value, fallback, maximum) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(maximum, Math.floor(parsed)));
}

/**
 * Phase 3 paper pipeline: market snapshot -> features -> AI decision -> independent risk
 * gate -> simulated paper execution -> position lifecycle -> stop/target monitoring ->
 * outcome checkpoints -> journal.
 *
 * The pipeline can only ever open or close simulated paper positions at prices that passed the
 * trusted price source. Live execution, wallet signing and transaction broadcasting are not
 * implemented anywhere in this path.
 */
function createIntelligencePipeline({
  config = {},
  db,
  marketIntelligence = null,
  provider = null,
  priceSource = null,
  account = null,
  operationalState = null,
  allowUnverifiedOperationalState = false,
  now = Date.now,
  budgetClock = Date.now
} = {}) {
  if (!db) throw new Error('A database connection is required for the Phase 3 paper pipeline.');

  const systemMode = config.systemMode ?? 'PAPER';

  // The persisted operational state (Phase 4) gates new work, and the gate fails closed: new work
  // is permitted only when a store is present AND verifies as ON. A pipeline constructed without a
  // store — or holding one that cannot be read — refuses new scans, new evaluation cycles and new
  // paper entries with `operational_state_unavailable` instead of assuming the system is up.
  //
  // `allowUnverifiedOperationalState` is an explicit, construction-time opt-out for library and
  // test contexts that deliberately run without a store. It is never derived from the environment
  // and is ignored in production, so it cannot become a deployed execution bypass.
  //
  // The gate is deliberately separate from the risk gate and the kill switch: turning the system
  // ON never bypasses either of them, and neither of them can turn an unknown state into ON.
  const operationalGate = createOperationalGate({
    operationalState,
    allowUnverifiedOperationalState: allowUnverifiedOperationalState === true || config.allowUnverifiedOperationalState === true,
    nodeEnv: config.nodeEnv
  });
  const isOperational = () => operationalGate.isOperational();
  /** `system_off` for a verified OFF, `operational_state_unavailable` for an unverifiable state. */
  const operationalBlockCode = () => operationalGate.check().code;
  /** Published status label: ON / OFF / unavailable when unverifiable / unmanaged when opted out. */
  const operationalLabel = () => {
    const decision = operationalGate.check().decision;
    if (decision === 'on') return 'ON';
    if (decision === 'off') return 'OFF';
    if (decision === 'unverified_allowed') return 'unmanaged';
    return 'unavailable';
  };
  const riskLimits = { ...DEFAULT_RISK_LIMITS, ...(config.risk ?? {}) };
  const feeBps = config.paper?.feeBps ?? DEFAULT_FEE_BPS;
  const priceMaxAgeMs = config.paper?.priceMaxAgeMs ?? riskLimits.maxDataAgeMs;

  const decisionService = createDecisionService({
    provider: buildProvider(config, provider),
    now,
    maxRationaleLength: config.decision?.maxRationaleLength
  });

  const paperAccount = account ?? createPaperAccount({
    db,
    now,
    initialBalanceUsd: config.paper?.initialBalanceUsd ?? undefined
  });
  paperAccount.ensureInitialized();

  const trustedPrices = priceSource ?? createPriceSource({
    db,
    marketIntelligence,
    maxAgeMs: priceMaxAgeMs,
    now
  });

  const journal = createTradeJournal({ db, now });
  const riskStore = createRiskStateStore({ db, now });

  // Risk-gate encapsulation (L-14): the position manager can only open a position through a
  // risk engine, and the engine needs the manager's portfolio, so the manager receives a
  // forwarder that resolves the engine at call time. A missing engine fails the open closed.
  let risk;
  const riskGate = {
    assess: (input) => risk.assess(input),
    getLimits: () => risk.getLimits(),
    isKillSwitchEngaged: () => risk.isKillSwitchEngaged()
  };

  const positions = createPositionManager({
    db,
    now,
    feeBps,
    slippageBps: config.paper?.slippageBps ?? DEFAULT_SLIPPAGE_BPS,
    maxSlippageBps: riskLimits.maxSlippageBps,
    defaultPositionSizeUsd: config.paper?.positionSizeUsd,
    priceSource: trustedPrices,
    account: paperAccount,
    riskGate,
    requireRiskApproval: true,
    unknownDepthFallbackBps: config.paper?.unknownDepthFallbackBps ?? DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS,
    requireExitLiquidity: Boolean(config.paper?.requireExitLiquidity),
    candidateFilters: { ...DEFAULT_FILTERS, ...(config.market?.filters ?? {}) }
  });

  risk = createRiskEngine({
    limits: riskLimits,
    systemMode,
    killSwitch: Boolean(config.risk?.killSwitch),
    portfolio: positions.portfolio,
    store: riskStore,
    now
  });

  // Net outcome metrics need the exit model so a checkpoint can report fees and slippage.
  const exitModel = Object.freeze({
    feeBps,
    baseSlippageBps: config.paper?.slippageBps ?? DEFAULT_SLIPPAGE_BPS,
    maxSlippageBps: riskLimits.maxSlippageBps,
    unknownDepthFallbackBps: config.paper?.unknownDepthFallbackBps ?? DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS,
    requireExitLiquidity: Boolean(config.paper?.requireExitLiquidity)
  });
  const outcomeMaxGraceMs = config.paper?.outcomeMaxGraceMs ?? DEFAULT_MAX_GRACE_MS;

  const insertDecisionRecord = db.prepare(`
    INSERT INTO decision_records (
      token_address, pair_address, provider, model, decision, confidence, rationale, payload_json, created_at
    ) VALUES (
      @tokenAddress, @pairAddress, @provider, @model, @decision, @confidence, @rationale, @payloadJson, @createdAt
    )
  `);

  const insertRiskRecord = db.prepare(`
    INSERT INTO risk_decisions (
      token_address, intent, allowed, executable, fail_closed, reasons_json, checks_json, limits_json, created_at
    ) VALUES (
      @tokenAddress, @intent, @allowed, @executable, @failClosed, @reasonsJson, @checksJson, @limitsJson, @createdAt
    )
  `);

  function recordDecision({ vector, decision, ok, fallback, errors, at }) {
    const result = insertDecisionRecord.run({
      tokenAddress: vector?.tokenAddress ?? null,
      pairAddress: vector?.pairAddress ?? null,
      provider: decision?.provider ?? decisionService.provider.name,
      model: decision?.model ?? decisionService.provider.model,
      decision: decision?.decision ?? null,
      confidence: Number.isFinite(decision?.confidence) ? decision.confidence : null,
      rationale: decision?.rationale ?? null,
      payloadJson: JSON.stringify({ decision, ok, fallback, errors }),
      createdAt: new Date(at).toISOString()
    });
    return Number(result.lastInsertRowid);
  }

  function recordRisk({ vector, decision, assessment, at }) {
    const result = insertRiskRecord.run({
      tokenAddress: vector?.tokenAddress ?? null,
      intent: decision?.decision ?? null,
      allowed: assessment.allowed ? 1 : 0,
      executable: assessment.executable ? 1 : 0,
      failClosed: assessment.failClosed ? 1 : 0,
      reasonsJson: JSON.stringify(assessment.reasons),
      checksJson: JSON.stringify(assessment.checks),
      limitsJson: JSON.stringify(assessment.limits),
      createdAt: new Date(at).toISOString()
    });
    return Number(result.lastInsertRowid);
  }

  /**
   * Persists outcome checkpoints from real observations only.
   * Called on every monitoring cycle so an earlier `data_unavailable` checkpoint can be
   * recovered by a later valid observation.
   */
  function recordOutcomeCheckpoints({ position, observations = null, at = now() } = {}) {
    const supplied = observations ?? trustedPrices.observationsFor({
      tokenAddress: position.tokenAddress,
      since: position.openedAt,
      until: at
    });
    const usable = (Array.isArray(supplied) ? supplied : []).filter((observation) => {
      const observedAt = Date.parse(observation?.observedAt ?? '');
      if (!Number.isFinite(observedAt) || observedAt > at || at - observedAt > trustedPrices.maxAgeMs) return false;
      return trustedPrices.validateObservation({ observation, tokenAddress: position.tokenAddress, at }).ok;
    });
    const outcomes = recordOutcomes({
      positionId: position.id,
      openedAt: position.openedAt,
      entryPrice: position.entryPrice,
      quantity: position.quantity,
      entryCostUsd: position.sizeUsd + (position.entryFeeUsd ?? 0),
      exitModel,
      observations: usable,
      at,
      checkpoints: config.paper?.outcomeCheckpoints ?? OUTCOME_CHECKPOINTS_MINUTES,
      maxGraceMs: outcomeMaxGraceMs
    });
    saveOutcomes(db, outcomes);
    if (outcomes.some((outcome) => outcome.status !== 'not_due')) {
      journal.append({
        stage: 'outcome',
        positionId: position.id,
        tokenAddress: position.tokenAddress,
        summary: `Outcome checkpoints: ${outcomes.filter((o) => o.status === 'recorded').length} recorded, ${outcomes.filter((o) => o.status === 'data_unavailable').length} without data.`,
        payload: outcomes,
        at
      });
    }
    return outcomes;
  }

  async function evaluateCandidate(candidate, { at = now() } = {}) {
    if (!candidate || typeof candidate !== 'object') {
      throw new TypeError('A normalized market candidate is required for evaluation.');
    }

    // The gate comes first, so a direct call to this exported function cannot start a cycle,
    // contact a decision provider or reach the risk gate while the operational state is not
    // verified ON. A caller that bypasses the HTTP route cannot bypass this.
    const gateDecision = operationalGate.check();
    if (!gateDecision.allowed) {
      return {
        evaluatedAt: new Date(at).toISOString(),
        tokenAddress: candidate?.token?.address ?? null,
        symbol: candidate?.token?.symbol ?? null,
        mode: systemMode,
        liveTradingEnabled: false,
        blocked: true,
        reason: gateDecision.code,
        execution: { executed: false, reason: gateDecision.code }
      };
    }

    const filters = { ...DEFAULT_FILTERS, ...(config.market?.filters ?? {}) };
    const marketFilter = candidate.filter;
    const recomputedFilter = evaluateFilters(candidate, filters);
    const marketQuality = candidate.dataQuality?.status;
    const providerCacheState = candidate.provider?.cacheState;
    const providerFetchedAt = Date.parse(candidate.timestamps?.providerFetchedAt ?? '');
    const observedAt = Date.parse(candidate.timestamps?.observedAt ?? '');
    const candidateIdentityValid = Boolean(address(candidate.token?.address) && address(candidate.pair?.address));
    const freshnessLimit = config.market?.maxFreshnessMs ?? riskLimits.maxDataAgeMs;
    const providerTimeValid = Number.isFinite(providerFetchedAt) && Number.isFinite(observedAt)
      && providerFetchedAt <= observedAt && observedAt <= at
      && at - providerFetchedAt <= freshnessLimit
      && at - observedAt <= freshnessLimit;
    const vector = extractFeatures(candidate, {
      maxFreshnessMs: freshnessLimit,
      now: at
    });
    const eligible = candidateIdentityValid
      && marketFilter?.passed === true && recomputedFilter.passed
      && candidate.dataQuality?.completeness === 100
      && vector.missingFeatures.length === 0
      && marketQuality === 'good' && providerCacheState === 'fresh'
      && providerTimeValid;
    journal.append({
      stage: 'features',
      tokenAddress: vector.tokenAddress,
      summary: `Features extracted for ${vector.symbol ?? vector.tokenAddress ?? 'unknown token'} (${vector.missingFeatures.length} unavailable).`,
      payload: {
        features: vector.features,
        missingFeatures: vector.missingFeatures,
        stale: vector.stale,
        criticalAnomalies: vector.criticalAnomalies,
        freshnessMs: vector.freshnessMs
      },
      at
    });

    if (!eligible || vector.stale) {
      const reasons = [
        ...(!candidateIdentityValid ? ['invalid_candidate_identity'] : []),
        ...(marketFilter?.passed !== true || !recomputedFilter.passed ? ['market_filter_rejected'] : []),
        ...(marketQuality !== 'good' ? ['market_data_quality_untrusted'] : []),
        ...(candidate.dataQuality?.completeness !== 100 || vector.missingFeatures.length > 0 ? ['market_data_incomplete'] : []),
        ...(providerCacheState !== 'fresh' ? ['provider_cache_not_fresh'] : []),
        ...(!providerTimeValid ? ['provider_timestamp_untrusted'] : []),
        ...(vector.stale ? ['stale_market_data'] : [])
      ];
      const blockedDecision = {
        decision: 'REJECT', confidence: 0,
        rationale: 'Candidate failed market eligibility or provenance checks.',
        timestamp: new Date(at).toISOString()
      };
      const decisionRecordId = recordDecision({ vector, decision: blockedDecision, ok: false, fallback: false, errors: reasons, at });
      const assessment = risk.assess({ decision: null, vector });
      const riskRecordId = recordRisk({ vector, decision: null, assessment, at });
      journal.append({
        stage: 'execution_blocked', tokenAddress: vector.tokenAddress,
        summary: `Blocked market candidate: ${reasons.join(', ')}.`, payload: { reasons }, at
      });
      return {
        evaluatedAt: new Date(at).toISOString(), tokenAddress: vector.tokenAddress, symbol: vector.symbol,
        mode: systemMode, liveTradingEnabled: false, eligible: false, rejectionReasons: reasons,
        decision: { ...blockedDecision, recordId: decisionRecordId },
        risk: { ...assessment, recordId: riskRecordId },
        execution: { executed: false, reason: reasons[0] ?? 'market_candidate_ineligible' }
      };
    }

    const openPosition = positions.hasOpenPosition(vector.tokenAddress)
      ? positions.getOpenPositions().find((entry) => entry.tokenAddress === vector.tokenAddress)
      : null;
    const evaluation = await decisionService.decide({ vector, candidate, position: openPosition ?? null });
    const decision = evaluation.decision;
    const decidedAt = Date.parse(decision?.timestamp ?? '');
    const decisionAt = Number.isFinite(decidedAt) ? decidedAt : at;
    const decisionRecordId = recordDecision({
      vector,
      decision,
      ok: evaluation.ok,
      fallback: evaluation.fallback,
      errors: evaluation.errors,
      at: decisionAt
    });

    journal.append({
      stage: 'ai_decision',
      tokenAddress: vector.tokenAddress,
      summary: `${decision?.decision ?? 'NO_DECISION'} (confidence ${decision?.confidence ?? 0}${evaluation.fallback ? ', fallback' : ''})`,
      payload: { decision, fallback: evaluation.fallback, errors: evaluation.errors },
      at: decisionAt
    });

    let trustedEntry = null;
    let riskDecision = decision;
    if (decision?.decision === 'BUY') {
      try {
        trustedEntry = trustedPrices.getTrustedPrice({ tokenAddress: vector.tokenAddress, at });
        if (trustedEntry?.ok && typeof trustedPrices.validateObservation === 'function') {
          const verified = trustedPrices.validateObservation({ observation: trustedEntry, tokenAddress: vector.tokenAddress, at });
          trustedEntry = verified?.ok
            ? { ...trustedEntry, ...verified }
            : { ok: false, code: verified?.code ?? 'price_validation_unavailable' };
        } else if (trustedEntry?.ok) {
          trustedEntry = { ok: false, code: 'price_validation_unavailable' };
        } else if (!trustedEntry) {
          trustedEntry = { ok: false, code: 'price_unavailable' };
        }
      } catch {
        trustedEntry = { ok: false, code: 'price_source_unavailable' };
      }
      if (trustedEntry.ok) riskDecision = { ...decision, proposedEntry: trustedEntry.priceUsd };
    }

    const requestedSize = Number(decision?.proposedPositionSizeUsd ?? config.paper?.positionSizeUsd ?? riskLimits.maxPositionSizeUsd);
    const slippage = quoteSlippageBps({
      sizeUsd: Number.isFinite(requestedSize) ? requestedSize : null,
      liquidityUsd: vector.features.liquidityUsd,
      baseSlippageBps: config.paper?.slippageBps ?? DEFAULT_SLIPPAGE_BPS
    });
    const estimatedDebitUsd = Number.isFinite(requestedSize)
      ? requestedSize * (1 + feeBps / 10_000)
      : null;

    const riskVector = trustedEntry?.ok
      ? { ...vector, trustedEntryPriceUsd: trustedEntry.priceUsd }
      : vector;
    const riskDecisionValid = evaluation.ok && (decision?.decision !== 'BUY' || trustedEntry?.ok);
    const assessment = risk.assess({
      decision: riskDecisionValid ? riskDecision : null,
      vector: riskVector,
      slippageBps: slippage.bps,
      estimatedDebitUsd
    });
    const riskRecordId = recordRisk({ vector: riskVector, decision: riskDecisionValid ? riskDecision : null, assessment, at });

    journal.append({
      stage: 'risk_decision',
      tokenAddress: vector.tokenAddress,
      summary: assessment.allowed
        ? `Risk gate allowed ${assessment.intent ?? 'no action'}`
        : `Risk gate rejected: ${assessment.reasons.map((reason) => reason.code).join(', ')}`,
      payload: { assessment },
      at
    });

    const result = {
      evaluatedAt: new Date(at).toISOString(),
      tokenAddress: vector.tokenAddress,
      symbol: vector.symbol,
      mode: systemMode,
      liveTradingEnabled: false,
      vector: {
        features: vector.features,
        missingFeatures: vector.missingFeatures,
        stale: vector.stale,
        freshnessMs: vector.freshnessMs,
        criticalAnomalies: vector.criticalAnomalies
      },
      decision: { ...decision, fallback: evaluation.fallback, errors: evaluation.errors, recordId: decisionRecordId },
      eligible: true,
      risk: { ...assessment, recordId: riskRecordId, quotedSlippageBps: slippage.bps },
      execution: { executed: false, reason: 'not_executable' }
    };

    if (decision?.decision === 'BUY' && !trustedEntry?.ok) {
      result.execution = { executed: false, reason: trustedEntry?.code ?? 'price_unavailable' };
      journal.append({
        stage: 'execution_blocked', tokenAddress: vector.tokenAddress,
        summary: `Blocked BUY: no trusted entry price (${trustedEntry?.code ?? 'price_unavailable'}).`,
        payload: { code: trustedEntry?.code ?? 'price_unavailable', reason: decision.decision }, at
      });
      return result;
    }

    if (!assessment.executable) {
      const blocked = assessment.allowed === false;
      result.execution = {
        executed: false,
        reason: blocked ? 'risk_rejected' : 'no_actionable_intent',
        reasons: assessment.reasons.map((reason) => reason.code)
      };
      if (blocked) {
        journal.append({
          stage: 'execution_blocked',
          tokenAddress: vector.tokenAddress,
          summary: `Blocked ${assessment.intent} by risk gate: ${assessment.reasons.map((reason) => reason.code).join(', ')}`,
          payload: { intent: assessment.intent, reasons: assessment.reasons, killSwitch: assessment.killSwitch },
          at
        });
      }
      return result;
    }

    if (decision.decision === 'BUY') {
      // Last line of defence directly in front of the only action that can create new exposure: a
      // new paper entry. A caller that reached this point while the state changed to OFF, or became
      // unverifiable, must not open a position.
      if (!isOperational()) {
        result.execution = { executed: false, reason: operationalBlockCode() };
        return result;
      }
      // The reconciliation check runs immediately before the only action that can create new
      // exposure. A corrupted ledger, order, fill or position reference blocks the entry instead
      // of adding another record on top of inconsistent accounting.
      const integrity = accountingIntegrity();
      if (!integrity.ok) {
        const references = [...new Set(integrity.findings
          .filter((finding) => finding.severity === 'critical' || finding.severity === 'error')
          .map((finding) => `${finding.entity}:${finding.reference ?? 'unknown'}`))].slice(0, 5);
        result.execution = {
          executed: false,
          reason: 'accounting_integrity_failed',
          findings: integrity.blockingFindings
        };
        journal.append({
          stage: 'execution_blocked',
          tokenAddress: vector.tokenAddress,
          summary: `Blocked BUY: paper accounting reconciliation found ${integrity.blockingFindings} inconsistent record(s).`,
          payload: { reason: 'accounting_integrity_failed', references },
          at
        });
        return result;
      }
      const opened = positions.openPosition({
        decision: riskDecision,
        decisionRecordId,
        vector: riskVector,
        candidate,
        entryObservation: trustedEntry,
        at,
        writeAudit: ({ position, fill, orderId }) => {
          journal.append({
            stage: 'paper_order', positionId: position.id, tokenAddress: vector.tokenAddress,
            summary: `Simulated buy order ${orderId} filled (${fill.quantity} at ${fill.priceUsd}).`,
            payload: { orderId, decisionRecordId, side: 'buy', simulated: true, status: 'filled', fill }, at
          });
          journal.append({
            stage: 'paper_fill',
            positionId: position.id,
            tokenAddress: vector.tokenAddress,
            summary: `Simulated buy ${fill.quantity} at ${fill.priceUsd} (slippage ${fill.slippageBps} bps, fee ${fill.feeUsd}).`,
            payload: { ...fill, orderId, decisionRecordId },
            at
          });
          journal.append({
            stage: 'position_opened',
            positionId: position.id,
            tokenAddress: vector.tokenAddress,
            summary: `Paper position opened for ${vector.symbol ?? vector.tokenAddress}.`,
            payload: position,
            at
          });
          // The duplicate window starts at the actionable entry, not at every evaluation.
          risk.registerSignal({ tokenAddress: vector.tokenAddress, at });
        }
      });
      if (!opened.opened) {
        result.execution = { executed: false, reason: opened.reason ?? 'paper_fill_rejected', detail: opened.detail ?? null };
        return result;
      }
      result.execution = { executed: true, action: 'paper_buy', position: opened.position, fill: opened.fill, orderId: opened.orderId };
      return result;
    }

    const existing = positions.getOpenPositions().find((entry) => entry.tokenAddress === vector.tokenAddress);
    if (!existing) {
      result.execution = { executed: false, reason: 'no_open_position_to_exit' };
      return result;
    }

    const trusted = trustedPrices.getTrustedPrice({ tokenAddress: vector.tokenAddress, at });
    if (!trusted.ok) {
      result.execution = { executed: false, reason: trusted.code };
      journal.append({
        stage: 'execution_blocked',
        positionId: existing.id,
        tokenAddress: vector.tokenAddress,
        summary: `Blocked ${decision.decision}: no trusted exit price (${trusted.code}).`,
        payload: { code: trusted.code, reason: decision.decision },
        at
      });
      return result;
    }

    const closed = closePaperPosition(existing.id, { reason: 'ai_exit', observation: trusted, at });
    result.execution = {
      executed: Boolean(closed.closed),
      action: 'paper_exit',
      reason: closed.closed ? null : closed.reason,
      priceUsd: closed.closed ? closed.position.exitPrice : null,
      position: closed.closed ? closed.position : existing,
      realizedPnlUsd: closed.realizedPnlUsd ?? null
    };
    return result;
  }

  /**
   * Bounded monitoring cycle: marks open positions with trusted observations, enforces stop-loss
   * and take-profit, records outcome checkpoints and closes at validated prices only.
   *
   * Monitoring and closing stay available while the operational state is OFF, and while it cannot
   * be verified either. Both stop new work; neither freezes an already-open position, so it keeps
   * being marked, protected and accounted for. Nothing here can open a new position.
   *
   * There is no internal timer; a caller (API route now, orchestrator in Phase 4) decides when a
   * cycle runs, and a cycle never exceeds the configured position budget or triggers a new
   * market-discovery scan.
   */
  async function monitorOpenPositions({ at = now(), limit = null } = {}) {
    if (config.paper?.monitorEnabled === false) {
      return { status: 'disabled', reason: 'monitoring_disabled', liveTradingEnabled: false, cycle: [] };
    }

    const budget = boundedInteger(limit ?? config.paper?.maxPositionsPerCycle, 10, MAX_MONITOR_LIMIT);
    const open = positions.getOpenPositions().slice(0, budget);
    const cycle = [];

    for (const position of open) {
      const entry = { positionId: position.id, tokenAddress: position.tokenAddress, symbol: position.symbol };
      const trusted = trustedPrices.getTrustedPrice({ tokenAddress: position.tokenAddress, at });

      if (!trusted.ok) {
        entry.status = trusted.code;
        entry.marked = false;
        entry.outcomes = recordOutcomeCheckpoints({ position, at });
        cycle.push(entry);
        continue;
      }

      const marked = positions.markToMarket({ positionId: position.id, observation: trusted, at });
      entry.status = marked.updated === 1 ? 'marked' : 'mark_skipped';
      entry.priceUsd = trusted.priceUsd;
      entry.priceSource = trusted.source;
      entry.priceAgeMs = trusted.ageMs;
      entry.outcomes = recordOutcomeCheckpoints({ position: positions.getPosition(position.id), at });

      const action = evaluatePositionActions({
        position: positions.getPosition(position.id),
        priceUsd: trusted.priceUsd,
        targetIndex: config.paper?.takeProfitTargetIndex ?? 0
      });
      entry.action = action.action ?? 'hold';

      if (action.action === 'stop_loss' || action.action === 'take_profit') {
        const closed = closePaperPosition(position.id, { reason: action.action, observation: trusted, at });
        entry.closed = Boolean(closed.closed);
        entry.closeReason = closed.closed ? action.action : closed.reason;
        entry.realizedPnlUsd = closed.realizedPnlUsd ?? null;
      }
      cycle.push(entry);
    }

    return {
      status: 'ok',
      mode: systemMode,
      liveTradingEnabled: false,
      monitoredAt: new Date(at).toISOString(),
      monitored: cycle.length,
      openPositionsRemaining: positions.getOpenPositions().length,
      cycle
    };
  }

  /**
   * Safe internal exit interface for automated exits and stop/target execution.
   * The observation must come from the trusted price source; a caller-supplied price is
   * validated for token identity, value, timestamp and freshness before anything is written.
   */
  function closePaperPosition(positionId, { reason = 'manual', observation = null, quantity = null, idempotencyKey = null, at = now(), origin = 'position_close' } = {}) {
    let partialClose = false;
    const closed = positions.closePosition(positionId, {
      observation, reason, quantity, idempotencyKey, at, origin,
      writeAudit: ({ position, fill, orderId, realizedPnlUsd }) => {
        partialClose = position.status === 'open';
        journal.append({
          stage: 'paper_order', positionId: position.id, tokenAddress: position.tokenAddress,
          summary: `Simulated sell order ${orderId} filled (${fill.quantity} at ${fill.priceUsd}).`,
          payload: { orderId, side: 'sell', simulated: true, status: 'filled', fill }, at
        });
        journal.append({
          stage: 'paper_fill', positionId: position.id, tokenAddress: position.tokenAddress,
          summary: `Simulated sell at ${fill.priceUsd} (slippage ${fill.slippageBps} bps, fee ${fill.feeUsd}).`,
          payload: { ...fill, orderId }, at
        });
        if (!partialClose) journal.append({
          stage: 'position_closed', positionId: position.id, tokenAddress: position.tokenAddress,
          summary: `Paper position closed (${reason}) with realized P&L ${realizedPnlUsd}.`,
          payload: { position, realizedPnlUsd }, at
        });
      }
    });

    if (!closed.closed && !closed.partial) return closed;
    if (Number.isFinite(closed.realizedPnlUsd) && closed.realizedPnlUsd < 0) {
      risk.registerLoss({ amountUsd: Math.abs(closed.realizedPnlUsd), at });
    }
    const outcomes = closed.closed ? recordOutcomeCheckpoints({ position: closed.position, at }) : [];
    return { ...closed, outcomes };
  }

  /**
   * Resolves a trusted server-side price for a position and closes it at that price.
   * This is the only path used by the HTTP close route; a client cannot supply a price.
   */
  function closeAtTrustedPrice(positionId, { reason = 'manual_paper_close', quantity = null, idempotencyKey = null, at = now() } = {}) {
    const position = positions.getPosition(positionId);
    if (idempotencyKey !== null) {
      const prior = positions.findCloseRequest(positionId, idempotencyKey);
      if (prior) return positions.closePosition(positionId, { reason, quantity, idempotencyKey, at });
    }
    if (!position) return { closed: false, reason: 'position_not_found', position: null };
    if (position.status !== 'open') return { closed: false, reason: 'position_not_open', position };

    const trusted = trustedPrices.getTrustedPrice({ tokenAddress: position.tokenAddress, at });
    if (!trusted.ok) {
      journal.append({
        stage: 'execution_blocked',
        positionId: position.id,
        tokenAddress: position.tokenAddress,
        summary: `Blocked manual close: no trusted price (${trusted.code}).`,
        payload: { code: trusted.code },
        at
      });
      return { closed: false, reason: trusted.code, position };
    }

    return closePaperPosition(positionId, { reason, observation: trusted, quantity, idempotencyKey, at });
  }

  /**
   * Evaluates at most `limit` candidates from the latest completed scan.
   *
   * Bounded twice: by the candidate limit and by `budgetMs` of wall-clock time. It never starts
   * a market-discovery scan and never queues work, so a caller cannot use it to trigger
   * uncontrolled provider load. When the budget expires the partial result is returned with
   * `status: 'timeout'` instead of silently reporting success.
   */
  async function evaluateLatestScan({ limit = 3, at = now(), budgetMs = null } = {}) {
    // An OFF system starts no evaluation cycle at all: no candidate is read, no decision is
    // recorded and no risk assessment is produced. The same applies when the operational state
    // cannot be verified, which is reported as `operational_state_unavailable`, never as OFF.
    if (!isOperational()) {
      return { status: 'blocked', reason: operationalBlockCode(), evaluations: [] };
    }
    if (!marketIntelligence || typeof marketIntelligence.getLatestScan !== 'function') {
      return { status: 'unavailable', reason: 'market_intelligence_not_configured', evaluations: [] };
    }
    const latest = marketIntelligence.getLatestScan();
    if (!latest) return { status: 'no_scan', reason: 'scan_not_run', evaluations: [] };

    const safeLimit = boundedInteger(limit, 3, 20);
    const budget = Number.isFinite(Number(budgetMs))
      ? Math.max(0, Number(budgetMs))
      : (config.api?.evaluateBudgetMs ?? DEFAULT_EVALUATE_BUDGET_MS);
    const candidates = (latest.candidates ?? []).slice(0, safeLimit);
    const evaluations = [];
    const startedAt = budgetClock();
    let timedOut = false;

    for (const candidate of candidates) {
      // At least one candidate is always attempted; the budget then bounds the remainder.
      if (evaluations.length > 0 && budgetClock() - startedAt >= budget) {
        timedOut = true;
        break;
      }
      evaluations.push(await evaluateCandidate(candidate, { at }));
    }

    return {
      status: timedOut ? 'timeout' : 'ok',
      timedOut,
      budgetMs: budget,
      scannedAt: latest.scannedAt ?? null,
      evaluatedAt: new Date(at).toISOString(),
      evaluatedCount: evaluations.length,
      skippedCount: candidates.length - evaluations.length,
      mode: systemMode,
      liveTradingEnabled: false,
      evaluations
    };
  }

  /** Engages or releases the kill switch and journals the state change. */
  function setKillSwitch(engaged, { reason = null, actor = 'system', at = now() } = {}) {
    const state = risk.setKillSwitch(engaged, { reason, actor });
    journal.append({
      stage: 'system',
      summary: `Kill switch ${state.killSwitch ? 'engaged' : 'released'} by ${actor}${state.reason ? ` (${state.reason})` : ''}.`,
      payload: state,
      at
    });
    return state;
  }

  function getRecentDecisions({ limit = 20 } = {}) {
    const safeLimit = boundedInteger(limit, 20, 200);
    return db.prepare(`
      SELECT id, token_address AS tokenAddress, pair_address AS pairAddress, provider, model,
        decision, confidence, rationale, payload_json AS payloadJson, created_at AS createdAt
      FROM decision_records ORDER BY id DESC LIMIT ?
    `).all(safeLimit).map((row) => ({
      ...row,
      payload: row.payloadJson ? JSON.parse(row.payloadJson) : null,
      payloadJson: undefined
    }));
  }

  function getRecentRiskDecisions({ limit = 20 } = {}) {
    const safeLimit = boundedInteger(limit, 20, 200);
    return db.prepare(`
      SELECT id, token_address AS tokenAddress, intent, allowed, executable, fail_closed AS failClosed,
        reasons_json AS reasonsJson, created_at AS createdAt
      FROM risk_decisions ORDER BY id DESC LIMIT ?
    `).all(safeLimit).map((row) => ({
      ...row,
      allowed: Boolean(row.allowed),
      executable: Boolean(row.executable),
      failClosed: Boolean(row.failClosed),
      reasons: row.reasonsJson ? JSON.parse(row.reasonsJson) : [],
      reasonsJson: undefined
    }));
  }

  function getStatus({ at = now() } = {}) {
    const openPositions = positions.getOpenPositions();
    return {
      phase: 3,
      systemMode,
      liveTradingEnabled: false,
      paperTradingOnly: true,
      // New work requires a verified ON; the risk gate and the kill switch remain independent
      // authorities. `unavailable` means new work is refused because the state is unknown.
      operational: operationalLabel(),
      provider: decisionService.provider,
      killSwitch: risk.isKillSwitchEngaged(),
      killSwitchReason: risk.getKillSwitchReason(),
      riskState: risk.getState(),
      limits: risk.getLimits(),
      openPositions: openPositions.length,
      exposureUsd: positions.exposureUsd(),
      dailyRealizedLossUsd: positions.dailyRealizedLossUsd({ at }),
      account: { ...positions.account.getBalance(), equityUsd: positions.equityUsd() },
      priceSource: { maxAgeMs: trustedPrices.maxAgeMs, trustedOnly: true },
      monitoring: {
        enabled: config.paper?.monitorEnabled !== false,
        maxPositionsPerCycle: boundedInteger(config.paper?.maxPositionsPerCycle, 10, MAX_MONITOR_LIMIT),
        takeProfitTargetIndex: config.paper?.takeProfitTargetIndex ?? 0,
        scheduled: false
      },
      outcomeCheckpointsMinutes: config.paper?.outcomeCheckpoints ?? OUTCOME_CHECKPOINTS_MINUTES,
      // Explicit semantics for the two published return metrics.
      outcomeMetrics: {
        gross: 'grossReturnPct',
        grossIncludes: 'price move from the slippage-inclusive entry fill, fees excluded',
        net: 'netReturnPct',
        netIncludes: 'simulated exit fee and exit slippage against the fully loaded entry cost',
        netAvailableWhen: 'pool depth is known, or the configured unknown-depth fallback is allowed',
        legacyAlias: 'returnPct === grossReturnPct'
      },
      exitExecution: {
        poolImpactModel: 'base_spread_plus_size_over_depth',
        unknownDepthFallbackBps: config.paper?.unknownDepthFallbackBps ?? DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS,
        requireExitLiquidity: Boolean(config.paper?.requireExitLiquidity),
        maxObservationGraceMs: outcomeMaxGraceMs
      },
      requestProtection: {
        evaluateBudgetMs: config.api?.evaluateBudgetMs ?? DEFAULT_EVALUATE_BUDGET_MS,
        evaluateMinIntervalMs: config.api?.evaluateMinIntervalMs ?? 1_000,
        evaluateMaxConcurrent: config.api?.evaluateMaxConcurrent ?? 1,
        evaluateMaxCandidates: config.api?.evaluateMaxCandidates ?? 20
      }
    };
  }

  /**
   * Read-only accounting integrity check shared by the read endpoint and the new-entry gate.
   * `ok` means "no inconsistent record was found"; an empty account is consistent, so the first
   * simulated entry is never blocked merely because no history exists yet.
   */
  function accountingIntegrity() {
    let report;
    try {
      report = reconcilePaperAccounting({ db });
    } catch {
      return {
        ok: false,
        findings: [{
          severity: 'critical',
          entity: 'accounting',
          reference: 'unavailable',
          explanation: 'Paper accounting could not be reconciled from the database.'
        }],
        blockingFindings: 1,
        unsupported: [],
        checked: { positions: null, orders: null, fills: null, ledgerEntries: null, journalEntries: null, account: null },
        readOnly: true,
        errorCode: 'accounting_integrity_unavailable'
      };
    }
    const findings = Array.isArray(report.findings) ? report.findings : [];
    const blocking = findings.filter((finding) => finding.severity === 'critical' || finding.severity === 'error');
    return { ...report, ok: blocking.length === 0, blockingFindings: blocking.length, findings };
  }

  return {
    evaluateCandidate,
    evaluateLatestScan,
    monitorOpenPositions,
    closePaperPosition,
    closeAtTrustedPrice,
    recordOutcomeCheckpoints,
    setKillSwitch,
    getOutcomes: (positionId) => getOutcomes(db, positionId),
    getRecentDecisions,
    getRecentRiskDecisions,
    getStatus,
    reconcileAccounting: () => reconcilePaperAccounting({ db }),
    getAccountingIntegrity: accountingIntegrity,
    // Read-only handle only: an exported pipeline cannot open a position without the risk gate
    // because the raw manager (with its `openPosition`) is never handed out (L-14).
    positions: positions.readonly,
    risk,
    journal,
    account: positions.account,
    priceSource: trustedPrices,
    provider: decisionService.provider
  };
}

module.exports = {
  DEFAULT_EVALUATE_BUDGET_MS,
  createIntelligencePipeline,
  extractFeatures,
  FEATURE_KEYS,
  createDecisionService,
  createHeuristicProvider,
  createHttpDecisionProvider,
  normalizeDecision,
  ALLOWED_DECISIONS,
  createRequestGuard,
  createRiskEngine,
  DEFAULT_RISK_LIMITS,
  EMPTY_PORTFOLIO,
  createRiskStateStore,
  createPositionManager,
  createPaperAccount,
  createTradeJournal,
  JOURNAL_STAGES,
  OUTCOME_CHECKPOINTS_MINUTES,
  DEFAULT_MAX_GRACE_MS,
  DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS,
  planOutcomes,
  recordOutcomes,
  saveOutcomes,
  getOutcomes,
  createPriceSource,
  evaluatePositionActions,
  ACTIONS,
  quoteSlippageBps,
  simulateFill,
  DEFAULT_FEE_BPS,
  DEFAULT_SLIPPAGE_BPS
};
