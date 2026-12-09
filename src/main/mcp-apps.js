import crypto from 'node:crypto';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { shellPathSyncPromise } from './shell-env.js';
import { redactSecrets } from './secret-requests.js';
import { unwrapAntigravityMcpCall } from '../shared/antigravity-tools.js';
import {
  buildMcpAppCsp,
  buildMcpAppDocumentHtml,
  hasExternalMcpAppCsp,
  MCP_APP_FRAME_HOST,
  MCP_APP_FRAME_PROTOCOL,
  sanitizeCspDomain,
  sanitizeMcpAppCsp,
} from '../mcp-app-csp.js';

export {
  buildMcpAppCsp,
  hasExternalMcpAppCsp,
  MCP_APP_FRAME_PROTOCOL,
  sanitizeCspDomain,
  sanitizeMcpAppCsp,
};

// ---------------------------------------------------------------------------
// MCP Apps (SEP-1865 / io.modelcontextprotocol/ui)
//
// Detects `_meta.ui.resourceUri` (and legacy `_meta['ui/resourceUri']`) on MCP
// tool definitions and tool results, enforces `_meta.ui.visibility`, binds each
// emitted MCP App to an opaque main-owned `resourceHandle` (TTL + LRU),
// fetches `ui://` HTML resources safely from ONLY that bound server/origin with
// strict URI/MIME matching, single abortable deadline, and 2 MB cap, serves
// external-CSP views on an isolated `durango-mcp-app://` protocol origin with
// opaque per-view capability tokens, and executes handle-bound app-initiated
// `tools/call` actions with fail-closed annotation confirmation.
// ---------------------------------------------------------------------------

export const MCP_APP_URI_SCHEME = 'ui://';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const MCP_APP_MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MB
export const MCP_APP_READ_TIMEOUT_MS = 20_000;
export const MCP_APP_TOOL_CALL_TIMEOUT_MS = 30_000;
export const MCP_APP_HANDLE_MAX_ENTRIES = 256;
export const MCP_APP_HANDLE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
export const MCP_APP_VIEW_MAX_ENTRIES = 128;
export const MCP_APP_VIEW_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const MCP_APP_APPROVAL_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const MCP_APP_TOOLS_CACHE_TTL_MS = 60 * 1000; // 1 minute
export const MCP_APP_MAX_TOOL_CALL_ARGS_BYTES = 64 * 1024; // 64 KB
export const MCP_APP_RATE_LIMIT_MAX_CALLS = 30;
export const MCP_APP_RATE_LIMIT_WINDOW_MS = 60 * 1000;
export const MCP_APP_MAX_CONCURRENT_TOOL_CALLS = 4;
const MAX_URI_LENGTH = 2048;
export const MCP_APP_MAX_RESULT_CHARS = 120_000;
const MAX_TOOLS_PER_SERVER = 500;
const MAX_PENDING_APPROVALS_PER_HANDLE = 16;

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

const applyRedact = (value, redact) => (typeof redact === 'function' ? redact(value) : value);

const redactText = (value, redact) => {
  if (typeof value !== 'string') return '';
  const scrubbed = applyRedact(value, redact);
  return typeof scrubbed === 'string' ? scrubbed : String(scrubbed ?? '');
};

const VALID_SERVER_KINDS = new Set(['bridge', 'orion', 'account-connector', 'provider']);

const normalizeServerKind = (kind) =>
  typeof kind === 'string' && VALID_SERVER_KINDS.has(kind.trim()) ? kind.trim() : null;

/**
 * Deterministic SHA-256 connection fingerprint for an MCP server config
 * (transport + structural endpoint only, never storing raw secrets). Used to
 * bind a `resourceHandle` to its exact originating server identity.
 */
export const computeMcpServerFingerprint = (server) => {
  if (!isPlainRecord(server)) return null;
  const transport = typeof server.transport === 'string' ? server.transport.trim().toLowerCase() : '';
  const id = typeof server.id === 'string' && server.id.trim() ? server.id.trim() : undefined;
  if (transport === 'http' && typeof server.url === 'string' && server.url.trim()) {
    return crypto
      .createHash('sha256')
      .update(JSON.stringify({ transport: 'http', url: server.url.trim(), ...(id ? { id } : {}) }))
      .digest('hex');
  }
  if (transport === 'stdio' && typeof server.command === 'string' && server.command.trim()) {
    return crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          transport: 'stdio',
          command: server.command.trim(),
          args: Array.isArray(server.args) ? server.args.map((entry) => String(entry)) : [],
          cwd: typeof server.cwd === 'string' ? server.cwd.trim() : '',
          ...(id ? { id } : {}),
        })
      )
      .digest('hex');
  }
  return null;
};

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
 * Enforce SEP-1865 `_meta.ui.visibility` for app-initiated `tools/call`:
 * default visibility (when omitted) is `["model", "app"]`; when `visibility`
 * is explicitly specified, the app may call the tool ONLY if `"app"` is listed
 * (e.g. `["app"]` or `["model", "app"]`, never `["model"]` or `[]`).
 */
export const isAppCallableMcpTool = (tool) => {
  if (!isPlainRecord(tool)) return false;
  const meta = isPlainRecord(tool._meta) ? tool._meta : isPlainRecord(tool.meta) ? tool.meta : null;
  const uiMeta = isPlainRecord(meta?.ui) ? meta.ui : null;
  if (!uiMeta || !Array.isArray(uiMeta.visibility)) return true;
  return uiMeta.visibility.includes('app');
};

export const sanitizeMcpToolAnnotations = (raw, { redact = null } = {}) => {
  if (!isPlainRecord(raw)) return undefined;
  const out = {};
  if (typeof raw.title === 'string' && raw.title.trim()) {
    const scrubbedTitle = boundString(redactText(raw.title, redact), 120);
    if (scrubbedTitle) out.title = scrubbedTitle;
  }
  if (typeof raw.readOnlyHint === 'boolean') out.readOnlyHint = raw.readOnlyHint;
  if (typeof raw.destructiveHint === 'boolean') out.destructiveHint = raw.destructiveHint;
  if (typeof raw.idempotentHint === 'boolean') out.idempotentHint = raw.idempotentHint;
  if (typeof raw.openWorldHint === 'boolean') out.openWorldHint = raw.openWorldHint;
  return Object.keys(out).length > 0 ? out : undefined;
};

/**
 * Fail-closed confirmation policy for app-initiated `tools/call`:
 * Per the MCP SDK annotation contract, server-provided annotations
 * (`readOnlyHint`, `destructiveHint`, etc.) are UNTRUSTED hints and MUST NOT
 * silently bypass user confirmation for untrusted/external MCP servers.
 *
 * By default (`trustedServer === false`), EVERY app-initiated tool call
 * requires explicit user confirmation (with annotations shown as informational
 * badges so the user can approve once or per app card). Unattended auto-allow
 * is reserved ONLY for when the host main process explicitly sets
 * `trustedServer: true` AND the tool has `readOnlyHint: true` with
 * `destructiveHint !== true`.
 */
export const requiresMcpAppToolConfirmation = (tool, { trustedServer = false } = {}) => {
  if (!trustedServer) return true;
  if (!isPlainRecord(tool)) return true;
  const annotations = isPlainRecord(tool.annotations) ? tool.annotations : null;
  if (!annotations) return true;
  if (annotations.destructiveHint === true) return true;
  if (annotations.readOnlyHint === true) return false;
  return true;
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
    serverKind = null,
    serverName = '',
    serverId = null,
    serverFingerprint = null,
    resourceUri = '',
    projectPath = null,
    bridgeToken = null,
    accessMode = null,
    trustedServer = false,
    attachedServerIds = null,
    inlineHtml = null,
    inlineCsp = null,
    inlineMimeType = null,
  } = {},
  {
    now = Date.now(),
    ttlMs = MCP_APP_HANDLE_TTL_MS,
    maxEntries = MCP_APP_HANDLE_MAX_ENTRIES,
    redact = redactSecrets,
  } = {}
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
  const normalizedBridgeToken = typeof bridgeToken === 'string' && bridgeToken.trim() ? bridgeToken.trim() : null;
  const normalizedServerKind =
    normalizeServerKind(serverKind) ?? (normalizedBridgeToken ? 'bridge' : id ? 'orion' : null);
  const normalizedFingerprint =
    typeof serverFingerprint === 'string' && serverFingerprint.trim() ? serverFingerprint.trim() : null;
  const normalizedAccessMode =
    typeof accessMode === 'string' && accessMode.trim() ? accessMode.trim() : null;

  // Always scrub inline HTML through the secret redactor BEFORE caching on the handle.
  const scrubbedInlineHtml =
    typeof inlineHtml === 'string' && inlineHtml.trim() ? redactText(inlineHtml, redact) : null;
  const verifiedInlineResource =
    typeof scrubbedInlineHtml === 'string' &&
    scrubbedInlineHtml.trim() &&
    Buffer.byteLength(scrubbedInlineHtml, 'utf8') <= MCP_APP_MAX_HTML_BYTES
      ? {
          html: scrubbedInlineHtml,
          csp: sanitizeMcpAppCsp(inlineCsp) ?? null,
          mimeType: isMcpAppHtmlMimeType(inlineMimeType) ? inlineMimeType.trim() : MCP_APP_MIME_TYPE,
        }
      : null;

  resourceHandles.set(handle, {
    handle,
    runId: typeof runId === 'string' && runId ? runId : null,
    threadId: typeof threadId === 'string' && threadId ? threadId : null,
    providerId: typeof providerId === 'string' && providerId ? providerId : null,
    serverKind: normalizedServerKind,
    resolvedKind: normalizedServerKind,
    serverName: server,
    serverId: id,
    serverFingerprint: normalizedFingerprint,
    resourceUri: uri,
    projectPath: canonicalProjectPath,
    bridgeToken: normalizedBridgeToken,
    accessMode: normalizedAccessMode,
    trustedServer: Boolean(trustedServer),
    attachedServerIds: normalizedAttached,
    inlineResource: verifiedInlineResource,
    loadedResource: null,
    cachedTools: null,
    toolsDiscoveryPromise: null,
    cardApprovedTools: new Set(),
    pendingApprovals: new Map(),
    callTimestamps: [],
    inFlightCalls: 0,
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
    redact = redactSecrets,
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
  { existing = null, toolName = '', rawInput = null, knownLookup = lookupMcpAppTool, redact = redactSecrets } = {}
) => {
  if (!isPlainRecord(update)) return existing;
  const effectiveName = (typeof update.name === 'string' && update.name) || toolName || '';
  const parsedName = parseMcpQualifiedToolName(effectiveName);
  const inputRecord = isPlainRecord(rawInput)
    ? rawInput
    : isPlainRecord(update.rawInput)
      ? update.rawInput
      : isPlainRecord(update.args)
        ? update.args
        : null;
  const wrappedCall =
    effectiveName === 'call_mcp_tool'
      ? unwrapAntigravityMcpCall({ toolName: effectiveName, rawInput: inputRecord, meta: update._meta })
      : null;

  const updateMeta = isPlainRecord(update._meta) ? update._meta : null;
  const serverName =
    (typeof updateMeta?.mcp_server_name === 'string' && updateMeta.mcp_server_name.trim()) ||
    (typeof updateMeta?.serverName === 'string' && updateMeta.serverName.trim()) ||
    wrappedCall?.serverName ||
    parsedName?.serverName ||
    existing?.serverName ||
    '';
  const resolvedToolName =
    (typeof updateMeta?.mcp_tool_name === 'string' && updateMeta.mcp_tool_name.trim()) ||
    (typeof updateMeta?.toolName === 'string' && updateMeta.toolName.trim()) ||
    wrappedCall?.toolName ||
    parsedName?.toolName ||
    existing?.toolName ||
    effectiveName;

  // Skip Orion's `call_app_tool` wrapper: mcp-bridge.js emits the MCP App
  // activity directly with full MCP metadata, avoiding duplicate cards.
  if (
    effectiveName === 'call_app_tool' ||
    (serverName === 'orion' && resolvedToolName === 'call_app_tool')
  ) {
    return existing;
  }

  const effectiveToolInput =
    effectiveName === 'call_mcp_tool'
      ? (isPlainRecord(wrappedCall?.arguments) ? wrappedCall.arguments : null)
      : inputRecord;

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
    toolInput: effectiveToolInput ?? undefined,
    meta: updateMeta,
    knownLookup,
    redact,
  });

  if (!extracted && !existing) return null;
  if (!extracted) {
    const nextInput = isPlainRecord(effectiveToolInput) ? safeCloneBounded(effectiveToolInput).value : existing.toolInput;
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

const withMcpClient = async (server, fn, { signal, clientVersion = '1.0.0' } = {}) => {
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
      throw new Error('Unsupported MCP server transport for MCP Apps.');
    }

    await raceAbort(client.connect(transport), signal);
    signal?.throwIfAborted();
    return await fn(client);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await client.close().catch(() => {});
  }
};

const defaultConnectAndRead = async (
  server,
  resourceUri,
  { timeoutMs = MCP_APP_READ_TIMEOUT_MS, signal, clientVersion = '1.0.0' } = {}
) =>
  withMcpClient(
    server,
    (client) =>
      raceAbort(
        client.readResource({ uri: resourceUri }, { ...(signal ? { signal } : {}), timeout: timeoutMs }),
        signal
      ),
    { signal, clientVersion }
  );

const defaultConnectAndListTools = async (
  server,
  { timeoutMs = MCP_APP_READ_TIMEOUT_MS, signal, clientVersion = '1.0.0' } = {}
) =>
  withMcpClient(
    server,
    async (client) => {
      const tools = [];
      let cursor;
      do {
        const page = await raceAbort(
          client.listTools(cursor ? { cursor } : undefined, { ...(signal ? { signal } : {}), timeout: timeoutMs }),
          signal
        );
        tools.push(...(page?.tools ?? []));
        cursor = page?.nextCursor;
      } while (cursor && tools.length < MAX_TOOLS_PER_SERVER);
      return tools;
    },
    { signal, clientVersion }
  );

const defaultConnectAndCallTool = async (
  server,
  toolName,
  toolArgs,
  { timeoutMs = MCP_APP_TOOL_CALL_TIMEOUT_MS, signal, clientVersion = '1.0.0' } = {}
) =>
  withMcpClient(
    server,
    (client) =>
      raceAbort(
        client.callTool(
          { name: toolName, arguments: toolArgs },
          undefined,
          { ...(signal ? { signal } : {}), timeout: timeoutMs }
        ),
        signal
      ),
    { signal, clientVersion }
  );

const safeErrorMessage = (error, fallback, redact = redactSecrets) => {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return redactText(message || fallback, redact).slice(0, 300);
};

const verifyResolvedServerIdentity = (binding, server, matchedKind) => {
  if (!isPlainRecord(server)) {
    return { ok: false, error: `Could not resolve the bound MCP server "${binding.serverName || binding.serverId}".` };
  }
  const resolvedId = typeof server.id === 'string' && server.id.trim() ? server.id.trim() : null;
  if (binding.serverId && resolvedId !== binding.serverId) {
    return {
      ok: false,
      error: `Bound MCP server identity "${binding.serverId}" no longer matches "${binding.serverName || binding.serverId}".`,
    };
  }
  const fingerprint = computeMcpServerFingerprint(server);
  if (binding.serverFingerprint && fingerprint && fingerprint !== binding.serverFingerprint) {
    return {
      ok: false,
      error: `Bound MCP server configuration for "${binding.serverName || binding.serverId}" changed; re-run the tool to continue.`,
    };
  }
  // Pin resolved identity on first successful resolution so discovery,
  // confirmation, and execution always target the exact same server.
  if (!binding.resolvedKind && matchedKind) binding.resolvedKind = matchedKind;
  if (!binding.serverId && resolvedId) binding.serverId = resolvedId;
  if (!binding.serverFingerprint && fingerprint) binding.serverFingerprint = fingerprint;
  return { ok: true, server };
};

const resolveBoundMcpServer = async (
  binding,
  { resolveOrionServer, resolveAccountConnector, resolveProviderServer, deadline }
) => {
  // Bridge-bound handles MUST NEVER fall back to non-bridge resolvers by nickname.
  if (binding.serverKind === 'bridge' || binding.bridgeToken) {
    return {
      ok: false,
      error: 'The originating MCP bridge session is no longer active.',
    };
  }

  const expectedKind = binding.resolvedKind || binding.serverKind || null;
  let server = null;
  let matchedKind = null;

  if ((!expectedKind || expectedKind === 'orion') && typeof resolveOrionServer === 'function') {
    const resolved = await raceAbort(
      resolveOrionServer({
        serverId: binding.serverId,
        serverName: binding.serverName,
        attachedServerIds: binding.attachedServerIds,
        signal: deadline.signal,
      }),
      deadline.signal
    );
    if (resolved?.ok && resolved.server) {
      server = resolved.server;
      matchedKind = 'orion';
    } else if (resolved && !resolved.notFound && resolved.error) {
      return { ok: false, error: resolved.error };
    }
  }
  // Never fall back from a bound serverId to another server kind by nickname.
  if (
    !server &&
    !binding.serverId &&
    (!expectedKind || expectedKind === 'account-connector') &&
    binding.serverName &&
    typeof resolveAccountConnector === 'function'
  ) {
    const resolved = await raceAbort(resolveAccountConnector(binding.serverName), deadline.signal);
    if (resolved) {
      server = resolved;
      matchedKind = 'account-connector';
    }
  }
  if (
    !server &&
    !binding.serverId &&
    (!expectedKind || expectedKind === 'provider') &&
    binding.serverName &&
    typeof resolveProviderServer === 'function'
  ) {
    const resolved = await raceAbort(
      resolveProviderServer({
        providerId: binding.providerId,
        serverName: binding.serverName,
        projectPath: binding.projectPath,
      }),
      deadline.signal
    );
    if (resolved?.ok && resolved.server) {
      server = resolved.server;
      matchedKind = 'provider';
    }
  }
  if (!server) {
    return {
      ok: false,
      error: `Could not resolve the bound MCP server "${binding.serverName || binding.serverId}".`,
    };
  }
  return verifyResolvedServerIdentity(binding, server, matchedKind);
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
 * - Bridge-bound handles fail closed if the originating bridge session vanishes
 *   (never falling back to a different server resolved by nickname).
 * - Scrubs fetched resource HTML and error messages through `redact` BEFORE
 *   caching on the handle or returning to the renderer.
 * - Uses one single abortable deadline across connect + readResource.
 * - Caches the main-verified HTML + CSP on the handle binding so
 *   `createMcpAppFrame` serves ONLY main-verified content and CSP headers.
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
    redact = redactSecrets,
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

  const storeVerifiedResource = (extracted) => {
    if (!extracted?.ok) {
      return {
        ok: false,
        error: safeErrorMessage(extracted?.error, 'Could not read MCP App UI resource.', redact),
      };
    }
    const scrubbedHtml = redactText(extracted.html, redact);
    const scrubbedTitle = extracted.title ? boundString(redactText(extracted.title, redact), 120) : undefined;
    binding.loadedResource = {
      html: scrubbedHtml,
      csp: extracted.csp ?? null,
      mimeType: extracted.mimeType,
    };
    return {
      ...extracted,
      html: scrubbedHtml,
      ...(scrubbedTitle ? { title: scrubbedTitle } : {}),
    };
  };

  const deadline = createDeadlineController(timeoutMs, 'Timed out loading MCP App UI resource.', externalSignal);
  try {
    const isBridgeBound = binding.serverKind === 'bridge' || Boolean(binding.bridgeToken);
    // 1. If the originating tool call ran via a specific bridge session, query
    //    ONLY that exact session token and fail closed if it vanished (never
    //    fall back to a different server resolved by nickname).
    if (isBridgeBound) {
      if (!binding.bridgeToken || !binding.serverName || typeof readFromBridgeSession !== 'function') {
        return {
          ok: false,
          error: 'The originating MCP bridge session is no longer active. Re-run the tool to load this UI.',
        };
      }
      const activeResult = await raceAbort(
        readFromBridgeSession(binding.bridgeToken, binding.serverName, binding.resourceUri, {
          signal: deadline.signal,
          timeoutMs,
          expectedServerId: binding.serverId,
          expectedServerFingerprint: binding.serverFingerprint,
        }),
        deadline.signal
      );
      if (!activeResult) {
        return {
          ok: false,
          error: 'The originating MCP bridge session is no longer active. Re-run the tool to load this UI.',
        };
      }
      return storeVerifiedResource(extractHtmlFromMcpResourceResult(activeResult, binding.resourceUri, { maxBytes }));
    }

    // 2. Resolve ONLY the bound server in the main process.
    const resolvedServer = await resolveBoundMcpServer(binding, {
      resolveOrionServer,
      resolveAccountConnector,
      resolveProviderServer,
      deadline,
    });
    if (!resolvedServer.ok) {
      const safeErr = safeErrorMessage(resolvedServer.error, 'Could not resolve the bound MCP server.', redact);
      return {
        ok: false,
        error: safeErr.includes('load this UI') ? safeErr : `${safeErr} Unable to load this UI resource.`,
      };
    }

    const rawResult = await raceAbort(
      connectAndRead(resolvedServer.server, binding.resourceUri, {
        timeoutMs,
        signal: deadline.signal,
        clientVersion,
      }),
      deadline.signal
    );
    return storeVerifiedResource(extractHtmlFromMcpResourceResult(rawResult, binding.resourceUri, { maxBytes }));
  } catch (error) {
    return {
      ok: false,
      error: safeErrorMessage(error, 'Could not read MCP App UI resource.', redact),
    };
  } finally {
    deadline.cleanup();
  }
};

// --- Isolated MCP App frame store & `durango-mcp-app://` protocol handler ----

const mcpAppFrames = new Map(); // viewToken -> { viewToken, handle, html, cspHeader, createdAt, expiresAt }

const pruneExpiredFrames = (now = Date.now()) => {
  for (const [key, entry] of mcpAppFrames) {
    if (entry.expiresAt <= now) mcpAppFrames.delete(key);
  }
};

/**
 * Register a wrapped MCP App HTML document on the isolated `durango-mcp-app://`
 * origin under an unguessable per-view capability token.
 *
 * Security:
 * - Resolves HTML and `_meta.ui.csp` STRICTLY from the main-process-verified
 *   `resourceHandle` (`binding.loadedResource` or `binding.inlineResource`),
 *   NEVER trusting renderer-supplied HTML or CSP domain allowlists.
 * - Scrubs HTML through `redact` before serving on `durango-mcp-app://`.
 * - Builds both an HTTP `Content-Security-Policy` response header and a
 *   matching `<meta>` CSP using `buildMcpAppCsp` (strict HTTPS-only allowlists).
 */
export const createMcpAppFrame = (
  input = {},
  {
    lookupHandle = lookupMcpAppResourceHandle,
    redact = redactSecrets,
    now = Date.now(),
    ttlMs = MCP_APP_VIEW_TTL_MS,
    maxEntries = MCP_APP_VIEW_MAX_ENTRIES,
  } = {}
) => {
  const resourceHandle = typeof input?.resourceHandle === 'string' ? input.resourceHandle.trim() : '';
  const resourceUri = typeof input?.resourceUri === 'string' ? input.resourceUri.trim() : '';
  if (!resourceHandle || !isValidMcpAppUri(resourceUri)) {
    return { ok: false, error: 'Missing or invalid MCP App handle or URI.' };
  }
  const binding = typeof lookupHandle === 'function' ? lookupHandle(resourceHandle, { now }) : null;
  if (!binding) {
    return { ok: false, error: 'This MCP App resource handle is invalid or has expired.' };
  }
  if (binding.resourceUri !== resourceUri) {
    return { ok: false, error: 'Requested MCP App URI does not match the bound tool call.' };
  }

  const verified = binding.loadedResource || binding.inlineResource;
  if (!verified || typeof verified.html !== 'string' || !verified.html.trim()) {
    return { ok: false, error: 'MCP App resource has not been verified in the main process.' };
  }

  const scrubbedHtml = redactText(verified.html, redact);
  const verifiedCsp = sanitizeMcpAppCsp(verified.csp) ?? null;
  const cspHeader = buildMcpAppCsp(verifiedCsp);
  const appearance = input?.appearance === 'light' ? 'light' : 'dark';
  const themeVars = isPlainRecord(input?.themeVars) ? input.themeVars : {};
  const channelToken =
    typeof input?.channelToken === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(input.channelToken)
      ? input.channelToken
      : '';

  const wrappedHtml = buildMcpAppDocumentHtml(scrubbedHtml, {
    themeVars,
    appearance,
    csp: verifiedCsp,
    channelToken,
    includeMetaCsp: true,
  });

  pruneExpiredFrames(now);
  while (mcpAppFrames.size >= maxEntries) {
    const oldestKey = mcpAppFrames.keys().next().value;
    if (oldestKey === undefined) break;
    mcpAppFrames.delete(oldestKey);
  }

  const viewToken = `mcpv_${crypto.randomBytes(24).toString('base64url')}`;
  mcpAppFrames.set(viewToken, {
    viewToken,
    handle: resourceHandle,
    html: wrappedHtml,
    cspHeader,
    createdAt: now,
    expiresAt: now + ttlMs,
  });

  return {
    ok: true,
    viewToken,
    frameUrl: `${MCP_APP_FRAME_PROTOCOL}://${MCP_APP_FRAME_HOST}/${viewToken}`,
    cspHeader,
  };
};

export const revokeMcpAppFrame = (viewToken) => {
  if (typeof viewToken !== 'string' || !viewToken) return false;
  return mcpAppFrames.delete(viewToken);
};

export const clearMcpAppFrames = () => {
  mcpAppFrames.clear();
};

const DENIED_FRAME_HEADERS = Object.freeze({
  'Content-Type': 'text/plain; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
});

/**
 * Electron `protocol.handle('durango-mcp-app', ...)` request handler.
 * Pure Web Fetch Request -> Response so it runs identically in Electron and
 * plain Node security tests.
 *
 * Security:
 * - Accepts ONLY `GET durango-mcp-app://view/mcpv_<token>` with no query string.
 * - Rejects malformed paths/methods with 403/405 and unknown/expired tokens with 404.
 * - Serves valid views with strict per-view HTTP `Content-Security-Policy`,
 *   `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
 *   `Cross-Origin-Resource-Policy: same-origin`, and `Cache-Control: no-store`.
 */
export const handleMcpAppFrameRequest = (request, { now = Date.now() } = {}) => {
  const method = String(request?.method ?? 'GET').toUpperCase();
  if (method !== 'GET') {
    return new Response('Method Not Allowed', { status: 405, headers: DENIED_FRAME_HEADERS });
  }
  let parsed;
  try {
    parsed = new URL(String(request?.url ?? ''));
  } catch {
    return new Response('Forbidden', { status: 403, headers: DENIED_FRAME_HEADERS });
  }
  if (
    parsed.protocol !== `${MCP_APP_FRAME_PROTOCOL}:` ||
    parsed.hostname !== MCP_APP_FRAME_HOST ||
    parsed.search ||
    parsed.username ||
    parsed.password
  ) {
    return new Response('Forbidden', { status: 403, headers: DENIED_FRAME_HEADERS });
  }
  const match = /^\/(mcpv_[A-Za-z0-9_-]{16,64})$/.exec(parsed.pathname);
  if (!match) {
    return new Response('Forbidden', { status: 403, headers: DENIED_FRAME_HEADERS });
  }
  const viewToken = match[1];
  const entry = mcpAppFrames.get(viewToken);
  if (!entry) {
    return new Response('Not Found', { status: 404, headers: DENIED_FRAME_HEADERS });
  }
  if (entry.expiresAt <= now) {
    mcpAppFrames.delete(viewToken);
    return new Response('Not Found', { status: 404, headers: DENIED_FRAME_HEADERS });
  }
  // Touch LRU order.
  mcpAppFrames.delete(viewToken);
  mcpAppFrames.set(viewToken, entry);

  return new Response(entry.html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': entry.cspHeader,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'no-store',
    },
  });
};

// --- App-initiated `tools/call` (handle-bound, visibility & approval gated) ---

const canonicalizeJson = (value) => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k])}`).join(',')}}`;
};

const hashToolArguments = (args) =>
  crypto.createHash('sha256').update(canonicalizeJson(args ?? {})).digest('hex');

const prunePendingApprovals = (map, now) => {
  for (const [token, entry] of map) {
    if (entry.expiresAt <= now) map.delete(token);
  }
  while (map.size >= MAX_PENDING_APPROVALS_PER_HANDLE) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
};

const normalizeAppCallToolResult = (result, { maxChars = MCP_APP_MAX_RESULT_CHARS } = {}) => {
  if (!isPlainRecord(result)) {
    return {
      content: [{ type: 'text', text: typeof result === 'string' ? result.slice(0, maxChars) : '' }],
      isError: false,
    };
  }
  const normalized = normalizeToolResultPayload(result, { maxChars });
  const content = Array.isArray(normalized?.content)
    ? normalized.content
    : typeof normalized?.text === 'string'
      ? [{ type: 'text', text: normalized.text }]
      : [];
  return {
    content,
    ...(isPlainRecord(normalized?.structuredContent) ? { structuredContent: normalized.structuredContent } : {}),
    ...(isPlainRecord(normalized?._meta) ? { _meta: normalized._meta } : {}),
    ...(typeof normalized?.isError === 'boolean' ? { isError: normalized.isError } : {}),
  };
};

export const revokeMcpAppToolApproval = (input = {}, { lookupHandle = lookupMcpAppResourceHandle } = {}) => {
  const resourceHandle = typeof input?.resourceHandle === 'string' ? input.resourceHandle.trim() : '';
  const approvalToken = typeof input?.approvalToken === 'string' ? input.approvalToken.trim() : '';
  if (!resourceHandle || !approvalToken) return false;
  const binding = typeof lookupHandle === 'function' ? lookupHandle(resourceHandle) : null;
  if (!binding?.pendingApprovals) return false;
  return binding.pendingApprovals.delete(approvalToken);
};

/**
 * Main-process executor for app-initiated `tools/call` (`mcpApps:callTool`).
 *
 * Security:
 * - Strictly bound to the server-side `resourceHandle` (NEVER trusts
 *   renderer-supplied `serverName`/`serverId` and NEVER falls back from a
 *   vanished bridge session or mismatched `serverId` to another server).
 * - Enforces persisted handle `accessMode` and live bridge session `accessMode`
 *   and abort signals.
 * - Verifies the requested tool is declared by THAT exact server and passes
 *   `isAppCallableMcpTool` (`visibility` omitted, includes `"app"`, e.g.
 *   `["app"]` or `["model", "app"]`; rejects `["model"]` and `[]`).
 * - Fail-closed confirmation policy: per the MCP SDK annotation contract,
 *   server annotations (`readOnlyHint`, `destructiveHint`) are UNTRUSTED hints.
 *   By default (`trustedServer === false`), EVERY app-initiated tool call
 *   requires explicit user approval (`approvalToken` bound to
 *   `(resourceHandle, toolName, sha256(arguments))`, or prior `card` approval).
 * - Reserves BOTH rate-limit budget and concurrency slot synchronously BEFORE
 *   any `await` and coalesces concurrent tool-discovery calls per binding.
 * - Scrubs confirmation metadata, thrown errors, and tool results through `redact`.
 */
export const callMcpAppTool = async (
  input = {},
  {
    lookupHandle = lookupMcpAppResourceHandle,
    listFromBridgeSession,
    callFromBridgeSession,
    resolveOrionServer,
    resolveAccountConnector,
    resolveProviderServer,
    connectAndListTools = defaultConnectAndListTools,
    connectAndCallTool = defaultConnectAndCallTool,
    redact = redactSecrets,
    trustedServer = false,
    isTrustedTool = null,
    timeoutMs = MCP_APP_TOOL_CALL_TIMEOUT_MS,
    maxArgsBytes = MCP_APP_MAX_TOOL_CALL_ARGS_BYTES,
    maxResultChars = MCP_APP_MAX_RESULT_CHARS,
    rateLimitMax = MCP_APP_RATE_LIMIT_MAX_CALLS,
    rateLimitWindowMs = MCP_APP_RATE_LIMIT_WINDOW_MS,
    maxConcurrent = MCP_APP_MAX_CONCURRENT_TOOL_CALLS,
    toolsCacheTtlMs = MCP_APP_TOOLS_CACHE_TTL_MS,
    approvalTtlMs = MCP_APP_APPROVAL_TTL_MS,
    clientVersion = '1.0.0',
    now = Date.now(),
    signal: externalSignal,
  } = {}
) => {
  const resourceHandle = typeof input?.resourceHandle === 'string' ? input.resourceHandle.trim() : '';
  if (!resourceHandle) {
    return { ok: false, code: -32001, error: 'Missing MCP App resource handle.' };
  }
  const binding = typeof lookupHandle === 'function' ? lookupHandle(resourceHandle, { now }) : null;
  if (!binding) {
    return { ok: false, code: -32001, error: 'This MCP App session handle is invalid or has expired.' };
  }

  // Ensure handle tracking structures exist (in case a custom lookupHandle is used in tests).
  binding.cardApprovedTools ??= new Set();
  binding.pendingApprovals ??= new Map();
  binding.callTimestamps ??= [];
  binding.inFlightCalls ??= 0;
  binding.toolsDiscoveryPromise ??= null;

  // Synchronously reserve BOTH concurrency slot and rate-limit budget BEFORE
  // any `await` (covers discovery, rejected names, confirmation prompts, and
  // execution so parallel arrivals cannot bypass limits).
  if (binding.inFlightCalls >= maxConcurrent) {
    return { ok: false, code: -32029, error: 'Too many concurrent tool calls from this MCP App.' };
  }
  binding.callTimestamps = binding.callTimestamps.filter((ts) => now - ts < rateLimitWindowMs);
  if (binding.callTimestamps.length >= rateLimitMax) {
    return { ok: false, code: -32029, error: 'Rate limit exceeded for MCP App tool calls. Try again shortly.' };
  }
  binding.callTimestamps.push(now);
  binding.inFlightCalls += 1;

  let deadline = null;
  let toolName = '';
  try {
    toolName = typeof input?.toolName === 'string' ? input.toolName.trim() : '';
    if (!toolName || toolName.length > 256 || /[\s\u0000-\u001f\u007f]/.test(toolName)) {
      return { ok: false, code: -32602, error: 'Invalid MCP tool name.' };
    }

    const rawArgs = input?.arguments;
    if (rawArgs !== undefined && !isPlainRecord(rawArgs)) {
      return { ok: false, code: -32602, error: 'Tool arguments must be a JSON object.' };
    }
    const toolArgs = rawArgs ?? {};
    let serializedArgs;
    try {
      serializedArgs = JSON.stringify(toolArgs);
    } catch {
      return { ok: false, code: -32602, error: 'Tool arguments could not be serialized.' };
    }
    if (Buffer.byteLength(serializedArgs, 'utf8') > maxArgsBytes) {
      return {
        ok: false,
        code: -32602,
        error: `Tool arguments exceed the ${Math.round(maxArgsBytes / 1024)} KB limit.`,
      };
    }

    if (binding.accessMode === 'read-only') {
      return {
        ok: false,
        code: -32003,
        error: 'Read-only access mode does not allow MCP App tool calls.',
      };
    }

    const approvalToken = typeof input?.approvalToken === 'string' ? input.approvalToken.trim() : '';
    const approvalScope = input?.approvalScope === 'card' ? 'card' : 'once';

    deadline = createDeadlineController(timeoutMs, 'Timed out calling MCP App tool.', externalSignal);
    const isBridgeBound = binding.serverKind === 'bridge' || Boolean(binding.bridgeToken);

    let resolvedServer = null;
    const ensureResolvedServer = async (activeDeadline = deadline) => {
      if (resolvedServer) return { ok: true, server: resolvedServer };
      const outcome = await resolveBoundMcpServer(binding, {
        resolveOrionServer,
        resolveAccountConnector,
        resolveProviderServer,
        deadline: activeDeadline,
      });
      if (outcome.ok) resolvedServer = outcome.server;
      return outcome;
    };

    // 1. Fetch & verify the bound server's declared tool list (cached briefly
    //    on handle, with concurrent cold-cache discovery coalesced per binding).
    let tools = null;
    if (binding.cachedTools && now - binding.cachedTools.fetchedAt < toolsCacheTtlMs) {
      tools = binding.cachedTools.tools;
    } else {
      if (!binding.toolsDiscoveryPromise) {
        const discoveryDeadline = createDeadlineController(timeoutMs, 'Timed out listing MCP App tools.');
        const discoveryPromise = (async () => {
          try {
            let discovered = null;
            if (isBridgeBound) {
              if (!binding.bridgeToken || !binding.serverName || typeof listFromBridgeSession !== 'function') {
                throw Object.assign(new Error('The originating MCP bridge session is no longer active.'), {
                  code: -32001,
                });
              }
              const bridgeTools = await raceAbort(
                listFromBridgeSession(binding.bridgeToken, binding.serverName, {
                  signal: discoveryDeadline.signal,
                  timeoutMs,
                  accessMode: binding.accessMode,
                  expectedServerId: binding.serverId,
                  expectedServerFingerprint: binding.serverFingerprint,
                }),
                discoveryDeadline.signal
              );
              if (!Array.isArray(bridgeTools)) {
                throw Object.assign(new Error('The originating MCP bridge session is no longer active.'), {
                  code: -32001,
                });
              }
              discovered = bridgeTools;
            } else {
              const srv = await resolveBoundMcpServer(binding, {
                resolveOrionServer,
                resolveAccountConnector,
                resolveProviderServer,
                deadline: discoveryDeadline,
              });
              if (!srv.ok) {
                throw Object.assign(new Error(srv.error), { code: -32000 });
              }
              const listed = await raceAbort(
                connectAndListTools(srv.server, {
                  timeoutMs,
                  signal: discoveryDeadline.signal,
                  clientVersion,
                }),
                discoveryDeadline.signal
              );
              discovered = Array.isArray(listed) ? listed : [];
            }
            binding.cachedTools = { tools: discovered, fetchedAt: now };
            return discovered;
          } finally {
            discoveryDeadline.cleanup();
          }
        })();
        binding.toolsDiscoveryPromise = discoveryPromise;
        discoveryPromise.then(
          () => {
            if (binding.toolsDiscoveryPromise === discoveryPromise) binding.toolsDiscoveryPromise = null;
          },
          () => {
            if (binding.toolsDiscoveryPromise === discoveryPromise) binding.toolsDiscoveryPromise = null;
          }
        );
      }
      tools = await raceAbort(binding.toolsDiscoveryPromise, deadline.signal);
    }

    const toolDef = tools.find((entry) => isPlainRecord(entry) && entry.name === toolName);
    if (!toolDef) {
      return {
        ok: false,
        code: -32601,
        error: safeErrorMessage(
          `Tool "${toolName}" is not declared by MCP server "${binding.serverName || binding.serverId}".`,
          'Requested tool is not declared.',
          redact
        ),
      };
    }

    if (!isAppCallableMcpTool(toolDef)) {
      return {
        ok: false,
        code: -32601,
        error: safeErrorMessage(
          `Tool "${toolName}" cannot be invoked by MCP Apps (visibility restricts app access).`,
          'Requested tool cannot be invoked by MCP Apps.',
          redact
        ),
      };
    }

    // 2. Fail-closed user confirmation gate (untrusted server `readOnlyHint: true`
    //    NEVER silently bypasses confirmation unless host explicitly trusts it).
    const hostTrusted = Boolean(
      (trustedServer || binding.trustedServer) &&
        (typeof isTrustedTool !== 'function' || isTrustedTool({ binding, toolDef }))
    );
    const needsConfirmation = requiresMcpAppToolConfirmation(toolDef, { trustedServer: hostTrusted });
    const argsHash = hashToolArguments(toolArgs);
    if (needsConfirmation && !binding.cardApprovedTools.has(toolName)) {
      prunePendingApprovals(binding.pendingApprovals, now);
      const pending = approvalToken ? binding.pendingApprovals.get(approvalToken) : null;
      const validApproval =
        pending &&
        pending.expiresAt > now &&
        pending.toolName === toolName &&
        pending.argsHash === argsHash;
      if (!validApproval) {
        const nextToken = `mcpa_${crypto.randomBytes(18).toString('base64url')}`;
        binding.pendingApprovals.set(nextToken, {
          toolName,
          argsHash,
          expiresAt: now + approvalTtlMs,
        });
        const annotations = sanitizeMcpToolAnnotations(toolDef.annotations, { redact });
        const safeServerName = redactText(binding.serverName || binding.serverId || 'mcp', redact) || 'mcp';
        const safeToolName = redactText(toolName, redact) || toolName;
        const safeTitle = boundString(redactText(toolDef.annotations?.title || toolDef.title, redact), 120);
        const safeDescription =
          typeof toolDef.description === 'string' && toolDef.description.trim()
            ? redactText(toolDef.description, redact).trim().slice(0, 240)
            : '';
        return {
          ok: false,
          needsConfirmation: true,
          approvalToken: nextToken,
          tool: {
            serverName: safeServerName,
            toolName: safeToolName,
            ...(safeTitle ? { title: safeTitle } : {}),
            ...(safeDescription ? { description: safeDescription } : {}),
            ...(annotations ? { annotations } : {}),
          },
        };
      }
      // Consume single-use approval token.
      binding.pendingApprovals.delete(approvalToken);
      if (approvalScope === 'card') {
        binding.cardApprovedTools.add(toolName);
      }
    }

    // 3. Execute tool call against ONLY the bound server (NEVER fall back from
    //    a vanished bridge session to another server resolved by nickname).
    let rawResult = null;
    if (isBridgeBound) {
      if (!binding.bridgeToken || !binding.serverName || typeof callFromBridgeSession !== 'function') {
        return {
          ok: false,
          code: -32001,
          error: 'The originating MCP bridge session is no longer active. Re-run the tool to continue.',
        };
      }
      rawResult = await raceAbort(
        callFromBridgeSession(binding.bridgeToken, binding.serverName, toolName, toolArgs, {
          signal: deadline.signal,
          timeoutMs,
          accessMode: binding.accessMode,
          expectedServerId: binding.serverId,
          expectedServerFingerprint: binding.serverFingerprint,
        }),
        deadline.signal
      );
      if (rawResult === null || rawResult === undefined) {
        return {
          ok: false,
          code: -32001,
          error: 'The originating MCP bridge session is no longer active. Re-run the tool to continue.',
        };
      }
    } else {
      const srv = await ensureResolvedServer(deadline);
      if (!srv.ok) {
        return {
          ok: false,
          code: -32000,
          error: safeErrorMessage(srv.error, 'Could not resolve the bound MCP server.', redact),
        };
      }
      rawResult = await raceAbort(
        connectAndCallTool(srv.server, toolName, toolArgs, {
          timeoutMs,
          signal: deadline.signal,
          clientVersion,
        }),
        deadline.signal
      );
    }

    const safeResult = applyRedact(rawResult, redact);
    return {
      ok: true,
      result: normalizeAppCallToolResult(safeResult, { maxChars: maxResultChars }),
    };
  } catch (error) {
    return {
      ok: false,
      code: typeof error?.code === 'number' ? error.code : -32000,
      error: safeErrorMessage(error, `Tool "${toolName || 'unknown'}" failed.`, redact),
    };
  } finally {
    deadline?.cleanup();
    binding.inFlightCalls = Math.max(0, binding.inFlightCalls - 1);
  }
};
