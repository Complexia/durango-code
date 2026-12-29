import { useEffect, useMemo, useRef, useState } from 'react';
import { type Message, type Thread, type UserAction } from '../store';
import type { SidebarPlacement } from '../store/types';
import type { SubagentQuestionSource } from './CodexQuestions';
import { isSteer, workStartedAt } from '../thread-shell.js';
import { getThreadActivityTime } from './time';

export type SidebarV2View = 'pinned' | 'working' | 'recent' | 'snoozed' | 'settled';
export type SidebarV2ViewsSettings = Record<SidebarV2View, boolean>;
export type SidebarDateGroup = 'Today' | 'Yesterday' | 'Past 7 days' | 'Earlier';

export type SidebarDateBounds = {
  todayStartMs: number;
  yesterdayStartMs: number;
  weekStartMs: number;
};

/**
 * Precompute local calendar-day cutoffs once per render / `now` so bucketing
 * every visible sidebar row needs only timestamp comparisons instead of
 * allocating `Date` objects per row.
 */
export const createSidebarDateBounds = (now = Date.now()): SidebarDateBounds => {
  const today = new Date(now);
  const year = today.getFullYear();
  const month = today.getMonth();
  const date = today.getDate();
  return {
    todayStartMs: new Date(year, month, date).getTime(),
    yesterdayStartMs: new Date(year, month, date - 1).getTime(),
    weekStartMs: new Date(year, month, date - 6).getTime(),
  };
};

/**
 * The sidebar's recency bucket for a thread, by local calendar day.
 */
export const sidebarDateGroup = (
  timestampMs: number,
  nowOrBounds: number | SidebarDateBounds = Date.now()
): SidebarDateGroup => {
  if (!Number.isFinite(timestampMs)) return 'Earlier';
  const bounds = typeof nowOrBounds === 'number' ? createSidebarDateBounds(nowOrBounds) : nowOrBounds;
  if (timestampMs >= bounds.todayStartMs) return 'Today';
  if (timestampMs >= bounds.yesterdayStartMs) return 'Yesterday';
  if (timestampMs >= bounds.weekStartMs) return 'Past 7 days';
  return 'Earlier';
};

/**
 * Date range separator label for a thread inside a sidebar view, or null for
 * views that are not grouped by date (Pinned, Working, Snoozed). Uses each
 * view's sort timestamp so headers stay monotonic down the list.
 */
export const sidebarThreadDateGroup = (
  view: SidebarV2View,
  thread: Thread,
  attentionSince?: number,
  nowOrBounds: number | SidebarDateBounds = Date.now()
): SidebarDateGroup | null => {
  if (view === 'recent') return sidebarDateGroup(sidebarV2PlacedRank(thread, attentionSince), nowOrBounds);
  if (view === 'settled') {
    const settledMs = thread.settledAt ? Date.parse(thread.settledAt) : NaN;
    return sidebarDateGroup(
      Number.isFinite(settledMs) ? settledMs : getThreadActivityTime(thread).getTime(),
      nowOrBounds
    );
  }
  return null;
};

/**
 * How a sidebar v2 row is tinted: yellow while the thread needs the user (a
 * question, an approval or an action it asked for is waiting, or its run
 * failed), green when its run
 * finished and it hasn't been opened since. Snoozed threads that wake up keep
 * the tone they woke with until they are opened.
 */
export type ThreadSidebarTone = 'attention' | 'finished' | null;

export const threadSidebarTone = (thread: Thread, hasPendingInput: boolean): ThreadSidebarTone => {
  if (thread.status === 'running') return hasPendingInput ? 'attention' : null;
  if (hasPendingInput || thread.wokeReason === 'attention') return 'attention';
  if (thread.finishedUnseenAt) return thread.status === 'error' ? 'attention' : 'finished';
  if (thread.wokeReason === 'finished') return 'finished';
  return null;
};

/**
 * The sidebar v2 lists. Recent has every thread you haven't snoozed or
 * settled, pinned or not; pinned ones are also in Pinned. Settling a pinned
 * thread keeps it in Pinned (and adds it to Settled); snoozing one moves it to
 * Snoozed but keeps its pin, so it comes back pinned. Working has every
 * thread whose run is going, snoozed or not.
 */
export type SidebarV2Lists = Record<SidebarV2View, Thread[]>;

export const sidebarV2ThreadLists = (
  threads: Thread[],
  isChild: (thread: Thread) => boolean,
  compareRecent: (a: Thread, b: Thread) => number
): SidebarV2Lists => {
  const lists: SidebarV2Lists = { pinned: [], working: [], recent: [], snoozed: [], settled: [] };
  for (const thread of threads) {
    if (isChild(thread)) continue;
    if (thread.settledAt) lists.settled.push(thread);
    else if (thread.snoozedAt) lists.snoozed.push(thread);
    else lists.recent.push(thread);
    if (thread.pinnedAt && (thread.settledAt || !thread.snoozedAt)) lists.pinned.push(thread);
    if (thread.status === 'running') lists.working.push(thread);
  }
  const newest = (key: 'pinnedAt' | 'snoozedAt' | 'settledAt') => (a: Thread, b: Thread) =>
    new Date(b[key] ?? 0).getTime() - new Date(a[key] ?? 0).getTime();
  lists.pinned.sort((a, b) => pinnedRank(b) - pinnedRank(a));
  lists.working.sort(compareRecent);
  lists.recent.sort(compareRecent);
  lists.snoozed.sort(newest('snoozedAt'));
  lists.settled.sort(newest('settledAt'));
  return lists;
};

/**
 * Where a thread sits in sidebar v2's Recent list: newest event first. A
 * thread moves up when it is created or sent a message, when its run ends,
 * when it starts needing the user (`attentionSince`), or when it is explicitly
 * surfaced (unpinned or picked from sidebar search); streaming output doesn't
 * move it. So the thread you just started stays on top, and another one only
 * passes it by finishing or asking for you.
 */
export const sidebarV2RecentRank = (thread: Thread, attentionSince?: number) => {
  const time = (value?: string) => {
    const parsed = value ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
  };
  const last = thread.summary.lastMessage;
  return Math.max(
    getThreadActivityTime(thread).getTime(),
    thread.status === 'running' ? Number.NEGATIVE_INFINITY : time(last?.completedAt),
    time(thread.wokeAt),
    time(thread.unpinnedAt),
    time(thread.surfacedAt),
    attentionSince ?? Number.NEGATIVE_INFINITY
  );
};

/**
 * Patch that surfaces a thread at the top of Recent (e.g. when picked from
 * sidebar search), restoring it if it was settled or snoozed.
 */
export const surfaceThreadInSidebarPatch = (
  thread: Pick<Thread, 'settledAt' | 'snoozedAt'>,
  now: string
): { patch: Partial<Thread>; hostKeys: Array<'settledAt' | 'snoozedAt'> } => {
  const hostKeys: Array<'settledAt' | 'snoozedAt'> = [];
  if (thread.settledAt) hostKeys.push('settledAt');
  if (thread.snoozedAt) hostKeys.push('snoozedAt');
  return {
    patch: {
      surfacedAt: now,
      hiddenFromRecent: false,
      ...(thread.settledAt ? { settledAt: undefined } : {}),
      ...(thread.snoozedAt ? { snoozedAt: undefined, wokeAt: undefined, wokeReason: undefined } : {}),
    },
    hostKeys,
  };
};

export const compareSidebarV2Recent =
  (attentionSince: ReadonlyMap<string, number>) => (a: Thread, b: Thread) =>
    sidebarV2RecentRank(b, attentionSince.get(b.id)) - sidebarV2RecentRank(a, attentionSince.get(a.id));

const startOfDay = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);

/**
 * A thread's spot in Recent and Working once dragging is counted. A dragged
 * thread keeps its spot through further activity on the day it was placed in;
 * an event on a later day, or explicitly surfacing it (waking, unpinning,
 * picking it from search), sends it back to its own time.
 */
export const sidebarV2PlacedRank = (thread: Thread, attentionSince?: number) => {
  const natural = sidebarV2RecentRank(thread, attentionSince);
  const placed = thread.recentPlacement;
  if (!placed) return natural;
  if (natural <= placed.base) return placed.rank;
  const surfaced = [thread.wokeAt, thread.unpinnedAt, thread.surfacedAt].some(
    (at) => !!at && Date.parse(at) > placed.base
  );
  return !surfaced && startOfDay(natural) <= startOfDay(placed.rank) ? placed.rank : natural;
};

/** compareSidebarV2Recent, with the threads the user dragged where they put them. */
export const compareSidebarV2Placed =
  (attentionSince: ReadonlyMap<string, number>) => (a: Thread, b: Thread) =>
    sidebarV2PlacedRank(b, attentionSince.get(b.id)) - sidebarV2PlacedRank(a, attentionSince.get(a.id));

const pinnedTime = (thread: Thread) => new Date(thread.pinnedAt ?? 0).getTime();
// Pinning again starts over at the top.
const pinnedRank = (thread: Thread) =>
  thread.pinnedPlacement?.base === pinnedTime(thread) ? thread.pinnedPlacement.rank : pinnedTime(thread);

/** The views whose threads can be dragged into another order. */
export const isReorderableSidebarView = (view: SidebarV2View) =>
  view === 'recent' || view === 'working' || view === 'pinned';

export type SidebarDropTarget = { id: string; edge: 'before' | 'after' };
export type SidebarMove = {
  field: 'recentPlacement' | 'pinnedPlacement';
  placements: Map<string, SidebarPlacement>;
};

/**
 * What to save so `movedId` lands at `target` in `list` (the view's whole
 * list, in order), or null when that is where it already is. In Recent it
 * joins the target's date group. The rest of today's threads are placed where
 * they stand, so one of them finishing doesn't undo the arrangement.
 */
export const planSidebarMove = (
  view: SidebarV2View,
  list: readonly Thread[],
  movedId: string,
  target: SidebarDropTarget,
  attentionSince: ReadonlyMap<string, number>,
  now = Date.now()
): SidebarMove | null => {
  const from = list.findIndex((thread) => thread.id === movedId);
  const targetThread = list.find((thread) => thread.id === target.id);
  if (from < 0 || !targetThread || target.id === movedId || !isReorderableSidebarView(view)) return null;
  const pinned = view === 'pinned';
  const moved = list[from];
  const rankOf = (thread: Thread) =>
    pinned ? pinnedRank(thread) : sidebarV2PlacedRank(thread, attentionSince.get(thread.id));
  const dateBounds = view === 'recent' ? createSidebarDateBounds(now) : null;
  const groupOf = (thread: Thread) =>
    dateBounds ? sidebarThreadDateGroup(view, thread, attentionSince.get(thread.id), dateBounds) : null;

  const group = groupOf(targetThread);
  const rest = list.filter((thread) => thread.id !== movedId);
  const at = rest.indexOf(targetThread) + (target.edge === 'after' ? 1 : 0);
  if (at === from && groupOf(moved) === group) return null;

  const order = [...rest.slice(0, at), moved, ...rest.slice(at)].filter(
    (thread) => thread === moved || groupOf(thread) === group
  );
  const ranks = order.map(rankOf);
  const spot = order.indexOf(moved);
  const above = ranks[spot - 1];
  const below = ranks[spot + 1];
  ranks[spot] = above === undefined ? below + 1 : below === undefined ? above - 1 : (above + below) / 2;
  // No room between equal times: nudge the ones above up.
  for (let index = ranks.length - 2; index >= 0; index -= 1) {
    if (!(ranks[index] > ranks[index + 1])) ranks[index] = ranks[index + 1] + 1;
  }

  const today = startOfDay(now);
  const placements = new Map<string, SidebarPlacement>();
  order.forEach((thread, index) => {
    const rank = ranks[index];
    const holdsToday = !pinned && startOfDay(rank) >= today;
    if (thread !== moved && rank === rankOf(thread) && !holdsToday) return;
    const base = pinned ? pinnedTime(thread) : sidebarV2RecentRank(thread, attentionSince.get(thread.id));
    placements.set(thread.id, { rank, base });
  });
  return { field: pinned ? 'pinnedPlacement' : 'recentPlacement', placements };
};

// When the work leading up to an agent run began, and which user messages
// were steered into a running turn (see thread-shell.js).
export { isSteer, workStartedAt };

/**
 * How long a thread's agents have worked: the sum of its runs, from start to
 * completion (a run still going counts up to `now`).
 */
export const threadWorkedMs = (thread: Thread, now = Date.now()) => {
  let total = thread.summary.workedMs;
  for (const started of thread.summary.runningRunStarts) if (now > started) total += now - started;
  return total;
};

/** "7s", "38m", "2h 5m". */
export const formatWorkedDuration = (ms: number) => {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
};

const fetchPendingInput = async (threadId: string) => {
  const [codex, claude] = await Promise.all([
    window.orion?.getCodexQuestions?.(threadId),
    window.orion?.getClaudeQuestions?.(threadId),
  ]);
  return [...(codex ?? []), ...(claude ?? [])].some((request) => request.threadId === threadId);
};

/**
 * Threads with a question or approval waiting on the user, each with when it
 * started waiting (for the Recent order). Agents announce a
 * new (or answered) request with a `user-input` turn event; the pending list
 * itself lives in the main process, so it is re-read for that thread. Running
 * threads are checked once on mount to pick up requests from before a reload.
 *
 * `onAttention` fires when a thread starts needing the user, so a snoozed
 * thread can wake up.
 */
export const useThreadsNeedingInput = (
  runningThreadIds: string[],
  onAttention: (threadId: string) => void
): ReadonlyMap<string, number> => {
  const [pending, setPending] = useState<ReadonlyMap<string, number>>(() => new Map());
  const onAttentionRef = useRef(onAttention);
  onAttentionRef.current = onAttention;
  const generationRef = useRef(new Map<string, number>());
  const initialRunningRef = useRef(runningThreadIds);

  useEffect(() => {
    let disposed = false;
    const refresh = async (threadId: string) => {
      const generation = (generationRef.current.get(threadId) ?? 0) + 1;
      generationRef.current.set(threadId, generation);
      let waiting: boolean;
      try {
        waiting = await fetchPendingInput(threadId);
      } catch {
        return;
      }
      if (disposed || generationRef.current.get(threadId) !== generation) return;
      setPending((current) => {
        if (current.has(threadId) === waiting) return current;
        const next = new Map(current);
        if (waiting) next.set(threadId, Date.now());
        else next.delete(threadId);
        return next;
      });
      if (waiting) onAttentionRef.current(threadId);
    };
    const unsubscribe = window.orion?.onAgentTurnEvent?.((event) => {
      if (!event.threadId) return;
      if (event.type === 'user-input' || event.type === 'done' || event.type === 'error') {
        void refresh(event.threadId);
      }
    });
    for (const threadId of initialRunningRef.current) void refresh(threadId);
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, []);

  return pending;
};

/**
 * The thread the sidebar lists for `thread`: itself, or for a subagent the
 * driver thread it runs under (subagent rows are hidden).
 */
export const sidebarRootThread = (
  threads: Thread[],
  thread: Thread,
  byId?: ReadonlyMap<string, Thread>
) => {
  if (!thread.parentThreadId) return thread;
  const lookup = byId ?? new Map(threads.map((candidate) => [candidate.id, candidate]));
  let root = thread;
  const seen = new Set([root.id]);
  while (root.parentThreadId) {
    const parent = lookup.get(root.parentThreadId);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    root = parent;
  }
  return root;
};

/**
 * Sidebar threads with an action pending on the user (request_user_action),
 * from the thread itself or one of its subagents, each with when the newest
 * action was asked for (for the Recent order).
 */
export const threadsAwaitingUserAction = (threads: Thread[]): Map<string, number> => {
  const awaiting = new Map<string, number>();
  let byId: Map<string, Thread> | undefined;
  for (const thread of threads) {
    if (!thread.userActions?.length) continue;
    let since = Number.NEGATIVE_INFINITY;
    for (const action of thread.userActions) {
      const parsed = Date.parse(action.requestedAt) || 0;
      if (parsed > since) since = parsed;
    }
    if (thread.parentThreadId && !byId) {
      byId = new Map(threads.map((candidate) => [candidate.id, candidate]));
    }
    const rootId = sidebarRootThread(threads, thread, byId).id;
    awaiting.set(rootId, Math.max(awaiting.get(rootId) ?? Number.NEGATIVE_INFINITY, since));
  }
  return awaiting;
};

/**
 * Remote threads waiting on user input, mapped to their sidebar root thread.
 */
export const remoteThreadsNeedingInput = (threads: Thread[]): Map<string, number> => {
  const remoteNeedingInput = new Map<string, number>();
  let byId: Map<string, Thread> | undefined;
  for (const thread of threads) {
    const since = thread.remote?.needsInputSince;
    if (!since) continue;
    if (thread.parentThreadId && !byId) {
      byId = new Map(threads.map((candidate) => [candidate.id, candidate]));
    }
    const rootId = sidebarRootThread(threads, thread, byId).id;
    remoteNeedingInput.set(rootId, Math.max(remoteNeedingInput.get(rootId) ?? 0, Date.parse(since) || 0));
  }
  return remoteNeedingInput;
};

/** Both "needs the user" sources in one map, keeping the later time per thread. */
export const mergeAttentionSince = (...sources: ReadonlyMap<string, number>[]): ReadonlyMap<string, number> => {
  const nonEmpty = sources.filter((source) => source.size > 0);
  if (nonEmpty.length <= 1) return nonEmpty[0] ?? sources[0] ?? new Map();
  const merged = new Map<string, number>();
  for (const source of nonEmpty) {
    for (const [id, since] of source) merged.set(id, Math.max(merged.get(id) ?? Number.NEGATIVE_INFINITY, since));
  }
  return merged;
};

export type PendingUserAction = UserAction & { threadId: string; threadTitle: string };

/** Actions pending on `threadId` and its subagents (at any depth), oldest first. */
export const pendingUserActions = (threads: Thread[], threadId: string): PendingUserAction[] => {
  const ids = new Set([threadId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const thread of threads) {
      if (thread.parentThreadId && ids.has(thread.parentThreadId) && !ids.has(thread.id)) {
        ids.add(thread.id);
        grew = true;
      }
    }
  }
  return threads
    .filter((thread) => ids.has(thread.id) && thread.userActions?.length)
    .flatMap((thread) =>
      (thread.userActions ?? []).map((action) => ({ ...action, threadId: thread.id, threadTitle: thread.title }))
    )
    .sort((a, b) => Date.parse(a.requestedAt) - Date.parse(b.requestedAt));
};

/**
 * The running subagents of `threadId` (at any depth) whose questions and
 * approvals show above its composer too, the way their action cards do, each
 * with where to read them. Left out: a provider's own subagents (their
 * questions come through their parent's session), and a subagent on another
 * machine whose parent runs there too (that machine lists it with its parent's
 * questions).
 */
export const subagentQuestionSources = (threads: Thread[], threadId: string): SubagentQuestionSource[] => {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const ids = new Set([threadId]);
  const family: Thread[] = [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const thread of threads) {
      if (thread.parentThreadId && ids.has(thread.parentThreadId) && !ids.has(thread.id)) {
        ids.add(thread.id);
        family.push(thread);
        grew = true;
      }
    }
  }
  return family
    .filter((thread) => thread.status === 'running' && !thread.subagent)
    .flatMap((thread): SubagentQuestionSource[] => {
      if (!thread.remote) return [{ threadId: thread.id, title: thread.title }];
      if (!thread.remote.threadId) return [];
      const parent = thread.parentThreadId ? byId.get(thread.parentThreadId) : undefined;
      if (parent?.remote?.machineId === thread.remote.machineId) return [];
      return [
        {
          threadId: thread.id,
          title: thread.title,
          remote: {
            machineId: thread.remote.machineId,
            machineName: thread.remote.machineName,
            threadId: thread.remote.threadId,
          },
        },
      ];
    });
};

/**
 * The result a spawn_subagent child reports to its parent: everything it
 * replied after the spawn prompt. Steering the child splits its reply into
 * one message per steer; reporting only the last part would drop what it said
 * earlier, such as a question meant for the parent (Codex async questions from
 * spawned children are not shown to the user, codex-driver.js). Steers are
 * included as notes so the parent can follow the change of direction. Empty
 * when the child wrote nothing.
 */
export const subagentReportText = (messages: Pick<Message, 'role' | 'content'>[]): string => {
  const firstPrompt = messages.findIndex((message) => message.role === 'user');
  const parts = messages.slice(firstPrompt + 1).flatMap((message) => {
    const text = message.content.trim();
    if (!text || (message.role !== 'agent' && message.role !== 'user')) return [];
    return [{ agent: message.role === 'agent', text }];
  });
  if (!parts.some((part) => part.agent)) return '';
  return parts.map((part) => (part.agent ? part.text : `[The user steered the subagent: ${part.text}]`)).join('\n\n');
};

/**
 * Whether a turn reports to an agent rather than the user, so the agent's
 * non-blocking questions go to that agent in its reply instead of a card
 * (codex-driver.js): a spawn_subagent child's turn, or a turn an agent on
 * another machine sent (machine_run_agent) in a thread it created there. An
 * agent's follow-up in a thread the user started keeps its cards: the user
 * may be following that thread.
 */
export const turnReportsToAgent = (thread: Pick<Thread, 'spawnId' | 'spawnedBy'>, fromAgent?: boolean): boolean =>
  Boolean(thread.spawnId) || (fromAgent === true && Boolean(thread.spawnedBy));

export type SidebarThreadFilter = {
  attentionOnly?: boolean;
  projectId?: string | null;
};

/**
 * Filter a sidebar thread list by optional "Needs attention" and project criteria.
 */
export const filterSidebarThreads = (
  threads: readonly Thread[],
  filter: SidebarThreadFilter,
  attentionThreadIds: ReadonlyMap<string, number>
): Thread[] => {
  const { attentionOnly = false, projectId = null } = filter;
  if (!attentionOnly && !projectId) return threads as Thread[];
  return threads.filter((thread) => {
    if (projectId && thread.projectId !== projectId) return false;
    if (attentionOnly && threadSidebarTone(thread, attentionThreadIds.has(thread.id)) !== 'attention') return false;
    return true;
  });
};

/**
 * Counts unique non-settled sidebar threads that need user attention or are
 * actively running, powering the symmetric Threads tab badge in SidebarModeHeader.
 */
export const countSidebarThreadsStatus = (
  lists: SidebarV2Lists,
  attentionThreadIds: ReadonlyMap<string, number>
): { attentionCount: number; runningCount: number } => {
  const attentionIds = new Set<string>();
  const activeThreads = [...lists.recent, ...lists.pinned, ...lists.working, ...lists.snoozed];
  for (const thread of activeThreads) {
    if (threadSidebarTone(thread, attentionThreadIds.has(thread.id)) === 'attention') {
      attentionIds.add(thread.id);
    }
  }
  return {
    attentionCount: attentionIds.size,
    runningCount: lists.working.length,
  };
};

/** Stable Set identity for an id list, so memoized consumers don't churn. */
export const useStableIdList = (ids: string[]) => {
  const key = ids.join('\u0000');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => ids, [key]);
};
