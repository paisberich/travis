/* ============================================================
   TRYN — TELEGRAM MINI APP (miniapp.js)

   A read-only window into the TRYN backend, opened from Telegram.

   SECURITY CONTRACT
   - Identity comes only from Telegram.WebApp.initData, which is sent to the server and verified
     there (backend/telegram/miniapp-auth.js, Telegram's official HMAC algorithm).
     Telegram.WebApp.initDataUnsafe is NEVER trusted or read.
   - The short-lived read-only bearer token returned by POST /api/telegram/session lives in a
     module-private variable only. It is never written to localStorage, sessionStorage, a URL,
     a cookie, a DOM attribute or a log line.
   - The token is sent as `Authorization: Bearer` on data reads, and every data read goes through
     the protected Mini App routes under /api/telegram/miniapp/… The server verifies the bearer
     session against the database (digest, expiry, revocation) on every single request before any
     data is returned; the app never relies on a client-side check for security.
   - This app is strictly read-only: it requests no write or control endpoint — no ON/OFF, no
     scan, no evaluate, no close, no kill switch. LIVE TRADING DISABLED always.
   - No mock data exists in this app: mock-data.js is not loaded, and a failed read renders an
     explicit error state instead of invented content.

   REUSE: the TRAVIS SCOTT design system (style.css) and the TRYN API client's pure mappers,
   reducers and formatters (api-client.js / window.TS_API). The client's own transport is
   cookie/CSRF-based and cannot attach a bearer token, so this file uses one thin transport with
   the same { ok, status, data, error } result contract and feeds every response through the
   client's mappers, which is where shape validation and the empty/unavailable/malformed
   distinction live.
============================================================ */
(function (global) {
  'use strict';

  const api = global.TS_API;

  // The exact read endpoints this app uses: the protected Mini App surface only. Placeholders
  // (/api/signals, /api/trades, ...) are deliberately absent, no write route appears anywhere in
  // this file, and no public (unauthenticated) read path is used — every route below sits behind
  // the server-side Mini App bearer-session check. POST /api/telegram/session is the session
  // exchange itself and is the only request made without a bearer token.
  const MINI = '/api/telegram/miniapp';
  const ENDPOINTS = {
    session: '/api/telegram/session',
    mode: MINI + '/system/mode',
    status: MINI + '/status',
    decisions: MINI + '/intelligence/decisions?limit=10',
    homeDecisions: MINI + '/intelligence/decisions?limit=3',
    positions: MINI + '/paper/positions?limit=10',
    outcomes: MINI + '/paper/positions/{id}/outcomes',
    journal: MINI + '/paper/journal?limit=50',
    wallet: MINI + '/wallet',
    intelligenceStatus: MINI + '/intelligence/status',
    version: MINI + '/version',
    marketStatus: MINI + '/market/status'
  };

  const SURFACES = ['home', 'signals', 'positions', 'trades', 'wallet', 'settings'];

  // Memory only. The single place a bearer token may exist in this application.
  let session = null;

  // ------------------------------------------------------------------
  // Transport — the only function that talks to the network.
  // ------------------------------------------------------------------

  /** One request, always resolving to the TRYN API client's result contract. */
  async function miniRequest(path, options) {
    const opts = options || {};
    const headers = {};
    const init = { method: opts.method || 'GET', credentials: 'same-origin', headers };
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    // The bearer token is attached from memory and never placed anywhere else.
    if (session && session.token) headers.authorization = 'Bearer ' + session.token;

    let response;
    try {
      response = await global.fetch(path, init);
    } catch (error) {
      return {
        ok: false,
        status: 0,
        data: null,
        error: { code: 'network_error', message: 'THE TRYN BACKEND IS UNREACHABLE — RETRY.' }
      };
    }

    let data = null;
    let parseFailed = false;
    try {
      data = await response.json();
    } catch (error) {
      parseFailed = true;
    }

    const ok = response.status >= 200 && response.status < 300 && !parseFailed;
    if (ok) return { ok: true, status: response.status, data, error: null };
    return {
      ok: false,
      status: response.status,
      data: parseFailed ? null : data,
      error: {
        code: (data && typeof data.error === 'string' && data.error) || ('http_' + response.status),
        message: (data && typeof data.message === 'string' && data.message)
          || 'THE REQUEST COULD NOT BE COMPLETED.'
      }
    };
  }

  // ------------------------------------------------------------------
  // Telegram integration (official client API only)
  // ------------------------------------------------------------------

  /** Adapts the shell to the Telegram theme where the client exposes one. Best effort. */
  function applyTelegramTheme(tg) {
    const root = document.getElementById('miniapp');
    const params = tg && tg.themeParams && typeof tg.themeParams === 'object' ? tg.themeParams : null;
    if (!root || !root.style || typeof root.style.setProperty !== 'function') return;
    const map = {
      bg_color: '--bg',
      text_color: '--text',
      hint_color: '--text-faint',
      secondary_bg_color: '--panel',
      button_color: '--text',
      button_text_color: '--bg'
    };
    for (const [source, target] of Object.entries(map)) {
      const value = params && typeof params[source] === 'string' ? params[source] : null;
      if (value) root.style.setProperty(target, value);
    }
  }

  /** Returns the raw Telegram initData string, or '' when this is not a Telegram Mini App. */
  function telegramInitData() {
    const tg = global.Telegram && global.Telegram.WebApp;
    if (!tg || typeof tg !== 'object') return '';
    try {
      if (typeof tg.ready === 'function') tg.ready();
      if (typeof tg.expand === 'function') tg.expand();
    } catch (error) {
      // A client-side SDK hiccup must never fabricate identity: fall through and fail closed.
    }
    applyTelegramTheme(tg);
    // initData only. initDataUnsafe is never read anywhere in this file.
    return typeof tg.initData === 'string' ? tg.initData : '';
  }

  // ------------------------------------------------------------------
  // Small DOM helpers (textContent only — API data is never treated as HTML)
  // ------------------------------------------------------------------

  function el(tagName, className, text) {
    const node = document.createElement(tagName);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function orDash(value) {
    return value === null || value === undefined || value === '' ? '—' : String(value);
  }

  function row(label, value) {
    const node = el('div', 'row');
    node.appendChild(el('span', 'row-label', label));
    node.appendChild(el('span', 'row-value', orDash(value)));
    return node;
  }

  function shortMint(value) {
    return api && typeof api.shortMint === 'function' ? api.shortMint(value) : value;
  }

  function formatRecordedAt(value) {
    return api && typeof api.formatRecordedAt === 'function' ? api.formatRecordedAt(value) : orDash(value);
  }

  // ------------------------------------------------------------------
  // Session gate — data is never fetched before the exchange succeeds
  // ------------------------------------------------------------------

  function gate(title, note, retryVisible) {
    const gateEl = document.getElementById('gate');
    const titleEl = document.getElementById('gateTitle');
    const noteEl = document.getElementById('gateNote');
    const retryEl = document.getElementById('gateRetry');
    if (titleEl) titleEl.textContent = title;
    if (noteEl) noteEl.textContent = note;
    if (retryEl) retryEl.hidden = !retryVisible;
    if (gateEl) gateEl.hidden = false;
  }

  function closeGate() {
    const gateEl = document.getElementById('gate');
    if (gateEl) gateEl.hidden = true;
  }

  const ENTRY_NOTE = 'OPEN TRYN FROM TELEGRAM. This read-only Mini App verifies its launch data '
    + 'with the TRYN backend before showing anything, and it does not run in a normal browser tab.';

  const AUTH_FAILED_TITLE = 'SESSION NOT ESTABLISHED';
  const AUTH_FAILED_NOTE = 'A read-only TRYN session could not be established. No data has been '
    + 'loaded. Press RETRY to try again.';

  /**
   * The one authentication flow: raw initData -> POST /api/telegram/session -> memory-only
   * bearer token -> data. A failure shows a safe error and a retry action, and no data request
   * is ever made before the exchange has succeeded.
   */
  async function startSession() {
    gate('TRYN MINI APP', 'CHECKING TELEGRAM…', false);

    const initData = telegramInitData();
    if (!initData) {
      gate('OPEN TRYN FROM TELEGRAM', ENTRY_NOTE, false);
      return;
    }

    const result = await miniRequest(ENDPOINTS.session, { method: 'POST', body: { initData } });
    const token = result.ok && result.data && result.data.authenticated === true ? result.data.token : null;
    if (typeof token !== 'string' || !token) {
      session = null;
      gate(AUTH_FAILED_TITLE, result.error ? result.error.message || AUTH_FAILED_NOTE : AUTH_FAILED_NOTE, true);
      return;
    }

    session = {
      token,
      expiresAt: typeof result.data.expiresAt === 'string' ? result.data.expiresAt : null
    };
    closeGate();
    loaded.home = true;
    showView('home');
    loadSurface('home');
  }

  // ------------------------------------------------------------------
  // Surface state (the TRYN API client's reducers own the phase machine:
  // loading / loaded-empty / loaded / unavailable / malformed are distinct states)
  // ------------------------------------------------------------------

  const states = {
    signals: api.initialSignalsState(),
    positions: api.initialPositionsState(),
    trades: api.initialTradesState(),
    wallet: api.initialWalletState(),
    settings: api.initialSettingsState()
  };
  const loaded = { home: false, signals: false, positions: false, trades: false, wallet: false, settings: false };
  const homeSignals = api.initialSignalsState();
  const homeStatus = { phase: 'idle', mode: null, status: null, message: null };

  function setNote(id, text, isError) {
    const node = document.getElementById(id);
    if (!node) return;
    node.textContent = text;
    node.classList.toggle('is-error', Boolean(isError));
  }

  function setEmpty(id, visible) {
    const node = document.getElementById(id);
    if (node) node.hidden = !visible;
  }

  // ------------------------------------------------------------------
  // HOME — operational state + backend status + a concise signal preview
  // ------------------------------------------------------------------

  function renderHomeStatus() {
    const list = document.getElementById('homeStatusList');
    if (!list) return;
    list.replaceChildren();
    const mode = homeStatus.mode;
    const status = homeStatus.status;
    list.appendChild(row('OPERATIONAL STATE', mode ? mode.mode : '—'));
    list.appendChild(row('STATE VERIFIED', mode ? (mode.verified === true ? 'YES' : 'NO') : '—'));
    list.appendChild(row('SYSTEM MODE', status ? status.systemMode : '—'));
    list.appendChild(row('BACKEND', status ? status.status : '—'));
    list.appendChild(row('PAPER TRADING', status ? status.paperTrading : '—'));
    list.appendChild(row('MONITORING', status ? status.monitoring : '—'));
    list.appendChild(row('STATE UPDATED', mode ? formatRecordedAt(mode.updatedAt) : '—'));
    list.appendChild(row('LIVE TRADING', 'DISABLED'));
  }

  /** Compact preview rows: only fields the persisted decision records actually carry. */
  function renderSignalCards(container, rows, limit) {
    container.replaceChildren();
    const bounded = rows.slice(0, limit);
    for (const rowItem of bounded) {
      const card = el('article', 'signal');
      const head = el('div', 'signal-head');
      head.appendChild(el('span', 'signal-token', shortMint(rowItem.mint) || 'UNKNOWN TOKEN'));
      head.appendChild(el('span', 'signal-class', rowItem.classification || 'NO DECISION'));
      card.appendChild(head);
      const meta = el('div', 'signal-meta');
      const conf = el('div', 'signal-meta-cell');
      conf.appendChild(el('span', 'signal-meta-value', rowItem.confidence === null ? '—' : rowItem.confidence.toFixed(2)));
      conf.appendChild(el('span', 'signal-meta-label', 'CONFIDENCE'));
      meta.appendChild(conf);
      const risk = el('div', 'signal-meta-cell');
      risk.appendChild(el('span', 'signal-meta-value', rowItem.risk ? rowItem.risk.verdict : 'NOT RECORDED'));
      risk.appendChild(el('span', 'signal-meta-label', 'RISK RECORDED'));
      meta.appendChild(risk);
      const at = el('div', 'signal-meta-cell');
      at.appendChild(el('span', 'signal-meta-value', formatRecordedAt(rowItem.recordedAt) || '—'));
      at.appendChild(el('span', 'signal-meta-label', 'RECORDED AT'));
      meta.appendChild(at);
      card.appendChild(meta);
      if (rowItem.rationale) card.appendChild(el('p', 'signal-rationale', rowItem.rationale));
      if (rowItem.risk && rowItem.risk.reasons.length) {
        card.appendChild(el('p', 'signal-flags', 'RISK FLAGS · ' + rowItem.risk.reasons.join(' · ')));
      }
      if (!rowItem.evaluated) {
        card.appendChild(el('p', 'signal-status', rowItem.fallback
          ? 'MODEL OUTPUT FAILED VALIDATION — A NON-EXECUTABLE FALLBACK WAS RECORDED.'
          : 'MODEL OUTPUT FAILED VALIDATION — THIS RECORD CARRIES NO VALID DECISION.'));
      }
      card.appendChild(el('p', 'signal-provenance', 'TRYN DECISION RECORD #' + rowItem.recordId));
      container.appendChild(card);
    }
  }

  async function loadHome() {
    setNote('homeStatusNote', 'LOADING SYSTEM STATE…', false);
    setNote('homeSignalsNote', 'LOADING LATEST SIGNALS…', false);
    renderHomeStatus();

    const [modeResult, statusResult, recordsResult] = await Promise.all([
      miniRequest(ENDPOINTS.mode),
      miniRequest(ENDPOINTS.status),
      miniRequest(ENDPOINTS.homeDecisions)
    ]);

    if (modeResult.ok && modeResult.data && typeof modeResult.data.mode === 'string') {
      homeStatus.mode = modeResult.data;
    }
    if (statusResult.ok && statusResult.data && typeof statusResult.data === 'object') {
      homeStatus.status = statusResult.data;
    }
    renderHomeStatus();
    const stateOk = Boolean(homeStatus.mode && homeStatus.status);
    setNote('homeStatusNote', stateOk
      ? 'READ-ONLY VIEW OF THE TRYN BACKEND. LIVE TRADING DISABLED.'
      : 'SYSTEM STATE UNAVAILABLE — THE BACKEND COULD NOT BE READ. PRESS REFRESH TO RETRY.', !stateOk);

    if (!recordsResult.ok) {
      // Unavailable is not empty: no empty-state claim is made when the read failed.
      setNote('homeSignalsNote', 'SIGNAL RECORDS UNAVAILABLE — THE BACKEND COULD NOT BE READ.', true);
      setEmpty('homeSignalsEmpty', false);
      return;
    }
    const rows = api.signalRowsFrom(recordsResult.data);
    if (rows === null) {
      setNote('homeSignalsNote', 'THE BACKEND RETURNED A SIGNAL RESPONSE THIS APP DOES NOT UNDERSTAND.', true);
      setEmpty('homeSignalsEmpty', false);
      return;
    }
    renderSignalCards(document.getElementById('homeSignalsList'), rows, 3);
    setEmpty('homeSignalsEmpty', rows.length === 0);
    setNote('homeSignalsNote', rows.length === 0
      ? 'NO PERSISTED INTELLIGENCE RECORDS YET.'
      : String(Math.min(rows.length, 3)) + ' MOST RECENT PERSISTED RECORDS.', false);
  }

  // ------------------------------------------------------------------
  // SIGNALS — persisted intelligence decisions + recorded risk verdicts
  // ------------------------------------------------------------------

  function renderSignals() {
    const state = states.signals;
    renderSignalCards(document.getElementById('signalsList'), state.rows, 10);
    setEmpty('signalsEmpty', state.loaded && state.rows.length === 0);
    if (state.phase === 'error') {
      setNote('signalsNote', state.message || 'THE INTELLIGENCE RECORDS COULD NOT BE READ — RETRY.', true);
    } else if (state.rows.length === 0) {
      setNote('signalsNote', 'NO INTELLIGENCE RECORDS YET. NOTHING IS INVENTED HERE.', false);
    } else {
      setNote('signalsNote', String(state.rows.length) + ' PERSISTED RECORDS READ FROM THE TRYN BACKEND.', false);
    }
  }

  async function loadSignals() {
    states.signals = api.signalsReducer(states.signals, { type: 'SIGNALS_LOAD_START' });
    setNote('signalsNote', 'LOADING INTELLIGENCE SIGNALS…', false);
    const result = await miniRequest(ENDPOINTS.decisions);
    if (!result.ok) {
      states.signals = api.signalsReducer(states.signals, {
        type: 'SIGNALS_LOAD_FAILED',
        error: result.error ? result.error.code : 'signals_unavailable',
        message: result.error ? result.error.message : null
      });
      renderSignals();
      return;
    }
    const rows = api.signalRowsFrom(result.data);
    if (rows === null) {
      states.signals = api.signalsReducer(states.signals, { type: 'SIGNALS_INVALID_PAYLOAD' });
      renderSignals();
      return;
    }
    states.signals = api.signalsReducer(states.signals, { type: 'SIGNALS_LOAD_OK', rows });
    renderSignals();
  }

  // ------------------------------------------------------------------
  // POSITIONS — persisted paper positions + their recorded checkpoints
  // ------------------------------------------------------------------

  const WALLET_REASONS = {
    public_key_not_configured: 'NO PUBLIC WALLET ADDRESS IS CONFIGURED ON THIS INSTANCE.',
    public_key_invalid: 'THE CONFIGURED WALLET_PUBLIC_KEY IS NOT A VALID SOLANA PUBLIC ADDRESS.',
    rpc_not_configured: 'NO SOLANA RPC ENDPOINT IS CONFIGURED FOR THE BALANCE READ.',
    rpc_unreachable: 'THE BALANCE COULD NOT BE READ FROM THE CONFIGURED RPC ENDPOINT. THIS IS NOT A ZERO BALANCE.',
    rpc_error: 'THE RPC ENDPOINT REPLIED WITH AN ERROR. THIS IS NOT A ZERO BALANCE.',
    timeout: 'THE BALANCE READ TIMED OUT. THIS IS NOT A ZERO BALANCE.',
    rate_limited: 'THE BALANCE READ WAS RATE LIMITED. THIS IS NOT A ZERO BALANCE.',
    malformed_response: 'THE RPC ENDPOINT SENT A REPLY THIS APP DOES NOT UNDERSTAND. THIS IS NOT A ZERO BALANCE.'
  };

  function money(value, suffix) {
    return value === null || value === undefined ? '—' : api.formatUsd(value) + (suffix || '');
  }

  function renderPositions() {
    const container = document.getElementById('positionsList');
    const state = states.positions;
    container.replaceChildren();
    setEmpty('positionsEmpty', state.loaded && state.rows.length === 0);
    if (state.phase === 'error') {
      setNote('positionsNote', state.message || 'THE PAPER POSITIONS COULD NOT BE READ — RETRY.', true);
    } else {
      setNote('positionsNote', state.rows.length === 0
        ? 'NO PAPER POSITIONS RECORDED. SIMULATED — NOT REAL MONEY.'
        : String(state.rows.length) + ' PERSISTED PAPER POSITIONS · SIMULATED, NOT REAL MONEY.', false);
    }

    for (const positionRow of state.rows) {
      const card = el('article', 'position');
      const top = el('div', 'position-top');
      top.appendChild(el('span', 'position-symbol', positionRow.symbol || shortMint(positionRow.mint) || 'UNKNOWN'));
      top.appendChild(el('span', 'position-network', positionRow.statusLabel + ' · SIMULATED'));
      card.appendChild(top);

      const metrics = el('div', 'position-metrics');
      const metric = (label, value) => {
        const cell = el('div', 'position-metric');
        cell.appendChild(el('p', 'position-metric-label', label));
        cell.appendChild(el('p', 'position-metric-value', value));
        return cell;
      };
      metrics.appendChild(metric('ENTRY PRICE', positionRow.entryPrice === null ? '—' : api.formatPrice(positionRow.entryPrice)));
      metrics.appendChild(metric('SIZE (USD)', money(positionRow.sizeUsd)));
      metrics.appendChild(metric(positionRow.isOpen ? 'MARKED PRICE' : 'EXIT PRICE',
        (positionRow.isOpen ? positionRow.currentPrice : positionRow.exitPrice) === null
          ? '—'
          : api.formatPrice(positionRow.isOpen ? positionRow.currentPrice : positionRow.exitPrice)));
      metrics.appendChild(metric(positionRow.isOpen ? 'UNREALIZED P&L' : 'REALIZED P&L · PAPER',
        money(positionRow.isOpen ? positionRow.unrealizedPnlUsd : positionRow.realizedPnlUsd, ' USD')));
      card.appendChild(metrics);
      card.appendChild(el('p', 'trade-summary', 'OPENED ' + (formatRecordedAt(positionRow.openedAt) || '—')
        + (positionRow.closedAt ? ' · CLOSED ' + formatRecordedAt(positionRow.closedAt) : '')));

      // Recorded outcome checkpoints, straight from the backend's stored values.
      const checkpoints = el('div', 'position-chart-wrap');
      checkpoints.appendChild(el('p', 'view-note', 'RECORDED CHECKPOINTS — LOADING…'));
      card.appendChild(checkpoints);
      container.appendChild(card);
      loadCheckpoints(positionRow, checkpoints);
    }
  }

  /** Renders one position's recorded checkpoint observations, or a truthful empty note. */
  async function loadCheckpoints(positionRow, container) {
    const result = await miniRequest(ENDPOINTS.outcomes.replace('{id}', String(positionRow.positionId)));
    container.replaceChildren();
    if (!result.ok || !result.data || !Array.isArray(result.data.outcomes)) {
      container.appendChild(el('p', 'view-note', 'RECORDED CHECKPOINTS UNAVAILABLE — THE BACKEND COULD NOT BE READ.', true));
      return;
    }
    const points = api.positionPriceSeries(positionRow, result.data.outcomes);
    if (points.length < 2) {
      container.appendChild(el('p', 'view-note', 'NO RECORDED PRICE HISTORY YET FOR THIS POSITION.'));
      return;
    }
    container.appendChild(el('p', 'view-note', 'RECORDED OBSERVATIONS — NOTHING IS INTERPOLATED.'));
    for (const point of points) {
      const line = el('div', 'checkpoint-row');
      line.appendChild(el('span', null, point.label));
      line.appendChild(el('span', null, api.formatPrice(point.priceUsd)));
      container.appendChild(line);
    }
  }

  async function loadPositions() {
    states.positions = api.positionsReducer(states.positions, { type: 'POSITIONS_LOAD_START' });
    setNote('positionsNote', 'LOADING PAPER POSITIONS…', false);
    const result = await miniRequest(ENDPOINTS.positions);
    if (!result.ok) {
      states.positions = api.positionsReducer(states.positions, {
        type: 'POSITIONS_LOAD_FAILED',
        error: result.error ? result.error.code : 'positions_unavailable',
        message: result.error ? result.error.message : null
      });
      renderPositions();
      return;
    }
    const rows = api.positionRowsFrom(result.data);
    if (rows === null) {
      states.positions = api.positionsReducer(states.positions, { type: 'POSITIONS_INVALID_PAYLOAD' });
      renderPositions();
      return;
    }
    states.positions = api.positionsReducer(states.positions, { type: 'POSITIONS_LOAD_OK', rows });
    renderPositions();
  }

  // ------------------------------------------------------------------
  // TRADES — the persisted paper journal (never the /api/trades placeholder)
  // ------------------------------------------------------------------

  function renderTrades() {
    const container = document.getElementById('tradesList');
    const state = states.trades;
    container.replaceChildren();
    setEmpty('tradesEmpty', state.loaded && state.rows.length === 0);
    if (state.phase === 'error') {
      setNote('tradesNote', state.message || 'THE PAPER JOURNAL COULD NOT BE READ — RETRY.', true);
    } else {
      setNote('tradesNote', state.rows.length === 0
        ? 'NO JOURNAL EVENTS YET. SIMULATED — NOT REAL MONEY.'
        : String(state.rows.length) + ' PERSISTED JOURNAL EVENTS · SIMULATED, NOT REAL MONEY. NO AGGREGATE P&L IS COMPUTED.', false);
    }

    for (const tradeRow of state.rows) {
      const card = el('article', 'trade');
      const head = el('div', 'trade-head');
      head.appendChild(el('span', 'trade-token', tradeRow.symbol || shortMint(tradeRow.mint) || 'UNKNOWN TOKEN'));
      head.appendChild(el('span', 'trade-stage', tradeRow.event));
      card.appendChild(head);
      if (tradeRow.summary) card.appendChild(el('p', 'trade-summary', tradeRow.summary));
      if (tradeRow.realizedPnlUsd !== null) {
        card.appendChild(el('p', 'trade-summary', 'REALIZED ' + api.formatUsd(tradeRow.realizedPnlUsd) + ' USD · PAPER (RECORDED)'));
      }
      card.appendChild(el('p', 'trade-mint', (tradeRow.mint || 'UNKNOWN MINT')
        + ' · ' + (formatRecordedAt(tradeRow.recordedAt) || 'TIME UNRECORDED')
        + ' · EVENT #' + tradeRow.eventId));
      container.appendChild(card);
    }
  }

  async function loadTrades() {
    states.trades = api.tradesReducer(states.trades, { type: 'TRADES_LOAD_START' });
    setNote('tradesNote', 'LOADING TRADE JOURNAL…', false);
    const result = await miniRequest(ENDPOINTS.journal);
    if (!result.ok) {
      states.trades = api.tradesReducer(states.trades, {
        type: 'TRADES_LOAD_FAILED',
        error: result.error ? result.error.code : 'trade_records_unavailable',
        message: result.error ? result.error.message : null
      });
      renderTrades();
      return;
    }
    const rows = api.tradeRowsFrom(result.data);
    if (rows === null) {
      states.trades = api.tradesReducer(states.trades, { type: 'TRADES_INVALID_PAYLOAD' });
      renderTrades();
      return;
    }
    states.trades = api.tradesReducer(states.trades, { type: 'TRADES_LOAD_OK', rows });
    renderTrades();
  }

  // ------------------------------------------------------------------
  // WALLET — verified public address and SOL balance, or an explicit reason
  // ------------------------------------------------------------------

  function balanceText(view) {
    if (!view || view.balanceValue === null) return null;
    const text = view.balanceValue.toFixed(9).replace(/0+$/, '').replace(/\.$/, '');
    return (view.balanceValue < 0 ? '-' : '') + text + ' ' + (view.balanceSymbol || 'SOL');
  }

  function renderWallet() {
    const container = document.getElementById('walletRows');
    const state = states.wallet;
    container.replaceChildren();
    const view = state.data;

    if (state.phase === 'error') {
      setNote('walletNote', state.message || 'THE WALLET VIEW COULD NOT BE READ — RETRY.', true);
      return;
    }
    if (!view) {
      setNote('walletNote', 'NO WALLET VIEW HAS BEEN VERIFIED YET.', false);
      return;
    }

    // A verified zero renders as "0 SOL"; anything unverified renders as a dash and says why.
    const balance = view.available ? balanceText(view) : null;
    container.appendChild(row('PUBLIC ADDRESS', view.address || 'NOT CONFIGURED'));
    container.appendChild(row('SOL BALANCE', view.balanceVerified ? orDash(balance) : '—'));
    container.appendChild(row('NETWORK', view.network));
    container.appendChild(row('SOURCE', view.source));
    container.appendChild(row('RETRIEVED', formatRecordedAt(view.retrievedAt)));
    container.appendChild(row('TOKEN HOLDINGS', view.tokens && view.tokens.supported ? 'SUPPORTED' : 'NOT SUPPORTED'));
    container.appendChild(row('TRADING', 'PAPER ONLY · LIVE DISABLED'));

    setNote('walletNote', view.available && view.balanceVerified
      ? 'VERIFIED PUBLIC BALANCE — READ ONLY. NO SECRET, RPC URL OR KEY IS SHOWN OR HELD HERE.'
      : (WALLET_REASONS[view.reason] || 'THE BALANCE CANNOT BE VERIFIED RIGHT NOW. THIS IS NOT A ZERO.'),
      !(view.available && view.balanceVerified));
  }

  async function loadWallet() {
    states.wallet = api.walletReducer(states.wallet, { type: 'WALLET_LOAD_START' });
    setNote('walletNote', 'LOADING WALLET INFORMATION…', false);
    const result = await miniRequest(ENDPOINTS.wallet);
    if (!result.ok) {
      states.wallet = api.walletReducer(states.wallet, {
        type: 'WALLET_LOAD_FAILED',
        error: result.error ? result.error.code : 'wallet_unavailable',
        message: result.error ? result.error.message : null
      });
      renderWallet();
      return;
    }
    const view = api.walletViewFrom(result.data);
    if (view === null) {
      states.wallet = api.walletReducer(states.wallet, { type: 'WALLET_INVALID_PAYLOAD' });
      renderWallet();
      return;
    }
    states.wallet = api.walletReducer(states.wallet, { type: 'WALLET_LOAD_OK', data: view });
    renderWallet();
  }

  // ------------------------------------------------------------------
  // SETTINGS — verified read-only configuration. No writes, no toggles.
  // ------------------------------------------------------------------

  function settingsGroup(container, label, entries) {
    container.appendChild(el('p', 'settings-group-label', label));
    const panel = el('div', 'panel');
    for (const [key, value] of entries) panel.appendChild(row(key, value));
    container.appendChild(panel);
  }

  function renderSettings() {
    const container = document.getElementById('settingsList');
    const state = states.settings;
    container.replaceChildren();
    setEmpty('settingsEmpty', false);

    if (state.phase === 'error') {
      setNote('settingsNote', state.message || 'THE CONFIGURATION COULD NOT BE READ — RETRY.', true);
      setEmpty('settingsEmpty', !state.data);
      return;
    }
    const view = state.data;
    if (!view) {
      setNote('settingsNote', 'NO VERIFIED CONFIGURATION HAS BEEN READ YET.', false);
      setEmpty('settingsEmpty', true);
      return;
    }
    setNote('settingsNote', 'EVERY VALUE IS READ FROM THE BACKEND AND DISPLAYED READ ONLY. SECRETS APPEAR AS CONFIGURED / MISSING ONLY.', false);

    settingsGroup(container, 'OPERATIONAL STATE (READ ONLY — NO TOGGLE HERE)', [
      ['OPERATIONAL STATE', view.operationalMode],
      ['STATE VERIFIED', view.modeVerified ? 'YES' : 'NO'],
      ['STATE PERSISTED', view.modePersisted ? 'YES' : 'NO'],
      ['UPDATED', formatRecordedAt(view.modeUpdatedAt)]
    ]);
    settingsGroup(container, 'SYSTEM', [
      ['SYSTEM MODE', view.systemMode],
      ['KILL SWITCH', view.killSwitch ? 'ENGAGED' : 'RELEASED'],
      ['KILL SWITCH REASON', view.killSwitchReason],
      ['PAPER TRADING ONLY', 'TRUE'],
      ['LIVE TRADING', 'DISABLED']
    ]);
    if (view.limits) {
      settingsGroup(container, 'RISK LIMITS (READ ONLY)', [
        ['MAX POSITION (USD)', view.limits.maxPositionSizeUsd],
        ['MAX EXPOSURE (USD)', view.limits.maxPortfolioExposureUsd],
        ['MAX OPEN POSITIONS', view.limits.maxOpenPositions],
        ['MAX DAILY LOSS (USD)', view.limits.maxDailyLossUsd],
        ['MAX TRADE LOSS (USD)', view.limits.maxTradeLossUsd],
        ['MAX SLIPPAGE (BPS)', view.limits.maxSlippageBps],
        ['MIN CONFIDENCE', view.limits.minConfidence]
      ]);
    }
    if (view.provider) {
      settingsGroup(container, 'DECISION PROVIDER', [
        ['PROVIDER', view.provider.name],
        ['MODEL', view.provider.model]
      ]);
    }
    if (view.monitoring) {
      settingsGroup(container, 'MONITORING (READ ONLY)', [
        ['MONITORING', view.monitoring.enabled ? 'ENABLED' : 'DISABLED'],
        ['MAX POSITIONS PER CYCLE', view.monitoring.maxPositionsPerCycle],
        ['TAKE-PROFIT TARGET INDEX', view.monitoring.takeProfitTargetIndex]
      ]);
    }
    settingsGroup(container, 'PROVIDERS (SECRETS SHOWN AS CONFIGURED / MISSING ONLY)', [
      ['DEXSCREENER', view.marketProviders ? (view.marketProviders.dexscreener ? 'CONFIGURED' : 'MISSING') : '—'],
      ['HELIUS / SOLANA RPC', view.marketProviders ? (view.marketProviders.helius ? 'CONFIGURED' : 'MISSING') : '—'],
      ['OPERATOR CONTROL', view.operatorControlEnabled === null ? '—' : (view.operatorControlEnabled ? 'CONFIGURED' : 'MISSING')],
      ['OUTCOME CHECKPOINTS (MIN)', view.outcomeCheckpointsMinutes.length ? view.outcomeCheckpointsMinutes.join(', ') : '—']
    ]);
    settingsGroup(container, 'VERSION', [
      ['VERSION', view.versionValue],
      ['PHASE', view.versionPhase === null ? '—' : String(view.versionPhase)]
    ]);
  }

  async function loadSettings() {
    states.settings = api.settingsReducer(states.settings, { type: 'SETTINGS_LOAD_START' });
    setNote('settingsNote', 'LOADING VERIFIED CONFIGURATION…', false);
    const [mode, intelligence, version, market] = await Promise.all([
      miniRequest(ENDPOINTS.mode),
      miniRequest(ENDPOINTS.intelligenceStatus),
      miniRequest(ENDPOINTS.version),
      miniRequest(ENDPOINTS.marketStatus)
    ]);
    const failures = [mode, intelligence, version, market].filter((result) => !result.ok);
    if (failures.length) {
      states.settings = api.settingsReducer(states.settings, {
        type: 'SETTINGS_LOAD_FAILED',
        error: failures[0].error ? failures[0].error.code : 'settings_unavailable',
        message: failures[0].error ? failures[0].error.message : null
      });
      renderSettings();
      return;
    }
    const view = api.settingsViewFrom({
      mode: mode.data,
      intelligence: intelligence.data,
      version: version.data,
      market: market.data
    });
    if (view === null) {
      states.settings = api.settingsReducer(states.settings, { type: 'SETTINGS_INVALID_PAYLOAD' });
      renderSettings();
      return;
    }
    states.settings = api.settingsReducer(states.settings, { type: 'SETTINGS_LOAD_OK', data: view });
    renderSettings();
  }

  // ------------------------------------------------------------------
  // Navigation and boot
  // ------------------------------------------------------------------

  const LOADERS = {
    home: loadHome,
    signals: loadSignals,
    positions: loadPositions,
    trades: loadTrades,
    wallet: loadWallet,
    settings: loadSettings
  };

  function loadSurface(name) {
    const loader = LOADERS[name];
    if (loader) loader();
  }

  function showView(name) {
    for (const surface of SURFACES) {
      const view = document.getElementById('view-' + surface);
      if (view) view.hidden = surface !== name;
      const nav = document.getElementById('nav-' + surface);
      if (nav) nav.classList.toggle('is-active', surface === name);
    }
  }

  function selectView(name) {
    if (!SURFACES.includes(name)) return;
    showView(name);
    // Lazy load on first visit only; a refresh button re-reads on demand.
    if (!loaded[name]) {
      loaded[name] = true;
      loadSurface(name);
    }
  }

  // Wiring: navigation, per-surface refresh, and the gate's retry action.
  for (const surface of SURFACES) {
    const nav = document.getElementById('nav-' + surface);
    if (nav) nav.addEventListener('click', () => { selectView(surface); });
    const refresh = document.getElementById(surface + 'Refresh');
    if (refresh) refresh.addEventListener('click', () => { loadSurface(surface); });
  }
  const retry = document.getElementById('gateRetry');
  if (retry) retry.addEventListener('click', () => { startSession(); });

  // The entry state first (no request yet); the session exchange starts immediately after.
  gate('TRYN MINI APP', 'CHECKING TELEGRAM…', false);
  startSession();
})(typeof window !== 'undefined' ? window : globalThis);
