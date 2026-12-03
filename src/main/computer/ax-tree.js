// Turns raw native helper accessibility (`ax`) nodes into a compact, readable
// outline with monotonically increasing `[ref=eN]` refs, stale-ref validation,
// and in-memory querying (`findNodes`) for `computer_repl`. Pure: no Electron.

import { isFiniteNumber, logicalRectToImageRect, normalizeBounds, rectCenter } from './coords.js';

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
};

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

export const coerceRegExp = (value) => {
  if (!isRegExpLike(value)) return null;
  if (value instanceof RegExp) return value;
  try {
    return new RegExp(String(value.source ?? ''), typeof value.flags === 'string' ? value.flags : '');
  } catch {
    return null;
  }
};

const RECOGNIZED_FIND_KEYS = Object.freeze([
  'role',
  'title',
  'value',
  'text',
  'editable',
  'enabled',
  'focused',
  'action',
]);

const isInteractiveNode = (node, shortRole) => {
  if (INTERACTIVE_ROLES.has(shortRole)) return true;
  if (node?.editable === true || node?.focused === true) return true;
  if (Array.isArray(node?.actions) && node.actions.length > 0) return true;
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
  maxChars = AX_SNAPSHOT_DEFAULT_MAX_CHARS,
  refStore = createAxRefStore(),
  notes = [],
} = {}) => {
  const normWindowBounds = normalizeBounds(windowBounds);
  const generation = refStore.beginGeneration();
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
      actions.length === 0 &&
      !editable &&
      node.focused !== true
    ) {
      continue;
    }

    if (interactiveOnly && !interactive) {
      continue;
    }

    const frame = normalizeBounds(node.frame);
    const logicalCenter = frame ? rectCenter(frame) : null;
    const imageBounds = frame && effectiveCaptureMeta ? logicalRectToImageRect(frame, effectiveCaptureMeta) : null;
    const path = Array.isArray(node.path) ? node.path.filter((idx) => Number.isInteger(idx) && idx >= 0) : [];

    const displayValue = shownValue && isPassword ? '••••••' : shownValue;

    const shouldAllocateRef =
      shortRole !== 'StaticText'
        ? path.length > 0 || frame !== null || interactive
        : actions.length > 0 || editable;

    let entry = null;
    const baseRecord = {
      pid,
      windowId,
      windowBounds: normWindowBounds,
      app: clean(app || ''),
      bundleId: clean(bundleId || ''),
      title: clean(title || ''),
      path,
      role: roleLabel,
      rawRole,
      subrole: node.subrole ? String(node.subrole) : undefined,
      isPassword,
      label: text || (shortRole === 'StaticText' ? displayValue : ''),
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
      entry = refStore.allocate(baseRecord);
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

    if (imageBounds) {
      parts.push(`[${imageBounds.x},${imageBounds.y} ${imageBounds.width}×${imageBounds.height}]`);
    } else if (frame && normWindowBounds) {
      const rx = Math.round(frame.x - normWindowBounds.x);
      const ry = Math.round(frame.y - normWindowBounds.y);
      parts.push(`[${rx},${ry} ${Math.round(frame.width)}×${Math.round(frame.height)}]`);
    }

    emittedLines.push(parts.join(' '));
    ancestors.push({ depth, label: shortRole === 'StaticText' ? '' : text || displayValue });
  }

  if (emittedLines.length === 0) {
    emittedLines.push('- (the window exposed no readable accessibility elements)');
  }

  const budget = clampAxMaxChars(maxChars);
  let used = headerLines.join('\n').length;
  let kept = 0;
  for (const line of emittedLines) {
    if (used + 1 + line.length > budget) break;
    used += 1 + line.length;
    kept += 1;
  }
  const truncatedLines = emittedLines.length - kept;
  const output = [...headerLines, ...emittedLines.slice(0, kept)];
  if (truncatedLines > 0) {
    output.push(
      `… ${truncatedLines} more lines (pass a larger maxChars, up to ${AX_SNAPSHOT_MAX_MAX_CHARS}, or interactiveOnly: true)`
    );
  }

  const snapshot = {
    generation,
    text: output.join('\n'),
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

  refStore.setLatestSnapshot(snapshot);
  return snapshot;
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
    const needle = matcher.trim().toLowerCase();
    if (!needle) return true;
    return text.toLowerCase().includes(needle);
  }
  return false;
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

  return pool.filter((item) => {
    if (query.role !== undefined) {
      if (!matchesMatcher(item.role, query.role) && !matchesMatcher(item.rawRole, query.role)) {
        return false;
      }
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
    if (query.action !== undefined) {
      const actions = Array.isArray(item.actions) ? item.actions : [];
      if (!actions.some((action) => matchesMatcher(action, query.action))) {
        return false;
      }
    }
    return true;
  });
};
