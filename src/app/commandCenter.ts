import { NO_PROJECT_ID, NO_PROJECT_NAME, type Project, type Thread, type ThreadTranscript } from '../store';
import { formatOutcomePreview } from '../thread-shell.js';
import type { DurangoWorkspaceStatus } from '../types';
import { botIsWorking, projectBotsFor, resolveThreadStarter, type DesktopBot, type ThreadStarter } from './bots';
import { sortProjectBots } from './botOrder';
import {
  botNeedsYouCards,
  cardNeedsYou,
  type BotNeedsYouCard,
  type BotThreadRequest,
  type SentBotAnswer,
} from './botThreadRequests';
import { sortProjectsByLatestThreadStart } from './projectOrder';
import { compareSidebarV2Recent, formatWorkedDuration, threadSidebarTone } from './threadLists';
import { getThreadActivityTime } from './time';

// Pure state derivation for the Projects Command Center, Project Delivery Pipeline,
// Bot Active Work / Fleet Radar rail, and CEO Sweep / Inbox queue.
// No React or Electron imports — 100% unit-testable.

export type ThreadPipelineStage = 'needs' | 'working' | 'ready' | 'done' | 'draft' | 'snoozed' | 'settled';

export type ProjectSortMode = 'attention' | 'recent' | 'name';

export const TERMINAL_CHANGE_STATUSES = new Set(['landed', 'archived', 'abandoned'] as const);

export type ThreadChangeInfo = {
  changeId: string;
  status: 'open' | 'queued' | 'landed' | 'archived' | 'abandoned' | null;
  url: string | null;
  title: string | null;
  rejection: string | null;
  landing: boolean;
  checksPassed: boolean;
  checkedTargets: string[];
  conflictCount: number;
  updatedAt: string | null;
  isOpen: boolean;
  isQueued: boolean;
  isLanded: boolean;
  isArchived: boolean;
  isAbandoned: boolean;
  /** True when the change is still active/in-flight (open or queued) and belongs in the Ready-to-ship pipeline column. */
  isReadyToShip: boolean;
  /** True when this info came from persisted `thread.lastKnownChange` after workspace cleanup. */
  fromPersistedRecord: boolean;
};

export type RemoteShipTarget = {
  botId: string;
  botName: string;
  hostThreadId: string | null;
  machineName: string;
};

export type ShipEligibility = {
  eligible: boolean;
  mode: 'local' | 'remote-bot' | 'none';
  reason?: string;
};

export type CommandCenterProject = {
  /** Store project id for local projects, `NO_PROJECT_ID` for unassigned local threads, or `project:<projectKey>` for remote-only projects. */
  id: string;
  name: string;
  path: string | null;
  bots: DesktopBot[];
  bot: DesktopBot | null;
  key: string | null;
  repoId: string | null;
  threads: Thread[];
  local: boolean;
  /** True for the synthetic General container holding unassigned (`NO_PROJECT_ID`) local threads. */
  isUnassigned?: boolean;
  /** Pending requests on this project's bots whose thread is not mirrored on this computer. */
  unmirroredRequests: BotThreadRequest[];
};

export type EnrichedThread = {
  thread: Thread;
  projectId: string;
  projectName: string;
  projectPath: string | null;
  projectKey: string | null;
  isRemoteMirror: boolean;
  machineName: string | null;
  stage: ThreadPipelineStage;
  starter: ThreadStarter;
  /** Stable filter key: 'you', 'durango', `bot:${id}`, or `botname:${lowerName}`. */
  starterKey: string;
  starterLabel: string;
  change: ThreadChangeInfo | null;
  /** Canonical owning thread id for `change` (null when ownership is ambiguous or absent). */
  changeOwnerThreadId: string | null;
  /** True when multiple threads share a workspace and no single canonical owner can be established. */
  changeOwnerAmbiguous: boolean;
  /** Delivery target when shipping a mirrored remote thread via a bot relay. */
  remoteShipTarget: RemoteShipTarget | null;
  /** Unified ship eligibility used across all Command Center, Pipeline, Radar, and Sweep views. */
  shipEligibility: ShipEligibility;
  preview: string;
  activityAt: number;
  botRequest: BotThreadRequest | null;
};

export type ProjectHealth = {
  needs: number;
  working: number;
  ready: number;
  done: number;
  drafts: number;
  landedUnsettled: number;
  snoozed: number;
  settled: number;
  totalOpen: number;
  mirroredThreads: number;
  remoteRequests: number;
  workingBots: number;
  needsYouBots: number;
  latestActivityAt: number;
  latestSummary: string | null;
  attentionScore: number;
};

export type FleetOverview = {
  counts: {
    needs: number;
    ready: number;
    working: number;
    done: number;
    landedUnsettled: number;
    botAsks: number;
  };
  itemsByStage: {
    needs: EnrichedThread[];
    ready: EnrichedThread[];
    working: EnrichedThread[];
    done: EnrichedThread[];
  };
  unmirroredRequests: Array<{
    request: BotThreadRequest;
    bot: DesktopBot;
    projectId: string;
    projectName: string;
  }>;
  landedUnsettledThreads: EnrichedThread[];
};

export type BotWorkSummary = {
  needsCount: number;
  readyCount: number;
  workingCount: number;
  doneCount: number;
  openChangeCount: number;
  /** Active threads prioritized for compact previews (needs -> ready -> working -> unseen done). */
  activeThreads: EnrichedThread[];
  needsThreads: EnrichedThread[];
  readyThreads: EnrichedThread[];
  workingThreads: EnrichedThread[];
  recentDoneThreads: EnrichedThread[];
};

export type SweepBotGroup = {
  bot: DesktopBot;
  projectName: string | null;
  projectPath: string | null;
  cards: BotNeedsYouCard[];
  activeCount: number;
};

export type SweepBotAsk = {
  bot: DesktopBot;
  projectName: string | null;
  projectPath: string | null;
  preview: string;
};

export type SweepQueue = {
  totalActionable: number;
  needsCount: number;
  botAskCount: number;
  readyCount: number;
  botRequestGroups: SweepBotGroup[];
  standaloneNeedsThreads: EnrichedThread[];
  botAsks: SweepBotAsk[];
  readyToShip: EnrichedThread[];
  landedUnsettled: EnrichedThread[];
};

export type WorkspaceOwnership = {
  ownerThreadId: string | null;
  ambiguous: boolean;
};

const normalizeName = (value: string | null | undefined) => (value ?? '').trim().toLowerCase();
const normalizeWorkspacePath = (value: string) => value.replace(/[\\/]+$/, '');

export const starterKeyOf = (starter: ThreadStarter): string => {
  if (starter.kind === 'you') return 'you';
  if (starter.kind === 'durango') return 'durango';
  if (starter.bot?.id) return `bot:${starter.bot.id}`;
  return `botname:${normalizeName(starter.name)}`;
};

export const starterLabelOf = (starter: ThreadStarter): string => {
  if (starter.kind === 'you') return 'You';
  if (starter.kind === 'durango') return 'Durango';
  return starter.name;
};

/**
 * Resolves the canonical owning thread for every shared Durango workspace path.
 * Branched threads inherit their source's `durangoWorkspace` (`thread-branching.ts`),
 * so we attribute the workspace's change ONLY to the originating non-branched
 * thread (or mark ownership ambiguous if multiple roots / sibling branches compete
 * with no unique source thread).
 */
export const resolveWorkspaceOwnership = (threads: readonly Thread[]): Map<string, WorkspaceOwnership> => {
  const groups = new Map<string, Thread[]>();
  for (const thread of threads) {
    if (thread.parentThreadId || !thread.durangoWorkspace?.path) continue;
    const key = normalizeWorkspacePath(thread.durangoWorkspace.path);
    const list = groups.get(key) ?? [];
    list.push(thread);
    groups.set(key, list);
  }

  const ownership = new Map<string, WorkspaceOwnership>();
  for (const [pathKey, group] of groups) {
    if (group.length === 1) {
      ownership.set(pathKey, { ownerThreadId: group[0].id, ambiguous: false });
      continue;
    }
    const groupIds = new Set(group.map((thread) => thread.id));
    // Primary roots: threads in this workspace that did NOT branch from another thread.
    const unbranched = group.filter((thread) => !thread.branchedFromThreadId);
    if (unbranched.length === 1) {
      ownership.set(pathKey, { ownerThreadId: unbranched[0].id, ambiguous: false });
      continue;
    }
    if (unbranched.length > 1) {
      // Multiple unrelated non-branched threads point at the same workspace path: ambiguous.
      ownership.set(pathKey, { ownerThreadId: null, ambiguous: true });
      continue;
    }
    // Every remaining thread in the group is a branch (e.g. original source was deleted).
    // Check if there is a single ancestor within the group that all others branched from.
    const topBranches = group.filter((thread) => !thread.branchedFromThreadId || !groupIds.has(thread.branchedFromThreadId));
    if (topBranches.length === 1) {
      ownership.set(pathKey, { ownerThreadId: topBranches[0].id, ambiguous: false });
    } else {
      ownership.set(pathKey, { ownerThreadId: null, ambiguous: true });
    }
  }
  return ownership;
};

/**
 * Normalizes a workspace status response (and persisted terminal `thread.lastKnownChange`
 * after post-land workspace cleanup) into crisp change metadata, or null if no change exists.
 */
export const resolveThreadChangeInfo = (
  status: DurangoWorkspaceStatus | null | undefined,
  thread?: Pick<Thread, 'durangoWorkspace' | 'lastKnownChange'>
): ThreadChangeInfo | null => {
  if (status?.ok && status.change?.changeId) {
    const change = status.change;
    const rawStatus = change.status ?? null;
    const landing = status.landing === true;
    const isQueued = rawStatus === 'queued' || landing;
    const isLanded = rawStatus === 'landed';
    const isArchived = rawStatus === 'archived';
    const isAbandoned = rawStatus === 'abandoned';
    const isOpen = (rawStatus === 'open' || rawStatus === null) && !isQueued && !isLanded && !isArchived && !isAbandoned;
    return {
      changeId: change.changeId,
      status: rawStatus,
      url: change.url ?? null,
      title: change.title ?? null,
      rejection: change.rejection ?? null,
      landing,
      checksPassed: change.checksPassed === true,
      checkedTargets: Array.isArray(change.checkedTargets) ? change.checkedTargets : [],
      conflictCount: typeof change.conflictCount === 'number' ? change.conflictCount : 0,
      updatedAt: change.updatedAt ?? null,
      isOpen,
      isQueued,
      isLanded,
      isArchived,
      isAbandoned,
      isReadyToShip: isOpen || isQueued,
      fromPersistedRecord: false,
    };
  }

  // Workspace directory was cleaned up (e.g. post-land prune) or unattached:
  // retain ONLY confirmed terminal statuses (never assume a missing directory merged,
  // and never surface a stale persisted 'open' as ready to ship once its workspace is gone).
  const persisted = thread?.lastKnownChange;
  if (persisted?.changeId && (persisted.status === 'landed' || persisted.status === 'archived' || persisted.status === 'abandoned')) {
    return {
      changeId: persisted.changeId,
      status: persisted.status,
      url: persisted.url ?? null,
      title: persisted.title ?? null,
      rejection: null,
      landing: false,
      checksPassed: false,
      checkedTargets: [],
      conflictCount: 0,
      updatedAt: persisted.updatedAt ?? null,
      isOpen: false,
      isQueued: false,
      isLanded: persisted.status === 'landed',
      isArchived: persisted.status === 'archived',
      isAbandoned: persisted.status === 'abandoned',
      isReadyToShip: false,
      fromPersistedRecord: true,
    };
  }

  return null;
};

/** True when a thread is an untouched 0-message idle draft that should not inflate Done counts. */
export const isUntouchedDraftThread = (thread: Thread, change: ThreadChangeInfo | null): boolean =>
  !thread.settledAt &&
  !thread.snoozedAt &&
  thread.status === 'idle' &&
  !thread.summary.hasUserMessage &&
  thread.summary.messageCount === 0 &&
  !thread.finishedUnseenAt &&
  !thread.userActions?.length &&
  !change;

/** Classifies a thread into its real delivery pipeline stage. */
export const classifyThreadStage = ({
  thread,
  hasAttention,
  hasActiveBotRequest,
  change,
}: {
  thread: Thread;
  hasAttention: boolean;
  hasActiveBotRequest: boolean;
  change: ThreadChangeInfo | null;
}): ThreadPipelineStage => {
  if (thread.settledAt) return 'settled';
  if (thread.snoozedAt) return 'snoozed';
  if (hasAttention || hasActiveBotRequest || thread.status === 'error' || threadSidebarTone(thread, false) === 'attention') {
    return 'needs';
  }
  if (thread.status === 'running') return 'working';
  if (change?.isReadyToShip) return 'ready';
  if (isUntouchedDraftThread(thread, change)) return 'draft';
  return 'done';
};

/**
 * Single authoritative ship-eligibility predicate shared by Projects Command
 * Center, Project Delivery Pipeline, Changes tab, Fleet Radar, and CEO Sweep.
 */
export const getThreadShipEligibility = ({
  thread,
  stage,
  change,
  changeOwnerThreadId,
  changeOwnerAmbiguous,
  isRemoteMirror,
  remoteShipTarget,
}: {
  thread: Thread;
  stage: ThreadPipelineStage;
  change: ThreadChangeInfo | null;
  changeOwnerThreadId: string | null;
  changeOwnerAmbiguous: boolean;
  isRemoteMirror: boolean;
  remoteShipTarget: RemoteShipTarget | null;
}): ShipEligibility => {
  if (!change) return { eligible: false, mode: 'none', reason: 'No open change in this workspace' };
  if (change.isLanded) return { eligible: false, mode: 'none', reason: 'Already landed' };
  if (change.isArchived) return { eligible: false, mode: 'none', reason: 'Change is archived' };
  if (change.isAbandoned) return { eligible: false, mode: 'none', reason: 'Change is abandoned' };
  if (change.landing || change.isQueued) {
    return { eligible: false, mode: 'none', reason: 'Already queued on the landing train' };
  }
  if (!change.isOpen) return { eligible: false, mode: 'none', reason: 'Change is not open' };
  if (change.conflictCount > 0) {
    return {
      eligible: false,
      mode: 'none',
      reason: `${change.conflictCount} conflict file${change.conflictCount === 1 ? '' : 's'} — resolve in thread first`,
    };
  }
  if (change.rejection) {
    return { eligible: false, mode: 'none', reason: `Sent back: ${change.rejection}` };
  }
  if (changeOwnerAmbiguous || !changeOwnerThreadId || changeOwnerThreadId !== thread.id) {
    return {
      eligible: false,
      mode: 'none',
      reason: changeOwnerAmbiguous
        ? 'Multiple threads share this workspace — open the owning thread to ship'
        : 'Inherited workspace — ship from the originating thread',
    };
  }
  if (stage === 'working' || thread.status === 'running') {
    return { eligible: false, mode: 'none', reason: 'Wait for the running turn to finish before shipping' };
  }
  if (stage === 'needs' || thread.status === 'error') {
    return { eligible: false, mode: 'none', reason: 'Resolve pending request or error before shipping' };
  }
  if (stage === 'settled') {
    return { eligible: false, mode: 'none', reason: 'Reopen thread before shipping' };
  }
  if (isRemoteMirror) {
    if (remoteShipTarget) {
      return { eligible: true, mode: 'remote-bot' };
    }
    return {
      eligible: false,
      mode: 'none',
      reason: `Runs on ${thread.remote?.machineName ?? 'another computer'} with no bot relay — open the thread to ship`,
    };
  }
  return { eligible: true, mode: 'local' };
};

const plainTextSnippet = (raw: string | null | undefined, max = 160): string | null => {
  const formatted = formatOutcomePreview(raw, max);
  return formatted ?? null;
};

export const liveTranscriptPreview = (transcript: ThreadTranscript | undefined, stage: ThreadPipelineStage): string | null => {
  if (!transcript?.messages?.length) return null;
  if (stage === 'working') {
    for (let i = transcript.messages.length - 1; i >= 0; i -= 1) {
      const msg = transcript.messages[i];
      if (msg.kind === 'agent-run' && msg.status === 'running') {
        const status = plainTextSnippet(msg.statusText, 120);
        if (status) return status;
        const latestActivity = msg.activities?.at(-1);
        const activity = plainTextSnippet(latestActivity?.title, 120);
        if (activity) return activity;
        break;
      }
    }
    return null;
  }
  for (let i = transcript.messages.length - 1; i >= 0; i -= 1) {
    const msg = transcript.messages[i];
    if (msg.role === 'agent' && msg.status !== 'running') {
      const body = plainTextSnippet(msg.content, 160) ?? (msg.status === 'error' ? plainTextSnippet(msg.statusText, 160) : null);
      if (body) return body;
    }
  }
  for (let i = transcript.messages.length - 1; i >= 0; i -= 1) {
    const msg = transcript.messages[i];
    if (msg.role === 'user') {
      const body = plainTextSnippet(msg.content, 160);
      if (body) return body;
    }
  }
  return null;
};

/** Derives a crisp, outcome-first 1-line preview for a thread row or board card. */
export const deriveThreadPreview = ({
  thread,
  stage,
  change,
  botRequest,
  transcript,
  now = Date.now(),
}: {
  thread: Thread;
  stage: ThreadPipelineStage;
  change: ThreadChangeInfo | null;
  botRequest: BotThreadRequest | null;
  transcript?: ThreadTranscript;
  now?: number;
}): string => {
  const summaryOutcome = thread.summary.outcomePreview ?? liveTranscriptPreview(transcript, stage);

  if (stage === 'needs') {
    const pendingAction = thread.userActions?.[0];
    if (pendingAction) {
      const text = pendingAction.secret
        ? pendingAction.secret.reason || `Secret requested: ${pendingAction.secret.label}`
        : pendingAction.action;
      const snippet = plainTextSnippet(text, 150);
      if (snippet) return snippet;
    }
    if (botRequest) {
      const snippet = plainTextSnippet(botRequest.secretLabel ? `${botRequest.secretLabel}: ${botRequest.text}` : botRequest.text, 150);
      if (snippet) return snippet;
    }
    if (thread.status === 'error') {
      return summaryOutcome ? `Failed: ${summaryOutcome}` : 'Run failed — open to inspect';
    }
    return 'Waiting on your answer or approval';
  }

  if (stage === 'working') {
    const elapsed = thread.summary.workingSince
      ? formatWorkedDuration(Math.max(0, now - thread.summary.workingSince))
      : null;
    const liveActivity = liveTranscriptPreview(transcript, 'working');
    if (liveActivity) {
      return elapsed ? `Working ${elapsed} · ${liveActivity}` : liveActivity;
    }
    if (change?.landing) {
      return `Landing ${change.changeId}…`;
    }
    return elapsed ? `Working for ${elapsed}` : 'Working…';
  }

  if (stage === 'ready') {
    if (change?.rejection) {
      return `Sent back: ${plainTextSnippet(change.rejection, 140) ?? change.rejection}`;
    }
    if (change?.conflictCount) {
      return `${change.conflictCount} conflict file${change.conflictCount === 1 ? '' : 's'} — resolve in thread before shipping`;
    }
    if (change?.landing || change?.isQueued) {
      return `Landing ${change.changeId} on the train…`;
    }
    if (summaryOutcome) return summaryOutcome;
    if (change?.title && normalizeName(change.title) !== normalizeName(thread.title)) {
      return change.title;
    }
    return change?.checksPassed ? 'Checks passed · ready to review & ship' : 'Open change · ready to review & ship';
  }

  if (stage === 'draft') {
    return 'Draft — no messages yet';
  }

  if (stage === 'done') {
    if (thread.summary.lastAgentRun?.status === 'stopped') {
      return summaryOutcome ? `Stopped · ${summaryOutcome}` : 'Stopped — open to resume';
    }
    if (summaryOutcome) return summaryOutcome;
    if (change?.isLanded) return `Landed ${change.changeId} · ready to settle`;
    if (change?.isArchived) return `Archived ${change.changeId}`;
    if (change?.isAbandoned) return `Abandoned ${change.changeId}`;
    if (thread.finishedUnseenAt) return 'Finished · ready to review';
    return 'Finished';
  }

  if (stage === 'snoozed') {
    return summaryOutcome ? `Snoozed · ${summaryOutcome}` : 'Snoozed';
  }

  return summaryOutcome ?? 'Settled';
};

/**
 * Builds the full list of Command Center projects (local projects + remote-only
 * projects with bots + synthetic General entry for unassigned `NO_PROJECT_ID`
 * local threads so no actionable thread ever falls through the cracks).
 */
export const buildCommandCenterProjects = ({
  projects,
  threads,
  bots,
  projectKeys,
  sentAnswers,
}: {
  projects: readonly Project[];
  threads: readonly Thread[];
  bots: readonly DesktopBot[];
  projectKeys: Record<string, string>;
  sentAnswers?: ReadonlyMap<string, SentBotAnswer>;
}): CommandCenterProject[] => {
  const rootThreads = threads.filter((thread) => !thread.parentThreadId);
  const threadsByLocalProject = new Map<string, Thread[]>();
  const claimedThreadIds = new Set<string>();
  const localProjectIds = new Set(projects.map((project) => project.id));

  for (const thread of rootThreads) {
    if (!localProjectIds.has(thread.projectId)) continue;
    claimedThreadIds.add(thread.id);
    const list = threadsByLocalProject.get(thread.projectId) ?? [];
    list.push(thread);
    threadsByLocalProject.set(thread.projectId, list);
  }
  for (const list of threadsByLocalProject.values()) {
    list.sort((a, b) => getThreadActivityTime(b).getTime() - getThreadActivityTime(a).getTime());
  }

  const isRequestActive = (request: BotThreadRequest) => {
    if (request.status === 'resolved' || request.status === 'answering') return false;
    const key = `${request.threadId}:${request.requestId}`;
    if (sentAnswers?.has(key) && request.kind !== 'input') return false;
    return true;
  };

  const here: CommandCenterProject[] = sortProjectsByLatestThreadStart([...projects], rootThreads).map((project) => {
    const key = projectKeys[project.id] ?? null;
    const projectBots = projectBotsFor([...bots], key ?? undefined);
    const repoId = projectBots.find((candidate) => candidate.project?.repoId)?.project?.repoId ?? null;
    const localThreads = threadsByLocalProject.get(project.id) ?? [];
    const localThreadIds = new Set<string>();
    for (const thread of localThreads) {
      localThreadIds.add(thread.id);
      if (thread.remote?.threadId) localThreadIds.add(thread.remote.threadId);
    }
    const unmirroredRequests: BotThreadRequest[] = [];
    const seenReq = new Set<string>();
    for (const bot of projectBots) {
      for (const req of bot.requests ?? []) {
        if (!isRequestActive(req) || localThreadIds.has(req.threadId)) continue;
        const reqKey = `${req.threadId}:${req.requestId}`;
        if (seenReq.has(reqKey)) continue;
        seenReq.add(reqKey);
        unmirroredRequests.push(req);
      }
    }
    return {
      id: project.id,
      name: project.name,
      path: project.path,
      bots: projectBots,
      bot: projectBots[0] ?? null,
      key,
      repoId,
      threads: localThreads,
      local: true,
      unmirroredRequests,
    };
  });

  const shownKeys = new Set(here.map((entry) => entry.key).filter((key): key is string => Boolean(key)));
  const remoteByKey = new Map<string, CommandCenterProject>();
  for (const bot of bots) {
    if (!bot.project || shownKeys.has(bot.project.key)) continue;
    const key = bot.project.key;
    let entry = remoteByKey.get(key);
    if (!entry) {
      entry = {
        id: `project:${key}`,
        name: bot.project.name,
        path: null,
        bots: [],
        bot: null,
        key,
        repoId: bot.project.repoId ?? null,
        threads: [],
        local: false,
        unmirroredRequests: [],
      };
      remoteByKey.set(key, entry);
    }
    entry.bots.push(bot);
  }

  // Count project names across ALL projects so name fallback only matches when unambiguous.
  const nameCounts = new Map<string, number>();
  for (const entry of [...here, ...remoteByKey.values()]) {
    const norm = normalizeName(entry.name);
    if (norm) nameCounts.set(norm, (nameCounts.get(norm) ?? 0) + 1);
  }

  // Unclaimed mirrored threads (typically filed under NO_PROJECT_ID when the
  // remote project isn't open on this computer).
  const unclaimedRemoteThreads = rootThreads.filter(
    (thread) => !claimedThreadIds.has(thread.id) && Boolean(thread.remote)
  );

  const elsewhere = [...remoteByKey.values()].map((entry) => {
    entry.bots = sortProjectBots(entry.bots);
    entry.bot = entry.bots[0] ?? null;
    const entryBotIds = new Set(entry.bots.map((candidate) => candidate.id));
    const entryNameNorm = normalizeName(entry.name);
    const nameIsUnique = entryNameNorm.length > 0 && nameCounts.get(entryNameNorm) === 1;
    const matchedThreads: Thread[] = [];
    for (const thread of unclaimedRemoteThreads) {
      if (claimedThreadIds.has(thread.id)) continue;
      // 1. Exact bot starter id
      const byBot = Boolean(thread.startedByBotId && entryBotIds.has(thread.startedByBotId));
      // 2. Exact repo/key match if host projectId carries it
      const byExactId = Boolean(
        thread.remote?.projectId &&
          ((entry.repoId && thread.remote.projectId === entry.repoId) || (entry.key && thread.remote.projectId === entry.key))
      );
      // 3. Unambiguous project name fallback
      const byUniqueName = Boolean(
        nameIsUnique && thread.remote?.projectName && normalizeName(thread.remote.projectName) === entryNameNorm
      );
      if (byBot || byExactId || byUniqueName) {
        claimedThreadIds.add(thread.id);
        matchedThreads.push(thread);
      }
    }
    matchedThreads.sort((a, b) => getThreadActivityTime(b).getTime() - getThreadActivityTime(a).getTime());
    entry.threads = matchedThreads;

    const mirroredIds = new Set<string>();
    for (const thread of matchedThreads) {
      mirroredIds.add(thread.id);
      if (thread.remote?.threadId) mirroredIds.add(thread.remote.threadId);
    }
    const seenReq = new Set<string>();
    for (const bot of entry.bots) {
      for (const req of bot.requests ?? []) {
        if (!isRequestActive(req) || mirroredIds.has(req.threadId)) continue;
        const reqKey = `${req.threadId}:${req.requestId}`;
        if (seenReq.has(reqKey)) continue;
        seenReq.add(reqKey);
        entry.unmirroredRequests.push(req);
      }
    }
    return entry;
  });

  // Unassigned local threads (NO_PROJECT_ID) & any still-unclaimed remote mirrors:
  // keep them visible so Fleet Inbox never falsely reports "Clear" while one needs you.
  const unassignedThreads = rootThreads
    .filter((thread) => !claimedThreadIds.has(thread.id))
    .sort((a, b) => getThreadActivityTime(b).getTime() - getThreadActivityTime(a).getTime());

  const standaloneBots = bots.filter((bot) => bot.role !== 'primary' && !bot.project);
  const unassignedEntry: CommandCenterProject[] =
    unassignedThreads.length > 0
      ? [
          {
            id: NO_PROJECT_ID,
            name: NO_PROJECT_NAME,
            path: null,
            bots: standaloneBots,
            bot: standaloneBots[0] ?? null,
            key: null,
            repoId: null,
            threads: unassignedThreads,
            local: true,
            isUnassigned: true,
            unmirroredRequests: [],
          },
        ]
      : [];

  return [...here, ...elsewhere, ...unassignedEntry];
};

/** Indexes active BotThreadRequests by their threadId (both local and remote ids). */
const indexActiveBotRequests = (
  bots: readonly DesktopBot[],
  sentAnswers?: ReadonlyMap<string, SentBotAnswer>
): Map<string, BotThreadRequest> => {
  const map = new Map<string, BotThreadRequest>();
  for (const bot of bots) {
    for (const req of bot.requests ?? []) {
      if (req.status === 'resolved' || req.status === 'answering') continue;
      const key = `${req.threadId}:${req.requestId}`;
      if (sentAnswers?.has(key) && req.kind !== 'input') continue;
      if (!map.has(req.threadId)) map.set(req.threadId, req);
    }
  }
  return map;
};

/** Enriches all threads in a project with stage, ownership-checked change info, ship eligibility, and outcome preview. */
export const enrichProjectThreads = ({
  project,
  allThreads,
  allBots,
  attentionThreadIds,
  workspaceStatuses,
  workspaceOwnership,
  transcripts,
  sentAnswers,
  now = Date.now(),
}: {
  project: CommandCenterProject;
  /** Full root threads list (used to resolve workspace ownership across branches if `workspaceOwnership` wasn't precomputed). */
  allThreads?: readonly Thread[];
  allBots: readonly DesktopBot[];
  attentionThreadIds: ReadonlyMap<string, number>;
  workspaceStatuses: ReadonlyMap<string, DurangoWorkspaceStatus>;
  workspaceOwnership?: ReadonlyMap<string, WorkspaceOwnership>;
  transcripts?: Record<string, ThreadTranscript>;
  sentAnswers?: ReadonlyMap<string, SentBotAnswer>;
  now?: number;
}): EnrichedThread[] => {
  const ownership = workspaceOwnership ?? resolveWorkspaceOwnership(allThreads ?? project.threads);
  const requestByThread = indexActiveBotRequests(allBots, sentAnswers);
  const compareRecent = compareSidebarV2Recent(attentionThreadIds);

  return [...project.threads]
    .sort(compareRecent)
    .map((thread) => {
      const starter = resolveThreadStarter(thread, allBots, project.bots);
      const wsPathKey = thread.durangoWorkspace?.path ? normalizeWorkspacePath(thread.durangoWorkspace.path) : null;
      const wsOwner = wsPathKey ? ownership.get(wsPathKey) : undefined;
      const isWorkspaceOwner = !wsPathKey || !wsOwner || (!wsOwner.ambiguous && wsOwner.ownerThreadId === thread.id);
      const changeOwnerAmbiguous = Boolean(wsPathKey && wsOwner?.ambiguous);

      // Only the owning thread (or an ambiguous workspace shown non-shippable on its
      // threads) gets live workspace change attribution. A non-owning branch never
      // steals or duplicates the source thread's open change.
      const rawStatus = wsPathKey
        ? isWorkspaceOwner || changeOwnerAmbiguous
          ? workspaceStatuses.get(thread.id)
          : undefined
        : workspaceStatuses.get(thread.id);
      const change = resolveThreadChangeInfo(rawStatus, isWorkspaceOwner ? thread : undefined);
      const changeOwnerThreadId = change
        ? wsPathKey && wsOwner
          ? wsOwner.ownerThreadId
          : thread.id
        : null;

      const botRequest =
        requestByThread.get(thread.id) ??
        (thread.remote?.threadId ? requestByThread.get(thread.remote.threadId) : undefined) ??
        null;

      const isRemoteMirror = Boolean(thread.remote);
      const relayBot = (starter.kind === 'bot' ? starter.bot : null) ?? project.bot ?? null;
      const remoteShipTarget: RemoteShipTarget | null =
        isRemoteMirror && relayBot
          ? {
              botId: relayBot.id,
              botName: relayBot.name,
              hostThreadId: thread.remote?.threadId ?? null,
              machineName: thread.remote?.machineName ?? 'another computer',
            }
          : null;

      const stage = classifyThreadStage({
        thread,
        hasAttention: attentionThreadIds.has(thread.id),
        hasActiveBotRequest: Boolean(botRequest),
        // Non-owning branches (and ambiguous-owner threads that aren't the clear owner)
        // don't double-count in Ready-to-ship if another thread already owns it.
        change: isWorkspaceOwner || changeOwnerAmbiguous ? change : null,
      });

      const shipEligibility = getThreadShipEligibility({
        thread,
        stage,
        change,
        changeOwnerThreadId,
        changeOwnerAmbiguous,
        isRemoteMirror,
        remoteShipTarget,
      });

      const preview = deriveThreadPreview({
        thread,
        stage,
        change,
        botRequest,
        transcript: transcripts?.[thread.id],
        now,
      });

      return {
        thread,
        projectId: project.id,
        projectName: project.name,
        projectPath: project.path,
        projectKey: project.key,
        isRemoteMirror,
        machineName: thread.remote?.machineName ?? null,
        stage,
        starter,
        starterKey: starterKeyOf(starter),
        starterLabel: starterLabelOf(starter),
        change,
        changeOwnerThreadId,
        changeOwnerAmbiguous,
        remoteShipTarget,
        shipEligibility,
        preview,
        activityAt: getThreadActivityTime(thread).getTime(),
        botRequest,
      };
    });
};

/** Computes live health counts and priority score for one project. */
export const computeProjectHealth = (
  project: CommandCenterProject,
  enrichedThreads: readonly EnrichedThread[]
): ProjectHealth => {
  let needs = 0;
  let working = 0;
  let ready = 0;
  let done = 0;
  let drafts = 0;
  let landedUnsettled = 0;
  let snoozed = 0;
  let settled = 0;
  let mirroredThreads = 0;
  let latestActivityAt = 0;
  let latestSummary: string | null = null;
  const countedReadyChanges = new Set<string>();

  for (const item of enrichedThreads) {
    if (item.isRemoteMirror) mirroredThreads += 1;
    if (item.activityAt > latestActivityAt) {
      latestActivityAt = item.activityAt;
      if (item.stage !== 'settled' && item.stage !== 'draft') {
        latestSummary = `${item.thread.title || 'Thread'} — ${item.preview}`;
      }
    }
    switch (item.stage) {
      case 'needs':
        needs += 1;
        break;
      case 'working':
        working += 1;
        break;
      case 'ready':
        // Deduplicate by changeId if ambiguous ownership showed multiple rows for one change.
        if (item.change?.changeId) {
          if (!countedReadyChanges.has(item.change.changeId)) {
            countedReadyChanges.add(item.change.changeId);
            ready += 1;
          }
        } else {
          ready += 1;
        }
        break;
      case 'done':
        done += 1;
        if (item.change?.isLanded && !item.changeOwnerAmbiguous) landedUnsettled += 1;
        break;
      case 'draft':
        drafts += 1;
        break;
      case 'snoozed':
        snoozed += 1;
        break;
      case 'settled':
        settled += 1;
        break;
    }
  }

  for (const bot of project.bots) {
    if (bot.lastActivityAt > latestActivityAt) latestActivityAt = bot.lastActivityAt;
  }

  const remoteRequests = project.unmirroredRequests.length;
  const workingBots = project.bots.filter((bot) => botIsWorking(bot)).length;
  const needsYouBots = project.bots.filter((bot) => bot.needsYou).length;
  const effectiveNeeds = needs + remoteRequests;
  const totalOpen = effectiveNeeds + working + ready + done;

  // Priority weight: blockers first, then ready-to-ship, then active work, then open done.
  const attentionScore =
    (effectiveNeeds > 0 || needsYouBots > 0 ? 10_000 + (effectiveNeeds + needsYouBots) * 100 : 0) +
    (ready > 0 ? 1_000 + ready * 20 : 0) +
    (working > 0 || workingBots > 0 ? 100 + (working + workingBots) * 10 : 0) +
    (done > 0 ? 10 + Math.min(done, 9) : 0);

  return {
    needs: effectiveNeeds,
    working,
    ready,
    done,
    drafts,
    landedUnsettled,
    snoozed,
    settled,
    totalOpen,
    mirroredThreads,
    remoteRequests,
    workingBots,
    needsYouBots,
    latestActivityAt,
    latestSummary,
    attentionScore,
  };
};

export type ProjectWithHealth = {
  project: CommandCenterProject;
  enrichedThreads: EnrichedThread[];
  health: ProjectHealth;
};

/** Sorts Command Center projects by attention priority (default), recent activity, or name. */
export const sortProjectsForCommandCenter = (
  entries: readonly ProjectWithHealth[],
  mode: ProjectSortMode = 'attention'
): ProjectWithHealth[] => {
  const copy = [...entries];
  if (mode === 'name') {
    return copy.sort((a, b) => a.project.name.localeCompare(b.project.name, undefined, { sensitivity: 'base' }));
  }
  if (mode === 'recent') {
    return copy.sort(
      (a, b) =>
        b.health.latestActivityAt - a.health.latestActivityAt ||
        a.project.name.localeCompare(b.project.name, undefined, { sensitivity: 'base' })
    );
  }
  // 'attention': blockers/ready/working ahead of idle, ties broken by latest activity then local-first then name.
  return copy.sort(
    (a, b) =>
      b.health.attentionScore - a.health.attentionScore ||
      b.health.latestActivityAt - a.health.latestActivityAt ||
      Number(b.project.local && !b.project.isUnassigned) - Number(a.project.local && !a.project.isUnassigned) ||
      a.project.name.localeCompare(b.project.name, undefined, { sensitivity: 'base' })
  );
};

/** Computes fleet-wide rollups across all projects for the Command Center status bar. */
export const computeFleetOverview = (
  entries: readonly ProjectWithHealth[],
  bots: readonly DesktopBot[]
): FleetOverview => {
  const needs: EnrichedThread[] = [];
  const ready: EnrichedThread[] = [];
  const working: EnrichedThread[] = [];
  const done: EnrichedThread[] = [];
  const landedUnsettledThreads: EnrichedThread[] = [];
  const unmirroredRequests: FleetOverview['unmirroredRequests'] = [];
  const seenReadyChangeIds = new Set<string>();

  const botById = new Map(bots.map((bot) => [bot.id, bot]));

  for (const { project, enrichedThreads } of entries) {
    for (const item of enrichedThreads) {
      if (item.stage === 'needs') {
        needs.push(item);
      } else if (item.stage === 'ready') {
        // Deduplicate by changeId so an ambiguous shared workspace never double-counts in Fleet Ready.
        if (item.change?.changeId) {
          if (seenReadyChangeIds.has(item.change.changeId)) continue;
          seenReadyChangeIds.add(item.change.changeId);
        }
        ready.push(item);
      } else if (item.stage === 'working') {
        working.push(item);
      } else if (item.stage === 'done') {
        done.push(item);
        if (item.change?.isLanded && !item.changeOwnerAmbiguous) landedUnsettledThreads.push(item);
      }
    }
    for (const request of project.unmirroredRequests) {
      const bot = botById.get(request.botId) ?? project.bot;
      if (!bot) continue;
      unmirroredRequests.push({
        request,
        bot,
        projectId: project.id,
        projectName: project.name,
      });
    }
  }

  const byRecent = (a: EnrichedThread, b: EnrichedThread) => b.activityAt - a.activityAt;
  needs.sort(byRecent);
  ready.sort(
    (a, b) =>
      Number(b.shipEligibility.eligible) - Number(a.shipEligibility.eligible) ||
      Number(b.change?.checksPassed ?? false) - Number(a.change?.checksPassed ?? false) ||
      b.activityAt - a.activityAt
  );
  working.sort((a, b) => (a.thread.summary.workingSince ?? a.activityAt) - (b.thread.summary.workingSince ?? b.activityAt));
  done.sort((a, b) => Number(Boolean(b.thread.finishedUnseenAt)) - Number(Boolean(a.thread.finishedUnseenAt)) || b.activityAt - a.activityAt);
  landedUnsettledThreads.sort(byRecent);

  const botAsks = bots.filter((bot) => bot.asked === true).length;

  return {
    counts: {
      needs: needs.length + unmirroredRequests.length,
      ready: ready.length,
      working: working.length,
      done: done.length,
      landedUnsettled: landedUnsettledThreads.length,
      botAsks,
    },
    itemsByStage: { needs, ready, working, done },
    unmirroredRequests,
    landedUnsettledThreads,
  };
};

/** Checks whether an enriched thread belongs to a specific bot. */
export const threadBelongsToBot = (item: EnrichedThread, bot: DesktopBot): boolean => {
  if (item.starter.kind !== 'bot') return false;
  if (item.starter.bot?.id) return item.starter.bot.id === bot.id;
  return normalizeName(item.starter.name) === normalizeName(bot.name);
};

/** Checks whether an enriched thread belongs to a bot's project by exact project key (falling back to bot ownership). */
export const threadBelongsToBotProject = (item: EnrichedThread, bot: DesktopBot): boolean => {
  if (bot.project?.key) {
    if (item.projectKey && item.projectKey === bot.project.key) return true;
    if (item.projectId === `project:${bot.project.key}`) return true;
    if (item.starter.kind === 'bot' && item.starter.bot?.project?.key === bot.project.key) return true;
    return false;
  }
  return threadBelongsToBot(item, bot);
};

/**
 * Computes active work summary for a single bot (or for the Chief of Staff /
 * primary bot when `scope === 'fleet'`, across all bots and projects).
 */
export const computeBotWorkSummary = ({
  bot,
  allItems,
  scope = bot.role === 'primary' ? 'fleet' : 'bot',
}: {
  bot: DesktopBot;
  allItems: readonly EnrichedThread[];
  scope?: 'fleet' | 'bot';
}): BotWorkSummary => {
  const scoped = scope === 'fleet' ? allItems : allItems.filter((item) => threadBelongsToBot(item, bot));
  const needsThreads: EnrichedThread[] = [];
  const readyThreads: EnrichedThread[] = [];
  const workingThreads: EnrichedThread[] = [];
  const recentDoneThreads: EnrichedThread[] = [];

  for (const item of scoped) {
    if (item.stage === 'needs') needsThreads.push(item);
    else if (item.stage === 'ready') readyThreads.push(item);
    else if (item.stage === 'working') workingThreads.push(item);
    else if (item.stage === 'done') recentDoneThreads.push(item);
  }

  const byRecent = (a: EnrichedThread, b: EnrichedThread) => b.activityAt - a.activityAt;
  needsThreads.sort(byRecent);
  readyThreads.sort(byRecent);
  workingThreads.sort(byRecent);
  recentDoneThreads.sort(
    (a, b) => Number(Boolean(b.thread.finishedUnseenAt)) - Number(Boolean(a.thread.finishedUnseenAt)) || b.activityAt - a.activityAt
  );

  const unseenDone = recentDoneThreads.filter((item) => Boolean(item.thread.finishedUnseenAt));
  const activeThreads = [...needsThreads, ...readyThreads, ...workingThreads, ...unseenDone];

  return {
    needsCount: needsThreads.length,
    readyCount: readyThreads.length,
    workingCount: workingThreads.length,
    doneCount: recentDoneThreads.length,
    openChangeCount: readyThreads.length,
    activeThreads,
    needsThreads,
    readyThreads,
    workingThreads,
    recentDoneThreads,
  };
};

/**
 * Builds the one-pass CEO Sweep / Inbox queue across the entire fleet:
 * - Bot thread requests (answerable inline via BotNeedsYouPanel)
 * - Standalone local threads needing attention / failed runs (deduplicated, including NO_PROJECT_ID)
 * - Bots waiting on your reply (`ask_user`)
 * - Every ready-to-ship open change
 * - Landed threads ready to settle in one click
 */
export const buildSweepQueue = ({
  bots,
  threads,
  fleet,
  projectPathByKey,
  sentAnswers,
}: {
  bots: readonly DesktopBot[];
  threads: Thread[];
  fleet: FleetOverview;
  projectPathByKey: ReadonlyMap<string, string>;
  sentAnswers: ReadonlyMap<string, SentBotAnswer>;
}): SweepQueue => {
  const botRequestGroups: SweepBotGroup[] = [];
  const coveredThreadIds = new Set<string>();
  const activeCountByBot = new Map<string, number>();

  for (const bot of bots) {
    const cards = botNeedsYouCards(bot.id, bot.requests, threads);
    const activeCards = cards.filter((card) => cardNeedsYou(card, sentAnswers));
    activeCountByBot.set(bot.id, activeCards.length);
    if (activeCards.length === 0) continue;
    for (const card of activeCards) {
      coveredThreadIds.add(card.threadId);
      if (card.request?.threadId) coveredThreadIds.add(card.request.threadId);
    }
    botRequestGroups.push({
      bot,
      projectName: bot.project?.name ?? null,
      projectPath: bot.project?.key ? projectPathByKey.get(bot.project.key) ?? null : null,
      cards: activeCards,
      activeCount: activeCards.length,
    });
  }

  // Standalone local threads that need attention (not already represented by a bot request card).
  const standaloneNeedsThreads = fleet.itemsByStage.needs.filter((item) => {
    if (coveredThreadIds.has(item.thread.id)) return false;
    if (item.thread.remote?.threadId && coveredThreadIds.has(item.thread.remote.threadId)) return false;
    return true;
  });

  // Bots that asked the user something directly (ask_user).
  const botAsks: SweepBotAsk[] = [];
  for (const bot of bots) {
    const hasPendingCards = (activeCountByBot.get(bot.id) ?? 0) > 0;
    const isAsked = bot.asked === true || (bot.asked === undefined && bot.needsYou && !hasPendingCards);
    if (!isAsked) continue;
    botAsks.push({
      bot,
      projectName: bot.project?.name ?? null,
      projectPath: bot.project?.key ? projectPathByKey.get(bot.project.key) ?? null : null,
      preview: plainTextSnippet(bot.lastPreview, 180) ?? `${bot.name} asked you a question`,
    });
  }

  const needsRequestCount = botRequestGroups.reduce((sum, group) => sum + group.activeCount, 0);
  const needsCount = needsRequestCount + standaloneNeedsThreads.length;
  const botAskCount = botAsks.length;
  const readyCount = fleet.itemsByStage.ready.length;

  return {
    totalActionable: needsCount + botAskCount + readyCount,
    needsCount,
    botAskCount,
    readyCount,
    botRequestGroups,
    standaloneNeedsThreads,
    botAsks,
    readyToShip: fleet.itemsByStage.ready,
    landedUnsettled: fleet.landedUnsettledThreads,
  };
};

export type SettleLandedCandidate = {
  threadId: string;
  expectedChangeId: string;
};

export type SettleLandedResult = {
  settledIds: string[];
  skippedIds: string[];
};

/**
 * Centralized, live-revalidated bulk "Settle landed" operation.
 * Re-reads live thread state immediately before each settle so running turns,
 * newly waiting attention items, reassigned workspace owners, or workspaces
 * that opened a new change are never settled blindly, and reports exact counts.
 */
export const settleLandedThreads = ({
  candidates,
  getLiveThreads,
  attentionThreadIds,
  workspaceStatuses,
  settleThread,
}: {
  candidates: readonly SettleLandedCandidate[];
  getLiveThreads: () => readonly Thread[];
  attentionThreadIds: ReadonlyMap<string, number>;
  workspaceStatuses: ReadonlyMap<string, DurangoWorkspaceStatus>;
  settleThread: (threadId: string) => void;
}): SettleLandedResult => {
  const settledIds: string[] = [];
  const skippedIds: string[] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    if (seen.has(candidate.threadId)) continue;
    seen.add(candidate.threadId);

    const liveThreads = getLiveThreads();
    const thread = liveThreads.find((entry) => entry.id === candidate.threadId);
    if (!thread || thread.settledAt) {
      skippedIds.push(candidate.threadId);
      continue;
    }
    if (
      thread.status === 'running' ||
      thread.status === 'error' ||
      thread.summary.runningRunStarts.length > 0 ||
      attentionThreadIds.has(thread.id) ||
      Boolean(thread.userActions?.length) ||
      threadSidebarTone(thread, false) === 'attention'
    ) {
      skippedIds.push(candidate.threadId);
      continue;
    }

    const ownership = resolveWorkspaceOwnership(liveThreads);
    const wsPathKey = thread.durangoWorkspace?.path ? normalizeWorkspacePath(thread.durangoWorkspace.path) : null;
    const wsOwner = wsPathKey ? ownership.get(wsPathKey) : undefined;
    if (wsPathKey && wsOwner && (wsOwner.ambiguous || wsOwner.ownerThreadId !== thread.id)) {
      skippedIds.push(candidate.threadId);
      continue;
    }

    const liveChange = resolveThreadChangeInfo(workspaceStatuses.get(thread.id), thread);
    if (!liveChange || !liveChange.isLanded || liveChange.changeId !== candidate.expectedChangeId) {
      skippedIds.push(candidate.threadId);
      continue;
    }

    settleThread(thread.id);
    // Verify the settle actually took effect in live state (in case a concurrent start raced).
    const after = getLiveThreads().find((entry) => entry.id === candidate.threadId);
    if (after && !after.settledAt && after.status === 'running') {
      skippedIds.push(candidate.threadId);
    } else {
      settledIds.push(candidate.threadId);
    }
  }

  return { settledIds, skippedIds };
};

/** Returns every distinct thread starter present in a project for clean filter pills. */
export const projectStarterFilters = (
  items: readonly EnrichedThread[]
): Array<{ key: string; label: string; kind: ThreadStarter['kind']; bot: DesktopBot | null; count: number }> => {
  const map = new Map<string, { key: string; label: string; kind: ThreadStarter['kind']; bot: DesktopBot | null; count: number }>();
  for (const item of items) {
    if (item.stage === 'settled' || item.stage === 'draft') continue;
    const existing = map.get(item.starterKey);
    if (existing) {
      existing.count += 1;
    } else {
      map.set(item.starterKey, {
        key: item.starterKey,
        label: item.starterLabel,
        kind: item.starter.kind,
        bot: item.starter.kind === 'bot' ? item.starter.bot : null,
        count: 1,
      });
    }
  }
  return [...map.values()].sort((a, b) => {
    // 'you' first, then bots sorted by count desc then name asc, then durango.
    if (a.key === 'you') return -1;
    if (b.key === 'you') return 1;
    if (a.key === 'durango') return 1;
    if (b.key === 'durango') return -1;
    return b.count - a.count || a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
  });
};
