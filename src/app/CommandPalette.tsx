import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Bot,
  Code2,
  Columns2,
  FolderOpen,
  MessageCircleQuestion,
  MessageSquare,
  PanelLeft,
  Plus,
  Search,
  Settings,
  Square,
  X,
} from 'lucide-react';
import { type Project, useOrionStore } from '../store';
import { normalizeSearchText } from '../thread-shell.js';
import { ProjectIcon } from './ProjectIcon';
import { formatShortTime, getThreadActivityTime } from './time';
import {
  compareThreadSearchResults,
  getThreadSearchEntry,
  getThreadSearchExcerpt,
  highlightMatches,
  parseSearchQuery,
  requestRemoteExcerpts,
  scoreNameToken,
  scoreThreadSearchEntry,
  useRemoteThreadSearch,
  warmSearchIndex,
  type ThreadSearchEntry,
} from './threadSearch';
import { formatShortcut, isImeComposingEvent } from './keyboardShortcuts';

export type CommandPaletteAction = {
  id: string;
  label: string;
  keywords: string;
  shortcut?: string;
  icon: React.ReactNode;
  onRun: () => void;
};

export type CommandPaletteProps = {
  open: boolean;
  onClose: () => void;
  projects: Project[];
  activeTab: 'agents' | 'code';
  settingsOpen: boolean;
  botsTabOpen: boolean;
  sidebarCollapsed: boolean;
  splitActive: boolean;
  canToggleSplit: boolean;
  /** Threads waiting on an answer or approval. */
  waitingCount: number;
  /** Whether the selected thread's agent is running. */
  agentRunning: boolean;
  onNextWaiting: () => void;
  onStopAgent: () => void;
  onSelectThread: (threadId: string) => void;
  onSelectProject: (projectId: string) => void;
  onNewThread: () => void;
  onOpenProjectPicker: () => void;
  onToggleSettings: () => void;
  onToggleSidebar: () => void;
  onToggleAgentsCode: () => void;
  onToggleBotsThreads: () => void;
  onToggleSplitView: () => void;
};

type PaletteItem =
  | { kind: 'action'; key: string; score: number; action: CommandPaletteAction }
  | { kind: 'project'; key: string; score: number; project: Project; threadCount: number }
  | { kind: 'thread'; key: string; score: number; entry: ThreadSearchEntry };

const RECENT_THREAD_LIMIT = 8;
const THREAD_RESULT_LIMIT = 24;

export const scoreCommandAction = (
  action: Pick<CommandPaletteAction, 'label' | 'keywords'>,
  tokens: readonly string[],
  phrase: string
): number => {
  if (tokens.length === 0) return 0;
  const label = normalizeSearchText(action.label);
  const keywords = normalizeSearchText(action.keywords);
  let total = 0;
  for (const token of tokens) {
    const best = Math.max(scoreNameToken(label, token) * 1.2, scoreNameToken(keywords, token) * 0.8);
    if (best <= 0) return 0;
    total += best;
  }
  if (tokens.length > 1 && label.includes(phrase)) total += 40;
  return total;
};

export const CommandPalette: React.FC<CommandPaletteProps> = React.memo(({
  open,
  onClose,
  projects,
  activeTab,
  settingsOpen,
  botsTabOpen,
  sidebarCollapsed,
  splitActive,
  canToggleSplit,
  waitingCount,
  agentRunning,
  onNextWaiting,
  onStopAgent,
  onSelectThread,
  onSelectProject,
  onNewThread,
  onOpenProjectPicker,
  onToggleSettings,
  onToggleSidebar,
  onToggleAgentsCode,
  onToggleBotsThreads,
  onToggleSplitView,
}) => {
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  const threads = useOrionStore((state) => (open ? state.threads : EMPTY_THREADS));
  // Snapshot loaded transcripts when opening (and read on demand as the query
  // changes via getThreadSearchEntry) instead of subscribing to `state.transcripts`,
  // so 60ms streaming updates never re-render the palette while typing.
  const openTranscripts = useMemo(
    () => (open ? useOrionStore.getState().transcripts : EMPTY_TRANSCRIPTS),
    [open]
  );

  const parsedQuery = useMemo(() => parseSearchQuery(deferredQuery), [deferredQuery]);
  const hasQuery = parsedQuery.tokens.length > 0;
  const remoteRevision = useRemoteThreadSearch(open ? parsedQuery.tokens : EMPTY_TOKENS);

  useEffect(() => {
    if (!open) return undefined;
    restoreFocusRef.current = document.activeElement as HTMLElement | null;
    setQuery('');
    setActiveIndex(0);
    warmSearchIndex();
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
      restoreFocusRef.current?.focus?.();
      restoreFocusRef.current = null;
    };
  }, [open]);

  const actions = useMemo<CommandPaletteAction[]>(() => {
    const items: CommandPaletteAction[] = [
      {
        id: 'new-thread',
        label: 'New Thread',
        keywords: 'create agent chat start conversation',
        shortcut: formatShortcut('N'),
        icon: <Plus size={14} />,
        onRun: onNewThread,
      },
      ...(waitingCount > 0
        ? [
            {
              id: 'next-waiting',
              label: `Next Thread Needing You (${waitingCount})`,
              keywords: 'attention inbox question approval waiting blocked',
              shortcut: formatShortcut('J'),
              icon: <MessageCircleQuestion size={14} />,
              onRun: onNextWaiting,
            },
          ]
        : []),
      ...(agentRunning
        ? [
            {
              id: 'stop-agent',
              label: 'Stop Agent',
              keywords: 'cancel interrupt halt end run',
              shortcut: formatShortcut('.'),
              icon: <Square size={14} />,
              onRun: onStopAgent,
            },
          ]
        : []),
      {
        id: 'switch-project',
        label: 'Switch Project',
        keywords: 'open folder workspace change project picker',
        icon: <FolderOpen size={14} />,
        onRun: onOpenProjectPicker,
      },
      {
        id: 'toggle-settings',
        label: settingsOpen ? 'Close Settings' : 'Open Settings',
        keywords: 'preferences config options providers theme',
        shortcut: formatShortcut(','),
        icon: <Settings size={14} />,
        onRun: onToggleSettings,
      },
      {
        id: 'toggle-sidebar',
        label: sidebarCollapsed ? 'Show Sidebar' : 'Hide Sidebar',
        keywords: 'toggle sidebar panel navigation collapse expand',
        shortcut: formatShortcut('B'),
        icon: <PanelLeft size={14} />,
        onRun: onToggleSidebar,
      },
      {
        id: 'toggle-agents-code',
        label: activeTab === 'code' ? 'Switch to Agents' : 'Switch to Code',
        keywords: 'toggle agents code editor explorer tab mode',
        shortcut: activeTab === 'code' ? formatShortcut('1') : formatShortcut('2'),
        icon: activeTab === 'code' ? <MessageSquare size={14} /> : <Code2 size={14} />,
        onRun: onToggleAgentsCode,
      },
      {
        id: 'toggle-bots-threads',
        label: botsTabOpen ? 'Switch to Threads' : 'Switch to Bots',
        keywords: 'toggle bots threads command center sidebar mode',
        icon: botsTabOpen ? <MessageSquare size={14} /> : <Bot size={14} />,
        onRun: onToggleBotsThreads,
      },
    ];
    if (canToggleSplit || splitActive) {
      items.push({
        id: 'toggle-split-view',
        label: splitActive ? 'Exit Split View' : 'Toggle Split View',
        keywords: 'split pane multi thread side by side layout',
        icon: <Columns2 size={14} />,
        onRun: onToggleSplitView,
      });
    }
    return items;
  }, [
    activeTab,
    agentRunning,
    botsTabOpen,
    canToggleSplit,
    onNextWaiting,
    onStopAgent,
    waitingCount,
    onNewThread,
    onOpenProjectPicker,
    onToggleAgentsCode,
    onToggleBotsThreads,
    onToggleSettings,
    onToggleSidebar,
    onToggleSplitView,
    settingsOpen,
    sidebarCollapsed,
    splitActive,
  ]);

  const projectById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects]
  );

  const threadCountByProject = useMemo(() => {
    const counts = new Map<string, number>();
    for (const thread of threads) {
      counts.set(thread.projectId, (counts.get(thread.projectId) ?? 0) + 1);
    }
    return counts;
  }, [threads]);

  const items = useMemo<PaletteItem[]>(() => {
    if (!open) return [];

    if (!hasQuery) {
      const actionItems: PaletteItem[] = actions.map((action) => ({
        kind: 'action',
        key: `action:${action.id}`,
        score: 0,
        action,
      }));
      const recentThreads = threads
        .slice()
        .sort((a, b) => getThreadActivityTime(b).getTime() - getThreadActivityTime(a).getTime())
        .slice(0, RECENT_THREAD_LIMIT)
        .map((thread): PaletteItem => {
          const project = projectById.get(thread.projectId);
          return {
            kind: 'thread',
            key: `thread:${thread.id}`,
            score: 0,
            entry: getThreadSearchEntry(thread, project?.name ?? 'Unknown project', project?.path ?? ''),
          };
        });
      return [...actionItems, ...recentThreads];
    }

    const actionMatches: PaletteItem[] = [];
    for (const action of actions) {
      const score = scoreCommandAction(action, parsedQuery.tokens, parsedQuery.phrase);
      if (score > 0) {
        actionMatches.push({
          kind: 'action',
          key: `action:${action.id}`,
          score: score + 30,
          action,
        });
      }
    }
    actionMatches.sort((a, b) => b.score - a.score);

    const projectMatches: PaletteItem[] = [];
    for (const project of projects) {
      const normName = normalizeSearchText(project.name);
      const normPath = normalizeSearchText(project.path);
      let score = 0;
      let ok = true;
      for (const token of parsedQuery.tokens) {
        const best = Math.max(scoreNameToken(normName, token) * 1.1, scoreNameToken(normPath, token) * 0.6);
        if (best <= 0) {
          ok = false;
          break;
        }
        score += best;
      }
      if (ok && score > 0) {
        projectMatches.push({
          kind: 'project',
          key: `project:${project.id}`,
          score,
          project,
          threadCount: threadCountByProject.get(project.id) ?? 0,
        });
      }
    }
    projectMatches.sort((a, b) => b.score - a.score);

    const threadMatches: Extract<PaletteItem, { kind: 'thread' }>[] = [];
    for (const thread of threads) {
      const project = projectById.get(thread.projectId);
      const entry = getThreadSearchEntry(thread, project?.name ?? 'Unknown project', project?.path ?? '');
      const score = scoreThreadSearchEntry(entry, parsedQuery);
      if (score > 0) {
        threadMatches.push({
          kind: 'thread',
          key: `thread:${thread.id}`,
          score,
          entry,
        });
      }
    }
    threadMatches.sort(compareThreadSearchResults);

    return [
      ...actionMatches,
      ...projectMatches.slice(0, 6),
      ...threadMatches.slice(0, THREAD_RESULT_LIMIT),
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteRevision + openTranscripts trigger re-score
  }, [open, hasQuery, actions, parsedQuery, projects, projectById, threadCountByProject, threads, openTranscripts, remoteRevision]);

  useEffect(() => {
    if (!open || !hasQuery) return;
    requestRemoteExcerpts(
      items.flatMap((item) => (item.kind === 'thread' && !item.entry.messages ? [item.entry] : [])).map((entry) => ({
        threadId: entry.thread.id,
        tokens: parsedQuery.tokens.filter((token) => token.length > 1 && !entry.title.includes(token)),
      }))
    );
  }, [open, hasQuery, items, parsedQuery]);

  useEffect(() => {
    setActiveIndex(0);
  }, [deferredQuery, open]);

  useEffect(() => {
    if (activeIndex >= items.length && items.length > 0) {
      setActiveIndex(items.length - 1);
    }
  }, [activeIndex, items.length]);

  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-palette-index="${activeIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  if (!open) return null;

  const activate = (item: PaletteItem | undefined) => {
    if (!item) return;
    onClose();
    if (item.kind === 'action') item.action.onRun();
    else if (item.kind === 'project') onSelectProject(item.project.id);
    else onSelectThread(item.entry.thread.id);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingEvent(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (items.length === 0) return;
      setActiveIndex((index) => (index + 1) % items.length);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (items.length === 0) return;
      setActiveIndex((index) => (index - 1 + items.length) % items.length);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      activate(items[activeIndex]);
    }
  };

  const tokens = parsedQuery.tokens;
  const stale = query !== deferredQuery;
  const firstActionIdx = items.findIndex((item) => item.kind === 'action');
  const firstProjectIdx = items.findIndex((item) => item.kind === 'project');
  const firstThreadIdx = items.findIndex((item) => item.kind === 'thread');

  const content = (
    <div
      className="command-palette-backdrop fixed inset-0 z-[1220] flex items-start justify-center bg-[rgb(8_8_10_/_0.58)] px-4 pt-[12vh] backdrop-blur-[4px] [-webkit-app-region:no-drag]"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command Palette"
        className="flex max-h-[68vh] w-full max-w-[560px] flex-col overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-strong)] bg-[color-mix(in_srgb,var(--bg-elevated)_96%,var(--bg-base))] text-[var(--text-primary)] shadow-[var(--shadow-lg),0_0_0_1px_rgb(255_255_255_/_0.04)]"
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
          <Search size={15} className="shrink-0 text-[var(--text-muted)]" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Jump to a thread, project, or action…"
            aria-label="Command palette search"
            className="min-w-0 flex-1 bg-transparent text-[13.5px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              aria-label="Clear search"
              className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X size={13} />
            </button>
          )}
          <kbd className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-sans text-[10px] text-[var(--text-muted)]">
            Esc
          </kbd>
        </div>

        <div
          ref={listRef}
          role="listbox"
          className={`min-h-0 flex-1 overflow-y-auto p-1.5 ${stale ? 'opacity-70' : ''}`}
        >
          {items.map((item, index) => {
            const active = index === activeIndex;
            const sectionHeader =
              index === firstActionIdx
                ? 'Actions'
                : index === firstProjectIdx
                  ? 'Projects'
                  : index === firstThreadIdx
                    ? hasQuery
                      ? 'Threads'
                      : 'Recent threads'
                    : null;

            return (
              <React.Fragment key={item.key}>
                {sectionHeader && (
                  <div className="px-2.5 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)] first:pt-1">
                    {sectionHeader}
                  </div>
                )}
                <button
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-palette-index={index}
                  onMouseMove={() => {
                    if (!active) setActiveIndex(index);
                  }}
                  onClick={() => activate(item)}
                  className={`flex w-full items-center gap-2.5 rounded-[var(--radius-sm)] px-2.5 py-2 text-left transition-colors duration-75 ${
                    active
                      ? 'bg-[var(--bg-hover)] text-[var(--text-primary)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  {item.kind === 'action' ? (
                    <>
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-white/[0.05] text-[var(--text-secondary)]">
                        {item.action.icon}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--text-primary)]">
                        {highlightMatches(item.action.label, tokens)}
                      </span>
                      {item.action.shortcut && (
                        <kbd className="shrink-0 rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-sans text-[10.5px] text-[var(--text-muted)]">
                          {item.action.shortcut}
                        </kbd>
                      )}
                    </>
                  ) : item.kind === 'project' ? (
                    <>
                      <ProjectIcon projectPath={item.project.path} size={15} className="shrink-0" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium text-[var(--text-primary)]">
                          {highlightMatches(item.project.name, tokens)}
                        </span>
                        <span className="block truncate text-[11px] text-[var(--text-muted)]">
                          {item.threadCount} {item.threadCount === 1 ? 'thread' : 'threads'} · {item.project.path}
                        </span>
                      </span>
                      <span className="shrink-0 text-[10.5px] text-[var(--text-muted)]">Project</span>
                    </>
                  ) : (
                    <>
                      <MessageSquare size={14} className="shrink-0 text-[var(--text-muted)]" />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center justify-between gap-2">
                          <span className="min-w-0 truncate text-[13px] font-medium text-[var(--text-primary)]">
                            {highlightMatches(item.entry.thread.title, tokens)}
                          </span>
                          <span className="shrink-0 text-[11px] text-[var(--text-muted)]">
                            {formatShortTime(getThreadActivityTime(item.entry.thread))}
                          </span>
                        </span>
                        <span className="block truncate text-[11px] text-[var(--text-muted)]">
                          {item.entry.projectName}
                          {hasQuery ? ` · ${getThreadSearchExcerpt(item.entry, parsedQuery)}` : ''}
                        </span>
                      </span>
                    </>
                  )}
                </button>
              </React.Fragment>
            );
          })}
          {items.length === 0 && (
            <div className="px-4 py-8 text-center text-[12.5px] text-[var(--text-muted)]">
              No matching commands, projects, or threads
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-[var(--border-subtle)] px-3.5 py-1.5 text-[11px] text-[var(--text-muted)]">
          <span>↑↓ navigate · ⏎ open</span>
          <span>{formatShortcut('K')} to toggle</span>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' && document.body ? createPortal(content, document.body) : content;
});

const EMPTY_THREADS: ReturnType<typeof useOrionStore.getState>['threads'] = [];
const EMPTY_TRANSCRIPTS: ReturnType<typeof useOrionStore.getState>['transcripts'] = {};
const EMPTY_TOKENS: readonly string[] = [];
