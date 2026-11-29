import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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
} from '../src/main/antigravity-models-probe.js';
import {
  antigravitySignInFiles,
  createProviderSignInWatch,
} from '../src/main/provider-sign-in-watch.js';
import {
  isOrchestratorCompositeSlug,
  isOrchestratorSingleAgentFastPath,
  readAntigravityOrchestratorConfig,
  resolveOrchestratorModelRef,
  writeAntigravityOrchestratorConfig,
} from '../src/main/antigravity-settings.js';

import {
  cancelAntigravityLogin,
  checkProviderUpdate,
  detectHeadlessEnvironment,
  isMiseInstall,
  isNativeClaudeInstall,
  miseToolForPath,
  miseUpgradeCommand,
  providerUpdaterConfigs,
  readClaudeUpdateChannel,
  readCliVersion,
  resolveAntigravityTerminalAuthArgs,
  resolveMiseTool,
  sanitizeAntigravityAuthOutput,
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
  assert.match(miseUpgradeCommand('codex'), /mise upgrade 'codex'$/, 'a mise install updates through mise');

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

const streamAdapterSource = (await readFile(
  new URL('../src/main/stream-adapters.js', import.meta.url),
  'utf8'
))
  .replace("import { shell } from 'electron';", 'const shell = { openExternal: async () => {} };')
  .replace("from './mcp-apps.js'", `from '${new URL('../src/main/mcp-apps.js', import.meta.url).href}'`);
const { isTerminalJsonEvent } = await import(
  `data:text/javascript;base64,${Buffer.from(streamAdapterSource).toString('base64')}`
);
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

const mainSource = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');
const appSource = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
const appUpdaterSource = await readFile(new URL('../src/main/app-updater.js', import.meta.url), 'utf8');
const providerUpdateCadence = appSource.match(
  /const PROVIDER_UPDATE_CHECK_INTERVAL_MS = ([^;]+);/
)?.[1];
const appUpdateCadence = appUpdaterSource.match(
  /appUpdateCheckTimer = setInterval\(runScheduledAppUpdateCheck, ([^)]+)\);/
)?.[1];
assert.equal(
  providerUpdateCadence,
  appUpdateCadence,
  'provider update checks should use the same two-hour cadence as app update checks'
);
assert.match(
  appSource,
  /const PROVIDER_UPDATE_BOOT_DELAY_MS = \d[\d_]*;/,
  'initial provider update check should be delayed past startup'
);
assert.match(
  appSource,
  /window\.setTimeout\(\(\) => \{\s*if \(!providerUpdatesCheckedOnceRef\.current && !providerUpdatesCheckingRef\.current\) \{\s*void refreshProviderUpdates\(\);\s*\}\s*\}, PROVIDER_UPDATE_BOOT_DELAY_MS\);/,
  'initial provider update check should run after PROVIDER_UPDATE_BOOT_DELAY_MS once hydrated'
);
assert.match(
  appSource,
  /const providerUpdatesSeqRef = useRef\(0\);[\s\S]*?if \(seq !== providerUpdatesSeqRef\.current\) return;/,
  'provider update refreshes should guard against stale out-of-order responses'
);
assert.match(
  appSource,
  /const enabledProviderIdsKey = agentProviders[\s\S]*?\.join\(','\);/,
  'enabledProviderIds should stay referentially stable across unrelated provider option edits'
);
assert.match(
  appSource,
  /const interval = window\.setInterval\(\(\) => \{\s*void refreshProviderUpdates\(\);\s*\}, PROVIDER_UPDATE_CHECK_INTERVAL_MS\);[\s\S]*?return \(\) => \{\s*window\.clearInterval\(interval\);\s*\};/,
  'provider update checks should repeat during a long-running renderer and clean up their timer'
);
const windowAllClosedHandler = mainSource.match(
  /app\.on\('window-all-closed',[\s\S]*?\n}\);/
)?.[0];
assert.ok(windowAllClosedHandler, 'the last-window lifecycle handler should remain present');
assert.doesNotMatch(
  windowAllClosedHandler,
  /cancelActiveProviderUpdate\(/,
  'closing the last macOS window should not cancel a provider update'
);
assert.match(
  mainSource,
  /lastProgress: \{[\s\S]*?phase: 'checking',[\s\S]*?output: '',[\s\S]*?current: 0,[\s\S]*?total: 0,[\s\S]*?percent: null,/,
  'a provider operation should have a complete progress payload before it can be cancelled'
);
assert.match(
  mainSource,
  /now - lastOutputPublishAt < PROVIDER_UPDATE_PROGRESS_INTERVAL_MS/,
  'streamed provider output should be rate-limited before publishing progress'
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

  // Settings gating & no premature session recycle on codeRequired login start.
  const usageSettingsSource = await readFile(new URL('../src/app/UsageSettings.tsx', import.meta.url), 'utf8');
  const settingsPageSource = await readFile(new URL('../src/app/SettingsPage.tsx', import.meta.url), 'utf8');
  assert.match(
    usageSettingsSource,
    /antigravityEnabled = useOrionStore\(\(state\) => state\.providerSettings\?\.antigravity\?\.enabled !== false\)/,
    'UsageSettings must gate Antigravity probes on Antigravity being enabled'
  );
  assert.match(
    settingsPageSource,
    /const antigravityEnabled = normalizedProviderSettings\.antigravity\?\.enabled !== false;/,
    'SettingsPage must gate Antigravity probes on Antigravity being enabled'
  );
  const authHandler = mainSource.match(/ipcMain\.handle\('providers:authenticate'[\s\S]*?\n\}\);/)?.[0] ?? '';
  assert.ok(authHandler, 'providers:authenticate handler should exist');
  assert.doesNotMatch(
    authHandler.split('waitForProviderAuthentication')[0],
    /disposeAll\(/,
    'starting personal OAuth (codeRequired) must not recycle warm sessions before login completes'
  );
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
    watcher.start();
    assert.ok(watcher.watchedDirCount() >= 1, 'should safely fall back to watching existing ancestor directory');

    // Creating a missing directory and writing settings.json should be detected.
    await mkdir(path.join(watchRoot, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(path.join(watchRoot, '.gemini', 'antigravity-cli', 'settings.json'), '{"auth":"api"}', 'utf8');
    assert.deepEqual(await watcher.check({ force: true }), ['antigravity']);

    // Writing Vertex ADC should also trigger a change.
    await mkdir(path.join(watchRoot, '.config', 'gcloud'), { recursive: true });
    await writeFile(
      path.join(watchRoot, '.config', 'gcloud', 'application_default_credentials.json'),
      '{"type":"authorized_user"}',
      'utf8'
    );
    assert.deepEqual(await watcher.check({ force: true }), ['antigravity']);
    assert.ok(seenChanges.length >= 2);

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

    // Matching model + effort triggers single-agent fast path (including slug vs label equivalence).
    const writeSame = await writeAntigravityOrchestratorConfig({
      homeDir: orchRoot,
      planner: 'gemini-4-neon-high',
      executor: 'gemini-4-neon-high',
      models: sampleModels,
    });
    assert.equal(writeSame.ok, true);
    assert.equal(writeSame.singleAgentFastPath, true);
    assert.equal(
      isOrchestratorSingleAgentFastPath('Gemini 4 Neon (High)', 'gemini-4-neon-high', sampleModels),
      true
    );
    assert.equal(
      isOrchestratorSingleAgentFastPath('Gemini 4 Neon (High)', 'Gemini 4 Neon (Low)', sampleModels),
      false
    );
    assert.equal(resolveOrchestratorModelRef('Gemini 4 Neon (Extra High)', sampleModels)?.effort, 'xhigh');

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
    assert.equal(afterClear.colorScheme, 'tokyo night');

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

    // Symlink at settings.json must be rejected for both read and write.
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
  } finally {
    await rm(orchRoot, { recursive: true, force: true });
  }
}

// Headless / `_meta["terminal-auth"]` / `terminal-login` auth capabilities, sanitization,
// URL/code submission flow, and cancellation/timeout cleanup.
{
  // Capability extraction supports both ACP `type: "terminal"` + `args` and `_meta["terminal-auth"]`.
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

  // Terminal-auth command validation strictly allows only `agy` + safe login args.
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

  // Sanitizer strips ANSI codes and redacts secrets/tokens/codes.
  const sanitized = sanitizeAntigravityAuthOutput(
    '\u001b[32mOpen https://accounts.google.com/o/oauth2/auth?client_id=abc\u001b[0m\nBearer secretToken123456789\ncode=4/0A-secret-code-1234567890'
  );
  assert.doesNotMatch(sanitized, /\u001b/);
  assert.doesNotMatch(sanitized, /secretToken123456789/);
  assert.doesNotMatch(sanitized, /0A-secret-code/);
  assert.match(sanitized, /\[Google sign-in URL\]/);
  assert.match(sanitized, /\[redacted\]/);

  // Interactive terminal-login start -> URL extraction -> code submission -> completion.
  const progressEvents = [];
  let submittedStdin = '';
  let killedSignals = [];
  const makeFakeLoginSpawn = ({ exitCode = 0, hangOnSubmit = false } = {}) => {
    return ({ args }) => {
      assert.deepEqual(args, ['acp', '--login']);
      const child = Object.assign(new EventEmitter(), {
        pid: 0,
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
          killedSignals.push(sig);
          queueMicrotask(() => child.emit('exit', null, sig));
        },
      });
      queueMicrotask(() => {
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
    terminalAuth: { args: ['--login'] },
    env: { SSH_TTY: '/dev/pts/1' },
    platform: 'linux',
    onProgress: (ev) => progressEvents.push(ev.status),
    spawnProcess: makeFakeLoginSpawn({ exitCode: 0 }),
  });
  assert.equal(started.result.ok, true);
  assert.equal(started.result.codeRequired, true);
  assert.equal(started.result.headless, true);
  assert.equal(started.result.ssh, true);
  assert.equal(
    started.result.url,
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&scope=email'
  );

  // Reject newline/control chars without writing to stdin.
  const badCode = await submitAntigravityLoginCode('abc\ndef');
  assert.equal(badCode.ok, false);
  assert.equal(submittedStdin, '');

  // Valid code completes cleanly.
  const submitted = await submitAntigravityLoginCode('4/valid-auth-code');
  assert.equal(submitted.ok, true);
  assert.equal(submittedStdin, '4/valid-auth-code\n');
  assert.deepEqual(await started.completion, { ok: true, code: 0, signal: null });
  assert.ok(progressEvents.includes('awaiting-code'));
  assert.ok(progressEvents.includes('submitting'));
  assert.ok(progressEvents.includes('completed'));

  // Cancellation cleanly kills the process and marks subsequent submit as expired.
  killedSignals = [];
  const cancelStart = await startAntigravityLogin({
    methodId: 'terminal-login',
    spawnProcess: makeFakeLoginSpawn({ hangOnSubmit: true }),
  });
  assert.equal(cancelStart.result.ok, true);
  assert.deepEqual(cancelAntigravityLogin(), { ok: true });
  const cancelOutcome = await cancelStart.completion;
  assert.equal(cancelOutcome.ok, false);
  assert.equal(cancelOutcome.cancelled, true);
  assert.ok(killedSignals.includes('SIGTERM'));
  assert.equal((await submitAntigravityLoginCode('late-code')).ok, false);

  // Submit timeout cleans up the process without hanging.
  killedSignals = [];
  const timeoutStart = await startAntigravityLogin({
    methodId: 'terminal-login',
    spawnProcess: makeFakeLoginSpawn({ hangOnSubmit: true }),
  });
  assert.equal(timeoutStart.result.ok, true);
  const timedOut = await submitAntigravityLoginCode('slow-code', { timeoutMs: 120 });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /did not confirm/i);
  assert.ok(killedSignals.includes('SIGTERM'));

  // Guard: Antigravity UI components must never use native <select> elements.
  for (const rel of [
    '../src/app/AntigravityProviderPanel.tsx',
    '../src/app/AntigravityThreadOverrides.tsx',
    '../src/app/ProviderAuthCodePrompt.tsx',
  ]) {
    const src = await readFile(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /<select\b/i, `${rel} must use custom SelectMenu instead of native <select>`);
  }
}

console.log('Provider update regression tests passed.');
