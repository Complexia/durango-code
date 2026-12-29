import { create } from 'zustand';
import type { ThemeSnapshot, ThemeValue, ThemeValueSpec, UiTheme } from '../../ui-themes.js';

export type UiThemesModule = typeof import('../../ui-themes.js');

// Loaded only when a non-stock theme is active (keeps 60 KB+ ui-themes.js and
// t3-theme-format.js out of the stock-theme startup graph).
let cachedUiThemes: UiThemesModule | null = null;
let uiThemesPromise: Promise<UiThemesModule> | null = null;

export const getCachedUiThemes = (): UiThemesModule | null => cachedUiThemes;

export const loadUiThemes = (): Promise<UiThemesModule> => {
  if (cachedUiThemes) return Promise.resolve(cachedUiThemes);
  if (!uiThemesPromise) {
    uiThemesPromise = import('../../ui-themes.js')
      .then((mod) => {
        cachedUiThemes = mod;
        return mod;
      })
      .catch((error) => {
        uiThemesPromise = null;
        throw error;
      });
  }
  return uiThemesPromise;
};

export const preloadUiThemes = (): void => {
  void loadUiThemes().catch(() => {});
};

// Mirrors ui-themes.js themeValueSpec/coerceThemeValue so themeState stays
// free of the 60 KB+ theme engine on the stock-theme startup path.
const valueSpecFor = (theme: UiTheme, name: string): ThemeValueSpec | undefined =>
  theme?.values && typeof name === 'string' && Object.prototype.hasOwnProperty.call(theme.values, name)
    ? theme.values[name]
    : undefined;

const coerceValueFor = (spec: ThemeValueSpec | undefined, value: unknown): ThemeValue | undefined => {
  if (!spec || typeof spec !== 'object') return undefined;
  if (spec.type === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (value === 'true' || value === 1 || value === '1' || value === 'on') return true;
    if (value === 'false' || value === 0 || value === '0' || value === 'off') return false;
    return spec.default;
  }
  if (spec.type === 'number') {
    const number = typeof value === 'string' && value.trim() ? Number(value) : value;
    if (typeof number !== 'number' || !Number.isFinite(number)) return spec.default;
    return Math.min(spec.max, Math.max(spec.min, number));
  }
  if (spec.type === 'choice' && Array.isArray(spec.options)) {
    const text = value === undefined || value === null ? '' : String(value);
    return spec.options.some((option) => option.value === text) ? text : spec.default;
  }
  return undefined;
};

/**
 * The renderer's copy of the theme store (src/main/ui-themes-store.js): the
 * main process owns themes (agents change them from tool calls), and
 * broadcasts every change; this mirrors the latest snapshot.
 */
type ThemeState = {
  snapshot: ThemeSnapshot | null;
  /** Values changed here and not yet confirmed by the store, by theme id. */
  pendingValues: Record<string, Record<string, ThemeValue>>;
  /** Whether scenes animate (Settings → Themes; kept by the main process so agents can change it too). */
  animate: boolean;
  setAnimate: (animate: boolean) => void;
};

// Before 1.0.206 the setting lived in this window's localStorage; it now lives
// in themes/state.json (ui-themes-store.js), so agents can change it too.
const LEGACY_ANIMATE_KEY = 'durango.themes.animate';

const readLegacyAnimate = () => {
  try {
    return window.localStorage.getItem(LEGACY_ANIMATE_KEY) !== 'off';
  } catch {
    return true;
  }
};

export const useThemeState = create<ThemeState>((set) => ({
  snapshot: null,
  pendingValues: {},
  animate: typeof window === 'undefined' ? true : readLegacyAnimate(),
  setAnimate: (animate) => {
    set({ animate });
    void window.orion?.themes?.setAnimate(animate).catch(() => {});
  },
}));

const applySnapshot = (snapshot: ThemeSnapshot) => {
  if (snapshot.activeId) preloadUiThemes();
  useThemeState.setState({ snapshot, animate: snapshot.animate !== false });
};

let started = false;

/** Load the themes once and follow changes (ThemeLayer calls it at startup). */
export const startThemeSync = () => {
  if (started || typeof window === 'undefined' || !window.orion?.themes) return;
  started = true;
  const api = window.orion.themes;
  api.onChanged(applySnapshot);
  void api.list().then(async (result) => {
    if (!result.ok) return;
    let snapshot = result.value;
    if (snapshot.activeId) preloadUiThemes();
    try {
      if (window.localStorage.getItem(LEGACY_ANIMATE_KEY) !== null) {
        // Main keeps it only if state.json has no setting yet, so it never overrides a newer one.
        const moved = await api.adoptLegacyAnimate(readLegacyAnimate());
        if (moved.ok) {
          snapshot = moved.value;
          window.localStorage.removeItem(LEGACY_ANIMATE_KEY);
        }
      }
    } catch {}
    applySnapshot(snapshot);
  });
};

export const useActiveTheme = (): UiTheme | null =>
  useThemeState((state) => {
    const snapshot = state.snapshot;
    if (!snapshot?.activeId) return null;
    return snapshot.themes.find((theme) => theme.id === snapshot.activeId) ?? null;
  });

export const useThemeById = (id: string | null | undefined): UiTheme | null =>
  useThemeState((state) => (id ? state.snapshot?.themes.find((theme) => theme.id === id) ?? null : null));

/** A URL the renderer can load for one of a theme's files. */
export const themeAssetUrl = (snapshot: ThemeSnapshot | null, theme: UiTheme, asset: string) => {
  if (!snapshot?.dir || theme.builtIn) return '';
  const separator = snapshot.dir.includes('\\') ? '\\' : '/';
  const filePath = [snapshot.dir, theme.id, asset].join(separator);
  return `orion-attachment://local/media?path=${encodeURIComponent(filePath)}&rev=${theme.revision}`;
};

/** Run a theme action; returns the error text, if any (callers toast it). */
export const runThemeAction = async <T,>(
  action: (api: NonNullable<Window['orion']['themes']>) => Promise<{ ok: true; value: T } | { ok: false; error: string }>
): Promise<string | null> => {
  const api = window.orion?.themes;
  if (!api) return 'Themes are not available in this build.';
  try {
    const result = await action(api);
    return result.ok ? null : result.error;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

// --- values and actions -------------------------------------------------------------

const EMPTY_VALUES: Record<string, ThemeValue> = Object.freeze({}) as Record<string, ThemeValue>;
const valuesCache = new Map<string, { stored: unknown; pending: unknown; merged: Record<string, ThemeValue> }>();

/** A theme's current values (store + changes on their way), stable between renders. */
export const useThemeValues = (themeId: string | null | undefined): Record<string, ThemeValue> =>
  useThemeState((state) => {
    if (!themeId) return EMPTY_VALUES;
    const stored = state.snapshot?.values?.[themeId];
    const pending = state.pendingValues[themeId];
    const cached = valuesCache.get(themeId);
    if (cached && cached.stored === stored && cached.pending === pending) return cached.merged;
    const merged = stored || pending ? { ...(stored ?? {}), ...(pending ?? {}) } : EMPTY_VALUES;
    valuesCache.set(themeId, { stored, pending, merged });
    return merged;
  });

const SAVE_DELAY_MS = 160;
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const unsaved = new Map<string, Record<string, ThemeValue>>();

/**
 * Change some of the active theme's values from a control or a scene: shown at
 * once, saved to the store shortly after (a slider drag is one write).
 */
export const setThemeValues = (theme: UiTheme, patch: Record<string, unknown>) => {
  const clean: Record<string, ThemeValue> = {};
  for (const [name, value] of Object.entries(patch)) {
    const next = coerceValueFor(valueSpecFor(theme, name), value);
    if (next !== undefined) clean[name] = next;
  }
  if (!Object.keys(clean).length) return;
  useThemeState.setState((state) => ({
    pendingValues: { ...state.pendingValues, [theme.id]: { ...(state.pendingValues[theme.id] ?? {}), ...clean } },
  }));
  unsaved.set(theme.id, { ...(unsaved.get(theme.id) ?? {}), ...clean });
  const existing = saveTimers.get(theme.id);
  if (existing) clearTimeout(existing);
  saveTimers.set(
    theme.id,
    setTimeout(() => {
      saveTimers.delete(theme.id);
      const values = unsaved.get(theme.id);
      unsaved.delete(theme.id);
      if (!values) return;
      const api = window.orion?.themes;
      if (!api?.setValues) return;
      void api
        .setValues(theme.id, values)
        .catch(() => null)
        .finally(() => {
          // The store's broadcast came first: drop only what this save sent
          // and nothing changed since (a later save may still be on its way).
          useThemeState.setState((state) => {
            const pending = state.pendingValues[theme.id];
            if (!pending) return {};
            const rest = { ...pending };
            for (const [name, value] of Object.entries(values)) if (rest[name] === value) delete rest[name];
            const next = { ...state.pendingValues };
            if (Object.keys(rest).length) next[theme.id] = rest;
            else delete next[theme.id];
            return { pendingValues: next };
          });
        });
    }, SAVE_DELAY_MS)
  );
};

export type SceneEvent = { event: string; detail?: Record<string, unknown> };
type SceneListener = (message: SceneEvent) => void;
const sceneListeners = new Set<SceneListener>();

/** Every scene and HTML widget frame listens here. */
export const addSceneListener = (listener: SceneListener) => {
  sceneListeners.add(listener);
  return () => {
    sceneListeners.delete(listener);
  };
};

export const broadcastScene = (message: SceneEvent) => {
  for (const listener of sceneListeners) listener(message);
};

/** A theme button or a scene's durango.action(): tell every scene and widget. */
export const fireThemeAction = (name: string, detail: unknown = null) =>
  broadcastScene({ event: 'action', detail: { name, detail } });

/** The theme's colors as the app resolves them, for HTML widgets to match. */
export const themeColors = () => {
  const style = getComputedStyle(document.documentElement);
  const out: Record<string, string> = {};
  for (const name of ['accent', 'on-accent', 'text-primary', 'text-secondary', 'text-muted', 'bg-surface', 'bg-elevated', 'bg-hover', 'border-default', 'border-strong', 'font-ui']) {
    const value = style.getPropertyValue(`--${name}`).trim();
    if (value) out[name] = value;
  }
  return out;
};

/** Every value of a theme back to its default (Settings → Themes → Reset). */
export const resetThemeValues = async (theme: UiTheme): Promise<string | null> => {
  const timer = saveTimers.get(theme.id);
  if (timer) clearTimeout(timer);
  saveTimers.delete(theme.id);
  unsaved.delete(theme.id);
  useThemeState.setState((state) => {
    const next = { ...state.pendingValues };
    delete next[theme.id];
    return { pendingValues: next };
  });
  return runThemeAction((api) => api.resetValues(theme.id));
};
