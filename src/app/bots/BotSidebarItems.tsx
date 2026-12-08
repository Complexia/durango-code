import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronDown,
  ChevronRight,
  Crown,
  Ellipsis,
  Eraser,
  Folder,
  GripVertical,
  Hand,
  Loader2,
  MessageCircleQuestion,
  Pause,
  Pin,
  Play,
  SquarePen,
  Trash2,
} from 'lucide-react';
import { botFaceDataUrl, botFaceSeed } from '../botFace';
import { ProjectBadge, ProjectMonogram } from '../ProjectBadge';
import { ProjectIcon } from '../ProjectIcon';
import { botIsWorking, type DesktopBot } from '../bots';
import type { BotWorkSummary } from '../commandCenter';
import { PIPELINE_STAGES } from '../CommandCenterPrimitives';
import type { FaceBot, SidebarProjectGroup } from './botCaches';

/** A bot's emoji, its project's icon when available, or its robot face (botFace.ts). */
export const BotIcon: React.FC<{ bot: FaceBot; px: number; projectPath?: string | null }> = ({ bot, px, projectPath }) => {
  if (bot.emoji) return <>{bot.emoji}</>;
  const seed = bot.faceSeed ?? (bot.id ? botFaceSeed({ id: bot.id, project: bot.project }) : bot.name);
  const face = <img src={botFaceDataUrl(seed)} width={px} height={px} alt="" draggable={false} className="block" />;
  if (!projectPath) return face;
  return (
    <ProjectIcon
      projectPath={projectPath}
      size={px}
      className="block rounded-[22%] !bg-transparent object-contain"
      fallback={face}
    />
  );
};

export const BotAvatar: React.FC<{ bot: FaceBot; size?: 'sm' | 'md'; projectPath?: string | null }> = ({
  bot,
  size = 'sm',
  projectPath,
}) => (
  <span
    className={`relative inline-flex shrink-0 items-center justify-center rounded-[10px] bg-white/[0.06] ring-1 ring-white/10 ${
      size === 'md' ? 'h-8 w-8 text-[16px]' : 'h-6 w-6 text-[13px]'
    }`}
    aria-hidden
  >
    <BotIcon bot={bot} px={size === 'md' ? 24 : 18} projectPath={projectPath} />
    {bot.role === 'primary' && <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-amber-400" />}
  </span>
);

export const ProjectGlyph: React.FC<{ size?: 'sm' | 'md'; projectPath?: string | null }> = ({ size = 'sm', projectPath }) => {
  const folder = <Folder size={size === 'md' ? 14 : 12} />;
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded-[10px] bg-white/[0.03] text-neutral-500 ring-1 ring-white/[0.06] ${
        size === 'md' ? 'h-8 w-8' : 'h-6 w-6'
      }`}
      aria-hidden
    >
      {projectPath ? (
        <ProjectIcon
          projectPath={projectPath}
          size={size === 'md' ? 24 : 18}
          className="block rounded-[22%] !bg-transparent object-contain"
          fallback={folder}
        />
      ) : (
        folder
      )}
    </span>
  );
};

export type BotMenuAction = {
  key: string;
  label: string;
  icon: React.ReactNode;
  danger?: boolean;
  run: () => void;
};

/** Hover `...` button and portaled dropdown menu for a sidebar bot row. */
export const BotRowMenu: React.FC<{
  botName: string;
  actions: BotMenuAction[];
  onOpenChange: (open: boolean) => void;
}> = ({ botName, actions, onOpenChange }) => {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);

  const setMenuOpen = useCallback(
    (value: boolean) => {
      setOpen(value);
      onOpenChange(value);
    },
    [onOpenChange]
  );

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const width = menuRef.current?.offsetWidth ?? 168;
    const height = menuRef.current?.offsetHeight ?? 112;
    const margin = 8;
    const left = Math.max(margin, Math.min(rect.right - width, window.innerWidth - width - margin));
    const below = rect.bottom + 4 + height + margin <= window.innerHeight;
    const top = below ? rect.bottom + 4 : Math.max(margin, rect.top - height - 4);
    setPosition({ top, left });
  }, [open, actions.length]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setMenuOpen(false);
      }
    };
    const onDismiss = () => setMenuOpen(false);
    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && triggerRef.current && target.contains(triggerRef.current)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', onDismiss);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', onDismiss);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, setMenuOpen]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        title="Bot options"
        aria-label={`Options for ${botName}`}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`inline-flex h-6 w-6 items-center justify-center rounded-md text-neutral-400 transition-colors duration-75 hover:bg-white/[0.08] hover:text-neutral-100 ${
          open ? 'bg-white/[0.08] text-neutral-100' : ''
        }`}
        onClick={(event) => {
          event.stopPropagation();
          setMenuOpen(!open);
        }}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <Ellipsis size={14} />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={`Options for ${botName}`}
            style={position ? { top: position.top, left: position.left } : { visibility: 'hidden', top: 0, left: 0 }}
            className="fixed z-[1100] w-[168px] animate-[sidebar-menu-in_120ms_cubic-bezier(0.22,1,0.36,1)] rounded-xl border border-white/10 bg-[rgb(24_24_27_/_0.98)] p-1 shadow-[0_16px_48px_rgb(0_0_0_/_0.5)] backdrop-blur-md"
            onClick={(event) => event.stopPropagation()}
          >
            {actions.map((action) => (
              <button
                key={action.key}
                type="button"
                role="menuitem"
                className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors duration-75 ${
                  action.danger ? 'text-red-300 hover:bg-red-500/10' : 'text-neutral-200 hover:bg-white/[0.07]'
                }`}
                onClick={(event) => {
                  event.stopPropagation();
                  setMenuOpen(false);
                  action.run();
                }}
              >
                <span className={`flex w-3.5 justify-center ${action.danger ? 'text-red-300' : 'text-neutral-400'}`}>{action.icon}</span>
                {action.label}
              </button>
            ))}
          </div>,
          document.body
        )}
    </>
  );
};

/** Lifted floating card shown under the cursor while dragging a bot row. */
export const BotDragPreview: React.FC<{ bot: DesktopBot; projectPath?: string | null }> = ({ bot, projectPath }) => {
  const working = botIsWorking(bot);
  return (
    <div className="flex h-9 w-full items-center gap-2.5 px-2 text-left">
      <span className="relative flex h-[22px] w-[22px] shrink-0 items-center justify-center text-[15px] leading-none" aria-hidden>
        <BotIcon bot={bot} px={22} projectPath={projectPath} />
        {bot.role === 'primary' && <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-amber-400" />}
      </span>
      <span className={`min-w-0 flex-1 truncate text-[14.5px] ${bot.unread > 0 ? 'font-semibold text-neutral-100' : 'text-neutral-200'}`}>
        {bot.name}
      </span>
      {bot.projectPrimary && (
        <span className="shrink-0 rounded-full bg-amber-400/12 px-1.5 text-[10px] font-medium leading-[16px] text-amber-300/90 ring-1 ring-amber-400/20">
          Primary
        </span>
      )}
      {bot.needsYou ? (
        <BotNeedsYouLabel />
      ) : bot.unread > 0 ? (
        <span className="shrink-0 rounded-full bg-sky-500 px-1.5 text-[11px] font-semibold leading-[18px] text-white">{bot.unread}</span>
      ) : working ? (
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-sky-400" />
      ) : null}
    </div>
  );
};

/** Lifted floating card shown under the cursor while dragging a collapsed or expanded project group. */
export const ProjectGroupDragPreview: React.FC<{ group: SidebarProjectGroup; expanded: boolean }> = ({ group, expanded }) => {
  const groupUnread = group.bots.reduce((sum, bot) => sum + bot.unread, 0);
  const groupWorking = group.bots.some((bot) => botIsWorking(bot));
  const groupNeedsYou = group.bots.some((bot) => bot.needsYou);
  return (
    <div className="flex h-7 w-full items-center gap-1.5 px-2 text-left">
      <ChevronRight size={11} className={`shrink-0 text-neutral-400 ${expanded ? 'rotate-90' : ''}`} aria-hidden />
      {group.path ? (
        <ProjectBadge project={{ name: group.name, path: group.path }} size={13} />
      ) : (
        <ProjectMonogram name={group.name} size={13} />
      )}
      <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium tracking-[0.01em] text-neutral-200">
        {group.name}
      </span>
      {expanded ? (
        <span className="shrink-0 rounded-full bg-white/[0.08] px-1.5 text-[10px] tabular-nums leading-[16px] text-neutral-300">
          {group.bots.length} {group.bots.length === 1 ? 'bot' : 'bots'}
        </span>
      ) : groupNeedsYou ? (
        <BotNeedsYouLabel compact />
      ) : groupUnread > 0 ? (
        <span className="shrink-0 rounded-full bg-sky-500 px-1.5 text-[10px] font-semibold leading-[16px] text-white">{groupUnread}</span>
      ) : groupWorking ? (
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-sky-400" />
      ) : (
        <span className="shrink-0 text-[10px] tabular-nums text-neutral-400">{group.bots.length}</span>
      )}
    </div>
  );
};

/**
 * A bot that waits on the person (it asked something, or a thread it started
 * needs them): the amber "Needs you" a thread row shows, louder than an
 * unread count or a working dot.
 */
export const BotNeedsYouLabel: React.FC<{ compact?: boolean }> = ({ compact = false }) => (
  <span
    className={`inline-flex shrink-0 items-center gap-1 font-medium text-amber-300 ${compact ? 'text-[10.5px]' : 'text-[11.5px]'}`}
    aria-label="Needs you"
  >
    <MessageCircleQuestion size={compact ? 11 : 13} className="shrink-0" />
    Needs you
  </span>
);

/** A compact one-line sidebar row: icon, name, hover menu, compact live work pills, and optional expandable nested threads preview. */
export const BotRow = React.memo(function BotRow({
  bot,
  projectPath,
  editProjectPath,
  isSoleProjectBot = false,
  workSummary,
  quickHasThreads = false,
  quickWorkingCount = 0,
  threadsExpanded = false,
  onToggleThreads,
  onOpenThread,
  title,
  active,
  sortable = false,
  reorderHint,
  dragGroupKey,
  dragIndex,
  dragGroupLength,
  onStartDrag,
  onReorderKeyDown,
  onClick,
  onEdit,
  onTogglePause,
  onMakePrimary,
  onClear,
  onDelete,
}: {
  bot: DesktopBot;
  projectPath?: string | null;
  editProjectPath?: string | null;
  isSoleProjectBot?: boolean;
  workSummary?: BotWorkSummary;
  quickHasThreads?: boolean;
  quickWorkingCount?: number;
  threadsExpanded?: boolean;
  onToggleThreads?: (botId: string) => void;
  onOpenThread?: (threadId: string) => boolean;
  title: string;
  active: boolean;
  sortable?: boolean;
  reorderHint?: string;
  dragGroupKey?: string;
  dragIndex?: number;
  dragGroupLength?: number;
  onStartDrag?: (
    event: React.PointerEvent<HTMLDivElement>,
    bot: DesktopBot,
    groupKey: string,
    projectPath: string | null
  ) => void;
  onReorderKeyDown?: (
    event: React.KeyboardEvent<HTMLDivElement>,
    bot: DesktopBot,
    groupKey: string,
    index: number,
    groupLength: number
  ) => void;
  onClick: (botId: string) => void;
  onEdit: (bot: DesktopBot, projectPath: string | null, isSoleProjectBot: boolean) => void;
  onTogglePause?: (bot: DesktopBot) => void;
  onMakePrimary?: (bot: DesktopBot) => void;
  onClear: (bot: DesktopBot) => void;
  onDelete?: (bot: DesktopBot) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const working = botIsWorking(bot);
  const activeThreads = workSummary?.activeThreads ?? [];
  const hasThreads = activeThreads.length > 0 || quickHasThreads;
  const readyCount = workSummary?.readyCount ?? 0;
  const runningThreadCount = workSummary ? workSummary.workingCount : quickWorkingCount;
  const actions: BotMenuAction[] = menuOpen
    ? [
        {
          key: 'edit',
          label: 'Edit',
          icon: <SquarePen size={13} />,
          run: () => onEdit(bot, editProjectPath !== undefined ? editProjectPath : (projectPath ?? null), isSoleProjectBot),
        },
        ...(onTogglePause
          ? [
              {
                key: 'pause',
                label: bot.paused ? 'Resume' : 'Pause',
                icon: bot.paused ? <Play size={13} /> : <Pause size={13} />,
                run: () => void onTogglePause(bot),
              },
            ]
          : []),
        ...(onMakePrimary
          ? [{ key: 'make-primary', label: 'Make primary', icon: <Crown size={13} />, run: () => void onMakePrimary(bot) }]
          : []),
        { key: 'clear', label: 'Clear', icon: <Eraser size={13} />, run: () => void onClear(bot) },
        ...(onDelete ? [{ key: 'delete', label: 'Delete', icon: <Trash2 size={13} />, danger: true, run: () => void onDelete(bot) }] : []),
      ]
    : [];
  return (
    <div>
      <div
        role="button"
        tabIndex={0}
        data-bot-row-id={bot.id}
        onClick={() => onClick(bot.id)}
        onPointerDown={
          sortable && !menuOpen && onStartDrag && dragGroupKey
            ? (event) => onStartDrag(event, bot, dragGroupKey, projectPath ?? null)
            : undefined
        }
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (sortable && onReorderKeyDown && dragGroupKey && dragIndex !== undefined && dragGroupLength !== undefined) {
            onReorderKeyDown(event, bot, dragGroupKey, dragIndex, dragGroupLength);
            if (event.defaultPrevented) return;
          }
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onClick(bot.id);
          }
        }}
        title={title}
        aria-current={active ? 'true' : undefined}
        aria-roledescription={sortable ? 'sortable bot' : undefined}
        aria-description={sortable && reorderHint ? `Drag or press ${reorderHint} to reorder within this project` : undefined}
        className={`group relative flex h-9 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left transition-colors duration-75 ${
          bot.needsYou
            ? `bg-amber-400/[0.09] hover:bg-amber-400/[0.13] ${active ? 'ring-1 ring-inset ring-white/[0.12]' : ''}`
            : active
              ? 'bg-white/[0.08]'
              : menuOpen
                ? 'bg-white/[0.06]'
                : 'hover:bg-white/[0.045]'
        }`}
      >
        {sortable && (
          <GripVertical
            size={9}
            className="pointer-events-none absolute -left-1 top-1/2 -translate-y-1/2 text-neutral-500 opacity-0 transition-opacity duration-100 group-hover:opacity-55"
            aria-hidden
          />
        )}
        <span className="relative flex h-[22px] w-[22px] shrink-0 items-center justify-center text-[15px] leading-none" aria-hidden>
          <BotIcon bot={bot} px={22} projectPath={projectPath} />
          {bot.role === 'primary' && <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-amber-400" />}
        </span>
        <span className={`min-w-0 flex-1 truncate text-[14px] ${bot.unread > 0 ? 'font-semibold text-neutral-100' : 'text-neutral-300'}`}>
          {bot.name}
        </span>
        {bot.projectPrimary && !bot.needsYou && readyCount === 0 && (
          <span className="shrink-0 rounded-full bg-amber-400/12 px-1.5 text-[10px] font-medium leading-[16px] text-amber-300/90 ring-1 ring-amber-400/20">
            Primary
          </span>
        )}
        <span
          className={`shrink-0 items-center gap-1 ${
            menuOpen
              ? 'hidden'
              : 'flex group-hover:hidden group-focus-visible:hidden group-has-[:focus-visible]:hidden'
          }`}
        >
          {bot.needsYou ? (
            <BotNeedsYouLabel compact />
          ) : readyCount > 0 ? (
            <span
              className="rounded-full bg-emerald-400/15 px-1.5 text-[10px] font-medium leading-[16px] tabular-nums text-emerald-300 ring-1 ring-emerald-400/25"
              title={`${readyCount} ready to ship`}
            >
              {readyCount} ready
            </span>
          ) : bot.unread > 0 ? (
            <span className="rounded-full bg-sky-500 px-1.5 text-[11px] font-semibold leading-[18px] text-white">{bot.unread}</span>
          ) : runningThreadCount > 0 ? (
            <span
              className="inline-flex items-center gap-1 rounded-full bg-sky-400/12 px-1.5 text-[10px] font-medium leading-[16px] tabular-nums text-sky-300"
              title={`${runningThreadCount} running`}
            >
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400" />
              {runningThreadCount}
            </span>
          ) : working ? (
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400" />
          ) : bot.paused ? (
            <Pause size={11} className="text-neutral-600" />
          ) : null}
        </span>
        {hasThreads && onToggleThreads && (
          <button
            type="button"
            data-no-drag="true"
            aria-label={threadsExpanded ? `Hide ${bot.name} active threads` : `Show ${bot.name} active threads`}
            aria-expanded={threadsExpanded}
            title={`${activeThreads.length} active thread${activeThreads.length === 1 ? '' : 's'}`}
            onClick={(event) => {
              event.stopPropagation();
              onToggleThreads(bot.id);
            }}
            className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-neutral-500 transition-colors hover:bg-white/[0.08] hover:text-neutral-200 ${
              threadsExpanded ? 'text-neutral-300' : 'opacity-65 group-hover:opacity-100'
            }`}
          >
            <ChevronRight size={11} className={`transition-transform duration-150 ${threadsExpanded ? 'rotate-90' : ''}`} />
          </button>
        )}
        <span
          data-no-drag="true"
          className={`-mr-0.5 shrink-0 items-center ${
            menuOpen
              ? 'flex'
              : 'hidden group-hover:flex group-focus-visible:flex group-has-[:focus-visible]:flex'
          }`}
          onClick={(event) => event.stopPropagation()}
        >
          <BotRowMenu botName={bot.name} actions={actions} onOpenChange={setMenuOpen} />
        </span>
      </div>
      {hasThreads && threadsExpanded && onOpenThread && (
        <ul className="mb-1 ml-[19px] mt-0.5 space-y-px border-l border-white/[0.07] pl-2">
          {activeThreads.slice(0, 5).map((item) => {
            const look = PIPELINE_STAGES[item.stage];
            return (
              <li key={item.thread.id}>
                <button
                  type="button"
                  onClick={() => onOpenThread(item.thread.id)}
                  title={`${item.thread.title || 'Thread'} — ${item.preview}`}
                  className="flex h-6 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-[11.5px] text-neutral-400 transition-colors duration-75 hover:bg-white/[0.05] hover:text-neutral-100"
                >
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${look.dot}`} />
                  <span className="min-w-0 flex-1 truncate">{item.thread.title || 'Thread'}</span>
                  {item.change?.isReadyToShip && (
                    <span className="shrink-0 text-[9.5px] font-medium text-emerald-300/90">ship</span>
                  )}
                </button>
              </li>
            );
          })}
          {activeThreads.length > 5 && (
            <li className="px-1.5 py-0.5 text-[10.5px] text-neutral-500">+{activeThreads.length - 5} more in flight</li>
          )}
        </ul>
      )}
    </div>
  );
});
