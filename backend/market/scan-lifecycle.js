/**
 * Durable market-scan lifecycle.
 *
 * Every discovery run is recorded before provider work starts, moved to `running`, and then
 * resolved to `completed`, `failed` or `cancelled`. A run that is interrupted by a process restart
 * remains `requested`/`running` in the table, which is deliberately visible rather than being
 * rewritten into a success. The store never records a credential, provider payload or token
 * address; only counts, stable warning codes and timestamps.
 */
const SCAN_RUN_STATUSES = Object.freeze(['requested', 'running', 'completed', 'failed', 'cancelled']);
const MAX_RECENT_SCANS = 50;
const MAX_WARNING_CODES = 50;

function boundedLimit(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 20;
  return Math.max(1, Math.min(MAX_RECENT_SCANS, Math.floor(parsed)));
}

function safeLabel(value, fallback, maxLength = 60) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : fallback;
}

function warningCodes(warnings) {
  if (!Array.isArray(warnings)) return [];
  return warnings
    .map((entry) => (typeof entry === 'string' ? entry : entry?.code))
    .filter((code) => typeof code === 'string' && code)
    .slice(0, MAX_WARNING_CODES);
}

function createScanLifecycleStore({ db, now = Date.now } = {}) {
  if (!db) throw new Error('A database connection is required for the scan lifecycle.');

  const insertRun = db.prepare(`
    INSERT INTO market_scan_runs (status, source, requested_by, requested_at)
    VALUES ('requested', @source, @requestedBy, @requestedAt)
  `);
  const markRunning = db.prepare(`
    UPDATE market_scan_runs SET status = 'running', started_at = @at
    WHERE id = @id AND status = 'requested'
  `);
  const finishRun = db.prepare(`
    UPDATE market_scan_runs
    SET status = @status,
        finished_at = @at,
        discovered_count = @discoveredCount,
        candidate_count = @candidateCount,
        rejected_count = @rejectedCount,
        warning_count = @warningCount,
        warnings = @warnings,
        error_code = @errorCode
    WHERE id = @id AND status IN ('requested', 'running')
  `);
  const selectRun = db.prepare('SELECT * FROM market_scan_runs WHERE id = ?');
  const selectRecent = db.prepare('SELECT * FROM market_scan_runs ORDER BY id DESC LIMIT ?');
  const selectLatestCompleted = db.prepare(`
    SELECT * FROM market_scan_runs WHERE status = 'completed' ORDER BY id DESC LIMIT 1
  `);

  function present(row) {
    if (!row) return null;
    let warnings = [];
    try {
      const parsed = row.warnings ? JSON.parse(row.warnings) : [];
      warnings = Array.isArray(parsed) ? parsed.filter((code) => typeof code === 'string') : [];
    } catch {
      warnings = [];
    }
    return {
      id: Number(row.id),
      status: row.status,
      source: row.source,
      requestedBy: row.requested_by,
      requestedAt: row.requested_at,
      startedAt: row.started_at ?? null,
      finishedAt: row.finished_at ?? null,
      discoveredCount: row.discovered_count === null ? null : Number(row.discovered_count),
      candidateCount: row.candidate_count === null ? null : Number(row.candidate_count),
      rejectedCount: row.rejected_count === null ? null : Number(row.rejected_count),
      warningCount: row.warning_count === null ? null : Number(row.warning_count),
      warnings,
      errorCode: row.error_code ?? null
    };
  }

  function begin({ source = 'api', requestedBy = 'operator', at = now() } = {}) {
    const result = insertRun.run({
      source: safeLabel(source, 'api', 32),
      requestedBy: safeLabel(requestedBy, 'operator'),
      requestedAt: new Date(at).toISOString()
    });
    return Number(result.lastInsertRowid);
  }

  function markStarted(id, at = now()) {
    const result = markRunning.run({ id: Number(id), at: new Date(at).toISOString() });
    if (result.changes !== 1) throw new Error('The scan run could not be moved to running.');
    return get(id);
  }

  function finish(id, {
    status = 'completed',
    at = now(),
    discoveredCount = null,
    candidateCount = null,
    rejectedCount = null,
    warnings = [],
    errorCode = null
  } = {}) {
    if (!SCAN_RUN_STATUSES.includes(status) || status === 'requested' || status === 'running') {
      throw new Error(`Unsupported terminal scan status: ${status}`);
    }
    const codes = warningCodes(warnings);
    const result = finishRun.run({
      id: Number(id),
      status,
      at: new Date(at).toISOString(),
      discoveredCount: Number.isFinite(Number(discoveredCount)) ? Number(discoveredCount) : null,
      candidateCount: Number.isFinite(Number(candidateCount)) ? Number(candidateCount) : null,
      rejectedCount: Number.isFinite(Number(rejectedCount)) ? Number(rejectedCount) : null,
      warningCount: codes.length,
      warnings: JSON.stringify(codes),
      errorCode: safeLabel(errorCode, null, 80)
    });
    if (result.changes !== 1) throw new Error('The scan run could not be finalized.');
    const row = get(id);
    if (!row || row.status !== status) throw new Error('The scan run outcome could not be verified.');
    return row;
  }

  function cancel(id, { at = now(), reason = 'cancelled' } = {}) {
    return finish(id, { status: 'cancelled', at, errorCode: safeLabel(reason, 'cancelled', 80) });
  }

  function get(id) {
    return present(selectRun.get(Number(id)));
  }

  function getRecent(limit = 20) {
    return selectRecent.all(boundedLimit(limit)).map(present);
  }

  function getLatestCompleted() {
    return present(selectLatestCompleted.get());
  }

  return { begin, markStarted, finish, cancel, get, getRecent, getLatestCompleted };
}

module.exports = {
  SCAN_RUN_STATUSES,
  MAX_RECENT_SCANS,
  createScanLifecycleStore
};
