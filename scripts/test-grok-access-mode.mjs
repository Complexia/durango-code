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
assert.equal(grokPermissionModeForAccessMode('workspace-write'), 'acceptEdits');
assert.equal(grokPermissionModeForAccessMode('full-access'), null);

const { createGrokAcpDriver } = await import('../src/main/grok-driver.js');
const { commandForModel } = await import('../src/main/command-for-model.js');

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
  'acceptEdits',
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
} finally {
  await fs.rm(permRoot, { recursive: true, force: true });
}

console.log('ok  Grok access modes enforce workspace boundary and dispose cleanly');
app.quit();
