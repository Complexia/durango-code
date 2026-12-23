import path from 'node:path';
import { readFile, realpath } from 'node:fs/promises';

// mise's npm backend can skip postinstall. Grok's JS bootstrap then prefers
// an old ~/.grok/bin/grok even when the correct platform archive is installed.
// Only repair the active, managed package, never a global or project install.
export const miseGrokPackage = async (binary) => {
  try {
    const resolved = await realpath(binary);
    if (!resolved.endsWith('/node_modules/.bin/grok')) return null;
    const modules = path.dirname(path.dirname(resolved));
    if (!modules.includes('/mise/installs/npm-xai-official-grok/')) return null;
    const directory = await realpath(path.join(modules, '@xai-official/grok'));
    if (!directory.startsWith(modules + '/')) return null;
    const pkg = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
    if (pkg.name !== '@xai-official/grok' || !/^\d+\.\d+\.\d+$/.test(pkg.version) ||
        pkg.scripts?.postinstall !== 'node bin/postinstall.js') return null;
    const script = path.join(directory, 'bin/postinstall.js');
    if (await realpath(script) !== script) return null;
    return { version: pkg.version, script };
  } catch {
    return null;
  }
};

// Keep the JS entry point used by mise's node shim. The local postinstall
// extracts grok-native beside it without touching the user's global Grok.
export const grokLocalInstallEnv = {
  npm_config_global: 'false', npm_config_user_agent: 'mise',
  npm_config_global_prefix: '', npm_config_prefix: '',
};
