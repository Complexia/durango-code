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
  diffAxSnapshots,
  findNodes,
  isRegExpLike,
  mergeOcrNodes,
  resolveSemanticTarget,
  stripAxPrefix,
} from './ax-tree.js';
import { isFiniteNumber, normalizeBounds, pointInBounds, rectCenter, resolveTargetPoint } from './coords.js';
import {
  DEFAULT_DESKTOP_CONTROL_SETTINGS,
  checkAppScope,
  checkToolPolicy,
  normalizeDesktopControlSettings,
} from './policy.js';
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
const AUTO_PASTE_MIN_LENGTH = 48;
const MAX_SLEEP_MS = 120_000;
const DEFAULT_JPEG_QUALITY = 0.8;
const WORKER_READY_TIMEOUT_MS = 5_000;
const REF_ID_RE = /^e\d{1,9}$/;
const CHROMIUM_BROWSER_BUNDLE_IDS = new Set([
  'com.google.chrome',
  'com.google.chrome.canary',
  'com.brave.browser',
  'com.microsoft.edgemac',
  'company.thebrowser.browser',
  'org.chromium.chromium',
  'com.vivaldi.vivaldi',
]);
const CHROMIUM_BROWSER_NAMES = new Set([
  'google chrome',
  'google chrome canary',
  'brave browser',
  'microsoft edge',
  'arc',
  'chromium',
  'vivaldi',
]);

const isChromiumBrowserWindow = (win) => {
  if (!win) return false;
  const bid = String(win.bundleId || '').trim().toLowerCase();
  if (bid && CHROMIUM_BROWSER_BUNDLE_IDS.has(bid)) return true;
  const name = normalizeAppToken(win.app || win.appName || '');
  return Boolean(name && CHROMIUM_BROWSER_NAMES.has(name));
};

const isSemanticQueryTarget = (target) => {
  if (typeof target === 'string') {
    const trimmed = target.trim();
    return Boolean(trimmed) && !REF_ID_RE.test(trimmed);
  }
  if (!target || typeof target !== 'object' || Array.isArray(target)) return false;
  if (typeof target.ref === 'string' && target.ref.trim()) return false;
  if (isFiniteNumber(target.x) && isFiniteNumber(target.y)) return false;
  if (target.logicalCenter && isFiniteNumber(target.logicalCenter.x) && isFiniteNumber(target.logicalCenter.y)) {
    return false;
  }
  return Boolean(
    target.query !== undefined ||
      target.name !== undefined ||
      target.title !== undefined ||
      target.role !== undefined ||
      target.text !== undefined ||
      target.value !== undefined ||
      typeof target.editable === 'boolean'
  );
};

const RECOGNIZED_WAIT_WINDOW_KEYS = Object.freeze(['windowTitle', 'app']);
const RECOGNIZED_WAIT_AX_KEYS = Object.freeze([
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
  del: 'ForwardDelete',
  forwarddelete: 'ForwardDelete',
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
  plus: '+',
  minus: '-',
  equal: '=',
  equals: '=',
  slash: '/',
  backslash: '\\',
  comma: ',',
  period: '.',
  semicolon: ';',
  quote: "'",
  apostrophe: "'",
  backtick: '`',
  backquote: '`',
  grave: '`',
  bracketleft: '[',
  bracketright: ']',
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
  name: entry.label,
  titleText: entry.titleText,
  description: entry.description,
  value: entry.value,
  line: entry.line,
  editable: entry.editable,
  enabled: entry.enabled,
  focused: entry.focused,
  selected: entry.selected,
  offscreen: Boolean(entry.offscreen),
  popup: Boolean(entry.popup),
  source: entry.source || 'ax',
  actions: [...(entry.actions ?? [])],
  frame: entry.frame ? { ...entry.frame } : null,
  bounds: entry.frame ? { ...entry.frame } : null,
  logicalCenter: entry.logicalCenter ? { ...entry.logicalCenter } : null,
  center: entry.logicalCenter ? { ...entry.logicalCenter } : null,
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
    alpha: win.alpha ?? 1,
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
  const resolvedSource =
    typeof explicitWorkerSource === 'function' ? await explicitWorkerSource() : explicitWorkerSource;
  const sourceStr = typeof resolvedSource === 'string' && resolvedSource ? resolvedSource : null;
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
    let source = sourceStr;
    if (!source) {
      const mod = await import('./repl-worker.cjs');
      source = (mod.default ?? mod).getWorkerSource();
    }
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
  isChromeBridgeConnected = () => false,
  locateTarget = null,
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
        (w) =>
          w.onScreen !== false &&
          (w.layer ?? 0) >= 0 &&
          (w.layer ?? 0) <= 101 &&
          (w.alpha ?? 1) > 0.01 &&
          w.app !== 'Window Server' &&
          w.bounds &&
          pointInBounds(point, w.bounds)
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

    const verifyLiveWindowOrDisplayScope = async ({ windowId, displayId }, settings, call, label = 'operation') => {
      if (settings.scopeMode !== 'allowed-apps') return null;
      const { windows } = await fetchLiveWindows(call);
      if (displayId !== undefined && displayId !== null) {
        const onDisplay = windows.filter(
          (w) => w.onScreen !== false && (w.displayId === null || w.displayId === displayId)
        );
        if (onDisplay.length === 0) {
          throwScopeDenied(`No allowed app window found on display #${displayId} for ${label} in Allowed apps mode.`);
        }
        for (const w of onDisplay) {
          assertAllowedDescriptor({ app: w.app, bundleId: w.bundleId }, settings);
        }
        return onDisplay[0];
      }
      const match =
        windowId !== undefined && windowId !== null ? windows.find((w) => w.windowId === windowId) : null;
      if (!match) {
        throwScopeDenied(
          `Cannot verify target window for ${label} in Allowed apps mode. Take a fresh computer.snapshot() of an allowed app.`
        );
      }
      assertAllowedDescriptor({ app: match.app, bundleId: match.bundleId }, settings);
      return match;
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
          const requestedWinId =
            target.windowId !== undefined && target.windowId !== null ? target.windowId : null;
          const matchingCaptureMeta =
            requestedWinId !== null
              ? session.captureMeta?.windowId === requestedWinId
                ? session.captureMeta
                : null
              : session.captureMeta;
          const matchingWindowBounds =
            requestedWinId !== null
              ? session.lastWindow?.windowId === requestedWinId
                ? session.lastWindow.bounds ?? null
                : null
              : session.lastWindow?.bounds ?? null;
          const pt = resolveTargetPoint(target, {
            captureMeta: matchingCaptureMeta,
            windowBounds: matchingWindowBounds,
            defaultCoordSpace: target.coordSpace ?? (matchingCaptureMeta ? 'image' : 'logical'),
          });
          if (!pt) throw new Error('Could not resolve coordinates to screen points.');
          return { kind: 'point', x: pt.x, y: pt.y, coordSpace: pt.coordSpace };
        }
        if (target.logicalCenter && isFiniteNumber(target.logicalCenter.x) && isFiniteNumber(target.logicalCenter.y)) {
          return { kind: 'point', x: target.logicalCenter.x, y: target.logicalCenter.y, coordSpace: 'logical' };
        }
      }
      throw new Error('Target must be a snapshot ref ("e12"), semantic query ({ query, role, name }), or { x, y } coordinates.');
    };

    const resolveTargetWithSemantics = async (
      call,
      target,
      { allowNull = false, windowId, app, forceFresh = false } = {}
    ) => {
      if (target === undefined || target === null) {
        if (allowNull) return null;
        throw new Error('Provide an element ref (e.g. "e12"), semantic query, or coordinates { x, y }.');
      }
      if (!isSemanticQueryTarget(target)) {
        // Handle coordinate click with an explicit windowId that differs from lastWindow
        if (
          target &&
          typeof target === 'object' &&
          isFiniteNumber(target.x) &&
          isFiniteNumber(target.y) &&
          target.windowId !== undefined &&
          target.windowId !== null &&
          session.lastWindow?.windowId !== target.windowId &&
          session.captureMeta?.windowId !== target.windowId
        ) {
          const { windows } = await fetchLiveWindows(call);
          const win = windows.find((w) => w.windowId === target.windowId);
          if (win?.bounds) {
            const pt = resolveTargetPoint(target, {
              captureMeta: {
                imageWidth: win.bounds.width,
                imageHeight: win.bounds.height,
                logicalBounds: win.bounds,
              },
              windowBounds: win.bounds,
              defaultCoordSpace: target.coordSpace ?? 'window',
            });
            if (pt) return { kind: 'point', x: pt.x, y: pt.y, coordSpace: pt.coordSpace };
          }
        }
        return resolveTarget(target, { allowNull });
      }

      const semanticQuery =
        typeof target === 'string'
          ? target
          : {
              ...(target.query !== undefined ? { query: target.query } : {}),
              ...(target.role !== undefined ? { role: target.role } : {}),
              ...(target.name !== undefined ? { name: target.name } : {}),
              ...(target.title !== undefined ? { title: target.title } : {}),
              ...(target.text !== undefined ? { text: target.text } : {}),
              ...(target.value !== undefined ? { value: target.value } : {}),
              ...(typeof target.editable === 'boolean' ? { editable: target.editable } : {}),
              ...(typeof target.enabled === 'boolean' ? { enabled: target.enabled } : {}),
              ...(typeof target.popup === 'boolean' ? { popup: target.popup } : {}),
              ...(Number.isInteger(target.nth) ? { nth: target.nth } : {}),
            };

      const explicitWindowId = windowId ?? target?.windowId;
      const explicitApp = app ?? target?.app;
      const hasExplicitWindow = explicitWindowId !== undefined && explicitWindowId !== null;
      const hasExplicitApp = typeof explicitApp === 'string' && explicitApp.trim().length > 0;

      let snap = forceFresh ? null : session.refStore.getLatestSnapshot();
      const snapMatchesExplicit =
        Boolean(snap) &&
        (!hasExplicitWindow || snap.window?.windowId === explicitWindowId) &&
        (!hasExplicitApp ||
          normalizeAppToken(snap.window?.app) === normalizeAppToken(explicitApp) ||
          (snap.window?.bundleId && snap.window.bundleId.toLowerCase() === explicitApp.trim().toLowerCase()));

      let fromCache = false;
      let hits = snapMatchesExplicit ? resolveSemanticTarget(snap, semanticQuery) : [];
      if (hits.length > 0) {
        fromCache = true;
      } else {
        await doSnapshot(call, {
          ...(hasExplicitWindow
            ? { windowId: explicitWindowId }
            : !hasExplicitApp && session.lastWindow?.windowId
              ? { preferWindowId: session.lastWindow.windowId, preferApp: session.lastWindow.app }
              : {}),
          ...(hasExplicitApp ? { app: explicitApp } : {}),
          ax: true,
          screenshot: false,
          includePopups: true,
        });
        snap = session.refStore.getLatestSnapshot();
        hits = snap ? resolveSemanticTarget(snap, semanticQuery) : [];
      }
      if (hits.length === 0) {
        const desc = typeof target === 'string' ? JSON.stringify(target) : JSON.stringify(semanticQuery);
        const err = new Error(`No accessibility element matched ${desc}. Take a fresh computer.snapshot() or use computer.locate().`);
        err.code = 'TARGET_NOT_FOUND';
        throw err;
      }
      return { kind: 'ref', entry: hits[0], semantic: true, fromCache };
    };

    const ensureRefScrolledIntoView = async (entry, call, settings, { throwOnError = false } = {}) => {
      if (!entry || !entry.offscreen) return entry;
      const axPayload = withAllowedApps(
        {
          handleId: entry.handleId,
          pid: entry.pid,
          windowId: entry.windowId,
          windowBounds: entry.windowBounds,
          title: entry.title || undefined,
          path: entry.path,
          expectedRole: entry.rawRole,
          expectedTitle: entry.titleText || entry.label || undefined,
          popup: entry.popup === true,
        },
        settings ?? normalizeDesktopControlSettings(getSettings())
      );
      try {
        let res = null;
        if (typeof driver.axScrollIntoView === 'function') {
          res = await driver.axScrollIntoView(axPayload, { signal: call.signal });
        } else if (Array.isArray(entry.actions) && entry.actions.includes('AXScrollToVisible')) {
          res = await driver.axAction({ ...axPayload, action: 'AXScrollToVisible' }, { signal: call.signal });
        } else if (throwOnError) {
          throw new Error(`Scroll-into-view is not supported for ${entry.ref}.`);
        }
        assertActive(call);
        if (res?.stale === true) {
          if (throwOnError) {
            const err = new Error(
              `Stale element ${entry.ref}: ${res.error || 'element changed or moved'}. Take a fresh computer.snapshot() before acting.`
            );
            err.code = 'STALE_REF';
            throw err;
          }
          return entry;
        }
        if (res && res.ok === false && throwOnError) {
          throw new Error(`AXScrollToVisible failed for ${entry.ref}: ${res.error || 'unknown error'}.`);
        }
        const nextFrame = normalizeBounds(res?.frame);
        if (nextFrame && nextFrame.width > 0 && nextFrame.height > 0) {
          const nextCenter = rectCenter(nextFrame);
          return { ...entry, frame: nextFrame, logicalCenter: nextCenter, offscreen: false };
        }
      } catch (err) {
        if (call.signal?.aborted || throwOnError) throw err;
      }
      return entry;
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
      if (displayId !== null && displayId !== undefined) {
        return 'Full-display screenshot suppressed: a secret ref was recently typed into a non-password field in a window during this session, so an unmasked display capture could expose the secret. Use an accessibility snapshot (`screenshot: false`) or target a different window.';
      }
      if (windowId !== null && windowId !== undefined && session.sensitiveWindows.has(`window:${windowId}`)) {
        return `Screenshot suppressed for window #${windowId}: a secret ref was recently typed into a non-password field in this window, so an unmasked screenshot could expose the secret. Use an accessibility snapshot (\`screenshot: false\`) or reset the REPL after navigating away.`;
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
      const useInlineBase64 =
        opts.inlineBase64 === true ||
        (!screenshotsDirectory && typeof driver.isDaemonRunning === 'function' && driver.isDaemonRunning());
      let outPath;
      if (!useInlineBase64) {
        const dir = screenshotsDirectory || path.join(os.tmpdir(), 'durango-cua-captures');
        await fs.mkdir(dir, { recursive: true });
        outPath = path.join(dir, `capture-${crypto.randomUUID()}.${ext}`);
      }

      const captureArgs = {
        ...(hasWindowId ? { windowId: opts.windowId } : {}),
        ...(hasDisplayId ? { displayId: opts.displayId } : {}),
        ...(opts.region ? { region: opts.region } : {}),
        ...(opts.regionSpace === 'global' || opts.regionSpace === 'window' || opts.regionSpace === 'display'
          ? { regionSpace: opts.regionSpace }
          : {}),
        maxEdge: opts.maxEdge ?? 1280,
        format,
        ...(format === 'jpeg' ? { quality: normalizeJpegQuality(opts.quality) } : {}),
        ...(outPath ? { out: outPath } : {}),
        ...(useInlineBase64 ? { inlineBase64: true } : {}),
        ...(Number.isFinite(opts.maxAgeMs) ? { maxAgeMs: opts.maxAgeMs } : {}),
        signal: call.signal,
      };
      const res = await driver.capture(captureArgs);
      assertActive(call);
      const image = await readCapturedImage(res, { removeAfterRead: Boolean(outPath && !screenshotsDirectory) });
      const captureMeta = {
        imageWidth: res.imageWidth,
        imageHeight: res.imageHeight,
        logicalBounds: res.logicalBounds,
        scale: res.scale ?? 1,
        windowId: res.windowId ?? (hasWindowId ? opts.windowId : null),
        displayId: res.displayId ?? (hasDisplayId ? opts.displayId : null),
      };
      if (opts.attachToCall !== false) {
        session.captureMeta = captureMeta;
        call.images.push({ data: image.data, mimeType: image.mimeType });
      }
      return {
        suppressed: false,
        width: res.imageWidth,
        height: res.imageHeight,
        logicalBounds: res.logicalBounds ? { ...res.logicalBounds } : null,
        scale: res.scale ?? 1,
        mimeType: image.mimeType,
        data: image.data,
        path: screenshotsDirectory ? res.path ?? outPath : undefined,
        captureMeta,
      };
    };

    const ensureTargetAppFocused = async (entry, call) => {
      if (!entry || typeof driver.app !== 'function') {
        return false;
      }
      if (Number.isInteger(entry.windowId) && entry.windowId > 0 && entry.popup !== true) {
        try {
          await driver.app({ action: 'focus-window', windowId: entry.windowId }, { signal: call.signal });
          assertActive(call);
          return true;
        } catch (err) {
          if (call.signal?.aborted) throw err;
        }
      }
      if (entry.pid === null || entry.pid === undefined) {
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

    const doClick = async (call, target, opts = {}, { _retriedSemantic = false } = {}) => {
      const settings = assertMutating(call);
      const resolved = await resolveTargetWithSemantics(call, target, {
        windowId: opts?.windowId ?? target?.windowId,
        app: opts?.app ?? target?.app,
        forceFresh: _retriedSemantic,
      });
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
        let entry = resolved.entry;
        await verifyLiveRefScope(entry, settings, call);

        const canAxPress =
          !physical &&
          entry.source !== 'ocr' &&
          button === 'left' &&
          count === 1 &&
          modifiers.length === 0 &&
          (entry.popup === true
            ? Number.isInteger(entry.handleId)
            : (Array.isArray(entry.path) && entry.path.length > 0) || Number.isInteger(entry.handleId)) &&
          Array.isArray(entry.actions) &&
          entry.actions.includes('AXPress');

        if (canAxPress) {
          recordAction(call, 'background', `Press ${entry.role} "${entry.label || entry.ref}"`);
          const axRes = await driver.axAction(
            withAllowedApps(
              {
                handleId: entry.handleId,
                pid: entry.pid,
                windowId: entry.windowId,
                windowBounds: entry.windowBounds,
                title: entry.title || undefined,
                path: entry.path,
                expectedRole: entry.rawRole,
                expectedTitle: entry.titleText || entry.label || undefined,
                popup: entry.popup === true,
                action: 'AXPress',
              },
              settings
            ),
            { signal: call.signal }
          );
          assertActive(call);
          if (axRes?.ok) {
            return { ok: true, method: 'ax-action', ref: entry.ref, label: entry.label };
          }
          if (axRes?.stale === true) {
            if (resolved.semantic === true && resolved.fromCache === true && !_retriedSemantic) {
              return doClick(call, target, opts, { _retriedSemantic: true });
            }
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

        if (entry.offscreen) {
          entry = await ensureRefScrolledIntoView(entry, call, settings);
        }
        if (!entry.logicalCenter) {
          throw new Error(`Element ${entry.ref} has no screen frame for fallback click.`);
        }
        const label = entry.label ? `${entry.role} "${entry.label}"` : entry.ref;
        recordAction(call, 'screen', `${count === 2 ? 'Double-click' : button === 'right' ? 'Right-click' : 'Click'} ${label}`);
        if (count >= 2 || physical) {
          const focused = await ensureTargetAppFocused(entry, call);
          if (focused) await abortableSleep(25, call.signal);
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
          label: entry.label,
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
      } else if (hasDisplayId) {
        if (wantAx) {
          const { activePid, windows } = await fetchLiveWindows(call);
          targetWindow = pickTargetWindow(windows, activePid, { displayId: opts.displayId });
        }
      } else {
        const { activePid, windows } = await fetchLiveWindows(call);
        if (opts?.preferWindowId !== undefined && opts?.preferWindowId !== null) {
          const byId = pickTargetWindow(windows, activePid, { windowId: opts.preferWindowId });
          if (byId) {
            targetWindow = byId;
          } else {
            // Preferred window closed: follow the currently active app first so closing a
            // modal/picker doesn't jump to an unrelated background window of preferApp.
            const activeWin = pickTargetWindow(windows, activePid);
            const preferAppWin =
              typeof opts.preferApp === 'string' && opts.preferApp.trim()
                ? pickTargetWindow(windows, activePid, { app: opts.preferApp })
                : null;
            targetWindow =
              (preferAppWin && activePid !== null && preferAppWin.pid === activePid ? preferAppWin : null) ??
              activeWin ??
              preferAppWin;
          }
        } else {
          targetWindow = pickTargetWindow(windows, activePid);
        }
      }

      if (opts?.ephemeral !== true && targetWindow) {
        session.lastWindow = targetWindow;
        if (!wantScreenshot && session.captureMeta) {
          const lb = session.captureMeta.logicalBounds;
          const wb = targetWindow.bounds;
          const boundsDrifted = Boolean(
            lb &&
              wb &&
              (Math.abs(lb.x - wb.x) > 2 ||
                Math.abs(lb.y - wb.y) > 2 ||
                Math.abs(lb.width - wb.width) > 2 ||
                Math.abs(lb.height - wb.height) > 2)
          );
          if (session.captureMeta.windowId !== targetWindow.windowId || boundsDrifted) {
            session.captureMeta = null;
          }
        }
      }

      const prevSnapshot = opts?.diff === true ? session.refStore.getLatestSnapshot() : null;
      const captureTarget = hasDisplayId
        ? { displayId: opts.displayId }
        : targetWindow
          ? { windowId: targetWindow.windowId }
          : {};

      // Run screenshot capture and AX tree read concurrently to cut snapshot latency in half.
      const capturePromise = wantScreenshot
        ? doCapture(call, {
            ...captureTarget,
            region: opts?.region,
            regionSpace: opts?.regionSpace,
            maxEdge: opts?.maxEdge,
            format: opts?.format,
            quality: opts?.quality,
          })
        : Promise.resolve(null);

      const axPromise =
        wantAx && targetWindow
          ? driver.ax({
              pid: targetWindow.pid,
              windowId: targetWindow.windowId,
              windowBounds: targetWindow.bounds,
              title: targetWindow.title || undefined,
              maxNodes: opts?.maxNodes,
              maxDepth: opts?.maxDepth,
              deadlineMs: opts?.deadlineMs,
              interactiveOnly: opts?.interactiveOnly === true,
              visibleOnly: opts?.visibleOnly === true,
              includePopups: opts?.includePopups !== false,
              signal: call.signal,
            })
          : Promise.resolve(null);

      const [shot, axRes] = await Promise.all([capturePromise, axPromise]);
      assertActive(call);

      const notes = [];
      if (shot?.suppressed && shot.warning) {
        notes.push(shot.warning);
      }
      if (targetWindow && isChromiumBrowserWindow(targetWindow) && isChromeBridgeConnected()) {
        notes.push(
          '(Tip: Durango Browser Bridge is connected to Chrome — prefer `browser_*` tools like `browser_fill`, `browser_upload`, `browser_batch`, `browser_run` for web pages; use `computer_*` only for native OS dialogs.)'
        );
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
          ...(opts?.includeItems === true ? { items: [] } : {}),
          window: targetWindow ? { ...targetWindow } : null,
          image:
            shot && !shot.suppressed
              ? { width: shot.width, height: shot.height, logicalBounds: shot.logicalBounds, mimeType: shot.mimeType }
              : null,
          ...(shot?.suppressed ? { screenshotSuppressed: true, warning: shot.warning } : {}),
        };
      }

      // Scrub secrets BEFORE buildAxSnapshot truncates values to VALUE_MAX / maxChars.
      let scrubbedNodes = redactSecrets(axRes.nodes, { alsoValues: call.usedSecrets });
      const scrubbedTitle = redactSecrets(axRes.title || targetWindow.title, { alsoValues: call.usedSecrets });

      // Optional / auto Vision OCR fusion when AX tree is sparse (canvas/Electron/Figma/PDF)
      const wantOcr = opts?.ocr === true || (opts?.ocr === 'auto' && Array.isArray(scrubbedNodes) && scrubbedNodes.length < 6);
      let ocrUsed = false;
      if (
        wantOcr &&
        typeof driver.ocr === 'function' &&
        !checkSensitiveCapture({ windowId: targetWindow.windowId })
      ) {
        try {
          const ocrRes = await driver.ocr({
            windowId: targetWindow.windowId,
            fast: opts?.ocrFast !== false,
            maxAgeMs: 500,
            signal: call.signal,
          });
          assertActive(call);
          if (ocrRes?.ok && Array.isArray(ocrRes.items) && ocrRes.items.length > 0) {
            const scrubbedOcr = redactSecrets(ocrRes.items, { alsoValues: call.usedSecrets });
            scrubbedNodes = mergeOcrNodes(scrubbedNodes, scrubbedOcr);
            ocrUsed = true;
          }
        } catch (err) {
          if (call.signal?.aborted) throw err;
        }
      }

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
        visibleOnly: opts?.visibleOnly === true,
        maxChars: opts?.maxChars,
        refStore: session.refStore,
        ephemeral: opts?.ephemeral === true,
        carryForwardFrom: opts?.diff === true && prevSnapshot && opts?.ephemeral !== true ? prevSnapshot : null,
        notes,
      });

      let renderedText = snap.text;
      let isDiff = false;
      if (opts?.diff === true && prevSnapshot && opts?.ephemeral !== true) {
        const diffed = diffAxSnapshots(prevSnapshot, snap, { maxChars: opts?.maxChars });
        renderedText = diffed.text;
        isDiff = diffed.isDiff;
      }

      return {
        text: renderedText,
        fullText: snap.text,
        isDiff,
        ocrUsed,
        refs: snap.refs.map(summarizeRef),
        ...(opts?.includeItems === true ? { items: snap.items } : {}),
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
          const rawNameStr = typeof opts.name === 'string' && opts.name.trim().length > 0 ? opts.name.trim() : null;
          const rawAppStr = typeof opts.app === 'string' && opts.app.trim().length > 0 ? opts.app.trim() : null;
          if (rawNameStr && rawAppStr && normalizeAppToken(rawNameStr) !== normalizeAppToken(rawAppStr)) {
            throw new Error(`Ambiguous computer.app target: name "${rawNameStr}" conflicts with app "${rawAppStr}".`);
          }
          if (!rawNameStr && rawAppStr) {
            opts.name = rawAppStr;
          }
          delete opts.app;
          if (settings.scopeMode === 'allowed-apps') {
            const hasWindowId = opts.windowId !== undefined && opts.windowId !== null;
            const hasPid = opts.pid !== undefined && opts.pid !== null;
            const hasName = typeof opts.name === 'string' && opts.name.trim().length > 0;
            const hasBundleId = typeof opts.bundleId === 'string' && opts.bundleId.trim().length > 0;

            if (hasWindowId && normalizedAction !== 'focus-window') {
              throwScopeDenied(
                `windowId is only supported for action "focus-window" in Allowed apps mode (got "${normalizedAction}").`
              );
            }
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
          const res = await driver.app(withAllowedApps(opts, settings), { signal: call.signal });
          assertActive(call);
          session.lastWindow = null;
          session.captureMeta = null;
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
          const start = await resolveTargetWithSemantics(call, from, {
            windowId: opts?.windowId ?? from?.windowId,
            app: opts?.app ?? from?.app,
          });
          const end = await resolveTargetWithSemantics(call, to, {
            windowId: opts?.windowId ?? to?.windowId,
            app: opts?.app ?? to?.app,
          });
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
            !isSemanticQueryTarget(targetOrCoords) &&
            (targetOrCoords.direction !== undefined ||
              isFiniteNumber(targetOrCoords.dx) ||
              isFiniteNumber(targetOrCoords.dy) ||
              targetOrCoords.intoView === true)
          ) {
            options = targetOrCoords;
            target = null;
          }
          const resolved = await resolveTargetWithSemantics(call, target, { allowNull: true });
          if (resolved?.kind === 'ref' && options?.intoView === true) {
            await verifyLiveRefScope(resolved.entry, settings, call);
            recordAction(call, 'background', `Scroll into view ${resolved.entry.label || resolved.entry.ref}`);
            const updated = await ensureRefScrolledIntoView({ ...resolved.entry, offscreen: true }, call, settings, {
              throwOnError: true,
            });
            return {
              ok: true,
              method: 'ax-scroll-into-view',
              ref: updated.ref,
              frame: updated.frame,
            };
          }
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
          const _retriedSemantic = opts?._retriedSemantic === true;
          const settings = assertMutating(call);
          const { text: resolvedText, usedSecret } = resolveSecretInput(call, textOrSecretRef);
          let entry = null;
          let resolvedSemanticFromCache = false;
          if (opts?.ref) {
            entry = session.refStore.resolve(opts.ref);
            await verifyLiveRefScope(entry, settings, call);
          } else if (opts?.query !== undefined || opts?.name !== undefined || opts?.role !== undefined || opts?.title !== undefined) {
            const resolved = await resolveTargetWithSemantics(
              call,
              {
                query: opts.query,
                name: opts.name,
                title: opts.title,
                role: opts.role,
                editable: opts.editable,
                nth: opts.nth,
                windowId: opts.windowId,
                app: opts.app,
              },
              { forceFresh: _retriedSemantic }
            );
            entry = resolved.entry;
            resolvedSemanticFromCache = resolved.semantic === true && resolved.fromCache === true;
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

          let markedSensitive = false;
          const noteSensitiveIfNeeded = () => {
            if (!usedSecret || isPasswordField) return false;
            if (!markedSensitive) {
              if (!entry) {
                markWindowSensitive({ windowId: null, app: '' });
              } else {
                markWindowSensitive({
                  windowId: entry.windowId ?? null,
                  app: entry.app ?? '',
                });
              }
              markedSensitive = true;
            }
            return true;
          };

          const canAxSetValue =
            entry &&
            entry.source !== 'ocr' &&
            entry.editable &&
            opts?.paste !== true &&
            opts?.physical !== true &&
            (entry.popup === true
              ? Number.isInteger(entry.handleId)
              : (Array.isArray(entry.path) && entry.path.length > 0) || Number.isInteger(entry.handleId));

          if (canAxSetValue) {
            let nextValue = resolvedText;
            let skipAxSetValue = false;

            if (opts?.clear === false) {
              // Never reconstruct replacement text from the 200-char truncated `entry.value`.
              if (typeof driver.axGetValue === 'function') {
                const valRes = await driver.axGetValue(
                  withAllowedApps(
                    {
                      handleId: entry.handleId,
                      pid: entry.pid,
                      windowId: entry.windowId,
                      windowBounds: entry.windowBounds,
                      title: entry.title || undefined,
                      path: entry.path,
                      expectedRole: entry.rawRole,
                      expectedTitle: entry.titleText || entry.label || undefined,
                      popup: entry.popup === true,
                    },
                    settings
                  ),
                  { signal: call.signal }
                );
                assertActive(call);
                if (valRes?.stale === true) {
                  if (resolvedSemanticFromCache && !_retriedSemantic) {
                    return dispatchRpc(call, 'type', [textOrSecretRef, { ...opts, _retriedSemantic: true }]);
                  }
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
              noteSensitiveIfNeeded();
              recordAction(call, 'background', `Set value on ${entry.role} "${entry.label || entry.ref}"`);
              const axRes = await driver.axSetValue(
                withAllowedApps(
                  {
                    handleId: entry.handleId,
                    pid: entry.pid,
                    windowId: entry.windowId,
                    windowBounds: entry.windowBounds,
                    title: entry.title || undefined,
                    path: entry.path,
                    expectedRole: entry.rawRole,
                    expectedTitle: entry.titleText || entry.label || undefined,
                    popup: entry.popup === true,
                    value: nextValue,
                  },
                  settings
                ),
                { signal: call.signal }
              );
              assertActive(call);
              if (axRes?.ok) {
                let submitMethod = null;
                if (opts?.submit === true) {
                  const supportsAxConfirm = Array.isArray(entry.actions) && entry.actions.includes('AXConfirm');
                  const confirmed = supportsAxConfirm
                    ? await driver.axAction(
                        withAllowedApps(
                          {
                            handleId: entry.handleId,
                            pid: entry.pid,
                            windowId: entry.windowId,
                            windowBounds: entry.windowBounds,
                            title: entry.title || undefined,
                            path: entry.path,
                            expectedRole: entry.rawRole,
                            expectedTitle: entry.titleText || entry.label || undefined,
                            popup: entry.popup === true,
                            action: 'AXConfirm',
                          },
                          settings
                        ),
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
                    if (focused) await abortableSleep(25, call.signal);
                    if (entry.logicalCenter) {
                      await driver.input(
                        withAllowedApps(
                          { op: 'click', x: entry.logicalCenter.x, y: entry.logicalCenter.y, button: 'left', count: 1 },
                          settings
                        ),
                        { signal: call.signal }
                      );
                      await abortableSleep(25, call.signal);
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
                if (resolvedSemanticFromCache && !_retriedSemantic) {
                  return dispatchRpc(call, 'type', [textOrSecretRef, { ...opts, _retriedSemantic: true }]);
                }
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

          if (entry?.offscreen) {
            entry = await ensureRefScrolledIntoView(entry, call, settings);
          }

          const shouldUsePaste =
            opts?.paste === true ||
            (!usedSecret &&
              opts?.paste !== false &&
              opts?.physical !== true &&
              (resolvedText.length >= AUTO_PASTE_MIN_LENGTH || /[\r\n]/.test(resolvedText)) &&
              typeof driver.clipboardGet === 'function' &&
              typeof driver.clipboardSet === 'function');

          noteSensitiveIfNeeded();
          recordAction(call, 'screen', usedSecret ? 'Type [secret]' : `Type ${resolvedText.length} chars`);

          // Fast path: execute focus + click + clear + paste/type + submit in ONE native daemon RPC.
          if (
            typeof driver.inputBatch === 'function' &&
            typeof driver.isDaemonRunning === 'function' &&
            driver.isDaemonRunning() &&
            !usedSecret
          ) {
            const batchSteps = [];
            if (Number.isInteger(entry?.windowId) && entry.windowId > 0 && entry.popup !== true) {
              batchSteps.push({ op: 'focus-window', windowId: entry.windowId });
              batchSteps.push({ op: 'sleep', ms: 30 });
            } else if (entry?.pid) {
              batchSteps.push({ op: 'focus', pid: entry.pid });
              batchSteps.push({ op: 'sleep', ms: 30 });
            }
            if (entry?.logicalCenter) {
              batchSteps.push({ op: 'click', x: entry.logicalCenter.x, y: entry.logicalCenter.y, button: 'left', count: 1 });
              batchSteps.push({ op: 'sleep', ms: 20 });
            }
            if (opts?.clear === true) {
              batchSteps.push({ op: 'press', key: 'a', modifiers: ['cmd'] });
              batchSteps.push({ op: 'sleep', ms: 15 });
              batchSteps.push({ op: 'press', key: 'Backspace', modifiers: [] });
              batchSteps.push({ op: 'sleep', ms: 15 });
            }
            if (shouldUsePaste) {
              batchSteps.push({ op: 'paste', text: resolvedText });
            } else {
              batchSteps.push({
                op: 'type',
                text: resolvedText,
                ...(Number.isFinite(opts?.delayMs) ? { delayMs: opts.delayMs } : {}),
              });
            }
            if (opts?.submit === true) {
              batchSteps.push({ op: 'sleep', ms: 20 });
              batchSteps.push({ op: 'press', key: 'Enter', modifiers: [] });
            }
            const batchRes = await driver.inputBatch(
              withAllowedApps({ steps: batchSteps }, settings),
              { signal: call.signal }
            );
            assertActive(call);
            if (!batchRes?.ok) {
              throw new Error(batchRes?.error || 'inputBatch failed.');
            }
            return {
              ok: true,
              method: shouldUsePaste ? 'paste' : 'cgevent',
              batched: true,
              ...(entry ? { ref: entry.ref } : {}),
              length: resolvedText.length,
              secret: usedSecret,
              ...(markedSensitive ? { sensitiveWindowWarning: true } : {}),
            };
          }

          if (entry) {
            const focused = await ensureTargetAppFocused(entry, call);
            if (focused) await abortableSleep(25, call.signal);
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
            await abortableSleep(25, call.signal);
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
          if (shouldUsePaste) {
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
                await abortableSleep(180, call.signal);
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

          if (opts?.submit === true) {
            await abortableSleep(25, call.signal);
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

        case 'fill': {
          const fields = args[0];
          const opts = args[1] ?? {};
          assertMutating(call);
          if (!Array.isArray(fields) || fields.length === 0) {
            throw new Error('computer.fill requires a non-empty array of field specs.');
          }
          const results = [];
          for (const field of fields) {
            if (!field || typeof field !== 'object') {
              throw new Error('Each field in computer.fill must be an object.');
            }
            const hasTarget = Boolean(
              (typeof field.ref === 'string' && field.ref.trim()) ||
                field.query !== undefined ||
                field.name !== undefined ||
                field.title !== undefined ||
                field.role !== undefined
            );
            if (!hasTarget) {
              throw new Error(
                'Each field in computer.fill must specify a target (`ref`, `query`, `name`, `title`, or `role`).'
              );
            }
            const value = field.value ?? field.text ?? '';
            const typeOpts = {
              ...(field.ref ? { ref: field.ref } : {}),
              ...(field.query !== undefined ? { query: field.query } : {}),
              ...(field.name !== undefined ? { name: field.name } : {}),
              ...(field.title !== undefined ? { title: field.title } : {}),
              ...(field.role !== undefined ? { role: field.role } : {}),
              ...(typeof field.editable === 'boolean' ? { editable: field.editable } : {}),
              ...(Number.isInteger(field.nth) ? { nth: field.nth } : {}),
              ...(field.windowId !== undefined
                ? { windowId: field.windowId }
                : opts?.windowId !== undefined
                  ? { windowId: opts.windowId }
                  : {}),
              ...(field.app !== undefined
                ? { app: field.app }
                : opts?.app !== undefined
                  ? { app: opts.app }
                  : {}),
              ...(Number.isFinite(field.delayMs)
                ? { delayMs: field.delayMs }
                : Number.isFinite(opts?.delayMs)
                  ? { delayMs: opts.delayMs }
                  : {}),
              clear: field.clear !== false,
              ...(field.paste !== undefined ? { paste: field.paste } : {}),
              ...(field.physical === true ? { physical: true } : {}),
              ...(field.submit === true ? { submit: true } : {}),
            };
            const res = await dispatchRpc(call, 'type', [String(value), typeOpts]);
            results.push(res);
          }
          let submitResult = null;
          if (typeof opts?.submitRef === 'string' && opts.submitRef.trim()) {
            submitResult = await doClick(call, opts.submitRef.trim(), {
              windowId: opts?.windowId,
              app: opts?.app,
            });
          } else if (opts?.submitQuery !== undefined && opts.submitQuery !== null) {
            submitResult = await doClick(call, opts.submitQuery, {
              windowId: opts?.windowId,
              app: opts?.app,
            });
          } else if (opts?.submit === true && !fields[fields.length - 1]?.submit) {
            await dispatchRpc(call, 'press', ['Enter']);
          }
          return {
            ok: true,
            filled: results.length,
            results,
            ...(submitResult ? { submitResult } : {}),
          };
        }

        case 'select': {
          const target = args[0];
          const value = args[1];
          const opts = args[2] ?? {};
          assertMutating(call);
          const optionText = String(value ?? '').trim();
          if (!optionText) throw new Error('computer.select requires an option value/label to select.');

          const clickRes = await doClick(call, target, {
            physical: opts?.physical === true,
            windowId: opts?.windowId,
            app: opts?.app,
          });
          await abortableSleep(Number.isFinite(opts?.delayMs) ? opts.delayMs : 150, call.signal);
          await doSnapshot(call, {
            ...(opts?.windowId !== undefined && opts?.windowId !== null
              ? { windowId: opts.windowId }
              : !opts?.app && session.lastWindow?.windowId
                ? { preferWindowId: session.lastWindow.windowId, preferApp: session.lastWindow.app }
                : {}),
            app: opts?.app,
            ax: true,
            screenshot: false,
            includePopups: true,
          });
          const latest = session.refStore.getLatestSnapshot();
          const popupHits = resolveSemanticTarget(latest, { query: optionText, popup: true });
          const menuRoleHits =
            popupHits.length > 0
              ? popupHits
              : resolveSemanticTarget(latest, { query: optionText, role: 'menu-item|list-item|row|cell' });
          const hits = menuRoleHits.length > 0 ? menuRoleHits : resolveSemanticTarget(latest, { query: optionText });
          if (hits.length === 0) {
            // Fallback: type the option prefix + Enter (works on native macOS PopUpButton & HTML select)
            await dispatchRpc(call, 'type', [optionText, { physical: true, submit: true }]);
            return { ok: true, method: 'type-select', opened: clickRes, selected: optionText };
          }
          const pickRes = await doClick(call, hits[0].ref, { physical: opts?.physical === true });
          return { ok: true, method: 'popup-click', opened: clickRes, selected: hits[0].label, click: pickRes };
        }

        case 'menu': {
          const menuPath = args[0];
          const opts = args[1] ?? {};
          const settings = assertMutating(call);
          const pathList = Array.isArray(menuPath)
            ? menuPath.map((s) => String(s).trim()).filter(Boolean)
            : typeof menuPath === 'string'
              ? menuPath.split('>').map((s) => s.trim()).filter(Boolean)
              : [];
          if (pathList.length === 0) {
            throw new Error('computer.menu requires a menu path array (e.g. ["File", "Save…"]).');
          }
          if (typeof driver.menu !== 'function') {
            throw new Error('Native menu bar automation is not supported by this helper driver.');
          }
          const explicitPid = Number.isInteger(opts?.pid) ? opts.pid : undefined;
          const explicitBundleId =
            typeof opts?.bundleId === 'string' && opts.bundleId.trim() ? opts.bundleId.trim() : undefined;
          const rawOptName = typeof opts?.name === 'string' && opts.name.trim() ? opts.name.trim() : undefined;
          const rawOptApp = typeof opts?.app === 'string' && opts.app.trim() ? opts.app.trim() : undefined;
          if (rawOptName && rawOptApp && normalizeAppToken(rawOptName) !== normalizeAppToken(rawOptApp)) {
            throw new Error(`Ambiguous computer.menu target: name "${rawOptName}" conflicts with app "${rawOptApp}".`);
          }
          const explicitName = rawOptName ?? rawOptApp;
          const hasExplicitTarget =
            explicitPid !== undefined || explicitBundleId !== undefined || explicitName !== undefined;

          const pid = hasExplicitTarget ? explicitPid : session.lastWindow?.pid;
          const bundleId = hasExplicitTarget ? explicitBundleId : session.lastWindow?.bundleId;
          const name = hasExplicitTarget ? explicitName : session.lastWindow?.app;

          if (settings.scopeMode === 'allowed-apps') {
            if (pid === undefined && !bundleId && !name) {
              throwScopeDenied('computer.menu requires an allowed target app in Allowed apps mode.');
            }
            if (name) assertAllowedDescriptor({ app: name }, settings);
            if (bundleId) assertAllowedDescriptor({ bundleId }, settings);
            const { windows } = await fetchLiveWindows(call);
            if (pid !== undefined) {
              const match = windows.find((w) => w.pid === pid);
              if (!match) {
                throwScopeDenied(
                  `Cannot verify target pid ${pid} for computer.menu in Allowed apps mode (not found).`
                );
              }
              assertAllowedDescriptor({ app: match.app, bundleId: match.bundleId }, settings);
              if (name && normalizeAppToken(match.app) !== normalizeAppToken(name)) {
                throwScopeDenied(
                  `Ambiguous computer.menu target: name "${name}" does not match pid ${pid} (${match.app}).`
                );
              }
              if (bundleId && match.bundleId && match.bundleId.toLowerCase() !== bundleId.toLowerCase()) {
                throwScopeDenied(
                  `Ambiguous computer.menu target: bundleId "${bundleId}" does not match pid ${pid} (${match.bundleId}).`
                );
              }
            } else {
              const liveMatch = windows.find(
                (w) =>
                  (bundleId && w.bundleId && w.bundleId.toLowerCase() === bundleId.toLowerCase()) ||
                  (name && normalizeAppToken(w.app) === normalizeAppToken(name))
              );
              if (!liveMatch) {
                throwScopeDenied(
                  `Cannot verify target app "${name || bundleId}" for computer.menu in Allowed apps mode (not running).`
                );
              }
              assertAllowedDescriptor({ app: liveMatch.app, bundleId: liveMatch.bundleId }, settings);
              if (name && bundleId) {
                const byName = windows.find((w) => normalizeAppToken(w.app) === normalizeAppToken(name));
                const byBundle = windows.find(
                  (w) => w.bundleId && w.bundleId.toLowerCase() === bundleId.toLowerCase()
                );
                if (byName && byBundle && !sameAppIdentity(byName, byBundle)) {
                  throwScopeDenied(
                    `Ambiguous computer.menu target: name "${name}" and bundleId "${bundleId}" refer to different apps.`
                  );
                }
              }
            }
          }
          recordAction(call, 'background', `Menu ${pathList.join(' → ')}`);
          const res = await driver.menu(
            withAllowedApps({ pid, bundleId, name, path: pathList }, settings),
            { signal: call.signal }
          );
          assertActive(call);
          return { ok: true, path: pathList, ...(res && typeof res === 'object' ? res : {}) };
        }

        case 'selectFile': {
          const rawPaths = args[0];
          const opts = args[1] ?? {};
          const settings = assertMutating(call);
          const paths = Array.isArray(rawPaths) ? rawPaths.map(String).filter(Boolean) : rawPaths ? [String(rawPaths)] : [];
          if (paths.length === 0) {
            throw new Error('computer.selectFile requires a file path or array of paths.');
          }
          if (typeof driver.selectFile !== 'function') {
            throw new Error('Native file picker automation is not supported by this helper driver.');
          }
          const pid = Number.isInteger(opts?.pid) ? opts.pid : undefined;
          const windowId = Number.isInteger(opts?.windowId) ? opts.windowId : undefined;
          const bundleId =
            typeof opts?.bundleId === 'string' && opts.bundleId.trim() ? opts.bundleId.trim() : undefined;
          const rawOptName = typeof opts?.name === 'string' && opts.name.trim() ? opts.name.trim() : undefined;
          const rawOptApp = typeof opts?.app === 'string' && opts.app.trim() ? opts.app.trim() : undefined;
          if (rawOptName && rawOptApp && normalizeAppToken(rawOptName) !== normalizeAppToken(rawOptApp)) {
            throw new Error(
              `Ambiguous computer.selectFile target: name "${rawOptName}" conflicts with app "${rawOptApp}".`
            );
          }
          const name = rawOptName ?? rawOptApp;
          if (settings.scopeMode === 'allowed-apps') {
            if (name) assertAllowedDescriptor({ app: name }, settings);
            if (bundleId) assertAllowedDescriptor({ bundleId }, settings);
            if (pid !== undefined || windowId !== undefined || name !== undefined || bundleId !== undefined) {
              const { windows } = await fetchLiveWindows(call);
              if (pid !== undefined || windowId !== undefined) {
                const match = windows.find((w) => (windowId !== undefined ? w.windowId === windowId : w.pid === pid));
                if (!match) {
                  throwScopeDenied(
                    `Cannot verify target ${windowId !== undefined ? `window #${windowId}` : `pid ${pid}`} for computer.selectFile in Allowed apps mode (not found).`
                  );
                }
                if (windowId !== undefined && pid !== undefined && match.pid !== pid) {
                  throwScopeDenied(
                    `Ambiguous computer.selectFile target: window #${windowId} belongs to pid ${match.pid}, not ${pid}.`
                  );
                }
                if (name && normalizeAppToken(match.app) !== normalizeAppToken(name)) {
                  throwScopeDenied(
                    `Ambiguous computer.selectFile target: name "${name}" does not match ${windowId !== undefined ? `window #${windowId}` : `pid ${pid}`} (${match.app}).`
                  );
                }
                if (bundleId && match.bundleId && match.bundleId.toLowerCase() !== bundleId.toLowerCase()) {
                  throwScopeDenied(
                    `Ambiguous computer.selectFile target: bundleId "${bundleId}" does not match ${windowId !== undefined ? `window #${windowId}` : `pid ${pid}`} (${match.bundleId}).`
                  );
                }
                assertAllowedDescriptor({ app: match.app, bundleId: match.bundleId }, settings);
              } else {
                const liveMatch = windows.find(
                  (w) =>
                    (bundleId && w.bundleId && w.bundleId.toLowerCase() === bundleId.toLowerCase()) ||
                    (name && normalizeAppToken(w.app) === normalizeAppToken(name))
                );
                if (!liveMatch) {
                  throwScopeDenied(
                    `Cannot verify target app "${name || bundleId}" for computer.selectFile in Allowed apps mode (not running).`
                  );
                }
                assertAllowedDescriptor({ app: liveMatch.app, bundleId: liveMatch.bundleId }, settings);
                if (name && bundleId) {
                  const nameMatchesLive = normalizeAppToken(liveMatch.app) === normalizeAppToken(name);
                  const bundleMatchesLive =
                    !liveMatch.bundleId || liveMatch.bundleId.toLowerCase() === bundleId.toLowerCase();
                  if (!nameMatchesLive || !bundleMatchesLive) {
                    throwScopeDenied(
                      `Ambiguous computer.selectFile target: name "${name}" and bundleId "${bundleId}" do not refer to the same app (${liveMatch.app}${liveMatch.bundleId ? ` / ${liveMatch.bundleId}` : ''}).`
                    );
                  }
                  const byName = windows.find((w) => normalizeAppToken(w.app) === normalizeAppToken(name));
                  const byBundle = windows.find(
                    (w) => w.bundleId && w.bundleId.toLowerCase() === bundleId.toLowerCase()
                  );
                  if (byName && byBundle && !sameAppIdentity(byName, byBundle)) {
                    throwScopeDenied(
                      `Ambiguous computer.selectFile target: name "${name}" and bundleId "${bundleId}" refer to different apps.`
                    );
                  }
                }
              }
            } else {
              await verifyLiveActiveAppScope(settings, call);
            }
          }
          recordAction(call, 'screen', `Select file ${path.basename(paths[0])}`);
          const res = await driver.selectFile(
            withAllowedApps(
              {
                paths,
                ...(pid !== undefined ? { pid } : {}),
                ...(windowId !== undefined ? { windowId } : {}),
                ...(bundleId !== undefined ? { bundleId } : {}),
                ...(name !== undefined ? { name } : {}),
              },
              settings
            ),
            { signal: call.signal }
          );
          assertActive(call);
          return { ok: true, paths, ...(res && typeof res === 'object' ? res : {}) };
        }

        case 'ocr': {
          const opts = args[0] ?? {};
          assertActive(call);
          if (typeof driver.ocr !== 'function') {
            throw new Error('Vision OCR is not supported by this helper driver.');
          }
          const hasWindowId = opts?.windowId !== undefined && opts?.windowId !== null;
          const hasDisplayId = opts?.displayId !== undefined && opts?.displayId !== null;
          if (hasWindowId && hasDisplayId) {
            throw new Error('Specify either `windowId` or `displayId` for ocr, not both.');
          }
          const windowId = hasDisplayId ? undefined : (hasWindowId ? opts.windowId : session.lastWindow?.windowId);
          const displayId = hasDisplayId ? opts.displayId : undefined;
          const settings = normalizeDesktopControlSettings(getSettings());
          if (settings.scopeMode === 'allowed-apps') {
            await verifyLiveWindowOrDisplayScope({ windowId, displayId }, settings, call, 'OCR');
          }
          const sensitive = checkSensitiveCapture({ windowId, displayId });
          if (sensitive) {
            return { ok: false, suppressed: true, warning: sensitive, items: [] };
          }
          const res = await driver.ocr({
            windowId,
            displayId,
            region: opts?.region,
            regionSpace: opts?.regionSpace,
            fast: opts?.fast !== false,
            maxAgeMs: opts?.maxAgeMs ?? 250,
            signal: call.signal,
          });
          assertActive(call);
          const scrubbedItems = redactSecrets(res?.items ?? [], { alsoValues: call.usedSecrets });
          return { ok: true, items: scrubbedItems, logicalBounds: res?.logicalBounds ?? null };
        }

        case 'locate': {
          const description = args[0];
          const opts = args[1] ?? {};
          assertActive(call);
          const queryText = String(description ?? '').trim();
          if (!queryText) throw new Error('computer.locate requires a non-empty target description.');
          const hasWindowId = opts?.windowId !== undefined && opts?.windowId !== null;
          const hasDisplayId = opts?.displayId !== undefined && opts?.displayId !== null;
          const hasApp = typeof opts?.app === 'string' && opts.app.trim().length > 0;
          if (hasWindowId && hasDisplayId) {
            throw new Error('Specify either `windowId` or `displayId` for locate, not both.');
          }
          let targetWindowId = hasDisplayId ? undefined : (hasWindowId ? opts.windowId : session.lastWindow?.windowId);
          const targetDisplayId = hasDisplayId ? opts.displayId : undefined;
          if (hasApp && !hasWindowId && !hasDisplayId) {
            const { activePid, windows } = await fetchLiveWindows(call, { app: opts.app });
            const matchedWin = pickTargetWindow(windows, activePid, { app: opts.app });
            if (!matchedWin) {
              throw new Error(`No visible window found for app "${opts.app.trim()}".`);
            }
            targetWindowId = matchedWin.windowId;
          }
          const settings = normalizeDesktopControlSettings(getSettings());
          if (typeof locateTarget !== 'function') {
            if (settings.scopeMode === 'allowed-apps') {
              if (hasWindowId || hasDisplayId || targetWindowId !== undefined) {
                await verifyLiveWindowOrDisplayScope(
                  { windowId: targetWindowId, displayId: targetDisplayId },
                  settings,
                  call,
                  'locate'
                );
              }
            }
            // Local AX + OCR fallback when no spatial grounder is injected
            let latest = session.refStore.getLatestSnapshot();
            const latestMatchesTarget = Boolean(
              latest && !hasDisplayId && targetWindowId !== undefined && latest.window?.windowId === targetWindowId
            );
            if (!latestMatchesTarget) {
              await doSnapshot(call, {
                windowId: targetWindowId,
                displayId: targetDisplayId,
                app: opts?.app,
                ax: true,
                screenshot: false,
                ocr: 'auto',
              });
              latest = session.refStore.getLatestSnapshot();
            }
            const hits = resolveSemanticTarget(latest, queryText);
            if (hits.length > 0 && hits[0].logicalCenter) {
              if (settings.scopeMode === 'allowed-apps') {
                await verifyLiveRefScope(hits[0], settings, call);
              }
              return {
                ok: true,
                found: true,
                source: hits[0].source || 'ax',
                ref: hits[0].ref,
                x: hits[0].logicalCenter.x,
                y: hits[0].logicalCenter.y,
                coordSpace: 'logical',
                label: hits[0].label,
                confidence: 0.95,
              };
            }
            return { ok: true, found: false, reason: 'not_found' };
          }
          if (settings.scopeMode === 'allowed-apps') {
            await verifyLiveWindowOrDisplayScope(
              { windowId: targetWindowId, displayId: targetDisplayId },
              settings,
              call,
              'locate'
            );
          }
          const isSensitive = Boolean(checkSensitiveCapture({ windowId: targetWindowId, displayId: targetDisplayId }));
          const latestSnap = session.refStore.getLatestSnapshot();
          const matchingSnapshot =
            !hasDisplayId && targetWindowId !== undefined && latestSnap?.window?.windowId === targetWindowId
              ? latestSnap
              : null;
          const located = await locateTarget({
            description: queryText,
            snapshot: matchingSnapshot,
            isSensitive,
            model: opts?.model ?? null,
            signal: call.signal,
            captureFrame: async () => {
              const shot = await doCapture(call, {
                ...(hasDisplayId ? { displayId: targetDisplayId } : targetWindowId !== undefined ? { windowId: targetWindowId } : {}),
                maxEdge: opts?.maxEdge ?? 1280,
                maxAgeMs: 250,
                attachToCall: false,
              });
              if (shot.suppressed) return null;
              return {
                data: shot.data,
                mimeType: shot.mimeType,
                imageWidth: shot.width,
                imageHeight: shot.height,
                logicalBounds: shot.logicalBounds,
              };
            },
            runOcr:
              !isSensitive && typeof driver.ocr === 'function'
                ? async () => {
                    const ocrRes = await driver.ocr({
                      ...(hasDisplayId ? { displayId: targetDisplayId } : targetWindowId !== undefined ? { windowId: targetWindowId } : {}),
                      fast: true,
                      maxAgeMs: 250,
                      signal: call.signal,
                    });
                    return Array.isArray(ocrRes?.items) ? redactSecrets(ocrRes.items, { alsoValues: call.usedSecrets }) : [];
                  }
                : null,
          });
          if (
            located &&
            typeof located === 'object' &&
            located.found === true &&
            isFiniteNumber(located.x) &&
            isFiniteNumber(located.y)
          ) {
            return { ...located, coordSpace: located.coordSpace ?? 'logical' };
          }
          return located;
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
          const waitApp =
            typeof opts?.app === 'string' && opts.app.trim()
              ? opts.app
              : isQueryObject && typeof matchOrFn.app === 'string' && matchOrFn.app.trim()
                ? matchOrFn.app
                : undefined;
          const axMatcher =
            isQueryObject && !isWindowWait
              ? (() => {
                  const copy = { ...matchOrFn };
                  delete copy.app;
                  return copy;
                })()
              : matchOrFn;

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
              // Poll ephemerally so failed waitFor checks don't wipe out refs held by the script.
              const waitSnapTarget =
                opts?.windowId !== undefined && opts?.windowId !== null
                  ? { windowId: opts.windowId }
                  : !waitApp && session.lastWindow?.windowId
                    ? { preferWindowId: session.lastWindow.windowId, preferApp: session.lastWindow.app }
                    : {};
              const polled = await doSnapshot(call, {
                ...waitSnapTarget,
                app: waitApp,
                ax: true,
                screenshot: false,
                ephemeral: true,
                includeItems: true,
              });
              const hits = resolveSemanticTarget(
                { refs: polled.refs, items: polled.items },
                axMatcher,
                { includeUnreferenced: true }
              );
              if (hits.length > 0) {
                // Commit fresh refs into refStore only once the match is found.
                await doSnapshot(call, {
                  ...waitSnapTarget,
                  app: waitApp,
                  ax: true,
                  screenshot: false,
                });
                const latest = session.refStore.getLatestSnapshot();
                const committedHits = resolveSemanticTarget(latest, axMatcher, { includeUnreferenced: true });
                if (committedHits.length > 0) {
                  return summarizeRef(committedHits[0]);
                }
              }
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
          const genBefore = session.refStore.generation;
          void Promise.resolve()
            .then(() => dispatchRpc(call, msg.method, Array.isArray(parsedArgs) ? parsedArgs : []))
            .then(
              (result) => {
                call.inFlightRpcs = Math.max(0, call.inFlightRpcs - 1);
                if (!session.activeCalls.has(call.callId) || !worker.isAlive()) return;
                const safeResult =
                  result === undefined ? undefined : redactSecrets(result, { alsoValues: call.usedSecrets });
                const includeRefs =
                  session.refStore.generation !== genBefore || msg.method === 'snapshot' || msg.method === 'waitFor';
                worker.send({
                  type: 'rpc-result',
                  callId: msg.callId,
                  rpcId: msg.rpcId,
                  ok: true,
                  valueJson: safeResult === undefined ? '' : JSON.stringify(safeResult),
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
    session.dispatchRpc = dispatchRpc;
    session.doSnapshot = doSnapshot;
    session.doCapture = doCapture;
    session.fetchLiveWindows = fetchLiveWindows;
    session.checkSensitiveCapture = checkSensitiveCapture;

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

  const runInSession = async (
    threadId,
    fn,
    { timeoutMs = DEFAULT_REPL_TIMEOUT_MS, accessMode = 'full-access', signal } = {}
  ) => {
    let session = getOrCreateSession(threadId, { reset: false });
    let releaseTurn;
    try {
      releaseTurn = await waitForQueueTurn(session, signal);
    } catch (err) {
      return { ok: false, error: err?.message ?? String(err), text: `Error: ${err?.message ?? String(err)}`, images: [] };
    }
    if (sessions.get(threadId) !== session) {
      releaseTurn();
      session = getOrCreateSession(threadId, { reset: false });
      try {
        releaseTurn = await waitForQueueTurn(session, signal);
      } catch (err) {
        return {
          ok: false,
          error: err?.message ?? String(err),
          text: `Error: ${err?.message ?? String(err)}`,
          images: [],
          tookOver: false,
        };
      }
    }
    const clampedTimeout = clampTimeout(timeoutMs);
    const callId = crypto.randomUUID();
    const abortController = new AbortController();
    let tookOver = false;
    let takeoverReason = null;
    const abortWith = (message, codeName) => {
      if (!abortController.signal.aborted) {
        const err = new Error(message);
        err.code = codeName;
        abortController.abort(err);
      }
    };
    const onExternalAbort = () =>
      abortWith(signal?.reason?.message || 'Desktop Control action cancelled.', signal?.reason?.code || 'ABORTED');
    if (signal?.aborted) onExternalAbort();
    else if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });

    const unsubscribeTakeover = takeover
      ? takeover.onTakeover((reason) => {
          tookOver = true;
          takeoverReason = reason;
          abortWith(`Paused: user took over (${reason}).`, 'TAKEOVER_PAUSED');
        })
      : () => {};

    const timeoutTimer = setTimeout(() => {
      abortWith(`Desktop Control timed out after ${clampedTimeout}ms.`, 'REPL_TIMEOUT');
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
      const value = await fn({
        session,
        call,
        signal: call.signal,
        dispatch: (method, args = []) => session.dispatchRpc(call, method, args),
        getSnapshot: async (opts = {}) => {
          const latest = session.refStore.getLatestSnapshot();
          const hasAppOpt = typeof opts?.app === 'string' && opts.app.trim().length > 0;
          if (
            opts.cached === true &&
            latest &&
            (!opts.windowId || latest.window?.windowId === opts.windowId) &&
            (!hasAppOpt || normalizeAppToken(latest.window?.app) === normalizeAppToken(opts.app))
          ) {
            return latest;
          }
          await session.doSnapshot(call, {
            ...(opts.windowId !== undefined && opts.windowId !== null
              ? { windowId: opts.windowId }
              : !hasAppOpt && session.lastWindow?.windowId
                ? { preferWindowId: session.lastWindow.windowId, preferApp: session.lastWindow.app }
                : {}),
            app: opts.app,
            ax: true,
            screenshot: opts.screenshot === true,
            ocr: opts.ocr,
            diff: opts.diff === true,
            interactiveOnly: opts.interactiveOnly === true,
            visibleOnly: opts.visibleOnly === true,
            maxChars: opts.maxChars,
          });
          return session.refStore.getLatestSnapshot();
        },
        getWindows: async (opts = {}) => {
          const { windows } = await session.fetchLiveWindows(call, opts);
          return windows;
        },
        captureFrame: async (opts = {}) => {
          const targetWinId = opts.windowId ?? session.lastWindow?.windowId;
          const shot = await session.doCapture(call, {
            ...(opts.displayId !== undefined ? { displayId: opts.displayId } : targetWinId ? { windowId: targetWinId } : {}),
            maxEdge: opts.maxEdge ?? 1280,
            maxAgeMs: opts.maxAgeMs ?? 250,
            attachToCall: false,
          });
          if (shot.suppressed) return null;
          return {
            data: shot.data,
            mimeType: shot.mimeType,
            imageWidth: shot.width,
            imageHeight: shot.height,
            logicalBounds: shot.logicalBounds,
          };
        },
        runOcr: async (opts = {}) => {
          const res = await session.dispatchRpc(call, 'ocr', [opts]);
          return Array.isArray(res?.items) ? res.items : [];
        },
        isSensitive: (opts = {}) => {
          const o = opts && typeof opts === 'object' ? opts : {};
          const winId = o.windowId ?? o.window?.windowId ?? session.lastWindow?.windowId;
          return Boolean(session.checkSensitiveCapture({ windowId: winId, displayId: o.displayId }));
        },
      });
      return redactSecrets(
        {
          ok: true,
          value,
          images: call.images,
          actionsPerformed: call.actionsPerformed,
          tookOver: false,
        },
        { alsoValues: call.usedSecrets }
      );
    } catch (error) {
      const isTakeover = tookOver || error?.code === 'TAKEOVER_PAUSED' || takeover?.isPaused === true;
      const errMsg = redactSecrets(error?.message ?? String(error), { alsoValues: call.usedSecrets });
      return redactSecrets(
        {
          ok: false,
          error: errMsg,
          errorCode: error?.code,
          text: isTakeover
            ? `Stopped (user takeover${takeoverReason ? `: ${takeoverReason}` : ''}): ${errMsg}`
            : `Error: ${errMsg}`,
          images: call.images,
          actionsPerformed: call.actionsPerformed,
          tookOver: isTakeover,
        },
        { alsoValues: call.usedSecrets }
      );
    } finally {
      clearTimeout(timeoutTimer);
      unsubscribeTakeover();
      if (signal) signal.removeEventListener('abort', onExternalAbort);
      if (!abortController.signal.aborted) {
        const endErr = new Error('Desktop Control invocation ended.');
        endErr.code = 'CALL_ENDED';
        abortController.abort(endErr);
      }
      session.activeCalls.delete(callId);
      releaseTurn();
    }
  };

  return {
    run,
    runInSession,
    getSession: (threadId) => sessions.get(threadId) ?? null,
    getOrCreateSession,
    disposeThread,
    disposeAll,
    get activeSessionCount() {
      return sessions.size;
    },
  };
};
