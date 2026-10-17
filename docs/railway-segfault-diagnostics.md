# Railway startup segmentation fault — Phase 7C diagnostics

## What is confirmed locally

The observed Railway log (`npm start`, then `node backend/index.js`, then `Segmentation fault`) identifies a native process crash, but by itself does **not** identify which module or startup stage caused it. The order matters: `backend/index.js` imports its modules at top level before `startServer()` runs. `backend/config` calls `dotenv.config()` while imported, explaining the env-injection notice before `startServer()`; then the entrypoint imports the app, DB module, and the remaining services. `backend/db/index.js` imports `better-sqlite3` at module load. SQLite itself is opened later in `startServer()` by `initializeDatabase()`, and migrations happen before `app.listen()`.

Repository evidence:

- `package.json` and the lockfile require Node `>=22`; the lock pins `better-sqlite3@13.0.3`, which independently declares `engines.node >=22`.
- The only native dependency in the application runtime is `better-sqlite3`; `node-addon-api` is its JavaScript/C++ addon interface dependency. Other direct packages (`dotenv`, `express`, `supertest`, `winston`) do not ship native addons.
- `better-sqlite3` selects a prebuilt binary by the actual OS, architecture, and Linux libc family; if no prebuild exists it tries `build/Debug` or `build/Release`. A runtime/build architecture or libc mismatch, unsupported Node ABI/N-API, or a damaged/incorrect native binary is therefore plausible, not yet proven.
- In this workspace the runtime is Node `v22.23.2`, Linux x64/glibc, ABI 127, N-API 10. The packaged `prebuilds/linux-x64.node` loads and executes a real in-memory SQLite query successfully.
- A safe local `npm start` reproduction with a temporary DB, PAPER mode, operational state OFF, Telegram off, and scheduler disabled completed migrations, logged that the service was running, and shut down cleanly on SIGTERM.

These local checks show the repository can start in this particular environment; they do not prove Railway used the same Node patch release, ABI, architecture, libc, build image, or native artifact. No Railway deployment logs/configuration/account were accessed for this investigation.

## Collect a discriminating result from Railway (after separate user approval)

Do not run these steps automatically here: Railway configuration/log access or deployment would be an external action and has not been authorized for this diagnostic task. Once explicitly approved, inspect the already-existing failed deployment's **Build Logs** and **Deploy Logs**, plus the service's effective builder, package install command, selected Node version, architecture/base image, and any `RAILPACK_NODE_VERSION`, `devEngines.runtime`, `.nvmrc`, `.node-version`, `mise.toml`, or `.tool-versions` override. Do not reveal or copy environment values; only report whether relevant keys exist and their non-secret version/architecture settings.

On the Railway service, use the Railway shell or an approved one-off diagnostic process to run:

```sh
node --version
node -p "JSON.stringify({platform:process.platform,arch:process.arch,abi:process.versions.modules,napi:process.versions.napi})"
node scripts/diagnose-railway-segfault.js
```

The script deliberately ignores `DATABASE_URL` and opens only `:memory:`. Its synchronous `TRYN_DIAG` markers record the last completed stage before any native segfault, without printing exceptions, env values, or credentials. If an early stage is not reached, failure is in import/native loading before that checkpoint. If all imports/config parse succeed but `sqlite-native-open-and-migrations` does not complete, the failure is narrowed to native SQLite initialization or the bundled SQLite/migration work. If every marker through `diagnostic-complete` appears, the issue is later in the real server startup or environment/service lifecycle; the actual startup logs then need further review.

If this environment reproduces a crash, preserve the exact Node version, `platform`, `arch`, ABI/N-API versions, package-lock revision, final stage marker, build logs indicating whether a prebuild was used or native compilation occurred, and the signal/exit status. Do not infer “SQLite caused it” merely from the dependency list or the message.

If the probe passes on Railway but `npm start` still crashes, compare the recorded runtime/build facts and then run the server with the same non-secret configuration, while keeping Telegram off, autonomy disabled, PAPER mode, and a disposable database. The currently observed service may hold a pre-existing operational state on its volume; never point a diagnostic at that volume or invoke state-changing routes.

## Safety and scope

The diagnostic does not contact external providers. Importing `backend/config` invokes dotenv loading, and `createConfig()` constructs a config object that can contain environment-provided secrets; the probe neither prints those values nor passes them to a provider. It checks configuration parsing without logging config objects. It uses only an in-memory database and confirms the new database's operational state remains OFF. It does not bind a port, start Telegram, start the scheduler, access Railway, modify a production database, enable LIVE trading, deploy, or change billing. Remain stopped before any Railway or public-network action until the user separately approves it.
