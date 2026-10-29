const DEFAULT_SLIPPAGE_BPS = 150;
const DEFAULT_FEE_BPS = 100;
const DEFAULT_MAX_IMPACT_BPS = 1_000;

function round(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Deterministic slippage model: a fixed base spread plus size-dependent pool impact.
 *
 * This is a simulation model, not a measurement of real execution quality.
 */
function quoteSlippageBps({
  sizeUsd = null,
  liquidityUsd = null,
  baseSlippageBps = DEFAULT_SLIPPAGE_BPS,
  maxImpactBps = DEFAULT_MAX_IMPACT_BPS
} = {}) {
  const base = Number.isFinite(baseSlippageBps) && baseSlippageBps >= 0 ? baseSlippageBps : 0;
  const notional = Number(sizeUsd);
  const liquidity = Number(liquidityUsd);
  const usable = Number.isFinite(notional) && notional > 0 && Number.isFinite(liquidity) && liquidity > 0;
  const liquidityRatio = usable ? notional / liquidity : null;
  const rawImpactBps = usable ? Math.round(liquidityRatio * 10_000) : 0;
  const impactBps = Math.min(Math.max(0, rawImpactBps), Math.max(0, maxImpactBps));

  return {
    bps: base + impactBps,
    baseBps: base,
    impactBps,
    liquidityRatio,
    usedLiquidity: usable
  };
}

/**
 * Simulates a paper fill. No transaction, order or wallet interaction takes place.
 *
 * Returns `{ status: 'rejected' }` when quoted slippage exceeds the configured ceiling so
 * the caller fails closed instead of assuming an unrealistic price.
 */
function simulateFill({
  side = 'buy',
  priceUsd,
  sizeUsd = null,
  quantity = null,
  liquidityUsd = null,
  slippageBps = null,
  baseSlippageBps = DEFAULT_SLIPPAGE_BPS,
  feeBps = DEFAULT_FEE_BPS,
  maxSlippageBps = 300,
  maxImpactBps = DEFAULT_MAX_IMPACT_BPS
} = {}) {
  const normalizedSide = String(side).toLowerCase();
  if (normalizedSide !== 'buy' && normalizedSide !== 'sell') {
    throw new Error(`Unsupported paper fill side: ${side}`);
  }

  const referencePrice = Number(priceUsd);
  const requestedNotional = Number(sizeUsd);
  const requestedQuantity = Number(quantity);
  if (!Number.isFinite(referencePrice) || referencePrice <= 0) {
    throw new Error('A positive reference price is required for a paper fill.');
  }
  if (normalizedSide === 'buy' && (!Number.isFinite(requestedNotional) || requestedNotional <= 0)) {
    throw new Error('A positive notional size is required for a paper buy fill.');
  }
  if (normalizedSide === 'sell' && (!Number.isFinite(requestedQuantity) || requestedQuantity <= 0)) {
    throw new Error('A positive quantity is required for a paper sell fill.');
  }

  const notionalForQuote = normalizedSide === 'buy' ? requestedNotional : requestedQuantity * referencePrice;
  const quote = Number.isFinite(slippageBps)
    ? { bps: Number(slippageBps), baseBps: Number(slippageBps), impactBps: 0, liquidityRatio: null, usedLiquidity: false }
    : quoteSlippageBps({ sizeUsd: notionalForQuote, liquidityUsd, baseSlippageBps, maxImpactBps });

  if (quote.bps > maxSlippageBps) {
    return {
      status: 'rejected',
      simulated: true,
      side: normalizedSide,
      reason: 'slippage_exceeds_limit',
      referencePriceUsd: referencePrice,
      quotedSlippageBps: quote.bps,
      maxSlippageBps,
      slippage: quote
    };
  }

  const adjustment = quote.bps / 10_000;
  const fillPrice = normalizedSide === 'buy' ? referencePrice * (1 + adjustment) : referencePrice * (1 - adjustment);
  const fillQuantity = normalizedSide === 'buy' ? requestedNotional / fillPrice : requestedQuantity;
  const notionalUsd = normalizedSide === 'buy' ? requestedNotional : fillQuantity * fillPrice;
  const effectiveFeeBps = Number.isFinite(feeBps) && feeBps >= 0 ? Number(feeBps) : 0;
  const feeUsd = notionalUsd * (effectiveFeeBps / 10_000);
  const slippageUsd = fillQuantity * Math.abs(fillPrice - referencePrice);

  return {
    status: 'filled',
    simulated: true,
    side: normalizedSide,
    referencePriceUsd: round(referencePrice, 8),
    priceUsd: round(fillPrice, 8),
    quantity: fillQuantity,
    notionalUsd: round(notionalUsd, 6),
    feeBps: effectiveFeeBps,
    feeUsd: round(feeUsd, 6),
    slippageBps: quote.bps,
    slippageUsd: round(slippageUsd, 6),
    totalDebitUsd: round(notionalUsd + feeUsd, 6),
    netProceedsUsd: round(notionalUsd - feeUsd, 6),
    slippage: quote
  };
}

module.exports = {
  DEFAULT_SLIPPAGE_BPS,
  DEFAULT_FEE_BPS,
  DEFAULT_MAX_IMPACT_BPS,
  quoteSlippageBps,
  simulateFill
};
