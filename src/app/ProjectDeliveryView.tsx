import React, { useMemo, useState } from 'react';
import {
  Archive,
  ArrowUpRight,
  Bot,
  Columns3,
  Crown,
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
  type ThreadPipelineStage,
} from './commandCenter';
import {
  BotFaceMini,
  ChangeStatusPill,
  PIPELINE_STAGES,
  ShipChangeButton,
  StarterBadge,
  ViewChangeButton,
} from './CommandCenterPrimitives';
import type { SidebarV2Actions } from './SidebarV2';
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
  onOpenThread: (threadId: string) => void;
  onOpenBot: (botId: string) => void;
  onRequestNewBot: () => void;
  onRefreshWorkspaces: () => void;
  onRefreshRemoteChange: (thread: Thread) => Promise<unknown>;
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
  onOpenThread,
  onOpenBot,
  onRequestNewBot,
  onRefreshWorkspaces,
  onRefreshRemoteChange,
  renderLibrary,
}) => {
  const [tab, setTab] = useState<ProjectPageTab>('work');
  const [stageFilter, setStageFilter] = useState<ThreadPipelineStage | null>(null);
  const [starterFilter, setStarterFilter] = useState<string>('all');
  const [groupByBot, setGroupByBot] = useState(false);
  const [refreshingChanges, setRefreshingChanges] = useState(false);

  const starterOptions = useMemo(() => projectStarterFilters(enrichedThreads), [enrichedThreads]);

  const counts = useMemo<Record<ThreadPipelineStage, number>>(
    () => ({
      needs: enrichedThreads.filter((item) => item.stage === 'needs').length,
      working: health.working,
      ready: health.ready,
      done: health.done,
      snoozed: health.snoozed,
      settled: health.settled,
    }),
    [enrichedThreads, health]
  );

  const landedUnsettled = useMemo(
    () => enrichedThreads.filter((item) => item.stage === 'done' && item.change?.isLanded),
    [enrichedThreads]
  );

  const projectChanges = useMemo(
    () =>
      enrichedThreads
        .filter((item) => item.change !== null)
        .sort(
          (a, b) =>
            Number(b.change?.isReadyToShip ?? false) - Number(a.change?.isReadyToShip ?? false) ||
            b.activityAt - a.activityAt
        ),
    [enrichedThreads]
  );

  const openChangeCount = useMemo(
    () => projectChanges.filter((item) => item.change?.isReadyToShip).length,
    [projectChanges]
  );

  const filteredListItems = useMemo(() => {
    let base: EnrichedThread[];
    if (stageFilter === 'settled') base = enrichedThreads.filter((item) => item.stage === 'settled');
    else if (stageFilter === 'snoozed') base = enrichedThreads.filter((item) => item.stage === 'snoozed');
    else if (stageFilter) base = enrichedThreads.filter((item) => item.stage === stageFilter);
    else base = enrichedThreads.filter((item) => item.stage !== 'settled' && item.stage !== 'snoozed');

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

  const settleLanded = () => {
    if (!landedUnsettled.length) return;
    for (const item of landedUnsettled) threadActions.settleThread(item.thread.id);
    toast.success(`Settled ${landedUnsettled.length} landed thread${landedUnsettled.length === 1 ? '' : 's'}`);
  };

  const refreshChangesFromSource = async () => {
    if (refreshingChanges) return;
    setRefreshingChanges(true);
    try {
      await Promise.all(projectChanges.slice(0, 20).map((item) => onRefreshRemoteChange(item.thread)));
      onRefreshWorkspaces();
    } finally {
      setRefreshingChanges(false);
    }
  };

  const openCount = counts.needs + counts.working + counts.ready + counts.done;

  const tabs: { id: ProjectPageTab; label: string; icon: React.ReactNode; count?: number; highlight?: boolean }[] = [
    { id: 'work', label: 'Work', icon: <MessagesSquare size={15} />, count: openCount || undefined },
    { id: 'changes', label: 'Changes', icon: <GitMerge size={15} />, count: openChangeCount || projectChanges.length || undefined, highlight: openChangeCount > 0 },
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
      <nav className="mt-7 flex items-end gap-1 border-b border-white/[0.07]" role="tablist" aria-label="Project sections">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            onClick={() => setTab(item.id)}
            aria-selected={tab === item.id}
            className={`-mb-px flex h-11 items-center gap-2 border-b-2 px-3 text-[14px] font-medium transition-colors duration-75 ${
              tab === item.id
                ? 'border-neutral-100 text-neutral-50'
                : 'border-transparent text-neutral-500 hover:text-neutral-200'
            }`}
          >
            {item.icon}
            <span>{item.label}</span>
            {item.count !== undefined && (
              <span
                className={`rounded-full px-1.5 text-[11px] tabular-nums leading-[18px] ${
                  item.highlight ? 'bg-emerald-400/15 text-emerald-300' : 'bg-white/[0.06] text-neutral-400'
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
                <div key={candidate.id} className="overflow-hidden rounded-2xl bg-amber-400/[0.04] pb-2 ring-1 ring-amber-400/20">
                  <div className="flex items-center justify-between px-4 pt-2.5 text-[12px] text-amber-200">
                    <span className="font-medium">Waiting on you from {candidate.name}</span>
                    <button
                      type="button"
                      onClick={() => onOpenBot(candidate.id)}
                      className="inline-flex items-center gap-1 text-[11.5px] text-amber-300/80 hover:text-amber-100"
                    >
                      Open bot <ArrowUpRight size={11} />
                    </button>
                  </div>
                  <BotNeedsYouPanel
                    botId={candidate.id}
                    requests={candidate.requests}
                    handlers={userActionHandlers}
                    onOpenThread={(tid) => {
                      onOpenThread(tid);
                      return true;
                    }}
                  />
                </div>
              ))}
            </div>
          )}

          {enrichedThreads.length === 0 ? (
            <div className="rounded-2xl bg-white/[0.025] px-5 py-7 text-center ring-1 ring-white/[0.06]">
              {!project.local ? (
                <>
                  <div className="text-[13.5px] font-medium text-neutral-200">Runs on another machine</div>
                  <p className="mt-1 text-[12.5px] text-neutral-500">
                    No mirrored threads from that machine are synced here right now. Message {projectBots[0]?.name ?? 'its bot'} above, or pair the machine in Settings → Remote Control to mirror live threads.
                  </p>
                </>
              ) : (
                <>
                  <div className="text-[13.5px] font-medium text-neutral-200">No threads yet</div>
                  <p className="mt-1 text-[12.5px] text-neutral-500">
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
                        active ? 'ring-2 ring-white/40 brightness-110' : `${look.ring} hover:brightness-125`
                      } ${stageFilter && !active ? 'opacity-55 hover:opacity-90' : ''}`}
                    >
                      <div className="flex items-center gap-1.5">
                        <span className={`h-1.5 w-1.5 rounded-full ${count > 0 ? look.dot : 'bg-neutral-600'}`} />
                        <span className="truncate text-[12px] text-neutral-400">{look.card}</span>
                      </div>
                      <div className={`mt-1.5 text-[24px] font-semibold leading-none tabular-nums ${count > 0 ? look.text : 'text-neutral-500'}`}>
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
                        ? 'bg-white/[0.11] text-white ring-1 ring-white/[0.16]'
                        : 'bg-white/[0.03] text-neutral-400 ring-1 ring-white/[0.06] hover:bg-white/[0.06] hover:text-neutral-200'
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
                            ? 'bg-white/[0.11] font-medium text-white ring-1 ring-white/[0.16]'
                            : 'bg-white/[0.03] text-neutral-400 ring-1 ring-white/[0.06] hover:bg-white/[0.06] hover:text-neutral-200'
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
                        <span className="text-[10.5px] tabular-nums opacity-60">{option.count}</span>
                      </button>
                    );
                  })}
                </div>

                {/* Right-side view controls */}
                <div className="ml-auto flex items-center gap-1.5">
                  {landedUnsettled.length > 0 && (
                    <button
                      type="button"
                      onClick={settleLanded}
                      className="inline-flex h-7 items-center gap-1 rounded-lg bg-white/[0.045] px-2.5 text-[12px] font-medium text-neutral-300 ring-1 ring-white/[0.08] transition-colors hover:bg-white/[0.09] hover:text-white"
                    >
                      <Archive size={12} />
                      <span>Settle landed</span>
                      <span className="tabular-nums text-neutral-400">{landedUnsettled.length}</span>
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
                          ? 'bg-white/[0.1] font-medium text-white ring-1 ring-white/[0.16]'
                          : 'bg-white/[0.03] text-neutral-400 ring-1 ring-white/[0.07] hover:bg-white/[0.07] hover:text-neutral-200'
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
                    className="inline-flex h-7 items-center rounded-lg bg-white/[0.035] p-0.5 ring-1 ring-white/[0.08]"
                  >
                    <button
                      type="button"
                      onClick={() => onChangeViewMode('list')}
                      aria-pressed={viewMode === 'list'}
                      title="List view"
                      className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium transition-colors ${
                        viewMode === 'list' ? 'bg-white/[0.12] text-white' : 'text-neutral-400 hover:text-neutral-200'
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
                        viewMode === 'board' ? 'bg-white/[0.12] text-white' : 'text-neutral-400 hover:text-neutral-200'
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
                <div className="mt-3 flex items-center px-1 text-[12.5px] text-neutral-400">
                  <span>
                    Showing <span className="font-medium text-neutral-200">{PIPELINE_STAGES[stageFilter].card}</span> · {filteredListItems.length}
                  </span>
                  <button
                    type="button"
                    onClick={() => setStageFilter(null)}
                    className="ml-auto text-neutral-400 hover:text-neutral-100"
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
                        className="flex min-h-[200px] flex-col rounded-2xl bg-white/[0.02] p-2.5 ring-1 ring-white/[0.06]"
                      >
                        <div className="mb-2 flex items-center justify-between px-1.5 py-1">
                          <span className="flex items-center gap-1.5 text-[12.5px] font-semibold text-neutral-200">
                            <span className={`h-2 w-2 rounded-full ${items.length > 0 ? look.dot : 'bg-neutral-600'}`} />
                            {look.card}
                          </span>
                          <span className="rounded-full bg-white/[0.05] px-1.5 text-[11px] tabular-nums text-neutral-400">
                            {items.length}
                          </span>
                        </div>

                        {items.length === 0 ? (
                          <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-white/[0.05] px-3 py-6 text-center text-[11.5px] text-neutral-600">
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
                                  if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault();
                                    onOpenThread(item.thread.id);
                                  }
                                }}
                                className="group cursor-pointer rounded-xl bg-white/[0.03] p-3 ring-1 ring-white/[0.07] transition-colors duration-75 hover:bg-white/[0.055] hover:ring-white/[0.13] focus-visible:ring-white/30"
                              >
                                <div className="flex items-start gap-1.5">
                                  {item.thread.pinnedAt && <Pin size={11} className="mt-1 shrink-0 text-neutral-500" />}
                                  <span className="line-clamp-2 flex-1 text-[13px] font-medium leading-snug text-neutral-100">
                                    {item.thread.title || 'New thread'}
                                  </span>
                                </div>

                                <p
                                  className={`mt-1 line-clamp-2 text-[12px] leading-snug ${
                                    item.stage === 'needs'
                                      ? 'text-amber-200/85'
                                      : item.stage === 'working'
                                        ? 'text-sky-300/85'
                                        : 'text-neutral-400'
                                  }`}
                                >
                                  {item.preview}
                                </p>

                                {item.change && (
                                  <div className="mt-2">
                                    <ChangeStatusPill change={item.change} compact />
                                  </div>
                                )}

                                <div className="mt-2.5 flex items-center justify-between gap-2 text-[11px] text-neutral-500">
                                  <StarterBadge starter={item.starter} projectPath={starterPathOf(item)} compact />
                                  <span className="shrink-0 tabular-nums">{formatShortTime(new Date(item.activityAt))}</span>
                                </div>

                                {(item.change || item.stage === 'done') && (
                                  <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-white/[0.05] pt-2">
                                    {item.change && <ViewChangeButton change={item.change} compact />}
                                    {item.change?.isReadyToShip && (
                                      <ShipChangeButton
                                        change={item.change}
                                        threadId={item.thread.id}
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
                                      className="ml-auto rounded-md px-1.5 py-0.5 text-[11px] text-neutral-400 hover:bg-white/[0.07] hover:text-neutral-100"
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
                    <p className="px-1 py-6 text-[13px] text-neutral-500">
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
                          <div className="mb-1 flex items-center gap-2 px-2 text-[12px] font-medium text-neutral-400">
                            <StarterBadge
                              starter={group.starter}
                              projectPath={group.starter.kind === 'bot' ? soleProjectPathOfBot(group.starter.bot) : null}
                            />
                            <span className="text-neutral-600">· {group.items.length}</span>
                          </div>
                          <div className="overflow-hidden rounded-xl ring-1 ring-white/[0.06]">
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
                    <div className="divide-y divide-white/[0.05] overflow-hidden rounded-xl bg-white/[0.015] ring-1 ring-white/[0.06]">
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

                  {!stageFilter && counts.snoozed > 0 && (
                    <button
                      type="button"
                      onClick={() => setStageFilter('snoozed')}
                      className="mt-2 px-1 py-1.5 text-[12.5px] text-neutral-500 hover:text-neutral-200"
                    >
                      {counts.snoozed} snoozed ›
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {tab === 'changes' && (
        <div className="mt-5">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="text-[12.5px] text-neutral-400">
              {openChangeCount > 0
                ? `${openChangeCount} open change${openChangeCount === 1 ? '' : 's'} ready to review & ship`
                : 'Changes tracked across this project’s workspaces'}
            </div>
            <button
              type="button"
              disabled={refreshingChanges || projectChanges.length === 0}
              onClick={() => void refreshChangesFromSource()}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-white/[0.045] px-2.5 text-[12px] text-neutral-300 ring-1 ring-white/[0.08] hover:bg-white/[0.08] hover:text-white disabled:opacity-45"
            >
              <RefreshCw size={12} className={refreshingChanges ? 'animate-spin' : ''} />
              <span>Sync status</span>
            </button>
          </div>
          {projectChanges.length === 0 ? (
            <div className="rounded-2xl bg-white/[0.025] px-5 py-8 text-center ring-1 ring-white/[0.06]">
              <div className="text-[13.5px] font-medium text-neutral-200">No active changes tracked yet</div>
              <p className="mt-1 text-[12.5px] text-neutral-500">
                Changes opened in Durango workspaces (`durango-code change create`) appear here automatically with check status and one-click shipping.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-white/[0.05] overflow-hidden rounded-2xl bg-white/[0.02] ring-1 ring-white/[0.07]">
              {projectChanges.map((item) => {
                const change = item.change!;
                return (
                  <div
                    key={`${item.thread.id}:${change.changeId}`}
                    className="flex flex-wrap items-center gap-3 px-4 py-3 transition-colors hover:bg-white/[0.025]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <ChangeStatusPill change={change} />
                        <span className="truncate text-[13.5px] font-medium text-neutral-100">
                          {change.title || item.thread.title || change.changeId}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-neutral-400">
                        <span className="truncate">{item.preview}</span>
                        {change.checkedTargets.length > 0 && (
                          <span className="shrink-0 text-[11px] text-emerald-300/80">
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
                          threadId={item.thread.id}
                          onOpenThread={onOpenThread}
                          onShipped={onRefreshWorkspaces}
                        />
                      )}
                      <button
                        type="button"
                        onClick={() => onOpenThread(item.thread.id)}
                        className="inline-flex h-7 items-center gap-1 rounded-md bg-white/[0.045] px-2.5 text-[12px] text-neutral-300 ring-1 ring-white/[0.08] hover:bg-white/[0.09] hover:text-white"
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
                  className="flex flex-col rounded-2xl bg-white/[0.025] p-4 ring-1 ring-white/[0.07] transition-colors hover:bg-white/[0.04]"
                >
                  <div className="flex items-start gap-3">
                    <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white/[0.06] text-[17px] ring-1 ring-white/[0.09]">
                      <BotFaceMini bot={candidate} px={22} projectPath={projectBots.length === 1 ? project.path : null} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[14px] font-semibold text-neutral-100">{candidate.name}</span>
                        {candidate.projectPrimary && (
                          <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-amber-400/12 px-1.5 text-[10px] font-medium leading-[16px] text-amber-300 ring-1 ring-amber-400/20">
                            <Crown size={9} /> Primary
                          </span>
                        )}
                        {working && <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-sky-400" />}
                      </div>
                      <div className="mt-0.5 line-clamp-2 text-[12px] text-neutral-400">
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
                    <span className="ml-auto text-neutral-500">Active {relativeBotTime(candidate.lastActivityAt)}</span>
                  </div>

                  <div className="mt-3 flex items-center justify-end gap-2 border-t border-white/[0.05] pt-2.5">
                    <button
                      type="button"
                      onClick={() => onOpenBot(candidate.id)}
                      className="inline-flex h-7 items-center gap-1 rounded-lg bg-white/[0.07] px-2.5 text-[12px] font-medium text-neutral-100 ring-1 ring-white/[0.1] hover:bg-white/[0.12]"
                    >
                      Open chat <ArrowUpRight size={12} />
                    </button>
                  </div>
                </div>
              );
            })}
            {(project.local || project.key) && (
              <button
                type="button"
                onClick={onRequestNewBot}
                className="flex min-h-[120px] flex-col items-center justify-center gap-1.5 rounded-2xl border border-dashed border-white/[0.12] bg-white/[0.015] p-4 text-[13px] text-neutral-400 transition-colors hover:border-white/[0.2] hover:bg-white/[0.035] hover:text-neutral-100"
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
      className="rounded-md px-2 py-1 text-[11.5px] text-neutral-400 hover:bg-white/[0.08] hover:text-neutral-100"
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
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      }}
      className="group flex cursor-pointer items-center gap-3 px-3.5 py-2.5 outline-none transition-colors duration-75 hover:bg-white/[0.03] focus-visible:bg-white/[0.04]"
    >
      <span className={`h-2 w-2 shrink-0 rounded-full ${look.dot}`} aria-label={look.card} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          {thread.pinnedAt && <Pin size={11} className="shrink-0 text-neutral-500" />}
          <span className={`truncate text-[14px] ${unseen || stage === 'needs' ? 'font-medium text-neutral-50' : 'text-neutral-100'}`}>
            {thread.title || 'New thread'}
          </span>
          {item.machineName && (
            <span className="rounded bg-white/[0.05] px-1.5 py-0.5 text-[10px] text-neutral-400">{item.machineName}</span>
          )}
          {change && <ChangeStatusPill change={change} compact />}
        </div>
        <div
          className={`mt-0.5 truncate text-[12.5px] ${
            stage === 'needs' ? 'text-amber-200/85' : stage === 'working' ? 'text-sky-300/85' : 'text-neutral-400'
          }`}
        >
          {preview}
          {model ? <span className="text-neutral-600"> · {model}</span> : null}
        </div>
      </div>

      {/* Inline change actions (always visible for ready changes, hover for secondary actions) */}
      <div className="flex shrink-0 items-center gap-1">
        {change && <ViewChangeButton change={change} compact />}
        {change?.isReadyToShip && (
          <ShipChangeButton change={change} threadId={thread.id} onOpenThread={() => onOpen()} onShipped={onShipped} compact />
        )}
        <div className="hidden items-center gap-0.5 group-hover:flex">
          {thread.pinnedAt ? quick('Unpin', () => actions.unpinThread(thread.id)) : quick('Pin', () => actions.pinThread(thread.id))}
          {!thread.settledAt && (thread.snoozedAt ? quick('Wake', () => actions.unsnoozeThread(thread.id)) : quick('Snooze', () => actions.snoozeThread(thread.id)))}
          {thread.settledAt ? quick('Reopen', () => actions.unsettleThread(thread.id)) : quick('Settle', () => actions.settleThread(thread.id))}
        </div>
      </div>

      <div className="hidden w-24 shrink-0 sm:block">
        <StarterBadge starter={starter} projectPath={starterProjectPath} compact />
      </div>
      <span className="w-11 shrink-0 text-right text-[12px] tabular-nums text-neutral-500">
        {formatShortTime(new Date(item.activityAt))}
      </span>
    </div>
  );
};
