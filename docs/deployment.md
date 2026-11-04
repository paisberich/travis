# TRYN deployment plan — Oracle Cloud Always Free (PROPOSAL ONLY)

> **Status: this is a plan, not a deployment.**
> No Oracle Cloud account has been created, no cloud resource has been provisioned, no billing
> or paid upgrade has been enabled, no hostname or TLS certificate exists, and TRYN has not
> been deployed anywhere. Nothing in this document has been executed or verified end-to-end.
> Every command below targets a future Ubuntu VM and uses clearly marked placeholders such as
> `<hostname>`, `<VM-IP>` and `<value>`. Real Telegram end-to-end verification (Mini App
> session exchange over a public HTTPS origin, BotFather URL, certificate issuance) remains
> **pending until an actual deployment is explicitly approved and performed**.

This plan follows the readiness work already merged into this branch: `backend/index.js` now
binds explicitly to `0.0.0.0`, retains the HTTP server handle, and implements an idempotent,
bounded shutdown (`SIGTERM`/`SIGINT` → stop Telegram polling → drain the HTTP listener → close
SQLite → exit `0`, or `1` on any cleanup failure). The behaviour is covered by
`tests/phase5-oracle-readiness.test.js`.

---

## A. Architecture

One proposed VM, one process, one database:

```
Telegram clients ──► https://<hostname> ──► Caddy (:80/:443, Let's Encrypt)
                     (Mini App /miniapp.html   │
                      and /api/*, same origin) ▼
                                       127.0.0.1:4100
                                       Node process (systemd):
                                         ├── Express API (backend/app.js)
                                         ├── Telegram polling bot (backend/telegram/*)
                                         └── SQLite (better-sqlite3, WAL) at
                                             /var/lib/tryn/data/tryn.db
                                             (on the VM's durable block volume)
```

- **One Ubuntu VM** in the Oracle account's home region, using an Always Free shape
  (see section B for the limits and caveats).
- **One Node.js process** runs the Express API **and** the Telegram polling gateway together
  (`npm start` → `node backend/index.js`). They are not split into separate services.
- **One SQLite database** on durable writable storage (the VM's block volume), written by that
  single process in WAL mode.
- **Caddy** terminates HTTPS on ports 80/443 and reverse-proxies to the local listener. It
  obtains and renews the Let's Encrypt certificate for `<hostname>`.
- **Exactly one polling consumer.** Telegram allows only one `getUpdates` consumer per bot;
  running two instances produces `409` conflicts. Do **not** scale to multiple instances or
  replicas — this is a single-instance architecture by design (there is no leader election or
  lock in the codebase).
- **The Telegram Mini App is served from the same HTTPS origin** as the API
  (`https://<hostname>/miniapp.html`, served by the backend's own asset allowlist in
  `backend/frontend/assets.js`), so the Mini App session cookie is same-origin and no CORS
  policy is involved.

---

## B. Prerequisites and cost limitations

- **Account verification may require a payment card.** Oracle's documentation states that
  "most users need a mobile phone number and a credit card to create an account. Your credit
  card will not be charged unless you upgrade your account." A cardless path could not be
  verified. **This task does not authorize creating an account, accepting any terms, enabling
  billing, or upgrading anything.**
- **Capacity is not guaranteed.** Always Free shapes can be unavailable in a region
  ("out of host capacity"); availability in the user's region is **not promised** here.
- **Eligibility and limits must be checked during signup** against the official Always Free
  documentation at that time. As verified on 14 October 2026 the documented allowance was:
  up to two `VM.Standard.E2.1.Micro` VMs (1 GB RAM each) and/or `VM.Standard.A1.Flex` ARM
  capacity within 1,500 OCPU-hours + 9,000 GB-hours per month, 200 GB of block-volume storage,
  and 10 TB/month outbound data transfer. Oracle also documents idle-compute reclamation
  (low CPU/network/memory over a 7-day window) and a 60-day account-activity rule — both are
  real risks for a low-traffic bot and must be re-read at signup.
- **No paid upgrade or billing activation is authorized by this task.** If the chosen
  resources can only be created by activating a paid tier, stop and ask.
- **Nothing has been provisioned.** No VM, no volume, no security list, no DNS record, no
  systemd unit and no deployment exist yet.

---

## C. Runtime setup (future VM — not yet executed)

**Node.js**
- Required version: **`>=22`** (`package.json` → `engines.node`), with npm (the repository uses `npm ci`, `npm start`, and `npm test`). The current runtime and tests use the locked `better-sqlite3` native SQLite driver; validate the selected architecture's install during a controlled host test.
- Install and run (repository checked out at `/opt/tryn` on branch
  `feat/phase5-oracle-readiness` or its successor):

  ```sh
  sudo mkdir -p /opt/tryn && sudo chown tryn:tryn /opt/tryn
  cd /opt/tryn
  npm ci
  npm start          # runs: node backend/index.js
  ```

- There is **no build step**; `npm start` is the existing, safe startup command.

**Native module (`better-sqlite3`)**
- `better-sqlite3` is a native dependency. It usually installs from a prebuilt binary; if the
  target architecture (notably ARM/Ampere) has no matching prebuild, compile it once:

  ```sh
  sudo apt-get update
  sudo apt-get install -y build-essential python3
  npm rebuild better-sqlite3
  ```

**Working directory and service user**
- `WorkingDirectory=/opt/tryn`, running as a dedicated non-login user `tryn`. The repository
  must be owned by that user. The process only needs write access to the database directory
  (section E) — not to the source tree.

**systemd unit** — `/etc/systemd/system/tryn.service` (placeholder paths only):

```ini
[Unit]
Description=TRYN backend (Express API + optional Telegram polling)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=tryn
Group=tryn
WorkingDirectory=/opt/tryn
EnvironmentFile=/etc/tryn/tryn.env
ExecStart=/usr/bin/npm start
Restart=always
RestartSec=5
# SIGTERM (default) triggers the graceful shutdown implemented in backend/index.js:
# stop polling → drain HTTP → close SQLite → exit 0/1. Give it room to finish:
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
```

- **Environment file permissions:** create `/etc/tryn/tryn.env` root-owned and group-readable
  by the service group only:

  ```sh
  sudo install -d -m 0750 -o root -g tryn /etc/tryn
  sudo install -m 0640 -o root -g tryn /dev/null /etc/tryn/tryn.env   # then edit the values
  ```

  Never commit this file and never paste its values into chat, logs or issues.
- **SIGTERM behaviour (implemented and tested):** on `SIGTERM`/`SIGINT` the process stops the
  Telegram heartbeat, stops accepting new HTTP connections, waits (bounded by a 10-second
  internal timeout) for in-flight requests, then closes SQLite and exits `0`. A stuck
  connection forces the remaining sockets closed after the bound; SQLite is then deliberately
  left to WAL recovery instead of being closed under a running handler, and the process exits
  `1`. Repeated signals never run the cleanup twice.

---

## D. Environment configuration (variable NAMES and purposes only — never values)

Configure these in `/etc/tryn/tryn.env` on the server. **No real values appear in this
document; none are committed to Git** (`.env*` is gitignored except the placeholder
`.env.example`).

| Variable | Required value / default | Purpose |
|---|---|---|
| `NODE_ENV` | `production` | Production flags in `backend/config`. |
| `DATABASE_URL` | absolute path, e.g. `/var/lib/tryn/data/tryn.db` | SQLite location (section E). Relative paths resolve against the process working directory — always use an absolute path on the volume. |
| `TELEGRAM_BOT_TOKEN` | secret | Server-side bot credential. Used to validate Mini App `initData` (HMAC) and, when polling, to call the Bot API. Never logged. |
| `TRYN_TELEGRAM_CHAT_IDS` | comma-separated numeric ids | Operator/Mini App allowlist. The bot stays inert and the session exchange refuses everyone unless this matches the verified user id. |
| `TRYN_TELEGRAM_DRIVER` | `polling` (default is `off`) | Explicit opt-in to outbound polling. With `off` (the test default) no network polling starts. |
| `TRYN_CONTROL_TOKEN` | secret, optional | Operator credential for every state-changing route. Takes precedence over the file. If neither source is configured, those routes answer `503 control_disabled` (fail-closed, not open). |
| `TRYN_CONTROL_TOKEN_FILE` | absolute path, optional | Private credential file (default `~/.config/tryn/operator-token`), mode `0600`, parent `0700`, owned by the service user, outside the repository. Preferred on hosts without a secret-variable field. See `docs/wispbyte-deployment.md`. |
| `TRYN_SYSTEM_MODE` | `PAPER` (the default) | Operational mode. `LIVE` is rejected by configuration validation at startup — live trading stays disabled. |
| `TRYN_API_PORT` | optional; use the platform-assigned port only when the host does not supply `PORT`; otherwise leave unset | Explicit HTTP listen port. Must be a decimal integer from `1` through `65535`. Takes precedence over `PORT`, then defaults to `4100`. |
| `PORT` | platform-provided when available; on Wispbyte, do not assume it is injected | Fallback HTTP listen port when `TRYN_API_PORT` is unset. If Wispbyte does not set it, configure `TRYN_API_PORT` in the server's startup/environment settings to the assigned port (for example, `14677`). The application binds to `0.0.0.0`; a configured port alone does not establish external reachability or panel port mapping. |

Recommended (optional) keys, names only: `TRYN_LOG_LEVEL`, `TRYN_MINIAPP_SESSION_TTL_MS`,
`HELIUS_API_KEY` / `HELIUS_RPC_URL` / `SOLANA_RPC_URL` / `WALLET_PUBLIC_KEY` for the read-only
views. All names and their defaults are documented in `.env.example` and
`docs/configuration.md`.

**Secrets handling on the server:** values live only in `/etc/tryn/tryn.env` with restrictive
permissions (above); they are never written to source, commits, documentation or the
journal of the application's own logs (startup and shutdown logs were verified to print only
lifecycle facts — see `tests/phase5-oracle-readiness.test.js`).

---

## E. SQLite persistence

- **Absolute path on the durable volume**, set once via `DATABASE_URL`, e.g.
  `/var/lib/tryn/data/tryn.db` (create the directory on the VM's block/boot volume, owned by
  `tryn`). `backend/db/index.js` creates the parent directory if it is missing.
- **Keep the trio together:** `tryn.db`, `tryn.db-wal` and `tryn.db-shm` are created side by
  side by `journal_mode = WAL`. Never put them on different filesystems and never move one
  without the others; move the whole directory (stop the service first).
- **Migrations run during startup and fail closed** — verified against the current code
  (`backend/db/index.js`): **schema version `11`** is distinct from the migration count: there are **eleven migration records** (`0001` through `0011`) in `schema_migrations`. Pending migrations are applied in order, each inside its own transaction and recorded in the ledger; a failing migration is rolled back, the error propagates, and `initializeDatabase()` closes the partially opened SQLite handle while preserving the migration error. Startup must be verified with the actual host/runtime before any readiness claim; readiness is `/api/ready` and fails closed if the persisted risk state is unavailable.
- **Backup (WAL-consistent).** Prefer SQLite's online backup, which is safe while the service
  is running and always yields a transactionally consistent copy:

  ```sh
  # SQLite online backup (consistent under WAL, works with an active writer):
  sqlite3 /var/lib/tryn/data/tryn.db ".backup '/var/backups/tryn/tryn-$(date +%F).db'"
  ```

  Equivalent alternative with the installed driver (run from /opt/tryn as the service user):

  ```sh
  node -e "require('better-sqlite3')('/var/lib/tryn/data/tryn.db').backup('/var/backups/tryn/tryn-backup.db').then(()=>process.exit(0))"
  ```

  Do **not** copy the live files with `cp` while the service is running, and do not use
  `.dump` as the primary mechanism (it is a logical export, not the WAL-consistent file).
- **Retention and permissions:** daily backups, keep the newest 14; directory `0700`,
  files `0600`, owned by the service user. Never print database contents, session rows or
  journal entries into logs while verifying a backup.
- **Restore (service stopped):**

  ```sh
  sudo systemctl stop tryn
  sudo install -m 0640 -o tryn -g tryn /var/backups/tryn/tryn-YYYY-MM-DD.db /var/lib/tryn/data/tryn.db
  sudo rm -f /var/lib/tryn/data/tryn.db-wal /var/lib/tryn/data/tryn.db-shm   # only with the service stopped
  sudo systemctl start tryn     # startup migrations re-run as no-ops on an already-current database
  ```
- **Off-instance copy required.** Backups that stay on the VM protect against application and
  restart failures but not instance loss. Copy them off the VM over SSH to storage you
  control; that off-instance copy is what makes recovery from reclamation or account loss
  possible.

---

## F. Caddy and HTTPS (not yet created)

- **DNS:** create an `A` record for `<hostname>` pointing at `<VM-IP>` (a free dynamic-DNS
  name or a domain you already own both work). **No such record exists yet.**
- **Ports:** open only `22` (SSH, optionally restricted), `80` and `443` in the Oracle
  security list **and** the host firewall. The Node API port (`4100`) must remain
  **inaccessible from the public internet**: even though the process binds `0.0.0.0`, nothing
  may reach it except Caddy on the same host.
- **Caddyfile sketch** (placeholders):

  ```caddyfile
  <hostname> {
      reverse_proxy 127.0.0.1:4100
  }
  ```

  Caddy obtains and renews the Let's Encrypt certificate automatically while ports 80/443
  are reachable, and forwards `X-Forwarded-Proto: https`.
- **Forwarded HTTPS handling — verified in code:** `backend/app.js` → `isSecureRequest()`
  reads the `x-forwarded-proto` header directly, so session cookies are marked `Secure`
  correctly behind Caddy without any `trust proxy` change. The Mini App session exchange and
  the operator session cookie therefore behave the same over HTTPS as they do locally.
- **Telegram Mini App URL — configure only after the hostname and certificate actually
  exist:** in BotFather set the Mini App / menu-button URL to
  `https://<hostname>/miniapp.html`. Until a real deployment happens, this URL is a
  placeholder; **no certificate or hostname has been issued.**

---

## G. Verification and recovery (to be performed only after a real deployment)

**Service status and logs**

```sh
systemctl status tryn
journalctl -u tryn -f
```

`GET /api/health` verifies process response, SQLite queryability and a verified persisted operational state (a verified OFF is healthy); it does not check providers or trading readiness. Use `GET /api/ready` as the fuller dependency/readiness gate; it returns 503 when SQLite, PAPER-only intelligence, operational state, or persistent risk state cannot be verified. Provider and Telegram connectivity remain explicitly unverified unless separately tested. The readiness response does not make an external provider call.

**Health check**

```sh
curl -fsS http://127.0.0.1:4100/api/health          # local
curl -fsS https://<hostname>/api/health             # through Caddy, after DNS + certificate
```

`/api/health` returns HTTP 200 with `"status":"ok"` and `"liveTradingEnabled":false` when the process is alive. `/api/ready` returns 200 only when local required state is verified, otherwise 503; neither endpoint verifies external market-provider or Telegram connectivity.

**Database survives a controlled restart**

```sh
sudo systemctl restart tryn
curl -fsS http://127.0.0.1:4100/api/system/mode      # recorded mode and audit history persist
```

The `mode`/`recentChanges` reported after the restart come from the same file; also confirm
the file's modified time and that only one `tryn.db` (with its `-wal`/`-shm` while running)
exists under `/var/lib/tryn/data/`. The equivalent behaviour is covered offline by the test
"the database and its migrations survive a controlled restart".

**Exactly one polling consumer**

```sh
systemctl list-units --type=service | grep tryn      # exactly one unit
grep -c "polling started" <(journalctl -u tryn -b)   # one start per boot/run
```

Symptom of accidental duplication: repeated Telegram `409 Conflict: terminated by other
getUpdates request` errors in the journal. The fix is always "run one instance", never
"scale up".

**Restore from backup** — the procedure in section E.

**If the VM is stopped, reclaimed or otherwise unavailable**

1. The Mini App and dashboard will show explicit error/`503` states; nothing fails open and
   no trading path exists (live trading is disabled by configuration regardless).
2. `Restart=always` covers ordinary crashes and reboots of an existing VM.
3. If the instance is gone: recreate a VM in the console, reattach the preserved boot volume
   **or** restore the newest off-instance backup (section E) into
   `/var/lib/tryn/data/tryn.db`, reinstall Node/Caddy, restore `/etc/tryn/tryn.env` and the
   systemd unit, update the DNS record to the new public IP if it changed, and start the
   service. Startup migrations re-run automatically.

**Pending until real deployment:** Telegram end-to-end verification — BotFather URL wiring,
certificate issuance, a real signed `initData` exchange producing a Mini App session, and a
real allowlisted chat exercising `/status` — cannot be claimed from this repository alone and
has **not** been performed.
