import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowUpRight,
  ChevronRight,
  Folder,
  Globe,
  Inbox,
  ListFilter,
  MessageCircleQuestion,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { botIsWorking, relativeBotTime, type DesktopBot } from './bots';
import {
  sortProjectsForCommandCenter,
  type EnrichedThread,
  type FleetOverview,
  type ProjectSortMode,
  type ProjectWithHealth,
  type SettleLandedCandidate,
} from './commandCenter';
import {
  BotFaceMini,
  ChangeStatusPill,
  CommandDropdown,
  EnrichedThreadPreview,
  PIPELINE_STAGES,
  ProjectAvatarGlyph,
  ProjectChip,
  ShipChangeButton,
  StarterBadge,
  ViewChangeButton,
  type DropdownOption,
} from './CommandCenterPrimitives';
import type { SidebarV2Actions } from './SidebarV2';
import { formatShortTime } from './time';

type FleetCardStage = 'needs' | 'ready' | 'working' | 'done';

const FLEET_CARDS: readonly {
  stage: FleetCardStage;
  title: string;
  subtitle: string;
}[] = [
  { stage: 'needs', title: 'Needs you', subtitle: 'Requests, questions & failures' },
  { stage: 'ready', title: 'Ready to ship', subtitle: 'Open changes awaiting ship' },
  { stage: 'working', title: 'Working', subtitle: 'Running right now' },
  { stage: 'done', title: 'Done', subtitle: 'Finished, unsettled' },
];

const SORT_OPTIONS: readonly DropdownOption<ProjectSortMode>[] = [
  { value: 'attention', label: 'Priority', hint: 'Blockers & active work first' },
  { value: 'recent', label: 'Recent activity', hint: 'Most recently active first' },
  { value: 'name', label: 'Name (A–Z)', hint: 'Alphabetical' },
];

const compactPath = (path: string | null) =>
  path ? path.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~') : null;

export const ProjectsCommandCenter: React.FC<{
  entries: ProjectWithHealth[];
  fleet: FleetOverview;
  sweepCount: number;
  staleError?: string | null;
  soleProjectPathOfBot: (bot: Pick<DesktopBot, 'project'> | null | undefined) => string | null;
  threadActions: SidebarV2Actions;
  onSettleLanded: (candidates: SettleLandedCandidate[]) => void;
  onOpenProject: (projectId: string) => void;
  onOpenThread: (threadId: string) => void;
  onOpenBot: (botId: string) => void;
  onOpenSweep: () => void;
  onRefreshWorkspaces: () => void;
}> = ({
  entries,
  fleet,
  sweepCount,
  staleError,
  soleProjectPathOfBot,
  threadActions,
  onSettleLanded,
  onOpenProject,
  onOpenThread,
  onOpenBot,
  onOpenSweep,
  onRefreshWorkspaces,
}) => {
  const [expandedStage, setExpandedStage] = useState<FleetCardStage | null>(null);
  const [sortMode, setSortMode] = useState<ProjectSortMode>('attention');
  const [query, setQuery] = useState('');

  const trimmedQuery = query.trim().toLowerCase();

  const sortedProjects = useMemo(() => {
    const ordered = sortProjectsForCommandCenter(entries, sortMode);
    if (!trimmedQuery) return ordered;
    return ordered.filter(({ project, enrichedThreads }) => {
      if (project.name.toLowerCase().includes(trimmedQuery)) return true;
      if (project.path?.toLowerCase().includes(trimmedQuery)) return true;
      if (project.bots.some((bot) => bot.name.toLowerCase().includes(trimmedQuery))) return true;
      return enrichedThreads.some((item) => item.thread.title.toLowerCase().includes(trimmedQuery));
    });
  }, [entries, sortMode, trimmedQuery]);

  const expandedItems = useMemo<EnrichedThread[]>(() => {
    if (!expandedStage) return [];
    const list = fleet.itemsByStage[expandedStage];
    if (!trimmedQuery) return list;
    return list.filter(
      (item) =>
        item.thread.title.toLowerCase().includes(trimmedQuery) ||
        item.projectName.toLowerCase().includes(trimmedQuery) ||
        item.starterLabel.toLowerCase().includes(trimmedQuery) ||
        item.preview.toLowerCase().includes(trimmedQuery) ||
        (item.change?.changeId.toLowerCase().includes(trimmedQuery) ?? false)
    );
  }, [expandedStage, fleet.itemsByStage, trimmedQuery]);

  const expandedRemoteRequests = useMemo(() => {
    if (expandedStage !== 'needs') return [];
    if (!trimmedQuery) return fleet.unmirroredRequests;
    return fleet.unmirroredRequests.filter(
      (entry) =>
        entry.projectName.toLowerCase().includes(trimmedQuery) ||
        entry.bot.name.toLowerCase().includes(trimmedQuery) ||
        entry.request.text.toLowerCase().includes(trimmedQuery) ||
        (entry.request.threadTitle?.toLowerCase().includes(trimmedQuery) ?? false)
    );
  }, [expandedStage, fleet.unmirroredRequests, trimmedQuery]);

  const triggerSettleLanded = () => {
    const candidates: SettleLandedCandidate[] = fleet.landedUnsettledThreads
      .filter((item) => Boolean(item.change?.changeId))
      .map((item) => ({ threadId: item.thread.id, expectedChangeId: item.change!.changeId }));
    onSettleLanded(candidates);
  };

  const activeProjectsCount = entries.filter((item) => item.health.totalOpen > 0 || item.health.workingBots > 0).length;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {/* Top command bar */}
      <div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-[var(--border-subtle)] px-5">
        <Folder size={15} className="shrink-0 text-[var(--text-muted)]" />
        <span className="text-[14px] font-semibold text-[var(--text-primary)]">Projects</span>
        <span className="hidden text-[12px] text-[var(--text-muted)] sm:inline">
          · {entries.length} {entries.length === 1 ? 'project' : 'projects'}
          {activeProjectsCount > 0 ? ` · ${activeProjectsCount} active` : ''}
        </span>
        <div className="ml-auto flex items-center gap-2">
          {sweepCount > 0 && (
            <button
              type="button"
              onClick={onOpenSweep}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-amber-500/15 px-2.5 text-[12.5px] font-medium text-amber-700 dark:text-amber-200 ring-1 ring-amber-500/30 transition-colors duration-75 hover:bg-amber-500/25"
            >
              <Inbox size={13} />
              <span>CEO Sweep</span>
              <span className="rounded-full bg-amber-500/25 px-1.5 text-[11px] font-semibold tabular-nums">
                {sweepCount}
              </span>
            </button>
          )}
          {fleet.counts.landedUnsettled > 0 && (
            <button
              type="button"
              onClick={triggerSettleLanded}
              title="Settle open threads whose changes have already merged to main"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)] px-2.5 text-[12px] font-medium text-[var(--text-secondary)] ring-1 ring-[var(--border-default)] transition-colors duration-75 hover:bg-[color-mix(in_srgb,var(--text-primary)_10%,transparent)] hover:text-[var(--text-primary)]"
            >
              <Archive size={12} />
              <span>Settle landed</span>
              <span className="tabular-nums text-[var(--text-muted)]">{fleet.counts.landedUnsettled}</span>
            </button>
          )}
        </div>
      </div>

      {staleError && (
        <div
          role="status"
          className="flex items-center gap-2 border-b border-amber-500/20 bg-amber-500/[0.08] px-5 py-1.5 text-[12px] text-amber-700 dark:text-amber-200"
        >
          <AlertTriangle size={13} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">Workspace status refresh failed ({staleError}) — showing last known state.</span>
          <button
            type="button"
            onClick={onRefreshWorkspaces}
            className="shrink-0 rounded px-1.5 py-0.5 text-[11.5px] font-medium underline-offset-2 hover:underline"
          >
            Retry
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[1120px] px-6 pb-10 pt-5">
          {/* Fleet-wide status bar */}
          <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4" role="group" aria-label="Fleet status">
            {FLEET_CARDS.map(({ stage, title, subtitle }) => {
              const look = PIPELINE_STAGES[stage];
              const count = fleet.counts[stage];
              const active = expandedStage === stage;
              return (
                <button
                  key={stage}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setExpandedStage(active ? null : stage)}
                  className={`group relative flex min-w-0 flex-col rounded-2xl px-4 py-3.5 text-left ring-1 transition duration-100 ${look.tint} ${
                    active ? 'ring-2 ring-[var(--text-primary)]/40' : `${look.ring} hover:ring-[var(--border-strong)]`
                  } ${expandedStage && !active ? 'opacity-65 hover:opacity-100' : ''}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2">
                      <span className={`h-2 w-2 rounded-full ${count > 0 ? look.dot : 'bg-[var(--text-muted)] opacity-50'}`} />
                      <span className="text-[12.5px] font-medium text-[var(--text-primary)]">{title}</span>
                    </span>
                    <ChevronRight
                      size={13}
                      className={`text-[var(--text-muted)] transition-transform duration-150 ${active ? 'rotate-90 text-[var(--text-primary)]' : 'group-hover:translate-x-0.5'}`}
                    />
                  </div>
                  <div className={`mt-2 text-[28px] font-semibold leading-none tabular-nums ${count > 0 ? look.text : 'text-[var(--text-muted)]'}`}>
                    {count}
                  </div>
                  <div className="mt-1.5 truncate text-[11.5px] text-[var(--text-secondary)]">{subtitle}</div>
                </button>
              );
            })}
          </div>

          {/* Expanded cross-project live work list */}
          {expandedStage && (
            <section
              aria-label={`${PIPELINE_STAGES[expandedStage].card} across all projects`}
              className="mt-4 overflow-hidden rounded-2xl bg-[var(--bg-raised)] ring-1 ring-[var(--border-default)]"
            >
              <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-2.5">
                <div className="flex items-center gap-2">
                  <span className={`h-2 w-2 rounded-full ${PIPELINE_STAGES[expandedStage].dot}`} />
                  <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                    {PIPELINE_STAGES[expandedStage].card}
                  </span>
                  <span className="text-[12px] tabular-nums text-[var(--text-muted)]">
                    {expandedItems.length + expandedRemoteRequests.length} across fleet
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {expandedStage === 'done' && fleet.counts.landedUnsettled > 0 && (
                    <button
                      type="button"
                      onClick={triggerSettleLanded}
                      className="inline-flex h-6 items-center gap-1 rounded-md bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] px-2 text-[11.5px] text-[var(--text-secondary)] ring-1 ring-[var(--border-default)] hover:bg-[color-mix(in_srgb,var(--text-primary)_11%,transparent)] hover:text-[var(--text-primary)]"
                    >
                      <Archive size={11} /> Settle landed ({fleet.counts.landedUnsettled})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setExpandedStage(null)}
                    aria-label="Collapse list"
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[color-mix(in_srgb,var(--text-primary)_7%,transparent)] hover:text-[var(--text-primary)]"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>

              {expandedItems.length === 0 && expandedRemoteRequests.length === 0 ? (
                <div className="px-4 py-6 text-center text-[12.5px] text-[var(--text-muted)]">
                  Nothing in {PIPELINE_STAGES[expandedStage].card.toLowerCase()} right now.
                </div>
              ) : (
                <div className="divide-y divide-[var(--border-subtle)]">
                  {expandedRemoteRequests.map(({ request, bot, projectId, projectName }) => (
                    <div
                      key={`remote:${request.id}`}
                      className="flex flex-wrap items-center gap-3 px-4 py-2.5 transition-colors hover:bg-[color-mix(in_srgb,var(--text-primary)_3%,transparent)]"
                    >
                      <MessageCircleQuestion size={14} className="shrink-0 text-amber-500 dark:text-amber-300" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-[13.5px] font-medium text-[var(--text-primary)]">
                            {request.threadTitle || 'Remote thread request'}
                          </span>
                          <ProjectChip name={projectName} path={null} onClick={() => onOpenProject(projectId)} />
                          {request.machineName && (
                            <span className="rounded bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                              {request.machineName}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-[12.5px] text-amber-600 dark:text-amber-200/85">{request.text}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onOpenBot(bot.id)}
                        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-amber-500/15 px-2.5 text-[12px] font-medium text-amber-700 dark:text-amber-200 ring-1 ring-amber-500/30 hover:bg-amber-500/25"
                      >
                        Answer in {bot.name}
                        <ArrowUpRight size={12} />
                      </button>
                    </div>
                  ))}
                  {expandedItems.map((item) => (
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
                      className="group flex cursor-pointer flex-wrap items-center gap-3 px-4 py-2.5 outline-none transition-colors hover:bg-[color-mix(in_srgb,var(--text-primary)_4%,transparent)] focus-visible:bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)]"
                    >
                      <span className={`h-2 w-2 shrink-0 rounded-full ${PIPELINE_STAGES[item.stage].dot}`} />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-[13.5px] font-medium text-[var(--text-primary)]">
                            {item.thread.title || 'New thread'}
                          </span>
                          <ProjectChip
                            name={item.projectName}
                            path={item.projectPath}
                            onClick={() => onOpenProject(item.projectId)}
                          />
                          {item.machineName && (
                            <span className="rounded bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                              {item.machineName}
                            </span>
                          )}
                          {item.change && <ChangeStatusPill change={item.change} compact />}
                        </div>
                        <div
                          className={`mt-0.5 truncate text-[12.5px] ${
                            item.stage === 'needs'
                              ? 'text-amber-600 dark:text-amber-200/85'
                              : item.stage === 'working'
                                ? 'text-sky-600 dark:text-sky-300/85'
                                : 'text-[var(--text-secondary)]'
                          }`}
                        >
                          <EnrichedThreadPreview item={item} />
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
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
                          className="hidden h-6 items-center rounded-md px-2 text-[11px] text-[var(--text-secondary)] ring-1 ring-[var(--border-default)] hover:bg-[color-mix(in_srgb,var(--text-primary)_9%,transparent)] hover:text-[var(--text-primary)] group-hover:inline-flex group-focus-within:inline-flex"
                        >
                          Settle
                        </button>
                      </div>
                      <div className="hidden w-24 shrink-0 sm:block">
                        <StarterBadge
                          starter={item.starter}
                          projectPath={item.starter.kind === 'bot' ? soleProjectPathOfBot(item.starter.bot) : null}
                          compact
                        />
                      </div>
                      <span className="w-10 shrink-0 text-right text-[11.5px] tabular-nums text-[var(--text-muted)]">
                        {formatShortTime(new Date(item.activityAt))}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Filter & sort bar */}
          <div className="mt-6 flex flex-wrap items-center gap-2.5">
            <div className="relative min-w-[200px] flex-1 max-w-[340px]">
              <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Filter projects, bots, or threads…"
                className="h-8 w-full rounded-lg bg-[color-mix(in_srgb,var(--text-primary)_4%,transparent)] pl-8 pr-7 text-[12.5px] text-[var(--text-primary)] outline-none ring-1 ring-[var(--border-default)] placeholder:text-[var(--text-muted)] focus:bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] focus:ring-[var(--border-strong)]"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  aria-label="Clear filter"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X size={12} />
                </button>
              )}
            </div>
            <div className="ml-auto flex items-center gap-2">
              <CommandDropdown<ProjectSortMode>
                label="Sort projects"
                value={sortMode}
                options={SORT_OPTIONS}
                onChange={setSortMode}
                icon={<ListFilter size={12} className="text-[var(--text-muted)]" />}
              />
            </div>
          </div>

          {/* Project cards grid */}
          {entries.length === 0 ? (
            <div className="mt-8 rounded-2xl bg-[var(--bg-raised)] px-6 py-10 text-center ring-1 ring-[var(--border-default)]">
              <div className="text-[14px] font-medium text-[var(--text-primary)]">No projects yet</div>
              <p className="mt-1 text-[12.5px] text-[var(--text-muted)]">
                Add a project from the Threads tab (Add project) or the Code tab to start organizing bots and threads.
              </p>
            </div>
          ) : sortedProjects.length === 0 ? (
            <div className="mt-8 text-center text-[13px] text-[var(--text-muted)]">No projects match “{query}”.</div>
          ) : (
            <ul className="mt-3.5 grid grid-cols-1 gap-3 md:grid-cols-2">
              {sortedProjects.map(({ project, health }) => {
                const hasAttention = health.needs > 0 || health.needsYouBots > 0;
                const anyWorking = health.working > 0 || health.workingBots > 0;
                const displayPath = compactPath(project.path);

                return (
                  <li key={project.id}>
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => onOpenProject(project.id)}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          onOpenProject(project.id);
                        }
                      }}
                      className={`group flex h-full cursor-pointer flex-col rounded-2xl p-4 text-left ring-1 transition-all duration-100 outline-none focus-visible:ring-2 focus-visible:ring-[var(--text-primary)]/40 ${
                        hasAttention
                          ? 'bg-amber-500/[0.05] ring-amber-500/25 hover:bg-amber-500/[0.08] hover:ring-amber-500/35'
                          : health.ready > 0
                            ? 'bg-emerald-500/[0.04] ring-emerald-500/22 hover:bg-emerald-500/[0.07] hover:ring-emerald-500/32'
                            : 'bg-[var(--bg-raised)] ring-[var(--border-default)] hover:bg-[var(--bg-surface)] hover:ring-[var(--border-strong)]'
                      }`}
                    >
                      {/* Header row */}
                      <div className="flex items-start gap-3">
                        <ProjectAvatarGlyph
                          name={project.name}
                          path={project.path}
                          bot={project.bot}
                          projectKey={project.key}
                          size="md"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-[14.5px] font-semibold text-[var(--text-primary)]">
                              {project.name}
                            </span>
                            {anyWorking && <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-sky-500" />}
                            {!project.local && (
                              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] ring-1 ring-[var(--border-default)]">
                                <Globe size={9} /> Remote
                              </span>
                            )}
                            {health.latestActivityAt > 0 && (
                              <span className="ml-auto shrink-0 text-[11px] tabular-nums text-[var(--text-muted)]">
                                {relativeBotTime(health.latestActivityAt)}
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 truncate text-[11.5px] text-[var(--text-muted)]">
                            {displayPath
                              ? displayPath
                              : project.isUnassigned
                                ? 'Unassigned threads (No project)'
                                : health.mirroredThreads > 0
                                  ? `${health.mirroredThreads} mirrored thread${health.mirroredThreads === 1 ? '' : 's'} · another machine`
                                  : 'On another machine'}
                          </div>
                        </div>
                      </div>

                      {/* Live health status pills */}
                      <div className="mt-3 flex flex-wrap items-center gap-1.5">
                        {health.needs > 0 && (
                          <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${PIPELINE_STAGES.needs.pillBg}`}>
                            <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                            {health.needs} needs you
                          </span>
                        )}
                        {health.ready > 0 && (
                          <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${PIPELINE_STAGES.ready.pillBg}`}>
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                            {health.ready} ready to ship
                          </span>
                        )}
                        {health.working > 0 && (
                          <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${PIPELINE_STAGES.working.pillBg}`}>
                            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-500" />
                            {health.working} working
                          </span>
                        )}
                        {health.done > 0 && (
                          <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${PIPELINE_STAGES.done.pillBg}`}>
                            {health.done} done
                          </span>
                        )}
                        {health.totalOpen === 0 && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--text-primary)_4%,transparent)] px-2 py-0.5 text-[11px] text-[var(--text-muted)] ring-1 ring-[var(--border-subtle)]">
                            {health.settled > 0
                              ? `All clear · ${health.settled} settled`
                              : project.local
                                ? 'Idle · no open threads'
                                : 'Synced · no active work'}
                          </span>
                        )}
                      </div>

                      {/* Latest activity snippet */}
                      {health.latestSummary && (
                        <div className="mt-2.5 truncate text-[12px] text-[var(--text-secondary)]">
                          {health.latestSummary}
                        </div>
                      )}

                      {/* Footer: project bots */}
                      <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-3">
                        {project.bots.length > 0 ? (
                          <>
                            {project.bots.slice(0, 3).map((bot) => (
                              <button
                                key={bot.id}
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  onOpenBot(bot.id);
                                }}
                                title={`Open chat with ${bot.name}`}
                                className={`inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] ring-1 transition-colors duration-75 ${
                                  bot.needsYou
                                    ? 'bg-amber-500/15 text-amber-700 dark:text-amber-200 ring-amber-500/30 hover:bg-amber-500/25'
                                    : 'bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)] text-[var(--text-secondary)] ring-[var(--border-default)] hover:bg-[color-mix(in_srgb,var(--text-primary)_10%,transparent)] hover:text-[var(--text-primary)]'
                                }`}
                              >
                                <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-[11px]">
                                  <BotFaceMini bot={bot} px={13} projectPath={project.bots.length === 1 ? project.path : null} />
                                </span>
                                <span className="max-w-[110px] truncate">{bot.name}</span>
                                {botIsWorking(bot) && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-500" />}
                              </button>
                            ))}
                            {project.bots.length > 3 && (
                              <span className="text-[11px] text-[var(--text-muted)]">+{project.bots.length - 3} more</span>
                            )}
                          </>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                            <Sparkles size={11} className="opacity-60" /> No project bot yet
                          </span>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
};
