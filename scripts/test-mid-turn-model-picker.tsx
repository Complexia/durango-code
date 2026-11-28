import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { agentProviders, fallbackAgentModels } from '../src/agentCatalog';
import { ModelPickerPopover } from '../src/app/ModelPickerPopover';
import { MID_TURN_PICKER_HINT, resolveActiveRunModelId } from '../src/app/modelPrefs';
import { adoptRemoteSettings, remoteSettingsOf, remoteTurnSettingsToSend } from '../src/app/remoteThreads';
import { useOrionStore, type Thread } from '../src/store';
import { summarizeThreadMessages } from '../src/thread-shell.js';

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

// 2. Active-run model resolution stays pinned to the running turn even after
//    the user switches thread.modelId to another model/provider mid-turn.
assert.equal(
  resolveActiveRunModelId({
    trackedRunModelId: 'claude:claude-opus-5-5',
    threadModelId: 'antigravity:gemini-3-flash',
  }),
  'claude:claude-opus-5-5',
  'local active run keeps its started model id for steering and error attribution'
);
assert.equal(
  resolveActiveRunModelId({
    remoteHostModelId: 'codex:gpt-5.4',
    remoteRunning: true,
    threadModelId: 'antigravity:gemini-3-flash',
  }),
  'codex:gpt-5.4',
  'remote active run keeps the host model id while running'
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

// 3. Updating model and reasoning effort mid-turn in the store leaves the
//    active run status and streaming transcript intact.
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
  useOrionStore.setState({
    threads: [...prevThreads, runningThread],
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

  useOrionStore.setState({ threads: prevThreads, transcripts: prevTranscripts });
}

// 4. Remote threads preserve local mid-turn model/effort overrides across syncs
//    and transmit them on the next turn.
{
  const hostSettings = remoteSettingsOf({
    modelId: 'antigravity:gemini-3-flash',
    antigravityReasoningEffort: 'low',
    accessMode: 'full-access',
  });
  const mirror: Thread = {
    id: 'remote-mid-turn',
    projectId: 'proj-1',
    title: 'Remote run',
    status: 'running',
    modelId: 'antigravity:gemini-3-pro',
    antigravityReasoningEffort: 'high',
    accessMode: 'full-access',
    createdAt: '2026-11-28T00:00:00.000Z',
    summary: summarizeThreadMessages([]),
    remote: {
      machineId: 'm1',
      machineName: 'Mac',
      threadId: 'host-t1',
      hostSettings,
    },
  };
  const adopted = adoptRemoteSettings(mirror, hostSettings);
  assert.deepEqual(adopted.patch, {}, 'sync while running does not clobber local mid-turn model/effort changes');
  const toSend = remoteTurnSettingsToSend(mirror, 'antigravity');
  assert.equal(toSend.modelId, 'antigravity:gemini-3-pro', 'next remote turn sends updated modelId');
  assert.equal(toSend.reasoningEffort, 'high', 'next remote turn sends updated reasoningEffort');
}

// 5. App.tsx wires the unlocked triggers, tooltips, popover hints, CLI guard, and /model command.
const appSource = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
assert.match(
  appSource,
  /className="model-trigger"[\s\S]{0,400}disabled=\{isNativeSubagentThread\}[\s\S]{0,160}title=\{composerIsSending \? MID_TURN_PICKER_HINT : undefined\}/,
  'model picker trigger is unlocked mid-turn and carries the next-turn tooltip'
);
assert.match(
  appSource,
  /<ModelPickerPopover[\s\S]{0,500}hint=\{composerIsSending \? MID_TURN_PICKER_HINT : undefined\}/,
  'model picker popover displays the mid-turn hint'
);
assert.match(
  appSource,
  /className=\{`model-cli-overlay[\s\S]{0,800}disabled=\{claudeCodeCliModel\.available === false \|\| composerIsSending\}/,
  'Claude Code CLI terminal overlay remains disabled while a turn is running'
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

console.log('mid-turn model picker tests passed');
