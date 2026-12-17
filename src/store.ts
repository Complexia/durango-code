import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { OrionState } from './store/types';
import {
  bindOrionStore,
  mergePersistedState,
  ORION_STORE_NAME,
  orionStorage,
  persistedSettingsOf,
} from './store/persistence';
import { createUiLayoutSlice } from './store/uiLayoutSlice';
import { createSettingsSlice } from './store/settingsSlice';
import { createProjectsSlice } from './store/projectsSlice';
import { createThreadsSlice } from './store/threadsSlice';
import { createTranscriptSlice } from './store/transcriptSlice';
import { createRemoteMirrorsSlice } from './store/remoteMirrorsSlice';

export * from './store/types';
export {
  defaultAppearanceSettings,
  defaultBotNotificationPrefs,
  defaultBrowserSettings,
  defaultDeploymentSettings,
  defaultDesktopControlSettings,
  defaultDurangoBotAllowedProviders,
  defaultDurangoBotsSettings,
  defaultDurangoChatInferenceAllowedProviders,
  defaultDurangoChatInferenceSettings,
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
  defaultSnapShotSettings,
  defaultSplitViewSettings,
  defaultTextGenerationSettings,
  defaultWorkspaceSyncSettings,
  findProjectById,
  findThread,
  isAgentsPanelVisible,
  isNoProjectId,
  MAX_THREAD_PANES,
  paneLimit,
  mergeBotNotificationPrefs,
  mergeDesktopControlSettings,
  mergeDurangoBotsSettings,
  mergeDurangoChatInferenceSettings,
  mergeSnapShotSettings,
  NO_PROJECT_ID,
  NO_PROJECT_NAME,
  normalizeAntigravityScopeOverrides,
  remoteAttentionPatch,
  remoteListingParentsFirst,
  remoteSidebarStatePatch,
  settleThreadsForSidebarV2,
  shellOfRecord,
  SIDEBAR_TABS,
  sidebarTabFromPersisted,
  THREAD_SIDEBAR_STATE_KEYS,
  threadRecordOf,
  threadSidebarStateOf,
  transcriptOfRecord,
  UI_SCALE_OPTIONS,
  zoomFactorForUiScale,
} from './store/defaults';
export {
  allThreadsLoaded,
  ensureThreadTranscript,
  ensureThreadTranscripts,
  evictTranscripts,
  flushIntoStoreBeforeUnload,
  flushOrionStoreSave,
  flushOrionThreadsSave,
  getThreadRecord,
  holdThreadTranscript,
  isThreadTranscriptLoaded,
  onAllThreadsLoaded,
} from './store/persistence';

export const useOrionStore = create<OrionState>()(
  persist(
    (...args) => ({
      ...createUiLayoutSlice(...args),
      ...createSettingsSlice(...args),
      ...createProjectsSlice(...args),
      ...createThreadsSlice(...args),
      ...createTranscriptSlice(...args),
      ...createRemoteMirrorsSlice(...args),
    }),
    {
      name: ORION_STORE_NAME,
      storage: orionStorage,
      version: 1,
      // `threads` and `transcripts` are deliberately absent: they are
      // persisted by the throttled saver in `src/store/persistence.ts` instead,
      // and grafted back in on hydration. The middleware calls this on EVERY
      // store update, so it returns the previous object while none of its
      // inputs changed, and orionStorage.setItem then skips the stringify.
      partialize: (state) => persistedSettingsOf(state),
      merge: (persisted, current) => mergePersistedState(persisted, current),
    }
  )
);

bindOrionStore(useOrionStore);
