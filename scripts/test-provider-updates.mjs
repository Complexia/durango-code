import { miseGrokPackage } from '../src/main/mise-grok.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, lstat, realpath, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  authenticateAntigravityOverAcp,
  clearCachedAntigravityAcpInfo,
  extractAntigravityAuthCapabilities,
  extractAntigravityPlanTier,
  getCachedAntigravityAcpInfo,
  logoutAntigravityOverAcp,
  probeAntigravityAcpMetadata,
  setAntigravityClientVersion,
  setCachedAntigravityPlanTier,
} from '../src/main/antigravity-models-probe.js';
import {
  antigravitySignInFiles,
  createProviderSignInWatch,
} from '../src/main/provider-sign-in-watch.js';
import {
  isOrchestratorCompositeSlug,
  isOrchestratorSingleAgentFastPath,
  readAntigravityOrchestratorConfig,
  resolveOrchestratorExecutionMode,
  resolveOrchestratorModelRef,
  writeAntigravityOrchestratorConfig,
} from '../src/main/antigravity-settings.js';

import {
  authenticateProviderTool,
  cancelAntigravityLogin,
  checkProviderUpdate,
  checkProviderUpdates,
  detectHeadlessEnvironment,
  detectProvider,
  disposeAntigravityLogin,
  isMiseInstall,
  isNativeClaudeInstall,
  miseToolForPath,
  miseUpgradeCommand,
  parseJsonFromOutput,
  parseProviderAuthStatusOutput,
  providerUpdateCheckPromises,
  providerUpdaterConfigs,
  readClaudeUpdateChannel,
  readCliVersion,
  readCodexLatestVersion,
  readRegistryManifest,
  probeCliVersion,
  resolveAntigravityTerminalAuthArgs,
  resolveMiseTool,
  resolveProviderUpdateCommand,
  startAntigravityLogin,
  submitAntigravityLoginCode,
  updateProviderTool,
} from '../src/main/provider-updates.js';

const kimiConfig = providerUpdaterConfigs.find((config) => config.id === 'kimi');
assert.ok(kimiConfig, 'Kimi updater configuration should exist');
assert.equal(
  'updateTimeoutMs' in kimiConfig,
  false,
  'provider downloads should remain user-controlled instead of timing out'
);

const museConfig = providerUpdaterConfigs.find((config) => config.id === 'muse');
assert.ok(museConfig, 'Muse updater configuration should exist');
assert.deepEqual(
  museConfig.versionEnv,
  { MUSE_NO_AUTO_UPDATE: '1' },
  'routine Muse version reads should disable the launcher update path'
);
assert.equal(
  museConfig.probeUpdateCommand,
  false,
  'the managed Muse update should not invoke the launcher once before progress tracking starts'
);

const codexConfig = providerUpdaterConfigs.find((config) => config.id === 'codex');
assert.ok(codexConfig?.readLatestVersion, 'Codex should verify platform package availability before advertising updates');
assert.equal(
  codexConfig.verifyAfterUpdate,
  true,
  'a Codex update that installs a broken or stale binary should not report success'
);

{
  const incompleteMeta = JSON.stringify({
    version: '0.177.4',
    optionalDependencies: {
      '@openai/codex-darwin-arm64': 'npm:@openai/codex@0.177.4-darwin-arm64',
    },
  });
  assert.equal(
    await readCodexLatestVersion({
      platform: 'darwin',
      arch: 'arm64',
      run: async (command) => {
        if (command.includes('optionalDependencies')) return { stdout: incompleteMeta };
        throw new Error('404 Not Found - @openai/codex@0.177.4-darwin-arm64');
      },
    }),
    null,
    'Codex update check must wait until the platform optional dependency is published'
  );
  assert.equal(
    await readCodexLatestVersion({
      platform: 'darwin',
      arch: 'arm64',
      run: async (command) => {
        if (command.includes('optionalDependencies')) return { stdout: incompleteMeta };
        return { stdout: '' };
      },
    }),
    null,
    'Codex update check must treat an empty npm view version response as unpublished'
  );
  assert.equal(
    await readCodexLatestVersion({
      platform: 'darwin',
      arch: 'arm64',
      run: async (command) => {
        if (command.includes('optionalDependencies')) return { stdout: incompleteMeta };
        assert.deepEqual(command, ['npm', 'view', '@openai/codex@0.177.4-darwin-arm64', 'version']);
        return { stdout: '0.177.4-darwin-arm64\n' };
      },
    }),
    '0.177.4',
    'Codex update check should report the latest version once the platform binary is published'
  );
  // When npm is missing or fails, the registry answers the same question over HTTPS.
  const readManifest = (published) => async (spec) => {
    if (spec === '@openai/codex@latest') return JSON.parse(incompleteMeta);
    assert.equal(spec, '@openai/codex@0.177.4-darwin-arm64');
    return published ? { version: '0.177.4-darwin-arm64' } : null;
  };
  const withoutNpm = {
    platform: 'darwin',
    arch: 'arm64',
    run: async () => {
      throw new Error('command not found: npm');
    },
  };
  assert.equal(await readCodexLatestVersion({ ...withoutNpm, readManifest: readManifest(true) }), '0.177.4');
  assert.equal(await readCodexLatestVersion({ ...withoutNpm, readManifest: readManifest(false) }), null);
  assert.equal(await readCodexLatestVersion({ ...withoutNpm, readManifest: async () => null }), null);
  assert.equal(await readCodexLatestVersion({
    ...withoutNpm, run: async () => ({ stdout: 'invalid' }), readManifest: readManifest(true),
  }), '0.177.4');
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(url);
    return { ok: true, json: async () => ({ version: '1.2.3' }) };
  };
  await readRegistryManifest('@openai/codex@0.177.4-darwin-arm64', { fetchImpl });
  await readRegistryManifest('opencode-ai', { fetchImpl });
  assert.deepEqual(requested, [
    'https://registry.npmjs.org/@openai/codex/0.177.4-darwin-arm64',
    'https://registry.npmjs.org/opencode-ai/latest',
  ]);
}

// Only a CLI the system refuses to run counts as blocked, not a slow or missing one.
for (const [error, blocked] of [
  [{ code: null, signal: 'SIGKILL', killed: true }, true],
  [{ code: 137, signal: null }, true],
  [{ code: 126, signal: null }, true],
  [{ code: null, signal: 'SIGTERM', killed: true }, false],
  [{ code: 127, signal: null }, false],
  [{ code: 1, signal: null }, false],
  [{ code: 1, stderr: 'Error: spawn /home/test/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex ENOENT' }, true],
  [{ code: 1, stderr: 'Error: Missing optional dependency @openai/codex-darwin-arm64' }, true],
]) {
  const probed = await probeCliVersion('codex', undefined, undefined, {
    run: async () => {
      throw Object.assign(new Error('failed'), error);
    },
  });
  assert.deepEqual(probed, { version: null, blocked }, JSON.stringify(error));
}

const claudeConfig = providerUpdaterConfigs.find((config) => config.id === 'claude');
assert.ok(claudeConfig?.readLatestVersion, 'Claude Code should resolve its latest version from its install source');
assert.equal(
  claudeConfig.verifyAfterUpdate,
  true,
  'a Claude Code update that leaves the version unchanged should not report success'
);

const claudeFixtureDir = await mkdtemp(path.join(os.tmpdir(), 'orion-claude-install-'));
const previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
try {
  const versionsDir = path.join(claudeFixtureDir, 'share', 'claude', 'versions');
  const binDir = path.join(claudeFixtureDir, 'bin');
  await mkdir(versionsDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(path.join(versionsDir, '2.1.314'), '#!/bin/sh\n', 'utf8');
  await symlink(path.join(versionsDir, '2.1.314'), path.join(binDir, 'claude'));
  await writeFile(path.join(claudeFixtureDir, 'npm-claude'), '#!/bin/sh\n', 'utf8');
  assert.equal(
    await isNativeClaudeInstall(path.join(binDir, 'claude')),
    true,
    'a claude command linked into claude/versions is a native install'
  );
  assert.equal(
    await isNativeClaudeInstall(path.join(claudeFixtureDir, 'npm-claude')),
    false,
    'other claude commands are package-manager installs'
  );

  // Omarchy runs every agent CLI from mise (shims, or `mise activate` putting
  // installs/<tool>/<version> on PATH), where the CLI's own updater either
  // says to use the package manager (claude) or leaves the mise copy alone
  // (codex).
  const miseInstallDir = path.join(claudeFixtureDir, 'mise', 'installs', 'claude', '2.1.309');
  await mkdir(miseInstallDir, { recursive: true });
  await writeFile(path.join(miseInstallDir, 'claude'), '#!/bin/sh\n', 'utf8');
  await symlink(path.join(miseInstallDir, 'claude'), path.join(binDir, 'mise-linked-claude'));
  for (const commandPath of [
    '/home/user/.local/share/mise/shims/claude',
    '/home/user/.local/share/mise/shims/codex',
    path.join(miseInstallDir, 'claude'),
    path.join(binDir, 'mise-linked-claude'),
  ]) {
    assert.equal(await isMiseInstall(commandPath), true, `${commandPath} is a mise install`);
  }
  assert.equal(await isMiseInstall(path.join(binDir, 'claude')), false, 'a native install is not mise');
  assert.equal(
    await resolveMiseTool(path.join(binDir, 'claude'), 'claude'),
    null,
    'a native install keeps `claude update`'
  );
  assert.deepEqual(miseUpgradeCommand('codex'), ['mise', 'upgrade', 'codex'], 'a mise install updates through mise');

  // `mise ls --json` names the tool that owns the binary, including backend
  // ids whose command differs from the tool name.
  const miseTools = {
    codex: [{ version: '0.50.0', install_path: '/home/u/.local/share/mise/installs/codex/0.50.0' }],
    'npm:@moonshot-ai/kimi-code': [
      { version: '1.2.0', install_path: '/home/u/.local/share/mise/installs/npm-moonshot-ai-kimi-code/1.2.0/' },
    ],
  };
  assert.equal(
    miseToolForPath(miseTools, '/home/u/.local/share/mise/installs/codex/0.50.0/codex'),
    'codex'
  );
  assert.equal(
    miseToolForPath(miseTools, '/home/u/.local/share/mise/installs/npm-moonshot-ai-kimi-code/1.2.0/bin/kimi'),
    'npm:@moonshot-ai/kimi-code'
  );
  assert.equal(
    miseToolForPath(miseTools, '/home/u/.local/share/mise/installs/codex/0.50.01/codex'),
    null,
    'a sibling directory with the same prefix is not the install'
  );
  assert.equal(miseToolForPath(null, '/x'), null);
  const grokRoot = path.join(claudeFixtureDir, 'mise/installs/npm-xai-official-grok');
  const modules = path.join(grokRoot, '1.0.116/node_modules');
  const bin = path.join(modules, '.bin/grok');
  const pkg = path.join(modules, '.mise/grok/node_modules/@xai-official/grok');
  await mkdir(path.dirname(bin), { recursive: true });
  await mkdir(path.join(modules, '@xai-official'));
  await mkdir(path.join(pkg, 'bin'), { recursive: true });
  await symlink('1.0.116', path.join(grokRoot, 'latest'));
  await symlink(pkg, path.join(modules, '@xai-official/grok'));
  await writeFile(bin, '#!/bin/sh\n');
  await writeFile(path.join(pkg, 'bin/postinstall.js'), '');
  const manifest = { name: '@xai-official/grok', version: '1.0.116', scripts: { postinstall: 'node bin/postinstall.js' } };
  await writeFile(path.join(pkg, 'package.json'), JSON.stringify(manifest));
  const active = path.join(grokRoot, 'latest/node_modules/.bin/grok');
  assert.deepEqual(await miseGrokPackage(active), {
    version: '1.0.116', script: path.join(await realpath(pkg), 'bin/postinstall.js'),
  });
  await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ ...manifest, name: 'other' }));
  assert.equal(await miseGrokPackage(active), null);

  process.env.CLAUDE_CONFIG_DIR = path.join(claudeFixtureDir, 'config');
  assert.equal(await readClaudeUpdateChannel(), 'latest', 'the channel defaults to latest');
  await mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  await writeFile(
    path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'),
    JSON.stringify({ autoUpdatesChannel: 'stable' }),
    'utf8'
  );
  assert.equal(await readClaudeUpdateChannel(), 'stable', 'autoUpdatesChannel selects the stable channel');
} finally {
  if (previousClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir;
  await rm(claudeFixtureDir, { recursive: true });
}

const { isTerminalJsonEvent } = await import('../src/main/stream-adapters.js');
assert.equal(
  isTerminalJsonEvent('muse', { payload_type: 'run.terminal.completed' }),
  true,
  'completed Muse runs should use the terminal-event completion path'
);
assert.equal(
  isTerminalJsonEvent('muse', { payload_type: 'run.terminal.failed' }),
  false,
  'failed Muse runs must remain on the non-zero process-exit path'
);
assert.equal(
  isTerminalJsonEvent('grok', { type: 'end' }),
  true,
  'the existing Grok terminal event should remain supported'
);

const fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'orion-provider-update-'));
const fixtureCommand = path.join(fixtureDir, 'slow-provider');

try {
  await writeFile(
    fixtureCommand,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  if [ "\${ORION_TEST_NO_AUTO_UPDATE:-}" != "1" ]; then
    printf 'unmanaged update attempted\n' >&2
    exit 42
  fi
  printf 'Fixture Provider 1.2.3\n'
  exit 0
fi
if [ "$2" = "--help" ]; then
  exit 0
fi
if [ "$1" = "quick" ]; then
  printf 'Downloading provider fixture 100%%\n'
  exit 0
fi
printf 'Downloading provider fixture\n'
sleep 2
`,
    'utf8'
  );
  await chmod(fixtureCommand, 0o755);

  const versionState = await checkProviderUpdate({
    id: 'fixture-version',
    label: 'Fixture Version Provider',
    command: fixtureCommand,
    versionEnv: { ORION_TEST_NO_AUTO_UPDATE: '1' },
  });
  assert.equal(
    versionState.currentVersion,
    '1.2.3',
    'provider checks should pass the non-updating environment to version reads'
  );
  assert.equal(
    await readCliVersion(fixtureCommand),
    null,
    'the fixture should reject an unguarded version read'
  );

  // Claude Code 0.2.30 accepts `update --help` but only prints general
  // help. Any other unrecognised arguments would start interactive chat.
  const legacyCommand = path.join(fixtureDir, 'legacy-claude');
  const legacyLog = path.join(fixtureDir, 'legacy.log');
  const versionFile = path.join(fixtureDir, 'legacy-version');
  await writeFile(versionFile, '0.2.30');
  await writeFile(legacyCommand, `#!/bin/sh
echo "$*" >> '${legacyLog}'
case "$*" in
  --version) cat '${versionFile}' ;;
  --help|"update --help") echo 'Commands:
  config    Manage configuration
  doctor    Check the health of the auto-updater' ;;
  *) exit 42 ;;
esac
`, { mode: 0o755 });
  const legacy = {
    ...claudeConfig,
    command: legacyCommand,
    readLatestVersion: async () => null,
    fallbackInstallCommand: `echo 2.1.358 > '${versionFile}'`,
  };
  assert.equal((await detectProvider(legacy)).auth.label, 'Update required');
  const outdated = await checkProviderUpdate(legacy);
  assert.equal(outdated.updateRequired, true);
  const phases = [];
  const repaired = await updateProviderTool(legacy, outdated.latestVersion, {
    onPhase: (phase) => phases.push(phase),
  });
  assert.equal(repaired.ok, true);
  assert.deepEqual(phases, ['installing', 'verifying']);
  assert.deepEqual((await readFile(legacyLog, 'utf8')).trim().split(/\r?\n/),
    ['--version', '--version', '--help', '--version'],
    'neither detection nor repair should start an interactive Claude session');
  await writeFile(versionFile, '0.2.30');
  const stale = await updateProviderTool({ ...legacy, fallbackInstallCommand: 'exit 0' });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /still on 0\.2\.30/, 'an offline no-op repair must not report success');

  const modernCommand = path.join(fixtureDir, 'modern-cli');
  for (const [config, name] of [[claudeConfig, 'update|upgrade'], [codexConfig, 'update']]) {
    await writeFile(modernCommand, `#!/bin/sh
[ "$*" = "--help" ] || exit 1
echo 'Commands:
  ${name}    Update the CLI'
`, { mode: 0o755 });
    assert.deepEqual(await resolveProviderUpdateCommand({ ...config, command: modernCommand }), ['update']);
    assert.equal(await resolveProviderUpdateCommand({ ...config, command: legacyCommand }), null);
  }

  const crashingCommand = path.join(fixtureDir, 'crashing-codex');
  await writeFile(
    crashingCommand,
    `#!/bin/sh
printf 'Error: Missing optional dependency @openai/codex-darwin-arm64\\nNode.js v22.23.2\\n' >&2
exit 1
`,
    'utf8'
  );
  await chmod(crashingCommand, 0o755);
  assert.equal(
    await readCliVersion(crashingCommand),
    null,
    'a crashing CLI must never be mistaken for an installed version via its Node.js stack trace'
  );

  const npmRoot = path.join(fixtureDir, 'legacy-codex');
  const npmBin = path.join(npmRoot, 'bin', 'codex.js');
  await mkdir(path.dirname(npmBin), { recursive: true });
  await writeFile(path.join(npmRoot, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.100.0' }));
  await writeFile(npmBin, '#!/bin/sh\nexit 126\n', { mode: 0o755 });
  const blocked = await detectProvider({ ...codexConfig, command: npmBin });
  assert.equal(blocked.updateRequired, true);
  assert.equal(blocked.packageVersion, '0.100.0');
  assert.equal(blocked.currentVersion, null, 'package metadata does not prove the binary runs');
  assert.equal(blocked.auth.authenticated, null);

  for (const config of [claudeConfig, codexConfig]) {
    for (const output of [{ stdout: '' }, { stderr: 'temporarily unavailable', failed: true }]) {
      assert.equal(parseProviderAuthStatusOutput(config, output).authenticated, null);
    }
    assert.equal(parseProviderAuthStatusOutput(config, { stdout: 'Not logged in', failed: true }).authenticated, false);
  }

  const blockedRepair = await updateProviderTool({
    ...codexConfig,
    command: crashingCommand,
    fallbackInstallCommand: 'exit 0',
  }, null, { reinstall: true });
  assert.equal(blockedRepair.ok, false, 'a repaired Codex must run even when latest is unknown');
  assert.match(blockedRepair.error, /Could not verify/);

  const disabledLog = path.join(fixtureDir, 'disabled-invoked.log');
  const disabledCommand = path.join(fixtureDir, 'disabled-provider');
  await writeFile(
    disabledCommand,
    `#!/bin/sh
printf 'invoked:%s\n' "$*" >> '${disabledLog}'
exit 0
`,
    'utf8'
  );
  await chmod(disabledCommand, 0o755);
  let latestVersionCalled = false;
  const disabledState = await checkProviderUpdate(
    {
      id: 'fixture-disabled',
      label: 'Disabled Fixture Provider',
      command: disabledCommand,
      statusCommand: ['status'],
      readLatestVersion: async () => {
        latestVersionCalled = true;
        return '9.9.9';
      },
    },
    new Set(['claude'])
  );
  assert.equal(disabledState.enabled, false, 'disabled providers should be marked disabled');
  assert.equal(disabledState.installed, true, 'disabled providers should still report installation via PATH');
  assert.equal(disabledState.updateAvailable, false, 'disabled providers should not flag updates');
  assert.equal(disabledState.currentVersion, null, 'disabled providers should skip version checks');
  assert.equal(latestVersionCalled, false, 'disabled providers should skip network version lookups');
  await assert.rejects(
    readFile(disabledLog, 'utf8'),
    { code: 'ENOENT' },
    'disabled providers must not spawn CLI processes for auth or version checks'
  );

  const disabledMissing = await checkProviderUpdate(
    {
      id: 'fixture-disabled-missing',
      label: 'Disabled Missing Provider',
      command: path.join(fixtureDir, 'definitely-missing-cli'),
      statusCommand: ['status'],
    },
    new Set(['claude'])
  );
  assert.equal(disabledMissing.enabled, false);
  assert.equal(disabledMissing.installed, false);
  assert.equal(disabledMissing.status, 'missing');
  assert.equal(disabledMissing.auth.status, 'missing');

  // Background Antigravity update checks must only inspect local CLI version
  // and the public manifest — never spawning `agy models` or `agy acp`.
  const agyFixtureLog = path.join(fixtureDir, 'agy-update-invoked.log');
  const agyFixtureCommand = path.join(fixtureDir, 'agy-update-fixture');
  await writeFile(
    agyFixtureCommand,
    `#!/bin/sh
printf '%s\n' "$*" >> '${agyFixtureLog}'
if [ "$1" = "--version" ]; then
  printf '1.5.32\n'
  exit 0
fi
if [ "$1" = "models" ]; then
  printf 'gemini-4-neon\tGemini 4 Neon\n'
  exit 0
fi
exit 1
`,
    'utf8'
  );
  await chmod(agyFixtureCommand, 0o755);
  const agyFixtureConfig = {
    id: 'antigravity',
    label: 'Antigravity',
    command: agyFixtureCommand,
    statusCommand: ['models'],
    readLatestVersion: async () => '1.5.33',
  };
  const bgAgyState = await checkProviderUpdate(agyFixtureConfig, null, { background: true });
  assert.equal(bgAgyState.currentVersion, '1.5.32');
  assert.equal(bgAgyState.latestVersion, '1.5.33');
  assert.equal(bgAgyState.updateAvailable, true);
  const bgInvocations = (await readFile(agyFixtureLog, 'utf8')).trim().split(/\r?\n/);
  assert.deepEqual(
    bgInvocations,
    ['--version'],
    'background Antigravity update checks must not invoke `models` or `acp`'
  );

  const fgAgyState = await checkProviderUpdate(agyFixtureConfig, null, { background: false });
  assert.equal(fgAgyState.auth.authenticated, true);
  const fgInvocations = (await readFile(agyFixtureLog, 'utf8')).trim().split(/\r?\n/).slice(bgInvocations.length);
  assert.deepEqual(
    fgInvocations,
    ['--version', 'models'],
    'interactive Antigravity update checks run `--version` and `models` without spawning a second `acp` probe'
  );
  // Subsequent background check reuses the cached interactive auth without re-spawning `models`.
  const bgAgyAfterFg = await checkProviderUpdate(agyFixtureConfig, null, { background: true });
  assert.equal(bgAgyAfterFg.auth.authenticated, true);
  const afterBgInvocations = (await readFile(agyFixtureLog, 'utf8'))
    .trim()
    .split(/\r?\n/)
    .slice(bgInvocations.length + fgInvocations.length);
  assert.deepEqual(afterBgInvocations, ['--version']);

  // `detectProvider` records signed-out Antigravity auth so subsequent background
  // update checks preserve `authenticated: false` (never clobbering onboarding's
  // Credits on-ramp into indeterminate `authenticated: null`), while a live
  // `planTier` takes precedence over an older `authenticated: false` snapshot,
  // and transient errors (`authenticated: null`) are never cached.
  clearCachedAntigravityAcpInfo();
  const signedOutAgyCommand = path.join(fixtureDir, 'agy-signed-out-fixture');
  await writeFile(
    signedOutAgyCommand,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '1.5.32\n'
  exit 0
fi
if [ "$1" = "models" ]; then
  printf 'You are not logged into Antigravity.\n' >&2
  exit 1
fi
exit 1
`,
    'utf8'
  );
  await chmod(signedOutAgyCommand, 0o755);
  const signedOutAgyConfig = {
    id: 'antigravity',
    label: 'Antigravity',
    command: signedOutAgyCommand,
    statusCommand: ['models'],
    readLatestVersion: async () => '1.5.32',
  };
  const detectedSignedOut = await detectProvider(signedOutAgyConfig);
  assert.equal(detectedSignedOut.auth.authenticated, false);
  const bgAfterDetectSignedOut = await checkProviderUpdate(signedOutAgyConfig, null, { background: true });
  assert.equal(
    bgAfterDetectSignedOut.auth.authenticated,
    false,
    'background check after detectProvider must preserve definitive signed-out state'
  );
  // A live ACP planTier from an active turn supersedes the older signed-out snapshot.
  setCachedAntigravityPlanTier({ name: 'Pro', id: 'pro', upgradeUri: null });
  const bgAfterLiveTier = await checkProviderUpdate(signedOutAgyConfig, null, { background: true });
  assert.equal(
    bgAfterLiveTier.auth.authenticated,
    true,
    'live cached ACP planTier must take precedence over an older authenticated:false snapshot'
  );
  // Clearing ACP info bumps auth generation and invalidates the cached auth snapshot + probedTier.
  clearCachedAntigravityAcpInfo();
  assert.equal(getCachedAntigravityAcpInfo().probedTier, false);
  const bgAfterClear = await checkProviderUpdate(signedOutAgyConfig, null, { background: true });
  assert.equal(bgAfterClear.auth.authenticated, null);

  // Transient/empty-output probe (`status: 'unknown'`) must not overwrite a
  // cached definitive auth snapshot.
  const emptyErrorAgyCommand = path.join(fixtureDir, 'agy-empty-error-fixture');
  await writeFile(
    emptyErrorAgyCommand,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '1.5.32\n'
  exit 0
fi
exit 0
`,
    'utf8'
  );
  await chmod(emptyErrorAgyCommand, 0o755);
  await checkProviderUpdate(agyFixtureConfig, null, { background: false });
  const unknownFg = await checkProviderUpdate(
    {
      id: 'antigravity',
      label: 'Antigravity',
      command: emptyErrorAgyCommand,
      statusCommand: ['models'],
      readLatestVersion: async () => '1.5.32',
    },
    null,
    { background: false }
  );
  assert.equal(unknownFg.auth.status, 'unknown');
  const bgAfterUnknown = await checkProviderUpdate(agyFixtureConfig, null, { background: true });
  assert.equal(
    bgAfterUnknown.auth.authenticated,
    true,
    'indeterminate status:unknown probe must not overwrite cached authenticated snapshot'
  );
  clearCachedAntigravityAcpInfo();

  // `checkProviderUpdates` deduplication: background callers join an in-flight
  // foreground check, while foreground callers do not join an in-flight background check.
  const fakeFg = new Promise(() => {});
  const fakeBg = new Promise(() => {});
  providerUpdateCheckPromises.set('antigravity|fg', fakeFg);
  assert.equal(
    checkProviderUpdates({ enabledProviderIds: ['antigravity'], background: true }),
    fakeFg,
    'background checkProviderUpdates must reuse an in-flight foreground check'
  );
  assert.equal(
    checkProviderUpdates({ enabledProviderIds: ['antigravity'], background: false }),
    fakeFg,
    'foreground checkProviderUpdates must reuse an in-flight foreground check'
  );
  providerUpdateCheckPromises.delete('antigravity|fg');
  providerUpdateCheckPromises.set('antigravity|bg', fakeBg);
  assert.equal(
    checkProviderUpdates({ enabledProviderIds: ['antigravity'], background: true }),
    fakeBg,
    'background checkProviderUpdates must reuse an in-flight background check'
  );
  providerUpdateCheckPromises.delete('antigravity|bg');

  // Antigravity `login --status` fast local auth check (signed in with email,
  // signed out exit 1, and automatic fallback to `models` on older CLIs).
  const agyLoginStatusLog = path.join(fixtureDir, 'agy-login-status.log');
  const agyLoginStatusCommand = path.join(fixtureDir, 'agy-login-status-fixture');
  await writeFile(
    agyLoginStatusCommand,
    `#!/bin/sh
printf '%s\n' "$*" >> '${agyLoginStatusLog}'
if [ "$1" = "login" ] && [ "$2" = "--status" ]; then
  printf 'Signed in as dev@example.com (Google OAuth).\n'
  exit 0
fi
exit 1
`,
    'utf8'
  );
  await chmod(agyLoginStatusCommand, 0o755);
  const agyLoginStatusRes = await detectProvider({
    id: 'antigravity',
    label: 'Antigravity',
    command: agyLoginStatusCommand,
    statusCommand: ['login', '--status'],
    statusFallbackCommand: ['models'],
  });
  assert.equal(agyLoginStatusRes.auth.authenticated, true);
  assert.equal(agyLoginStatusRes.auth.label, 'Signed in');
  assert.equal(agyLoginStatusRes.auth.detail, 'Signed in as dev@example.com (Google OAuth).');
  assert.deepEqual(
    (await readFile(agyLoginStatusLog, 'utf8')).trim().split(/\r?\n/),
    ['login --status'],
    'fast `login --status` avoids invoking `agy models`'
  );

  const agyLoginSignedOutCommand = path.join(fixtureDir, 'agy-login-signed-out-fixture');
  await writeFile(
    agyLoginSignedOutCommand,
    `#!/bin/sh
if [ "$1" = "login" ] && [ "$2" = "--status" ]; then
  printf 'Not signed in.\n' >&2
  exit 1
fi
exit 1
`,
    'utf8'
  );
  await chmod(agyLoginSignedOutCommand, 0o755);
  const agyLoginSignedOutRes = await detectProvider({
    id: 'antigravity',
    label: 'Antigravity',
    command: agyLoginSignedOutCommand,
    statusCommand: ['login', '--status'],
    statusFallbackCommand: ['models'],
  });
  assert.equal(agyLoginSignedOutRes.auth.authenticated, false);
  assert.equal(agyLoginSignedOutRes.auth.status, 'unauthenticated');

  const agyLegacyFallbackLog = path.join(fixtureDir, 'agy-legacy-fallback.log');
  const agyLegacyFallbackCommand = path.join(fixtureDir, 'agy-legacy-fallback-fixture');
  await writeFile(
    agyLegacyFallbackCommand,
    `#!/bin/sh
printf '%s\n' "$*" >> '${agyLegacyFallbackLog}'
if [ "$1" = "login" ] && [ "$2" = "--status" ]; then
  printf 'flag provided but not defined: -status\n' >&2
  exit 2
fi
if [ "$1" = "models" ]; then
  printf 'gemini-4-neon-high\tGemini Neon (High)\n'
  exit 0
fi
exit 1
`,
    'utf8'
  );
  await chmod(agyLegacyFallbackCommand, 0o755);
  const agyLegacyFallbackRes = await detectProvider({
    id: 'antigravity',
    label: 'Antigravity',
    command: agyLegacyFallbackCommand,
    statusCommand: ['login', '--status'],
    statusFallbackCommand: ['models'],
  });
  assert.equal(agyLegacyFallbackRes.auth.authenticated, true);
  assert.deepEqual(
    (await readFile(agyLegacyFallbackLog, 'utf8')).trim().split(/\r?\n/),
    ['login --status', 'models'],
    'falls back to `agy models` when older `agy` rejects `login --status`'
  );
  clearCachedAntigravityAcpInfo();

  const controller = new AbortController();
  const chunks = [];
  const result = await updateProviderTool(
    {
      id: 'fixture',
      label: 'Fixture Provider',
      command: fixtureCommand,
      updateCommands: [['upgrade']],
    },
    null,
    {
      signal: controller.signal,
      onOutput: ({ chunk }) => {
        chunks.push(chunk);
        if (chunk.includes('Downloading provider fixture')) controller.abort();
      },
    }
  );

  assert.equal(result.ok, false, 'an aborted update should not report success');
  assert.equal(result.cancelled, true, 'the updater should distinguish user cancellation from failure');
  assert.equal(result.error, 'Fixture Provider update cancelled.');
  assert.match(
    result.output,
    /Downloading provider fixture/,
    'captured updater progress should remain available for diagnostics'
  );
  assert.match(chunks.join(''), /Downloading provider fixture/);

  const completedChunks = [];
  const completed = await updateProviderTool(
    {
      id: 'fixture',
      label: 'Fixture Provider',
      command: fixtureCommand,
      updateCommands: [['quick']],
    },
    null,
    {
      onOutput: ({ chunk }) => completedChunks.push(chunk),
    }
  );
  assert.equal(completed.ok, true, 'a streaming update should complete without a deadline');

  const managedLog = path.join(fixtureDir, 'managed.log');
  const managed = await updateProviderTool(
    {
      id: 'fixture',
      label: 'Fixture Provider',
      command: fixtureCommand,
      packageName: 'fixture-package-that-must-not-be-installed',
      updateCommands: [['quick']],
      resolveManagedUpdateCommand: async () => `printf managed > '${managedLog}'; exit 3`,
    },
    null
  );
  assert.equal(
    await readFile(managedLog, 'utf8'),
    'managed',
    "a package manager's update command replaces the CLI's own"
  );
  assert.equal(managed.ok, false, 'a failed package-manager update is reported');
  assert.doesNotMatch(
    managed.output ?? '',
    /npm/,
    'a package-manager install is not reinstalled from npm when its update fails'
  );
  assert.match(completedChunks.join(''), /100%/, 'live progress should be emitted before completion');
} finally {
  await rm(fixtureDir, { recursive: true });
}

// Antigravity ACP plan tier, authMethods, authenticate, and auth/logout
{
  assert.deepEqual(
    extractAntigravityPlanTier({
      _meta: {
        antigravity: {
          tier: { name: 'Google AI Ultra', id: 'g1-ultra-tier', upgradeUri: '' },
        },
      },
    }),
    { name: 'Google AI Ultra', id: 'g1-ultra-tier', upgradeUri: null },
    'empty upgradeUri (e.g. Ultra) should be omitted as null'
  );
  assert.deepEqual(
    extractAntigravityPlanTier({
      _meta: {
        antigravity: {
          tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: 'https://one.google.com/ai' },
        },
      },
    }),
    { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: 'https://one.google.com/ai' },
    'valid https:// upgradeUri should be preserved'
  );
  assert.deepEqual(
    extractAntigravityPlanTier({
      _meta: {
        antigravity: {
          tier: { name: 'Free', id: 'free-tier', upgradeUri: 'javascript:alert(1)' },
        },
      },
    }),
    { name: 'Free', id: 'free-tier', upgradeUri: null },
    'non-https upgradeUri must be rejected'
  );
  assert.equal(extractAntigravityPlanTier({}), null);

  assert.deepEqual(
    extractAntigravityAuthCapabilities({
      agentCapabilities: { auth: { logout: {} } },
      authMethods: [
        { id: 'oauth-personal', name: 'Log in with Google', description: 'Personal account' },
        { id: 'oauth-business', name: 'Log in with Gemini Enterprise', description: 'Enterprise SSO' },
        { id: 'gemini-api-key', name: 'Gemini API key', description: 'Developer API key' },
        { id: 'agent-platform', name: 'Gemini Enterprise Agent Platform', description: 'Vertex ADC' },
        { id: 'oauth-personal', name: 'Duplicate ignored' },
      ],
    }),
    {
      supportsLogout: true,
      authMethods: [
        { id: 'oauth-personal', name: 'Log in with Google', description: 'Personal account' },
        { id: 'oauth-business', name: 'Log in with Gemini Enterprise', description: 'Enterprise SSO' },
        { id: 'gemini-api-key', name: 'Gemini API key', description: 'Developer API key' },
        { id: 'agent-platform', name: 'Gemini Enterprise Agent Platform', description: 'Vertex ADC' },
      ],
    }
  );

  const makeFakeAcpSpawn = (responder) => () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stderr.resume = () => {};
    child.stdin = {
      write: (line) => {
        const msg = JSON.parse(line);
        queueMicrotask(() => {
          const reply = responder(msg);
          if (reply) {
            child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...reply })}\n`);
          }
        });
        return true;
      },
    };
    return child;
  };

  clearCachedAntigravityAcpInfo();
  const removedProbeSessions = [];
  const probedMeta = await probeAntigravityAcpMetadata({
    spawnProcess: makeFakeAcpSpawn((msg) => {
      if (msg.method === 'initialize') {
        return {
          result: {
            agentCapabilities: { auth: { logout: {} } },
            authMethods: [
              { id: 'oauth-personal', name: 'Log in with Google' },
              { id: 'gemini-api-key', name: 'Gemini API key' },
            ],
          },
        };
      }
      if (msg.method === 'session/new') {
        return {
          result: {
            sessionId: 'meta-probe-1',
            _meta: { antigravity: { tier: { name: 'Google AI Ultra', id: 'g1-ultra-tier', upgradeUri: '' } } },
          },
        };
      }
      return { result: {} };
    }),
    terminateProcess: async () => {},
    removeSessionFiles: async (info) => {
      removedProbeSessions.push(info.sessionId);
    },
  });
  assert.equal(probedMeta.ok, true);
  assert.equal(probedMeta.authenticated, true);
  assert.equal(probedMeta.supportsLogout, true);
  assert.equal(probedMeta.planTier?.name, 'Google AI Ultra');
  assert.equal(probedMeta.planTier?.upgradeUri, null);
  assert.deepEqual(
    probedMeta.authMethods.map((m) => m.id),
    ['oauth-personal', 'gemini-api-key']
  );
  assert.deepEqual(removedProbeSessions, ['meta-probe-1']);
  assert.equal(getCachedAntigravityAcpInfo().planTier?.name, 'Google AI Ultra');

  // ACP authenticate sends methodId and handles both success and error.
  const sentAuthParams = [];
  const authOk = await authenticateAntigravityOverAcp({
    methodId: 'agent-platform',
    spawnProcess: makeFakeAcpSpawn((msg) => {
      if (msg.method === 'initialize') return { result: { agentCapabilities: {} } };
      if (msg.method === 'authenticate') {
        sentAuthParams.push(msg.params);
        return { result: {} };
      }
      return { result: {} };
    }),
    terminateProcess: async () => {},
  });
  assert.equal(authOk.ok, true);
  assert.deepEqual(sentAuthParams, [{ methodId: 'agent-platform' }]);

  const authFail = await authenticateAntigravityOverAcp({
    methodId: 'gemini-api-key',
    spawnProcess: makeFakeAcpSpawn((msg) => {
      if (msg.method === 'initialize') return { result: { agentCapabilities: {} } };
      if (msg.method === 'authenticate') {
        return { error: { code: -32000, message: 'GEMINI_API_KEY is not set' } };
      }
      return { result: {} };
    }),
    terminateProcess: async () => {},
  });
  assert.equal(authFail.ok, false);
  assert.match(authFail.error, /GEMINI_API_KEY/);

  // ACP auth/logout clears cached tier when supported and fails cleanly when unsupported.
  let logoutCalled = false;
  const logoutOk = await logoutAntigravityOverAcp({
    spawnProcess: makeFakeAcpSpawn((msg) => {
      if (msg.method === 'initialize') return { result: { agentCapabilities: { auth: { logout: {} } } } };
      if (msg.method === 'auth/logout') {
        logoutCalled = true;
        return { result: {} };
      }
      return { result: {} };
    }),
    terminateProcess: async () => {},
  });
  assert.equal(logoutOk.ok, true);
  assert.equal(logoutCalled, true);
  assert.equal(getCachedAntigravityAcpInfo().planTier, null, 'logout should clear cached plan tier');

  const logoutUnsupported = await logoutAntigravityOverAcp({
    spawnProcess: makeFakeAcpSpawn((msg) => {
      if (msg.method === 'initialize') return { result: { agentCapabilities: {} } };
      return { result: {} };
    }),
    terminateProcess: async () => {},
  });
  assert.equal(logoutUnsupported.ok, false);
  assert.match(logoutUnsupported.error, /does not support ACP sign-out/i);

  // Auth generation counter prevents an in-flight probe from before logout /
  // account switch from overwriting the invalidated cache with stale tier data.
  clearCachedAntigravityAcpInfo();
  let releaseStaleSessionNew;
  const staleSessionGate = new Promise((resolve) => {
    releaseStaleSessionNew = resolve;
  });
  const inFlightProbe = probeAntigravityAcpMetadata({
    spawnProcess: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stderr.resume = () => {};
      child.stdin = Object.assign(new EventEmitter(), {
        write: (line) => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            queueMicrotask(() => {
              child.stdout.emit(
                'data',
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    agentCapabilities: { auth: { logout: {} } },
                    authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
                  },
                })}\n`
              );
            });
          } else if (msg.method === 'session/new') {
            void staleSessionGate.then(() => {
              child.stdout.emit(
                'data',
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    sessionId: 'stale-probe-sess',
                    _meta: {
                      antigravity: { tier: { name: 'Google AI Ultra', id: 'g1-ultra-tier', upgradeUri: '' } },
                    },
                  },
                })}\n`
              );
            });
          }
          return true;
        },
      });
      return child;
    },
    terminateProcess: async () => {},
    removeSessionFiles: async () => {},
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  clearCachedAntigravityAcpInfo({ keepAuthCapabilities: true });
  releaseStaleSessionNew();
  const staleResult = await inFlightProbe;
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.stale, true);
  assert.equal(
    getCachedAntigravityAcpInfo().planTier,
    null,
    'a probe started before logout must never overwrite the cleared cache with the old account tier'
  );

  // Async EPIPE error emitted on child.stdin must reject cleanly without crashing.
  let stdinTerminated = 0;
  const stdinErrProbe = await probeAntigravityAcpMetadata({
    spawnProcess: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stderr.resume = () => {};
      child.stdin = Object.assign(new EventEmitter(), {
        write: () => {
          queueMicrotask(() => {
            child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
          });
          return true;
        },
      });
      return child;
    },
    terminateProcess: async () => {
      stdinTerminated += 1;
    },
    removeSessionFiles: async () => {},
  });
  assert.equal(stdinErrProbe.ok, false);
  assert.match(stdinErrProbe.error, /EPIPE/i);
  assert.equal(stdinTerminated, 1, 'stdin error should still run process cleanup');

  // Client version in ACP initialize uses configured desktop version.
  const initVersions = [];
  setAntigravityClientVersion('1.0.244');
  await probeAntigravityAcpMetadata({
    includeTier: false,
    spawnProcess: makeFakeAcpSpawn((msg) => {
      if (msg.method === 'initialize') {
        initVersions.push(msg.params?.clientInfo?.version);
        return { result: { agentCapabilities: {}, authMethods: [] } };
      }
      return { result: {} };
    }),
    terminateProcess: async () => {},
    removeSessionFiles: async () => {},
  });
  assert.deepEqual(initVersions, ['1.0.244']);
  setAntigravityClientVersion(null);
}

// Sign-in watch: expanded Antigravity paths & missing-dir ancestor fallback
{
  const watchRoot = await mkdtemp(path.join(os.tmpdir(), 'orion-sign-in-watch-'));
  try {
    const paths = antigravitySignInFiles({}, watchRoot);
    assert.deepEqual(paths, [
      path.join(watchRoot, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      path.join(watchRoot, '.gemini', 'antigravity-cli', 'settings.json'),
      path.join(watchRoot, '.gemini', 'settings.json'),
      path.join(watchRoot, '.gemini', 'config.json'),
      path.join(watchRoot, '.gemini', 'config', 'config.json'),
      path.join(watchRoot, '.config', 'gcloud', 'application_default_credentials.json'),
    ]);

    const adcOverride = antigravitySignInFiles(
      { GOOGLE_APPLICATION_CREDENTIALS: '/custom/adc.json' },
      watchRoot
    );
    assert.equal(adcOverride.at(-1), '/custom/adc.json');

    const seenChanges = [];
    const watcher = createProviderSignInWatch({
      files: () => ({ antigravity: paths }),
      minIntervalMs: 0,
      debounceMs: 25,
      onChange: (ids) => seenChanges.push(ids),
    });

    // Baseline check with missing dirs must not throw and must not fire onChange.
    assert.deepEqual(await watcher.check(), []);
    await watcher.start();
    assert.ok(watcher.watchedDirCount() >= 1, 'should safely fall back to watching existing ancestor directory');

    // Creating a missing directory and writing settings.json should be detected.
    await mkdir(path.join(watchRoot, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(path.join(watchRoot, '.gemini', 'antigravity-cli', 'settings.json'), '{"auth":"api"}', 'utf8');
    assert.deepEqual(await watcher.check({ force: true }), ['antigravity']);

    // Creating `antigravity-oauth-token` (sign-in) triggers a change, rewriting it
    // in place (routine hourly OAuth access-token refresh) does NOT, and deleting
    // it (sign-out) triggers a change again.
    const oauthTokenPath = path.join(watchRoot, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    await writeFile(oauthTokenPath, '{"access_token":"tok-1"}', 'utf8');
    assert.deepEqual(await watcher.check({ force: true }), ['antigravity']);
    await writeFile(oauthTokenPath, '{"access_token":"tok-2-refreshed-longer-payload"}', 'utf8');
    assert.deepEqual(
      await watcher.check({ force: true }),
      [],
      'in-place OAuth access-token refreshes must not trigger sign-in watch'
    );
    await rm(oauthTokenPath, { force: true });
    assert.deepEqual(
      await watcher.check({ force: true }),
      ['antigravity'],
      'removing antigravity-oauth-token on sign-out must still trigger sign-in watch'
    );

    // Writing Vertex ADC should also trigger a change.
    await mkdir(path.join(watchRoot, '.config', 'gcloud'), { recursive: true });
    await writeFile(
      path.join(watchRoot, '.config', 'gcloud', 'application_default_credentials.json'),
      '{"type":"authorized_user"}',
      'utf8'
    );
    assert.deepEqual(await watcher.check({ force: true }), ['antigravity']);
    assert.ok(seenChanges.length >= 4);

    watcher.close();
    assert.equal(watcher.watchedDirCount(), 0, 'close() should release all fs watchers');
  } finally {
    await rm(watchRoot, { recursive: true, force: true });
  }
}

// Antigravity Orchestrator settings.json: atomic read/write, mode 0600, symlink rejection,
// unknown key preservation, malformed JSON protection, single-agent fast-path detection.
{
  const orchRoot = await mkdtemp(path.join(os.tmpdir(), 'orion-agy-orchestrator-'));
  const settingsFile = path.join(orchRoot, '.gemini', 'antigravity-cli', 'settings.json');
  const sampleModels = [
    { slug: 'gemini-4-neon', label: 'Gemini 4 Neon', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
    { slug: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
    { slug: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' },
  ];
  try {
    // Missing settings.json reads cleanly as unset defaults.
    const emptyRead = await readAntigravityOrchestratorConfig({ homeDir: orchRoot, models: sampleModels });
    assert.equal(emptyRead.ok, true);
    assert.equal(emptyRead.exists, false);
    assert.equal(emptyRead.planner, null);
    assert.equal(emptyRead.executor, null);
    assert.equal(emptyRead.singleAgentFastPath, false);

    // Seed existing settings.json with unrelated keys and verify they survive writes verbatim.
    await mkdir(path.dirname(settingsFile), { recursive: true });
    await writeFile(
      settingsFile,
      JSON.stringify({
        colorScheme: 'tokyo night',
        trustedWorkspaces: ['/workspace/demo'],
        permissions: { allow: ['read_file'] },
      }),
      'utf8'
    );

    const writeTwoPhase = await writeAntigravityOrchestratorConfig({
      homeDir: orchRoot,
      planner: 'gemini-4-neon-xhigh',
      executor: 'gemini-4-neon-medium',
      models: sampleModels,
    });
    assert.equal(writeTwoPhase.ok, true);
    assert.equal(writeTwoPhase.planner, 'gemini-4-neon-xhigh');
    assert.equal(writeTwoPhase.executor, 'gemini-4-neon-medium');
    assert.equal(
      writeTwoPhase.singleAgentFastPath,
      false,
      'distinct effort levels of same model family must remain two-phase plan-and-execute'
    );

    // Verify unknown keys preserved, 0600 permissions, and no stray temp files.
    const onDisk = JSON.parse(await readFile(settingsFile, 'utf8'));
    assert.equal(onDisk.colorScheme, 'tokyo night');
    assert.deepEqual(onDisk.trustedWorkspaces, ['/workspace/demo']);
    assert.deepEqual(onDisk.permissions, { allow: ['read_file'] });
    assert.deepEqual(onDisk.orchestrator, {
      planner: 'gemini-4-neon-xhigh',
      executor: 'gemini-4-neon-medium',
    });
    if (process.platform !== 'win32') {
      const stat = await lstat(settingsFile);
      assert.equal(stat.mode & 0o777, 0o600, 'settings.json must be written with 0600 permissions');
    }
    const dirEntries = await readdir(path.dirname(settingsFile));
    assert.deepEqual(dirEntries, ['settings.json'], 'atomic write must not leave temp files behind');

    // Matching model + effort triggers single-agent fast path (including slug vs label and bare family slug equivalence).
    const writeSame = await writeAntigravityOrchestratorConfig({
      homeDir: orchRoot,
      planner: 'gemini-4-neon-high',
      executor: 'gemini-4-neon-high',
      models: sampleModels,
    });
    assert.equal(writeSame.ok, true);
    assert.equal(writeSame.singleAgentFastPath, true);
    assert.equal(writeSame.executionMode, 'single-agent');
    assert.equal(
      isOrchestratorSingleAgentFastPath('Gemini 4 Neon (High)', 'gemini-4-neon-high', sampleModels),
      true
    );
    assert.equal(
      isOrchestratorSingleAgentFastPath('gemini-4-neon', 'gemini-4-neon-high', sampleModels),
      true,
      'bare family slug must resolve to its default effort and match explicit default effort slug'
    );
    assert.equal(
      isOrchestratorSingleAgentFastPath('Gemini 4 Neon (High)', 'Gemini 4 Neon (Low)', sampleModels),
      false
    );
    assert.equal(resolveOrchestratorModelRef('Gemini 4 Neon (Extra High)', sampleModels)?.effort, 'xhigh');
    assert.equal(resolveOrchestratorExecutionMode(null, null, sampleModels), 'default');
    assert.equal(
      resolveOrchestratorExecutionMode('gemini-4-neon-high', null, sampleModels),
      'unknown',
      'single customized role must report unknown instead of claiming two-phase'
    );
    assert.equal(
      resolveOrchestratorExecutionMode(null, 'gemini-4-neon-low', sampleModels),
      'unknown'
    );
    assert.equal(
      resolveOrchestratorExecutionMode('gemini-4-neon-high', 'gemini-4-neon-low', sampleModels),
      'two-phase'
    );

    // Partial patch saves: updating only one role leaves the other untouched,
    // and two concurrent partial updates serialize cleanly without clobbering each other.
    const onlyPlannerPatch = await writeAntigravityOrchestratorConfig({
      homeDir: orchRoot,
      planner: 'gemini-4-neon-xhigh',
      models: sampleModels,
    });
    assert.equal(onlyPlannerPatch.ok, true);
    assert.equal(onlyPlannerPatch.planner, 'gemini-4-neon-xhigh');
    assert.equal(onlyPlannerPatch.executor, 'gemini-4-neon-high', 'omitted executor must stay untouched');

    const [concurrentPlanner, concurrentExecutor] = await Promise.all([
      writeAntigravityOrchestratorConfig({
        homeDir: orchRoot,
        planner: 'gemini-4-neon-low',
        models: sampleModels,
      }),
      writeAntigravityOrchestratorConfig({
        homeDir: orchRoot,
        executor: 'gemini-4-hydrogen',
        models: sampleModels,
      }),
    ]);
    assert.equal(concurrentPlanner.ok, true);
    assert.equal(concurrentExecutor.ok, true);
    const afterConcurrent = await readAntigravityOrchestratorConfig({
      homeDir: orchRoot,
      models: sampleModels,
    });
    assert.equal(afterConcurrent.ok, true);
    assert.equal(afterConcurrent.planner, 'gemini-4-neon-low');
    assert.equal(afterConcurrent.executor, 'gemini-4-hydrogen');
    assert.equal(afterConcurrent.executionMode, 'two-phase');

    // External edit conflict detection refuses to clobber concurrent external CLI edits.
    const externalEditJson = `${JSON.stringify({ colorScheme: 'external-cli-theme', orchestrator: { planner: 'gemini-4-neon-xhigh' } }, null, 2)}\n`;
    const conflictResult = await writeAntigravityOrchestratorConfig({
      homeDir: orchRoot,
      executor: 'gemini-4-neon-medium',
      models: sampleModels,
      _beforeRename: async ({ settingsPath }) => {
        await writeFile(settingsPath, externalEditJson, 'utf8');
      },
    });
    assert.equal(conflictResult.ok, false);
    assert.equal(conflictResult.conflict, true);
    assert.equal(
      await readFile(settingsFile, 'utf8'),
      externalEditJson,
      'external CLI edit must not be clobbered on conflict'
    );
    assert.deepEqual(
      await readdir(path.dirname(settingsFile)),
      ['settings.json'],
      'conflict abort must clean up temporary files'
    );

    // Composite orchestrator slugs and invalid types/control chars are rejected.
    assert.equal(isOrchestratorCompositeSlug('gemini-pro-orchestrator-neon'), true);
    assert.equal(isOrchestratorCompositeSlug('gemini-4-neon-high'), false);
    assert.equal(
      (await writeAntigravityOrchestratorConfig({ homeDir: orchRoot, planner: 'gemini-pro-orchestrator-neon', executor: null })).ok,
      false
    );
    assert.equal(
      (await writeAntigravityOrchestratorConfig({ homeDir: orchRoot, planner: 'bad\u0000model', executor: null })).ok,
      false
    );

    // Clearing both planner and executor removes "orchestrator" cleanly while keeping other keys.
    const cleared = await writeAntigravityOrchestratorConfig({
      homeDir: orchRoot,
      planner: null,
      executor: null,
      models: sampleModels,
    });
    assert.equal(cleared.ok, true);
    const afterClear = JSON.parse(await readFile(settingsFile, 'utf8'));
    assert.equal('orchestrator' in afterClear, false);
    assert.equal(afterClear.colorScheme, 'external-cli-theme');

    // Blank / 0-byte and whitespace-only settings.json must be refused without overwriting.
    for (const blankContent of ['', '   \n\t  ']) {
      await writeFile(settingsFile, blankContent, 'utf8');
      const blankRead = await readAntigravityOrchestratorConfig({ homeDir: orchRoot });
      assert.equal(blankRead.ok, false, 'blank settings.json must be treated as invalid JSON');
      const blankWrite = await writeAntigravityOrchestratorConfig({
        homeDir: orchRoot,
        planner: 'gemini-4-neon-high',
      });
      assert.equal(blankWrite.ok, false, 'must refuse to overwrite blank settings.json');
      assert.equal(
        await readFile(settingsFile, 'utf8'),
        blankContent,
        'blank settings.json must stay byte-identical'
      );
    }

    // Malformed settings.json is refused without overwriting.
    const corruptContent = '{not valid json';
    await writeFile(settingsFile, corruptContent, 'utf8');
    const corruptRead = await readAntigravityOrchestratorConfig({ homeDir: orchRoot });
    assert.equal(corruptRead.ok, false);
    const corruptWrite = await writeAntigravityOrchestratorConfig({
      homeDir: orchRoot,
      planner: 'gemini-4-neon-high',
      executor: null,
    });
    assert.equal(corruptWrite.ok, false);
    assert.equal(await readFile(settingsFile, 'utf8'), corruptContent, 'malformed JSON must stay byte-identical');

    // Symlink at settings.json must be rejected for both read and write (via O_NOFOLLOW).
    const symlinkTarget = path.join(orchRoot, 'outside.json');
    await writeFile(symlinkTarget, '{"secret":true}', 'utf8');
    await rm(settingsFile);
    await symlink(symlinkTarget, settingsFile);
    assert.equal((await readAntigravityOrchestratorConfig({ homeDir: orchRoot })).ok, false);
    assert.equal(
      (await writeAntigravityOrchestratorConfig({ homeDir: orchRoot, planner: 'gemini-4-neon-high', executor: null })).ok,
      false
    );
    assert.equal(await readFile(symlinkTarget, 'utf8'), '{"secret":true}', 'symlink target must not be modified');

    // Symlinked parent ancestor (~/.gemini) must be rejected for both read and write.
    const ancestorHome = path.join(orchRoot, 'symlink-ancestor-home');
    const externalGemini = path.join(orchRoot, 'external-gemini');
    await mkdir(path.join(externalGemini, 'antigravity-cli'), { recursive: true });
    await writeFile(
      path.join(externalGemini, 'antigravity-cli', 'settings.json'),
      '{"external":true}\n',
      'utf8'
    );
    await mkdir(ancestorHome, { recursive: true });
    await symlink(externalGemini, path.join(ancestorHome, '.gemini'));
    assert.equal((await readAntigravityOrchestratorConfig({ homeDir: ancestorHome })).ok, false);
    assert.equal(
      (await writeAntigravityOrchestratorConfig({ homeDir: ancestorHome, planner: 'gemini-4-neon-high' })).ok,
      false
    );
    assert.equal(
      await readFile(path.join(externalGemini, 'antigravity-cli', 'settings.json'), 'utf8'),
      '{"external":true}\n',
      'symlinked ancestor target must never be modified'
    );
  } finally {
    await rm(orchRoot, { recursive: true, force: true });
  }
}

// Headless / `_meta["terminal-auth"]` / `terminal-login` auth capabilities, structured status
// (no raw terminal text leakage), strict methodId dispatch, attemptId binding, and process-tree cleanup.
{
  // Capability extraction supports both ACP `type: "terminal"` + `args` and `_meta["terminal-auth"]`,
  // and rejects malformed terminal-auth metadata as a whole instead of silently stripping bad args.
  const extracted = extractAntigravityAuthCapabilities({
    agentCapabilities: { auth: { logout: {} } },
    authMethods: [
      { id: 'oauth-personal', name: 'Log in with Google' },
      {
        id: 'terminal-login',
        name: 'Log in from the terminal',
        description: 'Works over SSH',
        type: 'terminal',
        args: ['--login'],
      },
      {
        id: 'meta-terminal',
        name: 'Meta Terminal Login',
        _meta: {
          'terminal-auth': {
            command: 'agy',
            args: ['acp', '--login'],
            label: 'Terminal Auth',
          },
        },
      },
      {
        id: 'malformed-terminal',
        name: 'Malformed Terminal',
        _meta: {
          'terminal-auth': {
            command: 'agy',
            args: ['--login', '--evil\u0007'],
          },
        },
      },
      {
        id: 'bad-arg-order',
        name: 'Bad Arg Order',
        type: 'terminal',
        args: ['--login', 'acp'],
      },
    ],
  });
  assert.equal(extracted.supportsLogout, true);
  assert.deepEqual(extracted.authMethods[1].terminalAuth, { args: ['--login'] });
  assert.equal(extracted.authMethods[1].type, 'terminal');
  assert.deepEqual(extracted.authMethods[2].terminalAuth, {
    command: 'agy',
    args: ['acp', '--login'],
    label: 'Terminal Auth',
  });
  assert.equal(
    extracted.authMethods[3].terminalAuth,
    undefined,
    'malformed terminal-auth metadata must be rejected as a whole'
  );
  assert.equal(
    extracted.authMethods[4].terminalAuth,
    undefined,
    'unsupported terminal-auth arg sequence must be rejected as a whole'
  );

  // `probeAntigravityAcpMetadata` advertises `auth.terminal` + `_meta["terminal-auth"]`.
  let observedCaps = null;
  clearCachedAntigravityAcpInfo();
  await probeAntigravityAcpMetadata({
    includeTier: false,
    spawnProcess: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = Object.assign(new EventEmitter(), { resume: () => {} });
      child.stdin = Object.assign(new EventEmitter(), {
        write: (line) => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            observedCaps = msg.params?.clientCapabilities;
            queueMicrotask(() => {
              child.stdout.emit(
                'data',
                Buffer.from(
                  `${JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: {
                      agentCapabilities: { auth: { logout: {} } },
                      authMethods: [
                        { id: 'terminal-login', name: 'Log in from the terminal', type: 'terminal', args: ['--login'] },
                      ],
                    },
                  })}\n`
                )
              );
            });
          }
          return true;
        },
      });
      return child;
    },
    terminateProcess: async () => {},
    removeSessionFiles: async () => {},
  });
  assert.equal(observedCaps?.auth?.terminal, true);
  assert.equal(observedCaps?._meta?.['terminal-auth'], true);
  assert.equal(getCachedAntigravityAcpInfo().authMethods[0]?.id, 'terminal-login');
  assert.deepEqual(getCachedAntigravityAcpInfo().authMethods[0]?.terminalAuth, { args: ['--login'] });

  // Headless environment detection for Linux SSH / no DISPLAY vs desktop.
  assert.deepEqual(detectHeadlessEnvironment({}, 'linux'), { headless: true, ssh: false, noDisplay: true });
  assert.deepEqual(detectHeadlessEnvironment({ DISPLAY: ':0', SSH_CONNECTION: '1.2.3.4 22' }, 'linux'), {
    headless: true,
    ssh: true,
    noDisplay: false,
  });
  assert.deepEqual(detectHeadlessEnvironment({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), {
    headless: false,
    ssh: false,
    noDisplay: false,
  });

  // Terminal-auth command validation strictly allows only `agy` + exact supported login arg sequences.
  assert.deepEqual(resolveAntigravityTerminalAuthArgs({ args: ['--login'] }), {
    ok: true,
    command: 'agy',
    args: ['acp', '--login'],
  });
  assert.deepEqual(resolveAntigravityTerminalAuthArgs({ command: '/usr/local/bin/agy', args: ['acp', '--login'] }), {
    ok: true,
    command: 'agy',
    args: ['acp', '--login'],
  });
  assert.equal(resolveAntigravityTerminalAuthArgs({ command: '/bin/sh', args: ['-c', 'id'] }).ok, false);
  assert.equal(resolveAntigravityTerminalAuthArgs({ command: 'agy', args: ['--dangerously-skip-permissions'] }).ok, false);
  assert.equal(resolveAntigravityTerminalAuthArgs({ command: 'agy', args: [] }).ok, false);
  assert.equal(resolveAntigravityTerminalAuthArgs({ command: 'agy', args: ['acp'] }).ok, false);
  assert.equal(resolveAntigravityTerminalAuthArgs({ command: 'agy', args: ['--login', 'acp'] }).ok, false);
  assert.equal(resolveAntigravityTerminalAuthArgs({ command: 'agy', args: ['--login', '--login'] }).ok, false);
  assert.equal(resolveAntigravityTerminalAuthArgs({ command: 'agy', args: '--login' }).ok, false);

  // Strict methodId dispatch: headless: true must NEVER hijack non-terminal ACP methods into terminal-login.
  for (const nonTerminalMethod of ['oauth-business', 'gemini-api-key', 'agent-platform']) {
    let acpCalledWith = null;
    let terminalCalled = false;
    const dispatched = await authenticateProviderTool('antigravity', {
      methodId: nonTerminalMethod,
      headless: true,
      _resolveCommandPath: async () => '/usr/local/bin/agy',
      _startLogin: async () => {
        terminalCalled = true;
        return { result: { ok: true }, completion: null };
      },
      _authenticateOverAcp: async ({ methodId }) => {
        acpCalledWith = methodId;
        return { ok: true, methodId };
      },
    });
    assert.equal(dispatched.result.ok, true);
    assert.equal(terminalCalled, false, `headless: true must not redirect ${nonTerminalMethod} to terminal-login`);
    assert.equal(acpCalledWith, nonTerminalMethod);
  }

  // Interactive terminal-login start -> URL extraction -> structured status only (no raw secrets/OSC) ->
  // attemptId binding -> code submission -> completion.
  const progressEvents = [];
  let submittedStdin = '';
  const makeFakeLoginSpawn = ({
    exitCode = 0,
    hangOnSubmit = false,
    pid = 0,
    ignoreSigterm = false,
    emitSecrets = false,
    failBeforeUrl = false,
  } = {}) => {
    return ({ args }) => {
      assert.deepEqual(args, ['acp', '--login']);
      const child = Object.assign(new EventEmitter(), {
        pid,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        stdin: {
          write: (data) => {
            submittedStdin += data;
            if (!hangOnSubmit) {
              queueMicrotask(() => child.emit('exit', exitCode, null));
            }
            return true;
          },
        },
        kill: (sig = 'SIGTERM') => {
          if (sig === 'SIGTERM' && ignoreSigterm) return;
          queueMicrotask(() => child.emit('exit', null, sig));
        },
      });
      queueMicrotask(() => {
        if (emitSecrets) {
          child.stderr.emit(
            'data',
            Buffer.from(
              '\u001b]0;secret-osc-title\u0007refresh_token=1//top-secret-refresh client_secret=GOCSPX-top-secret-client\n'
            )
          );
        }
        if (failBeforeUrl) {
          child.emit('exit', 1, null);
          return;
        }
        child.stdout.emit(
          'data',
          Buffer.from(
            'Open this URL in your browser:\nhttps://accounts.google.com/o/oauth2/v2/auth?client_id=test&scope=email\nPaste authorization code: '
          )
        );
      });
      return child;
    };
  };

  const started = await startAntigravityLogin({
    methodId: 'terminal-login',
    headless: true,
    ownerId: 101,
    terminalAuth: { args: ['--login'] },
    env: { SSH_TTY: '/dev/pts/1' },
    platform: 'linux',
    onProgress: (ev) => progressEvents.push(ev),
    spawnProcess: makeFakeLoginSpawn({ exitCode: 0, emitSecrets: true }),
  });
  assert.equal(started.result.ok, true);
  assert.equal(started.result.codeRequired, true);
  assert.equal(started.result.headless, true);
  assert.equal(started.result.ssh, true);
  assert.ok(typeof started.result.attemptId === 'string' && started.result.attemptId.length > 0);
  assert.equal('terminalOutput' in started.result, false, 'start result must never include raw terminalOutput');
  assert.equal(
    started.result.url,
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&scope=email'
  );

  // Stale attemptId or wrong ownerId cannot submit or cancel the active login.
  const staleSubmit = await submitAntigravityLoginCode('4/valid-auth-code', {
    attemptId: 'stale-attempt-id',
    ownerId: 101,
  });
  assert.equal(staleSubmit.ok, false);
  assert.equal(staleSubmit.stale, true);
  assert.equal(submittedStdin, '');

  const wrongOwnerSubmit = await submitAntigravityLoginCode('4/valid-auth-code', {
    attemptId: started.result.attemptId,
    ownerId: 999,
  });
  assert.equal(wrongOwnerSubmit.ok, false);
  assert.equal(wrongOwnerSubmit.stale, true);
  assert.equal(submittedStdin, '');

  const staleCancel = cancelAntigravityLogin({ attemptId: 'stale-attempt-id', ownerId: 101 });
  assert.equal(staleCancel.ignored, true);

  // Reject newline/control chars without writing to stdin.
  const badCode = await submitAntigravityLoginCode('abc\ndef', {
    attemptId: started.result.attemptId,
    ownerId: 101,
  });
  assert.equal(badCode.ok, false);
  assert.equal(submittedStdin, '');

  // Valid code with matching attemptId + ownerId completes cleanly.
  const submitted = await submitAntigravityLoginCode('4/valid-auth-code', {
    attemptId: started.result.attemptId,
    ownerId: 101,
  });
  assert.equal(submitted.ok, true);
  assert.equal(submittedStdin, '4/valid-auth-code\n');
  assert.deepEqual(await started.completion, { ok: true, code: 0, signal: null });
  const statuses = progressEvents.map((ev) => ev.status);
  assert.ok(statuses.includes('starting'));
  assert.ok(statuses.includes('waiting_for_code'));
  assert.ok(statuses.includes('authenticating'));
  assert.ok(statuses.includes('authenticated'));
  // Secret-bearing terminal text and OSC sequences must NEVER appear in any onProgress event.
  const serializedProgress = JSON.stringify(progressEvents);
  assert.doesNotMatch(serializedProgress, /refresh_token/i);
  assert.doesNotMatch(serializedProgress, /client_secret/i);
  assert.doesNotMatch(serializedProgress, /top-secret/i);
  assert.doesNotMatch(serializedProgress, /secret-osc-title/i);
  assert.doesNotMatch(serializedProgress, /\u001b/);
  for (const ev of progressEvents) {
    assert.equal('output' in ev, false, 'onProgress must never forward raw terminal output');
    assert.equal(ev.attemptId, started.result.attemptId);
  }

  // Secret-bearing stderr on failed login must NEVER leak into user-facing error messages.
  const failedProgress = [];
  const failedStart = await startAntigravityLogin({
    methodId: 'terminal-login',
    onProgress: (ev) => failedProgress.push(ev),
    spawnProcess: makeFakeLoginSpawn({ exitCode: 1, emitSecrets: true, failBeforeUrl: true }),
  });
  assert.equal(failedStart.result.ok, false);
  const failedBlob = JSON.stringify({ result: failedStart.result, progress: failedProgress });
  assert.doesNotMatch(failedBlob, /refresh_token/i);
  assert.doesNotMatch(failedBlob, /client_secret/i);
  assert.doesNotMatch(failedBlob, /top-secret/i);
  assert.doesNotMatch(failedBlob, /secret-osc-title/i);

  // Cancellation with non-zero PID that ignores SIGTERM (and leaves a child in the process group)
  // must send SIGTERM to -pid, probe with signal 0, and escalate to SIGKILL on -pid.
  const killCalls = [];
  let groupAlive = true;
  let cancelChildRef = null;
  const fakeKillProcess = (targetPid, sig) => {
    killCalls.push([targetPid, sig]);
    if (sig === 0) {
      if (!groupAlive) {
        const err = new Error('ESRCH');
        err.code = 'ESRCH';
        throw err;
      }
      return true;
    }
    if (sig === 'SIGTERM') {
      // Simulate group leader exiting on SIGTERM while a grandchild in -pid stays alive.
      queueMicrotask(() => cancelChildRef?.emit('exit', null, 'SIGTERM'));
      return true;
    }
    if (sig === 'SIGKILL') {
      groupAlive = false;
      return true;
    }
    return true;
  };
  const cancelStart = await startAntigravityLogin({
    methodId: 'terminal-login',
    platform: 'linux',
    forceKillDelayMs: 30,
    killProcess: fakeKillProcess,
    spawnProcess: (opts) => {
      cancelChildRef = makeFakeLoginSpawn({ hangOnSubmit: true, pid: 42424, ignoreSigterm: true })(opts);
      return cancelChildRef;
    },
  });
  assert.equal(cancelStart.result.ok, true);
  assert.deepEqual(cancelAntigravityLogin({ attemptId: cancelStart.result.attemptId }), { ok: true });
  const cancelOutcome = await cancelStart.completion;
  assert.equal(cancelOutcome.ok, false);
  assert.equal(cancelOutcome.cancelled, true);
  // Wait briefly for the SIGKILL escalation timer to fire for surviving grandchildren in -42424.
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(
    killCalls.some(([pid, sig]) => pid === -42424 && sig === 'SIGTERM'),
    'POSIX cancel must send SIGTERM to -pid'
  );
  assert.ok(
    killCalls.some(([pid, sig]) => pid === -42424 && sig === 0),
    'POSIX cancel must check whether process group -pid is still alive'
  );
  assert.ok(
    killCalls.some(([pid, sig]) => pid === -42424 && sig === 'SIGKILL'),
    'POSIX cancel must escalate to SIGKILL on -pid when process group survives leader exit'
  );
  assert.equal((await submitAntigravityLoginCode('late-code')).ok, false);

  // Windows cancel falls back to taskkill /PID <pid> /T /F when the process ignores SIGTERM.
  const winTaskkills = [];
  const winStart = await startAntigravityLogin({
    methodId: 'terminal-login',
    platform: 'win32',
    forceKillDelayMs: 25,
    runWindowsTaskkill: (pid) => winTaskkills.push(pid),
    spawnProcess: makeFakeLoginSpawn({ hangOnSubmit: true, pid: 51515, ignoreSigterm: true }),
  });
  assert.equal(winStart.result.ok, true);
  disposeAntigravityLogin();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(winTaskkills, [51515], 'Windows cancel/shutdown must invoke taskkill /PID <pid> /T /F');

  // Submit timeout cleans up the process without hanging.
  const timeoutKillCalls = [];
  const timeoutStart = await startAntigravityLogin({
    methodId: 'terminal-login',
    platform: 'linux',
    forceKillDelayMs: 20,
    killProcess: (pid, sig) => {
      timeoutKillCalls.push([pid, sig]);
      if (sig === 0) {
        const err = new Error('ESRCH');
        err.code = 'ESRCH';
        throw err;
      }
    },
    spawnProcess: makeFakeLoginSpawn({ hangOnSubmit: true, pid: 61616 }),
  });
  assert.equal(timeoutStart.result.ok, true);
  const timedOut = await submitAntigravityLoginCode('slow-code', {
    attemptId: timeoutStart.result.attemptId,
    timeoutMs: 120,
  });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /did not confirm/i);
  assert.ok(timeoutKillCalls.some(([pid, sig]) => pid === -61616 && sig === 'SIGTERM'));

  // Guard: Antigravity UI components must never use native <select> elements.
  for (const rel of [
    '../src/app/AntigravityProviderPanel.tsx',
    '../src/app/AntigravityThreadOverrides.tsx',
    '../src/app/ProviderAuthCodePrompt.tsx',
  ]) {
    const src = await readFile(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /<select\b/i, `${rel} must use custom SelectMenu instead of native <select>`);
  }
  // Claude auth status parsing: multi-line JSON with shell chatter / stderr warnings
  // must remain authenticated, and logged-out JSON with non-zero exit must classify
  // cleanly as unauthenticated rather than "Status unavailable".
  const noisyLoggedInStdout = `Welcome from .zprofile\n{\n  "loggedIn": true,\n  "authMethod": "claude.ai",\n  "email": "user@example.com"\n}\n`;
  assert.equal(parseJsonFromOutput(noisyLoggedInStdout)?.loggedIn, true);
  const claudeLoggedIn = parseProviderAuthStatusOutput(claudeConfig, {
    stdout: noisyLoggedInStdout,
    stderr: 'Warning: some shell notice',
  });
  assert.equal(claudeLoggedIn.authenticated, true);
  assert.equal(claudeLoggedIn.status, 'authenticated');
  assert.equal(claudeLoggedIn.detail, 'user@example.com');

  const claudeLoggedOutExit1 = parseProviderAuthStatusOutput(claudeConfig, {
    stdout: '{\n  "loggedIn": false,\n  "authMethod": "none"\n}\n',
    stderr: '',
    failed: true,
    errorMessage: 'Command failed with exit code 1',
  });
  assert.equal(claudeLoggedOutExit1.authenticated, false);
  assert.equal(claudeLoggedOutExit1.status, 'unauthenticated');
  assert.equal(claudeLoggedOutExit1.label, 'Not authenticated');

  // Grok uses fast `grok whoami` with `grok models` fallback on older CLIs.
  const grokConfig = providerUpdaterConfigs.find((entry) => entry.id === 'grok');
  assert.deepEqual(grokConfig?.statusCommand, ['whoami']);
  assert.deepEqual(grokConfig?.statusFallbackCommand, ['models']);
  const grokWhoamiOk = parseProviderAuthStatusOutput(grokConfig, {
    stdout: '✓ Logged in as user@example.com\n',
    stderr: '',
    failed: false,
  });
  assert.equal(grokWhoamiOk.authenticated, true);
  assert.equal(grokWhoamiOk.status, 'authenticated');
  assert.equal(grokWhoamiOk.detail, '✓ Logged in as user@example.com');

  const grokSignedOut = parseProviderAuthStatusOutput(grokConfig, {
    stdout: '',
    stderr: 'Error: Not signed in. Run `grok login` to authenticate.\n',
    failed: true,
  });
  assert.equal(grokSignedOut.authenticated, false);
  assert.equal(grokSignedOut.status, 'unauthenticated');

  const grokModelsFallbackOk = parseProviderAuthStatusOutput(grokConfig, {
    stdout: 'You are logged in with x.ai.\n\nDefault model: grok-4.7\n',
    stderr: '',
    failed: false,
  });
  assert.equal(grokModelsFallbackOk.authenticated, true);
  assert.equal(grokModelsFallbackOk.status, 'authenticated');
}

console.log('Provider update regression tests passed.');
