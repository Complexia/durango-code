// ---------------------------------------------------------------------------
// MCP servers on demand for the providers that run Durango Code's `orion`
// bridge (Codex, Cursor, Grok, Kimi, OpenCode, Muse, fx, ...).
//
// The MCP servers connected to Durango Code and the Durango account's
// connectors (Notion, Gmail, ...) used to go into each provider's own MCP
// config, so the provider connected every one of them before the turn could
// start, and listed all their tools, even when the task needed none. Now they
// stay out of the provider's config. The bridge offers two tools instead:
// `load_tools` connects the apps a task needs (here, in Durango Code) and
// returns their tools; `call_app_tool` calls one. Nothing connects until the
// agent asks, and a slow or failing server only fails its own load.
//
// Claude sessions load servers natively mid-turn instead (claude-driver.js).
// ---------------------------------------------------------------------------

import { app } from 'electron';
import { discoverAppTools } from './app-tool-discovery.js';
import { createDurangoMedia } from './durango-media.js';
import { durangoCallOptions, durangoMcpHint, isBuiltinDurango } from './durango-mcp.js';
import { loadMcpClientSdk } from './lib/mcp-sdk.js';
import { shellPathSyncPromise } from './shell-env.js';
import {
  computeMcpServerFingerprint,
  extractMcpAppFromToolResult,
  isAppCallableMcpTool,
  isModelVisibleMcpTool,
  isValidMcpAppUri,
  MCP_APP_CLIENT_CAPABILITIES,
  registerMcpAppTools,
} from './mcp-apps.js';

export const LOAD_TOOLS_TOOL_NAME = 'load_tools';
export const CALL_APP_TOOL_NAME = 'call_app_tool';
export const ON_DEMAND_MCP_TOOL_NAMES = Object.freeze([LOAD_TOOLS_TOOL_NAME, CALL_APP_TOOL_NAME]);

const CONNECT_TIMEOUT_MS = 30_000;
const MAX_TOOLS_PER_APP = 500;

const withTimeout = (promise, ms, message) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

const errorText = (error) => String(error?.message ?? error ?? 'Unknown error').slice(0, 300);

/** The bridge's tool definitions (MCP tools/list shape) for a run with `names` loadable. */
export const onDemandMcpToolDefinitions = (names = [], { secretRefs = true, durangoHint = '' } = {}) =>
  names.length === 0
    ? []
    : [
        {
          name: LOAD_TOOLS_TOOL_NAME,
          description:
            `Load the tools of an app the user connected via MCP. Apps you can load: ${names.join(', ')}. ` +
            `For relevant tasks check here before using a browser. Search with query for matching schemas, then use ${CALL_APP_TOOL_NAME}. Large apps list names unless queried.${durangoHint}`,
          inputSchema: {
            type: 'object',
            properties: {
              apps: {
                type: 'array',
                items: { type: 'string' },
                description: 'Names of the apps to load. Omit to list the apps that can be loaded.',
              },
              query: {
                type: 'string',
                description: 'With apps, search names and descriptions by keywords or exact tool names. Returns up to two schemas per app.',
              },
            },
          },
          annotations: { readOnlyHint: true },
        },
        {
          name: CALL_APP_TOOL_NAME,
          description:
            `Call a tool of an app loaded with ${LOAD_TOOLS_TOOL_NAME}. Pass the app, the tool's name and its arguments as described by its input schema.` +
            (secretRefs
              ? ' A secret ref from request_secret (`dsr_…`) anywhere in the arguments is replaced by the secret, and the result comes back with it replaced by [secret].'
              : ''),
          inputSchema: {
            type: 'object',
            properties: {
              app: { type: 'string', description: 'The app (as passed to load_tools)' },
              tool: { type: 'string', description: "The tool's name, as load_tools returned it" },
              arguments: { type: 'object', description: "The tool's arguments", additionalProperties: true },
            },
            required: ['app', 'tool'],
          },
        },
      ];

const defaultConnect = async (server) => {
  const { Client, StdioClientTransport, StreamableHTTPClientTransport } = await loadMcpClientSdk();
  const client = new Client(
    { name: 'Durango Code', version: app.getVersion() },
    { capabilities: MCP_APP_CLIENT_CAPABILITIES }
  );
  let transport;
  if (server.transport === 'stdio') {
    await shellPathSyncPromise;
    transport = new StdioClientTransport({
      command: server.command,
      args: server.args ?? [],
      env: { ...process.env, ...(server.env ?? {}) },
      ...(server.cwd ? { cwd: server.cwd } : {}),
      stderr: 'ignore',
    });
  } else {
    transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: server.headers ?? {} },
    });
  }
  await client.connect(transport);
  return client;
};

const listAllTools = async (client) => {
  const tools = [];
  let cursor;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...(page.tools ?? []));
    cursor = page.nextCursor;
  } while (cursor && tools.length < MAX_TOOLS_PER_APP);
  return tools;
};

/**
 * One run's loadable servers (resolved entries: `{ name, transport, url,
 * headers }` or `{ name, transport: 'stdio', command, args, env, cwd }`).
 * Connections are made on first load and closed with `close()`.
 */
export const createOnDemandMcps = (servers = [], { connect = defaultConnect, timeoutMs = CONNECT_TIMEOUT_MS, mediaRoot = null, chatAgentTool = null } = {}) => {
  const byName = new Map();
  for (const server of Array.isArray(servers) ? servers : []) {
    if (server?.name && !byName.has(server.name)) byName.set(server.name, server);
  }
  const media = createDurangoMedia(byName.get('durango'), mediaRoot);
  const modelTools = (name, tools) => name === 'durango' && media ? media.modelTools(tools) : tools;
  const loaded = new Map(); // name -> Promise<{ client, tools }>
  let closed = false;

  const names = () => [...byName.keys()];
  const durangoHint = durangoMcpHint(byName.get('durango'));

  const connectApp = (name) => {
    let pending = loaded.get(name);
    if (!pending) {
      pending = (async () => {
        let client;
        const server = byName.get(name);
        const connectPromise = Promise.resolve().then(() => connect(server));
        try {
          client = await withTimeout(connectPromise, timeoutMs, 'Timed out connecting.');
          if (closed) {
            await client?.close?.().catch(() => {});
            throw new Error('The run ended.');
          }
          const tools = await withTimeout(listAllTools(client), timeoutMs, 'Timed out listing tools.');
          if (closed) throw new Error('The run ended.');
          registerMcpAppTools(name, tools, { serverId: server?.id });
          return { client, tools };
        } catch (error) {
          if (client) {
            await client.close?.().catch(() => {});
          } else {
            // If `connect()` resolves after timeout/cancellation, close the
            // late-arriving client immediately so its transport never leaks.
            connectPromise.then(
              (lateClient) => lateClient?.close?.().catch(() => {}),
              () => {}
            );
          }
          throw error;
        }
      })();
      loaded.set(name, pending);
      // A failed connection is retried by the next load.
      pending.catch(() => {
        if (loaded.get(name) === pending) loaded.delete(name);
      });
    }
    return pending;
  };

  const appName = (value) => String(value ?? '').trim().replace(/^@/, '');

  /** load_tools: resolves (never rejects) with `{ ok, text }`. */
  const load = async (args = {}) => {
    const requested = [...new Set((Array.isArray(args.apps) ? args.apps : []).map(appName).filter(Boolean))];
    if (requested.length === 0) {
      return { ok: true, text: `Apps you can load: ${names().join(', ') || 'none'}.${durangoHint}` };
    }
    const unknown = requested.filter((name) => !byName.has(name));
    const results = await Promise.all(
      requested
        .filter((name) => byName.has(name))
        .map(async (name) => {
          try {
            const { tools } = await connectApp(name);
            return { name, tools: modelTools(name, tools) };
          } catch (error) {
            return { name, error: errorText(error) };
          }
        })
    );
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const apps = results.map((result) =>
      result.error
        ? { app: result.name, error: result.error }
        : discoverAppTools(result.name, result.tools.filter(isModelVisibleMcpTool), query)
    );
    const ok = apps.some((entry) => entry.tools);
    const payload = {
      apps,
      ...(unknown.length > 0 ? { notConnected: unknown, available: names() } : {}),
      note: [
        apps.some((entry) => entry.available || entry.moreMatches)
          ? 'For more schemas, repeat load_tools with the same apps and query set to a tool name or keywords.'
          : '',
        apps.some((entry) => entry.tools?.length) ? `Call these tools with ${CALL_APP_TOOL_NAME} ({ app, tool, arguments }).` : '',
      ].filter(Boolean).join(' ') || 'No tools loaded.',
    };
    return { ok, text: JSON.stringify(payload) };
  };

  /** call_app_tool: resolves with `{ ok, text, content?, mcpApp? }`. */
  const call = async (args = {}, { accessMode = 'full-access', redact = null } = {}) => {
    const name = appName(args.app);
    const toolName = String(args.tool ?? '').trim();
    if (!byName.has(name)) {
      return { ok: false, text: `Not connected: ${name || '(no app)'}. Apps you can load: ${names().join(', ') || 'none'}.` };
    }
    if (!toolName) return { ok: false, text: `${CALL_APP_TOOL_NAME} requires a \`tool\`.` };
    // Read only must not act; the user's servers are not known to be safe.
    if (accessMode === 'read-only') {
      return { ok: false, text: `Read only: tools of connected apps (${name}) can't be called. Ask the user to switch the access mode.` };
    }
    let connection;
    try {
      connection = await connectApp(name);
    } catch (error) {
      return { ok: false, text: `Could not connect ${name}: ${errorText(error)}` };
    }
    const tools = modelTools(name, connection.tools);
    const visibleTools = tools.filter(isModelVisibleMcpTool);
    const toolDef = tools.find((tool) => tool.name === toolName);
    if (!toolDef) {
      return {
        ok: false,
        text: `${name} has no tool named ${toolName}. Its tools: ${visibleTools.map((tool) => tool.name).join(', ')}.`,
      };
    }
    if (!isModelVisibleMcpTool(toolDef)) {
      return {
        ok: false,
        text: `${name}.${toolName} is an app-only tool and cannot be called by the model.`,
      };
    }
    const toolArgs = args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments) ? args.arguments : {};
    try {
      const serverEntry = byName.get(name);
      // Only the built-in connection shares the local Chat account. A
      // user-configured MCP may point to a different account entirely.
      if (chatAgentTool && isBuiltinDurango(serverEntry) &&
          ['list_code_machines', 'start_code_agent', 'continue_code_thread'].includes(toolName)) {
        const reply = await chatAgentTool(toolName, toolArgs);
        return typeof redact === 'function' ? redact(reply) : reply;
      }
      const remote = (input) => connection.client.callTool(
        { name: toolName, arguments: input },
        undefined,
        durangoCallOptions(serverEntry, toolName)
      );
      const result = name === 'durango' && media
        ? await media.call(toolName, toolArgs, remote)
        : await remote(toolArgs);
      const safeResult = typeof redact === 'function' ? redact(result) : result;
      const content = Array.isArray(safeResult?.content) ? safeResult.content : [];
      const text = content
        .filter((block) => block?.type === 'text')
        .map((block) => block.text)
        .join('\n');
      const mcpApp = extractMcpAppFromToolResult(result, {
        serverName: name,
        serverId: serverEntry?.id,
        toolName,
        toolInput: toolArgs,
        toolDefinition: toolDef,
        redact,
      });
      return {
        ok: !safeResult?.isError,
        text: text || (safeResult?.structuredContent ? JSON.stringify(safeResult.structuredContent) : '(no output)'),
        ...(content.length > 0 ? { content } : {}),
        ...(mcpApp ? { mcpApp } : {}),
      };
    } catch (error) {
      return { ok: false, text: `${name}.${toolName} failed: ${errorText(error)}` };
    }
  };

  const has = (name) => byName.has(appName(name));

  /** Non-secret identity metadata for strict MCP App handle binding. */
  const getServerMeta = (name) => {
    const server = byName.get(appName(name));
    if (!server) return null;
    return {
      id: typeof server.id === 'string' && server.id.trim() ? server.id.trim() : null,
      name: server.name,
      fingerprint: computeMcpServerFingerprint(server),
    };
  };

  const runWithDeadline = async (opTimeoutMs, timeoutMessage, externalSignal, fn) => {
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(timeoutMessage));
    }, opTimeoutMs);
    timer.unref?.();
    let onExternalAbort = null;
    if (externalSignal) {
      onExternalAbort = () => controller.abort(externalSignal.reason ?? new Error('Aborted'));
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const raceSignal = (promise) => {
      if (controller.signal.aborted) return Promise.reject(controller.signal.reason);
      let onAbort;
      return Promise.race([
        promise,
        new Promise((_, reject) => {
          onAbort = () => reject(controller.signal.reason ?? new Error(timeoutMessage));
          controller.signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]).finally(() => {
        if (onAbort) controller.signal.removeEventListener('abort', onAbort);
      });
    };
    try {
      return await fn({
        signal: controller.signal,
        raceSignal,
        remainingMs: () => Math.max(1, opTimeoutMs - (Date.now() - startedAt)),
      });
    } finally {
      clearTimeout(timer);
      if (onExternalAbort && externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  };

  /**
   * Read a SEP-1865 `ui://` resource through this run's live MCP client session
   * using a single abortable deadline across connect + readResource.
   */
  const readResource = async (name, resourceUri, { timeoutMs: readTimeoutMs = timeoutMs, signal: externalSignal } = {}) => {
    const key = appName(name);
    if (!byName.has(key) || !isValidMcpAppUri(resourceUri)) return null;
    return runWithDeadline(readTimeoutMs, 'Timed out reading MCP App resource.', externalSignal, async ({ signal, raceSignal, remainingMs }) => {
      const connection = await raceSignal(connectApp(key));
      signal.throwIfAborted();
      return await raceSignal(
        connection.client.readResource({ uri: resourceUri }, { signal, timeout: remainingMs() })
      );
    });
  };

  /**
   * Return the full declared tools list (including `visibility: ["app"]` tools
   * and tool annotations) for app-initiated MCP App calls.
   */
  const listToolsForApp = async (name, { timeoutMs: listTimeoutMs = timeoutMs, signal: externalSignal } = {}) => {
    const key = appName(name);
    if (!byName.has(key)) return null;
    return runWithDeadline(listTimeoutMs, 'Timed out listing MCP App tools.', externalSignal, async ({ signal, raceSignal }) => {
      const connection = await raceSignal(connectApp(key));
      signal.throwIfAborted();
      return [...connection.tools];
    });
  };

  /**
   * Invoke a declared tool on behalf of an MCP App iframe (allows `visibility: ["app"]`
   * and `["model", "app"]`, rejects `["model"]`-only and `[]`). Caller MUST
   * enforce handle binding and user confirmation before calling this.
   */
  const callToolForApp = async (
    name,
    toolName,
    toolArgs = {},
    { timeoutMs: callTimeoutMs = timeoutMs, signal: externalSignal, accessMode = null } = {}
  ) => {
    const key = appName(name);
    if (!byName.has(key)) return null;
    if (accessMode === 'read-only') {
      throw Object.assign(
        new Error(`Read only: tools of connected apps (${key}) can't be called. Switch the access mode to allow MCP App tool calls.`),
        { code: -32003 }
      );
    }
    const targetTool = String(toolName ?? '').trim();
    if (!targetTool) throw new Error('Tool name is required.');
    return runWithDeadline(callTimeoutMs, 'Timed out calling MCP App tool.', externalSignal, async ({ signal, raceSignal, remainingMs }) => {
      const connection = await raceSignal(connectApp(key));
      signal.throwIfAborted();
      const toolDef = connection.tools.find((entry) => entry?.name === targetTool);
      if (!toolDef) {
        throw new Error(`Tool "${targetTool}" is not declared by MCP server "${key}".`);
      }
      if (!isAppCallableMcpTool(toolDef)) {
        throw new Error(`Tool "${targetTool}" cannot be invoked by MCP Apps.`);
      }
      const safeArgs = toolArgs && typeof toolArgs === 'object' && !Array.isArray(toolArgs) ? toolArgs : {};
      return await raceSignal(
        connection.client.callTool(
          { name: targetTool, arguments: safeArgs },
          undefined,
          { signal, timeout: remainingMs() }
        )
      );
    });
  };

  const close = async () => {
    closed = true;
    media?.close();
    const pending = [...loaded.values()];
    loaded.clear();
    await Promise.all(
      pending.map((entry) => entry.then(({ client }) => client.close().catch(() => {}), () => {}))
    );
  };

  return { names, durangoHint, has, getServerMeta, load, call, readResource, listToolsForApp, callToolForApp, close };
};
