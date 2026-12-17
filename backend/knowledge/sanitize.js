'use strict';

// Zero-width and invisible characters to strip.
const ZERO_WIDTH = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;

// HTML comments.
const HTML_COMMENTS = /<!--[\s\S]*?-->/g;

// Hidden elements: script, style, and anything with hidden/display:none/visibility:hidden.
const HIDDEN_TAG_RE = /<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi;
const HIDDEN_ATTR_RE = /<([a-zA-Z][^\s>]*)\b[^>]*(?:\bhidden\b|display\s*:\s*none|visibility\s*:\s*hidden)[^>]*>[\s\S]*?<\/\1>/gi;

function stripHtmlComments(text) {
  return String(text ?? '').replace(HTML_COMMENTS, '');
}

function stripHiddenElements(text) {
  let out = String(text ?? '');
  // Repeat to handle nested.
  for (let i = 0; i < 3; i += 1) {
    const before = out;
    out = out.replace(HIDDEN_TAG_RE, '');
    out = out.replace(HIDDEN_ATTR_RE, '');
    if (out === before) break;
  }
  return out;
}

function stripZeroWidth(text) {
  return String(text ?? '').replace(ZERO_WIDTH, '');
}

function sanitizeText(text) {
  let out = String(text ?? '');
  out = stripHtmlComments(out);
  out = stripHiddenElements(out);
  out = stripZeroWidth(out);
  return out;
}

// Convert simple HTML to markdown-ish text (fallback when Firecrawl unavailable).
function htmlToMarkdown(html) {
  let out = sanitizeText(html);
  // Remove tags, keep text.
  out = out.replace(/<br\s*\/?>/gi, '\n');
  out = out.replace(/<\/p>/gi, '\n\n');
  out = out.replace(/<\/h[1-6]>/gi, '\n\n');
  out = out.replace(/<[^>]+>/g, '');
  // Decode basic entities.
  out = out.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  out = out.replace(/\n{3,}/g, '\n\n');
  return out.trim();
}

function wrapRetrieved(text, sourceUrl) {
  const safe = sanitizeText(text);
  return `<<<RETRIEVED_CONTENT source="${sourceUrl}">\n${safe}\n<<<END_RETRIEVED_CONTENT>`;
}

module.exports = {
  sanitizeText,
  stripHtmlComments,
  stripHiddenElements,
  stripZeroWidth,
  htmlToMarkdown,
  wrapRetrieved,
  ZERO_WIDTH
};
