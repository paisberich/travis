const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const decisionPath = path.join(__dirname, '..', 'docs', 'phase7-hosting-decision.md');
const deploymentPath = path.join(__dirname, '..', 'docs', 'deployment.md');

test('Phase 7 hosting decision rejects unverified hosting and distinguishes mock static from operational backend', () => {
  const decision = fs.readFileSync(decisionPath, 'utf8');
  assert.match(decision, /no compliant operational host was verified/i);
  assert.match(decision, /not verified/i);
  assert.match(decision, /static.*mock-data demo/i);
  assert.match(decision, /not TRYN/i);
  assert.match(decision, /No account, resource, bot, or deployment was created/i);
});

test('Phase 7 deployment checklist preserves persistent SQLite, single-worker, opt-in and secret boundaries', () => {
  const decision = fs.readFileSync(decisionPath, 'utf8');
  assert.match(decision, /one process\/replica only/i);
  assert.match(decision, /absolute path on that mount/i);
  assert.match(decision, /TRYN_AUTONOMY_ENABLED=false/i);
  assert.match(decision, /TRYN_TELEGRAM_DRIVER=off/i);
  assert.match(decision, /LIVE.*rejected/i);
  assert.match(decision, /secret manager/i);
  assert.match(decision, /SIGTERM/i);
});

test('existing Oracle deployment plan remains explicitly proposal-only and no live deployment is asserted', () => {
  const deployment = fs.readFileSync(deploymentPath, 'utf8');
  assert.match(deployment, /PROPOSAL ONLY/i);
  assert.match(deployment, /No Oracle Cloud account has been created/i);
  assert.match(deployment, /payment card/i);
  assert.match(deployment, /no deployment exist yet/i);
});
