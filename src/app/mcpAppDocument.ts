/**
 * Sandboxed MCP Apps v2 (SEP-1865 / io.modelcontextprotocol/ui): pure,
 * DOM-free helpers for McpAppVisual.tsx and unit tests.
 *
 * Security invariants:
 * - Rendered in `<iframe sandbox="allow-scripts">` (NEVER `allow-same-origin`,
 *   `allow-top-navigation`, `allow-popups`, or `allow-forms`). Both inline
 *   `srcDoc` and isolated `durango-mcp-app://view/<token>` frames run with an
 *   opaque `null` origin and cannot touch Electron's preload, renderer DOM,
 *   cookies, or storage.
 * - Inline zero-network apps render via `srcDoc` with a strict `<meta>` CSP as
 *   the very first element in `<head>`. Apps declaring external HTTPS origins
 *   in `_meta.ui.csp` load from the isolated `durango-mcp-app://` protocol
 *   origin with an exact HTTP `Content-Security-Policy` response header built
 *   by the main process from verified resource metadata — never loosening
 *   Durango Code's main renderer CSP.
 * - Main-process `guardVisualFrames` (visual-tools.js) refuses any navigation
 *   of an `about:srcdoc` or `durango-mcp-app://` subframe before the request starts.
 * - Host postMessage handler verifies `event.source === iframe.contentWindow`,
 *   opaque `event.origin === 'null'`, and per-instance `channelToken` on all
 *   internal bootstrap messages (`channelToken` disambiguates sibling frames
 *   and reload lifecycles alongside `event.source`; bootstrap messages remain
 *   untrusted UI hints). `ui/open-link` URLs are restricted to `http:` /
 *   `https:` with explicit confirmation, `ui/message` requires user review,
 *   and `tools/call` is strictly handle-bound and confirmation-gated in the
 *   main process.
 */

import type { McpAppCsp, McpAppToolResult } from '../store';
import {
  buildMcpAppCsp as buildMcpAppCspRaw,
  buildMcpAppDocumentHtml,
  buildMcpAppStyleVariables as buildMcpAppStyleVariablesRaw,
  hasExternalMcpAppCsp as hasExternalMcpAppCspRaw,
  MCP_APP_FRAME_PROTOCOL,
  MCP_APP_INTERNAL_SOURCE,
  MCP_APP_MAX_ERROR_CHARS,
  normalizeMcpAppHtml as normalizeMcpAppHtmlRaw,
  sanitizeCspDomain as sanitizeCspDomainRaw,
  sanitizeMcpAppCsp as sanitizeMcpAppCspRaw,
  sanitizeMcpAppThemeVars,
} from '../mcp-app-csp.js';

export { MCP_APP_FRAME_PROTOCOL, MCP_APP_INTERNAL_SOURCE, MCP_APP_MAX_ERROR_CHARS };

export const MCP_APP_SANDBOX = 'allow-scripts';
export const MCP_APP_PROTOCOL_VERSION = '2026-01-26';

export type McpAppDisplayMode = 'inline' | 'pip' | 'fullscreen';
export const MCP_APP_AVAILABLE_DISPLAY_MODES: readonly McpAppDisplayMode[] = ['inline', 'pip', 'fullscreen'];

export const MCP_APP_MIN_HEIGHT = 80;
export const MCP_APP_MAX_HEIGHT = 720;
export const MCP_APP_DEFAULT_HEIGHT = 280;
export const MCP_APP_MAX_MESSAGE_CHARS = 4000;
export const MCP_APP_MAX_TOOL_NAME_CHARS = 256;

export function sanitizeCspDomain(
  entry: unknown,
  options?: { allowWebSocket?: boolean }
): string | null {
  return sanitizeCspDomainRaw(entry, options);
}

export function sanitizeMcpAppCsp(raw: unknown): McpAppCsp | undefined {
  return sanitizeMcpAppCspRaw(raw) as McpAppCsp | undefined;
}

export function hasExternalMcpAppCsp(csp?: McpAppCsp | null): boolean {
  return hasExternalMcpAppCspRaw(csp);
}

export function buildMcpAppCsp(csp?: McpAppCsp | null): string {
  return buildMcpAppCspRaw(csp);
}

export function normalizeMcpAppHtml(
  html: string,
  options?: { allowExternalLinks?: boolean; allowBase?: boolean }
): string {
  return normalizeMcpAppHtmlRaw(html, options);
}

export function buildMcpAppStyleVariables(
  themeVars: Record<string, string>,
  appearance: 'dark' | 'light' = 'dark'
): Record<string, string> {
  return buildMcpAppStyleVariablesRaw(themeVars, appearance);
}

export function generateMcpAppChannelToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(18);
    crypto.getRandomValues(bytes);
    let out = 'mcpt_';
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    for (let i = 0; i < bytes.length; i += 1) {
      out += alphabet[bytes[i] & 63];
    }
    return out;
  }
  return `mcpt_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

/**
 * Both `srcDoc` and `durango-mcp-app://` frames with `sandbox="allow-scripts"`
 * (WITHOUT `allow-same-origin`) execute in an opaque origin that serializes
 * to `'null'`. Rejecting any non-opaque origin ensures an unsandboxed frame
 * can never talk to the host bridge.
 */
export function isAllowedMcpAppMessageOrigin(origin: unknown): boolean {
  return origin === 'null';
}

/**
 * Build the complete `srcdoc` HTML string for an MCP App iframe.
 * Places the strict CSP `<meta>` first inside `<head>` before any app byte.
 */
export function buildMcpAppDocument(
  html: string,
  {
    themeVars = {},
    appearance = 'dark',
    csp = null,
    channelToken = '',
  }: {
    themeVars?: Record<string, string>;
    appearance?: 'dark' | 'light';
    csp?: McpAppCsp | null;
    channelToken?: string;
  } = {}
): string {
  return buildMcpAppDocumentHtml(html, {
    themeVars,
    appearance,
    csp,
    channelToken,
    includeMetaCsp: true,
  });
}

// --- Height clamping & URL validation ----------------------------------------

export function clampMcpAppHeight(height: number): number {
  if (typeof height !== 'number' || !Number.isFinite(height)) return MCP_APP_DEFAULT_HEIGHT;
  return Math.min(MCP_APP_MAX_HEIGHT, Math.max(MCP_APP_MIN_HEIGHT, Math.ceil(height)));
}

export function validateMcpAppExternalUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

// --- SEP-1865 JSON-RPC 2.0 Host Bridge ---------------------------------------

export type JsonRpcId = string | number;

const isRpcId = (value: unknown): value is JsonRpcId =>
  (typeof value === 'string' && value.length > 0) || (typeof value === 'number' && Number.isFinite(value));

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isDisplayMode = (value: unknown): value is McpAppDisplayMode =>
  value === 'inline' || value === 'pip' || value === 'fullscreen';

export type ParsedMcpAppMessage =
  | { kind: 'initialize'; id: JsonRpcId; protocolVersion?: string; appInfo?: { name?: string; version?: string } }
  | { kind: 'initialized' }
  | { kind: 'size-changed'; height: number; width?: number }
  | { kind: 'request-display-mode'; id?: JsonRpcId; mode: McpAppDisplayMode }
  | { kind: 'invalid-display-mode'; id?: JsonRpcId }
  | { kind: 'open-link'; id?: JsonRpcId; url: string }
  | { kind: 'invalid-open-link'; id?: JsonRpcId }
  | { kind: 'message'; id?: JsonRpcId; text: string }
  | { kind: 'invalid-message'; id?: JsonRpcId }
  | { kind: 'tool-call'; id: JsonRpcId; name: string; arguments: Record<string, unknown> }
  | { kind: 'invalid-tool-call'; id?: JsonRpcId }
  | { kind: 'unsupported'; id: JsonRpcId; method: string }
  | { kind: 'internal-auto-resize'; height: number }
  | { kind: 'internal-error'; message: string }
  | { kind: 'internal-escape' };

const extractMessageText = (params: Record<string, unknown>): string | null => {
  if (params.role !== undefined && params.role !== 'user') return null;
  const content = params.content;
  if (typeof params.text === 'string' && params.text.trim()) {
    return params.text.trim().slice(0, MCP_APP_MAX_MESSAGE_CHARS);
  }
  if (isPlainObject(content) && content.type === 'text' && typeof content.text === 'string') {
    const text = content.text.trim().slice(0, MCP_APP_MAX_MESSAGE_CHARS);
    return text || null;
  }
  if (Array.isArray(content)) {
    const parts = content
      .filter((block): block is Record<string, unknown> => isPlainObject(block) && block.type === 'text' && typeof block.text === 'string')
      .map((block) => String(block.text).trim())
      .filter(Boolean);
    const joined = parts.join('\n').trim().slice(0, MCP_APP_MAX_MESSAGE_CHARS);
    return joined || null;
  }
  return null;
};

/**
 * Parse and validate an incoming `MessageEvent.data` from an MCP App iframe.
 * Caller MUST verify `event.source === iframe.contentWindow` and
 * `isAllowedMcpAppMessageOrigin(event.origin)` first!
 */
export function parseMcpAppRpcMessage(
  data: unknown,
  { expectedChannelToken }: { expectedChannelToken?: string } = {}
): ParsedMcpAppMessage | null {
  if (!isPlainObject(data)) return null;

  // Internal bootstrap messages (auto-resize, script error, Escape key).
  if (data.source === MCP_APP_INTERNAL_SOURCE) {
    if (expectedChannelToken && data.channelToken !== expectedChannelToken) return null;
    if (data.type === 'auto-resize' && typeof data.height === 'number' && Number.isFinite(data.height) && data.height > 0) {
      return { kind: 'internal-auto-resize', height: data.height };
    }
    if (data.type === 'error' && typeof data.message === 'string') {
      const message = data.message.replace(/\s+/g, ' ').trim().slice(0, MCP_APP_MAX_ERROR_CHARS);
      return message ? { kind: 'internal-error', message } : null;
    }
    if (data.type === 'escape') return { kind: 'internal-escape' };
    return null;
  }

  // SEP-1865 JSON-RPC 2.0 messages.
  if (data.jsonrpc !== '2.0' || typeof data.method !== 'string') return null;
  const method = data.method;
  const id = isRpcId(data.id) ? data.id : undefined;
  const params = isPlainObject(data.params) ? data.params : {};

  switch (method) {
    case 'ui/initialize': {
      if (id === undefined) return null;
      const appInfo = isPlainObject(params.appInfo)
        ? {
            ...(typeof params.appInfo.name === 'string' ? { name: params.appInfo.name.slice(0, 120) } : {}),
            ...(typeof params.appInfo.version === 'string' ? { version: params.appInfo.version.slice(0, 40) } : {}),
          }
        : undefined;
      return {
        kind: 'initialize',
        id,
        ...(typeof params.protocolVersion === 'string' ? { protocolVersion: params.protocolVersion } : {}),
        ...(appInfo ? { appInfo } : {}),
      };
    }

    case 'ui/notifications/initialized':
      return { kind: 'initialized' };

    case 'ui/notifications/size-changed':
    case 'ui/size-change': {
      const height = params.height;
      if (typeof height !== 'number' || !Number.isFinite(height) || height < 0) return null;
      const width = typeof params.width === 'number' && Number.isFinite(params.width) && params.width > 0
        ? params.width
        : undefined;
      return { kind: 'size-changed', height, ...(width !== undefined ? { width } : {}) };
    }

    case 'ui/request-display-mode': {
      if (!isDisplayMode(params.mode)) return { kind: 'invalid-display-mode', id };
      return { kind: 'request-display-mode', id, mode: params.mode };
    }

    case 'ui/open-link': {
      const safeUrl = validateMcpAppExternalUrl(params.url);
      if (!safeUrl) return { kind: 'invalid-open-link', id };
      return { kind: 'open-link', id, url: safeUrl };
    }

    case 'ui/message': {
      const text = extractMessageText(params);
      if (!text) return { kind: 'invalid-message', id };
      return { kind: 'message', id, text };
    }

    case 'tools/call': {
      if (id === undefined) return { kind: 'invalid-tool-call', id };
      const name = typeof params.name === 'string' ? params.name.trim() : '';
      if (!name || name.length > MCP_APP_MAX_TOOL_NAME_CHARS || /[\s\u0000-\u001f\u007f]/.test(name)) {
        return { kind: 'invalid-tool-call', id };
      }
      if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
        return { kind: 'invalid-tool-call', id };
      }
      return {
        kind: 'tool-call',
        id,
        name,
        arguments: isPlainObject(params.arguments) ? params.arguments : {},
      };
    }

    default:
      return id !== undefined ? { kind: 'unsupported', id, method } : null;
  }
}

export function buildMcpAppRpcResult(id: JsonRpcId, result: Record<string, unknown> = {}) {
  return { jsonrpc: '2.0' as const, id, result };
}

export function buildMcpAppRpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: '2.0' as const, id, error: { code, message } };
}

export function buildMcpAppInitializeResponse(
  id: JsonRpcId,
  {
    theme = 'dark',
    styles = {},
    containerDimensions = { maxHeight: MCP_APP_MAX_HEIGHT },
    protocolVersion = MCP_APP_PROTOCOL_VERSION,
    displayMode = 'inline',
  }: {
    theme?: 'dark' | 'light';
    styles?: Record<string, string>;
    containerDimensions?: { width?: number; maxWidth?: number; height?: number; maxHeight?: number };
    protocolVersion?: string;
    displayMode?: McpAppDisplayMode;
  } = {}
) {
  return buildMcpAppRpcResult(id, {
    protocolVersion,
    hostInfo: {
      name: 'Durango Code',
      version: '1.0.0',
    },
    hostCapabilities: {
      openLinks: {},
      message: { text: {} },
      serverTools: {},
    },
    hostContext: {
      theme,
      displayMode,
      availableDisplayModes: [...MCP_APP_AVAILABLE_DISPLAY_MODES],
      containerDimensions,
      styles: {
        variables: sanitizeMcpAppThemeVars(styles),
      },
    },
  });
}

export function buildMcpAppToolInputNotification(toolInput?: Record<string, unknown>) {
  return {
    jsonrpc: '2.0' as const,
    method: 'ui/notifications/tool-input' as const,
    params: {
      arguments: toolInput ?? {},
    },
  };
}

export function buildMcpAppToolResultNotification(toolResult: McpAppToolResult) {
  const content = Array.isArray(toolResult.content)
    ? toolResult.content
    : typeof toolResult.text === 'string'
      ? [{ type: 'text', text: toolResult.text }]
      : [];
  return {
    jsonrpc: '2.0' as const,
    method: 'ui/notifications/tool-result' as const,
    params: {
      content,
      ...(toolResult.structuredContent ? { structuredContent: toolResult.structuredContent } : {}),
      ...(toolResult._meta ? { _meta: toolResult._meta } : {}),
      ...(toolResult.isError !== undefined ? { isError: toolResult.isError } : {}),
    },
  };
}

export function buildMcpAppHostContextChangedNotification({
  theme,
  styles,
  containerDimensions,
  displayMode,
}: {
  theme?: 'dark' | 'light';
  styles?: Record<string, string>;
  containerDimensions?: { width?: number; maxWidth?: number; height?: number; maxHeight?: number };
  displayMode?: McpAppDisplayMode;
}) {
  return {
    jsonrpc: '2.0' as const,
    method: 'ui/notifications/host-context-changed' as const,
    params: {
      ...(theme ? { theme } : {}),
      ...(displayMode ? { displayMode } : {}),
      ...(containerDimensions ? { containerDimensions } : {}),
      ...(styles ? { styles: { variables: sanitizeMcpAppThemeVars(styles) } } : {}),
    },
  };
}

export function buildMcpAppThemeUpdateMessage(
  channelToken: string,
  appearance: 'dark' | 'light',
  variables: Record<string, string>
) {
  return {
    source: MCP_APP_INTERNAL_SOURCE,
    channelToken,
    type: 'host-theme-update' as const,
    appearance,
    variables: sanitizeMcpAppThemeVars(variables),
  };
}
