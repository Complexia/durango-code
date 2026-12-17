import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Provider sign-ins done outside Durango Code (`agy` → /logout and back in,
// `codex login`, `grok login`, `gcloud auth application-default login`, or
// editing `~/.gemini/settings.json`) change the account, and with it the
// models and plan tier, but nothing tells Durango: its model catalog stays
// cached until it expires.
//
// Each CLI keeps its sign-in or auth configuration in documented files. We
// compare their stat fingerprints (mtimeMs + size — never opening token files)
// on window focus, and optionally watch their parent directories (with safe
// ancestor fallback for missing directories) so changes are noticed promptly.

const home = () => os.homedir();

export const antigravitySignInFiles = (env = process.env, homeDir = home()) => {
  const geminiDir = path.join(homeDir, '.gemini');
  const agyCliDir = path.join(geminiDir, 'antigravity-cli');
  const adcFile =
    (typeof env.GOOGLE_APPLICATION_CREDENTIALS === 'string' && env.GOOGLE_APPLICATION_CREDENTIALS.trim()) ||
    path.join(
      (typeof env.CLOUDSDK_CONFIG === 'string' && env.CLOUDSDK_CONFIG.trim()) ||
        path.join(homeDir, '.config', 'gcloud'),
      'application_default_credentials.json'
    );
  return [
    path.join(agyCliDir, 'antigravity-oauth-token'),
    path.join(agyCliDir, 'settings.json'),
    path.join(geminiDir, 'settings.json'),
    path.join(geminiDir, 'config.json'),
    path.join(geminiDir, 'config', 'config.json'),
    adcFile,
  ];
};

/** providerId → the files its CLI rewrites on sign-in, sign-out, or auth config change. */
export const providerSignInFiles = (env = process.env, homeDir = home()) => ({
  antigravity: antigravitySignInFiles(env, homeDir),
  codex: [path.join(env.CODEX_HOME || path.join(homeDir, '.codex'), 'auth.json')],
  grok: [path.join(env.GROK_HOME || path.join(homeDir, '.grok'), 'auth.json')],
  // Linux and Windows; on macOS Claude Code keeps its sign-in in the keychain.
  claude: [path.join(env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude'), '.credentials.json')],
  opencode: [path.join(env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share'), 'opencode', 'auth.json')],
});

// `agy` rewrites `antigravity-oauth-token` on routine hourly OAuth access-token
// refreshes for the same signed-in account. Tracking `mtimeMs:size` on that
// file mistakes every hourly refresh for an account switch, wiping caches,
// disposing warm `agy acp` sessions, and triggering parallel model/auth probes.
// Only track existence (`present` vs `missing`) for that token file so actual
// sign-in and sign-out transitions are still caught without reacting to routine
// token refreshes. (Tradeoff: an external in-place overwrite that switches
// accounts without unlinking first won't auto-fire until Settings → Providers
// refreshes or `settings.json` changes.)
const PRESENCE_ONLY_BASENAMES = new Set(['antigravity-oauth-token']);

const isPresenceOnlyFile = (filePath) =>
  PRESENCE_ONLY_BASENAMES.has(path.basename(String(filePath || '')).toLowerCase());

const fingerprint = async (files) => {
  const parts = await Promise.all(
    files.map(async (file) => {
      try {
        const stat = await fs.stat(file);
        if (isPresenceOnlyFile(file)) return 'present';
        return `${stat.mtimeMs}:${stat.size}`;
      } catch {
        return 'missing';
      }
    })
  );
  return parts.join('|');
};

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const normalizeWatchEntryName = (name) =>
  CASE_INSENSITIVE_FS ? String(name).toLowerCase() : String(name);

const nearestExistingDir = async (targetPath, maxAscent = 4) => {
  const resolved = path.resolve(targetPath);
  let current = path.dirname(resolved);
  let expectedName = path.basename(resolved);
  for (let depth = 0; depth <= maxAscent; depth += 1) {
    try {
      const stat = await fs.stat(current);
      if (stat.isDirectory()) return { dir: current, expectedName };
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) break;
    expectedName = path.basename(current);
    current = parent;
  }
  return null;
};

/**
 * `onChange(providerIds)` runs when any provider's sign-in files changed
 * since the previous check. The first check only records the baseline.
 *
 * Call `start()` to attach safe parent-directory `fs.watch` watchers (with
 * graceful fallback for missing directories) and `close()` on shutdown.
 */
export const createProviderSignInWatch = ({
  onChange,
  files = providerSignInFiles,
  minIntervalMs = 2000,
  debounceMs = 250,
  watchFactory = fsSync.watch,
}) => {
  let last = null;
  let lastCheckAt = 0;
  let checking = null;
  let closed = false;
  let watching = false;
  let debounceTimer = null;
  let syncGeneration = 0;
  let syncing = null;
  let syncAgain = false;
  /** @type {Map<string, import('node:fs').FSWatcher>} */
  const watchers = new Map();
  /** @type {Map<string, Set<string>>} */
  const watchedExpectedNames = new Map();

  const check = async ({ force = false } = {}) => {
    if (checking) return checking;
    if (!force && last && Date.now() - lastCheckAt < minIntervalMs) return [];
    lastCheckAt = Date.now();
    checking = (async () => {
      const entries = await Promise.all(
        Object.entries(files()).map(async ([providerId, list]) => [providerId, await fingerprint(list)])
      );
      const next = Object.fromEntries(entries);
      const changed = last ? entries.filter(([providerId, value]) => last[providerId] !== value).map(([id]) => id) : [];
      last = next;
      if (changed.length) {
        try {
          onChange(changed);
        } catch {}
      }
      return changed;
    })().finally(() => {
      checking = null;
    });
    return checking;
  };

  const syncWatchersOnce = async () => {
    if (!watching || closed || typeof watchFactory !== 'function') return;
    const generation = syncGeneration;
    const targets = [];
    for (const list of Object.values(files())) {
      for (const filePath of Array.isArray(list) ? list : []) {
        if (typeof filePath === 'string' && filePath) targets.push(filePath);
      }
    }
    const resolvedDirs = await Promise.all(targets.map((filePath) => nearestExistingDir(filePath)));
    if (!watching || closed || generation !== syncGeneration) return;

    /** @type {Map<string, Set<string>>} */
    const desiredDirs = new Map();
    for (const item of resolvedDirs) {
      if (!item) continue;
      let names = desiredDirs.get(item.dir);
      if (!names) {
        names = new Set();
        desiredDirs.set(item.dir, names);
      }
      names.add(normalizeWatchEntryName(item.expectedName));
    }

    for (const [dir, watcher] of watchers.entries()) {
      if (!desiredDirs.has(dir)) {
        try {
          watcher.close?.();
        } catch {}
        watchers.delete(dir);
        watchedExpectedNames.delete(dir);
      }
    }

    for (const [dir, expectedNames] of desiredDirs.entries()) {
      watchedExpectedNames.set(dir, expectedNames);
      if (watchers.has(dir)) continue;
      try {
        const watcher = watchFactory(dir, { persistent: false }, (_eventType, filename) => {
          if (closed) return;
          if (filename !== null && filename !== undefined) {
            const rawName =
              typeof filename === 'string'
                ? filename
                : Buffer.isBuffer(filename)
                  ? filename.toString('utf8')
                  : '';
            if (rawName) {
              const firstSegment = normalizeWatchEntryName(rawName.split(/[\\/]/)[0]);
              const allowed = watchedExpectedNames.get(dir);
              if (allowed && !allowed.has(firstSegment)) return;
            }
          }
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            if (closed) return;
            void syncWatchers();
            void check({ force: true });
          }, Math.max(0, debounceMs));
          debounceTimer.unref?.();
        });
        watcher.on?.('error', () => {
          if (watchers.get(dir) === watcher) {
            watchers.delete(dir);
            watchedExpectedNames.delete(dir);
          }
          try {
            watcher.close?.();
          } catch {}
        });
        watchers.set(dir, watcher);
      } catch {
        watchedExpectedNames.delete(dir);
        // Missing dir, unsupported FS, or EMFILE: fall back silently to focus-time check().
      }
    }
  };

  const syncWatchers = () => {
    if (!watching || closed || typeof watchFactory !== 'function') return Promise.resolve();
    if (syncing) {
      syncAgain = true;
      return syncing;
    }
    syncing = (async () => {
      do {
        syncAgain = false;
        await syncWatchersOnce();
      } while (syncAgain && watching && !closed);
    })().finally(() => {
      syncing = null;
    });
    return syncing;
  };

  const start = () => {
    if (closed) return Promise.resolve();
    watching = true;
    return syncWatchers();
  };

  const close = () => {
    closed = true;
    watching = false;
    syncGeneration += 1;
    syncAgain = false;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    for (const watcher of watchers.values()) {
      try {
        watcher.close?.();
      } catch {}
    }
    watchers.clear();
    watchedExpectedNames.clear();
  };

  return { check, start, close, watchedDirCount: () => watchers.size };
};
