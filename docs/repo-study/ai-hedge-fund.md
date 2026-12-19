# AI Hedge Fund — `virattt/ai-hedge-fund`

Study snapshot: commit `4b9a91e` (2026-12-08), version 2.7.2, shallow clone at
`/tmp/repo-study/ai-hedge-fund`. Read-only study: no dependency was installed and no code was run.

## Purpose and maturity

- Root `README.md` describes the project as a proof of concept for an AI-powered hedge fund for
  education and research, and states that it does not actually make trades or give investment
  advice. It ships the `aihf` CLI and TUI with backtest, paper and research features.
- `hedge_fund/README.md` labels the v2 core "Status: Work in progress. A ground-up rebuild of the
  engine, developed alongside the shipped v1 app (`src/`, `app/`) but not yet wired into it."
  The v1 `src/` and `app/` trees are not in this clone; the code here is the `hedge_fund/` package.
- `ROADMAP.md` marks these as shipped: one `advance` path shared by backtest and paper, a
  hash-chained append-only paper ledger, a paper kill switch, broker reconciliation before each
  tick, an idempotent `aihf paper tick`, the TUI, and the transaction-cost model. It lists the
  scheduler, Ollama/free local LLM path, CPCV/PBO validation gate, market-impact model and
  observability as planned. `hedge_fund/validation/` is not yet implemented in this commit.
- Maturity is good for a versioned prototype: typed Pydantic models, deterministic replay,
  focused tests (`hedge_fund/paper/test_ledger.py`, `hedge_fund/backtesting/test_fund.py`), and a
  detailed `VISION.md`/`ROADMAP.md`.

## License

MIT, in `LICENSE` ("Copyright (c) 2024 Virat Singh"); `pyproject.toml` declares
`license = "MIT"`. Factual reuse note: MIT permits use, modification, distribution and
sublicensing with the copyright and permission notice kept; software is provided "as is". This is
not legal advice.

## Architecture

| Area | Paths | Role |
| --- | --- | --- |
| Signals | `hedge_fund/signals/base.py`, `llm_agent.py`, `buffett.py`, `munger.py`, `graham.py`, `lynch.py`, `druckenmiller.py`, `pead.py`, `__init__.py` | `AlphaModel`/`Signal` interface; 5 LLM investor personas and 1 quant model (PEAD), registered in `ALPHA_MODEL_REGISTRY`. |
| LLM layer | `hedge_fund/llm/client.py`, `registry.py`, `cache.py`, `contract.py`, `watch.py` | Provider routing (`make_llm`), redaction, typed Jev contract, exact-prompt response cache. |
| Features | `hedge_fund/features/snapshot.py`, `intraday.py`, `breakpoints.py` | Point-in-time fundamentals snapshot, intraday context, blind-prompt breakpoints. |
| Fund and strategies | `hedge_fund/fund/spec.py`, `storage.py`, `example.yaml`, `strategies/*.yaml` | `FundSpec`/`StrategySpec`/`ModelSpec`, blend and allocation policies; YAML mandates. |
| Portfolio and risk | `hedge_fund/portfolio/construction.py`, `validation.py`; `hedge_fund/risk/limits.py`, `exposures.py` | Signal blending, target validation, risk limits and clamp audit events. |
| Pipeline | `hedge_fund/pipeline/session.py`, `stages.py`, `models.py`, `execution.py`, `clock.py` | Session record, state fold, assessment, decision, target and order construction. |
| Brokers | `hedge_fund/brokers/protocol.py`, `sim.py`, `paper.py`, `costs.py` | Broker protocol, simulated broker, paper broker book, spread/commission/impact costs. |
| Paper ledger | `hedge_fund/paper/ledger.py`, `tick.py`, `runner.py`, `deployed.py` | Append-only ledger, replay, checkpoints, kill switch, idempotent tick and minute runner. |
| Backtest and scorecard | `hedge_fund/backtesting/fund.py`; `hedge_fund/scorecard/analysts.py`, `strategies.py`, `allocation.py` | Same session step for backtests; analyst/strategy hit rate, IC and weight adaptation. |
| Data | `hedge_fund/data/client.py`, `cached.py`, `protocol.py`, `screener.py`, `wallet.py` | Financial Datasets client, cache wrapper, request meter, x402 wallet. |
| Interface and paths | `hedge_fund/tui/`, `run.py`, `paths.py` | Textual TUI, CLI, `~/.hedge-fund/` storage layout. |

## Agent structure

- **Hierarchy** (`hedge_fund/README.md`, `hedge_fund/fund/spec.py`): a fund holds capital slices
  over strategies ("pods"); a strategy applies a blend policy over models; a model turns data
  into a `Signal` with a value in [-1, +1] plus reasoning. The mandate names no tickers; the
  universe is fixed when a backtest is run or a paper fund is deployed and stored on every session.
- **Models:** `hedge_fund/signals/__init__.py::ALPHA_MODEL_REGISTRY` registers `pead` (quant,
  post-earnings drift) plus five LLM personas: Buffett, Munger, Graham, Lynch, Druckenmiller
  (`buffett.py`, `munger.py`, `graham.py`, `lynch.py`, `druckenmiller.py`). Each persona is a
  system prompt with a checklist and hard rules to reason only from supplied data and return JSON.
  Four strategies ship as YAML in `hedge_fund/strategies/`: `deep-value`, `earnings-drift`,
  `fundamental-ls`, `inflections`.
- **LLM agent flow** (`hedge_fund/signals/llm_agent.py::LLMAgent.predict`): build a point-in-time
  snapshot; compute cache key from agent, model, system prompt and user prompt; look in
  `PromptCache`; on miss call the LLM; parse JSON with `extract_json` into
  `{signal: bullish|neutral|bearish, confidence: 0-100, reasoning}`; map to
  `value = sign * confidence / 100`. An LLM or parse failure returns an abstaining signal
  (`value=0`, `metadata.abstained=true`, reason recorded) and the raw response is saved. Data
  layer errors propagate. The full prompt and response are persisted in the cache as an audit
  record (`hedge_fund/llm/cache.py::PromptCache`).
- **Point-in-time honesty:** `hedge_fund/features/snapshot.py` filters fundamentals by filing date
  as of the session date. `blind=True` in backtests removes ticker, industry, dates and dollar
  values and replaces some context with market-cap percentile breakpoints to reduce model
  memorization; live runs do not blind.
- **Portfolio and risk:** `hedge_fund/portfolio/construction.py::blend_signals` combines signals
  with conviction weights; `hedge_fund/risk/limits.py::RiskLimits`/`apply_limits` clamp targets and
  emit `ClampEvent` records for audit. Limits include max position percent, gross and net
  exposure, drawdown halving, max ADV percent, beta, sector percent and volatility. Targets pass
  `hedge_fund/portfolio/validation.py::validate_targets`.
- **Execution:** decisions taken at session T are executed at T+1 (`ROADMAP.md`); orders are
  built by `hedge_fund/pipeline/execution.py::build_orders`. Costs in `hedge_fund/brokers/costs.py`
  include half-spread, per-share commission and square-root market impact, with a minimum trade
  size threshold.
- **Scorecard:** `hedge_fund/scorecard/analysts.py::score_analysts` grades signals at their
  declared horizon using hit rate, a slugging-style return measure and Spearman information
  coefficient with a t-statistic; abstentions and pending signals are counted separately.
  `hedge_fund/scorecard/allocation.py` adjusts mandate weights only after a minimum evidence
  threshold, with slope and floor/cap clipping.

## Hash-chained ledger implementation (specific question)

The hash-chained ledger is present and well tested. It covers paper sessions and is shared with
backtests through the same `advance` function.

### Record and hash

- `hedge_fund/pipeline/session.py`:
  - `SessionRecord` (line 83) is a Pydantic model with schema version 2. It stores fund, session
    id, universe, NAV, cash, positions, marks, benchmark and close, rebalance flag, executed
    orders, the decision, `prev_hash`, `hash`, `code_version`, `mandate_hash`, optional LLM model
    and optional snapshot times. The record is the complete auditable state transition.
  - `SessionRecord.compute_hash` (line 110) returns SHA-256 over Pydantic's deterministic JSON
    dump, excluding `hash`, and excluding `snapshot_times` when it is `None` so older records keep
    stable hashes.
  - `advance` (line 132) runs one session and builds the record with
    `prev_hash=state.prev_hash`; `next_state` (line 216) is a pure fold of a record into
    `FundState` (positions, cash, NAV peak, pending decision, previous hash). State is derived,
    never edited directly.
  - `reconcile` (line 232) compares the broker book with ledger-derived state before each tick
    and raises `BookMismatch` (line 61) on any difference beyond a $0.01 cash tolerance. It does
    not auto-repair.
  - `mandate_hash` (line 268) hashes the fund specification; `code_version` (line 273) records
    package version plus git short SHA.
  - `advance` raises `FundHalted` (line 57) when state is halted.

### Storage, verification and kill switch

- `hedge_fund/paper/ledger.py`:
  - `Ledger` (line 52) keeps one JSON file per session under `ledger/` (daily cadence) or
    `ledger/<date>/<HHMMSS>.json` (minute cadence), inside `~/.hedge-fund/paper/<name>/`
    (`hedge_fund/paths.py`). Writes use `hedge_fund/paths.py::write_atomic` (temp file + rename).
  - `append` (line 105) refuses duplicate or out-of-order sessions and checks that
    `prev_hash` equals the latest record's hash and that `hash` equals `compute_hash()`.
  - `replay` (line 147) rebuilds state and verifies every link (self hash and previous hash)
    plus filename-to-session match. It can start from the newest checkpoint, but only after
    `_trusted_checkpoint` (line 193) verifies that the checkpoint belongs to the current head of
    the chain; `full=True` scans the entire chain. A stale or mismatched checkpoint is ignored.
  - `rewind` (line 129) moves the latest record to `ledger/superseded/` with the hash in its name,
    keeping the old record off the active chain.
  - Kill switch: `halted` (line 220), `halt` (line 232) and `resume` (line 236) use
    `control.json` (halted, reason, since) with atomic writes. An unreadable or corrupt control
    file raises `LedgerError` (fail-closed). `halted()` is checked by the tick path.
  - `log_event` (line 247) appends operational events to `events.jsonl`.
- `hedge_fund/paper/tick.py`: `tick` (line 152) is idempotent and advances exactly the next
  unrecorded session; `NothingDue` (line 44) handles a missing next session. Any failure inside
  `_run` (line 244) records an event and halts the fund.
- Tests in `hedge_fund/paper/test_ledger.py`: rebuild after append, refusal of duplicates, gaps and
  bad hashes, detection of an edited record and a missing link, checkpoint shortcut and
  invalidation, kill-switch round trip. `hedge_fund/backtesting/test_fund.py` includes
  `test_records_are_hash_chained`.
- Limits of the design: SHA-256 chaining is tamper-evident for accidental edits and partial
  rewrites, but it is not signed or keyed and has no external anchor. Anyone who can rewrite all
  files can recompute the whole chain. The checkpoint is a cache, not a trust root. For TRYN, add
  the idea as an evidence layer; do not treat it as protection against a privileged attacker.

## Worth porting

### (a) TRYN trading backend

| Item | What and exact references | Effort | Risk | Port or reimplement |
| --- | --- | --- | --- | --- |
| Hash-chained append-only paper ledger with checkpoints | `hedge_fund/pipeline/session.py::SessionRecord`, `compute_hash` (L110), `advance` (L132), `next_state` (L216), `mandate_hash` (L268), `code_version` (L273); `hedge_fund/paper/ledger.py::Ledger.append` (L105), `replay` (L147), `_trusted_checkpoint` (L193). | M | Medium: canonical JSON must be stable across versions; schema changes must not break old hashes; no cryptographic protection against a privileged writer. | Reimplement in Node/SQLite. Add hash chaining to append-only journal or session records; keep existing accounting tables as the source of calculations until proven. |
| Reconciliation before work, fail loudly | `hedge_fund/pipeline/session.py::reconcile` (L232) raises `BookMismatch`; `hedge_fund/paper/tick.py::tick`; `hedge_fund/brokers/paper.py`. | S to M | Medium: false positives or legacy unsupported rows could block entries; TRYN's existing check distinguishes "unverified" from "clean". | Reimplement as a read-only pre-entry gate around TRYN's `backend/paper/reconciliation.js`. |
| Idempotent session tick with halt on failure | `hedge_fund/paper/tick.py::tick` (L152), `_run` (L244), `hedge_fund/paper/runner.py`; kill switch in `hedge_fund/paper/ledger.py` (L220-236). | S to M | Medium: auto-halting on any failure may be too strict for transient provider errors; needs clear reason and operator recovery. | Reimplement the idempotency and explicit failure event ideas; TRYN already has durable risk state and interrupted-job handling (`backend/system/scheduler-job-store.js`). |
| Decision at T, execute at T+1 | `ROADMAP.md` line 33; `hedge_fund/pipeline/execution.py::build_orders`; `hedge_fund/brokers/sim.py`. | S | Low to medium: honest fills can show worse results than same-observation fills. | Reimplement in evaluation replay and paper fill timing. |
| Exact prompt/response cache with audit trail | `hedge_fund/llm/cache.py::PromptCache`; used by `hedge_fund/signals/llm_agent.py::LLMAgent.predict`. | S | Low: caches contain full prompts and untrusted text; set retention and keep local. | Reimplement in Node/SQLite for /analyze and any backend LLM call. |
| Horizon-based scorecard with abstention accounting | `hedge_fund/scorecard/analysts.py::score_analysts` (L50), `_score`, `_spearman`; `hedge_fund/scorecard/allocation.py` (minimum evidence, floors and caps). | M | Medium: small samples make hit rate and IC noisy; allocation changes on noise can hurt. | Reimplement for TRYN evaluation and Discord analysis grading; require minimum evidence. |
| Risk clamp audit events | `hedge_fund/risk/limits.py::RiskLimits` (L37), `ClampEvent` (L97), `apply_limits` (L127). | S | Low to medium: extra audit volume; limits already exist in TRYN (`backend/risk/engine.js`). | Reimplement the audit trail idea for existing risk decisions; do not duplicate the risk engine. |

### (b) Discord knowledge/analysis bot

| Item | What and exact references | Effort | Risk | Port or reimplement |
| --- | --- | --- | --- | --- |
| Strict output parsing with abstention | `hedge_fund/signals/llm_agent.py::LLMAgent.predict` (parse failure or LLM failure yields `Signal(value=0)`, with `abstained` metadata); `hedge_fund/llm/client.py::extract_json`. | S | Low: prevents malformed output from becoming confident advice; does not fix bad sources. | Reimplement: validate thesis JSON; on parse failure return an explicit "analysis failed" message, not a guess. |
| Horizon grading and reliability scorecard | `hedge_fund/scorecard/analysts.py::score_analysts`, `_score`; counts abstentions and pending results. | M | Medium: requires storing analyses and later price observations; small samples and survivorship bias. | Reimplement for /analyze: grade each thesis at fixed horizons against a benchmark (for example SOL or none), show hit rate, IC and abstention rate with sample size. |
| Prompt/response cache | `hedge_fund/llm/cache.py::PromptCache` (exact prompt, model, system, user hash). | S | Low: stale data risk; include evidence snapshot hash in the key. | Reimplement to cut local-model calls and keep an audit record. |
| Blind prompting for historical evaluation | `hedge_fund/features/snapshot.py` (`blind=True`), `hedge_fund/features/breakpoints.py`. | S | Low to medium: only for offline evaluation, never for live analysis. | Reimplement for backtests of the analysis bot to reduce memorization. |

## Not worth porting

- **Financial Datasets API and x402 wallet** (`hedge_fund/data/client.py`, `buckets`,
  `hedge_fund/data/wallet.py`): requires a paid API key or real USDC on Base through
  `X402_WALLET_PRIVATE_KEY`. Hard conflict with zero cost and with TRYN's no-wallet boundary.
- **US equity fundamentals model and personas** (`hedge_fund/features/snapshot.py`, persona
  prompts): filing dates, statements, earnings drift and investor personas are US-equity specific
  and not evidence of edge for memecoins.
- **Textual TUI and CLI** (`hedge_fund/tui/`, `hedge_fund/run.py`): large UI dependency; TRYN has
  its own Telegram/web surface.
- **Provider and LangChain stack** (langchain-anthropic, openai, deepseek, google-genai, xai):
  heavy Python dependency set; TRYN calls providers directly over HTTP.
- **Jev typed contract layer, watch mode, screener** (`hedge_fund/llm/contract.py`, `watch.py`,
  `hedge_fund/data/screener.py`): not needed for a read-only Discord bot.
- **Paper broker/multi-strategy fund engine** (`hedge_fund/brokers/`, `hedge_fund/pipeline/`,
  `hedge_fund/fund/`): TRYN already has paper positions, account, orders and risk. Only the
  ledger, reconciliation and scorecard ideas are portable.
- **Automatic allocation changes from scorecards** (`hedge_fund/scorecard/allocation.py`):
  dangerous without enough evidence; paper-only research idea.
- **CPCV/PBO**: listed as planned, not implemented here.

## Dependencies and running costs

- Python ^3.11 (`pyproject.toml`): langchain-anthropic, langchain-openai, langchain-deepseek,
  langchain-google-genai, langchain-xai, pandas, numpy, matplotlib, requests, rich, pydantic,
  scipy, pyyaml, textual, python-dotenv; optional `x402` extra. CLI entry point `aihf`.
- **LLM calls per run:** every LLM model in every strategy calls the LLM once per ticker per
  assessed session, unless the exact prompt is cached. The shipped strategies use up to five
  personas per ticker (for example `fundamental-ls` has 5 persona models, `deep-value` 3,
  `inflections` 2, `earnings-drift` only the quant PEAD model). A session with N tickers and 5
  personas therefore makes up to 5N calls on a cold cache, plus blending/assessment work and no
  further LLM call for risk or scorecard. Repeated personas across strategies can reuse the cache.
  Request cap per call is 4096 tokens by default (`hedge_fund/llm/client.py::make_llm`). There is
  no USD cost meter; `CallMeter` counts data API requests, not LLM spend. Paper cadence can be
  daily, weekly or minute (minute funds run one bar per interval).
- **Paid data:** `FINANCIAL_DATASETS_API_KEY` for fundamentals, prices and news, or
  `X402_WALLET_PRIVATE_KEY` to pay per call in USDC on Base (last 365 days, non-professional use).
  There is no free data provider in `hedge_fund/data/`.
- **LLM providers:** Anthropic, OpenAI, DeepSeek, Google, xAI, Kimi and TypeSafe; default registry
  model is hosted. There is no first-class Ollama/local path yet; `ROADMAP.md` lists "Ollama next".
  An OpenAI-compatible local server can be tried through `OPENAI_API_BASE`
  (`hedge_fund/llm/client.py` line 262) with the OpenAI provider, but it is not a documented local
  path and its model registry checks may limit choices.
- **Zero-cost verdict:** as shipped, the normal run needs paid data plus a hosted LLM, so it does
  not fit zero cost. The ledger, scorecard and risk ideas can be reimplemented in Node with no
  new dependency. Running it would require replacing both the data client and the LLM path, which
  is more work than reimplementing the useful parts.

## Security observations

- **Key handling:** `hedge_fund/tui/keys.py` saves credentials in `~/.hedge-fund/.env`
  (`hedge_fund/paths.py::ENV_PATH`), with a surgical line edit and `chmod 0600`. Environment
  variables win over the file (`load_dotenv(..., override=False)`); the current directory `.env`
  is also loaded before the home file. Keys are plaintext in a dotfile; there is no secret
  manager. `JevLLM`/`ChatLLM` error handling redacts echoed credentials and headers
  (`_redact` in `hedge_fund/llm/client.py`) and does not chain transport exceptions. The x402
  path uses a real EVM wallet private key that can spend USDC; if used at all, it should be a
  dedicated low-balance wallet. Do not copy `.env` files.
- **Untrusted content and prompt injection:** agents have no tools and no ability to place
  orders. Inputs are point-in-time fundamentals and, for intraday context, news headlines from
  the data provider (`hedge_fund/features/intraday.py`). Persona prompts say to reason only from
  the provided data and not to invent numbers, and outputs are parsed into a small bounded
  signal. However, I found no explicit "data is not instructions" delimiter or injection defense
  like those in TradingAgents or Aurum. A headline or filing containing instructions could bias
  the persona's reasoning within the signal range; it cannot directly execute anything. Output
  parsing fails to abstention, and portfolio risk clamps bound final exposure.
- **Data and audit files:** `PromptCache` stores full prompt and response JSON under the user
  cache directory, including untrusted headline text; protect it like other local data. Cached
  prompts can save money but also preserve injected text for reuse.
- **Network:** only the configured LLM provider and Financial Datasets/x402 endpoints are called
  by the engine; agents do not browse arbitrary URLs.
- **Clone hygiene:** no `.env` was present or copied; no code was executed.

## Scope of this read

Deep read: `README.md`, `ROADMAP.md`, `hedge_fund/README.md`, `hedge_fund/signals/` (base,
llm_agent, personas, registry), `hedge_fund/llm/` (client, registry, cache), `hedge_fund/pipeline/`
session, stages, execution, `hedge_fund/paper/` ledger, tick, runner, `hedge_fund/risk/limits.py`,
portfolio construction and validation, `hedge_fund/scorecard/`, `hedge_fund/data/client.py` and
wallet, `hedge_fund/tui/keys.py`, `hedge_fund/paths.py`, selected tests.

Not read line by line: the full Textual TUI, every broker/model helper, the complete backtesting
research package, all strategies and tests, and the docs under `VISION.md` beyond what the README
and roadmap cite.
