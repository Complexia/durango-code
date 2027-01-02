import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const MAX_JSON = 64 * 1024 * 1024;
// Bound decompression independently of the JSON transport limit.
const MAX_EXPANDED = 512 * 1024 * 1024;
const MARKER = 'fleet-workspace-v1';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const nulList = (items) => items.map((item) => item + '\0').join('');
const splitList = (output) => output ? output.slice(0, -1).split('\0') : [];

function gitEnv(env) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return { ...clean, GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', ...env };
}

function git(cwd, args, { env, input, allowMissing = false, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', [
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false',
      '-c', 'core.autocrlf=false', '-c', 'core.sparseCheckout=false', '-c', 'submodule.recurse=false',
      ...args,
    ], {
      cwd, windowsHide: true, encoding: 'buffer', maxBuffer: MAX_JSON, timeout: 120_000,
      env: gitEnv(env),
    }, (error, stdout) => {
      if (error && !(allowMissing && error.code === 1)) {
        // Fetch diagnostics can contain the remote URL and credentials.
        reject(new Error(raw && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          ? 'Fleet patch exceeds 64 MiB.' : `Fleet git ${args[0]} failed (${error.code})`));
        return;
      }
      try { resolve(raw ? stdout : decoder.decode(stdout)); } catch (err) { reject(err); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function repository(root) {
  const [top, common, dir] = (await git(root, [
    'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir',
  ])).trimEnd().split('\n');
  if (!dir || path.normalize(top) !== await fs.realpath(root)) throw new Error('Expected the Git worktree root');
  return { top: path.normalize(top), common: path.normalize(common), dir: path.normalize(dir) };
}

function checkOid(oid, length) {
  if (typeof oid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) || (length && oid.length !== length)) {
    throw new Error('Invalid Fleet object ID');
  }
}

async function checkBase(root, oid, fetch) {
  const read = () => git(root, ['rev-parse', '--verify', '--quiet', oid + '^{commit}'], { allowMissing: true });
  let commit = await read();
  if (!commit && fetch) {
    await git(root, ['fetch', '--no-write-fetch-head', '--no-tags', '--no-recurse-submodules', '--refmap=', 'origin', oid]);
    commit = await read();
  }
  if (commit.trim() !== oid) throw new Error('Fleet base commit unavailable');
}

function checkPath(file) {
  if (typeof file !== 'string' || !file.isWellFormed() || /[\\:\0-\x1f]/.test(file) ||
      file.split('/').some((part) => !part || /[. ]$/.test(part) ||
        /^(?:\.git|git~1|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?)$/i.test(part))) {
    throw new Error('Unsafe or unsupported Fleet path');
  }
}

export function sensitive(file) {
  const name = path.posix.basename(file);
  if (/^(?:\.?secrets?|\.?tokens?|\.?credentials?|service[-_]?account)(?:\.(?:json|toml|ya?ml|txt|ini|env))?$/i.test(name)) return true;
  return file.split('/').some((part) =>
    /^(?:\.durango|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.docker|\.kube|\.secrets|\.envrc)$/i.test(part) ||
    /^(?:id_(?:rsa|ed25519|ecdsa|dsa)|.*\.(?:pem|key|pfx|p12|jks|keystore|secret))$/i.test(part) ||
    (/^(?:\.env|\.dev\.vars)(?:\.|$)/i.test(part) && !/\.example$/i.test(part)));
}

function checkEntry(file, mode) {
  checkPath(file);
  if (sensitive(file) || !['100644', '100755'].includes(mode)) {
    throw new Error(`Sensitive or unsupported Fleet file: ${file}`);
  }
}

async function baseFiles(root, oid) {
  const files = new Map();
  for (const row of splitList(await git(root, ['ls-tree', '-r', '-z', oid]))) {
    const file = row.slice(row.indexOf('\t') + 1);
    const info = row.slice(0, row.indexOf('\t'));
    const [mode, , blob] = info.split(' ');
    checkEntry(file, mode);
    files.set(file, { mode, blob });
  }
  return files;
}

async function indexFiles(root) {
  const files = new Map();
  for (const row of splitList(await git(root, ['ls-files', '--stage', '-v', '-z']))) {
    const file = row.slice(row.indexOf('\t') + 1);
    const info = row.slice(0, row.indexOf('\t'));
    const [flag, mode, blob, stage] = info.split(' ');
    if (flag !== 'H' || stage !== '0') throw new Error('Cannot snapshot a sparse, assume-unchanged or unmerged index');
    checkEntry(file, mode);
    files.set(file, { mode, blob });
  }
  // Reuse staged blob IDs only where Git's stat cache agrees with disk.
  // This avoids hashing an entire checkout for every dispatch.
  const dirty = await git(root, ['diff-files', '--name-only', '--no-renames', '-z']);
  for (const file of splitList(dirty)) {
    if (files.has(file)) files.get(file).blob = undefined;
  }
  return files;
}

// Walk even untracked directories. Git's "ls-files --others" silently drops
// sockets and FIFOs. Ask Git about ignores in batches, keeping tracked files
// even if an ignore rule now matches them.
async function workingFiles(root, tracked) {
  const parents = new Set();
  for (const file of tracked.keys()) {
    for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1)) parents.add(file.slice(0, i));
  }
  const files = new Map();
  const dirs = [''];
  while (dirs.length) {
    const entries = [];
    const unknown = [];
    await Promise.all(dirs.splice(0, 32).map(async (dir) => {
      for (const raw of await fs.readdir(path.join(root, dir), { encoding: 'buffer' })) {
        const name = decoder.decode(raw);
        if (!dir && name === '.git') continue;
        const file = dir ? dir + '/' + name : name;
        if (!tracked.has(file) && !parents.has(file)) {
          // Exclude local configuration even in repos without ignore rules.
          if (sensitive(file) || /^(?:\.env|\.dev\.vars)(?:\.|$)/i.test(name)) continue;
          unknown.push(file);
        }
        entries.push(file);
      }
    }));
    const ignored = new Set(unknown.length ? splitList(await git(root, ['check-ignore', '--no-index', '-z', '--stdin'], {
      input: nulList(unknown), allowMissing: true,
    })) : []);
    for (let i = 0; i < entries.length; i += 64) {
      await Promise.all(entries.slice(i, i + 64).map(async (file) => {
        if (ignored.has(file)) return;
        checkPath(file);
        const stat = await fs.lstat(path.join(root, file));
        if (stat.isDirectory()) {
          dirs.push(file);
        } else if (stat.isFile()) {
          const entry = tracked.get(file);
          files.set(file, { mode: fileMode(stat, entry?.mode), blob: entry?.blob });
        } else {
          throw new Error(`Unsupported Fleet file: ${file}`);
        }
      }));
    }
  }
  return files;
}

function fileMode(stat, tracked) {
  if (process.platform === 'win32') return tracked ?? '100644';
  return stat.mode & 0o100 ? '100755' : '100644';
}

// Hash raw bytes for dirty/untracked files, or verify every restored file.
// Quoted stdin paths keep spaces and leading quotes unambiguous.
async function hashFiles(root, files, restoring = false, env) {
  const names = [...files.keys()].filter((file) => restoring || !files.get(file).blob);
  if (!names.length) return;
  for (let i = 0; restoring && i < names.length; i += 64) {
    await Promise.all(names.slice(i, i + 64).map(async (file) => {
      const stat = await fs.lstat(path.join(root, file));
      const { mode } = files.get(file);
      if (!stat.isFile() || fileMode(stat, mode) !== mode) throw new Error(`Fleet mode mismatch: ${file}`);
    }));
  }
  const output = await git(root, ['hash-object', '--no-filters', '--stdin-paths', ...(restoring || env ? ['-w'] : [])], {
    env,
    input: names.map((name) => JSON.stringify(name) + '\n').join(''),
  });
  const blobs = output.trim().split('\n');
  if (blobs.length !== names.length) throw new Error('Incomplete Fleet file list');
  names.forEach((file, i) => files.set(file, { mode: files.get(file).mode, blob: blobs[i] }));
}

async function writeTree(root, files, env) {
  const rows = Array.from(files, ([file, { mode, blob }]) => `${mode} ${blob}\t${file}`);
  await git(root, ['update-index', '-z', '--index-info'], { input: nulList(rows), env });
  return (await git(root, ['write-tree', ...(env ? ['--missing-ok'] : [])], { env })).trim();
}

function changes(base, files) {
  return [...new Set([...base.keys(), ...files.keys()])].filter((file) =>
    files.get(file)?.blob !== base.get(file)?.blob || files.get(file)?.mode !== base.get(file)?.mode
  ).sort();
}

function checkedJson(snapshot) {
  const json = JSON.stringify(snapshot);
  if (Buffer.byteLength(json) > MAX_JSON) throw new Error('Fleet snapshot exceeds 64 MiB');
  return json;
}

export function checkContent(bytes) {
  const text = bytes.toString('latin1');
  if (/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36,}|sk-[A-Za-z0-9_-]{32,})\b/.test(text) ||
      /^[ \t]*(?:export[ \t]+)?[\w-]*(?:API_KEY|ACCESS_TOKEN|SECRET_KEY|PASSWORD)\s*=\s*["']?[A-Za-z0-9+/_=-]{12,}/im.test(text)) {
    throw new Error('Possible secret in Fleet snapshot');
  }
}

// Deltas correspond to sorted changedPaths. A null removes the base file,
// otherwise the entry holds its final Git mode and gzip-compressed bytes.
export async function captureFleetSnapshot(root, { baseOid } = {}) {
  const { common } = await repository(root);
  const headOid = (await git(root, ['rev-parse', '--verify', 'HEAD'])).trim();
  if (baseOid === undefined) {
    const origin = await git(root, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'], { allowMissing: true });
    const mergeBase = origin && await git(root, ['merge-base', headOid, origin.trim()], { allowMissing: true });
    baseOid = mergeBase.trim() || headOid;
  }
  checkOid(baseOid, headOid.length);
  await checkBase(root, baseOid, false);
  const base = await baseFiles(root, baseOid);
  const files = await workingFiles(root, await indexFiles(root));
  await hashFiles(root, files);

  // Only tree objects are written at capture, all in disposable storage.
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-index-'));
  let treeOid;
  try {
    treeOid = await writeTree(root, files, {
      GIT_INDEX_FILE: path.join(temp, 'index'),
      GIT_OBJECT_DIRECTORY: temp,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(common, 'objects'),
    });
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
  const changedPaths = changes(base, files);
  const snapshot = { version: 1, baseOid, headOid, treeOid, changedPaths, deltas: [] };
  let remaining = MAX_EXPANDED;
  let encoded = 0;
  for (const file of changedPaths) {
    const entry = files.get(file);
    if (!entry) {
      snapshot.deltas.push(null);
      continue;
    }
    checkEntry(file, entry.mode);
    const source = path.join(root, file);
    const stat = await fs.lstat(source);
    if (!stat.isFile() || stat.size > remaining) throw new Error('Invalid or oversized Fleet delta');
    const bytes = await fs.readFile(source);
    remaining -= bytes.length;
    const blob = createHash(headOid.length === 40 ? 'sha1' : 'sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (blob !== entry.blob || remaining < 0) throw new Error('Fleet input changed during capture');
    checkContent(bytes);
    const data = (await compress(bytes)).toString('base64');
    encoded += data.length;
    if (encoded > MAX_JSON) throw new Error('Fleet snapshot exceeds 64 MiB');
    snapshot.deltas.push({ mode: entry.mode, data });
  }
  checkedJson(snapshot);
  return snapshot;
}

function validate(snapshot) {
  const { version, baseOid, headOid, treeOid, changedPaths, deltas } = snapshot;
  if (version !== 1 || !Array.isArray(changedPaths) || !Array.isArray(deltas) || changedPaths.length !== deltas.length) {
    throw new Error('Invalid Fleet snapshot');
  }
  checkOid(baseOid);
  checkOid(headOid, baseOid.length);
  checkOid(treeOid, baseOid.length);
  changedPaths.forEach((file, i) => {
    const delta = deltas[i];
    checkEntry(file, delta === null ? '100644' : delta.mode);
    if ((i && changedPaths[i - 1] >= file) ||
        (delta !== null && (typeof delta.data !== 'string' || !delta.data))) {
      throw new Error('Invalid Fleet delta');
    }
  });
}

async function materialize(root, snapshot, base) {
  const { baseOid, treeOid, changedPaths, deltas } = snapshot;
  const files = new Map(base);
  // Remove replaced entries before checkout, including file/directory flips.
  await git(root, ['read-tree', baseOid]);
  if (changedPaths.length) {
    await git(root, ['update-index', '--force-remove', '-z', '--stdin'], { input: nulList(changedPaths) });
  }
  await git(root, ['checkout-index', '--all']);
  let remaining = MAX_EXPANDED;
  for (const [i, file] of changedPaths.entries()) {
    const delta = deltas[i];
    if (delta === null) {
      files.delete(file);
      continue;
    }
    const compressed = Buffer.from(delta.data, 'base64');
    if (compressed.toString('base64') !== delta.data) throw new Error('Invalid Fleet encoding');
    const bytes = await decompress(compressed, { maxOutputLength: Math.max(1, remaining) });
    remaining -= bytes.length;
    if (remaining < 0) throw new Error('Oversized Fleet delta');
    checkContent(bytes);
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, bytes, { flag: 'wx', mode: delta.mode === '100755' ? 0o755 : 0o644 });
    files.set(file, { mode: delta.mode });
  }

  // Rehash the actual checkout, including unchanged files. HEAD stays at the
  // base so "git diff HEAD" discovers additions as well as edits and deletes.
  await hashFiles(root, files, true);
  const actual = await writeTree(root, files);
  if (actual !== treeOid || JSON.stringify(changes(base, files)) !== JSON.stringify(changedPaths)) {
    throw new Error('Fleet snapshot tree or changed paths mismatch');
  }
}

function checkDestination(destination) {
  if (!path.isAbsolute(destination) || path.resolve(destination) !== destination) {
    throw new Error('Expected a new absolute Fleet destination');
  }
}

export async function restoreFleetSnapshot(repoRoot, destination, snapshot) {
  checkDestination(destination);
  // Pin the validated wire values across asynchronous checkout and writes.
  snapshot = JSON.parse(checkedJson(snapshot));
  validate(snapshot);
  const repo = await repository(repoRoot);
  if (destination.split(path.sep).some((part) => part.toLowerCase() === '.git')) {
    throw new Error('Fleet destination cannot be inside Git metadata');
  }
  await checkBase(repoRoot, snapshot.baseOid, true);
  const base = await baseFiles(repoRoot, snapshot.baseOid);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.mkdir(destination);
  let added = false;
  try {
    await git(repoRoot, ['worktree', 'add', '--no-checkout', '--detach', destination, snapshot.baseOid]);
    added = true;
    const { top, common, dir } = await repository(destination);
    if (common !== repo.common || dir === repo.dir || dir === common ||
        (await git(destination, ['rev-parse', 'HEAD'])).trim() !== snapshot.baseOid) {
      throw new Error('Unexpected Fleet worktree');
    }
    await materialize(destination, snapshot, base);
    await fs.writeFile(path.join(dir, MARKER), top, { flag: 'wx' });
    return { root: destination, treeOid: snapshot.treeOid };
  } catch (error) {
    if (added) await git(repoRoot, ['worktree', 'remove', '--force', destination]);
    else await fs.rmdir(destination).catch(() => {});
    throw error;
  }
}

export async function removeFleetWorkspace(repoRoot, destination) {
  checkDestination(destination);
  const repo = await repository(repoRoot);
  if ((await fs.lstat(destination)).isSymbolicLink()) throw new Error('Refusing to remove a symlink');
  const { top, common, dir } = await repository(destination);
  if (common !== repo.common || dir === repo.dir || dir === common || path.dirname(dir) !== path.join(common, 'worktrees') ||
      (await fs.readFile(path.join(dir, MARKER), 'utf8').catch(() => null)) !== top) {
    throw new Error('Refusing to remove a non-Fleet worktree');
  }
  await git(repoRoot, ['worktree', 'remove', '--force', top]);
}

// Scan both sides, including content that Git will subsequently encode as
// binary patches. Use a stream so a small edit to a large file stays bounded.
async function scanAgentBlobs(root, env, blobs) {
  const child = spawn('git', ['cat-file', '--batch'], {
    cwd: root, env: gitEnv(env), timeout: 120_000, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const done = new Promise(resolve => {
    child.once('error', () => resolve(1));
    child.once('close', resolve);
  });
  child.stdin.on('error', () => {});
  child.stdin.end([...blobs].join('\n') + '\n');
  let remaining = MAX_EXPANDED * 2;
  let tail = Buffer.alloc(0);
  try {
    for await (const chunk of child.stdout) {
      remaining -= chunk.length;
      if (remaining < 0) throw new Error('Fleet agent edits are too large to verify.');
      const bytes = Buffer.concat([tail, chunk]);
      checkContent(bytes);
      tail = bytes.subarray(Math.max(0, bytes.length - 4096));
    }
    if (await done !== 0) throw new Error('Could not check the agent changes.');
  } finally {
    if (child.exitCode === null) child.kill();
    await done;
  }
}

// The caller's snapshot may already contain commits and local edits. Diff
// against its exact tree, never HEAD or the agent's current index. Write all
// new Git objects, indexes and attributes in a disposable repository.
export async function captureFleetAgentPatch(root, originalTreeOid) {
  checkOid(originalTreeOid);
  const { common } = await repository(root);
  if ((await git(root, ['cat-file', '-t', originalTreeOid])).trim() !== 'tree') {
    throw new Error('Expected the original Fleet snapshot tree.');
  }
  const base = await baseFiles(root, originalTreeOid);
  const files = await workingFiles(root, await indexFiles(root));
  // The agent may have force-added a generated or ignored local file.
  // Keep existing input files even if the agent changes their ignore rules.
  const extras = [...files.keys()].filter(file => !base.has(file));
  if (extras.length) {
    const ignored = await git(root, ['check-ignore', '--no-index', '-z', '--stdin'], {
      input: nulList(extras), allowMissing: true,
    });
    for (const name of splitList(ignored)) files.delete(name);
  }
  let remaining = MAX_EXPANDED;
  for (const [file, entry] of files) {
    if (entry.blob) continue;
    const stat = await fs.lstat(path.join(root, file));
    if (!stat.isFile() || stat.nlink !== 1 || (remaining -= stat.size) < 0) throw new Error('Invalid or oversized agent input.');
  }

  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-patch-'));
  try {
    const format = originalTreeOid.length === 64 ? 'sha256' : 'sha1';
    await git(temp, ['init', '--quiet', '--template=', '--object-format=' + format]);
    const env = {
      GIT_DIR: path.join(temp, '.git'), GIT_INDEX_FILE: path.join(temp, '.git', 'index'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(common, 'objects'), GIT_ATTR_NOSYSTEM: '1',
    };
    await hashFiles(root, files, false, { ...env, GIT_WORK_TREE: root });
    const tree = await writeTree(temp, files, env);
    if (tree === originalTreeOid) return Buffer.alloc(0);
    const blobs = new Set();
    for (const file of changes(base, files)) {
      if (base.has(file)) blobs.add(base.get(file).blob);
      if (files.has(file)) blobs.add(files.get(file).blob);
    }
    await scanAgentBlobs(temp, env, blobs);
    const diff = () => git(temp, [
      'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color',
      '--src-prefix=a/', '--dst-prefix=b/', '--find-renames=100%', originalTreeOid, tree, '--',
    ], { env, raw: true });
    let patch = await diff();
    // Git normally identifies binary data by NULs. A non-UTF8 text file
    // without a NUL still needs a binary patch to survive text transports.
    if (!validPatchText(patch)) {
      await fs.mkdir(path.join(temp, '.git/info'), { recursive: true });
      await fs.writeFile(path.join(temp, '.git/info/attributes'), '* -diff\n');
      patch = await diff();
      if (!validPatchText(patch)) throw new Error('Invalid Fleet patch encoding.');
    }
    if (patch.length > MAX_JSON) throw new Error('Fleet patch exceeds 64 MiB.');
    await git(temp, ['read-tree', originalTreeOid], { env });
    await git(temp, ['apply', '--binary', '--cached', '--whitespace=nowarn', '-'], { env, input: patch });
    const actual = (await git(temp, ['write-tree'], { env })).trim();
    if (tree !== actual) throw new Error('Fleet patch did not reproduce the agent tree.');
    return patch;
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

function validPatchText(bytes) {
  if (bytes.includes(0)) return false;
  try { decoder.decode(bytes); return true; } catch { return false; }
}
