import { claudeFallbackModels } from '../shared/claude-catalog.js';
import { branchFamilyThreadIds, createBtwBranch, createThreadBranchFamily } from '../thread-branching';
import { summarizeThreadMessages } from '../thread-shell.js';
import { preferredCodexEffort } from '../app/modelPrefs';
import { REMOTE_SETTING_FIELDS } from '../app/remoteThreads';
import { reconcileImportedMessages, shouldUpdateImportedTitle } from '../session-import-helpers.js';
import { defaultAgentModelId } from '../agentCatalog';
import type { OrionSliceCreator, OrionState, Thread } from './types';
import {
  findThread,
  MAX_THREAD_PANES,
  paneLimit,
  panesAfterRemoval,
  panesForSelection,
  pruneSavedViews,
  replaceThreadAt,
  savedViewName,
  shellOfRecord,
  syncSavedView,
  threadIndexById,
  threadsWithOpenedSeen,
  transcriptOfRecord,
  withThreadUpdates,
} from './defaults';
import {
  ensureThreadTranscript,
  holdThreadTranscript,
  pendingTranscriptOps,
  transcriptChange,
} from './persistence';

export type ThreadsSlice = Pick<
  OrionState,
  | 'threads'
  | 'selectedThreadId'
  | 'paneThreadIds'
  | 'composerDrafts'
  | 'botDrafts'
  | 'savedViews'
  | 'activeSavedViewId'
  | 'setThreadAgentSession'
  | 'importThreads'
  | 'syncImportedThread'
  | 'createThread'
  | 'branchThread'
  | 'selectThread'
  | 'openThreadInSplit'
  | 'closeThreadPane'
  | 'maximizeThreadPane'
  | 'openSavedView'
  | 'deleteSavedView'
  | 'updateThread'
  | 'placeSidebarThreads'
  | 'setComposerDraft'
  | 'setBotDraft'
  | 'deleteThread'
  | 'queueMessageToThread'
  | 'removeQueuedThreadMessage'
>;

export const createThreadsSlice: OrionSliceCreator<ThreadsSlice> = (set, get) => ({
  threads: [],
  selectedThreadId: null,
  paneThreadIds: [],
  composerDrafts: {},
  botDrafts: {},
  savedViews: [],
  activeSavedViewId: null,

  setThreadAgentSession: (threadId, providerId, sessionId) =>
    set((state) => {
      const index = threadIndexById(state.threads).get(threadId);
      if (index === undefined) return {};
      const thread = state.threads[index];
      const nextPending = thread.pendingForkProviders?.filter((p) => p !== providerId);
      const pendingUnchanged =
        nextPending === thread.pendingForkProviders ||
        (Array.isArray(nextPending) &&
          Array.isArray(thread.pendingForkProviders) &&
          nextPending.length === thread.pendingForkProviders.length);
      if (
        thread.agentSessionIds?.[providerId] === sessionId &&
        pendingUnchanged &&
        (providerId !== 'codex' || thread.codexForkPoint === undefined)
      ) {
        return {};
      }
      const nextThread: Thread = {
        ...thread,
        agentSessionIds: { ...thread.agentSessionIds, [providerId]: sessionId },
        // A branched thread's first turn forks the inherited session
        // and reports the fork's id; from here on resume in place.
        pendingForkProviders: nextPending,
        ...(providerId === 'codex' ? { codexForkPoint: undefined } : {}),
      };
      return { threads: replaceThreadAt(state.threads, index, nextThread) };
    }),

  importThreads: ({ projects, threads }) => {
    if (projects.length === 0 && threads.length === 0) return;
    set((state) => {
      const knownProjectIds = new Set(state.projects.map((project) => project.id));
      const newProjects = projects.filter((project) => !knownProjectIds.has(project.id));
      const known = threadIndexById(state.threads);
      const newThreads = threads.filter((thread) => !known.has(thread.id));
      // Imported transcripts arrive whole; they stay loaded until saved.
      const transcripts = newThreads.length > 0 ? { ...state.transcripts } : state.transcripts;
      for (const thread of newThreads) transcripts[thread.id] = transcriptOfRecord(thread);
      return {
        // The sidebar orders projects and threads by activity, so imported
        // history lands in its chronological place wherever it's appended.
        projects: [...state.projects, ...newProjects],
        threads: [...state.threads, ...newThreads.map(shellOfRecord)],
        transcripts,
      };
    });
  },

  syncImportedThread: (threadId, incoming) => {
    let outcome: {
      addedCount: number;
      updatedCount: number;
      changed: boolean;
      skippedReason?: 'not-found' | 'active-run' | 'binding-changed';
    } = { addedCount: 0, updatedCount: 0, changed: false };
    const syncedAt = incoming.updatedAt || new Date().toISOString();
    set((state) => {
      const targetThread = state.threads.find((candidate) => candidate.id === threadId);
      if (!targetThread || targetThread.remote) {
        outcome = { addedCount: 0, updatedCount: 0, changed: false, skippedReason: 'not-found' };
        return {};
      }
      const existingTranscript = state.transcripts[threadId];
      const threadStatus = targetThread.status as string;
      const hasRunningMessage =
        existingTranscript?.messages.some((message) => message.status === 'running') ?? false;
      const hasActiveRun =
        threadStatus === 'running' ||
        threadStatus === 'starting' ||
        targetThread.summary?.workingSince != null ||
        (targetThread.summary?.runningRunStarts?.length ?? 0) > 0 ||
        hasRunningMessage;
      if (hasActiveRun) {
        outcome = { addedCount: 0, updatedCount: 0, changed: false, skippedReason: 'active-run' };
        return {};
      }

      const liveSessionId = targetThread.agentSessionIds?.[incoming.providerId] ?? null;
      const importedSessionId =
        targetThread.importedFrom?.providerId === incoming.providerId
          ? targetThread.importedFrom.sessionId
          : null;
      const bindingChanged =
        (liveSessionId !== null && liveSessionId !== incoming.sessionId) ||
        (liveSessionId === null && importedSessionId !== incoming.sessionId) ||
        (incoming.expectedAgentSessionId !== undefined && liveSessionId !== incoming.expectedAgentSessionId) ||
        (incoming.expectedImportedSessionId !== undefined &&
          importedSessionId !== incoming.expectedImportedSessionId) ||
        Boolean(targetThread.pendingResumeContext && liveSessionId === null);
      if (bindingChanged) {
        outcome = { addedCount: 0, updatedCount: 0, changed: false, skippedReason: 'binding-changed' };
        return {};
      }

      const precomputed = existingTranscript
        ? reconcileImportedMessages(existingTranscript.messages, incoming.messages)
        : null;
      if (precomputed) {
        outcome = {
          addedCount: precomputed.addedCount,
          updatedCount: precomputed.updatedCount,
          changed: precomputed.changed,
        };
      }
      return transcriptChange(
        state,
        threadId,
        (transcript) => {
          const reconciled =
            precomputed && transcript === existingTranscript
              ? precomputed
              : reconcileImportedMessages(transcript.messages, incoming.messages);
          outcome = {
            addedCount: reconciled.addedCount,
            updatedCount: reconciled.updatedCount,
            changed: reconciled.changed,
          };
          if (!reconciled.changed) return transcript;
          return { ...transcript, messages: reconciled.messages };
        },
        {
          shellPatch: (shell) => {
            const nextTitle = shouldUpdateImportedTitle(shell.title, incoming.title)
              ? incoming.title!.trim()
              : shell.title;
            const syncedMessageCount = precomputed
              ? precomputed.messages.length
              : Math.max(shell.summary?.messageCount ?? 0, incoming.messages.length);
            const existingImported = shell.importedFrom;
            const sourceCounts = {
              ...(typeof incoming.sourceTurnCount === 'number' && Number.isFinite(incoming.sourceTurnCount)
                ? { sourceTurnCount: incoming.sourceTurnCount }
                : {}),
              ...(typeof incoming.sourceMessageCount === 'number' && Number.isFinite(incoming.sourceMessageCount)
                ? { sourceMessageCount: incoming.sourceMessageCount }
                : {}),
              ...(incoming.sourceUpdatedAt || incoming.updatedAt
                ? { sourceUpdatedAt: incoming.sourceUpdatedAt ?? incoming.updatedAt }
                : {}),
            };
            const nextImportedFrom = existingImported
              ? {
                  ...existingImported,
                  lastSyncedAt: syncedAt,
                  syncedMessageCount,
                  ...sourceCounts,
                }
              : {
                  providerId: incoming.providerId,
                  sessionId: incoming.sessionId,
                  importedAt: shell.createdAt,
                  lastSyncedAt: syncedAt,
                  syncedMessageCount,
                  ...sourceCounts,
                };
            return {
              ...(nextTitle !== shell.title ? { title: nextTitle } : {}),
              importedFrom: nextImportedFrom,
            };
          },
        }
      );
    });
    return outcome;
  },

  createThread: (projectId, title, options) => {
    // Inherit model + settings from the most recently used thread in the
    // same project so new top-level threads default to what the user last
    // picked. Hidden/background subagents must not become that default;
    // child threads inherit from their explicit parent instead.
    const threadActivityTime = (t: Thread) => new Date(t.summary.lastMessage?.ts ?? t.createdAt).getTime();
    const projectThreads = get().threads.filter((t) => t.projectId === projectId);
    const parentThread = options?.parentThreadId
      ? projectThreads.find((t) => t.id === options.parentThreadId)
      : undefined;
    const lastProjectThread =
      parentThread ??
      projectThreads
        .filter((t) => !t.parentThreadId && !t.subagent)
        .sort((a, b) => threadActivityTime(b) - threadActivityTime(a))[0] ??
      // A project with no thread yet (No project on a fresh machine, a
      // project just added) takes what was last run anywhere on this
      // machine rather than a fixed provider that may not even be
      // installed here. Mirrors of other machines' threads ran there.
      get()
        .threads.filter(
          (t) => !t.parentThreadId && !t.subagent && !t.remote && !t.spawnedBy && t.summary.messageCount > 0
        )
        .sort((a, b) => threadActivityTime(b) - threadActivityTime(a))[0];

    // Claude Code CLI is a terminal-hosted pseudo-model; it must be picked
    // deliberately per thread, so new threads fall back to the first Claude model
    // instead of inheriting it.
    const inheritedModelId =
      lastProjectThread?.modelId === 'claude:claude-code-cli'
        ? claudeFallbackModels[0].id
        : lastProjectThread?.modelId;

    const modelId = options?.modelId ?? inheritedModelId ?? get().defaultModelId ?? defaultAgentModelId;
    // Persistent mode requires a fresh opt-in. For a new conversation, fall
    // back to the model's ordinary effort instead of losing it after Persistent.
    const inheritedEffort = lastProjectThread?.codexReasoningEffort;
    const userThread = !options?.parentThreadId && options?.select !== false && !options?.subagent && !options?.spawnedBy;
    const codexReasoningEffort = inheritedEffort && inheritedEffort !== 'persistent'
      ? inheritedEffort
      : userThread ? preferredCodexEffort(get(), projectId, modelId) : undefined;
    const newThread: Thread = {
      id: crypto.randomUUID(),
      projectId,
      title: title || `Thread ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
      status: 'idle',
      modelId,
      accessMode: options?.accessMode ?? lastProjectThread?.accessMode ?? 'full-access',
      codexReasoningEffort,
      codexServiceTier: lastProjectThread?.codexServiceTier,
      claudeReasoningEffort: lastProjectThread?.claudeReasoningEffort,
      claudeContextWindow: lastProjectThread?.claudeContextWindow,
      grokReasoningEffort: lastProjectThread?.grokReasoningEffort,
      grokServiceTier: lastProjectThread?.grokServiceTier,
      museReasoningEffort: lastProjectThread?.museReasoningEffort,
      antigravityReasoningEffort: lastProjectThread?.antigravityReasoningEffort,
      openCodeReasoningEffort: lastProjectThread?.openCodeReasoningEffort,
      createdAt: new Date().toISOString(),
      parentThreadId: options?.parentThreadId,
      spawnId: options?.spawnId,
      ...(options?.spawnedBy ? { spawnedBy: options.spawnedBy } : {}),
      ...(typeof options?.remoteHopDepth === 'number' && options.remoteHopDepth >= 1
        ? { remoteHopDepth: Math.floor(options.remoteHopDepth) }
        : {}),
      ...(Array.isArray(options?.remoteOriginChain) && options.remoteOriginChain.length > 0
        ? { remoteOriginChain: options.remoteOriginChain }
        : {}),
      hiddenFromRecent: options?.hiddenFromRecent,
      subagent: options?.subagent,
      ...((options?.fleetWorkingDir ?? parentThread?.fleetWorkingDir) && options?.durangoWorkspace === undefined
        ? { fleetWorkingDir: options?.fleetWorkingDir ?? parentThread?.fleetWorkingDir } : {}),
      // Subagents work in their driver's directory. A workspace the driver's
      // agent made itself is their run directory outright: their sessions
      // are new, so nothing was recorded elsewhere.
      durangoWorkspace:
        options?.durangoWorkspace !== undefined
          ? options.durangoWorkspace
          : parentThread?.durangoWorkspace
            ? { ...parentThread.durangoWorkspace, adopted: undefined }
            : parentThread?.durangoWorkspace,
      summary: summarizeThreadMessages([]),
    };
    set((state) => ({
      threads: [newThread, ...state.threads],
      transcripts: { ...state.transcripts, [newThread.id]: { messages: [] } },
      ...(options?.select === false
        ? {}
        : {
            selectedProjectId: projectId,
            ...syncSavedView(state, panesForSelection(state, newThread.id), {
              threads: [newThread, ...state.threads],
            }),
          }),
    }));
    return newThread.id;
  },

  branchThread: async (sourceThreadId, options) => {
    // A thread on another machine has its context there (its agent
    // sessions); a copy here would start without it. Not yet.
    const source = get().threads.find((thread) => thread.id === sourceThreadId);
    if (source?.remote) {
      throw new Error(`Branching a thread that runs on ${source.remote.machineName} isn’t supported yet.`);
    }
    // The copy needs the transcripts of the thread and of the subagents
    // it carries along: load them, and keep them loaded until copied.
    const familyIds = options?.btwId ? [sourceThreadId] : branchFamilyThreadIds(get().threads, sourceThreadId);
    const releases = familyIds.map((id) => holdThreadTranscript(id));
    let family: ReturnType<typeof createThreadBranchFamily>;
    try {
      const loads = await Promise.allSettled(familyIds.map((id) => ensureThreadTranscript(id)));
      // A thread deleted meanwhile resolves to null and is simply not
      // copied; one that couldn't be read fails the whole branch rather
      // than leaving it out of the copy.
      const unreadable = familyIds.filter((_, index) => loads[index].status === 'rejected');
      if (unreadable.length > 0) {
        throw new Error(
          unreadable.includes(sourceThreadId)
            ? "This thread's transcript could not be read, so it was not branched."
            : `The transcript of ${unreadable.length === 1 ? 'a subagent' : `${unreadable.length} subagents`} could not be read, so the thread was not branched.`
        );
      }
      const state = get();
      if (options?.btwId) {
        const current = findThread(state.threads, sourceThreadId);
        const transcript = state.transcripts[sourceThreadId];
        family = current && transcript ? createBtwBranch(current, transcript, options.btwId) : null;
      } else {
        family = createThreadBranchFamily(state.threads, state.transcripts, sourceThreadId);
      }
    } finally {
      for (const release of releases) release();
    }
    if (!family) return null;
    const newThread = family.threads.find((thread) => thread.id === family!.rootId);
    if (!newThread) return null;
    set((state) => {
      const threads = [...family!.threads.map(shellOfRecord), ...state.threads];
      const transcripts = { ...state.transcripts };
      for (const thread of family!.threads) transcripts[thread.id] = transcriptOfRecord(thread);
      return {
        threads,
        transcripts,
        ...(options?.select === false
          ? {}
          : {
              selectedProjectId: newThread.projectId,
              ...syncSavedView(state, panesForSelection(state, newThread.id), { threads }),
            }),
      };
    });
    return family.rootId;
  },

  selectThread: (id) =>
    set((state) => {
      const thread = findThread(state.threads, id);

      return {
        ...syncSavedView(state, panesForSelection(state, id)),
        selectedProjectId: thread?.projectId ?? state.selectedProjectId,
        threads: id ? threadsWithOpenedSeen(state, id) : state.threads,
      };
    }),

  openThreadInSplit: (id) =>
    set((state) => {
      const thread = findThread(state.threads, id);
      if (!thread) return {};
      // Already on screen: focus it rather than opening a second copy —
      // two panes on one thread would fight over the same transcript.
      const paneThreadIds = state.paneThreadIds.includes(id)
        ? state.paneThreadIds
        : state.paneThreadIds.length >= paneLimit(state.splitViewSettings)
          ? null
          : [...state.paneThreadIds, id];
      if (!paneThreadIds) return {};
      return {
        ...syncSavedView(state, { selectedThreadId: id, paneThreadIds }),
        selectedProjectId: thread.projectId,
        threads: threadsWithOpenedSeen(state, id),
      };
    }),

  closeThreadPane: (id) =>
    set((state) => {
      if (!state.paneThreadIds.includes(id)) return {};
      const next = panesAfterRemoval(state, (paneId) => paneId === id);
      const focused = next.selectedThreadId ? state.threads.find((t) => t.id === next.selectedThreadId) : undefined;
      return {
        // Closing panes back down to a single thread retires the saved
        // view: the user has taken the split apart by hand.
        ...syncSavedView(state, next, { ejectOnCollapse: true }),
        selectedProjectId: focused?.projectId ?? state.selectedProjectId,
      };
    }),

  maximizeThreadPane: (id) =>
    set((state) => {
      if (!state.paneThreadIds.includes(id) || state.paneThreadIds.length <= 1) return {};
      const focused = state.threads.find((t) => t.id === id);
      return {
        ...syncSavedView(state, { selectedThreadId: id, paneThreadIds: [id] }, { ejectOnCollapse: true }),
        selectedProjectId: focused?.projectId ?? state.selectedProjectId,
        threads: threadsWithOpenedSeen(state, id),
      };
    }),

  openSavedView: (id) =>
    set((state) => {
      const view = state.savedViews.find((candidate) => candidate.id === id);
      if (!view) return {};
      // Threads deleted since the view was saved are simply left out.
      const paneThreadIds = view.threadIds
        .filter((threadId) => state.threads.some((thread) => thread.id === threadId))
        .slice(0, MAX_THREAD_PANES);
      if (paneThreadIds.length === 0) {
        return {
          ...(state.splitViewSettings.autoSave
            ? { savedViews: state.savedViews.filter((candidate) => candidate.id !== id) }
            : {}),
          activeSavedViewId: state.activeSavedViewId === id ? null : state.activeSavedViewId,
        };
      }
      const focusedId = paneThreadIds[0];
      const focused = state.threads.find((thread) => thread.id === focusedId);
      // Down to one surviving thread it is no longer a split: open that
      // thread and drop the entry, matching what closing panes does.
      const collapsed = paneThreadIds.length < 2;
      return {
        paneThreadIds,
        selectedThreadId: focusedId,
        selectedProjectId: focused?.projectId ?? state.selectedProjectId,
        threads: threadsWithOpenedSeen(state, paneThreadIds),
        ...(state.splitViewSettings.autoSave
          ? {
              savedViews: collapsed
                ? state.savedViews.filter((candidate) => candidate.id !== id)
                : state.savedViews.map((candidate) =>
                    candidate.id === id ? { ...candidate, threadIds: paneThreadIds } : candidate
                  ),
            }
          : {}),
        // With auto-save off the view is opened read-only: editing the
        // split on screen must not rewrite an entry the user is keeping.
        activeSavedViewId: collapsed || !state.splitViewSettings.autoSave ? null : id,
      };
    }),

  deleteSavedView: (id) =>
    set((state) => ({
      savedViews: state.savedViews.filter((view) => view.id !== id),
      activeSavedViewId: state.activeSavedViewId === id ? null : state.activeSavedViewId,
    })),

  updateThread: (id, updates) =>
    set((state) => {
      const index = threadIndexById(state.threads).get(id);
      if (index === undefined) return {};
      const current = state.threads[index];
      let effectiveUpdates = updates;
      // Track local setting edits on remote mirrors so host syncs never
      // clobber a newly picked setting whose baseline the host omitted.
      if (current.remote?.threadId && !('remote' in updates)) {
        const edited = REMOTE_SETTING_FIELDS.filter(
          (field) => field in updates && typeof updates[field] === 'string' && updates[field] !== current[field]
        );
        if (edited.length > 0) {
          const merged = Array.from(new Set([...(current.remote.localEditedSettings ?? []), ...edited]));
          effectiveUpdates = {
            ...updates,
            remote: { ...current.remote, localEditedSettings: merged },
          };
        }
      }
      const threads = replaceThreadAt(state.threads, index, withThreadUpdates(state, current, effectiveUpdates));
      return {
        threads,
        // Saved-view labels are derived from their current thread titles,
        // including automatic titles assigned after a view was created.
        ...(updates.title !== undefined
          ? {
              savedViews: state.savedViews.map((view) => {
                if (!view.threadIds.includes(id)) return view;
                const name = savedViewName(threads, view.threadIds);
                return view.name === name ? view : { ...view, name };
              }),
            }
          : {}),
      };
    }),

  placeSidebarThreads: (field, placements) =>
    set((state) => ({
      threads: state.threads.map((thread) => {
        const placement = placements.get(thread.id);
        return placement ? { ...thread, [field]: placement } : thread;
      }),
    })),

  setComposerDraft: (threadId, draft) =>
    set((state) => {
      const current = state.composerDrafts[threadId];
      if (!draft.text.trim() && draft.attachments.length === 0) {
        if (!current) return state;
        const { [threadId]: _removed, ...composerDrafts } = state.composerDrafts;
        return { composerDrafts };
      }
      if (current?.text === draft.text && current.attachments === draft.attachments) return state;
      return { composerDrafts: { ...state.composerDrafts, [threadId]: draft } };
    }),

  setBotDraft: (key, draft) =>
    set((state) => {
      const current = state.botDrafts[key];
      if (!draft.text.trim() && draft.files.length === 0) {
        if (!current) return state;
        const { [key]: _removed, ...botDrafts } = state.botDrafts;
        return { botDrafts };
      }
      if (current?.text === draft.text && current.files === draft.files) return state;
      return { botDrafts: { ...state.botDrafts, [key]: draft } };
    }),

  deleteThread: (id) =>
    set((state) => {
      // A deleted thread leaves every saved view it appeared in; a view
      // left with one thread goes with it.
      const threads = state.threads.filter((thread) => thread.id !== id);
      const { [id]: _removedDraft, ...composerDrafts } = state.composerDrafts;
      pendingTranscriptOps.delete(id);
      const { [id]: _removedTranscript, ...transcripts } = state.transcripts;
      const savedViews = pruneSavedViews(state.savedViews, threads);
      const panes = panesAfterRemoval(state, (paneId) => paneId === id);
      const focusedPaneThread = panes.selectedThreadId
        ? threads.find((thread) => thread.id === panes.selectedThreadId)
        : undefined;
      return {
        threads,
        transcripts: id in state.transcripts ? transcripts : state.transcripts,
        ...panes,
        selectedProjectId: focusedPaneThread?.projectId ?? state.selectedProjectId,
        composerDrafts: id in state.composerDrafts ? composerDrafts : state.composerDrafts,
        savedViews,
        activeSavedViewId: savedViews.some((view) => view.id === state.activeSavedViewId)
          ? state.activeSavedViewId
          : null,
      };
    }),

  queueMessageToThread: (threadId, message) => {
    const id = crypto.randomUUID();
    set((state) => {
      const idx = threadIndexById(state.threads).get(threadId);
      if (idx === undefined) return state;
      const target = state.threads[idx];
      return {
        threads: replaceThreadAt(state.threads, idx, {
          ...target,
          queuedMessages: [...(target.queuedMessages ?? []), { ...message, id }],
        }),
      };
    });
    return id;
  },

  removeQueuedThreadMessage: (threadId, messageId) =>
    set((state) => {
      const idx = threadIndexById(state.threads).get(threadId);
      if (idx === undefined) return state;
      const target = state.threads[idx];
      const existing = target.queuedMessages;
      if (!existing?.length) return state;
      const nextQueued = existing.filter((m) => m.id !== messageId);
      if (nextQueued.length === existing.length) return state;
      return {
        threads: replaceThreadAt(state.threads, idx, {
          ...target,
          queuedMessages: nextQueued,
          ...(!nextQueued.length ? { queuePaused: undefined } : {}),
        }),
      };
    }),
});
