import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { agentProviders, fallbackAgentModels, findAgentModel } from '../src/agentCatalog';
import { ModelPickerPopover } from '../src/app/ModelPickerPopover';
import {
  activeCodexGoalRunId,
  MID_TURN_PICKER_HINT,
  resolveActiveRunModelId,
  resolveActiveRunSteerSupport,
  validateBtwSessionContext,
} from '../src/app/modelPrefs';
import { adoptRemoteSettings, remoteSettingsOf, remoteTurnSettingsToSend } from '../src/app/remoteThreads';
import { useOrionStore, type Thread } from '../src/store';
import { summarizeThreadMessages } from '../src/thread-shell.js';

const findModel = (id: string) => findAgentModel(fallbackAgentModels, id);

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

// Orion orchestrated thread stays queue-only (steer === false) even when its
// resolved main driver (Claude) supports steering!
assert.equal(
  resolveActiveRunSteerSupport({
    trackedRun: {
      modelId: 'claude:claude-opus-5-5',
      dispatchModelId: 'orion:orchestrator',
      steerSupported: false,
    },
    threadModelId: 'claude:claude-opus-5-5',
    findModel,
  }),
  false,
  'Orion orchestrated runs stay queue-only even when resolved driver supports steering'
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

  useOrionStore.setState({ threads: prevThreads, transcripts: prevTranscripts });
}

// 6. App.tsx source wiring invariants for all review fixes.
const appSource = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
assert.match(
  appSource,
  /className="model-trigger"[\s\S]{0,450}disabled=\{isNativeSubagentThread \|\| selectedTerminalRunning\}[\s\S]{0,300}MID_TURN_PICKER_HINT/,
  'model picker trigger is unlocked mid-turn (except native subagent / running CLI terminal) and carries tooltip'
);
assert.match(
  appSource,
  /<ModelPickerPopover[\s\S]{0,500}hint=\{composerIsSending \? MID_TURN_PICKER_HINT : undefined\}/,
  'model picker popover displays the mid-turn hint'
);
assert.match(
  appSource,
  /fresh\.modelId === claudeCodeCliModelId &&[\s\S]{0,120}fresh\.status === 'running'[\s\S]{0,160}Wait for the running Claude Code terminal turn to finish/,
  'switching out of a running Claude Code CLI terminal is guarded in onSelect'
);
assert.match(
  appSource,
  /className=\{`model-cli-overlay[\s\S]{0,1800}disabled=\{claudeCodeCliModel\.available === false \|\| composerIsSending \|\| isNativeSubagentThread\}/,
  'Claude Code CLI terminal overlay remains disabled while a turn is running or on native subagents'
);
assert.match(
  appSource,
  /className="codex-settings-trigger"[\s\S]{0,300}disabled=\{isNativeSubagentThread\}[\s\S]{0,250}MID_TURN_PICKER_HINT/,
  'reasoning-effort trigger is unlocked mid-turn and carries the next-turn tooltip'
);
assert.match(
  appSource,
  /className="codex-settings-hint" role="note">\s*\{MID_TURN_PICKER_HINT\}/,
  'reasoning-effort popover displays the mid-turn hint'
);
assert.doesNotMatch(
  appSource,
  /Stop the run before switching models/,
  '/model slash command is unlocked while a turn is running'
);
assert.ok(
  appSource.indexOf("if (!isTerminalThread && /^\\/model$/i.test(promptText))") <
    appSource.indexOf('if (selectedThread.remote) {'),
  '/model and /btw are handled before the remote-thread dispatch branch'
);
assert.match(
  appSource,
  /const activeModelIdOf = \(thread: Thread\) =>[\s\S]{0,450}resolveActiveRunModelId/,
  'stop_subagent matches and describes running children by their active run model'
);
assert.match(
  appSource,
  /const liveGoalRunId = activeCodexGoalRunId\(/,
  'Codex goal pause/clear binds only to the active run that owns the goal'
);
assert.match(
  appSource,
  /className="access-select"[\s\S]{0,200}disabled=\{accessModeLocked\}/,
  'Access controls lock on both local and remote running turns and native subagents'
);
assert.match(
  appSource,
  /composerMenuSection === 'access' && !accessModeLocked/,
  'compact Access menu panel enforces run and subagent locks'
);

console.log('mid-turn model picker tests passed');
