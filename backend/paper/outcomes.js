const { DEFAULT_FEE_BPS, DEFAULT_SLIPPAGE_BPS, simulateFill } = require('./execution');

const OUTCOME_CHECKPOINTS_MINUTES = Object.freeze([1, 5, 15, 30, 60]);
/** A checkpoint never accepts a price more than this far past its due time. */
const DEFAULT_MAX_GRACE_MS = 90_000;

function round(value, decimals) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** The tolerance for a checkpoint never exceeds its own interval or the policy ceiling. */
function graceForCheckpoint(minutes, maxGraceMs = DEFAULT_MAX_GRACE_MS) {
  const intervalMs = minutes * 60_000;
  const cap = Number.isFinite(maxGraceMs) && maxGraceMs >= 0 ? maxGraceMs : DEFAULT_MAX_GRACE_MS;
  return Math.min(intervalMs, cap);
}

/**
 * Builds the outcome checkpoint plan for a paper position.
 *
 * Each checkpoint carries an explicit observation window: `[dueAt, windowClosesAt]`.
 * A not-yet-due checkpoint is `not_due` and a closed window is `expired`; neither invents data.
 */
function planOutcomes({
  openedAt,
  at = Date.now(),
  checkpoints = OUTCOME_CHECKPOINTS_MINUTES,
  maxGraceMs = DEFAULT_MAX_GRACE_MS
} = {}) {
  const opened = Date.parse(openedAt);
  if (!Number.isFinite(opened)) throw new Error('A valid position openedAt timestamp is required.');

  return checkpoints.map((minutes) => {
    const dueAtMs = opened + minutes * 60_000;
    const graceMs = graceForCheckpoint(minutes, maxGraceMs);
    const windowClosesAtMs = dueAtMs + graceMs;
    return {
      minutes,
      dueAt: new Date(dueAtMs).toISOString(),
      graceMs,
      windowClosesAt: new Date(windowClosesAtMs).toISOString(),
      status: at < dueAtMs ? 'not_due' : at <= windowClosesAtMs ? 'due' : 'expired'
    };
  });
}

/**
 * Records outcome checkpoints from observed prices.
 *
 * Returns are reported twice, under explicit names:
 *  - `grossReturnPct` — price move from the slippage-inclusive entry fill price, ignoring fees;
 *  - `netReturnPct` — the simulated round trip after exit fees and exit slippage against the
 *    fully loaded entry cost, available only when the quantity, cost basis and exit model are
 *    supplied and the exit would actually fill.
 *
 * `returnPct` remains as a backwards-compatible alias of `grossReturnPct`. A checkpoint without
 * an observation inside its window is `data_unavailable` rather than an invented price, and a
 * later valid observation inside the window upgrades the row through the idempotent upsert.
 */
function recordOutcomes({
  positionId = null,
  openedAt,
  entryPrice,
  quantity = null,
  entryCostUsd = null,
  exitModel = null,
  observations = [],
  at = Date.now(),
  checkpoints = OUTCOME_CHECKPOINTS_MINUTES,
  maxGraceMs = DEFAULT_MAX_GRACE_MS
} = {}) {
  const entry = Number(entryPrice);
  if (!Number.isFinite(entry) || entry <= 0) throw new Error('A positive entry price is required to record outcomes.');

  // Accepts both the canonical observation shape (`observedAt`) and the short `at` alias.
  const usable = (Array.isArray(observations) ? observations : [])
    .map((observation) => ({
      priceUsd: Number(observation?.priceUsd),
      liquidityUsd: Number(observation?.liquidityUsd),
      at: Date.parse(observation?.observedAt ?? observation?.at ?? '')
    }))
    .filter((observation) => Number.isFinite(observation.priceUsd) && observation.priceUsd > 0 && Number.isFinite(observation.at))
    .sort((left, right) => left.at - right.at);

  const opened = Date.parse(openedAt);
  if (!Number.isFinite(opened)) throw new Error('A valid position openedAt timestamp is required.');

  const size = Number(quantity);
  const cost = Number(entryCostUsd);
  const costBasisKnown = Number.isFinite(size) && size > 0 && Number.isFinite(cost) && cost > 0;
  const model = exitModel && typeof exitModel === 'object' ? exitModel : null;

  function netMetricsFor(observation) {
    if (!costBasisKnown || !model) {
      return { netReturnPct: null, netReturnAvailable: false, netUnavailableReason: 'missing_cost_basis' };
    }
    const knownDepth = Number(observation.liquidityUsd) > 0;
    if (!knownDepth && model.requireExitLiquidity) {
      return { netReturnPct: null, netReturnAvailable: false, netUnavailableReason: 'exit_liquidity_unavailable' };
    }

    const fill = simulateFill({
      side: 'sell',
      priceUsd: observation.priceUsd,
      quantity: size,
      liquidityUsd: knownDepth ? Number(observation.liquidityUsd) : null,
      baseSlippageBps: (Number.isFinite(model.baseSlippageBps) ? model.baseSlippageBps : DEFAULT_SLIPPAGE_BPS)
        + (knownDepth ? 0 : (Number(model.unknownDepthFallbackBps) || 0)),
      feeBps: Number.isFinite(model.feeBps) ? model.feeBps : DEFAULT_FEE_BPS,
      maxSlippageBps: Number.isFinite(model.maxSlippageBps) ? model.maxSlippageBps : 300
    });
    if (fill.status !== 'filled') {
      return { netReturnPct: null, netReturnAvailable: false, netUnavailableReason: 'exit_slippage_exceeds_limit' };
    }

    return {
      netReturnPct: round(((fill.netProceedsUsd - cost) / cost) * 100, 4),
      netReturnAvailable: true,
      netUnavailableReason: null,
      exitFeeUsd: fill.feeUsd,
      exitSlippageUsd: fill.slippageUsd,
      exitSlippageBps: fill.slippageBps,
      exitDepth: knownDepth ? 'known' : 'unknown_fallback'
    };
  }

  return planOutcomes({ openedAt, at, checkpoints, maxGraceMs }).map((checkpoint) => {
    const dueAtMs = Date.parse(checkpoint.dueAt);
    const windowClosesAtMs = Date.parse(checkpoint.windowClosesAt);
    const base = {
      positionId,
      checkpointMinutes: checkpoint.minutes,
      dueAt: checkpoint.dueAt,
      graceMs: checkpoint.graceMs,
      windowClosesAt: checkpoint.windowClosesAt,
      recordedAt: new Date(at).toISOString(),
      priceUsd: null,
      returnPct: null,
      grossReturnPct: null,
      netReturnPct: null,
      netReturnAvailable: false,
      netUnavailableReason: null,
      observationAt: null,
      observationAgeMs: null,
      exitFeeUsd: null,
      exitSlippageUsd: null,
      exitSlippageBps: null,
      exitDepth: null
    };

    if (checkpoint.status === 'not_due') {
      return { ...base, status: 'not_due', detail: 'checkpoint_not_reached', netUnavailableReason: 'checkpoint_not_reached' };
    }

    const observation = usable.find((candidate) => candidate.at >= dueAtMs && candidate.at <= windowClosesAtMs);
    if (!observation) {
      return {
        ...base,
        status: 'data_unavailable',
        detail: checkpoint.status === 'expired' ? 'observation_window_expired' : 'no_observation_in_window',
        netUnavailableReason: 'no_observation_in_window'
      };
    }

    const grossReturnPct = round((((observation.priceUsd - entry) / entry) * 100), 4);
    const net = netMetricsFor(observation);
    return {
      ...base,
      status: 'recorded',
      detail: null,
      priceUsd: observation.priceUsd,
      returnPct: grossReturnPct,
      grossReturnPct,
      netReturnPct: net.netReturnPct,
      netReturnAvailable: net.netReturnAvailable,
      netUnavailableReason: net.netUnavailableReason,
      observationAt: new Date(observation.at).toISOString(),
      observationAgeMs: observation.at - dueAtMs,
      exitFeeUsd: net.exitFeeUsd ?? null,
      exitSlippageUsd: net.exitSlippageUsd ?? null,
      exitSlippageBps: net.exitSlippageBps ?? null,
      exitDepth: net.exitDepth ?? null
    };
  });
}

function saveOutcomes(db, outcomes) {
  if (!db) throw new Error('A database connection is required to persist outcomes.');
  const insert = db.prepare(`
    INSERT INTO paper_position_outcomes (
      position_id, checkpoint_minutes, status, price_usd, return_pct, net_return_pct, detail, metrics_json, recorded_at
    ) VALUES (
      @positionId, @checkpointMinutes, @status, @priceUsd, @returnPct, @netReturnPct, @detail, @metricsJson, @recordedAt
    )
    ON CONFLICT(position_id, checkpoint_minutes) DO UPDATE SET
      status = excluded.status,
      price_usd = excluded.price_usd,
      return_pct = excluded.return_pct,
      net_return_pct = excluded.net_return_pct,
      detail = excluded.detail,
      metrics_json = excluded.metrics_json,
      recorded_at = excluded.recorded_at
  `);

  return db.transaction((records) => {
    let saved = 0;
    for (const record of records) {
      if (record.positionId === null) continue;
      insert.run({
        positionId: record.positionId,
        checkpointMinutes: record.checkpointMinutes,
        status: record.status,
        priceUsd: record.priceUsd,
        returnPct: record.grossReturnPct,
        netReturnPct: record.netReturnPct,
        detail: record.detail,
        metricsJson: JSON.stringify({
          grossReturnPct: record.grossReturnPct,
          netReturnAvailable: record.netReturnAvailable,
          netUnavailableReason: record.netUnavailableReason,
          observationAt: record.observationAt,
          observationAgeMs: record.observationAgeMs,
          graceMs: record.graceMs,
          dueAt: record.dueAt,
          windowClosesAt: record.windowClosesAt,
          exitFeeUsd: record.exitFeeUsd,
          exitSlippageUsd: record.exitSlippageUsd,
          exitSlippageBps: record.exitSlippageBps,
          exitDepth: record.exitDepth
        }),
        recordedAt: record.recordedAt
      });
      saved += 1;
    }
    return saved;
  })(outcomes);
}

function getOutcomes(db, positionId) {
  return db.prepare(`
    SELECT checkpoint_minutes AS checkpointMinutes, status, price_usd AS priceUsd,
      return_pct AS grossReturnPct, net_return_pct AS netReturnPct, detail,
      metrics_json AS metricsJson, recorded_at AS recordedAt
    FROM paper_position_outcomes WHERE position_id = ? ORDER BY checkpoint_minutes ASC
  `).all(Number(positionId)).map((row) => {
    const metrics = row.metricsJson ? JSON.parse(row.metricsJson) : {};
    return {
      checkpointMinutes: row.checkpointMinutes,
      status: row.status,
      priceUsd: row.priceUsd,
      grossReturnPct: row.grossReturnPct,
      returnPct: row.grossReturnPct,
      netReturnPct: row.netReturnPct,
      netReturnAvailable: Boolean(metrics.netReturnAvailable),
      netUnavailableReason: metrics.netUnavailableReason ?? null,
      observationAt: metrics.observationAt ?? null,
      observationAgeMs: metrics.observationAgeMs ?? null,
      graceMs: metrics.graceMs ?? null,
      dueAt: metrics.dueAt ?? null,
      windowClosesAt: metrics.windowClosesAt ?? null,
      exitFeeUsd: metrics.exitFeeUsd ?? null,
      exitSlippageUsd: metrics.exitSlippageUsd ?? null,
      exitSlippageBps: metrics.exitSlippageBps ?? null,
      exitDepth: metrics.exitDepth ?? null,
      detail: row.detail,
      recordedAt: row.recordedAt
    };
  });
}

module.exports = {
  OUTCOME_CHECKPOINTS_MINUTES,
  DEFAULT_MAX_GRACE_MS,
  graceForCheckpoint,
  planOutcomes,
  recordOutcomes,
  saveOutcomes,
  getOutcomes
};
