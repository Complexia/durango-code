import type { OrionSliceCreator, OrionState, SidebarV2Settings } from './types';
import {
  defaultAppearanceSettings,
  defaultBrowserSettings,
  defaultDeploymentSettings,
  defaultDurangoSettings,
  defaultDurangoWorkspaceSettings,
  defaultInstructionsSettings,
  defaultNotificationSettings,
  defaultProviderSettings,
  defaultRemoteControlSettings,
  defaultSidebarV2Settings,
  defaultSidebarV3Settings,
  defaultDesktopControlSettings,
  defaultSnapShotSettings,
  defaultSplitViewSettings,
  defaultTextGenerationSettings,
  defaultWorkspaceSyncSettings,
  mergeDesktopControlSettings,
  mergeSnapShotSettings,
  settleThreadsForSidebarV2,
  syncSavedView,
} from './defaults';
import { defaultWorkSummarySettings } from '../app/workSummarySettings';
import { isThreadsPersistenceBlocked } from './persistence';

export type SettingsSlice = Pick<
  OrionState,
  | 'splitViewSettings'
  | 'durangoWorkspaceSettings'
  | 'workspaceSyncSettings'
  | 'durangoSettings'
  | 'remoteControlSettings'
  | 'snapShotSettings'
  | 'desktopControlSettings'
  | 'deploymentSettings'
  | 'sidebarTab'
  | 'sidebarV2Settings'
  | 'sidebarV3Settings'
  | 'browserSettings'
  | 'appearanceSettings'
  | 'providerSettings'
  | 'instructionsSettings'
  | 'instructionOwner'
  | 'instructionProfiles'
  | 'notificationSettings'
  | 'textGenerationSettings'
  | 'workSummarySettings'
  | 'onboardingCompleted'
  | 'durangoCreditsOnRampDismissed'
  | 'defaultModelId'
  | 'codexEffortByModel'
  | 'hideAccountDetails'
  | 'setProviderEnabled'
  | 'setProviderOptions'
  | 'setGeneralInstructions'
  | 'setProviderInstructions'
  | 'setModelInstructions'
  | 'setNotificationSettings'
  | 'setTextGenerationSettings'
  | 'setWorkSummarySettings'
  | 'setOnboardingCompleted'
  | 'setDurangoCreditsOnRampDismissed'
  | 'setDefaultModelId'
  | 'rememberCodexEffort'
  | 'setHideAccountDetails'
  | 'setBrowserSettings'
  | 'setSplitViewSettings'
  | 'setDurangoWorkspaceSettings'
  | 'setWorkspaceSyncSettings'
  | 'setDurangoSettings'
  | 'setRemoteControlSettings'
  | 'setSnapShotSettings'
  | 'setDesktopControlSettings'
  | 'setDeploymentSettings'
  | 'setAppearanceSettings'
  | 'setSidebarV3Settings'
  | 'setSidebarTab'
  | 'setSidebarV2Settings'
>;

export const createSettingsSlice: OrionSliceCreator<SettingsSlice> = (set) => ({
  splitViewSettings: defaultSplitViewSettings,
  durangoWorkspaceSettings: defaultDurangoWorkspaceSettings,
  workspaceSyncSettings: defaultWorkspaceSyncSettings,
  durangoSettings: defaultDurangoSettings,
  remoteControlSettings: defaultRemoteControlSettings,
  snapShotSettings: defaultSnapShotSettings,
  desktopControlSettings: defaultDesktopControlSettings,
  deploymentSettings: defaultDeploymentSettings,
  sidebarTab: 'threads',
  sidebarV2Settings: defaultSidebarV2Settings,
  sidebarV3Settings: defaultSidebarV3Settings,
  browserSettings: defaultBrowserSettings,
  appearanceSettings: defaultAppearanceSettings,
  providerSettings: defaultProviderSettings,
  instructionsSettings: defaultInstructionsSettings,
  instructionOwner: '',
  instructionProfiles: {},
  notificationSettings: defaultNotificationSettings,
  textGenerationSettings: defaultTextGenerationSettings,
  workSummarySettings: defaultWorkSummarySettings,
  onboardingCompleted: false,
  durangoCreditsOnRampDismissed: false,
  defaultModelId: null,
  codexEffortByModel: {},
  hideAccountDetails: false,

  setProviderEnabled: (id, enabled) =>
    set((state) => ({
      providerSettings: {
        ...defaultProviderSettings,
        ...state.providerSettings,
        [id]: { ...state.providerSettings[id], enabled },
      },
    })),

  setProviderOptions: (id, options) =>
    set((state) => {
      const current = state.providerSettings[id] ?? defaultProviderSettings[id];
      return {
        providerSettings: {
          ...defaultProviderSettings,
          ...state.providerSettings,
          [id]: {
            ...current,
            options: { ...current.options, ...options },
          },
        },
      };
    }),

  setGeneralInstructions: (text) =>
    set((state) => ({
      instructionsSettings: {
        ...defaultInstructionsSettings,
        ...state.instructionsSettings,
        providerInstructions: {
          ...state.instructionsSettings?.providerInstructions,
        },
        modelInstructions: {
          ...state.instructionsSettings?.modelInstructions,
        },
        generalInstructions: text,
      },
    })),

  setProviderInstructions: (providerId, text) =>
    set((state) => {
      const next = { ...state.instructionsSettings?.providerInstructions };
      if (text) next[providerId] = text;
      else delete next[providerId];
      return {
        instructionsSettings: {
          ...defaultInstructionsSettings,
          ...state.instructionsSettings,
          providerInstructions: next,
          modelInstructions: {
            ...state.instructionsSettings?.modelInstructions,
          },
        },
      };
    }),

  setModelInstructions: (modelId, text) =>
    set((state) => {
      const next = { ...state.instructionsSettings?.modelInstructions };
      if (text) next[modelId] = text;
      else delete next[modelId];
      return {
        instructionsSettings: {
          ...defaultInstructionsSettings,
          ...state.instructionsSettings,
          providerInstructions: {
            ...state.instructionsSettings?.providerInstructions,
          },
          modelInstructions: next,
        },
      };
    }),

  setNotificationSettings: (updates) =>
    set((state) => ({
      notificationSettings: {
        ...defaultNotificationSettings,
        ...state.notificationSettings,
        ...updates,
      },
    })),

  setTextGenerationSettings: (updates) =>
    set((state) => ({
      textGenerationSettings: {
        ...defaultTextGenerationSettings,
        ...state.textGenerationSettings,
        ...updates,
      },
    })),

  setWorkSummarySettings: (updates) =>
    set((state) => ({
      workSummarySettings: { ...defaultWorkSummarySettings, ...state.workSummarySettings, ...updates },
    })),

  setOnboardingCompleted: (completed) => set({ onboardingCompleted: completed }),

  setDurangoCreditsOnRampDismissed: (dismissed) =>
    set({ durangoCreditsOnRampDismissed: dismissed }),

  setDefaultModelId: (modelId) => set({ defaultModelId: modelId }),

  rememberCodexEffort: (modelId, effort) => {
    // Persistent mode is a per-thread opt-in. Toggling it leaves the last ordinary choice intact.
    if (!effort || effort === 'persistent') return;
    set((state) => ({
      codexEffortByModel: { ...state.codexEffortByModel, [modelId]: effort },
    }));
  },

  setHideAccountDetails: (value) => set({ hideAccountDetails: value }),

  setBrowserSettings: (updates) =>
    set((state) => ({
      browserSettings: { ...defaultBrowserSettings, ...state.browserSettings, ...updates },
    })),

  setSplitViewSettings: (updates) =>
    set((state) => {
      const splitViewSettings = {
        ...defaultSplitViewSettings,
        ...state.splitViewSettings,
        ...updates,
      };
      // Turning auto-save off stops the open split writing to the entry it
      // came from. Views already saved stay until the user trashes them.
      if (!splitViewSettings.autoSave) return { splitViewSettings, activeSavedViewId: null };
      // Turning it on records the split already on screen, so the setting
      // applies to what the user is looking at rather than to the next
      // split they happen to touch.
      return {
        splitViewSettings,
        ...syncSavedView(
          { ...state, splitViewSettings },
          { selectedThreadId: state.selectedThreadId, paneThreadIds: state.paneThreadIds },
          { createIfUntracked: true }
        ),
      };
    }),

  setDurangoWorkspaceSettings: (updates) =>
    set((state) => ({
      durangoWorkspaceSettings: {
        ...defaultDurangoWorkspaceSettings,
        ...state.durangoWorkspaceSettings,
        ...updates,
      },
    })),

  setWorkspaceSyncSettings: (updates) =>
    set((state) => ({
      workspaceSyncSettings: {
        ...defaultWorkspaceSyncSettings,
        ...state.workspaceSyncSettings,
        ...updates,
      },
    })),

  setDurangoSettings: (updates) =>
    set((state) => ({
      durangoSettings: {
        ...defaultDurangoSettings,
        ...state.durangoSettings,
        ...updates,
      },
    })),

  setRemoteControlSettings: (updates) =>
    set((state) => ({
      remoteControlSettings: {
        ...defaultRemoteControlSettings,
        ...state.remoteControlSettings,
        ...updates,
      },
    })),

  setSnapShotSettings: (updates) =>
    set((state) => ({
      snapShotSettings: mergeSnapShotSettings({ ...state.snapShotSettings, ...updates }),
    })),

  setDesktopControlSettings: (updates) =>
    set((state) => ({
      desktopControlSettings: mergeDesktopControlSettings({ ...state.desktopControlSettings, ...updates }),
    })),

  setDeploymentSettings: (updates) =>
    set((state) => ({
      deploymentSettings: {
        ...defaultDeploymentSettings,
        ...state.deploymentSettings,
        ...updates,
      },
    })),

  setAppearanceSettings: (updates) =>
    set((state) => ({
      appearanceSettings: { ...defaultAppearanceSettings, ...state.appearanceSettings, ...updates },
    })),

  setSidebarV3Settings: (updates) =>
    set((state) => ({
      sidebarV3Settings: { ...defaultSidebarV3Settings, ...state.sidebarV3Settings, ...updates },
    })),

  setSidebarTab: (tab) => set({ sidebarTab: tab }),

  setSidebarV2Settings: (updates) =>
    set((state) => {
      const sidebarV2Settings: SidebarV2Settings = {
        ...defaultSidebarV2Settings,
        ...state.sidebarV2Settings,
        ...updates,
        views: {
          ...defaultSidebarV2Settings.views,
          ...state.sidebarV2Settings?.views,
          ...updates.views,
        },
      };
      // The first-switch settle needs every stored thread: after a failed
      // thread load it waits for a launch that reads them all.
      if (sidebarV2Settings.settledExistingAt || isThreadsPersistenceBlocked()) return { sidebarV2Settings };
      const at = new Date().toISOString();
      return {
        sidebarV2Settings: { ...sidebarV2Settings, settledExistingAt: at },
        threads: settleThreadsForSidebarV2(state.threads, at),
      };
    }),
});
