'use strict';

const crypto = require('node:crypto');
const { createKnowledgeStore, contentHash } = require('./store');
const { loadSources } = require('./sources');
const { createFirecrawlClient } = require('./firecrawl');
const { sanitizeText, htmlToMarkdown } = require('./sanitize');
const { classifySeverity } = require('./news');

function sha256(text) { return contentHash(text); }

function parseRssItems(xml) {
  const items = [];
  const itemRegex = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;
  while ((m = itemRegex.exec(xml)) !== null) {
    const block = m[2];
    const title = (block.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
    const linkMatch = block.match(/<link[^>]*href=["']([^"']+)["']/i) || block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    const link = linkMatch ? (linkMatch[1] || '').trim() : '';
    const pub = (block.match(/<(pubDate|published|updated)[^>]*>([\s\S]*?)<\/\1>/i) || [])[2] || '';
    const desc = (block.match(/<(description|summary|content:encoded|content)[^>]*>([\s\S]*?)<\/\1>/i) || [])[2] || '';
    items.push({
      title: stripCdata(title).trim(),
      url: stripCdata(link).trim(),
      published_at: pub.trim() || null,
      description: stripCdata(desc).trim()
    });
  }
  return items;
}

function stripCdata(s) {
  return String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

async function conditionalFetch(fetchImpl, url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
    const text = res.status === 304 ? '' : await res.text();
    return {
      status: res.status,
      notModified: res.status === 304,
      etag: res.headers.get('etag'),
      lastModified: res.headers.get('last-modified'),
      text
    };
  } finally {
    clearTimeout(timer);
  }
}

function getSystemMeta(db, key) {
  try { return db.prepare('SELECT value FROM system_metadata WHERE key = ?').get(key)?.value ?? null; } catch { return null; }
}
function setSystemMeta(db, key, value) {
  const nowIso = new Date().toISOString();
  const existing = getSystemMeta(db, key);
  if (existing === null) {
    try { db.prepare('INSERT INTO system_metadata (key, value, updated_at) VALUES (?,?,?)').run(key, String(value), nowIso); } catch { /* ignore */ }
  } else {
    try { db.prepare('UPDATE system_metadata SET value=?, updated_at=? WHERE key=?').run(String(value), nowIso, key); } catch { /* ignore */ }
  }
}

function sourceStateKey(sourceId, field) {
  return `knowledge_source_${sourceId}_${field}`;
}

async function runIngestion({ db, fetchImpl = globalThis.fetch, sourcesFile, maxPagesPerRun, now = () => new Date(), alertSender = null, alertChannel = null } = {}) {
  const store = createKnowledgeStore({ db, now });
  const loaded = loadSources(sourcesFile);
  const registered = store.registerSources(loaded.sources);
  // Map url->source row
  const urlToSource = new Map();
  for (const s of store.listSources()) urlToSource.set(s.url, s);

  const firecrawl = createFirecrawlClient({ fetchImpl, store, now });
  const maxPages = Number.isFinite(Number(maxPagesPerRun)) ? Number(maxPagesPerRun) : Number(process.env.KNOWLEDGE_MAX_PAGES_PER_RUN || 20);
  let pagesThisRun = 0;

  const summary = { sources: 0, documents: 0, news: 0, alerts: 0, skipped: 0, pages: 0, errors: [] };

  async function fetchFullContent(url) {
    if (pagesThisRun >= maxPages) return { ok: false, error: 'max_pages_per_run', markdown: '' };
    pagesThisRun += 1;
    const res = await firecrawl.scrape(url);
    return res;
  }

  for (const src of store.listSources()) {
    summary.sources += 1;
    try {
      if (src.type === 'rss' || src.type === 'github_releases') {
        const etag = getSystemMeta(db, sourceStateKey(src.id, 'etag'));
        const lastMod = getSystemMeta(db, sourceStateKey(src.id, 'last_modified'));
        const headers = {};
        if (etag) headers['If-None-Match'] = etag;
        if (lastMod) headers['If-Modified-Since'] = lastMod;
        const res = await conditionalFetch(fetchImpl, src.url, headers);
        if (res.etag) setSystemMeta(db, sourceStateKey(src.id, 'etag'), res.etag);
        if (res.lastModified) setSystemMeta(db, sourceStateKey(src.id, 'last_modified'), res.lastModified);
        if (res.notModified) { summary.skipped += 1; continue; }
        const items = parseRssItems(res.text);
        for (const item of items) {
          if (!item.url) continue;
          const existing = store.findDocumentByUrl(item.url);
          const feedHash = sha256(item.title + '\n' + item.description);
          if (existing && existing.content_hash === feedHash) { summary.skipped += 1; continue; }
          // fetch full content only for new/changed
          const full = await fetchFullContent(item.url);
          const content = full.ok ? full.markdown : (item.description ? htmlToMarkdown(item.description) : '');
          const clean = sanitizeText(content);
          const hash = sha256(clean);
          if (existing && existing.content_hash === hash) { summary.skipped += 1; continue; }
          store.insertDocument({
            source_id: src.id,
            url: item.url,
            title: item.title,
            content_md: clean,
            content_hash: hash,
            published_at: item.published_at,
            fetched_at: new Date(now()).toISOString()
          });
          summary.documents += 1;
          // breaking news classification
          const sev = classifySeverity(item.title, clean);
          if (sev) {
            const ni = store.insertNewsItem({
              source_id: src.id,
              url: item.url,
              title: item.title,
              severity: sev,
              content_hash: hash,
              created_at: new Date(now()).toISOString()
            });
            if (ni.inserted) {
              summary.news += 1;
              if (alertSender && (sev === 'high' || sev === 'critical')) {
                try {
                  const msg = `BREAKING (${sev}): ${item.title}\n${item.url}`;
                  await alertSender(msg, alertChannel);
                  store.markNewsAlerted(ni.item.id, new Date(now()).toISOString());
                  summary.alerts += 1;
                } catch { /* ignore */ }
              }
            }
          }
        }
      } else {
        // docs_page / status_page
        const etag = getSystemMeta(db, sourceStateKey(src.id, 'etag'));
        const lastMod = getSystemMeta(db, sourceStateKey(src.id, 'last_modified'));
        const headers = {};
        if (etag) headers['If-None-Match'] = etag;
        if (lastMod) headers['If-Modified-Since'] = lastMod;
        const res = await conditionalFetch(fetchImpl, src.url, headers);
        if (res.etag) setSystemMeta(db, sourceStateKey(src.id, 'etag'), res.etag);
        if (res.lastModified) setSystemMeta(db, sourceStateKey(src.id, 'last_modified'), res.lastModified);
        if (res.notModified) { summary.skipped += 1; continue; }
        const existing = store.findDocumentByUrl(src.url);
        // If Firecrawl available and not cap, use it for static pages? Use plain fetch + html-to-markdown by default for docs pages to save credits? Task says Firecrawl for pages. We'll use Firecrawl scrape (counts credit).
        const full = await fetchFullContent(src.url);
        const raw = full.ok ? full.markdown : htmlToMarkdown(res.text);
        const clean = sanitizeText(raw);
        const hash = sha256(clean);
        if (existing && existing.content_hash === hash) { summary.skipped += 1; continue; }
        store.insertDocument({
          source_id: src.id,
          url: src.url,
          title: src.url,
          content_md: clean,
          content_hash: hash,
          published_at: null,
          fetched_at: new Date(now()).toISOString()
        });
        summary.documents += 1;
        // status pages may generate news on change
        if (src.type === 'status_page') {
          const sev = classifySeverity(src.url, clean);
          if (sev) {
            const ni = store.insertNewsItem({
              source_id: src.id,
              url: src.url,
              title: `Status page changed: ${src.url}`,
              severity: sev,
              content_hash: hash,
              created_at: new Date(now()).toISOString()
            });
            if (ni.inserted) {
              summary.news += 1;
            }
          }
        }
      }
    } catch (err) {
      summary.errors.push(String(err?.message || err));
    }
  }

  summary.pages = pagesThisRun;
  return summary;
}

module.exports = { runIngestion, parseRssItems, conditionalFetch, stripCdata };
