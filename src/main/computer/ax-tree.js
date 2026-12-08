// Turns raw native helper accessibility (`ax`) nodes into a compact, readable
// outline with monotonically increasing `[ref=eN]` refs, stale-ref validation,
// and in-memory querying (`findNodes`) for `computer_repl`. Pure: no Electron.

import {
  intersectBounds,
  isFiniteNumber,
  logicalRectToImageRect,
  normalizeBounds,
  pointInBounds,
  rectCenter,
} from './coords.js';

export const AX_SNAPSHOT_DEFAULT_MAX_CHARS = 20_000;
export const AX_SNAPSHOT_MIN_MAX_CHARS = 2_000;
export const AX_SNAPSHOT_MAX_MAX_CHARS = 60_000;

const NAME_MAX = 160;
const VALUE_MAX = 200;
const REF_PATTERN = /^e\d{1,9}$/;
const MAX_RETIRED_REFS = 10_000;

// Layout-only containers with no label, value, or actions are collapsed so
// their children move up a level.
const CONTAINER_ROLES = new Set([
  'Group',
  'Unknown',
  'ScrollArea',
  'SplitGroup',
  'LayoutArea',
  'LayoutItem',
  'Splitter',
  'Matte',
  'Grid',
  'Column',
  'Row',
  'Cell',
  'Toolbar',
  'TabGroup',
  'List',
  'Outline',
  'Table',
  'Browser',
  'WebArea',
  'Window',
  'Sheet',
  'Drawer',
  'GrowArea',
  'Ruler',
  'RulerMarker',
  'Application',
  'GenericContainer',
]);

const SKIPPED_ROLES = new Set(['ScrollBar', 'ValueIndicator', 'Handle', 'Ruler', 'RulerMarker']);

const TOGGLE_ROLES = new Set([
  'RadioButton',
  'CheckBox',
  'Switch',
  'Toggle',
  'Tab',
  'MenuItem',
  'DisclosureTriangle',
]);

const CHECK_ROLES = new Set(['CheckBox', 'Switch', 'Toggle', 'MenuItem']);

const EDITABLE_ROLES = new Set(['TextField', 'TextArea', 'ComboBox', 'SearchField', 'SecureTextField']);

const INTERACTIVE_ROLES = new Set([
  'Button',
  'Link',
  'TextField',
  'TextArea',
  'SearchField',
  'SecureTextField',
  'ComboBox',
  'PopUpButton',
  'MenuButton',
  'MenuItem',
  'CheckBox',
  'RadioButton',
  'Switch',
  'Toggle',
  'Tab',
  'Slider',
  'Incrementor',
  'DisclosureTriangle',
  'OutlineRow',
  'Row',
  'Cell',
  'ListItem',
  'ColorWell',
  'DateField',
  'SegmentedControl',
]);

const ROLE_LABELS = {
  StaticText: 'text',
  TextField: 'text-field',
  TextArea: 'text-area',
  SearchField: 'search-field',
  SecureTextField: 'password-field',
  PopUpButton: 'popup-button',
  CheckBox: 'checkbox',
  RadioButton: 'radio-button',
  MenuItem: 'menu-item',
  MenuButton: 'menu-button',
  ComboBox: 'combobox',
  TabGroup: 'tab-group',
  DisclosureTriangle: 'disclosure',
  OcrText: 'ocr-text',
};

// Actions that indicate genuine interactive affordance (unlike passive AXScrollToVisible
// or AXShowMenu which Chrome/Electron attach to every StaticText node).
const ACTIVE_AX_ACTIONS = new Set([
  'AXPress',
  'AXConfirm',
  'AXPick',
  'AXIncrement',
  'AXDecrement',
  'AXCancel',
]);

export const clampAxMaxChars = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return AX_SNAPSHOT_DEFAULT_MAX_CHARS;
  return Math.min(AX_SNAPSHOT_MAX_MAX_CHARS, Math.max(AX_SNAPSHOT_MIN_MAX_CHARS, Math.round(num)));
};

const clean = (value, max = NAME_MAX) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/** Strips macOS `AX` prefix (`AXButton` → `Button`) while leaving plain names intact. */
export const stripAxPrefix = (role) => {
  const raw = String(role ?? '').trim();
  if (!raw) return 'Unknown';
  return raw.startsWith('AX') && raw.length > 2 && raw[2] === raw[2].toUpperCase() ? raw.slice(2) : raw;
};

export const formatRoleLabel = (role) => {
  const normalized = stripAxPrefix(role);
  return (
    ROLE_LABELS[normalized] ??
    normalized.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
  );
};

const isPasswordNode = (node, shortRole) => {
  if (shortRole === 'SecureTextField') return true;
  if (node?.subrole) {
    const shortSubrole = stripAxPrefix(node.subrole);
    if (shortSubrole === 'SecureTextField') return true;
  }
  return false;
};

export const isRegExpLike = (value) => {
  if (!value || typeof value !== 'object') return false;
  if (value instanceof RegExp) return true;
  if (Object.prototype.toString.call(value) === '[object RegExp]') return true;
  if (value.__regex === true && typeof value.source === 'string') return true;
  return false;
};

const MAX_REGEX_SOURCE_LENGTH = 200;

const isUnsafeRegexSource = (source) => {
  if (typeof source !== 'string' || source.length > MAX_REGEX_SOURCE_LENGTH) return true;
  let inCharClass = false;
  let escaped = false;
  let prevWasQuantifier = false;
  let prevWasQuantifierLazy = false;
  const groupStack = [];

  const readQuantifier = (idx) => {
    const ch = source[idx];
    if (ch === '+' || ch === '*') return { len: 1, repeating: true };
    if (ch === '?') return { len: 1, repeating: false };
    if (ch === '{') {
      const m = /^\{\d+(?:,(\d*))?\}/.exec(source.slice(idx));
      if (m) {
        const repeating = m[0].includes(',') || Number(m[0].slice(1, -1)) > 1;
        return { len: m[0].length, repeating };
      }
    }
    return null;
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      prevWasQuantifier = false;
      prevWasQuantifierLazy = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      prevWasQuantifier = false;
      prevWasQuantifierLazy = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      prevWasQuantifier = false;
      prevWasQuantifierLazy = false;
      continue;
    }
    if (ch === '(') {
      groupStack.push({ hasQuantifier: false });
      prevWasQuantifier = false;
      prevWasQuantifierLazy = false;
      continue;
    }
    if (ch === ')') {
      const closed = groupStack.pop();
      const hadInnerQuantifier = Boolean(closed?.hasQuantifier);
      const q = readQuantifier(i + 1);
      if (q) {
        if (hadInnerQuantifier && q.repeating) return true;
        if (q.repeating && groupStack.length > 0) {
          groupStack[groupStack.length - 1].hasQuantifier = true;
        }
        i += q.len;
        prevWasQuantifier = true;
        prevWasQuantifierLazy = false;
        if (source[i + 1] === '?') {
          i += 1;
          prevWasQuantifierLazy = true;
        }
        if (readQuantifier(i + 1)) return true;
      } else {
        if (hadInnerQuantifier && groupStack.length > 0) {
          groupStack[groupStack.length - 1].hasQuantifier = true;
        }
        prevWasQuantifier = false;
        prevWasQuantifierLazy = false;
      }
      continue;
    }
    const q = readQuantifier(i);
    if (q) {
      if (prevWasQuantifier) {
        if (ch === '?' && !prevWasQuantifierLazy) {
          prevWasQuantifierLazy = true;
          continue;
        }
        return true;
      }
      if (q.repeating && groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasQuantifier = true;
      }
      i += q.len - 1;
      prevWasQuantifier = true;
      prevWasQuantifierLazy = false;
      continue;
    }
    prevWasQuantifier = false;
    prevWasQuantifierLazy = false;
  }
  return false;
};

export const coerceRegExp = (value) => {
  if (!isRegExpLike(value)) return null;
  const source = String(value.source ?? '');
  if (isUnsafeRegexSource(source)) return null;
  if (value instanceof RegExp) return value;
  try {
    return new RegExp(source, typeof value.flags === 'string' ? value.flags : '');
  } catch {
    return null;
  }
};

const RECOGNIZED_FIND_KEYS = Object.freeze([
  'query',
  'role',
  'name',
  'title',
  'value',
  'text',
  'editable',
  'enabled',
  'focused',
  'action',
  'popup',
  'source',
  'offscreen',
  'nth',
]);

const hasActiveAction = (actions) =>
  Array.isArray(actions) && actions.some((action) => ACTIVE_AX_ACTIONS.has(action));

const isInteractiveNode = (node, shortRole) => {
  if (shortRole === 'OcrText' || node?.source === 'ocr') return true;
  if (INTERACTIVE_ROLES.has(shortRole)) return true;
  if (node?.editable === true || node?.focused === true) return true;
  if (hasActiveAction(node?.actions)) return true;
  return false;
};

const isFrameOffscreen = (frame, windowBounds, { isPopup = false } = {}) => {
  if (!frame || !windowBounds || isPopup) return false;
  if (frame.width <= 0 || frame.height <= 0) return true;
  const overlap = intersectBounds(frame, windowBounds);
  if (!overlap || overlap.width < 2 || overlap.height < 2) return true;
  return false;
};

const nodeLabel = (node) => {
  const title = node?.title ? clean(node.title, NAME_MAX) : '';
  const description = node?.description ? clean(node.description, NAME_MAX) : '';
  if (title && description && title !== description) return { text: title, extra: description };
  return { text: title || description, extra: '' };
};

/**
 * Per-session store for monotonically increasing AX element refs (`e1`, `e2`, …).
 * Refs from older snapshots are retired and fail with a clear stale-ref error
 * instead of acting on the wrong control.
 */
export const createAxRefStore = () => {
  let seq = 0;
  let generation = 0;
  let activeRefs = new Map();
  const retiredRefs = new Set();
  let lastSnapshot = null;

  const beginGeneration = () => {
    for (const ref of activeRefs.keys()) {
      retiredRefs.add(ref);
    }
    if (retiredRefs.size > MAX_RETIRED_REFS) {
      const overflow = retiredRefs.size - MAX_RETIRED_REFS;
      let removed = 0;
      for (const ref of retiredRefs) {
        retiredRefs.delete(ref);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
    activeRefs = new Map();
    generation += 1;
    return generation;
  };

  const allocate = (entry) => {
    seq += 1;
    const ref = `e${seq}`;
    const fullEntry = { ...entry, ref, generation };
    activeRefs.set(ref, fullEntry);
    return fullEntry;
  };

  const preserve = (ref, entry) => {
    if (typeof ref !== 'string' || !REF_PATTERN.test(ref)) {
      return allocate(entry);
    }
    const num = Number(ref.slice(1));
    if (Number.isInteger(num) && num > seq) seq = num;
    retiredRefs.delete(ref);
    const fullEntry = { ...entry, ref, generation };
    activeRefs.set(ref, fullEntry);
    return fullEntry;
  };

  const get = (ref) => {
    if (typeof ref !== 'string') {
      return { ok: false, stale: false, error: 'Ref must be a string such as "e12".' };
    }
    const trimmed = ref.trim();
    if (!REF_PATTERN.test(trimmed)) {
      return { ok: false, stale: false, error: `"${trimmed}" is not a valid ref; use a ref from the latest snapshot (e.g. "e12").` };
    }
    const entry = activeRefs.get(trimmed);
    if (entry) return { ok: true, stale: false, entry };
    if (retiredRefs.has(trimmed)) {
      return {
        ok: false,
        stale: true,
        error: `Stale ref "${trimmed}": it belongs to an older snapshot. Take a new snapshot before acting on it.`,
      };
    }
    return {
      ok: false,
      stale: false,
      error: `Unknown ref "${trimmed}": not found in the current snapshot. Take a snapshot first.`,
    };
  };

  const resolve = (ref) => {
    const res = get(ref);
    if (!res.ok) {
      const error = new Error(res.error);
      error.code = res.stale ? 'STALE_REF' : 'UNKNOWN_REF';
      throw error;
    }
    return res.entry;
  };

  const setLatestSnapshot = (snapshot) => {
    lastSnapshot = snapshot;
  };

  const getLatestSnapshot = () => lastSnapshot;

  const listActive = () => [...activeRefs.values()];

  const clear = () => {
    for (const ref of activeRefs.keys()) retiredRefs.add(ref);
    activeRefs = new Map();
    lastSnapshot = null;
  };

  return {
    beginGeneration,
    allocate,
    preserve,
    get,
    resolve,
    setLatestSnapshot,
    getLatestSnapshot,
    listActive,
    clear,
    get generation() {
      return generation;
    },
    get size() {
      return activeRefs.size;
    },
  };
};

/**
 * Turns raw helper `ax` nodes into a compact accessibility outline with
 * `[ref=eN]` refs and stores the ref map in `refStore`.
 */
export const buildAxSnapshot = ({
  app = '',
  bundleId = '',
  pid = null,
  windowId = null,
  title = '',
  windowBounds = null,
  nodes = [],
  truncated = false,
  captureMeta = null,
  interactiveOnly = false,
  visibleOnly = false,
  maxChars = AX_SNAPSHOT_DEFAULT_MAX_CHARS,
  refStore = createAxRefStore(),
  ephemeral = false,
  carryForwardFrom = null,
  notes = [],
} = {}) => {
  const effectiveRefStore = ephemeral ? createAxRefStore() : refStore;
  const normWindowBounds = normalizeBounds(windowBounds);
  const canCarryForward =
    !ephemeral &&
    Boolean(carryForwardFrom) &&
    carryForwardFrom.window?.windowId === windowId &&
    carryForwardFrom.window?.pid === pid &&
    Array.isArray(carryForwardFrom.refs) &&
    carryForwardFrom.refs.length > 0;
  const carryPrevByKey = new Map();
  const carryConsumed = new Set();
  if (canCarryForward) {
    for (const prevRef of carryForwardFrom.refs) {
      if (!prevRef || typeof prevRef.ref !== 'string') continue;
      const key = itemDiffKey(prevRef);
      if (!carryPrevByKey.has(key)) carryPrevByKey.set(key, []);
      carryPrevByKey.get(key).push(prevRef);
    }
  }
  const generation = effectiveRefStore.beginGeneration();
  const effectiveCaptureMeta = captureMeta ?? null;

  const headerParts = [];
  if (windowId !== null && windowId !== undefined) headerParts.push(`Window #${windowId}`);
  headerParts.push(clean(app || 'Unknown app'));
  if (title) headerParts.push(JSON.stringify(clean(title)));
  let header = headerParts.join(' · ');
  if (bundleId) header += ` (${clean(bundleId)})`;
  if (normWindowBounds) {
    header += ` · ${Math.round(normWindowBounds.width)}×${Math.round(normWindowBounds.height)}`;
  }
  if (effectiveCaptureMeta?.imageWidth && effectiveCaptureMeta?.imageHeight) {
    header += ` (image ${Math.round(effectiveCaptureMeta.imageWidth)}×${Math.round(effectiveCaptureMeta.imageHeight)})`;
  }

  const headerLines = [header];
  if (truncated) {
    headerLines.push('(partial accessibility tree: app did not finish before deadline)');
  }
  for (const note of notes ?? []) {
    if (typeof note === 'string' && note.trim()) headerLines.push(note.trim());
  }

  const emittedLines = [];
  const emittedIsPopup = [];
  const refs = [];
  const allItems = [];
  const ancestors = [];
  let skipBelowDepth = Infinity;

  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!node || typeof node !== 'object') continue;
    const depth = isFiniteNumber(node.depth) ? node.depth : 0;
    if (depth > skipBelowDepth) continue;
    skipBelowDepth = Infinity;
    while (ancestors.length > 0 && ancestors[ancestors.length - 1].depth >= depth) {
      ancestors.pop();
    }

    const rawRole = String(node.role || 'Unknown');
    const shortRole = stripAxPrefix(rawRole);
    if (SKIPPED_ROLES.has(shortRole)) {
      skipBelowDepth = depth;
      continue;
    }

    const isPassword = isPasswordNode(node, shortRole);
    const roleLabel = isPassword ? 'password-field' : formatRoleLabel(shortRole);
    const { text, extra } = nodeLabel(node);
    const rawValue = node.value !== undefined && node.value !== null ? clean(node.value, VALUE_MAX) : '';
    const parentLabel = ancestors[ancestors.length - 1]?.label ?? '';

    const redundantText =
      shortRole === 'StaticText' && (rawValue || text) === parentLabel && parentLabel !== '';
    if (redundantText) continue;

    const toggleValue = TOGGLE_ROLES.has(shortRole) && (rawValue === '0' || rawValue === '1') ? rawValue : null;
    const shownValue = toggleValue === null ? rawValue : '';

    const actions = Array.isArray(node.actions)
      ? node.actions.filter((a) => typeof a === 'string' && a.trim())
      : [];
    const editable = node.editable === true || isPassword || EDITABLE_ROLES.has(shortRole);
    const interactive = isPassword || isInteractiveNode(node, shortRole);

    if (
      CONTAINER_ROLES.has(shortRole) &&
      !shownValue &&
      (!text || text === parentLabel) &&
      !hasActiveAction(actions) &&
      !editable &&
      node.focused !== true
    ) {
      continue;
    }

    if (interactiveOnly && !interactive) {
      continue;
    }

    const frame = normalizeBounds(node.frame);
    const isPopup = node.popup === true;
    const source = node.source === 'ocr' || shortRole === 'OcrText' ? 'ocr' : 'ax';
    const offscreen = isFrameOffscreen(frame, normWindowBounds, { isPopup });
    if (visibleOnly && offscreen) {
      continue;
    }
    const logicalCenter = frame ? rectCenter(frame) : null;
    const imageBounds =
      frame && effectiveCaptureMeta && !offscreen ? logicalRectToImageRect(frame, effectiveCaptureMeta) : null;
    const path = Array.isArray(node.path) ? node.path.filter((idx) => Number.isInteger(idx) && idx >= 0) : [];
    const handleId = Number.isInteger(node.handleId) && node.handleId > 0 ? node.handleId : null;

    const displayValue = shownValue && isPassword ? '••••••' : shownValue;

    const shouldAllocateRef =
      source === 'ocr'
        ? frame !== null
        : shortRole !== 'StaticText'
          ? path.length > 0 || handleId !== null || frame !== null || interactive
          : hasActiveAction(actions) || editable;

    let entry = null;
    const baseRecord = {
      pid,
      windowId,
      windowBounds: normWindowBounds,
      app: clean(app || ''),
      bundleId: clean(bundleId || ''),
      title: clean(title || ''),
      path,
      handleId,
      source,
      popup: isPopup,
      offscreen,
      role: roleLabel,
      rawRole,
      subrole: node.subrole ? String(node.subrole) : undefined,
      isPassword,
      label: text || (shortRole === 'StaticText' ? displayValue : ''),
      name: text || (shortRole === 'StaticText' ? displayValue : ''),
      titleText: node.title ? clean(node.title, NAME_MAX) : '',
      description: node.description ? clean(node.description, NAME_MAX) : '',
      value: displayValue,
      actions,
      editable,
      enabled: node.enabled !== false,
      focused: node.focused === true,
      selected: node.selected === true,
      checked: toggleValue === '1' && CHECK_ROLES.has(shortRole),
      frame,
      logicalCenter,
      imageBounds,
    };

    if (shouldAllocateRef) {
      let preservedRef = null;
      if (canCarryForward) {
        const key = itemDiffKey(baseRecord);
        const bucket = carryPrevByKey.get(key);
        if (bucket) {
          for (const candidate of bucket) {
            if (carryConsumed.has(candidate)) continue;
            carryConsumed.add(candidate);
            if (itemDiffSignature(candidate) === itemDiffSignature(baseRecord) && candidate.ref) {
              preservedRef = candidate.ref;
            }
            break;
          }
        }
      }
      entry =
        preservedRef && typeof effectiveRefStore.preserve === 'function'
          ? effectiveRefStore.preserve(preservedRef, baseRecord)
          : effectiveRefStore.allocate(baseRecord);
      refs.push(entry);
      allItems.push(entry);
    } else {
      allItems.push({ ...baseRecord, ref: null, generation });
    }

    const indent = '  '.repeat(ancestors.length);
    const parts = [`${indent}- ${roleLabel}`];
    if (shortRole === 'StaticText') {
      parts.push(JSON.stringify(displayValue || text));
    } else {
      if (text) parts.push(JSON.stringify(text));
      if (extra) parts.push(`(${JSON.stringify(extra)})`);
    }
    if (entry) parts.push(`[ref=${entry.ref}]`);
    if (shortRole !== 'StaticText' && displayValue && displayValue !== text) {
      parts.push(`[value=${JSON.stringify(displayValue)}]`);
    }
    if (node.enabled === false) parts.push('[disabled]');
    if (node.focused === true) parts.push('[focused]');
    if (node.selected === true) parts.push('[selected]');
    if (toggleValue === '1' && !node.selected && CHECK_ROLES.has(shortRole)) parts.push('[checked]');
    if (editable && !EDITABLE_ROLES.has(shortRole)) parts.push('[editable]');
    if (isPopup) parts.push('[popup]');
    if (source === 'ocr') parts.push('[ocr]');
    if (offscreen) parts.push('[offscreen]');

    if (!offscreen) {
      if (imageBounds) {
        parts.push(`[${imageBounds.x},${imageBounds.y} ${imageBounds.width}×${imageBounds.height}]`);
      } else if (frame && normWindowBounds) {
        const rx = Math.round(frame.x - normWindowBounds.x);
        const ry = Math.round(frame.y - normWindowBounds.y);
        parts.push(`[${rx},${ry} ${Math.round(frame.width)}×${Math.round(frame.height)}]`);
      }
    }

    const formattedLine = parts.join(' ');
    if (entry) entry.line = formattedLine;
    else allItems[allItems.length - 1].line = formattedLine;
    emittedLines.push(formattedLine);
    emittedIsPopup.push(isPopup);
    ancestors.push({ depth, label: shortRole === 'StaticText' ? '' : text || displayValue });
  }

  if (emittedLines.length === 0) {
    emittedLines.push('- (the window exposed no readable accessibility elements)');
    emittedIsPopup.push(false);
  }

  const budget = clampAxMaxChars(maxChars);
  let used = headerLines.join('\n').length;
  let kept = 0;
  for (const line of emittedLines) {
    if (used + 1 + line.length > budget) break;
    used += 1 + line.length;
    kept += 1;
  }

  let selectedLines;
  let truncatedLines = emittedLines.length - kept;
  const hasTruncatedPopup =
    truncatedLines > 0 && emittedIsPopup.slice(kept).some(Boolean);

  if (hasTruncatedPopup) {
    // Prioritize active popup/sheet/menu/dialog lines so foreground OS dialogs
    // are never silently truncated off the bottom of a large background window.
    const popupLines = [];
    const mainLines = [];
    for (let i = 0; i < emittedLines.length; i += 1) {
      if (emittedIsPopup[i]) popupLines.push(emittedLines[i]);
      else mainLines.push(emittedLines[i]);
    }
    selectedLines = [];
    let remUsed = headerLines.join('\n').length;
    let allPopupsFit = true;
    for (const line of popupLines) {
      if (remUsed + 1 + line.length > budget) {
        allPopupsFit = false;
        break;
      }
      remUsed += 1 + line.length;
      selectedLines.push(line);
    }
    if (allPopupsFit) {
      for (const line of mainLines) {
        if (remUsed + 1 + line.length > budget) break;
        remUsed += 1 + line.length;
        selectedLines.push(line);
      }
    }
    truncatedLines = emittedLines.length - selectedLines.length;
  } else {
    selectedLines = emittedLines.slice(0, kept);
  }

  const output = [...headerLines, ...selectedLines];
  if (truncatedLines > 0) {
    output.push(
      `… ${truncatedLines} more lines (pass a larger maxChars, up to ${AX_SNAPSHOT_MAX_MAX_CHARS}, or interactiveOnly: true)`
    );
  }

  const snapshot = {
    generation,
    text: output.join('\n'),
    header: headerLines.join('\n'),
    lines: emittedLines,
    refs,
    items: allItems,
    refCount: refs.length,
    lineCount: emittedLines.length,
    truncatedLines,
    truncated: Boolean(truncated || truncatedLines > 0),
    window: {
      pid,
      windowId,
      app: clean(app || ''),
      bundleId: clean(bundleId || ''),
      title: clean(title || ''),
      bounds: normWindowBounds,
    },
    captureMeta: effectiveCaptureMeta,
  };

  if (!ephemeral) {
    effectiveRefStore.setLatestSnapshot(snapshot);
  }
  return snapshot;
};

/**
 * Splits a string query with `|` OR clauses into individual trimmed clauses.
 */
export const splitQueryClauses = (raw) => {
  if (typeof raw !== 'string') return [];
  return raw
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean);
};

const matchesMatcher = (candidate, matcher) => {
  if (matcher === undefined || matcher === null) return true;
  const text = String(candidate ?? '');
  const regex = coerceRegExp(matcher);
  if (regex) {
    regex.lastIndex = 0;
    return regex.test(text);
  }
  if (typeof matcher === 'string') {
    const clauses = splitQueryClauses(matcher);
    if (clauses.length === 0) return true;
    const lower = text.toLowerCase();
    return clauses.some((clause) => lower.includes(clause.toLowerCase()));
  }
  return false;
};

/**
 * Merges Apple Vision OCR items into an AX node list, deduplicating OCR text
 * boxes that already overlap a matching AX element.
 */
export const mergeOcrNodes = (axNodes = [], ocrItems = []) => {
  const existing = Array.isArray(axNodes) ? [...axNodes] : [];
  if (!Array.isArray(ocrItems) || ocrItems.length === 0) return existing;

  const existingFramed = existing
    .map((node) => ({
      frame: normalizeBounds(node?.frame),
      text: `${node?.title ?? ''} ${node?.description ?? ''} ${node?.value ?? ''}`
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase(),
    }))
    .filter((item) => item.frame && item.frame.width > 0 && item.frame.height > 0 && item.text.length > 0);

  for (const item of ocrItems) {
    const text = clean(item?.text ?? '', NAME_MAX);
    const frame = normalizeBounds(item?.frame);
    if (!text || !frame || frame.width < 2 || frame.height < 2) continue;
    const center = rectCenter(frame);
    const needle = text.toLowerCase();
    const duplicated =
      center &&
      existingFramed.some((ex) => {
        if (!pointInBounds(center, ex.frame)) return false;
        if (ex.frame.width > frame.width * 6 && ex.frame.height > frame.height * 6 && ex.text !== needle) {
          return false;
        }
        return ex.text.includes(needle) || needle.includes(ex.text);
      });
    if (duplicated) continue;
    existing.push({
      depth: 1,
      role: 'OcrText',
      title: text,
      frame: [frame.x, frame.y, frame.width, frame.height],
      source: 'ocr',
      actions: [],
      path: [],
    });
  }
  return existing;
};

const stripDynamicRef = (line) => String(line ?? '').replace(/\s*\[ref=e\d+\]/g, '').trim();

const itemDiffKey = (item) =>
  `${item.role}|${item.popup ? 'P' : ''}|${item.label || item.titleText || item.description || ''}`;

const itemDiffSignature = (item) =>
  JSON.stringify([
    item.role,
    item.label,
    item.value,
    item.enabled,
    item.focused,
    item.selected,
    item.checked,
    item.offscreen,
    item.popup,
  ]);

/**
 * Produces a compact incremental diff between two snapshots of the same window.
 * Returns `{ isDiff: false, text }` (full snapshot) when the window changed
 * substantially (>60% churn) or windows differ.
 */
export const diffAxSnapshots = (prevSnapshot, nextSnapshot, { maxChars = AX_SNAPSHOT_DEFAULT_MAX_CHARS } = {}) => {
  if (!nextSnapshot) return { isDiff: false, text: '', added: 0, removed: 0, changed: 0 };
  if (
    !prevSnapshot ||
    prevSnapshot.window?.windowId !== nextSnapshot.window?.windowId ||
    prevSnapshot.window?.pid !== nextSnapshot.window?.pid ||
    !Array.isArray(prevSnapshot.items) ||
    prevSnapshot.items.length === 0
  ) {
    return { isDiff: false, text: nextSnapshot.text, added: 0, removed: 0, changed: 0 };
  }

  const prevByKey = new Map();
  for (const item of prevSnapshot.items) {
    const key = itemDiffKey(item);
    if (!prevByKey.has(key)) prevByKey.set(key, []);
    prevByKey.get(key).push(item);
  }

  const addedLines = [];
  const changedLines = [];
  const consumed = new Set();

  for (const item of nextSnapshot.items) {
    const key = itemDiffKey(item);
    const bucket = prevByKey.get(key);
    let matchedPrev = null;
    if (bucket) {
      for (const candidate of bucket) {
        if (consumed.has(candidate)) continue;
        matchedPrev = candidate;
        consumed.add(candidate);
        break;
      }
    }
    if (!matchedPrev) {
      addedLines.push(`+ ${item.line || stripDynamicRef(item.label)}`);
    } else if (itemDiffSignature(matchedPrev) !== itemDiffSignature(item)) {
      changedLines.push(`~ ${item.line || stripDynamicRef(item.label)}`);
    }
  }

  const removedLines = [];
  for (const item of prevSnapshot.items) {
    if (!consumed.has(item)) {
      removedLines.push(`- ${stripDynamicRef(item.line || item.label)}`);
    }
  }

  const totalItems = Math.max(prevSnapshot.items.length, nextSnapshot.items.length, 1);
  const totalChurn = addedLines.length + removedLines.length + changedLines.length;
  if (totalChurn / totalItems > 0.6) {
    return {
      isDiff: false,
      text: nextSnapshot.text,
      added: addedLines.length,
      removed: removedLines.length,
      changed: changedLines.length,
    };
  }

  const summary = `${nextSnapshot.header || `Window #${nextSnapshot.window?.windowId ?? ''}`}\n(diff vs previous snapshot: +${addedLines.length} added, ~${changedLines.length} changed, -${removedLines.length} removed; ${nextSnapshot.refCount} active refs)`;
  if (totalChurn === 0) {
    return {
      isDiff: true,
      text: `${summary}\n(no accessibility changes)`,
      added: 0,
      removed: 0,
      changed: 0,
    };
  }

  const budget = clampAxMaxChars(maxChars);
  const allDiffLines = [...changedLines, ...addedLines, ...removedLines];
  let used = summary.length;
  const kept = [];
  for (const line of allDiffLines) {
    if (used + 1 + line.length > budget) break;
    used += 1 + line.length;
    kept.push(line);
  }
  const omitted = allDiffLines.length - kept.length;
  const out = [summary, ...kept];
  if (omitted > 0) {
    out.push(`… ${omitted} more diff lines`);
  }
  return {
    isDiff: true,
    text: out.join('\n'),
    added: addedLines.length,
    removed: removedLines.length,
    changed: changedLines.length,
  };
};

const scoreTextMatch = (candidate, matcher) => {
  if (!matcher) return 0;
  const text = String(candidate ?? '').trim();
  if (!text) return 0;
  const regex = coerceRegExp(matcher);
  if (regex) {
    regex.lastIndex = 0;
    return regex.test(text) ? 50 : 0;
  }
  if (typeof matcher !== 'string') return 0;
  const lower = text.toLowerCase();
  let best = 0;
  for (const clause of splitQueryClauses(matcher)) {
    const needle = clause.toLowerCase();
    if (!needle) continue;
    if (lower === needle) best = Math.max(best, 100);
    else if (lower.startsWith(needle)) best = Math.max(best, 65);
    else if (new RegExp(`\\b${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(text)) best = Math.max(best, 45);
    else if (lower.includes(needle)) best = Math.max(best, 20);
  }
  return best;
};

/**
 * Ranked semantic lookup for action tools (`click`, `type`, `select`, `fill`, `computer_batch`).
 * Supports string (with `|` OR clauses), RegExp, or `{ query?, role?, name?, title?, text?, value?, editable?, enabled?, focused?, action?, popup?, nth? }`.
 */
export const resolveSemanticTarget = (snapshot, query, { includeUnreferenced = false } = {}) => {
  const normalizedQuery =
    query && typeof query === 'object' && !Array.isArray(query) && !isRegExpLike(query)
      ? { ...query }
      : query;
  let nth = null;
  let filterQuery = normalizedQuery;
  if (normalizedQuery && typeof normalizedQuery === 'object' && !Array.isArray(normalizedQuery) && !isRegExpLike(normalizedQuery)) {
    if (Number.isInteger(normalizedQuery.nth) && normalizedQuery.nth >= 0) {
      nth = normalizedQuery.nth;
    }
    filterQuery = { ...normalizedQuery };
    delete filterQuery.nth;
    const hasFilter = RECOGNIZED_FIND_KEYS.some((k) => k !== 'nth' && filterQuery[k] !== undefined);
    if (!hasFilter) return [];
  }

  const hits = findNodes(snapshot, filterQuery, { includeUnreferenced });
  if (hits.length <= 1) {
    return nth !== null ? (hits[nth] ? [hits[nth]] : []) : hits;
  }

  const textNeedle =
    typeof filterQuery === 'string' || isRegExpLike(filterQuery)
      ? filterQuery
      : filterQuery?.name ?? filterQuery?.title ?? filterQuery?.query ?? filterQuery?.text ?? null;

  const scored = hits.map((item, idx) => {
    let score = 0;
    if (textNeedle) {
      score += Math.max(
        scoreTextMatch(item.label, textNeedle),
        scoreTextMatch(item.titleText, textNeedle),
        scoreTextMatch(item.description, textNeedle),
        scoreTextMatch(item.value, textNeedle) * 0.6
      );
    }
    if (item.popup) score += 30;
    if (!item.offscreen) score += 25;
    if (item.enabled !== false) score += 10;
    if (item.source !== 'ocr') score += 10;
    if (hasActiveAction(item.actions) || item.editable) score += 15;
    return { item, score, idx };
  });

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const ordered = scored.map((s) => s.item);
  if (nth !== null) return ordered[nth] ? [ordered[nth]] : [];
  return ordered;
};

/**
 * Searches a snapshot's accessibility items/refs.
 * Supports string/RegExp shorthand or `{ role?, title?, value?, text?, editable?, enabled?, focused?, action? }`.
 */
export const findNodes = (snapshot, query, { includeUnreferenced = false } = {}) => {
  if (!snapshot) return [];
  const pool = includeUnreferenced
    ? (Array.isArray(snapshot.items) ? snapshot.items : [])
    : (Array.isArray(snapshot.refs) ? snapshot.refs : []);
  if (query === undefined || query === null) return [...pool];

  if (typeof query === 'string' || isRegExpLike(query)) {
    if (pool.length === 0) return [];
    return pool.filter(
      (item) =>
        matchesMatcher(item.label, query) ||
        matchesMatcher(item.titleText, query) ||
        matchesMatcher(item.description, query) ||
        matchesMatcher(item.value, query) ||
        matchesMatcher(item.role, query)
    );
  }

  if (typeof query !== 'object' || Array.isArray(query)) {
    throw new Error('find query must be a string, RegExp, or filter object.');
  }

  const hasRecognizedField = RECOGNIZED_FIND_KEYS.some((key) => query[key] !== undefined);
  if (!hasRecognizedField) {
    throw new Error(
      `find query object has no recognized filter fields. Supported fields: ${RECOGNIZED_FIND_KEYS.join(', ')}.`
    );
  }
  if (pool.length === 0) return [];

  const matched = pool.filter((item) => {
    if (query.query !== undefined) {
      const ok =
        matchesMatcher(item.label, query.query) ||
        matchesMatcher(item.titleText, query.query) ||
        matchesMatcher(item.description, query.query) ||
        matchesMatcher(item.value, query.query) ||
        matchesMatcher(item.role, query.query);
      if (!ok) return false;
    }
    if (query.role !== undefined) {
      if (!matchesMatcher(item.role, query.role) && !matchesMatcher(item.rawRole, query.role)) {
        return false;
      }
    }
    if (query.name !== undefined) {
      const ok =
        matchesMatcher(item.label, query.name) ||
        matchesMatcher(item.titleText, query.name) ||
        matchesMatcher(item.description, query.name);
      if (!ok) return false;
    }
    if (query.title !== undefined) {
      const ok =
        matchesMatcher(item.label, query.title) ||
        matchesMatcher(item.titleText, query.title) ||
        matchesMatcher(item.description, query.title);
      if (!ok) return false;
    }
    if (query.value !== undefined && !matchesMatcher(item.value, query.value)) {
      return false;
    }
    if (query.text !== undefined) {
      const ok =
        matchesMatcher(item.label, query.text) ||
        matchesMatcher(item.titleText, query.text) ||
        matchesMatcher(item.description, query.text) ||
        matchesMatcher(item.value, query.text);
      if (!ok) return false;
    }
    if (typeof query.editable === 'boolean' && item.editable !== query.editable) {
      return false;
    }
    if (typeof query.enabled === 'boolean' && item.enabled !== query.enabled) {
      return false;
    }
    if (typeof query.focused === 'boolean' && item.focused !== query.focused) {
      return false;
    }
    if (typeof query.popup === 'boolean' && Boolean(item.popup) !== query.popup) {
      return false;
    }
    if (typeof query.offscreen === 'boolean' && Boolean(item.offscreen) !== query.offscreen) {
      return false;
    }
    if (query.source !== undefined && !matchesMatcher(item.source || 'ax', query.source)) {
      return false;
    }
    if (query.action !== undefined) {
      const actions = Array.isArray(item.actions) ? item.actions : [];
      if (!actions.some((action) => matchesMatcher(action, query.action))) {
        return false;
      }
    }
    return true;
  });
  if (Number.isInteger(query.nth) && query.nth >= 0) {
    return matched[query.nth] ? [matched[query.nth]] : [];
  }
  return matched;
};
