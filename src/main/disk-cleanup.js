import fs from 'node:fs/promises';
import path from 'node:path';

// Keeps data the app can do without from piling up in its data folder.
// Threads, attachments, cookies and site data are never touched here.

/** The most the built-in browser's web cache may use. Chromium evicts the oldest entries past it. */
export const BROWSER_DISK_CACHE_BYTES = 250 * 1024 * 1024;
/** Compiled scripts have no limit setting of their own: past this they are cleared and rebuilt as pages load. */
export const BROWSER_CODE_CACHE_BYTES = 150 * 1024 * 1024;

const TEMP_FILE_MIN_AGE_MS = 24 * 60 * 60 * 1000;
// `orion-threads.json.<pid>.tmp`: writes of the old single-file thread store
// that never finished. Nothing writes that file any more.
const LEGACY_THREADS_TEMP_FILE = /^orion-threads\.json\.\d+\.(?:[0-9a-f]+\.)?[a-z.-]*tmp$/;

const directorySize = async (directory) => {
  let total = 0;
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) total += await directorySize(entryPath);
    else if (entry.isFile()) total += (await fs.stat(entryPath).catch(() => null))?.size ?? 0;
  }
  return total;
};

/** Unfinished writes of the old thread store, once too old to be in use. */
export const removeLegacyThreadsTempFiles = async (userData, now = Date.now()) => {
  const removed = [];
  for (const name of await fs.readdir(userData).catch(() => [])) {
    if (!LEGACY_THREADS_TEMP_FILE.test(name)) continue;
    const filePath = path.join(userData, name);
    const stat = await fs.lstat(filePath).catch(() => null);
    if (!stat?.isFile() || now - stat.mtimeMs < TEMP_FILE_MIN_AGE_MS) continue;
    await fs.rm(filePath, { force: true }).then(() => removed.push(name), () => {});
  }
  return removed;
};

/** Clears `session`'s compiled scripts when they outgrew their limit. */
export const trimBrowserCodeCache = async (session, limit = BROWSER_CODE_CACHE_BYTES) => {
  if (!session?.storagePath) return false;
  if ((await directorySize(path.join(session.storagePath, 'Code Cache'))) <= limit) return false;
  await session.clearCodeCaches({});
  return true;
};
