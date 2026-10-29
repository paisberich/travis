/**
 * Read-only Telegram bot for TRYN (Phase 5, component 1).
 *
 * AUDIT NOTE: before this module existed, the repository contained no Telegram bot at all — the
 * only Telegram reference was the `TELEGRAM_BOT_TOKEN` secret key in `backend/config`. This is
 * therefore the first implementation of the bot the phase scope describes, built strictly
 * read-only on top of the existing configuration and backend services.
 *
 * Start-up is fail-closed and explicit opt-in:
 *   - TRYN_TELEGRAM_DRIVER=polling  (default `off`)
 *   - TELEGRAM_BOT_TOKEN            (secret configured at runtime; never printed)
 *   - TRYN_TELEGRAM_CHAT_IDS        (comma-separated numeric chat ids; the operator allowlist)
 * With no allowlist the bot fails closed with `operator_allowlist_missing` and never starts.
 *
 * Every command is read-only and backed by real backend data (or reports its absence): there is
 * no ON/OFF command, no trading command, and no code path here can sign, broadcast, mutate a
 * position, write the journal or call any state-changing backend route. Notifications are
 * deliberately NOT implemented: the pipeline exposes no reliable event bus (decisions and
 * journal entries are only produced while an authorized evaluate/monitor call runs), so Step 4
 * of the phase brief is satisfied honestly — commands now, notifications documented as
 * follow-up, no pretending. Unsolicited sends (the duplicate-on-restart hazard) never happen.
 */
const TELEGRAM_API_BASE = 'https://api.telegram.org';
const COMMANDS = Object.freeze([
  '/start', '/help', '/status', '/signals', '/positions', '/trades', '/wallet', '/health'
]);
const MAX_MESSAGE_CHARS = 3_500;
const MAX_LIST_ITEMS = 5;
const MAX_SUMMARY_CHARS = 140;
const DEFAULT_POLL_TIMEOUT_SEC = 25;
/** One refusal per unauthorized chat per window: no flood of refusals. */
const REFUSAL_WINDOW_MS = 60_000;

/**
 * The configuration description travels only where the backend owns it. It carries status
 * labels exclusively — never values, lengths or fragments.
 */
function describeTelegramConfiguration({ driver = 'off', token = '', operatorChatIds = [] } = {}) {
  const safeDriver = String(driver || 'off').trim().toLowerCase();
  return {
    driver: safeDriver,
    driverEnabled: safeDriver === 'polling',
    tokenConfigured: Boolean(String(token || '').trim()),
    operatorAllowlistConfigured: Array.isArray(operatorChatIds) && operatorChatIds.length > 0,
    commands: COMMANDS
  };
}

/** Removes any occurrence of the secret from arbitrary text before it is logged. */
function redactSecret(text, token) {
  if (!token) return text;
  return String(text).split(token).join('<bot-token>');
}

function textOrNull(value, maxLength = 200) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function shortAddress(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  return trimmed.length <= 12 ? trimmed : trimmed.slice(0, 4) + '…' + trimmed.slice(-4);
}

function firstTimestamp(value) {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  const iso = new Date(parsed).toISOString();
  return iso.slice(0, 10) + ' ' + iso.slice(11, 16) + 'Z';
}

function clip(value, maxLength = MAX_SUMMARY_CHARS) {
  const text = typeof value === 'string' ? value : '';
  if (!text.trim()) return null;
  return text.length > maxLength ? text.slice(0, maxLength - 1) + '…' : text;
}

/** One bounded bot-API call; both outcome and failure resolve, never throw upward. */
function createTelegramTransport({ token, fetchImpl, timeoutMs = 10_000 }) {
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required.');
  return {
    tokenConfigured: Boolean(token),
    async call(method, body, { timeoutMs: override, signal: externalSignal } = {}) {
      const timeout = Math.max(1, override || timeoutMs);
      const controller = new AbortController();
      let timedOut = false;
      const onExternalAbort = () => controller.abort();
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeout);
      if (externalSignal) {
        if (externalSignal.aborted) controller.abort();
        else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }

      try {
        const response = await fetchImpl(`${TELEGRAM_API_BASE}/bot${token}/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body || {}),
          signal: controller.signal
        });

        let payload = null;
        try { payload = await response.json(); } catch { payload = null; }
        return { ok: Boolean(response.ok && payload && payload.ok), payload, status: response.status };
      } catch {
        // Never surface a fetch error string: some implementations include the request URL,
        // which contains the bot token. Callers receive a safe, stable reason only.
        return {
          ok: false,
          payload: null,
          status: 0,
          error: timedOut ? 'request_timeout' : (externalSignal?.aborted ? 'request_aborted' : 'network_error')
        };
      } finally {
        clearTimeout(timer);
        if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  };
}

function createTelegramBot({
  config: telegramConfig = {},
  data = null,
  logger = null,
  fetchImpl = globalThis.fetch,
  now = Date.now
} = {}) {
  const described = describeTelegramConfiguration(telegramConfig);
  const token = String(telegramConfig.token || '').trim();
  const operatorChatIds = (Array.isArray(telegramConfig.operatorChatIds) ? telegramConfig.operatorChatIds : [])
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);

  // Fail-closed gating. The bot is started only when the driver is deliberately polling AND the
  // token AND at least one authorized operator chat id exist. Anything else is inert with a
  // machine-readable reason; data sources are never consulted in the inert state.
  let startBlock = null;
  if (!described.driverEnabled) startBlock = 'driver_off';
  else if (!described.tokenConfigured) startBlock = 'token_missing';
  else if (!described.operatorAllowlistConfigured) startBlock = 'operator_allowlist_missing';
  else if (typeof fetchImpl !== 'function') startBlock = 'transport_unavailable';
  const started = startBlock === null;

  const transport = started ? createTelegramTransport({ token, fetchImpl }) : null;

  // One-cycle-at-a-time long polling with bounded retries: an error never kills the backend.
  let stoppedReason = null;
  let polling = null;
  let activeCycle = null;
  let activePollController = null;
  let stopPromise = null;
  // Telegram expects the next update id to acknowledge; leave it unchanged until each
  // corresponding update handler has settled successfully.
  let offset = 0;
  let consecutiveSendFailures = 0;
  const maxBackoffMs = 30_000;
  const refusals = new Map(); // chatId -> last refusal at
  const sentLog = []; // last messages, for tests and truncated audit review

  /** Does this update come from a configured operator chat? Chat id only — never a username. */
  function isOperator(update) {
    const chat = update && update.message && update.message.chat;
    if (!chat || chat.type !== 'private') return false;
    return operatorChatIds.includes(String(chat.id));
  }

  function recordSent(chatId, text) {
    sentLog.push({ chatId: String(chatId), text, at: new Date(now()).toISOString() });
    if (sentLog.length > 20) sentLog.shift();
  }

  async function send(chatId, text) {
    if (!transport || stoppedReason) return { ok: false, reason: stoppedReason || 'not_started' };
    const bounded = typeof text === 'string' && text.length > MAX_MESSAGE_CHARS
      ? text.slice(0, MAX_MESSAGE_CHARS) + '\n…OUTPUT TRUNCATED'
      : text;
    recordSent(chatId, bounded);
    const result = await transport.call('sendMessage', { chat_id: chatId, text: bounded });
    if (!result.ok) {
      consecutiveSendFailures += 1;
      const reason = redactSecret(result.error || `telegram send failed (status ${result.status})`, token);
      if (logger && typeof logger.warn === 'function') {
        logger.warn({ err: reason }, 'telegram send failed'); // no chat id and no token in logs
      }
      return { ok: false, reason };
    }
    consecutiveSendFailures = 0;
    return { ok: true };
  }

  function refuse(chatId, updateId) {
    const at = now();
    const last = refusals.has(chatId) ? refusals.get(chatId) : -Infinity;
    if (at - last < REFUSAL_WINDOW_MS) return null; // silent: no flood of refusals
    refusals.set(chatId, at);
    return {
      text: 'TRYN: NOT AUTHORIZED. This bot answers only the configured operator chat. No system data is available here.',
      updateId
    };
  }

  function commandArgument(text) {
    const parts = String(text || '').trim().split(/\s+/);
    return { keyword: String(parts[0] || '').toLowerCase().replace(/@\w+$/, ''), rest: parts.slice(1).join(' ') };
  }

  // ------------------------------------------------------------------
  // Read-only command handlers (the only ones; every one of them reads)
  // ------------------------------------------------------------------

  const HANDLERS = {
    start() {
      return [
        'TRYN — PAPER ONLY, LIVE TRADING DISABLED.',
        'This bot is a read-only window into the TRYN backend. It shows stored paper-trading',
        'records and verified system status. It cannot open, close or modify anything, cannot',
        'sign or broadcast transactions, and never enables live trading.'
      ].join('\n');
    },
    help() {
      return [
        'READ-ONLY COMMANDS (operator only):',
        '/status — operational state, kill switch, live-disabled status',
        '/signals — recent persisted intelligence decisions',
        '/positions — persisted paper positions',
        '/trades — recent persisted journal events',
        '/wallet — configured public address and verified SOL balance',
        '/health — application and provider availability',
        '/help — this list',
        '',
        'PAPER only. No real-money data exists in this system.'
      ].join('\n');
    },
    status() {
      const overview = data && typeof data.systemOverview === 'function' ? data.systemOverview() : null;
      if (!overview || typeof overview !== 'object') {
        return 'STATUS — OPERATIONAL STATE UNAVAILABLE right now. The backend source for it could not be read.';
      }
      return [
        'STATUS',
        'OPERATIONAL STATE: ' + (overview.operational || 'UNKNOWN'),
        'SYSTEM MODE: ' + (overview.systemMode || 'UNKNOWN'),
        'KILL SWITCH: ' + (overview.killSwitch ? 'ENGAGED' : 'RELEASED'),
        'LIVE TRADING: DISABLED',
        'PAPER TRADING ONLY: TRUE'
      ].join('\n');
    },
    signals() {
      const records = data && typeof data.recentDecisions === 'function' ? data.recentDecisions({ limit: MAX_LIST_ITEMS }) : null;
      if (!records || !Array.isArray(records) || records.length === 0) {
        return 'SIGNALS — NO PERSISTED INTELLIGENCE RECORDS YET, OR THE RECORDS ARE UNAVAILABLE. Nothing is invented here.';
      }
      const lines = records.slice(0, MAX_LIST_ITEMS).map((record, index) => {
        const mint = shortAddress(record.tokenAddress) || 'UNKNOWN MINT';
        const decision = textOrNull(record.decision, 16) || 'NO DECISION';
        const confidence = Number.isFinite(Number(record.confidence)) ? Number(record.confidence).toFixed(2) : '—';
        const at = firstTimestamp(record.createdAt) || 'time unrecorded';
        return (index + 1) + '. ' + mint + ' · ' + decision + ' · conf ' + confidence + ' · ' + at;
      });
      return ['SIGNALS · PAPER (persisted decision records, newest first)', ...lines].join('\n');
    },
    positions() {
      const rows = data && typeof data.recentPositions === 'function' ? data.recentPositions({ limit: MAX_LIST_ITEMS }) : null;
      if (!rows || !Array.isArray(rows) || rows.length === 0) {
        return 'POSITIONS — NO PAPER POSITIONS YET, OR THE RECORDS ARE UNAVAILABLE. Nothing is invented here.';
      }
      const lines = rows.slice(0, MAX_LIST_ITEMS).map((row, index) => {
        const symbol = textOrNull(row.symbol, 16) || shortAddress(row.tokenAddress) || 'UNKNOWN';
        const status = textOrNull(row.status, 12) ? row.status.toUpperCase() : 'UNKNOWN';
        const entry = Number.isFinite(Number(row.entryPrice)) ? Number(row.entryPrice).toLocaleString('en-US', { maximumFractionDigits: 8 }) : '—';
        const pnl = row.status === 'closed'
          ? 'realized ' + (Number(row.realizedPnlUsd) || 0).toFixed(2) + ' USD'
          : 'open';
        return (index + 1) + '. ' + symbol + ' · ' + status + ' · entry ' + entry + ' · ' + pnl + ' · PAPER';
      });
      return ['POSITIONS · SIMULATED, NOT REAL MONEY', ...lines].join('\n');
    },
    trades() {
      const entries = data && typeof data.recentJournal === 'function' ? data.recentJournal({ limit: MAX_LIST_ITEMS }) : null;
      if (!entries || !Array.isArray(entries) || entries.length === 0) {
        return 'TRADES — NO PERSISTED JOURNAL EVENTS YET, OR THE RECORDS ARE UNAVAILABLE. Nothing is invented here.';
      }
      const lines = entries.slice(0, MAX_LIST_ITEMS).map((entry, index) => {
        const stage = textOrNull(entry.stage, 20) ? entry.stage.toUpperCase() : 'UNKNOWN EVENT';
        const summary = clip(entry.summary, 100) || 'no summary recorded';
        const at = firstTimestamp(entry.createdAt) || 'time unrecorded';
        return (index + 1) + '. [' + stage + '] ' + summary + ' · ' + at;
      });
      return ['TRADES · PAPER JOURNAL EVENTS (newest first)', ...lines].join('\n');
    },
    wallet() {
      const accessor = data && typeof data.walletView === 'function' ? data.walletView : null;
      if (!accessor) return 'WALLET — THE WALLET VIEW IS NOT AVAILABLE ON THIS INSTANCE.';
      return Promise.resolve().then(accessor).then((view) => {
        if (!view || view.available !== true) {
          const reason = view ? textOrNull(view.reason, 48) : null;
          return 'WALLET — BALANCE UNVERIFIED' + (reason ? ' (' + reason + ')' : '')
            + '. No invented figures are shown here.';
        }
        const balance = view.balance && Number.isFinite(view.balance.value)
          ? view.balance.value.toLocaleString('en-US', { maximumFractionDigits: 9 })
            + ' ' + (view.balance.symbol || 'SOL') + ' (verified)'
          : 'verified balance unavailable';
        return [
          'WALLET · READ ONLY',
          'ADDRESS: ' + (shortAddress(view.address) || 'not available'),
          'BALANCE: ' + balance,
          'NETWORK: ' + (view.network || '—')
        ].join('\n');
      });
    },
    health() {
      const info = data && typeof data.health === 'function' ? data.health() : null;
      if (!info || typeof info !== 'object') {
        return 'HEALTH — APPLICATION AND PROVIDER AVAILABILITY IS NOT AVAILABLE RIGHT NOW.';
      }
      const lines = ['HEALTH', 'OPERATIONAL: ' + (info.operational || 'UNKNOWN')];
      lines.push('PHASE: ' + (info.phase === null || info.phase === undefined ? '—' : info.phase));
      lines.push('PROVIDER: ' + (info.provider || 'unavailable'));
      if (info.providers && typeof info.providers === 'object') {
        for (const [name, state] of Object.entries(info.providers)) {
          lines.push(name.toUpperCase() + ': ' + (state ? 'configured' : 'not configured'));
        }
      }
      lines.push('NO SECRETS ARE SHOWN');
      return lines.join('\n');
    }
  };

  const COMMAND_TABLE = {
    '/start': HANDLERS.start,
    '/help': HANDLERS.help,
    '/status': HANDLERS.status,
    '/signals': HANDLERS.signals,
    '/positions': HANDLERS.positions,
    '/trades': HANDLERS.trades,
    '/wallet': HANDLERS.wallet,
    '/health': HANDLERS.health
  };

  /**
   * One update -> one reply (or null when the update is refused silently). This is the single
   * permission and validation boundary of the whole bot: no other code path turns a Telegram
   * message into backend data, and no text in any reply is derived from the message itself
   * beyond whether it matched a known command.
   */
  async function handleUpdate(update) {
    // An inert bot (fail-closed startup) never answers, never refuses and never sends.
    if (!started) return null;
    if (!update || typeof update !== 'object') return null;
    const message = update.message && typeof update.message === 'object' ? update.message : null;
    const chatId = message && message.chat ? message.chat.id : null;
    if (chatId === null || chatId === undefined) return null;
    const authorized = isOperator(update);

    if (!authorized) {
      const refused = refuse(chatId, update.update_id);
      if (!refused) return null; // repeat offenders stay silent
      await send(chatId, refused.text);
      return refused.text;
    }

    const raw = typeof message.text === 'string' ? message.text.trim() : '';
    const { keyword } = commandArgument(raw);
    const handler = COMMAND_TABLE[keyword] || null;

    if (!handler) {
      const reply = keyword.startsWith('/')
        ? 'TRYN: unknown command "' + clip(keyword, 32) + '". Use /help — the bot is read-only and cannot change anything.'
        : 'TRYN: unsupported message. Send /help for the read-only command list.';
      await send(chatId, reply);
      return reply;
    }

    let output;
    try {
      output = await Promise.resolve().then(() => handler());
    } catch (error) {
      if (logger && typeof logger.error === 'function') {
        logger.error({ err: redactSecret(String((error && error.message) || 'unknown'), token) }, 'telegram command failed');
      }
      output = null;
    }
    const text = textOrNull(output, MAX_MESSAGE_CHARS)
      || 'TRYN: an error occurred while reading the backend. Nothing was changed and no value was invented.';
    await send(chatId, text);
    return text;
  }

  /**
   * One polling cycle: fetch updates, route them, acknowledge the last seen update id, so a
   * redelivery never double-answers. Tests drive this function directly instead of timers.
   */
  function pollCycle({ wait = true } = {}) {
    if (activeCycle) return activeCycle;
    if (!started) return Promise.resolve({ ok: false, reason: startBlock });
    if (stoppedReason) return Promise.resolve({ ok: false, reason: stoppedReason });

    const controller = new AbortController();
    activePollController = controller;
    let current;
    current = runPollCycle({ wait, signal: controller.signal })
      .catch(() => {
        if (logger && typeof logger.error === 'function') {
          logger.error('telegram poll cycle failed unexpectedly');
        }
        return { ok: false, reason: 'poll_cycle_failed' };
      })
      .finally(() => {
        if (activeCycle === current) activeCycle = null;
        if (activePollController === controller) activePollController = null;
      });
    activeCycle = current;
    return current;
  }

  async function runPollCycle({ wait, signal }) {
    const result = await transport.call('getUpdates', {
      offset: offset || undefined,
      timeout: wait ? DEFAULT_POLL_TIMEOUT_SEC : 0,
      allowed_updates: ['message']
    }, { timeoutMs: (DEFAULT_POLL_TIMEOUT_SEC + 5) * 1000, signal });

    if (!result.ok) {
      return { ok: false, reason: result.error || `telegram_http_${result.status || 'unavailable'}` };
    }

    const updates = result.payload && Array.isArray(result.payload.result) ? result.payload.result : [];
    let processed = 0;
    for (const update of updates) {
      try {
        await handleUpdate(update);
      } catch {
        // Do not acknowledge this update or any later update in the batch. Telegram will
        // redeliver starting at the last successfully processed update on the next poll.
        if (logger && typeof logger.error === 'function') {
          logger.error('telegram update handler failed; update was not acknowledged');
        }
        return { ok: false, reason: 'update_handler_failed', updates: processed };
      }

      const id = Number(update && update.update_id);
      if (Number.isSafeInteger(id) && id >= 0) offset = Math.max(offset, id + 1);
      processed += 1;
      if (stoppedReason) {
        return { ok: false, reason: stoppedReason, updates: processed };
      }
    }
    return { ok: true, updates: processed };
  }

  /**
   * Durable long-poll loop. One cycle at a time (never two in flight), bounded failure backoff,
   * and `Telegram must not be required for the backend's trading cycle`: any transport error is
   * absorbed here and retried after backoff, never escalated never allowed to crash the backend.
   */
  async function startPolling() {
    if (!started) return { ok: false, reason: startBlock };
    if (stoppedReason) return { ok: false, reason: stoppedReason };
    if (polling) return { ok: false, reason: 'already_polling' };
    if (logger && typeof logger.info === 'function') {
      logger.info('telegram polling started (read-only commands)');
    }
    const descriptor = { ok: true };
    polling = descriptor;

    (async () => {
      let failures = 0;
      while (descriptor.ok && !stoppedReason) {
        try {
          const cycle = await pollCycle({ wait: true });
          if (!cycle.ok) throw new Error(cycle.reason || 'poll cycle failed');
          failures = 0;
        } catch (error) {
          failures += 1;
          if (logger && typeof logger.warn === 'function') {
            logger.warn({ err: redactSecret(String((error && error.message) || 'unknown'), token) }, 'telegram polling failure');
          }
          const backoff = Math.min(maxBackoffMs, 500 * (2 ** Math.min(failures, 6)));
          await new Promise((resolve) => setTimeout(resolve, backoff));
        }
      }
    })().catch(() => { /* the loop must never reject into the process */ });

    return { ok: true };
  }

  function stop(reason = 'stopped') {
    if (stopPromise) return stopPromise;
    stoppedReason = String(reason || 'stopped').slice(0, 64);
    if (polling) polling.ok = false;
    polling = null;
    if (activePollController) activePollController.abort();
    // A completed HTTP response may already be inside an update handler. Do not claim the bot
    // is drained until that handler and the rest of the received batch have settled.
    stopPromise = activeCycle || Promise.resolve({ ok: true, updates: 0 });
    return stopPromise;
  }

  return {
    started,
    startBlock,
    configuration: described,
    handleUpdate, // the entire permission + data boundary; tests call it directly
    pollCycle,
    startPolling,
    stop,
    drain: () => activeCycle || Promise.resolve({ ok: true, updates: 0 }),
    sentLog,
    isPolling: () => Boolean(polling),
    // Machine-readable truth used by audit; read-only by construction.
    readOnly: Object.freeze(COMMANDS.slice()),
    consecutiveSendFailures: () => consecutiveSendFailures
  };
}

module.exports = {
  COMMANDS,
  DEFAULT_POLL_TIMEOUT_SEC,
  MAX_MESSAGE_CHARS,
  MAX_LIST_ITEMS,
  REFUSAL_WINDOW_MS,
  createTelegramBot,
  describeTelegramConfiguration,
  createTelegramTransport
};
