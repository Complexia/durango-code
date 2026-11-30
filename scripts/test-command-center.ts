import assert from 'node:assert/strict';
import { NO_PROJECT_ID, type Project, type Thread, type ThreadTranscript } from '../src/store';
import { formatOutcomePreview, summarizeThreadMessages } from '../src/thread-shell.js';
import type { DurangoWorkspaceStatus } from '../src/types';
import {
  sameBotThreadRequests,
  sameDesktopBot,
  sameDesktopBotLiveList,
  type DesktopBot,
} from '../src/app/bots';
import { selectOpenFilePaths, selectOpenFileShellSignatures } from '../src/app/codeFiles';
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
  getThreadShipEligibility,
  projectStarterFilters,
  resolveThreadChangeInfo,
  resolveWorkspaceOwnership,
  settleLandedThreads,
  sortProjectsForCommandCenter,
  threadBelongsToBotProject,
  type ProjectWithHealth,
} from '../src/app/commandCenter';
import {
  createWorkspaceStatusController,
  mergeWorkspaceStatusWithRemoteCache,
  type RemoteCachedChange,
  type WorkspaceStatusSnapshot,
} from '../src/app/useWorkspaceStatuses';
import { shouldResetShipSentState } from '../src/app/CommandCenterPrimitives';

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
  summary: summarizeThreadMessages([
    { id: `${overrides.id}-u1`, role: 'user', content: `Prompt for ${overrides.id}`, ts: '2026-11-29T01:00:00.000Z' },
  ]),
  ...overrides,
});

const makeRequest = (
  overrides: Partial<BotThreadRequest> & { id: string; botId: string; threadId: string; requestId: string }
): BotThreadRequest => ({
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

const wsStatus = (
  change: Partial<NonNullable<DurangoWorkspaceStatus['change']>> | null,
  extra: Partial<DurangoWorkspaceStatus> = {}
): DurangoWorkspaceStatus => ({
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

const makeWorkspace = (name: string, path = `/tmp/ws/${name}`) => ({
  name,
  path,
  workingDir: path,
  repo: '/repo/durango',
  portBase: 4100,
  portBlock: 10,
  createdAt: '2026-11-29T01:00:00.000Z',
});

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

// --- 1. formatOutcomePreview & backward-scanning summarizeThreadMessages ---
{
  const formatted = formatOutcomePreview('## Done\n\nImplemented **Command Center** with ```ts\nconst x = 1;\n```\nSee [PR](https://example.com).');
  assert.equal(formatted, 'Done Implemented Command Center with See PR.');

  // Bounded scan handles huge markdown payloads without choking and truncates cleanly.
  const huge = `${'a'.repeat(50_000)} tail`;
  const bounded = formatOutcomePreview(huge, 40);
  assert.equal(bounded?.length, 40);

  const runningSummary = summarizeThreadMessages([
    { id: 'u1', role: 'user', content: 'Fix auth bug', ts: '2026-11-29T01:00:00.000Z' },
    { id: 'a1', role: 'agent', kind: 'agent-run', status: 'running', content: 'Streaming partial tokens...', ts: '2026-11-29T01:00:02.000Z' },
  ]);
  assert.equal(runningSummary.outcomePreview, 'Fix auth bug', 'streaming running text never leaks into summary');

  const finishedSummary = summarizeThreadMessages([
    { id: 'u1', role: 'user', content: 'Fix auth bug', ts: '2026-11-29T01:00:00.000Z' },
    { id: 'a0', role: 'agent', kind: 'agent-run', status: 'done', content: 'Earlier reply', ts: '2026-11-29T01:00:05.000Z' },
    { id: 'a1', role: 'agent', kind: 'agent-run', status: 'done', content: 'Fixed the OAuth refresh race in `auth.ts` and added tests.', ts: '2026-11-29T01:00:10.000Z' },
  ]);
  assert.equal(finishedSummary.outcomePreview, 'Fixed the OAuth refresh race in auth.ts and added tests.');
}

// --- 2. Pipeline classification, untouched drafts, stopped runs, archived/abandoned ---
{
  const openChange = resolveThreadChangeInfo(wsStatus({ changeId: 'chg_open0001', status: 'open', checksPassed: true, checkedTargets: ['code'] }));
  const landedChange = resolveThreadChangeInfo(wsStatus({ changeId: 'chg_land0001', status: 'landed' }));
  const archivedChange = resolveThreadChangeInfo(wsStatus({ changeId: 'chg_arch0001', status: 'archived' }));
  const abandonedChange = resolveThreadChangeInfo(wsStatus({ changeId: 'chg_aban0001', status: 'abandoned' }));

  assert.equal(archivedChange?.isArchived, true);
  assert.equal(archivedChange?.isOpen, false);
  assert.equal(archivedChange?.isReadyToShip, false);
  assert.equal(abandonedChange?.isAbandoned, true);
  assert.equal(abandonedChange?.isOpen, false);
  assert.equal(abandonedChange?.isReadyToShip, false);

  // Untouched 0-message draft is excluded from Done!
  const emptyDraft = makeThread({ id: 't-draft', projectId: 'p1', status: 'idle', summary: summarizeThreadMessages([]) });
  assert.equal(
    classifyThreadStage({ thread: emptyDraft, hasAttention: false, hasActiveBotRequest: false, change: null }),
    'draft',
    '0-message idle thread classifies as draft, not done'
  );

  // Stopped work is distinguished in preview
  const stoppedThread = makeThread({
    id: 't-stopped',
    projectId: 'p1',
    status: 'idle',
    summary: summarizeThreadMessages([
      { id: 'u1', role: 'user', content: 'Refactor DB', ts: '2026-11-29T01:00:00.000Z' },
      { id: 'a1', role: 'agent', kind: 'agent-run', status: 'stopped', content: '', ts: '2026-11-29T01:00:05.000Z' },
    ]),
  });
  const stoppedPreview = deriveThreadPreview({ thread: stoppedThread, stage: 'done', change: null, botRequest: null });
  assert.ok(stoppedPreview.startsWith('Stopped'), `stopped thread preview should indicate stopped (got: ${stoppedPreview})`);

  // Standard pipeline stages
  const doneWithOpen = makeThread({ id: 't-ready', projectId: 'p1', status: 'done' });
  assert.equal(classifyThreadStage({ thread: doneWithOpen, hasAttention: false, hasActiveBotRequest: false, change: openChange }), 'ready');
  const runningWithOpen = makeThread({ id: 't-run', projectId: 'p1', status: 'running' });
  assert.equal(classifyThreadStage({ thread: runningWithOpen, hasAttention: false, hasActiveBotRequest: false, change: openChange }), 'working');
  const failedWithOpen = makeThread({ id: 't-err', projectId: 'p1', status: 'error' });
  assert.equal(classifyThreadStage({ thread: failedWithOpen, hasAttention: false, hasActiveBotRequest: false, change: openChange }), 'needs');
  const finishedLanded = makeThread({ id: 't-landed', projectId: 'p1', status: 'done' });
  assert.equal(classifyThreadStage({ thread: finishedLanded, hasAttention: false, hasActiveBotRequest: false, change: landedChange }), 'done');
}

// --- 3. Critical #1: Branched-thread Ship ownership & ambiguous workspace ---
{
  const sharedWs = makeWorkspace('shared-feature');
  const sourceThread = makeThread({ id: 't-source', projectId: 'p1', status: 'done', durangoWorkspace: sharedWs });
  const branchThread = makeThread({
    id: 't-branch',
    projectId: 'p1',
    status: 'done',
    branchedFromThreadId: 't-source',
    durangoWorkspace: sharedWs,
  });

  const ownership = resolveWorkspaceOwnership([sourceThread, branchThread]);
  assert.deepEqual(ownership.get(sharedWs.path), { ownerThreadId: 't-source', ambiguous: false });

  const project = buildCommandCenterProjects({
    projects: [{ id: 'p1', name: 'Durango', path: '/repo/durango' }],
    threads: [sourceThread, branchThread],
    bots: [],
    projectKeys: {},
  })[0];
  const statuses = new Map<string, DurangoWorkspaceStatus>([
    ['t-source', wsStatus({ changeId: 'chg_shared001', status: 'open' })],
    ['t-branch', wsStatus({ changeId: 'chg_shared001', status: 'open' })],
  ]);
  const enriched = enrichProjectThreads({
    project,
    allThreads: [sourceThread, branchThread],
    allBots: [],
    attentionThreadIds: new Map(),
    workspaceStatuses: statuses,
    workspaceOwnership: ownership,
  });
  const sourceEnriched = enriched.find((item) => item.thread.id === 't-source')!;
  const branchEnriched = enriched.find((item) => item.thread.id === 't-branch')!;

  assert.equal(sourceEnriched.stage, 'ready');
  assert.equal(sourceEnriched.changeOwnerThreadId, 't-source');
  assert.equal(sourceEnriched.shipEligibility.eligible, true, 'originating thread can ship');
  assert.equal(branchEnriched.change, null, 'non-owning branch does not duplicate or steal the open change');
  assert.equal(branchEnriched.shipEligibility.eligible, false, 'non-owning branch cannot ship');

  // Ambiguous workspace (two unrelated non-branched threads pointing at same path): Ship disabled on BOTH!
  const rootA = makeThread({ id: 't-root-a', projectId: 'p1', status: 'done', durangoWorkspace: makeWorkspace('ambig') });
  const rootB = makeThread({ id: 't-root-b', projectId: 'p1', status: 'done', durangoWorkspace: makeWorkspace('ambig') });
  const ambigOwnership = resolveWorkspaceOwnership([rootA, rootB]);
  assert.deepEqual(ambigOwnership.get('/tmp/ws/ambig'), { ownerThreadId: null, ambiguous: true });

  const ambigProject = buildCommandCenterProjects({
    projects: [{ id: 'p1', name: 'Durango', path: '/repo/durango' }],
    threads: [rootA, rootB],
    bots: [],
    projectKeys: {},
  })[0];
  const ambigStatuses = new Map<string, DurangoWorkspaceStatus>([
    ['t-root-a', wsStatus({ changeId: 'chg_ambig001', status: 'open' })],
    ['t-root-b', wsStatus({ changeId: 'chg_ambig001', status: 'open' })],
  ]);
  const ambigEnriched = enrichProjectThreads({
    project: ambigProject,
    allThreads: [rootA, rootB],
    allBots: [],
    attentionThreadIds: new Map(),
    workspaceStatuses: ambigStatuses,
    workspaceOwnership: ambigOwnership,
  });
  assert.equal(ambigEnriched.every((item) => !item.shipEligibility.eligible), true, 'ambiguous workspace disables Ship on every thread');
  const ambigHealth = computeProjectHealth(ambigProject, ambigEnriched);
  assert.equal(ambigHealth.ready, 1, 'ambiguous shared change is deduplicated by changeId in project health');
}

// --- 4. Important #1 & Critical #3: Unified Ship eligibility (queued/conflict/rejected/remote) ---
{
  const baseThread = makeThread({ id: 't1', projectId: 'p1', status: 'done' });
  const queued = resolveThreadChangeInfo(wsStatus({ changeId: 'chg_q1111111', status: 'queued' }));
  assert.equal(
    getThreadShipEligibility({ thread: baseThread, stage: 'ready', change: queued, changeOwnerThreadId: 't1', changeOwnerAmbiguous: false, isRemoteMirror: false, remoteShipTarget: null }).eligible,
    false,
    'queued change cannot be shipped again'
  );
  const conflicted = resolveThreadChangeInfo(wsStatus({ changeId: 'chg_c1111111', status: 'open', conflictCount: 2 }));
  assert.equal(
    getThreadShipEligibility({ thread: baseThread, stage: 'ready', change: conflicted, changeOwnerThreadId: 't1', changeOwnerAmbiguous: false, isRemoteMirror: false, remoteShipTarget: null }).eligible,
    false,
    'conflicted change cannot be shipped'
  );
  const rejected = resolveThreadChangeInfo(wsStatus({ changeId: 'chg_r1111111', status: 'open', rejection: 'Tests failed' }));
  assert.equal(
    getThreadShipEligibility({ thread: baseThread, stage: 'ready', change: rejected, changeOwnerThreadId: 't1', changeOwnerAmbiguous: false, isRemoteMirror: false, remoteShipTarget: null }).eligible,
    false,
    'rejected change cannot be shipped'
  );
  const open = resolveThreadChangeInfo(wsStatus({ changeId: 'chg_o1111111', status: 'open' }));
  // Remote mirror WITHOUT bot relay -> disabled
  const remoteNoRelay = getThreadShipEligibility({
    thread: makeThread({ id: 't-rem', projectId: 'p1', status: 'done', remote: { machineId: 'm2', machineName: 'Studio' } }),
    stage: 'ready',
    change: open,
    changeOwnerThreadId: 't-rem',
    changeOwnerAmbiguous: false,
    isRemoteMirror: true,
    remoteShipTarget: null,
  });
  assert.equal(remoteNoRelay.eligible, false);
  // Remote mirror WITH bot relay -> remote-bot mode
  const remoteWithRelay = getThreadShipEligibility({
    thread: makeThread({ id: 't-rem', projectId: 'p1', status: 'done', remote: { machineId: 'm2', machineName: 'Studio', threadId: 'host-7' } }),
    stage: 'ready',
    change: open,
    changeOwnerThreadId: 't-rem',
    changeOwnerAmbiguous: false,
    isRemoteMirror: true,
    remoteShipTarget: { botId: 'b-rem', botName: 'Studio Bot', hostThreadId: 'host-7', machineName: 'Studio' },
  });
  assert.deepEqual(remoteWithRelay, { eligible: true, mode: 'remote-bot' });
}

// --- 5. Critical #2: Remote cache preserves terminal landed over stale local open & invalidates on change-ID swap ---
{
  const cachedLanded: RemoteCachedChange = {
    changeId: 'chg_same1234',
    status: 'landed',
    url: 'https://durango.sh/changes/chg_same1234',
    title: 'My PR',
    rejection: null,
    confirmedAt: 10_000,
  };
  const staleLocalOpen = wsStatus({ changeId: 'chg_same1234', status: 'open', url: null, title: null });
  const merged = mergeWorkspaceStatusWithRemoteCache(staleLocalOpen, cachedLanded);
  assert.equal(merged.invalidated, false);
  assert.equal(merged.status.change?.status, 'landed', 'confirmed terminal landed survives stale local open');
  assert.equal(merged.status.change?.url, 'https://durango.sh/changes/chg_same1234');

  const newerOpen = wsStatus({ changeId: 'chg_newer999', status: 'open', url: null, title: null });
  const swapped = mergeWorkspaceStatusWithRemoteCache(newerOpen, cachedLanded);
  assert.equal(swapped.invalidated, true, 'new changeId invalidates prior terminal cache');
  assert.equal(swapped.status.change?.status, 'open');
  assert.equal(swapped.status.change?.changeId, 'chg_newer999');
}

// --- 6. Critical #4 & #5: Settle landed live revalidation & post-land workspace cleanup ---
{
  let liveThreads: Thread[] = [
    // Eligible: workspace pruned after landing, but persisted terminal lastKnownChange survives!
    makeThread({
      id: 't-pruned-landed',
      projectId: 'p1',
      status: 'done',
      durangoWorkspace: undefined,
      lastKnownChange: { changeId: 'chg_landed01', status: 'landed', updatedAt: '2026-11-29T02:00:00.000Z' },
    }),
    // Skipped: workspace opened a NEW open change after the snapshot was rendered!
    makeThread({
      id: 't-new-open',
      projectId: 'p1',
      status: 'done',
      durangoWorkspace: makeWorkspace('reused-ws'),
      lastKnownChange: { changeId: 'chg_landed02', status: 'landed', updatedAt: '2026-11-29T01:00:00.000Z' },
    }),
    // Skipped: started running right before user clicked Settle landed!
    makeThread({
      id: 't-started-running',
      projectId: 'p1',
      status: 'running',
      lastKnownChange: { changeId: 'chg_landed03', status: 'landed', updatedAt: '2026-11-29T02:00:00.000Z' },
    }),
    // Skipped: workspace vanished while persisted change was only 'open' (NEVER assume disappearance = landed!)
    makeThread({
      id: 't-vanished-open',
      projectId: 'p1',
      status: 'done',
      durangoWorkspace: undefined,
      lastKnownChange: { changeId: 'chg_open9999', status: 'open', updatedAt: '2026-11-29T02:00:00.000Z' },
    }),
  ];

  assert.equal(resolveThreadChangeInfo(undefined, liveThreads[3]), null, 'vanished workspace with persisted open status is never treated as landed');

  const liveStatuses = new Map<string, DurangoWorkspaceStatus>([
    ['t-new-open', wsStatus({ changeId: 'chg_brandnew9', status: 'open' })],
  ]);

  const settledCalls: string[] = [];
  const result = settleLandedThreads({
    candidates: [
      { threadId: 't-pruned-landed', expectedChangeId: 'chg_landed01' },
      { threadId: 't-new-open', expectedChangeId: 'chg_landed02' },
      { threadId: 't-started-running', expectedChangeId: 'chg_landed03' },
      { threadId: 't-vanished-open', expectedChangeId: 'chg_open9999' },
    ],
    getLiveThreads: () => liveThreads,
    attentionThreadIds: new Map(),
    workspaceStatuses: liveStatuses,
    settleThread: (id) => {
      settledCalls.push(id);
      liveThreads = liveThreads.map((t) => (t.id === id ? { ...t, settledAt: '2026-11-29T03:00:00.000Z' } : t));
    },
  });

  assert.deepEqual(settledCalls, ['t-pruned-landed']);
  assert.deepEqual(result.settledIds, ['t-pruned-landed']);
  assert.deepEqual(result.skippedIds, ['t-new-open', 't-started-running', 't-vanished-open']);
}

// --- 7. Important #2: Ship retry reconciliation after failed turn or returned change ---
{
  const open = resolveThreadChangeInfo(wsStatus({ changeId: 'chg_retry123', status: 'open' }))!;
  const conflicted = resolveThreadChangeInfo(wsStatus({ changeId: 'chg_retry123', status: 'open', conflictCount: 1 }))!;
  const sentRecord = { state: 'sent' as const, sentAt: 10_000 };

  assert.equal(shouldResetShipSentState({ record: sentRecord, change: open, threadStatus: 'running', lastRunCompletedAtMs: 5_000 }), false);
  assert.equal(shouldResetShipSentState({ record: sentRecord, change: open, threadStatus: 'error', lastRunCompletedAtMs: 5_000 }), true, 'error resets sent lock for retry');
  assert.equal(shouldResetShipSentState({ record: sentRecord, change: conflicted, threadStatus: 'done', lastRunCompletedAtMs: 5_000 }), true, 'conflict resets sent lock');
  assert.equal(shouldResetShipSentState({ record: sentRecord, change: open, threadStatus: 'done', lastRunCompletedAtMs: 12_000 }), true, 'completed run after sentAt while still open resets sent lock');
}

// --- 8. Important #3: Unassigned (NO_PROJECT_ID) local threads & exact project/bot matching ---
{
  const unassignedFailed = makeThread({
    id: 't-unassigned-err',
    projectId: NO_PROJECT_ID,
    title: 'Quick script failed',
    status: 'error',
    summary: summarizeThreadMessages([
      { id: 'u1', role: 'user', content: 'Run script', ts: '2026-11-29T01:00:00.000Z' },
      { id: 'a1', role: 'agent', kind: 'agent-run', status: 'error', content: '', statusText: 'Exit code 1', ts: '2026-11-29T01:00:02.000Z' },
    ]),
  });

  // Two projects share the same name ("App") -> name fallback must NOT ambiguously match!
  const dupBotA = makeBot({ id: 'b-dup-a', name: 'Bot A', project: { key: 'repo:a', name: 'App', repoId: 'a' } });
  const dupBotB = makeBot({ id: 'b-dup-b', name: 'Bot B', project: { key: 'repo:b', name: 'App', repoId: 'b' } });
  const ambigRemoteThread = makeThread({
    id: 't-ambig-rem',
    projectId: NO_PROJECT_ID,
    status: 'done',
    remote: { machineId: 'm2', machineName: 'Studio', projectName: 'App' },
  });

  const ccProjects = buildCommandCenterProjects({
    projects: [],
    threads: [unassignedFailed, ambigRemoteThread],
    bots: [dupBotA, dupBotB],
    projectKeys: {},
  });
  const dupA = ccProjects.find((p) => p.id === 'project:repo:a')!;
  const dupB = ccProjects.find((p) => p.id === 'project:repo:b')!;
  const unassigned = ccProjects.find((p) => p.id === NO_PROJECT_ID)!;

  assert.equal(dupA.threads.length, 0, 'duplicate project name does not ambiguously claim remote thread');
  assert.equal(dupB.threads.length, 0);
  assert.ok(unassigned, 'unassigned local threads get included in fleet');
  assert.equal(unassigned.threads.length, 2);

  const withHealth: ProjectWithHealth[] = ccProjects.map((project) => {
    const enrichedThreads = enrichProjectThreads({
      project,
      allThreads: [unassignedFailed, ambigRemoteThread],
      allBots: [dupBotA, dupBotB],
      attentionThreadIds: new Map(),
      workspaceStatuses: new Map(),
    });
    return { project, enrichedThreads, health: computeProjectHealth(project, enrichedThreads) };
  });

  const fleet = computeFleetOverview(withHealth, [dupBotA, dupBotB]);
  const sweep = buildSweepQueue({
    bots: [dupBotA, dupBotB],
    threads: [unassignedFailed, ambigRemoteThread],
    fleet,
    projectPathByKey: new Map(),
    sentAnswers: new Map(),
  });
  assert.equal(fleet.counts.needs, 1, 'unassigned local failed thread counted in Fleet Needs');
  assert.equal(sweep.totalActionable, 1, 'CEO Sweep never says Clear while unassigned thread needs attention');

  // Exact project key matching in threadBelongsToBotProject (never fuzzy name)
  const itemA = enrichProjectThreads({
    project: dupA,
    allBots: [dupBotA, dupBotB],
    attentionThreadIds: new Map(),
    workspaceStatuses: new Map(),
  });
  assert.equal(itemA.length, 0);
  const syntheticItemA = { ...withHealth[2].enrichedThreads[0], projectKey: 'repo:a', projectName: 'App' };
  assert.equal(threadBelongsToBotProject(syntheticItemA, dupBotA), true);
  assert.equal(threadBelongsToBotProject(syntheticItemA, dupBotB), false, 'same projectName with different projectKey does not match');
}

// --- 9. Important #5 & #12: Poller behavioral tests (deferred promises: failure retention, out-of-order, coalescing, eviction, chunking, unmount) ---
{
  const snapshots: WorkspaceStatusSnapshot[] = [];
  const calls: Array<{ targets: string[]; d: ReturnType<typeof deferred<{ ok: boolean; statuses?: Record<string, DurangoWorkspaceStatus>; error?: string }>> }> = [];

  const controller = createWorkspaceStatusController({
    chunkSize: 2,
    transport: {
      fetchBatch: (chunk) => {
        const d = deferred<{ ok: boolean; statuses?: Record<string, DurangoWorkspaceStatus>; error?: string }>();
        calls.push({ targets: chunk.map((c) => c.id), d });
        return d.promise;
      },
      fetchSingle: async ({ path }) => {
        if (path === '/ws/fail-source') {
          return {
            ok: true,
            exists: true,
            change: { changeId: 'chg_srcerr01', status: 'open', url: null, title: null, rejection: null, error: 'Source 503' },
          };
        }
        return wsStatus({ changeId: 'chg_remote01', status: 'landed', url: 'https://durango.sh/changes/chg_remote01' });
      },
    },
    onChange: (snap) => snapshots.push(snap),
  });

  // Chunking: 3 targets with chunkSize=2 makes 2 sequential chunks ([t1, t2] then [t3]) — no silent truncation!
  controller.setTargets([
    { id: 't1', path: '/ws/1' },
    { id: 't2', path: '/ws/2' },
    { id: 't3', path: '/ws/3' },
  ]);
  const r1 = controller.refresh();
  // Coalescing: calling refresh() while r1 is in flight queues ONE rerun without starting parallel batch!
  const r2 = controller.refresh();
  assert.equal(calls.length, 1, 'concurrent refresh coalesced while chunk 1 is in flight');
  assert.deepEqual(calls[0].targets, ['t1', 't2']);

  calls[0].d.resolve({
    ok: true,
    statuses: {
      t1: wsStatus({ changeId: 'chg_11111111', status: 'open' }),
      t2: wsStatus({ changeId: 'chg_22222222', status: 'open' }),
    },
  });
  await Promise.resolve();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].targets, ['t3']);
  calls[1].d.resolve({ ok: true, statuses: { t3: wsStatus({ changeId: 'chg_33333333', status: 'open' }) } });
  await Promise.all([r1, r2]);
  // Drain coalesced rerun (calls 2 & 3)
  assert.equal(calls.length, 3, 'coalesced rerun started after first finished');
  // Fail the coalesced rerun -> MUST retain last-known statuses and report staleError!
  calls[2].d.reject(new Error('IPC timeout'));
  await Promise.resolve();
  assert.equal(calls.length, 4);
  calls[3].d.resolve({ ok: false, error: 'Disk busy' });
  await new Promise((r) => setTimeout(r, 0));

  const afterFail = controller.getSnapshot();
  assert.equal(afterFail.statuses.size, 3, 'IPC failure retains all 3 last-known statuses');
  assert.ok(afterFail.staleError?.includes('IPC timeout'), 'staleError surfaced on failure');

  // Remote Source sync surfaces change.error cleanly
  const badRemote = await controller.refreshRemote({ id: 't1', path: '/ws/fail-source' });
  assert.equal(badRemote.ok, false);
  assert.equal(badRemote.error, 'Source 503');

  // Remote Source sync confirms landed, and subsequent local poll saying 'open' preserves 'landed'
  const goodRemote = await controller.refreshRemote({ id: 't1', path: '/ws/1' });
  assert.equal(goodRemote.ok, true);
  assert.equal(controller.getSnapshot().statuses.get('t1')?.change?.status, 'landed');

  // Out-of-order completion: start refresh, then supersede with refreshRemote before batch finishes
  const outOfOrder = controller.refresh();
  const staleCall = calls[calls.length - 1];
  await controller.refreshRemote({ id: 't2', path: '/ws/2' });
  staleCall.d.resolve({ ok: true, statuses: { t1: wsStatus({ changeId: 'chg_remote01', status: 'open' }), t2: wsStatus({ changeId: 'chg_remote01', status: 'open' }) } });
  await Promise.resolve();
  if (calls.length > 5) calls[calls.length - 1].d.resolve({ ok: true, statuses: { t3: wsStatus({ changeId: 'chg_33333333', status: 'open' }) } });
  await outOfOrder;
  assert.equal(controller.getSnapshot().statuses.get('t2')?.change?.status, 'landed', 'out-of-order stale poll cannot overwrite newer remote status');

  // Eviction of removed target
  controller.setTargets([{ id: 't1', path: '/ws/1' }]);
  assert.equal(controller.getSnapshot().statuses.has('t2'), false, 'removed target evicted');
  assert.equal(controller.getSnapshot().statuses.has('t1'), true);

  // Unmount safety: dispose drops in-flight completion without calling onChange
  const countBeforeDispose = snapshots.length;
  const inflight = controller.refresh();
  const lastCall = calls[calls.length - 1];
  controller.dispose();
  lastCall.d.resolve({ ok: true, statuses: { t1: wsStatus({ changeId: 'chg_after_unmount', status: 'open' }) } });
  await inflight;
  assert.equal(snapshots.length, countBeforeDispose, 'disposed controller never emits after unmount');
}

// --- 10. Starter filters & full fleet integration ---
{
  const chief = makeBot({ id: 'b-chief', name: 'Chief of Staff', role: 'primary', asked: true, needsYou: true, lastPreview: 'Ship v2?' });
  const durangoBot = makeBot({
    id: 'b-dur',
    name: 'Durango Bot',
    projectPrimary: true,
    project: { key: 'repo:durango', name: 'Durango', repoId: 'durango' },
    requests: [makeRequest({ id: 'req-1', botId: 'b-dur', threadId: 't-needs', requestId: 'ua-1', text: 'Confirm migration' })],
  });
  const projects: Project[] = [{ id: 'p-durango', name: 'Durango', path: '/repo/durango' }];
  const threads: Thread[] = [
    makeThread({
      id: 't-needs',
      projectId: 'p-durango',
      startedByBotId: 'b-dur',
      startedByBot: 'Durango Bot',
      userActions: [{ id: 'ua-1', action: 'Confirm migration', requestedAt: '2026-11-29T02:10:00.000Z' }],
    }),
    makeThread({ id: 't-you', projectId: 'p-durango', status: 'done' }),
    makeThread({ id: 't-empty-draft', projectId: 'p-durango', status: 'idle', summary: summarizeThreadMessages([]) }),
  ];
  const ccProjects = buildCommandCenterProjects({
    projects,
    threads,
    bots: [chief, durangoBot],
    projectKeys: { 'p-durango': 'repo:durango' },
  });
  const enriched = enrichProjectThreads({
    project: ccProjects[0],
    allThreads: threads,
    allBots: [chief, durangoBot],
    attentionThreadIds: new Map([['t-needs', 100]]),
    workspaceStatuses: new Map(),
  });
  const health = computeProjectHealth(ccProjects[0], enriched);
  assert.equal(health.done, 1, 'empty 0-message draft excluded from project health done count');
  assert.equal(health.drafts, 1);
  assert.deepEqual(
    projectStarterFilters(enriched).map((s) => s.key),
    ['you', 'bot:b-dur']
  );

  // Sorting by attention puts project with needs ahead of idle
  const idleProject: ProjectWithHealth = {
    project: { id: 'p-idle', name: 'Alpha Idle', path: '/tmp/idle', bots: [], bot: null, key: null, repoId: null, threads: [], local: true, unmirroredRequests: [] },
    enrichedThreads: [],
    health: computeProjectHealth(
      { id: 'p-idle', name: 'Alpha Idle', path: '/tmp/idle', bots: [], bot: null, key: null, repoId: null, threads: [], local: true, unmirroredRequests: [] },
      []
    ),
  };
  const sorted = sortProjectsForCommandCenter([idleProject, { project: ccProjects[0], enrichedThreads: enriched, health }], 'attention');
  assert.equal(sorted[0].project.id, 'p-durango');
}

// --- 11. Structural bot poll diffing & openFiles selector caching ---
{
  const botA = makeBot({
    id: 'b-diff',
    name: 'Diff Bot',
    project: { key: 'repo:durango', name: 'Durango', repoId: 'durango' },
    replies: ['Yes', 'No'],
    requests: [makeRequest({ id: 'r1', botId: 'b-diff', threadId: 't1', requestId: 'u1', text: 'Ship?' })],
  });
  const botASame = makeBot({
    id: 'b-diff',
    name: 'Diff Bot',
    project: { key: 'repo:durango', name: 'Durango', repoId: 'durango' },
    replies: ['Yes', 'No'],
    requests: [makeRequest({ id: 'r1', botId: 'b-diff', threadId: 't1', requestId: 'u1', text: 'Ship?' })],
  });
  assert.equal(sameDesktopBot(botA, botASame), true);
  assert.equal(sameDesktopBot(botA, { ...botASame, unread: 1 }), false);
  assert.equal(sameDesktopBot(botA, { ...botASame, replies: ['Yes'] }), false);
  assert.equal(
    sameDesktopBot(botA, {
      ...botASame,
      requests: [makeRequest({ id: 'r1', botId: 'b-diff', threadId: 't1', requestId: 'u1', text: 'Changed?' })],
    }),
    false
  );
  assert.equal(sameBotThreadRequests(botA.requests, botASame.requests), true);

  const liveA = [{ messageId: 'm1', place: 'main', content: 'Hi', activeTool: null, seq: 1, firstSeq: 1 }];
  const liveASame = [{ messageId: 'm1', place: 'main', content: 'Hi', activeTool: null, seq: 1, firstSeq: 1 }];
  assert.equal(sameDesktopBotLiveList(liveA, liveASame), true);
  assert.equal(sameDesktopBotLiveList(liveA, [{ ...liveASame[0], content: 'Hi!' }]), false);

  const openFiles = [
    { path: '/repo/a.ts', isDirty: false },
    { path: '/repo/b.ts', isDirty: true },
  ];
  const paths1 = selectOpenFilePaths({ openFiles });
  const paths2 = selectOpenFilePaths({ openFiles });
  assert.strictEqual(paths1, paths2, 'same openFiles identity returns cached paths array');
  assert.deepEqual(paths1, ['/repo/a.ts', '/repo/b.ts']);

  const sigs1 = selectOpenFileShellSignatures({ openFiles });
  const sigs2 = selectOpenFileShellSignatures({ openFiles });
  assert.strictEqual(sigs1, sigs2, 'same openFiles identity returns cached shell signatures array');
  const nextOpenFiles = [openFiles[0], { path: '/repo/b.ts', isDirty: false }];
  const sigs3 = selectOpenFileShellSignatures({ openFiles: nextOpenFiles });
  assert.notStrictEqual(sigs3, sigs1);
  assert.notDeepEqual(sigs3, sigs1);
}

console.log('command center engine: ok');
