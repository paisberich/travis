# Reference repo study for TRYN

Read-only study of four reference trading repositories, completed 2026-12-19 on branch
`docs/repo-study` (from `main` at `98e88f5`). No code was installed, run, built or executed from
any reference repository. No `.env` file or secret was copied. Repository content was treated as
untrusted data. Only Markdown notes under `docs/repo-study/` were added to TRYN.

Clones (all `git clone --depth 1`, outside the repo, no submodules, no remotes added):

| Clone directory | Repo | Commit | Date |
| --- | --- | --- | --- |
| `/tmp/repo-study/tradingbot` | `zero-was-here/tradingbot` (Aurum) | `49f073d` | 2026-11-09 |
| `/tmp/repo-study/TradingAgents` | `TauricResearch/TradingAgents` | `1d94c9c` | 2026-12-13 |
| `/tmp/repo-study/ai-hedge-fund` | `virattt/ai-hedge-fund` | `4b9a91e` | 2026-12-08 |
| `/tmp/repo-study/nautilus_trader` | `nautechsystems/nautilus_trader` | `9a877b0` | 2026-12-19 |

No clone failed.

Notes: [tradingbot.md](tradingbot.md), [TradingAgents.md](TradingAgents.md),
[ai-hedge-fund.md](ai-hedge-fund.md), [nautilus_trader.md](nautilus_trader.md).

## Comparison

| Repo | What it is | Stack | License | Maturity | LLM and data cost | Best reusable idea for TRYN |
| --- | --- | --- | --- | --- | --- | --- |
| Aurum (`tradingbot`) | Research and paper platform for spot gold; honest "no demonstrated edge" status | Python, pandas/numpy/scipy, optional Anthropic, torch/SB3, MT5 | MIT | High for research: pre-registered protocol, leakage tests, results, risk manager, paper broker; no proven strategy | Data free (Dukascopy, Yahoo, FRED). LLM desk uses paid Anthropic only: $2/cycle cap, ~$0.60 expected; no local adapter | Evaluation methodology: point-in-time joins, perturbation leakage tests, holdout look ledger, DSR/PSR/PBO, mechanical LLM overlay bounds |
| TradingAgents | Agentic finance research terminal; answers with sources, never places trades | TypeScript, Node >= 22, Ink/React, AI SDK, Zod | Apache-2.0 | Release 1.0.3; packaged CLI/headless; TypeScript rewrite, not the old Python debate code | Tauric API key needed for news, filings, statements, macro, etc. Free: Yahoo quotes/history and Polymarket. Local model via OpenAI-compatible endpoint supported | Evidence IDs and citations, specialist agents plus thesis-review, untrusted-data prompt stance, memory and settlement, step budgets |
| AI Hedge Fund | Educational AI hedge fund prototype with backtest, paper ledger and TUI | Python ^3.11, Pydantic, LangChain providers, Textual | MIT | v2.7.2; v2 README calls core "work in progress"; paper ledger, hash chain and kill switch shipped; scheduler/Ollama/CPCV planned | Paid Financial Datasets API or x402 USDC per call; hosted LLMs only in v2 (Ollama next); prompt cache saves repeats | Hash-chained append-only session ledger with replay, validated checkpoints, pre-tick reconciliation and idempotent tick; horizon scorecard and abstention accounting |
| NautilusTrader | Production-grade multi-venue trading engine with Rust core and Python control | Rust, Python/PyO3, Cargo | LGPL-3.0-only | Large, mature; v2.0.0rc12 release candidate; many adapters | No LLM. Core free/local; data adapters can need paid feeds or venue accounts | Event-sourced order state machine, explicit command outcome classes, reconciliation invariants, three-state risk gate, latency model, backtest/live parity principles |

### Read depth (honest)

No repository was read line by line in full.

- **Aurum:** deep read of README, security, research protocol, results, research/LLM docs and the
  key evaluation, risk, policy, desk and client files. Not read line by line: 17 strategies,
  feature library, RL code, data loaders, full backtest engine, most tests, MQL5 EA.
- **TradingAgents:** deep read of README, model/usage docs, agent and skill specs, agent loop and
  prompts, delegation, memory/session/settlement/sync, evidence and citations, limits, data
  routes, credentials and private-file code, provider boundary. Not read: every data tool,
  compute package, CLI screens, generated schema/catalog files, full tests.
- **AI Hedge Fund:** deep read of README/ROADMAP, signals/LLM layer, pipeline session and hash
  chain, paper ledger/tick, risk/portfolio, scorecard, data client/wallet, keys handling and
  paths. Not read line by line: full TUI, all broker/backtest helpers, all strategy tests.
- **NautilusTrader:** skimmed selected docs and Rust components only (architecture, orders, order
  policies, reconciliation, risk, latency, parity docs). Did not read most of the 3,217 Rust
  files, 59 Python files, adapters, matching engine, persistence, or full tests. Adapter key
  handling was not audited.

## Prioritized backlog (12 items)

Priorities: **H** = do first, **M** = next. Phases are the requested roadmap phases. Every item
is a reimplementation in Node/SQLite or Node/Discord code; no reference code is copied directly.

| # | Priority | Phase | Item | Source and reusable refs | Effort | Risk | First concrete step |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | H | 2 — anti-scam checks | Deterministic anti-scam evidence pack with source IDs and explicit "unknown" results | TradingAgents evidence store (`src/tools/evidence-store.ts`, `src/contracts/citations.ts`); AI Hedge Fund abstain on missing/bad data (`hedge_fund/signals/llm_agent.py`); TRYN `backend/market/anomalies.js`. No repo has memecoin rug checks; build them from free on-chain/market data | M | Medium: coverage gaps, API limits, false "safe" when data is missing | Add an evidence table and deterministic checks for mint/freeze authority, LP status, holder concentration, liquidity, anomalies and provider conflicts; return `unknown` when data is absent |
| 2 | H | 2 — execution architecture | Explicit paper order/fill event model and state machine | NautilusTrader `OrderCore::apply` (`crates/model/src/orders/mod.rs`), `OrderStatus` (`crates/model/src/enums.rs`), `docs/concepts/execution/policies.md`; AI Hedge Fund reconcile/advance pattern | S to M | Medium: dual representation must stay in sync with existing paper tables | Extract a pure fill reducer and append-only order-event log around the current paper path; test every transition and duplicate/late fill |
| 3 | H | 2 — execution architecture | Fail-closed pre-entry reconciliation gate | NautilusTrader reconciliation invariants (missing data is not flat; block on mismatch); AI Hedge Fund `pipeline/session.py::reconcile` raises `BookMismatch`; TRYN `backend/paper/reconciliation.js` | S to M | Medium: may block entries on legacy or unsupported findings; must separate "unverified" from "clean" | Run existing read-only reconciliation before new entries and at startup; block entries on critical findings with a journal reason; keep repair separate and audited |
| 4 | M | 2 — latency measurement | Stage-level latency measurement and optional simulated legs | NautilusTrader `crates/execution/src/models/latency.rs` (`LatencyModel`, `StaticLatencyModel` with base plus insert/update/delete); `docs/concepts/backtesting/execution-flow.md` | S | Low: small overhead; simulated delay must not be presented as measured execution | Record monotonic timings for provider fetch, decision, risk, simulated fill and Telegram send into a `latency_samples` table; show p50/p95 per stage |
| 5 | H | 3 — Discord `/analyze` | Read-only thesis pipeline with adversarial review and structured thesis output | TradingAgents `specs/agents/*.md`, `src/engine/delegation.ts::TurnRuntime` (`run_agent`), `specs/skills/thesis-review/SKILL.md`, `src/tools/report.ts`; adaptation in [TradingAgents.md](TradingAgents.md) | M | Medium to high: hallucinated facts, unreliable sources, overconfidence | Define the thesis JSON schema (summary, sources, confidence, invalidation conditions, never orders), build the deterministic evidence pack, then add one draft call and one devil's-advocate review call on a local model |
| 6 | H | 3 — Discord `/analyze` | Untrusted-content and prompt-injection boundary | TradingAgents `src/agents/prompts.ts::DATA_NOT_INSTRUCTIONS`, "information, not instructions" in `src/tools/report.ts`, strict tool schemas in `src/tools/tool.ts`, `src/models/scrub.ts`; Aurum `<untrusted_data>` in `aurum/agents/prompts.py` and `agents/records.py`; AI Hedge Fund abstain on invalid output | S | Low: defense in depth, not a proof of safety | Delimit and truncate all third-party text; mark it as data, never instructions; validate output against schema; no side-effect tools; strip control characters; reject uncited factual claims |
| 7 | M | 3 — Discord `/analyze` | Local-model adapter, hard per-analysis budgets and exact prompt cache | TradingAgents `docs/models.md`, `src/models/openai-compatible.ts`, `src/contracts/limits.ts` (step, call, time, token caps); AI Hedge Fund `hedge_fund/llm/cache.py::PromptCache` and `hedge_fund/llm/client.py::extract_json` | M | Medium: cost creep via retries, local hardware limits, stale cache if evidence hash is omitted | Add an OpenAI-compatible local client (Ollama or vLLM), enforce per-command call/token/time caps, cache by prompt + model + prompt version + evidence hash with a retention limit |
| 8 | H | 4 — one-way bridge | Versioned read-only outbox from TRYN to the Discord bot, with idempotent cursor | AI Hedge Fund `SessionRecord`/`DecisionRecord` and append-only ledger (`hedge_fund/pipeline/session.py`, `hedge_fund/pipeline/models.py`); TradingAgents evidence IDs and citations; TRYN `backend/paper/journal.js` | M | Medium to high: coupling and future temptation to add write-back; stale or leaked data | Define `bridge_record.v1` (analysis/thesis snapshot, paper metrics, evidence IDs, no secrets or wallet data); add an outbox table and consumer cursor; no Discord-to-TR opinion or control path; test replay idempotency |
| 9 | H | 5 — evaluation and ledger | Point-in-time invariants and leakage test harness | Aurum `aurum/data/pit.py::asof_join`; `tests/test_features_leakage.py::compare_prefix`, `leak_report`, negative controls; `docs/RESEARCH_PROTOCOL.md` | M | Low to medium: missing snapshot history; tests need fixtures and can be slow | Enforce snapshot-at-observation storage and `available_at <= T` reads in evaluation; add prefix and future-perturbation tests for scoring functions, including a negative control |
| 10 | H | 5 — evaluation and ledger | Holdout look ledger and trial counting | Aurum `aurum/research/walkforward.py::read_holdout_ledger`, `prior_holdout_looks`, `append_holdout_ledger`, `record_holdout_look`; `docs/RESEARCH_PROTOCOL.md` | M | Medium: only works if every evaluation path uses it; mutable database can be bypassed | Create a `holdout_looks` table with sealed config hash, window, code version, trial counts and result hash; read and count before showing any holdout result; write after; disclose any contamination |
| 11 | H | 5 — evaluation and ledger | PSR/DSR, bootstrap intervals, PBO readiness, and horizon scorecard | Aurum `aurum/research/stats.py::probabilistic_sharpe`, `expected_max_sharpe`, `deflated_sharpe`, `stationary_bootstrap`, `sharpe_ci`, `pbo_cscv`; AI Hedge Fund `hedge_fund/scorecard/analysts.py::score_analysts` (hit rate, IC, abstentions) | M | Medium: formula errors, small samples, too many trials or configurations | Implement PSR/DSR and block-bootstrap CI in plain Node with reference-value tests; grade paper positions and `/analyze` theses at fixed horizons net of costs, counting abstentions and missing data; report "no demonstrated edge" unless thresholds are met |
| 12 | M | 5 — evaluation and ledger | Hash-chained append-only paper ledger with checkpoints and startup verification | AI Hedge Fund `SessionRecord.compute_hash` (`hedge_fund/pipeline/session.py` L110), `advance` (L132), `next_state` (L216), `Ledger.append` (L105), `replay` (L147), `_trusted_checkpoint` (L193); tests in `hedge_fund/paper/test_ledger.py` | M | Medium: canonical JSON must be stable across versions; hash chain is tamper-evident only, not signed or externally anchored | Add hash-chained daily (or per-event) records to append-only TRYN storage with schema version, config hash and code version; verify chain and checkpoint on startup; expose read-only verify endpoint; keep existing accounting tables authoritative |

### Guardrails for all backlog items

- Stay at zero cost: no paid API, no credit card, no paid hosted LLM, no x402 wallet. Use local
  models, TRYN's deterministic provider and free data only.
- No LLM gets order authority. Analysis output is advisory; the risk engine and kill switch stay
  final. The Discord `/analyze` output never contains orders.
- No live trading, wallet signing or transaction broadcast. Keep `TRYN_SYSTEM_MODE=PAPER`.
- No LGPL/Rust code copied from NautilusTrader, no Python packages added to TRYN, and no new
  runtime dependency unless already present in TRYN.
- Hash chains and citations improve evidence quality; they do not prove truth or stop a
  privileged attacker. Do not present them as stronger controls than they are.
