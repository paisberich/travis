/**
 * Telegram gateway — wiring between the allowlisted command bot and backend services.
 * Reads use persisted state; the explicit operational controls call the existing backend
 * operational-state, autonomy-state and risk/kill-switch authorities.
 *
 * Start-up is fail-closed and explicit opt-in:
 *   - TRYN_TELEGRAM_DRIVER=polling            (default "off")
 *   - TELEGRAM_BOT_TOKEN                      (secret; configured at runtime)
 *   - TRYN_TELEGRAM_CHAT_IDS                  (comma-separated numeric chat ids)
 * A missing allowlist is a hard failure: no operator identity, no bot.
 */
const { createTelegramBot } = require('./bot');
const { createTelegramUpdateOffsetStore } = require('./update-offset-store');

/**
 * Builds the bot's data sources from the real backend instances injected by `backend/index.js`.
 * Each source is read-only and either returns real rows or an explicit absence.
 */
function createBotDataSources({ operationalState = null, intelligencePipeline = null, walletReader = null, knowledge = null } = {}) {
  const systemOverview = () => {
    try {
      const state = operationalState && typeof operationalState.describe === 'function'
        ? operationalState.describe()
        : null;
      const pipeline = intelligencePipeline && typeof intelligencePipeline.getStatus === 'function'
        ? intelligencePipeline.getStatus()
        : null;
      if (!state && !pipeline) return null;
      return {
        // `operational` is the persisted ON/OFF mode exactly as the store publishes it.
        operational: state ? state.mode : null,
        verified: Boolean(state && state.verified),
        killSwitch: Boolean(pipeline && pipeline.killSwitch),
        systemMode: pipeline ? pipeline.systemMode : null
      };
    } catch { return null; }
  };
  const riskState = () => {
    try {
      const status = intelligencePipeline && typeof intelligencePipeline.getStatus === 'function'
        ? intelligencePipeline.getStatus()
        : null;
      return status?.riskState ?? null;
    } catch { return null; }
  };
  const recentDecisions = ({ limit = 5 } = {}) => {
    try {
      if (!intelligencePipeline || typeof intelligencePipeline.getRecentDecisions !== 'function') return [];
      const rows = intelligencePipeline.getRecentDecisions({ limit: Math.max(1, Math.min(20, limit | 0)) });
      return Array.isArray(rows) ? rows : [];
    } catch { return []; }
  };
  const recentPositions = ({ limit = 5 } = {}) => {
    try {
      const view = intelligencePipeline && intelligencePipeline.positions
        ? intelligencePipeline.positions
        : null;
      if (!view || typeof view.listPositions !== 'function') return [];
      const rows = view.listPositions({ limit: Math.max(1, Math.min(20, limit | 0)) });
      return Array.isArray(rows) ? rows : [];
    } catch { return []; }
  };
  const recentJournal = ({ limit = 5 } = {}) => {
    try {
      if (!intelligencePipeline || typeof intelligencePipeline.journal?.getRecent !== 'function') return [];
      const rows = intelligencePipeline.journal.getRecent({ limit: Math.max(1, Math.min(20, limit | 0)) });
      return Array.isArray(rows) ? rows : [];
    } catch { return []; }
  };
  const walletView = async () => {
    try {
      if (!walletReader || typeof walletReader.getWalletView !== 'function') {
        return { available: false, reason: 'unavailable' };
      }
      const view = await walletReader.getWalletView();
      return view && typeof view === 'object' ? view : { available: false, reason: 'unavailable' };
    } catch { return { available: false, reason: 'unavailable' }; }
  };
  const health = () => {
    try {
      const pipeline = intelligencePipeline && typeof intelligencePipeline.getStatus === 'function'
        ? intelligencePipeline.getStatus()
        : null;
      const state = operationalState && typeof operationalState.describe === 'function'
        ? operationalState.describe()
        : null;
      if (!pipeline && !state) return null;
      return {
        phase: pipeline ? pipeline.phase : null,
        provider: pipeline ? pipeline.provider : null,
        providers: {
          dexscreener: Boolean(pipeline && pipeline.priceSource),
          decisionProvider: Boolean(pipeline && pipeline.provider),
          walletRpc: walletReader ? Boolean(walletReader.configuration().rpcConfigured) : false
        },
        operational: state ? state.mode : null
      };
    } catch { return null; }
  };
  const knowledgeSearch = (question, limit = 5) => {
    try { return knowledge?.store?.searchFts ? knowledge.store.searchFts(question, limit) : []; }
    catch { return []; }
  };
  const knowledgeFresh = () => {
    try {
      const { fresh } = require('../knowledge/commands');
      return fresh({ store: knowledge.store, firecrawl: knowledge.firecrawl });
    } catch { return 'Knowledge library unavailable.'; }
  };
  const knowledgeSources = () => {
    try {
      const { sources } = require('../knowledge/commands');
      return sources({ store: knowledge.store });
    } catch { return 'Knowledge library unavailable.'; }
  };
  const knowledgeCompose = (question, results) => {
    try {
      const { composeAnswer } = require('../knowledge/commands');
      return composeAnswer(question, results);
    } catch { return 'Knowledge library unavailable.'; }
  };
  return { systemOverview, riskState, recentDecisions, recentPositions, recentJournal, walletView, health,
    knowledgeSearch, knowledgeFresh, knowledgeSources, knowledgeCompose };
}

/**
 * Builds and starts the bot (driver=polling). Returns a handle with start/stop and the raw
 * handleUpdate boundary; no secrets ever pass through this layer.
 */
function createTelegramGateway({
  appConfig = null,
  operationalState = null,
  intelligencePipeline = null,
  walletReader = null,
  scheduler = null,
  autonomyState = null,
  logger = null,
  fetchImpl = globalThis.fetch,
  offsetStore = null,
  transportTimeoutMs,
  now = Date.now
} = {}) {
  const telegramConfig = {
    driver: appConfig?.telegram?.driver ?? 'off',
    token: appConfig?.secrets?.telegramBotToken ?? '',
    operatorChatIds: appConfig?.telegram?.operatorChatIds ?? []
  };
  let knowledge = null;
  try {
    if (appConfig?.db) {
      const { createKnowledgeStore } = require('../knowledge/store');
      const { loadSources } = require('../knowledge/sources');
      const { createFirecrawlClient } = require('../knowledge/firecrawl');
      const store = createKnowledgeStore({ db: appConfig.db });
      const loaded = loadSources();
      store.registerSources(loaded.sources);
      const firecrawl = createFirecrawlClient({ fetchImpl, store });
      knowledge = { store, firecrawl };
    }
  } catch { knowledge = null; }
  const sources = createBotDataSources({ operationalState, intelligencePipeline, walletReader, knowledge });
  const controls = {
    getOperationalState: () => operationalState?.get?.() ?? null,
    setOperationalMode: (mode, options) => operationalState?.set?.(mode, options),
    autonomyState: {
      get: () => autonomyState?.get?.() ?? null,
      set: (paused, options) => {
        if (!autonomyState || !scheduler) throw new Error('autonomy_state_unavailable');
        const state = autonomyState.set(paused, options);
        scheduler.setAutonomyPaused(state.paused);
        return state;
      }
    },
    scheduler: scheduler ? {
      get enabled() { return scheduler.enabled === true; },
      get isRunning() { return scheduler.isRunning === true; },
      get isAutonomyPaused() { return scheduler.isAutonomyPaused === true; },
      get isRecoveryVerified() { return scheduler.isRecoveryVerified !== false; },
      get isPersistenceAvailable() { return scheduler.isPersistenceAvailable; },
      get lastRecoveredJobs() { return scheduler.lastRecoveredJobs || 0; },
      get recentJobs() {
        try { return scheduler.recentJobs ?? []; } catch { return []; }
      }
    } : null,
    journal: intelligencePipeline?.journal ?? null,
    risk: intelligencePipeline?.risk ?? null,
    setKillSwitch: (engaged, options) => intelligencePipeline?.setKillSwitch?.(engaged, options),
    now
  };
  const bot = createTelegramBot({
    config: telegramConfig,
    data: sources,
    controls,
    logger,
    fetchImpl,
    offsetStore: offsetStore || (appConfig?.db ? createTelegramUpdateOffsetStore({ db: appConfig.db }) : null),
    ...(Number.isFinite(transportTimeoutMs) ? { transportTimeoutMs } : {}),
    now
  });

  let interval = null;
  let stopped = false;
  let pollLoop = null;
  let stopPromise = null;

  function startPolling() {
    if (!bot.started || stopped) {
      return { ok: false, reason: bot.startBlock || 'gateway_stopped' };
    }
    if (interval) return { ok: false, reason: 'already_polling' };
    // Keep polling false throughout asynchronous boundary initialization.
    const startedPolling = bot.startPolling();
    if (startedPolling && typeof startedPolling.then === 'function') {
      pollLoop = startedPolling.then((result) => {
        if (result?.ok && !stopped) {
          interval = setInterval(() => {}, 60_000);
          interval.unref?.();
        }
        return result;
      });
      return pollLoop;
    }
    if (!startedPolling?.ok) return startedPolling || { ok: false, reason: 'polling_start_failed' };
    interval = setInterval(() => {}, 60_000);
    interval.unref?.();
    pollLoop = startedPolling.loop || null;
    return { ok: true };
  }

  function stopPolling() {
    if (stopPromise) return stopPromise;
    stopped = true;
    if (interval) { clearInterval(interval); interval = null; }
    // stop() aborts the active getUpdates request and resolves only after any received update
    // handlers have settled, so callers can safely close the shared database afterward.
    stopPromise = Promise.resolve(bot.stop('gateway stopped')).then(async (result) => {
      if (pollLoop) await pollLoop;
      return result;
    });
    return stopPromise;
  }

  return {
    bot,
    config: bot.configuration,
    startPolling,
    stopPolling,
    drain: () => bot.drain(),
    isPolling: () => Boolean(interval),
    get status() {
      return {
        status: !bot.started
          ? (bot.startBlock === 'driver_off' ? 'disabled' : 'unconfigured')
          : (bot.isPolling() ? 'polling' : (bot.startBlock ? 'unconfigured' : 'configured')),
        polling: Boolean(interval && bot.isPolling()),
        connectivity: 'unverified',
        offsetPersistenceAvailable: bot.offsetPersistenceAvailable,
        boundaryInitialized: bot.boundaryInitialized,
        reason: bot.startBlock || bot.stopReason || null
      };
    }
  };
}

module.exports = { createTelegramGateway, createBotDataSources };
