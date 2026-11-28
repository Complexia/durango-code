import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { shellPathSyncPromise } from './shell-env.js';

// ---------------------------------------------------------------------------
// MCP Apps (SEP-1865 / io.modelcontextprotocol/ui)
//
// Detects `_meta.ui.resourceUri` (and legacy `_meta['ui/resourceUri']`) on MCP
// tool definitions and tool results, tracks known UI-enabled tools per server,
// and fetches `ui://` HTML resources safely from the owning MCP server in the
// main process with strict URI validation, size cap, and timeout.
// ---------------------------------------------------------------------------

export const MCP_APP_URI_SCHEME = 'ui://';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const MCP_APP_MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MB
export const MCP_APP_READ_TIMEOUT_MS = 20_000;
const MAX_URI_LENGTH = 2048;
const MAX_SERIALIZED_PAYLOAD_CHARS = 120_000;
const MAX_CSP_DOMAINS = 32;

const isPlainRecord = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const boundString = (value, maxLen = 256) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, maxLen) : '';

/**
 * Strictly validate an MCP App resource URI: must start with `ui://`, have a
 * valid authority/path, and contain no control characters or whitespace.
 * Rejects `file://`, `http://`, `https://`, `javascript:`, `data:`, etc.
 */
export const isValidMcpAppUri = (uri) => {
  if (typeof uri !== 'string') return false;
  if (!uri.startsWith(MCP_APP_URI_SCHEME)) return false;
  if (uri.length <= MCP_APP_URI_SCHEME.length || uri.length > MAX_URI_LENGTH) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(uri)) return false;
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== 'ui:') return false;
    // Must have a host or non-empty pathname after `ui://`.
    const rest = uri.slice(MCP_APP_URI_SCHEME.length);
    if (!rest || rest.startsWith('/')) return false;
    return true;
  } catch {
    return false;
  }
};

/**
 * Extract a validated `ui://` resource URI from an MCP `_meta` object.
 * Supports SEP-1865 `_meta.ui.resourceUri` and legacy `_meta['ui/resourceUri']`.
 */
export const extractMcpAppResourceUri = (meta) => {
  if (!isPlainRecord(meta)) return null;
  const candidate =
    (isPlainRecord(meta.ui) && typeof meta.ui.resourceUri === 'string' && meta.ui.resourceUri) ||
    (typeof meta['ui/resourceUri'] === 'string' && meta['ui/resourceUri']) ||
    null;
  if (!candidate) return null;
  const trimmed = candidate.trim();
  return isValidMcpAppUri(trimmed) ? trimmed : null;
};

const sanitizeDomainList = (value) => {
  if (!Array.isArray(value)) return undefined;
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > 253 || /[\s;,'"<>\u0000-\u001f]/.test(trimmed)) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
    if (out.length >= MAX_CSP_DOMAINS) break;
  }
  return out.length > 0 ? out : undefined;
};

export const sanitizeMcpAppCsp = (raw) => {
  if (!isPlainRecord(raw)) return undefined;
  const connectDomains = sanitizeDomainList(raw.connectDomains);
  const resourceDomains = sanitizeDomainList(raw.resourceDomains);
  const frameDomains = sanitizeDomainList(raw.frameDomains);
  const baseUriDomains = sanitizeDomainList(raw.baseUriDomains);
  if (!connectDomains && !resourceDomains && !frameDomains && !baseUriDomains) return undefined;
  return {
    ...(connectDomains ? { connectDomains } : {}),
    ...(resourceDomains ? { resourceDomains } : {}),
    ...(frameDomains ? { frameDomains } : {}),
    ...(baseUriDomains ? { baseUriDomains } : {}),
  };
};

export const sanitizeMcpAppPermissions = (raw) => {
  if (!isPlainRecord(raw)) return undefined;
  const out = {};
  for (const key of ['camera', 'microphone', 'geolocation', 'clipboardWrite']) {
    if (isPlainRecord(raw[key])) out[key] = {};
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

/**
 * Extract SEP-1865 UI metadata from an MCP tool definition (`tools/list` entry).
 */
export const extractMcpAppMetaFromToolDefinition = (tool) => {
  if (!isPlainRecord(tool)) return null;
  const meta = isPlainRecord(tool._meta) ? tool._meta : isPlainRecord(tool.meta) ? tool.meta : null;
  if (!meta) return null;
  const resourceUri = extractMcpAppResourceUri(meta);
  if (!resourceUri) return null;
  const uiMeta = isPlainRecord(meta.ui) ? meta.ui : {};
  const csp = sanitizeMcpAppCsp(uiMeta.csp);
  const permissions = sanitizeMcpAppPermissions(uiMeta.permissions);
  const title = boundString(tool.annotations?.title || tool.title || tool.name, 120) || undefined;
  const visibility = Array.isArray(uiMeta.visibility)
    ? uiMeta.visibility.filter((entry) => entry === 'model' || entry === 'app')
    : undefined;
  return {
    resourceUri,
    ...(title ? { title } : {}),
    ...(csp ? { csp } : {}),
    ...(permissions ? { permissions } : {}),
    ...(visibility && visibility.length ? { visibility } : {}),
  };
};

/**
 * Parse a provider-qualified MCP tool name into `{ serverName, toolName }`.
 * Handles `mcp__<server>__<tool>` (Claude/Antigravity/Grok/Kimi) and
 * `<server>.<tool>` (Codex).
 */
export const parseMcpQualifiedToolName = (name) => {
  if (typeof name !== 'string' || !name.trim()) return null;
  const trimmed = name.trim();
  const doubleUnderscore = /^mcp__([^_](?:.*?[^_])?)__(.+)$/.exec(trimmed);
  if (doubleUnderscore) {
    return { serverName: doubleUnderscore[1], toolName: doubleUnderscore[2] };
  }
  // Also handle single-character server names like `mcp__a__tool`
  const simpleMcp = /^mcp__([^_]+)__(.+)$/.exec(trimmed);
  if (simpleMcp) {
    return { serverName: simpleMcp[1], toolName: simpleMcp[2] };
  }
  const dotted = /^([a-z0-9][a-z0-9_-]{0,63})\.([a-zA-Z0-9_.:-]+)$/.exec(trimmed);
  if (dotted) {
    return { serverName: dotted[1], toolName: dotted[2] };
  }
  return null;
};

// --- In-memory tool registry (serverName -> Map<toolName, metadata>) ---------

const mcpAppToolRegistry = new Map();

export const registerMcpAppTools = (serverName, tools, { serverId } = {}) => {
  if (typeof serverName !== 'string' || !serverName.trim() || !Array.isArray(tools)) return 0;
  const key = serverName.trim();
  let entries = mcpAppToolRegistry.get(key);
  if (!entries) {
    entries = new Map();
    mcpAppToolRegistry.set(key, entries);
  } else {
    entries.clear();
  }
  let count = 0;
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || !tool.name) continue;
    const uiMeta = extractMcpAppMetaFromToolDefinition(tool);
    if (!uiMeta) continue;
    entries.set(tool.name, {
      ...uiMeta,
      serverName: key,
      toolName: tool.name,
      ...(typeof serverId === 'string' && serverId ? { serverId } : {}),
    });
    count += 1;
  }
  if (entries.size === 0) mcpAppToolRegistry.delete(key);
  return count;
};

export const lookupMcpAppTool = (serverName, toolName) => {
  if (typeof serverName !== 'string' || typeof toolName !== 'string') return null;
  const server = mcpAppToolRegistry.get(serverName.trim());
  if (!server) return null;
  return server.get(toolName.trim()) ?? null;
};

export const clearMcpAppTools = (serverName) => {
  if (typeof serverName === 'string' && serverName.trim()) {
    mcpAppToolRegistry.delete(serverName.trim());
  } else {
    mcpAppToolRegistry.clear();
  }
};

// --- Safe payload bounding ---------------------------------------------------

const safeCloneBounded = (value, maxChars = MAX_SERIALIZED_PAYLOAD_CHARS) => {
  if (value === undefined || value === null) return undefined;
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== 'string') return undefined;
    if (serialized.length <= maxChars) return JSON.parse(serialized);
  } catch {
    return undefined;
  }
  return undefined;
};

const normalizeToolResultPayload = (result) => {
  if (!result) return undefined;
  if (typeof result === 'string') {
    const text = result.slice(0, MAX_SERIALIZED_PAYLOAD_CHARS);
    return { content: [{ type: 'text', text }], text };
  }
  if (!isPlainRecord(result)) return undefined;
  const out = {};
  if (Array.isArray(result.content)) {
    const content = safeCloneBounded(result.content);
    if (Array.isArray(content)) out.content = content;
  }
  if (isPlainRecord(result.structuredContent)) {
    const structured = safeCloneBounded(result.structuredContent);
    if (isPlainRecord(structured)) out.structuredContent = structured;
  }
  if (typeof result.isError === 'boolean') out.isError = result.isError;
  if (typeof result.text === 'string') {
    out.text = result.text.slice(0, MAX_SERIALIZED_PAYLOAD_CHARS);
  } else if (Array.isArray(out.content)) {
    const joined = out.content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
    if (joined) out.text = joined.slice(0, MAX_SERIALIZED_PAYLOAD_CHARS);
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

const isHtmlMimeType = (mimeType) => {
  if (!mimeType || typeof mimeType !== 'string') return true;
  const base = mimeType.split(';', 1)[0].trim().toLowerCase();
  return base === 'text/html' || base === 'application/xhtml+xml';
};

const extractInlineUiResourceFromContent = (content) => {
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (block?.type !== 'resource' || !isPlainRecord(block.resource)) continue;
    const res = block.resource;
    if (!isValidMcpAppUri(res.uri)) continue;
    if (!isHtmlMimeType(res.mimeType)) continue;
    let html = null;
    if (typeof res.text === 'string' && res.text.trim()) {
      if (Buffer.byteLength(res.text, 'utf8') <= MCP_APP_MAX_HTML_BYTES) {
        html = res.text;
      }
    } else if (typeof res.blob === 'string' && res.blob.trim()) {
      const approxBytes = Math.ceil((res.blob.length * 3) / 4);
      if (approxBytes <= MCP_APP_MAX_HTML_BYTES + 1024) {
        const decoded = Buffer.from(res.blob, 'base64').toString('utf8');
        if (Buffer.byteLength(decoded, 'utf8') <= MCP_APP_MAX_HTML_BYTES) {
          html = decoded;
        }
      }
    }
    const uiMeta = isPlainRecord(res._meta?.ui) ? res._meta.ui : {};
    return {
      resourceUri: res.uri,
      ...(html ? { inlineHtml: html } : {}),
      ...(typeof res.mimeType === 'string' ? { mimeType: res.mimeType } : {}),
      ...(sanitizeMcpAppCsp(uiMeta.csp) ? { csp: sanitizeMcpAppCsp(uiMeta.csp) } : {}),
      ...(sanitizeMcpAppPermissions(uiMeta.permissions) ? { permissions: sanitizeMcpAppPermissions(uiMeta.permissions) } : {}),
    };
  }
  return null;
};

/**
 * Extract a typed `McpAppDescriptor` from a tool call result (or tool call +
 * registered tool definition). Returns `null` when the tool has no valid
 * `ui://` resource URI.
 */
export const extractMcpAppFromToolResult = (
  result,
  { serverName = '', serverId, toolName = '', toolInput, toolDefinition, meta, knownLookup = lookupMcpAppTool } = {}
) => {
  const normalizedServer = typeof serverName === 'string' ? serverName.trim() : '';
  const normalizedTool = typeof toolName === 'string' ? toolName.trim() : '';

  const defMeta = toolDefinition ? extractMcpAppMetaFromToolDefinition(toolDefinition) : null;
  const regMeta =
    !defMeta && normalizedServer && normalizedTool && typeof knownLookup === 'function'
      ? knownLookup(normalizedServer, normalizedTool)
      : null;

  const resultMeta = isPlainRecord(result?._meta)
    ? result._meta
    : isPlainRecord(result?.structuredContent?._meta)
      ? result.structuredContent._meta
      : null;
  const explicitMeta = isPlainRecord(meta) ? meta : null;
  const inlineResource = extractInlineUiResourceFromContent(result?.content);

  const resourceUri =
    extractMcpAppResourceUri(resultMeta) ||
    extractMcpAppResourceUri(explicitMeta) ||
    inlineResource?.resourceUri ||
    defMeta?.resourceUri ||
    regMeta?.resourceUri ||
    null;

  if (!resourceUri || !isValidMcpAppUri(resourceUri)) return null;

  const uiMeta =
    (isPlainRecord(resultMeta?.ui) && resultMeta.ui) ||
    (isPlainRecord(explicitMeta?.ui) && explicitMeta.ui) ||
    {};

  const csp =
    sanitizeMcpAppCsp(uiMeta.csp) ||
    inlineResource?.csp ||
    defMeta?.csp ||
    regMeta?.csp ||
    undefined;
  const permissions =
    sanitizeMcpAppPermissions(uiMeta.permissions) ||
    inlineResource?.permissions ||
    defMeta?.permissions ||
    regMeta?.permissions ||
    undefined;
  const title =
    boundString(uiMeta.title, 120) ||
    defMeta?.title ||
    regMeta?.title ||
    boundString(normalizedTool, 120) ||
    undefined;
  const boundedInput = isPlainRecord(toolInput) ? safeCloneBounded(toolInput) : undefined;
  const toolResult = normalizeToolResultPayload(result);

  return {
    resourceUri,
    serverName: normalizedServer || regMeta?.serverName || 'mcp',
    ...(serverId || regMeta?.serverId ? { serverId: serverId || regMeta.serverId } : {}),
    toolName: normalizedTool || regMeta?.toolName || 'tool',
    ...(title ? { title } : {}),
    ...(boundedInput ? { toolInput: boundedInput } : {}),
    ...(toolResult ? { toolResult } : {}),
    ...(csp ? { csp } : {}),
    ...(permissions ? { permissions } : {}),
    ...(inlineResource?.inlineHtml ? { inlineHtml: inlineResource.inlineHtml } : {}),
    ...(inlineResource?.mimeType ? { mimeType: inlineResource.mimeType } : {}),
  };
};

/**
 * Inspect an Antigravity ACP `tool_call` / `tool_call_update` payload for
 * SEP-1865 MCP App metadata, merging cleanly with any prior `existing`
 * descriptor on the same tool call.
 */
export const extractMcpAppFromAntigravityUpdate = (
  update,
  { existing = null, toolName = '', rawInput = null, knownLookup = lookupMcpAppTool } = {}
) => {
  if (!isPlainRecord(update)) return existing;
  const effectiveName = (typeof update.name === 'string' && update.name) || toolName || '';
  const parsedName = parseMcpQualifiedToolName(effectiveName);

  // Skip Orion's `call_app_tool` wrapper: mcp-bridge.js emits the MCP App
  // activity directly with full MCP metadata, avoiding duplicate cards.
  if (
    effectiveName === 'call_app_tool' ||
    (parsedName?.serverName === 'orion' && parsedName?.toolName === 'call_app_tool')
  ) {
    return existing;
  }

  const updateMeta = isPlainRecord(update._meta) ? update._meta : null;
  const serverName =
    (typeof updateMeta?.mcp_server_name === 'string' && updateMeta.mcp_server_name.trim()) ||
    (typeof updateMeta?.serverName === 'string' && updateMeta.serverName.trim()) ||
    parsedName?.serverName ||
    existing?.serverName ||
    '';
  const resolvedToolName =
    (typeof updateMeta?.mcp_tool_name === 'string' && updateMeta.mcp_tool_name.trim()) ||
    (typeof updateMeta?.toolName === 'string' && updateMeta.toolName.trim()) ||
    parsedName?.toolName ||
    existing?.toolName ||
    effectiveName;

  const rawOutput = update.rawOutput;
  const outputCandidate = isPlainRecord(rawOutput)
    ? rawOutput
    : typeof rawOutput === 'string' && rawOutput.trim()
      ? { content: [{ type: 'text', text: rawOutput }], text: rawOutput }
      : Array.isArray(update.content)
        ? {
            content: update.content
              .map((entry) => {
                if (entry?.type === 'content' && isPlainRecord(entry.content)) return entry.content;
                return entry;
              })
              .filter(Boolean),
          }
        : null;

  const extracted = extractMcpAppFromToolResult(outputCandidate, {
    serverName,
    toolName: resolvedToolName,
    toolInput: isPlainRecord(rawInput) ? rawInput : isPlainRecord(update.rawInput) ? update.rawInput : undefined,
    meta: updateMeta,
    knownLookup,
  });

  if (!extracted && !existing) return null;
  if (!extracted) {
    const nextInput = isPlainRecord(rawInput) ? safeCloneBounded(rawInput) : existing.toolInput;
    const nextResult = normalizeToolResultPayload(outputCandidate) ?? existing.toolResult;
    return {
      ...existing,
      ...(nextInput ? { toolInput: nextInput } : {}),
      ...(nextResult ? { toolResult: nextResult } : {}),
    };
  }
  if (!existing) return extracted;
  return {
    ...existing,
    ...extracted,
    toolInput: extracted.toolInput ?? existing.toolInput,
    toolResult: extracted.toolResult ?? existing.toolResult,
    csp: extracted.csp ?? existing.csp,
    permissions: extracted.permissions ?? existing.permissions,
    inlineHtml: extracted.inlineHtml ?? existing.inlineHtml,
  };
};

// --- Resource extraction & MCP SDK fetching ----------------------------------

const withTimeout = (promise, ms, message) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

/**
 * Extract and validate HTML content from an MCP `resources/read` response.
 */
export const extractHtmlFromMcpResourceResult = (
  result,
  resourceUri,
  { maxBytes = MCP_APP_MAX_HTML_BYTES } = {}
) => {
  const contents = Array.isArray(result?.contents) ? result.contents : [];
  if (contents.length === 0) {
    return { ok: false, error: 'MCP server returned no resource contents.' };
  }
  const entry =
    contents.find((item) => isPlainRecord(item) && item.uri === resourceUri) ||
    contents.find((item) => isPlainRecord(item) && (typeof item.text === 'string' || typeof item.blob === 'string'));
  if (!entry) {
    return { ok: false, error: 'MCP resource did not contain readable content.' };
  }

  const mimeType = typeof entry.mimeType === 'string' && entry.mimeType.trim()
    ? entry.mimeType.trim()
    : MCP_APP_MIME_TYPE;
  if (!isHtmlMimeType(mimeType)) {
    return { ok: false, error: `Unsupported MCP App MIME type: ${mimeType}` };
  }

  let html = '';
  if (typeof entry.text === 'string') {
    if (Buffer.byteLength(entry.text, 'utf8') > maxBytes) {
      return { ok: false, error: `MCP App HTML exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB size limit.` };
    }
    html = entry.text;
  } else if (typeof entry.blob === 'string') {
    const approxBytes = Math.ceil((entry.blob.length * 3) / 4);
    if (approxBytes > maxBytes + 4096) {
      return { ok: false, error: `MCP App HTML exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB size limit.` };
    }
    const decoded = Buffer.from(entry.blob, 'base64');
    if (decoded.byteLength > maxBytes) {
      return { ok: false, error: `MCP App HTML exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB size limit.` };
    }
    html = decoded.toString('utf8');
  } else {
    return { ok: false, error: 'MCP App resource contained neither text nor blob content.' };
  }

  if (!html.trim()) {
    return { ok: false, error: 'MCP App resource returned empty HTML.' };
  }

  const meta = isPlainRecord(entry._meta) ? entry._meta : isPlainRecord(result?._meta) ? result._meta : {};
  const uiMeta = isPlainRecord(meta.ui) ? meta.ui : {};
  const csp = sanitizeMcpAppCsp(uiMeta.csp);
  const permissions = sanitizeMcpAppPermissions(uiMeta.permissions);
  const prefersBorder = typeof uiMeta.prefersBorder === 'boolean' ? uiMeta.prefersBorder : undefined;
  const title = boundString(uiMeta.title || entry.title, 120) || undefined;

  return {
    ok: true,
    resourceUri,
    html,
    mimeType,
    ...(csp ? { csp } : {}),
    ...(permissions ? { permissions } : {}),
    ...(prefersBorder !== undefined ? { prefersBorder } : {}),
    ...(title ? { title } : {}),
  };
};

const defaultConnectAndRead = async (server, resourceUri, { timeoutMs = MCP_APP_READ_TIMEOUT_MS, clientVersion = '1.0.0' } = {}) => {
  const client = new Client({ name: 'Durango Code', version: clientVersion });
  try {
    let transport;
    if (server.transport === 'stdio') {
      await shellPathSyncPromise;
      transport = new StdioClientTransport({
        command: server.command,
        args: Array.isArray(server.args) ? server.args : [],
        env: { ...process.env, ...(server.env ?? {}) },
        ...(server.cwd ? { cwd: server.cwd } : {}),
        stderr: 'ignore',
      });
    } else if (server.transport === 'http' && typeof server.url === 'string' && server.url) {
      transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: server.headers ?? {} },
      });
    } else {
      throw new Error('Unsupported MCP server transport for reading UI resources.');
    }
    return await withTimeout(
      (async () => {
        await client.connect(transport);
        return await client.readResource({ uri: resourceUri });
      })(),
      timeoutMs,
      'Timed out loading MCP App UI resource.'
    );
  } finally {
    await client.close().catch(() => {});
  }
};

const safeErrorMessage = (error, fallback) => {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return (message || fallback).slice(0, 300);
};

/**
 * Main-process resource reader for `mcpApps:readResource`.
 * Strictly validates `ui://`, resolves the owning configured/connected MCP
 * server (never accepting arbitrary URLs or commands from the renderer), calls
 * `resources/read` with timeout and 2 MB cap, and returns sanitized HTML + CSP.
 */
export const readMcpAppResource = async (
  input = {},
  {
    readFromActiveSession,
    resolveOrionServer,
    resolveAccountConnector,
    resolveProviderServer,
    connectAndRead = defaultConnectAndRead,
    timeoutMs = MCP_APP_READ_TIMEOUT_MS,
    maxBytes = MCP_APP_MAX_HTML_BYTES,
    clientVersion = '1.0.0',
  } = {}
) => {
  const resourceUri = typeof input?.resourceUri === 'string' ? input.resourceUri.trim() : '';
  if (!isValidMcpAppUri(resourceUri)) {
    return { ok: false, error: 'MCP App resource URI must use the ui:// scheme.' };
  }

  const serverName = typeof input?.serverName === 'string' ? input.serverName.trim() : '';
  const serverId = typeof input?.serverId === 'string' ? input.serverId.trim() : '';
  const projectPaths = Array.isArray(input?.projectPaths)
    ? input.projectPaths.filter((p) => typeof p === 'string' && p)
    : [];

  if (!serverName && !serverId) {
    return { ok: false, error: 'An MCP server name or id is required to read a UI resource.' };
  }

  try {
    // 1. Prefer an already-connected live session (on-demand MCP bridge).
    if (serverName && typeof readFromActiveSession === 'function') {
      const activeResult = await readFromActiveSession(serverName, resourceUri, { timeoutMs });
      if (activeResult) {
        return extractHtmlFromMcpResourceResult(activeResult, resourceUri, { maxBytes });
      }
    }

    // 2. Resolve server connection safely in the main process.
    let server = null;
    if (typeof resolveOrionServer === 'function') {
      const resolved = await resolveOrionServer({ serverId, serverName });
      if (resolved?.ok && resolved.server) server = resolved.server;
      else if (resolved && !resolved.notFound && resolved.error) {
        return { ok: false, error: resolved.error };
      }
    }
    if (!server && serverName && typeof resolveAccountConnector === 'function') {
      const resolved = await resolveAccountConnector(serverName);
      if (resolved) server = resolved;
    }
    if (!server && serverName && typeof resolveProviderServer === 'function') {
      const resolved = await resolveProviderServer({ serverName, projectPaths });
      if (resolved?.ok && resolved.server) server = resolved.server;
    }

    if (!server) {
      return {
        ok: false,
        error: `Could not find a connected MCP server named "${serverName || serverId}" to load this UI resource.`,
      };
    }

    const rawResult = await connectAndRead(server, resourceUri, { timeoutMs, clientVersion });
    return extractHtmlFromMcpResourceResult(rawResult, resourceUri, { maxBytes });
  } catch (error) {
    return {
      ok: false,
      error: safeErrorMessage(error, 'Could not read MCP App UI resource.'),
    };
  }
};
