import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { codexBrowserUseMode, hasCodexBrowserHost } from './codex-config.js';

export const codexBrowserExtensionStoreUrl =
  'https://chromewebstore.google.com/detail/chatgpt/hehggadaopoacecdllhhajmbjkdcmajg';

const rowColumns = (line) => String(line || '').trim().split(/\s{2,}/).filter(Boolean);

export const parseCodexChromePlugin = (output) => {
  const row = String(output || '')
    .split(/\r?\n/)
    .find((line) => line.trim().startsWith('chrome@openai-bundled'));
  if (!row) return { installed: false, enabled: false, path: null };
  const columns = rowColumns(row);
  const status = columns[1] || '';
  return {
    installed: status.startsWith('installed'),
    enabled: status === 'installed, enabled',
    path: columns.length >= 4 ? columns[columns.length - 1] : null,
  };
};

const parseMcpEnabled = (output, name) => {
  const row = String(output || '')
    .split(/\r?\n/)
    .find((line) => rowColumns(line)[0] === name);
  return row ? rowColumns(row).includes('enabled') : false;
};

export const parseCodexNodeReplEnabled = (output) => parseMcpEnabled(output, 'node_repl');

export const codexBrowserOptionsForIntegration = (providerOptions, integrationStatus) => {
  const options =
    providerOptions && typeof providerOptions === 'object' ? providerOptions : {};
  // The probe is advisory: it reports "not ready" for setups whose extension
  // connects fine at run time. An unverified extension therefore stays the
  // user's choice (Codex discovers its own Chrome tools; the built-in browser
  // covers pages without a login). Only runs without Durango Code's bridge,
  // and so without the built-in browser, keep the separate-profile fallback.
  if (
    codexBrowserUseMode(options) === 'extension' &&
    integrationStatus?.ready !== true &&
    integrationStatus?.builtinAvailable === false
  ) {
    return { ...options, browserUseMode: 'mcp', browserAutoConnect: false };
  }
  return options;
};

const parseJsonOutput = (output) => {
  try {
    return JSON.parse(String(output || '').trim());
  } catch {
    return null;
  }
};

const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
const diagnosticCommand = (scriptPath, extraArgs = '') =>
  `node ${shellQuote(scriptPath)}${extraArgs ? ` ${extraArgs}` : ''}`;

const runDiagnostic = async (runCommand, command) => {
  try {
    return await runCommand(command, 10000);
  } catch (error) {
    // The bundled diagnostics intentionally use non-zero exits for missing or
    // disabled setup, but still print the structured result we need.
    return { stdout: error?.stdout || '', stderr: error?.stderr || '' };
  }
};

// Public plugin metadata declares which launches require Desktop's browser
// host. Never copy connection parameters from another process or send them
// to the renderer. A configured transport still needs a live browser handshake.
export const codexBrowserHostMissing = (server, env = process.env) =>
  server?.enabled !== false &&
  Array.isArray(server?.args) && server.args.includes('--require-browser-access') &&
  !hasCodexBrowserHost(env, server.env);

export const probeCodexBrowserIntegration = async (runCommand, readSkill = readFile, env = process.env) => {
  let pluginOutput = '';
  let mcpOutput = '';
  try {
    [{ stdout: pluginOutput = '' }, { stdout: mcpOutput = '' }] = await Promise.all([
      runCommand('codex plugin list --marketplace openai-bundled', 15000),
      runCommand('codex mcp list --json', 10000),
    ]);
  } catch {
    return {
      status: 'unavailable',
      ready: false,
      pluginInstalled: false,
      pluginEnabled: false,
      nodeReplEnabled: false,
      browserWorkflowAvailable: false,
      extensionInstalled: null,
      extensionEnabled: null,
      nativeHostReady: null,
      detail: 'Could not inspect this Codex installation. Durango Code’s built-in browser is used until Codex browser support is available.',
    };
  }

  const plugin = parseCodexChromePlugin(pluginOutput);
  const servers = parseJsonOutput(mcpOutput);
  const enabledServer = (name) => servers.find((entry) => entry?.name === name && entry.enabled !== false);
  const nodeReplEnabled = Array.isArray(servers) ? Boolean(enabledServer('node_repl')) : parseCodexNodeReplEnabled(mcpOutput);
  const cua = Array.isArray(servers) ? enabledServer('cua_repl') : null;
  const cuaReplEnabled = Array.isArray(servers) ? Boolean(cua) : parseMcpEnabled(mcpOutput, 'cua_repl');
  const desktopHostMissing = codexBrowserHostMissing(cua?.transport, env);
  let legacySkillAvailable = false;
  if (plugin.enabled && plugin.path && nodeReplEnabled && !cuaReplEnabled) {
    try {
      legacySkillAvailable = Boolean(String(await readSkill(
        path.join(plugin.path, 'skills', 'control-chrome', 'SKILL.md'), 'utf8'
      )).trim());
    } catch {}
  }
  // New Chrome packages use self-describing CUA tools and no longer ship the
  // legacy skill. An enabled generic node_repl alone is not a browser workflow.
  const browserWorkflowAvailable = cuaReplEnabled || (nodeReplEnabled && legacySkillAvailable);
  let extensionInstalled = null;
  let extensionEnabled = null;
  let nativeHostReady = null;

  if (plugin.enabled && plugin.path) {
    const scriptsDirectory = path.join(plugin.path, 'scripts');
    try {
      const [{ stdout: extensionOutput }, { stdout: nativeHostOutput }] = await Promise.all([
        runDiagnostic(
          runCommand,
          diagnosticCommand(path.join(scriptsDirectory, 'check-extension-installed.js'), '--browser chrome --json'),
        ),
        runDiagnostic(
          runCommand,
          diagnosticCommand(path.join(scriptsDirectory, 'check-native-host-manifest.js'), '--browser chrome --json'),
        ),
      ]);
      const extension = parseJsonOutput(extensionOutput);
      const nativeHost = parseJsonOutput(nativeHostOutput);
      extensionInstalled = extension?.installed === true;
      extensionEnabled = extension?.enabled === true;
      nativeHostReady = nativeHost?.correct === true;
    } catch {}
  }

  // Installation readiness and a successful per-turn connection are distinct.
  // The launcher supplies its own host for the current CUA protocol.
  const ready =
    plugin.enabled &&
    browserWorkflowAvailable &&
    extensionInstalled === true &&
    extensionEnabled === true &&
    nativeHostReady === true;
  let detail = 'Chrome extension setup detected. Durango Code checks the connection when a task uses it and falls back to its built-in browser if it cannot connect.';
  if (!plugin.installed || !plugin.enabled) {
    detail = 'The Codex Chrome plugin is not installed and enabled. Install or update Codex browser support; until then Codex uses the built-in browser.';
  } else if (!browserWorkflowAvailable) {
    detail = 'This Codex installation has no available Chrome browser workflow. Durango Code will use its built-in browser, without your Chrome logins or tabs.';
  } else if (extensionInstalled === false || extensionEnabled === false) {
    detail = 'Install and enable the ChatGPT Chrome extension to let Codex use your signed-in Chrome.';
  } else if (nativeHostReady === false) {
    detail = 'The Codex browser native host needs repair. Reinstall Codex browser support; until then Codex uses the built-in browser.';
  } else if (ready && desktopHostMissing) {
    detail = 'Durango starts a private connection for each Codex run using this extension. Chrome may ask for approval when you visit a site.';
  } else if (!ready) {
    detail = 'Codex could not verify the Chrome extension connection. Codex uses the built-in browser until setup is complete.';
  }

  return {
    status: ready ? 'ready' : 'setup-required',
    desktopHostMissing,
    ready,
    pluginInstalled: plugin.installed,
    pluginEnabled: plugin.enabled,
    nodeReplEnabled,
    browserWorkflowAvailable,
    extensionInstalled,
    extensionEnabled,
    nativeHostReady,
    detail,
  };
};

// Choose once at run start. Auto picks one extension. Only the explicit
// dual setting enables both extensions in the same run.
export const resolveCodexBrowserRun = async ({
  options, accessMode, appServer, review, builtin, chromeConnected, cuaOverride, probe,
}) => {
  const mode = codexBrowserUseMode(options, { chromeConnected });
  const eligible = appServer && !review && accessMode !== 'read-only';
  if (mode !== 'extension' && mode !== 'auto' && mode !== 'dual') return { options, host: false };
  const choose = (browserUseMode) => ({ options: { ...options, browserUseMode }, host: false });
  if (!eligible) return choose('builtin');
  if (mode === 'dual') {
    // Like manual ChatGPT selection, try the actual extension without a CLI
    // probe. No alternate Chrome transport for runs without an Orion bridge.
    if (!builtin) return choose('disabled');
    if (cuaOverride?.enabled === false) return choose('durango-chrome');
    return { options, host: true };
  }
  if (mode === 'auto' && chromeConnected && builtin) return choose('durango-chrome');
  const unavailable = () => ({ ...choose('builtin'), unavailable: true });
  if (cuaOverride?.enabled === false) return unavailable();
  // Manual extension selection is allowed to try the actual workflow even
  // when the CLI inventory is stale. Avoid shell probes on that hot path.
  if (mode === 'auto' || !builtin) {
    const integration = await probe();
    if (!integration.ready) {
      if (mode === 'auto') return unavailable();
      return {
        options: codexBrowserOptionsForIntegration(options, { ...integration, builtinAvailable: builtin }),
        host: false,
      };
    }
  }
  return { options: { ...options, browserUseMode: 'extension' }, host: true };
};
