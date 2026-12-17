'use strict';

const crypto = require('node:crypto');

const CREDIT_KEY_PREFIX = 'firecrawl_credits_';

function monthKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function creditKey(date) {
  return CREDIT_KEY_PREFIX + monthKey(date);
}

function createKnowledgeStore({ db, now = () => new Date() }) {
  if (!db) throw new Error('A database connection is required for the knowledge store.');

  function all(sql, params = []) { return db.prepare(sql).all(params); }
  function get(sql, params = []) { return db.prepare(sql).get(params); }
  function run(sql, params = []) { return db.prepare(sql).run(params); }

  function listSources() {
    return all('SELECT * FROM sources ORDER BY priority DESC, id ASC');
  }

  function getSource(id) {
    return get('SELECT * FROM sources WHERE id = ?', [id]);
  }

  function upsertSource(source) {
    const s = source || {};
    const existing = s.id ? getSource(s.id) : null;
    if (existing) {
      run(`UPDATE sources SET type=?, url=?, interval_s=?, priority=?, trust_level=? WHERE id=?`,
        [s.type, s.url, s.interval_s, s.priority, s.trust_level, s.id]);
      return getSource(s.id);
    }
    const result = run(`INSERT INTO sources (type, url, interval_s, priority, trust_level) VALUES (?,?,?,?,?)`,
      [s.type, s.url, s.interval_s ?? 3600, s.priority ?? 0, s.trust_level ?? null]);
    return getSource(result.lastInsertRowid);
  }

  function registerSources(sources) {
    const out = [];
    for (const s of sources || []) out.push(upsertSource(s));
    return out;
  }

  function insertDocument(doc) {
    const d = doc || {};
    const result = run(`INSERT INTO documents (source_id, url, title, content_md, content_hash, published_at, fetched_at)
      VALUES (?,?,?,?,?,?,?)`,
      [d.source_id ?? null, d.url ?? null, d.title ?? null, d.content_md ?? '', d.content_hash ?? null,
        d.published_at ?? null, d.fetched_at ?? new Date(now()).toISOString()]);
    return get('SELECT * FROM documents WHERE id = ?', [result.lastInsertRowid]);
  }

  function findDocumentByUrl(url) {
    return get('SELECT * FROM documents WHERE url = ? ORDER BY fetched_at DESC, id DESC LIMIT 1', [url]);
  }

  function findDocumentByHash(hash) {
    return get('SELECT * FROM documents WHERE content_hash = ? LIMIT 1', [hash]);
  }

  function listDocuments({ source_id, limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 50));
    if (source_id) return all('SELECT * FROM documents WHERE source_id = ? ORDER BY fetched_at DESC, id DESC LIMIT ?', [source_id, lim]);
    return all('SELECT * FROM documents ORDER BY fetched_at DESC, id DESC LIMIT ?', [lim]);
  }

  function searchFts(question, limit = 10) {
    const q = String(question || '').trim();
    if (!q) return [];
    const lim = Math.max(1, Math.min(50, Number(limit) || 10));
    // FTS5 query: quote terms to avoid syntax errors.
    const terms = q.split(/\s+/).filter(Boolean).map((t) => '"' + t.replace(/"/g, '""') + '"').join(' OR ');
    try {
      return all(`SELECT d.id, d.source_id, d.url, d.title, d.content_md, d.content_hash, d.published_at, d.fetched_at,
        bm25(documents_fts) AS rank
        FROM documents_fts f JOIN documents d ON d.id = f.rowid
        WHERE documents_fts MATCH ? ORDER BY rank LIMIT ?`, [terms, lim]);
    } catch {
      // Fallback to LIKE if FTS query fails.
      return all(`SELECT id, source_id, url, title, content_md, content_hash, published_at, fetched_at, 0 AS rank
        FROM documents WHERE title LIKE ? OR content_md LIKE ? ORDER BY fetched_at DESC LIMIT ?`,
        [`%${q}%`, `%${q}%`, lim]);
    }
  }

  function insertNewsItem(item) {
    const it = item || {};
    const existing = it.content_hash ? get('SELECT * FROM news_items WHERE content_hash = ?', [it.content_hash]) : null;
    if (existing) return { inserted: false, item: existing };
    const result = run(`INSERT INTO news_items (source_id, url, title, severity, content_hash, created_at, alerted_at)
      VALUES (?,?,?,?,?,?,?)`,
      [it.source_id ?? null, it.url ?? null, it.title ?? null, it.severity ?? null, it.content_hash ?? null,
        it.created_at ?? new Date(now()).toISOString(), it.alerted_at ?? null]);
    return { inserted: true, item: get('SELECT * FROM news_items WHERE id = ?', [result.lastInsertRowid]) };
  }

  function listNews({ limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 50));
    return all('SELECT * FROM news_items ORDER BY created_at DESC, id DESC LIMIT ?', [lim]);
  }

  function markNewsAlerted(id, at) {
    run('UPDATE news_items SET alerted_at = ? WHERE id = ?', [at ?? new Date(now()).toISOString(), id]);
    return get('SELECT * FROM news_items WHERE id = ?', [id]);
  }

  function unalertedNews() {
    return all('SELECT * FROM news_items WHERE alerted_at IS NULL ORDER BY created_at ASC, id ASC');
  }

  // Firecrawl credit counter (persisted monthly).
  function getCreditsUsed(date) {
    const row = get('SELECT value FROM system_metadata WHERE key = ?', [creditKey(date)]);
    const n = row ? Number(row.value) : 0;
    return Number.isFinite(n) ? n : 0;
  }

  function setCreditsUsed(n, date) {
    const key = creditKey(date);
    const nowIso = new Date(now()).toISOString();
    const existing = get('SELECT key FROM system_metadata WHERE key = ?', [key]);
    if (existing) {
      run('UPDATE system_metadata SET value = ?, updated_at = ? WHERE key = ?', [String(n), nowIso, key]);
    } else {
      run('INSERT INTO system_metadata (key, value, updated_at) VALUES (?,?,?)', [key, String(n), nowIso]);
    }
  }

  function addCredits(n, date) {
    const used = getCreditsUsed(date) + (Number(n) || 0);
    setCreditsUsed(used, date);
    return used;
  }

  function lastFetchBySource() {
    const rows = all(`SELECT s.id AS source_id, s.type, s.url, MAX(d.fetched_at) AS last_fetched_at
      FROM sources s LEFT JOIN documents d ON d.source_id = s.id GROUP BY s.id ORDER BY s.id ASC`);
    return rows;
  }

  return {
    db,
    now,
    listSources,
    getSource,
    upsertSource,
    registerSources,
    insertDocument,
    findDocumentByUrl,
    findDocumentByHash,
    listDocuments,
    searchFts,
    insertNewsItem,
    listNews,
    markNewsAlerted,
    unalertedNews,
    getCreditsUsed,
    setCreditsUsed,
    addCredits,
    lastFetchBySource,
    monthKey,
    creditKey
  };
}

function contentHash(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

module.exports = { createKnowledgeStore, contentHash, monthKey, creditKey };
