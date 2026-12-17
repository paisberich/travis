'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_PATHS = [
  path.resolve(process.cwd(), 'config', 'knowledge-sources.json'),
  path.resolve(process.cwd(), 'backend', 'config', 'knowledge-sources.json'),
  path.resolve(__dirname, '..', '..', 'config', 'knowledge-sources.json')
];

function resolveSourcesPath(env = process.env) {
  if (env && env.KNOWLEDGE_SOURCES_FILE) return path.resolve(env.KNOWLEDGE_SOURCES_FILE);
  for (const p of DEFAULT_PATHS) {
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return DEFAULT_PATHS[0];
}

function loadSources(filePath) {
  const p = filePath || resolveSourcesPath();
  let raw = '';
  try { raw = fs.readFileSync(p, 'utf8'); } catch { return { path: p, sources: [] }; }
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { return { path: p, sources: [] }; }
  const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.sources) ? parsed.sources : []);
  const version = parsed && !Array.isArray(parsed) ? parsed.version : 1;
  const normalized = list.map((s, idx) => ({
    type: String(s.type || 'docs_page'),
    url: String(s.url || ''),
    interval_s: Number.isFinite(Number(s.interval ?? s.interval_s)) ? Number(s.interval ?? s.interval_s) : 3600,
    priority: Number.isFinite(Number(s.priority)) ? Number(s.priority) : 0,
    trust_level: s.trust_level ?? null,
    // allow id if present
    id: s.id ?? undefined
  })).filter((s) => s.url);
  return { path: p, version: version ?? 1, sources: normalized };
}

module.exports = { DEFAULT_PATHS, resolveSourcesPath, loadSources };
