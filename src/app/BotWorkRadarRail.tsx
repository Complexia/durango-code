import React, { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  Inbox,
  MessageCircleQuestion,
  Radar,
  X,
} from 'lucide-react';
import { botIsWorking, relativeBotTime, type DesktopBot } from './bots';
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
}) => {
  const isPrimary = bot.role === 'primary';
  const [projectScope, setProjectScope] = useState<'bot' | 'project'>('bot');

  const scopedItems = useMemo(() => {
    if (isPrimary) return allEnrichedItems;
    if (projectScope === 'project' && bot.project?.key) {
      // Match strictly by exact project key / bot project key rather than fuzzy name matching.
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

  const unmirroredNeeds = isPrimary ? fleet.unmirroredRequests : [];
  const totalNeeds = summary.needsCount + unmirroredNeeds.length;
  const totalInFlight = totalNeeds + summary.readyCount + summary.workingCount;

  return (
    <aside
      aria-label={isPrimary ? 'Fleet Radar' : `Active work for ${bot.name}`}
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
              ? 'Live across all bots & projects'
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
          <div className={`text-[18px] font-semibold leading-none tabular-nums ${summary.workingCount > 0 ? 'text-sky-600 dark:text-sky-300' : 'text-[var(--text-muted)]'}`}>
            {summary.workingCount}
          </div>
          <div className="mt-1 text-[10.5px] text-[var(--text-secondary)]">Working</div>
        </div>
      </div>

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
        {totalInFlight === 0 && activeSubBots.length === 0 && summary.recentDoneThreads.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl bg-[var(--bg-surface)] px-4 py-8 text-center ring-1 ring-[var(--border-subtle)]">
            <CheckCircle2 size={18} className="text-emerald-500 opacity-80" />
            <div className="mt-2 text-[12.5px] font-medium text-[var(--text-primary)]">All quiet</div>
            <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
              {isPrimary
                ? 'No threads blocked, running, or waiting to ship across your fleet.'
                : `No active threads or open changes for ${bot.name} right now.`}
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

            {/* Working now */}
            {summary.workingThreads.length > 0 && (
              <section>
                <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-sky-600 dark:text-sky-300/90">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-500" />
                  <span>Working · {summary.workingThreads.length}</span>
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
