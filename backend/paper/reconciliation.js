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
  const orders = db.prepare('SELECT * FROM paper_orders ORDER BY id').all();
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
  const ordersByPosition = byPosition(orders);
  const ledgerByPosition = byPosition(ledger);
  const journalByPosition = byPosition(journal);

  const ordersById = new Map(orders.map((row) => [Number(row.id), row]));  for (const order of orders) {
    const position = order.position_id === null ? null : positionsById.get(Number(order.position_id));
    const orderFillCount = fills.filter((fill) => Number(fill.order_id) === Number(order.id)).length;
    if (orderFillCount !== 1) add('error', 'order', order.id, `Expected one persisted fill reference; found ${orderFillCount}.`);
    if (Number(order.simulated) !== 1) add('critical', 'order', order.id, 'Order is not marked simulated.');
    if (order.status !== 'filled') add('error', 'order', order.id, `Unsupported paper order status: ${String(order.status)}.`);
    if (!['buy', 'sell'].includes(order.side)) add('error', 'order', order.id, `Unsupported paper order side: ${String(order.side)}.`);
    if (!position) add('error', 'order', order.id, 'Order has no corresponding paper position.');
    else if (order.token_address !== position.token_address) add('error', 'order', order.id, 'Order token identity differs from its referenced position.');
    if (!closeEnough(order.requested_quantity, order.filled_quantity)) add('error', 'order', order.id, 'Filled quantity differs from the requested simulated quantity.');
    if (!Number.isFinite(Date.parse(order.created_at)) || typeof order.origin !== 'string' || !order.origin.trim()) {
      add('error', 'order', order.id, 'Order origin or timestamp is invalid.');
    }
  }

  for (const fill of fills) {
    const order = fill.order_id === null ? null : ordersById.get(Number(fill.order_id));
    if (!order) add('error', 'fill', fill.id, 'Fill has no originating simulated order.');
    else if (order.position_id !== fill.position_id || order.token_address !== fill.token_address || order.side !== fill.side
      || !closeEnough(order.reference_price_usd, fill.reference_price_usd)
      || !closeEnough(order.fill_price_usd, fill.price_usd) || !closeEnough(order.filled_quantity, fill.quantity)
      || !closeEnough(order.fee_usd, fill.fee_usd)) add('error', 'fill', fill.id, 'Fill differs from its originating simulated order.');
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
    const relatedOrders = ordersByPosition.get(id) ?? [];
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
      if (fill.side === 'sell' && (fill.reason === 'paper_entry' || position.status !== 'closed' && position.status !== 'open')) {
        add('error', 'fill', fill.id, 'Exit fill has an inconsistent reason or position lifecycle.');
      }
    }
    if (buys.length !== 1) add('error', 'position', reference, `Expected one opening buy fill; found ${buys.length}.`);
    if (!Number.isFinite(Number(position.quantity)) || Number(position.quantity) <= 0) add('error', 'position', reference, 'Position opening quantity is invalid.');
    if (position.status === 'open' && Number(position.remaining_quantity ?? position.quantity) <= 0) add('error', 'position', reference, 'Open position has no remaining quantity.');
    if (position.status === 'closed' && Number(position.remaining_quantity ?? 0) !== 0) add('error', 'position', reference, 'Closed position retains a non-zero quantity.');
    const totalExitedQuantity = sells.reduce((sum, fill) => sum + Number(fill.quantity), 0);
    const storedRemainingQuantity = Number(position.remaining_quantity ?? position.quantity);
    if (position.status === 'open' && Math.abs(Number(buys[0]?.quantity ?? 0) - totalExitedQuantity - storedRemainingQuantity) > 1e-10) {
      add('error', 'position', reference, 'Open position remaining quantity differs from entry quantity less cumulative exits.');
    }
    if (position.status === 'closed' && sells.length < 1) {
      add('error', 'position', reference, `Closed position requires at least one exit fill; found ${sells.length}.`);
    }
    if (totalExitedQuantity > Number(buys[0]?.quantity ?? 0) + TOLERANCE_USD) {
      add('error', 'position', reference, 'Cumulative exit fills exceed the opening quantity.');
    }
    if (position.status === 'closed' && !closeEnough(totalExitedQuantity, Number(buys[0]?.quantity ?? 0))) {
      add('error', 'position', reference, 'Closed position sell quantity does not equal its opening quantity.');
    }
    if (!['open', 'closed'].includes(position.status)) add('error', 'position', reference, `Unsupported position status: ${position.status}.`);
    if (position.status === 'open' && (position.closed_at !== null || position.exit_price !== null)) {
      add('error', 'position', reference, 'Open position contains final-close lifecycle fields.');
    }
    if (position.status === 'closed' && (!position.closed_at || !Number.isFinite(Date.parse(position.closed_at)))) {
      add('error', 'position', reference, 'Closed position has no valid close timestamp.');
    }
    if (position.status === 'closed' && sells.length > 0 && position.closed_at
      && Number.isFinite(Date.parse(position.closed_at)) && Number.isFinite(Date.parse(sells[sells.length - 1].executed_at))
      && Date.parse(position.closed_at) !== Date.parse(sells[sells.length - 1].executed_at)) {
      add('error', 'position', reference, 'Position close timestamp does not match its authoritative final sell-fill execution timestamp.');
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
      const expectedRemainingQuantity = position.status === 'closed' ? 0 : Math.max(0, Number(buy.quantity) - totalExitedQuantity);
      if (!closeEnough(storedRemainingQuantity, expectedRemainingQuantity)) {
        add('error', 'position', reference, 'Stored remaining quantity differs from entry quantity less cumulative exits.');
      }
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
      const exitedQuantity = sells.reduce((sum, sell) => sum + Number(sell.quantity), 0);
      const remainingQuantity = Number(position.remaining_quantity ?? position.quantity);
      if (!closeEnough(buy.quantity, exitedQuantity + remainingQuantity)) {
        add('error', 'position', reference, 'Opening quantity does not equal cumulative exit quantity plus remaining quantity.');
      }
      const relatedSellOrders = relatedOrders.filter((order) => order.side === 'sell');
      if (relatedSellOrders.length !== sells.length) add('error', 'order', reference, 'Sell fills and simulated sell orders do not reconcile.');
      const expectedEntryFee = buys[0].fee_usd;
      if (!Number.isFinite(Number(expectedEntryFee))) add('error', 'position', reference, 'Opening fee is unavailable for proportional accounting.');
    }
    if (sells.length > 0) {
      const sell = sells[sells.length - 1];
      if (position.status === 'closed' && !closeEnough(position.exit_price, sell.price_usd)) {
        add('error', 'position', reference, 'Final exit execution price differs from the closed position.');
      }
      const expectedExitCredits = sells.reduce((sum, item) => sum + Number(item.notional_usd) - Number(item.fee_usd), 0);
      const actualExitCredits = credits.reduce((sum, item) => sum + Number(item.amount_usd), 0);
      if (credits.length !== sells.length || !closeEnough(actualExitCredits, expectedExitCredits)) {
        add('error', 'position', reference, `Expected ${sells.length} exit ledger credits matching net simulated proceeds; found ${credits.length}.`);
      }
      for (const credit of credits) {
        const precedingBalance = ledger.filter((row) => row.id < credit.id)
          .reduce((sum, row) => sum + Number(row.amount_usd), 0);
        if (!closeEnough(credit.balance_after_usd, Number(credit.amount_usd) + precedingBalance)) {
          add('error', 'ledger', credit.id, 'Exit ledger credit balance reference is inconsistent.');
        }
      }
      const entryFill = buys[0];
      const exitedTotal = sells.reduce((sum, item) => sum + Number(item.quantity), 0);
      const allocatedEntryCost = entryFill
        ? (Number(entryFill.notional_usd) + Number(entryFill.fee_usd)) * (exitedTotal / Number(entryFill.quantity))
        : 0;
      const netExitTotal = sells.reduce((sum, item) => sum + Number(item.notional_usd) - Number(item.fee_usd), 0);
      const expectedPnl = netExitTotal - allocatedEntryCost;
      if (!closeEnough(position.realized_pnl_usd, expectedPnl)) {
        add('error', 'position', reference, 'Recorded cumulative realized P&L differs from net exit proceeds minus allocated entry cost.');
      }

      if (buys.length === 1 && Date.parse(sell.executed_at) < Date.parse(buys[0].executed_at)) {
        add('error', 'position', reference, 'Exit fill precedes its opening fill.');
      }
    } else if (credits.length !== 0) {
      add('error', 'position', reference, `Position without an exit fill has ${credits.length} exit ledger credits.`);
    }
    if (debits.length > 1) add('error', 'position', reference, `Duplicate opening ledger debits: ${debits.length}.`);
    if (credits.length !== sells.length) add('error', 'position', reference, `Expected ${sells.length} exit ledger credits; found ${credits.length}.`);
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
    const realizedFromPositions = positions.reduce((sum, row) => sum + Number(row.realized_pnl_usd ?? 0), 0);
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
      { area: 'decision_to_execution', explanation: 'Paper orders retain a decision reference when present; migrated legacy orders and manual close orders intentionally have no decision id.' },
      { area: 'journal_to_fill', explanation: 'Journal rows carry position references but not fill ids; reconciliation validates per-position fill-stage counts, not individual fill identity.' },
      { area: 'decision_to_journal', explanation: 'Decision and risk journal stages have no durable reference id to their related decision rows, so cross-record pairing is unverifiable.' }
    ],
    checked: { positions: positions.length, orders: orders.length, fills: fills.length, ledgerEntries: ledger.length, journalEntries: journal.length, account: Boolean(account) },
    readOnly: true
  };
}

module.exports = { TOLERANCE_USD, reconcilePaperAccounting };
