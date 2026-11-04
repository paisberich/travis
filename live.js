/* ============================================================
   TRAVIS SCOTT — LIVE page behavior (live.js)
   Depends on: api-client.js

   This page reads only existing backend routes. No scanner is started by a page view, and no
   price/volume history or activity is invented when the backend has no recorded series.
============================================================ */

(function () {
  'use strict';

  const api = window.TS_API;
  const elements = {
    backendDot: document.getElementById('backendDot'),
    backendStatus: document.getElementById('backendStatus'),
    readinessStatus: document.getElementById('readinessStatus'),
    scannerStatus: document.getElementById('scannerStatus'),
    scanTimestamp: document.getElementById('scanTimestamp'),
    scannerNote: document.getElementById('scannerNote'),
    marketProvider: document.getElementById('marketProvider'),
    autonomyStatus: document.getElementById('autonomyStatus'),
    telegramStatus: document.getElementById('telegramStatus'),
    historyNote: document.getElementById('historyNote'),
    volumeNote: document.getElementById('volumeNote'),
    analysisNote: document.getElementById('analysisNote'),
    analysisPanel: document.getElementById('analysisPanel'),
    activityNote: document.getElementById('activityNote'),
    logPanel: document.getElementById('logPanel')
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function stateLabel(value) {
    return typeof value === 'string' && value ? value.toUpperCase().replaceAll('_', ' ') : 'UNVERIFIED';
  }

  function renderActivity(entries) {
    elements.logPanel.replaceChildren();
    if (!entries.length) {
      elements.activityNote.textContent = 'NO PERSISTED PAPER ACTIVITY';
      return;
    }
    elements.activityNote.textContent = entries.length + ' PERSISTED PAPER JOURNAL ENTRIES';
    entries.forEach((entry) => {
      const row = el('div', 'log-row');
      row.appendChild(el('span', 'log-time', api.formatRecordedAt(entry.createdAt) || 'TIME UNAVAILABLE'));
      row.appendChild(el('span', 'log-event', entry.summary || stateLabel(entry.stage)));
      elements.logPanel.appendChild(row);
    });
  }

  function renderDecisions(payload) {
    const rows = api.signalRowsFrom(payload);
    elements.analysisPanel.replaceChildren();
    if (rows === null) {
      elements.analysisNote.textContent = 'DECISIONS UNAVAILABLE — RESPONSE FORMAT NOT RECOGNIZED';
      return;
    }
    if (!rows.length) {
      elements.analysisNote.textContent = 'NO PERSISTED DECISIONS';
      return;
    }
    elements.analysisNote.textContent = rows.length + ' PERSISTED DECISIONS';
    rows.forEach((record) => {
      const row = el('div', 'analysis-row');
      row.appendChild(el('span', 'analysis-name', api.shortMint(record.mint) || 'UNKNOWN TOKEN'));
      const classification = typeof record.classification === 'string' ? record.classification.toLowerCase() : '';
      const decision = el('span', 'analysis-check', record.classification || 'NO DECISION');
      if (classification === 'buy' || classification === 'sell') decision.classList.add('is-' + classification);
      row.appendChild(decision);
      elements.analysisPanel.appendChild(row);
    });
  }

  async function load() {
    if (!api) {
      elements.backendStatus.textContent = 'API CLIENT UNAVAILABLE';
      elements.readinessStatus.textContent = 'READINESS UNVERIFIED';
      elements.scannerStatus.textContent = 'UNAVAILABLE';
      elements.scannerNote.textContent = 'BACKEND STATUS UNAVAILABLE';
      elements.marketProvider.textContent = 'UNVERIFIED';
      elements.autonomyStatus.textContent = 'UNVERIFIED';
      elements.telegramStatus.textContent = 'UNVERIFIED';
      elements.analysisNote.textContent = 'DECISIONS UNAVAILABLE — API CLIENT DID NOT LOAD';
      elements.activityNote.textContent = 'PAPER ACTIVITY UNAVAILABLE — API CLIENT DID NOT LOAD';
      elements.logPanel.replaceChildren();
      return;
    }

    const requests = await Promise.allSettled([
      api.getHealth(), api.getReadiness(), api.getSystemStatus(), api.getMarketStatus(),
      api.getIntelligenceStatus(), api.getLatestScan(), api.getIntelligenceRecords(10), api.getPaperJournal(10)
    ]);
    const result = (index) => requests[index].status === 'fulfilled'
      ? requests[index].value
      : { ok: false, status: 0, data: null, error: requests[index].reason };
    const [health, readiness, status, market, intelligence, scan, decisions, journal] = requests.map((_, index) => result(index));

    const backendReachable = health.ok && health.data && health.data.status === 'ok';
    elements.backendStatus.textContent = backendReachable ? 'BACKEND REACHABLE' : 'BACKEND UNAVAILABLE';
    elements.backendDot.classList.toggle('is-on', Boolean(backendReachable));
    const ready = readiness.data && readiness.data.ready;
    elements.readinessStatus.textContent = ready === true ? 'READY'
      : ready === false ? 'NOT READY' : (readiness.ok ? 'NOT READY' : 'READINESS UNAVAILABLE');

    const marketStatus = market.ok && market.data ? market.data : null;
    const providers = marketStatus && marketStatus.providers;
    const hasConfiguredProvider = providers && (providers.dexscreener === true || providers.helius === true);
    elements.marketProvider.textContent = !marketStatus ? 'STATUS UNAVAILABLE'
      : marketStatus.status === 'not-configured' || !hasConfiguredProvider ? 'NOT CONFIGURED'
        : marketStatus.status === 'configured' ? 'CONFIGURED · NOT PROBED' : 'UNVERIFIED';
    const autonomy = status.ok && status.data ? status.data.autonomy : null;
    elements.autonomyStatus.textContent = autonomy && autonomy.enabled === true
      ? (autonomy.running === true ? 'ACTIVE' : 'ENABLED · NOT RUNNING')
      : autonomy && autonomy.enabled === false ? 'DISABLED' : 'UNVERIFIED';
    const telegram = status.ok && status.data ? status.data.telegram : null;
    elements.telegramStatus.textContent = telegram && telegram.status === 'disabled'
      ? 'DISABLED' : telegram && telegram.status === 'configured'
        ? 'CONFIGURED · NOT VERIFIED' : telegram && telegram.status === 'unconfigured'
          ? 'NOT CONFIGURED' : 'UNVERIFIED';

    const mode = status.ok && status.data ? status.data.operational : null;
    const modeIsVerified = mode === 'ON' || mode === 'OFF';
    if (mode === 'ON' && autonomy?.enabled === true && autonomy.running === true) {
      elements.scannerStatus.textContent = 'ACTIVE';
      elements.scannerNote.textContent = 'AUTONOMY IS RUNNING; THIS PAGE DOES NOT START SCANS.';
    } else if (mode === 'ON' && autonomy?.enabled === true) {
      elements.scannerStatus.textContent = 'NOT RUNNING';
      elements.scannerNote.textContent = 'OPERATIONAL ON; SCHEDULER IS ENABLED BUT NOT RUNNING.';
    } else if (mode === 'OFF') {
      elements.scannerStatus.textContent = 'IDLE';
      elements.scannerNote.textContent = 'OPERATIONAL STATE IS OFF; NEW SCANS ARE BLOCKED.';
    } else {
      elements.scannerStatus.textContent = 'UNVERIFIED';
      elements.scannerNote.textContent = 'SCANNER STATE CANNOT BE VERIFIED.';
    }

    if (scan.ok && scan.data && typeof scan.data.scannedAt === 'string') {
      elements.scanTimestamp.textContent = api.formatRecordedAt(scan.data.scannedAt) || 'SCAN TIME UNAVAILABLE';
    } else if (scan.status === 404) {
      elements.scanTimestamp.textContent = 'NO SCAN RECORDED';
    } else {
      elements.scanTimestamp.textContent = 'SCAN HISTORY UNAVAILABLE';
    }

    elements.historyNote.textContent = 'NO PERSISTED PRICE HISTORY SERIES IS AVAILABLE';
    elements.volumeNote.textContent = 'NO PERSISTED VOLUME HISTORY SERIES IS AVAILABLE';

    if (modeIsVerified && mode === 'ON' && autonomy?.enabled === true && autonomy.running === true) {
      elements.scannerStatus.textContent = 'SCHEDULER RUNNING';
      elements.scannerNote.textContent = 'AUTONOMY SCHEDULER IS RUNNING; SCAN ACTIVITY IS SHOWN ONLY WHEN A SCAN RECORD EXISTS.';
    }

    if (intelligence.ok && intelligence.data && intelligence.data.riskState) {
      const risk = intelligence.data.riskState;
      if (risk.stateVerified !== true || risk.persistenceAvailable !== true) {
        elements.scannerNote.textContent += ' RISK STATE UNVERIFIED.';
      }
    }
    renderDecisions(decisions.ok ? decisions.data : null);
    if (decisions.ok && api.signalRowsFrom(decisions.data) === null) {
      elements.analysisNote.textContent = 'DECISIONS UNAVAILABLE — RESPONSE FORMAT NOT RECOGNIZED';
    } else if (!decisions.ok) {
      elements.analysisNote.textContent = 'DECISIONS UNAVAILABLE';
    }
    if (journal.ok && Array.isArray(journal.data?.entries)) {
      renderActivity(journal.data.entries);
    } else {
      elements.activityNote.textContent = 'PAPER JOURNAL UNAVAILABLE';
      elements.logPanel.replaceChildren();
    }
  }

  load().catch(() => {
    elements.backendStatus.textContent = 'BACKEND STATUS UNAVAILABLE';
    elements.readinessStatus.textContent = 'READINESS UNAVAILABLE';
    elements.scannerStatus.textContent = 'UNVERIFIED';
    elements.scannerNote.textContent = 'SYSTEM STATUS COULD NOT BE READ';
    elements.marketProvider.textContent = 'STATUS UNAVAILABLE';
    elements.autonomyStatus.textContent = 'UNVERIFIED';
    elements.telegramStatus.textContent = 'UNVERIFIED';
    elements.historyNote.textContent = 'PRICE HISTORY UNAVAILABLE';
    elements.volumeNote.textContent = 'VOLUME HISTORY UNAVAILABLE';
    elements.analysisNote.textContent = 'DECISIONS UNAVAILABLE';
    elements.analysisPanel.replaceChildren();
    elements.activityNote.textContent = 'PAPER JOURNAL UNAVAILABLE';
    elements.logPanel.replaceChildren();
  });
})();
