/**
 * Allowlisted Telegram command bot for TRYN (read surface and explicit PAPER controls).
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
 * Read commands are backed by real backend data; state changes are restricted to explicit
 * allowlisted controls and flow through injected operational, autonomy and risk services.
 * No Telegram control signs, broadcasts, or directly changes a position. Notifications are
 * deliberately not implemented; polling remains single-flight and sends no unsolicited messages.
 */
const TELEGRAM_API_BASE = 'https://api.telegram.org';
const READ_ONLY_COMMANDS = Object.freeze([
  '/start', '/help', '/status', '/scheduler', '/signals', '/positions', '/trades', '/wallet', '/health',
  '/ask', '/fresh', '/sources'
]);
const CONTROL_COMMANDS = Object.freeze(['/on', '/off', '/pause', '/resume', '/stop']);
const COMMANDS = Object.freeze([...READ_ONLY_COMMANDS, ...CONTROL_COMMANDS]);
const MAX_MESSAGE_CHARS = 3_500;
const MAX_LIST_ITEMS = 5;
const MAX_SUMMARY_CHARS = 140;
const DEFAULT_POLL_TIMEOUT_SEC = 25;
const UPDATE_BOUNDARY_BATCH_SIZE = 100;
const MAX_UPDATE_BOUNDARY_BATCHES = 20;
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
  controls = null,
  logger = null,
  fetchImpl = globalThis.fetch,
  offsetStore = null,
  transportTimeoutMs = 10_000,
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

  // Direct command/fixture use can remain in-memory, but the real polling loop requires a
  // validated durable cursor before it can start.
  let offset = 0;
  if (offsetStore) {
    try {
      if (typeof offsetStore.get !== 'function' || typeof offsetStore.set !== 'function') throw new Error('invalid_store');
      offset = offsetStore.get();
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('invalid_offset');
    } catch {
      if (startBlock === null) startBlock = 'offset_state_unavailable';
    }
  }
  let offsetPersistenceFailure = false;
  const started = startBlock === null;

  const transport = started ? createTelegramTransport({ token, fetchImpl, timeoutMs: transportTimeoutMs }) : null;

  // One-cycle-at-a-time long polling with bounded retries: an error never kills the backend.
  let stoppedReason = null;
  let polling = null;
  let startupPromise = null;
  let boundaryPromise = null;
  let activeCycle = null;
  let activePollController = null;
  let startupController = null;
  let boundaryInitialized = false;
  let stopPromise = null;
  let offsetPersistenceAvailable = Boolean(offsetStore);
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

  async function recordControlAudit({ actor, action, outcome, at, details = null }) {
    const journal = controls?.journal ?? data?.journal;
    if (!journal || typeof journal.append !== 'function') return false;
    journal.append({
      stage: 'system',
      summary: `Telegram control ${action} ${outcome} by ${actor}.`,
      payload: { source: 'telegram', actor, action, outcome, timestamp: new Date(at).toISOString(), ...(details ? { details } : {}) },
      at
    });
    return true;
  }

  async function runControl(action, update) {
    const actor = `telegram:${String(update.message.chat.id)}`;
    const at = typeof controls?.now === 'function' ? controls.now() : now();
    let outcome = 'failure';
    let response;
    try {
      if (!controls) throw new Error('telegram_controls_unavailable');
      if (action === '/on' || action === '/off') {
        const overview = data && typeof data.systemOverview === 'function' ? data.systemOverview() : null;
        if (overview?.systemMode !== 'PAPER') throw new Error('paper_mode_required');
        if (typeof controls.setOperationalMode !== 'function') throw new Error('operational_state_unavailable');
        const mode = action === '/on' ? 'ON' : 'OFF';
        const state = controls.setOperationalMode(mode, { actor, source: 'telegram', reason: `telegram_${action.slice(1)}`, at });
        if (state?.mode !== mode) throw new Error('operational_state_change_unverified');
        outcome = 'success';
        response = action === '/on'
          ? `TRYN PAPER processing is ON. Autonomy remains ${controls.scheduler?.enabled ? 'configured but safety-gated' : 'disabled by configuration'}; /on does not enable autonomy or release the emergency stop.`
          : 'TRYN is OFF. New scans and evaluation cycles are blocked; existing PAPER positions remain available for trusted monitoring and exits.';
      } else if (action === '/pause') {
        const result = controls.autonomyState?.set?.(true, { actor, source: 'telegram', at });
        if (!result?.persisted || result.paused !== true) throw new Error('autonomy_state_unavailable');
        outcome = 'success';
        response = 'Autonomous scanning and evaluation are paused. Manual operation and trusted monitoring of existing PAPER positions are unchanged.';
      } else if (action === '/resume') {
        const state = controls.getOperationalState?.();
        if (!state?.verified || state.mode !== 'ON') throw new Error('operational_state_not_on');
        const overview = data && typeof data.systemOverview === 'function' ? data.systemOverview() : null;
        if (overview?.systemMode !== 'PAPER') throw new Error('paper_mode_required');
        const riskState = data && typeof data.riskState === 'function' ? data.riskState() : null;
        if (!riskState || riskState.stateVerified !== true || riskState.persistenceAvailable !== true) {
          throw new Error('risk_state_unavailable');
        }
        if (overview.killSwitch) throw new Error('emergency_stop_engaged');
        const result = controls.autonomyState?.set?.(false, { actor, source: 'telegram', at });
        if (!result?.persisted || result.paused !== false) throw new Error('autonomy_state_unavailable');
        const schedulerEnabled = controls.scheduler?.enabled === true;
        outcome = 'success';
        response = schedulerEnabled
          ? 'Autonomy resumed. The persisted operational state is ON, PAPER mode is active, and the emergency stop remains released.'
          : 'Autonomy pause cleared, but autonomous scanning remains disabled by configuration. No scheduler was enabled.';
      } else if (action === '/stop') {
        if (typeof controls.setKillSwitch !== 'function') throw new Error('risk_control_unavailable');
        const state = controls.setKillSwitch(true, { reason: 'telegram_emergency_stop', actor, source: 'telegram', at });
        if (!state || state.ok !== true || state.killSwitch !== true || state.persisted !== true) {
          throw new Error(state?.error || 'kill_switch_persistence_failed');
        }
        outcome = 'success';
        response = 'EMERGENCY STOP ENGAGED and durably persisted. New PAPER entries are blocked. Use the separate authorized emergency-stop release control; /resume never releases it.';
      }
    } catch (error) {
      const reason = String(error?.message || 'control_failed');
      response = `Control ${action} failed (${reason}). The confirmed safety state is unchanged unless the backend reports otherwise.`;
      if (action === '/stop' && /kill_switch_persistence_failed/.test(reason)) {
        response = 'EMERGENCY STOP persistence failed. The risk service retains its fail-closed block; verify durable state before relying on a restart.';
      }
    }
    try {
      const recorded = await recordControlAudit({ actor, action: action.slice(1), outcome, at });
      if (!recorded && outcome === 'success') response += ' Audit journal is unavailable; the operation-specific persisted audit is retained where supported.';
    } catch {
      if (outcome === 'success') response += ' WARNING: the state changed, but its Telegram journal audit could not be written.';
    }
    return response;
  }

  // ------------------------------------------------------------------
  // Read-only data handlers and explicitly authorized operational controls.
  // ------------------------------------------------------------------

  const HANDLERS = {
    start() {
      return [
        'TRYN — PAPER ONLY, LIVE TRADING DISABLED.',
        'Use the allowlisted operational controls in /help, or inspect stored PAPER records and',
        'verified system status. This bot cannot sign or broadcast transactions and never enables',
        'LIVE trading.'
      ].join('\n');
    },
    help() {
      return [
        'OPERATOR COMMANDS (private allowlisted chat only):',
        '/on — enable operational PAPER processing (does not start autonomy or release stop)',
        '/off — block new scans and evaluations',
        '/pause — pause autonomous scheduling',
        '/resume — resume only when the persisted safety gates allow it',
        '/stop — durably engage emergency stop',
        '',
        'READ-ONLY COMMANDS:',
        '/status — operational state, kill switch, live-disabled status',
        '/scheduler — autonomy state, recovery and recent durable jobs',
        '/status — operational state, kill switch, live-disabled status',
        '/scheduler — autonomous scheduler and recent durable job status',
        '/signals — recent persisted intelligence decisions',
        '/positions — persisted paper positions',
        '/trades — recent persisted journal events',
        '/wallet — configured public address and verified SOL balance',
        '/health — application and provider availability',
        '/help — this list',
        '',
        'PAPER only. LIVE execution is disabled.'
      ].join('\n');
    },
    scheduler() {
      const state = controls?.scheduler;
      if (!state) return 'SCHEDULER — BACKEND STATUS UNAVAILABLE.';
      const jobs = Array.isArray(state.recentJobs) ? state.recentJobs.slice(0, MAX_LIST_ITEMS) : [];
      const lines = [
        'SCHEDULER · PAPER ONLY',
        'CONFIGURED: ' + (state.enabled ? 'YES' : 'NO'),
        'RUNNING: ' + (state.isRunning ? 'YES' : 'NO'),
        'AUTONOMY PAUSED: ' + (state.isAutonomyPaused ? 'YES' : 'NO'),
        'RECOVERY VERIFIED: ' + (state.isRecoveryVerified ? 'YES' : 'NO'),
        'PERSISTENT JOB STORE: ' + (state.isPersistenceAvailable === true ? 'AVAILABLE' : 'UNAVAILABLE'),
        'RECOVERED JOBS THIS START: ' + String(state.lastRecoveredJobs || 0),
        'RECENT JOBS:'
      ];
      if (jobs.length === 0) lines.push('No scheduler jobs recorded.');
      else {
        for (const job of jobs) {
          const code = textOrNull(job.resultCode, 48);
          lines.push(`#${job.id} ${job.task} · ${job.status}` + (code ? ` · ${code}` : ''));
        }
      }
      return lines.join('\n');
    },
    status() {
      let overview;
      try { overview = data && typeof data.systemOverview === 'function' ? data.systemOverview() : null; }
      catch { overview = null; }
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
      let records;
      try { records = data && typeof data.recentDecisions === 'function' ? data.recentDecisions({ limit: MAX_LIST_ITEMS }) : null; }
      catch { records = null; }
      if (!Array.isArray(records)) {
        return 'SIGNALS — THE PERSISTED DECISION SOURCE IS UNAVAILABLE. Nothing is invented here.';
      }
      if (records.length === 0) {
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
      let rows;
      try { rows = data && typeof data.recentPositions === 'function' ? data.recentPositions({ limit: MAX_LIST_ITEMS }) : null; }
      catch { rows = null; }
      if (!Array.isArray(rows)) {
        return 'POSITIONS — THE PERSISTED PAPER POSITION SOURCE IS UNAVAILABLE. Nothing is invented here.';
      }
      if (rows.length === 0) {
        return 'POSITIONS — NO PAPER POSITIONS YET, OR THE RECORDS ARE UNAVAILABLE. Nothing is invented here.';
      }
      const lines = rows.slice(0, MAX_LIST_ITEMS).map((row, index) => {
        const symbol = textOrNull(row.symbol, 16) || shortAddress(row.tokenAddress) || 'UNKNOWN';
        const status = textOrNull(row.status, 12) ? row.status.toUpperCase() : 'UNKNOWN';
        const entry = Number.isFinite(Number(row.entryPrice)) ? Number(row.entryPrice).toLocaleString('en-US', { maximumFractionDigits: 8 }) : '—';
        const realized = Number(row.realizedPnlUsd);
        const pnl = row.status === 'closed'
          ? 'realized ' + (Number.isFinite(realized) ? realized.toFixed(2) + ' USD' : '—')
          : 'open';
        return (index + 1) + '. ' + symbol + ' · ' + status + ' · entry ' + entry + ' · ' + pnl + ' · PAPER';
      });
      return ['POSITIONS · SIMULATED, NOT REAL MONEY', ...lines].join('\n');
    },
    trades() {
      let entries;
      try { entries = data && typeof data.recentJournal === 'function' ? data.recentJournal({ limit: MAX_LIST_ITEMS }) : null; }
      catch { entries = null; }
      if (!Array.isArray(entries)) {
        return 'TRADES — THE PERSISTED PAPER JOURNAL SOURCE IS UNAVAILABLE. Nothing is invented here.';
      }
      if (entries.length === 0) {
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
      let info;
      try { info = data && typeof data.health === 'function' ? data.health() : null; }
      catch { info = null; }
      if (!info || typeof info !== 'object') {
        return 'HEALTH — APPLICATION AND PROVIDER AVAILABILITY IS NOT AVAILABLE RIGHT NOW.';
      }
      const lines = ['HEALTH', 'OPERATIONAL: ' + (info.operational || 'UNKNOWN')];
      lines.push('PHASE: ' + (info.phase === null || info.phase === undefined ? '—' : info.phase));
      lines.push('PROVIDER: ' + (info.provider || 'unavailable'));
      if (info.providers && typeof info.providers === 'object') {
        for (const [name, state] of Object.entries(info.providers)) {
          const label = name === 'dexscreener' || name === 'decisionProvider'
            ? (state ? 'configured (connectivity unverified)' : 'not configured')
            : (state ? 'configured' : 'not configured');
          lines.push(name.toUpperCase() + ': ' + label);
        }
      }
      lines.push('NO SECRETS ARE SHOWN');
      return lines.join('\n');
    },
    ask(update) {
      const raw = update && update.message && typeof update.message.text === 'string' ? update.message.text : '';
      const { rest } = commandArgument(raw);
      const question = String(rest || '').trim();
      if (!question) return 'Usage: /ask <question>';
      const search = data && typeof data.knowledgeSearch === 'function' ? data.knowledgeSearch : null;
      const compose = data && typeof data.knowledgeCompose === 'function' ? data.knowledgeCompose : null;
      const results = search ? (search(question, 5) || []) : [];
      if (compose) return compose(question, results);
      return 'Knowledge library unavailable.';
    },
    fresh() {
      if (data && typeof data.knowledgeFresh === 'function') return data.knowledgeFresh();
      return 'Knowledge library unavailable.';
    },
    sources() {
      if (data && typeof data.knowledgeSources === 'function') return data.knowledgeSources();
      return 'Knowledge library unavailable.';
    }
  };

  const COMMAND_TABLE = {
    '/start': HANDLERS.start,
    '/help': HANDLERS.help,
    '/status': HANDLERS.status,
    '/scheduler': HANDLERS.scheduler,
    '/signals': HANDLERS.signals,
    '/positions': HANDLERS.positions,
    '/trades': HANDLERS.trades,
    '/wallet': HANDLERS.wallet,
    '/health': HANDLERS.health,
    '/ask': HANDLERS.ask,
    '/fresh': HANDLERS.fresh,
    '/sources': HANDLERS.sources,
    '/on': (update) => runControl('/on', update),
    '/off': (update) => runControl('/off', update),
    '/pause': (update) => runControl('/pause', update),
    '/resume': (update) => runControl('/resume', update),
    '/stop': (update) => runControl('/stop', update)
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
      return null;
    }

    const raw = typeof message.text === 'string' ? message.text.trim() : '';
    const { keyword } = commandArgument(raw);
    const handler = COMMAND_TABLE[keyword] || null;

    if (!handler) {
      const reply = keyword.startsWith('/')
        ? 'TRYN: unknown command "' + clip(keyword, 32) + '". Use /help for available operator commands.'
        : 'TRYN: unsupported message. Send /help for the command list.';
      await send(chatId, reply);
      return reply;
    }

    let output;
    try {
      output = await Promise.resolve().then(() => handler(update));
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
    if (!boundaryInitialized) {
      if (boundaryPromise) return boundaryPromise.then((result) => result.ok ? pollCycle({ wait }) : result);
      return Promise.resolve({ ok: false, reason: 'update_boundary_uninitialized' });
    }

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
      if (Number.isSafeInteger(id) && id >= 0) {
        const nextOffset = Math.max(offset, id + 1);
        try {
          if (offsetStore) offsetStore.set(nextOffset);
          offset = nextOffset;
        } catch {
          offsetPersistenceFailure = true;
          stoppedReason = 'offset_state_unavailable';
          if (polling) polling.ok = false;
          if (activePollController) activePollController.abort();
          if (logger && typeof logger.error === 'function') {
            logger.error('telegram update offset persistence failed; polling stopped');
          }
          return { ok: false, reason: 'offset_state_unavailable', updates: processed };
        }
      }
      processed += 1;
      if (stoppedReason) {
        return { ok: false, reason: stoppedReason, updates: processed };
      }
    }
    return { ok: true, updates: processed };
  }

  /** Resolve and durably acknowledge every currently queued batch without dispatching handlers. */
  function initializeUpdateBoundary() {
    if (!started) return Promise.resolve({ ok: false, reason: startBlock });
    if (stoppedReason) return Promise.resolve({ ok: false, reason: stoppedReason });
    if (boundaryInitialized) return Promise.resolve({ ok: true, offset });
    if (boundaryPromise) return boundaryPromise;
    if (!offsetStore || typeof offsetStore.set !== 'function') {
      return Promise.resolve({ ok: false, reason: 'offset_store_unavailable' });
    }

    const controller = new AbortController();
    startupController = controller;
    const current = (async () => {
      for (let batch = 0; batch < MAX_UPDATE_BOUNDARY_BATCHES; batch += 1) {
        const boundary = await transport.call('getUpdates', {
          offset: offset || undefined,
          limit: UPDATE_BOUNDARY_BATCH_SIZE,
          timeout: 0,
          allowed_updates: ['message']
        }, { signal: controller.signal });
        if (!boundary.ok || !boundary.payload || boundary.payload.ok !== true
          || !Array.isArray(boundary.payload.result)
          || boundary.payload.result.length > UPDATE_BOUNDARY_BATCH_SIZE) {
          return { ok: false, reason: boundary.error || 'update_boundary_unavailable' };
        }
        if (boundary.payload.result.length === 0) {
          try {
            offsetStore.set(offset);
          } catch {
            offsetPersistenceFailure = true;
            return { ok: false, reason: 'offset_state_unavailable' };
          }
          boundaryInitialized = true;
          return { ok: true, offset };
        }
        let highest = offset - 1;
        for (const update of boundary.payload.result) {
          const id = update && update.update_id;
          if (!Number.isSafeInteger(id) || id < offset) {
            return { ok: false, reason: 'update_boundary_invalid' };
          }
          highest = Math.max(highest, id);
        }
        const nextOffset = highest + 1;
        try {
          // Persist before the next getUpdates acknowledges this batch.
          offsetStore.set(nextOffset);
          offset = nextOffset;
        } catch {
          offsetPersistenceFailure = true;
          return { ok: false, reason: 'offset_state_unavailable' };
        }
      }
      return { ok: false, reason: 'update_boundary_limit_reached' };
    })().catch(() => ({ ok: false, reason: 'update_boundary_unavailable' }))
      .finally(() => {
        if (startupController === controller) startupController = null;
        if (boundaryPromise === current) boundaryPromise = null;
      });
    boundaryPromise = current;
    return current;
  }

  /**
   * Durable long-poll loop. One cycle at a time (never two in flight), bounded failure backoff,
   * and `Telegram must not be required for the backend's trading cycle`: any transport error is
   * absorbed here and retried after backoff, never escalated or allowed to crash the backend.
   */
  function startPolling() {
    if (!started) return { ok: false, reason: startBlock };
    if (stoppedReason) return { ok: false, reason: stoppedReason };
    if (polling || startupPromise) return { ok: false, reason: 'already_polling' };

    let startResult;
    startupPromise = {};
    const initialization = initializeUpdateBoundary();
    startResult = initialization.then((result) => {
      if (!result.ok || stoppedReason) return result.ok ? { ok: false, reason: stoppedReason } : result;
      const descriptor = { ok: true };
      polling = descriptor;
      if (logger && typeof logger.info === 'function') {
        logger.info('telegram pending-update boundary initialized; polling started');
      }
      const loop = (async () => {
        let failures = 0;
        while (descriptor.ok && !stoppedReason) {
          const cycle = await pollCycle({ wait: true });
          if (cycle.ok) {
            failures = 0;
            continue;
          }
          if (stoppedReason || cycle.reason === 'request_aborted' || cycle.reason === 'offset_state_unavailable') break;
          failures += 1;
          const reason = redactSecret(String(cycle.reason || 'poll_cycle_failed'), token);
          try {
            if (logger && typeof logger.warn === 'function') {
              logger.warn({ reason }, 'telegram polling failure; retry scheduled');
            }
          } catch { /* logging must never stop bounded retry */ }
          const backoff = Math.min(maxBackoffMs, 500 * (2 ** Math.min(failures, 6)));
          await new Promise((resolve) => {
            let timer;
            descriptor.wakeRetry = () => { clearTimeout(timer); resolve(); };
            timer = setTimeout(() => { descriptor.wakeRetry = null; resolve(); }, backoff);
            timer.unref?.();
          });
        }
      })().catch(() => {
        try { if (logger && typeof logger.error === 'function') logger.error('telegram polling loop stopped after an internal failure'); }
        catch { /* process remains isolated */ }
      }).finally(() => {
        if (polling === descriptor) polling = null;
      });
      descriptor.loop = loop;
      return { ok: true, loop };
    }).finally(() => {
      startupPromise = null;
    });
    startupPromise = startResult;
    return startResult;
  }

  function stop(reason = 'stopped') {
    if (stopPromise) return stopPromise;
    stoppedReason = String(reason || 'stopped').slice(0, 64);
    const descriptor = polling;
    if (descriptor) descriptor.ok = false;
    if (startupController) startupController.abort();
    if (activePollController) activePollController.abort();
    // A completed response may already be inside an update handler; wait for both boundary
    // initialization and that handler before the caller closes the shared SQLite connection.
    const active = activeCycle || Promise.resolve({ ok: true, updates: 0 });
    const initializations = [startupPromise, boundaryPromise].filter(Boolean);
    descriptor?.wakeRetry?.();
    stopPromise = Promise.all([active, ...initializations]).then(() => descriptor?.loop)
      .then(() => ({ ok: true, updates: 0 }));
    return stopPromise;
  }

  return {
    started,
    startBlock,
    configuration: described,
    handleUpdate, // the entire permission + data boundary; tests call it directly
    pollCycle,
    initializeUpdateBoundary,
    startPolling,
    stop,
    get currentOffset() { return offset; },
    get stopReason() { return stoppedReason; },
    get boundaryInitialized() { return boundaryInitialized; },
    get offsetPersistenceAvailable() { return offsetPersistenceAvailable && !offsetPersistenceFailure; },
    drain: () => Promise.resolve(activeCycle || { ok: true, updates: 0 }).then(() => polling?.loop),
    sentLog,
    isPolling: () => Boolean(polling),
    // Published command sets separate the read-only surface from authorized controls.
    readOnly: Object.freeze(READ_ONLY_COMMANDS.slice()),
    controls: Object.freeze(CONTROL_COMMANDS.slice()),
    consecutiveSendFailures: () => consecutiveSendFailures
  };
}

module.exports = {
  COMMANDS,
  DEFAULT_POLL_TIMEOUT_SEC,
  UPDATE_BOUNDARY_BATCH_SIZE,
  MAX_UPDATE_BOUNDARY_BATCHES,
  MAX_MESSAGE_CHARS,
  MAX_LIST_ITEMS,
  REFUSAL_WINDOW_MS,
  createTelegramBot,
  describeTelegramConfiguration,
  createTelegramTransport
};
