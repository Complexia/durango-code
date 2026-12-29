import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlarmClock,
  Archive,
  ArchiveRestore,
  AtSign,
  Check,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Clock,
  Columns2,
  MessageCircleQuestion,
  MonitorSmartphone,
  Ellipsis,
  FolderPlus,
  GitBranch,
  History,
  Pin,
  PinOff,
  Search,
  SquarePen,
  Trash2,
  X,
} from 'lucide-react';
import { isNoProjectId, NO_PROJECT_ID, NO_PROJECT_NAME, type Project, type Thread } from '../store';
import type { OrionState } from '../store/types';
import { agentProviders } from '../agentCatalog';
import { InlineRenameInput } from './fileTree';
import { ProjectBadge } from './ProjectBadge';
import { SidebarFooter, type SidebarFooterProps } from './SidebarFooter';
import { warmSearchIndex } from './threadSearch';

const SidebarSearchPanel = React.lazy(() =>
  import('./SidebarSearchPanel').then((m) => ({ default: m.SidebarSearchPanel }))
);
import { formatShortTime, getThreadActivityTime } from './time';
import { useSidebarResize } from './useSidebarResize';
import { startThreadHover } from './threadHover';
import { useThreadRowReorder } from './useThreadRowReorder';
import { THREAD_DRAG_MIME } from './SavedViewsSection';
import {
  countSidebarThreadsStatus,
  createSidebarDateBounds,
  filterSidebarThreads,
  formatWorkedDuration,
  sidebarThreadDateGroup,
  threadSidebarTone,
  threadWorkedMs,
  type SidebarDateGroup,
  type SidebarV2Lists,
  type SidebarV2View,
  type SidebarV2ViewsSettings,
} from './threadLists';
import ThemeSlot from './themes/ThemeSlot';
import { AGENTS_SIDEBAR_STORAGE_KEY, SidebarModeHeader } from './SidebarModeHeader';
import { confirmDeleteThreadDialog } from './deleteThreadDialog';

// The Threads tab's sidebar ("sidebar v2"), after T3 Code's: one flat list of
// threads. Under the shared Projects | Threads | Bots header
// (SidebarModeHeader.tsx), its own row holds search, New agent, Add project
// and a views menu that toggles Pinned, Working, Snoozed and Settled.
// A row can be snoozed (it leaves the list until its run finishes or it needs
// you) or settled (archived until you restore it or send it a new message).

const PAGE_SIZE = 40;

const VIEW_LABELS: Record<SidebarV2View, string> = {
  pinned: 'Pinned',
  working: 'Working',
  recent: 'Recent',
  snoozed: 'Snoozed',
  settled: 'Settled',
};
// Sections in sidebar order. Recent (every thread you haven't snoozed or
// settled, pinned ones included) is always shown; the menu toggles the others.
const VIEW_ORDER: SidebarV2View[] = ['pinned', 'working', 'recent', 'snoozed', 'settled'];
const TOGGLEABLE_VIEWS: SidebarV2View[] = ['pinned', 'working', 'snoozed', 'settled'];
const VIEW_EMPTY_LABELS: Record<SidebarV2View, string> = {
  pinned: 'Nothing pinned',
  working: 'Nothing running',
  recent: 'No threads yet',
  snoozed: 'Nothing snoozed',
  settled: 'Nothing settled yet',
};
const VIEW_MENU_HINTS: Partial<Record<SidebarV2View, string>> = {
  pinned: 'Also list pinned threads at the top',
  working: 'Also list every running thread, snoozed ones included',
};

/** Row actions. App passes one stable object so memoized rows skip re-renders. */
export type SidebarV2Actions = {
  selectThread: (id: string | null) => void;
  openThreadInSplit: (id: string) => void;
  surfaceThreadInSidebar: (threadId: string) => Thread | null;
  setActiveTab: (tab: 'agents' | 'code') => void;
  updateThread: (id: string, updates: Partial<Thread>) => void;
  branchThread: (sourceThreadId: string) => Promise<string | null>;
  copyThreadReference: (threadId: string) => Promise<void> | void;
  pinThread: (threadId: string) => void;
  unpinThread: (threadId: string) => void;
  snoozeThread: (threadId: string) => void;
  unsnoozeThread: (threadId: string) => void;
  settleThread: (threadId: string) => void;
  unsettleThread: (threadId: string) => void;
  deleteThreadWithRuntime: (
    threadId: string,
    options?: { deleteAntigravitySession?: boolean; cleanSessionIds?: string[] }
  ) => Promise<void>;
  /** A thread on another machine is likely to be opened: read its copy now. */
  readAheadRemoteThread: (threadId: string) => void;
  modelLabel: (thread: Thread) => string | null;
  renderThreadCliBadge: (thread: Thread) => React.JSX.Element | null;
};

export type SidebarV2Model = {
  actions: SidebarV2Actions;
  projects: Project[];
  noProject: Project | null;
  selectedThreadId: string | null;
  paneThreadIds: string[];
  /** Thread lists per view, already filtered and ordered. */
  threadsByView: SidebarV2Lists;
  views: SidebarV2ViewsSettings;
  setViewVisible: (view: SidebarV2View, visible: boolean) => void;
  /** Saves where dragged threads were put. */
  placeThreads: OrionState['placeSidebarThreads'];
  /** Threads with a question or approval waiting on the user. */
  attentionThreadIds: ReadonlyMap<string, number>;
  /** A project picked in search: v2 starts a new thread there. */
  selectProject: (id: string) => void;
  handleNewAgent: () => void;
  handleAddProject: () => void;
  threadSearchOpen: boolean;
  setThreadSearchOpen: React.Dispatch<React.SetStateAction<boolean>>;
  threadSearchRef: React.RefObject<HTMLDivElement | null>;
  /** Machines and saved views, rendered above the threads when present. */
  extraSections?: React.ReactNode;
  sidebarFooterProps: SidebarFooterProps;
};

// Dropdown / popover close-on-outside-click and Escape.
const useDismiss = (open: boolean, ref: React.RefObject<HTMLElement | null>, close: () => void) => {
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [close, open, ref]);
};

const HeaderIconButton: React.FC<
  React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string; active?: boolean }
> = ({ label, active, className, children, ...rest }) => (
  <button
    type="button"
    title={label}
    aria-label={label}
    className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-neutral-400 transition-colors duration-100 hover:bg-white/[0.07] hover:text-neutral-100 ${
      active ? 'bg-white/[0.08] text-neutral-100' : ''
    } ${className ?? ''}`}
    {...rest}
  >
    {children}
  </button>
);

const ViewsMenu = React.memo(function ViewsMenu({
  views,
  counts,
  setViewVisible,
  attentionOnly,
  onToggleAttentionOnly,
  attentionCount,
  projects,
  projectFilterId,
  onSelectProjectFilter,
}: {
  views: SidebarV2ViewsSettings;
  counts: Record<SidebarV2View, number>;
  setViewVisible: (view: SidebarV2View, visible: boolean) => void;
  attentionOnly: boolean;
  onToggleAttentionOnly: () => void;
  attentionCount: number;
  projects: Project[];
  projectFilterId: string | null;
  onSelectProjectFilter: (projectId: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, ref, close);
  const hasFilter = attentionOnly || projectFilterId !== null;
  return (
    <div className="relative" ref={ref}>
      <HeaderIconButton
        label={hasFilter ? 'Show & filter threads (filtered)' : 'Show & filter threads'}
        active={open || hasFilter}
        aria-haspopup="menu"
        aria-expanded={open}
        className="relative"
        onClick={() => setOpen((value) => !value)}
      >
        <History size={15} />
        {hasFilter && (
          <span
            className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[var(--accent)]"
            aria-hidden
          />
        )}
      </HeaderIconButton>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-[calc(100%+6px)] z-50 max-h-[min(70vh,420px)] w-[224px] overflow-y-auto animate-[sidebar-menu-in_120ms_cubic-bezier(0.22,1,0.36,1)] rounded-xl border border-white/10 bg-[rgb(24_24_27_/_0.98)] p-1 shadow-[0_16px_48px_rgb(0_0_0_/_0.5)]"
        >
          <div className="px-2.5 pb-1 pt-1.5 text-[11px] font-medium text-neutral-500">Show in sidebar</div>
          {TOGGLEABLE_VIEWS.map((view) => (
            <button
              key={view}
              type="button"
              role="menuitemcheckbox"
              aria-checked={views[view]}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-neutral-200 transition-colors duration-75 hover:bg-white/[0.07]"
              onClick={() => setViewVisible(view, !views[view])}
            >
              <span
                className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors duration-100 ${
                  views[view] ? 'border-[var(--accent)] bg-[var(--accent)] text-white' : 'border-white/20'
                }`}
              >
                {views[view] && <Check size={11} strokeWidth={3} />}
              </span>
              <span className="flex-1" title={VIEW_MENU_HINTS[view]}>
                {VIEW_LABELS[view]}
              </span>
              <span className="text-[12px] tabular-nums text-neutral-500">{counts[view]}</span>
            </button>
          ))}

          <div className="my-1 border-t border-white/[0.08]" role="separator" />
          <div className="px-2.5 pb-1 pt-1 text-[11px] font-medium text-neutral-500">Filter</div>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={attentionOnly}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-neutral-200 transition-colors duration-75 hover:bg-white/[0.07]"
            onClick={onToggleAttentionOnly}
          >
            <span
              className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors duration-100 ${
                attentionOnly ? 'border-amber-400 bg-amber-400 text-neutral-950' : 'border-white/20'
              }`}
            >
              {attentionOnly && <Check size={11} strokeWidth={3} />}
            </span>
            <span className="flex flex-1 items-center gap-1.5">
              <span>Needs attention</span>
              {attentionCount > 0 && <span className="h-1.5 w-1.5 rounded-full bg-amber-400" aria-hidden />}
            </span>
            <span className="text-[12px] tabular-nums text-neutral-500">{attentionCount}</span>
          </button>

          {projects.length > 0 && (
            <>
              <div className="my-1 border-t border-white/[0.08]" role="separator" />
              <div className="px-2.5 pb-1 pt-1 text-[11px] font-medium text-neutral-500">Project</div>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={projectFilterId === null}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-neutral-200 transition-colors duration-75 hover:bg-white/[0.07]"
                onClick={() => onSelectProjectFilter(null)}
              >
                <span className="flex-1 truncate">All projects</span>
                {projectFilterId === null && <Check size={13} className="shrink-0 text-[var(--accent)]" />}
              </button>
              {projects.map((project) => {
                const active = projectFilterId === project.id;
                const noProj = isNoProjectId(project.id);
                return (
                  <button
                    key={project.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-neutral-200 transition-colors duration-75 hover:bg-white/[0.07]"
                    onClick={() => onSelectProjectFilter(active ? null : project.id)}
                  >
                    {noProj ? (
                      <span className="h-[14px] w-[14px] shrink-0 rounded-[4px] border border-dashed border-neutral-500" aria-hidden />
                    ) : (
                      <ProjectBadge project={project} size={14} />
                    )}
                    <span className="min-w-0 flex-1 truncate">{noProj ? NO_PROJECT_NAME : project.name}</span>
                    {active && <Check size={13} className="shrink-0 text-[var(--accent)]" />}
                  </button>
                );
              })}
            </>
          )}
        </div>
      )}
    </div>
  );
});

type RowMenuAction = {
  key: string;
  label: string;
  icon: React.ReactNode;
  danger?: boolean;
  run: () => void;
};

const ROW_MENU_WIDTH = 186;
const ROW_MENU_MARGIN = 8;

const ThreadRowMenu: React.FC<{
  actions: RowMenuAction[];
  label: string;
  open: boolean;
  contextPoint: { x: number; y: number } | null;
  onOpenChange: (open: boolean) => void;
}> = ({ actions, label, open, contextPoint, onOpenChange }) => {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);

  const close = useCallback(() => onOpenChange(false), [onOpenChange]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (menuRef.current && target && menuRef.current.contains(target)) return;
      close();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
    };
  }, [close, open]);

  // Portal to body and measure so menus near the bottom of .sidebar-content
  // flip upward instead of clipping.
  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    const menu = menuRef.current;
    const width = menu?.offsetWidth || ROW_MENU_WIDTH;
    const height = menu?.offsetHeight || actions.length * 32 + 10;
    const maxLeft = Math.max(ROW_MENU_MARGIN, window.innerWidth - width - ROW_MENU_MARGIN);
    const maxTop = Math.max(ROW_MENU_MARGIN, window.innerHeight - height - ROW_MENU_MARGIN);

    if (contextPoint) {
      const preferBelow = contextPoint.y + height + ROW_MENU_MARGIN <= window.innerHeight;
      const top = preferBelow
        ? contextPoint.y
        : Math.max(ROW_MENU_MARGIN, Math.min(contextPoint.y - height, maxTop));
      const preferRight = contextPoint.x + width + ROW_MENU_MARGIN <= window.innerWidth;
      const left = preferRight
        ? contextPoint.x
        : Math.max(ROW_MENU_MARGIN, Math.min(contextPoint.x - width, maxLeft));
      setPosition({ left, top });
      return;
    }

    const anchor = triggerRef.current?.getBoundingClientRect();
    if (!anchor) return;
    const gap = 4;
    const overflowsBottom = anchor.bottom + gap + height > window.innerHeight - ROW_MENU_MARGIN;
    const fitsAbove = anchor.top - gap - height >= ROW_MENU_MARGIN;
    const top =
      overflowsBottom && fitsAbove
        ? anchor.top - gap - height
        : Math.max(ROW_MENU_MARGIN, Math.min(anchor.bottom + gap, maxTop));
    const left = Math.max(ROW_MENU_MARGIN, Math.min(anchor.right - width, maxLeft));
    setPosition({ left, top });
  }, [actions.length, contextPoint, open]);

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        title="Thread options"
        aria-label={`Options for ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-neutral-400 hover:bg-white/[0.08] hover:text-neutral-100"
        onClick={(event) => {
          event.stopPropagation();
          onOpenChange(!open);
        }}
      >
        <Ellipsis size={14} />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={position ?? { left: -9999, top: -9999, visibility: 'hidden' }}
            className="fixed z-[1060] w-[186px] animate-[sidebar-menu-in_120ms_cubic-bezier(0.22,1,0.36,1)] rounded-xl border border-white/10 bg-[rgb(24_24_27_/_0.98)] p-1 shadow-[0_16px_48px_rgb(0_0_0_/_0.5)]"
          >
            {actions.map((action) => (
              <button
                key={action.key}
                type="button"
                role="menuitem"
                className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors duration-75 hover:bg-white/[0.07] ${
                  action.danger ? 'text-red-300 hover:bg-red-500/10' : 'text-neutral-200'
                }`}
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenChange(false);
                  action.run();
                }}
              >
                <span className="flex w-3.5 justify-center text-neutral-400">{action.icon}</span>
                {action.label}
              </button>
            ))}
          </div>,
          document.body
        )}
    </div>
  );
};

const HOVER_CARD_WIDTH = 300;
const HOVER_CARD_GAP = 8;

const ThreadHoverCard: React.FC<{
  anchor: DOMRect;
  thread: Thread;
  project: Project | undefined;
  modelLabel: string | null;
}> = ({ anchor, thread, project, modelLabel }) => {
  const cardRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: anchor.right + HOVER_CARD_GAP, top: anchor.top });
  // Beside the row: to its right in the sidebar; where a row is too wide for
  // that (Sidebar v3's project page), to its left, else below it. Always
  // inside the window.
  useLayoutEffect(() => {
    const height = cardRef.current?.offsetHeight ?? 0;
    const width = cardRef.current?.offsetWidth ?? HOVER_CARD_WIDTH;
    const margin = 8;
    const clampTop = (value: number) => Math.max(margin, Math.min(value, window.innerHeight - height - margin));
    if (anchor.right + HOVER_CARD_GAP + width + margin <= window.innerWidth) {
      setPosition({ left: anchor.right + HOVER_CARD_GAP, top: clampTop(anchor.top) });
    } else if (anchor.left - HOVER_CARD_GAP - width >= margin) {
      setPosition({ left: anchor.left - HOVER_CARD_GAP - width, top: clampTop(anchor.top) });
    } else {
      const below = anchor.bottom + 6 + height + margin <= window.innerHeight;
      setPosition({
        left: Math.max(margin, Math.min(anchor.right - width, window.innerWidth - width - margin)),
        top: clampTop(below ? anchor.bottom + 6 : anchor.top - height - 6),
      });
    }
  }, [anchor.top, anchor.left, anchor.right, anchor.bottom]);
  const status =
    thread.status === 'running'
      ? 'Working'
      : thread.status === 'error'
        ? 'Stopped with an error'
        : thread.snoozedAt
          ? 'Snoozed'
          : thread.settledAt
            ? 'Settled'
            : null;
  return createPortal(
    <div
      ref={cardRef}
      role="tooltip"
      className="pointer-events-none fixed z-[1050] w-[300px] max-w-[calc(100vw-16px)] animate-[sidebar-menu-in_140ms_cubic-bezier(0.22,1,0.36,1)] rounded-xl border border-white/10 bg-[rgb(20_20_22_/_0.98)] px-3.5 py-3 text-neutral-200 shadow-[0_16px_48px_rgb(0_0_0_/_0.55)]"
      style={position}
    >
      <div className="text-[13px] font-semibold leading-snug text-neutral-100">{thread.title}</div>
      <div className="mt-2 flex flex-col gap-1.5 text-[12px] text-neutral-400">
        <div className="flex min-w-0 items-center gap-2">
          {project && !isNoProjectId(project.id) ? (
            <ProjectBadge project={project} size={14} />
          ) : (
            <span className="h-3.5 w-3.5 shrink-0 rounded-[4px] border border-dashed border-neutral-500" />
          )}
          <span className="truncate">
            {project && !isNoProjectId(project.id) ? project.name : (thread.remote?.projectName ?? NO_PROJECT_NAME)}
          </span>
        </div>
        {modelLabel && (
          <div className="flex items-center gap-2">
            <span className="flex w-3.5 justify-center">
              <span className="h-1.5 w-1.5 rounded-full bg-neutral-500" />
            </span>
            <span className="truncate">{modelLabel}</span>
          </div>
        )}
        <div className="flex items-center gap-2">
          <Clock size={13} className="shrink-0" />
          <span className="truncate">
            {threadWorkedMs(thread) > 0 ? `Worked ${formatWorkedDuration(threadWorkedMs(thread))} · ` : ''}
            {lastActiveLabel(thread)}
          </span>
        </div>
        {thread.remote && (
          <div className="flex items-center gap-2">
            <MonitorSmartphone size={13} className="shrink-0" />
            <span className="truncate">Runs on {thread.remote.machineName}</span>
          </div>
        )}
        {thread.durangoWorkspace && (
          <div className="flex items-center gap-2">
            <GitBranch size={13} className="shrink-0" />
            <span className="truncate">Workspace {thread.durangoWorkspace.name}</span>
          </div>
        )}
      </div>
      {status && <div className="mt-2.5 border-t border-white/[0.06] pt-2 text-[12px] text-neutral-400">{status}</div>}
    </div>,
    document.body
  );
};

// Snoozing or settling a row slides the next one under the pointer, with its
// own Snooze/Settle in the same spot, so quick repeated clicks would put away
// thread after thread. A put-away click right after another is ignored.
const PUT_AWAY_REPEAT_GUARD_MS = 400;
let lastPutAwayAt = 0;
const putAwayOnce = (putAway: () => void) => {
  const now = Date.now();
  if (now - lastPutAwayAt < PUT_AWAY_REPEAT_GUARD_MS) return;
  lastPutAwayAt = now;
  putAway();
};

export type ThreadRowProps = {
  thread: Thread;
  view: SidebarV2View;
  project: Project | undefined;
  selected: boolean;
  inSplit: boolean;
  needsAttention: boolean;
  renaming: boolean;
  actions: SidebarV2Actions;
  onStartRename: (threadId: string) => void;
  onEndRename: () => void;
  /** The hover card at the pointer instead of beside the row (wide rows, e.g. Sidebar v3's project page). */
  hoverAtPointer?: boolean;
  /** Being dragged: dimmed where it was. */
  dragging?: boolean;
};

const EMPTY_ROW_MENU_ACTIONS: RowMenuAction[] = [];

// Also Sidebar v3's project page threads (BotsWorkspace.tsx).
export const ThreadRow = React.memo(function ThreadRow({
  thread,
  view,
  project,
  selected,
  inSplit,
  needsAttention,
  renaming,
  actions: model,
  onStartRename,
  onEndRename,
  hoverAtPointer = false,
  dragging = false,
}: ThreadRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuContextPoint, setMenuContextPoint] = useState<{ x: number; y: number } | null>(null);
  const [hoverAnchor, setHoverAnchor] = useState<DOMRect | null>(null);
  const handleMenuOpenChange = useCallback((open: boolean) => {
    setMenuOpen(open);
    if (!open) setMenuContextPoint(null);
  }, []);
  const rowRef = useRef<HTMLDivElement>(null);
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  // The card's anchor: the row, or a point just off the pointer.
  const hoverAnchorNow = () => {
    const pointer = pointerRef.current;
    if (hoverAtPointer && pointer) return new DOMRect(pointer.x + 6, pointer.y + 10, 0, 0);
    return rowRef.current?.getBoundingClientRect() ?? null;
  };
  const dismissHoverRef = useRef<(() => void) | null>(null);
  const dismissHover = () => dismissHoverRef.current?.();
  useEffect(() => dismissHover, []);

  const tone = threadSidebarTone(thread, needsAttention);
  // Running threads can't be settled until their run ends (snoozing is fine:
  // it wakes when the run ends). Their status label swaps cleanly with hover
  // quick actions so narrow sidebars never collide.
  const running = thread.status === 'running';
  // As in T3: the row's number is how long the thread's agents have worked.
  const workedMs = useMemo(() => threadWorkedMs(thread), [thread]);
  const statusLabel =
    thread.status === 'running' || tone || needsAttention ? (
      <ThreadStatusLabel thread={thread} tone={tone} needsInput={needsAttention} />
    ) : null;
  // Settled threads recede until hovered, as in T3 (also in Pinned).
  const recede = !!thread.settledAt && !selected;
  const isNoProject = !project || isNoProjectId(project.id);
  // Another machine's thread whose project isn't here: its name there.
  const projectName = isNoProject ? (thread.remote?.projectName ?? NO_PROJECT_NAME) : project.name;

  const actions = useMemo<RowMenuAction[]>(() => {
    if (!menuOpen) return EMPTY_ROW_MENU_ACTIONS;
    const menuActions: (RowMenuAction | null)[] = [
      !inSplit && !selected
        ? {
            key: 'open-in-split',
            label: 'Open in split',
            icon: <Columns2 size={13} />,
            run: () => {
              model.openThreadInSplit(thread.id);
              model.setActiveTab('agents');
            },
          }
        : null,
      { key: 'rename', label: 'Rename', icon: <SquarePen size={13} />, run: () => onStartRename(thread.id) },
      { key: 'branch', label: 'Branch', icon: <GitBranch size={13} />, run: () => model.branchThread(thread.id) },
      {
        key: 'copy-thread-id',
        label: 'Copy thread ID',
        icon: <AtSign size={13} />,
        run: () => {
          void model.copyThreadReference(thread.id);
        },
      },
      thread.pinnedAt
        ? { key: 'unpin', label: 'Unpin', icon: <PinOff size={13} />, run: () => model.unpinThread(thread.id) }
        : { key: 'pin', label: 'Pin', icon: <Pin size={13} />, run: () => model.pinThread(thread.id) },
      thread.snoozedAt
        ? { key: 'unsnooze', label: 'Unsnooze', icon: <AlarmClock size={13} />, run: () => model.unsnoozeThread(thread.id) }
        : { key: 'snooze', label: 'Snooze', icon: <Clock size={13} />, run: () => model.snoozeThread(thread.id) },
      thread.settledAt
        ? {
            key: 'unsettle',
            label: 'Restore',
            icon: <ArchiveRestore size={13} />,
            run: () => model.unsettleThread(thread.id),
          }
        : running
          ? null
          : { key: 'settle', label: 'Settle', icon: <Archive size={13} />, run: () => model.settleThread(thread.id) },
      {
        key: 'delete',
        label: 'Delete',
        icon: <Trash2 size={13} />,
        danger: true,
        run: () => {
          void confirmDeleteThreadDialog(thread.id).then(
            ({ confirmed, deleteAntigravitySession, cleanSessionIds }) => {
              if (confirmed) {
                void model.deleteThreadWithRuntime(thread.id, {
                  deleteAntigravitySession,
                  cleanSessionIds,
                });
              }
            }
          );
        },
      },
    ];
    return menuActions.filter((action): action is RowMenuAction => action !== null);
  }, [inSplit, menuOpen, model, onStartRename, running, selected, thread.id, thread.pinnedAt, thread.settledAt, thread.snoozedAt]);

  const toneClass =
    tone === 'attention'
      ? 'bg-amber-400/[0.09] hover:bg-amber-400/[0.13]'
      : tone === 'finished'
        ? 'bg-emerald-400/[0.08] hover:bg-emerald-400/[0.12]'
        : selected
          ? 'bg-white/[0.08]'
          : 'hover:bg-white/[0.045]';
  const selectedRing = selected && tone ? 'ring-1 ring-inset ring-white/[0.12]' : '';

  // Hover actions replace the time: snooze/settle for live threads, wake /
  // restore inside the Snoozed and Settled views (and for a settled thread
  // that stays in Pinned, or a snoozed one listed under Working).
  const quickActions =
    view === 'settled' || thread.settledAt ? (
      <QuickAction label="Restore to sidebar" onClick={() => model.unsettleThread(thread.id)}>
        <ArchiveRestore size={13} />
        <span>Restore</span>
      </QuickAction>
    ) : view === 'snoozed' || thread.snoozedAt ? (
      <>
        <QuickAction label="Unsnooze thread" onClick={() => model.unsnoozeThread(thread.id)} iconOnly>
          <AlarmClock size={13} />
        </QuickAction>
        {!running && (
          <QuickAction label="Settle thread" onClick={() => putAwayOnce(() => model.settleThread(thread.id))}>
            <Check size={13} />
            <span>Settle</span>
          </QuickAction>
        )}
      </>
    ) : (
      <>
        <QuickAction label="Snooze thread" onClick={() => putAwayOnce(() => model.snoozeThread(thread.id))} iconOnly>
          <Clock size={13} />
        </QuickAction>
        {!running && (
          <QuickAction label="Settle thread" onClick={() => putAwayOnce(() => model.settleThread(thread.id))}>
            <Check size={13} />
            <span>Settle</span>
          </QuickAction>
        )}
      </>
    );

  return (
    <div
      ref={rowRef}
      data-thread-id={thread.id}
      className={`group relative mx-1.5 cursor-pointer rounded-lg px-2.5 py-[7px] transition-colors duration-100 ${toneClass} ${selectedRing} ${
        menuOpen ? 'bg-white/[0.06]' : ''
      } ${dragging ? 'opacity-40' : ''}`}
      draggable={!renaming}
      onDragStart={(event) => {
        dismissHover();
        event.dataTransfer.setData(THREAD_DRAG_MIME, thread.id);
        event.dataTransfer.setData('text/plain', thread.id);
        // Copy: split view and @mentions. Move: another spot in the sidebar.
        event.dataTransfer.effectAllowed = 'copyMove';
      }}
      onMouseEnter={(event) => {
        dismissHover();
        pointerRef.current = { x: event.clientX, y: event.clientY };
        // Hovered on the way to a click: another machine's thread starts
        // loading now, so it opens current.
        if (thread.remote) model.readAheadRemoteThread(thread.id);
        dismissHoverRef.current = startThreadHover(
          event.currentTarget,
          () => setHoverAnchor(hoverAnchorNow()),
          () => {
            dismissHoverRef.current = null;
            setHoverAnchor(null);
          }
        );
      }}
      onMouseMove={
        hoverAtPointer
          ? (event) => {
              pointerRef.current = { x: event.clientX, y: event.clientY };
              // Shown already: it follows the pointer.
              if (hoverAnchor) setHoverAnchor(hoverAnchorNow());
            }
          : undefined
      }
      onMouseLeave={dismissHover}
      onMouseDown={dismissHover}
      onClick={(event) => {
        if (renaming) return;
        if (event.metaKey || event.ctrlKey) {
          model.openThreadInSplit(thread.id);
        } else {
          model.selectThread(thread.id);
        }
        model.setActiveTab('agents');
      }}
      onContextMenu={(event) => {
        if (renaming) return;
        event.preventDefault();
        event.stopPropagation();
        dismissHover();
        setMenuContextPoint({ x: event.clientX, y: event.clientY });
        setMenuOpen(true);
      }}
      onKeyDown={(event) => {
        if (renaming || event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            model.openThreadInSplit(thread.id);
          } else {
            model.selectThread(thread.id);
          }
          model.setActiveTab('agents');
        }
      }}
      role="button"
      tabIndex={0}
      aria-current={selected ? 'true' : undefined}
    >
      {inSplit && !selected && (
        <span className="absolute inset-y-2 left-0 w-[2px] rounded-full bg-[rgb(77_141_255_/_0.6)]" aria-hidden />
      )}
      {selected && <span className="absolute inset-y-2 left-0 w-[2px] rounded-full bg-[var(--accent)]" aria-hidden />}
      <div className="flex h-[18px] items-center gap-1.5">
        {isNoProject ? (
          <span className="h-[14px] w-[14px] shrink-0 rounded-[4px] border border-dashed border-neutral-600" aria-hidden />
        ) : (
          <ProjectBadge project={project} size={14} />
        )}
        <span className="min-w-0 flex-1 truncate text-[12px] text-neutral-500">{projectName}</span>
        <span
          className={`flex shrink-0 items-center gap-1 ${
            menuOpen
              ? 'hidden'
              : 'group-hover:hidden group-focus-visible:hidden group-has-[:focus-visible]:hidden'
          }`}
        >
          {thread.pinnedAt && view !== 'pinned' && <Pin size={11} className="text-neutral-500" aria-label="Pinned" />}
          {statusLabel ??
            (workedMs > 0 ? (
              <span
                className="text-[11.5px] tabular-nums text-neutral-500"
                title={`Worked ${formatWorkedDuration(workedMs)} · ${lastActiveLabel(thread)}`}
              >
                {formatWorkedDuration(workedMs)}
              </span>
            ) : null)}
        </span>
        <span
          className={`-my-1 shrink-0 items-center gap-0.5 ${
            menuOpen
              ? 'flex'
              : 'hidden group-hover:flex group-focus-visible:flex group-has-[:focus-visible]:flex'
          }`}
          onClick={(event) => event.stopPropagation()}
        >
          {quickActions}
          <ThreadRowMenu
            actions={actions}
            label={thread.title}
            open={menuOpen}
            contextPoint={menuContextPoint}
            onOpenChange={handleMenuOpenChange}
          />
        </span>
      </div>
      <div className="mt-[3px] flex min-w-0 items-center gap-1.5">
        {renaming ? (
          <InlineRenameInput
            className="thread-rename-input"
            initialValue={thread.title}
            onSubmit={(title) => {
              model.updateThread(thread.id, { title });
              onEndRename();
            }}
            onCancel={onEndRename}
          />
        ) : (
          <>
            <span
              className={`min-w-0 flex-1 truncate text-[13.5px] leading-[18px] ${
                selected
                  ? 'text-white'
                  : recede
                    ? 'text-neutral-400 group-hover:text-neutral-200'
                    : tone
                      ? 'font-medium text-neutral-100'
                      : 'text-neutral-200'
              }`}
            >
              {thread.title}
            </span>
          </>
        )}
      </div>
      {/* Line 3, as in T3: where it works (the other machine it runs on, or
          its Durango workspace) and which agent runs it. */}
      <div className="mt-[3px] flex h-4 min-w-0 items-center gap-1.5 text-[11.5px] text-neutral-500">
        {thread.remote ? (
          <span className="flex min-w-0 flex-1 items-center gap-1" title={`Runs on ${thread.remote.machineName}`}>
            <MonitorSmartphone size={11} className="shrink-0" />
            <span className="truncate">{thread.remote.machineName}</span>
          </span>
        ) : thread.durangoWorkspace ? (
          <span className="flex min-w-0 flex-1 items-center gap-1" title={thread.durangoWorkspace.path}>
            <GitBranch size={11} className="shrink-0" />
            <span className="truncate">{thread.durangoWorkspace.name}</span>
          </span>
        ) : (
          <span className="flex-1" />
        )}
        {model.renderThreadCliBadge(thread)}
        <ProviderMark modelId={thread.modelId} />
      </div>
      {hoverAnchor && !menuOpen && !renaming && (
        <ThreadHoverCard
          anchor={hoverAnchor}
          thread={thread}
          project={project}
          modelLabel={model.modelLabel(thread)}
        />
      )}
    </div>
  );
});

// Search results pop out of the sidebar at a fixed width, so a narrow sidebar
// doesn't squeeze them. Portaled because the sidebar clips its overflow.
const SEARCH_POPOVER_WIDTH = 520;
const SearchPopover: React.FC<{ anchorRef: React.RefObject<HTMLDivElement | null>; children: React.ReactNode }> = ({
  anchorRef,
  children,
}) => {
  const [position, setPosition] = useState<{ left: number; top: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const anchor = anchorRef.current?.getBoundingClientRect();
      if (!anchor) return;
      const left = anchor.left + 10;
      const width = Math.max(anchor.width - 20, Math.min(SEARCH_POPOVER_WIDTH, window.innerWidth - left - 12));
      setPosition({ left, top: anchor.bottom - 8, width });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchorRef]);
  if (!position) return null;
  return createPortal(
    <div data-thread-search-popover className="fixed z-[1040]" style={position}>
      {children}
    </div>,
    document.body
  );
};

const QuickAction: React.FC<{
  label: string;
  onClick: () => void;
  iconOnly?: boolean;
  children: React.ReactNode;
}> = ({ label, onClick, iconOnly, children }) => (
  <button
    type="button"
    title={label}
    aria-label={label}
    className={`inline-flex h-6 items-center gap-1 rounded-md text-[12px] text-neutral-400 transition-colors duration-75 hover:bg-white/[0.08] hover:text-neutral-100 ${
      iconOnly ? 'w-6 justify-center' : 'px-1.5'
    }`}
    onClick={(event) => {
      event.stopPropagation();
      onClick();
    }}
  >
    {children}
  </button>
);

const lastActiveLabel = (thread: Thread) => {
  const ago = formatShortTime(getThreadActivityTime(thread));
  return ago === 'now' ? 'active just now' : `last active ${ago} ago`;
};

// The provider's mark (Claude, Codex, …) from the model id's prefix.
const ProviderMark: React.FC<{ modelId: string }> = ({ modelId }) => {
  const providerId = modelId.split(':')[0];
  const provider = agentProviders.find((candidate) => candidate.id === providerId);
  if (!provider) return null;
  const Icon = provider.icon;
  return (
    <span className="inline-flex shrink-0 opacity-70" title={provider.label} aria-label={provider.label}>
      <Icon size={13} />
    </span>
  );
};

// "Working 12s": time since the user's message, across the turns the agent
// was re-invoked for while it waited on background tasks.
const WorkingDuration: React.FC<{ thread: Thread }> = ({ thread }) => {
  const startedAt = thread.summary.workingSince;
  const [now, setNow] = useState(() => Date.now());
  const valid = startedAt !== null && Number.isFinite(startedAt);
  // Wake only when the label can change: every second under a minute, then
  // at the next minute ("7m" → "8m"). A running thread can sit in several
  // sections at once, each with its own label, so idle ticks add up.
  useEffect(() => {
    if (!valid) return undefined;
    // `now` is from the last tick; when `startedAt` moved meanwhile it can be
    // up to a minute old, so take a fresh one first.
    const current = Date.now();
    if (current - now > 250) {
      setNow(current);
      return undefined;
    }
    const elapsed = Math.max(0, now - (startedAt as number));
    // formatWorkedDuration rounds to whole seconds, so a minute turns over
    // 500ms before its exact boundary.
    const delay =
      elapsed < 59_500 ? 1000 - (elapsed % 1000) : (Math.floor((elapsed + 500) / 60_000) + 1) * 60_000 - 500 - elapsed;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(250, delay));
    return () => window.clearTimeout(timer);
  }, [now, startedAt, valid]);
  if (!valid) return null;
  return <span className="tabular-nums">{formatWorkedDuration(Math.max(0, now - startedAt))}</span>;
};

// Replaces the relative time on a row's first line while the thread has
// something to say: working, done (unopened), or waiting on the user.
const ThreadStatusLabel: React.FC<{ thread: Thread; tone: ReturnType<typeof threadSidebarTone>; needsInput: boolean }> = ({
  thread,
  tone,
  needsInput,
}) => {
  if (needsInput) {
    return (
      <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-amber-300">
        <MessageCircleQuestion size={13} className="shrink-0" />
        Needs you
      </span>
    );
  }
  if (thread.status === 'running') {
    return (
      <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-sky-400">
        <CircleDashed size={13} className="shrink-0 animate-spin [animation-duration:3s] motion-reduce:animate-none" />
        Working
        <WorkingDuration thread={thread} />
      </span>
    );
  }
  if (tone === 'attention') {
    return (
      <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-amber-300">
        {thread.wokeReason ? <AlarmClock size={12} className="shrink-0" /> : <CircleAlert size={12} className="shrink-0" />}
        {thread.status === 'error' ? 'Failed' : 'Needs you'}
      </span>
    );
  }
  if (tone === 'finished') {
    return (
      <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-emerald-400">
        <CircleCheck size={12} className="shrink-0" />
        Done
      </span>
    );
  }
  return null;
};

const localDayKey = (now: number) => {
  const date = new Date(now);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
};

// Re-bucket sidebar date separators when the local calendar day rolls over
// (either across midnight while open or when waking from sleep).
const useLocalDayNow = () => {
  const [dayNow, setDayNow] = useState(() => Date.now());
  useEffect(() => {
    const sync = () => {
      const current = Date.now();
      setDayNow((prev) => (localDayKey(prev) === localDayKey(current) ? prev : current));
    };
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1).getTime();
    const timer = window.setTimeout(sync, Math.max(1000, nextMidnight - now.getTime()));
    const onVisibility = () => {
      if (!document.hidden) sync();
    };
    window.addEventListener('focus', sync);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', sync);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [dayNow]);
  return dayNow;
};

export const SidebarV2 = React.memo(function SidebarV2(model: SidebarV2Model) {
  const { selectThread, openThreadInSplit, surfaceThreadInSidebar, setActiveTab } = model.actions;
  const {
    actions,
    projects,
    noProject,
    selectedThreadId,
    paneThreadIds,
    threadsByView,
    views,
    setViewVisible,
    placeThreads,
    attentionThreadIds,
    handleNewAgent,
    handleAddProject,
    threadSearchOpen,
    setThreadSearchOpen,
    threadSearchRef,
    selectProject,
    extraSections,
    sidebarFooterProps,
  } = model;

  const { sidebarRef, resizeHandle } = useSidebarResize({
    storageKey: AGENTS_SIDEBAR_STORAGE_KEY,
    label: 'Agents sidebar',
  });
  const sidebarContentRef = useRef<HTMLDivElement>(null);
  const pendingScrollThreadIdRef = useRef<string | null>(null);
  const [scrollTick, setScrollTick] = useState(0);
  const dayNow = useLocalDayNow();
  const dateBounds = useMemo(() => createSidebarDateBounds(dayNow), [dayNow]);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [projectFilterId, setProjectFilterId] = useState<string | null>(null);
  const [limits, setLimits] = useState<Record<SidebarV2View, number>>({
    pinned: PAGE_SIZE,
    working: PAGE_SIZE,
    recent: PAGE_SIZE,
    snoozed: PAGE_SIZE,
    settled: PAGE_SIZE,
  });
  const endRename = useCallback(() => setRenamingId(null), []);

  const counts = useMemo<Record<SidebarV2View, number>>(
    () => ({
      pinned: threadsByView.pinned.length,
      working: threadsByView.working.length,
      recent: threadsByView.recent.length,
      snoozed: threadsByView.snoozed.length,
      settled: threadsByView.settled.length,
    }),
    [
      threadsByView.pinned.length,
      threadsByView.working.length,
      threadsByView.recent.length,
      threadsByView.snoozed.length,
      threadsByView.settled.length,
    ]
  );
  const threadStatusCounts = useMemo(
    () => countSidebarThreadsStatus(threadsByView, attentionThreadIds),
    [attentionThreadIds, threadsByView]
  );
  // Search labels No project threads too.
  const searchProjects = useMemo(() => (noProject ? [...projects, noProject] : projects), [noProject, projects]);
  const effectiveProjectFilterId =
    projectFilterId && searchProjects.some((project) => project.id === projectFilterId) ? projectFilterId : null;
  const activeFilterProject = effectiveProjectFilterId
    ? searchProjects.find((project) => project.id === effectiveProjectFilterId) ?? null
    : null;
  const hasFilter = attentionOnly || effectiveProjectFilterId !== null;
  const filteredThreadsByView = useMemo<SidebarV2Lists>(() => {
    if (!hasFilter) return threadsByView;
    const filter = { attentionOnly, projectId: effectiveProjectFilterId };
    return {
      pinned: filterSidebarThreads(threadsByView.pinned, filter, attentionThreadIds),
      working: filterSidebarThreads(threadsByView.working, filter, attentionThreadIds),
      recent: filterSidebarThreads(threadsByView.recent, filter, attentionThreadIds),
      snoozed: filterSidebarThreads(threadsByView.snoozed, filter, attentionThreadIds),
      settled: filterSidebarThreads(threadsByView.settled, filter, attentionThreadIds),
    };
  }, [attentionOnly, attentionThreadIds, effectiveProjectFilterId, hasFilter, threadsByView]);

  // Recent always shows. An empty Pinned group is hidden; Working, Snoozed and Settled were
  // turned on deliberately, so they say they're empty instead.
  const shownViews = VIEW_ORDER.filter((view) =>
    view === 'recent'
      ? true
      : view === 'pinned'
        ? views.pinned && filteredThreadsByView.pinned.length > 0
        : views[view]
  );
  const projectsById = useMemo(() => {
    const map = new Map<string, Project>();
    for (const project of projects) map.set(project.id, project);
    if (noProject) {
      map.set(NO_PROJECT_ID, noProject);
      map.set(noProject.id, noProject);
    }
    return map;
  }, [noProject, projects]);

  const { draggingId, dropLine, reorderHandlers } = useThreadRowReorder({
    contentRef: sidebarContentRef,
    threadsByView,
    attentionThreadIds,
    placeThreads,
  });

  const revealSearchedThread = useCallback(
    (threadId: string) => {
      const target = surfaceThreadInSidebar(threadId);
      const targetId = target?.id ?? threadId;
      if (attentionOnly && !attentionThreadIds.has(targetId)) {
        setAttentionOnly(false);
      }
      if (effectiveProjectFilterId && target && target.projectId !== effectiveProjectFilterId) {
        setProjectFilterId(null);
      }
      pendingScrollThreadIdRef.current = targetId;
      setScrollTick((tick) => tick + 1);
    },
    [attentionOnly, attentionThreadIds, effectiveProjectFilterId, surfaceThreadInSidebar]
  );

  useEffect(() => {
    const targetId = pendingScrollThreadIdRef.current;
    if (!targetId) return;
    const container = sidebarContentRef.current;
    if (!container) return;
    const rows = container.querySelectorAll<HTMLElement>('[data-thread-id]');
    for (const row of rows) {
      if (row.dataset.threadId === targetId) {
        pendingScrollThreadIdRef.current = null;
        row.scrollIntoView({ block: 'center' });
        break;
      }
    }
  }, [filteredThreadsByView, scrollTick]);

  const handleSearchSelectThread = useCallback(
    (threadId: string) => {
      revealSearchedThread(threadId);
      selectThread(threadId);
      setActiveTab('agents');
      setThreadSearchOpen(false);
    },
    [revealSearchedThread, selectThread, setActiveTab, setThreadSearchOpen]
  );
  const handleSearchOpenThreadInSplit = useCallback(
    (threadId: string) => {
      revealSearchedThread(threadId);
      openThreadInSplit(threadId);
      setActiveTab('agents');
      setThreadSearchOpen(false);
    },
    [openThreadInSplit, revealSearchedThread, setActiveTab, setThreadSearchOpen]
  );
  const handleSearchSelectProject = useCallback(
    (projectId: string) => {
      selectProject(projectId);
      setActiveTab('agents');
      setThreadSearchOpen(false);
    },
    [selectProject, setActiveTab, setThreadSearchOpen]
  );

  const handleToggleAttentionOnly = useCallback(() => {
    setAttentionOnly((value) => !value);
  }, []);

  return (
    <div className="sidebar agents-sidebar" ref={sidebarRef}>
      <SidebarModeHeader
        attentionThreadCount={threadStatusCounts.attentionCount}
        runningThreadCount={threadStatusCounts.runningCount}
      />
      {/* The header row anchors the search results. */}
      <div className="sidebar-top-row relative flex items-center gap-1 px-2.5 pb-2 pt-1" ref={threadSearchRef}>
        <button
          type="button"
          className={`flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left text-[13px] transition-colors duration-100 ${
            threadSearchOpen
              ? 'bg-white/[0.08] text-neutral-100'
              : 'text-neutral-400 hover:bg-white/[0.05] hover:text-neutral-200'
          }`}
          onClick={() => setThreadSearchOpen((open) => !open)}
          onPointerEnter={warmSearchIndex}
          onFocus={warmSearchIndex}
          aria-expanded={threadSearchOpen}
        >
          <Search size={15} className="shrink-0" />
          <span className="truncate">Search</span>
        </button>
        {threadSearchOpen && (
          <SearchPopover anchorRef={threadSearchRef}>
            <React.Suspense fallback={null}>
              <SidebarSearchPanel
                projects={searchProjects}
                onSelectThread={handleSearchSelectThread}
                onOpenThreadInSplit={handleSearchOpenThreadInSplit}
                onSelectProject={handleSearchSelectProject}
              />
            </React.Suspense>
          </SearchPopover>
        )}
        <HeaderIconButton
          label="New agent"
          onClick={() => {
            setThreadSearchOpen(false);
            handleNewAgent();
          }}
        >
          <SquarePen size={15} />
        </HeaderIconButton>
        <HeaderIconButton
          label="Add project"
          onClick={() => {
            setThreadSearchOpen(false);
            handleAddProject();
          }}
        >
          <FolderPlus size={15} />
        </HeaderIconButton>
        <ViewsMenu
          views={views}
          counts={counts}
          setViewVisible={setViewVisible}
          attentionOnly={attentionOnly}
          onToggleAttentionOnly={handleToggleAttentionOnly}
          attentionCount={threadStatusCounts.attentionCount}
          projects={searchProjects}
          projectFilterId={effectiveProjectFilterId}
          onSelectProjectFilter={setProjectFilterId}
        />
        <ThemeSlot name="sidebar-top" />
      </div>

      {hasFilter && (
        <div className="flex flex-wrap items-center gap-1.5 px-3 pb-2" role="region" aria-label="Active thread filters">
          {attentionOnly && (
            <button
              type="button"
              onClick={() => setAttentionOnly(false)}
              className="inline-flex items-center gap-1 rounded-full border border-amber-400/30 bg-amber-400/10 px-2 py-0.5 text-[11px] font-medium text-amber-200 hover:bg-amber-400/20"
              aria-label="Clear Needs attention filter"
            >
              <span>Needs attention</span>
              <X size={11} aria-hidden />
            </button>
          )}
          {activeFilterProject && (
            <button
              type="button"
              onClick={() => setProjectFilterId(null)}
              className="inline-flex max-w-full items-center gap-1 rounded-full border border-white/15 bg-white/[0.06] px-2 py-0.5 text-[11px] font-medium text-neutral-200 hover:bg-white/[0.12]"
              aria-label={`Clear project filter: ${isNoProjectId(activeFilterProject.id) ? NO_PROJECT_NAME : activeFilterProject.name}`}
            >
              <span className="truncate">
                {isNoProjectId(activeFilterProject.id) ? NO_PROJECT_NAME : activeFilterProject.name}
              </span>
              <X size={11} className="shrink-0" aria-hidden />
            </button>
          )}
        </div>
      )}

      <div className="sidebar-content agents-sidebar-content !pt-0" ref={sidebarContentRef} {...reorderHandlers}>
        {extraSections}
        {shownViews.map((view) => {
          const threads = filteredThreadsByView[view];
          const limit = limits[view];
          const showHeader = shownViews.length > 1 || view !== 'recent';
          const visibleThreads = threads.slice(0, limit);
          let previousDateGroup: SidebarDateGroup | null = null;
          return (
            <section key={view} data-sidebar-view={view} className="relative mb-2" aria-label={VIEW_LABELS[view]}>
              {dropLine?.view === view && (
                <div
                  className="bots-drop-indicator"
                  style={{ transform: `translate3d(0, ${dropLine.y.toFixed(1)}px, 0)` }}
                  aria-hidden
                />
              )}
              {showHeader && (
                <div className="flex items-center justify-between px-4 pb-1 pt-2 text-[11.5px] font-medium text-neutral-500">
                  <span>{VIEW_LABELS[view]}</span>
                  {threads.length > 0 && <span className="tabular-nums">{threads.length}</span>}
                </div>
              )}
              {threads.length === 0 ? (
                <div className="px-4 py-1.5 text-[12.5px] text-neutral-600">
                  {hasFilter ? 'No matching threads' : VIEW_EMPTY_LABELS[view]}
                </div>
              ) : (
                <div className="flex flex-col gap-px">
                  {visibleThreads.map((thread, index) => {
                    const dateGroup = sidebarThreadDateGroup(view, thread, attentionThreadIds.get(thread.id), dateBounds);
                    const showDateHeader = dateGroup !== null && dateGroup !== previousDateGroup;
                    previousDateGroup = dateGroup;
                    return (
                      <React.Fragment key={thread.id}>
                        {showDateHeader && (
                          <div
                            role="separator"
                            aria-label={dateGroup}
                            className={`flex select-none items-center gap-2 px-4 pb-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-neutral-500 ${
                              index === 0 ? (showHeader ? 'pt-1' : 'pt-1.5') : 'pt-3'
                            }`}
                          >
                            <span className="shrink-0">{dateGroup}</span>
                            <span className="h-px flex-1 bg-[var(--border-subtle)]" aria-hidden />
                          </div>
                        )}
                        <ThreadRow
                          thread={thread}
                          view={view}
                          project={projectsById.get(thread.projectId)}
                          selected={selectedThreadId === thread.id}
                          inSplit={paneThreadIds.length > 1 && paneThreadIds.includes(thread.id)}
                          needsAttention={attentionThreadIds.has(thread.id)}
                          renaming={renamingId === thread.id}
                          actions={actions}
                          onStartRename={setRenamingId}
                          onEndRename={endRename}
                          dragging={draggingId === thread.id}
                        />
                      </React.Fragment>
                    );
                  })}
                </div>
              )}
              {threads.length > limit && (
                <button
                  type="button"
                  className="mx-1.5 mt-1 rounded-lg px-2.5 py-1.5 text-[12.5px] text-neutral-500 transition-colors hover:bg-white/[0.045] hover:text-neutral-300"
                  onClick={() => setLimits((prev) => ({ ...prev, [view]: prev[view] + PAGE_SIZE }))}
                >
                  Show more ({threads.length - limit})
                </button>
              )}
            </section>
          );
        })}
      </div>
      <SidebarFooter {...sidebarFooterProps} />
      {resizeHandle}
    </div>
  );
});
