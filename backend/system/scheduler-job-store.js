const SCHEDULER_TASKS = Object.freeze(['monitor', 'scan', 'evaluate']);
const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'interrupted']);
const SAFE_RESULT_CODES = new Set([
  'monitor_unavailable', 'monitoring_disabled', 'operational_state_blocked', 'autonomy_paused',
  'market_intelligence_unavailable', 'scan_not_usable', 'evaluation_unavailable',
  'no_new_scheduler_scan', 'scheduler_scan_superseded', 'evaluation_guard_unavailable',
  'evaluation_guard_blocked', 'rate_limited', 'concurrency_limited', 'evaluation_not_completed',
  'scheduler_stopped', 'scheduler_state_unavailable', 'emergency_stop_engaged', 'risk_state_unavailable'
]);

function createSchedulerJobStore({ db, now = Date.now } = {}) {
  if (!db) throw new Error('A database connection is required for scheduler job persistence.');
  const insert = db.prepare(`
    INSERT INTO scheduler_jobs (task, status, started_at)
    VALUES (@task, 'running', @startedAt)
  `);
  const finish = db.prepare(`
    UPDATE scheduler_jobs
    SET status = @status, result_code = @resultCode, finished_at = @finishedAt
    WHERE id = @id AND status = 'running'
  `);
  const selectInFlight = db.prepare("SELECT id FROM scheduler_jobs WHERE status = 'running' ORDER BY id");


  function begin({ task, at = now() } = {}) {
    if (!SCHEDULER_TASKS.includes(task)) throw new Error('Unsupported scheduler task.');
    const startedAt = new Date(at).toISOString();
    const apply = db.transaction(() => {
      if (selectInFlight.all().length > 0) throw new Error('scheduler_job_already_running');
      const result = insert.run({ task, startedAt });
      return { id: Number(result.lastInsertRowid), task, status: 'running', startedAt };
    });
    return apply();
  }

  function complete(id, { status, code = null, at = now() } = {}) {
    if (!Number.isSafeInteger(id) || !TERMINAL_STATUSES.has(status)) return { ok: false, reason: 'invalid_job_result' };
    const finishedAt = new Date(at).toISOString();
    const resultCode = typeof code === 'string' && SAFE_RESULT_CODES.has(code) ? code : null;
    const changed = finish.run({ id, status, resultCode, finishedAt }).changes;
    return changed === 1 ? { ok: true, id, status, resultCode, finishedAt } : { ok: false, reason: 'job_not_running' };
  }

  function recoverInterrupted({ at = now() } = {}) {
    const recoveredAt = new Date(at).toISOString();
    const apply = db.transaction(() => db.prepare(`
      UPDATE scheduler_jobs
      SET status = 'interrupted', result_code = 'process_restart', finished_at = ?
      WHERE status = 'running'
    `).run(recoveredAt));
    const result = apply();
    return { ok: true, recovered: result.changes, at: recoveredAt };
  }

  function getRecent({ limit = 20 } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.max(1, Math.min(200, limit)) : 20;
    return db.prepare(`
      SELECT id, task, status, result_code AS resultCode,
        started_at AS startedAt, finished_at AS finishedAt
      FROM scheduler_jobs ORDER BY id DESC LIMIT ?
    `).all(safeLimit);
  }

  return Object.freeze({ begin, finish: complete, recoverInterrupted, getRecent });
}

module.exports = { SCHEDULER_TASKS, createSchedulerJobStore };
