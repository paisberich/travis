# Railway startup segmentation fault — Phase 7E diagnostics

## What is confirmed locally

The observed Railway log (`npm start`, then `node backend/index.js`, then `Segmentation fault`) identifies a native process crash, but by itself does **not** identify which module or startup stage caused it. The order matters: `backend/index.js` imports its modules at top level before `startServer()` runs. `backend/config` calls `dotenv.config()` while imported, explaining the env-injection notice before `startServer()`; then the entrypoint imports the app, DB module, and the remaining services. `backend/db/index.js` imports `better-sqlite3` at module load. SQLite itself is opened later in `startServer()` by `initializeDatabase()`, and migrations happen before `app.listen()`.

Repository evidence:

- `package.json` and the lockfile require Node `>=22`; the lock pins `better-sqlite3@13.0.3`, which independently declares `engines.node >=22`.
- The only native dependency in the application runtime is `better-sqlite3`; `node-addon-api` is its JavaScript/C++ addon interface dependency. Other direct packages (`dotenv`, `express`, `supertest`, `winston`) do not ship native addons.
- `better-sqlite3` selects a prebuilt binary by the actual OS, architecture, and Linux libc family; if no prebuild exists it tries `build/Debug` or `build/Release`. A runtime/build architecture or libc mismatch, unsupported Node ABI/N-API, or a damaged/incorrect native binary is therefore plausible, not yet proven.
- In this workspace the runtime is Node `v22.23.2`, Linux x64/glibc, ABI 127, N-API 10. The packaged `prebuilds/linux-x64.node` loads and executes a real in-memory SQLite query successfully.
- A safe local `npm start` reproduction with a temporary DB, PAPER mode, operational state OFF, Telegram off, and scheduler disabled completed migrations, logged that the service was running, and shut down cleanly on SIGTERM.

These local checks show the repository can start in this particular environment; they do not prove Railway used the same Node patch release, ABI, architecture, libc, build image, or native artifact. No Railway deployment logs/configuration/account were accessed for this investigation.

## Run the diagnostic in Railway's actual runtime

First inspect the failed deployment's **Build Logs** and **Deploy Logs** in the Railway dashboard. Record the selected Node version, builder/install process, and any available non-secret platform/build details; do not copy environment values into logs or chat.

Railway documents `railway ssh` as running inside a deployed service container. For example, after linking the intended project/service/environment and confirming a target instance is running:

```sh
railway ssh -- node --version
railway ssh -- node -p "JSON.stringify({platform:process.platform,arch:process.arch,abi:process.versions.modules,napi:process.versions.napi})"
railway ssh -- node scripts/diagnose-railway-segfault.js
railway ssh -- node scripts/diagnose-railway-segfault.js --loopback
```

`railway run <command>` and `railway shell` run locally with service variables; they do **not** execute inside Railway's container. Do not use them as evidence about the deployed native runtime. See [Railway SSH](https://docs.railway.com/cli/ssh), [Railway Run](https://docs.railway.com/cli/run), and [Railway Shell](https://docs.railway.com/cli/shell).

The second probe command adds only a listener on `127.0.0.1` and ephemeral port 0, requests `/api/health` locally, then closes it. It does not bind Railway's public interface or injected port. It constructs the app without the production DB, scheduler, or Telegram gateway and does not call `startServer()`.

### Can the existing failed deployment run this?

Only if the target container is currently running/reachable **and** already contains `scripts/diagnose-railway-segfault.js`. A stopped/failed container cannot be assumed SSH-accessible; Railway's documented SSH command connects to a deployed container, and there is no documented offline exec facility for a stopped container. During a crash loop SSH might catch a running interval, but this is not guaranteed and the probe must exist in that image. If a previous deployment is still running, SSH tests that previous running image—not the stopped failed deployment. See [Deployment actions](https://docs.railway.com/deployments/deployment-actions) and [deployment states](https://docs.railway.com/deployments/reference).

Thus, unless the existing image already includes this script and a container remains up long enough, the practical way to run these checkpoints in Railway is a **new deployment** of a revision containing the diagnostic script. The current production command remains `npm start` (`node backend/index.js`); it does not invoke the probe, and no Railway config-as-code file overrides it. For a diagnostic-only deployment, temporarily set the Railway service's Start Command to exactly:

```sh
node scripts/diagnose-railway-segfault.js
```

Do not change `package.json`'s `start` script. This command runs the existing in-memory probe and exits; it does not keep the web service online, so use it only for a controlled diagnostic window. After collecting the `TRYN_DIAG` output, restore the service Start Command to `npm start` before deploying the normal service again. A revision containing the probe must first be available to Railway; changing the command on the existing image cannot make an absent script appear. This task does not change Railway settings or deploy. A diagnostic deployment consumes normal build/runtime usage and may restart the service or incur brief downtime; exact cost depends on the Railway plan, credit balance, and runtime, which were not inspected. Do not deploy merely to test the hypothesis.

For the current failed deployment specifically, the probe files are uncommitted in this workspace, so that existing image cannot contain these changes by virtue of this work. It cannot run the probe as-is without either an already-running image that independently has the script or a deployment of a revision containing it. This task did not deploy.

The minimum local change is limited to the existing diagnostic script, its focused test, and this guide; it adds no dependencies and changes no application startup behavior or Railway configuration.

## Checkpoint interpretation

Each line is synchronously written as `TRYN_DIAG stage=<stage> result=<begin|ok|failed|skipped|observed>`. The last `begin` without an `ok` (or a `failed` marker) identifies where execution stopped:

- `runtime`: safe Node/platform/ABI facts; no environment values are printed.
- `configuration-module-import`, `application-module-import`, `database-module-import`, and the service import checkpoints isolate JavaScript import/evaluation stages. The config import calls dotenv's normal loader but emits no config or env contents.
- `native-sqlite-module-load`: loading the native addon independently of an open connection.
- `sqlite-memory-open`, `sqlite-memory-query`, `sqlite-memory-close`: native connection/open, minimal SQL execution, and close are independently exercised against literal `:memory:`.
- `configuration-parse`: calls config construction with explicit PAPER, Telegram-off, scheduler-off, and `DATABASE_URL=:memory:` overrides; it does not print the returned object. No production config DB URL is passed to initialization.
- `isolated-migrations-open`, `isolated-migrations-apply`, and `isolated-migrations-close`: opens a separate in-memory SQLite database, runs the real migration function, verifies its initial operational state is OFF, and closes it.
- `application-construction`: builds Express app/routes only; it does not create providers, start trading, or open a persistent DB.
- `loopback-listener-start`, `loopback-health-request`, `loopback-listener-close`: optional local-only HTTP check. By default this section is `skipped`.

A segfault before/at native load strongly narrows attention to module loading/runtime compatibility; a crash at open/query/close narrows it further to the native SQLite operation. `isolated-migrations-open` separately tests the connection and SQLite pragmas; `isolated-migrations-apply` runs schema migration work. A failure during migration application could be migration logic or SQLite behavior. If every stage succeeds but the normal process still segfaults, the cause lies in an unexercised path or interaction—e.g. production DB open/migrations, pre-listener service construction, polling, scheduler, or Railway lifecycle—and is not resolved by this probe. The probe's failure stage is evidence, not by itself proof of a unique root cause.

Preserve the complete `TRYN_DIAG` output, process exit status/signal, exact target instance/deployment identity, runtime version/platform/architecture/ABI, and relevant Build/Deploy log excerpt with secrets redacted. Do not infer “SQLite caused it” merely from the dependency list or the bare segmentation-fault line.

## Safety and scope

The probe reads no environment values for output and never passes `config.databaseUrl` to a DB initializer; the only database path is the literal `:memory:` passed to the native constructor. It tests a plain `SELECT 1`, actual migrations in memory, and verifies that isolated new state is OFF. It does not start `startServer()`, Telegram polling, autonomy timers, market execution, wallet operations, or trading. The optional HTTP listener binds only to loopback on an OS-assigned ephemeral port. It neither deploys nor changes Railway settings/billing. Imports may load modules and config may hold secrets in memory, but neither are serialized or logged. The probe does not alter application runtime behavior or contact external providers.
