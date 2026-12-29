// Pure rules of the built-in browser (no Electron imports, so unit tests can
// load them under plain Node): which URLs a tab may open, and who may drive
// which tab.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalizePath } from '../workspace-boundary.js';

export const BROWSER_PARTITION = 'persist:durango-browser';
export const MAX_TABS_PER_OWNER = 6;
export const MAX_TABS_TOTAL = 20;
export const USER_OWNER = 'user';
// Real input from the person in a guest page counts as them driving it for
// this long, so an agent action does not land in the middle of their typing.
export const HUMAN_INPUT_GRACE_MS = 750;
// Agent tabs nobody has used for this long close by themselves, for when an
// agent forgets browser_close or its run dies while the thread still looks
// busy. Tabs the person opened, is driving, is looking at, or that hold a
// download question stay.
export const AGENT_TAB_IDLE_CLOSE_MS = 15 * 60_000;
// Minimum continuous idle + unviewed period before an agent tab may auto-close
// (both after its thread finishes and after the user stops viewing an idle tab).
export const AGENT_TAB_UNVIEWED_CLOSE_MS = 2 * 60_000;
// How long Chrome's debugger stays on a tab the user has not shared after an
// agent read it. Long enough for a few reads in a row, short enough that the
// debugging banner and request recording do not linger on a personal tab.
export const UNSHARED_TAB_DETACH_MS = 30_000;

const isInside = (child, parent) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

// Turns what someone typed in the URL bar (or an agent passed) into a URL:
// bare hosts get https://, localhost and IPs get http://.
export const normalizeBrowserUrl = (raw) => {
  const value = String(raw ?? '').trim();
  if (!value) return 'about:blank';
  // A scheme, unless what follows the colon is a port (localhost:3000).
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(value)) return value;
  if (value.startsWith('/')) return `file://${value}`;
  const local = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(value);
  return `${local ? 'http' : 'https'}://${value}`;
};

/**
 * Whether a tab may navigate to `url`.
 * - http(s) and about:blank always;
 * - file: only inside the owning thread's project directory;
 * - data: only for subframes (top-level data: URLs are a phishing vector);
 * - blob: only for subframes;
 * - everything else (javascript:, chrome:, devtools:, custom app schemes) never.
 * Returns { ok: true } or { ok: false, reason }.
 */
// `fullAccess`: the tab is driven in Full access (or by the user), where the
// agent can already read any file and run page JavaScript, so file: anywhere,
// top-level data: and javascript: are allowed too.
export const checkBrowserUrl = (url, { projectPath = null, topLevel = true, fullAccess = false } = {}) => {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return { ok: false, reason: `"${url}" is not a valid URL.` };
  }
  const scheme = parsed.protocol;
  if (scheme === 'http:' || scheme === 'https:') return { ok: true };
  if (scheme === 'about:') {
    return parsed.href === 'about:blank' || parsed.href === 'about:srcdoc'
      ? { ok: true }
      : { ok: false, reason: `${parsed.href} is not available in the built-in browser.` };
  }
  if (fullAccess && (scheme === 'data:' || scheme === 'blob:' || scheme === 'javascript:')) return { ok: true };
  if (scheme === 'file:') {
    if (fullAccess) {
      try {
        fileURLToPath(parsed);
        return { ok: true };
      } catch {
        return { ok: false, reason: `"${url}" is not a valid file URL.` };
      }
    }
    if (!projectPath) {
      return { ok: false, reason: 'file: URLs are only allowed inside the thread\'s project directory, and this tab has none.' };
    }
    let filePath;
    try {
      filePath = fileURLToPath(parsed);
    } catch {
      return { ok: false, reason: `"${url}" is not a valid file URL.` };
    }
    try {
      const canonicalFile = canonicalizePath(filePath);
      const canonicalProject = canonicalizePath(projectPath);
      return isInside(canonicalFile, canonicalProject)
        ? { ok: true }
        : { ok: false, reason: `file: URLs are only allowed inside the project directory (${projectPath}).` };
    } catch {
      return { ok: false, reason: `file: URLs are only allowed inside the project directory (${projectPath}).` };
    }
  }
  if (!topLevel && (scheme === 'data:' || scheme === 'blob:')) return { ok: true };
  if (scheme === 'data:') return { ok: false, reason: 'Top-level data: URLs are blocked in the built-in browser.' };
  return { ok: false, reason: `${scheme} URLs are blocked in the built-in browser.` };
};

// Permission requests a guest page may get without asking: writing (sanitized)
// text to the clipboard and going fullscreen inside its own view.
export const ALLOWED_BROWSER_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);
export const isBrowserPermissionAllowed = (permission) => ALLOWED_BROWSER_PERMISSIONS.has(permission);

// ---- Ownership -------------------------------------------------------------

/** Owner key of a caller: its thread, or `thread:agent` for a Claude Task subagent. */
export const ownerKeyFor = ({ threadId, agentId } = {}) =>
  agentId ? `${threadId}:${agentId}` : String(threadId ?? '');

/** Root of a thread's subagent chain, following `parents` (child -> parent). */
export const threadRoot = (threadId, parents) => {
  let current = threadId;
  const seen = new Set();
  while (parents.has(current) && !seen.has(current)) {
    seen.add(current);
    current = parents.get(current);
  }
  return current;
};

/** Threads in the same family (a driver thread and its spawned subagent threads). */
export const sameThreadFamily = (a, b, parents) =>
  Boolean(a) && Boolean(b) && (a === b || threadRoot(a, parents) === threadRoot(b, parents));

/**
 * Whether `caller` may use `tab`. `mutating` covers every action that changes
 * the page or the tab; reads are status and snapshots.
 * Returns { ok: true } or { ok: false, reason }.
 */
export const checkTabAccess = (tab, caller, { mutating, parents = new Map(), now = Date.now() } = {}) => {
  if (tab.backend === 'chrome' && tab.openedBy === 'user') {
    if (!tab.sharedByUser) {
      if (!mutating) return { ok: true };
      return {
        ok: false,
        reason: `Tab ${tab.id} belongs to the user in Chrome. Ask them to click "Let agent use this tab" in the Durango Chrome extension popup, or open your own tab with browser_open({ target: "chrome" }).`,
      };
    }
    if (!mutating) return { ok: true };
    if (tab.controller === 'user') {
      return { ok: false, reason: `The user is controlling tab ${tab.id}; wait or ask them.` };
    }
    return { ok: true };
  }
  if (tab.ownerKey === USER_OWNER) {
    return {
      ok: false,
      reason: `Tab ${tab.id} belongs to the user. Ask them to click "Let agent use" in the browser panel, or open your own tab with browser_open.`,
    };
  }
  if (!mutating) {
    return sameThreadFamily(tab.threadId, caller.threadId, parents)
      ? { ok: true }
      : { ok: false, reason: `Tab ${tab.id} belongs to another Durango Code thread.` };
  }
  if (tab.ownerKey !== ownerKeyFor(caller)) {
    return {
      ok: false,
      reason: sameThreadFamily(tab.threadId, caller.threadId, parents)
        ? `Tab ${tab.id} is driven by another agent of this thread. Open your own tab with browser_open {new_tab: true}.`
        : `Tab ${tab.id} belongs to another Durango Code thread.`,
    };
  }
  if (tab.controller === 'user') {
    return { ok: false, reason: `The user is controlling tab ${tab.id}; wait or ask them.` };
  }
  return { ok: true };
};

/**
 * Whether `caller` may close `tab` with `browser_close`.
 * Strictly reserved for agent-opened tabs (`openedBy === 'agent'`): refuses
 * closing user-opened personal tabs even when shared via "Let agent use".
 */
export const checkTabCloseAccess = (tab, caller, { parents = new Map(), now = Date.now() } = {}) => {
  if (tab.openedBy !== 'agent') {
    return {
      ok: false,
      reason:
        tab.backend === 'chrome'
          ? `Refusing to close user Chrome tab ${tab.id}. Only agent-opened tabs can be closed with browser_close; ask the user to click Revoke in the Durango Chrome extension popup instead.`
          : `Refusing to close user-opened tab ${tab.id}. Only agent-opened tabs can be closed with browser_close.`,
    };
  }
  return checkTabAccess(tab, caller, { mutating: true, parents, now });
};

/** Whether a new tab may be opened for `ownerKey` given the open tabs. */
export const checkTabLimits = (tabs, ownerKey, { place = 'The built-in browser' } = {}) => {
  const list = [...tabs];
  if (list.length >= MAX_TABS_TOTAL) {
    return {
      ok: false,
      full: true,
      reason: `${place} already has ${MAX_TABS_TOTAL} agent tabs open. Close one with browser_close first.`,
    };
  }
  if (ownerKey !== USER_OWNER && list.filter((tab) => tab.ownerKey === ownerKey).length >= MAX_TABS_PER_OWNER) {
    return { ok: false, reason: `You already have ${MAX_TABS_PER_OWNER} tabs open. Reuse one or close one with browser_close.` };
  }
  return { ok: true };
};

/**
 * The signed-in Chrome tab to close when the tab limit is reached, or null.
 * These tabs outlive their thread's turns on purpose (the user may be finishing
 * a login or a payment there), so only one that its finished thread left unused
 * for `idleMs` qualifies: background tabs first, then the longest unused.
 */
export const pickEvictableChromeTab = (tabs, { now = Date.now(), idleMs = AGENT_TAB_IDLE_CLOSE_MS } = {}) =>
  [...tabs]
    .filter(
      (tab) =>
        tab.openedBy === 'agent' &&
        tab.controller === 'agent' &&
        tab.finishedAt > 0 &&
        now - Math.max(tab.finishedAt, tab.lastUsedAt) >= idleMs &&
        !tab.agentBusy &&
        !tab.queuedMutatingCount &&
        !tab.dialog &&
        !tab.pendingDownload
    )
    .sort((a, b) => Number(Boolean(a.active)) - Number(Boolean(b.active)) || a.lastUsedAt - b.lastUsedAt)[0] ?? null;

/**
 * Decides whether an agent-opened built-in browser tab may auto-close right now
 * or when it should next be checked.
 *
 * Invariants:
 * - Tabs owned, opened, or controlled by the user never auto-close.
 * - A tab the user is actively viewing (`tab.visible`) never auto-closes.
 * - A tab with active work (downloads, wake holds, busy/queued agent actions,
 *   active human input, or an active corner preview) never auto-closes.
 * - Before auto-closing, a tab must be idle and not looked at for at least
 *   `unviewedCloseMs` (default 2 minutes); an unfinished thread's tab also
 *   waits `idleCloseMs` (default 15 minutes) since its last use.
 *
 * Returns:
 * - `{ action: 'exempt' }` — do not run a timer until tab state changes
 * - `{ action: 'defer', delayMs }` — re-evaluate after `delayMs`
 * - `{ action: 'close', closedAfterMs }` — safe to auto-close now
 */
export const getTabAutoCloseDecision = (
  tab,
  {
    now = Date.now(),
    idleCloseMs = AGENT_TAB_IDLE_CLOSE_MS,
    unviewedCloseMs = Math.min(idleCloseMs, AGENT_TAB_UNVIEWED_CLOSE_MS),
    previewSeenMs = 10_000,
  } = {}
) => {
  if (
    !tab ||
    tab.ownerKey === USER_OWNER ||
    tab.openedBy === 'user' ||
    tab.controller === 'user' ||
    tab.visible
  ) {
    return { action: 'exempt' };
  }

  const finishedAt = Number(tab.finishedAt) || 0;
  const isFinished = finishedAt > 0;
  const baseWindowMs = isFinished ? unviewedCloseMs : idleCloseMs;
  const lastUsedAt = Number(tab.lastUsedAt) || 0;
  const lastViewedAt = Number(tab.lastViewedAt) || 0;
  const previewedAt = Number(tab.previewedAt) || 0;
  const humanInputUntil = Number(tab.humanInputUntil) || 0;
  const activeDownloadCount =
    typeof tab.activeDownloads?.size === 'number'
      ? tab.activeDownloads.size
      : Number(tab.activeDownloads) || 0;

  const idleDeadline = isFinished
    ? Math.max(lastUsedAt, finishedAt) + unviewedCloseMs
    : lastUsedAt + idleCloseMs;
  const lastSeenAt = Math.max(lastViewedAt, previewedAt);
  const unviewedDeadline = lastSeenAt > 0 ? lastSeenAt + unviewedCloseMs : 0;
  const previewDeadline = previewedAt > 0 ? previewedAt + previewSeenMs : 0;
  const closeAt = Math.max(idleDeadline, unviewedDeadline, previewDeadline);

  const busy =
    Boolean(tab.pendingDownload) ||
    activeDownloadCount > 0 ||
    (Number(tab.awakeUses) || 0) > 0 ||
    (Number(tab.agentBusy) || 0) > 0 ||
    (Number(tab.queuedMutatingCount) || 0) > 0 ||
    humanInputUntil > now;

  if (busy) {
    const busyDeadline = Math.max(closeAt, now + baseWindowMs, humanInputUntil);
    return { action: 'defer', delayMs: Math.max(1, busyDeadline - now) };
  }

  if (previewedAt > 0 && now - previewedAt < previewSeenMs) {
    return { action: 'defer', delayMs: Math.max(1, closeAt - now) };
  }

  if (now < closeAt) {
    return { action: 'defer', delayMs: Math.max(1, closeAt - now) };
  }

  return { action: 'close', closedAfterMs: baseWindowMs };
};

// ---- Refs ------------------------------------------------------------------
// Snapshot refs (e1, e2, …) keep counting up across snapshots of a tab, so a
// ref from an older snapshot never silently resolves to a different element.

const REF_HISTORY_MAX = 500;

export const createRefState = () => ({
  generation: 0,
  next: 1,
  first: 1,
  map: new Map(),
  sessions: new Map(),
  shadowIds: new Map(),
  meta: new Map(),
  historyMeta: new Map(),
  byNode: new Map(),
  invalidated: null,
  navigatedBefore: 0,
  detachedBefore: 0,
});

const archiveRefMeta = (refs) => {
  if (!(refs?.meta instanceof Map) || refs.meta.size === 0) return;
  if (!(refs.historyMeta instanceof Map)) refs.historyMeta = new Map();
  for (const [ref, meta] of refs.meta.entries()) {
    if (!meta || typeof meta !== 'object') continue;
    const hasSession = Boolean(refs.sessions?.has(ref));
    refs.historyMeta.delete(ref);
    refs.historyMeta.set(ref, hasSession ? { ...meta, hasSession: true } : meta);
  }
  while (refs.historyMeta.size > REF_HISTORY_MAX) {
    const oldest = refs.historyMeta.keys().next().value;
    if (oldest === undefined) break;
    refs.historyMeta.delete(oldest);
  }
};

/** Starts a new snapshot generation; returns an allocator for its refs. */
export const beginRefGeneration = (refs, { preserveExisting = false } = {}) => {
  refs.generation += 1;
  const prevShadowSize = refs.shadowIds?.size ?? 0;
  const shouldPreserve = preserveExisting && !refs.invalidated && (refs.map.size > 0 || prevShadowSize > 0);
  const prevByNode = shouldPreserve ? (refs.byNode ?? new Map()) : null;
  archiveRefMeta(refs);
  if (!shouldPreserve) {
    refs.first = refs.next;
  }
  refs.map = new Map();
  refs.sessions = new Map();
  refs.shadowIds = new Map();
  refs.meta = new Map();
  refs.byNode = new Map();
  refs.invalidated = null;
  return (backendNodeId, sessionIdOrOpts = null) => {
    let sessionId = null;
    let shadowId;
    let meta = null;
    if (typeof sessionIdOrOpts === 'string') {
      sessionId = sessionIdOrOpts;
    } else if (sessionIdOrOpts && typeof sessionIdOrOpts === 'object') {
      sessionId = sessionIdOrOpts.sessionId ?? null;
      if (sessionIdOrOpts.shadowId !== undefined && sessionIdOrOpts.shadowId !== null) {
        shadowId = sessionIdOrOpts.shadowId;
      }
      if (
        sessionIdOrOpts.role ||
        sessionIdOrOpts.name ||
        sessionIdOrOpts.placeholder ||
        sessionIdOrOpts.value ||
        typeof sessionIdOrOpts.visibleBox === 'boolean' ||
        (Array.isArray(sessionIdOrOpts.options) && sessionIdOrOpts.options.length > 0)
      ) {
        const cleanedOptions = Array.isArray(sessionIdOrOpts.options)
          ? sessionIdOrOpts.options.map((v) => String(v ?? '').trim()).filter(Boolean).slice(0, 24)
          : [];
        meta = {
          role: String(sessionIdOrOpts.role ?? '').trim().toLowerCase(),
          name: String(sessionIdOrOpts.name ?? '').trim(),
          ...(sessionIdOrOpts.placeholder ? { placeholder: String(sessionIdOrOpts.placeholder).trim() } : {}),
          ...(sessionIdOrOpts.value ? { value: String(sessionIdOrOpts.value).trim() } : {}),
          ...(sessionIdOrOpts.disabled ? { disabled: true } : {}),
          ...(sessionIdOrOpts.checked ? { checked: sessionIdOrOpts.checked } : {}),
          ...(sessionIdOrOpts.masked ? { masked: true } : {}),
          ...(cleanedOptions.length > 0 ? { options: cleanedOptions } : {}),
          ...(typeof sessionIdOrOpts.visibleBox === 'boolean' ? { visibleBox: sessionIdOrOpts.visibleBox } : {}),
        };
      }
    }
    const nodeKey =
      shadowId !== undefined
        ? `shadow:${shadowId}`
        : `${sessionId || ''}:${backendNodeId}`;
    let ref;
    if (prevByNode && prevByNode.has(nodeKey)) {
      const existing = prevByNode.get(nodeKey);
      if (existing && !refs.map.has(existing) && !refs.shadowIds.has(existing)) {
        ref = existing;
      }
    }
    if (!ref) {
      ref = `e${refs.next}`;
      refs.next += 1;
    }
    if (backendNodeId !== undefined && backendNodeId !== null) {
      refs.map.set(ref, backendNodeId);
    }
    if (shadowId !== undefined) {
      refs.shadowIds.set(ref, shadowId);
    }
    if (meta) {
      refs.meta.set(ref, meta);
    }
    if (!refs.byNode.has(nodeKey)) refs.byNode.set(nodeKey, ref);
    if (sessionId) refs.sessions.set(ref, sessionId);
    return ref;
  };
};

export const invalidateRefs = (refs, reason) => {
  archiveRefMeta(refs);
  refs.map = new Map();
  refs.sessions = new Map();
  refs.shadowIds = new Map();
  refs.meta = new Map();
  refs.byNode = new Map();
  refs.first = refs.next;
  refs.invalidated = reason;
  if (reason === 'navigation') {
    refs.navigatedBefore = Math.max(refs.navigatedBefore ?? 0, refs.next);
  } else if (reason === 'detached') {
    refs.detachedBefore = Math.max(refs.detachedBefore ?? 0, refs.next);
  }
};

export const getRefMeta = (refs, ref) => {
  const value = String(ref ?? '').trim().replace(/^\[?ref=/, '').replace(/\]$/, '');
  return refs?.meta?.get(value) ?? null;
};

export const getLastKnownRefMeta = (refs, ref) => {
  const value = String(ref ?? '').trim().replace(/^\[?ref=/, '').replace(/\]$/, '');
  return refs?.meta?.get(value) ?? refs?.historyMeta?.get(value) ?? null;
};

export const formatLastKnownRefHint = (meta) => {
  if (!meta || typeof meta !== 'object') return { wasClause: '', recoveryHint: '' };
  const role = String(meta.role || '').trim();
  const name = String(meta.name || '').trim();
  if (!role && !name) return { wasClause: '', recoveryHint: '' };
  const desc = role && name ? `${role} ${JSON.stringify(name)}` : role || JSON.stringify(name);
  let targetObj = '';
  if (role && name) {
    targetObj = `{ role: ${JSON.stringify(role)}, name: ${JSON.stringify(name)} }`;
  } else if (name) {
    targetObj = `{ name: ${JSON.stringify(name)} }`;
  } else if (role) {
    targetObj = `{ role: ${JSON.stringify(role)} }`;
  }
  return {
    wasClause: ` (was ${desc})`,
    recoveryHint: targetObj
      ? `Use a semantic target like ${targetObj}, wait for async re-renders with waitFor({ textGone: ... }), or take a new browser_snapshot.`
      : 'Take a new browser_snapshot.',
  };
};

/** Resolves a ref to its backendDOMNodeId / shadowId (and optional OOPIF sessionId) or explains why it can't. */
export const resolveRef = (refs, ref) => {
  const value = String(ref ?? '').trim().replace(/^\[?ref=/, '').replace(/\]$/, '');
  const match = /^e(\d+)$/.exec(value);
  if (!match) return { ok: false, staleKind: 'invalid', reason: `"${ref}" is not a snapshot ref (refs look like e12).` };
  const hasBackend = refs.map.has(value);
  const hasShadow = Boolean(refs.shadowIds?.has(value));
  if (hasBackend || hasShadow) {
    const backendNodeId = hasBackend ? refs.map.get(value) : undefined;
    const sessionId = refs.sessions?.get(value);
    const shadowId = hasShadow ? refs.shadowIds.get(value) : undefined;
    return {
      ok: true,
      backendNodeId,
      ...(sessionId ? { sessionId } : {}),
      ...(shadowId !== undefined ? { shadowId } : {}),
    };
  }
  const number = Number(match[1]);
  if (refs.generation === 0) {
    return { ok: false, staleKind: 'no_snapshot', reason: 'Take a browser_snapshot first; refs come from the latest snapshot.' };
  }
  const lastKnownMeta = getLastKnownRefMeta(refs, value);
  const { wasClause, recoveryHint } = formatLastKnownRefHint(lastKnownMeta);
  if (refs.navigatedBefore > 0 && number < refs.navigatedBefore) {
    return {
      ok: false,
      staleKind: 'navigation',
      ...(lastKnownMeta ? { lastKnownMeta } : {}),
      reason: `Ref ${value}${wasClause} is stale: the page navigated since that snapshot. Take a new browser_snapshot and use its refs.`,
    };
  }
  if (refs.detachedBefore > 0 && number < refs.detachedBefore) {
    return {
      ok: false,
      staleKind: 'detached',
      ...(lastKnownMeta ? { lastKnownMeta } : {}),
      reason: `Ref ${value}${wasClause} is stale: the debugger detached since that snapshot. Take a new browser_snapshot and use its refs.`,
    };
  }
  if (number < refs.first || refs.invalidated) {
    const staleKind =
      refs.invalidated === 'navigation'
        ? 'navigation'
        : refs.invalidated === 'detached'
          ? 'detached'
          : 'older_snapshot';
    const why =
      staleKind === 'navigation'
        ? 'the page navigated since that snapshot'
        : staleKind === 'detached'
          ? 'the debugger detached since that snapshot'
          : 'it came from an older snapshot';
    const tail =
      staleKind === 'older_snapshot' && recoveryHint
        ? recoveryHint
        : 'Take a new browser_snapshot and use its refs.';
    return {
      ok: false,
      staleKind,
      ...(lastKnownMeta ? { lastKnownMeta } : {}),
      reason: `Ref ${value}${wasClause} is stale: ${why}. ${tail}`,
    };
  }
  return {
    ok: false,
    staleKind: 'not_in_latest',
    ...(lastKnownMeta ? { lastKnownMeta } : {}),
    reason: `Ref ${value}${wasClause} is not in the latest snapshot.${recoveryHint ? ` ${recoveryHint}` : ' Take a new browser_snapshot.'}`,
  };
};
