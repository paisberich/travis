const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const decisionPath = path.join(__dirname, '..', 'docs', 'phase7-hosting-decision.md');
const deploymentPath = path.join(__dirname, '..', 'docs', 'deployment.md');
const readmePath = path.join(__dirname, '..', 'README.md');
const securityPath = path.join(__dirname, '..', 'docs', 'security.md');
const operationsPath = path.join(__dirname, '..', 'docs', 'operations.md');
const readinessPath = path.join(__dirname, '..', 'docs', 'live-readiness.md');

test('hosting checklist makes no provider selection and distinguishes static mock from operational TRYN', () => {
  const decision = fs.readFileSync(decisionPath, 'utf8');
  assert.match(decision, /no compliant operational host was verified/i);
  assert.match(decision, /not proof of €0 ongoing cost/i);
  assert.match(decision, /public mock-data demo, not TRYN:/i);
  assert.match(decision, /No account, resource, bot, or deployment was created/i);
  assert.match(decision, /Railway is the nearest candidate to re-evaluate/i);
});

test('hosting requirements preserve durable SQLite, single-worker, opt-in and secret boundaries', () => {
  const decision = fs.readFileSync(decisionPath, 'utf8');
  assert.match(decision, /one process\/replica only/i);
  assert.match(decision, /absolute path on that mount/i);
  assert.match(decision, /TRYN_AUTONOMY_ENABLED=false/i);
  assert.match(decision, /TRYN_TELEGRAM_DRIVER=off/i);
  assert.match(decision, /LIVE/);
  assert.match(decision, /secret manager/i);
  assert.match(decision, /SIGTERM with enough time for the tested Telegram\/HTTP\/scheduler drain/i);
});

test('existing Oracle deployment plan remains explicitly proposal-only and no live deployment is asserted', () => {
  const deployment = fs.readFileSync(deploymentPath, 'utf8');
  assert.match(deployment, /PROPOSAL ONLY/i);
  assert.match(deployment, /No Oracle Cloud account has been created/i);
  assert.match(deployment, /payment card/i);
  assert.match(deployment, /no deployment exist yet/i);
});

test('Phase 5 hardening documentation is linked and describes verified security and operations boundaries', () => {
  const readme = fs.readFileSync(readmePath, 'utf8');
  const security = fs.readFileSync(securityPath, 'utf8');
  const operations = fs.readFileSync(operationsPath, 'utf8');
  const readiness = fs.readFileSync(readinessPath, 'utf8');

  for (const path of ['docs/security.md', 'docs/operations.md', 'docs/live-readiness.md']) {
    assert.ok(readme.includes(path), `README links ${path}`);
  }
  assert.match(security, /single shared credential/i);
  assert.match(security, /per process/i);
  assert.match(security, /public read endpoints/i);
  assert.match(operations, /GET \/api\/ready/);
  assert.match(operations, /proposal-only/i);
  assert.match(operations, /process-local/i);
  assert.match(readiness, /not live-ready/i);
  assert.match(readiness, /LIVE is rejected/i);
  assert.match(readiness, /PAPER-trading-ready/i);
  assert.match(readiness, /no real capital/i);
});
