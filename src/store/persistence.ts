import { getStorageHealth, markThreadLoadFailed, resetStorageHealth, updateStorageHealth } from './storageHealth';
import { perfStart, recordDesktopMetric } from '../app/desktopPerformance';
import type { StoreApi, UseBoundStore } from 'zustand';
import type { PersistStorage, StorageValue } from 'zustand/middleware';
import {
  agentModelSuccessors,
  agentProviders,
  claudeCodeCliModelId,
  defaultAgentModelId,
} from '../agentCatalog';
import {
  sameThreadSummary,
  summarizeThreadMessages,
} from '../thread-shell.js';
import {
  isResumableRestartThread,
  restoreShellFromPreviousRun as restoreShellFromPreviousRunCore,
  restoreTranscriptFromPreviousRun,
} from '../restart-recovery.js';
import { defaultWorkSummarySettings } from '../app/workSummarySettings';
import { migrateWorkspaceSyncSettings } from '../app/workspaceSyncConsent';
import { resolveOnboardingCompletedOnMerge } from '../app/onboarding';
import type {
  Message,
  OrionState,
  ProviderId,
  Thread,
  ThreadRecord,
  ThreadsPatch,
  ThreadTranscript,
  TranscriptRecipe,
} from './types';
import {
  defaultAppearanceSettings,
  defaultBrowserSettings,
  defaultDeploymentSettings,
  defaultDurangoDeployWatcherSettings,
  defaultDurangoDispatchSettings,
  defaultDurangoSettings,
  defaultDurangoWorkspaceSettings,
  defaultInstructionsSettings,
  defaultNotificationSettings,
  defaultProviderSettings,
  defaultRemoteControlSettings,
  defaultSidebarV2Settings,
  defaultSidebarV3Settings,
  defaultSplitViewSettings,
  defaultTextGenerationSettings,
  defaultWorkspaceSyncSettings,
  findThread,
  isAgentsPanelVisible,
  MAX_THREAD_PANES,
  mergeDesktopControlSettings,
  mergeDurangoBotsSettings,
  mergeDurangoChatInferenceSettings,
  mergeSnapShotSettings,
  migrateAppearanceSettings,
  pruneSavedViews,
  replaceThreadAt,
  sameIds,
  shellOfRecord,
  sidebarTabFromPersisted,
  summaryAhead,
  threadIndexById,
  threadRecordOf,
  threadsWithOpenedSeen,
  transcriptOfRecord,
  withoutSidebarSwitch,
  withStoredSubagentDetails,
} from './defaults';

type OrionBoundStore = UseBoundStore<StoreApi<OrionState>> & {
  persist: {
    hasHydrated: () => boolean;
    onFinishHydration: (fn: () => void) => () => void;
  };
};

let boundStore: OrionBoundStore | null = null;
const getStore = (): OrionBoundStore => {
  if (!boundStore) throw new Error('Orion store has not been initialized yet.');
  return boundStore;
};

const memoryStorage = new Map<string, string | StorageValue<unknown>>();
export const ORION_STORE_NAME = 'orion-storage';

// Streaming agent runs update the store many times per second, and zustand's
// persist middleware calls setItem on every update. Debounce BOTH the
// JSON.stringify serialization and the IPC/file write so rapid state changes
// don't repeatedly stringify the whole store synchronously on the renderer thread.
const STORE_SAVE_DEBOUNCE_MS = 400;
let pendingStoreValue: string | StorageValue<unknown> | null = null;
let storeSaveTimer: ReturnType<typeof setTimeout> | null = null;
let storeSaveFlush: Promise<boolean> | null = null;

const serializePendingStore = (value: string | StorageValue<unknown>): string =>
  typeof value === 'string' ? value : JSON.stringify(value);

export const flushOrionStoreSave = async (): Promise<boolean> => {
  if (storeSaveTimer !== null) {
    clearTimeout(storeSaveTimer);
    storeSaveTimer = null;
  }
  if (getStorageHealth().settingsUnavailable || blockedLegacyThreads) return false;
  if (storeSaveFlush !== null) return storeSaveFlush;

  const flush = (async () => {
    while (pendingStoreValue !== null) {
      if (typeof window === 'undefined' || !window.orion?.saveStore) return false;

      const snapshot = pendingStoreValue;
      let saved = false;
      try {
        const value = serializePendingStore(snapshot);
        saved = await window.orion.saveStore(value);
      } catch (error) {
        updateStorageHealth({ settingsSaveFailed: true });
        console.warn('Failed to persist orion-storage', error);
        return false;
      }
      if (!saved) {
        updateStorageHealth({ settingsSaveFailed: true });
        console.warn('Failed to persist orion-storage');
        return false;
      }

      updateStorageHealth({ settingsSaveFailed: false });
      // A newer snapshot may have arrived while this one was being written.
      // Only clear the value that was actually persisted; the loop will drain
      // a replacement before reporting success.
      if (pendingStoreValue === snapshot) pendingStoreValue = null;
    }
    return true;
  })();

  storeSaveFlush = flush;
  try {
    return await flush;
  } finally {
    if (storeSaveFlush === flush) storeSaveFlush = null;
  }
};

// State kept outside the store that must reach it before the unload-time
// synchronous write below (the composer's debounced draft). Window listeners
// for the same event run in registration order, and this module registers
// first, so a later beforeunload listener would be too late.
const beforeUnloadStoreFlushes = new Set<() => void>();
export const flushIntoStoreBeforeUnload = (flush: () => void) => {
  beforeUnloadStoreFlushes.add(flush);
  return () => {
    beforeUnloadStoreFlushes.delete(flush);
  };
};

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    for (const flush of beforeUnloadStoreFlushes) {
      try {
        flush();
      } catch (error) {
        console.warn('Failed to flush into orion-storage on unload', error);
      }
    }
    // Like the threads flush below: an async save started here races app
    // teardown, and the store carries unsent composer drafts typed (or
    // cleared by a send) moments before quitting. Block on a synchronous
    // write of the newest snapshot when one isn't known to be on disk.
    if (getStorageHealth().settingsUnavailable || blockedLegacyThreads) return;
    const unsaved = pendingStoreValue !== null || storeSaveFlush !== null;
    const latest = memoryStorage.get(ORION_STORE_NAME);
    if (unsaved && latest !== undefined && window.orion?.saveStoreSync) {
      if (storeSaveTimer !== null) {
        clearTimeout(storeSaveTimer);
        storeSaveTimer = null;
      }
      try {
        if (window.orion.saveStoreSync(serializePendingStore(latest))) {
          pendingStoreValue = null;
          return;
        }
      } catch (error) {
        console.warn('Failed to persist orion-storage on unload', error);
      }
    }
    void flushOrionStoreSave();
  });
}

// Threads are excluded from the persisted store above and live in sharded
// storage (main/thread-storage.js) on a slower save cadence.
let threadsSaveTimer: ReturnType<typeof setTimeout> | null = null;
let threadsSaveScheduledAt = 0;
let threadsSaveDelayMs = 0;
let threadsSaveSizedIds: Set<string> | null = null;
let threadsSaveFlush: Promise<boolean> | null = null;
// Thread ids whose transcript changed since it was last handed to main.
const dirtyTranscripts = new Set<string>();
// When each transcript was last handed to main and acknowledged, this session.
const transcriptSavedAt = new Map<string, number>();
// Thread ids whose shell changed since then (whole-thread saves cover both).
const dirtyShells = new Set<string>();
const pendingThreadDeletes = new Set<string>();
let pendingThreadOrder = false;
type InFlightThreadsSave = { transcriptIds: Set<string>; shellIds: Set<string>; deletes: Set<string> };
let threadsInFlight: InFlightThreadsSave | null = null;
let loadedThreadsFromStorage = false;
// The threads reference at clearStorage time: zustand clears storage without
// clearing in-memory state, so the savers must not write this exact snapshot
// back to disk. A later thread change (fresh reference) resumes persistence.
let clearedThreadsSnapshot: Thread[] | null = null;
// Set when the threads storage exists but could not be read: the hydrated
// state then lacks the real threads, and any flush would overwrite the
// (possibly recoverable) files with that lesser snapshot. All thread
// persistence stays suppressed until a successful retry or explicit clear.
let threadsPersistenceBlocked = false;
let blockedLegacyThreads = false;
let startupSettings: string | null = null;
let storageGeneration = 0;
let journalPending = false;
let journalRevision = 0;
let journalUnreadable = false;

export const isThreadsPersistenceBlocked = () => threadsPersistenceBlocked;

const cancelQueuedThreadsSave = () => {
  if (threadsSaveTimer !== null) {
    clearTimeout(threadsSaveTimer);
    threadsSaveTimer = null;
  }
  threadsSaveScheduledAt = 0;
  threadsSaveDelayMs = 0;
  threadsSaveSizedIds = null;
};

type PersistedThreadShells = { version: 2; present: boolean; shells: Thread[]; threads: ThreadRecord[] };
type PersistedThreadsBatch = { version: 2; consumed: number; threads: ThreadRecord[] };

const THREADS_BATCH_BYTES = 8 * 1024 * 1024;

const threadsCompleteListeners = new Set<() => void>();

/**
 * True once every stored thread's shell is in the store. Shells all load with
 * hydration, so this is hydration itself (kept for the startup tasks that
 * must see every thread).
 */
export const allThreadsLoaded = () => getStore().persist.hasHydrated();
/** Runs `listener` once every stored thread's shell is in the store; returns an unsubscribe. */
export const onAllThreadsLoaded = (listener: () => void) => {
  if (allThreadsLoaded()) {
    listener();
    return () => {};
  }
  threadsCompleteListeners.add(listener);
  return () => {
    threadsCompleteListeners.delete(listener);
  };
};
const notifyAllThreadsLoaded = () => {
  for (const listener of [...threadsCompleteListeners]) {
    threadsCompleteListeners.delete(listener);
    listener();
  }
};

// The panes the first frame shows: their transcripts come with the shells.
const paneThreadIdsNamedByStore = (state: Record<string, unknown>) => {
  const ids = new Set<string>();
  if (typeof state.selectedThreadId === 'string') ids.add(state.selectedThreadId);
  if (Array.isArray(state.paneThreadIds)) {
    for (const id of state.paneThreadIds) if (typeof id === 'string') ids.add(id);
  }
  return [...ids];
};

const parseStorageValue = (value: string | null) =>
  value === null ? null : (JSON.parse(value) as StorageValue<unknown>);

// Graft the separately persisted threads into the persisted state so the
// persist middleware — including its crash-recovery merge — sees one combined
// snapshot: every shell, and the transcripts of the panes that will be on
// screen. With no threads directory yet (pre-split builds), the store value's
// own embedded threads are used as-is and the first threads save migrates
// them out.
type ThreadShellsIpcResult = {
  ok: boolean;
  value?: string;
  recovery?: ThreadRecord[] | null | false;
};

const withThreadsGrafted = async (
  value: string | null,
  retry = false,
  generation = storageGeneration,
  preloadedShells?: ThreadShellsIpcResult
): Promise<StorageValue<unknown> | null> => {
  if (!preloadedShells && !window.orion.loadThreadShells) return parseStorageValue(value);
  // A lost/corrupt store file must not take the transcripts with it.
  let parsed: { state: Record<string, unknown>; version?: number };
  try {
    const candidate = value === null ? null : JSON.parse(value);
    parsed =
      candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      candidate.state &&
      typeof candidate.state === 'object' &&
      !Array.isArray(candidate.state)
        ? candidate
        : { state: {}, version: 1 };
  } catch {
    // The settings envelope is expendable; the separately persisted
    // transcripts are not. Rebuild a minimal envelope rather than letting
    // hydration flush an empty thread list over the valid threads files.
    parsed = { state: {}, version: 1 };
  }
  try {
    const result = preloadedShells ?? (await window.orion.loadThreadShells({ ids: paneThreadIdsNamedByStore(parsed.state) }));
    if (generation !== storageGeneration) return null;
    if (!result?.ok || typeof result.value !== 'string') throw new Error('Thread shells read failed.');
    const stored = JSON.parse(result.value) as PersistedThreadShells;
    if (
      stored?.version !== 2 ||
      typeof stored.present !== 'boolean' ||
      !Array.isArray(stored.shells) ||
      !Array.isArray(stored.threads)
    ) {
      throw new Error('Invalid thread shells response.');
    }
    // A thread created in recovery mode should always have a fresh UUID.
    // Fail closed if an import or sync nevertheless reused a protected id.
    if (retry && threadsPersistenceBlocked) {
      const current = threadIndexById(getStore().getState().threads);
      const protectedShells = stored.present ? stored.shells : Array.isArray(parsed.state.threads) ? parsed.state.threads : [];
      for (const { id } of protectedShells) {
        if (current.has(id)) throw new Error('Existing thread id conflicts with local recovery data.');
        pendingThreadDeletes.delete(id);
      }
    }
    journalUnreadable = result.recovery === false;
    updateStorageHealth({ journalFailed: journalUnreadable });
    const recovery = result.recovery || [];
    if (Array.isArray(result.recovery)) journalPending = true;
    if (!stored.present && getStorageHealth().settingsUnavailable && !retry) throw new Error('Cannot rule out embedded threads.');
    // With pre-split settings the store file is the only durable copy
    // until the first transcript patch commits.
    blockedLegacyThreads = !stored.present && Array.isArray(parsed.state.threads) && parsed.state.threads.length > 0;
    if (!stored.present && !recovery.length) {
      return value === null ? null : parsed;
    }
    loadedThreadsFromStorage = stored.present;
    // The first launch saves its empty thread list before any settings. If it
    // ended in between, this is still a new install, not a returning user.
    if (value === null && !stored.shells.length && !recovery.length && !getStorageHealth().settingsUnavailable) {
      return null;
    }
    const transcripts: Record<string, ThreadTranscript> = {};
    const records = new Map<string, ThreadRecord>();
    for (const record of stored.threads) {
      transcripts[record.id] = transcriptOfRecord(record);
      records.set(record.id, record);
    }
    // The manifest's shells leave out subagent prompts and reports; the
    // threads that arrive whole put them back, so a whole-thread save (or a
    // branch) of an open pane keeps them.
    const shells =
      records.size === 0
        ? stored.shells
        : stored.shells.map((shell) => {
            const record = records.get(shell.id);
            return record ? withStoredSubagentDetails(shell, record) : shell;
          });
    const base = !stored.present && Array.isArray(parsed.state.threads) ? parsed.state.threads : shells;
    if (recovery.length) {
      const existing = new Set(base.map((thread) => thread.id));
      const additions = recovery.filter((record) => !existing.has(record.id));
      for (const record of additions) dirtyTranscripts.add(record.id);
      parsed.state = { ...parsed.state, threads: [...additions, ...base], transcripts };
      pendingThreadOrder = true;
    } else {
      parsed.state = { ...parsed.state, threads: base, transcripts };
    }
    return parsed;
  } catch (error) {
    console.error('Failed to hydrate Orion threads', error);
    // Hydrating without the real threads is survivable, but persisting over
    // them is not.
    if (generation !== storageGeneration) return null;
    if (retry) throw error;
    threadsPersistenceBlocked = true;
    blockedLegacyThreads = Array.isArray(parsed.state.threads) && parsed.state.threads.length > 0;
    startupSettings = value;
    updateStorageHealth({ historyUnavailable: true });
    return { ...parsed, state: { ...parsed.state, threads: [], transcripts: {} } };
  }
};

// Persisting the settings envelope costs a partialize and a stringify; skip
// both when no persisted field changed (streaming output changes none).
let lastPersistedState: unknown = null;

// Objects in, objects out: zustand's createJSONStorage would make the
// grafted transcripts take a stringify and a second parse on every launch.
export const orionStorage: PersistStorage<unknown> = {
  getItem: async (name) => {
    if (typeof window === 'undefined' || (!window.orion?.hydrateStore && !window.orion?.loadStore)) {
      const cached = memoryStorage.get(name);
      if (cached === undefined) return null;
      return parseStorageValue(typeof cached === 'string' ? cached : serializePendingStore(cached));
    }

    const generation = storageGeneration;
    let stored: string | null = null;
    let preloadedShells: ThreadShellsIpcResult | undefined;
    if (window.orion.hydrateStore) {
      try {
        const hydrated = await window.orion.hydrateStore();
        if (generation !== storageGeneration) return null;
        if (hydrated?.store?.ok) {
          stored = hydrated.store.value ?? null;
        } else {
          console.warn('Failed to load settings');
          updateStorageHealth({ settingsUnavailable: true });
        }
        if (hydrated?.shells) preloadedShells = hydrated.shells;
      } catch (error) {
        if (generation !== storageGeneration) return null;
        console.warn('Failed to hydrate settings', error);
        updateStorageHealth({ settingsUnavailable: true });
      }
    } else {
      try {
        stored = await window.orion.loadStore();
        if (generation !== storageGeneration) return null;
      } catch (error) {
        if (generation !== storageGeneration) return null;
        console.warn('Failed to load settings', error);
        updateStorageHealth({ settingsUnavailable: true });
      }
    }
    if (stored !== null) memoryStorage.set(name, stored);
    const value = await withThreadsGrafted(stored, false, generation, preloadedShells);
    if (generation !== storageGeneration) return null;
    if (value !== null) return value;

    if (getStorageHealth().settingsUnavailable) return null;
    const legacyValue = window.localStorage.getItem(name);
    if (legacyValue !== null) {
      memoryStorage.set(name, legacyValue);
      await window.orion.saveStore(legacyValue);
      if (generation !== storageGeneration) return null;
      return parseStorageValue(legacyValue);
    }

    return null;
  },
  setItem: async (name, storageValue) => {
    // partialize returns the same object while nothing it reads changed.
    if (storageValue.state === lastPersistedState) return;
    lastPersistedState = storageValue.state;
    memoryStorage.set(name, storageValue);
    pendingStoreValue = storageValue;

    if (typeof window === 'undefined' || !window.orion?.saveStore) {
      return;
    }

    if (storeSaveTimer === null) {
      storeSaveTimer = setTimeout(() => {
        storeSaveTimer = null;
        void flushOrionStoreSave();
      }, STORE_SAVE_DEBOUNCE_MS);
      (storeSaveTimer as { unref?: () => void } | null)?.unref?.();
    }
  },
  removeItem: async (name) => {
    memoryStorage.delete(name);
    // lastPersistedState stays: the in-memory state survives the clear, and
    // only a change to it may write the store file again.
    pendingStoreValue = null;
    if (storeSaveTimer !== null) {
      clearTimeout(storeSaveTimer);
      storeSaveTimer = null;
    }
    // A queued or future threads write after the clear would resurrect the
    // cleared transcripts (zustand leaves them in memory): drop the queued
    // timer and mark the current snapshot as not-to-be-rewritten, which the
    // throttled saver and the unload flush both honor.
    cancelQueuedThreadsSave();
    clearedThreadsSnapshot = getStore().getState().threads;
    dirtyTranscripts.clear();
    transcriptSavedAt.clear();
    dirtyShells.clear();
    pendingThreadDeletes.clear();
    pendingThreadOrder = false;
    // An explicit clear discards whatever unreadable storage blocked
    // persistence — new activity may persist fresh snapshots again.
    threadsPersistenceBlocked = false;
    storageGeneration++;
    journalPending = journalUnreadable = blockedLegacyThreads = false;
    startupSettings = null;
    resetStorageHealth();

    if (typeof window === 'undefined' || !window.orion?.clearStore) {
      return;
    }

    const cleared = await window.orion.clearStore();
    if (!cleared) {
      console.warn(`Failed to clear ${name}`);
    }
  },
};

/** The thread with this id plus its transcript, when the transcript is loaded. */
export const getThreadRecord = (threadId: string): ThreadRecord | undefined => {
  const state = getStore().getState();
  const shell = findThread(state.threads, threadId);
  const transcript = state.transcripts[threadId];
  return shell && transcript ? threadRecordOf(shell, transcript) : undefined;
};

// Store actions that change a transcript which isn't loaded wait here, in
// order, and run on it as soon as it has loaded (ensureThreadTranscript).
export const pendingTranscriptOps = new Map<string, TranscriptRecipe[]>();

// Threads that were running when the previous session ended: their stored
// transcripts still say so and are corrected when they load.
const interruptedAtStartup = new Set<string>();
// Transcripts written by this session reflect it; only older ones need the
// previous-session cleanup when they load.
const transcriptsWrittenThisSession = new Set<string>();
let sessionStartedAt = new Date().toISOString();

// Agent runs can't survive an app restart — the CLI processes die with the
// app — so any thread rehydrated as 'running' is a leftover from the
// previous session. Left alone it pins the run status bar forever, because
// the run-event handler only flips messages tracked by runs started in this
// session. Its transcript is corrected when it loads
// (restoreTranscriptFromPreviousRun).
const restoreShellFromPreviousRun = (input: Thread): Thread => {
  const { shell, wasRunning, changed } = restoreShellFromPreviousRunCore(input);
  if (wasRunning) interruptedAtStartup.add(shell.id);
  if (changed) dirtyShells.add(shell.id);
  return shell;
};

/**
 * The state change for `recipe` applied to one thread's transcript, with the
 * shell's summary (and `shellPatch`) updated only when they actually change,
 * so streaming output leaves `threads` — and everything that lists threads —
 * untouched. A transcript that isn't loaded gets the recipe once it is.
 */
export const transcriptChange = (
  state: Pick<OrionState, 'threads' | 'transcripts'>,
  threadId: string,
  recipe: TranscriptRecipe,
  options: { summary?: boolean; shellPatch?: (shell: Thread) => Partial<Thread> } = {}
): Partial<OrionState> => {
  const index = threadIndexById(state.threads).get(threadId);
  if (index === undefined) return {};
  const shell = state.threads[index];
  let nextShell = shell;
  if (options.shellPatch) {
    const patch = options.shellPatch(shell);
    if (Object.entries(patch).some(([key, value]) => shell[key as keyof Thread] !== value)) {
      nextShell = { ...shell, ...patch };
    }
  }
  const transcript = state.transcripts[threadId];
  let nextTranscript = transcript;
  if (!transcript) {
    const queue = pendingTranscriptOps.get(threadId);
    if (queue) queue.push(recipe);
    else pendingTranscriptOps.set(threadId, [recipe]);
    // Outside the update that queued it.
    queueMicrotask(() => {
      void ensureThreadTranscript(threadId).catch((error) =>
        console.warn('Could not load an Orion thread transcript', error)
      );
    });
  } else {
    nextTranscript = recipe(transcript);
    if (nextTranscript !== transcript && options.summary !== false) {
      const summary = summarizeThreadMessages(nextTranscript.messages);
      if (!sameThreadSummary(summary, shell.summary)) nextShell = { ...nextShell, summary };
    }
  }
  const result: Partial<OrionState> = {};
  if (nextTranscript !== transcript) result.transcripts = { ...state.transcripts, [threadId]: nextTranscript };
  if (nextShell !== shell) result.threads = replaceThreadAt(state.threads, index, nextShell);
  return result;
};

// What the store file persists (everything but threads and transcripts),
// memoized on the fields it reads: see `partialize`.
const PERSISTED_SOURCE_KEYS = [
  'activeSavedViewId',
  'activeTab',
  'appearanceSettings',
  'browserSettings',
  'botDrafts',
  'codexEffortByModel',
  'composerDrafts',
  'defaultModelId',
  'deploymentSettings',
  'durangoCreditsOnRampDismissed',
  'durangoSettings',
  'durangoWorkspaceSettings',
  'expandedProjects',
  'hideAccountDetails',
  'instructionsSettings',
  'instructionOwner',
  'instructionProfiles',
  'noProject',
  'notificationSettings',
  'onboardingCompleted',
  'paneThreadIds',
  'projects',
  'providerSettings',
  'remoteControlSettings',
  'savedViews',
  'selectedProjectId',
  'selectedThreadId',
  'sidebarTab',
  'sidebarV2Settings',
  'sidebarV3Settings',
  'desktopControlSettings',
  'snapShotSettings',
  'splitViewSettings',
  'textGenerationSettings',
  'workSummarySettings',
  'workspacePath',
  'workspaceSyncSettings',
] as const;

// Retaining the entire state here would also retain evicted transcripts
// until the next settings change.
let persistedSource: unknown[] | null = null;
let persistedSettings: unknown = null;

const buildPersistedSettings = (state: OrionState) => ({
  activeTab: state.activeTab,
  projects: state.projects,
  noProject: state.noProject,
  selectedProjectId: state.selectedProjectId,
  selectedThreadId: state.selectedThreadId,
  paneThreadIds: state.paneThreadIds,
  composerDrafts: state.composerDrafts,
  botDrafts: state.botDrafts,
  savedViews: state.savedViews,
  activeSavedViewId: state.activeSavedViewId,
  splitViewSettings: {
    ...defaultSplitViewSettings,
    ...state.splitViewSettings,
  },
  durangoWorkspaceSettings: {
    ...defaultDurangoWorkspaceSettings,
    ...state.durangoWorkspaceSettings,
  },
  workspaceSyncSettings: {
    ...defaultWorkspaceSyncSettings,
    ...state.workspaceSyncSettings,
  },
  durangoSettings: {
    ...defaultDurangoSettings,
    ...state.durangoSettings,
    bots: mergeDurangoBotsSettings(state.durangoSettings?.bots),
    chatInference: mergeDurangoChatInferenceSettings(state.durangoSettings?.chatInference),
  },
  remoteControlSettings: {
    ...defaultRemoteControlSettings,
    ...state.remoteControlSettings,
  },
  snapShotSettings: mergeSnapShotSettings(state.snapShotSettings),
  desktopControlSettings: mergeDesktopControlSettings(state.desktopControlSettings),
  deploymentSettings: {
    ...defaultDeploymentSettings,
    ...state.deploymentSettings,
  },
  sidebarTab: state.sidebarTab,
  sidebarV2Settings: {
    ...defaultSidebarV2Settings,
    ...state.sidebarV2Settings,
    views: { ...defaultSidebarV2Settings.views, ...state.sidebarV2Settings?.views },
  },
  sidebarV3Settings: { ...defaultSidebarV3Settings, ...state.sidebarV3Settings },
  appearanceSettings: { ...defaultAppearanceSettings, ...state.appearanceSettings },
  browserSettings: { ...defaultBrowserSettings, ...state.browserSettings },
  workspacePath: state.workspacePath,
  expandedProjects: state.expandedProjects,
  providerSettings: {
    ...defaultProviderSettings,
    ...state.providerSettings,
  },
  // Boot signed out until the current account is known. Cache pending edits
  // with their owner, even if the app quits while offline.
  instructionsSettings: state.instructionOwner
    ? state.instructionProfiles[''] ?? defaultInstructionsSettings
    : state.instructionsSettings,
  instructionProfiles: state.instructionOwner
    ? { ...state.instructionProfiles, [state.instructionOwner]: state.instructionsSettings }
    : state.instructionProfiles,
  notificationSettings: {
    ...defaultNotificationSettings,
    ...state.notificationSettings,
  },
  textGenerationSettings: {
    ...defaultTextGenerationSettings,
    ...state.textGenerationSettings,
  },
  workSummarySettings: {
    ...defaultWorkSummarySettings,
    ...state.workSummarySettings,
  },
  onboardingCompleted: state.onboardingCompleted,
  durangoCreditsOnRampDismissed: state.durangoCreditsOnRampDismissed === true,
  defaultModelId: state.defaultModelId,
  codexEffortByModel: state.codexEffortByModel,
  hideAccountDetails: state.hideAccountDetails === true,
});

export const persistedSettingsOf = (state: OrionState) => {
  if (persistedSource && PERSISTED_SOURCE_KEYS.every((key, index) => persistedSource![index] === state[key])) {
    return persistedSettings;
  }
  persistedSource = PERSISTED_SOURCE_KEYS.map((key) => state[key]);
  persistedSettings = buildPersistedSettings(state);
  return persistedSettings;
};

export const mergePersistedState = (persisted: unknown, current: OrionState): OrionState => {
  const merged = { ...current, ...(persisted as Partial<OrionState>) };
  // Retired features whose persisted state may linger in older stores:
  // Rifts (replaced by Durango workspaces), Epics, and Fable-style orchestration.
  const legacyOrchestration = (
    persisted as
      | {
          orchestrationSettings?: {
            models?: { mainDriver?: unknown };
            generalInstructions?: unknown;
            providerInstructions?: unknown;
            modelInstructions?: unknown;
          };
        }
      | undefined
  )?.orchestrationSettings;
  delete (merged as { riftsSettings?: unknown }).riftsSettings;
  delete (merged as { epics?: unknown }).epics;
  delete (merged as { selectedEpicId?: unknown }).selectedEpicId;
  delete (merged as { epicsSettings?: unknown }).epicsSettings;
  delete (merged as { orchestrationSettings?: unknown }).orchestrationSettings;
  const persistedWorkspaceSettings = (persisted as Partial<OrionState> | undefined)?.durangoWorkspaceSettings;
  merged.durangoWorkspaceSettings =
    persistedWorkspaceSettings && (persistedWorkspaceSettings.version ?? 1) < 2
      ? // Before agents made their own workspaces the app made one for
        // every thread by default; move those stores to the new default.
        { ...persistedWorkspaceSettings, enabled: false, version: 2 }
      : { ...defaultDurangoWorkspaceSettings, ...merged.durangoWorkspaceSettings };
  // The settings UI no longer has a separate "allow this machine to be
  // controlled" toggle: enabling remote control implies it (pairing
  // codes still gate every connection). Lift configs persisted before
  // that simplification so the engine matches what the UI now shows.
  if (merged.remoteControlSettings?.enabled === true) {
    merged.remoteControlSettings = {
      ...merged.remoteControlSettings,
      allowIncoming: true,
    };
  }
  merged.deploymentSettings = {
    ...defaultDeploymentSettings,
    ...merged.deploymentSettings,
  };
  merged.snapShotSettings = mergeSnapShotSettings(merged.snapShotSettings);
  merged.desktopControlSettings = mergeDesktopControlSettings(merged.desktopControlSettings);
  merged.appearanceSettings = migrateAppearanceSettings(
    (persisted as Partial<OrionState> | undefined)?.appearanceSettings
  );
  merged.browserSettings = { ...defaultBrowserSettings, ...merged.browserSettings };
  // Threads | Bots replaced the Sidebar v2 / v3 switches in Settings →
  // Experimental: a store with v3 on opens on Bots, and the switches'
  // stored values are dropped.
  merged.sidebarTab = sidebarTabFromPersisted(persisted);
  merged.sidebarV3Settings = { ...defaultSidebarV3Settings, ...withoutSidebarSwitch(merged.sidebarV3Settings) };
  // The Pinned group starts off on every launch; turning it on lasts
  // until the app quits. Stores whose threads were never settled (sidebar
  // v2 never on) get the first-switch settle once all threads have
  // loaded (settleThreadsFromBeforeSidebarV2).
  merged.sidebarV2Settings = {
    ...defaultSidebarV2Settings,
    ...withoutSidebarSwitch(merged.sidebarV2Settings),
    views: { ...defaultSidebarV2Settings.views, ...merged.sidebarV2Settings?.views, pinned: false },
  };
  // Consent v2: work sharing and code sync are both opt-in and off by
  // default; stores switched on by the v1 merge migration go back to off
  // and get a one-time opt-in dialog (workspaceSyncConsent.ts).
  merged.workspaceSyncSettings = migrateWorkspaceSyncSettings(
    (persisted as Partial<OrionState> | undefined)?.workspaceSyncSettings
  );
  merged.durangoSettings = {
    ...defaultDurangoSettings,
    ...merged.durangoSettings,
    dispatch: {
      ...defaultDurangoDispatchSettings,
      ...merged.durangoSettings?.dispatch,
    },
    deployWatcher: {
      ...defaultDurangoDeployWatcherSettings,
      ...merged.durangoSettings?.deployWatcher,
    },
    bots: mergeDurangoBotsSettings(merged.durangoSettings?.bots),
    chatInference: mergeDurangoChatInferenceSettings(merged.durangoSettings?.chatInference),
  };
  // The commit/PR message model used to live on epicsSettings; it now
  // also writes thread titles, so it moved to textGenerationSettings.
  const legacyCommitModelId = (persisted as { epicsSettings?: { commitModelId?: unknown } })?.epicsSettings
    ?.commitModelId;
  merged.textGenerationSettings = {
    ...defaultTextGenerationSettings,
    ...(typeof legacyCommitModelId === 'string' && legacyCommitModelId ? { modelId: legacyCommitModelId } : {}),
    ...(persisted as Partial<OrionState>)?.textGenerationSettings,
  };
  // Scoped instructions and text-generation picks persisted on a retired model
  // move to that model's successor. Standing instructions also carry over from
  // legacy orchestrationSettings when upgrading from older stores.
  const upgradeModelId = (id: string) => agentModelSuccessors[id] ?? id;
  const knownProviderIds = new Set<string>(agentProviders.map((provider) => provider.id));
  const isLegacyOrionModelId = (id: unknown): boolean =>
    typeof id === 'string' && (id === 'orion:orchestrator' || id.startsWith('orion:'));
  const persistedInstructions = (persisted as Partial<OrionState> | undefined)?.instructionsSettings;
  const rawInstructions = persistedInstructions ?? legacyOrchestration;
  const rawProviderInstructions = rawInstructions?.providerInstructions;
  const providerInstructions: Partial<Record<ProviderId, string>> = {};
  if (rawProviderInstructions && typeof rawProviderInstructions === 'object') {
    for (const [providerId, text] of Object.entries(rawProviderInstructions)) {
      if (typeof text === 'string' && text && knownProviderIds.has(providerId)) {
        providerInstructions[providerId as ProviderId] = text;
      }
    }
  }
  const rawModelInstructions = rawInstructions?.modelInstructions;
  const modelInstructions: Record<string, string> = {};
  if (rawModelInstructions && typeof rawModelInstructions === 'object') {
    for (const [id, text] of Object.entries(rawModelInstructions)) {
      if (typeof text !== 'string' || !text || isLegacyOrionModelId(id)) continue;
      const targetId = upgradeModelId(id);
      if (!(targetId in modelInstructions) || id === targetId) {
        modelInstructions[targetId] = text;
      }
    }
  }
  merged.instructionOwner = '';
  merged.instructionsSettings = {
    machineInstructions: typeof persistedInstructions?.machineInstructions === 'string'
      ? persistedInstructions.machineInstructions : '',
    generalInstructions:
      typeof rawInstructions?.generalInstructions === 'string'
        ? rawInstructions.generalInstructions
        : defaultInstructionsSettings.generalInstructions,
    providerInstructions,
    modelInstructions,
  };
  if (merged.textGenerationSettings.modelId) {
    merged.textGenerationSettings.modelId = isLegacyOrionModelId(merged.textGenerationSettings.modelId)
      ? null
      : upgradeModelId(merged.textGenerationSettings.modelId);
  }
  merged.workSummarySettings = { ...defaultWorkSummarySettings, ...merged.workSummarySettings };
  if (merged.workSummarySettings.modelId) {
    merged.workSummarySettings.modelId = upgradeModelId(merged.workSummarySettings.modelId);
  }
  merged.onboardingCompleted = resolveOnboardingCompletedOnMerge(persisted);
  merged.durangoCreditsOnRampDismissed =
    (persisted as Partial<OrionState> | undefined)?.durangoCreditsOnRampDismissed === true;
  merged.hideAccountDetails = merged.hideAccountDetails === true;
  // Never allow persisted preferences to opt a new thread into Persistent mode.
  merged.codexEffortByModel = Object.fromEntries(
    Object.entries(merged.codexEffortByModel ?? {}).filter(([id, effort]) =>
      id.startsWith('codex:') && typeof effort === 'string' && ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort)
    )
  );
  const rawDefaultModelId = (persisted as Partial<OrionState> | undefined)?.defaultModelId;
  if (typeof rawDefaultModelId === 'string' && rawDefaultModelId.trim()) {
    const upgradedDefault = upgradeModelId(rawDefaultModelId.trim());
    const colonIndex = upgradedDefault.indexOf(':');
    merged.defaultModelId =
      !isLegacyOrionModelId(upgradedDefault) &&
      upgradedDefault !== claudeCodeCliModelId &&
      colonIndex > 0 &&
      colonIndex < upgradedDefault.length - 1 &&
      knownProviderIds.has(upgradedDefault.slice(0, colonIndex))
        ? upgradedDefault
        : null;
  } else {
    merged.defaultModelId = null;
  }
  // Legacy persisted threads targeting the removed 'orion:orchestrator'
  // pseudo-model migrate to the user's previously configured mainDriver (when
  // still valid) or defaultAgentModelId so historical threads remain readable
  // and resumable.
  const resolveLegacyOrchestratorFallbackModelId = (rawMainDriver: unknown): string => {
    if (typeof rawMainDriver !== 'string') return defaultAgentModelId;
    const trimmed = rawMainDriver.trim();
    if (!trimmed || isLegacyOrionModelId(trimmed)) return defaultAgentModelId;
    const upgraded = upgradeModelId(trimmed);
    if (isLegacyOrionModelId(upgraded) || upgraded === claudeCodeCliModelId) return defaultAgentModelId;
    const colonIndex = upgraded.indexOf(':');
    if (colonIndex <= 0 || colonIndex >= upgraded.length - 1) return defaultAgentModelId;
    return knownProviderIds.has(upgraded.slice(0, colonIndex)) ? upgraded : defaultAgentModelId;
  };
  const legacyOrchestratorFallbackModelId = resolveLegacyOrchestratorFallbackModelId(
    legacyOrchestration?.models?.mainDriver
  );
  // Threads arrive as shells with the panes' transcripts (thread
  // storage), or whole from a store written before threads moved out of
  // it; split those. Then clean up the previous session's runs
  // (restoreShellFromPreviousRun, restoreTranscriptFromPreviousRun).
  sessionStartedAt = new Date().toISOString();
  const transcripts: Record<string, ThreadTranscript> = {
    ...(merged.transcripts && typeof merged.transcripts === 'object' ? merged.transcripts : {}),
  };
  merged.threads = (Array.isArray(merged.threads) ? merged.threads : []).map((thread) => {
    const record = thread as Thread & Partial<ThreadTranscript>;
    let shell: Thread;
    if (!Array.isArray(record.messages)) {
      shell = restoreShellFromPreviousRun(thread);
    } else {
      transcripts[record.id] = transcriptOfRecord(record as ThreadRecord);
      shell = restoreShellFromPreviousRun(shellOfRecord(record as ThreadRecord));
    }
    if (isLegacyOrionModelId(shell.modelId)) {
      dirtyShells.add(shell.id);
      return { ...shell, modelId: legacyOrchestratorFallbackModelId };
    }
    return shell;
  });
  const shellsById = new Map(merged.threads.map((thread) => [thread.id, thread]));
  for (const id of Object.keys(transcripts)) {
    const shell = shellsById.get(id);
    if (!shell) {
      delete transcripts[id];
      continue;
    }
    // A thread running on another machine kept running there: never stamp
    // "Interrupted by app restart." onto its mirrored transcript.
    if (shell.remote) continue;
    const restored = restoreTranscriptFromPreviousRun(
      transcripts[id],
      interruptedAtStartup.has(id),
      sessionStartedAt,
      { resumable: isResumableRestartThread(shell) }
    );
    if (restored !== transcripts[id]) {
      transcripts[id] = restored;
      dirtyTranscripts.add(id);
    }
  }
  // Summaries of the transcripts at hand reflect the cleanup.
  merged.threads = merged.threads.map((thread) => {
    const transcript = transcripts[thread.id];
    if (!transcript) return thread;
    const summary = summarizeThreadMessages(transcript.messages);
    return sameThreadSummary(summary, thread.summary) ? thread : { ...thread, summary };
  });
  merged.transcripts = transcripts;
  // Panes must reference threads that survived to this launch, and stores
  // written before the split view shipped carry no pane list at all —
  // rebuild it from the selected thread so those users reopen on the
  // single view they left.
  const liveThreadIds = new Set(merged.threads.map((thread) => thread.id));
  const restoredPanes = (Array.isArray(merged.paneThreadIds) ? merged.paneThreadIds : []).filter(
    (id, index, ids) => liveThreadIds.has(id) && ids.indexOf(id) === index
  );
  merged.paneThreadIds = restoredPanes.slice(0, MAX_THREAD_PANES);
  if (merged.selectedThreadId && !liveThreadIds.has(merged.selectedThreadId)) {
    merged.selectedThreadId = null;
  }
  if (merged.selectedThreadId && !merged.paneThreadIds.includes(merged.selectedThreadId)) {
    merged.paneThreadIds =
      merged.paneThreadIds.length >= MAX_THREAD_PANES
        ? [merged.selectedThreadId, ...merged.paneThreadIds.slice(1)]
        : [...merged.paneThreadIds, merged.selectedThreadId];
  }
  // A split whose focused thread is gone reopens on its leftmost pane
  // rather than throwing the rest away.
  if (!merged.selectedThreadId) merged.selectedThreadId = merged.paneThreadIds[0] ?? null;
  // Stores written before drafts were saved have none. Drafts of threads
  // deleted since are dropped once every transcript has loaded
  // (pruneOrphanComposerDrafts); the head loaded here may be partial.
  merged.composerDrafts =
    merged.composerDrafts && typeof merged.composerDrafts === 'object' ? merged.composerDrafts : {};
  merged.botDrafts = merged.botDrafts && typeof merged.botDrafts === 'object' ? merged.botDrafts : {};
  // Saved views outlive their threads on disk, so they get the same
  // treatment: drop dead ids, and drop any view that is no longer a
  // split. Stores written before saved views existed have none.
  const existingViews = Array.isArray(merged.savedViews) ? merged.savedViews : [];
  merged.savedViews = threadsPersistenceBlocked ? existingViews : pruneSavedViews(existingViews, merged.threads);
  merged.splitViewSettings = {
    ...defaultSplitViewSettings,
    ...merged.splitViewSettings,
  };
  // Tracking only resumes for the view actually back on screen.
  const restoredView = merged.savedViews.find((view) => view.id === merged.activeSavedViewId);
  merged.activeSavedViewId =
    restoredView && merged.splitViewSettings.autoSave && sameIds(restoredView.threadIds, merged.paneThreadIds)
      ? restoredView.id
      : null;
  // Restored panes count as opened only when their transcripts are
  // actually visible. Code keeps every completion marker intact.
  if (isAgentsPanelVisible(merged)) {
    merged.threads = threadsWithOpenedSeen(merged, merged.paneThreadIds);
  }
  return merged;
};

// ---------------------------------------------------------------------------
// Throttled threads saver

const THREADS_SAVE_MS = 5000;
const THREADS_SAVE_LARGE_RUNNING_MS = 15_000;
const THREADS_SAVE_HUGE_RUNNING_MS = 30_000;
const LARGE_RUNNING_TRANSCRIPT_BYTES = 512 * 1024;
const HUGE_RUNNING_TRANSCRIPT_BYTES = 2 * 1024 * 1024;

// Fast capped size estimator for deciding adaptive autosave backoff during
// active streaming. Stops scanning once `HUGE_RUNNING_TRANSCRIPT_BYTES` is hit.
const approxTranscriptSaveBytes = (transcript: ThreadTranscript | undefined): number => {
  if (!transcript) return 0;
  let bytes = 0;
  for (const msg of transcript.messages ?? []) {
    bytes += 128 + (msg.content?.length ?? 0);
    if (bytes >= HUGE_RUNNING_TRANSCRIPT_BYTES) return bytes;
    for (const act of msg.activities ?? []) {
      bytes +=
        128 +
        (act.detail?.length ?? 0) +
        (act.input?.length ?? 0) +
        (act.output?.length ?? 0) +
        (act.diff?.patch?.length ?? 0) +
        (act.visual?.html?.length ?? 0) +
        (act.mcpApp?.inlineHtml?.length ?? 0);
      if (bytes >= HUGE_RUNNING_TRANSCRIPT_BYTES) return bytes;
    }
  }
  return bytes;
};

/**
 * Adaptive debounce delay for autosaving dirty threads:
 * - Blocked persistence: 1s (recovery journal cadence).
 * - Shell edits, deletes, order changes, idle/finished threads, or small
 *   transcripts (< 512 KiB): standard 5s.
 * - Large actively-running transcripts only: 15s (>= 512 KiB) or 30s (>= 2 MiB)
 *   to avoid repeatedly cloning and rewriting multi-MB files every 5s.
 */
export const computeThreadsSaveDelayMs = ({
  blocked,
  dirtyTranscriptIds,
  dirtyShellCount,
  pendingDeleteCount,
  hasPendingOrder,
  threads,
  transcripts,
}: {
  blocked: boolean;
  dirtyTranscriptIds: Iterable<string>;
  dirtyShellCount: number;
  pendingDeleteCount: number;
  hasPendingOrder: boolean;
  threads: Thread[];
  transcripts: Record<string, ThreadTranscript>;
}): number => {
  if (blocked) return 1000;
  if (dirtyShellCount > 0 || pendingDeleteCount > 0 || hasPendingOrder) return THREADS_SAVE_MS;
  let count = 0;
  let maxBytes = 0;
  for (const id of dirtyTranscriptIds) {
    count += 1;
    const shell = findThread(threads, id);
    // Any finished/idle thread (or missing shell) flushes at the normal 5s cadence.
    if (!shell || shell.status !== 'running') return THREADS_SAVE_MS;
    const size = approxTranscriptSaveBytes(transcripts[id]);
    if (size < LARGE_RUNNING_TRANSCRIPT_BYTES) return THREADS_SAVE_MS;
    if (size > maxBytes) maxBytes = size;
  }
  if (count === 0) return THREADS_SAVE_MS;
  if (maxBytes >= HUGE_RUNNING_TRANSCRIPT_BYTES) return THREADS_SAVE_HUGE_RUNNING_MS;
  return THREADS_SAVE_LARGE_RUNNING_MS;
};

// The wait between saves of a large transcript while its agent runs; 0 for one
// that saves with everything else (small, finished, or gone).
const largeRunningSaveIntervalMs = (shell: Thread | undefined, transcript: ThreadTranscript | undefined): number => {
  if (shell?.status !== 'running') return 0;
  const size = approxTranscriptSaveBytes(transcript);
  if (size >= HUGE_RUNNING_TRANSCRIPT_BYTES) return THREADS_SAVE_HUGE_RUNNING_MS;
  return size >= LARGE_RUNNING_TRANSCRIPT_BYTES ? THREADS_SAVE_LARGE_RUNNING_MS : 0;
};

/**
 * Dirty transcripts an autosave leaves for later, each with how long until it
 * is due: large ones still running and saved recently. Without this, any other
 * thread's small change rewrote every one of them in full every 5 seconds.
 * Threads not yet saved this session always go now.
 */
export const deferredTranscriptSaves = ({
  dirtyTranscriptIds,
  savedAt,
  threads,
  transcripts,
  now = Date.now(),
}: {
  dirtyTranscriptIds: Iterable<string>;
  savedAt: ReadonlyMap<string, number>;
  threads: Thread[];
  transcripts: Record<string, ThreadTranscript>;
  now?: number;
}): Map<string, number> => {
  const deferred = new Map<string, number>();
  for (const id of dirtyTranscriptIds) {
    const last = savedAt.get(id);
    if (last === undefined || now - last >= THREADS_SAVE_HUGE_RUNNING_MS) continue;
    const remaining = largeRunningSaveIntervalMs(findThread(threads, id), transcripts[id]) - (now - last);
    if (remaining > 0) deferred.set(id, remaining);
  }
  return deferred;
};

const scheduleThreadsSave = (maxDelayMs = Infinity) => {
  if (threadsSaveTimer !== null) {
    // Fast-path: already scheduled at the minimum delay for the current mode.
    if (threadsPersistenceBlocked ? threadsSaveDelayMs <= 1000 : threadsSaveDelayMs <= THREADS_SAVE_MS) {
      return;
    }
    // Backed-off timer (> 5s): check cheap shorteners first so 60ms streaming
    // chunks on an already-sized large running thread never rescan 2 MiB of
    // messages on every tick.
    const state = getStore().getState();
    const cheapShorten =
      threadsPersistenceBlocked ||
      dirtyShells.size > 0 ||
      pendingThreadDeletes.size > 0 ||
      pendingThreadOrder;
    let hasNewDirtyId = false;
    let anyNotRunning = false;
    if (!cheapShorten) {
      for (const id of dirtyTranscripts) {
        const shell = findThread(state.threads, id);
        if (!shell || shell.status !== 'running') {
          anyNotRunning = true;
          break;
        }
        if (!threadsSaveSizedIds?.has(id)) {
          hasNewDirtyId = true;
        }
      }
      if (!anyNotRunning && !hasNewDirtyId) return;
    }
    const nextDelayMs = computeThreadsSaveDelayMs({
      blocked: threadsPersistenceBlocked,
      dirtyTranscriptIds: dirtyTranscripts,
      dirtyShellCount: dirtyShells.size,
      pendingDeleteCount: pendingThreadDeletes.size,
      hasPendingOrder: pendingThreadOrder,
      threads: state.threads,
      transcripts: state.transcripts,
    });
    if (nextDelayMs >= threadsSaveDelayMs) {
      threadsSaveSizedIds = new Set(dirtyTranscripts);
      return;
    }
    const elapsed = Math.max(0, Date.now() - threadsSaveScheduledAt);
    const remaining = Math.max(0, nextDelayMs - elapsed);
    clearTimeout(threadsSaveTimer);
    threadsSaveDelayMs = nextDelayMs;
    threadsSaveSizedIds = nextDelayMs > THREADS_SAVE_MS ? new Set(dirtyTranscripts) : null;
    threadsSaveTimer = setTimeout(() => {
      threadsSaveTimer = null;
      threadsSaveScheduledAt = 0;
      threadsSaveDelayMs = 0;
      threadsSaveSizedIds = null;
      flushThreadsSave();
    }, remaining);
    (threadsSaveTimer as { unref?: () => void } | null)?.unref?.();
    return;
  }
  const state = getStore().getState();
  const nextDelayMs = Math.min(
    maxDelayMs,
    computeThreadsSaveDelayMs({
      blocked: threadsPersistenceBlocked,
      dirtyTranscriptIds: dirtyTranscripts,
      dirtyShellCount: dirtyShells.size,
      pendingDeleteCount: pendingThreadDeletes.size,
      hasPendingOrder: pendingThreadOrder,
      threads: state.threads,
      transcripts: state.transcripts,
    })
  );
  threadsSaveScheduledAt = Date.now();
  threadsSaveDelayMs = nextDelayMs;
  threadsSaveSizedIds = nextDelayMs > THREADS_SAVE_MS ? new Set(dirtyTranscripts) : null;
  threadsSaveTimer = setTimeout(() => {
    threadsSaveTimer = null;
    threadsSaveScheduledAt = 0;
    threadsSaveDelayMs = 0;
    threadsSaveSizedIds = null;
    flushThreadsSave();
  }, nextDelayMs);
  (threadsSaveTimer as { unref?: () => void } | null)?.unref?.();
};

const shellForSave = (shell: Thread): Omit<Thread, 'summary'> => {
  const { summary: _summary, ...fields } = shell;
  return fields;
};

const threadsPatchFor = (
  transcriptIds: Iterable<string>,
  shellIds: Iterable<string>,
  deleteIds: Iterable<string>,
  withOrder: boolean
) => {
  const state = getStore().getState();
  const upserts: ThreadRecord[] = [];
  const shells: Array<Omit<Thread, 'summary'>> = [];
  const sent: InFlightThreadsSave = { transcriptIds: new Set(), shellIds: new Set(), deletes: new Set() };
  for (const id of transcriptIds) {
    const shell = findThread(state.threads, id);
    const transcript = state.transcripts[id];
    if (!shell || !transcript || sent.transcriptIds.has(id)) continue;
    upserts.push(threadRecordOf(shell, transcript));
    sent.transcriptIds.add(id);
  }
  for (const id of shellIds) {
    if (sent.transcriptIds.has(id) || sent.shellIds.has(id)) continue;
    const shell = findThread(state.threads, id);
    if (!shell) continue;
    shells.push(shellForSave(shell));
    sent.shellIds.add(id);
  }
  for (const id of deleteIds) {
    if (!findThread(state.threads, id)) sent.deletes.add(id);
  }
  const patch: ThreadsPatch = {
    version: 2,
    upserts,
    shells,
    deletes: [...sent.deletes],
    ...(withOrder ? { order: state.threads.map((thread) => thread.id) } : {}),
  };
  return { patch, sent };
};

// Emergency path only. The regular store and transcript cache stay dirty
// until the real save is acknowledged. Never replace the protected history.
const writeRecovery = (patch: ThreadsPatch | null) => {
  if (journalUnreadable || (!patch && !journalPending)) return;
  const upserts = patch?.upserts.filter((thread) => !thread.remote) ?? [];
  if (patch && !upserts.length && !patch.deletes.length) return;
  try {
    if (!window.orion.saveThreadRecoverySync?.(patch ? { upserts, deletes: patch.deletes } : null)) {
      throw new Error('Thread recovery write was not acknowledged.');
    }
    journalRevision++;
    journalPending = Boolean(patch);
    updateStorageHealth({ journalFailed: false });
  } catch (error) {
    console.warn('Could not update the thread recovery journal', error);
    if (!patch) journalUnreadable = true;
    updateStorageHealth({ journalFailed: true });
  }
};

const journalUnsavedThreads = () => {
  const { patch } = threadsPatchFor(dirtyTranscripts, [], pendingThreadDeletes, false);
  writeRecovery(patch);
};

/**
 * Saves every pending thread change. `autosave` (the timer) leaves large
 * running transcripts that were just saved for their own next turn; every
 * other caller needs all of it on disk.
 */
export const flushOrionThreadsSave = async ({ autosave = false }: { autosave?: boolean } = {}): Promise<boolean> => {
  cancelQueuedThreadsSave();
  if (typeof window === 'undefined' || !window.orion?.saveThreads) return false;
  if (!getStore().persist.hasHydrated()) return false;
  if (threadsPersistenceBlocked) {
    journalUnsavedThreads();
    return false;
  }
  if (threadsSaveFlush !== null) {
    if (!(await threadsSaveFlush)) return false;
    return flushOrionThreadsSave({ autosave });
  }
  if (dirtyTranscripts.size === 0 && dirtyShells.size === 0 && pendingThreadDeletes.size === 0 && !pendingThreadOrder) {
    writeRecovery(null);
    return true;
  }
  // A successful save drops the recovery journal, so while one is pending
  // everything it may hold has to go together.
  const state = getStore().getState();
  const deferred =
    autosave && !journalPending
      ? deferredTranscriptSaves({
          dirtyTranscriptIds: dirtyTranscripts,
          savedAt: transcriptSavedAt,
          threads: state.threads,
          transcripts: state.transcripts,
        })
      : new Map<string, number>();
  const { patch, sent } = threadsPatchFor(
    [...dirtyTranscripts].filter((id) => !deferred.has(id)),
    dirtyShells,
    pendingThreadDeletes,
    pendingThreadOrder
  );
  dirtyTranscripts.clear();
  for (const id of deferred.keys()) dirtyTranscripts.add(id);
  dirtyShells.clear();
  pendingThreadDeletes.clear();
  pendingThreadOrder = false;
  if (deferred.size > 0) {
    scheduleThreadsSave(Math.min(...deferred.values()));
    if (!patch.upserts.length && !patch.shells.length && !patch.deletes.length && !patch.order) return true;
  }
  threadsInFlight = sent;
  const sentAt = Date.now();
  const generation = storageGeneration;
  const journalAtStart = journalRevision;
  const save = (async () => {
    const saveStart = perfStart();
    try {
      const saved = await window.orion.saveThreads(patch);
      if (saveStart >= 0) {
        const elapsedMs = performance.now() - saveStart;
        const approxBytes = estimatePatchWireBytes(patch);
        recordDesktopMetric('save-threads', elapsedMs, approxBytes);
      }
      if (generation !== storageGeneration) return false;
      if (!saved) throw new Error('Thread patch was not acknowledged.');
      if (journalAtStart === journalRevision) writeRecovery(null);
      updateStorageHealth({ threadSaveFailed: false, journalFailed: journalUnreadable });
      for (const id of sent.transcriptIds) {
        transcriptsWrittenThisSession.add(id);
        transcriptSavedAt.set(id, sentAt);
      }
      for (const id of sent.deletes) transcriptSavedAt.delete(id);
      loadedThreadsFromStorage = true;
      if (blockedLegacyThreads) {
        blockedLegacyThreads = false;
        void flushOrionStoreSave();
      }
      return saved;
    } catch (error) {
      if (saveStart >= 0) {
        recordDesktopMetric('save-threads', performance.now() - saveStart, estimatePatchWireBytes(patch));
      }
      if (generation !== storageGeneration) return false;
      updateStorageHealth({ threadSaveFailed: true });
      console.warn('Failed to persist Orion threads; retrying', error);
      for (const id of sent.transcriptIds) dirtyTranscripts.add(id);
      for (const id of sent.shellIds) dirtyShells.add(id);
      for (const id of sent.deletes) pendingThreadDeletes.add(id);
      pendingThreadOrder = true;
      journalUnsavedThreads();
      scheduleThreadsSave();
      return false;
    }
  })();
  threadsSaveFlush = save;
  try {
    return await save;
  } finally {
    if (threadsInFlight === sent) threadsInFlight = null;
    if (threadsSaveFlush === save) threadsSaveFlush = null;
    scheduleTranscriptEviction();
  }
};

const flushThreadsSave = () => {
  void flushOrionThreadsSave({ autosave: true });
};

// Set while a loaded transcript (and the shell fields it fills in) goes into
// the store: that is what is stored already, not a change to save.
let applyingTranscriptLoad = false;

// ---------------------------------------------------------------------------
// Loading and evicting transcripts.

const transcriptLoads = new Map<string, Promise<ThreadTranscript | null>>();
const TRANSCRIPT_LOAD_ATTEMPTS = 3;

const readStoredThread = async (threadId: string): Promise<ThreadRecord | null> => {
  if (typeof window === 'undefined' || !window.orion?.loadThreadsBatch) return null;
  let lastError: unknown;
  for (let attempt = 1; attempt <= TRANSCRIPT_LOAD_ATTEMPTS; attempt += 1) {
    try {
      const result = await window.orion.loadThreadsBatch({ ids: [threadId], maxBytes: THREADS_BATCH_BYTES });
      if (!result?.ok || typeof result.value !== 'string') throw new Error('Thread transcript read failed.');
      const batch = JSON.parse(result.value) as PersistedThreadsBatch;
      if (batch?.version !== 2 || !Array.isArray(batch.threads)) throw new Error('Invalid thread batch response.');
      const record = batch.threads.find((thread) => thread?.id === threadId) ?? null;
      if (!record) {
        // A new, empty shell or remote listing need not have a local file.
        // A known non-empty local transcript must never become a blank save.
        const shell = findThread(getStore().getState().threads, threadId);
        if (shell && !shell.remote && shell.summary.messageCount > 0) throw new Error('Missing thread transcript.');
      }
      return record;
    } catch (error) {
      lastError = error;
      if (attempt < TRANSCRIPT_LOAD_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
  throw lastError;
};

const resolveLoadedThread = (
  threadId: string,
  shell: Thread,
  record: ThreadRecord | null,
  ops: TranscriptRecipe[]
) => {
  let transcript: ThreadTranscript = record ? transcriptOfRecord(record) : { messages: [] };
  let changed = false;
  if (record && !shell.remote && !transcriptsWrittenThisSession.has(threadId)) {
    const restored = restoreTranscriptFromPreviousRun(
      transcript,
      interruptedAtStartup.has(threadId),
      sessionStartedAt,
      { resumable: isResumableRestartThread(shell) }
    );
    if (restored !== transcript) {
      transcript = restored;
      changed = true;
    }
  }
  for (const op of ops) {
    const next = op(transcript);
    if (next !== transcript) {
      transcript = next;
      changed = true;
    }
  }
  let nextShell = shell;
  const summary = summarizeThreadMessages(transcript.messages);
  const keepRemoteSummary = Boolean(shell.remote) && ops.length === 0 && summaryAhead(shell.summary, summary);
  if (!keepRemoteSummary && !sameThreadSummary(summary, shell.summary)) nextShell = { ...nextShell, summary };
  if (record) nextShell = withStoredSubagentDetails(nextShell, record);
  return { shell: nextShell, transcript, changed };
};

const applyLoadedTranscript = (threadId: string, record: ThreadRecord | null) => {
  applyingTranscriptLoad = true;
  let changedByLoad = false;
  try {
    getStore().setState((state) => {
      const index = threadIndexById(state.threads).get(threadId);
      if (index === undefined) {
        pendingTranscriptOps.delete(threadId);
        return {};
      }
      if (state.transcripts[threadId]) return {};
      const shell = state.threads[index];
      const ops = pendingTranscriptOps.get(threadId) ?? [];
      pendingTranscriptOps.delete(threadId);
      const loaded = resolveLoadedThread(threadId, shell, record, ops);
      changedByLoad = loaded.changed;
      return {
        transcripts: { ...state.transcripts, [threadId]: loaded.transcript },
        ...(loaded.shell !== shell ? { threads: replaceThreadAt(state.threads, index, loaded.shell) } : {}),
      };
    });
  } finally {
    applyingTranscriptLoad = false;
  }
  if (changedByLoad) {
    dirtyTranscripts.add(threadId);
    scheduleThreadsSave();
  }
  scheduleTranscriptEviction();
};

const PENDING_LOAD_RETRIES = 5;
const pendingLoadRetries = new Map<string, number>();
const retryLoadForPendingOps = (threadId: string) => {
  if (!pendingTranscriptOps.has(threadId)) {
    pendingLoadRetries.delete(threadId);
    return;
  }
  const attempt = (pendingLoadRetries.get(threadId) ?? 0) + 1;
  if (attempt > PENDING_LOAD_RETRIES) {
    console.error(
      `Gave up loading Orion thread ${threadId}; its queued changes are kept until it loads or the app quits.`
    );
    return;
  }
  pendingLoadRetries.set(threadId, attempt);
  setTimeout(() => {
    void ensureThreadTranscript(threadId).catch(() => {});
  }, 2000 * attempt);
};

/**
 * Loads a thread's transcript into the store (if it isn't already) and
 * resolves to it; null for a thread that doesn't exist. Rejects when the
 * stored transcript can't be read; changes waiting for it stay queued.
 */
export const ensureThreadTranscript = (threadId: string): Promise<ThreadTranscript | null> => {
  const store = getStore();
  const state = store.getState();
  const loaded = state.transcripts[threadId];
  if (loaded) return Promise.resolve(loaded);
  if (!findThread(state.threads, threadId)) return Promise.resolve(null);
  const inFlight = transcriptLoads.get(threadId);
  if (inFlight) return inFlight;
  markThreadLoadFailed(threadId, false);
  const load = (async () => {
    let record: ThreadRecord | null;
    try {
      record = await readStoredThread(threadId);
    } catch (error) {
      if (findThread(store.getState().threads, threadId)) markThreadLoadFailed(threadId, true);
      retryLoadForPendingOps(threadId);
      throw error;
    }
    pendingLoadRetries.delete(threadId);
    applyLoadedTranscript(threadId, record);
    return store.getState().transcripts[threadId] ?? null;
  })().finally(() => {
    transcriptLoads.delete(threadId);
  });
  transcriptLoads.set(threadId, load);
  return load;
};

/** ensureThreadTranscript for several threads; resolves once all are settled. */
export const ensureThreadTranscripts = async (threadIds: Iterable<string>) => {
  await Promise.all(
    [...new Set(threadIds)].map((id) =>
      ensureThreadTranscript(id).catch((error) => {
        console.warn('Could not load an Orion thread transcript', error);
        return null;
      })
    )
  );
};

/** Whether a thread's transcript is in the store. */
export const isThreadTranscriptLoaded = (threadId: string) => threadId in getStore().getState().transcripts;

// How many recently opened threads keep their transcript after they leave
// the screen, so switching back and forth doesn't reload them.
const RECENT_TRANSCRIPTS = 20;
const RECENT_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
// Estimate retained memory for the optional cache, including tool results,
// attachments and asides. Avoid allocating JSON and only visit each immutable
// message once, even as the transcript grows. Conservatively count UTF-16.
// Lightweight non-caching wire-size estimator for opt-in `save-threads`
// telemetry (never mutates the eviction cache WeakMap).
const estimatePatchWireBytes = (patch: ThreadsPatch): number => {
  let bytes = 64 + patch.deletes.length * 40 + (patch.order?.length ?? 0) * 40;
  for (const shell of patch.shells) {
    bytes += 256 + (shell.title?.length ?? 0);
  }
  for (const record of patch.upserts) {
    bytes += 384 + (record.title?.length ?? 0);
    for (const msg of record.messages ?? []) {
      bytes += 128 + (msg.content?.length ?? 0);
      for (const act of msg.activities ?? []) {
        bytes +=
          128 +
          (act.detail?.length ?? 0) +
          (act.input?.length ?? 0) +
          (act.output?.length ?? 0) +
          (act.diff?.patch?.length ?? 0) +
          (act.visual?.html?.length ?? 0) +
          (act.mcpApp?.inlineHtml?.length ?? 0);
      }
    }
  }
  return bytes;
};

const sizeOfObject = new WeakMap<object, number>();
const retainedBytes = (value: unknown): number => {
  if (typeof value === 'string') return value.length * 2 + 16;
  if (!value || typeof value !== 'object') return 8;
  const cached = sizeOfObject.get(value);
  if (cached !== undefined) return cached;
  let size = 32;
  sizeOfObject.set(value, size);
  for (const key in value) {
    size += 16 + retainedBytes((value as Record<string, unknown>)[key]);
    if (size > RECENT_TRANSCRIPT_BYTES) break;
  }
  sizeOfObject.set(value, size);
  return size;
};
const recentThreadIds: string[] = [];
const touchRecentThread = (threadId: string) => {
  const at = recentThreadIds.indexOf(threadId);
  if (at !== -1) recentThreadIds.splice(at, 1);
  recentThreadIds.unshift(threadId);
  if (recentThreadIds.length > RECENT_TRANSCRIPTS) recentThreadIds.length = RECENT_TRANSCRIPTS;
};

// Code that reads a transcript across awaits can hold it loaded.
const transcriptHolds = new Map<string, number>();
/** Keeps a thread's transcript from being evicted until the returned release is called. */
export const holdThreadTranscript = (threadId: string) => {
  transcriptHolds.set(threadId, (transcriptHolds.get(threadId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (transcriptHolds.get(threadId) ?? 1) - 1;
    if (count > 0) transcriptHolds.set(threadId, count);
    else transcriptHolds.delete(threadId);
    scheduleTranscriptEviction();
  };
};

/**
 * Drops the transcripts nothing needs: not on screen, not running, not among
 * the recently opened, not held, and fully saved. Their shells stay.
 */
export const evictTranscripts = (recentBytes = RECENT_TRANSCRIPT_BYTES) => {
  if (threadsPersistenceBlocked || !loadedThreadsFromStorage) return;
  const store = getStore();
  const state = store.getState();
  const keep = new Set(state.paneThreadIds);
  if (state.selectedThreadId) keep.add(state.selectedThreadId);
  let available = recentBytes;
  for (const id of recentThreadIds) {
    const transcript = state.transcripts[id];
    if (!transcript || keep.has(id) || dirtyTranscripts.has(id) || threadsInFlight?.transcriptIds.has(id)) continue;
    if (transcriptHolds.has(id) || pendingTranscriptOps.has(id) || findThread(state.threads, id)?.status === 'running') continue;
    const size = retainedBytes(transcript);
    if (size > available) continue;
    available -= size;
    keep.add(id);
  }
  const evicted: string[] = [];
  for (const id in state.transcripts) {
    if (keep.has(id) || transcriptHolds.has(id) || pendingTranscriptOps.has(id)) continue;
    if (dirtyTranscripts.has(id) || threadsInFlight?.transcriptIds.has(id)) continue;
    const shell = findThread(state.threads, id);
    if (!shell || shell.status === 'running') continue;
    // A host can be answering a controller's /btw on an idle, unopened
    // thread. Keep the exchange loaded until its fork finishes.
    if (!shell.remote && state.transcripts[id].btwExchanges?.some((exchange) => exchange.status === 'running')) continue;
    evicted.push(id);
  }
  if (evicted.length === 0) return;
  applyingTranscriptLoad = true;
  try {
    store.setState((current) => {
      const transcripts = { ...current.transcripts };
      for (const id of evicted) {
        if (dirtyTranscripts.has(id) || transcripts[id] !== state.transcripts[id]) continue;
        delete transcripts[id];
      }
      return { transcripts };
    });
  } finally {
    applyingTranscriptLoad = false;
  }
};

const TRANSCRIPT_EVICTION_DELAY_MS = 2000;
let transcriptEvictionTimer: ReturnType<typeof setTimeout> | null = null;
const scheduleTranscriptEviction = () => {
  if (transcriptEvictionTimer !== null) return;
  transcriptEvictionTimer = setTimeout(() => {
    transcriptEvictionTimer = null;
    evictTranscripts();
  }, TRANSCRIPT_EVICTION_DELAY_MS);
  (transcriptEvictionTimer as { unref?: () => void } | null)?.unref?.();
};

const threadsWithPendingOpsSync = (): ThreadRecord[] => {
  if (pendingTranscriptOps.size === 0 || typeof window === 'undefined' || !window.orion?.loadThreadSync) return [];
  const state = getStore().getState();
  const records: ThreadRecord[] = [];
  for (const [threadId, ops] of pendingTranscriptOps) {
    const shell = findThread(state.threads, threadId);
    if (!shell || state.transcripts[threadId]) continue;
    let stored: ThreadRecord | null;
    try {
      const result = window.orion.loadThreadSync(threadId);
      if (!result?.ok) throw new Error('Thread transcript read failed.');
      stored = typeof result.value === 'string' ? (JSON.parse(result.value) as ThreadRecord) : null;
    } catch (error) {
      console.error(`Could not save the queued changes of Orion thread ${threadId}`, error);
      continue;
    }
    const loaded = resolveLoadedThread(threadId, shell, stored, ops);
    records.push(threadRecordOf(loaded.shell, loaded.transcript));
  }
  return records;
};

const settleThreadsFromBeforeSidebarV2 = () => {
  const { sidebarV2Settings, setSidebarV2Settings } = getStore().getState();
  if (threadsPersistenceBlocked) return;
  if (sidebarV2Settings.settledExistingAt) return;
  setSidebarV2Settings({});
};

const pruneOrphanComposerDrafts = () => {
  if (threadsPersistenceBlocked) return;
  const store = getStore();
  const { threads, composerDrafts } = store.getState();
  const liveThreadIds = threadIndexById(threads);
  const orphanIds = Object.keys(composerDrafts).filter((id) => !liveThreadIds.has(id));
  if (orphanIds.length === 0) return;
  const kept = { ...composerDrafts };
  for (const id of orphanIds) delete kept[id];
  store.setState({ composerDrafts: kept });
};

// Re-read only the unavailable files. Hydrate old data separately so a
// running conversation begun after the failure is never marked interrupted.
// Keep the live panes, edits and drafts made while the I/O was in flight.
const recoverStorage = async (generation: number) => {
  const { settingsUnavailable } = getStorageHealth();
  const original = settingsUnavailable ? await window.orion.loadStore() : startupSettings;
  if (generation !== storageGeneration) return;
  const envelope = await withThreadsGrafted(original, true, generation);
  if (generation !== storageGeneration) return;
  const state = getStore().getState();
  const restored = mergePersistedState(
    { threads: [], transcripts: {}, ...((envelope?.state ?? {}) as Partial<OrionState>) },
    state
  );
  const current = threadIndexById(state.threads);
  const missing = restored.threads.filter((thread) => !current.has(thread.id) && !pendingThreadDeletes.has(thread.id));
  const threads = [...state.threads, ...missing];
  const transcripts = { ...state.transcripts };
  for (const { id } of missing) {
    if (restored.transcripts[id]) transcripts[id] = restored.transcripts[id];
    if (!loadedThreadsFromStorage) dirtyTranscripts.add(id);
  }
  const selected = state.selectedThreadId ?? restored.selectedThreadId;
  const projectIds = new Set(state.projects.map((project) => project.id));
  const views = new Set(state.savedViews.map((view) => view.id));
  const savedViews = [...state.savedViews, ...restored.savedViews.filter((view) => !views.has(view.id))];
  threadsPersistenceBlocked = false;
  startupSettings = null;
  updateStorageHealth({ historyUnavailable: false, settingsUnavailable: false });
  applyingTranscriptLoad = true;
  try {
    getStore().setState({
      ...(settingsUnavailable ? {
        ...buildPersistedSettings(restored),
        projects: [...state.projects, ...restored.projects.filter((project) => !projectIds.has(project.id))],
        composerDrafts: { ...restored.composerDrafts, ...state.composerDrafts },
        botDrafts: { ...restored.botDrafts, ...state.botDrafts },
        selectedProjectId: state.selectedProjectId ?? restored.selectedProjectId,
      } : {}),
      threads,
      transcripts,
      selectedThreadId: selected && findThread(threads, selected) ? selected : null,
      paneThreadIds: (state.paneThreadIds.length ? state.paneThreadIds : restored.paneThreadIds)
        .filter((id) => findThread(threads, id)),
      savedViews: pruneSavedViews(savedViews, threads),
    });
  } finally {
    applyingTranscriptLoad = false;
  }
  settleThreadsFromBeforeSidebarV2();
  pruneOrphanComposerDrafts();
  scheduleTranscriptEviction();
};

export const retryStorage = async () => {
  if (getStorageHealth().retrying) return;
  const generation = storageGeneration;
  updateStorageHealth({ retrying: true });
  try {
    if (threadsPersistenceBlocked || journalUnreadable || getStorageHealth().settingsUnavailable) {
      await recoverStorage(generation);
    }
  } catch (error) {
    console.warn('Storage is still unavailable', error);
  } finally {
    if (generation === storageGeneration) {
      try {
        await Promise.all([flushOrionThreadsSave(), flushOrionStoreSave()]);
      } finally {
        updateStorageHealth({ retrying: false });
      }
    }
  }
};

const finishThreadsHydration = () => {
  const state = getStore().getState();
  if (!loadedThreadsFromStorage && !threadsPersistenceBlocked) {
    // Threads embedded in an older store file: write them all out.
    for (const thread of state.threads) {
      if (thread.id in state.transcripts) dirtyTranscripts.add(thread.id);
      else dirtyShells.add(thread.id);
    }
    pendingThreadOrder = true;
  }
  for (const id of [...state.paneThreadIds].reverse()) touchRecentThread(id);
  void ensureThreadTranscripts(state.paneThreadIds);
  notifyAllThreadsLoaded();
  if (typeof window !== 'undefined') window.orion?.notifyHydrated?.();
  settleThreadsFromBeforeSidebarV2();
  pruneOrphanComposerDrafts();
  flushThreadsSave();
};

/**
 * Bind the instantiated Zustand store to thread persistence subscriptions,
 * lazy transcript loading/eviction, hydration completion, and unload flushes.
 */
export const bindOrionStore = (store: OrionBoundStore) => {
  boundStore = store;

  store.subscribe((state, previous) => {
    if (!store.persist.hasHydrated() || applyingTranscriptLoad) return;
    let changed = false;
    if (state.transcripts !== previous.transcripts) {
      for (const id in state.transcripts) {
        if (state.transcripts[id] !== previous.transcripts[id]) {
          dirtyTranscripts.add(id);
          changed = true;
        }
      }
    }
    if (state.threads !== previous.threads) {
      const sameOrder =
        state.threads.length === previous.threads.length &&
        state.threads.every((thread, index) => thread.id === previous.threads[index].id);
      if (sameOrder) {
        for (let index = 0; index < state.threads.length; index += 1) {
          if (state.threads[index] !== previous.threads[index]) {
            dirtyShells.add(state.threads[index].id);
            changed = true;
          }
        }
      } else {
        const previousIndex = threadIndexById(previous.threads);
        const currentIndex = threadIndexById(state.threads);
        for (const thread of state.threads) {
          const index = previousIndex.get(thread.id);
          if (index === undefined || previous.threads[index] !== thread) {
            dirtyShells.add(thread.id);
            pendingThreadDeletes.delete(thread.id);
          }
        }
        for (const thread of previous.threads) {
          if (!currentIndex.has(thread.id)) {
            dirtyShells.delete(thread.id);
            dirtyTranscripts.delete(thread.id);
            markThreadLoadFailed(thread.id, false);
            pendingThreadDeletes.add(thread.id);
          }
        }
        pendingThreadOrder = true;
        changed = true;
      }
    }
    if (changed) scheduleThreadsSave();
  });

  store.subscribe((state, previous) => {
    if (!store.persist.hasHydrated()) return;
    if (state.paneThreadIds !== previous.paneThreadIds || state.selectedThreadId !== previous.selectedThreadId) {
      for (const id of [...state.paneThreadIds].reverse()) touchRecentThread(id);
      if (state.selectedThreadId) touchRecentThread(state.selectedThreadId);
      void ensureThreadTranscripts(state.paneThreadIds);
      scheduleTranscriptEviction();
    }
    if (state.threads !== previous.threads) {
      const running: string[] = [];
      for (const thread of state.threads) {
        if (thread.status === 'running' && !thread.remote && !(thread.id in state.transcripts)) running.push(thread.id);
      }
      if (running.length > 0) void ensureThreadTranscripts(running);
    }
  });

  store.persist.onFinishHydration(finishThreadsHydration);
  if (store.persist.hasHydrated()) finishThreadsHydration();

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', () => {
      cancelQueuedThreadsSave();
      if (!store.persist.hasHydrated()) return;
      if (threadsPersistenceBlocked) {
        journalUnsavedThreads();
        return;
      }
      if (window.orion?.saveThreadsSync) {
        const threads = store.getState().threads;
        if (threads === clearedThreadsSnapshot) return;
        const inFlight = threadsInFlight;
        const { patch } = threadsPatchFor(
          [...dirtyTranscripts, ...(inFlight?.transcriptIds ?? [])],
          [...dirtyShells, ...(inFlight?.shellIds ?? [])],
          [...pendingThreadDeletes, ...(inFlight?.deletes ?? [])],
          true
        );
        patch.upserts.push(...threadsWithPendingOpsSync());
        if (patch.upserts.length > 0 || patch.shells.length > 0 || patch.deletes.length > 0 || pendingThreadOrder) {
          try {
            if (window.orion.saveThreadsSync(patch)) writeRecovery(null);
            else writeRecovery(patch);
          } catch (error) {
            console.warn('Could not persist threads before closing', error);
            writeRecovery(patch);
          }
        }
      } else {
        flushThreadsSave();
      }
    });
  }
};
