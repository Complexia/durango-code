// The built-in browser: tabs are WebContentsViews owned by the main process
// (they survive the panel closing and renderer reloads). The renderer's
// browser panel reports where its placeholder sits; the visible tab's view is
// laid over it, every other tab stays attached but hidden.
//
// Each tab has an owner (a thread, `thread:agent` for a Claude Task subagent,
// or `user`), a controller (`agent` or `user`), one action queue, and its
// snapshot ref state. Agent tools reach tabs through browser-tools.js.
import { WebContentsView, session as electronSession } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createCdp } from './cdp.js';
import { routeGuestDialogs } from './guest-dialogs.js';
import { redactSecrets } from '../secret-requests.js';
import {
  classifyBodyCaptureEligibility,
  createInFlightNetworkTracker,
  NETWORK_CAPTURE_MAX_BODY_BYTES,
  NETWORK_CAPTURE_MAX_ENTRIES,
  NETWORK_CAPTURE_MAX_TOTAL_BYTES,
  parseAndScrubResponseBody,
  parseAndScrubTextResponseBody,
  sanitizeCapturedUrl,
} from './network-capture.js';
import { parseClipboardBindingPayload } from './clipboard-capture.js';
import {
  AGENT_TAB_IDLE_CLOSE_MS,
  AGENT_TAB_UNVIEWED_CLOSE_MS,
  HUMAN_INPUT_GRACE_MS,
  USER_OWNER,
  checkBrowserUrl,
  checkTabAccess,
  checkTabLimits,
  createRefState,
  getTabAutoCloseDecision,
  invalidateRefs,
  normalizeBrowserUrl,
  ownerKeyFor,
  sameThreadFamily,
} from './policy.js';
import {
  attachGuestPolicy,
  browserGuestWebPreferences,
  browserScreenshotsDirectory,
  getBrowserSession,
  moveHeldDownload,
  releaseDownloadPath,
  setBrowserDownloadHandlers,
} from './security.js';
import { answerTabDialog, computeCdpScreenshotClip, createTabTelemetry, describeNavigation, navigationTimeout, settlePendingPress, snapshotTab, waitForNavigation } from './actions.js';
import { invalidateShadowEngine, markShadowEngineDirty, matchesShadowContext, noteSameDocumentNavigation } from './shadow-engine.js';
import { handleScreencastFrame, invalidateCompositorFrames, stopCompositorStream } from './compositor-stream.js';
import { disableTurboMode, enableTurboMode, waitForTurboLandmark } from './turbo.js';

const WARM_POOL_DEFAULT_SIZE = 1;
const WARM_POOL_MAX_SIZE = 2;
const WARM_POOL_IDLE_MS = 5 * 60_000;
const GHOST_POOL_SIZE = 10;

const cookieDomainMatchesHost = (cookieDomain, hostname) => {
  const host = String(hostname ?? '').toLowerCase();
  const raw = String(cookieDomain ?? '').trim().toLowerCase();
  if (!raw) return true;
  const domain = raw.startsWith('.') ? raw.slice(1) : raw;
  if (!domain) return false;
  return host === domain || host.endsWith(`.${domain}`);
};

const normalizeElectronSameSite = (value) => {
  const lower = String(value ?? '').toLowerCase();
  if (lower === 'no_restriction' || lower === 'none') return 'no_restriction';
  if (lower === 'lax') return 'lax';
  if (lower === 'strict') return 'strict';
  if (lower === 'unspecified') return 'unspecified';
  return undefined;
};

const HIDDEN_BOUNDS = { x: 0, y: 0, width: 1280, height: 800 };
const STATE_DEBOUNCE_MS = 40;
// Tabs are created unthrottled so a hidden agent tab paints, runs its timers
// and can be captured. Once nothing has used a tab for this long it goes back
// to Chromium's normal background throttling (and focus emulation is
// released), so pages nobody watches stop costing CPU: an awake hidden tab
// keeps running timers at full rate and plays its videos. Any agent action or
// corner-preview capture wakes it again first.
export const TAB_AWAKE_IDLE_MS = 10_000;
// A tab the corner preview captured this recently is on screen there (it
// refreshes every 1-4 s while shown).
export const PREVIEW_SEEN_MS = 10_000;

const SCREENSHOT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// loadURL options for a popup Electron could not create itself: its form POST
// body and referrer (as Electron does for the windows it opens).
const loadOptionsFor = ({ postBody, referrer }) => {
  const options = {};
  if (referrer?.url) options.httpReferrer = referrer;
  if (postBody?.data?.length) {
    options.postData = postBody.data;
    const contentType = postBody.contentType || 'application/x-www-form-urlencoded';
    options.extraHeaders = `content-type: ${contentType}${postBody.boundary ? `; boundary=${postBody.boundary}` : ''}`;
  }
  return options;
};

export const createBrowserManager = ({
  getWindow,
  emit,
  awakeIdleMs = TAB_AWAKE_IDLE_MS,
  idleCloseMs = AGENT_TAB_IDLE_CLOSE_MS,
  unviewedCloseMs = Math.min(idleCloseMs, AGENT_TAB_UNVIEWED_CLOSE_MS),
  previewSeenMs = PREVIEW_SEEN_MS,
  warmPoolSize = WARM_POOL_DEFAULT_SIZE,
  warmPoolIdleMs = WARM_POOL_IDLE_MS,
}) => {
  const tabs = new Map(); // id -> tab
  const maxWarmPoolSize = Math.min(
    WARM_POOL_MAX_SIZE,
    Math.max(0, Number.isFinite(Number(warmPoolSize)) ? Math.round(Number(warmPoolSize)) : WARM_POOL_DEFAULT_SIZE)
  );
  const warmPool = []; // Pre-warmed hidden blank WebContentsViews (never in `tabs` or `state()`)
  let warmPoolIdleTimer = null;
  let warmPoolScheduled = false;
  let browserUsedOnce = false;
  let disposed = false;
  // Reusable in-memory partition slots & concurrency cap for Ghost Tabs (P1 #14, P2 #22).
  const ghostSlots = new Map();
  const ghostWaiters = [];
  const activeGhostControllers = new Set();
  // Agent tabs closed for sitting unused, so a later call naming one says why.
  const MAX_IDLE_CLOSED_TAB_IDS = 500;
  const idleClosedTabs = new Map(); // id -> closedAfterMs
  const rememberIdleClosedTab = (id, closedAfterMs = idleCloseMs) => {
    idleClosedTabs.delete(id);
    idleClosedTabs.set(id, closedAfterMs);
    while (idleClosedTabs.size > MAX_IDLE_CLOSED_TAB_IDS) {
      idleClosedTabs.delete(idleClosedTabs.keys().next().value);
    }
  };
  const lastTabByOwner = new Map(); // ownerKey -> tab id
  let parents = new Map(); // thread -> parent thread (spawn_subagent children)
  let nextTabNumber = 1;
  let nextDialogId = 1;
  let nextDownloadNumber = 1;
  // Synced from the renderer's Browser use settings; asks until told otherwise.
  const downloadOptions = { askBeforeDownload: true };
  let visibleTabId = null;
  let panelBounds = null;
  let panelVisible = false;
  let stateTimer = null;

  // ---- State to the renderer --------------------------------------------------

  const tabState = (tab) => {
    const wc = tab.view.webContents;
    const destroyed = wc.isDestroyed();
    return {
      id: tab.id,
      threadId: tab.threadId,
      agentId: tab.agentId,
      ownerKey: tab.ownerKey,
      openedBy: tab.openedBy,
      controller: tab.controller,
      url: destroyed ? '' : wc.getURL(),
      title: destroyed ? '' : wc.getTitle(),
      loading: destroyed ? false : wc.isLoading(),
      canGoBack: destroyed ? false : wc.navigationHistory.canGoBack(),
      canGoForward: destroyed ? false : wc.navigationHistory.canGoForward(),
      dialog: tab.dialog,
      crashed: tab.crashed,
      agentBusy: tab.agentBusy > 0,
      lastAgentActionAt: tab.lastAgentActionAt,
      createdAt: tab.createdAt,
      blocked: tab.lastBlocked,
      pendingDownload: tab.pendingDownload
        ? { id: tab.pendingDownload.id, filename: tab.pendingDownload.filename, url: tab.pendingDownload.url, totalBytes: tab.pendingDownload.totalBytes }
        : null,
      lastDownload: tab.lastDownload,
    };
  };

  const state = () => ({ tabs: [...tabs.values()].map(tabState), visibleTabId });

  const flushState = () => {
    stateTimer = null;
    emit('browser:state', state());
  };
  const scheduleState = () => {
    if (!stateTimer) stateTimer = setTimeout(flushState, STATE_DEBOUNCE_MS);
  };
  const emitEvent = (event) => {
    if (stateTimer) {
      clearTimeout(stateTimer);
      stateTimer = null;
    }
    emit('browser:state', { ...state(), event });
  };

  // ---- Layout -------------------------------------------------------------------

  const attachToWindow = (tab, { reattach = false } = {}) => {
    const window = getWindow();
    if (!window || window.isDestroyed()) return;
    if (tab.window === window && !reattach) return;
    try {
      tab.window?.contentView?.removeChildView(tab.view);
    } catch {}
    window.contentView.addChildView(tab.view);
    tab.window = window;
    // Size first, then hide: a view hidden or sized before it joined a
    // window keeps a 0×0 viewport.
    tab.view.setBounds(tab.bounds);
    tab.view.setVisible(tab.visible);
    return window;
  };

  const applyLayout = () => {
    for (const tab of tabs.values()) {
      const show = Boolean(tab.id === visibleTabId && panelVisible && panelBounds);
      const revealing = show && !tab.visible;
      // Rejoin the native view hierarchy on reveal, including for personal
      // tabs. Routine panel measurements must leave input and focus alone.
      attachToWindow(tab, { reattach: revealing });
      if (show) {
        tab.bounds = panelBounds;
        tab.view.setBounds(panelBounds);
        tab.shown = true;
      }
      if (tab.visible === show) continue;
      tab.visible = show;
      tab.lastViewedAt = Date.now();
      if (show) {
        resumeTab(tab);
        clearIdleCloseTimer(tab);
      } else {
        if (!tab.awakeUses) scheduleSleep(tab);
        scheduleIdleClose(tab);
      }
      tab.view.setVisible(show);
    }
  };

  // ---- Tabs ---------------------------------------------------------------------

  // Downloads of every browser tab come here, whoever configured the session
  // first (Clear browsing data may run before any tab exists).
  setBrowserDownloadHandlers({
    onDownloadStart: ({ item, webContents, savePath }) => {
      // Like Chrome asking where to save: the file downloads to a holding
      // path while the user decides in the panel, and moves into place on
      // Save (Settings → Browser use → Ask before downloading files).
      const owner = [...tabs.values()].find((candidate) => candidate.view.webContents === webContents);
      // Every transfer, asked about or not, keeps its tab from idle-closing
      // until it is done, so its result still reaches lastDownload.
      owner?.activeDownloads.add(item);
      if (!downloadOptions.askBeforeDownload) return null;
      if (!owner) return null;
      if (owner.pendingDownload) {
        // One question at a time per tab: a second download while one waits is dropped.
        try {
          item.cancel();
        } catch {}
        return null;
      }
      const id = `d${nextDownloadNumber++}`;
      const holdPath = path.join(path.dirname(savePath), '.pending', `${id}-${path.basename(savePath)}`);
      owner.pendingDownload = {
        id,
        item,
        filename: path.basename(savePath),
        url: item.getURL(),
        totalBytes: item.getTotalBytes() || null,
        finalPath: savePath,
        holdPath,
        finished: null,
        accepted: false,
      };
      emitEvent({ type: 'download-requested', tabId: owner.id, threadId: owner.threadId, ownerKey: owner.ownerKey });
      return { holdPath };
    },
    onDownload: ({ item, webContents, savePath, state: downloadState }) => {
      const owner = [...tabs.values()].find((candidate) => candidate.view.webContents === webContents);
      owner?.activeDownloads.delete(item);
      const pending = owner?.pendingDownload?.item === item ? owner.pendingDownload : null;
      if (pending) {
        pending.finished = downloadState;
        if (pending.accepted || downloadState !== 'completed') void settleDownload(owner, pending);
        return;
      }
      if (owner) {
        owner.lastDownload = { path: savePath, state: downloadState };
        owner.lastUsedAt = Date.now();
        scheduleIdleClose(owner);
        scheduleState();
      }
    },
  });

  const findTab = (id) => {
    const value = String(id ?? '').trim();
    return tabs.get(value) ?? tabs.get(`t${value}`) ?? null;
  };

  const markHumanInput = (tab) => {
    if (tab.agentBusy > 0) return; // our own synthetic input
    const now = Date.now();
    tab.humanInputUntil = now + HUMAN_INPUT_GRACE_MS;
    tab.lastUsedAt = now;
    if (tab.visible) {
      tab.lastViewedAt = now;
    } else if (tabs.has(tab.id)) {
      scheduleIdleClose(tab);
    }
  };

  // ---- Pre-warmed tab pool ------------------------------------------------------

  const destroyWarmEntry = (entry) => {
    if (!entry) return;
    try {
      entry.cleanupWarmListeners?.();
    } catch {}
    try {
      entry.cdp?.detach();
    } catch {}
    try {
      const wc = entry.view?.webContents;
      if (wc && !wc.isDestroyed()) wc.close();
    } catch {}
  };

  const drainWarmPool = () => {
    if (warmPoolIdleTimer) {
      clearTimeout(warmPoolIdleTimer);
      warmPoolIdleTimer = null;
    }
    while (warmPool.length > 0) {
      destroyWarmEntry(warmPool.pop());
    }
  };

  const scheduleWarmPoolIdleDrain = () => {
    if (warmPoolIdleTimer) {
      clearTimeout(warmPoolIdleTimer);
      warmPoolIdleTimer = null;
    }
    if (disposed || warmPool.length === 0) return;
    warmPoolIdleTimer = setTimeout(() => {
      warmPoolIdleTimer = null;
      drainWarmPool();
    }, warmPoolIdleMs);
    warmPoolIdleTimer.unref?.();
  };

  const createWarmEntry = () => {
    getBrowserSession();
    const view = new WebContentsView({
      webPreferences: browserGuestWebPreferences(),
    });
    view.setBackgroundColor('#ffffff');
    // Note: Do NOT call setBounds/setVisible(false) before attachToWindow() adds
    // the view to a BrowserWindow, or Electron keeps a 0×0 viewport.
    const wc = view.webContents;
    const hooks = { current: null };
    const entry = {
      view,
      hooks,
      crashed: false,
      autoAttachEnabled: false,
      cdp: null,
      cleanupWarmListeners: null,
    };
    const evictSelf = () => {
      entry.crashed = true;
      const idx = warmPool.indexOf(entry);
      if (idx !== -1) warmPool.splice(idx, 1);
      destroyWarmEntry(entry);
      scheduleWarmPoolIdleDrain();
    };
    const onGone = () => evictSelf();
    const onDestroyed = () => {
      const idx = warmPool.indexOf(entry);
      if (idx !== -1) warmPool.splice(idx, 1);
      scheduleWarmPoolIdleDrain();
    };
    wc.on('render-process-gone', onGone);
    wc.once('destroyed', onDestroyed);
    entry.cleanupWarmListeners = () => {
      wc.removeListener('render-process-gone', onGone);
      wc.removeListener('destroyed', onDestroyed);
    };
    entry.cdp = createCdp(wc, {
      hasOpenDialog: () => hooks.current?.hasOpenDialog?.() ?? false,
      onAutoAttachChange: (enabled) => {
        entry.autoAttachEnabled = Boolean(enabled);
        hooks.current?.onAutoAttachChange?.(enabled);
      },
      onDetach: (reason) => hooks.current?.onDetach?.(reason),
      onDialog: (dialog) => hooks.current?.onDialog?.(dialog),
      onNavigationStarted: (url) => hooks.current?.onNavigationStarted?.(url),
      onSameDocumentNavigation: () => hooks.current?.onSameDocumentNavigation?.(),
      onMainFrameNavigated: (url, frame) => hooks.current?.onMainFrameNavigated?.(url, frame),
      onConsole: (params) => hooks.current?.onConsole?.(params),
      onNetworkRequest: (params) => hooks.current?.onNetworkRequest?.(params),
      onNetworkResponse: (params) => hooks.current?.onNetworkResponse?.(params),
      onNetworkFinished: (params) => hooks.current?.onNetworkFinished?.(params),
      onNetworkFailed: (params) => hooks.current?.onNetworkFailed?.(params),
      onTargetAttached: (params, parentSessionId) => hooks.current?.onTargetAttached?.(params, parentSessionId),
      onTargetDetached: (params) => hooks.current?.onTargetDetached?.(params),
      onScreencastFrame: (params) => hooks.current?.onScreencastFrame?.(params),
      onShadowDirty: (params) => hooks.current?.onShadowDirty?.(params),
      onClipboardCapture: (params) => hooks.current?.onClipboardCapture?.(params),
    });
    wc.loadURL('about:blank').catch(() => {});
    void entry.cdp.attach().catch(() => {});
    return entry;
  };

  const replenishWarmPool = () => {
    if (disposed || !browserUsedOnce || maxWarmPoolSize <= 0) return;
    if (warmPool.length >= maxWarmPoolSize || warmPoolScheduled) return;
    warmPoolScheduled = true;
    const timer = setTimeout(() => {
      warmPoolScheduled = false;
      if (disposed || !browserUsedOnce || maxWarmPoolSize <= 0) return;
      while (warmPool.length < maxWarmPoolSize) {
        try {
          const entry = createWarmEntry();
          if (disposed) {
            destroyWarmEntry(entry);
            return;
          }
          warmPool.push(entry);
        } catch {
          break;
        }
      }
      scheduleWarmPoolIdleDrain();
    }, 0);
    timer.unref?.();
  };

  const popHealthyWarmEntry = () => {
    while (warmPool.length > 0) {
      const entry = warmPool.shift();
      if (!entry || entry.crashed || entry.view.webContents.isDestroyed()) {
        destroyWarmEntry(entry);
        continue;
      }
      try {
        entry.cleanupWarmListeners?.();
      } catch {}
      scheduleWarmPoolIdleDrain();
      return entry;
    }
    return null;
  };

  // `adoptWebContents`: a popup's WebContents created by Electron for
  // window.open / target=_blank (it is already loading its URL).
  // `warmEntry`: a pre-warmed blank WebContentsView popped from `warmPool`.
  const createTab = ({ ownerKey, threadId = null, agentId = null, projectPath = null, openedBy, controller, fullAccess = false, adoptWebContents = null, warmEntry = null }) => {
    const limits = checkTabLimits(tabs.values(), ownerKey);
    if (!limits.ok) {
      if (warmEntry) destroyWarmEntry(warmEntry);
      throw new Error(limits.reason);
    }
    getBrowserSession();
    const view = warmEntry
      ? warmEntry.view
      : new WebContentsView({
          webPreferences: browserGuestWebPreferences(),
          ...(adoptWebContents ? { webContents: adoptWebContents } : {}),
        });
    if (!warmEntry) view.setBackgroundColor('#ffffff');
    const id = `t${nextTabNumber}`;
    nextTabNumber += 1;
    const tab = {
      id,
      backend: 'builtin',
      view,
      window: null,
      ownerKey,
      threadId,
      agentId,
      projectPath,
      openedBy,
      controller,
      fullAccess,
      pendingDownload: null,
      refs: createRefState(),
      shadowWorld: null,
      shadowLastTree: null,
      telemetry: createTabTelemetry({ redactString: (text) => redactSecrets(text) }),
      inFlightNetwork: createInFlightNetworkTracker(),
      capturedResponses: new Map(),
      capturedResponseBytes: 0,
      pendingCapturableRequests: new Map(),
      inFlightBodyFetches: new Map(),
      captureEpoch: 0,
      lastClipboard: null,
      autoAttachEnabled: warmEntry ? Boolean(warmEntry.autoAttachEnabled) : false,
      turboActive: false,
      turboAllowImages: false,
      turboScriptId: null,
      oopifSessions: new Map(),
      oopifOwnerNodes: new Map(),
      enabledOopifSessions: new Set(),
      secretTaintedNodes: new Map(),
      secretTaintedByEval: false,
      dialog: null,
      // A click's press whose mousedown opened a JavaScript dialog: the
      // release is still owed (settlePendingPress in actions.js).
      pendingPress: null,
      crashed: false,
      navEpoch: 0,
      lastNavCommittedAt: 0,
      agentBusy: 0,
      queuedMutatingCount: 0,
      // Wake/sleep (see TAB_AWAKE_IDLE_MS): open uses, whether background
      // throttling is back on, whether CDP focus emulation is on.
      awakeUses: 0,
      asleep: false,
      focusEmulated: false,
      sleepTimer: null,
      idleCloseTimer: null,
      // Last corner-preview capture: the person can see the tab there.
      previewedAt: 0,
      // Last time the tab was actively viewed (entered or left the live view,
      // or rendered in the corner preview).
      lastViewedAt: 0,
      // Timestamp when the owning thread finished (0 while active or resumed).
      finishedAt: 0,
      // Downloads still transferring (DownloadItems).
      activeDownloads: new Set(),
      humanInputUntil: 0,
      lastAgentActionAt: 0,
      lastUsedAt: Date.now(),
      createdAt: Date.now(),
      lastBlocked: null,
      lastDownload: null,
      viewport: null,
      shown: false,
      // Tabs never shown render at a desktop size.
      bounds: HIDDEN_BOUNDS,
      visible: false,
      queue: Promise.resolve(),
    };
    // Runs right before an agent action sends input to the page: refuses if
    // the user took over (or closed the tab) while the action was on its way.
    tab.markAgentInput = () => {
      if (!tabs.has(tab.id)) throw new Error(`Tab ${tab.id} was closed.`);
      if (tab.controller === 'user') throw new Error(`The user is controlling tab ${tab.id}; wait or ask them.`);
      tab.humanInputUntil = 0;
    };
    tab.getInFlightNetworkState = () => tab.inFlightNetwork.getState();
    tab.waitForNetworkQuiet = (opts) => tab.inFlightNetwork.waitForQuiet(opts);
    const BODY_FETCH_AWAIT_MS = 800;
    const ON_DEMAND_BODY_FETCH_MAX = 5;

    const classifyCdpBodyError = (error) => {
      const msg = String(error?.message || error || '').trim();
      const clean = redactSecrets(msg).slice(0, 180);
      if (/no resource with given identifier|no data found for resource|resource.*evicted/i.test(msg)) {
        return { reason: 'evicted_or_pre_attach', detail: clean };
      }
      if (/detach|target closed|not attached|destroyed/i.test(msg)) {
        return { reason: 'debugger_detached', detail: clean };
      }
      return { reason: 'cdp_unavailable', detail: clean };
    };

    const storeCapturedResponse = (requestId, captured) => {
      const existing = tab.capturedResponses.get(requestId);
      if (existing) {
        tab.capturedResponseBytes = Math.max(0, tab.capturedResponseBytes - (existing.byteLength || 0));
        tab.capturedResponses.delete(requestId);
      }
      tab.capturedResponses.set(requestId, captured);
      tab.capturedResponseBytes += captured.byteLength || 0;
      while (
        tab.capturedResponses.size > NETWORK_CAPTURE_MAX_ENTRIES ||
        tab.capturedResponseBytes > NETWORK_CAPTURE_MAX_TOTAL_BYTES
      ) {
        const oldestKey = tab.capturedResponses.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = tab.capturedResponses.get(oldestKey);
        tab.capturedResponses.delete(oldestKey);
        tab.capturedResponseBytes = Math.max(0, tab.capturedResponseBytes - (oldest?.byteLength || 0));
        tab.telemetry.recordNetworkBodyStatus?.(
          oldestKey,
          'evicted',
          'evicted from capture ring buffer (max 50 bodies / 4 MiB)'
        );
      }
    };
    const clearCapturedResponses = (reason = null) => {
      tab.captureEpoch = (tab.captureEpoch || 0) + 1;
      tab.capturedResponses.clear();
      tab.capturedResponseBytes = 0;
      tab.pendingCapturableRequests.clear();
      tab.inFlightBodyFetches.clear();
      if (reason) {
        for (const entry of tab.telemetry.getNetwork({ failedOnly: false, clear: false })) {
          if (!entry.bodyUnavailableReason) {
            tab.telemetry.recordNetworkBodyStatus?.(entry.requestId, reason, '');
          }
        }
      }
    };
    const fetchAndStoreResponseBody = (reqId, { reqPageEpoch, kind = 'json', sessionId = null } = {}) => {
      const existing = tab.inFlightBodyFetches.get(reqId);
      if (existing) return existing;
      const clearEpoch = tab.captureEpoch || 0;
      const sendFn = sessionId
        ? () => tab.cdp.sendToSession(sessionId, 'Network.getResponseBody', { requestId: reqId }, 2_000)
        : () => tab.cdp.send('Network.getResponseBody', { requestId: reqId }, 2_000);
      const promise = Promise.resolve()
        .then(sendFn)
        .then((res) => {
          if (!tabs.has(tab.id) || (tab.captureEpoch || 0) !== clearEpoch) {
            tab.telemetry.recordNetworkBodyStatus?.(reqId, 'debugger_detached', '');
            return;
          }
          if (typeof res?.body !== 'string' || res.body.length === 0) {
            tab.telemetry.recordNetworkBodyStatus?.(reqId, 'empty', '');
            return;
          }
          const parsed = parseAndScrubResponseBody(res.body, {
            base64Encoded: res.base64Encoded === true,
            redactString: (text) => redactSecrets(text),
          });
          if (parsed.ok) {
            storeCapturedResponse(reqId, {
              requestId: reqId,
              kind: 'json',
              parsed: parsed.parsed,
              jsonText: parsed.jsonText,
              byteLength: parsed.byteLength,
              shape: parsed.shape,
            });
            tab.telemetry.recordNetworkResponseShape?.(reqId, parsed.shape);
            tab.telemetry.recordNetworkBodyStatus?.(reqId, null, '');
            return;
          }
          if (parsed.reason === 'oversized') {
            const kb = parsed.byteLength ? `${Math.round(parsed.byteLength / 1024)} KiB` : '';
            tab.telemetry.recordNetworkBodyStatus?.(reqId, 'body_too_large', kb);
            return;
          }
          if (parsed.reason === 'empty') {
            tab.telemetry.recordNetworkBodyStatus?.(reqId, 'empty', '');
            return;
          }
          if (kind === 'text' || parsed.reason === 'non_json' || parsed.reason === 'invalid_json') {
            const textRes = parseAndScrubTextResponseBody(res.body, {
              base64Encoded: res.base64Encoded === true,
              redactString: (text) => redactSecrets(text),
            });
            if (textRes.ok) {
              storeCapturedResponse(reqId, {
                requestId: reqId,
                kind: 'text',
                textBody: textRes.text,
                byteLength: textRes.byteLength,
              });
              tab.telemetry.recordNetworkBodyStatus?.(reqId, null, '');
              return;
            }
            const failReason = textRes.reason === 'oversized' ? 'body_too_large' : textRes.reason;
            const kb = textRes.byteLength ? `${Math.round(textRes.byteLength / 1024)} KiB` : '';
            tab.telemetry.recordNetworkBodyStatus?.(reqId, failReason, kb);
            return;
          }
          tab.telemetry.recordNetworkBodyStatus?.(reqId, parsed.reason || 'non_json', '');
        })
        .catch((err) => {
          if (!tab.capturedResponses.has(reqId)) {
            const diag = classifyCdpBodyError(err);
            const reason =
              diag.reason === 'evicted_or_pre_attach' &&
              typeof reqPageEpoch === 'number' &&
              tab.telemetry.getPageEpoch() !== reqPageEpoch
                ? 'page_navigated'
                : diag.reason;
            tab.telemetry.recordNetworkBodyStatus?.(reqId, reason, diag.detail);
          }
        })
        .finally(() => {
          if (tab.inFlightBodyFetches.get(reqId) === promise) {
            tab.inFlightBodyFetches.delete(reqId);
          }
        });
      tab.inFlightBodyFetches.set(reqId, promise);
      return promise;
    };
    tab.getNetworkPageEpoch = () => tab.telemetry.getPageEpoch();
    tab.getNetwork = async ({ failedOnly = false, clear = false, includeBody = false, requestId = null } = {}) => {
      const targetReqId = requestId !== null && requestId !== undefined ? String(requestId).trim() || null : null;
      if (tab.inFlightBodyFetches.size > 0) {
        const pending = targetReqId
          ? (tab.inFlightBodyFetches.has(targetReqId) ? [tab.inFlightBodyFetches.get(targetReqId)] : [])
          : [...tab.inFlightBodyFetches.values()];
        if (pending.length > 0) {
          let timer = null;
          await Promise.race([
            Promise.allSettled(pending),
            new Promise((resolve) => {
              timer = setTimeout(resolve, BODY_FETCH_AWAIT_MS);
            }),
          ]).finally(() => {
            if (timer) clearTimeout(timer);
          });
        }
      }
      if ((includeBody === true || targetReqId) && tab.cdp?.isAttached?.()) {
        const currentEntries = tab.telemetry.getNetwork({ failedOnly, clear: false });
        const TERMINAL_SKIP = new Set([
          'no_content',
          'binary_or_non_text',
          'streaming',
          'analytics_or_beacon',
          'body_too_large',
          'empty',
          'failed',
          'evicted_or_pre_attach',
        ]);
        const onDemand = [];
        for (let i = currentEntries.length - 1; i >= 0 && onDemand.length < ON_DEMAND_BODY_FETCH_MAX; i -= 1) {
          const entry = currentEntries[i];
          if (!entry?.requestId) continue;
          if (targetReqId && entry.requestId !== targetReqId) continue;
          if (tab.capturedResponses.has(entry.requestId)) continue;
          if (entry.status === null || entry.status === undefined) continue;
          if (entry.bodyUnavailableReason && TERMINAL_SKIP.has(entry.bodyUnavailableReason)) continue;
          const elig = classifyBodyCaptureEligibility({
            mimeType: entry.mimeType,
            contentType: entry.responseContentType,
            url: entry.url,
            type: entry.type,
            status: entry.status,
          });
          if (!elig.capturable) continue;
          onDemand.push(
            fetchAndStoreResponseBody(entry.requestId, {
              reqPageEpoch: entry.pageEpoch,
              kind: elig.kind,
              sessionId: entry.sessionId || null,
            })
          );
        }
        if (onDemand.length > 0) {
          let timer = null;
          await Promise.race([
            Promise.allSettled(onDemand),
            new Promise((resolve) => {
              timer = setTimeout(resolve, BODY_FETCH_AWAIT_MS);
            }),
          ]).finally(() => {
            if (timer) clearTimeout(timer);
          });
        }
      }
      const entries = tab.telemetry.getNetwork({ failedOnly, clear });
      const merged = entries.map((entry) => {
        const captured = tab.capturedResponses.get(entry.requestId);
        const wantBody = includeBody === true || (targetReqId !== null && entry.requestId === targetReqId);
        const isJsonCaptured = Boolean(captured && captured.kind !== 'text');
        const isTextCaptured = Boolean(captured && captured.kind === 'text');
        const next = {
          ...entry,
          url: sanitizeCapturedUrl(entry.url || '', { redactString: (text) => redactSecrets(text) }),
          hasJsonBody: isJsonCaptured,
          hasTextBody: isTextCaptured,
          jsonShape: isJsonCaptured ? (captured.shape ?? null) : null,
          ...(captured?.byteLength !== undefined ? { byteLength: captured.byteLength } : {}),
        };
        if (captured && wantBody) {
          if (captured.kind === 'text') {
            next.textBody = redactSecrets(captured.textBody);
          } else {
            next.jsonBody = redactSecrets(captured.parsed);
          }
          next.byteLength = captured.byteLength;
        }
        return next;
      });
      if (clear) clearCapturedResponses(null);
      return merged;
    };
    const wc = view.webContents;
    tab.getApiEndpoints = (opts = {}) => tab.telemetry.listApiEndpoints(opts);
    tab.getCsrfHints = (origin) => {
      const targetOrigin = origin || (wc.isDestroyed() ? '' : wc.getURL());
      return tab.telemetry.getCsrfHints(targetOrigin);
    };
    tab.waitForLoadSettle = (maxMs = 3_000) => {
      if (wc.isDestroyed() || !wc.isLoading()) return Promise.resolve();
      return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          wc.removeListener('did-stop-loading', finish);
          wc.removeListener('destroyed', finish);
          resolve();
        };
        const timer = setTimeout(finish, maxMs);
        wc.on('did-stop-loading', finish);
        wc.on('destroyed', finish);
        if (wc.isDestroyed() || !wc.isLoading()) finish();
      });
    };
    // `tab.dialog` is the dialog shown (the head of guest-dialogs.js's queue
    // when several frames wait); its id lets the panel answer that one only.
    const setDialog = (dialog) => {
      if (!dialog && !tab.dialog) return;
      tab.dialog = dialog ? { ...dialog, id: nextDialogId++ } : null;
      emitEvent({ type: dialog ? 'dialog-opened' : 'dialog-closed', tabId: tab.id, threadId: tab.threadId });
    };
    // A press held across a dialog is let go without a click once the page
    // moved on (navigation, crash, dialogs cancelled).
    const abandonPendingPress = () => {
      if (tab.pendingPress) tab.pendingPress.cancel = true;
    };
    // JavaScript dialogs never open native UI: the panel and browser_dialog
    // answer them (guest-dialogs.js). Where the hook is unavailable, CDP's
    // dialog events track Electron's native dialog instead.
    tab.guestDialogs = routeGuestDialogs(wc, {
      onOpen: setDialog,
      onClose: ({ cancelled } = {}) => {
        if (cancelled) abandonPendingPress();
        setDialog(null);
      },
    });
    const cdpCallbacks = {
      hasOpenDialog: () => Boolean(tab.dialog),
      onAutoAttachChange: (enabled) => {
        tab.autoAttachEnabled = Boolean(enabled);
      },
      onDetach: () => {
        tab.autoAttachEnabled = false;
        tab.focusEmulated = false;
        tab.turboActive = false;
        tab.turboAllowImages = false;
        tab.turboScriptId = null;
        invalidateShadowEngine(tab);
        tab.inFlightNetwork.clear();
        clearCapturedResponses('debugger_detached');
        tab.lastClipboard = null;
        tab.oopifSessions.clear();
        tab.oopifOwnerNodes.clear();
        tab.enabledOopifSessions.clear();
        if (!tab.guestDialogs?.installed) tab.dialog = null;
        void stopCompositorStream(tab, { skipRemoteStop: true }).catch(() => {});
        invalidateRefs(tab.refs, 'detached');
      },
      onDialog: (dialog) => {
        if (!tab.guestDialogs.installed) setDialog(dialog);
      },
      onNavigationStarted: () => {
        tab.navEpoch = (tab.navEpoch ?? 0) + 1;
      },
      onSameDocumentNavigation: () => {
        noteSameDocumentNavigation(tab);
        invalidateCompositorFrames(tab);
      },
      onMainFrameNavigated: (_url, frame) => {
        tab.navEpoch = (tab.navEpoch ?? 0) + 1;
        tab.lastNavCommittedAt = Date.now();
        abandonPendingPress();
        invalidateShadowEngine(tab);
        invalidateCompositorFrames(tab);
        tab.hasCanvas = false;
        tab.hasPasswordValue = false;
        tab.hasPasswordInputs = false;
        tab.inFlightNetwork.clear();
        const curPageEpoch = tab.telemetry.markNavigation({
          frameId: frame?.id ?? null,
          loaderId: frame?.loaderId ?? null,
        });
        // Keep recently-started pending body fetches (e.g. a POST 201 that immediately triggers
        // a redirect) so their response body can still be captured if Chrome still holds it;
        // only prune older epochs.
        for (const [reqId, pending] of [...tab.pendingCapturableRequests.entries()]) {
          const reqPageEpoch = typeof pending === 'number' ? pending : pending?.pageEpoch ?? 0;
          if (reqPageEpoch < curPageEpoch - 1) {
            tab.pendingCapturableRequests.delete(reqId);
          }
        }
        tab.lastClipboard = null;
        tab.oopifSessions.clear();
        tab.oopifOwnerNodes.clear();
        tab.enabledOopifSessions.clear();
        tab.secretTaintedNodes.clear();
        tab.secretTaintedByEval = false;
        invalidateRefs(tab.refs, 'navigation');
      },
      onConsole: (params) => tab.telemetry.recordConsole(params),
      onNetworkRequest: (params, sessionId = null) => {
        tab.telemetry.recordNetworkRequest(params, sessionId);
        tab.inFlightNetwork.onRequestStart(params?.requestId, params?.type, params?.request?.url);
      },
      onNetworkResponse: (params, sessionId = null) => {
        tab.telemetry.recordNetworkResponse(params, sessionId);
        // Skip proactive response-body buffering on manual user-controlled or
        // sleeping tabs; agent tabs still capture JSON/text passively, and
        // on-demand `browser_network({ includeBody: true })` fetches as needed.
        if (tab.controller === 'user' || tab.asleep) return;
        const reqId = String(params?.requestId ?? '');
        if (!reqId) return;
        let responseContentType = '';
        const respHeaders = params?.response?.headers;
        if (respHeaders && typeof respHeaders === 'object') {
          for (const [k, v] of Object.entries(respHeaders)) {
            if (String(k).toLowerCase() === 'content-type' && typeof v === 'string') {
              responseContentType = v.split(';')[0].trim();
              break;
            }
          }
        }
        const elig = classifyBodyCaptureEligibility({
          mimeType: params?.response?.mimeType,
          contentType: responseContentType,
          url: params?.response?.url,
          type: params?.type,
          status: params?.response?.status,
        });
        if (elig.capturable) {
          tab.telemetry.recordNetworkBodyStatus?.(reqId, null, '');
          tab.pendingCapturableRequests.set(reqId, {
            pageEpoch: tab.telemetry.getPageEpoch(),
            kind: elig.kind,
            sessionId: sessionId || null,
          });
          while (tab.pendingCapturableRequests.size > 200) {
            const oldest = tab.pendingCapturableRequests.keys().next().value;
            if (oldest === undefined) break;
            tab.pendingCapturableRequests.delete(oldest);
          }
        } else if (elig.reason) {
          tab.telemetry.recordNetworkBodyStatus?.(reqId, elig.reason, '');
        }
      },
      onNetworkFinished: (params, sessionId = null) => {
        const reqId = String(params?.requestId ?? '');
        if (!reqId) return;
        tab.inFlightNetwork.onRequestEnd(reqId);
        const pending = tab.pendingCapturableRequests.get(reqId);
        if (pending === undefined) return;
        tab.pendingCapturableRequests.delete(reqId);
        const reqPageEpoch = typeof pending === 'number' ? pending : pending.pageEpoch;
        const kind = typeof pending === 'object' && pending ? pending.kind : 'json';
        const reqSessionId = (typeof pending === 'object' && pending?.sessionId) || sessionId || null;
        const encodedLen = Number(params?.encodedDataLength);
        if (tab.controller === 'user' || tab.asleep) return;
        if (Number.isFinite(encodedLen) && encodedLen > NETWORK_CAPTURE_MAX_BODY_BYTES) {
          tab.telemetry.recordNetworkBodyStatus?.(
            reqId,
            'body_too_large',
            `encoded ${Math.round(encodedLen / 1024)} KiB`
          );
          return;
        }
        void fetchAndStoreResponseBody(reqId, {
          reqPageEpoch,
          kind,
          sessionId: reqSessionId,
        });
      },
      onNetworkFailed: (params) => {
        tab.telemetry.recordNetworkFailed(params);
        const reqId = String(params?.requestId ?? '');
        if (reqId) {
          tab.inFlightNetwork.onRequestEnd(reqId);
          tab.pendingCapturableRequests.delete(reqId);
        }
      },
      onTargetAttached: (params, parentSessionId = null) => {
        if (params?.sessionId && params?.targetInfo) {
          tab.oopifSessions.set(params.sessionId, {
            targetId: params.targetInfo.targetId,
            type: params.targetInfo.type,
            url: params.targetInfo.url || '',
            parentSessionId: parentSessionId || null,
          });
        }
      },
      onTargetDetached: (params) => {
        if (params?.sessionId) {
          tab.oopifSessions.delete(params.sessionId);
          tab.oopifOwnerNodes.delete(params.sessionId);
          tab.enabledOopifSessions.delete(params.sessionId);
        }
      },
      onScreencastFrame: (params) => {
        handleScreencastFrame(tab, params);
      },
      onShadowDirty: (params) => {
        if (matchesShadowContext(tab, params)) {
          markShadowEngineDirty(tab);
        }
      },
      onClipboardCapture: (params) => {
        if (tab.controller !== 'agent') return;
        const captured = parseClipboardBindingPayload(params?.payload, {
          redactString: (text) => redactSecrets(text),
        });
        if (captured) {
          tab.lastClipboard = captured;
        }
      },
    };
    if (warmEntry) {
      warmEntry.hooks.current = cdpCallbacks;
      tab.cdp = warmEntry.cdp;
    } else {
      tab.cdp = createCdp(wc, cdpCallbacks);
    }
    attachGuestPolicy(wc, {
      getProjectPath: () => tab.projectPath,
      getFullAccess: () => tab.fullAccess,
      onBlocked: (reason) => {
        tab.lastBlocked = reason;
        scheduleState();
      },
      onPopup: (details) => {
        const limits = checkTabLimits(tabs.values(), tab.ownerKey);
        if (!limits.ok) {
          tab.lastBlocked = limits.reason;
          scheduleState();
          return null;
        }
        return (options) => {
          const popup = createTab({
            ownerKey: tab.ownerKey,
            threadId: tab.threadId,
            agentId: tab.agentId,
            projectPath: tab.projectPath,
            openedBy: tab.openedBy,
            controller: tab.controller,
            fullAccess: tab.fullAccess,
            adoptWebContents: options?.webContents ?? null,
          });
          // Without a WebContents from Electron the popup has no opener; load it here.
          if (!options?.webContents) {
            void loadUrl(popup, details.url, { waitUntil: 'none', postBody: details.postBody, referrer: details.referrer }).catch(() => {});
          }
          emitEvent({ type: 'popup-opened', tabId: popup.id, threadId: popup.threadId, ownerKey: popup.ownerKey, openerTabId: tab.id });
          return popup.view.webContents;
        };
      },
    });
    for (const event of ['did-stop-loading', 'page-title-updated', 'did-navigate-in-page']) {
      wc.on(event, scheduleState);
    }
    wc.on('did-navigate', () => {
      tab.lastNavCommittedAt = Date.now();
      scheduleState();
    });
    wc.on('did-start-loading', () => {
      tab.navEpoch = (tab.navEpoch ?? 0) + 1;
      scheduleState();
    });
    wc.on('did-start-navigation', (details) => {
      if (details?.isMainFrame && !details.isSameDocument) {
        tab.lastBlocked = null;
        tab.navEpoch = (tab.navEpoch ?? 0) + 1;
      }
    });
    wc.on('before-input-event', () => markHumanInput(tab));
    wc.on('before-mouse-event', (_event, mouse) => {
      if (mouse?.type === 'mouseDown' || mouse?.type === 'mouseWheel') markHumanInput(tab);
    });
    wc.on('render-process-gone', () => {
      tab.crashed = true;
      tab.guestDialogs.cancelAll();
      tab.dialog = null;
      tab.pendingPress = null;
      invalidateShadowEngine(tab);
      void stopCompositorStream(tab, { skipRemoteStop: true }).catch(() => {});
      tab.inFlightNetwork.clear();
      tab.captureEpoch = (tab.captureEpoch || 0) + 1;
      tab.pendingCapturableRequests.clear();
      invalidateRefs(tab.refs, 'navigation');
      scheduleState();
    });
    wc.on('did-finish-load', () => {
      if (tab.crashed) {
        tab.crashed = false;
        scheduleState();
      }
    });
    // window.close() from a popup (or anything else destroying the page) closes its tab.
    wc.once('destroyed', () => {
      if (tabs.get(tab.id) === tab) closeTab(tab);
    });
    // Give agent-controlled tabs a document (and renderer) right away, then
    // attach CDP so boot-time network/console/dialog events are tracked.
    // Pure user-opened tabs defer CDP attachment until an agent interacts with
    // or adopts them (`guestDialogs` already intercepts JS dialogs natively).
    if (!adoptWebContents && !warmEntry) wc.loadURL('about:blank').catch(() => {});
    if (controller !== 'user') void tab.cdp.attach().catch(() => {});
    tabs.set(id, tab);
    attachToWindow(tab);
    scheduleSleep(tab);
    scheduleIdleClose(tab);
    scheduleState();
    return tab;
  };

  // ---- Wake / sleep / idle close ------------------------------------------------------

  const setFocusEmulation = async (tab, enabled) => {
    tab.focusEmulated = enabled;
    if (!enabled && !tab.cdp?.isAttached?.()) return;
    await tab.cdp.send('Emulation.setFocusEmulationEnabled', { enabled }).catch(() => {});
  };

  const sleepTab = (tab) => {
    tab.sleepTimer = null;
    if (!tabs.has(tab.id) || tab.awakeUses > 0 || tab.asleep) return;
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return;
    // A person can keep using the expanded page without any agent calls.
    // Still retire idle automation even while the view is on screen.
    if (!tab.visible) {
      try {
        wc.setBackgroundThrottling(true);
      } catch {}
      tab.asleep = true;
    }
    void stopCompositorStream(tab).catch(() => {});
    // Focus emulation also keeps a hidden page rendering on its own.
    if (tab.focusEmulated) void setFocusEmulation(tab, false);
    // Detach CDP on hidden sleeping user-owned tabs to free debugger overhead
    // (thread-owned tabs keep CDP attached even during temporary "Take control"
    // so refs & captured JSON survive for the owning agent).
    if (
      tab.asleep &&
      tab.ownerKey === USER_OWNER &&
      tab.controller === 'user' &&
      !tab.dialog &&
      !tab.pendingDownload &&
      tab.cdp?.isAttached?.()
    ) {
      try {
        tab.cdp.detach();
      } catch {}
    }
  };

  const scheduleSleep = (tab) => {
    if (tab.sleepTimer) clearTimeout(tab.sleepTimer);
    tab.sleepTimer = setTimeout(() => sleepTab(tab), awakeIdleMs);
  };

  const resumeTab = (tab) => {
    const wc = tab.view.webContents;
    if (!wc.isDestroyed() && tab.asleep) {
      try {
        wc.setBackgroundThrottling(false);
      } catch {}
      tab.asleep = false;
    }
  };

  /**
   * Holds a tab awake for one use: unthrottled again, and (`focus`) with focus
   * emulation back on, as an agent-driven tab had it. Returns the release.
   */
  const wakeTab = async (tab, { focus = false } = {}) => {
    tab.awakeUses += 1;
    if (tab.sleepTimer) {
      clearTimeout(tab.sleepTimer);
      tab.sleepTimer = null;
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      tab.awakeUses = Math.max(0, tab.awakeUses - 1);
      if (tab.awakeUses === 0 && tabs.has(tab.id)) scheduleSleep(tab);
    };
    resumeTab(tab);
    if (focus && !tab.focusEmulated && tab.controller !== 'user') await setFocusEmulation(tab, true);
    return release;
  };

  const clearIdleCloseTimer = (tab) => {
    if (tab.idleCloseTimer) {
      clearTimeout(tab.idleCloseTimer);
      tab.idleCloseTimer = null;
    }
  };

  const scheduleIdleClose = (tab) => {
    clearIdleCloseTimer(tab);
    if (!tabs.has(tab.id)) return;
    const decision = getTabAutoCloseDecision(tab, {
      now: Date.now(),
      idleCloseMs,
      unviewedCloseMs,
      previewSeenMs,
    });
    if (decision.action === 'exempt') return;
    const delayMs = decision.action === 'defer' ? decision.delayMs : 0;
    tab.idleCloseTimer = setTimeout(() => {
      tab.idleCloseTimer = null;
      if (!tabs.has(tab.id)) return;
      const current = getTabAutoCloseDecision(tab, {
        now: Date.now(),
        idleCloseMs,
        unviewedCloseMs,
        previewSeenMs,
      });
      if (current.action === 'exempt') return;
      if (current.action === 'close') {
        rememberIdleClosedTab(tab.id, current.closedAfterMs);
        closeTab(tab);
        return;
      }
      scheduleIdleClose(tab);
    }, delayMs);
  };

  const waitForTurboNavigation = async (tab, url, { timeoutMs, signal } = {}) => {
    const wc = tab.view.webContents;
    const effectiveTimeout = Math.max(100, Math.round(Number(timeoutMs) || 4_000));
    const deadline = Date.now() + effectiveTimeout;
    const landmarkController = new AbortController();
    const onExternalAbort = () => landmarkController.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) landmarkController.abort(signal.reason);
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    let failedResult = null;
    let resolveFail = null;
    const failPromise = new Promise((resolve) => {
      resolveFail = resolve;
    });
    const onFail = (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame && errorCode !== -3) {
        failedResult = { status: 'failed', errorCode, errorDescription, url: validatedURL };
        landmarkController.abort(new Error('did-fail-load'));
        resolveFail?.(failedResult);
      }
    };
    wc.on('did-fail-load', onFail);

    // Wait for the new navigation to commit before probing landmarks so an
    // already-loaded tab never settles immediately on the outgoing document.
    let resolveCommit = null;
    const commitPromise = new Promise((resolve) => {
      resolveCommit = resolve;
    });
    const onDidNavigate = () => resolveCommit?.({ kind: 'committed' });
    const onDidNavigateInPage = (_event, _navUrl, isMainFrame) => {
      if (isMainFrame !== false) resolveCommit?.({ kind: 'committed' });
    };
    const onDomReady = () => resolveCommit?.({ kind: 'committed' });
    const onCommitAbort = () => resolveCommit?.({ kind: 'aborted' });
    const commitTimer = setTimeout(() => resolveCommit?.({ kind: 'timeout' }), effectiveTimeout);
    commitTimer.unref?.();
    wc.on('did-navigate', onDidNavigate);
    wc.on('did-navigate-in-page', onDidNavigateInPage);
    wc.on('dom-ready', onDomReady);
    if (landmarkController.signal.aborted) {
      resolveCommit?.({ kind: 'aborted' });
    } else {
      landmarkController.signal.addEventListener('abort', onCommitAbort, { once: true });
    }

    try {
      const committed = await Promise.race([
        commitPromise,
        failPromise.then((res) => ({ kind: 'fail', res })),
      ]);
      clearTimeout(commitTimer);
      wc.removeListener('did-navigate', onDidNavigate);
      wc.removeListener('did-navigate-in-page', onDidNavigateInPage);
      wc.removeListener('dom-ready', onDomReady);
      landmarkController.signal.removeEventListener('abort', onCommitAbort);

      if (failedResult || committed.kind === 'fail') {
        return failedResult || committed.res;
      }
      if (committed.kind === 'aborted') {
        return { status: 'aborted' };
      }
      if (committed.kind === 'timeout') {
        return { status: 'timeout' };
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return { status: 'timeout' };
      }

      const landmark = await Promise.race([
        waitForTurboLandmark(tab, {
          timeoutMs: remainingMs,
          signal: landmarkController.signal,
          ignoreBlank: url !== 'about:blank',
        }).then((res) => ({ kind: 'landmark', res })),
        failPromise.then((res) => ({ kind: 'fail', res })),
      ]);
      if (failedResult || landmark.kind === 'fail') {
        return failedResult || landmark.res;
      }
      if (landmark.res.settled) return { status: 'loaded', turboReason: landmark.res.reason };
      if (landmark.res.reason === 'aborted') return { status: 'aborted' };
      return { status: 'timeout' };
    } finally {
      clearTimeout(commitTimer);
      wc.removeListener('did-navigate', onDidNavigate);
      wc.removeListener('did-navigate-in-page', onDidNavigateInPage);
      wc.removeListener('dom-ready', onDomReady);
      wc.removeListener('did-fail-load', onFail);
      landmarkController.signal.removeEventListener('abort', onCommitAbort);
      signal?.removeEventListener?.('abort', onExternalAbort);
    }
  };

  const loadUrl = async (tab, rawUrl, { waitUntil = 'load', timeoutMs, postBody = null, referrer = null, caller = null, turbo, allowImages = false, signal } = {}) => {
    const url = normalizeBrowserUrl(rawUrl);
    const fullAccess =
      caller?.accessMode !== undefined ? caller.accessMode === 'full-access' : Boolean(tab.fullAccess);
    const projectPath = caller?.projectPath ?? tab.projectPath ?? null;
    const verdict = checkBrowserUrl(url, { projectPath, topLevel: true, fullAccess });
    if (!verdict.ok) throw new Error(verdict.reason);
    const wc = tab.view.webContents;
    // Attach CDP before starting navigation so boot-time console and network
    // events are captured during initial page loads (skip if a JS dialog holds
    // the renderer, since navigation cancels it).
    if (!tab.dialog) {
      await tab.cdp.attach().catch(() => {});
    }
    if (turbo === true) {
      await enableTurboMode(tab, { allowImages, targetUrl: url });
    } else if (turbo !== true && tab.turboActive) {
      await disableTurboMode(tab).catch(() => {});
    }
    const timeout = navigationTimeout(timeoutMs);
    if (turbo === true && waitUntil !== 'none') {
      const turboTimeout = timeoutMs !== undefined ? timeout : 4_000;
      const turboWaiter = waitForTurboNavigation(tab, url, { timeoutMs: turboTimeout, signal });
      // loadURL rejects for aborted/failed loads; the waiter reports those.
      wc.loadURL(url, loadOptionsFor({ postBody, referrer })).catch(() => {});
      const result = await turboWaiter;
      if (result.status === 'aborted') {
        return describeNavigation(tab, { status: 'failed', errorCode: -3, errorDescription: 'ERR_ABORTED', url }, turboTimeout);
      }
      return describeNavigation(tab, result, turboTimeout);
    }
    const waiter = waitForNavigation(wc, { waitUntil, timeoutMs: timeout });
    // loadURL rejects for aborted/failed loads; the waiter reports those.
    wc.loadURL(url, loadOptionsFor({ postBody, referrer })).catch(() => {});
    const result = await waiter.promise;
    return describeNavigation(tab, result, timeout);
  };

  // Finishes a held download once both the transfer and the user's answer are
  // in. It moves without replacing anything: another download may have taken
  // the name meanwhile, in which case it gets the next free one.
  const settleDownload = async (tab, pending) => {
    if (tab.pendingDownload !== pending) return;
    tab.pendingDownload = null;
    if (pending.accepted && pending.finished === 'completed') {
      try {
        const savedPath = await moveHeldDownload(pending.holdPath, pending.finalPath);
        tab.lastDownload = { path: savedPath, state: 'completed' };
      } catch (error) {
        tab.lastDownload = { path: pending.finalPath, state: `failed (${error?.message ?? error})` };
      }
    } else {
      releaseDownloadPath(pending.finalPath);
      await fs.rm(pending.holdPath, { force: true }).catch(() => {});
      tab.lastDownload = { path: pending.finalPath, state: pending.accepted ? pending.finished : 'cancelled' };
    }
    tab.lastUsedAt = Date.now();
    if (tabs.has(tab.id)) scheduleIdleClose(tab);
    scheduleState();
  };

  const dropPendingDownload = (tab) => {
    const pending = tab.pendingDownload;
    if (!pending) return;
    pending.accepted = false;
    if (!pending.finished) {
      try {
        pending.item.cancel();
      } catch {}
    }
    void settleDownload(tab, pending);
  };

  const closeTab = (tab) => {
    dropPendingDownload(tab);
    tabs.delete(tab.id);
    if (tab.sleepTimer) clearTimeout(tab.sleepTimer);
    if (tab.idleCloseTimer) clearTimeout(tab.idleCloseTimer);
    tab.sleepTimer = null;
    tab.idleCloseTimer = null;
    // Settle held dialogs so no renderer stays blocked on them.
    tab.guestDialogs.cancelAll();
    tab.pendingPress = null;
    invalidateShadowEngine(tab);
    void stopCompositorStream(tab, { skipRemoteStop: true }).catch(() => {});
    tab.inFlightNetwork?.clear();
    tab.captureEpoch = (tab.captureEpoch || 0) + 1;
    tab.capturedResponses?.clear();
    tab.capturedResponseBytes = 0;
    tab.pendingCapturableRequests?.clear();
    for (const [owner, id] of lastTabByOwner) if (id === tab.id) lastTabByOwner.delete(owner);
    if (visibleTabId === tab.id) visibleTabId = null;
    try {
      tab.cdp.detach();
    } catch {}
    try {
      tab.window?.contentView?.removeChildView(tab.view);
    } catch {}
    try {
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
    } catch {}
    scheduleState();
  };

  // ---- Agent access -----------------------------------------------------------------

  const resolveTabForCaller = (tabArg, caller, { mutating }) => {
    if (tabArg !== undefined && tabArg !== null && String(tabArg).trim() !== '') {
      const tab = findTab(tabArg);
      if (!tab) {
        const id = String(tabArg).trim();
        const closedAfterMs = idleClosedTabs.get(id) ?? idleClosedTabs.get(`t${id}`);
        if (closedAfterMs !== undefined) {
          throw new Error(
            `Tab ${tabArg} was closed after ${Math.round(closedAfterMs / 60_000)} minutes without use. Open the page again with browser_open.`
          );
        }
        throw new Error(`There is no tab ${tabArg}. browser_status lists the tabs you can use.`);
      }
      const access = checkTabAccess(tab, caller, { mutating, parents });
      if (!access.ok) throw new Error(access.reason);
      return tab;
    }
    const key = ownerKeyFor(caller);
    const recentId = lastTabByOwner.get(key);
    const recent = recentId ? tabs.get(recentId) : null;
    const candidates = recent
      ? [recent]
      : [...tabs.values()]
          .filter((tab) => tab.ownerKey === key || (!mutating && tab.ownerKey !== USER_OWNER && sameThreadFamily(tab.threadId, caller.threadId, parents)))
          .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    const tab = candidates[0];
    if (!tab) throw new Error('You have no browser tab yet. Open one with browser_open.');
    const access = checkTabAccess(tab, caller, { mutating, parents });
    if (!access.ok) throw new Error(access.reason);
    return tab;
  };

  const touch = (tab, caller) => {
    tab.lastUsedAt = Date.now();
    if (caller) tab.finishedAt = 0;
    if (tab.ownerKey === ownerKeyFor(caller)) lastTabByOwner.set(tab.ownerKey, tab.id);
  };

  // Runs `fn` on the tab's action queue. Mutating actions wait out a moment of
  // human input and refuse while a JavaScript dialog blocks the page. Access
  // is checked again after every wait, so Take over (or closing the tab)
  // while an action is queued or waiting stops it.
  const runOnTab = (tab, caller, fn, { mutating, allowDialog = false } = {}) => {
    if (mutating) tab.queuedMutatingCount = (tab.queuedMutatingCount || 0) + 1;
    const checkAccess = () => {
      if (!tabs.has(tab.id)) throw new Error(`Tab ${tab.id} was closed.`);
      if (!mutating) return;
      const access = checkTabAccess(tab, caller, { mutating, parents });
      if (!access.ok) throw new Error(access.reason);
    };
    const job = async () => {
      try {
        checkAccess();
        if (mutating) {
          const deadline = Date.now() + 2_000;
          while (Date.now() < tab.humanInputUntil && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            checkAccess();
          }
          // An agent tab follows the access mode of whoever drives it now.
          if (tab.openedBy !== 'user') tab.fullAccess = (caller.accessMode ?? 'full-access') === 'full-access';
        }
        if (tab.dialog && !allowDialog) {
          throw new Error(
            `A ${tab.dialog.type} dialog is open in tab ${tab.id}: ${JSON.stringify(tab.dialog.message)}. Answer it with browser_dialog {accept: true|false} first.`
          );
        }
        if (tab.crashed && mutating) {
          tab.crashed = false;
          tab.view.webContents.reload();
          throw new Error(`Tab ${tab.id} had crashed; it is reloading. Try again after browser_wait_for or browser_snapshot.`);
        }
        touch(tab, caller);
        // Every agent use, reads included, runs on an awake tab and restarts
        // its idle-close clock. Skip focus emulation while a JS dialog blocks the
        // renderer, otherwise Emulation.setFocusEmulationEnabled waits on the
        // blocked renderer until the CDP timeout fires.
        const release = await wakeTab(tab, { focus: !tab.dialog });
        try {
          if (mutating) {
            tab.agentBusy += 1;
            tab.lastAgentActionAt = Date.now();
            scheduleState();
            try {
              if (tab.controller !== 'user' && !tab.dialog && !tab.focusEmulated) await setFocusEmulation(tab, true);
              checkAccess();
              // A press still held from a click whose mousedown opened a dialog
              // is let go before this action sends anything.
              await settlePendingPress(tab);
              return await fn(tab);
            } finally {
              tab.agentBusy -= 1;
              scheduleState();
            }
          }
          return await fn(tab);
        } finally {
          release();
          if (tabs.has(tab.id)) {
            tab.lastUsedAt = Date.now();
            scheduleIdleClose(tab);
          }
        }
      } finally {
        if (mutating) tab.queuedMutatingCount = Math.max(0, (tab.queuedMutatingCount || 0) - 1);
      }
    };
    const result = tab.queue.then(job, job);
    tab.queue = result.catch(() => {});
    return result;
  };

  const openTabForAgent = async (caller, { url, waitUntil, timeoutMs, turbo, allowImages = false, signal } = {}) => {
    const ownerKey = ownerKeyFor(caller);
    const limits = checkTabLimits(tabs.values(), ownerKey);
    if (!limits.ok) throw new Error(limits.reason);
    browserUsedOnce = true;
    const warmEntry = popHealthyWarmEntry();
    const tab = createTab({
      ownerKey,
      threadId: caller.threadId,
      agentId: caller.agentId ?? null,
      projectPath: caller.projectPath ?? null,
      openedBy: 'agent',
      controller: 'agent',
      fullAccess: (caller.accessMode ?? 'full-access') === 'full-access',
      warmEntry,
    });
    replenishWarmPool();
    touch(tab, caller);
    emitEvent({ type: 'agent-opened', tabId: tab.id, threadId: tab.threadId });
    if (!url || normalizeBrowserUrl(url) === 'about:blank') {
      if (turbo === true) {
        await enableTurboMode(tab, { allowImages, targetUrl: url || 'about:blank' });
      }
      return { tab, text: `Opened tab ${tab.id} (blank).` };
    }
    try {
      const navigation = await runOnTab(
        tab,
        caller,
        () => loadUrl(tab, url, { waitUntil, timeoutMs, turbo, allowImages, signal }),
        { mutating: true }
      );
      return { tab, text: `Opened tab ${tab.id}. ${navigation.text}`, ok: navigation.ok };
    } catch (error) {
      return { tab, text: `Opened tab ${tab.id}, but: ${error?.message ?? error}`, ok: false };
    }
  };

  // ---- Ephemeral Ghost Tab Execution --------------------------------------------

  const clearGhostSession = async (ses) => {
    await ses.clearStorageData().catch(() => {});
    await ses.clearCache().catch(() => {});
    await ses.clearAuthCache?.().catch?.(() => {});
  };

  const getOrCreateGhostSlot = (slotIndex) => {
    const existing = ghostSlots.get(slotIndex);
    if (existing) return existing;
    const partition = `durango-ghost-slot-${slotIndex}`;
    const ses = electronSession.fromPartition(partition, { cache: false });
    const slot = {
      index: slotIndex,
      partition,
      ses,
      inUse: false,
      activePolicy: null,
    };
    try {
      ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      ses.setPermissionCheckHandler(() => false);
      ses.setDevicePermissionHandler?.(() => false);
      ses.setDisplayMediaRequestHandler?.((_request, callback) => callback({}));
      ses.on('will-download', (_event, item) => {
        try {
          item.cancel();
        } catch {}
      });
      ses.webRequest?.onBeforeSendHeaders((details, callback) => {
        const policy = slot.activePolicy;
        if (!policy || !policy.authenticated || typeof policy.checkHostAsync !== 'function') {
          callback({});
          return;
        }
        let reqUrl;
        try {
          reqUrl = new URL(details.url);
        } catch {
          callback({});
          return;
        }
        if (reqUrl.protocol !== 'http:' && reqUrl.protocol !== 'https:') {
          callback({});
          return;
        }
        const host = reqUrl.hostname.toLowerCase();
        Promise.resolve()
          .then(() => policy.checkHostAsync(host))
          .then((allowed) => {
            if (allowed) {
              callback({});
              return;
            }
            const headers = details.requestHeaders || {};
            const hasCookieHeader = Object.keys(headers).some((k) => k.toLowerCase() === 'cookie');
            if (
              hasCookieHeader ||
              details.resourceType === 'mainFrame' ||
              details.resourceType === 'subFrame'
            ) {
              callback({ cancel: true });
              return;
            }
            callback({});
          })
          .catch(() => {
            callback({ cancel: true });
          });
      });
    } catch {}
    ghostSlots.set(slotIndex, slot);
    return slot;
  };

  const acquireGhostSlot = (signal) => {
    if (disposed) return Promise.reject(new Error('Browser manager was disposed.'));
    if (signal?.aborted) {
      return Promise.reject(signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    }
    for (let i = 0; i < GHOST_POOL_SIZE; i += 1) {
      const slot = getOrCreateGhostSlot(i);
      if (!slot.inUse) {
        slot.inUse = true;
        return Promise.resolve(slot);
      }
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: null,
        reject: null,
        signal,
        onAbort: null,
      };
      const cleanup = () => {
        if (waiter.onAbort && signal) {
          signal.removeEventListener('abort', waiter.onAbort);
        }
      };
      waiter.resolve = (slot) => {
        cleanup();
        resolve(slot);
      };
      waiter.reject = (err) => {
        cleanup();
        reject(err);
      };
      waiter.onAbort = () => {
        const idx = ghostWaiters.indexOf(waiter);
        if (idx !== -1) ghostWaiters.splice(idx, 1);
        waiter.reject(signal?.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      };
      if (signal) {
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      ghostWaiters.push(waiter);
    });
  };

  const releaseGhostSlot = async (slot) => {
    if (!slot) return;
    slot.activePolicy = null;
    await clearGhostSession(slot.ses);
    while (!disposed && ghostWaiters.length > 0) {
      const next = ghostWaiters.shift();
      if (next.signal?.aborted) continue;
      next.resolve(slot);
      return;
    }
    slot.inUse = false;
  };

  const runGhostTabTask = async ({
    url: rawUrl,
    cookies = [],
    authenticated = false,
    isDomainAllowed = null,
    turbo = true,
    allowImages = false,
    mode = 'text',
    query = '',
    maxChars = 4_000,
    maxLines = 80,
    interactiveOnly = false,
    timeoutMs = 12_000,
    signal,
  } = {}) => {
    if (disposed) {
      return {
        ok: false,
        cancelled: true,
        url: String(rawUrl ?? ''),
        title: '',
        text: '',
        error: 'Browser manager was disposed.',
      };
    }
    if (signal?.aborted) {
      return {
        ok: false,
        cancelled: true,
        url: String(rawUrl ?? ''),
        title: '',
        text: '',
        error: 'Aborted before launch.',
      };
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(String(rawUrl ?? '').trim());
    } catch {
      return {
        ok: false,
        cancelled: false,
        url: String(rawUrl ?? ''),
        title: '',
        text: '',
        error: `Invalid ghost tab URL: ${JSON.stringify(rawUrl)}.`,
      };
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return {
        ok: false,
        cancelled: false,
        url: parsedUrl.href,
        title: '',
        text: '',
        error: `Ghost tabs only allow http: and https: URLs (blocked ${parsedUrl.protocol}).`,
      };
    }

    const enforceOptIn = authenticated === true && typeof isDomainAllowed === 'function';
    const hostAllowCache = new Map();
    const checkHostAsync = async (hostname) => {
      const host = String(hostname ?? '').trim().toLowerCase();
      if (!host) return false;
      if (hostAllowCache.has(host)) return hostAllowCache.get(host);
      try {
        const allowed = Boolean(await isDomainAllowed(host));
        hostAllowCache.set(host, allowed);
        return allowed;
      } catch {
        hostAllowCache.set(host, false);
        return false;
      }
    };
    const checkHostSync = (hostname) => {
      const host = String(hostname ?? '').trim().toLowerCase();
      if (!host) return false;
      if (hostAllowCache.has(host)) return hostAllowCache.get(host);
      try {
        const res = isDomainAllowed(host);
        if (res && typeof res.then === 'function') {
          // Async policy cannot block synchronously in Electron navigation events: fail closed.
          void res.then((val) => hostAllowCache.set(host, Boolean(val))).catch(() => hostAllowCache.set(host, false));
          return false;
        }
        const allowed = Boolean(res);
        hostAllowCache.set(host, allowed);
        return allowed;
      } catch {
        hostAllowCache.set(host, false);
        return false;
      }
    };

    if (enforceOptIn) {
      const initialAllowed = await checkHostAsync(parsedUrl.hostname);
      if (!initialAllowed) {
        return {
          ok: false,
          cancelled: false,
          url: parsedUrl.href,
          title: '',
          text: '',
          error: `Authenticated Ghost Tabs require per-domain opt-in. Blocked: ${parsedUrl.hostname}.`,
        };
      }
    }

    const effectiveTimeoutMs = Math.min(30_000, Math.max(500, Math.round(Number(timeoutMs) || 12_000)));
    const deadline = Date.now() + effectiveTimeoutMs;
    const randomId = crypto.randomBytes(8).toString('hex');

    let slot = null;
    let view = null;
    let wc = null;
    let ghostTab = null;
    let blockedNavReason = null;

    const taskController = new AbortController();
    activeGhostControllers.add(taskController);

    const abortActiveGhost = () => {
      try {
        ghostTab?.guestDialogs?.cancelAll();
      } catch {}
      try {
        ghostTab?.cdp?.detach();
      } catch {}
      try {
        if (wc && !wc.isDestroyed()) {
          wc.stop();
          wc.close();
        }
      } catch {}
    };
    taskController.signal.addEventListener('abort', abortActiveGhost, { once: true });

    const onExternalAbort = () => {
      taskController.abort(signal?.reason);
    };
    if (signal) {
      if (signal.aborted) taskController.abort(signal.reason);
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const hardTimer = setTimeout(() => {
      taskController.abort(new Error(`Ghost tab timed out after ${effectiveTimeoutMs}ms.`));
    }, effectiveTimeoutMs);
    hardTimer.unref?.();

    try {
      slot = await acquireGhostSlot(taskController.signal);
      const ses = slot.ses;
      await clearGhostSession(ses);
      slot.activePolicy = enforceOptIn
        ? { authenticated: true, isDomainAllowed, checkHostAsync }
        : null;

      if (taskController.signal.aborted) {
        return {
          ok: false,
          cancelled: Boolean(signal?.aborted),
          url: parsedUrl.href,
          title: '',
          text: '',
          error: signal?.aborted ? 'Cancelled.' : `Ghost tab timed out after ${effectiveTimeoutMs}ms.`,
        };
      }

      if (Array.isArray(cookies) && cookies.length > 0) {
        for (const cookie of cookies) {
          if (taskController.signal.aborted) break;
          if (!cookie || typeof cookie !== 'object' || !cookie.name) continue;
          if (!cookieDomainMatchesHost(cookie.domain, parsedUrl.hostname)) continue;
          const cookiePath = typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path : '/';
          const cookieScheme = cookie.secure ? 'https:' : parsedUrl.protocol;
          const details = {
            // Pin strictly as host-only for `parsedUrl.hostname` by omitting `details.domain`
            // (prevents sibling leakage on parent domains like `.corp.com` and preserves `__Host-` cookies).
            url: `${cookieScheme}//${parsedUrl.hostname}${cookiePath}`,
            name: String(cookie.name),
            value: String(cookie.value ?? ''),
            path: cookiePath,
            secure: Boolean(cookie.secure),
            httpOnly: Boolean(cookie.httpOnly),
          };
          const sameSite = normalizeElectronSameSite(cookie.sameSite);
          if (sameSite) details.sameSite = sameSite;
          const expires =
            typeof cookie.expires === 'number' && Number.isFinite(cookie.expires) && cookie.expires > 0
              ? cookie.expires
              : typeof cookie.expirationDate === 'number' &&
                  Number.isFinite(cookie.expirationDate) &&
                  cookie.expirationDate > 0
                ? cookie.expirationDate
                : null;
          if (expires !== null) {
            details.expirationDate = expires;
          }
          try {
            await ses.cookies.set(details);
          } catch {}
        }
      }

      if (taskController.signal.aborted) {
        return {
          ok: false,
          cancelled: Boolean(signal?.aborted),
          url: parsedUrl.href,
          title: '',
          text: '',
          error: signal?.aborted ? 'Cancelled.' : `Ghost tab timed out after ${effectiveTimeoutMs}ms.`,
        };
      }

      view = new WebContentsView({
        webPreferences: {
          session: ses,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          nodeIntegrationInSubFrames: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
          backgroundThrottling: false,
          spellcheck: false,
          safeDialogs: true,
          navigateOnDragDrop: false,
        },
      });
      view.setBackgroundColor('#ffffff');
      wc = view.webContents;

      attachGuestPolicy(wc, {
        getProjectPath: () => null,
        getFullAccess: () => false,
        onBlocked: () => {},
        onPopup: () => null,
      });

      if (enforceOptIn) {
        const guardOptInNav = (event, targetUrl, isMainFrame = true) => {
          let nextParsed;
          try {
            nextParsed = new URL(String(targetUrl ?? ''));
          } catch {
            event.preventDefault();
            if (isMainFrame) {
              blockedNavReason = `Blocked ghost tab navigation to invalid URL: ${JSON.stringify(targetUrl)}.`;
            }
            return;
          }
          if (nextParsed.protocol === 'about:' && nextParsed.href === 'about:blank') return;
          if (
            (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') ||
            !checkHostSync(nextParsed.hostname)
          ) {
            event.preventDefault();
            if (isMainFrame) {
              blockedNavReason = `Authenticated Ghost Tab blocked navigation to non-opted-in host: ${nextParsed.hostname || nextParsed.href}.`;
              taskController.abort(new Error(blockedNavReason));
            }
          }
        };
        wc.on('will-redirect', (details, legacyUrl) => {
          const targetUrl = typeof details?.url === 'string' ? details.url : legacyUrl;
          const isMainFrame = typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : true;
          guardOptInNav(details, targetUrl, isMainFrame);
        });
        wc.on('will-navigate', (details, legacyUrl) => {
          const targetUrl = typeof details?.url === 'string' ? details.url : legacyUrl;
          const isMainFrame = typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : true;
          guardOptInNav(details, targetUrl, isMainFrame);
        });
        wc.on('will-frame-navigate', (details) => {
          guardOptInNav(details, details?.url, Boolean(details?.isMainFrame));
        });
      }

      ghostTab = {
        id: `g-${randomId}`,
        backend: 'builtin',
        view,
        refs: createRefState(),
        shadowWorld: null,
        shadowLastTree: null,
        autoAttachEnabled: false,
        turboActive: false,
        turboAllowImages: false,
        turboScriptId: null,
        oopifSessions: new Map(),
        oopifOwnerNodes: new Map(),
        enabledOopifSessions: new Set(),
        secretTaintedNodes: new Map(),
        secretTaintedByEval: false,
        dialog: null,
        navEpoch: 0,
        cdp: null,
        guestDialogs: null,
      };

      ghostTab.guestDialogs = routeGuestDialogs(wc, {
        onOpen: () => {
          // Immediately dismiss any modal JS dialog so a ghost tab never hangs.
          try {
            ghostTab.guestDialogs?.cancelAll();
          } catch {}
        },
        onClose: () => {},
      });

      ghostTab.cdp = createCdp(wc, {
        hasOpenDialog: () => false,
        onAutoAttachChange: (enabled) => {
          ghostTab.autoAttachEnabled = Boolean(enabled);
        },
        onNavigationStarted: () => {
          ghostTab.navEpoch += 1;
        },
        onMainFrameNavigated: () => {
          ghostTab.navEpoch += 1;
          invalidateShadowEngine(ghostTab);
          ghostTab.oopifSessions.clear();
          ghostTab.oopifOwnerNodes.clear();
          ghostTab.enabledOopifSessions.clear();
          invalidateRefs(ghostTab.refs, 'navigation');
        },
        onTargetAttached: (params, parentSessionId = null) => {
          if (params?.sessionId && params?.targetInfo) {
            ghostTab.oopifSessions.set(params.sessionId, {
              targetId: params.targetInfo.targetId,
              type: params.targetInfo.type,
              url: params.targetInfo.url || '',
              parentSessionId: parentSessionId || null,
            });
          }
        },
        onTargetDetached: (params) => {
          if (params?.sessionId) {
            ghostTab.oopifSessions.delete(params.sessionId);
            ghostTab.oopifOwnerNodes.delete(params.sessionId);
            ghostTab.enabledOopifSessions.delete(params.sessionId);
          }
        },
      });

      await ghostTab.cdp.attach();
      if (taskController.signal.aborted) {
        return {
          ok: false,
          cancelled: Boolean(signal?.aborted),
          url: parsedUrl.href,
          title: '',
          text: '',
          error: blockedNavReason || (signal?.aborted ? 'Cancelled.' : `Ghost tab timed out after ${effectiveTimeoutMs}ms.`),
        };
      }

      if (turbo !== false) {
        await enableTurboMode(ghostTab, { allowImages, targetUrl: parsedUrl.href });
      }
      if (taskController.signal.aborted) {
        return {
          ok: false,
          cancelled: Boolean(signal?.aborted),
          url: parsedUrl.href,
          title: '',
          text: '',
          error: blockedNavReason || (signal?.aborted ? 'Cancelled.' : `Ghost tab timed out after ${effectiveTimeoutMs}ms.`),
        };
      }

      const remainingForNav = Math.max(250, deadline - Date.now());
      let navResult;
      if (turbo !== false) {
        const navPromise = waitForTurboNavigation(ghostTab, parsedUrl.href, {
          timeoutMs: remainingForNav,
          signal: taskController.signal,
        });
        wc.loadURL(parsedUrl.href).catch(() => {});
        navResult = await navPromise;
      } else {
        const waiter = waitForNavigation(wc, { waitUntil: 'load', timeoutMs: remainingForNav });
        const onAbortWait = () => waiter.cancel();
        taskController.signal.addEventListener('abort', onAbortWait, { once: true });
        wc.loadURL(parsedUrl.href).catch(() => {});
        try {
          navResult = await Promise.race([
            waiter.promise,
            new Promise((resolve) => {
              if (taskController.signal.aborted) resolve({ status: 'aborted' });
              else taskController.signal.addEventListener('abort', () => resolve({ status: 'aborted' }), { once: true });
            }),
          ]);
        } finally {
          taskController.signal.removeEventListener('abort', onAbortWait);
        }
      }

      if (blockedNavReason) {
        return {
          ok: false,
          cancelled: false,
          url: wc.isDestroyed() ? parsedUrl.href : wc.getURL() || parsedUrl.href,
          title: '',
          text: '',
          error: blockedNavReason,
        };
      }

      if (taskController.signal.aborted || navResult?.status === 'aborted') {
        return {
          ok: false,
          cancelled: Boolean(signal?.aborted),
          url: wc.isDestroyed() ? parsedUrl.href : wc.getURL() || parsedUrl.href,
          title: wc.isDestroyed() ? '' : wc.getTitle() || '',
          text: '',
          error: signal?.aborted ? 'Cancelled.' : `Ghost tab timed out after ${effectiveTimeoutMs}ms.`,
        };
      }

      if (navResult?.status === 'timeout') {
        return {
          ok: false,
          cancelled: false,
          url: wc.isDestroyed() ? parsedUrl.href : wc.getURL() || parsedUrl.href,
          title: wc.isDestroyed() ? '' : wc.getTitle() || '',
          text: '',
          error: `Ghost tab timed out after ${effectiveTimeoutMs}ms.`,
        };
      }

      if (navResult?.status === 'failed') {
        return {
          ok: false,
          cancelled: false,
          url: navResult.url || parsedUrl.href,
          title: wc.isDestroyed() ? '' : wc.getTitle() || '',
          text: '',
          error: `${navResult.errorDescription || 'Navigation failed'} (${navResult.errorCode})`,
        };
      }

      if (enforceOptIn) {
        const finalNavUrl = wc.isDestroyed() ? '' : wc.getURL() || '';
        let finalAllowed = false;
        try {
          const finalParsed = new URL(finalNavUrl);
          if (finalParsed.protocol === 'http:' || finalParsed.protocol === 'https:') {
            finalAllowed = await checkHostAsync(finalParsed.hostname);
          }
        } catch {
          finalAllowed = false;
        }
        if (!finalAllowed) {
          return {
            ok: false,
            cancelled: false,
            url: finalNavUrl || parsedUrl.href,
            title: '',
            text: '',
            error: `Authenticated Ghost Tab blocked final URL outside opted-in domains: ${finalNavUrl || '(empty)'}.`,
          };
        }
      }

      if (taskController.signal.aborted) {
        return {
          ok: false,
          cancelled: Boolean(signal?.aborted),
          url: wc.isDestroyed() ? parsedUrl.href : wc.getURL() || parsedUrl.href,
          title: '',
          text: '',
          error: signal?.aborted ? 'Cancelled.' : `Ghost tab timed out after ${effectiveTimeoutMs}ms.`,
        };
      }

      const snap = await snapshotTab(ghostTab, {
        mode: mode === 'outline' ? 'outline' : 'text',
        query: typeof query === 'string' ? query : '',
        maxChars,
        maxLines,
        interactiveOnly: Boolean(interactiveOnly),
      });

      const resolvedFinalUrl = snap.url || (wc.isDestroyed() ? parsedUrl.href : wc.getURL() || parsedUrl.href);
      if (enforceOptIn) {
        let snapHostAllowed = false;
        try {
          const snapParsed = new URL(resolvedFinalUrl);
          if (snapParsed.protocol === 'http:' || snapParsed.protocol === 'https:') {
            snapHostAllowed = await checkHostAsync(snapParsed.hostname);
          }
        } catch {
          snapHostAllowed = false;
        }
        if (!snapHostAllowed) {
          return {
            ok: false,
            cancelled: false,
            url: resolvedFinalUrl,
            title: '',
            text: '',
            error: `Authenticated Ghost Tab blocked snapshot from non-opted-in URL: ${resolvedFinalUrl}.`,
          };
        }
      }

      return {
        ok: true,
        cancelled: false,
        url: resolvedFinalUrl,
        title: snap.title || (wc.isDestroyed() ? '' : wc.getTitle() || ''),
        text: snap.text || '',
        refCount: snap.refCount || 0,
        lineCount: snap.lineCount || 0,
      };
    } catch (error) {
      return {
        ok: false,
        cancelled: Boolean(signal?.aborted) && !blockedNavReason,
        url: wc && !wc.isDestroyed() ? wc.getURL() || parsedUrl.href : parsedUrl.href,
        title: wc && !wc.isDestroyed() ? wc.getTitle() || '' : '',
        text: '',
        error: blockedNavReason || (signal?.aborted ? 'Cancelled.' : error?.message ?? String(error)),
      };
    } finally {
      clearTimeout(hardTimer);
      activeGhostControllers.delete(taskController);
      taskController.signal.removeEventListener('abort', abortActiveGhost);
      signal?.removeEventListener?.('abort', onExternalAbort);
      abortActiveGhost();
      if (slot) {
        await releaseGhostSlot(slot);
      }
    }
  };

  const tabsVisibleTo = (caller) =>
    [...tabs.values()].filter(
      (tab) => tab.ownerKey === USER_OWNER || sameThreadFamily(tab.threadId, caller.threadId, parents)
    );

  // ---- Renderer (person) actions --------------------------------------------------------

  const giveControlToUser = (tab) => {
    tab.controller = 'user';
    tab.finishedAt = 0;
    clearIdleCloseTimer(tab);
    void stopCompositorStream(tab).catch(() => {});
    if (tab.turboActive) void disableTurboMode(tab).catch(() => {});
    if (tab.focusEmulated) void setFocusEmulation(tab, false);

    // Restore native hit testing and keyboard focus together. Reattach the
    // existing view, preserving the page, form state and navigation history.
    // Never pull focus away from a dialog or into a hidden/background tab.
    if (!tab.visible || tab.dialog || tab.crashed || tab.view.webContents.isDestroyed()) return;
    const window = attachToWindow(tab, { reattach: true });
    if (window?.isFocused()) tab.view.webContents.focus();
  };

  const userActions = {
    list: () => state(),
    create: async ({ url, projectPath, threadId } = {}) => {
      const tab = createTab({
        ownerKey: USER_OWNER,
        threadId: typeof threadId === 'string' ? threadId : null,
        projectPath: typeof projectPath === 'string' && projectPath ? projectPath : null,
        openedBy: 'user',
        controller: 'user',
        fullAccess: true,
      });
      visibleTabId = tab.id;
      applyLayout();
      if (url) {
        try {
          await loadUrl(tab, url, { waitUntil: 'none' });
        } catch (error) {
          tab.lastBlocked = error?.message ?? String(error);
        }
      }
      scheduleState();
      return { ok: true, tabId: tab.id };
    },
    navigate: async ({ tabId, url }) => {
      const tab = findTab(tabId);
      if (!tab) return { ok: false, error: 'No such tab.' };
      markHumanInput(tab);
      if (tab.turboActive) void disableTurboMode(tab).catch(() => {});
      try {
        await loadUrl(tab, url, { waitUntil: 'none', turbo: false });
        return { ok: true };
      } catch (error) {
        tab.lastBlocked = error?.message ?? String(error);
        scheduleState();
        return { ok: false, error: tab.lastBlocked };
      }
    },
    back: ({ tabId }) => {
      const tab = findTab(tabId);
      if (tab?.view.webContents.navigationHistory.canGoBack()) {
        markHumanInput(tab);
        tab.view.webContents.navigationHistory.goBack();
      }
      return { ok: Boolean(tab) };
    },
    forward: ({ tabId }) => {
      const tab = findTab(tabId);
      if (tab?.view.webContents.navigationHistory.canGoForward()) {
        markHumanInput(tab);
        tab.view.webContents.navigationHistory.goForward();
      }
      return { ok: Boolean(tab) };
    },
    reload: ({ tabId }) => {
      const tab = findTab(tabId);
      if (tab) {
        markHumanInput(tab);
        tab.view.webContents.reload();
      }
      return { ok: Boolean(tab) };
    },
    stop: ({ tabId }) => {
      const tab = findTab(tabId);
      tab?.view.webContents.stop();
      return { ok: Boolean(tab) };
    },
    close: ({ tabId }) => {
      const tab = findTab(tabId);
      if (tab) closeTab(tab);
      return { ok: Boolean(tab) };
    },
    select: ({ tabId }) => {
      const tab = tabId ? findTab(tabId) : null;
      visibleTabId = tab ? tab.id : null;
      applyLayout();
      scheduleState();
      return { ok: true };
    },
    setBounds: (bounds) => {
      const valid =
        bounds &&
        ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(Number(bounds[key]))) &&
        bounds.width > 0 &&
        bounds.height > 0;
      panelBounds = valid
        ? {
            x: Math.round(bounds.x),
            y: Math.round(bounds.y),
            width: Math.max(1, Math.round(bounds.width)),
            height: Math.max(1, Math.round(bounds.height)),
          }
        : null;
      applyLayout();
      return { ok: true };
    },
    // Small JPEG of a tab for the corner preview (the panel shows the live
    // view only when expanded). stayHidden: a hidden tab paints for it.
    thumbnail: async ({ tabId, width }) => {
      const tab = findTab(tabId);
      if (!tab || tab.crashed) return { ok: false };
      // The preview is on screen, so the tab it shows stays awake while it
      // refreshes (every few seconds); it sleeps again once the preview goes.
      const now = Date.now();
      tab.previewedAt = now;
      tab.lastViewedAt = now;
      scheduleIdleClose(tab);
      // Coalesce concurrent thumbnail polls so a slow hidden-view capture
      // cannot pile up awakeUses holds on the tab.
      if (tab.thumbnailInFlight) return tab.thumbnailInFlight;
      const target = Math.max(120, Math.min(Math.round(Number(width) || 640), 960));
      const run = (async () => {
        const release = await wakeTab(tab);
        let image = null;
        let captureTimer = null;
        try {
          try {
            image = await Promise.race([
              tab.view.webContents.capturePage(undefined, { stayHidden: true }),
              new Promise((_, reject) => {
                captureTimer = setTimeout(() => reject(new Error('thumbnail capturePage timed out')), 1_200);
              }),
            ]);
          } catch {
            image = null;
          } finally {
            clearTimeout(captureTimer);
          }
          if (image && !image.isEmpty()) {
            if (image.getSize().width > target) image = image.resize({ width: target, quality: 'good' });
            return { ok: true, dataUrl: `data:image/jpeg;base64,${image.toJPEG(72).toString('base64')}` };
          }
          // Fallback to CDP Page.captureScreenshot when hidden-view capturePage
          // stalls or returns empty (e.g. Linux Electron Viz compositor).
          if (!tab.dialog && tabs.has(tab.id)) {
            if (!tab.visible && !tab.focusEmulated && tab.controller !== 'user') {
              await setFocusEmulation(tab, true);
            }
            const clip = await computeCdpScreenshotClip(tab, target);
            let shot = null;
            let timedOut = false;
            if (clip) {
              shot = await tab.cdp
                .send('Page.captureScreenshot', { format: 'jpeg', quality: 72, clip }, 1_500)
                .catch((err) => {
                  if (/timed out/i.test(String(err?.message ?? err))) timedOut = true;
                  return null;
                });
            }
            if (!shot?.data && !timedOut) {
              shot = await tab.cdp
                .send('Page.captureScreenshot', { format: 'jpeg', quality: 72 }, 1_500)
                .catch(() => null);
            }
            if (shot?.data) {
              return { ok: true, dataUrl: `data:image/jpeg;base64,${shot.data}` };
            }
          }
          return { ok: false };
        } finally {
          release();
          if (tabs.has(tab.id)) scheduleIdleClose(tab);
        }
      })().finally(() => {
        if (tab.thumbnailInFlight === run) tab.thumbnailInFlight = null;
      });
      tab.thumbnailInFlight = run;
      return run;
    },
    setVisible: (visible) => {
      panelVisible = visible === true;
      applyLayout();
      return { ok: true };
    },
    takeControl: ({ tabId }) => {
      const tab = findTab(tabId);
      if (!tab) return { ok: false };
      giveControlToUser(tab);
      scheduleState();
      return { ok: true };
    },
    releaseControl: ({ tabId }) => {
      const tab = findTab(tabId);
      if (!tab || tab.ownerKey === USER_OWNER) return { ok: false };
      tab.controller = 'agent';
      if (!tab.dialog) void tab.cdp.attach().catch(() => {});
      const now = Date.now();
      tab.lastUsedAt = now;
      if (tab.visible) tab.lastViewedAt = now;
      scheduleIdleClose(tab);
      scheduleState();
      return { ok: true };
    },
    // "Let agent use": a tab the person opened goes to the focused thread.
    adopt: ({ tabId, threadId, projectPath }) => {
      const tab = findTab(tabId);
      if (!tab || typeof threadId !== 'string' || !threadId) return { ok: false };
      const limits = checkTabLimits([...tabs.values()].filter((other) => other !== tab), threadId);
      if (!limits.ok) return { ok: false, error: limits.reason };
      tab.ownerKey = threadId;
      tab.threadId = threadId;
      tab.agentId = null;
      tab.controller = 'agent';
      if (!tab.dialog) void tab.cdp.attach().catch(() => {});
      if (typeof projectPath === 'string' && projectPath) tab.projectPath = projectPath;
      lastTabByOwner.set(threadId, tab.id);
      scheduleState();
      return { ok: true };
    },
    // "Revoke": returns a user-opened tab back to private user-only ownership.
    revoke: ({ tabId }) => {
      const tab = findTab(tabId);
      if (!tab || tab.openedBy !== 'user' || tab.ownerKey === USER_OWNER) return { ok: false };
      tab.ownerKey = USER_OWNER;
      tab.threadId = null;
      tab.agentId = null;
      for (const [owner, id] of lastTabByOwner) {
        if (id === tab.id) lastTabByOwner.delete(owner);
      }
      giveControlToUser(tab);
      scheduleState();
      return { ok: true };
    },
    setOptions: ({ askBeforeDownload } = {}) => {
      if (typeof askBeforeDownload === 'boolean') downloadOptions.askBeforeDownload = askBeforeDownload;
      return { ok: true };
    },
    answerDownload: async ({ tabId, id, accept }) => {
      const tab = findTab(tabId);
      const pending = tab?.pendingDownload;
      if (!pending || (id && pending.id !== id)) return { ok: false };
      if (accept !== true) {
        dropPendingDownload(tab);
        return { ok: true };
      }
      pending.accepted = true;
      if (pending.finished) await settleDownload(tab, pending);
      else scheduleState();
      return { ok: true };
    },
    // `dialogId`: the dialog the panel showed; a different one (the one it
    // showed was answered meanwhile and the next took its place) is left open.
    answerDialog: async ({ tabId, dialogId, accept, promptText }) => {
      const tab = findTab(tabId);
      if (!tab?.dialog) return { ok: false };
      if (dialogId !== undefined && dialogId !== null && tab.dialog.id !== dialogId) return { ok: false };
      try {
        await answerTabDialog(tab, { accept, promptText });
        scheduleState();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error?.message ?? String(error) };
      }
    },
    // `finished`: the thread stopped working, so its idle, unviewed agent tabs
    // auto-close after `unviewedCloseMs` (2 minutes) instead of costing CPU and
    // GPU indefinitely — never while the user is actively viewing them. Tabs
    // the person opened ("Let agent use") or is driving stay; deleting the
    // thread (no `finished`) closes all of its tabs immediately.
    closeThreadTabs: ({ threadId, finished = false }) => {
      const now = Date.now();
      for (const tab of [...tabs.values()]) {
        if (tab.threadId !== threadId || tab.ownerKey === USER_OWNER) continue;
        if (!finished) {
          closeTab(tab);
          continue;
        }
        if (tab.openedBy === 'user' || tab.controller === 'user') continue;
        if (!tab.finishedAt) tab.finishedAt = now;
        scheduleIdleClose(tab);
      }
      return { ok: true };
    },
    setThreadParents: (map) => {
      const next = new Map();
      if (map && typeof map === 'object') {
        for (const [child, parent] of Object.entries(map)) {
          if (typeof parent === 'string' && parent) next.set(child, parent);
        }
      }
      parents = next;
      return { ok: true };
    },
    clearData: async () => {
      const browserSession = getBrowserSession();
      await browserSession.clearStorageData();
      await browserSession.clearCache();
      try {
        await browserSession.clearAuthCache();
      } catch {}
      return { ok: true };
    },
  };

  // Old screenshots are only references in transcripts; keep a week.
  void (async () => {
    try {
      const directory = browserScreenshotsDirectory();
      const now = Date.now();
      for (const name of await fs.readdir(directory)) {
        const filePath = path.join(directory, name);
        const stat = await fs.stat(filePath).catch(() => null);
        if (stat && now - stat.mtimeMs > SCREENSHOT_RETENTION_MS) await fs.rm(filePath, { force: true });
      }
    } catch {}
  })();

  const dispose = () => {
    disposed = true;
    for (const controller of [...activeGhostControllers]) {
      try {
        controller.abort(new Error('Browser manager was disposed.'));
      } catch {}
    }
    activeGhostControllers.clear();
    while (ghostWaiters.length > 0) {
      const waiter = ghostWaiters.shift();
      try {
        waiter.reject(new Error('Browser manager was disposed.'));
      } catch {}
    }
    drainWarmPool();
    if (stateTimer) {
      clearTimeout(stateTimer);
      stateTimer = null;
    }
    for (const tab of [...tabs.values()]) closeTab(tab);
    if (stateTimer) {
      clearTimeout(stateTimer);
      stateTimer = null;
    }
  };

  return {
    tabs,
    get parents() {
      return parents;
    },
    findTab,
    state,
    createTab,
    closeTab,
    loadUrl,
    resolveTabForCaller,
    runOnTab,
    openTabForAgent,
    runGhostTabTask,
    tabsVisibleTo,
    touch,
    applyLayout,
    userActions,
    emitEvent,
    scheduleState,
    closeAll: dispose,
    dispose,
  };
};
