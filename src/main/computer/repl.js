// Sandboxed, persistent per-thread JS REPL (`computer_repl`) for native Computer Use.
// Runs agent scripts inside a hardened `node:vm` context with an async `computer`
// SDK that prioritizes background AX actions (zero cursor hijacking) with
// automatic fallback to tagged CGEvent physical input, instant user-takeover
// abort, and out-of-VM `dsr_…` secret-ref resolution + redaction.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { buildAxSnapshot, createAxRefStore, findNodes } from './ax-tree.js';
import { isFiniteNumber, rectCenter, resolveTargetPoint } from './coords.js';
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
const MAX_SLEEP_MS = 120_000;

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

/** Parses chords such as "Cmd+Shift+P", "Enter", or "Alt+Space" → `{ key, modifiers }`. */
export const parseKeyChord = (chord) => {
  const raw = String(chord ?? '').trim();
  if (!raw) throw new Error('Key chord must be a non-empty string (e.g. "Enter", "Cmd+Space").');
  const parts = raw === '+' ? ['+'] : raw.split(/\+(?!$)/).map((part) => part.trim());
  const rawKey = parts.pop();
  if (!rawKey) throw new Error(`Invalid key chord: "${raw}".`);
  const modifiers = [];
  for (const part of parts) {
    const mod = MODIFIER_ALIASES[part.toLowerCase()];
    if (!mod) throw new Error(`Unknown modifier "${part}" in key chord "${raw}".`);
    if (!modifiers.includes(mod)) modifiers.push(mod);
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

const safeFormatArg = (arg) => {
  if (typeof arg === 'string') return arg;
  if (arg === undefined) return 'undefined';
  if (arg === null) return 'null';
  if (typeof arg === 'number' || typeof arg === 'boolean' || typeof arg === 'bigint') return String(arg);
  if (arg instanceof Error) return arg.message || String(arg);
  try {
    const seen = new WeakSet();
    return JSON.stringify(
      arg,
      (_key, val) => {
        if (typeof val === 'bigint') return val.toString();
        if (val && typeof val === 'object') {
          if (seen.has(val)) return '[Circular]';
          seen.add(val);
        }
        return val;
      },
      2
    );
  } catch {
    return String(arg);
  }
};

const toPlainSerializable = (value) => {
  if (value === undefined) return undefined;
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  try {
    const seen = new WeakSet();
    return JSON.parse(
      JSON.stringify(value, (_key, val) => {
        if (typeof val === 'bigint') return val.toString();
        if (val instanceof Error) return { error: val.message };
        if (val && typeof val === 'object') {
          if (seen.has(val)) return '[Circular]';
          seen.add(val);
        }
        return val;
      })
    );
  } catch {
    return String(value);
  }
};

const summarizeRef = (entry) => ({
  ref: entry.ref,
  role: entry.role,
  label: entry.label,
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

const compileReplScript = (code) => {
  const trimmed = String(code ?? '').trim();
  if (!trimmed) {
    return new vm.Script('(async () => undefined)()', { filename: 'computer_repl.js' });
  }
  // Prefer expression form so single expressions like `await computer.displays()`
  // return their value without requiring an explicit `return`.
  try {
    return new vm.Script(`(async () => {\nreturn (\n${trimmed}\n);\n})()`, {
      filename: 'computer_repl.js',
    });
  } catch {
    return new vm.Script(`(async () => {\n${trimmed}\n})()`, {
      filename: 'computer_repl.js',
    });
  }
};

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

const pickTargetWindow = (windows, activePid, { windowId, app } = {}) => {
  if (!Array.isArray(windows) || windows.length === 0) return null;
  if (windowId !== undefined && windowId !== null) {
    return windows.find((w) => w.windowId === windowId) ?? null;
  }
  if (typeof app === 'string' && app.trim()) {
    const needle = app.trim().replace(/\.app$/i, '').toLowerCase();
    const exact = windows.find(
      (w) =>
        w.app.replace(/\.app$/i, '').toLowerCase() === needle ||
        w.bundleId.toLowerCase() === needle
    );
    if (exact) return exact;
    return (
      windows.find(
        (w) => w.app.toLowerCase().includes(needle) || w.bundleId.toLowerCase().includes(needle)
      ) ?? null
    );
  }
  const ordinary = windows.filter(
    (w) => (w.layer ?? 0) === 0 && w.onScreen !== false && w.bounds && w.bounds.width > 50 && w.bounds.height > 50
  );
  if (activePid !== null && activePid !== undefined) {
    const active = ordinary.find((w) => w.pid === activePid);
    if (active) return active;
  }
  return ordinary[0] ?? windows[0] ?? null;
};

/**
 * Creates a manager for per-thread persistent `computer_repl` sessions.
 */
export const createComputerReplManager = ({
  driver,
  takeover,
  getSettings = () => DEFAULT_DESKTOP_CONTROL_SETTINGS,
  screenshotsDirectory = null,
  onActivity = null,
} = {}) => {
  const sessions = new Map(); // threadId -> session

  const createSession = (threadId) => {
    const refStore = createAxRefStore();
    const session = {
      threadId,
      refStore,
      captureMeta: null,
      lastWindow: null,
      currentCall: null,
      context: null,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };

    const getCall = () => {
      if (!session.currentCall) {
        throw new Error('computer SDK can only be called during an active computer_repl invocation.');
      }
      return session.currentCall;
    };

    const assertActive = () => {
      const call = getCall();
      takeover?.assertCanAct({ signal: call.signal });
      if (call.signal.aborted) {
        const err = new Error(call.signal.reason?.message || 'computer_repl call aborted.');
        err.code = call.signal.reason?.code || 'ABORTED';
        throw err;
      }
    };

    const assertMutating = () => {
      assertActive();
      const call = getCall();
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

    const assertScope = async (targetDescriptor, settings) => {
      if (settings.scopeMode !== 'allowed-apps') return;
      let target = targetDescriptor;
      if (!target || (!target.app && !target.bundleId && !target.name)) {
        if (session.lastWindow && (session.lastWindow.app || session.lastWindow.bundleId)) {
          target = session.lastWindow;
        } else {
          const listing = await driver.windows({ signal: getCall().signal });
          const wins = normalizeWindowList(listing);
          target = pickTargetWindow(wins, listing.activePid);
        }
      }
      const check = checkAppScope(target, settings);
      if (!check.allowed) {
        const err = new Error(check.reason);
        err.code = 'APP_SCOPE_DENIED';
        throw err;
      }
    };

    const recordAction = (mode, summary) => {
      const call = getCall();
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

    const resolveSecretInput = (rawText) => {
      const text = String(rawText ?? '');
      if (!hasSecretRef(text)) return { text, usedSecret: false };
      const resolved = resolveSecretRefs(text, { threadId });
      if (!resolved.ok) {
        throw new Error(resolved.text);
      }
      const call = getCall();
      for (const value of resolved.values) {
        if (!call.usedSecrets.includes(value)) call.usedSecrets.push(value);
      }
      return { text: resolved.value, usedSecret: resolved.used > 0 };
    };

    const doCapture = async (opts = {}) => {
      assertActive();
      const call = getCall();
      const format = opts.format === 'png' ? 'png' : 'jpeg';
      const ext = format === 'png' ? 'png' : 'jpg';
      const dir = screenshotsDirectory || path.join(os.tmpdir(), 'durango-cua-captures');
      await fs.mkdir(dir, { recursive: true });
      const outPath = path.join(dir, `capture-${crypto.randomUUID()}.${ext}`);
      const res = await driver.capture({
        windowId: opts.windowId,
        displayId: opts.displayId,
        region: opts.region,
        maxEdge: opts.maxEdge ?? 1600,
        format,
        quality: opts.quality ?? 80,
        out: outPath,
        signal: call.signal,
      });
      assertActive();
      const image = await readCapturedImage(res, { removeAfterRead: !screenshotsDirectory });
      const captureMeta = {
        imageWidth: res.imageWidth,
        imageHeight: res.imageHeight,
        logicalBounds: res.logicalBounds,
        scale: res.scale ?? 1,
        windowId: res.windowId ?? opts.windowId ?? null,
        displayId: res.displayId ?? opts.displayId ?? null,
      };
      session.captureMeta = captureMeta;
      call.images.push({ data: image.data, mimeType: image.mimeType });
      return {
        width: res.imageWidth,
        height: res.imageHeight,
        logicalBounds: res.logicalBounds ? { ...res.logicalBounds } : null,
        scale: res.scale ?? 1,
        mimeType: image.mimeType,
        path: screenshotsDirectory ? res.path ?? outPath : undefined,
        captureMeta,
      };
    };

    const doClick = async (target, opts = {}) => {
      const settings = assertMutating();
      const resolved = resolveTarget(target);
      const button = ['left', 'right', 'middle'].includes(opts.button) ? opts.button : 'left';
      const count = opts.count === 3 ? 3 : opts.count === 2 || opts.double === true ? 2 : 1;
      const modifiers = Array.isArray(opts.modifiers) ? opts.modifiers : [];
      const physical = opts.physical === true;

      if (resolved.kind === 'ref') {
        const entry = resolved.entry;
        await assertScope({ app: entry.app, bundleId: entry.bundleId }, settings);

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
          recordAction('background', `Press ${entry.role} "${entry.label || entry.ref}"`);
          const axRes = await driver.axAction(
            {
              pid: entry.pid,
              windowBounds: entry.windowBounds,
              title: entry.title || undefined,
              path: entry.path,
              expectedRole: entry.rawRole,
              expectedTitle: entry.titleText || entry.label || undefined,
              action: 'AXPress',
            },
            { signal: getCall().signal }
          );
          assertActive();
          if (axRes?.ok) {
            return { ok: true, method: 'ax-action', ref: entry.ref, label: entry.label };
          }
        }

        if (!entry.logicalCenter) {
          throw new Error(`Element ${entry.ref} has no screen frame for fallback click.`);
        }
        const label = entry.label ? `${entry.role} "${entry.label}"` : entry.ref;
        recordAction('screen', `${count === 2 ? 'Double-click' : button === 'right' ? 'Right-click' : 'Click'} ${label}`);
        await driver.input(
          {
            op: 'click',
            x: entry.logicalCenter.x,
            y: entry.logicalCenter.y,
            button,
            count,
            ...(modifiers.length ? { modifiers } : {}),
          },
          { signal: getCall().signal }
        );
        assertActive();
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

      await assertScope(null, settings);
      recordAction(
        'screen',
        `${count === 2 ? 'Double-click' : button === 'right' ? 'Right-click' : 'Click'} (${Math.round(resolved.x)}, ${Math.round(resolved.y)})`
      );
      await driver.input(
        {
          op: 'click',
          x: resolved.x,
          y: resolved.y,
          button,
          count,
          ...(modifiers.length ? { modifiers } : {}),
        },
        { signal: getCall().signal }
      );
      assertActive();
      return { ok: true, method: 'cgevent', x: resolved.x, y: resolved.y, button, count };
    };

    const computerSdk = Object.freeze({
      async displays() {
        assertActive();
        const res = await driver.displays({ signal: getCall().signal });
        assertActive();
        return Array.isArray(res?.displays) ? res.displays.map((d) => ({ ...d })) : [];
      },

      async windows(opts = {}) {
        assertActive();
        const res = await driver.windows({
          limit: opts?.limit,
          app: opts?.app,
          signal: getCall().signal,
        });
        assertActive();
        return normalizeWindowList(res);
      },

      async app(opts = {}) {
        const settings = assertMutating();
        if (!opts || typeof opts !== 'object' || !opts.action) {
          throw new Error('computer.app requires { action: "launch" | "focus" | "hide" | "focus-window", ... }.');
        }
        let targetApp = { name: opts.name, bundleId: opts.bundleId };
        if (!targetApp.name && !targetApp.bundleId && (opts.windowId || opts.pid)) {
          const listing = await driver.windows({ signal: getCall().signal });
          const wins = normalizeWindowList(listing);
          const match = wins.find((w) => (opts.windowId ? w.windowId === opts.windowId : w.pid === opts.pid));
          if (match) targetApp = { app: match.app, bundleId: match.bundleId };
        }
        await assertScope(targetApp, settings);
        recordAction('screen', `${opts.action} ${opts.name || opts.bundleId || `window #${opts.windowId ?? opts.pid ?? ''}`}`);
        const res = await driver.app(opts, { signal: getCall().signal });
        assertActive();
        return { ok: true, pid: res.pid ?? null, app: res.app ?? null, bundleId: res.bundleId ?? null };
      },

      async snapshot(opts = {}) {
        assertActive();
        const call = getCall();
        const wantAx = opts?.ax !== false;
        const wantScreenshot = opts?.screenshot === true;

        let targetWindow = null;
        if (wantAx || opts?.windowId !== undefined || opts?.app !== undefined || !opts?.displayId) {
          const listing = await driver.windows({
            app: opts?.app,
            signal: call.signal,
          });
          assertActive();
          const wins = normalizeWindowList(listing);
          targetWindow = pickTargetWindow(wins, listing.activePid, {
            windowId: opts?.windowId,
            app: opts?.app,
          });
          if (targetWindow) session.lastWindow = targetWindow;
        }

        let shot = null;
        if (wantScreenshot) {
          shot = await doCapture({
            windowId: opts?.windowId ?? targetWindow?.windowId,
            displayId: opts?.displayId,
            maxEdge: opts?.maxEdge,
            format: opts?.format,
            quality: opts?.quality,
          });
        }

        if (!wantAx || !targetWindow) {
          const text = targetWindow
            ? `Window #${targetWindow.windowId} · ${targetWindow.app}${targetWindow.title ? ` · ${JSON.stringify(targetWindow.title)}` : ''}`
            : shot
              ? `Display capture ${shot.width}×${shot.height}`
              : 'No matching window found.';
          return {
            text,
            refs: [],
            window: targetWindow ? { ...targetWindow } : null,
            image: shot
              ? { width: shot.width, height: shot.height, logicalBounds: shot.logicalBounds, mimeType: shot.mimeType }
              : null,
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
        assertActive();

        const snap = buildAxSnapshot({
          app: axRes.app || targetWindow.app,
          bundleId: targetWindow.bundleId,
          pid: axRes.pid ?? targetWindow.pid,
          windowId: targetWindow.windowId,
          title: axRes.title || targetWindow.title,
          windowBounds: axRes.windowBounds ?? targetWindow.bounds,
          nodes: axRes.nodes,
          truncated: axRes.truncated === true,
          captureMeta: shot?.captureMeta ?? (session.captureMeta?.windowId === targetWindow.windowId ? session.captureMeta : null),
          interactiveOnly: opts?.interactiveOnly === true,
          maxChars: opts?.maxChars,
          refStore: session.refStore,
        });

        return {
          text: snap.text,
          refs: snap.refs.map(summarizeRef),
          window: { ...snap.window },
          truncated: snap.truncated,
          image: shot
            ? { width: shot.width, height: shot.height, logicalBounds: shot.logicalBounds, mimeType: shot.mimeType }
            : null,
        };
      },

      async screenshot(opts = {}) {
        const shot = await doCapture(opts);
        return {
          width: shot.width,
          height: shot.height,
          logicalBounds: shot.logicalBounds,
          scale: shot.scale,
          mimeType: shot.mimeType,
        };
      },

      find(query) {
        assertActive();
        const latest = session.refStore.getLatestSnapshot();
        if (!latest) return [];
        return findNodes(latest, query).map(summarizeRef);
      },

      click: (target, opts) => doClick(target, opts),
      doubleClick: (target, opts = {}) => doClick(target, { ...opts, count: 2, physical: true }),
      rightClick: (target, opts = {}) => doClick(target, { ...opts, button: 'right', physical: true }),

      async drag(from, to, opts = {}) {
        const settings = assertMutating();
        const start = resolveTarget(from);
        const end = resolveTarget(to);
        const startPt = start.kind === 'ref' ? start.entry.logicalCenter : { x: start.x, y: start.y };
        const endPt = end.kind === 'ref' ? end.entry.logicalCenter : { x: end.x, y: end.y };
        if (!startPt || !endPt) throw new Error('drag requires valid start and end coordinates or framed refs.');
        const scopeTarget = start.kind === 'ref' ? { app: start.entry.app, bundleId: start.entry.bundleId } : null;
        await assertScope(scopeTarget, settings);
        recordAction('screen', `Drag (${Math.round(startPt.x)},${Math.round(startPt.y)}) → (${Math.round(endPt.x)},${Math.round(endPt.y)})`);
        await driver.input(
          {
            op: 'drag',
            fromX: startPt.x,
            fromY: startPt.y,
            toX: endPt.x,
            toY: endPt.y,
            durationMs: Number.isFinite(opts.durationMs) ? opts.durationMs : 300,
            button: opts.button === 'right' ? 'right' : 'left',
          },
          { signal: getCall().signal }
        );
        assertActive();
        return { ok: true, from: startPt, to: endPt };
      },

      async scroll(targetOrCoords, opts = {}) {
        const settings = assertMutating();
        // Allow calling scroll({ direction, amount }) with 1 argument too.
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
        let scopeTarget = null;
        if (resolved?.kind === 'ref') {
          point = resolved.entry.logicalCenter;
          scopeTarget = { app: resolved.entry.app, bundleId: resolved.entry.bundleId };
        } else if (resolved?.kind === 'point') {
          point = { x: resolved.x, y: resolved.y };
        } else {
          point = rectCenter(session.lastWindow?.bounds ?? session.captureMeta?.logicalBounds);
        }
        if (!point) throw new Error('scroll requires a target ref, { x, y } coordinates, or an active snapshot window.');
        await assertScope(scopeTarget, settings);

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

        recordAction('screen', `Scroll (${dx}, ${dy})`);
        await driver.input({ op: 'scroll', x: point.x, y: point.y, dx, dy }, { signal: getCall().signal });
        assertActive();
        return { ok: true, x: point.x, y: point.y, dx, dy };
      },

      async type(textOrSecretRef, opts = {}) {
        const settings = assertMutating();
        const { text: resolvedText, usedSecret } = resolveSecretInput(textOrSecretRef);
        const call = getCall();
        let entry = null;
        if (opts?.ref) {
          entry = session.refStore.resolve(opts.ref);
          await assertScope({ app: entry.app, bundleId: entry.bundleId }, settings);
        } else {
          await assertScope(null, settings);
        }

        const canAxSetValue =
          entry &&
          entry.editable &&
          opts?.paste !== true &&
          opts?.physical !== true &&
          Array.isArray(entry.path) &&
          entry.path.length > 0;

        if (canAxSetValue) {
          const nextValue = opts?.clear === false && entry.value ? `${entry.value}${resolvedText}` : resolvedText;
          recordAction('background', `Set value on ${entry.role} "${entry.label || entry.ref}"`);
          const axRes = await driver.axSetValue(
            {
              pid: entry.pid,
              windowBounds: entry.windowBounds,
              title: entry.title || undefined,
              path: entry.path,
              expectedRole: entry.rawRole,
              value: nextValue,
            },
            { signal: call.signal }
          );
          assertActive();
          if (axRes?.ok) {
            if (opts?.submit === true) {
              const confirmed = await driver.axAction(
                {
                  pid: entry.pid,
                  windowBounds: entry.windowBounds,
                  title: entry.title || undefined,
                  path: entry.path,
                  expectedRole: entry.rawRole,
                  action: 'AXConfirm',
                },
                { signal: call.signal }
              );
              assertActive();
              if (!confirmed?.ok) {
                if (entry.logicalCenter) {
                  await driver.input({ op: 'click', x: entry.logicalCenter.x, y: entry.logicalCenter.y, button: 'left', count: 1 }, { signal: call.signal });
                }
                await driver.input({ op: 'press', key: 'Enter', modifiers: [] }, { signal: call.signal });
              }
            }
            return {
              ok: true,
              method: 'ax-set-value',
              ref: entry.ref,
              length: resolvedText.length,
              secret: usedSecret,
            };
          }
        }

        recordAction('screen', usedSecret ? 'Type [secret]' : `Type ${resolvedText.length} chars`);
        if (entry?.logicalCenter) {
          await driver.input(
            { op: 'click', x: entry.logicalCenter.x, y: entry.logicalCenter.y, button: 'left', count: 1 },
            { signal: call.signal }
          );
          assertActive();
        }
        if (opts?.clear === true) {
          await driver.input({ op: 'press', key: 'a', modifiers: ['cmd'] }, { signal: call.signal });
          await driver.input({ op: 'press', key: 'Backspace', modifiers: [] }, { signal: call.signal });
          assertActive();
        }

        if (opts?.paste === true) {
          let previousClipboard = null;
          try {
            const prev = await driver.clipboardGet({ signal: call.signal });
            if (prev?.ok && typeof prev.text === 'string') previousClipboard = prev.text;
          } catch {
            // ignore clipboard read failures
          }
          try {
            await driver.clipboardSet(resolvedText, { signal: call.signal });
            await driver.input({ op: 'press', key: 'v', modifiers: ['cmd'] }, { signal: call.signal });
          } finally {
            if (previousClipboard !== null) {
              await driver.clipboardSet(previousClipboard).catch(() => {});
            } else if (usedSecret) {
              await driver.clipboardSet('').catch(() => {});
            }
          }
          assertActive();
        } else {
          await driver.input(
            {
              op: 'type',
              text: resolvedText,
              ...(Number.isFinite(opts?.delayMs) ? { delayMs: opts.delayMs } : {}),
            },
            { signal: call.signal }
          );
          assertActive();
        }

        if (opts?.submit === true) {
          await driver.input({ op: 'press', key: 'Enter', modifiers: [] }, { signal: call.signal });
          assertActive();
        }

        return {
          ok: true,
          method: opts?.paste === true ? 'paste' : 'cgevent',
          ...(entry ? { ref: entry.ref } : {}),
          length: resolvedText.length,
          secret: usedSecret,
        };
      },

      async press(chord) {
        const settings = assertMutating();
        const { key, modifiers } = parseKeyChord(chord);
        await assertScope(null, settings);
        recordAction('screen', `Press ${chord}`);
        await driver.input({ op: 'press', key, modifiers }, { signal: getCall().signal });
        assertActive();
        return { ok: true, key, modifiers };
      },

      async waitFor(matchOrFn, opts = {}) {
        assertActive();
        const call = getCall();
        const timeoutMs = Math.min(MAX_REPL_TIMEOUT_MS, Math.max(100, Number(opts?.timeoutMs) || DEFAULT_WAIT_TIMEOUT_MS));
        const intervalMs = Math.min(5_000, Math.max(50, Number(opts?.intervalMs) || DEFAULT_WAIT_INTERVAL_MS));
        const deadline = Date.now() + timeoutMs;

        while (true) {
          assertActive();
          if (typeof matchOrFn === 'function') {
            const val = await matchOrFn();
            assertActive();
            if (val) return val;
          } else if (
            matchOrFn &&
            typeof matchOrFn === 'object' &&
            !(matchOrFn instanceof RegExp) &&
            (matchOrFn.windowTitle !== undefined ||
              (matchOrFn.app !== undefined &&
                matchOrFn.role === undefined &&
                matchOrFn.title === undefined &&
                matchOrFn.text === undefined &&
                matchOrFn.value === undefined))
          ) {
            const wins = await computerSdk.windows({ app: matchOrFn.app ?? opts?.app });
            const matched = wins.find((w) => {
              const appOk = matchOrFn.app
                ? w.app.toLowerCase().includes(String(matchOrFn.app).toLowerCase()) ||
                  w.bundleId.toLowerCase().includes(String(matchOrFn.app).toLowerCase())
                : true;
              const titleOk =
                matchOrFn.windowTitle instanceof RegExp
                  ? matchOrFn.windowTitle.test(w.title)
                  : matchOrFn.windowTitle
                    ? w.title.toLowerCase().includes(String(matchOrFn.windowTitle).toLowerCase())
                    : true;
              return appOk && titleOk;
            });
            if (matched) return matched;
          } else {
            await computerSdk.snapshot({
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
      },

      clipboard: Object.freeze({
        async get() {
          assertActive();
          const res = await driver.clipboardGet({ signal: getCall().signal });
          assertActive();
          return String(res?.text ?? '');
        },
        async set(text) {
          const settings = assertMutating();
          await assertScope(null, settings);
          const { text: resolvedText, usedSecret } = resolveSecretInput(text);
          recordAction('background', usedSecret ? 'Set clipboard ([secret])' : 'Set clipboard');
          await driver.clipboardSet(resolvedText, { signal: getCall().signal });
          assertActive();
          return { ok: true, length: resolvedText.length, secret: usedSecret };
        },
      }),

      async sleep(ms) {
        assertActive();
        await abortableSleep(ms, getCall().signal);
        assertActive();
      },
    });

    const pushLog = (level, args) => {
      const call = session.currentCall;
      if (!call || call.logs.length >= MAX_LOGS_PER_CALL) return;
      const raw = args.map(safeFormatArg).join(' ');
      const message = raw.length > MAX_LOG_LINE_CHARS ? `${raw.slice(0, MAX_LOG_LINE_CHARS - 1)}…` : raw;
      call.logs.push({ level, message });
    };

    const sandboxConsole = Object.freeze({
      log: (...args) => pushLog('log', args),
      info: (...args) => pushLog('info', args),
      warn: (...args) => pushLog('warn', args),
      error: (...args) => pushLog('error', args),
      debug: (...args) => pushLog('debug', args),
    });

    const sandbox = Object.create(null);
    sandbox.computer = computerSdk;
    sandbox.console = sandboxConsole;
    sandbox.state = {};
    // Explicitly shadow host globals so scripts see `undefined`.
    sandbox.process = undefined;
    sandbox.require = undefined;
    sandbox.module = undefined;
    sandbox.exports = undefined;
    sandbox.global = undefined;
    sandbox.Buffer = undefined;

    session.context = vm.createContext(sandbox, {
      name: `computer_repl:${threadId}`,
      codeGeneration: { strings: false, wasm: false },
    });

    sessions.set(threadId, session);
    return session;
  };

  const getOrCreateSession = (threadId, { reset = false } = {}) => {
    if (reset) disposeThread(threadId);
    const existing = sessions.get(threadId);
    if (existing) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    return createSession(threadId);
  };

  const disposeThread = (threadId) => {
    const existing = sessions.get(threadId);
    if (!existing) return false;
    existing.refStore.clear();
    if (existing.currentCall) {
      const err = new Error('computer_repl session was disposed.');
      err.code = 'DISPOSED';
      existing.currentCall.abortController.abort(err);
    }
    sessions.delete(threadId);
    return true;
  };

  const disposeAll = () => {
    for (const threadId of [...sessions.keys()]) {
      disposeThread(threadId);
    }
  };

  const run = async (
    threadId,
    code,
    { timeoutMs = DEFAULT_REPL_TIMEOUT_MS, reset = false, accessMode = 'full-access', signal } = {}
  ) => {
    const session = getOrCreateSession(threadId, { reset });
    const clampedTimeout = clampTimeout(timeoutMs);
    const abortController = new AbortController();
    let tookOver = false;
    let takeoverReason = null;

    const abortWith = (message, codeName) => {
      if (abortController.signal.aborted) return;
      const err = new Error(message);
      err.code = codeName;
      abortController.abort(err);
    };

    const onExternalAbort = () => abortWith('computer_repl cancelled.', 'ABORTED');
    if (signal?.aborted) {
      onExternalAbort();
    } else if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const unsubscribeTakeover = takeover
      ? takeover.onTakeover((reason) => {
          tookOver = true;
          takeoverReason = reason;
          abortWith(`Paused: user took over (${reason}).`, 'TAKEOVER_PAUSED');
        })
      : () => {};

    const timeoutTimer = setTimeout(() => {
      abortWith(`computer_repl timed out after ${clampedTimeout}ms.`, 'REPL_TIMEOUT');
    }, clampedTimeout);
    timeoutTimer.unref?.();

    const call = {
      accessMode,
      abortController,
      signal: abortController.signal,
      logs: [],
      images: [],
      actionsPerformed: [],
      usedSecrets: [],
    };
    session.currentCall = call;

    try {
      takeover?.assertCanAct({ signal: call.signal });
      const script = compileReplScript(code);
      const promise = script.runInContext(session.context, { timeout: clampedTimeout });

      const rawValue = await Promise.race([
        Promise.resolve(promise),
        new Promise((_resolve, reject) => {
          if (call.signal.aborted) {
            reject(call.signal.reason || new Error('computer_repl aborted.'));
            return;
          }
          call.signal.addEventListener(
            'abort',
            () => reject(call.signal.reason || new Error('computer_repl aborted.')),
            { once: true }
          );
        }),
      ]);

      const value = toPlainSerializable(rawValue);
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
      const errMsg = error?.message ?? String(error);
      const parts = [];
      if (call.logs.length > 0) {
        parts.push(
          call.logs
            .map((entry) => (entry.level === 'log' ? entry.message : `[${entry.level}] ${entry.message}`))
            .join('\n')
        );
      }
      parts.push(isTakeover ? `Stopped (user takeover${takeoverReason ? `: ${takeoverReason}` : ''}): ${errMsg}` : `Error: ${errMsg}`);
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
      if (session.currentCall === call) session.currentCall = null;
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
