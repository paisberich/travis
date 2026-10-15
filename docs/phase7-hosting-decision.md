# Phase 7 — hosting decision and safe preparation

**Decision: no compliant operational host was verified. No account, resource, bot, or deployment was created.**

TRYN's operational service is a single Node.js process (`npm start`) that must keep Telegram long polling and the opt-in autonomy scheduler alive while storing SQLite/WAL data on persistent writable storage. It binds to `0.0.0.0`, supports an injected `PORT`, and already has bounded ordered shutdown. A static host does not meet these runtime requirements. A sleeping or ephemeral-filesystem web service cannot safely own the live SQLite database or continuous poller.

## Host assessment (official documentation)

| Candidate | Evidence | Decision |
|---|---|---|
| Render Free Web Services | [Free services](https://render.com/docs/free) spin down after 15 minutes without inbound traffic; local filesystem changes are lost on spin-down/restart/redeploy. [Persistent disks](https://render.com/docs/disks) are not available to free services. | Reject for always-on polling and persistent SQLite. |
| Railway Free | [Plans](https://docs.railway.com/pricing/plans) list $1 monthly Free-plan credit and a 0.5 GB volume allowance. [Volume reference](https://docs.railway.com/volumes/reference) describes persistent volumes but warns that volumes created during Trial are deleted 30 days after trial credits expire unless upgraded. [Free trial](https://docs.railway.com/pricing/free-trial) distinguishes limited trial from the Free plan; [serverless](https://docs.railway.com/deployments/serverless) may sleep after inactivity if enabled. | Closest managed candidate, **not verified** against the strict €0 continuing-cost, unrestricted outbound Telegram access, and volume-retention requirements. Do not deploy on assumptions; first verify eligibility, egress, volume retention after trial, and measured monthly usage in the intended account. |
| Fly.io | [Pricing](https://docs.fly.io/about/pricing) and [free trial](https://docs.fly.io/about/free-trial) describe a limited trial, not ongoing free compute. [Volumes](https://docs.fly.io/volumes/overview/) are available but compute/storage are billable. | Reject: no verified ongoing €0 operation. |
| Koyeb | [Instances](https://www.koyeb.com/docs/reference/instances) and [volumes](https://www.koyeb.com/docs/reference/volumes) document free-instance limitations including scale-to-zero and no persistent volumes; [signup policy](https://www.koyeb.com/blog/sustaining-free-compute-in-a-hostile-environment) says card verification can be requested. | Reject: free tier cannot provide the required durable disk and continuous worker. |
| Oracle Cloud Always Free | [Always Free resources](https://docs.oracle.com/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) describe compute/storage but warn about idle reclamation. [Signup requirements](https://docs.oracle.com/en-us/iaas/Content/GSG/Tasks/signingup_topic-Sign_Up_for_Free_Oracle_Cloud_Promotion.htm) require card verification. | Reject under the no-card requirement. The existing Oracle proposal in `docs/deployment.md` is not a compliant selection. |
| Replit | [Published app filesystem](https://docs.replit.com/build/troubleshooting) is not persistent; [deployment types](https://docs.replit.com/features/publishing/deployment-types) distinguish always-on paid Reserved VM from task-style Scheduled Deployments. | Reject for durable local SQLite and free continuous service. |

Therefore, this phase does **not** designate a production host. Railway is the nearest candidate to re-evaluate if the user accepts investigating account-specific limits, but those checks and any service deployment require explicit approval. A free-tier label or a small credit allowance is not proof of €0 ongoing cost.

A separately hosted static TRAVIS SCOTT page would be only a public mock-data demo, not TRYN: it cannot run Node, Telegram polling, the scheduler, or SQLite. [GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages) supports static HTML/CSS/JS but GitHub Free requires a public repository and [excludes commercial SaaS use](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits). [Cloudflare Pages](https://developers.cloudflare.com/pages/framework-guides/deploy-anything/) can serve static assets (including from a private Git repo), but that does not provide this Node+SQLite worker. No static demo was selected or published.

## Safe backend readiness checklist for a later approved host

The repository already supplies the core process integration; no runtime or security bypass is needed for a host that provides a durable disk and always-on Node service:

1. Use one process/replica only. Telegram `getUpdates`, scheduler state, and request guards are process-local; do not scale horizontally.
2. Set `PORT` from the host and leave `TRYN_API_PORT` unset unless deliberately overriding it. Bind the public proxy to HTTPS and keep the app's origin policy intact.
3. Mount a durable writable volume and set `DATABASE_URL` to an **absolute path on that mount**. Keep the SQLite database, `-wal`, and `-shm` siblings together. Confirm volume retention across restart and redeploy before using real records.
4. Preserve the defaults: `TRYN_SYSTEM_MODE=PAPER`, operational state starts OFF, `TRYN_AUTONOMY_ENABLED=false`, and `TRYN_TELEGRAM_DRIVER=off`. Only an authorized operator may enable operational state; scheduler/polling opt-ins are separate. Keep `LIVE` rejected.
5. Store credentials only in the host's secret manager: `TRYN_CONTROL_TOKEN`, `TELEGRAM_BOT_TOKEN`, and `TRYN_TELEGRAM_CHAT_IDS` as applicable. Never put values in Git, frontend assets, URLs, or logs. Optional provider keys are not required for the offline heuristic and keyless market path.
6. Require HTTPS for the Mini App and operator session cookies, use exactly one polling consumer, and verify the host sends SIGTERM with enough time for the tested Telegram/HTTP/scheduler drain before SQLite closes.
7. Before any live service is enabled, independently test restore/backup of the entire SQLite database and validate that shutdown/redeploy does not lose it. Do not enable real-money execution; it is not implemented.

This checklist is preparation, not proof of host compatibility. Until a host is explicitly chosen and deployed with permission, TRYN remains an undeployed codebase. The existing Oracle-specific deployment plan is retained only as a historical proposal; it is blocked by card verification and is not endorsed by this decision.
