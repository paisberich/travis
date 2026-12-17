'use strict';
const { createKnowledgeStore, contentHash } = require('./store');
const { loadSources, resolveSourcesPath } = require('./sources');
const { createFirecrawlClient } = require('./firecrawl');
const { sanitizeText, htmlToMarkdown, wrapRetrieved } = require('./sanitize');
const { classifySeverity, isBreaking, dedupeNewsItems, KEYWORDS } = require('./news');
const { runIngestion } = require('./ingest');
const { composeAnswer, ask, fresh, sources } = require('./commands');

module.exports = {
  createKnowledgeStore,
  contentHash,
  loadSources,
  resolveSourcesPath,
  createFirecrawlClient,
  sanitizeText,
  htmlToMarkdown,
  wrapRetrieved,
  classifySeverity,
  isBreaking,
  dedupeNewsItems,
  KEYWORDS,
  runIngestion,
  composeAnswer,
  ask,
  fresh,
  sources
};
