import { useRef, useState } from 'react';
import type { OrionState } from '../store/types';
import {
  isReorderableSidebarView,
  planSidebarMove,
  type SidebarDropTarget,
  type SidebarV2Lists,
  type SidebarV2View,
} from './threadLists';

// Dragging threads into another order in the Threads sidebar (SidebarV2.tsx).
// Rows are native drags, because they can also be dropped outside the sidebar
// (split view, composer @mentions), so this adds the drop side: the handlers
// go on the scrolling list and find rows by `data-thread-id` inside the
// `data-sidebar-view` section the drag started in. The Bots sidebar's
// pointer-driven useSidebarDragReorder can't leave its list.

const ROW = '[data-thread-id]';
const SECTION = '[data-sidebar-view]';

const rowsIn = (section: Element) => Array.from(section.querySelectorAll<HTMLElement>(ROW));

// The gap between rows nearest the pointer. Where a date header sits in the
// gap, the nearer row decides which date group the thread joins.
const dropSpotAt = (rows: HTMLElement[], pointerY: number): { target: SidebarDropTarget; edgeY: number } | null => {
  if (rows.length === 0) return null;
  const nextIndex = rows.findIndex((row) => {
    const rect = row.getBoundingClientRect();
    return pointerY < rect.top + rect.height / 2;
  });
  const next = nextIndex < 0 ? undefined : rows[nextIndex];
  const previous = nextIndex < 0 ? rows[rows.length - 1] : rows[nextIndex - 1];
  const nextTop = next ? next.getBoundingClientRect().top : Infinity;
  const previousBottom = previous ? previous.getBoundingClientRect().bottom : -Infinity;
  if (previous && Math.abs(pointerY - previousBottom) < Math.abs(nextTop - pointerY)) {
    return { target: { id: previous.dataset.threadId!, edge: 'after' }, edgeY: previousBottom };
  }
  return next ? { target: { id: next.dataset.threadId!, edge: 'before' }, edgeY: nextTop } : null;
};

export const useThreadRowReorder = ({
  contentRef,
  threadsByView,
  attentionThreadIds,
  placeThreads,
}: {
  contentRef: React.RefObject<HTMLElement | null>;
  /** Whole lists, without the sidebar's filters. */
  threadsByView: SidebarV2Lists;
  attentionThreadIds: ReadonlyMap<string, number>;
  placeThreads: OrionState['placeSidebarThreads'];
}) => {
  const dragRef = useRef<{ id: string; view: SidebarV2View } | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropLine, setDropLine] = useState<{ view: SidebarV2View; y: number } | null>(null);

  const showDropLine = (next: { view: SidebarV2View; y: number } | null) =>
    setDropLine((current) => (current?.view === next?.view && current?.y === next?.y ? current : next));

  const endDrag = () => {
    dragRef.current = null;
    setDraggingId(null);
    setDropLine(null);
  };

  const plan = (view: SidebarV2View, id: string, target: SidebarDropTarget) =>
    planSidebarMove(view, threadsByView[view], id, target, attentionThreadIds);

  const sectionOf = (view: SidebarV2View) =>
    contentRef.current?.querySelector<HTMLElement>(`[data-sidebar-view="${view}"]`) ?? null;

  // Where a sidebar drag would land: null outside its own list.
  const landingOf = (event: React.DragEvent) => {
    const drag = dragRef.current;
    const section = drag && sectionOf(drag.view);
    if (!drag || !section) return null;
    const over = (event.target as Element).closest(SECTION);
    if (over && over !== section) return null;
    const spot = dropSpotAt(rowsIn(section), event.clientY);
    if (!spot) return null;
    return {
      view: drag.view,
      move: plan(drag.view, drag.id, spot.target),
      y: spot.edgeY - section.getBoundingClientRect().top - 1,
    };
  };

  const reorderHandlers = {
    onDragStart: (event: React.DragEvent) => {
      const row = (event.target as Element).closest<HTMLElement>(ROW);
      const view = row?.closest<HTMLElement>(SECTION)?.dataset.sidebarView as SidebarV2View | undefined;
      const id = row?.dataset.threadId;
      dragRef.current = id && view && isReorderableSidebarView(view) ? { id, view } : null;
      if (!dragRef.current) return;
      // Dim the row only after the browser has taken the drag image from it.
      requestAnimationFrame(() => {
        if (dragRef.current?.id === id) setDraggingId(id ?? null);
      });
    },
    onDragOver: (event: React.DragEvent) => {
      const landing = landingOf(event);
      showDropLine(landing?.move ? { view: landing.view, y: landing.y } : null);
      if (!landing) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
    },
    onDragLeave: (event: React.DragEvent) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) showDropLine(null);
    },
    onDrop: (event: React.DragEvent) => {
      const landing = landingOf(event);
      if (!landing) return;
      event.preventDefault();
      event.stopPropagation();
      endDrag();
      if (landing.move) placeThreads(landing.move.field, landing.move.placements);
    },
    onDragEnd: endDrag,
    // Option/Alt+Up/Down moves the focused row, as in the Bots sidebar.
    onKeyDown: (event: React.KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      const row = event.target as HTMLElement;
      const section = row.matches(ROW) ? row.closest<HTMLElement>(SECTION) : null;
      const view = section?.dataset.sidebarView as SidebarV2View | undefined;
      if (!section || !view || !isReorderableSidebarView(view)) return;
      event.preventDefault();
      const id = row.dataset.threadId!;
      const rows = rowsIn(section);
      const up = event.key === 'ArrowUp';
      const neighbor = rows[rows.indexOf(row) + (up ? -1 : 1)]?.dataset.threadId;
      if (!neighbor) return;
      // Next to a date header the first press only crosses it.
      const move =
        plan(view, id, { id: neighbor, edge: up ? 'after' : 'before' }) ??
        plan(view, id, { id: neighbor, edge: up ? 'before' : 'after' });
      if (!move) return;
      placeThreads(move.field, move.placements);
      // Reordering can move the row's element, which drops its focus.
      requestAnimationFrame(() => {
        const moved = rowsIn(section).find((candidate) => candidate.dataset.threadId === id);
        moved?.focus({ preventScroll: true });
        moved?.scrollIntoView({ block: 'nearest' });
      });
    },
  };

  return { draggingId, dropLine, reorderHandlers };
};
