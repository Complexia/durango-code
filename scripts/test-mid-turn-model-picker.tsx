import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  agentProviders,
  codexReasoningOptionsForModel,
  fallbackAgentModels,
  findAgentModel,
  getEffectiveCodexReasoningEffort,
  modelSupportsSteer,
  providerFollowUpSupport,
  providerSupportsSteer,
} from '../src/agentCatalog';
import { remoteModelEfforts } from '../src/app/remote-control-policy';
import { STEERABLE_DISPATCH_PROVIDERS } from '../src/main/durango-dispatch.js';
import { implementCodexPlan, runCodexCommand } from '../src/app/codexComposerActions';
import { threadWorkingDir } from '../src/app/threadHelpers';
import { parseCodexCommand } from '../src/app/slashCommands';
import { ModelPickerPopover } from '../src/app/ModelPickerPopover';
import {
  activeCodexGoalRunId,
  MID_TURN_PICKER_HINT,
  modelSelectionPatch,
  resolveActiveRunModelId,
  resolveActiveRunSteerSupport,
  validateBtwSessionContext,
} from '../src/app/modelPrefs';
import { adoptRemoteSettings, remoteSettingsOf, remoteTurnSettingsToSend } from '../src/app/remoteThreads';
import { useOrionStore, type Thread } from '../src/store';
import { mergePersistedState, persistedSettingsOf } from '../src/store/persistence';
import { summarizeThreadMessages } from '../src/thread-shell.js';

const findModel = (id: string) => findAgentModel(fallbackAgentModels, id);

const astraFallback = findModel('codex:gpt-6.3-astra');
assert.equal(astraFallback?.label, 'GPT-6.3 Astra');
assert.equal(getEffectiveCodexReasoningEffort(astraFallback, undefined), 'medium');
assert.equal(getEffectiveCodexReasoningEffort(astraFallback, 'persistent'), 'persistent');
assert.deepEqual(remoteModelEfforts(astraFallback), codexReasoningOptionsForModel(astraFallback).map(({ value }) => value));

// 1. ModelPickerPopover renders the mid-turn hint only when provided.
const noop = () => {};
const popoverRunningHtml = renderToStaticMarkup(
  <ModelPickerPopover
    providers={agentProviders}
    models={fallbackAgentModels}
    activeProviderId="antigravity"
    onActiveProviderChange={noop}
    search=""
    onSearchChange={noop}
    selectedModelId="antigravity:gemini-3-flash"
    onSelect={noop}
    hint={MID_TURN_PICKER_HINT}
  />
);
assert.match(
  popoverRunningHtml,
  /class="model-picker-hint" role="note">Changes apply to the next turn or \/btw</,
  'mid-turn model picker displays the next-turn / /btw hint'
);

const popoverIdleHtml = renderToStaticMarkup(
  <ModelPickerPopover
    providers={agentProviders}
    models={fallbackAgentModels}
    activeProviderId="antigravity"
    onActiveProviderChange={noop}
    search=""
    onSearchChange={noop}
    selectedModelId="antigravity:gemini-3-flash"
    onSelect={noop}
  />
);
assert.doesNotMatch(
  popoverIdleHtml,
  /model-picker-hint/,
  'idle model picker does not show the mid-turn hint'
);

// 2. Active-run model & steering resolution: Orion queue-only policy, Claude
//    background-wait, and pinned remote mirror runs.
assert.equal(
  resolveActiveRunModelId({
    trackedRunModelId: 'claude:claude-opus-5-5',
    threadModelId: 'antigravity:gemini-3-flash',
  }),
  'claude:claude-opus-5-5',
  'local active run keeps its started model id for steering, stop_subagent, and error attribution'
);
assert.equal(
  resolveActiveRunModelId({
    remoteActiveModelId: 'codex:gpt-5.4',
    remoteHostModelId: 'grok:grok-4',
    remoteRunning: true,
    threadModelId: 'antigravity:gemini-3-flash',
  }),
  'codex:gpt-5.4',
  'remote active run stays pinned even if mutable hostSettings.modelId changes'
);
assert.equal(
  resolveActiveRunModelId({
    remoteHostModelId: 'codex:gpt-5.4',
    remoteRunning: false,
    threadModelId: 'antigravity:gemini-3-flash',
  }),
  'antigravity:gemini-3-flash',
  'idle thread uses the thread model id'
);

// A non-steerable tracked run stays queue-only even if the user already
// switched the next-turn picker to a steerable provider like Claude.
assert.equal(
  resolveActiveRunSteerSupport({
    trackedRun: {
      modelId: 'grok:grok-4',
      dispatchModelId: 'grok:grok-4',
      steerSupported: false,
    },
    threadModelId: 'claude:claude-opus-5-5',
    findModel,
  }),
  false,
  'non-steerable run stays queue-only after switching picker to a steerable provider'
);
assert.equal(
  resolveActiveRunSteerSupport({
    trackedRun: {
      modelId: 'claude:claude-opus-5-5',
      dispatchModelId: 'claude:claude-opus-5-5',
      steerSupported: true,
    },
    threadModelId: 'grok:grok-4',
    findModel,
  }),
  true,
  'Claude run stays steerable (including during background-wait) after switching picker to non-steerable provider'
);
assert.equal(
  resolveActiveRunSteerSupport({
    remoteActive: {
      modelId: 'codex:gpt-5.4',
      dispatchModelId: 'codex:gpt-5.4',
      steerSupported: true,
    },
    remoteHostModelId: 'grok:grok-4',
    remoteRunning: true,
    threadModelId: 'grok:grok-4',
    findModel,
  }),
  true,
  'remote mirror steering stays bound to the pinned active run rather than mutable hostSettings.modelId'
);

// 3. Codex goal Pause/Clear only stops an active run that actually owns the Codex goal.
assert.equal(activeCodexGoalRunId('run-1', { isCodexGoal: true }), 'run-1');
assert.equal(
  activeCodexGoalRunId('run-2', { isCodexGoal: false }),
  null,
  'unrelated foreground run is never stopped by Codex goal pause/clear'
);
assert.equal(activeCodexGoalRunId('run-3', undefined), null);

// 4. Local /btw session verification refuses to fork an unrelated older Claude
//    session while/after a non-Claude turn ran.
assert.equal(
  validateBtwSessionContext({
    hasActiveRun: true,
    activeRunModelId: 'antigravity:gemini-3-flash',
    latestRunModelId: 'antigravity:gemini-3-flash',
    findModel,
  }).ok,
  false,
  '/btw refuses while a non-Claude turn is running even if thread switched to Claude mid-turn'
);
assert.equal(
  validateBtwSessionContext({
    hasActiveRun: false,
    latestRunModelId: 'codex:gpt-5.4',
    findModel,
  }).ok,
  false,
  '/btw refuses when latest completed turn was non-Claude (older Claude session is stale)'
);
assert.equal(
  validateBtwSessionContext({
    hasActiveRun: true,
    activeRunModelId: 'claude:claude-opus-5-5',
    latestRunModelId: 'claude:claude-opus-5-5',
    findModel,
  }).ok,
  true,
  '/btw succeeds during a Claude turn even after picking a different Claude model or effort'
);

assert.equal(
  validateBtwSessionContext({
    providerId: 'codex',
    hasActiveRun: true,
    activeRunModelId: 'codex:gpt-5.4',
    latestRunModelId: 'codex:gpt-5.4',
    findModel,
  }).ok,
  true,
  'Codex can answer /btw on a fork during its own turn'
);
assert.equal(
  validateBtwSessionContext({
    providerId: 'codex',
    hasActiveRun: false,
    latestRunModelId: 'claude:claude-opus-5-5',
    findModel,
  }).ok,
  false,
  'switching to Codex cannot fork a stale session'
);

// 5. Updating model and reasoning effort mid-turn in the store leaves the
//    active run status and streaming transcript intact, and records localEditedSettings
//    for remote mirrors whose host baseline omitted effort.
{
  const prevThreads = useOrionStore.getState().threads;
  const prevTranscripts = useOrionStore.getState().transcripts;
  const threadId = 'mid-turn-thread';
  const runningThread: Thread = {
    id: threadId,
    projectId: 'proj-1',
    title: 'Active run',
    status: 'running',
    modelId: 'antigravity:gemini-3-flash',
    antigravityReasoningEffort: 'medium',
    accessMode: 'full-access',
    createdAt: '2026-11-28T00:00:00.000Z',
    summary: summarizeThreadMessages([]),
  };
  const remoteThreadId = 'remote-empty-baseline';
  const remoteMirror: Thread = {
    id: remoteThreadId,
    projectId: 'proj-1',
    title: 'Remote run',
    status: 'running',
    modelId: 'antigravity:gemini-3-flash',
    accessMode: 'full-access',
    createdAt: '2026-11-28T00:00:00.000Z',
    summary: summarizeThreadMessages([]),
    remote: {
      machineId: 'm1',
      machineName: 'Mac',
      threadId: 'host-t1',
      // Baseline omitted antigravityReasoningEffort!
      hostSettings: remoteSettingsOf({
        modelId: 'antigravity:gemini-3-flash',
        accessMode: 'full-access',
      }),
    },
  };
  useOrionStore.setState({
    threads: [...prevThreads, runningThread, remoteMirror],
    transcripts: {
      ...prevTranscripts,
      [threadId]: {
        messages: [
          {
            id: 'run-1',
            role: 'agent',
            kind: 'agent-run',
            status: 'running',
            modelId: 'antigravity:gemini-3-flash',
            content: 'Streaming response…',
            ts: '2026-11-28T00:00:00.000Z',
          },
        ],
      },
    },
  });

  useOrionStore.getState().updateThread(threadId, {
    modelId: 'claude:claude-opus-5-5',
    claudeReasoningEffort: 'high',
  });
  const after = useOrionStore.getState().threads.find((t) => t.id === threadId);
  const runMsg = useOrionStore.getState().transcripts[threadId]?.messages[0];
  assert.equal(after?.modelId, 'claude:claude-opus-5-5', 'next-turn model updates cleanly');
  assert.equal(after?.claudeReasoningEffort, 'high', 'reasoning effort updates cleanly');
  assert.equal(after?.status, 'running', 'active thread status stays running');
  assert.equal(runMsg?.status, 'running', 'streaming agent-run message is undisturbed');
  assert.equal(runMsg?.modelId, 'antigravity:gemini-3-flash', 'active run message preserves started modelId');
  assert.equal(runMsg?.content, 'Streaming response…', 'streaming content is undisturbed');

  // Remote mirror: picking effort mid-turn when host baseline omitted it marks localEditedSettings.
  useOrionStore.getState().updateThread(remoteThreadId, {
    antigravityReasoningEffort: 'high',
  });
  const updatedMirror = useOrionStore.getState().threads.find((t) => t.id === remoteThreadId)!;
  assert.deepEqual(updatedMirror.remote?.localEditedSettings, ['antigravityReasoningEffort']);
  const adopted = adoptRemoteSettings(updatedMirror, {
    modelId: 'antigravity:gemini-3-flash',
    accessMode: 'full-access',
    antigravityReasoningEffort: 'low',
  });
  assert.deepEqual(
    adopted.patch,
    {},
    'host sync reporting default effort does not clobber newly picked local effort'
  );
  const toSend = remoteTurnSettingsToSend(updatedMirror, 'antigravity');
  assert.equal(toSend.reasoningEffort, 'high', 'next remote turn sends newly picked effort');

  // Native commands act on the selected thread only. Session maintenance
  // never becomes a prompt, including while the session is still inherited.
  const model = findModel('codex:gpt-5.4')!;
  const current = () => useOrionStore.getState().threads.find((t) => t.id === threadId)!;
  const actions: string[] = [];
  const command = (text: string) => runCodexCommand({
    command: parseCodexCommand(text)!,
    thread: current(),
    model,
    busy: current().status === 'running',
    hasAttachments: false,
    clear: () => actions.push('clear'),
    openReasoning: noop,
    openStatus: () => actions.push('status'),
    openSettings: noop,
    compact: () => actions.push('compact'),
    archive: noop,
    togglePin: noop,
    rename: noop,
    branch: async () => {},
    worktree: async () => {},
    setReasoning: (effort) => actions.push(String(effort)),
    setTier: (tier) => actions.push(tier),
  });
  useOrionStore.getState().updateThread(threadId, {
    modelId: model.id, agentSessionIds: { codex: 'native-thread' },
  });
  assert.equal(command('/status'), undefined);
  assert.equal(command('/compact'), undefined);
  assert.equal(command('/plan risky change'), undefined);
  assert.equal(current().codexPlanMode, undefined);
  assert.deepEqual(actions, ['clear', 'status']);
  useOrionStore.getState().updateThread(threadId, { status: 'idle', pendingForkProviders: ['codex'] });
  command('/compact');
  assert.deepEqual(actions, ['clear', 'status']);
  useOrionStore.getState().updateThread(threadId, { pendingForkProviders: undefined });
  command('/compact');
  assert.deepEqual(actions.slice(-2), ['clear', 'compact']);
  assert.equal(command('/plan risky change'), 'risky change');
  assert.equal(current().codexPlanMode, true);
  assert.equal(command('/plan'), undefined);
  assert.equal(current().codexPlanMode, false);
  command('/reasoning high');
  assert.deepEqual(actions.slice(-2), ['high', 'clear']);
  command('/fast on');
  assert.deepEqual(actions.slice(-2), ['priority', 'clear']);

  const beforePlan = useOrionStore.getState();
  beforePlan.updateThread(threadId, {
    codexPlanMode: true, accessMode: 'read-only', codexReasoningEffort: 'high',
    durangoWorkspace: { name: 'plan', path: '/ws/plan', workingDir: '/ws/plan/code',
      repo: '/project', portBase: 4000, portBlock: 10, createdAt: new Date().toISOString(), adopted: true },
  });
  const plan = { ...runMsg!, status: 'done' as const, codexPlan: true, codexPlanMarkdown: 'Final plan only',
    content: 'Unrelated preamble and earlier drafts', modelId: model.id };
  useOrionStore.setState({ transcripts: { [threadId]: { messages: [plan] } } });
  await implementCodexPlan(threadId, async (id, markdown) => {
    const child = useOrionStore.getState().threads.find(t => t.id === id)!;
    assert.equal(markdown, 'Final plan only');
    assert.notEqual(id, threadId);
    assert.equal(child.modelId, model.id);
    assert.equal(child.accessMode, 'read-only');
    assert.equal(child.codexReasoningEffort, 'high');
    assert.equal(child.codexPlanMode, undefined);
    assert.equal(child.agentSessionIds, undefined);
    assert.equal(child.summary.messageCount, 0);
    assert.equal(threadWorkingDir(child, { path: '/project' } as import('../src/store').Project), '/ws/plan/code');
    assert.equal(current().durangoWorkspace?.adopted, true);
    return { ok: true, startup: Promise.resolve({ ok: true }) };
  });
  assert.equal(current().codexPlanMode, true);
  assert.equal(current().agentSessionIds?.codex, 'native-thread');
  useOrionStore.setState({ ...beforePlan, threads: prevThreads, transcripts: prevTranscripts });
}

// A new thread after Persistent used to lose the previous ordinary effort.
// Switching from Neon to Astra then silently took the catalog default.
{
  const before = useOrionStore.getState();
  const astra = {
    ...findModel('codex:gpt-6-astra')!,
    id: 'codex:gpt-6.3-astra', slug: 'gpt-6.3-astra',
    reasoningEfforts: ['low', 'medium', 'high', 'persistent'], defaultReasoningEffort: 'medium',
  };
  const neon = findModel('antigravity:gemini-4-neon')!;
  const high: Thread = {
    id: 'high', projectId: 'p', modelId: astra.id, codexReasoningEffort: 'high',
    title: 'Previous', status: 'idle', accessMode: 'full-access',
    createdAt: '2026-11-01T00:00:00Z', summary: summarizeThreadMessages([]),
  };
  const persistent: Thread = {
    ...high, id: 'persistent', createdAt: '2026-11-02T00:00:00Z', codexReasoningEffort: 'persistent',
  };
  const child: Thread = {
    ...persistent, id: 'child', parentThreadId: persistent.id, codexReasoningEffort: 'low',
  };
  useOrionStore.setState({ threads: [persistent, child, high], codexEffortByModel: {} });
  const state = useOrionStore.getState;
  const backgroundId = state().createThread('p', undefined, { parentThreadId: persistent.id, select: false });
  assert.equal(state().threads.find((thread) => thread.id === backgroundId)?.codexReasoningEffort, undefined);
  const id = state().createThread('p');
  const current = () => state().threads.find((thread) => thread.id === id)!;
  assert.equal(current().codexReasoningEffort, 'high', 'new thread skips Persistent and child settings');
  const pick = (model: typeof neon) => state().updateThread(id, modelSelectionPatch(state(), current(), model));
  state().updateThread(id, { modelId: neon.id, codexReasoningEffort: undefined });
  assert.equal(getEffectiveCodexReasoningEffort(astra, current().codexReasoningEffort), 'medium');
  pick(astra);
  assert.equal(current().codexReasoningEffort, 'high', 'existing profiles recover High without a new selection');
  assert.deepEqual(modelSelectionPatch(state(), persistent, astra), { modelId: astra.id });
  assert.deepEqual(modelSelectionPatch(state(), { ...current(), projectId: 'other', modelId: neon.id }, astra),
    { modelId: astra.id }, 'no history in this project preserves the catalog fallback');

  const luna = findModel('codex:gpt-6-luna')!;
  const oldSettings = persistedSettingsOf(state());
  state().rememberCodexEffort(astra.id, 'high');
  state().rememberCodexEffort(astra.id, 'persistent');
  state().rememberCodexEffort(luna.id, 'low');
  const saved = persistedSettingsOf(state());
  assert.notEqual(saved, oldSettings);
  const disk = JSON.parse(JSON.stringify(saved));
  disk.codexEffortByModel['codex:invalid'] = 'persistent';
  const restored = mergePersistedState(disk, before);
  assert.deepEqual(restored.codexEffortByModel, { [astra.id]: 'high', [luna.id]: 'low' });
  useOrionStore.setState({ threads: [current()], codexEffortByModel: restored.codexEffortByModel });
  pick(luna);
  assert.equal(current().codexReasoningEffort, 'low');
  pick(neon);
  pick(astra);
  assert.equal(current().codexReasoningEffort, 'high', 'switching models restores the saved effort after restart');
  pick(neon);
  pick({ ...astra, reasoningEfforts: ['low', 'medium'] });
  assert.equal(current().codexReasoningEffort, 'medium', 'restored effort respects the live menu');
  useOrionStore.setState(before);
}

// 9. Chat dispatch steerable providers stay in lockstep with providerFollowUpSupport.
{
  const catalogSteerable = Object.entries(providerFollowUpSupport)
    .filter(([, support]) => support.steer)
    .map(([providerId]) => providerId)
    .sort();
  assert.deepEqual([...STEERABLE_DISPATCH_PROVIDERS].sort(), catalogSteerable);
  assert.equal(modelSupportsSteer('antigravity:gemini-4-neon'), true);
  assert.equal(modelSupportsSteer('claude:claude-opus-5-5'), true);
  assert.equal(modelSupportsSteer('codex:gpt-5.4'), true);
  assert.equal(modelSupportsSteer('fx:default'), true);
  assert.equal(modelSupportsSteer('grok:grok-4'), false);
  assert.equal(modelSupportsSteer('unknown:model'), false);
  assert.equal(providerSupportsSteer('antigravity'), true);
  assert.equal(providerSupportsSteer('grok'), false);
}

console.log('mid-turn model picker tests passed');
