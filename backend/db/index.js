const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const migrations = [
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
    ON market_intelligence_snapshots(pair_address, captured_at DESC)`,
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
];

async function initializeDatabase(databaseUrl = './data/tryn.db') {
  const isMemoryDatabase = databaseUrl === ':memory:';
  const resolvedPath = isMemoryDatabase
    ? databaseUrl
    : path.isAbsolute(databaseUrl)
      ? databaseUrl
      : path.resolve(process.cwd(), databaseUrl);

  if (!isMemoryDatabase) fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

  const db = new Database(resolvedPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  for (const migration of migrations) {
    db.exec(migration);
  }

  db.prepare(`
    INSERT INTO system_metadata (key, value) VALUES ('schema_version', '2')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `).run();

  db.prepare(
    `INSERT OR IGNORE INTO system_metadata (key, value) VALUES ('system_mode', 'PAPER')`
  ).run();

  db.all = function all(sql, params = []) {
    return db.prepare(sql).all(params);
  };

  return db;
}

module.exports = {
  migrations,
  initializeDatabase
};
