import assert from 'node:assert/strict';
import { NO_PROJECT_ID, type Project, type Thread, type ThreadTranscript } from '../src/store';
import { formatOutcomePreview, summarizeThreadMessages } from '../src/thread-shell.js';
import type { DurangoWorkspaceStatus } from '../src/types';
import type { DesktopBot } from '../src/app/bots';
import type { BotThreadRequest, SentBotAnswer } from '../src/app/botThreadRequests';
import {
  buildCommandCenterProjects,
  buildSweepQueue,
  classifyThreadStage,
  computeBotWorkSummary,
  computeFleetOverview,
  computeProjectHealth,
  deriveThreadPreview,
  enrichProjectThreads,
  projectStarterFilters,
  resolveThreadChangeInfo,
  sortProjectsForCommandCenter,
  type ProjectWithHealth,
} from '../src/app/commandCenter';

const makeBot = (overrides: Partial<DesktopBot> & { id: string; name: string }): DesktopBot => ({
  emoji: null,
  role: 'bot',
  job: '',
  model: 'anthropic/claude-sonnet-4.6',
  status: 'idle',
  paused: false,
  replies: [],
  lastActivityAt: 1_000,
  lastPreview: null,
  unread: 0,
  needsYou: false,
  ...overrides,
});

const makeThread = (overrides: Partial<Thread> & { id: string; projectId: string }): Thread => ({
  title: overrides.id,
  status: 'idle',
  modelId: 'claude:sonnet',
  accessMode: 'full-access',
  createdAt: '2026-11-29T01:00:00.000Z',
  summary: summarizeThreadMessages([]),
  ...overrides,
});

const makeRequest = (overrides: Partial<BotThreadRequest> & { id: string; botId: string; threadId: string; requestId: string }): BotThreadRequest => ({
  machineId: 'm1',
  machineName: 'Mac Studio',
  actionThreadId: null,
  subagentTitle: null,
  threadTitle: 'Deploy task',
  projectName: 'durango',
  kind: 'action',
  text: 'Approve production deploy',
  url: null,
  secretLabel: null,
  secretPlaceholder: null,
  secretKey: null,
  requestedAt: 5_000,
  status: 'pending',
  answeredAt: null,
  answer: null,
  error: null,
  ...overrides,
});

const wsStatus = (change: Partial<NonNullable<DurangoWorkspaceStatus['change']>> | null, extra: Partial<DurangoWorkspaceStatus> = {}): DurangoWorkspaceStatus => ({
  ok: true,
  exists: true,
  registered: true,
  server: null,
  landing: false,
  change: change
    ? {
        changeId: 'chg_abcd1234',
        status: 'open',
        url: 'https://durango.sh/changes/chg_abcd1234',
        title: null,
        rejection: null,
        checksPassed: false,
        checkedTargets: [],
        conflictCount: 0,
        updatedAt: '2026-11-29T02:00:00.000Z',
        ...change,
      }
    : null,
  ...extra,
});

// --- 1. formatOutcomePreview & summarizeThreadMessages (non-streaming invariant) ---
{
  const formatted = formatOutcomePreview('## Done\n\nImplemented **Command Center** with ```ts\nconst x = 1;\n```\nSee [PR](https://example.com).');
  assert.equal(formatted, 'Done Implemented Command Center with See PR.');

  const runningSummary = summarizeThreadMessages([
    { id: 'u1', role: 'user', content: 'Fix auth bug', ts: '2026-11-29T01:00:00.000Z' },
    { id: 'a1', role: 'agent', kind: 'agent-run', status: 'running', content: 'Streaming partial tokens...', ts: '2026-11-29T01:00:02.000Z' },
  ]);
  // Never leaks running streamed text into summary.outcomePreview!
  assert.equal(runningSummary.outcomePreview, 'Fix auth bug');

  const finishedSummary = summarizeThreadMessages([
    { id: 'u1', role: 'user', content: 'Fix auth bug', ts: '2026-11-29T01:00:00.000Z' },
    { id: 'a1', role: 'agent', kind: 'agent-run', status: 'done', content: 'Fixed the OAuth refresh race in `auth.ts` and added tests.', ts: '2026-11-29T01:00:10.000Z' },
  ]);
  assert.equal(finishedSummary.outcomePreview, 'Fixed the OAuth refresh race in auth.ts and added tests.');
}

// --- 2. resolveThreadChangeInfo & classifyThreadStage ---
{
  const openChange = resolveThreadChangeInfo(wsStatus({ changeId: 'chg_open0001', status: 'open', checksPassed: true, checkedTargets: ['code'] }));
  assert.ok(openChange?.isOpen);
  assert.ok(openChange?.isReadyToShip);
  assert.equal(openChange?.checksPassed, true);

  const landedChange = resolveThreadChangeInfo(wsStatus({ changeId: 'chg_land0001', status: 'landed' }));
  assert.ok(landedChange?.isLanded);
  assert.equal(landedChange?.isReadyToShip, false);

  const idleWithOpen = makeThread({ id: 't-ready', projectId: 'p1', status: 'done' });
  assert.equal(
    classifyThreadStage({ thread: idleWithOpen, hasAttention: false, hasActiveBotRequest: false, change: openChange }),
    'ready',
    'finished thread with open change is ready to ship'
  );

  const runningWithOpen = makeThread({ id: 't-run', projectId: 'p1', status: 'running' });
  assert.equal(
    classifyThreadStage({ thread: runningWithOpen, hasAttention: false, hasActiveBotRequest: false, change: openChange }),
    'working',
    'running thread stays working even if it already opened a change'
  );

  const failedWithOpen = makeThread({ id: 't-err', projectId: 'p1', status: 'error' });
  assert.equal(
    classifyThreadStage({ thread: failedWithOpen, hasAttention: false, hasActiveBotRequest: false, change: openChange }),
    'needs',
    'failed thread takes priority as needs you'
  );

  const finishedLanded = makeThread({ id: 't-landed', projectId: 'p1', status: 'done' });
  assert.equal(
    classifyThreadStage({ thread: finishedLanded, hasAttention: false, hasActiveBotRequest: false, change: landedChange }),
    'done',
    'finished thread whose change already landed is done (not ready to ship)'
  );

  const settledWithOpen = makeThread({ id: 't-settled', projectId: 'p1', settledAt: '2026-11-29T03:00:00.000Z' });
  assert.equal(
    classifyThreadStage({ thread: settledWithOpen, hasAttention: true, hasActiveBotRequest: true, change: openChange }),
    'settled',
    'settled thread remains settled'
  );
}

// --- 3. deriveThreadPreview (outcome-first previews per stage) ---
{
  const actionThread = makeThread({
    id: 't-act',
    projectId: 'p1',
    userActions: [{ id: 'ua1', action: 'Sign in to **Cloudflare** in browser', requestedAt: '2026-11-29T02:00:00.000Z' }],
  });
  assert.equal(
    deriveThreadPreview({ thread: actionThread, stage: 'needs', change: null, botRequest: null }),
    'Sign in to Cloudflare in browser'
  );

  const workingThread = makeThread({
    id: 't-work',
    projectId: 'p1',
    status: 'running',
    summary: { ...summarizeThreadMessages([]), workingSince: Date.parse('2026-11-29T02:00:00.000Z') },
  });
  const liveTranscript: ThreadTranscript = {
    messages: [
      {
        id: 'm1',
        role: 'agent',
        kind: 'agent-run',
        content: '',
        status: 'running',
        statusText: 'Running unit tests…',
        ts: '2026-11-29T02:00:00.000Z',
      },
    ],
  };
  const workPreview = deriveThreadPreview({
    thread: workingThread,
    stage: 'working',
    change: null,
    botRequest: null,
    transcript: liveTranscript,
    now: Date.parse('2026-11-29T02:05:00.000Z'),
  });
  assert.equal(workPreview, 'Working 5m · Running unit tests…');
}

// --- 4. Remote-machine projects attach mirrored threads & unmirrored requests ---
{
  const localProjects: Project[] = [
    { id: 'p-durango', name: 'Durango', path: '/repo/durango' },
    { id: 'p-idle', name: 'Idle Repo', path: '/repo/idle' },
  ];
  const chief = makeBot({ id: 'b-chief', name: 'Chief of Staff', role: 'primary', asked: true, needsYou: true, lastPreview: 'Should we ship billing v2 today?' });
  const durangoBot = makeBot({
    id: 'b-dur',
    name: 'Durango Bot',
    projectPrimary: true,
    project: { key: 'repo:durango', name: 'Durango', repoId: 'durango' },
    requests: [makeRequest({ id: 'req-local', botId: 'b-dur', threadId: 't-needs', requestId: 'ua-needs', text: 'Confirm migration' })],
  });
  const remoteBot = makeBot({
    id: 'b-rem',
    name: 'Studio Bot',
    project: { key: 'repo:studio-mac', name: 'Mac Studio App', repoId: 'studio-mac' },
    needsYou: true,
    requests: [
      makeRequest({ id: 'req-rem-1', botId: 'b-rem', threadId: 'remote-unmirrored-99', requestId: 'ua-99', text: 'Enter Apple notarization PIN', projectName: 'Mac Studio App', machineName: 'Studio M4' }),
    ],
  });
  const bots = [chief, durangoBot, remoteBot];

  const threads: Thread[] = [
    makeThread({
      id: 't-needs',
      projectId: 'p-durango',
      title: 'Migrate billing tables',
      startedByBotId: 'b-dur',
      startedByBot: 'Durango Bot',
      userActions: [{ id: 'ua-needs', action: 'Confirm migration', requestedAt: '2026-11-29T02:10:00.000Z' }],
    }),
    makeThread({
      id: 't-ready',
      projectId: 'p-durango',
      title: 'Upgrade projects tab',
      status: 'done',
      startedByBotId: 'b-dur',
      startedByBot: 'Durango Bot',
      summary: summarizeThreadMessages([
        { id: 'm1', role: 'agent', kind: 'agent-run', status: 'done', content: 'Built command center & sweep queue.', ts: '2026-11-29T02:20:00.000Z' },
      ]),
    }),
    makeThread({
      id: 't-landed',
      projectId: 'p-durango',
      title: 'Fix sidebar badges',
      status: 'done',
      summary: summarizeThreadMessages([
        { id: 'm1', role: 'agent', kind: 'agent-run', status: 'done', content: 'Merged sidebar badge fix.', ts: '2026-11-29T01:50:00.000Z' },
      ]),
    }),
    makeThread({
      id: 't-standalone-err',
      projectId: 'p-idle',
      title: 'Broken lint script',
      status: 'error',
      summary: summarizeThreadMessages([
        { id: 'm1', role: 'agent', kind: 'agent-run', status: 'error', content: '', statusText: 'ESLint crashed with exit 2', ts: '2026-11-29T02:05:00.000Z' },
      ]),
    }),
    // Mirrored thread from remote machine filed under NO_PROJECT_ID!
    makeThread({
      id: 't-remote-mirror',
      projectId: NO_PROJECT_ID,
      title: 'Build notarization pipeline',
      status: 'running',
      startedByBotId: 'b-rem',
      startedByBot: 'Studio Bot',
      remote: { machineId: 'm-studio', machineName: 'Studio M4', threadId: 'host-t-1', projectName: 'Mac Studio App' },
      summary: { ...summarizeThreadMessages([]), workingSince: Date.parse('2026-11-29T02:00:00.000Z') },
    }),
  ];

  const ccProjects = buildCommandCenterProjects({
    projects: localProjects,
    threads,
    bots,
    projectKeys: { 'p-durango': 'repo:durango' },
  });

  const remoteProject = ccProjects.find((p) => p.id === 'project:repo:studio-mac');
  assert.ok(remoteProject, 'remote project included');
  assert.equal(remoteProject.local, false);
  assert.equal(remoteProject.threads.length, 1, 'mirrored remote thread attached to remote project');
  assert.equal(remoteProject.threads[0].id, 't-remote-mirror');
  assert.equal(remoteProject.unmirroredRequests.length, 1, 'unmirrored remote bot request attached');

  // Enrich + health + sort + fleet + sweep
  const workspaceStatuses = new Map<string, DurangoWorkspaceStatus>([
    ['t-ready', wsStatus({ changeId: 'chg_ready123', status: 'open', checksPassed: true, checkedTargets: ['durango-code-desktop'] })],
    ['t-landed', wsStatus({ changeId: 'chg_landed99', status: 'landed' })],
  ]);
  const attention = new Map<string, number>([['t-needs', 100]]);
  const sentAnswers = new Map<string, SentBotAnswer>();

  const withHealth: ProjectWithHealth[] = ccProjects.map((project) => {
    const enrichedThreads = enrichProjectThreads({
      project,
      allBots: bots,
      attentionThreadIds: attention,
      workspaceStatuses,
      sentAnswers,
    });
    return {
      project,
      enrichedThreads,
      health: computeProjectHealth(project, enrichedThreads),
    };
  });

  const sorted = sortProjectsForCommandCenter(withHealth, 'attention');
  // Durango has needs + ready; remote has needs (request) + working; idle has 1 error (needs).
  assert.equal(sorted[0].project.id, 'p-durango', 'project with needs + ready ranks #1');
  assert.equal(sorted[0].health.ready, 1);
  assert.equal(sorted[0].health.landedUnsettled, 1);

  const fleet = computeFleetOverview(withHealth, bots);
  assert.equal(fleet.counts.needs, 3, '1 local bot needs + 1 standalone error + 1 remote unmirrored request');
  assert.equal(fleet.counts.ready, 1);
  assert.equal(fleet.counts.working, 1);
  assert.equal(fleet.counts.landedUnsettled, 1);

  // Bot work summary: Chief of Staff gets Fleet scope; Durango Bot gets its own threads.
  const allEnriched = withHealth.flatMap((entry) => entry.enrichedThreads);
  const chiefSummary = computeBotWorkSummary({ bot: chief, allItems: allEnriched });
  assert.equal(chiefSummary.readyCount, 1);
  assert.equal(chiefSummary.workingCount, 1);
  assert.equal(chiefSummary.needsCount, 2);

  const durangoBotSummary = computeBotWorkSummary({ bot: durangoBot, allItems: allEnriched });
  assert.equal(durangoBotSummary.needsCount, 1);
  assert.equal(durangoBotSummary.readyCount, 1);
  assert.equal(durangoBotSummary.workingCount, 0);

  // Project starter filters
  const durangoEntry = withHealth.find((entry) => entry.project.id === 'p-durango')!;
  const starters = projectStarterFilters(durangoEntry.enrichedThreads);
  assert.deepEqual(
    starters.map((s) => s.key),
    ['you', 'bot:b-dur'],
    'starter pills list You then active bots'
  );

  // CEO Sweep queue deduplicates bot request cards vs standalone needs threads
  const sweep = buildSweepQueue({
    bots,
    threads,
    fleet,
    projectPathByKey: new Map([['repo:durango', '/repo/durango']]),
    sentAnswers,
  });
  assert.equal(sweep.botRequestGroups.length, 2, 'durangoBot + remoteBot each have an active card');
  assert.equal(sweep.standaloneNeedsThreads.length, 1, 'only t-standalone-err (t-needs is covered by durangoBot card)');
  assert.equal(sweep.standaloneNeedsThreads[0].thread.id, 't-standalone-err');
  assert.equal(sweep.botAsks.length, 1, 'chief has ask_user');
  assert.equal(sweep.botAsks[0].bot.id, 'b-chief');
  assert.equal(sweep.readyToShip.length, 1);
  assert.equal(sweep.landedUnsettled.length, 1);
  assert.equal(sweep.totalActionable, 5, '2 bot cards + 1 standalone error + 1 bot ask + 1 ready to ship');
}

console.log('command center engine: ok');
