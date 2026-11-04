/* ============================================================
   TRAVIS SCOTT — TRYN API client (api-client.js)

   The home page's ON/OFF control talks to the TRYN backend through
   this module. Everything here is same-origin and additive: the page
   keeps working with mock data when the backend is unreachable.

   SECURITY
   - The operator credential is NEVER stored in this file, in a global,
     in localStorage/sessionStorage or in a cookie we write. The
     operator types it into the form; it is sent once in a request body
     and discarded.
   - The browser only ever holds the server's opaque, HttpOnly session
     cookie plus the CSRF value the server hands back, which lives in a
     module-private variable and is never persisted.
   - The server is the only authority: this client cannot change the
     system state by itself, and hiding or showing a control is never
     authorization.

   The module loads in a browser (window.TS_API) and in Node
   (module.exports), so its pure state machine is unit-testable.
============================================================ */
(function (global) {
  'use strict';

  const CSRF_HEADER = 'x-tryn-csrf';
  const MODES = ['ON', 'OFF'];
  // How many persisted records the home page asks for, and how many it renders. The endpoint
  // bounds the request further; the render bound keeps a refresh from growing the list forever.
  const SIGNAL_LIMIT = 10;
  const MAX_SIGNAL_ROWS = 10;
  // How many persisted paper positions the page asks for and renders. The endpoint bounds it
  // further; the render bound keeps a refresh from growing the list forever.
  const POSITION_LIMIT = 10;
  const MAX_POSITION_ROWS = 10;
  // The paper-trading journal is an append-only history. The page asks for the newest entries and
  // renders a bounded slice of them; the endpoint clamps the request again server-side.
  const JOURNAL_LIMIT = 50;
  const MAX_TRADE_ROWS = 30;

  // Same origin by default; a host page may override before this script loads.
  const API_BASE = '';

  let csrfToken = null; // memory only, cleared on sign-out or an expiry signal
  let fetchImpl = typeof fetch === 'function' ? fetch : null;

  function baseUrl() {
    const configured = global && typeof global.TS_API_BASE === 'string' ? global.TS_API_BASE.trim() : '';
    return (configured || API_BASE).replace(/\/+$/, '');
  }

  function resolveFetch() {
    if (fetchImpl) return fetchImpl;
    return typeof fetch === 'function' ? fetch : null;
  }

  /** Test seam: lets a caller supply an alternative fetch implementation. */
  function setFetchImpl(implementation) {
    fetchImpl = typeof implementation === 'function' ? implementation : null;
  }

  function getCsrfToken() {
    return csrfToken;
  }

  function clearAuth() {
    csrfToken = null;
  }

  function errorCodeFor(status, data) {
    if (data && typeof data.error === 'string' && data.error) return data.error;
    if (status === 401) return 'unauthorized';
    if (status === 403) return 'invalid_csrf';
    if (status === 404) return 'not_found';
    if (status === 429) return 'too_many_attempts';
    if (status === 503) return 'control_disabled';
    return 'http_' + status;
  }

  function errorMessageFor(code, data) {
    if (data && typeof data.message === 'string' && data.message) return data.message;
    switch (code) {
      case 'network_error': return 'The TRYN backend is unreachable. Check the connection and retry.';
      case 'fetch_unavailable': return 'This environment cannot make HTTP requests.';
      case 'unauthorized': return 'The operator session is missing or expired. Sign in again.';
      case 'invalid_csrf': return 'The operator session needs to be refreshed. Sign in again.';
      case 'control_disabled': return 'Operator control is disabled on the server.';
      case 'too_many_attempts': return 'Too many failed attempts. Try again later.';
      case 'invalid_mode': return 'The requested state is not valid.';
      case 'system_off': return 'TRYN is not operational.';
      default: return 'The request could not be completed.';
    }
  }

  /**
   * Performs one request and always resolves.
   *
   * Resolves with `{ ok, status, data, error }`: `error` is `{ code, message }` or null, and an
   * HTTP or network failure never rejects, so a caller cannot mistake it for a success.
   */
  async function request(path, options) {
    const opts = options || {};
    const fetchFn = resolveFetch();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(1, opts.timeoutMs) : 8_000;
    let timeout = null;
    if (!fetchFn) {
      return { ok: false, status: 0, data: null, error: { code: 'fetch_unavailable', message: errorMessageFor('fetch_unavailable') } };
    }

    const headers = {};
    const init = { method: opts.method || 'GET', credentials: 'same-origin', headers };
    if (controller) init.signal = controller.signal;
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    // A cookie-authenticated state-changing request echoes the CSRF value. When it is absent the
    // request is still sent: the server answers 403 and the UI asks the operator to sign in again.
    if (opts.csrf && csrfToken) headers[CSRF_HEADER] = csrfToken;

    let response;
    let data = null;
    try {
      const fetchAndRead = (async () => {
        const received = await fetchFn(baseUrl() + path, init);
        let payload = null;
        try {
          const text = typeof received.text === 'function' ? await received.text() : '';
          payload = text ? JSON.parse(text) : null;
        } catch {
          payload = null;
        }
        return { response: received, data: payload };
      })();
      const timedOut = new Promise((resolve, reject) => {
        timeout = setTimeout(() => {
          if (controller) controller.abort();
          const error = new Error('Request timed out.');
          error.name = 'TimeoutError';
          reject(error);
        }, timeoutMs);
      });
      const result = await Promise.race([fetchAndRead, timedOut]);
      response = result.response;
      data = result.data;
    } catch (error) {
      const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      return {
        ok: false,
        status: 0,
        data: null,
        error: {
          code: timedOut ? 'timeout' : 'network_error',
          message: timedOut ? 'The request timed out. Retry when the backend is available.' : errorMessageFor('network_error'),
          detail: (error && error.message) || null
        }
      };
    } finally {
      if (timeout) clearTimeout(timeout);
    }

    const ok = response.status >= 200 && response.status < 300;
    if (ok) return { ok: true, status: response.status, data, error: null };

    const code = errorCodeFor(response.status, data);
    return { ok: false, status: response.status, data, error: { code, message: errorMessageFor(code, data) } };
  }

  /** True when the failure means "the caller is not (or no longer) authorized". */
  function isAuthError(result) {
    return Boolean(result && (result.status === 401 || result.status === 403
      || (result.error && (result.error.code === 'unauthorized' || result.error.code === 'invalid_csrf'))));
  }

  /** Read-only system state. Public endpoint; no credentials are involved. */
  function getSystemMode() {
    return request('/api/system/mode');
  }

  /** Requests the persisted state change. Requires a live session and its CSRF value. */
  function setSystemMode(mode, reason) {
    const body = { mode };
    if (typeof reason === 'string' && reason.trim()) body.reason = reason.trim();
    return request('/api/system/mode', { method: 'POST', body, csrf: true });
  }

  /**
   * Read-only persisted intelligence records. Public endpoint; no credentials are involved.
   *
   * `GET /api/intelligence/decisions` returns rows the pipeline has already written to
   * `decision_records` and `risk_decisions`. Reading it is side-effect free: it starts no scan,
   * contacts no decision provider and opens no paper position. The page never calls the routes
   * that do (`POST /api/scan`, `POST /api/intelligence/evaluate`).
   */
  function getIntelligenceRecords(limit) {
    const requested = Number(limit);
    const safe = Number.isFinite(requested)
      ? Math.max(1, Math.min(50, Math.floor(requested)))
      : SIGNAL_LIMIT;
    return request('/api/intelligence/decisions?limit=' + safe);
  }

  /**
   * Read-only persisted paper positions. Public endpoint; no credentials are involved.
   *
   * `GET /api/paper/positions` returns the persisted `paper_positions` rows the backend already
   * owns: `{ simulated, liveTradingEnabled, openPositions, recentPositions }`. Reading it is
   * side-effect free: it starts no scan, evaluates nothing, opens no position, closes no position
   * and contacts no decision provider. The page never calls the routes that do.
   */
  function getPaperPositions(limit) {
    const requested = Number(limit);
    const safe = Number.isFinite(requested)
      ? Math.max(1, Math.min(50, Math.floor(requested)))
      : POSITION_LIMIT;
    return request('/api/paper/positions?limit=' + safe);
  }

  /**
   * Read-only recorded outcome checkpoints of one paper position (an existing endpoint).
   * A read cannot create, change or close an outcome checkpoint.
   */
  function getPositionOutcomes(positionId) {
    const id = Number(positionId);
    if (!Number.isInteger(id) || id <= 0) {
      return Promise.resolve({
        ok: false,
        status: 0,
        data: null,
        error: { code: 'invalid_position_id', message: 'A numeric paper position id is required.' }
      });
    }
    return request('/api/paper/positions/' + id + '/outcomes');
  }

  /**
   * Read-only persisted paper-trading journal. Public endpoint; no credentials are involved.
   *
   * `GET /api/paper/journal` returns the entries the pipeline already appended to the append-only
   * `trade_journal` table: `{ simulated, liveTradingEnabled, entries }`, newest first. This is the
   * actual persisted trade-event history (`/api/trades` exists in the backend only as a documented
   * placeholder and must never be treated as real history). Reading the journal is side-effect
   * free: it writes nothing, opens or closes nothing, starts no scan and contacts no provider.
   */
  function getPaperJournal(limit) {
    const requested = Number(limit);
    const safe = Number.isFinite(requested)
      ? Math.max(1, Math.min(500, Math.floor(requested)))
      : JOURNAL_LIMIT;
    return request('/api/paper/journal?limit=' + safe);
  }

  /**
   * Read-only wallet view. Public endpoint; no credentials are involved.
   *
   * `GET /api/wallet` returns `{ simulated, liveTradingEnabled, wallet }` where `wallet` carries
   * the configured public address and either a verified SOL balance or an explicit reason (no
   * configured address, no configured RPC, or a failed RPC read). Reading it performs one
   * `getBalance` round trip and writes nothing. The page never calls any write-capable route.
   */
  function getWallet() {
    return request('/api/wallet');
  }

  /** Read-only pipeline status. Public endpoint; no provider work is started by reading it. */
  function getIntelligenceStatus() {
    return request('/api/intelligence/status');
  }

  /** Read-only version and phase information. */
  function getVersion() {
    return request('/api/version');
  }

  /** Read-only backend liveness and readiness reports. */
  function getHealth() {
    return request('/api/health');
  }

  function getReadiness() {
    return request('/api/ready');
  }

  function getSystemStatus() {
    return request('/api/status');
  }

  /** Latest completed scan, if one exists; this route never starts a scan. */
  function getLatestScan() {
    return request('/api/market/candidates');
  }

  /** Read-only market provider configuration and verification state. */
  function getMarketStatus() {
    return request('/api/market/status');
  }

  function getSession() {
    return request('/api/auth/session');
  }

  /**
   * Exchanges the typed operator credential for a session.
   * The credential is passed straight through and is never retained here.
   */
  async function login(token) {
    const result = await request('/api/auth/session', { method: 'POST', body: { token } });
    if (result.ok && result.data && typeof result.data.csrfToken === 'string') {
      csrfToken = result.data.csrfToken;
    } else if (result.status === 401) {
      // The credential was rejected: drop any stale value rather than keeping a dead session.
      clearAuth();
    }
    return result;
  }

  function logout() {
    return request('/api/auth/session', { method: 'DELETE', csrf: true }).then((result) => {
      clearAuth();
      return result;
    });
  }

  // ------------------------------------------------------------------
  // Persisted intelligence records -> signal rows (pure, DOM-free, unit-testable)
  //
  // SOURCE OF TRUTH: the rows returned by `GET /api/intelligence/decisions`, which are the
  // persisted `decision_records` and `risk_decisions` rows and nothing else. Every field below
  // is copied from a record the backend returned, or is null; nothing is defaulted, guessed or
  // taken from `mock-data.js`. A record the backend did not send is never invented.
  // ------------------------------------------------------------------

  /** A base58 Solana address. Anything else is display text and is never used as a link target. */
  function isSolanaAddress(value) {
    return typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value.trim());
  }

  /** Shortened mint for the row headline; the full value is always rendered underneath it. */
  function shortMint(mint) {
    if (typeof mint !== 'string') return null;
    const value = mint.trim();
    if (!value) return null;
    return isSolanaAddress(value) ? value.slice(0, 4) + '\u2026' + value.slice(-4) : value;
  }

  /** `created_at` as a compact UTC stamp, or null when the value is not a usable timestamp. */
  function formatRecordedAt(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) return null;
    const iso = new Date(parsed).toISOString();
    return iso.slice(0, 10) + ' ' + iso.slice(11, 16) + 'Z';
  }

  function textOrNull(value, maxLength) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    return maxLength ? trimmed.slice(0, maxLength) : trimmed;
  }

  /** A stored number, or null. A stored zero stays zero: it is never shown as "missing". */
  function finiteOrNull(value) {
    return Number.isFinite(value) ? Number(value) : null;
  }

  /** A stored timestamp, or null when it is not a usable date. */
  function timestampOrNull(value) {
    return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
  }

  /** The first usable timestamp of the candidates, as milliseconds, or NaN. */
  function firstTimestampMs(values) {
    for (const value of values) {
      const parsed = Date.parse(typeof value === 'string' ? value : '');
      if (Number.isFinite(parsed)) return parsed;
    }
    return NaN;
  }

  /** Fixed-precision decimal with trailing zeros trimmed, and at least `min` decimals. */
  function decimal(value, { min = 0, max = 6 } = {}) {
    if (!Number.isFinite(value)) return null;
    const fixed = value.toFixed(max);
    const trimmed = fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
    if (min === 0) return trimmed;
    const [whole, fraction = ''] = trimmed.split('.');
    return whole + '.' + (fraction + '0'.repeat(min)).slice(0, Math.max(min, fraction.length));
  }

  /** A price as `$` plus up to 8 decimals. `null` stays `null` and is never rendered as zero. */
  function formatPrice(value) {
    if (!Number.isFinite(value)) return null;
    return (value < 0 ? '-' : '') + '$' + decimal(Math.abs(value), { min: 2, max: 8 });
  }

  /** A USD amount with 2 to 4 decimals, so a small non-zero figure never reads as `$0.00`. */
  function formatUsd(value) {
    if (!Number.isFinite(value)) return null;
    return (value < 0 ? '-' : '') + '$' + decimal(Math.abs(value), { min: 2, max: 4 });
  }

  /** A token quantity with the 6-decimal precision the backend records. */
  function formatQuantity(value) {
    return Number.isFinite(value) ? decimal(value, { min: 0, max: 6 }) : null;
  }

  /**
   * The risk verdict exactly as the backend recorded it: `risk_decisions.allowed` and
   * `.executable`. It is never inferred from the decision, and nothing is called "approved":
   * the words shown are the recorded flags themselves.
   */
  function riskVerdict(allowed, executable) {
    if (!allowed) return 'REJECTED';
    return executable ? 'EXECUTABLE' : 'NOT EXECUTABLE';
  }

  /** Maps one persisted `risk_decisions` row, or null when there is none for the mint. */
  function riskSummary(row) {
    if (!row || typeof row !== 'object') return null;
    const allowed = row.allowed === true;
    const executable = row.executable === true;
    return {
      allowed,
      executable,
      failClosed: row.failClosed === true,
      verdict: riskVerdict(allowed, executable),
      intent: textOrNull(row.intent, 16),
      reasons: (Array.isArray(row.reasons) ? row.reasons : [])
        .map((reason) => (reason && typeof reason === 'object' ? textOrNull(reason.code, 60) : textOrNull(reason, 60)))
        .filter(Boolean)
        .slice(0, 6),
      recordedAt: typeof row.createdAt === 'string' && Number.isFinite(Date.parse(row.createdAt)) ? row.createdAt : null
    };
  }

  function newestRiskByMint(riskDecisions) {
    const byMint = new Map();
    for (const row of Array.isArray(riskDecisions) ? riskDecisions : []) {
      const mint = textOrNull(row && row.tokenAddress, 64);
      if (!mint) continue;
      const previous = byMint.get(mint);
      if (!previous || Number(row.id) > Number(previous.id)) byMint.set(mint, row);
    }
    return byMint;
  }

  /**
   * One row per persisted `decision_records` row, newest first.
   *
   * `evaluated` distinguishes a validated decision from a record whose model output failed schema
   * validation (`payload.ok === false`): both are real persisted records, but only the first was
   * ever an evaluated intelligence signal. `risk` is the newest recorded risk verdict for the same
   * mint, or null; a mint with no recorded verdict shows no verdict rather than a favourable one.
   *
   * Returns null when the payload is not the documented response shape, so a caller can tell an
   * unusable response apart from an empty result.
   */
  function signalRowsFrom(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    if (!Array.isArray(payload.decisions)) return null;

    const riskByMint = newestRiskByMint(payload.riskDecisions);
    const rows = [];

    for (const record of payload.decisions) {
      if (!record || typeof record !== 'object') continue;
      const recordId = Number(record.id);
      if (!Number.isInteger(recordId)) continue;

      const body = record.payload && typeof record.payload === 'object' ? record.payload : null;
      const evaluated = Boolean(body && body.ok === true);
      const decision = body && body.decision && typeof body.decision === 'object' ? body.decision : null;
      const mint = textOrNull(record.tokenAddress, 64);

      rows.push({
        recordId,
        mint,
        classification: textOrNull(record.decision, 16),
        confidence: Number.isFinite(record.confidence) ? Number(record.confidence) : null,
        rationale: textOrNull(record.rationale, 400),
        provider: textOrNull(record.provider, 64),
        model: textOrNull(record.model, 128),
        timeframeMinutes: decision && Number.isInteger(decision.timeframeMinutes) ? decision.timeframeMinutes : null,
        evaluated,
        fallback: Boolean(body && body.fallback === true),
        recordedAt: typeof record.createdAt === 'string' && Number.isFinite(Date.parse(record.createdAt))
          ? record.createdAt
          : null,
        risk: mint ? riskSummary(riskByMint.get(mint)) : null
      });
    }

    return rows.sort(compareSignalRows).slice(0, MAX_SIGNAL_ROWS);
  }

  /** Newest record first, by the record's own timestamp and then by its id. */
  function compareSignalRows(left, right) {
    const leftAt = left && left.recordedAt ? Date.parse(left.recordedAt) : 0;
    const rightAt = right && right.recordedAt ? Date.parse(right.recordedAt) : 0;
    if (leftAt !== rightAt) return rightAt - leftAt;
    return Number(right.recordId) - Number(left.recordId);
  }

  /**
   * Merges a refresh into the rows already shown, keyed by the persisted record's own id, so
   * refreshing can never display the same record twice.
   */
  function mergeSignalRows(existing, incoming) {
    const byId = new Map();
    for (const row of [].concat(existing || [], incoming || [])) {
      if (row && Number.isInteger(row.recordId)) byId.set(row.recordId, row);
    }
    return Array.from(byId.values()).sort(compareSignalRows).slice(0, MAX_SIGNAL_ROWS);
  }

  function initialSignalsState() {
    return { phase: 'idle', rows: [], loaded: false, error: null, message: null };
  }

  /**
   * Pure reducer for the signals section.
   *
   * Invariant: `rows` only ever holds rows mapped from a real backend response, so a failure can
   * never turn into fabricated signals. `phase: 'error'` with no rows (a failed read) and
   * `phase: 'idle'` with no rows (a successful read that found none) are distinct states, and the
   * page renders them differently. Rows already loaded are real persisted records, so a failed
   * refresh keeps them and reports the failure instead of blanking the section.
   */
  function signalsReducer(state, event) {
    const current = state || initialSignalsState();
    const type = event && event.type;

    switch (type) {
      case 'SIGNALS_LOAD_START':
        return { ...current, phase: 'loading', message: null };

      case 'SIGNALS_LOAD_OK':
        return {
          ...current,
          phase: 'idle',
          rows: mergeSignalRows(current.rows, event.rows),
          loaded: true,
          error: null,
          message: null
        };

      case 'SIGNALS_LOAD_FAILED':
        return {
          ...current,
          phase: 'error',
          error: event.error || 'signals_unavailable',
          message: event.message || 'The intelligence records could not be read.'
        };

      case 'SIGNALS_INVALID_PAYLOAD':
        return {
          ...current,
          phase: 'error',
          error: 'invalid_payload',
          message: 'The backend returned an intelligence response this page does not understand.'
        };

      default:
        return current;
    }
  }

  // ------------------------------------------------------------------
  // Persisted paper positions -> position rows (pure, DOM-free, unit-testable)
  //
  // SOURCE OF TRUTH: the rows returned by `GET /api/paper/positions`, which are the persisted
  // `paper_positions` rows and nothing else. Every figure is a stored backend value: entry price,
  // quantity, size, the marked price, the entry fee and the backend's own realized/unrealized P&L.
  // Nothing is recomputed, defaulted or substituted here, a null price is never turned into zero,
  // and no value comes from `mock-data.js`.
  // ------------------------------------------------------------------

  /** Maps one persisted `paper_positions` row, or null when it has no usable id. */
  function positionRowFrom(record) {
    if (!record || typeof record !== 'object') return null;
    const positionId = Number(record.id);
    if (!Number.isInteger(positionId)) return null;

    const status = textOrNull(record.status, 24);
    return {
      positionId,
      mint: textOrNull(record.tokenAddress, 64),
      // Only a symbol the record actually stores is used; a mint-only row never gets one invented.
      symbol: textOrNull(record.symbol, 32),
      pairAddress: textOrNull(record.pairAddress, 64),
      status,
      statusLabel: status ? status.toUpperCase() : 'UNKNOWN',
      // The backend's own open status; anything else is not treated as open.
      isOpen: status === 'open',
      entryPrice: finiteOrNull(record.entryPrice),
      currentPrice: finiteOrNull(record.currentPrice),
      exitPrice: finiteOrNull(record.exitPrice),
      quantity: finiteOrNull(record.quantity),
      sizeUsd: finiteOrNull(record.sizeUsd),
      entryFeeUsd: finiteOrNull(record.entryFeeUsd),
      stopPrice: finiteOrNull(record.stopPrice),
      targets: (Array.isArray(record.targetPrices) ? record.targetPrices : []).filter((target) => Number.isFinite(target)),
      unrealizedPnlUsd: finiteOrNull(record.unrealizedPnlUsd),
      realizedPnlUsd: finiteOrNull(record.realizedPnlUsd),
      exitReason: textOrNull(record.exitReason, 64),
      openedAt: timestampOrNull(record.openedAt),
      closedAt: timestampOrNull(record.closedAt),
      updatedAt: timestampOrNull(record.updatedAt),
      simulated: record.simulated === true
    };
  }

  /** Open positions first, each group newest first, then by the position's own id. */
  function comparePositionRows(left, right) {
    if (Boolean(left && left.isOpen) !== Boolean(right && right.isOpen)) return left.isOpen ? -1 : 1;
    const leftAt = left && left.openedAt ? Date.parse(left.openedAt) : 0;
    const rightAt = right && right.openedAt ? Date.parse(right.openedAt) : 0;
    if (leftAt !== rightAt) return rightAt - leftAt;
    return Number(right && right.positionId) - Number(left && left.positionId);
  }

  /**
   * Merges reads keyed by the position's own id, so refreshing can never show one position twice
   * and a position that has since been closed updates its row instead of adding a second one.
   */
  function mergePositionRows(existing, incoming) {
    const byId = new Map();
    for (const row of [].concat(existing || [], incoming || [])) {
      if (row && Number.isInteger(row.positionId)) byId.set(row.positionId, row);
    }
    return Array.from(byId.values()).sort(comparePositionRows).slice(0, MAX_POSITION_ROWS);
  }

  /**
   * One row per persisted paper position, newest first and open before closed.
   *
   * `openPositions` and `recentPositions` overlap by design (an open position is also recent), so
   * the two lists are merged by id rather than concatenated. Returns null when the payload is not
   * the documented response shape, so a caller can tell an unusable response from an empty one.
   */
  function positionRowsFrom(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    if (!Array.isArray(payload.openPositions) || !Array.isArray(payload.recentPositions)) return null;

    const byId = new Map();
    for (const record of payload.openPositions) {
      const row = positionRowFrom(record);
      if (row) byId.set(row.positionId, row);
    }
    for (const record of payload.recentPositions) {
      const row = positionRowFrom(record);
      // The open list wins for a position that appears in both: it is the same stored row.
      if (row && !byId.has(row.positionId)) byId.set(row.positionId, row);
    }
    return mergePositionRows([], Array.from(byId.values()));
  }

  /**
   * The recorded price series of one position: its stored entry fill price plus every checkpoint
   * whose observation was actually recorded.
   *
   * Nothing is interpolated or carried forward. A checkpoint without an observation
   * (`not_due`, `data_unavailable`, `expired`) carries no price and is skipped, a checkpoint
   * without a usable time cannot be placed on an axis and is skipped, and fewer than two points
   * means there is no series to draw.
   */
  function positionPriceSeries(position, outcomes) {
    const points = [];
    const entryPrice = finiteOrNull(position && position.entryPrice);
    const openedAtMs = firstTimestampMs([position && position.openedAt]);
    if (entryPrice !== null && Number.isFinite(openedAtMs)) {
      points.push({ atMs: openedAtMs, label: 'ENTRY', priceUsd: entryPrice });
    }

    for (const outcome of Array.isArray(outcomes) ? outcomes : []) {
      if (!outcome || outcome.status !== 'recorded') continue;
      const priceUsd = finiteOrNull(outcome.priceUsd);
      if (priceUsd === null) continue;
      const checkpoint = Number(outcome.checkpointMinutes);
      const atMs = firstTimestampMs([outcome.observationAt, outcome.dueAt, outcome.recordedAt]);
      if (!Number.isFinite(atMs)) continue;
      points.push({
        atMs,
        label: Number.isFinite(checkpoint) ? '+' + checkpoint + 'M' : 'CHECKPOINT',
        priceUsd
      });
    }

    return points.sort((left, right) => left.atMs - right.atMs);
  }

  /** Attaches the recorded price series (and whether it could be read) to each row. */
  function withOutcomeSeries(rows, seriesById) {
    const byId = seriesById instanceof Map ? seriesById : new Map();
    return (Array.isArray(rows) ? rows : []).map((row) => {
      const entry = byId.get(row.positionId);
      return {
        ...row,
        series: {
          ok: Boolean(entry && entry.ok),
          points: entry && Array.isArray(entry.points) ? entry.points : []
        }
      };
    });
  }

  function initialPositionsState() {
    return { phase: 'idle', rows: [], loaded: false, error: null, message: null };
  }

  /**
   * Pure reducer for the positions page.
   *
   * Invariant: `rows` only ever holds rows mapped from a real backend response, so a failure can
   * never turn into a mock position. `phase: 'error'` with no rows (a failed read) and
   * `phase: 'idle'` with no rows (a successful read that found none) are distinct, and the page
   * renders them differently. Rows already loaded are real persisted positions, so a failed
   * refresh keeps them and reports the failure instead of blanking the page.
   */
  function positionsReducer(state, event) {
    const current = state || initialPositionsState();
    const type = event && event.type;

    switch (type) {
      case 'POSITIONS_LOAD_START':
        return { ...current, phase: 'loading', message: null };

      case 'POSITIONS_LOAD_OK':
        return {
          ...current,
          phase: 'idle',
          rows: mergePositionRows(current.rows, event.rows),
          loaded: true,
          error: null,
          message: null
        };

      case 'POSITIONS_LOAD_FAILED':
        return {
          ...current,
          phase: 'error',
          error: event.error || 'positions_unavailable',
          message: event.message || 'The paper positions could not be read.'
        };

      case 'POSITIONS_INVALID_PAYLOAD':
        return {
          ...current,
          phase: 'error',
          error: 'invalid_payload',
          message: 'The backend returned a positions response this page does not understand.'
        };

      default:
        return current;
    }
  }

  // ------------------------------------------------------------------
  // Persisted paper journal -> trade-event rows (pure, DOM-free, unit-testable)
  //
  // SOURCE OF TRUTH: the entries returned by `GET /api/paper/journal`, which are the persisted
  // `trade_journal` rows and nothing else. Every displayed field is copied from a stored row (or
  // from the payload the stage stored inside that row): the event id, the verbatim stage, the
  // mint, the position id, the recorded timestamp, a stored summary, and — only where the stage
  // actually carries them — the fill's side, price, quantity, notional, fee and slippage and a
  // closure's realized P&L. Nothing is recomputed, aggregated or defaulted, and a value the row
  // does not store stays absent; the page never counts a win rate from any of this.
  // ------------------------------------------------------------------

  /** Maps one persisted `trade_journal` row, or null when it has no usable id. */
  function tradeEventRowFrom(record) {
    if (!record || typeof record !== 'object') return null;
    const eventId = Number(record.id);
    if (!Number.isInteger(eventId)) return null;

    const stage = textOrNull(record.stage, 24);
    const payload = record.payload && typeof record.payload === 'object' ? record.payload : null;
    const positionIdRaw = Number(record.positionId);
    const positionId = Number.isInteger(positionIdRaw) && positionIdRaw > 0 ? positionIdRaw : null;

    // A symbol is shown only when the stored payload actually carries one (the position payload
    // of an open/close event does); journal rows themselves store no symbol.
    const recordedPosition = payload && payload.position && typeof payload.position === 'object' ? payload.position : null;
    const symbol = textOrNull(recordedPosition ? recordedPosition.symbol : null, 32);

    // Fill figures exist only where the stage stored a fill object; nothing is read from stages
    // that do not carry one.
    const isFill = Boolean(stage === 'paper_fill' && payload);
    // Realized P&L exists only where the stage stored a closure figure.
    const isClosure = Boolean(stage === 'position_closed' && payload);

    return {
      eventId,
      mint: textOrNull(record.tokenAddress, 64),
      stage,
      event: stage ? stage.toUpperCase() : 'UNKNOWN',
      positionId,
      symbol,
      side: isFill ? textOrNull(payload.side, 8) : null,
      priceUsd: isFill ? finiteOrNull(payload.priceUsd) : null,
      quantity: isFill ? finiteOrNull(payload.quantity) : null,
      notionalUsd: isFill ? finiteOrNull(payload.notionalUsd) : null,
      entryFeeUsd: isFill ? finiteOrNull(payload.feeUsd) : null,
      slippageUsd: isFill ? finiteOrNull(payload.slippageUsd) : null,
      realizedPnlUsd: isClosure ? finiteOrNull(payload.realizedPnlUsd) : null,
      summary: textOrNull(record.summary, 400),
      recordedAt: timestampOrNull(record.createdAt)
    };
  }

  /** Newest event first: the journal's append order (its own id descending) is authoritative.
   *  Entries appended in the same evaluation share a millisecond timestamp, so a sort that ties
   *  on time and falls through to the id could reorder equal-timestamp events arbitrarily; the
   *  append id is the order the backend itself serves. */
  function compareTradeRows(left, right) {
    return Number(right && right.eventId) - Number(left && left.eventId);
  }

  /**
   * Merges a refresh into the events already shown, keyed by the journal's own id, so refreshing
   * can never display the same record twice and no id is invented in the browser to hide one.
   */
  function mergeTradeRows(existing, incoming) {
    const byId = new Map();
    for (const row of [].concat(existing || [], incoming || [])) {
      if (row && Number.isInteger(row.eventId)) byId.set(row.eventId, row);
    }
    return Array.from(byId.values()).sort(compareTradeRows).slice(0, MAX_TRADE_ROWS);
  }

  /**
   * One row per persisted journal entry, newest first.
   *
   * Entry and exit are separate rows because `trade_journal` stores them as separate appended
   * events; nothing here folds one into the other or sums P&L over them. Returns null when the
   * payload is not the documented response shape, so an unusable response is never "no history".
   */
  function tradeRowsFrom(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    if (!Array.isArray(payload.entries)) return null;

    const rows = [];
    for (const record of payload.entries) {
      const row = tradeEventRowFrom(record);
      if (row) rows.push(row);
    }
    return mergeTradeRows([], rows);
  }

  function initialTradesState() {
    return { phase: 'idle', rows: [], loaded: false, error: null, message: null };
  }

  /**
   * Pure reducer for the trades page.
   *
   * Invariant: `rows` only ever holds rows mapped from a real backend response, so a failure can
   * never turn into a fabricated trade. A failed read with no rows and a successful read that
   * found none are distinct states, and already-loaded records are real persisted events, so a
   * failed refresh keeps them and reports the failure instead of blanking the page.
   */
  function tradesReducer(state, event) {
    const current = state || initialTradesState();
    const type = event && event.type;

    switch (type) {
      case 'TRADES_LOAD_START':
        return { ...current, phase: 'loading', message: null };

      case 'TRADES_LOAD_OK':
        return {
          ...current,
          phase: 'idle',
          rows: mergeTradeRows(current.rows, event.rows),
          loaded: true,
          error: null,
          message: null
        };

      case 'TRADES_LOAD_FAILED':
        return {
          ...current,
          phase: 'error',
          error: event.error || 'trade_records_unavailable',
          message: event.message || 'The paper trade records could not be read.'
        };

      case 'TRADES_INVALID_PAYLOAD':
        return {
          ...current,
          phase: 'error',
          error: 'invalid_payload',
          message: 'The backend returned a trade history response this page does not understand.'
        };

      default:
        return current;
    }
  }

  // ------------------------------------------------------------------
  // Wallet view -> wallet rows (pure, DOM-free, unit-testable)
  //
  // SOURCE OF TRUTH: the `wallet` object returned by `GET /api/wallet`, which is the backend's
  // validated view of the configured public address and an RPC `getBalance` answer (or an
  // explicit failure reason). Nothing is recomputed, capped or defaulted here: an unavailable
  // balance stays unavailable, a verified zero stays a verified zero, and the balance the page  // shows is only ever one the RPC actually answered with. Token holdings are declared
  // unsupported by the backend and are never fabricated from anything else.
  // ------------------------------------------------------------------

  /**
   * Maps the backend wallet payload, or null when the payload is not the documented shape.
   * The public address is public information; it is kept in full for the copy button and the
   * page truncates it for display.
   */
  function walletViewFrom(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const wallet = payload.wallet && typeof payload.wallet === 'object' ? payload.wallet : null;
    if (!wallet || typeof wallet !== 'object') return null;
    if (typeof wallet.available !== 'boolean') return null;

    // A balance exists only where the backend actually verified one; a failed wallet's balance
    // (if any malformed body carried one) can never render as a fabricated 0 on this page.
    const balanceObject = wallet.available === true && wallet.balance && typeof wallet.balance === 'object'
      ? wallet.balance
      : null;
    return {
      available: wallet.available,
      reason: textOrNull(wallet.reason, 48),
      address: textOrNull(wallet.address, 64),
      network: textOrNull(wallet.network, 32),
      source: textOrNull(wallet.source, 32),
      balanceValue: balanceObject && Number.isFinite(balanceObject.value) ? Number(balanceObject.value) : null,
      balanceSymbol: balanceObject ? textOrNull(balanceObject.symbol, 8) : null,
      balanceVerified: balanceObject ? balanceObject.verified === true : false,
      tokens: wallet.tokens && typeof wallet.tokens === 'object'
        ? {
            supported: wallet.tokens.supported === true,
            reason: textOrNull(wallet.tokens.reason, 64)
          }
        : { supported: false, reason: 'the backend sent no token information' },
      retrievedAt: timestampOrNull(wallet.retrievedAt),
      liveTradingEnabled: payload.liveTradingEnabled === false ? false : true,
      simulated: payload.simulated === true
    };
  }

  function initialWalletState() {
    return { phase: 'idle', data: null, loaded: false, error: null, message: null };
  }

  /**
   * Pure reducer for the wallet page.
   *
   * Invariant: `data` is set only from a real backend response, so a failed read can never turn
   * into a fabricated balance or holdings. A failed read keeps the previously verified view
   * and reports the failure, so refreshing cannot blank a real figure or imply a zero.
   */
  function walletReducer(state, event) {
    const current = state || initialWalletState();
    const type = event && event.type;

    switch (type) {
      case 'WALLET_LOAD_START':
        return { ...current, phase: 'loading', message: null };

      case 'WALLET_LOAD_OK':
        return {
          ...current,
          phase: 'idle',
          data: event.data,
          loaded: true,
          error: null,
          message: null
        };

      case 'WALLET_LOAD_FAILED':
        return {
          ...current,
          phase: 'error',
          error: event.error || 'wallet_unavailable',
          message: event.message || 'The wallet information could not be read.'
        };

      case 'WALLET_INVALID_PAYLOAD':
        return {
          ...current,
          phase: 'error',
          error: 'invalid_payload',
          message: 'The backend returned a wallet response this page does not understand.'
        };

      default:
        return current;
    }
  }

  // ------------------------------------------------------------------
  // Verified settings -> settings view (pure, DOM-free, unit-testable)
  //
  // SOURCE OF TRUTH: four existing public read-only endpoints — `GET /api/system/mode` (the
  // persisted operational state), `GET /api/intelligence/status` (the pipeline's own view:
  // risk limits, decision provider, kill switch, monitoring and paper parameters),
  // `GET /api/version` and `GET /api/market/status`. Every displayed value is copied from a
  // response the backend actually sent. This phase has no configurable-persistence mechanism,
  // so risk limits and trading parameters are displayed exactly as READ ONLY — the page would
  // never render a control that claims to change a value the backend cannot persist.
  // ------------------------------------------------------------------

  /** Maps one assembled settings snapshot, or null when the payload is not the documented shape. */
  function settingsViewFrom(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const mode = payload.mode && typeof payload.mode === 'object' ? payload.mode : null;
    const intelligence = payload.intelligence && typeof payload.intelligence === 'object' ? payload.intelligence : null;
    if (!mode || typeof mode.mode !== 'string' || !intelligence) return null;
    if (intelligence.paperTradingOnly !== true || intelligence.liveTradingEnabled !== false) return null;

    const limits = intelligence.limits && typeof intelligence.limits === 'object' ? intelligence.limits : null;
    const providerObject = intelligence.provider && typeof intelligence.provider === 'object' ? intelligence.provider : null;
    const monitoring = intelligence.monitoring && typeof intelligence.monitoring === 'object' ? intelligence.monitoring : null;
    const version = payload.version && typeof payload.version === 'object' ? payload.version : null;
    const market = payload.market && typeof payload.market === 'object' ? payload.market : null;

    return {
      // The operational state exactly as the backend owns it (ON / OFF / UNKNOWN / ...).
      operationalMode: textOrNull(mode.mode, 16),
      modePersisted: mode.persisted === true,
      modeUpdatedAt: timestampOrNull(mode.updatedAt),
      modeVerified: mode.verified === true,
      modeAvailable: mode.available === true,
      systemMode: textOrNull(intelligence.systemMode, 16),
      liveTradingEnabled: intelligence.liveTradingEnabled === true,
      paperTradingOnly: true,
      killSwitch: intelligence.killSwitch === true,
      killSwitchReason: textOrNull(intelligence.killSwitchReason, 80),
      limits: limits ? {
        maxPositionSizeUsd: finiteOrNull(limits.maxPositionSizeUsd),
        maxPortfolioExposureUsd: finiteOrNull(limits.maxPortfolioExposureUsd),
        maxOpenPositions: finiteOrNull(limits.maxOpenPositions),
        maxDailyLossUsd: finiteOrNull(limits.maxDailyLossUsd),
        maxTradeLossUsd: finiteOrNull(limits.maxTradeLossUsd),
        maxSlippageBps: finiteOrNull(limits.maxSlippageBps),
        minConfidence: finiteOrNull(limits.minConfidence),
        minCashReserveUsd: finiteOrNull(limits.minCashReserveUsd)
      } : null,
      provider: providerObject ? {
        name: textOrNull(providerObject.name, 40) || textOrNull(providerObject.provider, 40),
        model: textOrNull(providerObject.model, 64)
      } : null,
      monitoring: monitoring ? {
        enabled: monitoring.enabled !== false,
        maxPositionsPerCycle: finiteOrNull(monitoring.maxPositionsPerCycle),
        takeProfitTargetIndex: finiteOrNull(monitoring.takeProfitTargetIndex)
      } : null,
      priceMaxAgeMs: intelligence.priceSource && typeof intelligence.priceSource === 'object'
        ? finiteOrNull(intelligence.priceSource.maxAgeMs) : null,
      outcomeCheckpointsMinutes: Array.isArray(intelligence.outcomeCheckpointsMinutes)
        ? intelligence.outcomeCheckpointsMinutes.filter((value) => Number.isFinite(value))
        : [],
      versionValue: version ? textOrNull(version.version, 16) : null,
      versionPhase: version ? finiteOrNull(version.phase) : null,
      marketProviders: market && market.providers && typeof market.providers === 'object'
        ? {
            dexscreener: market.providers.dexscreener === true,
            helius: market.providers.helius === true
          }
        : null,
      operatorControlEnabled: (intelligence && intelligence.operatorControl && typeof intelligence.operatorControl === 'object')
        ? intelligence.operatorControl.enabled === true
        : null
    };
  }

  function initialSettingsState() {
    return { phase: 'idle', data: null, loaded: false, error: null, message: null };
  }

  /**
   * Pure reducer for the settings page.
   *
   * Invariant: `data` is set only from a real backend snapshot, so a failed read can never
   * turn into configured-looking values. A failed read keeps the previously verified snapshot
   * and reports the failure; the page never renders a control that appears to save a value
   * the backend does not persist.
   */
  function settingsReducer(state, event) {
    const current = state || initialSettingsState();
    const type = event && event.type;

    switch (type) {
      case 'SETTINGS_LOAD_START':
        return { ...current, phase: 'loading', message: null };

      case 'SETTINGS_LOAD_OK':
        return {
          ...current,
          phase: 'idle',
          data: event.data,
          loaded: true,
          error: null,
          message: null
        };

      case 'SETTINGS_LOAD_FAILED':
        return {
          ...current,
          phase: 'error',
          error: event.error || 'settings_unavailable',
          message: event.message || 'The settings snapshot could not be read.'
        };

      case 'SETTINGS_INVALID_PAYLOAD':
        return {
          ...current,
          phase: 'error',
          error: 'invalid_payload',
          message: 'The backend returned a settings response this page does not understand.'
        };

      default:
        return current;
    }
  }

  // ------------------------------------------------------------------
  // Power state machine (pure, DOM-free, unit-testable)
  // ------------------------------------------------------------------

  function initialPowerState() {
    return { phase: 'loading', confirmedMode: null, pendingMode: null, message: null, needsAuth: false };
  }

  /** Unknown values are not normalized to OFF: only a literal, verified mode is authoritative. */
  function normalizeMode(value) {
    return value === 'ON' || value === 'OFF' ? value : null;
  }

  /**
   * Pure reducer for the power control.
   *
   * Invariant: `confirmedMode` changes only on LOAD_OK or SAVE_OK, so the control can never
   * display a state the server has not confirmed. SAVE_FAILED keeps the previous confirmed mode
   * and reports the failure instead.
   */
  function powerReducer(state, event) {
    const current = state || initialPowerState();
    const type = event && event.type;

    switch (type) {
      case 'LOAD_START':
        return { ...current, phase: 'loading', message: null };

      case 'LOAD_OK': {
        const mode = normalizeMode(event.mode);
        if (!mode) {
          return {
            ...current,
            phase: 'error',
            pendingMode: null,
            needsAuth: false,
            message: 'The backend returned an unverified system state.'
          };
        }
        return {
          ...current,
          phase: 'idle',
          confirmedMode: mode,
          pendingMode: null,
          needsAuth: false,
          message: null
        };
      }

      case 'LOAD_FAILED':
        return {
          ...current,
          phase: 'error',
          message: event.message || 'The system state could not be read.',
          needsAuth: Boolean(event.needsAuth)
        };

      case 'TOGGLE_REQUESTED': {
        const target = normalizeMode(event.target);
        if (current.phase === 'saving' || current.phase === 'loading' || !current.confirmedMode || !target) return current;
        if (current.confirmedMode === target) return current;
        return { ...current, phase: 'saving', pendingMode: target, message: null };
      }

      case 'SAVE_OK': {
        const mode = normalizeMode(event.mode);
        if (!mode || mode !== current.pendingMode) {
          return {
            ...current,
            phase: 'error',
            pendingMode: null,
            message: 'The backend returned an unverified or inconsistent system state.',
            needsAuth: false
          };
        }
        return {
          phase: 'idle',
          confirmedMode: mode,
          pendingMode: null,
          message: null,
          needsAuth: false
        };
      }

      case 'SAVE_FAILED':
        // confirmedMode is deliberately carried over unchanged: no false success.
        return {
          ...current,
          phase: 'error',
          pendingMode: null,
          message: event.message || 'The state change was not saved.',
          needsAuth: Boolean(event.needsAuth)
        };

      case 'AUTH_REQUIRED':
        return {
          ...current,
          phase: 'unauthorized',
          pendingMode: null,
          needsAuth: true,
          message: event.message || 'Sign in with the operator key to change the state.'
        };

      case 'DISMISS':
        return { ...current, message: null };

      default:
        return current;
    }
  }

  const api = {
    API_BASE,
    CSRF_HEADER,
    MODES,
    SIGNAL_LIMIT,
    MAX_SIGNAL_ROWS,
    POSITION_LIMIT,
    MAX_POSITION_ROWS,
    JOURNAL_LIMIT,
    MAX_TRADE_ROWS,
    request,
    getSystemMode,
    setSystemMode,
    getIntelligenceRecords,
    getPaperPositions,
    getPositionOutcomes,
    getPaperJournal,
    getWallet,
    getIntelligenceStatus,
    getVersion,
    getHealth,
    getReadiness,
    getSystemStatus,
    getLatestScan,
    getMarketStatus,
    getSession,
    login,
    logout,
    isAuthError,
    isSolanaAddress,
    shortMint,
    formatRecordedAt,
    formatPrice,
    formatUsd,
    formatQuantity,
    signalRowsFrom,
    mergeSignalRows,
    compareSignalRows,
    initialSignalsState,
    signalsReducer,
    positionRowsFrom,
    mergePositionRows,
    comparePositionRows,
    positionPriceSeries,
    withOutcomeSeries,
    initialPositionsState,
    positionsReducer,
    tradeEventRowFrom,
    compareTradeRows,
    mergeTradeRows,
    tradeRowsFrom,
    initialTradesState,
    tradesReducer,
    walletViewFrom,
    initialWalletState,
    walletReducer,
    settingsViewFrom,
    initialSettingsState,
    settingsReducer,
    normalizeMode,
    initialPowerState,
    powerReducer,
    getCsrfToken,
    clearAuth,
    setFetchImpl
  };

  if (global) global.TS_API = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null));
