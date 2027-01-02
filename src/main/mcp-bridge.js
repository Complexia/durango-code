import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { runShellCommand, shellPathSyncPromise } from './shell-env.js';
import { readThreadForAgent } from './thread-reader.js';
import { DURANGO_TOOL_NAMES, runDurangoTool } from './durango-tools.js';
import { USER_ACTION_TOOL_NAMES, runUserActionTool } from './user-actions.js';
import { SECRET_TOOL_NAMES, cancelSecretRequests, redactSecrets, resolveSecretRefs, runSecretTool } from './secret-requests.js';
import { VISUAL_TOOL_NAMES, runVisualTool } from './visual-tools.js';
import { emitAgentEvent } from './events.js';
import { issueMcpAppResourceHandle } from './mcp-apps.js';
import { formatToolInput } from './stream-adapters.js';
import { THEME_TOOL_NAMES, runThemeTool, themeMcpToolDefinitions } from './theme-tools.js';
import { APP_TOOL_NAMES, appBridgeToolDefinitions, runAppTool } from './app-tools.js';
import {
  COMPUTER_TOOL_NAMES,
  computerBridgeToolDefinitions,
  computerSettingsForRuntime,
  runComputerTool,
} from './computer-tools.js';
import { PROJECT_NOTES_TOOL_NAMES, projectNotesToolDefinitions, runProjectNotesTool } from './project-notes-tool.js';
import { NOTES_TOOL_NAMES, notesMcpToolDefinitions, runNotesTool } from './durango-notes-tools.js';
import { MOVIE_TOOL_NAMES, movieMcpToolDefinitions, runMovieTool } from './durango-movie-tools.js';
import { BROWSER_TOOL_NAMES, browserMcpToolDefinitions, hasBuiltinBrowser, runBrowserTool, signedInBrowserFor } from './browser-tools.js';
import { DEVICE_TOOL_NAMES, runDeviceTool } from './device-tools.js';
import { MACHINE_TOOL_NAMES, machineMcpToolDefinitions, machineToolsAvailable, runMachineTool } from './machine-tools.js';
import {
  CALL_APP_TOOL_NAME,
  LOAD_TOOLS_TOOL_NAME,
  createOnDemandMcps,
  onDemandMcpToolDefinitions,
} from './mcp-on-demand.js';
import { agentDeviceAccessAllowed, readDeviceSettingsCached } from './devices/device-settings.js';
import {
  acpOrionMcpServers,
  museOrionMcpServers,
  openCodeOrionMcpServers,
  pluginOrionMcpServers,
} from './orion-mcps.js';
import {
  isMcpBridgeProvider,
  probeProviderRunPluginSupport,
  providerDefersMcpToolsNatively,
} from './thread-reader-routing.js';

import {
  createBackgroundSubagents,
  headlessSubagentStartedText,
  spawnsSubagentsInBackground,
  subagentStartedText,
  waitSubagentsText,
  waitSubagentsTimeoutMs,
} from './background-subagents.js';

export let legacyMcpCleanupPromise = Promise.resolve();

// Orchestration: spawn_subagent calls waiting on the renderer to run the
// subthread and report back via the orchestration:subagentResult invoke.
export const pendingSubagentSpawns = new Map(); // spawnId -> { resolve, onOutcome, background, getSender, threadId }

// Subagents spawned in the background (providers whose MCP calls time out;
// see background-subagents.js): their reports wait here for wait_subagents.
// One nobody collected tells the renderer, which delivers it to the driver
// thread as a new message once that thread's turn has ended.
export const backgroundSubagents = createBackgroundSubagents({
  onUncollected: (entry) => {
    const sender = entry.getSender?.();
    if (!sender || sender.isDestroyed()) return;
    try {
      sender.send('orchestration:subagentReportsReady', { threadId: entry.driverThreadId });
    } catch {}
  },
});

const subagentOutcomeText = (payload) =>
  payload.ok
    ? payload.result || '(subagent returned no output)'
    : `Subagent failed: ${payload.result || 'unknown error'}`;

// The renderer created a spawn's subthread. A background spawn's call
// returns here; the report comes later through backgroundSubagents.
export const handleSubagentStarted = (payload) => {
  const pending = pendingSubagentSpawns.get(payload?.spawnId);
  if (!pending?.background) return { ok: false };
  pendingSubagentSpawns.delete(payload.spawnId);
  pending.cleanup?.();
  const entry = backgroundSubagents.start(payload.spawnId, {
    driverThreadId: pending.threadId,
    childThreadId: String(payload.childThreadId ?? ''),
    title: typeof payload.title === 'string' ? payload.title : '',
    model: typeof payload.model === 'string' ? payload.model : '',
    getSender: pending.getSender,
  });
  pending.resolve(subagentStartedText(entry));
  return { ok: true };
};

// The renderer reports a spawned subagent's outcome: it unblocks the
// spawn_subagent call that asked for it, or waits for wait_subagents when
// that call already returned (background spawns).
export const handleSubagentResult = (payload) => {
  const pending = pendingSubagentSpawns.get(payload?.spawnId);
  if (pending) {
    pendingSubagentSpawns.delete(payload.spawnId);
    pending.cleanup?.();
    // Stopped or deleted by the user (not a failure of its own).
    pending.onOutcome?.({ stopped: payload.stopped === true });
    pending.resolve(subagentOutcomeText(payload));
    return { ok: true };
  }
  const recorded = backgroundSubagents.finish(payload?.spawnId, {
    ok: payload?.ok === true,
    stopped: payload?.stopped === true,
    result: payload ? subagentOutcomeText(payload) : '',
    childMessageCount: payload?.childMessageCount,
  });
  return { ok: recorded };
};

// A driver thread whose turn ended reads the reports nobody collected.
export const takeSubagentReports = (threadId) =>
  typeof threadId === 'string' && threadId ? backgroundSubagents.take(threadId) : [];

export const peekSubagentReports = (threadId) =>
  typeof threadId === 'string' && threadId ? backgroundSubagents.peek(threadId) : [];

export const ackSubagentReports = (threadId, spawnIds) => {
  if (typeof threadId === 'string' && threadId) backgroundSubagents.ack(threadId, spawnIds);
};

export const listSubagentReportThreads = () => backgroundSubagents.readyDrivers();

// Drops already-finished uncollected reports for stopped/deleted driver threads.
export const discardSubagentReports = (threadIds) => {
  for (const threadId of threadIds ?? []) {
    if (typeof threadId === 'string' && threadId) backgroundSubagents.discard(threadId);
  }
};

// Orchestration: stop_subagent calls waiting on the renderer to halt the
// subthread and report back via the orchestration:subagentStopResult invoke.
export const pendingSubagentStops = new Map(); // stopId -> { resolve, cleanup }

// Drains and settles every pending spawn/stop promise when the renderer window
// closes or the app quits so waiting bridge/SDK tool calls never hang forever.
export const cancelPendingSubagentRequests = (
  reason = 'the Durango Code window is no longer available.'
) => {
  for (const [spawnId, pending] of [...pendingSubagentSpawns.entries()]) {
    pendingSubagentSpawns.delete(spawnId);
    pending.cleanup?.();
    pending.onOutcome?.({ stopped: true });
    pending.resolve(`Unable to spawn subagent: ${reason}`);
  }
  for (const [stopId, pending] of [...pendingSubagentStops.entries()]) {
    pendingSubagentStops.delete(stopId);
    pending.cleanup?.();
    pending.resolve(`Unable to stop subagent: ${reason}`);
  }
};

// Ask the renderer to run a subagent subthread and resolve with its final
// report. Failures resolve as text (never reject) so every caller — the
// Claude SDK tool and the socket bridge below — hands the model a readable
// outcome instead of a protocol error.
// `onOutcome({ stopped })` hears, just before the report resolves, whether
// the user stopped or deleted the subagent.
// `background`: resolve once the subthread has started instead of when it
// finishes (handleSubagentStarted); the report then waits in
// backgroundSubagents.
export const requestSubagentSpawn = (
  { getSender, threadId, projectPath, accessMode, abortController },
  args,
  { onOutcome, background = false, signal } = {}
) =>
  new Promise((resolve) => {
    const abortSignal = signal ?? abortController?.signal;
    if (abortSignal?.aborted) {
      onOutcome?.({ stopped: true });
      resolve('Unable to spawn subagent: the parent run was aborted.');
      return;
    }
    // Read the sender at call time: sessions rebind it when the window
    // closes and reopens.
    const sender = getSender();
    if (!sender || sender.isDestroyed()) {
      resolve('Unable to spawn subagent: the Durango Code window is no longer available.');
      return;
    }
    const spawnId = crypto.randomUUID();
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      pendingSubagentSpawns.delete(spawnId);
      onOutcome?.({ stopped: true });
      resolve('Unable to spawn subagent: the parent run was aborted.');
    };
    const cleanup = () => {
      abortSignal?.removeEventListener('abort', onAbort);
    };
    const settle = (text) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(text);
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    pendingSubagentSpawns.set(spawnId, {
      resolve: settle,
      onOutcome,
      background,
      getSender,
      threadId,
      cleanup,
    });
    try {
      sender.send('orchestration:spawnRequest', {
        spawnId,
        threadId,
        projectPath,
        accessMode,
        model: String(args.model ?? ''),
        prompt: String(args.prompt ?? ''),
        ...(args.title ? { title: String(args.title) } : {}),
        ...(args.role ? { role: String(args.role) } : {}),
        ...(args.effort ? { effort: String(args.effort) } : {}),
      });
    } catch {
      pendingSubagentSpawns.delete(spawnId);
      settle('Unable to spawn subagent: the Durango Code window is no longer available.');
    }
  });

// Ask the renderer to stop a running subagent subthread of the calling
// driver thread. Resolves as text for the same reason as spawns above.
export const requestSubagentStop = (
  { getSender, threadId, abortController },
  args,
  { signal } = {}
) =>
  new Promise((resolve) => {
    const abortSignal = signal ?? abortController?.signal;
    if (abortSignal?.aborted) {
      resolve('Unable to stop subagent: the parent run was aborted.');
      return;
    }
    const sender = getSender();
    if (!sender || sender.isDestroyed()) {
      resolve('Unable to stop subagent: the Durango Code window is no longer available.');
      return;
    }
    const stopId = crypto.randomUUID();
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      pendingSubagentStops.delete(stopId);
      resolve('Unable to stop subagent: the parent run was aborted.');
    };
    const cleanup = () => {
      abortSignal?.removeEventListener('abort', onAbort);
    };
    const settle = (text) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(text);
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    pendingSubagentStops.set(stopId, { resolve: settle, cleanup });
    try {
      sender.send('orchestration:stopRequest', {
        stopId,
        threadId,
        ...(args.model ? { model: String(args.model) } : {}),
        ...(args.title ? { title: String(args.title) } : {}),
        ...(args.all === true ? { all: true } : {}),
      });
    } catch {
      pendingSubagentStops.delete(stopId);
      settle('Unable to stop subagent: the Durango Code window is no longer available.');
    }
  });

// -------------------- Orion MCP bridge (non-Claude providers) --------------------
// Claude turns get spawn_subagent from the in-process SDK MCP server below;
// every other provider CLI is handed the dependency-free stdio shim written
// to userData. Cursor and Grok receive it through process-only plugins;
// Codex, Kimi, and OpenCode accept per-run MCP configuration directly. Every
// path carries an exact token, so concurrent runs never route by cwd.
export const mcpBridgeSessions = new Map(); // token -> { getSender, threadId, runId, projectPath, accessMode }

const combineAbortSignals = (first, second) => {
  if (first && second) return AbortSignal.any([first, second]);
  return first ?? second ?? undefined;
};

const verifyBridgeServerIdentity = (session, serverName, options = {}) => {
  const meta = session.onDemandMcps?.getServerMeta?.(serverName);
  if (!meta) return;
  if (options.expectedServerId && meta.id && meta.id !== options.expectedServerId) {
    throw Object.assign(new Error('Bound MCP server identity does not match the active bridge session.'), { code: -32001 });
  }
  if (options.expectedServerFingerprint && meta.fingerprint && meta.fingerprint !== options.expectedServerFingerprint) {
    throw Object.assign(new Error('Bound MCP server configuration changed; re-run the tool to continue.'), { code: -32001 });
  }
};

/**
 * Read a SEP-1865 `ui://` resource strictly from the exact bound bridge
 * session token (never scanning other sessions by nickname). Returns `null`
 * if that session is gone, released, or does not own `serverName`.
 */
export const readMcpResourceFromBridgeSession = async (bridgeToken, serverName, resourceUri, options = {}) => {
  if (typeof bridgeToken !== 'string' || !bridgeToken || typeof serverName !== 'string' || !serverName.trim()) {
    return null;
  }
  const session = mcpBridgeSessions.get(bridgeToken);
  if (!session || session.released || !session.onDemandMcps?.has?.(serverName)) return null;
  if (session.abortController?.signal?.aborted) {
    throw Object.assign(new Error('The originating MCP bridge session was aborted.'), { code: -32001 });
  }
  verifyBridgeServerIdentity(session, serverName, options);
  const signal = combineAbortSignals(options.signal, session.abortController?.signal);
  return await session.onDemandMcps.readResource(serverName, resourceUri, { ...options, signal });
};

export const listMcpToolsFromBridgeSession = async (bridgeToken, serverName, options = {}) => {
  if (typeof bridgeToken !== 'string' || !bridgeToken || typeof serverName !== 'string' || !serverName.trim()) {
    return null;
  }
  const session = mcpBridgeSessions.get(bridgeToken);
  if (!session || session.released || !session.onDemandMcps?.has?.(serverName)) return null;
  if (session.abortController?.signal?.aborted) {
    throw Object.assign(new Error('The originating MCP bridge session was aborted.'), { code: -32001 });
  }
  if (session.accessMode === 'read-only' || options.accessMode === 'read-only') {
    throw Object.assign(
      new Error(`Read only: tools of connected apps (${serverName}) can't be called. Switch the access mode to allow MCP App tool calls.`),
      { code: -32003 }
    );
  }
  verifyBridgeServerIdentity(session, serverName, options);
  if (typeof session.onDemandMcps.listToolsForApp !== 'function') return null;
  const signal = combineAbortSignals(options.signal, session.abortController?.signal);
  return await session.onDemandMcps.listToolsForApp(serverName, { ...options, signal });
};

export const callMcpToolFromBridgeSession = async (bridgeToken, serverName, toolName, toolArgs, options = {}) => {
  if (typeof bridgeToken !== 'string' || !bridgeToken || typeof serverName !== 'string' || !serverName.trim()) {
    return null;
  }
  const session = mcpBridgeSessions.get(bridgeToken);
  if (!session || session.released || !session.onDemandMcps?.has?.(serverName)) return null;
  if (session.abortController?.signal?.aborted) {
    throw Object.assign(new Error('The originating MCP bridge session was aborted.'), { code: -32001 });
  }
  const effectiveAccessMode =
    session.accessMode === 'read-only' || options.accessMode === 'read-only'
      ? 'read-only'
      : session.accessMode ?? options.accessMode ?? null;
  if (effectiveAccessMode === 'read-only') {
    throw Object.assign(
      new Error(`Read only: tools of connected apps (${serverName}) can't be called. Switch the access mode to allow MCP App tool calls.`),
      { code: -32003 }
    );
  }
  verifyBridgeServerIdentity(session, serverName, options);
  if (typeof session.onDemandMcps.callToolForApp !== 'function') return null;
  const signal = combineAbortSignals(options.signal, session.abortController?.signal);
  return await session.onDemandMcps.callToolForApp(serverName, toolName, toolArgs, {
    ...options,
    signal,
    accessMode: effectiveAccessMode,
  });
};

// macOS limits Unix domain socket `sun_path` to 104 bytes including the NUL
// terminator. Stay safely underneath it by falling back to a short tmpdir path
// when the userData directory path is too long.
export const UNIX_SOCKET_MAX_PATH_BYTES = 100;

export const resolveMcpBridgeSocketPath = ({
  userDataDir = app.getPath('userData'),
  tmpDir = os.tmpdir(),
  platform = process.platform,
} = {}) => {
  const instanceId = crypto
    .createHash('sha256')
    .update(String(userDataDir))
    .digest('hex')
    .slice(0, 16);
  if (platform === 'win32') return `\\\\.\\pipe\\orion-mcp-${instanceId}`;
  const preferred = path.join(userDataDir, `orion-mcp-${instanceId}.sock`);
  if (Buffer.byteLength(preferred, 'utf8') <= UNIX_SOCKET_MAX_PATH_BYTES) {
    return preferred;
  }
  const tmpCandidate = path.join(tmpDir, `omcp-${instanceId}.sock`);
  if (Buffer.byteLength(tmpCandidate, 'utf8') <= UNIX_SOCKET_MAX_PATH_BYTES) {
    return tmpCandidate;
  }
  return path.join('/tmp', `omcp-${instanceId}.sock`);
};

export const mcpBridgeSocketPath = () => resolveMcpBridgeSocketPath();

let mcpBridgeShimSourcePromise = null;
const loadMcpBridgeShimSource = () => {
  mcpBridgeShimSourcePromise ??= import('../mcp-bridge-shim.cjs?raw')
    .then((mod) => mod.default)
    .catch((error) => {
      mcpBridgeShimSourcePromise = null;
      throw error;
    });
  return mcpBridgeShimSourcePromise;
};

let mcpBridgeShimHandlerPromise = null;
const loadCreateOrionMcpBridgeHandler = () => {
  mcpBridgeShimHandlerPromise ??= import('../mcp-bridge-shim.cjs')
    .then((mod) => (mod.default ?? mod).createOrionMcpBridgeHandler)
    .catch((error) => {
      mcpBridgeShimHandlerPromise = null;
      throw error;
    });
  return mcpBridgeShimHandlerPromise;
};

// Shared tool dispatcher used by both the Unix socket bridge (stdio shim) and
// the direct loopback HTTP MCP endpoint. Always returns a secret-scrubbed
// `{ ok, text, ... }` result and never rejects.
export const dispatchBridgeToolCall = async (session, tool, rawArgs, { signal: callSignal } = {}) => {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const effectiveSignal = combineAbortSignals(callSignal, session.abortController?.signal);
  // `alsoValues`: secrets this call was handed through refs, scrubbed
  // whatever their length.
  let alsoValues = [];
  const finish = (ok, text, extra) =>
    redactSecrets({ ok, text, ...(extra ?? {}) }, { alsoValues });

  // A Durango bot's reply on Codex, Antigravity, Grok or Muse
  // (registerBotToolsBridge): the server lists the bot's tools plus the
  // on-demand connector tools (`load_tools`, `call_app_tool`, mcp-on-demand.js)
  // for Durango account connectors and Durango Code MCP servers; bot tool calls
  // go to the reply (bot-harness-lanes.js).
  if (session.bot) {
    const onDemandNames = session.onDemandMcps?.names() ?? [];
    if (tool === '__tools') {
      return finish(true, '', {
        tools: [
          ...session.bot.tools,
          ...onDemandMcpToolDefinitions(onDemandNames, { secretRefs: false }),
        ],
      });
    }
    if (tool === LOAD_TOOLS_TOOL_NAME || tool === CALL_APP_TOOL_NAME) {
      if (!session.onDemandMcps || onDemandNames.length === 0) {
        return finish(false, 'No connected apps are available in this reply.');
      }
      try {
        const { ok, text, content } =
          tool === LOAD_TOOLS_TOOL_NAME
            ? await session.onDemandMcps.load(args)
            : await session.onDemandMcps.call(args, { accessMode: session.accessMode });
        return finish(ok, text, Array.isArray(content) && content.length ? { content } : undefined);
      } catch (error) {
        return finish(false, `${tool} failed: ${error?.message ?? error}`);
      }
    }
    if (!session.bot.tools.some((definition) => definition.name === tool)) return finish(false, `Unknown tool: ${tool}`);
    try {
      const result = await session.bot.call(tool, args);
      return finish(result?.ok !== false, String(result?.text ?? ''));
    } catch (error) {
      return finish(false, `The ${tool} tool failed: ${error?.message ?? error}`);
    }
  }

  if (!session.bot && Array.isArray(session.excludeTools) && session.excludeTools.includes(tool)) {
    return finish(false, `The ${tool} tool is not available in this session.`);
  }

  // The shim's tools/list (and the HTTP handler) asks which tools this run
  // gets beyond its fixed set, so the browser_* schemas live only in
  // browser-tools.js.
  if (tool === '__tools') {
    const desktopControl = session.desktopControl ?? computerSettingsForRuntime();
    const computerTools = desktopControl.enabled
      ? computerBridgeToolDefinitions(session.accessMode, desktopControl).map((definition) =>
          desktopControl.toolLoading === 'on-demand' ? { ...definition, onDemandOnly: true } : definition
        )
      : [];
    return finish(true, '', {
      tools: [
        ...(hasBuiltinBrowser(session.browserMode) ? browserMcpToolDefinitions(session.accessMode) : []),
        // The user's other machines, while remote control can reach one.
        ...(session.machinesEnabled ? machineMcpToolDefinitions(session.accessMode, { hopDepth: session.hopDepth, threadId: session.threadId }) : []),
        // The run's MCP servers load on demand (mcp-on-demand.js).
        ...onDemandMcpToolDefinitions(session.onDemandMcps?.names() ?? [], {
          durangoHint: session.onDemandMcps?.durangoHint,
        }),
        // Restyling Durango Code itself (theme-tools.js).
        ...themeMcpToolDefinitions(session.accessMode),
        // Using Durango Code's own window (app-tools.js).
        ...appBridgeToolDefinitions(session.accessMode),
        // Native Desktop Control (computer-tools.js).
        ...computerTools,
        // The thread's project notes (project-notes-tool.js).
        ...projectNotesToolDefinitions(),
        // Durango Notes (/notes, durango-notes-tools.js).
        ...notesMcpToolDefinitions(session.accessMode),
        // Creator Studio Movie Editor (durango-movie-tools.js).
        ...movieMcpToolDefinitions({ accessMode: session.accessMode }),
      ],
    });
  }
  if (tool === LOAD_TOOLS_TOOL_NAME || tool === CALL_APP_TOOL_NAME) {
    if (!session.onDemandMcps || session.onDemandMcps.names().length === 0) {
      return finish(false, 'No connected apps are available in this run.');
    }
    // A connected app's tool takes secrets: refs in its arguments become
    // the values (secret-requests.js).
    let appArgs = args;
    if (tool === CALL_APP_TOOL_NAME) {
      const resolved = resolveSecretRefs(args, { threadId: session.threadId });
      if (!resolved.ok) return finish(false, resolved.text);
      appArgs = resolved.value;
      alsoValues = resolved.values;
    }
    // Capture turn identity before async dispatch so late results after a turn
    // ends or rebinds never emit activities onto the next turn.
    const capturedRunId = session.runId;
    const capturedThreadId = session.threadId;
    const capturedGeneration = session.turnGeneration ?? 0;
    const redactCall = (value) => redactSecrets(value, { alsoValues });
    try {
      const { ok, text, content, mcpApp } =
        tool === LOAD_TOOLS_TOOL_NAME
          ? await session.onDemandMcps.load(args)
          : await session.onDemandMcps.call(appArgs, { accessMode: session.accessMode, redact: redactCall });
      const sameTurn =
        !session.released &&
        !session.abortController?.signal?.aborted &&
        session.runId === capturedRunId &&
        session.threadId === capturedThreadId &&
        (session.turnGeneration ?? 0) === capturedGeneration;
      if (tool === CALL_APP_TOOL_NAME && mcpApp && sameTurn && capturedRunId && capturedThreadId) {
        const sender = session.getSender?.();
        if (sender && !sender.isDestroyed?.()) {
          const safeMcpApp = redactCall(mcpApp);
          const bridgeMeta = session.onDemandMcps?.getServerMeta?.(safeMcpApp.serverName) ?? null;
          const resourceHandle = issueMcpAppResourceHandle(
            {
              runId: capturedRunId,
              threadId: capturedThreadId,
              providerId: session.providerId,
              serverKind: 'bridge',
              serverName: safeMcpApp.serverName,
              serverId: bridgeMeta?.id ?? safeMcpApp.serverId,
              serverFingerprint: bridgeMeta?.fingerprint ?? null,
              resourceUri: safeMcpApp.resourceUri,
              projectPath: session.projectPath,
              bridgeToken: session.token,
              accessMode: session.accessMode ?? null,
              attachedServerIds: session.attachedServerIds,
              inlineHtml: safeMcpApp.inlineHtml ?? null,
              inlineCsp: safeMcpApp.csp ?? null,
              inlineMimeType: safeMcpApp.mimeType ?? null,
            },
            { redact: redactCall }
          );
          const boundMcpApp = resourceHandle ? { ...safeMcpApp, resourceHandle } : safeMcpApp;
          const safeText = redactCall(text);
          const safeInput = formatToolInput(boundMcpApp.toolInput);
          try {
            emitAgentEvent(sender, {
              runId: capturedRunId,
              threadId: capturedThreadId,
              type: 'activity',
              activity: {
                key: `mcp-app:${crypto.randomUUID().slice(0, 8)}`,
                type: 'tool',
                kind: 'mcp-app',
                title: boundMcpApp.title || `${boundMcpApp.toolName} · ${boundMcpApp.serverName}`,
                toolName: `mcp__${boundMcpApp.serverName}__${boundMcpApp.toolName}`,
                status: ok ? 'done' : 'error',
                ...(safeInput ? { input: safeInput } : {}),
                ...(typeof safeText === 'string' && safeText ? { output: safeText } : {}),
                mcpApp: boundMcpApp,
              },
            });
          } catch {}
        }
      }
      return finish(ok, text, Array.isArray(content) && content.length ? { content } : undefined);
    } catch (error) {
      return finish(false, `${tool} failed: ${error?.message ?? error}`);
    }
  }
  if (BROWSER_TOOL_NAMES.includes(tool)) {
    if (!hasBuiltinBrowser(session.browserMode)) {
      return finish(false, 'The built-in browser is turned off for this provider in Durango Code settings.');
    }
    try {
      const { ok, text, images } = await runBrowserTool(tool, args, {
        ...session,
        browserMode: session.browserMode,
        signedInBrowser: signedInBrowserFor(session.browserMode),
        signal: effectiveSignal,
      });
      return finish(
        ok,
        text,
        images?.length
          ? {
              content: [
                { type: 'text', text },
                ...images.map((image) => ({ type: 'image', data: image.data, mimeType: image.mimeType })),
              ],
            }
          : undefined
      );
    } catch (error) {
      return finish(false, `Browser tool failed: ${error?.message ?? error}`);
    }
  }
  if (tool === 'spawn_subagent') {
    if (
      typeof args.model !== 'string' ||
      !args.model.trim() ||
      typeof args.prompt !== 'string' ||
      !args.prompt.trim()
    ) {
      return finish(false, 'spawn_subagent requires string `model` and `prompt` arguments.');
    }
    if (args.effort !== undefined && typeof args.effort !== 'string') {
      return finish(false, 'spawn_subagent takes an optional string `effort` argument.');
    }
    if (typeof session.headlessSubagentRunner === 'function') {
      const spawnId = crypto.randomUUID();
      const subAbort = new AbortController();
      const runSignal = combineAbortSignals(subAbort.signal, effectiveSignal);
      const entry = {
        id: spawnId,
        model: args.model.trim(),
        title: typeof args.title === 'string' ? args.title.trim() : '',
        abortController: subAbort,
      };
      session.headlessSubagents?.set(spawnId, entry);
      const execute = async () => {
        try {
          const outcome = await session.headlessSubagentRunner({
            spawnId,
            model: entry.model,
            prompt: args.prompt.trim(),
            ...(typeof args.effort === 'string' && args.effort.trim() ? { effort: args.effort.trim() } : {}),
            ...(entry.title ? { title: entry.title } : {}),
            ...(typeof args.role === 'string' && args.role.trim() ? { role: args.role.trim() } : {}),
            cwd: session.projectPath,
            accessMode: session.accessMode,
            signal: runSignal,
          });
          if (typeof outcome === 'string') return { ok: true, result: outcome };
          if (outcome && typeof outcome === 'object') {
            return {
              ok: outcome.ok !== false,
              result: String(outcome.result ?? outcome.text ?? ''),
              stopped: outcome.stopped === true || runSignal?.aborted === true,
            };
          }
          return { ok: true, result: '' };
        } catch (error) {
          return {
            ok: false,
            stopped: runSignal?.aborted === true,
            result: error?.message || String(error),
          };
        } finally {
          session.headlessSubagents?.delete(spawnId);
        }
      };
      if (spawnsSubagentsInBackground(session.providerId)) {
        const bgKey = session.runId || session.threadId;
        const bgEntry = backgroundSubagents.start(spawnId, {
          driverThreadId: bgKey,
          childThreadId: spawnId,
          title: entry.title || entry.model,
          model: entry.model,
          getSender: null,
        });
        void execute().then((outcome) => {
          backgroundSubagents.finish(spawnId, {
            ok: outcome.ok,
            stopped: outcome.stopped === true,
            result: subagentOutcomeText(outcome),
          });
        });
        return finish(true, headlessSubagentStartedText(bgEntry));
      }
      const outcome = await execute();
      return finish(true, subagentOutcomeText(outcome));
    }
    const text = await requestSubagentSpawn(session, args, {
      background: spawnsSubagentsInBackground(session.providerId),
      signal: effectiveSignal,
    });
    return finish(true, text);
  }
  if (tool === 'wait_subagents') {
    if (args.timeout_seconds !== undefined && typeof args.timeout_seconds !== 'number') {
      return finish(false, 'wait_subagents takes an optional number `timeout_seconds` argument.');
    }
    const bgKey = typeof session.headlessSubagentRunner === 'function' ? session.runId || session.threadId : session.threadId;
    const outcome = await backgroundSubagents.wait(bgKey, {
      timeoutMs: waitSubagentsTimeoutMs(args.timeout_seconds),
      signal: effectiveSignal,
    });
    return finish(true, waitSubagentsText(outcome));
  }
  if (tool === 'stop_subagent') {
    if (
      (args.model !== undefined && typeof args.model !== 'string') ||
      (args.title !== undefined && typeof args.title !== 'string') ||
      (args.all !== undefined && typeof args.all !== 'boolean')
    ) {
      return finish(
        false,
        'stop_subagent takes optional string `model`/`title` and boolean `all` arguments.'
      );
    }
    if (typeof session.headlessSubagentRunner === 'function') {
      const running = [...(session.headlessSubagents?.values() ?? [])];
      if (running.length === 0) return finish(true, 'No subagents are currently running.');
      const modelFilter = typeof args.model === 'string' ? args.model.trim().toLowerCase() : '';
      const titleFilter = typeof args.title === 'string' ? args.title.trim().toLowerCase() : '';
      const matches = running.filter((item) => {
        if (modelFilter && !item.model.toLowerCase().includes(modelFilter)) return false;
        if (titleFilter && !item.title.toLowerCase().includes(titleFilter)) return false;
        return true;
      });
      if (matches.length === 0) {
        return finish(
          true,
          `No running subagent matched. Running: ${running.map((item) => `${item.model}${item.title ? ` (${item.title})` : ''}`).join(', ')}.`
        );
      }
      if (matches.length > 1 && args.all !== true) {
        return finish(
          true,
          `Selector matched ${matches.length} running subagents (${matches.map((item) => `${item.model}${item.title ? ` (${item.title})` : ''}`).join(', ')}). Narrow the selector or pass all: true.`
        );
      }
      for (const item of matches) {
        try {
          item.abortController.abort(new Error('Subagent stopped by caller.'));
        } catch {}
        session.headlessSubagents?.delete(item.id);
      }
      return finish(
        true,
        `Stopped ${matches.map((item) => `${item.model}${item.title ? ` (${item.title})` : ''}`).join(', ')}.`
      );
    }
    const text = await requestSubagentStop(session, args, {
      signal: effectiveSignal,
    });
    return finish(true, text);
  }
  if (tool === 'read_thread') {
    if (typeof args.thread_id !== 'string' || !args.thread_id.trim()) {
      return finish(false, 'read_thread requires a string `thread_id` argument.');
    }
    try {
      const text = await readThreadForAgent(args);
      return finish(true, text);
    } catch (error) {
      return finish(false, `Could not read the thread: ${error?.message ?? error}`);
    }
  }
  if (DURANGO_TOOL_NAMES.includes(tool)) {
    if (session.memoryDisabled) {
      return finish(false, 'Memory and past chat access are disabled for this chat.');
    }
    // Resolves (never rejects) with readable text, including when the
    // user is signed out or Durango is unreachable.
    try {
      const { ok, text } = await runDurangoTool(tool, args, { accessMode: session.accessMode });
      return finish(ok, text);
    } catch (error) {
      return finish(false, `Durango request failed: ${error?.message ?? error}`);
    }
  }
  if (USER_ACTION_TOOL_NAMES.includes(tool)) {
    const { ok, text } = await runUserActionTool(tool, args, session);
    return finish(ok, text);
  }
  if (SECRET_TOOL_NAMES.includes(tool)) {
    // Blocks until the user answers; the run's release or per-call cancel stops it.
    const { ok, text } = await runSecretTool(tool, args, { ...session, owner: session, signal: effectiveSignal });
    return finish(ok, text);
  }
  if (THEME_TOOL_NAMES.includes(tool)) {
    // Resolves, never rejects; screenshots come back as image blocks.
    const { ok, text, content } = await runThemeTool(tool, args, {
      getSender: session.getSender,
      threadId: session.threadId,
      runId: session.runId,
      accessMode: session.accessMode,
      signal: effectiveSignal,
    });
    return finish(ok, text, Array.isArray(content) && content.length ? { content } : undefined);
  }
  if (APP_TOOL_NAMES.includes(tool)) {
    // Re-checks the run's access mode; resolves, never rejects. These
    // providers can't be relied on to ask before an action (Codex approves
    // every orion tool), so actions need Full access here.
    const { ok, text, content } = await runAppTool(tool, args, {
      getSender: session.getSender,
      threadId: session.threadId,
      accessMode: session.accessMode,
      requireFullAccess: true,
    });
    return finish(ok, text, Array.isArray(content) && content.length ? { content } : undefined);
  }
  if (COMPUTER_TOOL_NAMES.includes(tool)) {
    const { ok, text, content } = await runComputerTool(tool, args, {
      threadId: session.threadId,
      accessMode: session.accessMode,
      signal: effectiveSignal,
    });
    return finish(ok, text, Array.isArray(content) && content.length ? { content } : undefined);
  }
  if (PROJECT_NOTES_TOOL_NAMES.includes(tool)) {
    const { ok, text } = await runProjectNotesTool(tool, args, {
      projectId: session.projectId,
      projectPath: session.projectPath,
    });
    return finish(ok, text);
  }
  if (NOTES_TOOL_NAMES.includes(tool)) {
    const { ok, text } = await runNotesTool(tool, args, {
      accessMode: session.accessMode,
      threadId: session.threadId,
    });
    return finish(ok, text);
  }
  if (MOVIE_TOOL_NAMES.includes(tool)) {
    const { ok, text } = await runMovieTool(tool, args, {
      accessMode: session.accessMode,
    });
    return finish(ok, text);
  }
  if (VISUAL_TOOL_NAMES.includes(tool)) {
    const { ok, text } = await runVisualTool(tool, args, session);
    return finish(ok, text);
  }
  if (DEVICE_TOOL_NAMES.includes(tool)) {
    // Re-checks the user's device settings and the run's access mode
    // itself; resolves, never rejects.
    const { ok, text, content } = await runDeviceTool(tool, args, {
      threadId: session.threadId,
      getSender: session.getSender,
      accessMode: session.accessMode,
    });
    return finish(ok, text, Array.isArray(content) && content.length ? { content } : undefined);
  }
  if (MACHINE_TOOL_NAMES.includes(tool)) {
    if (!session.machinesEnabled) {
      return finish(false, 'No other machine was reachable when this run started.');
    }
    // Re-checks remote control and the run's access mode; resolves,
    // never rejects.
    const { ok, text } = await runMachineTool(tool, args, {
      accessMode: session.accessMode,
      projectPath: session.projectPath,
      threadId: session.threadId,
      providerId: session.providerId,
      modelId: session.modelId,
      hopDepth: session.hopDepth,
      remoteOriginChain: session.remoteOriginChain,
      // These providers can't be relied on to ask before a command
      // (Codex approves every orion tool): Full access only.
      requireFullAccess: true,
      // Stopping the run or cancelling this call ends a command/wait.
      signal: effectiveSignal,
    });
    return finish(ok, text);
  }
  return finish(false, `Unknown tool: ${tool}`);
};

export const MCP_BRIDGE_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export const handleMcpBridgeConnection = (
  socket,
  { maxBufferBytes = MCP_BRIDGE_MAX_BUFFER_BYTES } = {}
) => {
  let buffer = '';
  let bufferBytes = 0;
  // Per-call AbortControllers scoped to this socket so cancelling one MCP
  // request (`notifications/cancelled` → `{ cancel: true }` or socket close)
  // aborts only that tool call without aborting the parent turn.
  const inFlightById = new Map(); // id -> { token, abortController }

  const abortAllInFlight = (reason = 'MCP bridge call cancelled.') => {
    const err = new Error(reason);
    err.code = 'CANCELLED';
    for (const entry of [...inFlightById.values()]) {
      if (!entry.abortController.signal.aborted) {
        entry.abortController.abort(err);
      }
    }
    inFlightById.clear();
  };

  socket.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    const chunkBytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(text, 'utf8');
    if (bufferBytes + chunkBytes > maxBufferBytes) {
      buffer = '';
      bufferBytes = 0;
      abortAllInFlight('MCP bridge message exceeded maximum buffer size.');
      try {
        socket.destroy(new Error('MCP bridge message exceeded maximum buffer size.'));
      } catch {}
      return;
    }
    buffer += text;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message = null;
      try {
        message = JSON.parse(line);
      } catch {}
      if (!message || message.id === undefined) continue;
      const sendReply = (payload) => {
        try {
          socket.write(`${JSON.stringify({ id: message.id, ...payload })}\n`);
        } catch {}
      };
      const session =
        typeof message.token === 'string' && message.token
          ? mcpBridgeSessions.get(message.token)
          : undefined;
      if (message.cancel === true) {
        const entry = inFlightById.get(message.id);
        if (entry && session && entry.token === message.token) {
          inFlightById.delete(message.id);
          if (!entry.abortController.signal.aborted) {
            const err = new Error(
              typeof message.reason === 'string' && message.reason ? message.reason : 'MCP tool call cancelled.'
            );
            err.code = 'CANCELLED';
            entry.abortController.abort(err);
          }
        }
        continue;
      }
      if (!session || session.released || session.abortController?.signal?.aborted) {
        sendReply({
          ok: false,
          text: 'This Durango Code agent session token is missing, invalid, or expired.',
        });
        continue;
      }
      const callAbort = new AbortController();
      inFlightById.set(message.id, { token: message.token, abortController: callAbort });
      void dispatchBridgeToolCall(session, message.tool, message.args, { signal: callAbort.signal })
        .finally(() => {
          if (inFlightById.get(message.id)?.abortController === callAbort) {
            inFlightById.delete(message.id);
          }
        })
        .then((result) => {
          if (!callAbort.signal.aborted) sendReply(result);
        });
    }
    bufferBytes = Buffer.byteLength(buffer, 'utf8');
  });
  socket.on('close', () => {
    abortAllInFlight('MCP bridge socket closed.');
  });
  socket.on('error', () => {
    abortAllInFlight('MCP bridge socket error.');
  });
};

// -------------------- Direct HTTP MCP bridge (Streamable HTTP) --------------------
// ACP providers that advertise `mcpCapabilities.http === true` (e.g. Antigravity)
// connect directly to this loopback HTTP endpoint with a per-run bearer token
// instead of spawning an ELECTRON_RUN_AS_NODE stdio shim child process.
const MCP_HTTP_MAX_BODY_BYTES = 10 * 1024 * 1024;
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

const isAllowedLoopbackHost = (hostHeader, expectedPort) => {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;
  try {
    const parsed = new URL(`http://${hostHeader.trim()}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return false;
    }
    if (!LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) return false;
    if (expectedPort && (!parsed.port || Number(parsed.port) !== expectedPort)) return false;
    return true;
  } catch {
    return false;
  }
};

const isAllowedOrigin = (originHeader) => {
  if (originHeader === undefined) return true;
  if (typeof originHeader !== 'string' || !originHeader.trim()) return false;
  try {
    const parsed = new URL(originHeader.trim());
    return LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
};

const constantTimeTokenEqual = (presented, candidate) => {
  const presentedBuf = Buffer.from(presented, 'utf8');
  const candidateBuf = Buffer.from(candidate, 'utf8');
  if (presentedBuf.length !== candidateBuf.length) return false;
  return crypto.timingSafeEqual(presentedBuf, candidateBuf);
};

const authenticateMcpHttpSession = (authHeader) => {
  if (typeof authHeader !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) return null;
  const presented = match[1];
  const candidateSession = mcpBridgeSessions.get(presented);
  if (!candidateSession || typeof candidateSession.token !== 'string') return null;
  return constantTimeTokenEqual(presented, candidateSession.token) ? candidateSession : null;
};

export const invalidateMcpBridgeExtraTools = () => {
  for (const session of mcpBridgeSessions.values()) {
    session.httpMcpHandler?.resetExtraToolsCache?.();
  }
};

const getHttpMcpHandler = async (session) => {
  if (!session.httpMcpHandler) {
    const createOrionMcpBridgeHandler = await loadCreateOrionMcpBridgeHandler();
    if (!session.httpMcpHandler) {
      const desktopControl = session.bot ? null : (session.desktopControl ?? computerSettingsForRuntime());
      const hasOnDemandComputerTools = Boolean(
        desktopControl?.enabled && desktopControl?.toolLoading === 'on-demand'
      );
      session.httpMcpHandler = createOrionMcpBridgeHandler({
        botTools: Boolean(session.bot),
        serverName: session.serverName ?? null,
        excludeTools: session.excludeTools ?? [],
        devicesEnabled: session.devicesEnabled === true,
        compactTools:
          session.compactTools !== undefined
            ? session.compactTools === true
            : !providerDefersMcpToolsNatively(session.providerId),
        describeServer:
          session.describeServer !== undefined
            ? session.describeServer === true
            : session.providerId === 'codex',
        backgroundSubagents:
          session.backgroundSubagents !== undefined
            ? session.backgroundSubagents === true
            : spawnsSubagentsInBackground(session.providerId),
        cacheExtraTools: true,
        listChanged: hasOnDemandComputerTools,
        callOrion: (tool, args, { signal } = {}) => {
          if (session.released || session.abortController?.signal?.aborted) {
            return Promise.resolve({ ok: false, text: 'This agent turn has already ended.' });
          }
          return dispatchBridgeToolCall(session, tool, args, { signal });
        },
      });
    }
  }
  return session.httpMcpHandler;
};

const sendHttpJson = (res, status, payload, extraHeaders = {}) => {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(payload));
};

const acceptsEventStream = (acceptHeader) =>
  typeof acceptHeader === 'string' && /(?:^|,)\s*text\/event-stream\b/i.test(acceptHeader);

const sendHttpSseMessages = (res, messages) => {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  let body = '';
  for (const message of messages) {
    body += `event: message\ndata: ${JSON.stringify(message)}\n\n`;
  }
  res.end(body);
};

const readHttpRequestBody = (req, maxBytes = MCP_HTTP_MAX_BODY_BYTES) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const error = new Error('Request body too large');
        error.code = 'PAYLOAD_TOO_LARGE';
        fail(error);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', fail);
  });

const handleMcpHttpJsonRpcMessage = async (handler, message, options) => {
  if (!isPlainRecord(message)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }
  if (typeof message.method !== 'string') {
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
    // A JSON-RPC response sent by the client has no method; accept silently.
    if (!hasId || Object.prototype.hasOwnProperty.call(message, 'result') || Object.prototype.hasOwnProperty.call(message, 'error')) {
      return null;
    }
    return {
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }
  return handler.handleMessage(message, options);
};

const handleMcpHttpRequest = async (req, res, expectedPort) => {
  try {
    if (!isAllowedLoopbackHost(req.headers.host, expectedPort) || !isAllowedOrigin(req.headers.origin)) {
      sendHttpJson(res, 403, { error: 'Forbidden' });
      return;
    }
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      sendHttpJson(res, 400, { error: 'Invalid URL' });
      return;
    }
    if (pathname !== '/mcp') {
      sendHttpJson(res, 404, { error: 'Not found' });
      return;
    }
    const session = authenticateMcpHttpSession(req.headers.authorization);
    if (!session || session.released || session.abortController?.signal?.aborted) {
      sendHttpJson(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      return;
    }
    const expectedGeneration = session.turnGeneration ?? 0;
    const isSessionStillValid = () =>
      !session.released &&
      mcpBridgeSessions.get(session.token) === session &&
      (session.turnGeneration ?? 0) === expectedGeneration &&
      !session.abortController?.signal?.aborted;
    const method = (req.method || '').toUpperCase();
    if (method === 'GET') {
      sendHttpJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST, DELETE' });
      return;
    }
    if (method === 'DELETE') {
      session.httpMcpHandler = null;
      if (!res.writableEnded && !res.destroyed) res.writeHead(204).end();
      return;
    }
    if (method !== 'POST') {
      sendHttpJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST, DELETE' });
      return;
    }
    let rawBody;
    try {
      rawBody = await readHttpRequestBody(req);
    } catch (error) {
      if (error?.code === 'PAYLOAD_TOO_LARGE') {
        sendHttpJson(res, 413, { error: 'Request body too large' });
        return;
      }
      throw error;
    }
    // Revalidate token registration, turn generation, and abort state after
    // awaiting the request body so a late-arriving body cannot execute after
    // the turn stopped, rebound, or released its bridge token.
    if (!isSessionStillValid()) {
      sendHttpJson(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      return;
    }
    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      sendHttpJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }
    const handler = await getHttpMcpHandler(session);
    const emittedNotifications = [];
    const onNotification = (notification) => {
      if (isPlainRecord(notification)) emittedNotifications.push(notification);
    };
    const dispatchGuarded = (entry) => {
      if (!isSessionStillValid()) {
        return Promise.resolve({
          jsonrpc: '2.0',
          id: isPlainRecord(entry) && entry.id !== undefined ? entry.id : null,
          error: { code: -32001, message: 'Session ended.' },
        });
      }
      return handleMcpHttpJsonRpcMessage(handler, entry, { onNotification });
    };
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        sendHttpJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }
      const replies = (
        await Promise.all(payload.map((entry) => dispatchGuarded(entry)))
      ).filter((reply) => reply !== null);
      if (replies.length === 0) {
        if (!res.writableEnded && !res.destroyed) res.writeHead(202).end();
        return;
      }
      if (emittedNotifications.length > 0 && acceptsEventStream(req.headers.accept)) {
        sendHttpSseMessages(res, [...emittedNotifications, ...replies]);
        return;
      }
      sendHttpJson(res, 200, replies);
      return;
    }
    if (!isPlainRecord(payload)) {
      sendHttpJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      });
      return;
    }
    const reply = await dispatchGuarded(payload);
    if (reply === null) {
      if (!res.writableEnded && !res.destroyed) res.writeHead(202).end();
      return;
    }
    if (emittedNotifications.length > 0 && acceptsEventStream(req.headers.accept)) {
      sendHttpSseMessages(res, [...emittedNotifications, reply]);
      return;
    }
    sendHttpJson(res, 200, reply);
  } catch (error) {
    console.error('Orion HTTP MCP bridge request error:', error);
    sendHttpJson(res, 500, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32603, message: 'Internal error' },
    });
  }
};

let mcpBridgeServer = null;
let mcpHttpServer = null;

export let mcpBridgePromise = null;
export const ensureMcpBridge = () => {
  if (!mcpBridgePromise) {
    mcpBridgePromise = (async () => {
      const shimPath = path.join(app.getPath('userData'), 'orion-mcp-bridge.cjs');
      let existing = null;
      try {
        existing = await fs.readFile(shimPath, 'utf-8');
      } catch {}
      const shimSource = await loadMcpBridgeShimSource();
      if (existing !== shimSource) await fs.writeFile(shimPath, shimSource);
      const socketPath = mcpBridgeSocketPath();
      if (process.platform !== 'win32') {
        try {
          await fs.unlink(socketPath);
        } catch {}
      }
      const server = net.createServer(handleMcpBridgeConnection);
      await new Promise((resolve, reject) => {
        const onStartupError = (error) => reject(error);
        server.once('error', onStartupError);
        server.listen(socketPath, () => {
          server.off('error', onStartupError);
          server.on('error', (error) => console.error('Orion MCP bridge server error:', error));
          resolve();
        });
      });
      if (process.platform !== 'win32') {
        try {
          await fs.chmod(socketPath, 0o600);
        } catch {}
      }
      mcpBridgeServer = server;
      return { shimPath, socketPath };
    })().catch((error) => {
      // Allow a later run to retry a failed setup instead of caching the error.
      mcpBridgePromise = null;
      throw error;
    });
  }
  return mcpBridgePromise;
};

export let mcpHttpBridgePromise = null;
export const ensureMcpHttpBridge = () => {
  if (!mcpHttpBridgePromise) {
    mcpHttpBridgePromise = (async () => {
      let port = 0;
      const server = http.createServer((req, res) => {
        void handleMcpHttpRequest(req, res, port);
      });
      await new Promise((resolve, reject) => {
        const onStartupError = (error) => reject(error);
        server.once('error', onStartupError);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', onStartupError);
          server.on('error', (error) => console.error('Orion HTTP MCP bridge server error:', error));
          const address = server.address();
          port = typeof address === 'object' && address ? address.port : 0;
          resolve();
        });
      });
      mcpHttpServer = server;
      return { port, httpUrl: `http://127.0.0.1:${port}/mcp` };
    })().catch((error) => {
      mcpHttpBridgePromise = null;
      throw error;
    });
  }
  return mcpHttpBridgePromise;
};

export const closeMcpBridge = async () => {
  const socketServer = mcpBridgeServer;
  const httpServer = mcpHttpServer;
  const pendingSocket = mcpBridgePromise;
  const pendingHttp = mcpHttpBridgePromise;
  mcpBridgeServer = null;
  mcpHttpServer = null;
  mcpBridgePromise = null;
  mcpHttpBridgePromise = null;

  const closeServer = (server) =>
    new Promise((resolve) => {
      if (!server) {
        resolve();
        return;
      }
      try {
        server.closeAllConnections?.();
      } catch {}
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });

  await Promise.all([
    closeServer(socketServer),
    closeServer(httpServer),
    pendingSocket
      ?.then(() => {
        if (mcpBridgeServer && mcpBridgeServer !== socketServer) {
          const late = mcpBridgeServer;
          mcpBridgeServer = null;
          return closeServer(late);
        }
      })
      .catch(() => {}),
    pendingHttp
      ?.then(() => {
        if (mcpHttpServer && mcpHttpServer !== httpServer) {
          const late = mcpHttpServer;
          mcpHttpServer = null;
          return closeServer(late);
        }
      })
      .catch(() => {}),
  ]);

  if (process.platform !== 'win32') {
    try {
      await fs.unlink(mcpBridgeSocketPath());
    } catch {}
  }
};

// Registers a run with the bridge and returns everything the provider needs
// to launch the shim. Returns null when the bridge can't start — the run then
// simply proceeds without the spawn_subagent tool.
export const isPlainRecord = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Orion-connected MCP servers ride along in the same per-run plugin, so
// Cursor and Grok load them without touching the user's own config files.
export const mcpBridgePluginConfig = ({ command, args, userServers = [] }) => ({
  mcpServers: {
    ...pluginOrionMcpServers(userServers),
    orion: {
      command,
      args,
      env: { ELECTRON_RUN_AS_NODE: '1' },
    },
  },
});

export const writeMcpBridgePlugin = async ({ token, command, args, userServers }) => {
  // Keep the leaf directory stable (`orion`) so Cursor's plugin-qualified
  // server name remains stable, while the token parent isolates every run.
  const tokenRoot = path.join(app.getPath('userData'), 'mcp-runs', token);
  const pluginDir = path.join(tokenRoot, 'orion');
  const cursorManifestDir = path.join(pluginDir, '.cursor-plugin');
  const grokManifestDir = path.join(pluginDir, '.claude-plugin');
  await Promise.all([
    fs.mkdir(cursorManifestDir, { recursive: true, mode: 0o700 }),
    fs.mkdir(grokManifestDir, { recursive: true, mode: 0o700 }),
  ]);
  const manifest = JSON.stringify(
    { name: 'orion', version: '1.0.0', description: 'Durango Code subagent bridge' },
    null,
    2
  );
  const mcpConfig = JSON.stringify(mcpBridgePluginConfig({ command, args, userServers }), null, 2);
  await Promise.all([
    fs.writeFile(path.join(cursorManifestDir, 'plugin.json'), `${manifest}\n`, { mode: 0o600 }),
    fs.writeFile(path.join(grokManifestDir, 'plugin.json'), `${manifest}\n`, { mode: 0o600 }),
    fs.writeFile(path.join(pluginDir, 'mcp.json'), `${mcpConfig}\n`, { mode: 0o600 }),
    fs.writeFile(path.join(pluginDir, '.mcp.json'), `${mcpConfig}\n`, { mode: 0o600 }),
  ]);
  return { pluginDir, tokenRoot };
};

export const runPluginSupportPromises = new Map();
export const providerSupportsRunPlugin = (providerId) => {
  // Grok passes MCP servers directly over ACP (`session/new` / `session/resume`)
  // — preferring HTTP when advertised — instead of `--plugin-dir`, which Grok
  // 2.0 unified disables (`x.ai/pluginDirs: false`). Only Cursor still needs
  // the per-run plugin probe.
  if (providerId !== 'cursor') return Promise.resolve(true);
  if (!runPluginSupportPromises.has(providerId)) {
    runPluginSupportPromises.set(
      providerId,
      probeProviderRunPluginSupport(providerId, {
        shellPathReady: shellPathSyncPromise,
        runShellCommand,
      })
    );
  }
  return runPluginSupportPromises.get(providerId);
};

// Claude registers read_thread in-process. The other supported providers use
// the per-run bridge; Cursor and Grok can only receive it when their installed
// CLI exposes --plugin-dir.
export const providerSupportsThreadReader = async (providerId) => {
  if (providerId === 'claude') return true;
  if (!isMcpBridgeProvider(providerId)) return false;
  return providerSupportsRunPlugin(providerId);
};

export const registerMcpBridgeForRun = async ({
  getSender,
  threadId,
  runId,
  projectPath,
  projectId = null,
  providerId,
  modelId,
  accessMode,
  browserMode = 'off',
  memoryDisabled = false,
  excludeTools = [],
  headlessSubagentRunner = null,
  chatAgentTool = null,
  hopDepth = 0,
  remoteOriginChain = [],
  userServers = [],
  attachedServerIds = [],
}) => {
  try {
    await legacyMcpCleanupPromise;
    const [{ shimPath, socketPath }, httpBridge] = await Promise.all([
      ensureMcpBridge(),
      ensureMcpHttpBridge().catch((error) => {
        console.error('Orion HTTP MCP bridge unavailable:', error);
        return null;
      }),
    ]);
    const token = crypto.randomUUID();
    // ELECTRON_RUN_AS_NODE turns Orion's own binary into a plain Node runtime;
    // forge.config.js deliberately keeps that fuse enabled for this shim.
    const command = process.execPath;
    // --devices: the shim lists the device_* tools (the user let agents use
    // simulators). The tools re-check the setting on every call.
    const devicesEnabled = agentDeviceAccessAllowed(await readDeviceSettingsCached());
    // --compact-tools: the provider would put every tool's full definition
    // in each request, so the shim lists summaries and load_tools serves the
    // rest. Providers that defer MCP tools themselves get the full list.
    const compactTools = !providerDefersMcpToolsNatively(providerId);
    // spawn_subagent returns once the subthread starts and wait_subagents
    // collects reports (background-subagents.js).
    const backgroundSubagents = spawnsSubagentsInBackground(providerId);
    // Codex lists the server as a deferred namespace: give it a one-line
    // description of what the tools are for.
    const describeServer = providerId === 'codex';
    const excludedTools = [
      ...new Set([
        ...(Array.isArray(excludeTools) ? excludeTools.filter((name) => typeof name === 'string' && name.trim()) : []),
        ...(memoryDisabled ? DURANGO_TOOL_NAMES : []),
      ]),
    ];
    const args = [
      shimPath,
      '--socket',
      socketPath,
      '--token',
      token,
      ...(devicesEnabled ? ['--devices'] : []),
      ...(compactTools ? ['--compact-tools'] : []),
      ...(backgroundSubagents ? ['--background-subagents'] : []),
      ...(describeServer ? ['--instructions'] : []),
      ...(excludedTools.length > 0 ? ['--exclude-tools', excludedTools.join(',')] : []),
    ];
    // Only Cursor loads the bridge through a per-run plugin directory.
    // Other providers (including Grok 2.0 over ACP HTTP/stdio) take inline,
    // CLI, ACP, or HTTP config directly, so avoid writing 2 directories +
    // 4 JSON files per run (and create tokenRoot lazily only when a provider
    // such as Muse actually uses it).
    let pluginDir = null;
    let tokenRoot = path.join(app.getPath('userData'), 'mcp-runs', token);
    let tokenRootCreated = false;
    if (providerId === 'cursor') {
      const plugin = await writeMcpBridgePlugin({
        token,
        command,
        args,
        userServers: [],
      });
      pluginDir = plugin.pluginDir;
      tokenRoot = plugin.tokenRoot;
      tokenRootCreated = true;
    }
    const onDemandMcps = createOnDemandMcps(userServers, {
      chatAgentTool,
      mediaRoot: accessMode === 'full-access' || accessMode === 'workspace-write' ? projectPath : null,
    });
    const session = {
      token,
      getSender,
      threadId,
      runId,
      projectPath,
      // The thread's Durango Code project (project_notes); projectPath may be a workspace outside it.
      projectId: typeof projectId === 'string' && projectId ? projectId : null,
      providerId,
      modelId,
      accessMode,
      memoryDisabled: Boolean(memoryDisabled),
      excludeTools: excludedTools,
      headlessSubagentRunner: typeof headlessSubagentRunner === 'function' ? headlessSubagentRunner : null,
      headlessSubagents: new Map(),
      browserMode,
      devicesEnabled,
      compactTools,
      backgroundSubagents,
      describeServer,
      onDemandMcps,
      attachedServerIds: Array.isArray(attachedServerIds) ? [...attachedServerIds] : [],
      // Fixed for the run, like the device tools (each call re-checks).
      machinesEnabled: machineToolsAvailable(),
      hopDepth: Number.isFinite(Number(hopDepth)) && Number(hopDepth) > 0 ? Math.floor(Number(hopDepth)) : 0,
      remoteOriginChain: Array.isArray(remoteOriginChain)
        ? [...new Set(remoteOriginChain.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
        : [],
      // Aborted when the run ends: tool calls still in flight stop.
      abortController: new AbortController(),
      released: false,
      turnGeneration: 1,
    };
    mcpBridgeSessions.set(token, session);
    return {
      token,
      socketPath,
      shimPath,
      command,
      args,
      pluginDir,
      tokenRoot,
      markTokenRootCreated: () => {
        tokenRootCreated = true;
      },
      ...(httpBridge
        ? {
            httpUrl: httpBridge.httpUrl,
            httpHeaders: [{ name: 'Authorization', value: `Bearer ${token}` }],
          }
        : {}),
      // Provider-specific MCP intakes (ACP session params, OpenCode inline
      // config, Muse root) get only the bridge: the run's own servers load
      // on demand through it.
      userServers: [],
      onDemandAppNames: onDemandMcps.names(),
      hasOnDemandServer: (name) => onDemandMcps.has(name),
      getOnDemandServerMeta: (name) => onDemandMcps.getServerMeta?.(name) ?? null,
      // Settled browser mode after provider-specific fallbacks (Codex's
      // extension check runs after registration).
      setBrowserMode: (mode) => {
        if (session.browserMode !== mode) {
          session.browserMode = mode;
          session.httpMcpHandler?.resetExtraToolsCache?.();
        }
      },
      // Persistent ACP sessions (Antigravity) reuse one MCP bridge lease across
      // turns so the registered server stays connected; each turn refreshes the
      // mutable per-turn metadata and gets a fresh AbortController.
      rebindTurn: ({
        runId: nextRunId,
        modelId: nextModelId,
        accessMode: nextAccessMode,
        browserMode: nextBrowserMode,
        hopDepth: nextHopDepth,
        remoteOriginChain: nextRemoteOriginChain,
        getSender: nextGetSender,
      } = {}) => {
        if (!session.abortController.signal.aborted) {
          session.abortController.abort(new Error('The MCP bridge turn was rebound.'));
        }
        if (nextRunId) session.runId = nextRunId;
        if (nextModelId) session.modelId = nextModelId;
        if (nextAccessMode) session.accessMode = nextAccessMode;
        if (nextBrowserMode !== undefined) session.browserMode = nextBrowserMode;
        session.httpMcpHandler?.resetExtraToolsCache?.();
        session.hopDepth =
          Number.isFinite(Number(nextHopDepth)) && Number(nextHopDepth) > 0
            ? Math.floor(Number(nextHopDepth))
            : 0;
        session.remoteOriginChain = Array.isArray(nextRemoteOriginChain)
          ? [...new Set(nextRemoteOriginChain.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
          : [];
        if (typeof nextGetSender === 'function') session.getSender = nextGetSender;
        session.turnGeneration = (session.turnGeneration ?? 0) + 1;
        session.abortController = new AbortController();
      },
      abortTurn: () => {
        session.turnGeneration = (session.turnGeneration ?? 0) + 1;
        // Leave `abortController` aborted while the warm session sits idle so
        // no out-of-turn MCP call can execute until `rebindTurn()` starts the
        // next turn with a fresh controller.
        session.abortController.abort();
        for (const sub of session.headlessSubagents.values()) {
          try {
            sub.abortController.abort();
          } catch {}
        }
        session.headlessSubagents.clear();
        if (session.headlessSubagentRunner) discardSubagentReports([session.runId || session.threadId]);
        cancelSecretRequests({ owner: session });
      },
      release: () => {
        session.released = true;
        session.turnGeneration = (session.turnGeneration ?? 0) + 1;
        mcpBridgeSessions.delete(token);
        session.httpMcpHandler = null;
        session.abortController.abort();
        for (const sub of session.headlessSubagents.values()) {
          try {
            sub.abortController.abort();
          } catch {}
        }
        session.headlessSubagents.clear();
        if (session.headlessSubagentRunner) discardSubagentReports([session.runId || session.threadId]);
        cancelSecretRequests({ owner: session });
        void onDemandMcps.close();
        if (tokenRootCreated) {
          void fs.rm(tokenRoot, { recursive: true, force: true }).catch(() => {});
        }
      },
    };
  } catch (error) {
    console.error('Orion MCP bridge unavailable:', error);
    return null;
  }
};

/**
 * The MCP server a Durango bot's reply on Codex, Antigravity, Grok or Muse
 * gets (bot-harness-lanes.js): `durango_bot`, listing only the bot's tools
 * (`tools`: [{ name, description, inputSchema }]), each call answered by
 * `call(name, args)` → { ok, text }. Served like Durango Code's own bridge:
 * the stdio shim over the socket (`command`/`args`), or the loopback HTTP
 * endpoint with a bearer token (`httpUrl`/`httpHeaders`) for ACP agents that
 * advertise HTTP MCP. `tokenRoot` is a private directory for the run (Muse's
 * config root). → null when the bridge can't start.
 */
export const BOT_TOOLS_SERVER_NAME = 'durango_bot';
export const CHAT_TOOLS_SERVER_NAME = 'durango_chat';
export const registerBotToolsBridge = async ({
  tools,
  call,
  userServers = [],
  serverName = BOT_TOOLS_SERVER_NAME,
  compactTools = false,
  describeServer = false,
}) => {
  try {
    const [{ shimPath, socketPath }, httpBridge] = await Promise.all([
      ensureMcpBridge(),
      ensureMcpHttpBridge().catch(() => null),
    ]);
    const token = crypto.randomUUID();
    const tokenRoot = path.join(app.getPath('userData'), 'orion-mcp-runs', token);
    let tokenRootCreated = false;
    const onDemandMcps = createOnDemandMcps(userServers);
    const useCompact = Boolean(compactTools);
    const useDescribe = Boolean(describeServer);
    const session = {
      token,
      bot: { tools: Array.isArray(tools) ? tools : [], call },
      serverName,
      compactTools: useCompact,
      describeServer: useDescribe,
      providerId: serverName === CHAT_TOOLS_SERVER_NAME ? 'chat' : 'bot',
      accessMode: 'full-access',
      onDemandMcps,
      abortController: new AbortController(),
      released: false,
      turnGeneration: 1,
    };
    mcpBridgeSessions.set(token, session);
    return {
      name: serverName,
      token,
      command: process.execPath,
      args: [
        shimPath,
        '--socket',
        socketPath,
        '--token',
        token,
        '--bot-tools',
        ...(useCompact ? ['--compact-tools'] : []),
        ...(useDescribe ? ['--instructions'] : []),
        ...(serverName !== BOT_TOOLS_SERVER_NAME ? ['--server-name', serverName] : []),
      ],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      tokenRoot,
      markTokenRootCreated: () => {
        tokenRootCreated = true;
      },
      userServers: [],
      ...(httpBridge
        ? { httpUrl: httpBridge.httpUrl, httpHeaders: [{ name: 'Authorization', value: `Bearer ${token}` }] }
        : {}),
      release: () => {
        session.released = true;
        mcpBridgeSessions.delete(token);
        session.httpMcpHandler = null;
        session.abortController.abort();
        void onDemandMcps.close();
        if (tokenRootCreated) {
          void fs.rm(tokenRoot, { recursive: true, force: true }).catch(() => {});
        }
      },
    };
  } catch (error) {
    console.error('Durango bot tools bridge unavailable:', error);
    return null;
  }
};

// Muse reads MCP servers only from `<config root>/muse/settings.json`
// (`mcp_servers`, a map of Claude-style {transport, command, args, env}
// entries) and `muse exec` has no per-run config flag — so each muse run gets
// a synthetic XDG_CONFIG_HOME under the run's token directory. The override
// leaks into the model's shell commands, where XDG-aware tools (git, gh)
// resolve config through it, so every non-muse entry of the real root is
// symlinked through. Inside muse/ every file except settings.json is
// symlinked too (auth.json token refreshes land in the real file);
// settings.json is the user's own settings plus the bridge entry. Muse scrubs
// its own environment from MCP server children, so ELECTRON_RUN_AS_NODE must
// travel in the entry's env map (all verified live on muse 0.1.0).
export const museUserConfigRoot = () =>
  process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');

export const writeMuseMcpConfigRoot = async (orionMcp, { serverName = 'orion' } = {}) => {
  if (!orionMcp?.tokenRoot) return null;
  const userServers = museOrionMcpServers(orionMcp.userServers);
  try {
    orionMcp.markTokenRootCreated?.();
    const syntheticRoot = path.join(orionMcp.tokenRoot, 'muse-xdg');
    const syntheticMuseDir = path.join(syntheticRoot, 'muse');
    await fs.mkdir(syntheticMuseDir, { recursive: true, mode: 0o700 });

    const realRoot = museUserConfigRoot();
    const mirror = async (sourceDir, targetDir, skip) => {
      let entries = [];
      try {
        entries = await fs.readdir(sourceDir);
      } catch {
        return;
      }
      await Promise.all(
        entries
          .filter((name) => !skip.has(name))
          .map((name) =>
            fs.symlink(path.join(sourceDir, name), path.join(targetDir, name)).catch(() => {})
          )
      );
    };
    await mirror(realRoot, syntheticRoot, new Set(['muse']));
    await mirror(path.join(realRoot, 'muse'), syntheticMuseDir, new Set(['settings.json']));

    let settings = {};
    try {
      const parsed = JSON.parse(
        await fs.readFile(path.join(realRoot, 'muse', 'settings.json'), 'utf-8')
      );
      if (isPlainRecord(parsed)) settings = parsed;
    } catch {}
    await fs.writeFile(
      path.join(syntheticMuseDir, 'settings.json'),
      `${JSON.stringify(
        {
          schema_version: 1,
          ...settings,
          mcp_servers: {
            ...(isPlainRecord(settings.mcp_servers) ? settings.mcp_servers : {}),
            ...userServers,
            [serverName]: {
              transport: 'stdio',
              command: orionMcp.command,
              args: orionMcp.args,
              env: { ELECTRON_RUN_AS_NODE: '1' },
            },
          },
        },
        null,
        2
      )}\n`,
      { mode: 0o600 }
    );
    return syntheticRoot;
  } catch (error) {
    console.error('Muse MCP config root unavailable:', error);
    return null;
  }
};

// The ACP wire shape (session/new + session/load mcpServers) for the bridge.
export const orionAcpMcpServers = (orionMcp) =>
  orionMcp
    ? [
        ...acpOrionMcpServers(orionMcp.userServers),
        {
          name: 'orion',
          command: orionMcp.command,
          args: orionMcp.args,
          env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }],
        },
      ]
    : [];

// Direct HTTP ACP wire shape for providers advertising `mcpCapabilities.http === true`.
// Falls back to the stdio shim when the HTTP endpoint is unavailable.
export const orionAcpHttpMcpServers = (orionMcp) =>
  orionMcp?.httpUrl
    ? [
        ...acpOrionMcpServers(orionMcp.userServers),
        {
          type: 'http',
          name: 'orion',
          url: orionMcp.httpUrl,
          headers: Array.isArray(orionMcp.httpHeaders) ? orionMcp.httpHeaders : [],
        },
      ]
    : orionAcpMcpServers(orionMcp);

export const openCodeMcpConfigContent = (orionMcp, existingContent) => {
  if (!orionMcp) return null;
  let base = {};
  if (typeof existingContent === 'string' && existingContent.trim()) {
    try {
      base = JSON.parse(existingContent);
    } catch (error) {
      console.error('OpenCode inline config is invalid; Orion MCP bridge omitted:', error);
      return null;
    }
    if (!isPlainRecord(base)) {
      console.error('OpenCode inline config must be an object; Orion MCP bridge omitted.');
      return null;
    }
  }
  const existingMcp = base.mcp === undefined ? {} : base.mcp;
  if (!isPlainRecord(existingMcp)) {
    console.error('OpenCode inline `mcp` config must be an object; Orion MCP bridge omitted.');
    return null;
  }
  return JSON.stringify({
    ...base,
    mcp: {
      ...existingMcp,
      ...openCodeOrionMcpServers(orionMcp.userServers),
      orion: {
        type: 'local',
        command: [orionMcp.command, ...orionMcp.args],
        environment: { ELECTRON_RUN_AS_NODE: '1' },
        enabled: true,
      },
    },
  });
};

// Remove only the persistent bridge entries written by the short-lived
// global-config implementation. Current runs use process-only plugins, so
// leaving these behind would load duplicate/stale Orion servers.
export const grokMcpBlockStart = '# >>> orion mcp bridge >>>';
export const grokMcpBlockEnd = '# <<< orion mcp bridge <<<';
export const cleanupLegacyMcpBridgeConfigs = async () => {
  // Per-run plugins are disposable. A crash may leave an old tokenized
  // directory behind, but no active process can legitimately use it after a
  // fresh app launch.
      await Promise.all([
        fs
          .rm(path.join(app.getPath('userData'), 'mcp-runs'), { recursive: true, force: true })
          .catch(() => {}),
        fs
          .rm(path.join(app.getPath('userData'), 'orion-mcp-runs'), {
            recursive: true,
            force: true,
          })
          .catch(() => {}),
      ]);

  const grokConfigPath = path.join(os.homedir(), '.grok', 'config.toml');
  try {
    const existing = await fs.readFile(grokConfigPath, 'utf-8');
    const startIndex = existing.indexOf(grokMcpBlockStart);
    const endIndex =
      startIndex === -1 ? -1 : existing.indexOf(grokMcpBlockEnd, startIndex);
    if (startIndex !== -1 && endIndex !== -1) {
      const afterIndex = endIndex + grokMcpBlockEnd.length;
      const before = existing.slice(0, startIndex);
      let after = existing.slice(afterIndex);
      if (before.endsWith('\n') && after.startsWith('\n')) after = after.slice(1);
      await fs.writeFile(grokConfigPath, `${before}${after}`);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') console.error('Could not remove legacy Grok MCP bridge:', error);
  }

  const cursorConfigPath = path.join(os.homedir(), '.cursor', 'mcp.json');
  try {
    const existing = await fs.readFile(cursorConfigPath, 'utf-8');
    const config = JSON.parse(existing);
    const entry = config?.mcpServers?.orion;
    const legacyArgs = Array.isArray(entry?.args) ? entry.args : [];
    const isLegacyEntry =
      typeof entry?.command === 'string' &&
      legacyArgs.some(
        (value) => typeof value === 'string' && path.basename(value) === 'orion-mcp-bridge.cjs'
      ) &&
      entry?.env?.ELECTRON_RUN_AS_NODE === '1';
    if (isLegacyEntry) {
      delete config.mcpServers.orion;
      await fs.writeFile(cursorConfigPath, `${JSON.stringify(config, null, 2)}\n`);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') console.error('Could not remove legacy Cursor MCP bridge:', error);
  }
};

export const startLegacyMcpCleanup = () => {
  legacyMcpCleanupPromise = cleanupLegacyMcpBridgeConfigs().catch((error) => {
    console.error('Could not finish legacy MCP bridge cleanup:', error);
  });
  return legacyMcpCleanupPromise;
};
