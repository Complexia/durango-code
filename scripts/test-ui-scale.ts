import assert from 'node:assert/strict';
import {
  APPEARANCE_SETTINGS_VERSION,
  BASE_UI_ZOOM_FACTOR,
  DEFAULT_UI_SCALE,
  migrateAppearanceSettings,
  UI_SCALE_OPTIONS,
  zoomFactorForUiScale,
} from '../src/shared/ui-scale';
import { defaultAppearanceSettings } from '../src/store/defaults';
import { mergePersistedState } from '../src/store/persistence';
import type { OrionState } from '../src/store/types';

// Default 100% maps to the rebased 1.2x Electron zoom baseline (old 1.1x + one Cmd+Plus).
assert.equal(BASE_UI_ZOOM_FACTOR, 1.2);
assert.equal(DEFAULT_UI_SCALE, 1);
assert.deepEqual([...UI_SCALE_OPTIONS], [0.9, 1, 1.1, 1.2]);
assert.deepEqual(defaultAppearanceSettings, { uiScale: 1, version: APPEARANCE_SETTINGS_VERSION });

// Relative scale -> actual Electron zoom factor.
assert.equal(zoomFactorForUiScale(0.9), 1.08);
assert.equal(zoomFactorForUiScale(1), 1.2);
assert.equal(zoomFactorForUiScale(1.1), 1.32);
assert.equal(zoomFactorForUiScale(1.2), 1.44);
assert.equal(zoomFactorForUiScale(undefined), 1.2);
assert.equal(zoomFactorForUiScale(Number.NaN), 1.2);
assert.equal(zoomFactorForUiScale(0), 1.2);

// v1 -> v2 migration:
// - Missing/empty -> new 100% default.
assert.deepEqual(migrateAppearanceSettings(undefined), { uiScale: 1, version: 2 });
assert.deepEqual(migrateAppearanceSettings(null), { uiScale: 1, version: 2 });
// - Old default (1.1) -> new 100% (1.0 -> 1.2x zoom).
assert.deepEqual(migrateAppearanceSettings({ uiScale: 1.1 }), { uiScale: 1, version: 2 });
// - Explicit smaller choice (1.0) -> 90% (1.08x zoom).
assert.deepEqual(migrateAppearanceSettings({ uiScale: 1 }), { uiScale: 0.9, version: 2 });
// - Explicit 120% (1.2) -> new 100% (1.20x zoom, preserves visual size).
assert.deepEqual(migrateAppearanceSettings({ uiScale: 1.2 }), { uiScale: 1, version: 2 });
// - Explicit 130% (1.3) -> 110% (1.32x zoom, preserves visual size).
assert.deepEqual(migrateAppearanceSettings({ uiScale: 1.3 }), { uiScale: 1.1, version: 2 });

// v2 stores are preserved verbatim (and invalid values fall back to default).
assert.deepEqual(migrateAppearanceSettings({ uiScale: 0.9, version: 2 }), { uiScale: 0.9, version: 2 });
assert.deepEqual(migrateAppearanceSettings({ uiScale: 1.2, version: 2 }), { uiScale: 1.2, version: 2 });
assert.deepEqual(migrateAppearanceSettings({ uiScale: Number.NaN, version: 2 }), { uiScale: 1, version: 2 });

// Store persistence merge applies the v1 -> v2 migration.
const currentStub = {
  appearanceSettings: defaultAppearanceSettings,
} as unknown as OrionState;
const migratedV1Default = mergePersistedState({ appearanceSettings: { uiScale: 1.1 } }, currentStub);
assert.deepEqual(migratedV1Default.appearanceSettings, { uiScale: 1, version: 2 });

const preservedV2 = mergePersistedState({ appearanceSettings: { uiScale: 0.9, version: 2 } }, currentStub);
assert.deepEqual(preservedV2.appearanceSettings, { uiScale: 0.9, version: 2 });

console.log('ui scale: ok');
