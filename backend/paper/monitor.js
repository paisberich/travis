const ACTIONS = Object.freeze(['hold', 'stop_loss', 'take_profit']);

/**
 * Decides whether a trusted price observation triggers a paper exit.
 *
 * Pure and deterministic: the caller supplies a price that already passed the trusted
 * price source, so this function never fabricates or adjusts a price itself.
 */
function evaluatePositionActions({ position, priceUsd, targetIndex = 0 } = {}) {
  if (!position || typeof position !== 'object') return { action: 'none', reason: 'position_missing' };
  if (position.status !== 'open') return { action: 'none', reason: 'position_not_open' };

  const price = Number(priceUsd);
  if (!Number.isFinite(price) || price <= 0) return { action: 'none', reason: 'invalid_price' };

  const stopPrice = Number(position.stopPrice);
  if (Number.isFinite(stopPrice) && stopPrice > 0 && price <= stopPrice) {
    return {
      action: 'stop_loss',
      priceUsd: price,
      stopPrice,
      reason: `trusted price ${price} reached stop ${stopPrice}`
    };
  }

  const targets = Array.isArray(position.targetPrices) ? position.targetPrices : [];
  const target = Number(targets[targetIndex]);
  if (Number.isFinite(target) && target > 0 && price >= target) {
    return {
      action: 'take_profit',
      priceUsd: price,
      targetPrice: target,
      targetIndex,
      reason: `trusted price ${price} reached target ${target}`
    };
  }

  return { action: 'hold', priceUsd, stopPrice: Number.isFinite(stopPrice) ? stopPrice : null };
}

module.exports = {
  ACTIONS,
  evaluatePositionActions
};
