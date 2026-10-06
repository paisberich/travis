function createSnapshotStore(db, { retentionDays = 30, now = Date.now } = {}) {
  if (!db) throw new Error('A database connection is required for market snapshots.');

  const insertSnapshot = db.prepare(`
    INSERT OR IGNORE INTO market_intelligence_snapshots (
      token_address, pair_address, chain_id, captured_at, source_fetched_at,
      source, price_usd, liquidity_usd, market_cap_usd, fdv_usd,
      volume_5m_usd, volume_1h_usd, transactions_5m_total,
      data_quality_status, candidate_json
    ) VALUES (
      @tokenAddress, @pairAddress, 'solana', @capturedAt, @sourceFetchedAt,
      @source, @priceUsd, @liquidityUsd, @marketCapUsd, @fdvUsd,
      @volume5mUsd, @volume1hUsd, @transactions5mTotal,
      @qualityStatus, @candidateJson
    )
  `);

  const saveBatch = db.transaction((candidates) => {
    let inserted = 0;
    for (const candidate of candidates) {
      const result = insertSnapshot.run({
        tokenAddress: candidate.token.address,
        pairAddress: candidate.pair.address,
        capturedAt: candidate.timestamps.observedAt,
        sourceFetchedAt: candidate.timestamps.providerFetchedAt,
        source: candidate.provider.source,
        priceUsd: candidate.market.priceUsd,
        liquidityUsd: candidate.market.liquidityUsd,
        marketCapUsd: candidate.market.marketCapUsd,
        fdvUsd: candidate.market.fdvUsd,
        volume5mUsd: candidate.market.volume.m5,
        volume1hUsd: candidate.market.volume.h1,
        transactions5mTotal: candidate.market.transactions.m5.total,
        qualityStatus: candidate.dataQuality.status,
        candidateJson: JSON.stringify(candidate)
      });
      inserted += result.changes;
    }
    return inserted;
  });

  function pruneExpired() {
    const cutoff = new Date(now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    return db.prepare('DELETE FROM market_intelligence_snapshots WHERE captured_at < ?').run(cutoff).changes;
  }

  function saveMany(candidates) {
    if (!Array.isArray(candidates)) throw new TypeError('Snapshots must be provided as an array.');
    const inserted = candidates.length ? saveBatch(candidates) : 0;
    return { inserted, pruned: pruneExpired() };
  }

  function getPreviousForPair(pairAddress) {
    const row = db.prepare(`
      SELECT candidate_json FROM market_intelligence_snapshots
      WHERE pair_address = ?
      ORDER BY captured_at DESC, id DESC
      LIMIT 1
    `).get(pairAddress);
    return row ? JSON.parse(row.candidate_json) : null;
  }

  function getRecentForToken(tokenAddress, limit = 50) {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    return db.prepare(`
      SELECT id, token_address AS tokenAddress, pair_address AS pairAddress,
        captured_at AS capturedAt, source_fetched_at AS sourceFetchedAt,
        source, data_quality_status AS qualityStatus, candidate_json AS candidateJson
      FROM market_intelligence_snapshots
      WHERE token_address = ?
      ORDER BY captured_at DESC, id DESC
      LIMIT ?
    `).all(tokenAddress, safeLimit).map((row) => ({
      ...row,
      candidate: JSON.parse(row.candidateJson)
    }));
  }

  return { saveMany, getPreviousForPair, getRecentForToken, pruneExpired };
}

module.exports = { createSnapshotStore };
