// The Claude Code build a packaged app downloads when the user has no recent
// one (src/main/claude-runtime.js): the platform package of the Agent SDK the
// app bundles, with the checksum bun.lock pins for it.
const fs = require('node:fs');
const path = require('node:path');

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';

const claudeRuntimeManifest = (codeDir, platform, arch) => {
  const { version } = JSON.parse(
    fs.readFileSync(path.join(codeDir, 'node_modules', SDK_PACKAGE, 'package.json'), 'utf8')
  );
  const name = `${SDK_PACKAGE}-${platform}-${arch}`;
  const lock = fs.readFileSync(path.join(codeDir, 'bun.lock'), 'utf8');
  // "<name>": ["<name>@<version>", "", { … }, "sha512-…"],
  const line = lock.split('\n').find((candidate) => candidate.trim().startsWith(`"${name}": ["${name}@${version}"`));
  const integrity = line?.match(/"(sha512-[A-Za-z0-9+/]+=*)"\],?\s*$/)?.[1];
  if (!integrity) throw new Error(`bun.lock has no checksum for ${name}@${version}. Run bun install.`);
  return {
    version,
    url: `https://registry.npmjs.org/${name}/-/${name.split('/')[1]}-${version}.tgz`,
    integrity,
    executable: platform === 'win32' ? 'claude.exe' : 'claude',
  };
};

module.exports = { claudeRuntimeManifest };
