/**
 * Transcript scroll-position anchoring & restoration helpers for ChatTranscript.
 *
 * Restoring by a visible message anchor (`data-message-id` + viewport offset)
 * keeps the reader on the exact same message across thread switches and
 * remounts even when heights above change (e.g. folded runs, collapsed details,
 * async images/diagrams).
 */

export type ChatScrollAnchor = {
  /** Message id (`data-message-id`) currently at the top of the scroll viewport. */
  messageId: string;
  /**
   * Message layout top minus scrollTop (`topInContent - scrollTop`): negative
   * when scrolled partway into a tall message, positive when it starts below
   * the viewport's top edge.
   */
  offset: number;
};

/** A thread's last transcript position: raw offset, message anchor, and whether it sat at the end. */
export type ChatScrollPosition = {
  top: number;
  pinned: boolean;
  /** First message the transcript rendered (see the transcript window); null = the latest few. */
  windowStartId?: string | null;
  /** Visible message anchor so remounts land on the same spot even if height above changes. */
  anchor?: ChatScrollAnchor | null;
};

const escapeAttrValue = (value: string): string =>
  typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(value)
    : value.replace(/["\\]/g, '\\$&');

const layoutTop = (node: HTMLElement): number => {
  let top = 0;
  let current: HTMLElement | null = node;
  while (current) {
    top += current.offsetTop;
    const parent = current.offsetParent as HTMLElement | null;
    if (parent) top += parent.clientTop;
    current = parent;
  }
  return top;
};

const elementHeight = (node: HTMLElement): number =>
  node.offsetHeight || node.getBoundingClientRect().height;

/**
 * Layout Y of `element` relative to `container`'s scroll content origin
 * (`scrollTop === 0`). Uses `offsetTop` rather than `getBoundingClientRect()`
 * when layout metrics are available so CSS entry transforms (`message-in`
 * `translateY(8px)`) do not skew anchor measurements.
 */
export const elementTopInScrollContent = (
  element: HTMLElement,
  container: HTMLElement
): number => {
  if (element.offsetParent || container.offsetParent) {
    return layoutTop(element) - (layoutTop(container) + container.clientTop);
  }
  return (
    container.scrollTop +
    (element.getBoundingClientRect().top - container.getBoundingClientRect().top) -
    container.clientTop
  );
};

/** Captures the topmost visible `[data-message-id]` inside the scroll container. */
export const captureScrollAnchor = (container: HTMLElement): ChatScrollAnchor | null => {
  const nodes = container.querySelectorAll<HTMLElement>('[data-message-id]');
  if (nodes.length === 0) return null;
  const scrollTop = container.scrollTop;
  // Message nodes are ordered monotonically down the scroll container; binary
  // search cuts offsetTop/offsetHeight layout reads from O(N) to O(log N).
  // If any probed midpoint has no layout box (height <= 0, e.g. display:none),
  // fall back to linear scan from `low` so hidden nodes cannot skew ordering.
  let low = 0;
  let high = nodes.length - 1;
  let firstVisibleIndex = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const node = nodes[mid];
    const height = elementHeight(node);
    if (height <= 0) {
      firstVisibleIndex = low;
      break;
    }
    const topInContent = elementTopInScrollContent(node, container);
    if (topInContent + height - scrollTop > 1) {
      firstVisibleIndex = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  if (firstVisibleIndex < 0) return null;
  for (let i = firstVisibleIndex; i < nodes.length; i += 1) {
    const node = nodes[i];
    const messageId = node.dataset.messageId;
    if (!messageId) continue;
    const height = elementHeight(node);
    if (height <= 0) continue;
    const topInContent = elementTopInScrollContent(node, container);
    if (topInContent + height - scrollTop > 1) {
      return {
        messageId,
        offset: topInContent - scrollTop,
      };
    }
  }
  return null;
};

/** Computes the target `scrollTop` to restore `position` inside `container`. */
export const resolveRestoredScrollTop = (
  container: HTMLElement,
  position: Pick<ChatScrollPosition, 'top' | 'pinned' | 'anchor'>
): number => {
  if (position.pinned) return container.scrollHeight;
  const anchor = position.anchor;
  if (anchor?.messageId) {
    const node = container.querySelector<HTMLElement>(
      `[data-message-id="${escapeAttrValue(anchor.messageId)}"]`
    );
    if (node) {
      const height = elementHeight(node);
      if (height > 0) {
        const topInContent = elementTopInScrollContent(node, container);
        // If the anchored message itself shrank (e.g. a live run folded after
        // finishing while away), keep its tail in view instead of scrolling past it.
        const effectiveOffset =
          anchor.offset < 0 ? Math.max(anchor.offset, -Math.max(0, height - 40)) : anchor.offset;
        return Math.max(0, topInContent - effectiveOffset);
      }
    }
  }
  return Math.max(0, position.top);
};

/**
 * Returns whether an `onScroll` event's `scrollTop` matches the programmatic
 * `scrollTo` target we just applied (allowing fractional DPR rounding).
 */
export const isProgrammaticScrollMatch = (
  actualScrollTop: number,
  expectedScrollTop: number | null
): boolean => expectedScrollTop !== null && Math.abs(actualScrollTop - expectedScrollTop) <= 1.5;

/**
 * Resolves the first mounted message index for the transcript window, ensuring
 * a saved scroll anchor stays mounted even if `requestedWindowStartId` is absent.
 */
export const resolveTranscriptWindowStart = (
  messages: readonly { id: string }[],
  requestedWindowStartId: string | null,
  anchorMessageId: string | null | undefined,
  initialCount: number
): { windowStart: number; windowStartId: string | null } => {
  if (requestedWindowStartId) {
    const index = messages.findIndex((message) => message.id === requestedWindowStartId);
    if (index >= 0) return { windowStart: index, windowStartId: requestedWindowStartId };
  }
  const defaultStart = Math.max(0, messages.length - initialCount);
  if (anchorMessageId) {
    const anchorIndex = messages.findIndex((message) => message.id === anchorMessageId);
    if (anchorIndex >= 0 && anchorIndex < defaultStart) {
      return { windowStart: anchorIndex, windowStartId: anchorMessageId };
    }
  }
  return { windowStart: defaultStart, windowStartId: null };
};
