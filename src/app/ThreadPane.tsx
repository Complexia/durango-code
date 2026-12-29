import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Maximize2, MessageCircleQuestion, X } from 'lucide-react';
import type { Project, Thread } from '../store';
import { AntigravityBrandIcon, ClaudeBrandIcon, CodexBrandIcon, GrokBrandIcon } from '../providerIcons';
import { ProjectIcon } from './ProjectIcon';
import ThemeSlot from './themes/ThemeSlot';

const SPLIT_GAP_PX = 8;
const SPLIT_PADDING_PX = 8;
const MIN_SPLIT_RATIO = 0.18;

/**
 * Pure helper for dragging divider `index` between `ratios[index]` and
 * `ratios[index + 1]`, preserving their combined share while keeping both
 * panes at or above `minRatio`.
 */
export const adjustSplitRatios = (
  ratios: readonly number[],
  index: number,
  delta: number,
  minRatio = MIN_SPLIT_RATIO
): number[] => {
  if (index < 0 || index + 1 >= ratios.length) return [...ratios];
  const pairTotal = ratios[index] + ratios[index + 1];
  const effectiveMin = Math.min(minRatio, pairTotal / 2);
  const nextLeft = Math.max(effectiveMin, Math.min(pairTotal - effectiveMin, ratios[index] + delta));
  const nextRight = pairTotal - nextLeft;
  const next = [...ratios];
  next[index] = nextLeft;
  next[index + 1] = nextRight;
  return next;
};

const equalRatios = (count: number) => Array.from({ length: count }, () => 1 / count);

const splitGridShape = (paneCount: number): { cols: number; rows: number } => {
  if (paneCount <= 1) return { cols: 1, rows: 1 };
  if (paneCount === 2) return { cols: 2, rows: 1 };
  if (paneCount === 3) return { cols: 3, rows: 1 };
  if (paneCount === 4) return { cols: 2, rows: 2 };
  if (paneCount === 5) return { cols: 0, rows: 2 }; // 3-over-2 grid; horizontal row resize only
  if (paneCount === 8) return { cols: 4, rows: 2 };
  return { cols: 3, rows: paneCount > 6 ? 3 : 2 };
};

export type ThreadPaneProps = {
  thread: Thread;
  project: Project | null;
  /** The pane the composer lives in and that keyboard shortcuts act on. */
  focused: boolean;
  /**
   * False while a single thread fills the main view: the pane is then the whole
   * view, so it drops its header and focus ring and looks exactly as the
   * unsplit thread view always has.
   */
  split: boolean;
  /** True when the thread (or a subagent) has a pending question, approval, or action. */
  needsAttention?: boolean;
  onFocus: (threadId: string) => void;
  onClose: (threadId: string) => void;
  onMaximize?: (threadId: string) => void;
  statusDot?: React.ReactNode;
  children: React.ReactNode;
};

export const ThreadStatusDot = React.memo(function ThreadStatusDot({
  status,
  importedUnseen,
  importedFromProviderId,
  finishedUnseen,
}: {
  status: Thread['status'];
  importedUnseen?: boolean;
  importedFromProviderId?: NonNullable<Thread['importedFrom']>['providerId'];
  finishedUnseen: boolean;
}) {
  if (status === 'running') {
    return <span className="thread-working-dot" title="Working" />;
  }
  // Imported from Claude Code / Codex / Antigravity / Grok and not opened yet:
  // the source provider's mark takes the unseen dot's place until the thread is opened.
  if (importedUnseen && importedFromProviderId) {
    const source =
      importedFromProviderId === 'claude'
        ? 'Claude Code'
        : importedFromProviderId === 'antigravity'
          ? 'Antigravity'
          : importedFromProviderId === 'grok'
            ? 'Grok'
            : 'Codex';
    const Icon =
      importedFromProviderId === 'claude'
        ? ClaudeBrandIcon
        : importedFromProviderId === 'antigravity'
          ? AntigravityBrandIcon
          : importedFromProviderId === 'grok'
            ? GrokBrandIcon
            : CodexBrandIcon;
    return (
      <span
        className={`thread-import-badge ${importedFromProviderId}`}
        title={`Imported from ${source} — not opened yet`}
        aria-label={`Imported from ${source}`}
      >
        <Icon size={10} />
      </span>
    );
  }
  if (!finishedUnseen) return null;
  const failed = status === 'error';
  return (
    <span
      className={`thread-finished-dot ${failed ? 'error' : ''}`}
      title={failed ? 'Failed — not opened yet' : 'Finished — not opened yet'}
    />
  );
});

/**
 * One thread in the split view: chrome around a transcript (or terminal) plus
 * attention cards and the composer, which only the focused pane renders. Focus
 * follows pointer and keyboard focus into the pane, so replying to a background
 * agent is one step.
 */
export const ThreadPane = React.memo(function ThreadPane({
  thread,
  project,
  focused,
  split,
  needsAttention = false,
  onFocus,
  onClose,
  onMaximize,
  statusDot,
  children,
}: ThreadPaneProps) {
  return (
    <section
      className={`thread-pane${focused ? ' focused' : ''}${split ? ' split' : ''}${needsAttention ? ' needs-attention' : ''}`}
      // Capture: the press must claim focus before the click reaches a button
      // inside an unfocused pane, so that button acts on its own thread. Closing
      // is the exception: focusing a pane immediately before removing it changes
      // closeThreadPane's fallback selection.
      onPointerDownCapture={
        focused
          ? undefined
          : (event) => {
              const target = event.target;
              if (target instanceof Element && target.closest('.thread-pane-close')) return;
              onFocus(thread.id);
            }
      }
      // Keyboard focus entering a background pane must claim it too, or its
      // composer never renders. Keep close equivalent to the pointer path.
      onFocusCapture={
        focused
          ? undefined
          : (event) => {
              const target = event.target;
              if (target instanceof Element && target.closest('.thread-pane-close')) return;
              onFocus(thread.id);
            }
      }
      aria-label={thread.title}
    >
      {split && (
        <header className="thread-pane-header">
          {statusDot !== undefined ? (
            statusDot
          ) : (
            <ThreadStatusDot
              status={thread.status}
              importedUnseen={thread.importedUnseen}
              importedFromProviderId={thread.importedFrom?.providerId}
              finishedUnseen={Boolean(thread.finishedUnseenAt)}
            />
          )}
          <span className="thread-pane-title" title={thread.title}>
            {thread.title}
          </span>
          {needsAttention && (
            <span
              className="thread-pane-attention-badge"
              title="This thread needs your input"
            >
              <MessageCircleQuestion size={11} aria-hidden />
              Needs you
            </span>
          )}
          {project && (
            <span className="thread-pane-project" title={project.path}>
              <ProjectIcon projectPath={project.path} size={12} />
              <span className="truncate">{project.name}</span>
            </span>
          )}
          <ThemeSlot name="thread-header" />
          {onMaximize && (
            <button
              type="button"
              className="thread-pane-close thread-pane-maximize"
              onClick={(event) => {
                event.stopPropagation();
                onMaximize(thread.id);
              }}
              title="Maximize pane — close other panes"
              aria-label={`Maximize ${thread.title}`}
            >
              <Maximize2 size={12} />
            </button>
          )}
          <button
            type="button"
            className="thread-pane-close"
            onClick={(event) => {
              // Closing must not first focus the pane being removed.
              event.stopPropagation();
              onClose(thread.id);
            }}
            title="Close this pane — the thread stays in the sidebar"
            aria-label={`Close ${thread.title}`}
          >
            <X size={14} />
          </button>
        </header>
      )}
      <div className="panel-content">{children}</div>
    </section>
  );
});

/**
 * Split-pane grid with draggable resize handles in the gutters between columns
 * (and rows for 2-row grids). Double-clicking any handle resets to equal sizes.
 */
export const SplitPanesGrid: React.FC<{ paneCount: number; children: React.ReactNode }> = ({
  paneCount,
  children,
}) => {
  const { cols, rows } = splitGridShape(paneCount);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const colHandleRefs = useRef<Array<HTMLDivElement | null>>([]);
  const rowHandleRefs = useRef<Array<HTMLDivElement | null>>([]);
  const cleanupDragRef = useRef<((restoreCommitted?: boolean) => void) | null>(null);
  const [colRatios, setColRatios] = useState<number[] | null>(null);
  const [rowRatios, setRowRatios] = useState<number[] | null>(null);
  const [draggingHandle, setDraggingHandle] = useState<string | null>(null);

  const applyHandleDomRatios = useCallback((axis: 'col' | 'row', ratios: number[]) => {
    const count = ratios.length;
    if (count <= 1) return;
    const handles = axis === 'col' ? colHandleRefs.current : rowHandleRefs.current;
    const totalGaps = (count - 1) * SPLIT_GAP_PX;
    let cum = 0;
    for (let i = 0; i < count - 1; i += 1) {
      cum += ratios[i];
      const el = handles[i];
      if (!el) continue;
      const pos = `calc(${SPLIT_PADDING_PX}px + (100% - ${SPLIT_PADDING_PX * 2 + totalGaps}px) * ${cum} + ${i * SPLIT_GAP_PX}px)`;
      if (axis === 'col') el.style.left = pos;
      else el.style.top = pos;
      el.setAttribute('aria-valuenow', String(Math.round(ratios[i] * 100)));
    }
  }, []);

  const clearImperativeGridStyles = useCallback((axis?: 'col' | 'row') => {
    const grid = gridRef.current;
    if (!grid) return;
    if (!axis || axis === 'col') grid.style.gridTemplateColumns = '';
    if (!axis || axis === 'row') grid.style.gridTemplateRows = '';
  }, []);

  const resetRatios = useCallback(
    (axis: 'col' | 'row') => {
      cleanupDragRef.current?.(false);
      clearImperativeGridStyles(axis);
      if (axis === 'col') {
        if (cols > 1) applyHandleDomRatios('col', equalRatios(cols));
        setColRatios(null);
      } else {
        if (rows > 1) applyHandleDomRatios('row', equalRatios(rows));
        setRowRatios(null);
      }
      setDraggingHandle(null);
    },
    [applyHandleDomRatios, clearImperativeGridStyles, cols, rows]
  );

  // Reset custom proportions when the grid shape changes.
  useEffect(() => {
    cleanupDragRef.current?.(false);
    clearImperativeGridStyles();
    if (cols > 1) applyHandleDomRatios('col', equalRatios(cols));
    if (rows > 1) applyHandleDomRatios('row', equalRatios(rows));
    setDraggingHandle(null);
    setColRatios(null);
    setRowRatios(null);
  }, [applyHandleDomRatios, clearImperativeGridStyles, cols, rows]);

  useEffect(() => () => cleanupDragRef.current?.(false), []);

  const activeColRatios = cols > 1 ? (colRatios && colRatios.length === cols ? colRatios : equalRatios(cols)) : null;
  const activeRowRatios = rows > 1 ? (rowRatios && rowRatios.length === rows ? rowRatios : equalRatios(rows)) : null;

  const startDrag = useCallback(
    (axis: 'col' | 'row', index: number, event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const grid = gridRef.current;
      if (!grid) return;
      event.preventDefault();
      event.stopPropagation();
      cleanupDragRef.current?.(true);

      const rect = grid.getBoundingClientRect();
      const startPos = axis === 'col' ? event.clientX : event.clientY;
      const count = axis === 'col' ? cols : rows;
      const totalSpan =
        (axis === 'col' ? rect.width : rect.height) - SPLIT_PADDING_PX * 2 - SPLIT_GAP_PX * (count - 1);
      if (totalSpan <= 0) return;

      const startRatios = axis === 'col' ? (activeColRatios ?? equalRatios(cols)) : (activeRowRatios ?? equalRatios(rows));
      const handleId = `${axis}-${index}`;
      setDraggingHandle(handleId);
      document.body.style.cursor = axis === 'col' ? 'col-resize' : 'row-resize';
      document.body.style.userSelect = 'none';

      // Apply grid tracks and resizer handle positions directly via DOM refs in
      // rAF during drag, committing React state once on pointerup so split panes
      // never re-render at 60-120 Hz while dragging.
      let latestRatios = startRatios;
      let dragRaf = 0;
      const applyDomRatios = (ratios: number[]) => {
        const template = ratios.map((ratio) => `minmax(0, ${ratio}fr)`).join(' ');
        if (axis === 'col') grid.style.gridTemplateColumns = template;
        else grid.style.gridTemplateRows = template;
        applyHandleDomRatios(axis, ratios);
      };

      const onPointerMove = (moveEvent: PointerEvent) => {
        const delta = ((axis === 'col' ? moveEvent.clientX : moveEvent.clientY) - startPos) / totalSpan;
        latestRatios = adjustSplitRatios(startRatios, index, delta);
        if (dragRaf) return;
        dragRaf = window.requestAnimationFrame(() => {
          dragRaf = 0;
          applyDomRatios(latestRatios);
        });
      };
      const teardown = (commit: boolean, restoreCommitted = true) => {
        if (dragRaf) {
          window.cancelAnimationFrame(dragRaf);
          dragRaf = 0;
        }
        cleanupDragRef.current = null;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
        if (commit) {
          applyDomRatios(latestRatios);
          if (axis === 'col') setColRatios(latestRatios);
          else setRowRatios(latestRatios);
          setDraggingHandle(null);
        } else if (restoreCommitted) {
          // Restore prior committed ratios (and handle positions/aria) when a
          // drag is superseded on the same grid shape.
          const committed = axis === 'col' ? colRatios : rowRatios;
          if (committed && committed.length === count) {
            applyDomRatios(committed);
          } else {
            clearImperativeGridStyles(axis);
            applyHandleDomRatios(axis, equalRatios(count));
          }
        }
      };
      const onPointerUp = () => teardown(true);
      cleanupDragRef.current = (restoreCommitted = true) => teardown(false, restoreCommitted);
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerUp);
    },
    [activeColRatios, activeRowRatios, applyHandleDomRatios, clearImperativeGridStyles, colRatios, cols, rowRatios, rows]
  );

  const nudgeRatio = useCallback(
    (axis: 'col' | 'row', index: number, delta: number) => {
      if (axis === 'col' && activeColRatios) {
        setColRatios(adjustSplitRatios(activeColRatios, index, delta));
      } else if (axis === 'row' && activeRowRatios) {
        setRowRatios(adjustSplitRatios(activeRowRatios, index, delta));
      }
    },
    [activeColRatios, activeRowRatios]
  );

  const gridStyle: React.CSSProperties = {};
  if (colRatios && colRatios.length === cols && cols > 1) {
    gridStyle.gridTemplateColumns = colRatios.map((ratio) => `minmax(0, ${ratio}fr)`).join(' ');
  }
  if (rowRatios && rowRatios.length === rows && rows > 1) {
    gridStyle.gridTemplateRows = rowRatios.map((ratio) => `minmax(0, ${ratio}fr)`).join(' ');
  }

  if (paneCount <= 1) {
    return <div className={`thread-panes count-${paneCount}`}>{children}</div>;
  }

  return (
    <div className="thread-panes-wrap">
      <div ref={gridRef} className={`thread-panes count-${paneCount}`} style={gridStyle}>
        {children}
      </div>
      {activeColRatios &&
        activeColRatios.slice(0, -1).map((_, index) => {
          const cum = activeColRatios.slice(0, index + 1).reduce((sum, value) => sum + value, 0);
          const totalGaps = (cols - 1) * SPLIT_GAP_PX;
          const left = `calc(${SPLIT_PADDING_PX}px + (100% - ${SPLIT_PADDING_PX * 2 + totalGaps}px) * ${cum} + ${index * SPLIT_GAP_PX}px)`;
          const handleId = `col-${index}`;
          return (
            <div
              key={handleId}
              ref={(el) => {
                colHandleRefs.current[index] = el;
              }}
              role="separator"
              aria-orientation="vertical"
              aria-label={`Resize split columns ${index + 1} and ${index + 2}`}
              aria-valuenow={Math.round(activeColRatios[index] * 100)}
              aria-valuemin={Math.round(MIN_SPLIT_RATIO * 100)}
              aria-valuemax={Math.round((1 - MIN_SPLIT_RATIO) * 100)}
              tabIndex={0}
              className={`split-pane-resizer vertical${draggingHandle === handleId ? ' dragging' : ''}`}
              style={{ left }}
              title="Drag to resize panes (double-click to reset)"
              onPointerDown={(event) => startDrag('col', index, event)}
              onDoubleClick={() => resetRatios('col')}
              onKeyDown={(event) => {
                if (event.key === 'ArrowLeft') {
                  event.preventDefault();
                  nudgeRatio('col', index, -0.04);
                } else if (event.key === 'ArrowRight') {
                  event.preventDefault();
                  nudgeRatio('col', index, 0.04);
                } else if (event.key === 'Home' || event.key === '0') {
                  event.preventDefault();
                  resetRatios('col');
                }
              }}
            />
          );
        })}
      {activeRowRatios &&
        activeRowRatios.slice(0, -1).map((_, index) => {
          const cum = activeRowRatios.slice(0, index + 1).reduce((sum, value) => sum + value, 0);
          const totalGaps = (rows - 1) * SPLIT_GAP_PX;
          const top = `calc(${SPLIT_PADDING_PX}px + (100% - ${SPLIT_PADDING_PX * 2 + totalGaps}px) * ${cum} + ${index * SPLIT_GAP_PX}px)`;
          const handleId = `row-${index}`;
          return (
            <div
              key={handleId}
              ref={(el) => {
                rowHandleRefs.current[index] = el;
              }}
              role="separator"
              aria-orientation="horizontal"
              aria-label={`Resize split rows ${index + 1} and ${index + 2}`}
              aria-valuenow={Math.round(activeRowRatios[index] * 100)}
              aria-valuemin={Math.round(MIN_SPLIT_RATIO * 100)}
              aria-valuemax={Math.round((1 - MIN_SPLIT_RATIO) * 100)}
              tabIndex={0}
              className={`split-pane-resizer horizontal${draggingHandle === handleId ? ' dragging' : ''}`}
              style={{ top }}
              title="Drag to resize rows (double-click to reset)"
              onPointerDown={(event) => startDrag('row', index, event)}
              onDoubleClick={() => resetRatios('row')}
              onKeyDown={(event) => {
                if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  nudgeRatio('row', index, -0.04);
                } else if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  nudgeRatio('row', index, 0.04);
                } else if (event.key === 'Home' || event.key === '0') {
                  event.preventDefault();
                  resetRatios('row');
                }
              }}
            />
          );
        })}
    </div>
  );
};
