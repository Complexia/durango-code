import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { agentProviders, fallbackAgentModels, type AgentModel } from '../src/agentCatalog';
import { extractActivityFilePath } from '../src/app/activity';
import { CodeEditorPane } from '../src/app/CodeEditorPane';
import { scoreCommandAction } from '../src/app/CommandPalette';
import {
  ConfirmModal,
  confirmDialogThreeWay,
  useConfirmDialog,
} from '../src/app/ConfirmDialog';
import {
  buildDirtyFilesPromptOptions,
  guardDirtyFilesClose,
} from '../src/app/dirtyFileGuard';
import {
  agentShortcutFor,
  formatPlatformShortcutBadge,
  formatShortcut,
  isImeComposingEvent,
  isPrimaryMod,
  nextWaitingThread,
  shouldCloseSettingsOnEscape,
} from '../src/app/keyboardShortcuts';
import {
  cycleProviderId,
  filterAndOrderPickerModels,
  findModelForShortcutDigit,
  findNextEnabledIndex,
} from '../src/app/modelPickerFilter';
import { ModelPickerPopover } from '../src/app/ModelPickerPopover';
import {
  computeExpandedWindowStartId,
  extractTurnOutline,
  findTranscriptMatches,
  formatThreadAsMarkdown,
  sanitizeExportFilename,
} from '../src/app/transcriptSearch';
import {
  formatFileMentionToken,
  rankWorkspaceFiles,
  type WorkspaceFileEntry,
} from '../src/app/workspaceFiles';
import { useOrionStore, type AgentActivity, type Message } from '../src/store';

// 1. IME guard & platform shortcut formatting
{
  assert.equal(isImeComposingEvent({ nativeEvent: { isComposing: true }, keyCode: 13 }), true);
  assert.equal(isImeComposingEvent({ isComposing: true, keyCode: 13 }), true);
  assert.equal(isImeComposingEvent({ nativeEvent: { isComposing: false }, keyCode: 229 }), true);
  assert.equal(isImeComposingEvent({ nativeEvent: { isComposing: false }, keyCode: 13 }), false);

  assert.equal(formatShortcut('K', { mac: true }), '⌘K');
  assert.equal(formatShortcut('K', { mac: false }), 'Ctrl+K');
  assert.equal(formatShortcut('⏎', { mac: true }), '⌘⏎');
  assert.equal(formatShortcut('⏎', { mac: false }), 'Ctrl+⏎');
  assert.equal(formatPlatformShortcutBadge('⌘3', true), '⌘3');
  assert.equal(formatPlatformShortcutBadge('⌘3', false), 'Ctrl+3');

  assert.equal(isPrimaryMod({ metaKey: true, ctrlKey: false }, true), true);
  assert.equal(isPrimaryMod({ metaKey: false, ctrlKey: true }, true), false);
  assert.equal(isPrimaryMod({ metaKey: false, ctrlKey: true }, false), true);
  assert.equal(isPrimaryMod({ metaKey: true, ctrlKey: false }, false), false);
  assert.equal(isPrimaryMod({ metaKey: true, ctrlKey: false, altKey: true }, true), false);

  assert.equal(
    shouldCloseSettingsOnEscape({
      settingsOpen: true,
      commandPaletteOpen: false,
      defaultPrevented: false,
      isComposing: false,
      nestedOverlayOpen: false,
    }),
    true
  );
  assert.equal(
    shouldCloseSettingsOnEscape({
      settingsOpen: true,
      commandPaletteOpen: false,
      defaultPrevented: false,
      isComposing: false,
      nestedOverlayOpen: true,
    }),
    false,
    'Escape must not close Settings when a nested modal/popover is open'
  );
  assert.equal(
    shouldCloseSettingsOnEscape({
      settingsOpen: true,
      commandPaletteOpen: true,
      defaultPrevented: false,
      isComposing: false,
      nestedOverlayOpen: false,
    }),
    false
  );
}

// 1b. Agent shortcuts: which key does what, and which waiting thread comes next.
{
  const press = (key: string, extra: Record<string, unknown> = {}) =>
    agentShortcutFor({ key, metaKey: true, ctrlKey: false, target: null, ...extra }, true);
  assert.equal(press('n'), 'new-thread');
  assert.equal(press('j'), 'next-waiting');
  assert.equal(press('.'), 'stop');
  assert.equal(press('A', { shiftKey: true }), 'allow');
  assert.equal(press('D', { shiftKey: true }), 'deny');
  assert.equal(press('a'), null, 'select all stays with the composer');
  assert.equal(press('A', { shiftKey: true, repeat: true }), null, 'a held key answers nothing');
  assert.equal(press('j', { metaKey: false }), null);
  assert.equal(agentShortcutFor({ key: 'j', metaKey: false, ctrlKey: true, target: null }, false), 'next-waiting');

  const waiting = new Map([['late', 30], ['first', 10], ['middle', 20]]);
  assert.equal(nextWaitingThread(waiting, null), 'first');
  assert.equal(nextWaitingThread(waiting, 'not-waiting'), 'first');
  assert.equal(nextWaitingThread(waiting, 'first'), 'middle');
  assert.equal(nextWaitingThread(waiting, 'late'), 'first');
  assert.equal(nextWaitingThread(new Map([['only', 1]]), 'only'), null);
  assert.equal(nextWaitingThread(new Map(), 'x'), null);
}

// 2. Cross-provider model filter, ⌘1–⌘9 shortcut resolution, and provider rail cycling
{
  const models: AgentModel[] = [
    {
      id: 'codex:gpt-5.4',
      providerId: 'codex',
      providerLabel: 'Codex',
      label: 'GPT-5.4',
      slug: 'gpt-5.4',
      shortcut: '⌘1',
    },
    {
      id: 'codex:gpt-5.4-mini',
      providerId: 'codex',
      providerLabel: 'Codex',
      label: 'GPT-5.4 Mini',
      slug: 'gpt-5.4-mini',
      shortcut: '⌘2',
      available: false,
    },
    {
      id: 'claude:claude-sonnet-4-6',
      providerId: 'claude',
      providerLabel: 'Claude',
      label: 'Claude Sonnet 4.6',
      slug: 'claude-sonnet-4-6',
      shortcut: '⌘1',
    },
    {
      id: 'claude:claude-opus-4-6',
      providerId: 'claude',
      providerLabel: 'Claude',
      label: 'Claude Opus 4.6',
      slug: 'claude-opus-4-6',
      shortcut: '⌘2',
    },
  ];

  // Empty query narrows to activeProviderId.
  const codexOnly = filterAndOrderPickerModels(models, agentProviders, 'codex', '');
  assert.equal(codexOnly.crossProvider, false);
  assert.deepEqual(
    codexOnly.models.map((m) => m.id),
    ['codex:gpt-5.4', 'codex:gpt-5.4-mini']
  );

  // Non-empty query searches across all providers (typing "claude" while on Codex finds Claude models).
  const cross = filterAndOrderPickerModels(models, agentProviders, 'codex', 'claude');
  assert.equal(cross.crossProvider, true);
  assert.deepEqual(
    cross.models.map((m) => m.id),
    ['claude:claude-sonnet-4-6', 'claude:claude-opus-4-6']
  );

  // ⌘1–⌘9 resolution respects badged shortcuts in single-provider mode and visible order in cross-provider search.
  assert.equal(findModelForShortcutDigit(codexOnly.models, 2, false)?.id, 'codex:gpt-5.4-mini');
  assert.equal(findModelForShortcutDigit(cross.models, 1, true)?.id, 'claude:claude-sonnet-4-6');
  assert.equal(findModelForShortcutDigit(cross.models, 2, true)?.id, 'claude:claude-opus-4-6');
  assert.equal(findModelForShortcutDigit(cross.models, 9, true), null);

  // Arrow navigation skips unavailable models.
  assert.equal(
    findNextEnabledIndex(codexOnly.models, 0, 1, (m) => m.available === false),
    0
  );

  // Provider rail cycling wraps smoothly.
  assert.equal(cycleProviderId(agentProviders, agentProviders[0].id, -1), agentProviders.at(-1)?.id);
  assert.equal(cycleProviderId(agentProviders, agentProviders.at(-1)!.id, 1), agentProviders[0].id);

  // SSR render of cross-provider search shows provider group headers.
  const crossHtml = renderToStaticMarkup(
    <ModelPickerPopover
      providers={agentProviders}
      models={fallbackAgentModels}
      activeProviderId="codex"
      onActiveProviderChange={() => {}}
      search="claude"
      onSearchChange={() => {}}
      selectedModelId="codex:gpt-5.4"
      onSelect={() => {}}
    />
  );
  assert.match(crossHtml, /model-provider-group-header/);
  assert.match(crossHtml, /Claude/);
}

// 3. Dirty-file close guard (Save / Discard / Cancel) & 3-way ConfirmModal
{
  const savedPaths: string[] = [];
  const cleanDecision = await guardDirtyFilesClose({
    files: [{ path: '/repo/a.ts', isDirty: false }],
    saveFile: async (p) => {
      savedPaths.push(p);
      return true;
    },
    requestDecision: async () => {
      throw new Error('clean files should not prompt');
    },
  });
  assert.equal(cleanDecision, 'proceed');
  assert.deepEqual(savedPaths, []);

  // Cancel aborts without saving.
  const cancelDecision = await guardDirtyFilesClose({
    files: [{ path: '/repo/a.ts', isDirty: true }],
    saveFile: async (p) => {
      savedPaths.push(p);
      return true;
    },
    requestDecision: async () => 'cancel',
  });
  assert.equal(cancelDecision, 'cancel');
  assert.deepEqual(savedPaths, []);

  // Discard proceeds without saving.
  const discardDecision = await guardDirtyFilesClose({
    files: [{ path: '/repo/a.ts', isDirty: true }],
    saveFile: async (p) => {
      savedPaths.push(p);
      return true;
    },
    requestDecision: async () => 'secondary',
  });
  assert.equal(discardDecision, 'proceed');
  assert.deepEqual(savedPaths, []);

  // Save saves all dirty files and proceeds; failed save aborts close.
  const saveOkDecision = await guardDirtyFilesClose({
    files: [
      { path: '/repo/a.ts', isDirty: true },
      { path: '/repo/b.ts', isDirty: false },
      { path: '/repo/c.ts', isDirty: true },
    ],
    saveFile: async (p) => {
      savedPaths.push(p);
      return true;
    },
    requestDecision: async () => 'confirm',
  });
  assert.equal(saveOkDecision, 'proceed');
  assert.deepEqual(savedPaths, ['/repo/a.ts', '/repo/c.ts']);

  const saveFailDecision = await guardDirtyFilesClose({
    files: [{ path: '/repo/fail.ts', isDirty: true }],
    saveFile: async () => false,
    requestDecision: async () => 'confirm',
  });
  assert.equal(saveFailDecision, 'cancel');

  // 3-way imperative dialog settles secondary outcome cleanly.
  const threeWayPromise = confirmDialogThreeWay(
    buildDirtyFilesPromptOptions([{ path: '/repo/app.tsx', isDirty: true }])
  );
  useConfirmDialog.getState().settle(false, false, 'secondary');
  assert.equal(await threeWayPromise, 'secondary');

  const modalHtml = renderToStaticMarkup(
    <ConfirmModal
      {...buildDirtyFilesPromptOptions([{ path: '/repo/app.tsx', isDirty: true }])}
      onCancel={() => {}}
      onSecondary={() => {}}
      onConfirm={() => {}}
    />
  );
  assert.match(modalHtml, />Save<\/button>/);
  assert.match(modalHtml, />Discard<\/button>/);
  assert.match(modalHtml, />Cancel<\/button>/);
}

// 4. Transcript search, window auto-expansion, turn outline, and Markdown export
{
  const messages: Message[] = [
    { id: 'm1', role: 'user', content: 'Fix the login bug in auth.ts', ts: '2026-01-01T00:00:00Z' },
    {
      id: 'm2',
      role: 'agent',
      kind: 'agent-run',
      content: 'Updated token refresh logic in auth.ts.',
      ts: '2026-01-01T00:01:00Z',
      activities: [
        {
          id: 'a1',
          type: 'tool',
          kind: 'edit',
          title: 'Tool - Edit',
          detail: 'src/auth.ts',
          ts: '2026-01-01T00:00:30Z',
        },
      ],
    },
    { id: 'm3', role: 'user', content: 'Now add unit tests for auth', ts: '2026-01-01T00:02:00Z' },
    { id: 'm4', role: 'agent', content: 'All unit tests pass.', ts: '2026-01-01T00:03:00Z' },
  ];

  const found = findTranscriptMatches(messages, 'auth');
  assert.equal(found.matches.length, 3);
  assert.deepEqual(
    found.matches.map((m) => m.messageId),
    ['m1', 'm2', 'm3']
  );
  assert.ok(found.totalOccurrences >= 4);
  assert.equal(findTranscriptMatches(messages, 'src/auth').matches[0].activityId, 'a1');
  assert.equal(findTranscriptMatches(messages.slice(1), 'src/auth').matches[0].messageIndex, 0);

  // Expanding windowStartId when matched turn lies before currentWindowStart.
  assert.equal(computeExpandedWindowStartId(messages, 2, 0), 'm1');
  assert.equal(computeExpandedWindowStartId(messages, 2, 2), null);
  assert.equal(computeExpandedWindowStartId(messages, 2, 3), null);

  // Turn outline lists only user prompts with turn numbers.
  const outline = extractTurnOutline(messages);
  assert.equal(outline.length, 2);
  assert.equal(outline[0].turnNumber, 1);
  assert.equal(outline[0].messageId, 'm1');
  assert.equal(outline[1].turnNumber, 2);
  assert.equal(outline[1].messageId, 'm3');

  // Markdown export includes title, metadata, and roles.
  const md = formatThreadAsMarkdown(
    { title: 'Fix Auth Flow', modelId: 'claude:claude-sonnet-4-6', messages },
    { projectName: 'Durango' }
  );
  assert.match(md, /^# Fix Auth Flow/);
  assert.match(md, /Project: Durango/);
  assert.match(md, /## User\n\nFix the login bug in auth\.ts/);
  assert.match(md, /## Assistant\n\nUpdated token refresh logic in auth\.ts\./);
  assert.equal(sanitizeExportFilename('Fix Auth Flow / v2!'), 'fix-auth-flow-v2.md');
}

// 5. Workspace file fuzzy ranking, @file token formatting, activity file path extraction & command scoring
{
  const files: WorkspaceFileEntry[] = [
    { name: 'App.tsx', relativePath: 'src/App.tsx', fullPath: '/repo/src/App.tsx' },
    { name: 'Composer.tsx', relativePath: 'src/app/Composer.tsx', fullPath: '/repo/src/app/Composer.tsx' },
    { name: 'CommandPalette.tsx', relativePath: 'src/app/CommandPalette.tsx', fullPath: '/repo/src/app/CommandPalette.tsx' },
    { name: 'README.md', relativePath: 'README.md', fullPath: '/repo/README.md' },
  ];

  const ranked = rankWorkspaceFiles(files, 'cmp', 10);
  assert.ok(ranked.length >= 2);
  assert.ok(ranked.some((f) => f.name === 'Composer.tsx'));
  assert.ok(ranked.some((f) => f.name === 'CommandPalette.tsx'));

  const exact = rankWorkspaceFiles(files, 'Composer.tsx', 10);
  assert.equal(exact[0]?.relativePath, 'src/app/Composer.tsx');

  assert.equal(formatFileMentionToken('src/app/Composer.tsx'), '@src/app/Composer.tsx');
  assert.equal(formatFileMentionToken('docs/my notes.md'), '@"docs/my notes.md"');

  const diffActivity: AgentActivity = {
    id: 'act-1',
    type: 'tool',
    kind: 'edit',
    title: 'Tool - Edit',
    ts: '2026-01-01T00:00:00Z',
    diff: { path: 'src/app/Composer.tsx', additions: 3, deletions: 1, patch: '+hello' },
  };
  assert.equal(extractActivityFilePath(diffActivity), 'src/app/Composer.tsx');

  const readActivity: AgentActivity = {
    id: 'act-2',
    type: 'tool',
    kind: 'read',
    title: 'Tool - Read',
    detail: 'src/App.tsx',
    ts: '2026-01-01T00:00:00Z',
  };
  assert.equal(extractActivityFilePath(readActivity), 'src/App.tsx');

  assert.ok(
    scoreCommandAction(
      { label: 'Toggle Sidebar', keywords: 'panel navigation' },
      ['sidebar'],
      'sidebar'
    ) > 0
  );
  assert.equal(
    scoreCommandAction(
      { label: 'Toggle Sidebar', keywords: 'panel navigation' },
      ['zzzzz'],
      'zzzzz'
    ),
    0
  );
}

// 6. CodeEditorPane renders cleanly on initial mount
{
  useOrionStore.getState().closeAllFiles();
  const emptyHtml = renderToStaticMarkup(<CodeEditorPane />);
  assert.match(emptyHtml, /Open a file from the explorer/);
}

console.log('✓ test-ux-nav-chat-code passed');
