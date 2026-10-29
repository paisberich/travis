const JOURNAL_STAGES = Object.freeze([
  'features',
  'ai_decision',
  'risk_decision',
  'execution_blocked',
  'paper_order',
  'paper_fill',
  'position_opened',
  'position_closed',
  'outcome',
  'system'
]);

const MAX_JOURNAL_LIMIT = 500;
const MAX_SUMMARY_LENGTH = 400;

/**
 * Append-only paper-trading journal.
 *
 * Every stage of a paper decision is auditable: market features, AI decision, risk decision,
 * simulated execution, position lifecycle and recorded outcomes. Payloads carry market and
 * decision data only; credentials and wallet material are never written here.
 */
function createTradeJournal({ db, now = Date.now } = {}) {
  if (!db) throw new Error('A database connection is required for the trade journal.');

  const insert = db.prepare(`
    INSERT INTO trade_journal (stage, position_id, token_address, summary, payload_json, created_at)
    VALUES (@stage, @positionId, @tokenAddress, @summary, @payloadJson, @createdAt)
  `);

  function append({ stage, positionId = null, tokenAddress = null, summary = null, payload = null, at = now() } = {}) {
    const normalizedStage = String(stage ?? '').trim();
    if (!JOURNAL_STAGES.includes(normalizedStage)) {
      throw new Error(`Unsupported journal stage: ${stage}`);
    }
    const createdAt = new Date(at).toISOString();
    const result = insert.run({
      stage: normalizedStage,
      positionId: positionId === null ? null : Number(positionId),
      tokenAddress: tokenAddress ?? null,
      summary: summary === null ? null : String(summary).slice(0, MAX_SUMMARY_LENGTH),
      payloadJson: payload === null ? null : JSON.stringify(payload),
      createdAt
    });
    return { id: Number(result.lastInsertRowid), stage: normalizedStage, createdAt };
  }

  function getRecent({ limit = 50, stage = null, positionId = null } = {}) {
    const safeLimit = Math.max(1, Math.min(MAX_JOURNAL_LIMIT, Math.floor(limit)));
    const filters = [];
    const params = [];
    if (stage) {
      filters.push('stage = ?');
      params.push(stage);
    }
    if (positionId !== null) {
      filters.push('position_id = ?');
      params.push(Number(positionId));
    }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    return db.prepare(`
      SELECT id, stage, position_id AS positionId, token_address AS tokenAddress,
        summary, payload_json AS payloadJson, created_at AS createdAt
      FROM trade_journal ${where}
      ORDER BY id DESC LIMIT ?
    `).all(...params, safeLimit).map((row) => ({
      ...row,
      payload: row.payloadJson ? JSON.parse(row.payloadJson) : null,
      payloadJson: undefined
    }));
  }

  return { append, getRecent };
}

module.exports = {
  JOURNAL_STAGES,
  createTradeJournal
};
