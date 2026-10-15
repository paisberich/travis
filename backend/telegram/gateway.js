/**
 * Telegram gateway (Phase 5, component 1) — the wiring layer between the read-only bot and the
 * already-verified backend services.
 *
 * Nothing here can mutate state: every command maps to an existing read-only accessor, and
 * unsupported data is reported as unavailable rather than invented.
 *
 * Start-up is fail-closed and explicit opt-in:
 *   - TRYN_TELEGRAM_DRIVER=polling            (default "off")
 *   - TELEGRAM_BOT_TOKEN                      (secret; configured at runtime)
 *   - TRYN_TELEGRAM_CHAT_IDS                  (comma-separated numeric chat ids)
 * A missing allowlist is a hard failure: no operator identity, no bot.
 */
const { createTelegramBot } = require('./bot');

/**
 * Builds the bot's data sources from the real backend instances injected by `backend/index.js`.
 * Each source is read-only and either returns real rows or an explicit absence.
 */
function createBotDataSources({ operationalState = null, intelligencePipeline = null, walletReader = null } = {}) {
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
  return { systemOverview, recentDecisions, recentPositions, recentJournal, walletView, health };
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
  logger = null,
  fetchImpl = globalThis.fetch
} = {}) {
  const telegramConfig = {
    driver: appConfig?.telegram?.driver ?? 'off',
    token: appConfig?.secrets?.telegramBotToken ?? '',
    operatorChatIds: appConfig?.telegram?.operatorChatIds ?? []
  };
  const sources = createBotDataSources({ operationalState, intelligencePipeline, walletReader });
  const bot = createTelegramBot({
    config: telegramConfig,
    data: sources,
    logger,
    fetchImpl
  });

  let interval = null;
  let stopped = false;

  function startPolling() {
    if (!bot.started || stopped) {
      return { ok: false, reason: bot.startBlock || 'gateway_stopped' };
    }
    // Bounded non-blocking heartbeat: pollCycle absorbs its own failures, so a timer tick
    // cannot pile up unbounded polls behind a hanging request (one cycle at a time at most,
    // enforced inside the bot's pollCycle/startPolling pair).
    interval = setInterval(() => {
      if (stopped) return;
      bot.pollCycle({ wait: false }).then((result) => {
        if (!result.ok && logger && typeof logger.warn === 'function') {
          logger.warn({ reason: result.reason || 'poll_cycle_failed' }, 'telegram poll cycle failed');
        }
      }).catch(() => {
        if (logger && typeof logger.error === 'function') logger.error('telegram poll cycle failed unexpectedly');
      });
    }, 1_000);
    return { ok: true };
  }

  function stopPolling() {
    stopped = true;
    if (interval) { clearInterval(interval); interval = null; }
    // stop() aborts the active getUpdates request and resolves only after any received update
    // handlers have settled, so callers can safely close the shared database afterward.
    return bot.stop('gateway stopped');
  }

  return {
    bot,
    config: bot.configuration,
    startPolling,
    stopPolling,
    drain: () => bot.drain(),
    isPolling: () => Boolean(interval)
  };
}

module.exports = { createTelegramGateway, createBotDataSources };
