# Railway Trial deployment preparation (Phase 7B)

**Preparation only. No Railway account data was inspected, no resource was created or changed, and no deployment or public domain was configured.** These instructions are for the user's existing Trial and require explicit approval before any dashboard changes.

## Repository readiness

The current code already provides the required service integration:

- `package.json` has `npm start` → `node backend/index.js` and requires Node.js `>=22`, matching locked `better-sqlite3@13.0.3` (`engines.node >=22`). Railway detects this package engine. Keep any higher-priority Railway Node version override at 22 or newer.
- The server binds `0.0.0.0` and uses `TRYN_API_PORT || PORT || 4100`; Railway's injected `PORT` works when `TRYN_API_PORT` is left unset.
- `DATABASE_URL` is passed to `better-sqlite3`; `backend/db` accepts an absolute path and creates its parent directory. SQLite WAL/SHM files are sidecars beside the database, so they will share `/data` when the database is at `/data/tryn.db`.
- Startup opens and migrates the database before `app.listen()`. A migration error exits nonzero before the health endpoint can answer.
- `GET /api/health` is a readiness check, not a liveness check: it returns HTTP 200 only when the initialized SQLite connection responds and persisted operational state is verifiable; otherwise it returns HTTP 503 with sanitized `database` and `operationalState` check labels. A verified OFF state is healthy (safe, idle operation), while a missing/unreadable state is not. `liveTradingEnabled` remains false. Railway health checks run during deployment and are not ongoing uptime monitoring.
- New DBs seed the operational state as OFF. `LIVE` is rejected during config validation. Telegram polling and autonomous scheduling are separate, explicit opt-ins and both default off.
- The architecture is single-process/single-replica: SQLite, Telegram long polling, scheduler locks, and request guards are local to the process.

No runtime code change is needed for a basic Railway web service. Do not add `railway.toml` or `railway.json` for this new service: Railway documents legacy Config as Code as deprecated, and those files do not declaratively create or mount a volume. Configure the service in the Railway dashboard after approval. IaC can declare resources but requires a separate explicit plan/apply action and is outside this preparation.

## Required Railway dashboard configuration (after explicit approval only)

1. **Create/link a service** from the TRYN GitHub repository and select the intended branch. Railway detects the Node project and uses npm. Use the existing start command `npm start`; no custom build command is needed for this backend. Ensure the dependency install uses the committed lockfile if one is present in the selected revision; otherwise Railway's package-manager detection applies.
2. **Attach one volume** to the service at exactly `/data` (Trial documentation currently lists a 0.5 GB volume allowance). Use one replica only; Railway volumes do not support replicas and redeploys have a short downtime window.
3. Set these non-secret service variables:

   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | `/data/tryn.db` |
   | `NODE_ENV` | `production` |
   | `TRYN_SYSTEM_MODE` | `PAPER` |
   | `TRYN_AUTONOMY_ENABLED` | `false` initially |
   | `TRYN_TELEGRAM_DRIVER` | `off` initially |
   | `TRYN_API_PORT` | **Do not set**; allow Railway's `PORT` to be used |

   Keep the initial operational state OFF. Before intentional paper operation, an authenticated operator must change it to ON. Set a high-entropy `TRYN_CONTROL_TOKEN` as a Railway secret through the dashboard before that action; without it, every state-changing route remains `503 control_disabled` and the service stays safely OFF. Enabling the scheduler (`TRYN_AUTONOMY_ENABLED=true`) and the Telegram poller (`TRYN_TELEGRAM_DRIVER=polling`) are separate operator choices; neither is required to verify basic hosting. No public market provider keys are needed for the default offline heuristic and keyless DexScreener path. Helius is optional.
4. **Secrets, only if deliberately enabling operator controls or Telegram:** use Railway's variable UI (never source code or a committed file). Set a high-entropy `TRYN_CONTROL_TOKEN` through a secure secret manager for authenticated state changes; the app does not generate this secret automatically. To enable the read-only bot later, set `TELEGRAM_BOT_TOKEN`, `TRYN_TELEGRAM_CHAT_IDS`, and `TRYN_TELEGRAM_DRIVER=polling`. Never put values in a URL or deployment logs. Do not configure wallet signing or transaction credentials; no such execution should be enabled.
5. Set the service health check path to `/api/health` (the service's assigned port is used by Railway). A successful deployment check establishes that startup reached the HTTP listener; it does not prove that Telegram egress, provider calls, polling, scheduled cycles, or later uptime are healthy.
6. Before generating a Railway public domain, account for the public read surface: `/api/health`, `/api/status`, `/api/system/mode`, market, positions, paper journal, and other GET routes do not require authentication. Do not store private/user-sensitive information in these responses. State-changing routes require `TRYN_CONTROL_TOKEN`; without it, they fail closed with `503 control_disabled`. After approval, generate a domain and independently request `https://<assigned-domain>/api/health`; confirm HTTP 200 and `liveTradingEnabled:false`. Do not configure the Telegram Mini App URL until this check succeeds and the public origin is intentionally approved.
7. In Railway's workspace **Usage** view, inspect trial credit balance and estimated usage before and after starting the service. Use the service Metrics and deploy/runtime logs to monitor CPU, memory, storage, and failures. Set a hard usage limit/alerts if available and acceptable. These controls can stop workloads; they do not guarantee the Trial credit will last.

## Trial and cost boundaries

Current official Railway docs describe a new Trial as a one-time **$5 usage credit** for **up to 30 days**; exhausting the credit sooner can end the Trial before day 30. Railway documents a move to the Free plan after Trial, with a separate $1/month usage credit; this is not the paid Hobby plan and does not guarantee the service will remain active if its usage exceeds available credit. The Trial permits a service and a persistent volume (current Trial volume allowance: 0.5 GB). Full-vs-limited Trial networking depends on the account: Limited Trial has restricted outbound networking and the docs do not guarantee access to Telegram, DexScreener, or Helius; Full Trial has broader network access. The actual account type and remaining credit cannot be inferred here.

Railway's published Hobby plan is not the Trial: it is $5/month with $5 usage included, and usage above included amounts is billable. After Trial, Railway currently lists the Free plan at $1/month of usage credit; this is a separate allowance, not proof that a continuously running service and volume will remain active without interruption. Do not upgrade, add a payment method, buy credits, or accept a billing commitment without separate explicit approval. Railway documents deletion of Trial volumes 30 days after the Trial credit expires. The documentation does not guarantee uninterrupted operation or permanent free persistence. Check the account's actual Trial status, remaining credit, expiry, outbound access, and any existing usage limits in the dashboard before deploying.

Continuous Node runtime plus volume usage can consume Trial credit faster than 30 days. The codebase and public documentation cannot predict the user's bill or remaining trial time. Stop before deployment if a screen indicates an upgrade, payment method, paid resource, or charge.

## External network dependencies

- Public inbound HTTPS for a Mini App or remote client requires enabling Railway public networking/domain after approval.
- Telegram long polling and DexScreener use outbound HTTPS. Helius uses outbound HTTPS only when configured. Railway Full Trial networking is documented as unrestricted; Limited Trial outbound restrictions are account-specific/unspecified. Verify outbound access without enabling unsafe behavior; do not assume it works from a Limited Trial.
- If Telegram is not explicitly enabled, no Telegram network request is made. If Helius credentials are absent, its optional enrichment remains disabled/degraded; it is not required for the base app.

## Persistence and restart behavior

`DATABASE_URL=/data/tryn.db` places `tryn.db`, `tryn.db-wal`, and `tryn.db-shm` together on the mounted volume. Railway mounts the volume at service runtime, not during build. The DB migration runner applies additive migrations before listening; a migration failure prevents the health endpoint from going ready. A fresh database initializes OFF. Existing `operational_state` is persisted on that volume, but `startServer()` resets a prior `ON` to a verified `OFF` at every process start (audited as `restart_reset`), so an ordinary restart/redeploy with the volume attached does not resume activity. Verify `GET /api/system/mode` reports OFF after startup; if it reports a prior ON, the running revision predates the restart-reset policy. Back up the SQLite database using the existing documented WAL-safe backup guidance before any operation that could replace/detach the volume; never copy only the main DB file while it is live.

A Railway volume is not a backup. Verify the DB path, take a consistent backup, and test a controlled restart and redeploy before relying on retained state. Re-deployments have downtime for a volume-backed service. Do not scale replicas.

## Official Railway references

- [Free Trial and Trial limits](https://docs.railway.com/pricing/free-trial)
- [Plans and included resource credits](https://docs.railway.com/pricing/plans)
- [Pricing FAQs, credit exhaustion and volume retention](https://docs.railway.com/pricing/faqs)
- [Outbound networking and Trial restrictions](https://docs.railway.com/networking/outbound-networking)
- [Volumes](https://docs.railway.com/volumes) · [Volume reference](https://docs.railway.com/volumes/reference)
- [Application failed to respond / PORT binding](https://docs.railway.com/networking/troubleshooting/application-failed-to-respond)
- [Deployment health checks](https://docs.railway.com/deployments/healthchecks)
- [Public networking](https://docs.railway.com/networking/public-networking)
- [Project usage](https://docs.railway.com/projects/project-usage) · [Metrics](https://docs.railway.com/observability/metrics) · [Logs](https://docs.railway.com/observability/logs)
- [Cost controls](https://docs.railway.com/pricing/cost-control)
- [Config as Code deprecation](https://docs.railway.com/config-as-code) · [Infrastructure as Code](https://docs.railway.com/infrastructure-as-code)
