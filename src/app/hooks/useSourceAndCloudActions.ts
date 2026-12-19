import { createElement, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { toast } from 'sonner';
import { studioLaunchUrl } from '../studioLaunch';
import {
  isNoProjectId,
  type FileAttachment,
  type Project,
  type Thread,
  type ThreadDurangoWorkspace,
} from '../../store';
import type { GitRepoState, OrionAccountState, SettingsTab } from '../appTypes';
import { createFocusCooldown, isSameGitState } from '../focusCooldown';
import type { ThreadReasoningPatch } from '../modelReasoning';
import {
  CLOUD_DEPLOY_POLL_INTERVAL_MS,
  CLOUD_DEPLOY_POLL_TIMEOUT_MS,
  CLOUD_FOCUS_COOLDOWN_MS,
  cloudAppHost,
  cloudBillingUrl,
  type ThreadTurnStartResult,
} from '../threadHelpers';

export interface UseSourceAndCloudActionsParams {
  activeWorkingDir: string | null;
  activeThreadProject: Project | null | undefined;
  activeDurangoWorkspace: ThreadDurangoWorkspace | null | undefined;
  selectedThreadRunning: boolean;
  accountState: OrionAccountState;
  deploymentSettings: { preferAgentDeploys?: boolean };
  resolvedDeploymentModelId: string | null | undefined;
  deploymentThreadReasoningPatch: ThreadReasoningPatch;
  resolveUtilityTurn: () => { modelId?: string | null; reasoningEffort?: string | null };
  createThread: (
    projectId: string,
    title?: string,
    options?: {
      modelId?: string;
      accessMode?: 'read-only' | 'workspace-write' | 'full-access';
      durangoWorkspace?: ThreadDurangoWorkspace | null;
    }
  ) => string;
  updateThread: (threadId: string, patch: Partial<Thread>) => void;
  setActiveTab: (tab: 'agents' | 'code') => void;
  setSettingsTab: (tab: SettingsTab) => void;
  setSettingsOpen: (open: boolean) => void;
  setProjectPickerOpen: (open: boolean) => void;
  setBranchPickerOpen: (open: boolean) => void;
  startTurnForThreadRef: MutableRefObject<
    ((
      threadId: string,
      promptText: string,
      attachments: FileAttachment[],
      ...rest: any[]
    ) => Promise<ThreadTurnStartResult>) | null
  >;
}

export function useSourceAndCloudActions({
  activeWorkingDir,
  activeThreadProject,
  activeDurangoWorkspace,
  selectedThreadRunning,
  accountState,
  deploymentSettings,
  resolvedDeploymentModelId,
  deploymentThreadReasoningPatch,
  resolveUtilityTurn,
  createThread,
  updateThread,
  setActiveTab,
  setSettingsTab,
  setSettingsOpen,
  setProjectPickerOpen,
  setBranchPickerOpen,
  startTurnForThreadRef,
}: UseSourceAndCloudActionsParams) {
  const [gitState, setGitState] = useState<GitRepoState | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitBusy, setGitBusy] = useState(false);
  const [cloudState, setCloudState] = useState<OrionCloudState | null>(null);
  const [cloudBusy, setCloudBusy] = useState(false);
  // Orion Cloud apps we've heard about since launch, keyed by working dir: a
  // deploy we just queued, a redeploy a push kicked off, and every poll while a
  // build runs. cloudState carries the server's copy on each refresh, so this
  // only has to hold what is fresher than the last refresh.
  const [cloudAppsByDir, setCloudAppsByDir] = useState<Record<string, OrionCloudApp | null>>({});
  const [cloudDeployingDir, setCloudDeployingDir] = useState<string | null>(null);
  // Dirs whose in-flight build the user is waiting on, so only a deploy they
  // started toasts when it settles.
  const cloudDeployWatchRef = useRef<Set<string>>(new Set());
  const cloudDeployPollStartRef = useRef<Record<string, number>>({});

  // Shell-wide guard: the workspace project/branch pickers and cloud actions
  // stand down while any repository work is in flight.
  const repositoryOperationBusy = gitBusy || cloudBusy;
  useEffect(() => {
    if (!repositoryOperationBusy) return;
    setProjectPickerOpen(false);
    setBranchPickerOpen(false);
  }, [repositoryOperationBusy, setBranchPickerOpen, setProjectPickerOpen]);

  // Reads race: a status scan of the previously active project (large repos
  // take seconds) can resolve after the fast read for the project the user
  // just switched to, and would overwrite the pill and picker with the wrong
  // repository's branches. Only the latest request may write state.
  const gitRefreshSeqRef = useRef(0);
  const gitRefreshInFlightRef = useRef(false);
  const gitFocusCooldownRef = useRef(createFocusCooldown());
  const lastGitStateRef = useRef<GitRepoState | null>(null);
  const refreshGitState = useCallback(async (): Promise<boolean> => {
    const projectPath = activeWorkingDir;
    const seq = ++gitRefreshSeqRef.current;
    gitFocusCooldownRef.current.mark();
    if (!projectPath || !window.orion?.getGitState) {
      gitRefreshInFlightRef.current = false;
      const changed = lastGitStateRef.current !== null;
      lastGitStateRef.current = null;
      setGitState(null);
      setGitLoading(false);
      return changed;
    }

    gitRefreshInFlightRef.current = true;
    setGitLoading(true);
    try {
      const state = await window.orion.getGitState(projectPath);
      if (seq !== gitRefreshSeqRef.current) return false;
      // Preserve reference equality when nothing changed so effects keyed on
      // `gitState` (notably `refreshCloudState`) do not cascade on every focus.
      const changed = !isSameGitState(lastGitStateRef.current, state);
      if (changed) {
        lastGitStateRef.current = state;
        setGitState(state);
      }
      return changed;
    } catch (error) {
      if (seq !== gitRefreshSeqRef.current) return false;
      const errorState = {
        ok: false,
        branches: [],
        hasUncommittedChanges: false,
        error: error instanceof Error ? error.message : 'Unable to read git state',
      };
      const changed = !isSameGitState(lastGitStateRef.current, errorState);
      if (changed) {
        lastGitStateRef.current = errorState;
        setGitState(errorState);
      }
      return changed;
    } finally {
      if (seq === gitRefreshSeqRef.current) {
        gitRefreshInFlightRef.current = false;
        setGitLoading(false);
      }
    }
  }, [activeWorkingDir]);

  useEffect(() => {
    gitFocusCooldownRef.current.reset();
    lastGitStateRef.current = null;
    void refreshGitState();
  }, [refreshGitState]);

  // Same stale-response race as refreshGitState: only the latest request may
  // write, so a slow read for the previous project can't repaint the cloud
  // pill after a project switch.
  const cloudRefreshSeqRef = useRef(0);
  const cloudRefreshInFlightRef = useRef(false);
  const cloudFocusCooldownRef = useRef(createFocusCooldown(CLOUD_FOCUS_COOLDOWN_MS));
  const refreshCloudState = useCallback(async () => {
    const projectPath = activeWorkingDir;
    const seq = ++cloudRefreshSeqRef.current;
    cloudFocusCooldownRef.current.mark();
    if (!projectPath || !window.orion?.getCloudState) {
      cloudRefreshInFlightRef.current = false;
      setCloudState(null);
      return;
    }

    cloudRefreshInFlightRef.current = true;
    try {
      const state = await window.orion.getCloudState(projectPath);
      if (seq !== cloudRefreshSeqRef.current) return;
      setCloudState(state);
    } catch (error) {
      if (seq !== cloudRefreshSeqRef.current) return;
      setCloudState({
        ok: false,
        error: error instanceof Error ? error.message : 'Unable to read Durango Cloud state',
      });
    } finally {
      if (seq === cloudRefreshSeqRef.current) {
        cloudRefreshInFlightRef.current = false;
      }
    }
  }, [activeWorkingDir]);

  useEffect(() => {
    cloudFocusCooldownRef.current.reset();
  }, [activeWorkingDir]);

  // Cloud state depends on both the account session and local git state
  // (each git action can change what is ahead/behind the cloud copy).
  useEffect(() => {
    void refreshCloudState();
  }, [refreshCloudState, accountState.authenticated, gitState]);

  // An agent can switch branches, commit/push, or deploy during a turn;
  // re-read git state when the turn ends, and refresh cloud state even if
  // local git summary fields didn't change (e.g. deploy or commit+push in one turn).
  const prevRunningStateRef = useRef({ running: selectedThreadRunning, dir: activeWorkingDir });
  useEffect(() => {
    const prev = prevRunningStateRef.current;
    prevRunningStateRef.current = { running: selectedThreadRunning, dir: activeWorkingDir };
    if (prev.running && !selectedThreadRunning && prev.dir === activeWorkingDir) {
      void refreshGitState().then((changed) => {
        if (!changed) void refreshCloudState();
      });
    }
  }, [activeWorkingDir, refreshCloudState, refreshGitState, selectedThreadRunning]);

  // A checkout or remote push outside the app doesn't notify us; re-read git
  // state on focus (leading + trailing 5s cooldown so quick terminal round-trips
  // are never dropped). If git summary fields didn't change, still refresh
  // cloud state on a 15s cooldown so remote pushes/deploys and local commits
  // without an upstream don't go stale.
  useEffect(() => {
    const isVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible';
    const onFocus = () => {
      gitFocusCooldownRef.current.trigger(
        () => {
          void refreshGitState().then((changed) => {
            if (changed || !isVisible()) return;
            cloudFocusCooldownRef.current.trigger(
              () => {
                if (isVisible()) void refreshCloudState();
              },
              { isBusy: () => cloudRefreshInFlightRef.current }
            );
          });
        },
        { isBusy: () => gitRefreshInFlightRef.current }
      );
    };
    window.addEventListener('focus', onFocus);
    return () => {
      gitFocusCooldownRef.current.cancel();
      cloudFocusCooldownRef.current.cancel();
      window.removeEventListener('focus', onFocus);
    };
  }, [refreshCloudState, refreshGitState]);

  // The Orion Cloud app for the active project: whatever we've learned since
  // the last cloud-state refresh wins, because a deploy queued a second ago is
  // newer than the state that was read before it.
  const cloudApp = useMemo<OrionCloudApp | null>(() => {
    if (!activeWorkingDir) return null;
    return activeWorkingDir in cloudAppsByDir
      ? cloudAppsByDir[activeWorkingDir]
      : (cloudState?.app ?? null);
  }, [activeWorkingDir, cloudAppsByDir, cloudState?.app]);

  const recordCloudApp = useCallback((projectPath: string, app: OrionCloudApp | null) => {
    // Every poll returns a fresh object; only re-render when it says something
    // different, so a slow build doesn't repaint the shell every four seconds.
    setCloudAppsByDir((current) => {
      const previous = current[projectPath];
      if (
        previous?.status === app?.status &&
        previous?.url === app?.url &&
        previous?.error === app?.error
      ) {
        return current;
      }
      return { ...current, [projectPath]: app };
    });
    if (!app || !cloudDeployWatchRef.current.has(projectPath)) return;
    if (app.status === 'deployed') {
      cloudDeployWatchRef.current.delete(projectPath);
      const launchUrl = studioLaunchUrl(app);
      toast.success(`Live at ${cloudAppHost(app.url)}`, {
        description: launchUrl ? createElement('button', {
          type: 'button',
          className: 'cursor-pointer text-left underline underline-offset-2',
          title: 'Open a campaign brief in Creator Studio',
          onClick: () => void window.orion?.openExternalUrl?.(launchUrl),
        }, 'Launch this product') : undefined,
        action: {
          label: 'Open app',
          onClick: () => void window.orion?.openExternalUrl?.(app.url),
        },
      });
    } else if (app.status === 'failed') {
      cloudDeployWatchRef.current.delete(projectPath);
      toast.error(app.error ?? 'Durango Cloud could not build this app.');
    }
  }, []);

  // While a build is queued or running, poll for the app row until it settles.
  // Keyed off the status alone so a fresh poll result doesn't restart the timer.
  useEffect(() => {
    const projectPath = activeWorkingDir;
    if (!projectPath || !window.orion?.getCloudAppState) return undefined;
    const status = cloudApp?.status;
    if (status !== 'queued' && status !== 'building') {
      delete cloudDeployPollStartRef.current[projectPath];
      return undefined;
    }
    const startedAt = cloudDeployPollStartRef.current[projectPath] ?? Date.now();
    cloudDeployPollStartRef.current[projectPath] = startedAt;

    let cancelled = false;
    let inFlight = false;
    let timedOut = false;
    const stopPolling = () => {
      timedOut = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
      cloudDeployWatchRef.current.delete(projectPath);
    };
    const poll = () => {
      if (cancelled || timedOut) return;
      const expired = Date.now() - startedAt > CLOUD_DEPLOY_POLL_TIMEOUT_MS;
      if (expired) {
        stopPolling();
        if (document.hidden || inFlight) return;
        // Perform one final status fetch if visible after returning past timeout.
      } else if (document.hidden || inFlight) {
        return;
      }
      inFlight = true;
      void window.orion
        ?.getCloudAppState?.(projectPath)
        .then((result) => {
          if (cancelled || !result.ok) return;
          recordCloudApp(projectPath, result.app ?? null);
        })
        .catch(() => {
          // A single failed poll is not worth surfacing; the next tick retries.
        })
        .finally(() => {
          inFlight = false;
        });
    };
    const timer = window.setInterval(poll, CLOUD_DEPLOY_POLL_INTERVAL_MS);
    document.addEventListener('visibilitychange', poll);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [activeWorkingDir, cloudApp?.status, recordCloudApp]);

  const handleCheckoutBranch = async (branchName: string) => {
    if (!activeWorkingDir || !window.orion?.checkoutGitBranch || repositoryOperationBusy) return;
    if (gitState?.hasUncommittedChanges) {
      toast.error('Commit or discard local changes before checking out another branch');
      return;
    }

    setGitBusy(true);
    try {
      const result = await window.orion.checkoutGitBranch({
        projectPath: activeWorkingDir,
        branchName,
      });
      if (result.ok) {
        toast.success(`Checked out ${branchName}`);
        setBranchPickerOpen(false);
        await refreshGitState();
      } else {
        toast.error(result.error ?? `Could not check out ${branchName}`);
      }
    } finally {
      setGitBusy(false);
    }
  };

  const handleCreateBranch = async (branchName: string) => {
    if (!activeWorkingDir || !window.orion?.checkoutGitBranch || repositoryOperationBusy) return;

    const normalized = branchName.trim();
    if (!normalized) return;

    setGitBusy(true);
    try {
      const result = await window.orion.checkoutGitBranch({
        projectPath: activeWorkingDir,
        branchName: normalized,
        create: true,
      });
      if (result.ok) {
        toast.success(`Created ${normalized}`);
        setBranchPickerOpen(false);
        await refreshGitState();
      } else {
        toast.error(result.error ?? `Could not create ${normalized}`);
      }
    } finally {
      setGitBusy(false);
    }
  };

  const handleCommitAndPush = async () => {
    if (!activeWorkingDir || !window.orion?.commitAndPush || repositoryOperationBusy) return;

    setGitBusy(true);
    try {
      const utilityTurn = resolveUtilityTurn();
      const result = await window.orion.commitAndPush({
        projectPath: activeWorkingDir,
        // The text-generation model, so navbar commits get a
        // written message instead of "Update 5 files".
        modelId: utilityTurn.modelId ?? undefined,
        reasoningEffort: utilityTurn.reasoningEffort ?? undefined,
      });
      if (result.ok) {
        const branch = result.branch ?? gitState?.currentBranch ?? 'branch';
        if (result.alreadyUpToDate) {
          toast.info(`Already up to date on ${branch}`);
        } else if (result.committed === false) {
          toast.success(`Pushed ${branch}`, {
            description: 'Existing local commits are now on the remote.',
          });
        } else {
          toast.success(`Committed and pushed ${branch}`, {
            description: result.message?.split('\n')[0],
          });
        }
        if (result.mirrorWarning) toast.warning(result.mirrorWarning);
        if (!(await refreshGitState())) await refreshCloudState();
      } else {
        toast.error(result.error ?? 'Commit and push failed', {
          ...(result.errorDetail ? { description: result.errorDetail } : {}),
          duration: 8000,
        });
      }
    } finally {
      setGitBusy(false);
    }
  };

  const handleChangeSourceControlToOrion = async () => {
    if (!activeWorkingDir || !window.orion?.changeSourceControlToOrion || repositoryOperationBusy) return;

    if (!accountState.authenticated) {
      toast.info('Sign in to your Durango account to use Durango Cloud source control.');
      setSettingsTab('account');
      setSettingsOpen(true);
      return;
    }

    setCloudBusy(true);
    try {
      const result = await window.orion.changeSourceControlToOrion({ projectPath: activeWorkingDir });
      if (result.ok) {
        const mirror = result.mirror;
        const authorizationUrl = mirror?.authorizationUrl;
        const mirrorDescription =
          mirror?.status === 'active' && mirror.delivery === 'cloud'
            ? 'GitHub is mirrored continuously by Durango Cloud.'
            : mirror?.status === 'authorization_required'
              ? [
                  'Authorize GitHub to keep this mirror in sync when Durango Code is closed.',
                  result.mirrorWarning,
                ]
                  .filter(Boolean)
                  .join(' ')
              : result.mirrorWarning ??
                (result.githubMirrorUrl ? 'GitHub is preserved as a read-only mirror.' : undefined);
        toast.success(
          gitState?.sourceProvider === 'github'
            ? 'Source control changed to Durango Cloud'
            : `Pushed ${activeThreadProject?.name ?? 'project'} to Durango Cloud`,
          result.githubMirrorUrl
            ? {
                description: mirrorDescription,
                ...(mirror?.status === 'authorization_required' && authorizationUrl
                  ? {
                      action: {
                        label: 'Authorize GitHub',
                        onClick: () => void window.orion?.openExternalUrl?.(authorizationUrl),
                      },
                    }
                  : {}),
              }
            : undefined
        );
        await refreshGitState();
        await refreshCloudState();
      } else if (result.needsAuth) {
        toast.error(result.error ?? 'Sign in first.');
        setSettingsTab('account');
        setSettingsOpen(true);
      } else {
        toast.error(result.error ?? 'Could not change source control to Durango Cloud');
      }
    } finally {
      setCloudBusy(false);
    }
  };

  const handleAuthorizeGithubMirror = async () => {
    if (!activeWorkingDir || !window.orion?.authorizeGithubMirror || repositoryOperationBusy) return;
    setCloudBusy(true);
    try {
      const result = await window.orion.authorizeGithubMirror(activeWorkingDir);
      if (!result.ok) {
        if (result.needsAuth) {
          setSettingsTab('account');
          setSettingsOpen(true);
        }
        toast.error(result.error ?? 'Could not start GitHub authorization');
        return;
      }
      const authorizationUrl = result.mirror?.authorizationUrl;
      if (!authorizationUrl) {
        toast.error('Durango Cloud did not return a GitHub authorization link.');
        return;
      }
      await window.orion.openExternalUrl?.(authorizationUrl);
      toast.info('Finish authorizing the GitHub App in your browser.');
      await refreshCloudState();
    } finally {
      setCloudBusy(false);
    }
  };

  const handleCloudPull = async () => {
    if (!activeWorkingDir || !window.orion?.pullFromCloud || repositoryOperationBusy) return;

    setCloudBusy(true);
    try {
      const result = await window.orion.pullFromCloud(activeWorkingDir);
      if (!result.ok) {
        toast.error(result.error ?? 'Pull from Durango Cloud failed');
      } else {
        const merge = result.merge;
        if (merge?.status === 'fast-forwarded' || merge?.status === 'checked-out') {
          toast.success('Pulled latest changes from Durango Cloud');
        } else if (merge?.status === 'up-to-date') {
          toast.info('Already up to date with Durango Cloud');
        } else if (merge?.status === 'diverged') {
          toast.info(merge.hint ?? 'Local and cloud history diverged — merge manually.');
        } else if (merge?.status === 'ff-failed' || merge?.status === 'unborn-dirty') {
          toast.info(merge.error ?? merge.hint ?? 'Fetched, but could not update your branch.');
        } else if (merge?.status === 'local-ahead') {
          toast.info('Fetched — your branch is ahead of Durango Cloud. Push when ready.');
        } else {
          toast.success('Fetched from Durango Cloud');
        }
        if (result.mirrorWarning) toast.warning(result.mirrorWarning);
      }
      await refreshGitState();
      await refreshCloudState();
    } finally {
      setCloudBusy(false);
    }
  };

  const handleOpenCloudApp = useCallback(() => {
    const projectPath = activeWorkingDir;
    if (!projectPath || !window.orion?.openCloudAppInBrowser) return;
    void window.orion.openCloudAppInBrowser(projectPath).then((result) => {
      if (!result.ok) toast.error(result.error ?? 'Could not open the deployed app.');
    });
  }, [activeWorkingDir]);

  // Complex apps don't deploy themselves: hand the job to a visible agent
  // thread that works out the build with orion-cli while the user watches.
  const startAgentDeploy = useCallback(
    (reasons: string[]) => {
      const projectId = activeThreadProject?.id;
      if (!projectId || isNoProjectId(projectId)) {
        toast.error('Open a project before deploying.');
        return;
      }
      const reasonText = reasons.length
        ? reasons.join('; ')
        : 'you asked for every deploy to go through the deployment agent';
      const prompt = [
        'Deploy this app to Durango Cloud. Use the Durango Code CLI: run `durango-code deploy` from the',
        'appropriate app directory (Durango Code puts `durango-code` on your PATH; run `durango-code --help`',
        'first to see usage; authenticate with `durango-code login` if prompted — tell me if login is',
        'required, since it opens a browser).',
        `This project was detected as non-trivial to deploy because: ${reasonText}.`,
        'If the working tree has uncommitted changes, review and commit the intended deployable work',
        'before deploying, while preserving unrelated user changes.',
        'Figure out the right way to deploy it (correct subdirectory for monorepos, build',
        'configuration, etc.), run the deploy, verify it succeeds, and report the live URL.',
      ].join(' ');

      // Deploying pushes commits, installs a CLI, and talks to Orion Cloud over
      // the network, so anything less than full access stalls on the first step.
      const threadId = createThread(projectId, 'Deploy to Durango Cloud', {
        ...(resolvedDeploymentModelId ? { modelId: resolvedDeploymentModelId } : {}),
        accessMode: 'full-access',
        // Keep the thread in the same directory the Deploy button acted on:
        // the selected thread's Durango workspace, or the project itself.
        // A fresh thread can start inside a workspace the agent made itself.
        durangoWorkspace: activeDurangoWorkspace ? { ...activeDurangoWorkspace, adopted: undefined } : null,
      });
      updateThread(threadId, deploymentThreadReasoningPatch);
      setActiveTab('agents');
      const start = startTurnForThreadRef.current?.(threadId, prompt, []);
      void start?.then(
        async (result) => {
          if (result.ok === false) {
            toast.error(result.error ?? 'Could not start the deployment agent');
            return;
          }
          try {
            const startup = await result.startup;
            if (!startup.ok) toast.error(startup.error ?? 'Could not start the deployment agent');
          } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Could not start the deployment agent');
          }
        },
        (error) => toast.error(error instanceof Error ? error.message : 'Could not start the deployment agent')
      );
      toast.info('Deploying with the deployment agent', {
        description: `Detected as non-trivial to deploy: ${reasonText}.`,
      });
    },
    [
      activeDurangoWorkspace,
      activeThreadProject?.id,
      createThread,
      deploymentThreadReasoningPatch,
      resolvedDeploymentModelId,
      setActiveTab,
      startTurnForThreadRef,
      updateThread,
    ]
  );

  const handleCloudDeploy = async () => {
    const projectPath = activeWorkingDir;
    if (!projectPath || !window.orion?.deployToCloud || cloudDeployingDir) return;
    if (!accountState.authenticated) {
      toast.info('Sign in to your Durango account to deploy this project.');
      setSettingsTab('account');
      setSettingsOpen(true);
      return;
    }

    setCloudDeployingDir(projectPath);
    // A deploy pushes, so it holds the same lock as push/pull/publish.
    setCloudBusy(true);
    try {
      // A precheck that can't run (no git root, unreadable tree) shouldn't block
      // a deploy — the direct path reports the server's own error instead.
      const precheck = await window.orion.precheckCloudDeploy?.(projectPath);
      const simple = precheck?.ok ? precheck.simple !== false : true;
      if (!simple || deploymentSettings.preferAgentDeploys) {
        startAgentDeploy(precheck?.reasons ?? []);
        return;
      }

      // Deploying builds whatever the cloud repo holds, so an unpublished
      // project has to be published (which pushes) before it can deploy.
      const publishFirst = async () => {
        const published = await window.orion?.publishToCloud?.({ projectPath });
        if (published?.ok) {
          await refreshCloudState();
          return true;
        }
        if (published?.needsAuth) {
          toast.error(published.error ?? 'Sign in first.');
          setSettingsTab('account');
          setSettingsOpen(true);
        } else {
          toast.error(published?.error ?? 'Could not publish this project to Durango Cloud');
        }
        return false;
      };

      if (!cloudState?.linked && !(await publishFirst())) return;

      let result = await window.orion.deployToCloud(projectPath);
      if (!result.ok && result.needsPublish) {
        if (!(await publishFirst())) return;
        result = await window.orion.deployToCloud(projectPath);
      }

      if (!result.ok) {
        if (result.needsAuth) {
          toast.error(result.error ?? 'Sign in first.');
          setSettingsTab('account');
          setSettingsOpen(true);
        } else if (result.limitReached || result.upgradeRequired) {
          toast.error(result.error ?? 'Your plan does not allow another Durango Cloud app.', {
            action: {
              label: 'Upgrade',
              onClick: () => void window.orion?.openExternalUrl?.(cloudBillingUrl(cloudState?.webUrl)),
            },
          });
        } else {
          toast.error(result.error ?? 'Deploy to Durango Cloud failed');
        }
        return;
      }

      const app = result.app ?? null;
      cloudDeployWatchRef.current.add(projectPath);
      recordCloudApp(projectPath, app);
      if (app && app.status !== 'deployed' && app.status !== 'failed') {
        toast.info(`Building ${cloudAppHost(app.url)}…`, {
          description: 'Durango Cloud is building your app. This usually takes a few minutes.',
        });
      }
      await refreshCloudState();
    } finally {
      setCloudBusy(false);
      setCloudDeployingDir(null);
    }
  };

  return {
    gitState,
    gitLoading,
    gitBusy,
    cloudState,
    cloudBusy,
    cloudApp,
    cloudDeployingDir,
    repositoryOperationBusy,
    refreshGitState,
    refreshCloudState,
    recordCloudApp,
    handleCheckoutBranch,
    handleCreateBranch,
    handleCommitAndPush,
    handleChangeSourceControlToOrion,
    handleAuthorizeGithubMirror,
    handleCloudPull,
    handleOpenCloudApp,
    handleCloudDeploy,
  };
}
