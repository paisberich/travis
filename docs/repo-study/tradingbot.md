# Aurum — `zero-was-here/tradingbot`

Study snapshot: commit `49f073d` (2026-11-09), shallow clone at `/tmp/repo-study/tradingbot`.
Read-only study: no dependency was installed and no code was run.

## Purpose and maturity

- `README.md` describes v2 as an "institutional-style systematic trading stack for spot gold":
  point-in-time market data, a leakage-tested feature library, 17 strategies, a systematic and an
  optional LLM trading desk, risk management, simulation and a paper/live runner.
- The same `README.md` has an **"Honest status"** section: no strategy has demonstrated a
  statistically significant edge. It reports a best walk-forward deflated Sharpe ratio of 0.05
  against a 0.95 acceptance bar. The repository is presented as a research and paper-trading
  platform, not as a proven profitable system.
- Maturity is high for a research codebase: pre-registered protocol (`docs/RESEARCH_PROTOCOL.md`),
  published results (`docs/RESULTS.md`), long research notes (`docs/research.md`), LLM desk design
  (`docs/llm-desk.md`), security notes (`SECURITY.md`) and a large test suite under `tests/`.
- `README.md` marks the older v1 code as legacy, with leakage and live-trading problems. It also
  warns that `mt5_ea/GoldHedgerPro_v4.mq5` has unbounded tail risk and resets state. Do not reuse
  either.

## License

MIT, in `LICENSE` ("Copyright (c) 2025 zero-was-here").
Factual reuse note: MIT permits use, modification, distribution and sublicensing if the copyright
and permission notice are kept, and the software is provided "as is". This is not legal advice.

## Architecture

| Layer | Paths | Role |
| --- | --- | --- |
| Data | `aurum/data/pit.py` (`asof_join`), `dukascopy.py`, `macro.py`, `loaders.py`, `resample.py` | Loads bars and macro data and joins them by availability time. |
| Features and labels | `aurum/features/`, `aurum/labels/triple_barrier.py` | 12 causal feature groups; barrier labels. |
| Strategies | `aurum/strategies/`, `aurum/models/` | 17 strategies (trend, mean reversion, breakout, macro, seasonal, ML, RL); volatility and regime models. |
| Portfolio | `aurum/portfolio/combiner.py`, `sizing.py` | Combines forecasts and sizes positions. |
| Risk | `aurum/risk/manager.py`, `var.py` | `StandardRiskManager`, limits, drawdown checks, persistent halt state. |
| Execution | `aurum/execution/costs.py`, `simulator.py` | Costs and event-driven simulated fills. |
| Backtest and research | `aurum/backtest/engine.py`, `aurum/research/splits.py`, `walkforward.py`, `stats.py`, `montecarlo.py` | Walk-forward splits, holdout ledger, PSR/DSR/PBO statistics. |
| LLM desk | `aurum/agents/desk.py`, `chief.py`, `specialists.py`, `policy.py`, `records.py`, `loop.py`, `usage.py`, `journal.py`, `client.py` | Bounded multi-agent overlay, validation, budgets and JSONL journals. |
| Live and paper | `aurum/live/broker.py`, `paper.py`, `mt5.py`, `oms.py`, `runner.py`, `state.py`, `monitor.py` | Paper broker, MT5 adapter, order manager, runner, state and monitoring. |
| Entry points | `aurum/cli.py`, `configs/*.yaml`, `tests/`, `docs/` | CLI, configuration and tests. |

## Evaluation methodology (specific questions)

### Point-in-time data

- `aurum/data/pit.py` defines the invariant: a row becomes usable only when
  `available_at <= T`. `asof_join` is a backward as-of join on availability time, keeps exact
  matches, and never backfills a future value.
- Market bars carry availability time; `aurum/data/macro.py` models publication lags for macro
  releases. Walk-forward folds pass only macro data available at the fold cutoff through
  `aurum/research/walkforward.py::_pit_macro`.

### Leakage tests

- `tests/test_features_leakage.py` compares a feature prefix computed on full data with the same
  prefix computed after truncating or perturbing all data after `T` (`compare_prefix`,
  `leak_report`). It includes negative controls: deliberately leaky features must be flagged, and
  a causal control must pass.
- `tests/test_strategies_leakage.py` and `tests/test_final_e2e_leakage.py` extend the checks to
  strategies and the end-to-end pipeline. `README.md` also mentions a future-perturbation harness
  for every feature and strategy, and random-walk no-edge tests.

### Walk-forward and holdout handling

- `docs/RESEARCH_PROTOCOL.md` pre-registers the design: 3-year train and 6-month test windows,
  18 folds, purge equal to the maximum label horizon plus a 24-bar embargo, refit of every
  trainable component per fold, and a combiner fitted only on earlier out-of-sample forecasts
  (`plan_folds`, `_fit_fold_combiner` in `aurum/research/walkforward.py`).
- The protocol also pre-registers the pass condition: bar DSR above 0.95, a lower confidence bound
  above zero, and a positive holdout Sharpe. `docs/RESULTS.md` reports the outcome: for example
  `trend_core` has out-of-sample Sharpe -0.17, DSR 0.007, and holdout Sharpe 1.34 with a confidence
  interval that includes zero. The repository reports no qualified strategy.
- Holdout looks are tracked in a JSONL ledger by `aurum/research/walkforward.py`:
  `read_holdout_ledger`, `prior_holdout_looks`, `append_holdout_ledger` (flush and fsync),
  `record_holdout_look`, `_ledger_entry`, `_resolve_ledger`. The evaluation code reads the ledger
  before showing the holdout result and appends the look afterwards. Distinct config hashes that
  overlap the holdout window raise the trial count (`n_trials`); rerunning the same config does
  not. Synthetic and real data are kept separate. The docs call the ledger an audit trail, not a
  lock; `docs/RESULTS.md` discloses one earlier contamination.

### Deflated Sharpe and related statistics

`aurum/research/stats.py` implements:

- `probabilistic_sharpe` (PSR), `expected_max_sharpe` (the expected maximum Sharpe of N trials),
  and `deflated_sharpe` (DSR) at line 233.
- `pbo_cscv` (probability of backtest overfitting by combinatorially symmetric cross-validation).
- `stationary_bootstrap`, `sharpe_ci` (bootstrap confidence interval) and
  `min_track_record_length`.

`docs/research.md` gives the formulas and assumptions. The key design choice is that trial count
is explicit: base trials plus distinct prior holdout configurations. With small samples, DSR is
conservative by construction.

### Kill-switch persistence

- `aurum/risk/manager.py`: `RiskState` (line 127) and `_state_from_json` (line 158) use strict
  validation; bad types or missing fields are rejected. `StandardRiskManager._load` (line 278)
  fails closed and starts HALTED when the state file is missing or unreadable. `_persist`
  (line 294) writes a temporary file, fsyncs it, and replaces the state file atomically, only
  when state changes.
- `_kill_checks` (line 475) checks equity at or below zero, maximum drawdown and daily loss.
  `on_bar` (line 505) updates and persists state. `halt` (line 642) is a manual halt.
  `reset_halt(confirm="RESET")` (line 650) requires an exact confirmation string and re-bases peak
  equity and day start.
- Tests in `tests/test_risk_manager.py` cover persistence across manager instances, fail-safe
  behavior on a corrupt state file, and out-of-order time.
- Comparison with TRYN: TRYN already has durable fail-closed kill-switch state in SQLite
  (`backend/risk/state-store.js`, `getKillSwitch`, `setKillSwitch`, `recoverKillSwitch`) with
  audit rows and a bootstrap marker. The only extra idea worth taking is explicit re-basing on an
  authorized release.

### How the LLM overlay is bounded

- `aurum/agents/policy.py::DecisionPolicy.evaluate` (line 116) is the mechanical constraint. In
  overlay mode the LLM forecast is clipped to the range between zero and the quant forecast: it
  can reduce exposure, never flip the sign or increase it. Advisory mode records opinions only.
  Discretionary mode is capped by `max_abs_forecast`. On failure the policy can follow the quant
  model, veto, or hold, with a minimum-confidence rule. The result records requested value, final
  value, whether it was constrained, and the fallback used.
- `aurum/agents/records.py` validates the model's tool inputs with strict schemas and ranges;
  invalid inputs are returned to the model as tool errors instead of being silently clipped.
- `aurum/agents/desk.py::TradingDesk.run_cycle` runs one cycle. `aurum/agents/loop.py` bounds
  agent steps, terminal tools must be called alone in a turn, tool calls are capped, and
  `aurum/agents/usage.py::UsageLedger` enforces cost and token budgets before calls (soft limit
  80%, chief reserve 20%). `configs/desk_overlay.yaml` sets `max_cost_usd_per_cycle: 2.0`,
  `expected_cost_per_cycle_usd: 0.60`, `replay_max_cost_usd: 25.0`, `max_specialists_per_cycle`
  and prompt caching. A zero quant forecast skips the LLM cycle when configured.
- `aurum/live/runner.py` applies `_bound_desk_forecast` again before use and raises
  `desk_policy_violation` on mismatch. A halted book skips the desk. The risk manager still has
  final authority.
- Prompt-injection stance: model-visible data is wrapped in `<untrusted_data>` blocks in
  `aurum/agents/prompts.py` and labelled as data, not instructions. Tools are read-only.
  `tests/test_final_live_safety.py::test_prompt_injected_desk_cannot_flip_or_exceed_limits`
  (line 809) checks that an injected desk cannot flip or exceed limits.

## Concrete steps for the TRYN paper ledger

1. **Write and freeze the protocol first.** Before evaluating anything, record windows, purge and
   embargo rules, metrics, thresholds, the trial budget and what counts as an unattempted holdout.
   A short Markdown file plus version hash is enough.
2. **Add a holdout look ledger to SQLite.** Store one append-only row per look: timestamp, actor,
   config hash, data window, code version, trial count before and after, and a result hash. Read
   prior looks and compute `n_trials` before releasing a holdout result. Treat any distinct config
   touching the holdout window as a new trial.
3. **Enforce point-in-time reads.** Give every stored observation an `observed_at` (and
   `available_at` when a provider supplies one). Evaluation queries select only rows available at
   decision time. For memecoin data that providers restate or do not version, use TRYN's stored
   snapshots (`backend/market/snapshot-store.js` and migration `0009-trusted-observation-provenance`
   in `backend/db/index.js`) and never re-fetch history during evaluation.
4. **Add prefix and future-perturbation tests for scoring code.** For every scoring or signal
   function, assert that the result at `T` is identical when computed on truncated data and when
   all observations after `T` are replaced by random values. Add a negative control that must be
   caught. Run these in CI.
5. **Score with PSR/DSR, bootstrap intervals and trial count.** Implement the formulas from
   `aurum/research/stats.py` in plain Node with tests against known values. Compute Sharpe on net
   paper returns after fees and slippage. Report DSR, a block-bootstrap confidence interval, trial
   count and sample size. Add PBO/CSCV only when there are enough distinct configurations.
6. **Use explicit outcome checkpoints and abstentions.** Extend the existing checkpoint scoring in
   `backend/paper/outcomes.js` so missing observations stay `data_unavailable`, not invented
   prices. Record abstentions, open positions, fees, funding or holding costs, and the number of
   resolved outcomes. Grade each thesis at declared horizons.
7. **Stamp provenance on every evaluation record.** Include code version, config hash, prompt and
   model version, source observation IDs and a deterministic bootstrap seed. Evaluate holdout
   once per candidate; re-run only after a protocol amendment that explains why.
8. **Report "no demonstrated edge" by default.** Show Sharpe with its interval, DSR, trial count,
   number of holdout looks and sample size. Flag small samples as insufficient evidence. Do not
   rank configurations on the holdout.

## Worth porting

### (a) TRYN trading backend

| Item | What and exact references | Effort | Risk | Port or reimplement |
| --- | --- | --- | --- | --- |
| Holdout look ledger and trial counting | `aurum/research/walkforward.py::read_holdout_ledger`, `prior_holdout_looks`, `append_holdout_ledger`, `record_holdout_look`, `_ledger_entry`; protocol in `docs/RESEARCH_PROTOCOL.md`. | M | Medium: easy to bypass unless all evaluation paths use it; trial counting needs defined overlap rules. | Reimplement the idea in Node and SQLite. Do not port Python code. |
| PSR, DSR, bootstrap CI and PBO | `aurum/research/stats.py::probabilistic_sharpe` (L197), `expected_max_sharpe` (L212), `deflated_sharpe` (L233), `pbo_cscv` (L457), `stationary_bootstrap` (L674), `sharpe_ci` (L767). | M | Medium: numeric bugs, small samples and overlapping returns can give false confidence. | Reimplement pure math in JS; validate against reference values. Do not add numpy/scipy. |
| Point-in-time and leakage test harness | `aurum/data/pit.py::asof_join`; `tests/test_features_leakage.py::compare_prefix`, `leak_report`; negative controls at lines 172-239; `tests/test_strategies_leakage.py`, `tests/test_final_e2e_leakage.py`. | M | Low to medium: tests need snapshot fixtures; missing observations must be handled explicitly. | Reimplement tests for TRYN scoring functions and snapshots. |
| Mechanical bounding of LLM advice | `aurum/agents/policy.py::DecisionPolicy.evaluate` (L116), `aurum/agents/records.py`, `aurum/live/runner.py::_bound_desk_forecast`, test at `tests/test_final_live_safety.py:809`. | S to M | Low: a pure bound function catches model overreach; LLM cost and quality risk remain. | Reimplement the idea. Keep the existing deterministic TRYN provider as default; never let an LLM bypass the risk engine. |
| Parity test between evaluation and paper fills | `aurum/execution/simulator.py` (costs, next-open fills, stop-first intrabar rule); `tests/test_live_paper.py::test_paper_equals_simulator`; `tests/test_live_oms.py` (idempotent orders). | S to M | Medium: a shared path is needed; otherwise tests only compare two different models. | Reimplement as a golden-sequence test around TRYN's existing paper fill logic. |
| Strict halt reset with confirmation and re-basing | `aurum/risk/manager.py::reset_halt` (L650), `_state_from_json` (L158), `_persist` (L294), `_kill_checks` (L475). | S | Low if audited and authorized; re-basing resets loss counters by design. | Reimplement the reset semantics if TRYN's release flow needs it. TRYN already has fail-closed persistence in `backend/risk/state-store.js`. |

### (b) Discord knowledge/analysis bot

| Item | What and exact references | Effort | Risk | Port or reimplement |
| --- | --- | --- | --- | --- |
| Advisory-only policy layer | `aurum/agents/policy.py::DecisionPolicy` (advisory mode records opinions only; overlay clips to the quant range) and `aurum/agents/records.py` (strict input validation). Use the principle that an analysis bot has no executable action and cannot raise its own authority. | S | Low: clear boundary; it does not fix bad analysis quality. | Reimplement the idea in the bot's output layer. |
| Bounded, schema-validated research records | `aurum/agents/records.py`, `aurum/agents/journal.py::CycleJournal` (per-cycle JSONL, truncated strings), `aurum/agents/usage.py::UsageLedger` (cost and token caps before calls). | S to M | Medium: stored third-party text can carry injection payloads; cost caps are estimates; local storage only. | Reimplement with TRYN-owned JSON schemas and a SQLite archive. |
| Point-in-time evidence rule for historical claims | `aurum/data/pit.py::asof_join`; no-backfill rule. A historical /analyze claim may use only data observed at or before the stated time. | S | Low to medium: memecoin snapshots may be incomplete; answer must state missing data. | Reimplement idea. |

## Not worth porting

- **Gold-specific strategies, features and RL stack** (`aurum/strategies/`, `aurum/features/`,
  `aurum/rl/`): they target XAUUSD with macro and seasonal data, add torch/SB3/gymnasium
  dependencies, and the authors report no demonstrated edge. Wrong asset class and heavy.
- **Python data and backtest engine** (`aurum/data/dukascopy.py`, `aurum/backtest/engine.py`):
  pandas, numpy, scipy and pyarrow based; TRYN is Node and SQLite, with its own market and paper
  modules.
- **Live MT5 runner and EA** (`aurum/live/mt5.py`, `mt5_ea/GoldHedgerPro_v4.mq5`): Windows and
  MetaTrader only; the README warns of unbounded tail risk and state reset. TRYN is PAPER-only
  (`docs/security.md`).
- **Running the Anthropic trading desk as-is** (`aurum/agents/`): paid API dependency, Python SDK
  specific beta messages API, no local-model adapter shipped, and no proven value. Only the
  bounding and journaling patterns are useful. The offline `desk demo` and tests use a scripted
  fake client (`aurum/agents/testing.py`), not a local LLM.
- **Pickled artifacts**: `SECURITY.md` warns that loading untrusted pickle files can execute code;
  the optional HMAC key does not make repository-supplied pickles safe.
- **Legacy v1 code**: marked unsafe by the authors.

## Dependencies and running costs

- Python project (`pyproject.toml`): core dependencies numpy, pandas, scipy, scikit-learn, pyyaml,
  pyarrow, matplotlib and requests. Optional extras: `data` (yfinance), `rl` (torch, gymnasium,
  stable-baselines3), `agents` (anthropic>=1.8), `mt5` (MetaTrader5 on Windows), `viz` (plotly).
  Nothing was installed for this study.
- Market data is free: Dukascopy tick data, Yahoo Finance via yfinance and FRED macro series. These
  sources are rate-limited or slow; the README notes that data downloads are the slow part.
  Backtests, statistics and the paper simulator run locally at no cash cost.
- LLM desk: Anthropic only (`aurum/agents/client.py::make_default_client` builds
  `anthropic.Anthropic()`; `TradingDesk` accepts any object with `.beta.messages.create`).
  Budget defaults: `max_cost_usd_per_cycle` $3, or $2 in `configs/desk_overlay.yaml`; expected
  cost about $0.60 per planned cycle; replay cap $25 for 31 cycles. `UsageLedger` estimates cost
  from token usage. Actual billing comes from Anthropic. Cost per cycle grows with specialists,
  turns and ad-hoc specialist creation.
- **Zero-cost verdict:** the research, evaluation and paper-simulation parts fit zero cost. The
  LLM desk does not: it needs a paid Anthropic key and has no shipped local endpoint option. For a
  free desk, write a new Node adapter for a local model (for example an OpenAI-compatible server)
  and keep all numeric authority in deterministic code; do not use the Anthropic client.
- Free/open-source code under MIT; no paid data API is required.

## Security observations

- **Key handling:** secrets are environment-only. `SECURITY.md` and `.env.example` carry no real
  values; configuration validation rejects credential-like keys in YAML files. The LLM SDK reads
  credentials from the environment. Live trading defaults to dry-run and needs both
  `live.allow_live_real` and an explicit flag; irrelevant to TRYN, which has no live mode.
- **Historic exposure:** `SECURITY.md` states that a MetaAPI token from v1 was exposed in git
  history and must be revoked if ever used. This clone was not inspected for deleted secrets and
  no `.env` file was copied.
- **Untrusted content and prompt injection:** LLM inputs come from the point-in-time data provider
  and operator context, wrapped in `<untrusted_data>` with an explicit data-not-instructions rule
  (`aurum/agents/prompts.py`). Tools are read-only. Model output is schema-validated and clipped
  mechanically; the risk manager keeps final authority; a prompt-injection test exists. Residual
  exposure: text fields from market or macro sources are still untrusted content; the desk can be
  wrong within its clipped range; replay evaluation can suffer memorization, which anonymization
  reduces but does not remove.
- **Journals and artifacts:** journals truncate long strings and are described as market/decision
  data only. Never unpickle untrusted artifacts; pickle loading is code execution. The optional
  artifact HMAC (`AURUM_ARTIFACT_KEY`) is a control for trusted pipelines, not a sandbox.
- **Supply chain:** `anthropic` and optional ML packages are external dependencies; none were
  installed or executed here.

## Scope of this read

Deep read: `README.md`, `SECURITY.md`, `docs/RESEARCH_PROTOCOL.md`, `docs/RESULTS.md`,
`docs/llm-desk.md`, `docs/research.md` evaluation/LLM sections, and the key source files cited
above (`pit.py`, `walkforward.py`, `stats.py`, `risk/manager.py`, `agents/policy.py`,
`agents/records.py`, `agents/desk.py` constructor/cycle, `agents/client.py`).

Not read line by line: all 17 strategies, the feature library, the RL trainer, data loaders, full
backtest engine, CLI, most tests, and the MQL5 EA file. No claim is made about those parts beyond
what the README and docs state.
