import { NO_PROJECT_ID, type Project, type Thread, type ThreadTranscript } from '../store';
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

export type ThreadPipelineStage = 'needs' | 'working' | 'ready' | 'done' | 'snoozed' | 'settled';

export type ProjectSortMode = 'attention' | 'recent' | 'name';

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
  isReadyToShip: boolean;
};

export type CommandCenterProject = {
  /** Store project id for local projects, or `project:<projectKey>` for remote-only projects. */
  id: string;
  name: string;
  path: string | null;
  bots: DesktopBot[];
  bot: DesktopBot | null;
  key: string | null;
  repoId: string | null;
  threads: Thread[];
  local: boolean;
  /** Pending requests on this project's bots whose thread is not mirrored on this computer. */
  unmirroredRequests: BotThreadRequest[];
};

export type EnrichedThread = {
  thread: Thread;
  projectId: string;
  projectName: string;
  projectPath: string | null;
  isRemoteMirror: boolean;
  machineName: string | null;
  stage: ThreadPipelineStage;
  starter: ThreadStarter;
  /** Stable filter key: 'you', 'durango', `bot:${id}`, or `botname:${lowerName}`. */
  starterKey: string;
  starterLabel: string;
  change: ThreadChangeInfo | null;
  preview: string;
  activityAt: number;
  botRequest: BotThreadRequest | null;
};

export type ProjectHealth = {
  needs: number;
  working: number;
  ready: number;
  done: number;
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

const normalizeName = (value: string | null | undefined) => (value ?? '').trim().toLowerCase();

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

/** Normalizes a workspace status response into crisp change metadata, or null if no change exists. */
export const resolveThreadChangeInfo = (status: DurangoWorkspaceStatus | null | undefined): ThreadChangeInfo | null => {
  if (!status?.ok || !status.change?.changeId) return null;
  const change = status.change;
  const rawStatus = change.status ?? null;
  const landing = status.landing === true;
  const isQueued = rawStatus === 'queued' || landing;
  const isOpen = rawStatus === 'open' || rawStatus === null;
  const isLanded = rawStatus === 'landed';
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
    isReadyToShip: isOpen || isQueued,
  };
};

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
  return 'done';
};

const plainTextSnippet = (raw: string | null | undefined, max = 160): string | null => {
  const formatted = formatOutcomePreview(raw, max);
  return formatted ?? null;
};

const liveTranscriptPreview = (transcript: ThreadTranscript | undefined, stage: ThreadPipelineStage): string | null => {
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
      return `${change.conflictCount} conflict file${change.conflictCount === 1 ? '' : 's'} — needs rebase before landing`;
    }
    if (summaryOutcome) return summaryOutcome;
    if (change?.title && normalizeName(change.title) !== normalizeName(thread.title)) {
      return change.title;
    }
    return change?.checksPassed ? 'Checks passed · ready to review & ship' : 'Open change · ready to review & ship';
  }

  if (stage === 'done') {
    if (summaryOutcome) return summaryOutcome;
    if (change?.isLanded) return `Landed ${change.changeId} · ready to settle`;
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
 * projects with bots), attaching mirrored remote threads and un-mirrored bot
 * requests to remote projects instead of leaving them blank.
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

  // Unclaimed mirrored threads (typically filed under NO_PROJECT_ID when the
  // project isn't open on this computer).
  const unclaimedRemoteThreads = rootThreads.filter(
    (thread) => !claimedThreadIds.has(thread.id) && (Boolean(thread.remote) || thread.projectId === NO_PROJECT_ID)
  );

  const elsewhere = [...remoteByKey.values()].map((entry) => {
    entry.bots = sortProjectBots(entry.bots);
    entry.bot = entry.bots[0] ?? null;
    const entryBotIds = new Set(entry.bots.map((candidate) => candidate.id));
    const entryNameNorm = normalizeName(entry.name);
    const matchedThreads: Thread[] = [];
    for (const thread of unclaimedRemoteThreads) {
      if (claimedThreadIds.has(thread.id)) continue;
      const byBot = Boolean(thread.startedByBotId && entryBotIds.has(thread.startedByBotId));
      const byRemoteProject = Boolean(thread.remote?.projectName && normalizeName(thread.remote.projectName) === entryNameNorm);
      if (byBot || byRemoteProject) {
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

  return [...here, ...elsewhere];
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

/** Enriches all threads in a project with stage, starter, change info, and outcome preview. */
export const enrichProjectThreads = ({
  project,
  allBots,
  attentionThreadIds,
  workspaceStatuses,
  transcripts,
  sentAnswers,
  now = Date.now(),
}: {
  project: CommandCenterProject;
  allBots: readonly DesktopBot[];
  attentionThreadIds: ReadonlyMap<string, number>;
  workspaceStatuses: ReadonlyMap<string, DurangoWorkspaceStatus>;
  transcripts?: Record<string, ThreadTranscript>;
  sentAnswers?: ReadonlyMap<string, SentBotAnswer>;
  now?: number;
}): EnrichedThread[] => {
  const requestByThread = indexActiveBotRequests(allBots, sentAnswers);
  const compareRecent = compareSidebarV2Recent(attentionThreadIds);
  return [...project.threads]
    .sort(compareRecent)
    .map((thread) => {
      const starter = resolveThreadStarter(thread, allBots, project.bots);
      const change = resolveThreadChangeInfo(workspaceStatuses.get(thread.id));
      const botRequest =
        requestByThread.get(thread.id) ??
        (thread.remote?.threadId ? requestByThread.get(thread.remote.threadId) : undefined) ??
        null;
      const stage = classifyThreadStage({
        thread,
        hasAttention: attentionThreadIds.has(thread.id),
        hasActiveBotRequest: Boolean(botRequest),
        change,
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
        isRemoteMirror: Boolean(thread.remote),
        machineName: thread.remote?.machineName ?? null,
        stage,
        starter,
        starterKey: starterKeyOf(starter),
        starterLabel: starterLabelOf(starter),
        change,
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
  let landedUnsettled = 0;
  let snoozed = 0;
  let settled = 0;
  let mirroredThreads = 0;
  let latestActivityAt = 0;
  let latestSummary: string | null = null;

  for (const item of enrichedThreads) {
    if (item.isRemoteMirror) mirroredThreads += 1;
    if (item.activityAt > latestActivityAt) {
      latestActivityAt = item.activityAt;
      if (item.stage !== 'settled') {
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
        ready += 1;
        break;
      case 'done':
        done += 1;
        if (item.change?.isLanded) landedUnsettled += 1;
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
      Number(b.project.local) - Number(a.project.local) ||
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

  const botById = new Map(bots.map((bot) => [bot.id, bot]));

  for (const { project, enrichedThreads } of entries) {
    for (const item of enrichedThreads) {
      if (item.stage === 'needs') needs.push(item);
      else if (item.stage === 'ready') ready.push(item);
      else if (item.stage === 'working') working.push(item);
      else if (item.stage === 'done') {
        done.push(item);
        if (item.change?.isLanded) landedUnsettledThreads.push(item);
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
  ready.sort((a, b) => Number(b.change?.checksPassed ?? false) - Number(a.change?.checksPassed ?? false) || b.activityAt - a.activityAt);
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
 * - Standalone local threads needing attention / failed runs (deduplicated)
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

/** Returns every distinct thread starter present in a project for clean filter pills. */
export const projectStarterFilters = (
  items: readonly EnrichedThread[]
): Array<{ key: string; label: string; kind: ThreadStarter['kind']; bot: DesktopBot | null; count: number }> => {
  const map = new Map<string, { key: string; label: string; kind: ThreadStarter['kind']; bot: DesktopBot | null; count: number }>();
  for (const item of items) {
    if (item.stage === 'settled') continue;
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
