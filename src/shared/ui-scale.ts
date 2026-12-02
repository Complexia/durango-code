/**
 * UI zoom baseline and relative Text size scaling (Settings → Appearance → Text size).
 *
 * Previously the default window zoom factor was 1.1; pressing Cmd+Plus once
 * (Electron `zoomLevel += 0.5`) multiplied that by sqrt(1.2) ≈ 1.0954 to ~1.205.
 * Rebasing 100% onto 1.2 (exact Electron `zoomLevel = 1`) makes that single-`+`
 * zoom level the new default everywhere: initial launch, Settings → Text size,
 * and View → Actual Size (Cmd/Ctrl+0).
 */
export const BASE_UI_ZOOM_FACTOR = 1.2;

export const APPEARANCE_SETTINGS_VERSION = 2;

export const UI_SCALE_OPTIONS = [0.9, 1, 1.1, 1.2] as const;

export const DEFAULT_UI_SCALE = 1;

const LEGACY_V1_DEFAULT_UI_SCALE = 1.1;

export type UiScaleOption = (typeof UI_SCALE_OPTIONS)[number];

export type AppearanceSettingsShape = {
  uiScale: number;
  version?: number;
};

const nearestUiScaleOption = (value: number): UiScaleOption => {
  let best: UiScaleOption = UI_SCALE_OPTIONS[0];
  let bestDistance = Math.abs(value - best);
  for (const option of UI_SCALE_OPTIONS) {
    const distance = Math.abs(value - option);
    if (distance < bestDistance) {
      best = option;
      bestDistance = distance;
    }
  }
  return best;
};

/** Converts a relative UI scale (1 = 100%) to the actual Electron webFrame zoom factor. */
export const zoomFactorForUiScale = (uiScale: number | undefined | null): number => {
  const scale =
    typeof uiScale === 'number' && Number.isFinite(uiScale) && uiScale > 0 ? uiScale : DEFAULT_UI_SCALE;
  return Number((BASE_UI_ZOOM_FACTOR * scale).toFixed(4));
};

/**
 * Forward-migrates stored appearance settings from v1 (raw Electron zoom factors
 * `[1, 1.1, 1.2, 1.3]` with `1.1` default) to v2 (relative scales `[0.9, 1, 1.1, 1.2]`
 * anchored on `BASE_UI_ZOOM_FACTOR = 1.2` as 100%).
 */
export const migrateAppearanceSettings = (
  persisted: Partial<AppearanceSettingsShape> | undefined | null
): { uiScale: number; version: number } => {
  if (!persisted || typeof persisted !== 'object') {
    return { uiScale: DEFAULT_UI_SCALE, version: APPEARANCE_SETTINGS_VERSION };
  }
  const rawScale = persisted.uiScale;
  if ((persisted.version ?? 1) >= APPEARANCE_SETTINGS_VERSION) {
    const uiScale =
      typeof rawScale === 'number' && Number.isFinite(rawScale) && rawScale > 0
        ? rawScale
        : DEFAULT_UI_SCALE;
    return { uiScale, version: APPEARANCE_SETTINGS_VERSION };
  }
  // v1 store: users on the old default (1.1) move to the new 100% (1.0 -> 1.2x).
  // Users who explicitly picked another v1 option keep an equivalent physical size
  // (1.0 -> 0.9 = 1.08x, 1.2 -> 1.0 = 1.20x, 1.3 -> 1.1 = 1.32x).
  if (
    typeof rawScale !== 'number' ||
    !Number.isFinite(rawScale) ||
    rawScale <= 0 ||
    Math.abs(rawScale - LEGACY_V1_DEFAULT_UI_SCALE) < 1e-6
  ) {
    return { uiScale: DEFAULT_UI_SCALE, version: APPEARANCE_SETTINGS_VERSION };
  }
  return {
    uiScale: nearestUiScaleOption(rawScale / BASE_UI_ZOOM_FACTOR),
    version: APPEARANCE_SETTINGS_VERSION,
  };
};
