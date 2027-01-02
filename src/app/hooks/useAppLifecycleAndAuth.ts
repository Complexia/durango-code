import { confirmProviderSignIn, mergeProviderDetection } from '../onboarding';
import { measureDesktop } from '../desktopPerformance';
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { toast } from 'sonner';
import {
  useOrionStore,
  defaultDurangoBotsSettings,
  defaultDurangoDeployWatcherSettings,
  defaultDurangoDispatchSettings,
  defaultDurangoSettings,
  mergeDurangoBotsSettings,
  mergeDurangoChatInferenceSettings,
  type Project,
  type WorkspaceSyncSettings,
} from '../../store';
import type {
  AppUpdateState,
  OrionAccountState,
  ProviderDetectionState,
  ProviderUpdateProgress,
  ProviderUpdateState,
  SettingsTab,
  WhatsNewState,
  WorkspaceSyncStatus,
} from '../appTypes';
import { agentProviders } from '../../agentCatalog';
import type { ProviderSignInState } from '../ProviderSignInPrompt';
import type { ProviderUpdatePromptState } from '../ProviderUpdatePrompt';
import { guardDirtyFilesClose } from '../dirtyFileGuard';
import { saveEditorFile } from '../editorSession';
import { removeBootSkeleton } from '../bootSkeleton';
import { useBotRefLinks } from '../botRefLinks';
import { dispatchProjectsPayload } from '../durangoDispatch';
import { setSourceAttachmentAccount } from '../sourceAttachments';
import {
  fetchDurangoProfileMemoryBlock,
  PROVIDER_UPDATE_BOOT_DELAY_MS,
  PROVIDER_UPDATE_CHECK_INTERVAL_MS,
} from '../threadHelpers';
import {
  shouldShowWorkspaceSyncConsentPrompt,
  WORKSPACE_SYNC_CONSENT_VERSION,
} from '../workspaceSyncConsent';
import { localSummaryModel } from '../workSummarySettings';
import {
  collectInitialWorkspacePaths,
  planInitialWorkspaceRecovery,
} from '../workspaceRecovery';

// The model catalog calls Claude Code "Claude"; sign-in names the tool.
export const providerLabel = (providerId: string) =>
  providerId === 'claude' ? 'Claude Code' :
  agentProviders.find((provider) => provider.id === providerId)?.label ?? providerId;

export type ProviderAuthCodePromptState = {
  providerId: string;
  attemptId?: string;
  url: string;
  headless?: boolean;
  noDisplay?: boolean;
  ssh?: boolean;
};

/**
 * Resolve (and create) the scratch directory No project agents run in, waiting
 * for persisted store hydration first so startup never writes an unhydrated
 * default store over existing user data.
 */
export function bindNoProjectDirectoryAfterHydration(
  store: {
    persist: {
      hasHydrated: () => boolean;
      onFinishHydration: (fn: () => void) => () => void;
    };
  },
  setNoProjectPath: (dir: string) => void
): () => void {
  let cancelled = false;
  let started = false;
  let unsubscribeHydration = () => {};
  const prepare = () => {
    unsubscribeHydration();
    if (cancelled || started) return;
    started = true;
    window.orion
      ?.getNoProjectDir?.()
      .then((dir) => {
        if (!cancelled && dir) setNoProjectPath(dir);
      })
      .catch((error) => console.error('Could not prepare the No project directory', error));
  };
  // This store mutation also schedules persistence. Wait for the real
  // projects/settings before saving, including when transcript loading is slow.
  if (store.persist.hasHydrated()) prepare();
  else {
    unsubscribeHydration = store.persist.onFinishHydration(prepare);
    if (store.persist.hasHydrated()) prepare();
  }
  return () => {
    cancelled = true;
    unsubscribeHydration();
  };
}

export interface UseAppLifecycleAndAuthParams {
  enabledProviderIds: string[];
  onboardingCompleted: boolean;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  workspacePath: string | null;
  projects: Project[];
  workspaceSyncSettings: WorkspaceSyncSettings;
  setWorkspacePath: (path: string | null) => void;
  setNoProjectPath: (path: string) => void;
  setWorkspaceSyncSettings: (patch: Partial<WorkspaceSyncSettings>) => void;
  setTypedDraftThreadIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  refreshAgentModels: (force?: boolean, refreshClaude?: boolean) => Promise<void>;
}

export function useAppLifecycleAndAuth({
  enabledProviderIds,
  onboardingCompleted,
  settingsOpen,
  settingsTab,
  workspacePath,
  projects,
  workspaceSyncSettings,
  setWorkspacePath,
  setNoProjectPath,
  setWorkspaceSyncSettings,
  setTypedDraftThreadIds,
  refreshAgentModels,
}: UseAppLifecycleAndAuthParams) {
  const [providerUpdateState, setProviderUpdateState] = useState<ProviderUpdateState | null>(null);
  const [providerUpdatesChecking, setProviderUpdatesChecking] = useState(false);
  const [providerUpdatesRunning, setProviderUpdatesRunning] = useState(false);
  const [providerUpdateProgress, setProviderUpdateProgress] = useState<ProviderUpdateProgress | null>(null);
  const providerUpdateInvocationRef = useRef(false);

  const [detectedProvidersState, setDetectedProvidersState] = useState<ProviderDetectionState | null>(null);
  const [detectingProviders, setDetectingProviders] = useState(false);
  const detectedProvidersSeqRef = useRef(0);

  const [appUpdateState, setAppUpdateState] = useState<AppUpdateState | null>(null);
  const [appUpdateBusy, setAppUpdateBusy] = useState(false);
  const [restartToUpdateConfirmOpen, setRestartToUpdateConfirmOpen] = useState(false);
  const [whatsNew, setWhatsNew] = useState<WhatsNewState | null>(null);

  const [authenticatingProviderId, setAuthenticatingProviderId] = useState<string | null>(null);
  // The login process can exit before its new credentials are readable.
  const [verifyingProviderId, setVerifyingProviderId] = useState<string | null>(null);
  useEffect(() => {
    if (!verifyingProviderId) return;
    const timer = window.setTimeout(() => setVerifyingProviderId(null), 15_000);
    return () => window.clearTimeout(timer);
  }, [verifyingProviderId]);
  // A sign-in that ends on a page showing a code to paste back (Antigravity).
  const [providerAuthCodePrompt, setProviderAuthCodePrompt] = useState<ProviderAuthCodePromptState | null>(null);

  // A provider CLI waiting for its browser sign-in.
  const [providerSignIn, setProviderSignIn] = useState<ProviderSignInState | null>(null);
  // A provider CLI that must be updated before it can sign in.
  const [providerUpdatePrompt, setProviderUpdatePrompt] = useState<ProviderUpdatePromptState | null>(null);
  // The one provider CLI being updated on its own.
  const [updatingProviderId, setUpdatingProviderId] = useState<string | null>(null);

  const [accountState, setAccountState] = useState<OrionAccountState>({
    authenticated: false,
    user: null,
    expiresAt: null,
  });
  const [accountLoading, setAccountLoading] = useState(true);
  const [accountBusy, setAccountBusy] = useState(false);

  // Durango Source images in Markdown load as this account (./app/sourceAttachments.ts).
  const sourceAttachmentAccount = accountState.authenticated ? accountState.user?.id ?? null : null;
  useEffect(() => setSourceAttachmentAccount(sourceAttachmentAccount), [sourceAttachmentAccount]);
  // Bot replies' change and thread links: orion://thread/<id> from durango.sh, titles per account (./app/botRefs.tsx).
  useBotRefLinks(sourceAttachmentAccount);

  const [computerUsePerms, setComputerUsePerms] = useState<OrionComputerUsePermissions | null>(null);
  const [computerUseBusyKind, setComputerUseBusyKind] = useState<OrionComputerUsePermissionKind | null>(null);
  const [workspaceSyncStatus, setWorkspaceSyncStatus] = useState<WorkspaceSyncStatus | null>(null);

  const [storeHydrated, setStoreHydrated] = useState(() => useOrionStore.persist.hasHydrated());
  useEffect(() => {
    if (useOrionStore.persist.hasHydrated()) {
      setStoreHydrated(true);
      return;
    }
    return useOrionStore.persist.onFinishHydration(() => setStoreHydrated(true));
  }, []);
  useEffect(() => {
    // Runs after the hydrated frame commits: the real sidebar is underneath.
    if (storeHydrated) {
      removeBootSkeleton();
      measureDesktop('hydrated', 0);
    }
  }, [storeHydrated]);

  const refreshDetectedProviders = useCallback(
    async (force = false) => {
      if (!window.orion?.detectProviders) {
        setDetectedProvidersState({ checkedAt: new Date().toISOString(), providers: [] });
        return;
      }
      const seq = ++detectedProvidersSeqRef.current;
      setDetectingProviders(true);
      try {
        const nextState = await window.orion.detectProviders({
          enabledProviderIds,
          ...(force ? { force: true } : {}),
        });
        if (seq !== detectedProvidersSeqRef.current) return;
        setDetectedProvidersState((current) => mergeProviderDetection(current, nextState));
      } catch {
        if (seq !== detectedProvidersSeqRef.current) return;
        setDetectedProvidersState((current) => current ?? { checkedAt: new Date().toISOString(), providers: [] });
      } finally {
        if (seq === detectedProvidersSeqRef.current) {
          setDetectingProviders(false);
        }
      }
    },
    [enabledProviderIds]
  );

  const providerUpdatesCheckedOnceRef = useRef(false);
  const providerUpdatesInteractiveCheckedRef = useRef(false);
  const providerUpdatesCheckingRef = useRef(false);
  const providerUpdatesInteractiveCheckingRef = useRef(false);
  const providerUpdatesSeqRef = useRef(0);
  const providerUpdatesInteractiveSeqRef = useRef(0);
  const inProvidersTabRef = useRef(false);
  inProvidersTabRef.current = Boolean(settingsOpen && settingsTab === 'providers');
  const refreshProviderUpdates = useCallback(async (options?: { background?: boolean }) => {
    if (!window.orion?.checkProviderUpdates) return;
    const background = options?.background === true;
    // Never let a background tick supersede an in-flight interactive check.
    if (background && providerUpdatesInteractiveCheckingRef.current) return;
    const seq = ++providerUpdatesSeqRef.current;
    const interactiveSeq = background ? 0 : ++providerUpdatesInteractiveSeqRef.current;
    providerUpdatesCheckingRef.current = true;
    if (!background) {
      providerUpdatesInteractiveCheckingRef.current = true;
    }
    setProviderUpdatesChecking(true);
    try {
      const nextState = await window.orion.checkProviderUpdates({
        enabledProviderIds,
        ...(background ? { background: true } : {}),
      });
      if (seq !== providerUpdatesSeqRef.current) return;
      providerUpdatesCheckedOnceRef.current = true;
      if (!background) {
        providerUpdatesInteractiveCheckedRef.current = true;
      }
      setProviderUpdateState(nextState);
    } catch {
      if (seq !== providerUpdatesSeqRef.current) return;
      setProviderUpdateState(null);
    } finally {
      if (!background && interactiveSeq === providerUpdatesInteractiveSeqRef.current) {
        providerUpdatesInteractiveCheckingRef.current = false;
      }
      if (seq === providerUpdatesSeqRef.current) {
        providerUpdatesCheckingRef.current = false;
        setProviderUpdatesChecking(false);
      }
    }
  }, [enabledProviderIds]);

  useEffect(() => {
    void refreshAgentModels();
  }, [refreshAgentModels]);

  useEffect(() => {
    let overdue = false;
    const runIfVisible = () => {
      if (document.hidden) {
        overdue = true;
        return;
      }
      overdue = false;
      void refreshProviderUpdates({ background: true });
    };
    const onVisibilityChange = () => {
      if (!document.hidden && overdue) {
        overdue = false;
        void refreshProviderUpdates({ background: true });
      }
    };
    const interval = window.setInterval(runIfVisible, PROVIDER_UPDATE_CHECK_INTERVAL_MS);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [refreshProviderUpdates]);

  // Background discovery refreshes the main-process catalog; pick up the
  // cached result whenever it changes.
  useEffect(() => {
    if (!window.orion?.onAgentModelsChanged) return undefined;
    return window.orion.onAgentModelsChanged(() => {
      void refreshAgentModels();
    });
  }, [refreshAgentModels]);

  useEffect(() => {
    let active = true;
    void window.orion?.getActiveProviderUpdate?.().then(
      (progress) => {
        if (!active || !progress) return;
        if (progress.status === 'completed' || progress.status === 'cancelled') return;
        setProviderUpdateProgress(progress);
        setProviderUpdatesRunning(
          providerUpdateInvocationRef.current || progress.status === 'running' || progress.status === 'cancelling'
        );
      },
      () => {}
    );
    if (!window.orion?.onProviderUpdateProgress) {
      return () => {
        active = false;
      };
    }
    const unsubscribe = window.orion.onProviderUpdateProgress((progress) => {
      if (!active) return;
      const shouldAutoClear = progress.status === 'completed' || progress.status === 'cancelled';
      if (shouldAutoClear && !providerUpdateInvocationRef.current) {
        setProviderUpdateProgress(null);
        setProviderUpdatesRunning(false);
        return;
      }
      setProviderUpdateProgress(progress);
      setProviderUpdatesRunning(
        providerUpdateInvocationRef.current || progress.status === 'running' || progress.status === 'cancelling'
      );
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    let mounted = true;

    void window.orion?.getAppUpdateState?.().then((state) => {
      if (mounted) setAppUpdateState(state);
    });
    void window.orion?.getWhatsNew?.().then((state) => {
      if (mounted) setWhatsNew(state);
    });

    const unsubscribe = window.orion?.onAppUpdateState?.((state) => {
      setAppUpdateState(state);
      setAppUpdateBusy(false);
    });

    // Startup update checks are deferred by scheduleAppUpdateChecks() in the
    // main process so electron-updater does not contend with boot hydration.
    // Connectivity returning is the earliest moment a previously offline check
    // can succeed; re-check right away instead of waiting out the retry delay.
    const handleOnline = () => {
      void window.orion?.checkForAppUpdate?.({ background: true }).catch(() => {});
    };
    window.addEventListener('online', handleOnline);

    return () => {
      mounted = false;
      unsubscribe?.();
      window.removeEventListener('online', handleOnline);
    };
  }, []);

  const refreshAgentModelsRef = useRef(refreshAgentModels);
  refreshAgentModelsRef.current = refreshAgentModels;
  const refreshDetectedProvidersRef = useRef(refreshDetectedProviders);
  refreshDetectedProvidersRef.current = refreshDetectedProviders;
  const refreshProviderUpdatesRef = useRef(refreshProviderUpdates);
  refreshProviderUpdatesRef.current = refreshProviderUpdates;
  const onboardingCompletedRef = useRef(onboardingCompleted);
  onboardingCompletedRef.current = onboardingCompleted;
  const storeHydratedRef = useRef(storeHydrated);
  storeHydratedRef.current = storeHydrated;
  const accountBusyRef = useRef(accountBusy);
  accountBusyRef.current = accountBusy;
  const accountSignInPendingRef = useRef(false);

  useEffect(() => {
    let mounted = true;
    let receivedLiveEvent = false;
    let lastAuthenticated: boolean | null = null;

    void window.orion
      ?.getAccountSession?.()
      .then((state) => {
        if (mounted && !receivedLiveEvent) {
          lastAuthenticated = state.authenticated;
          setAccountState(state);
        }
      })
      .catch(() => {
        if (mounted && !receivedLiveEvent) {
          lastAuthenticated = false;
          setAccountState({
            authenticated: false,
            user: null,
            expiresAt: null,
          });
        }
      })
      .finally(() => {
        if (mounted) setAccountLoading(false);
      });

    const unsubscribe = window.orion?.onAccountChanged?.((state) => {
      receivedLiveEvent = true;
      const authChanged = lastAuthenticated !== null && lastAuthenticated !== state.authenticated;
      const transitionedToSignedIn =
        state.authenticated === true &&
        (lastAuthenticated === false ||
          (lastAuthenticated === null &&
            (accountBusyRef.current || accountSignInPendingRef.current)));
      lastAuthenticated = state.authenticated;
      accountSignInPendingRef.current = false;
      setAccountState(state);
      setAccountLoading(false);
      setAccountBusy(false);
      if (transitionedToSignedIn) {
        // Refresh the model catalog so Durango's live fx catalog (including
        // value models like Haiku, Luna, DeepSeek, and GLM) loads right away.
        void refreshAgentModelsRef.current(true);
      }
      if (authChanged || transitionedToSignedIn) {
        // Refresh provider detection / update snapshots immediately on sign-in
        // or sign-out so fx's Durango credits auth status stays current.
        if (storeHydratedRef.current) {
          if (!onboardingCompletedRef.current) void refreshDetectedProvidersRef.current(true);
          void refreshProviderUpdatesRef.current({ background: true });
        }
      }
    });

    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, []);

  // Defer the initial provider update check until after store hydration and
  // startup settle (so disabled providers are skipped and boot I/O is not
  // crowded). Subsequent changes to enabled providers refresh immediately.
  useEffect(() => {
    if (!storeHydrated) return undefined;
    if (providerUpdatesCheckedOnceRef.current || providerUpdatesCheckingRef.current) {
      void refreshProviderUpdates({
        background: !providerUpdatesInteractiveCheckedRef.current && !inProvidersTabRef.current,
      });
      return undefined;
    }
    const timer = window.setTimeout(() => {
      if (!providerUpdatesCheckedOnceRef.current && !providerUpdatesCheckingRef.current) {
        void refreshProviderUpdates({ background: true });
      }
    }, PROVIDER_UPDATE_BOOT_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [storeHydrated, refreshProviderUpdates]);

  // Opening Settings → Providers checks live provider auth/status once even if
  // a lightweight background check already ran or is currently in flight.
  useEffect(() => {
    if (!storeHydrated || providerUpdatesInteractiveCheckedRef.current || providerUpdatesInteractiveCheckingRef.current) {
      return;
    }
    if (settingsOpen && settingsTab === 'providers') void refreshProviderUpdates();
  }, [storeHydrated, settingsOpen, settingsTab, refreshProviderUpdates]);

  // First-time onboarding: scan installed providers and their auth status
  // right after hydration (without waiting for the 15s update-check delay),
  // and re-check on window focus in case the user signs in externally.
  useEffect(() => {
    if (!storeHydrated || onboardingCompleted) return undefined;
    void refreshDetectedProviders();
    let lastFocusCheck = Date.now();
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusCheck < 2500) return;
      lastFocusCheck = now;
      void refreshDetectedProviders();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
    };
  }, [storeHydrated, onboardingCompleted, refreshDetectedProviders]);

  // Onboarding marks outdated CLIs, so don't leave that to the delayed check.
  useEffect(() => {
    if (storeHydrated && !onboardingCompleted) void refreshProviderUpdates({ background: true });
  }, [storeHydrated, onboardingCompleted, refreshProviderUpdates]);

  // Re-check models and provider updates after sign-in completes, gated on
  // `storeHydrated` so `refreshProviderUpdates` always captures post-hydration
  // `enabledProviderIds`.
  useEffect(() => {
    if (!window.orion?.onProviderAuthenticated) return undefined;
    return window.orion.onProviderAuthenticated((event) => {
      const verified = event?.verified && (event.providerId === 'claude' || event.providerId === 'codex');
      if (verified) {
        setVerifyingProviderId((id) => id === event.providerId ? null : id);
        toast.success(`Signed in to ${providerLabel(event.providerId)}`);
      }
      void refreshAgentModels(true, event.providerId === 'claude');
      if (storeHydrated) {
        if (!onboardingCompleted) {
          // File watchers also send this event on logout or config changes.
          // Only the sign-in verifier can confirm a row without another scan.
          if (verified) {
            ++detectedProvidersSeqRef.current;
            setDetectingProviders(false);
            setDetectedProvidersState((current) => confirmProviderSignIn(current, event.providerId));
          } else {
            void refreshDetectedProviders();
          }
        }
        const isAntigravityAuth = !event?.providerId || event.providerId === 'antigravity';
        const needsProvidersInteractive =
          settingsOpen && settingsTab === 'providers' && !providerUpdatesInteractiveCheckedRef.current;
        void refreshProviderUpdates({ background: !isAntigravityAuth && !needsProvidersInteractive });
      }
    });
  }, [onboardingCompleted, refreshAgentModels, refreshDetectedProviders, refreshProviderUpdates, settingsOpen, settingsTab, storeHydrated]);

  // Drafts saved by the last session list their threads again, like ones
  // typed into this session.
  useEffect(() => {
    if (!storeHydrated) return;
    const savedDraftIds = Object.keys(useOrionStore.getState().composerDrafts);
    if (savedDraftIds.length > 0) setTypedDraftThreadIds((prev) => new Set([...prev, ...savedDraftIds]));
  }, [setTypedDraftThreadIds, storeHydrated]);

  const workSummarySettings = useOrionStore((state) => state.workSummarySettings);
  useEffect(() => {
    // Wait for hydration before pushing settings so main always receives the
    // migrated persisted preferences rather than pre-hydration state.
    if (!storeHydrated) return;
    void window.orion?.workspaceSyncConfigure?.({
      ...useOrionStore.getState().workspaceSyncSettings,
      summaries: localSummaryModel(workSummarySettings),
    });
  }, [storeHydrated, workspaceSyncSettings, workSummarySettings]);

  // Durango Chat dispatch lives in main; push the
  // settings and the project list (for machine registration) on hydration
  // and on every change. The signature keeps unrelated project edits (icons,
  // ordering) from re-registering the machine.
  const durangoSettingsForMain = useOrionStore((state) => state.durangoSettings);
  const dispatchProjectsSignature = useMemo(
    () => JSON.stringify(projects.map((project) => [project.id, project.name, project.path])),
    [projects]
  );
  useEffect(() => {
    if (!storeHydrated || !window.orion?.durangoConfigure) return;
    const state = useOrionStore.getState();
    const settings = { ...defaultDurangoSettings, ...state.durangoSettings };
    const botsSettings = mergeDurangoBotsSettings(settings.bots);
    const chatInferenceSettings = mergeDurangoChatInferenceSettings(settings.chatInference);
    void window.orion
      .durangoConfigure({
        dispatch: { ...defaultDurangoDispatchSettings, ...settings.dispatch },
        deployWatcher: { ...defaultDurangoDeployWatcherSettings, ...settings.deployWatcher },
        bots: {
          enabled: botsSettings.enabled,
          accessMode: botsSettings.accessMode,
          allowedBotProviders: botsSettings.allowedBotProviders,
          unattendedLocalTriggers: botsSettings.unattendedLocalTriggers === true,
        },
        chatInference: {
          enabled: chatInferenceSettings.enabled,
          allowedProviders: chatInferenceSettings.allowedProviders,
        },
        projects: dispatchProjectsPayload(state.projects),
      })
      .catch(() => {});
  }, [storeHydrated, durangoSettingsForMain, dispatchProjectsSignature]);

  // One-time opt-in consent prompt once signed in (workspaceSyncConsent.ts).
  const showWorkspaceSyncConsentPrompt =
    storeHydrated &&
    !accountLoading &&
    shouldShowWorkspaceSyncConsentPrompt(workspaceSyncSettings, accountState.authenticated);
  const declineWorkspaceSyncConsent = useCallback(() => {
    setWorkspaceSyncSettings({
      enabled: false,
      syncCode: false,
      consentVersion: WORKSPACE_SYNC_CONSENT_VERSION,
      consentNoticeSeen: true,
    });
  }, [setWorkspaceSyncSettings]);
  const acceptWorkspaceSyncConsent = useCallback(
    ({ syncCode }: { syncCode: boolean }) => {
      setWorkspaceSyncSettings({
        enabled: true,
        syncCode,
        consentVersion: WORKSPACE_SYNC_CONSENT_VERSION,
        consentNoticeSeen: true,
      });
      toast.success(
        syncCode
          ? 'Sharing coding work and code sync are on. Change anytime in Settings → Durango.'
          : 'Sharing coding work with Durango is on. Change anytime in Settings → Durango.'
      );
    },
    [setWorkspaceSyncSettings]
  );

  // Claude Code CLI terminals take instructions once, at launch: keep the
  // opted-in "[Durango memory]" block ready for them (main caches the recall).
  const includeDurangoProfileMemory = useOrionStore(
    (state) => state.durangoSettings?.includeProfileMemory === true
  );
  const [terminalDurangoMemoryBlock, setTerminalDurangoMemoryBlock] = useState('');
  useEffect(() => {
    if (!includeDurangoProfileMemory || !accountState.authenticated) {
      setTerminalDurangoMemoryBlock('');
      return;
    }
    let active = true;
    void fetchDurangoProfileMemoryBlock().then((block) => {
      if (active) setTerminalDurangoMemoryBlock(block);
    });
    return () => {
      active = false;
    };
  }, [includeDurangoProfileMemory, accountState.authenticated, accountState.user?.id]);

  useEffect(() => {
    const unsubscribe = window.orion?.onWorkspaceSyncState?.((state) => {
      setWorkspaceSyncStatus(state);
    });
    return () => unsubscribe?.();
  }, []);
  const handleWorkspaceSyncNow = useCallback(() => {
    void window.orion?.workspaceSyncNow?.();
  }, []);

  // Poll while the Computer Use tab is visible so grants toggled over in
  // System Settings show up without a manual refresh.
  useEffect(() => {
    if (!settingsOpen || settingsTab !== 'computer-use') return undefined;
    let cancelled = false;
    let inFlight = false;
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const state = await window.orion.getComputerUsePermissions();
        if (!cancelled) setComputerUsePerms(state);
      } catch {
        // main process unavailable; leave the last known state in place
      } finally {
        inFlight = false;
      }
    };
    void refresh();
    const tick = () => {
      if (!document.hidden) void refresh();
    };
    const interval = window.setInterval(tick, 3000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [settingsOpen, settingsTab]);

  const handleRequestComputerUsePermission = useCallback(async (kind: OrionComputerUsePermissionKind) => {
    setComputerUseBusyKind(kind);
    try {
      const result = await window.orion.requestComputerUsePermission(kind);
      if (result.state) setComputerUsePerms(result.state);
      if (!result.ok && result.error) toast.error(result.error);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not request the permission.');
    } finally {
      setComputerUseBusyKind(null);
    }
  }, []);

  const handleOpenChromeDebugSetup = useCallback(async () => {
    try {
      const result = await window.orion.openChromeDebugSetup();
      if (result.ok) {
        toast.success('Opened Chrome — the setup link is also on your clipboard.');
      } else if (result.error) {
        toast.error(result.error);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not open Chrome.');
    }
  }, []);

  const handleUpdateProviders = useCallback(async () => {
    if (!window.orion?.updateProviders || providerUpdatesRunning) return;

    providerUpdateInvocationRef.current = true;
    setProviderUpdateProgress(null);
    setProviderUpdatesRunning(true);
    let clearProgressOnFinish = false;
    try {
      const result = await window.orion.updateProviders({ enabledProviderIds });
      setProviderUpdateState(result.state);
      await refreshAgentModels(true);

      if (result.cancelled) {
        clearProgressOnFinish = true;
        toast.info('Provider updates cancelled');
        void refreshProviderUpdates();
      } else if (result.ok) {
        clearProgressOnFinish = true;
        toast.success('Provider CLIs updated');
      } else {
        toast.error(result.error ?? 'Some provider updates failed');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not update provider CLIs');
    } finally {
      providerUpdateInvocationRef.current = false;
      setProviderUpdatesRunning(false);
      if (clearProgressOnFinish) {
        setProviderUpdateProgress(null);
      }
    }
  }, [enabledProviderIds, providerUpdatesRunning, refreshAgentModels, refreshProviderUpdates]);

  const runSingleProviderUpdate = useCallback(
    async (providerId: string): Promise<{ ok: boolean; cancelled?: boolean; error?: string }> => {
      if (!window.orion?.updateProviders) return { ok: false, error: 'Updates are not available here.' };
      if (providerUpdatesRunning) return { ok: false, error: 'Another update is running. Try again when it finishes.' };
      providerUpdateInvocationRef.current = true;
      setProviderUpdateProgress(null);
      setProviderUpdatesRunning(true);
      setUpdatingProviderId(providerId);
      try {
        const result = await window.orion.updateProviders({
          enabledProviderIds: [providerId],
          repairProviderId: providerId,
        });
        if (result.cancelled) return { ok: false, cancelled: true };
        if (result.ok) {
          // Show the verified version immediately. Refreshing all the other
          // providers can take long enough to invite a second Update click.
          const updated = result.state.providers.find((item) => item.id === providerId);
          if (updated) {
            setProviderUpdateState((current) => {
              if (!current) return current;
              const providers = current.providers.map((item) => item.id === providerId ? updated : item);
              return { ...current, providers, updatesAvailable: providers.filter((item) => item.updateAvailable).length };
            });
          }
          return { ok: true };
        }
        return { ok: false, error: result.error ?? `Could not update ${providerLabel(providerId)}.` };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : `Could not update ${providerLabel(providerId)}.` };
      } finally {
        providerUpdateInvocationRef.current = false;
        setProviderUpdatesRunning(false);
        setProviderUpdateProgress(null);
        setUpdatingProviderId(null);
        // `result.state` covers only this provider, so read them all again.
        void refreshProviderUpdates({ background: true });
        void refreshAgentModels(true, providerId === 'claude');
        if (!onboardingCompletedRef.current) void refreshDetectedProviders();
      }
    },
    [providerUpdatesRunning, refreshAgentModels, refreshDetectedProviders, refreshProviderUpdates]
  );

  const handleUpdateProvider = useCallback(
    async (providerId: string) => {
      const outcome = await runSingleProviderUpdate(providerId);
      if (outcome.ok) toast.success(`${providerLabel(providerId)} updated`);
      else if (outcome.cancelled) toast.info(`${providerLabel(providerId)} update cancelled`);
      else toast.error(outcome.error ?? `Could not update ${providerLabel(providerId)}.`);
    },
    [runSingleProviderUpdate]
  );

  const handleDismissProviderUpdateProgress = useCallback(() => {
    setProviderUpdateProgress(null);
  }, []);

  const handleCancelProviderUpdate = useCallback(async () => {
    if (!window.orion?.cancelProviderUpdate || !providerUpdateProgress) return;
    try {
      const result = await window.orion.cancelProviderUpdate(providerUpdateProgress.operationId);
      if (!result.ok) toast.error(result.error ?? 'Could not stop the provider update');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not stop the provider update');
    }
  }, [providerUpdateProgress]);

  const handleAppUpdateClick = useCallback(async () => {
    if (!appUpdateState || appUpdateBusy) return;
    if (
      appUpdateState.status === 'downloading' ||
      appUpdateState.status === 'checking' ||
      appUpdateState.status === 'restarting'
    ) {
      return;
    }

    // Restarting interrupts every running agent; RestartToUpdateDialog asks
    // first and calls confirmRestartToUpdate.
    if (appUpdateState.status === 'downloaded') {
      setRestartToUpdateConfirmOpen(true);
      return;
    }

    setAppUpdateBusy(true);
    try {
      if (appUpdateState.status === 'available') {
        await window.orion?.downloadAppUpdate?.();
        return;
      }

      await window.orion?.checkForAppUpdate?.({ force: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not update Durango Code');
      setAppUpdateBusy(false);
    }
  }, [appUpdateBusy, appUpdateState]);

  const cancelRestartToUpdate = useCallback(() => setRestartToUpdateConfirmOpen(false), []);
  const confirmRestartToUpdate = useCallback(async () => {
    setRestartToUpdateConfirmOpen(false);
    // Updater teardown starts before beforeunload can veto the restart.
    const { openFiles, closeFile } = useOrionStore.getState();
    if (await guardDirtyFilesClose({ files: openFiles, actionLabel: 'restarting', saveFile: saveEditorFile }) !== 'proceed') return;
    for (const file of openFiles) {
      if (file.isDirty && useOrionStore.getState().openFiles.includes(file)) closeFile(file.path);
    }
    setAppUpdateBusy(true);
    try {
      // Stays busy on success: the app is on its way out. Only a restart that
      // could not go through hands the button back.
      const result = await window.orion?.restartToUpdate?.();
      if (result && result.ok === false) {
        toast.error(result.error ?? 'Could not restart to update');
        setAppUpdateBusy(false);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not update Durango Code');
      setAppUpdateBusy(false);
    }
  }, []);

  const dismissWhatsNew = useCallback(() => {
    setWhatsNew((current) => (current ? { ...current, unseen: false } : current));
    void window.orion?.dismissWhatsNew?.().catch(() => {});
  }, []);

  const handleStartAccountAuth = useCallback(async () => {
    if (!window.orion?.startAccountAuth || accountBusy) return;

    setAccountBusy(true);
    try {
      const result = await window.orion.startAccountAuth();
      if (!result.ok) {
        toast.error(result.error ?? 'Could not start Durango sign-in');
      } else {
        accountSignInPendingRef.current = true;
        toast.info('Continue sign in in your browser');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not start Durango sign-in');
    } finally {
      // Browser handoff is one-way; never leave sign-in stuck on "Opening..."
      // if the user closes the tab, cancels, or hits a browser error and retries.
      setAccountBusy(false);
    }
  }, [accountBusy]);

  const handleSignOutAccount = useCallback(async () => {
    if (!window.orion?.signOutAccount || accountBusy) return;

    setAccountBusy(true);
    try {
      setAccountState(await window.orion.signOutAccount());
      toast.success('Signed out of your Durango account');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not sign out');
    } finally {
      setAccountBusy(false);
    }
  }, [accountBusy]);

  // Subscribed here rather than in the prompt, which loads lazily and could
  // miss a CLI that stops right after sign-in starts. Antigravity's own prompt
  // follows its events.
  useEffect(
    () =>
      window.orion?.onProviderAuthProgress?.((event) => {
        if (event.providerId === 'antigravity') return;
        if (event.status === 'starting' && event.providerId === 'codex') {
          setProviderSignIn({ providerId: event.providerId, attemptId: event.attemptId, starting: true });
          return;
        }
        if (event.status === 'authenticated') {
          if (event.providerId === 'claude' || event.providerId === 'codex') {
            setVerifyingProviderId(event.providerId);
          } else {
            toast.success(`Signed in to ${providerLabel(event.providerId)}`);
          }
        }
        setProviderSignIn((current) => {
          if (!current || current.attemptId !== event.attemptId) return current;
          if (event.status === 'authenticated' || event.status === 'cancelled') return null;
          if (event.status === 'failed') return { ...current, error: event.error ?? 'The sign-in did not finish.' };
          return current;
        });
      }),
    []
  );

  const cancelProviderSignIn = useCallback(() => {
    if (!providerSignIn) return;
    const { providerId, attemptId, error } = providerSignIn;
    if (!error) void window.orion?.cancelProviderAuth?.({ providerId, attemptId }).catch(() => {});
    setProviderSignIn(null);
  }, [providerSignIn]);

  const handleAuthenticateProvider = useCallback(
    async (providerId: string, methodId?: string, opts?: { headless?: boolean }) => {
      if (!window.orion?.authenticateProvider || authenticatingProviderId) return;

      setAuthenticatingProviderId(providerId);
      try {
        const authOptions =
          methodId || opts?.headless
            ? { ...(methodId ? { methodId } : {}), ...(opts?.headless ? { headless: true } : {}) }
            : undefined;
        const result = await window.orion.authenticateProvider(providerId, authOptions);
        if (providerId === 'codex' && !result.waiting) {
          setProviderSignIn(!result.ok && !result.cancelled && !result.updateRequired
            ? { providerId, attemptId: result.attemptId, error: result.error ?? 'Codex sign-in could not start.' }
            : null);
          if (!result.ok && !result.updateRequired) return;
        }
        if (result.ok && result.codeRequired && result.url) {
          setProviderAuthCodePrompt({
            providerId,
            attemptId: result.attemptId,
            url: result.url,
            headless: result.headless,
            noDisplay: result.noDisplay,
            ssh: result.ssh,
          });
        } else if (result.ok && result.waiting) {
          setProviderSignIn({
            providerId,
            attemptId: result.attemptId,
            url: result.url,
            codeEntry: result.codeEntry,
          });
        } else if (result.ok) {
          if (providerId === 'claude' || providerId === 'codex') setVerifyingProviderId(providerId);
          else toast.success(`Signed in to ${providerLabel(providerId)}`);
        } else if (result.updateRequired) {
          setProviderUpdatePrompt({
            providerId,
            currentVersion: result.currentVersion,
            latestVersion: result.latestVersion,
          });
        } else if (!result.cancelled) {
          toast.error(result.error ?? 'Could not start authentication');
        }
      } catch (error) {
        if (providerId === 'codex') setProviderSignIn(null);
        toast.error(error instanceof Error ? error.message : 'Could not start authentication');
      } finally {
        setAuthenticatingProviderId(null);
      }
    },
    [authenticatingProviderId]
  );

  const cancelProviderUpdatePrompt = useCallback(() => {
    // The prompt closes once the stopped update reports back.
    if (providerUpdatePrompt?.updating) void handleCancelProviderUpdate();
    else setProviderUpdatePrompt(null);
  }, [handleCancelProviderUpdate, providerUpdatePrompt?.updating]);

  const confirmProviderUpdatePrompt = useCallback(async () => {
    if (!providerUpdatePrompt || providerUpdatePrompt.updating) return;
    const { providerId } = providerUpdatePrompt;
    setProviderUpdatePrompt({ ...providerUpdatePrompt, updating: true, error: undefined });
    const outcome = await runSingleProviderUpdate(providerId);
    if (outcome.error) {
      setProviderUpdatePrompt({ ...providerUpdatePrompt, updating: false, error: outcome.error });
      return;
    }
    setProviderUpdatePrompt(null);
    if (outcome.ok) void handleAuthenticateProvider(providerId);
  }, [handleAuthenticateProvider, providerUpdatePrompt, runSingleProviderUpdate]);

  // Resolve (and create) the scratch directory No project agents run in.
  useEffect(() => bindNoProjectDirectoryAfterHydration(useOrionStore, setNoProjectPath), [setNoProjectPath]);

  const [missingProjectPaths, setMissingProjectPaths] = useState<ReadonlySet<string>>(() => new Set());
  const startupWorkspaceCheckedRef = useRef(false);
  const noProjectReadyPath = useOrionStore((state) => state.noProject?.path ?? null);

  // Once hydrated and the No project scratch directory is known, verify the
  // initial workspace/project directories exist on disk so a new or returning
  // user never starts bound to a deleted folder.
  useEffect(() => {
    if (!storeHydrated || !noProjectReadyPath || startupWorkspaceCheckedRef.current) return;
    if (!window.orion?.checkDirectoriesExist) return;
    startupWorkspaceCheckedRef.current = true;
    let cancelled = false;
    const state = useOrionStore.getState();
    const selectedThread = state.threads.find((thread) => thread.id === state.selectedThreadId) ?? null;
    const candidatePaths = collectInitialWorkspacePaths({
      projects: state.projects,
      workspacePath: state.workspacePath,
      selectedThread,
    });
    if (candidatePaths.length === 0) return;
    void window.orion
      .checkDirectoriesExist(candidatePaths)
      .then((existingDirs) => {
        if (cancelled || !existingDirs || typeof existingDirs !== 'object') return;
        const fresh = useOrionStore.getState();
        const freshSelectedThread =
          fresh.threads.find((thread) => thread.id === fresh.selectedThreadId) ?? null;
        const plan = planInitialWorkspaceRecovery({
          projects: fresh.projects,
          noProject: fresh.noProject,
          workspacePath: fresh.workspacePath,
          selectedProjectId: fresh.selectedProjectId,
          selectedThread: freshSelectedThread,
          existingDirs,
        });
        setMissingProjectPaths(new Set(plan.missingProjectPaths));
        if (plan.threadPatch) {
          fresh.updateThread(plan.threadPatch.threadId, plan.threadPatch.patch);
        }
        if (
          plan.selectedProjectId !== undefined &&
          plan.selectedProjectId !== fresh.selectedProjectId &&
          (plan.threadPatch || !fresh.selectedThreadId)
        ) {
          fresh.selectProject(plan.selectedProjectId);
        }
        if (plan.workspacePath !== undefined && plan.workspacePath !== fresh.workspacePath) {
          setWorkspacePath(plan.workspacePath);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [storeHydrated, noProjectReadyPath, setWorkspacePath]);

  // Sync workspace with first existing project if none set.
  useEffect(() => {
    if (!workspacePath && projects.length > 0) {
      const candidate = projects.find((project) => !missingProjectPaths.has(project.path));
      if (candidate) setWorkspacePath(candidate.path);
    }
  }, [workspacePath, projects, missingProjectPaths, setWorkspacePath]);

  return {
    storeHydrated,
    missingProjectPaths,
    detectedProvidersState,
    detectingProviders,
    providerUpdateState,
    providerUpdatesChecking,
    providerUpdatesRunning,
    providerUpdateProgress,
    appUpdateState,
    appUpdateBusy,
    restartToUpdateConfirmOpen,
    whatsNew,
    authenticatingProviderId,
    verifyingProviderId,
    providerAuthCodePrompt,
    setProviderAuthCodePrompt,
    providerSignIn,
    cancelProviderSignIn,
    providerUpdatePrompt,
    cancelProviderUpdatePrompt,
    confirmProviderUpdatePrompt,
    updatingProviderId,
    handleUpdateProvider,
    accountState,
    accountLoading,
    accountBusy,
    computerUsePerms,
    computerUseBusyKind,
    workspaceSyncStatus,
    showWorkspaceSyncConsentPrompt,
    declineWorkspaceSyncConsent,
    acceptWorkspaceSyncConsent,
    terminalDurangoMemoryBlock,
    handleWorkspaceSyncNow,
    refreshDetectedProviders,
    refreshProviderUpdates,
    handleRequestComputerUsePermission,
    handleOpenChromeDebugSetup,
    handleUpdateProviders,
    handleCancelProviderUpdate,
    handleDismissProviderUpdateProgress,
    handleAppUpdateClick,
    cancelRestartToUpdate,
    confirmRestartToUpdate,
    dismissWhatsNew,
    handleStartAccountAuth,
    handleSignOutAccount,
    handleAuthenticateProvider,
  };
}
