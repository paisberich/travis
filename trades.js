/* ============================================================
   TRAVIS SCOTT — PAPER TRADES page behavior (trades.js)
   Depends on: app.js, api-client.js

   Every card on this page is one event of the backend's persisted
   paper-trading journal (`GET /api/paper/journal`), and every figure
   on a card is a value the backend stored — in the journal row or in
   the payload that stage appended with it. Nothing is recomputed or
   aggregated here: an entry and an exit are shown as the separate
   events the journal records them as, an absent value renders as
   "—" rather than as zero, and no win rate or performance figure is
   claimed anywhere because the journal does not store one.

   `GET /api/trades` is a backend placeholder; this page must never
   read it as if it were history.

   The page is read-only: loading or refreshing it starts no scan,
   evaluates nothing, opens or closes no position, writes no journal
   entry, touches no wallet and signs nothing.
============================================================ */

(function () {
  'use strict';

  const api = window.TS_API;

  const tradesList = document.getElementById('tradesList');
  const emptyState = document.getElementById('emptyState');
  const headerCount = document.getElementById('headerCount');
  const tradesNote = document.getElementById('tradesNote');
  const tradesGeneration = document.getElementById('tradesGeneration');
  const tradesRefresh = document.getElementById('tradesRefresh');

  const NOTES = {
    loading: 'LOADING PAPER TRADE RECORDS…',
    empty: 'NO PAPER TRADE RECORDS YET',
    unavailable: 'TRADE RECORDS UNAVAILABLE — THE API CLIENT DID NOT LOAD',
    failed: 'THE PAPER TRADE RECORDS COULD NOT BE READ — RETRY'
  };

  // Null only when the API client itself did not load, so the page can never present a
  // stored-looking trade list without a client to read the backend with.
  let state = api ? api.initialTradesState() : null;
  // The raw mode the backend confirmed, used to say whether new events can be recorded at all.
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

  function metric(label, value, className = '') {
    const cell = el('div', 'position-metric');
    cell.appendChild(el('p', 'position-metric-label', label));
    cell.appendChild(el('p', 'position-metric-value' + (className ? ' ' + className : ''), orDash(value)));
    return cell;
  }

  function pnlClassOptions(value) {
    return {
      negative: Number.isFinite(value) && value < 0,
      positive: Number.isFinite(value) && value > 0,
      muted: !Number.isFinite(value) || value === 0
    };
  }

  function block(label, value, { negative = false, positive = false, muted = false } = {}) {
    const wrap = el('div', 'pnl-block');
    wrap.appendChild(el('span', 'pnl-label', label));
    const amount = el('span', 'pnl-value' + (muted ? ' is-muted' : ''), positive && typeof value === 'string' && value !== '—' ? '+' + value : orDash(value));
    if (negative) amount.classList.add('is-negative');
    else if (positive) amount.classList.add('is-positive');
    else if (muted) amount.classList.add('is-neutral');
    wrap.appendChild(amount);
    return wrap;
  }

  function buildFacts(row) {
    const facts = [];
    facts.push('EVENT #' + row.eventId);
    if (row.positionId !== null) facts.push('POSITION #' + row.positionId);
    if (row.recordedAt) facts.push('RECORDED ' + api.formatRecordedAt(row.recordedAt));
    return el('p', 'position-facts', facts.join(' · '));
  }

  /** One event card, built only from the mapped backend record. */
  function buildTradeCard(row) {
    const card = el('article', 'trade');
    card.setAttribute('data-event-id', String(row.eventId));
    card.setAttribute('data-stage', row.stage || 'unknown');

    const head = el('div', 'trade-head');
    // Identity: the stored symbol when the payload carries one, otherwise the mint it stores.
    const token = el('span', 'trade-token',
      row.symbol || api.shortMint(row.mint) || 'TRYN SYSTEM EVENT');
    if (row.mint) token.setAttribute('title', row.mint);
    head.appendChild(token);
    // The stored stage verbatim, uppercased: the actual recorded event, never a friendly rewrite.
    const eventBadge = el('span', 'trade-stage', row.event);
    const eventSide = String(row.side || '').toLowerCase();
    if (eventSide === 'buy' || eventSide === 'sell') eventBadge.classList.add('is-' + eventSide);
    head.appendChild(eventBadge);
    card.appendChild(head);

    if (row.mint) card.appendChild(el('p', 'trade-mint', row.mint));

    // Only where the stored payload actually carries figures.
    if (row.side || row.priceUsd !== null || row.notionalUsd !== null) {
      const metrics = el('div', 'position-metrics');
      if (row.side) {
        const side = String(row.side).toUpperCase();
        const sideClass = side === 'BUY' || side === 'SELL' ? 'trade-side is-' + side.toLowerCase() : '';
        metrics.appendChild(metric('SIMULATED SIDE', side, sideClass));
      }
      metrics.appendChild(metric('FILL PRICE', api.formatPrice(row.priceUsd)));
      metrics.appendChild(metric('QUANTITY', api.formatQuantity(row.quantity)));
      metrics.appendChild(metric('NOTIONAL (USD)', api.formatUsd(row.notionalUsd)));
      card.appendChild(metrics);
    }

    if (row.entryFeeUsd !== null || row.realizedPnlUsd !== null) {
      const pnlRow = el('div', 'pnl-row');
      // A stored fee (including a stored zero) is shown on the event that recorded it.
      if (row.entryFeeUsd !== null) pnlRow.appendChild(block('FEE · PAPER', api.formatUsd(row.entryFeeUsd)));
      // Realized P&L exists only on a stored closure event, and it is never summed anywhere.
      if (row.realizedPnlUsd !== null) {
        pnlRow.appendChild(block('REALIZED P&L · PAPER', api.formatUsd(row.realizedPnlUsd), pnlClassOptions(row.realizedPnlUsd)));
      }
      card.appendChild(pnlRow);
    }

    // The recorded decision or execution wording, shown as the journal recorded it.
    if (row.summary) card.appendChild(el('p', 'trade-summary', row.summary));

    card.appendChild(buildFacts(row));
    return card;
  }

  /**
   * Whether new events can be recorded right now. Stored records must never look like work in
   * progress, so the page says plainly that OFF and an unverified state record nothing.
   */
  function generationText() {
    if (operationalMode === 'ON') {
      return 'SYSTEM ON — EVENTS ARE RECORDED WHEN THE PIPELINE RUNS. READING THIS PAGE WRITES NOTHING.';
    }
    if (operationalMode === 'OFF') {
      return 'SYSTEM OFF — NO NEW TRADES ARE BEING GENERATED. THE EVENTS BELOW ARE STORED HISTORY.';
    }
    return 'OPERATIONAL STATE NOT VERIFIED — NO NEW TRADES CAN BE CONFIRMED.';
  }

  function noteText() {
    if (!state) return NOTES.unavailable;
    if (state.phase === 'error') return state.message;
    if (state.phase === 'loading') return NOTES.loading;
    if (!state.rows.length) return NOTES.empty;
    const count = state.rows.length;
    return String(count) + (count === 1 ? ' EVENT' : ' EVENTS') + ' READ FROM THE TRYN BACKEND';
  }

  function render() {
    if (!tradesList || !emptyState || !headerCount || !tradesNote
      || !tradesGeneration || !tradesRefresh) return;

    const rows = state ? state.rows : [];
    const failed = Boolean(state && state.phase === 'error');
    const loading = !state || state.phase === 'loading';

    tradesNote.textContent = noteText();
    tradesNote.classList.toggle('is-error', failed);
    tradesGeneration.textContent = generationText();
    tradesRefresh.disabled = loading;
    tradesRefresh.setAttribute('aria-busy', String(Boolean(state && state.phase === 'loading')));

    // Every card is a distinct stored event; the identity is the journal's own id.
    tradesList.replaceChildren(...rows.map(buildTradeCard));

    // A successful read that found nothing shows the empty state; a failure never does.
    emptyState.classList.toggle('is-visible', Boolean(state && state.loaded && !failed && rows.length === 0));
    headerCount.textContent = !state || state.phase === 'loading'
      ? '—'
      : (rows.length ? rows.length + ' PAPER EVENTS' : 'NO PAPER TRADE RECORDS');
  }

  function dispatch(event) {
    state = api.tradesReducer(state, event);
    render();
  }

  /** Events are rendered only from a response the backend actually sent. */
  async function load() {
    dispatch({ type: 'TRADES_LOAD_START' });
    const result = await api.getPaperJournal();
    if (!result.ok) {
      dispatch({
        type: 'TRADES_LOAD_FAILED',
        error: result.error ? result.error.code : 'http_' + result.status,
        message: result.error && result.error.message ? result.error.message : NOTES.failed
      });
      return;
    }
    const rows = api.tradeRowsFrom(result.data);
    if (rows === null) {
      // A 200 with an unexpected body is not "no history": it is an unreadable response.
      dispatch({ type: 'TRADES_INVALID_PAYLOAD' });
      return;
    }
    dispatch({ type: 'TRADES_LOAD_OK', rows });
  }

  async function loadMode() {
    const result = await api.getSystemMode();
    // The generation note follows the mode the server actually reported, never a local guess.
    operationalMode = result.ok && result.data && typeof result.data.mode === 'string' ? result.data.mode : null;
    render();
  }

  if (!api) {
    // The client did not load: say so rather than show an empty or fabricated trade list.
    render();
    if (tradesRefresh) tradesRefresh.disabled = true;
    return;
  }

  if (tradesRefresh) {
    // A refresh re-reads the persisted journal. It never writes an entry or moves a position.
    tradesRefresh.addEventListener('click', () => { load(); });
  }

  render();
  loadMode();
  load();
})();
