// Speculative multi-step desktop pipeline engine for `computer_batch`,
// desktop playbooks, and the Desktop Motor Cortex:
// - Pre-step conditional branch guards (`if_present`, `if_absent`, `if_text`, `if_not_text`, `if_window`)
// - Post-step inline `expect` assertions (`present`, `absent`, `text`, `text_gone`, `window_title`, `timeout_ms`)
// - Optional soft-skip steps (`optional: true`)
// - Instant abort/takeover checks between steps and strict read-only enforcement
//
// Pure Node ESM (zero Electron imports, zero bun-only APIs).

import { diffAxSnapshots, resolveSemanticTarget, splitQueryClauses } from './ax-tree.js';

export const DESKTOP_SPECULATIVE_MAX_ACTIONS = 25;
export const DESKTOP_SPECULATIVE_MAX_SLEEP_MS = 10_000;
export const DESKTOP_SPECULATIVE_MAX_EXPECT_TIMEOUT_MS = 10_000;
export const DESKTOP_SPECULATIVE_DEFAULT_EXPECT_TIMEOUT_MS = 2_500;
export const DESKTOP_SPECULATIVE_MAX_IMAGES = 4;

export const DESKTOP_SPECULATIVE_ALLOWED_ACTIONS = new Set([
  'app',
  'snapshot',
  'click',
  'double_click',
  'right_click',
  'type',
  'fill',
  'select',
  'press',
  'scroll',
  'drag',
  'menu',
  'select_file',
  'ocr',
  'locate',
  'wait_for',
  'sleep',
  'clipboard_get',
  'clipboard_set',
]);

export const DESKTOP_READ_ONLY_ACTIONS = new Set([
  'snapshot',
  'ocr',
  'locate',
  'wait_for',
  'sleep',
  'clipboard_get',
]);

export const DESKTOP_STATE_CHANGING_ACTIONS = new Set([
  'app',
  'click',
  'double_click',
  'right_click',
  'type',
  'fill',
  'select',
  'press',
  'scroll',
  'drag',
  'menu',
  'select_file',
  'clipboard_set',
]);

const CONTROL_KEYS = new Set([
  'if_present',
  'ifPresent',
  'if_absent',
  'ifAbsent',
  'if_text',
  'ifText',
  'if_not_text',
  'ifNotText',
  'if_window',
  'ifWindow',
  'optional',
  'expect',
]);

const NESTED_DISALLOWED_ACTIONS = new Set(['batch', 'repl', 'run', 'playbook']);

const normalizeActionName = (raw) =>
  String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^computer_/, '');

/**
 * Returns true if a desktop step is strictly read-only.
 */
export const isDesktopStepReadOnly = (action, _args = {}) => {
  const normalized = normalizeActionName(action);
  if (!normalized) return false;
  return DESKTOP_READ_ONLY_ACTIONS.has(normalized);
};

export const sleepWithSignal = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('Desktop batch cancelled.'));
      return;
    }
    const delay = Math.max(0, Math.round(Number(ms) || 0));
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, delay);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('Desktop batch cancelled.'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });

const applyAlias = (target, canonical, aliases, transform) => {
  if (target[canonical] !== undefined) return;
  for (const alias of aliases) {
    if (target[alias] !== undefined) {
      target[canonical] = transform ? transform(target[alias]) : target[alias];
      delete target[alias];
      return;
    }
  }
};

const normalizePresenceTarget = (raw) => {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? trimmed : null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of [
    'query',
    'role',
    'name',
    'title',
    'text',
    'value',
    'action',
    'source',
  ]) {
    if (typeof raw[key] === 'string' && raw[key].trim()) {
      out[key] = raw[key].trim();
    }
  }
  for (const boolKey of ['editable', 'enabled', 'focused', 'popup', 'offscreen']) {
    if (typeof raw[boolKey] === 'boolean') {
      out[boolKey] = raw[boolKey];
    }
  }
  if (Number.isInteger(raw.nth) && raw.nth >= 0) {
    out.nth = raw.nth;
  }
  return Object.keys(out).length > 0 ? out : null;
};

const normalizeWindowTarget = (raw) => {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? trimmed : null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.app === 'string' && raw.app.trim()) out.app = raw.app.trim();
  if (typeof raw.bundleId === 'string' && raw.bundleId.trim()) out.bundleId = raw.bundleId.trim();
  if (typeof raw.bundle_id === 'string' && raw.bundle_id.trim() && !out.bundleId) {
    out.bundleId = raw.bundle_id.trim();
  }
  if (typeof raw.title === 'string' && raw.title.trim()) out.title = raw.title.trim();
  if (Number.isInteger(raw.windowId) && raw.windowId > 0) out.windowId = raw.windowId;
  if (Number.isInteger(raw.window_id) && raw.window_id > 0 && !out.windowId) {
    out.windowId = raw.window_id;
  }
  return Object.keys(out).length > 0 ? out : null;
};

const normalizeExpectSpec = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const spec = {};
  const present = normalizePresenceTarget(raw.present);
  const absent = normalizePresenceTarget(raw.absent);
  const text = raw.text;
  const textGone = raw.text_gone ?? raw.textGone;
  const windowTitle = raw.window_title ?? raw.windowTitle;
  const timeoutRaw = raw.timeout_ms ?? raw.timeoutMs ?? raw.timeout;

  if (present) spec.present = present;
  if (absent) spec.absent = absent;
  if (typeof text === 'string' && text.trim()) spec.text = text.trim();
  if (typeof textGone === 'string' && textGone.trim()) spec.text_gone = textGone.trim();
  if (typeof windowTitle === 'string' && windowTitle.trim()) spec.window_title = windowTitle.trim();
  if (timeoutRaw !== undefined && timeoutRaw !== null) {
    const n = Math.round(Number(timeoutRaw));
    if (Number.isFinite(n) && n >= 0) {
      spec.timeout_ms = Math.min(DESKTOP_SPECULATIVE_MAX_EXPECT_TIMEOUT_MS, n);
    }
  }
  const hasAssertion = Boolean(
    spec.present || spec.absent || spec.text || spec.text_gone || spec.window_title
  );
  return hasAssertion ? spec : null;
};

const normalizeGuards = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const guards = {};
  const ifPresent = normalizePresenceTarget(raw.if_present ?? raw.ifPresent);
  const ifAbsent = normalizePresenceTarget(raw.if_absent ?? raw.ifAbsent);
  const ifText = raw.if_text ?? raw.ifText;
  const ifNotText = raw.if_not_text ?? raw.ifNotText;
  const ifWindow = normalizeWindowTarget(raw.if_window ?? raw.ifWindow);

  if (ifPresent) guards.if_present = ifPresent;
  if (ifAbsent) guards.if_absent = ifAbsent;
  if (typeof ifText === 'string' && ifText.trim()) guards.if_text = ifText.trim();
  if (typeof ifNotText === 'string' && ifNotText.trim()) guards.if_not_text = ifNotText.trim();
  if (ifWindow) guards.if_window = ifWindow;

  return Object.keys(guards).length > 0 ? guards : null;
};

const normalizeStepArgs = (action, args) => {
  if (action === 'app') {
    applyAlias(args, 'name', ['app']);
    applyAlias(args, 'app_action', ['subaction', 'appAction', 'action']);
    delete args.action;
    applyAlias(args, 'bundle_id', ['bundleId']);
    applyAlias(args, 'window_id', ['windowId']);
  } else if (action === 'sleep') {
    applyAlias(args, 'ms', ['duration', 'duration_ms', 'durationMs']);
  } else if (action === 'wait_for') {
    applyAlias(args, 'text_gone', ['textGone']);
    applyAlias(args, 'window_title', ['windowTitle']);
    applyAlias(args, 'timeout_ms', ['timeout', 'timeoutMs']);
  } else if (action === 'type') {
    if (args.text === undefined && typeof args.value === 'string') {
      args.text = args.value;
      delete args.value;
    }
  } else if (action === 'press') {
    if (args.key === undefined && typeof args.keys === 'string') {
      args.key = args.keys;
      delete args.keys;
    } else if (args.key === undefined && typeof args.text === 'string') {
      args.key = args.text;
      delete args.text;
    }
  } else if (action === 'select') {
    applyAlias(args, 'value', ['option', 'item']);
  } else if (action === 'select_file') {
    applyAlias(args, 'path', ['file', 'filePath', 'file_path']);
  } else if (action === 'menu') {
    applyAlias(args, 'path', ['items', 'menuPath', 'menu_path']);
  } else if (action === 'fill') {
    applyAlias(args, 'submit_ref', ['submitRef']);
    applyAlias(args, 'submit_query', ['submitQuery']);
  } else if (action === 'drag') {
    applyAlias(args, 'from_ref', ['fromRef']);
    applyAlias(args, 'from_query', ['fromQuery']);
    applyAlias(args, 'from_role', ['fromRole']);
    applyAlias(args, 'from_name', ['fromName']);
    applyAlias(args, 'from_x', ['fromX']);
    applyAlias(args, 'from_y', ['fromY']);
    applyAlias(args, 'to_ref', ['toRef']);
    applyAlias(args, 'to_query', ['toQuery']);
    applyAlias(args, 'to_role', ['toRole']);
    applyAlias(args, 'to_name', ['toName']);
    applyAlias(args, 'to_x', ['toX']);
    applyAlias(args, 'to_y', ['toY']);
  } else if (action === 'snapshot') {
    applyAlias(args, 'interactive_only', ['interactiveOnly']);
    applyAlias(args, 'visible_only', ['visibleOnly']);
    applyAlias(args, 'max_chars', ['maxChars']);
  } else if (action === 'locate') {
    applyAlias(args, 'description', ['target', 'query']);
  } else if (action === 'clipboard_set') {
    applyAlias(args, 'text', ['value', 'content']);
  }
  return args;
};

/**
 * Normalizes a raw desktop batch/playbook step into a clean, canonical shape:
 * `{ action, args, guards, optional, expect, if_present?, if_absent?, if_text?, if_not_text?, if_window? }`.
 * Strips any `computer_` prefix and rejects unknown or nested batch/run actions.
 */
export const normalizeDesktopStep = (rawStep, index = 0) => {
  if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
    throw new Error(`Desktop batch step ${index + 1} must be an object with an \`action\`.`);
  }

  const actionKey =
    rawStep.action !== undefined
      ? 'action'
      : rawStep.tool !== undefined
        ? 'tool'
        : 'name';
  const rawAction = rawStep[actionKey];
  if (typeof rawAction !== 'string' || !rawAction.trim()) {
    throw new Error(`Desktop batch step ${index + 1} needs a string \`action\`.`);
  }

  const action = normalizeActionName(rawAction);
  if (NESTED_DISALLOWED_ACTIONS.has(action)) {
    throw new Error(`Desktop batch step ${index + 1} cannot nest \`${rawAction}\` inside computer_batch.`);
  }
  if (!DESKTOP_SPECULATIVE_ALLOWED_ACTIONS.has(action)) {
    throw new Error(`Desktop batch step ${index + 1} has unknown action "${rawAction}".`);
  }

  const nested =
    rawStep.args && typeof rawStep.args === 'object' && !Array.isArray(rawStep.args)
      ? rawStep.args
      : rawStep.input && typeof rawStep.input === 'object' && !Array.isArray(rawStep.input)
        ? rawStep.input
        : {};

  const mergedControl = { ...nested, ...rawStep };
  const guards = normalizeGuards(mergedControl);
  const expect = normalizeExpectSpec(mergedControl.expect);
  const optional = mergedControl.optional === true;

  const args = {};
  for (const [key, value] of Object.entries(nested)) {
    if (CONTROL_KEYS.has(key)) continue;
    args[key] = value;
  }
  for (const [key, value] of Object.entries(rawStep)) {
    if (key === actionKey || key === 'args' || key === 'input' || CONTROL_KEYS.has(key)) continue;
    args[key] = value;
  }
  normalizeStepArgs(action, args);

  return {
    action,
    args,
    guards,
    optional,
    expect,
    ...(guards?.if_present !== undefined ? { if_present: guards.if_present } : {}),
    ...(guards?.if_absent !== undefined ? { if_absent: guards.if_absent } : {}),
    ...(guards?.if_text !== undefined ? { if_text: guards.if_text } : {}),
    ...(guards?.if_not_text !== undefined ? { if_not_text: guards.if_not_text } : {}),
    ...(guards?.if_window !== undefined ? { if_window: guards.if_window } : {}),
  };
};

export const hasDesktopGuards = (stepOrGuards) => {
  if (!stepOrGuards || typeof stepOrGuards !== 'object') return false;
  const g = stepOrGuards.guards !== undefined ? stepOrGuards.guards : normalizeGuards(stepOrGuards);
  return Boolean(g && Object.keys(g).length > 0);
};

export const hasDesktopExpect = (expectSpec) =>
  Boolean(expectSpec && typeof expectSpec === 'object' && Object.keys(expectSpec).length > 0);

/**
 * Case-insensitive substring match with `|` OR clauses.
 */
export const matchesDesktopText = (haystack, pattern) => {
  if (typeof pattern !== 'string' || !pattern.trim()) return true;
  const clauses = splitQueryClauses(pattern);
  if (clauses.length === 0) return true;
  const lower = String(haystack ?? '').toLowerCase();
  return clauses.some((clause) => lower.includes(clause.toLowerCase()));
};

const buildSnapshotHaystack = (snapshot) => {
  if (!snapshot) return '';
  if (typeof snapshot === 'string') return snapshot;
  const parts = [];
  if (typeof snapshot.text === 'string' && snapshot.text) parts.push(snapshot.text);
  if (typeof snapshot.header === 'string' && snapshot.header && !snapshot.text?.includes(snapshot.header)) {
    parts.push(snapshot.header);
  }
  if (snapshot.window?.app) parts.push(String(snapshot.window.app));
  if (snapshot.window?.title) parts.push(String(snapshot.window.title));
  if (Array.isArray(snapshot.items) && !snapshot.text) {
    for (const item of snapshot.items) {
      if (item?.label) parts.push(String(item.label));
      if (item?.value) parts.push(String(item.value));
    }
  }
  return parts.join('\n');
};

const matchesSingleWindow = (win, target) => {
  if (!win || typeof win !== 'object') return false;
  const app = String(win.app || win.appName || win.ownerName || '').trim();
  const bundleId = String(win.bundleId || '').trim();
  const title = String(win.title || win.name || '').trim();
  const combined = `${app} ${bundleId} ${title}`.trim();

  if (typeof target === 'string') {
    return matchesDesktopText(combined, target);
  }
  if (target && typeof target === 'object') {
    if (target.windowId !== undefined && Number(win.windowId ?? win.id) !== target.windowId) {
      return false;
    }
    if (target.app && !matchesDesktopText(app, target.app)) return false;
    if (target.bundleId && !matchesDesktopText(bundleId, target.bundleId)) return false;
    if (target.title && !matchesDesktopText(title, target.title)) return false;
    return true;
  }
  return false;
};

const matchesWindowContext = (target, snapshot, windows) => {
  if (Array.isArray(windows) && windows.length > 0) {
    const active = windows.filter(
      (w) => w && (w.focused === true || w.frontmost === true || w.isFrontmost === true || w.active === true)
    );
    const pool = active.length > 0 ? active : windows;
    return pool.some((w) => matchesSingleWindow(w, target));
  }
  const snapWin = snapshot?.window;
  const hasSnapWin = Boolean(
    snapWin && (snapWin.app || snapWin.title || snapWin.bundleId || snapWin.windowId)
  );
  if (hasSnapWin) {
    return matchesSingleWindow(snapWin, target);
  }
  return false;
};

const describeTarget = (target) => {
  if (typeof target === 'string') return JSON.stringify(target);
  try {
    return JSON.stringify(target);
  } catch {
    return String(target);
  }
};

/**
 * Evaluates pre-step conditional guards (`if_present`, `if_absent`, `if_text`,
 * `if_not_text`, `if_window`) against the current AX snapshot and optional window list.
 * Returns `{ shouldRun: boolean, skipReason?: string }`.
 */
export const evaluateDesktopGuards = (step, snapshot, { windows } = {}) => {
  const guards =
    step && typeof step === 'object'
      ? step.guards !== undefined
        ? step.guards
        : normalizeGuards(step)
      : null;

  if (!guards || Object.keys(guards).length === 0) {
    return { shouldRun: true };
  }

  if (guards.if_window !== undefined) {
    if (!matchesWindowContext(guards.if_window, snapshot, windows)) {
      return {
        shouldRun: false,
        skipReason: `if_window ${describeTarget(guards.if_window)} did not match active window`,
      };
    }
  }

  const haystack = buildSnapshotHaystack(snapshot);

  if (guards.if_text !== undefined) {
    if (!snapshot || !matchesDesktopText(haystack, guards.if_text)) {
      return {
        shouldRun: false,
        skipReason: `if_text ${JSON.stringify(guards.if_text)} not found in snapshot`,
      };
    }
  }

  if (guards.if_not_text !== undefined) {
    if (!snapshot) {
      return {
        shouldRun: false,
        skipReason: `if_not_text ${JSON.stringify(guards.if_not_text)} could not be verified (no snapshot available)`,
      };
    }
    if (matchesDesktopText(haystack, guards.if_not_text)) {
      return {
        shouldRun: false,
        skipReason: `if_not_text ${JSON.stringify(guards.if_not_text)} was present in snapshot`,
      };
    }
  }

  if (guards.if_present !== undefined) {
    const hits = snapshot
      ? resolveSemanticTarget(snapshot, guards.if_present, { includeUnreferenced: true })
      : [];
    if (hits.length === 0) {
      return {
        shouldRun: false,
        skipReason: `if_present ${describeTarget(guards.if_present)} not found in snapshot`,
      };
    }
  }

  if (guards.if_absent !== undefined) {
    if (!snapshot) {
      return {
        shouldRun: false,
        skipReason: `if_absent ${describeTarget(guards.if_absent)} could not be verified (no snapshot available)`,
      };
    }
    const hits = resolveSemanticTarget(snapshot, guards.if_absent, { includeUnreferenced: true });
    if (hits.length > 0) {
      return {
        shouldRun: false,
        skipReason: `if_absent ${describeTarget(guards.if_absent)} was present in snapshot`,
      };
    }
  }

  return { shouldRun: true };
};

const checkExpectOnce = (expectSpec, snapshot, windows) => {
  if (expectSpec.window_title !== undefined) {
    const activeWindows = Array.isArray(windows)
      ? windows.filter(
          (w) => w && (w.focused === true || w.active === true || w.frontmost === true || w.isFrontmost === true)
        )
      : [];
    let matched = false;
    if (activeWindows.length > 0) {
      matched = activeWindows.some(
        (w) =>
          matchesSingleWindow(w, { title: expectSpec.window_title }) ||
          matchesSingleWindow(w, expectSpec.window_title)
      );
    } else if (snapshot?.window) {
      matched = matchesDesktopText(
        `${snapshot.window.title || ''} ${snapshot.window.app || ''}`,
        expectSpec.window_title
      );
    } else if (Array.isArray(windows) && windows.length > 0) {
      matched = windows.some(
        (w) =>
          matchesSingleWindow(w, { title: expectSpec.window_title }) ||
          matchesSingleWindow(w, expectSpec.window_title)
      );
    }
    if (!matched) {
      const actualTitle = activeWindows[0]?.title || snapshot?.window?.title || windows?.[0]?.title || '';
      return {
        ok: false,
        reason: `expected window title to match ${JSON.stringify(expectSpec.window_title)}, got ${JSON.stringify(actualTitle)}`,
      };
    }
  }

  const haystack = buildSnapshotHaystack(snapshot);

  if (expectSpec.text !== undefined) {
    if (!snapshot || !matchesDesktopText(haystack, expectSpec.text)) {
      return {
        ok: false,
        reason: `expected desktop text to match ${JSON.stringify(expectSpec.text)}`,
      };
    }
  }

  if (expectSpec.text_gone !== undefined) {
    if (!snapshot) {
      return {
        ok: false,
        reason: `expected desktop text ${JSON.stringify(expectSpec.text_gone)} to disappear (no snapshot available)`,
      };
    }
    if (matchesDesktopText(haystack, expectSpec.text_gone)) {
      return {
        ok: false,
        reason: `expected desktop text ${JSON.stringify(expectSpec.text_gone)} to disappear`,
      };
    }
  }

  if (expectSpec.present !== undefined) {
    const hits = snapshot
      ? resolveSemanticTarget(snapshot, expectSpec.present, { includeUnreferenced: true })
      : [];
    if (hits.length === 0) {
      return {
        ok: false,
        reason: `expected element ${describeTarget(expectSpec.present)} to be present`,
      };
    }
  }

  if (expectSpec.absent !== undefined) {
    if (!snapshot) {
      return {
        ok: false,
        reason: `expected element ${describeTarget(expectSpec.absent)} to be absent (no snapshot available)`,
      };
    }
    const hits = resolveSemanticTarget(snapshot, expectSpec.absent, { includeUnreferenced: true });
    if (hits.length > 0) {
      return {
        ok: false,
        reason: `expected element ${describeTarget(expectSpec.absent)} to be absent`,
      };
    }
  }

  return { ok: true };
};

/**
 * Polls up to `expect.timeout_ms` (default 2500ms, clamped to 10s) for
 * `{ present?, absent?, text?, text_gone?, window_title? }`.
 * Returns `{ ok: boolean, reason?: string, snapshot? }`.
 */
export const evaluateDesktopExpect = async (
  expect,
  { getSnapshot, getWindows, signal, pollIntervalMs = 100 } = {}
) => {
  const spec = normalizeExpectSpec(expect);
  if (!spec) return { ok: true };

  const timeoutMs =
    spec.timeout_ms !== undefined
      ? Math.max(0, Math.min(DESKTOP_SPECULATIVE_MAX_EXPECT_TIMEOUT_MS, spec.timeout_ms))
      : DESKTOP_SPECULATIVE_DEFAULT_EXPECT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const interval = Math.max(25, Math.min(500, Math.round(Number(pollIntervalMs) || 100)));

  const needsSnapshot = Boolean(
    spec.present || spec.absent || spec.text || spec.text_gone || (spec.window_title && typeof getWindows !== 'function')
  );
  const needsWindows = Boolean(spec.window_title && typeof getWindows === 'function');

  let lastSnapshot = null;
  let lastReason = 'expect assertion did not pass';

  for (;;) {
    if (signal?.aborted) {
      return {
        ok: false,
        cancelled: true,
        code: signal.reason?.code || 'ABORTED',
        reason: signal.reason?.message || 'Desktop batch cancelled while checking expect assertion.',
        snapshot: lastSnapshot,
      };
    }

    let windows = null;
    let currentSnap = null;
    let snapshotFailed = false;
    if (needsSnapshot && typeof getSnapshot === 'function') {
      try {
        currentSnap = await getSnapshot({ signal });
        if (currentSnap) lastSnapshot = currentSnap;
      } catch (error) {
        snapshotFailed = true;
        lastReason = `snapshot inspection failed: ${error?.message ?? error}`;
      }
    }
    if (needsWindows) {
      try {
        windows = await getWindows({ signal });
      } catch {
        windows = null;
      }
    }

    if (!snapshotFailed) {
      const check = checkExpectOnce(spec, currentSnap, windows);
      if (check.ok) {
        return { ok: true, snapshot: currentSnap || lastSnapshot };
      }
      lastReason = check.reason || lastReason;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      await sleepWithSignal(Math.min(interval, remaining), signal);
    } catch {
      return {
        ok: false,
        cancelled: true,
        code: signal?.reason?.code || 'ABORTED',
        reason: signal?.reason?.message || 'Desktop batch cancelled while waiting for expect assertion.',
        snapshot: lastSnapshot,
      };
    }
  }

  return {
    ok: false,
    reason: lastReason,
    snapshot: lastSnapshot,
  };
};

const collectStepImages = (res, images) => {
  if (!res || typeof res !== 'object' || images.length >= DESKTOP_SPECULATIVE_MAX_IMAGES) return;
  if (Array.isArray(res.images)) {
    for (const img of res.images) {
      if (images.length >= DESKTOP_SPECULATIVE_MAX_IMAGES) break;
      if (img) images.push(img);
    }
  } else if (res.image) {
    images.push(res.image);
  }
};

/**
 * Executes 1..25 normalized desktop steps sequentially with:
 * - Takeover/abort `signal` checks between every step
 * - Strict `readOnly` enforcement via `isDesktopStepReadOnly`
 * - Pre-step guard evaluation (lazily fetching AX snapshot/windows only when needed)
 * - Soft-skip on `optional: true` failures (`skipped_optional`)
 * - Immediate halt on inline `expect` mismatch with recovery snapshot
 */
export const runDesktopBatch = async ({
  actions,
  executeStep,
  getSnapshot = null,
  getWindows = null,
  readOnly = false,
  signal = undefined,
  maxActions = DESKTOP_SPECULATIVE_MAX_ACTIONS,
  pollIntervalMs = 100,
} = {}) => {
  const startedAt = Date.now();
  const effectiveMax = Math.max(
    1,
    Math.min(100, Math.round(Number(maxActions) || DESKTOP_SPECULATIVE_MAX_ACTIONS))
  );

  if (!Array.isArray(actions) || actions.length === 0) {
    return {
      ok: false,
      failedIndex: 0,
      completed: 0,
      skipped: 0,
      results: [],
      text: 'computer_batch requires a non-empty `actions` array.',
      durationMs: Date.now() - startedAt,
    };
  }
  if (actions.length > effectiveMax) {
    return {
      ok: false,
      failedIndex: 0,
      completed: 0,
      skipped: 0,
      results: [],
      text: `computer_batch accepts at most ${effectiveMax} actions per call (got ${actions.length}).`,
      durationMs: Date.now() - startedAt,
    };
  }
  if (typeof executeStep !== 'function') {
    throw new Error('runDesktopBatch requires an `executeStep` handler.');
  }

  let normalizedSteps;
  try {
    normalizedSteps = actions.map((raw, idx) => normalizeDesktopStep(raw, idx));
  } catch (error) {
    return {
      ok: false,
      failedIndex: 0,
      reason: error?.message ?? String(error),
      completed: 0,
      skipped: 0,
      results: [],
      text: error?.message ?? String(error),
      durationMs: Date.now() - startedAt,
    };
  }

  const results = [];
  const stepLines = [];
  const images = [];
  let completed = 0;
  let skipped = 0;
  let currentSnapshot = null;
  let baselineSnapshot = null;
  let snapshotStale = true;
  let hadStateChange = false;
  let lastStepHadSnapshot = false;

  const fetchSnapshotSafe = async () => {
    if (typeof getSnapshot !== 'function') return currentSnapshot;
    try {
      const snap = await getSnapshot({ signal });
      if (snap) {
        if (!baselineSnapshot) baselineSnapshot = snap;
        currentSnapshot = snap;
        snapshotStale = false;
      }
      return currentSnapshot;
    } catch {
      return currentSnapshot;
    }
  };

  for (let i = 0; i < normalizedSteps.length; i += 1) {
    const step = normalizedSteps[i];

    if (signal?.aborted) {
      const reason = signal.reason?.message || 'Desktop batch cancelled.';
      const code = signal.reason?.code || 'ABORTED';
      results.push({ index: i, action: step.action, status: 'cancelled', reason });
      stepLines.push(`${i + 1}. ${step.action} CANCELLED: ${reason}`);
      const recoverySnapshot = await fetchSnapshotSafe();
      return {
        ok: false,
        failedIndex: i,
        reason,
        cancelled: true,
        code,
        completed,
        skipped,
        results,
        recoverySnapshot,
        ...(images.length > 0 ? { images } : {}),
        text: `Batch cancelled after ${completed}/${normalizedSteps.length} steps:\n\n${stepLines.join('\n')}`,
        durationMs: Date.now() - startedAt,
      };
    }

    // 1. Pre-step guards
    if (hasDesktopGuards(step)) {
      const guards = step.guards;
      const needsSnap = Boolean(
        guards.if_present || guards.if_absent || guards.if_text || guards.if_not_text || (guards.if_window && !getWindows)
      );
      let snapForGuard = currentSnapshot;
      if (needsSnap && (!snapForGuard || snapshotStale)) {
        snapForGuard = await fetchSnapshotSafe();
      }
      let windowsForGuard = null;
      if (guards.if_window && typeof getWindows === 'function') {
        try {
          windowsForGuard = await getWindows({ signal });
        } catch {
          windowsForGuard = null;
        }
      }
      const guardRes = evaluateDesktopGuards(step, snapshotStale ? null : snapForGuard, { windows: windowsForGuard });
      if (!guardRes.shouldRun) {
        skipped += 1;
        results.push({
          index: i,
          action: step.action,
          status: 'skipped',
          reason: guardRes.skipReason,
        });
        stepLines.push(`${i + 1}. ${step.action} SKIPPED: ${guardRes.skipReason}`);
        continue;
      }
    }

    // 2. Read-only enforcement
    if (readOnly && !isDesktopStepReadOnly(step.action, step.args)) {
      const reason = `computer_${step.action} is not allowed in read-only mode.`;
      results.push({ index: i, action: step.action, status: 'failed', reason });
      stepLines.push(`${i + 1}. ${step.action} FAILED: ${reason}`);
      return {
        ok: false,
        failedIndex: i,
        reason,
        readOnlyBlocked: true,
        completed,
        skipped,
        results,
        recoverySnapshot: currentSnapshot,
        ...(images.length > 0 ? { images } : {}),
        text: `Batch stopped after ${completed}/${normalizedSteps.length} steps:\n\n${stepLines.join('\n')}`,
        durationMs: Date.now() - startedAt,
      };
    }

    // 3. Execute step
    let res;
    if (step.action === 'sleep') {
      const ms = Math.max(
        0,
        Math.min(
          DESKTOP_SPECULATIVE_MAX_SLEEP_MS,
          Math.round(Number(step.args?.ms ?? 250) || 0)
        )
      );
      try {
        await sleepWithSignal(ms, signal);
        res = { ok: true, text: `waited ${ms}ms` };
      } catch (error) {
        res = {
          ok: false,
          cancelled: Boolean(signal?.aborted),
          code: signal?.reason?.code || error?.code || (signal?.aborted ? 'ABORTED' : undefined),
          error: error?.message ?? String(error),
          text: error?.message ?? String(error),
        };
      }
    } else {
      try {
        res = await executeStep(step, i);
      } catch (error) {
        res = {
          ok: false,
          cancelled: Boolean(signal?.aborted || error?.code === 'TAKEOVER_PAUSED' || error?.code === 'ABORTED'),
          code: signal?.reason?.code || error?.code,
          error: error?.message ?? String(error),
          text: error?.message ?? String(error),
        };
      }
    }

    collectStepImages(res, images);

    const stepFailed = res?.ok === false;
    if (stepFailed) {
      const reason = String(res?.error || res?.reason || res?.text || 'Step execution failed.');
      const isTakeoverOrAbort = Boolean(
        signal?.aborted ||
          res?.cancelled === true ||
          res?.code === 'TAKEOVER_PAUSED' ||
          res?.code === 'ABORTED' ||
          signal?.reason?.code === 'TAKEOVER_PAUSED'
      );
      if (step.optional === true && !isTakeoverOrAbort) {
        skipped += 1;
        results.push({
          index: i,
          action: step.action,
          status: 'skipped_optional',
          optional: true,
          reason,
        });
        stepLines.push(`${i + 1}. ${step.action} SKIPPED (optional): ${reason}`);
        continue;
      }

      const code = signal?.reason?.code || res?.code || (isTakeoverOrAbort ? 'ABORTED' : undefined);
      results.push({ index: i, action: step.action, status: isTakeoverOrAbort ? 'cancelled' : 'failed', reason });
      stepLines.push(`${i + 1}. ${step.action} ${isTakeoverOrAbort ? 'CANCELLED' : 'FAILED'}: ${reason}`);
      const recoverySnapshot = res?.snapshot || (hadStateChange ? await fetchSnapshotSafe() : currentSnapshot);
      const recoveryText = recoverySnapshot?.text ? `\n\nCurrent window state:\n${recoverySnapshot.text}` : '';
      return {
        ok: false,
        failedIndex: i,
        reason,
        ...(isTakeoverOrAbort ? { cancelled: true } : {}),
        ...(code ? { code } : {}),
        completed,
        skipped,
        results,
        recoverySnapshot,
        ...(images.length > 0 ? { images } : {}),
        text: `Batch ${isTakeoverOrAbort ? 'cancelled' : 'stopped'} after ${completed}/${normalizedSteps.length} steps:\n\n${stepLines.join('\n')}${recoveryText}`,
        durationMs: Date.now() - startedAt,
      };
    }

    // Track snapshot & state-change status
    if (res?.snapshot) {
      if (!baselineSnapshot) baselineSnapshot = res.snapshot;
      currentSnapshot = res.snapshot;
      snapshotStale = false;
      lastStepHadSnapshot = true;
    } else if (DESKTOP_STATE_CHANGING_ACTIONS.has(step.action)) {
      snapshotStale = true;
      lastStepHadSnapshot = false;
    } else {
      lastStepHadSnapshot = step.action === 'snapshot';
    }
    if (DESKTOP_STATE_CHANGING_ACTIONS.has(step.action)) {
      hadStateChange = true;
    }

    // 4. Inline `expect` assertion
    let expectNote = '';
    if (hasDesktopExpect(step.expect)) {
      const expectRes = await evaluateDesktopExpect(step.expect, {
        getSnapshot,
        getWindows,
        signal,
        pollIntervalMs,
      });
      if (expectRes.snapshot) {
        if (!baselineSnapshot) baselineSnapshot = expectRes.snapshot;
        currentSnapshot = expectRes.snapshot;
        snapshotStale = false;
      }
      if (!expectRes.ok) {
        const isExpectAbort = Boolean(
          expectRes.cancelled ||
            signal?.aborted ||
            expectRes.code === 'TAKEOVER_PAUSED' ||
            expectRes.code === 'ABORTED' ||
            signal?.reason?.code === 'TAKEOVER_PAUSED'
        );
        if (step.optional === true && !isExpectAbort) {
          skipped += 1;
          results.push({
            index: i,
            action: step.action,
            status: 'skipped_optional',
            optional: true,
            reason: `expect mismatch: ${expectRes.reason}`,
          });
          stepLines.push(`${i + 1}. ${step.action} SKIPPED (optional expect): ${expectRes.reason}`);
          continue;
        }
        const code = signal?.reason?.code || expectRes.code || (isExpectAbort ? 'ABORTED' : undefined);
        const mismatch = {
          stepIndex: i,
          action: step.action,
          expected: step.expect,
          reason: expectRes.reason,
        };
        const recoverySnapshot = expectRes.snapshot || (await fetchSnapshotSafe());
        results.push({
          index: i,
          action: step.action,
          status: isExpectAbort ? 'cancelled' : 'expect_failed',
          text: res?.text ?? 'ok',
          mismatch,
        });
        stepLines.push(`${i + 1}. ${step.action} ${isExpectAbort ? 'CANCELLED' : 'EXPECT FAILED'}: ${expectRes.reason}`);
        const recoveryText = recoverySnapshot?.text ? `\n\nCurrent window state:\n${recoverySnapshot.text}` : '';
        return {
          ok: false,
          failedIndex: i,
          mismatch,
          reason: expectRes.reason,
          ...(isExpectAbort ? { cancelled: true } : {}),
          ...(code ? { code } : {}),
          completed,
          skipped,
          results,
          recoverySnapshot,
          ...(images.length > 0 ? { images } : {}),
          text: `Batch ${isExpectAbort ? 'cancelled' : 'stopped on expect mismatch'} at step ${i + 1}/${normalizedSteps.length}:\n\n${stepLines.join('\n')}${recoveryText}`,
          durationMs: Date.now() - startedAt,
        };
      }
      expectNote = ' [expect ok]';
    }

    completed += 1;
    const stepText = `${res?.text ?? 'ok'}${expectNote}`;
    results.push({
      index: i,
      action: step.action,
      status: 'ok',
      text: stepText,
      ...(res?.data !== undefined ? { data: res.data } : {}),
    });
    stepLines.push(`${i + 1}. ${step.action}: ${stepText}`);
  }

  // Final snapshot or compact diff after state changes
  let finalSnapshot = currentSnapshot;
  if (hadStateChange && !lastStepHadSnapshot && typeof getSnapshot === 'function' && !signal?.aborted) {
    finalSnapshot = await fetchSnapshotSafe();
  }

  let diffText = '';
  if (finalSnapshot) {
    if (baselineSnapshot && baselineSnapshot !== finalSnapshot) {
      diffText = diffAxSnapshots(baselineSnapshot, finalSnapshot).text;
    } else if (finalSnapshot.text) {
      diffText = finalSnapshot.text;
    }
  }

  const total = normalizedSteps.length;
  const skippedSuffix = skipped > 0 ? ` (${skipped} skipped)` : '';
  const summaryParts = [
    `Batch completed ${completed}/${total} step${total === 1 ? '' : 's'}${skippedSuffix}:`,
    stepLines.join('\n'),
  ];
  if (diffText) {
    summaryParts.push(diffText);
  }

  return {
    ok: true,
    completed,
    skipped,
    results,
    snapshot: finalSnapshot,
    images,
    text: summaryParts.join('\n\n'),
    durationMs: Date.now() - startedAt,
  };
};
