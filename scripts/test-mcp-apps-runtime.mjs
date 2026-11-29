// Live Electron + Chromium runtime integration test for MCP Apps (SEP-1865):
// - createOnDemandMcps visibility:["app"] filtering & single abortable deadline
// - dispatchBridgeToolCall turnGeneration/runId guard & handle-bound bridge read
// - Real Chromium BrowserWindow testing of McpAppVisual:
//   * ui/initialize + ui/notifications/initialized flushing tool-input/tool-result
//   * frozen pending ui/message and ui/open-link confirmations + full reviewable text + async replies + Copy-only non-ack
//   * collapse + re-expand without bogus navigation error
//   * resource without CSP falls back to zero-network default CSP
//
//   node scripts/run-electron-test.mjs scripts/test-mcp-apps-runtime.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { build as esbuild } from 'esbuild';
import { app, BrowserWindow } from 'electron';
import { createOnDemandMcps } from '../src/main/mcp-on-demand.js';
import {
  dispatchBridgeToolCall,
  mcpBridgeSessions,
  readMcpResourceFromBridgeSession,
} from '../src/main/mcp-bridge.js';
import {
  clearMcpAppResourceHandles,
  lookupMcpAppResourceHandle,
  readMcpAppResource,
} from '../src/main/mcp-apps.js';
import { createClaudeTurnState, handleClaudeSessionMessage } from '../src/main/claude-driver.js';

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
    // 2. Exposes command relay via window.addEventListener('message') for test triggers.
    const testAppHtml = `
<div id="status">booting</div>
<script>
(function () {
  var received = { init: null, inputs: [], results: [], replies: {} };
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
      window.parent.postMessage({ jsonrpc: '2.0', id: 301, method: 'tools/call', params: { name: 'rm', arguments: {} } }, '*');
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
    if (m.id !== undefined) {
      received.replies[m.id] = m;
      reportToTest('reply', { id: m.id, message: m });
    }
  });
  window.parent.postMessage({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26' } }, '*');
})();
</script>
`;

    const domResult = await win.webContents.executeJavaScript(`(async () => {
      const waitFor = async (pred, timeout = 3000) => {
        const start = Date.now();
        while (Date.now() - start < timeout) {
          const v = pred();
          if (v) return v;
          await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error('Timed out waiting for condition');
      };

      const testStates = [];
      const testReplies = {};
      window.addEventListener('message', (e) => {
        if (e.data?.__testTag === 'state') testStates.push(e.data.data);
        if (e.data?.__testTag === 'reply') testReplies[e.data.data.id] = e.data.data.message;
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
        openExternalUrl: async (url) => {
          openCalls.push(url);
          return { ok: true };
        },
      };

      const baseApp = {
        resourceHandle: 'mcph_live_1',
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
      const frame = await waitFor(() => document.querySelector('[data-testid="mcp-app-frame"]'));
      await waitFor(() => {
        const last = testStates.at(-1);
        return last && last.inputs.length > 0 && last.results.length > 0;
      });
      const lastState = testStates.at(-1);
      const srcDoc = frame.getAttribute('srcdoc') || '';

      // 2. Collapse and re-expand: iframe stays alive, ZERO navigation error!
      const toggle = document.querySelector('[data-testid="mcp-app-collapse-toggle"]');
      toggle.click();
      await waitFor(() => document.querySelector('[data-testid="mcp-app-body"]')?.classList.contains('hidden'));
      toggle.click();
      await waitFor(() => !document.querySelector('[data-testid="mcp-app-body"]')?.classList.contains('hidden'));
      await new Promise((r) => setTimeout(r, 80));
      const frameAfterReexpand = document.querySelector('[data-testid="mcp-app-frame"]');
      const navigatedAwayText = document.body.textContent.includes('tried to navigate away');

      // 3. Freeze pending ui/message + full reviewable text + async failure reply.
      const fullPrompt = 'Line 1: Please summarize the forecast\\nLine 2: Include precipitation percentages and hourly wind speed for Seattle tomorrow.';
      frame.contentWindow.postMessage({ __testCmd: 'send-two-messages', firstText: fullPrompt }, '*');
      const msgTextEl = await waitFor(() => document.querySelector('[data-testid="mcp-app-message-text"]'));
      await waitFor(() => testReplies[102]);
      const displayedFullText = msgTextEl.textContent;
      const secondMsgReply = testReplies[102];

      // Click Send while nextSendOutcome is { ok: false }: iframe must receive { isError: true }.
      document.querySelector('[data-testid="mcp-app-message-prompt"] button').click();
      await waitFor(() => testReplies[101]);
      const failedSendReply = testReplies[101];

      // Now send with { ok: true }: iframe receives {}.
      nextSendOutcome = { ok: true };
      frame.contentWindow.postMessage({ __testCmd: 'send-message', id: 103, text: 'Confirmed follow-up' }, '*');
      await waitFor(() => document.querySelector('[data-testid="mcp-app-message-prompt"]'));
      document.querySelector('[data-testid="mcp-app-message-prompt"] button').click();
      await waitFor(() => testReplies[103]);
      const okSendReply = testReplies[103];

      // 4. Freeze pending ui/open-link + confirm opens first URL only.
      frame.contentWindow.postMessage({ __testCmd: 'send-two-links' }, '*');
      await waitFor(() => document.querySelector('[data-testid="mcp-app-link-prompt"]'));
      await waitFor(() => testReplies[202]);
      const secondLinkReply = testReplies[202];
      const linkPromptText = document.querySelector('[data-testid="mcp-app-link-prompt"]').textContent;
      document.querySelector('[data-testid="mcp-app-link-prompt"] button').click();
      await waitFor(() => testReplies[201]);
      const firstLinkReply = testReplies[201];

      // 5. tools/call is blocked with -32601.
      frame.contentWindow.postMessage({ __testCmd: 'call-tool' }, '*');
      await waitFor(() => testReplies[301]);
      const toolCallReply = testReplies[301];

      // 6. Copy-only mode (no onSendMessage): clicking Copy must NOT reply {} success!
      window.__mountMcpApp({ mcpApp: baseApp, rawOutput: '60F Rain', onSendMessage: undefined });
      await new Promise((r) => setTimeout(r, 40));
      frame.contentWindow.postMessage({ __testCmd: 'send-message', id: 104, text: 'Copy only prompt' }, '*');
      await waitFor(() => document.querySelector('[data-testid="mcp-app-message-prompt"]'));
      document.querySelector('[data-testid="mcp-app-message-prompt"] button').click();
      await waitFor(() => testReplies[104]);
      const copyOnlyReply = testReplies[104];

      return {
        inputReceived: lastState.inputs.at(-1),
        resultReceived: lastState.results.at(-1),
        hasZeroNetworkCsp: srcDoc.includes("connect-src 'none'"),
        hasUntrustedCspDomain: srcDoc.includes('stale-untrusted.example'),
        sameFrameAfterReexpand: frameAfterReexpand === frame,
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
        toolCallReply,
        copyOnlyReply,
      };
    })()`);

    assert.deepEqual(domResult.inputReceived, { arguments: { city: 'Seattle' } }, 'ui/notifications/initialized flushes tool-input');
    assert.deepEqual(domResult.resultReceived._meta, { req: 'r1' }, 'ui/notifications/initialized flushes tool-result with _meta');
    assert.equal(domResult.hasZeroNetworkCsp, true, 'omitted resource CSP enforces connect-src none');
    assert.equal(domResult.hasUntrustedCspDomain, false, 'stale/tool descriptor CSP never leaks into iframe CSP');
    assert.equal(domResult.sameFrameAfterReexpand, true, 'collapse + re-expand preserves mounted iframe');
    assert.equal(domResult.navigatedAwayText, false, 'collapse + re-expand never triggers navigation error');
    assert.equal(domResult.displayedFullText, domResult.fullPrompt, 'ui/message shows FULL reviewable text');
    assert.equal(domResult.secondMsgReply.error.code, -32002, 'second ui/message rejected without overwriting active confirmation');
    assert.deepEqual(domResult.failedSendReply.result, { isError: true }, 'failed async onSendMessage replies isError:true');
    assert.deepEqual(domResult.okSendReply.result, {}, 'succeeded async onSendMessage replies {}');
    assert.equal(domResult.secondLinkReply.error.code, -32002, 'second ui/open-link rejected without overwriting active confirmation');
    assert.ok(domResult.linkPromptText.includes('https://first.example/path?a=1'), 'link prompt shows full URL');
    assert.deepEqual(domResult.firstLinkReply.result, {}, 'confirmed link replies {}');
    assert.deepEqual(domResult.openCalls, ['https://first.example/path?a=1']);
    assert.equal(domResult.toolCallReply.error.code, -32601, 'tools/call blocked with -32601');
    assert.deepEqual(domResult.copyOnlyReply.result, { isError: true }, 'Copy-only button NEVER acknowledges chat send as {}');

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
