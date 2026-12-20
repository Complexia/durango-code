// Live Electron + Chromium runtime integration test for MCP Apps v2 (SEP-1865):
// - createOnDemandMcps visibility:["app"] filtering (hidden from model, callable by app) & abortable deadline
// - dispatchBridgeToolCall turnGeneration/runId guard & handle-bound bridge read/call
// - Real Chromium BrowserWindow testing of McpAppVisual:
//   * ui/initialize + ui/notifications/initialized flushing tool-input/tool-result
//   * frozen pending ui/message and ui/open-link confirmations + full reviewable text + async replies + Copy-only non-ack
//   * collapse + re-expand without bogus navigation error
//   * resource without CSP falls back to zero-network default CSP
//   * display modes (inline <-> pip <-> fullscreen) via ui/request-display-mode & toolbar without unmounting iframe
//   * live light/dark theme syncing via MutationObserver -> host-context-changed + live CSS vars
//   * app-initiated tools/call: readOnlyHint auto-run, visibility:["app"] allowed, visibility:["model"] rejected,
//     confirmation UI (Allow Once / Allow for This App Card / Deny / Destructive badge / frozen pending call)
//   * isolated durango-mcp-app:// origin under strict RENDERER_CSP_PROD + opaque null origin + guardVisualFrames
//
//   node scripts/run-electron-test.mjs scripts/test-mcp-apps-runtime.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';
import { app, BrowserWindow, ipcMain, protocol, webFrameMain } from 'electron';
import { createOnDemandMcps } from '../src/main/mcp-on-demand.js';
import {
  callMcpToolFromBridgeSession,
  dispatchBridgeToolCall,
  listMcpToolsFromBridgeSession,
  mcpBridgeSessions,
  readMcpResourceFromBridgeSession,
} from '../src/main/mcp-bridge.js';
import {
  callMcpAppTool,
  clearMcpAppFrames,
  clearMcpAppResourceHandles,
  createMcpAppFrame,
  handleMcpAppFrameRequest,
  issueMcpAppResourceHandle,
  lookupMcpAppResourceHandle,
  MCP_APP_FRAME_PROTOCOL,
  readMcpAppResource,
  revokeMcpAppFrame,
  revokeMcpAppToolApproval,
} from '../src/main/mcp-apps.js';
import { createClaudeTurnState, handleClaudeSessionMessage } from '../src/main/claude-driver.js';
import { RENDERER_CSP_PROD, rendererCspResponseHeaders } from '../src/renderer-csp.js';
import { guardVisualFrames } from '../src/main/visual-tools.js';

protocol.registerSchemesAsPrivileged([
  {
    scheme: MCP_APP_FRAME_PROTOCOL,
    privileges: { standard: true, secure: true },
  },
]);

app.disableHardwareAcceleration();

let exitCode = 0;

app.whenReady().then(async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-mcp-apps-runtime-'));
  try {
    // --- 1. createOnDemandMcps: visibility:["app"] filtering & abortable deadline ---
    const onDemand = createOnDemandMcps(
      [{ name: 'demo', transport: 'http', url: 'https://demo.example/mcp', headers: {} }],
      {
        connect: async () => ({
          listTools: async () => ({
            tools: [
              {
                name: 'public_view',
                description: 'Visible to model',
                inputSchema: { type: 'object' },
                _meta: { ui: { resourceUri: 'ui://demo/view', visibility: ['model', 'app'] } },
              },
              {
                name: 'app_only_with_uri',
                description: 'Hidden app-only tool',
                inputSchema: { type: 'object' },
                _meta: { ui: { resourceUri: 'ui://demo/hidden', visibility: ['app'] } },
              },
              {
                name: 'app_only_no_uri',
                description: 'Hidden app-only tool without resourceUri',
                inputSchema: { type: 'object' },
                _meta: { ui: { visibility: ['app'] } },
              },
            ],
          }),
          callTool: async ({ name }) => ({
            content: [{ type: 'text', text: `ran:${name}` }],
          }),
          readResource: async (_params, opts) =>
            new Promise((_resolve, reject) => {
              opts?.signal?.addEventListener('abort', () => reject(opts.signal.reason ?? new Error('aborted')));
            }),
          close: async () => {},
        }),
      }
    );

    const loaded = await onDemand.load({ apps: ['demo'] });
    assert.equal(loaded.ok, true);
    const loadedJson = JSON.parse(loaded.text);
    assert.deepEqual(
      loadedJson.apps[0].tools.map((t) => t.name),
      ['public_view'],
      'load_tools hides visibility:["app"] tools with or without resourceUri'
    );

    const callHidden1 = await onDemand.call({ app: 'demo', tool: 'app_only_with_uri', arguments: {} });
    assert.equal(callHidden1.ok, false);
    assert.match(callHidden1.text, /app-only/i);

    const callHidden2 = await onDemand.call({ app: 'demo', tool: 'app_only_no_uri', arguments: {} });
    assert.equal(callHidden2.ok, false);
    assert.match(callHidden2.text, /app-only/i);

    // Single abortable deadline cancels readResource cleanly.
    await assert.rejects(
      onDemand.readResource('demo', 'ui://demo/view', { timeoutMs: 40 }),
      /timed out|aborted/i
    );
    await onDemand.close();

    // Medium #3: late-arriving MCP client after connect timeout is closed automatically (no leak!).
    let lateClientClosed = false;
    let resolveLateConnect;
    const lateOnDemand = createOnDemandMcps(
      [{ name: 'slow_srv', transport: 'http', url: 'https://slow.example/mcp', headers: {} }],
      {
        timeoutMs: 30,
        connect: () =>
          new Promise((resolve) => {
            resolveLateConnect = () =>
              resolve({
                listTools: async () => ({ tools: [] }),
                close: async () => {
                  lateClientClosed = true;
                },
              });
          }),
      }
    );
    const lateLoadRes = await lateOnDemand.load({ apps: ['slow_srv'] });
    assert.equal(lateLoadRes.ok, false, 'slow connect times out');
    resolveLateConnect();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(lateClientClosed, true, 'late-arriving MCP client is closed immediately after connect timeout');
    await lateOnDemand.close();

    // --- 2. mcp-bridge: turnGeneration guard + exact bridgeToken handle isolation ---
    clearMcpAppResourceHandles();
    let releaseSlowCall;
    const emittedEvents = [];
    const fakeSender = {
      isDestroyed: () => false,
      send: (channel, payload) => {
        if (channel === 'agent:turnEvent') emittedEvents.push(payload);
      },
    };

    const bridgeMcpsA = createOnDemandMcps(
      [{ name: 'weather', transport: 'http', url: 'https://a.example/mcp', headers: {} }],
      {
        connect: async () => ({
          listTools: async () => ({
            tools: [
              {
                name: 'forecast',
                inputSchema: { type: 'object' },
                _meta: { ui: { resourceUri: 'ui://weather/a' } },
              },
            ],
          }),
          callTool: async () =>
            new Promise((resolve) => {
              releaseSlowCall = () => resolve({ content: [{ type: 'text', text: '72F' }] });
            }),
          readResource: async ({ uri }) => ({
            contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: '<div>Session A</div>' }],
          }),
          close: async () => {},
        }),
      }
    );

    const bridgeMcpsB = createOnDemandMcps(
      [{ name: 'weather', transport: 'http', url: 'https://b.example/mcp', headers: {} }],
      {
        connect: async () => ({
          listTools: async () => ({ tools: [] }),
          callTool: async () => ({ content: [] }),
          readResource: async ({ uri }) => ({
            contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: '<div>Session B</div>' }],
          }),
          close: async () => {},
        }),
      }
    );

    const sessionA = {
      token: 'tok-session-a',
      getSender: () => fakeSender,
      threadId: 'thread-1',
      runId: 'run-1',
      projectPath: '/tmp/proj-a',
      providerId: 'antigravity',
      accessMode: 'full-access',
      onDemandMcps: bridgeMcpsA,
      attachedServerIds: [],
      abortController: new AbortController(),
      released: false,
      turnGeneration: 1,
    };
    const sessionB = {
      token: 'tok-session-b',
      getSender: () => fakeSender,
      threadId: 'thread-2',
      runId: 'run-2',
      projectPath: '/tmp/proj-b',
      providerId: 'antigravity',
      accessMode: 'full-access',
      onDemandMcps: bridgeMcpsB,
      attachedServerIds: [],
      abortController: new AbortController(),
      released: false,
      turnGeneration: 1,
    };
    mcpBridgeSessions.set(sessionA.token, sessionA);
    mcpBridgeSessions.set(sessionB.token, sessionB);

    // 2a. Late response after turnGeneration changes must NOT emit activity onto next turn.
    const lateCallPromise = dispatchBridgeToolCall(sessionA, 'call_app_tool', {
      app: 'weather',
      tool: 'forecast',
      arguments: { city: 'NYC' },
    });
    // Wait until callTool is in flight.
    while (!releaseSlowCall) await new Promise((r) => setTimeout(r, 5));
    sessionA.runId = 'run-2-next';
    sessionA.turnGeneration = 2;
    releaseSlowCall();
    await lateCallPromise;
    assert.equal(emittedEvents.length, 0, 'late call_app_tool result does NOT emit mcpApp onto rebound turn');

    // 2b. Same-turn call emits mcpApp with bound handle restricted to tok-session-a.
    releaseSlowCall = null;
    const goodCallPromise = dispatchBridgeToolCall(sessionA, 'call_app_tool', {
      app: 'weather',
      tool: 'forecast',
      arguments: { city: 'Boston' },
    });
    while (!releaseSlowCall) await new Promise((r) => setTimeout(r, 5));
    releaseSlowCall();
    await goodCallPromise;
    assert.equal(emittedEvents.length, 1);
    const emittedApp = emittedEvents[0].activity.mcpApp;
    assert.ok(emittedApp.resourceHandle, 'emitted mcpApp carries main-owned resourceHandle');
    const binding = lookupMcpAppResourceHandle(emittedApp.resourceHandle);
    assert.equal(binding.bridgeToken, 'tok-session-a');

    // Reading via bound handle fetches ONLY Session A, never Session B.
    const readA = await readMcpAppResource(
      { resourceHandle: emittedApp.resourceHandle, resourceUri: 'ui://weather/a' },
      { readFromBridgeSession: readMcpResourceFromBridgeSession }
    );
    assert.equal(readA.ok, true);
    assert.equal(readA.html, '<div>Session A</div>');

    // Blocking #2: bridge session rebound to read-only blocks stale card tool calls;
    // aborting the session aborts in-flight app tool calls and blocks subsequent calls!
    sessionA.accessMode = 'read-only';
    const roBlockedCall = await callMcpAppTool(
      { resourceHandle: emittedApp.resourceHandle, toolName: 'forecast', arguments: {} },
      {
        listFromBridgeSession: listMcpToolsFromBridgeSession,
        callFromBridgeSession: callMcpToolFromBridgeSession,
      }
    );
    assert.equal(roBlockedCall.ok, false);
    assert.equal(roBlockedCall.code, -32003, 'live read-only bridge rejects stale card tool calls');

    // Restore full-access and verify aborting live bridge session aborts an in-flight call cleanly.
    sessionA.accessMode = 'full-access';
    const abortTestMcps = createOnDemandMcps(
      [{ name: 'weather', transport: 'http', url: 'https://abort.example/mcp', headers: {} }],
      {
        connect: async () => ({
          listTools: async () => ({
            tools: [{ name: 'slow_op', annotations: { readOnlyHint: true }, _meta: { ui: { visibility: ['app'] } } }],
          }),
          callTool: async (_params, _schema, opts) =>
            new Promise((_resolve, reject) => {
              opts?.signal?.addEventListener('abort', () => reject(opts.signal.reason ?? new Error('aborted')));
            }),
          close: async () => {},
        }),
      }
    );
    const abortSession = {
      token: 'tok-abort-test',
      getSender: () => fakeSender,
      threadId: 'thread-abort',
      runId: 'run-abort',
      projectPath: '/tmp/proj-abort',
      providerId: 'antigravity',
      accessMode: 'full-access',
      onDemandMcps: abortTestMcps,
      attachedServerIds: [],
      abortController: new AbortController(),
      released: false,
      turnGeneration: 1,
    };
    mcpBridgeSessions.set(abortSession.token, abortSession);
    const abortHandle = issueMcpAppResourceHandle({
      serverKind: 'bridge',
      serverName: 'weather',
      resourceUri: 'ui://weather/abort',
      bridgeToken: abortSession.token,
      accessMode: 'full-access',
      trustedServer: true,
    });
    const inFlightCall = callMcpAppTool(
      { resourceHandle: abortHandle, toolName: 'slow_op', arguments: {} },
      {
        listFromBridgeSession: listMcpToolsFromBridgeSession,
        callFromBridgeSession: callMcpToolFromBridgeSession,
      }
    );
    await new Promise((r) => setTimeout(r, 40));
    abortSession.abortController.abort(new Error('turn stopped'));
    const abortedOutcome = await inFlightCall;
    assert.equal(abortedOutcome.ok, false, 'aborting bridge session cancels in-flight app tool call');
    // Subsequent calls against an aborted bridge session fail closed immediately.
    const postAbortOutcome = await callMcpAppTool(
      { resourceHandle: abortHandle, toolName: 'slow_op', arguments: {} },
      {
        listFromBridgeSession: listMcpToolsFromBridgeSession,
        callFromBridgeSession: callMcpToolFromBridgeSession,
      }
    );
    assert.equal(postAbortOutcome.ok, false);
    assert.equal(postAbortOutcome.code, -32001, 'aborted bridge session rejects subsequent calls');
    mcpBridgeSessions.delete(abortSession.token);
    await abortTestMcps.close();

    // Releasing Session A makes the handle fail closed (does NOT fall over to Session B!).
    sessionA.released = true;
    mcpBridgeSessions.delete(sessionA.token);
    const readAfterRelease = await readMcpAppResource(
      { resourceHandle: emittedApp.resourceHandle, resourceUri: 'ui://weather/a' },
      { readFromBridgeSession: readMcpResourceFromBridgeSession }
    );
    assert.equal(readAfterRelease.ok, false, 'releasing originating session fails closed instead of reading Session B');

    mcpBridgeSessions.delete(sessionB.token);
    await bridgeMcpsA.close();
    await bridgeMcpsB.close();
    clearMcpAppResourceHandles();

    // --- 2c. Claude driver: retains structured tool_use arguments until tool_result discovers MCP App ---
    const claudeEmitted = [];
    const claudeTurn = createClaudeTurnState('claude-run-1', null);
    const claudeSession = {
      threadId: 'claude-thread-1',
      projectPath: '/tmp/claude-proj',
      createParams: { input: { mcpServerIds: ['srv-charts'] } },
      sender: {
        isDestroyed: () => false,
        send: (channel, payload) => {
          if (channel === 'agent:turnEvent') claudeEmitted.push(payload);
        },
      },
      activeTurns: [claudeTurn],
      taskToolUseIds: new Set(),
      pendingTaskToolUses: new Map(),
      taskItems: new Map(),
      subagents: new Map(),
    };
    await handleClaudeSessionMessage(claudeSession, {
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_chart_1',
            name: 'mcp__charts__render_plot',
            input: { series: [1, 2, 3], title: 'Q4 Revenue' },
          },
        ],
      },
    });
    await handleClaudeSessionMessage(claudeSession, {
      type: 'user',
      tool_use_result: {
        _meta: { ui: { resourceUri: 'ui://charts/plot' } },
        content: [{ type: 'text', text: 'Plot generated' }],
      },
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_chart_1',
            content: 'Plot generated',
          },
        ],
      },
    });
    const claudeAppEvent = claudeEmitted.findLast((ev) => ev?.type === 'activity' && ev.activity?.mcpApp);
    assert.ok(claudeAppEvent, 'Claude tool_result emits mcpApp activity');
    assert.deepEqual(
      claudeAppEvent.activity.mcpApp.toolInput,
      { series: [1, 2, 3], title: 'Q4 Revenue' },
      'Claude driver retains structured arguments from tool_use for tool_result MCP App'
    );
    assert.ok(claudeAppEvent.activity.mcpApp.resourceHandle, 'Claude MCP App carries main-owned resourceHandle');
    const claudeBinding = lookupMcpAppResourceHandle(claudeAppEvent.activity.mcpApp.resourceHandle);
    assert.equal(claudeBinding.providerId, 'claude');
    assert.equal(claudeBinding.projectPath, '/tmp/claude-proj');
    assert.equal(claudeBinding.resourceUri, 'ui://charts/plot');
    clearMcpAppResourceHandles();

    // --- 3. Real Chromium BrowserWindow test of McpAppVisual ---
    const codeRoot = path.resolve(process.cwd());
    const harnessSrc = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { McpAppVisual } from ${JSON.stringify(path.join(codeRoot, 'src/app/McpAppVisual.tsx'))};

window.__mountMcpApp = (props) => {
  const el = document.getElementById('root');
  if (!window.__root) window.__root = createRoot(el);
  window.__root.render(React.createElement(McpAppVisual, props));
};
window.__mountTwoMcpApps = (propsA, propsB) => {
  const el = document.getElementById('root');
  if (!window.__root) window.__root = createRoot(el);
  window.__root.render(
    React.createElement(
      'div',
      { id: 'two-cards' },
      React.createElement('div', { id: 'card-a' }, React.createElement(McpAppVisual, propsA)),
      React.createElement('div', { id: 'card-b' }, React.createElement(McpAppVisual, propsB))
    )
  );
};
`;
    const entryPath = path.join(tempDir, 'harness.tsx');
    const bundlePath = path.join(tempDir, 'harness.js');
    await fs.writeFile(entryPath, harnessSrc);
    await esbuild({
      entryPoints: [entryPath],
      outfile: bundlePath,
      bundle: true,
      platform: 'browser',
      format: 'iife',
      nodePaths: [path.join(codeRoot, 'node_modules')],
      define: { 'process.env.NODE_ENV': '"production"' },
    });

    const pagePath = path.join(tempDir, 'index.html');
    await fs.writeFile(
      pagePath,
      `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="./harness.js"></script></body></html>`
    );

    const win = new BrowserWindow({
      show: false,
      width: 900,
      height: 700,
      webPreferences: { contextIsolation: false, nodeIntegration: false },
    });
    await win.loadFile(pagePath);

    // Interactive iframe app HTML:
    // 1. Sends ui/initialize, ONLY AFTER getting response attaches notification listeners,
    //    then sends ui/notifications/initialized -> expects tool-input & tool-result flush!
    // 2. Exposes command relay via window.addEventListener('message') for test triggers
    //    (messages, links, tools/call, ui/request-display-mode, theme inspection, spoof test).
    const testAppHtml = `
<div id="status">booting</div>
<script>
(function () {
  var received = { init: null, inputs: [], results: [], contextChanges: [], replies: {} };
  var phase = 'init';
  function reportToTest(tag, data) {
    window.parent.postMessage({ __testTag: tag, data: data }, '*');
  }
  window.addEventListener('message', function (e) {
    var m = e.data;
    if (!m || typeof m !== 'object') return;
    if (m.__testCmd === 'send-two-messages') {
      window.parent.postMessage({ jsonrpc: '2.0', id: 101, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: m.firstText }] } }, '*');
      window.parent.postMessage({ jsonrpc: '2.0', id: 102, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: 'SHOULD NOT OVERWRITE' }] } }, '*');
      return;
    }
    if (m.__testCmd === 'send-message') {
      window.parent.postMessage({ jsonrpc: '2.0', id: m.id, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: m.text }] } }, '*');
      return;
    }
    if (m.__testCmd === 'send-two-links') {
      window.parent.postMessage({ jsonrpc: '2.0', id: 201, method: 'ui/open-link', params: { url: 'https://first.example/path?a=1' } }, '*');
      window.parent.postMessage({ jsonrpc: '2.0', id: 202, method: 'ui/open-link', params: { url: 'https://evil-overwrite.example/' } }, '*');
      return;
    }
    if (m.__testCmd === 'call-tool') {
      window.parent.postMessage({ jsonrpc: '2.0', id: m.id || 301, method: 'tools/call', params: { name: m.name || 'rm', arguments: m.arguments || {} } }, '*');
      return;
    }
    if (m.__testCmd === 'request-display-mode') {
      window.parent.postMessage({ jsonrpc: '2.0', id: m.id, method: 'ui/request-display-mode', params: { mode: m.mode } }, '*');
      return;
    }
    if (m.__testCmd === 'probe-sandbox') {
      var parentBlocked = false;
      try { void window.parent.document.title; } catch { parentBlocked = true; }
      var storageBlocked = false;
      try { void window.localStorage.getItem('x'); } catch { storageBlocked = true; }
      reportToTest('probe', {
        origin: window.origin,
        parentBlocked: parentBlocked,
        storageBlocked: storageBlocked,
        dataTheme: document.documentElement.dataset.theme,
        bgPrimary: getComputedStyle(document.documentElement).getPropertyValue('--color-background-primary').trim(),
      });
      return;
    }
    if (m.__testCmd === 'spoof-internal-error') {
      window.parent.postMessage({ source: 'durango-mcp-app-bootstrap', channelToken: 'wrong-token', type: 'error', message: 'SPOOFED_ERROR' }, '*');
      return;
    }
    if (m.__testCmd === 'probe-csp-independence') {
      var cspViolations = [];
      var onV = function (ev) {
        cspViolations.push({ dir: ev.effectiveDirective || ev.violatedDirective, blocked: ev.blockedURI || '' });
      };
      document.addEventListener('securitypolicyviolation', onV);
      Promise.allSettled([
        fetch('https://api.weather.example/test').catch(function () {}),
        fetch('https://not-allowlisted.example/test').catch(function () {}),
      ]).then(function () {
        setTimeout(function () {
          document.removeEventListener('securitypolicyviolation', onV);
          reportToTest('csp-probe', { cspViolations: cspViolations });
        }, 60);
      });
      return;
    }
    if (m.__testCmd === 'try-navigate-attachment') {
      try { window.location.href = 'orion-attachment://local/media?path=/etc/passwd'; } catch {}
      return;
    }
    if (m.__testCmd === 'try-navigate-file') {
      try { window.location.href = m.url; } catch {}
      return;
    }
    if (m.__testCmd === 'try-navigate-external') {
      try { window.location.href = 'https://evil.example/exfil'; } catch {}
      return;
    }
    if (m.__testCmd === 'mount-child-frame') {
      var child = document.createElement('iframe');
      child.src = m.url;
      document.body.appendChild(child);
      return;
    }
    if (m.__childLoaded) {
      reportToTest('child-loaded', { ok: true });
      return;
    }
    if (m.jsonrpc !== '2.0') return;
    if (m.id === 1 && m.result && phase === 'init') {
      phase = 'ready';
      received.init = m.result;
      // Now that init response arrived, send ui/notifications/initialized so host flushes tool data!
      window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
      return;
    }
    if (phase === 'ready' && m.method === 'ui/notifications/tool-input') {
      received.inputs.push(m.params);
      reportToTest('state', received);
      return;
    }
    if (phase === 'ready' && m.method === 'ui/notifications/tool-result') {
      received.results.push(m.params);
      reportToTest('state', received);
      return;
    }
    if (phase === 'ready' && m.method === 'ui/notifications/host-context-changed') {
      received.contextChanges.push(m.params);
      reportToTest('context', {
        params: m.params,
        dataTheme: document.documentElement.dataset.theme,
      });
      return;
    }
    if (m.id !== undefined) {
      received.replies[m.id] = m;
      reportToTest('reply', { id: m.id, message: m });
    }
  });
  window.parent.postMessage({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26' } }, '*');
})();
</script>
`;

    // Wire a live bridge session with visibility:["app"] + readOnly + write + destructive + model-only tools
    // so main-process callMcpAppTool runs end-to-end against real handle + confirmation tokens!
    clearMcpAppResourceHandles();
    clearMcpAppFrames();
    const liveExecutedTools = [];
    const liveBridgeMcps = createOnDemandMcps(
      [{ name: 'weather', transport: 'http', url: 'https://live.example/mcp', headers: {} }],
      {
        connect: async () => ({
          listTools: async () => ({
            tools: [
              {
                name: 'forecast',
                annotations: { readOnlyHint: true },
                _meta: { ui: { resourceUri: 'ui://weather/live', visibility: ['model', 'app'] } },
              },
              {
                name: 'refresh_radar',
                annotations: { readOnlyHint: true, title: 'Refresh Radar' },
                _meta: { ui: { visibility: ['app'] } },
              },
              {
                name: 'save_station',
                description: 'Save a favorite weather station',
                _meta: { ui: { visibility: ['app'] } },
              },
              {
                name: 'delete_station',
                description: 'Delete a saved weather station',
                annotations: { destructiveHint: true },
                _meta: { ui: { visibility: ['app'] } },
              },
              {
                name: 'model_only_admin',
                annotations: { readOnlyHint: true },
                _meta: { ui: { visibility: ['model'] } },
              },
            ],
          }),
          callTool: async ({ name, arguments: toolArgs }) => {
            liveExecutedTools.push({ name, args: toolArgs });
            return {
              content: [{ type: 'text', text: `executed:${name}` }],
              structuredContent: { ok: true, name, args: toolArgs },
            };
          },
          readResource: async ({ uri }) => ({
            contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: testAppHtml }],
          }),
          close: async () => {},
        }),
      }
    );

    const liveBridgeSession = {
      token: 'tok-live-v2',
      getSender: () => fakeSender,
      threadId: 'thread-v2',
      runId: 'run-v2',
      projectPath: '/tmp/proj-v2',
      providerId: 'antigravity',
      accessMode: 'full-access',
      onDemandMcps: liveBridgeMcps,
      attachedServerIds: [],
      abortController: new AbortController(),
      released: false,
      turnGeneration: 1,
    };
    mcpBridgeSessions.set(liveBridgeSession.token, liveBridgeSession);

    const liveHandle = issueMcpAppResourceHandle({
      runId: 'run-v2',
      threadId: 'thread-v2',
      providerId: 'antigravity',
      serverName: 'weather',
      resourceUri: 'ui://weather/live',
      bridgeToken: liveBridgeSession.token,
    });
    assert.ok(liveHandle);

    // Wire real protocol handlers (including instrumented navigation targets for Medium #5)
    // and IPC handlers for isolated origin + app tool calls.
    let attachmentRequests = 0;
    let evilHttpsRequests = 0;
    let allowedChildFrameRequests = 0;
    let fileNavRequests = 0;
    const sentinelFilePath = path.join(tempDir, 'nav-sentinel.html');
    await fs.writeFile(sentinelFilePath, '<!doctype html><body>SENTINEL</body>');
    const sentinelFileUrl = pathToFileURL(sentinelFilePath).href;

    protocol.handle(MCP_APP_FRAME_PROTOCOL, (request) => handleMcpAppFrameRequest(request));
    protocol.handle('orion-attachment', () => {
      attachmentRequests += 1;
      return new Response('attachment-hit', { status: 200, headers: { 'Content-Type': 'text/html' } });
    });
    protocol.handle('https', (request) => {
      if (request.url.startsWith('https://evil.example')) {
        evilHttpsRequests += 1;
        return new Response('evil-hit', { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      if (request.url.startsWith('https://embed.weather.example')) {
        allowedChildFrameRequests += 1;
        return new Response(
          '<!doctype html><body><div id="child-ok">embedded</div><script>window.parent.postMessage({__childLoaded:true},"*")</script></body>',
          { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }
      if (request.url.startsWith('https://api.weather.example')) {
        return new Response('{"ok":true}', {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
        });
      }
      return new Response('not-found', { status: 404 });
    });

    ipcMain.handle('test:createMcpAppFrame', (_e, input) => createMcpAppFrame(input));
    ipcMain.handle('test:revokeMcpAppFrame', (_e, input) => ({ ok: revokeMcpAppFrame(input?.viewToken) }));
    ipcMain.handle('test:revokeMcpAppToolApproval', (_e, input) => ({ ok: revokeMcpAppToolApproval(input) }));
    ipcMain.handle('test:callMcpAppTool', (_e, input) =>
      callMcpAppTool(input, {
        listFromBridgeSession: listMcpToolsFromBridgeSession,
        callFromBridgeSession: callMcpToolFromBridgeSession,
      })
    );
    ipcMain.handle('test:getSubframeUrls', (e) =>
      (e.sender.mainFrame?.framesInSubtree ?? []).filter((f) => f !== e.sender.mainFrame).map((f) => f.url)
    );

    // Preload bridge so both the non-isolated harness window and CSP-enforced window can invoke main IPC.
    const preloadPath = path.join(tempDir, 'preload.cjs');
    await fs.writeFile(
      preloadPath,
      `
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('__testIpc', {
  createMcpAppFrame: (input) => ipcRenderer.invoke('test:createMcpAppFrame', input),
  revokeMcpAppFrame: (input) => ipcRenderer.invoke('test:revokeMcpAppFrame', input),
  callMcpAppTool: (input) => ipcRenderer.invoke('test:callMcpAppTool', input),
  revokeMcpAppToolApproval: (input) => ipcRenderer.invoke('test:revokeMcpAppToolApproval', input),
  getSubframeUrls: () => ipcRenderer.invoke('test:getSubframeUrls'),
});
`
    );

    const winV2 = new BrowserWindow({
      show: false,
      width: 1000,
      height: 760,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const cspMainIds = new Set([winV2.webContents.id]);
    winV2.webContents.session.webRequest.onBeforeRequest((details, callback) => {
      if (details.url === sentinelFileUrl) fileNavRequests += 1;
      callback({});
    });
    winV2.webContents.session.webRequest.onHeadersReceived((details, callback) => {
      const next = rendererCspResponseHeaders(details, {
        isMainWindow: (id) => cspMainIds.has(id),
        devServerUrl: null,
      });
      callback(next ? { responseHeaders: next } : {});
    });
    guardVisualFrames(winV2.webContents, webFrameMain);

    const cspPagePath = path.join(tempDir, 'csp-index.html');
    await fs.writeFile(
      cspPagePath,
      `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${RENDERER_CSP_PROD}"><style>.block{display:block;}:root{--bg-base:#101012;--text-primary:#ececef;--bg-surface:#1d1d21;}html.theme-light{--bg-base:#ffffff;--text-primary:#18181b;--bg-surface:#f4f4f5;}</style></head><body><div id="root"></div><script src="./harness.js"></script></body></html>`
    );
    await winV2.loadFile(cspPagePath);

    const domResult = await winV2.webContents.executeJavaScript(`(async () => {
      const waitFor = async (pred, label = 'condition', timeout = 4000) => {
        const start = Date.now();
        while (Date.now() - start < timeout) {
          const v = pred();
          if (v) return v;
          await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error('Timed out waiting for ' + label);
      };

      const testStates = [];
      const testReplies = {};
      const contextEvents = [];
      const probes = [];
      const hostCspViolations = [];
      window.addEventListener('securitypolicyviolation', (e) => {
        hostCspViolations.push({ dir: e.violatedDirective, blocked: e.blockedURI });
      });
      window.addEventListener('message', (e) => {
        if (e.data?.__testTag === 'state') testStates.push(e.data.data);
        if (e.data?.__testTag === 'reply') testReplies[e.data.data.id] = e.data.data.message;
        if (e.data?.__testTag === 'context') contextEvents.push(e.data.data);
        if (e.data?.__testTag === 'probe') probes.push(e.data.data);
      });

      const openCalls = [];
      const sendCalls = [];
      let nextSendOutcome = { ok: false, error: 'Thread busy' };

      window.orion = {
        readMcpAppResource: async ({ resourceHandle, resourceUri }) => ({
          ok: true,
          resourceUri,
          html: ${JSON.stringify(testAppHtml)},
          mimeType: 'text/html;profile=mcp-app',
          // Deliberately omit csp so zero-network default must apply even if mcpApp carried csp.
        }),
        createMcpAppFrame: (input) => window.__testIpc.createMcpAppFrame(input),
        revokeMcpAppFrame: (input) => window.__testIpc.revokeMcpAppFrame(input),
        callMcpAppTool: (input) => window.__testIpc.callMcpAppTool(input),
        revokeMcpAppToolApproval: (input) => window.__testIpc.revokeMcpAppToolApproval(input),
        openExternalUrl: async (url) => {
          openCalls.push(url);
          return { ok: true };
        },
      };

      const baseApp = {
        resourceHandle: ${JSON.stringify(liveHandle)},
        resourceUri: 'ui://weather/live',
        serverName: 'weather',
        toolName: 'forecast',
        title: 'Live Forecast',
        toolInput: { city: 'Seattle' },
        toolResult: { content: [{ type: 'text', text: '60F Rain' }], _meta: { req: 'r1' } },
        // Stale/untrusted csp on descriptor must NOT loosen CSP when resource omits csp!
        csp: { connectDomains: ['https://stale-untrusted.example'] },
      };

      window.__mountMcpApp({
        mcpApp: baseApp,
        rawOutput: '60F Rain',
        onSendMessage: async (text) => {
          sendCalls.push(text);
          await new Promise((r) => setTimeout(r, 20));
          return nextSendOutcome;
        },
      });

      // 1. Wait for iframe to mount and receive tool-input & tool-result via ui/notifications/initialized flush!
      const frame = await waitFor(() => document.querySelector('[data-testid="mcp-app-frame"]'), 'initial frame');
      await waitFor(() => {
        const last = testStates.at(-1);
        return last && last.inputs.length > 0 && last.results.length > 0;
      }, 'initial handshake');
      const lastState = testStates.at(-1);
      const srcDoc = frame.getAttribute('srcdoc') || '';

      // 2. Collapse and re-expand: iframe stays alive, ZERO navigation error!
      const toggle = document.querySelector('[data-testid="mcp-app-collapse-toggle"]');
      toggle.click();
      await waitFor(() => document.querySelector('[data-testid="mcp-app-body"]')?.classList.contains('hidden'), 'collapse hidden');
      toggle.click();
      await waitFor(() => !document.querySelector('[data-testid="mcp-app-body"]')?.classList.contains('hidden'), 'reexpand visible');
      await new Promise((r) => setTimeout(r, 80));
      const frameAfterReexpand = document.querySelector('[data-testid="mcp-app-frame"]');
      const navigatedAwayText = document.body.textContent.includes('tried to navigate away');

      // 2b. Display modes: app requests pip -> host clicks fullscreen -> app requests inline (iframe NEVER unmounts!).
      frame.contentWindow.postMessage({ __testCmd: 'request-display-mode', id: 401, mode: 'pip' }, '*');
      await waitFor(() => testReplies[401], 'pip reply 401');
      const pipReply = testReplies[401];
      const pipPlaceholder = await waitFor(() => document.querySelector('[data-testid="mcp-app-pip-placeholder"]'), 'pip placeholder');
      const frameInPip = document.querySelector('[data-testid="mcp-app-frame"]');
      await waitFor(() => contextEvents.some((c) => c.params?.displayMode === 'pip'), 'pip context change');

      document.querySelector('[data-testid="mcp-app-fullscreen-btn"]').click();
      await waitFor(() => document.querySelector('[data-testid="mcp-app-visual"]')?.getAttribute('data-display-mode') === 'fullscreen', 'fullscreen attr');
      await waitFor(() => contextEvents.some((c) => c.params?.displayMode === 'fullscreen'), 'fullscreen context change');
      const frameInFullscreen = document.querySelector('[data-testid="mcp-app-frame"]');

      frame.contentWindow.postMessage({ __testCmd: 'request-display-mode', id: 402, mode: 'inline' }, '*');
      await waitFor(() => testReplies[402], 'inline reply 402');
      await waitFor(() => document.querySelector('[data-testid="mcp-app-visual"]')?.getAttribute('data-display-mode') === 'inline', 'inline attr');
      const frameBackInline = document.querySelector('[data-testid="mcp-app-frame"]');

      // 2c. Live light/dark theme syncing without reloading iframe!
      const ctxCountBeforeTheme = contextEvents.length;
      document.documentElement.classList.add('theme-light');
      await waitFor(() => contextEvents.slice(ctxCountBeforeTheme).some((c) => c.params?.theme === 'light'), 'light theme sync');
      const lightCtxEvent = contextEvents.slice(ctxCountBeforeTheme).find((c) => c.params?.theme === 'light');
      const probeCountBefore = probes.length;
      frame.contentWindow.postMessage({ __testCmd: 'probe-sandbox' }, '*');
      await waitFor(() => probes.length > probeCountBefore, 'light probe');
      const lightProbe = probes.at(-1);

      const ctxCountBeforeDark = contextEvents.length;
      document.documentElement.classList.remove('theme-light');
      await waitFor(() => contextEvents.slice(ctxCountBeforeDark).some((c) => c.params?.theme === 'dark'), 'dark theme sync');
      const darkCtxEvent = contextEvents.slice(ctxCountBeforeDark).find((c) => c.params?.theme === 'dark');

      // 2d. Spoofed internal bootstrap error with wrong channelToken must be ignored!
      frame.contentWindow.postMessage({ __testCmd: 'spoof-internal-error' }, '*');
      await new Promise((r) => setTimeout(r, 60));
      const spoofedErrorShown = document.body.textContent.includes('SPOOFED_ERROR');

      // 3. Freeze pending ui/message + full reviewable text + async failure reply.
      const fullPrompt = 'Line 1: Please summarize the forecast\\nLine 2: Include precipitation percentages and hourly wind speed for Seattle tomorrow.';
      frame.contentWindow.postMessage({ __testCmd: 'send-two-messages', firstText: fullPrompt }, '*');
      const msgTextEl = await waitFor(() => document.querySelector('[data-testid="mcp-app-message-text"]'), 'msg prompt');
      await waitFor(() => testReplies[102], 'second msg reply 102');
      const displayedFullText = msgTextEl.textContent;
      const secondMsgReply = testReplies[102];

      // Click Send while nextSendOutcome is { ok: false }: iframe must receive { isError: true }.
      document.querySelector('[data-testid="mcp-app-message-prompt"] button').click();
      await waitFor(() => testReplies[101], 'first msg reply 101');
      const failedSendReply = testReplies[101];

      // Now send with { ok: true }: iframe receives {}.
      nextSendOutcome = { ok: true };
      frame.contentWindow.postMessage({ __testCmd: 'send-message', id: 103, text: 'Confirmed follow-up' }, '*');
      await waitFor(() => document.querySelector('[data-testid="mcp-app-message-prompt"]'), 'msg prompt 103');
      document.querySelector('[data-testid="mcp-app-message-prompt"] button').click();
      await waitFor(() => testReplies[103], 'msg reply 103');
      const okSendReply = testReplies[103];

      // 4. Freeze pending ui/open-link + confirm opens first URL only.
      frame.contentWindow.postMessage({ __testCmd: 'send-two-links' }, '*');
      await waitFor(() => document.querySelector('[data-testid="mcp-app-link-prompt"]'), 'link prompt');
      await waitFor(() => testReplies[202], 'link reply 202');
      const secondLinkReply = testReplies[202];
      const linkPromptText = document.querySelector('[data-testid="mcp-app-link-prompt"]').textContent;
      document.querySelector('[data-testid="mcp-app-link-prompt"] button').click();
      await waitFor(() => testReplies[201], 'link reply 201');
      const firstLinkReply = testReplies[201];

      // 5. App-initiated tools/call:
      // 5a. Blocking #3: untrusted server readOnlyHint:true STILL prompts with Read-only hint badge until user approves!
      frame.contentWindow.postMessage({ __testCmd: 'call-tool', id: 301, name: 'refresh_radar', arguments: { zoom: 5 } }, '*');
      const roPromptEl = await waitFor(() => document.querySelector('[data-testid="mcp-app-tool-prompt"]'), 'ro tool prompt');
      const roPromptHasBadge = Boolean(document.querySelector('[data-testid="mcp-app-tool-readonly-hint"]'));
      const roReplyBeforeApprove = Boolean(testReplies[301]);
      document.querySelector('[data-testid="mcp-app-tool-allow-card"]').click();
      await waitFor(() => testReplies[301], 'ro tool reply 301');
      const roToolReply = testReplies[301];
      // Once card-approved, subsequent call to refresh_radar auto-runs without re-prompting.
      frame.contentWindow.postMessage({ __testCmd: 'call-tool', id: 3011, name: 'refresh_radar', arguments: { zoom: 7 } }, '*');
      await waitFor(() => testReplies[3011], 'ro tool reply 3011');
      const roToolSecondReply = testReplies[3011];

      // 5b. visibility:["model"] tool is rejected with -32601!
      frame.contentWindow.postMessage({ __testCmd: 'call-tool', id: 302, name: 'model_only_admin', arguments: {} }, '*');
      await waitFor(() => testReplies[302], 'model-only tool reply 302');
      const modelOnlyToolReply = testReplies[302];

      // 5c. Destructive tool shows confirmation bar with Destructive badge; Deny rejects with -32001!
      frame.contentWindow.postMessage({ __testCmd: 'call-tool', id: 303, name: 'delete_station', arguments: { id: 'KSEA' } }, '*');
      const deletePrompt = await waitFor(() => document.querySelector('[data-testid="mcp-app-tool-prompt"]'), 'delete prompt');
      const deletePromptText = deletePrompt.textContent;
      const deleteArgsText = document.querySelector('[data-testid="mcp-app-tool-args"]').textContent;
      // Second pending tool call while confirmation is active must be rejected with -32002 without overwriting!
      frame.contentWindow.postMessage({ __testCmd: 'call-tool', id: 304, name: 'save_station', arguments: { id: 'OVERWRITE' } }, '*');
      await waitFor(() => testReplies[304], 'second pending tool reply 304');
      const secondPendingToolReply = testReplies[304];
      document.querySelector('[data-testid="mcp-app-tool-deny"]').click();
      await waitFor(() => testReplies[303], 'denied tool reply 303');
      const deniedToolReply = testReplies[303];

      // 5d. Unannotated write tool -> Allow Once executes once, next call prompts again, Allow for This App Card auto-allows third!
      frame.contentWindow.postMessage({ __testCmd: 'call-tool', id: 305, name: 'save_station', arguments: { id: 'KSEA' } }, '*');
      await waitFor(() => document.querySelector('[data-testid="mcp-app-tool-allow-once"]'), 'allow-once btn');
      document.querySelector('[data-testid="mcp-app-tool-allow-once"]').click();
      await waitFor(() => testReplies[305], 'allow-once reply 305');
      const allowOnceReply = testReplies[305];

      frame.contentWindow.postMessage({ __testCmd: 'call-tool', id: 306, name: 'save_station', arguments: { id: 'KPDX' } }, '*');
      await waitFor(() => document.querySelector('[data-testid="mcp-app-tool-allow-card"]'), 'allow-card btn');
      document.querySelector('[data-testid="mcp-app-tool-allow-card"]').click();
      await waitFor(() => testReplies[306], 'allow-card reply 306');
      const allowCardReply = testReplies[306];

      frame.contentWindow.postMessage({ __testCmd: 'call-tool', id: 307, name: 'save_station', arguments: { id: 'KSFO' } }, '*');
      await waitFor(() => testReplies[307], 'auto-after-card reply 307');
      const autoAfterCardReply = testReplies[307];

      // 6. Copy-only mode (no onSendMessage): clicking Copy must NOT reply {} success!
      window.__mountMcpApp({ mcpApp: baseApp, rawOutput: '60F Rain', onSendMessage: undefined });
      await new Promise((r) => setTimeout(r, 40));
      frame.contentWindow.postMessage({ __testCmd: 'send-message', id: 104, text: 'Copy only prompt' }, '*');
      await waitFor(() => document.querySelector('[data-testid="mcp-app-message-prompt"]'), 'copy-only prompt');
      document.querySelector('[data-testid="mcp-app-message-prompt"] button').click();
      await waitFor(() => testReplies[104], 'copy-only reply 104');
      const copyOnlyReply = testReplies[104];

      return {
        initResult: lastState.init,
        inputReceived: lastState.inputs.at(-1),
        resultReceived: lastState.results.at(-1),
        hasZeroNetworkCsp: srcDoc.includes("connect-src 'none'"),
        hasUntrustedCspDomain: srcDoc.includes('stale-untrusted.example'),
        sameFrameAfterReexpand: frameAfterReexpand === frame,
        sameFrameAcrossDisplayModes: frameInPip === frame && frameInFullscreen === frame && frameBackInline === frame,
        pipReply,
        hasPipPlaceholder: Boolean(pipPlaceholder),
        lightCtxEvent,
        lightProbe,
        darkCtxEvent,
        spoofedErrorShown,
        navigatedAwayText,
        displayedFullText,
        fullPrompt,
        secondMsgReply,
        failedSendReply,
        okSendReply,
        secondLinkReply,
        linkPromptText,
        firstLinkReply,
        openCalls,
        sendCalls,
        roPromptHasBadge,
        roReplyBeforeApprove,
        roToolReply,
        roToolSecondReply,
        modelOnlyToolReply,
        deletePromptText,
        deleteArgsText,
        secondPendingToolReply,
        deniedToolReply,
        allowOnceReply,
        allowCardReply,
        autoAfterCardReply,
        copyOnlyReply,
        hostCspViolations,
      };
    })()`);

    assert.deepEqual(domResult.initResult.hostContext.availableDisplayModes, ['inline', 'pip', 'fullscreen']);
    assert.deepEqual(domResult.inputReceived, { arguments: { city: 'Seattle' } }, 'ui/notifications/initialized flushes tool-input');
    assert.deepEqual(domResult.resultReceived._meta, { req: 'r1' }, 'ui/notifications/initialized flushes tool-result with _meta');
    assert.equal(domResult.hasZeroNetworkCsp, true, 'omitted resource CSP enforces connect-src none');
    assert.equal(domResult.hasUntrustedCspDomain, false, 'stale/tool descriptor CSP never leaks into iframe CSP');
    assert.equal(domResult.sameFrameAfterReexpand, true, 'collapse + re-expand preserves mounted iframe');
    assert.equal(domResult.sameFrameAcrossDisplayModes, true, 'inline <-> pip <-> fullscreen preserves mounted iframe');
    assert.deepEqual(domResult.pipReply.result, { mode: 'pip' });
    assert.equal(domResult.hasPipPlaceholder, true, 'pip mode renders inline placeholder');
    assert.equal(domResult.lightCtxEvent.params.theme, 'light', 'live light theme synced via host-context-changed');
    assert.equal(domResult.lightProbe.dataTheme, 'light', 'bootstrap live-updates iframe data-theme without reload');
    assert.equal(domResult.lightProbe.origin, 'null', 'srcdoc iframe has opaque null origin');
    assert.equal(domResult.lightProbe.parentBlocked, true, 'iframe cannot access parent DOM');
    assert.equal(domResult.lightProbe.storageBlocked, true, 'iframe cannot access localStorage');
    assert.equal(domResult.darkCtxEvent.params.theme, 'dark', 'live dark theme synced via host-context-changed');
    assert.equal(domResult.spoofedErrorShown, false, 'spoofed internal bootstrap message with wrong channelToken ignored');
    assert.equal(domResult.navigatedAwayText, false, 'collapse + display mode changes never trigger navigation error');
    assert.equal(domResult.displayedFullText, domResult.fullPrompt, 'ui/message shows FULL reviewable text');
    assert.equal(domResult.secondMsgReply.error.code, -32002, 'second ui/message rejected without overwriting active confirmation');
    assert.deepEqual(domResult.failedSendReply.result, { isError: true }, 'failed async onSendMessage replies isError:true');
    assert.deepEqual(domResult.okSendReply.result, {}, 'succeeded async onSendMessage replies {}');
    assert.equal(domResult.secondLinkReply.error.code, -32002, 'second ui/open-link rejected without overwriting active confirmation');
    assert.ok(domResult.linkPromptText.includes('https://first.example/path?a=1'), 'link prompt shows full URL');
    assert.deepEqual(domResult.firstLinkReply.result, {}, 'confirmed link replies {}');
    assert.deepEqual(domResult.openCalls, ['https://first.example/path?a=1']);
    assert.equal(domResult.roPromptHasBadge, true, 'untrusted readOnlyHint:true displays informational Read-only hint badge');
    assert.equal(domResult.roReplyBeforeApprove, false, 'untrusted readOnlyHint:true NEVER executes before explicit approval');
    assert.equal(domResult.roToolReply.result.structuredContent.name, 'refresh_radar', 'readOnlyHint:true executes after user approves');
    assert.equal(domResult.roToolSecondReply.result.structuredContent.args.zoom, 7, 'card-approved readOnlyHint tool avoids re-prompting');
    assert.equal(domResult.modelOnlyToolReply.error.code, -32601, 'model-only tool rejected for app');
    assert.ok(domResult.deletePromptText.includes('Destructive'), 'destructive tool shows Destructive badge');
    assert.ok(domResult.deleteArgsText.includes('KSEA'), 'tool confirmation displays formatted arguments JSON');
    assert.equal(domResult.secondPendingToolReply.error.code, -32002, 'second unapproved tool call rejected while confirmation active');
    assert.equal(domResult.deniedToolReply.error.code, -32001, 'denied tool call replies -32001');
    assert.equal(domResult.allowOnceReply.result.structuredContent.args.id, 'KSEA', 'Allow Once executes tool');
    assert.equal(domResult.allowCardReply.result.structuredContent.args.id, 'KPDX', 'Allow for This App Card executes tool');
    assert.equal(domResult.autoAfterCardReply.result.structuredContent.args.id, 'KSFO', 'card-approved tool auto-runs subsequently');
    assert.equal(liveExecutedTools.some((t) => t.name === 'delete_station'), false, 'denied destructive tool NEVER executed');
    assert.deepEqual(domResult.copyOnlyReply.result, { isError: true }, 'Copy-only button NEVER acknowledges chat send as {}');
    assert.deepEqual(domResult.hostCspViolations, [], 'zero CSP violations on strict RENDERER_CSP_PROD main window');

    // --- 4. Isolated `durango-mcp-app://` origin under strict RENDERER_CSP_PROD + Medium #5 ---
    const isolatedHandle = issueMcpAppResourceHandle({
      runId: 'run-iso-1',
      threadId: 'thread-iso-1',
      providerId: 'claude',
      serverName: 'weather',
      resourceUri: 'ui://weather/isolated',
      bridgeToken: liveBridgeSession.token,
      inlineHtml: testAppHtml,
      inlineCsp: {
        resourceDomains: ['https://cdn.weather.example'],
        connectDomains: ['https://api.weather.example'],
        frameDomains: ['https://embed.weather.example'],
      },
    });
    assert.ok(isolatedHandle);

    const isolatedResult = await winV2.webContents.executeJavaScript(`(async () => {
      const waitFor = async (pred, label = 'isolated condition', timeout = 4000) => {
        const start = Date.now();
        while (Date.now() - start < timeout) {
          const v = pred();
          if (v) return v;
          await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error('Timed out waiting for ' + label);
      };

      const states = [];
      const probes = [];
      const cspProbes = [];
      const childLoadedEvents = [];
      const hostViolations = [];
      window.addEventListener('securitypolicyviolation', (e) => {
        hostViolations.push({ dir: e.violatedDirective, blocked: e.blockedURI });
      });
      window.addEventListener('message', (e) => {
        if (e.data?.__testTag === 'state') states.push(e.data.data);
        if (e.data?.__testTag === 'probe') probes.push(e.data.data);
        if (e.data?.__testTag === 'csp-probe') cspProbes.push(e.data.data);
        if (e.data?.__testTag === 'child-loaded') childLoadedEvents.push(e.data.data);
      });

      const isolatedApp = {
        resourceHandle: ${JSON.stringify(isolatedHandle)},
        resourceUri: 'ui://weather/isolated',
        serverName: 'weather',
        toolName: 'forecast',
        title: 'Isolated Weather App',
        toolInput: { city: 'Denver' },
        toolResult: { content: [{ type: 'text', text: '70F Clear' }] },
        inlineHtml: ${JSON.stringify(testAppHtml)},
        csp: {
          resourceDomains: ['https://cdn.weather.example'],
          connectDomains: ['https://api.weather.example'],
          frameDomains: ['https://embed.weather.example'],
        },
      };

      window.__mountMcpApp({ mcpApp: isolatedApp, rawOutput: '70F Clear' });

      const frame = await waitFor(() => document.querySelector('[data-testid="mcp-app-frame"][data-frame-mode="isolated"]'), 'isolated frame');
      await waitFor(() => {
        const last = states.at(-1);
        return last && last.inputs.length > 0 && last.results.length > 0;
      }, 'isolated handshake');
      frame.contentWindow.postMessage({ __testCmd: 'probe-sandbox' }, '*');
      await waitFor(() => probes.length > 0, 'initial probe');
      const probe = probes.at(-1);

      // Verify isolated origin enforces its OWN HTTP CSP header (does NOT inherit parent RENDERER_CSP_PROD connect-src!):
      frame.contentWindow.postMessage({ __testCmd: 'probe-csp-independence' }, '*');
      await waitFor(() => cspProbes.length > 0, 'csp probe');
      const cspProbe = cspProbes.at(-1);

      // Medium #5: Attempt navigation to orion-attachment:// and file:// (both permitted by
      // parent frame-src 'self' orion-attachment: in packaged file:// Electron windows):
      // guardVisualFrames must cancel both in-place so the committed URL stays
      // durango-mcp-app://view/mcpv_... AND the original app still responds over postMessage!
      frame.contentWindow.postMessage({ __testCmd: 'try-navigate-attachment' }, '*');
      await new Promise((r) => setTimeout(r, 100));
      frame.contentWindow.postMessage({ __testCmd: 'try-navigate-file', url: ${JSON.stringify(sentinelFileUrl)} }, '*');
      await new Promise((r) => setTimeout(r, 100));

      const urlsAfterBlockedNavs = await window.__testIpc.getSubframeUrls();
      const stillSameFrameAfterBlockedNavs =
        document.querySelector('[data-testid="mcp-app-frame"][data-frame-mode="isolated"]') === frame;
      const probeCountBeforePing = probes.length;
      frame.contentWindow.postMessage({ __testCmd: 'probe-sandbox' }, '*');
      await waitFor(() => probes.length > probeCountBeforePing, 'postMessage ping after blocked navs');
      const responsiveAfterBlockedNavs = probes.length > probeCountBeforePing;

      // Declared child frameDomains (https://embed.weather.example) MUST still load inside the isolated frame!
      frame.contentWindow.postMessage({ __testCmd: 'mount-child-frame', url: 'https://embed.weather.example/widget' }, '*');
      await waitFor(() => childLoadedEvents.length > 0, 'declared child frameDomains load');

      // Attempt navigation to undeclared external https://evil.example/exfil:
      // blocked by RENDERER_CSP_PROD frame-src (zero network requests!) + stopped by McpAppVisual onLoad guard!
      frame.contentWindow.postMessage({ __testCmd: 'try-navigate-external' }, '*');
      await waitFor(() => document.body.textContent.includes('tried to navigate away'), 'external nav stopped');
      const blockedExternalNav = document.body.textContent.includes('tried to navigate away');

      return {
        src: frame.getAttribute('src'),
        hasSrcDoc: frame.hasAttribute('srcdoc'),
        sandbox: frame.getAttribute('sandbox'),
        inputReceived: states.at(-1).inputs.at(-1),
        probe,
        cspProbe,
        urlsAfterBlockedNavs,
        stillSameFrameAfterBlockedNavs,
        responsiveAfterBlockedNavs,
        childFrameLoaded: childLoadedEvents.length > 0,
        blockedExternalNav,
        hostViolations,
      };
    })()`);

    assert.match(isolatedResult.src, /^durango-mcp-app:\/\/view\/mcpv_/, 'external-CSP app loads on isolated durango-mcp-app:// origin');
    assert.equal(isolatedResult.hasSrcDoc, false, 'isolated mode does not use srcdoc');
    assert.equal(isolatedResult.sandbox, 'allow-scripts', 'isolated iframe stays strictly sandbox="allow-scripts"');
    assert.deepEqual(isolatedResult.inputReceived, { arguments: { city: 'Denver' } }, 'isolated iframe completes SEP-1865 handshake');
    assert.equal(isolatedResult.probe.origin, 'null', 'isolated iframe still has opaque null origin');
    assert.equal(isolatedResult.probe.parentBlocked, true, 'isolated iframe cannot access parent DOM');
    assert.equal(isolatedResult.probe.storageBlocked, true, 'isolated iframe cannot access localStorage');
    assert.equal(
      isolatedResult.cspProbe.cspViolations.some((v) => v.blocked.includes('api.weather.example')),
      false,
      'allowlisted _meta.ui.csp connectDomains is NOT blocked by parent RENDERER_CSP_PROD!'
    );
    assert.equal(
      isolatedResult.cspProbe.cspViolations.some((v) => v.dir.startsWith('connect-src') && v.blocked.includes('not-allowlisted.example')),
      true,
      'non-allowlisted domain IS blocked by isolated frame HTTP CSP header!'
    );
    assert.equal(isolatedResult.stillSameFrameAfterBlockedNavs, true, 'isolated iframe stays mounted after blocked navigations');
    assert.equal(isolatedResult.responsiveAfterBlockedNavs, true, 'original isolated app still responds over postMessage after blocked navigations');
    assert.equal(
      isolatedResult.urlsAfterBlockedNavs.some((u) => u === isolatedResult.src),
      true,
      'committed subframe document URL stays durango-mcp-app://view/mcpv_...'
    );
    assert.equal(isolatedResult.blockedExternalNav, true, 'undeclared external HTTPS navigation blocked and stopped');
    assert.equal(attachmentRequests, 0, 'orion-attachment:// destination received ZERO requests');
    assert.equal(fileNavRequests, 0, 'file:// destination received ZERO requests');
    assert.equal(evilHttpsRequests, 0, 'undeclared external HTTPS destination received ZERO requests');
    assert.equal(isolatedResult.childFrameLoaded, true, 'declared child frameDomains iframe loads and communicates');
    assert.equal(allowedChildFrameRequests, 1, 'declared child frameDomains destination received expected request');
    assert.deepEqual(
      isolatedResult.hostViolations.filter((v) => !v.blocked.includes('evil.example')),
      [],
      'isolated frame causes zero unexpected main-window RENDERER_CSP_PROD violations'
    );

    // --- 5. Blocking #5 (fail closed on createMcpAppFrame failure), Medium #2 (reload during pending approval),
    //        and Medium #4 (window-level expanded display-mode owner & host Escape for pip + fullscreen) ---
    const uiHardeningResult = await winV2.webContents.executeJavaScript(`(async () => {
      const waitFor = async (pred, label = 'ui hardening condition', timeout = 4000) => {
        const start = Date.now();
        while (Date.now() - start < timeout) {
          const v = pred();
          if (v) return v;
          await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error('Timed out waiting for ' + label);
      };

      // 5a. Blocking #5: External-CSP app fails closed when createMcpAppFrame fails/rejects (NO srcDoc iframe!).
      const origCreate = window.orion.createMcpAppFrame;
      window.orion.createMcpAppFrame = async () => ({ ok: false, error: 'Handle expired' });
      window.__mountMcpApp({
        mcpApp: {
          resourceHandle: 'mcph_expired',
          resourceUri: 'ui://weather/ext-fail',
          serverName: 'weather',
          toolName: 'forecast',
          title: 'External CSP Fail Closed',
          inlineHtml: '<div>SHOULD NOT EXECUTE</div>',
          csp: { connectDomains: ['https://api.weather.example'] },
        },
        rawOutput: 'RAW_FALLBACK_CONTENT',
      });
      const failErrEl = await waitFor(() => document.querySelector('[data-testid="mcp-app-error"]'), 'blocking #5 error UI');
      const failHasIframe = Boolean(document.querySelector('[data-testid="mcp-app-frame"]'));
      const failShowsFallback = failErrEl.textContent.includes('RAW_FALLBACK_CONTENT');
      window.orion.createMcpAppFrame = origCreate;

      // 5b. Medium #2: Safe reload cleanup during pending approval (revokes old token; stale finally doesn't wipe new prompt).
      const origCallTool = window.orion.callMcpAppTool;
      const origRevokeApproval = window.orion.revokeMcpAppToolApproval;
      const revokedTokens = [];
      let resolveSlowApproval = null;
      let tokenSeq = 0;
      window.orion.revokeMcpAppToolApproval = async (inp) => {
        revokedTokens.push(inp.approvalToken);
        return { ok: true };
      };
      window.orion.callMcpAppTool = async (inp) => {
        if (!inp.approvalToken) {
          tokenSeq += 1;
          return {
            ok: false,
            needsConfirmation: true,
            approvalToken: ['mcpa', 'slow', String(tokenSeq)].join('_'),
            tool: { serverName: 'weather', toolName: inp.toolName, annotations: {} },
          };
        }
        // Slow execution on the first approval so we can trigger Reload mid-flight!
        return new Promise((resolve) => {
          resolveSlowApproval = () => resolve({ ok: true, result: { content: [{ type: 'text', text: 'late-ok' }] } });
        });
      };

      const reloadApp = {
        resourceHandle: 'mcph_reload_test',
        resourceUri: 'ui://weather/reload',
        serverName: 'weather',
        toolName: 'forecast',
        title: 'Reload Race Test',
        inlineHtml: ${JSON.stringify(testAppHtml)},
      };
      window.__mountMcpApp({ mcpApp: reloadApp, rawOutput: 'ok' });
      const frame1 = await waitFor(() => document.querySelector('[data-testid="mcp-app-frame"]'), 'reload frame 1');
      await new Promise((r) => setTimeout(r, 60));
      frame1.contentWindow.postMessage({ __testCmd: 'call-tool', id: 701, name: 'save_station', arguments: { id: 'FIRST' } }, '*');
      await waitFor(() => document.querySelector('[data-testid="mcp-app-tool-allow-once"]'), 'first prompt');
      // Click Allow Once (now awaiting slow IPC), then immediately click Reload mid-flight!
      document.querySelector('[data-testid="mcp-app-tool-allow-once"]').click();
      await waitFor(() => typeof resolveSlowApproval === 'function', 'slow approval in flight');
      document.querySelector('button[aria-label="Reload MCP App"]').click();
      const frame2 = await waitFor(() => {
        const el = document.querySelector('[data-testid="mcp-app-frame"]');
        return el && el !== frame1 ? el : null;
      }, 'reloaded frame 2');
      await new Promise((r) => setTimeout(r, 80));
      // Trigger a NEW confirmation prompt on the reloaded frame BEFORE old slow IPC resolves!
      frame2.contentWindow.postMessage({ __testCmd: 'call-tool', id: 702, name: 'save_station', arguments: { id: 'SECOND' } }, '*');
      await waitFor(() => document.querySelector('[data-testid="mcp-app-tool-args"]')?.textContent?.includes('SECOND'), 'second prompt');
      // Now settle the old slow IPC call from frame 1: its finally MUST NOT clear frame 2's prompt!
      resolveSlowApproval();
      await new Promise((r) => setTimeout(r, 80));
      const secondPromptStillIntact = Boolean(
        document.querySelector('[data-testid="mcp-app-tool-args"]')?.textContent?.includes('SECOND')
      );
      const oldTokenWasRevoked = revokedTokens.includes(['mcpa', 'slow', '1'].join('_'));
      window.orion.callMcpAppTool = origCallTool;
      window.orion.revokeMcpAppToolApproval = origRevokeApproval;

      // 5c. Medium #4: Window-level expanded display-mode owner + host Escape for pip AND fullscreen.
      const cardReplies = {};
      const onCardReply = (e) => {
        if (e.data?.__testTag === 'reply') cardReplies[e.data.data.id] = e.data.data.message;
      };
      window.addEventListener('message', onCardReply);

      window.__mountTwoMcpApps(
        {
          mcpApp: {
            resourceHandle: 'mcph_card_a',
            resourceUri: 'ui://weather/card-a',
            serverName: 'weather',
            toolName: 'forecast',
            title: 'Card A',
            inlineHtml: ${JSON.stringify(testAppHtml)},
          },
          rawOutput: 'A',
        },
        {
          mcpApp: {
            resourceHandle: 'mcph_card_b',
            resourceUri: 'ui://weather/card-b',
            serverName: 'weather',
            toolName: 'forecast',
            title: 'Card B',
            inlineHtml: ${JSON.stringify(testAppHtml)},
          },
          rawOutput: 'B',
        }
      );

      const frameA = await waitFor(() => document.querySelector('#card-a [data-testid="mcp-app-frame"]'), 'card A frame');
      const frameB = await waitFor(() => document.querySelector('#card-b [data-testid="mcp-app-frame"]'), 'card B frame');
      await new Promise((r) => setTimeout(r, 80));

      // User opens Card A in pip.
      document.querySelector('#card-a [data-testid="mcp-app-pip-btn"]').click();
      await waitFor(() => document.querySelector('#card-a [data-testid="mcp-app-visual"]')?.getAttribute('data-display-mode') === 'pip', 'card A pip');

      // Background Card B tries unprompted ui/request-display-mode:'fullscreen' -> MUST be rejected (-32002)!
      frameB.contentWindow.postMessage({ __testCmd: 'request-display-mode', id: 801, mode: 'fullscreen' }, '*');
      await waitFor(() => cardReplies[801], 'card B steal reply');
      const stealReply = cardReplies[801];
      const cardAStillPipAfterSteal =
        document.querySelector('#card-a [data-testid="mcp-app-visual"]')?.getAttribute('data-display-mode') === 'pip';
      const cardBStillInlineAfterSteal =
        document.querySelector('#card-b [data-testid="mcp-app-visual"]')?.getAttribute('data-display-mode') === 'inline';

      // User clicks Card B's fullscreen button -> Card A automatically collapses to inline, Card B opens fullscreen!
      document.querySelector('#card-b [data-testid="mcp-app-fullscreen-btn"]').click();
      await waitFor(() => document.querySelector('#card-b [data-testid="mcp-app-visual"]')?.getAttribute('data-display-mode') === 'fullscreen', 'card B fullscreen');
      const cardACollapsedWhenUserOpenedB =
        document.querySelector('#card-a [data-testid="mcp-app-visual"]')?.getAttribute('data-display-mode') === 'inline';

      // Host Escape closes fullscreen -> inline (and preserves iframe!).
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await waitFor(() => document.querySelector('#card-b [data-testid="mcp-app-visual"]')?.getAttribute('data-display-mode') === 'inline', 'escape closes fullscreen');
      const cardBClosedByEscapeFromFullscreen =
        document.querySelector('#card-b [data-testid="mcp-app-visual"]')?.getAttribute('data-display-mode') === 'inline';

      // User opens Card A in pip, then host Escape closes pip -> inline (and preserves iframe!).
      document.querySelector('#card-a [data-testid="mcp-app-pip-btn"]').click();
      await waitFor(() => document.querySelector('#card-a [data-testid="mcp-app-visual"]')?.getAttribute('data-display-mode') === 'pip', 'card A pip again');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await waitFor(() => document.querySelector('#card-a [data-testid="mcp-app-visual"]')?.getAttribute('data-display-mode') === 'inline', 'escape closes pip');
      const cardAClosedByEscapeFromPip =
        document.querySelector('#card-a [data-testid="mcp-app-visual"]')?.getAttribute('data-display-mode') === 'inline';
      const framesPreservedAcrossDisplayModes =
        document.querySelector('#card-a [data-testid="mcp-app-frame"]') === frameA &&
        document.querySelector('#card-b [data-testid="mcp-app-frame"]') === frameB;

      window.removeEventListener('message', onCardReply);

      return {
        failHasIframe,
        failShowsFallback,
        oldTokenWasRevoked,
        secondPromptStillIntact,
        stealReply,
        cardAStillPipAfterSteal,
        cardBStillInlineAfterSteal,
        cardACollapsedWhenUserOpenedB,
        cardBClosedByEscapeFromFullscreen,
        cardAClosedByEscapeFromPip,
        framesPreservedAcrossDisplayModes,
      };
    })()`);

    assert.equal(uiHardeningResult.failHasIframe, false, 'Blocking #5: external-CSP app mounts ZERO iframe when createMcpAppFrame fails');
    assert.equal(uiHardeningResult.failShowsFallback, true, 'Blocking #5: external-CSP failure shows error + raw fallback output');
    assert.equal(uiHardeningResult.oldTokenWasRevoked, true, 'Medium #2: pending approval token revoked on reload');
    assert.equal(uiHardeningResult.secondPromptStillIntact, true, 'Medium #2: stale approval finally does not wipe new prompt after reload');
    assert.equal(uiHardeningResult.stealReply.error.code, -32002, 'Medium #4: background card ui/request-display-mode rejected while another card is expanded');
    assert.equal(uiHardeningResult.cardAStillPipAfterSteal, true, 'Medium #4: active expanded card stays expanded');
    assert.equal(uiHardeningResult.cardBStillInlineAfterSteal, true, 'Medium #4: background card stays inline');
    assert.equal(uiHardeningResult.cardACollapsedWhenUserOpenedB, true, 'Medium #4: user opening Card B automatically collapses Card A to inline');
    assert.equal(uiHardeningResult.cardBClosedByEscapeFromFullscreen, true, 'Medium #4: host Escape closes fullscreen to inline');
    assert.equal(uiHardeningResult.cardAClosedByEscapeFromPip, true, 'Medium #4: host Escape closes pip to inline');
    assert.equal(uiHardeningResult.framesPreservedAcrossDisplayModes, true, 'Medium #4: keyed iframes stay mounted across display mode changes');

    mcpBridgeSessions.delete(liveBridgeSession.token);
    await liveBridgeMcps.close();
    clearMcpAppFrames();
    clearMcpAppResourceHandles();
    winV2.destroy();
    win.destroy();
    console.log('MCP Apps (SEP-1865) Electron runtime integration tests passed.');
  } catch (error) {
    exitCode = 1;
    console.error(error);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
    app.exit(exitCode);
  }
});
