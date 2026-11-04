# Wispbyte deployment runbook (TRYN / TRAVIS SCOTT)

This is the concrete sequence for the existing Wispbyte Node.js service. It has **not** been
executed against the live panel from this repository: Wispbyte filesystem, Console and
permission capabilities are not verifiable here. Treat every step as a local procedure to run
on the host, and do not claim live verification until each check is actually observed.

## Target assumptions

| Item | Value |
|---|---|
| Runtime | Node.js 22.23.4 (`package.json` requires `>=22`) |
| Project directory | `/home/container/tryn-main` |
| Startup command | `node backend/index.js` (unchanged) |
| Bind | `0.0.0.0`, port `TRYN_API_PORT`, then platform `PORT`, then `4100` |
| Database | `<project>/data/tryn.db` in WAL mode unless `DATABASE_URL` is set |
| Native module | `better-sqlite3` (rebuild after a Node/ABI change) |
| Mode | PAPER only; `LIVE` is rejected at configuration validation |
| Initial operational state | persisted OFF |

## 1. Back up the current runtime data

Use the SQLite online backup while the service is running (consistent under WAL):

```sh
mkdir -p /home/container/tryn-backups
chmod 700 /home/container/tryn-backups
node -e "require('better-sqlite3')(process.env.DATABASE_URL||'data/tryn.db').backup('/home/container/tryn-backups/tryn-'+new Date().toISOString().slice(0,10)+'.db').then(()=>process.exit(0))"
chmod 600 /home/container/tryn-backups/*.db
```

Alternatively stop the service first and copy `tryn.db`, `tryn.db-wal` and `tryn.db-shm`
**together**. Never copy only the main file while the service is writing. Keep backups outside
the repository; `data/*.db`, `data/*.db-wal`, `data/*.db-shm`, `data/*.db-journal` and
`data/backups/` are gitignored.

## 2. Update the repository files

Pull or upload the target revision, preserving `.env`, `data/`, backups and any operator-created
paths. Do not overwrite the live database with a repository file.

## 3. Install dependencies

```sh
cd /home/container/tryn-main
npm ci --omit=dev
```

`supertest` is a runtime dependency in this repository but is only used by tests; `--omit=dev`
does not remove it because it is listed under `dependencies`. If the panel's installer expects a
different command, keep `npm ci` as the source of truth.

## 4. Rebuild the native module (only when required)

After a Node major/ABI change or if startup reports a `better-sqlite3` binding error:

```sh
npm rebuild better-sqlite3
```

The observed Wispbyte environment already rebuilds this successfully.

## 5. Provision the private operator credential

Preferred location:

```
/home/container/.config/tryn/operator-token
```

- parent directory `0700`
- file `0600`
- owner = the Linux user that runs Node
- outside `/home/container/tryn-main`
- one URL-safe token (32–512 characters), no other lines

Interactive Console (recommended, hidden input):

```sh
cd /home/container/tryn-main
node backend/auth/operator-credential.js bootstrap
```

For a custom absolute path:

```sh
TRYN_CONTROL_TOKEN_FILE=/home/container/.config/tryn/operator-token \
  node backend/auth/operator-credential.js bootstrap
```

File-manager method: create the directory and file, set modes `0700`/`0600`, and verify the
owner matches the Node process. Generate the token on a trusted local machine
(`openssl rand -hex 32`) and paste it only into the private file. Never send it through chat,
Git, a URL, a public log or a shared terminal.

If the panel cannot create paths outside the project, cannot set modes/ownership, or runs the
file manager as a different user, **stop**: the credential architecture cannot be provisioned
safely there and protected operations must remain disabled. Do not weaken the checks and do not
commit a token.

`TRYN_CONTROL_TOKEN` in the environment still works for compatibility and takes precedence over
the file; `TRYN_CONTROL_TOKEN_FILE` selects a different absolute file path.

## 6. Restart the service

Restart through the Wispbyte panel so the new code and credential are loaded. A restart is
required after initial provisioning and after every rotation. Do not start a second instance:
SQLite, rate limits, scheduler leases and Telegram polling are single-process by design.

## 7. Check health and status

```sh
curl -fsS http://127.0.0.1:<port>/api/health
curl -fsS http://127.0.0.1:<port>/api/ready
curl -fsS http://127.0.0.1:<port>/api/status
curl -fsS http://127.0.0.1:<port>/api/system/mode
```

Expected after a clean start:

- `/api/health` → `200`, `liveTradingEnabled: false`
- `/api/ready` → `200` (`database`, `intelligence`, `operationalState`, `riskState` all true)
- `/api/status` → `operational: "OFF"`, `liveTradingEnabled: false`,
  `controlSurface: "operator_token_required"`
- `/api/system/mode` → `mode: "OFF"`, `available: true`, `verified: true`
- `/api/market/status` → providers configured, connectivity `unverified` until a real request
- `/api/market/scans` → empty or historical runs, never a fabricated success

## 8. Authenticate through the existing frontend

Open the Settings control surface, enter the token once, and confirm the session works. The
browser receives an `HttpOnly; SameSite=Strict` cookie and an in-memory CSRF value; the master
token is never stored in HTML, JS, URLs or browser storage.

## 9. Confirm Operational remains OFF

`/api/system/mode` must report a verified OFF before any operator turns it ON. A restart must
never resume activity automatically. Turning ON only permits scanning/evaluation; the risk
engine and kill switch still decide every action.

## 10. Confirm LIVE remains inaccessible

- `/api/status` and `/api/intelligence/status` report `liveTradingEnabled: false`.
- `POST /api/system/mode {"mode":"LIVE"}` with a valid operator credential returns `400
  invalid_mode`.
- Startup with `TRYN_SYSTEM_MODE=LIVE` fails configuration validation.
- No wallet signing, transaction broadcast or exchange order route exists.

## Rotation

```sh
node backend/auth/operator-credential.js rotate
```

The helper validates the existing file and atomically replaces it. Restart afterwards; sessions
issued under the previous credential are revoked at startup.

## Rollback

Stop the service, restore the newest verified backup into `data/tryn.db`, remove the stale
`-wal`/`-shm` sidecars **only while stopped**, and start the previous revision. Migrations are
additive and are not reversed; keep a backup taken before upgrading.

## Unverified on the live host

- actual panel support for hidden paths outside the project, `chmod`/`chown` and an interactive
  Console shell;
- external port mapping and TLS termination;
- real provider connectivity and rate-limit quotas;
- Telegram polling against the live bot;
- persistence of `data/` across panel restarts or redeploys.

A successful deployment check does not prove any of the above.
