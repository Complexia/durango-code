import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { MAX_SNAPSHOT, MiB } from './policy.js';
import { checkContent, sensitive } from './snapshot.js';
import { validFleetOutput } from './supervisor.js';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const MAX_EXPANDED = 512 * MiB;
const MAX_ENTRIES = 16_384;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const excluded = (part) => part.startsWith('.') || part.toLowerCase() === 'node_modules' || sensitive(part);
const treeHash = () => createHash('sha256').update('fleet-folder-v1\0');
const header = (file) => JSON.stringify([file.path, file.mode, file.size]) + '\0';
const optionalStat = file => fs.lstat(file, { bigint: true }).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});

// Reject cross-platform aliases before sending anything. Preserve literal
// names on disk, including spaces and the caller's Unicode normalization.
function checkPath(name, names) {
  if (!validFleetOutput(name) || name.split('/').some(excluded)) {
    throw new Error('Unsafe Fleet input path.');
  }
  const key = name.normalize('NFC').toLowerCase();
  if (names.has(key)) throw new Error('Conflicting Fleet input names.');
  names.add(key);
}

function git(root, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: root, maxBuffer: MAX_SNAPSHOT, windowsHide: true, timeout: 30_000,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
        GIT_OPTIONAL_LOCKS: '0',
      },
    }, (error, stdout, stderr) => {
      if ((error && !(input && error.code === 1)) || stderr) {
        reject(new Error('Could not apply .gitignore rules. Check that Git is installed and the rules are readable.'));
      } else resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function insideGit(root) {
  for (let dir = root; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    const gitDir = path.join(dir, '.git');
    const stat = await optionalStat(gitDir);
    if (stat?.isDirectory() && (await optionalStat(path.join(gitDir, 'HEAD')))?.isFile()) return true;
    if (stat?.isFile() && stat.size <= 8192n && (await fs.readFile(gitDir, 'utf8')).startsWith('gitdir: ')) return true;
  }
  return false;
}

// No Git installation is required for a plain folder. Where ignore rules
// exist, use Git's actual matcher, including parent rules in a checkout.
// Outside a repo only the matcher needs metadata, always in a private temp dir.
async function listInputs(root) {
  const names = new Set();
  const list = [];
  let dirs = [''];
  let useGit = await insideGit(root);
  let temporary;
  try {
    while (dirs.length) {
      const paths = [];
      for (const dir of dirs) {
        const source = path.join(root, dir);
        if (await fs.realpath(source) !== source) throw new Error('Fleet input directory changed.');
        for await (const item of await fs.opendir(source, { encoding: 'buffer' })) {
          const name = decoder.decode(item.name);
          if (name === '.gitignore') {
            const stat = await fs.lstat(path.join(source, name));
            if (!stat.isFile() || stat.size > MiB) throw new Error('Invalid Fleet .gitignore file.');
            if (!useGit) {
              temporary = await fs.mkdtemp(path.join(os.tmpdir(), '.fleet-ignore-'));
              await git(temporary, ['init', '--bare', '--quiet', '--template=', temporary]);
              useGit = true;
            }
          }
          if (excluded(name)) continue;
          const relative = dir ? dir + '/' + name : name;
          if (paths.length >= MAX_ENTRIES || Buffer.byteLength(relative) > 512) throw new Error('Fleet folder is too large.');
          paths.push(relative);
        }
      }
      dirs = [];
      if (!paths.length) break;
      const metadata = temporary ? ['--git-dir=' + temporary, '--work-tree=' + root] : [];
      const ignored = new Set(useGit ? (await git(root, [
        ...metadata, 'check-ignore', '--no-index', '-z', '--stdin',
      ], paths.join('\0') + '\0')).split('\0') : []);
      for (const name of paths) {
        if (ignored.has(name)) continue;
        checkPath(name, names);
        const stat = await fs.lstat(path.join(root, name));
        if (stat.isDirectory()) dirs.push(name);
        else if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsupported Fleet input file: ' + name);
        if (list.length >= MAX_ENTRIES) throw new Error('Too many Fleet inputs.');
        list.push(name);
      }
    }
    return list.sort();
  } finally {
    if (temporary) await fs.rm(temporary, { recursive: true, force: true });
  }
}

function scan() {
  let tail = Buffer.alloc(0);
  return bytes => {
    // Also catch credential patterns that cross a compression boundary.
    checkContent(Buffer.concat([tail, bytes]));
    tail = bytes.subarray(Math.max(0, bytes.length - 4096));
  };
}

// Hash metadata and original bytes, not the compression format. One-MiB
// blocks bound memory and decompression independently of the largest file.
export async function captureFleetFolder(root) {
  root = path.resolve(root);
  if (!(await fs.lstat(root)).isDirectory()) throw new Error('Choose a regular input folder.');
  root = await fs.realpath(root);
  if (excluded(path.basename(root)) || root === path.dirname(root)) throw new Error('Choose a non-hidden input folder.');
  const entries = [];
  const hash = treeHash();
  let expanded = 0;
  let encoded = 0;
  for (const name of await listInputs(root)) {
    const source = path.join(root, name);
    const stat = await fs.lstat(source);
    if (await fs.realpath(source) !== source) throw new Error('Fleet input path changed.');
    const dir = stat.isDirectory();
    const mode = dir ? 'dir' : (process.platform !== 'win32' && stat.mode & 0o100) ? 'exec' : 'file';
    const file = { path: name, mode, size: dir ? 0 : stat.size, chunks: [] };
    entries.push(file);
    hash.update(header(file));
    if (dir) continue;
    if (!stat.isFile() || stat.nlink !== 1 || (expanded += file.size) > MAX_EXPANDED) {
      throw new Error('Invalid or oversized Fleet input.');
    }
    const input = await fs.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const actual = await input.stat();
      if (actual.dev !== stat.dev || actual.ino !== stat.ino || await fs.realpath(source) !== source) {
        throw new Error('Fleet input changed during capture.');
      }
      const check = scan();
      for (let offset = 0; offset < file.size;) {
        const bytes = Buffer.allocUnsafe(Math.min(MiB, file.size - offset));
        for (let read = 0; read < bytes.length;) {
          const { bytesRead } = await input.read(bytes, read, bytes.length - read);
          if (!bytesRead) throw new Error('Fleet input was truncated.');
          read += bytesRead;
        }
        check(bytes);
        hash.update(bytes);
        const data = (await compress(bytes)).toString('base64');
        if ((encoded += data.length) > MAX_SNAPSHOT) throw new Error('Fleet folder exceeds 64 MiB.');
        file.chunks.push(data);
        offset += bytes.length;
      }
      const end = await input.stat();
      if (end.size !== stat.size || end.mtimeMs !== stat.mtimeMs || end.mode !== stat.mode || end.nlink !== 1) {
        throw new Error('Fleet input changed during capture.');
      }
    } finally { await input.close(); }
  }
  const result = { version: 1, folder: true, treeOid: hash.digest('hex'), entries };
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_SNAPSHOT) throw new Error('Fleet folder exceeds 64 MiB.');
  return result;
}

function validate(snapshot) {
  if (snapshot?.version !== 1 || snapshot.folder !== true || typeof snapshot.treeOid !== 'string' ||
      !/^[0-9a-f]{64}$/.test(snapshot.treeOid) || !Array.isArray(snapshot.entries) ||
      snapshot.entries.length > MAX_ENTRIES || Buffer.byteLength(JSON.stringify(snapshot)) > MAX_SNAPSHOT) {
    throw new Error('Invalid Fleet folder snapshot.');
  }
  const names = new Set();
  const dirs = new Set(['.']);
  let previous = '';
  let total = 0;
  for (const file of snapshot.entries) {
    checkPath(file?.path, names);
    if (file.path <= previous || !dirs.has(path.posix.dirname(file.path)) ||
        !['dir', 'file', 'exec'].includes(file.mode) || !Number.isSafeInteger(file.size) || file.size < 0 ||
        (total += file.size) > MAX_EXPANDED || (file.mode === 'dir' && file.size !== 0) ||
        !Array.isArray(file.chunks) || file.chunks.length !== Math.ceil(file.size / MiB)) {
      throw new Error('Invalid Fleet folder entry.');
    }
    previous = file.path;
    if (file.mode === 'dir') dirs.add(file.path);
  }
}

async function restore(root, snapshot) {
  const hash = treeHash();
  for (const file of snapshot.entries) {
    hash.update(header(file));
    const target = path.join(root, file.path);
    if (await fs.realpath(path.dirname(target)) !== path.dirname(target)) throw new Error('Unsafe Fleet folder destination.');
    if (file.mode === 'dir') {
      await fs.mkdir(target, { mode: 0o700 });
      continue;
    }
    const output = await fs.open(target, 'wx', file.mode === 'exec' ? 0o700 : 0o600);
    try {
      const check = scan();
      let remaining = file.size;
      for (const data of file.chunks) {
        if (typeof data !== 'string' || data.length > 2 * MiB) throw new Error('Invalid Fleet folder block.');
        const compressed = Buffer.from(data, 'base64');
        if (compressed.toString('base64') !== data) throw new Error('Invalid Fleet folder encoding.');
        const expected = Math.min(remaining, MiB);
        const bytes = await decompress(compressed, { maxOutputLength: expected });
        if (bytes.length !== expected) throw new Error('Incorrect Fleet folder block size.');
        check(bytes);
        hash.update(bytes);
        await output.writeFile(bytes);
        remaining -= bytes.length;
      }
      if ((await output.stat()).size !== file.size) throw new Error('Incomplete Fleet folder file.');
    } finally { await output.close(); }
  }
  const treeOid = hash.digest('hex');
  if (treeOid !== snapshot.treeOid) throw new Error('Fleet folder tree mismatch.');
  return { root, treeOid };
}

// The ownership record stays outside the job's working directory. Refuse
// cleanup if a folder has been replaced since Fleet created it.
const marker = root => path.join(path.dirname(root), '.fleet-folder-' + createHash('sha256').update(root).digest('hex'));
const owner = (root, stat) => JSON.stringify([root, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);

async function destinationPath(destination) {
  if (!path.isAbsolute(destination) || path.normalize(destination) !== destination || !path.basename(destination)) {
    throw new Error('Expected an absolute Fleet folder destination.');
  }
  return path.join(await fs.realpath(path.dirname(destination)), path.basename(destination));
}

export async function restoreFleetFolder(destination, snapshot) {
  validate(snapshot);
  const root = await destinationPath(destination);
  await fs.mkdir(root, { mode: 0o700 });
  try {
    await fs.writeFile(marker(root), owner(root, await optionalStat(root)), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    await fs.rmdir(root).catch(() => {});
    throw error;
  }
  try {
    return await restore(root, snapshot);
  } catch (error) {
    await removeFleetFolder(root);
    throw error;
  }
}

export async function removeFleetFolder(destination) {
  const root = await destinationPath(destination);
  const stat = await optionalStat(root);
  if (!stat) return;
  const record = await optionalStat(marker(root));
  if (!stat.isDirectory() || !record?.isFile() || record.nlink !== 1n || record.size > 8192n ||
      (process.platform !== 'win32' && (record.mode & 0o077n) !== 0n) ||
      (await fs.readFile(marker(root), 'utf8')) !== owner(root, stat)) {
    throw new Error('Refusing to remove an unrecognized Fleet folder.');
  }
  await fs.rm(root, { recursive: true });
  await fs.unlink(marker(root));
}
