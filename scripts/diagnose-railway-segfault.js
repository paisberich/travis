#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

function mark(stage, result) {
  // Write synchronously so the last completed stage remains visible if a native addon crashes.
  fs.writeSync(1, `TRYN_DIAG stage=${stage} result=${result}\n`);
}

function loadStage(stage, load) {
  mark(stage, 'begin');
  try {
    load();
    mark(stage, 'ok');
    return true;
  } catch {
    // Deliberately omit exception messages/stacks: configuration and native-loader errors may
    // include deployment paths or values. The stage marker is enough to narrow the failure.
    mark(stage, 'failed');
    return false;
  }
}

const runtime = process.versions;
mark(`runtime node=${runtime.node} platform=${process.platform} arch=${process.arch} abi=${runtime.modules || 'none'} napi=${runtime.napi || 'none'}`, 'observed');

const moduleStages = [
  ['config-import', '../backend/config'],
  ['app-import', '../backend/app'],
  ['database-module-import', '../backend/db'],
  ['logger-import', '../backend/logging/logger'],
  ['market-import', '../backend/market'],
  ['intelligence-import', '../backend/intelligence'],
  ['operational-state-import', '../backend/system/operational-state'],
  ['sessions-import', '../backend/auth/sessions'],
  ['wallet-import', '../backend/wallet/view'],
  ['telegram-import', '../backend/telegram/gateway'],
  ['scheduler-import', '../backend/system/autonomy-scheduler'],
  ['entrypoint-import', '../backend/index']
];

for (const [stage, modulePath] of moduleStages) {
  if (!loadStage(stage, () => require(path.join(__dirname, modulePath)))) {
    process.exitCode = 1;
    process.exit();
  }
}

let config;
if (!loadStage('configuration-parse', () => {
  config = require('../backend/config').createConfig();
})) {
  process.exitCode = 1;
  process.exit();
}

async function checkSqliteStartup() {
  mark('sqlite-native-open-and-migrations', 'begin');
  let db;
  try {
    // Exercise the actual native addon and migration runner without touching DATABASE_URL,
    // a mounted volume, or any existing/production database.
    db = await require('../backend/db').initializeDatabase(':memory:');
    const operationalState = db.prepare(
      "SELECT value FROM system_metadata WHERE key = 'operational_state'"
    ).get();
    if (operationalState?.value !== 'OFF') throw new Error('unexpected_initial_state');
  } catch {
    // Do not print the exception: native-loader and configuration messages can expose paths.
    mark('sqlite-native-open-and-migrations', 'failed');
    process.exitCode = 1;
    return;
  }

  db.close();
  mark('sqlite-native-open-and-migrations', 'ok');
  mark('sqlite-memory-close', 'ok');
  mark('diagnostic-complete', 'ok');
}

checkSqliteStartup().catch(() => {
  // The diagnostic's stage markers are the output; never echo unexpected errors.
  mark('diagnostic-unexpected-failure', 'failed');
  process.exitCode = 1;
});
