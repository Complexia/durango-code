import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  STOCK_THEME_ID,
  checkThemeValuePatch,
  isThemeAssetName,
  isThemeId,
  mergeTheme,
  resolveThemeValues,
  sanitizeTheme,
} from '../ui-themes.js';

// Theme storage for Settings → Themes (src/ui-themes.js holds the
// format). The main process owns it so agent tools (theme-tools.js), the
// renderer (IPC in main.js) and the "Use Stock Theme" shortcut all see one
// state:
//
//   <userData>/themes/state.json          { activeId (null = stock), animate, values: { <themeId>: { name: value } } }
//   <userData>/themes/<id>/theme.json      one theme (built-ins are code)
//   <userData>/themes/<id>/history.json    earlier revisions, for Undo
//   <userData>/themes/<id>/<asset>         backdrop images and videos
//
// Every change is broadcast to the renderer ('themes:changed'). A theme an
// agent makes in a thread is that thread's working theme: it is applied at
// once and kept unsaved (not in the gallery) until the user turns Save on, in
// the thread's theme card or in Settings. Unsaved themes nobody uses are
// pruned after UNSAVED_TTL_MS.

const STATE_FILE = 'state.json';
const THEME_FILE = 'theme.json';
const HISTORY_FILE = 'history.json';
const HISTORY_LIMIT = 12;
const UNSAVED_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const SCENE_ERROR_LIMIT = 8;
const DEFAULT_VALUES_PERSIST_DEBOUNCE_MS = 250;

let themesDir = null;
let broadcast = () => {};
let loaded = null;
let isLoaded = false;
const themes = new Map();
const sceneErrors = new Map();
let activeId = null;
/** The user's current choice for each theme's values (controls), by theme id. */
let storedValues = {};
// Settings → Themes → Animated backdrops and effects (false = still frames).
let animate = true;
// Whether state.json holds the setting (the pre-1.0.206 localStorage value only fills a gap).
let animateStored = false;
let writeChain = Promise.resolve();
let valuesPersistDebounceMs = DEFAULT_VALUES_PERSIST_DEBOUNCE_MS;
let persistStateTimer = null;
let persistStateDirtyGen = 0;
let persistStateFlushedGen = 0;
let storeEpoch = 0;
let pendingSetValuesCount = 0;
let notifyPending = false;
let notifyScheduled = false;
let quitHookRegistered = false;

const isStateDirty = () => persistStateDirtyGen > persistStateFlushedGen;

const clearPersistStateTimer = () => {
  if (persistStateTimer !== null) {
    clearTimeout(persistStateTimer);
    persistStateTimer = null;
  }
};

const registerElectronQuitFlush = () => {
  if (quitHookRegistered || !process.versions?.electron) return;
  quitHookRegistered = true;
  void import('electron')
    .then(({ app }) => {
      app?.on?.('before-quit', () => {
        void flushThemeStore().catch(() => {});
      });
    })
    .catch(() => {
      quitHookRegistered = false;
    });
};

/** Wire the store (main.js): where themes live and how to tell the renderer. */
export const configureThemeStore = ({ dir, send, valuesPersistDebounceMs: debounceMs }) => {
  clearPersistStateTimer();
  storeEpoch += 1;
  persistStateDirtyGen = 0;
  persistStateFlushedGen = 0;
  pendingSetValuesCount = 0;
  notifyPending = false;
  notifyScheduled = false;
  valuesPersistDebounceMs =
    typeof debounceMs === 'number' && Number.isFinite(debounceMs) && debounceMs >= 0
      ? debounceMs
      : DEFAULT_VALUES_PERSIST_DEBOUNCE_MS;
  themesDir = dir;
  broadcast = typeof send === 'function' ? send : () => {};
  loaded = null;
  isLoaded = false;
  themes.clear();
  activeId = null;
  storedValues = {};
  animate = true;
  animateStored = false;
  registerElectronQuitFlush();
};

let builtInById = new Map();
let builtInsPromise = null;
const ensureBuiltIns = () => {
  builtInsPromise ??= import('../ui-themes-builtin.js')
    .then(({ BUILTIN_THEMES }) => {
      builtInById = new Map(
        BUILTIN_THEMES.map((theme) => sanitizeTheme(theme)).filter(Boolean).map((theme) => [theme.id, theme])
      );
      return builtInById;
    })
    .catch((error) => {
      builtInsPromise = null;
      throw error;
    });
  return builtInsPromise;
};

const themeDir = (id) => path.join(themesDir, id);

// Every change is one read-modify-write run alone (an Undo racing an agent's
// edit must not restore the same revision twice or drop history).
let opChain = Promise.resolve();
const exclusive = (task) => {
  const run = opChain.then(task, task);
  opChain = run.catch(() => {});
  return run;
};

// Writes go through one chain so a burst of agent edits lands in order.
const queueWrite = (task) => {
  const run = writeChain.then(task, task);
  writeChain = run.catch(() => {});
  return run;
};

const writeJson = async (file, value) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(value, null, 2));
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
};

const readJson = async (file) => {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
};

const ensureLoaded = () => {
  if (!themesDir) throw new Error('Theme storage is not configured.');
  loaded ??= (async () => {
    await ensureBuiltIns();
    await fs.mkdir(themesDir, { recursive: true });
    const state = await readJson(path.join(themesDir, STATE_FILE));
    const entries = await fs.readdir(themesDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || !isThemeId(entry.name) || builtInById.has(entry.name)) continue;
      const theme = sanitizeTheme(await readJson(path.join(themesDir, entry.name, THEME_FILE)));
      if (theme && theme.id === entry.name) themes.set(theme.id, theme);
    }
    const wanted = typeof state?.activeId === 'string' ? state.activeId : null;
    activeId = wanted && (themes.has(wanted) || builtInById.has(wanted)) ? wanted : null;
    storedValues = {};
    if (state?.values && typeof state.values === 'object') {
      for (const [id, values] of Object.entries(state.values)) {
        if (isThemeId(id) && values && typeof values === 'object' && !Array.isArray(values)) storedValues[id] = values;
      }
    }
    animate = state?.animate !== false;
    animateStored = typeof state?.animate === 'boolean';
    // Unsaved drafts nobody kept.
    const cutoff = Date.now() - UNSAVED_TTL_MS;
    for (const theme of [...themes.values()]) {
      if (theme.saved || theme.id === activeId) continue;
      if (Date.parse(theme.updatedAt ?? '') < cutoff) {
        themes.delete(theme.id);
        await fs.rm(themeDir(theme.id), { recursive: true, force: true }).catch(() => {});
      }
    }
    isLoaded = true;
  })().catch((error) => {
    loaded = null;
    isLoaded = false;
    throw error;
  });
  return loaded;
};

/** Each theme's resolved values (declared ones only, defaults filled in). */
const resolvedValues = () => {
  const out = {};
  for (const theme of [...builtInById.values(), ...themes.values()]) {
    if (theme.values) out[theme.id] = resolveThemeValues(theme, storedValues[theme.id]);
  }
  return out;
};

const snapshot = () => ({
  activeId,
  animate,
  dir: themesDir,
  values: resolvedValues(),
  themes: [...builtInById.values(), ...[...themes.values()].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))],
});

const notify = () => {
  notifyPending = false;
  notifyScheduled = false;
  try {
    broadcast(snapshot());
  } catch {}
};

const flushNotify = () => {
  if (!notifyPending) return;
  notify();
};

const scheduleNotify = () => {
  notifyPending = true;
  if (notifyScheduled || pendingSetValuesCount > 0) return;
  notifyScheduled = true;
  queueMicrotask(() => {
    notifyScheduled = false;
    if (pendingSetValuesCount === 0) flushNotify();
  });
};

/** Everything the renderer needs: themes (built-ins first), the active id, the folder. */
export const listThemes = async () => {
  await ensureLoaded();
  return snapshot();
};

export const getTheme = async (id) => {
  await ensureLoaded();
  return builtInById.get(id) ?? themes.get(id) ?? null;
};

export const getActiveTheme = async () => {
  await ensureLoaded();
  return activeId ? (builtInById.get(activeId) ?? themes.get(activeId) ?? null) : null;
};

export const getActiveThemeId = async () => {
  await ensureLoaded();
  return activeId;
};

export const themeAssetPath = (id, asset) =>
  isThemeId(id) && isThemeAssetName(asset) ? path.join(themeDir(id), asset) : null;

const snapshotStateForDisk = () => {
  const targetDir = themesDir;
  if (!targetDir) return null;
  const values = {};
  for (const [id, entry] of Object.entries(storedValues)) {
    if ((themes.has(id) || builtInById.has(id)) && Object.keys(entry).length) {
      values[id] = { ...entry };
    }
  }
  return {
    targetDir,
    payload: {
      activeId,
      animate,
      ...(Object.keys(values).length ? { values } : {}),
    },
  };
};

const persistState = (targetGen = persistStateDirtyGen) => {
  const snap = snapshotStateForDisk();
  if (!snap) return Promise.resolve();
  const epoch = storeEpoch;
  return queueWrite(async () => {
    await writeJson(path.join(snap.targetDir, STATE_FILE), snap.payload);
    if (storeEpoch === epoch && targetGen > persistStateFlushedGen) {
      persistStateFlushedGen = targetGen;
    }
  });
};

const persistStateNow = () => {
  clearPersistStateTimer();
  persistStateDirtyGen += 1;
  return persistState(persistStateDirtyGen);
};

const flushPendingState = async () => {
  if (!isStateDirty() || !themesDir) return;
  clearPersistStateTimer();
  await persistState(persistStateDirtyGen);
};

const schedulePersistState = () => {
  if (valuesPersistDebounceMs <= 0) {
    return persistStateNow();
  }
  persistStateDirtyGen += 1;
  clearPersistStateTimer();
  const epoch = storeEpoch;
  persistStateTimer = setTimeout(() => {
    persistStateTimer = null;
    if (storeEpoch !== epoch || !isStateDirty() || !themesDir) return;
    void exclusive(async () => {
      if (storeEpoch !== epoch || !isStateDirty() || !themesDir) return;
      await persistState(persistStateDirtyGen);
    }).catch(() => {});
  }, valuesPersistDebounceMs);
  persistStateTimer.unref?.();
  return Promise.resolve();
};

/** Flush any debounced state writes and coalesced notifications immediately. */
export const flushThemeStore = async () => {
  await exclusive(async () => {
    flushNotify();
    await flushPendingState();
  });
  await writeChain;
};

/**
 * Change the current choice of some of a theme's values (a control, a scene,
 * or the agent). `patch` is `{ name: value }`; null returns one to its
 * default. Returns `{ values, ignored }`: the theme's values now.
 */
export const setThemeValues = (id, patch) => {
  pendingSetValuesCount += 1;
  return exclusive(async () => {
    try {
      if (!isLoaded) await ensureLoaded();
      const theme = builtInById.get(id) ?? themes.get(id);
      if (!theme) throw new Error('That theme no longer exists.');
      const { values, ignored } = checkThemeValuePatch(theme, patch);
      const current = resolveThemeValues(theme, storedValues[id]);
      const changed = Object.entries(values).some(([name, value]) => current[name] !== value);
      if (changed) {
        const next = { ...(storedValues[id] ?? {}) };
        for (const [name, value] of Object.entries(values)) {
          if (value === theme.values[name].default) delete next[name];
          else next[name] = value;
        }
        storedValues[id] = next;
        if (valuesPersistDebounceMs <= 0) {
          await persistStateNow();
        } else {
          schedulePersistState();
        }
        notifyPending = true;
      }
      return { values: resolveThemeValues(theme, storedValues[id]), ignored };
    } finally {
      pendingSetValuesCount = Math.max(0, pendingSetValuesCount - 1);
      if (notifyPending && pendingSetValuesCount === 0) {
        scheduleNotify();
      }
    }
  });
};

/** Every value of a theme back to its default. */
export const resetThemeValues = (id) => exclusive(async () => {
  await ensureLoaded();
  if (!storedValues[id]) {
    await flushPendingState();
    return snapshot();
  }
  delete storedValues[id];
  await persistStateNow();
  notify();
  return snapshot();
});

export const themeValuesFor = async (id) => {
  await ensureLoaded();
  const theme = builtInById.get(id) ?? themes.get(id);
  return theme ? resolveThemeValues(theme, storedValues[id]) : {};
};

/** Apply a theme (or stock: null / 'stock'). */
export const setActiveTheme = (id) => exclusive(async () => {
  await ensureLoaded();
  const next = !id || id === STOCK_THEME_ID ? null : id;
  if (next && !builtInById.has(next) && !themes.has(next)) throw new Error('That theme no longer exists.');
  if (next === activeId) {
    await flushPendingState();
    return snapshot();
  }
  activeId = next;
  await persistStateNow();
  notify();
  return snapshot();
});

/** Play animated scenes and video (true) or show still frames and hide overlays (false). */
export const setThemesAnimate = (value) => exclusive(async () => {
  await ensureLoaded();
  const next = value !== false;
  if (next === animate && animateStored) {
    await flushPendingState();
    return snapshot();
  }
  animate = next;
  animateStored = true;
  await persistStateNow();
  notify();
  return snapshot();
});

/** The old per-window setting, kept only when state.json has none yet (it never overrides a newer choice). */
export const adoptLegacyThemesAnimate = (value) => exclusive(async () => {
  await ensureLoaded();
  if (animateStored) {
    await flushPendingState();
    return snapshot();
  }
  animate = value !== false;
  animateStored = true;
  await persistStateNow();
  notify();
  return snapshot();
});

const appendHistory = async (previous) => {
  const file = path.join(themeDir(previous.id), HISTORY_FILE);
  const history = (await readJson(file)) ?? [];
  const list = Array.isArray(history) ? history : [];
  list.push(previous);
  await writeJson(file, list.slice(-HISTORY_LIMIT));
};

const storeTheme = async (theme, { previous } = {}) => {
  themes.set(theme.id, theme);
  await queueWrite(async () => {
    if (previous) await appendHistory(previous);
    await writeJson(path.join(themeDir(theme.id), THEME_FILE), theme);
  });
};

export const newThemeId = () => `t${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;

/** The theme an agent in `threadId` is shaping: its most recent one. */
export const workingThemeFor = async (threadId) => {
  await ensureLoaded();
  if (!threadId) return null;
  let found = null;
  for (const theme of themes.values()) {
    if (theme.threadId !== threadId) continue;
    if (!found || (theme.updatedAt ?? '') > (found.updatedAt ?? '')) found = theme;
  }
  return found;
};

/**
 * Change a theme (or create one from `base`, a theme to start from) and apply
 * it. `patch` uses mergeTheme's fields. Returns `{ theme, ignored }`.
 */
export const updateTheme = ({ id, patch, threadId, base, activate = true, saved, claim = false }) => exclusive(async () => {
  await ensureLoaded();
  const current = id ? themes.get(id) ?? null : null;
  if (id && !current) throw new Error('That theme no longer exists.');
  // A thread's edit to its working theme, decided before an await (a file
  // import), must not land after another thread took the theme over.
  if (current && !claim && threadId && current.threadId && current.threadId !== threadId) {
    throw new Error('Another thread took this theme over while this change was in progress; nothing changed. Run the call again to start a new working theme, or pass theme_id to take it back.');
  }
  // A theme started from another is a new theme: not the shared one (`published`).
  const start = current ?? (base ? { ...base, id: undefined, builtIn: false, saved: false, revision: 0, createdAt: undefined, published: undefined } : null);
  const themeId = current?.id ?? newThemeId();
  const { theme, ignored } = mergeTheme(start, patch ?? {}, { id: themeId, threadId: (claim ? threadId : current?.threadId) ?? threadId });
  if (!theme) throw new Error('The theme could not be built from those values.');
  if (typeof saved === 'boolean') theme.saved = saved;
  else theme.saved = current?.saved ?? false;
  // Built-in files (a base built-in has none) carry over from a user base.
  if (!current && base && !base.builtIn && base.id && themes.has(base.id)) {
    await copyAssets(base.id, themeId);
  }
  await storeTheme(theme, { previous: current ?? undefined });
  if (activate && activeId !== theme.id) {
    activeId = theme.id;
    await persistStateNow();
  } else {
    await flushPendingState();
  }
  sceneErrors.delete(theme.id);
  notify();
  return { theme, ignored };
});

/** Turn Save on or off (on = listed in Settings and never pruned). */
export const setThemeSaved = (id, saved) => exclusive(async () => {
  await ensureLoaded();
  const theme = themes.get(id);
  if (!theme) throw new Error('That theme no longer exists.');
  await flushPendingState();
  const next = { ...theme, saved: Boolean(saved) };
  await storeTheme(next);
  notify();
  return next;
});

export const renameTheme = (id, name) => exclusive(async () => {
  await ensureLoaded();
  const theme = themes.get(id);
  if (!theme) throw new Error('That theme no longer exists.');
  await flushPendingState();
  const next = sanitizeTheme({ ...theme, name });
  await storeTheme(next);
  notify();
  return next;
});

const copyAssets = async (fromId, toId) => {
  const entries = await fs.readdir(themeDir(fromId)).catch(() => []);
  await fs.mkdir(themeDir(toId), { recursive: true });
  for (const name of entries) {
    if (isThemeAssetName(name)) await fs.copyFile(path.join(themeDir(fromId), name), path.join(themeDir(toId), name));
  }
};

/** A saved copy of any theme (built-ins included) the user can change. */
export const duplicateTheme = (id, { name } = {}) => exclusive(async () => {
  await ensureLoaded();
  const source = builtInById.get(id) ?? themes.get(id);
  if (!source) throw new Error('That theme no longer exists.');
  await flushPendingState();
  const copyId = newThemeId();
  const now = new Date().toISOString();
  const copy = sanitizeTheme({
    ...source,
    id: copyId,
    builtIn: false,
    saved: true,
    threadId: undefined,
    // The copy is not the theme the user shared; where it came from (origin) stays.
    published: undefined,
    name: name ?? `${source.name} copy`,
    createdAt: now,
    updatedAt: now,
    revision: 1,
  });
  if (!source.builtIn) await copyAssets(source.id, copyId);
  await storeTheme(copy);
  notify();
  return copy;
});

export const deleteTheme = (id) => exclusive(async () => {
  await ensureLoaded();
  if (!themes.has(id)) throw new Error('Built-in themes cannot be deleted.');
  themes.delete(id);
  sceneErrors.delete(id);
  const hadValues = Boolean(storedValues[id]);
  delete storedValues[id];
  if (activeId === id || hadValues) {
    if (activeId === id) activeId = null;
    await persistStateNow();
  } else {
    await flushPendingState();
  }
  await queueWrite(() => fs.rm(themeDir(id), { recursive: true, force: true }));
  notify();
  return snapshot();
});

/** Step a theme back to its previous revision. */
export const undoTheme = (id) => exclusive(async () => {
  await ensureLoaded();
  const current = themes.get(id);
  if (!current) throw new Error('That theme no longer exists.');
  const file = path.join(themeDir(id), HISTORY_FILE);
  const history = (await readJson(file)) ?? [];
  const previous = sanitizeTheme(Array.isArray(history) ? history[history.length - 1] : null);
  if (!previous || previous.id !== id) throw new Error('There is nothing to undo for this theme.');
  const restored = {
    ...previous,
    saved: current.saved,
    // Ownership follows the theme now, not the revision (a thread that took it over keeps it).
    threadId: current.threadId,
    // So do the community links (sharing is not an edit).
    published: current.published,
    origin: current.origin,
    name: previous.name,
    revision: (current.revision ?? 1) + 1,
    updatedAt: new Date().toISOString(),
  };
  themes.set(id, restored);
  await queueWrite(async () => {
    await writeJson(file, history.slice(0, -1));
    await writeJson(path.join(themeDir(id), THEME_FILE), restored);
  });
  if (activeId !== id) {
    activeId = id;
    await persistStateNow();
  } else {
    await flushPendingState();
  }
  sceneErrors.delete(id);
  notify();
  return restored;
});

export const canUndoTheme = async (id) => {
  if (!themes.has(id)) return false;
  const history = await readJson(path.join(themeDir(id), HISTORY_FILE));
  return Array.isArray(history) && history.length > 0;
};

/** Remember (or forget, null) that the user shared this theme on durango.sh. Not an undo step. */
export const setThemePublished = (id, published) => exclusive(async () => {
  await ensureLoaded();
  const theme = themes.get(id);
  if (!theme) throw new Error('That theme no longer exists.');
  await flushPendingState();
  const next = sanitizeTheme({ ...theme, published: published ?? undefined });
  await storeTheme(next);
  notify();
  return next;
});

/**
 * Add a community theme: `theme` is the shared manifest, `files` its assets
 * ({ name → bytes }, names already checked), `origin` where it came from. It is
 * saved (in the gallery) under a new id, and applied unless `activate` is false.
 */
export const installTheme = ({ theme: manifest, files, origin, activate = true }) => exclusive(async () => {
  await ensureLoaded();
  const id = newThemeId();
  const now = new Date().toISOString();
  const theme = sanitizeTheme({
    ...manifest,
    id,
    builtIn: false,
    saved: true,
    threadId: undefined,
    published: undefined,
    origin,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });
  if (!theme) throw new Error('That is not a Durango Code theme.');
  await fs.mkdir(themeDir(id), { recursive: true });
  try {
    for (const [name, bytes] of Object.entries(files ?? {})) {
      if (!isThemeAssetName(name)) continue;
      await fs.writeFile(path.join(themeDir(id), name), bytes);
    }
    await storeTheme(theme);
  } catch (error) {
    themes.delete(id);
    await fs.rm(themeDir(id), { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  if (activate) {
    activeId = id;
    await persistStateNow();
  } else {
    await flushPendingState();
  }
  notify();
  return theme;
});

const extensionFor = (mimeOrExt) => {
  const value = String(mimeOrExt ?? '').toLowerCase().replace(/^\./, '');
  if (/png/.test(value)) return 'png';
  if (/jpe?g/.test(value)) return 'jpg';
  if (/webp/.test(value)) return 'webp';
  if (/gif/.test(value)) return 'gif';
  if (/avif/.test(value)) return 'avif';
  if (/mp4/.test(value)) return 'mp4';
  if (/webm/.test(value)) return 'webm';
  if (/mov|quicktime/.test(value)) return 'mov';
  return null;
};

export const THEME_ASSET_MAX_BYTES = 200 * 1024 * 1024;

/** Store bytes as a theme file; returns its name. */
export const writeThemeAsset = async (id, data, mimeOrExt, prefix = 'backdrop') => {
  if (!isThemeId(id)) throw new Error('Bad theme id.');
  const ext = extensionFor(mimeOrExt);
  if (!ext) throw new Error('Only images (png, jpg, webp, gif, avif) and videos (mp4, webm, mov) can be theme files.');
  if (data.length > THEME_ASSET_MAX_BYTES) throw new Error('That file is too large for a theme (200 MB at most).');
  const name = `${prefix}-${Date.now().toString(36)}.${ext}`;
  await fs.mkdir(themeDir(id), { recursive: true });
  await fs.writeFile(path.join(themeDir(id), name), data);
  return name;
};

/** Copy a file on disk into a theme; returns its name. */
export const importThemeAsset = async (id, sourcePath, prefix = 'backdrop') => {
  const stats = await fs.stat(sourcePath).catch(() => null);
  if (!stats?.isFile()) throw new Error(`No file at ${sourcePath}.`);
  if (stats.size > THEME_ASSET_MAX_BYTES) throw new Error('That file is too large for a theme (200 MB at most).');
  return writeThemeAsset(id, await fs.readFile(sourcePath), path.extname(sourcePath), prefix);
};

const POSTER_SOURCE_MAX_BYTES = 60 * 1024 * 1024;

/**
 * The bytes of a video backdrop that still needs a poster, for the renderer to
 * take its first frame from (as a same-origin blob: theme files come over a
 * protocol a canvas cannot export from). Null when there is nothing to do.
 */
export const videoForPoster = async (id, asset) => {
  await ensureLoaded();
  const theme = themes.get(id);
  const backdrop = theme?.backdrop;
  if (!theme || theme.builtIn || backdrop?.type !== 'video' || backdrop.asset !== asset || backdrop.poster) return null;
  const filePath = themeAssetPath(id, asset);
  const stats = filePath ? await fs.stat(filePath).catch(() => null) : null;
  if (!stats?.isFile() || stats.size > POSTER_SOURCE_MAX_BYTES) return null;
  return fs.readFile(filePath);
};

/**
 * Keep the still frame the renderer took from a video backdrop that has no
 * poster, so "still" (animation off, reduced motion) shows an image instead of
 * holding a paused video decoder. Only while that video is still the backdrop
 * and nothing set a poster meanwhile. Not an undo step.
 */
export const setVideoPoster = (id, asset, data) => exclusive(async () => {
  await ensureLoaded();
  const theme = themes.get(id);
  const backdrop = theme?.backdrop;
  if (!theme || theme.builtIn || backdrop?.type !== 'video' || backdrop.asset !== asset || backdrop.poster) return null;
  const bytes = Buffer.from(data);
  if (bytes.length < 64 || bytes.length > 8 * 1024 * 1024 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error('A poster must be a JPEG under 8 MB.');
  }
  const poster = await writeThemeAsset(id, bytes, 'jpg', 'poster');
  const next = sanitizeTheme({ ...theme, backdrop: { ...backdrop, poster } });
  await storeTheme(next);
  notify();
  return poster;
});

/** Script errors a theme's scenes reported in the renderer (for the agent). */
export const recordSceneError = (id, message) => {
  if (!isThemeId(id) || typeof message !== 'string') return;
  const list = sceneErrors.get(id) ?? [];
  if (list.includes(message)) return;
  list.push(message.slice(0, 300));
  sceneErrors.set(id, list.slice(-SCENE_ERROR_LIMIT));
};

export const sceneErrorsFor = (id) => [...(sceneErrors.get(id) ?? [])];
