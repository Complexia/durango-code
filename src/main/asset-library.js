import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// Local to this installation. An old session cannot reconnect after an off/on cycle.
export function createAssetLibrary(app) {
  const marker = () => path.join(app.getPath('userData'), 'asset-library.enabled');
  let generation;
  function enabled() {
    if (generation === undefined) {
      try {
        const saved = readFileSync(marker(), 'utf8');
        generation = /^[0-9a-f-]{36}$/.test(saved) ? saved : null;
      } catch {
        generation = null;
      }
    }
    return Boolean(generation);
  }

  function setEnabled(value) {
    if (typeof value !== 'boolean') throw new TypeError('Expected a boolean');
    if (value === enabled()) return value;
    const next = value ? randomUUID() : null;
    if (next) writeFileSync(marker(), next, { mode: 0o600 });
    else rmSync(marker(), { force: true });
    generation = next;
    return value;
  }

  function forTurn(input, servers, connectors) {
    if (!enabled() || input.aside || input.codexReview || input.accessMode === 'read-only' ||
        !input.projectPath || !path.isAbsolute(input.projectPath) || [...servers, ...connectors].some(s => s.name === 'asset_library')) {
      return null;
    }
    const dir = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), '.vite', 'build');
    return {
      name: 'asset_library',
      transport: 'stdio',
      command: process.execPath,
      args: [path.join(dir, 'asset-library.cjs'), input.projectPath, marker(), generation],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }
  return { enabled, setEnabled, forTurn };
}
