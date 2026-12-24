// Direct loopback HTTP MCP bridge (src/main/mcp-bridge.js):
// ACP providers advertising `mcpCapabilities.http === true` (like Antigravity)
// connect directly to Durango Code's local authenticated Streamable HTTP MCP
// endpoint instead of spawning an ELECTRON_RUN_AS_NODE stdio shim child.
//
//   node scripts/run-electron-test.mjs scripts/test-mcp-http-bridge.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { EventEmitter } from 'node:events';
import { codexMcpBridgeConfig, foldCodexMcpServers, isCodexHttpMcpTransportError } from '../src/main/codex-config.js';
import { codexAppServerConfig } from '../src/main/codex-driver.js';
import {
  UNIX_SOCKET_MAX_PATH_BYTES,
  cancelPendingSubagentRequests,
  cleanupLegacyMcpBridgeConfigs,
  closeMcpBridge,
  dispatchBridgeToolCall,
  ensureMcpHttpBridge,
  handleMcpBridgeConnection,
  mcpBridgeSessions,
  orionAcpHttpMcpServers,
  orionAcpMcpServers,
  pendingSubagentSpawns,
  pendingSubagentStops,
  registerBotToolsBridge,
  registerMcpBridgeForRun,
  requestSubagentSpawn,
  requestSubagentStop,
  resolveMcpBridgeSocketPath,
} from '../src/main/mcp-bridge.js';
import { setProjectNotesReader } from '../src/main/project-notes-tool.js';
import { setDeviceDataRootForTests } from '../src/main/devices/device-settings.js';
import { writeThreadsPatch } from '../src/main/thread-storage.js';

const testRoot = await fs.mkdtemp(path.join('/tmp', 'om-'));
app.setPath('userData', testRoot);
setDeviceDataRootForTests(path.join(testRoot, 'device-data'));

const postRpc = async (url, token, body, extraHeaders = {}) => {
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extraHeaders,
  };
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const raw = await response.text();
  let json = null;
  if (raw) {
    try {
      json = JSON.parse(raw);
    } catch {}
  }
  return { status: response.status, headers: response.headers, raw, json };
};

const rawHttpRequest = ({ port, method = 'POST', requestPath = '/mcp', headers = {}, body = '' }) =>
  new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: requestPath, headers },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });

let antigravityReg = null;
let codexReg = null;
try {
  // --- Registration shape + orionAcpHttpMcpServers helper ------------------------------
  const spawnEvents = [];
  const fakeSender = {
    isDestroyed: () => false,
    send: (channel, payload) => spawnEvents.push({ channel, payload }),
  };

  antigravityReg = await registerMcpBridgeForRun({
    getSender: () => fakeSender,
    threadId: 'thread-ag-http',
    runId: 'run-ag-http',
    projectPath: testRoot,
    projectId: 'proj-http',
    providerId: 'antigravity',
    modelId: 'antigravity:gemini-3.8-flash',
    accessMode: 'full-access',
    browserMode: 'off',
    userServers: [],
  });
  assert.ok(antigravityReg, 'antigravity bridge registered');
  assert.match(antigravityReg.httpUrl, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.deepEqual(antigravityReg.httpHeaders, [
    { name: 'Authorization', value: `Bearer ${antigravityReg.token}` },
  ]);

  const httpAcp = orionAcpHttpMcpServers(antigravityReg);
  assert.deepEqual(httpAcp, [
    {
      type: 'http',
      name: 'orion',
      url: antigravityReg.httpUrl,
      headers: [{ name: 'Authorization', value: `Bearer ${antigravityReg.token}` }],
    },
  ]);

  // Fallback to stdio when httpUrl is absent, and empty array when null.
  const stdioOnlyBridge = {
    command: '/orion',
    args: ['shim.cjs'],
    userServers: [{ name: 'docs', transport: 'http', url: 'https://docs.test/mcp', headers: { 'X-Api': '1' } }],
  };
  assert.deepEqual(orionAcpHttpMcpServers(stdioOnlyBridge), orionAcpMcpServers(stdioOnlyBridge));
  assert.deepEqual(orionAcpHttpMcpServers(null), []);
  assert.deepEqual(
    orionAcpHttpMcpServers({ ...stdioOnlyBridge, httpUrl: antigravityReg.httpUrl, httpHeaders: antigravityReg.httpHeaders }),
    [
      { type: 'http', name: 'docs', url: 'https://docs.test/mcp', headers: [{ name: 'X-Api', value: '1' }] },
      { type: 'http', name: 'orion', url: antigravityReg.httpUrl, headers: antigravityReg.httpHeaders },
    ]
  );

  const parsedUrl = new URL(antigravityReg.httpUrl);
  const port = Number(parsedUrl.port);

  // --- Auth & security checks ----------------------------------------------------------
  const noAuth = await postRpc(antigravityReg.httpUrl, null, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(noAuth.status, 401, 'missing Authorization rejected with 401');
  assert.equal(noAuth.headers.get('www-authenticate'), 'Bearer');

  const wrongToken = await postRpc(antigravityReg.httpUrl, 'not-a-valid-token', { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(wrongToken.status, 401, 'invalid bearer token rejected with 401');

  const sameLenWrongToken = await postRpc(
    antigravityReg.httpUrl,
    '0'.repeat(antigravityReg.token.length),
    { jsonrpc: '2.0', id: 1, method: 'ping' }
  );
  assert.equal(sameLenWrongToken.status, 401, 'same-length invalid token rejected with 401');

  const wrongScheme = await postRpc(
    antigravityReg.httpUrl,
    null,
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { Authorization: `Basic ${antigravityReg.token}` }
  );
  assert.equal(wrongScheme.status, 401, 'non-Bearer scheme rejected with 401');

  const unauthDelete = await fetch(antigravityReg.httpUrl, { method: 'DELETE' });
  assert.equal(unauthDelete.status, 401, 'unauthenticated DELETE rejected with 401');

  const badHost = await rawHttpRequest({
    port,
    headers: {
      Host: `evil.example:${port}`,
      Authorization: `Bearer ${antigravityReg.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(badHost.status, 403, 'non-loopback Host header rejected with 403');

  const badOrigin = await rawHttpRequest({
    port,
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: 'https://evil.example',
      Authorization: `Bearer ${antigravityReg.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(badOrigin.status, 403, 'non-loopback Origin header rejected with 403');

  const notFound = await fetch(`http://127.0.0.1:${port}/other`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${antigravityReg.token}` },
  });
  assert.equal(notFound.status, 404, 'unknown path returns 404');

  const getMethod = await fetch(antigravityReg.httpUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${antigravityReg.token}` },
  });
  assert.equal(getMethod.status, 405, 'GET /mcp returns 405');
  assert.equal(getMethod.headers.get('allow'), 'POST, DELETE');

  const badJson = await postRpc(antigravityReg.httpUrl, antigravityReg.token, '{not json');
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.error.code, -32700, 'invalid JSON returns -32700 parse error');

  // --- MCP JSON-RPC lifecycle (Antigravity: compact + background-subagents) ------------
  const init = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agy', version: '1.5.14' } },
  });
  assert.equal(init.status, 200);
  assert.deepEqual(init.json, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'orion', version: '1.0.0' },
    },
  });

  const initialized = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  assert.equal(initialized.status, 202, 'notifications/initialized returns 202 Accepted');
  assert.equal(initialized.raw, '');

  const customNotification = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 99 },
  });
  assert.equal(customNotification.status, 202, 'other notifications return 202 Accepted');

  const ping = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 2,
    method: 'ping',
  });
  assert.equal(ping.status, 200);
  assert.deepEqual(ping.json, { jsonrpc: '2.0', id: 2, result: {} });

  const resources = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 3,
    method: 'resources/list',
  });
  assert.deepEqual(resources.json.result, { resources: [] });

  const prompts = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 4,
    method: 'prompts/list',
  });
  assert.deepEqual(prompts.json.result, { prompts: [] });

  const unknownMethod = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 5,
    method: 'sampling/createMessage',
  });
  assert.equal(unknownMethod.status, 200);
  assert.equal(unknownMethod.json.error.code, -32601);

  // tools/list for antigravity: compact mode + background-subagents (includes wait_subagents)
  const listResp = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/list',
    params: {},
  });
  assert.equal(listResp.status, 200);
  const tools = listResp.json.result.tools;
  const toolNames = tools.map((tool) => tool.name);
  assert.equal(toolNames[0], 'load_tools', 'compact mode lists load_tools first');
  assert.ok(toolNames.includes('wait_subagents'), 'antigravity includes wait_subagents');
  assert.ok(toolNames.includes('spawn_subagent'));
  assert.ok(toolNames.includes('read_thread'));
  assert.ok(toolNames.includes('project_notes'));
  assert.equal(toolNames.includes('browser_open'), false, 'browser tools absent while browserMode is off');
  const compactSpawn = tools.find((tool) => tool.name === 'spawn_subagent');
  assert.ok(compactSpawn.description.length <= 120, 'compact tool has one-line summary');
  assert.equal(compactSpawn.inputSchema.required, undefined, 'compact schema leaves required open');

  // Settling browserMode after registration is reflected immediately by HTTP tools/list.
  antigravityReg.setBrowserMode('builtin');
  const listWithBrowser = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/list',
  });
  assert.ok(
    listWithBrowser.json.result.tools.some((tool) => tool.name === 'browser_open'),
    'browser tools appear after setBrowserMode("builtin")'
  );

  // --- tools/call: load_tools, compact validation, real dispatch & errors --------------
  const loadSummary = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'load_tools', arguments: {} },
  });
  assert.equal(loadSummary.status, 200);
  assert.equal(loadSummary.json.result.isError, false);
  assert.match(loadSummary.json.result.content[0].text, /Durango Code tools you can load:.*wait_subagents/);

  const loadSpecific = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: 'load_tools', arguments: { tools: ['spawn_subagent', 'wait_subagents'] } },
  });
  assert.equal(loadSpecific.json.result.isError, false);
  const loadedPayload = JSON.parse(loadSpecific.json.result.content[0].text);
  const fullSpawn = loadedPayload.tools.find((tool) => tool.name === 'spawn_subagent');
  assert.match(fullSpawn.description, /Returns as soon as the subagent has started/, 'antigravity gets background spawn description');
  assert.ok(loadedPayload.tools.some((tool) => tool.name === 'wait_subagents'));

  // Compact validation: first bad call returns the full definition; second omits it.
  const badReadFirst = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'read_thread', arguments: { wrong: true } },
  });
  assert.equal(badReadFirst.json.result.isError, true);
  assert.match(badReadFirst.json.result.content[0].text, /read_thread did not run: `thread_id` is required; `wrong` is not an argument\. Its full definition/);

  const badReadSecond = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'read_thread', arguments: {} },
  });
  assert.equal(badReadSecond.json.result.isError, true);
  assert.equal(badReadSecond.json.result.content[0].text, 'read_thread did not run: `thread_id` is required.');

  // Real tool call: read_thread (non-existent thread returns readable text; blank id returns isError: true)
  const realRead = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: { name: 'read_thread', arguments: { thread_id: 'nonexistent-thread-id-xyz' } },
  });
  assert.equal(realRead.status, 200);
  assert.equal(realRead.json.result.isError, false);
  assert.match(realRead.json.result.content[0].text, /No Durango Code thread|not found|no longer stored/i);

  const blankRead = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 120,
    method: 'tools/call',
    params: { name: 'read_thread', arguments: { thread_id: '   ' } },
  });
  assert.equal(blankRead.status, 200);
  assert.equal(blankRead.json.result.isError, true);
  assert.match(blankRead.json.result.content[0].text, /requires a string `thread_id`/);

  // Thread-reads-thread over HTTP MCP bridge (e.g. plan rewrite reading an AgentMail research thread):
  // returns a long final report in full and pages a >34k report cleanly with char_offset.
  {
    const researchCore = 'AGENTMAIL_KEY_FINDING_AT_14K: webhook signature uses Svix HMAC-SHA256';
    const researchTail = 'AGENTMAIL_TAIL_PAST_34K: pricing tier limits';
    const researchThread = {
      id: 'research-agentmail-0001',
      projectId: 'proj-http',
      title: 'AgentMail research',
      status: 'done',
      modelId: 'claude:opus',
      createdAt: '2026-11-27T00:00:00.000Z',
      messages: [
        { role: 'user', content: 'Research AgentMail integration.' },
        {
          role: 'agent',
          content: `OPENING\n${'a'.repeat(14_000)}\n${researchCore}\n${'b'.repeat(21_000)}\n${researchTail}`,
        },
      ],
    };
    await writeThreadsPatch({ version: 2, upserts: [researchThread], deletes: [], order: [researchThread.id] });
    const readFull = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
      jsonrpc: '2.0',
      id: 121,
      method: 'tools/call',
      params: { name: 'read_thread', arguments: { thread_id: researchThread.id, limit: 1 } },
    });
    assert.equal(readFull.status, 200);
    assert.equal(readFull.json.result.isError, false);
    const page1Text = readFull.json.result.content[0].text;
    assert.ok(page1Text.includes(researchCore), 'thread-reads-thread receives finding past 6k on first call');
    const nextPtr = page1Text.match(/offset=(\d+), limit=1, char_offset=(\d+)/);
    assert.ok(nextPtr, 'thread-reads-thread gets exact char_offset continuation pointer');
    const readRest = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
      jsonrpc: '2.0',
      id: 122,
      method: 'tools/call',
      params: {
        name: 'read_thread',
        arguments: {
          thread_id: researchThread.id,
          offset: Number(nextPtr[1]),
          limit: 1,
          char_offset: Number(nextPtr[2]),
        },
      },
    });
    assert.equal(readRest.status, 200);
    assert.equal(readRest.json.result.isError, false);
    assert.ok(readRest.json.result.content[0].text.includes(researchTail), 'thread-reads-thread reads tail via char_offset');
  }

  // Real tool call: project_notes (happy path through dispatchBridgeToolCall)
  let capturedProjectRun = null;
  setProjectNotesReader(async (run) => {
    capturedProjectRun = run;
    return { name: 'Demo', notes: [{ content: 'HTTP MCP works.', createdAt: 1 }], files: [] };
  });
  try {
    const notesCall = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'project_notes', arguments: {} },
    });
    assert.equal(notesCall.status, 200);
    assert.equal(notesCall.json.result.isError, false);
    assert.match(notesCall.json.result.content[0].text, /HTTP MCP works\./);
    assert.deepEqual(capturedProjectRun, { projectId: 'proj-http', projectPath: testRoot });
  } finally {
    setProjectNotesReader(null);
  }

  // Real tool call: wait_subagents with no pending subagents returns immediately
  const waitCall = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 14,
    method: 'tools/call',
    params: { name: 'wait_subagents', arguments: { timeout_seconds: 1 } },
  });
  assert.equal(waitCall.status, 200);
  assert.equal(waitCall.json.result.isError, false);
  assert.match(waitCall.json.result.content[0].text, /No subagents are waiting to be collected/);

  // Unknown tool returns JSON-RPC -32602
  const unknownTool = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 15,
    method: 'tools/call',
    params: { name: 'does_not_exist', arguments: {} },
  });
  assert.equal(unknownTool.status, 200);
  assert.equal(unknownTool.json.error.code, -32602);

  // Direct dispatchBridgeToolCall parity check
  const directUnknown = await dispatchBridgeToolCall(mcpBridgeSessions.get(antigravityReg.token), 'does_not_exist', {});
  assert.equal(directUnknown.ok, false);
  assert.equal(directUnknown.text, 'Unknown tool: does_not_exist');

  // --- Interop check with real @modelcontextprotocol/sdk StreamableHTTPClientTransport --
  const sdkClient = new Client({ name: 'sdk-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(antigravityReg.httpUrl), {
    requestInit: { headers: { Authorization: `Bearer ${antigravityReg.token}` } },
  });
  try {
    await sdkClient.connect(transport);
    const sdkTools = await sdkClient.listTools();
    assert.equal(sdkTools.tools[0].name, 'load_tools');
    assert.ok(sdkTools.tools.some((tool) => tool.name === 'wait_subagents'));
    const sdkWait = await sdkClient.callTool({ name: 'wait_subagents', arguments: { timeout_seconds: 0 } });
    assert.notEqual(sdkWait.isError, true);
    assert.match(sdkWait.content[0].text, /No subagents are waiting/);
  } finally {
    await sdkClient.close();
  }

  // --- Non-compact provider (Codex): full list, instructions, no wait_subagents --------
  codexReg = await registerMcpBridgeForRun({
    getSender: () => fakeSender,
    threadId: 'thread-codex-http',
    runId: 'run-codex-http',
    projectPath: testRoot,
    providerId: 'codex',
    accessMode: 'read-only',
    browserMode: 'off',
    userServers: [],
  });
  assert.equal(codexReg.httpUrl, antigravityReg.httpUrl, 'reuses the single loopback HTTP server');

  const codexInit = await postRpc(codexReg.httpUrl, codexReg.token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  });
  assert.match(codexInit.json.result.instructions, /^Durango Code, the app running you:/, 'codex gets server instructions');

  const codexList = await postRpc(codexReg.httpUrl, codexReg.token, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
  });
  const codexTools = codexList.json.result.tools;
  assert.equal(codexTools.some((tool) => tool.name === 'wait_subagents'), false, 'codex omits wait_subagents');
  assert.equal(codexTools.some((tool) => tool.name === 'load_tools'), false, 'no user servers + non-compact omits load_tools');
  const codexSpawn = codexTools.find((tool) => tool.name === 'spawn_subagent');
  assert.match(codexSpawn.description, /Blocks until the subagent finishes/, 'codex gets full blocking description');
  assert.deepEqual(codexSpawn.inputSchema.required, ['model', 'prompt'], 'codex gets full schema');

  // --- DELETE /mcp returns 204 and resets HTTP handler state ---------------------------
  const delResp = await fetch(antigravityReg.httpUrl, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${antigravityReg.token}` },
  });
  assert.equal(delResp.status, 204, 'DELETE /mcp returns 204');

  // After DELETE, compact loadedTools state was cleared so a bad call shows the definition again.
  const badReadAfterDelete = await postRpc(antigravityReg.httpUrl, antigravityReg.token, {
    jsonrpc: '2.0',
    id: 16,
    method: 'tools/call',
    params: { name: 'read_thread', arguments: {} },
  });
  assert.match(badReadAfterDelete.json.result.content[0].text, /Its full definition/, 'DELETE reset per-session compact state');

  // --- Late body arriving after session release must be rejected with 401 --------------
  const lateReg = await registerMcpBridgeForRun({
    getSender: () => ({ isDestroyed: () => false, send: () => {} }),
    threadId: 'thread-late-revoke',
    runId: 'run-late-revoke',
    projectPath: testRoot,
    providerId: 'antigravity',
    modelId: 'antigravity:gemini-3.8-flash',
    accessMode: 'full-access',
  });
  const latePort = Number(new URL(lateReg.httpUrl).port);
  const lateResp = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: latePort,
        method: 'POST',
        path: '/mcp',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${lateReg.token}`,
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      }
    );
    req.on('error', reject);
    const body = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'project_notes', arguments: {} } });
    // Send headers + first byte so the server passes initial auth and awaits the body,
    // then release the session before finishing the body.
    req.write(body.slice(0, 10));
    setTimeout(() => {
      lateReg.release();
      req.end(body.slice(10));
    }, 30);
  });
  assert.equal(lateResp.status, 401, 'body completing after token release must return 401 without dispatching');

  // --- abortTurn() blocks idle out-of-turn calls until rebindTurn() starts next turn ---
  const warmReg = await registerMcpBridgeForRun({
    getSender: () => ({ isDestroyed: () => false, send: () => {} }),
    threadId: 'thread-warm-abort',
    runId: 'run-warm-1',
    projectPath: testRoot,
    providerId: 'antigravity',
    modelId: 'antigravity:gemini-3.8-flash',
    accessMode: 'full-access',
  });
  warmReg.abortTurn();
  const whileIdle = await postRpc(warmReg.httpUrl, warmReg.token, { jsonrpc: '2.0', id: 100, method: 'ping' });
  assert.equal(whileIdle.status, 401, 'abortTurn() rejects idle out-of-turn requests with 401');
  warmReg.rebindTurn({ runId: 'run-warm-2' });
  const afterRebind = await postRpc(warmReg.httpUrl, warmReg.token, { jsonrpc: '2.0', id: 101, method: 'ping' });
  assert.equal(afterRebind.status, 200, 'rebindTurn() restores authorization for the next turn');
  const hostNoPort = await rawHttpRequest({
    port: Number(new URL(warmReg.httpUrl).port),
    headers: { Host: '127.0.0.1', 'Content-Type': 'application/json', Authorization: `Bearer ${warmReg.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'ping' }),
  });
  assert.equal(hostNoPort.status, 403, 'Host header missing expected port is rejected with 403');
  warmReg.release();

  // --- Bot tools HTTP bridge (registerBotToolsBridge) authenticates & revokes cleanly --
  {
    const botCalls = [];
    const botReg = await registerBotToolsBridge({
      tools: [
        {
          name: 'bot_ping',
          description: 'Echoes a message',
          inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
        },
      ],
      call: async (name, args) => {
        botCalls.push({ name, args });
        return { ok: true, text: `pong:${args.msg}` };
      },
    });
    assert.ok(botReg?.httpUrl && botReg?.token, 'registerBotToolsBridge exposes loopback HTTP endpoint + token');
    const botInit = await postRpc(botReg.httpUrl, botReg.token, {
      jsonrpc: '2.0',
      id: 200,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    assert.equal(botInit.status, 200, 'bot HTTP bridge initialize succeeds (session.token present)');
    const botList = await postRpc(botReg.httpUrl, botReg.token, {
      jsonrpc: '2.0',
      id: 201,
      method: 'tools/list',
    });
    assert.equal(botList.status, 200);
    assert.ok(botList.json.result.tools.some((t) => t.name === 'bot_ping'), 'bot tool listed over HTTP');
    const botCall = await postRpc(botReg.httpUrl, botReg.token, {
      jsonrpc: '2.0',
      id: 202,
      method: 'tools/call',
      params: { name: 'bot_ping', arguments: { msg: 'hello' } },
    });
    assert.equal(botCall.status, 200);
    assert.equal(botCall.json.result.content[0].text, 'pong:hello');
    assert.equal(botCalls.length, 1);
    const botToken = botReg.token;
    const botUrl = botReg.httpUrl;
    botReg.release();
    const botAfterRelease = await postRpc(botUrl, botToken, { jsonrpc: '2.0', id: 203, method: 'ping' });
    assert.equal(botAfterRelease.status, 401, 'released bot bridge token returns 401');
  }

  // --- Session release revokes token immediately ---------------------------------------
  const revokedToken = antigravityReg.token;
  const revokedUrl = antigravityReg.httpUrl;
  antigravityReg.release();
  antigravityReg = null;
  const afterRelease = await postRpc(revokedUrl, revokedToken, {
    jsonrpc: '2.0',
    id: 17,
    method: 'ping',
  });
  assert.equal(afterRelease.status, 401, 'released session token is rejected immediately with 401');

  // Codex session still works while Antigravity's was released.
  const codexPing = await postRpc(codexReg.httpUrl, codexReg.token, {
    jsonrpc: '2.0',
    id: 3,
    method: 'ping',
  });
  assert.equal(codexPing.status, 200, 'other active session remains unaffected');
  codexReg.release();
  codexReg = null;

  // --- closeMcpBridge() shuts down cleanly and allows restart --------------------------
  await closeMcpBridge();
  await assert.rejects(
    fetch(revokedUrl, { method: 'POST', headers: { Authorization: `Bearer ${revokedToken}` } }),
    'closed server no longer accepts connections'
  );
  const restarted = await ensureMcpHttpBridge();
  assert.match(restarted.httpUrl, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  await closeMcpBridge();

  // --- Unix socket path stays safely under macOS 104-byte sun_path limit --------------
  {
    const longUserData = path.join('/Users/someone/Library/Application Support/Durango Code/very/deep/nested/profile/dir/that/exceeds/limit');
    const resolvedLong = resolveMcpBridgeSocketPath({
      userDataDir: longUserData,
      tmpDir: '/tmp',
      platform: 'darwin',
    });
    assert.ok(
      Buffer.byteLength(resolvedLong, 'utf8') <= UNIX_SOCKET_MAX_PATH_BYTES,
      `socket path must stay <= ${UNIX_SOCKET_MAX_PATH_BYTES} bytes, got ${Buffer.byteLength(resolvedLong, 'utf8')}: ${resolvedLong}`
    );
    assert.ok(resolvedLong.startsWith('/tmp/omcp-'));
    const winPipe = resolveMcpBridgeSocketPath({ userDataDir: longUserData, platform: 'win32' });
    assert.match(winPipe, /^\\\\\.\\pipe\\orion-mcp-[0-9a-f]{16}$/);
  }

  // --- handleMcpBridgeConnection caps socket buffer size ------------------------------
  {
    const fakeSocket = new EventEmitter();
    let destroyedError = null;
    fakeSocket.write = () => {};
    fakeSocket.destroy = (err) => {
      destroyedError = err;
    };
    handleMcpBridgeConnection(fakeSocket, { maxBufferBytes: 1024 });
    fakeSocket.emit('data', Buffer.alloc(600, 'a'));
    assert.equal(destroyedError, null, 'under limit stays open');
    fakeSocket.emit('data', Buffer.alloc(600, 'b'));
    assert.ok(destroyedError instanceof Error, 'exceeding buffer cap destroys socket');
    assert.match(destroyedError.message, /maximum buffer size/i);
  }

  // --- cleanupLegacyMcpBridgeConfigs removes both mcp-runs and orion-mcp-runs ---------
  {
    const botRunsDir = path.join(testRoot, 'orion-mcp-runs', 'stale-token');
    const stdRunsDir = path.join(testRoot, 'mcp-runs', 'stale-token');
    await fs.mkdir(botRunsDir, { recursive: true });
    await fs.mkdir(stdRunsDir, { recursive: true });
    await cleanupLegacyMcpBridgeConfigs();
    await assert.rejects(fs.access(botRunsDir), 'orion-mcp-runs cleaned on startup');
    await assert.rejects(fs.access(stdRunsDir), 'mcp-runs cleaned on startup');
  }

  // --- cancelPendingSubagentRequests & abortController settle pending promises --------
  {
    const liveSender = { isDestroyed: () => false, send: () => {} };
    const abortController = new AbortController();
    const spawnPromise = requestSubagentSpawn(
      { getSender: () => liveSender, threadId: 't-abort', projectPath: testRoot, accessMode: 'full-access', abortController },
      { model: 'claude', prompt: 'hello' }
    );
    const stopPromise = requestSubagentStop(
      { getSender: () => liveSender, threadId: 't-abort', abortController },
      { all: true }
    );
    assert.equal(pendingSubagentSpawns.size, 1);
    assert.equal(pendingSubagentStops.size, 1);
    abortController.abort();
    assert.match(await spawnPromise, /aborted/i);
    assert.match(await stopPromise, /aborted/i);
    assert.equal(pendingSubagentSpawns.size, 0);
    assert.equal(pendingSubagentStops.size, 0);

    // Window close / quit drain settles all remaining spawns & stops.
    const spawnQuit = requestSubagentSpawn(
      { getSender: () => liveSender, threadId: 't-quit', projectPath: testRoot, accessMode: 'full-access' },
      { model: 'claude', prompt: 'hello' }
    );
    const stopQuit = requestSubagentStop(
      { getSender: () => liveSender, threadId: 't-quit' },
      { all: true }
    );
    cancelPendingSubagentRequests();
    assert.match(await spawnQuit, /no longer available/i);
    assert.match(await stopQuit, /no longer available/i);
    assert.equal(pendingSubagentSpawns.size, 0);
    assert.equal(pendingSubagentStops.size, 0);
  }

  // --- Codex HTTP MCP bridge config & folding -----------------------------------------
  const wave24Reg = await registerMcpBridgeForRun({
    getSender: () => fakeSender,
    threadId: 'thread-wave24-codex',
    runId: 'run-wave24-codex',
    projectPath: testRoot,
    providerId: 'codex',
    accessMode: 'full-access',
    browserMode: 'off',
    userServers: [],
  });
  assert.ok(wave24Reg?.httpUrl, 'wave24 codex bridge registered with httpUrl');
  try {
    const httpConfig = codexMcpBridgeConfig('orion', wave24Reg, {
      toolTimeoutSec: 7200,
      defaultEnv: { ELECTRON_RUN_AS_NODE: '1' },
    });
    assert.equal(httpConfig['mcp_servers.orion.enabled'], true);
    assert.equal(httpConfig['mcp_servers.orion.url'], wave24Reg.httpUrl);
    assert.deepEqual(httpConfig['mcp_servers.orion.http_headers'], {
      Authorization: `Bearer ${wave24Reg.token}`,
    });
    assert.equal(httpConfig['mcp_servers.orion.command'], undefined, 'HTTP mode omits stdio command');

    const stdioFallback = codexMcpBridgeConfig(
      'orion',
      { command: '/orion', args: ['shim.cjs'] },
      { toolTimeoutSec: 3600, defaultEnv: { ELECTRON_RUN_AS_NODE: '1' } }
    );
    assert.equal(stdioFallback['mcp_servers.orion.enabled'], true);
    assert.equal(stdioFallback['mcp_servers.orion.command'], '/orion');
    assert.deepEqual(stdioFallback['mcp_servers.orion.env'], { ELECTRON_RUN_AS_NODE: '1' });
    assert.equal(stdioFallback['mcp_servers.orion.url'], undefined);

    // Folding an HTTP bridge onto an existing stdio table entry must strip opposing transport keys.
    const mixedFold = foldCodexMcpServers({
      mcp_servers: {
        orion: { command: '/old-shim', args: ['old.cjs'], env: { FOO: '1' }, cwd: '/tmp' },
        linear: { enabled: true, url: 'https://linear.test/mcp' },
      },
      ...httpConfig,
    });
    assert.equal(mixedFold.mcp_servers.orion.url, wave24Reg.httpUrl);
    assert.equal(mixedFold.mcp_servers.orion.command, undefined, 'strips stale stdio command');
    assert.equal(mixedFold.mcp_servers.orion.args, undefined, 'strips stale stdio args');
    assert.equal(mixedFold.mcp_servers.orion.env, undefined, 'strips stale stdio env');
    assert.equal(mixedFold.mcp_servers.orion.cwd, undefined, 'strips stale stdio cwd');
    assert.equal(
      isCodexHttpMcpTransportError({ message: 'invalid transport in mcp_servers.orion' }, ['orion']),
      true
    );
    assert.equal(
      isCodexHttpMcpTransportError({ message: 'invalid transport in mcp_servers.other' }, ['orion']),
      false
    );

    const dottedAppCfg = codexAppServerConfig(
      { providerId: 'codex', slug: 'gpt-6-luna' },
      { orionMcp: wave24Reg, threadId: 't-http-codex' }
    );
    assert.equal(dottedAppCfg['mcp_servers.orion.url'], wave24Reg.httpUrl);
    assert.deepEqual(dottedAppCfg['mcp_servers.orion.http_headers'], {
      Authorization: `Bearer ${wave24Reg.token}`,
    });
    assert.equal(dottedAppCfg['mcp_servers.orion.command'], undefined);

    const foldedAppCfg = codexAppServerConfig(
      { providerId: 'codex', slug: 'gpt-6-luna' },
      {
        orionMcp: wave24Reg,
        threadId: 't-http-codex-folded',
        mcpRuntimeConfig: { mcp_servers: { linear: { enabled: true, url: 'https://linear.test/mcp' } } },
      }
    );
    assert.equal(foldedAppCfg['mcp_servers.orion.url'], undefined, 'folded into mcp_servers table');
    assert.equal(foldedAppCfg.mcp_servers.orion.url, wave24Reg.httpUrl);
    assert.deepEqual(foldedAppCfg.mcp_servers.orion.http_headers, {
      Authorization: `Bearer ${wave24Reg.token}`,
    });
    assert.equal(foldedAppCfg.mcp_servers.orion.default_tools_approval_mode, 'approve');

    // --- Streamable HTTP SSE notification for on-demand Desktop Control -----------------
    const odToken = crypto.randomUUID();
    mcpBridgeSessions.set(odToken, {
      token: odToken,
      getSender: () => fakeSender,
      threadId: 't-http-od',
      runId: 'run-http-od',
      projectPath: testRoot,
      providerId: 'codex',
      accessMode: 'full-access',
      browserMode: 'off',
      desktopControl: {
        enabled: true,
        scopeMode: 'all',
        allowedApps: [],
        showHud: true,
        pauseOnTakeover: true,
        toolLoading: 'on-demand',
      },
      abortController: new AbortController(),
      released: false,
      turnGeneration: 1,
    });
    try {
      const initRes = await postRpc(wave24Reg.httpUrl, odToken, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18' },
      });
      assert.deepEqual(initRes.json.result.capabilities.tools, { listChanged: true });

      const sseRes = await fetch(wave24Reg.httpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
          Authorization: `Bearer ${odToken}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'load_tools', arguments: { tools: ['computer_repl'] } },
        }),
      });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get('content-type') || '', /^text\/event-stream/i);
      const sseText = await sseRes.text();
      const events = sseText
        .split('\n\n')
        .map((frame) => frame.trim())
        .filter(Boolean)
        .map((frame) => {
          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
          return JSON.parse(dataLine.slice(6));
        });
      assert.equal(events.length, 2, 'emits list_changed notification followed by tools/call reply');
      assert.deepEqual(events[0], { jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      assert.equal(events[1].id, 2);
      assert.equal(events[1].result.isError, false);
    } finally {
      mcpBridgeSessions.delete(odToken);
    }

    // --- Stdio shim multiplexes calls over a single persistent Unix socket --------------
    const muxSocketPath = path.join(testRoot, 'mux-shim.sock');
    let connectionCount = 0;
    const activeSockets = new Set();
    const cancelledIds = [];
    const deferredReplies = new Map();
    const muxServer = net.createServer((socket) => {
      connectionCount += 1;
      activeSockets.add(socket);
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.cancel) {
            cancelledIds.push(msg.id);
            deferredReplies.delete(msg.id);
            continue;
          }
          if (msg.tool === '__tools') {
            socket.write(
              `${JSON.stringify({
                id: msg.id,
                ok: true,
                text: '',
                tools: [
                  { name: 'echo_fast', description: 'fast', inputSchema: { type: 'object', properties: { tag: { type: 'string' } } } },
                  { name: 'slow_wait', description: 'slow', inputSchema: { type: 'object', properties: { tag: { type: 'string' } } } },
                ],
              })}\n`
            );
            continue;
          }
          if (msg.tool === 'slow_wait') {
            deferredReplies.set(msg.id, { socket, msg });
            continue;
          }
          socket.write(`${JSON.stringify({ id: msg.id, ok: true, text: `ok:${msg.args?.tag || ''}` })}\n`);
        }
      });
      socket.on('close', () => activeSockets.delete(socket));
    });
    await new Promise((resolve) => muxServer.listen(muxSocketPath, resolve));
    const shimProc = spawn(
      process.execPath,
      [wave24Reg.shimPath, '--socket', muxSocketPath, '--token', 'mux-token'],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'inherit'] }
    );
    const pendingRpc = new Map();
    let stdoutBuf = '';
    shimProc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined) {
          pendingRpc.get(msg.id)?.(msg);
          pendingRpc.delete(msg.id);
        }
      }
    });
    let rpcSeq = 1;
    const rpc = (method, params) =>
      new Promise((resolve) => {
        const id = rpcSeq++;
        pendingRpc.set(id, resolve);
        shimProc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    try {
      const list = await rpc('tools/list', {});
      assert.ok(list.result.tools.some((t) => t.name === 'echo_fast'));
      const first = await rpc('tools/call', { name: 'echo_fast', arguments: { tag: 'a' } });
      const second = await rpc('tools/call', { name: 'echo_fast', arguments: { tag: 'b' } });
      assert.equal(first.result.content[0].text, 'ok:a');
      assert.equal(second.result.content[0].text, 'ok:b');
      assert.equal(connectionCount, 1, 'sequential calls reuse a single persistent socket');

      // Start two concurrent slow calls, cancel only the first, and verify the sibling finishes on the same socket.
      const slowAId = rpcSeq++;
      let slowAReceived = false;
      pendingRpc.set(slowAId, () => {
        slowAReceived = true;
      });
      shimProc.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: slowAId, method: 'tools/call', params: { name: 'slow_wait', arguments: { tag: 'A' } } })}\n`
      );
      const slowBId = rpcSeq++;
      const slowBPromise = new Promise((resolve) => pendingRpc.set(slowBId, resolve));
      shimProc.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: slowBId, method: 'tools/call', params: { name: 'slow_wait', arguments: { tag: 'B' } } })}\n`
      );
      for (let i = 0; i < 40 && deferredReplies.size < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(deferredReplies.size, 2);
      assert.equal(connectionCount, 1, 'concurrent calls share the single persistent socket');

      shimProc.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: slowAId, reason: 'abort A' } })}\n`
      );
      for (let i = 0; i < 40 && cancelledIds.length < 1; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(cancelledIds.length, 1, 'server received per-call cancel frame');
      assert.equal(slowAReceived, false, 'cancelled MCP request does not emit a JSON-RPC reply');
      // Now reply to slowB on the still-open shared socket.
      const remaining = [...deferredReplies.values()][0];
      remaining.socket.write(`${JSON.stringify({ id: remaining.msg.id, ok: true, text: 'slow-B-done' })}\n`);
      const slowBRes = await slowBPromise;
      assert.equal(slowBRes.result.isError, false);
      assert.equal(slowBRes.result.content[0].text, 'slow-B-done');
      assert.equal(connectionCount, 1, 'cancelling one call did not drop the shared socket');

      // Dropping the server socket reconnects cleanly on the next call.
      for (const s of [...activeSockets]) s.destroy();
      await new Promise((r) => setTimeout(r, 20));
      const afterDrop = await rpc('tools/call', { name: 'echo_fast', arguments: { tag: 'reconnected' } });
      assert.equal(afterDrop.result.content[0].text, 'ok:reconnected');
      assert.equal(connectionCount, 2, 'reconnected once after socket drop');
    } finally {
      shimProc.kill();
      for (const s of [...activeSockets]) s.destroy();
      muxServer.close();
    }
  } finally {
    wave24Reg.release();
  }

  // Headless local-chat subagent spawning (no renderer Driver thread):
  // spawn_subagent and stop_subagent execute via headlessSubagentRunner instead of failing with "Driver thread not found".
  let headlessCalls = [];
  let headlessSubAborted = false;
  const headlessReg = await registerMcpBridgeForRun({
    getSender: () => null,
    threadId: 'chat_web_thread_not_in_code_store',
    runId: 'cjob_headless_1',
    projectPath: testRoot,
    projectId: null,
    providerId: 'codex',
    modelId: 'gpt-6.3-astra',
    accessMode: 'full-access',
    excludeTools: ['request_user_action', 'request_secret', 'project_notes'],
    headlessSubagentRunner: async (req) => {
      headlessCalls.push(req);
      if (req.prompt === 'hang') {
        await new Promise((resolve) => {
          req.signal.addEventListener('abort', () => {
            headlessSubAborted = true;
            resolve();
          }, { once: true });
        });
        return { ok: false, stopped: true, result: 'aborted' };
      }
      return { ok: true, result: `Reviewed by ${req.model} (${req.effort || 'default'})` };
    },
  });
  try {
    const hList = await postRpc(headlessReg.httpUrl, headlessReg.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    const hNames = hList.json.result.tools.map((t) => t.name);
    assert.ok(hNames.includes('spawn_subagent'));
    assert.equal(hNames.includes('request_user_action'), false);
    assert.equal(hNames.includes('project_notes'), false);

    const hSpawn = await postRpc(headlessReg.httpUrl, headlessReg.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'spawn_subagent', arguments: { model: 'gemini-4-neon', effort: 'high', prompt: 'Review local chat' } },
    });
    assert.equal(hSpawn.status, 200);
    assert.equal(hSpawn.json.result.isError, false);
    assert.equal(hSpawn.json.result.content[0].text, 'Reviewed by gemini-4-neon (high)');
    assert.equal(headlessCalls.length, 1);

    // Stopping a running headless subagent aborts its signal cleanly.
    const hangPromise = postRpc(headlessReg.httpUrl, headlessReg.token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'spawn_subagent', arguments: { model: 'gemini-4-neon', title: 'Neon review', prompt: 'hang' } },
    });
    for (let i = 0; i < 40 && headlessCalls.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const stopRes = await postRpc(headlessReg.httpUrl, headlessReg.token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'stop_subagent', arguments: { model: 'neon' } },
    });
    assert.equal(stopRes.json.result.isError, false);
    assert.match(stopRes.json.result.content[0].text, /Stopped gemini-4-neon/);
    await hangPromise;
    assert.equal(headlessSubAborted, true);
  } finally {
    headlessReg.release();
  }

  // Headless Antigravity background subagents must be scoped per runId so an unwinding aborted subagent
  // from Turn 1 cannot leak into Turn 2 on the same chatThreadId, and spawn_subagent uses headless-accurate copy.
  let releaseTurn1Sub;
  const turn1SubGate = new Promise((resolve) => { releaseTurn1Sub = resolve; });
  const agyTurn1Reg = await registerMcpBridgeForRun({
    getSender: () => null,
    threadId: 'shared_chat_thread_agy',
    runId: 'cjob_agy_turn_1',
    projectPath: testRoot,
    projectId: null,
    providerId: 'antigravity',
    modelId: 'gemini-4-neon',
    accessMode: 'full-access',
    headlessSubagentRunner: async () => {
      await turn1SubGate;
      return { ok: false, stopped: true, result: 'turn 1 stopped late' };
    },
  });
  const agySpawnRes = await postRpc(agyTurn1Reg.httpUrl, agyTurn1Reg.token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'spawn_subagent', arguments: { model: 'gemini-4-neon', prompt: 'slow work' } },
  });
  assert.equal(agySpawnRes.json.result.isError, false);
  assert.match(agySpawnRes.json.result.content[0].text, /uncollected subagents stop when this turn ends/i);
  assert.equal(agySpawnRes.json.result.content[0].text.includes('automatically resumes with it'), false);
  // Release Turn 1 while its headless subagent is still unwinding.
  agyTurn1Reg.release();

  const agyTurn2Reg = await registerMcpBridgeForRun({
    getSender: () => null,
    threadId: 'shared_chat_thread_agy',
    runId: 'cjob_agy_turn_2',
    projectPath: testRoot,
    projectId: null,
    providerId: 'antigravity',
    modelId: 'gemini-4-neon',
    accessMode: 'full-access',
    headlessSubagentRunner: async () => ({ ok: true, result: 'turn 2 ok' }),
  });
  try {
    const waitTurn2 = await postRpc(agyTurn2Reg.httpUrl, agyTurn2Reg.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'wait_subagents', arguments: { timeout_seconds: 1 } },
    });
    assert.equal(waitTurn2.json.result.isError, false);
    assert.match(waitTurn2.json.result.content[0].text, /No subagents are waiting/i);
  } finally {
    releaseTurn1Sub();
    agyTurn2Reg.release();
  }

  console.log('mcp http bridge: ok');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  antigravityReg?.release();
  codexReg?.release();
  for (const id of [...pendingSubagentSpawns.keys()]) pendingSubagentSpawns.delete(id);
  await closeMcpBridge();
  await fs.rm(testRoot, { recursive: true, force: true });
  app.exit(process.exitCode ?? 0);
}
