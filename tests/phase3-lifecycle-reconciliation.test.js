const test = require('node:test');
const assert = require('node:assert/strict');

const { initializeDatabase } = require('../backend/db');
const { createConfig } = require('../backend/config');
const { createOperationalStateStore } = require('../backend/system/operational-state');
const { createMarketScanner } = require('../backend/market/scanner');
const { createIntelligencePipeline } = require('../backend/intelligence');
const { makeCandidate, TOKEN_ADDRESS, PAIR_ADDRESS } = require('./helpers/market');

async function withDatabase(fn) {
  const db = await initializeDatabase(':memory:');
  try { await fn(db); } finally { db.close(); }
}

function fixtureDecision(decision, at) {
  return {
    decision,
    confidence: 0.8,
    rationale: `deterministic ${decision.toLowerCase()} fixture`,
    timeframeMinutes: 15,
    proposedEntry: 1.2,
    proposedStop: decision === 'BUY' ? 0.75 : null,
    proposedTargets: decision === 'BUY' ? [1.5, 2] : [],
    proposedPositionSizeUsd: decision === 'BUY' ? 25 : null,
    timestamp: new Date(at).toISOString()
  };
}

test('real local PAPER lifecycle opens from trusted price, monitors, exits, and reconciles independent accounting', async () => {
  await withDatabase(async (db) => {
    let now = Date.parse('2026-10-18T12:00:00.000Z');
    const at = () => now;
    const operationalState = createOperationalStateStore({ db, now: at });
    operationalState.set('ON', { actor: 'test_operator', source: 'test', at: now });

    const good = makeCandidate({ priceUsd: 1, observedAt: new Date(now).toISOString() });
    const rejected = makeCandidate({
      tokenAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      symbol: 'REJECT',
      liquidityUsd: 10,
      observedAt: new Date(now).toISOString()
    });
    rejected.pair.address = '22222222222222222222222222222222';
    const discovery = { async discover() { return { candidates: [good, rejected], warnings: [] }; } };
    const scanner = createMarketScanner({
      dexScreener: discovery,
      filters: { minLiquidityUsd: 50_000, minVolume1hUsd: 25_000, minTransactions5m: 20, maxAgeMinutes: 1_440, maxFreshnessMs: 120_000 },
      maxFreshnessMs: 120_000,
      now: at
    });
    const config = createConfig({ NODE_ENV: 'test', TRYN_SYSTEM_MODE: 'PAPER', TRYN_PAPER_PRICE_MAX_AGE_MS: '120000' });
    const marketIntelligence = {
      scan: scanner.scan,
      getLatestScan: scanner.getLatestScan,
      snapshots: null
    };
    let nextDecision = fixtureDecision('BUY', now);
    const pipeline = createIntelligencePipeline({
      db, config, operationalState, marketIntelligence, now: at,
      provider: { name: 'fixture', model: 'fixture', enabled: true, async decide() { return nextDecision; } }
    });

    const scan = await marketIntelligence.scan();
    assert.equal(scan.status, 'degraded', 'the scanner returns eligible candidates while noting missing optional snapshot history');
    assert.equal(scan.candidates.length, 1);
    assert.equal(scan.candidates[0].token.address, TOKEN_ADDRESS);
    assert.equal(scan.rejected.length, 1);
    assert.equal(scan.rejected[0].token.symbol, 'REJECT');

    const observation = (priceUsd, timestamp = now) => ({
      tokenAddress: TOKEN_ADDRESS,
      pairAddress: PAIR_ADDRESS,
      priceUsd,
      liquidityUsd: 120_000,
      observedAt: new Date(timestamp).toISOString(),
      providerFetchedAt: new Date(timestamp).toISOString(),
      qualityStatus: 'good',
      cacheState: 'fresh',
      provenance: 'deterministic_lifecycle_fixture',
      source: 'deterministic_lifecycle_fixture'
    });
    pipeline.priceSource.recordObservation(observation(1));
    const openedCycle = await pipeline.evaluateLatestScan({ limit: 1, at: now });
    assert.equal(openedCycle.evaluations[0].execution.executed, true);
    const opened = openedCycle.evaluations[0].execution;
    const positionId = opened.position.id;
    assert.equal(opened.position.entryPrice, opened.fill.priceUsd);
    assert.equal(opened.fill.referencePriceUsd, 1, 'trusted observation, not the deliberately different AI proposal, determines reference');
    assert.equal(openedCycle.evaluations[0].risk.checks.find((item) => item.code === 'trade_loss_limit').detail, 6.25);

    // A second candidate with no valid observation is refused with no fills or account movement.
    const invalidToken = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const invalidCandidate = makeCandidate({ tokenAddress: invalidToken, symbol: 'INVALID', priceUsd: 0, observedAt: new Date(now).toISOString() });
    const marketForInvalid = { getLatestScan: () => ({ status: 'ok', scannedAt: new Date(now).toISOString(), candidates: [invalidCandidate] }) };
    const invalidPipeline = createIntelligencePipeline({
      db, config, operationalState, marketIntelligence: marketForInvalid, now: at,
      provider: { name: 'fixture', model: 'fixture', enabled: true, async decide() { return fixtureDecision('BUY', now); } }
    });
    const beforeInvalid = {
      positions: db.prepare('SELECT COUNT(*) AS n FROM paper_positions').get().n,
      fills: db.prepare('SELECT COUNT(*) AS n FROM paper_fills').get().n,
      ledger: db.prepare('SELECT COUNT(*) AS n FROM paper_account_entries').get().n,
      cash: pipeline.account.availableCashUsd()
    };
    const invalidPrice = invalidPipeline.priceSource.recordObservation({
      tokenAddress: invalidToken, priceUsd: 0, observedAt: new Date(now).toISOString(), source: 'invalid_fixture'
    });
    assert.equal(invalidPrice.recorded, false);
    const invalidResult = await invalidPipeline.evaluateCandidate(invalidCandidate, { at: now });
    assert.equal(invalidResult.execution.executed, false);
    assert.equal(invalidResult.execution.reason, 'invalid_price_observation');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_positions').get().n, beforeInvalid.positions);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_fills').get().n, beforeInvalid.fills);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_account_entries').get().n, beforeInvalid.ledger);
    assert.equal(pipeline.account.availableCashUsd(), beforeInvalid.cash);

    // Advance one monitoring cycle using an injected trusted observation that hits the target.
    now += 1_000;
    pipeline.priceSource.recordObservation(observation(1.6));
    const monitored = await pipeline.monitorOpenPositions({ at: now });
    assert.equal(monitored.status, 'ok');
    assert.equal(monitored.cycle.length, 1);
    assert.equal(monitored.cycle[0].closed, true);
    assert.equal(monitored.cycle[0].closeReason, 'take_profit');

    const closed = pipeline.positions.getPosition(positionId);
    const fills = pipeline.positions.getFills(positionId);
    const entries = pipeline.account.getEntries({ limit: 100 }).slice().reverse();
    const balance = pipeline.account.getBalance();
    const ledgerBalance = entries.reduce((sum, row) => sum + row.amountUsd, 0);
    assert.equal(closed.status, 'closed');
    assert.equal(fills.length, 2);
    assert.deepEqual(fills.map((fill) => fill.side), ['buy', 'sell']);
    assert.ok(Math.abs(fills[0].quantity - fills[1].quantity) < 1e-12);
    assert.ok(Math.abs(balance.cashUsd - ledgerBalance) < 0.00001);
    assert.ok(Math.abs(balance.realizedPnlUsd - closed.realizedPnlUsd) < 0.00001);
    assert.ok(Math.abs(balance.cashUsd - (balance.initialBalanceUsd + closed.realizedPnlUsd)) < 0.01);
    for (const stage of ['position_opened', 'position_closed']) {
      assert.equal(pipeline.journal.getRecent({ limit: 100, stage, positionId }).length, 1);
    }
    assert.equal(pipeline.journal.getRecent({ limit: 100, stage: 'paper_fill', positionId }).length, 2);

    const beforeReconcile = JSON.stringify({
      positions: db.prepare('SELECT * FROM paper_positions ORDER BY id').all(),
      fills: db.prepare('SELECT * FROM paper_fills ORDER BY id').all(),
      ledger: db.prepare('SELECT * FROM paper_account_entries ORDER BY id').all(),
      journal: db.prepare('SELECT * FROM trade_journal ORDER BY id').all(),
      account: db.prepare('SELECT * FROM paper_account ORDER BY id').all()
    });
    const clean = pipeline.reconcileAccounting();
    assert.equal(clean.ok, true, JSON.stringify(clean.findings));
    assert.equal(clean.readOnly, true);
    assert.equal(JSON.stringify({
      positions: db.prepare('SELECT * FROM paper_positions ORDER BY id').all(),
      fills: db.prepare('SELECT * FROM paper_fills ORDER BY id').all(),
      ledger: db.prepare('SELECT * FROM paper_account_entries ORDER BY id').all(),
      journal: db.prepare('SELECT * FROM trade_journal ORDER BY id').all(),
      account: db.prepare('SELECT * FROM paper_account ORDER BY id').all()
    }), beforeReconcile, 'clean reconciliation leaves all persisted accounting rows unchanged');
    assert.equal(clean.checked.positions, 1);
    assert.equal(clean.unsupported.length, 3);
    const closeFill = db.prepare("SELECT executed_at FROM paper_fills WHERE position_id = ? AND side = 'sell'").get(positionId);
    const closeJournal = db.prepare("SELECT created_at FROM trade_journal WHERE position_id = ? AND stage = 'position_closed'").get(positionId);
    assert.equal(closed.closedAt, closeFill.executed_at, 'the close timestamp is stored at the exact persisted fill timestamp');
    assert.equal(closed.closedAt, closeJournal.created_at, 'the close journal is recorded at the authoritative close timestamp');

    // A parseable but contradictory close timestamp is an integrity error and is never repaired.
    const originalClosedAt = closed.closedAt;
    const originalPnl = closed.realizedPnlUsd;
    const fabricatedCloseAt = new Date(Date.parse(originalClosedAt) + 5_000).toISOString();
    db.prepare('UPDATE paper_positions SET closed_at = ? WHERE id = ?').run(fabricatedCloseAt, positionId);
    const contradictoryBefore = JSON.stringify({
      position: db.prepare('SELECT closed_at, realized_pnl_usd FROM paper_positions WHERE id = ?').get(positionId),
      sellFill: db.prepare("SELECT executed_at FROM paper_fills WHERE position_id = ? AND side = 'sell'").get(positionId),
      closeJournal: db.prepare("SELECT created_at FROM trade_journal WHERE position_id = ? AND stage = 'position_closed'").get(positionId)
    });
    const contradictory = pipeline.reconcileAccounting();
    assert.equal(contradictory.ok, false);
    assert.ok(contradictory.findings.some((item) => item.entity === 'position' && item.reference === String(positionId)
      && /close timestamp does not match/.test(item.explanation)));
    assert.equal(JSON.stringify({
      position: db.prepare('SELECT closed_at, realized_pnl_usd FROM paper_positions WHERE id = ?').get(positionId),
      sellFill: db.prepare("SELECT executed_at FROM paper_fills WHERE position_id = ? AND side = 'sell'").get(positionId),
      closeJournal: db.prepare("SELECT created_at FROM trade_journal WHERE position_id = ? AND stage = 'position_closed'").get(positionId)
    }), contradictoryBefore, 'reconciliation never repairs or mutates close records');
    assert.equal(db.prepare('SELECT realized_pnl_usd FROM paper_positions WHERE id = ?').get(positionId).realized_pnl_usd, originalPnl);
    db.prepare('UPDATE paper_positions SET closed_at = ? WHERE id = ?').run(originalClosedAt, positionId);
    assert.equal(pipeline.reconcileAccounting().ok, true, 'a valid historical close remains idempotently reconcilable');
    assert.equal(pipeline.reconcileAccounting().ok, true, 'repeated valid reconciliation is stable');
  });
});

test('account reconciliation detects missing/duplicate/orphan fills, ledger, balance/P&L and journal references', async () => {
  await withDatabase(async (db) => {
    const now = Date.parse('2026-10-18T12:00:00.000Z');
    const operationalState = createOperationalStateStore({ db, now: () => now });
    operationalState.set('ON', { actor: 'test_operator', source: 'test', at: now });
    const candidate = makeCandidate({ priceUsd: 1, observedAt: new Date(now).toISOString() });
    const config = createConfig({ NODE_ENV: 'test', TRYN_SYSTEM_MODE: 'PAPER' });
    const marketIntelligence = { getLatestScan: () => ({ status: 'ok', scannedAt: new Date(now).toISOString(), candidates: [candidate] }) };
    const pipeline = createIntelligencePipeline({
      db, config, operationalState, marketIntelligence, now: () => now,
      provider: { name: 'fixture', model: 'fixture', enabled: true, async decide() { return fixtureDecision('BUY', now); } }
    });
    const observationAt = (timestamp, priceUsd) => ({
      tokenAddress: TOKEN_ADDRESS, priceUsd, observedAt: new Date(timestamp).toISOString(),
      providerFetchedAt: new Date(timestamp).toISOString(), qualityStatus: 'good', cacheState: 'fresh',
      provenance: 'reconcile_fixture', source: 'reconcile_fixture', liquidityUsd: 120_000
    });
    pipeline.priceSource.recordObservation(observationAt(now, 1));
    const entry = await pipeline.evaluateCandidate(candidate, { at: now });
    assert.equal(entry.execution.executed, true, JSON.stringify(entry.execution));
    const id = entry.execution.position.id;
    pipeline.priceSource.recordObservation(observationAt(now + 1_000, 1.6));
    const exit = pipeline.closeAtTrustedPrice(id, { at: now + 1_000, reason: 'controlled_exit' });
    assert.equal(exit.closed, true);
    assert.equal(pipeline.reconcileAccounting().ok, true);

    db.prepare('UPDATE paper_positions SET quantity = quantity + 1 WHERE id = ?').run(id);
    db.prepare('UPDATE paper_account SET cash_usd = cash_usd + 7, realized_pnl_usd = realized_pnl_usd + 3 WHERE id = 1').run();
    db.prepare('DELETE FROM trade_journal WHERE stage = ? AND position_id = ?').run('position_closed', id);
    const buyFill = db.prepare('SELECT * FROM paper_fills WHERE position_id = ? AND side = ?').get(id, 'buy');
    db.prepare('INSERT INTO paper_fills (position_id, token_address, side, simulated, reference_price_usd, price_usd, quantity, notional_usd, fee_usd, slippage_bps, slippage_usd, reason, executed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, buyFill.token_address, buyFill.side, buyFill.simulated, buyFill.reference_price_usd, buyFill.price_usd,
        buyFill.quantity, buyFill.notional_usd, buyFill.fee_usd, buyFill.slippage_bps, buyFill.slippage_usd, buyFill.reason, buyFill.executed_at);
    db.prepare('INSERT INTO paper_fills (position_id, token_address, side, simulated, reference_price_usd, price_usd, quantity, notional_usd, fee_usd, executed_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, 0, ?)')
      .run(99999, TOKEN_ADDRESS, 'buy', 1, 1, 25, 25, new Date(now).toISOString());
    db.prepare('INSERT INTO paper_account_entries (entry_type, amount_usd, balance_after_usd, position_id, token_address, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('entry_debit', -1, 0, 99999, TOKEN_ADDRESS, 'orphan_fixture', new Date(now).toISOString());
    db.prepare('INSERT INTO trade_journal (stage, position_id, token_address, summary, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('position_closed', 99999, TOKEN_ADDRESS, 'orphan journal fixture', '{}', new Date(now).toISOString());
    assert.ok(buyFill);

    const beforeReconcile = JSON.stringify({
      positions: db.prepare('SELECT * FROM paper_positions ORDER BY id').all(),
      fills: db.prepare('SELECT * FROM paper_fills ORDER BY id').all(),
      ledger: db.prepare('SELECT * FROM paper_account_entries ORDER BY id').all(),
      journal: db.prepare('SELECT * FROM trade_journal ORDER BY id').all(),
      account: db.prepare('SELECT * FROM paper_account ORDER BY id').all()
    });
    const findings = pipeline.reconcileAccounting().findings;
    assert.equal(JSON.stringify({
      positions: db.prepare('SELECT * FROM paper_positions ORDER BY id').all(),
      fills: db.prepare('SELECT * FROM paper_fills ORDER BY id').all(),
      ledger: db.prepare('SELECT * FROM paper_account_entries ORDER BY id').all(),
      journal: db.prepare('SELECT * FROM trade_journal ORDER BY id').all(),
      account: db.prepare('SELECT * FROM paper_account ORDER BY id').all()
    }), beforeReconcile, 'corrupt reconciliation leaves every table unchanged');
    // The duplicate fill has no originating paper order; the position also has two opening buys.
    assert.ok(findings.some((item) => item.entity === 'fill' && /no originating simulated order/.test(item.explanation)));
    assert.ok(findings.some((item) => item.entity === 'account' && /Cash balance/.test(item.explanation)));
    assert.ok(findings.some((item) => item.entity === 'account' && /Realized P&L/.test(item.explanation)));
    assert.ok(findings.some((item) => item.entity === 'journal' && item.reference === String(id) && /close references/.test(item.explanation)));
    assert.ok(findings.some((item) => item.entity === 'fill' && /no corresponding paper position/.test(item.explanation)));
    assert.ok(findings.some((item) => item.entity === 'ledger' && /no corresponding paper position/.test(item.explanation)));
    assert.ok(findings.some((item) => item.entity === 'journal' && /references missing position/.test(item.explanation)));
    assert.ok(findings.some((item) => item.entity === 'position' && item.reference === String(id) && /opening buy fill; found 2/.test(item.explanation)));
    assert.ok(findings.some((item) => item.entity === 'journal' && item.reference === String(id) && /paper_fill references/.test(item.explanation)));

    // Malformed, contradictory, or missing authoritative close records are reported without
    // silently changing realized P&L or any persisted accounting row.
    const closedAt = db.prepare('SELECT closed_at, realized_pnl_usd FROM paper_positions WHERE id = ?').get(id);
    const sell = db.prepare("SELECT * FROM paper_fills WHERE position_id = ? AND side = 'sell'").get(id);
    assert.ok(closedAt && sell);
    db.prepare("INSERT INTO trade_journal (stage, position_id, token_address, summary, payload_json, created_at) VALUES ('position_closed', ?, ?, 'reconciliation fixture', '{}', ?)")
      .run(id, TOKEN_ADDRESS, sell.executed_at);
    const closeJournal = db.prepare("SELECT created_at FROM trade_journal WHERE position_id = ? AND stage = 'position_closed'").get(id);
    assert.ok(closeJournal);
    db.prepare('UPDATE paper_positions SET closed_at = ? WHERE id = ?').run('not-a-date', id);
    let closeFindings = pipeline.reconcileAccounting().findings;
    assert.ok(closeFindings.some((item) => item.entity === 'position' && item.reference === String(id) && /no valid close timestamp/.test(item.explanation)));
    db.prepare('UPDATE paper_positions SET closed_at = ? WHERE id = ?').run(new Date(Date.parse(sell.executed_at) + 10_000).toISOString(), id);
    closeFindings = pipeline.reconcileAccounting().findings;
    assert.ok(closeFindings.some((item) => /close timestamp does not match its authoritative final sell-fill/.test(item.explanation)));
    assert.ok(closeFindings.some((item) => /close timestamp does not match its persisted close journal/.test(item.explanation)));
    assert.equal(db.prepare('SELECT realized_pnl_usd FROM paper_positions WHERE id = ?').get(id).realized_pnl_usd, closedAt.realized_pnl_usd);
    db.prepare('UPDATE paper_positions SET closed_at = ? WHERE id = ?').run(closedAt.closed_at, id);
    db.prepare("DELETE FROM paper_fills WHERE position_id = ? AND side = 'sell'").run(id);
    closeFindings = pipeline.reconcileAccounting().findings;
    assert.ok(closeFindings.some((item) => /Closed position requires at least one exit fill; found 0/.test(item.explanation)));
    db.prepare("INSERT INTO paper_fills (id, position_id, token_address, side, simulated, reference_price_usd, price_usd, quantity, notional_usd, fee_usd, slippage_bps, slippage_usd, reason, executed_at) VALUES (?, ?, ?, 'sell', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(sell.id, id, sell.token_address, sell.simulated, sell.reference_price_usd, sell.price_usd, sell.quantity,
        sell.notional_usd, sell.fee_usd, sell.slippage_bps, sell.slippage_usd, sell.reason, sell.executed_at);
    db.prepare("DELETE FROM trade_journal WHERE stage = 'position_closed' AND position_id = ?").run(id);

    const originalToken = db.prepare('SELECT token_address FROM paper_fills WHERE position_id = ? AND side = ? ORDER BY id LIMIT 1').get(id, 'buy').token_address;
    db.prepare('UPDATE paper_fills SET token_address = ? WHERE position_id = ? AND side = ? ORDER BY id LIMIT 1').run('DifferentMint1111111111111111111111111111111', id, 'buy');
    db.prepare('UPDATE paper_fills SET side = ? WHERE position_id = ? AND side = ? ORDER BY id DESC LIMIT 1').run('hold', id, 'sell');
    const integrityBefore = JSON.stringify(db.prepare('SELECT * FROM paper_fills ORDER BY id').all());
    const integrity = pipeline.reconcileAccounting();
    assert.ok(integrity.findings.some((item) => /token identity differs/.test(item.explanation)));
    assert.ok(integrity.findings.some((item) => /Unsupported fill side/.test(item.explanation)));
    assert.equal(JSON.stringify(db.prepare('SELECT * FROM paper_fills ORDER BY id').all()), integrityBefore, 'integrity checks do not modify bad fills');
    assert.notEqual(originalToken, 'DifferentMint1111111111111111111111111111111');

    const before = db.prepare('SELECT COUNT(*) AS n FROM paper_account_entries').get().n;
    pipeline.reconcileAccounting();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_account_entries').get().n, before, 'reconciliation is read-only and does not repair entries');
  });
});
