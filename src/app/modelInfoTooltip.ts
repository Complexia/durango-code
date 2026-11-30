export const MODEL_INFO_TOOLTIP_ATTR = 'data-model-info-tooltip';
export const MODEL_INFO_TOOLTIP_SELECTOR = `[${MODEL_INFO_TOOLTIP_ATTR}="true"]`;
export const MODEL_INFO_HOVER_LEAVE_GRACE_MS = 120;
export const DEFAULT_MODEL_INFO_MAX_HEIGHT = 240;

export type TooltipAnchorRect = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
};

export type TooltipPlacement = {
  top: number;
  left: number;
  side: 'right' | 'left' | 'above' | 'below';
  maxHeight: number;
};

export type ModelInfoTooltipState = {
  focusedModelId: string | null;
  hoveredModelId: string | null;
  pinnedModelId: string | null;
};

export const INITIAL_MODEL_INFO_TOOLTIP_STATE: ModelInfoTooltipState = {
  focusedModelId: null,
  hoveredModelId: null,
  pinnedModelId: null,
};

export type ModelInfoTooltipAction =
  | { type: 'hover-enter'; modelId: string }
  | { type: 'hover-leave'; modelId: string }
  | { type: 'focus'; modelId: string }
  | { type: 'blur'; modelId: string }
  | { type: 'click-toggle'; modelId: string }
  | { type: 'escape' }
  | { type: 'dismiss' }
  | { type: 'prune'; validModelIds: ReadonlySet<string> };

export const getActiveModelInfoTooltipId = (state: ModelInfoTooltipState): string | null =>
  state.pinnedModelId ?? state.hoveredModelId ?? state.focusedModelId;

export const buildModelInfoTooltipId = (baseId: string, modelId: string): string => {
  const sanitized = modelId.replace(
    /[^A-Za-z0-9_-]/g,
    (ch) => `_${ch.charCodeAt(0).toString(16)}_`
  );
  return `${baseId}-model-info-${sanitized}`;
};

export const isInsideModelInfoTooltip = (target: EventTarget | null): boolean => {
  if (!target || typeof target !== 'object') return false;
  const maybeElement = target as { closest?: (selector: string) => unknown };
  if (typeof maybeElement.closest !== 'function') return false;
  return Boolean(maybeElement.closest(MODEL_INFO_TOOLTIP_SELECTOR));
};

export const isTooltipAnchorVisible = ({
  anchor,
  viewportWidth,
  viewportHeight,
  containerRect,
}: {
  anchor: TooltipAnchorRect;
  viewportWidth: number;
  viewportHeight: number;
  containerRect?: TooltipAnchorRect | null;
}): boolean => {
  if (anchor.width <= 0 && anchor.height <= 0) return false;
  if (
    anchor.bottom <= 0 ||
    anchor.top >= viewportHeight ||
    anchor.right <= 0 ||
    anchor.left >= viewportWidth
  ) {
    return false;
  }
  if (containerRect && containerRect.width > 0 && containerRect.height > 0) {
    if (
      anchor.bottom <= containerRect.top ||
      anchor.top >= containerRect.bottom ||
      anchor.right <= containerRect.left ||
      anchor.left >= containerRect.right
    ) {
      return false;
    }
  }
  return true;
};

type EscapeListenerTarget = {
  addEventListener: (
    type: 'keydown',
    listener: (event: KeyboardEvent) => void,
    options?: boolean | AddEventListenerOptions
  ) => void;
  removeEventListener: (
    type: 'keydown',
    listener: (event: KeyboardEvent) => void,
    options?: boolean | EventListenerOptions
  ) => void;
};

/**
 * Registers a capture-phase Escape listener so dismissing an open model info
 * tooltip consumes the first Escape before any bubble-phase picker Escape
 * handler closes the whole popover.
 */
export const attachModelInfoTooltipEscapeListener = (
  target: EscapeListenerTarget,
  onEscape: () => void
): (() => void) => {
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onEscape();
    }
  };
  target.addEventListener('keydown', handleKeyDown, true);
  return () => {
    target.removeEventListener('keydown', handleKeyDown, true);
  };
};

export const modelInfoTooltipReducer = (
  state: ModelInfoTooltipState,
  action: ModelInfoTooltipAction
): ModelInfoTooltipState => {
  switch (action.type) {
    case 'hover-enter':
      return state.hoveredModelId === action.modelId
        ? state
        : { ...state, hoveredModelId: action.modelId };
    case 'hover-leave':
      return state.hoveredModelId === action.modelId
        ? { ...state, hoveredModelId: null }
        : state;
    case 'focus':
      return {
        ...state,
        focusedModelId: action.modelId,
        // Keyboard navigation onto another row's info button should not stay
        // stuck behind an earlier click-pinned tooltip on a different row.
        pinnedModelId: state.pinnedModelId === action.modelId ? state.pinnedModelId : null,
      };
    case 'blur':
      return state.focusedModelId === action.modelId
        ? { ...state, focusedModelId: null }
        : state;
    case 'click-toggle':
      if (state.pinnedModelId === action.modelId) {
        return {
          focusedModelId: state.focusedModelId === action.modelId ? null : state.focusedModelId,
          hoveredModelId: state.hoveredModelId === action.modelId ? null : state.hoveredModelId,
          pinnedModelId: null,
        };
      }
      return { ...state, pinnedModelId: action.modelId };
    case 'escape':
    case 'dismiss':
      if (!state.focusedModelId && !state.hoveredModelId && !state.pinnedModelId) return state;
      return INITIAL_MODEL_INFO_TOOLTIP_STATE;
    case 'prune': {
      const focusedModelId =
        state.focusedModelId && action.validModelIds.has(state.focusedModelId)
          ? state.focusedModelId
          : null;
      const hoveredModelId =
        state.hoveredModelId && action.validModelIds.has(state.hoveredModelId)
          ? state.hoveredModelId
          : null;
      const pinnedModelId =
        state.pinnedModelId && action.validModelIds.has(state.pinnedModelId)
          ? state.pinnedModelId
          : null;
      if (
        focusedModelId === state.focusedModelId &&
        hoveredModelId === state.hoveredModelId &&
        pinnedModelId === state.pinnedModelId
      ) {
        return state;
      }
      return { focusedModelId, hoveredModelId, pinnedModelId };
    }
  }
};

export const computeModelInfoTooltipPosition = ({
  anchor,
  tooltipWidth,
  tooltipHeight,
  viewportWidth,
  viewportHeight,
  gap = 8,
  margin = 10,
  maxHeightLimit = DEFAULT_MODEL_INFO_MAX_HEIGHT,
}: {
  anchor: TooltipAnchorRect;
  tooltipWidth: number;
  tooltipHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  gap?: number;
  margin?: number;
  maxHeightLimit?: number;
}): TooltipPlacement => {
  const clampLeft = (value: number) =>
    Math.max(margin, Math.min(value, Math.max(margin, viewportWidth - tooltipWidth - margin)));
  const clampTop = (value: number, height: number) =>
    Math.max(margin, Math.min(value, Math.max(margin, viewportHeight - height - margin)));

  const fullMaxHeight = Math.max(48, Math.min(maxHeightLimit, viewportHeight - margin * 2));
  const sideHeight = Math.min(tooltipHeight, fullMaxHeight);
  const centeredTop = anchor.top + anchor.height / 2 - sideHeight / 2;

  // Prefer beside the trigger (right first, then left) so hovering down the
  // model list never obscures adjacent rows.
  if (anchor.right + gap + tooltipWidth + margin <= viewportWidth) {
    return {
      left: Math.round(anchor.right + gap),
      top: Math.round(clampTop(centeredTop, sideHeight)),
      side: 'right',
      maxHeight: Math.round(fullMaxHeight),
    };
  }
  if (anchor.left - gap - tooltipWidth >= margin) {
    return {
      left: Math.round(anchor.left - gap - tooltipWidth),
      top: Math.round(clampTop(centeredTop, sideHeight)),
      side: 'left',
      maxHeight: Math.round(fullMaxHeight),
    };
  }

  // Narrow viewport fallback: above or below the trigger, clamped inside bounds
  // with a viewport-safe maxHeight so long descriptions scroll instead of overflowing.
  const alignedLeft = clampLeft(anchor.right - tooltipWidth);
  const roomAbove = Math.max(0, anchor.top - gap - margin);
  const roomBelow = Math.max(0, viewportHeight - anchor.bottom - gap - margin);
  const desiredHeight = Math.min(tooltipHeight, fullMaxHeight);

  if (roomAbove >= desiredHeight || (roomBelow < desiredHeight && roomAbove >= roomBelow)) {
    const maxHeight = Math.max(48, Math.min(fullMaxHeight, roomAbove));
    const effectiveHeight = Math.min(tooltipHeight, maxHeight);
    return {
      left: Math.round(alignedLeft),
      top: Math.round(clampTop(anchor.top - gap - effectiveHeight, effectiveHeight)),
      side: 'above',
      maxHeight: Math.round(maxHeight),
    };
  }

  const maxHeight = Math.max(48, Math.min(fullMaxHeight, roomBelow));
  const effectiveHeight = Math.min(tooltipHeight, maxHeight);
  return {
    left: Math.round(alignedLeft),
    top: Math.round(clampTop(anchor.bottom + gap, effectiveHeight)),
    side: 'below',
    maxHeight: Math.round(maxHeight),
  };
};
