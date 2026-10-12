/* ============================================================
   TRAVIS SCOTT — HOME page behavior (home.js)
   Depends on: mock-data.js, api-client.js

   The ON/OFF control displays the operational state owned by the
   TRYN backend. It is never a local boolean: the button shows what
   the server confirmed, moves to a pending state while a change is
   being saved, and reports a recoverable error instead of a success
   when a change fails.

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

  const NOTES = {
    checking: 'CHECKING SYSTEM STATE…',
    saving: 'SAVING…',
    on: 'SYSTEM ON — PAPER ONLY, LIVE DISABLED',
    off: 'SYSTEM OFF — NO NEW SCANS OR PAPER ENTRIES'
  };

  let state = api ? api.initialPowerState() : null;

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
  }

  function dispatch(event) {
    state = api.powerReducer(state, event);
    render();
  }

  async function loadMode() {
    dispatch({ type: 'LOAD_START' });
    const result = await api.getSystemMode();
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
      dispatch({ type: 'SAVE_OK', mode: result.data ? result.data.mode : target });
      return;
    }
    const needsAuth = api.isAuthError(result);
    if (needsAuth) api.clearAuth();
    dispatch({ type: 'SAVE_FAILED', message: failureMessage(result), needsAuth });
  }

  if (!api) {
    // The control client did not load: say so and stay inert rather than pretend the system is up.
    render();
    powerBtn.disabled = true;
    powerNote.textContent = 'CONTROL CLIENT UNAVAILABLE';
    powerNote.classList.add('is-error');
    return;
  }

  powerBtn.addEventListener('click', () => { toggle(); });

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
})();
