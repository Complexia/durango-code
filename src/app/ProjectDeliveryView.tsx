import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowUpRight,
  Bot,
  Columns3,
  Crown,
  GitBranch,
  GitMerge,
  Layers,
  Library,
  List,
  MessagesSquare,
  Pin,
  Plus,
  RefreshCw,
} from 'lucide-react';
import { toast } from 'sonner';
import type { Thread } from '../store';
import { botIsWorking, relativeBotTime, type DesktopBot } from './bots';
import { BotNeedsYouPanel, type UserActionHandlers } from './BotNeedsYou';
import {
  computeBotWorkSummary,
  projectStarterFilters,
  type CommandCenterProject,
  type EnrichedThread,
  type ProjectHealth,
  type SettleLandedCandidate,
  type ThreadPipelineStage,
} from './commandCenter';
import {
  BotFaceMini,
  ChangeStatusPill,
  EnrichedThreadPreview,
  PIPELINE_STAGES,
  ShipChangeButton,
  StarterBadge,
  ViewChangeButton,
} from './CommandCenterPrimitives';
import type { SidebarV2Actions } from './SidebarV2';
import type { RemoteSyncBatchResult } from './useWorkspaceStatuses';
import { SourceBranchesDialog } from './SourceBranchesDialog';
import { formatShortTime } from './time';

export type ProjectPageTab = 'work' | 'changes' | 'bots' | 'library';

const PIPELINE_CARDS: readonly ThreadPipelineStage[] = ['needs', 'working', 'ready', 'done', 'settled'];
const BOARD_COLUMNS: readonly ThreadPipelineStage[] = ['working', 'needs', 'ready', 'done'];

export const ProjectDeliveryTabs: React.FC<{
  project: CommandCenterProject;
  enrichedThreads: EnrichedThread[];
  health: ProjectHealth;
  projectBots: DesktopBot[];
  allEnrichedItems: EnrichedThread[];
  soleProjectPathOfBot: (bot: Pick<DesktopBot, 'project'> | null | undefined) => string | null;
  viewMode: 'list' | 'board';
  onChangeViewMode: (mode: 'list' | 'board') => void;
  threadActions: SidebarV2Actions;
  userActionHandlers?: UserActionHandlers;
  onSettleLanded: (candidates: SettleLandedCandidate[]) => void;
  onOpenThread: (threadId: string) => void;
  /** Opens a thread only if it exists locally/mirrored here; returns false otherwise (for BotNeedsYouPanel). */
  onOpenThreadIfHere: (threadId: string) => boolean;
  onOpenBot: (botId: string) => void;
  onRequestNewBot: () => void;
  onRefreshWorkspaces: () => void;
  onRefreshRemoteMany: (threads: readonly Thread[]) => Promise<RemoteSyncBatchResult>;
  renderLibrary: () => React.ReactNode;
}> = ({
  project,
  enrichedThreads,
  health,
  projectBots,
  allEnrichedItems,
  soleProjectPathOfBot,
  viewMode,
  onChangeViewMode,
  threadActions,
  userActionHandlers,
  onSettleLanded,
  onOpenThread,
  onOpenThreadIfHere,
  onOpenBot,
  onRequestNewBot,
  onRefreshWorkspaces,
  onRefreshRemoteMany,
  renderLibrary,
}) => {
  const [tab, setTab] = useState<ProjectPageTab>('work');
  const [stageFilter, setStageFilter] = useState<ThreadPipelineStage | null>(null);
  const [starterFilter, setStarterFilter] = useState<string>('all');
  const [groupByBot, setGroupByBot] = useState(false);
  const [branchProject, setBranchProject] = useState<string>();
  const [refreshingChanges, setRefreshingChanges] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  const starterOptions = useMemo(() => projectStarterFilters(enrichedThreads), [enrichedThreads]);

  const counts = useMemo<Record<ThreadPipelineStage, number>>(
    () => ({
      needs: enrichedThreads.filter((item) => item.stage === 'needs').length,
      working: health.working,
      ready: health.ready,
      done: health.done,
      draft: health.drafts,
      snoozed: health.snoozed,
      settled: health.settled,
    }),
    [enrichedThreads, health]
  );

  const landedUnsettled = useMemo(
    () => enrichedThreads.filter((item) => item.stage === 'done' && item.change?.isLanded && !item.changeOwnerAmbiguous),
    [enrichedThreads]
  );

  const projectChanges = useMemo(() => {
    const seenChangeIds = new Set<string>();
    const list: EnrichedThread[] = [];
    const sorted = [...enrichedThreads]
      .filter((item) => item.change !== null)
      .sort(
        (a, b) =>
          Number(b.shipEligibility.eligible) - Number(a.shipEligibility.eligible) ||
          Number(b.change?.isReadyToShip ?? false) - Number(a.change?.isReadyToShip ?? false) ||
          b.activityAt - a.activityAt
      );
    for (const item of sorted) {
      const cid = item.change!.changeId;
      if (seenChangeIds.has(cid)) continue;
      seenChangeIds.add(cid);
      list.push(item);
    }
    return list;
  }, [enrichedThreads]);

  const openChangeCount = useMemo(
    () => projectChanges.filter((item) => item.change?.isReadyToShip).length,
    [projectChanges]
  );

  const filteredListItems = useMemo(() => {
    let base: EnrichedThread[];
    if (stageFilter === 'settled') base = enrichedThreads.filter((item) => item.stage === 'settled');
    else if (stageFilter === 'snoozed') base = enrichedThreads.filter((item) => item.stage === 'snoozed');
    else if (stageFilter) base = enrichedThreads.filter((item) => item.stage === stageFilter);
    else base = enrichedThreads.filter((item) => item.stage !== 'settled' && item.stage !== 'snoozed' && item.stage !== 'draft');

    if (starterFilter !== 'all') {
      base = base.filter((item) => item.starterKey === starterFilter);
    }
    return base;
  }, [enrichedThreads, stageFilter, starterFilter]);

  const boardColumns = useMemo(() => {
    const open = enrichedThreads.filter(
      (item) =>
        item.stage !== 'settled' &&
        item.stage !== 'snoozed' &&
        item.stage !== 'draft' &&
        (starterFilter === 'all' || item.starterKey === starterFilter)
    );
    return BOARD_COLUMNS.map((stage) => ({
      stage,
      items: open.filter((item) => item.stage === stage),
    }));
  }, [enrichedThreads, starterFilter]);

  const groupedByStarter = useMemo(() => {
    if (!groupByBot) return null;
    const map = new Map<string, { key: string; label: string; starter: EnrichedThread['starter']; items: EnrichedThread[] }>();
    for (const item of filteredListItems) {
      const existing = map.get(item.starterKey);
      if (existing) existing.items.push(item);
      else map.set(item.starterKey, { key: item.starterKey, label: item.starterLabel, starter: item.starter, items: [item] });
    }
    return [...map.values()].sort((a, b) => b.items.length - a.items.length || a.label.localeCompare(b.label));
  }, [filteredListItems, groupByBot]);

  const starterPathOf = (item: EnrichedThread) => {
    if (item.starter.kind !== 'bot' || !item.starter.bot) return null;
    if (item.starter.bot.project?.key && item.starter.bot.project.key === project.key) {
      return projectBots.length === 1 ? project.path : null;
    }
    return soleProjectPathOfBot(item.starter.bot);
  };

  const triggerSettleLanded = () => {
    const candidates: SettleLandedCandidate[] = landedUnsettled
      .filter((item) => Boolean(item.change?.changeId))
      .map((item) => ({ threadId: item.thread.id, expectedChangeId: item.change!.changeId }));
    onSettleLanded(candidates);
  };

  const refreshChangesFromSource = async () => {
    if (refreshingChanges) return;
    setRefreshingChanges(true);
    setSyncError(null);
    try {
      const threadsToSync = projectChanges
        .filter((item) => Boolean(item.thread.durangoWorkspace?.path))
        .map((item) => item.thread);
      // Never trigger an overwriting local poll after Source refresh: refreshRemoteMany
      // already updates the status map and caches authoritative terminal statuses.
      const result = await onRefreshRemoteMany(threadsToSync);
      if (result.failed > 0) {
        const msg =
          result.succeeded > 0
            ? `Synced ${result.succeeded}/${result.total} changes (${result.failed} failed: ${result.firstError ?? 'Source lookup error'})`
            : result.firstError ?? 'Could not reach Durango Source to sync change statuses.';
        setSyncError(msg);
        toast.error('Some changes failed to sync from Durango Source', { description: result.firstError ?? undefined });
      } else if (result.total > 0) {
        toast.success(`Synced ${result.succeeded} change${result.succeeded === 1 ? '' : 's'} from Durango Source`);
      }
    } finally {
      setRefreshingChanges(false);
    }
  };

  const openCount = counts.needs + counts.working + counts.ready + counts.done;

  const tabs: { id: ProjectPageTab; label: string; icon: React.ReactNode; count?: number; highlight?: boolean }[] = [
    { id: 'work', label: 'Work', icon: <MessagesSquare size={15} />, count: openCount || undefined },
    {
      id: 'changes',
      label: 'Changes',
      icon: <GitMerge size={15} />,
      count: openChangeCount || projectChanges.length || undefined,
      highlight: openChangeCount > 0,
    },
    { id: 'bots', label: 'Bots', icon: <Bot size={15} />, count: projectBots.length || undefined },
    { id: 'library', label: 'Library', icon: <Library size={15} /> },
  ];

  // Bots with un-mirrored remote requests for this project (so remote projects can answer inline!).
  const remoteRequestBots = useMemo(
    () => projectBots.filter((candidate) => (candidate.requests ?? []).some((req) => req.status !== 'resolved')),
    [projectBots]
  );

  return (
    <>
      <nav className="mt-7 flex items-end gap-1 border-b border-[var(--border-default)]" role="tablist" aria-label="Project sections">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            onClick={() => setTab(item.id)}
            aria-selected={tab === item.id}
            className={`-mb-px flex h-11 items-center gap-2 border-b-2 px-3 text-[14px] font-medium transition-colors duration-75 ${
              tab === item.id
                ? 'border-[var(--text-primary)] text-[var(--text-primary)]'
                : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            {item.icon}
            <span>{item.label}</span>
            {item.count !== undefined && (
              <span
                className={`rounded-full px-1.5 text-[11px] tabular-nums leading-[18px] ${
                  item.highlight
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : 'bg-[color-mix(in_srgb,var(--text-primary)_7%,transparent)] text-[var(--text-secondary)]'
                }`}
              >
                {item.count}
              </span>
            )}
          </button>
        ))}
      </nav>

      {tab === 'work' && (
        <div className="mt-5">
          {/* Remote requests banner (for remote-machine projects or un-mirrored bot requests) */}
          {!project.local && remoteRequestBots.length > 0 && (
            <div className="mb-4 space-y-2">
              {remoteRequestBots.map((candidate) => (
                <div key={candidate.id} className="overflow-hidden rounded-2xl bg-amber-500/[0.06] pb-2 ring-1 ring-amber-500/25">
                  <div className="flex items-center justify-between px-4 pt-2.5 text-[12px] text-amber-700 dark:text-amber-200">
                    <span className="font-medium">Waiting on you from {candidate.name}</span>
                    <button
                      type="button"
                      onClick={() => onOpenBot(candidate.id)}
                      className="inline-flex items-center gap-1 text-[11.5px] opacity-85 hover:opacity-100"
                    >
                      Open bot <ArrowUpRight size={11} />
                    </button>
                  </div>
                  <BotNeedsYouPanel
                    botId={candidate.id}
                    requests={candidate.requests}
                    handlers={userActionHandlers}
                    onOpenThread={onOpenThreadIfHere}
                  />
                </div>
              ))}
            </div>
          )}

          {enrichedThreads.length === 0 ? (
            <div className="rounded-2xl bg-[var(--bg-raised)] px-5 py-7 text-center ring-1 ring-[var(--border-default)]">
              {!project.local ? (
                <>
                  <div className="text-[13.5px] font-medium text-[var(--text-primary)]">Runs on another machine</div>
                  <p className="mt-1 text-[12.5px] text-[var(--text-muted)]">
                    No mirrored threads from that machine are synced here right now. Message {projectBots[0]?.name ?? 'its bot'} above, or pair the machine in Settings → Remote Control to mirror live threads.
                  </p>
                </>
              ) : (
                <>
                  <div className="text-[13.5px] font-medium text-[var(--text-primary)]">No threads yet</div>
                  <p className="mt-1 text-[12.5px] text-[var(--text-muted)]">
                    Start a new thread, or ask {projectBots[0]?.name ?? 'a bot'} above to kick off work in this project.
                  </p>
                </>
              )}
            </div>
          ) : (
            <>
              {/* 5 Delivery Pipeline stage filter cards */}
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5" role="radiogroup" aria-label="Filter by stage">
                {PIPELINE_CARDS.map((stage) => {
                  const look = PIPELINE_STAGES[stage];
                  const active = stageFilter === stage;
                  const count = counts[stage];
                  return (
                    <button
                      key={stage}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setStageFilter(active ? null : stage)}
                      className={`min-w-0 rounded-2xl px-3.5 py-3 text-left ring-1 transition duration-100 ${look.tint} ${
                        active ? 'ring-2 ring-[var(--text-primary)]/40' : `${look.ring} hover:ring-[var(--border-strong)]`
                      } ${stageFilter && !active ? 'opacity-55 hover:opacity-90' : ''}`}
                    >
                      <div className="flex items-center gap-1.5">
                        <span className={`h-1.5 w-1.5 rounded-full ${count > 0 ? look.dot : 'bg-[var(--text-muted)] opacity-50'}`} />
                        <span className="truncate text-[12px] text-[var(--text-secondary)]">{look.card}</span>
                      </div>
                      <div className={`mt-1.5 text-[24px] font-semibold leading-none tabular-nums ${count > 0 ? look.text : 'text-[var(--text-muted)]'}`}>
                        {count}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Controls bar: Starter filter pills + Group by bot + Board/List toggle + Settle landed */}
              <div className="mt-4 flex flex-wrap items-center gap-2">
                {/* Filter by bot / starter */}
                <div className="flex min-w-0 flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setStarterFilter('all')}
                    className={`inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-[12px] font-medium transition-colors duration-75 ${
                      starterFilter === 'all'
                        ? 'bg-[color-mix(in_srgb,var(--text-primary)_12%,transparent)] text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]'
                        : 'bg-[color-mix(in_srgb,var(--text-primary)_4%,transparent)] text-[var(--text-secondary)] ring-1 ring-[var(--border-subtle)] hover:bg-[color-mix(in_srgb,var(--text-primary)_8%,transparent)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    All
                  </button>
                  {starterOptions.map((option) => {
                    const active = starterFilter === option.key;
                    return (
                      <button
                        key={option.key}
                        type="button"
                        onClick={() => setStarterFilter(active ? 'all' : option.key)}
                        className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] transition-colors duration-75 ${
                          active
                            ? 'bg-[color-mix(in_srgb,var(--text-primary)_12%,transparent)] font-medium text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]'
                            : 'bg-[color-mix(in_srgb,var(--text-primary)_4%,transparent)] text-[var(--text-secondary)] ring-1 ring-[var(--border-subtle)] hover:bg-[color-mix(in_srgb,var(--text-primary)_8%,transparent)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {option.kind === 'bot' && option.bot && (
                          <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-[11px]">
                            <BotFaceMini
                              bot={option.bot}
                              px={13}
                              projectPath={option.bot.project?.key === project.key && projectBots.length === 1 ? project.path : soleProjectPathOfBot(option.bot)}
                            />
                          </span>
                        )}
                        <span className="max-w-[120px] truncate">{option.label}</span>
                        <span className="text-[10.5px] tabular-nums opacity-65">{option.count}</span>
                      </button>
                    );
                  })}
                </div>

                {/* Right-side view controls */}
                <div className="ml-auto flex items-center gap-1.5">
                  {landedUnsettled.length > 0 && (
                    <button
                      type="button"
                      onClick={triggerSettleLanded}
                      className="inline-flex h-7 items-center gap-1 rounded-lg bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)] px-2.5 text-[12px] font-medium text-[var(--text-secondary)] ring-1 ring-[var(--border-default)] transition-colors hover:bg-[color-mix(in_srgb,var(--text-primary)_10%,transparent)] hover:text-[var(--text-primary)]"
                    >
                      <Archive size={12} />
                      <span>Settle landed</span>
                      <span className="tabular-nums text-[var(--text-muted)]">{landedUnsettled.length}</span>
                    </button>
                  )}

                  {viewMode === 'list' && starterOptions.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setGroupByBot((current) => !current)}
                      aria-pressed={groupByBot}
                      title="Group threads by who started them"
                      className={`inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] transition-colors duration-75 ${
                        groupByBot
                          ? 'bg-[color-mix(in_srgb,var(--text-primary)_12%,transparent)] font-medium text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]'
                          : 'bg-[color-mix(in_srgb,var(--text-primary)_4%,transparent)] text-[var(--text-secondary)] ring-1 ring-[var(--border-default)] hover:bg-[color-mix(in_srgb,var(--text-primary)_8%,transparent)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <Layers size={12} />
                      <span>Group by bot</span>
                    </button>
                  )}

                  {/* Board vs List toggle */}
                  <div
                    role="group"
                    aria-label="Layout view"
                    className="inline-flex h-7 items-center rounded-lg bg-[color-mix(in_srgb,var(--text-primary)_4%,transparent)] p-0.5 ring-1 ring-[var(--border-default)]"
                  >
                    <button
                      type="button"
                      onClick={() => onChangeViewMode('list')}
                      aria-pressed={viewMode === 'list'}
                      title="List view"
                      className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium transition-colors ${
                        viewMode === 'list'
                          ? 'bg-[color-mix(in_srgb,var(--text-primary)_14%,transparent)] text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <List size={12} />
                      <span>List</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setStageFilter(null);
                        onChangeViewMode('board');
                      }}
                      aria-pressed={viewMode === 'board'}
                      title="Kanban board view"
                      className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium transition-colors ${
                        viewMode === 'board'
                          ? 'bg-[color-mix(in_srgb,var(--text-primary)_14%,transparent)] text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <Columns3 size={12} />
                      <span>Board</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Active stage filter indicator */}
              {stageFilter && (
                <div className="mt-3 flex items-center px-1 text-[12.5px] text-[var(--text-secondary)]">
                  <span>
                    Showing <span className="font-medium text-[var(--text-primary)]">{PIPELINE_STAGES[stageFilter].card}</span> · {filteredListItems.length}
                  </span>
                  <button
                    type="button"
                    onClick={() => setStageFilter(null)}
                    className="ml-auto text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    Show all open ›
                  </button>
                </div>
              )}

              {/* BOARD VIEW (Kanban) */}
              {viewMode === 'board' && !stageFilter ? (
                <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
                  {boardColumns.map(({ stage, items }) => {
                    const look = PIPELINE_STAGES[stage];
                    return (
                      <div
                        key={stage}
                        className="flex min-h-[200px] flex-col rounded-2xl bg-[var(--bg-raised)] p-2.5 ring-1 ring-[var(--border-subtle)]"
                      >
                        <div className="mb-2 flex items-center justify-between px-1.5 py-1">
                          <span className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                            <span className={`h-2 w-2 rounded-full ${items.length > 0 ? look.dot : 'bg-[var(--text-muted)] opacity-50'}`} />
                            {look.card}
                          </span>
                          <span className="rounded-full bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] px-1.5 text-[11px] tabular-nums text-[var(--text-secondary)]">
                            {items.length}
                          </span>
                        </div>

                        {items.length === 0 ? (
                          <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] px-3 py-6 text-center text-[11.5px] text-[var(--text-muted)]">
                            No threads {look.shortLabel}
                          </div>
                        ) : (
                          <div className="flex flex-col gap-2">
                            {items.map((item) => (
                              <div
                                key={item.thread.id}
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
                                className="group cursor-pointer rounded-xl bg-[var(--bg-surface)] p-3 ring-1 ring-[var(--border-default)] transition-colors duration-75 outline-none hover:ring-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--text-primary)]/40"
                              >
                                <div className="flex items-start gap-1.5">
                                  {item.thread.pinnedAt && <Pin size={11} className="mt-1 shrink-0 text-[var(--text-muted)]" />}
                                  <span className="line-clamp-2 flex-1 text-[13px] font-medium leading-snug text-[var(--text-primary)]">
                                    {item.thread.title || 'New thread'}
                                  </span>
                                </div>

                                <p
                                  className={`mt-1 line-clamp-2 text-[12px] leading-snug ${
                                    item.stage === 'needs'
                                      ? 'text-amber-600 dark:text-amber-200/85'
                                      : item.stage === 'working'
                                        ? 'text-sky-600 dark:text-sky-300/85'
                                        : 'text-[var(--text-secondary)]'
                                  }`}
                                >
                                  <EnrichedThreadPreview item={item} />
                                </p>

                                {item.change && (
                                  <div className="mt-2">
                                    <ChangeStatusPill change={item.change} compact />
                                  </div>
                                )}

                                <div className="mt-2.5 flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                                  <StarterBadge starter={item.starter} projectPath={starterPathOf(item)} compact />
                                  <span className="shrink-0 tabular-nums">{formatShortTime(new Date(item.activityAt))}</span>
                                </div>

                                {(item.change || item.stage === 'done') && (
                                  <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-[var(--border-subtle)] pt-2">
                                    {item.change && <ViewChangeButton change={item.change} compact />}
                                    {item.change && item.change.isReadyToShip && (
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
                                    )}
                                    <button
                                      type="button"
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        threadActions.settleThread(item.thread.id);
                                      }}
                                      className="ml-auto rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[color-mix(in_srgb,var(--text-primary)_8%,transparent)] hover:text-[var(--text-primary)]"
                                    >
                                      Settle
                                    </button>
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                /* LIST VIEW */
                <div className="mt-3">
                  {filteredListItems.length === 0 ? (
                    <p className="px-1 py-6 text-[13px] text-[var(--text-muted)]">
                      {stageFilter
                        ? `No threads ${PIPELINE_STAGES[stageFilter].label}.`
                        : starterFilter !== 'all'
                          ? 'No open threads for this filter.'
                          : 'Nothing open — every thread is snoozed or settled.'}
                    </p>
                  ) : groupedByStarter ? (
                    <div className="space-y-5">
                      {groupedByStarter.map((group) => (
                        <div key={group.key}>
                          <div className="mb-1 flex items-center gap-2 px-2 text-[12px] font-medium text-[var(--text-secondary)]">
                            <StarterBadge
                              starter={group.starter}
                              projectPath={group.starter.kind === 'bot' ? soleProjectPathOfBot(group.starter.bot) : null}
                            />
                            <span className="text-[var(--text-muted)]">· {group.items.length}</span>
                          </div>
                          <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl bg-[var(--bg-raised)] ring-1 ring-[var(--border-default)]">
                            {group.items.map((item) => (
                              <PipelineThreadRow
                                key={item.thread.id}
                                item={item}
                                starterProjectPath={starterPathOf(item)}
                                actions={threadActions}
                                onOpen={() => onOpenThread(item.thread.id)}
                                onShipped={onRefreshWorkspaces}
                              />
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl bg-[var(--bg-raised)] ring-1 ring-[var(--border-default)]">
                      {filteredListItems.map((item) => (
                        <PipelineThreadRow
                          key={item.thread.id}
                          item={item}
                          starterProjectPath={starterPathOf(item)}
                          actions={threadActions}
                          onOpen={() => onOpenThread(item.thread.id)}
                          onShipped={onRefreshWorkspaces}
                        />
                      ))}
                    </div>
                  )}

                  <div className="mt-2 flex flex-wrap items-center gap-3 px-1">
                    {!stageFilter && counts.snoozed > 0 && (
                      <button
                        type="button"
                        onClick={() => setStageFilter('snoozed')}
                        className="py-1.5 text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        {counts.snoozed} snoozed ›
                      </button>
                    )}
                    {!stageFilter && counts.draft > 0 && (
                      <button
                        type="button"
                        onClick={() => setStageFilter('draft')}
                        className="py-1.5 text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        {counts.draft} empty draft{counts.draft === 1 ? '' : 's'} ›
                      </button>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {tab === 'changes' && (
        <div className="mt-5">
          {project.local && project.path && branchProject === project.id && <SourceBranchesDialog
            key={project.path} projectPath={project.path} repoId={project.repoId ?? undefined}
            onClose={() => setBranchProject(undefined)} />}
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="mr-auto text-[12.5px] text-[var(--text-secondary)]">
              {openChangeCount > 0
                ? `${openChangeCount} open change${openChangeCount === 1 ? '' : 's'} in this project`
                : 'Changes tracked across this project’s workspaces'}
            </div>
            {project.local && project.path && <button type="button" aria-haspopup="dialog"
              className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-[var(--bg-raised)] px-2.5 text-[12px] ring-1 ring-[var(--border-default)] hover:bg-[var(--bg-hover)]"
              onClick={() => setBranchProject(project.id)}>
              <GitBranch size={13} /> Source branches
            </button>}
            <button
              type="button"
              disabled={refreshingChanges || projectChanges.length === 0}
              onClick={() => void refreshChangesFromSource()}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)] px-2.5 text-[12px] text-[var(--text-secondary)] ring-1 ring-[var(--border-default)] hover:bg-[color-mix(in_srgb,var(--text-primary)_10%,transparent)] hover:text-[var(--text-primary)] disabled:opacity-45"
            >
              <RefreshCw size={12} className={refreshingChanges ? 'animate-spin' : ''} />
              <span>Sync status</span>
            </button>
          </div>
          {syncError && (
            <div
              role="alert"
              className="mb-3 flex items-center gap-2 rounded-xl bg-amber-500/10 px-3.5 py-2 text-[12px] text-amber-700 dark:text-amber-200 ring-1 ring-amber-500/25"
            >
              <AlertTriangle size={13} className="shrink-0" />
              <span className="min-w-0 flex-1">{syncError}</span>
            </div>
          )}
          {projectChanges.length === 0 ? (
            <div className="rounded-2xl bg-[var(--bg-raised)] px-5 py-8 text-center ring-1 ring-[var(--border-default)]">
              <div className="text-[13.5px] font-medium text-[var(--text-primary)]">No active changes tracked yet</div>
              <p className="mt-1 text-[12.5px] text-[var(--text-muted)]">
                Changes opened in Durango workspaces (`durango-code change create`) appear here automatically with check status and one-click shipping.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-2xl bg-[var(--bg-raised)] ring-1 ring-[var(--border-default)]">
              {projectChanges.map((item) => {
                const change = item.change!;
                return (
                  <div
                    key={`${item.thread.id}:${change.changeId}`}
                    className="flex flex-wrap items-center gap-3 px-4 py-3 transition-colors hover:bg-[color-mix(in_srgb,var(--text-primary)_3%,transparent)]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <ChangeStatusPill change={change} />
                        <span className="truncate text-[13.5px] font-medium text-[var(--text-primary)]">
                          {change.title || item.thread.title || change.changeId}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                        <span className="truncate"><EnrichedThreadPreview item={item} /></span>
                        {change.checkedTargets.length > 0 && (
                          <span className="shrink-0 text-[11px] text-emerald-600 dark:text-emerald-300/85">
                            · checks passed ({change.checkedTargets.join(', ')})
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <ViewChangeButton change={change} />
                      {change.isReadyToShip && (
                        <ShipChangeButton
                          change={change}
                          ownerThreadId={item.changeOwnerThreadId}
                          eligibility={item.shipEligibility}
                          remoteShipTarget={item.remoteShipTarget}
                          threadStatus={item.thread.status}
                          lastRunCompletedAt={item.thread.summary.lastAgentRun?.completedAt ?? null}
                          onOpenThread={onOpenThread}
                          onShipped={onRefreshWorkspaces}
                        />
                      )}
                      <button
                        type="button"
                        onClick={() => onOpenThread(item.thread.id)}
                        className="inline-flex h-7 items-center gap-1 rounded-md bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)] px-2.5 text-[12px] text-[var(--text-secondary)] ring-1 ring-[var(--border-default)] hover:bg-[color-mix(in_srgb,var(--text-primary)_10%,transparent)] hover:text-[var(--text-primary)]"
                      >
                        Open thread <ArrowUpRight size={11} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === 'bots' && (
        <div className="mt-5">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {projectBots.map((candidate) => {
              const summary = computeBotWorkSummary({ bot: candidate, allItems: allEnrichedItems, scope: 'bot' });
              const working = botIsWorking(candidate);
              return (
                <div
                  key={candidate.id}
                  className="flex flex-col rounded-2xl bg-[var(--bg-raised)] p-4 ring-1 ring-[var(--border-default)] transition-colors hover:bg-[var(--bg-surface)]"
                >
                  <div className="flex items-start gap-3">
                    <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] text-[17px] ring-1 ring-[var(--border-default)]">
                      <BotFaceMini bot={candidate} px={22} projectPath={projectBots.length === 1 ? project.path : null} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[14px] font-semibold text-[var(--text-primary)]">{candidate.name}</span>
                        {candidate.projectPrimary && (
                          <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-amber-500/15 px-1.5 text-[10px] font-medium leading-[16px] text-amber-600 dark:text-amber-300 ring-1 ring-amber-500/25">
                            <Crown size={9} /> Primary
                          </span>
                        )}
                        {working && <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-sky-500" />}
                      </div>
                      <div className="mt-0.5 line-clamp-2 text-[12px] text-[var(--text-secondary)]">
                        {candidate.job?.trim() || 'Project assistant'}
                      </div>
                    </div>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px]">
                    {candidate.needsYou && (
                      <span className={`rounded-full px-2 py-0.5 font-medium ring-1 ${PIPELINE_STAGES.needs.pillBg}`}>
                        Needs you
                      </span>
                    )}
                    {summary.readyCount > 0 && (
                      <span className={`rounded-full px-2 py-0.5 font-medium ring-1 ${PIPELINE_STAGES.ready.pillBg}`}>
                        {summary.readyCount} ready to ship
                      </span>
                    )}
                    {summary.workingCount > 0 && (
                      <span className={`rounded-full px-2 py-0.5 font-medium ring-1 ${PIPELINE_STAGES.working.pillBg}`}>
                        {summary.workingCount} working
                      </span>
                    )}
                    <span className="ml-auto text-[var(--text-muted)]">Active {relativeBotTime(candidate.lastActivityAt)}</span>
                  </div>

                  <div className="mt-3 flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                    <button
                      type="button"
                      onClick={() => onOpenBot(candidate.id)}
                      className="inline-flex h-7 items-center gap-1 rounded-lg bg-[color-mix(in_srgb,var(--text-primary)_8%,transparent)] px-2.5 text-[12px] font-medium text-[var(--text-primary)] ring-1 ring-[var(--border-default)] hover:bg-[color-mix(in_srgb,var(--text-primary)_13%,transparent)]"
                    >
                      Open chat <ArrowUpRight size={12} />
                    </button>
                  </div>
                </div>
              );
            })}
            {(project.local || project.key) && !project.isUnassigned && (
              <button
                type="button"
                onClick={onRequestNewBot}
                className="flex min-h-[120px] flex-col items-center justify-center gap-1.5 rounded-2xl border border-dashed border-[var(--border-default)] bg-[color-mix(in_srgb,var(--text-primary)_2%,transparent)] p-4 text-[13px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)] hover:text-[var(--text-primary)]"
              >
                <Plus size={16} />
                <span>Add specialist bot</span>
              </button>
            )}
          </div>
        </div>
      )}

      {tab === 'library' && <div className="-mx-3.5">{renderLibrary()}</div>}
    </>
  );
};

const PipelineThreadRow: React.FC<{
  item: EnrichedThread;
  starterProjectPath: string | null;
  actions: SidebarV2Actions;
  onOpen: () => void;
  onShipped: () => void;
}> = ({ item, starterProjectPath, actions, onOpen, onShipped }) => {
  const { thread, stage, change, starter, preview } = item;
  const look = PIPELINE_STAGES[stage];
  const model = actions.modelLabel(thread);
  const unseen = Boolean(thread.finishedUnseenAt);

  const quick = (label: string, run: () => void) => (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        run();
      }}
      className="rounded-md px-2 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[color-mix(in_srgb,var(--text-primary)_9%,transparent)] hover:text-[var(--text-primary)]"
    >
      {label}
    </button>
  );

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      }}
      className="group flex cursor-pointer items-center gap-3 px-3.5 py-2.5 outline-none transition-colors duration-75 hover:bg-[color-mix(in_srgb,var(--text-primary)_4%,transparent)] focus-visible:bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)]"
    >
      <span className={`h-2 w-2 shrink-0 rounded-full ${look.dot}`} aria-label={look.card} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          {thread.pinnedAt && <Pin size={11} className="shrink-0 text-[var(--text-muted)]" />}
          <span className={`truncate text-[14px] ${unseen || stage === 'needs' ? 'font-medium text-[var(--text-primary)]' : 'text-[var(--text-primary)]'}`}>
            {thread.title || 'New thread'}
          </span>
          {item.machineName && (
            <span className="rounded bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
              {item.machineName}
            </span>
          )}
          {change && <ChangeStatusPill change={change} compact />}
        </div>
        <div
          className={`mt-0.5 truncate text-[12.5px] ${
            stage === 'needs'
              ? 'text-amber-600 dark:text-amber-200/85'
              : stage === 'working'
                ? 'text-sky-600 dark:text-sky-300/85'
                : 'text-[var(--text-secondary)]'
          }`}
        >
          {preview}
          {model ? <span className="text-[var(--text-muted)]"> · {model}</span> : null}
        </div>
      </div>

      {/* Inline change actions (keyboard reachable via group-focus-within as well as hover) */}
      <div className="flex shrink-0 items-center gap-1">
        {change && <ViewChangeButton change={change} compact />}
        {change && change.isReadyToShip && (
          <ShipChangeButton
            change={change}
            ownerThreadId={item.changeOwnerThreadId}
            eligibility={item.shipEligibility}
            remoteShipTarget={item.remoteShipTarget}
            threadStatus={thread.status}
            lastRunCompletedAt={thread.summary.lastAgentRun?.completedAt ?? null}
            onOpenThread={() => onOpen()}
            onShipped={onShipped}
            compact
          />
        )}
        <div className="hidden items-center gap-0.5 group-hover:flex group-focus-within:flex">
          {thread.pinnedAt ? quick('Unpin', () => actions.unpinThread(thread.id)) : quick('Pin', () => actions.pinThread(thread.id))}
          {!thread.settledAt && (thread.snoozedAt ? quick('Wake', () => actions.unsnoozeThread(thread.id)) : quick('Snooze', () => actions.snoozeThread(thread.id)))}
          {thread.settledAt ? quick('Reopen', () => actions.unsettleThread(thread.id)) : quick('Settle', () => actions.settleThread(thread.id))}
        </div>
      </div>

      <div className="hidden w-24 shrink-0 sm:block">
        <StarterBadge starter={starter} projectPath={starterProjectPath} compact />
      </div>
      <span className="w-11 shrink-0 text-right text-[12px] tabular-nums text-[var(--text-muted)]">
        {formatShortTime(new Date(item.activityAt))}
      </span>
    </div>
  );
};
