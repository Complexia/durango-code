// Restart recovery: settling interrupted threads after app restart (local &
// remote), one-click Resume UI rendering, and remote steer auto-recovery when
// a host restarted and no longer has a running turn.
//
//   bun scripts/test-restart-recovery.tsx
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  isRestartInterruptedMessage,
  isResumableRestartThread,
  reconcileInterruptedThreadRecord,
  RESTART_INTERRUPTED_BACKGROUND_STATUS,
  RESTART_INTERRUPTED_BTW_ERROR,
  RESTART_INTERRUPTED_STATUS,
  restartResumePromptForMessage,
  restoreShellFromPreviousRun,
  restoreTranscriptFromPreviousRun,
  threadNeedsRestartRecovery,
} from '../src/restart-recovery.js';
import { summarizeThreadMessages } from '../src/thread-shell.js';
import { AgentRunGroup } from '../src/app/chat';
import { createSteerHelpers, type ThreadSteeringCoordinator } from '../src/app/turnController';
import type { Message, Thread, ThreadRecord } from '../src/store';
import { useOrionStore } from '../src/store';

// --- 1. Pure restart recovery helpers ----------------------------------------
const restartedAt = '2026-12-21T07:05:00.000Z';

const runningMsg: Message = {
  id: 'm-run',
  role: 'agent',
  kind: 'agent-run',
  content: 'Halfway through the build.',
  ts: '2026-12-21T06:50:00.000Z',
  startedAt: '2026-12-21T06:50:00.000Z',
  status: 'running',
  statusText: "I'm working on this now.",
};

const runningLocalThread: ThreadRecord = {
  id: 't-local',
  projectId: 'p1',
  title: 'Implement Zoni Plan',
  status: 'running',
  modelId: 'claude:claude-opus-5-5',
  accessMode: 'full-access',
  createdAt: '2026-12-21T06:00:00.000Z',
  messages: [runningMsg],
  btwExchanges: [
    {
      id: 'btw-1',
      question: 'Quick check?',
      answer: '',
      status: 'running',
      createdAt: '2026-12-21T06:55:00.000Z',
    },
  ],
};

const runningSubagentThread: ThreadRecord = {
  id: 't-sub',
  projectId: 'p1',
  parentThreadId: 't-local',
  subagent: { id: 'sa-1', providerId: 'claude', kind: 'general-purpose' },
  title: 'Fix compat mismatches',
  status: 'running',
  modelId: 'claude:claude-opus-5-5',
  accessMode: 'full-access',
  createdAt: '2026-12-21T06:10:00.000Z',
  messages: [{ ...runningMsg, id: 'm-sub' }],
};

const runningRemoteMirror: ThreadRecord = {
  id: 't-mirror',
  projectId: 'p1',
  title: 'Mirrored remote thread',
  status: 'running',
  modelId: 'claude:claude-opus-5-5',
  accessMode: 'full-access',
  createdAt: '2026-12-21T06:00:00.000Z',
  remote: { machineId: 'm1', machineName: 'omarchy', threadId: 'host-1' },
  messages: [{ ...runningMsg, id: 'm-remote' }],
};

const bgWaitThread: ThreadRecord = {
  id: 't-bg',
  projectId: 'p1',
  title: 'Waiting on background agents',
  status: 'running',
  modelId: 'claude:claude-opus-5-5',
  accessMode: 'full-access',
  createdAt: '2026-12-21T06:00:00.000Z',
  messages: [
    {
      id: 'm-bg',
      role: 'agent',
      kind: 'agent-run',
      content: 'Launched two subagents.',
      ts: '2026-12-21T06:50:00.000Z',
      startedAt: '2026-12-21T06:50:00.000Z',
      completedAt: '2026-12-21T06:51:00.000Z',
      status: 'done',
      statusText: 'Waiting on 2 background agents…',
    },
    {
      id: 'm-interv',
      role: 'system',
      kind: 'claude-background-intervention',
      content: 'Left running in the background',
      ts: '2026-12-21T06:51:01.000Z',
      claudeBackgroundIntervention: { runId: 'r1', tasks: ['cargo test'], status: 'pending' },
    },
  ],
};

// Detection
assert.equal(threadNeedsRestartRecovery(runningLocalThread, summarizeThreadMessages(runningLocalThread.messages)), true);
assert.equal(threadNeedsRestartRecovery(runningSubagentThread, summarizeThreadMessages(runningSubagentThread.messages)), true);
assert.equal(threadNeedsRestartRecovery(runningRemoteMirror, summarizeThreadMessages(runningRemoteMirror.messages)), false);
assert.equal(
  threadNeedsRestartRecovery(
    { ...runningLocalThread, status: 'idle', messages: [] },
    summarizeThreadMessages([runningMsg])
  ),
  true,
  'stale running summary flags recovery even if shell status was already idle'
);
assert.equal(isResumableRestartThread(runningLocalThread), true);
assert.equal(isResumableRestartThread(runningSubagentThread), false);
assert.equal(isResumableRestartThread(runningRemoteMirror), false);

// Shell restoration reports `changed` so persistence saves it back to disk.
const shellRes = restoreShellFromPreviousRun({
  ...runningLocalThread,
  summary: summarizeThreadMessages(runningLocalThread.messages),
} as Thread);
assert.equal(shellRes.wasRunning, true);
assert.equal(shellRes.changed, true);
assert.equal(shellRes.shell.status, 'idle');
assert.deepEqual(shellRes.shell.summary.runningRunStarts, []);
assert.equal(shellRes.shell.summary.lastAgentRun?.status, 'stopped');

const remoteShellRes = restoreShellFromPreviousRun({
  ...runningRemoteMirror,
  summary: summarizeThreadMessages(runningRemoteMirror.messages),
} as Thread);
assert.equal(remoteShellRes.wasRunning, false);
assert.equal(remoteShellRes.changed, false);
assert.equal(remoteShellRes.shell.status, 'running');

// Whole-record reconciliation (main-process startup recovery).
const reconciledLocal = reconcileInterruptedThreadRecord(runningLocalThread, restartedAt);
assert.equal(reconciledLocal.changed, true);
assert.equal(reconciledLocal.thread.status, 'idle');
assert.equal(reconciledLocal.thread.messages[0].status, 'stopped');
assert.equal(reconciledLocal.thread.messages[0].completedAt, restartedAt);
assert.equal(reconciledLocal.thread.messages[0].statusText, RESTART_INTERRUPTED_STATUS);
assert.equal(reconciledLocal.thread.messages[0].retryable, true);
assert.equal(reconciledLocal.thread.messages[0].resumeWith, 'continue');
assert.equal(reconciledLocal.thread.btwExchanges?.[0].status, 'error');
assert.equal(reconciledLocal.thread.btwExchanges?.[0].error, RESTART_INTERRUPTED_BTW_ERROR);
assert.equal(isRestartInterruptedMessage(reconciledLocal.thread.messages[0]), true);
assert.match(restartResumePromptForMessage(reconciledLocal.thread.messages[0]), /restarted while you were running/i);

// Subagents are settled to idle/stopped without a top-level Resume button.
const reconciledSub = reconcileInterruptedThreadRecord(runningSubagentThread, restartedAt);
assert.equal(reconciledSub.changed, true);
assert.equal(reconciledSub.thread.status, 'idle');
assert.equal(reconciledSub.thread.messages[0].status, 'stopped');
assert.equal(reconciledSub.thread.messages[0].retryable, undefined);

// Remote mirrors are never modified locally.
const reconciledRemote = reconcileInterruptedThreadRecord(runningRemoteMirror, restartedAt);
assert.equal(reconciledRemote.changed, false);
assert.equal(reconciledRemote.thread.status, 'running');

// Background wait interrupted by app restart is marked resumable too.
const reconciledBg = reconcileInterruptedThreadRecord(bgWaitThread, restartedAt);
assert.equal(reconciledBg.changed, true);
assert.equal(reconciledBg.thread.status, 'idle');
assert.equal(reconciledBg.thread.messages[0].statusText, RESTART_INTERRUPTED_BACKGROUND_STATUS);
assert.equal(reconciledBg.thread.messages[0].retryable, true);
assert.equal(reconciledBg.thread.messages[0].resumeWith, 'continue');
assert.equal(reconciledBg.thread.messages[1].claudeBackgroundIntervention?.status, 'settled');
assert.equal(isRestartInterruptedMessage(reconciledBg.thread.messages[0]), true);
assert.match(restartResumePromptForMessage(reconciledBg.thread.messages[0]), /background tasks/i);

// Reconciling an already-reconciled thread is a no-op.
assert.equal(reconcileInterruptedThreadRecord(reconciledLocal.thread, restartedAt).changed, false);

// Direct restoreTranscriptFromPreviousRun respects resumable option.
const nonResumableTx = restoreTranscriptFromPreviousRun({ messages: [runningMsg] }, true, restartedAt, {
  resumable: false,
});
assert.equal(nonResumableTx.messages[0].status, 'stopped');
assert.equal(nonResumableTx.messages[0].retryable, undefined);

console.log('ok  restart recovery helpers settle interrupted local/subagent threads and preserve remote mirrors');

// --- 2. One-click Resume banner in AgentRunGroup -----------------------------
const renderGroup = (part: Message, withHandler = true) =>
  renderToStaticMarkup(
    React.createElement(AgentRunGroup, {
      parts: [part],
      btwAsides: [undefined],
      workSince: part.startedAt,
      ...(withHandler ? { onContinueRetryableError: () => {} } : {}),
    })
  );

const interruptedHtml = renderGroup(reconciledLocal.thread.messages[0]);
assert.match(interruptedHtml, /data-testid="interrupted-resume-prompt"/);
assert.match(interruptedHtml, /Interrupted by app restart\./);
assert.match(interruptedHtml, />Resume<\/button>/);
assert.equal(
  interruptedHtml.match(/Interrupted by app restart\./g)?.length,
  1,
  'restart status renders once alongside the Resume button, not duplicated in the header'
);

const bgInterruptedHtml = renderGroup(reconciledBg.thread.messages[0]);
assert.match(bgInterruptedHtml, /data-testid="interrupted-resume-prompt"/);
assert.match(bgInterruptedHtml, /Background tasks interrupted by app restart\./);
assert.match(bgInterruptedHtml, />Resume<\/button>/);

const userStoppedHtml = renderGroup({
  ...reconciledLocal.thread.messages[0],
  statusText: 'Stopped by user.',
  retryable: undefined,
});
assert.doesNotMatch(userStoppedHtml, /interrupted-resume-prompt/);
assert.match(userStoppedHtml, /Stopped by user\./);

const resumedClearedHtml = renderGroup({
  ...reconciledLocal.thread.messages[0],
  retryable: undefined,
  resumeWith: undefined,
});
assert.doesNotMatch(resumedClearedHtml, /interrupted-resume-prompt/);
assert.match(resumedClearedHtml, /Interrupted by app restart\./);

console.log('ok  interrupted runs render a one-click Resume banner locally and on remote mirrors');

// --- 3. Remote steer auto-recovery when the host restarted -------------------
const mockMirrorId = 'mirror-restart-1';
const setMockThread = (status: Thread['status'], queuedMessages: Thread['queuedMessages'] = []) => {
  const summary = summarizeThreadMessages([runningMsg]);
  useOrionStore.setState({
    threads: [
      {
        id: mockMirrorId,
        projectId: 'p1',
        title: 'Zoni on omarchy',
        status,
        modelId: 'claude:claude-opus-5-5',
        accessMode: 'full-access',
        createdAt: '2026-12-21T06:00:00.000Z',
        summary,
        queuedMessages,
        remote: { machineId: 'm1', machineName: 'omarchy', threadId: 'host-97bd' },
      } as Thread,
    ],
    transcripts: { [mockMirrorId]: { messages: [runningMsg] } },
  });
};

let steerResponse: { ok: boolean; error?: string; notRunning?: boolean; deliveryUnconfirmed?: boolean } = {
  ok: false,
  notRunning: true,
  error: 'No running turn on that thread.',
};
const refreshCalls: Array<{ threadId: string; options?: { force?: boolean; immediate?: boolean } }> = [];
const clearedStarted: string[] = [];
const threadPatches: Array<{ threadId: string; patch: Partial<Thread> }> = [];
let queueRetryTicks = 0;

Object.assign(globalThis, {
  window: {
    setTimeout,
    clearTimeout,
    orion: {
      remoteSteerTurn: async () => steerResponse,
    },
  },
});

const remoteActiveRunsRef = {
  current: new Map([[mockMirrorId, { modelId: 'claude:claude-opus-5-5', steerSupported: true }]]),
};
const helpers = createSteerHelpers({
  activeRunsByThreadRef: { current: {} },
  activeRunMetaRef: { current: new Map() },
  remoteActiveRunsRef,
  runOutputMessages: { current: new Map() },
  agentModels: [{ id: 'claude:claude-opus-5-5', providerId: 'claude', label: 'Claude Opus 5.5', supportsSteer: true }] as never,
  runningAgentMessage: () => runningMsg,
  pendingRemoteSteersRef: { current: new Map() },
  removeQueuedThreadMessage: () => {},
  restoreComposerDraft: () => {},
  updateThread: (threadId, patch) => {
    threadPatches.push({ threadId, patch });
    useOrionStore.setState((state) => ({
      threads: state.threads.map((t) => (t.id === threadId ? { ...t, ...patch } : t)),
    }));
  },
  pinThreadToBottom: () => {},
  steeringCoordinatorRef: {
    current: {
      enqueue: (_id, task) => task(() => false),
      cancel: () => {},
    } as ThreadSteeringCoordinator,
  },
  remoteThreadSyncRef: {
    current: {
      listMachine: async () => {},
      markStarted: () => {},
      clearStarted: (id) => { clearedStarted.push(id); },
      markStopping: () => {},
      clearStopping: () => {},
      refreshSoon: (threadId, options) => { refreshCalls.push({ threadId, options }); },
      readAhead: () => {},
    },
  },
  setQueueRetryTick: (updater) => { queueRetryTicks = updater(queueRetryTicks); },
});

// Case A: Host reports notRunning (after host restart).
setMockThread('running');
await helpers.steerRemoteThread(mockMirrorId, 'continue', []);
const afterNotRunning = useOrionStore.getState().threads[0];
assert.equal(afterNotRunning.status, 'idle', 'mirror flips to idle when host says turn is not running');
assert.equal(afterNotRunning.queuedMessages?.length, 1, 'message stays queued to dispatch immediately once idle');
assert.equal(afterNotRunning.queuedMessages?.[0].text, 'continue');
assert.equal(remoteActiveRunsRef.current.has(mockMirrorId), false);
assert.deepEqual(clearedStarted, [mockMirrorId]);
assert.deepEqual(refreshCalls.at(-1), { threadId: mockMirrorId, options: { force: true, immediate: true } });
assert.ok(queueRetryTicks >= 1);

// Case B: Older host returns "That turn cannot be steered." — still refreshes immediately.
refreshCalls.length = 0;
steerResponse = { ok: false, error: 'That turn cannot be steered.' };
setMockThread('running');
await helpers.steerRemoteThread(mockMirrorId, 'continue', []);
const afterOlderHost = useOrionStore.getState().threads[0];
assert.equal(afterOlderHost.status, 'running', 'status stays running until refresh confirms host state');
assert.equal(afterOlderHost.queuedMessages?.length, 1);
assert.deepEqual(
  refreshCalls.at(-1),
  { threadId: mockMirrorId, options: { force: true, immediate: true } },
  'always refreshes immediately on steer rejection so older restarted hosts reconcile'
);

console.log('ok  remote steer auto-recovers when host restarted and always refreshes on rejection');
