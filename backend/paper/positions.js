const { DEFAULT_FEE_BPS, DEFAULT_SLIPPAGE_BPS, quoteSlippageBps, simulateFill } = require('./execution');
const { createPaperAccount } = require('./account');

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
  size_usd AS sizeUsd, stop_price AS stopPrice, target_prices_json AS targetPricesJson,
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
  initialBalanceUsd = undefined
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
    SELECT id, position_id AS positionId, side, simulated, reference_price_usd AS referencePriceUsd,
      price_usd AS priceUsd, quantity, notional_usd AS notionalUsd, fee_usd AS feeUsd,
      slippage_bps AS slippageBps, slippage_usd AS slippageUsd, reason, executed_at AS executedAt
    FROM paper_fills WHERE position_id = ? ORDER BY id ASC
  `);

  const insertPosition = db.prepare(`
    INSERT INTO paper_positions (
      token_address, pair_address, symbol, status, entry_price, current_price, quantity,
      size_usd, stop_price, target_prices_json, entry_fee_usd, unrealized_pnl_usd,
      ai_decision_json, risk_decision_json, features_json, opened_at, updated_at
    ) VALUES (
      @tokenAddress, @pairAddress, @symbol, 'open', @entryPrice, @currentPrice, @quantity,
      @sizeUsd, @stopPrice, @targetPricesJson, @entryFeeUsd, @unrealizedPnlUsd,
      @aiDecisionJson, @riskDecisionJson, @featuresJson, @openedAt, @updatedAt
    )
  `);

  const insertFill = db.prepare(`
    INSERT INTO paper_fills (
      position_id, token_address, side, simulated, reference_price_usd, price_usd,
      quantity, notional_usd, fee_usd, slippage_bps, slippage_usd, reason, executed_at
    ) VALUES (
      @positionId, @tokenAddress, @side, 1, @referencePriceUsd, @priceUsd,
      @quantity, @notionalUsd, @feeUsd, @slippageBps, @slippageUsd, @reason, @executedAt
    )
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

  function openPosition({ decision, vector = null, candidate = null, entryObservation = null, at = now(), writeAudit = null } = {}) {
    if (!decision || typeof decision !== 'object') {
      throw new Error('A validated decision is required to open a paper position.');
    }
    const tokenAddress = vector?.tokenAddress ?? candidate?.token?.address ?? null;
    const trustedEntry = validatePriceObservation({ observation: entryObservation, tokenAddress, at });
    if (!trustedEntry.ok) return { opened: false, reason: trustedEntry.code };
    if (!Number.isFinite(trustedEntry.priceUsd) || trustedEntry.priceUsd <= 0) {
      return { opened: false, reason: 'invalid_price' };
    }
    const entryPrice = trustedEntry.priceUsd;
    const sizeUsd = Number(decision.proposedPositionSizeUsd ?? defaultPositionSizeUsd);
    const liquidityUsd = trustedEntry.liquidityUsd ?? vector?.features?.liquidityUsd ?? candidate?.market?.liquidityUsd ?? null;

    // Risk-gate encapsulation: this function cannot open a position without a permitted,
    // executable BUY assessment from a risk engine.
    if (requireRiskApproval) {
      if (!riskGate || typeof riskGate.assess !== 'function') {
        return { opened: false, reason: 'risk_gate_unavailable' };
      }
      const quotedEntry = quoteSlippageBps({
        sizeUsd: Number.isFinite(sizeUsd) ? sizeUsd : null,
        liquidityUsd,
        baseSlippageBps: slippageBps + (Number(liquidityUsd) > 0 ? 0 : unknownDepthFallbackBps)
      });
      const riskDecision = { ...decision, proposedEntry: trustedEntry.priceUsd };
      const riskVector = { ...vector, trustedEntryPriceUsd: trustedEntry.priceUsd };
      const assessment = riskGate.assess({
        decision: riskDecision,
        vector: riskVector,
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
        pairAddress: vector?.pairAddress ?? candidate?.pair?.address ?? null,
        symbol: vector?.symbol ?? candidate?.token?.symbol ?? null,
        entryPrice: fill.priceUsd,
        currentPrice: fill.priceUsd,
        quantity: fill.quantity,
        sizeUsd: fill.notionalUsd,
        stopPrice: Number.isFinite(Number(decision.proposedStop)) ? Number(decision.proposedStop) : null,
        targetPricesJson: JSON.stringify(targetPrices),
        entryFeeUsd: fill.feeUsd,
        unrealizedPnlUsd: round(-fill.feeUsd, 6),
        aiDecisionJson: JSON.stringify(decision),
        riskDecisionJson: null,
        featuresJson: vector ? JSON.stringify(vector) : null,
        openedAt,
        updatedAt: openedAt
      });

      const positionId = Number(result.lastInsertRowid);
      insertFill.run({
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
      if (typeof writeAudit === 'function') writeAudit({ position, fill, account: paperAccount });
      return { opened: true, position, fill };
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
        const unrealized = position.quantity * validated.priceUsd - (position.sizeUsd + position.entryFeeUsd);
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
  function closePosition(positionId, { observation = null, reason = 'manual', at = now(), writeAudit = null } = {}) {
    const position = getPosition(positionId);
    if (!position) return { closed: false, reason: 'position_not_found', position: null };
    if (position.status !== OPEN_STATUS) return { closed: false, reason: 'position_not_open', position };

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
      quantity: position.quantity,
      liquidityUsd: exitLiquidityUsd,
      baseSlippageBps: exitBaseSlippageBps,
      feeBps,
      maxSlippageBps
    });
    if (fill.status !== 'filled') {
      return { closed: false, reason: fill.reason, position, fill };
    }
    fill.depth = knownDepth ? 'known' : 'unknown_fallback';

    const entryCostUsd = position.sizeUsd + position.entryFeeUsd;
    const realizedPnlUsd = round(fill.netProceedsUsd - entryCostUsd, 6);
    const closedAt = new Date(at).toISOString();

    const commit = db.transaction(() => {
      const updated = db.prepare(`
        UPDATE paper_positions
        SET status = 'closed', exit_price = @exitPrice, exit_reason = @exitReason,
          realized_pnl_usd = @realizedPnlUsd, unrealized_pnl_usd = 0, current_price = @exitPrice,
          closed_at = @closedAt, updated_at = @closedAt
        WHERE id = @id AND status = 'open'
      `).run({
        id: position.id,
        exitPrice: fill.priceUsd,
        exitReason: String(reason).slice(0, 120),
        realizedPnlUsd,
        closedAt
      });

      if (updated.changes !== 1) {
        throw new PositionConflictError('position_not_open', { positionId: position.id });
      }

      insertFill.run({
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

      const closedPosition = getPosition(position.id);
      if (typeof writeAudit === 'function') {
        writeAudit({ position: closedPosition, fill, realizedPnlUsd, price: validated });
      }
      return { closed: true, position: closedPosition, fill, realizedPnlUsd, price: validated };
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
    const row = db.prepare("SELECT COALESCE(SUM(size_usd), 0) AS exposure FROM paper_positions WHERE status = 'open'").get();
    return round(Number(row?.exposure ?? 0), 6);
  }

  function dailyRealizedLossUsd({ at = now() } = {}) {
    const startOfDay = new Date(at);
    startOfDay.setUTCHours(0, 0, 0, 0);
    const row = db.prepare(`
      SELECT COALESCE(SUM(realized_pnl_usd), 0) AS pnl
      FROM paper_positions
      WHERE status = 'closed' AND realized_pnl_usd < 0 AND closed_at >= ?
    `).get(startOfDay.toISOString());
    return round(Math.abs(Number(row?.pnl ?? 0)), 6);
  }

  function hasOpenPosition(tokenAddress) {
    if (!tokenAddress) return false;
    return Boolean(selectOpenForToken.get(tokenAddress));
  }

  /** Simulated equity: cash plus the marked value of open positions, gross of exit fees. */
  function equityUsd() {
    const openPositions = getOpenPositions();
    const markedValue = openPositions.reduce(
      (total, position) => total + position.quantity * (position.currentPrice ?? position.entryPrice),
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
