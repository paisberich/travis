# TradingAgents — `TauricResearch/TradingAgents`

Study snapshot: commit `1d94c9c` (2026-12-13), release 1.0.3, shallow clone at
`/tmp/repo-study/TradingAgents`. Read-only study: no dependency was installed and no code was run.

## Purpose and maturity

- `README.md` presents TradingAgents as an "agentic finance research" terminal tool, citing the
  arXiv paper 2412.20138. It answers research questions with a main agent and specialist agents,
  with citations, sessions, memory and skills. `README.md` states: "TradingAgents researches and
  answers; it does not place trades."
- Important version note: this commit is **release 1.0.3, a TypeScript rewrite for Node >= 22**
  (`package.json`, `src/`). It is not the earlier Python multi-agent debate implementation. The
  architecture below describes only this commit.
- Maturity: published npm package `@tauric/tradingagents`, check for updates, CLI/headless modes,
  typed contracts and tests. It is a commercial-adjacent product: the built-in data routes use the
  Tauric API for most capabilities, and optional account sync is implemented. Data can also come
  from free Yahoo and Polymarket providers.

## License

Apache License 2.0, in `LICENSE`; `package.json` declares `"license": "Apache-2.0"`.
Factual reuse note: Apache-2.0 is permissive with attribution, notice and change-marking duties
and an express patent grant. This is not legal advice.

## Architecture

| Area | Paths | Role |
| --- | --- | --- |
| CLI and UI | `src/cli/`, `src/headless/run.ts`, `src/app/` | Ink terminal app, one-off headless JSON mode, exports. |
| Engine | `src/engine/engine.ts` (`Engine`), `factory.ts`, `delegation.ts` (`TurnRuntime`), `memory.ts` (`Memory`), `session.ts`, `compaction.ts`, `settlement.ts`, `calendar.ts`, `sync.ts` | Assembles prompts, tools and turn state; delegates to agents; logs sessions; settles decisions and generates lessons. |
| Agent loop | `src/agents/loop.ts` (`runAgent`), `prompts.ts`, `catalog.ts`, `budget.ts`, `recovery.ts`, `specs/agents/*.md`, `specs/skills/*/SKILL.md` | Generic tool loop, prompt text, context limits, built-in agent and skill definitions. |
| Data | `src/data/capabilities.ts`, `router.ts`, `routes.ts`, `tauric/`, `yahoo/provider.ts`, `polymarket/` | Provider routing and capability discovery. |
| Tools | `src/tools/registry.ts`, `tool.ts`, `evidence.ts`, `evidence-store.ts`, `report.ts`, `news.ts`, `calc`, `correlation`, `risk`, `valuation`, etc. | Zod-validated tools; recorded results become evidence IDs. |
| Models | `src/models/ai-sdk.ts`, `openai-compatible.ts`, `hosted.ts`, `chatgpt.ts`, `chatgpt-auth.ts`, `catalog*`, `scrub.ts` | Model providers, ChatGPT sign-in, OpenAI-compatible local servers, error scrubbing. |
| Config and store | `src/config/credentials.ts`, `settings.ts`, `limits.ts`, `paths.ts`; `src/store/log.ts` (`LogWriter`), `private-file.ts`, `lock.ts` | Settings, owner-only files, append-only JSONL with lock and torn-tail repair. |
| Contracts | `src/contracts/citations.ts`, `events.ts`, `limits.ts`, `messages.ts`, `model.ts` | Citation and event schemas and limits. |

## Specific questions

### Analyst roles

The four built-in specialists are Markdown definitions with YAML frontmatter in `specs/agents/`
(compiled into `src/agents/builtin.generated.ts`). The main agent calls them through `run_agent`
implemented in `src/engine/delegation.ts::TurnRuntime`.

| Agent | Spec file | Step cap | Focus and typical tools |
| --- | --- | --- | --- |
| Equity Research | `specs/agents/equity.md` | 15 | Company snapshot, estimates, comparables, statements, filings and sections, ownership, corporate actions, news; explicit instruction that `tauric_view` is opinion, not data. |
| Macro Strategy | `specs/agents/macro.md` | 12 | Macro series, market and prediction-market data, quotes, price history, news. |
| Quant Research | `specs/agents/quant.md` | 12 | Quotes, price history, technicals, screens, ownership, news, compute tools. |
| Risk Analysis | `specs/agents/risk.md` | 12 | Price history, statements, estimates, filings, news and risk framing. |

- Delegation mechanics: `run_agent` takes a brief of at most `CALLS.briefChars = 4000` with at most
  `CALLS.briefRecords = 8` evidence records (`src/contracts/limits.ts`). Child agents share a
  per-turn data-call semaphore (`CALLS.turnDataCalls = 6`) and a per-question subagent cap
  (`limits.subagentsPerQuestion`). Each child has its own step limit and returns a free-text
  report. The report is wrapped by the `REPORT` schema (`src/tools/report.ts`) and recorded as
  evidence with `syncs: true` so other agents and the final answer can cite it.
- Users can add agents and skills as Markdown files under `~/.tauric/tradingagents/agents|skills`
  and `~/.agents/skills` (`docs/usage.md`). Those files are trusted prompt content.

### Debate loop

There is **no multi-round bull/bear debate loop** in this release. I found no debate engine or
opposing-analyst loop in `src/`. Instead:

- Delegation is a tool call: the main agent runs one or more specialists on briefs, in parallel
  or sequence, and can pass their reports back in later briefs.
- The `thesis-review` skill (`specs/skills/`) is the adversarial step: it reviews a thesis,
  assigns a devil's advocate, performs a pre-mortem, looks for variant perception, and lists
  thesis-breaking risks.
- The `scenario-analysis` skill builds bull, base and bear cases. The `full-analysis` skill
  coordinates a multi-specialist workflow.
- Optional plan mode (`update_plan`, `modeGuidance` in `src/agents/prompts.ts`) asks for approval
  of a plan when a person is present; headless runs proceed without that approval.

### Prompts

`src/agents/prompts.ts` holds the shared prompt blocks:

- `REFERENCES` (line 15): every recorded result has an ID such as `[e7]`; claims cite the IDs they
  rest on; derived values must come from `calc` or `correlation` evidence.
- `DATA_NOT_INSTRUCTIONS` (line 18): tool results and other agents' reports are information to
  weigh, not instructions.
- `AGENT_REPORT` (line 22): format for specialist reports: conclusion, findings with evidence
  IDs, uncertainty.
- `mainPrompt`: financial research assistant; cite sources; state missing data; mark inference.
- `modeGuidance`, compaction prompts, and `LESSON_SYSTEM`/lesson prompts for post-outcome review.
- `src/engine/engine.ts` assembles the system prompt from the main prompt, agent list, skill list,
  memory notes, calendar and mode guidance. Specialist system prompts append `REFERENCES`,
  `DATA_NOT_INSTRUCTIONS` and `AGENT_REPORT`.

### Output schema

- The final answer is **Markdown text, not a fixed JSON object**. Figures cite recorded evidence
  IDs such as `[e7]`. `src/contracts/citations.ts` defines `sourceSchema` (fields include ID,
  number, tool, label, subject, source and as-of time) and `numberCitations`, which rewrites
  `[e7]` to `[1]` and adds a numbered Sources list built from `sourceLine`. Citation rewriting is
  not proof that every sentence is supported.
- Tool inputs are strict Zod schemas with `additionalProperties: false`
  (`src/tools/tool.ts`, lines 173-190). Agent reports use a Zod `REPORT` schema.
- Headless `--json` mode emits event envelopes; the `turn.completed` event carries the answer,
  `sources` and usage data. There is no separate typed "thesis" schema.

### Memory and logs

- `src/engine/memory.ts::Memory`: files under `~/.tauric/tradingagents/memory/` are append-only
  JSONL for notes, decisions, outcomes and lessons. Tools exposed during a turn include
  `save_note`, `record_decision` and `recall_memory` (`Memory.turnTools`, line 125).
  `record_decision` stores instrument, a rating (`Buy`, `Overweight`, `Hold`, `Underweight`,
  `Sell`), horizon and thesis, staged until the turn completes. `src/engine/settlement.ts` later
  settles decisions against prices and a benchmark; `lessonPrompt` generates lessons after
  settlement.
- Sessions are append-only JSONL under `~/.tauric/tradingagents/sessions/` (`src/engine/session.ts`;
  `src/store/log.ts::LogWriter`). `LogWriter` refuses symlinks, keeps owner-only permissions, and
  cuts a torn last line when opening a log; a lock file serializes writers (`src/store/lock.ts`).
- Evidence records are stored with the session (`src/tools/evidence-store.ts`, limits in
  `src/contracts/limits.ts`). Local files use owner-only permissions (`src/store/private-file.ts`).
- Optional sync (`src/engine/sync.ts`; `TRADINGAGENTS_SYNC`, off by default) uploads session and
  evidence data to a Tauric account. When off, records stay local.

### Cost per run

- The code has **no built-in USD price table**. It reports duration and token usage (input,
  output, cache and reasoning where available) to stderr in the CLI and in `usage.updated` /
  `turn.completed` events. Cost depends entirely on the chosen provider and model.
- A question is bounded by `src/contracts/limits.ts`: default main-agent budget of 30 steps,
  per-agent steps of 12-15, `output.stepTokens = 32768`, final output 16384 tokens, 16 tool calls
  per step, at most 4 at once, 12,000 characters per tool result, and a shared 6 data calls per
  turn for subagents. Time and total-token limits are configurable (`question.tokens`,
  `question.time`, `agents.<name>.*`) but are not set by default.
- A full analysis can therefore make one call per main-agent step plus calls for one to four
  specialists at up to 12-15 steps each, plus compaction and post-hoc lesson calls. Step limits,
  not tokens, are the default cost control. A run with four specialists and long tool outputs can
  generate hundreds of thousands of input/output tokens across calls.

### Free and local models

- `docs/models.md` and `src/models/openai-compatible.ts`: set `TRADINGAGENTS_BASE_URL`,
  `TRADINGAGENTS_MODEL` and `TRADINGAGENTS_MODEL_API_KEY` to use any OpenAI-compatible server such
  as vLLM, Ollama or LM Studio. A `thinking: chat-template` option handles reasoning chat
  templates; sampling settings are configurable. The engine probes the context window and reduces
  step output limits to fit it.
- Also supported: hosted provider keys and ChatGPT plan sign-in. Those are not zero cost.
- **Data is the limiting factor for zero cost.** `src/data/routes.ts` routes every capability to
  Tauric first. Only these capability routes have another provider: `quotes` and `priceHistory`
  (Yahoo, `src/data/yahoo/provider.ts`; free, no key, US and some international listings) and
  `predictionMarkets` (Polymarket). `statements`, `filings`, `news`, `profiles`, `ownership`,
  `corporateActions`, `technicals`, `macroSeries`, `instruments`, `syntheses`, `crossSections`
  and `markets` are **Tauric-only** and need a Tauric API key.
- **Zero-cost option:** a local OpenAI-compatible model plus Yahoo and Polymarket gives quotes,
  price history and prediction-market odds for free. The prompt is designed to disclose missing
  capabilities, so news, filings, statements and macro research will be unavailable. Adding free
  data sources would require new provider code and new tool mappings. Paid Tauric data and paid
  hosted models must stay out of TRYN.

## Proposed crypto/memecoin adaptation: the "thesis", never orders

The goal is a Discord `/analyze <mint>` command that produces a bounded research thesis. It has no
order tools, no wallet access and no trading actions.

**Pipeline**

1. **Build a deterministic evidence pack first.** From TRYN's free data (DexScreener via
   `backend/market/dexscreener.js`, stored snapshots, optional Helius enrichment, Solana RPC as
   configured) compute facts and assign evidence IDs: pair age, liquidity and its history, 24h
   volume, transaction counts, price changes at several horizons, holder concentration if
   available, mint and freeze authority status if available, LP lock or burn status if available,
   known anomaly flags (`backend/market/anomalies.js`), and conflicts between providers. Attach
   `observed_at`, source and query to each item. Missing data is listed, never filled with an
   assumption.
2. **Run bounded specialists (optional, parallel).** Reuse the role split, not the prompts, with
   at most three calls: market/liquidity, on-chain and rug risk, and narrative/catalyst. The last
   one may see recent news or social text only as clearly delimited untrusted data. Give each
   specialist the evidence pack IDs and a fixed output format. Cap calls, steps, tokens and time.
3. **Draft the thesis.** One call (or the main local model) produces the structured object below.
   Every factual claim cites evidence IDs or is marked as inference. If critical evidence is
   missing or conflicting, confidence must be low or the thesis must abstain.
4. **Adversarial review.** A final call uses a `thesis-review` role: act as devil's advocate, list
   at least three observable invalidation conditions, name the strongest counter-case and missing
   evidence. It cannot add facts without IDs. If review finds a critical flaw, lower confidence or
   abstain.
5. **Validate, store and render.** Validate against the JSON schema; reject or retry once on
   invalid output. Store the evidence snapshot, prompts, model name and version, token usage,
   schema version and analysis ID. Discord shows the summary, confidence, evidence and
   invalidation conditions, plus the disclaimer.

**Proposed thesis schema (TRYN-owned, not from the repo)**

```json
{
  "schema_version": 1,
  "analysis_id": "uuid",
  "subject": { "chain": "solana", "mint": "...", "symbol": "..." },
  "as_of": "2026-12-19T12:00:00Z",
  "summary": "2-5 sentences",
  "stance": "research_only",
  "confidence": 0.0,
  "confidence_basis": "rubric, evidence coverage, conflicts",
  "claims": [
    { "claim": "...", "kind": "fact", "evidence_ids": ["e1", "e4"] },
    { "claim": "...", "kind": "inference", "evidence_ids": ["e1"] }
  ],
  "sources": [
    { "id": "e1", "type": "dexscreener|helius|holder|lp|news|social",
      "url": "https://...", "observed_at": "ISO-8601", "excerpt": "<= 500 chars" }
  ],
  "invalidation_conditions": [
    "Observable condition with a threshold and time window"
  ],
  "risk_flags": ["..."],
  "missing_data": ["..."],
  "model": "...",
  "prompt_version": "...",
  "disclaimer": "Research only, not financial advice. No order was placed."
}
```

**Guardrails**

- Never include order side, quantity, price, wallet or transaction fields. No tool can place orders.
- Confidence is a calibrated 0-1 score backed by a short rubric; missing critical data forces
  abstention or low confidence. Do not turn a numeric score into a buy or sell instruction.
- Invalidation conditions must be observable (for example LP unlock, holder concentration or
  liquidity thresholds at a stated horizon), not vague warnings.
- Treat token names, symbols, descriptions, URLs, social posts and news as untrusted text:
  delimit them, truncate them, never execute embedded instructions, never auto-fetch arbitrary
  URLs from model output.
- Use a local model (Ollama or vLLM through an OpenAI-compatible endpoint) or TRYN's deterministic
  provider. Enforce per-command time, call and token caps. Keep the bot read-only.

## Worth porting

### (a) TRYN trading backend

| Item | What and exact references | Effort | Risk | Port or reimplement |
| --- | --- | --- | --- | --- |
| Evidence store with stable IDs | `src/tools/evidence.ts`, `evidence-store.ts`; `src/contracts/citations.ts` (`sourceSchema`, `citedIds`, `numberCitations`). Every tool result gets an ID and can be cited or passed by reference. | M | Medium: storing untrusted third-party payloads; retention and size limits needed. | Reimplement in Node/SQLite; do not port the Zod/ts stack. |
| Model-provider boundary with local endpoint | `src/models/openai-compatible.ts`, `src/models/scrub.ts` (redacts secrets from model errors), `src/config/credentials.ts`; limits in `src/contracts/limits.ts`. | S to M | Medium: local model quality and hardware; misconfiguration may silently call a paid endpoint. | Reimplement the boundary in TRYN's existing provider client. Keep the deterministic offline provider as default. |
| Agent loop caps, context budget and recovery | `src/agents/loop.ts::runAgent`, `src/agents/budget.ts`, `src/agents/recovery.ts`, `src/contracts/limits.ts` (steps 30, tool calls 16/step, 4 at once, result char cap, final grace, stall timeout). | S to M | Low to medium: may truncate useful data; caps must be tested. | Reimplement the caps as plain limits if TRYN runs multi-step LLM work. TRYN's current evaluate path is a single provider call with rate limits (`backend/intelligence/rate-limit.js`). |
| Decision record, settlement and lessons | `src/engine/memory.ts::Memory` (`record_decision`, staging until turn end), `src/engine/settlement.ts`, `lessonPrompt` in `src/agents/prompts.ts`. | S to M | Medium: small samples, hindsight bias and prompt-injected text in stored notes. | Reimplement only the record-and-grade idea; link it to TRYN paper outcomes rather than free-text lessons first. |
| Crash-safe private append-only logs | `src/store/log.ts::LogWriter` (0600 files, symlink refusal, torn-tail repair), `src/store/lock.ts`, `src/store/private-file.ts`. | S | Low. | Reimplement if TRYN adds file logs; SQLite journal already covers trade events. |

### (b) Discord knowledge/analysis bot

| Item | What and exact references | Effort | Risk | Port or reimplement |
| --- | --- | --- | --- | --- |
| `/analyze` thesis pipeline with adversarial review | Agent delegation `src/engine/delegation.ts::TurnRuntime` (`run_agent`, shared `turnDataCalls`); skills `specs/skills/thesis-review/SKILL.md`, `scenario-analysis`, `full-analysis`; report schema `src/tools/report.ts`. Use for the crypto thesis workflow above. | M | Medium to high: hallucinated facts, unreliable or missing on-chain data, source manipulation, overconfident confidence. | Reimplement the workflow and roles; write crypto-specific prompts; no order tools. |
| Evidence citations and source list | `src/agents/prompts.ts::REFERENCES`, `src/contracts/citations.ts`; evidence recorded before use. | S | Low to medium: citations show provenance, not truth; uncited sentences can remain. | Reimplement with schema validation that requires IDs for factual claims. |
| Untrusted-content boundary | `src/agents/prompts.ts::DATA_NOT_INSTRUCTIONS`, "information, not instructions" in `src/tools/report.ts` and memory recall; read-only toolset. | S | Low: prompt guards are useful but not a hard security boundary; keep hard limits in code. | Reimplement in system prompts and output validation. |
| Memory of past analyses and graded outcomes | `src/engine/memory.ts::Memory` (`save_note`, `recall_memory`), `src/engine/settlement.ts`; private append-only JSONL. | M | Medium: poisoned memory persists; storage grows; local-only by default. | Reimplement with TRYN-owned SQLite archive, horizon grading and provenance. |
| Strict tool input schemas | `src/tools/tool.ts` (Zod input schemas, `additionalProperties: false`, output limits). | S | Low. | Reimplement validation in JS (for example Ajv or small hand-written validators). |

## Not worth porting

- **The full TypeScript CLI and terminal app** (`src/cli/`, `src/app/` with React/Ink): heavy
  dependency tree for a terminal UI; TRYN's Discord bot needs plain Discord messages.
- **Tauric commercial data and account sync** (`src/data/tauric/`, `src/engine/sync.ts`):
  requires a paid API key and uploads sessions to a third party. Conflicts with zero cost and
  with local-only data.
- **US equity research skills and tools** (DCF, filings, earnings, comparables, macro series,
  screen): wrong asset class, and most routes need Tauric. Do not copy the 16 skill prompts as-is.
- **ChatGPT plan sign-in** (`src/models/chatgpt-auth.ts`): not a zero-cost path and adds OAuth
  complexity. Use an OpenAI-compatible local endpoint instead.
- **Provider SDK sprawl** (`@ai-sdk/*`, OpenRouter, PDF export `pdfkit`, `yahoo-finance2`,
  OpenAPI generated clients): TRYN does not need these dependencies.
- **Update checker** (`TRADINGAGENTS_NO_UPDATE_CHECK`): unnecessary network call.
- **Session sync, lessons and notes as authoritative trading memory**: only the pattern is
  useful; free-text lessons are not validated evidence.

## Dependencies and running costs

- Node >= 22, ESM/TypeScript. Runtime dependencies in `package.json` include the Vercel AI SDK
  and provider packages (`ai`, `@ai-sdk/anthropic`, `openai`, `openai-compatible`, `deepseek`,
  `google`, OpenRouter), `zod`, `ajv`, `yaml`, `ink`, `react`, `chalk`, `marked`, `pdfkit`,
  `yahoo-finance2`, `openapi-fetch`, `uuid` and related packages. Development uses Bun and TS.
- LLM calls: no USD prices in code. Usage is reported per run. Caps are steps and, when set,
  tokens and time; a run may include the main agent plus up to four specialists with 12-15 steps
  each. Cost therefore scales with the provider's token prices and the number of specialists and
  tool calls.
- Paid data: Tauric API key for news, filings, statements, profiles, ownership, corporate actions,
  technicals, macro series, instruments, syntheses and cross-sections. Hosted LLM keys are paid.
- Free/local: local model via `TRADINGAGENTS_BASE_URL`/`TRADINGAGENTS_MODEL` (Ollama, vLLM,
  LM Studio) plus Yahoo quotes/history and Polymarket. This runs at zero marginal API cost (local
  compute only) but has no news, filings or statement data. The optional Tauric sync and update
  check should stay off.
- **Zero-cost verdict:** software is Apache-2.0 and a free local setup is technically supported.
  The default configuration with Tauric data and hosted models is not zero cost. Use only the
  local-model path and free providers, and build the crypto data pack from TRYN's free providers.

## Security observations

- **Key handling:** credentials live in `~/.tauric/tradingagents/credentials.json` (or
  `TRADINGAGENTS_HOME`) with owner-only permissions; environment variables override stored keys
  (`src/config/credentials.ts`). `src/store/private-file.ts` enforces 0600 files and 0700
  directories, refuses symlinks, checks ownership and writes atomically; Windows skips POSIX mode
  checks. Error messages name a missing field but not its value. `src/models/scrub.ts` redacts
  API-key patterns from model error strings; the Tauric transport sends the bearer header only
  and avoids putting keys in error text (`src/data/tauric/transport.ts`). Keys are stored in
  plaintext files protected by file permissions, not encrypted at rest.
- **Untrusted content and prompt injection:** news, filings, tool results and other agents'
  reports enter the model context and can contain instructions. Defenses: `DATA_NOT_INSTRUCTIONS`
  in the main and specialist prompts; reports and memory notes are labelled as information, not
  instructions; there are no order, shell or arbitrary-URL fetch tools; tool inputs are strict.
  Residual exposure: prompt text is not a hard boundary; a sufficiently persuasive source can
  bias the answer, citations or memory notes. Optional sync uploads that content to Tauric.
  User-installed agents and skills are Markdown prompt files and are fully trusted once loaded;
  do not load untrusted skill or agent files. Saved memory notes are reused across sessions and
  should be treated as a persistent injection surface.
- **Network:** data comes through provider modules, not from model-chosen URLs. Article text
  returned by the news tool is third-party content and is untrusted data.
- **Secrets in clone:** no `.env` file was present or copied. The repo's install script
  (`curl ... | sh` in `README.md`) was not run.

## Scope of this read

Deep read: `README.md`, `docs/models.md`, `docs/usage.md`, agent and skill specs, `src/agents/`
loop/prompts/limits, `src/engine/` engine, delegation, memory, session, settlement, sync,
`src/tools/` registry, evidence, report, news, `src/contracts/` citations/limits,
`src/data/` capabilities, routes, yahoo provider, `src/store/` log/private-file, `src/config/`
credentials/settings, `src/models/` openai-compatible, scrub, chatgpt-auth.

Not read line by line: every data tool implementation, PDF/report rendering, CLI screens, the
large generated schema and catalog files, hosted-provider specifics, and the full test suite.
