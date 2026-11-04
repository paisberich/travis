const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const TOKEN_MIN_LENGTH = 32;
const TOKEN_MAX_LENGTH = 512;
const TOKEN_PATTERN = /^[A-Za-z0-9._~-]+$/;
const FILE_ENV = 'TRYN_CONTROL_TOKEN_FILE';

function defaultCredentialPath(home = os.homedir()) {
  return path.join(home, '.config', 'tryn', 'operator-token');
}

function isWithinDirectory(candidate, directory) {
  const relative = path.relative(path.resolve(directory), path.resolve(candidate));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function validToken(token) {
  return typeof token === 'string'
    && token.length >= TOKEN_MIN_LENGTH
    && token.length <= TOKEN_MAX_LENGTH
    && TOKEN_PATTERN.test(token);
}

function hasSymlinkComponent(filePath) {
  const absolutePath = path.resolve(filePath);
  const parsed = path.parse(absolutePath);
  let current = parsed.root;
  for (const component of absolutePath.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      if (error && error.code === 'ENOENT') return false;
      throw error;
    }
  }
  return false;
}

function privateFileProblem(stats, uid) {
  if (!stats.isFile()) return 'not_regular_file';
  if (typeof uid === 'number' && stats.uid !== uid) return 'wrong_owner';
  if ((stats.mode & 0o077) !== 0 || (stats.mode & 0o400) === 0) return 'unsafe_permissions';
  return null;
}

function privateDirectoryProblem(stats, uid) {
  if (!stats.isDirectory()) return 'not_directory';
  if (typeof uid === 'number' && stats.uid !== uid) return 'wrong_owner';
  if ((stats.mode & 0o077) !== 0 || (stats.mode & 0o700) !== 0o700) return 'unsafe_directory_permissions';
  return null;
}

/**
 * Resolves the server-side operator key. A non-empty environment value has compatibility
 * precedence; otherwise the private file is read without following symlinks. Errors are reduced
 * to stable codes and never include the path or file contents.
 */
function loadOperatorCredential({ env = process.env, home = os.homedir(), repoRoot = path.resolve(__dirname, '..', '..') } = {}) {
  const envToken = env.TRYN_CONTROL_TOKEN;
  if (typeof envToken === 'string' && envToken.length > 0) {
    return { token: envToken, source: 'environment', error: null };
  }

  const configuredPath = env[FILE_ENV];
  const filePath = configuredPath === undefined || configuredPath === ''
    ? defaultCredentialPath(home)
    : configuredPath;
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    return { token: '', source: 'file', error: 'path_must_be_absolute' };
  }
  const resolvedPath = path.resolve(filePath);
  if (isWithinDirectory(resolvedPath, repoRoot)) {
    return { token: '', source: 'file', error: 'path_inside_repository' };
  }

  let descriptor;
  try {
    if (hasSymlinkComponent(resolvedPath)) return { token: '', source: 'file', error: 'symlink_path' };
    const noFollow = fs.constants.O_NOFOLLOW || 0;
    descriptor = fs.openSync(resolvedPath, fs.constants.O_RDONLY | noFollow);
    const fileStats = fs.fstatSync(descriptor);
    const fileProblem = privateFileProblem(fileStats, process.getuid?.());
    if (fileProblem) return { token: '', source: 'file', error: fileProblem };

    const directoryPath = path.dirname(resolvedPath);
    const directoryStats = fs.lstatSync(directoryPath);
    if (directoryStats.isSymbolicLink()) return { token: '', source: 'file', error: 'symlink_directory' };
    const directoryProblem = privateDirectoryProblem(directoryStats, process.getuid?.());
    if (directoryProblem) return { token: '', source: 'file', error: directoryProblem };

    if (fileStats.size < TOKEN_MIN_LENGTH || fileStats.size > TOKEN_MAX_LENGTH + 2) {
      return { token: '', source: 'file', error: 'invalid_token_format' };
    }
    const text = fs.readFileSync(descriptor, 'utf8');
    const token = text.endsWith('\r\n') ? text.slice(0, -2) : text.endsWith('\n') ? text.slice(0, -1) : text;
    if (!validToken(token)) return { token: '', source: 'file', error: 'invalid_token_format' };
    return { token, source: 'file', error: null };
  } catch (error) {
    return {
      token: '',
      source: 'file',
      error: error && error.code === 'ENOENT' ? 'missing_file' : 'unreadable_file'
    };
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* preserve the fail-closed result */ }
    }
  }
}

/** Creates or atomically rotates a private credential file without printing the token. */
function writeOperatorCredential({ filePath, token, repoRoot = path.resolve(__dirname, '..', '..'), rotate = false } = {}) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw new Error('Credential path must be absolute.');
  const resolvedPath = path.resolve(filePath);
  if (isWithinDirectory(resolvedPath, repoRoot)) throw new Error('Credential path must be outside the repository.');
  if (!validToken(token)) throw new Error('Credential must be 32-512 URL-safe characters.');

  const directoryPath = path.dirname(resolvedPath);
  fs.mkdirSync(directoryPath, { recursive: true, mode: 0o700 });
  if (hasSymlinkComponent(directoryPath)) throw new Error('Credential directory path contains a symbolic link.');
  const directoryStats = fs.lstatSync(directoryPath);
  if (directoryStats.isSymbolicLink() || privateDirectoryProblem(directoryStats, process.getuid?.())) {
    throw new Error('Credential directory is not private to the current account.');
  }

  if (rotate) {
    const current = loadOperatorCredential({ env: { [FILE_ENV]: resolvedPath }, repoRoot });
    if (!current.token) throw new Error(`Cannot rotate an invalid credential file (${current.error}).`);
  } else if (fs.existsSync(resolvedPath)) {
    throw new Error('Credential file already exists; use rotate mode to replace it.');
  }

  const temporaryPath = path.join(directoryPath, `.operator-token-${crypto.randomBytes(12).toString('hex')}.tmp`);
  let descriptor;
  try {
    descriptor = fs.openSync(temporaryPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeFileSync(descriptor, `${token}\n`, { encoding: 'utf8' });
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    if (rotate) {
      fs.renameSync(temporaryPath, resolvedPath);
    } else {
      // link() is an atomic no-clobber creation; a concurrent bootstrap cannot replace a file.
      fs.linkSync(temporaryPath, resolvedPath);
      fs.unlinkSync(temporaryPath);
    }
    fs.chmodSync(resolvedPath, 0o600);
    const directoryDescriptor = fs.openSync(directoryPath, fs.constants.O_RDONLY);
    try { fs.fsyncSync(directoryDescriptor); } finally { fs.closeSync(directoryDescriptor); }
  } catch (error) {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* preserve original error */ }
    }
    try { fs.unlinkSync(temporaryPath); } catch { /* no sensitive content is reported */ }
    throw error;
  }
  return resolvedPath;
}

async function readHiddenToken(input = process.stdin, output = process.stdout) {
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    throw new Error('Credential provisioning requires an interactive terminal with hidden input.');
  }
  readline.emitKeypressEvents(input);
  input.setRawMode(true);
  input.resume();
  output.write('Enter new operator credential (input hidden): ');
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (error) => {
      input.setRawMode(false);
      input.pause();
      input.removeListener('keypress', onKeypress);
      output.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onKeypress = (character, key = {}) => {
      if (key.ctrl && key.name === 'c') return finish(new Error('Credential provisioning cancelled.'));
      if (key.name === 'return' || key.name === 'enter') return finish();
      if (key.name === 'backspace' || key.name === 'delete') {
        value = value.slice(0, -1);
        return;
      }
      if (character && !key.ctrl && !key.meta && character >= ' ' && character !== '\u007f') value += character;
    };
    input.on('keypress', onKeypress);
  });
}

async function runProvisioningCommand(args = process.argv.slice(2)) {
  const mode = args[0];
  if (mode !== 'bootstrap' && mode !== 'rotate') {
    throw new Error('Usage: node backend/auth/operator-credential.js <bootstrap|rotate>');
  }
  const filePath = process.env[FILE_ENV] || defaultCredentialPath();
  const token = await readHiddenToken();
  const savedPath = writeOperatorCredential({ filePath, token, rotate: mode === 'rotate' });
  process.stdout.write(`Operator credential ${mode === 'bootstrap' ? 'created' : 'rotated'} at the configured private path. Restart the backend to apply it.\n`);
  return savedPath;
}

if (require.main === module) {
  runProvisioningCommand().catch((error) => {
    process.stderr.write(`Operator credential provisioning failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  FILE_ENV,
  TOKEN_MIN_LENGTH,
  TOKEN_MAX_LENGTH,
  defaultCredentialPath,
  isWithinDirectory,
  hasSymlinkComponent,
  validToken,
  loadOperatorCredential,
  writeOperatorCredential,
  readHiddenToken,
  runProvisioningCommand
};
