#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

function mark(stage, result) {
  // Synchronous output preserves the last completed stage if a native addon segfaults.
  fs.writeSync(1, `TRYN_DIAG stage=${stage} result=${result}\n`);
}

async function runStage(stage, action) {
  mark(stage, 'begin');
  try {
    await action();
    mark(stage, 'ok');
    return true;
  } catch {
    // Error messages and stacks can contain paths or environment-derived values.
    mark(stage, 'failed');
    process.exitCode = 1;
    return false;
  }
}

function loadModule(stage, modulePath) {
  return runStage(stage, () => require(path.join(__dirname, modulePath)));
}

function requestHealth(server) {
  const address = server.address();
  if (!address || typeof address === 'string') return Promise.reject(new Error('listener_address_unavailable'));

  return new Promise((resolve, reject) => {
    const request = http.get({
      host: '127.0.0.1',
      port: address.port,
      path: '/api/health',
      timeout: 3_000
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        try {
          const health = JSON.parse(body);
          if (response.statusCode !== 200 || health.status !== 'ok' || health.liveTradingEnabled !== false) {
            reject(new Error('health_check_unexpected_response'));
            return;
          }
          resolve();
        } catch {
          reject(new Error('health_check_invalid_response'));
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('health_check_timeout')));
    request.on('error', reject);
  });
}

async function closeServer(server) {
  if (!server || !server.listening) return;
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    // This listener only accepts local diagnostic traffic; do not leave it alive on close errors.
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
}

async function runDiagnostic() {
  const versions = process.versions;
  mark(
    `runtime node=${versions.node} platform=${process.platform} arch=${process.arch} abi=${versions.modules || 'none'} napi=${versions.napi || 'none'}`,
    'observed'
  );

  let configModule;
  let appModule;
  let Database;
  let databaseModule;
  const startupImports = [
    ['logger-import', '../backend/logging/logger'],
    ['market-import', '../backend/market'],
    ['intelligence-import', '../backend/intelligence'],
    ['operational-state-import', '../backend/system/operational-state'],
    ['sessions-import', '../backend/auth/sessions'],
    ['wallet-import', '../backend/wallet/view'],
    ['telegram-import', '../backend/telegram/gateway'],
    ['scheduler-import', '../backend/system/autonomy-scheduler']
  ];

  if (!await runStage('configuration-module-import', () => { configModule = require('../backend/config'); })) return;
  if (!await runStage('application-module-import', () => { appModule = require('../backend/app'); })) return;
  if (!await runStage('native-sqlite-module-load', () => { Database = require('better-sqlite3'); })) return;
  if (!await runStage('database-module-import', () => { databaseModule = require('../backend/db'); })) return;
  for (const [stage, modulePath] of startupImports) {
    if (!await loadModule(stage, modulePath)) return;
  }
  if (!await loadModule('entrypoint-import', '../backend/index')) return;

  let rawDb;
  if (!await runStage('sqlite-memory-open', () => { rawDb = new Database(':memory:'); })) return;
  const queryOk = await runStage('sqlite-memory-query', () => {
    const row = rawDb.prepare('SELECT 1 AS value').get();
    if (row?.value !== 1) throw new Error('sqlite_query_unexpected_result');
  });
  const rawCloseOk = await runStage('sqlite-memory-close', () => rawDb.close());
  if (!queryOk || !rawCloseOk) return;

  let config;
  const configOk = await runStage('configuration-parse', () => {
    // Override the configured database and disable all autonomous/Telegram behavior. The config
    // object may contain secrets, so it is kept in memory and is never serialized or logged.
    config = configModule.createConfig({
      DATABASE_URL: ':memory:',
      TRYN_SYSTEM_MODE: 'PAPER',
      TRYN_TELEGRAM_DRIVER: 'off',
      TRYN_AUTONOMY_ENABLED: 'false'
    });
    if (config.databaseUrl !== ':memory:' || config.systemMode === 'LIVE') {
      throw new Error('diagnostic_config_not_isolated');
    }
  });
  if (!configOk) return;

  let migrationDb;
  if (!await runStage('isolated-migrations-open', () => {
    // Never pass config.databaseUrl here: migrations are restricted to a fresh in-memory DB.
    migrationDb = new Database(':memory:');
    migrationDb.pragma('journal_mode = WAL');
    migrationDb.pragma('foreign_keys = ON');
  })) return;

  const migrationsOk = await runStage('isolated-migrations-apply', () => {
    databaseModule.runMigrations(migrationDb);
    const state = migrationDb.prepare(
      "SELECT value FROM system_metadata WHERE key = 'operational_state'"
    ).get();
    if (state?.value !== 'OFF') throw new Error('isolated_database_state_unexpected');
  });
  const migrationCloseOk = await runStage('isolated-migrations-close', () => migrationDb.close());
  if (!migrationsOk || !migrationCloseOk) return;

  let app;
  if (!await runStage('application-construction', () => { app = appModule.createApp(config); })) return;

  if (!process.argv.includes('--loopback')) {
    mark('loopback-health', 'skipped');
    mark('diagnostic-complete', 'ok');
    return;
  }

  const operationalStateModule = require('../backend/system/operational-state');
  let readinessDb;
  if (!await runStage('readiness-database-open', () => {
    readinessDb = new Database(':memory:');
    readinessDb.pragma('foreign_keys = ON');
    databaseModule.runMigrations(readinessDb);
  })) return;
  const readinessState = operationalStateModule.createOperationalStateStore({ db: readinessDb });
  app = appModule.createApp({ ...config, db: readinessDb, operationalState: readinessState });

  let server;
  if (!await runStage('loopback-listener-start', async () => {
    server = await new Promise((resolve, reject) => {
      const candidate = app.listen(0, '127.0.0.1', () => resolve(candidate));
      candidate.once('error', reject);
    });
  })) return;

  const healthOk = await runStage('loopback-health-request', () => requestHealth(server));
  const closeOk = await runStage('loopback-listener-close', () => closeServer(server));
  const databaseCloseOk = await runStage('readiness-database-close', () => readinessDb.close());
  if (healthOk && closeOk && databaseCloseOk) mark('diagnostic-complete', 'ok');
}

runDiagnostic().catch(() => {
  // Keep unexpected errors secret-safe; the last checkpoint identifies the failed stage.
  mark('diagnostic-unexpected-failure', 'failed');
  process.exitCode = 1;
});
