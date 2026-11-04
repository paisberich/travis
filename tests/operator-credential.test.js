const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

const {
  FILE_ENV,
  TOKEN_MIN_LENGTH,
  defaultCredentialPath,
  loadOperatorCredential,
  writeOperatorCredential
} = require('../backend/auth/operator-credential');
const { createConfig } = require('../backend/config');
const { initializeDatabase } = require('../backend/db');
const { createSessionManager, constantTimeEquals, SESSION_COOKIE, CSRF_HEADER } = require('../backend/auth/sessions');
const { createApp } = require('../backend/app');
const { createOperationalStateStore } = require('../backend/system/operational-state');
const { FRONTEND_ASSETS } = require('../backend/frontend/assets');

const TOKEN_A = 'a'.repeat(TOKEN_MIN_LENGTH);
const TOKEN_B = 'b'.repeat(TOKEN_MIN_LENGTH);
const REPO_ROOT = path.resolve(__dirname, '..');

function withTempDirectory(run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tryn-operator-credential-'));
  const cleanup = () => fs.rmSync(directory, { recursive: true, force: true });
  try {
    const result = run(directory);
    if (result && typeof result.then === 'function') return result.finally(cleanup);
    cleanup();
    return result;
  } catch (error) {
    cleanup();
    throw error;
  }
}

test('environment credential takes precedence; empty environment falls back to a private file', () => {
  withTempDirectory((directory) => {
    const filePath = path.join(directory, 'operator-token');
    fs.writeFileSync(filePath, `${TOKEN_A}\n`, { mode: 0o600 });
    fs.chmodSync(filePath, 0o600);

    assert.equal(loadOperatorCredential({ env: { TRYN_CONTROL_TOKEN: TOKEN_B, [FILE_ENV]: filePath }, repoRoot: REPO_ROOT }).token, TOKEN_B);
    const loaded = loadOperatorCredential({ env: { TRYN_CONTROL_TOKEN: '', [FILE_ENV]: filePath }, repoRoot: REPO_ROOT });
    assert.deepEqual({ token: loaded.token, source: loaded.source, error: loaded.error }, { token: TOKEN_A, source: 'file', error: null });
  });
});

test('missing credential file stays disabled and reports only a stable error code', () => {
  withTempDirectory((directory) => {
    const privateDirectory = path.join(directory, 'private');
    fs.mkdirSync(privateDirectory, { mode: 0o700 });
    fs.chmodSync(privateDirectory, 0o700);
    const filePath = path.join(privateDirectory, 'missing-token');
    const loaded = loadOperatorCredential({ env: { [FILE_ENV]: filePath }, repoRoot: REPO_ROOT });
    assert.deepEqual({ token: loaded.token, source: loaded.source, error: loaded.error }, { token: '', source: 'file', error: 'missing_file' });
    const config = createConfig({ TRYN_CONTROL_TOKEN: '', [FILE_ENV]: filePath });
    assert.equal(config.control.enabled, false);
    assert.equal(config.control.token, '');
    assert.equal(config.control.configurationError, 'missing_file');
    assert.ok(!JSON.stringify(config).includes(filePath));
  });
});

test('credential loading rejects malformed data, symlinks, loose file/directory modes, and repository paths', () => {
  withTempDirectory((directory) => {
    const secureDir = path.join(directory, 'secure');
    fs.mkdirSync(secureDir, { mode: 0o700 });
    fs.chmodSync(secureDir, 0o700);
    const filePath = path.join(secureDir, 'operator-token');

    fs.writeFileSync(filePath, 'short\n', { mode: 0o600 });
    fs.chmodSync(filePath, 0o600);
    assert.equal(loadOperatorCredential({ env: { [FILE_ENV]: filePath }, repoRoot: REPO_ROOT }).error, 'invalid_token_format');

    fs.writeFileSync(filePath, `${TOKEN_A}\n`, { mode: 0o644 });
    fs.chmodSync(filePath, 0o644);
    assert.equal(loadOperatorCredential({ env: { [FILE_ENV]: filePath }, repoRoot: REPO_ROOT }).error, 'unsafe_permissions');

    fs.chmodSync(filePath, 0o600);
    fs.chmodSync(secureDir, 0o755);
    assert.equal(loadOperatorCredential({ env: { [FILE_ENV]: filePath }, repoRoot: REPO_ROOT }).error, 'unsafe_directory_permissions');
    fs.chmodSync(secureDir, 0o700);

    const linkPath = path.join(secureDir, 'token-link');
    fs.symlinkSync(filePath, linkPath);
    assert.equal(loadOperatorCredential({ env: { [FILE_ENV]: linkPath }, repoRoot: REPO_ROOT }).error, 'symlink_path');
    assert.equal(loadOperatorCredential({ env: { [FILE_ENV]: path.join(REPO_ROOT, '.hidden-token') }, repoRoot: REPO_ROOT }).error, 'path_inside_repository');
    assert.equal(loadOperatorCredential({ env: { [FILE_ENV]: 'relative-token' }, repoRoot: REPO_ROOT }).error, 'path_must_be_absolute');
  });
});

test('bootstrap creates a high-entropy credential file with private permissions; rotation replaces it atomically', () => {
  withTempDirectory((directory) => {
    const privateDirectory = path.join(directory, 'private');
    fs.mkdirSync(privateDirectory, { mode: 0o700 });
    fs.chmodSync(privateDirectory, 0o700);
    const filePath = path.join(privateDirectory, 'operator-token');

    assert.equal(writeOperatorCredential({ filePath, token: TOKEN_A, repoRoot: REPO_ROOT }), filePath);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    assert.equal(loadOperatorCredential({ env: { [FILE_ENV]: filePath }, repoRoot: REPO_ROOT }).token, TOKEN_A);
    assert.throws(() => writeOperatorCredential({ filePath, token: TOKEN_B, repoRoot: REPO_ROOT }), /already exists/);

    writeOperatorCredential({ filePath, token: TOKEN_B, rotate: true, repoRoot: REPO_ROOT });
    assert.equal(loadOperatorCredential({ env: { [FILE_ENV]: filePath }, repoRoot: REPO_ROOT }).token, TOKEN_B);
    assert.throws(() => writeOperatorCredential({ filePath: path.join(REPO_ROOT, 'data', 'credential'), token: TOKEN_A, repoRoot: REPO_ROOT }), /outside the repository/);
    assert.throws(() => writeOperatorCredential({ filePath, token: 'bad', rotate: true, repoRoot: REPO_ROOT }), /32-512/);
  });
});

test('credential comparison accepts equal secrets and rejects wrong or length-mismatched values', () => {
  assert.equal(constantTimeEquals(TOKEN_A, TOKEN_A), true);
  assert.equal(constantTimeEquals(TOKEN_A, TOKEN_B), false);
  assert.equal(constantTimeEquals(TOKEN_A, 'short'), false);
  assert.equal(constantTimeEquals('', TOKEN_A), false);
});

test('file-loaded credential authenticates the existing browser session and CSRF flow', async () => {
  await withTempDirectory(async (directory) => {
    const privateDirectory = path.join(directory, 'private');
    fs.mkdirSync(privateDirectory, { mode: 0o700 });
    fs.chmodSync(privateDirectory, 0o700);
    const filePath = path.join(privateDirectory, 'operator-token');
    writeOperatorCredential({ filePath, token: TOKEN_A, repoRoot: REPO_ROOT });
    const config = createConfig({ TRYN_CONTROL_TOKEN: '', [FILE_ENV]: filePath, TRYN_SYSTEM_MODE: 'PAPER', TRYN_LOG_LEVEL: 'error' });
    const db = await initializeDatabase(':memory:');
    try {
      const operationalState = createOperationalStateStore({ db });
      const sessionManager = createSessionManager({ db, operatorToken: config.control.token });
      const app = createApp({ ...config, db, operationalState, sessionManager });
      const login = await request(app).post('/api/auth/session').send({ token: TOKEN_A });
      assert.equal(login.status, 200);
      assert.equal(login.body.authenticated, true);
      assert.ok(!JSON.stringify(login.body).includes(TOKEN_A));
      const cookie = login.headers['set-cookie'][0].split(';')[0];
      const change = await request(app)
        .post('/api/system/mode')
        .set('Cookie', cookie)
        .set(CSRF_HEADER, login.body.csrfToken)
        .send({ mode: 'ON' });
      assert.equal(change.status, 200);
      assert.equal(change.body.mode, 'ON');
      assert.equal(change.body.liveTradingEnabled, false);
      assert.ok(!cookie.includes(TOKEN_A));
      assert.ok(!login.headers['set-cookie'][0].includes(TOKEN_A));
      assert.equal(SESSION_COOKIE, 'tryn_session');
    } finally {
      db.close();
    }
  });
});

test('credential rotation revokes existing browser sessions without storing the credential', async () => {
  const db = await initializeDatabase(':memory:');
  try {
    const original = createSessionManager({ db, operatorToken: TOKEN_A });
    const issued = original.login({ token: TOKEN_A });
    assert.equal(issued.ok, true);
    assert.equal(original.verify(issued.cookieValue).ok, true);

    const rotated = createSessionManager({ db, operatorToken: TOKEN_B });
    assert.equal(rotated.verify(issued.cookieValue).ok, false);
    assert.equal(db.prepare("SELECT value FROM system_metadata WHERE key = 'operator_credential_fingerprint'").get().value,
      require('node:crypto').createHash('sha256').update(TOKEN_B).digest('hex'));
    const persisted = JSON.stringify(db.prepare('SELECT * FROM system_metadata').all());
    assert.ok(!persisted.includes(TOKEN_A));
    assert.ok(!persisted.includes(TOKEN_B));
  } finally {
    db.close();
  }
});

test('protected routes stay fail-closed without credentials and the credential path is never served', async () => {
  await withTempDirectory(async (directory) => {
    const privateDirectory = path.join(directory, 'private');
    fs.mkdirSync(privateDirectory, { mode: 0o700 });
    fs.chmodSync(privateDirectory, 0o700);
    const db = await initializeDatabase(':memory:');
    try {
      const config = createConfig({ TRYN_CONTROL_TOKEN: '', [FILE_ENV]: path.join(privateDirectory, 'no-credential-file') });
      const operationalState = createOperationalStateStore({ db });
      const app = createApp({ ...config, db, operationalState });
      const scan = await request(app).post('/api/scan').send({});
      assert.equal(scan.status, 503);
      assert.equal(scan.body.error, 'control_disabled');
      assert.ok(!FRONTEND_ASSETS.some((asset) => asset.includes('operator-token')));
      const protectedFile = await request(app).get('/.config/tryn/operator-token');
      assert.equal(protectedFile.status, 404);
      const dotEnv = await request(app).get('/.env');
      assert.equal(dotEnv.status, 404);
    } finally {
      db.close();
    }
  });
});
