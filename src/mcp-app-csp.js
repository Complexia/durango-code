// Pure, dependency-free CSP sanitizer and sandboxed document builder for
// MCP Apps (SEP-1865 / io.modelcontextprotocol/ui).
// Shared by main (`src/main/mcp-apps.js`), renderer (`src/app/mcpAppDocument.ts`),
// navigation guards (`src/main/visual-tools.js`), and plain-Node security tests.

export const MCP_APP_FRAME_PROTOCOL = 'durango-mcp-app';
export const MCP_APP_FRAME_HOST = 'view';
export const MCP_APP_INTERNAL_SOURCE = 'durango-mcp-app-bootstrap';
export const MCP_APP_MAX_ERROR_CHARS = 300;
export const MCP_APP_MAX_CSP_DOMAINS = 32;

const VAR_NAME_PATTERN = /^--[a-z][a-z0-9-]{0,40}$/;
const VAR_VALUE_PATTERN = /^[#a-zA-Z0-9\s(),.%/+-]{1,80}$/;

const isPlainRecord = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Keep only well-formed CSS custom properties with inert values (no quotes,
 * semicolons, braces, angle brackets, or CSS functions like url()).
 */
export const sanitizeMcpAppThemeVars = (vars) => {
  const out = {};
  if (!isPlainRecord(vars)) return out;
  for (const [name, raw] of Object.entries(vars)) {
    if (!VAR_NAME_PATTERN.test(name) || typeof raw !== 'string') continue;
    const value = raw.trim();
    if (VAR_VALUE_PATTERN.test(value)) out[name] = value;
  }
  return out;
};

const isBlockedIpv4 = (hostname) => {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  // Reject non-4-octet numeric hostnames (e.g. shorthand/integer IPv4 forms) fail-closed.
  if (!match) return true;
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true; // Multicast / reserved / broadcast
  return false;
};

/**
 * Hostname-level SSRF blocklist for `_meta.ui.csp` entries.
 * Blocks IPv6 literals, loopback/private/link-local/reserved IPv4 literals,
 * single-label intranet hosts, and local/internal DNS suffixes (`.localhost`,
 * `.local`, `.internal`, `.home.arpa`, `.localdomain`).
 *
 * Scope note: hostname-level validation blocks literal IP and local/intranet
 * SSRF targets without installing a custom Electron network proxy or DNS
 * interceptor; network-layer DNS rebinding is bounded by HTTPS/TLS certificate
 * validation together with Chromium Private Network Access (PNA).
 */
const isBlockedHostname = (hostname) => {
  if (!hostname || hostname.length > 253) return true;
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  if (!lower) return true;
  // Block IPv6 literals (loopback [::1], link-local [fe80::], ULA [fc00::/7], IPv4-mapped [::ffff:...]).
  if (lower.startsWith('[') || lower.includes(':')) return true;
  // Block localhost and non-public local/internal DNS suffixes.
  if (
    lower === 'localhost' ||
    lower === 'home.arpa' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.home.arpa') ||
    lower.endsWith('.localdomain')
  ) {
    return true;
  }
  // Reject single-label hostnames (intranet hosts).
  if (!lower.includes('.')) return true;
  // Block loopback/private/link-local/reserved IPv4 literals.
  if (/^\d+(?:\.\d+)*$/.test(lower)) {
    return isBlockedIpv4(lower);
  }
  return false;
};

/**
 * Strictly validate a single CSP origin entry from `_meta.ui.csp`.
 * - Enforces HTTPS-only (`https://`, and `wss://` when `allowWebSocket` is true).
 * - Supports subdomain wildcards (`https://*.cdn.example.com[:port]`) only for
 *   public multi-label domains.
 * - Rejects cleartext `http://` / `ws://`, `javascript:`, `data:`, `file:`,
 *   `blob:`, custom protocols, bare `*`, `'unsafe-eval'`, `'self'`, CRLF /
 *   control characters / CSP punctuation, credentials, and localhost / private
 *   / link-local IP SSRF targets.
 */
export const sanitizeCspDomain = (entry, { allowWebSocket = false } = {}) => {
  if (typeof entry !== 'string') return null;
  const trimmed = entry.trim();
  if (!trimmed || trimmed.length > 253) return null;
  if (/[\s;,'"<>\u0000-\u001f\u007f\\]/.test(trimmed)) return null;

  const wildcardMatch = /^(https|wss):\/\/\*\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::(\d{1,5}))?$/i.exec(
    trimmed
  );
  if (wildcardMatch) {
    const scheme = wildcardMatch[1].toLowerCase();
    const host = wildcardMatch[2].toLowerCase();
    const port = wildcardMatch[3];
    if (scheme === 'wss' && !allowWebSocket) return null;
    if (isBlockedHostname(host)) return null;
    // Wildcard base host must end in an alphabetic TLD (never `*.127.0.0.1`).
    const tld = host.slice(host.lastIndexOf('.') + 1);
    if (!/[a-z]/.test(tld)) return null;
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
    const scheme = parsed.protocol.slice(0, -1).toLowerCase();
    if (scheme !== 'https' && !(allowWebSocket && scheme === 'wss')) return null;

    const hostname = parsed.hostname.toLowerCase();
    if (!hostname || hostname.includes('*')) return null;
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(hostname)) {
      return null;
    }
    if (isBlockedHostname(hostname)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
};

const sanitizeDomains = (domains, options) => {
  if (!Array.isArray(domains)) return [];
  const out = [];
  for (const entry of domains) {
    const clean = sanitizeCspDomain(entry, options);
    if (clean && !out.includes(clean)) out.push(clean);
    if (out.length >= MCP_APP_MAX_CSP_DOMAINS) break;
  }
  return out;
};

export const sanitizeMcpAppCsp = (raw) => {
  if (!isPlainRecord(raw)) return undefined;
  const connectDomains = sanitizeDomains(raw.connectDomains, { allowWebSocket: true });
  const resourceDomains = sanitizeDomains(raw.resourceDomains);
  const frameDomains = sanitizeDomains(raw.frameDomains);
  const baseUriDomains = sanitizeDomains(raw.baseUriDomains);
  if (
    connectDomains.length === 0 &&
    resourceDomains.length === 0 &&
    frameDomains.length === 0 &&
    baseUriDomains.length === 0
  ) {
    return undefined;
  }
  return {
    ...(connectDomains.length > 0 ? { connectDomains } : {}),
    ...(resourceDomains.length > 0 ? { resourceDomains } : {}),
    ...(frameDomains.length > 0 ? { frameDomains } : {}),
    ...(baseUriDomains.length > 0 ? { baseUriDomains } : {}),
  };
};

export const hasExternalMcpAppCsp = (csp) => Boolean(sanitizeMcpAppCsp(csp));

/**
 * Build a strict Content-Security-Policy string for an MCP App iframe.
 * Denies all network and external framing by default, allows ONLY strictly
 * validated HTTPS/WSS origins from `_meta.ui.csp`, and ALWAYS locks
 * `object-src 'none'` and `form-action 'none'` (and `base-uri 'none'` unless
 * validated HTTPS `baseUriDomains` are explicitly declared).
 */
export const buildMcpAppCsp = (csp = null) => {
  const clean = sanitizeMcpAppCsp(csp);
  const resourceDomains = clean?.resourceDomains ?? [];
  const connectDomains = clean?.connectDomains ?? [];
  const frameDomains = clean?.frameDomains ?? [];
  const baseUriDomains = clean?.baseUriDomains ?? [];

  const withResources = (base) => [...base, ...resourceDomains].join(' ');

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
    `base-uri ${baseUriDomains.length > 0 ? baseUriDomains.join(' ') : "'none'"}`,
    "form-action 'none'",
  ].join('; ');
};

// --- HTML normalization & wrapped document builder ---------------------------

const tagPattern = (names) =>
  new RegExp(`<\\/?(?:${names})(?=[\\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>`, 'gi');
const DOCTYPE_PATTERN = /<!doctype(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const WRAPPER_TAGS = tagPattern('html|head');
const META_TAGS = tagPattern('meta');
const BASE_TAGS = tagPattern('base');
const LINK_TAGS = tagPattern('link');

export const normalizeMcpAppHtml = (html, { allowExternalLinks = false, allowBase = false } = {}) => {
  let out = String(html ?? '')
    .replace(/^\uFEFF/, '')
    .replace(DOCTYPE_PATTERN, '')
    .replace(WRAPPER_TAGS, '')
    .replace(META_TAGS, (tag) => (/http-equiv/i.test(tag) ? '' : tag));
  if (!allowBase) {
    out = out.replace(BASE_TAGS, '');
  }
  if (!allowExternalLinks) {
    out = out.replace(LINK_TAGS, '');
  }
  return out.trim();
};

// Note: `channelToken` disambiguates sibling frames and reload lifecycles
// alongside `event.source === iframe.contentWindow`; because app scripts share
// the iframe context with the bootstrap script, bootstrap messages are treated
// as untrusted UI hints (auto-resize, display error text, Escape key).
const buildBootstrapScript = (channelToken = '') => {
  const safeToken = typeof channelToken === 'string' ? channelToken.slice(0, 128) : '';
  return `(function(){
"use strict";
var S=${JSON.stringify(MCP_APP_INTERNAL_SOURCE)},T=${JSON.stringify(safeToken)},P=window.parent,sent=0,seen={};
function postInternal(m){try{m.source=S;if(T)m.channelToken=T;P.postMessage(m,"*");}catch(e){}}
function report(text){text=String(text||"Script error").slice(0,${MCP_APP_MAX_ERROR_CHARS});if(seen[text]||sent>=8)return;seen[text]=1;sent++;postInternal({type:"error",message:text});}
["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel"].forEach(function(k){try{Object.defineProperty(window,k,{value:undefined,writable:false,configurable:false});}catch(e){}});
window.addEventListener("error",function(e){if(!(e instanceof ErrorEvent))return;report(e.message||"Script error");e.preventDefault();});
window.addEventListener("unhandledrejection",function(e){var r=e.reason;report("Unhandled promise rejection: "+(r&&r.message?r.message:String(r)));e.preventDefault();});
document.addEventListener("securitypolicyviolation",function(e){var u=e.blockedURI||"";report("Blocked by CSP: "+(e.effectiveDirective||e.violatedDirective||"policy")+(u&&u!=="inline"&&u!=="eval"?" "+u.slice(0,120):""));});
window.addEventListener("keydown",function(e){if(e.key!=="Escape"||e.isComposing)return;setTimeout(function(){if(!e.defaultPrevented)postInternal({type:"escape"});},0);});
window.addEventListener("message",function(e){if(e.source!==P)return;var m=e.data;if(!m||typeof m!=="object"||m.source!==S)return;if(T&&m.channelToken!==T)return;if(m.type==="host-theme-update"){var root=document.documentElement;if(m.appearance==="light"||m.appearance==="dark"){root.dataset.theme=m.appearance;root.style.colorScheme=m.appearance;}if(m.variables&&typeof m.variables==="object"){Object.keys(m.variables).forEach(function(k){if(/^--[a-z][a-z0-9-]{0,40}$/.test(k)&&typeof m.variables[k]==="string"){root.style.setProperty(k,m.variables[k]);}});}}});
document.addEventListener("click",function(e){if(e.defaultPrevented)return;var t=e.target,a=t&&t.closest?t.closest("a[href]"):null;if(!a)return;var h=a.getAttribute("href")||"";if(h.charAt(0)==="#")return;e.preventDefault();if(/^https?:\\/\\//i.test(h))P.postMessage({jsonrpc:"2.0",method:"ui/open-link",params:{url:h.slice(0,2048)}},"*");},false);
var last=-1,queued=false;
function measure(){queued=false;var b=document.body,R=document.documentElement;if(!b)return;var h=Math.ceil(Math.max(R.getBoundingClientRect().height,b.getBoundingClientRect().height,b.scrollHeight));if(h>0&&Math.abs(h-last)>1){last=h;postInternal({type:"auto-resize",height:h});}}
function schedule(){if(!queued){queued=true;requestAnimationFrame(measure);}}
function start(){schedule();if(typeof ResizeObserver==="function"){var ro=new ResizeObserver(schedule);ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}window.addEventListener("load",schedule);}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start);else start();
})();`;
};

const buildBaseStyle = (appearance) => `*,*::before,*::after{box-sizing:border-box}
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
export const buildMcpAppStyleVariables = (themeVars = {}, appearance = 'dark') => {
  const clean = sanitizeMcpAppThemeVars(themeVars);
  const bg = clean['--background'] ?? (appearance === 'light' ? '#ffffff' : '#101012');
  const fg = clean['--foreground'] ?? (appearance === 'light' ? '#18181b' : '#ececef');
  const card = clean['--card'] ?? (appearance === 'light' ? '#f4f4f5' : '#1d1d21');
  const mutedFg = clean['--muted-foreground'] ?? (appearance === 'light' ? '#71717a' : '#a0a0a8');
  const border = clean['--border'] ?? (appearance === 'light' ? 'rgb(0 0 0 / 10%)' : 'rgb(255 255 255 / 8%)');
  const primary = clean['--primary'] ?? '#4d8dff';
  const radius = clean['--radius'] ?? '10px';

  return sanitizeMcpAppThemeVars({
    ...clean,
    '--color-background-primary': bg,
    '--color-background-secondary': card,
    '--color-text-primary': fg,
    '--color-text-secondary': mutedFg,
    '--color-border-primary': border,
    '--color-accent-primary': primary,
    '--border-radius-md': radius,
  });
};

/**
 * Build the complete wrapped HTML document for an MCP App iframe (used for both
 * inline `srcdoc` and the isolated `durango-mcp-app://` origin).
 * Places the strict CSP `<meta>` first inside `<head>` before any app byte.
 */
export const buildMcpAppDocumentHtml = (
  html,
  {
    themeVars = {},
    appearance = 'dark',
    csp = null,
    channelToken = '',
    includeMetaCsp = true,
  } = {}
) => {
  const safeAppearance = appearance === 'light' ? 'light' : 'dark';
  const sanitizedCsp = sanitizeMcpAppCsp(csp);
  const cspHeader = buildMcpAppCsp(sanitizedCsp);
  const allowExternalLinks = Boolean(sanitizedCsp?.resourceDomains?.length);
  const allowBase = Boolean(sanitizedCsp?.baseUriDomains?.length);
  const vars = buildMcpAppStyleVariables(themeVars, safeAppearance);
  const declarations = Object.entries(vars).map(([name, value]) => `${name}:${value}`);

  return [
    '<!DOCTYPE html>',
    `<html lang="en" data-theme="${safeAppearance}">`,
    '<head>',
    ...(includeMetaCsp ? [`<meta http-equiv="Content-Security-Policy" content="${cspHeader}">`] : []),
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    '<meta http-equiv="x-dns-prefetch-control" content="off">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style>:root{${declarations.join(';')}}\n${buildBaseStyle(safeAppearance)}</style>`,
    `<script>${buildBootstrapScript(channelToken)}</script>`,
    '</head>',
    '<body>',
    normalizeMcpAppHtml(html, { allowExternalLinks, allowBase }),
    '</body>',
    '</html>',
  ].join('\n');
};
