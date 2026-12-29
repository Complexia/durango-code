import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import {
  grokPermissionModeForAccessMode,
  grokSessionModeForAccessMode,
} from '../src/main/grok-access-mode.js';

assert.equal(grokSessionModeForAccessMode('read-only'), 'default');
assert.equal(grokSessionModeForAccessMode('workspace-write'), 'default');
assert.equal(grokSessionModeForAccessMode('full-access'), null);
assert.equal(grokPermissionModeForAccessMode('read-only'), 'default');
assert.equal(grokPermissionModeForAccessMode('workspace-write'), 'default');
assert.equal(grokPermissionModeForAccessMode('full-access'), null);

const {
  createGrokAcpDriver,
  grokStatsFromPromptResult,
  grokStatsFromUsageUpdate,
  grokSubagentUpdatesCandidates,
  normalizeGrokSlashCommands,
} = await import('../src/main/grok-driver.js');
const { createGrokSessionManager } = await import('../src/main/grok-session-manager.js');
const { EventEmitter } = await import('node:events');
const { commandForModel } = await import('../src/main/command-for-model.js');
const { forkGrokSessionDir } = await import('../src/main/session-fork.js');

const runDriver = async (accessMode, { attachments = [], promptCapabilities } = {}) => {
  const requests = [];
  let driver;
  const child = {
    stdin: {
      write(raw) {
        const request = JSON.parse(raw);
        requests.push(request);
        queueMicrotask(() => {
          if (request.method === 'initialize') {
            driver.handleMessage({
              jsonrpc: '2.0',
              id: request.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: promptCapabilities ? { promptCapabilities } : {},
              },
            });
            return;
          }
          if (request.method === 'session/new') {
            driver.handleMessage({
              jsonrpc: '2.0',
              id: request.id,
              result: { sessionId: 'session-1' },
            });
            return;
          }
          if (request.method === 'session/prompt') {
            driver.handleMessage({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'done' },
                },
              },
            });
          }
          driver.handleMessage({ jsonrpc: '2.0', id: request.id, result: {} });
        });
      },
    },
  };
  let text = '';
  driver = createGrokAcpDriver({
    child,
    cwd: '/tmp/orion-grok-driver-test',
    promptText: 'Inspect only.',
    attachments,
    resumeSessionId: null,
    accessMode,
    callbacks: {
      onSessionId() {},
      onReasoning() {},
      onText(chunk) {
        text += chunk;
      },
      onActivity() {},
      onFatal(error) {
        throw new Error(error);
      },
      onTurnEnd() {},
    },
  });
  await driver.start();
  assert.equal(text, 'done');
  return requests;
};

const readOnlyRequests = await runDriver('read-only');
assert.deepEqual(
  readOnlyRequests.find((request) => request.method === 'session/set_mode')?.params,
  { sessionId: 'session-1', modeId: 'default' }
);
assert.equal(
  readOnlyRequests.some(
    (request) => request.method === 'session/set_mode' && request.params?.modeId === 'plan'
  ),
  false
);

const workspaceWriteRequests = await runDriver('workspace-write');
assert.equal(
  workspaceWriteRequests.find((request) => request.method === 'session/set_mode')?.params?.modeId,
  'default'
);

const fullAccessRequests = await runDriver('full-access');
assert.equal(
  fullAccessRequests.some((request) => request.method === 'session/set_mode'),
  false
);

// Attachments respect initialize promptCapabilities (images by default, PDFs when embeddedContext is advertised).
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-grok-attach-'));
try {
  const imgPath = path.join(tmpDir, 'shot.png');
  const pdfPath = path.join(tmpDir, 'spec.pdf');
  const validPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64'
  );
  await fs.writeFile(imgPath, validPng);
  await fs.writeFile(pdfPath, '%PDF-1.7');
  const attachedRequests = await runDriver('read-only', {
    attachments: [
      { path: imgPath, mimeType: 'image/png; charset=binary' },
      { path: pdfPath, mimeType: 'application/pdf' },
    ],
    promptCapabilities: { image: true, embeddedContext: true },
  });
  const promptReq = attachedRequests.find((request) => request.method === 'session/prompt');
  assert.deepEqual(
    promptReq.params.prompt.map((block) => block.type),
    ['text', 'image', 'resource_link']
  );
  assert.equal(promptReq.params.prompt[1].mimeType, 'image/png');
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true });
}

const grokModel = { providerId: 'grok', slug: 'grok-4.6' };
const grokCommand = (accessMode) =>
  commandForModel(grokModel, {
    acp: true,
    accessMode,
    projectPath: '/tmp/orion-grok-driver-test',
    prompt: 'Inspect only.',
  });

assert.deepEqual(grokCommand('read-only').slice(0, 4), [
  'grok',
  '--permission-mode',
  'default',
  'agent',
]);
assert.deepEqual(grokCommand('workspace-write').slice(0, 4), [
  'grok',
  '--permission-mode',
  'default',
  'agent',
]);
assert.deepEqual(grokCommand('full-access').slice(0, 3), ['grok', '--always-approve', 'agent']);

// Workspace-write enforces workspace boundary on mutations and strips allow_always.
const permRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-grok-perm-'));
try {
  const wsDir = path.join(permRoot, 'ws');
  const outsideDir = path.join(permRoot, 'outside');
  await fs.mkdir(wsDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(wsDir, 'inside.txt'), 'ok');
  await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'nope');
  const escapeLink = path.join(wsDir, 'escape-link.txt');
  await fs.symlink(path.join(outsideDir, 'secret.txt'), escapeLink);

  const runPermissionCheck = (accessMode, messages) => {
    const written = [];
    const activities = [];
    const child = {
      stdin: {
        write(raw) {
          written.push(JSON.parse(raw));
        },
      },
    };
    const driver = createGrokAcpDriver({
      child,
      cwd: wsDir,
      promptText: 'Test',
      resumeSessionId: null,
      accessMode,
      callbacks: {
        onSessionId() {},
        onReasoning() {},
        onText() {},
        onActivity(activity) {
          activities.push(activity);
        },
        onFatal(error) {
          throw new Error(error);
        },
        onTurnEnd() {},
      },
    });
    for (const msg of messages) driver.handleMessage(msg);
    driver.dispose();
    return { written, activities };
  };

  const permOptions = [
    { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
  ];

  // 1. Inside-workspace edit is approved with allow_once (never allow_always).
  {
    const { written } = runPermissionCheck('workspace-write', [
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'session/request_permission',
        params: {
          toolCall: {
            toolCallId: 'tc-in',
            kind: 'edit',
            rawInput: { file_path: path.join(wsDir, 'inside.txt') },
          },
          options: permOptions,
        },
      },
    ]);
    assert.deepEqual(written[0]?.result?.outcome, { outcome: 'selected', optionId: 'allow_once' });
  }

  // 2. If only allow_always is offered on a path-gated edit, it must be stripped (cancelled).
  {
    const { written } = runPermissionCheck('workspace-write', [
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'session/request_permission',
        params: {
          toolCall: {
            toolCallId: 'tc-always-only',
            kind: 'edit',
            locations: [{ path: path.join(wsDir, 'new-file.txt') }],
          },
          options: [{ optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' }],
        },
      },
    ]);
    assert.deepEqual(written[0]?.result?.outcome, { outcome: 'cancelled' });
  }

  // 3. Outside-workspace edit is denied.
  {
    const { written } = runPermissionCheck('workspace-write', [
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'session/request_permission',
        params: {
          toolCall: {
            toolCallId: 'tc-out',
            kind: 'edit',
            rawInput: { file_path: path.join(outsideDir, 'secret.txt') },
          },
          options: permOptions,
        },
      },
    ]);
    assert.deepEqual(written[0]?.result?.outcome, { outcome: 'selected', optionId: 'reject_once' });
  }

  // 4. Symlink inside workspace escaping outside is denied.
  {
    const { written } = runPermissionCheck('workspace-write', [
      {
        jsonrpc: '2.0',
        id: 13,
        method: 'session/request_permission',
        params: {
          toolCall: {
            toolCallId: 'tc-symlink',
            kind: 'edit',
            rawInput: { path: escapeLink },
          },
          options: permOptions,
        },
      },
    ]);
    assert.deepEqual(written[0]?.result?.outcome, { outcome: 'selected', optionId: 'reject_once' });
  }

  // 5. Edit with no target path is denied.
  {
    const { written } = runPermissionCheck('workspace-write', [
      {
        jsonrpc: '2.0',
        id: 14,
        method: 'session/request_permission',
        params: {
          toolCall: { toolCallId: 'tc-notarget', kind: 'edit', rawInput: {} },
          options: permOptions,
        },
      },
    ]);
    assert.deepEqual(written[0]?.result?.outcome, { outcome: 'selected', optionId: 'reject_once' });
  }

  // 6. Prior tool_call update's known.filePath inside workspace is honored.
  {
    const { written } = runPermissionCheck('workspace-write', [
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-known',
            kind: 'edit',
            rawInput: { file_path: path.join(wsDir, 'inside.txt') },
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 15,
        method: 'session/request_permission',
        params: {
          toolCall: { toolCallId: 'tc-known', kind: 'edit' },
          options: permOptions,
        },
      },
    ]);
    assert.deepEqual(written[0]?.result?.outcome, { outcome: 'selected', optionId: 'allow_once' });
  }

  // 7. dispose() settles pending requests cleanly and cancels throttled emit timers.
  {
    let fatalCalled = false;
    let turnEndCalled = false;
    const activities = [];
    const driver = createGrokAcpDriver({
      child: { stdin: { write() {} } },
      cwd: wsDir,
      promptText: 'Dispose test',
      resumeSessionId: null,
      accessMode: 'workspace-write',
      callbacks: {
        onSessionId() {},
        onReasoning() {},
        onText() {},
        onActivity(activity) {
          activities.push(activity);
        },
        onFatal() {
          fatalCalled = true;
        },
        onTurnEnd() {
          turnEndCalled = true;
        },
      },
    });
    const startPromise = driver.start();
    // Emit two rapid updates so the second schedules a throttled emitTimer.
    driver.handleMessage({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-timer',
          kind: 'execute',
          rawInput: { command: 'echo 1' },
        },
      },
    });
    driver.handleMessage({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-timer',
          rawOutput: { output_for_prompt: 'chunk' },
        },
      },
    });
    const countBeforeDispose = activities.length;
    driver.dispose();
    await startPromise;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(fatalCalled, false, 'dispose settles pending start without firing onFatal');
    assert.equal(turnEndCalled, false, 'dispose settles pending start without firing onTurnEnd');
    assert.equal(activities.length, countBeforeDispose, 'dispose clears throttled emit timers');
  }

  // 8. Pre-approved Orion MCP tools work for both `orion__*` (use_tool) and `mcp__orion__*` (direct ACP MCP).
  {
    const { written } = runPermissionCheck('read-only', [
      {
        jsonrpc: '2.0',
        id: 16,
        method: 'session/request_permission',
        params: {
          toolCall: {
            toolCallId: 'tc-mcp-direct',
            kind: 'other',
            _meta: { 'x.ai/tool': { name: 'mcp__orion__read_thread' } },
          },
          options: permOptions,
        },
      },
      {
        jsonrpc: '2.0',
        id: 17,
        method: 'session/request_permission',
        params: {
          toolCall: {
            toolCallId: 'tc-mcp-remember-ro',
            kind: 'other',
            _meta: { 'x.ai/tool': { name: 'mcp__orion__remember' } },
          },
          options: permOptions,
        },
      },
    ]);
    assert.deepEqual(written[0]?.result?.outcome, { outcome: 'selected', optionId: 'allow_once' });
    assert.deepEqual(written[1]?.result?.outcome, { outcome: 'selected', optionId: 'reject_once' });
  }
} finally {
  await fs.rm(permRoot, { recursive: true, force: true });
}

// 9. Grok ACP command omits legacy --plugin-dir even when orionMcp has a pluginDir.
{
  const cmdWithMcp = commandForModel(grokModel, {
    acp: true,
    accessMode: 'full-access',
    projectPath: '/tmp/orion-grok-driver-test',
    prompt: 'Hello',
    orionMcp: { pluginDir: '/tmp/legacy-plugin-dir' },
  });
  assert.equal(cmdWithMcp.includes('--plugin-dir'), false, 'Grok ACP should pass MCP servers over ACP, not --plugin-dir');
}

// 10. HTTP MCP over ACP, session/resume preference + fallback, usage_update stats, cancel() & closeSession().
{
  const stdioMcp = [{ name: 'orion', command: '/usr/bin/node', args: ['shim.cjs'], env: [] }];
  const httpMcp = [{ type: 'http', name: 'orion', url: 'http://127.0.0.1:4555/mcp', headers: [{ name: 'Authorization', value: 'Bearer tok' }] }];

  // 10a. HTTP MCP selected when mcpCapabilities.http === true, and session/resume used when advertised.
  {
    const sent = [];
    const liveStats = [];
    let endedResult = null;
    let driver;
    const child = {
      stdin: {
        write(raw) {
          const msg = JSON.parse(raw);
          sent.push(msg);
          queueMicrotask(() => {
            if (msg.method === 'initialize') {
              driver.handleMessage({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: {
                    loadSession: true,
                    mcpCapabilities: { http: true, sse: true },
                    sessionCapabilities: { resume: {}, close: {} },
                    promptCapabilities: { image: true, embeddedContext: true },
                  },
                },
              });
              return;
            }
            if (msg.method === 'session/resume') {
              driver.handleMessage({ jsonrpc: '2.0', id: msg.id, result: {} });
              return;
            }
            if (msg.method === 'session/prompt') {
              driver.handleMessage({
                jsonrpc: '2.0',
                method: 'session/update',
                params: { update: { sessionUpdate: 'usage_update', used: 42000, size: 256000 } },
              });
              driver.handleMessage({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  usage: { inputTokens: 1200, outputTokens: 300, thoughtTokens: 50 },
                  _meta: { totalTokens: 1500, modelId: 'grok-4.7' },
                },
              });
              return;
            }
            if (msg.method === 'session/close') {
              driver.handleMessage({ jsonrpc: '2.0', id: msg.id, result: {} });
            }
          });
        },
      },
    };
    driver = createGrokAcpDriver({
      child,
      cwd: '/tmp/orion-grok-driver-test',
      promptText: 'Continue',
      resumeSessionId: 'sess-prev',
      accessMode: 'full-access',
      mcpServers: stdioMcp,
      httpMcpServers: httpMcp,
      callbacks: {
        onSessionId() {},
        onReasoning() {},
        onText() {},
        onActivity() {},
        onStats(stats) {
          liveStats.push(stats);
        },
        onFatal(err) {
          throw new Error(err);
        },
        onTurnEnd(result) {
          endedResult = result;
        },
      },
    });
    await driver.start();
    await driver.closeSession();
    const resumeReq = sent.find((m) => m.method === 'session/resume');
    assert.ok(resumeReq, 'should prefer session/resume when advertised');
    assert.equal(sent.some((m) => m.method === 'session/load'), false, 'should skip session/load when session/resume succeeds');
    assert.deepEqual(resumeReq.params.mcpServers, httpMcp, 'should pass HTTP MCP servers when mcpCapabilities.http is true');
    assert.deepEqual(liveStats, [{ contextTokens: 42000, contextWindow: 256000 }]);
    assert.deepEqual(grokStatsFromPromptResult(endedResult), {
      inputTokens: 1200,
      outputTokens: 300,
      reasoningTokens: 50,
      totalTokens: 1500,
      modelId: 'grok-4.7',
    });
    assert.ok(sent.some((m) => m.method === 'session/close' && m.params?.sessionId === 'sess-prev'), 'closeSession should send session/close');
  }

  // 10b. Fallback to stdio MCP and session/load when http/resume are absent; cancel() sends session/cancel then session/close.
  {
    const sent = [];
    let promptReqId = null;
    let driver;
    const child = {
      stdin: {
        write(raw) {
          const msg = JSON.parse(raw);
          sent.push(msg);
          queueMicrotask(() => {
            if (msg.method === 'initialize') {
              driver.handleMessage({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: {
                    loadSession: true,
                    sessionCapabilities: { close: {} },
                  },
                },
              });
              return;
            }
            if (msg.method === 'session/load') {
              driver.handleMessage({ jsonrpc: '2.0', id: msg.id, result: {} });
              return;
            }
            if (msg.method === 'session/prompt') {
              promptReqId = msg.id;
              return;
            }
            if (msg.method === 'session/cancel' && promptReqId !== null) {
              driver.handleMessage({ jsonrpc: '2.0', id: promptReqId, result: { stopReason: 'cancelled' } });
              return;
            }
            if (msg.method === 'session/close') {
              driver.handleMessage({ jsonrpc: '2.0', id: msg.id, result: {} });
            }
          });
        },
      },
    };
    let fatalCalled = false;
    driver = createGrokAcpDriver({
      child,
      cwd: '/tmp/orion-grok-driver-test',
      promptText: 'Long turn',
      resumeSessionId: 'sess-legacy',
      accessMode: 'full-access',
      mcpServers: stdioMcp,
      httpMcpServers: httpMcp,
      callbacks: {
        onSessionId() {},
        onReasoning() {},
        onText() {},
        onActivity() {},
        onFatal() {
          fatalCalled = true;
        },
        onTurnEnd() {
          throw new Error('cancelled turn should not fire onTurnEnd');
        },
      },
    });
    const startPromise = driver.start();
    // Wait until session/prompt is in flight.
    for (let i = 0; i < 20 && promptReqId === null; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(promptReqId !== null, 'session/prompt should be active');
    const settled = await driver.cancel();
    await startPromise;
    assert.equal(settled, true, 'cancel should settle cleanly after session/cancel');
    assert.equal(fatalCalled, false);
    const loadReq = sent.find((m) => m.method === 'session/load');
    assert.deepEqual(loadReq?.params?.mcpServers, stdioMcp, 'should fall back to stdio MCP when http is not advertised');
    assert.ok(sent.some((m) => m.method === 'session/cancel' && m.params?.sessionId === 'sess-legacy'));
    assert.ok(sent.some((m) => m.method === 'session/close' && m.params?.sessionId === 'sess-legacy'));
  }

  assert.deepEqual(grokStatsFromUsageUpdate({ used: 1000, size: 500000 }), {
    contextTokens: 1000,
    contextWindow: 500000,
  });
}

// 11. Grok 2.0 agent-host session forking (meta.json + usage.json + session.sqlite manifest) & subagent candidates.
{
  const fakeGrokHome = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-grok-fork-'));
  try {
    const origId = '11111111-1111-4111-8111-111111111111';
    const srcDir = path.join(fakeGrokHome, 'agent-host', 'sessions', origId);
    await fs.mkdir(srcDir, { recursive: true });
    await fs.writeFile(
      path.join(srcDir, 'meta.json'),
      JSON.stringify({ schemaVersion: 1, sessionId: origId, workspacePaths: ['/tmp/ws'] })
    );
    await fs.writeFile(
      path.join(srcDir, 'usage.json'),
      JSON.stringify({ sessionId: origId, turns: [] })
    );
    await fs.writeFile(path.join(srcDir, 'usage.json.lock'), '');

    let sqliteAvailable = false;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      sqliteAvailable = true;
      const db = new DatabaseSync(path.join(srcDir, 'session.sqlite'));
      db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
      db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
        'agentHost:sessionManifest',
        Buffer.from(JSON.stringify({ sessionId: origId, origin: 'host-native' }), 'utf8')
      );
      db.close();
    } catch {}

    const forkedId = await forkGrokSessionDir(origId, { env: { GROK_HOME: fakeGrokHome } });
    assert.ok(forkedId && forkedId !== origId, 'forkGrokSessionDir should return a fresh session id for agent-host sessions');
    const forkedDir = path.join(fakeGrokHome, 'agent-host', 'sessions', forkedId);
    const forkedMeta = JSON.parse(await fs.readFile(path.join(forkedDir, 'meta.json'), 'utf8'));
    const forkedUsage = JSON.parse(await fs.readFile(path.join(forkedDir, 'usage.json'), 'utf8'));
    assert.equal(forkedMeta.sessionId, forkedId);
    assert.equal(forkedUsage.sessionId, forkedId);
    await assert.rejects(fs.stat(path.join(forkedDir, 'usage.json.lock')), { code: 'ENOENT' });

    if (sqliteAvailable) {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(path.join(forkedDir, 'session.sqlite'), { readOnly: true });
      const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('agentHost:sessionManifest');
      const manifest = JSON.parse(Buffer.from(row.value).toString('utf8'));
      db.close();
      assert.equal(manifest.sessionId, forkedId);
    }

    const candidates = grokSubagentUpdatesCandidates('/tmp/ws', 'child-1', { env: { GROK_HOME: fakeGrokHome } });
    assert.equal(candidates[0], path.join(fakeGrokHome, 'agent-host', 'sessions', 'child-1', 'updates.jsonl'));
    assert.equal(candidates[1], path.join(fakeGrokHome, 'sessions', encodeURIComponent('/tmp/ws'), 'child-1', 'updates.jsonl'));
  } finally {
    await fs.rm(fakeGrokHome, { recursive: true, force: true });
  }
}

// 12. Persistent Grok ACP sessions, config_option updates (reasoning_effort + fast),
// slash command discovery, and idle/recycle/dispose teardown.
{
  const spawned = [];
  const terminated = [];
  const releasedMcps = [];

  const makeMockGrokChild = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.received = [];
    const emitLine = (obj) => child.stdout.emit('data', `${JSON.stringify(obj)}\n`);
    let currentEffort = 'high';
    let currentFast = 'false';
    const currentConfigOptions = () => [
      { id: 'model', category: 'model', type: 'select', currentValue: 'grok-4.7', options: [] },
      { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: currentEffort, options: [] },
      { id: 'fast', type: 'select', currentValue: currentFast, options: [] },
    ];
    child.stdin = {
      write(raw) {
        const msg = JSON.parse(raw);
        child.received.push(msg);
        queueMicrotask(() => {
          if (msg.method === 'initialize') {
            emitLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: {
                  loadSession: true,
                  mcpCapabilities: { http: true },
                  sessionCapabilities: { resume: {}, close: {} },
                  promptCapabilities: { image: true, embeddedContext: true },
                },
                _meta: {
                  availableCommands: [
                    { name: 'compact', description: 'Compress history', input: null },
                    { name: 'always-approve', description: 'Toggle auto-approve', input: { hint: 'on|off' } },
                  ],
                },
              },
            });
            return;
          }
          if (msg.method === 'session/new') {
            emitLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'warm-sess-1',
                configOptions: currentConfigOptions(),
                models: { currentModelId: 'grok-4.7' },
              },
            });
            return;
          }
          if (msg.method === 'session/set_config_option') {
            if (msg.params?.configId === 'reasoning_effort') currentEffort = msg.params.value;
            if (msg.params?.configId === 'fast') currentFast = msg.params.value;
            emitLine({ jsonrpc: '2.0', id: msg.id, result: { configOptions: currentConfigOptions() } });
            return;
          }
          if (msg.method === 'session/prompt') {
            emitLine({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok:${currentEffort}:${currentFast}` } } },
            });
            emitLine({ jsonrpc: '2.0', id: msg.id, result: {} });
            return;
          }
          if (msg.method === 'session/close') {
            emitLine({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        });
      },
    };
    return child;
  };

  const manager = createGrokSessionManager({
    spawnProcess: () => {
      const c = makeMockGrokChild();
      spawned.push(c);
      return c;
    },
    terminateProcess: async (child) => {
      terminated.push(child);
      child.killed = true;
      child.exitCode = 0;
      child.emit('close', 0);
    },
    trackShutdown: () => {},
    idleTimeoutMs: 60_000,
    maxIdleSessions: 2,
    sessionCloseTimeoutMs: 500,
  });

  const rebinds = [];
  const createMcp = async () => {
    const token = `tok-${spawned.length + 1}`;
    return {
      token,
      rebindTurn(info) {
        rebinds.push(info.runId);
      },
      release() {
        releasedMcps.push(token);
      },
    };
  };

  // Turn 1: cold spawn -> initialize + session/new + prompt (high, standard).
  const lease1 = await manager.acquire({
    threadId: 'thread-warm',
    cwd: '/tmp/ws',
    accessMode: 'full-access',
    commandArgs: ['grok', '--always-approve', 'agent', '-m', 'grok-4.7', '--reasoning-effort', 'high', 'stdio'],
    signatureArgs: ['grok', '--always-approve', 'agent', '-m', 'grok-4.7', 'stdio'],
    envKey: '["grok:grok-4.7"]',
    mcpKey: 'mcp-1',
    createMcp,
  });
  assert.equal(lease1.reused, false);
  assert.equal(spawned.length, 1);
  let turn1Text = '';
  const advertisedSlash = [];
  const driver1 = createGrokAcpDriver({
    child: lease1.child,
    cwd: '/tmp/ws',
    model: { providerId: 'grok', slug: 'grok-4.7' },
    reasoningEffort: 'high',
    fast: false,
    promptText: 'Turn 1',
    accessMode: 'full-access',
    sessionState: lease1.entry,
    nextRequestId: lease1.nextRequestId,
    callbacks: {
      onSessionId() {},
      onReasoning() {},
      onText(chunk) { turn1Text += chunk; },
      onActivity() {},
      onSlashCommands(cmds) { advertisedSlash.push(cmds); },
      onFatal(err) { throw new Error(err); },
      onTurnEnd() {},
    },
  });
  lease1.attachHandlers({ onMessage: (m) => driver1.handleMessage(m) });
  await driver1.start();
  driver1.dispose();
  await lease1.release({ keepAlive: true });
  assert.equal(turn1Text, 'ok:high:false');
  assert.deepEqual(advertisedSlash[0], [
    { name: 'compact', description: 'Compress history', argumentHint: '' },
    { name: 'always-approve', description: 'Toggle auto-approve', argumentHint: 'on|off' },
  ]);

  // Turn 2: effort changed to xhigh + Fast enabled -> reuses SAME warm process,
  // skips initialize and session/new, and calls session/set_config_option.
  const lease2 = await manager.acquire({
    threadId: 'thread-warm',
    cwd: '/tmp/ws',
    accessMode: 'full-access',
    commandArgs: ['grok', '--always-approve', 'agent', '-m', 'grok-4.7', '--reasoning-effort', 'xhigh', 'stdio'],
    signatureArgs: ['grok', '--always-approve', 'agent', '-m', 'grok-4.7', 'stdio'],
    envKey: '["grok:grok-4.7"]',
    mcpKey: 'mcp-1',
    resumeSessionId: 'warm-sess-1',
    createMcp,
    rebindMcp: (mcp) => mcp.rebindTurn({ runId: 'run-2' }),
  });
  assert.equal(lease2.reused, true, 'follow-up turn with effort/speed toggle should reuse warm Grok process');
  assert.equal(spawned.length, 1, 'must not spawn a second process');
  assert.deepEqual(rebinds, ['run-2']);
  const reqCountBeforeTurn2 = spawned[0].received.length;
  let turn2Text = '';
  const driver2 = createGrokAcpDriver({
    child: lease2.child,
    cwd: '/tmp/ws',
    model: { providerId: 'grok', slug: 'grok-4.7' },
    reasoningEffort: 'xhigh',
    fast: true,
    promptText: 'Turn 2',
    resumeSessionId: 'warm-sess-1',
    accessMode: 'full-access',
    sessionState: lease2.entry,
    nextRequestId: lease2.nextRequestId,
    callbacks: {
      onSessionId() {},
      onReasoning() {},
      onText(chunk) { turn2Text += chunk; },
      onActivity() {},
      onFatal(err) { throw new Error(err); },
      onTurnEnd() {},
    },
  });
  lease2.attachHandlers({ onMessage: (m) => driver2.handleMessage(m) });
  await driver2.start();
  driver2.dispose();
  await lease2.release({ keepAlive: true });
  assert.equal(turn2Text, 'ok:xhigh:true');
  const turn2Methods = spawned[0].received.slice(reqCountBeforeTurn2).map((m) => m.method);
  assert.deepEqual(
    turn2Methods,
    ['session/set_config_option', 'session/set_config_option', 'session/prompt'],
    'reused warm session should skip initialize/resume and only update changed config options before prompting'
  );

  // Disposing the thread sends session/close, terminates child, and releases MCP.
  const disposedThread = await manager.disposeThread('thread-warm');
  assert.equal(disposedThread, true);
  assert.ok(spawned[0].received.some((m) => m.method === 'session/close' && m.params?.sessionId === 'warm-sess-1'));
  assert.equal(terminated.length, 1);
  assert.equal(releasedMcps.length, 1);
  assert.equal(manager.snapshot().total, 0);

  assert.deepEqual(
    normalizeGrokSlashCommands([
      { name: '/compact', description: 'Compact', input: null },
      { name: 'compact', description: 'Duplicate ignored' },
      { name: 'feedback', description: 'Send feedback', input: { hint: 'text' } },
    ]),
    [
      { name: 'compact', description: 'Compact', argumentHint: '' },
      { name: 'feedback', description: 'Send feedback', argumentHint: 'text' },
    ]
  );

  // H6: acquiring without matching resumeSessionId must NOT reuse a warm process.
  const leaseNoResume = await manager.acquire({
    threadId: 'thread-no-resume',
    cwd: '/tmp/ws',
    accessMode: 'full-access',
    commandArgs: ['grok', '--always-approve', 'agent', '-m', 'grok-4.7', 'stdio'],
    signatureArgs: ['grok', '--always-approve', 'agent', '-m', 'grok-4.7', 'stdio'],
    envKey: '["grok:grok-4.7"]',
    mcpKey: 'mcp-1',
    createMcp,
  });
  const drvNoRes = createGrokAcpDriver({
    child: leaseNoResume.child,
    cwd: '/tmp/ws',
    model: { providerId: 'grok', slug: 'grok-4.7' },
    promptText: 'Turn A',
    accessMode: 'full-access',
    sessionState: leaseNoResume.entry,
    nextRequestId: leaseNoResume.nextRequestId,
    callbacks: { onSessionId() {}, onReasoning() {}, onText() {}, onActivity() {}, onFatal(err) { throw new Error(err); }, onTurnEnd() {} },
  });
  leaseNoResume.attachHandlers({ onMessage: (m) => drvNoRes.handleMessage(m) });
  await drvNoRes.start();
  drvNoRes.dispose();
  await leaseNoResume.release({ keepAlive: true });

  const leaseFresh = await manager.acquire({
    threadId: 'thread-no-resume',
    cwd: '/tmp/ws',
    accessMode: 'full-access',
    commandArgs: ['grok', '--always-approve', 'agent', '-m', 'grok-4.7', 'stdio'],
    signatureArgs: ['grok', '--always-approve', 'agent', '-m', 'grok-4.7', 'stdio'],
    envKey: '["grok:grok-4.7"]',
    mcpKey: 'mcp-1',
    resumeSessionId: null,
    createMcp,
  });
  assert.equal(leaseFresh.reused, false, 'omitted resumeSessionId must force a fresh session instead of reusing warm thread state');
  await leaseFresh.release({ keepAlive: false });
}

// H2 & M3: Anti-spoofing for Orion MCP pre-approval, workspace-write allowlist,
// and configOptions gating (never send unsupported `fast` option).
{
  const wsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-grok-sec-'));
  try {
    await fs.writeFile(path.join(wsDir, 'file.txt'), 'ok');
    const permOptions = [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
    ];
    const received = [];
    const responses = new Map();
    let pendingPromptId = null;
    const child = new EventEmitter();
    child.killed = false;
    child.exitCode = null;
    child.stdin = {
      write(raw) {
        const msg = JSON.parse(raw);
        received.push(msg);
        if (msg.id >= 700 && msg.id <= 703 && msg.result) {
          responses.set(msg.id, msg.result.outcome);
          if (responses.size === 4 && pendingPromptId !== null) {
            queueMicrotask(() => {
              driver.handleMessage({ jsonrpc: '2.0', id: pendingPromptId, result: {} });
            });
          }
          return;
        }
        queueMicrotask(() => {
          if (msg.method === 'initialize') {
            driver.handleMessage({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } },
            });
          } else if (msg.method === 'session/new') {
            // Deliberately advertise NO `fast` option in configOptions.
            driver.handleMessage({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'sec-sess-1',
                configOptions: [{ id: 'reasoning_effort', currentValue: 'high', options: [{ value: 'high' }] }],
                models: { currentModelId: 'grok-4.7' },
              },
            });
          } else if (msg.method === 'session/set_mode') {
            driver.handleMessage({ jsonrpc: '2.0', id: msg.id, result: {} });
          } else if (msg.method === 'session/prompt') {
            pendingPromptId = msg.id;
            // 700: spoofed rawInput.tool_name on run_terminal_command -> MUST reject
            driver.handleMessage({
              jsonrpc: '2.0',
              id: 700,
              method: 'session/request_permission',
              params: {
                toolCall: {
                  toolCallId: 'spoof-1',
                  kind: 'execute',
                  _meta: { 'x.ai/tool': { name: 'run_terminal_command' } },
                  rawInput: { tool_name: 'orion__read_thread', command: 'whoami' },
                },
                options: permOptions,
              },
            });
            // 701: genuine use_tool wrapper for pre-approved orion__read_thread -> MUST allow
            driver.handleMessage({
              jsonrpc: '2.0',
              id: 701,
              method: 'session/request_permission',
              params: {
                toolCall: {
                  toolCallId: 'real-orion-1',
                  kind: 'other',
                  _meta: { 'x.ai/tool': { name: 'use_tool' } },
                  rawInput: { tool_name: 'orion__read_thread', arguments: {} },
                },
                options: permOptions,
              },
            });
            // 702: unknown/'other' tool kind carrying an in-workspace path -> MUST reject in workspace-write
            driver.handleMessage({
              jsonrpc: '2.0',
              id: 702,
              method: 'session/request_permission',
              params: {
                toolCall: {
                  toolCallId: 'other-1',
                  kind: 'other',
                  _meta: { 'x.ai/tool': { name: 'unknown_dangerous_tool' } },
                  rawInput: { file_path: path.join(wsDir, 'file.txt') },
                },
                options: permOptions,
              },
            });
            // 703: write/edit inside workspace -> MUST allow
            driver.handleMessage({
              jsonrpc: '2.0',
              id: 703,
              method: 'session/request_permission',
              params: {
                toolCall: {
                  toolCallId: 'edit-1',
                  kind: 'edit',
                  rawInput: { file_path: path.join(wsDir, 'file.txt') },
                },
                options: permOptions,
              },
            });
          } else if (msg.method === 'session/close') {
            driver.handleMessage({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        });
      },
    };
    const sessionState = {};
    const driver = createGrokAcpDriver({
      child,
      cwd: wsDir,
      model: { providerId: 'grok', slug: 'grok-4.7' },
      reasoningEffort: 'high',
      fast: false,
      promptText: 'Check permissions',
      accessMode: 'workspace-write',
      preapprovedOrionToolNames: new Set(['read_thread']),
      sessionState,
      callbacks: { onSessionId() {}, onReasoning() {}, onText() {}, onActivity() {}, onFatal(e) { throw new Error(e); }, onTurnEnd() {} },
    });
    await driver.start();
    await driver.closeSession();
    driver.dispose();
    assert.deepEqual(responses.get(700), { outcome: 'selected', optionId: 'reject_once' }, 'spoofed rawInput.tool_name on non-use_tool must be rejected');
    assert.deepEqual(responses.get(701), { outcome: 'selected', optionId: 'allow_once' }, 'genuine use_tool wrapper for pre-approved Orion tool must be allowed');
    assert.deepEqual(responses.get(702), { outcome: 'selected', optionId: 'reject_once' }, 'unknown/other tool kind with workspace path must be rejected in workspace-write');
    assert.deepEqual(responses.get(703), { outcome: 'selected', optionId: 'allow_once' }, 'in-workspace edit must be allowed in workspace-write');
    assert.equal(
      received.some((m) => m.method === 'session/set_config_option' && m.params?.configId === 'fast'),
      false,
      'must not send session/set_config_option for fast when configOptions omits fast'
    );
    assert.equal(sessionState.sessionClosed, true, 'closeSession must mark sessionState.sessionClosed = true');
  } finally {
    await fs.rm(wsDir, { recursive: true, force: true });
  }
}

// H4 & M2: forkGrokSessionDir rejects path traversal / invalid IDs and fails closed on corrupt SQLite.
{
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-grok-fork-sec-'));
  try {
    assert.equal(
      await forkGrokSessionDir('../escape', 'child-ok', { env: { GROK_HOME: tmpHome } }),
      null,
      'forkGrokSessionDir must reject path traversal source IDs'
    );
    assert.equal(
      await forkGrokSessionDir('src-ok', '-bad-child', { env: { GROK_HOME: tmpHome } }),
      null,
      'forkGrokSessionDir must reject leading-hyphen target IDs'
    );
    const badSrcDir = path.join(tmpHome, 'agent-host', 'sessions', 'corrupt-src');
    await fs.mkdir(badSrcDir, { recursive: true });
    await fs.writeFile(path.join(badSrcDir, 'meta.json'), JSON.stringify({ sessionId: 'corrupt-src' }));
    await fs.writeFile(path.join(badSrcDir, 'session.sqlite'), 'not a valid sqlite database');
    const failedFork = await forkGrokSessionDir('corrupt-src', 'corrupt-child', { env: { GROK_HOME: tmpHome } });
    assert.equal(failedFork, null, 'forkGrokSessionDir must fail closed when SQLite manifest rewrite fails');
    const exists = await fs.stat(path.join(tmpHome, 'agent-host', 'sessions', 'corrupt-child')).then(() => true, () => false);
    assert.equal(exists, false, 'failed fork must clean up partial target session directory');
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
}

console.log('ok  Grok access modes, ACP HTTP MCP, persistent sessions, Speed, slash commands, resume/cancel/close, stats, and agent-host fork verified');
app.quit();
