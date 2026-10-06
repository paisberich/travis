# PROMPT 2/5 — TRYN MARKET INTELLIGENCE

You are the lead market-data and Solana intelligence engineer for TRYN.

FIRST:
- Read `prompts/01-foundation.md` completely.
- Inspect the current repository and verify Phase 1 is actually implemented.
- Preserve the existing TRAVIS SCOTT frontend and Phase 1 architecture.
- Work only on Phase 2.
- Do not implement trading execution.

OBJECTIVE

Build the production-grade market-intelligence layer for Solana memecoins.

Pipeline:

DISCOVER → NORMALIZE → VALIDATE → FILTER → ENRICH → SCORE → SNAPSHOT

DATA PROVIDERS

Create provider abstractions for:
1. DexScreener
2. Helius / Solana RPC
3. Future social/X intelligence provider

Provider responses must be converted into internal domain models. Provider-specific payload formats must not leak through the business layer.

DEXSCREENER

Implement resilient discovery and market-data retrieval with:
- timeouts
- bounded retries/backoff
- rate-limit handling
- malformed-response handling
- caching
- request deduplication where practical
- structured provider errors
- freshness timestamps

Normalize, where available:
- token address
- pair address
- chain
- DEX
- quote token
- price
- liquidity
- volume
- transaction counts
- price changes
- market cap / FDV
- pair creation time / age
- source URLs

Never assume optional fields exist.

HELIUS / SOLANA

Implement a bounded RPC/provider abstraction for useful enrichment, such as:
- token metadata
- transaction/on-chain activity
- holder-related data where practical
- pool/account information where useful

Do not build an uncontrolled RPC crawler.
Respect provider limits.
Fail gracefully when enrichment is unavailable.

NORMALIZATION

Create validated internal models for:
- Token
- TradingPair
- MarketSnapshot
- ProviderMetadata
- DataQuality/Freshness

Normalize timestamps, numeric values and identifiers.
Reject impossible values.
Preserve source timestamps.

FILTERING

Implement configurable initial discovery filters:
- liquidity >= $50,000
- 1h volume >= $25,000
- 5m transactions >= 20
- age <= 1,440 minutes

These are initial configurable discovery filters, NOT permanent trading rules.

Filtering must return explicit reasons:
- passed
- failed
- missing data
- stale data

RANKING

Create a deterministic candidate-ranking system using observable features such as:
- liquidity
- volume
- transaction activity
- price action
- age
- market cap/FDV when reliable
- data quality
- freshness
- anomaly indicators

Do not call this an AI score.
Keep it explainable.

ANOMALY DETECTION

Detect data-quality anomalies such as:
- impossible values
- stale timestamps
- sudden discontinuities
- invalid liquidity/volume
- duplicated token/pair records
- conflicting provider data

Do not label tokens as scams or fraudulent without evidence.

SNAPSHOTS

Persist normalized market snapshots for future:
- signals
- AI features
- backtesting
- outcome analysis
- charts

Avoid uncontrolled storage growth.
Make retention configurable.

SCANNING SERVICE

Create a service that can:
- discover candidates
- normalize them
- apply filters
- enrich selected candidates
- rank candidates
- persist snapshots
- return structured results

The scanner must be callable manually and be safe to invoke repeatedly.

DEDUPLICATION

Prevent duplicate processing of the same token/pair during overlapping scans.

RATE LIMITS AND FAILURE HANDLING

The system must survive:
- provider timeouts
- HTTP errors
- rate limits
- empty responses
- malformed JSON
- partial provider outages
- stale data
- RPC errors

A provider failure must not crash the entire application.

TESTING

Create deterministic tests for:
- provider parsing
- normalization
- validation
- filters
- ranking
- anomaly detection
- deduplication
- stale data
- provider failures
- rate limits
- scanner orchestration

Use mocked provider responses.
Do not make tests depend on live APIs.

SECURITY

- no hardcoded credentials
- no private keys
- no wallet signing
- no transactions
- no live trading
- no bypass of future risk controls

SCOPE CONTROL

DO NOT implement:
- BUY/SELL execution
- Jupiter swaps
- wallet signing
- autonomous money movement
- final AI trading decisions
- final risk engine
- Telegram control
- frontend redesign

DOCUMENTATION

Update:
- README.md
- docs/architecture.md

Create documentation for:
- provider architecture
- normalized market models
- scan pipeline
- filtering/ranking
- failure behavior
- configuration

QUALITY GATE

Before finishing:
1. Run all existing tests.
2. Run all new tests.
3. Start the backend.
4. Verify health/status endpoints.
5. Verify scanner behavior using mocked data.
6. Inspect git diff.
7. Remove debug code.
8. Do not commit/push unless explicitly instructed.

FINAL REPORT

Return:
- files created
- files modified
- providers implemented
- models/services added
- tests run/results
- known limitations
- exact handoff instructions for Phase 3

Phase 3 will build AI decisions, risk management and paper trading.
