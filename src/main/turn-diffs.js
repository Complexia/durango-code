import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { writeFileAtomic } from './atomic-write.js';
import { redactSecrets } from './secret-requests.js';

// What each finished turn changed, line by line: one compressed file per turn,
// next to the threads instead of inside them, read when a file is clicked.

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const MAX_PATCH_CHARS = 200_000;
const MAX_TURN_CHARS = 8 * 1024 * 1024;
const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const KEEP_BYTES = 200 * 1024 * 1024;
const MAX_IDS_PER_READ = 100;
const ID = /^[0-9a-f]{16}-[0-9a-f]{16}$/;
const SUFFIX = '.json.gz';

let getDirectory = () => null;
const saving = new Map(); // id -> Promise

/** Without a folder nothing is saved and turns only list their files. */
export const setTurnDiffsDirectory = (getter) => {
  getDirectory = getter;
};

const threadPrefix = (threadId) => crypto.createHash('sha256').update(String(threadId)).digest('hex').slice(0, 16);
const fileKey = (root, file) => `${root}\0${file}`;
const filePathOf = (id) => path.join(getDirectory(), `${id}${SUFFIX}`);

/**
 * Saves a turn's patches in the background. `readPatches` resolves to
 * `[{ root, path, patch }]`. Returns the ID to keep with the turn right away,
 * and `saved`, which never rejects.
 */
export const saveTurnDiff = (threadId, readPatches) => {
  if (!getDirectory()) return null;
  const id = `${threadPrefix(threadId)}-${crypto.randomBytes(8).toString('hex')}`;
  const saved = (async () => {
    const files = {};
    let left = MAX_TURN_CHARS;
    for (const { root, path: file, patch } of await readPatches()) {
      const room = Math.min(MAX_PATCH_CHARS, left);
      // Redacted before it is cut, so no half of a secret stays behind.
      const safe = redactSecrets(patch);
      const cut = safe.length > room;
      const text = cut ? safe.slice(0, safe.lastIndexOf('\n', room - 1) + 1) : safe;
      left -= text.length;
      files[fileKey(root, file)] = cut ? { patch: text, cut: true } : { patch: text };
    }
    if (!Object.keys(files).length) return;
    await writeFileAtomic(filePathOf(id), await gzip(JSON.stringify({ version: 1, files })), { mode: 0o600 });
  })()
    .catch((error) => console.warn('Could not save what a turn changed', error?.message ?? error))
    .finally(() => saving.delete(id));
  saving.set(id, saved);
  return { id, saved };
};

/** One file's patches, over the turns `ids` names. */
export const readTurnDiff = async ({ ids, root, path: file } = {}) => {
  const patches = [];
  for (const id of (Array.isArray(ids) ? ids : []).slice(0, MAX_IDS_PER_READ)) {
    if (typeof id !== 'string' || !ID.test(id) || !getDirectory()) continue;
    await saving.get(id);
    try {
      const { files } = JSON.parse((await gunzip(await fs.readFile(filePathOf(id)))).toString('utf8'));
      const found = files[fileKey(root, file)];
      if (found) patches.push({ patch: found.patch, ...(found.cut ? { cut: true } : {}) });
    } catch (error) {
      if (error?.code !== 'ENOENT') console.warn('Could not read what a turn changed', error?.message ?? error);
    }
  }
  return patches.length ? { ok: true, patches } : { ok: false, error: 'The changes to this file are no longer saved.' };
};

const savedNames = async () =>
  (await fs.readdir(getDirectory()).catch(() => [])).filter((name) => name.endsWith(SUFFIX));
const remove = (name) => fs.rm(path.join(getDirectory(), name), { force: true }).catch(() => {});

/** Deleted threads take their diffs with them. */
export const removeTurnDiffs = async (threadIds) => {
  if (!getDirectory() || !threadIds?.length) return;
  const prefixes = new Set(threadIds.map(threadPrefix));
  const matches = (name) => prefixes.has(name.slice(0, 16));
  await Promise.all([...saving].filter(([id]) => matches(id)).map(([, saved]) => saved));
  await Promise.all((await savedNames()).filter(matches).map(remove));
};

export const clearTurnDiffs = async () => {
  if (!getDirectory()) return;
  await Promise.all(saving.values());
  await fs.rm(getDirectory(), { recursive: true, force: true });
};

/** Drops old diffs, then the oldest ones past the size limit. */
export const trimTurnDiffs = async ({ now = Date.now(), keepMs = KEEP_MS, keepBytes = KEEP_BYTES } = {}) => {
  if (!getDirectory()) return;
  const files = [];
  for (const name of await savedNames()) {
    const stat = await fs.stat(path.join(getDirectory(), name)).catch(() => null);
    if (stat) files.push({ name, size: stat.size, at: stat.mtimeMs });
  }
  let total = 0;
  for (const { name, size, at } of files.sort((a, b) => b.at - a.at)) {
    total += size;
    if (total > keepBytes || now - at > keepMs) await remove(name);
  }
};
