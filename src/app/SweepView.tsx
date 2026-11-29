import React, { useState } from 'react';
import {
  Archive,
  ArrowUpRight,
  CheckCircle2,
  Folder,
  GitMerge,
  Inbox,
  MessageCircleQuestion,
} from 'lucide-react';
import { toast } from 'sonner';
import { relativeBotTime, type DesktopBot } from './bots';
import { BotNeedsYouPanel, type UserActionHandlers } from './BotNeedsYou';
import type { SweepQueue } from './commandCenter';
import {
  BotFaceMini,
  ChangeStatusPill,
  ProjectChip,
  ShipChangeButton,
  StarterBadge,
  ViewChangeButton,
} from './CommandCenterPrimitives';
import type { SidebarV2Actions } from './SidebarV2';
import { formatShortTime } from './time';

type SweepFilter = 'all' | 'needs' | 'asks' | 'ready';

export const SweepView: React.FC<{
  sweep: SweepQueue;
  primaryBotId: string | null;
  soleProjectPathOfBot: (bot: Pick<DesktopBot, 'project'> | null | undefined) => string | null;
  threadActions: SidebarV2Actions;
  userActionHandlers?: UserActionHandlers;
  onOpenThread: (threadId: string) => void;
  onOpenBot: (botId: string) => void;
  onOpenProject: (projectId: string) => void;
  onOpenProjects: () => void;
  onAnswered: () => void;
  onRefreshWorkspaces: () => void;
}> = ({
  sweep,
  primaryBotId,
  soleProjectPathOfBot,
  threadActions,
  userActionHandlers,
  onOpenThread,
  onOpenBot,
  onOpenProject,
  onOpenProjects,
  onAnswered,
  onRefreshWorkspaces,
}) => {
  const [filter, setFilter] = useState<SweepFilter>('all');

  const settleAllLanded = () => {
    if (!sweep.landedUnsettled.length) return;
    for (const item of sweep.landedUnsettled) threadActions.settleThread(item.thread.id);
    toast.success(`Settled ${sweep.landedUnsettled.length} landed thread${sweep.landedUnsettled.length === 1 ? '' : 's'}`);
  };

  const showNeeds = filter === 'all' || filter === 'needs';
  const showAsks = filter === 'all' || filter === 'asks';
  const showReady = filter === 'all' || filter === 'ready';

  const hasAnyNeeds = sweep.botRequestGroups.length > 0 || sweep.standaloneNeedsThreads.length > 0;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {/* Header */}
      <div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-white/[0.06] px-5">
        <Inbox size={15} className="shrink-0 text-amber-300/90" />
        <span className="text-[14px] font-semibold text-neutral-100">CEO Sweep</span>
        <span className="text-[12px] text-neutral-500">
          {sweep.totalActionable === 0
            ? '· All clear'
            : `· ${sweep.totalActionable} item${sweep.totalActionable === 1 ? '' : 's'} to decide or ship`}
        </span>
        <div className="ml-auto flex items-center gap-2">
          {sweep.landedUnsettled.length > 0 && (
            <button
              type="button"
              onClick={settleAllLanded}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-white/[0.045] px-2.5 text-[12px] font-medium text-neutral-300 ring-1 ring-white/[0.08] transition-colors hover:bg-white/[0.09] hover:text-white"
            >
              <Archive size={12} />
              <span>Settle landed</span>
              <span className="tabular-nums text-neutral-400">{sweep.landedUnsettled.length}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onOpenProjects}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-white/[0.04] px-2.5 text-[12px] text-neutral-300 ring-1 ring-white/[0.07] hover:bg-white/[0.08] hover:text-white"
          >
            <Folder size={12} />
            <span>Projects</span>
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[840px] px-6 pb-12 pt-6">
          {/* Quick filter strip */}
          <div className="mb-6 flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'all', label: 'Everything', count: sweep.totalActionable },
                { id: 'needs', label: 'Needs action', count: sweep.needsCount },
                { id: 'asks', label: 'Bot questions', count: sweep.botAskCount },
                { id: 'ready', label: 'Ready to ship', count: sweep.readyCount },
              ] as const
            ).map((item) => {
              const active = filter === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setFilter(item.id)}
                  className={`inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-[12.5px] font-medium transition-colors duration-75 ${
                    active
                      ? 'bg-white/[0.11] text-white ring-1 ring-white/[0.16]'
                      : 'bg-white/[0.03] text-neutral-400 ring-1 ring-white/[0.06] hover:bg-white/[0.06] hover:text-neutral-200'
                  }`}
                >
                  <span>{item.label}</span>
                  <span
                    className={`rounded-full px-1.5 text-[11px] tabular-nums leading-[17px] ${
                      item.count > 0
                        ? item.id === 'ready'
                          ? 'bg-emerald-400/15 text-emerald-300'
                          : item.id === 'all'
                            ? 'bg-white/[0.1] text-neutral-200'
                            : 'bg-amber-400/15 text-amber-300'
                        : 'text-neutral-600'
                    }`}
                  >
                    {item.count}
                  </span>
                </button>
              );
            })}
          </div>

          {sweep.totalActionable === 0 ? (
            <div className="rounded-2xl bg-white/[0.02] px-6 py-12 text-center ring-1 ring-white/[0.06]">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-emerald-400/10 ring-1 ring-emerald-400/20">
                <CheckCircle2 size={20} className="text-emerald-300" />
              </div>
              <div className="mt-3 text-[15px] font-semibold text-neutral-100">Fleet is clear</div>
              <p className="mx-auto mt-1 max-w-[380px] text-[13px] leading-relaxed text-neutral-400">
                Every decision, approval, and open change across your bots and projects is caught up.
              </p>
              <div className="mt-5 flex items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={onOpenProjects}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-white/[0.08] px-3.5 text-[12.5px] font-medium text-neutral-100 ring-1 ring-white/[0.1] hover:bg-white/[0.12]"
                >
                  <Folder size={13} /> Open Projects
                </button>
                {primaryBotId && (
                  <button
                    type="button"
                    onClick={() => onOpenBot(primaryBotId)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-white/[0.04] px-3.5 text-[12.5px] text-neutral-300 ring-1 ring-white/[0.08] hover:bg-white/[0.08] hover:text-white"
                  >
                    Talk to Chief of Staff <ArrowUpRight size={13} />
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-7">
              {/* 1. Needs action & approvals (inline BotNeedsYouPanel + standalone local threads) */}
              {showNeeds && hasAnyNeeds && (
                <section>
                  <div className="mb-2.5 flex items-center gap-2 px-1">
                    <span className="h-2 w-2 rounded-full bg-amber-400" />
                    <h2 className="text-[13px] font-semibold text-neutral-100">Needs your action</h2>
                    <span className="text-[12px] tabular-nums text-neutral-500">{sweep.needsCount}</span>
                  </div>

                  <div className="space-y-3">
                    {sweep.botRequestGroups.map((group) => (
                      <div
                        key={group.bot.id}
                        className="overflow-hidden rounded-2xl bg-white/[0.025] pb-3 ring-1 ring-amber-400/20"
                      >
                        <div className="flex items-center gap-2.5 border-b border-white/[0.05] px-4 py-2.5">
                          <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-white/[0.06] text-[13px]">
                            <BotFaceMini bot={group.bot} px={16} projectPath={group.projectPath} />
                          </span>
                          <span className="truncate text-[13px] font-semibold text-neutral-100">{group.bot.name}</span>
                          {group.projectName && <ProjectChip name={group.projectName} path={group.projectPath} />}
                          <button
                            type="button"
                            onClick={() => onOpenBot(group.bot.id)}
                            className="ml-auto inline-flex items-center gap-1 text-[12px] text-neutral-400 hover:text-neutral-100"
                          >
                            Open chat <ArrowUpRight size={12} />
                          </button>
                        </div>
                        <BotNeedsYouPanel
                          botId={group.bot.id}
                          requests={group.bot.requests}
                          handlers={userActionHandlers}
                          onAnswered={onAnswered}
                          onOpenThread={(tid) => {
                            onOpenThread(tid);
                            return true;
                          }}
                        />
                      </div>
                    ))}

                    {sweep.standaloneNeedsThreads.map((item) => (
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
                        className="flex cursor-pointer flex-wrap items-center gap-3 rounded-2xl bg-amber-400/[0.04] px-4 py-3 ring-1 ring-amber-400/20 transition-colors hover:bg-amber-400/[0.07]"
                      >
                        <MessageCircleQuestion size={15} className="shrink-0 text-amber-300" />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-[13.5px] font-medium text-neutral-100">
                              {item.thread.title || 'Thread'}
                            </span>
                            <ProjectChip
                              name={item.projectName}
                              path={item.projectPath}
                              onClick={() => onOpenProject(item.projectId)}
                            />
                            <span className="text-[11px] tabular-nums text-neutral-500">
                              · {formatShortTime(new Date(item.activityAt))}
                            </span>
                          </div>
                          <p className="mt-0.5 truncate text-[12.5px] text-amber-200/85">{item.preview}</p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              onOpenThread(item.thread.id);
                            }}
                            className="inline-flex h-7 items-center gap-1 rounded-lg bg-amber-400/15 px-2.5 text-[12px] font-medium text-amber-200 ring-1 ring-amber-400/30 hover:bg-amber-400/25"
                          >
                            Open thread <ArrowUpRight size={11} />
                          </button>
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              threadActions.settleThread(item.thread.id);
                            }}
                            className="inline-flex h-7 items-center rounded-lg px-2 text-[12px] text-neutral-400 hover:bg-white/[0.07] hover:text-neutral-100"
                          >
                            Settle
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* 2. Bots waiting on your reply (ask_user) */}
              {showAsks && sweep.botAsks.length > 0 && (
                <section>
                  <div className="mb-2.5 flex items-center gap-2 px-1">
                    <MessageCircleQuestion size={14} className="text-amber-300" />
                    <h2 className="text-[13px] font-semibold text-neutral-100">Bots waiting on your reply</h2>
                    <span className="text-[12px] tabular-nums text-neutral-500">{sweep.botAsks.length}</span>
                  </div>
                  <div className="space-y-2">
                    {sweep.botAsks.map(({ bot, projectName, projectPath, preview }) => (
                      <div
                        key={bot.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => onOpenBot(bot.id)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            onOpenBot(bot.id);
                          }
                        }}
                        className="flex cursor-pointer items-center gap-3 rounded-2xl bg-white/[0.03] px-4 py-3 ring-1 ring-amber-400/20 transition-colors hover:bg-white/[0.055]"
                      >
                        <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-white/[0.06] text-[16px] ring-1 ring-white/[0.08]">
                          <BotFaceMini bot={bot} px={20} projectPath={projectPath} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-[13.5px] font-semibold text-neutral-100">{bot.name}</span>
                            {projectName && <ProjectChip name={projectName} path={projectPath} />}
                            <span className="text-[11px] tabular-nums text-neutral-500">
                              · {relativeBotTime(bot.lastActivityAt)}
                            </span>
                          </div>
                          <p className="mt-0.5 line-clamp-2 text-[12.5px] text-neutral-300">{preview}</p>
                        </div>
                        <span className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-amber-400/12 px-2.5 text-[12px] font-medium text-amber-200 ring-1 ring-amber-400/25">
                          Reply <ArrowUpRight size={12} />
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* 3. Ready to ship */}
              {showReady && sweep.readyToShip.length > 0 && (
                <section>
                  <div className="mb-2.5 flex items-center gap-2 px-1">
                    <GitMerge size={14} className="text-emerald-300" />
                    <h2 className="text-[13px] font-semibold text-neutral-100">Ready to ship</h2>
                    <span className="text-[12px] tabular-nums text-neutral-500">{sweep.readyToShip.length}</span>
                  </div>
                  <div className="divide-y divide-white/[0.05] overflow-hidden rounded-2xl bg-white/[0.025] ring-1 ring-emerald-400/20">
                    {sweep.readyToShip.map((item) => {
                      const change = item.change!;
                      return (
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
                          className="flex cursor-pointer flex-wrap items-center gap-3 px-4 py-3 transition-colors hover:bg-white/[0.03]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate text-[13.5px] font-medium text-neutral-100">
                                {change.title || item.thread.title || change.changeId}
                              </span>
                              <ProjectChip
                                name={item.projectName}
                                path={item.projectPath}
                                onClick={() => onOpenProject(item.projectId)}
                              />
                              <ChangeStatusPill change={change} compact />
                            </div>
                            <p className="mt-1 truncate text-[12.5px] text-neutral-400">{item.preview}</p>
                            <div className="mt-1.5 flex items-center gap-2 text-[11px] text-neutral-500">
                              <StarterBadge
                                starter={item.starter}
                                projectPath={item.starter.kind === 'bot' ? soleProjectPathOfBot(item.starter.bot) : null}
                                compact
                              />
                              <span>· {formatShortTime(new Date(item.activityAt))}</span>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <ViewChangeButton change={change} />
                            <ShipChangeButton
                              change={change}
                              threadId={item.thread.id}
                              onOpenThread={onOpenThread}
                              onShipped={onRefreshWorkspaces}
                            />
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                threadActions.settleThread(item.thread.id);
                              }}
                              className="inline-flex h-7 items-center rounded-md px-2 text-[12px] text-neutral-400 hover:bg-white/[0.07] hover:text-neutral-100"
                            >
                              Settle
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Subtle cleanup strip for already-landed threads */}
              {filter === 'all' && sweep.landedUnsettled.length > 0 && (
                <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-white/[0.02] px-4 py-3 ring-1 ring-white/[0.06]">
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-medium text-neutral-200">
                      {sweep.landedUnsettled.length} landed thread{sweep.landedUnsettled.length === 1 ? '' : 's'} still open
                    </div>
                    <div className="truncate text-[11.5px] text-neutral-500">
                      Already merged to main — settle them to keep your projects crisp.
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={settleAllLanded}
                    className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-white/[0.07] px-3 text-[12px] font-medium text-neutral-100 ring-1 ring-white/[0.1] hover:bg-white/[0.12]"
                  >
                    <Archive size={12} /> Settle all landed
                  </button>
                </section>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
