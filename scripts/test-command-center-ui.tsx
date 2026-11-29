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
  type ProjectWithHealth,
} from '../src/app/commandCenter';
import { ProjectsCommandCenter } from '../src/app/ProjectsCommandCenter';
import { ProjectDeliveryTabs } from '../src/app/ProjectDeliveryView';
import { BotWorkRadarRail } from '../src/app/BotWorkRadarRail';
import { SweepView } from '../src/app/SweepView';
import type { SidebarV2Actions } from '../src/app/SidebarV2';

const noop = () => {};
const fakeActions: SidebarV2Actions = {
  selectThread: noop,
  setActiveTab: noop,
  updateThread: noop,
  branchThread: async () => null,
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
const withHealth: ProjectWithHealth[] = ccProjects.map((project) => {
  const enrichedThreads = enrichProjectThreads({
    project,
    allBots: bots,
    attentionThreadIds: new Map(),
    workspaceStatuses: wsMap,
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

// 1. ProjectsCommandCenter SSR check + no native <select>
const ccHtml = renderToStaticMarkup(
  React.createElement(ProjectsCommandCenter, {
    entries: withHealth,
    fleet,
    sweepCount: sweep.totalActionable,
    soleProjectPathOfBot: () => null,
    threadActions: fakeActions,
    onOpenProject: noop,
    onOpenThread: noop,
    onOpenBot: noop,
    onOpenSweep: noop,
    onRefreshWorkspaces: noop,
  })
);
assert.ok(ccHtml.includes('Ready to ship'), 'Command Center renders Ready to ship card');
assert.ok(ccHtml.includes('1 ready to ship'), 'Project card shows live ready-to-ship pill');
assert.ok(ccHtml.includes('Mac Studio App'), 'Remote project rendered');
assert.ok(ccHtml.includes('1 working'), 'Remote project shows mirrored running thread pill');
assert.ok(ccHtml.includes('Settle landed'), 'Shows Settle landed button');
assert.ok(!ccHtml.includes('<select'), 'Never renders a native <select>');

// 2. ProjectDeliveryTabs (List + Board modes)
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
      onOpenThread: noop,
      onOpenBot: noop,
      onRequestNewBot: noop,
      onRefreshWorkspaces: noop,
      onRefreshRemoteChange: async () => null,
      renderLibrary: () => null,
    })
  );
  assert.ok(projHtml.includes('Upgrade Projects tab to Command Center'), `${viewMode}: renders thread title`);
  assert.ok(projHtml.includes('Built all 4 Command Center pillars'), `${viewMode}: renders outcome preview`);
  assert.ok(projHtml.includes('chg_ui999999'), `${viewMode}: renders change pill`);
  assert.ok(projHtml.includes('Ship'), `${viewMode}: renders Ship button`);
  assert.ok(projHtml.includes('Changes') && projHtml.includes('Bots'), `${viewMode}: renders richer project tabs`);
  assert.ok(!projHtml.includes('<select'), `${viewMode}: never renders native <select>`);
}

// 3. BotWorkRadarRail (Chief of Staff fleet radar + Specialist bot active work)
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

// 4. SweepView
const sweepHtml = renderToStaticMarkup(
  React.createElement(SweepView, {
    sweep,
    primaryBotId: chief.id,
    soleProjectPathOfBot: () => null,
    threadActions: fakeActions,
    onOpenThread: noop,
    onOpenBot: noop,
    onOpenProject: noop,
    onOpenProjects: noop,
    onAnswered: noop,
    onRefreshWorkspaces: noop,
  })
);
assert.ok(sweepHtml.includes('CEO Sweep'), 'Sweep view renders header');
assert.ok(sweepHtml.includes('Bots waiting on your reply'), 'Sweep renders ask_user section');
assert.ok(sweepHtml.includes('Ready to ship'), 'Sweep renders Ready to ship section');
assert.ok(sweepHtml.includes('Settle all landed'), 'Sweep renders landed cleanup strip');
assert.ok(!sweepHtml.includes('<select'), 'Sweep never renders native <select>');

console.log('command center UI: ok');
