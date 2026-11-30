import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ANTIGRAVITY_CONVERSATIONS_MIN_VERSION,
  getAntigravityCliVersion,
  isAntigravityVersionAtLeast,
  listAntigravityConversations,
} from './antigravity-session-files.js';
import { getCachedAntigravityAcpInfo } from './antigravity-models-probe.js';
import {
  DEFAULT_REMOTE_STORAGE_WARNING_BYTES,
  sanitizeRemoteAntigravityHealth,
} from '../remote-antigravity-health.js';

// Cached, single-flight, non-blocking Antigravity health & storage collector
// for Remote Control host status reporting.
//
// Strictly stays within the documented Antigravity boundary:
// - CLI version via `agy --version` (cached with TTL)
// - Plan tier from Durango Code's existing in-memory ACP cache (never runs
//   blocking network or ACP probes during status polling)
// - Saved-conversation disk usage (and pre-compact backup totals on `agy >= 1.5.20`)
//   via `agy conversations list --limit 1 --sort size` on `agy >= 1.5.19`, with
//   a symlink-safe metadata-only fallback scan of
//   `~/.gemini/antigravity-cli/{conversations,conversations_precompact}` for older
//   CLI versions or when backup totals are not reported by the CLI.
// - Never exposes raw paths, conversation titles, emails, or credentials.

export const DEFAULT_VERSION_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_MISSING_CLI_TTL_MS = 60 * 1000;
export const DEFAULT_STORAGE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_ERROR_BACKOFF_MS = 60 * 1000;
const MAX_SCAN_ENTRIES = 10_000;
const CONVERSATION_PRIMARY_FILE = /\.(?:db|pb)$/i;
const CONVERSATION_RELATED_FILE = /\.(?:db|db-wal|db-shm|db-journal|meta|pb)$/i;
const BACKUP_FILE_PATTERN = /\.bak(?:\.\d+)?$/i;

const verifySafeRealDir = async (baseDir, segments) => {
  let cursor = path.resolve(baseDir);
  const chain = [];
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    try {
      const stat = await fs.lstat(cursor, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return { status: 'error', reason: 'not-real-dir' };
      }
      chain.push({ dirPath: cursor, dev: stat.dev, ino: stat.ino });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { status: 'absent' };
      }
      return { status: 'error', reason: error?.code ?? 'lstat-error' };
    }
  }
  return { status: 'ok', dirPath: cursor, chain };
};

const verifySameDirChain = async (chain) => {
  for (const entry of chain) {
    try {
      const stat = await fs.lstat(entry.dirPath, { bigint: true });
      if (
        stat.isSymbolicLink() ||
        !stat.isDirectory() ||
        stat.dev !== entry.dev ||
        stat.ino !== entry.ino
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
};

const resolveManagedSubdir = async (subpath, { homeDir = os.homedir(), cliHomeDir = null } = {}) => {
  if (typeof cliHomeDir === 'string' && cliHomeDir.trim()) {
    const resolvedRoot = path.resolve(cliHomeDir);
    let rootStat;
    try {
      rootStat = await fs.lstat(resolvedRoot, { bigint: true });
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return { status: 'error', reason: 'not-real-dir' };
      }
    } catch (error) {
      if (error?.code === 'ENOENT') return { status: 'absent' };
      return { status: 'error', reason: error?.code ?? 'lstat-error' };
    }
    const sub = await verifySafeRealDir(resolvedRoot, [subpath]);
    if (sub.status !== 'ok') return sub;
    return {
      status: 'ok',
      dirPath: sub.dirPath,
      chain: [{ dirPath: resolvedRoot, dev: rootStat.dev, ino: rootStat.ino }, ...sub.chain],
    };
  }
  return verifySafeRealDir(homeDir, ['.gemini', 'antigravity-cli', subpath]);
};

const sumRegularFilesNoFollow = async (
  dirPath,
  { chain = null, maxEntries = MAX_SCAN_ENTRIES, filter = null, signal = undefined, onBeforeVerify = null } = {}
) => {
  if (signal?.aborted) return { ok: false, reason: 'aborted' };
  let dirHandle;
  try {
    dirHandle = await fs.opendir(dirPath);
  } catch (error) {
    return { ok: false, reason: error?.code ?? 'opendir-error' };
  }

  let totalBytes = 0;
  let primaryCount = 0;
  let matchedFiles = 0;
  let seenEntries = 0;

  try {
    while (true) {
      if (signal?.aborted) {
        return { ok: false, reason: 'aborted' };
      }
      const dirent = await dirHandle.read();
      if (!dirent) break;
      seenEntries += 1;
      if (seenEntries > maxEntries) {
        return { ok: false, reason: 'entry-cap-exceeded' };
      }
      const name = dirent.name;
      if (filter && !filter(name)) continue;
      if (dirent.isSymbolicLink()) continue;

      const entryPath = path.join(dirPath, name);
      let stat;
      try {
        stat = await fs.lstat(entryPath);
      } catch (error) {
        // Tolerate a file vanishing concurrently during compaction/cleanup,
        // but fail closed on permission or I/O errors so we never underreport.
        if (error?.code === 'ENOENT') continue;
        return { ok: false, reason: error?.code ?? 'lstat-error' };
      }
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      totalBytes += Math.max(0, Math.round(stat.size));
      matchedFiles += 1;
      if (CONVERSATION_PRIMARY_FILE.test(name)) {
        primaryCount += 1;
      }
    }
  } catch (error) {
    return { ok: false, reason: error?.code ?? 'read-error' };
  } finally {
    await dirHandle.close().catch(() => {});
  }

  if (typeof onBeforeVerify === 'function') {
    await onBeforeVerify(dirPath);
  }

  if (Array.isArray(chain) && chain.length > 0) {
    const unchanged = await verifySameDirChain(chain);
    if (!unchanged) {
      return { ok: false, reason: 'dir-changed' };
    }
  }

  return { ok: true, totalBytes, primaryCount, matchedFiles };
};

/**
 * Symlink-safe metadata-only streaming scan of `~/.gemini/antigravity-cli/conversations`
 * used only when `agy` is installed at an older version (`< 1.5.19`) that lacks
 * `agy conversations list`. Distinguishes `ENOENT` (absent -> 0 chats) from
 * permission/read/cap/swap errors (unavailable), never follows symlinks, and
 * verifies `(dev, ino)` directory identity before and after scanning.
 */
export const scanAntigravityFallbackStorage = async ({
  homeDir = os.homedir(),
  cliHomeDir = null,
  maxEntries = MAX_SCAN_ENTRIES,
  signal = undefined,
  onBeforeVerify = null,
} = {}) => {
  const resolved = await resolveManagedSubdir('conversations', { homeDir, cliHomeDir });
  if (resolved.status === 'absent') {
    return { ok: true, totalBytes: 0, conversationCount: 0 };
  }
  if (resolved.status !== 'ok') {
    return { ok: false, totalBytes: 0, conversationCount: 0, reason: resolved.reason };
  }
  const summary = await sumRegularFilesNoFollow(resolved.dirPath, {
    chain: resolved.chain,
    maxEntries,
    filter: (name) => CONVERSATION_RELATED_FILE.test(name),
    signal,
    onBeforeVerify,
  });
  if (!summary.ok) {
    return { ok: false, totalBytes: 0, conversationCount: 0, reason: summary.reason };
  }
  return {
    ok: true,
    totalBytes: summary.totalBytes,
    conversationCount: summary.primaryCount,
  };
};

/**
 * Symlink-safe metadata-only streaming scan for Antigravity pre-compact backups
 * under `~/.gemini/antigravity-cli/conversations_precompact` (plus any `.bak`
 * files under `conversations/`). Returns total backup bytes when any backup
 * files exist, or `null` when absent or incomplete/unreadable.
 */
export const scanAntigravityBackupBytes = async ({
  homeDir = os.homedir(),
  cliHomeDir = null,
  maxEntries = MAX_SCAN_ENTRIES,
  signal = undefined,
  onBeforeVerify = null,
} = {}) => {
  let backupBytes = 0;
  let foundAny = false;

  const precompact = await resolveManagedSubdir('conversations_precompact', { homeDir, cliHomeDir });
  if (precompact.status === 'error') {
    return null;
  }
  if (precompact.status === 'ok') {
    const summary = await sumRegularFilesNoFollow(precompact.dirPath, {
      chain: precompact.chain,
      maxEntries,
      signal,
      onBeforeVerify,
    });
    if (!summary.ok) return null;
    if (summary.matchedFiles > 0) {
      backupBytes += summary.totalBytes;
      foundAny = true;
    }
  }

  const conversations = await resolveManagedSubdir('conversations', { homeDir, cliHomeDir });
  if (conversations.status === 'error') {
    return null;
  }
  if (conversations.status === 'ok') {
    const summary = await sumRegularFilesNoFollow(conversations.dirPath, {
      chain: conversations.chain,
      maxEntries,
      filter: (name) => BACKUP_FILE_PATTERN.test(name),
      signal,
    });
    if (!summary.ok) return null;
    if (summary.matchedFiles > 0) {
      backupBytes += summary.totalBytes;
      foundAny = true;
    }
  }

  return foundAny ? backupBytes : null;
};

const normalizeThresholdBytes = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null;

const normalizeBackupBytes = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null;

const semanticSignature = (snapshot) => {
  if (!snapshot) return '';
  return JSON.stringify({
    installed: snapshot.installed,
    cliVersion: snapshot.cliVersion,
    planTier: snapshot.planTier,
    storage: snapshot.storage,
  });
};

const defaultGetCachedPlanTier = () => {
  const tier = getCachedAntigravityAcpInfo()?.planTier ?? null;
  if (!tier || typeof tier.name !== 'string' || !tier.name.trim()) return null;
  return {
    name: tier.name.trim(),
    id: typeof tier.id === 'string' && tier.id.trim() ? tier.id.trim() : null,
  };
};

export const createAntigravityHealthCollector = ({
  getCliVersion = ({ signal } = {}) => getAntigravityCliVersion({ bypassCache: true, signal }),
  getCachedPlanTier = defaultGetCachedPlanTier,
  listConversations = ({ signal } = {}) => listAntigravityConversations({ limit: 1, sort: 'size', signal }),
  scanFallbackStorage = ({ signal } = {}) => scanAntigravityFallbackStorage({ signal }),
  scanBackupBytes = ({ signal } = {}) => scanAntigravityBackupBytes({ signal }),
  getStorageThresholdBytes = () => null,
  onUpdate = null,
  now = () => Date.now(),
  versionTtlMs = DEFAULT_VERSION_TTL_MS,
  missingCliTtlMs = DEFAULT_MISSING_CLI_TTL_MS,
  storageTtlMs = DEFAULT_STORAGE_TTL_MS,
  errorBackoffMs = DEFAULT_ERROR_BACKOFF_MS,
} = {}) => {
  let versionCache = null; // { installed, cliVersion, checkedAtMs, expiresAtMs }
  let storageCache = null; // { storage, checkedAtMs, expiresAtMs }
  let cachedSnapshot = null; // sanitized RemoteAntigravityHealth | null
  let lastNotifiedSignature = '';
  let inFlight = null;
  let storageGeneration = 0;
  let pendingInvalidationRefresh = false;
  let disposed = false;
  const activeControllers = new Set();

  const createProbeController = () => {
    const controller = new AbortController();
    if (disposed) {
      controller.abort();
    } else {
      activeControllers.add(controller);
    }
    return controller;
  };

  const releaseProbeController = (controller) => {
    activeControllers.delete(controller);
  };

  const readPlanTierSafe = () => {
    try {
      const tier = getCachedPlanTier?.();
      if (!tier || typeof tier !== 'object' || typeof tier.name !== 'string') return null;
      const name = tier.name.trim();
      if (!name) return null;
      return {
        name,
        id: typeof tier.id === 'string' && tier.id.trim() ? tier.id.trim() : null,
      };
    } catch {
      return null;
    }
  };

  const readThresholdSafe = async () => {
    try {
      return normalizeThresholdBytes(await getStorageThresholdBytes?.());
    } catch {
      return null;
    }
  };

  const buildSnapshot = ({ checkedAtMs = null } = {}) => {
    if (disposed || !versionCache) return null;
    const timestampMs =
      typeof checkedAtMs === 'number' && Number.isFinite(checkedAtMs)
        ? checkedAtMs
        : Math.max(versionCache.checkedAtMs, storageCache?.checkedAtMs ?? 0);
    const raw = {
      installed: versionCache.installed,
      cliVersion: versionCache.installed ? versionCache.cliVersion : null,
      planTier: versionCache.installed ? readPlanTierSafe() : null,
      storage: versionCache.installed ? (storageCache?.storage ?? null) : null,
      checkedAt: new Date(timestampMs).toISOString(),
    };
    return sanitizeRemoteAntigravityHealth(raw);
  };

  const maybeNotifyUpdate = (snapshot) => {
    if (disposed || !snapshot) return false;
    const signature = semanticSignature(snapshot);
    if (signature === lastNotifiedSignature) return false;
    lastNotifiedSignature = signature;
    try {
      onUpdate?.(snapshot);
    } catch {}
    return true;
  };

  const isStale = () => {
    if (disposed) return false;
    const t = now();
    if (!versionCache || t >= versionCache.expiresAtMs) return true;
    if (versionCache.installed && (!storageCache || t >= storageCache.expiresAtMs)) return true;
    return false;
  };

  const probeStorage = async (cliVersion, { signal } = {}) => {
    const thresholdBytes = await readThresholdSafe();
    if (disposed || signal?.aborted) return null;
    const effectiveThreshold = thresholdBytes ?? DEFAULT_REMOTE_STORAGE_WARNING_BYTES;

    let totalBytes = null;
    let conversationCount = null;
    let cliReportedBackupBytes = undefined;
    let ok = false;

    if (cliVersion && isAntigravityVersionAtLeast(cliVersion, ANTIGRAVITY_CONVERSATIONS_MIN_VERSION)) {
      try {
        const listed = await listConversations({ signal });
        if (disposed || signal?.aborted) return null;
        if (listed?.ok === true && Number.isFinite(listed.totalBytes) && Number.isFinite(listed.totalCount)) {
          totalBytes = Math.max(0, Math.round(listed.totalBytes));
          conversationCount = Math.max(0, Math.round(listed.totalCount));
          if (typeof listed.backupBytes === 'number' && Number.isFinite(listed.backupBytes)) {
            cliReportedBackupBytes = normalizeBackupBytes(listed.backupBytes);
          }
          ok = true;
        } else if (listed?.reason === 'unsupported-version') {
          const fallback = await scanFallbackStorage({ signal });
          if (disposed || signal?.aborted) return null;
          if (fallback?.ok) {
            totalBytes = Math.max(0, Math.round(fallback.totalBytes));
            conversationCount = Math.max(0, Math.round(fallback.conversationCount));
            ok = true;
          }
        }
      } catch {
        ok = false;
      }
    } else {
      try {
        const fallback = await scanFallbackStorage({ signal });
        if (disposed || signal?.aborted) return null;
        if (fallback?.ok) {
          totalBytes = Math.max(0, Math.round(fallback.totalBytes));
          conversationCount = Math.max(0, Math.round(fallback.conversationCount));
          ok = true;
        }
      } catch {
        ok = false;
      }
    }

    if (disposed || signal?.aborted) return null;

    if (!ok || totalBytes === null || conversationCount === null) {
      return {
        ok: false,
        storage: {
          totalBytes: 0,
          conversationCount: 0,
          backupBytes: null,
          thresholdBytes,
          status: 'unavailable',
        },
      };
    }

    let backupBytes = null;
    if (cliReportedBackupBytes !== undefined) {
      backupBytes = cliReportedBackupBytes;
    } else {
      try {
        const scannedBackups = await scanBackupBytes({ signal });
        if (disposed || signal?.aborted) return null;
        backupBytes = normalizeBackupBytes(scannedBackups);
      } catch {
        backupBytes = null;
      }
    }

    const combinedBytes = totalBytes + (backupBytes ?? 0);

    return {
      ok: true,
      storage: {
        totalBytes,
        conversationCount,
        backupBytes,
        thresholdBytes,
        status: combinedBytes > effectiveThreshold ? 'warning' : 'ok',
      },
    };
  };

  const refresh = ({ force = false } = {}) => {
    if (disposed) return Promise.resolve(null);

    if (!force && !isStale() && cachedSnapshot) {
      const overlaid = buildSnapshot({ checkedAtMs: Date.parse(cachedSnapshot.checkedAt ?? '') || now() });
      if (disposed) return Promise.resolve(null);
      cachedSnapshot = overlaid;
      maybeNotifyUpdate(overlaid);
      return Promise.resolve(overlaid);
    }

    if (inFlight) return inFlight;

    const controller = createProbeController();
    const { signal } = controller;

    const run = (async () => {
      try {
        const startTime = now();
        const needsVersion = force || !versionCache || startTime >= versionCache.expiresAtMs;
        if (needsVersion) {
          try {
            const cli = await getCliVersion({ signal });
            if (disposed || signal.aborted) return null;
            const installed = cli?.installed === true;
            const cliVersion = installed && typeof cli.version === 'string' ? cli.version : null;
            const checkedAtMs = now();
            versionCache = {
              installed,
              cliVersion,
              checkedAtMs,
              expiresAtMs: checkedAtMs + (installed ? versionTtlMs : missingCliTtlMs),
            };
            if (!installed) {
              storageCache = null;
              pendingInvalidationRefresh = false;
            }
          } catch {
            if (disposed || signal.aborted) return null;
            const checkedAtMs = now();
            if (!versionCache) {
              versionCache = {
                installed: false,
                cliVersion: null,
                checkedAtMs,
                expiresAtMs: checkedAtMs + errorBackoffMs,
              };
            } else {
              versionCache = {
                ...versionCache,
                expiresAtMs: checkedAtMs + errorBackoffMs,
              };
            }
          }
        }

        if (disposed || signal.aborted) return null;

        if (versionCache?.installed) {
          const storageNow = now();
          const needsStorage = force || !storageCache || storageNow >= storageCache.expiresAtMs;
          if (needsStorage) {
            const probeGen = storageGeneration;
            pendingInvalidationRefresh = false;
            const probed = await probeStorage(versionCache.cliVersion, { signal });
            if (disposed || signal.aborted || !probed) return null;
            if (probeGen === storageGeneration) {
              const checkedAtMs = now();
              storageCache = {
                storage: probed.storage,
                checkedAtMs,
                expiresAtMs: checkedAtMs + (probed.ok ? storageTtlMs : errorBackoffMs),
              };
            }
            // Otherwise a newer `seedStorage()` or `invalidateStorage()` superseded
            // this probe — discard the stale result without overwriting cache.
          }
        }

        if (disposed || signal.aborted) return null;

        if (pendingInvalidationRefresh) {
          return cachedSnapshot;
        }

        const snapshot = buildSnapshot({ checkedAtMs: now() });
        cachedSnapshot = snapshot;
        maybeNotifyUpdate(snapshot);
        return snapshot;
      } finally {
        releaseProbeController(controller);
      }
    })().finally(() => {
      if (inFlight === run) {
        inFlight = null;
      }
      if (!disposed && pendingInvalidationRefresh) {
        pendingInvalidationRefresh = false;
        void refresh();
      }
    });

    inFlight = run;
    return run;
  };

  /**
   * Synchronous, non-blocking read of the cached health snapshot.
   * Always overlays the latest in-memory plan tier and triggers at most one
   * background refresh when the cache is cold or past its TTL.
   */
  const getCachedSnapshot = ({ triggerRefresh = true } = {}) => {
    if (disposed) return null;
    if (triggerRefresh && isStale()) {
      void refresh();
    }
    if (!versionCache) return null;
    const overlaid = buildSnapshot({
      checkedAtMs: cachedSnapshot?.checkedAt ? Date.parse(cachedSnapshot.checkedAt) : now(),
    });
    cachedSnapshot = overlaid;
    return overlaid;
  };

  /**
   * Seeds the storage cache from an already-completed `agy conversations list`
   * result (e.g. from Settings → Usage) so we don't spawn a duplicate CLI call.
   */
  const seedStorage = async (listed) => {
    if (disposed) return;
    if (!listed || listed.ok !== true) return;
    if (!Number.isFinite(listed.totalBytes) || !Number.isFinite(listed.totalCount)) return;

    storageGeneration += 1;
    pendingInvalidationRefresh = false;
    const seedGen = storageGeneration;
    const controller = createProbeController();
    const { signal } = controller;

    try {
      const thresholdBytes = await readThresholdSafe();
      if (disposed || signal.aborted || seedGen !== storageGeneration) return;
      const effectiveThreshold = thresholdBytes ?? DEFAULT_REMOTE_STORAGE_WARNING_BYTES;
      const totalBytes = Math.max(0, Math.round(listed.totalBytes));
      const conversationCount = Math.max(0, Math.round(listed.totalCount));

      let backupBytes = null;
      if (typeof listed.backupBytes === 'number' && Number.isFinite(listed.backupBytes)) {
        backupBytes = normalizeBackupBytes(listed.backupBytes);
      } else {
        try {
          const scannedBackups = await scanBackupBytes({ signal });
          if (disposed || signal.aborted || seedGen !== storageGeneration) return;
          backupBytes = normalizeBackupBytes(scannedBackups);
        } catch {
          backupBytes = null;
        }
      }

      if (disposed || signal.aborted || seedGen !== storageGeneration) return;

      const checkedAtMs = now();
      if (!versionCache && typeof listed.version === 'string' && listed.version.trim()) {
        versionCache = {
          installed: true,
          cliVersion: listed.version.trim(),
          checkedAtMs,
          expiresAtMs: checkedAtMs + versionTtlMs,
        };
      }
      const combinedBytes = totalBytes + (backupBytes ?? 0);
      storageCache = {
        storage: {
          totalBytes,
          conversationCount,
          backupBytes,
          thresholdBytes,
          status: combinedBytes > effectiveThreshold ? 'warning' : 'ok',
        },
        checkedAtMs,
        expiresAtMs: checkedAtMs + storageTtlMs,
      };
      const snapshot = buildSnapshot({ checkedAtMs });
      cachedSnapshot = snapshot;
      maybeNotifyUpdate(snapshot);
    } finally {
      releaseProbeController(controller);
    }
  };

  const invalidateStorage = ({ triggerRefresh = false } = {}) => {
    if (disposed) return;
    storageGeneration += 1;
    storageCache = null;
    if (inFlight) {
      // Ensure one follow-up refresh runs once the superseded in-flight probe settles.
      pendingInvalidationRefresh = true;
      return;
    }
    if (triggerRefresh) {
      void refresh();
    }
  };

  const notifyPlanTierChanged = () => {
    if (disposed || !versionCache?.installed) return null;
    const snapshot = buildSnapshot({ checkedAtMs: now() });
    cachedSnapshot = snapshot;
    maybeNotifyUpdate(snapshot);
    return snapshot;
  };

  const clearState = () => {
    storageGeneration += 1;
    pendingInvalidationRefresh = false;
    for (const controller of activeControllers) {
      try {
        controller.abort();
      } catch {}
    }
    activeControllers.clear();
    versionCache = null;
    storageCache = null;
    cachedSnapshot = null;
    lastNotifiedSignature = '';
    inFlight = null;
  };

  const reset = () => {
    if (disposed) return;
    clearState();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearState();
  };

  return {
    getCachedSnapshot,
    refresh,
    seedStorage,
    invalidateStorage,
    notifyPlanTierChanged,
    reset,
    dispose,
  };
};
