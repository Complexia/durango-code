// Sandboxed, persistent per-thread JS REPL (`computer_repl`) for native Computer Use.
// Runs agent scripts inside an isolated child worker process (`repl-worker.cjs`)
// with a hardened `node:vm` realm and narrow JSON-RPC over IPC. On timeout,
// AbortSignal, or user takeover, the worker is SIGKILLed immediately so
// post-await infinite loops can never hang Electron's main process, HUD, or
// takeover handling. Prioritizes background AX actions with safe fallback to
// tagged CGEvent physical input, live canonical Allowed-Apps verification, and
// out-of-worker `dsr_…` secret-ref resolution + scrub-before-truncate redaction.

import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildAxSnapshot,
  coerceRegExp,
  createAxRefStore,
  findNodes,
  isRegExpLike,
  stripAxPrefix,
} from './ax-tree.js';
import { isFiniteNumber, pointInBounds, rectCenter, resolveTargetPoint } from './coords.js';
import {
  DEFAULT_DESKTOP_CONTROL_SETTINGS,
  checkAppScope,
  checkToolPolicy,
  normalizeDesktopControlSettings,
} from './policy.js';
import replWorkerModule from './repl-worker.cjs';
import { hasSecretRef, redactSecrets, resolveSecretRefs } from '../secret-requests.js';

export const DEFAULT_REPL_TIMEOUT_MS = 30_000;
export const MIN_REPL_TIMEOUT_MS = 500;
export const MAX_REPL_TIMEOUT_MS = 120_000;
const MAX_LOGS_PER_CALL = 200;
const MAX_LOG_LINE_CHARS = 2_000;
const MAX_VALUE_CHARS = 12_000;
const DEFAULT_WAIT_TIMEOUT_MS = 10_000;
const DEFAULT_WAIT_INTERVAL_MS = 250;
const DEFAULT_SCROLL_AMOUNT = 300;
const MAX_SLEEP_MS = 120_000;
const DEFAULT_JPEG_QUALITY = 0.8;
const WORKER_READY_TIMEOUT_MS = 5_000;

const RECOGNIZED_WAIT_WINDOW_KEYS = Object.freeze(['windowTitle', 'app']);
const RECOGNIZED_WAIT_AX_KEYS = Object.freeze([
  'role',
  'title',
  'value',
  'text',
  'editable',
  'enabled',
  'focused',
  'action',
]);

const MODIFIER_ALIASES = {
  cmd: 'cmd',
  command: 'cmd',
  meta: 'cmd',
  super: 'cmd',
  cmdorctrl: 'cmd',
  commandorcontrol: 'cmd',
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  option: 'alt',
  opt: 'alt',
  shift: 'shift',
};

const KEY_ALIASES = {
  return: 'Enter',
  enter: 'Enter',
  esc: 'Escape',
  escape: 'Escape',
  tab: 'Tab',
  space: 'Space',
  spacebar: 'Space',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  up: 'ArrowUp',
  arrowup: 'ArrowUp',
  down: 'ArrowDown',
  arrowdown: 'ArrowDown',
  left: 'ArrowLeft',
  arrowleft: 'ArrowLeft',
  right: 'ArrowRight',
  arrowright: 'ArrowRight',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
};

/**
 * Parses chords such as `"Cmd+Shift+P"`, `"Enter"`, `"Alt+Space"`, or
 * `(key, { modifiers: ["cmd", "shift"] })` / `({ key, modifiers })` → `{ key, modifiers }`.
 */
export const parseKeyChord = (chord, extraModifiers = null) => {
  let chordStr = chord;
  let extra = extraModifiers;
  if (chord && typeof chord === 'object' && !Array.isArray(chord)) {
    chordStr = chord.key ?? chord.chord ?? '';
    if (extra === null || extra === undefined) {
      extra = chord.modifiers ?? null;
    }
  }
  const raw = String(chordStr ?? '').trim();
  if (!raw) throw new Error('Key chord must be a non-empty string (e.g. "Enter", "Cmd+Space").');
  const parts = raw === '+' ? ['+'] : raw.split(/\+(?!$)/).map((part) => part.trim());
  const rawKey = parts.pop();
  if (!rawKey) throw new Error(`Invalid key chord: "${raw}".`);
  const modifiers = [];
  const pushModifier = (token, sourceLabel) => {
    const cleaned = String(token ?? '').trim().toLowerCase();
    if (!cleaned) return;
    const mod = MODIFIER_ALIASES[cleaned];
    if (!mod) throw new Error(`Unknown modifier "${token}" in ${sourceLabel}.`);
    if (!modifiers.includes(mod)) modifiers.push(mod);
  };
  for (const part of parts) {
    pushModifier(part, `key chord "${raw}"`);
  }
  const extraList = Array.isArray(extra)
    ? extra
    : extra && typeof extra === 'object' && Array.isArray(extra.modifiers)
      ? extra.modifiers
      : null;
  if (extraList) {
    for (const part of extraList) {
      pushModifier(part, 'modifiers');
    }
  }
  const lower = rawKey.toLowerCase();
  let key = KEY_ALIASES[lower] ?? null;
  if (!key) {
    const fn = /^f([1-9]|1[0-9]|2[0-4])$/i.exec(rawKey);
    if (fn) key = `F${fn[1]}`;
    else if ([...rawKey].length === 1) key = rawKey.length === 1 && /^[a-z]$/i.test(rawKey) ? rawKey.toLowerCase() : rawKey;
    else throw new Error(`Unknown key "${rawKey}" in key chord "${raw}".`);
  }
  return { key, modifiers };
};

const clampTimeout = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_REPL_TIMEOUT_MS;
  return Math.min(MAX_REPL_TIMEOUT_MS, Math.max(MIN_REPL_TIMEOUT_MS, Math.round(num)));
};

const normalizeJpegQuality = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_JPEG_QUALITY;
  const scaled = num > 1 && num <= 100 ? num / 100 : num;
  return Math.min(1, Math.max(0.05, scaled));
};

const normalizeAppToken = (value) =>
  String(value ?? '')
    .trim()
    .replace(/\.app$/i, '')
    .toLowerCase();

const summarizeRef = (entry) => ({
  ref: entry.ref,
  role: entry.role,
  rawRole: entry.rawRole,
  subrole: entry.subrole,
  label: entry.label,
  titleText: entry.titleText,
  description: entry.description,
  value: entry.value,
  editable: entry.editable,
  enabled: entry.enabled,
  focused: entry.focused,
  selected: entry.selected,
  actions: [...(entry.actions ?? [])],
  frame: entry.frame ? { ...entry.frame } : null,
  logicalCenter: entry.logicalCenter ? { ...entry.logicalCenter } : null,
  imageBounds: entry.imageBounds ? { ...entry.imageBounds } : null,
});

const abortableSleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const duration = Math.min(MAX_SLEEP_MS, Math.max(0, Number(ms) || 0));
    if (signal?.aborted) {
      const err = new Error(signal.reason?.message || 'Cancelled.');
      err.code = signal.reason?.code || 'ABORTED';
      reject(err);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error(signal.reason?.message || 'Cancelled.');
      err.code = signal.reason?.code || 'ABORTED';
      reject(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, duration);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });

const readCapturedImage = async (captureResult, { removeAfterRead = false } = {}) => {
  const mimeType = captureResult?.mimeType || 'image/jpeg';
  if (typeof captureResult?.data === 'string' && captureResult.data) {
    return { data: captureResult.data, mimeType };
  }
  if (!captureResult?.path) {
    throw new Error('Capture returned neither image data nor a file path.');
  }
  const bytes = await fs.readFile(captureResult.path);
  if (removeAfterRead) {
    await fs.rm(captureResult.path, { force: true }).catch(() => {});
  }
  return { data: bytes.toString('base64'), mimeType };
};

const normalizeWindowList = (listing) => {
  const activePid = listing?.activePid ?? null;
  const list = Array.isArray(listing?.windows) ? listing.windows : [];
  return list.map((win) => ({
    windowId: win.windowId,
    pid: win.pid,
    app: win.app ?? win.appName ?? '',
    bundleId: win.bundleId ?? '',
    title: win.title ?? '',
    layer: win.layer ?? 0,
    onScreen: win.onScreen !== false,
    focused: win.focused === true || (activePid !== null && win.pid === activePid),
    active: activePid !== null && win.pid === activePid,
    displayId: win.displayId ?? null,
    bounds: win.bounds ? { ...win.bounds } : null,
  }));
};

const isOrdinaryWindow = (w) =>
  (w.layer ?? 0) === 0 && w.onScreen !== false && Boolean(w.bounds) && w.bounds.width > 50 && w.bounds.height > 50;

export const pickTargetWindow = (windows, activePid, { windowId, app, displayId } = {}) => {
  if (!Array.isArray(windows) || windows.length === 0) return null;
  const pool =
    displayId !== undefined && displayId !== null
      ? windows.filter((w) => w.displayId === displayId)
      : windows;
  if (pool.length === 0) return null;
  if (windowId !== undefined && windowId !== null) {
    return pool.find((w) => w.windowId === windowId) ?? null;
  }
  if (typeof app === 'string' && app.trim()) {
    const needle = app.trim().replace(/\.app$/i, '').toLowerCase();
    const exactMatches = pool.filter(
      (w) =>
        w.app.replace(/\.app$/i, '').toLowerCase() === needle ||
        w.bundleId.toLowerCase() === needle
    );
    if (exactMatches.length > 0) {
      return exactMatches.find(isOrdinaryWindow) ?? exactMatches[0];
    }
    const subMatches = pool.filter(
      (w) => w.app.toLowerCase().includes(needle) || w.bundleId.toLowerCase().includes(needle)
    );
    if (subMatches.length > 0) {
      return subMatches.find(isOrdinaryWindow) ?? subMatches[0];
    }
    return null;
  }
  const ordinary = pool.filter(isOrdinaryWindow);
  if (activePid !== null && activePid !== undefined) {
    const active = ordinary.find((w) => w.pid === activePid);
    if (active) return active;
  }
  return ordinary[0] ?? pool[0] ?? null;
};

const sameAppIdentity = (a, b) => {
  if (!a || !b) return false;
  if (a.bundleId && b.bundleId) {
    return a.bundleId.toLowerCase() === b.bundleId.toLowerCase();
  }
  if (Number.isInteger(a.pid) && Number.isInteger(b.pid) && a.pid === b.pid) return true;
  const nameA = normalizeAppToken(a.app || a.appName || a.name);
  const nameB = normalizeAppToken(b.app || b.appName || b.name);
  return Boolean(nameA && nameB && nameA === nameB);
};

// ---- Worker process resolution & spawning -----------------------------------

const resolvedWorkerPaths = new Map(); // cacheKey -> Promise<string>

const buildWorkerEnv = () => {
  const env = { NODE_NO_WARNINGS: '1' };
  if (process.versions?.electron) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  for (const key of ['LANG', 'LC_ALL', 'TZ']) {
    if (typeof process.env[key] === 'string' && process.env[key]) {
      env[key] = process.env[key];
    }
  }
  return env;
};

const resolveWorkerScriptPath = async (explicitWorkerSource = null) => {
  const sourceStr = typeof explicitWorkerSource === 'string' && explicitWorkerSource ? explicitWorkerSource : null;
  const cacheKey = sourceStr ? `src:${crypto.createHash('sha256').update(sourceStr).digest('hex').slice(0, 16)}` : 'default';
  if (resolvedWorkerPaths.has(cacheKey)) return resolvedWorkerPaths.get(cacheKey);
  const pending = (async () => {
    let userDataDir = null;
    let appPath = null;
    try {
      const electron = await import('electron');
      appPath = electron?.app?.getAppPath?.() ?? null;
      userDataDir = electron?.app?.getPath?.('userData') ?? null;
    } catch {
      // Plain Node environment
    }

    if (!sourceStr) {
      try {
        const sibling = path.join(path.dirname(fileURLToPath(import.meta.url)), 'repl-worker.cjs');
        if (existsSync(sibling)) return sibling;
      } catch {
        // ignore URL resolution edge cases in bundled builds
      }
      if (appPath) {
        const devCandidate = path.join(appPath, 'src', 'main', 'computer', 'repl-worker.cjs');
        if (existsSync(devCandidate)) return devCandidate;
      }
    }

    const baseDir = userDataDir || path.join(os.tmpdir(), 'durango-cua-worker');
    await fs.mkdir(baseDir, { recursive: true });
    const targetPath = path.join(baseDir, 'durango-cua-repl-worker.cjs');
    const source = sourceStr ?? replWorkerModule.getWorkerSource();
    let existing = null;
    try {
      existing = await fs.readFile(targetPath, 'utf8');
    } catch {
      // file does not exist yet
    }
    if (existing !== source) {
      await fs.writeFile(targetPath, source, { encoding: 'utf8', mode: 0o600 });
    }
    return targetPath;
  })().catch((err) => {
    resolvedWorkerPaths.delete(cacheKey);
    throw err;
  });
  resolvedWorkerPaths.set(cacheKey, pending);
  return pending;
};

const spawnDefaultReplWorker = async (workerSource = null) => {
  const workerPath = await resolveWorkerScriptPath(workerSource);
  const child = fork(workerPath, [], {
    execArgv: [],
    env: buildWorkerEnv(),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderrTail = '';
  child.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
  });

  await new Promise((resolve, reject) => {
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('message', onReadyMsg);
      child.off('error', onErr);
      child.off('exit', onExit);
      if (err) {
        try {
          if (child.exitCode === null) child.kill('SIGKILL');
        } catch {
          // ignore
        }
        reject(err);
      } else {
        resolve();
      }
    };
    const timer = setTimeout(() => {
      done(new Error('computer_repl worker did not start in time.'));
    }, WORKER_READY_TIMEOUT_MS);
    timer.unref?.();

    const onReadyMsg = (msg) => {
      if (msg && msg.type === 'ready') done(null);
    };
    const onErr = (error) => done(new Error(`Could not start computer_repl worker: ${error?.message ?? error}`));
    const onExit = (code, sig) =>
      done(
        new Error(
          `computer_repl worker exited during startup (code=${code ?? 'null'}, signal=${sig ?? 'null'})${stderrTail ? `: ${stderrTail.trim()}` : ''}`
        )
      );

    child.on('message', onReadyMsg);
    child.on('error', onErr);
    child.on('exit', onExit);
  });

  return {
    send(msg) {
      if (child.connected && child.exitCode === null) {
        child.send(msg);
      }
    },
    onMessage(handler) {
      child.on('message', handler);
      return () => child.off('message', handler);
    },
    onExit(handler) {
      child.on('exit', handler);
      return () => child.off('exit', handler);
    },
    kill(sig = 'SIGKILL') {
      try {
        if (child.exitCode === null) child.kill(sig);
      } catch {
        // ignore
      }
    },
    isAlive() {
      return child.exitCode === null && child.connected;
    },
  };
};

// ---- Main REPL Manager ------------------------------------------------------

/**
 * Creates a manager for per-thread persistent `computer_repl` sessions backed
 * by isolated child worker processes.
 */
export const createComputerReplManager = ({
  driver,
  takeover,
  getSettings = () => DEFAULT_DESKTOP_CONTROL_SETTINGS,
  screenshotsDirectory = null,
  workerSource = null,
  onActivity = null,
  createWorker = null,
} = {}) => {
  const sessions = new Map(); // threadId -> session

  const createSession = (threadId) => {
    const refStore = createAxRefStore();
    const session = {
      threadId,
      refStore,
      captureMeta: null,
      lastWindow: null,
      activeCalls: new Map(), // callId -> call
      runChain: Promise.resolve(),
      worker: null,
      workerListenersCleanup: null,
      sensitiveWindows: new Map(), // key ('window:<id>' | 'global') -> { markedAt, windowId, app }
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };

    const killWorker = () => {
      const cleanup = session.workerListenersCleanup;
      session.workerListenersCleanup = null;
      if (cleanup) {
        try {
          cleanup();
        } catch {
          // ignore
        }
      }
      const w = session.worker;
      session.worker = null;
      if (w) {
        try {
          w.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    };

    const latestRefsJson = () => {
      const snap = session.refStore.getLatestSnapshot();
      const refs = Array.isArray(snap?.refs) ? snap.refs.map(summarizeRef) : [];
      return JSON.stringify(refs);
    };

    const assertActive = (call) => {
      if (!call || !session.activeCalls.has(call.callId)) {
        const err = new Error('computer SDK can only be called during an active computer_repl invocation.');
        err.code = 'NO_ACTIVE_CALL';
        throw err;
      }
      takeover?.assertCanAct({ signal: call.signal });
      if (call.signal.aborted) {
        const err = new Error(call.signal.reason?.message || 'computer_repl call aborted.');
        err.code = call.signal.reason?.code || 'ABORTED';
        throw err;
      }
    };

    const assertMutating = (call) => {
      assertActive(call);
      const settings = normalizeDesktopControlSettings(getSettings());
      const policy = checkToolPolicy({
        toolName: 'computer_repl',
        isReadOnly: false,
        accessMode: call.accessMode,
        settings,
      });
      if (!policy.allowed) {
        const err = new Error(policy.reason);
        err.code = 'POLICY_DENIED';
        throw err;
      }
      return settings;
    };

    const throwScopeDenied = (reason) => {
      const err = new Error(reason);
      err.code = 'APP_SCOPE_DENIED';
      throw err;
    };

    const assertAllowedDescriptor = (descriptor, settings) => {
      if (settings.scopeMode !== 'allowed-apps') return;
      const check = checkAppScope(descriptor, settings);
      if (!check.allowed) throwScopeDenied(check.reason);
    };

    const fetchLiveWindows = async (call, opts = {}) => {
      const listing = await driver.windows({ ...opts, signal: call.signal });
      assertActive(call);
      return {
        activePid: listing?.activePid ?? null,
        windows: normalizeWindowList(listing),
      };
    };

    const verifyLiveRefScope = async (entry, settings, call) => {
      if (settings.scopeMode !== 'allowed-apps') return null;
      assertAllowedDescriptor({ app: entry.app, bundleId: entry.bundleId }, settings);
      const { windows } = await fetchLiveWindows(call);
      const liveMatch =
        entry.windowId !== null && entry.windowId !== undefined
          ? windows.find((w) => w.windowId === entry.windowId)
          : entry.pid !== null && entry.pid !== undefined
            ? windows.find((w) => w.pid === entry.pid)
            : null;
      if (!liveMatch) {
        throwScopeDenied(
          `Cannot verify target window for ${entry.ref} in Allowed apps mode (window no longer exists). Take a fresh computer.snapshot().`
        );
      }
      if (entry.pid !== null && entry.pid !== undefined && liveMatch.pid !== entry.pid) {
        throwScopeDenied(
          `Target window #${entry.windowId} now belongs to a different process (${liveMatch.app}). Take a fresh computer.snapshot().`
        );
      }
      assertAllowedDescriptor({ app: liveMatch.app, bundleId: liveMatch.bundleId }, settings);
      return liveMatch;
    };

    const verifyLivePointScope = async (point, settings, call) => {
      if (settings.scopeMode !== 'allowed-apps') return null;
      if (settings.allowedApps.length === 0) {
        assertAllowedDescriptor(null, settings);
      }
      const { windows } = await fetchLiveWindows(call);
      const covering = windows.find(
        (w) => w.onScreen !== false && (w.layer ?? 0) === 0 && w.bounds && pointInBounds(point, w.bounds)
      );
      if (!covering) {
        throwScopeDenied(
          `No allowed app window covers (${Math.round(point.x)}, ${Math.round(point.y)}) in Allowed apps mode (${settings.allowedApps.join(', ')}).`
        );
      }
      assertAllowedDescriptor({ app: covering.app, bundleId: covering.bundleId }, settings);
      return covering;
    };

    const verifyLiveActiveAppScope = async (settings, call) => {
      if (settings.scopeMode !== 'allowed-apps') return null;
      if (settings.allowedApps.length === 0) {
        assertAllowedDescriptor(null, settings);
      }
      const { activePid, windows } = await fetchLiveWindows(call);
      const activeWin =
        (activePid !== null ? windows.find((w) => w.pid === activePid) : null) ??
        pickTargetWindow(windows, activePid);
      if (!activeWin) {
        throwScopeDenied(
          `Cannot identify the frontmost app in Allowed apps mode (${settings.allowedApps.join(', ')}). Focus an allowed app first.`
        );
      }
      assertAllowedDescriptor({ app: activeWin.app, bundleId: activeWin.bundleId }, settings);
      return activeWin;
    };

    const withAllowedApps = (payload, settings) => {
      if (settings.scopeMode !== 'allowed-apps') return payload;
      return { ...payload, allowedApps: [...settings.allowedApps] };
    };

    const recordAction = (call, mode, summary) => {
      call.actionsPerformed.push({ mode, summary });
      takeover?.updateActivity({ mode, action: summary });
      onActivity?.({ threadId, mode, action: summary });
    };

    const resolveTarget = (target, { allowNull = false } = {}) => {
      if (target === undefined || target === null) {
        if (allowNull) return null;
        throw new Error('Provide an element ref (e.g. "e12") or coordinates { x, y }.');
      }
      if (typeof target === 'string') {
        const entry = session.refStore.resolve(target);
        return { kind: 'ref', entry };
      }
      if (typeof target === 'object') {
        if (typeof target.ref === 'string' && target.ref.trim()) {
          const entry = session.refStore.resolve(target.ref);
          return { kind: 'ref', entry };
        }
        if (isFiniteNumber(target.x) && isFiniteNumber(target.y)) {
          const pt = resolveTargetPoint(target, {
            captureMeta: session.captureMeta,
            windowBounds: session.lastWindow?.bounds ?? null,
            defaultCoordSpace: target.coordSpace ?? (session.captureMeta ? 'image' : 'logical'),
          });
          if (!pt) throw new Error('Could not resolve coordinates to screen points.');
          return { kind: 'point', x: pt.x, y: pt.y, coordSpace: pt.coordSpace };
        }
        if (target.logicalCenter && isFiniteNumber(target.logicalCenter.x) && isFiniteNumber(target.logicalCenter.y)) {
          return { kind: 'point', x: target.logicalCenter.x, y: target.logicalCenter.y, coordSpace: 'logical' };
        }
      }
      throw new Error('Target must be a snapshot ref ("e12") or { x, y } coordinates.');
    };

    const resolveSecretInput = (call, rawText) => {
      const text = String(rawText ?? '');
      if (!hasSecretRef(text)) return { text, usedSecret: false };
      const resolved = resolveSecretRefs(text, { threadId });
      if (!resolved.ok) {
        throw new Error(resolved.text);
      }
      for (const value of resolved.values) {
        if (!call.usedSecrets.includes(value)) call.usedSecrets.push(value);
      }
      return { text: resolved.value, usedSecret: resolved.used > 0 };
    };

    const markWindowSensitive = ({ windowId, app } = {}) => {
      const entry = { markedAt: Date.now(), windowId: windowId ?? null, app: app || '' };
      if (windowId !== null && windowId !== undefined) {
        session.sensitiveWindows.set(`window:${windowId}`, entry);
      } else {
        session.sensitiveWindows.set('global', entry);
      }
    };

    const checkSensitiveCapture = ({ windowId, displayId } = {}) => {
      if (session.sensitiveWindows.size === 0) return null;
      if (session.sensitiveWindows.has('global')) {
        return 'Screenshot suppressed: a secret ref was typed into a non-password or unknown field in this session, so an unmasked screenshot could expose the secret. Use an accessibility snapshot (`screenshot: false`) or reset the REPL after navigating away.';
      }
      if (windowId !== null && windowId !== undefined && session.sensitiveWindows.has(`window:${windowId}`)) {
        return `Screenshot suppressed for window #${windowId}: a secret ref was recently typed into a non-password field in this window, so an unmasked screenshot could expose the secret. Use an accessibility snapshot (\`screenshot: false\`) or reset the REPL after navigating away.`;
      }
      if ((windowId === null || windowId === undefined) && (displayId !== null && displayId !== undefined)) {
        return 'Full-display screenshot suppressed: a secret ref was recently typed into a non-password field in a window during this session, so an unmasked display capture could expose the secret. Use an accessibility snapshot (`screenshot: false`) or target a different window.';
      }
      if (windowId === null || windowId === undefined) {
        return 'Full-display screenshot suppressed: a secret ref was recently typed into a non-password field during this session, so an unmasked capture could expose the secret.';
      }
      return null;
    };

    const doCapture = async (call, opts = {}) => {
      assertActive(call);
      const hasWindowId = opts.windowId !== undefined && opts.windowId !== null;
      const hasDisplayId = opts.displayId !== undefined && opts.displayId !== null;
      if (hasWindowId && hasDisplayId) {
        throw new Error('Specify either `windowId` or `displayId` for capture, not both.');
      }

      const sensitiveWarning = checkSensitiveCapture({
        windowId: hasWindowId ? opts.windowId : null,
        displayId: hasDisplayId ? opts.displayId : null,
      });
      if (sensitiveWarning) {
        return {
          suppressed: true,
          warning: sensitiveWarning,
          width: 0,
          height: 0,
          logicalBounds: null,
          scale: 1,
          mimeType: null,
          captureMeta: null,
        };
      }

      const format = opts.format === 'png' ? 'png' : 'jpeg';
      const ext = format === 'png' ? 'png' : 'jpg';
      const dir = screenshotsDirectory || path.join(os.tmpdir(), 'durango-cua-captures');
      await fs.mkdir(dir, { recursive: true });
      const outPath = path.join(dir, `capture-${crypto.randomUUID()}.${ext}`);

      const captureArgs = {
        ...(hasWindowId ? { windowId: opts.windowId } : {}),
        ...(hasDisplayId ? { displayId: opts.displayId } : {}),
        ...(opts.region ? { region: opts.region } : {}),
        ...(opts.regionSpace === 'global' || opts.regionSpace === 'window' ? { regionSpace: opts.regionSpace } : {}),
        maxEdge: opts.maxEdge ?? 1600,
        format,
        ...(format === 'jpeg' ? { quality: normalizeJpegQuality(opts.quality) } : {}),
        out: outPath,
        signal: call.signal,
      };
      const res = await driver.capture(captureArgs);
      assertActive(call);
      const image = await readCapturedImage(res, { removeAfterRead: !screenshotsDirectory });
      const captureMeta = {
        imageWidth: res.imageWidth,
        imageHeight: res.imageHeight,
        logicalBounds: res.logicalBounds,
        scale: res.scale ?? 1,
        windowId: res.windowId ?? (hasWindowId ? opts.windowId : null),
        displayId: res.displayId ?? (hasDisplayId ? opts.displayId : null),
      };
      session.captureMeta = captureMeta;
      call.images.push({ data: image.data, mimeType: image.mimeType });
      return {
        suppressed: false,
        width: res.imageWidth,
        height: res.imageHeight,
        logicalBounds: res.logicalBounds ? { ...res.logicalBounds } : null,
        scale: res.scale ?? 1,
        mimeType: image.mimeType,
        path: screenshotsDirectory ? res.path ?? outPath : undefined,
        captureMeta,
      };
    };

    const ensureTargetAppFocused = async (entry, call) => {
      if (!entry || entry.pid === null || entry.pid === undefined || typeof driver.app !== 'function') {
        return false;
      }
      try {
        await driver.app({ action: 'focus', pid: entry.pid }, { signal: call.signal });
        assertActive(call);
        return true;
      } catch (err) {
        if (call.signal?.aborted) throw err;
        return false;
      }
    };

    const doClick = async (call, target, opts = {}) => {
      const settings = assertMutating(call);
      const resolved = resolveTarget(target);
      // Accept single-object calls like `computer.click({ ref: "e12", physical: true, double: true })`
      // while letting explicit 2nd-arg `opts` take precedence.
      const mergedOpts =
        target && typeof target === 'object'
          ? {
              ...(target.button !== undefined ? { button: target.button } : {}),
              ...(target.count !== undefined ? { count: target.count } : {}),
              ...(target.double !== undefined ? { double: target.double } : {}),
              ...(target.modifiers !== undefined ? { modifiers: target.modifiers } : {}),
              ...(target.physical !== undefined ? { physical: target.physical } : {}),
              ...(opts && typeof opts === 'object' ? opts : {}),
            }
          : opts && typeof opts === 'object'
            ? opts
            : {};
      const button = ['left', 'right', 'middle'].includes(mergedOpts.button) ? mergedOpts.button : 'left';
      const count = mergedOpts.count === 3 ? 3 : mergedOpts.count === 2 || mergedOpts.double === true ? 2 : 1;
      const modifiers = Array.isArray(mergedOpts.modifiers) ? mergedOpts.modifiers : [];
      const physical = mergedOpts.physical === true;

      if (resolved.kind === 'ref') {
        const entry = resolved.entry;
        await verifyLiveRefScope(entry, settings, call);

        const canAxPress =
          !physical &&
          button === 'left' &&
          count === 1 &&
          modifiers.length === 0 &&
          Array.isArray(entry.path) &&
          entry.path.length > 0 &&
          Array.isArray(entry.actions) &&
          entry.actions.includes('AXPress');

        if (canAxPress) {
          recordAction(call, 'background', `Press ${entry.role} "${entry.label || entry.ref}"`);
          const axRes = await driver.axAction(
            {
              pid: entry.pid,
              windowId: entry.windowId,
              windowBounds: entry.windowBounds,
              title: entry.title || undefined,
              path: entry.path,
              expectedRole: entry.rawRole,
              expectedTitle: entry.titleText || entry.label || undefined,
              action: 'AXPress',
            },
            { signal: call.signal }
          );
          assertActive(call);
          if (axRes?.ok) {
            return { ok: true, method: 'ax-action', ref: entry.ref, label: entry.label };
          }
          if (axRes?.stale === true) {
            const err = new Error(
              `Stale element ${entry.ref}: ${axRes.error || 'element changed or moved'}. Take a fresh computer.snapshot() before acting.`
            );
            err.code = 'STALE_REF';
            throw err;
          }
          if (axRes?.unsupported !== true && axRes?.fallbackRecommended !== true) {
            throw new Error(
              `AXPress failed for ${entry.ref}: ${axRes?.error || 'unknown error'}. Take a fresh computer.snapshot() before retrying.`
            );
          }
        }

        if (!entry.logicalCenter) {
          throw new Error(`Element ${entry.ref} has no screen frame for fallback click.`);
        }
        const label = entry.label ? `${entry.role} "${entry.label}"` : entry.ref;
        recordAction(call, 'screen', `${count === 2 ? 'Double-click' : button === 'right' ? 'Right-click' : 'Click'} ${label}`);
        if (count >= 2 || physical) {
          const focused = await ensureTargetAppFocused(entry, call);
          if (focused) await abortableSleep(40, call.signal);
        }
        await driver.input(
          withAllowedApps(
            {
              op: 'click',
              x: entry.logicalCenter.x,
              y: entry.logicalCenter.y,
              button,
              count,
              ...(modifiers.length ? { modifiers } : {}),
            },
            settings
          ),
          { signal: call.signal }
        );
        assertActive(call);
        return {
          ok: true,
          method: 'cgevent',
          ref: entry.ref,
          x: entry.logicalCenter.x,
          y: entry.logicalCenter.y,
          button,
          count,
        };
      }

      await verifyLivePointScope({ x: resolved.x, y: resolved.y }, settings, call);
      recordAction(
        call,
        'screen',
        `${count === 2 ? 'Double-click' : button === 'right' ? 'Right-click' : 'Click'} (${Math.round(resolved.x)}, ${Math.round(resolved.y)})`
      );
      await driver.input(
        withAllowedApps(
          {
            op: 'click',
            x: resolved.x,
            y: resolved.y,
            button,
            count,
            ...(modifiers.length ? { modifiers } : {}),
          },
          settings
        ),
        { signal: call.signal }
      );
      assertActive(call);
      return { ok: true, method: 'cgevent', x: resolved.x, y: resolved.y, button, count };
    };

    const doSnapshot = async (call, opts = {}) => {
      assertActive(call);
      const wantAx = opts?.ax !== false;
      const wantScreenshot = opts?.screenshot === true;
      const hasWindowId = opts?.windowId !== undefined && opts?.windowId !== null;
      const hasDisplayId = opts?.displayId !== undefined && opts?.displayId !== null;
      const hasApp = typeof opts?.app === 'string' && opts.app.trim().length > 0;

      if (hasWindowId && hasDisplayId) {
        throw new Error('Specify either `windowId` or `displayId` for snapshot, not both.');
      }

      if (hasDisplayId) {
        const displaysRes = await driver.displays({ signal: call.signal });
        assertActive(call);
        const displays = Array.isArray(displaysRes?.displays) ? displaysRes.displays : [];
        if (!displays.some((d) => d.id === opts.displayId)) {
          throw new Error(`Display #${opts.displayId} not found.`);
        }
      }

      let targetWindow = null;
      if (hasWindowId || hasApp) {
        const { activePid, windows } = await fetchLiveWindows(call, {
          app: hasApp ? opts.app : undefined,
        });
        targetWindow = pickTargetWindow(windows, activePid, {
          windowId: hasWindowId ? opts.windowId : undefined,
          app: hasApp ? opts.app : undefined,
        });
        if (!targetWindow) {
          if (hasWindowId) {
            throw new Error(`Window #${opts.windowId} not found.`);
          }
          throw new Error(`No visible window found for app "${opts.app.trim()}".`);
        }
        session.lastWindow = targetWindow;
      } else if (hasDisplayId) {
        if (wantAx) {
          const { activePid, windows } = await fetchLiveWindows(call);
          targetWindow = pickTargetWindow(windows, activePid, { displayId: opts.displayId });
          if (targetWindow) session.lastWindow = targetWindow;
        }
      } else {
        const { activePid, windows } = await fetchLiveWindows(call);
        targetWindow = pickTargetWindow(windows, activePid);
        if (targetWindow) session.lastWindow = targetWindow;
      }

      let shot = null;
      if (wantScreenshot) {
        const captureTarget = hasDisplayId
          ? { displayId: opts.displayId }
          : targetWindow
            ? { windowId: targetWindow.windowId }
            : {};
        shot = await doCapture(call, {
          ...captureTarget,
          region: opts?.region,
          regionSpace: opts?.regionSpace,
          maxEdge: opts?.maxEdge,
          format: opts?.format,
          quality: opts?.quality,
        });
      }

      const notes = [];
      if (shot?.suppressed && shot.warning) {
        notes.push(shot.warning);
      }

      if (!wantAx || !targetWindow) {
        const baseText = targetWindow
          ? `Window #${targetWindow.windowId} · ${targetWindow.app}${targetWindow.title ? ` · ${JSON.stringify(targetWindow.title)}` : ''}`
          : shot && !shot.suppressed
            ? `Display capture ${shot.width}×${shot.height}`
            : shot?.suppressed
              ? shot.warning
              : 'No matching window found.';
        const text = notes.length > 0 && baseText !== shot?.warning ? `${baseText}\n${notes.join('\n')}` : baseText;
        return {
          text,
          refs: [],
          window: targetWindow ? { ...targetWindow } : null,
          image:
            shot && !shot.suppressed
              ? { width: shot.width, height: shot.height, logicalBounds: shot.logicalBounds, mimeType: shot.mimeType }
              : null,
          ...(shot?.suppressed ? { screenshotSuppressed: true, warning: shot.warning } : {}),
        };
      }

      const axRes = await driver.ax({
        pid: targetWindow.pid,
        windowId: targetWindow.windowId,
        windowBounds: targetWindow.bounds,
        title: targetWindow.title || undefined,
        maxNodes: opts?.maxNodes,
        maxDepth: opts?.maxDepth,
        deadlineMs: opts?.deadlineMs,
        interactiveOnly: opts?.interactiveOnly === true,
        signal: call.signal,
      });
      assertActive(call);

      // Scrub secrets BEFORE buildAxSnapshot truncates values to VALUE_MAX / maxChars.
      const scrubbedNodes = redactSecrets(axRes.nodes, { alsoValues: call.usedSecrets });
      const scrubbedTitle = redactSecrets(axRes.title || targetWindow.title, { alsoValues: call.usedSecrets });

      const snap = buildAxSnapshot({
        app: axRes.app || targetWindow.app,
        bundleId: targetWindow.bundleId,
        pid: axRes.pid ?? targetWindow.pid,
        windowId: targetWindow.windowId,
        title: scrubbedTitle,
        windowBounds: axRes.windowBounds ?? targetWindow.bounds,
        nodes: scrubbedNodes,
        truncated: axRes.truncated === true,
        captureMeta:
          (shot && !shot.suppressed ? shot.captureMeta : null) ??
          (session.captureMeta?.windowId === targetWindow.windowId ? session.captureMeta : null),
        interactiveOnly: opts?.interactiveOnly === true,
        maxChars: opts?.maxChars,
        refStore: session.refStore,
        notes,
      });

      return {
        text: snap.text,
        refs: snap.refs.map(summarizeRef),
        window: { ...snap.window },
        truncated: snap.truncated,
        image:
          shot && !shot.suppressed
            ? { width: shot.width, height: shot.height, logicalBounds: shot.logicalBounds, mimeType: shot.mimeType }
            : null,
        ...(shot?.suppressed ? { screenshotSuppressed: true, warning: shot.warning } : {}),
      };
    };

    const dispatchRpc = async (call, method, args) => {
      assertActive(call);
      switch (method) {
        case 'state': {
          const opts = args[0] ?? {};
          const [displaysRes, live] = await Promise.all([
            driver.displays({ signal: call.signal }),
            fetchLiveWindows(call, {
              limit: Number.isInteger(opts?.limit) ? opts.limit : undefined,
              app: typeof opts?.app === 'string' ? opts.app : undefined,
            }),
          ]);
          assertActive(call);
          const displays = Array.isArray(displaysRes?.displays)
            ? displaysRes.displays.map((d) => ({ ...d }))
            : [];
          return {
            displays,
            activePid: live.activePid,
            windows: live.windows,
          };
        }

        case 'displays': {
          const res = await driver.displays({ signal: call.signal });
          assertActive(call);
          return Array.isArray(res?.displays) ? res.displays.map((d) => ({ ...d })) : [];
        }

        case 'windows': {
          const opts = args[0] ?? {};
          const { windows } = await fetchLiveWindows(call, {
            limit: opts?.limit,
            app: opts?.app,
          });
          return windows;
        }

        case 'app': {
          const rawOpts = args[0] ?? {};
          const settings = assertMutating(call);
          if (!rawOpts || typeof rawOpts !== 'object' || !rawOpts.action) {
            throw new Error('computer.app requires { action: "launch" | "focus" | "hide" | "focus-window", ... }.');
          }
          const rawAction = String(rawOpts.action).trim().toLowerCase();
          const normalizedAction = rawAction === 'activate' ? 'focus' : rawAction;
          const opts = { ...rawOpts, action: normalizedAction };
          if (settings.scopeMode === 'allowed-apps') {
            const hasWindowId = opts.windowId !== undefined && opts.windowId !== null;
            const hasPid = opts.pid !== undefined && opts.pid !== null;
            const hasName = typeof opts.name === 'string' && opts.name.trim().length > 0;
            const hasBundleId = typeof opts.bundleId === 'string' && opts.bundleId.trim().length > 0;

            if (!hasWindowId && !hasPid && !hasName && !hasBundleId) {
              throwScopeDenied(
                'computer.app requires an explicit name, bundleId, pid, or windowId in Allowed apps mode.'
              );
            }
            if (hasName) assertAllowedDescriptor({ name: opts.name }, settings);
            if (hasBundleId) assertAllowedDescriptor({ bundleId: opts.bundleId }, settings);

            if (hasWindowId || hasPid || (hasName && hasBundleId)) {
              const { windows } = await fetchLiveWindows(call);
              if (hasWindowId || hasPid) {
                const match = windows.find((w) => (hasWindowId ? w.windowId === opts.windowId : w.pid === opts.pid));
                if (!match) {
                  throwScopeDenied(
                    `Cannot verify target ${hasWindowId ? `window #${opts.windowId}` : `pid ${opts.pid}`} in Allowed apps mode (not found).`
                  );
                }
                assertAllowedDescriptor({ app: match.app, bundleId: match.bundleId }, settings);
                if (hasName && normalizeAppToken(match.app) !== normalizeAppToken(opts.name)) {
                  throwScopeDenied(
                    `Ambiguous computer.app target: name "${opts.name}" does not match ${hasWindowId ? `window #${opts.windowId}` : `pid ${opts.pid}`} (${match.app}).`
                  );
                }
                if (hasBundleId && match.bundleId && match.bundleId.toLowerCase() !== opts.bundleId.trim().toLowerCase()) {
                  throwScopeDenied(
                    `Ambiguous computer.app target: bundleId "${opts.bundleId}" does not match ${hasWindowId ? `window #${opts.windowId}` : `pid ${opts.pid}`} (${match.bundleId}).`
                  );
                }
              } else if (hasName && hasBundleId) {
                const byName = windows.find((w) => normalizeAppToken(w.app) === normalizeAppToken(opts.name));
                const byBundle = windows.find(
                  (w) => w.bundleId && w.bundleId.toLowerCase() === opts.bundleId.trim().toLowerCase()
                );
                if (byName && byBundle && !sameAppIdentity(byName, byBundle)) {
                  throwScopeDenied(
                    `Ambiguous computer.app target: name "${opts.name}" and bundleId "${opts.bundleId}" refer to different apps.`
                  );
                }
              }
            }
          }
          recordAction(
            call,
            'screen',
            `${opts.action} ${opts.name || opts.bundleId || `window #${opts.windowId ?? opts.pid ?? ''}`}`
          );
          const res = await driver.app(opts, { signal: call.signal });
          assertActive(call);
          return { ok: true, pid: res.pid ?? null, app: res.app ?? null, bundleId: res.bundleId ?? null };
        }

        case 'snapshot': {
          return doSnapshot(call, args[0] ?? {});
        }

        case 'screenshot': {
          const opts = args[0] ?? {};
          const hasWindowId = opts?.windowId !== undefined && opts?.windowId !== null;
          const hasDisplayId = opts?.displayId !== undefined && opts?.displayId !== null;
          const hasApp = typeof opts?.app === 'string' && opts.app.trim().length > 0;
          if (hasWindowId && hasDisplayId) {
            throw new Error('Specify either `windowId` or `displayId` for screenshot, not both.');
          }
          let captureOpts = { ...opts };
          if (hasDisplayId) {
            const displaysRes = await driver.displays({ signal: call.signal });
            assertActive(call);
            const displays = Array.isArray(displaysRes?.displays) ? displaysRes.displays : [];
            if (!displays.some((d) => d.id === opts.displayId)) {
              throw new Error(`Display #${opts.displayId} not found.`);
            }
            delete captureOpts.windowId;
            delete captureOpts.app;
          } else if (hasWindowId || hasApp) {
            const { activePid, windows } = await fetchLiveWindows(call, {
              app: hasApp ? opts.app : undefined,
            });
            const win = pickTargetWindow(windows, activePid, {
              windowId: hasWindowId ? opts.windowId : undefined,
              app: hasApp ? opts.app : undefined,
            });
            if (!win) {
              throw new Error(
                hasWindowId ? `Window #${opts.windowId} not found.` : `No visible window found for app "${opts.app.trim()}".`
              );
            }
            captureOpts = { ...opts, windowId: win.windowId };
            delete captureOpts.displayId;
            delete captureOpts.app;
          }
          const shot = await doCapture(call, captureOpts);
          if (shot.suppressed) {
            return {
              suppressed: true,
              warning: shot.warning,
              width: 0,
              height: 0,
              logicalBounds: null,
              scale: 1,
              mimeType: null,
            };
          }
          return {
            width: shot.width,
            height: shot.height,
            logicalBounds: shot.logicalBounds,
            scale: shot.scale,
            mimeType: shot.mimeType,
          };
        }

        case 'click':
          return doClick(call, args[0], args[1] ?? {});

        case 'doubleClick':
          return doClick(call, args[0], { ...(args[1] ?? {}), count: 2, physical: true });

        case 'rightClick':
          return doClick(call, args[0], { ...(args[1] ?? {}), button: 'right', physical: true });

        case 'drag': {
          const from = args[0];
          const to = args[1];
          const opts = args[2] ?? {};
          const settings = assertMutating(call);
          const start = resolveTarget(from);
          const end = resolveTarget(to);
          const startPt = start.kind === 'ref' ? start.entry.logicalCenter : { x: start.x, y: start.y };
          const endPt = end.kind === 'ref' ? end.entry.logicalCenter : { x: end.x, y: end.y };
          if (!startPt || !endPt) throw new Error('drag requires valid start and end coordinates or framed refs.');

          if (settings.scopeMode === 'allowed-apps') {
            const startWin =
              start.kind === 'ref'
                ? await verifyLiveRefScope(start.entry, settings, call)
                : await verifyLivePointScope(startPt, settings, call);
            const endWin =
              end.kind === 'ref'
                ? await verifyLiveRefScope(end.entry, settings, call)
                : await verifyLivePointScope(endPt, settings, call);
            if (!sameAppIdentity(startWin, endWin)) {
              throwScopeDenied(
                `Cross-app drags are not allowed in Allowed apps mode (${startWin?.app || 'unknown'} → ${endWin?.app || 'unknown'}).`
              );
            }
          }

          recordAction(
            call,
            'screen',
            `Drag (${Math.round(startPt.x)},${Math.round(startPt.y)}) → (${Math.round(endPt.x)},${Math.round(endPt.y)})`
          );
          await driver.input(
            withAllowedApps(
              {
                op: 'drag',
                fromX: startPt.x,
                fromY: startPt.y,
                toX: endPt.x,
                toY: endPt.y,
                durationMs: Number.isFinite(opts.durationMs) ? opts.durationMs : 300,
                button: opts.button === 'right' ? 'right' : 'left',
              },
              settings
            ),
            { signal: call.signal }
          );
          assertActive(call);
          return { ok: true, from: startPt, to: endPt };
        }

        case 'scroll': {
          const targetOrCoords = args[0];
          const opts = args[1] ?? {};
          const settings = assertMutating(call);
          let target = targetOrCoords;
          let options = opts;
          if (
            targetOrCoords &&
            typeof targetOrCoords === 'object' &&
            !targetOrCoords.ref &&
            !isFiniteNumber(targetOrCoords.x) &&
            (targetOrCoords.direction !== undefined ||
              isFiniteNumber(targetOrCoords.dx) ||
              isFiniteNumber(targetOrCoords.dy))
          ) {
            options = targetOrCoords;
            target = null;
          }
          const resolved = resolveTarget(target, { allowNull: true });
          let point;
          if (resolved?.kind === 'ref') {
            point = resolved.entry.logicalCenter;
            await verifyLiveRefScope(resolved.entry, settings, call);
          } else if (resolved?.kind === 'point') {
            point = { x: resolved.x, y: resolved.y };
            await verifyLivePointScope(point, settings, call);
          } else {
            point = rectCenter(session.lastWindow?.bounds ?? session.captureMeta?.logicalBounds);
            if (point) {
              await verifyLivePointScope(point, settings, call);
            }
          }
          if (!point) throw new Error('scroll requires a target ref, { x, y } coordinates, or an active snapshot window.');

          let dx = isFiniteNumber(options?.dx) ? options.dx : 0;
          let dy = isFiniteNumber(options?.dy) ? options.dy : 0;
          if (dx === 0 && dy === 0) {
            const amount = isFiniteNumber(options?.amount) ? Math.abs(options.amount) : DEFAULT_SCROLL_AMOUNT;
            const dir = String(options?.direction ?? 'down').toLowerCase();
            if (dir === 'up') dy = -amount;
            else if (dir === 'down') dy = amount;
            else if (dir === 'left') dx = -amount;
            else if (dir === 'right') dx = amount;
            else dy = amount;
          }

          recordAction(call, 'screen', `Scroll (${dx}, ${dy})`);
          await driver.input(
            withAllowedApps({ op: 'scroll', x: point.x, y: point.y, dx, dy }, settings),
            { signal: call.signal }
          );
          assertActive(call);
          return { ok: true, x: point.x, y: point.y, dx, dy };
        }

        case 'type': {
          const textOrSecretRef = args[0];
          const opts = args[1] ?? {};
          const settings = assertMutating(call);
          const { text: resolvedText, usedSecret } = resolveSecretInput(call, textOrSecretRef);
          let entry = null;
          if (opts?.ref) {
            entry = session.refStore.resolve(opts.ref);
            await verifyLiveRefScope(entry, settings, call);
          } else {
            await verifyLiveActiveAppScope(settings, call);
          }

          const isPasswordField = Boolean(
            entry &&
              (entry.isPassword === true ||
                entry.role === 'password-field' ||
                stripAxPrefix(entry.rawRole) === 'SecureTextField' ||
                (entry.subrole && stripAxPrefix(entry.subrole) === 'SecureTextField'))
          );

          const noteSensitiveIfNeeded = () => {
            if (!usedSecret || isPasswordField) return false;
            markWindowSensitive({
              windowId: entry?.windowId ?? session.lastWindow?.windowId ?? null,
              app: entry?.app ?? session.lastWindow?.app ?? '',
            });
            return true;
          };

          const canAxSetValue =
            entry &&
            entry.editable &&
            opts?.paste !== true &&
            opts?.physical !== true &&
            Array.isArray(entry.path) &&
            entry.path.length > 0;

          if (canAxSetValue) {
            let nextValue = resolvedText;
            let skipAxSetValue = false;

            if (opts?.clear === false) {
              // Never reconstruct replacement text from the 200-char truncated `entry.value`.
              if (typeof driver.axGetValue === 'function') {
                const valRes = await driver.axGetValue(
                  {
                    pid: entry.pid,
                    windowId: entry.windowId,
                    windowBounds: entry.windowBounds,
                    title: entry.title || undefined,
                    path: entry.path,
                    expectedRole: entry.rawRole,
                    expectedTitle: entry.titleText || entry.label || undefined,
                  },
                  { signal: call.signal }
                );
                assertActive(call);
                if (valRes?.stale === true) {
                  const err = new Error(
                    `Stale element ${entry.ref}: ${valRes.error || 'element changed or moved'}. Take a fresh computer.snapshot() before acting.`
                  );
                  err.code = 'STALE_REF';
                  throw err;
                }
                if (valRes?.ok === true && typeof valRes.value === 'string') {
                  nextValue = `${valRes.value}${resolvedText}`;
                } else {
                  skipAxSetValue = true;
                }
              } else {
                skipAxSetValue = true;
              }
            }

            if (!skipAxSetValue) {
              recordAction(call, 'background', `Set value on ${entry.role} "${entry.label || entry.ref}"`);
              const axRes = await driver.axSetValue(
                {
                  pid: entry.pid,
                  windowId: entry.windowId,
                  windowBounds: entry.windowBounds,
                  title: entry.title || undefined,
                  path: entry.path,
                  expectedRole: entry.rawRole,
                  expectedTitle: entry.titleText || entry.label || undefined,
                  value: nextValue,
                },
                { signal: call.signal }
              );
              assertActive(call);
              if (axRes?.ok) {
                const markedSensitive = noteSensitiveIfNeeded();
                let submitMethod = null;
                if (opts?.submit === true) {
                  const supportsAxConfirm = Array.isArray(entry.actions) && entry.actions.includes('AXConfirm');
                  const confirmed = supportsAxConfirm
                    ? await driver.axAction(
                        {
                          pid: entry.pid,
                          windowId: entry.windowId,
                          windowBounds: entry.windowBounds,
                          title: entry.title || undefined,
                          path: entry.path,
                          expectedRole: entry.rawRole,
                          expectedTitle: entry.titleText || entry.label || undefined,
                          action: 'AXConfirm',
                        },
                        { signal: call.signal }
                      )
                    : null;
                  assertActive(call);
                  if (confirmed?.stale === true) {
                    const err = new Error(
                      `Stale element ${entry.ref} on submit: ${confirmed.error || 'element changed'}. Take a fresh computer.snapshot().`
                    );
                    err.code = 'STALE_REF';
                    throw err;
                  }
                  if (confirmed?.ok) {
                    submitMethod = 'ax-confirm';
                  } else {
                    submitMethod = 'enter';
                    const focused = await ensureTargetAppFocused(entry, call);
                    if (focused) await abortableSleep(40, call.signal);
                    if (entry.logicalCenter) {
                      await driver.input(
                        withAllowedApps(
                          { op: 'click', x: entry.logicalCenter.x, y: entry.logicalCenter.y, button: 'left', count: 1 },
                          settings
                        ),
                        { signal: call.signal }
                      );
                      await abortableSleep(40, call.signal);
                    }
                    await driver.input(
                      withAllowedApps({ op: 'press', key: 'Enter', modifiers: [] }, settings),
                      { signal: call.signal }
                    );
                  }
                }
                return {
                  ok: true,
                  method: 'ax-set-value',
                  ref: entry.ref,
                  length: resolvedText.length,
                  secret: usedSecret,
                  ...(submitMethod ? { submitMethod } : {}),
                  ...(markedSensitive ? { sensitiveWindowWarning: true } : {}),
                };
              }
              if (axRes?.stale === true) {
                const err = new Error(
                  `Stale element ${entry.ref}: ${axRes.error || 'element changed or moved'}. Take a fresh computer.snapshot() before acting.`
                );
                err.code = 'STALE_REF';
                throw err;
              }
              if (axRes?.unsupported !== true && axRes?.fallbackRecommended !== true) {
                throw new Error(
                  `AXSetValue failed for ${entry.ref}: ${axRes?.error || 'unknown error'}. Take a fresh computer.snapshot() before retrying.`
                );
              }
            }
          }

          recordAction(call, 'screen', usedSecret ? 'Type [secret]' : `Type ${resolvedText.length} chars`);
          if (entry) {
            const focused = await ensureTargetAppFocused(entry, call);
            if (focused) await abortableSleep(40, call.signal);
          }
          if (entry?.logicalCenter) {
            await driver.input(
              withAllowedApps(
                { op: 'click', x: entry.logicalCenter.x, y: entry.logicalCenter.y, button: 'left', count: 1 },
                settings
              ),
              { signal: call.signal }
            );
            assertActive(call);
            await abortableSleep(40, call.signal);
          }
          if (opts?.clear === true) {
            await driver.input(withAllowedApps({ op: 'press', key: 'a', modifiers: ['cmd'] }, settings), {
              signal: call.signal,
            });
            await driver.input(withAllowedApps({ op: 'press', key: 'Backspace', modifiers: [] }, settings), {
              signal: call.signal,
            });
            assertActive(call);
          }

          let usedMethod = 'cgevent';
          let pasteFallbackReason = null;
          if (opts?.paste === true) {
            let previousClipboard = null;
            let hasNonText = false;
            try {
              const prev = await driver.clipboardGet({ signal: call.signal });
              if (prev?.hasNonText === true) {
                hasNonText = true;
              } else if (prev?.ok && typeof prev.text === 'string') {
                previousClipboard = prev.text;
              }
            } catch {
              // ignore clipboard read failures
            }

            if (hasNonText) {
              // Preserve user's non-text clipboard items (images, files, rich data) by typing directly.
              pasteFallbackReason = 'clipboard-has-non-text';
              await driver.input(
                withAllowedApps(
                  {
                    op: 'type',
                    text: resolvedText,
                    ...(Number.isFinite(opts?.delayMs) ? { delayMs: opts.delayMs } : {}),
                  },
                  settings
                ),
                { signal: call.signal }
              );
              assertActive(call);
            } else {
              usedMethod = 'paste';
              let expectedChangeCount;
              try {
                const setRes = await driver.clipboardSet(resolvedText, { signal: call.signal });
                if (Number.isInteger(setRes?.changeCount)) {
                  expectedChangeCount = setRes.changeCount;
                }
                await driver.input(withAllowedApps({ op: 'press', key: 'v', modifiers: ['cmd'] }, settings), {
                  signal: call.signal,
                });
              } finally {
                if (previousClipboard !== null) {
                  await driver.clipboardSet(previousClipboard, { expectedChangeCount }).catch(() => {});
                } else if (usedSecret) {
                  await driver.clipboardSet('', { expectedChangeCount }).catch(() => {});
                }
              }
              assertActive(call);
            }
          } else {
            await driver.input(
              withAllowedApps(
                {
                  op: 'type',
                  text: resolvedText,
                  ...(Number.isFinite(opts?.delayMs) ? { delayMs: opts.delayMs } : {}),
                },
                settings
              ),
              { signal: call.signal }
            );
            assertActive(call);
          }

          const markedSensitive = noteSensitiveIfNeeded();

          if (opts?.submit === true) {
            await abortableSleep(30, call.signal);
            await driver.input(withAllowedApps({ op: 'press', key: 'Enter', modifiers: [] }, settings), {
              signal: call.signal,
            });
            assertActive(call);
          }

          return {
            ok: true,
            method: usedMethod,
            ...(entry ? { ref: entry.ref } : {}),
            length: resolvedText.length,
            secret: usedSecret,
            ...(pasteFallbackReason ? { pasteFallbackReason } : {}),
            ...(markedSensitive ? { sensitiveWindowWarning: true } : {}),
          };
        }

        case 'press': {
          const chord = args[0];
          const extra = args[1] ?? null;
          const settings = assertMutating(call);
          const { key, modifiers } = parseKeyChord(chord, extra);
          await verifyLiveActiveAppScope(settings, call);
          const summary = modifiers.length > 0 ? `${modifiers.join('+')}+${key}` : key;
          recordAction(call, 'screen', `Press ${summary}`);
          await driver.input(withAllowedApps({ op: 'press', key, modifiers }, settings), { signal: call.signal });
          assertActive(call);
          return { ok: true, key, modifiers };
        }

        case 'waitFor': {
          const matchOrFn = args[0];
          const opts = args[1] ?? {};
          const timeoutMs = Math.min(MAX_REPL_TIMEOUT_MS, Math.max(100, Number(opts?.timeoutMs) || DEFAULT_WAIT_TIMEOUT_MS));
          const intervalMs = Math.min(5_000, Math.max(50, Number(opts?.intervalMs) || DEFAULT_WAIT_INTERVAL_MS));
          const deadline = Date.now() + timeoutMs;

          const isQueryObject =
            matchOrFn && typeof matchOrFn === 'object' && !Array.isArray(matchOrFn) && !isRegExpLike(matchOrFn);
          if (matchOrFn !== undefined && matchOrFn !== null && typeof matchOrFn !== 'string' && !isRegExpLike(matchOrFn)) {
            if (!isQueryObject) {
              throw new Error('waitFor matcher must be a function, string, RegExp, or filter object.');
            }
            const hasWindowKey = RECOGNIZED_WAIT_WINDOW_KEYS.some((k) => matchOrFn[k] !== undefined);
            const hasAxKey = RECOGNIZED_WAIT_AX_KEYS.some((k) => matchOrFn[k] !== undefined);
            if (!hasWindowKey && !hasAxKey) {
              throw new Error(
                `waitFor query object has no recognized filter fields. Supported fields: ${[...RECOGNIZED_WAIT_WINDOW_KEYS, ...RECOGNIZED_WAIT_AX_KEYS].join(', ')}.`
              );
            }
          }

          const isWindowWait =
            isQueryObject &&
            (matchOrFn.windowTitle !== undefined ||
              (matchOrFn.app !== undefined && !RECOGNIZED_WAIT_AX_KEYS.some((k) => matchOrFn[k] !== undefined)));

          const appRegex = isWindowWait ? coerceRegExp(matchOrFn.app) : null;
          const titleRegex = isWindowWait ? coerceRegExp(matchOrFn.windowTitle) : null;

          while (true) {
            assertActive(call);
            if (isWindowWait) {
              const { windows } = await fetchLiveWindows(call, {
                app: typeof matchOrFn.app === 'string' ? matchOrFn.app : opts?.app,
              });
              const matched = windows.find((w) => {
                let appOk = true;
                if (matchOrFn.app !== undefined) {
                  if (appRegex) {
                    appRegex.lastIndex = 0;
                    appOk = appRegex.test(w.app) || appRegex.test(w.bundleId);
                  } else {
                    const needle = String(matchOrFn.app).toLowerCase();
                    appOk = w.app.toLowerCase().includes(needle) || w.bundleId.toLowerCase().includes(needle);
                  }
                }
                let titleOk = true;
                if (matchOrFn.windowTitle !== undefined) {
                  if (titleRegex) {
                    titleRegex.lastIndex = 0;
                    titleOk = titleRegex.test(w.title);
                  } else {
                    titleOk = w.title.toLowerCase().includes(String(matchOrFn.windowTitle).toLowerCase());
                  }
                }
                return appOk && titleOk;
              });
              if (matched) return matched;
            } else {
              await doSnapshot(call, {
                windowId: opts?.windowId ?? session.lastWindow?.windowId,
                app: opts?.app,
                ax: true,
                screenshot: false,
              });
              const latest = session.refStore.getLatestSnapshot();
              const hits = findNodes(latest, matchOrFn);
              if (hits.length > 0) return summarizeRef(hits[0]);
            }

            const remaining = deadline - Date.now();
            if (remaining <= 0) {
              throw new Error(`waitFor timed out after ${timeoutMs}ms.`);
            }
            await abortableSleep(Math.min(intervalMs, remaining), call.signal);
          }
        }

        case 'clipboard.get': {
          const res = await driver.clipboardGet({ signal: call.signal });
          assertActive(call);
          return String(res?.text ?? '');
        }

        case 'clipboard.set': {
          const text = args[0];
          const settings = assertMutating(call);
          if (hasSecretRef(String(text ?? ''))) {
            const err = new Error(
              'Secret refs (dsr_…) cannot be placed on the clipboard. Pass secret refs directly to computer.type() instead.'
            );
            err.code = 'SECRET_CLIPBOARD_FORBIDDEN';
            throw err;
          }
          await verifyLiveActiveAppScope(settings, call);
          recordAction(call, 'background', 'Set clipboard');
          await driver.clipboardSet(String(text ?? ''), { signal: call.signal });
          assertActive(call);
          return { ok: true, length: String(text ?? '').length, secret: false };
        }

        case 'sleep': {
          await abortableSleep(args[0], call.signal);
          assertActive(call);
          return undefined;
        }

        default:
          throw new Error(`Unknown computer SDK method: "${method}".`);
      }
    };

    const ensureWorker = async () => {
      if (session.worker && session.worker.isAlive()) return session.worker;
      killWorker();
      const worker = createWorker ? await createWorker() : await spawnDefaultReplWorker(workerSource);
      session.worker = worker;

      const offMsg = worker.onMessage((msg) => {
        if (!msg || typeof msg !== 'object') return;
        const call = session.activeCalls.get(msg.callId);
        if (msg.type === 'log') {
          if (!call || call.logs.length >= MAX_LOGS_PER_CALL) return;
          // Scrub secrets BEFORE truncating so a truncated secret prefix can never escape redaction.
          const scrubbed = redactSecrets(String(msg.message ?? ''), { alsoValues: call.usedSecrets });
          const message =
            scrubbed.length > MAX_LOG_LINE_CHARS ? `${scrubbed.slice(0, MAX_LOG_LINE_CHARS - 1)}…` : scrubbed;
          call.logs.push({ level: String(msg.level || 'log'), message });
          return;
        }
        if (msg.type === 'rpc') {
          if (!call) {
            worker.send({
              type: 'rpc-result',
              callId: msg.callId,
              rpcId: msg.rpcId,
              ok: false,
              error: 'computer SDK can only be called during an active computer_repl invocation.',
              errorCode: 'NO_ACTIVE_CALL',
            });
            return;
          }
          call.inFlightRpcs += 1;
          let parsedArgs = [];
          try {
            parsedArgs = JSON.parse(msg.argsJson || '[]');
          } catch {
            parsedArgs = [];
          }
          void Promise.resolve()
            .then(() => dispatchRpc(call, msg.method, Array.isArray(parsedArgs) ? parsedArgs : []))
            .then(
              (result) => {
                call.inFlightRpcs = Math.max(0, call.inFlightRpcs - 1);
                if (!session.activeCalls.has(call.callId) || !worker.isAlive()) return;
                const includeRefs = msg.method === 'snapshot' || msg.method === 'waitFor';
                worker.send({
                  type: 'rpc-result',
                  callId: msg.callId,
                  rpcId: msg.rpcId,
                  ok: true,
                  valueJson: result === undefined ? '' : JSON.stringify(result),
                  ...(includeRefs ? { refsJson: latestRefsJson() } : {}),
                });
              },
              (error) => {
                call.inFlightRpcs = Math.max(0, call.inFlightRpcs - 1);
                if (!session.activeCalls.has(call.callId) || !worker.isAlive()) return;
                const safeErr = redactSecrets(String(error?.message ?? error), { alsoValues: call.usedSecrets });
                worker.send({
                  type: 'rpc-result',
                  callId: msg.callId,
                  rpcId: msg.rpcId,
                  ok: false,
                  error: safeErr,
                  errorCode: error?.code ? String(error.code) : undefined,
                });
              }
            );
          return;
        }
        if (msg.type === 'result') {
          if (!call || !call.resolveWorkerResult) return;
          const finish = call.resolveWorkerResult;
          call.resolveWorkerResult = null;
          finish(msg);
        }
      });

      const offExit = worker.onExit((code, sig) => {
        if (session.worker === worker) {
          session.worker = null;
          session.workerListenersCleanup = null;
        }
        for (const call of [...session.activeCalls.values()]) {
          if (call.resolveWorkerResult) {
            const finish = call.resolveWorkerResult;
            call.resolveWorkerResult = null;
            finish({
              type: 'result',
              callId: call.callId,
              ok: false,
              error: call.signal.aborted
                ? call.signal.reason?.message || 'computer_repl aborted.'
                : `computer_repl worker exited unexpectedly (code=${code ?? 'null'}, signal=${sig ?? 'null'}).`,
              errorCode: call.signal.aborted ? call.signal.reason?.code || 'ABORTED' : 'WORKER_EXITED',
            });
          }
        }
      });

      session.workerListenersCleanup = () => {
        offMsg?.();
        offExit?.();
      };
      return worker;
    };

    session.ensureWorker = ensureWorker;
    session.killWorker = killWorker;
    session.latestRefsJson = latestRefsJson;

    sessions.set(threadId, session);
    return session;
  };

  const disposeThread = (threadId) => {
    const existing = sessions.get(threadId);
    if (!existing) return false;
    existing.refStore.clear();
    existing.sensitiveWindows.clear();
    for (const call of [...existing.activeCalls.values()]) {
      const err = new Error('computer_repl session was disposed.');
      err.code = 'DISPOSED';
      call.abortController.abort(err);
    }
    existing.activeCalls.clear();
    existing.killWorker();
    sessions.delete(threadId);
    return true;
  };

  const resetSessionInPlace = (session) => {
    session.refStore.clear();
    session.sensitiveWindows.clear();
    session.captureMeta = null;
    session.lastWindow = null;
    session.killWorker();
    session.lastUsedAt = Date.now();
  };

  const getOrCreateSession = (threadId, { reset = false } = {}) => {
    const existing = sessions.get(threadId);
    if (existing) {
      if (reset) resetSessionInPlace(existing);
      else existing.lastUsedAt = Date.now();
      return existing;
    }
    return createSession(threadId);
  };

  const disposeAll = () => {
    for (const threadId of [...sessions.keys()]) {
      disposeThread(threadId);
    }
  };

  const waitForQueueTurn = (session, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error('computer_repl cancelled.');
        err.code = 'ABORTED';
        reject(err);
        return;
      }
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const err = new Error('computer_repl cancelled.');
        err.code = 'ABORTED';
        reject(err);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      const prev = session.runChain;
      let releaseTurn;
      const myTurnDone = new Promise((r) => {
        releaseTurn = r;
      });
      session.runChain = prev.then(
        () => myTurnDone,
        () => myTurnDone
      );

      prev.then(
        () => {
          if (signal) signal.removeEventListener('abort', onAbort);
          if (settled) {
            releaseTurn();
            return;
          }
          settled = true;
          resolve(releaseTurn);
        },
        () => {
          if (signal) signal.removeEventListener('abort', onAbort);
          if (settled) {
            releaseTurn();
            return;
          }
          settled = true;
          resolve(releaseTurn);
        }
      );
    });

  const run = async (
    threadId,
    code,
    { timeoutMs = DEFAULT_REPL_TIMEOUT_MS, reset = false, accessMode = 'full-access', signal } = {}
  ) => {
    // Acquire per-thread session queue before reset/run so concurrent calls on
    // the same thread never overwrite each other's worker, refStore, or call state.
    let session = getOrCreateSession(threadId, { reset: false });
    let releaseTurn;
    try {
      releaseTurn = await waitForQueueTurn(session, signal);
    } catch (err) {
      return {
        ok: false,
        text: `Error: ${err?.message ?? String(err)}`,
        value: undefined,
        logs: [],
        images: [],
        actionsPerformed: [],
        tookOver: false,
        error: err?.message ?? String(err),
      };
    }
    // If disposeThread ran while we waited in queue, re-bind to a live session.
    if (sessions.get(threadId) !== session) {
      releaseTurn();
      session = getOrCreateSession(threadId, { reset: false });
      try {
        releaseTurn = await waitForQueueTurn(session, signal);
      } catch (err) {
        return {
          ok: false,
          text: `Error: ${err?.message ?? String(err)}`,
          value: undefined,
          logs: [],
          images: [],
          actionsPerformed: [],
          tookOver: false,
          error: err?.message ?? String(err),
        };
      }
    }
    if (reset) resetSessionInPlace(session);
    const clampedTimeout = clampTimeout(timeoutMs);
    const callId = crypto.randomUUID();
    const abortController = new AbortController();
    let tookOver = false;
    let takeoverReason = null;
    let forceKilledWorker = false;

    const abortWith = (message, codeName, { killWorkerNow = false } = {}) => {
      if (!abortController.signal.aborted) {
        const err = new Error(message);
        err.code = codeName;
        abortController.abort(err);
      }
      if (killWorkerNow) {
        forceKilledWorker = true;
        session.killWorker();
      }
    };

    const onExternalAbort = () =>
      abortWith(
        signal?.reason?.message || 'computer_repl cancelled.',
        signal?.reason?.code || 'ABORTED',
        { killWorkerNow: true }
      );
    if (signal?.aborted) {
      onExternalAbort();
    } else if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const unsubscribeTakeover = takeover
      ? takeover.onTakeover((reason) => {
          tookOver = true;
          takeoverReason = reason;
          abortWith(`Paused: user took over (${reason}).`, 'TAKEOVER_PAUSED', { killWorkerNow: true });
        })
      : () => {};

    const timeoutTimer = setTimeout(() => {
      abortWith(`computer_repl timed out after ${clampedTimeout}ms.`, 'REPL_TIMEOUT', { killWorkerNow: true });
    }, clampedTimeout);
    timeoutTimer.unref?.();

    const call = {
      callId,
      accessMode,
      abortController,
      signal: abortController.signal,
      logs: [],
      images: [],
      actionsPerformed: [],
      usedSecrets: [],
      inFlightRpcs: 0,
      resolveWorkerResult: null,
    };
    session.activeCalls.set(callId, call);

    try {
      takeover?.assertCanAct({ signal: call.signal });
      const worker = await session.ensureWorker();
      if (call.signal.aborted) {
        throw call.signal.reason || new Error('computer_repl aborted.');
      }

      const workerOutcome = await new Promise((resolve) => {
        call.resolveWorkerResult = resolve;
        const onAbort = () => {
          if (call.resolveWorkerResult) {
            const finish = call.resolveWorkerResult;
            call.resolveWorkerResult = null;
            finish({
              type: 'result',
              callId,
              ok: false,
              error: call.signal.reason?.message || 'computer_repl aborted.',
              errorCode: call.signal.reason?.code || 'ABORTED',
            });
          }
        };
        if (call.signal.aborted) {
          onAbort();
          return;
        }
        call.signal.addEventListener('abort', onAbort, { once: true });
        worker.send({
          type: 'run',
          callId,
          code: String(code ?? ''),
          timeoutMs: clampedTimeout,
          refsJson: session.latestRefsJson(),
        });
      });

      if (!workerOutcome?.ok) {
        const err = new Error(workerOutcome?.error || 'computer_repl failed.');
        if (workerOutcome?.errorCode) err.code = workerOutcome.errorCode;
        throw err;
      }

      const rawValue =
        workerOutcome.hasValue && workerOutcome.valueJson
          ? JSON.parse(workerOutcome.valueJson)
          : undefined;
      // Scrub secrets BEFORE truncating rendered output so partial secrets cannot leak.
      const value = redactSecrets(rawValue, { alsoValues: call.usedSecrets });

      const parts = [];
      if (call.logs.length > 0) {
        parts.push(
          call.logs
            .map((entry) => (entry.level === 'log' ? entry.message : `[${entry.level}] ${entry.message}`))
            .join('\n')
        );
      }
      if (value !== undefined) {
        let rendered = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
        rendered = redactSecrets(rendered, { alsoValues: call.usedSecrets });
        if (rendered.length > MAX_VALUE_CHARS) {
          rendered = `${rendered.slice(0, MAX_VALUE_CHARS - 1)}… (truncated)`;
        }
        parts.push(rendered);
      } else if (parts.length === 0) {
        parts.push(
          call.actionsPerformed.length > 0
            ? `Completed (${call.actionsPerformed.length} action${call.actionsPerformed.length === 1 ? '' : 's'}).`
            : 'Completed (undefined).'
        );
      }

      const result = {
        ok: true,
        text: parts.join('\n\n'),
        value,
        logs: call.logs,
        images: call.images,
        actionsPerformed: call.actionsPerformed,
        tookOver: false,
      };
      return redactSecrets(result, { alsoValues: call.usedSecrets });
    } catch (error) {
      const isTakeover = tookOver || error?.code === 'TAKEOVER_PAUSED' || takeover?.isPaused === true;
      const errMsg = redactSecrets(error?.message ?? String(error), { alsoValues: call.usedSecrets });
      const parts = [];
      if (call.logs.length > 0) {
        parts.push(
          call.logs
            .map((entry) => (entry.level === 'log' ? entry.message : `[${entry.level}] ${entry.message}`))
            .join('\n')
        );
      }
      parts.push(
        isTakeover
          ? `Stopped (user takeover${takeoverReason ? `: ${takeoverReason}` : ''}): ${errMsg}`
          : `Error: ${errMsg}`
      );
      const result = {
        ok: false,
        text: parts.join('\n\n'),
        value: undefined,
        logs: call.logs,
        images: call.images,
        actionsPerformed: call.actionsPerformed,
        tookOver: isTakeover,
        error: errMsg,
      };
      return redactSecrets(result, { alsoValues: call.usedSecrets });
    } finally {
      clearTimeout(timeoutTimer);
      unsubscribeTakeover();
      if (signal) signal.removeEventListener('abort', onExternalAbort);
      // Cancel any lingering async SDK work on EVERY exit path (success, error, timeout, abort).
      if (!abortController.signal.aborted) {
        const endErr = new Error('computer_repl invocation ended.');
        endErr.code = 'CALL_ENDED';
        abortController.abort(endErr);
      }
      if (forceKilledWorker || call.inFlightRpcs > 0) {
        session.killWorker();
      }
      session.activeCalls.delete(callId);
      releaseTurn();
    }
  };

  return {
    run,
    getSession: (threadId) => sessions.get(threadId) ?? null,
    getOrCreateSession,
    disposeThread,
    disposeAll,
    get activeSessionCount() {
      return sessions.size;
    },
  };
};
