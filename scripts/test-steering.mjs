import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';

import {
  CLAUDE_BACKGROUND_CHECK_IN_DEFAULT_S,
  CLAUDE_BACKGROUND_CHECK_IN_MAX_S,
  CLAUDE_SESSION_IDLE_EVICT_MS,
  claudeBackgroundRunSessions,
  claudeSdkSessions,
  claudeSteerHooks,
  claudeUserActionHooks,
  createClaudeTurnState,
  interruptClaudeSdkRun,
  runClaudeDetachableCall,
  takeClaudeSteerReply,
  discardClaudeBackgroundShellTasks,
  discardableClaudeBackgroundShellTasks,
  endClaudeSession,
  evictIdleClaudeSdkSessions,
  finalizeClaudeTurn,
  flushClaudeUserActionNotices,
  handleClaudeSessionMessage,
  notifyClaudeSession,
  pendingClaudeBackgroundTasks,
  runClaudeBackgroundCheckIn,
  setClaudeBackgroundTasksAwaited,
  stopClaudeBackgroundTasks,
  steerClaudeSdkRun,
  updateClaudeBackgroundCheckIn,
} from '../src/main/claude-driver.js';
import {
  codexSteerableRunDrivers,
  codexGoalRunDrivers,
  createCodexAppServerDriver,
  steerCodexAppServerRun,
} from '../src/main/codex-driver.js';
import { codexQueueHandoff } from '../src/main/codex-queue.js';
import { commandForModel } from '../src/main/command-for-model.js';
import { classifySteerTurnResult, createThreadSteeringCoordinator } from '../src/app/thread-steering.js';

// queue/add starts an idle thread on its own. Exactly one authority sends
// the input, even when Stop or a lost response races the handoff.
{
  const params = {
    threadId: 'thread', clientUserMessageId: 'client', model: 'model',
    effort: 'high', serviceTier: 'fast', input: [{ type: 'text', text: 'follow up' }],
  };
  const handoff = async (scenario) => {
    const calls = [];
    let wake;
    let stopped = false;
    let started = false;
    let accepted = false;
    const result = await codexQueueHandoff({
      params,
      stopped: () => stopped,
      accepted: () => { accepted = true; },
      hasStarted: () => started,
      onPending: (resolve) => { wake = resolve; },
      onSettled: () => { wake = null; },
      request: async (method, payload) => {
        calls.push(method);
        switch (method) {
          case 'thread/queue/list':
            if (scenario === 'unsupported') return { error: { code: -32601 } };
            if (scenario === 'stop-before') stopped = true;
            return { result: { data: accepted ? [
              { id: 'external', clientUserMessageId: 'other' },
              { id: 'own', clientUserMessageId: 'client' },
            ] : [] } };
          case 'thread/settings/update':
            assert.deepEqual(payload, { threadId: 'thread', model: 'model', effort: 'high', serviceTier: 'fast' });
            return { result: {} };
          case 'thread/queue/add':
            assert(accepted);
            assert.deepEqual(payload, { threadId: 'thread', clientUserMessageId: 'client', input: params.input });
            if (scenario === 'started') started = true;
            if (scenario === 'stop-after') stopped = true;
            if (scenario === 'missing-add') return { error: { code: -32601 } };
            wake();
            if (scenario === 'lost-add') return { uncertain: true, error: { message: 'timeout' } };
            return { result: { queuedSubmission: { id: 'own' } } };
          case 'thread/queue/delete':
            assert.deepEqual(payload, { threadId: 'thread', queuedSubmissionId: 'own' });
            return { result: { deleted: scenario !== 'uncertain' } };
          default: assert.fail(method);
        }
      },
    });
    assert(!wake);
    return { result, calls };
  };
  assert.deepEqual((await handoff('started')).calls, ['thread/queue/list', 'thread/settings/update', 'thread/queue/add']);
  assert.deepEqual((await handoff('stop-before')).calls, ['thread/queue/list']);
  const stopped = await handoff('stop-after');
  assert.equal(stopped.calls.at(-1), 'thread/queue/delete');
  assert.match(stopped.result.error.message, /cancelled/);
  assert.match((await handoff('uncertain')).result.error.message, /could not confirm/);
  for (const scenario of ['unsupported', 'missing-add', 'deleted', 'lost-add']) {
    assert.equal((await handoff(scenario)).result, null, scenario);
  }
}

const coordinator = createThreadSteeringCoordinator();
const releaseFirst = {};
releaseFirst.promise = new Promise((resolve) => {
  releaseFirst.resolve = resolve;
});
const order = [];
const first = coordinator.enqueue('thread-serial', async (cancelled) => {
  order.push('first:start');
  await releaseFirst.promise;
  order.push(cancelled() ? 'first:cancelled' : 'first:dispatch');
});
const second = coordinator.enqueue('thread-serial', async (cancelled) => {
  order.push('second:start');
  order.push(cancelled() ? 'second:cancelled' : 'second:dispatch');
});
await Promise.resolve();
assert.deepEqual(order, ['first:start'], 'A second steer must wait behind the first thread reservation');
coordinator.cancel(['thread-serial']);
const afterStop = coordinator.enqueue('thread-serial', async (cancelled) => {
  order.push(cancelled() ? 'after-stop:cancelled' : 'after-stop:dispatch');
});
await afterStop;
assert.deepEqual(
  order,
  ['first:start', 'after-stop:dispatch'],
  'A new run generation must not wait behind stale steering work from before Stop'
);
releaseFirst.resolve();
await Promise.all([first, second]);
assert.deepEqual(
  order,
  ['first:start', 'after-stop:dispatch', 'first:cancelled', 'second:start', 'second:cancelled'],
  'Stop must invalidate both an in-flight steer and a steer already queued behind it'
);

const independent = createThreadSteeringCoordinator();
const independentOrder = [];
const left = independent.enqueue('left', async () => independentOrder.push('left'));
const right = independent.enqueue('right', async () => independentOrder.push('right'));
await Promise.all([left, right]);
assert.deepEqual(new Set(independentOrder), new Set(['left', 'right']), 'Steering reservations must be per thread');

const codexModel = {
  id: 'codex:gpt-test',
  providerId: 'codex',
  slug: 'gpt-test',
  label: 'Codex Test',
};
assert.deepEqual(
  commandForModel(codexModel, {
    codexAppServer: true,
    projectPath: '/tmp/project',
    prompt: 'initial direction',
  }),
  ['codex', 'app-server'],
  'Ordinary Codex turns must use app-server so live steering has an input channel'
);
assert.equal(
  commandForModel(codexModel, {
    projectPath: '/tmp/project',
    prompt: 'utility prompt',
  })[1],
  'exec',
  'Hidden Codex utility prompts must remain one-shot exec turns'
);

const codexRequests = [];
const pendingCodexResponses = new Map();
let codexDriver;
const codexChild = {
  stdin: {
    write: (line) => {
      const message = JSON.parse(line);
      if (message.id === undefined) return;
      codexRequests.push(message);
      if (message.method === 'turn/steer') {
        pendingCodexResponses.set(message.id, message);
        return;
      }
      const result =
        message.method === 'thread/start'
          ? { thread: { id: 'codex-thread' } }
          : message.method === 'turn/start'
            ? { turn: { id: 'codex-turn' } }
            : {};
      queueMicrotask(() => {
        if (message.method === 'thread/start') {
          codexDriver.handleMessage({
            jsonrpc: '2.0',
            method: 'thread/goal/cleared',
            params: { threadId: 'codex-thread' },
          });
          codexDriver.handleMessage({
            jsonrpc: '2.0',
            method: 'thread/goal/updated',
            params: {
              threadId: 'codex-thread',
              goal: { objective: 'old goal', status: 'paused' },
            },
          });
        }
        codexDriver.handleMessage({ jsonrpc: '2.0', id: message.id, result });
        if (message.method === 'turn/start') {
          codexDriver.handleMessage({
            jsonrpc: '2.0',
            method: 'turn/started',
            params: { threadId: 'codex-thread', turn: { id: 'codex-turn' } },
          });
        }
      });
    },
  },
};
const codexActivity = [];
let codexRunEnded = 0;
let codexActionsAccepted = 0;
codexDriver = createCodexAppServerDriver({
  child: codexChild,
  cwd: '/tmp/project',
  model: codexModel,
  input: { prompt: 'initial direction' },
  goal: undefined,
  review: undefined,
  resumeSessionId: null,
  accessMode: 'full-access',
  callbacks: {
    onActivity: event => codexActivity.push(event),
    onActionAccepted: () => {
      codexActionsAccepted += 1;
    },
    onFatal: (error) => assert.fail(error),
    onGoal: () => {},
    onReasoning: () => {},
    onRunEnd: () => {
      codexRunEnded += 1;
    },
    onSessionId: () => {},
    onStats: () => {},
    onText: () => {},
  },
});
await codexDriver.start();
assert.equal(
  codexActionsAccepted,
  1,
  'A successfully started Codex turn must be marked accepted exactly once'
);
assert.equal(
  codexRunEnded,
  0,
  'Stored goal snapshots must not terminate an ordinary Codex turn during resume/start'
);
const codexTurnStart = codexRequests.find((request) => request.method === 'turn/start');
assert.deepEqual(codexTurnStart?.params, {
  threadId: 'codex-thread',
  input: [{ type: 'text', text: 'initial direction' }],
  effort: 'medium',
  serviceTier: 'default',
  model: 'gpt-test',
});

codexSteerableRunDrivers.set('codex-run', codexDriver);
assert.equal(codexDriver.dispatchTurnId(), 'codex-turn');
assert.equal(codexRequests.find(m => m.method === 'thread/start').params.config['features.instant_interrupt'], false);
assert.equal(await codexDriver.steer('stale', [], { expectedTurnId: 'previous' }), false);
assert.equal(pendingCodexResponses.size, 0);
const toolStep = (completed) => codexDriver.handleMessage({
  jsonrpc: '2.0',
  method: completed ? 'item/completed' : 'item/started',
  params: { threadId: 'codex-thread', turnId: 'codex-turn', item: {
    id: 'delayed-tool', type: 'dynamicToolCall', tool: 'lookup',
    ...(completed ? { status: 'completed', output: 'late tool output' } : { status: 'inProgress' }),
  } },
});
toolStep(false);
const codexSteer = steerCodexAppServerRun('codex-run', 'change direction', [], { clientUserMessageId: 'client-1', expectedTurnId: 'codex-turn' });
await Promise.resolve();
const codexSteerRequest = [...pendingCodexResponses.values()][0];
assert.deepEqual(codexSteerRequest?.params, {
  threadId: 'codex-thread',
  expectedTurnId: 'codex-turn',
  input: [{ type: 'text', text: 'change direction' }],
  clientUserMessageId: 'client-1',
});
codexDriver.handleMessage({
  jsonrpc: '2.0',
  id: codexSteerRequest.id,
  result: { turnId: 'codex-turn' },
});
assert.equal(await codexSteer, true, 'Codex must acknowledge a steer accepted by the active turn');
toolStep(true);
assert.equal(codexRunEnded, 0);
assert.equal(codexRequests.some(request => request.method === 'turn/interrupt'), false);
assert.ok(codexActivity.some(event => event.output?.includes('late tool output')), 'tool results after the ACK remain visible');

// A corrupt image attachment in a live steer fails pre-flight asynchronously
// without sending turn/steer over JSON-RPC or disturbing the active turn.
{
  const steerTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-steer-img-'));
  try {
    const badPng = path.join(steerTmp, 'corrupt.png');
    await fs.writeFile(badPng, 'not a png');
    const beforeCount = pendingCodexResponses.size;
    await assert.rejects(
      () => steerCodexAppServerRun('codex-run', 'inspect this', [{ path: badPng, mimeType: 'image/png' }]),
      (error) => error?.name === 'ImageValidationError' && /corrupt\.png/.test(error.message)
    );
    assert.equal(pendingCodexResponses.size, beforeCount, 'Corrupt steer image must not emit turn/steer');
    assert.equal(codexRunEnded, 0, 'Corrupt steer image must leave the running turn untouched');
    assert.deepEqual(
      classifySteerTurnResult({ ok: false, validationError: true, error: 'Cannot attach "corrupt.png": invalid.' }),
      { status: 'validation_error', error: 'Cannot attach "corrupt.png": invalid.' }
    );
  } finally {
    await fs.rm(steerTmp, { recursive: true, force: true });
  }
}

// Goals use a separate stop map but the same native steer path.
codexGoalRunDrivers.set('goal-run', codexDriver);
const duringGoal = steerCodexAppServerRun('goal-run', 'prioritize the UI');
await Promise.resolve();
const goalRequest = [...pendingCodexResponses.values()].at(-1);
assert.ok(goalRequest.params.clientUserMessageId);
codexDriver.handleMessage({ id: goalRequest.id, result: { turnId: 'codex-turn' } });
assert.equal(await duringGoal, true);
codexGoalRunDrivers.clear();
const uncertain = codexDriver.steer('lost ack');
await Promise.resolve();
const uncertainRequest = [...pendingCodexResponses.values()].at(-1);
codexDriver.handleMessage({ id: uncertainRequest.id, result: { turnId: 'other-turn' } });
await new Promise((resolve) => setImmediate(resolve));
assert.deepEqual(classifySteerTurnResult(await uncertain), { status: 'unconfirmed' });
const receipt = codexDriver.steer('received');
await Promise.resolve();
const receiptRequest = [...pendingCodexResponses.values()].at(-1);
codexDriver.handleMessage({ method: 'item/completed', params: {
  threadId: 'codex-thread', turnId: 'codex-turn',
  item: { type: 'userMessage', clientId: receiptRequest.params.clientUserMessageId }
}});
codexDriver.handleMessage({ id: receiptRequest.id, result: {} });
assert.equal(await receipt, true, 'a matching user item confirms delivery');
const racingSteer = codexDriver.steer('too late');
await Promise.resolve();
const racingRequest = [...pendingCodexResponses.values()].at(-1);
codexDriver.handleMessage({
  jsonrpc: '2.0',
  method: 'turn/completed',
  params: { threadId: 'codex-thread', turn: { id: 'codex-turn', status: 'completed' } },
});
codexDriver.handleMessage({
  jsonrpc: '2.0',
  id: racingRequest.id,
  result: { turnId: 'codex-turn' },
});
assert.equal(codexDriver.dispatchTurnId(), null);
assert.equal(await racingSteer, true, 'A confirmed steer must not be queued again when completion overtakes its ACK');
assert.equal(codexRunEnded, 1, 'An ordinary Codex turn must end after turn/completed');
await codexDriver.dispose();
assert.equal(
  codexRequests.some((request) => request.method === 'turn/interrupt'),
  false,
  'Disposing after a completed turn must not interrupt anything'
);
codexSteerableRunDrivers.clear();

// A stopped run's turn outlives its connection on the shared app-server, and
// app-server folds the next turn/start into that busy turn: the response
// carries the existing turn id and no turn/started notification follows.
const createFoldedTurnDriver = ({ answerTurnStart = true, answerThreadRead = true, interrupt = 'ack' } = {}) => {
  const requests = [];
  const deferred = new Map();
  let driver;
  const child = {
    stdin: {
      write: (line) => {
        const message = JSON.parse(line);
        if (message.id === undefined) return;
        requests.push(message);
        if (message.method === 'turn/interrupt' && interrupt !== 'ack') {
          if (interrupt === 'reject') queueMicrotask(() => driver.handleMessage({ id: message.id, error: { message: 'Rejected' } }));
          return;
        }
        const result =
          message.method === 'thread/resume'
            ? { thread: { id: 'busy-thread' } }
            : message.method === 'turn/start'
              ? { turn: { id: 'busy-turn', status: 'inProgress' } }
              : message.method === 'thread/read'
                ? { thread: { id: 'busy-thread', turns: [{ id: 'busy-turn', status: 'inProgress' }] } }
              : message.method === 'turn/steer'
                ? { turnId: message.params.expectedTurnId }
                : {};
        const respond = () => driver.handleMessage({ jsonrpc: '2.0', id: message.id, result });
        if (
          (message.method === 'turn/start' && !answerTurnStart) ||
          (message.method === 'thread/read' && !answerThreadRead)
        ) deferred.set(message.id, respond);
        else queueMicrotask(respond);
      },
    },
  };
  driver = createCodexAppServerDriver({
    child,
    cwd: '/tmp/project',
    model: codexModel,
    input: { prompt: 'follow-up after stop' },
    goal: undefined,
    review: undefined,
    resumeSessionId: 'busy-thread',
    accessMode: 'full-access',
    callbacks: {
      onActivity: () => {},
      onFatal: (error) => assert.fail(error),
      onGoal: () => {},
      onReasoning: () => {},
      onRunEnd: () => {},
      onSessionId: () => {},
      onStats: () => {},
      onText: () => {},
    },
  });
  return { driver, requests, deferred };
};

// Chat Stop never treats an RPC acknowledgement or a closed transport as
// proof that the specific native turn was interrupted.
const complete = (driver, status, id = 'busy-turn') =>
  driver.handleMessage({ method: 'turn/completed', params: { threadId: 'busy-thread', turn: { id, status } } });
for (const interrupt of ['reject', 'timeout', 'ack']) {
  const { driver } = createFoldedTurnDriver({ interrupt });
  await driver.start();
  assert.equal(await driver.steer('continue this turn'), true);
  assert.equal(await driver.interruptForDispatch(), 'unconfirmed');
  assert.equal(driver.dispatchTurnId(), 'busy-turn', 'an uncertain Stop must keep the stream attached');
  complete(driver, 'interrupted', 'other');
  assert.equal(driver.dispatchStop.outcome, 'unconfirmed');
  complete(driver, 'interrupted');
  assert.equal(driver.dispatchStop.outcome, 'interrupted', 'late native confirmation survives the timeout');
  await driver.dispose();
}
{
  const { driver, requests } = createFoldedTurnDriver();
  await driver.start();
  complete(driver, 'completed');
  assert.equal(await driver.interruptForDispatch(), 'completed', 'completion before renderer finalization wins');
  assert.ok(!requests.some(request => request.method === 'turn/interrupt'));
  await driver.dispose();
}
for (const status of ['completed', 'interrupted']) {
  const { driver, requests } = createFoldedTurnDriver();
  await driver.start();
  const stop = driver.interruptForDispatch();
  assert.equal(driver.interruptForDispatch(), stop);
  complete(driver, status);
  assert.equal(await stop, status);
  assert.equal(requests.filter(request => request.method === 'turn/interrupt').length, 1);
  await driver.dispose();
}
assert.equal(await codexDriver.interruptForDispatch(), 'completed', 'a natural completion wins the finalization gap');

const folded = createFoldedTurnDriver();
await folded.driver.start();
codexSteerableRunDrivers.set('folded-run', folded.driver);
assert.equal(
  await steerCodexAppServerRun('folded-run', 'steer the folded turn'),
  true,
  'A turn adopted from the turn/start response must accept steering'
);
assert.equal(
  folded.requests.find((request) => request.method === 'turn/steer')?.params.expectedTurnId,
  'busy-turn'
);
await folded.driver.dispose();
assert.deepEqual(
  folded.requests.find((request) => request.method === 'turn/interrupt')?.params,
  { threadId: 'busy-thread', turnId: 'busy-turn' },
  'Stop must interrupt the live Codex turn instead of leaving it running server-side'
);
codexSteerableRunDrivers.clear();

const stopDuringStart = createFoldedTurnDriver({ answerTurnStart: false });
const stopDuringStartRun = stopDuringStart.driver.start();
while (!stopDuringStart.requests.some((request) => request.method === 'turn/start')) {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
const stopDuringStartDispose = stopDuringStart.driver.dispose();
for (const respond of stopDuringStart.deferred.values()) respond();
await stopDuringStartDispose;
await stopDuringStartRun;
assert.deepEqual(
  stopDuringStart.requests.find((request) => request.method === 'turn/interrupt')?.params,
  { threadId: 'busy-thread', turnId: 'busy-turn' },
  'Stop during turn/start must interrupt the turn once its id is known'
);

const stopWithoutStartResponse = createFoldedTurnDriver({ answerTurnStart: false });
const unansweredStart = stopWithoutStartResponse.driver.start();
while (!stopWithoutStartResponse.requests.some((request) => request.method === 'turn/start')) {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
await stopWithoutStartResponse.driver.dispose();
await unansweredStart;
assert.deepEqual(
  stopWithoutStartResponse.requests.find((request) => request.method === 'turn/interrupt')?.params,
  { threadId: 'busy-thread', turnId: 'busy-turn' },
  'Stop must discover and interrupt the running turn even when turn/start never responds'
);
for (const respond of stopWithoutStartResponse.deferred.values()) respond();
assert.equal(await stopWithoutStartResponse.driver.steer('late steer'), false);

const completionDuringLookup = createFoldedTurnDriver({ answerTurnStart: false, answerThreadRead: false });
const completingStart = completionDuringLookup.driver.start();
while (!completionDuringLookup.requests.some((request) => request.method === 'turn/start')) {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
const completingDispose = completionDuringLookup.driver.dispose();
while (!completionDuringLookup.requests.some((request) => request.method === 'thread/read')) {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
completionDuringLookup.driver.handleMessage({
  method: 'turn/completed',
  params: { threadId: 'busy-thread', turn: { id: 'busy-turn', status: 'completed' } },
});
for (const respond of completionDuringLookup.deferred.values()) respond();
await completingDispose;
await completingStart;
assert.equal(
  completionDuringLookup.requests.some((request) => request.method === 'turn/interrupt'),
  false,
  'A stale thread/read snapshot must not resurrect a turn that completed during Stop'
);

const unresponsiveStop = createFoldedTurnDriver({ answerTurnStart: false, answerThreadRead: false });
const unresponsiveStart = unresponsiveStop.driver.start();
while (!unresponsiveStop.requests.some((request) => request.method === 'turn/start')) {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
let disposalDeadline;
try {
  await Promise.race([
    unresponsiveStop.driver.dispose(),
    new Promise((_, reject) => {
      disposalDeadline = setTimeout(() => reject(new Error('Stop hung on the turn lookup')), 5000);
    }),
  ]);
} finally {
  clearTimeout(disposalDeadline);
}
await unresponsiveStart;
assert.equal(
  unresponsiveStop.requests.some((request) => request.method === 'thread/read'),
  true,
  'Stop must attempt the bounded turn lookup before closing an unresponsive connection'
);
for (const respond of unresponsiveStop.deferred.values()) respond();
assert.equal(await unresponsiveStop.driver.steer('late steer'), false);

const createSession = ({ threadId, runId, retained = false }) => {
  const events = [];
  const pushed = [];
  const stoppedTasks = [];
  const backgrounded = [];
  let interruptCount = 0;
  let resolveEnded;
  const endedPromise = new Promise((resolve) => {
    resolveEnded = resolve;
  });
  const session = {
    threadId,
    activeTurns: retained ? [] : [createClaudeTurnState(runId, { baseline: runId })],
    backgroundRunId: retained ? runId : null,
    backgroundSettleTimer: retained ? setTimeout(() => {}, 60_000) : null,
    backgroundTasks: new Map(),
    skipTranscriptTaskIds: new Set(),
    pendingTaskNotifications: [],
    tasks: new Map(),
    pendingTaskToolUses: new Map(),
    taskToolUseIds: new Set(),
    lastTurnEndSnapshot: { baseline: 'background' },
    resultsOwed: 1,
    ended: false,
    disposed: false,
    endedPromise,
    resolveEnded,
    stderrTail: '',
    query: {
      interrupt: async () => {
        interruptCount += 1;
        const interrupted = session.activeTurns[0];
        queueMicrotask(async () => {
          session.resultsOwed = Math.max(0, session.resultsOwed - 1);
          await finalizeClaudeTurn(session, { subtype: 'interrupted', is_error: true });
        });
        return interrupted ? { still_queued: [] } : undefined;
      },
      stopTask: async (taskId) => {
        stoppedTasks.push(taskId);
        session.backgroundTasks.delete(taskId);
      },
      backgroundTasks: async (toolUseId) => {
        backgrounded.push(toolUseId);
        return true;
      },
    },
    sender: {
      isDestroyed: () => false,
      send: (_channel, event) => events.push(event),
    },
    pushUserMessage: (text, { expectResult = true } = {}) => {
      if (expectResult) session.resultsOwed += 1;
      pushed.push(text);
    },
  };
  session.dispose = () => {
    if (session.disposed) return;
    session.disposed = true;
    endClaudeSession(session, null);
  };
  return {
    session,
    events,
    pushed,
    stoppedTasks,
    backgrounded,
    get interruptCount() { return interruptCount; },
  };
};

claudeSdkSessions.clear();
claudeBackgroundRunSessions.clear();

// Steering never interrupts (like typing into Claude Code while it works):
// the running command finishes and the model reads the message at its next
// tool call.
const steerHook = (session, event) => claudeSteerHooks(session)[event][0].hooks[0];
const doneNoticeForSteer = (title) => ({
  text: `Done: ${title}`,
  activity: { key: `ua-steer-${title}`, type: 'result', title: 'You marked it done', detail: title, status: 'done' },
});
const active = createSession({ threadId: 'thread-active', runId: 'run-active' });
claudeSdkSessions.set(active.session.threadId, active.session);
await steerHook(active.session, 'PreToolUse')({ tool_name: 'Bash', tool_use_id: 'toolu_ws_new' });
assert.equal(await steerClaudeSdkRun('run-active', 'change direction'), true);
assert.equal(active.interruptCount, 0, 'A steer must not interrupt the running command');
assert.deepEqual(active.pushed, [], 'Nothing is pushed into a working turn');
assert.deepEqual(active.backgrounded, [], 'A plain command is left to finish in the foreground');
assert.equal(active.session.activeTurns.length, 1);
assert.equal(active.session.resultsOwed, 1);
assert.deepEqual(
  await steerHook(active.session, 'PostToolUse')({ agent_id: 'sub', tool_name: 'Read', tool_use_id: 'toolu_sub' }),
  { continue: true },
  "A subagent's tool call does not take the main loop's steer"
);
const steerDelivered = await steerHook(active.session, 'PostToolUse')({ tool_name: 'Bash', tool_use_id: 'toolu_ws_new' });
assert.equal(steerDelivered.hookSpecificOutput.hookEventName, 'PostToolUse');
assert.match(steerDelivered.hookSpecificOutput.additionalContext, /sent a new message while you were working/);
assert.match(steerDelivered.hookSpecificOutput.additionalContext, /change direction/);
assert.equal(active.session.mainToolCalls.size, 0, 'The finished call is no longer in flight');
assert.deepEqual(
  active.events.map((event) => [event.type, event.runId, event.activity?.title]),
  [['activity', 'run-active', 'Read your message']],
  'The run shows where the agent read the message'
);
assert.deepEqual(
  await steerHook(active.session, 'PostToolUseFailure')({ tool_name: 'Bash', tool_use_id: 'toolu_next' }),
  { continue: true },
  'A steer is delivered once'
);
active.session.resultsOwed -= 1;
await finalizeClaudeTurn(active.session, {
  usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 2 },
});
assert.equal(active.session.activeTurns.length, 0, 'The turn settles normally');
assert.equal(active.events.at(-1)?.type, 'done');
assert.deepEqual(active.events.at(-1)?.stats, {
  totalTokens: 16,
  inputTokens: 12,
  outputTokens: 4,
  cachedReadTokens: 2,
});

// Steered after the model's last tool call: the turn's result is only a
// boundary, and the message continues the same visible run.
const turnEnd = createSession({ threadId: 'thread-steer-turn-end', runId: 'run-steer-turn-end' });
claudeSdkSessions.set(turnEnd.session.threadId, turnEnd.session);
turnEnd.session.activeTurns[0].toolWrittenPaths.add('/tmp/steer-written.txt');
assert.equal(await steerClaudeSdkRun('run-steer-turn-end', 'one more thing'), true);
turnEnd.session.resultsOwed -= 1;
await finalizeClaudeTurn(turnEnd.session, { usage: { input_tokens: 1, output_tokens: 1 } });
assert.deepEqual(
  turnEnd.events.map((event) => [event.type, event.runId, event.activity?.title]),
  [['activity', 'run-steer-turn-end', 'Read your message']],
  'The boundary must not settle the visible run; it only marks the message read'
);
assert.deepEqual(turnEnd.pushed, ['one more thing'], 'The steer becomes the next turn');
assert.equal(turnEnd.session.activeTurns.length, 1);
assert.equal(turnEnd.session.activeTurns[0].runId, 'run-steer-turn-end', 'under the same run id');
assert.ok(turnEnd.session.activeTurns[0].toolWrittenPaths.has('/tmp/steer-written.txt'), 'changed files span both halves');
assert.equal(turnEnd.session.resultsOwed, 1, 'The continuation owns exactly one SDK result');
turnEnd.session.resultsOwed -= 1;
await finalizeClaudeTurn(turnEnd.session, { usage: { input_tokens: 1, output_tokens: 1 } });
assert.equal(turnEnd.events.at(-1)?.type, 'done', 'The continuation settles the run');

// Waiting on a question or approval card: the message answers it now.
const asking = createSession({ threadId: 'thread-steer-question', runId: 'run-steer-question' });
const declined = [];
asking.session.userInputs = { declineMainLoop: (message) => (declined.push(message), true), cancelAll: () => {} };
claudeSdkSessions.set(asking.session.threadId, asking.session);
assert.equal(await steerClaudeSdkRun('run-steer-question', 'skip that, do X'), true);
assert.equal(declined.length, 1);
assert.match(declined[0], /skip that, do X/);
assert.equal(asking.session.steerInbox?.length ?? 0, 0, 'Delivered through the card, not queued');
assert.equal(asking.events[0]?.activity?.title, 'Read your message');

// A foreground Claude subagent would hold the steer for minutes: it moves to
// the background (still running) instead of being interrupted.
const withSubagent = createSession({ threadId: 'thread-steer-subagent', runId: 'run-steer-subagent' });
claudeSdkSessions.set(withSubagent.session.threadId, withSubagent.session);
await steerHook(withSubagent.session, 'PreToolUse')({ tool_name: 'Agent', tool_use_id: 'toolu_agent_fg' });
await steerHook(withSubagent.session, 'PreToolUse')({ tool_name: 'Bash', tool_use_id: 'toolu_bash_fg' });
assert.equal(await steerClaudeSdkRun('run-steer-subagent', 'also check Y'), true);
await new Promise((resolve) => setTimeout(resolve, 0));
assert.deepEqual(withSubagent.backgrounded, ['toolu_agent_fg'], 'Only the subagent call is backgrounded');
assert.equal(withSubagent.interruptCount, 0);

// Durango Code's own waits on another agent (spawn_subagent,
// machine_run_agent) return at once; the agent's report comes later.
const detaching = createSession({ threadId: 'thread-steer-detach', runId: 'run-steer-detach' });
detaching.session.userActionInbox = [];
claudeSdkSessions.set(detaching.session.threadId, detaching.session);
let finishSubagent;
const subagentWork = new Promise((resolve) => {
  finishSubagent = resolve;
});
const detachableCall = runClaudeDetachableCall(detaching.session, subagentWork, {
  detachedText: 'still running',
  reportLabel: 'The subagent "review"',
});
assert.equal(detaching.session.detachableCalls.size, 1);
assert.equal(await steerClaudeSdkRun('run-steer-detach', 'stop waiting'), true);
assert.deepEqual(await detachableCall, { content: [{ type: 'text', text: 'still running' }] });
assert.equal(detaching.session.detachableCalls.size, 0);
assert.equal((await steerHook(detaching.session, 'PostToolUse')({ tool_name: 'mcp__orion__spawn_subagent', tool_use_id: 'toolu_spawn' })).hookSpecificOutput.additionalContext.includes('stop waiting'), true);
detaching.session.resultsOwed -= 1;
await finalizeClaudeTurn(detaching.session, { usage: { input_tokens: 1, output_tokens: 1 } });
finishSubagent({ content: [{ type: 'text', text: 'LGTM, two nits' }] });
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(detaching.pushed.length, 1, 'The late report re-invokes the idle agent');
assert.match(detaching.pushed[0], /The subagent "review", which you stopped waiting on/);
assert.match(detaching.pushed[0], /LGTM, two nits/);
assert.doesNotMatch(detaching.pushed[0], /The user answered/);
assert.equal(detaching.events.find((event) => event.type === 'started')?.command, 'claude — a subagent reported back');
// Started while a steer already waits: detached at once.
const lateCall = createSession({ threadId: 'thread-steer-late-call', runId: 'run-steer-late-call' });
claudeSdkSessions.set(lateCall.session.threadId, lateCall.session);
await steerClaudeSdkRun('run-steer-late-call', 'heads up');
assert.deepEqual(
  await runClaudeDetachableCall(lateCall.session, new Promise(() => {}), { detachedText: 'detached', reportLabel: 'x' }),
  { content: [{ type: 'text', text: 'detached' }] }
);

// A card the main loop opens while a steer waits takes the steer as its
// reply (claude-input.js asks through session.takeSteerReply).
const cardAfterSteer = createSession({ threadId: 'thread-steer-card-later', runId: 'run-steer-card-later' });
claudeSdkSessions.set(cardAfterSteer.session.threadId, cardAfterSteer.session);
await steerClaudeSdkRun('run-steer-card-later', 'skip the question');
cardAfterSteer.session.steerInbox[0].content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } });
const cardReply = takeClaudeSteerReply(cardAfterSteer.session);
assert.match(cardReply, /skip the question/);
assert.match(cardReply, /open them with Read/, 'attachments are named for the model to open');
assert.equal(cardAfterSteer.session.steerInbox.length, 0);
assert.equal(cardAfterSteer.events[0]?.activity?.title, 'Read your message');
assert.equal(takeClaudeSteerReply(cardAfterSteer.session), null, 'Nothing waits: the card opens normally');

// A subagent the user stopped (or deleted) never re-invokes its idle parent;
// its report waits for the parent's next turn. Until a detached report is
// in, idle eviction keeps the parent.
const stoppedChild = createSession({ threadId: 'thread-steer-stopped-child', runId: 'run-steer-stopped-child' });
stoppedChild.session.userActionInbox = [];
claudeSdkSessions.set(stoppedChild.session.threadId, stoppedChild.session);
let finishStoppedChild;
const stoppedChildCall = runClaudeDetachableCall(
  stoppedChild.session,
  new Promise((resolve) => {
    finishStoppedChild = resolve;
  }),
  { detachedText: 'detached', reportLabel: 'The subagent "child"', wasStopped: () => true }
);
await steerClaudeSdkRun('run-steer-stopped-child', 'keep going');
await stoppedChildCall;
await steerHook(stoppedChild.session, 'PostToolUse')({ tool_name: 'Read', tool_use_id: 'toolu_read' });
stoppedChild.session.resultsOwed -= 1;
await finalizeClaudeTurn(stoppedChild.session, { usage: { input_tokens: 1, output_tokens: 1 } });
assert.equal(stoppedChild.session.detachedReportsDue, 1);
stoppedChild.session.lastActivityAt = 0;
evictIdleClaudeSdkSessions(CLAUDE_SESSION_IDLE_EVICT_MS + 1);
assert.equal(stoppedChild.session.disposed, false, 'A detached report still due keeps the session');
finishStoppedChild({ content: [{ type: 'text', text: 'Subagent run was stopped.' }], isError: true });
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(stoppedChild.session.detachedReportsDue, 0);
assert.equal(stoppedChild.pushed.length, 0, 'A stopped subagent does not re-invoke the idle parent');
assert.equal(stoppedChild.session.userActionInbox.length, 1, 'Its report waits for the next turn');
notifyClaudeSession('thread-steer-stopped-child', doneNoticeForSteer('npm login'));
assert.equal(stoppedChild.pushed.length, 1, 'An ordinary notice still opens a turn');
assert.match(stoppedChild.pushed[0], /Done: npm login/);
assert.match(stoppedChild.pushed[0], /The subagent "child", which you stopped waiting on/, 'and carries the waiting report along');

// A session that dies before the model read a steer hands it back; Stop
// drops it with the run.
const lostSteer = createSession({ threadId: 'thread-steer-lost', runId: 'run-steer-lost' });
claudeSdkSessions.set(lostSteer.session.threadId, lostSteer.session);
await steerClaudeSdkRun('run-steer-lost', 'did you get this?');
endClaudeSession(lostSteer.session, new Error('crashed'));
assert.deepEqual(
  lostSteer.events.find((event) => event.type === 'undelivered'),
  { type: 'undelivered', threadId: 'thread-steer-lost', texts: ['did you get this?'] }
);
const stoppedSteer = createSession({ threadId: 'thread-steer-stopped', runId: 'run-steer-stopped' });
claudeSdkSessions.set(stoppedSteer.session.threadId, stoppedSteer.session);
await steerClaudeSdkRun('run-steer-stopped', 'never mind');
await interruptClaudeSdkRun('run-steer-stopped');
assert.equal(stoppedSteer.session.steerInbox.length, 0, 'Stop drops the steers of its run');
assert.equal(stoppedSteer.pushed.length, 0, 'and they never continue the stopped run');

const retained = createSession({
  threadId: 'thread-retained',
  runId: 'run-retained',
  retained: true,
});
retained.session.resultsOwed = 0;
claudeSdkSessions.set(retained.session.threadId, retained.session);
claudeBackgroundRunSessions.set('run-retained', retained.session);
assert.equal(await steerClaudeSdkRun('run-retained', 'follow up'), true);
assert.equal(retained.session.backgroundRunId, null, 'Steering must consume the retained background handle');
assert.equal(
  claudeBackgroundRunSessions.has('run-retained'),
  false,
  'A retained handle must not settle independently after steering starts'
);
assert.equal(retained.session.backgroundSettleTimer, null, 'Retained-run steering must cancel its armed timer');
assert.equal(retained.session.activeTurns.length, 1, 'Retained-run steering must reserve a real active turn');
assert.equal(retained.session.resultsOwed, 1);
assert.equal(retained.events[0]?.type, 'started', 'The renderer must receive an owner for retained-run output');
assert.equal(retained.events[0]?.runId, 'run-retained');

// Subagent frames are forwarded on the main stream with parent_tool_use_id.
// A background subagent acting while the main loop is idle must not open a
// synthetic turn: no `result` would ever settle it, and steering would then
// interrupt the CLI (killing the subagent) and fall back to a queue that
// never drains.
const subagentToolUse = (name, input) => ({
  type: 'assistant',
  parent_tool_use_id: 'toolu_agent',
  message: { content: [{ type: 'tool_use', id: `toolu_${name}`, name, input }] },
});
const idleSubagent = createSession({
  threadId: 'thread-idle-subagent',
  runId: 'run-idle-subagent',
  retained: true,
});
idleSubagent.session.resultsOwed = 0;
idleSubagent.session.sessionId = 'sdk-session-idle-subagent';
claudeSdkSessions.set(idleSubagent.session.threadId, idleSubagent.session);
claudeBackgroundRunSessions.set('run-idle-subagent', idleSubagent.session);
await handleClaudeSessionMessage(idleSubagent.session, subagentToolUse('Bash', { command: 'date' }));
await handleClaudeSessionMessage(idleSubagent.session, {
  type: 'user',
  parent_tool_use_id: 'toolu_agent',
  message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_Bash', content: 'ok' }] },
});
assert.equal(idleSubagent.session.activeTurns.length, 0, 'Subagent output must not open a main turn');
assert.equal(idleSubagent.session.resultsOwed, 0, 'Subagent output must not create result debt');
assert.equal(idleSubagent.events.length, 0, 'Subagent output must not start a visible main run');
idleSubagent.session.tasks.set('shared-task', { subject: 'Shared work', status: 'in_progress' });
await handleClaudeSessionMessage(idleSubagent.session, subagentToolUse('TaskUpdate', {
  taskId: 'shared-task', status: 'completed',
}));
await handleClaudeSessionMessage(idleSubagent.session, {
  type: 'user',
  parent_tool_use_id: 'toolu_agent',
  tool_use_result: { statusChange: { to: 'completed' } },
  message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_TaskUpdate', content: 'ok' }] },
});
assert.equal(idleSubagent.session.tasks.get('shared-task').status, 'completed');
assert.equal(idleSubagent.session.activeTurns.length, 0, 'Idle checklist updates must not open a turn');
assert.equal(idleSubagent.session.resultsOwed, 0, 'Idle checklist updates must not create result debt');
assert.equal(idleSubagent.events.length, 1, 'Only the checklist update should be emitted');
assert.equal(idleSubagent.events[0].type, 'activity');
assert.equal(idleSubagent.events[0].activity.type, 'plan');
assert.equal(idleSubagent.events[0].runId, 'run-idle-subagent');
assert.equal(await steerClaudeSdkRun('run-idle-subagent', 'check on it'), true);
assert.equal(idleSubagent.interruptCount, 0, 'Steering an idle main loop must not interrupt background work');
assert.deepEqual(idleSubagent.pushed, ['check on it']);

const liveSubagent = createSession({ threadId: 'thread-live-subagent', runId: 'run-live-subagent' });
liveSubagent.session.sessionId = 'sdk-session-live-subagent';
const subagentWrite = '/tmp/orion-steering-subagent-write.txt';
await handleClaudeSessionMessage(
  liveSubagent.session,
  subagentToolUse('Write', { file_path: subagentWrite, content: 'x' })
);
assert.equal(liveSubagent.events.length, 0, 'Subagent tool rows must not duplicate into the main turn');
assert.ok(
  liveSubagent.session.activeTurns[0].toolWrittenPaths.has(subagentWrite),
  'Subagent writes must still count toward the live turn\'s changed files'
);

// A task created by the parent can be completed by a foreground subagent.
await handleClaudeSessionMessage(liveSubagent.session, {
  ...subagentToolUse('TaskCreate', { subject: 'Implement feature' }),
  parent_tool_use_id: null,
});
await handleClaudeSessionMessage(liveSubagent.session, {
  type: 'user',
  parent_tool_use_id: null,
  tool_use_result: { task: { id: 'feature' } },
  message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_TaskCreate', content: 'ok' }] },
});
liveSubagent.events.length = 0;
await handleClaudeSessionMessage(liveSubagent.session, subagentToolUse('TaskUpdate', {
  taskId: 'feature', status: 'completed',
}));
assert.equal(liveSubagent.session.tasks.get('feature').status, 'pending', 'Wait for the successful tool result');
await handleClaudeSessionMessage(liveSubagent.session, {
  type: 'user',
  parent_tool_use_id: 'toolu_agent',
  tool_use_result: { statusChange: { to: 'completed' } },
  message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_TaskUpdate', content: 'ok' }] },
});
assert.equal(liveSubagent.session.tasks.get('feature').status, 'completed');
assert.equal(liveSubagent.session.pendingTaskToolUses.size, 0, 'The result must consume its pending task update');
assert.equal(liveSubagent.session.activeTurns.length, 1, 'Checklist updates must keep the existing turn');
assert.equal(liveSubagent.session.resultsOwed, 1, 'Checklist updates must not create result debt');
assert.equal(liveSubagent.events.length, 1, 'Only the checklist update should be emitted');
assert.equal(liveSubagent.events[0].type, 'activity');
assert.equal(liveSubagent.events[0].runId, 'run-live-subagent');
assert.equal(liveSubagent.events[0].activity.type, 'plan');
assert.deepEqual(liveSubagent.events[0].activity.plan, [{ content: 'Implement feature', status: 'completed' }]);

const shellOnly = createSession({
  threadId: 'thread-shell-only',
  runId: 'run-shell-only',
  retained: true,
});
shellOnly.session.resultsOwed = 0;
shellOnly.session.backgroundTasks = new Map([
  ['bash-1', { taskType: 'local_bash', description: '20 minute idle wait' }],
  ['bash-2', { taskType: 'local_bash', description: 'monitor controls.mjs' }],
]);
claudeSdkSessions.set(shellOnly.session.threadId, shellOnly.session);
claudeBackgroundRunSessions.set('run-shell-only', shellOnly.session);
assert.deepEqual(
  pendingClaudeBackgroundTasks(shellOnly.session),
  [],
  'Claude Code background shells are monitors and must not pin the completed turn'
);
assert.deepEqual(
  discardableClaudeBackgroundShellTasks(shellOnly.session).map((task) => task.taskId),
  ['bash-1', 'bash-2'],
  'A completed Claude turn may offer an intervention when every live task is local_bash'
);
assert.equal((await discardClaudeBackgroundShellTasks('run-shell-only')).ok, true);
assert.deepEqual(shellOnly.stoppedTasks, ['bash-1', 'bash-2']);
assert.equal(shellOnly.session.ended, true, 'Discarding shell-only work must settle the Claude runtime');

const monitoredTurn = createSession({
  threadId: 'thread-monitored-turn',
  runId: 'run-monitored-turn',
});
monitoredTurn.session.resultsOwed = 0;
monitoredTurn.session.backgroundTasks = new Map([
  ['bash-monitor', { taskType: 'local_bash', description: 'watch the dev server' }],
]);
claudeSdkSessions.set(monitoredTurn.session.threadId, monitoredTurn.session);
await finalizeClaudeTurn(monitoredTurn.session, { usage: { input_tokens: 2, output_tokens: 1 } });
assert.equal(monitoredTurn.events[0]?.type, 'done');
assert.deepEqual(monitoredTurn.events[0]?.pendingBackgroundTasks, undefined);
assert.deepEqual(monitoredTurn.events[0]?.pendingBackgroundShellTasks, ['watch the dev server']);
assert.equal(
  claudeBackgroundRunSessions.get('run-monitored-turn'),
  monitoredTurn.session,
  'A completed monitored turn must retain a handle for the explicit stop action'
);

const awaitedShell = createSession({
  threadId: 'thread-awaited-shell',
  runId: 'run-awaited-shell',
});
awaitedShell.session.resultsOwed = 0;
awaitedShell.session.backgroundTasks = new Map([
  ['bash-release', { taskType: 'local_bash', description: 'desktop release: signing, notarization' }],
  ['bash-dev', { taskType: 'local_bash', description: 'dev server' }],
]);
assert.deepEqual(
  setClaudeBackgroundTasksAwaited(awaitedShell.session, ['bash-release', 'bash-typo']),
  { matched: ['bash-release'], unmatched: ['bash-typo'] },
  'Only live background tasks can be awaited'
);
assert.deepEqual(pendingClaudeBackgroundTasks(awaitedShell.session), ['desktop release: signing, notarization']);
assert.deepEqual(
  discardableClaudeBackgroundShellTasks(awaitedShell.session),
  [],
  'An awaited shell is work the model rejoins, not a disposable monitor'
);
claudeSdkSessions.set(awaitedShell.session.threadId, awaitedShell.session);
await finalizeClaudeTurn(awaitedShell.session, { usage: { input_tokens: 2, output_tokens: 1 } });
assert.equal(awaitedShell.events[0]?.type, 'done');
assert.deepEqual(
  awaitedShell.events[0]?.pendingBackgroundTasks,
  ['desktop release: signing, notarization'],
  'A turn that ends while an awaited shell runs must keep the thread working'
);
assert.equal(awaitedShell.events[0]?.pendingBackgroundShellTasks, undefined);
const sessionsBeforeEviction = [...claudeSdkSessions];
claudeSdkSessions.clear();
claudeSdkSessions.set(awaitedShell.session.threadId, awaitedShell.session);
evictIdleClaudeSdkSessions(Date.now() + CLAUDE_SESSION_IDLE_EVICT_MS + 1);
assert.equal(awaitedShell.session.ended, false, 'An awaited shell keeps its Claude runtime alive');
for (const [threadId, session] of sessionsBeforeEviction) claudeSdkSessions.set(threadId, session);
await handleClaudeSessionMessage(awaitedShell.session, {
  type: 'system',
  subtype: 'background_tasks_changed',
  tasks: [{ task_id: 'bash-dev', task_type: 'local_bash', description: 'dev server' }],
});
assert.equal(
  awaitedShell.session.awaitedBackgroundTaskIds.has('bash-release'),
  false,
  'A finished awaited shell is forgotten'
);
assert.deepEqual(pendingClaudeBackgroundTasks(awaitedShell.session), []);
assert.deepEqual(
  setClaudeBackgroundTasksAwaited(awaitedShell.session, ['bash-dev']),
  { matched: ['bash-dev'], unmatched: [] }
);
setClaudeBackgroundTasksAwaited(awaitedShell.session, ['bash-dev'], false);
assert.deepEqual(pendingClaudeBackgroundTasks(awaitedShell.session), [], 'waiting: false releases the hold');
if (awaitedShell.session.backgroundSettleTimer) clearTimeout(awaitedShell.session.backgroundSettleTimer);
claudeSdkSessions.delete(awaitedShell.session.threadId);

// A shell can outlive its work (npm publish fed by `(sleep 4; printf '\n';
// sleep 840) | script …` kept the thread waiting 14 minutes after npm exited).
// While the model idles on an awaited shell, Durango Code re-invokes it to
// check on the shell, backing off between check-ins.
const checkIn = createSession({
  threadId: 'thread-check-in',
  runId: 'run-check-in',
  retained: true,
});
clearTimeout(checkIn.session.backgroundSettleTimer);
checkIn.session.backgroundSettleTimer = null;
checkIn.session.resultsOwed = 0;
checkIn.session.awaitedBackgroundTaskIds = new Set();
checkIn.session.backgroundTasks = new Map([
  ['bash-publish', { taskType: 'local_bash', description: 'Publish to npm in a pty' }],
]);
claudeSdkSessions.set(checkIn.session.threadId, checkIn.session);
claudeBackgroundRunSessions.set('run-check-in', checkIn.session);
setClaudeBackgroundTasksAwaited(checkIn.session, ['bash-publish']);
updateClaudeBackgroundCheckIn(checkIn.session);
assert.equal(
  checkIn.session.backgroundCheckIn?.delayMs,
  CLAUDE_BACKGROUND_CHECK_IN_DEFAULT_S * 1000,
  'Waiting on a shell arms a default check-in'
);
const firstCheckInTimer = checkIn.session.backgroundCheckIn.timer;
updateClaudeBackgroundCheckIn(checkIn.session);
assert.equal(
  checkIn.session.backgroundCheckIn.timer,
  firstCheckInTimer,
  'A repeated wait without check_in_seconds keeps the armed schedule'
);
updateClaudeBackgroundCheckIn(checkIn.session, 60_000);
assert.equal(checkIn.session.backgroundCheckIn.delayMs, 60_000, 'check_in_seconds re-arms the check-in');

runClaudeBackgroundCheckIn(checkIn.session);
assert.equal(checkIn.pushed.length, 1, 'An idle thread is re-invoked to check on the shell');
assert.match(checkIn.pushed[0], /\[Durango Code check-in\]/);
assert.match(checkIn.pushed[0], /bash-publish: Publish to npm in a pty/);
assert.match(checkIn.pushed[0], /next check-in is in 2m/);
assert.equal(checkIn.session.activeTurns.length, 1, 'The check-in owns a real turn');
assert.equal(checkIn.session.resultsOwed, 1);
assert.equal(checkIn.events[0]?.type, 'started');
assert.equal(checkIn.events[0]?.runId, 'run-check-in', 'The check-in continues the retained run');
assert.equal(checkIn.session.backgroundCheckIn.delayMs, 120_000, 'Check-ins back off');

// Busy: the model sees its tasks itself, so only reschedule.
runClaudeBackgroundCheckIn(checkIn.session);
assert.equal(checkIn.pushed.length, 1, 'A busy thread is not interrupted by a check-in');
assert.equal(checkIn.session.backgroundCheckIn.delayMs, 240_000);
updateClaudeBackgroundCheckIn(checkIn.session, CLAUDE_BACKGROUND_CHECK_IN_MAX_S * 1000);
runClaudeBackgroundCheckIn(checkIn.session);
assert.equal(
  checkIn.session.backgroundCheckIn.delayMs,
  CLAUDE_BACKGROUND_CHECK_IN_MAX_S * 1000,
  'Backoff is capped'
);

await handleClaudeSessionMessage(checkIn.session, {
  type: 'system',
  subtype: 'background_tasks_changed',
  tasks: [],
});
assert.equal(checkIn.session.backgroundCheckIn, null, 'A finished shell disarms its check-in');
checkIn.session.activeTurns.splice(0);
if (checkIn.session.backgroundSettleTimer) clearTimeout(checkIn.session.backgroundSettleTimer);
claudeSdkSessions.delete(checkIn.session.threadId);
claudeBackgroundRunSessions.delete('run-check-in');

// A user action answered while the agent works reaches it at its next tool
// call or once the turn ends, never through an interrupt.
const doneNotice = (title) => ({
  text: `Done: ${title}`,
  activity: { key: `ua-${title}`, type: 'result', title: 'You marked it done', detail: title, status: 'done' },
});
const busyUserAction = createSession({ threadId: 'thread-user-action-busy', runId: 'run-user-action-busy' });
busyUserAction.session.userActionInbox = [];
claudeSdkSessions.set(busyUserAction.session.threadId, busyUserAction.session);
assert.equal(notifyClaudeSession('thread-user-action-busy', doneNotice('npm login')), true);
assert.equal(busyUserAction.interruptCount, 0, 'Done never interrupts a working agent');
assert.equal(busyUserAction.pushed.length, 0, 'Nothing is pushed into a working turn');
const [userActionHook] = claudeUserActionHooks(busyUserAction.session).PostToolUse[0].hooks;
assert.deepEqual(
  await userActionHook({ agent_id: 'subagent-1', tool_name: 'Bash' }),
  { continue: true },
  "A subagent's tool call does not take the main loop's notice"
);
const delivered = await userActionHook({ tool_name: 'Bash' });
assert.equal(delivered.hookSpecificOutput.hookEventName, 'PostToolUse');
assert.match(delivered.hookSpecificOutput.additionalContext, /without interrupting/);
assert.match(delivered.hookSpecificOutput.additionalContext, /Done: npm login/);
assert.deepEqual(
  busyUserAction.events.filter((event) => event.type === 'activity').map((event) => [event.runId, event.activity.detail]),
  [['run-user-action-busy', 'npm login']],
  'The receiving turn shows where the agent learned it'
);
assert.deepEqual(await userActionHook({ tool_name: 'Read' }), { continue: true }, 'A notice is delivered once');

notifyClaudeSession('thread-user-action-busy', doneNotice('gh auth'));
busyUserAction.session.resultsOwed = 0;
await finalizeClaudeTurn(busyUserAction.session, { usage: { input_tokens: 2, output_tokens: 1 } });
assert.equal(busyUserAction.events.at(-3)?.type, 'done', 'The turn still finishes first');
assert.equal(busyUserAction.events.at(-2)?.type, 'started', 'A notice left at turn end opens a turn of its own');
assert.equal(busyUserAction.events.at(-2)?.background, true);
assert.equal(busyUserAction.events.at(-1)?.activity?.detail, 'gh auth');
assert.equal(busyUserAction.pushed.length, 1);
assert.match(busyUserAction.pushed[0], /Done: gh auth/);
assert.equal(busyUserAction.session.activeTurns.length, 1);
assert.equal(busyUserAction.session.resultsOwed, 1);

const idleUserAction = createSession({ threadId: 'thread-user-action-idle', runId: 'run-user-action-idle', retained: true });
clearTimeout(idleUserAction.session.backgroundSettleTimer);
idleUserAction.session.backgroundSettleTimer = null;
idleUserAction.session.resultsOwed = 0;
claudeSdkSessions.set(idleUserAction.session.threadId, idleUserAction.session);
assert.equal(notifyClaudeSession('thread-user-action-idle', doneNotice('device code')), true);
assert.equal(idleUserAction.events[0]?.type, 'started', 'An idle agent is re-invoked at once');
assert.equal(idleUserAction.events[0]?.runId, 'run-user-action-idle', 'It continues the retained run');
assert.match(idleUserAction.pushed[0], /Done: device code/);

assert.equal(notifyClaudeSession('thread-without-session', doneNotice('x')), false, 'No live session: the renderer sends it');
assert.equal(
  notifyClaudeSession('thread-user-action-busy', doneNotice('x'), { runId: 'run-of-another-provider' }),
  false,
  "A Claude session that doesn't own the running run never takes the notice"
);

const finishingUserAction = createSession({ threadId: 'thread-user-action-finishing', runId: 'run-user-action-finishing' });
finishingUserAction.session.userActionInbox = [];
finishingUserAction.session.activeTurns.shift();
finishingUserAction.session.finalizingTurns = 1;
claudeSdkSessions.set(finishingUserAction.session.threadId, finishingUserAction.session);
notifyClaudeSession('thread-user-action-finishing', doneNotice('token'));
assert.equal(finishingUserAction.pushed.length, 0, 'A turn still finishing is not overtaken by a new one');
finishingUserAction.session.finalizingTurns = 0;
assert.equal(flushClaudeUserActionNotices(finishingUserAction.session), true, 'It goes out once the turn has finished');
assert.match(finishingUserAction.pushed[0], /Done: token/);

const endedUserAction = createSession({ threadId: 'thread-user-action-ended', runId: 'run-user-action-ended' });
endedUserAction.session.userActionInbox = [];
claudeSdkSessions.set(endedUserAction.session.threadId, endedUserAction.session);
notifyClaudeSession('thread-user-action-ended', doneNotice('sign in'));
endClaudeSession(endedUserAction.session, new Error('crashed'));
assert.deepEqual(
  endedUserAction.events.find((event) => event.type === 'undelivered'),
  { type: 'undelivered', threadId: 'thread-user-action-ended', texts: ['Done: sign in'] },
  'A session that dies before delivering hands the answer back to the renderer'
);
for (const { session } of [busyUserAction, idleUserAction, finishingUserAction]) {
  session.activeTurns.splice(0);
  if (session.backgroundSettleTimer) clearTimeout(session.backgroundSettleTimer);
  claudeSdkSessions.delete(session.threadId);
}

const nativeStops = [];
await stopClaudeBackgroundTasks(
  {
    query: {
      stopTask: async (taskId) => nativeStops.push(taskId),
    },
  },
  [
    { taskId: 'agent-live', description: 'Agent' },
    { taskId: 'shell-live', description: 'Monitor' },
  ],
  10
);
assert.deepEqual(
  nativeStops,
  ['agent-live', 'shell-live'],
  'Stop-everything must use the SDK stopTask control for every exact live task'
);

const mixedBackground = createSession({
  threadId: 'thread-mixed-background',
  runId: 'run-mixed-background',
  retained: true,
});
mixedBackground.session.resultsOwed = 0;
mixedBackground.session.backgroundTasks = new Map([
  ['bash-3', { taskType: 'local_bash', description: 'idle wait' }],
  ['agent-1', { taskType: 'agent', description: 'useful implementation subagent' }],
]);
claudeSdkSessions.set(mixedBackground.session.threadId, mixedBackground.session);
claudeBackgroundRunSessions.set('run-mixed-background', mixedBackground.session);
assert.deepEqual(discardableClaudeBackgroundShellTasks(mixedBackground.session), []);
const mixedDiscard = await discardClaudeBackgroundShellTasks('run-mixed-background');
assert.equal(mixedDiscard.ok, false, 'The shell discard must refuse mixed useful background work');
assert.deepEqual(mixedBackground.stoppedTasks, []);

claudeSdkSessions.clear();
claudeBackgroundRunSessions.clear();
const expiredMonitor = createSession({
  threadId: 'thread-expired-monitor',
  runId: 'run-expired-monitor',
  retained: true,
});
expiredMonitor.session.resultsOwed = 0;
expiredMonitor.session.lastActivityAt = 0;
expiredMonitor.session.backgroundTasks = new Map([
  ['bash-expired', { taskType: 'local_bash', description: 'forgotten dev server' }],
]);
claudeSdkSessions.set(expiredMonitor.session.threadId, expiredMonitor.session);
claudeBackgroundRunSessions.set('run-expired-monitor', expiredMonitor.session);
evictIdleClaudeSdkSessions(CLAUDE_SESSION_IDLE_EVICT_MS + 1);
assert.equal(
  expiredMonitor.session.ended,
  true,
  'An idle shell-only Claude runtime must be reaped instead of surviving indefinitely'
);

// Prompt suggestions (promptSuggestions) arrive after a turn's `result`. They
// reach the renderer for the run that just finished, never open a turn, and a
// stale one that lands while the user's next turn already runs is dropped.
const suggested = createSession({ threadId: 'thread-prompt-suggestion', runId: 'run-suggested' });
suggested.session.sessionId = 'sdk-session-prompt-suggestion';
const promptSuggestion = (suggestion) => ({
  type: 'prompt_suggestion',
  suggestion,
  uuid: crypto.randomUUID(),
  session_id: 'sdk-session-prompt-suggestion',
});
await handleClaudeSessionMessage(suggested.session, promptSuggestion('stale while running'));
assert.equal(
  suggested.events.some((event) => event.type === 'prompt-suggestion'),
  false,
  'A suggestion that lands while a turn runs must be dropped'
);
suggested.session.resultsOwed = 0;
await finalizeClaudeTurn(suggested.session, { type: 'result', subtype: 'success', is_error: false });
await handleClaudeSessionMessage(suggested.session, promptSuggestion('  run the tests next  '));
await handleClaudeSessionMessage(suggested.session, promptSuggestion('   '));
const suggestionEvents = suggested.events.filter((event) => event.type === 'prompt-suggestion');
assert.deepEqual(
  suggestionEvents.map(({ runId, threadId, suggestion }) => ({ runId, threadId, suggestion })),
  [{ runId: 'run-suggested', threadId: 'thread-prompt-suggestion', suggestion: 'run the tests next' }],
  'A suggestion after the result must reach the renderer for the finished run, trimmed; blank ones are dropped'
);
assert.equal(suggested.session.activeTurns.length, 0, 'A prompt suggestion must not open a turn');
assert.equal(suggested.session.resultsOwed, 0, 'A prompt suggestion must not create result debt');

for (const { session } of [active, turnEnd, asking, withSubagent, detaching, lateCall, stoppedSteer, cardAfterSteer, stoppedChild, retained, idleSubagent, liveSubagent, monitoredTurn, mixedBackground, expiredMonitor, suggested]) {
  if (session.backgroundSettleTimer) clearTimeout(session.backgroundSettleTimer);
}
claudeSdkSessions.clear();
claudeBackgroundRunSessions.clear();

console.log('Steering context and lifecycle checks passed.');

app.quit();
