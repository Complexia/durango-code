import fs from 'node:fs/promises';
import path from 'node:path';

const packages = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex' };
const release = /^\d+\.\d+\.\d+$/;

const packageVersion = async (file, command, globalOnly = false) => {
  try {
    const target = await fs.realpath(file);
    const root = path.dirname(target).endsWith('/bin') ? path.dirname(path.dirname(target)) : path.dirname(target);
    const name = packages[command];
    if (!root.endsWith('/node_modules/' + name)) return null;
    if (globalOnly) {
      const prefix = await fs.realpath(path.dirname(path.dirname(file)));
      if (root !== path.join(prefix, 'lib', 'node_modules', name)) return null;
    }
    const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
    if (manifest.name !== name || typeof manifest.version !== 'string' || !release.test(manifest.version)) return null;
    return manifest.version;
  } catch {
    return null;
  }
};

// A global package update can succeed in a different prefix from the old
// launcher (notably Bun's ~/node_modules links vs Homebrew's npm). Compare
// only recognized packages. Leave custom wrappers, native channels, project
// bins and version-manager shims in control of their own selection.
export const preferredProviderInstall = async (command, first, searchPath, verify) => {
  if (!first || !Object.hasOwn(packages, command) || !first.endsWith('/bin/' + command) ||
      first.includes('/mise/') || first.includes('/node_modules/')) return first;
  const version = await packageVersion(first, command);
  if (!version) return first;
  const dirs = [...new Set(searchPath.split(':').filter((dir) =>
    path.isAbsolute(dir) && dir.endsWith('/bin') && !dir.includes('/mise/') && !dir.includes('/node_modules/')
  ))];
  const candidates = await Promise.all(dirs.map(async (dir) => {
    const file = path.join(dir, command);
    if (file === first) return null;
    // Only consider a global package installed in the bin directory's own prefix.
    const installed = await packageVersion(file, command, true);
    return installed && installed.localeCompare(version, 'en', { numeric: true }) > 0
      ? { file, installed } : null;
  }));
  const newer = candidates.filter(Boolean).sort((a, b) =>
    b.installed.localeCompare(a.installed, 'en', { numeric: true })
  );
  for (const { file, installed } of newer) {
    if (await verify(file, installed)) return file;
  }
  return first;
};
