import { grokLocalInstallEnv, miseGrokPackage } from './mise-grok.js';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { readFile, realpath } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import {
  execFileAsync,
  isMiseLazyWrapper,
  guardShellCommandForMise,
  resolveCommandPath,
  resyncShellPath,
  sanitizeEnvForMiseWrappers,
  shellInvocationForCommand,
  spawnInShell,
  terminateProcessGroup,
  trackActiveProbeChild,
  withLoginShellEnv,
} from './shell-env.js';
import { providerCommandSpec, runProviderCommand } from './provider-cli.js';
import { startProviderLogin } from './provider-login.js';
import { readFxConnections } from './fx-provider.js';
import {
  authenticateAntigravityOverAcp,
  getAntigravityAuthGeneration,
  getCachedAntigravityAcpInfo,
  logoutAntigravityOverAcp,
  probeAntigravityAcpMetadata,
  setCachedAntigravityPlanTier,
} from './antigravity-models-probe.js';

export const providerUpdaterConfigs = [
  {
    id: 'codex',
    label: 'Codex',
    command: 'codex',
    packageName: '@openai/codex',
    // OpenAI publishes the meta-package before all platform optional
    // dependencies finish uploading; wait until this platform's binary exists.
    readLatestVersion: () => readCodexLatestVersion(),
    updateCommands: [['update']],
    requireListedUpdate: true,
    verifyAfterUpdate: true,
    authCommands: [['login']],
    authUrlHosts: ['auth.openai.com'],
    statusCommand: ['login', 'status'],
  },
  {
    id: 'claude',
    label: 'Claude Code',
    command: 'claude',
    packageName: '@anthropic-ai/claude-code',
    // npm can publish a release before the native installer's channel
    // manifest moves to it. `claude update` on a native install follows the
    // manifest, so comparing against npm flagged an update that `claude
    // update` reported as already current, forever. See
    // readClaudeLatestVersion.
    readLatestVersion: (commandPath) => readClaudeLatestVersion(commandPath),
    updateCommands: [['update']],
    requireListedUpdate: true,
    verifyAfterUpdate: true,
    authCommands: [['auth', 'login']],
    // Older releases have no `auth login`. They read it as a chat prompt.
    authMinVersion: '2.1.40',
    authUrlHosts: ['claude.ai', 'claude.com', 'platform.claude.com', 'console.anthropic.com'],
    // The printed link ends on a page with a code to paste back. Only the
    // browser the CLI opens itself returns to it without one.
    authCodeEntry: true,
    statusCommand: ['auth', 'status'],
  },
  {
    id: 'cursor',
    label: 'Cursor Agent',
    command: 'cursor-agent',
    updateCommands: [['update']],
    authCommands: [['login']],
    statusCommand: ['status', '--format', 'json'],
  },
  {
    id: 'grok',
    label: 'Grok',
    command: 'grok',
    updateCommands: [['update']],
    checkCommand: ['update', '--check', '--json'],
    // Grok installed via the official script self-updates in place
    // ("installer":"internal" in `grok update --check --json`), but older
    // builds and npm-detected installs route through `npm i -g`, which fails
    // with EEXIST against the script-managed binary. When the self-updater
    // fails or leaves the version unchanged, reinstall from the official
    // script instead of npm.
    fallbackInstallCommand: process.platform === 'win32' ? null : 'curl -fsSL https://x.ai/cli/install.sh | bash',
    verifyAfterUpdate: true,
    authCommands: [['login', '--oauth']],
    // `grok whoami` checks local auth state and prints the signed-in account
    // without fetching the full model catalog; fall back to `grok models` on
    // older CLI builds that lack `whoami`.
    statusCommand: ['whoami'],
    statusFallbackCommand: ['models'],
  },
  {
    id: 'kimi',
    label: 'Kimi Code',
    command: 'kimi',
    latestVersionUrl: 'https://code.kimi.com/kimi-code/latest',
    updateCommands: [['upgrade']],
    manualInstallCommandPattern: /To update manually, run:\s*([^\r\n]+)/i,
    verifyAfterUpdate: true,
    authCommands: [['login']],
    statusCommand: ['provider', 'list'],
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    command: 'agy',
    // The release channel the official installer and `agy update` read: one
    // manifest per platform ({ version, url, sha512 }).
    readLatestVersion: () => readAntigravityLatestVersion(),
    updateCommands: [['update']],
    verifyAfterUpdate: true,
    // Sign-in is agy's paste-the-code flow (startAntigravityLogin), not a
    // detached login command. `agy login --status` checks local auth state
    // without fetching the model catalog; fall back to `agy models` on older
    // CLI builds that lack `login --status`.
    statusCommand: ['login', '--status'],
    statusFallbackCommand: ['models'],
  },
  {
    id: 'fx',
    label: 'fx',
    command: 'fx',
    latestVersionUrl: 'https://releases.fx.sh/latest.txt',
    updateCommands: [['upgrade']],
    probeUpdateCommand: false,
    versionEnv: { FX_AUTO_UPGRADE: '0' },
    verifyAfterUpdate: true,
    // fx connects several model providers (Settings → Providers → fx);
    // status comes from getFxAuthStatus and sign-in from that panel.
  },
  {
    id: 'muse',
    label: 'Muse Code',
    command: 'muse',
    // `muse` is a self-updating launcher script, so routine version reads must
    // explicitly disable its automatic update path. There is no separate
    // update subcommand, so the managed update run forces an immediate check
    // (MUSE_UPDATE_INTERVAL_SECONDS=0) and makes the install synchronous
    // (MUSE_SYNC_UPDATE=1) — otherwise verification would race the detached
    // download. The channel manifest and `muse --version` both carry the
    // R-suffixed build ("0.1.0-R708.1"); the
    // versionPattern pins version extraction to that form on both sides,
    // because comparing the bare semver against the suffixed build would flag
    // a phantom update forever.
    latestVersionUrl: 'https://api.meta.ai/muse-code/channels/muse-stable',
    versionPattern: /\d+\.\d+\.\d+-R[\d.]+/,
    versionEnv: { MUSE_NO_AUTO_UPDATE: '1' },
    updateCommands: [['--version']],
    probeUpdateCommand: false,
    updateEnv: { MUSE_UPDATE_INTERVAL_SECONDS: '0', MUSE_SYNC_UPDATE: '1' },
    verifyAfterUpdate: true,
    authCommands: [['login']],
    // Auth status comes from the credential file (see getProviderAuthStatus)
    // — the CLI has no status subcommand.
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    command: 'opencode',
    packageName: 'opencode-ai',
    updateCommands: [['upgrade']],
    authCommands: [['providers', 'login'], ['auth', 'login']],
    statusCommand: ['models'],
  },
];

export const parseVersion = (value) => {
  const match = String(value || '').match(/\d+(?:\.\d+){1,3}(?:[-+][\w.-]+)?/);
  return match ? match[0] : null;
};

export const compareVersionStrings = (left, right) => {
  const leftParts = String(left || '').match(/\d+/g)?.map(Number) ?? [];
  const rightParts = String(right || '').match(/\d+/g)?.map(Number) ?? [];
  const length = Math.max(leftParts.length, rightParts.length, 3);

  for (let index = 0; index < length; index += 1) {
    const a = leftParts[index] ?? 0;
    const b = rightParts[index] ?? 0;
    if (a > b) return 1;
    if (a < b) return -1;
  }

  return 0;
};

export const getProcessErrorMessage = (error) => {
  const output = `${error?.stdout || ''}\n${error?.stderr || ''}`.trim();
  return output || error?.message || String(error);
};

export const getProviderUpdateError = (error) => {
  const stderr = String(error?.stderr || '').trim();
  if (stderr) return stderr;
  return error?.message || String(error);
};

const PROVIDER_UPDATE_OUTPUT_LIMIT = 8 * 1024 * 1024;
const appendProviderUpdateOutput = (current, chunk) => {
  const combined = `${current}${chunk}`;
  return combined.length > PROVIDER_UPDATE_OUTPUT_LIMIT
    ? combined.slice(-PROVIDER_UPDATE_OUTPUT_LIMIT)
    : combined;
};

export const isProviderUpdateCancelled = (error) =>
  error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.cancelled === true;

export const runStreamingShellCommand = async (command, options = {}) => {
  const { signal, onOutput } = options;
  const env = sanitizeEnvForMiseWrappers({
    ...process.env,
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    ...options.env,
  });
  const spec = Array.isArray(command)
    ? await providerCommandSpec(command, env)
    : shellInvocationForCommand(guardShellCommandForMise(command));
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error('Provider update cancelled.');
      error.name = 'AbortError';
      error.code = 'ABORT_ERR';
      error.cancelled = true;
      reject(error);
      return;
    }

    const child = spawn(spec.command, spec.args, {
      env,
      ...spec.options,
      stdio: ['ignore', 'pipe', 'pipe'],
      // A separate process group lets Abort terminate installer children such
      // as curl/npm as well as the login shell that launched them.
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let cancelled = false;
    let unregisterProbe = () => {};

    const emitOutput = (stream, buffer) => {
      const chunk = buffer.toString();
      if (stream === 'stderr') stderr = appendProviderUpdateOutput(stderr, chunk);
      else stdout = appendProviderUpdateOutput(stdout, chunk);
      try {
        onOutput?.({ stream, chunk });
      } catch {}
    };

    const abort = () => {
      if (settled || cancelled) return;
      cancelled = true;
      // Terminate the installer as well as its shell (taskkill /T on Windows).
      void terminateProcessGroup(child, { forceKillDelayMs: 2000 });
    };

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      unregisterProbe();
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(result);
    };

    unregisterProbe = trackActiveProbeChild(child, {
      onTerminate: (terminateOptions) => {
        if (settled) return Promise.resolve();
        cancelled = true;
        return terminateProcessGroup(child, {
          forceKillDelayMs: terminateOptions?.forceKillDelayMs ?? 800,
        });
      },
    });

    child.stdout?.on('data', (buffer) => emitOutput('stdout', buffer));
    child.stderr?.on('data', (buffer) => emitOutput('stderr', buffer));
    child.once('spawn', () => {
      if (signal?.aborted) abort();
    });
    child.on('error', (error) => {
      error.stdout = stdout;
      error.stderr = stderr;
      finish(error);
    });
    child.on('close', (code, processSignal) => {
      if (cancelled || signal?.aborted) {
        const error = new Error('Provider update cancelled.');
        error.name = 'AbortError';
        error.code = 'ABORT_ERR';
        error.cancelled = true;
        error.stdout = stdout;
        error.stderr = stderr;
        finish(error);
        return;
      }
      if (code === 0) {
        finish(null, { stdout, stderr });
        return;
      }
      const error = new Error(
        processSignal
          ? `Provider updater terminated by ${processSignal}.`
          : `Provider updater exited with code ${code ?? 'unknown'}.`
      );
      error.code = code;
      error.signal = processSignal;
      error.stdout = stdout;
      error.stderr = stderr;
      finish(error);
    });
    signal?.addEventListener('abort', abort, { once: true });
  });
};

// A config's versionPattern narrows what counts as the version in CLI and
// remote output. Muse needs it: `muse --version` prints both the bare semver
// and the full channel build ("Muse Code 0.1.0 (0.1.0-R708.1)"), and only the
// R-suffixed build compares correctly against the release channel.
export const extractVersion = (text, versionPattern) =>
  (versionPattern ? String(text || '').match(versionPattern)?.[0] : null) ?? parseVersion(text);

// `blocked`: the system won't run this CLI. macOS holds one whose signing
// certificate was revoked, and it only ever ends in SIGKILL (137 through a
// shell); 126 is a binary for another platform. A CLI that is merely slow
// stops on SIGTERM, and one missing from the shell's PATH exits 127.
export const probeCliVersion = async (command, versionPattern, env, { run = runProviderCommand } = {}) => {
  try {
    const { stdout, stderr } = await run(
      [command, '--version'],
      8000,
      env
    );
    return { version: extractVersion(`${stdout}\n${stderr}`, versionPattern), blocked: false };
  } catch (error) {
    // A crashed CLI often prints a runtime version in its stack trace
    // (e.g. `Node.js v22.23.2` when an optional platform binary is missing);
    // never mistake a non-zero exit for an installed CLI version.
    // Older Codex npm launchers exit 1 when the platform executable was
    // never installed. Offer repair without running login through that shim.
    const missingCodex = command === 'codex' && error?.code === 1 &&
      /Missing optional dependency @openai\/codex-|spawn [^\r\n]*[\\/]codex(?:\.exe)? ENOENT/i.test(error.stderr || '');
    return {
      version: null,
      blocked: missingCodex || error?.signal === 'SIGKILL' || error?.code === 137 || error?.code === 126,
      ...(error?.timedOut && { timedOut: true }),
    };
  }
};

export const readCliVersion = async (command, versionPattern, env) =>
  (await probeCliVersion(command, versionPattern, env)).version;

export const codexPlatformOptionalDep = (platform = process.platform, arch = process.arch) => {
  if (!['darwin', 'linux', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
    return null;
  }
  return `@openai/codex-${platform}-${arch}`;
};

export const codexPlatformPackageSpec = (
  optionalDependencies,
  platform = process.platform,
  arch = process.arch
) => {
  const depName = codexPlatformOptionalDep(platform, arch);
  if (!depName || !optionalDependencies || typeof optionalDependencies !== 'object') return null;
  const spec = optionalDependencies[depName];
  if (typeof spec !== 'string' || !spec.trim()) return null;
  const trimmed = spec.trim();
  return trimmed.startsWith('npm:') ? trimmed.slice('npm:'.length) : `${depName}@${trimmed}`;
};

// The same lookup as `npm view`, for when npm is missing or fails: a CLI from
// Homebrew or a native installer still needs to know what is latest.
const NPM_REGISTRY_URL = 'https://registry.npmjs.org';
export const readRegistryManifest = async (spec, { fetchImpl = fetch } = {}) => {
  const [, name, tag = 'latest'] = /^(@?[^@]+)(?:@(.+))?$/.exec(spec) ?? [];
  if (!name) return null;
  try {
    const response = await fetchImpl(`${NPM_REGISTRY_URL}/${name}/${encodeURIComponent(tag)}`, {
      signal: AbortSignal.timeout(10000),
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
};

export const readCodexLatestVersion = async ({
  run = runProviderCommand,
  readManifest = readRegistryManifest,
  platform = process.platform,
  arch = process.arch,
} = {}) => {
  let parsed;
  try {
    const { stdout } = await run(
      ['npm', 'view', '@openai/codex@latest', 'version', 'optionalDependencies', '--json'],
      5000
    );
    parsed = parseJsonFromOutput(stdout);
  } catch {}
  // Older npm versions can return success without the requested JSON.
  if (!parseVersion(parsed?.version)) {
    const latest = await readManifest('@openai/codex@latest');
    const version = parseVersion(latest?.version);
    if (!version) return null;
    const spec = codexPlatformPackageSpec(latest.optionalDependencies, platform, arch);
    return !spec || (await readManifest(spec)) ? version : null;
  }
  const version = parseVersion(parsed.version);
  const platformSpec = codexPlatformPackageSpec(parsed.optionalDependencies, platform, arch);
  if (!platformSpec) return version;
  try {
    const { stdout: platformStdout } = await run(
      ['npm', 'view', platformSpec, 'version'],
      5000
    );
    return parseVersion(platformStdout) ? version : null;
  } catch (error) {
    return error?.timedOut && (await readManifest(platformSpec)) ? version : null;
  }
};

export const readNpmLatestVersion = async (packageName) => {
  try {
    const { stdout } = await runProviderCommand(['npm', 'view', packageName, 'version'], 20000);
    return parseVersion(stdout);
  } catch {
    return parseVersion((await readRegistryManifest(packageName))?.version);
  }
};

export const readRemoteLatestVersion = async (url, versionPattern) => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) return null;
    return extractVersion(await response.text(), versionPattern);
  } catch {
    return null;
  }
};

// The native installer (claude.ai/install.sh) keeps each release under
// <data>/claude/versions/<version> and links the `claude` command to it;
// `claude update` then follows the release manifest of the configured channel
// (autoUpdatesChannel in settings.json, "latest" unless set to "stable").
// npm installs update through npm, where the same channels are dist-tags.
export const CLAUDE_RELEASES_URL = 'https://downloads.claude.ai/claude-code-releases';

export const readClaudeUpdateChannel = async () => {
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  try {
    const settings = JSON.parse(await readFile(path.join(configDir, 'settings.json'), 'utf8'));
    return settings?.autoUpdatesChannel === 'stable' ? 'stable' : 'latest';
  } catch {
    return 'latest';
  }
};

export const isNativeClaudeInstall = async (commandPath) => {
  try {
    const versionsDir = path.dirname(await realpath(commandPath));
    return path.basename(versionsDir) === 'versions' && path.basename(path.dirname(versionsDir)) === 'claude';
  } catch {
    return false;
  }
};

// mise (Omarchy's default for developer tools, every agent CLI included)
// keeps each version under <data>/mise/installs/<tool>/<version>;
// `mise activate` puts that directory on PATH, and mise's shims (symlinks to
// mise itself) dispatch to it. A CLI's own updater cannot update such an
// install: `claude update` only says to use the package manager, and
// `codex update` exits 0 while the mise copy on PATH stays on the old version.
const MISE_PATH_PATTERN = /[/\\]mise[/\\](?:installs|shims)[/\\]/i;

export const isMiseInstall = async (commandPath) => {
  if (!commandPath) return false;
  if (MISE_PATH_PATTERN.test(commandPath)) return true;
  if (process.platform === 'linux' && await isMiseLazyWrapper(commandPath)) return true;
  try {
    return MISE_PATH_PATTERN.test(await realpath(commandPath));
  } catch {
    return false;
  }
};

// The tool in `mise ls --json` output whose install directory holds binPath.
// Keys are what `mise upgrade` takes: a registry shorthand (`codex`) or a
// backend id (`npm:@moonshot-ai/kimi-code`, whose command is `kimi`).
export const miseToolForPath = (tools, binPath) => {
  if (!tools || typeof tools !== 'object' || !binPath) return null;
  for (const [tool, versions] of Object.entries(tools)) {
    for (const entry of Array.isArray(versions) ? versions : []) {
      const installPath = typeof entry?.install_path === 'string' ? entry.install_path.replace(/[/\\]+$/, '') : '';
      if (installPath && (binPath === installPath || binPath.startsWith(`${installPath}/`) || binPath.startsWith(`${installPath}\\`))) {
        return tool;
      }
    }
  }
  return null;
};

// One `mise ls` serves every provider of an update check.
const MISE_TOOLS_CACHE_MS = 10_000;
let miseToolsCache = null;
const readMiseTools = () => {
  if (miseToolsCache && Date.now() - miseToolsCache.at < MISE_TOOLS_CACHE_MS) return miseToolsCache.promise;
  const promise = runProviderCommand(['mise', 'ls', '--installed', '--json'], 20000)
    .then(({ stdout }) => JSON.parse(stdout))
    .catch(() => null);
  miseToolsCache = { at: Date.now(), promise };
  return promise;
};

// The mise tool that provides `command`, or null when mise does not own the
// command on PATH. Falls back to the command's own name, which is the
// registry shorthand for the agent CLIs (claude, codex, cursor-agent, grok…).
export const resolveMiseTool = async (commandPath, command) => {
  if (!(await isMiseInstall(commandPath))) return null;
  let binPath = commandPath;
  try {
    // A shim resolves to mise itself; `mise which` names the real binary.
    const { stdout } = await runProviderCommand(['mise', 'which', command], 15000);
    binPath = stdout.trim().split(/\r?\n/).pop()?.trim() || commandPath;
  } catch {}
  let resolvedBinPath = binPath;
  try {
    resolvedBinPath = await realpath(binPath);
  } catch {}
  const tools = await readMiseTools();
  return miseToolForPath(tools, binPath) ?? miseToolForPath(tools, resolvedBinPath) ?? command;
};

// mise holds back releases younger than its cooldown (minimum_release_age).
// An update the user asked for wants the current release, as Omarchy's own
// `omarchy update` does, and the check must agree with what the upgrade gets.
const MISE_UPDATE_ENV = { MISE_MINIMUM_RELEASE_AGE: '0' };

export const miseUpgradeCommand = (tool) => ['mise', 'upgrade', tool];

// The version `mise upgrade <tool>` installs, which is the one to compare
// against: npm or a CLI's own channel can be ahead of mise's backend.
export const readMiseLatestVersion = async (tool, versionPattern, currentVersion) => {
  try {
    // Use the same version constraints as upgrade. A pinned install can be
    // current even when the registry already has a newer release.
    const { stdout } = await runProviderCommand(['mise', 'outdated', '--json', tool], 20000, MISE_UPDATE_ENV);
    const outdated = JSON.parse(stdout);
    if (outdated && !Array.isArray(outdated) && typeof outdated === 'object') {
      if (Object.keys(outdated).length === 0) return currentVersion;
      const row = outdated[tool] ?? (Object.keys(outdated).length === 1 ? Object.values(outdated)[0] : null);
      if (typeof row?.latest === 'string') return extractVersion(row.latest, versionPattern);
    }
  } catch {
    // Older mise versions lack the JSON report.
  }
  try {
    const { stdout } = await runProviderCommand(
      ['mise', 'latest', tool],
      20000,
      MISE_UPDATE_ENV
    );
    return extractVersion(stdout, versionPattern);
  } catch {
    return null;
  }
};

export const readClaudeLatestVersion = async (commandPath) => {
  const channel = await readClaudeUpdateChannel();
  if (await isNativeClaudeInstall(commandPath)) {
    return readRemoteLatestVersion(`${CLAUDE_RELEASES_URL}/${channel}`);
  }
  return readNpmLatestVersion(`@anthropic-ai/claude-code@${channel}`);
};

const ANTIGRAVITY_MANIFEST_BASE =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';

// The installer's platform key: darwin_arm64, linux_amd64(_musl), windows_amd64.
export const antigravityPlatformKey = (platform = process.platform, arch = process.arch) => {
  if (!['darwin', 'linux', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch)) return null;
  const os = platform === 'win32' ? 'windows' : platform;
  const musl =
    platform === 'linux' &&
    typeof process.report?.getReport === 'function' &&
    !process.report.getReport()?.header?.glibcVersionRuntime;
  return `${os}_${arch === 'x64' ? 'amd64' : 'arm64'}${musl ? '_musl' : ''}`;
};

export const readAntigravityLatestVersion = async () => {
  const key = antigravityPlatformKey();
  if (!key) return null;
  try {
    const response = await fetch(`${ANTIGRAVITY_MANIFEST_BASE}/${key}.json`, {
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return null;
    const manifest = await response.json();
    return typeof manifest?.version === 'string' ? parseVersion(manifest.version) : null;
  } catch {
    return null;
  }
};

// `agy models` lists `<id>\t<name>` rows only when a Google sign-in works.
export const parseAntigravityModelRows = (output) =>
  String(output || '')
    .split(/\r?\n/)
    .filter((line) => /^[A-Za-z0-9][\w.\-/]*\t+\S/.test(line.trim()));

export const parseJsonFromOutput = (output) => {
  const text = String(output || '')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .trim();
  if (!text) return null;

  try {
    return JSON.parse(text);
  } catch {}

  // Extract balanced JSON objects (including multi-line pretty-printed output
  // such as `claude auth status` when shell profile chatter or warnings share
  // the stream), preferring the last complete object.
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  const objects = [];
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = index;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        objects.push(text.slice(start, index + 1));
        start = -1;
      }
    }
  }
  for (let index = objects.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(objects[index]);
    } catch {}
  }

  const jsonLine = text
    .split(/\r?\n/)
    .reverse()
    .find((line) => line.trim().startsWith('{'));

  if (!jsonLine) return null;

  try {
    return JSON.parse(jsonLine);
  } catch {
    return null;
  }
};

// muse stores credentials at $XDG_CONFIG_HOME/muse/auth.json (or
// ~/.config/muse; MUSE_AUTH_PATH overrides), written by `muse login` (Meta
// account OAuth) or `muse auth set` (API key). The CLI has no status
// subcommand, so authentication is read straight off that file. META_API_KEY
// in the environment always takes priority over the stored login.
export const museAuthFilePath = () =>
  process.env.MUSE_AUTH_PATH ||
  path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
    'muse',
    'auth.json'
  );

export const getMuseAuthStatus = async () => {
  if (process.env.META_API_KEY) {
    return {
      authenticated: true,
      status: 'authenticated',
      label: 'Authenticated',
      detail: 'META_API_KEY',
    };
  }
  try {
    const parsed = JSON.parse(await readFile(museAuthFilePath(), 'utf8'));
    const meta = parsed?.providers?.meta;
    const authenticated = Boolean(meta?.access_token || meta?.api_key);
    return {
      authenticated,
      status: authenticated ? 'authenticated' : 'unauthenticated',
      label: authenticated ? 'Authenticated' : 'Not authenticated',
      detail: typeof meta?.user_email === 'string' ? meta.user_email : undefined,
    };
  } catch {
    return {
      authenticated: false,
      status: 'unauthenticated',
      label: 'Not authenticated',
      detail: 'Run muse login.',
    };
  }
};

// fx is ready when any route can serve a model: the Durango account (usage
// credits), a ChatGPT or Grok subscription signed in through fx, or Vercel
// AI Gateway credentials.
export const getFxAuthStatus = async () => {
  const connections = await readFxConnections();
  const names = [
    connections.durango && 'Durango credits',
    connections.codex && 'ChatGPT',
    connections.grok && 'Grok',
    connections.gateway && 'Vercel AI Gateway',
  ].filter(Boolean);
  return {
    authenticated: names.length > 0,
    status: names.length > 0 ? 'authenticated' : 'unauthenticated',
    label: names.length > 0 ? 'Ready' : 'No model provider',
    detail:
      names.length > 0
        ? `Ready — ${names.join(' · ')}`
        : 'Sign in to Durango or connect a provider in fx options.',
  };
};

export const parseProviderAuthStatusOutput = (
  config,
  { stdout = '', stderr = '', failed = false, errorMessage = '' } = {}
) => {
  const output = `${stdout}\n${stderr}`.trim() || String(errorMessage || '').trim();
  // Prefer parsing stdout alone before combining with stderr so warnings on
  // stderr never corrupt clean JSON output (e.g. `claude auth status`).
  const parsed = parseJsonFromOutput(stdout) ?? parseJsonFromOutput(output);
  const lowerOutput = output.toLowerCase();

  if (config.id === 'claude') {
    if (parsed && typeof parsed.loggedIn === 'boolean') {
      const authenticated = parsed.loggedIn === true;
      return {
        authenticated,
        status: authenticated ? 'authenticated' : 'unauthenticated',
        label: authenticated ? 'Authenticated' : 'Not authenticated',
        detail: authenticated
          ? parsed.email || parsed.authMethod || 'Authenticated'
          : 'Not signed in to Claude Code CLI.',
      };
    }
    const explicitlyLoggedOut =
      /not logged|not authenticated|unauth|login required|sign in required|"loggedIn"\s*:\s*false/i.test(
        output
      );
    const explicitlyLoggedIn =
      !explicitlyLoggedOut &&
      /logged in|authenticated|"loggedIn"\s*:\s*true/i.test(output);
    if (explicitlyLoggedIn || explicitlyLoggedOut) {
      return {
        authenticated: explicitlyLoggedIn,
        status: explicitlyLoggedIn ? 'authenticated' : 'unauthenticated',
        label: explicitlyLoggedIn ? 'Authenticated' : 'Not authenticated',
        detail: parsed?.email || parsed?.authMethod || output,
      };
    }
  }

  if (failed) {
    const message = String(errorMessage || output).trim();
    const unauthenticated =
      /unauth|not logged|not signed in|not authenticated|no active (?:sign-?in|session|account)|login required|sign in required|please sign in/i.test(
        message
      );
    return {
      authenticated: unauthenticated ? false : null,
      status: unauthenticated ? 'unauthenticated' : 'error',
      label: unauthenticated ? 'Not authenticated' : 'Status unavailable',
      detail: message,
    };
  }

  if (config.id === 'claude' || config.id === 'codex') {
    const signedOut = /not (?:logged|signed) in|signed out|unauthenticated/i.test(output);
    if (!signedOut && !/logged in|signed in/i.test(output)) {
      return { authenticated: null, status: 'unknown', label: 'Status unavailable' };
    }
    const authenticated = !signedOut;
    return {
      authenticated,
      status: authenticated ? 'authenticated' : 'unauthenticated',
      label: authenticated ? 'Authenticated' : 'Not authenticated',
      detail: output,
    };
  }

  if (config.id === 'cursor') {
    const authenticated = parsed
      ? parsed.isAuthenticated === true || parsed.status === 'authenticated'
      : /authenticated|logged in/i.test(output) && !/not authenticated|not logged/i.test(output);
    return {
      authenticated,
      status: authenticated ? 'authenticated' : 'unauthenticated',
      label: authenticated ? 'Authenticated' : 'Not authenticated',
      detail: parsed?.message || parsed?.status || output,
    };
  }

  if (config.id === 'grok') {
    const cleanOutput = output.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
    const firstLine =
      cleanOutput
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean) || '';
    const explicitlySignedOut =
      /\b(?:not logged in|not signed in|unauthenticated|login required|sign in required|please sign in)\b/i.test(
        cleanOutput
      );
    if (explicitlySignedOut) {
      return {
        authenticated: false,
        status: 'unauthenticated',
        label: 'Not authenticated',
        detail: firstLine || 'Not signed in to Grok.',
      };
    }
    const authenticated =
      !failed &&
      /logged in|signed in|available models|default model/i.test(cleanOutput);
    return {
      authenticated,
      status: authenticated ? 'authenticated' : lowerOutput ? 'unauthenticated' : 'unknown',
      label: authenticated ? 'Authenticated' : 'Not authenticated',
      detail: firstLine || cleanOutput,
    };
  }

  if (config.id === 'kimi') {
    // `kimi provider list` prints the managed provider row (source=oauth)
    // and the default model when the CLI is configured and logged in.
    const authenticated =
      /source=oauth|default model/i.test(output) &&
      !/not logged|login required|unauthenticated|authentication required/i.test(output);
    return {
      authenticated,
      status: authenticated ? 'authenticated' : lowerOutput ? 'unauthenticated' : 'unknown',
      label: authenticated ? 'Authenticated' : 'Not authenticated',
      detail: output.split(/\r?\n/).find((line) => line.trim()) || output,
    };
  }

  if (config.id === 'antigravity') {
    const cleanOutput = output.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
    const firstLine =
      cleanOutput
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => Boolean(line) && !/^Fetching/i.test(line)) || '';
    const explicitlySignedOut =
      /\b(?:not signed in|not logged in|unauthenticated|no active (?:sign-?in|session|account)|login required|sign in required|please sign in)\b/i.test(
        cleanOutput
      );
    if (explicitlySignedOut) {
      return {
        authenticated: false,
        status: 'unauthenticated',
        label: 'Not signed in',
        detail: firstLine || 'Not signed in to Antigravity.',
      };
    }
    const explicitlySignedIn =
      !failed && /\b(?:signed in|logged in)\b/i.test(cleanOutput);
    if (explicitlySignedIn) {
      return {
        authenticated: true,
        status: 'authenticated',
        label: 'Signed in',
        detail: firstLine || 'Signed in',
      };
    }
    const rows = parseAntigravityModelRows(cleanOutput);
    const ready = rows.length > 0;
    return {
      authenticated: ready,
      status: ready ? 'authenticated' : lowerOutput ? 'unauthenticated' : 'unknown',
      label: ready ? 'Signed in' : 'Not signed in',
      detail: ready
        ? `Signed in — ${rows.length} model${rows.length === 1 ? '' : 's'} available`
        : firstLine || cleanOutput,
    };
  }

  if (config.id === 'opencode') {
    const models = output
      .replace(/\u001b\[[0-9;]*m/g, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:/-]*$/i.test(line));
    const ready = models.length > 0;
    return {
      authenticated: ready,
      status: ready ? 'authenticated' : lowerOutput ? 'unauthenticated' : 'unknown',
      label: ready ? 'Ready' : 'No models available',
      detail: ready
        ? `Ready — ${models.length} model${models.length === 1 ? '' : 's'} available`
        : output,
    };
  }

  const authenticated =
    /authenticated|logged in|signed in/i.test(output) &&
    !/not authenticated|not logged|signed out/i.test(output);
  return {
    authenticated,
    status: authenticated ? 'authenticated' : 'unknown',
    label: authenticated ? 'Authenticated' : 'Unknown',
    detail: output,
  };
};

export const getProviderAuthStatus = async (config, currentVersion) => {
  const commandPath = await resolveCommandPath(config.command);
  if (!commandPath) {
    return {
      authenticated: false,
      status: 'missing',
      label: 'Not installed',
      detail: `${config.command} is not installed.`,
    };
  }

  if (config.id === 'muse') {
    return getMuseAuthStatus();
  }

  if (config.id === 'fx') {
    return getFxAuthStatus();
  }

  if (!config.statusCommand) {
    return {
      authenticated: null,
      status: 'unknown',
      label: 'Unknown',
      detail: 'No status command is available.',
    };
  }

  // Like login, `auth status` is a chat prompt on older Claude releases.
  if (isTooOldToSignIn(config, currentVersion)) {
    return {
      authenticated: false,
      status: 'unauthenticated',
      label: 'Update required',
      detail: `Update ${config.label} to sign in.`,
    };
  }

  const runStatusArgs = async (args) => {
    try {
      // Run the resolved Claude binary directly on POSIX so shell profile noise
      // (`~/.zprofile` / `~/.zshrc`) cannot mix into `claude auth status` JSON.
      const { stdout, stderr } =
        config.id === 'claude' && process.platform !== 'win32'
          ? await execFileAsync(commandPath, args, {
              timeout: 15000,
              env: withLoginShellEnv({ ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' }),
            })
          : await runProviderCommand([config.command, ...args], config.id === 'codex' ? 4000 : 15000);
      return { ok: true, stdout, stderr, errorMessage: '' };
    } catch (error) {
      return {
        ok: false,
        stdout: typeof error?.stdout === 'string' ? error.stdout : '',
        stderr: typeof error?.stderr === 'string' ? error.stderr : '',
        errorMessage: getProcessErrorMessage(error),
      };
    }
  };

  const primary = await runStatusArgs(config.statusCommand);
  if (!primary.ok && Array.isArray(config.statusFallbackCommand) && config.statusFallbackCommand.length > 0) {
    const combinedError = `${primary.stdout}\n${primary.stderr}\n${primary.errorMessage}`;
    const unsupportedStatusCommand =
      /unknown (?:flag|option|subcommand|command)|unrecognized (?:flag|option|subcommand|command)|flag provided but not defined|unexpected argument/i.test(
        combinedError
      );
    if (unsupportedStatusCommand) {
      const fallback = await runStatusArgs(config.statusFallbackCommand);
      return parseProviderAuthStatusOutput(config, {
        stdout: fallback.stdout,
        stderr: fallback.stderr,
        failed: !fallback.ok,
        errorMessage: fallback.errorMessage,
      });
    }
  }
  return parseProviderAuthStatusOutput(config, {
    stdout: primary.stdout,
    stderr: primary.stderr,
    failed: !primary.ok,
    errorMessage: primary.errorMessage,
  });
};

export const normalizeEnabledProviderIds = (input) => {
  if (!input || !Array.isArray(input.enabledProviderIds)) return null;
  return new Set(input.enabledProviderIds.map(String));
};

// Live `agy acp` turns already refresh the cached plan tier and auth
// capabilities, and sign-in/sign-out/logout immediately clear the cache via
// `clearCachedAntigravityAcpInfo()`. Keep the passive TTL long so routine
// Settings opens and background checks never cold-boot `agy acp` repeatedly.
const ANTIGRAVITY_ACP_INFO_TTL_MS = 60 * 60 * 1000;
let lastAntigravityAuthSnapshot = null; // { auth, authGeneration }

const recordAntigravityAuthSnapshot = (auth, generation) => {
  // Only cache definitive auth results (never transient errors/timeouts/unknown)
  // and drop results whose auth generation changed while the probe was in flight.
  if (typeof auth?.authenticated !== 'boolean') return;
  if (auth.status !== 'authenticated' && auth.status !== 'unauthenticated') return;
  if (generation !== getAntigravityAuthGeneration()) return;
  lastAntigravityAuthSnapshot = { auth, authGeneration: generation };
};

const cachedAntigravityAuthForBackground = (cachedAcp) => {
  const generation = getAntigravityAuthGeneration();
  const snapshot =
    lastAntigravityAuthSnapshot && lastAntigravityAuthSnapshot.authGeneration === generation
      ? lastAntigravityAuthSnapshot.auth
      : null;
  // Prefer a live ACP plan tier over any older `authenticated: false` snapshot
  // (e.g. if a turn or ACP probe succeeded without bumping auth generation).
  if (cachedAcp?.planTier) {
    if (snapshot?.authenticated === true) return snapshot;
    return {
      authenticated: true,
      status: 'authenticated',
      label: 'Signed in',
      detail: 'Signed in',
    };
  }
  if (snapshot) return snapshot;
  return {
    authenticated: null,
    status: 'unknown',
    label: 'Installed',
    detail: 'Installed — open Settings → Providers to verify sign-in.',
  };
};

/**
 * Detects whether Durango Code is running in a headless or SSH-backed Linux
 * environment where opening a local browser window is unavailable or remote.
 */
export const detectHeadlessEnvironment = (env = process.env, platform = process.platform) => {
  const ssh = Boolean(
    (typeof env?.SSH_CONNECTION === 'string' && env.SSH_CONNECTION.trim()) ||
      (typeof env?.SSH_CLIENT === 'string' && env.SSH_CLIENT.trim()) ||
      (typeof env?.SSH_TTY === 'string' && env.SSH_TTY.trim())
  );
  const noDisplay =
    platform === 'linux' &&
    !(typeof env?.DISPLAY === 'string' && env.DISPLAY.trim()) &&
    !(typeof env?.WAYLAND_DISPLAY === 'string' && env.WAYLAND_DISPLAY.trim());
  return {
    headless: ssh || noDisplay,
    ssh,
    noDisplay,
  };
};

export const getAntigravityProviderInfo = async ({ force = false, includeTier = true } = {}) => {
  const environment = detectHeadlessEnvironment();
  const installed = Boolean(await resolveCommandPath('agy'));
  if (!installed) {
    return {
      ok: true,
      installed: false,
      planTier: null,
      authMethods: [],
      supportsLogout: false,
      environment,
      tierChanged: false,
    };
  }
  const cached = getCachedAntigravityAcpInfo();
  const isFresh =
    !force &&
    cached.probedAuth &&
    Date.now() - cached.updatedAt < ANTIGRAVITY_ACP_INFO_TTL_MS &&
    (!includeTier || cached.probedTier || cached.planTier !== null);
  if (isFresh) {
    return {
      ok: true,
      installed: true,
      planTier: cached.planTier,
      authMethods: cached.authMethods,
      supportsLogout: cached.supportsLogout,
      environment,
      tierChanged: false,
    };
  }
  const probed = await probeAntigravityAcpMetadata({ includeTier });
  return {
    ok: probed.ok === true,
    installed: true,
    planTier: probed.planTier ?? null,
    authMethods: probed.authMethods ?? [],
    supportsLogout: Boolean(probed.supportsLogout),
    environment,
    tierChanged: Boolean(probed.tierChanged),
    ...(probed.stale ? { stale: true } : {}),
    ...(probed.ok ? {} : { error: probed.error || 'Could not probe Antigravity ACP metadata.' }),
  };
};

const readLatestVersion = async (config, commandPath) => {
  if (config.readLatestVersion) return config.readLatestVersion(commandPath);
  if (config.packageName) return readNpmLatestVersion(config.packageName);
  if (config.latestVersionUrl) return readRemoteLatestVersion(config.latestVersionUrl, config.versionPattern);
  return null;
};

const readProviderUpdateState = async (config, enabledProviderIds = null, { background = false } = {}) => {
  const commandPath = await resolveCommandPath(config.command);
  const enabled = !enabledProviderIds || enabledProviderIds.has(config.id);
  if (!enabled) {
    // Skip auth/version/mise/network checks for disabled providers so startup
    // and periodic refreshes never spawn CLIs or hit registries for tools the
    // user turned off.
    return {
      id: config.id,
      label: config.label,
      command: config.command,
      enabled: false,
      installed: Boolean(commandPath),
      path: commandPath,
      currentVersion: null,
      latestVersion: null,
      updateAvailable: false,
      status: commandPath ? 'unknown' : 'missing',
      auth: {
        authenticated: null,
        status: commandPath ? 'unknown' : 'missing',
        label: 'Disabled',
        detail: `${config.label} is disabled.`,
      },
    };
  }
  // Read first: every other command would hang on a CLI that can't run.
  const { version: currentVersion, blocked, timedOut } = commandPath
    ? await probeCliVersion(config.command, config.versionPattern, config.versionEnv)
    : { version: null, blocked: false };
  if (blocked || (config.id === 'codex' && timedOut)) {
    return {
      id: config.id,
      label: config.label,
      command: config.command,
      enabled,
      installed: true,
      path: commandPath,
      currentVersion: null,
      latestVersion: await readLatestVersion(config, commandPath),
      updateAvailable: false,
      updateRequired: blocked,
      status: 'error',
      auth: {
        authenticated: null,
        status: 'error',
        label: blocked ? 'Does not run' : 'Version check timed out',
        detail: blocked ? `The installed ${config.label} does not run on this computer.` : 'Codex did not respond.',
      },
    };
  }
  let auth;
  let antigravityMeta = {};
  if (config.id === 'antigravity' && commandPath) {
    const cachedAcp = getCachedAntigravityAcpInfo();
    if (background) {
      // Background update checks (boot + 2h timer) only need local CLI version
      // + release manifest — never cold-boot `agy models` or `agy acp` against
      // Google Cloud Code while the app is idle.
      auth = cachedAntigravityAuthForBackground(cachedAcp);
    } else {
      const generation = getAntigravityAuthGeneration();
      auth = await getProviderAuthStatus(config);
      recordAntigravityAuthSnapshot(auth, generation);
      if (auth.authenticated === false) {
        setCachedAntigravityPlanTier(null, { expectedGeneration: generation });
      }
    }
    const latestCachedAcp = getCachedAntigravityAcpInfo();
    antigravityMeta = {
      planTier: auth.authenticated === false ? null : latestCachedAcp.planTier,
      authMethods: latestCachedAcp.authMethods,
      supportsLogout: latestCachedAcp.supportsLogout,
    };
  } else {
    auth = await getProviderAuthStatus(config, currentVersion);
  }
  const base = {
    id: config.id,
    label: config.label,
    command: config.command,
    enabled,
    installed: Boolean(commandPath),
    path: commandPath,
    currentVersion: null,
    latestVersion: null,
    updateAvailable: false,
    status: commandPath ? 'unknown' : 'missing',
    auth,
    ...antigravityMeta,
  };

  if (!commandPath) return base;

  const withCurrentVersion = { ...base, currentVersion };

  // A mise-owned CLI updates through mise, so mise says what is latest.
  const miseTool = await resolveMiseTool(commandPath, config.command);
  if (miseTool) {
    const installedPackage = miseTool === 'npm:@xai-official/grok' && process.platform === 'linux'
      ? await miseGrokPackage(commandPath) : null;
    const miseLatestVersion = await readMiseLatestVersion(
      miseTool, config.versionPattern, installedPackage?.version ?? currentVersion
    ) ?? installedPackage?.version;
    if (!miseLatestVersion) return withCurrentVersion;
    const updateAvailable =
      enabled && currentVersion ? compareVersionStrings(currentVersion, miseLatestVersion) < 0 : false;
    return {
      ...withCurrentVersion,
      latestVersion: miseLatestVersion,
      updateAvailable,
      status: updateAvailable ? 'available' : 'current',
    };
  }

  if (config.checkCommand) {
    try {
      const command = [config.command, ...config.checkCommand];
      const { stdout, stderr } = await runProviderCommand(command, 30000);
      const payload = `${stdout}\n${stderr}`.trim();
      const jsonLine = payload
        .split(/\r?\n/)
        .reverse()
        .find((line) => line.trim().startsWith('{'));
      const parsed = jsonLine ? JSON.parse(jsonLine) : JSON.parse(payload);
      const latestVersion = parseVersion(parsed.latestVersion);
      const reportedCurrentVersion = parseVersion(parsed.currentVersion) ?? currentVersion;
      const updateAvailable =
        enabled && (parsed.updateAvailable === true ||
        (reportedCurrentVersion && latestVersion
          ? compareVersionStrings(reportedCurrentVersion, latestVersion) < 0
          : false));

      return {
        ...withCurrentVersion,
        currentVersion: reportedCurrentVersion,
        latestVersion,
        updateAvailable,
        status: updateAvailable ? 'available' : 'current',
      };
    } catch (error) {
      return {
        ...withCurrentVersion,
        status: 'error',
        error: getProcessErrorMessage(error),
      };
    }
  }

  if (config.readLatestVersion || config.packageName || config.latestVersionUrl) {
    const latestVersion = await readLatestVersion(config, commandPath);
    const updateAvailable =
      enabled && currentVersion && latestVersion
        ? compareVersionStrings(currentVersion, latestVersion) < 0
        : false;

    return {
      ...withCurrentVersion,
      latestVersion,
      updateAvailable,
      status: latestVersion ? (updateAvailable ? 'available' : 'current') : 'unknown',
    };
  }

  return withCurrentVersion;
};

const isTooOldToSignIn = (config, version) =>
  Boolean(config.authMinVersion && version) && compareVersionStrings(version, config.authMinVersion) < 0;

export const checkProviderUpdate = async (config, enabledProviderIds = null, options = {}) => {
  const state = await readProviderUpdateState(config, enabledProviderIds, options);
  return {
    ...state,
    // The CLI can't be used as installed: it predates sign-in or doesn't run.
    updateRequired: state.updateRequired === true || (state.enabled && isTooOldToSignIn(config, state.currentVersion)),
  };
};

export const runProviderUpdateCheck = async (input = {}) => {
  const enabledProviderIds = normalizeEnabledProviderIds(input);
  const background = input?.background === true;
  const providers = await Promise.all(
    providerUpdaterConfigs.map((config) => checkProviderUpdate(config, enabledProviderIds, { background }))
  );
  return {
    checkedAt: new Date().toISOString(),
    updatesAvailable: providers.filter((provider) => provider.updateAvailable).length,
    providers,
  };
};

export const providerUpdateCheckPromises = new Map();
export const checkProviderUpdates = (input = {}) => {
  const enabledProviderIds = normalizeEnabledProviderIds(input);
  const background = input?.background === true;
  const baseKey = enabledProviderIds ? [...enabledProviderIds].sort().join(',') : '*';
  const fgKey = `${baseKey}|fg`;
  const key = background ? `${baseKey}|bg` : fgKey;
  const existing = providerUpdateCheckPromises.get(fgKey) ?? (background ? providerUpdateCheckPromises.get(key) : null);
  if (existing) return existing;

  const check = runProviderUpdateCheck(input);
  const sharedCheck = check.finally(() => {
    if (providerUpdateCheckPromises.get(key) === sharedCheck) {
      providerUpdateCheckPromises.delete(key);
    }
  });
  providerUpdateCheckPromises.set(key, sharedCheck);
  return sharedCheck;
};

export const getProviderStatuses = async () => checkProviderUpdates();

// A blocked npm launcher can still identify its installed package. This
// version is display-only, never evidence that the binary works.
const codexPackageVersion = async (commandPath) => {
  try {
    const binary = await realpath(commandPath);
    if (path.basename(binary) !== 'codex.js') return null;
    const manifest = JSON.parse(await readFile(path.resolve(path.dirname(binary), '..', 'package.json'), 'utf8'));
    return manifest.name === '@openai/codex' ? parseVersion(manifest.version) : null;
  } catch {
    return null;
  }
};

export const detectProvider = async (config, enabledProviderIds = null) => {
  const commandPath = await resolveCommandPath(config.command);
  const enabled = !enabledProviderIds || enabledProviderIds.has(config.id);
  if (!commandPath) {
    return {
      id: config.id,
      label: config.label,
      command: config.command,
      enabled,
      installed: false,
      path: null,
      auth: {
        authenticated: false,
        status: 'missing',
        label: 'Not installed',
        detail: `${config.command} is not installed.`,
      },
    };
  }
  if (!enabled) {
    return {
      id: config.id,
      label: config.label,
      command: config.command,
      enabled: false,
      installed: true,
      path: commandPath,
      auth: {
        authenticated: null,
        status: 'unknown',
        label: 'Disabled',
        detail: `${config.label} is disabled.`,
      },
    };
  }
  const generation = config.id === 'antigravity' ? getAntigravityAuthGeneration() : null;
  // Onboarding detection also runs independently of the full update check.
  const probe = config.authMinVersion || config.id === 'codex'
    ? await probeCliVersion(config.command, config.versionPattern, config.versionEnv)
    : null;
  const auth = probe?.blocked || probe?.timedOut
    ? { authenticated: null, status: 'error', label: probe.blocked ? 'Does not run' : 'Version check timed out' }
    : await getProviderAuthStatus(config, probe?.version);
  if (config.id === 'antigravity') {
    recordAntigravityAuthSnapshot(auth, generation);
  }
  return {
    id: config.id,
    label: config.label,
    command: config.command,
    enabled: true,
    installed: true,
    path: commandPath,
    ...(probe && {
      currentVersion: probe.version,
      packageVersion: !probe.version && config.id === 'codex' ? await codexPackageVersion(commandPath) : null,
      updateRequired: probe.blocked || isTooOldToSignIn(config, probe.version),
    }),
    auth,
  };
};

export const providerDetectPromises = new Map();
export const detectInstalledProviders = (input = {}) => {
  const enabledProviderIds = normalizeEnabledProviderIds(input);
  const force = input?.force === true;
  const key = enabledProviderIds ? [...enabledProviderIds].sort().join(',') : '*';
  if (!force) {
    const existing = providerDetectPromises.get(key);
    if (existing) return existing;
  }

  const run = (async () => {
    if (force) {
      await resyncShellPath().catch(() => {});
    }
    const providers = await Promise.all(
      providerUpdaterConfigs.map((config) => detectProvider(config, enabledProviderIds))
    );
    return {
      checkedAt: new Date().toISOString(),
      providers,
    };
  })();

  if (force) return run;

  const shared = run.finally(() => {
    if (providerDetectPromises.get(key) === shared) {
      providerDetectPromises.delete(key);
    }
  });
  providerDetectPromises.set(key, shared);
  return shared;
};

export const resolveProviderUpdateCommand = async (config) => {
  if (config.probeUpdateCommand === false) return config.updateCommands[0] ?? null;

  // Prompt-based CLIs can accept `update --help` as general help and
  // then wait for an interactive chat on `update` (Claude Code 0.2.30).
  // Only send the bare word when it's listed as a command.
  if (config.requireListedUpdate) {
    try {
      const { stdout, stderr } = await runProviderCommand([config.command, '--help'], 8000);
      return /^[ \t]{1,4}update(?:\|upgrade)?(?:[ \t]|$)/m.test(`${stdout}\n${stderr}`)
        ? config.updateCommands[0] : null;
    } catch {
      return null;
    }
  }

  for (const args of config.updateCommands) {
    try {
      await runProviderCommand([config.command, ...args, '--help'], 8000);
      return args;
    } catch (error) {
      const output = getProcessErrorMessage(error);
      if (!/unknown command|invalid command|unrecognized subcommand|not found/i.test(output)) {
        return args;
      }
    }
  }

  return config.updateCommands[0] ?? null;
};

export const updateProviderTool = async (config, expectedLatestVersion = null, options = {}) => {
  // `reinstall`: the CLI does not run, so its own updater can't either.
  const { signal, onOutput, onPhase, reinstall = false } = options;
  const commandPath = await resolveCommandPath(config.command);
  if (!commandPath) {
    return {
      id: config.id,
      label: config.label,
      command: config.command,
      ok: true,
      skipped: true,
      message: `${config.command} is not installed.`,
    };
  }

  // A config may name its package manager's command itself; otherwise mise
  // owns the CLI when it is on PATH through mise.
  const configuredManagedCommand = (await config.resolveManagedUpdateCommand?.(commandPath)) ?? null;
  const miseTool = configuredManagedCommand ? null : await resolveMiseTool(commandPath, config.command);
  const managedUpdateCommand = configuredManagedCommand ?? (miseTool ? miseUpgradeCommand(miseTool) : null);
  // A package manager's upgrade is checked like a self-updater that is known
  // to exit 0 without updating: the version on PATH has to move.
  const verifyAfterUpdate = Boolean(config.verifyAfterUpdate || managedUpdateCommand);
  const args = managedUpdateCommand || reinstall ? null : await resolveProviderUpdateCommand(config);
  const updateCommand = managedUpdateCommand ?? (args ? [config.command, ...args] : null);
  if (!updateCommand && !config.fallbackInstallCommand && !config.packageName) {
    return {
      id: config.id,
      label: config.label,
      command: config.command,
      ok: false,
      error: `No updater command is configured for ${config.command}.`,
    };
  }

  // A registry outage must not turn a no-op repair into a successful update.
  if (config.authMinVersion && (!expectedLatestVersion || isTooOldToSignIn(config, expectedLatestVersion))) {
    expectedLatestVersion = config.authMinVersion;
  }
  const updateEnv = miseTool ? { ...config.updateEnv, ...MISE_UPDATE_ENV } : config.updateEnv;
  const runUpdateCommand = (command) =>
    runStreamingShellCommand(command, { signal, onOutput, env: updateEnv });
  const readInstalledVersion = () =>
    readCliVersion(config.command, config.versionPattern, config.versionEnv);

  try {
    // Missing and blocked self-updaters use the same installer as a failed one.
    if (!updateCommand) throw new Error(`${config.label} has no usable self-updater.`);
    onPhase?.('updating');
    const { stdout, stderr } = await runUpdateCommand(updateCommand);
    const outputParts = [`${stdout}\n${stderr}`.trim()].filter(Boolean);
    // A self-updater can move the CLI to a new bin dir (e.g. npm -> ~/.local/bin);
    // refresh PATH and clear the command cache before verification or status checks.
    if (miseTool) miseToolsCache = null;
    await resyncShellPath();
    const manualInstallCommand = config.manualInstallCommandPattern
      ? outputParts[0]?.match(config.manualInstallCommandPattern)?.[1]?.trim()
      : null;

    // Some self-updaters only print a source-specific install command when
    // stdin is not a TTY. Run that command explicitly so the background
    // update path performs the install instead of reporting a no-op success.
    if (manualInstallCommand && process.platform === 'win32') {
      // A printed installer snippet is not a Windows argv. Surface the CLI's
      // instructions instead of interpreting its output in cmd.exe.
      return {
        id: config.id,
        label: config.label,
        command: config.command,
        ok: false,
        error: `${config.label} requires a manual update.`,
        output: outputParts.join('\n'),
      };
    }
    if (manualInstallCommand) {
      onPhase?.('installing');
      const manualResult = await runUpdateCommand(manualInstallCommand);
      const manualOutput = `${manualResult.stdout}\n${manualResult.stderr}`.trim();
      if (manualOutput) outputParts.push(manualOutput);
      await resyncShellPath();
    }

    if (verifyAfterUpdate && expectedLatestVersion) {
      onPhase?.('verifying');
      let installedVersion = await readInstalledVersion();
      const isStale = (version) =>
        !version || compareVersionStrings(version, expectedLatestVersion) < 0;

      if (isStale(installedVersion) && miseTool === 'npm:@xai-official/grok' && process.platform === 'linux') {
        const pkg = await miseGrokPackage(await resolveCommandPath(config.command));
        if (pkg && compareVersionStrings(pkg.version, expectedLatestVersion) >= 0) {
          onPhase?.('installing');
          const installation = await runStreamingShellCommand(['node', pkg.script], {
            signal, onOutput, env: grokLocalInstallEnv,
          });
          outputParts.push(installation.stdout.trim());
          onPhase?.('verifying');
          installedVersion = await readInstalledVersion();
        }
      }

      // A self-updater can exit 0 without installing anything (e.g. grok
      // routing through a broken npm path). Reinstall from the configured
      // source before declaring failure.
      if (isStale(installedVersion) && config.fallbackInstallCommand && !managedUpdateCommand) {
        onPhase?.('installing');
        try {
          const fallbackResult = await runUpdateCommand(config.fallbackInstallCommand);
          const fallbackOutput = `${fallbackResult.stdout}\n${fallbackResult.stderr}`.trim();
          if (fallbackOutput) outputParts.push(fallbackOutput);
          await resyncShellPath();
        } catch (fallbackError) {
          // Cancellation propagates to the outer handler; any other failure
          // must not fall through to the catch block, which would run the
          // same fallback command a second time.
          if (isProviderUpdateCancelled(fallbackError)) throw fallbackError;
          const fallbackOutput =
            `${fallbackError?.stdout || ''}\n${fallbackError?.stderr || ''}`.trim();
          if (fallbackOutput) outputParts.push(fallbackOutput);
          return {
            id: config.id,
            label: config.label,
            command: config.command,
            ok: false,
            error: getProviderUpdateError(fallbackError),
            output: outputParts.join('\n\n'),
          };
        }
        onPhase?.('verifying');
        installedVersion = await readInstalledVersion();
      }

      if (isStale(installedVersion)) {
        return {
          id: config.id,
          label: config.label,
          command: config.command,
          ok: false,
          error: installedVersion
            ? `${config.label} is still on ${installedVersion}; expected ${expectedLatestVersion}.`
            : `Could not verify the installed ${config.label} version after updating.`,
          output: outputParts.join('\n\n'),
        };
      }
    }

    return {
      id: config.id,
      label: config.label,
      command: config.command,
      ok: true,
      output: outputParts.join('\n\n'),
    };
  } catch (error) {
    if (isProviderUpdateCancelled(error)) {
      return {
        id: config.id,
        label: config.label,
        command: config.command,
        ok: false,
        cancelled: true,
        error: `${config.label} update cancelled.`,
        output: `${error?.stdout || ''}\n${error?.stderr || ''}`.trim(),
      };
    }

    // A package-manager install must not get a second copy from npm.
    let fallbackCommand = managedUpdateCommand ? null : config.fallbackInstallCommand;
    if (!managedUpdateCommand && !fallbackCommand && config.packageName) {
      const channel = config.id === 'claude' ? await readClaudeUpdateChannel() : 'latest';
      fallbackCommand = ['npm', 'install', '-g', `${config.packageName}@${channel}`];
    }
    if (fallbackCommand) {
      try {
        onPhase?.('installing');
        const { stdout, stderr } = await runUpdateCommand(fallbackCommand);
        const fallbackOutput = `${stdout}\n${stderr}`.trim();
        await resyncShellPath();

        if (config.verifyAfterUpdate && (expectedLatestVersion || reinstall)) {
          onPhase?.('verifying');
          const installedVersion = await readInstalledVersion();
          if (
            !installedVersion ||
            (expectedLatestVersion && compareVersionStrings(installedVersion, expectedLatestVersion) < 0)
          ) {
            return {
              id: config.id,
              label: config.label,
              command: config.command,
              ok: false,
              error: installedVersion
                ? `${config.label} is still on ${installedVersion}; expected ${expectedLatestVersion}.`
                : `Could not verify the installed ${config.label} version after updating.`,
              output: fallbackOutput,
            };
          }
        }

        return {
          id: config.id,
          label: config.label,
          command: config.command,
          ok: true,
          output: fallbackOutput,
        };
      } catch (fallbackError) {
        if (isProviderUpdateCancelled(fallbackError)) {
          return {
            id: config.id,
            label: config.label,
            command: config.command,
            ok: false,
            cancelled: true,
            error: `${config.label} update cancelled.`,
            output: `${fallbackError?.stdout || ''}\n${fallbackError?.stderr || ''}`.trim(),
          };
        }
        const npmMissing =
          fallbackCommand[0] === 'npm' &&
          /command not found: npm|npm: (?:command )?not found|npm is not installed/i.test(getProcessErrorMessage(fallbackError));
        return {
          id: config.id,
          label: config.label,
          command: config.command,
          ok: false,
          error: npmMissing
            ? `Could not update ${config.label} because npm is not installed. Reinstall ${config.label} the way you first installed it, then try again.`
            : getProviderUpdateError(fallbackError),
          output: `${fallbackError?.stdout || ''}\n${fallbackError?.stderr || ''}`.trim(),
        };
      }
    }

    return {
      id: config.id,
      label: config.label,
      command: config.command,
      ok: false,
      error: getProviderUpdateError(error),
      output: `${error?.stdout || ''}\n${error?.stderr || ''}`.trim(),
    };
  }
};

// Antigravity sign-in. `agy acp --login` always uses Google's code flow, even
// on a terminal: it prints a Google link whose redirect lands on an
// antigravity.google page showing a code, then reads that code (or the
// page's full URL) from stdin and exits 0 once the sign-in is stored in the
// OS keyring. Durango opens the link (when a local display is available) or
// surfaces Copy URL + code input for headless / SSH Linux hosts, then passes
// the pasted code via `submitAntigravityLoginCode`. One login runs at a time,
// identified by a unique `attemptId`.
const ANTIGRAVITY_LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
const ANTIGRAVITY_LOGIN_URL_TIMEOUT_MS = 30_000;
const ANTIGRAVITY_LOGIN_SUBMIT_TIMEOUT_MS = 60_000;
const ANTIGRAVITY_LOGIN_FORCE_KILL_MS = 1500;
const ANTIGRAVITY_LOGIN_CONTROL_CHAR = /[\u0000-\u001F\u007F]/;

const ANTIGRAVITY_AUTH_STATUS_MESSAGES = {
  starting: 'Starting Antigravity sign-in…',
  waiting_for_browser: 'Open the Google sign-in link in your browser.',
  waiting_for_code: 'Paste the verification code from the Google sign-in page.',
  authenticating: 'Verifying authorization code…',
  authenticated: 'Signed in to Antigravity.',
  cancelled: 'Antigravity sign-in cancelled.',
  failed: 'Antigravity sign-in failed. Start sign-in again.',
};

let antigravityLogin = null;

const isProcessGroupAlive = (pid, killProcess = process.kill) => {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    killProcess(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

const defaultRunWindowsTaskkill = (pid) => {
  try {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.unref?.();
  } catch {}
};

const killLoginProcessTree = (
  child,
  signalName = 'SIGTERM',
  {
    platform = process.platform,
    killProcess = process.kill,
    runWindowsTaskkill = defaultRunWindowsTaskkill,
  } = {}
) => {
  if (!child) return;
  const pid = typeof child.pid === 'number' && Number.isInteger(child.pid) && child.pid > 0 ? child.pid : 0;
  if (platform === 'win32') {
    if (signalName === 'SIGKILL' && pid) {
      runWindowsTaskkill(pid);
    }
    try {
      child.kill(signalName);
    } catch {}
    return;
  }
  if (pid) {
    try {
      killProcess(-pid, signalName);
      return;
    } catch (error) {
      if (error?.code === 'ESRCH') return;
    }
  }
  try {
    child.kill(signalName);
  } catch {}
};

const stopAntigravityLogin = ({ superseded = false, emitCancel = true } = {}) => {
  const login = antigravityLogin;
  antigravityLogin = null;
  if (!login) return;
  login.cancelled = true;
  clearTimeout(login.timer);
  clearTimeout(login.forceKillTimer);
  if (emitCancel && !login.cancelledEmitted) {
    login.cancelledEmitted = true;
    login.emitProgress('cancelled', {
      ...(superseded ? { superseded: true } : {}),
    });
  }
  killLoginProcessTree(login.child, 'SIGTERM', {
    platform: login.platform,
    killProcess: login.killProcess,
    runWindowsTaskkill: login.runWindowsTaskkill,
  });
  login.forceKillTimer = setTimeout(() => {
    login.forceKillTimer = null;
    const pid =
      typeof login.child?.pid === 'number' && Number.isInteger(login.child.pid) && login.child.pid > 0
        ? login.child.pid
        : 0;
    if (login.platform === 'win32') {
      if (!login.leaderExited || pid) {
        killLoginProcessTree(login.child, 'SIGKILL', {
          platform: login.platform,
          killProcess: login.killProcess,
          runWindowsTaskkill: login.runWindowsTaskkill,
        });
      }
      return;
    }
    if (pid) {
      if (isProcessGroupAlive(pid, login.killProcess)) {
        killLoginProcessTree(login.child, 'SIGKILL', {
          platform: login.platform,
          killProcess: login.killProcess,
          runWindowsTaskkill: login.runWindowsTaskkill,
        });
      }
    } else if (!login.leaderExited) {
      killLoginProcessTree(login.child, 'SIGKILL', {
        platform: login.platform,
        killProcess: login.killProcess,
        runWindowsTaskkill: login.runWindowsTaskkill,
      });
    }
  }, Math.max(10, login.forceKillDelayMs));
  login.forceKillTimer.unref?.();
};

export const disposeAntigravityLogin = () => {
  stopAntigravityLogin({ emitCancel: false });
};

export const parseAntigravityLoginUrl = (output) => {
  const match = /https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"'<>]+(?=\s)/.exec(String(output || ''));
  if (!match) return null;
  try {
    const parsed = new URL(match[0]);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'accounts.google.com') return null;
    return parsed.toString();
  } catch {
    return null;
  }
};

/**
 * Validates ACP `_meta["terminal-auth"]` / `authMethods` terminal-login metadata
 * strictly against `agy` so an untrusted command or unsupported flag sequence
 * can never be spawned.
 *
 * `agy 1.5.20` advertises `{ id: "terminal-login", type: "terminal", args: ["--login"] }`,
 * where `args` are appended to the ACP server invocation (`agy acp --login`).
 * Only the exact sequences `['--login']` and `['acp', '--login']` are accepted.
 */
export const resolveAntigravityTerminalAuthArgs = (terminalAuth = null) => {
  if (terminalAuth === null || terminalAuth === undefined) {
    return { ok: true, command: 'agy', args: ['acp', '--login'] };
  }
  if (typeof terminalAuth !== 'object' || Array.isArray(terminalAuth)) {
    return { ok: false, error: 'Invalid Antigravity terminal-auth metadata.' };
  }
  if (terminalAuth.command !== undefined && terminalAuth.command !== null) {
    if (typeof terminalAuth.command !== 'string' || ANTIGRAVITY_LOGIN_CONTROL_CHAR.test(terminalAuth.command)) {
      return { ok: false, error: 'Invalid Antigravity terminal-auth command.' };
    }
    const trimmedCommand = terminalAuth.command.trim();
    if (!trimmedCommand) {
      return { ok: false, error: 'Invalid Antigravity terminal-auth command.' };
    }
    const base = path.basename(trimmedCommand).toLowerCase();
    if (base !== 'agy' && base !== 'agy.exe') {
      return {
        ok: false,
        error: `Refusing to execute non-Antigravity terminal-auth command "${base}".`,
      };
    }
  }
  if (terminalAuth.args === undefined) {
    return { ok: true, command: 'agy', args: ['acp', '--login'] };
  }
  if (!Array.isArray(terminalAuth.args)) {
    return { ok: false, error: 'Invalid Antigravity terminal-auth arguments.' };
  }
  const cleaned = [];
  for (const arg of terminalAuth.args) {
    if (typeof arg !== 'string' || ANTIGRAVITY_LOGIN_CONTROL_CHAR.test(arg)) {
      return { ok: false, error: 'Invalid Antigravity terminal-auth arguments.' };
    }
    const trimmed = arg.trim();
    if (!trimmed) {
      return { ok: false, error: 'Invalid Antigravity terminal-auth arguments.' };
    }
    cleaned.push(trimmed);
  }
  const isLoginOnly = cleaned.length === 1 && cleaned[0] === '--login';
  const isAcpLogin = cleaned.length === 2 && cleaned[0] === 'acp' && cleaned[1] === '--login';
  if (!isLoginOnly && !isAcpLogin) {
    return {
      ok: false,
      error: `Unsupported Antigravity terminal-auth arguments (${cleaned.join(' ') || 'empty'}).`,
    };
  }
  return { ok: true, command: 'agy', args: ['acp', '--login'] };
};

const defaultSpawnAntigravityLogin = ({ args }) =>
  spawnInShell(['agy', ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
  }, spawn);

export const startAntigravityLogin = ({
  methodId = 'terminal-login',
  headless: requestedHeadless,
  terminalAuth = null,
  ownerId = undefined,
  onProgress,
  spawnProcess = defaultSpawnAntigravityLogin,
  killProcess = process.kill,
  runWindowsTaskkill = defaultRunWindowsTaskkill,
  forceKillDelayMs = ANTIGRAVITY_LOGIN_FORCE_KILL_MS,
  env = process.env,
  platform = process.platform,
  urlTimeoutMs = ANTIGRAVITY_LOGIN_URL_TIMEOUT_MS,
  loginTimeoutMs = ANTIGRAVITY_LOGIN_TIMEOUT_MS,
} = {}) => {
  const resolved = resolveAntigravityTerminalAuthArgs(terminalAuth);
  if (!resolved.ok) {
    return Promise.resolve({
      result: { ok: false, error: resolved.error },
      completion: null,
    });
  }

  stopAntigravityLogin({ superseded: true });
  const environment = detectHeadlessEnvironment(env, platform);
  const headless = requestedHeadless === true || environment.headless;
  const attemptId = crypto.randomUUID();

  let child;
  try {
    child = spawnProcess({ command: resolved.command, args: resolved.args });
  } catch {
    return Promise.resolve({
      result: { ok: false, error: 'Could not start Antigravity sign-in process.' },
      completion: null,
    });
  }

  const login = {
    attemptId,
    ownerId,
    child,
    output: '',
    url: null,
    exit: null,
    timer: null,
    forceKillTimer: null,
    cancelled: false,
    cancelledEmitted: false,
    leaderExited: false,
    methodId,
    headless,
    environment,
    platform,
    killProcess,
    runWindowsTaskkill,
    forceKillDelayMs,
    onProgress: typeof onProgress === 'function' ? onProgress : null,
    emitProgress: () => {},
  };

  // Emit ONLY structured sign-in state transitions with safe host-authored
  // status messages and the separately validated Google OAuth URL. Raw
  // stdout/stderr terminal text is never forwarded to the renderer.
  const emitProgress = (status, extra = {}) => {
    try {
      const safeMessage =
        typeof extra.message === 'string' && extra.message
          ? extra.message
          : ANTIGRAVITY_AUTH_STATUS_MESSAGES[status] ?? ANTIGRAVITY_AUTH_STATUS_MESSAGES.failed;
      login.onProgress?.({
        providerId: 'antigravity',
        attemptId,
        methodId,
        status,
        message: safeMessage,
        headless,
        noDisplay: environment.noDisplay,
        ssh: environment.ssh,
        ...(login.url ? { url: login.url } : {}),
        ...(typeof extra.error === 'string' && extra.error ? { error: extra.error } : {}),
        ...(extra.superseded ? { superseded: true } : {}),
      });
    } catch {}
  };
  login.emitProgress = emitProgress;
  antigravityLogin = login;

  login.timer = setTimeout(() => {
    if (antigravityLogin === login) {
      const timeoutMsg = 'Antigravity sign-in timed out. Start sign-in again.';
      emitProgress('failed', { message: timeoutMsg, error: timeoutMsg });
      stopAntigravityLogin({ emitCancel: false });
    }
  }, Math.max(100, loginTimeoutMs));
  login.timer.unref?.();

  const completion = new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      login.leaderExited = true;
      clearTimeout(login.timer);
      // On POSIX cancel with a detached process group, keep the SIGKILL
      // escalation timer alive if any child in the group is still running even
      // after the group leader has exited.
      const pid =
        typeof child?.pid === 'number' && Number.isInteger(child.pid) && child.pid > 0 ? child.pid : 0;
      const keepForceKillAlive =
        login.cancelled &&
        login.platform !== 'win32' &&
        pid > 0 &&
        isProcessGroupAlive(pid, login.killProcess);
      if (!keepForceKillAlive) {
        clearTimeout(login.forceKillTimer);
        login.forceKillTimer = null;
      }
      if (antigravityLogin === login) antigravityLogin = null;
      resolve(outcome);
    };
    child.once('error', () => {
      const msg = 'Could not start Antigravity sign-in process.';
      emitProgress('failed', { message: msg, error: msg });
      finish({ ok: false, error: msg });
    });
    child.once('exit', (code, signal) => {
      if (login.cancelled) {
        if (!login.cancelledEmitted) {
          login.cancelledEmitted = true;
          emitProgress('cancelled');
        }
        finish({ ok: false, cancelled: true, error: 'Sign-in cancelled.' });
        return;
      }
      if (code === 0) {
        emitProgress('authenticated');
        finish({ ok: true, code, signal });
        return;
      }
      const errorText =
        typeof code === 'number'
          ? `Antigravity sign-in did not complete (exit code ${code}). Start sign-in again.`
          : 'Antigravity sign-in did not complete. Start sign-in again.';
      emitProgress('failed', { message: errorText, error: errorText });
      finish({ ok: false, code, signal, error: errorText });
    });
  });
  login.exit = completion;

  const urlReady = new Promise((resolve) => {
    let settled = false;
    let urlTimer = null;
    const finish = (url) => {
      if (settled) return;
      settled = true;
      if (urlTimer) clearTimeout(urlTimer);
      resolve(url);
    };
    const onData = (chunk) => {
      if (login.url) return;
      login.output = `${login.output}${chunk.toString()}`.slice(-20000);
      const url = parseAntigravityLoginUrl(login.output);
      if (url) {
        login.url = url;
        login.output = '';
        if (!headless && !environment.noDisplay) {
          emitProgress('waiting_for_browser', { url });
        }
        emitProgress('waiting_for_code', { url });
        finish(url);
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    void completion.then(() => finish(null));
    urlTimer = setTimeout(() => finish(null), Math.max(100, urlTimeoutMs));
  });

  emitProgress('starting');
  return urlReady.then((url) => {
    if (!url) {
      if (antigravityLogin === login) stopAntigravityLogin({ emitCancel: false });
      const msg = 'Antigravity did not provide a Google sign-in link. Start sign-in again.';
      return {
        result: { ok: false, attemptId, error: msg },
        completion: null,
      };
    }
    return {
      result: {
        ok: true,
        attemptId,
        codeRequired: true,
        url,
        methodId,
        headless,
        noDisplay: environment.noDisplay,
        ssh: environment.ssh,
      },
      completion,
    };
  });
};

// Pass the code (or the landing page's full URL) to the waiting login and
// report whether agy accepted it. Never echoes the submitted code into logs.
export const submitAntigravityLoginCode = async (
  code,
  { attemptId, ownerId, timeoutMs = ANTIGRAVITY_LOGIN_SUBMIT_TIMEOUT_MS } = {}
) => {
  const login = antigravityLogin;
  const value = String(code || '').trim();
  if (!login) return { ok: false, error: 'The Antigravity sign-in expired. Start it again.' };
  if (attemptId !== undefined && login.attemptId !== attemptId) {
    return {
      ok: false,
      stale: true,
      error: 'This sign-in prompt is no longer active. Start sign-in again.',
    };
  }
  if (ownerId !== undefined && login.ownerId !== undefined && login.ownerId !== ownerId) {
    return {
      ok: false,
      stale: true,
      error: 'This sign-in prompt does not match the active sign-in window.',
    };
  }
  if (!value || /[\r\n\u0000]/.test(value)) {
    return { ok: false, error: 'Paste the code from the Antigravity page.' };
  }
  login.emitProgress('authenticating');
  try {
    login.child.stdin.write(`${value}\n`);
  } catch {
    const msg = 'Could not submit verification code to Antigravity. Start sign-in again.';
    login.emitProgress('failed', { message: msg, error: msg });
    return { ok: false, error: msg };
  }
  let timeoutId = null;
  const outcome = await Promise.race([
    login.exit,
    new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve(null), Math.max(100, timeoutMs));
    }),
  ]);
  if (timeoutId) clearTimeout(timeoutId);
  if (!outcome) {
    if (antigravityLogin === login) {
      const msg = 'Antigravity did not confirm the sign-in. Start it again.';
      login.emitProgress('failed', { message: msg, error: msg });
      stopAntigravityLogin({ emitCancel: false });
    }
    return { ok: false, error: 'Antigravity did not confirm the sign-in. Start it again.' };
  }
  return outcome.ok ? { ok: true } : { ok: false, error: outcome.error };
};

export const cancelAntigravityLogin = ({ attemptId, ownerId } = {}) => {
  const login = antigravityLogin;
  if (!login) return { ok: true };
  if (attemptId !== undefined && login.attemptId !== attemptId) {
    return { ok: true, ignored: true };
  }
  if (ownerId !== undefined && login.ownerId !== undefined && login.ownerId !== ownerId) {
    return { ok: true, ignored: true };
  }
  stopAntigravityLogin();
  return { ok: true };
};

export const logoutProviderTool = async (providerId) => {
  if (providerId !== 'antigravity') {
    return { ok: false, error: `Sign-out is not supported for provider: ${providerId}` };
  }
  stopAntigravityLogin();
  if (!(await resolveCommandPath('agy'))) {
    return { ok: false, error: 'agy is not installed.' };
  }
  return logoutAntigravityOverAcp();
};

export const authenticateProviderTool = async (providerId, options = {}) => {
  if (providerId === 'antigravity') {
    const resolveCmd = typeof options?._resolveCommandPath === 'function' ? options._resolveCommandPath : resolveCommandPath;
    const commandPath = await resolveCmd('agy');
    if (!commandPath) {
      return {
        result: { ok: false, error: 'agy is not installed.' },
        completion: null,
      };
    }
    const methodId = typeof options?.methodId === 'string' ? options.methodId.trim() : '';
    const cachedInfo = getCachedAntigravityAcpInfo();
    const matchedMethod = cachedInfo.authMethods.find((candidate) => candidate.id === methodId) ?? null;
    // Dispatch strictly by the selected methodId: never let `headless: true`
    // redirect non-terminal ACP methods (e.g. `oauth-business`, `gemini-api-key`,
    // `agent-platform`) into personal Google `terminal-login`.
    const isTerminalMethod =
      !methodId ||
      methodId === 'oauth-personal' ||
      methodId === 'terminal-login' ||
      matchedMethod?.type === 'terminal' ||
      Boolean(matchedMethod?.terminalAuth);
    if (isTerminalMethod) {
      const startLogin = typeof options?._startLogin === 'function' ? options._startLogin : startAntigravityLogin;
      return startLogin({
        methodId: methodId || (options?.headless === true ? 'terminal-login' : 'oauth-personal'),
        headless: options?.headless === true || methodId === 'terminal-login',
        terminalAuth: matchedMethod?.terminalAuth ?? null,
        ownerId: options?.ownerId,
        onProgress: options?.onProgress,
      });
    }
    const authOverAcp =
      typeof options?._authenticateOverAcp === 'function'
        ? options._authenticateOverAcp
        : authenticateAntigravityOverAcp;
    const outcome = await authOverAcp({ methodId });
    return {
      result: outcome,
      completion: outcome.ok ? Promise.resolve(outcome) : null,
    };
  }
  const config = providerUpdaterConfigs.find((provider) => provider.id === providerId);
  if (!config) {
    return {
      result: { ok: false, error: `Unknown provider: ${providerId}` },
      completion: null,
    };
  }

  const resolveCmd = typeof options._resolveCommandPath === 'function' ? options._resolveCommandPath : resolveCommandPath;
  const commandPath = await resolveCmd(config.command);
  if (!commandPath) {
    return {
      result: { ok: false, error: `${config.command} is not installed.` },
      completion: null,
    };
  }

  const startLogin = typeof options._startLogin === 'function' ? options._startLogin : startProviderLogin;
  const checkUpdate = typeof options._checkUpdate === 'function' ? options._checkUpdate : checkProviderUpdate;
  const loginOptions = { ownerId: options.ownerId, onProgress: options.onProgress };
  // The app asks before it updates anything.
  const updateRequired = ({ currentVersion, latestVersion }) => ({
    result: {
      ok: false,
      updateRequired: true,
      currentVersion: currentVersion ?? null,
      latestVersion: latestVersion ?? null,
      error: `Update ${config.label} to sign in.`,
    },
    completion: null,
  });
  // Never start a login that can't work: a blocked CLI would hang on it, and
  // an old one could take it for something else.
  const probeVersion = typeof options._probeVersion === 'function' ? options._probeVersion : probeCliVersion;
  const readLatest = typeof options._readLatestVersion === 'function' ? options._readLatestVersion : readLatestVersion;
  const { version, blocked, timedOut } = await probeVersion(config.command, config.versionPattern, config.versionEnv);
  if (providerId === 'codex' && timedOut && !blocked) {
    return { result: { ok: false, error: 'Codex did not respond to the version check. Try again or update Codex.' }, completion: null };
  }
  if (blocked || isTooOldToSignIn(config, version)) {
    // A blocked Codex must never wait on two registry requests to offer repair.
    return updateRequired({ currentVersion: version, latestVersion: providerId === 'codex' ? null : await readLatest(config, commandPath) });
  }
  const login = await startLogin(config, loginOptions);
  // A failed Codex launch has its own recovery UI. Don't repeat the slow
  // version and login status probes while the user waits for that UI.
  if (login.result.ok || !login.result.stoppedEarly || providerId === 'codex') return login;
  // The CLI quit before offering a sign-in link. Unless it is outdated, an
  // update won't help.
  const state = await checkUpdate(config);
  return state.updateAvailable || state.updateRequired ? updateRequired(state) : login;
};

export const PROVIDER_AUTH_POLL_MS = 5000;
export const PROVIDER_AUTH_POLL_ATTEMPTS = 24;
export const providerAuthenticationGenerations = new Map();

export const waitForProviderAuthentication = async (providerId, completion) => {
  const config = providerUpdaterConfigs.find((provider) => provider.id === providerId);
  if (!config || !completion) return false;

  // The provider may already be authenticated while the user is switching
  // accounts. Waiting for this specific login process prevents the old
  // session from being mistaken for completion of the new authentication.
  const processResult = await completion;
  if (!processResult.ok) return false;

  // Providers without a machine-readable status command still get a refresh
  // once their successful login process exits.
  if (!config.statusCommand) return true;

  // Most CLIs publish credentials before exiting. Retry status briefly for
  // providers whose credential store settles just after the process does.
  for (let attempt = 0; attempt < PROVIDER_AUTH_POLL_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, PROVIDER_AUTH_POLL_MS));
    }
    const auth = await getProviderAuthStatus(config);
    if (auth.authenticated === true) return true;
  }
  return false;
};
