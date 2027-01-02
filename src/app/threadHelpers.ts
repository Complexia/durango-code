import {
  useOrionStore,
  ensureThreadTranscript,
  findThread,
  flushOrionThreadsSave,
  findProjectById,
  isNoProjectId,
  type FileAttachment,
  type Message,
  type Project,
  type Thread,
  type ThreadDurangoWorkspace,
} from '../store';
import type { RemoteMachineEntry } from '../types';
import { workspaceCommandsFromActivities } from './durangoWorkspaceCommand';
import type { PendingTurn } from './pendingTurns';
import { pendingUserActions } from './threadLists';
import {
  buildDetachedWorkspaceThreadPatch,
  detachThreadDurangoWorkspace,
  managedThreadDurangoWorkspace,
  mergeThreadDurangoWorkspaces,
  normalizeWorkspacePath,
  threadDurangoWorkspaces,
} from './durangoWorkspace';
import { buildEditedThreadContext } from './promptContext';

export const normalizeRepositoryPath = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '');

// Stable empty list so the memoized sidebar doesn't re-render while remote
// control is off (a fresh [] every render would defeat React.memo).
export const EMPTY_REMOTE_MACHINES: RemoteMachineEntry[] = [];
export const EMPTY_THREAD_IDS: string[] = [];

/** A thread and its subagent threads at any depth. */
export const threadFamilyIds = (threads: Thread[], rootId: string) => {
  const ids = [rootId];
  for (let index = 0; index < ids.length && ids.length < 500; index += 1) {
    for (const thread of threads) {
      if (thread.parentThreadId === ids[index] && !ids.includes(thread.id)) ids.push(thread.id);
    }
  }
  return ids;
};

// A thread's loaded transcript messages (undefined while it isn't loaded;
// ensureThreadTranscript loads it).
export const loadedMessages = (threadId: string): Message[] | undefined =>
  useOrionStore.getState().transcripts[threadId]?.messages;

// How long a thread's queue waits after a queued message couldn't start.
export const QUEUE_RETRY_DELAY_MS = 30_000;
// How long a steer another machine took stays shown from here at most, if
// that machine's copy of the thread never shows it.
export const REMOTE_STEER_ECHO_TIMEOUT_MS = 60_000;

export const TRANSCRIPT_UNAVAILABLE_ERROR =
  "This thread's transcript could not be read from disk, so nothing was sent. Try again in a moment.";

// A thread's transcript messages, loading them first when needed. Null when
// the thread is gone or its stored transcript can't be read: callers must
// not build context (or start work) from a transcript they don't have.
export const loadThreadMessages = async (threadId: string): Promise<Message[] | null> => {
  try {
    return (await ensureThreadTranscript(threadId))?.messages ?? null;
  } catch (error) {
    console.warn(`Could not load the transcript of thread ${threadId}`, error);
    return null;
  }
};

// The chat's placeholders for a composer send still in its preflight
// (pendingTurns): what startTurnForThreadUnlocked will add, as far as the
// composer knows it. None when there is nothing to show yet.
export const pendingTurnPlaceholders = (
  thread: Thread,
  promptText: string,
  attachments: FileAttachment[]
): PendingTurn | null => {
  const content = promptText || (attachments.length > 0 ? 'Attached file' : '');
  if (!content) return null;
  const sentAt = new Date().toISOString();
  return {
    userMessage: {
      id: crypto.randomUUID(),
      ts: sentAt,
      role: 'user',
      content,
      attachments: [...attachments],
    },
    runMessage: {
      id: crypto.randomUUID(),
      ts: sentAt,
      role: 'agent',
      content: '',
      kind: 'agent-run',
      status: 'running',
      statusText: "I'm working on this now.",
      startedAt: sentAt,
      activities: [],
      ...(thread.modelId ? { modelId: thread.modelId } : {}),
    },
  };
};

export const formatBytes = (bytes: number | null | undefined) => {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 100 || unitIndex === 0 ? Math.round(value) : value.toFixed(1)} ${units[unitIndex]}`;
};

export const THREADS_VISIBLE_LIMIT = 5;
// Sidebar v2's first-switch settle covers the threads from before this launch.
export const APP_LAUNCHED_AT = Date.now();

export type AgentRunStartupResult = { ok: boolean; runId?: string; error?: string; codexReasoningEffort?: string };
export type ThreadTurnStartResult =
  | { ok: false; error?: string }
  | {
      ok: true;
      startup: Promise<AgentRunStartupResult>;
      settings?: { modelId: string; reasoningEffort?: string; accessMode?: string };
    };

// Which group of the composer's overflow menu is expanded, when the controls
// row is too narrow to show them as separate chips. One at a time.
export type ComposerMenuSection = 'agent' | 'access' | 'skills' | null;

// Width the composer controls need before they start colliding, estimated from
// the labels they will render rather than measured: the collapsed row can't
// measure the expanded one, and re-measuring after each switch would oscillate.
// Deliberately generous — a chip that just fits looks cramped anyway.
export const estimateChipWidth = (label: string, perChar: number, fixed: number) =>
  Math.ceil(label.length * perChar) + fixed;

// Orion Cloud builds on Railway, which takes minutes; poll until the app row
// settles, then give up so a build that never reports back stops costing
// requests for the rest of the session.
export const CLOUD_DEPLOY_POLL_INTERVAL_MS = 4000;
// Match the packaged app update scheduler so both update banners stay fresh.
export const PROVIDER_UPDATE_CHECK_INTERVAL_MS = 2 * 60 * 60 * 1000;
export const PROVIDER_UPDATE_BOOT_DELAY_MS = 15_000;
export const CLOUD_FOCUS_COOLDOWN_MS = 15_000;
export const CLOUD_DEPLOY_POLL_TIMEOUT_MS = 20 * 60 * 1000;

export const cloudAppHost = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Plan and usage settings on whichever Durango this desktop talks to. */
export const cloudBillingUrl = (repoWebUrl: string | null | undefined) => {
  try {
    return new URL('/settings?tab=usage', repoWebUrl ?? 'https://durango.sh').toString();
  } catch {
    return 'https://durango.sh/settings?tab=usage';
  }
};

// Threads with a Durango workspace (docs/workspaces.md) run their agent
// processes inside it instead of the project directory.
// Where a thread's agent runs: the workspace the app made for it, else the
// project. A workspace the agent made itself mid-thread is not a run
// directory — the thread's sessions were recorded in the project directory.
export const threadWorkingDir = (
  thread: Pick<Thread, 'durangoWorkspace' | 'durangoWorkspaces' | 'fleetWorkingDir'> | undefined,
  project: Project
) => {
  if (thread?.fleetWorkingDir) return thread.fleetWorkingDir;
  const managed = managedThreadDurangoWorkspace(thread);
  return managed ? managed.workingDir : project.path;
};

/** The finished-workspace sweep (sweepDurangoWorkspaces): soon after launch, then every few hours. */
export const WORKSPACE_SWEEP_FIRST_MS = 3 * 60_000;
export const WORKSPACE_SWEEP_EVERY_MS = 3 * 60 * 60_000;
/** A workspace whose change merged or was abandoned goes once its threads have been quiet this long. */
export const WORKSPACE_SWEEP_GRACE_MS = 60 * 60_000;
/** A workspace with no change and no edits goes after this many idle days. */
export const WORKSPACE_SWEEP_IDLE_DAYS = 3;

/**
 * Builds (or preserves) the resume context carried into the next fresh session
 * when a thread's primary app-managed Durango workspace is removed. Loads the
 * transcript from disk on demand so background sweeps on unselected threads do
 * not silently discard conversation history.
 */
export const resolveWorkspaceRemovedResumeContext = async (
  thread: Pick<Thread, 'id' | 'pendingResumeContext' | 'summary'>
): Promise<string | undefined> => {
  if (thread.pendingResumeContext?.trim()) return thread.pendingResumeContext;
  const cached = loadedMessages(thread.id);
  const messages =
    cached && cached.length > 0
      ? cached
      : thread.summary.messageCount > 0
        ? await loadThreadMessages(thread.id)
        : null;
  if (!messages || messages.length === 0) return undefined;
  return buildEditedThreadContext(messages, 'workspace-removed') || undefined;
};

/**
 * Threads whose workspace directory is gone (the agent ran `ws rm`, or it was
 * removed outside the app) stop pointing at it, so the composer shows the
 * remaining workspaces or the project's own branch again. An adopted workspace
 * was never the run directory, so it is simply detached; a primary workspace
 * the app made held the thread's sessions, so they go too and the next message
 * starts a fresh session carrying the thread's conversation context, as after
 * Remove workspace. Those wait while an agent is still running inside it.
 */
export const releaseMissingDurangoWorkspaces = async (paths?: string[]) => {
  const filterSet = paths ? new Set(paths.map(normalizeWorkspacePath)) : null;
  const tracked = [
    ...new Set(
      useOrionStore
        .getState()
        .threads.flatMap((thread) => threadDurangoWorkspaces(thread).map((ws) => ws.path))
    ),
  ].filter((workspacePath) => !filterSet || filterSet.has(normalizeWorkspacePath(workspacePath)));
  if (tracked.length === 0 || !window.orion?.missingDurangoWorkspaces) return;
  const missing = await window.orion.missingDurangoWorkspaces({ paths: tracked }).catch(() => []);
  if (missing.length === 0) return;
  const removedAt = new Date().toISOString();
  let released = false;
  for (const missingPath of missing) {
    const missingKey = normalizeWorkspacePath(missingPath);
    const state = useOrionStore.getState();
    const sharing = state.threads.filter((thread) =>
      threadDurangoWorkspaces(thread).some((ws) => normalizeWorkspacePath(ws.path) === missingKey)
    );
    if (
      sharing.some((thread) => {
        if (thread.status !== 'running') return false;
        const managed = managedThreadDurangoWorkspace(thread);
        return Boolean(managed && normalizeWorkspacePath(managed.path) === missingKey);
      })
    ) {
      continue;
    }
    for (const thread of sharing) {
      const detached = detachThreadDurangoWorkspace(thread, missingPath);
      if (!detached.changed) continue;
      if (!detached.removedWasPrimaryNonAdopted) {
        released = true;
        state.updateThread(thread.id, {
          durangoWorkspace: detached.durangoWorkspace,
          durangoWorkspaces: detached.durangoWorkspaces,
        });
        continue;
      }
      const resumeContext = await resolveWorkspaceRemovedResumeContext(thread);
      const latestState = useOrionStore.getState();
      const liveThread = latestState.threads.find((candidate) => candidate.id === thread.id);
      if (!liveThread || liveThread.status === 'running') continue;
      const update = buildDetachedWorkspaceThreadPatch({
        thread: liveThread,
        removedPath: missingPath,
        removedAt,
        resumeContext,
      });
      if (!update.changed) continue;
      released = true;
      if (update.removedWasPrimaryNonAdopted) {
        void window.orion.disposeAgentThread?.(liveThread.id);
      }
      latestState.updateThread(liveThread.id, update.patch);
    }
  }
  if (released) await flushOrionThreadsSave();
};

/**
 * Agents create one or more workspaces when they start real work (the
 * durango-workspaces skill, parallel subagents, or swarms) and remove them once
 * landed. After each `ws new` / `ws rm` and at the end of a turn, the thread
 * reconciles both the shell commands run during the turn AND any registry
 * entries in `~/.durango/workspaces.json` tagged with `threadId`, appending all
 * discovered workspaces to `durangoWorkspaces` rather than discarding earlier
 * ones; any gone workspace is released.
 */
export const syncAgentWorkspace = async (threadId: string, messageId: string, turnOver: boolean) => {
  const state = useOrionStore.getState();
  const thread = findThread(state.threads, threadId);
  if (!thread) return;
  const project = findProjectById(state, thread.projectId);
  const projectPath = project && !isNoProjectId(project.id) ? project.path : undefined;

  const message = state.transcripts[threadId]?.messages.find((candidate) => candidate.id === messageId);
  const commands = workspaceCommandsFromActivities(message?.activities ?? [], turnOver);
  // Keep every workspace created in the turn that was not later removed in the same turn.
  const activeCreatedNames: string[] = [];
  const activeSet = new Set<string>();
  for (const cmd of commands) {
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(cmd.name)) continue;
    if (cmd.action === 'new') {
      if (!activeSet.has(cmd.name)) {
        activeSet.add(cmd.name);
        activeCreatedNames.push(cmd.name);
      }
    } else if (cmd.action === 'rm') {
      activeSet.delete(cmd.name);
      const idx = activeCreatedNames.indexOf(cmd.name);
      if (idx >= 0) activeCreatedNames.splice(idx, 1);
    }
  }

  const discovered: ThreadDurangoWorkspace[] = [];
  if (projectPath && typeof window.orion?.findDurangoWorkspace === 'function' && activeCreatedNames.length > 0) {
    const existingNames = new Set(threadDurangoWorkspaces(thread).map((ws) => ws.name));
    const toLookup = activeCreatedNames.filter((name) => !existingNames.has(name));
    const foundList = await Promise.all(
      toLookup.map((name) =>
        window.orion!.findDurangoWorkspace!({ projectPath, name }).catch(() => null)
      )
    );
    for (const found of foundList) {
      if (found?.ok && found.workspace) {
        discovered.push({ ...found.workspace, adopted: true });
      }
    }
  }

  if (window.orion?.listThreadDurangoWorkspaces) {
    const byThread = await window.orion
      .listThreadDurangoWorkspaces({ threadId, projectPath })
      .catch(() => null);
    if (byThread?.ok && Array.isArray(byThread.workspaces)) {
      for (const ws of byThread.workspaces) {
        discovered.push({ ...ws, adopted: true });
      }
    }
  }

  if (discovered.length > 0) {
    const latestThread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
    if (latestThread) {
      const existing = threadDurangoWorkspaces(latestThread);
      const merged = mergeThreadDurangoWorkspaces(existing, discovered);
      const changed =
        merged.length !== existing.length ||
        merged.some((ws, idx) => normalizeWorkspacePath(ws.path) !== normalizeWorkspacePath(existing[idx]?.path ?? ''));
      if (changed) {
        const primary = latestThread.durangoWorkspace ?? merged[0] ?? undefined;
        useOrionStore.getState().updateThread(threadId, {
          durangoWorkspace: primary,
          durangoWorkspaces: merged,
        });
      }
    }
  }

  const allPaths = threadDurangoWorkspaces(
    useOrionStore.getState().threads.find((candidate) => candidate.id === threadId)
  ).map((ws) => ws.path);
  if (allPaths.length > 0) await releaseMissingDurangoWorkspaces(allPaths);
};

export const getStoredThreadTitle = (threadId: string) =>
  useOrionStore.getState().threads.find((thread) => thread.id === threadId)?.title;

// Provider-native ids are not necessarily globally unique (Kimi uses values
// such as agent-0 per session). Reload recovery may search nested descendants,
// but it must never escape the Orion thread whose run emitted the event.
export const descendantThreadIds = (threads: Thread[], rootThreadId: string): Set<string> => {
  const ids = new Set<string>([rootThreadId]);
  let foundChild = true;
  while (foundChild) {
    foundChild = false;
    for (const thread of threads) {
      if (thread.parentThreadId && ids.has(thread.parentThreadId) && !ids.has(thread.id)) {
        ids.add(thread.id);
        foundChild = true;
      }
    }
  }
  return ids;
};

// Keep the shell/sidebar subscription independent from transcript payloads.
// A token chunk replaces a Thread object, but none of these metadata fields,
// so useShallow keeps App asleep while ChatTranscript handles the update.
const threadShellSignatureCache = new WeakMap<Thread, string>();
export const threadShellSignature = (thread: Thread): string => {
  const cached = threadShellSignatureCache.get(thread);
  if (cached !== undefined) return cached;

  const lastMessage = thread.summary.lastMessage;
  const queuedIds = thread.queuedMessages?.map((message) =>
    message.deliveryUnconfirmed ? `?${message.id}` : message.id
  ).join(',') ?? '';
  const signature = [
    thread.id,
    thread.projectId,
    thread.title,
    thread.status,
    thread.modelId,
    thread.accessMode,
    thread.codexPlanMode,
    thread.codexReasoningEffort,
    thread.codexServiceTier,
    thread.claudeReasoningEffort,
    thread.claudeContextWindow,
    thread.grokReasoningEffort,
    thread.museReasoningEffort,
    thread.antigravityReasoningEffort,
    thread.openCodeReasoningEffort,
    thread.createdAt,
    thread.hiddenFromRecent ? '1' : '0',
    thread.pinnedAt,
    thread.unpinnedAt,
    thread.surfacedAt,
    thread.recentPlacement?.rank,
    thread.recentPlacement?.base,
    thread.pinnedPlacement?.rank,
    thread.pinnedPlacement?.base,
    // Drives the sidebar's finished-but-unopened dot, and clearing it on open
    // changes nothing else — so the shell has to wake for it.
    thread.finishedUnseenAt,
    // Sidebar v2 lists and row tints.
    thread.snoozedAt,
    thread.settledAt,
    thread.wokeAt,
    thread.wokeReason,
    thread.importedUnseen ? '1' : '0',
    thread.parentThreadId,
    thread.branchedFromThreadId,
    thread.spawnId,
    thread.terminalActivityAt,
    thread.summary.messageCount,
    thread.summary.workingSince,
    thread.summary.workedMs,
    lastMessage?.id,
    lastMessage?.ts,
    lastMessage?.status,
    lastMessage?.completedAt,
    queuedIds,
    thread.queuePaused,
    JSON.stringify(thread.agentSessionIds ?? null),
    JSON.stringify(thread.pendingForkProviders ?? null),
    JSON.stringify(thread.subagent ?? null),
    JSON.stringify(thread.inheritedSubagent ?? null),
    JSON.stringify(thread.goal ?? null),
    // The machine it runs on (prompt box picker, sidebar label).
    JSON.stringify(thread.remote ?? null),
    // Pinned user actions (request_user_action) and their row tint.
    JSON.stringify(thread.userActions ?? null),
    // Composer chips for @-attached MCP servers.
    (thread.mcpServerIds ?? []).join(','),
    // The header's workspace pill and run directory; an agent can attach its
    // own workspace when a turn ends, after every other field has settled.
    thread.fleetWorkingDir,
    JSON.stringify(thread.sourceTarget ?? null),
    JSON.stringify(thread.durangoWorkspace ?? null),
    JSON.stringify(thread.durangoWorkspaces ?? null),
    thread.durangoWorkspaceRemovedAt,
  ].join('\u0000');
  threadShellSignatureCache.set(thread, signature);
  return signature;
};

// The signatures of every shell, recomputed only when `threads` changes:
// zustand runs this selector on every store update, including each streamed
// chunk, which no longer touches `threads`.
let signaturesThreads: Thread[] | null = null;
let signatures: string[] = [];
export const selectThreadShellSignatures = (state: { threads: Thread[] }) => {
  if (state.threads !== signaturesThreads) {
    signaturesThreads = state.threads;
    signatures = state.threads.map(threadShellSignature);
  }
  return signatures;
};

export const formatCheckedTime = (iso: string): string => {
  try {
    const then = new Date(iso).getTime();
    const mins = Math.max(0, Math.floor((Date.now() - then) / 60000));
    if (mins < 1) return 'just now';
    if (mins === 1) return '1m ago';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return `${Math.floor(hrs / 24)}d ago`;
  } catch {
    return 'recently';
  }
};

// "[Durango memory]" block for a fresh agent session when the user opted in
// (Settings → Durango). Main caches the recall for 10 minutes; a slow or
// unreachable Durango never holds a turn back for more than a few seconds.
export const DURANGO_PROFILE_MEMORY_WAIT_MS = 4_000;
export const fetchDurangoProfileMemoryBlock = async (): Promise<string> => {
  if (!window.orion?.durangoProfileMemory) return '';
  try {
    const result = await Promise.race([
      window.orion.durangoProfileMemory(),
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), DURANGO_PROFILE_MEMORY_WAIT_MS)),
    ]);
    return result?.ok ? result.block : '';
  } catch {
    return '';
  }
};

// Caption for a turn that ended while the harness still owns live background
// tasks (subagents, workflows, backgrounded shell commands). Task descriptions
// come from the driver's done event; naming them lets the user tell a genuine
// wait from e.g. a dev server that will never exit. The store's restart
// migration matches this caption by pattern — keep the two in sync.
export const waitingOnBackgroundStatusText = (tasks: string[]): string => {
  const clip = (text: string) => (text.length > 80 ? `${text.slice(0, 79)}…` : text);
  if (tasks.length === 1) return `Waiting on background task: ${clip(tasks[0])}…`;
  const shown = tasks.slice(0, 2).map(clip).join(', ');
  const more = tasks.length - 2;
  return `Waiting on ${tasks.length} background tasks: ${shown}${more > 0 ? ` (+${more} more)` : ''}…`;
};

// Caption of a turn that ended with actions still pending on the user
// (request_user_action), from the thread or its subagents: the agent stopped
// on purpose and is re-invoked once they are answered. Back to "Finished."
// when the last one is.
export const WAITING_ON_USER_PREFIX = 'Waiting on you: ';
export const waitingOnUserStatusText = (threadId: string): string | undefined => {
  const pending = pendingUserActions(useOrionStore.getState().threads, threadId);
  if (pending.length === 0) return undefined;
  const first = pending[0].action.replace(/\s+/g, ' ').trim();
  const clipped = first.length > 80 ? `${first.slice(0, 79)}…` : first;
  return `${WAITING_ON_USER_PREFIX}${clipped}${pending.length > 1 ? ` (+${pending.length - 1} more)` : ''}`;
};

/**
 * The "Needs you" requests a bot may answer for the user on a thread (its
 * subagents' too, as its card shows them), and the secret ones it may not.
 */
export const threadRequestsForBots = (threads: Thread[], threadId: string) => {
  const pending = pendingUserActions(threads, threadId);
  return {
    requests: pending
      .filter((action) => !action.secret)
      .map((action) => ({
        id: action.id,
        action: action.action,
        ...(action.url ? { url: action.url } : {}),
        ...(action.threadId !== threadId ? { threadId: action.threadId } : {}),
      })),
    secretIds: pending.filter((action) => action.secret).map((action) => action.id),
  };
};

// A bot's follow-up prompt asks for a report back (bot-replies.js); as the
// reply to a request, no report is owed, so that ask goes.
export const botFollowUpReplyText = (prompt: string) =>
  prompt.replace(/\n\n\(From the bot "[^"\n]*": end with a concise report of the outcome;[\s\S]*\)\s*$/, '').trim();

// Pending actions count a thread's subagents, so the caption can sit on any
// ancestor of the thread whose action went: settle each one up the chain.
export const settleWaitingOnUserCaptions = (threadId: string) => {
  const state = useOrionStore.getState();
  const seen = new Set<string>();
  let thread = state.threads.find((candidate) => candidate.id === threadId);
  while (thread && !seen.has(thread.id)) {
    seen.add(thread.id);
    if (pendingUserActions(state.threads, thread.id).length > 0) return;
    // Only a thread whose last turn finished can carry the caption.
    if (thread.summary.lastAgentRun?.status === 'done') {
      state.updateThreadTranscript(thread.id, (transcript) => {
        const lastRun = [...transcript.messages].reverse().find((message) => message.role === 'agent');
        if (lastRun?.status !== 'done' || !lastRun.statusText?.startsWith(WAITING_ON_USER_PREFIX)) return transcript;
        return {
          ...transcript,
          messages: transcript.messages.map((message) =>
            message.id === lastRun.id ? { ...message, statusText: 'Finished.' } : message
          ),
        };
      });
    }
    const parentId = thread.parentThreadId;
    thread = parentId ? state.threads.find((candidate) => candidate.id === parentId) : undefined;
  }
};

/** How a steer ended: in the turn, queued for its end, handed back, or cancelled by Stop. */
export type SteerOutcome = 'steered' | 'queued' | 'unsteered' | 'cancelled' | 'rejected' | 'unconfirmed';
