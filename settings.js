/* ============================================================
   TRAVIS SCOTT — SETTINGS page behavior (settings.js)
   Depends on: app.js, api-client.js

   This page displays verified configuration only, and makes exactly
   one thing editable: the persisted operational ON/OFF state through
   the same authenticated route the home page uses. It never shows a
   control that changes a value the backend cannot persist — in this
   phase the risk limits and trading parameters are configured at
   startup from the server environment, so they are rendered READ
   ONLY from `GET /api/intelligence/status`.

   Secrets are never displayed: configuration status uses the labels
   CONFIGURED / NOT CONFIGURED only, and no `.env` value, endpoint
   URL, API key or credential ever reaches the page. Loading or
   refreshing issues read requests only (system/mode, intelligence/
   status, version, market/status); the ON/OFF control alone issues
   the existing authenticated, CSRF-protected `POST /api/system/mode`
   and its semantics are unchanged — it is not a live-trading toggle,
   LIVE stays rejected by the server configuration.
============================================================ */

(function () {
  'use strict';

  const api = window.TS_API;

  const headerCount = document.getElementById('headerCount');
  const settingsNote = document.getElementById('settingsNote');
  const settingsRefresh = document.getElementById('settingsRefresh');
  const settingsPowerBtn = document.getElementById('settingsPowerBtn');
  const settingsPowerNote = document.getElementById('settingsPowerNote');
  const settingsPowerAuthForm = document.getElementById('settingsPowerAuthForm');
  const settingsPowerAuthToken = document.getElementById('settingsPowerAuthToken');
  const riskPanel = document.getElementById('riskPanel');
  const paramsPanel = document.getElementById('paramsPanel');
  const providersPanel = document.getElementById('providersPanel');
  const controlPanel = document.getElementById('controlPanel');

  const NOTES = {
    loading: 'LOADING SETTINGS…',
    unavailable: 'SETTINGS UNAVAILABLE — THE API CLIENT DID NOT LOAD',
    failed: 'THE SETTINGS COULD NOT BE READ — RETRY'
  };

  // Settings snapshot state. Null only when the API client itself did not load.
  let settings = api ? api.initialSettingsState() : null;
  // Power state machine: identical semantics to the home page's ON/OFF control.
  let power = api ? api.initialPowerState() : null;

  function el(tagName, className, text) {
    const node = document.createElement(tagName);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  /** An absent value is a dash, never a fabricated value. */
  function orDash(value) {
    return value === null || value === undefined || value === '' ? '—' : value;
  }

  /** One read-only configuration row. Backend values are text, never markup. */
  function valueRow(label, value, note) {
    const row = el('div', 'row');
    row.appendChild(el('span', 'row-label', label));
    const right = el('div', 'row-right');
    right.appendChild(el('span', 'row-value', orDash(value)));
    if (note) right.appendChild(el('span', 'row-note', note));
    row.appendChild(right);
    return row;
  }

  function usd(value) {
    return value === null ? null : '$' + Number(value).toLocaleString('en-US', { maximumFractionDigits: 2 });
  }

  function mS(value) {
    return value === null ? null : Number(value) + ' MS';
  }

  function configuredLabel(configured) {
    return configured === true ? 'CONFIGURED' : (configured === false ? 'NOT CONFIGURED' : '—');
  }

  function operationalText(view) {
    if (!view) return null;
    switch (view.operationalMode) {
      case 'ON': return 'ON';
      case 'OFF': return 'OFF';
      default: return 'UNKNOWN';
    }
  }

  // ------------------------------------------------------------------
  // Rendering the read-only configuration sections
  // ------------------------------------------------------------------

  function renderRisk(view) {
    if (!riskPanel) return;
    const nodes = [];
    if (view && view.limits) {
      nodes.push(valueRow('MAX POSITION SIZE', usd(view.limits.maxPositionSizeUsd), 'READ ONLY'));
      nodes.push(valueRow('MAX PORTFOLIO EXPOSURE', usd(view.limits.maxPortfolioExposureUsd), 'READ ONLY'));
      nodes.push(valueRow('MAX OPEN POSITIONS', view.limits.maxOpenPositions === null ? '—' : String(view.limits.maxOpenPositions), 'READ ONLY'));
      nodes.push(valueRow('MAX DAILY LOSS', usd(view.limits.maxDailyLossUsd), 'READ ONLY'));
      nodes.push(valueRow('MAX TRADE LOSS', usd(view.limits.maxTradeLossUsd), 'READ ONLY'));
      nodes.push(valueRow('MAX SLIPPAGE', view.limits.maxSlippageBps === null ? '—' : view.limits.maxSlippageBps + ' BPS', 'READ ONLY'));
      nodes.push(valueRow('MIN DECISION CONFIDENCE', view.limits.minConfidence === null ? '—' : view.limits.minConfidence.toFixed(2), 'READ ONLY'));
      nodes.push(valueRow('MIN CASH RESERVE', usd(view.limits.minCashReserveUsd), 'READ ONLY'));
      nodes.push(valueRow('PERSISTENCE', 'CONFIGURED AT STARTUP — THIS PHASE HAS NO SETTINGS WRITES', null));
    } else {
      nodes.push(valueRow('RISK LIMITS', null, 'UNAVAILABLE'));
    }
    riskPanel.replaceChildren(...nodes);
  }

  function renderParams(view) {
    if (!paramsPanel) return;
    const nodes = [];
    if (view && view.monitoring) {
      nodes.push(valueRow('MONITORING', view.monitoring.enabled ? 'ENABLED' : 'DISABLED', 'READ ONLY'));
      nodes.push(valueRow('MAX POSITIONS PER MONITOR CYCLE', view.monitoring.maxPositionsPerCycle === null ? '—' : String(view.monitoring.maxPositionsPerCycle), 'READ ONLY'));
      nodes.push(valueRow('TAKE-PROFIT TARGET INDEX', view.monitoring.takeProfitTargetIndex === null ? '—' : String(view.monitoring.takeProfitTargetIndex), 'READ ONLY'));
      nodes.push(valueRow('TRUSTED PRICE MAX AGE', mS(view.priceMaxAgeMs), 'READ ONLY'));
      nodes.push(valueRow('OUTCOME CHECKPOINTS', view.outcomeCheckpointsMinutes.length
        ? view.outcomeCheckpointsMinutes.map((minutes) => minutes + 'M').join(' · ')
        : null, 'READ ONLY'));
    } else {
      nodes.push(valueRow('TRADING PARAMETERS', null, 'UNAVAILABLE'));
    }
    paramsPanel.replaceChildren(...nodes);
  }

  function renderProviders(view) {
    if (!providersPanel) return;
    const nodes = [];
    if (view && view.marketProviders) {
      nodes.push(valueRow('DEXSCREENER', configuredLabel(view.marketProviders.dexscreener)));
      nodes.push(valueRow('HELIUS', configuredLabel(view.marketProviders.helius)));
    } else {
      nodes.push(valueRow('MARKET PROVIDERS', null, 'UNAVAILABLE'));
    }
    if (view && view.provider) {
      nodes.push(valueRow('DECISION PROVIDER', view.provider.name || null, view.provider.model ? 'MODEL ' + view.provider.model : null));
    } else {
      nodes.push(valueRow('DECISION PROVIDER', null, 'UNAVAILABLE'));
    }
    // Secrets are never displayed: this is the whole statement the page makes about them.
    nodes.push(valueRow('SECRETS', 'NEVER DISPLAYED — MANAGED SERVER-SIDE', null));
    providersPanel.replaceChildren(...nodes);
  }

  function renderControl(view) {
    if (!controlPanel) return;
    const nodes = [];
    if (view) {
      nodes.push(valueRow('KILL SWITCH', view.killSwitch ? 'ENGAGED' : 'RELEASED',
        view.killSwitch ? (view.killSwitchReason || 'THE RISK ENGINE REFUSES NEW EXPOSURE') : 'RISK-GATED SEPARATE FROM THE OPERATIONAL STATE'));
      nodes.push(valueRow('OPERATOR CONTROL', configuredLabel(view.operatorControlEnabled)));
      nodes.push(valueRow('SYSTEM MODE', view.systemMode, view.paperTradingOnly ? 'PAPER TRADING ONLY' : null));
      nodes.push(valueRow('VERSION', view.versionValue ? 'V' + view.versionValue : '—', view.versionPhase === null ? null : 'PHASE ' + view.versionPhase));
      nodes.push(valueRow('CONFIGURATION VALIDATION', 'VALIDATED AT STARTUP — THE SERVER BOOTED WITH A VALID CONFIG', null));
    } else {
      nodes.push(valueRow('CONTROL SURFACE', null, 'UNAVAILABLE'));
    }
    controlPanel.replaceChildren(...nodes);
  }

  // ------------------------------------------------------------------
  // The operational ON/OFF control (identical semantics to home)
  // ------------------------------------------------------------------

  function isOn() {
    return Boolean(power && power.confirmedMode === 'ON');
  }

  function isBusy() {
    return Boolean(power && (power.phase === 'saving' || power.phase === 'loading'));
  }

  function powerFailureMessage(result) {
    if (result && result.error && result.error.message) return result.error.message;
    return 'THE CHANGE WAS NOT SAVED — RETRY';
  }

  function renderPower(failed) {
    if (!settingsPowerBtn || !settingsPowerNote || !settingsPowerAuthForm) return;
    const on = isOn();
    // The button follows the power state machine: the confirmed mode, then the server's answer
    // after a change, and only the snapshot when no state has been confirmed yet.
    settingsPowerBtn.textContent = power && power.confirmedMode
      ? (on ? 'ON' : 'OFF')
      : orDash(operationalText(settings && settings.data));
    settingsPowerBtn.classList.toggle('is-on', on);
    settingsPowerBtn.setAttribute('aria-pressed', String(on));
    settingsPowerBtn.setAttribute('aria-busy', String(Boolean(power && power.phase === 'saving')));
    settingsPowerBtn.disabled = isBusy() || !(settings && settings.phase === 'idle' && settings.data
      && (settings.data.operationalMode === 'ON' || settings.data.operationalMode === 'OFF'));
    settingsPowerNote.textContent = power && power.message ? power.message
      : (isBusy() ? (power && power.phase === 'saving' ? 'SAVING…' : 'CHECKING SYSTEM STATE…')
        : (on ? 'SYSTEM ON — PAPER ONLY, LIVE DISABLED' : 'SYSTEM OFF — NO NEW SCANS OR PAPER ENTRIES'));
    settingsPowerNote.classList.toggle('is-error', Boolean(failed || (power && (power.phase === 'error' || power.phase === 'unauthorized'))));
    settingsPowerAuthForm.hidden = !(power && power.needsAuth);
  }

  function render() {
    if (!settingsNote || !settingsRefresh || !headerCount || !riskPanel || !paramsPanel
      || !providersPanel || !controlPanel || !settingsPowerBtn) return;

    const view = settings ? settings.data : null;
    const failed = Boolean(settings && settings.phase === 'error');
    const loading = !settings || settings.phase === 'loading';

    settingsNote.textContent = failed && settings.message ? settings.message
      : (loading ? NOTES.loading
        : (!settings.loaded || !view
          ? NOTES.loading
          : (view.operationalMode === 'ON'
            ? 'PAPER · SIMULATED — LIVE TRADING DISABLED'
            : (view.operationalMode === 'OFF'
              ? 'SYSTEM OFF — STORED CONFIGURATION BELOW IS READ ONLY'
              : 'OPERATIONAL STATE NOT VERIFIED — CONFIGURATION SHOWN READ ONLY'))));
    settingsNote.classList.toggle('is-error', failed);
    settingsRefresh.disabled = loading;
    settingsRefresh.setAttribute('aria-busy', String(loading));

    headerCount.textContent = !view ? '—'
      : (view.liveTradingEnabled === false ? 'PAPER ONLY · LIVE DISABLED' : '—');

    renderRisk(view);
    renderParams(view);
    renderProviders(view);
    renderControl(view);
    renderPower(failed);
  }

  // ------------------------------------------------------------------
  // Reading the verified snapshot (four public GETs, nothing else)
  // ------------------------------------------------------------------

  function snapshotError(result, fallback) {
    if (result && result.error && result.error.message) return result.error.message;
    return fallback || NOTES.failed;
  }

  /** Reads the snapshot only from responses the backend actually sent. */
  async function load() {
    dispatchSettings({ type: 'SETTINGS_LOAD_START' });

    const [status, mode, version, market] = await Promise.all([
      api.getIntelligenceStatus(),
      api.getSystemMode(),
      api.getVersion(),
      api.getMarketStatus()
    ]);

    if (!status.ok || !mode.ok) {
      dispatchSettings({
        type: 'SETTINGS_LOAD_FAILED',
        error: (status.error && status.error.code) || (mode.error && mode.error.code),
        message: !status.ok ? snapshotError(status) : snapshotError(mode, 'THE OPERATIONAL STATE COULD NOT BE READ — RETRY')
      });
      return;
    }

    const reportedMode = mode.data && mode.data.mode;
    if ((reportedMode !== 'ON' && reportedMode !== 'OFF')
      || mode.data.verified !== true || mode.data.available !== true) {
      dispatchPower({ type: 'LOAD_FAILED', message: 'THE BACKEND RETURNED AN UNVERIFIED SYSTEM STATE.', needsAuth: false });
      dispatchSettings({ type: 'SETTINGS_INVALID_PAYLOAD' });
      return;
    }

    const view = api.settingsViewFrom({
      mode: mode.data,
      intelligence: status.data,
      version: version.ok ? version.data : null,
      market: market.ok ? market.data : null
    });
    if (view === null) {
      // A 200 with an unexpected body is not "default settings": it is an unreadable response.
      dispatchSettings({ type: 'SETTINGS_INVALID_PAYLOAD' });
      return;
    }
    // The same system/mode answer feeds the power state machine; no second read is needed.
    dispatchPower({ type: 'LOAD_OK', mode: mode.data.mode });
    dispatchSettings({ type: 'SETTINGS_LOAD_OK', data: view });
  }

  function dispatchSettings(event) {
    settings = api.settingsReducer(settings, event);
    render();
  }

  function dispatchPower(event) {
    power = api.powerReducer(power, event);
    render();
  }

  // ------------------------------------------------------------------
  // The single supported write: the operational state change
  // ------------------------------------------------------------------

  async function toggle() {
    if (isBusy()) return;
    const target = isOn() ? 'OFF' : 'ON';
    dispatchPower({ type: 'TOGGLE_REQUESTED', target });
    const result = await api.setSystemMode(target);
    if (result.ok) {
      const mode = result.data && result.data.mode;
      if ((mode !== 'ON' && mode !== 'OFF') || mode !== target
        || result.data.verified !== true || result.data.available !== true || result.data.persisted !== true) {
        dispatchPower({ type: 'SAVE_FAILED', message: 'THE BACKEND RETURNED AN UNVERIFIED OR INCONSISTENT SYSTEM STATE.', needsAuth: false });
        return;
      }
      // The displayed state changes only when the backend confirms the requested transition.
      dispatchPower({ type: 'SAVE_OK', mode });
      return;
    }
    const needsAuth = api.isAuthError(result);
    if (needsAuth) api.clearAuth();
    dispatchPower({ type: 'SAVE_FAILED', message: powerFailureMessage(result), needsAuth });
  }

  if (!api) {
    // The client did not load: say so rather than render configured-looking values.
    render();
    if (settingsRefresh) settingsRefresh.disabled = true;
    if (settingsPowerBtn) settingsPowerBtn.disabled = true;
    return;
  }

  if (settingsRefresh) {
    // A refresh re-reads the snapshot. It never writes a setting or starts any work.
    settingsRefresh.addEventListener('click', () => { load(); });
  }
  if (settingsPowerBtn) {
    settingsPowerBtn.addEventListener('click', () => { toggle(); });
  }
  if (settingsPowerAuthForm) {
    settingsPowerAuthForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const typed = settingsPowerAuthToken.value;
      if (!typed) return;
      // The typed credential is used for this request only and is never retained.
      settingsPowerAuthToken.value = '';
      settingsPowerAuthToken.disabled = true;
      const result = await api.login(typed);
      settingsPowerAuthToken.disabled = false;

      if (result.ok) {
        dispatchPower({ type: 'DISMISS' });
        await load();
        return;
      }
      dispatchPower({ type: 'SAVE_FAILED', message: powerFailureMessage(result), needsAuth: true });
    });
  }

  render();
  load();
})();
