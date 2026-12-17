const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const CURRENT_SCHEMA_VERSION = '14';

/**
 * Ordered, additive migrations.
 *
 * Every migration must be safe to re-run: existing installations from Phase 1 and Phase 2
 * have their tables but no ledger, so replaying earlier ids has to be a no-op. Non-idempotent
 * statements belong in a new migration id rather than an edit of an applied one.
 */
const MIGRATIONS = [
  {
    id: '0001-phase1-core',
    statements: [
      `CREATE TABLE IF NOT EXISTS system_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS system_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        message TEXT NOT NULL,
        metadata TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS market_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        network TEXT NOT NULL DEFAULT 'solana',
        market_cap TEXT,
        liquidity TEXT,
        price REAL,
        delta_pct REAL,
        source TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS signals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        signal_type TEXT NOT NULL,
        score REAL,
        summary TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS paper_trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        amount REAL,
        status TEXT NOT NULL DEFAULT 'queued',
        rationale TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        network TEXT NOT NULL DEFAULT 'solana',
        status TEXT NOT NULL DEFAULT 'monitoring',
        entry_price REAL,
        current_price REAL,
        size_usd REAL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor TEXT NOT NULL DEFAULT 'system',
        action TEXT NOT NULL,
        details TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`
    ]
  },
  {
    id: '0002-phase2-market-intelligence',
    statements: [
      `CREATE TABLE IF NOT EXISTS market_intelligence_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_address TEXT NOT NULL,
        pair_address TEXT NOT NULL,
        chain_id TEXT NOT NULL DEFAULT 'solana',
        captured_at TEXT NOT NULL,
        source_fetched_at TEXT NOT NULL,
        source TEXT NOT NULL,
        price_usd REAL,
        liquidity_usd REAL,
        market_cap_usd REAL,
        fdv_usd REAL,
        volume_5m_usd REAL,
        volume_1h_usd REAL,
        transactions_5m_total INTEGER,
        data_quality_status TEXT NOT NULL,
        candidate_json TEXT NOT NULL,
        UNIQUE(pair_address, source_fetched_at)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_market_intelligence_token_captured
        ON market_intelligence_snapshots(token_address, captured_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_market_intelligence_pair_captured
        ON market_intelligence_snapshots(pair_address, captured_at DESC)`
    ]
  },
  {
    id: '0003-phase3-decision-risk-paper',
    statements: [
      `CREATE TABLE IF NOT EXISTS decision_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_address TEXT,
        pair_address TEXT,
        provider TEXT,
        model TEXT,
        decision TEXT,
        confidence REAL,
        rationale TEXT,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_decision_records_token_created
        ON decision_records(token_address, created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS risk_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_address TEXT,
        intent TEXT,
        allowed INTEGER NOT NULL,
        executable INTEGER NOT NULL,
        fail_closed INTEGER NOT NULL,
        reasons_json TEXT,
        checks_json TEXT,
        limits_json TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_risk_decisions_created
        ON risk_decisions(created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS paper_positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_address TEXT NOT NULL,
        pair_address TEXT,
        symbol TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        entry_price REAL NOT NULL,
        current_price REAL,
        quantity REAL NOT NULL,
        size_usd REAL NOT NULL,
        stop_price REAL,
        target_prices_json TEXT,
        entry_fee_usd REAL NOT NULL DEFAULT 0,
        exit_price REAL,
        exit_reason TEXT,
        realized_pnl_usd REAL,
        unrealized_pnl_usd REAL,
        ai_decision_json TEXT,
        risk_decision_json TEXT,
        features_json TEXT,
        opened_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        closed_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_paper_positions_status_opened
        ON paper_positions(status, opened_at DESC)`,
      `CREATE TABLE IF NOT EXISTS paper_fills (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        position_id INTEGER,
        token_address TEXT,
        side TEXT NOT NULL,
        simulated INTEGER NOT NULL DEFAULT 1,
        reference_price_usd REAL,
        price_usd REAL NOT NULL,
        quantity REAL NOT NULL,
        notional_usd REAL NOT NULL,
        fee_usd REAL NOT NULL DEFAULT 0,
        slippage_bps REAL,
        slippage_usd REAL,
        reason TEXT,
        executed_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_paper_fills_position
        ON paper_fills(position_id, id ASC)`,
      `CREATE TABLE IF NOT EXISTS paper_position_outcomes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        position_id INTEGER NOT NULL,
        checkpoint_minutes INTEGER NOT NULL,
        status TEXT NOT NULL,
        price_usd REAL,
        return_pct REAL,
        detail TEXT,
        recorded_at TEXT NOT NULL,
        UNIQUE(position_id, checkpoint_minutes)
      )`,
      `CREATE TABLE IF NOT EXISTS trade_journal (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        stage TEXT NOT NULL,
        position_id INTEGER,
        token_address TEXT,
        summary TEXT,
        payload_json TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_trade_journal_stage_created
        ON trade_journal(stage, created_at DESC)`
    ]
  },
  {
    id: '0004-phase3-remediation',
    statements: [
      `CREATE TABLE IF NOT EXISTS market_observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_address TEXT NOT NULL,
        pair_address TEXT,
        price_usd REAL NOT NULL,
        observed_at TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(token_address, observed_at, source)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_market_observations_token_observed
        ON market_observations(token_address, observed_at DESC)`,
      `CREATE TABLE IF NOT EXISTS paper_account (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        initial_balance_usd REAL NOT NULL,
        cash_usd REAL NOT NULL,
        realized_pnl_usd REAL NOT NULL DEFAULT 0,
        total_fees_usd REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS paper_account_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_type TEXT NOT NULL,
        amount_usd REAL NOT NULL,
        balance_after_usd REAL NOT NULL,
        position_id INTEGER,
        token_address TEXT,
        detail TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_paper_account_entries_created
        ON paper_account_entries(created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS risk_state (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS risk_signals (
        token_address TEXT PRIMARY KEY,
        registered_at TEXT NOT NULL
      )`
    ]
  },
  {
    id: '0005-phase3-hardening',
    statements: [
      // Pool depth travels with an observation so exits can charge pool impact.
      (db) => addColumnIfMissing(db, 'market_observations', 'liquidity_usd', 'REAL'),
      // Outcome rows distinguish gross from net returns and keep the detail of the exit model.
      (db) => addColumnIfMissing(db, 'paper_position_outcomes', 'net_return_pct', 'REAL'),
      (db) => addColumnIfMissing(db, 'paper_position_outcomes', 'metrics_json', 'TEXT')
    ]
  },
  {
    id: '0006-phase4-operational-state',
    statements: [
      // Append-only audit trail for authorized operational-state changes. It records what
      // changed, who or what changed it and when; credentials are never written here.
      `CREATE TABLE IF NOT EXISTS operational_state_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        previous_mode TEXT,
        mode TEXT NOT NULL,
        actor TEXT,
        source TEXT,
        reason TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_operational_state_events_created
        ON operational_state_events(created_at DESC)`,
      // Operator browser sessions. Only a SHA-256 digest of the session and CSRF values is
      // stored, so a database read cannot replay a live session.
      `CREATE TABLE IF NOT EXISTS operator_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_hash TEXT NOT NULL UNIQUE,
        csrf_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        last_seen_at TEXT,
        revoked_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_operator_sessions_expires
        ON operator_sessions(expires_at)`
    ]
  },
  {
    id: '0007-phase5-miniapp-sessions',
    statements: [
      // Read-only Telegram Mini App sessions (Phase 5, component 2). Only a SHA-256 digest of
      // the bearer token is stored, so a database read cannot replay a live session. No secret
      // of any kind is written here: no bot token, no raw initData, no raw bearer token, no user
      // payload — the digest, the verified numeric user id and timestamps are the whole table.
      `CREATE TABLE IF NOT EXISTS miniapp_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_hash TEXT NOT NULL UNIQUE,
        telegram_user_id INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        last_seen_at TEXT,
        revoked_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_miniapp_sessions_expires
        ON miniapp_sessions(expires_at)`
    ]
  },
  {
    id: '0008-phase9-paper-cycle',
    statements: [
      `CREATE TABLE IF NOT EXISTS paper_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        position_id INTEGER,
        decision_record_id INTEGER,
        token_address TEXT,
        side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
        simulated INTEGER NOT NULL DEFAULT 1 CHECK (simulated = 1),
        status TEXT NOT NULL CHECK (status IN ('filled')),
        requested_quantity REAL NOT NULL,
        filled_quantity REAL NOT NULL,
        reference_price_usd REAL,
        fill_price_usd REAL NOT NULL,
        fee_usd REAL NOT NULL,
        origin TEXT NOT NULL,
        created_at TEXT NOT NULL,
        idempotency_key TEXT,
        closes_position INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_paper_orders_position ON paper_orders(position_id, id)`,
      `CREATE INDEX IF NOT EXISTS idx_paper_orders_decision ON paper_orders(decision_record_id, id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_paper_orders_idempotency_key
        ON paper_orders(idempotency_key) WHERE idempotency_key IS NOT NULL`,
      (db) => addColumnIfMissing(db, 'paper_fills', 'order_id', 'INTEGER'),
      (db) => addColumnIfMissing(db, 'paper_positions', 'remaining_quantity', 'REAL'),
      `UPDATE paper_positions SET remaining_quantity = CASE WHEN status = 'closed' THEN 0 ELSE quantity END
        WHERE remaining_quantity IS NULL`,
      (db) => {
        const legacyFills = db.prepare(`SELECT id, position_id, token_address, side, simulated,
          quantity, reference_price_usd, price_usd, fee_usd, executed_at
          FROM paper_fills WHERE order_id IS NULL AND simulated = 1 AND side IN ('buy', 'sell') ORDER BY id`).all();
        const insert = db.prepare(`INSERT INTO paper_orders (
          position_id, decision_record_id, token_address, side, simulated, status,
          requested_quantity, filled_quantity, reference_price_usd, fill_price_usd,
          fee_usd, origin, created_at
        ) VALUES (@positionId, NULL, @tokenAddress, @side, 1, 'filled', @quantity, @quantity,
          @referencePriceUsd, @fillPriceUsd, @feeUsd, 'legacy_migration', @createdAt)`);
        const link = db.prepare('UPDATE paper_fills SET order_id = ? WHERE id = ? AND order_id IS NULL');
        for (const fill of legacyFills) {
          const order = insert.run({
            positionId: fill.position_id, tokenAddress: fill.token_address, side: fill.side,
            quantity: fill.quantity, referencePriceUsd: fill.reference_price_usd,
            fillPriceUsd: fill.price_usd, feeUsd: fill.fee_usd, createdAt: fill.executed_at
          });
          link.run(Number(order.lastInsertRowid), fill.id);
        }
      },
      `CREATE TABLE IF NOT EXISTS risk_state_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        previous_engaged INTEGER,
        engaged INTEGER NOT NULL CHECK (engaged IN (0, 1)),
        reason TEXT,
        actor TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_risk_state_events_created ON risk_state_events(created_at DESC)`,
      `INSERT OR IGNORE INTO system_metadata (key, value) VALUES ('risk_state_bootstrap', 'initialized')`,
      `INSERT OR IGNORE INTO system_metadata (key, value) VALUES ('risk_state_bootstrap_origin', 'existing')`
    ]
  },
  {
    id: '0009-trusted-observation-provenance',
    statements: [
      (db) => addColumnIfMissing(db, 'market_observations', 'provider_fetched_at', 'TEXT'),
      (db) => addColumnIfMissing(db, 'market_observations', 'quality_status', 'TEXT'),
      (db) => addColumnIfMissing(db, 'market_observations', 'cache_state', 'TEXT'),
      (db) => addColumnIfMissing(db, 'market_observations', 'provenance', 'TEXT')
    ]
  },
  {
    id: '0010-phase6-telegram-controls',
    statements: [
      `CREATE TABLE IF NOT EXISTS autonomy_state_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        previous_paused INTEGER NOT NULL,
        paused INTEGER NOT NULL,
        actor TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_autonomy_state_events_created
        ON autonomy_state_events(created_at DESC)`,
      `INSERT OR IGNORE INTO system_metadata (key, value) VALUES ('autonomy_paused', 'true')`
    ]
  },
  {
    id: '0011-phase6-risk-state-audit',
    statements: [
      `CREATE TABLE IF NOT EXISTS risk_state_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        previous_engaged INTEGER,
        engaged INTEGER NOT NULL CHECK (engaged IN (0, 1)),
        reason TEXT,
        actor TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_risk_state_events_created
        ON risk_state_events(created_at DESC)`,
      `INSERT OR IGNORE INTO system_metadata (key, value) VALUES ('risk_state_bootstrap', 'initialized')`,
      `INSERT OR IGNORE INTO system_metadata (key, value) VALUES ('risk_state_bootstrap_origin', 'existing')`
    ]
  },
  {
    id: '0012-phase6-scheduler-jobs',
    statements: [
      `CREATE TABLE IF NOT EXISTS scheduler_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task TEXT NOT NULL CHECK (task IN ('monitor', 'scan', 'evaluate')),
        status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'interrupted')),
        result_code TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_scheduler_jobs_started
        ON scheduler_jobs(started_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_scheduler_jobs_status
        ON scheduler_jobs(status, id)`
    ]
  },
  {
    id: '0013-phase8-scan-lifecycle',
    statements: [
      `CREATE TABLE IF NOT EXISTS market_scan_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        status TEXT NOT NULL CHECK (status IN ('requested', 'running', 'completed', 'failed', 'cancelled')),
        source TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        discovered_count INTEGER,
        candidate_count INTEGER,
        rejected_count INTEGER,
        warning_count INTEGER,
        warnings TEXT,
        error_code TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_market_scan_runs_requested
        ON market_scan_runs(requested_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_market_scan_runs_status
        ON market_scan_runs(status, id DESC)`
    ]
  },
  {
    id: '0014-knowledge-library',
    statements: [
      `CREATE TABLE IF NOT EXISTS sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        url TEXT NOT NULL,
        interval_s INTEGER NOT NULL DEFAULT 3600,
        priority INTEGER NOT NULL DEFAULT 0,
        trust_level TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id INTEGER,
        url TEXT,
        title TEXT,
        content_md TEXT,
        content_hash TEXT,
        published_at TEXT,
        fetched_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS news_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id INTEGER,
        url TEXT,
        title TEXT,
        severity TEXT,
        content_hash TEXT,
        created_at TEXT,
        alerted_at TEXT
      )`,
      `CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(title, content_md, content='documents', content_rowid='id')`,
      `CREATE TRIGGER IF NOT EXISTS documents_fts_ai AFTER INSERT ON documents BEGIN INSERT INTO documents_fts(rowid, title, content_md) VALUES (new.id, new.title, new.content_md); END;`,
      `CREATE TRIGGER IF NOT EXISTS documents_fts_ad AFTER DELETE ON documents BEGIN INSERT INTO documents_fts(documents_fts, rowid, title, content_md) VALUES ('delete', old.id, old.title, old.content_md); END;`,
      `CREATE TRIGGER IF NOT EXISTS documents_fts_au AFTER UPDATE ON documents BEGIN INSERT INTO documents_fts(documents_fts, rowid, title, content_md) VALUES ('delete', old.id, old.title, old.content_md); INSERT INTO documents_fts(rowid, title, content_md) VALUES (new.id, new.title, new.content_md); END;`
    ]
  }
];

/**
 * Adds a column only when it is absent.
 *
 * SQLite has no `ADD COLUMN IF NOT EXISTS`, and a replayed migration against a database whose
 * tables already carry the column must be a no-op rather than a hard failure (a database can be
 * restored from a deployment that never recorded a ledger). Table and column names are internal
 * constants, never caller input.
 */
function addColumnIfMissing(db, table, column, definition) {
  const existing = db.prepare(`PRAGMA table_info(${table})`).all();
  if (existing.some((entry) => entry.name === column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}

const MIGRATION_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
)`;

/**
 * Applies pending migrations in array order, each inside its own transaction.
 *
 * A failing migration rolls back completely, aborts the run and leaves the recorded
 * schema version untouched, so a partially migrated database is never reported as current.
 */
function runMigrations(db, { migrations = MIGRATIONS, schemaVersion = CURRENT_SCHEMA_VERSION, now = Date.now } = {}) {
  if (!db) throw new Error('A database connection is required to run migrations.');
  if (!Array.isArray(migrations) || migrations.length === 0) {
    throw new Error('At least one migration is required.');
  }

  db.exec(MIGRATION_TABLE);
  const applied = new Set(db.prepare('SELECT id FROM schema_migrations').all().map((row) => row.id));
  const appliedNow = [];

  for (const migration of migrations) {
    if (!migration || typeof migration.id !== 'string' || !Array.isArray(migration.statements)) {
      throw new Error('Each migration must define a string id and a statements array.');
    }
    if (applied.has(migration.id)) continue;

    const apply = db.transaction(() => {
      for (const statement of migration.statements) {
        // A statement is either SQL text or a function receiving the connection, which is how a
        // migration stays replay-safe when SQLite has no idempotent ALTER TABLE.
        if (typeof statement === 'function') statement(db);
        else db.exec(statement);
      }
      db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
        .run(migration.id, new Date(now()).toISOString());
    });

    try {
      apply();
    } catch (error) {
      throw new Error(`Migration ${migration.id} failed and was rolled back: ${error.message}`);
    }
    appliedNow.push(migration.id);
  }

  db.prepare(`
    INSERT INTO system_metadata (key, value) VALUES ('schema_version', @version)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `).run({ version: String(schemaVersion) });

  db.prepare(
    `INSERT OR IGNORE INTO system_metadata (key, value) VALUES ('system_mode', 'PAPER')`
  ).run();

  // A new installation — and an existing one whose operational state was never recorded — starts
  // OFF. The scanning and paper workflow must be enabled explicitly by an authorized operator, so
  // an incomplete environment can never be operational by default. The insert is idempotent, which
  // is what preserves an operator's recorded state across restarts.
  db.prepare(
    `INSERT OR IGNORE INTO system_metadata (key, value) VALUES ('operational_state', 'OFF')`
  ).run();

  return { applied: appliedNow, pending: migrations.filter((m) => !applied.has(m.id)).length - appliedNow.length };
}

async function initializeDatabase(
  databaseUrl = './data/tryn.db',
  {
    now = Date.now,
    initialKillSwitchEngaged = false,
    migrations = MIGRATIONS,
    databaseFactory = (filename) => new Database(filename)
  } = {}
) {
  const isMemoryDatabase = databaseUrl === ':memory:';
  const resolvedPath = isMemoryDatabase
    ? databaseUrl
    : path.isAbsolute(databaseUrl)
      ? databaseUrl
      : path.resolve(process.cwd(), databaseUrl);

  if (!isMemoryDatabase) fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

  const db = databaseFactory(resolvedPath);
  try {
    const freshDatabase = db.prepare(`SELECT COUNT(*) AS count FROM sqlite_master
      WHERE type IN ('table', 'index', 'view', 'trigger') AND name NOT LIKE 'sqlite_%'`).get().count === 0;
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');

    if (freshDatabase) {
      // Record bootstrap intent before migrations so a crash partway through can resume only this
      // explicitly started fresh-database bootstrap.
      db.exec(`CREATE TABLE IF NOT EXISTS system_metadata (
        key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      db.prepare(`INSERT OR IGNORE INTO system_metadata (key, value)
        VALUES ('risk_state_bootstrap', 'pending')`).run();
      db.prepare(`INSERT OR IGNORE INTO system_metadata (key, value)
        VALUES ('risk_state_bootstrap_origin', 'pending_fresh')`).run();
    }

    runMigrations(db, { now, migrations });

    const bootstrap = db.prepare(`SELECT value FROM system_metadata WHERE key = 'risk_state_bootstrap'`).get();
    const bootstrapOrigin = db.prepare(`SELECT value FROM system_metadata WHERE key = 'risk_state_bootstrap_origin'`).get();
    const stateRows = db.prepare(`SELECT value FROM risk_state WHERE key = 'kill_switch'`).all();
    if (!bootstrap || !['pending', 'initialized'].includes(bootstrap.value)
      || !bootstrapOrigin || !['pending_fresh', 'existing', 'initialized'].includes(bootstrapOrigin.value)
      || stateRows.length > 1) {
      throw new Error('Risk-state initialization marker is missing or malformed.');
    }

    const writeInitialState = (engaged, reason, actor, source) => {
      const initializedAt = new Date(now()).toISOString();
      db.transaction(() => {
        db.prepare(`INSERT INTO risk_state (key, value, updated_at) VALUES ('kill_switch', ?, ?)`)
          .run(JSON.stringify({ engaged, reason, actor }), initializedAt);
        db.prepare(`INSERT INTO risk_state_events
          (previous_engaged, engaged, reason, actor, source, created_at)
          VALUES (NULL, ?, ?, ?, ?, ?)`).run(Number(engaged), reason, actor, source, initializedAt);
        db.prepare(`UPDATE system_metadata SET value = 'initialized', updated_at = ?
          WHERE key = 'risk_state_bootstrap' AND value = 'pending'`).run(initializedAt);
        db.prepare(`UPDATE system_metadata SET value = 'initialized', updated_at = ?
          WHERE key = 'risk_state_bootstrap_origin' AND value = 'pending_fresh'`).run(initializedAt);
      })();
    };

    if (bootstrap.value === 'pending' && bootstrapOrigin.value === 'pending_fresh' && stateRows.length === 0) {
      writeInitialState(
        Boolean(initialKillSwitchEngaged),
        initialKillSwitchEngaged ? 'configured_at_startup' : null,
        initialKillSwitchEngaged ? 'config' : 'database_initialization',
        'database_initialization'
      );
    } else if (!stateRows.length && bootstrap.value === 'initialized' && bootstrapOrigin.value === 'existing') {
      // A database created by a revision that recorded the bootstrap marker without the state row.
      // Recover fail-closed with an engaged emergency stop; it is never silently released.
      writeInitialState(true, 'missing_state_recovery', 'database_initialization', 'database_recovery');
      db.prepare(`UPDATE system_metadata SET value = 'initialized', updated_at = CURRENT_TIMESTAMP
        WHERE key = 'risk_state_bootstrap' AND value = 'pending'`).run();
    } else if (bootstrap.value === 'pending' && stateRows.length === 1) {
      // A prior fresh bootstrap committed its state row but crashed before changing the marker.
      // Validate the committed row; never overwrite it from current process defaults.
      const row = stateRows[0];
      let persisted;
      try { persisted = JSON.parse(row.value); } catch { throw new Error('Fresh risk-state bootstrap row is corrupt.'); }
      if (!persisted || typeof persisted.engaged !== 'boolean') throw new Error('Fresh risk-state bootstrap row is malformed.');
      db.prepare(`UPDATE system_metadata SET value = 'initialized', updated_at = CURRENT_TIMESTAMP
        WHERE key = 'risk_state_bootstrap' AND value = 'pending'`).run();
      db.prepare(`UPDATE system_metadata SET value = 'initialized', updated_at = CURRENT_TIMESTAMP
        WHERE key = 'risk_state_bootstrap_origin' AND value = 'pending_fresh'`).run();
    }
    if (bootstrap.value === 'pending' && bootstrapOrigin.value !== 'pending_fresh') {
      throw new Error('An existing database cannot initialize missing kill-switch state.');
    }

    db.all = function all(sql, params = []) {
      return db.prepare(sql).all(params);
    };

    return db;
  } catch (error) {
    try { if (db.open) db.close(); } catch { /* preserve initialization failure */ }
    throw error;
  }
}

module.exports = {
  CURRENT_SCHEMA_VERSION,
  addColumnIfMissing,
  MIGRATIONS,
  MIGRATION_TABLE,
  runMigrations,
  initializeDatabase
};
