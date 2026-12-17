const test = require('node:test');
const assert = require('node:assert/strict');
const { initializeDatabase } = require('../backend/db');
const K = require('../backend/knowledge');

async function makeDb() {
  return initializeDatabase(':memory:');
}

test('storage: migrations create sources/documents/news_items and FTS5', async () => {
  const db = await makeDb();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all().map(r => r.name);
  assert.ok(tables.includes('sources'));
  assert.ok(tables.includes('documents'));
  assert.ok(tables.includes('news_items'));
  assert.ok(tables.includes('documents_fts'));
  db.close();
});

test('source registry loads placeholder list', () => {
  const loaded = K.loadSources();
  assert.ok(Array.isArray(loaded.sources));
  assert.ok(loaded.sources.length >= 5);
  assert.ok(loaded.sources.some(s => s.type === 'docs_page'));
});

test('sanitization strips comments, hidden elements, zero-width', () => {
  const input = '<!-- secret --><div hidden>hidden</div><p>hi\u200Bthere</p><script>alert(1)</script>';
  const out = K.sanitizeText(input);
  assert.ok(!out.includes('secret'));
  assert.ok(!out.includes('hidden'));
  assert.ok(!out.includes('\u200B'));
  assert.ok(!out.includes('alert(1)'));
  assert.ok(out.includes('hi') && out.includes('there'));
});

test('htmlToMarkdown fallback works', () => {
  const md = K.htmlToMarkdown('<h1>Title</h1><p>Hello</p>');
  assert.match(md, /Title/);
  assert.match(md, /Hello/);
});

test('FTS search returns matching documents', async () => {
  const db = await makeDb();
  const store = K.createKnowledgeStore({ db });
  store.registerSources([{ type: 'docs_page', url: 'https://example.com', interval_s: 10, priority: 1, trust_level: 'high' }]);
  const src = store.listSources()[0];
  store.insertDocument({ source_id: src.id, url: 'https://example.com/a', title: 'Solana RPC', content_md: 'Helius provides RPC endpoints', content_hash: 'h1', fetched_at: new Date().toISOString() });
  store.insertDocument({ source_id: src.id, url: 'https://example.com/b', title: 'Other', content_md: 'unrelated content', content_hash: 'h2', fetched_at: new Date().toISOString() });
  const res = store.searchFts('Helius RPC');
  assert.ok(res.length >= 1);
  assert.ok(res.some(r => r.url === 'https://example.com/a'));
  db.close();
});

test('contentHash deterministic', () => {
  assert.equal(K.contentHash('abc'), K.contentHash('abc'));
  assert.notEqual(K.contentHash('abc'), K.contentHash('def'));
});

test('news severity rules', () => {
  assert.equal(K.classifySeverity('Protocol exploit found', ''), 'high');
  assert.equal(K.classifySeverity('Normal update', 'nothing here'), null);
  assert.equal(K.classifySeverity('', 'service outage reported'), 'high');
});

test('news dedupe by hash', () => {
  const items = [
    { content_hash: 'a', title: 'x' },
    { content_hash: 'a', title: 'x2' },
    { content_hash: 'b', title: 'y' }
  ];
  const out = K.dedupeNewsItems(items);
  assert.equal(out.length, 2);
});

test('credit cap and fallback', async () => {
  const db = await makeDb();
  const store = K.createKnowledgeStore({ db });
  const cap = 2;
  store.setCreditsUsed(cap); // at cap
  const fetchImpl = async (url) => ({ ok: true, status: 200, text: async () => '<p>hello</p>', headers: new Map() });
  // emulate headers get
  const wrappedFetch = async (url, opts) => ({
    ok: true, status: 200,
    headers: { get: () => null },
    text: async () => '<p>hello</p>',
    json: async () => ({})
  });
  const fc = K.createFirecrawlClient({ fetchImpl: wrappedFetch, store, cap, apiKey: 'key' });
  assert.equal(fc.capReached(), true);
  const res = await fc.scrape('https://example.com');
  assert.equal(res.source, 'fetch');
  assert.match(res.markdown, /hello/);
  // below cap uses firecrawl
  store.setCreditsUsed(0);
  const fc2 = K.createFirecrawlClient({ fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ data: { markdown: 'from firecrawl' } }), text: async () => '' }), store, cap: 10, apiKey: 'key' });
  const res2 = await fc2.scrape('https://example.com');
  assert.equal(res2.source, 'firecrawl');
  assert.equal(store.getCreditsUsed(), 1);
  db.close();
});

test('deferred response timing for /ask', async () => {
  const db = await makeDb();
  const store = K.createKnowledgeStore({ db });
  store.registerSources([{ type: 'docs_page', url: 'https://example.com', interval_s: 10, priority: 1, trust_level: 'high' }]);
  const src = store.listSources()[0];
  store.insertDocument({ source_id: src.id, url: 'https://example.com/a', title: 'Solana', content_md: 'hello world', content_hash: 'h', fetched_at: new Date().toISOString() });
  let deferredAt = null;
  const started = Date.now();
  const defer = async () => { deferredAt = Date.now(); };
  let edited = null;
  const editOriginal = async (t) => { edited = t; };
  const result = await K.ask({ question: 'hello', defer, editOriginal, search: (q, l) => store.searchFts(q, l), store });
  const elapsed = (deferredAt || Date.now()) - started;
  assert.ok(deferredAt !== null);
  assert.ok(elapsed < 3000, `defer took ${elapsed}ms`);
  assert.ok(edited && edited.length > 0);
  assert.ok(result.answer.includes('Top sources') || result.answer.includes('Retrieved'));
  db.close();
});

test('news dedupe insertion', async () => {
  const db = await makeDb();
  const store = K.createKnowledgeStore({ db });
  store.registerSources([{ type: 'rss', url: 'https://example.com/feed', interval_s: 10, priority: 1, trust_level: 'high' }]);
  const src = store.listSources()[0];
  const hash = K.contentHash('same');
  const r1 = store.insertNewsItem({ source_id: src.id, url: 'u', title: 't', severity: 'high', content_hash: hash, created_at: new Date().toISOString() });
  const r2 = store.insertNewsItem({ source_id: src.id, url: 'u', title: 't2', severity: 'high', content_hash: hash, created_at: new Date().toISOString() });
  assert.equal(r1.inserted, true);
  assert.equal(r2.inserted, false);
  db.close();
});

test('fresh and sources commands', async () => {
  const db = await makeDb();
  const store = K.createKnowledgeStore({ db });
  store.registerSources([{ type: 'docs_page', url: 'https://example.com', interval_s: 10, priority: 1, trust_level: 'high' }]);
  const fc = K.createFirecrawlClient({ store, cap: 5 });
  const f = K.fresh({ store, firecrawl: fc });
  assert.match(f, /last fetch per source/);
  assert.match(f, /Firecrawl credits/);
  const s = K.sources({ store });
  assert.match(s, /Configured sources/);
  assert.match(s, /example.com/);
  db.close();
});

test('ingestion runs with fake fetch (rss)', async () => {
  const db = await makeDb();
  const fetchImpl = async (url) => {
    if (String(url).includes('api.firecrawl.dev')) {
      return { ok: true, status: 200, headers: { get: (h) => null }, json: async () => ({ data: { markdown: 'page content' } }), text: async () => '' };
    }
    if (String(url).includes('feed')) {
      return { ok: true, status: 200, headers: { get: (h) => null }, text: async () => `<?xml version="1.0"?><rss><channel><item><title>Exploit found</title><link>https://example.com/post1</link><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate><description>details</description></item></channel></rss>`, json: async () => ({}) };
    }
    return { ok: true, status: 200, headers: { get: (h) => null }, text: async () => '<p>page content</p>', json: async () => ({}) };
  };
  // register a source manually
  const store = K.createKnowledgeStore({ db });
  store.registerSources([{ type: 'rss', url: 'https://example.com/feed.xml', interval_s: 10, priority: 1, trust_level: 'high' }]);
  // Use runIngestion with sourcesFile nonexistent? It will load default file. Instead pass db with registered source; runIngestion calls loadSources default and registerSources again (dedupes by insert, may duplicate). For test, monkey: call runIngestion but it registers default sources too. Accept.
  const summary = await K.runIngestion({ db, fetchImpl, maxPagesPerRun: 5 });
  assert.ok(typeof summary.documents === 'number');
  assert.ok(summary.sources >= 1);
  db.close();
});
