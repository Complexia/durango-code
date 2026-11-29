import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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
  checkProviderUpdate,
  isMiseInstall,
  isNativeClaudeInstall,
  miseToolForPath,
  miseUpgradeCommand,
  providerUpdaterConfigs,
  readClaudeUpdateChannel,
  readCliVersion,
  resolveMiseTool,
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

console.log('Provider update regression tests passed.');
