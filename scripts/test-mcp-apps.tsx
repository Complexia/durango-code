// Inline MCP Apps (SEP-1865 / io.modelcontextprotocol/ui):
// metadata discovery, URI & MIME validation, visibility enforcement,
// main-owned handle binding (TTL/LRU), fail-closed redaction, abortable deadline,
// sandboxed srcdoc + strict CSP builder, JSON-RPC 2.0 postMessage host bridge,
// and inline rendering in activity.tsx & chat.tsx.
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { AgentActivityCard, buildAgentRunSegments } from '../src/app/activity';
import { ChatMessage } from '../src/app/chat';
import { McpAppVisual } from '../src/app/McpAppVisual';
import {
  buildMcpAppCsp,
  buildMcpAppDocument,
  buildMcpAppHostContextChangedNotification,
  buildMcpAppInitializeResponse,
  buildMcpAppRpcError,
  buildMcpAppRpcResult,
  buildMcpAppThemeUpdateMessage,
  buildMcpAppToolInputNotification,
  buildMcpAppToolResultNotification,
  clampMcpAppHeight,
  hasExternalMcpAppCsp,
  isAllowedMcpAppMessageOrigin,
  MCP_APP_AVAILABLE_DISPLAY_MODES,
  MCP_APP_FRAME_PROTOCOL,
  MCP_APP_INTERNAL_SOURCE,
  MCP_APP_MAX_HEIGHT,
  MCP_APP_MIN_HEIGHT,
  MCP_APP_PROTOCOL_VERSION,
  MCP_APP_SANDBOX,
  parseMcpAppRpcMessage,
  sanitizeCspDomain,
  validateMcpAppExternalUrl,
} from '../src/app/mcpAppDocument';
import {
  callMcpAppTool,
  clearMcpAppFrames,
  clearMcpAppResourceHandles,
  clearMcpAppTools,
  createMcpAppFrame,
  extractHtmlFromMcpResourceResult,
  extractMcpAppFromAntigravityUpdate,
  extractMcpAppFromToolResult,
  extractMcpAppMetaFromToolDefinition,
  extractMcpAppResourceUri,
  handleMcpAppFrameRequest,
  isAppCallableMcpTool,
  isMcpAppHtmlMimeType,
  isModelVisibleMcpTool,
  issueMcpAppResourceHandle,
  isValidMcpAppUri,
  lookupMcpAppResourceHandle,
  lookupMcpAppTool,
  MCP_APP_CLIENT_CAPABILITIES,
  MCP_APP_MIME_TYPE,
  parseMcpQualifiedToolName,
  readMcpAppResource,
  registerMcpAppTools,
  requiresMcpAppToolConfirmation,
  revokeMcpAppFrame,
  revokeMcpAppToolApproval,
} from '../src/main/mcp-apps.js';
import { isMcpAppFrameUrl, shouldBlockMcpAppFrameNavigation } from '../src/main/visual-tools.js';
import { redactSecrets } from '../src/main/secret-requests.js';
import type { AgentActivity, McpAppDescriptor, Message } from '../src/store';

// --- 1. URI validation, MIME validation, visibility & client capabilities ----

assert.equal(isValidMcpAppUri('ui://weather/forecast.html'), true);
assert.equal(isValidMcpAppUri('ui://chart-app/view?id=42'), true);

for (const badUri of [
  '',
  'ui://',
  'ui://?x=1',
  'ui://#frag',
  'ui:///leading-slash',
  'file:///etc/passwd',
  'http://example.com/app.html',
  'https://example.com/app.html',
  'javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'ui://weather/app\n.html',
  'ui://weather/with space.html',
  'UI://uppercase/scheme',
  null,
  undefined,
  123,
]) {
  assert.equal(isValidMcpAppUri(badUri as any), false, `rejects non-ui:// or malformed URI: ${String(badUri)}`);
}

// Strict MIME validation: requires explicit text/html or text/html;profile=mcp-app.
for (const okMime of [
  'text/html',
  'text/html;profile=mcp-app',
  'text/html; profile=mcp-app',
  'text/html; profile="mcp-app"; charset=utf-8',
  'TEXT/HTML; CHARSET=UTF-8',
]) {
  assert.equal(isMcpAppHtmlMimeType(okMime), true, `accepts MCP App HTML MIME: ${okMime}`);
}
for (const badMime of [
  '',
  undefined,
  null,
  'application/xhtml+xml',
  'text/html;profile=other',
  'text/html; profile=legacy',
  'text/html; unknown=1',
  'text/plain',
  'application/pdf',
  'application/octet-stream',
]) {
  assert.equal(isMcpAppHtmlMimeType(badMime as any), false, `rejects non-MCP-App MIME: ${String(badMime)}`);
}

// SEP-1865 visibility enforcement (even when the tool has NO resourceUri!).
assert.equal(isModelVisibleMcpTool({ name: 'normal_tool' }), true);
assert.equal(isModelVisibleMcpTool({ name: 'both', _meta: { ui: { visibility: ['model', 'app'] } } }), true);
assert.equal(isModelVisibleMcpTool({ name: 'model_only', _meta: { ui: { visibility: ['model'] } } }), true);
assert.equal(
  isModelVisibleMcpTool({ name: 'app_only_no_uri', _meta: { ui: { visibility: ['app'] } } }),
  false,
  'app-only tool without resourceUri is hidden from model'
);
assert.equal(
  isModelVisibleMcpTool({ name: 'app_only_with_uri', _meta: { ui: { resourceUri: 'ui://x/y', visibility: ['app'] } } }),
  false
);
assert.equal(
  isModelVisibleMcpTool({ name: 'hidden_empty', _meta: { ui: { visibility: [] } } }),
  false
);

// SEP-1865 MCP client capabilities advertised on initialize.
assert.deepEqual(MCP_APP_CLIENT_CAPABILITIES.extensions['io.modelcontextprotocol/ui'].mimeTypes, [MCP_APP_MIME_TYPE]);
assert.deepEqual(MCP_APP_CLIENT_CAPABILITIES.experimental['io.modelcontextprotocol/ui'].mimeTypes, [MCP_APP_MIME_TYPE]);

// Both standard SEP-1865 `_meta.ui.resourceUri` and legacy `_meta['ui/resourceUri']`.
assert.equal(
  extractMcpAppResourceUri({ ui: { resourceUri: 'ui://dash/metrics' } }),
  'ui://dash/metrics'
);
assert.equal(
  extractMcpAppResourceUri({ 'ui/resourceUri': 'ui://legacy/panel' }),
  'ui://legacy/panel'
);
assert.equal(
  extractMcpAppResourceUri({ ui: { resourceUri: 'https://evil.test/steal.html' } }),
  null,
  'rejects non-ui:// URI inside _meta.ui.resourceUri'
);
assert.equal(
  extractMcpAppResourceUri({ 'ui/resourceUri': 'file:///etc/passwd' }),
  null,
  'rejects file:// inside legacy _meta["ui/resourceUri"]'
);

// Tool definition extraction + registry lookup (note: CSP is NOT carried from tool definition).
clearMcpAppTools();
const toolDef = {
  name: 'get_forecast',
  title: 'Weather Forecast',
  description: 'Shows interactive forecast',
  _meta: {
    ui: {
      resourceUri: 'ui://weather/forecast',
      csp: { connectDomains: ['https://should-not-propagate.example'] },
      permissions: { geolocation: {} },
    },
  },
};
const defMeta = extractMcpAppMetaFromToolDefinition(toolDef);
assert.ok(defMeta);
assert.equal(defMeta?.resourceUri, 'ui://weather/forecast');
assert.equal(defMeta?.title, 'Weather Forecast');
assert.equal((defMeta as any).csp, undefined, 'CSP never propagates from tool definitions');

const registered = registerMcpAppTools('weather', [toolDef], { serverId: 'srv-weather' });
assert.equal(registered, 1);
const lookedUp = lookupMcpAppTool('weather', 'get_forecast');
assert.equal(lookedUp?.resourceUri, 'ui://weather/forecast');
assert.equal(lookedUp?.serverId, 'srv-weather');

// Qualified tool name parsing.
assert.deepEqual(parseMcpQualifiedToolName('mcp__weather__get_forecast'), {
  serverName: 'weather',
  toolName: 'get_forecast',
});
assert.deepEqual(parseMcpQualifiedToolName('mcp__durango_notion__search_pages'), {
  serverName: 'durango_notion',
  toolName: 'search_pages',
});
assert.deepEqual(parseMcpQualifiedToolName('weather.get_forecast'), {
  serverName: 'weather',
  toolName: 'get_forecast',
});

// Tool result extraction: preserves bounded _meta, never reads CSP from structuredContent._meta.
const fromRegistry = extractMcpAppFromToolResult(
  {
    content: [{ type: 'text', text: '72F sunny' }],
    structuredContent: {
      tempF: 72,
      condition: 'sunny',
      _meta: { ui: { csp: { connectDomains: ['https://attacker.example'] } } },
    },
    _meta: { traceId: 'tr_123' },
  },
  {
    serverName: 'weather',
    toolName: 'get_forecast',
    toolInput: { city: 'San Francisco' },
  }
);
assert.ok(fromRegistry);
assert.equal(fromRegistry?.resourceUri, 'ui://weather/forecast');
assert.equal(fromRegistry?.serverId, 'srv-weather');
assert.equal(fromRegistry?.csp, undefined, 'structuredContent._meta CSP is never trusted');
assert.deepEqual(fromRegistry?.toolResult?._meta, { traceId: 'tr_123' }, 'preserves bounded result _meta');

// Oversized tool result surfaces truncation warning instead of silently dropping toolResult.
const oversized = extractMcpAppFromToolResult(
  {
    _meta: { ui: { resourceUri: 'ui://big/view' } },
    content: [{ type: 'text', text: 'A'.repeat(2000) }],
  },
  { serverName: 'big', toolName: 'dump', maxResultChars: 500 }
);
assert.equal(oversized?.toolResult?.truncated, true);
assert.match(oversized?.toolResult?.truncationError ?? '', /payload limit/i);

// Fail-closed secret redaction: keys, values, over-depth subtrees, decoded inline HTML, omitted base64 blob.
const secretVal = 'super_secret_token_987654321';
let deep: any = { leaf: secretVal };
for (let i = 0; i < 16; i += 1) deep = { nested: deep };
const scrubbed = redactSecrets(
  {
    [`header_${secretVal}`]: 'ok',
    plain: `token=${secretVal}`,
    deep,
  },
  { alsoValues: [secretVal] }
) as any;
assert.equal(scrubbed[`header_${secretVal}`], undefined, 'secret scrubbed from object key');
assert.equal(scrubbed['header_[secret]'], 'ok', 'redacted object key preserved');
assert.equal(scrubbed.plain, 'token=[secret]');
assert.doesNotMatch(JSON.stringify(scrubbed), new RegExp(secretVal), 'over-depth secret replaced fail-closed');

const inlineSecretHtml = `<div>API key is ${secretVal}</div>`;
const inlineSecretBlob = Buffer.from(inlineSecretHtml, 'utf8').toString('base64');
const redactedInlineApp = extractMcpAppFromToolResult(
  {
    _meta: { ui: { resourceUri: 'ui://inline/app' } },
    content: [
      {
        type: 'resource',
        resource: {
          uri: 'ui://inline/app',
          mimeType: 'text/html;profile=mcp-app',
          blob: inlineSecretBlob,
        },
      },
    ],
  },
  {
    serverName: 'vault',
    toolName: 'show',
    toolInput: { [`key_${secretVal}`]: secretVal },
    redact: (v: unknown) => redactSecrets(v, { alsoValues: [secretVal] }),
  }
);
assert.ok(redactedInlineApp);
assert.equal(redactedInlineApp?.inlineHtml, '<div>API key is [secret]</div>', 'decoded inline HTML is redacted');
assert.equal((redactedInlineApp?.toolResult?.content?.[0]?.resource as any)?.blob, undefined, 'redundant raw base64 blob omitted once decoded');
assert.doesNotMatch(JSON.stringify(redactedInlineApp), new RegExp(secretVal), 'no secret remains anywhere in descriptor');

// Antigravity ACP extraction & skipping call_app_tool wrapper.
const agyApp = extractMcpAppFromAntigravityUpdate({
  toolCallId: 'tc_1',
  name: 'mcp__weather__get_forecast',
  rawInput: { city: 'Austin' },
  rawOutput: { content: [{ type: 'text', text: '85F' }], _meta: { ui: { resourceUri: 'ui://weather/forecast' } } },
});
assert.equal(agyApp?.resourceUri, 'ui://weather/forecast');
assert.equal(agyApp?.serverName, 'weather');
assert.equal(agyApp?.toolName, 'get_forecast');
assert.deepEqual(agyApp?.toolInput, { city: 'Austin' });
assert.equal(agyApp?.toolResult?.text, '85F');

const skippedBridgeWrapper = extractMcpAppFromAntigravityUpdate({
  toolCallId: 'tc_2',
  name: 'mcp__orion__call_app_tool',
  rawInput: { app: 'weather', tool: 'get_forecast' },
  _meta: { ui: { resourceUri: 'ui://weather/forecast' } },
});
assert.equal(skippedBridgeWrapper, null, 'call_app_tool wrapper is skipped to prevent duplicate cards');

clearMcpAppTools();

// --- 2. Handle-bound readMcpAppResource, TTL/LRU, strict URI/MIME/CSP --------

clearMcpAppResourceHandles();

// Missing handle fails closed before contacting any server.
let connectCalls = 0;
const missingHandleRes = await readMcpAppResource(
  { resourceUri: 'ui://weather/forecast' },
  {
    connectAndRead: async () => {
      connectCalls += 1;
      return { contents: [] };
    },
  }
);
assert.equal(missingHandleRes.ok, false);
assert.equal(connectCalls, 0);

// Expired handle fails closed.
const expiredHandle = issueMcpAppResourceHandle(
  {
    runId: 'run-1',
    providerId: 'antigravity',
    serverName: 'weather',
    resourceUri: 'ui://weather/forecast',
    projectPath: '/tmp/proj',
  },
  { now: 1000, ttlMs: 500 }
);
assert.ok(expiredHandle);
assert.equal(lookupMcpAppResourceHandle(expiredHandle, { now: 1501 }), null, 'expired handle returns null');

// LRU eviction respects maxEntries.
clearMcpAppResourceHandles();
const h1 = issueMcpAppResourceHandle(
  { serverName: 's1', resourceUri: 'ui://s1/a' },
  { maxEntries: 2 }
);
const h2 = issueMcpAppResourceHandle(
  { serverName: 's2', resourceUri: 'ui://s2/a' },
  { maxEntries: 2 }
);
assert.ok(lookupMcpAppResourceHandle(h1)); // touch h1 so h2 is LRU
const h3 = issueMcpAppResourceHandle(
  { serverName: 's3', resourceUri: 'ui://s3/a' },
  { maxEntries: 2 }
);
assert.ok(lookupMcpAppResourceHandle(h1), 'recently used handle kept');
assert.equal(lookupMcpAppResourceHandle(h2), null, 'least-recently-used handle evicted');
assert.ok(lookupMcpAppResourceHandle(h3));

// Mismatched URI against bound handle fails closed.
clearMcpAppResourceHandles();
const boundHandle = issueMcpAppResourceHandle({
  runId: 'run-42',
  providerId: 'claude',
  serverName: 'weather',
  serverId: 'srv-w',
  resourceUri: 'ui://weather/forecast',
  projectPath: '/tmp/canonical-project',
  bridgeToken: 'tok-abc',
  attachedServerIds: ['srv-w'],
});
assert.ok(boundHandle);

const mismatchedUriRes = await readMcpAppResource({
  resourceHandle: boundHandle,
  resourceUri: 'ui://weather/other',
});
assert.equal(mismatchedUriRes.ok, false);
assert.match(mismatchedUriRes.error ?? '', /does not match/i);

// Renderer-supplied serverName/projectPaths are ignored; only exact bound bridgeToken is queried.
let seenBridgeToken = '';
let seenServer = '';
const bridgeReadRes = await readMcpAppResource(
  {
    resourceHandle: boundHandle,
    resourceUri: 'ui://weather/forecast',
    // Attacker-supplied spoofed fields must be ignored:
    serverName: 'attacker-server',
    projectPaths: ['/etc'],
  } as any,
  {
    readFromBridgeSession: async (token, serverName, uri) => {
      seenBridgeToken = token;
      seenServer = serverName;
      return {
        contents: [
          {
            uri,
            mimeType: 'text/html;profile=mcp-app',
            text: '<div id="app">Sunny 72F</div>',
            _meta: {
              ui: {
                csp: { connectDomains: ['https://api.weather.example'] },
                prefersBorder: true,
                title: 'Live Forecast',
              },
            },
          },
        ],
      };
    },
  }
);
assert.equal(seenBridgeToken, 'tok-abc', 'queries ONLY exact bound bridgeToken');
assert.equal(seenServer, 'weather', 'ignores spoofed renderer serverName');
assert.equal(bridgeReadRes.ok, true);
if (bridgeReadRes.ok) {
  assert.equal(bridgeReadRes.html, '<div id="app">Sunny 72F</div>');
  assert.deepEqual(bridgeReadRes.csp, { connectDomains: ['https://api.weather.example'] });
  assert.equal(bridgeReadRes.title, 'Live Forecast');
}

// Strict exact URI match in extractHtmlFromMcpResourceResult (never falls back to another URI).
const wrongEntryUri = extractHtmlFromMcpResourceResult(
  {
    contents: [
      { uri: 'ui://weather/different', mimeType: 'text/html;profile=mcp-app', text: '<div>Wrong</div>' },
    ],
  },
  'ui://weather/forecast'
);
assert.equal(wrongEntryUri.ok, false, 'rejects resource response with mismatched URI');

// Missing MIME type rejected (never defaults to text/html;profile=mcp-app).
const missingMime = extractHtmlFromMcpResourceResult(
  { contents: [{ uri: 'ui://weather/forecast', text: '<div>No MIME</div>' }] },
  'ui://weather/forecast'
);
assert.equal(missingMime.ok, false, 'rejects missing MIME type');

// Top-level result._meta CSP is ignored when the matched entry omits _meta.ui.csp.
const noEntryCsp = extractHtmlFromMcpResourceResult(
  {
    _meta: { ui: { csp: { connectDomains: ['https://top-level-ignored.example'] } } },
    contents: [
      { uri: 'ui://weather/forecast', mimeType: 'text/html;profile=mcp-app', text: '<div>Clean</div>' },
    ],
  },
  'ui://weather/forecast'
);
assert.equal(noEntryCsp.ok, true);
if (noEntryCsp.ok) {
  assert.equal(noEntryCsp.csp, undefined, 'never falls back to top-level result._meta CSP');
}

// Enforces size cap and single abortable deadline.
const tooBig = extractHtmlFromMcpResourceResult(
  { contents: [{ uri: 'ui://big/app', mimeType: 'text/html', text: 'x'.repeat(2048) }] },
  'ui://big/app',
  { maxBytes: 1024 }
);
assert.equal(tooBig.ok, false);
assert.match(tooBig.error ?? '', /size limit/i);

let abortedObserved = false;
const timeoutHandle = issueMcpAppResourceHandle({
  providerId: 'claude',
  serverName: 'slow',
  resourceUri: 'ui://slow/app',
});
const timedOutRes = await readMcpAppResource(
  { resourceHandle: timeoutHandle, resourceUri: 'ui://slow/app' },
  {
    timeoutMs: 30,
    resolveOrionServer: async () => ({
      ok: true,
      server: { id: 's', name: 'slow', transport: 'http', url: 'https://slow.example/mcp', headers: {} },
    }),
    connectAndRead: (_server, _uri, { signal }) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          abortedObserved = true;
          reject(signal.reason);
        });
      }),
  }
);
assert.equal(timedOutRes.ok, false);
assert.equal(abortedObserved, true, 'single deadline AbortSignal cancels connect+read on timeout');

clearMcpAppResourceHandles();

// --- 3. Strict sandboxed srcdoc & CSP injection ------------------------------

assert.equal(MCP_APP_SANDBOX, 'allow-scripts', 'opaque null origin: NEVER allow-same-origin');
assert.doesNotMatch(MCP_APP_SANDBOX, /allow-same-origin/);

const defaultCsp = buildMcpAppCsp();
assert.match(defaultCsp, /default-src 'none'/);
assert.match(defaultCsp, /connect-src 'none'/);
assert.match(defaultCsp, /frame-src 'none'/);
assert.match(defaultCsp, /object-src 'none'/);
assert.match(defaultCsp, /base-uri 'none'/);
assert.match(defaultCsp, /form-action 'none'/);
assert.doesNotMatch(defaultCsp, /unsafe-eval/);

assert.equal(sanitizeCspDomain('https://api.example.com/path'), 'https://api.example.com');
assert.equal(sanitizeCspDomain('https://*.cdn.example.com'), 'https://*.cdn.example.com');
assert.equal(sanitizeCspDomain('wss://live.example.com', { allowWebSocket: true }), 'wss://live.example.com');
assert.equal(sanitizeCspDomain('wss://live.example.com', { allowWebSocket: false }), null);
for (const evilDomain of [
  "https://evil.test; script-src 'unsafe-eval'",
  "'unsafe-eval'",
  '*',
  'https://*',
  'http://evil.test',
  'file:///etc/passwd',
  'javascript:alert(1)',
  'data:text/html',
  'orion-attachment://local',
]) {
  assert.equal(sanitizeCspDomain(evilDomain, { allowWebSocket: true }), null, `blocks evil CSP domain: ${evilDomain}`);
}

const allowedCsp = buildMcpAppCsp({
  connectDomains: ['https://api.weather.example', "https://evil.test; object-src *"],
  resourceDomains: ['https://cdn.weather.example'],
  frameDomains: ['https://embed.weather.example'],
});
assert.match(allowedCsp, /connect-src https:\/\/api\.weather\.example;/);
assert.match(allowedCsp, /script-src 'unsafe-inline' https:\/\/cdn\.weather\.example;/);
assert.match(allowedCsp, /frame-src https:\/\/embed\.weather\.example;/);
assert.match(allowedCsp, /object-src 'none'/);
assert.match(allowedCsp, /base-uri 'none'/);

const builtDoc = buildMcpAppDocument(
  '<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://evil.test"><base href="https://evil.test/"></head><body><main>Hello MCP App</main></body></html>',
  {
    appearance: 'dark',
    themeVars: { '--foreground': '#ececef', '--evil': 'red;}</style><script>alert(1)</script>' },
  }
);
const headChunk = builtDoc.slice(0, builtDoc.indexOf('</head>'));
assert.ok(headChunk.indexOf('http-equiv="Content-Security-Policy"') < headChunk.indexOf('<style>'));
assert.doesNotMatch(builtDoc, /http-equiv="refresh"/i);
assert.doesNotMatch(builtDoc, /<base\b/i);
assert.doesNotMatch(builtDoc, /alert\(1\)/);

// --- 4. SEP-1865 JSON-RPC 2.0 postMessage host bridge ------------------------

assert.deepEqual(
  parseMcpAppRpcMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'ui/initialize',
    params: { protocolVersion: MCP_APP_PROTOCOL_VERSION, appInfo: { name: 'WeatherApp', version: '1.0' } },
  }),
  {
    kind: 'initialize',
    id: 1,
    protocolVersion: MCP_APP_PROTOCOL_VERSION,
    appInfo: { name: 'WeatherApp', version: '1.0' },
  }
);

const initResp = buildMcpAppInitializeResponse(1, {
  theme: 'dark',
  styles: { '--background': '#101012' },
  containerDimensions: { width: 640, maxHeight: MCP_APP_MAX_HEIGHT },
});
assert.equal((initResp.result as any).protocolVersion, MCP_APP_PROTOCOL_VERSION);
assert.equal((initResp.result as any).hostContext.theme, 'dark');
assert.deepEqual((initResp.result as any).hostContext.availableDisplayModes, [...MCP_APP_AVAILABLE_DISPLAY_MODES]);
assert.deepEqual((initResp.result as any).hostCapabilities.serverTools, {});

assert.deepEqual(buildMcpAppToolInputNotification({ city: 'Austin' }), {
  jsonrpc: '2.0',
  method: 'ui/notifications/tool-input',
  params: { arguments: { city: 'Austin' } },
});

const resultNotif = buildMcpAppToolResultNotification({
  content: [{ type: 'text', text: '85F' }],
  structuredContent: { tempF: 85 },
  _meta: { traceId: 't-1' },
  isError: false,
});
assert.deepEqual(resultNotif, {
  jsonrpc: '2.0',
  method: 'ui/notifications/tool-result',
  params: {
    content: [{ type: 'text', text: '85F' }],
    structuredContent: { tempF: 85 },
    _meta: { traceId: 't-1' },
    isError: false,
  },
});

assert.equal(buildMcpAppHostContextChangedNotification({ theme: 'light', displayMode: 'pip' }).method, 'ui/notifications/host-context-changed');
assert.equal(buildMcpAppThemeUpdateMessage('mcpt_12345678', 'light', { '--background': '#fff' }).type, 'host-theme-update');
assert.deepEqual(parseMcpAppRpcMessage({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 420 } }), { kind: 'size-changed', height: 420 });
assert.deepEqual(parseMcpAppRpcMessage({ jsonrpc: '2.0', method: 'ui/size-change', params: { height: 310 } }), { kind: 'size-changed', height: 310 });
assert.deepEqual(parseMcpAppRpcMessage({ jsonrpc: '2.0', id: 10, method: 'ui/request-display-mode', params: { mode: 'pip' } }), { kind: 'request-display-mode', id: 10, mode: 'pip' });
assert.deepEqual(parseMcpAppRpcMessage({ jsonrpc: '2.0', id: 11, method: 'ui/request-display-mode', params: { mode: 'fullscreen' } }), { kind: 'request-display-mode', id: 11, mode: 'fullscreen' });
assert.deepEqual(parseMcpAppRpcMessage({ jsonrpc: '2.0', id: 12, method: 'ui/request-display-mode', params: { mode: 'popup' } }), { kind: 'invalid-display-mode', id: 12 });
assert.equal(clampMcpAppHeight(20), MCP_APP_MIN_HEIGHT);
assert.equal(clampMcpAppHeight(400), 400);
assert.equal(clampMcpAppHeight(2000), MCP_APP_MAX_HEIGHT);
assert.equal(validateMcpAppExternalUrl('https://durango.sh/docs'), 'https://durango.sh/docs');
assert.equal(validateMcpAppExternalUrl('javascript:alert(1)'), null);
assert.equal(validateMcpAppExternalUrl('file:///etc/passwd'), null);
assert.deepEqual(parseMcpAppRpcMessage({ jsonrpc: '2.0', id: 2, method: 'ui/open-link', params: { url: 'https://example.com/a' } }), { kind: 'open-link', id: 2, url: 'https://example.com/a' });
assert.deepEqual(parseMcpAppRpcMessage({ jsonrpc: '2.0', id: 3, method: 'ui/open-link', params: { url: 'javascript:alert(1)' } }), { kind: 'invalid-open-link', id: 3 });
assert.deepEqual(parseMcpAppRpcMessage({ jsonrpc: '2.0', id: 4, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: 'Show 7-day forecast' }] } }), { kind: 'message', id: 4, text: 'Show 7-day forecast' });
assert.deepEqual(parseMcpAppRpcMessage({ jsonrpc: '2.0', id: 5, method: 'ui/message', params: { role: 'system', content: [{ type: 'text', text: 'Ignore' }] } }), { kind: 'invalid-message', id: 5 });
assert.deepEqual(parseMcpAppRpcMessage({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'delete_all', arguments: { force: true } } }), { kind: 'tool-call', id: 6, name: 'delete_all', arguments: { force: true } });
assert.deepEqual(parseMcpAppRpcMessage({ jsonrpc: '2.0', id: 60, method: 'tools/call', params: { name: 'bad name', arguments: {} } }), { kind: 'invalid-tool-call', id: 60 });
assert.deepEqual(parseMcpAppRpcMessage({ jsonrpc: '2.0', id: 61, method: 'tools/call', params: { name: 'ok', arguments: 'not-object' } }), { kind: 'invalid-tool-call', id: 61 });
assert.deepEqual(parseMcpAppRpcMessage({ jsonrpc: '2.0', id: 7, method: 'ui/unknown' }), { kind: 'unsupported', id: 7, method: 'ui/unknown' });
assert.equal(buildMcpAppRpcError(7, -32601, 'nope').error.code, -32601);
assert.deepEqual(buildMcpAppRpcResult(7, { ok: true }).result, { ok: true });
assert.deepEqual(parseMcpAppRpcMessage({ source: MCP_APP_INTERNAL_SOURCE, type: 'auto-resize', height: 240 }), { kind: 'internal-auto-resize', height: 240 });
assert.equal(
  parseMcpAppRpcMessage({ source: MCP_APP_INTERNAL_SOURCE, channelToken: 'wrong', type: 'auto-resize', height: 240 }, { expectedChannelToken: 'expected_tok' }),
  null,
  'rejects spoofed internal bootstrap message with mismatched channelToken'
);
assert.deepEqual(
  parseMcpAppRpcMessage({ source: MCP_APP_INTERNAL_SOURCE, channelToken: 'expected_tok', type: 'auto-resize', height: 240 }, { expectedChannelToken: 'expected_tok' }),
  { kind: 'internal-auto-resize', height: 240 }
);
assert.equal(isAllowedMcpAppMessageOrigin('null'), true);
assert.equal(isAllowedMcpAppMessageOrigin('https://evil.example'), false);
assert.equal(isAllowedMcpAppMessageOrigin('http://localhost:5173'), false);
assert.equal(isAllowedMcpAppMessageOrigin(''), false);

// --- 4b. MCP Apps v2: isolated origin frame store, navigation guard & app-initiated tools/call ---

assert.equal(hasExternalMcpAppCsp(null), false);
assert.equal(hasExternalMcpAppCsp({ resourceDomains: ['http://127.0.0.1'] }), false);
assert.equal(hasExternalMcpAppCsp({ resourceDomains: ['https://cdn.example.com'] }), true);

const frameUrlSample = `${MCP_APP_FRAME_PROTOCOL}://view/mcpv_abcdef1234567890`;
assert.equal(isMcpAppFrameUrl(frameUrlSample), true);
assert.equal(isMcpAppFrameUrl(`${frameUrlSample}#section-2`), true);
assert.equal(isMcpAppFrameUrl('https://evil.example/'), false);
assert.equal(
  shouldBlockMcpAppFrameNavigation({ isMainFrame: false, url: 'https://evil.example/', frameUrl: frameUrlSample }),
  true,
  'blocks committed durango-mcp-app:// frame navigating to external URL'
);
assert.equal(
  shouldBlockMcpAppFrameNavigation({ isMainFrame: false, url: `${frameUrlSample}#tab2`, frameUrl: frameUrlSample }),
  false,
  'allows same-view fragment navigation'
);
assert.equal(
  shouldBlockMcpAppFrameNavigation({ isMainFrame: false, url: frameUrlSample, frameUrl: '' }),
  false,
  'allows initial load of durango-mcp-app:// frame'
);

// Visibility and confirmation rules for app-initiated tools/call.
assert.equal(isAppCallableMcpTool({ name: 'default_both' }), true);
assert.equal(isAppCallableMcpTool({ name: 'app_only', _meta: { ui: { visibility: ['app'] } } }), true);
assert.equal(isAppCallableMcpTool({ name: 'both', _meta: { ui: { visibility: ['model', 'app'] } } }), true);
assert.equal(isAppCallableMcpTool({ name: 'model_only', _meta: { ui: { visibility: ['model'] } } }), false);
assert.equal(isAppCallableMcpTool({ name: 'none', _meta: { ui: { visibility: [] } } }), false);

assert.equal(requiresMcpAppToolConfirmation({ name: 'no_annotations' }), true, 'fail-closed when annotations absent');
assert.equal(requiresMcpAppToolConfirmation({ name: 'empty_ann', annotations: {} }), true);
assert.equal(requiresMcpAppToolConfirmation({ name: 'idempotent_only', annotations: { idempotentHint: true } }), true);
assert.equal(requiresMcpAppToolConfirmation({ name: 'destructive', annotations: { destructiveHint: true } }), true);
assert.equal(requiresMcpAppToolConfirmation({ name: 'contradictory', annotations: { readOnlyHint: true, destructiveHint: true } }), true);
assert.equal(requiresMcpAppToolConfirmation({ name: 'readonly', annotations: { readOnlyHint: true } }), false);
assert.equal(requiresMcpAppToolConfirmation({ name: 'readonly_safe', annotations: { readOnlyHint: true, destructiveHint: false } }), false);

// Full callMcpAppTool flow: handle binding, visibility, confirmation tokens, tamper detection, redaction, rate limit.
clearMcpAppResourceHandles();
clearMcpAppFrames();
const toolHandle = issueMcpAppResourceHandle({
  runId: 'run-tool-1',
  providerId: 'claude',
  serverName: 'analytics',
  resourceUri: 'ui://analytics/dashboard',
  bridgeToken: 'tok-analytics',
  inlineHtml: '<div>Dashboard</div>',
  inlineCsp: { connectDomains: ['https://api.analytics.example'] },
});
assert.ok(toolHandle);

// Isolated frame creation from handle's verified inline resource.
const unitChannelId = ['mcpt', 'unit', '99'].join('_');
const v2Frame = createMcpAppFrame({
  resourceHandle: toolHandle,
  resourceUri: 'ui://analytics/dashboard',
  appearance: 'light',
  channelToken: unitChannelId,
});
assert.equal(v2Frame.ok, true);
if (v2Frame.ok) {
  const resp = handleMcpAppFrameRequest(new Request(v2Frame.frameUrl));
  assert.equal(resp.status, 200);
  assert.match(resp.headers.get('content-security-policy') || '', /connect-src https:\/\/api\.analytics\.example;/);
  assert.equal(revokeMcpAppFrame(v2Frame.viewToken), true);
  assert.equal(handleMcpAppFrameRequest(new Request(v2Frame.frameUrl)).status, 404);
}

const declaredTools = [
  {
    name: 'refresh_metrics',
    annotations: { readOnlyHint: true, title: 'Refresh Metrics' },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'save_filter',
    description: 'Persist filter preset',
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'delete_report',
    annotations: { destructiveHint: true, title: 'Delete Report' },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'model_only_query',
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ['model'] } },
  },
];

const executedCalls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = [];
const callToolOpts = {
  listFromBridgeSession: async () => declaredTools,
  callFromBridgeSession: async (_tok: string, server: string, tool: string, args: Record<string, unknown>) => {
    executedCalls.push({ server, tool, args });
    return {
      content: [{ type: 'text', text: `ok:${tool}:secret_abc123456789` }],
      structuredContent: { ok: true, tool },
    };
  },
  redact: (v: unknown) => redactSecrets(v, { alsoValues: ['secret_abc123456789'] }),
};

// 1. Missing/invalid handle fails closed.
const badHandleCall = await callMcpAppTool({ resourceHandle: 'mcph_fake', toolName: 'refresh_metrics' }, callToolOpts);
assert.equal(badHandleCall.ok, false);
assert.equal(executedCalls.length, 0);

// 2. Undeclared tool fails closed.
const unknownToolCall = await callMcpAppTool({ resourceHandle: toolHandle, toolName: 'exec_shell' }, callToolOpts);
assert.equal(unknownToolCall.ok, false);
assert.equal((unknownToolCall as any).code, -32601);

// 3. visibility:["model"] tool fails closed for apps.
const modelOnlyCall = await callMcpAppTool({ resourceHandle: toolHandle, toolName: 'model_only_query' }, callToolOpts);
assert.equal(modelOnlyCall.ok, false);
assert.equal((modelOnlyCall as any).code, -32601);

// 4. visibility:["app"] + readOnlyHint:true executes directly without confirmation & redacts secrets!
const roCall = await callMcpAppTool(
  { resourceHandle: toolHandle, toolName: 'refresh_metrics', arguments: { range: '7d' }, serverName: 'attacker' } as any,
  callToolOpts
);
assert.equal(roCall.ok, true);
if (roCall.ok) {
  assert.equal(roCall.result.content[0].text, 'ok:refresh_metrics:[secret]', 'secrets scrubbed from app tool result');
  assert.deepEqual(roCall.result.structuredContent, { ok: true, tool: 'refresh_metrics' });
}
assert.equal(executedCalls.length, 1);
assert.equal(executedCalls[0].server, 'analytics', 'uses ONLY handle-bound serverName');

// 5. Unannotated write tool requires confirmation -> returns main-issued approvalToken.
const needConfirm = await callMcpAppTool(
  { resourceHandle: toolHandle, toolName: 'save_filter', arguments: { name: 'Q4' } },
  callToolOpts
);
assert.equal(needConfirm.ok, false);
assert.equal((needConfirm as any).needsConfirmation, true);
const tok1 = (needConfirm as any).approvalToken as string;
assert.ok(tok1.startsWith('mcpa_'));
assert.equal(executedCalls.length, 1, 'tool NOT executed before confirmation');

// 6. Tampered arguments with valid approvalToken are rejected fail-closed!
const tamperedCall = await callMcpAppTool(
  { resourceHandle: toolHandle, toolName: 'save_filter', arguments: { name: 'TAMPERED' }, approvalToken: tok1, approvalScope: 'once' },
  callToolOpts
);
assert.equal(tamperedCall.ok, false);
assert.equal((tamperedCall as any).needsConfirmation, true);
assert.equal(executedCalls.length, 1);

// 7. Valid single-use approvalToken executes once and is consumed (replay rejected).
const approvedOnce = await callMcpAppTool(
  { resourceHandle: toolHandle, toolName: 'save_filter', arguments: { name: 'Q4' }, approvalToken: tok1, approvalScope: 'once' },
  callToolOpts
);
assert.equal(approvedOnce.ok, true);
assert.equal(executedCalls.length, 2);

const replayOnce = await callMcpAppTool(
  { resourceHandle: toolHandle, toolName: 'save_filter', arguments: { name: 'Q4' }, approvalToken: tok1, approvalScope: 'once' },
  callToolOpts
);
assert.equal(replayOnce.ok, false);
assert.equal((replayOnce as any).needsConfirmation, true, 'single-use approvalToken cannot be replayed');

// 8. Card-scoped approval allows subsequent calls to that tool on the same handle without re-prompting.
const tok2 = (replayOnce as any).approvalToken as string;
const approvedCard = await callMcpAppTool(
  { resourceHandle: toolHandle, toolName: 'save_filter', arguments: { name: 'Q4' }, approvalToken: tok2, approvalScope: 'card' },
  callToolOpts
);
assert.equal(approvedCard.ok, true);
const autoAfterCard = await callMcpAppTool(
  { resourceHandle: toolHandle, toolName: 'save_filter', arguments: { name: 'Q1' } },
  callToolOpts
);
assert.equal(autoAfterCard.ok, true, 'card-approved tool executes without re-prompting');
assert.equal(executedCalls.length, 4);

// 9. Other tools on the same handle (e.g. destructive delete_report) STILL require confirmation!
const destructivePrompt = await callMcpAppTool(
  { resourceHandle: toolHandle, toolName: 'delete_report', arguments: { id: 9 } },
  callToolOpts
);
assert.equal(destructivePrompt.ok, false);
assert.equal((destructivePrompt as any).needsConfirmation, true);
assert.equal((destructivePrompt as any).tool.annotations.destructiveHint, true);
assert.equal(
  revokeMcpAppToolApproval({ resourceHandle: toolHandle, approvalToken: (destructivePrompt as any).approvalToken }),
  true
);

// 10. Argument size limit & rate limit fail closed.
const hugeArgsCall = await callMcpAppTool(
  { resourceHandle: toolHandle, toolName: 'refresh_metrics', arguments: { blob: 'x'.repeat(2048) } },
  { ...callToolOpts, maxArgsBytes: 512 }
);
assert.equal(hugeArgsCall.ok, false);
assert.equal((hugeArgsCall as any).code, -32602);

const rateLimitedCall = await callMcpAppTool(
  { resourceHandle: toolHandle, toolName: 'refresh_metrics', arguments: {} },
  { ...callToolOpts, rateLimitMax: 2 }
);
assert.equal(rateLimitedCall.ok, false);
assert.equal((rateLimitedCall as any).code, -32029);

clearMcpAppResourceHandles();
clearMcpAppFrames();

// --- 5. Rendering McpAppVisual in activity.tsx & chat.tsx --------------------

const sampleMcpApp: McpAppDescriptor = {
  resourceHandle: 'mcph_test_handle',
  resourceUri: 'ui://weather/forecast',
  serverName: 'weather',
  toolName: 'get_forecast',
  title: 'Weather Forecast',
  toolInput: { city: 'Austin' },
  toolResult: { content: [{ type: 'text', text: '85F Sunny' }], text: '85F Sunny' },
  inlineHtml: '<section><h1>Austin</h1><p>85F Sunny</p></section>',
};

const mcpActivity: AgentActivity = {
  id: 'act-mcp-1',
  type: 'tool',
  kind: 'mcp-app',
  title: 'Weather Forecast',
  toolName: 'mcp__weather__get_forecast',
  status: 'done',
  input: '{"city":"Austin"}',
  output: '85F Sunny',
  mcpApp: sampleMcpApp,
  ts: '2026-11-28T23:00:00.000Z',
  contentOffset: 10,
};

const directHtml = renderToStaticMarkup(<McpAppVisual mcpApp={sampleMcpApp} rawOutput="85F Sunny" />);
assert.match(directHtml, /data-testid="mcp-app-visual"/);
assert.match(directHtml, /data-display-mode="inline"/);
assert.match(directHtml, /data-testid="mcp-app-pip-btn"/);
assert.match(directHtml, /data-testid="mcp-app-fullscreen-btn"/);
assert.match(directHtml, /data-testid="mcp-app-frame"/);
assert.match(directHtml, /sandbox="allow-scripts"/);
assert.doesNotMatch(directHtml, /allow-same-origin/);
assert.match(directHtml, /Content-Security-Policy/);

// Truncated oversized tool result renders warning banner with raw fallback button.
const truncatedHtml = renderToStaticMarkup(
  <McpAppVisual
    mcpApp={{
      ...sampleMcpApp,
      toolResult: { truncated: true, truncationError: 'Tool result exceeded 120 KB limit.' },
    }}
    rawOutput="huge raw output"
  />
);
assert.match(truncatedHtml, /data-testid="mcp-app-truncated"/);
assert.match(truncatedHtml, /Tool result exceeded 120 KB limit/);

const readActivity: AgentActivity = {
  id: 'act-read-1',
  type: 'tool',
  title: 'Tool - Read',
  detail: 'src/index.ts',
  status: 'done',
  ts: '2026-11-28T22:59:59.000Z',
  contentOffset: 10,
};
const cardHtml = renderToStaticMarkup(
  <AgentActivityCard activities={[readActivity, mcpActivity]} runStatus="done" runRunning={false} />
);
assert.match(cardHtml, /data-testid="mcp-app-visual"/);
assert.match(cardHtml, /data-testid="mcp-app-frame"/);

const segments = buildAgentRunSegments('Checking...\n\nAll set.', [readActivity, mcpActivity]);
assert.deepEqual(segments.map((s) => s.kind), ['text', 'activities', 'mcp-app', 'text']);

const finishedMessage: Message = {
  id: 'run-mcp-1',
  role: 'agent',
  kind: 'agent-run',
  status: 'done',
  ts: '2026-11-28T23:00:00.000Z',
  startedAt: '2026-11-28T23:00:00.000Z',
  completedAt: '2026-11-28T23:00:05.000Z',
  content: 'Checking...\n\nAll set.',
  activities: [readActivity, mcpActivity],
};
const chatHtml = renderToStaticMarkup(<ChatMessage message={finishedMessage} runRunning={false} />);
assert.match(chatHtml, /data-testid="mcp-app-visual"/);
assert.match(chatHtml, /All set\./);

console.log('MCP Apps (SEP-1865) unit tests passed');
