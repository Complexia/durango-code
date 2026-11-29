/**
 * Sandboxed inline MCP Apps (SEP-1865 / io.modelcontextprotocol/ui): pure,
 * DOM-free helpers for McpAppVisual.tsx and unit tests.
 *
 * Security invariants:
 * - Rendered in `<iframe sandbox="allow-scripts" srcDoc=…>` (NEVER
 *   `allow-same-origin`, `allow-top-navigation`, `allow-popups`, or `allow-forms`).
 *   The iframe has an opaque `null` origin and cannot touch Electron's preload,
 *   renderer DOM, cookies, or storage.
 * - `buildMcpAppDocument` puts a strict `<meta http-equiv="Content-Security-Policy">`
 *   as the very first element in `<head>`, before any app-authored byte. By
 *   default all network & framing are denied (`default-src 'none'; connect-src 'none';
 *   frame-src 'none'`). Only strictly validated origins from `_meta.ui.csp` are
 *   added to their respective directives. `object-src 'none'`, `base-uri 'none'`,
 *   and `form-action 'none'` are ALWAYS enforced and cannot be loosened.
 *   Note: because the frame renders as an `about:srcdoc` child of the main
 *   window, external network origins declared in `_meta.ui.csp` remain
 *   additionally bounded by Electron's renderer CSP (`src/renderer-csp.js`),
 *   which is intentionally never weakened.
 * - Main-process `guardVisualFrames` (visual-tools.js) refuses any navigation
 *   of an `about:srcdoc` subframe before the request starts.
 * - Host postMessage handler verifies `event.source === iframe.contentWindow`,
 *   validates `ui/open-link` URLs to `http:` / `https:` only, requires explicit
 *   user confirmation for links and `ui/message`, and NEVER executes arbitrary
 *   tool calls (`tools/call`).
 */

import type { McpAppCsp, McpAppToolResult } from '../store';
import { sanitizeThemeVars } from './visualDocument';

export const MCP_APP_SANDBOX = 'allow-scripts';
export const MCP_APP_PROTOCOL_VERSION = '2026-01-26';
export const MCP_APP_INTERNAL_SOURCE = 'durango-mcp-app-bootstrap';

export const MCP_APP_MIN_HEIGHT = 80;
export const MCP_APP_MAX_HEIGHT = 720;
export const MCP_APP_DEFAULT_HEIGHT = 280;
export const MCP_APP_MAX_ERROR_CHARS = 300;
export const MCP_APP_MAX_MESSAGE_CHARS = 4000;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Validate a single CSP domain/origin entry from `_meta.ui.csp`.
 * Allows `https://host[:port]` (and `https://*.domain.tld[:port]` subdomain
 * wildcards), loopback `http://localhost[:port]` / `http://127.0.0.1[:port]`,
 * and `wss://` (or loopback `ws://`) when `allowWebSocket` is true.
 * Rejects CSP syntax characters, bare wildcards, `data:`, `file:`, `javascript:`,
 * `'unsafe-eval'`, `'self'`, etc.
 */
export function sanitizeCspDomain(
  entry: unknown,
  { allowWebSocket = false }: { allowWebSocket?: boolean } = {}
): string | null {
  if (typeof entry !== 'string') return null;
  const trimmed = entry.trim();
  if (!trimmed || trimmed.length > 253) return null;
  if (/[\s;,'"<>\u0000-\u001f\u007f\\]/.test(trimmed)) return null;

  const wildcardMatch = /^(https?|wss?):\/\/\*\.([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::(\d{1,5}))?$/i.exec(trimmed);
  if (wildcardMatch) {
    const scheme = wildcardMatch[1].toLowerCase();
    const host = wildcardMatch[2].toLowerCase();
    const port = wildcardMatch[3];
    if (scheme === 'http' || scheme === 'ws') return null;
    if (scheme === 'wss' && !allowWebSocket) return null;
    if (port) {
      const portNum = Number(port);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
      return `${scheme}://*.${host}:${portNum}`;
    }
    return `${scheme}://*.${host}`;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    // Strip path/query/hash: CSP origin allowlists should never carry wildcards
    // or unexpected path tricks beyond origin.
    const scheme = parsed.protocol.slice(0, -1).toLowerCase();
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname || hostname.includes('*')) return null;
    if (!/^(?:\[[0-9a-f:]+\]|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)$/.test(hostname)) {
      return null;
    }
    if (scheme === 'https') return parsed.origin;
    if (scheme === 'http' && LOOPBACK_HOSTS.has(hostname)) return parsed.origin;
    if (allowWebSocket && scheme === 'wss') return parsed.origin;
    if (allowWebSocket && scheme === 'ws' && LOOPBACK_HOSTS.has(hostname)) return parsed.origin;
    return null;
  } catch {
    return null;
  }
}

const sanitizeDomains = (domains: unknown, options?: { allowWebSocket?: boolean }): string[] => {
  if (!Array.isArray(domains)) return [];
  const out: string[] = [];
  for (const entry of domains) {
    const clean = sanitizeCspDomain(entry, options);
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
};

/**
 * Build a strict CSP string for an MCP App iframe.
 * Denies all network and external framing by default, allows only strictly
 * validated domains from `_meta.ui.csp`, and ALWAYS locks `object-src 'none'`,
 * `base-uri 'none'`, and `form-action 'none'`.
 */
export function buildMcpAppCsp(csp?: McpAppCsp | null): string {
  const resourceDomains = sanitizeDomains(csp?.resourceDomains);
  const connectDomains = sanitizeDomains(csp?.connectDomains, { allowWebSocket: true });
  const frameDomains = sanitizeDomains(csp?.frameDomains);

  const withResources = (base: string[]) => [...base, ...resourceDomains].join(' ');

  return [
    "default-src 'none'",
    `script-src ${withResources(["'unsafe-inline'"])}`,
    `style-src ${withResources(["'unsafe-inline'"])}`,
    `img-src ${withResources(['data:', 'blob:'])}`,
    `font-src ${withResources(['data:'])}`,
    `media-src ${withResources(['data:', 'blob:'])}`,
    `connect-src ${connectDomains.length > 0 ? connectDomains.join(' ') : "'none'"}`,
    `frame-src ${frameDomains.length > 0 ? frameDomains.join(' ') : "'none'"}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

// --- HTML normalization ------------------------------------------------------

const tagPattern = (names: string) =>
  new RegExp(`<\\/?(?:${names})(?=[\\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>`, 'gi');
const DOCTYPE_PATTERN = /<!doctype(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const WRAPPER_TAGS = tagPattern('html|head');
const META_TAGS = tagPattern('meta');
const BASE_TAGS = tagPattern('base');
const LINK_TAGS = tagPattern('link');

export function normalizeMcpAppHtml(html: string, { allowExternalLinks = false } = {}): string {
  let out = html
    .replace(/^\uFEFF/, '')
    .replace(DOCTYPE_PATTERN, '')
    .replace(WRAPPER_TAGS, '')
    .replace(META_TAGS, (tag) => (/http-equiv/i.test(tag) ? '' : tag))
    .replace(BASE_TAGS, '');
  if (!allowExternalLinks) {
    out = out.replace(LINK_TAGS, '');
  }
  return out.trim();
}

// --- Bootstrap script --------------------------------------------------------

/**
 * Lightweight host bootstrap injected before app code.
 * - Disables WebRTC APIs inside the sandbox.
 * - Forwards uncaught errors and CSP violations to the host UI.
 * - Auto-measures content height via ResizeObserver (used as fallback when the
 *   app does not emit explicit SEP-1865 `ui/notifications/size-changed`).
 * - Intercepts non-prevented external `<a href="https://...">` clicks and
 *   forwards them via `ui/open-link` so links never fail silently or navigate.
 */
const MCP_APP_BOOTSTRAP = `(function(){
"use strict";
var S=${JSON.stringify(MCP_APP_INTERNAL_SOURCE)},P=window.parent,sent=0,seen={};
function postInternal(m){try{m.source=S;P.postMessage(m,"*");}catch(e){}}
function report(text){text=String(text||"Script error").slice(0,${MCP_APP_MAX_ERROR_CHARS});if(seen[text]||sent>=8)return;seen[text]=1;sent++;postInternal({type:"error",message:text});}
["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel"].forEach(function(k){try{Object.defineProperty(window,k,{value:undefined,writable:false,configurable:false});}catch(e){}});
window.addEventListener("error",function(e){if(!(e instanceof ErrorEvent))return;report(e.message||"Script error");e.preventDefault();});
window.addEventListener("unhandledrejection",function(e){var r=e.reason;report("Unhandled promise rejection: "+(r&&r.message?r.message:String(r)));e.preventDefault();});
document.addEventListener("securitypolicyviolation",function(e){var u=e.blockedURI||"";report("Blocked by CSP: "+(e.effectiveDirective||e.violatedDirective||"policy")+(u&&u!=="inline"&&u!=="eval"?" "+u.slice(0,120):""));});
window.addEventListener("keydown",function(e){if(e.key!=="Escape"||e.isComposing)return;setTimeout(function(){if(!e.defaultPrevented)postInternal({type:"escape"});},0);});
document.addEventListener("click",function(e){if(e.defaultPrevented)return;var t=e.target,a=t&&t.closest?t.closest("a[href]"):null;if(!a)return;var h=a.getAttribute("href")||"";if(h.charAt(0)==="#")return;e.preventDefault();if(/^https?:\\/\\//i.test(h))P.postMessage({jsonrpc:"2.0",method:"ui/open-link",params:{url:h.slice(0,2048)}},"*");},false);
var last=-1,queued=false;
function measure(){queued=false;var b=document.body,R=document.documentElement;if(!b)return;var h=Math.ceil(Math.max(R.getBoundingClientRect().height,b.getBoundingClientRect().height,b.scrollHeight));if(h>0&&Math.abs(h-last)>1){last=h;postInternal({type:"auto-resize",height:h});}}
function schedule(){if(!queued){queued=true;requestAnimationFrame(measure);}}
function start(){schedule();if(typeof ResizeObserver==="function"){var ro=new ResizeObserver(schedule);ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}window.addEventListener("load",schedule);}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start);else start();
})();`;

const buildBaseStyle = (appearance: 'dark' | 'light') => `*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;color-scheme:${appearance};--font-sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--font-mono:ui-monospace,SFMono-Regular,Menlo,monospace}
body{margin:0;padding:12px;background:transparent;color:var(--foreground);font:13.5px/1.5 var(--font-sans);overflow-wrap:break-word}
img,svg,canvas,video{max-width:100%}
a{color:var(--primary)}
button,input,select,textarea{font:inherit;color:inherit}`;

/**
 * Map Durango Code theme tokens into SEP-1865 CSS custom property names as well
 * as Durango's visual tokens so both generic MCP Apps and Durango-styled apps
 * look crisp in dark and light themes.
 */
export function buildMcpAppStyleVariables(
  themeVars: Record<string, string>,
  appearance: 'dark' | 'light' = 'dark'
): Record<string, string> {
  const clean = sanitizeThemeVars(themeVars);
  const bg = clean['--background'] ?? (appearance === 'light' ? '#ffffff' : '#101012');
  const fg = clean['--foreground'] ?? (appearance === 'light' ? '#18181b' : '#ececef');
  const card = clean['--card'] ?? (appearance === 'light' ? '#f4f4f5' : '#1d1d21');
  const mutedFg = clean['--muted-foreground'] ?? (appearance === 'light' ? '#71717a' : '#a0a0a8');
  const border = clean['--border'] ?? (appearance === 'light' ? 'rgb(0 0 0 / 10%)' : 'rgb(255 255 255 / 8%)');
  const primary = clean['--primary'] ?? '#4d8dff';
  const radius = clean['--radius'] ?? '10px';

  return sanitizeThemeVars({
    ...clean,
    '--color-background-primary': bg,
    '--color-background-secondary': card,
    '--color-text-primary': fg,
    '--color-text-secondary': mutedFg,
    '--color-border-primary': border,
    '--color-accent-primary': primary,
    '--border-radius-md': radius,
  });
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
  }: {
    themeVars?: Record<string, string>;
    appearance?: 'dark' | 'light';
    csp?: McpAppCsp | null;
  } = {}
): string {
  const cspHeader = buildMcpAppCsp(csp);
  const allowExternalLinks = sanitizeDomains(csp?.resourceDomains).length > 0;
  const vars = buildMcpAppStyleVariables(themeVars, appearance);
  const declarations = Object.entries(vars).map(([name, value]) => `${name}:${value}`);

  return [
    '<!DOCTYPE html>',
    `<html lang="en" data-theme="${appearance}">`,
    '<head>',
    `<meta http-equiv="Content-Security-Policy" content="${cspHeader}">`,
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    '<meta http-equiv="x-dns-prefetch-control" content="off">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style>:root{${declarations.join(';')}}\n${buildBaseStyle(appearance)}</style>`,
    `<script>${MCP_APP_BOOTSTRAP}</script>`,
    '</head>',
    '<body>',
    normalizeMcpAppHtml(html, { allowExternalLinks }),
    '</body>',
    '</html>',
  ].join('\n');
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

export type ParsedMcpAppMessage =
  | { kind: 'initialize'; id: JsonRpcId; protocolVersion?: string; appInfo?: { name?: string; version?: string } }
  | { kind: 'initialized' }
  | { kind: 'size-changed'; height: number; width?: number }
  | { kind: 'open-link'; id?: JsonRpcId; url: string }
  | { kind: 'invalid-open-link'; id?: JsonRpcId }
  | { kind: 'message'; id?: JsonRpcId; text: string }
  | { kind: 'invalid-message'; id?: JsonRpcId }
  | { kind: 'forbidden-tool-call'; id?: JsonRpcId }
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
 * Caller MUST verify `event.source === iframe.contentWindow` first!
 */
export function parseMcpAppRpcMessage(data: unknown): ParsedMcpAppMessage | null {
  if (!isPlainObject(data)) return null;

  // Internal bootstrap messages (auto-resize, script error, Escape key).
  if (data.source === MCP_APP_INTERNAL_SOURCE) {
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

    // Security: NEVER allow an untrusted MCP App iframe to execute arbitrary
    // MCP tools without explicit user permission.
    case 'tools/call':
      return { kind: 'forbidden-tool-call', id };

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
    displayMode?: 'inline' | 'fullscreen';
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
    },
    hostContext: {
      theme,
      displayMode,
      availableDisplayModes: ['inline', 'fullscreen'],
      containerDimensions,
      styles: {
        variables: sanitizeThemeVars(styles),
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
  displayMode?: 'inline' | 'fullscreen';
}) {
  return {
    jsonrpc: '2.0' as const,
    method: 'ui/notifications/host-context-changed' as const,
    params: {
      ...(theme ? { theme } : {}),
      ...(displayMode ? { displayMode } : {}),
      ...(containerDimensions ? { containerDimensions } : {}),
      ...(styles ? { styles: { variables: sanitizeThemeVars(styles) } } : {}),
    },
  };
}
