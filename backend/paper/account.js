const DEFAULT_INITIAL_BALANCE_USD = 1_000;

function round(value, decimals) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

class InsufficientPaperBalanceError extends Error {
  constructor(requiredUsd, availableUsd) {
    super(`Insufficient simulated balance: required ${requiredUsd}, available ${availableUsd}.`);
    this.name = 'InsufficientPaperBalanceError';
    this.code = 'insufficient_paper_balance';
    this.requiredUsd = requiredUsd;
    this.availableUsd = availableUsd;
  }
}

/**
 * Simulated paper account.
 *
 * This is accounting for a simulation only: the balance is a local bookkeeping number with no
 * connection to real funds, wallets or custody. Cash is debited by the entry notional plus the
 * simulated entry fee and credited by the exit notional minus the simulated exit fee; realized
 * P&L is the credit minus the fully loaded entry cost (notional + entry fee).
 */
function createPaperAccount({
  db,
  now = Date.now,
  initialBalanceUsd = DEFAULT_INITIAL_BALANCE_USD
} = {}) {
  if (!db) throw new Error('A database connection is required for the paper account.');
  if (!Number.isFinite(initialBalanceUsd) || initialBalanceUsd <= 0) {
    throw new Error('The simulated initial balance must be a positive number.');
  }

  const selectAccount = db.prepare(`
    SELECT initial_balance_usd AS initialBalanceUsd, cash_usd AS cashUsd,
      realized_pnl_usd AS realizedPnlUsd, total_fees_usd AS totalFeesUsd, updated_at AS updatedAt
    FROM paper_account WHERE id = 1
  `);

  const insertEntry = db.prepare(`
    INSERT INTO paper_account_entries (
      entry_type, amount_usd, balance_after_usd, position_id, token_address, detail, created_at
    ) VALUES (
      @entryType, @amountUsd, @balanceAfterUsd, @positionId, @tokenAddress, @detail, @createdAt
    )
  `);

  function ensureInitialized(at = now()) {
    if (selectAccount.get()) return getBalance();
    const createdAt = new Date(at).toISOString();
    db.prepare(`
      INSERT OR IGNORE INTO paper_account (
        id, initial_balance_usd, cash_usd, realized_pnl_usd, total_fees_usd, updated_at
      ) VALUES (1, @initialBalanceUsd, @initialBalanceUsd, 0, 0, @createdAt)
    `).run({ initialBalanceUsd, createdAt });
    if (!db.prepare('SELECT id FROM paper_account_entries LIMIT 1').get()) {
      insertEntry.run({
        entryType: 'initial_balance',
        amountUsd: round(initialBalanceUsd, 6),
        balanceAfterUsd: round(initialBalanceUsd, 6),
        positionId: null,
        tokenAddress: null,
        detail: 'simulated_initial_balance',
        createdAt
      });
    }
    return getBalance();
  }

  function getBalance() {
    const row = selectAccount.get();
    if (!row) return null;
    return {
      initialBalanceUsd: row.initialBalanceUsd,
      cashUsd: row.cashUsd,
      realizedPnlUsd: row.realizedPnlUsd,
      totalFeesUsd: row.totalFeesUsd,
      updatedAt: row.updatedAt,
      simulated: true
    };
  }

  function availableCashUsd() {
    const row = selectAccount.get();
    if (!row) return 0;
    return row.cashUsd;
  }

  /**
   * Debits simulated cash. Must be called inside the caller's transaction so that a later
   * failure rolls the debit back with the position it belongs to.
   */
  function debit({ amountUsd, feeUsd = 0, positionId = null, tokenAddress = null, detail = null, at = now() }) {
    const balance = selectAccount.get() ?? ensureInitialized(at);
    const amount = Number(amountUsd);
    const fee = Number(feeUsd) || 0;
    if (!Number.isFinite(amount) || amount < 0) throw new Error('A non-negative debit amount is required.');
    const total = round(amount + fee, 6);
    if (balance.cashUsd < total) throw new InsufficientPaperBalanceError(total, balance.cashUsd);

    const cashAfter = round(balance.cashUsd - total, 6);
    const createdAt = new Date(at).toISOString();
    db.prepare(`
      UPDATE paper_account
      SET cash_usd = @cashUsd, total_fees_usd = @totalFeesUsd, updated_at = @updatedAt
      WHERE id = 1
    `).run({
      cashUsd: cashAfter,
      totalFeesUsd: round(balance.totalFeesUsd + fee, 6),
      updatedAt: createdAt
    });
    insertEntry.run({
      entryType: 'entry_debit',
      amountUsd: round(-total, 6),
      balanceAfterUsd: cashAfter,
      positionId,
      tokenAddress,
      detail,
      createdAt
    });
    return { cashUsd: cashAfter, debitedUsd: total, feeUsd: fee };
  }

  /**
   * Credits simulated cash after a close and books the realized P&L against the fully loaded
   * entry cost. Must be called inside the caller's transaction.
   */
  function credit({ amountUsd, feeUsd = 0, entryCostUsd = 0, positionId = null, tokenAddress = null, detail = null, at = now() }) {
    const balance = selectAccount.get() ?? ensureInitialized(at);
    const amount = Number(amountUsd);
    const fee = Number(feeUsd) || 0;
    const entryCost = Number(entryCostUsd) || 0;
    if (!Number.isFinite(amount) || amount < 0) throw new Error('A non-negative credit amount is required.');

    const net = round(amount - fee, 6);
    const cashAfter = round(balance.cashUsd + net, 6);
    const realizedDelta = round(net - entryCost, 6);
    const createdAt = new Date(at).toISOString();

    db.prepare(`
      UPDATE paper_account
      SET cash_usd = @cashUsd, realized_pnl_usd = @realizedPnlUsd,
        total_fees_usd = @totalFeesUsd, updated_at = @updatedAt
      WHERE id = 1
    `).run({
      cashUsd: cashAfter,
      realizedPnlUsd: round(balance.realizedPnlUsd + realizedDelta, 6),
      totalFeesUsd: round(balance.totalFeesUsd + fee, 6),
      updatedAt: createdAt
    });
    insertEntry.run({
      entryType: 'exit_credit',
      amountUsd: net,
      balanceAfterUsd: cashAfter,
      positionId,
      tokenAddress,
      detail,
      createdAt
    });
    return { cashUsd: cashAfter, creditedUsd: net, realizedDeltaUsd: realizedDelta };
  }

  function getEntries({ limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    return db.prepare(`
      SELECT id, entry_type AS entryType, amount_usd AS amountUsd,
        balance_after_usd AS balanceAfterUsd, position_id AS positionId,
        token_address AS tokenAddress, detail, created_at AS createdAt
      FROM paper_account_entries ORDER BY id DESC LIMIT ?
    `).all(safeLimit);
  }

  return {
    ensureInitialized,
    getBalance,
    availableCashUsd,
    debit,
    credit,
    getEntries
  };
}

module.exports = {
  DEFAULT_INITIAL_BALANCE_USD,
  InsufficientPaperBalanceError,
  createPaperAccount
};
