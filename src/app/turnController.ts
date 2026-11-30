import type { MutableRefObject } from 'react';
import { toast } from 'sonner';
import {
  findAgentModel,
  defaultAgentModelId,
  type AgentModel,
} from '../agentCatalog';
import {
  useOrionStore,
  findProjectById,
  flushOrionThreadsSave,
  isNoProjectId,
  STEERED_RUN_CAPTION,
  type FileAttachment,
  type LinkedBoardTask,
  type Message,
  type Thread,
  type ThreadTranscript,
} from '../store';
import type { ExplainApproval } from './ApprovalCard';
import { asyncAnswerText, type CodexQuestionRequest } from './CodexQuestions';
import { botThreadOwner, stampNextBotThreadTurn } from './durangoDispatch';
import {
  durangoWorkspaceName,
  managedThreadDurangoWorkspace,
  mergeThreadDurangoWorkspaces,
  threadDurangoWorkspaces,
} from './durangoWorkspace';
import {
  resolveActiveRunModelId,
  resolveActiveRunSteerSupport,
  type ActiveRunTracking,
} from './modelPrefs';
import { pendingRemoteSteers, remoteSteerContent, steeredMessageIds } from './pendingRemoteSteers';
import { loadedMessages, REMOTE_STEER_ECHO_TIMEOUT_MS } from './threadHelpers';
export type ThreadSteeringCoordinator = {
  enqueue: <T>(threadId: string, run: (cancelled: () => boolean) => Promise<T>) => Promise<T>;
  cancel: (threadIds: Iterable<string>) => void;
};
import { isDefaultTitle } from './titles';
import type { RemoteThreadSync } from './useRemoteThreadSync';

export type RunOutputMessageEntry = { threadId: string; messageId: string; modelId?: string };

export type PreparedSteeredMessage = {
  userContent: string;
  tasksToInject: LinkedBoardTask[];
  turnAttachments: FileAttachment[];
};

export interface RecordSteeredMessageDeps {
  pinThreadToBottom: (threadId: string) => void;
  flushChunkBuffers: () => void;
  runOutputMessages: MutableRefObject<Map<string, RunOutputMessageEntry>>;
  getThreads: () => Thread[];
  getLoadedMessages: (threadId: string) => Message[] | undefined;
  updateThreadMessage: (threadId: string, messageId: string, patch: Partial<Message>) => void;
  updateThread: (threadId: string, patch: Partial<Thread>) => void;
  updateThreadTranscript: (
    threadId: string,
    updater: (transcript: ThreadTranscript) => ThreadTranscript
  ) => void;
  pushLinkedTaskStatus: (
    threadId: string,
    status: 'running' | 'finished' | 'done' | 'error',
    notes?: string,
    taskIds?: string[]
  ) => void;
  addMessageToThread: (threadId: string, message: Omit<Message, 'id' | 'ts'>) => string;
  steeredRunCaption?: string;
}

/**
 * Record a steered message into the live transcript, splitting the active
 * agent-run bubble cleanly (or repositioning an empty bubble below the steer)
 * so subsequent output renders in reading order.
 */
export function createRecordSteeredMessage(deps: RecordSteeredMessageDeps) {
  const caption = deps.steeredRunCaption ?? STEERED_RUN_CAPTION;
  return (threadId: string, runId: string, prepared: PreparedSteeredMessage) => {
    // Delivered into the live turn: record the fully prepared instruction in
    // the transcript and consume the linked-task context exactly once.
    deps.pinThreadToBottom(threadId);
    // Split the transcript at the steer point. The run streams into one
    // agent-run bubble, so appending the user message alone would leave it
    // pinned under a bubble that keeps growing above it (and the composer's
    // "Starting agent..." placeholder showing for a run already in flight).
    // Close out the current bubble first; after the user message lands below,
    // retarget the run's output to a fresh bubble so the rest of the turn
    // renders in reading order. The transcript still draws the parts and the
    // message as one run (AgentRunGroup in chat.tsx): one header, nothing
    // folded until the run ends. A bubble with no output yet moves below the
    // steered message instead — closing it would leave an empty zero-second
    // "Response" above the steer point. (Steering a retained background run
    // hits this: the driver opens a fresh turn and its `started {background}`
    // event can create the tracked bubble before this IPC reply resolves.)
    deps.flushChunkBuffers();
    const trackedRun = deps.runOutputMessages.current.get(runId);
    const splitRun = trackedRun && trackedRun.threadId === threadId ? trackedRun : undefined;
    const splitMessage = splitRun
      ? deps.getLoadedMessages(threadId)?.find((message) => message.id === splitRun.messageId)
      : undefined;
    const moveSplitMessage =
      !!splitMessage &&
      splitMessage.content.length === 0 &&
      (splitMessage.activities?.length ?? 0) === 0;
    // A steer doesn't interrupt: a command or subagent still running keeps
    // going after the message, so its row moves below it with the rest of
    // the run (its keyed updates land in the continuation bubble).
    const carriedActivities =
      splitMessage && !moveSplitMessage
        ? (splitMessage.activities ?? []).filter(
            (activity) =>
              activity.type !== 'plan' &&
              Boolean(activity.key) &&
              (activity.status === 'running' || activity.status === 'waiting')
          )
        : [];
    if (splitMessage && !moveSplitMessage) {
      deps.updateThreadMessage(threadId, splitMessage.id, {
        status: 'done',
        completedAt: new Date().toISOString(),
        statusText: caption,
        ...(carriedActivities.length > 0
          ? {
              activities: (splitMessage.activities ?? []).filter(
                (activity) => !carriedActivities.includes(activity)
              ),
            }
          : {}),
      });
    }
    if (prepared.tasksToInject.length > 0) {
      const injectedIds = new Set(prepared.tasksToInject.map((task) => task.id));
      const currentLinkedTasks =
        deps.getThreads().find((thread) => thread.id === threadId)?.linkedTasks ?? [];
      deps.updateThread(threadId, {
        linkedTasks: currentLinkedTasks.map((task) =>
          injectedIds.has(task.id) ? { ...task, injected: true } : task
        ),
      });
      deps.pushLinkedTaskStatus(threadId, 'running');
    }
    deps.addMessageToThread(threadId, {
      role: 'user',
      content: prepared.userContent,
      attachments: prepared.turnAttachments,
      steer: true,
      ...(prepared.tasksToInject.length > 0
        ? {
            linkedTasks: prepared.tasksToInject.map((task) => ({
              id: task.id,
              title: task.title,
              description: task.description,
            })),
          }
        : {}),
    });
    if (splitMessage && moveSplitMessage) {
      // Same run, same bubble — it just hasn't streamed anything yet, so
      // repositioning it below the steered message keeps reading order
      // without leaving an empty closed bubble behind. No retarget needed.
      deps.updateThreadTranscript(threadId, (transcript) => {
        const bubble = transcript.messages.find((message) => message.id === splitMessage.id);
        if (!bubble) return transcript;
        return {
          ...transcript,
          messages: [...transcript.messages.filter((message) => message.id !== bubble.id), bubble],
        };
      });
    } else if (splitMessage) {
      const continuationMessageId = deps.addMessageToThread(threadId, {
        role: 'agent',
        content: '',
        kind: 'agent-run',
        status: 'running',
        statusText: "I'm working on this now.",
        startedAt: new Date().toISOString(),
        // The rest of the same run, after the steer.
        continuation: true,
        activities: carriedActivities.map((activity) => ({ ...activity, contentOffset: 0 })),
        ...(splitMessage.command ? { command: splitMessage.command } : {}),
        ...(splitMessage.modelId ? { modelId: splitMessage.modelId } : {}),
      });
      deps.runOutputMessages.current.set(runId, {
        threadId,
        messageId: continuationMessageId,
        modelId: splitMessage.modelId ?? trackedRun?.modelId,
      });
    }
  };
}

export interface AnswerAsyncQuestionDeps {
  steeringCoordinatorRef: MutableRefObject<ThreadSteeringCoordinator>;
  answerCodexQuestions?: (
    runId: string,
    requestId: string | number,
    answers: Record<string, string[]>,
    text?: string
  ) => Promise<boolean | 'delivered'>;
  recordSteeredMessage: (
    threadId: string,
    runId: string,
    prepared: PreparedSteeredMessage
  ) => void;
  performSteerWithContent: (
    threadId: string,
    promptText: string,
    attachments: FileAttachment[],
    cancelled: () => boolean
  ) => Promise<unknown>;
}

/**
 * Deliver an asynchronous Codex question card answer serialized through the
 * thread's steering coordinator, suppressing fallback delivery and late
 * transcript updates if Stop cancels the thread while in flight.
 */
export function createAnswerAsyncQuestion(deps: AnswerAsyncQuestionDeps) {
  return (request: CodexQuestionRequest, answers: Record<string, string[]>): Promise<boolean> =>
    deps.steeringCoordinatorRef.current.enqueue(request.threadId, async (cancelled) => {
      if (cancelled()) return false;
      const text = asyncAnswerText(request, answers);
      const sendAnswer = deps.answerCodexQuestions ?? window.orion?.answerCodexQuestions;
      const accepted = await sendAnswer?.(request.runId, request.requestId, answers, text);
      if (cancelled() || !accepted) return false;
      if (accepted === 'delivered') {
        deps.recordSteeredMessage(request.threadId, request.runId, {
          userContent: text,
          tasksToInject: [],
          turnAttachments: [],
        });
      } else {
        // Keep the original cancellation identity through fallback preparation
        // and dispatch. Re-enqueueing here would capture a post-Stop generation.
        await deps.performSteerWithContent(request.threadId, text, [], cancelled);
      }
      return !cancelled();
    });
}

export function createExplainApproval(params: {
  resolveUtilityTurn: () => { modelId?: string | null; reasoningEffort?: string | null };
  selectedThread: Thread | undefined;
  activeWorkingDir: string | null;
}): ExplainApproval | undefined {
  const { resolveUtilityTurn, selectedThread, activeWorkingDir } = params;
  if (!window.orion?.explainApproval || !resolveUtilityTurn().modelId) return undefined;
  return (approval, key) => {
    const turn = resolveUtilityTurn();
    const thread = selectedThread;
    if (!turn.modelId || !thread) return Promise.resolve(null);
    return (
      window.orion?.explainApproval?.({
        key,
        threadId: thread.id,
        approval,
        modelId: turn.modelId,
        reasoningEffort: turn.reasoningEffort ?? undefined,
        // A remote thread's folder is on its own machine.
        projectPath: thread.remote ? undefined : (activeWorkingDir ?? undefined),
      }) ?? Promise.resolve(null)
    );
  };
}

export function createEnsureThreadDurangoWorkspace(deps: {
  markWorkspaceThreads: (kind: 'setup' | 'removal', threadIds: Iterable<string>, pending: boolean) => void;
  updateThread: (threadId: string, patch: Partial<Thread>) => void;
}) {
  return async (threadId: string, seed: string): Promise<{ ok: true } | { ok: false; error: string }> => {
    const state = useOrionStore.getState();
    const thread = state.threads.find((candidate) => candidate.id === threadId);
    if (!thread) return { ok: false, error: 'Thread no longer exists' };
    if (
      managedThreadDurangoWorkspace(thread) !== undefined ||
      state.durangoWorkspaceSettings?.enabled === false ||
      thread.parentThreadId ||
      thread.branchedFromThreadId ||
      Object.values(thread.agentSessionIds ?? {}).some(Boolean) ||
      // A thread whose workspace was removed starts over in a new one.
      (!thread.durangoWorkspaceRemovedAt && Boolean(thread.summary.lastAgentRun))
    ) {
      return { ok: true };
    }
    const project = findProjectById(state, thread.projectId);
    if (!project || isNoProjectId(project.id) || !window.orion?.createDurangoWorkspace) return { ok: true };
    const inspection = await window.orion
      .inspectDurangoWorkspaceProject?.({ projectPath: project.path })
      .catch(() => null);
    if (!inspection?.eligible) return { ok: true };

    deps.markWorkspaceThreads('setup', [threadId], true);
    try {
      const name = durangoWorkspaceName(seed || (isDefaultTitle(thread.title) ? '' : thread.title));
      const result = await window.orion.createDurangoWorkspace({ projectPath: project.path, name, threadId });
      if (!result.ok || !result.workspace) {
        return {
          ok: false,
          error:
            `Could not create a Durango workspace: ${result.error ?? 'unknown error'}. ` +
            'Turn off automatic workspaces in Settings → Workspaces to work in the project directory.',
        };
      }
      const workspace = result.workspace;
      const liveThread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
      if (!liveThread) {
        // Deleted while the workspace was being made: nothing can use it.
        void window.orion.removeDurangoWorkspace?.({
          name: workspace.name,
          repo: workspace.repo,
          path: workspace.path,
          force: true,
          expectedPath: workspace.path,
          expectedCreatedAt: workspace.createdAt || undefined,
        });
        return { ok: false, error: 'Thread no longer exists' };
      }
      const existingWorkspaces = threadDurangoWorkspaces(liveThread);
      const mergedWorkspaces =
        existingWorkspaces.length > 0 ? mergeThreadDurangoWorkspaces([workspace], existingWorkspaces) : undefined;
      deps.updateThread(threadId, {
        durangoWorkspace: workspace,
        ...(mergedWorkspaces ? { durangoWorkspaces: mergedWorkspaces } : {}),
      });
      // Record it before the agent starts, so a crash can never leave a
      // session in the workspace that the thread does not know about.
      await flushOrionThreadsSave();
      const failedClones = result.failedClones ?? [];
      const hints = result.hints ?? [];
      if (failedClones.length > 0 || hints.length > 0) {
        toast.warning(`Workspace ${workspace.name} may need its dependencies installed`, {
          description: hints.join('; ') || failedClones.join(', '),
        });
      }
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: `Could not create a Durango workspace: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      deps.markWorkspaceThreads('setup', [threadId], false);
    }
  };
}

export function createStampBotThreadTurn(deps: {
  continuationTurnsRef: MutableRefObject<Set<string>>;
  updateThread: (threadId: string, patch: Partial<Thread>) => void;
}) {
  return (
    threadId: string,
    promptText: string,
    triggerOpt?: { trigger: 'person' | 'ship_button' | 'external'; changeId?: string; surface?: string } | null
  ) => {
    if (triggerOpt === null || deps.continuationTurnsRef.current.has(threadId)) return;
    const current = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
    if (!current || !botThreadOwner(current)) return;
    const loaded = loadedMessages(threadId);
    const runOffset = loaded
      ? loaded.filter((message) => message.role === 'agent' && message.kind === 'agent-run').length
      : current.summary.agentRunCount;
    const trigger = triggerOpt?.trigger ?? 'person';
    const surface = triggerOpt?.surface ?? (trigger === 'person' ? 'desktop' : undefined);
    const changeId = triggerOpt?.changeId;
    const promptPreview =
      trigger !== 'ship_button' ? promptText.replace(/\s+/g, ' ').trim().slice(0, 240) || undefined : undefined;
    deps.updateThread(
      threadId,
      stampNextBotThreadTurn(current, {
        runOffset,
        trigger,
        ...(changeId ? { changeId } : {}),
        ...(surface ? { surface } : {}),
        ...(promptPreview ? { promptPreview } : {}),
        startedAt: new Date().toISOString(),
      })
    );
  };
}

export function createSteerHelpers(deps: {
  activeRunsByThreadRef: MutableRefObject<Record<string, string>>;
  activeRunMetaRef: MutableRefObject<Map<string, ActiveRunTracking>>;
  remoteActiveRunsRef: MutableRefObject<
    Map<string, Pick<ActiveRunTracking, 'modelId' | 'dispatchModelId' | 'steerSupported'>>
  >;
  runOutputMessages: MutableRefObject<Map<string, RunOutputMessageEntry>>;
  agentModels: AgentModel[];
  runningAgentMessageModelId: (threadId: string) => string | undefined;
  pendingRemoteSteersRef: MutableRefObject<Map<string, number>>;
  removeQueuedThreadMessage: (threadId: string, queuedId: string) => void;
  restoreComposerDraft: (threadId: string, text: string, attachments: FileAttachment[]) => void;
  updateThread: (threadId: string, patch: Partial<Thread>) => void;
  pinThreadToBottom: (threadId: string) => void;
  steeringCoordinatorRef: MutableRefObject<ThreadSteeringCoordinator>;
  remoteThreadSyncRef: MutableRefObject<RemoteThreadSync | null>;
  setQueueRetryTick: (updater: (tick: number) => number) => void;
}) {
  const steerTargetForThread = (threadId: string) => {
    const runId = deps.activeRunsByThreadRef.current[threadId];
    const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
    const tracked = runId ? deps.activeRunMetaRef.current.get(runId) : undefined;
    const canSteer =
      Boolean(runId) &&
      Boolean(thread) &&
      resolveActiveRunSteerSupport({
        trackedRun: tracked,
        threadModelId: thread?.modelId ?? defaultAgentModelId,
        findModel: (id) => findAgentModel(deps.agentModels, id),
      });
    const activeModelId = runId
      ? resolveActiveRunModelId({
          trackedRunModelId: tracked?.modelId ?? deps.runOutputMessages.current.get(runId)?.modelId,
          threadModelId: thread?.modelId ?? defaultAgentModelId,
        })
      : undefined;
    const agentModel = activeModelId ? findAgentModel(deps.agentModels, activeModelId) : undefined;
    if (!runId || !thread || !agentModel || !canSteer || !window.orion?.steerAgentTurn) {
      return null;
    }
    return { runId, agentModel };
  };

  // A thread on another machine (remote control) is steered there: its turn
  // runs on that machine, so there is no local run to push into.
  const remoteSteerTarget = (threadId: string) => {
    const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
    const remote = thread?.remote;
    if (!thread || !remote?.threadId || thread.status !== 'running' || !window.orion?.remoteSteerTurn) return null;
    const canSteer = resolveActiveRunSteerSupport({
      remoteActive: deps.remoteActiveRunsRef.current.get(threadId),
      runningMessageModelId: deps.runningAgentMessageModelId(threadId),
      remoteHostModelId: remote.hostSettings?.modelId,
      remoteRunning: true,
      threadModelId: thread.modelId ?? defaultAgentModelId,
      findModel: (id) => findAgentModel(deps.agentModels, id),
    });
    if (!canSteer) return null;
    return { machineId: remote.machineId, machineName: remote.machineName, threadId: remote.threadId };
  };

  // Steer a remote thread's running turn. The message stays this machine's
  // until that machine has put it into the turn: anything it refuses goes
  // back into the queue here (and sends when the turn ends, as an
  // unsteerable local turn's would), or to the composer after a Stop.
  // Serialized per thread with the steering coordinator, so steers arrive in
  // the order they were made, and the queue holds its end-of-turn send while
  // one is on its way.
  const steerRemoteThread = (
    threadId: string,
    promptText: string,
    attachments: FileAttachment[],
    queuedId?: string
  ): Promise<void> => {
    const store = useOrionStore.getState();
    const queue = store.threads.find((candidate) => candidate.id === threadId)?.queuedMessages ?? [];
    const index = queuedId ? queue.findIndex((queued) => queued.id === queuedId) : queue.length;
    const message = queuedId ? queue[index] : { id: crypto.randomUUID(), text: promptText, attachments };
    if (!message) return Promise.resolve();
    const followers = queue.slice(index + 1).map((queued) => queued.id);
    const steerContent = remoteSteerContent(message.text, message.attachments ?? []);
    pendingRemoteSteers.add(threadId, {
      id: message.id,
      content: steerContent,
      attachments: message.attachments ?? [],
      ts: new Date().toISOString(),
      state: 'sending',
      earlierIds: steeredMessageIds(useOrionStore.getState().transcripts[threadId]?.messages, steerContent),
    });
    if (queuedId) deps.removeQueuedThreadMessage(threadId, queuedId);
    const pending = deps.pendingRemoteSteersRef.current;
    pending.set(threadId, (pending.get(threadId) ?? 0) + 1);
    const restore = (cancelled: boolean) => {
      pendingRemoteSteers.remove(threadId, message.id);
      if (cancelled) {
        deps.restoreComposerDraft(threadId, message.text, message.attachments ?? []);
        return;
      }
      const current =
        useOrionStore.getState().threads.find((candidate) => candidate.id === threadId)?.queuedMessages ?? [];
      if (current.some((queued) => queued.id === message.id)) return;
      const before = current.findIndex((queued) => followers.includes(queued.id));
      const next = [...current];
      next.splice(before === -1 ? next.length : before, 0, message);
      deps.updateThread(threadId, { queuedMessages: next });
    };
    deps.pinThreadToBottom(threadId);
    return deps.steeringCoordinatorRef.current
      .enqueue(threadId, async (cancelled: () => boolean) => {
        if (cancelled()) return restore(true);
        const target = remoteSteerTarget(threadId);
        if (!target || !window.orion?.remoteSteerTurn) return restore(false);
        const result = await window.orion
          .remoteSteerTurn({
            machineId: target.machineId,
            threadId: target.threadId,
            prompt: message.text,
            attachments: message.attachments ?? [],
          })
          .catch((error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : undefined }));
        if (result?.ok) {
          pendingRemoteSteers.markSent(threadId, message.id);
          deps.remoteThreadSyncRef.current?.refreshSoon(threadId, { force: true });
          window.setTimeout(() => pendingRemoteSteers.remove(threadId, message.id), REMOTE_STEER_ECHO_TIMEOUT_MS);
          return;
        }
        restore(cancelled());
        if (!cancelled()) {
          toast.info(
            `Couldn't steer the turn on ${target.machineName}${result?.error ? ` (${result.error})` : ''} — the message will send when it ends.`
          );
        }
      })
      .finally(() => {
        const count = (pending.get(threadId) ?? 1) - 1;
        if (count > 0) pending.set(threadId, count);
        else pending.delete(threadId);
        deps.setQueueRetryTick((tick) => tick + 1);
      });
  };

  return { steerTargetForThread, remoteSteerTarget, steerRemoteThread };
}
