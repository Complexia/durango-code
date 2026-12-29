import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
// Loaded lazily with the Bots chunk so the default Threads startup graph doesn't fetch Figtree.
import '@fontsource-variable/figtree';
import '../styles/bots-workspace.css';
import { keepThemeStylesLastInHead } from './themes/ThemeLayer';
import { toast } from 'sonner';

keepThemeStylesLastInHead();
import { createFocusCooldown } from './focusCooldown';
import {
  AlertCircle,
  AlertTriangle,
  Bot,
  ChevronDown,
  ChevronRight,
  Folder,
  GripVertical,
  Inbox,
  Loader2,
  MessagesSquare,
  Plus,
  X,
} from 'lucide-react';
import { defaultDurangoBotsSettings, defaultDurangoSettings, useOrionStore, type Thread } from '../store';
import { confirmDialog } from './ConfirmDialog';
import { getThreadActivityTime } from './time';
import { ProjectBadge, ProjectMonogram } from './ProjectBadge';
import { type SidebarV2Actions } from './SidebarV2';
import { botDraftKey } from './botDrafts';
import { threadIsHere, type BotActionHandlers } from './BotReplyCards';
import { SidebarFooter, type SidebarFooterProps } from './SidebarFooter';
import { sortProjectsByLatestThreadStart } from './projectOrder';
import { useSidebarResize } from './useSidebarResize';
import { useBotsShellSlot } from './botsShellSlot';
import { AGENTS_SIDEBAR_STORAGE_KEY, SidebarModeHeader } from './SidebarModeHeader';
import { noteBotList } from './botsTabBadge';
import {
  botIsWorking,
  hasAvailableLocalHarness,
  isBotsCloudOnly,
  resolveThreadStarter,
  type BotModelChoice,
  type DesktopBot,
  type ThreadStarter,
} from './bots';
import { patchBotSettings } from './bots/botApiClient';
import {
  formatBotProviderLabel,
  formatCooldownRemaining,
  getActiveCooldowns,
  summarizeQuotaAlerts,
  useBotWorkerState,
} from './bots/botLiveStore';
import { applyOptimisticBotOrder, reorderList, sortProjectBots, sortProjectGroups } from './botOrder';
import {
  computeDropIndicatorOffset,
  computeItemDisplacement,
  handleReorderKeyDown,
  useSidebarDragReorder,
} from './useSidebarDragReorder';
import { type UserActionHandlers } from './BotNeedsYou';
import {
  allBotCards,
  botSentAnswers,
  threadCardsKey,
  withNeedsYouNow,
} from './botThreadRequests';
import {
  buildCommandCenterProjects,
  buildSweepQueue,
  computeBotWorkSummary,
  computeFleetOverview,
  computeProjectHealth,
  enrichProjectThreads,
  resolveWorkspaceOwnership,
  settleLandedThreads,
  type BotWorkSummary,
  type CommandCenterProject,
  type EnrichedThread,
  type FleetOverview,
  type ProjectWithHealth,
  type SettleLandedCandidate,
  type SweepQueue,
  type WorkspaceOwnership,
} from './commandCenter';
import { useWorkspaceStatuses, type RemoteSyncBatchResult } from './useWorkspaceStatuses';
import { ProjectsCommandCenter } from './ProjectsCommandCenter';
import { SweepView } from './SweepView';
import {
  botCacheState,
  botProjectCache,
  botThreadCache,
  botThreadEpochs,
  bumpBotThreadEpoch,
  clearBotCaches,
  isMac,
  LIST_POLL_MS,
  THIS_DEVICE,
  THREAD_VIEW_OPEN_MENUS,
  visible,
  type BotModalState,
  type NewBotProjectOption,
  type ProjectEntry,
  type SidebarDragMeta,
  type SidebarProjectGroup,
} from './bots/botCaches';
import { BotFormModal } from './bots/BotFormModal';
import { ProjectPage } from './bots/BotProjectPage';
import {
  BotDragPreview,
  BotNeedsYouLabel,
  BotRow,
  ProjectGroupDragPreview,
} from './bots/BotSidebarItems';
import { BotPane } from './bots/BotPane';

export { BotFormModal };

// The sidebar's Bots tab (once "Sidebar v3" in Settings → Experimental): the
// sidebar lists the person's Durango bots under the shared header
// (SidebarModeHeader.tsx), and the main panel is the picked bot's
// conversation. Messages are never blocked: they queue in the bot's thread and
// a reply in progress takes them in. Data comes from Durango with this app's
// sign-in (window.orion.listBots / getBotThread / sendBotMessage), polled
// while the view is open: briskly while a bot is replying, slowly otherwise.
// Signed out of Durango, the same calls reach this device's own bots
// (src/main/local-bots.js), whose replies run on this machine's Claude Code.

type WorkspaceProps = {
  sidebarFooterProps: SidebarFooterProps;
  /** The thread view's "Needs you" card handlers: a bot's chat answers its threads' cards with them. */
  userActionHandlers?: UserActionHandlers;
  /** The usual thread view (App's agents panel), shown when a thread is open here. */
  threadPanel: React.ReactNode;
  /** Starts a new thread in a project; returns its id. */
  onNewThread: (projectId: string) => string;
  /** Sidebar v2's thread actions and state: the project page lists threads with its rows. */
  threadActions: SidebarV2Actions;
  attentionThreadIds: ReadonlyMap<string, number>;
  paneThreadIds: string[];
  /** Counts for the symmetric Threads tab badge in SidebarModeHeader. */
  attentionThreadCount?: number;
  runningThreadCount?: number;
};

const EMPTY_BOTS: DesktopBot[] = [];
const EMPTY_PROJECTS_WITH_HEALTH: ProjectWithHealth[] = [];
const EMPTY_ENRICHED_ITEMS: EnrichedThread[] = [];
const EMPTY_FLEET_OVERVIEW: FleetOverview = {
  counts: { needs: 0, ready: 0, working: 0, done: 0, landedUnsettled: 0, botAsks: 0 },
  itemsByStage: { needs: [], ready: [], working: [], done: [] },
  unmirroredRequests: [],
  landedUnsettledThreads: [],
};
const EMPTY_SWEEP_QUEUE: SweepQueue = {
  totalActionable: 0,
  needsCount: 0,
  botAskCount: 0,
  readyCount: 0,
  botRequestGroups: [],
  standaloneNeedsThreads: [],
  botAsks: [],
  readyToShip: [],
  landedUnsettled: [],
};
const EMPTY_BOT_WORK_BY_ID: ReadonlyMap<string, BotWorkSummary> = new Map();
const EMPTY_WORKSPACE_OWNERSHIP: ReadonlyMap<string, WorkspaceOwnership> = new Map();

export const BotsWorkspace = React.memo(function BotsWorkspace({
  sidebarFooterProps,
  threadPanel,
  onNewThread,
  threadActions,
  attentionThreadIds,
  userActionHandlers,
  attentionThreadCount = 0,
  runningThreadCount = 0,
}: WorkspaceProps) {
  const v3 = useOrionStore((state) => state.sidebarV3Settings);
  const selectedBotId = v3?.selectedBotId ?? null;
  const view = v3?.view ?? 'bot';
  const selectedProjectId = v3?.selectedProjectId ?? null;
  const setSidebarV3Settings = useOrionStore((state) => state.setSidebarV3Settings);
  const projects = useOrionStore((state) => state.projects);
  const threads = useOrionStore((state) => state.threads);
  const { sidebarRef, resizeHandle } = useSidebarResize({ storageKey: AGENTS_SIDEBAR_STORAGE_KEY, label: 'Agents sidebar' });
  const sidebarScrollRef = useRef<HTMLDivElement>(null);
  const [listedBots, setBots] = useState<DesktopBot[] | null>(() => botCacheState.list?.bots ?? null);
  // "Needs you" as it stands here now: a thread here asking makes its bot
  // stand out before Durango's next list (and signed out, where only this
  // computer knows); a card answered here clears it at once.
  const sentAnswers = useSyncExternalStore(botSentAnswers.subscribe, botSentAnswers.get);
  const cardsKey = useMemo(() => threadCardsKey(threads), [threads]);
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const bots = useMemo(
    () => withNeedsYouNow(listedBots, threadsRef.current, sentAnswers),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [listedBots, cardsKey, sentAnswers]
  );
  const [projectOrder, setProjectOrder] = useState<string[]>(() => botCacheState.list?.projectOrder ?? []);
  const [projectKeys, setProjectKeys] = useState<Record<string, string>>(() => botCacheState.list?.projectKeys ?? {});
  const [modelChoices, setModelChoices] = useState<BotModelChoice[] | null>(() => botCacheState.list?.modelChoices ?? null);
  const [modelCatalog, setModelCatalog] = useState<BotModelChoice[] | null>(() => botCacheState.list?.modelCatalog ?? null);
  const [claudeAvailable, setClaudeAvailable] = useState<boolean>(() => botCacheState.list?.claudeAvailable ?? true);
  const [localHarnessAvailable, setLocalHarnessAvailable] = useState<boolean>(
    () => botCacheState.list?.localHarnessAvailable ?? botCacheState.list?.claudeAvailable ?? true
  );
  const workerState = useBotWorkerState();
  const [listError, setListError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reorderAnnouncement, setReorderAnnouncement] = useState('');
  const [botModal, setBotModal] = useState<BotModalState | null>(null);
  const closeBotModal = useCallback(() => setBotModal(null), []);
  const [clearedEpochs, setClearedEpochs] = useState<Record<string, number>>({});
  // Incremented on every optimistic order edit so in-flight background polls
  // never overwrite a freshly dropped order with stale server data.
  const listEpochRef = useRef(0);
  const inFlightReordersRef = useRef(0);
  const reorderQueueRef = useRef<Promise<void>>(Promise.resolve());
  const projectOrderRef = useRef(projectOrder);
  projectOrderRef.current = projectOrder;
  const {
    activeDrag,
    overlayElRef,
    registerItem,
    startPointerDrag,
    shouldSuppressClick,
  } = useSidebarDragReorder<SidebarDragMeta>(sidebarScrollRef);
  const activeDragRef = useRef(activeDrag);
  activeDragRef.current = activeDrag;
  const collapsedBotProjects = v3?.collapsedBotProjects ?? [];
  const collapsedSet = useMemo(() => new Set(collapsedBotProjects), [collapsedBotProjects]);
  const toggleProjectGroup = useCallback(
    (groupKey: string) => {
      const current = useOrionStore.getState().sidebarV3Settings?.collapsedBotProjects ?? [];
      const next = current.includes(groupKey) ? current.filter((key) => key !== groupKey) : [...current, groupKey];
      setSidebarV3Settings({ collapsedBotProjects: next });
    },
    [setSidebarV3Settings]
  );
  const expandProjectGroup = useCallback(
    (groupKey: string) => {
      const current = useOrionStore.getState().sidebarV3Settings?.collapsedBotProjects ?? [];
      if (!current.includes(groupKey)) return;
      setSidebarV3Settings({ collapsedBotProjects: current.filter((key) => key !== groupKey) });
    },
    [setSidebarV3Settings]
  );
  const [allowed, setAllowed] = useState(() => botCacheState.list?.allowed ?? true);
  // Answers sent from a bot chat here are checked against every listed bot's
  // cards (whichever bot is open): forgotten once taken, failed or re-opened.
  useEffect(() => {
    botSentAnswers.reconcile(allBotCards(listedBots, threadsRef.current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listedBots, cardsKey, sentAnswers]);
  // The Bots tab's badge reads "Needs you" as the sidebar shows it.
  useEffect(() => {
    if (allowed && bots) noteBotList(bots);
  }, [allowed, bots]);
  const [mode, setMode] = useState<'local' | 'durango' | null>(() => botCacheState.list?.mode ?? null);
  // Signed in with Claude Code here, but bot replies on this machine are
  // turned off (Settings → Durango): they run in Durango's cloud instead.
  const [cloudOnly, setCloudOnly] = useState(() => botCacheState.list?.cloudOnly ?? false);
  // Whose bots are shown: views below remount when it changes, so nothing of
  // another account stays on screen.
  const [account, setAccount] = useState<string | null>(() => botCacheState.list?.account ?? null);
  const setDurangoSettings = useOrionStore((state) => state.setDurangoSettings);
  const answerHere = () => {
    const current = useOrionStore.getState().durangoSettings ?? defaultDurangoSettings;
    setDurangoSettings({ bots: { ...defaultDurangoBotsSettings, ...current.bots, enabled: true } });
    setCloudOnly(false);
  };

  const loadBots = useCallback(async () => {
    const requestEpoch = listEpochRef.current;
    const [result, modeResult] = await Promise.all([window.orion?.listBots?.(), window.orion?.getBotsMode?.().catch(() => null)]);
    const nextMode = modeResult ? modeResult.mode : botCacheState.list?.mode ?? null;
    const nextLocalHarnessAvailable = modeResult
      ? hasAvailableLocalHarness(modeResult)
      : botCacheState.list?.localHarnessAvailable ?? botCacheState.list?.claudeAvailable ?? true;
    const nextCloudOnly = modeResult
      ? isBotsCloudOnly(modeResult)
      : botCacheState.list?.cloudOnly ?? false;
    const nextClaudeAvailable = modeResult ? modeResult.claudeAvailable : botCacheState.list?.claudeAvailable ?? true;
    if (modeResult) {
      setMode(nextMode);
      setCloudOnly(nextCloudOnly);
      setClaudeAvailable(nextClaudeAvailable);
      setLocalHarnessAvailable(nextLocalHarnessAvailable);
    }
    if (!result) return;
    if (!result.ok) {
      if (result.code === 'account_changed') return;
      noteBotList(null);
      // Signed out: nothing cached may show.
      if (result.code === 'not_signed_in') {
        clearBotCaches();
        setBots(null);
        setProjectOrder([]);
        setAccount(null);
      }
      setListError(result.code === 'not_signed_in' ? 'Sign in to Durango (Settings → Durango) to see your bots.' : result.error ?? 'Couldn’t load your bots.');
      return;
    }
    // Another account (or signed in or out) since the cache was made: the old
    // account's bots, threads and libraries go.
    const nextAccount = result.account ?? null;
    const accountSwitched = Boolean(botCacheState.list && (botCacheState.list.mode !== nextMode || botCacheState.list.account !== nextAccount));
    if (accountSwitched) clearBotCaches();
    // Ignore stale poll responses that began before an optimistic reorder or while dragging (unless the account changed).
    if (!accountSwitched && (activeDragRef.current || listEpochRef.current !== requestEpoch || inFlightReordersRef.current > 0)) {
      return;
    }
    const nextBots = result.bots ?? [];
    const nextProjectOrder = Array.isArray(result.projectOrder) ? result.projectOrder : [];
    setAccount(nextAccount);
    setListError(null);
    setAllowed(result.allowed !== false);
    setBots(nextBots);
    setProjectOrder(nextProjectOrder);
    noteBotList(result.allowed === false ? null : nextBots);
    setProjectKeys(result.projectKeys ?? {});
    setModelChoices(result.modelChoices ?? null);
    setModelCatalog(result.modelCatalog ?? result.modelChoices ?? null);
    botCacheState.list = {
      account: nextAccount,
      bots: nextBots,
      projectOrder: nextProjectOrder,
      projectKeys: result.projectKeys ?? {},
      allowed: result.allowed !== false,
      mode: nextMode,
      cloudOnly: nextCloudOnly,
      claudeAvailable: nextClaudeAvailable,
      localHarnessAvailable: nextLocalHarnessAvailable,
      availableProviders: modeResult?.availableProviders ?? botCacheState.list?.availableProviders,
      modelChoices: result.modelChoices ?? null,
      modelCatalog: result.modelCatalog ?? result.modelChoices ?? null,
    };
  }, []);

  useEffect(() => {
    const focusCooldown = createFocusCooldown();
    const refresh = () => {
      focusCooldown.mark();
      void loadBots();
    };
    refresh();
    const timer = window.setInterval(() => {
      if (visible()) refresh();
    }, LIST_POLL_MS);
    const onResume = () => {
      if (!visible()) return;
      focusCooldown.trigger(() => {
        if (visible()) void loadBots();
      });
    };
    window.addEventListener('focus', onResume);
    document.addEventListener('visibilitychange', onResume);
    return () => {
      focusCooldown.cancel();
      window.clearInterval(timer);
      window.removeEventListener('focus', onResume);
      document.removeEventListener('visibilitychange', onResume);
    };
  }, [loadBots]);

  // Open the primary bot (or the first) when nothing is picked yet. A picked
  // bot missing from a list fetched before it was created stays picked.
  useEffect(() => {
    if (!bots?.length || view !== 'bot' || selectedBotId) return;
    setSidebarV3Settings({ selectedBotId: bots[0].id, view: 'bot' });
  }, [bots, selectedBotId, setSidebarV3Settings, view]);

  // Primary bot(s) stay pinned at the top; projectless (standalone) bots sit
  // directly below them; project bots are grouped into expandable menus by project.
  const { primaryBots, standaloneBots, sidebarProjectGroups } = useMemo(() => {
    const list = bots ?? [];
    const primary = list.filter((bot) => bot.role === 'primary');
    const rest = list.filter((bot) => bot.role !== 'primary');

    // Map projectKey -> local store project (when open on this machine).
    const localByKey = new Map<string, { id: string; name: string; path: string }>();
    for (const project of projects) {
      const key = projectKeys[project.id];
      if (key && !localByKey.has(key)) localByKey.set(key, project);
    }

    const byProject = new Map<string, SidebarProjectGroup>();
    const standalone: DesktopBot[] = [];
    for (const bot of rest) {
      if (bot.project?.key) {
        const key = bot.project.key;
        const local = localByKey.get(key) ?? null;
        let group = byProject.get(key);
        if (!group) {
          group = {
            groupKey: key,
            name: local?.name ?? bot.project.name,
            projectId: local?.id ?? null,
            path: local?.path ?? null,
            repoId: bot.project.repoId ?? null,
            bots: [],
            latestActivityAt: 0,
            earliestCreatedAt: Number.MAX_SAFE_INTEGER,
          };
          byProject.set(key, group);
        }
        group.bots.push(bot);
        if (bot.lastActivityAt > group.latestActivityAt) group.latestActivityAt = bot.lastActivityAt;
        if (typeof bot.createdAt === 'number' && bot.createdAt < group.earliestCreatedAt) {
          group.earliestCreatedAt = bot.createdAt;
        }
      } else {
        standalone.push(bot);
      }
    }

    standalone.sort((a, b) => b.lastActivityAt - a.lastActivityAt);

    const groups = sortProjectGroups(
      [...byProject.values()].map((group) => ({ ...group, bots: sortProjectBots(group.bots) })),
      projectOrder
    );

    return { primaryBots: primary, standaloneBots: standalone, sidebarProjectGroups: groups };
  }, [bots, projectKeys, projectOrder, projects]);

  const botRadarOpen = v3?.botRadarOpen ?? false;
  const expandedBotThreadIds = v3?.expandedBotThreadIds ?? [];
  const expandedBotThreadsSet = useMemo(() => new Set(expandedBotThreadIds), [expandedBotThreadIds]);
  // Heavy command-center enrichment (transcript scans, workspace statuses,
  // fleet/sweep queues) only runs while a view that renders it is visible.
  // Elapsed working durations tick inside leaf EnrichedThreadPreview nodes.
  const commandCenterVisible =
    view === 'projects' ||
    view === 'project' ||
    view === 'sweep' ||
    (view === 'bot' && botRadarOpen) ||
    expandedBotThreadIds.length > 0;

  // Local workspace status polling (async non-blocking batch reader, zero subprocess spawns).
  const {
    statuses: workspaceStatuses,
    staleError: workspaceStatusError,
    refresh: refreshWorkspaces,
    refreshRemoteMany: refreshRemoteChanges,
  } = useWorkspaceStatuses(threads, commandCenterVisible);

  const handleRefreshWorkspaces = useCallback(() => {
    void refreshWorkspaces();
  }, [refreshWorkspaces]);

  // Local project path by Durango project key, so project bots use their project's icon.
  const projectPathByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) {
      const key = projectKeys[project.id];
      if (key && project.path) map.set(key, project.path);
    }
    return map;
  }, [projects, projectKeys]);
  const projectPathOfBot = useCallback(
    (bot: Pick<DesktopBot, 'project'> | null | undefined) =>
      bot?.project?.key ? projectPathByKey.get(bot.project.key) ?? null : null,
    [projectPathByKey]
  );
  const projectBotCountsByKey = useMemo(() => {
    const counts = new Map<string, number>();
    for (const candidate of bots ?? []) {
      const key = candidate.project?.key;
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [bots]);
  const soleProjectPathOfBot = useCallback(
    (bot: Pick<DesktopBot, 'project'> | null | undefined) => {
      const key = bot?.project?.key;
      if (!key || projectBotCountsByKey.get(key) !== 1) return null;
      return projectPathByKey.get(key) ?? null;
    },
    [projectBotCountsByKey, projectPathByKey]
  );

  // Projects (local + remote-only with mirrored threads & remote bot requests attached).
  const projectEntries = useMemo<CommandCenterProject[]>(
    () =>
      buildCommandCenterProjects({
        projects,
        threads,
        bots: bots ?? [],
        projectKeys,
        sentAnswers,
      }),
    [bots, projectKeys, projects, sentAnswers, threads]
  );

  const workspaceOwnership = useMemo<ReadonlyMap<string, WorkspaceOwnership>>(
    () => (commandCenterVisible ? resolveWorkspaceOwnership(threads) : EMPTY_WORKSPACE_OWNERSHIP),
    [commandCenterVisible, threads]
  );

  const projectsWithHealth = useMemo<ProjectWithHealth[]>(() => {
    if (!commandCenterVisible) return EMPTY_PROJECTS_WITH_HEALTH;
    const transcripts = useOrionStore.getState().transcripts;
    const now = Date.now();
    const list = bots ?? [];
    return projectEntries.map((project) => {
      const enrichedThreads = enrichProjectThreads({
        project,
        allThreads: threads,
        allBots: list,
        attentionThreadIds,
        workspaceStatuses,
        workspaceOwnership,
        transcripts,
        sentAnswers,
        now,
      });
      return {
        project,
        enrichedThreads,
        health: computeProjectHealth(project, enrichedThreads),
      };
    });
  }, [attentionThreadIds, bots, commandCenterVisible, projectEntries, sentAnswers, threads, workspaceOwnership, workspaceStatuses]);

  const allEnrichedItems = useMemo<EnrichedThread[]>(
    () => (commandCenterVisible ? projectsWithHealth.flatMap((entry) => entry.enrichedThreads) : EMPTY_ENRICHED_ITEMS),
    [commandCenterVisible, projectsWithHealth]
  );

  const fleetOverview = useMemo<FleetOverview>(
    () => (commandCenterVisible ? computeFleetOverview(projectsWithHealth, bots ?? []) : EMPTY_FLEET_OVERVIEW),
    [bots, commandCenterVisible, projectsWithHealth]
  );

  const sweepQueue = useMemo(
    () =>
      commandCenterVisible
        ? buildSweepQueue({
            bots: bots ?? [],
            threads,
            fleet: fleetOverview,
            projectPathByKey,
            sentAnswers,
          })
        : EMPTY_SWEEP_QUEUE,
    [bots, commandCenterVisible, fleetOverview, projectPathByKey, sentAnswers, threads]
  );

  const botWorkById = useMemo(() => {
    if (!commandCenterVisible) return EMPTY_BOT_WORK_BY_ID;
    const map = new Map<string, BotWorkSummary>();
    for (const bot of bots ?? []) {
      map.set(bot.id, computeBotWorkSummary({ bot, allItems: allEnrichedItems, scope: 'bot' }));
    }
    return map;
  }, [allEnrichedItems, bots, commandCenterVisible]);

  // Lightweight fallback counts from thread shells only (no transcript/workspace
  // reads) so sidebar expand chevrons, running dots, and the Inbox badge still
  // stay live while heavy command-center enrichment is gated off.
  const quickSidebarStats = useMemo(() => {
    const botHasThreads = new Set<string>();
    const botRunningCounts = new Map<string, number>();
    const botIdByName = new Map<string, string>();
    for (const bot of bots ?? []) {
      botIdByName.set(bot.name.trim().toLowerCase(), bot.id);
    }
    for (const thread of threads) {
      if (thread.parentThreadId || thread.settledAt || thread.snoozedAt) continue;
      const botId =
        thread.startedByBotId ??
        (thread.startedByBot ? botIdByName.get(thread.startedByBot.trim().toLowerCase()) : undefined);
      if (!botId) continue;
      const running = thread.status === 'running';
      const active =
        running ||
        thread.status === 'error' ||
        attentionThreadIds.has(thread.id) ||
        Boolean(thread.finishedUnseenAt) ||
        Boolean(
          thread.lastKnownChange &&
            (thread.lastKnownChange.status === 'open' || thread.lastKnownChange.status === 'queued')
        );
      if (active) botHasThreads.add(botId);
      if (running) botRunningCounts.set(botId, (botRunningCounts.get(botId) ?? 0) + 1);
    }
    let needsCount = 0;
    for (const bot of bots ?? []) {
      if (bot.needsYou) needsCount += 1;
    }
    return { botHasThreads, botRunningCounts, needsCount };
  }, [attentionThreadIds, bots, threads]);

  const sidebarInboxCount = commandCenterVisible ? sweepQueue.totalActionable : quickSidebarStats.needsCount;

  // Centralized live-revalidated bulk "Settle landed" handler used by Projects, Project, and Sweep.
  const handleSettleLanded = useCallback(
    (candidates: SettleLandedCandidate[]) => {
      const { settledIds, skippedIds } = settleLandedThreads({
        candidates,
        getLiveThreads: () => useOrionStore.getState().threads,
        attentionThreadIds,
        workspaceStatuses,
        settleThread: threadActions.settleThread,
      });
      if (settledIds.length === 0) {
        toast.message(
          skippedIds.length > 0
            ? 'No landed threads were settled — they are now running, waiting on you, or hold a newer change.'
            : 'No landed threads to settle.'
        );
        return;
      }
      const plural = settledIds.length === 1 ? '' : 's';
      if (skippedIds.length > 0) {
        toast.success(`Settled ${settledIds.length} landed thread${plural}`, {
          description: `${skippedIds.length} skipped because they became active, needed attention, or changed.`,
        });
      } else {
        toast.success(`Settled ${settledIds.length} landed thread${plural}`);
      }
    },
    [attentionThreadIds, threadActions.settleThread, workspaceStatuses]
  );

  // Every project selectable in the New Bot modal (local projects + remote projects with bots).
  const newBotProjectOptions = useMemo<NewBotProjectOption[]>(
    () =>
      projectEntries
        .filter((entry) => !entry.isUnassigned && !entry.id.startsWith('bot:') && (!entry.id.startsWith('project:') || Boolean(entry.key)))
        .map((entry) => ({
          projectId: !entry.id.startsWith('project:') ? entry.id : null,
          key: entry.key,
          name: entry.name,
          path: entry.path,
          repoId: entry.repoId,
          existingNames: entry.bots.map((item) => item.name),
        })),
    [projectEntries]
  );

  const openBot = useCallback((botId: string) => setSidebarV3Settings({ selectedBotId: botId, view: 'bot' }), [setSidebarV3Settings]);
  const openSweep = useCallback(() => setSidebarV3Settings({ view: 'sweep' }), [setSidebarV3Settings]);
  const projectViewMode = v3?.projectViewMode ?? 'list';
  const setProjectViewMode = useCallback(
    (mode: 'list' | 'board') => setSidebarV3Settings({ projectViewMode: mode }),
    [setSidebarV3Settings]
  );
  const toggleBotRadar = useCallback(
    () => setSidebarV3Settings({ botRadarOpen: !(useOrionStore.getState().sidebarV3Settings?.botRadarOpen ?? false) }),
    [setSidebarV3Settings]
  );
  const toggleBotThreads = useCallback(
    (botId: string) => {
      const current = useOrionStore.getState().sidebarV3Settings?.expandedBotThreadIds ?? [];
      const next = current.includes(botId) ? current.filter((id) => id !== botId) : [...current, botId];
      setSidebarV3Settings({ expandedBotThreadIds: next });
    },
    [setSidebarV3Settings]
  );

  // A thread opened from Projects, a Project page, or Sweep shows in the usual
  // thread view. Esc returns to where it came from when no menu/dialog is open.
  const threadFromProjectId = v3?.threadFromProjectId ?? null;
  const threadFromView = v3?.threadFromView ?? (threadFromProjectId ? 'project' : null);
  const openProjectThread = useCallback(
    (threadId: string) => {
      threadActions.selectThread(threadId);
      setSidebarV3Settings({ view: 'thread', threadFromProjectId: selectedProjectId, threadFromView: 'project' });
    },
    [selectedProjectId, setSidebarV3Settings, threadActions]
  );
  const openProjectThreadIfHere = useCallback(
    (threadId: string) => {
      if (!threadIsHere(threadId)) return false;
      openProjectThread(threadId);
      return true;
    },
    [openProjectThread]
  );
  const openCommandCenterThread = useCallback(
    (threadId: string) => {
      threadActions.selectThread(threadId);
      setSidebarV3Settings({ view: 'thread', threadFromProjectId: null, threadFromView: 'projects' });
    },
    [setSidebarV3Settings, threadActions]
  );
  const openSweepThread = useCallback(
    (threadId: string) => {
      threadActions.selectThread(threadId);
      setSidebarV3Settings({ view: 'thread', threadFromProjectId: null, threadFromView: 'sweep' });
    },
    [setSidebarV3Settings, threadActions]
  );
  const openSweepThreadIfHere = useCallback(
    (threadId: string) => {
      if (!threadIsHere(threadId)) return false;
      openSweepThread(threadId);
      return true;
    },
    [openSweepThread]
  );
  // A bot reply's Open thread button: the thread in the usual thread view.
  const openBotThread = useCallback(
    (threadId: string) => {
      if (!threadIsHere(threadId)) return false;
      threadActions.selectThread(threadId);
      setSidebarV3Settings({ view: 'thread', threadFromProjectId: null, threadFromView: null });
      return true;
    },
    [setSidebarV3Settings, threadActions]
  );
  const newProjectThread = useCallback(
    (projectId: string) => {
      onNewThread(projectId);
      setSidebarV3Settings({ view: 'thread', threadFromProjectId: projectId, threadFromView: 'project' });
    },
    [onNewThread, setSidebarV3Settings]
  );
  useEffect(() => {
    if (view !== 'thread' || !threadFromView) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector(THREAD_VIEW_OPEN_MENUS)) return;
      if (threadFromView === 'project' && threadFromProjectId) {
        setSidebarV3Settings({ view: 'project', selectedProjectId: threadFromProjectId, threadFromProjectId: null, threadFromView: null });
      } else if (threadFromView === 'projects') {
        setSidebarV3Settings({ view: 'projects', threadFromProjectId: null, threadFromView: null });
      } else if (threadFromView === 'sweep') {
        setSidebarV3Settings({ view: 'sweep', threadFromProjectId: null, threadFromView: null });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [view, threadFromProjectId, threadFromView, setSidebarV3Settings]);
  const openProjects = useCallback(() => setSidebarV3Settings({ view: 'projects' }), [setSidebarV3Settings]);
  const openProject = useCallback(
    (projectId: string) => setSidebarV3Settings({ view: 'project', selectedProjectId: projectId }),
    [setSidebarV3Settings]
  );
  const projectEntriesRef = useRef(projectEntries);
  projectEntriesRef.current = projectEntries;
  // From a project bot's header: its project's page.
  const openProjectOfBot = useCallback(
    (bot: DesktopBot) => {
      const entry = projectEntriesRef.current.find(
        (candidate) => (bot.project?.key && candidate.key === bot.project.key) || candidate.bots.some((item) => item.id === bot.id)
      );
      openProject(entry?.id ?? (bot.project ? `project:${bot.project.key}` : `bot:${bot.id}`));
    },
    [openProject]
  );
  const botAdded = useCallback(
    (bot: DesktopBot) => {
      setBots((current) => {
        if (!current) return [bot];
        if (current.some((item) => item.id === bot.id)) return current;
        const next = [...current, bot];
        if (botCacheState.list) botCacheState.list = { ...botCacheState.list, bots: next };
        noteBotList(next);
        return next;
      });
      if (bot.project?.key) expandProjectGroup(bot.project.key);
      void loadBots();
    },
    [expandProjectGroup, loadBots]
  );
  const updateBotAsked = useCallback((targetBotId: string, asked: boolean) => {
    setBots((current) => {
      if (!current) return current;
      let changed = false;
      const next = current.map((item) => {
        if (item.id !== targetBotId) return item;
        const hasPendingRequest = Boolean(item.requests?.some((req) => req.status !== 'answering'));
        const nextNeedsYou = asked || hasPendingRequest;
        if (item.asked === asked && item.needsYou === nextNeedsYou) return item;
        changed = true;
        return { ...item, asked, needsYou: nextNeedsYou };
      });
      if (!changed) return current;
      if (botCacheState.list) botCacheState.list = { ...botCacheState.list, bots: next };
      return next;
    });
  }, []);

  const botsRef = useRef(bots);
  botsRef.current = bots;

  const botUpdated = useCallback(
    (updated: DesktopBot) => {
      const current = botsRef.current;
      if (current) {
        const next = current.map((item) => (item.id === updated.id ? updated : item));
        if (botCacheState.list) botCacheState.list = { ...botCacheState.list, bots: next };
        noteBotList(next);
        setBots(next);
      }
      const cached = botThreadCache.get(updated.id);
      if (cached) botThreadCache.set(updated.id, { ...cached, bot: { ...cached.bot, ...updated } });
      void loadBots();
    },
    [loadBots]
  );

  const handleTogglePauseBot = useCallback(
    async (bot: DesktopBot) => {
      const nextPaused = !bot.paused;
      setActionError(null);
      const current = botsRef.current;
      if (current) {
        const next = current.map((item) => (item.id === bot.id ? { ...item, paused: nextPaused } : item));
        if (botCacheState.list) botCacheState.list = { ...botCacheState.list, bots: next };
        noteBotList(next);
        setBots(next);
      }
      const cached = botThreadCache.get(bot.id);
      if (cached) botThreadCache.set(bot.id, { ...cached, bot: { ...cached.bot, paused: nextPaused } });
      const res = await patchBotSettings(bot.id, { paused: nextPaused });
      if (!res.ok) {
        if (res.unavailable) {
          toast.message(
            nextPaused
              ? `${bot.name} paused locally — syncs once Durango server supports pause.`
              : `${bot.name} resumed locally — syncs once Durango server supports resume.`
          );
          return;
        }
        setActionError(res.error);
        void loadBots();
        return;
      }
      toast.success(nextPaused ? `Paused ${bot.name}` : `Resumed ${bot.name}`);
      void loadBots();
    },
    [loadBots]
  );

  const handleMakePrimaryBot = useCallback(
    async (bot: DesktopBot) => {
      const projectKey = bot.project?.key;
      if (!projectKey || bot.projectPrimary) return;
      setActionError(null);
      const current = botsRef.current;
      if (current) {
        const next = current.map((item) => {
          if (item.project?.key !== projectKey) return item;
          const updated = { ...item, projectPrimary: item.id === bot.id };
          const cached = botThreadCache.get(item.id);
          if (cached) botThreadCache.set(item.id, { ...cached, bot: { ...cached.bot, projectPrimary: updated.projectPrimary } });
          return updated;
        });
        if (botCacheState.list) botCacheState.list = { ...botCacheState.list, bots: next };
        noteBotList(next);
        setBots(next);
      }
      const result = await window.orion?.setBotProjectPrimary?.({ botId: bot.id });
      if (!result?.ok) {
        setActionError(result?.error ?? 'Couldn’t make bot primary.');
        void loadBots();
        return;
      }
      void loadBots();
    },
    [loadBots]
  );

  const handleClearBot = useCallback(
    async (bot: DesktopBot) => {
      const confirmed = await confirmDialog({
        title: `Clear conversation with ${bot.name}?`,
        description: 'This removes all past conversation with this bot.',
        confirmLabel: 'Clear',
        tone: 'danger',
      });
      if (!confirmed) return;
      setActionError(null);
      const result = await window.orion?.clearBot?.({ botId: bot.id });
      if (!result?.ok) {
        setActionError(result?.error ?? 'Couldn’t clear conversation.');
        return;
      }
      const clearedBot: DesktopBot = result.bot ?? {
        ...bot,
        status: 'idle',
        replies: [],
        lastPreview: null,
        unread: 0,
        needsYou: false,
      };
      bumpBotThreadEpoch(bot.id);
      botThreadCache.set(bot.id, { bot: clearedBot, messages: [], live: [], hasMore: false });
      const current = botsRef.current;
      if (current) {
        const next = current.map((item) => (item.id === bot.id ? clearedBot : item));
        if (botCacheState.list) botCacheState.list = { ...botCacheState.list, bots: next };
        noteBotList(next);
        setBots(next);
      }
      setClearedEpochs((epochs) => ({ ...epochs, [bot.id]: (epochs[bot.id] ?? 0) + 1 }));
      void loadBots();
    },
    [loadBots]
  );

  const handleDeleteBot = useCallback(
    async (bot: DesktopBot) => {
      if (bot.role === 'primary') return;
      const confirmed = await confirmDialog({
        title: `Delete ${bot.name}?`,
        description: 'This removes the bot and its conversation.',
        confirmLabel: 'Delete',
        tone: 'danger',
      });
      if (!confirmed) return;
      setActionError(null);
      const result = await window.orion?.deleteBot?.({ botId: bot.id });
      if (!result?.ok) {
        setActionError(result?.error ?? 'Couldn’t delete bot.');
        return;
      }
      botThreadCache.delete(bot.id);
      botThreadEpochs.delete(bot.id);
      botProjectCache.delete(bot.id);
      useOrionStore.getState().setBotDraft(botDraftKey(bot.id), { text: '', files: [] });
      setBotModal((current) => (current?.mode === 'edit' && current.bot.id === bot.id ? null : current));
      const current = botsRef.current ?? [];
      let next = current.filter((item) => item.id !== bot.id);
      if (bot.project?.key && bot.projectPrimary) {
        const siblings = next.filter((item) => item.project?.key === bot.project?.key);
        if (siblings.length > 0 && !siblings.some((item) => item.projectPrimary)) {
          const oldest = [...siblings].sort(
            (a, b) => (a.createdAt ?? Number.MAX_SAFE_INTEGER) - (b.createdAt ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id)
          )[0];
          if (oldest) {
            next = next.map((item) => (item.id === oldest.id ? { ...item, projectPrimary: true } : item));
            const cached = botThreadCache.get(oldest.id);
            if (cached) botThreadCache.set(oldest.id, { ...cached, bot: { ...cached.bot, projectPrimary: true } });
          }
        }
      }
      const fallbackId = next.find((item) => item.role === 'primary')?.id ?? next[0]?.id ?? null;
      if (botCacheState.list) botCacheState.list = { ...botCacheState.list, bots: next };
      noteBotList(next);
      if (botsRef.current) setBots(next);
      if (selectedBotId === bot.id) {
        setSidebarV3Settings({ selectedBotId: fallbackId });
      }
      if (view === 'project' && (selectedProjectId === `bot:${bot.id}` || (bot.project?.key && selectedProjectId === `project:${bot.project.key}` && !next.some((item) => item.project?.key === bot.project?.key)))) {
        setSidebarV3Settings({ view: 'projects', selectedProjectId: null });
      }
      void loadBots();
    },
    [loadBots, selectedBotId, selectedProjectId, setSidebarV3Settings, view]
  );

  const persistReorder = useCallback(
    (payload: { projectOrder?: string[]; projectKey?: string; botIds?: string[] }) => {
      listEpochRef.current += 1;
      inFlightReordersRef.current += 1;
      reorderQueueRef.current = reorderQueueRef.current
        .catch(() => {})
        .then(async () => {
          try {
            const result = await window.orion?.reorderBots?.(payload);
            if (!result?.ok) {
              setActionError(result?.error ?? 'Couldn’t save sidebar order.');
              inFlightReordersRef.current = Math.max(0, inFlightReordersRef.current - 1);
              if (inFlightReordersRef.current === 0) void loadBots();
              return;
            }
            if (Array.isArray(result.projectOrder) && payload.projectOrder) {
              if (botCacheState.list) botCacheState.list = { ...botCacheState.list, projectOrder: result.projectOrder };
            }
            inFlightReordersRef.current = Math.max(0, inFlightReordersRef.current - 1);
          } catch {
            setActionError('Couldn’t save sidebar order.');
            inFlightReordersRef.current = Math.max(0, inFlightReordersRef.current - 1);
            if (inFlightReordersRef.current === 0) void loadBots();
          }
        });
    },
    [loadBots]
  );

  const handleReorderProjectGroups = useCallback(
    (fromIndex: number, toIndex: number, { preserveFocusKey }: { preserveFocusKey?: string } = {}) => {
      if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= sidebarProjectGroups.length || toIndex >= sidebarProjectGroups.length) {
        return;
      }
      const currentKeys = sidebarProjectGroups.map((group) => group.groupKey);
      const movedGroup = sidebarProjectGroups[fromIndex];
      const nextOrder = reorderList(currentKeys, fromIndex, toIndex);
      setActionError(null);
      setProjectOrder(nextOrder);
      if (botCacheState.list) botCacheState.list = { ...botCacheState.list, projectOrder: nextOrder };
      setReorderAnnouncement(`Moved ${movedGroup.name} to position ${toIndex + 1} of ${sidebarProjectGroups.length}.`);
      persistReorder({ projectOrder: nextOrder });
      if (preserveFocusKey) {
        window.requestAnimationFrame(() => {
          const el = sidebarScrollRef.current?.querySelector<HTMLElement>(`[data-project-header-key="${CSS.escape(preserveFocusKey)}"]`);
          el?.focus();
        });
      }
    },
    [persistReorder, sidebarProjectGroups]
  );

  const handleReorderProjectBots = useCallback(
    (projectKey: string, fromIndex: number, toIndex: number, { preserveFocusBotId }: { preserveFocusBotId?: string } = {}) => {
      const group = sidebarProjectGroups.find((candidate) => candidate.groupKey === projectKey);
      if (!group || fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= group.bots.length || toIndex >= group.bots.length) {
        return;
      }
      const movedBot = group.bots[fromIndex];
      const nextBotIds = reorderList(
        group.bots.map((bot) => bot.id),
        fromIndex,
        toIndex
      );
      const current = botsRef.current ?? [];
      const nextBots = applyOptimisticBotOrder(current, projectKey, nextBotIds);
      setActionError(null);
      setBots(nextBots);
      if (botCacheState.list) botCacheState.list = { ...botCacheState.list, bots: nextBots };
      noteBotList(nextBots);
      setReorderAnnouncement(`Moved ${movedBot.name} to position ${toIndex + 1} of ${group.bots.length} in ${group.name}.`);
      persistReorder({ projectKey, botIds: nextBotIds });
      if (preserveFocusBotId) {
        window.requestAnimationFrame(() => {
          const el = sidebarScrollRef.current?.querySelector<HTMLElement>(`[data-bot-row-id="${CSS.escape(preserveFocusBotId)}"]`);
          el?.focus();
        });
      }
    },
    [persistReorder, sidebarProjectGroups]
  );

  const sidebarProjectGroupsRef = useRef(sidebarProjectGroups);
  sidebarProjectGroupsRef.current = sidebarProjectGroups;
  const handleReorderProjectBotsRef = useRef(handleReorderProjectBots);
  handleReorderProjectBotsRef.current = handleReorderProjectBots;

  const handleBotRowClick = useCallback(
    (botId: string) => {
      if (shouldSuppressClick()) return;
      openBot(botId);
    },
    [openBot, shouldSuppressClick]
  );
  const handleEditBot = useCallback(
    (bot: DesktopBot, projectPath: string | null, isSoleProjectBot: boolean) => {
      setBotModal({ mode: 'edit', bot, projectPath, isSoleProjectBot });
    },
    []
  );
  const handleStartBotDrag = useCallback(
    (event: React.PointerEvent<HTMLDivElement>, bot: DesktopBot, groupKey: string, botProjectPath: string | null) => {
      const group = sidebarProjectGroupsRef.current.find((candidate) => candidate.groupKey === groupKey);
      if (!group || group.bots.length <= 1) return;
      startPointerDrag(event, {
        scope: `bots:${groupKey}`,
        id: bot.id,
        orderedIds: group.bots.map((item) => item.id),
        meta: { kind: 'bot', bot, projectKey: groupKey, projectPath: botProjectPath },
        disabled: false,
        onCommit: (from, to) => handleReorderProjectBotsRef.current(groupKey, from, to),
      });
    },
    [startPointerDrag]
  );
  const handleReorderBotKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>, bot: DesktopBot, groupKey: string, botIndex: number, groupLength: number) => {
      handleReorderKeyDown(event, botIndex, groupLength, (from, to) =>
        handleReorderProjectBotsRef.current(groupKey, from, to, { preserveFocusBotId: bot.id })
      );
    },
    []
  );

  const reorderShortcutHint = isMac ? 'Option+Up/Down' : 'Alt+Up/Down';
  const isProjectDragging = activeDrag?.scope === 'projects';
  const projectDropIndicatorY =
    isProjectDragging && activeDrag ? computeDropIndicatorOffset(activeDrag.items, activeDrag.fromIndex, activeDrag.toIndex) : null;
  const projectGroupKeys = useMemo(() => sidebarProjectGroups.map((group) => group.groupKey), [sidebarProjectGroups]);

  const selectedBot = useMemo(() => (selectedBotId ? bots?.find((bot) => bot.id === selectedBotId) ?? null : null), [bots, selectedBotId]);
  const primaryBotId = primaryBots[0]?.id ?? null;
  const ready = !listError && allowed && bots !== null;
  const selectedEntryWithHealth =
    view === 'project' ? projectsWithHealth.find((entry) => entry.project.id === selectedProjectId) ?? null : null;
  return (
    <>
      <div className="sidebar agents-sidebar bots-font" ref={sidebarRef}>
        {/* Projects and the Threads | Bots switch: the same header as the Threads tab's. */}
        <SidebarModeHeader
          attentionThreadCount={attentionThreadCount}
          runningThreadCount={runningThreadCount}
        />
        <div className="h-2 shrink-0" aria-hidden />
        {mode === 'local' && (
          <div className="px-3.5 pb-2 text-[11px] leading-snug text-neutral-500">
            On {THIS_DEVICE} · sign in to Durango to sync
          </div>
        )}
        {cloudOnly && (
          <div className="mx-2.5 mb-2 rounded-lg bg-white/[0.04] px-2.5 py-2 text-[11.5px] leading-snug text-neutral-400 ring-1 ring-white/[0.06]">
            Bot replies on {THIS_DEVICE} are off, so they run in Durango’s cloud.
            <button
              type="button"
              onClick={answerHere}
              className="mt-1.5 block w-full rounded-md bg-white/[0.08] px-2 py-1 text-[12px] font-medium text-neutral-100 hover:bg-white/[0.12]"
            >
              Answer on {THIS_DEVICE}
            </button>
            <span className="mt-1 block text-[10.5px] text-neutral-500">
              Uses your enabled local harnesses (Claude Code, Codex, Antigravity, Grok, Muse) and projects here
              (Settings → Durango).
            </span>
          </div>
        )}
        {(() => {
          const sidebarCooldowns = getActiveCooldowns(workerState?.harnessCooldowns);
          const sidebarQuotaAlerts = summarizeQuotaAlerts(workerState?.quotaHealth);
          const runningLanes = workerState?.running?.length ?? 0;
          if (runningLanes === 0 && sidebarCooldowns.length === 0 && sidebarQuotaAlerts.length === 0) return null;
          return (
            <div className="mx-2.5 mb-2 space-y-1 rounded-lg bg-white/[0.03] px-2.5 py-1.5 text-[11px] ring-1 ring-white/[0.06]">
              {runningLanes > 0 && (
                <div className="flex items-center gap-1.5 text-sky-300">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400" />
                  <span>
                    {runningLanes} active local {runningLanes === 1 ? 'lane' : 'lanes'}
                  </span>
                </div>
              )}
              {sidebarCooldowns.map((cd) => (
                <div key={cd.provider} className="flex items-center gap-1.5 text-amber-300">
                  <AlertTriangle size={10} className="shrink-0" />
                  <span className="truncate">
                    {formatBotProviderLabel(cd.provider)} cooldown ({formatCooldownRemaining(cd.remainingMs)})
                  </span>
                </div>
              ))}
              {sidebarQuotaAlerts.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {sidebarQuotaAlerts.map((alert) => (
                    <span
                      key={alert.provider}
                      className={`rounded-full px-1.5 py-px text-[9.5px] font-medium ${
                        alert.level === 'exhausted' ? 'bg-red-500/20 text-red-300' : 'bg-amber-500/15 text-amber-300'
                      }`}
                    >
                      {formatBotProviderLabel(alert.provider)}: {alert.level}
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })()}
        <div className="sidebar-content agents-sidebar-content !pt-0" ref={sidebarScrollRef}>
          <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
            {reorderAnnouncement}
          </div>
          {actionError && (
            <div className="mx-2 mb-2 flex items-start gap-1.5 rounded-lg bg-red-500/10 px-2.5 py-1.5 text-[11.5px] leading-snug text-red-300 ring-1 ring-red-400/20">
              <span className="min-w-0 flex-1">{actionError}</span>
              <button
                type="button"
                aria-label="Dismiss error"
                onClick={() => setActionError(null)}
                className="shrink-0 rounded p-0.5 text-red-300/70 hover:bg-red-500/15 hover:text-red-200"
              >
                <X size={11} />
              </button>
            </div>
          )}
          {/* One-pass CEO Sweep / Inbox entry */}
          <div className="px-1.5 pb-1.5">
            <button
              type="button"
              onClick={openSweep}
              aria-current={view === 'sweep' ? 'page' : undefined}
              title="Review every pending decision, bot question, and ready-to-ship change in one pass"
              className={`flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] transition-colors duration-75 ${
                view === 'sweep'
                  ? 'bg-white/[0.09] font-medium text-neutral-50 ring-1 ring-inset ring-white/[0.1]'
                  : sidebarInboxCount > 0
                    ? 'bg-amber-400/[0.06] text-neutral-100 ring-1 ring-inset ring-amber-400/15 hover:bg-amber-400/[0.11]'
                    : 'text-neutral-400 hover:bg-white/[0.045] hover:text-neutral-200'
              }`}
            >
              <Inbox
                size={14}
                className={`shrink-0 ${sidebarInboxCount > 0 ? 'text-amber-300' : 'text-neutral-500'}`}
                aria-hidden
              />
              <span className="min-w-0 flex-1 truncate">Inbox</span>
              {sidebarInboxCount > 0 ? (
                <span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-amber-400/20 px-1.5 text-[10.5px] font-semibold tabular-nums text-amber-200">
                  {sidebarInboxCount > 99 ? '99+' : sidebarInboxCount}
                </span>
              ) : (
                <span className="text-[10.5px] text-neutral-600">Clear</span>
              )}
            </button>
          </div>
          {listError ? (
            <div className="px-3.5 py-2 text-[12.5px] leading-relaxed text-neutral-500">{listError}</div>
          ) : !allowed ? (
            <div className="px-3.5 py-2 text-[12.5px] leading-relaxed text-neutral-500">Bots are part of the Ultra plan on Durango.</div>
          ) : bots === null ? (
            <div className="flex items-center gap-2 px-3.5 py-2 text-[12.5px] text-neutral-500">
              <Loader2 size={13} className="animate-spin" /> Loading bots…
            </div>
          ) : (
            <div className="px-1.5 pb-3">
              <div className="mb-1 flex h-7 items-center justify-between px-2">
                <span className="text-[11px] font-medium tracking-[0.02em] text-neutral-500">Bots</span>
                <button
                  type="button"
                  title="New bot"
                  aria-label="New bot"
                  onClick={() => setBotModal({ mode: 'create', project: null })}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-neutral-400 transition-colors duration-75 hover:bg-white/[0.08] hover:text-neutral-100"
                >
                  <Plus size={14} />
                </button>
              </div>
              {(primaryBots.length > 0 || standaloneBots.length > 0) && (
                <ul className="space-y-px">
                  {primaryBots.map((bot) => (
                    <li key={bot.id}>
                      <BotRow
                        bot={bot}
                        projectPath={projectPathOfBot(bot)}
                        workSummary={botWorkById.get(bot.id)}
                        quickHasThreads={quickSidebarStats.botHasThreads.has(bot.id)}
                        quickWorkingCount={quickSidebarStats.botRunningCounts.get(bot.id) ?? 0}
                        threadsExpanded={expandedBotThreadsSet.has(bot.id)}
                        onToggleThreads={toggleBotThreads}
                        onOpenThread={openBotThread}
                        title={`${bot.name}: your main bot, across all projects`}
                        active={view === 'bot' && selectedBotId === bot.id}
                        onClick={openBot}
                        onEdit={handleEditBot}
                        onTogglePause={handleTogglePauseBot}
                        onClear={handleClearBot}
                      />
                    </li>
                  ))}
                  {standaloneBots.map((bot) => (
                    <li key={bot.id}>
                      <BotRow
                        bot={bot}
                        projectPath={null}
                        workSummary={botWorkById.get(bot.id)}
                        quickHasThreads={quickSidebarStats.botHasThreads.has(bot.id)}
                        quickWorkingCount={quickSidebarStats.botRunningCounts.get(bot.id) ?? 0}
                        threadsExpanded={expandedBotThreadsSet.has(bot.id)}
                        onToggleThreads={toggleBotThreads}
                        onOpenThread={openBotThread}
                        title={bot.job ? `${bot.name} — ${bot.job.slice(0, 100)}` : bot.name}
                        active={view === 'bot' && selectedBotId === bot.id}
                        onClick={openBot}
                        onEdit={handleEditBot}
                        onTogglePause={handleTogglePauseBot}
                        onClear={handleClearBot}
                        onDelete={handleDeleteBot}
                      />
                    </li>
                  ))}
                </ul>
              )}
              {sidebarProjectGroups.length > 0 && (
                <div
                  className={`relative ${primaryBots.length > 0 || standaloneBots.length > 0 ? 'mt-2.5' : ''}`}
                  data-testid="bots-project-groups"
                >
                  {projectDropIndicatorY !== null && (
                    <div
                      className="bots-drop-indicator"
                      data-testid="bots-project-drop-indicator"
                      style={{ transform: `translate3d(0, ${projectDropIndicatorY.toFixed(1)}px, 0)` }}
                      aria-hidden
                    />
                  )}
                  {sidebarProjectGroups.map((group, index) => {
                    const expanded = !collapsedSet.has(group.groupKey);
                    const groupUnread = group.bots.reduce((sum, bot) => sum + bot.unread, 0);
                    const groupWorking = group.bots.some(
                      (bot) =>
                        botIsWorking(bot) ||
                        (botWorkById.get(bot.id)?.workingCount ?? quickSidebarStats.botRunningCounts.get(bot.id) ?? 0) > 0
                    );
                    const groupReady = group.bots.reduce((sum, bot) => sum + (botWorkById.get(bot.id)?.readyCount ?? 0), 0);
                    const groupNeedsYou = group.bots.some((bot) => bot.needsYou);
                    const groupCanReorder = sidebarProjectGroups.length > 1;
                    const groupDisplacement =
                      isProjectDragging && activeDrag
                        ? computeItemDisplacement(activeDrag.items, activeDrag.fromIndex, activeDrag.toIndex, index)
                        : 0;
                    const isDraggedGroup = isProjectDragging && activeDrag?.id === group.groupKey;
                    const botScope = `bots:${group.groupKey}`;
                    const isBotDraggingGroup = activeDrag?.scope === botScope;
                    const botDropIndicatorY =
                      isBotDraggingGroup && activeDrag
                        ? computeDropIndicatorOffset(activeDrag.items, activeDrag.fromIndex, activeDrag.toIndex)
                        : null;
                    const groupBotIds = group.bots.map((bot) => bot.id);
                    return (
                      <section
                        key={group.groupKey}
                        ref={registerItem('projects', group.groupKey)}
                        data-project-group-key={group.groupKey}
                        className={`${index === 0 ? '' : 'mt-2.5'} ${isProjectDragging ? 'bots-drag-item' : ''} ${
                          isDraggedGroup ? 'bots-drag-placeholder' : ''
                        }`}
                        style={groupDisplacement ? { transform: `translate3d(0, ${groupDisplacement.toFixed(1)}px, 0)` } : undefined}
                        aria-label={group.name}
                      >
                        <div
                          className="group/proj relative flex h-7 items-center gap-1 rounded-md pr-1"
                          onPointerDown={(event) =>
                            startPointerDrag(event, {
                              scope: 'projects',
                              id: group.groupKey,
                              orderedIds: projectGroupKeys,
                              meta: { kind: 'project', group, expanded },
                              disabled: !groupCanReorder,
                              onCommit: (from, to) => handleReorderProjectGroups(from, to),
                            })
                          }
                        >
                          <button
                            type="button"
                            data-project-header-key={group.groupKey}
                            onClick={() => {
                              if (shouldSuppressClick()) return;
                              toggleProjectGroup(group.groupKey);
                            }}
                            onKeyDown={(event) =>
                              handleReorderKeyDown(event, index, sidebarProjectGroups.length, (from, to) =>
                                handleReorderProjectGroups(from, to, { preserveFocusKey: group.groupKey })
                              )
                            }
                            aria-expanded={expanded}
                            aria-roledescription={groupCanReorder ? 'sortable project group' : undefined}
                            aria-description={groupCanReorder ? `Drag or press ${reorderShortcutHint} to reorder project groups` : undefined}
                            title={groupCanReorder ? `${group.name} · drag or ${reorderShortcutHint} to reorder` : group.name}
                            className={`flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 text-left transition-colors duration-75 ${
                              !expanded && groupNeedsYou ? 'bg-amber-400/[0.09] hover:bg-amber-400/[0.13]' : 'hover:bg-white/[0.04]'
                            } ${groupCanReorder ? 'cursor-grab active:cursor-grabbing' : ''}`}
                          >
                            {groupCanReorder && (
                              <GripVertical
                                size={10}
                                className="pointer-events-none absolute -left-0.5 top-1/2 -translate-y-1/2 text-neutral-500 opacity-0 transition-opacity duration-100 group-hover/proj:opacity-60"
                                aria-hidden
                              />
                            )}
                            <ChevronRight
                              size={11}
                              className={`shrink-0 text-neutral-500 transition-transform duration-150 ${expanded ? 'rotate-90' : ''}`}
                              aria-hidden
                            />
                            {group.path ? (
                              <ProjectBadge project={{ name: group.name, path: group.path }} size={13} />
                            ) : (
                              <ProjectMonogram name={group.name} size={13} />
                            )}
                            <span className="min-w-0 flex-1 truncate text-[11px] font-medium tracking-[0.01em] text-neutral-500 transition-colors duration-75 group-hover/proj:text-neutral-300">
                              {group.name}
                            </span>
                            {!expanded && (
                              <span className="flex shrink-0 items-center gap-1">
                                {groupNeedsYou ? (
                                  <BotNeedsYouLabel compact />
                                ) : groupReady > 0 ? (
                                  <span className="rounded-full bg-emerald-400/15 px-1.5 text-[10px] font-medium leading-[16px] text-emerald-300">
                                    {groupReady} ready
                                  </span>
                                ) : groupUnread > 0 ? (
                                  <span className="rounded-full bg-sky-500 px-1.5 text-[10px] font-semibold leading-[16px] text-white">{groupUnread}</span>
                                ) : groupWorking ? (
                                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400" />
                                ) : (
                                  <span className="text-[10px] tabular-nums text-neutral-600">{group.bots.length}</span>
                                )}
                              </span>
                            )}
                          </button>
                          <button
                            type="button"
                            data-no-drag="true"
                            title={`New bot in ${group.name}`}
                            aria-label={`New bot in ${group.name}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              setBotModal({
                                mode: 'create',
                                project: {
                                  projectId: group.projectId,
                                  key: group.groupKey,
                                  name: group.name,
                                  path: group.path,
                                  repoId: group.repoId,
                                  existingNames: group.bots.map((bot) => bot.name),
                                },
                              });
                            }}
                            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-neutral-500 opacity-0 transition-opacity duration-75 hover:bg-white/[0.08] hover:text-neutral-200 focus-visible:opacity-100 group-hover/proj:opacity-100"
                          >
                            <Plus size={12} />
                          </button>
                        </div>
                        {expanded && (
                          <ul
                            className="relative ml-[13px] mt-0.5 space-y-px border-l border-white/[0.06] pl-1.5"
                            data-project-bots-list={group.groupKey}
                          >
                            {botDropIndicatorY !== null && (
                              <div
                                className="bots-drop-indicator"
                                data-testid="bots-row-drop-indicator"
                                style={{ transform: `translate3d(0, ${botDropIndicatorY.toFixed(1)}px, 0)` }}
                                aria-hidden
                              />
                            )}
                            {group.bots.map((bot, botIndex) => {
                              const botCanReorder = group.bots.length > 1;
                              const botDisplacement =
                                isBotDraggingGroup && activeDrag
                                  ? computeItemDisplacement(activeDrag.items, activeDrag.fromIndex, activeDrag.toIndex, botIndex)
                                  : 0;
                              const isDraggedBot = isBotDraggingGroup && activeDrag?.id === bot.id;
                              const botProjectPath = group.bots.length === 1 ? projectPathOfBot(bot) : null;
                              return (
                                <li
                                  key={bot.id}
                                  ref={registerItem(botScope, bot.id)}
                                  className={`${isBotDraggingGroup ? 'bots-drag-item' : ''} ${
                                    isDraggedBot ? 'bots-drag-placeholder' : ''
                                  }`}
                                  style={botDisplacement ? { transform: `translate3d(0, ${botDisplacement.toFixed(1)}px, 0)` } : undefined}
                                >
                                  <BotRow
                                    bot={bot}
                                    projectPath={botProjectPath}
                                    editProjectPath={projectPathOfBot(bot)}
                                    isSoleProjectBot={group.bots.length === 1}
                                    workSummary={botWorkById.get(bot.id)}
                                    quickHasThreads={quickSidebarStats.botHasThreads.has(bot.id)}
                                    quickWorkingCount={quickSidebarStats.botRunningCounts.get(bot.id) ?? 0}
                                    threadsExpanded={expandedBotThreadsSet.has(bot.id)}
                                    onToggleThreads={toggleBotThreads}
                                    onOpenThread={openBotThread}
                                    title={
                                      bot.project
                                        ? bot.projectPrimary
                                          ? `${bot.name}: primary bot for ${bot.project.name} project${botCanReorder ? ` · drag or ${reorderShortcutHint} to reorder` : ''}`
                                          : `${bot.name}: ${bot.project.name} project${botCanReorder ? ` · drag or ${reorderShortcutHint} to reorder` : ''}`
                                        : bot.name
                                    }
                                    active={view === 'bot' && selectedBotId === bot.id}
                                    sortable={botCanReorder}
                                    reorderHint={botCanReorder ? reorderShortcutHint : undefined}
                                    dragGroupKey={group.groupKey}
                                    dragIndex={botIndex}
                                    dragGroupLength={group.bots.length}
                                    onStartDrag={botCanReorder ? handleStartBotDrag : undefined}
                                    onReorderKeyDown={botCanReorder ? handleReorderBotKeyDown : undefined}
                                    onClick={handleBotRowClick}
                                    onEdit={handleEditBot}
                                    onTogglePause={handleTogglePauseBot}
                                    onMakePrimary={!bot.projectPrimary ? handleMakePrimaryBot : undefined}
                                    onClear={handleClearBot}
                                    onDelete={handleDeleteBot}
                                  />
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </section>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
        <SidebarFooter {...sidebarFooterProps} />
        {resizeHandle}
      </div>
      {activeDrag &&
        createPortal(
          <div
            ref={overlayElRef}
            data-testid="bots-drag-overlay"
            className={`bots-drag-overlay bots-font ${
              activeDrag.meta.kind === 'project' && activeDrag.meta.expanded ? 'bots-drag-overlay-stack' : ''
            }`}
            style={{
              width: `${activeDrag.initialRect.width}px`,
              transform: `translate3d(${activeDrag.overlayPos.x.toFixed(1)}px, ${activeDrag.overlayPos.y.toFixed(1)}px, 0) scale(1.015)`,
            }}
            aria-hidden
          >
            {activeDrag.meta.kind === 'bot' ? (
              <BotDragPreview bot={activeDrag.meta.bot} projectPath={activeDrag.meta.projectPath} />
            ) : (
              <ProjectGroupDragPreview group={activeDrag.meta.group} expanded={activeDrag.meta.expanded} />
            )}
          </div>,
          document.body
        )}
      {/* Threads and the projects window are this machine's own: they show
          whether or not bots are available (signed out, another plan, offline). */}
      {view === 'thread' ? (
        threadPanel
      ) : (
        <div className="panel agents-panel bots-font">
          {view === 'sweep' ? (
            <SweepView
              sweep={sweepQueue}
              primaryBotId={primaryBotId}
              soleProjectPathOfBot={soleProjectPathOfBot}
              threadActions={threadActions}
              userActionHandlers={userActionHandlers}
              onSettleLanded={handleSettleLanded}
              onOpenThread={openSweepThread}
              onOpenThreadIfHere={openSweepThreadIfHere}
              onOpenBot={openBot}
              onOpenProject={openProject}
              onOpenProjects={openProjects}
              onAnswered={() => void loadBots()}
              onRefreshWorkspaces={() => void refreshWorkspaces()}
            />
          ) : view === 'projects' || (view === 'project' && !selectedEntryWithHealth) ? (
            <ProjectsCommandCenter
              entries={projectsWithHealth}
              fleet={fleetOverview}
              sweepCount={sweepQueue.totalActionable}
              staleError={workspaceStatusError}
              soleProjectPathOfBot={soleProjectPathOfBot}
              threadActions={threadActions}
              onSettleLanded={handleSettleLanded}
              onOpenProject={openProject}
              onOpenThread={openCommandCenterThread}
              onOpenBot={openBot}
              onOpenSweep={openSweep}
              onRefreshWorkspaces={() => void refreshWorkspaces()}
            />
          ) : view === 'project' && selectedEntryWithHealth ? (
            <ProjectPage
              key={`${account ?? ''}:${selectedEntryWithHealth.project.id}`}
              entryWithHealth={selectedEntryWithHealth}
              allEnrichedItems={allEnrichedItems}
              soleProjectPathOfBot={soleProjectPathOfBot}
              viewMode={projectViewMode}
              onChangeViewMode={setProjectViewMode}
              onBack={openProjects}
              onOpenBot={openBot}
              onNewThread={newProjectThread}
              onOpenThread={openProjectThread}
              onOpenThreadIfHere={openProjectThreadIfHere}
              onBotAdded={botAdded}
              onRequestNewBot={(project) => setBotModal({ mode: 'create', project })}
              threadActions={threadActions}
              userActionHandlers={userActionHandlers}
              onSettleLanded={handleSettleLanded}
              onRefreshWorkspaces={() => void refreshWorkspaces()}
              onRefreshRemoteMany={refreshRemoteChanges}
              account={account}
            />
          ) : !ready ? (
            <div className="empty-state">
              <div className="empty-state-icon">
                <Bot size={30} />
              </div>
              <div className="empty-state-title">Your bots</div>
              <div className="text-xs text-[#6b6b74]">{listError ?? (allowed ? 'Loading…' : 'Bots are part of the Ultra plan on Durango.')}</div>
            </div>
          ) : selectedBotId ? (
            <BotPane
              key={`${account ?? ''}:${selectedBotId}:${clearedEpochs[selectedBotId] ?? 0}`}
              botId={selectedBotId}
              botHint={selectedBot}
              allBots={bots ?? EMPTY_BOTS}
              allEnrichedItems={allEnrichedItems}
              fleet={fleetOverview}
              sweepCount={sidebarInboxCount}
              radarOpen={botRadarOpen}
              onToggleRadar={toggleBotRadar}
              projectPath={projectPathOfBot(selectedBot)}
              projectPathOfBot={projectPathOfBot}
              soleProjectPathOfBot={soleProjectPathOfBot}
              modelChoices={modelChoices}
              modelCatalog={modelCatalog}
              local={mode === 'local'}
              claudeAvailable={claudeAvailable}
              localHarnessAvailable={localHarnessAvailable}
              machineReplies={!cloudOnly}
              onChanged={loadBots}
              onTogglePause={handleTogglePauseBot}
              onAskedChange={updateBotAsked}
              onOpenProject={openProjectOfBot}
              onOpenProjectById={openProject}
              onOpenBot={openBot}
              onOpenSweep={openSweep}
              onOpenThread={openBotThread}
              onRefreshWorkspaces={handleRefreshWorkspaces}
              requests={selectedBot?.requests}
              userActionHandlers={userActionHandlers}
            />
          ) : (
            <div className="empty-state">
              <div className="empty-state-icon">
                <Bot size={30} />
              </div>
              <div className="empty-state-title">Your bots</div>
              <div className="text-xs text-[#6b6b74]">Pick a bot to talk to it.</div>
            </div>
          )}
        </div>
      )}
      {botModal && (
        <BotFormModal
          state={botModal}
          projectOptions={newBotProjectOptions}
          onClose={closeBotModal}
          onSaved={(saved) => {
            const wasCreate = botModal.mode === 'create';
            setBotModal(null);
            if (wasCreate) {
              botAdded(saved);
              openBot(saved.id);
            } else {
              botUpdated(saved);
            }
          }}
        />
      )}
    </>
  );
});
