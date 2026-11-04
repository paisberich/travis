const TOLERANCE_USD = 0.00001;

function closeEnough(left, right) {
  return left !== null && left !== undefined && right !== null && right !== undefined
    && Number.isFinite(Number(left)) && Number.isFinite(Number(right))
    && Math.abs(Number(left) - Number(right)) <= TOLERANCE_USD;
}

/** Read-only checks derived from createPaperAccount/createPositionManager's persisted equations. */
function reconcilePaperAccounting({ db } = {}) {
  if (!db) throw new Error('A database connection is required for paper accounting reconciliation.');
  const findings = [];
  const add = (severity, entity, reference, explanation) => findings.push({ severity, entity, reference, explanation });
  const positions = db.prepare('SELECT * FROM paper_positions ORDER BY id').all();
  const fills = db.prepare('SELECT * FROM paper_fills ORDER BY id').all();
  const ledger = db.prepare('SELECT * FROM paper_account_entries ORDER BY id').all();
  const journal = db.prepare('SELECT * FROM trade_journal ORDER BY id').all();
  const account = db.prepare('SELECT * FROM paper_account WHERE id = 1').get() ?? null;
  const positionsById = new Map(positions.map((row) => [Number(row.id), row]));
  const byPosition = (rows) => {
    const map = new Map();
    for (const row of rows) {
      if (row.position_id === null) continue;
      const id = Number(row.position_id);
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(row);
    }
    return map;
  };
  const fillsByPosition = byPosition(fills);
  const ledgerByPosition = byPosition(ledger);
  const journalByPosition = byPosition(journal);

  for (const fill of fills) {
    const position = fill.position_id === null ? null : positionsById.get(Number(fill.position_id));
    if (!position) add('error', 'fill', fill.id, 'Fill has no corresponding paper position.');
    else if (fill.token_address !== position.token_address) add('error', 'fill', fill.id, 'Fill token identity differs from its referenced paper position.');
    if (!['buy', 'sell'].includes(fill.side)) add('error', 'fill', fill.id, `Unsupported fill side: ${String(fill.side)}.`);
    if (fill.position_id === null) add('error', 'fill', fill.id, 'Fill has no position reference; lifecycle cannot be reconstructed.');
    if (Number(fill.simulated) !== 1) add('critical', 'fill', fill.id, 'Fill is not marked simulated.');
    for (const field of ['price_usd', 'quantity', 'notional_usd']) {
      const value = Number(fill[field]);
      if (!Number.isFinite(value) || value <= 0) add('error', 'fill', fill.id, `Fill ${field} is invalid.`);
    }
    if (!Number.isFinite(Number(fill.fee_usd)) || Number(fill.fee_usd) < 0) add('error', 'fill', fill.id, 'Fill fee is invalid.');
    if (!closeEnough(Number(fill.price_usd) * Number(fill.quantity), fill.notional_usd)) {
      add('error', 'fill', fill.id, 'Fill notional does not equal execution price times quantity.');
    }
    if (Number.isFinite(Number(fill.reference_price_usd)) && Number(fill.reference_price_usd) > 0
      && Number.isFinite(Number(fill.price_usd)) && Number.isFinite(Number(fill.slippage_bps))) {
      const sidePrice = fill.side === 'buy'
        ? Number(fill.reference_price_usd) * (1 + Number(fill.slippage_bps) / 10_000)
        : fill.side === 'sell'
          ? Number(fill.reference_price_usd) * (1 - Number(fill.slippage_bps) / 10_000)
          : null;
      if (sidePrice !== null) {
        const expectedSlippageUsd = Number(fill.quantity)
          * Math.abs(Number(fill.price_usd) - Number(fill.reference_price_usd));
        if (!closeEnough(fill.price_usd, sidePrice) || !closeEnough(fill.slippage_usd, expectedSlippageUsd)) {
          add('error', 'fill', fill.id, 'Fill execution price or slippage amount differs from its recorded reference and side.');
        }
      }
    }
    if (fill.reference_price_usd === null || !Number.isFinite(Number(fill.reference_price_usd)) || Number(fill.reference_price_usd) <= 0) {
      add('error', 'fill', fill.id, 'Fill reference price is invalid or unavailable.');
    }
    if (!Number.isFinite(Number(fill.slippage_bps)) || Number(fill.slippage_bps) < 0) add('error', 'fill', fill.id, 'Fill slippage basis points are invalid.');
    if (!Number.isFinite(Number(fill.slippage_usd)) || Number(fill.slippage_usd) < 0) add('error', 'fill', fill.id, 'Fill slippage amount is invalid.');
    if (typeof fill.reason !== 'string' || !fill.reason.trim()) add('error', 'fill', fill.id, 'Fill lifecycle reason is missing.');
    if (!Number.isFinite(Date.parse(fill.executed_at))) add('error', 'fill', fill.id, 'Fill execution timestamp is invalid.');
  }

  for (const entry of ledger) {
    if (!Number.isFinite(Number(entry.amount_usd)) || !Number.isFinite(Number(entry.balance_after_usd))) {
      add('error', 'ledger', entry.id, 'Ledger amount or balance-after is not finite.');
    }
    if (!['initial_balance', 'entry_debit', 'exit_credit'].includes(entry.entry_type)) {
      add('error', 'ledger', entry.id, `Unsupported ledger entry type: ${entry.entry_type}.`);
    }
    if (entry.entry_type === 'initial_balance') {
      if (entry.position_id !== null || entry.token_address !== null) add('error', 'ledger', entry.id, 'Initial-balance entry unexpectedly references a position or token.');
      if (!account || !closeEnough(entry.amount_usd, account.initial_balance_usd)) add('error', 'ledger', entry.id, 'Initial-balance amount differs from the account initial balance.');
      continue;
    }
    const position = entry.position_id === null ? null : positionsById.get(Number(entry.position_id));
    if (!position) add('error', 'ledger', entry.id, 'Position ledger entry has no corresponding paper position.');
    else if (entry.token_address !== position.token_address) add('error', 'ledger', entry.id, 'Ledger token identity differs from its referenced position.');
    if (entry.entry_type === 'entry_debit' && Number(entry.amount_usd) >= 0) add('error', 'ledger', entry.id, 'Entry debit must reduce the cash balance.');
    if (entry.entry_type === 'exit_credit' && Number(entry.amount_usd) < 0) add('error', 'ledger', entry.id, 'Exit credit cannot reduce the cash balance.');
    if (entry.entry_type === 'entry_debit' && entry.detail !== 'paper_entry') add('error', 'ledger', entry.id, 'Entry debit has an unsupported lifecycle detail.');
    if (entry.entry_type === 'exit_credit' && (typeof entry.detail !== 'string' || !entry.detail.trim() || entry.detail === 'paper_entry')) {
      add('error', 'ledger', entry.id, 'Exit credit has an unsupported lifecycle detail.');
    }
  }

  for (const event of journal) {
    const position = event.position_id === null ? null : positionsById.get(Number(event.position_id));
    if (event.position_id !== null && !position) add('error', 'journal', event.id, `Journal row ${event.stage} references missing position ${event.position_id}.`);
    if (['paper_fill', 'position_opened', 'position_closed'].includes(event.stage) && event.position_id === null) {
      add('error', 'journal', event.id, `Lifecycle journal row ${event.stage} is missing its position reference.`);
    }
    if (position && event.token_address !== null && event.token_address !== position.token_address) {
      add('error', 'journal', event.id, 'Journal token identity differs from its referenced position.');
    }
  }

  for (const position of positions) {
    const id = Number(position.id);
    const reference = String(id);
    const relatedFills = fillsByPosition.get(id) ?? [];
    const buys = relatedFills.filter((row) => row.side === 'buy');
    const sells = relatedFills.filter((row) => row.side === 'sell');
    const entries = ledgerByPosition.get(id) ?? [];
    const debits = entries.filter((row) => row.entry_type === 'entry_debit');
    const credits = entries.filter((row) => row.entry_type === 'exit_credit');
    const events = journalByPosition.get(id) ?? [];
    const openedEvents = events.filter((row) => row.stage === 'position_opened');
    const closedEvents = events.filter((row) => row.stage === 'position_closed');
    const fillEvents = events.filter((row) => row.stage === 'paper_fill');

    for (const fill of relatedFills) {
      if (fill.side === 'buy' && fill.reason !== 'paper_entry') add('error', 'fill', fill.id, 'Opening fill has an unexpected lifecycle reason.');
      if (fill.side === 'sell' && (fill.reason === 'paper_entry' || position.status !== 'closed')) {
        add('error', 'fill', fill.id, 'Exit fill has an inconsistent reason or position lifecycle.');
      }
    }
    if (buys.length !== 1) add('error', 'position', reference, `Expected one opening buy fill; found ${buys.length}.`);
    if (position.status === 'open' && sells.length !== 0) add('error', 'position', reference, `Open position has ${sells.length} closing sell fills.`);
    if (position.status === 'closed' && sells.length !== 1) add('error', 'position', reference, `Closed position requires one exit fill; found ${sells.length}.`);
    if (!['open', 'closed'].includes(position.status)) add('error', 'position', reference, `Unsupported position status: ${position.status}.`);
    if (position.status === 'open' && (position.closed_at !== null || position.exit_price !== null || position.realized_pnl_usd !== null)) {
      add('error', 'position', reference, 'Open position contains closed lifecycle fields.');
    }
    if (position.status === 'closed' && (!position.closed_at || !Number.isFinite(Date.parse(position.closed_at)))) {
      add('error', 'position', reference, 'Closed position has no valid close timestamp.');
    }
    if (position.status === 'closed' && sells.length === 1 && position.closed_at
      && Number.isFinite(Date.parse(position.closed_at)) && Number.isFinite(Date.parse(sells[0].executed_at))
      && Date.parse(position.closed_at) !== Date.parse(sells[0].executed_at)) {
      add('error', 'position', reference, 'Position close timestamp does not match its authoritative sell-fill execution timestamp.');
    }
    if (position.status === 'closed' && closedEvents.length === 1 && position.closed_at
      && Number.isFinite(Date.parse(position.closed_at)) && Number.isFinite(Date.parse(closedEvents[0].created_at))
      && Date.parse(position.closed_at) !== Date.parse(closedEvents[0].created_at)) {
      add('error', 'position', reference, 'Position close timestamp does not match its persisted close journal event.');
    }
    if (position.status === 'closed' && Number.isFinite(Date.parse(position.opened_at))
      && Number.isFinite(Date.parse(position.closed_at)) && Date.parse(position.closed_at) < Date.parse(position.opened_at)) {
      add('error', 'position', reference, 'Position close timestamp precedes its opening timestamp.');
    }

    if (buys.length === 1) {
      const buy = buys[0];
      if (!closeEnough(position.quantity, buy.quantity) || !closeEnough(position.entry_price, buy.price_usd)) {
        add('error', 'position', reference, 'Opening fill quantity or execution price differs from the position.');
      }
      if (!closeEnough(position.entry_fee_usd, buy.fee_usd) || !closeEnough(position.size_usd, buy.notional_usd)) {
        add('error', 'position', reference, 'Opening fill fee or notional differs from the position.');
      }
      if (debits.length !== 1 || !closeEnough(debits[0]?.amount_usd, -(buy.notional_usd + buy.fee_usd))) {
        add('error', 'position', reference, `Expected one opening ledger debit for notional plus fee; found ${debits.length}.`);
      } else if (!closeEnough(debits[0].balance_after_usd, Number(debits[0].amount_usd)
        + Number(ledger.filter((row) => row.id < debits[0].id).reduce((sum, row) => sum + Number(row.amount_usd), 0)))) {
        add('error', 'ledger', debits[0].id, 'Opening ledger debit balance reference is inconsistent.');
      }
      if (sells.length === 1 && !closeEnough(buy.quantity, sells[0].quantity)) {
        add('error', 'position', reference, 'Entry and exit quantities do not match.');
      }
    }
    if (sells.length === 1) {
      const sell = sells[0];
      if (!closeEnough(position.quantity, sell.quantity) || !closeEnough(position.exit_price, sell.price_usd)) {
        add('error', 'position', reference, 'Exit fill quantity or execution price differs from the closed position.');
      }
      if (credits.length !== 1 || !closeEnough(credits[0]?.amount_usd, sell.notional_usd - sell.fee_usd)) {
        add('error', 'position', reference, `Expected one exit ledger credit for proceeds net of fee; found ${credits.length}.`);
      } else if (!closeEnough(credits[0].balance_after_usd, Number(credits[0].amount_usd)
        + Number(ledger.filter((row) => row.id < credits[0].id).reduce((sum, row) => sum + Number(row.amount_usd), 0)))) {
        add('error', 'ledger', credits[0].id, 'Exit ledger credit balance reference is inconsistent.');
      }
      const expectedPnl = sell.notional_usd - sell.fee_usd - (buys[0] ? buys[0].notional_usd + buys[0].fee_usd : 0);
      if (!closeEnough(position.realized_pnl_usd, expectedPnl)) {
        add('error', 'position', reference, 'Recorded realized P&L differs from net exit proceeds minus fully loaded entry cost.');
      }
      if (buys.length === 1 && Date.parse(sell.executed_at) < Date.parse(buys[0].executed_at)) {
        add('error', 'position', reference, 'Exit fill precedes its opening fill.');
      }
    } else if (credits.length !== 0) {
      add('error', 'position', reference, `Position without an exit fill has ${credits.length} exit ledger credits.`);
    }
    if (debits.length > 1) add('error', 'position', reference, `Duplicate opening ledger debits: ${debits.length}.`);
    if (credits.length > 1) add('error', 'position', reference, `Duplicate exit ledger credits: ${credits.length}.`);
    if (openedEvents.length !== 1) add('error', 'journal', reference, `Expected one position_opened journal reference; found ${openedEvents.length}.`);
    if ((position.status === 'closed' ? closedEvents.length !== 1 : closedEvents.length !== 0)) {
      add('error', 'journal', reference, `Journal close references do not match ${position.status} position state.`);
    }
    if (fillEvents.length !== relatedFills.length) {
      add('error', 'journal', reference, `Journal paper_fill references (${fillEvents.length}) differ from persisted fills (${relatedFills.length}).`);
    }
    if (openedEvents.length > 1 || closedEvents.length > 1) add('error', 'journal', reference, 'Duplicate lifecycle journal references exist.');
    const fillEventTokens = fillEvents.map((event) => event.token_address);
    if (fillEventTokens.some((tokenAddress) => tokenAddress !== position.token_address)) {
      add('error', 'journal', reference, 'A paper_fill journal token differs from its position token.');
    }
  }

  const fillSequenceByPosition = new Map();
  for (const fill of fills) {
    if (fill.position_id === null) continue;
    const id = Number(fill.position_id);
    if (!fillSequenceByPosition.has(id)) fillSequenceByPosition.set(id, []);
    fillSequenceByPosition.get(id).push(fill);
  }
  for (const [positionId, relatedFills] of fillSequenceByPosition) {
    const position = positionsById.get(positionId);
    if (!position) continue;
    const ordered = relatedFills.slice().sort((left, right) => left.id - right.id);
    if (ordered.some((fill, index) => fill.side === 'sell' && (index === 0 || ordered.slice(0, index).filter((prior) => prior.side === 'buy').length !== 1))) {
      add('error', 'position', String(positionId), 'Fill sequence contains an exit before exactly one opening buy.');
    }
    if (ordered.some((fill) => ['buy', 'sell'].includes(fill.side) && Date.parse(fill.executed_at) < Date.parse(position.opened_at))) {
      add('error', 'position', String(positionId), 'A fill execution precedes the position opening timestamp.');
    }
  }

  if (account) {
    const initialEntries = ledger.filter((row) => row.entry_type === 'initial_balance');
    if (initialEntries.length !== 1 || !closeEnough(initialEntries[0]?.amount_usd, account.initial_balance_usd)) {
      add('error', 'account', '1', `Expected one initial-balance ledger entry matching ${account.initial_balance_usd}; found ${initialEntries.length}.`);
    }
    const ledgerCash = ledger.reduce((sum, row) => sum + Number(row.amount_usd), 0);
    if (!closeEnough(account.cash_usd, ledgerCash)) add('error', 'account', '1', `Cash balance ${account.cash_usd} differs from ledger sum ${ledgerCash}.`);
    const realizedFromPositions = positions.filter((row) => row.status === 'closed').reduce((sum, row) => sum + Number(row.realized_pnl_usd ?? 0), 0);
    if (!closeEnough(account.realized_pnl_usd, realizedFromPositions)) add('error', 'account', '1', `Realized P&L ${account.realized_pnl_usd} differs from closed-position total ${realizedFromPositions}.`);
    const feesFromFills = fills.reduce((sum, row) => sum + Number(row.fee_usd), 0);
    if (!closeEnough(account.total_fees_usd, feesFromFills)) add('error', 'account', '1', `Account fees ${account.total_fees_usd} differ from simulated fill fees ${feesFromFills}.`);
    let runningBalance = 0;
    for (const entry of ledger) {
      runningBalance += Number(entry.amount_usd);
      if (!closeEnough(entry.balance_after_usd, runningBalance)) add('error', 'ledger', entry.id, 'Recorded balance-after does not equal the cumulative ledger balance.');
    }
  } else if (positions.length || fills.length || ledger.length) {
    add('error', 'account', '1', 'PAPER activity exists but the account row is missing.');
  }

  return {
    // No records is an unverified relationship, not proof that the accounting ledger is clean.
    ok: findings.length === 0 && Boolean(account) && positions.length + fills.length + ledger.length > 0,
    findings,
    unsupported: [
      { area: 'fill_to_decision', explanation: 'The schema does not store a decision-record id on fills, so that reference cannot be reconciled.' },
      { area: 'journal_to_fill', explanation: 'Journal rows carry position references but not fill ids; reconciliation validates per-position fill-stage counts, not individual fill identity.' },
      { area: 'decision_to_journal', explanation: 'Decision and risk journal stages have no durable reference id to their related decision rows, so cross-record pairing is unverifiable.' }
    ],
    checked: { positions: positions.length, fills: fills.length, ledgerEntries: ledger.length, journalEntries: journal.length, account: Boolean(account) },
    readOnly: true
  };
}

module.exports = { TOLERANCE_USD, reconcilePaperAccounting };
