const { DEFAULT_FEE_BPS, DEFAULT_SLIPPAGE_BPS, quoteSlippageBps, simulateFill } = require('./execution');
const { createPaperAccount } = require('./account');
const { DEFAULT_FILTERS, evaluateFilters } = require('../market/filters');
const { extractFeatures } = require('../intelligence/features');
const { address } = require('../market/normalize');

const OPEN_STATUS = 'open';
const CLOSED_STATUS = 'closed';
const MAX_LIST_LIMIT = 500;

/**
 * Extra spread charged when pool depth is unknown. Entry and exit legs are never allowed to
 * assume zero impact: with the default 150 bps base spread this puts an unmeasured fill at
 * 300 bps, exactly the default slippage ceiling, so a tighter ceiling rejects it instead.
 */
const DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS = 150;

class PositionConflictError extends Error {
  constructor(code, detail = null) {
    super(`Paper position operation aborted: ${code}`);
    this.name = 'PositionConflictError';
    this.code = code;
    this.detail = detail;
  }
}

function round(value, decimals) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function toPosition(row) {
  if (!row) return null;
  return {
    id: row.id,
    tokenAddress: row.tokenAddress,
    pairAddress: row.pairAddress,
    symbol: row.symbol,
    status: row.status,
    entryPrice: row.entryPrice,
    currentPrice: row.currentPrice,
    quantity: row.quantity,
    remainingQuantity: row.remainingQuantity,
    sizeUsd: row.sizeUsd,
    stopPrice: row.stopPrice,
    targetPrices: row.targetPrices,
    entryFeeUsd: row.entryFeeUsd,
    exitPrice: row.exitPrice,
    exitReason: row.exitReason,
    realizedPnlUsd: row.realizedPnlUsd,
    unrealizedPnlUsd: row.unrealizedPnlUsd,
    openedAt: row.openedAt,
    updatedAt: row.updatedAt,
    closedAt: row.closedAt,
    simulated: true
  };
}

const POSITION_COLUMNS = `
  id, token_address AS tokenAddress, pair_address AS pairAddress, symbol, status,
  entry_price AS entryPrice, current_price AS currentPrice, quantity,
  size_usd AS sizeUsd, remaining_quantity AS remainingQuantity, stop_price AS stopPrice, target_prices_json AS targetPricesJson,
  entry_fee_usd AS entryFeeUsd, exit_price AS exitPrice, exit_reason AS exitReason,
  realized_pnl_usd AS realizedPnlUsd, unrealized_pnl_usd AS unrealizedPnlUsd,
  opened_at AS openedAt, updated_at AS updatedAt, closed_at AS closedAt
`;

/**
 * Paper position manager.
 *
 * Positions, simulated fills and P&L are stored locally in SQLite. Nothing here can sign,
 * broadcast or touch a wallet; every row is explicitly marked as simulated.
 *
 * Two invariants are enforced structurally:
 *  - opening a position, its entry fill, the account debit and any audit write commit or
 *    roll back together, and the same holds for a close with its exit fill and audit write;
 *  - an exit or mark-to-market price can only come from a validated observation produced by the
 *    trusted price source. Without a price source the operation fails closed instead of
 *    accepting a caller-supplied price.
 */
function createPositionManager({
  db,
  now = Date.now,
  feeBps = DEFAULT_FEE_BPS,
  slippageBps = DEFAULT_SLIPPAGE_BPS,
  maxSlippageBps = 300,
  defaultPositionSizeUsd = 25,
  priceSource = null,
  account = null,
  riskGate = null,
  requireRiskApproval = true,
  unknownDepthFallbackBps = DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS,
  requireExitLiquidity = false,
  initialBalanceUsd = undefined,
  candidateFilters = DEFAULT_FILTERS
} = {}) {
  if (!db) throw new Error('A database connection is required for paper positions.');

  const paperAccount = account ?? createPaperAccount({
    db,
    now,
    ...(initialBalanceUsd === undefined ? {} : { initialBalanceUsd })
  });
  paperAccount.ensureInitialized();

  const selectPosition = db.prepare(`SELECT ${POSITION_COLUMNS} FROM paper_positions WHERE id = ?`);
  const selectOpen = db.prepare(`SELECT ${POSITION_COLUMNS} FROM paper_positions WHERE status = 'open' ORDER BY opened_at DESC, id DESC`);
  const selectRecent = db.prepare(`SELECT ${POSITION_COLUMNS} FROM paper_positions ORDER BY opened_at DESC, id DESC LIMIT ?`);
  const selectRecentByStatus = db.prepare(`SELECT ${POSITION_COLUMNS} FROM paper_positions WHERE status = ? ORDER BY opened_at DESC, id DESC LIMIT ?`);
  const selectOpenForToken = db.prepare(`SELECT ${POSITION_COLUMNS} FROM paper_positions WHERE status = 'open' AND token_address = ? LIMIT 1`);
  const selectFills = db.prepare(`
    SELECT id, order_id AS orderId, position_id AS positionId, side, simulated, reference_price_usd AS referencePriceUsd,
      price_usd AS priceUsd, quantity, notional_usd AS notionalUsd, fee_usd AS feeUsd,
      slippage_bps AS slippageBps, slippage_usd AS slippageUsd, reason, executed_at AS executedAt
    FROM paper_fills WHERE position_id = ? ORDER BY id ASC
  `);

  const insertPosition = db.prepare(`
    INSERT INTO paper_positions (
      token_address, pair_address, symbol, status, entry_price, current_price, quantity, remaining_quantity,
      size_usd, stop_price, target_prices_json, entry_fee_usd, unrealized_pnl_usd,
      ai_decision_json, risk_decision_json, features_json, opened_at, updated_at
    ) VALUES (
      @tokenAddress, @pairAddress, @symbol, 'open', @entryPrice, @currentPrice, @quantity, @remainingQuantity,
      @sizeUsd, @stopPrice, @targetPricesJson, @entryFeeUsd, @unrealizedPnlUsd,
      @aiDecisionJson, @riskDecisionJson, @featuresJson, @openedAt, @updatedAt
    )
  `);

  const insertFill = db.prepare(`
    INSERT INTO paper_fills (
      order_id, position_id, token_address, side, simulated, reference_price_usd, price_usd,
      quantity, notional_usd, fee_usd, slippage_bps, slippage_usd, reason, executed_at
    ) VALUES (
      @orderId, @positionId, @tokenAddress, @side, 1, @referencePriceUsd, @priceUsd,
      @quantity, @notionalUsd, @feeUsd, @slippageBps, @slippageUsd, @reason, @executedAt
    )
  `);
  const insertOrder = db.prepare(`
    INSERT INTO paper_orders (
      position_id, decision_record_id, token_address, side, simulated, status,
      requested_quantity, filled_quantity, reference_price_usd, fill_price_usd,
      fee_usd, origin, created_at
    ) VALUES (
      @positionId, @decisionRecordId, @tokenAddress, @side, 1, 'filled',
      @requestedQuantity, @filledQuantity, @referencePriceUsd, @fillPriceUsd,
      @feeUsd, @origin, @createdAt
    )
  `);
  const insertCloseOrder = db.prepare(`
    INSERT INTO paper_orders (
      position_id, decision_record_id, token_address, side, simulated, status,
      requested_quantity, filled_quantity, reference_price_usd, fill_price_usd,
      fee_usd, origin, created_at, idempotency_key, closes_position
    ) VALUES (
      @positionId, NULL, @tokenAddress, 'sell', 1, 'filled',
      @requestedQuantity, @filledQuantity, @referencePriceUsd, @fillPriceUsd,
      @feeUsd, @origin, @createdAt, @idempotencyKey, @closesPosition
    )
    ON CONFLICT(idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
  `);
  const selectCloseOrderByKey = db.prepare(`
    SELECT id, position_id AS positionId, side, status, requested_quantity AS requestedQuantity,
      filled_quantity AS filledQuantity, origin, created_at AS createdAt,
      closes_position AS closesPosition,
      (SELECT reason FROM paper_fills WHERE order_id = paper_orders.id LIMIT 1) AS reason
    FROM paper_orders WHERE idempotency_key = ?
  `);

  function hydrate(row) {
    if (!row) return null;
    return toPosition({
      ...row,
      targetPrices: row.targetPricesJson ? JSON.parse(row.targetPricesJson) : []
    });
  }

  function getPosition(positionId) {
    return hydrate(selectPosition.get(Number(positionId)));
  }

  function getOpenPositions() {
    return selectOpen.all().map((row) => hydrate(row));
  }

  function listPositions({ limit = 50, status = null } = {}) {
    const safeLimit = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(limit)));
    const rows = status ? selectRecentByStatus.all(status, safeLimit) : selectRecent.all(safeLimit);
    return rows.map((row) => hydrate(row));
  }

  function getFills(positionId) {
    return selectFills.all(Number(positionId));
  }

  /** Validates a price observation through the trusted price source. Fails closed without one. */
  function validatePriceObservation({ observation, tokenAddress, at }) {
    if (!priceSource || typeof priceSource.validateObservation !== 'function') {
      return { ok: false, code: 'price_validation_unavailable' };
    }
    return priceSource.validateObservation({ observation, tokenAddress, at });
  }

  function openPosition({ decision, decisionRecordId = null, vector = null, candidate = null, entryObservation = null, at = now(), origin = 'decision_entry', writeAudit = null } = {}) {
    if (!decision || typeof decision !== 'object') {
      throw new Error('A validated decision is required to open a paper position.');
    }
    const tokenAddress = address(candidate?.token?.address);
    if (decision.decision !== 'BUY') return { opened: false, reason: 'invalid_paper_entry_decision' };
    const providerFetchedAt = Date.parse(candidate?.timestamps?.providerFetchedAt ?? '');
    const observedAt = Date.parse(candidate?.timestamps?.observedAt ?? '');
    const recomputedFilter = candidate ? evaluateFilters(candidate, candidateFilters) : { passed: false };
    const freshnessLimit = candidateFilters?.maxFreshnessMs ?? priceSource?.maxAgeMs ?? 120_000;
    const trustedVector = candidate && typeof candidate === 'object'
      ? extractFeatures(candidate, { maxFreshnessMs: freshnessLimit, now: at })
      : null;
    const candidateEligible = Boolean(tokenAddress && address(candidate?.pair?.address))
      && (!vector?.tokenAddress || address(vector.tokenAddress) === tokenAddress)
      && typeof candidate?.provider?.source === 'string' && candidate.provider.source.trim().length > 0
      && candidate?.filter?.passed === true && recomputedFilter.passed
      && candidate?.dataQuality?.status === 'good'
      && candidate?.dataQuality?.completeness === 100
      && candidate?.provider?.cacheState === 'fresh'
      && Number.isFinite(providerFetchedAt) && Number.isFinite(observedAt)
      && providerFetchedAt <= observedAt && observedAt <= at
      && at - providerFetchedAt <= freshnessLimit
      && at - observedAt <= freshnessLimit
      && trustedVector?.missingFeatures.length === 0
      && trustedVector?.stale === false;
    if (!candidateEligible) return { opened: false, reason: 'market_candidate_ineligible' };
    if (hasOpenPosition(tokenAddress)) return { opened: false, reason: 'position_already_open' };
    if (requireRiskApproval && (!riskGate || typeof riskGate.assess !== 'function')) {
      return { opened: false, reason: 'risk_gate_unavailable' };
    }
    const trustedEntry = validatePriceObservation({ observation: entryObservation, tokenAddress, at });
    if (!trustedEntry.ok) return { opened: false, reason: trustedEntry.code };
    if (!Number.isFinite(trustedEntry.priceUsd) || trustedEntry.priceUsd <= 0) {
      return { opened: false, reason: 'invalid_price' };
    }
    const entryPrice = trustedEntry.priceUsd;
    const sizeUsd = Number(decision.proposedPositionSizeUsd ?? defaultPositionSizeUsd);
    const liquidityUsd = trustedEntry.liquidityUsd ?? trustedVector.features.liquidityUsd ?? null;

    // Risk-gate encapsulation: this function cannot open a position without a permitted,
    // executable BUY assessment from a risk engine.
    if (requireRiskApproval) {
      const quotedEntry = quoteSlippageBps({
        sizeUsd: Number.isFinite(sizeUsd) ? sizeUsd : null,
        liquidityUsd,
        baseSlippageBps: slippageBps + (Number(liquidityUsd) > 0 ? 0 : unknownDepthFallbackBps)
      });
      const assessment = riskGate.assess({
        decision: { ...decision, proposedEntry: trustedEntry.priceUsd },
        vector: { ...trustedVector, trustedEntryPriceUsd: trustedEntry.priceUsd },
        slippageBps: quotedEntry.bps,
        estimatedDebitUsd: Number.isFinite(sizeUsd) ? sizeUsd * (1 + feeBps / 10_000) : null
      });
      if (!assessment.executable) {
        return { opened: false, reason: 'risk_rejected', assessment };
      }
    }

    const fill = simulateFill({
      side: 'buy',
      priceUsd: entryPrice,
      sizeUsd,
      liquidityUsd: Number(liquidityUsd) > 0 ? Number(liquidityUsd) : null,
      baseSlippageBps: slippageBps + (Number(liquidityUsd) > 0 ? 0 : unknownDepthFallbackBps),
      feeBps,
      maxSlippageBps
    });
    if (fill.status !== 'filled') {
      return { opened: false, reason: fill.reason, fill };
    }

    const openedAt = new Date(at).toISOString();
    const targetPrices = Array.isArray(decision.proposedTargets) ? decision.proposedTargets : [];

    const commit = db.transaction(() => {
      const result = insertPosition.run({
        tokenAddress,
        pairAddress: trustedVector.pairAddress,
        symbol: trustedVector.symbol,
        entryPrice: fill.priceUsd,
        currentPrice: fill.priceUsd,
        quantity: fill.quantity,
        remainingQuantity: fill.quantity,
        sizeUsd: fill.notionalUsd,
        stopPrice: Number.isFinite(Number(decision.proposedStop)) ? Number(decision.proposedStop) : null,
        targetPricesJson: JSON.stringify(targetPrices),
        entryFeeUsd: fill.feeUsd,
        unrealizedPnlUsd: round(-fill.feeUsd, 6),
        aiDecisionJson: JSON.stringify(decision),
        riskDecisionJson: null,
        featuresJson: JSON.stringify(trustedVector),
        openedAt,
        updatedAt: openedAt
      });

      const positionId = Number(result.lastInsertRowid);
      const orderResult = insertOrder.run({
        positionId,
        decisionRecordId: Number.isSafeInteger(Number(decisionRecordId)) && Number(decisionRecordId) > 0 ? Number(decisionRecordId) : null,
        tokenAddress,
        side: 'buy',
        requestedQuantity: fill.quantity,
        filledQuantity: fill.quantity,
        referencePriceUsd: fill.referencePriceUsd,
        fillPriceUsd: fill.priceUsd,
        feeUsd: fill.feeUsd,
        origin: String(origin).slice(0, 40),
        createdAt: openedAt
      });
      const orderId = Number(orderResult.lastInsertRowid);
      insertFill.run({
        orderId,
        positionId,
        tokenAddress,
        side: 'buy',
        referencePriceUsd: fill.referencePriceUsd,
        priceUsd: fill.priceUsd,
        quantity: fill.quantity,
        notionalUsd: fill.notionalUsd,
        feeUsd: fill.feeUsd,
        slippageBps: fill.slippageBps,
        slippageUsd: fill.slippageUsd,
        reason: 'paper_entry',
        executedAt: openedAt
      });

      paperAccount.debit({
        amountUsd: fill.notionalUsd,
        feeUsd: fill.feeUsd,
        positionId,
        tokenAddress,
        detail: 'paper_entry',
        at
      });

      const position = getPosition(positionId);
      if (typeof writeAudit === 'function') writeAudit({ position, fill, orderId, account: paperAccount });
      return { opened: true, position, fill, orderId };
    });

    try {
      return commit();
    } catch (error) {
      if (error?.name === 'InsufficientPaperBalanceError') {
        return {
          opened: false,
          reason: 'insufficient_paper_balance',
          detail: { requiredUsd: error.requiredUsd, availableUsd: error.availableUsd }
        };
      }
      throw error;
    }
  }

  function markToMarket({ positionId = null, tokenAddress = null, observation = null, at = now() } = {}) {
    const targets = positionId !== null
      ? [getPosition(positionId)].filter(Boolean)
      : getOpenPositions().filter((position) => position.tokenAddress === tokenAddress);
    if (!targets.length) return { updated: 0, positions: [], code: 'position_not_found' };

    const validated = validatePriceObservation({
      observation,
      tokenAddress: targets[0].tokenAddress,
      at
    });
    if (!validated.ok) return { updated: 0, positions: [], code: validated.code };

    const updatedAt = new Date(at).toISOString();
    const update = db.prepare(`
      UPDATE paper_positions
      SET current_price = @currentPrice, unrealized_pnl_usd = @unrealizedPnlUsd, updated_at = @updatedAt
      WHERE id = @id AND status = 'open'
    `);

    const commit = db.transaction(() => {
      const positions = [];
      for (const position of targets) {
        const remaining = position.remainingQuantity ?? position.quantity;
        const remainingBasis = (position.sizeUsd + position.entryFeeUsd) * (remaining / position.quantity);
        const unrealized = remaining * validated.priceUsd - remainingBasis;
        const result = update.run({
          id: position.id,
          currentPrice: validated.priceUsd,
          unrealizedPnlUsd: round(unrealized, 6),
          updatedAt
        });
        if (result.changes !== 1) continue;
        positions.push(getPosition(position.id));
      }
      return { updated: positions.length, positions, price: validated };
    });

    const outcome = commit();
    return { ...outcome, code: outcome.updated ? null : 'position_not_open' };
  }

  /**
   * Closes a paper position at a validated observation price.
   *
   * The state update is guarded by `status = 'open'`; if the row was already closed the whole
   * transaction aborts, so two competing closes cannot both record a sell fill.
   */
  function closePosition(positionId, { observation = null, reason = 'manual', quantity = null, idempotencyKey = null, at = now(), origin = 'position_close', writeAudit = null } = {}) {
    const position = getPosition(positionId);
    if (idempotencyKey !== null
      && (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey))) {
      return { closed: false, reason: 'invalid_idempotency_key', position };
    }
    const requestKey = idempotencyKey === null || !position ? null : `paper-close:${position.id}:${idempotencyKey}`;
    const priorOrder = requestKey ? selectCloseOrderByKey.get(requestKey) : null;
    const requestedQuantity = quantity === null
      ? (priorOrder ? Number(priorOrder.requestedQuantity) : position?.remainingQuantity)
      : Number(quantity);
    if (priorOrder) {
      const priorIsFinal = Number(priorOrder.closesPosition) === 1;
      const sameRequestedQuantity = quantity === null
        ? priorIsFinal
        : Number(priorOrder.requestedQuantity) === requestedQuantity;
      if (!sameRequestedQuantity
        || priorOrder.origin !== String(origin).slice(0, 40)
        || priorOrder.reason !== String(reason).slice(0, 120)) {
        return { closed: false, reason: 'idempotency_key_conflict', position };
      }
      return {
        closed: false, partial: !priorIsFinal, reason: 'duplicate_close_request',
        idempotent: true, orderId: Number(priorOrder.id), position
      };
    }
    if (!position) return { closed: false, reason: 'position_not_found', position: null };
    if (position.status !== OPEN_STATUS) return { closed: false, reason: 'position_not_open', position };
    if (!Number.isFinite(requestedQuantity) || requestedQuantity <= 0 || requestedQuantity > position.remainingQuantity) {
      return { closed: false, reason: 'invalid_close_quantity', position };
    }
    const isRequestedPartial = requestedQuantity < position.remainingQuantity - 1e-12;
    if (isRequestedPartial && idempotencyKey === null) {
      return { closed: false, reason: 'idempotency_key_required', position };
    }

    const validated = validatePriceObservation({ observation, tokenAddress: position.tokenAddress, at });
    if (!validated.ok) return { closed: false, reason: validated.code, position };

    // Exit legs never assume zero pool impact: a known pool charges measured impact, and an
    // unknown pool charges a documented fallback (or is rejected when policy requires depth).
    const knownDepth = Number(validated.liquidityUsd) > 0;
    if (!knownDepth && requireExitLiquidity) {
      return { closed: false, reason: 'exit_liquidity_unavailable', position };
    }
    const exitBaseSlippageBps = slippageBps + (knownDepth ? 0 : unknownDepthFallbackBps);
    const exitLiquidityUsd = knownDepth ? Number(validated.liquidityUsd) : null;

    const fill = simulateFill({
      side: 'sell',
      priceUsd: validated.priceUsd,
      quantity: requestedQuantity,
      liquidityUsd: exitLiquidityUsd,
      baseSlippageBps: exitBaseSlippageBps,
      feeBps,
      maxSlippageBps
    });
    if (fill.status !== 'filled') {
      return { closed: false, reason: fill.reason, position, fill };
    }
    fill.depth = knownDepth ? 'known' : 'unknown_fallback';

    const closedAt = new Date(at).toISOString();
    const isFinalClose = requestedQuantity >= position.remainingQuantity - 1e-12;
    const proportion = requestedQuantity / position.quantity;
    const entryCostUsd = (position.sizeUsd + position.entryFeeUsd) * proportion;
    const realizedDeltaUsd = round(fill.netProceedsUsd - entryCostUsd, 6);
    const realizedPnlUsd = round((position.realizedPnlUsd ?? 0) + realizedDeltaUsd, 6);
    const remainingQuantity = isFinalClose ? 0 : position.remainingQuantity - requestedQuantity;
    const remainingEntryBasisUsd = (position.sizeUsd + position.entryFeeUsd) * (remainingQuantity / position.quantity);
    const unrealizedPnlUsd = isFinalClose
      ? 0
      : round(remainingQuantity * position.currentPrice - remainingEntryBasisUsd, 6);

    const commit = db.transaction(() => {
      const updated = db.prepare(`
        UPDATE paper_positions
        SET status = @status, remaining_quantity = @remainingQuantity,
          exit_price = CASE WHEN @isFinalClose = 1 THEN @exitPrice ELSE NULL END,
          exit_reason = CASE WHEN @isFinalClose = 1 THEN @exitReason ELSE NULL END,
          realized_pnl_usd = @realizedPnlUsd, unrealized_pnl_usd = @unrealizedPnlUsd, current_price = @exitPrice,
          closed_at = CASE WHEN @isFinalClose = 1 THEN @closedAt ELSE NULL END, updated_at = @closedAt
        WHERE id = @id AND status = 'open' AND COALESCE(remaining_quantity, quantity) = @previousRemaining
      `).run({
        id: position.id,
        status: isFinalClose ? CLOSED_STATUS : OPEN_STATUS,
        remainingQuantity,
        exitPrice: fill.priceUsd,
        exitReason: String(reason).slice(0, 120),
        realizedPnlUsd,
        unrealizedPnlUsd,
        isFinalClose: isFinalClose ? 1 : 0,
        closedAt,
        previousRemaining: position.remainingQuantity
      });

      if (updated.changes !== 1) {
        throw new PositionConflictError('position_not_open', { positionId: position.id });
      }

      const orderResult = insertCloseOrder.run({
        positionId: position.id,
        tokenAddress: position.tokenAddress,
        requestedQuantity,
        filledQuantity: fill.quantity,
        referencePriceUsd: fill.referencePriceUsd,
        fillPriceUsd: fill.priceUsd,
        feeUsd: fill.feeUsd,
        origin: String(origin).slice(0, 40),
        createdAt: closedAt,
        idempotencyKey: requestKey,
        closesPosition: isFinalClose ? 1 : 0
      });
      if (orderResult.changes !== 1) {
        throw new PositionConflictError('duplicate_close_request', { positionId: position.id });
      }
      const orderId = Number(orderResult.lastInsertRowid);
      insertFill.run({
        orderId,
        positionId: position.id,
        tokenAddress: position.tokenAddress,
        side: 'sell',
        referencePriceUsd: fill.referencePriceUsd,
        priceUsd: fill.priceUsd,
        quantity: fill.quantity,
        notionalUsd: fill.notionalUsd,
        feeUsd: fill.feeUsd,
        slippageBps: fill.slippageBps,
        slippageUsd: fill.slippageUsd,
        reason: String(reason).slice(0, 120),
        executedAt: closedAt
      });

      paperAccount.credit({
        amountUsd: fill.notionalUsd,
        feeUsd: fill.feeUsd,
        entryCostUsd,
        positionId: position.id,
        tokenAddress: position.tokenAddress,
        detail: String(reason).slice(0, 120),
        at
      });

      const updatedPosition = getPosition(position.id);
      if (typeof writeAudit === 'function') {
        writeAudit({ position: updatedPosition, fill, orderId, realizedPnlUsd: realizedDeltaUsd, price: validated });
      }
      return {
        closed: isFinalClose, partial: !isFinalClose, position: updatedPosition, fill, orderId,
        realizedPnlUsd: realizedDeltaUsd, cumulativeRealizedPnlUsd: updatedPosition.realizedPnlUsd, price: validated
      };
    });

    try {
      return commit();
    } catch (error) {
      if (error instanceof PositionConflictError) {
        return { closed: false, reason: error.code, position: getPosition(positionId) };
      }
      throw error;
    }
  }

  function exposureUsd() {
    const row = db.prepare(`SELECT COALESCE(SUM(
      size_usd * COALESCE(remaining_quantity, quantity) / quantity
    ), 0) AS exposure FROM paper_positions WHERE status = 'open'`).get();
    return round(Number(row?.exposure ?? 0), 6);
  }

  function dailyRealizedLossUsd({ at = now() } = {}) {
    const startOfDay = new Date(at);
    startOfDay.setUTCHours(0, 0, 0, 0);
    const row = db.prepare(`
      WITH opening AS (
        SELECT position_id, quantity AS entry_quantity, notional_usd AS entry_notional, fee_usd AS entry_fee
        FROM paper_fills WHERE side = 'buy' AND simulated = 1
      ), daily_exits AS (
        SELECT fill.position_id, fill.quantity, fill.notional_usd, fill.fee_usd,
          opening.entry_quantity, opening.entry_notional, opening.entry_fee
        FROM paper_fills AS fill
        JOIN opening ON opening.position_id = fill.position_id
        WHERE fill.side = 'sell' AND fill.simulated = 1 AND fill.executed_at >= ?
      )
      SELECT COALESCE(SUM(notional_usd - fee_usd
        - (entry_notional + entry_fee) * quantity / entry_quantity), 0) AS pnl
      FROM daily_exits
    `).get(startOfDay.toISOString());
    return round(Math.abs(Math.min(0, Number(row?.pnl ?? 0))), 6);
  }

  function hasOpenPosition(tokenAddress) {
    if (!tokenAddress) return false;
    return Boolean(selectOpenForToken.get(tokenAddress));
  }

  /** Simulated equity: cash plus the marked value of open positions, gross of exit fees. */
  function equityUsd() {
    const openPositions = getOpenPositions();
    const markedValue = openPositions.reduce(
      (total, position) => total + (position.remainingQuantity ?? position.quantity) * (position.currentPrice ?? position.entryPrice),
      0
    );
    return round(paperAccount.availableCashUsd() + markedValue, 6);
  }

  // Read-only view: deliberately exposes no position-opening, closing or balance-moving path, so
  // an exported handle cannot bypass the risk gate, the price validation or the account checks.
  const readonlyAccount = Object.freeze({
    getBalance: paperAccount.getBalance,
    availableCashUsd: paperAccount.availableCashUsd,
    getEntries: paperAccount.getEntries,
    simulated: true
  });

  const readonlyView = Object.freeze({
    getPosition,
    getOpenPositions,
    listPositions,
    getFills,
    exposureUsd,
    dailyRealizedLossUsd,
    hasOpenPosition,
    equityUsd,
    account: readonlyAccount
  });

  return {
    openPosition,
    closePosition,
    findCloseRequest: (positionId, idempotencyKey) => {
      if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)) return null;
      return selectCloseOrderByKey.get(`paper-close:${Number(positionId)}:${idempotencyKey}`) ?? null;
    },
    markToMarket,
    getPosition,
    getOpenPositions,
    listPositions,
    getFills,
    exposureUsd,
    dailyRealizedLossUsd,
    hasOpenPosition,
    equityUsd,
    readonly: readonlyView,
    account: paperAccount,
    portfolio: {
      openPositions: getOpenPositions,
      exposureUsd,
      dailyRealizedLossUsd,
      hasOpenPosition,
      availableCashUsd: paperAccount.availableCashUsd
    }
  };
}

module.exports = {
  OPEN_STATUS,
  CLOSED_STATUS,
  DEFAULT_UNKNOWN_DEPTH_FALLBACK_BPS,
  PositionConflictError,
  createPositionManager
};
