'use strict';

const { htmlToMarkdown } = require('./sanitize');

function createFirecrawlClient({ fetchImpl = globalThis.fetch, apiKey = process.env.FIRECRAWL_API_KEY, timeoutMs = 15000, retries = 2, store = null, cap = null, now = () => new Date() } = {}) {
  const resolvedCap = Number.isFinite(Number(cap)) ? Number(cap) : Number(process.env.FIRECRAWL_MONTHLY_CREDIT_CAP || 800);

  async function fetchWithTimeout(url, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function scrape(url) {
    // Check cap first.
    const used = store ? store.getCreditsUsed(now()) : 0;
    if (used >= resolvedCap) {
      // Fallback to plain fetch + HTML-to-markdown.
      return fallbackFetch(url);
    }
    if (!apiKey) {
      return fallbackFetch(url);
    }

    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const response = await fetchWithTimeout('https://api.firecrawl.dev/v1/scrape', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'authorization': `Bearer ${apiKey}` },
          body: JSON.stringify({ url, formats: ['markdown'] })
        });
        if (!response.ok) {
          lastError = new Error(`firecrawl_http_${response.status}`);
          continue;
        }
        const payload = await response.json();
        const markdown = payload?.data?.markdown || payload?.markdown || '';
        if (store) store.addCredits(1, now());
        return { ok: true, markdown, source: 'firecrawl', creditsUsed: store ? store.getCreditsUsed(now()) : used + 1 };
      } catch (err) {
        lastError = err;
      }
    }
    // On failure, fall back.
    return fallbackFetch(url);
  }

  async function fallbackFetch(url) {
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const response = await fetchWithTimeout(url, { method: 'GET' });
        if (!response.ok) { lastError = new Error(`fetch_http_${response.status}`); continue; }
        const html = await response.text();
        const markdown = htmlToMarkdown(html);
        return { ok: true, markdown, source: 'fetch', creditsUsed: store ? store.getCreditsUsed(now()) : 0 };
      } catch (err) {
        lastError = err;
      }
    }
    return { ok: false, error: lastError ? String(lastError.message || lastError) : 'fetch_failed', markdown: '', source: 'none', creditsUsed: store ? store.getCreditsUsed(now()) : 0 };
  }

  async function fetchPlain(url) {
    return fallbackFetch(url);
  }

  function capReached() {
    const used = store ? store.getCreditsUsed(now()) : 0;
    return used >= resolvedCap;
  }

  return { scrape, fetchPlain, capReached, cap: resolvedCap, get used() { return store ? store.getCreditsUsed(now()) : 0; } };
}

module.exports = { createFirecrawlClient };
