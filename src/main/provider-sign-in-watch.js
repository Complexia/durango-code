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

const fingerprint = async (files) => {
  const parts = await Promise.all(
    files.map(async (file) => {
      try {
        const stat = await fs.stat(file);
        return `${stat.mtimeMs}:${stat.size}`;
      } catch {
        return 'missing';
      }
    })
  );
  return parts.join('|');
};

const nearestExistingDir = (targetPath, maxAscent = 4) => {
  let current = path.dirname(path.resolve(targetPath));
  for (let depth = 0; depth <= maxAscent; depth += 1) {
    try {
      if (fsSync.statSync(current).isDirectory()) return current;
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) break;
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
  /** @type {Map<string, import('node:fs').FSWatcher>} */
  const watchers = new Map();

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

  const syncWatchers = () => {
    if (!watching || closed || typeof watchFactory !== 'function') return;
    const desiredDirs = new Set();
    for (const list of Object.values(files())) {
      for (const filePath of Array.isArray(list) ? list : []) {
        if (typeof filePath !== 'string' || !filePath) continue;
        const dir = nearestExistingDir(filePath);
        if (dir) desiredDirs.add(dir);
      }
    }

    for (const [dir, watcher] of watchers.entries()) {
      if (!desiredDirs.has(dir)) {
        try {
          watcher.close?.();
        } catch {}
        watchers.delete(dir);
      }
    }

    for (const dir of desiredDirs) {
      if (watchers.has(dir)) continue;
      try {
        const watcher = watchFactory(dir, { persistent: false }, () => {
          if (closed) return;
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            if (closed) return;
            syncWatchers();
            void check({ force: true });
          }, Math.max(0, debounceMs));
          debounceTimer.unref?.();
        });
        watcher.on?.('error', () => {
          if (watchers.get(dir) === watcher) watchers.delete(dir);
          try {
            watcher.close?.();
          } catch {}
        });
        watchers.set(dir, watcher);
      } catch {
        // Missing dir, unsupported FS, or EMFILE: fall back silently to focus-time check().
      }
    }
  };

  const start = () => {
    if (closed) return;
    watching = true;
    syncWatchers();
  };

  const close = () => {
    closed = true;
    watching = false;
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
  };

  return { check, start, close, watchedDirCount: () => watchers.size };
};
