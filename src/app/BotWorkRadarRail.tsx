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
  type EnrichedThread,
  type FleetOverview,
} from './commandCenter';
import {
  BotFaceMini,
  ChangeStatusPill,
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
      return allEnrichedItems.filter(
        (item) =>
          item.projectName.toLowerCase() === bot.project!.name.toLowerCase() ||
          (item.starter.kind === 'bot' && item.starter.bot?.project?.key === bot.project!.key)
      );
    }
    return allEnrichedItems;
  }, [allEnrichedItems, bot.project, isPrimary, projectScope]);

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
      className="flex h-full w-[300px] shrink-0 flex-col border-l border-white/[0.06] bg-white/[0.015] xl:w-[324px]"
    >
      {/* Rail header */}
      <div className="flex shrink-0 items-center gap-2 border-b border-white/[0.06] px-3.5 py-2.5">
        <Radar size={14} className="shrink-0 text-neutral-400" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold text-neutral-100">
            {isPrimary ? 'Fleet Radar' : 'Active Work'}
          </div>
          <div className="truncate text-[11px] text-neutral-500">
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
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-neutral-500 hover:bg-white/[0.06] hover:text-neutral-200"
        >
          <X size={13} />
        </button>
      </div>

      {/* Scope toggle for project specialist bots */}
      {!isPrimary && bot.project && (
        <div className="flex shrink-0 items-center gap-1 border-b border-white/[0.05] px-3.5 py-2">
          <button
            type="button"
            onClick={() => setProjectScope('bot')}
            className={`h-6 flex-1 rounded-md text-[11.5px] font-medium transition-colors ${
              projectScope === 'bot' ? 'bg-white/[0.1] text-white' : 'text-neutral-400 hover:bg-white/[0.04] hover:text-neutral-200'
            }`}
          >
            This bot
          </button>
          <button
            type="button"
            onClick={() => setProjectScope('project')}
            className={`h-6 flex-1 rounded-md text-[11.5px] font-medium transition-colors ${
              projectScope === 'project' ? 'bg-white/[0.1] text-white' : 'text-neutral-400 hover:bg-white/[0.04] hover:text-neutral-200'
            }`}
          >
            {bot.project.name}
          </button>
        </div>
      )}

      {/* Compact live metrics bar */}
      <div className="grid shrink-0 grid-cols-3 gap-1.5 border-b border-white/[0.06] px-3.5 py-2.5">
        <div className="rounded-xl bg-amber-400/[0.06] px-2.5 py-2 ring-1 ring-amber-400/20">
          <div className={`text-[18px] font-semibold leading-none tabular-nums ${totalNeeds > 0 ? 'text-amber-300' : 'text-neutral-500'}`}>
            {totalNeeds}
          </div>
          <div className="mt-1 text-[10.5px] text-neutral-400">Needs you</div>
        </div>
        <div className="rounded-xl bg-emerald-400/[0.06] px-2.5 py-2 ring-1 ring-emerald-400/20">
          <div className={`text-[18px] font-semibold leading-none tabular-nums ${summary.readyCount > 0 ? 'text-emerald-300' : 'text-neutral-500'}`}>
            {summary.readyCount}
          </div>
          <div className="mt-1 text-[10.5px] text-neutral-400">Ready</div>
        </div>
        <div className="rounded-xl bg-sky-400/[0.06] px-2.5 py-2 ring-1 ring-sky-400/20">
          <div className={`text-[18px] font-semibold leading-none tabular-nums ${summary.workingCount > 0 ? 'text-sky-300' : 'text-neutral-500'}`}>
            {summary.workingCount}
          </div>
          <div className="mt-1 text-[10.5px] text-neutral-400">Working</div>
        </div>
      </div>

      {/* Quick sweep shortcut on Chief of Staff */}
      {isPrimary && sweepCount > 0 && (
        <div className="shrink-0 border-b border-white/[0.05] px-3.5 py-2">
          <button
            type="button"
            onClick={onOpenSweep}
            className="flex w-full items-center justify-between rounded-lg bg-amber-400/10 px-2.5 py-1.5 text-[12px] font-medium text-amber-200 ring-1 ring-amber-400/20 transition-colors hover:bg-amber-400/18"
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
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 space-y-4">
        {totalInFlight === 0 && activeSubBots.length === 0 && summary.recentDoneThreads.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl bg-white/[0.02] px-4 py-8 text-center ring-1 ring-white/[0.05]">
            <CheckCircle2 size={18} className="text-emerald-400/70" />
            <div className="mt-2 text-[12.5px] font-medium text-neutral-300">All quiet</div>
            <p className="mt-1 text-[11.5px] leading-relaxed text-neutral-500">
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
                <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-amber-300/90">
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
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
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          onOpenBot(reqBot.id);
                        }
                      }}
                      className="cursor-pointer rounded-xl bg-amber-400/[0.05] p-2.5 ring-1 ring-amber-400/20 transition-colors hover:bg-amber-400/[0.09]"
                    >
                      <div className="flex items-center gap-1.5">
                        <MessageCircleQuestion size={12} className="shrink-0 text-amber-300" />
                        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-neutral-100">
                          {request.threadTitle || reqBot.name}
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-[11.5px] leading-snug text-amber-200/85">{request.text}</p>
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <ProjectChip name={projectName} path={null} onClick={() => onOpenProject(projectId)} />
                        <span className="ml-auto text-[10.5px] text-amber-300/80">Open {reqBot.name} ›</span>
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
                <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-emerald-300/90">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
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
                <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-sky-300/90">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400" />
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
                <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-neutral-400">
                  <span>Active bots · {activeSubBots.length}</span>
                </div>
                <div className="space-y-1">
                  {activeSubBots.map(({ bot: candidate, work, working }) => (
                    <button
                      key={candidate.id}
                      type="button"
                      onClick={() => onOpenBot(candidate.id)}
                      className="flex w-full items-center gap-2 rounded-xl bg-white/[0.025] px-2.5 py-2 text-left ring-1 ring-white/[0.06] transition-colors hover:bg-white/[0.06]"
                    >
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-white/[0.06] text-[13px]">
                        <BotFaceMini bot={candidate} px={16} projectPath={projectPathOfBot(candidate)} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[12.5px] font-medium text-neutral-100">{candidate.name}</span>
                          {working && <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-sky-400" />}
                        </div>
                        <div className="truncate text-[11px] text-neutral-500">
                          {candidate.project?.name ?? 'General'} · {relativeBotTime(candidate.lastActivityAt)}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {candidate.needsYou && (
                          <span className="rounded-full bg-amber-400/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                            Needs you
                          </span>
                        )}
                        {work.readyCount > 0 && (
                          <span className="rounded-full bg-emerald-400/15 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-emerald-300">
                            {work.readyCount} ready
                          </span>
                        )}
                        {work.workingCount > 0 && (
                          <span className="rounded-full bg-sky-400/15 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-sky-300">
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
                <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-neutral-500">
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
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpenThread(item.thread.id);
        }
      }}
      className="cursor-pointer rounded-xl bg-white/[0.028] p-2.5 ring-1 ring-white/[0.065] transition-colors duration-75 hover:bg-white/[0.055] hover:ring-white/[0.12]"
    >
      <div className="flex items-start gap-1.5">
        <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${look.dot}`} />
        <span className="line-clamp-2 flex-1 text-[12.5px] font-medium leading-snug text-neutral-100">
          {item.thread.title || 'New thread'}
        </span>
        <span className="shrink-0 text-[10.5px] tabular-nums text-neutral-500">
          {formatShortTime(new Date(item.activityAt))}
        </span>
      </div>
      <p
        className={`mt-1 line-clamp-2 text-[11.5px] leading-snug ${
          item.stage === 'needs' ? 'text-amber-200/85' : item.stage === 'working' ? 'text-sky-300/85' : 'text-neutral-400'
        }`}
      >
        {item.preview}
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
      {item.change?.isReadyToShip && (
        <div className="mt-2 flex items-center gap-1 border-t border-white/[0.05] pt-2">
          <ViewChangeButton change={item.change} compact />
          <ShipChangeButton
            change={item.change}
            threadId={item.thread.id}
            onOpenThread={onOpenThread}
            onShipped={onRefreshWorkspaces}
            compact
          />
        </div>
      )}
    </div>
  );
};
