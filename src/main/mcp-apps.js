import crypto from 'node:crypto';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { shellPathSyncPromise } from './shell-env.js';

// ---------------------------------------------------------------------------
// MCP Apps (SEP-1865 / io.modelcontextprotocol/ui)
//
// Detects `_meta.ui.resourceUri` (and legacy `_meta['ui/resourceUri']`) on MCP
// tool definitions and tool results, enforces `_meta.ui.visibility`, binds each
// emitted MCP App to an opaque main-owned `resourceHandle` (TTL + LRU), and
// fetches `ui://` HTML resources safely from ONLY that bound server/origin with
// strict URI/MIME matching, single abortable deadline, and 2 MB cap.
// ---------------------------------------------------------------------------

export const MCP_APP_URI_SCHEME = 'ui://';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const MCP_APP_MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MB
export const MCP_APP_READ_TIMEOUT_MS = 20_000;
export const MCP_APP_HANDLE_MAX_ENTRIES = 256;
export const MCP_APP_HANDLE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_URI_LENGTH = 2048;
export const MCP_APP_MAX_RESULT_CHARS = 120_000;
const MAX_CSP_DOMAINS = 32;

/**
 * SEP-1865 (`io.modelcontextprotocol/ui`) capability advertised during MCP
 * `initialize` so servers know Durango Code can render MCP App HTML resources.
 */
export const MCP_APP_CLIENT_CAPABILITIES = Object.freeze({
  extensions: Object.freeze({
    'io.modelcontextprotocol/ui': Object.freeze({
      mimeTypes: Object.freeze([MCP_APP_MIME_TYPE]),
    }),
  }),
  experimental: Object.freeze({
    'io.modelcontextprotocol/ui': Object.freeze({
      mimeTypes: Object.freeze([MCP_APP_MIME_TYPE]),
    }),
  }),
});

const isPlainRecord = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const boundString = (value, maxLen = 256) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, maxLen) : '';

/**
 * Strictly validate an MCP App resource URI: must start with `ui://`, parse
 * with `protocol === 'ui:'` and a nonempty `hostname` (rejecting query-only
 * `ui://?x=1`, `ui://#frag`, `ui:///path`), and contain no whitespace or
 * control characters. Rejects `file://`, `http://`, `https://`, `javascript:`,
 * `data:`, etc.
 */
export const isValidMcpAppUri = (uri) => {
  if (typeof uri !== 'string') return false;
  if (!uri.startsWith(MCP_APP_URI_SCHEME)) return false;
  if (uri.length <= MCP_APP_URI_SCHEME.length || uri.length > MAX_URI_LENGTH) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(uri)) return false;
  const rest = uri.slice(MCP_APP_URI_SCHEME.length);
  if (!rest || rest.startsWith('/') || rest.startsWith('?') || rest.startsWith('#')) return false;
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== 'ui:') return false;
    if (typeof parsed.hostname !== 'string' || parsed.hostname.length === 0) return false;
    return true;
  } catch {
    return false;
  }
};

/**
 * Strictly validate an MCP App HTML MIME type.
 * Requires an explicit MIME type string: exact `text/html` or
 * `text/html;profile=mcp-app` (optional `charset=utf-8`). Rejects missing MIME,
 * XHTML (`application/xhtml+xml`), non-HTML types, and other `profile=` values.
 */
export const isMcpAppHtmlMimeType = (mimeType) => {
  if (typeof mimeType !== 'string') return false;
  const trimmed = mimeType.trim();
  if (!trimmed) return false;
  const segments = trimmed.split(';').map((part) => part.trim()).filter(Boolean);
  if (segments.length === 0) return false;
  if (segments[0].toLowerCase() !== 'text/html') return false;
  for (let index = 1; index < segments.length; index += 1) {
    const param = segments[index];
    const eq = param.indexOf('=');
    if (eq <= 0) return false;
    const key = param.slice(0, eq).trim().toLowerCase();
    const rawVal = param.slice(eq + 1).trim();
    const val = rawVal.replace(/^"(.*)"$/, '$1').toLowerCase();
    if (key === 'profile') {
      if (val !== 'mcp-app') return false;
    } else if (key === 'charset') {
      if (val !== 'utf-8' && val !== 'utf8') return false;
    } else {
      return false;
    }
  }
  return true;
};

/**
 * Enforce SEP-1865 `_meta.ui.visibility`: tools whose `visibility` array
 * excludes `"model"` (e.g. `["app"]`) are app-only and must NOT be exposed to
 * or callable by the model — even if the tool has no `resourceUri`.
 */
export const isModelVisibleMcpTool = (tool) => {
  if (!isPlainRecord(tool)) return false;
  const meta = isPlainRecord(tool._meta) ? tool._meta : isPlainRecord(tool.meta) ? tool.meta : null;
  const uiMeta = isPlainRecord(meta?.ui) ? meta.ui : null;
  if (!uiMeta || !Array.isArray(uiMeta.visibility)) return true;
  return uiMeta.visibility.includes('model');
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
 * Note: CSP comes ONLY from the fetched `ui://` resource itself (not the tool
 * definition), so `csp` is deliberately not propagated from tool definitions.
 */
export const extractMcpAppMetaFromToolDefinition = (tool) => {
  if (!isPlainRecord(tool)) return null;
  const meta = isPlainRecord(tool._meta) ? tool._meta : isPlainRecord(tool.meta) ? tool.meta : null;
  if (!meta) return null;
  const resourceUri = extractMcpAppResourceUri(meta);
  if (!resourceUri) return null;
  const uiMeta = isPlainRecord(meta.ui) ? meta.ui : {};
  const permissions = sanitizeMcpAppPermissions(uiMeta.permissions);
  const title = boundString(tool.annotations?.title || tool.title || tool.name, 120) || undefined;
  const visibility = Array.isArray(uiMeta.visibility)
    ? uiMeta.visibility.filter((entry) => entry === 'model' || entry === 'app')
    : undefined;
  return {
    resourceUri,
    ...(title ? { title } : {}),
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

// --- Main-owned opaque resource handle store (bounded TTL + LRU) -------------

const resourceHandles = new Map(); // handle -> binding

const pruneExpiredHandles = (now = Date.now()) => {
  for (const [key, entry] of resourceHandles) {
    if (entry.expiresAt <= now) resourceHandles.delete(key);
  }
};

/**
 * Issue an opaque main-process handle bound to the originating tool call's
 * exact run, provider, server identity, canonical project directory, and
 * `ui://` resource URI. `mcpApps:readResource` resolves ONLY through this
 * binding and fails closed when missing, expired, or mismatched.
 */
export const issueMcpAppResourceHandle = (
  {
    runId = null,
    threadId = null,
    providerId = null,
    serverName = '',
    serverId = null,
    resourceUri = '',
    projectPath = null,
    bridgeToken = null,
    attachedServerIds = null,
  } = {},
  { now = Date.now(), ttlMs = MCP_APP_HANDLE_TTL_MS, maxEntries = MCP_APP_HANDLE_MAX_ENTRIES } = {}
) => {
  const uri = typeof resourceUri === 'string' ? resourceUri.trim() : '';
  const server = typeof serverName === 'string' ? serverName.trim() : '';
  const id = typeof serverId === 'string' && serverId.trim() ? serverId.trim() : null;
  if (!isValidMcpAppUri(uri) || (!server && !id)) return null;

  pruneExpiredHandles(now);
  while (resourceHandles.size >= maxEntries) {
    const oldestKey = resourceHandles.keys().next().value;
    if (oldestKey === undefined) break;
    resourceHandles.delete(oldestKey);
  }

  const handle = `mcph_${crypto.randomBytes(24).toString('base64url')}`;
  const canonicalProjectPath =
    typeof projectPath === 'string' && projectPath.trim() ? path.resolve(projectPath.trim()) : null;
  const normalizedAttached = Array.isArray(attachedServerIds)
    ? [...new Set(attachedServerIds.filter((entry) => typeof entry === 'string' && entry.trim()))]
    : [];

  resourceHandles.set(handle, {
    handle,
    runId: typeof runId === 'string' && runId ? runId : null,
    threadId: typeof threadId === 'string' && threadId ? threadId : null,
    providerId: typeof providerId === 'string' && providerId ? providerId : null,
    serverName: server,
    serverId: id,
    resourceUri: uri,
    projectPath: canonicalProjectPath,
    bridgeToken: typeof bridgeToken === 'string' && bridgeToken ? bridgeToken : null,
    attachedServerIds: normalizedAttached,
    createdAt: now,
    expiresAt: now + ttlMs,
  });
  return handle;
};

export const lookupMcpAppResourceHandle = (handle, { now = Date.now() } = {}) => {
  if (typeof handle !== 'string' || !handle) return null;
  const entry = resourceHandles.get(handle);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    resourceHandles.delete(handle);
    return null;
  }
  // Touch LRU order.
  resourceHandles.delete(handle);
  resourceHandles.set(handle, entry);
  return entry;
};

export const clearMcpAppResourceHandles = () => {
  resourceHandles.clear();
};

// --- Safe payload bounding & inline resource decoding ------------------------

const safeCloneBounded = (value, maxChars = MCP_APP_MAX_RESULT_CHARS) => {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== 'string') return { ok: true, value: undefined };
    if (serialized.length <= maxChars) return { ok: true, value: JSON.parse(serialized) };
    return { ok: false, oversized: true, length: serialized.length };
  } catch {
    return { ok: true, value: undefined };
  }
};

const stripDecodedResourceBlobs = (content, decodedUri) => {
  if (!Array.isArray(content)) return content;
  return content.map((block) => {
    if (
      block?.type === 'resource' &&
      isPlainRecord(block.resource) &&
      block.resource.uri === decodedUri &&
      typeof block.resource.blob === 'string'
    ) {
      const { blob: _omittedBlob, ...restResource } = block.resource;
      return { ...block, resource: restResource };
    }
    return block;
  });
};

const normalizeToolResultPayload = (result, { decodedInlineUri = null, maxChars = MCP_APP_MAX_RESULT_CHARS } = {}) => {
  if (!result) return undefined;
  if (typeof result === 'string') {
    const truncated = result.length > maxChars;
    const text = result.slice(0, maxChars);
    return {
      content: [{ type: 'text', text }],
      text,
      ...(truncated
        ? {
            truncated: true,
            truncationError: `Tool result exceeded the ${Math.round(maxChars / 1000)} KB inline MCP App payload limit.`,
          }
        : {}),
    };
  }
  if (!isPlainRecord(result)) return undefined;

  const out = {};
  let oversized = false;

  if (Array.isArray(result.content)) {
    const cleanedContent = decodedInlineUri
      ? stripDecodedResourceBlobs(result.content, decodedInlineUri)
      : result.content;
    const cloned = safeCloneBounded(cleanedContent, maxChars);
    if (cloned.oversized) oversized = true;
    else if (Array.isArray(cloned.value)) out.content = cloned.value;
  }
  if (isPlainRecord(result.structuredContent)) {
    const cloned = safeCloneBounded(result.structuredContent, maxChars);
    if (cloned.oversized) oversized = true;
    else if (isPlainRecord(cloned.value)) out.structuredContent = cloned.value;
  }
  if (isPlainRecord(result._meta)) {
    const cloned = safeCloneBounded(result._meta, Math.min(16_000, maxChars));
    if (isPlainRecord(cloned.value)) out._meta = cloned.value;
  }
  if (typeof result.isError === 'boolean') out.isError = result.isError;
  if (typeof result.text === 'string') {
    if (result.text.length > maxChars) oversized = true;
    out.text = result.text.slice(0, maxChars);
  } else if (Array.isArray(out.content)) {
    const joined = out.content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
    if (joined) out.text = joined.slice(0, maxChars);
  }

  if (oversized) {
    out.truncated = true;
    out.truncationError = `Tool result exceeded the ${Math.round(maxChars / 1000)} KB inline MCP App payload limit. Open Raw Output to inspect.`;
    if (!out.content) {
      const preview =
        typeof result.text === 'string'
          ? result.text.slice(0, 2000)
          : Array.isArray(result.content)
            ? result.content
                .filter((block) => block?.type === 'text' && typeof block.text === 'string')
                .map((block) => block.text)
                .join('\n')
                .slice(0, 2000)
            : '';
      out.content = [{ type: 'text', text: preview || out.truncationError }];
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
};

const extractInlineUiResourceFromContent = (content, { expectedUri = null, redact = null } = {}) => {
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (block?.type !== 'resource' || !isPlainRecord(block.resource)) continue;
    const res = block.resource;
    if (!isValidMcpAppUri(res.uri)) continue;
    // Exact URI match required whenever a resourceUri was declared.
    if (expectedUri && res.uri !== expectedUri) continue;
    if (!isMcpAppHtmlMimeType(res.mimeType)) continue;
    let html = null;
    if (typeof res.text === 'string' && res.text.trim()) {
      if (Buffer.byteLength(res.text, 'utf8') <= MCP_APP_MAX_HTML_BYTES) {
        html = typeof redact === 'function' ? redact(res.text) : res.text;
      }
    } else if (typeof res.blob === 'string' && res.blob.trim()) {
      const approxBytes = Math.ceil((res.blob.length * 3) / 4);
      if (approxBytes <= MCP_APP_MAX_HTML_BYTES + 1024) {
        const decoded = Buffer.from(res.blob, 'base64');
        if (decoded.byteLength <= MCP_APP_MAX_HTML_BYTES) {
          const decodedText = decoded.toString('utf8');
          html = typeof redact === 'function' ? redact(decodedText) : decodedText;
        }
      }
    }
    const uiMeta = isPlainRecord(res._meta?.ui) ? res._meta.ui : {};
    return {
      resourceUri: res.uri,
      ...(html ? { inlineHtml: html } : {}),
      mimeType: res.mimeType.trim(),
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
 *
 * Security:
 * - If `redact` is supplied, `toolInput`, `result`, and any decoded inline HTML
 *   are redacted before building the descriptor, and original base64 resource
 *   blobs are omitted from `toolResult.content` once decoded.
 * - CSP is ONLY taken from a matching inline `ui://` resource's own `_meta.ui.csp`
 *   (never from `structuredContent._meta`, tool definitions, or result `_meta`).
 */
export const extractMcpAppFromToolResult = (
  result,
  {
    serverName = '',
    serverId,
    toolName = '',
    toolInput,
    toolDefinition,
    meta,
    knownLookup = lookupMcpAppTool,
    redact = null,
    maxResultChars = MCP_APP_MAX_RESULT_CHARS,
  } = {}
) => {
  const normalizedServer = typeof serverName === 'string' ? serverName.trim() : '';
  const normalizedTool = typeof toolName === 'string' ? toolName.trim() : '';

  // Decode inline HTML BEFORE general redaction drops/alters base64, then
  // immediately redact the decoded HTML text.
  const defMeta = toolDefinition ? extractMcpAppMetaFromToolDefinition(toolDefinition) : null;
  const regMeta =
    !defMeta && normalizedServer && normalizedTool && typeof knownLookup === 'function'
      ? knownLookup(normalizedServer, normalizedTool)
      : null;

  const redactedResult = typeof redact === 'function' && result ? redact(result) : result;
  const redactedMeta = typeof redact === 'function' && meta ? redact(meta) : meta;
  const redactedInput = typeof redact === 'function' && toolInput ? redact(toolInput) : toolInput;

  const resultMeta = isPlainRecord(redactedResult?._meta) ? redactedResult._meta : null;
  const explicitMeta = isPlainRecord(redactedMeta) ? redactedMeta : null;

  const declaredUri =
    extractMcpAppResourceUri(resultMeta) ||
    extractMcpAppResourceUri(explicitMeta) ||
    defMeta?.resourceUri ||
    regMeta?.resourceUri ||
    null;

  // Read inline resource from original result so base64 decodes cleanly, and
  // immediately pass decoded text through `redact`.
  const inlineResource = extractInlineUiResourceFromContent(result?.content, {
    expectedUri: declaredUri,
    redact,
  });

  const resourceUri = declaredUri || inlineResource?.resourceUri || null;
  if (!resourceUri || !isValidMcpAppUri(resourceUri)) return null;

  const uiMeta =
    (isPlainRecord(resultMeta?.ui) && resultMeta.ui) ||
    (isPlainRecord(explicitMeta?.ui) && explicitMeta.ui) ||
    {};

  // CSP ONLY from the embedded inline resource itself; fetched resources supply
  // their own CSP from `resources/read` (never fallback to tool/result `_meta`).
  const csp = inlineResource?.inlineHtml ? inlineResource.csp : undefined;
  const permissions =
    inlineResource?.permissions ||
    sanitizeMcpAppPermissions(uiMeta.permissions) ||
    defMeta?.permissions ||
    regMeta?.permissions ||
    undefined;
  const title =
    boundString(uiMeta.title, 120) ||
    defMeta?.title ||
    regMeta?.title ||
    boundString(normalizedTool, 120) ||
    undefined;

  const clonedInput = isPlainRecord(redactedInput) ? safeCloneBounded(redactedInput, maxResultChars) : { ok: true, value: undefined };
  const boundedInput = isPlainRecord(clonedInput.value) ? clonedInput.value : undefined;
  const toolResult = normalizeToolResultPayload(redactedResult, {
    decodedInlineUri: inlineResource?.inlineHtml ? inlineResource.resourceUri : null,
    maxChars: maxResultChars,
  });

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
  { existing = null, toolName = '', rawInput = null, knownLookup = lookupMcpAppTool, redact = null } = {}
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
    redact,
  });

  if (!extracted && !existing) return null;
  if (!extracted) {
    const nextInput = isPlainRecord(rawInput) ? safeCloneBounded(rawInput).value : existing.toolInput;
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

const createDeadlineController = (timeoutMs, message, externalSignal) => {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(message));
  }, timeoutMs);
  timer.unref?.();

  let onExternalAbort = null;
  if (externalSignal) {
    onExternalAbort = () => controller.abort(externalSignal.reason ?? new Error('Aborted'));
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (onExternalAbort && externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
};

const raceAbort = (promise, signal) => {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
  let onAbort;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      onAbort = () => reject(signal.reason ?? new Error('Timed out loading MCP App UI resource.'));
      signal.addEventListener('abort', onAbort, { once: true });
    }),
  ]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
};

/**
 * Extract and validate HTML content from an MCP `resources/read` response.
 * Requires exact `entry.uri === resourceUri`, explicit MCP App HTML MIME type
 * (`text/html;profile=mcp-app` or exact `text/html`), and reads `_meta.ui.csp`
 * ONLY from the matched resource entry's `_meta` (never falling back to
 * top-level `result._meta` or tool metadata).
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
  const entry = contents.find((item) => isPlainRecord(item) && item.uri === resourceUri);
  if (!entry) {
    return { ok: false, error: 'MCP server did not return a resource matching the requested ui:// URI.' };
  }

  if (!isMcpAppHtmlMimeType(entry.mimeType)) {
    const reported = typeof entry.mimeType === 'string' && entry.mimeType.trim() ? entry.mimeType.trim() : '(missing)';
    return { ok: false, error: `Unsupported MCP App MIME type: ${reported}` };
  }
  const mimeType = entry.mimeType.trim();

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

  // Strictly read CSP/permissions from the exact matched resource entry only.
  const entryMeta = isPlainRecord(entry._meta) ? entry._meta : {};
  const uiMeta = isPlainRecord(entryMeta.ui) ? entryMeta.ui : {};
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

const defaultConnectAndRead = async (
  server,
  resourceUri,
  { timeoutMs = MCP_APP_READ_TIMEOUT_MS, signal, clientVersion = '1.0.0' } = {}
) => {
  const client = new Client(
    { name: 'Durango Code', version: clientVersion },
    { capabilities: MCP_APP_CLIENT_CAPABILITIES }
  );
  const onAbort = () => {
    void client.close().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    signal?.throwIfAborted();
    let transport;
    if (server.transport === 'stdio') {
      await raceAbort(shellPathSyncPromise, signal);
      signal?.throwIfAborted();
      transport = new StdioClientTransport({
        command: server.command,
        args: Array.isArray(server.args) ? server.args : [],
        env: { ...process.env, ...(server.env ?? {}) },
        ...(server.cwd ? { cwd: server.cwd } : {}),
        stderr: 'ignore',
      });
    } else if (server.transport === 'http' && typeof server.url === 'string' && server.url) {
      const fetchWithSignal = signal
        ? (url, init) =>
            fetch(url, {
              ...init,
              signal: AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])]),
            })
        : undefined;
      transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: server.headers ?? {} },
        ...(fetchWithSignal ? { fetch: fetchWithSignal } : {}),
      });
    } else {
      throw new Error('Unsupported MCP server transport for reading UI resources.');
    }

    await raceAbort(client.connect(transport), signal);
    signal?.throwIfAborted();
    return await raceAbort(
      client.readResource({ uri: resourceUri }, { ...(signal ? { signal } : {}), timeout: timeoutMs }),
      signal
    );
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await client.close().catch(() => {});
  }
};

const safeErrorMessage = (error, fallback) => {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return (message || fallback).slice(0, 300);
};

/**
 * Main-process resource reader for `mcpApps:readResource`.
 *
 * Security:
 * - Strictly validates `resourceUri` uses `ui://` with a nonempty host.
 * - Requires an opaque main-owned `resourceHandle` bound to the originating
 *   tool call's run, provider, server identity, canonical project directory,
 *   and exact `resourceUri`. Fails closed if missing, expired, or mismatched.
 * - Never trusts renderer-supplied server names, IDs, or project directories.
 * - Uses one single abortable deadline across connect + readResource.
 */
export const readMcpAppResource = async (
  input = {},
  {
    lookupHandle = lookupMcpAppResourceHandle,
    readFromBridgeSession,
    resolveOrionServer,
    resolveAccountConnector,
    resolveProviderServer,
    connectAndRead = defaultConnectAndRead,
    timeoutMs = MCP_APP_READ_TIMEOUT_MS,
    maxBytes = MCP_APP_MAX_HTML_BYTES,
    clientVersion = '1.0.0',
    signal: externalSignal,
  } = {}
) => {
  const resourceUri = typeof input?.resourceUri === 'string' ? input.resourceUri.trim() : '';
  if (!isValidMcpAppUri(resourceUri)) {
    return { ok: false, error: 'MCP App resource URI must use the ui:// scheme with a valid host.' };
  }

  const resourceHandle = typeof input?.resourceHandle === 'string' ? input.resourceHandle.trim() : '';
  if (!resourceHandle) {
    return { ok: false, error: 'Missing MCP App resource handle. Re-run the tool to load this UI.' };
  }

  const binding = typeof lookupHandle === 'function' ? lookupHandle(resourceHandle) : null;
  if (!binding) {
    return { ok: false, error: 'This MCP App resource handle is invalid or has expired. Re-run the tool to load this UI.' };
  }
  if (binding.resourceUri !== resourceUri) {
    return { ok: false, error: 'Requested MCP App URI does not match the bound tool call.' };
  }

  const deadline = createDeadlineController(timeoutMs, 'Timed out loading MCP App UI resource.', externalSignal);
  try {
    // 1. If the originating tool call ran via a specific bridge session, try
    //    ONLY that exact session token (never scan other sessions by nickname).
    if (binding.bridgeToken && binding.serverName && typeof readFromBridgeSession === 'function') {
      const activeResult = await raceAbort(
        readFromBridgeSession(binding.bridgeToken, binding.serverName, binding.resourceUri, {
          signal: deadline.signal,
          timeoutMs,
        }),
        deadline.signal
      );
      if (activeResult) {
        return extractHtmlFromMcpResourceResult(activeResult, binding.resourceUri, { maxBytes });
      }
    }

    // 2. Resolve ONLY the bound server in the main process.
    let server = null;
    if (typeof resolveOrionServer === 'function') {
      const resolved = await raceAbort(
        resolveOrionServer({
          serverId: binding.serverId,
          serverName: binding.serverName,
          attachedServerIds: binding.attachedServerIds,
          signal: deadline.signal,
        }),
        deadline.signal
      );
      if (resolved?.ok && resolved.server) server = resolved.server;
      else if (resolved && !resolved.notFound && resolved.error) {
        return { ok: false, error: resolved.error };
      }
    }
    if (!server && binding.serverName && typeof resolveAccountConnector === 'function') {
      const resolved = await raceAbort(resolveAccountConnector(binding.serverName), deadline.signal);
      if (resolved) server = resolved;
    }
    if (!server && binding.serverName && typeof resolveProviderServer === 'function') {
      const resolved = await raceAbort(
        resolveProviderServer({
          providerId: binding.providerId,
          serverName: binding.serverName,
          projectPath: binding.projectPath,
        }),
        deadline.signal
      );
      if (resolved?.ok && resolved.server) server = resolved.server;
    }

    if (!server) {
      return {
        ok: false,
        error: `Could not resolve the bound MCP server "${binding.serverName || binding.serverId}" to load this UI resource.`,
      };
    }

    const rawResult = await raceAbort(
      connectAndRead(server, binding.resourceUri, {
        timeoutMs,
        signal: deadline.signal,
        clientVersion,
      }),
      deadline.signal
    );
    return extractHtmlFromMcpResourceResult(rawResult, binding.resourceUri, { maxBytes });
  } catch (error) {
    return {
      ok: false,
      error: safeErrorMessage(error, 'Could not read MCP App UI resource.'),
    };
  } finally {
    deadline.cleanup();
  }
};
