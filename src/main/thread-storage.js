import crypto from 'node:crypto';
import { indexTranscriptSearch, prepareTranscript } from './transcript-serializer.js';
import { writeFileAtomicSync } from './atomic-write.js';
import fs from 'node:fs/promises';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { getThreadsDirectoryPath, getThreadsFilePath } from './paths.js';
import {
  messageExcerptText,
  messageSearchText,
  persistedShellOf,
  scoreBodyToken,
  summarizeThreadMessages,
  threadShellOf,
  transcriptExcerptFromLines,
  withSubagentDetails,
} from '../thread-shell.js';
import { reconcileInterruptedThreadRecord, threadNeedsRestartRecovery } from '../restart-recovery.js';

// On-disk format (version 3). Every thread is two content-addressed files
// plus its manifest entry:
//
//   <id>.<shellHash>.shell.json            the shell: every field but the transcript
//   <id>.<transcriptHash>.transcript.json  { messages, btwExchanges? }
//   <id>.<transcriptHash>.v3.search        normalized search text + flattened excerpt lines
//   blobs/<sha256>.html                    externalized visual.html / mcpApp.inlineHtml blobs
//   manifest.json                          { version: 3, revision, entries }
//
// (<id> is the thread id in base64url.) The manifest is the commit point:
// files are written first, the manifest names the current version of each,
// and replaced versions are removed afterwards. Renaming or pinning a thread
// writes a new shell file and the manifest; the transcript is never read or
// rewritten for it. Each entry also carries the shell without subagent
// prompts and reports, the transcript summary, and flat index fields, so
// startup and the main-side index readers need only the manifest.
//
// Version 2 stored each thread as one combined `<id>.<hash>.json` file; the
// first launch on version 3 splits them (migrateFromV2). Version 1 was a
// single `orion-threads.json` (migrateLegacy).
const MANIFEST_VERSION = 3;
const LEGACY_MANIFEST_VERSION = 2;
// The renderer's patch and response envelopes (unchanged by the file format).
const PATCH_VERSION = 2;
const MANIFEST_FILE = 'manifest.json';
const LEGACY_BACKUP_FILE = 'orion-threads.v1-backup.json';
// Bounded IPC responses: one carrying the whole corpus made Electron's main
// process retain multi-gigabyte PartitionAlloc/Mojo regions after hydration.
const MAX_BATCH_BYTES = 8 * 1024 * 1024;
const PAGE_ENVELOPE_BYTES = 512;
const MAX_BATCH_IDS = 1000;
// Thread files read at once. Reads are I/O bound; hashing and the IPC
// response stay sequential in manifest order.
const READ_CONCURRENCY = 16;
let initializingStorage = false;

const encodeId = (id) => Buffer.from(id, 'utf8').toString('base64url');
const shellFileName = (id, hash) => `${encodeId(id)}.${hash}.shell.json`;
const transcriptFileName = (id, hash) => `${encodeId(id)}.${hash}.transcript.json`;
const searchFileName = (id, hash) => `${encodeId(id)}.${hash}.v3.search`;
// Content-addressed HTML sidecars for large `visual.html` / `mcpApp.inlineHtml`
// payloads so they are neither rewritten every autosave nor held inline in Zustand.
const BLOBS_DIR = 'blobs';
export const BLOB_EXTERNALIZE_MIN_CHARS = 4096;
const BLOB_HASH_RE = /^[0-9a-f]{64}$/;
const BLOB_FILE_RE = /^([0-9a-f]{64})\.html$/;
const blobsDirectory = (directory = getThreadsDirectoryPath()) => path.join(directory, BLOBS_DIR);
const blobFilePath = (hash, directory = getThreadsDirectoryPath()) => path.join(blobsDirectory(directory), `${hash}.html`);
const blobRelativeName = (hash) => `${BLOBS_DIR}/${hash}.html`;
const knownBlobs = new Set();
const damagedBlobs = new Set();
// Bounded in-memory read-through cache for live HTML blobs whose async disk
// persistence is still in flight. `readThreadBlob` checks this map first so
// the renderer can immediately load an externalized visual without blocking
// live `agent:turnEvent` delivery on synchronous disk I/O. Entries are
// evicted once their async disk write succeeds.
const MAX_PENDING_LIVE_BLOBS = 64;
const MAX_PENDING_LIVE_BLOB_BYTES = 32 * 1024 * 1024;
const pendingLiveBlobs = new Map(); // dirKey -> { directory, hash, html, bytes }
let pendingLiveBlobBytes = 0;
const inFlightLiveBlobWrites = new Map(); // dirKey -> Promise<void>
const evictPendingLiveBlob = (dirKey) => {
  const existing = pendingLiveBlobs.get(dirKey);
  if (!existing) return;
  pendingLiveBlobs.delete(dirKey);
  pendingLiveBlobBytes -= existing.bytes;
};
const putPendingLiveBlob = (dirKey, directory, hash, html) => {
  if (pendingLiveBlobs.has(dirKey)) {
    // Refresh insertion order for FIFO/LRU eviction.
    const existing = pendingLiveBlobs.get(dirKey);
    pendingLiveBlobs.delete(dirKey);
    pendingLiveBlobs.set(dirKey, existing);
    return;
  }
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > MAX_PENDING_LIVE_BLOB_BYTES) return;
  while (
    pendingLiveBlobs.size > 0 &&
    (pendingLiveBlobs.size >= MAX_PENDING_LIVE_BLOBS || pendingLiveBlobBytes + bytes > MAX_PENDING_LIVE_BLOB_BYTES)
  ) {
    const oldestKey = pendingLiveBlobs.keys().next().value;
    evictPendingLiveBlob(oldestKey);
  }
  pendingLiveBlobs.set(dirKey, { directory, hash, html, bytes });
  pendingLiveBlobBytes += bytes;
};
const flushPendingLiveBlobsSync = (directory = getThreadsDirectoryPath()) => {
  for (const [dirKey, entry] of [...pendingLiveBlobs]) {
    if (entry.directory !== directory) continue;
    writeBlobFileSync(entry.hash, entry.html, directory, { live: true });
    evictPendingLiveBlob(dirKey);
  }
};
// Blobs recently handed out via live events or direct blob writes before the
// referencing thread's debounced autosave commits: kept off version cleanup
// and background sweep for SWEEP_MIN_AGE_MS so a concurrent delete/save can
// never unlink a live blob out from under an unsaved renderer thread.
const recentLiveBlobs = new Map();
const touchRecentLiveBlob = (dirKey, now = Date.now()) => {
  recentLiveBlobs.set(dirKey, now);
};
const isRecentLiveBlob = (dirKey, now = Date.now()) => {
  const touchedAt = recentLiveBlobs.get(dirKey);
  if (touchedAt === undefined) return false;
  if (now - touchedAt < SWEEP_MIN_AGE_MS) return true;
  recentLiveBlobs.delete(dirKey);
  return false;
};
// Version 2's combined thread file (kept only for a thread that couldn't be
// read during the migration: see unreadableFile).
const legacyThreadFileName = (id, hash) => `${encodeId(id)}.${hash}.json`;
const inDirectory = (name, directory = getThreadsDirectoryPath()) => path.join(directory, name);
const manifestPath = (directory = getThreadsDirectoryPath()) => path.join(directory, MANIFEST_FILE);
const backupPath = () => path.join(path.dirname(getThreadsFilePath()), LEGACY_BACKUP_FILE);

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

const assertThread = (thread) => {
  if (!thread || typeof thread !== 'object' || Array.isArray(thread) || typeof thread.id !== 'string' || !thread.id) {
    throw new Error('Invalid persisted thread.');
  }
  return thread;
};

const latestTime = (...values) => {
  let latest = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    const ms = typeof value === 'string' ? Date.parse(value) : NaN;
    if (Number.isFinite(ms) && ms > latestMs) {
      latest = value;
      latestMs = ms;
    }
  }
  return latest;
};

// A thread split into what its two files hold.
const transcriptOfThread = (thread) => {
  const messages = Array.isArray(thread.messages) ? thread.messages : [];
  return Array.isArray(thread.btwExchanges) ? { messages, btwExchanges: thread.btwExchanges } : { messages };
};

const serializedShell = (shell) => {
  const raw = JSON.stringify(shell);
  return { raw, hash: sha256(raw), bytes: Buffer.byteLength(raw, 'utf8') };
};
const serializedTranscript = (transcript) => {
  const raw = JSON.stringify(transcript);
  return { raw, hash: sha256(raw), bytes: Buffer.byteLength(raw, 'utf8') };
};

// The whole thread's JSON from its two files' bytes, without parsing either:
// the shell object's fields, then the transcript's. (A shell always has an
// id and a transcript always has messages, so neither object is empty.)
const joinThreadRaw = (shellRaw, transcriptRaw) => `${shellRaw.slice(0, -1)},${transcriptRaw.slice(1)}`;

const searchTextOf = (transcript) =>
  (Array.isArray(transcript.messages) ? transcript.messages : []).map(messageSearchText).join('\n');
const excerptTextOf = (transcript) =>
  (Array.isArray(transcript.messages) ? transcript.messages : []).map(messageExcerptText).join('\n');
const formatSearchFile = (searchText, excerptText) => `v3:${searchText.length}\n${searchText}\n${excerptText}`;
const parseSearchFile = (raw) => {
  if (typeof raw !== 'string' || !raw.startsWith('v3:')) return null;
  const nl = raw.indexOf('\n');
  if (nl === -1) return null;
  const searchLen = Number(raw.slice(3, nl));
  if (!Number.isInteger(searchLen) || searchLen < 0) return null;
  const searchStart = nl + 1;
  const searchEnd = searchStart + searchLen;
  if (raw.length < searchEnd + 1 || raw[searchEnd] !== '\n') return null;
  return {
    searchText: raw.slice(searchStart, searchEnd),
    excerptText: raw.slice(searchEnd + 1),
  };
};

// ---------------------------------------------------------------------------
// Content-addressed HTML blobs (visual.html & mcpApp.inlineHtml).

const isValidBlobHash = (value) => typeof value === 'string' && BLOB_HASH_RE.test(value);

const collectTranscriptBlobHashes = (transcript) => {
  const hashes = new Set();
  for (const message of Array.isArray(transcript?.messages) ? transcript.messages : []) {
    for (const activity of Array.isArray(message?.activities) ? message.activities : []) {
      if (isValidBlobHash(activity?.visual?.htmlBlob)) hashes.add(activity.visual.htmlBlob);
      if (isValidBlobHash(activity?.mcpApp?.inlineHtmlBlob)) hashes.add(activity.mcpApp.inlineHtmlBlob);
    }
  }
  return hashes.size > 0 ? [...hashes].sort() : [];
};

// Extracts large inline `visual.html` / `mcpApp.inlineHtml` into blob refs
// without mutating the input transcript. Returns the (possibly unchanged)
// transcript, any new blobs to write, and all referenced blob hashes.
const externalizeTranscriptBlobs = (transcript) => {
  const messages = Array.isArray(transcript?.messages) ? transcript.messages : [];
  const blobsToWrite = new Map();
  const blobHashes = new Set();
  let nextMessages = null;

  for (let mIndex = 0; mIndex < messages.length; mIndex += 1) {
    const message = messages[mIndex];
    const activities = Array.isArray(message?.activities) ? message.activities : null;
    if (!activities || activities.length === 0) continue;
    let nextActivities = null;

    for (let aIndex = 0; aIndex < activities.length; aIndex += 1) {
      const activity = activities[aIndex];
      if (!activity || typeof activity !== 'object') continue;
      let nextActivity = null;

      const visual = activity.visual;
      if (visual && typeof visual === 'object') {
        if (typeof visual.html === 'string' && visual.html.length >= BLOB_EXTERNALIZE_MIN_CHARS) {
          const hash = sha256(visual.html);
          blobsToWrite.set(hash, visual.html);
          blobHashes.add(hash);
          const { html: _droppedHtml, ...visualRest } = visual;
          nextActivity = { ...(nextActivity ?? activity), visual: { ...visualRest, htmlBlob: hash } };
        } else if (isValidBlobHash(visual.htmlBlob)) {
          blobHashes.add(visual.htmlBlob);
          if ('html' in visual && visual.html === undefined) {
            const { html: _droppedHtml, ...visualRest } = visual;
            nextActivity = { ...(nextActivity ?? activity), visual: visualRest };
          }
        }
      }

      const mcpApp = activity.mcpApp;
      if (mcpApp && typeof mcpApp === 'object') {
        if (typeof mcpApp.inlineHtml === 'string' && mcpApp.inlineHtml.length >= BLOB_EXTERNALIZE_MIN_CHARS) {
          const hash = sha256(mcpApp.inlineHtml);
          blobsToWrite.set(hash, mcpApp.inlineHtml);
          blobHashes.add(hash);
          const { inlineHtml: _droppedInlineHtml, ...mcpAppRest } = mcpApp;
          nextActivity = { ...(nextActivity ?? activity), mcpApp: { ...mcpAppRest, inlineHtmlBlob: hash } };
        } else if (isValidBlobHash(mcpApp.inlineHtmlBlob)) {
          blobHashes.add(mcpApp.inlineHtmlBlob);
          if ('inlineHtml' in mcpApp && mcpApp.inlineHtml === undefined) {
            const { inlineHtml: _droppedInlineHtml, ...mcpAppRest } = mcpApp;
            nextActivity = { ...(nextActivity ?? activity), mcpApp: mcpAppRest };
          }
        }
      }

      if (nextActivity) {
        if (!nextActivities) nextActivities = activities.slice();
        nextActivities[aIndex] = nextActivity;
      }
    }

    if (nextActivities) {
      if (!nextMessages) nextMessages = messages.slice();
      nextMessages[mIndex] = { ...message, activities: nextActivities };
    }
  }

  return {
    transcript: nextMessages ? { ...transcript, messages: nextMessages } : transcript,
    blobsToWrite,
    blobHashes: blobHashes.size > 0 ? [...blobHashes].sort() : [],
  };
};

const writeBlobFile = async (hash, html, directory = getThreadsDirectoryPath(), { live = false } = {}) => {
  const dirKey = `${directory}\u0000${hash}`;
  if (live) touchRecentLiveBlob(dirKey);
  const needsRepair = damagedBlobs.has(dirKey);
  if (!needsRepair && knownBlobs.has(dirKey)) {
    if (live) {
      const now = new Date();
      await fs.utimes(blobFilePath(hash, directory), now, now).catch(() => {});
    }
    return;
  }
  const targetDir = blobsDirectory(directory);
  const filePath = blobFilePath(hash, directory);
  await fs.mkdir(targetDir, { recursive: true });
  let existsOnDisk = false;
  if (!needsRepair) {
    try {
      await fs.access(filePath);
      existsOnDisk = true;
    } catch {}
  }
  if (existsOnDisk) {
    const now = new Date();
    await fs.utimes(filePath, now, now).catch(() => {});
  } else {
    await writeAtomic(filePath, html, 'blob.tmp');
    damagedBlobs.delete(dirKey);
  }
  knownBlobs.add(dirKey);
};

const writeBlobFileSync = (hash, html, directory = getThreadsDirectoryPath(), { live = false } = {}) => {
  const dirKey = `${directory}\u0000${hash}`;
  if (live) touchRecentLiveBlob(dirKey);
  const needsRepair = damagedBlobs.has(dirKey);
  if (!needsRepair && knownBlobs.has(dirKey)) {
    if (live) {
      try {
        const now = new Date();
        utimesSync(blobFilePath(hash, directory), now, now);
      } catch {}
    }
    return;
  }
  const targetDir = blobsDirectory(directory);
  const filePath = blobFilePath(hash, directory);
  mkdirSync(targetDir, { recursive: true });
  if (!needsRepair && existsSync(filePath)) {
    try {
      const now = new Date();
      utimesSync(filePath, now, now);
    } catch {}
  } else {
    writeAtomicSync(filePath, html, 'blob.sync.tmp');
    damagedBlobs.delete(dirKey);
  }
  knownBlobs.add(dirKey);
};

/**
 * Stages a live HTML blob in the bounded in-memory read-through cache, kicks
 * off non-blocking async disk persistence, and returns its SHA-256 hash
 * immediately without blocking the main thread on disk I/O.
 */
export const writeThreadBlobAsync = (html) => {
  if (typeof html !== 'string' || !html) throw new Error('Invalid thread blob payload.');
  const directory = getThreadsDirectoryPath();
  const hash = sha256(html);
  const dirKey = `${directory}\u0000${hash}`;
  touchRecentLiveBlob(dirKey);
  putPendingLiveBlob(dirKey, directory, hash, html);
  if (!inFlightLiveBlobWrites.has(dirKey)) {
    const writePromise = writeBlobFile(hash, html, directory, { live: true })
      .then(() => {
        if (inFlightLiveBlobWrites.get(dirKey) === writePromise) {
          evictPendingLiveBlob(dirKey);
        }
      })
      .catch((error) => {
        console.warn('Could not persist live activity HTML blob to disk', error);
      })
      .finally(() => {
        if (inFlightLiveBlobWrites.get(dirKey) === writePromise) {
          inFlightLiveBlobWrites.delete(dirKey);
        }
      });
    inFlightLiveBlobWrites.set(dirKey, writePromise);
  }
  return hash;
};

/** Writes an HTML blob to `<threadsDir>/blobs/<sha256>.html` asynchronously and returns its hash. */
export const writeThreadBlob = async (html) => {
  if (typeof html !== 'string' || !html) throw new Error('Invalid thread blob payload.');
  const hash = sha256(html);
  await writeBlobFile(hash, html, getThreadsDirectoryPath(), { live: true });
  return hash;
};

/** Writes an HTML blob synchronously and returns its hash. */
export const writeThreadBlobSync = (html) => {
  if (typeof html !== 'string' || !html) throw new Error('Invalid thread blob payload.');
  const hash = sha256(html);
  writeBlobFileSync(hash, html, getThreadsDirectoryPath(), { live: true });
  return hash;
};

/** Reads and checksum-verifies an externalized HTML blob by SHA-256 hash. Returns null if missing/corrupt. */
export const readThreadBlob = async (hash) => {
  if (!isValidBlobHash(hash)) return null;
  const directory = getThreadsDirectoryPath();
  const dirKey = `${directory}\u0000${hash}`;
  const pending = pendingLiveBlobs.get(dirKey);
  if (pending !== undefined) return pending.html;
  const inFlight = inFlightLiveBlobWrites.get(dirKey);
  if (inFlight) {
    await inFlight;
    const stillPending = pendingLiveBlobs.get(dirKey);
    if (stillPending !== undefined) return stillPending.html;
  }
  try {
    const raw = await fs.readFile(blobFilePath(hash, directory), 'utf8');
    if (sha256(raw) !== hash) {
      knownBlobs.delete(dirKey);
      damagedBlobs.add(dirKey);
      return null;
    }
    damagedBlobs.delete(dirKey);
    knownBlobs.add(dirKey);
    return raw;
  } catch (error) {
    if (error?.code === 'ENOENT') knownBlobs.delete(dirKey);
    return null;
  }
};

/**
 * Externalizes large `visual.html` / `mcpApp.inlineHtml` on a single redacted
 * live `agent:turnEvent` payload for the local renderer (never mutates `event`,
 * so remote control listeners still receive self-contained inline HTML).
 * Returns immediately using the in-memory read-through cache and persists to
 * disk asynchronously so live event delivery never stalls the main thread.
 */
export const externalizeActivityHtmlBlobs = (event) => {
  if (event?.type !== 'activity' || !event.activity || typeof event.activity !== 'object') return event;
  const activity = event.activity;
  const hasLargeVisual =
    typeof activity.visual?.html === 'string' && activity.visual.html.length >= BLOB_EXTERNALIZE_MIN_CHARS;
  const hasLargeMcpApp =
    typeof activity.mcpApp?.inlineHtml === 'string' && activity.mcpApp.inlineHtml.length >= BLOB_EXTERNALIZE_MIN_CHARS;
  if (!hasLargeVisual && !hasLargeMcpApp) return event;
  try {
    let nextActivity = activity;
    if (hasLargeVisual) {
      const hash = writeThreadBlobAsync(activity.visual.html);
      const { html: _droppedHtml, ...visualRest } = activity.visual;
      nextActivity = { ...nextActivity, visual: { ...visualRest, htmlBlob: hash } };
    }
    if (hasLargeMcpApp) {
      const hash = writeThreadBlobAsync(activity.mcpApp.inlineHtml);
      const { inlineHtml: _droppedInlineHtml, ...mcpAppRest } = activity.mcpApp;
      nextActivity = { ...nextActivity, mcpApp: { ...mcpAppRest, inlineHtmlBlob: hash } };
    }
    return { ...event, activity: nextActivity };
  } catch (error) {
    console.warn('Could not externalize live activity HTML blob; delivering inline', error);
    return event;
  }
};

/** Backwards-compatible alias delegating to the non-blocking read-through path. */
export const externalizeActivityHtmlBlobsSync = externalizeActivityHtmlBlobs;

// Re-hydrates externalized `htmlBlob` / `inlineHtmlBlob` back into inline strings
// for self-contained external consumers (remote control, workspace sync, read_thread).
const hydrateThreadBlobs = async (thread) => {
  const messages = Array.isArray(thread?.messages) ? thread.messages : null;
  if (!messages || messages.length === 0) return thread;
  const needed = new Set();
  for (const message of messages) {
    for (const activity of Array.isArray(message?.activities) ? message.activities : []) {
      if (activity?.visual && !activity.visual.html && isValidBlobHash(activity.visual.htmlBlob)) {
        needed.add(activity.visual.htmlBlob);
      }
      if (activity?.mcpApp && !activity.mcpApp.inlineHtml && isValidBlobHash(activity.mcpApp.inlineHtmlBlob)) {
        needed.add(activity.mcpApp.inlineHtmlBlob);
      }
    }
  }
  if (needed.size === 0) return thread;
  const loaded = new Map();
  await mapConcurrent([...needed], READ_CONCURRENCY, async (hash) => {
    const html = await readThreadBlob(hash);
    if (typeof html === 'string') loaded.set(hash, html);
  });
  if (loaded.size === 0) return thread;

  let nextMessages = null;
  for (let mIndex = 0; mIndex < messages.length; mIndex += 1) {
    const message = messages[mIndex];
    const activities = Array.isArray(message?.activities) ? message.activities : null;
    if (!activities) continue;
    let nextActivities = null;
    for (let aIndex = 0; aIndex < activities.length; aIndex += 1) {
      const activity = activities[aIndex];
      if (!activity || typeof activity !== 'object') continue;
      let nextActivity = null;
      if (activity.visual && !activity.visual.html && isValidBlobHash(activity.visual.htmlBlob)) {
        const html = loaded.get(activity.visual.htmlBlob);
        if (typeof html === 'string') {
          const { htmlBlob: _blob, ...visualRest } = activity.visual;
          nextActivity = { ...(nextActivity ?? activity), visual: { ...visualRest, html } };
        }
      }
      if (activity.mcpApp && !activity.mcpApp.inlineHtml && isValidBlobHash(activity.mcpApp.inlineHtmlBlob)) {
        const html = loaded.get(activity.mcpApp.inlineHtmlBlob);
        if (typeof html === 'string') {
          const { inlineHtmlBlob: _blob, ...mcpAppRest } = activity.mcpApp;
          nextActivity = { ...(nextActivity ?? activity), mcpApp: { ...mcpAppRest, inlineHtml: html } };
        }
      }
      if (nextActivity) {
        if (!nextActivities) nextActivities = activities.slice();
        nextActivities[aIndex] = nextActivity;
      }
    }
    if (nextActivities) {
      if (!nextMessages) nextMessages = messages.slice();
      nextMessages[mIndex] = { ...message, activities: nextActivities };
    }
  }
  return nextMessages ? { ...thread, messages: nextMessages } : thread;
};

// The manifest entry for a thread version. `hash` names the whole version
// (shell and transcript); index readers (workspace sync) use it to see what
// changed.
const entryFor = ({ shell, summary, shellHash, transcriptHash, shellBytes, transcriptBytes, blobs, unreadableFile, legacyHash }) => ({
  id: shell.id,
  hash: sha256(`${shellHash ?? ''}\n${transcriptHash ?? ''}`),
  shellHash,
  transcriptHash,
  // File sizes (workspace sync batches its reads by them).
  ...(shellBytes !== undefined ? { shellBytes } : {}),
  ...(transcriptBytes !== undefined ? { transcriptBytes } : {}),
  ...(Array.isArray(blobs) && blobs.length > 0 ? { blobs } : {}),
  projectId: typeof shell.projectId === 'string' ? shell.projectId : null,
  parentThreadId: typeof shell.parentThreadId === 'string' ? shell.parentThreadId : null,
  subagent: shell.subagent === true,
  title: typeof shell.title === 'string' ? shell.title : '',
  status: typeof shell.status === 'string' ? shell.status : null,
  modelId: typeof shell.modelId === 'string' ? shell.modelId : null,
  createdAt: shell.createdAt ?? null,
  updatedAt: summary.lastMessage?.ts ?? shell.createdAt ?? null,
  messageCount: summary.messageCount,
  // Latest activity, for consumers that order threads from the index alone.
  activityAt: latestTime(
    shell.createdAt,
    summary.lastMessage?.ts,
    summary.lastMessage?.completedAt,
    shell.wokeAt,
    shell.unpinnedAt,
    shell.surfacedAt
  ),
  pinnedAt: typeof shell.pinnedAt === 'string' ? shell.pinnedAt : null,
  // What the renderer hydrates every thread from (thread-shell.js).
  shell: persistedShellOf(shell),
  summary,
  ...(unreadableFile ? { unreadableFile } : {}),
  ...(legacyHash ? { legacyHash } : {}),
});

const validateEntries = (manifest) => {
  if (!Array.isArray(manifest?.entries)) throw new Error('Invalid Orion threads manifest.');
  const ids = new Set();
  for (const entry of manifest.entries) {
    if (!entry || typeof entry.id !== 'string' || !entry.id || ids.has(entry.id)) {
      throw new Error('Invalid Orion threads manifest entry.');
    }
    ids.add(entry.id);
  }
  return manifest;
};

// Version 2's manifest: one file holding every entry. Only read, to migrate.
const parseLegacyManifest = (value) => validateEntries(JSON.parse(value));

const emptyManifest = () => ({ version: MANIFEST_VERSION, revision: 0, entries: [] });

const writeAtomic = async (filePath, value, suffix = 'tmp') => {
  const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.${suffix}`;
  try {
    await fs.writeFile(tempPath, value, 'utf8');
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
};

// The migration commits its manifest durably (each shard and the root
// flushed to disk before the rename that follows it, and the directory after),
// so power loss can't leave a committed root naming shards that never reached
// the disk. Thread files aren't flushed one by one (that made the migration
// about 5x slower): a damaged one is recovered from its version 2 file, which
// stays until a later launch has verified the new files
// (retireLegacyThreadFiles).
const writeAtomicDurableSync = (filePath, value, suffix = 'sync.tmp') => {
  const tempPath = `${filePath}.${process.pid}.${suffix}`;
  try {
    const fd = openSync(tempPath, 'w');
    try {
      writeFileSync(fd, value, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {}
    throw error;
  }
};
const syncDirectory = (directory) => {
  let fd;
  try {
    fd = openSync(directory, 'r');
    fsyncSync(fd);
  } catch {
    // Not every file system lets a directory be flushed.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

const writeAtomicSync = (filePath, value, suffix = 'sync.tmp') => {
  const tempPath = `${filePath}.${process.pid}.${suffix}`;
  try {
    writeFileSync(tempPath, value, 'utf8');
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {}
    throw error;
  }
};

// ---------------------------------------------------------------------------
// The manifest. Its entries are spread over MANIFEST_SHARDS content-addressed
// shard files (by a hash of the thread id), and `manifest.json` — the commit
// point — lists the thread order and the current file of each shard:
//
//   manifest.json                 { version: 3, revision, order: [ids], shards: { key: hash } }
//   manifest.<key>.<hash>.json    [entries]
//
// So a save rewrites the root and the shards of the threads it touched
// (tens of KB), not every thread's entry. In memory the manifest is one
// object, { version, revision, entries } in order, as before.
const MANIFEST_SHARDS = 64;
const shardFileName = (key, hash) => `manifest.${key}.${hash}.json`;
const shardKeys = new Map();
const shardKeyOf = (id) => {
  let key = shardKeys.get(id);
  if (key === undefined) {
    key = (parseInt(sha256(id).slice(0, 4), 16) % MANIFEST_SHARDS).toString(16).padStart(2, '0');
    shardKeys.set(id, key);
  }
  return key;
};

// Each manifest's shards: key → { hash, entries }, for the next write to
// reuse unchanged shards.
const manifestShards = new WeakMap();
// Each manifest's committed root JSON sha256 digest (identifies revision,
// order, and every shard hash) for validating the startup shell index cache.
const manifestRootHash = new WeakMap();
// Pre-serialized shells string (comma-joined JSON objects) per manifest.
const manifestShellsRaw = new WeakMap();
// Each manifest's O(1) id → entry lookup index.
const manifestEntryIndex = new WeakMap();
const entriesById = (manifest) => {
  if (!manifest) return new Map();
  let index = manifestEntryIndex.get(manifest);
  if (!index) {
    index = new Map(manifest.entries.map((entry) => [entry.id, entry]));
    manifestEntryIndex.set(manifest, index);
  }
  return index;
};
// Each manifest's set of referenced content-addressed HTML blob hashes.
const manifestBlobSet = new WeakMap();
const blobsInManifest = (manifest) => {
  if (!manifest) return new Set();
  let set = manifestBlobSet.get(manifest);
  if (!set) {
    set = new Set();
    for (const entry of manifest.entries) {
      if (Array.isArray(entry.blobs)) {
        for (const hash of entry.blobs) set.add(hash);
      }
    }
    manifestBlobSet.set(manifest, set);
  }
  return set;
};
// Parsed shard files by hash (they never change), for the shards still in use.
let shardCache = new Map();

const manifestFileNames = (manifest) =>
  [...(manifestShards.get(manifest)?.entries() ?? [])].map(([key, shard]) => shardFileName(key, shard.hash));

const assembleManifest = (root, shardsByKey) => {
  if (!Array.isArray(root?.order) || !root.shards || typeof root.shards !== 'object') {
    throw corrupt(new Error('Invalid Orion threads manifest.'));
  }
  const byId = new Map();
  for (const shard of shardsByKey.values()) for (const entry of shard.entries) byId.set(entry.id, entry);
  const entries = root.order.map((id) => {
    const entry = byId.get(id);
    if (!entry) throw corrupt(new Error(`Orion threads manifest lists ${id} without its entry.`));
    return entry;
  });
  const manifest = validateEntries({ version: MANIFEST_VERSION, revision: root.revision ?? 0, entries });
  manifestShards.set(manifest, shardsByKey);
  manifestEntryIndex.set(manifest, byId);
  shardCache = new Map([...shardsByKey.values()].map((shard) => [shard.hash, shard.entries]));
  return manifest;
};

// Damage, as opposed to a read that failed for now (EMFILE, EIO, …): the
// only errors that may open the previous root.
const corrupt = (error) => Object.assign(error, { corrupt: true });
const isCorruption = (error) => error?.corrupt === true || error instanceof SyntaxError;

const shardFromRaw = (key, hash, raw) => {
  let entries;
  try {
    entries = JSON.parse(checkedRaw(hash, `manifest shard ${key}`, raw));
  } catch (error) {
    throw corrupt(error);
  }
  if (!Array.isArray(entries)) throw corrupt(new Error('Invalid Orion threads manifest shard.'));
  return { hash, entries };
};
// A shard the root names but that isn't there is damage too.
const readShardFile = async (filePath) => {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    throw error?.code === 'ENOENT' ? corrupt(error) : error;
  }
};
const readShardFileSync = (filePath) => {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (error) {
    throw error?.code === 'ENOENT' ? corrupt(error) : error;
  }
};

const readShards = async (root, directory) => {
  const shards = new Map();
  await mapConcurrent(Object.entries(root.shards ?? {}), READ_CONCURRENCY, async ([key, hash]) => {
    const cached = shardCache.get(hash);
    shards.set(
      key,
      cached
        ? { hash, entries: cached }
        : shardFromRaw(key, hash, await readShardFile(inDirectory(shardFileName(key, hash), directory)))
    );
  });
  return shards;
};

const readShardsSync = (root, directory) => {
  const shards = new Map();
  for (const [key, hash] of Object.entries(root.shards ?? {})) {
    const cached = shardCache.get(hash);
    shards.set(
      key,
      cached ? { hash, entries: cached } : shardFromRaw(key, hash, readShardFileSync(inDirectory(shardFileName(key, hash), directory)))
    );
  }
  return shards;
};

// The files writing `manifest` takes: changed shards (unchanged ones, by
// entry identity, keep their file) and the root.
const manifestWrite = (manifest, previous) => {
  const before = (previous && manifestShards.get(previous)) || new Map();
  const grouped = new Map();
  for (const entry of manifest.entries) {
    const key = shardKeyOf(entry.id);
    const list = grouped.get(key);
    if (list) list.push(entry);
    else grouped.set(key, [entry]);
  }
  const shards = new Map();
  const files = [];
  for (const [key, entries] of grouped) {
    const prior = before.get(key);
    if (prior && prior.entries.length === entries.length && prior.entries.every((entry, index) => entry === entries[index])) {
      shards.set(key, prior);
      continue;
    }
    const raw = JSON.stringify(entries);
    const hash = sha256(raw);
    shards.set(key, { hash, entries });
    files.push({ name: shardFileName(key, hash), raw });
  }
  return { shards, files, root: rootJson(manifest, shards) };
};

const rootJson = (manifest, shards) =>
  JSON.stringify({
    version: MANIFEST_VERSION,
    revision: manifest.revision,
    order: manifest.entries.map((entry) => entry.id),
    shards: Object.fromEntries([...shards].map(([key, shard]) => [key, shard.hash])),
  });

// The root each commit replaces, kept (as a hard link to the very file that
// was committed, never rewritten) for recovery: saves aren't flushed to disk
// (flushing the shards and root costs ~20 ms a save), so a crash can tear the
// newest root or one of its shards. Its files outlive the commit after it
// (scheduleVersionCleanup). See recoverManifestSync.
const PREVIOUS_MANIFEST_FILE = 'manifest.prev.json';
const previousManifestPath = (directory = getThreadsDirectoryPath()) => path.join(directory, PREVIOUS_MANIFEST_FILE);

// The parsed manifest, reused while the root file is unchanged: every thread
// load and save starts here. Entries are shared, so nothing may mutate a
// manifest or its entries.
let manifestCache = null;
const statKey = (stat) => `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
const remember = (filePath, manifest, stat) => {
  manifestCache = { path: filePath, key: statKey(stat), manifest };
  return manifest;
};

// Version 3 assembled from its shards, or version 2 as it is (to migrate).
const assembleRootRaw = async (raw, directory) => {
  const root = JSON.parse(raw);
  if (root?.version === LEGACY_MANIFEST_VERSION) return parseLegacyManifest(raw);
  if (root?.version !== MANIFEST_VERSION) throw new Error('Invalid Orion threads manifest.');
  const manifest = assembleManifest(root, await readShards(root, directory));
  manifestRootHash.set(manifest, sha256(raw));
  return manifest;
};
const assembleRootRawSync = (raw, directory) => {
  const root = JSON.parse(raw);
  if (root?.version === LEGACY_MANIFEST_VERSION) return parseLegacyManifest(raw);
  if (root?.version !== MANIFEST_VERSION) throw new Error('Invalid Orion threads manifest.');
  const manifest = assembleManifest(root, readShardsSync(root, directory));
  manifestRootHash.set(manifest, sha256(raw));
  return manifest;
};

// Disposable startup shell index cache (`orion-threads.json.shells-index.v3.json`),
// keyed by the exact sha256 digest of `manifest.json` (which commits revision,
// thread order, and every shard's content hash). Cold hydration reads this
// single file instead of opening/parsing all 64 manifest shards and calling
// JSON.stringify on every thread shell. Stale, missing, or corrupt caches fall
// back transparently to the 64-shard manifest and refresh asynchronously.
const SHELLS_INDEX_CACHE_VERSION = 1;
const SHELLS_INDEX_SAVE_DEBOUNCE_MS = 1500;
const shellsIndexCachePath = () => `${getThreadsFilePath()}.shells-index.v3.json`;
let shellsIndexCache = null; // { manifestPath, statKey, rootHash, root, hasInterrupted, shellsRaw }
let shellsIndexGeneration = 0;
let shellsIndexDebounceTimer = null;
let shellsIndexPendingFlush = null;
let shellsIndexWritePromise = null;
const shellsIndexStats = { hits: 0, misses: 0, writes: 0 };

const cancelShellsIndexDebounce = () => {
  if (shellsIndexDebounceTimer) {
    clearTimeout(shellsIndexDebounceTimer);
    shellsIndexDebounceTimer = null;
  }
  shellsIndexPendingFlush = null;
};

const serializeManifestShells = (manifest) => {
  let raw = manifestShellsRaw.get(manifest);
  if (raw === undefined) {
    raw = manifest.entries
      .map((entry) => JSON.stringify({ ...entry.shell, id: entry.id, summary: entry.summary }))
      .join(',');
    manifestShellsRaw.set(manifest, raw);
  }
  return raw;
};

const writeShellsIndexCacheNow = async (manifest, rootHash, gen) => {
  if (gen !== shellsIndexGeneration || !rootHash || manifest?.version !== MANIFEST_VERSION) return;
  const shellsRaw = serializeManifestShells(manifest);
  const hasInterrupted = manifest.entries.some((entry) =>
    threadNeedsRestartRecovery(entry?.shell, entry?.summary)
  );
  const header = JSON.stringify({
    v: SHELLS_INDEX_CACHE_VERSION,
    rootHash,
    revision: manifest.revision ?? 0,
    hasInterrupted,
    shellsSha256: sha256(shellsRaw),
  });
  if (gen !== shellsIndexGeneration) return;
  const cachePath = shellsIndexCachePath();
  await fs.mkdir(path.dirname(cachePath), { recursive: true });
  if (gen !== shellsIndexGeneration) return;
  await writeAtomic(cachePath, `${header}\n${shellsRaw}`, 'shells-index.tmp');
  shellsIndexStats.writes += 1;
};

const scheduleShellsIndexWrite = (manifest, rootHash, { delayMs = 0 } = {}) => {
  if (!manifest || manifest.version !== MANIFEST_VERSION || !rootHash) return;
  cancelShellsIndexDebounce();
  const gen = shellsIndexGeneration;
  const start = () => {
    shellsIndexPendingFlush = null;
    if (gen !== shellsIndexGeneration) return;
    const prev = shellsIndexWritePromise ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => writeShellsIndexCacheNow(manifest, rootHash, gen))
      .catch(() => {});
    shellsIndexWritePromise = next;
    next.finally(() => {
      if (shellsIndexWritePromise === next) shellsIndexWritePromise = null;
    });
  };
  if (delayMs > 0) {
    shellsIndexPendingFlush = start;
    shellsIndexDebounceTimer = setTimeout(() => {
      shellsIndexDebounceTimer = null;
      start();
    }, delayMs);
    shellsIndexDebounceTimer.unref?.();
  } else {
    start();
  }
};

const readVerifiedStartupShellsIndex = async () => {
  const mPath = manifestPath();
  let stat;
  try {
    stat = await fs.stat(mPath);
  } catch {
    return null;
  }
  const currentStatKey = statKey(stat);
  if (
    shellsIndexCache &&
    shellsIndexCache.manifestPath === mPath &&
    shellsIndexCache.statKey === currentStatKey
  ) {
    return shellsIndexCache;
  }
  let rootRaw;
  let cacheRaw;
  try {
    [rootRaw, cacheRaw] = await Promise.all([
      fs.readFile(mPath, 'utf8'),
      fs.readFile(shellsIndexCachePath(), 'utf8'),
    ]);
  } catch {
    return null;
  }
  const newline = cacheRaw.indexOf('\n');
  if (newline === -1) return null;
  let root;
  let header;
  try {
    root = JSON.parse(rootRaw);
    header = JSON.parse(cacheRaw.slice(0, newline));
  } catch {
    return null;
  }
  if (
    root?.version !== MANIFEST_VERSION ||
    !Array.isArray(root.order) ||
    !root.shards ||
    typeof root.shards !== 'object'
  ) {
    return null;
  }
  const rootHash = sha256(rootRaw);
  if (
    header?.v !== SHELLS_INDEX_CACHE_VERSION ||
    header.rootHash !== rootHash ||
    header.revision !== (root.revision ?? 0) ||
    typeof header.hasInterrupted !== 'boolean' ||
    typeof header.shellsSha256 !== 'string'
  ) {
    return null;
  }
  const shellsRaw = cacheRaw.slice(newline + 1);
  if (sha256(shellsRaw) !== header.shellsSha256) return null;
  const entry = {
    manifestPath: mPath,
    statKey: currentStatKey,
    rootHash,
    root,
    hasInterrupted: header.hasInterrupted,
    shellsRaw,
  };
  shellsIndexCache = entry;
  return entry;
};

// The previous root, assembled (the sweep keeps what it names).
const readPreviousManifest = async (directory) => {
  const manifest = await assembleRootRaw(await fs.readFile(previousManifestPath(directory), 'utf8'), directory);
  if (manifest.version !== MANIFEST_VERSION) throw new Error('Invalid previous Orion threads manifest.');
  return manifest;
};
const readPreviousManifestSync = (directory) => {
  const manifest = assembleRootRawSync(readFileSync(previousManifestPath(directory), 'utf8'), directory);
  if (manifest.version !== MANIFEST_VERSION) throw new Error('Invalid previous Orion threads manifest.');
  return manifest;
};
// ---------------------------------------------------------------------------
// Recovery. When the committed manifest won't assemble (a torn root or shard,
// a missing shard), the store is rebuilt from what is on disk and committed
// again, so it always opens with the most recent recoverable state:
//
// - The current root parses: its order and every shard that verifies are
//   kept; the threads of a damaged shard are rebuilt from their files.
// - Only the previous root parses: its threads (plus any whose files are
//   newer than it) are taken from its shards where those still name each
//   thread's newest files, and rebuilt from the files otherwise.
// - No root parses: every thread with files is rebuilt.
//
// A rebuilt thread takes its newest shell and transcript files (by mtime)
// whose bytes match their content hash, never one that fails verification,
// or its version 2 file. One with no readable transcript stays listed as
// unreadable. A copy of the damaged root is kept for a week
// (manifest.damaged-<time>.json); meanwhile the sweep keeps every file of the
// threads it names.
const DAMAGED_MANIFEST_PREFIX = 'manifest.damaged-';
const DAMAGED_MANIFEST_FILE = /^manifest\.damaged-(\d+)\.json$/;
const DAMAGED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const TRANSIENT_READ_ATTEMPTS = 3;
let reportedDamage = false;

const THREAD_VERSION_FILE = /^([A-Za-z0-9_-]+)\.([0-9a-f]{64})\.(shell\.json|transcript\.json|json)$/;
const threadFilesOnDisk = (directory) => {
  const byId = new Map();
  for (const name of readdirSync(directory)) {
    const match = THREAD_VERSION_FILE.exec(name);
    if (!match) continue;
    let id;
    try {
      id = Buffer.from(match[1], 'base64url').toString('utf8');
    } catch {
      continue;
    }
    if (!id || encodeId(id) !== match[1]) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(path.join(directory, name)).mtimeMs;
    } catch {
      continue;
    }
    const kind = match[3] === 'shell.json' ? 'shells' : match[3] === 'transcript.json' ? 'transcripts' : 'legacy';
    const files = byId.get(id) ?? { shells: [], transcripts: [], legacy: [] };
    files[kind].push({ name, hash: match[2], mtimeMs });
    byId.set(id, files);
  }
  for (const files of byId.values()) {
    for (const list of [files.shells, files.transcripts, files.legacy]) list.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }
  return byId;
};

// The newest file of `list` whose bytes match its name's hash, parsed.
const newestVerified = (list, directory) => {
  for (const file of list) {
    try {
      const raw = readFileSync(path.join(directory, file.name), 'utf8');
      if (sha256(raw) !== file.hash) continue;
      return { file, raw, value: JSON.parse(raw) };
    } catch {}
  }
  return null;
};

const rebuildEntry = (id, files, directory) => {
  if (!files) return null;
  const shell = newestVerified(files.shells, directory);
  const transcript = newestVerified(files.transcripts, directory);
  const legacy = transcript && shell ? null : newestVerified(files.legacy, directory);
  if (legacy && legacy.value?.id === id) {
    // The version 2 file stands in for what's missing.
    const split = splitThread(legacy.value, directory);
    const shellPart = shell ?? { file: { hash: split.entry.shellHash }, raw: split.files[0].raw, value: JSON.parse(split.files[0].raw) };
    const transcriptPart = transcript ?? {
      file: { hash: split.entry.transcriptHash },
      raw: split.files[1].raw,
      value: JSON.parse(split.files[1].raw),
    };
    if (split.blobsToWrite?.size) {
      for (const [blobHash, html] of split.blobsToWrite) {
        try {
          writeBlobFileSync(blobHash, html, directory);
        } catch {}
      }
    }
    for (const file of split.files) {
      try {
        writeAtomicSync(file.path, file.raw, 'rebuild.tmp');
      } catch {}
    }
    return entryFor({
      shell: shellPart.value,
      summary: summarizeThreadMessages(transcriptPart.value.messages),
      shellHash: shellPart.file.hash,
      transcriptHash: transcriptPart.file.hash,
      shellBytes: Buffer.byteLength(shellPart.raw, 'utf8'),
      transcriptBytes: Buffer.byteLength(transcriptPart.raw, 'utf8'),
      blobs: collectTranscriptBlobHashes(transcriptPart.value),
      legacyHash: transcript ? undefined : legacy.file.hash,
    });
  }
  if (!shell || shell.value?.id !== id) return null;
  if (!transcript) {
    // Listed, but its transcript can't be read.
    return entryFor({ shell: shell.value, summary: summarizeThreadMessages([]), shellHash: shell.file.hash, transcriptHash: null });
  }
  return entryFor({
    shell: shell.value,
    summary: summarizeThreadMessages(transcript.value.messages),
    shellHash: shell.file.hash,
    transcriptHash: transcript.file.hash,
    shellBytes: Buffer.byteLength(shell.raw, 'utf8'),
    transcriptBytes: Buffer.byteLength(transcript.raw, 'utf8'),
    blobs: collectTranscriptBlobHashes(transcript.value),
  });
};

const parsedRoot = (filePath) => {
  try {
    const raw = readFileSync(filePath, 'utf8');
    try {
      const root = JSON.parse(raw);
      return { raw, root: root?.version === MANIFEST_VERSION && Array.isArray(root.order) && root.shards ? root : null };
    } catch {
      return { raw, root: null };
    }
  } catch {
    return { raw: null, root: null };
  }
};

// Shard entries of `root` that verify, by thread id; keys that didn't.
const verifiedShardEntries = (root, directory) => {
  const byId = new Map();
  const damagedKeys = new Set();
  for (const [key, hash] of Object.entries(root.shards)) {
    try {
      for (const entry of shardFromRaw(key, hash, readFileSync(inDirectory(shardFileName(key, hash), directory), 'utf8')).entries) {
        if (entry && typeof entry.id === 'string') byId.set(entry.id, entry);
      }
    } catch {
      damagedKeys.add(key);
    }
  }
  return { byId, damagedKeys };
};

const recoverManifestSync = (directory, cause) => {
  const current = parsedRoot(manifestPath(directory));
  const previous = parsedRoot(previousManifestPath(directory));
  const files = threadFilesOnDisk(directory);
  const newestOf = (list) => list?.[0]?.hash;
  let ids;
  let entryOf;
  let revision;
  if (current.root) {
    const { byId } = verifiedShardEntries(current.root, directory);
    ids = current.root.order;
    entryOf = (id) => byId.get(id) ?? rebuildEntry(id, files.get(id), directory);
    revision = current.root.revision ?? 0;
  } else if (previous.root) {
    const { byId } = verifiedShardEntries(previous.root, directory);
    let previousTime = 0;
    try {
      previousTime = statSync(previousManifestPath(directory)).mtimeMs;
    } catch {}
    const known = new Set(previous.root.order);
    const newer = [...files].filter(([id, list]) => !known.has(id) && (list.shells[0]?.mtimeMs ?? 0) > previousTime).map(([id]) => id);
    ids = [...newer, ...previous.root.order];
    entryOf = (id) => {
      const entry = byId.get(id);
      const list = files.get(id);
      // Still naming the newest files: keep it as it was.
      if (entry && newestOf(list?.shells) === entry.shellHash && (!entry.transcriptHash || newestOf(list?.transcripts) === entry.transcriptHash)) {
        return entry;
      }
      return rebuildEntry(id, list, directory) ?? entry ?? null;
    };
    revision = previous.root.revision ?? 0;
  } else {
    ids = [...files.keys()];
    entryOf = (id) => rebuildEntry(id, files.get(id), directory);
    revision = 0;
  }
  const seen = new Set();
  const entries = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const entry = entryOf(id);
    if (entry) entries.push(entry);
  }
  if (!current.root && !previous.root) {
    // No order survived: newest activity first, as the sidebar shows them.
    entries.sort((a, b) => String(b.activityAt ?? '').localeCompare(String(a.activityAt ?? '')));
  }
  // Keep the damaged root (whatever of it is readable) for recovery by hand.
  if (current.raw !== null) {
    try {
      writeAtomicSync(path.join(directory, `${DAMAGED_MANIFEST_PREFIX}${Date.now()}.json`), current.raw, 'damaged.tmp');
    } catch {}
  }
  const recovered = { version: MANIFEST_VERSION, revision: revision + 1, entries };
  writeManifestSync(recovered, null, 'manifest.recover.tmp', directory, { durable: true });
  if (!reportedDamage) {
    reportedDamage = true;
    const condition = current.raw === null ? 'missing' : 'damaged';
    const keptNote = current.raw === null ? '' : ' A copy of the damaged one is kept for a week.';
    console.error(
      `The Orion threads manifest was ${condition} (${cause?.message ?? cause}); rebuilt it from the thread files ` +
        `(${entries.length} threads).${keptNote}`
    );
  }
  return recovered;
};

const readManifestFile = async () => {
  const filePath = manifestPath();
  const stat = await fs.stat(filePath);
  if (manifestCache && manifestCache.path === filePath && manifestCache.key === statKey(stat)) {
    return manifestCache.manifest;
  }
  // Stat first: a rename between the two reads is caught by the next stat.
  const directory = path.dirname(filePath);
  let manifest;
  for (let attempt = 1; ; attempt += 1) {
    let rootRaw;
    try {
      rootRaw = await fs.readFile(filePath, 'utf8');
      manifest = await assembleRootRaw(rootRaw, directory);
      break;
    } catch (error) {
      if (!isCorruption(error)) {
        // A read that failed for now (or a root replaced meanwhile): retry,
        // never open the previous root for it.
        if (attempt >= TRANSIENT_READ_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
        continue;
      }
      void rootRaw;
      // Committed (and cached) by the recovery itself.
      return recoverManifestSync(directory, error);
    }
  }
  return remember(filePath, manifest, stat);
};

const readManifestFileSync = () => {
  const filePath = manifestPath();
  const stat = statSync(filePath);
  if (manifestCache && manifestCache.path === filePath && manifestCache.key === statKey(stat)) {
    return manifestCache.manifest;
  }
  const directory = path.dirname(filePath);
  let manifest;
  let rootRaw;
  try {
    rootRaw = readFileSync(filePath, 'utf8');
    manifest = assembleRootRawSync(rootRaw, directory);
  } catch (error) {
    // No waiting here: a transient failure throws (the caller retries).
    if (!isCorruption(error)) throw error;
    void rootRaw;
    return recoverManifestSync(directory, error);
  }
  return remember(filePath, manifest, stat);
};

const committed = (filePath, manifest, shards, stat, rootRaw = null) => {
  manifestShards.set(manifest, shards);
  if (typeof rootRaw === 'string') manifestRootHash.set(manifest, sha256(rootRaw));
  shardCache = new Map([...shards.values()].map((shard) => [shard.hash, shard.entries]));
  shellsIndexCache = null;
  cancelShellsIndexDebounce();
  shellsIndexGeneration += 1;
  try {
    remember(filePath, manifest, stat());
  } catch {
    manifestCache = null;
  }
};

// Shards first, the root (the commit) last.
const writeManifest = async (manifest, previous, directory = getThreadsDirectoryPath()) => {
  const { shards, files, root } = manifestWrite(manifest, previous);
  for (const file of files) await writeAtomic(inDirectory(file.name, directory), file.raw, 'shard.tmp');
  const filePath = manifestPath(directory);
  await writeAtomic(filePath, root, 'manifest.tmp');
  if (directory === getThreadsDirectoryPath()) {
    const stat = await fs.stat(filePath).catch(() => null);
    committed(
      filePath,
      manifest,
      shards,
      () => {
        if (!stat) throw new Error('Manifest vanished.');
        return stat;
      },
      root
    );
  }
};

const writeManifestSync = (
  manifest,
  previous,
  suffix = 'manifest.sync.tmp',
  directory = getThreadsDirectoryPath(),
  { durable = false } = {}
) => {
  const { shards, files, root } = manifestWrite(manifest, previous);
  const write = durable ? writeAtomicDurableSync : writeAtomicSync;
  for (const file of files) write(inDirectory(file.name, directory), file.raw, 'shard.sync.tmp');
  // Everything the root will name is on disk before the root commits it.
  if (durable) syncDirectory(directory);
  const filePath = manifestPath(directory);
  write(filePath, root, suffix);
  if (durable) syncDirectory(directory);
  if (directory === getThreadsDirectoryPath()) committed(filePath, manifest, shards, () => statSync(filePath), root);
  return { shards, root };
};

// ---------------------------------------------------------------------------
// Writing one thread's files. The caller commits the returned entry to the
// manifest; nothing before that changes what readers see.

// Version files whose on-disk bytes were observed to be corrupt/missing while
// referenced by the active manifest; a subsequent save with the same hash
// rewrites and repairs them instead of skipping.
const damagedVersionFiles = new Set();

// Version files are named by their content hash and written atomically.
const writeVersionFile = async (filePath, raw, suffix) => {
  await writeAtomic(filePath, raw, suffix);
  damagedVersionFiles.delete(path.basename(filePath));
};
const writeVersionFileSync = (filePath, raw, suffix) => {
  writeAtomicSync(filePath, raw, suffix);
  damagedVersionFiles.delete(path.basename(filePath));
};

// The files of a whole thread (shell, transcript, and any externalized HTML
// blobs), and its entry. When `previous` is provided, skip rewriting a version
// file whose content hash already matches the committed version (unless it was
// flagged damaged).
const splitThread = (thread, directory, previous = null, prepared = null, externalized = null) => {
  const shell = threadShellOf(thread);
  const rawTranscript = externalized ? externalized.transcript : transcriptOfThread(thread);
  const ext = externalized ?? externalizeTranscriptBlobs(rawTranscript);
  const transcript = ext.transcript;
  const shellFile = serializedShell(shell);
  const transcriptFile = prepared ?? serializedTranscript(transcript);
  const shellName = shellFileName(shell.id, shellFile.hash);
  const transcriptName = transcriptFileName(shell.id, transcriptFile.hash);
  const files = [];
  if (!previous || previous.shellHash !== shellFile.hash || damagedVersionFiles.has(shellName)) {
    files.push({ path: inDirectory(shellName, directory), raw: shellFile.raw, suffix: 'shell.tmp' });
  }
  if (!previous || previous.transcriptHash !== transcriptFile.hash || damagedVersionFiles.has(transcriptName)) {
    files.push({
      path: inDirectory(transcriptName, directory),
      raw: transcriptFile.raw,
      suffix: 'transcript.tmp',
    });
  }
  return {
    files,
    blobsToWrite: ext.blobsToWrite,
    transcript,
    entry: entryFor({
      shell,
      summary: summarizeThreadMessages(transcript.messages),
      shellHash: shellFile.hash,
      transcriptHash: transcriptFile.hash,
      shellBytes: shellFile.bytes,
      transcriptBytes: transcriptFile.bytes,
      blobs: ext.blobHashes,
    }),
  };
};

const shellOnlyEntry = (shell, previous, storedShell, directory) => {
  // The manifest's copy of a shell (and so the renderer's, for a thread it
  // hasn't loaded) leaves out subagent prompts and reports: keep the stored
  // ones.
  let next = threadShellOf(shell);
  if (storedShell) {
    if (next.subagent) next = { ...next, subagent: withSubagentDetails(next.subagent, storedShell.subagent) };
    if (next.inheritedSubagent) {
      next = { ...next, inheritedSubagent: withSubagentDetails(next.inheritedSubagent, storedShell.inheritedSubagent) };
    }
  }
  const shellFile = serializedShell(next);
  const shellName = shellFileName(next.id, shellFile.hash);
  const files = [];
  if (!previous || previous.shellHash !== shellFile.hash || damagedVersionFiles.has(shellName)) {
    files.push({ path: inDirectory(shellName, directory), raw: shellFile.raw, suffix: 'shell.tmp' });
  }
  if (!previous) {
    // Never stored: it starts with an empty transcript.
    const transcriptFile = serializedTranscript({ messages: [] });
    files.push({
      path: inDirectory(transcriptFileName(next.id, transcriptFile.hash), directory),
      raw: transcriptFile.raw,
      suffix: 'transcript.tmp',
    });
    return {
      files,
      entry: entryFor({
        shell: next,
        summary: summarizeThreadMessages([]),
        shellHash: shellFile.hash,
        transcriptHash: transcriptFile.hash,
        shellBytes: shellFile.bytes,
        transcriptBytes: transcriptFile.bytes,
      }),
    };
  }
  return {
    files,
    blobsToWrite: null,
    entry: entryFor({
      shell: next,
      summary: previous.summary ?? summarizeThreadMessages([]),
      shellHash: shellFile.hash,
      transcriptHash: previous.transcriptHash,
      shellBytes: shellFile.bytes,
      transcriptBytes: previous.transcriptBytes,
      blobs: previous.blobs,
      unreadableFile: previous.unreadableFile,
      // Still the migrated transcript: still recoverable from the v2 file.
      legacyHash: previous.legacyHash,
    }),
  };
};

// ---------------------------------------------------------------------------
// Reading. Every reader of a stored thread goes through these, so the shell
// and transcript it sees are the ones the current manifest names.

const checkedRaw = (expectedHash, label, value) => {
  if (sha256(value) !== expectedHash) throw new Error(`Stored Orion thread ${label} failed its checksum.`);
  return value;
};

const unreadableError = (entry) =>
  Object.assign(new Error(`Stored Orion thread ${entry.id} could not be read when its storage was upgraded.`), {
    unreadable: true,
  });

const readShellFileOf = async (entry) => {
  if (!entry.shellHash) throw unreadableError(entry);
  const name = shellFileName(entry.id, entry.shellHash);
  try {
    return checkedRaw(entry.shellHash, entry.id, await fs.readFile(inDirectory(name), 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') damagedVersionFiles.add(name);
    throw error;
  }
};
const readTranscriptFileOf = async (entry) => {
  if (!entry.transcriptHash) throw unreadableError(entry);
  const name = transcriptFileName(entry.id, entry.transcriptHash);
  try {
    return checkedRaw(entry.transcriptHash, entry.id, await fs.readFile(inDirectory(name), 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') damagedVersionFiles.add(name);
    throw error;
  }
};
const readShellFileOfSync = (entry) => {
  if (!entry.shellHash) throw unreadableError(entry);
  const name = shellFileName(entry.id, entry.shellHash);
  try {
    return checkedRaw(entry.shellHash, entry.id, readFileSync(inDirectory(name), 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') damagedVersionFiles.add(name);
    throw error;
  }
};
const readTranscriptFileOfSync = (entry) => {
  if (!entry.transcriptHash) throw unreadableError(entry);
  const name = transcriptFileName(entry.id, entry.transcriptHash);
  try {
    return checkedRaw(entry.transcriptHash, entry.id, readFileSync(inDirectory(name), 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') damagedVersionFiles.add(name);
    throw error;
  }
};

// A thread still at the version the migration wrote has its version 2 file
// until a later launch has verified the new files (retireLegacyThreadFiles).
// When a new file is damaged (power loss right after the migration), the
// thread is read from that file instead and its new files written again.
// The part of the v2 copy that matches what `entry` names: its transcript
// (while the entry still points at the v2 file) and, if the shell is also
// still the migrated one, its shell.
const legacyPartsOf = (entry, raw) => {
  const split = splitThread(assertThread(JSON.parse(checkedRaw(entry.legacyHash, entry.id, raw))), getThreadsDirectoryPath());
  const [shellFile, transcriptFile] = split.files;
  return {
    shell: split.entry.shellHash === entry.shellHash ? shellFile : null,
    transcript: split.entry.transcriptHash === entry.transcriptHash ? transcriptFile : null,
    blobsToWrite: split.entry.transcriptHash === entry.transcriptHash ? split.blobsToWrite : null,
  };
};
const recoverFromLegacy = async (entry, part) => {
  if (!entry.legacyHash) return null;
  let parts;
  try {
    parts = legacyPartsOf(entry, await fs.readFile(inDirectory(legacyThreadFileName(entry.id, entry.legacyHash)), 'utf8'));
  } catch {
    return null;
  }
  const file = parts[part];
  if (!file) return null;
  const directory = getThreadsDirectoryPath();
  if (part === 'transcript' && parts.blobsToWrite?.size) {
    for (const [blobHash, html] of parts.blobsToWrite) {
      await writeBlobFile(blobHash, html, directory).catch(() => {});
    }
  }
  await writeAtomic(file.path, file.raw, 'recover.tmp').catch(() => {});
  console.warn(`Recovered the ${part} of Orion thread ${entry.id} from its copy from before the storage upgrade`);
  return file.raw;
};
const recoverFromLegacySync = (entry, part) => {
  if (!entry.legacyHash) return null;
  let parts;
  try {
    parts = legacyPartsOf(entry, readFileSync(inDirectory(legacyThreadFileName(entry.id, entry.legacyHash)), 'utf8'));
  } catch {
    return null;
  }
  const file = parts[part];
  if (!file) return null;
  const directory = getThreadsDirectoryPath();
  if (part === 'transcript' && parts.blobsToWrite?.size) {
    for (const [blobHash, html] of parts.blobsToWrite) {
      try {
        writeBlobFileSync(blobHash, html, directory);
      } catch {}
    }
  }
  try {
    writeAtomicSync(file.path, file.raw, 'recover.sync.tmp');
  } catch {}
  return file.raw;
};

// A damaged or missing file of the entry the current manifest still names
// (not one a newer save replaced: withCurrentEntry handles that).
const isDamage = async (entry, error) => {
  if (error?.unreadable) return false;
  if (error?.code !== 'ENOENT') return true;
  const current = await ensureManifest().catch(() => null);
  return entriesById(current).get(entry.id)?.hash === entry.hash;
};
const recovering = (readFile, part) => async (entry) => {
  try {
    return await readFile(entry);
  } catch (error) {
    if (!(await isDamage(entry, error))) throw error;
    const recovered = await recoverFromLegacy(entry, part);
    if (recovered === null) throw error;
    return recovered;
  }
};
const recoveringSync = (readFile, part) => (entry) => {
  try {
    return readFile(entry);
  } catch (error) {
    if (error?.unreadable) throw error;
    const recovered = recoverFromLegacySync(entry, part);
    if (recovered === null) throw error;
    return recovered;
  }
};
const readShellRawOf = recovering(readShellFileOf, 'shell');
const readTranscriptRawOf = recovering(readTranscriptFileOf, 'transcript');
const readShellRawOfSync = recoveringSync(readShellFileOfSync, 'shell');
const readTranscriptRawOfSync = recoveringSync(readTranscriptFileOfSync, 'transcript');

// A reader can take the manifest just before a writer commits a newer
// version of the thread and removes the old files. Retry through the current
// manifest instead of surfacing that transient ENOENT.
const withCurrentEntry = async (entry, read) => {
  try {
    return await read(entry);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    const current = await ensureManifest();
    const replacement = entriesById(current).get(entry.id);
    if (!replacement || replacement.hash === entry.hash) throw error;
    return read(replacement);
  }
};

const readThreadRawOf = async (entry) => {
  const [shellRaw, transcriptRaw] = await Promise.all([readShellRawOf(entry), readTranscriptRawOf(entry)]);
  return joinThreadRaw(shellRaw, transcriptRaw);
};

// The verified JSON of one whole thread, as the current manifest names it.
const readEntryRaw = (entry) => withCurrentEntry(entry, readThreadRawOf);
const readEntry = async (entry) => hydrateThreadBlobs(assertThread(JSON.parse(await readEntryRaw(entry))));
const readEntryTranscript = async (entry) => JSON.parse(await withCurrentEntry(entry, readTranscriptRawOf));
const readEntryShell = async (entry) => JSON.parse(await withCurrentEntry(entry, readShellRawOf));

// Reads entries in order with several files in flight. `accept` sees each
// result in order and returns false to stop; reads started past that point
// are discarded.
const readRawInOrder = async (entries, accept = () => true) => {
  const raws = [];
  const inFlight = [];
  let next = 0;
  const fill = () => {
    while (inFlight.length < READ_CONCURRENCY && next < entries.length) {
      inFlight.push(readEntryRaw(entries[next]));
      next += 1;
    }
  };
  fill();
  try {
    while (inFlight.length > 0) {
      const raw = await inFlight.shift();
      if (!accept(raw, raws.length)) break;
      raws.push(raw);
      fill();
    }
  } finally {
    for (const pending of inFlight) pending.catch(() => {});
  }
  return raws;
};

// Runs `task` over `items` with `limit` in flight; results in input order.
const mapConcurrent = async (items, limit, task) => {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await task(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

// ---------------------------------------------------------------------------
// Migrations. Both build the version 3 files first and commit the manifest
// last, so an interruption at any point leaves the previous format intact
// (or the migration done); running again picks up from there.

// A thread that couldn't be read keeps its entry (and its version 2 file, for
// recovery): readers report it as unreadable, and it can still be renamed,
// pinned or deleted.
const fallbackShell = (entry) => ({
  id: entry.id,
  projectId: entry.projectId ?? '',
  title: entry.title || 'Untitled',
  status: entry.status === 'running' ? 'idle' : entry.status ?? 'idle',
  modelId: entry.modelId ?? '',
  accessMode: 'read-only',
  createdAt: entry.createdAt ?? new Date(0).toISOString(),
  ...(entry.parentThreadId ? { parentThreadId: entry.parentThreadId } : {}),
  ...(entry.pinnedAt ? { pinnedAt: entry.pinnedAt } : {}),
});
const unreadableEntry = (legacy) => {
  const shell = legacy.shell && typeof legacy.shell === 'object' ? { ...legacy.shell, id: legacy.id } : fallbackShell(legacy);
  return entryFor({
    shell,
    summary: legacy.summary ?? summarizeThreadMessages([]),
    shellHash: null,
    transcriptHash: null,
    unreadableFile: legacyThreadFileName(legacy.id, legacy.hash),
  });
};

// Version 2 → 3: split each combined file into a shell and a transcript file
// (writing its search text while it is open), then commit a version 3
// manifest. Old files go in the sweep that follows.
// A migrated entry remembers its thread's version 2 hash twice, for two
// different lifetimes:
// - `syncHash`: the hash workspace sync had uploaded the thread under, so an
//   unchanged thread isn't uploaded again. Any save of the thread drops it.
// - `legacyHash`: the version 2 file the thread can be recovered from while
//   its transcript is still the one the migration wrote (shell-only saves
//   keep it; a transcript save drops it). Retirement verifies that
//   transcript before removing the file.
const migratedEntry = (entry, legacyHash, { recoverable = true } = {}) => ({
  ...entry,
  syncHash: legacyHash,
  ...(recoverable ? { legacyHash } : {}),
});

let migration = null;
// Set by a launch that migrated: it leaves the version 2 files for a later
// launch's sweep, so they outlive the first commit of the new format.
let migratedThisLaunch = false;
const migrateFromV2 = (legacy) => {
  // A caller that read the version 2 manifest just before another finished
  // migrating it gets the result, not a second migration.
  try {
    const current = readManifestFileSync();
    if (current.version === MANIFEST_VERSION) return Promise.resolve(current);
  } catch {}
  migration ??= (async () => {
    const directory = getThreadsDirectoryPath();
    const entries = await mapConcurrent(legacy.entries, READ_CONCURRENCY, async (old) => {
      let thread;
      try {
        thread = assertThread(
          JSON.parse(
            checkedRaw(old.hash, old.id, await fs.readFile(inDirectory(legacyThreadFileName(old.id, old.hash)), 'utf8'))
          )
        );
        if (thread.id !== old.id) throw new Error(`Stored Orion thread ${old.id} holds another thread.`);
      } catch (error) {
        console.warn(`Could not read Orion thread ${old.id} while upgrading thread storage`, error);
        return unreadableEntry(old);
      }
      const split = splitThread(thread, directory);
      if (split.blobsToWrite?.size) {
        for (const [hash, html] of split.blobsToWrite) await writeBlobFile(hash, html, directory);
      }
      for (const file of split.files) await writeAtomic(file.path, file.raw, file.suffix.replace('.tmp', '.migrate.tmp'));
      const searchPath = inDirectory(searchFileName(old.id, split.entry.transcriptHash), directory);
      if (!existsSync(searchPath)) {
        await writeAtomic(
          searchPath,
          formatSearchFile(searchTextOf(split.transcript), excerptTextOf(split.transcript)),
          'search.migrate.tmp'
        ).catch(() => {});
      }
      return migratedEntry(split.entry, old.hash);
    });
    // Commit synchronously, and only over the version 2 manifest this read:
    // the quit-time path may have migrated (and saved) meanwhile.
    const current = readManifestFileSync();
    if (current.version !== LEGACY_MANIFEST_VERSION || current.revision !== legacy.revision) return current;
    const migrated = { version: MANIFEST_VERSION, revision: (legacy.revision ?? 0) + 1, entries };
    writeManifestSync(migrated, null, 'manifest.migrate.tmp', directory, { durable: true });
    migratedThisLaunch = true;
    return migrated;
  })().finally(() => {
    migration = null;
  });
  return migration;
};

const migrateFromV2Sync = (legacy) => {
  const directory = getThreadsDirectoryPath();
  const entries = legacy.entries.map((old) => {
    let thread;
    try {
      thread = assertThread(
        JSON.parse(checkedRaw(old.hash, old.id, readFileSync(inDirectory(legacyThreadFileName(old.id, old.hash)), 'utf8')))
      );
      if (thread.id !== old.id) throw new Error(`Stored Orion thread ${old.id} holds another thread.`);
    } catch (error) {
      console.warn(`Could not read Orion thread ${old.id} while upgrading thread storage`, error);
      return unreadableEntry(old);
    }
    const split = splitThread(thread, directory);
    if (split.blobsToWrite?.size) {
      for (const [hash, html] of split.blobsToWrite) writeBlobFileSync(hash, html, directory);
    }
    for (const file of split.files) writeAtomicSync(file.path, file.raw, file.suffix.replace('.tmp', '.migrate-sync.tmp'));
    return migratedEntry(split.entry, old.hash);
  });
  const migrated = { version: MANIFEST_VERSION, revision: (legacy.revision ?? 0) + 1, entries };
  writeManifestSync(migrated, null, 'manifest.migrate-sync.tmp', directory, { durable: true });
  migratedThisLaunch = true;
  return migrated;
};

// Version 1 (one orion-threads.json) → 3, built in a staging directory that
// becomes the threads directory in one rename.
const legacyThreads = (value) => {
  const parsed = JSON.parse(value);
  if (!Array.isArray(parsed?.threads)) throw new Error('Legacy transcript file does not contain a threads array.');
  const ids = new Set();
  return parsed.threads.map((candidate) => {
    const thread = assertThread(candidate);
    if (ids.has(thread.id)) throw new Error('Legacy transcript file contains duplicate thread ids.');
    ids.add(thread.id);
    return thread;
  });
};

const archiveLegacyFile = (rename) => {
  try {
    rename(getThreadsFilePath(), backupPath());
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'EEXIST') {
      console.warn('Could not archive legacy Orion threads file', error);
    }
  }
};

let legacyMigration = null;
const migrateLegacy = () => {
  try {
    const current = readManifestFileSync();
    if (current.version === MANIFEST_VERSION) return Promise.resolve(current);
  } catch {}
  legacyMigration ??= (async () => {
    let value;
    try {
      value = await fs.readFile(getThreadsFilePath(), 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    const threads = legacyThreads(value);
    const directory = getThreadsDirectoryPath();
    const staging = `${directory}.migrating-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    await fs.mkdir(staging, { recursive: false });
    try {
      const entries = [];
      for (const thread of threads) {
        const split = splitThread(thread, staging);
        if (split.blobsToWrite?.size) {
          for (const [hash, html] of split.blobsToWrite) await writeBlobFile(hash, html, staging);
        }
        for (const file of split.files) await fs.writeFile(file.path, file.raw, 'utf8');
        entries.push(migratedEntry(split.entry, sha256(JSON.stringify(thread)), { recoverable: false }));
      }
      const manifest = { version: MANIFEST_VERSION, revision: 1, entries };
      await writeManifest(manifest, null, staging);
      await fs.rename(staging, directory);
      manifestCache = null;
      try {
        await fs.rename(getThreadsFilePath(), backupPath());
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'EEXIST') {
          console.warn('Could not archive legacy Orion threads file', error);
        }
      }
      return manifest;
    } catch (error) {
      await fs.rm(staging, { recursive: true, force: true });
      throw error;
    }
  })().finally(() => {
    legacyMigration = null;
  });
  return legacyMigration;
};

const migrateLegacySync = () => {
  if (!existsSync(getThreadsFilePath())) return null;
  const threads = legacyThreads(readFileSync(getThreadsFilePath(), 'utf8'));
  const directory = getThreadsDirectoryPath();
  const staging = `${directory}.migrating-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  mkdirSync(staging, { recursive: false });
  try {
    const entries = [];
    for (const thread of threads) {
      const split = splitThread(thread, staging);
      if (split.blobsToWrite?.size) {
        for (const [hash, html] of split.blobsToWrite) writeBlobFileSync(hash, html, staging);
      }
      for (const file of split.files) writeFileSync(file.path, file.raw, 'utf8');
      entries.push(migratedEntry(split.entry, sha256(JSON.stringify(thread)), { recoverable: false }));
    }
    const manifest = { version: MANIFEST_VERSION, revision: 1, entries };
    writeManifestSync(manifest, null, 'manifest.sync.tmp', staging);
    renameSync(staging, directory);
    manifestCache = null;
    archiveLegacyFile(renameSync);
    return manifest;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
};

// Once per process, deferred off the startup hot path: remove files no
// manifest entry names — version 2 thread files and their search files after
// migration, files an interrupted migration or save left behind, versions
// whose cleanup didn't run. Runs asynchronously with `fs.promises` inside
// `serialized()` so it never blocks startup and never races a patch write.
// Temporary files of writes in flight are left alone.
let swept = false;
let sweepScheduled = false;
let sweepTimer = null;
const UNREFERENCED_SWEEP_DELAY_MS = 15_000;
const THREAD_FILE =
  /^(?:[A-Za-z0-9_-]+\.[0-9a-f]{64}\.(?:shell\.json|transcript\.json|(?:v[23]\.)?search|json|json\.search)|manifest\.[0-9a-f]{2}\.[0-9a-f]{64}\.json)$/;
// Files this young may belong to a save that has written them but not yet
// committed the manifest that names them; a later launch sweeps them if
// they really are leftovers.
const SWEEP_MIN_AGE_MS = 10 * 60 * 1000;
const LEGACY_THREAD_FILE = /^[A-Za-z0-9_-]+\.[0-9a-f]{64}\.(?:json|json\.search)$/;
// `<file>.<pid>.[<rand>.]<kind>.tmp`: a write that never got renamed into place
// (a crash, a full disk). Swept once old enough to belong to no live write.
const TEMP_FILE = /\.\d+\.(?:[0-9a-f]+\.)?[a-z.-]*tmp$/;
// The files a manifest names, for the sweep: the current one's and the
// previous root's (still the fallback).
const keptFilesAsync = async (manifest, directory) => {
  const keep = new Set([MANIFEST_FILE, PREVIOUS_MANIFEST_FILE, ...liveFiles(manifest)]);
  const keepBlobs = new Set(blobsInManifest(manifest));
  try {
    const prev = await readPreviousManifest(directory);
    for (const name of liveFiles(prev)) keep.add(name);
    for (const hash of blobsInManifest(prev)) keepBlobs.add(hash);
  } catch {}
  return { keep, keepBlobs };
};

// The single file threads lived in before this storage, kept for a month after
// the switch. Its last write can be much older than that, so its age counts
// from the rename that archived it (ctime).
const LEGACY_BACKUP_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const removeOldLegacyBackup = async (now) => {
  try {
    if (now - (await fs.stat(backupPath())).ctimeMs > LEGACY_BACKUP_KEEP_MS) await fs.rm(backupPath(), { force: true });
  } catch {}
};

const LEGACY_SEARCH_FILE = /^[A-Za-z0-9_-]+\.[0-9a-f]{64}\.(?:json|v2)\.search$/;

const runUnreferencedSweepAsync = async () => {
  if (swept) return;
  let manifest;
  try {
    manifest = await readManifestFile();
  } catch {
    return;
  }
  if (!manifest || manifest.version !== MANIFEST_VERSION) return;
  swept = true;
  const directory = getThreadsDirectoryPath();
  const sweepStartedAt = Date.now();
  const { keep, keepBlobs } = await keptFilesAsync(manifest, directory);
  // Damaged roots kept for recovery by hand (for a week): every file of the
  // threads one names is kept with it; one that can't be read keeps all.
  const protectedIds = new Set();
  let protectAll = false;
  let names;
  try {
    names = await fs.readdir(directory);
  } catch {
    return;
  }
  for (const name of names) {
    const damaged = DAMAGED_MANIFEST_FILE.exec(name);
    if (!damaged) continue;
    if (sweepStartedAt - Number(damaged[1]) > DAMAGED_KEEP_MS) {
      await fs.rm(path.join(directory, name), { force: true }).catch(() => {});
      continue;
    }
    try {
      const order = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'))?.order;
      if (!Array.isArray(order)) throw new Error('No order.');
      for (const id of order) if (typeof id === 'string') protectedIds.add(encodeId(id));
    } catch {
      protectAll = true;
    }
  }
  let legacyThreadFiles = 0;
  for (const name of names) {
    if (keep.has(name)) continue;
    if (!TEMP_FILE.test(name) && (protectAll || protectedIds.has(name.slice(0, name.indexOf('.'))))) {
      if (LEGACY_THREAD_FILE.test(name) && !LEGACY_SEARCH_FILE.test(name)) legacyThreadFiles += 1;
      continue;
    }
    const temp = TEMP_FILE.test(name);
    if (!temp && !THREAD_FILE.test(name)) continue;
    // Version 2 thread files go only through retireLegacyThreadFiles, which
    // first verifies the new files (their search files are disposable).
    if (!temp && LEGACY_THREAD_FILE.test(name) && !LEGACY_SEARCH_FILE.test(name)) {
      legacyThreadFiles += 1;
      continue;
    }
    try {
      const filePath = path.join(directory, name);
      // Files this young may belong to a write still in flight.
      if (!LEGACY_SEARCH_FILE.test(name) && sweepStartedAt - (await fs.stat(filePath)).mtimeMs < SWEEP_MIN_AGE_MS) {
        continue;
      }
      await fs.unlink(filePath).catch(() => {});
    } catch {}
  }
  // Sweep unreferenced content-addressed HTML blobs (unless a damaged manifest
  // is still under the 7-day protection window, in which case keep blobs intact).
  for (const [dirKey, touchedAt] of recentLiveBlobs) {
    if (sweepStartedAt - touchedAt >= SWEEP_MIN_AGE_MS) recentLiveBlobs.delete(dirKey);
  }
  if (!protectAll && protectedIds.size === 0) {
    const bDir = blobsDirectory(directory);
    let blobNames = null;
    try {
      blobNames = await fs.readdir(bDir);
    } catch {}
    if (Array.isArray(blobNames)) {
      for (const name of blobNames) {
        const temp = TEMP_FILE.test(name);
        const match = temp ? null : BLOB_FILE_RE.exec(name);
        if (!temp && !match) continue;
        if (match && keepBlobs.has(match[1])) continue;
        const dirKey = match ? `${directory}\u0000${match[1]}` : null;
        if (dirKey && isRecentLiveBlob(dirKey, sweepStartedAt)) continue;
        try {
          const filePath = path.join(bDir, name);
          if (sweepStartedAt - (await fs.stat(filePath)).mtimeMs < SWEEP_MIN_AGE_MS) continue;
          await fs.unlink(filePath).catch(() => {});
          if (dirKey) {
            knownBlobs.delete(dirKey);
            damagedBlobs.delete(dirKey);
          }
        } catch {}
      }
    }
  }
  // Only while the current storage is whole: a damaged index may still need it.
  if (!protectAll && protectedIds.size === 0 && !migratedThisLaunch) await removeOldLegacyBackup(sweepStartedAt);
  if (legacyThreadFiles > 0 && !migratedThisLaunch) scheduleLegacyRetirement();
};

const scheduleUnreferencedSweep = (readManifest) => {
  if (swept || sweepScheduled || readManifest?.version !== MANIFEST_VERSION) return;
  sweepScheduled = true;
  sweepTimer = setTimeout(() => {
    sweepTimer = null;
    void serialized(() => runUnreferencedSweepAsync());
  }, UNREFERENCED_SWEEP_DELAY_MS);
  sweepTimer.unref?.();
};

/** Runs the deferred unreferenced-file sweep immediately (for tests / explicit cleanup). */
export const sweepUnreferencedFilesNow = () => {
  if (sweepTimer) {
    clearTimeout(sweepTimer);
    sweepTimer = null;
  }
  sweepScheduled = true;
  return serialized(() => runUnreferencedSweepAsync());
};

// ---------------------------------------------------------------------------
// Retiring version 2 files. They stay through the launch that migrated, then
// go one at a time in the background once the thread's new files verify
// (content hashes, not sizes): a damaged new file is rewritten from the old
// one first, and the old one kept until a later launch verifies it. Version 2
// files of threads that changed or were deleted since are outdated copies.
const LEGACY_RETIRE_DELAY_MS = 30_000;
const LEGACY_RETIRE_CONCURRENCY = 2;
let legacyRetirement = null;
const scheduleLegacyRetirement = () => {
  if (legacyRetirement) return;
  legacyRetirement = setTimeout(() => {
    void retireLegacyThreadFiles().catch((error) => console.warn('Could not retire version 2 Orion thread files', error));
  }, LEGACY_RETIRE_DELAY_MS);
  legacyRetirement.unref?.();
};

const legacyFileParts = (name) => {
  const match = /^([A-Za-z0-9_-]+)\.([0-9a-f]{64})\.json$/.exec(name);
  if (!match) return null;
  try {
    return { id: Buffer.from(match[1], 'base64url').toString('utf8'), hash: match[2] };
  } catch {
    return null;
  }
};

/** Remove the version 2 thread files whose new copies verify. Returns how many went. */
export const retireLegacyThreadFiles = async () => {
  if (migratedThisLaunch) return 0;
  const manifest = await ensureManifest();
  if (manifest?.version !== MANIFEST_VERSION) return 0;
  const directory = getThreadsDirectoryPath();
  const names = (await fs.readdir(directory)).filter((name) => legacyFileParts(name));
  // The previous root (the recovery fallback) may still point at a v2 file
  // the current entry no longer does: keep it until that root moves on.
  const previousPointers = new Set();
  try {
    for (const entry of readPreviousManifestSync(directory).entries) {
      if (entry.legacyHash) previousPointers.add(legacyThreadFileName(entry.id, entry.legacyHash));
    }
  } catch {}
  let retired = 0;
  await mapConcurrent(names, LEGACY_RETIRE_CONCURRENCY, async (name) => {
    const { id, hash } = legacyFileParts(name);
    const current = entriesById(await ensureManifest()).get(id);
    if (current?.unreadableFile === name) return;
    if (previousPointers.has(name) && current?.legacyHash !== hash) return;
    // The current entry still takes its transcript (and, until its first
    // save, its shell) from the migration: verify those files before this
    // copy goes. Shell-only saves keep the pointer, so a renamed or pinned
    // thread whose transcript never reached the disk keeps its copy.
    if (current && current.legacyHash === hash) {
      let damaged = false;
      try {
        await readTranscriptFileOf(current);
      } catch {
        damaged = true;
        await recoverFromLegacy(current, 'transcript');
      }
      if (!damaged && Array.isArray(current.blobs) && current.blobs.length > 0) {
        for (const blobHash of current.blobs) {
          if ((await readThreadBlob(blobHash)) === null) {
            damaged = true;
            await recoverFromLegacy(current, 'transcript');
            break;
          }
        }
      }
      if (current.syncHash === hash) {
        try {
          await readShellFileOf(current);
        } catch {
          damaged = true;
          await recoverFromLegacy(current, 'shell');
        }
      }
      // Keep it until a later run verifies the rewritten files.
      if (damaged) return;
    }
    await fs.rm(path.join(directory, name), { force: true });
    retired += 1;
  });
  return retired;
};

const hasRecoverableManifestState = (directory) =>
  existsSync(previousManifestPath(directory)) || threadFilesOnDisk(directory).size > 0;

// Synchronously remove an empty (or stale-temp-only) threads directory before
// running legacy v1 migration. Uses non-recursive `rmdirSync` so if a
// concurrent writer creates a manifest or thread file in the meantime, removal
// fails safely with ENOTEMPTY and never deletes live data.
const removeEmptyDisposableThreadsDirSync = (directory) => {
  let names;
  try {
    names = readdirSync(directory);
  } catch (error) {
    return error?.code === 'ENOENT';
  }
  if (!names.every((name) => TEMP_FILE.test(name))) return false;
  for (const name of names) {
    try {
      rmSync(path.join(directory, name), { force: true });
    } catch {}
  }
  try {
    rmdirSync(directory);
    return true;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
};

const ensureManifest = async ({ create = false } = {}) => {
  let manifest = null;
  try {
    manifest = await readManifestFile();
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (manifest?.version === LEGACY_MANIFEST_VERSION) manifest = await migrateFromV2(manifest);
  if (manifest) {
    scheduleUnreferencedSweep(manifest);
    return manifest;
  }
  // A threads directory without its commit-point manifest is an interrupted
  // or damaged write. Rebuild the manifest when recoverable state exists on
  // disk; if the directory is empty (e.g. a crash right after mkdir before any
  // commit), avoid committing an empty manifest on read so legacy migration
  // and pre-split store hydration stay intact.
  const directory = getThreadsDirectoryPath();
  if (existsSync(directory)) {
    if (initializingStorage) return create ? emptyManifest() : null;
    try {
      manifest = readManifestFileSync();
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      if (hasRecoverableManifestState(directory)) {
        manifest = recoverManifestSync(directory, new Error('manifest.json is missing'));
      }
    }
    if (manifest) {
      if (manifest.version === LEGACY_MANIFEST_VERSION) manifest = await migrateFromV2(manifest);
      scheduleUnreferencedSweep(manifest);
      return manifest;
    }
    if (existsSync(getThreadsFilePath()) && removeEmptyDisposableThreadsDirSync(directory)) {
      const migrated = await migrateLegacy();
      if (migrated) return migrated;
    }
    if (!create) return null;
    initializingStorage = true;
    await fs.mkdir(directory, { recursive: true });
    return emptyManifest();
  }
  const migrated = await migrateLegacy();
  if (migrated) return migrated;
  if (!create) return null;
  initializingStorage = true;
  await fs.mkdir(directory, { recursive: true });
  return emptyManifest();
};

const ensureManifestSync = ({ create = false } = {}) => {
  let manifest = null;
  try {
    manifest = readManifestFileSync();
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (manifest?.version === LEGACY_MANIFEST_VERSION) manifest = migrateFromV2Sync(manifest);
  if (manifest) {
    scheduleUnreferencedSweep(manifest);
    return manifest;
  }
  const directory = getThreadsDirectoryPath();
  if (existsSync(directory)) {
    if (initializingStorage) return create ? emptyManifest() : null;
    if (hasRecoverableManifestState(directory)) {
      manifest = recoverManifestSync(directory, new Error('manifest.json is missing'));
      scheduleUnreferencedSweep(manifest);
      return manifest;
    }
    if (existsSync(getThreadsFilePath()) && removeEmptyDisposableThreadsDirSync(directory)) {
      const migrated = migrateLegacySync();
      if (migrated) return migrated;
    }
    if (!create) return null;
    initializingStorage = true;
    mkdirSync(directory, { recursive: true });
    return emptyManifest();
  }
  const migrated = migrateLegacySync();
  if (migrated) return migrated;
  if (!create) return null;
  initializingStorage = true;
  mkdirSync(directory, { recursive: true });
  return emptyManifest();
};

// ---------------------------------------------------------------------------
// Patches.

const withoutSummary = (thread) => {
  if (!('summary' in thread)) return thread;
  const { summary: _summary, ...rest } = thread;
  return rest;
};

const lastById = (threads) => [...new Map(threads.map((thread) => [thread.id, thread])).values()];

// A patch carries full upserts (a thread with its transcript), shell-only
// upserts (`shells`: every field but the transcript — the stored transcript
// is kept, and isn't even read), deletes, and optionally the full order.
const normalizePatch = (patch) => {
  if (!patch || typeof patch !== 'object' || patch.version !== PATCH_VERSION) {
    throw new Error('Invalid Orion threads patch.');
  }
  const upserts = lastById((Array.isArray(patch.upserts) ? patch.upserts : []).map(assertThread).map(withoutSummary));
  const upsertIds = new Set(upserts.map((thread) => thread.id));
  const shells = lastById((Array.isArray(patch.shells) ? patch.shells : []).map(assertThread).map(withoutSummary))
    // A full upsert of the same thread already carries every field.
    .filter((shell) => !upsertIds.has(shell.id));
  const writtenIds = new Set([...upsertIds, ...shells.map((shell) => shell.id)]);
  const deletes = Array.isArray(patch.deletes)
    ? patch.deletes.filter((id) => typeof id === 'string' && id)
    : [];
  const order = Array.isArray(patch.order)
    ? patch.order.filter((id) => typeof id === 'string' && id)
    : null;
  return { upserts, shells, deletes: deletes.filter((id) => !writtenIds.has(id)), order };
};

const nextManifest = (manifest, normalized, metadata) => {
  const byId = new Map(entriesById(manifest));
  for (const id of normalized.deletes) byId.delete(id);
  for (const entry of metadata) byId.set(entry.id, entry);
  const ordered = [];
  const included = new Set();
  for (const id of normalized.order ?? manifest.entries.map((entry) => entry.id)) {
    const entry = byId.get(id);
    if (entry && !included.has(id)) {
      ordered.push(entry);
      included.add(id);
    }
  }
  for (const [id, entry] of byId) {
    if (!included.has(id)) ordered.push(entry);
  }
  const updated = { version: MANIFEST_VERSION, revision: (manifest.revision ?? 0) + 1, entries: ordered };
  manifestEntryIndex.set(updated, byId);
  return updated;
};

// The files a manifest entry names.
const entryFiles = (entry) => [
  ...(entry.shellHash ? [shellFileName(entry.id, entry.shellHash)] : []),
  ...(entry.transcriptHash
    ? [transcriptFileName(entry.id, entry.transcriptHash), searchFileName(entry.id, entry.transcriptHash)]
    : []),
  ...(entry.unreadableFile ? [entry.unreadableFile] : []),
];

// Async patch writes and version cleanups run one at a time: a shell that
// goes back to an earlier version (pin, then unpin) rewrites a file that a
// cleanup may be about to remove, and must not lose it between its write and
// its manifest commit. (Synchronous writes can't interleave with either.)
let storageChain = Promise.resolve();
const serialized = (task) => {
  const run = storageChain.then(task, task);
  storageChain = run.catch(() => {});
  return run;
};

// Full-corpus file set (used only by the one-time background sweep).
const liveFiles = (manifest) => new Set([...manifest.entries.flatMap(entryFiles), ...manifestFileNames(manifest)]);

// Incremental diff of files retired when `previous` is replaced by `updated`
// for the given `touchedIds`: O(|touchedIds| + MANIFEST_SHARDS) instead of
// scanning every thread in the manifest.
const computeRetiredCandidates = (previous, updated, touchedIds) => {
  const candidates = [];
  const prevIndex = entriesById(previous);
  const nextIndex = entriesById(updated);
  for (const id of touchedIds) {
    const oldEntry = prevIndex.get(id);
    if (!oldEntry) continue;
    const newEntry = nextIndex.get(id);
    if (oldEntry.shellHash && oldEntry.shellHash !== newEntry?.shellHash) {
      candidates.push({
        kind: 'shell',
        id,
        hash: oldEntry.shellHash,
        name: shellFileName(id, oldEntry.shellHash),
      });
    }
    if (oldEntry.transcriptHash && oldEntry.transcriptHash !== newEntry?.transcriptHash) {
      candidates.push({
        kind: 'transcript',
        id,
        hash: oldEntry.transcriptHash,
        name: transcriptFileName(id, oldEntry.transcriptHash),
      });
      candidates.push({
        kind: 'transcript',
        id,
        hash: oldEntry.transcriptHash,
        name: searchFileName(id, oldEntry.transcriptHash),
      });
    }
    if (oldEntry.unreadableFile && oldEntry.unreadableFile !== newEntry?.unreadableFile) {
      candidates.push({
        kind: 'unreadable',
        id,
        file: oldEntry.unreadableFile,
        name: oldEntry.unreadableFile,
      });
    }
    if (Array.isArray(oldEntry.blobs) && oldEntry.blobs.length > 0) {
      const nextBlobs = Array.isArray(newEntry?.blobs) ? new Set(newEntry.blobs) : null;
      for (const hash of oldEntry.blobs) {
        if (!nextBlobs?.has(hash)) {
          candidates.push({
            kind: 'blob',
            hash,
            name: blobRelativeName(hash),
          });
        }
      }
    }
  }
  const prevShards = manifestShards.get(previous);
  const nextShards = manifestShards.get(updated);
  if (prevShards) {
    for (const [key, oldShard] of prevShards) {
      if (nextShards?.get(key)?.hash !== oldShard.hash) {
        candidates.push({
          kind: 'shard',
          key,
          hash: oldShard.hash,
          name: shardFileName(key, oldShard.hash),
        });
      }
    }
  }
  return candidates;
};

const isCandidateLiveIn = (candidate, manifest) => {
  if (!manifest) return false;
  if (candidate.kind === 'shard') {
    return manifestShards.get(manifest)?.get(candidate.key)?.hash === candidate.hash;
  }
  if (candidate.kind === 'blob') {
    return blobsInManifest(manifest).has(candidate.hash);
  }
  const entry = entriesById(manifest).get(candidate.id);
  if (!entry) return false;
  if (candidate.kind === 'shell') return entry.shellHash === candidate.hash;
  if (candidate.kind === 'transcript') return entry.transcriptHash === candidate.hash;
  if (candidate.kind === 'unreadable') return entry.unreadableFile === candidate.file;
  return false;
};

// The manifest each commit replaced: the previous root names it, so its
// retired files stay until the commit after next.
let retainedPrevious = null; // { manifest, candidates }
const scheduleVersionCleanup = (previous, updated, touchedIds) => {
  const older = retainedPrevious;
  const nextCandidates = computeRetiredCandidates(previous, updated, touchedIds);
  retainedPrevious = { manifest: previous, candidates: nextCandidates };
  if (!older || older.candidates.length === 0) return;
  const retired = older.candidates.filter(
    (candidate) => !isCandidateLiveIn(candidate, previous) && !isCandidateLiveIn(candidate, updated)
  );
  if (retired.length === 0) return;
  const timer = setTimeout(() => {
    void serialized(async () => {
      try {
        const latest = await ensureManifest();
        const prevManifest = retainedPrevious?.manifest ?? null;
        const directory = getThreadsDirectoryPath();
        for (const candidate of retired) {
          if (candidate.kind === 'blob' && isRecentLiveBlob(`${directory}\u0000${candidate.hash}`)) continue;
          if (!isCandidateLiveIn(candidate, latest) && !isCandidateLiveIn(candidate, prevManifest)) {
            await fs.unlink(inDirectory(candidate.name, directory)).catch(() => {});
            if (candidate.kind === 'blob') {
              const dirKey = `${directory}\u0000${candidate.hash}`;
              knownBlobs.delete(dirKey);
              damagedBlobs.delete(dirKey);
            }
          }
        }
      } catch {}
    });
  }, 1000);
  timer.unref?.();
};

// Commit `updated` (computed from `previous`): keep the root being replaced
// as the fallback, then write the new shards and root.
const keepRootAsPrevious = () => {
  const linkPath = `${previousManifestPath()}.${process.pid}.link.tmp`;
  try {
    rmSync(linkPath, { force: true });
    try {
      linkSync(manifestPath(), linkPath);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      // Preserve the original root's mtime on the copy fallback so
      // recoverManifestSync's `shell.mtimeMs > previousTime` invariant still
      // detects threads written after the previous root.
      const sourceStat = statSync(manifestPath());
      copyFileSync(manifestPath(), linkPath);
      try {
        utimesSync(linkPath, sourceStat.atime, sourceStat.mtime);
      } catch {}
    }
    renameSync(linkPath, previousManifestPath());
  } catch (error) {
    if (error?.code !== 'ENOENT') console.warn('Could not keep the previous Orion threads manifest', error);
  } finally {
    try {
      rmSync(linkPath, { force: true });
    } catch {}
  }
};
const preparePreviousLinkAsync = async (linkPath, currentManifestPath) => {
  try {
    await fs.rm(linkPath, { force: true });
    try {
      await fs.link(currentManifestPath, linkPath);
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      const sourceStat = await fs.stat(currentManifestPath);
      await fs.copyFile(currentManifestPath, linkPath);
      await fs.utimes(linkPath, sourceStat.atime, sourceStat.mtime).catch(() => {});
    }
    return true;
  } catch (error) {
    if (error?.code !== 'ENOENT') console.warn('Could not prepare the previous Orion threads manifest', error);
    await fs.rm(linkPath, { force: true }).catch(() => {});
    return false;
  }
};
const touchedIdsOf = (normalized) => {
  const ids = new Set(normalized.deletes);
  for (const thread of normalized.upserts) ids.add(thread.id);
  for (const shell of normalized.shells) ids.add(shell.id);
  return ids;
};
const commitManifestSync = (updated, previous, touchedIds) => {
  if (manifestShards.get(previous) && previous.version === MANIFEST_VERSION) keepRootAsPrevious();
  const result = writeManifestSync(updated, previous);
  initializingStorage = false;
  scheduleVersionCleanup(previous, updated, touchedIds);
  return result;
};

// Tracks the latest synchronous manifest commit while any async write is
// outstanding so `commitManifestAsync` can reinstall it if an async `fs.rename`
// overlapped a quit-time `writeThreadsPatchSync`.
let latestSyncCommit = null; // { seq, directory, manifest, shards, root }
let syncCommitSeq = 0;

// Whether `manifest` is still the committed one (a synchronous save — quit,
// window reload — may have committed since it was read).
const isCommittedManifestAsync = async (manifest) => {
  try {
    return (await readManifestFile()) === manifest;
  } catch (error) {
    if (error?.code === 'ENOENT') return manifest.entries.length === 0 && !manifestShards.has(manifest);
    throw error;
  }
};

// Stages all changed manifest shards, the new root temp file, and the
// previous-root hardlink asynchronously via fs.promises so normal 5s saves
// do not run synchronous filesystem calls on the main event loop. If a
// concurrent synchronous quit-time commit overlaps the final async rename,
// `latestSyncCommit` is atomically reinstalled before rebasing.
const commitManifestAsync = async (updated, previous, touchedIds, pending) => {
  const directory = getThreadsDirectoryPath();
  const filePath = manifestPath(directory);
  const { shards, files, root } = manifestWrite(updated, previous);
  const tempRootPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.manifest.tmp`;
  const shouldKeepPrevious = Boolean(manifestShards.get(previous) && previous.version === MANIFEST_VERSION);
  const tempPrevPath = shouldKeepPrevious
    ? `${previousManifestPath(directory)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.link.tmp`
    : null;
  let prevPrepared = false;
  try {
    await Promise.all([
      ...files.map((file) => writeAtomic(inDirectory(file.name, directory), file.raw, 'shard.tmp')),
      fs.writeFile(tempRootPath, root, 'utf8'),
      ...(tempPrevPath
        ? [
            preparePreviousLinkAsync(tempPrevPath, filePath).then((ok) => {
              prevPrepared = ok;
            }),
          ]
        : []),
    ]);
    const stillCommitted = !pending.syncCommitted && (await isCommittedManifestAsync(previous));
    if (pending.syncCommitted || !stillCommitted) {
      await Promise.all([
        fs.rm(tempRootPath, { force: true }).catch(() => {}),
        ...(tempPrevPath ? [fs.rm(tempPrevPath, { force: true }).catch(() => {})] : []),
      ]);
      return false;
    }
    if (prevPrepared && tempPrevPath) {
      try {
        await fs.rename(tempPrevPath, previousManifestPath(directory));
      } catch (error) {
        if (error?.code !== 'ENOENT') console.warn('Could not keep the previous Orion threads manifest', error);
        await fs.rm(tempPrevPath, { force: true }).catch(() => {});
      }
      if (pending.syncCommitted) {
        await fs.rm(tempRootPath, { force: true }).catch(() => {});
        return false;
      }
    }
    await fs.rename(tempRootPath, filePath);
    if (pending.syncCommitted) {
      // A synchronous save committed while our async rename was in flight and
      // may have been overwritten by it. Reinstall the latest sync root so the
      // caller rebases onto the newer sync state.
      let installedSeq = 0;
      while (latestSyncCommit && latestSyncCommit.directory === directory && latestSyncCommit.seq > installedSeq) {
        const snap = latestSyncCommit;
        await writeAtomic(filePath, snap.root, 'manifest.tmp');
        const snapStat = await fs.stat(filePath).catch(() => null);
        if (latestSyncCommit === snap) {
          committed(
            filePath,
            snap.manifest,
            snap.shards,
            () => {
              if (!snapStat) throw new Error('Manifest vanished.');
              return snapStat;
            },
            snap.root
          );
        }
        installedSeq = snap.seq;
      }
      return false;
    }
    const stat = await fs.stat(filePath).catch(() => null);
    if (!pending.syncCommitted) {
      committed(
        filePath,
        updated,
        shards,
        () => {
          if (!stat) throw new Error('Manifest vanished.');
          return stat;
        },
        root
      );
      scheduleShellsIndexWrite(updated, manifestRootHash.get(updated), {
        delayMs: SHELLS_INDEX_SAVE_DEBOUNCE_MS,
      });
    }
    initializingStorage = false;
    scheduleVersionCleanup(previous, updated, touchedIds);
    return true;
  } catch (error) {
    await Promise.all([
      fs.rm(tempRootPath, { force: true }).catch(() => {}),
      ...(tempPrevPath ? [fs.rm(tempPrevPath, { force: true }).catch(() => {})] : []),
    ]);
    throw error;
  }
};

// The files and entry for each thread in a patch, one thread at a time.
async function* patchWrites(normalized, manifest) {
  const byId = entriesById(manifest);
  const directory = getThreadsDirectoryPath();
  for (const thread of normalized.upserts) {
    const previous = byId.get(thread.id) ?? null;
    const ext = externalizeTranscriptBlobs(transcriptOfThread(thread));
    const prepared = await prepareTranscript(ext.transcript, previous?.transcriptBytes);
    yield splitThread(thread, directory, previous, prepared, ext);
  }
  for (const shell of normalized.shells) {
    const previous = byId.get(shell.id);
    let storedShell = null;
    if (previous?.shellHash) {
      try {
        storedShell = await readEntryShell(previous);
      } catch (error) {
        console.warn(`Could not read the stored shell of Orion thread ${shell.id}`, error);
      }
    }
    yield shellOnlyEntry(shell, previous, storedShell, directory);
  }
}

function* patchWritesSync(normalized, manifest) {
  const byId = entriesById(manifest);
  const directory = getThreadsDirectoryPath();
  for (const thread of normalized.upserts) yield splitThread(thread, directory, byId.get(thread.id) ?? null);
  for (const shell of normalized.shells) {
    const previous = byId.get(shell.id);
    let storedShell = null;
    if (previous?.shellHash) {
      try {
        storedShell = JSON.parse(readShellRawOfSync(previous));
      } catch (error) {
        console.warn(`Could not read the stored shell of Orion thread ${shell.id}`, error);
      }
    }
    yield shellOnlyEntry(shell, previous, storedShell, directory);
  }
}

// A quit-time flush can finish before an older async save even gets to
// read its base manifest (e.g. queued behind cleanup). The manifest then
// already contains the newer data and a hash comparison alone cannot tell.
// Track only sync commits that overlap a queued or running async save.
const outstandingWrites = new Set();
export const writeThreadsPatch = (patch) => {
  const pending = { superseded: new Set(), syncCommitted: false };
  outstandingWrites.add(pending);
  return serialized(() => writeThreadsPatchNow(patch, pending)).finally(() => {
    outstandingWrites.delete(pending);
    if (outstandingWrites.size === 0) latestSyncCommit = null;
  });
};

const REBASE_ATTEMPTS = 5;

// A patch rebased onto a manifest committed after the one it was computed
// from. The renderer saves in order, so whatever committed meanwhile (the
// quit or reload flush) is newer state: for every thread it touched, it
// wins, and this patch's upsert, shell or delete of that thread is dropped
// (the newer commit already carries in-flight threads). The rest applies.
// The order goes too: the newer commit's order is the newer one.
const rebasePatch = (normalized, base, current) => {
  const baseIndex = entriesById(base);
  const currentIndex = entriesById(current);
  const unchanged = (id) => (baseIndex.get(id)?.hash ?? null) === (currentIndex.get(id)?.hash ?? null);
  return {
    upserts: normalized.upserts.filter((thread) => unchanged(thread.id)),
    shells: normalized.shells.filter((shell) => unchanged(shell.id)),
    deletes: normalized.deletes.filter((id) => unchanged(id)),
    order: null,
  };
};

const writeThreadsPatchNow = async (patch, pending) => {
  let normalized = normalizePatch(patch);
  for (let attempt = 1; ; attempt += 1) {
    const manifest = await ensureManifest({ create: true });
    if (pending.syncCommitted) {
      const keep = (id) => !pending.superseded.has(id);
      normalized = {
        upserts: normalized.upserts.filter((thread) => keep(thread.id)),
        shells: normalized.shells.filter((shell) => keep(shell.id)),
        deletes: normalized.deletes.filter(keep),
        order: null,
      };
      pending.syncCommitted = false;
    }
    const metadata = [];
    const directory = getThreadsDirectoryPath();
    for await (const write of patchWrites(normalized, manifest)) {
      if (write.blobsToWrite?.size) {
        for (const [hash, html] of write.blobsToWrite) await writeBlobFile(hash, html, directory);
      }
      for (const file of write.files) await writeVersionFile(file.path, file.raw, file.suffix);
      metadata.push(write.entry);
    }
    // Ensure any live-externalized blobs referenced by this patch have finished
    // landing on disk before the manifest commits pointers to them.
    if (inFlightLiveBlobWrites.size > 0) {
      await Promise.allSettled([...inFlightLiveBlobWrites.values()]);
    }
    // Only commit on top of the manifest the entries were computed from. If a
    // synchronous save committed while files or staged manifest shards were
    // written, rebase: its threads keep its (newer) state, and the rest of
    // this patch is computed again on top of it.
    if (pending.syncCommitted || !(await isCommittedManifestAsync(manifest))) {
      if (attempt >= REBASE_ATTEMPTS) throw new Error('Orion thread storage kept changing during a save.');
      normalized = rebasePatch(normalized, manifest, await readManifestFile());
      continue;
    }
    const updated = nextManifest(manifest, normalized, metadata);
    const didCommit = await commitManifestAsync(updated, manifest, touchedIdsOf(normalized), pending);
    if (!didCommit) {
      if (attempt >= REBASE_ATTEMPTS) throw new Error('Orion thread storage kept changing during a save.');
      normalized = rebasePatch(normalized, manifest, await readManifestFile());
      continue;
    }
    return updated;
  }
};

export const writeThreadsPatchSync = (patch) => {
  const normalized = normalizePatch(patch);
  const manifest = ensureManifestSync({ create: true });
  const metadata = [];
  const directory = getThreadsDirectoryPath();
  // Ensure any live-externalized HTML blobs whose async writes have not yet
  // landed are flushed synchronously before committing a manifest naming them.
  flushPendingLiveBlobsSync(directory);
  for (const write of patchWritesSync(normalized, manifest)) {
    if (write.blobsToWrite?.size) {
      for (const [hash, html] of write.blobsToWrite) writeBlobFileSync(hash, html, directory);
    }
    for (const file of write.files) writeVersionFileSync(file.path, file.raw, file.suffix.replace('.tmp', '.sync.tmp'));
    metadata.push(write.entry);
  }
  const updated = nextManifest(manifest, normalized, metadata);
  const touched = touchedIdsOf(normalized);
  const { shards, root } = commitManifestSync(updated, manifest, touched);
  const syncSeq = ++syncCommitSeq;
  latestSyncCommit = outstandingWrites.size > 0 ? { seq: syncSeq, directory, manifest: updated, shards, root } : null;
  for (const pending of outstandingWrites) {
    pending.syncCommitted = true;
    for (const id of touched) pending.superseded.add(id);
  }
  return updated;
};

// ---------------------------------------------------------------------------
// Readers.

export const readThreadsIndex = async () => (await ensureManifest()) ?? emptyManifest();

/**
 * Settles any local threads left in a running state on disk from a previous
 * app session (e.g. an app update restart or crash) before remote control or
 * the renderer reads them. On a clean startup with no interrupted threads this
 * scans only the already-loaded manifest and performs no extra disk I/O.
 */
export const reconcileInterruptedThreadsOnDisk = async (restartedAt = new Date().toISOString()) => {
  if (!manifestCache) {
    const cached = await readVerifiedStartupShellsIndex();
    if (cached && !cached.hasInterrupted) {
      scheduleUnreferencedSweep({ version: MANIFEST_VERSION });
      return [];
    }
  }
  const manifest = await ensureManifest();
  if (!manifest?.entries?.length) return [];
  const candidates = manifest.entries.filter((entry) =>
    threadNeedsRestartRecovery(entry?.shell, entry?.summary)
  );
  if (candidates.length === 0) return [];
  const upserts = [];
  for (const entry of candidates) {
    let record = null;
    try {
      record = assertThread(JSON.parse(await readEntryRaw(entry)));
    } catch (error) {
      console.warn(`Could not read interrupted Orion thread ${entry.id}`, error);
      continue;
    }
    if (!record) continue;
    const { thread, changed } = reconcileInterruptedThreadRecord(record, restartedAt);
    if (changed) upserts.push(thread);
  }
  if (upserts.length === 0) return [];
  await writeThreadsPatch({ version: 2, upserts });
  return upserts.map((thread) => thread.id);
};

export const readThreadById = async (id) => {
  const manifest = await ensureManifest();
  const entry = entriesById(manifest).get(id);
  if (!entry) return null;
  return readEntry(entry);
};

// The verified stored JSON of one whole thread, read synchronously: the
// renderer's quit-time flush uses it for changes still waiting on a
// transcript load. Null when the thread isn't stored.
export const readThreadRawSync = (id) => {
  const manifest = ensureManifestSync();
  const entry = entriesById(manifest).get(id);
  if (!entry) return null;
  return joinThreadRaw(readShellRawOfSync(entry), readTranscriptRawOfSync(entry));
};

// The version of a thread workspace sync uploads it under: the hash it was
// uploaded under before the storage upgrade while the thread is still at its
// migrated version, the entry's own version hash after that.
export const syncVersionOf = (entry) => entry.syncHash ?? entry.hash;

/**
 * Stored threads for workspace sync, each with the sync version of exactly
 * the stored version that was read (a save between the index and this read
 * is uploaded under its own version, never an older one). A thread that
 * can't be read is reported, not thrown, so it doesn't stop the others.
 */
export const readThreadsForSync = async (ids) => {
  const manifest = await ensureManifest();
  if (!manifest) return [];
  const available = entriesById(manifest);
  const results = [];
  for (const id of ids) {
    let entry = available.get(id);
    if (!entry) continue;
    try {
      let raw;
      try {
        raw = await readThreadRawOf(entry);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        const current = entriesById(await ensureManifest()).get(id);
        if (!current || current.hash === entry.hash) throw error;
        entry = current;
        raw = await readThreadRawOf(entry);
      }
      let thread = assertThread(JSON.parse(raw));
      if (entry.blobs?.length) {
        thread = await hydrateThreadBlobs(thread);
        raw = JSON.stringify(thread);
      }
      results.push({ thread, raw, version: syncVersionOf(entry) });
    } catch (error) {
      results.push({ id, version: syncVersionOf(entry), error: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
};

export const readThreadsByIds = async (ids) => {
  const manifest = await ensureManifest();
  if (!manifest) return [];
  const available = entriesById(manifest);
  const threads = [];
  for (const id of ids) {
    const entry = available.get(id);
    if (!entry) continue;
    threads.push(await readEntry(entry));
  }
  return threads;
};

export const readAllThreads = async () => {
  const manifest = await ensureManifest();
  if (!manifest) return null;
  const threads = [];
  for (const entry of manifest.entries) {
    threads.push(await readEntry(entry));
  }
  return threads;
};

// Startup hydration. Every thread's shell (from the manifest: no thread file
// is read), plus the whole stored threads the renderer names (its open
// panes), as JSON text assembled from the manifest and the verified file
// bytes. The renderer loads any other transcript when it needs it
// (readThreadsBatch).
export const readThreadShells = async ({ ids = [] } = {}) => {
  const wanted = new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string'));
  if (!manifestCache) {
    const cached = await readVerifiedStartupShellsIndex();
    if (cached) {
      try {
        const orderedWantedIds = wanted.size > 0
          ? cached.root.order.filter((id) => wanted.has(id))
          : [];
        let raws = [];
        if (orderedWantedIds.length > 0) {
          const directory = getThreadsDirectoryPath();
          const neededKeys = [...new Set(orderedWantedIds.map((id) => shardKeyOf(id)))];
          const entries = new Map();
          await mapConcurrent(neededKeys, READ_CONCURRENCY, async (key) => {
            const hash = cached.root.shards[key];
            if (typeof hash !== 'string' || !hash) {
              throw corrupt(new Error(`Orion threads manifest missing shard ${key}.`));
            }
            const cachedEntries = shardCache.get(hash);
            const shardEntries = cachedEntries
              ?? shardFromRaw(key, hash, await readShardFile(inDirectory(shardFileName(key, hash), directory))).entries;
            for (const entry of shardEntries) entries.set(entry.id, entry);
          });
          const wantedEntries = orderedWantedIds.map((id) => {
            const entry = entries.get(id);
            if (!entry) throw corrupt(new Error(`Orion threads manifest lists ${id} without its entry.`));
            return entry;
          });
          raws = (
            await mapConcurrent(wantedEntries, READ_CONCURRENCY, (entry) =>
              readEntryRaw(entry).catch((error) => {
                console.warn(`Could not read Orion thread ${entry.id}`, error);
                return null;
              })
            )
          ).filter((raw) => raw !== null);
        }
        shellsIndexStats.hits += 1;
        scheduleUnreferencedSweep({ version: MANIFEST_VERSION });
        return `{"version":${PATCH_VERSION},"present":true,"shells":[${cached.shellsRaw}],"threads":[${raws.join(',')}]}`;
      } catch {
        // Corrupt or missing shard referenced by root: fall back to full
        // ensureManifest() so manifest recovery runs cleanly.
        shellsIndexCache = null;
      }
    }
  }
  shellsIndexStats.misses += 1;
  const manifest = await ensureManifest();
  if (!manifest) {
    return JSON.stringify({ version: PATCH_VERSION, present: false, shells: [], threads: [] });
  }
  // A thread that can't be read here stays unloaded; the renderer retries it
  // like any other lazy load.
  const raws = (
    await mapConcurrent(manifest.entries.filter((entry) => wanted.has(entry.id)), READ_CONCURRENCY, (entry) =>
      readEntryRaw(entry).catch((error) => {
        console.warn(`Could not read Orion thread ${entry.id}`, error);
        return null;
      })
    )
  ).filter((raw) => raw !== null);
  const shellsRaw = serializeManifestShells(manifest);
  const rootHash = manifestRootHash.get(manifest);
  if (rootHash) scheduleShellsIndexWrite(manifest, rootHash, { delayMs: 0 });
  return `{"version":${PATCH_VERSION},"present":true,"shells":[${shellsRaw}],"threads":[${raws.join(',')}]}`;
};

// Stored threads by id, in responses of about `maxBytes`. `consumed` says
// how many of `ids` this response covered (ids no longer stored are skipped),
// so the caller continues from there. One thread larger than the budget is
// returned alone rather than blocking the rest.
export const readThreadsBatch = async ({ ids = [], maxBytes = MAX_BATCH_BYTES } = {}) => {
  if (!Array.isArray(ids) || ids.length > MAX_BATCH_IDS) throw new Error('Invalid Orion threads batch.');
  const requestedBytes = Number.isFinite(maxBytes) ? Math.trunc(maxBytes) : MAX_BATCH_BYTES;
  const budget =
    Math.min(Math.max(requestedBytes, PAGE_ENVELOPE_BYTES * 2), MAX_BATCH_BYTES) - PAGE_ENVELOPE_BYTES;
  const manifest = await ensureManifest();
  const byId = entriesById(manifest);
  const wanted = [];
  const positions = [];
  ids.forEach((id, index) => {
    const entry = typeof id === 'string' ? byId.get(id) : undefined;
    if (!entry) return;
    wanted.push(entry);
    positions.push(index);
  });

  let bytes = 0;
  const raws = await readRawInOrder(wanted, (raw, taken) => {
    const size = Buffer.byteLength(raw, 'utf8') + (taken > 0 ? 1 : 0);
    if (taken > 0 && bytes + size > budget) return false;
    bytes += size;
    return true;
  });
  // Ids up to the last one returned are covered, including any unknown ids
  // between them; with everything returned, the whole request is.
  const consumed = raws.length === wanted.length ? ids.length : positions[raws.length];
  return `{"version":${PATCH_VERSION},"consumed":${consumed},"threads":[${raws.join(',')}]}`;
};

// ---------------------------------------------------------------------------
// Full-text search over every stored transcript, so the renderer doesn't need
// them in memory. Each transcript version has a search-text file (one
// normalized line per message); while searches keep coming the texts stay in
// memory, and they are dropped a minute after the last one.

const SEARCH_CACHE_MS = 60_000;
// Search texts kept in memory between searches, by total length, so a
// search never holds every transcript's text at once. Every search scans all
// of them in the same order, so the cache admits texts until it is full and
// then stops (no eviction): a recency policy would evict, on each scan, just
// what the next scan needs first, and hit almost nothing.
const SEARCH_CACHE_CHARS = 48 * 1024 * 1024;
const SEARCH_CONCURRENCY = 32;
const MAX_SEARCH_TOKENS = 16;
const MAX_EXCERPT_ITEMS = 100;
let searchTexts = new Map();
let searchTextsChars = 0;
let searchCacheTimer = null;

const forgetSearchText = (key) => {
  const text = searchTexts.get(key);
  if (text === undefined) return;
  searchTexts.delete(key);
  searchTextsChars -= text.length;
};
const clearSearchTexts = () => {
  searchTexts = new Map();
  searchTextsChars = 0;
};
const rememberSearchText = (key, text) => {
  if (searchTexts.has(key) || searchTextsChars + text.length > SEARCH_CACHE_CHARS) return;
  searchTexts.set(key, text);
  searchTextsChars += text.length;
};
const cachedSearchText = (key) => searchTexts.get(key);

const keepSearchTexts = () => {
  if (searchCacheTimer) clearTimeout(searchCacheTimer);
  searchCacheTimer = setTimeout(() => {
    searchCacheTimer = null;
    clearSearchTexts();
  }, SEARCH_CACHE_MS);
  searchCacheTimer.unref?.();
};

const searchKey = (entry) => `${entry.id}\u0000${entry.transcriptHash}`;

// Builds `{ searchText, excerptText }` from a raw transcript JSON string,
// offloading large (>= 256 KiB) transcripts to the transcript worker thread.
const buildSearchData = async (raw) => {
  const offThread = await indexTranscriptSearch(raw);
  if (offThread) return offThread;
  const parsed = JSON.parse(raw);
  return {
    searchText: searchTextOf(parsed),
    excerptText: excerptTextOf(parsed),
  };
};

// The search text (and optionally excerpt lines) of exactly the transcript
// version `entry` names: read from its `.v3.search` sidecar when present, or
// built from that version's transcript file (off-thread for large transcripts)
// when missing. Never reads a newer version under an older hash.
const searchDataFor = async (entry, { needExcerpts = false } = {}) => {
  if (!entry.transcriptHash) return null;
  const key = searchKey(entry);
  if (!needExcerpts) {
    const cached = cachedSearchText(key);
    if (cached !== undefined) return { searchText: cached, excerptText: null };
  }
  const filePath = inDirectory(searchFileName(entry.id, entry.transcriptHash));
  let parsed = null;
  try {
    parsed = parseSearchFile(await fs.readFile(filePath, 'utf8'));
  } catch {}
  if (!parsed) {
    try {
      const raw = await readTranscriptRawOf(entry);
      parsed = await buildSearchData(raw);
    } catch {
      return null;
    }
    await writeAtomic(filePath, formatSearchFile(parsed.searchText, parsed.excerptText), 'search.tmp').catch(() => {});
  }
  rememberSearchText(key, parsed.searchText);
  return parsed;
};

const searchTextFor = async (entry) => (await searchDataFor(entry, { needExcerpts: false }))?.searchText ?? null;

// Every stored thread's search text in turn, a few at a time: `visit` sees
// each one and nothing keeps it beyond the bounded cache. Stops early (and
// resolves false) once `cancelled()` says the scan was superseded.
const forEachSearchText = async (visit, cancelled = () => false) => {
  const manifest = await ensureManifest();
  const entries = manifest?.entries ?? [];
  const live = new Set(entries.map(searchKey));
  for (const key of [...searchTexts.keys()]) if (!live.has(key)) forgetSearchText(key);
  await mapConcurrent(entries, SEARCH_CONCURRENCY, async (entry) => {
    if (cancelled()) return;
    const text = await searchTextFor(entry);
    if (text && !cancelled()) visit(entry, text);
  });
  keepSearchTexts();
  return !cancelled();
};

// One scan at a time. A new query supersedes the scan in flight (typing
// "hello" asks for "he", "hel", "hell", "hello" in turn: only the last one
// is worth finishing); a warm-up never supersedes a query.
let scanGeneration = 0;
let scanChain = Promise.resolve();
const runScan = (visit, { supersede }) => {
  const generation = supersede ? ++scanGeneration : scanGeneration;
  const cancelled = () => generation !== scanGeneration;
  const run = scanChain.then(() => (cancelled() ? false : forEachSearchText(visit, cancelled)));
  scanChain = run.catch(() => {});
  return run;
};

const searchTokens = (tokens) =>
  Array.isArray(tokens)
    ? [...new Set(tokens.filter((token) => typeof token === 'string' && token && token.length <= 200))].slice(
        0,
        MAX_SEARCH_TOKENS
      )
    : [];

/** Build missing search texts (and fill the cache) ahead of a search, e.g. when search is about to open. */
export const warmThreadSearch = async () => {
  await runScan(() => {}, { supersede: false });
  return true;
};

/**
 * Transcript scores for the query tokens main scored (`tokens`: those within
 * the limits, in order), per thread that matched at least one, aligned with
 * `tokens` (scoreBodyToken: BODY_MATCH_WORD, BODY_MATCH_SUBSTRING or 0).
 * Null when a newer query superseded this one before it finished.
 */
export const searchThreadBodies = async ({ tokens = [] } = {}) => {
  const wanted = searchTokens(tokens);
  const results = {};
  if (wanted.length === 0) return { tokens: wanted, scores: results };
  const matches = [];
  const finished = await runScan(
    (entry, text) => {
      let any = false;
      const scores = wanted.map((token) => {
        const score = scoreBodyToken([text], token);
        if (score > 0) any = true;
        return score;
      });
      if (any) matches.push([entry.id, scores]);
    },
    { supersede: true }
  );
  if (!finished) return null;
  for (const [id, scores] of matches) results[id] = scores;
  return { tokens: wanted, scores: results };
};

/** The excerpt each listed thread shows in search results, served from `.v3.search` without parsing `.transcript.json`. */
export const searchThreadExcerpts = async ({ items = [] } = {}) => {
  const manifest = await ensureManifest();
  const byId = entriesById(manifest);
  const list = (Array.isArray(items) ? items : []).slice(0, MAX_EXCERPT_ITEMS);
  const excerpts = {};
  await mapConcurrent(list, READ_CONCURRENCY, async (item) => {
    const entry = typeof item?.id === 'string' ? byId.get(item.id) : undefined;
    if (!entry) return;
    try {
      let data = await searchDataFor(entry, { needExcerpts: true });
      if (!data) {
        const replacement = entriesById(await ensureManifest()).get(entry.id);
        if (replacement && replacement.hash !== entry.hash) {
          data = await searchDataFor(replacement, { needExcerpts: true });
        }
      }
      if (!data) return;
      excerpts[entry.id] = transcriptExcerptFromLines(
        data.excerptText.split('\n'),
        searchTokens(item.tokens),
        data.searchText.split('\n')
      );
    } catch {}
  });
  return excerpts;
};

// Only used when a save failed or hydration couldn't read the manifest.
// This file lives outside the threads directory. It never creates, removes
// or mutates a file in the protected store. Merge with an earlier session's
// recovery data even if this session started without access to its history.
const recoveryPath = () => getThreadsFilePath() + '.recovery';
const parseRecovery = (raw) => {
  const journal = JSON.parse(raw);
  if (journal?.version !== 1 || !Array.isArray(journal.records)) throw new Error('Invalid thread recovery journal.');
  for (const record of journal.records) {
    if (!Array.isArray(assertThread(record).messages)) throw new Error('Invalid thread recovery record.');
  }
  return journal.records;
};

export const saveThreadRecoverySync = (patch) => {
  const file = recoveryPath();
  if (patch === null) {
    rmSync(file, { force: true });
    return;
  }
  let prior = [];
  try {
    prior = parseRecovery(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error; // never replace an unreadable journal
  }
  const records = new Map(prior.map((thread) => [thread.id, thread]));
  for (const record of patch.upserts) {
    if (!record.remote) records.set(assertThread(record).id, record);
  }
  for (const id of patch.deletes) records.delete(id);
  if (!records.size) {
    if (prior.length) rmSync(file, { force: true });
    return;
  }
  writeFileAtomicSync(file, JSON.stringify({ version: 1, records: [...records.values()] }), { mode: 0o600, durable: true });
};

// A crash between committing a save and removing the journal must never
// duplicate that conversation. If a different version already exists, keep
// both, detaching the copy from any provider session, dispatch or subagent.
export const readThreadRecovery = async () => {
  let records;
  try {
    records = parseRecovery(await fs.readFile(recoveryPath(), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const byId = entriesById(await ensureManifest());
  // A failed attempt to save a recovered copy may have journaled that
  // copy too. Its latest local version wins over the original snapshot.
  const recovered = new Map();
  for (const record of records) {
    const existing = byId.get(record.id);
    if (!existing) {
      recovered.set(record.id, record);
      continue;
    }
    const { hash } = serializedTranscript(externalizeTranscriptBlobs(transcriptOfThread(record)).transcript);
    if (existing.transcriptHash === hash) continue;
    const id = 'recovered-' + sha256(record.id + ':' + hash);
    if (byId.has(id) || recovered.has(id)) continue;
    recovered.set(id, {
      id, projectId: record.projectId, title: 'Recovered · ' + record.title,
      status: record.status, modelId: record.modelId, accessMode: record.accessMode,
      createdAt: record.createdAt, ...transcriptOfThread(record),
    });
  }
  return [...recovered.values()];
};

export const clearThreadsStorage = async () => {
  cancelShellsIndexDebounce();
  shellsIndexGeneration += 1;
  shellsIndexCache = null;
  if (shellsIndexWritePromise) {
    await shellsIndexWritePromise.catch(() => {});
  }
  if (inFlightLiveBlobWrites.size > 0) {
    await Promise.allSettled([...inFlightLiveBlobWrites.values()]);
  }
  initializingStorage = false;
  manifestCache = null;
  shardCache = new Map();
  retainedPrevious = null;
  latestSyncCommit = null;
  damagedVersionFiles.clear();
  knownBlobs.clear();
  damagedBlobs.clear();
  pendingLiveBlobs.clear();
  pendingLiveBlobBytes = 0;
  inFlightLiveBlobWrites.clear();
  recentLiveBlobs.clear();
  if (sweepTimer) {
    clearTimeout(sweepTimer);
    sweepTimer = null;
  }
  sweepScheduled = false;
  swept = false;
  clearSearchTexts();
  await Promise.all([
    fs.rm(getThreadsDirectoryPath(), { recursive: true, force: true }),
    fs.rm(getThreadsFilePath(), { force: true }),
    fs.rm(backupPath(), { force: true }),
    fs.rm(recoveryPath(), { force: true }),
    fs.rm(shellsIndexCachePath(), { force: true }),
  ]);
};

// Tests only: forget what this process learned about the storage (the
// cached manifest, the one-time sweep), as a fresh launch would.
export const resetThreadStorageStateForTests = () => {
  cancelShellsIndexDebounce();
  shellsIndexGeneration += 1;
  shellsIndexCache = null;
  shellsIndexStats.hits = 0;
  shellsIndexStats.misses = 0;
  shellsIndexStats.writes = 0;
  migratedThisLaunch = false;
  reportedDamage = false;
  retainedPrevious = null;
  latestSyncCommit = null;
  damagedVersionFiles.clear();
  knownBlobs.clear();
  damagedBlobs.clear();
  pendingLiveBlobs.clear();
  pendingLiveBlobBytes = 0;
  inFlightLiveBlobWrites.clear();
  recentLiveBlobs.clear();
  if (legacyRetirement) clearTimeout(legacyRetirement);
  legacyRetirement = null;
  if (sweepTimer) clearTimeout(sweepTimer);
  sweepTimer = null;
  sweepScheduled = false;
  manifestCache = null;
  shardCache = new Map();
  swept = false;
  initializingStorage = false;
  clearSearchTexts();
};

/** Tests only: awaits any in-flight background writes for live-externalized blobs. */
export const waitForPendingLiveBlobsForTests = async () => {
  while (inFlightLiveBlobWrites.size > 0) {
    await Promise.allSettled([...inFlightLiveBlobWrites.values()]);
  }
};

/** Tests only: flushes any debounced startup shell index write and awaits completion. */
export const waitForPendingShellsIndexForTests = async ({ flushDebounce = false } = {}) => {
  if (flushDebounce && shellsIndexPendingFlush) {
    const flush = shellsIndexPendingFlush;
    cancelShellsIndexDebounce();
    flush();
  }
  while (shellsIndexWritePromise) {
    await shellsIndexWritePromise.catch(() => {});
  }
};

/** Tests only: inspect startup shell index cache hits/misses/writes and file path. */
export const getShellsIndexCacheStatsForTests = () => ({
  ...shellsIndexStats,
  path: shellsIndexCachePath(),
});
