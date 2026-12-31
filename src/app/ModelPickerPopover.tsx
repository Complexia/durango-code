import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, Download, Info, Loader2, Play, Search } from 'lucide-react';
import {
  pickerProvider,
  resolveModelDescription,
  type AgentModel,
  type AgentProvider,
  type AgentProviderId,
} from '../agentCatalog';
import { installFx, useFxInstall } from './fxInstall';
import {
  DurangoCreditsModelPickerHint,
  type DurangoCreditsModelPickerHintProps,
} from './DurangoCreditsBanner';
import { isDurangoValueModel } from './durangoCreditsOnRamp';
import {
  formatPlatformShortcutBadge,
  formatShortcut,
  isImeComposingEvent,
  isPrimaryMod,
} from './keyboardShortcuts';
import {
  cycleProviderId,
  filterAndOrderPickerModels,
  findModelForShortcutDigit,
  findNextEnabledIndex,
} from './modelPickerFilter';
import {
  attachModelInfoTooltipEscapeListener,
  buildModelInfoTooltipId,
  computeModelInfoTooltipPosition,
  getActiveModelInfoTooltipId,
  INITIAL_MODEL_INFO_TOOLTIP_STATE,
  isInsideModelInfoTooltip,
  isTooltipAnchorVisible,
  MODEL_INFO_HOVER_LEAVE_GRACE_MS,
  modelInfoTooltipReducer,
  type ModelInfoTooltipAction,
  type TooltipAnchorRect,
  type TooltipPlacement,
} from './modelInfoTooltip';

type ModelPickerPopoverProps = {
  /** Provider tabs on the left rail, in order. */
  providers: AgentProvider[];
  /** Every selectable model. Rows are narrowed by the active tab and the query. */
  models: AgentModel[];
  activeProviderId: AgentProviderId;
  onActiveProviderChange: (id: AgentProviderId) => void;
  search: string;
  onSearchChange: (query: string) => void;
  selectedModelId: string | null | undefined;
  onSelect: (model: AgentModel) => void;
  /**
   * Floating pill drawn over the search strip (the composer's Claude Code CLI
   * entry). The panel reserves room for it whenever it renders something.
   */
  overlay?: ReactNode;
  /** Which side of the trigger the popover unfolds on. Defaults to 'above'. */
  placement?: 'above' | 'below';
  /** Extra class on the popover, e.g. to widen or narrow a specific mount. */
  className?: string;
  /** Rows drawn above the model rows, e.g. "All models" / "All <provider>" scopes. */
  leadingRows?: ReactNode;
  /** Models and provider tabs that get a small dot (e.g. "has saved instructions"). */
  markedModelIds?: ReadonlySet<string>;
  markedProviderIds?: ReadonlySet<string>;
  markTitle?: string;
  searchPlaceholder?: string;
  /** Subtle note shown below the search bar (e.g. mid-turn next-turn hint). */
  hint?: string;
  /** Shown on the `fx` tab ONLY when the user has no authenticated local coding agent. */
  durangoCreditsHint?: DurangoCreditsModelPickerHintProps;
};

const MarkDot = ({ title }: { title?: string }) => (
  <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" title={title} />
);

const DEFAULT_TOOLTIP_WIDTH = 264;
const DEFAULT_TOOLTIP_HEIGHT = 68;
const FALLBACK_ZERO_ANCHOR: TooltipAnchorRect = {
  top: 0,
  bottom: 0,
  left: 0,
  right: 0,
  width: 0,
  height: 0,
};

const readAnchorRect = (element: HTMLElement): TooltipAnchorRect => {
  const rect = element.getBoundingClientRect();
  return {
    top: rect.top,
    bottom: rect.bottom,
    left: rect.left,
    right: rect.right,
    width: rect.width,
    height: rect.height,
  };
};

const placementsEqual = (a: TooltipPlacement, b: TooltipPlacement): boolean =>
  a.top === b.top && a.left === b.left && a.side === b.side && a.maxHeight === b.maxHeight;

export type ModelInfoTooltipProps = {
  modelId: string;
  label: string;
  description: string;
  tooltipId: string;
  rowIndex?: number;
  getAnchorElement?: () => HTMLElement | null;
  fallbackAnchor?: TooltipAnchorRect;
  listContainerRef?: RefObject<HTMLDivElement | null>;
  popoverRef?: RefObject<HTMLDivElement | null>;
  onDismiss?: () => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
};

export const ModelInfoTooltip = ({
  modelId,
  label,
  description,
  tooltipId,
  rowIndex,
  getAnchorElement,
  fallbackAnchor,
  listContainerRef,
  popoverRef,
  onDismiss,
  onMouseEnter,
  onMouseLeave,
}: ModelInfoTooltipProps) => {
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const initialViewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const initialViewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800;

  const [placement, setPlacement] = useState<TooltipPlacement>(() => {
    const liveAnchor =
      typeof window !== 'undefined' ? getAnchorElement?.() : null;
    const anchorRect =
      liveAnchor && liveAnchor.isConnected
        ? readAnchorRect(liveAnchor)
        : (fallbackAnchor ?? FALLBACK_ZERO_ANCHOR);
    return computeModelInfoTooltipPosition({
      anchor: anchorRect,
      tooltipWidth: DEFAULT_TOOLTIP_WIDTH,
      tooltipHeight: DEFAULT_TOOLTIP_HEIGHT,
      viewportWidth: initialViewportWidth,
      viewportHeight: initialViewportHeight,
    });
  });

  const syncPosition = useCallback(() => {
    if (typeof window === 'undefined') return;
    const node = tooltipRef.current;
    if (!node) return;

    let anchorRect: TooltipAnchorRect | null = null;
    if (getAnchorElement) {
      const anchorEl = getAnchorElement();
      if (!anchorEl || !anchorEl.isConnected) {
        onDismiss?.();
        return;
      }
      anchorRect = readAnchorRect(anchorEl);
      const listEl = listContainerRef?.current ?? null;
      const containerRect =
        listEl && listEl.contains(anchorEl) ? readAnchorRect(listEl) : null;
      if (
        !isTooltipAnchorVisible({
          anchor: anchorRect,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          containerRect,
        })
      ) {
        onDismiss?.();
        return;
      }
    } else if (fallbackAnchor) {
      anchorRect = fallbackAnchor;
    }

    if (!anchorRect) return;

    const next = computeModelInfoTooltipPosition({
      anchor: anchorRect,
      tooltipWidth: node.offsetWidth || DEFAULT_TOOLTIP_WIDTH,
      tooltipHeight: node.offsetHeight || DEFAULT_TOOLTIP_HEIGHT,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    setPlacement((prev) => (placementsEqual(prev, next) ? prev : next));
  }, [fallbackAnchor, getAnchorElement, listContainerRef, onDismiss]);

  useLayoutEffect(() => {
    syncPosition();
  }, [syncPosition, modelId, label, description, rowIndex]);

  useEffect(() => {
    if (typeof window === 'undefined' || !getAnchorElement) return undefined;

    let frame: number | null = null;
    const scheduleSync = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        syncPosition();
      });
    };

    const handleScroll = (event: Event) => {
      const target = event.target;
      const tip = tooltipRef.current;
      // Scrolling inside a long tooltip itself should never reposition/dismiss it.
      if (tip && (target === tip || (target instanceof Node && tip.contains(target)))) {
        return;
      }
      scheduleSync();
    };

    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', scheduleSync);

    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null;
    if (observer) {
      const anchorEl = getAnchorElement();
      if (anchorEl) observer.observe(anchorEl);
      if (popoverRef?.current) observer.observe(popoverRef.current);
      if (listContainerRef?.current) observer.observe(listContainerRef.current);
      if (tooltipRef.current) observer.observe(tooltipRef.current);
    }

    return () => {
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', scheduleSync);
      observer?.disconnect();
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [getAnchorElement, listContainerRef, modelId, popoverRef, syncPosition]);

  const content = (
    <div
      ref={tooltipRef}
      id={tooltipId}
      role="tooltip"
      className="model-info-tooltip"
      data-model-info-tooltip="true"
      data-side={placement.side}
      style={{ top: placement.top, left: placement.left, maxHeight: placement.maxHeight }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onMouseDown={(event) => {
        event.stopPropagation();
      }}
      onClick={(event) => {
        event.stopPropagation();
      }}
    >
      <div className="model-info-tooltip-title">{label}</div>
      <div className="model-info-tooltip-desc">{description}</div>
    </div>
  );

  return typeof document !== 'undefined' && document.body ? createPortal(content, document.body) : content;
};

export type ModelPickerRowProps = {
  model: AgentModel;
  providerIcon: AgentProvider['icon'] | typeof Play;
  selected: boolean;
  highlighted?: boolean;
  shortcutLabel?: string;
  showProviderBadge?: boolean;
  installable: boolean;
  disabled: boolean;
  marked: boolean;
  markTitle?: string;
  valueRecommended?: boolean;
  description?: string;
  tooltipId?: string;
  infoOpen: boolean;
  rowRef?: RefObject<HTMLDivElement | null> | ((node: HTMLDivElement | null) => void);
  infoButtonRef?: (node: HTMLButtonElement | null) => void;
  onSelect: () => void;
  onHighlight?: () => void;
  onTooltipAction: (action: ModelInfoTooltipAction) => void;
};

export const ModelPickerRow = ({
  model,
  providerIcon: ProviderIcon,
  selected,
  highlighted = false,
  shortcutLabel,
  showProviderBadge = false,
  installable,
  disabled,
  marked,
  markTitle,
  valueRecommended = false,
  description,
  tooltipId,
  infoOpen,
  rowRef,
  infoButtonRef,
  onSelect,
  onHighlight,
  onTooltipAction,
}: ModelPickerRowProps) => {
  const providerLabel = model.providerId === 'fx' ? 'Durango · fx' : model.providerLabel;
  const displayShortcut = shortcutLabel ?? formatPlatformShortcutBadge(model.shortcut);
  return (
    <div
      ref={rowRef}
      className={`model-row-item${selected ? ' selected' : ''}${highlighted ? ' highlighted' : ''}${disabled ? ' is-disabled' : ''}`}
      onMouseMove={onHighlight}
    >
      <button
        type="button"
        className={`model-row model-row-select${selected ? ' selected' : ''}`}
        onClick={onSelect}
        disabled={disabled}
        title={installable ? 'Install fx and use this model' : model.unavailableReason ?? model.slug}
      >
        <ProviderIcon size={model.providerId === 'fx' ? 21 : 18} />
        <span className="model-row-text">
          <span className="model-row-label">
            <span className="min-w-0 truncate">{model.label}</span>
            {valueRecommended && (
              <span
                data-testid={`model-value-badge-${model.slug}`}
                className="inline-flex shrink-0 items-center rounded-full border border-emerald-400/25 bg-emerald-400/10 px-1.5 py-0 text-[10px] font-medium leading-[1.45] text-emerald-300"
                title="Recommended value model for stretching Durango Credits"
              >
                Value
              </span>
            )}
            {marked && <MarkDot title={markTitle} />}
          </span>
          <span className="model-row-provider">
            {showProviderBadge ? <span className="model-provider-badge">{providerLabel}</span> : providerLabel}
          </span>
        </span>
        {displayShortcut && <span className="model-shortcut">{displayShortcut}</span>}
        {selected && <Check size={15} />}
      </button>
      {description && tooltipId && (
        <button
          ref={infoButtonRef}
          type="button"
          className={`model-row-info-btn${infoOpen ? ' is-active' : ''}`}
          aria-label={`About ${model.label}`}
          aria-describedby={infoOpen ? tooltipId : undefined}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onTooltipAction({ type: 'click-toggle', modelId: model.id });
          }}
          onMouseEnter={() => {
            onTooltipAction({ type: 'hover-enter', modelId: model.id });
          }}
          onMouseLeave={() => {
            onTooltipAction({ type: 'hover-leave', modelId: model.id });
          }}
          onFocus={() => {
            onTooltipAction({ type: 'focus', modelId: model.id });
          }}
          onBlur={() => {
            onTooltipAction({ type: 'blur', modelId: model.id });
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && infoOpen) {
              event.preventDefault();
              event.stopPropagation();
              onTooltipAction({ type: 'escape' });
            }
          }}
        >
          <Info size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  );
};

/**
 * The provider-rail model picker shared by the composer and Settings. Both
 * mounts drive it with their own tab/search/selection state so opening one
 * never disturbs the other.
 */
export const ModelPickerPopover = ({
  providers: availableProviders,
  models,
  activeProviderId,
  onActiveProviderChange,
  search,
  onSearchChange,
  selectedModelId,
  onSelect,
  overlay,
  placement = 'above',
  className,
  leadingRows,
  markedModelIds,
  markedProviderIds,
  markTitle,
  searchPlaceholder = 'Search models...',
  hint,
  durangoCreditsHint,
}: ModelPickerPopoverProps) => {
  // Pin Durango in the picker without changing provider defaults.
  const providers = useMemo(
    () => availableProviders.map(pickerProvider).sort((a, b) => Number(b.id === 'fx') - Number(a.id === 'fx')),
    [availableProviders]
  );
  const uncensoredCount = useMemo(() => models.filter(model => model.id.startsWith('fx:venice/text/')).length, [models]);
  const uncensoredActive = search.trim().toLowerCase() === 'uncensored';
  const { models: visibleModels, crossProvider } = useMemo(
    () => filterAndOrderPickerModels(models, providers, activeProviderId, search),
    [activeProviderId, models, providers, search]
  );

  // fx is the one provider Durango Code can install itself: while its CLI is
  // missing, its tab offers the install and its rows install then select.
  const fxInstall = useFxInstall();
  const fxMissing =
    models.some((model) => model.providerId === 'fx') &&
    models.every((model) => model.providerId !== 'fx' || model.available === false);
  const showFxMissingBanner = fxMissing && (!crossProvider || uncensoredActive) && activeProviderId === 'fx';
  const showDurangoCreditsHint =
    Boolean(durangoCreditsHint) && !crossProvider && activeProviderId === 'fx';
  const isModelInstallable = useCallback(
    (model: AgentModel) => fxMissing && model.providerId === 'fx',
    [fxMissing]
  );
  const isModelDisabled = useCallback(
    (model: AgentModel) =>
      isModelInstallable(model) ? fxInstall.installing : model.available === false,
    [fxInstall.installing, isModelInstallable]
  );
  const installThenSelect = useCallback(
    async (model?: AgentModel) => {
      if (await installFx()) {
        if (model) onSelect(model);
      }
    },
    [onSelect]
  );
  const selectModelRow = useCallback(
    (model: AgentModel) => {
      if (isModelDisabled(model)) return;
      if (isModelInstallable(model)) {
        void installThenSelect(model);
        return;
      }
      onSelect(model);
    },
    [installThenSelect, isModelDisabled, isModelInstallable, onSelect]
  );

  // Keep the selected row in view when the popover opens on a long list. This
  // scrolls the list box by hand rather than with scrollIntoView, which walks
  // up to every scrollable ancestor and yanks the whole Settings pane.
  const listRef = useRef<HTMLDivElement | null>(null);
  const selectedRowRef = useRef<HTMLDivElement | null>(null);

  const [highlightedIndex, setHighlightedIndex] = useState<number>(() => {
    const selectedIdx = visibleModels.findIndex((model) => model.id === selectedModelId);
    if (selectedIdx >= 0) return selectedIdx;
    return findNextEnabledIndex(visibleModels, -1, 1, (model) => model.available === false);
  });
  const rowElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const registerRowRef = useCallback((modelId: string, node: HTMLDivElement | null, isSelected: boolean) => {
    if (node) rowElementsRef.current.set(modelId, node);
    else rowElementsRef.current.delete(modelId);
    if (isSelected) selectedRowRef.current = node;
  }, []);

  useEffect(() => {
    if (visibleModels.length === 0) {
      setHighlightedIndex(-1);
      return;
    }
    if (!crossProvider) {
      const selectedIdx = visibleModels.findIndex(
        (model) => model.id === selectedModelId && !isModelDisabled(model)
      );
      if (selectedIdx >= 0) {
        setHighlightedIndex(selectedIdx);
        return;
      }
    }
    setHighlightedIndex(findNextEnabledIndex(visibleModels, -1, 1, isModelDisabled));
  }, [activeProviderId, crossProvider, search, visibleModels, selectedModelId, isModelDisabled]);

  const scrollRowIntoListView = useCallback((row: HTMLDivElement | null) => {
    const list = listRef.current;
    if (!list || !row) return;
    const rowTop = row.offsetTop;
    const rowBottom = rowTop + row.offsetHeight;
    if (rowTop < list.scrollTop) list.scrollTop = rowTop;
    else if (rowBottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = rowBottom - list.clientHeight;
    }
  }, []);

  // Capture ⌘1–⌘9 / Ctrl+1–9 while the popover is open so shortcuts work
  // regardless of whether focus is in the search field or a provider rail tab,
  // and before global ⌘1/⌘2 tab switching sees the event.
  useEffect(() => {
    const handleShortcutKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposingEvent(event)) return;
      if (!isPrimaryMod(event) || event.shiftKey) return;
      if (!/^[1-9]$/.test(event.key)) return;
      const digit = Number(event.key);
      const targetModel = findModelForShortcutDigit(visibleModels, digit, crossProvider);
      if (!targetModel) return;
      event.preventDefault();
      event.stopPropagation();
      selectModelRow(targetModel);
    };
    window.addEventListener('keydown', handleShortcutKeyDown, true);
    return () => window.removeEventListener('keydown', handleShortcutKeyDown, true);
  }, [crossProvider, selectModelRow, visibleModels]);

  const handlePopoverKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (isImeComposingEvent(event)) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (visibleModels.length === 0) return;
        event.preventDefault();
        const delta: 1 | -1 = event.key === 'ArrowDown' ? 1 : -1;
        setHighlightedIndex((current) => {
          const next = findNextEnabledIndex(visibleModels, current, delta, isModelDisabled);
          const nextModel = next >= 0 ? visibleModels[next] : null;
          if (nextModel) scrollRowIntoListView(rowElementsRef.current.get(nextModel.id) ?? null);
          return next;
        });
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        const targetModel = visibleModels[highlightedIndex] ?? visibleModels.find((m) => !isModelDisabled(m));
        if (!targetModel || isModelDisabled(targetModel)) return;
        event.preventDefault();
        selectModelRow(targetModel);
        return;
      }
      if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const nextProvider = cycleProviderId(providers, activeProviderId, event.shiftKey ? -1 : 1);
        if (nextProvider) {
          event.preventDefault();
          onActiveProviderChange(nextProvider);
        }
        return;
      }
      if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const isInput = event.target instanceof HTMLInputElement;
        // Let Left/Right move the text caret while editing a search query.
        if (isInput && search.length > 0) return;
        const nextProvider = cycleProviderId(
          providers,
          activeProviderId,
          event.key === 'ArrowRight' ? 1 : -1
        );
        if (nextProvider) {
          event.preventDefault();
          onActiveProviderChange(nextProvider);
        }
      }
    },
    [
      activeProviderId,
      highlightedIndex,
      isModelDisabled,
      onActiveProviderChange,
      providers,
      scrollRowIntoListView,
      search.length,
      selectModelRow,
      visibleModels,
    ]
  );

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const infoButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const hoverLeaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tooltipBaseId = useId();
  const [tooltipState, dispatchTooltip] = useReducer(
    modelInfoTooltipReducer,
    INITIAL_MODEL_INFO_TOOLTIP_STATE
  );

  const describedModelsById = useMemo(() => {
    const map = new Map<
      string,
      { model: AgentModel; description: string; tooltipId: string; rowIndex: number }
    >();
    visibleModels.forEach((model, rowIndex) => {
      const description = resolveModelDescription(model);
      if (!description) return;
      map.set(model.id, {
        model,
        description,
        tooltipId: buildModelInfoTooltipId(tooltipBaseId, model.id),
        rowIndex,
      });
    });
    return map;
  }, [tooltipBaseId, visibleModels]);

  const cancelHoverLeaveTimer = useCallback(() => {
    if (hoverLeaveTimerRef.current !== null) {
      clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = null;
    }
  }, []);

  const scheduleHoverLeave = useCallback(
    (modelId: string) => {
      cancelHoverLeaveTimer();
      hoverLeaveTimerRef.current = setTimeout(() => {
        hoverLeaveTimerRef.current = null;
        dispatchTooltip({ type: 'hover-leave', modelId });
      }, MODEL_INFO_HOVER_LEAVE_GRACE_MS);
    },
    [cancelHoverLeaveTimer]
  );

  const dismissTooltip = useCallback(() => {
    cancelHoverLeaveTimer();
    dispatchTooltip({ type: 'dismiss' });
  }, [cancelHoverLeaveTimer]);

  const handleTooltipAction = useCallback(
    (action: ModelInfoTooltipAction) => {
      if (action.type === 'hover-leave') {
        scheduleHoverLeave(action.modelId);
        return;
      }
      if (action.type !== 'blur') {
        cancelHoverLeaveTimer();
      }
      dispatchTooltip(action);
    },
    [cancelHoverLeaveTimer, scheduleHoverLeave]
  );

  const registerInfoButtonRef = useCallback(
    (modelId: string, node: HTMLButtonElement | null) => {
      if (node) infoButtonRefs.current.set(modelId, node);
      else infoButtonRefs.current.delete(modelId);
    },
    []
  );

  useEffect(() => cancelHoverLeaveTimer, [cancelHoverLeaveTimer]);

  useEffect(() => {
    dismissTooltip();
  }, [activeProviderId, search, dismissTooltip]);

  useEffect(() => {
    dispatchTooltip({ type: 'prune', validModelIds: new Set(describedModelsById.keys()) });
  }, [describedModelsById]);

  const activeModelId = getActiveModelInfoTooltipId(tooltipState);
  const activeEntry = activeModelId ? describedModelsById.get(activeModelId) ?? null : null;
  const hasActiveTooltip = Boolean(activeEntry);

  const getActiveAnchorElement = useCallback(
    () => (activeModelId ? infoButtonRefs.current.get(activeModelId) ?? null : null),
    [activeModelId]
  );

  useEffect(() => {
    if (!hasActiveTooltip) return undefined;
    // Capture phase ensures Escape dismisses an open model tooltip before the
    // parent picker's document-level keydown listener closes the entire popover.
    return attachModelInfoTooltipEscapeListener(document, () => {
      cancelHoverLeaveTimer();
      dispatchTooltip({ type: 'escape' });
    });
  }, [hasActiveTooltip, cancelHoverLeaveTimer]);

  useEffect(() => {
    if (!tooltipState.pinnedModelId) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (isInsideModelInfoTooltip(target)) return;
      if (target instanceof Element && target.closest('.model-row-info-btn')) return;
      dismissTooltip();
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [tooltipState.pinnedModelId, dismissTooltip]);

  useEffect(() => {
    const list = listRef.current;
    const row = selectedRowRef.current;
    if (!list) return;
    if (row) scrollRowIntoListView(row);
    else list.scrollTop = 0;
    // Only on mount / tab change: scrolling on every keystroke fights the user.
  }, [activeProviderId, scrollRowIntoListView]);

  // A popover that unfolds downward hangs off a scrolling pane (Settings), so
  // it can run past the window. Flip it above the trigger when the room is
  // there — the page itself must never scroll just because a menu opened.
  const [flipped, setFlipped] = useState(false);
  useLayoutEffect(() => {
    const popover = popoverRef.current;
    if (placement !== 'below' || !popover) return;
    const anchor = popover.parentElement?.getBoundingClientRect();
    const rect = popover.getBoundingClientRect();
    const overflowsBelow = rect.bottom > window.innerHeight - 8;
    const roomAbove = (anchor?.top ?? 0) - 8;
    setFlipped(overflowsBelow && roomAbove >= rect.height);
  }, [placement]);

  // The panel is several times wider than its trigger, so where the trigger
  // sits inside a narrow, clipping box — the composer of a split pane, which
  // hides its overflow — CSS placement either runs off the window or is cut off
  // at the pane edge. In that case only, pin the panel to the window instead:
  // `fixed` escapes the pane's clip, and the offsets keep it beside its trigger.
  // A picker that already fits (full-width composer, Settings) is left exactly
  // as its CSS placed it, inline styles and all untouched.
  useLayoutEffect(() => {
    const popover = popoverRef.current;
    const anchor = popover?.parentElement;
    if (!popover || !anchor) return undefined;

    // Overflow policy is stable for one open session. Cache it so scroll and
    // resize corrections only re-read geometry, not every ancestor's styles.
    const clippingAncestors: Array<{
      node: HTMLElement;
      clipsX: boolean;
      clipsY: boolean;
    }> = [];
    for (let node: HTMLElement | null = anchor; node; node = node.parentElement) {
      const style = window.getComputedStyle(node);
      const clipsX = style.overflowX !== 'visible';
      const clipsY = style.overflowY !== 'visible';
      if (clipsX || clipsY) clippingAncestors.push({ node, clipsX, clipsY });
    }

    const fit = () => {
      // Always measure the CSS placement, never a corrected one: a window
      // resized back to roomy then drops the correction instead of drifting.
      popover.style.position = '';
      popover.style.left = '';
      popover.style.right = '';
      popover.style.top = '';
      popover.style.bottom = '';
      popover.style.width = '';
      popover.style.minWidth = '';
      popover.style.height = '';

      const margin = 12;
      // offsetWidth/offsetLeft, not the bounding rect: the open animation
      // scales the box, so a rect read mid-animation measures short.
      const width = popover.offsetWidth;
      const height = popover.offsetHeight;
      const anchorRect = anchor.getBoundingClientRect();
      const naturalLeft = anchorRect.left + popover.offsetLeft;
      const naturalTop = anchorRect.top + popover.offsetTop;

      // How much horizontal room the panel actually has where it is: the window
      // narrowed by every ancestor that hides its overflow.
      let clipLeft = 0;
      let clipRight = window.innerWidth;
      let clipTop = 0;
      let clipBottom = window.innerHeight;
      for (const { node, clipsX, clipsY } of clippingAncestors) {
        const rect = node.getBoundingClientRect();
        if (clipsX) {
          clipLeft = Math.max(clipLeft, rect.left);
          clipRight = Math.min(clipRight, rect.right);
        }
        if (clipsY) {
          clipTop = Math.max(clipTop, rect.top);
          clipBottom = Math.min(clipBottom, rect.bottom);
        }
      }

      if (
        naturalLeft >= clipLeft - 0.5 &&
        naturalLeft + width <= clipRight + 0.5 &&
        naturalTop >= clipTop - 0.5 &&
        naturalTop + height <= clipBottom + 0.5
      ) {
        return;
      }

      const cappedWidth = Math.min(width, window.innerWidth - margin * 2);
      const cappedHeight = Math.min(height, window.innerHeight - margin * 2);
      const left = Math.min(
        Math.max(naturalLeft, margin),
        Math.max(margin, window.innerWidth - margin - cappedWidth)
      );
      const top = Math.min(
        Math.max(naturalTop, margin),
        Math.max(margin, window.innerHeight - margin - cappedHeight)
      );

      popover.style.position = 'fixed';
      popover.style.left = `${Math.round(left)}px`;
      popover.style.top = `${Math.round(top)}px`;
      popover.style.right = 'auto';
      popover.style.bottom = 'auto';
      if (cappedWidth < width) {
        popover.style.width = `${cappedWidth}px`;
        // The CSS min-width would otherwise outrank the cap.
        popover.style.minWidth = `${cappedWidth}px`;
      }
      if (cappedHeight < height) popover.style.height = `${cappedHeight}px`;
    };

    // Coalesce resize, scroll, observer, and mutation bursts into one pass.
    // Deferring observer-triggered writes also keeps them outside the current
    // ResizeObserver delivery and avoids loop churn.
    let fitFrame: number | null = null;
    const scheduleFit = () => {
      if (fitFrame !== null) return;
      fitFrame = window.requestAnimationFrame(() => {
        fitFrame = null;
        fit();
      });
    };
    const handleScroll = (event: Event) => {
      const target = event.target;
      // Ignore scrolling inside the picker itself. Only a scrolling ancestor
      // of the anchor can move its natural placement.
      if (
        target === window ||
        target === document ||
        (target instanceof Element && target.contains(anchor))
      ) {
        scheduleFit();
      }
    };

    // The first pass is synchronous so the picker is corrected before paint.
    fit();
    window.addEventListener('resize', scheduleFit);
    // Scroll events do not bubble, so capture them at the window to follow
    // anchors inside Settings and any other scrolling pane.
    window.addEventListener('scroll', handleScroll, true);
    // Split-grid changes move the trigger by resizing one of its ancestors.
    // The anchor and clipping boxes are the geometry that can affect fitting.
    const resizeObserver = new ResizeObserver(scheduleFit);
    const observedNodes = new Set<HTMLElement>([
      anchor,
      ...clippingAncestors.map(({ node }) => node),
    ]);
    const splitGrid = anchor.closest('.thread-panes');
    if (splitGrid instanceof HTMLElement) observedNodes.add(splitGrid);
    for (const node of observedNodes) resizeObserver.observe(node);
    const mutationObserver = splitGrid ? new MutationObserver(scheduleFit) : null;
    if (splitGrid && mutationObserver) {
      mutationObserver.observe(splitGrid, { attributes: true, childList: true });
    }
    return () => {
      window.removeEventListener('resize', scheduleFit);
      window.removeEventListener('scroll', handleScroll, true);
      resizeObserver.disconnect();
      mutationObserver?.disconnect();
      if (fitFrame !== null) window.cancelAnimationFrame(fitFrame);
    };
  }, [flipped, placement]);

  return (
    <div
      ref={popoverRef}
      className={`model-picker-popover${placement === 'below' ? ' below' : ''}${
        flipped ? ' flip-up' : ''
      }${className ? ` ${className}` : ''}`}
      onKeyDown={handlePopoverKeyDown}
    >
      <div className="model-provider-rail" role="tablist" aria-label="Model providers">
        {providers.map((provider) => {
          const Icon = provider.icon;
          const active = activeProviderId === provider.id;
          return (
            <button
              key={provider.id}
              type="button"
              role="tab"
              aria-selected={active}
              aria-label={provider.label}
              className={`provider-rail-button relative ${active ? 'active' : ''}`}
              onClick={() => {
                if (uncensoredActive) onSearchChange('');
                onActiveProviderChange(provider.id);
              }}
              title={provider.label}
            >
              <Icon size={provider.id === 'fx' ? 24 : 19} aria-hidden="true" />
              {markedProviderIds?.has(provider.id) && (
                <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[var(--accent)]" title={markTitle} />
              )}
            </button>
          );
        })}
      </div>
      <div className={`model-picker-panel${overlay ? ' has-cli-overlay' : ''}`}>
        {overlay}
        <div className="model-search">
          <Search size={16} aria-hidden="true" />
          <input
            autoFocus
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
          />
          {uncensoredCount > 0 && (
            <button
              type="button"
              className="model-uncensored-filter"
              title="18+ · Uses Durango credits with a per-turn limit"
              aria-pressed={uncensoredActive}
              onClick={() => {
                if (!uncensoredActive) onActiveProviderChange('fx');
                onSearchChange(uncensoredActive ? '' : 'Uncensored');
              }}
            >
              Uncensored <span>{uncensoredCount}</span>
            </button>
          )}
        </div>
        {hint && (
          <div className="model-picker-hint" role="note">
            {hint}
          </div>
        )}
        <div className="model-list" ref={listRef}>
          {showFxMissingBanner && (
            <div className="mx-1 mb-1.5 mt-1 flex items-center gap-3 rounded-lg border border-white/10 bg-white/[0.04] px-3 py-2.5">
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-[13px] font-medium text-[var(--text-primary,#e5e5e5)]">
                  {fxInstall.installing ? 'Installing fx…' : 'fx isn’t installed'}
                </span>
                <span className="text-xs leading-snug text-[var(--text-secondary,#a3a3a3)]">
                  {fxInstall.error
                    ? `Install failed: ${fxInstall.error}`
                    : 'Install it to run these models on your ChatGPT or Grok subscription, or on Durango credits.'}
                </span>
              </span>
              <button
                type="button"
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-white/90 px-2.5 py-1.5 text-xs font-medium text-neutral-900 transition hover:bg-white disabled:cursor-default disabled:opacity-60"
                disabled={fxInstall.installing}
                onClick={() => void installThenSelect()}
              >
                {fxInstall.installing ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                {fxInstall.installing ? 'Installing' : fxInstall.error ? 'Try again' : 'Install fx'}
              </button>
            </div>
          )}
          {showDurangoCreditsHint && durangoCreditsHint && (
            <DurangoCreditsModelPickerHint {...durangoCreditsHint} />
          )}
          {leadingRows}
          {visibleModels.map((model, index) => {
            const ProviderIcon =
              providers.find((provider) => provider.id === model.providerId)?.icon ?? Play;
            const selected = selectedModelId === model.id;
            const installable = isModelInstallable(model);
            const disabled = isModelDisabled(model);
            const described = describedModelsById.get(model.id);
            const showGroupHeader =
              crossProvider && (index === 0 || visibleModels[index - 1]?.providerId !== model.providerId);
            const shortcutLabel = crossProvider
              ? index < 9
                ? formatShortcut(String(index + 1))
                : undefined
              : formatPlatformShortcutBadge(model.shortcut);
            return (
              <div key={model.id}>
                {showGroupHeader && (
                  <div className="model-provider-group-header">
                    {model.providerId !== 'fx' ? model.providerLabel
                      : uncensoredActive ? '18+ · Durango credits · Per-turn spending limit' : 'Durango · fx'}
                  </div>
                )}
                <ModelPickerRow
                  model={model}
                  providerIcon={ProviderIcon}
                  selected={selected}
                  highlighted={index === highlightedIndex}
                  shortcutLabel={shortcutLabel}
                  showProviderBadge={crossProvider}
                  installable={installable}
                  disabled={disabled}
                  marked={Boolean(markedModelIds?.has(model.id))}
                  markTitle={markTitle}
                  valueRecommended={showDurangoCreditsHint && isDurangoValueModel(model)}
                  description={described?.description}
                  tooltipId={described?.tooltipId}
                  infoOpen={activeEntry?.model.id === model.id}
                  rowRef={(node) => registerRowRef(model.id, node, selected)}
                  infoButtonRef={
                    described
                      ? (node) => registerInfoButtonRef(model.id, node)
                      : undefined
                  }
                  onHighlight={() => {
                    if (highlightedIndex !== index) setHighlightedIndex(index);
                  }}
                  onSelect={() => selectModelRow(model)}
                  onTooltipAction={handleTooltipAction}
                />
              </div>
            );
          })}
          {visibleModels.length === 0 && !leadingRows && <div className="model-empty">No models</div>}
        </div>
      </div>
      {activeEntry && (
        <ModelInfoTooltip
          modelId={activeEntry.model.id}
          label={activeEntry.model.label}
          description={activeEntry.description}
          tooltipId={activeEntry.tooltipId}
          rowIndex={activeEntry.rowIndex}
          getAnchorElement={getActiveAnchorElement}
          listContainerRef={listRef}
          popoverRef={popoverRef}
          onDismiss={dismissTooltip}
          onMouseEnter={cancelHoverLeaveTimer}
          onMouseLeave={() => scheduleHoverLeave(activeEntry.model.id)}
        />
      )}
    </div>
  );
};
