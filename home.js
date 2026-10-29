/* ============================================================
   TRAVIS SCOTT — HOME page behavior (home.js)
   Depends on: mock-data.js, api-client.js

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

   The metric tiles still render mock data (account figures are
   connected in a later component) and follow the confirmed state.
============================================================ */

(function () {
  'use strict';

  const data = window.TS_MOCK.home;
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

  function isOn() {
    return Boolean(state && state.confirmedMode === 'ON');
  }

  function isBusy() {
    return Boolean(state && (state.phase === 'saving' || state.phase === 'loading'));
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

    powerBtn.textContent = on ? 'ON' : 'OFF';
    powerBtn.classList.toggle('is-on', on);
    powerBtn.setAttribute('aria-pressed', String(on));
    powerBtn.setAttribute('aria-busy', String(Boolean(state && state.phase === 'saving')));
    powerBtn.disabled = isBusy();
    powerBtn.setAttribute('aria-label', isBusy()
      ? 'Saving the system state'
      : (on ? 'System is on — press to turn off' : 'System is off — press to turn on'));

    statusDot.classList.toggle('is-on', on);
    statusText.textContent = on ? 'ONLINE' : 'OFFLINE';

    powerNote.textContent = noteText();
    powerNote.classList.toggle('is-error', Boolean(state && (state.phase === 'error' || state.phase === 'unauthorized')));
    powerAuthForm.hidden = !(state && state.needsAuth);

    // Mock figures follow the confirmed backend state only.
    const mock = on ? data.on : data.off;
    metricBalance.textContent = mock.balance;
    metricPnl.textContent = mock.pnl;
    metricPositions.textContent = mock.positions;
    metricWinRate.textContent = mock.winRate;
    activityMessage.textContent = mock.activityMessage;
    activityTimestamp.textContent = mock.activityTimestamp;

    renderSignals();
  }

  function dispatch(event) {
    state = api.powerReducer(state, event);
    render();
  }

  async function loadMode() {
    dispatch({ type: 'LOAD_START' });
    const result = await api.getSystemMode();
    // The generation note follows the mode the server actually reported, never a local guess.
    operationalMode = result.ok && result.data && typeof result.data.mode === 'string' ? result.data.mode : null;
    if (!result.ok) {
      dispatch({ type: 'LOAD_FAILED', message: failureMessage(result), needsAuth: api.isAuthError(result) });
      return;
    }
    dispatch({ type: 'LOAD_OK', mode: result.data ? result.data.mode : null });
  }

  async function toggle() {
    if (isBusy()) return;
    const target = isOn() ? 'OFF' : 'ON';
    dispatch({ type: 'TOGGLE_REQUESTED', target });
    const result = await api.setSystemMode(target);
    if (result.ok) {
      // The displayed state comes from the server's answer, not from the click.
      operationalMode = result.data && typeof result.data.mode === 'string' ? result.data.mode : target;
      dispatch({ type: 'SAVE_OK', mode: result.data ? result.data.mode : target });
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
    badge.classList.add(row.classification ? 'is-' + row.classification.toLowerCase() : 'is-unknown');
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
})();
