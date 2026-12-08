import React, { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Brain,
  CalendarClock,
  CheckCircle2,
  Cloud,
  GitBranch,
  Inbox,
  Laptop,
  Loader2,
  MessageCircleQuestion,
  Pause,
  Play,
  Radar,
  Square,
  X,
} from 'lucide-react';
import { botInboxSource, botIsWorking, relativeBotTime, type DesktopBot, type DesktopBotMessage } from './bots';
import {
  computeBotWorkSummary,
  threadBelongsToBotProject,
  type EnrichedThread,
  type FleetOverview,
} from './commandCenter';
import {
  BotFaceMini,
  ChangeStatusPill,
  EnrichedThreadPreview,
  PIPELINE_STAGES,
  ProjectChip,
  ShipChangeButton,
  StarterBadge,
  ViewChangeButton,
} from './CommandCenterPrimitives';
import { formatShortTime } from './time';
import {
  formatRoutineSchedule,
  formatUpcomingCountdown,
  listBotRoutines,
  patchBotSettings,
  runBotRoutine,
  stopBotReply,
  type BotHandoffItem,
  type BotRoutine,
} from './bots/botApiClient';
import {
  clearBotLiveLane,
  formatBotProviderLabel,
  formatCooldownRemaining,
  getActiveCooldowns,
  summarizeQuotaAlerts,
  useBotWorkerState,
} from './bots/botLiveStore';

type ActiveLaneView = {
  key: string;
  laneId?: string;
  botId: string;
  botName: string;
  place: 'local' | 'cloud' | 'remote';
  harness?: string | null;
  modelId?: string | null;
  activeTool?: string | null;
  startedAt?: number;
};

/** Derives recent bot-to-bot handoff entries from explicit handoff records or `Bot: …` inbox messages. */
export function deriveHandoffChains(
  handoffs: readonly BotHandoffItem[] | undefined,
  messages: readonly DesktopBotMessage[] | undefined,
  currentBot: Pick<DesktopBot, 'id' | 'name'>,
  allBots: readonly DesktopBot[]
): BotHandoffItem[] {
  if (handoffs && handoffs.length > 0) return [...handoffs];
  if (!messages?.length) return [];
  const botByName = new Map<string, DesktopBot>();
  for (const candidate of allBots) {
    botByName.set(candidate.name.trim().toLowerCase(), candidate);
  }
  const derived: BotHandoffItem[] = [];
  for (let i = messages.length - 1; i >= 0 && derived.length < 5; i -= 1) {
    const msg = messages[i];
    if (botInboxSource(msg.authorLabel) !== 'bot') continue;
    const fromName = msg.authorLabel?.replace(/^Bot:\s*/i, '').trim() || 'Bot';
    const matched = botByName.get(fromName.toLowerCase());
    const firstLine = msg.content.trim().split('\n')[0]?.slice(0, 140) || 'Handoff message';
    derived.push({
      id: `msg:${msg.id}`,
      fromBotId: matched?.id ?? fromName,
      fromBotName: matched?.name ?? fromName,
      toBotId: currentBot.id,
      toBotName: currentBot.name,
      goal: firstLine,
      status: msg.silentRead ? 'completed' : 'working',
      depth: 1,
      chain: [matched?.id ?? fromName, currentBot.id],
      createdAt: msg.createdAt,
    });
  }
  return derived;
}

export const BotWorkRadarRail: React.FC<{
  bot: DesktopBot;
  allBots: DesktopBot[];
  allEnrichedItems: EnrichedThread[];
  fleet: FleetOverview;
  sweepCount: number;
  projectPathOfBot: (bot: Pick<DesktopBot, 'project'> | null | undefined) => string | null;
  soleProjectPathOfBot: (bot: Pick<DesktopBot, 'project'> | null | undefined) => string | null;
  onOpenThread: (threadId: string) => void;
  onOpenBot: (botId: string) => void;
  onOpenProject: (projectId: string) => void;
  onOpenSweep: () => void;
  onRefreshWorkspaces: () => void;
  onClose: () => void;
  /** Optional recent thread messages for deriving bot-to-bot handoff chains. */
  recentMessages?: readonly DesktopBotMessage[];
  /** Optional structured handoffs if supplied by backend. */
  handoffs?: readonly BotHandoffItem[];
  onOpenRoutines?: () => void;
  onOpenContext?: () => void;
  onBotsChanged?: () => void;
}> = ({
  bot,
  allBots,
  allEnrichedItems,
  fleet,
  sweepCount,
  projectPathOfBot,
  soleProjectPathOfBot,
  onOpenThread,
  onOpenBot,
  onOpenProject,
  onOpenSweep,
  onRefreshWorkspaces,
  onClose,
  recentMessages,
  handoffs,
  onOpenRoutines,
  onOpenContext,
  onBotsChanged,
}) => {
  const isPrimary = bot.role === 'primary';
  const [projectScope, setProjectScope] = useState<'bot' | 'project'>('bot');
  const workerState = useBotWorkerState();
  const [routines, setRoutines] = useState<BotRoutine[]>([]);
  const [routinesLoaded, setRoutinesLoaded] = useState(false);
  const [stoppingLaneKey, setStoppingLaneKey] = useState<string | null>(null);
  const [pausingAll, setPausingAll] = useState(false);
  const [cancellingAll, setCancellingAll] = useState(false);
  const [runningRoutineId, setRunningRoutineId] = useState<string | null>(null);

  // Load upcoming routines for the active bot gracefully when Mission Control opens.
  useEffect(() => {
    let active = true;
    setRoutinesLoaded(false);
    void listBotRoutines(bot.id).then((res) => {
      if (!active) return;
      setRoutinesLoaded(true);
      if (res.ok) setRoutines(res.routines);
      else setRoutines([]);
    });
    return () => {
      active = false;
    };
  }, [bot.id]);

  const scopedItems = useMemo(() => {
    if (isPrimary) return allEnrichedItems;
    if (projectScope === 'project' && bot.project?.key) {
      return allEnrichedItems.filter((item) => threadBelongsToBotProject(item, bot));
    }
    return allEnrichedItems;
  }, [allEnrichedItems, bot, isPrimary, projectScope]);

  const summary = useMemo(
    () =>
      computeBotWorkSummary({
        bot,
        allItems: scopedItems,
        scope: isPrimary || (projectScope === 'project' && Boolean(bot.project)) ? 'fleet' : 'bot',
      }),
    [bot, isPrimary, projectScope, scopedItems]
  );

  const activeLanes = useMemo<ActiveLaneView[]>(() => {
    const lanes: ActiveLaneView[] = [];
    const seenBotLocal = new Set<string>();
    for (const lane of workerState?.running ?? []) {
      if (!isPrimary && lane.botId !== bot.id) continue;
      seenBotLocal.add(lane.botId);
      lanes.push({
        key: `local:${lane.laneId}`,
        laneId: lane.laneId,
        botId: lane.botId,
        botName: lane.botName,
        place: 'local',
        harness: lane.harness,
        modelId: lane.modelId,
        activeTool: lane.activeTool,
        startedAt: lane.startedAt,
      });
    }
    const candidateBots = isPrimary ? allBots : [bot];
    for (const candidate of candidateBots) {
      if (candidate.paused) continue;
      for (const reply of candidate.replies) {
        const isCloud = reply.place === 'cloud';
        if (!isCloud && seenBotLocal.has(candidate.id)) continue;
        lanes.push({
          key: `reply:${candidate.id}:${reply.messageId}`,
          laneId: reply.laneId,
          botId: candidate.id,
          botName: candidate.name,
          place: isCloud ? 'cloud' : 'remote',
        });
      }
    }
    return lanes;
  }, [allBots, bot, isPrimary, workerState?.running]);

  const handoffChains = useMemo(
    () => deriveHandoffChains(handoffs, recentMessages, bot, allBots),
    [allBots, bot, handoffs, recentMessages]
  );

  const upcomingRoutines = useMemo(
    () =>
      routines
        .filter((routine) => routine.enabled)
        .sort((a, b) => (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER))
        .slice(0, 4),
    [routines]
  );

  const activeCooldowns = useMemo(
    () => getActiveCooldowns(workerState?.harnessCooldowns),
    [workerState?.harnessCooldowns]
  );
  const quotaAlerts = useMemo(
    () => summarizeQuotaAlerts(workerState?.quotaHealth),
    [workerState?.quotaHealth]
  );

  const activeSubBots = useMemo(() => {
    if (!isPrimary) return [];
    return allBots
      .filter((candidate) => candidate.id !== bot.id)
      .map((candidate) => ({
        bot: candidate,
        work: computeBotWorkSummary({ bot: candidate, allItems: allEnrichedItems, scope: 'bot' }),
        working: botIsWorking(candidate),
      }))
      .filter(
        (entry) =>
          entry.bot.needsYou ||
          entry.working ||
          entry.work.needsCount > 0 ||
          entry.work.readyCount > 0 ||
          entry.work.workingCount > 0
      )
      .sort(
        (a, b) =>
          Number(b.bot.needsYou) - Number(a.bot.needsYou) ||
          b.work.readyCount - a.work.readyCount ||
          Number(b.working || b.work.workingCount > 0) - Number(a.working || a.work.workingCount > 0) ||
          b.bot.lastActivityAt - a.bot.lastActivityAt
      );
  }, [allBots, allEnrichedItems, bot.id, isPrimary]);

  const delegatedMachines = useMemo(() => {
    const names = new Set<string>();
    for (const item of [...summary.needsThreads, ...summary.workingThreads, ...summary.readyThreads]) {
      names.add(item.isRemoteMirror && item.machineName ? item.machineName : 'This device');
    }
    return [...names];
  }, [summary.needsThreads, summary.readyThreads, summary.workingThreads]);

  const unpausedCount = useMemo(() => allBots.filter((b) => !b.paused).length, [allBots]);

  const handleStopLane = async (lane: ActiveLaneView) => {
    setStoppingLaneKey(lane.key);
    const res = await stopBotReply({ botId: lane.botId, laneId: lane.laneId });
    clearBotLiveLane(lane.botId, lane.laneId);
    setStoppingLaneKey(null);
    if (res.ok) {
      toast.success(`Stopped ${lane.botName}`);
      onBotsChanged?.();
    } else {
      toast.error(res.error ?? 'Could not stop lane.');
    }
  };

  const handleCancelAllLanes = async () => {
    if (activeLanes.length === 0) return;
    setCancellingAll(true);
    const results = await Promise.all(
      activeLanes.map(async (lane) => {
        const res = await stopBotReply({ botId: lane.botId, laneId: lane.laneId });
        clearBotLiveLane(lane.botId, lane.laneId);
        return res.ok;
      })
    );
    setCancellingAll(false);
    const stopped = results.filter(Boolean).length;
    if (stopped > 0) {
      toast.success(`Stopped ${stopped} active ${stopped === 1 ? 'lane' : 'lanes'}`);
      onBotsChanged?.();
    } else {
      toast.error('Could not stop active lanes.');
    }
  };

  const handleTogglePauseAll = async () => {
    const targetPaused = unpausedCount > 0;
    const targets = allBots.filter((b) => b.paused !== targetPaused);
    if (targets.length === 0) return;
    setPausingAll(true);
    const results = await Promise.all(targets.map((b) => patchBotSettings(b.id, { paused: targetPaused })));
    setPausingAll(false);
    const okCount = results.filter((r) => r.ok).length;
    if (okCount > 0) {
      toast.success(targetPaused ? `Paused ${okCount} bots` : `Resumed ${okCount} bots`);
      onBotsChanged?.();
    } else {
      const firstErr = results.find((r) => !r.ok);
      toast.error(firstErr && !firstErr.ok ? firstErr.error : 'Could not update bot pause state.');
    }
  };

  const handleRunUpcoming = async (routine: BotRoutine) => {
    setRunningRoutineId(routine.id);
    const res = await runBotRoutine(bot.id, routine.id, { dryRun: false });
    setRunningRoutineId(null);
    if (res.ok) {
      toast.success(`Running "${routine.title}" now`);
      onBotsChanged?.();
    } else {
      toast.error(res.error);
    }
  };

  const unmirroredNeeds = isPrimary ? fleet.unmirroredRequests : [];
  const totalNeeds = summary.needsCount + unmirroredNeeds.length;
  const totalInFlight = totalNeeds + summary.readyCount + summary.workingCount + activeLanes.length;

  return (
    <aside
      aria-label={isPrimary ? 'Fleet Radar · Mission Control' : `Active work for ${bot.name}`}
      className="flex h-full w-[360px] shrink-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-raised)] xl:w-[400px]"
    >
      {/* Rail header */}
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
        <Radar size={14} className="shrink-0 text-[var(--text-muted)]" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
            {isPrimary ? 'Fleet Radar' : 'Active Work'}
          </div>
          <div className="truncate text-[11px] text-[var(--text-muted)]">
            {isPrimary
              ? 'Mission Control · lanes, handoffs & routines'
              : projectScope === 'project' && bot.project
                ? `All work in ${bot.project.name}`
                : `Threads started by ${bot.name}`}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          title="Hide panel"
          aria-label="Hide panel"
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[color-mix(in_srgb,var(--text-primary)_7%,transparent)] hover:text-[var(--text-primary)]"
        >
          <X size={13} />
        </button>
      </div>

      {/* Mission Control action bar: Pause All / Cancel Lanes / Routines / Context */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] px-3.5 py-2">
        <button
          type="button"
          disabled={pausingAll || allBots.length === 0}
          onClick={() => void handleTogglePauseAll()}
          title={unpausedCount > 0 ? 'Pause all bots' : 'Resume all paused bots'}
          className="inline-flex h-6 items-center gap-1 rounded-md bg-white/[0.06] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-white/[0.11] hover:text-[var(--text-primary)] disabled:opacity-45"
        >
          {pausingAll ? (
            <Loader2 size={10} className="animate-spin" />
          ) : unpausedCount > 0 ? (
            <Pause size={10} />
          ) : (
            <Play size={10} />
          )}
          <span>{unpausedCount > 0 ? 'Pause all' : 'Resume all'}</span>
        </button>
        {activeLanes.length > 0 && (
          <button
            type="button"
            disabled={cancellingAll}
            onClick={() => void handleCancelAllLanes()}
            title="Stop all active bot reply lanes"
            className="inline-flex h-6 items-center gap-1 rounded-md bg-red-500/15 px-2 text-[11px] font-medium text-red-300 ring-1 ring-red-400/25 transition-colors hover:bg-red-500/25 disabled:opacity-45"
          >
            {cancellingAll ? <Loader2 size={10} className="animate-spin" /> : <Square size={9} />}
            <span>Cancel {activeLanes.length}</span>
          </button>
        )}
        <div className="ml-auto flex items-center gap-1">
          {onOpenRoutines && (
            <button
              type="button"
              onClick={onOpenRoutines}
              title={`Manage routines for ${bot.name}`}
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-[var(--text-muted)] hover:bg-white/[0.07] hover:text-[var(--text-primary)]"
            >
              <CalendarClock size={11} />
              <span>Routines</span>
            </button>
          )}
          {onOpenContext && (
            <button
              type="button"
              onClick={onOpenContext}
              title={`Inspect context & memory for ${bot.name}`}
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-[var(--text-muted)] hover:bg-white/[0.07] hover:text-[var(--text-primary)]"
            >
              <Brain size={11} />
              <span>Context</span>
            </button>
          )}
        </div>
      </div>

      {/* Scope toggle for project specialist bots */}
      {!isPrimary && bot.project && (
        <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] px-3.5 py-2">
          <button
            type="button"
            onClick={() => setProjectScope('bot')}
            className={`h-6 flex-1 rounded-md text-[11.5px] font-medium transition-colors ${
              projectScope === 'bot'
                ? 'bg-[color-mix(in_srgb,var(--text-primary)_11%,transparent)] text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)] hover:text-[var(--text-primary)]'
            }`}
          >
            This bot
          </button>
          <button
            type="button"
            onClick={() => setProjectScope('project')}
            className={`h-6 flex-1 rounded-md text-[11.5px] font-medium transition-colors ${
              projectScope === 'project'
                ? 'bg-[color-mix(in_srgb,var(--text-primary)_11%,transparent)] text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)] hover:text-[var(--text-primary)]'
            }`}
          >
            {bot.project.name}
          </button>
        </div>
      )}

      {/* Compact live metrics bar */}
      <div className="grid shrink-0 grid-cols-3 gap-1.5 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
        <div className="rounded-xl bg-amber-500/[0.08] px-2.5 py-2 ring-1 ring-amber-500/25">
          <div className={`text-[18px] font-semibold leading-none tabular-nums ${totalNeeds > 0 ? 'text-amber-600 dark:text-amber-300' : 'text-[var(--text-muted)]'}`}>
            {totalNeeds}
          </div>
          <div className="mt-1 text-[10.5px] text-[var(--text-secondary)]">Needs you</div>
        </div>
        <div className="rounded-xl bg-emerald-500/[0.08] px-2.5 py-2 ring-1 ring-emerald-500/25">
          <div className={`text-[18px] font-semibold leading-none tabular-nums ${summary.readyCount > 0 ? 'text-emerald-600 dark:text-emerald-300' : 'text-[var(--text-muted)]'}`}>
            {summary.readyCount}
          </div>
          <div className="mt-1 text-[10.5px] text-[var(--text-secondary)]">Ready</div>
        </div>
        <div className="rounded-xl bg-sky-500/[0.08] px-2.5 py-2 ring-1 ring-sky-500/25">
          <div className={`text-[18px] font-semibold leading-none tabular-nums ${summary.workingCount + activeLanes.length > 0 ? 'text-sky-600 dark:text-sky-300' : 'text-[var(--text-muted)]'}`}>
            {summary.workingCount + activeLanes.length}
          </div>
          <div className="mt-1 text-[10.5px] text-[var(--text-secondary)]">Active</div>
        </div>
      </div>

      {/* Live Worker Health / Cooldown / Quota strip */}
      {(workerState || activeCooldowns.length > 0 || quotaAlerts.length > 0) && (
        <div className="shrink-0 space-y-1.5 border-b border-[var(--border-subtle)] px-3.5 py-2 text-[11px]">
          {workerState && (
            <div className="flex items-center justify-between gap-2 text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-1.5">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    workerState.running.length > 0
                      ? 'animate-pulse bg-sky-400'
                      : workerState.status === 'listening'
                        ? 'bg-emerald-400'
                        : workerState.status === 'error'
                          ? 'bg-red-400'
                          : 'bg-neutral-500'
                  }`}
                />
                <span>Local worker: {workerState.status}</span>
              </span>
              <span className="tabular-nums text-[10.5px]">
                {workerState.running.length > 0
                  ? `${workerState.running.length} active lane${workerState.running.length === 1 ? '' : 's'}`
                  : `${workerState.availableProviders.length} harness${workerState.availableProviders.length === 1 ? '' : 'es'}`}
              </span>
            </div>
          )}
          {activeCooldowns.map((cd) => (
            <div
              key={cd.provider}
              className="flex items-center gap-1.5 rounded-lg bg-amber-500/10 px-2 py-1 text-amber-300 ring-1 ring-amber-400/20"
            >
              <AlertTriangle size={11} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate">
                {formatBotProviderLabel(cd.provider)} cooling down ({formatCooldownRemaining(cd.remainingMs)})
              </span>
            </div>
          ))}
          {quotaAlerts.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {quotaAlerts.map((alert) => (
                <span
                  key={alert.provider}
                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    alert.level === 'exhausted'
                      ? 'bg-red-500/15 text-red-300 ring-1 ring-red-400/25'
                      : 'bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/25'
                  }`}
                >
                  {formatBotProviderLabel(alert.provider)}: quota {alert.level}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Quick sweep shortcut on Chief of Staff */}
      {isPrimary && sweepCount > 0 && (
        <div className="shrink-0 border-b border-[var(--border-subtle)] px-3.5 py-2">
          <button
            type="button"
            onClick={onOpenSweep}
            className="flex w-full items-center justify-between rounded-lg bg-amber-500/12 px-2.5 py-1.5 text-[12px] font-medium text-amber-700 dark:text-amber-200 ring-1 ring-amber-500/25 transition-colors hover:bg-amber-500/20"
          >
            <span className="inline-flex items-center gap-1.5">
              <Inbox size={12} />
              <span>Open CEO Sweep</span>
            </span>
            <span className="inline-flex items-center gap-1 tabular-nums">
              {sweepCount} <ArrowUpRight size={11} />
            </span>
          </button>
        </div>
      )}

      {/* Scrollable work feed */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-3">
        {/* Active Bot Lanes (with per-lane Stop button) */}
        {activeLanes.length > 0 && (
          <section>
            <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-sky-400">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400" />
              <span>Active Bot Lanes · {activeLanes.length}</span>
            </div>
            <div className="space-y-1.5">
              {activeLanes.map((lane) => {
                const stopping = stoppingLaneKey === lane.key;
                return (
                  <div
                    key={lane.key}
                    className="flex items-center gap-2 rounded-xl bg-sky-500/[0.06] px-2.5 py-2 ring-1 ring-sky-400/20"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        {lane.place === 'cloud' ? (
                          <Cloud size={11} className="shrink-0 text-sky-400" />
                        ) : (
                          <Laptop size={11} className="shrink-0 text-emerald-400" />
                        )}
                        <button
                          type="button"
                          onClick={() => onOpenBot(lane.botId)}
                          className="truncate text-[12.5px] font-medium text-[var(--text-primary)] hover:underline"
                        >
                          {lane.botName}
                        </button>
                        {lane.harness && (
                          <span className="shrink-0 rounded bg-white/[0.07] px-1 py-px text-[10px] text-neutral-300">
                            {formatBotProviderLabel(lane.harness)}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                        {lane.activeTool
                          ? `Using ${lane.activeTool}`
                          : lane.place === 'cloud'
                            ? 'Replying in Cloud'
                            : 'Replying on this device'}
                        {lane.startedAt ? ` · ${relativeBotTime(lane.startedAt)}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={stopping}
                      onClick={() => void handleStopLane(lane)}
                      title={`Stop ${lane.botName} reply`}
                      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-red-500/15 px-2 text-[11px] font-medium text-red-300 ring-1 ring-red-400/25 hover:bg-red-500/25 disabled:opacity-45"
                    >
                      {stopping ? <Loader2 size={10} className="animate-spin" /> : <Square size={9} />}
                      Stop
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Bot-to-Bot Handoff Chains */}
        {handoffChains.length > 0 && (
          <section>
            <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-violet-300/90">
              <GitBranch size={11} />
              <span>Handoff Chains · {handoffChains.length}</span>
            </div>
            <div className="space-y-1.5">
              {handoffChains.map((handoff) => (
                <div
                  key={handoff.id}
                  className="rounded-xl bg-[var(--bg-surface)] px-2.5 py-2 text-[11.5px] ring-1 ring-[var(--border-default)]"
                >
                  <div className="flex items-center gap-1 font-medium text-[var(--text-primary)]">
                    <span className="truncate">{handoff.fromBotName || handoff.fromBotId}</span>
                    <ArrowRight size={10} className="shrink-0 text-neutral-500" />
                    <span className="truncate">{handoff.toBotName || handoff.toBotId}</span>
                    <span
                      className={`ml-auto shrink-0 rounded-full px-1.5 py-px text-[9.5px] font-medium ${
                        handoff.status === 'working' || handoff.status === 'queued'
                          ? 'bg-sky-500/15 text-sky-300'
                          : handoff.status === 'blocked' || handoff.status === 'failed'
                            ? 'bg-amber-500/15 text-amber-300'
                            : 'bg-emerald-500/12 text-emerald-300'
                      }`}
                    >
                      {handoff.status}
                    </span>
                  </div>
                  <div className="mt-1 line-clamp-2 text-[11px] text-[var(--text-muted)]">{handoff.goal}</div>
                  <div className="mt-1 flex items-center justify-between text-[10px] text-neutral-500">
                    <span>Depth {handoff.depth}</span>
                    <span>{relativeBotTime(handoff.createdAt)}</span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {totalInFlight === 0 && activeSubBots.length === 0 && summary.recentDoneThreads.length === 0 && upcomingRoutines.length === 0 && handoffChains.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl bg-[var(--bg-surface)] px-4 py-8 text-center ring-1 ring-[var(--border-subtle)]">
            <CheckCircle2 size={18} className="text-emerald-500 opacity-80" />
            <div className="mt-2 text-[12.5px] font-medium text-[var(--text-primary)]">All quiet</div>
            <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
              {isPrimary
                ? 'No lanes, handoffs, threads, or open changes across your fleet.'
                : `No active lanes, threads, or open changes for ${bot.name} right now.`}
            </p>
          </div>
        ) : (
          <>
            {/* Needs you */}
            {totalNeeds > 0 && (
              <section>
                <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-amber-600 dark:text-amber-300/90">
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                  <span>Needs you · {totalNeeds}</span>
                </div>
                <div className="space-y-1.5">
                  {unmirroredNeeds.map(({ request, bot: reqBot, projectId, projectName }) => (
                    <div
                      key={`unmirrored:${request.id}`}
                      onClick={() => onOpenBot(reqBot.id)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          onOpenBot(reqBot.id);
                        }
                      }}
                      className="cursor-pointer rounded-xl bg-amber-500/[0.07] p-2.5 ring-1 ring-amber-500/25 transition-colors hover:bg-amber-500/[0.12]"
                    >
                      <div className="flex items-center gap-1.5">
                        <MessageCircleQuestion size={12} className="shrink-0 text-amber-500 dark:text-amber-300" />
                        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                          {request.threadTitle || reqBot.name}
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-[11.5px] leading-snug text-amber-700 dark:text-amber-200/85">{request.text}</p>
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <ProjectChip name={projectName} path={null} onClick={() => onOpenProject(projectId)} />
                        <span className="ml-auto text-[10.5px] text-amber-600 dark:text-amber-300/85">Open {reqBot.name} ›</span>
                      </div>
                    </div>
                  ))}
                  {summary.needsThreads.map((item) => (
                    <RadarThreadCard
                      key={item.thread.id}
                      item={item}
                      showProject={isPrimary}
                      soleProjectPathOfBot={soleProjectPathOfBot}
                      onOpenThread={onOpenThread}
                      onOpenProject={onOpenProject}
                      onRefreshWorkspaces={onRefreshWorkspaces}
                    />
                  ))}
                </div>
              </section>
            )}

            {/* Ready to ship */}
            {summary.readyThreads.length > 0 && (
              <section>
                <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-emerald-600 dark:text-emerald-300/90">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  <span>Ready to ship · {summary.readyThreads.length}</span>
                </div>
                <div className="space-y-1.5">
                  {summary.readyThreads.map((item) => (
                    <RadarThreadCard
                      key={item.thread.id}
                      item={item}
                      showProject={isPrimary}
                      soleProjectPathOfBot={soleProjectPathOfBot}
                      onOpenThread={onOpenThread}
                      onOpenProject={onOpenProject}
                      onRefreshWorkspaces={onRefreshWorkspaces}
                    />
                  ))}
                </div>
              </section>
            )}

            {/* Delegated threads working now (across machines) */}
            {summary.workingThreads.length > 0 && (
              <section>
                <div className="mb-1.5 flex items-center justify-between gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-sky-600 dark:text-sky-300/90">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-500" />
                    <span>Delegated Threads · {summary.workingThreads.length}</span>
                  </span>
                  {delegatedMachines.length > 1 && (
                    <span className="font-normal normal-case text-[10px] text-[var(--text-muted)]">
                      {delegatedMachines.length} machines
                    </span>
                  )}
                </div>
                <div className="space-y-1.5">
                  {summary.workingThreads.map((item) => (
                    <RadarThreadCard
                      key={item.thread.id}
                      item={item}
                      showProject={isPrimary}
                      soleProjectPathOfBot={soleProjectPathOfBot}
                      onOpenThread={onOpenThread}
                      onOpenProject={onOpenProject}
                      onRefreshWorkspaces={onRefreshWorkspaces}
                    />
                  ))}
                </div>
              </section>
            )}

            {/* Upcoming Routines */}
            {routinesLoaded && upcomingRoutines.length > 0 && (
              <section>
                <div className="mb-1.5 flex items-center justify-between gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-[var(--text-muted)]">
                  <span className="inline-flex items-center gap-1.5">
                    <CalendarClock size={11} />
                    <span>Upcoming Routines · {upcomingRoutines.length}</span>
                  </span>
                  {onOpenRoutines && (
                    <button
                      type="button"
                      onClick={onOpenRoutines}
                      className="font-normal normal-case text-[10.5px] text-sky-400 hover:underline"
                    >
                      Manage
                    </button>
                  )}
                </div>
                <div className="space-y-1.5">
                  {upcomingRoutines.map((routine) => (
                    <div
                      key={routine.id}
                      className="flex items-center gap-2 rounded-xl bg-[var(--bg-surface)] px-2.5 py-2 ring-1 ring-[var(--border-default)]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12px] font-medium text-[var(--text-primary)]">{routine.title}</div>
                        <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                          {formatRoutineSchedule(routine.schedule)}
                          {routine.nextRunAt ? ` · ${formatUpcomingCountdown(routine.nextRunAt)}` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={runningRoutineId === routine.id}
                        onClick={() => void handleRunUpcoming(routine)}
                        title={`Run "${routine.title}" now`}
                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-white/[0.07] px-2 text-[10.5px] font-medium text-neutral-200 hover:bg-white/[0.14] disabled:opacity-45"
                      >
                        {runningRoutineId === routine.id ? <Loader2 size={10} className="animate-spin" /> : <Play size={9} />}
                        Run
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Active sub-bots (Chief of Staff only) */}
            {isPrimary && activeSubBots.length > 0 && (
              <section>
                <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-[var(--text-muted)]">
                  <span>Active bots · {activeSubBots.length}</span>
                </div>
                <div className="space-y-1">
                  {activeSubBots.map(({ bot: candidate, work, working }) => (
                    <button
                      key={candidate.id}
                      type="button"
                      onClick={() => onOpenBot(candidate.id)}
                      className="flex w-full items-center gap-2 rounded-xl bg-[var(--bg-surface)] px-2.5 py-2 text-left ring-1 ring-[var(--border-default)] transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] text-[13px]">
                        <BotFaceMini bot={candidate} px={16} projectPath={projectPathOfBot(candidate)} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">{candidate.name}</span>
                          {working && <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-sky-500" />}
                        </div>
                        <div className="truncate text-[11px] text-[var(--text-muted)]">
                          {candidate.project?.name ?? 'General'} · {relativeBotTime(candidate.lastActivityAt)}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {candidate.needsYou && (
                          <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-300">
                            Needs you
                          </span>
                        )}
                        {work.readyCount > 0 && (
                          <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-emerald-700 dark:text-emerald-300">
                            {work.readyCount} ready
                          </span>
                        )}
                        {work.workingCount > 0 && (
                          <span className="rounded-full bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-sky-700 dark:text-sky-300">
                            {work.workingCount} run
                          </span>
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {/* Recently finished */}
            {summary.recentDoneThreads.length > 0 && (
              <section>
                <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-[var(--text-muted)]">
                  <span>Recent done · {summary.recentDoneThreads.length}</span>
                </div>
                <div className="space-y-1">
                  {summary.recentDoneThreads.slice(0, 4).map((item) => (
                    <RadarThreadCard
                      key={item.thread.id}
                      item={item}
                      showProject={isPrimary}
                      soleProjectPathOfBot={soleProjectPathOfBot}
                      onOpenThread={onOpenThread}
                      onOpenProject={onOpenProject}
                      onRefreshWorkspaces={onRefreshWorkspaces}
                    />
                  ))}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </aside>
  );
};

const RadarThreadCard: React.FC<{
  item: EnrichedThread;
  showProject: boolean;
  soleProjectPathOfBot: (bot: Pick<DesktopBot, 'project'> | null | undefined) => string | null;
  onOpenThread: (threadId: string) => void;
  onOpenProject: (projectId: string) => void;
  onRefreshWorkspaces: () => void;
}> = ({ item, showProject, soleProjectPathOfBot, onOpenThread, onOpenProject, onRefreshWorkspaces }) => {
  const look = PIPELINE_STAGES[item.stage];
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onOpenThread(item.thread.id)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpenThread(item.thread.id);
        }
      }}
      className="cursor-pointer rounded-xl bg-[var(--bg-surface)] p-2.5 ring-1 ring-[var(--border-default)] transition-colors duration-75 outline-none hover:ring-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--text-primary)]/40"
    >
      <div className="flex items-start gap-1.5">
        <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${look.dot}`} />
        <span className="line-clamp-2 flex-1 text-[12.5px] font-medium leading-snug text-[var(--text-primary)]">
          {item.thread.title || 'New thread'}
        </span>
        <span className="shrink-0 text-[10.5px] tabular-nums text-[var(--text-muted)]">
          {formatShortTime(new Date(item.activityAt))}
        </span>
      </div>
      <p
        className={`mt-1 line-clamp-2 text-[11.5px] leading-snug ${
          item.stage === 'needs'
            ? 'text-amber-600 dark:text-amber-200/85'
            : item.stage === 'working'
              ? 'text-sky-600 dark:text-sky-300/85'
              : 'text-[var(--text-secondary)]'
        }`}
      >
        <EnrichedThreadPreview item={item} />
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {showProject && (
          <ProjectChip
            name={item.projectName}
            path={item.projectPath}
            onClick={() => onOpenProject(item.projectId)}
          />
        )}
        {item.isRemoteMirror && item.machineName && (
          <span className="inline-flex items-center gap-1 rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] ring-1 ring-white/[0.08]">
            <Laptop size={9} />
            {item.machineName}
          </span>
        )}
        {item.change && <ChangeStatusPill change={item.change} compact />}
        {!showProject && (
          <StarterBadge
            starter={item.starter}
            projectPath={item.starter.kind === 'bot' ? soleProjectPathOfBot(item.starter.bot) : null}
            compact
          />
        )}
      </div>
      {item.change && item.change.isReadyToShip && (
        <div className="mt-2 flex items-center gap-1 border-t border-[var(--border-subtle)] pt-2">
          <ViewChangeButton change={item.change} compact />
          <ShipChangeButton
            change={item.change}
            ownerThreadId={item.changeOwnerThreadId}
            eligibility={item.shipEligibility}
            remoteShipTarget={item.remoteShipTarget}
            threadStatus={item.thread.status}
            lastRunCompletedAt={item.thread.summary.lastAgentRun?.completedAt ?? null}
            onOpenThread={onOpenThread}
            onShipped={onRefreshWorkspaces}
            compact
          />
        </div>
      )}
    </div>
  );
};
