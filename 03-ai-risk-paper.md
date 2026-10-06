# PROMPT 3/5 — TRYN AI DECISION, RISK ENGINE AND PAPER TRADING

You are the lead quantitative-systems and risk-engineering developer for TRYN.

FIRST:
- Read `prompts/01-foundation.md`.
- Read the current repository implementation.
- Verify Phase 1 and Phase 2 before changing anything.
- Preserve existing architecture and frontend.
- Work only on Phase 3.

OBJECTIVE

Build the intelligence-to-paper-trading pipeline:

MARKET DATA
→ FEATURES
→ AI ANALYSIS
→ DECISION
→ INDEPENDENT RISK GATE
→ PAPER EXECUTION
→ POSITION
→ MONITOR
→ OUTCOME

There must be NO live trading.

AI DECISION ENGINE

Create an AI decision layer that consumes structured market features rather than raw uncontrolled provider payloads.

Supported decisions:
- BUY
- WAIT
- REJECT
- EXIT

Every decision must contain structured fields such as:
- decision
- confidence
- rationale
- supporting signals
- timeframe
- invalidation conditions
- proposed entry
- proposed stop
- proposed targets
- proposed position size
- timestamp
- model/provider metadata

The AI must be allowed to say WAIT or REJECT.
Do not force trades.

AI output must be schema-validated.
Malformed AI output must fail safely.

MODEL ABSTRACTION

Do not hardwire the system to one AI provider.
Create a provider interface so the model can later be changed.

Secrets remain in environment variables.

FEATURE LAYER

Create a deterministic feature layer from Phase 2 data.

Features may include:
- liquidity
- volume
- transaction activity
- price changes
- market-cap/FDV
- token age
- data freshness
- anomaly indicators
- market regime/context where available

Do not invent unavailable values.

RISK ENGINE

The risk engine is independent from the AI.

AI proposes.
Risk engine decides whether the proposal is permitted.

Implement configurable controls such as:
- maximum position size
- maximum portfolio exposure
- maximum number of simultaneous positions
- maximum daily loss
- maximum trade loss
- minimum liquidity
- maximum slippage
- stale-data rejection
- cooldown after losses
- duplicate-signal prevention
- emergency kill switch
- system OFF/PAPER/LIVE state validation

The risk engine must be able to reject an AI BUY.

The AI must NEVER override the risk engine.

PAPER TRADING

Implement a realistic paper execution engine using live market data but no real transactions.

Paper execution must model, where possible:
- entry price
- exit price
- slippage
- fees
- position sizing
- partial fills if the model requires them
- realized P&L
- unrealized P&L
- exposure
- timestamps

Do not pretend paper results are equivalent to real execution.

POSITION MANAGEMENT

Implement paper positions with:
- open/closed state
- entry
- current price
- size
- stop
- targets
- unrealized P&L
- realized P&L
- exit reason
- lifecycle timestamps

OUTCOME TRACKING

Record outcome checkpoints at:
- 1 minute
- 5 minutes
- 15 minutes
- 30 minutes
- 60 minutes

If data is unavailable, record that fact rather than inventing an outcome.

TRADE JOURNAL

Every paper decision/trade should be auditable:
- market snapshot reference
- features
- AI decision
- risk decision
- execution result
- position lifecycle
- final outcome

BACKTESTING FOUNDATION

Create interfaces/components that allow future historical replay.
Do not build a massive backtesting framework yet.

SAFETY

The following must remain impossible by default:
- private-key signing
- transaction broadcasting
- real wallet movement
- Jupiter live execution
- live order placement

LIVE mode must remain disabled.

FAILURE HANDLING

Test:
- invalid AI response
- AI timeout
- provider outage
- stale market data
- insufficient liquidity
- excessive slippage
- duplicate signal
- daily loss limit reached
- position limit reached
- kill switch
- process restart
- database failure

On uncertainty, fail closed.

TESTING

Create unit and integration tests for:
- feature calculation
- AI schema validation
- decision handling
- risk rules
- paper fills
- P&L
- position lifecycle
- outcome checkpoints
- kill switch
- exposure limits

Use deterministic fixtures.

DOCUMENTATION

Update architecture documentation with:
- decision pipeline
- AI boundary
- risk boundary
- paper execution
- position lifecycle
- outcome tracking

SCOPE CONTROL

DO NOT implement:
- live trading
- wallet signing
- Jupiter execution
- Telegram
- frontend redesign
- autonomous production deployment

QUALITY GATE

Run the complete test suite and demonstrate a complete paper-trade lifecycle using deterministic test data.

Do not commit/push unless explicitly instructed.

FINAL REPORT

Return:
- architecture changes
- decision schema
- risk controls
- paper-trading behavior
- tests/results
- remaining risks
- exact handoff for Phase 4
