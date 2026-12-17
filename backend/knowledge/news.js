'use strict';

const KEYWORDS = [
  'exploit', 'hack', 'depeg', 'outage', 'halt', 'delist', 'rug', 'vulnerability', 'sec'
];

function classifySeverity(title, content) {
  const text = `${title || ''}\n${content || ''}`.toLowerCase();
  for (const kw of KEYWORDS) {
    // word-ish match
    const re = new RegExp(`\\b${kw}\\b`, 'i');
    if (re.test(text)) return 'high';
  }
  // Also catch substrings for SEC etc.
  for (const kw of KEYWORDS) {
    if (text.includes(kw)) return 'high';
  }
  return null;
}

function isBreaking(title, content) {
  return classifySeverity(title, content) !== null;
}

function dedupeNewsItems(items) {
  const seen = new Set();
  const out = [];
  for (const item of items || []) {
    const hash = item.content_hash || item.hash;
    if (!hash) { out.push(item); continue; }
    if (seen.has(hash)) continue;
    seen.add(hash);
    out.push(item);
  }
  return out;
}

module.exports = { KEYWORDS, classifySeverity, isBreaking, dedupeNewsItems };
