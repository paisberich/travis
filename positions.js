/* ============================================================
   TRAVIS SCOTT — POSITIONS page behavior (positions.js)
   Depends on: mock-data.js, app.js, api-client.js

   Every card on this page comes from the backend's persisted
   paper-trading positions (`GET /api/paper/positions`), and every figure
   on a card is a value the backend stored. Nothing is recomputed here,
   an absent value is rendered as "—" rather than as zero, simulated P&L
   is always labelled as paper money, and a mock position is never
   substituted when the backend cannot be read.

   The page is read-only: loading or refreshing it starts no scan,
   evaluates no token, opens no position, closes no position and contacts
   no decision provider.
============================================================ */

(function () {
  'use strict';

  const api = window.TS_API;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const positionsList = document.getElementById('positionsList');
  const emptyState = document.getElementById('emptyState');
  const headerCount = document.getElementById('headerCount');
  const positionsNote = document.getElementById('positionsNote');
  const positionsGeneration = document.getElementById('positionsGeneration');
  const positionsRefresh = document.getElementById('positionsRefresh');

  const NOTES = {
    loading: 'LOADING PAPER POSITIONS…',
    empty: 'NO PAPER POSITIONS YET',
    unavailable: 'POSITION RECORDS UNAVAILABLE — THE API CLIENT DID NOT LOAD',
    failed: 'THE PAPER POSITIONS COULD NOT BE READ — RETRY'
  };

  // Null only when the API client itself did not load, so the page can never present a
  // stored-looking position list without a client to read the backend with.
  let state = api ? api.initialPositionsState() : null;
  // The raw mode the backend confirmed, used to say whether new positions can be opened at all.
  let operationalMode = null;

  function el(tagName, className, text) {
    const node = document.createElement(tagName);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  /** An absent value is a dash, never a zero. */
  function orDash(value) {
    return value === null || value === undefined || value === '' ? '—' : value;
  }

  function metric(label, value) {
    const cell = el('div', 'position-metric');
    cell.appendChild(el('p', 'position-metric-label', label));
    const formatted = orDash(value);
    const valueNode = el('p', 'position-metric-value', formatted);
    if (formatted === '—') valueNode.classList.add('is-neutral');
    cell.appendChild(valueNode);
    return cell;
  }

  function block(label, value, { negative = false, positive = false, muted = false } = {}) {
    const wrap = el('div', 'pnl-block');
    wrap.appendChild(el('span', 'pnl-label', label));
    const amount = el('span', 'pnl-value' + (muted ? ' is-muted' : ''), positive && typeof value === 'string' ? '+' + value : orDash(value));
    if (negative) amount.classList.add('is-negative');
    else if (positive) amount.classList.add('is-positive');
    else if (muted || value === null || value === '—') amount.classList.add('is-neutral');
    wrap.appendChild(amount);
    return wrap;
  }

  function pnlClassOptions(value) {
    return {
      negative: Number.isFinite(value) && value < 0,
      positive: Number.isFinite(value) && value > 0,
      muted: !Number.isFinite(value) || value === 0
    };
  }

  /**
   * The recorded price series of the position, or an explicit explanation of why there is none.
   * A chart is only drawn from checkpoints the backend actually recorded.
   */
  function buildChart(row) {
    const wrap = el('div', 'position-chart-wrap');
    const points = row.series && Array.isArray(row.series.points) ? row.series.points : [];

    if (!row.series || !row.series.ok) {
      wrap.appendChild(el('p', 'position-chart-note', 'PRICE HISTORY UNAVAILABLE — THE RECORDED CHECKPOINTS COULD NOT BE READ.'));
      return wrap;
    }
    if (points.length < 2) {
      wrap.appendChild(el('p', 'position-chart-note', 'NO RECORDED PRICE HISTORY YET — NO CHECKPOINT OBSERVATION IS STORED FOR THIS POSITION.'));
      return wrap;
    }

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Recorded paper price checkpoints; segments are green for rises, red for falls, and gray when unchanged');
    wrap.appendChild(svg);
    TS.buildLineChart(svg, points.map((point) => point.priceUsd), { width: 400, height: 80, gridLines: 2 });

    const labels = el('div', 'position-chart-labels');
    labels.appendChild(el('span', null, points[0].label));
    labels.appendChild(el('span', null, points.length + ' RECORDED CHECKPOINTS'));
    labels.appendChild(el('span', null, points[points.length - 1].label));
    wrap.appendChild(labels);

    return wrap;
  }

  function buildFacts(row) {
    const facts = [];
    if (row.openedAt) facts.push('OPENED ' + api.formatRecordedAt(row.openedAt));
    if (row.closedAt) facts.push('CLOSED ' + api.formatRecordedAt(row.closedAt));
    if (row.updatedAt) facts.push('LAST UPDATE ' + api.formatRecordedAt(row.updatedAt));
    if (row.stopPrice !== null) facts.push('STOP ' + api.formatPrice(row.stopPrice));
    if (row.targets.length) facts.push('TARGETS ' + row.targets.map((target) => api.formatPrice(target)).join(', '));
    facts.push('POSITION #' + row.positionId);
    return el('p', 'position-facts', facts.join(' · '));
  }

  /** One card, built only from the mapped backend record. */
  function buildPositionCard(row) {
    const card = el('article', 'position');
    card.setAttribute('data-position-id', String(row.positionId));
    card.setAttribute('data-status', row.status || 'unknown');

    // Identity: the stored symbol when the record has one, otherwise the mint it stores.
    const top = el('div', 'position-top');
    const headline = el('span', 'position-symbol', row.symbol || api.shortMint(row.mint) || 'UNKNOWN TOKEN');
    if (row.mint) headline.setAttribute('title', row.mint);
    top.appendChild(headline);
    top.appendChild(el('span', 'position-network', 'PAPER · SIMULATED'));
    card.appendChild(top);

    if (row.mint) card.appendChild(el('p', 'position-mint', row.mint));

    const metrics = el('div', 'position-metrics');
    metrics.appendChild(metric('ENTRY PRICE', api.formatPrice(row.entryPrice)));
    metrics.appendChild(metric('QUANTITY', api.formatQuantity(row.quantity)));
    // `size_usd` is the committed notional the backend stored for this position.
    metrics.appendChild(metric(row.isOpen ? 'EXPOSURE (USD)' : 'SIZE (USD)', api.formatUsd(row.sizeUsd)));
    metrics.appendChild(metric(
      row.isOpen ? 'MARKED PRICE' : 'EXIT PRICE',
      api.formatPrice(row.isOpen ? row.currentPrice : row.exitPrice)
    ));
    card.appendChild(metrics);

    // The backend's own P&L figure, always labelled as paper money.
    const pnlRow = el('div', 'pnl-row');
    if (row.isOpen) {
      pnlRow.appendChild(block('UNREALIZED P&L · PAPER', api.formatUsd(row.unrealizedPnlUsd), pnlClassOptions(row.unrealizedPnlUsd)));
      pnlRow.appendChild(block('ENTRY FEE · PAPER', api.formatUsd(row.entryFeeUsd)));
    } else {
      pnlRow.appendChild(block('REALIZED P&L · PAPER', api.formatUsd(row.realizedPnlUsd), pnlClassOptions(row.realizedPnlUsd)));
      pnlRow.appendChild(block('EXIT REASON', row.exitReason ? row.exitReason.toUpperCase() : null, { muted: true }));
    }
    card.appendChild(pnlRow);

    card.appendChild(buildFacts(row));
    card.appendChild(buildChart(row));

    const statusRow = el('div', 'position-status-row');
    statusRow.appendChild(el('span', 'position-status-label', 'STATUS'));
    const statusValue = el('span', 'position-status-value');
    const dot = el('span', 'status-dot');
    // A steady dot for an open position: `is-live` would imply live activity.
    if (row.isOpen) dot.classList.add('is-on');
    statusValue.appendChild(dot);
    statusValue.appendChild(el('span', null, row.statusLabel));
    statusRow.appendChild(statusValue);
    card.appendChild(statusRow);

    return card;
  }

  /**
   * Whether new positions can be opened right now. Stored records must never look like work in
   * progress, so the page says plainly that OFF and an unverified state open nothing.
   */
  function generationText() {
    if (operationalMode === 'ON') {
      return 'SYSTEM ON — A POSITION IS RECORDED ONLY WHEN AN EVALUATION PASSES THE RISK GATE.';
    }
    if (operationalMode === 'OFF') {
      return 'SYSTEM OFF — NO NEW POSITIONS CAN BE OPENED. THE POSITIONS BELOW ARE STORED RECORDS.';
    }
    return 'OPERATIONAL STATE NOT VERIFIED — NO NEW POSITIONS CAN BE OPENED.';
  }

  function noteText() {
    if (!state) return NOTES.unavailable;
    if (state.phase === 'error') return state.message;
    if (state.phase === 'loading') return NOTES.loading;
    if (!state.rows.length) return NOTES.empty;
    const open = state.rows.filter((row) => row.isOpen).length;
    const closed = state.rows.length - open;
    return open + ' OPEN · ' + closed + ' CLOSED · READ FROM THE TRYN BACKEND';
  }

  function render() {
    if (!positionsList || !emptyState || !headerCount || !positionsNote
      || !positionsGeneration || !positionsRefresh) return;

    const rows = state ? state.rows : [];
    const failed = Boolean(state && state.phase === 'error');
    const loading = !state || state.phase === 'loading';

    positionsNote.textContent = noteText();
    positionsNote.classList.toggle('is-error', failed);
    positionsGeneration.textContent = generationText();
    positionsRefresh.disabled = loading;
    positionsRefresh.setAttribute('aria-busy', String(Boolean(state && state.phase === 'loading')));

    const nodes = [];
    let open = 0;
    let closed = 0;
    let group = null;
    for (const row of rows) {
      const key = row.isOpen ? 'open' : 'closed';
      if (key !== group) {
        nodes.push(el('p', 'positions-group', row.isOpen ? 'OPEN · SIMULATED' : 'CLOSED · SIMULATED'));
        group = key;
      }
      nodes.push(buildPositionCard(row));
      if (row.isOpen) open += 1; else closed += 1;
    }
    positionsList.replaceChildren(...nodes);

    // A successful read that found nothing shows the empty state; a failure never does.
    emptyState.classList.toggle('is-visible', Boolean(state && state.loaded && !failed && rows.length === 0));
    headerCount.textContent = !state || state.phase === 'loading'
      ? '—'
      : (rows.length ? open + ' OPEN · ' + closed + ' CLOSED' : 'NO PAPER POSITIONS');
  }

  /** Recorded checkpoint prices for every rendered position. A failure degrades that one chart. */
  async function loadSeries(rows) {
    const entries = await Promise.all(rows.map(async (row) => {
      const result = await api.getPositionOutcomes(row.positionId);
      if (!result.ok) return [row.positionId, { ok: false, points: [] }];
      const outcomes = result.data && Array.isArray(result.data.outcomes) ? result.data.outcomes : [];
      return [row.positionId, { ok: true, points: api.positionPriceSeries(row, outcomes) }];
    }));
    return new Map(entries);
  }

  function dispatch(event) {
    state = api.positionsReducer(state, event);
    render();
  }

  async function load() {
    dispatch({ type: 'POSITIONS_LOAD_START' });
    const result = await api.getPaperPositions();
    if (!result.ok) {
      dispatch({
        type: 'POSITIONS_LOAD_FAILED',
        error: result.error ? result.error.code : 'http_' + result.status,
        message: result.error && result.error.message ? result.error.message : NOTES.failed
      });
      return;
    }
    const rows = api.positionRowsFrom(result.data);
    if (rows === null) {
      // A 200 with an unexpected body is not "no positions": it is an unreadable response.
      dispatch({ type: 'POSITIONS_INVALID_PAYLOAD' });
      return;
    }
    const series = await loadSeries(rows);
    dispatch({ type: 'POSITIONS_LOAD_OK', rows: api.withOutcomeSeries(rows, series) });
  }

  async function loadMode() {
    const result = await api.getSystemMode();
    // The generation note follows the mode the server actually reported, never a local guess.
    operationalMode = result.ok && result.data && typeof result.data.mode === 'string' ? result.data.mode : null;
    render();
  }

  if (!api) {
    // The client did not load: say so rather than show an empty or fabricated position list.
    render();
    if (positionsRefresh) positionsRefresh.disabled = true;
    return;
  }

  if (positionsRefresh) {
    // A refresh re-reads the persisted positions. It never opens, closes or marks a position.
    positionsRefresh.addEventListener('click', () => { load(); });
  }

  render();
  loadMode();
  load();
})();
