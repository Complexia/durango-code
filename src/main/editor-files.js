import fs from 'node:fs/promises';
import path from 'node:path';
import { constants, renameSync } from 'node:fs';
import { writeFileAtomic, writeFileAtomicSync } from './atomic-write.js';

const MAX_EDIT_BYTES = 4 * 1024 * 1024;
const PREVIEW_BYTES = 128 * 1024;

// Bound the read itself, even for files growing between stat and read. Refuse
// pipes/devices and lossy UTF-8 decoding, both unsafe for a text editor.
export async function readEditorFile(filePath) {
  const handle = await fs.open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('Only regular files can be opened.');
    const buffer = Buffer.allocUnsafe(stat.size > MAX_EDIT_BYTES ? PREVIEW_BYTES : stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const large = stat.size > MAX_EDIT_BYTES || length > stat.size;
    const bytes = buffer.subarray(0, large ? Math.min(length, PREVIEW_BYTES) : length);
    if (!bytes.includes(0)) {
      try {
        // Preserve a UTF-8 BOM as part of the disk version. A preview can end
        // midway through a codepoint, which is not an encoding error.
        const content = new TextDecoder('utf8', { fatal: true, ignoreBOM: true })
          .decode(bytes, { stream: large });
        return large ? { content, preview: 'large' } : { content };
      } catch { /* binary or unsupported text encoding */ }
    }
    const rows = [];
    for (let i = 0; i < Math.min(bytes.length, 4096); i += 16) {
      rows.push(i.toString(16).padStart(8, '0') + '   ' + bytes.subarray(i, i + 16).toString('hex').match(/../g).join(' '));
    }
    return { content: rows.join('\n'), preview: 'binary' };
  } finally {
    await handle.close();
  }
}

const failed = (error) => ({
  ok: false,
  error: error?.code === 'EEXIST' ? 'A file or folder with that name already exists.' : error.message,
});

export async function createEditorFile(filePath, content = '') {
  try {
    await fs.writeFile(filePath, content, { flag: 'wx' });
    return { ok: true };
  } catch (error) {
    return failed(error);
  }
}

const writes = new Map();
const missing = { ok: false, error: 'The file was deleted.', conflict: null };

// Every retry (including explicit Overwrite) is conditional on the exact
// version the user reviewed. Serialize saves from multiple renderer requests.
export async function writeEditorFile(filePath, content, expected) {
  if (typeof content !== 'string' || !(expected === null || typeof expected === 'string')) {
    return { ok: false, error: 'Missing editor version.' };
  }
  if (expected === null) return createEditorFile(filePath, content);
  let target;
  try {
    target = await fs.realpath(filePath);
  } catch (error) {
    return error.code === 'ENOENT' ? missing : failed(error);
  }
  const previous = writes.get(target) ?? Promise.resolve();
  const task = previous.then(async () => {
    let conflict;
    try {
      const stat = await fs.stat(target);
      if (!stat.isFile()) throw new Error('Only regular files can be saved.');
      await fs.access(target, constants.W_OK);
      const verify = async () => {
        if (await fs.realpath(filePath) !== target) throw new Error('The file target changed. Reopen it before saving.');
        const disk = await readEditorFile(target);
        if (disk.preview) throw new Error('The file on disk is now read-only in the editor. Your changes were kept.');
        if (disk.content !== expected) {
          conflict = { ok: false, error: 'The file changed on disk.', conflict: disk.content };
          throw new Error(conflict.error);
        }
      };
      if (stat.nlink > 1 || (process.getuid && stat.uid !== process.getuid())) {
        // Replacing this inode would sever hard links or change ownership.
        const handle = await fs.open(target, 'r+');
        try {
          await verify();
          await handle.writeFile(content);
          await handle.truncate(Buffer.byteLength(content));
          await handle.sync();
        } finally {
          await handle.close();
        }
      } else {
        await writeFileAtomic(target, content, {
          mode: stat.mode & 0o777,
          durable: true,
          renameImpl: async (temp, dest) => {
            await verify();
            await fs.rename(temp, dest);
          },
        });
      }
      return { ok: true };
    } catch (error) {
      return conflict ?? (error.code === 'ENOENT' ? missing : failed(error));
    }
  });
  writes.set(target, task);
  try {
    return await task;
  } finally {
    if (writes.get(target) === task) writes.delete(target);
  }
}

// Git knows which generated directories to skip. Tracked paths are always
// eligible, even if named build/, dist/, or nested below a later ignore rule.
// Returns compact `{ root, relativePaths, incomplete, sep }` so IPC sends a
// flat string array instead of structured-cloning up to 200K entry objects.
export async function listGitEditorRelativePaths(root, options, execFile) {
  const { stdout } = await execFile('git', ['--no-optional-locks', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'], {
    cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 12_000,
  });
  const relativePaths = [];
  const seen = new Set();
  const maxFiles = Math.min(200_000, Math.max(1, Number(options?.maxFiles) || 200_000));
  const maxDepth = options?.maxDepth ? Number(options.maxDepth) : 0;
  let incomplete = false;
  let start = 0;
  while (start < stdout.length) {
    const end = stdout.indexOf('\0', start);
    const relativePath = stdout.slice(start, end === -1 ? stdout.length : end);
    start = end === -1 ? stdout.length : end + 1;
    if (!relativePath || relativePath.endsWith('/') || seen.has(relativePath)) continue;
    if (maxDepth > 0 && relativePath.split('/').length - 1 > maxDepth) {
      incomplete = true;
      continue;
    }
    if (relativePaths.length >= maxFiles) {
      incomplete = true;
      break;
    }
    seen.add(relativePath);
    relativePaths.push(relativePath);
  }
  return { root, relativePaths, incomplete, sep: path.sep };
}

export async function listGitEditorFiles(root, options, execFile) {
  const { relativePaths, incomplete } = await listGitEditorRelativePaths(root, options, execFile);
  const files = relativePaths.map((relativePath) => ({
    relativePath,
    fullPath: path.join(root, relativePath),
    name: path.posix.basename(relativePath),
  }));
  return { files, incomplete };
}

// A late async autosave must never replace a newer close-time snapshot.
export function editorDraftStorage(filePath) {
  let revision = 0;
  const options = { mode: 0o600, durable: true };
  return {
    async load() {
      try {
        const drafts = JSON.parse(await fs.readFile(filePath, 'utf8'));
        if (!Array.isArray(drafts)) throw new Error('Invalid editor drafts.');
        return drafts.filter(d => typeof d?.path === 'string' && path.isAbsolute(d.path) &&
          typeof d.content === 'string' && typeof d.savedContent === 'string');
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    },
    async save(drafts) {
      const current = ++revision;
      try {
        await writeFileAtomic(filePath, JSON.stringify(drafts), {
          ...options,
          renameImpl: (from, to) => {
            if (current !== revision) throw new Error('Superseded draft');
            renameSync(from, to);
          },
        });
      } catch (error) {
        if (current === revision) throw error;
      }
    },
    flush(drafts) {
      revision++;
      writeFileAtomicSync(filePath, JSON.stringify(drafts), options);
    },
  };
}
