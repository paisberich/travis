/* ============================================================
   TRAVIS SCOTT — HOME page behavior (home.js)
   Depends on: api-client.js

   The ON/OFF control displays the operational state owned by the
   TRYN backend. It is never a local boolean: the button shows what
   the server confirmed, moves to a pending state while a change is
   being saved, and reports a recoverable error instead of a success
   when a change fails.

   The INTELLIGENCE SIGNALS section below it renders real persisted
   backend records read from `GET /api/intelligence/decisions`. It
   shows nothing that the backend did not send: no mock signal, no
   invented route, no scan and no evaluation are triggered here. An
   empty result, an unreadable backend and a malformed response are
   three different states and are displayed as such.

   Dashboard figures and recent activity use the existing persisted PAPER API surfaces. Values
   that the backend does not provide (daily P&L and win rate) remain explicitly unavailable.
============================================================ */

(function () {
  'use strict';

  const api = window.TS_API;

  const powerBtn = document.getElementById('powerBtn');
  const powerNote = document.getElementById('powerNote');
  const powerAuthForm = document.getElementById('powerAuthForm');
  const powerAuthToken = document.getElementById('powerAuthToken');
  const statusDot = document.getElementById('statusDot');
  const statusText = document.getElementById('statusText');
  const metricBalance = document.getElementById('metricBalance');
  const metricPnl = document.getElementById('metricPnl');
  const metricPositions = document.getElementById('metricPositions');
  const metricWinRate = document.getElementById('metricWinRate');
  const activityMessage = document.getElementById('activityMessage');
  const activityTimestamp = document.getElementById('activityTimestamp');
  const signalsRefresh = document.getElementById('signalsRefresh');
  const signalsNote = document.getElementById('signalsNote');
  const signalsGeneration = document.getElementById('signalsGeneration');
  const signalsList = document.getElementById('signalsList');
  const signalsEmpty = document.getElementById('signalsEmpty');

  const NOTES = {
    checking: 'CHECKING SYSTEM STATE…',
    saving: 'SAVING…',
    on: 'SYSTEM ON — PAPER ONLY, LIVE DISABLED',
    off: 'SYSTEM OFF — NO NEW SCANS OR PAPER ENTRIES'
  };

  const SIGNAL_NOTES = {
    loading: 'LOADING INTELLIGENCE SIGNALS…',
    empty: 'NO INTELLIGENCE RECORDS YET',
    unavailable: 'SIGNAL RECORDS UNAVAILABLE — THE API CLIENT DID NOT LOAD'
  };

  let state = api ? api.initialPowerState() : null;
  // Read-only signal state. It is null only when the API client itself did not load, so the
  // section can never present a stored-looking list without a client to read the backend with.
  let signals = api ? api.initialSignalsState() : null;
  // The raw mode the backend confirmed, used to say whether new signals can be generated at all.
  let operationalMode = null;
  let accountView = api ? { phase: 'loading', account: null, positions: null, activity: null, message: null } : null;

  function isOn() {
    return Boolean(state && state.confirmedMode === 'ON');
  }

  function isBusy() {
    return Boolean(state && (state.phase === 'saving' || state.phase === 'loading'));
  }

  function isAuthoritativeModeResponse(data, expectedMode = null) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    if (data.available !== true || data.verified !== true || data.persisted !== true
      || data.liveTradingEnabled !== false || data.paperTradingOnly !== true
      || (data.mode !== 'ON' && data.mode !== 'OFF')
      || data.operational !== (data.mode === 'ON')) return false;
    return expectedMode === null || data.mode === expectedMode;
  }

  function noteText() {
    if (state && state.message) return state.message;
    if (!state || state.phase === 'loading') return NOTES.checking;
    if (state.phase === 'saving') return NOTES.saving;
    return isOn() ? NOTES.on : NOTES.off;
  }

  /** Failure text for the operator: the server's own message when it sent one. */
  function failureMessage(result) {
    if (result && result.error && result.error.message) return result.error.message;
    return 'THE CHANGE WAS NOT SAVED — RETRY';
  }

  function render() {
    const on = isOn();
    const confirmed = Boolean(state && (state.phase === 'idle' || state.phase === 'error' || state.phase === 'unauthorized')
      && (state.confirmedMode === 'ON' || state.confirmedMode === 'OFF'));

    powerBtn.textContent = confirmed || (state && state.phase === 'saving')
      ? (on ? 'ON' : 'OFF') : '—';
    powerBtn.classList.toggle('is-on', on);
    powerBtn.setAttribute('aria-pressed', String(on));
    powerBtn.setAttribute('aria-busy', String(Boolean(state && state.phase === 'saving')));
    powerBtn.disabled = isBusy();
    powerBtn.setAttribute('aria-label', isBusy()
      ? 'Saving the system state'
      : (!confirmed ? 'System state unavailable — request PAPER ON'
        : (on ? 'System is on — press to turn off' : 'System is off — press to turn on')));

    statusDot.classList.toggle('is-on', on);
    statusText.textContent = confirmed
      ? (state.phase === 'idle' ? (on ? 'OPERATIONAL · PAPER' : 'OFFLINE') : 'LAST CONFIRMED · ' + state.confirmedMode)
      : (state && state.phase === 'saving' && state.confirmedMode
        ? 'LAST CONFIRMED · ' + state.confirmedMode : 'STATE UNVERIFIED');

    renderAccount();

    powerNote.textContent = noteText();
    powerNote.classList.toggle('is-error', Boolean(state && (state.phase === 'error' || state.phase === 'unauthorized')));
    powerAuthForm.hidden = !(state && state.needsAuth);

    renderSignals();
  }

  function dispatch(event) {
    state = api.powerReducer(state, event);
    render();
  }

  function renderAccount() {
    if (!accountView) {
      metricBalance.textContent = 'UNAVAILABLE';
      metricBalance.classList.add('is-neutral');
      metricPnl.textContent = 'UNAVAILABLE';
      metricPnl.classList.remove('is-positive', 'is-negative');
      metricPnl.classList.add('is-neutral');
      metricPositions.textContent = 'UNAVAILABLE';
      metricWinRate.textContent = 'UNAVAILABLE';
      activityMessage.textContent = 'PAPER ACCOUNT AND ACTIVITY UNAVAILABLE — API CLIENT DID NOT LOAD';
      activityTimestamp.textContent = '—';
      return;
    }
    if (accountView.phase === 'loading') {
      metricBalance.textContent = 'LOADING…';
      metricBalance.classList.add('is-neutral');
      metricPnl.textContent = 'UNAVAILABLE';
      metricPnl.classList.remove('is-positive', 'is-negative');
      metricPnl.classList.add('is-neutral');
      metricPositions.textContent = 'LOADING…';
      metricWinRate.textContent = 'UNAVAILABLE';
      activityMessage.textContent = 'LOADING PERSISTED PAPER ACTIVITY…';
      activityTimestamp.textContent = '—';
      return;
    }
    if (accountView.phase === 'error') {
      metricBalance.textContent = 'UNAVAILABLE';
      metricBalance.classList.add('is-neutral');
      metricPnl.textContent = 'UNAVAILABLE';
      metricPnl.classList.remove('is-positive', 'is-negative');
      metricPnl.classList.add('is-neutral');
      metricPositions.textContent = 'UNAVAILABLE';
      metricWinRate.textContent = 'UNAVAILABLE';
      activityMessage.textContent = accountView.message || 'PAPER ACCOUNT AND ACTIVITY UNAVAILABLE';
      activityTimestamp.textContent = '—';
      return;
    }

    const account = accountView.account;
    const open = accountView.positions.openPositions;
    const entries = accountView.activity.entries;
    metricBalance.textContent = Number.isFinite(account?.cashUsd) ? api.formatUsd(account.cashUsd) + ' · PAPER' : 'UNAVAILABLE';
    metricBalance.classList.add('is-neutral');
    metricPnl.classList.remove('is-positive', 'is-negative', 'is-neutral');
    const realizedPnl = account?.realizedPnlUsd;
    const formattedPnl = Number.isFinite(realizedPnl) ? api.formatUsd(realizedPnl) : null;
    metricPnl.textContent = formattedPnl ? (realizedPnl > 0 ? '+' : '') + formattedPnl + ' · REALIZED' : 'UNAVAILABLE';
    metricPnl.classList.toggle('is-positive', Number.isFinite(realizedPnl) && realizedPnl > 0);
    metricPnl.classList.toggle('is-negative', Number.isFinite(realizedPnl) && realizedPnl < 0);
    metricPnl.classList.toggle('is-neutral', !Number.isFinite(realizedPnl) || realizedPnl === 0);
    metricPositions.textContent = String(open.filter((position) => position && position.status === 'open').length);
    metricWinRate.textContent = 'UNAVAILABLE';
    if (entries.length) {
      const latest = entries[0];
      activityMessage.textContent = latest.summary || String(latest.stage || 'PAPER EVENT').toUpperCase();
      activityTimestamp.textContent = api.formatRecordedAt(latest.createdAt) || 'RECORDED TIME UNAVAILABLE';
    } else {
      activityMessage.textContent = 'NO PERSISTED PAPER ACTIVITY';
      activityTimestamp.textContent = '—';
    }
  }

  async function loadAccount() {
    accountView = { phase: 'loading', account: null, positions: null, activity: null, message: null };
    renderAccount();
    const results = await Promise.all([
      api.getIntelligenceStatus(),
      api.getPaperPositions(),
      api.getPaperJournal()
    ]);
    if (results.some((result) => !result.ok)) {
      const failure = results.find((result) => !result.ok);
      accountView = {
        phase: 'error', account: null, positions: null, activity: null,
        message: failure.error?.message || 'PAPER ACCOUNT AND ACTIVITY COULD NOT BE READ'
      };
      renderAccount();
      return;
    }
    const status = results[0].data;
    const positions = results[1].data;
    const activity = results[2].data;
    const account = status && status.account;
    if (!account || account.simulated !== true || !Array.isArray(positions?.openPositions)
      || positions.simulated !== true || !Array.isArray(activity?.entries) || activity.simulated !== true) {
      accountView = { phase: 'error', account: null, positions: null, activity: null, message: 'THE BACKEND RETURNED AN UNREADABLE PAPER ACCOUNT RESPONSE' };
    } else {
      accountView = { phase: 'idle', account, positions, activity, message: null };
    }
    renderAccount();
  }

  async function loadMode() {
    dispatch({ type: 'LOAD_START' });
    const result = await api.getSystemMode();
    if (!result.ok) {
      operationalMode = null;
      dispatch({ type: 'LOAD_FAILED', message: failureMessage(result), needsAuth: api.isAuthError(result) });
      return;
    }
    const mode = result.data && result.data.mode;
    if (!isAuthoritativeModeResponse(result.data)) {
      operationalMode = null;
      dispatch({ type: 'LOAD_FAILED', message: 'THE BACKEND RETURNED AN UNVERIFIED SYSTEM STATE.', needsAuth: false });
      return;
    }
    operationalMode = mode;
    dispatch({ type: 'LOAD_OK', mode });
  }

  async function toggle() {
    if (isBusy()) return;
    if (!state || (state.confirmedMode !== 'ON' && state.confirmedMode !== 'OFF')) return;
    const target = isOn() ? 'OFF' : 'ON';
    dispatch({ type: 'TOGGLE_REQUESTED', target });
    const result = await api.setSystemMode(target);
    if (result.ok) {
      // The displayed state comes from a valid server answer, not from the click.
      const mode = result.data && result.data.mode;
      if (!isAuthoritativeModeResponse(result.data, target)) {
        dispatch({ type: 'SAVE_FAILED', message: 'THE BACKEND RETURNED AN UNVERIFIED OR INCONSISTENT SYSTEM STATE.', needsAuth: false });
        return;
      }
      operationalMode = mode;
      dispatch({ type: 'SAVE_OK', mode });
      return;
    }
    const needsAuth = api.isAuthError(result);
    if (needsAuth) api.clearAuth();
    dispatch({ type: 'SAVE_FAILED', message: failureMessage(result), needsAuth });
  }

  // ------------------------------------------------------------------
  // Intelligence signals — real persisted backend records only
  // ------------------------------------------------------------------

  /** The failure text for the reader; the server's own message when it sent one. */
  function signalsFailureMessage(result) {
    if (result && result.error && result.error.message) return result.error.message;
    return 'THE INTELLIGENCE RECORDS COULD NOT BE READ — RETRY';
  }

  function el(tagName, className, text) {
    const node = document.createElement(tagName);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function metaCell(label, value) {
    const cell = el('div', 'signal-meta-cell');
    cell.appendChild(el('span', 'signal-meta-value', value));
    cell.appendChild(el('span', 'signal-meta-label', label));
    return cell;
  }

  /**
   * One signal row, built only from the mapped backend record.
   * Every value is written with textContent, so token data from the API is never treated as HTML.
   */
  function buildSignalRow(row) {
    const card = el('article', 'signal');
    card.setAttribute('data-record-id', String(row.recordId));

    const head = el('div', 'signal-head');
    const token = el('span', 'signal-token', api.shortMint(row.mint) || 'UNKNOWN TOKEN');
    if (row.mint) token.setAttribute('title', row.mint);
    head.appendChild(token);

    // The recorded classification is shown as recorded; an absent one is never filled in.
    const badge = el('span', 'signal-class', row.classification || 'NO DECISION');
    const classification = typeof row.classification === 'string' ? row.classification.toLowerCase() : '';
    badge.classList.add(classification === 'buy' || classification === 'sell' ? 'is-' + classification
      : (row.classification ? 'is-' + classification : 'is-unknown'));
    head.appendChild(badge);
    card.appendChild(head);

    if (row.mint) card.appendChild(el('p', 'signal-mint', row.mint));

    const meta = el('div', 'signal-meta');
    meta.appendChild(metaCell('CONFIDENCE', row.confidence === null ? '—' : row.confidence.toFixed(2)));
    meta.appendChild(metaCell('RISK RECORDED', row.risk ? row.risk.verdict : 'NOT RECORDED'));
    meta.appendChild(metaCell('RECORDED AT', api.formatRecordedAt(row.recordedAt) || '—'));
    card.appendChild(meta);

    if (row.rationale) card.appendChild(el('p', 'signal-rationale', row.rationale));

    if (row.risk && row.risk.reasons.length) {
      card.appendChild(el('p', 'signal-flags', 'RISK FLAGS · ' + row.risk.reasons.join(' · ')));
    }

    if (!row.evaluated) {
      card.appendChild(el('p', 'signal-status', row.fallback
        ? 'MODEL OUTPUT FAILED VALIDATION — A NON-EXECUTABLE FALLBACK WAS RECORDED.'
        : 'MODEL OUTPUT FAILED VALIDATION — THIS RECORD CARRIES NO VALID DECISION.'));
    }

    const provenance = ['TRYN DECISION RECORD #' + row.recordId];
    if (row.provider || row.model) provenance.push([row.provider, row.model].filter(Boolean).join(' / '));
    if (row.timeframeMinutes !== null) provenance.push('TIMEFRAME ' + row.timeframeMinutes + ' MIN');
    card.appendChild(el('p', 'signal-provenance', provenance.join(' · ')));

    return card;
  }

  /**
   * Whether new signals can be generated right now. Stored records must never look like fresh
   * activity, so the section says plainly that OFF and an unverified state generate nothing.
   */
  function generationText() {
    if (operationalMode === 'ON') {
      return 'SYSTEM ON — A NEW RECORD IS PERSISTED WHEN A SCAN AND AN EVALUATION RUN.';
    }
    if (operationalMode === 'OFF') {
      return 'SYSTEM OFF — NO NEW SIGNALS ARE BEING GENERATED. THE RECORDS BELOW ARE STORED HISTORY.';
    }
    return 'OPERATIONAL STATE NOT VERIFIED — NO NEW SIGNALS CAN BE CONFIRMED.';
  }

  function signalsNoteText() {
    if (!signals) return SIGNAL_NOTES.unavailable;
    if (signals.phase === 'error') return signals.message;
    if (signals.phase === 'loading') return SIGNAL_NOTES.loading;
    if (!signals.rows.length) return SIGNAL_NOTES.empty;
    const count = signals.rows.length;
    return String(count) + (count === 1 ? ' RECORD' : ' RECORDS') + ' READ FROM THE TRYN BACKEND';
  }

  function renderSignals() {
    if (!signalsNote || !signalsList || !signalsEmpty || !signalsRefresh || !signalsGeneration) return;

    signalsNote.textContent = signalsNoteText();
    signalsNote.classList.toggle('is-error', Boolean(signals && signals.phase === 'error'));
    signalsGeneration.textContent = generationText();

    const loading = !signals || signals.phase === 'loading';
    signalsRefresh.disabled = loading;
    signalsRefresh.setAttribute('aria-busy', String(Boolean(signals && signals.phase === 'loading')));

    const rows = signals ? signals.rows : [];
    signalsList.replaceChildren(...rows.map(buildSignalRow));

    // A successful read that found nothing is a different state from a failed read, and the
    // empty panel is shown for the first only.
    signalsEmpty.hidden = !(signals && signals.phase === 'idle' && signals.loaded && rows.length === 0);
  }

  /** Records are rendered only from a response the backend actually sent. */
  async function loadSignals() {
    dispatchSignals({ type: 'SIGNALS_LOAD_START' });
    const result = await api.getIntelligenceRecords();
    if (!result.ok) {
      dispatchSignals({
        type: 'SIGNALS_LOAD_FAILED',
        error: result.error ? result.error.code : 'http_' + result.status,
        message: signalsFailureMessage(result)
      });
      return;
    }
    const rows = api.signalRowsFrom(result.data);
    if (rows === null) {
      // A 200 with an unexpected body is not "no signals": it is an unreadable response.
      dispatchSignals({ type: 'SIGNALS_INVALID_PAYLOAD' });
      return;
    }
    dispatchSignals({ type: 'SIGNALS_LOAD_OK', rows });
  }

  function dispatchSignals(event) {
    signals = api.signalsReducer(signals, event);
    renderSignals();
  }

  if (!api) {
    // The control client did not load: say so and stay inert rather than pretend the system is up.
    render();
    powerBtn.disabled = true;
    powerNote.textContent = 'CONTROL CLIENT UNAVAILABLE';
    powerNote.classList.add('is-error');
    if (signalsRefresh) signalsRefresh.disabled = true;
    accountView = null;
    renderAccount();
    return;
  }

  powerBtn.addEventListener('click', () => { toggle(); });

  if (signalsRefresh) {
    // A refresh re-reads the persisted records. It never starts a scan or an evaluation.
    signalsRefresh.addEventListener('click', () => { loadSignals(); });
  }

  powerAuthForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const typed = powerAuthToken.value;
    if (!typed) return;
    // The typed credential is used for this request only and is never retained.
    powerAuthToken.value = '';
    powerAuthToken.disabled = true;
    const result = await api.login(typed);
    powerAuthToken.disabled = false;

    if (result.ok) {
      dispatch({ type: 'DISMISS' });
      await loadMode();
      return;
    }
    dispatch({ type: 'SAVE_FAILED', message: failureMessage(result), needsAuth: true });
  });

  render();
  loadMode();
  loadSignals();
  loadAccount();
})();
