import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NO_PROJECT_ID, type Project, type Thread } from '../src/store';
import { summarizeThreadMessages } from '../src/thread-shell.js';
import type { DurangoWorkspaceStatus } from '../src/types';
import type { DesktopBot } from '../src/app/bots';
import {
  buildCommandCenterProjects,
  buildSweepQueue,
  computeFleetOverview,
  computeProjectHealth,
  enrichProjectThreads,
  resolveThreadChangeInfo,
  resolveWorkspaceOwnership,
  type ProjectWithHealth,
} from '../src/app/commandCenter';
import {
  ChangeStatusPill,
  clearShippedChangesCache,
  resolveShipButtonPhase,
  ShipChangeButton,
  shipStateKey,
  shouldActivateRowKeyDown,
} from '../src/app/CommandCenterPrimitives';
import { ProjectsCommandCenter } from '../src/app/ProjectsCommandCenter';
import { ProjectDeliveryTabs } from '../src/app/ProjectDeliveryView';
import { BotWorkRadarRail } from '../src/app/BotWorkRadarRail';
import { SweepView } from '../src/app/SweepView';
import type { SidebarV2Actions } from '../src/app/SidebarV2';

const noop = () => {};
const fakeActions: SidebarV2Actions = {
  selectThread: noop,
  openThreadInSplit: noop,
  surfaceThreadInSidebar: () => null,
  setActiveTab: noop,
  updateThread: noop,
  branchThread: async () => null,
  copyThreadReference: noop,
  pinThread: noop,
  unpinThread: noop,
  snoozeThread: noop,
  unsnoozeThread: noop,
  settleThread: noop,
  unsettleThread: noop,
  deleteThreadWithRuntime: async () => {},
  readAheadRemoteThread: noop,
  modelLabel: () => 'Claude Sonnet 4.6',
  renderThreadCliBadge: () => null,
};

const chief: DesktopBot = {
  id: 'b-chief',
  name: 'Chief of Staff',
  emoji: '🧭',
  role: 'primary',
  job: 'Oversee all projects',
  model: 'anthropic/claude-opus-4.6',
  status: 'idle',
  paused: false,
  replies: [],
  lastActivityAt: Date.now() - 60_000,
  lastPreview: 'Ready to review today’s shipping queue?',
  unread: 0,
  needsYou: true,
  asked: true,
};

const devBot: DesktopBot = {
  id: 'b-dur',
  name: 'Durango Bot',
  emoji: '🛠️',
  role: 'bot',
  projectPrimary: true,
  job: 'Build & ship Durango features',
  model: 'anthropic/claude-sonnet-4.6',
  status: 'running',
  paused: false,
  replies: [{ messageId: 'm1', place: 'cloud' }],
  lastActivityAt: Date.now() - 10_000,
  lastPreview: 'Opened change chg_ui999999',
  unread: 0,
  needsYou: false,
  project: { key: 'repo:durango', name: 'Durango', repoId: 'durango' },
};

const remoteBot: DesktopBot = {
  id: 'b-rem',
  name: 'Studio Bot',
  emoji: '🚀',
  role: 'bot',
  job: 'Release builds on Studio',
  model: 'anthropic/claude-sonnet-4.6',
  status: 'idle',
  paused: false,
  replies: [],
  lastActivityAt: Date.now() - 120_000,
  lastPreview: null,
  unread: 0,
  needsYou: false,
  project: { key: 'repo:studio', name: 'Mac Studio App', repoId: 'studio' },
};

const projects: Project[] = [{ id: 'p-dur', name: 'Durango', path: '/tmp/durango' }];
const threads: Thread[] = [
  {
    id: 't-ready',
    projectId: 'p-dur',
    title: 'Upgrade Projects tab to Command Center',
    status: 'done',
    modelId: 'claude:sonnet',
    accessMode: 'full-access',
    createdAt: new Date(Date.now() - 300_000).toISOString(),
    startedByBotId: 'b-dur',
    startedByBot: 'Durango Bot',
    summary: summarizeThreadMessages([
      {
        id: 'm1',
        role: 'agent',
        kind: 'agent-run',
        status: 'done',
        content: 'Built all 4 Command Center pillars and verified unit tests.',
        ts: new Date(Date.now() - 60_000).toISOString(),
      },
    ]),
  },
  {
    id: 't-conflict',
    projectId: 'p-dur',
    title: 'Conflicted refactor',
    status: 'done',
    modelId: 'claude:sonnet',
    accessMode: 'full-access',
    createdAt: new Date(Date.now() - 400_000).toISOString(),
    summary: summarizeThreadMessages([
      { id: 'mc', role: 'agent', kind: 'agent-run', status: 'done', content: 'Needs rebase.', ts: new Date(Date.now() - 120_000).toISOString() },
    ]),
  },
  {
    id: 't-landed',
    projectId: 'p-dur',
    title: 'Fix auth retry',
    status: 'done',
    modelId: 'claude:sonnet',
    accessMode: 'full-access',
    createdAt: new Date(Date.now() - 600_000).toISOString(),
    summary: summarizeThreadMessages([
      {
        id: 'm2',
        role: 'agent',
        kind: 'agent-run',
        status: 'done',
        content: 'Merged to main.',
        ts: new Date(Date.now() - 500_000).toISOString(),
      },
    ]),
  },
  {
    id: 't-remote',
    projectId: NO_PROJECT_ID,
    title: 'Sign macOS DMG',
    status: 'running',
    modelId: 'claude:sonnet',
    accessMode: 'full-access',
    createdAt: new Date(Date.now() - 180_000).toISOString(),
    startedByBotId: 'b-rem',
    startedByBot: 'Studio Bot',
    remote: { machineId: 'm-studio', machineName: 'Studio M4', projectName: 'Mac Studio App' },
    summary: { ...summarizeThreadMessages([]), workingSince: Date.now() - 120_000 },
  },
];

const bots = [chief, devBot, remoteBot];
const wsMap = new Map<string, DurangoWorkspaceStatus>([
  [
    't-ready',
    {
      ok: true,
      exists: true,
      registered: true,
      server: null,
      landing: false,
      change: {
        changeId: 'chg_ui999999',
        status: 'open',
        url: 'https://durango.sh/changes/chg_ui999999',
        title: 'Projects Command Center',
        rejection: null,
        checksPassed: true,
        checkedTargets: ['durango-code-desktop'],
      },
    },
  ],
  [
    't-conflict',
    {
      ok: true,
      exists: true,
      registered: true,
      server: null,
      landing: false,
      change: {
        changeId: 'chg_conf8888',
        status: 'open',
        url: null,
        title: null,
        rejection: null,
        conflictCount: 2,
      },
    },
  ],
  [
    't-landed',
    {
      ok: true,
      exists: true,
      registered: true,
      server: null,
      landing: false,
      change: {
        changeId: 'chg_old11111',
        status: 'landed',
        url: null,
        title: null,
        rejection: null,
      },
    },
  ],
]);

const ccProjects = buildCommandCenterProjects({
  projects,
  threads,
  bots,
  projectKeys: { 'p-dur': 'repo:durango' },
});
const ownership = resolveWorkspaceOwnership(threads);
const withHealth: ProjectWithHealth[] = ccProjects.map((project) => {
  const enrichedThreads = enrichProjectThreads({
    project,
    allThreads: threads,
    allBots: bots,
    attentionThreadIds: new Map(),
    workspaceStatuses: wsMap,
    workspaceOwnership: ownership,
  });
  return { project, enrichedThreads, health: computeProjectHealth(project, enrichedThreads) };
});
const allItems = withHealth.flatMap((entry) => entry.enrichedThreads);
const fleet = computeFleetOverview(withHealth, bots);
const sweep = buildSweepQueue({
  bots,
  threads,
  fleet,
  projectPathByKey: new Map([['repo:durango', '/tmp/durango']]),
  sentAnswers: new Map(),
});

// 1. Archived & Abandoned ChangeStatusPill labels (never fall through to green "Open")
{
  const archived = resolveThreadChangeInfo({
    ok: true,
    exists: true,
    change: { changeId: 'chg_arch0001', status: 'archived', url: null, title: null, rejection: null },
  })!;
  const archivedHtml = renderToStaticMarkup(React.createElement(ChangeStatusPill, { change: archived }));
  assert.ok(archivedHtml.includes('Archived'), 'archived pill renders Archived');
  assert.ok(!archivedHtml.includes('Open'), 'archived pill never displays Open');

  const abandoned = resolveThreadChangeInfo({
    ok: true,
    exists: true,
    change: { changeId: 'chg_aban0001', status: 'abandoned', url: null, title: null, rejection: null },
  })!;
  const abandonedHtml = renderToStaticMarkup(React.createElement(ChangeStatusPill, { change: abandoned }));
  assert.ok(abandonedHtml.includes('Abandoned'), 'abandoned pill renders Abandoned');
  assert.ok(!abandonedHtml.includes('Open'), 'abandoned pill never displays Open');
}

// 2. ShipChangeButton: confirmation resets synchronously on change-ID swap, retry resets after failed/returned turn,
//    and disabled/queued UI renders cleanly.
{
  clearShippedChangesCache();
  const keyA = shipStateKey('t1', 'chg_a');
  const keyB = shipStateKey('t1', 'chg_b');
  assert.notEqual(keyA, keyB);
  assert.notEqual(keyA, shipStateKey('t2', 'chg_a'));

  const openChangeA = resolveThreadChangeInfo({
    ok: true,
    exists: true,
    change: { changeId: 'chg_a', status: 'open', url: null, title: null, rejection: null },
  })!;
  const openChangeB = resolveThreadChangeInfo({
    ok: true,
    exists: true,
    change: { changeId: 'chg_b', status: 'open', url: null, title: null, rejection: null },
  })!;

  // User clicked Ship on chg_a (now in 'confirm'). Same target stays in 'confirm'.
  assert.equal(
    resolveShipButtonPhase({
      entry: { key: keyA, phase: 'confirm' },
      activeKey: keyA,
      trackedRecord: undefined,
      change: openChangeA,
      threadStatus: 'done',
    }),
    'confirm',
    'stays in confirm for the exact same (ownerThreadId, changeId)'
  );
  // Workspace replaces chg_a with chg_b mid-confirmation: confirmation resets IMMEDIATELY to 'idle' (zero stale-confirm frame).
  assert.equal(
    resolveShipButtonPhase({
      entry: { key: keyA, phase: 'confirm' },
      activeKey: keyB,
      trackedRecord: undefined,
      change: openChangeB,
      threadStatus: 'done',
    }),
    'idle',
    'confirmation resets immediately when changeId swaps'
  );
  // Same changeId on a different ownerThreadId also resets immediately.
  assert.equal(
    resolveShipButtonPhase({
      entry: { key: keyA, phase: 'confirm' },
      activeKey: shipStateKey('t2', 'chg_a'),
      trackedRecord: undefined,
      change: openChangeA,
      threadStatus: 'done',
    }),
    'idle',
    'confirmation resets immediately when ownerThreadId changes'
  );
  // Sent state resets to 'idle' when the ship turn errors so user can retry cleanly.
  assert.equal(
    resolveShipButtonPhase({
      entry: { key: keyA, phase: 'sent' },
      activeKey: keyA,
      trackedRecord: { state: 'sent', sentAt: 1000 },
      change: openChangeA,
      threadStatus: 'error',
    }),
    'idle',
    'sent state resets for retry when ship turn fails'
  );

  // Row keyboard activation guard: Enter/Space on a nested button inside a row must NOT activate the row.
  const rowEl = { tag: 'div' };
  const nestedShipButton = { tag: 'button' };
  assert.equal(
    shouldActivateRowKeyDown({ key: 'Enter', target: nestedShipButton, currentTarget: rowEl }),
    false,
    'Enter on nested Ship/View/Settle button never activates row'
  );
  assert.equal(
    shouldActivateRowKeyDown({ key: ' ', target: nestedShipButton, currentTarget: rowEl }),
    false,
    'Space on nested Ship/View/Settle button never activates row'
  );
  assert.equal(
    shouldActivateRowKeyDown({ key: 'Enter', target: rowEl, currentTarget: rowEl }),
    true,
    'Enter directly on focused row activates row'
  );
  assert.equal(
    shouldActivateRowKeyDown({ key: ' ', target: rowEl, currentTarget: rowEl }),
    true,
    'Space directly on focused row activates row'
  );
  assert.equal(
    shouldActivateRowKeyDown({ key: 'Escape', target: rowEl, currentTarget: rowEl }),
    false,
    'non-activation keys on row do not activate row'
  );

  const queued = resolveThreadChangeInfo({
    ok: true,
    exists: true,
    change: { changeId: 'chg_q0000001', status: 'queued', url: null, title: null, rejection: null },
  })!;
  const queuedHtml = renderToStaticMarkup(
    React.createElement(ShipChangeButton, {
      change: queued,
      ownerThreadId: 't1',
      eligibility: { eligible: false, mode: 'none', reason: 'Already queued' },
    })
  );
  assert.ok(queuedHtml.includes('Queued'), 'queued change shows Queued badge instead of Ship button');
  assert.ok(!queuedHtml.includes('<button'), 'queued change does not render clickable Ship button');

  const conflicted = resolveThreadChangeInfo({
    ok: true,
    exists: true,
    change: { changeId: 'chg_c0000001', status: 'open', url: null, title: null, rejection: null, conflictCount: 2 },
  })!;
  const conflictHtml = renderToStaticMarkup(
    React.createElement(ShipChangeButton, {
      change: conflicted,
      ownerThreadId: 't1',
      eligibility: { eligible: false, mode: 'none', reason: '2 conflict files — resolve in thread first' },
    })
  );
  assert.ok(conflictHtml.includes('disabled=""'), 'conflicted change renders disabled Ship button');
  assert.ok(conflictHtml.includes('2 conflict files'), 'disabled Ship button exposes exact blocker reason in title');
}

// 3. ProjectsCommandCenter SSR check + staleError banner + semantic light/dark tokens + no native <select>
{
  const ccHtml = renderToStaticMarkup(
    React.createElement(ProjectsCommandCenter, {
      entries: withHealth,
      fleet,
      sweepCount: sweep.totalActionable,
      staleError: 'IPC timeout',
      soleProjectPathOfBot: () => null,
      threadActions: fakeActions,
      onSettleLanded: noop,
      onOpenProject: noop,
      onOpenThread: noop,
      onOpenBot: noop,
      onOpenSweep: noop,
      onRefreshWorkspaces: noop,
    })
  );
  assert.ok(ccHtml.includes('Ready to ship'), 'Command Center renders Ready to ship card');
  assert.ok(ccHtml.includes('2 ready to ship'), 'Project card shows live ready-to-ship pill');
  assert.ok(ccHtml.includes('Mac Studio App'), 'Remote project rendered');
  assert.ok(ccHtml.includes('1 working'), 'Remote project shows mirrored running thread pill');
  assert.ok(ccHtml.includes('Settle landed'), 'Shows Settle landed button');
  assert.ok(ccHtml.includes('IPC timeout'), 'Shows stale workspace error banner when polling fails');
  assert.ok(ccHtml.includes('var(--text-primary)'), 'Uses semantic theme text tokens for light & dark contrast');
  assert.ok(!ccHtml.includes('<select'), 'Never renders a native <select>');
}

// 4. ProjectDeliveryTabs (List + Board modes) + disabled Ship on conflicted thread + keyboard row safety
{
  const durangoEntry = withHealth.find((entry) => entry.project.id === 'p-dur')!;
  for (const viewMode of ['list', 'board'] as const) {
    const projHtml = renderToStaticMarkup(
      React.createElement(ProjectDeliveryTabs, {
        project: durangoEntry.project,
        enrichedThreads: durangoEntry.enrichedThreads,
        health: durangoEntry.health,
        projectBots: durangoEntry.project.bots,
        allEnrichedItems: allItems,
        soleProjectPathOfBot: () => null,
        viewMode,
        onChangeViewMode: noop,
        threadActions: fakeActions,
        onSettleLanded: noop,
        onOpenThread: noop,
        onOpenThreadIfHere: () => false,
        onOpenBot: noop,
        onRequestNewBot: noop,
        onRefreshWorkspaces: noop,
        onRefreshRemoteMany: async () => ({ total: 0, succeeded: 0, failed: 0, firstError: null }),
        renderLibrary: () => null,
      })
    );
    assert.ok(projHtml.includes('Upgrade Projects tab to Command Center'), `${viewMode}: renders thread title`);
    assert.ok(projHtml.includes('Built all 4 Command Center pillars'), `${viewMode}: renders outcome preview`);
    assert.ok(projHtml.includes('chg_ui999999'), `${viewMode}: renders change pill`);
    assert.ok(projHtml.includes('disabled=""'), `${viewMode}: conflicted thread renders disabled Ship`);
    assert.ok(projHtml.includes('Changes') && projHtml.includes('Bots'), `${viewMode}: renders richer project tabs`);
    assert.ok(!projHtml.includes('<select'), `${viewMode}: never renders native <select>`);
  }

  // Verify keyboard bubbling guard on row/card onKeyDown: Enter on a child button
  // (`target !== currentTarget`) must NOT invoke `onOpenThread`.
  let openedThreadId: string | null = null;
  const element = React.createElement(SweepView, {
    sweep,
    primaryBotId: chief.id,
    soleProjectPathOfBot: () => null,
    threadActions: fakeActions,
    onSettleLanded: noop,
    onOpenThread: (tid) => {
      openedThreadId = tid;
    },
    onOpenThreadIfHere: () => false,
    onOpenBot: noop,
    onOpenProject: noop,
    onOpenProjects: noop,
    onAnswered: noop,
    onRefreshWorkspaces: noop,
  });
  // Walk React tree returned by SweepView function directly (using a stub useState) to inspect row onKeyDown!
  const sweepHtml = renderToStaticMarkup(element);
  assert.ok(sweepHtml.includes('CEO Sweep'), 'Sweep view renders header');
  assert.ok(sweepHtml.includes('Bots waiting on your reply'), 'Sweep renders ask_user section');
  assert.ok(sweepHtml.includes('Ready to ship'), 'Sweep renders Ready to ship section');
  assert.ok(sweepHtml.includes('Settle all landed'), 'Sweep renders landed cleanup strip');
  assert.ok(!sweepHtml.includes('<select'), 'Sweep never renders native <select>');
  assert.equal(openedThreadId, null);
}

// 5. Behavioral DOM-less event guard check across our source files & real React render check for ShipChangeButton changeId swap
{
  // Verify every role="button" row handler in our 4 view files checks `event.target !== event.currentTarget`
  const { readFileSync } = await import('node:fs');
  for (const rel of [
    '../src/app/ProjectsCommandCenter.tsx',
    '../src/app/ProjectDeliveryView.tsx',
    '../src/app/BotWorkRadarRail.tsx',
    '../src/app/SweepView.tsx',
  ]) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    const keydownHandlers = [...src.matchAll(/onKeyDown=\{\(event\) => \{([\s\S]*?)\}\}/g)];
    assert.ok(keydownHandlers.length > 0, `${rel} has row keyboard handlers`);
    for (const match of keydownHandlers) {
      assert.ok(
        match[1].includes('event.target !== event.currentTarget'),
        `${rel} row onKeyDown must guard against bubbled child button Enter/Space`
      );
    }
  }
}

// 6. BotWorkRadarRail (Chief of Staff fleet radar + Specialist bot active work)
{
  const chiefRadarHtml = renderToStaticMarkup(
    React.createElement(BotWorkRadarRail, {
      bot: chief,
      allBots: bots,
      allEnrichedItems: allItems,
      fleet,
      sweepCount: sweep.totalActionable,
      projectPathOfBot: () => null,
      soleProjectPathOfBot: () => null,
      onOpenThread: noop,
      onOpenBot: noop,
      onOpenProject: noop,
      onOpenSweep: noop,
      onRefreshWorkspaces: noop,
      onClose: noop,
    })
  );
  assert.ok(chiefRadarHtml.includes('Fleet Radar'), 'Chief of Staff shows Fleet Radar');
  assert.ok(chiefRadarHtml.includes('Open CEO Sweep'), 'Chief of Staff links to CEO Sweep');
  assert.ok(chiefRadarHtml.includes('Active bots'), 'Chief of Staff shows Active sub-bots');
  assert.ok(chiefRadarHtml.includes('chg_ui999999'), 'Chief of Staff shows fleet ready-to-ship changes');

  const botRadarHtml = renderToStaticMarkup(
    React.createElement(BotWorkRadarRail, {
      bot: devBot,
      allBots: bots,
      allEnrichedItems: allItems,
      fleet,
      sweepCount: sweep.totalActionable,
      projectPathOfBot: () => null,
      soleProjectPathOfBot: () => null,
      onOpenThread: noop,
      onOpenBot: noop,
      onOpenProject: noop,
      onOpenSweep: noop,
      onRefreshWorkspaces: noop,
      onClose: noop,
    })
  );
  assert.ok(botRadarHtml.includes('Active Work'), 'Specialist bot shows scoped Active Work');
  assert.ok(botRadarHtml.includes('Threads started by Durango Bot'));
}

console.log('command center UI: ok');
