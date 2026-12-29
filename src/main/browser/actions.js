// Page actions of Durango Code's browser backend (both Built-in Electron tabs
// and Signed-in Chrome tabs via CDP). Every action throws an Error whose
// message is safe to hand to the model; browser-tools.js turns it into a tool
// error.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describeAncestor, matchesWithin, normalizeWithin } from './semantic-scope.js';
import { beginRefGeneration, formatLastKnownRefHint, getLastKnownRefMeta, getRefMeta, resolveRef } from './policy.js';
import {
  buildReadableTextFromAXTree,
  buildSnapshot,
  buildSnapshotFromShadowTree,
  diffSnapshot,
  formatReadableTextSnapshot,
  parseQueryClauses,
} from './snapshot.js';
import {
  formatCapturedNetworkOutput,
  queryCapturedNetwork,
  sanitizeCapturedUrl,
} from './network-capture.js';
import { createApiEndpointIndex } from './api-shortcut.js';
import {
  getLiveCompositorFrame,
  invalidateCompositorFrames,
  stopCompositorStream,
} from './compositor-stream.js';
import { groundSpatialTarget, isVisualOrCanvasPage } from './spatial-grounding.js';
import {
  evalInShadowWorld,
  waitForShadowChange,
  isShadowEngineAttached,
  markShadowEngineDirty,
  resolveShadowBackendNodeId,
  resolveShadowObjectId,
  shadowFillBatch,
  shadowPrepareClick,
  shadowPrepareTextInput,
  shadowRemoveOverlay,
  shadowRenderOverlays,
  shadowScrollIntoView,
  shadowSelectOption,
  shadowCountVisibleIframes,
  shadowSettle,
  shadowSnapshot,
  shadowExtractText,
} from './shadow-engine.js';

const isInsidePath = (child, parent) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

export const EVALUATE_MAX_CHARS = 32 * 1024;
export const NAVIGATION_DEFAULT_TIMEOUT_MS = 15_000;
export const NAVIGATION_MAX_TIMEOUT_MS = 30_000;
export const WAIT_FOR_DEFAULT_TIMEOUT_MS = 10_000;
export const SCREENSHOT_MAX_WIDTH = 1280;
export const TELEMETRY_MAX_ENTRIES = 100;
export const ANNOTATE_MAX_REFS = 120;
export const RESIZE_PRESETS = {
  mobile: { width: 390, height: 844, mobile: true, deviceScaleFactor: 3 },
  tablet: { width: 820, height: 1180, mobile: true, deviceScaleFactor: 2 },
  desktop: { width: 1280, height: 800, mobile: false, deviceScaleFactor: 0 },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clampTimeout = (value, fallback, max) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.min(max, Math.max(100, Math.round(number)));
};

export const hasWebContents = (tab) => Boolean(tab?.view?.webContents);

export const getTabUrl = (tab) => {
  if (typeof tab?.getUrl === 'function') return tab.getUrl() || '';
  try {
    return tab?.view?.webContents?.getURL?.() || '';
  } catch {
    return '';
  }
};

export const getTabTitle = (tab) => {
  if (typeof tab?.getTitle === 'function') return tab.getTitle() || '';
  try {
    return tab?.view?.webContents?.getTitle?.() || '';
  } catch {
    return '';
  }
};

export const isTabLoading = (tab) => {
  if (typeof tab?.isLoading === 'function') return Boolean(tab.isLoading());
  try {
    return Boolean(tab?.view?.webContents?.isLoading?.());
  } catch {
    return false;
  }
};

export const pageLine = (tab) => {
  const url = getTabUrl(tab) || 'about:blank';
  const title = getTabTitle(tab);
  return title ? `${url} · ${JSON.stringify(title)}` : url;
};

const sendCdp = (tab, method, params = {}, timeoutMs, sessionId = null) => {
  if (sessionId && typeof tab.cdp?.sendToSession === 'function') {
    return tab.cdp.sendToSession(sessionId, method, params, timeoutMs);
  }
  return tab.cdp.send(method, params, timeoutMs);
};

// ---- Telemetry ring buffers (console + network) ------------------------------

const formatRemoteArg = (arg) => {
  if (!arg || typeof arg !== 'object') return String(arg ?? '');
  if ('value' in arg) {
    if (typeof arg.value === 'string') return arg.value;
    try {
      return JSON.stringify(arg.value);
    } catch {
      return String(arg.value);
    }
  }
  if (typeof arg.description === 'string') return arg.description;
  if (typeof arg.unserializableValue === 'string') return arg.unserializableValue;
  return String(arg.type ?? '');
};

export const createTabTelemetry = ({
  maxConsole = TELEMETRY_MAX_ENTRIES,
  maxNetwork = TELEMETRY_MAX_ENTRIES,
  redactString,
} = {}) => {
  let consoleEntries = [];
  let networkEntries = [];
  const networkById = new Map();
  const apiIndex = createApiEndpointIndex({ redactString });
  let pageEpoch = 0;
  let mainFrameId = null;
  let currentLoaderId = null;

  const markNavigation = ({ frameId = null, loaderId = null } = {}) => {
    const normFrame = typeof frameId === 'string' && frameId ? frameId : null;
    const normLoader = typeof loaderId === 'string' && loaderId ? loaderId : null;
    if (normFrame) mainFrameId = normFrame;
    if (normLoader && normLoader === currentLoaderId) {
      return pageEpoch;
    }
    pageEpoch += 1;
    currentLoaderId = normLoader;
    return pageEpoch;
  };

  const getPageEpoch = () => pageEpoch;

  const recordConsole = (params = {}) => {
    const args = Array.isArray(params.args) ? params.args : [];
    const text = args.map(formatRemoteArg).join(' ').slice(0, 2000);
    const frame = params.stackTrace?.callFrames?.[0];
    consoleEntries.push({
      ts: Date.now(),
      level: String(params.type || 'log'),
      text,
      url: typeof frame?.url === 'string' ? frame.url : '',
      line: typeof frame?.lineNumber === 'number' ? frame.lineNumber + 1 : null,
    });
    if (consoleEntries.length > maxConsole) {
      consoleEntries = consoleEntries.slice(consoleEntries.length - maxConsole);
    }
  };

  const recordNetworkRequest = (params = {}, sessionId = null) => {
    const requestId = String(params.requestId ?? '');
    if (!requestId) return;
    const reqType = String(params.type || '');
    const rawUrl = String(params.request?.url || '');
    const isDocument = reqType.toLowerCase() === 'document';
    const isRedirect = Boolean(params.redirectResponse) || networkById.has(requestId);
    const frameId = typeof params.frameId === 'string' && params.frameId ? params.frameId : null;
    const initiatorType = String(params.initiator?.type || '').toLowerCase();
    const isLikelySubframe =
      Boolean(sessionId) ||
      initiatorType === 'parser' ||
      initiatorType === 'script' ||
      (typeof params.documentURL === 'string' &&
        params.documentURL &&
        rawUrl &&
        params.documentURL !== rawUrl);
    const isMainFrame = mainFrameId
      ? (!frameId || frameId === mainFrameId) && !sessionId
      : !isLikelySubframe;
    if (isDocument && !isRedirect && isMainFrame) {
      if (!mainFrameId && frameId && (!initiatorType || initiatorType === 'other')) {
        mainFrameId = frameId;
      }
      const loaderId =
        typeof params.loaderId === 'string' && params.loaderId ? params.loaderId : requestId;
      if (loaderId !== currentLoaderId) {
        pageEpoch += 1;
        currentLoaderId = loaderId;
      }
    }
    const existing = networkById.get(requestId);
    const entry = {
      requestId,
      ts: Date.now(),
      pageEpoch: existing?.pageEpoch ?? pageEpoch,
      method: String(params.request?.method || 'GET'),
      url: sanitizeCapturedUrl(rawUrl, { redactString }),
      type: reqType,
      status: null,
      statusText: '',
      mimeType: '',
      responseContentType: existing?.responseContentType || '',
      ...(sessionId ? { sessionId } : existing?.sessionId ? { sessionId: existing.sessionId } : {}),
      ok: null,
      failed: false,
      errorText: '',
      bodyUnavailableReason: null,
      bodyUnavailableDetail: '',
    };
    apiIndex.recordRequest({
      method: params.request?.method || 'GET',
      url: rawUrl,
      type: reqType,
      requestHeaders: params.request?.headers || null,
      postData: params.request?.postData ?? null,
      pageEpoch: entry.pageEpoch,
    });
    if (existing) {
      Object.assign(existing, entry);
      return;
    }
    networkEntries.push(entry);
    networkById.set(requestId, entry);
    while (networkEntries.length > maxNetwork) {
      const dropped = networkEntries.shift();
      if (dropped) networkById.delete(dropped.requestId);
    }
  };

  const recordNetworkResponse = (params = {}, sessionId = null) => {
    const requestId = String(params.requestId ?? '');
    const response = params.response || {};
    let entry = networkById.get(requestId);
    if (!entry) {
      entry = {
        requestId,
        ts: Date.now(),
        pageEpoch,
        method: 'GET',
        url: sanitizeCapturedUrl(response.url || '', { redactString }),
        type: String(params.type || ''),
        status: null,
        statusText: '',
        mimeType: '',
        responseContentType: '',
        ...(sessionId ? { sessionId } : {}),
        ok: null,
        failed: false,
        errorText: '',
        bodyUnavailableReason: null,
        bodyUnavailableDetail: '',
      };
      networkEntries.push(entry);
      if (requestId) networkById.set(requestId, entry);
      while (networkEntries.length > maxNetwork) {
        const dropped = networkEntries.shift();
        if (dropped) networkById.delete(dropped.requestId);
      }
    }
    const status = typeof response.status === 'number' ? response.status : null;
    entry.status = status;
    entry.statusText = String(response.statusText || '');
    entry.mimeType = String(response.mimeType || '');
    if (!entry.type && typeof params.type === 'string' && params.type) {
      entry.type = params.type;
    }
    if (sessionId && !entry.sessionId) {
      entry.sessionId = sessionId;
    }
    if (response.headers && typeof response.headers === 'object') {
      for (const [k, v] of Object.entries(response.headers)) {
        if (String(k).toLowerCase() === 'content-type' && typeof v === 'string') {
          entry.responseContentType = v.split(';')[0].trim().slice(0, 120);
          break;
        }
      }
    }
    if (status !== null) {
      entry.ok = status < 400;
      entry.failed = status >= 400;
    }
    apiIndex.recordResponse({
      method: entry.method,
      url: response.url || entry.url,
      status,
      mimeType: entry.mimeType || entry.responseContentType,
    });
  };

  const recordNetworkBodyStatus = (requestId, reason, detail = '') => {
    const id = String(requestId ?? '');
    if (!id) return false;
    const entry = networkById.get(id);
    if (!entry) return false;
    entry.bodyUnavailableReason = reason ? String(reason) : null;
    entry.bodyUnavailableDetail = detail ? String(detail) : '';
    return true;
  };

  const recordNetworkResponseShape = (requestId, shape) => {
    const id = String(requestId ?? '');
    if (!id || !shape || typeof shape !== 'object') return false;
    const entry = networkById.get(id);
    if (!entry) return false;
    return apiIndex.recordResponse({
      method: entry.method,
      url: entry.url,
      status: entry.status,
      mimeType: entry.mimeType,
      jsonShape: shape,
    });
  };

  const recordNetworkFailed = (params = {}) => {
    const requestId = String(params.requestId ?? '');
    const entry = networkById.get(requestId);
    if (!entry) return;
    entry.failed = true;
    entry.ok = false;
    entry.errorText = String(params.errorText || (params.canceled ? 'canceled' : 'failed'));
    if (!entry.bodyUnavailableReason) {
      entry.bodyUnavailableReason = 'failed';
      entry.bodyUnavailableDetail = entry.errorText;
    }
  };

  const getConsole = ({ level, clear = false } = {}) => {
    const normalized = typeof level === 'string' && level.trim() ? level.trim().toLowerCase() : null;
    const filtered = normalized
      ? consoleEntries.filter((entry) => entry.level.toLowerCase() === normalized)
      : [...consoleEntries];
    if (clear) consoleEntries = [];
    return filtered;
  };

  const getNetwork = ({ failedOnly = false, clear = false } = {}) => {
    const filtered = failedOnly
      ? networkEntries.filter((entry) => entry.failed === true)
      : [...networkEntries];
    if (clear) {
      networkEntries = [];
      networkById.clear();
    }
    return filtered;
  };

  const clear = () => {
    consoleEntries = [];
    networkEntries = [];
    networkById.clear();
    apiIndex.clear();
  };

  const getApiIndex = () => apiIndex;
  const listApiEndpoints = (opts) => apiIndex.list(opts);
  const getCsrfHints = (origin) => apiIndex.getCsrfHintsForOrigin(origin);

  return {
    recordConsole,
    recordNetworkRequest,
    recordNetworkResponse,
    recordNetworkResponseShape,
    recordNetworkBodyStatus,
    recordNetworkFailed,
    markNavigation,
    getPageEpoch,
    getConsole,
    getNetwork,
    getApiIndex,
    listApiEndpoints,
    getCsrfHints,
    clear,
  };
};

// ---- Snapshots ---------------------------------------------------------------

const flattenFrames = (frameTree) => {
  const out = [];
  const walk = (node) => {
    for (const child of node?.childFrames ?? []) {
      out.push(child.frame);
      walk(child);
    }
  };
  walk(frameTree);
  return out;
};

const maskedNodeIds = async (tab, sessionId = null) => {
  const ids = new Set();
  if (tab?.secretTaintedNodes && tab.secretTaintedNodes.size > 0) {
    for (const entry of tab.secretTaintedNodes.values()) {
      if (typeof entry?.backendNodeId === 'number' && (entry.sessionId ?? null) === (sessionId ?? null)) {
        ids.add(entry.backendNodeId);
      }
    }
  }
  try {
    const { root } = await sendCdp(tab, 'DOM.getDocument', { depth: 0 }, 2_000, sessionId);
    const { nodeIds } = await sendCdp(
      tab,
      'DOM.querySelectorAll',
      { nodeId: root.nodeId, selector: 'input[type="password" i]' },
      2_000,
      sessionId
    );
    if (nodeIds?.length) {
      await Promise.all(
        nodeIds.map(async (nodeId) => {
          try {
            const { node } = await sendCdp(tab, 'DOM.describeNode', { nodeId }, 2_000, sessionId);
            if (typeof node?.backendNodeId === 'number') ids.add(node.backendNodeId);
          } catch {}
        })
      );
    }
  } catch {}
  return ids;
};

const isTaintMatchingShadowWorld = (tab, entry) => {
  if (!entry || typeof entry.shadowId !== 'number' || entry.sessionId) return false;
  const sw = tab?.shadowWorld;
  if (!sw || typeof sw.contextId !== 'number') return false;
  if (typeof entry.shadowWorldEpoch !== 'number' || entry.shadowWorldEpoch !== sw.epoch) return false;
  if (typeof entry.shadowContextId === 'number' && entry.shadowContextId !== sw.contextId) return false;
  return true;
};

const hasStaleNonPasswordShadowTaint = (tab) => {
  if (!tab?.secretTaintedNodes || tab.secretTaintedNodes.size === 0) return false;
  for (const entry of tab.secretTaintedNodes.values()) {
    if (!entry || entry.isPassword) continue;
    if (typeof entry.shadowId === 'number' && !entry.sessionId) {
      if (!isTaintMatchingShadowWorld(tab, entry)) return true;
    } else if (typeof entry.backendNodeId === 'number' && !entry.sessionId) {
      // CDP-only non-password taint in main frame cannot be tracked by shadowId.
      return true;
    }
  }
  return false;
};

const collectShadowSecretTaintedSids = (tab) => {
  if (!tab?.secretTaintedNodes || tab.secretTaintedNodes.size === 0) return [];
  const sids = [];
  for (const entry of tab.secretTaintedNodes.values()) {
    if (isTaintMatchingShadowWorld(tab, entry)) sids.push(entry.shadowId);
  }
  return sids;
};

// Semantic resolution and guards refresh refs privately. Only delivered outlines
// can advance the baseline used by the model's next inline diff.
const recordOutline = (tab, snapshot, internal) => {
  tab.lastOutlineText = snapshot.text;
  if (!internal) tab.lastSnapshot = snapshot.baselineSnapshot ?? snapshot;
};

// Runs on an iframe element: whether the Shadow Engine can reach it, i.e. no
// closed shadow root (Cloudflare Turnstile uses one) or cross-origin document
// sits between it and the top page.
const FRAME_OWNER_REACHABLE_FN = `function () {
  let node = this;
  for (let depth = 0; depth < 64; depth += 1) {
    const root = node.getRootNode();
    if (root.nodeType === 11) {
      if (root.mode !== 'open' || !root.host) return false;
      node = root.host;
      continue;
    }
    const view = root.nodeType === 9 ? root.defaultView : null;
    if (!view) return false;
    if (view === view.top) return true;
    node = view.frameElement;
    if (!node) return false;
  }
  return false;
}`;

const isFrameOwnerReachable = async (tab, info) => {
  if (typeof info.ownerReachable === 'boolean') return info.ownerReachable;
  let objectId = null;
  try {
    const { backendNodeId } = await tab.cdp.send('DOM.getFrameOwner', { frameId: info.targetId }, 1_000);
    ({ objectId } = (await tab.cdp.send('DOM.resolveNode', { backendNodeId }, 1_000)).object);
    const { result } = await tab.cdp.send(
      'Runtime.callFunctionOn',
      { objectId, functionDeclaration: FRAME_OWNER_REACHABLE_FN, returnByValue: true },
      1_000
    );
    if (typeof result?.value === 'boolean') info.ownerReachable = result.value;
    return info.ownerReachable === true;
  } catch {
    return false;
  } finally {
    if (objectId) void tab.cdp.send('Runtime.releaseObject', { objectId }, 1_000).catch(() => {});
  }
};

// Reading cross-process frames takes full accessibility trees, many times
// slower on a large page. Most attached targets need none of that: workers have
// no content, and payment, chat and captcha scripts keep hidden helper frames.
const attachedFramesAreHidden = async (tab) => {
  if (!tab.oopifSessions?.size) return true;
  // A nested frame is only visible inside its parent, which is checked itself.
  const frames = [...tab.oopifSessions.values()].filter(
    (info) => (!info.type || info.type === 'iframe') && !info.parentSessionId
  );
  if (frames.length === 0) return true;
  const reachable = await Promise.all(frames.map((info) => isFrameOwnerReachable(tab, info)));
  if (reachable.includes(false)) return false;
  return (await shadowCountVisibleIframes(tab)) === 0;
};

export const snapshotTab = async (
  tab,
  { cursor, maxChars, maxLines, notes = [], preserveRefs = false, interactiveOnly = false, query = '', diff = false, mode = 'outline', internal = false, semanticContext } = {}
) => {
  const { cdp } = tab;
  if (!tab.enabledOopifSessions) tab.enabledOopifSessions = new Set();
  const textMode = mode === 'text';

  // If a hover just occurred on a shared Chrome window, re-assert tab focus and
  // pointer position right before snapshotting so concurrent agent tabs cannot
  // clear CSS :hover state between hoverAction and the follow-up snapshot.
  if (
    tab.backend === 'chrome' &&
    tab.lastHoverPoint &&
    Date.now() - tab.lastHoverPoint.at <= 600 &&
    !tab.dialog &&
    tab.cdp?.send
  ) {
    try {
      await tab.ensureAwake?.();
      await tab.cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseMoved', x: tab.lastHoverPoint.x, y: tab.lastHoverPoint.y },
        1_000
      );
      markShadowEngineDirty(tab);
      tab.shadowLastTree = null;
    } catch {}
    tab.lastHoverPoint = null;
  }

  // Fast path: persistent isolated-world Shadow Engine (~1-3ms, <1ms when unchanged).
  // Falls back cleanly to CDP Accessibility.getFullAXTree when visible iframes exist,
  // a JS dialog is open, a Chrome tab is read-only/user-controlled (where the extension
  // guards Runtime.evaluate), or Shadow Engine is unavailable (e.g. unit-test mocks).
  const canUseShadowEngine =
    !tab.dialog &&
    !(tab.backend === 'chrome' && (tab.controller === 'user' || (tab.openedBy === 'user' && !tab.sharedByUser))) &&
    !hasStaleNonPasswordShadowTaint(tab) &&
    (await attachedFramesAreHidden(tab));
  if (canUseShadowEngine && textMode) {
    const extracted = await shadowExtractText(tab, {
      // Only walk beyond the requested budget when paging or filtering.
      maxChars: cursor || query ? 80_000 : maxChars,
      secretTaintedSids: collectShadowSecretTaintedSids(tab),
    });
    if (extracted && typeof extracted.text === 'string') {
      if (tab.backend === 'chrome') {
        if (typeof extracted.url === 'string' && extracted.url && extracted.url !== 'about:blank') {
          tab.url = extracted.url;
        }
        if (typeof extracted.title === 'string') {
          tab.title = extracted.title;
        }
      }
      return formatReadableTextSnapshot({
        tabId: tab.id,
        url: extracted.url || getTabUrl(tab),
        title: extracted.title ?? getTabTitle(tab),
        bodyText: extracted.text,
        cursor,
        notes,
        maxChars,
        maxLines,
        query: typeof query === 'string' ? query : '',
      });
    }
  }
  if (canUseShadowEngine && !textMode) {
    const curEpoch = tab.navEpoch ?? 0;
    const cached = tab.shadowLastTree;
    const knownVersion = cached && cached.navEpoch === curEpoch ? cached.version : 0;
    const shadowSnap = await shadowSnapshot(tab, {
      knownVersion,
      secretTaintedSids: collectShadowSecretTaintedSids(tab),
      force: Boolean(tab.shadowDirty),
    });
    if (shadowSnap && shadowSnap.iframeCount === 0) {
      const postEpoch = tab.navEpoch ?? 0;
      let tree = null;
      if (shadowSnap.unchanged && cached && cached.navEpoch === postEpoch && cached.version === shadowSnap.version) {
        tree = cached.tree;
      } else if (Array.isArray(shadowSnap.tree)) {
        tree = shadowSnap.tree;
        tab.shadowLastTree = {
          version: shadowSnap.version,
          navEpoch: postEpoch,
          tree,
          url: shadowSnap.url,
          title: shadowSnap.title,
        };
      }
      if (tree) {
        if (tab.backend === 'chrome') {
          if (typeof shadowSnap.url === 'string' && shadowSnap.url && shadowSnap.url !== 'about:blank') {
            tab.url = shadowSnap.url;
          }
          if (typeof shadowSnap.title === 'string') {
            tab.title = shadowSnap.title;
          }
        }
        tab.oopifOwnerNodes = new Map();
        const allocateRef = beginRefGeneration(tab.refs, { preserveExisting: preserveRefs });
        const normalizedQuery = typeof query === 'string' ? query : '';
        const isUnfiltered = !interactiveOnly && !normalizedQuery.trim();
        const prevSnapshot = diff && isUnfiltered && !cursor ? tab.lastSnapshot : null;
        const snapshot = buildSnapshotFromShadowTree({
          tabId: tab.id,
          url: shadowSnap.url || getTabUrl(tab),
          title: shadowSnap.title ?? getTabTitle(tab),
          tree,
          allocateRef,
          semanticContext,
          cursor,
          maxChars,
          notes,
          interactiveOnly: Boolean(interactiveOnly),
          query: normalizedQuery,
        });
        recordOutline(tab, snapshot, internal);
        if (prevSnapshot) {
          const diffed = diffSnapshot(prevSnapshot, snapshot, { maxChars });
          if (diffed) {
            return { ...snapshot, text: diffed.text, isDiff: true, unchanged: Boolean(diffed.unchanged) };
          }
        }
        return snapshot;
      }
    }
  }

  const extraFrames = [];
  const oopifOwnerNodes = new Map(); // sessionId -> { backendNodeId, parentSessionId }
  const usedOopifSessions = new Set();

  // Best-effort OOPIF auto-attach on the main target when not yet enabled and no JS dialog blocks.
  if (!tab.autoAttachEnabled && !tab.dialog) {
    await cdp
      .send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, 2_000)
      .then(() => {
        tab.autoAttachEnabled = true;
      })
      .catch(() => {});
  }

  const findOopifSession = (frame, parentSessionId = null) => {
    if (!tab.oopifSessions || tab.oopifSessions.size === 0) return null;
    let fallback = null;
    for (const [sessionId, info] of tab.oopifSessions.entries()) {
      if (usedOopifSessions.has(sessionId)) continue;
      const matchesFrame =
        info.targetId === frame.id || (frame.url && info.url && info.url === frame.url);
      if (!matchesFrame) continue;
      if ((info.parentSessionId ?? null) === (parentSessionId ?? null)) {
        return { sessionId, info };
      }
      if (!fallback) fallback = { sessionId, info };
    }
    return fallback;
  };

  const hasVisibleOwnerBox = async (ownerBackendNodeId, parentSessionId) => {
    try {
      const { quads } = await sendCdp(
        tab,
        'DOM.getContentQuads',
        { backendNodeId: ownerBackendNodeId },
        1_500,
        parentSessionId
      );
      return Boolean(boundsOfQuads(quads));
    } catch {
      return false;
    }
  };

  const enableOopifSession = async (sessionId) => {
    if (tab.enabledOopifSessions.has(sessionId)) return;
    const calls = [
      sendCdp(tab, 'Accessibility.enable', {}, 2_000, sessionId).catch(() => {}),
      sendCdp(tab, 'DOM.enable', {}, 2_000, sessionId).catch(() => {}),
      sendCdp(tab, 'Page.enable', {}, 2_000, sessionId).catch(() => {}),
    ];
    if (!tab.dialog) {
      calls.push(
        sendCdp(
          tab,
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
          2_000,
          sessionId
        ).catch(() => {})
      );
    }
    await Promise.all(calls);
    tab.enabledOopifSessions.add(sessionId);
  };

  const collectChildFrames = async (parentSessionId = null, depth = 0) => {
    const framesMap = new Map();
    if (depth > 4) return framesMap;
    try {
      const { frameTree } = await sendCdp(tab, 'Page.getFrameTree', {}, 2_000, parentSessionId);
      const childFrames = flattenFrames(frameTree).slice(0, 20);
      if (childFrames.length === 0) return framesMap;
      const frameResults = await Promise.all(
        childFrames.map(async (frame) => {
          const [owner, axRes] = await Promise.all([
            sendCdp(tab, 'DOM.getFrameOwner', { frameId: frame.id }, 2_000, parentSessionId).catch(() => null),
            sendCdp(tab, 'Accessibility.getFullAXTree', { frameId: frame.id }, 2_000, parentSessionId)
              .then((res) => ({ ok: true, nodes: res?.nodes }))
              .catch(() => ({ ok: false, nodes: null })),
          ]);
          return { frame, owner, axRes };
        })
      );
      const oopifCandidates = [];
      for (const { frame, owner, axRes } of frameResults) {
        if (axRes.ok) {
          if (typeof owner?.backendNodeId === 'number' && axRes.nodes?.length) {
            framesMap.set(owner.backendNodeId, axRes.nodes);
          }
        } else {
          // Cross-process (OOPIF) frames have their own target session.
          oopifCandidates.push({ frame, owner });
        }
      }
      if (oopifCandidates.length > 0 && !tab.dialog) {
        if (!parentSessionId && !tab.autoAttachEnabled) {
          await cdp
            .send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, 2_000)
            .then(() => {
              tab.autoAttachEnabled = true;
            })
            .catch(() => {});
        } else if (parentSessionId && !tab.enabledOopifSessions.has(parentSessionId)) {
          await sendCdp(
            tab,
            'Target.setAutoAttach',
            { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
            2_000,
            parentSessionId
          ).catch(() => {});
        }
        const matchedOopifs = [];
        for (const { frame, owner } of oopifCandidates) {
          const oopif = findOopifSession(frame, parentSessionId);
          if (!oopif) continue;
          usedOopifSessions.add(oopif.sessionId);
          matchedOopifs.push({ frame, owner, oopif });
        }
        const oopifResults = await Promise.all(
          matchedOopifs.map(async ({ frame, owner, oopif }) => {
            try {
              await enableOopifSession(oopif.sessionId);
              const hasOwnerNode = typeof owner?.backendNodeId === 'number';
              const [{ nodes: oopifNodes }, oopifMasked, ownerBoxOk, nestedFrames] = await Promise.all([
                sendCdp(tab, 'Accessibility.getFullAXTree', {}, 3_000, oopif.sessionId),
                maskedNodeIds(tab, oopif.sessionId),
                hasOwnerNode ? hasVisibleOwnerBox(owner.backendNodeId, parentSessionId) : Promise.resolve(false),
                collectChildFrames(oopif.sessionId, depth + 1),
              ]);
              if (!oopifNodes?.length) return null;
              return { frame, owner, oopif, oopifNodes, oopifMasked, hasOwnerNode, ownerBoxOk, nestedFrames };
            } catch {
              return null;
            }
          })
        );
        for (const entry of oopifResults) {
          if (!entry) continue;
          const { frame, owner, oopif, oopifNodes, oopifMasked, hasOwnerNode, ownerBoxOk, nestedFrames } = entry;
          if (hasOwnerNode) {
            if (ownerBoxOk) {
              oopifOwnerNodes.set(oopif.sessionId, {
                backendNodeId: owner.backendNodeId,
                parentSessionId,
              });
            }
            framesMap.set(owner.backendNodeId, {
              nodes: oopifNodes,
              sessionId: oopif.sessionId,
              maskedNodeIds: oopifMasked,
              allowRefs: ownerBoxOk,
              frames: nestedFrames,
            });
          } else {
            // Owner iframe box cannot be resolved: render accessibility text
            // without clickable refs so clicks never land at a bogus (0, 0) offset.
            extraFrames.push({
              url: oopif.info.url || frame.url || '',
              nodes: oopifNodes,
              sessionId: null,
              allowRefs: false,
              maskedNodeIds: oopifMasked,
              frames: nestedFrames,
            });
          }
        }
      }
    } catch {}
    return framesMap;
  };

  const [{ nodes }, masked, frames] = await Promise.all([
    cdp.send('Accessibility.getFullAXTree', {}),
    maskedNodeIds(tab),
    collectChildFrames(null, 0),
  ]);

  // Include any attached OOPIF iframe targets that weren't matched via Page.getFrameTree.
  // Because their owning iframe box could not be resolved, omit clickable refs.
  if (tab.oopifSessions && tab.oopifSessions.size > 0) {
    const unmatched = [];
    for (const [sessionId, info] of tab.oopifSessions.entries()) {
      if (usedOopifSessions.has(sessionId)) continue;
      if (info.type && info.type !== 'iframe') continue;
      unmatched.push({ sessionId, info });
    }
    if (unmatched.length > 0) {
      const unmatchedResults = await Promise.all(
        unmatched.map(async ({ sessionId, info }) => {
          try {
            await enableOopifSession(sessionId);
            const [{ nodes: oopifNodes }, oopifMasked] = await Promise.all([
              sendCdp(tab, 'Accessibility.getFullAXTree', {}, 3_000, sessionId),
              maskedNodeIds(tab, sessionId),
            ]);
            if (!oopifNodes?.length) return null;
            return {
              url: info.url || '',
              nodes: oopifNodes,
              sessionId: null,
              allowRefs: false,
              maskedNodeIds: oopifMasked,
            };
          } catch {
            return null;
          }
        })
      );
      for (const frameEntry of unmatchedResults) {
        if (frameEntry) extraFrames.push(frameEntry);
      }
    }
  }

  if (textMode) {
    return buildReadableTextFromAXTree({
      tabId: tab.id,
      url: getTabUrl(tab),
      title: getTabTitle(tab),
      nodes,
      frames,
      extraFrames,
      maskedNodeIds: masked,
      cursor,
      maxChars,
      maxLines,
      notes,
      query: typeof query === 'string' ? query : '',
    });
  }

  tab.oopifOwnerNodes = oopifOwnerNodes;
  const allocateRef = beginRefGeneration(tab.refs, { preserveExisting: preserveRefs });
  const normalizedQuery = typeof query === 'string' ? query : '';
  const isUnfiltered = !interactiveOnly && !normalizedQuery.trim();
  const prevSnapshot = diff && isUnfiltered && !cursor ? tab.lastSnapshot : null;
  const snapshot = buildSnapshot({
    tabId: tab.id,
    url: getTabUrl(tab),
    title: getTabTitle(tab),
    nodes,
    frames,
    extraFrames,
    maskedNodeIds: masked,
    allocateRef,
    semanticContext,
    cursor,
    maxChars,
    notes,
    interactiveOnly: Boolean(interactiveOnly),
    query: normalizedQuery,
  });
  recordOutline(tab, snapshot, internal);
  if (prevSnapshot) {
    const diffed = diffSnapshot(prevSnapshot, snapshot, { maxChars });
    if (diffed) {
      return { ...snapshot, text: diffed.text, isDiff: true, unchanged: Boolean(diffed.unchanged) };
    }
  }
  return snapshot;
};

// ---- Element helpers ---------------------------------------------------------

const targetForRef = (tab, ref) => {
  const resolved = resolveRef(tab.refs, ref);
  if (!resolved.ok) throw new Error(resolved.reason);
  return {
    backendNodeId: resolved.backendNodeId,
    sessionId: resolved.sessionId ?? null,
    shadowId: resolved.shadowId,
    meta: getRefMeta(tab.refs, ref),
  };
};

// Compatible same-document role upgrades (e.g. a plain <input type="search">
// upgrading to a Vue/ARIA combobox with the exact same accessible name).
const COMPATIBLE_UPGRADE_ROLE_GROUPS = [
  new Set(['textbox', 'searchbox', 'combobox']),
];

const isCompatibleRoleUpgrade = (oldRole, newRole) => {
  if (!oldRole || !newRole) return false;
  if (oldRole === newRole) return true;
  return COMPATIBLE_UPGRADE_ROLE_GROUPS.some((group) => group.has(oldRole) && group.has(newRole));
};

const normalizeMatchName = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

// ---- Semantic element targeting (query / role / name / nth) ------------------

const SEMANTIC_ROLE_COMPAT = {
  select: new Set(['combobox', 'listbox', 'select']),
  dropdown: new Set(['combobox', 'listbox', 'select']),
  combobox: new Set(['combobox', 'listbox', 'select']),
  textbox: new Set(['textbox', 'searchbox', 'textarea', 'combobox']),
  searchbox: new Set(['searchbox', 'textbox', 'combobox']),
  textarea: new Set(['textarea', 'textbox']),
  input: new Set(['textbox', 'searchbox', 'textarea', 'spinbutton', 'combobox', 'checkbox', 'radio', 'slider', 'input']),
  button: new Set(['button', 'menuitem', 'tab', 'summary']),
  link: new Set(['link']),
  checkbox: new Set(['checkbox', 'switch']),
  switch: new Set(['switch', 'checkbox']),
  radio: new Set(['radio']),
};

const SEMANTIC_INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'checkbox',
  'radio',
  'switch',
  'option',
  'summary',
  'treeitem',
  'combobox',
  'listbox',
  'select',
  'textbox',
  'searchbox',
  'textarea',
  'spinbutton',
  'slider',
]);

const SEMANTIC_KIND_PREFERENCES = {
  click: {
    preferred: new Set([
      'button',
      'link',
      'tab',
      'menuitem',
      'menuitemcheckbox',
      'menuitemradio',
      'checkbox',
      'radio',
      'switch',
      'option',
      'summary',
      'treeitem',
      'combobox',
      'listbox',
    ]),
    preferredBonus: 25,
    secondary: new Set(['textbox', 'searchbox', 'textarea']),
    secondaryBonus: 10,
    discouraged: new Set(),
    discouragedPenalty: 0,
  },
  type: {
    preferred: new Set(['textbox', 'searchbox', 'textarea', 'combobox', 'spinbutton', 'input']),
    preferredBonus: 45,
    secondary: new Set(),
    secondaryBonus: 0,
    discouraged: new Set(['link', 'button', 'heading', 'cell', 'row', 'table', 'list', 'listitem', 'img']),
    discouragedPenalty: 45,
  },
  select: {
    preferred: new Set(['combobox', 'listbox', 'select']),
    preferredBonus: 45,
    secondary: new Set(['button']),
    secondaryBonus: 10,
    discouraged: new Set(['link', 'heading', 'textbox', 'searchbox', 'checkbox', 'radio']),
    discouragedPenalty: 30,
  },
  toggle: {
    preferred: new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio']),
    preferredBonus: 45,
    secondary: new Set(['button']),
    secondaryBonus: 5,
    discouraged: new Set(['link', 'heading', 'textbox', 'searchbox']),
    discouragedPenalty: 30,
  },
  upload: {
    preferred: new Set(['button', 'input', 'textbox']),
    preferredBonus: 15,
    secondary: new Set(),
    secondaryBonus: 0,
    discouraged: new Set(['heading', 'link']),
    discouragedPenalty: 20,
  },
  hover: {
    preferred: SEMANTIC_INTERACTIVE_ROLES,
    preferredBonus: 10,
    secondary: new Set(),
    secondaryBonus: 0,
    discouraged: new Set(),
    discouragedPenalty: 0,
  },
  scroll: {
    preferred: SEMANTIC_INTERACTIVE_ROLES,
    preferredBonus: 10,
    secondary: new Set(),
    secondaryBonus: 0,
    discouraged: new Set(),
    discouragedPenalty: 0,
  },
  drag: {
    preferred: SEMANTIC_INTERACTIVE_ROLES,
    preferredBonus: 10,
    secondary: new Set(),
    secondaryBonus: 0,
    discouraged: new Set(),
    discouragedPenalty: 0,
  },
};

const VISUAL_INTERACTIVE_KINDS = new Set(['click', 'type', 'select', 'hover', 'toggle', 'scroll', 'drag']);
const STRICT_VISIBLE_BOX_KINDS = new Set(['click', 'hover', 'drag']);

export const hasSemanticTarget = (spec) =>
  Boolean(
    spec &&
    typeof spec === 'object' &&
    ((typeof spec.query === 'string' && spec.query.trim()) ||
      (typeof spec.name === 'string' && spec.name.trim()) ||
      (typeof spec.role === 'string' && spec.role.trim()))
  );

const describeSemanticTarget = (spec) => {
  const parts = [];
  if (typeof spec?.role === 'string' && spec.role.trim()) parts.push(`role ${JSON.stringify(spec.role.trim())}`);
  if (typeof spec?.name === 'string' && spec.name.trim()) parts.push(`name ${JSON.stringify(spec.name.trim())}`);
  if (typeof spec?.query === 'string' && spec.query.trim()) parts.push(`query ${JSON.stringify(spec.query.trim())}`);
  if (spec?.within) parts.push(`within ${JSON.stringify(spec.within)}`);
  return parts.join(' ') || 'target';
};

const scoreSemanticCandidate = (meta, { clauses, wantName, wantRole, kind, preferValues = [] }) => {
  const candRole = String(meta?.role || '').trim().toLowerCase();
  const candName = normalizeMatchName(meta?.name);
  const candPh = normalizeMatchName(meta?.placeholder);
  const candVal = normalizeMatchName(meta?.value);
  const candOptions = Array.isArray(meta?.options)
    ? meta.options.map((opt) => normalizeMatchName(opt)).filter(Boolean)
    : [];
  let score = 0;

  if (wantRole) {
    if (candRole === wantRole) {
      score += 35;
    } else if (SEMANTIC_ROLE_COMPAT[wantRole]?.has(candRole)) {
      score += 18;
    } else {
      return null;
    }
  }

  const prefs = SEMANTIC_KIND_PREFERENCES[kind] ?? SEMANTIC_KIND_PREFERENCES.click;
  if (prefs.preferred.has(candRole)) score += prefs.preferredBonus;
  else if (prefs.secondary.has(candRole)) score += prefs.secondaryBonus;
  else if (prefs.discouraged.has(candRole)) score -= prefs.discouragedPenalty;

  const combinedNamePh = `${candName} ${candPh}`.trim();
  const combinedOptionsText = candOptions.join(' ');
  const combinedAll = `${combinedNamePh} ${candVal} ${combinedOptionsText}`.trim();

  if (wantName) {
    let nameScore = 0;
    if (candName && candName === wantName) nameScore = 100;
    else if (candPh && candPh === wantName) nameScore = 85;
    else if (candName && candName.startsWith(wantName)) nameScore = 65;
    else if (candPh && candPh.startsWith(wantName)) nameScore = 55;
    else if (candOptions.some((o) => o === wantName)) nameScore = 52;
    else if (candName && candName.includes(wantName)) nameScore = 45;
    else if (candVal && candVal === wantName) nameScore = 42;
    else if (candPh && candPh.includes(wantName)) nameScore = 35;
    else if (candOptions.some((o) => o.includes(wantName))) nameScore = 32;
    else {
      const nameTokens = wantName.split(/\s+/).filter(Boolean);
      if (nameTokens.length > 0 && nameTokens.every((t) => combinedNamePh.includes(t))) {
        nameScore = 30;
      } else if (nameTokens.length > 0 && nameTokens.every((t) => combinedAll.includes(t))) {
        nameScore = 24;
      }
    }
    if (nameScore === 0) return null;
    score += nameScore;
  }

  if (clauses.length > 0) {
    const fullHaystack = `${candRole} ${combinedAll}`.trim();
    let bestClauseScore = 0;
    for (const tokens of clauses) {
      const phrase = tokens.join(' ');
      let clauseScore = 0;
      if (candName && candName === phrase) clauseScore = 100;
      else if (candPh && candPh === phrase) clauseScore = 85;
      else if (candName && candName.startsWith(phrase)) clauseScore = 65;
      else if (candOptions.some((o) => o === phrase)) clauseScore = 55;
      else if (candName && candName.includes(phrase)) clauseScore = 50;
      else if (candVal && candVal === phrase) clauseScore = 45;
      else if (candPh && candPh.includes(phrase)) clauseScore = 40;
      else if (tokens.every((t) => combinedNamePh.includes(t))) clauseScore = 35;
      else if (candOptions.some((o) => o.includes(phrase))) clauseScore = 34;
      else if (candVal && candVal.includes(phrase)) clauseScore = 30;
      else if (tokens.every((t) => combinedAll.includes(t))) clauseScore = 26;
      else if (tokens.every((t) => fullHaystack.includes(t))) clauseScore = 20;
      if (clauseScore > bestClauseScore) bestClauseScore = clauseScore;
    }
    if (bestClauseScore === 0) return null;
    score += bestClauseScore;
  }

  // Disambiguate multiple dropdowns (especially unlabeled ones) by preferring
  // the <select> whose options actually contain the requested target values.
  if (kind === 'select' && Array.isArray(preferValues) && preferValues.length > 0 && candOptions.length > 0) {
    const wanted = preferValues.map((v) => normalizeMatchName(v)).filter(Boolean);
    if (wanted.length > 0) {
      const exactHits = wanted.filter((w) => candOptions.some((o) => o === w)).length;
      const partialHits = wanted.filter((w) => candOptions.some((o) => o.includes(w))).length;
      if (exactHits === wanted.length) score += 45;
      else if (exactHits > 0) score += 25;
      else if (partialHits === wanted.length) score += 20;
      else if (partialHits > 0) score += 10;
    }
  }

  return score;
};

const formatSemanticMatchSummary = (ref, meta) => {
  const role = meta?.role || 'element';
  const name = meta?.name ? ` ${JSON.stringify(meta.name)}` : '';
  return `${ref} (${role}${name})`;
};

const resolveExplicitRefWithRecovery = async (tab, rawRef) => {
  const ref = String(rawRef ?? '').trim();
  const initial = resolveRef(tab.refs, ref);
  if (initial.ok) {
    return { ref, matchedLabel: null, semantic: false };
  }
  const canRecover =
    (initial.staleKind === 'not_in_latest' || initial.staleKind === 'older_snapshot') &&
    !tab?.refs?.invalidated &&
    Boolean(initial.lastKnownMeta?.name) &&
    !initial.lastKnownMeta?.hasSession;
  if (!canRecover) {
    throw new Error(initial.reason);
  }
  const recovered = await recoverDetachedRef(tab, ref, {
    meta: initial.lastKnownMeta,
    sessionId: null,
  });
  if (recovered?.ref) {
    return {
      ref: recovered.ref,
      matchedLabel: formatSemanticMatchSummary(recovered.ref, recovered.target?.meta),
      semantic: false,
      recoveredFrom: ref,
    };
  }
  // Check if recovery refused due to ambiguity (>1 matching element) to give a sharper hint.
  const wantName = normalizeMatchName(initial.lastKnownMeta.name);
  const wantRole = String(initial.lastKnownMeta.role || '').trim().toLowerCase();
  let matchCount = 0;
  if (tab?.refs?.meta instanceof Map && wantName) {
    for (const [, candidateMeta] of tab.refs.meta.entries()) {
      if (!candidateMeta?.name || candidateMeta.visibleBox === false) continue;
      if (normalizeMatchName(candidateMeta.name) !== wantName) continue;
      const candidateRole = String(candidateMeta.role || '').trim().toLowerCase();
      if (candidateRole === wantRole || isCompatibleRoleUpgrade(wantRole, candidateRole)) {
        matchCount += 1;
      }
    }
  }
  if (matchCount > 1) {
    throw new Error(
      `${initial.reason} (${matchCount} matching elements found on the page; pass { role: ${JSON.stringify(wantRole || 'element')}, name: ${JSON.stringify(initial.lastKnownMeta.name)}, nth } to disambiguate.)`
    );
  }
  throw new Error(initial.reason);
};

const resolveRefOrSemantic = async (tab, spec, { kind = 'click', refresh = 'auto', preferValues = [], semanticContext = {} } = {}) => {
  const within = normalizeWithin(spec?.within);
  if (within && (!hasSemanticTarget(spec) || spec.ref)) throw new Error('Use within with query, role or name, without ref.');
  if (typeof spec?.ref === 'string' && spec.ref.trim()) {
    return resolveExplicitRefWithRecovery(tab, spec.ref);
  }
  if (!hasSemanticTarget(spec)) return null;

  const clauses = parseQueryClauses(typeof spec.query === 'string' ? spec.query : '');
  const wantName = typeof spec.name === 'string' ? normalizeMatchName(spec.name) : '';
  const wantRole = typeof spec.role === 'string' ? spec.role.trim().toLowerCase() : '';
  const nth = spec.nth === undefined ? 0
    : typeof spec.nth === 'string' && /^\d+$/.test(spec.nth) ? Number(spec.nth) : spec.nth;
  if (!Number.isInteger(nth) || nth < 0) throw new Error('nth must be a zero-based integer.');
  if (spec.strict !== undefined && typeof spec.strict !== 'boolean') throw new Error('strict must be a boolean.');

  const collectMatches = () => {
    const visible = [];
    const invisible = [];
    if (!(tab?.refs?.meta instanceof Map)) return visible;
    let docOrder = 0;
    for (const [ref, meta] of tab.refs.meta.entries()) {
      const active = tab.refs.map.has(ref) || Boolean(tab.refs.shadowIds?.has(ref));
      if (!active) continue;
      // Literal role locators skip aliases and fuzzy scoring. Keep ties in
      // document order even when a dropdown has preferred option values.
      let score = 0;
      if (spec.exactRole === true) {
        if (normalizeMatchName(meta?.role) !== wantRole || (wantName && normalizeMatchName(meta?.name) !== wantName)) continue;
      } else {
        score = scoreSemanticCandidate(meta, { clauses, wantName, wantRole, kind, preferValues });
      }
      if (score !== null && matchesWithin(semanticContext, ref, within)) {
        const entry = { ref, meta, score, docOrder };
        if (VISUAL_INTERACTIVE_KINDS.has(kind) && meta?.visibleBox === false) {
          invisible.push(entry);
        } else {
          visible.push(entry);
        }
      }
      docOrder += 1;
    }
    const byRank = (a, b) => b.score - a.score || a.docOrder - b.docOrder;
    visible.sort(byRank);
    if (visible.length > 0 || !VISUAL_INTERACTIVE_KINDS.has(kind)) {
      return visible;
    }
    if (STRICT_VISIBLE_BOX_KINDS.has(kind)) {
      return [];
    }
    invisible.sort(byRank);
    return invisible;
  };

  const needsInitialRefresh =
    refresh === 'always' ||
    (refresh === 'auto' && (within || spec.strict === true)) ||
    !tab?.refs ||
    tab.refs.generation === 0 ||
    Boolean(tab.refs.invalidated) ||
    !(tab.refs.meta instanceof Map) ||
    tab.refs.meta.size === 0 ||
    Boolean(tab.shadowDirty) ||
    (refresh === 'auto' && isShadowEngineAttached(tab));

  let didRefresh = false;
  if (needsInitialRefresh) {
    await snapshotTab(tab, { preserveRefs: true, internal: true, semanticContext });
    didRefresh = true;
  }

  const isAmbiguous = (matches) => spec.nth === undefined && matches.length > 1 &&
    (spec.strict === true || (spec.strict !== false && matches[0].score === matches[1].score));
  let matches = collectMatches();
  if (!didRefresh && (matches.length <= nth || (!semanticContext.items && isAmbiguous(matches)))) {
    await snapshotTab(tab, { preserveRefs: true, internal: true, semanticContext });
    matches = collectMatches();
  }

  if (matches.length === 0) {
    const hints = [];
    if (tab?.refs?.meta instanceof Map) {
      for (const [ref, meta] of tab.refs.meta.entries()) {
        if (hints.length >= 8) break;
        if (meta?.visibleBox === false) continue;
        const role = String(meta?.role || '').toLowerCase();
        if (!SEMANTIC_INTERACTIVE_ROLES.has(role)) continue;
        hints.push(`${role}${meta?.name ? ` ${JSON.stringify(meta.name)}` : ''} [${ref}]`);
      }
    }
    const hintSuffix = hints.length > 0 ? ` Visible controls: ${hints.join(', ')}.` : ' Take a browser_snapshot to inspect available refs.';
    const error = new Error(`No element matched ${describeSemanticTarget(spec)} in tab ${tab.id}.${hintSuffix}`);
    error.code = 'NO_SEMANTIC_MATCH';
    throw error;
  }

  // Preserve ranked lookup when one candidate wins. Never guess between
  // tied controls. Explicit nth and strict:false retain positional selection.
  const ambiguous = isAmbiguous(matches);
  if (ambiguous || nth >= matches.length) {
    const preview = matches
      .slice(0, 5)
      .map((m, idx) => `${idx}: ${formatSemanticMatchSummary(m.ref, m.meta)}${describeAncestor(semanticContext, m.ref, within)}`)
      .join(', ');
    if (ambiguous) {
      throw new Error(
        `Ambiguous target: ${matches.length} elements matched ${describeSemanticTarget(spec)} in tab ${tab.id}. Use within, ref or nth. Matches: ${preview}.`
      );
    }
    throw new Error(
      `Only ${matches.length} element${matches.length === 1 ? '' : 's'} matched ${describeSemanticTarget(spec)} in tab ${tab.id} (requested nth=${nth}). Matches: ${preview}.`
    );
  }

  const chosen = matches[nth];
  return {
    // Rebinding a detached control by name alone could target a different row.
    allowRecovery: !within && spec.nth === undefined && spec.strict !== true,
    ref: chosen.ref,
    matchedLabel: formatSemanticMatchSummary(chosen.ref, chosen.meta),
    semantic: true,
  };
};

/**
 * Safely recovers a same-document detached ref when the element was replaced in-place
 * (for example, a progressive-enhancement search input upgrading to a combobox).
 * Only recovers when a *unique* live element on the same document matches the original
 * accessible name (and exact or compatible role). Never recovers across navigations,
 * for unnamed controls, or when multiple candidates exist.
 */
const recoverDetachedRef = async (tab, ref, target) => {
  const oldMeta = target?.meta;
  if (!oldMeta || !oldMeta.name || target?.sessionId) return null;
  if (!tab?.refs || tab.refs.invalidated) return null;
  const beforeNavEpoch = tab.navEpoch ?? 0;
  const wantName = normalizeMatchName(oldMeta.name);
  const wantRole = String(oldMeta.role || '').trim().toLowerCase();
  if (!wantName) return null;

  try {
    markShadowEngineDirty(tab);
    await snapshotTab(tab, { preserveRefs: true, internal: true });
  } catch {
    return null;
  }
  if ((tab.navEpoch ?? 0) !== beforeNavEpoch || tab.refs.invalidated) return null;
  if (!(tab.refs.meta instanceof Map) || tab.refs.meta.size === 0) return null;

  const exactMatches = [];
  const compatibleMatches = [];
  for (const [candidateRef, candidateMeta] of tab.refs.meta.entries()) {
    if (candidateRef === ref) continue;
    if (!candidateMeta?.name) continue;
    if (candidateMeta.visibleBox === false) continue;
    if (normalizeMatchName(candidateMeta.name) !== wantName) continue;
    const candidateRole = String(candidateMeta.role || '').trim().toLowerCase();
    if (candidateRole === wantRole) {
      exactMatches.push(candidateRef);
    } else if (isCompatibleRoleUpgrade(wantRole, candidateRole)) {
      compatibleMatches.push(candidateRef);
    }
  }

  const chosen =
    exactMatches.length === 1
      ? exactMatches[0]
      : exactMatches.length === 0 && compatibleMatches.length === 1
        ? compatibleMatches[0]
        : null;
  if (!chosen) return null;

  const resolved = resolveRef(tab.refs, chosen);
  if (!resolved.ok || resolved.sessionId) return null;
  return {
    ref: chosen,
    target: {
      backendNodeId: resolved.backendNodeId,
      sessionId: resolved.sessionId ?? null,
      shadowId: resolved.shadowId,
      meta: getRefMeta(tab.refs, chosen),
    },
  };
};

const formatDetachedRefError = (tab, ref, fallbackMeta = null) => {
  const meta = fallbackMeta || getLastKnownRefMeta(tab?.refs, ref);
  const { wasClause, recoveryHint } = formatLastKnownRefHint(meta);
  let disambig = '';
  if (meta?.name && tab?.refs?.meta instanceof Map) {
    const wantName = normalizeMatchName(meta.name);
    const wantRole = String(meta.role || '').trim().toLowerCase();
    let matchCount = 0;
    for (const [, candidateMeta] of tab.refs.meta.entries()) {
      if (!candidateMeta?.name || candidateMeta.visibleBox === false) continue;
      if (normalizeMatchName(candidateMeta.name) !== wantName) continue;
      const candidateRole = String(candidateMeta.role || '').trim().toLowerCase();
      if (candidateRole === wantRole || isCompatibleRoleUpgrade(wantRole, candidateRole)) {
        matchCount += 1;
      }
    }
    if (matchCount > 1) {
      disambig = ` (${matchCount} matching elements found on the page; pass { role: ${JSON.stringify(wantRole || 'element')}, name: ${JSON.stringify(meta.name)}, nth } to disambiguate.)`;
    }
  }
  const tail = recoveryHint || 'Take a new browser_snapshot.';
  return `Element ${ref}${wasClause} is no longer on the page. ${tail}${disambig}`;
};

const resolveBackendNodeIdForTarget = async (tab, target, ref) => {
  if (typeof target.backendNodeId === 'number') return target.backendNodeId;
  if (typeof target.shadowId === 'number' && !target.sessionId) {
    const resolvedId = await resolveShadowBackendNodeId(tab, target.shadowId);
    if (typeof resolvedId === 'number') return resolvedId;
  }
  throw new Error(formatDetachedRefError(tab, ref, target?.meta));
};

const resolveObjectForTarget = async (tab, target, ref) => {
  if (typeof target.shadowId === 'number' && !target.sessionId && isShadowEngineAttached(tab)) {
    const resolved = await resolveShadowObjectId(tab, target.shadowId);
    if (resolved?.objectId) return { objectId: resolved.objectId, release: true };
  }
  const backendNodeId = await resolveBackendNodeIdForTarget(tab, target, ref);
  const objectId = await resolveObject(tab, backendNodeId, ref, target.sessionId);
  return { objectId, release: false };
};

const releaseRemoteObject = (tab, objectId, release) => {
  if (!release || !objectId || !tab?.cdp?.send) return;
  tab.cdp.send('Runtime.releaseObject', { objectId }, 1_000).catch(() => {});
};

const resolveObject = async (tab, backendNodeId, ref, sessionId = null) => {
  try {
    const { object } = await sendCdp(tab, 'DOM.resolveNode', { backendNodeId }, undefined, sessionId);
    if (!object?.objectId) throw new Error('no object');
    return object.objectId;
  } catch {
    throw new Error(formatDetachedRefError(tab, ref));
  }
};

const callOn = async (tab, objectId, functionDeclaration, args = [], sessionId = null, timeoutMs = undefined) => {
  const { result, exceptionDetails } = await sendCdp(
    tab,
    'Runtime.callFunctionOn',
    {
      objectId,
      functionDeclaration,
      arguments: args.map((value) =>
        value && typeof value === 'object' && 'objectId' in value ? value : { value }
      ),
      returnByValue: true,
      awaitPromise: true,
    },
    timeoutMs,
    sessionId
  );
  if (exceptionDetails) {
    throw new Error(exceptionDetails.exception?.description || exceptionDetails.text || 'Script failed.');
  }
  return result?.value;
};

const DESCRIBE_NODE = `function () {
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (!el) return 'an unknown node';
  let label = el.tagName.toLowerCase();
  if (el.id) label += '#' + el.id;
  if (typeof el.className === 'string' && el.className.trim()) {
    label += '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.');
  }
  const text = (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ').slice(0, 60);
  return text ? label + ' "' + text + '"' : label;
}`;

const CONTAINS_HIT = `function (hit) {
  let node = hit;
  while (node) {
    if (node === this) return true;
    node = node.parentNode || node.host || null;
  }
  const el = hit && (hit.nodeType === 1 ? hit : hit.parentElement);
  const label = el && el.closest ? el.closest('label') : null;
  return Boolean(label && (label.control === this || label.contains(this)));
}`;

const boundsOfQuads = (quads) => {
  for (const quad of quads ?? []) {
    const xs = [quad[0], quad[2], quad[4], quad[6]];
    const ys = [quad[1], quad[3], quad[5], quad[7]];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const width = maxX - minX;
    const height = maxY - minY;
    if (width < 1 || height < 1) continue;
    return {
      x: minX,
      y: minY,
      width,
      height,
      cx: xs.reduce((a, b) => a + b, 0) / 4,
      cy: ys.reduce((a, b) => a + b, 0) / 4,
    };
  }
  return null;
};

// Accumulates viewport offset for an OOPIF session by walking its ancestor
// iframe chain. Returns `null` if any owning iframe box cannot be resolved so
// callers never fall back to a bogus (0, 0) coordinate.
const oopifOffsetFor = async (tab, sessionId, { scrollIntoView = true } = {}) => {
  if (!sessionId) return { x: 0, y: 0 };
  let totalX = 0;
  let totalY = 0;
  let current = sessionId;
  const visited = new Set();
  while (current) {
    if (visited.has(current)) return null;
    visited.add(current);
    const ownerEntry = tab.oopifOwnerNodes?.get(current);
    const ownerBackendNodeId =
      typeof ownerEntry === 'number'
        ? ownerEntry
        : typeof ownerEntry?.backendNodeId === 'number'
          ? ownerEntry.backendNodeId
          : null;
    const parentSessionId =
      ownerEntry && typeof ownerEntry === 'object' ? (ownerEntry.parentSessionId ?? null) : null;
    if (ownerBackendNodeId === null) return null;
    try {
      if (scrollIntoView) {
        await sendCdp(tab, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: ownerBackendNodeId }, undefined, parentSessionId).catch(() => {});
      }
      const { quads } = await sendCdp(
        tab,
        'DOM.getContentQuads',
        { backendNodeId: ownerBackendNodeId },
        1_500,
        parentSessionId
      );
      const box = boundsOfQuads(quads);
      if (!box) return null;
      totalX += box.x;
      totalY += box.y;
    } catch {
      return null;
    }
    current = parentSessionId;
  }
  return { x: totalX, y: totalY };
};

const RESOLVE_CLICK_POINT = `function (checkOcclusion) {
  const el = this;
  if (!el || !el.isConnected) return { detached: true };
  if (el.nodeType !== 1 || typeof el.getBoundingClientRect !== 'function') return { empty: true };
  if (window !== window.top || el.ownerDocument !== document) return { subframe: true };
  const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
  let rect = el.getBoundingClientRect();
  if (
    vw > 0 && vh > 0 &&
    (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw)
  ) {
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
    rect = el.getBoundingClientRect();
  }
  if (rect.width < 1 || rect.height < 1) return { empty: true };
  const visLeft = vw > 0 ? Math.max(0, rect.left) : rect.left;
  const visRight = vw > 0 ? Math.min(vw, rect.right) : rect.right;
  const visTop = vh > 0 ? Math.max(0, rect.top) : rect.top;
  const visBottom = vh > 0 ? Math.min(vh, rect.bottom) : rect.bottom;
  const cx = visRight - visLeft >= 1 ? (visLeft + visRight) / 2 : (rect.left + rect.right) / 2;
  const cy = visBottom - visTop >= 1 ? (visTop + visBottom) / 2 : (rect.top + rect.bottom) / 2;
  const x = Math.round(cx);
  const y = Math.round(cy);

  if (checkOcclusion) {
    let hit = document.elementFromPoint(cx, cy);
    const seenRoots = new Set();
    while (hit && hit.shadowRoot && !seenRoots.has(hit.shadowRoot)) {
      seenRoots.add(hit.shadowRoot);
      const inner = hit.shadowRoot.elementFromPoint(cx, cy);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (hit && hit !== document.documentElement && hit !== document.body && hit.nodeType === 1) {
      let covered = true;
      let node = hit;
      while (node) {
        if (node === el) {
          covered = false;
          break;
        }
        node = node.parentNode || node.host || null;
      }
      if (covered) {
        const label = hit.closest ? hit.closest('label') : null;
        if (label && (label.control === el || label.contains(el))) covered = false;
      }
      if (covered) {
        let desc = hit.tagName.toLowerCase();
        if (hit.id) desc += '#' + hit.id;
        if (typeof hit.className === 'string' && hit.className.trim()) {
          desc += '.' + hit.className.trim().split(/\\s+/).slice(0, 2).join('.');
        }
        const text = (hit.innerText || hit.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ').slice(0, 60);
        const covering = text ? desc + ' "' + text + '"' : desc;
        return { covered: true, covering, x, y };
      }
    }
  }
  return { ok: true, x, y };
}`;

// Scrolls the element into view and returns its viewport center point.
const elementPointForRef = async (tab, ref, { checkOcclusion = false, allowRecovery = true } = {}) => {
  const target = targetForRef(tab, ref);
  const { sessionId, shadowId } = target;
  let { backendNodeId } = target;

  const tryRecover = async () => {
    if (!allowRecovery) return null;
    const recovered = await recoverDetachedRef(tab, ref, target);
    if (!recovered) return null;
    return elementPointForRef(tab, recovered.ref, { checkOcclusion, allowRecovery: false });
  };

  // 1-shot Shadow Engine path (~1-2ms, O(1) lookup, also returns mutationSeq for settle).
  if (typeof shadowId === 'number' && !sessionId && isShadowEngineAttached(tab)) {
    const shadowRes = await shadowPrepareClick(tab, shadowId, { checkOcclusion });
    if (shadowRes) {
      if (shadowRes.detached) {
        const recoveredPoint = await tryRecover();
        if (recoveredPoint) return recoveredPoint;
        throw new Error(formatDetachedRefError(tab, ref, target?.meta));
      }
      if (shadowRes.covered) {
        throw new Error(
          `Element ${ref} is covered by ${shadowRes.covering} at (${shadowRes.x}, ${shadowRes.y}); the click would land on it. Close or scroll past the overlay, or click at x/y to click it anyway.`
        );
      }
      if (shadowRes.empty) {
        throw new Error(`Element ${ref} has no visible box to click.`);
      }
      if (shadowRes.ok && Number.isFinite(shadowRes.x) && Number.isFinite(shadowRes.y)) {
        return {
          x: shadowRes.x,
          y: shadowRes.y,
          backendNodeId,
          sessionId,
          shadowId,
          mutationSeq: shadowRes.mutationSeq,
        };
      }
    }
  }

  try {
    backendNodeId = await resolveBackendNodeIdForTarget(tab, target, ref);
  } catch (error) {
    if (/is no longer on the page/.test(error?.message)) {
      const recoveredPoint = await tryRecover();
      if (recoveredPoint) return recoveredPoint;
    }
    throw error;
  }

  // Fast 1-shot in-page path for main-frame elements (2 CDP calls instead of
  // 6-7, avoiding DOM.getNodeForLocation stalls and "unknown node" false positives).
  if (!sessionId) {
    try {
      const { object } = await sendCdp(tab, 'DOM.resolveNode', { backendNodeId }, 2_000);
      if (object?.objectId) {
        const res = await callOn(tab, object.objectId, RESOLVE_CLICK_POINT, [Boolean(checkOcclusion)], null, 2_000);
        if (res?.detached) {
          const recoveredPoint = await tryRecover();
          if (recoveredPoint) return recoveredPoint;
          throw new Error(formatDetachedRefError(tab, ref, target?.meta));
        }
        if (res?.covered) {
          throw new Error(
            `Element ${ref} is covered by ${res.covering} at (${res.x}, ${res.y}); the click would land on it. Close or scroll past the overlay, or click at x/y to click it anyway.`
          );
        }
        if (res?.ok && Number.isFinite(res.x) && Number.isFinite(res.y)) {
          return { x: res.x, y: res.y, backendNodeId, sessionId };
        }
      }
    } catch (error) {
      if (/is no longer on the page|is covered by/.test(error?.message)) throw error;
      // Fall through to CDP quads path (e.g. mock CDP in unit tests, pseudo-elements, subframes).
    }
  }

  try {
    await sendCdp(tab, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }, undefined, sessionId);
  } catch {}
  let quads;
  try {
    ({ quads } = await sendCdp(tab, 'DOM.getContentQuads', { backendNodeId }, undefined, sessionId));
  } catch {
    const recoveredPoint = await tryRecover();
    if (recoveredPoint) return recoveredPoint;
    throw new Error(`Element ${ref} is not rendered (hidden or detached). Take a new browser_snapshot.`);
  }
  const box = boundsOfQuads(quads);
  if (!box) throw new Error(`Element ${ref} has no visible box to click.`);
  const offset = await oopifOffsetFor(tab, sessionId, { scrollIntoView: true });
  if (!offset) {
    throw new Error(`Could not resolve viewport bounds of cross-origin iframe containing ${ref}. Take a new browser_snapshot.`);
  }
  const x = Math.round(box.cx + offset.x);
  const y = Math.round(box.cy + offset.y);

  if (checkOcclusion && !sessionId) {
    try {
      const hit = await tab.cdp.send('DOM.getNodeForLocation', {
        x,
        y,
        includeUserAgentShadowDOM: true,
        ignorePointerEventsNone: false,
      });
      if (typeof hit?.backendNodeId === 'number' && hit.backendNodeId !== backendNodeId) {
        const targetObject = await resolveObject(tab, backendNodeId, ref);
        const { object: hitObject } = await tab.cdp.send('DOM.resolveNode', { backendNodeId: hit.backendNodeId });
        if (hitObject?.objectId) {
          const inside = await callOn(tab, targetObject, CONTAINS_HIT, [{ objectId: hitObject.objectId }]);
          if (!inside) {
            const covering = await callOn(tab, hitObject.objectId, DESCRIBE_NODE).catch(() => 'an unknown node');
            if (
              covering &&
              covering !== 'an unknown node' &&
              !/^(?:html|body)(?:[.#\s]|$)/i.test(covering)
            ) {
              throw new Error(
                `Element ${ref} is covered by ${covering} at (${x}, ${y}); the click would land on it. Close or scroll past the overlay, or click at x/y to click it anyway.`
              );
            }
          }
        }
      }
    } catch (error) {
      if (/is covered by/.test(error?.message)) throw error;
      // Hit testing is advisory: some pages (cross-process frames) can't answer.
    }
  }
  return { x, y, backendNodeId, sessionId };
};

const MODIFIER_BITS = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
const modifierMask = (modifiers) =>
  (Array.isArray(modifiers) ? modifiers : []).reduce(
    (mask, name) => mask | (MODIFIER_BITS[String(name).toLowerCase()] ?? 0),
    0
  );

// A JavaScript dialog opened by the event blocks the page, so Chromium only
// acknowledges the input event once the dialog is answered: stop waiting for
// the acknowledgement as soon as the dialog shows up.
const sendInputUntilDialog = (tab, params, timeoutMs) =>
  new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      callback(value);
    };
    const timer = setInterval(() => {
      if (tab.dialog) finish(resolve);
    }, 25);
    tab.cdp.send('Input.dispatchMouseEvent', params, timeoutMs).then(
      (value) => finish(resolve, value),
      (error) => finish(tab.dialog ? resolve : reject, error)
    );
  });

// Where a press is let go when the agent loses the tab mid-click: outside the
// page, so the release (and the click Chromium then sends to the common
// ancestor, <html>) never lands on the pressed element.
export const CANCEL_RELEASE_POINT = { x: -1, y: -1 };

const cancelPress = async (tab, { button, clickCount, modifiers }) => {
  await tab.cdp
    .send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...CANCEL_RELEASE_POINT, modifiers }, 2_000)
    .catch(() => {});
  await sendInputUntilDialog(
    tab,
    { type: 'mouseReleased', ...CANCEL_RELEASE_POINT, button, buttons: 0, clickCount, modifiers },
    2_000
  ).catch(() => {});
};

export const settlePendingPress = async (tab) => {
  const press = tab.pendingPress;
  if (!press || tab.dialog) return;
  tab.pendingPress = null;
  let complete = !press.cancel;
  if (complete) {
    try {
      tab.markAgentInput?.();
    } catch {
      complete = false;
    }
  }
  tab.agentBusy += 1;
  try {
    if (complete) {
      await sendInputUntilDialog(tab, {
        type: 'mouseReleased', x: press.x, y: press.y, button: press.button, buttons: 0, clickCount: press.clickCount, modifiers: press.modifiers,
      }).catch(() => {});
    } else {
      await cancelPress(tab, press);
    }
  } finally {
    tab.agentBusy -= 1;
  }
};

const CHROMIUM_NEW_CONTENT_INPUT_GUARD_MS = 520;

const waitOutHiddenFirstPaintGuard = async (tab) => {
  if (!hasWebContents(tab) || tab.visible || !tab.lastNavCommittedAt || tab.dialog) return;
  const remaining = CHROMIUM_NEW_CONTENT_INPUT_GUARD_MS - (Date.now() - tab.lastNavCommittedAt);
  if (remaining <= 0) return;
  // Chromium's RenderWidgetHost suppresses mousePressed for 500ms after a
  // cross-document navigation until the first paint commits; a hidden
  // WebContentsView may not paint during that window, causing fast scripts
  // (like browser_repl) to have their first click silently dropped.
  try {
    const res = await tab.cdp.send(
      'Runtime.evaluate',
      { expression: 'performance.getEntriesByType("paint").length > 0', returnByValue: true },
      500
    );
    if (res?.result?.value === true) return;
  } catch {
    return;
  }
  const waitMs = Math.min(CHROMIUM_NEW_CONTENT_INPUT_GUARD_MS, CHROMIUM_NEW_CONTENT_INPUT_GUARD_MS - (Date.now() - tab.lastNavCommittedAt));
  if (waitMs > 0) await sleep(waitMs);
};

const dispatchClick = async (tab, { x, y, button = 'left', double = false, modifiers = [] }) => {
  const { cdp } = tab;
  const mask = modifierMask(modifiers);
  const buttonName = ['left', 'right', 'middle'].includes(button) ? button : 'left';
  const buttons = { left: 1, right: 2, middle: 4 }[buttonName];
  await cdp.attach?.().catch(() => {});
  await waitOutHiddenFirstPaintGuard(tab);
  tab.markAgentInput?.();
  // Pipeline mouseMoved into mousePressed without awaiting mouseMoved on Chrome
  // tabs or hidden built-in views: in Chromium, awaiting mouseMoved on a
  // background, occluded, or hidden tab can stall waiting for BeginMainFrame
  // coalescing (hitting the 1s timeout on repeated clicks), whereas sending
  // mousePressed immediately flushes it on the same ordered CDP session.
  const movePromise = cdp
    .send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers: mask }, 1_000)
    .catch(() => {});
  if (hasWebContents(tab) && tab.visible) {
    await movePromise;
  }
  for (let count = 1; count <= (double ? 2 : 1); count += 1) {
    tab.markAgentInput?.();
    await sendInputUntilDialog(tab, {
      type: 'mousePressed', x, y, button: buttonName, buttons, clickCount: count, modifiers: mask,
    });
    const press = { x, y, button: buttonName, buttons, clickCount: count, modifiers: mask };
    if (tab.dialog) {
      tab.pendingPress = press;
      void movePromise;
      return;
    }
    try {
      tab.markAgentInput?.();
    } catch (error) {
      await cancelPress(tab, press);
      void movePromise;
      throw error;
    }
    await sendInputUntilDialog(tab, {
      type: 'mouseReleased', x, y, button: buttonName, buttons: 0, clickCount: count, modifiers: mask,
    });
    if (tab.dialog) {
      void movePromise;
      return;
    }
  }
  void movePromise;
};

// In-page bounded DOM-settle check for SPA transitions (modals, wizard steps,
// async fetches, spinners) and late-starting navigations.
// Resolves early on static/already-settled actions; waits for 110ms of DOM
// quietness (no mutations and no aria-busy="true" / visible progressbar) when
// active, strictly capped at `maxWaitMs` so ticking clocks/animations never stall.
// Returns 'navigating' on pagehide, 'loading' if document.readyState !== 'complete',
// 'mutated' if DOM changed, or 'none' if nothing happened.
const buildSpaSettleScript = ({ initialWaitMs = 60, maxWaitMs = 700, beforeHref = '', allowLoading = false } = {}) => `new Promise((resolve) => {
  const stillLoading = () => ${allowLoading ? 'false' : "Boolean(document.readyState) && document.readyState !== 'complete'"};
  if (stillLoading()) {
    resolve('loading');
    return;
  }
  const root = document.documentElement || document.body;
  if (!root || typeof MutationObserver !== 'function') {
    resolve('none');
    return;
  }
  const startHref = ${JSON.stringify(String(beforeHref || ''))} || location.href;
  const isBusy = () => {
    try {
      const busyNodes = document.querySelectorAll('[aria-busy="true"], [role="progressbar"]');
      for (const node of busyNodes) {
        if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') continue;
        const style = window.getComputedStyle ? window.getComputedStyle(node) : null;
        if (style && (style.visibility === 'hidden' || style.visibility === 'collapse' || style.display === 'none' || style.opacity === '0')) continue;
        const rect = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
        if (!rect) continue;
        if (node.getAttribute('aria-busy') === 'true') {
          if (rect.width > 0 || rect.height > 0) return true;
          continue;
        }
        if (node.getAttribute('role') === 'progressbar' && !node.hasAttribute('aria-valuenow') && rect.width > 0 && rect.height > 0) {
          return true;
        }
      }
    } catch {}
    return false;
  };
  let settled = false;
  let mutated = false;
  let quietTimer = null;
  let initialTimer = null;
  let busyPoll = null;
  let maxTimer = null;
  let observer = null;

  const onPageHide = () => done('navigating');
  const done = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(quietTimer);
    clearTimeout(initialTimer);
    clearTimeout(maxTimer);
    clearInterval(busyPoll);
    try { observer && observer.disconnect(); } catch {}
    try { window.removeEventListener('pagehide', onPageHide); } catch {}
    resolve(result);
  };

  try { window.addEventListener('pagehide', onPageHide, { once: true }); } catch {}

  const scheduleQuiet = () => {
    clearTimeout(quietTimer);
    if (busyPoll) {
      clearInterval(busyPoll);
      busyPoll = null;
    }
    quietTimer = setTimeout(() => {
      if (stillLoading()) {
        done('loading');
        return;
      }
      if (!isBusy()) {
        done('mutated');
      } else {
        busyPoll = setInterval(() => {
          if (stillLoading()) {
            done('loading');
            return;
          }
          if (!isBusy()) {
            clearInterval(busyPoll);
            busyPoll = null;
            scheduleQuiet();
          }
        }, 50);
      }
    }, 110);
  };

  observer = new MutationObserver(() => {
    mutated = true;
    clearTimeout(initialTimer);
    scheduleQuiet();
  });
  try {
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-busy', 'aria-expanded', 'aria-hidden', 'disabled', 'open', 'data-state', 'hidden'],
    });
  } catch {
    done('none');
    return;
  }

  maxTimer = setTimeout(() => done(mutated ? 'mutated' : 'none'), ${Math.round(maxWaitMs)});

  if (location.href !== startHref || isBusy()) {
    mutated = true;
    scheduleQuiet();
  } else {
    initialTimer = setTimeout(() => {
      if (stillLoading()) {
        done('loading');
      } else if (!mutated && !isBusy() && location.href === startHref) {
        done('none');
      } else {
        scheduleQuiet();
      }
    }, ${Math.round(initialWaitMs)});
  }
})`;

const NAV_INTERRUPTED_RE =
  /execution context was destroyed|cannot find context|inspected target navigated|frame was detached|no frame for given id/i;

const captureNavState = (tab, { beforeMutationSeq = null } = {}) => ({
  // A page may still be fetching slow images when an action starts.
  beforeLoading: isTabLoading(tab),
  beforeUrl: getTabUrl(tab),
  beforeRoute: tab.sameDocumentNav,
  beforeGen: tab?.refs?.generation ?? 0,
  beforeNavEpoch: tab?.navEpoch ?? 0,
  beforeNet: typeof tab?.getInFlightNetworkState === 'function' ? tab.getInFlightNetworkState() : null,
  beforeMutationSeq,
});

const changedRoute = (tab, before) =>
  tab.sameDocumentNav && tab.sameDocumentNav !== before.beforeRoute && tab.sameDocumentNav.navEpoch === (tab.navEpoch ?? 0);

const didNavigationStart = (tab, before) =>
  (isTabLoading(tab) && !before.beforeLoading) ||
  (before.beforeGen !== null && (tab?.refs?.generation ?? 0) !== before.beforeGen) ||
  (!changedRoute(tab, before) &&
    ((before.beforeNavEpoch !== null && (tab?.navEpoch ?? 0) !== before.beforeNavEpoch) ||
      (before.beforeUrl !== null && getTabUrl(tab) !== before.beforeUrl)));

const applyPageMetadata = (tab, meta) => {
  if (tab.backend !== 'chrome' || !meta || typeof meta !== 'object') return;
  if (typeof meta.url === 'string' && meta.url && meta.url !== 'about:blank') {
    tab.url = meta.url;
  }
  if (typeof meta.title === 'string') {
    tab.title = meta.title;
  }
};

const syncTabMetadataFromPage = async (tab) => {
  if (tab.backend !== 'chrome' || !tab.cdp?.send || tab.dialog) return;
  try {
    const res = await tab.cdp.send(
      'Runtime.evaluate',
      { expression: '({ url: location.href, title: document.title })', returnByValue: true, timeout: 1_000 },
      1_500
    );
    const val = res?.result?.value;
    if (val && typeof val === 'object') {
      if (typeof val.url === 'string' && val.url && val.url !== 'about:blank') {
        tab.url = val.url;
      }
      if (typeof val.title === 'string') {
        tab.title = val.title;
      }
    }
  } catch {}
};

const waitForTabLoad = async (tab, maxMs) => {
  if (typeof tab.waitForLoadSettle === 'function') {
    await tab.waitForLoadSettle(maxMs);
    return;
  }
  const started = Date.now();
  while (isTabLoading(tab) && !tab.dialog && Date.now() - started < maxMs) await sleep(50);
};

const waitForDocumentReady = async (tab, maxMs) => {
  const deadline = Date.now() + Math.max(0, maxMs);
  while (Date.now() < deadline) {
    if (tab.dialog) return;
    if (isTabLoading(tab)) {
      const remaining = deadline - Date.now();
      if (remaining > 0) await waitForTabLoad(tab, remaining);
      if (tab.dialog) return;
      continue;
    }
    if (!tab.cdp?.send) return;
    try {
      const res = await tab.cdp.send(
        'Runtime.evaluate',
        {
          expression: '({ readyState: document.readyState, url: location.href, title: document.title })',
          returnByValue: true,
          timeout: 1_000,
        },
        1_500
      );
      const val = res?.result?.value;
      if (!val || typeof val !== 'object') {
        // Non-object value (e.g. mocked CDP in unit tests): don't spin.
        return;
      }
      if (val.readyState === 'complete') {
        if (tab.backend === 'chrome') {
          if (typeof val.url === 'string' && val.url && val.url !== 'about:blank') tab.url = val.url;
          if (typeof val.title === 'string') tab.title = val.title;
        }
        if (isTabLoading(tab)) continue;
        return;
      }
    } catch (err) {
      if (!NAV_INTERRUPTED_RE.test(String(err?.message ?? err))) {
        return;
      }
    }
    await sleep(60);
  }
};

// If navigation was requested (e.g. Page.frameRequestedNavigation bumped navEpoch
// or pagehide fired) but the browser hasn't flipped `loading` or committed the
// new URL yet, wait briefly so waitForDocumentReady doesn't read readyState from
// the outgoing document.
const waitForNavigationToStartLoading = async (tab, before, maxWaitMs = 250) => {
  if (isTabLoading(tab) || tab.dialog) return;
  if (before.beforeUrl !== null && getTabUrl(tab) !== before.beforeUrl) return;
  if (before.beforeGen !== null && (tab?.refs?.generation ?? 0) !== before.beforeGen) return;
  const until = Date.now() + Math.max(0, maxWaitMs);
  while (Date.now() < until && !tab.dialog) {
    if (
      isTabLoading(tab) ||
      (before.beforeUrl !== null && getTabUrl(tab) !== before.beforeUrl) ||
      (before.beforeGen !== null && (tab?.refs?.generation ?? 0) !== before.beforeGen)
    ) {
      return;
    }
    await sleep(25);
  }
};

const waitForNavComplete = async (tab, before, deadline) => {
  await waitForNavigationToStartLoading(tab, before, Math.min(250, deadline - Date.now()));
  const remaining = deadline - Date.now();
  if (isTabLoading(tab) && remaining > 0) {
    await waitForTabLoad(tab, remaining);
  }
  if (!tab.dialog && deadline - Date.now() > 0) {
    await waitForDocumentReady(tab, deadline - Date.now());
  }
};

// After an action that may navigate or trigger an SPA transition, settle with
// true frame + mutation + triggered-network quiescence (no fixed 50ms sleep).
const settleAfterAction = async (
  tab,
  maxMs = 5_000,
  {
    waitForSpa = true,
    expectNavigation = false,
    beforeLoading = false,
    beforeUrl = null,
    beforeRoute = null,
    beforeGen = null,
    beforeNavEpoch = null,
    beforeNet = null,
    beforeMutationSeq = null,
    expectDomChange = false,
  } = {}
) => {
  const deadline = Date.now() + maxMs;
  const before = { beforeLoading, beforeUrl, beforeGen, beforeNavEpoch, beforeRoute };
  if (tab.dialog) return;
  if (didNavigationStart(tab, before)) {
    await waitForNavComplete(tab, before, deadline);
    // A same-document commit can arrive while waiting for loading to stop.
    // readyState is already complete, but the router can still be rendering.
    if (!changedRoute(tab, before) || Date.now() >= deadline) return;
  }
  if (waitForSpa && !tab.dialog && tab.cdp?.send) {
    const initialWaitMs = expectNavigation ? 120 : 20;
    const maxWaitMs = expectNavigation ? 900 : 500;
    let spaOutcome = 'none';
    let navInterrupted = false;
    let metadataSynced = false;

    if (isShadowEngineAttached(tab)) {
      const shadowRes = await shadowSettle(tab, {
        beforeMutationSeq,
        expectDomChange,
        allowLoading: beforeLoading,
        beforeHref: beforeUrl || '',
        initialWaitMs,
        quietMs: 15,
        maxWaitMs,
      });
      if (shadowRes?.navInterrupted) {
        navInterrupted = true;
      } else if (shadowRes && typeof shadowRes.status === 'string') {
        spaOutcome = shadowRes.status;
        if (spaOutcome === 'mutated') {
          applyPageMetadata(tab, shadowRes);
          metadataSynced = true;
        }
      }
    } else {
      try {
        const evalRes = await tab.cdp.send(
          'Runtime.evaluate',
          {
            expression: buildSpaSettleScript({
              initialWaitMs: expectNavigation ? 120 : 25,
              maxWaitMs,
              beforeHref: beforeUrl || '',
              allowLoading: beforeLoading,
            }),
            awaitPromise: true,
            returnByValue: true,
            timeout: maxWaitMs + 250,
          },
          maxWaitMs + 500
        );
        if (typeof evalRes?.result?.value === 'string') {
          spaOutcome = evalRes.result.value;
        }
      } catch (err) {
        if (NAV_INTERRUPTED_RE.test(String(err?.message ?? err))) {
          navInterrupted = true;
        }
      }
    }

    if (tab.dialog) return;
    if (navInterrupted || spaOutcome === 'navigating' || spaOutcome === 'loading' || didNavigationStart(tab, before)) {
      await waitForNavComplete(tab, before, deadline);
      return;
    }

    // If the action triggered new XHR/Fetch requests, wait for them to finish
    // and then let the page commit one render frame for the response.
    if (
      typeof tab.waitForNetworkQuiet === 'function' &&
      beforeNet &&
      typeof beforeNet.seq === 'number'
    ) {
      const afterNet = typeof tab.getInFlightNetworkState === 'function' ? tab.getInFlightNetworkState() : null;
      if (afterNet && afterNet.seq > beforeNet.seq) {
        const netCap = expectNavigation ? 2_500 : 1_500;
        const netBudget = Math.min(netCap, Math.max(0, deadline - Date.now()));
        if (netBudget > 20) {
          await tab
            .waitForNetworkQuiet({ afterSeq: beforeNet.seq, maxWaitMs: netBudget, quietMs: 25 })
            .catch(() => {});
          if (tab.dialog) return;
          if (didNavigationStart(tab, before)) {
            await waitForNavComplete(tab, before, deadline);
            return;
          }
          if (isShadowEngineAttached(tab) && deadline - Date.now() > 20) {
            const postNet = await shadowSettle(tab, {
              beforeMutationSeq: null,
              allowLoading: beforeLoading,
              beforeHref: getTabUrl(tab),
              initialWaitMs: 16,
              quietMs: 15,
              maxWaitMs: Math.min(180, deadline - Date.now()),
            });
            if (tab.dialog) return;
            if (
              postNet?.navInterrupted ||
              postNet?.status === 'navigating' ||
              postNet?.status === 'loading' ||
              didNavigationStart(tab, before)
            ) {
              await waitForNavComplete(tab, before, deadline);
              return;
            }
            if (postNet) {
              applyPageMetadata(tab, postNet);
              metadataSynced = true;
            }
          }
        }
      }
    }

    if (spaOutcome === 'mutated' && !metadataSynced) {
      await syncTabMetadataFromPage(tab);
    }
  }
};

const checkPointIsCrossOriginIframe = async (tab, x, y) => {
  if (!tab?.cdp?.send) return false;
  try {
    const res = await tab.cdp.send(
      'Runtime.evaluate',
      {
        expression: `(() => {
          try {
            const el = document.elementFromPoint(${Number(x)}, ${Number(y)});
            if (!el || el.tagName !== 'IFRAME') return false;
            try {
              const doc = el.contentDocument;
              if (!doc) return true;
              const frameOrigin = el.contentWindow?.location?.origin;
              if (frameOrigin && frameOrigin !== 'null' && location.origin && frameOrigin !== location.origin) {
                return true;
              }
              return false;
            } catch {
              return true;
            }
          } catch {
            return false;
          }
        })()`,
        returnByValue: true,
        timeout: 1_000,
      },
      1_500
    );
    return res?.result?.value === true;
  } catch {
    return false;
  }
};

export const clickAction = async (tab, args, { signal, requiresDomChange } = {}) => {
  const hasPoint =
    Number.isFinite(Number(args.x)) &&
    Number.isFinite(Number(args.y)) &&
    args.ref === undefined &&
    args.within === undefined &&
    !hasSemanticTarget(args);
  await tab.ensureAwake?.();
  let resolved = null;
  let spatialMatch = null;
  const semanticContext = {};
  if (!hasPoint) {
    try {
      resolved = await resolveRefOrSemantic(tab, args, { kind: 'click', semanticContext });
    } catch (semanticErr) {
      const targetQuery = String(args.query || args.name || '').trim();
      const spatialModel = typeof args.spatial_model === 'string' ? args.spatial_model.trim() : '';
      const canSpatial =
        spatialModel &&
        semanticErr.code === 'NO_SEMANTIC_MATCH' &&
        args.within === undefined && args.nth === undefined && args.strict !== true &&
        Boolean(targetQuery) &&
        args.ref === undefined &&
        args.spatial_fallback !== false &&
        (args.spatial_fallback === true ||
          isVisualOrCanvasPage({
            outlineText: tab.lastOutlineText || '',
            hasCanvas: Boolean(tab.hasCanvas),
            interactiveCount: (tab.refs?.map?.size ?? 0) + (tab.refs?.shadowIds?.size ?? 0),
          }));
      if (!canSpatial) throw semanticErr;
      const grounded = await groundSpatialTarget({
        model: spatialModel,
        tab,
        target: targetQuery,
        signal,
        captureFrame: async (t) => {
          const shot = await captureScreenshot(t, { annotate: false });
          return {
            data: shot.data,
            mimeType: shot.mimeType || 'image/jpeg',
            imageWidth: shot.width || shot.viewportWidth || 1280,
            imageHeight: shot.height || shot.viewportHeight || 800,
            viewportWidth: shot.viewportWidth || shot.width || 1280,
            viewportHeight: shot.viewportHeight || shot.height || 800,
          };
        },
      }).catch(() => null);
      if (!grounded?.ok || !grounded.found) throw semanticErr;
      if (args.spatial_fallback !== true) {
        const hitsCrossOriginIframe = await checkPointIsCrossOriginIframe(tab, grounded.x, grounded.y);
        if (hitsCrossOriginIframe) {
          throw new Error(
            `Refused auto-fallback spatial click at (${grounded.x}, ${grounded.y}) because the target lands on a cross-origin iframe. Pass spatial_fallback: true or explicit x/y to click it intentionally.`
          );
        }
      }
      spatialMatch = grounded;
    }
  }
  if (!hasPoint && !resolved && !spatialMatch) {
    throw new Error('browser_click needs a `ref` from browser_snapshot, a semantic target (`query`/`role`/`name`), or `x` and `y`.');
  }
  const target = hasPoint
    ? { x: Math.round(Number(args.x)), y: Math.round(Number(args.y)) }
    : spatialMatch
      ? { x: spatialMatch.x, y: spatialMatch.y }
      : await elementPointForRef(tab, resolved.ref, { checkOcclusion: true, allowRecovery: resolved.allowRecovery });
  const before = captureNavState(tab, {
    beforeMutationSeq: typeof target.mutationSeq === 'number' ? target.mutationSeq : null,
  });
  if (requiresDomChange && semanticContext.items && before.beforeMutationSeq !== null) {
    let refs;
    before.expectDomChange = requiresDomChange({
      title: getTabTitle(tab),
      outline: tab.lastOutlineText,
      get refs() { return refs ??= Array.from(tab.refs.meta, ([ref, meta]) => ({ ref, ...meta })); },
      semanticContext,
    });
  }
  await dispatchClick(tab, { ...target, button: args.button, double: args.double === true, modifiers: args.modifiers });
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  await settleAfterAction(tab, 5_000, before);
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  const what = hasPoint
    ? `(${target.x}, ${target.y})`
    : spatialMatch
      ? `${spatialMatch.label || args.query || args.name} via spatial grounding (${target.x}, ${target.y})`
      : resolved.matchedLabel || resolved.ref;
  return `${args.double ? 'Double-clicked' : 'Clicked'} ${what} in tab ${tab.id}. Now at ${pageLine(tab)}.${tab.dialog ? ` A ${tab.dialog.type} dialog is open: ${JSON.stringify(tab.dialog.message)}. Answer it with browser_dialog.` : ''}`;
};

export const hoverAction = async (tab, args) => {
  const hasPoint =
    Number.isFinite(Number(args.x)) &&
    Number.isFinite(Number(args.y)) &&
    args.ref === undefined &&
    args.within === undefined &&
    !hasSemanticTarget(args);
  await tab.ensureAwake?.();
  const resolved = hasPoint ? null : await resolveRefOrSemantic(tab, args, { kind: 'hover' });
  if (!hasPoint && !resolved) {
    throw new Error('browser_hover needs a `ref` from browser_snapshot, a semantic target (`query`/`role`/`name`), or `x` and `y`.');
  }
  const target = hasPoint
    ? { x: Math.round(Number(args.x)), y: Math.round(Number(args.y)) }
    : await elementPointForRef(tab, resolved.ref, { checkOcclusion: false, allowRecovery: resolved.allowRecovery });
  // Re-ensure tab focus right before dispatching mouse events in case a concurrent
  // agent tab activated in the shared Chrome window while locating the target.
  await tab.ensureAwake?.();
  tab.markAgentInput?.();
  try {
    const approachX = target.x > 1 ? target.x - 2 : target.x + 2;
    const approachY = target.y > 1 ? target.y - 2 : target.y + 2;
    await tab.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: approachX, y: approachY }, 1_500).catch(() => {});
    await tab.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y }, 2_500);
  } catch (error) {
    if (!/timed out/i.test(error?.message ?? '')) throw error;
  }
  tab.lastHoverPoint = { x: target.x, y: target.y, at: Date.now() };
  // Pure CSS :hover reveals do not trigger DOM MutationObserver, so always
  // invalidate the Shadow Engine snapshot cache and wait briefly for paint/rAF.
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  tab.shadowLastTree = null;
  let settledPaint = false;
  if (tab.cdp?.send && !tab.dialog) {
    try {
      const evalRes = await tab.cdp.send(
        'Runtime.evaluate',
        {
          expression:
            'new Promise((resolve) => { let done = false; const fin = () => { if (!done) { done = true; resolve(true); } }; setTimeout(fin, 45); if (typeof requestAnimationFrame === "function") { try { requestAnimationFrame(() => requestAnimationFrame(fin)); } catch {} } })',
          awaitPromise: true,
          returnByValue: true,
          timeout: 150,
        },
        200
      );
      settledPaint = evalRes?.result?.value === true;
    } catch {}
  }
  if (!settledPaint) await sleep(40);
  const what = hasPoint ? `(${target.x}, ${target.y})` : resolved.matchedLabel || resolved.ref;
  return `Hovered over ${what} at (${target.x}, ${target.y}) in tab ${tab.id}.`;
};

const resolveDragEndpoint = async (tab, args, prefix) => {
  const rawNested = args?.[prefix];
  const nested =
    typeof rawNested === 'string'
      ? { ref: rawNested }
      : rawNested && typeof rawNested === 'object' && !Array.isArray(rawNested)
        ? rawNested
        : {};
  const spec = {
    ref: args?.[`${prefix}_ref`] ?? nested.ref,
    query: args?.[`${prefix}_query`] ?? nested.query,
    role: args?.[`${prefix}_role`] ?? nested.role,
    name: args?.[`${prefix}_name`] ?? nested.name,
    nth: args?.[`${prefix}_nth`] ?? nested.nth,
    within: args?.[`${prefix}_within`] ?? nested.within,
    strict: args?.[`${prefix}_strict`] ?? nested.strict,
    x: args?.[`${prefix}_x`] ?? nested.x,
    y: args?.[`${prefix}_y`] ?? nested.y,
  };
  const hasRef = typeof spec.ref === 'string' && spec.ref.trim().length > 0;
  const hasSemantic = hasSemanticTarget(spec);
  const hasPoint =
    !hasRef &&
    !hasSemantic &&
    spec.within === undefined &&
    spec.x !== undefined &&
    spec.x !== null &&
    spec.y !== undefined &&
    spec.y !== null &&
    Number.isFinite(Number(spec.x)) &&
    Number.isFinite(Number(spec.y));
  if (hasPoint) {
    const x = Math.round(Number(spec.x));
    const y = Math.round(Number(spec.y));
    return { x, y, label: `(${x}, ${y})`, mutationSeq: null };
  }
  const resolved = await resolveRefOrSemantic(tab, spec, { kind: 'drag' });
  if (!resolved) {
    throw new Error(
      `browser_drag needs a \`${prefix}\` target (\`${prefix}_ref\`, \`${prefix}_query\`/\`${prefix}_role\`/\`${prefix}_name\`, \`${prefix}_x\`/\`${prefix}_y\`, or \`${prefix}: { ... }\`).`
    );
  }
  const pt = await elementPointForRef(tab, resolved.ref, { checkOcclusion: false, allowRecovery: resolved.allowRecovery });
  return {
    x: pt.x,
    y: pt.y,
    label: resolved.matchedLabel || resolved.ref,
    mutationSeq: typeof pt.mutationSeq === 'number' ? pt.mutationSeq : null,
  };
};

const dispatchDrag = async (tab, { fromX, fromY, toX, toY, steps = 10 }) => {
  const { cdp } = tab;
  await cdp.attach?.().catch(() => {});
  await waitOutHiddenFirstPaintGuard(tab);
  tab.markAgentInput?.();
  const moveStart = cdp
    .send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fromX, y: fromY, buttons: 0 }, 1_000)
    .catch(() => {});
  if (hasWebContents(tab) && tab.visible) {
    await moveStart;
  }
  tab.markAgentInput?.();
  await sendInputUntilDialog(tab, {
    type: 'mousePressed',
    x: fromX,
    y: fromY,
    button: 'left',
    buttons: 1,
    clickCount: 1,
    modifiers: 0,
  });
  const press = { x: fromX, y: fromY, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 };
  if (tab.dialog) {
    tab.pendingPress = press;
    void moveStart;
    return;
  }
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const x = Math.round(fromX + (toX - fromX) * t);
    const y = Math.round(fromY + (toY - fromY) * t);
    try {
      tab.markAgentInput?.();
    } catch (error) {
      await cancelPress(tab, press);
      void moveStart;
      throw error;
    }
    await sendInputUntilDialog(
      tab,
      { type: 'mouseMoved', x, y, button: 'left', buttons: 1, modifiers: 0 },
      1_500
    ).catch(() => {});
    if (tab.dialog) {
      tab.pendingPress = { ...press, x, y };
      void moveStart;
      return;
    }
    if (i < steps) await sleep(12);
  }
  try {
    tab.markAgentInput?.();
  } catch (error) {
    await cancelPress(tab, { ...press, x: toX, y: toY });
    void moveStart;
    throw error;
  }
  await sendInputUntilDialog(tab, {
    type: 'mouseReleased',
    x: toX,
    y: toY,
    button: 'left',
    buttons: 0,
    clickCount: 1,
    modifiers: 0,
  });
  void moveStart;
};

export const dragAction = async (tab, args = {}) => {
  await tab.ensureAwake?.();
  const from = await resolveDragEndpoint(tab, args, 'from');
  const to = await resolveDragEndpoint(tab, args, 'to');
  const rawSteps = args.steps !== undefined ? Number(args.steps) : 10;
  const steps = Number.isFinite(rawSteps) ? Math.min(50, Math.max(2, Math.round(rawSteps))) : 10;
  const before = captureNavState(tab, {
    beforeMutationSeq: typeof from.mutationSeq === 'number' ? from.mutationSeq : null,
  });
  await dispatchDrag(tab, { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, steps });
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  tab.shadowLastTree = null;
  await settleAfterAction(tab, 3_000, before);
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  const dialogSuffix = tab.dialog
    ? ` A ${tab.dialog.type} dialog is open: ${JSON.stringify(tab.dialog.message)}. Answer it with browser_dialog.`
    : '';
  return `Dragged ${from.label} to ${to.label} in tab ${tab.id}. Now at ${pageLine(tab)}.${dialogSuffix}`;
};

const resolveViewportSize = async (tab) => {
  if (tab.viewport?.width > 0 && tab.viewport?.height > 0) {
    return { width: tab.viewport.width, height: tab.viewport.height };
  }
  try {
    const metrics = await tab.cdp.send('Page.getLayoutMetrics', {}, 1_500);
    const vp = metrics?.cssLayoutViewport || metrics?.layoutViewport;
    if (vp?.clientWidth > 0 && vp?.clientHeight > 0) {
      return { width: vp.clientWidth, height: vp.clientHeight };
    }
  } catch {}
  try {
    const { result } = await tab.cdp.send(
      'Runtime.evaluate',
      { expression: '({ width: window.innerWidth, height: window.innerHeight })', returnByValue: true },
      1_500
    );
    if (result?.value?.width > 0 && result?.value?.height > 0) {
      return { width: result.value.width, height: result.value.height };
    }
  } catch {}
  if (tab.bounds?.width > 0 && tab.bounds?.height > 0) {
    return { width: tab.bounds.width, height: tab.bounds.height };
  }
  return { width: 1280, height: 800 };
};

export const scrollAction = async (tab, args) => {
  await tab.ensureAwake?.();
  const resolved = await resolveRefOrSemantic(tab, args, { kind: 'scroll' });
  if (args.into_view === true) {
    if (!resolved) throw new Error('browser_scroll with `into_view: true` needs a `ref` or semantic target (`query`/`role`/`name`).');
    let activeRef = resolved.ref;
    const what = resolved.matchedLabel || resolved.ref;
    let target = targetForRef(tab, activeRef);
    tab.markAgentInput?.();
    if (typeof target.shadowId === 'number' && !target.sessionId && isShadowEngineAttached(tab)) {
      let res = await shadowScrollIntoView(tab, target.shadowId);
      if (res?.detached && resolved.allowRecovery !== false) {
        const recovered = await recoverDetachedRef(tab, activeRef, target);
        if (recovered && typeof recovered.target.shadowId === 'number') {
          activeRef = recovered.ref;
          target = recovered.target;
          res = await shadowScrollIntoView(tab, target.shadowId);
        }
      }
      if (res?.detached) throw new Error(formatDetachedRefError(tab, resolved.ref, target?.meta));
      if (res?.ok) {
        markShadowEngineDirty(tab);
        invalidateCompositorFrames(tab);
        return `Scrolled ${what} into view in tab ${tab.id}.`;
      }
    }
    const backendNodeId = await resolveBackendNodeIdForTarget(tab, target, activeRef);
    await sendCdp(tab, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }, undefined, target.sessionId);
    markShadowEngineDirty(tab);
    invalidateCompositorFrames(tab);
    return `Scrolled ${what} into view in tab ${tab.id}.`;
  }

  let x = Number.isFinite(Number(args.x)) ? Math.round(Number(args.x)) : null;
  let y = Number.isFinite(Number(args.y)) ? Math.round(Number(args.y)) : null;
  if (resolved) {
    const point = await elementPointForRef(tab, resolved.ref, { checkOcclusion: false, allowRecovery: resolved.allowRecovery });
    x = point.x;
    y = point.y;
  }
  if (x === null || y === null) {
    const vp = await resolveViewportSize(tab);
    x = x ?? Math.round(vp.width / 2);
    y = y ?? Math.round(vp.height / 2);
  }

  let deltaX = 0;
  let deltaY = 0;
  if (args.dx !== undefined || args.dy !== undefined) {
    deltaX = Number.isFinite(Number(args.dx)) ? Math.round(Number(args.dx)) : 0;
    deltaY = Number.isFinite(Number(args.dy)) ? Math.round(Number(args.dy)) : 0;
  } else if (args.direction) {
    const amount = Number.isFinite(Number(args.amount)) && Number(args.amount) > 0 ? Math.round(Number(args.amount)) : 500;
    const dir = String(args.direction).toLowerCase();
    if (dir === 'down') deltaY = amount;
    else if (dir === 'up') deltaY = -amount;
    else if (dir === 'right') deltaX = amount;
    else if (dir === 'left') deltaX = -amount;
    else throw new Error('`direction` must be up, down, left or right.');
  } else {
    deltaY = 500;
  }

  tab.markAgentInput?.();
  await tab.cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x,
    y,
    deltaX,
    deltaY,
  });
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  await sleep(80);
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  const where = resolved ? `on ${resolved.matchedLabel || resolved.ref} ` : '';
  return `Scrolled ${where}(dx=${deltaX}, dy=${deltaY}) in tab ${tab.id}.`;
};

export const uploadAction = async (tab, args, caller = null) => {
  const resolved = await resolveRefOrSemantic(tab, args, { kind: 'upload' });
  if (!resolved) throw new Error('browser_upload needs a `ref` or semantic target (`query`/`role`/`name`) of a file input.');
  const rawFiles = Array.isArray(args.files)
    ? args.files
    : typeof args.files === 'string' && args.files
      ? [args.files]
      : [];
  if (rawFiles.length === 0) throw new Error('browser_upload needs `files` (one or more local file paths).');

  const baseDir = caller?.projectPath || tab.projectPath || null;
  const isFullAccess =
    caller?.accessMode !== undefined ? caller.accessMode === 'full-access' : Boolean(tab.fullAccess);

  let canonicalProject = null;
  if (!isFullAccess) {
    if (!baseDir) {
      throw new Error('Uploading files outside full-access mode requires a project directory.');
    }
    try {
      canonicalProject = await fs.realpath(baseDir);
    } catch {
      throw new Error(`Project directory does not exist or cannot be resolved: ${baseDir}`);
    }
  }

  const resolvedPaths = [];
  for (const file of rawFiles) {
    const raw = String(file ?? '').trim();
    if (!raw) throw new Error('browser_upload file path cannot be empty.');
    let candidate;
    if (path.isAbsolute(raw)) {
      candidate = raw;
    } else {
      if (!baseDir) {
        throw new Error(`Relative upload path "${raw}" requires a project directory; pass an absolute path.`);
      }
      candidate = path.resolve(baseDir, raw);
    }
    try {
      await fs.access(candidate);
    } catch {
      throw new Error(`File does not exist or cannot be read: ${candidate}`);
    }
    let realPath;
    try {
      realPath = await fs.realpath(candidate);
    } catch {
      throw new Error(`File does not exist or cannot be resolved: ${candidate}`);
    }
    if (!isFullAccess && !isInsidePath(realPath, canonicalProject)) {
      throw new Error(
        `Refusing to upload "${raw}" because it resolves outside the project directory (${baseDir}).`
      );
    }
    resolvedPaths.push(realPath);
  }
  const target = targetForRef(tab, resolved.ref);
  const backendNodeId = await resolveBackendNodeIdForTarget(tab, target, resolved.ref);
  tab.markAgentInput?.();
  await sendCdp(
    tab,
    'DOM.setFileInputFiles',
    { backendNodeId, files: resolvedPaths },
    undefined,
    target.sessionId
  );
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  const names = resolvedPaths.map((p) => path.basename(p)).join(', ');
  return `Uploaded ${resolvedPaths.length} file${resolvedPaths.length === 1 ? '' : 's'} (${names}) to ${resolved.matchedLabel || resolved.ref} in tab ${tab.id}.`;
};

export const consoleAction = async (tab, args = {}) => {
  const options = { level: args.level, clear: args.clear === true };
  const entries =
    typeof tab.getConsole === 'function'
      ? await tab.getConsole(options)
      : (tab.telemetry?.getConsole(options) ?? []);
  if (entries.length === 0) {
    return args.level
      ? `No "${args.level}" console messages recorded in tab ${tab.id}.`
      : `No console messages recorded in tab ${tab.id}.`;
  }
  const lines = entries.map((entry) => {
    const loc = entry.url ? ` (${entry.url}${entry.line ? `:${entry.line}` : ''})` : '';
    return `[${entry.level}] ${entry.text}${loc}`;
  });
  return [`Console messages in tab ${tab.id} (${entries.length}):`, ...lines].join('\n');
};

const normalizeNetworkArgs = (args = {}) => {
  const failedOnly = args.failed_only === true || args.failedOnly === true;
  const urlIncludes =
    typeof args.url_includes === 'string'
      ? args.url_includes
      : typeof args.urlIncludes === 'string'
        ? args.urlIncludes
        : '';
  const method = typeof args.method === 'string' ? args.method : '';
  const jsonOnly = args.json_only === true || args.jsonOnly === true;
  const rawReqId = args.request_id !== undefined ? args.request_id : args.requestId;
  const requestId = rawReqId !== null && rawReqId !== undefined ? String(rawReqId).trim() : '';
  const dotPath = typeof args.path === 'string' ? args.path : '';
  const query = typeof args.query === 'string' ? args.query : '';
  const limit = args.limit !== undefined && args.limit !== null ? args.limit : null;
  const offset = args.offset !== undefined && args.offset !== null ? args.offset : 0;
  const includeBody = args.include_body === true || args.includeBody === true;
  const allPages = args.all_pages === true || args.allPages === true;
  const clear = args.clear === true;
  return {
    failedOnly,
    urlIncludes,
    method,
    jsonOnly,
    requestId,
    path: dotPath,
    query,
    limit,
    offset,
    includeBody,
    allPages,
    clear,
  };
};

export const queryTabNetwork = async (tab, args = {}, { redact } = {}) => {
  const opts = normalizeNetworkArgs(args);
  const needsBody = Boolean(opts.includeBody || opts.requestId || opts.path || opts.query);
  const fetchOptions = {
    failedOnly: opts.failedOnly,
    clear: opts.clear,
    includeBody: needsBody,
    requestId: opts.requestId || null,
  };
  const entries =
    typeof tab.getNetwork === 'function'
      ? await tab.getNetwork(fetchOptions)
      : (tab.telemetry?.getNetwork({ failedOnly: opts.failedOnly, clear: opts.clear }) ?? []);
  const currentPageEpoch =
    typeof tab.getNetworkPageEpoch === 'function'
      ? tab.getNetworkPageEpoch()
      : (tab.telemetry?.getPageEpoch?.() ?? null);
  const redactString = typeof redact === 'function' ? redact : undefined;
  const result = queryCapturedNetwork(entries, {
    failedOnly: opts.failedOnly,
    urlIncludes: opts.urlIncludes,
    method: opts.method,
    jsonOnly: opts.jsonOnly,
    requestId: opts.requestId,
    path: opts.path,
    query: opts.query,
    limit: opts.limit,
    offset: opts.offset,
    includeBody: opts.includeBody,
    allPages: opts.allPages,
    currentPageEpoch,
    redactString,
  });
  const text = formatCapturedNetworkOutput(result, {
    tabId: tab.id,
    redactString,
  });
  return { text, result };
};

export const networkAction = async (tab, args = {}, opts = {}) => {
  const { text } = await queryTabNetwork(tab, args, opts);
  return text;
};

// ---- Keyboard ------------------------------------------------------------------
// Built-in tabs send keyboard input through webContents.sendInputEvent /
// insertText (CDP key events follow Electron window focus). Chrome tabs (no
// webContents) use pure CDP Input.dispatchKeyEvent / Input.insertText.

const KEY_ALIASES = {
  enter: 'Return', return: 'Return', tab: 'Tab', escape: 'Escape', esc: 'Escape', backspace: 'Backspace',
  delete: 'Delete', del: 'Delete', insert: 'Insert', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
  arrowup: 'Up', up: 'Up', arrowdown: 'Down', down: 'Down', arrowleft: 'Left', left: 'Left',
  arrowright: 'Right', right: 'Right', space: 'Space', ' ': 'Space',
};
const MODIFIER_NAMES = {
  shift: 'shift', control: 'control', ctrl: 'control', alt: 'alt', option: 'alt', meta: 'meta', cmd: 'meta',
  command: 'meta', cmdorctrl: process.platform === 'darwin' ? 'meta' : 'control',
};

const CDP_KEY_MAP = {
  Return: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  Insert: { key: 'Insert', code: 'Insert', windowsVirtualKeyCode: 45 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
  Up: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  Down: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  Left: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  Right: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
};

const cdpKeyDescriptor = (keyCode, char) => {
  if (CDP_KEY_MAP[keyCode]) return CDP_KEY_MAP[keyCode];
  const fnMatch = /^F([1-9]|1\d|2[0-4])$/.exec(keyCode);
  if (fnMatch) {
    const n = Number(fnMatch[1]);
    return { key: keyCode, code: keyCode, windowsVirtualKeyCode: 111 + n };
  }
  const upper = keyCode.toUpperCase();
  const vk = upper.length === 1 ? upper.charCodeAt(0) : 0;
  const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(upper) ? `Digit${upper}` : '';
  return {
    key: keyCode,
    ...(code ? { code } : {}),
    ...(vk ? { windowsVirtualKeyCode: vk } : {}),
    ...(char !== null ? { text: char } : {}),
  };
};

export const parseKeyCombo = (combo) => {
  const raw = String(combo ?? '').trim();
  if (!raw) throw new Error('browser_press needs a `key`, e.g. "Enter", "Tab", "Escape" or "Control+a".');
  const parts = raw === '+' ? ['+'] : raw.split('+').filter((part, index, all) => part || index === all.length - 1);
  const keyPart = parts.pop() || '+';
  const modifiers = [];
  for (const part of parts) {
    const name = MODIFIER_NAMES[part.toLowerCase()];
    if (!name) throw new Error(`Unknown modifier "${part}" in "${raw}". Use Shift, Control, Alt or Meta.`);
    modifiers.push(name);
  }
  const alias = KEY_ALIASES[keyPart.toLowerCase()];
  let keyCode;
  let char = null;
  if (alias) {
    keyCode = alias;
    if (alias === 'Return') char = '\r';
    if (alias === 'Space') char = ' ';
  } else if (/^f([1-9]|1\d|2[0-4])$/i.test(keyPart)) {
    keyCode = keyPart.toUpperCase();
  } else if ([...keyPart].length === 1) {
    keyCode = keyPart;
    char = keyPart;
  } else {
    throw new Error(`Unknown key "${keyPart}". Use a single character or a name like Enter, Tab, Escape, Backspace, ArrowDown, PageUp, F5.`);
  }
  // Shortcuts (Control/Meta) send no character.
  if (modifiers.includes('control') || modifiers.includes('meta')) char = null;
  return { keyCode, modifiers, char };
};

export const pressKey = async (tab, combo) => {
  const { keyCode, modifiers, char } = parseKeyCombo(combo);
  tab.markAgentInput?.();
  if (hasWebContents(tab)) {
    const wc = tab.view.webContents;
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    if (char !== null) wc.sendInputEvent({ type: 'char', keyCode: char, modifiers });
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    return;
  }
  const mask = modifierMask(modifiers);
  const desc = cdpKeyDescriptor(keyCode, char);
  const base = {
    key: desc.key,
    ...(desc.code ? { code: desc.code } : {}),
    ...(desc.windowsVirtualKeyCode ? { windowsVirtualKeyCode: desc.windowsVirtualKeyCode, nativeVirtualKeyCode: desc.windowsVirtualKeyCode } : {}),
    modifiers: mask,
  };
  const isSelectAllShortcut =
    String(keyCode || '').toLowerCase() === 'a' &&
    modifiers.length === 1 &&
    (modifiers[0] === 'meta' || modifiers[0] === 'control');
  await tab.cdp.send('Input.dispatchKeyEvent', {
    ...base,
    type: char !== null && desc.text ? 'keyDown' : 'rawKeyDown',
    ...(char !== null && desc.text ? { text: desc.text, unmodifiedText: desc.text } : {}),
    ...(isSelectAllShortcut ? { commands: ['selectAll'] } : {}),
  });
  await tab.cdp.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
};

export const pressAction = async (tab, args) => {
  const { keyCode } = parseKeyCombo(args.key);
  const before = captureNavState(tab);
  await pressKey(tab, args.key);
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  await settleAfterAction(tab, 5_000, { ...before, expectNavigation: keyCode === 'Return' });
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  return `Pressed ${args.key} in tab ${tab.id}. Now at ${pageLine(tab)}.`;
};

const EDITABLE_CHECK = `function (clear) {
  const rawEl = this;
  const blocked = ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'color', 'range', 'hidden'];
  const isDirectEditable = (node) =>
    Boolean(
      node &&
        node.nodeType === 1 &&
        (node.isContentEditable ||
          node.tagName === 'TEXTAREA' ||
          (node.tagName === 'INPUT' && !blocked.includes((node.type || '').toLowerCase())))
    );
  const isCodeEditorEl = (node) => {
    try {
      return Boolean(
        node &&
          typeof node.closest === 'function' &&
          node.closest('.monaco-editor, .CodeMirror, .cm-editor, [data-codemirror], [data-monaco]')
      );
    } catch {
      return false;
    }
  };
  const resolveEditable = (root) => {
    if (isDirectEditable(root)) return root;
    const roots = [root];
    if (root && root.shadowRoot) roots.push(root.shadowRoot);
    const editorSelectors = [
      '.cm-content[contenteditable="true"]',
      '.cm-content[contenteditable=""]',
      'textarea.inputarea',
      '.CodeMirror textarea',
      '[role="textbox"][contenteditable="true"]',
      '[role="textbox"][contenteditable=""]',
    ];
    for (const sr of roots) {
      if (!sr || typeof sr.querySelector !== 'function') continue;
      for (const sel of editorSelectors) {
        try {
          const hit = sr.querySelector(sel);
          if (hit && isDirectEditable(hit) && !hit.disabled && !hit.readOnly) return hit;
        } catch {}
      }
    }
    const candidates = [];
    for (const sr of roots) {
      if (!sr || typeof sr.querySelectorAll !== 'function') continue;
      let list;
      try {
        list = sr.querySelectorAll('textarea, input, [contenteditable="true"], [contenteditable=""]');
      } catch {
        continue;
      }
      for (let i = 0; i < list.length; i += 1) {
        const c = list[i];
        if (!isDirectEditable(c)) continue;
        if (c.isContentEditable && c.parentElement && c.parentElement.isContentEditable) continue;
        candidates.push(c);
      }
    }
    if (candidates.length === 0) return null;
    const enabled = candidates.filter((c) => !c.disabled && !c.readOnly);
    const pool = enabled.length > 0 ? enabled : candidates;
    const visible = pool.filter((c) => {
      try {
        const r = c.getBoundingClientRect ? c.getBoundingClientRect() : null;
        return Boolean(r && (r.width > 0 || r.height > 0));
      } catch {
        return true;
      }
    });
    if (visible.length === 1) return visible[0];
    if (pool.length === 1) return pool[0];
    return visible[0] || pool[0] || null;
  };
  const el = resolveEditable(rawEl) || rawEl;
  const editable = isDirectEditable(el);
  if (!editable) return { ok: false, tag: (el.tagName || '').toLowerCase(), type: el.type || '' };
  if (el.disabled || el.readOnly) return { ok: false, disabled: true, tag: (el.tagName || '').toLowerCase() };
  try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch {} }
  const isCodeEditor = isCodeEditorEl(el) || isCodeEditorEl(rawEl);
  if (clear) {
    if (!isCodeEditor && typeof el.select === 'function' && 'value' in el) {
      try { el.select(); } catch {}
      if (typeof el.setSelectionRange === 'function') {
        try { el.setSelectionRange(0, String(el.value ?? '').length); } catch {}
      }
    } else if (!isCodeEditor && el.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
  } else if (!isCodeEditor && 'value' in el && typeof el.setSelectionRange === 'function') {
    try { el.setSelectionRange(el.value.length, el.value.length); } catch {}
  }
  const isPassword = el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'password';
  return {
    ok: true,
    isPassword,
    isContentEditable: Boolean(el.isContentEditable),
    isCodeEditor,
    tag: (el.tagName || '').toLowerCase(),
  };
}`;

const fillTextField = async (tab, { ref, text, clear = false, secretTyped = false, allowRecovery = true }) => {
  const target = targetForRef(tab, ref);
  const { sessionId, shadowId } = target;
  let { backendNodeId } = target;
  let check = null;

  const tryRecover = async () => {
    if (!allowRecovery) return null;
    const recovered = await recoverDetachedRef(tab, ref, target);
    if (!recovered) return null;
    return fillTextField(tab, { ref: recovered.ref, text, clear, secretTyped, allowRecovery: false });
  };

  // 1-shot Shadow Engine preparation (scroll-if-offscreen + editable check + focus + select + secret taint).
  if (typeof shadowId === 'number' && !sessionId && isShadowEngineAttached(tab)) {
    const prep = await shadowPrepareTextInput(tab, shadowId, { clear, isSecret: secretTyped });
    if (prep?.detached) {
      const recovered = await tryRecover();
      if (recovered) return recovered;
      throw new Error(formatDetachedRefError(tab, ref, target?.meta));
    }
    if (prep) {
      check = prep;
    }
  }

  if (!check) {
    let objectId;
    try {
      backendNodeId = await resolveBackendNodeIdForTarget(tab, target, ref);
      try {
        await sendCdp(tab, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }, undefined, sessionId);
      } catch {}
      objectId = await resolveObject(tab, backendNodeId, ref, sessionId);
    } catch (error) {
      if (/is no longer on the page/.test(error?.message)) {
        const recovered = await tryRecover();
        if (recovered) return recovered;
      }
      throw error;
    }
    try {
      await sendCdp(tab, 'DOM.focus', { backendNodeId }, undefined, sessionId);
    } catch {}
    check = await callOn(tab, objectId, EDITABLE_CHECK, [clear], sessionId);
  }

  if (!check?.ok) {
    throw new Error(
      check?.disabled
        ? `Element ${ref} is disabled or read-only.`
        : `Element ${ref} (${check?.tag}${check?.type ? ` type=${check.type}` : ''}) does not take text. Pick a textbox ref from browser_snapshot.`
    );
  }
  if (secretTyped || check.isPassword) {
    if (check.isPassword && text.length > 0) tab.hasPasswordValue = true;
    void stopCompositorStream(tab).catch(() => {});
  }
  tab.markAgentInput?.();
  const needsSelectAllShortcut = Boolean(clear && (check.isCodeEditor || check.isContentEditable));
  if (hasWebContents(tab)) {
    const wc = tab.view.webContents;
    if (needsSelectAllShortcut) {
      await pressKey(tab, 'CmdOrCtrl+a');
      await pressKey(tab, 'Backspace');
    }
    if (text) {
      await wc.insertText(text);
    } else if (clear && !needsSelectAllShortcut) {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
    }
  } else {
    if (needsSelectAllShortcut) {
      await pressKey(tab, 'CmdOrCtrl+a');
      await pressKey(tab, 'Backspace');
    } else if (clear) {
      await pressKey(tab, 'Backspace');
    }
    if (text) {
      await tab.cdp.send('Input.insertText', { text });
    }
  }
  if (secretTyped) {
    if (!tab.secretTaintedNodes) tab.secretTaintedNodes = new Map();
    const isPassword = Boolean(check.isPassword);
    const isShadowRef = typeof shadowId === 'number' && !sessionId;
    const shadowWorldEpoch = isShadowRef ? (tab.shadowWorld?.epoch ?? null) : null;
    const shadowContextId = isShadowRef ? (tab.shadowWorld?.contextId ?? null) : null;
    if (!isPassword && isShadowRef && typeof backendNodeId !== 'number') {
      const resolvedId = await resolveShadowBackendNodeId(tab, shadowId).catch(() => null);
      if (typeof resolvedId === 'number') backendNodeId = resolvedId;
    }
    const key = isShadowRef ? `shadow:${shadowId}` : `${sessionId || ''}:${backendNodeId}`;
    tab.secretTaintedNodes.set(key, {
      ...(typeof backendNodeId === 'number' ? { backendNodeId } : {}),
      ...(typeof shadowId === 'number' ? { shadowId } : {}),
      ...(shadowWorldEpoch !== null ? { shadowWorldEpoch } : {}),
      ...(shadowContextId !== null ? { shadowContextId } : {}),
      sessionId,
      isPassword,
    });
  }
  return check;
};

export const typeAction = async (tab, args) => {
  if (typeof args.text !== 'string') throw new Error('browser_type needs a string `text`.');
  const resolved = await resolveRefOrSemantic(tab, args, { kind: 'type' });
  if (!resolved) throw new Error('browser_type needs a `ref` from browser_snapshot or a semantic target (`query`/`role`/`name`).');
  const secretTyped = Boolean(args[Symbol.for('durango.secretTyped')]);
  await fillTextField(tab, {
    ref: resolved.ref,
    allowRecovery: resolved.allowRecovery,
    text: args.text,
    clear: args.clear === true,
    secretTyped,
  });
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  if (args.submit === true) {
    const before = captureNavState(tab);
    await pressKey(tab, 'Enter');
    markShadowEngineDirty(tab);
    invalidateCompositorFrames(tab);
    await settleAfterAction(tab, 5_000, { ...before, expectNavigation: true });
    markShadowEngineDirty(tab);
    invalidateCompositorFrames(tab);
  }
  const typed = secretTyped
    ? 'the secret'
    : args.text.length > 60
      ? `${args.text.length} characters`
      : JSON.stringify(args.text);
  const what = resolved.matchedLabel || resolved.ref;
  return `Typed ${typed} into ${what}${args.clear ? ' (replacing its contents)' : ''}${args.submit ? ' and pressed Enter' : ''} in tab ${tab.id}. Now at ${pageLine(tab)}.`;
};

const SELECT_OPTIONS = `function (values) {
  const el = this;
  if (el.tagName !== 'SELECT') {
    const tag = (el.tagName || '').toLowerCase();
    const role = (el.getAttribute && el.getAttribute('role') || '').trim().toLowerCase();
    const haspopup = (el.getAttribute && el.getAttribute('aria-haspopup') || '').trim().toLowerCase();
    const ariaExpanded = el.getAttribute ? el.getAttribute('aria-expanded') : null;
    const ariaControls = (el.getAttribute && el.getAttribute('aria-controls') || '').trim();
    const ariaOwns = (el.getAttribute && el.getAttribute('aria-owns') || '').trim();
    const isCustomDropdown =
      role === 'combobox' ||
      role === 'listbox' ||
      haspopup === 'listbox' ||
      haspopup === 'menu' ||
      haspopup === 'true' ||
      (Boolean(ariaControls) && ariaExpanded !== null) ||
      ((tag === 'button' || tag === 'div' || tag === 'input') && ariaExpanded !== null);
    if (isCustomDropdown) {
      const disabled = Boolean(el.disabled) || (el.getAttribute && el.getAttribute('aria-disabled') === 'true');
      if (disabled) return { ok: false, disabled: true, isCustomDropdown: true, tag, role };
      const controlIds = (ariaControls + ' ' + ariaOwns).trim().split(/\\s+/).filter(Boolean);
      const blockedInput = ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'color', 'range', 'hidden'];
      const isEditableTrigger =
        Boolean(el.isContentEditable) ||
        tag === 'textarea' ||
        (tag === 'input' && !blockedInput.includes((el.type || '').toLowerCase()));
      const multiselectable =
        (el.getAttribute && el.getAttribute('aria-multiselectable') === 'true') ||
        controlIds.some((id) => {
          const target = document.getElementById(id);
          return Boolean(target && target.getAttribute('aria-multiselectable') === 'true');
        });
      return {
        ok: false,
        isCustomDropdown: true,
        tag,
        role,
        expanded: ariaExpanded === 'true' || (role === 'listbox' && ariaExpanded !== 'false'),
        controlIds,
        isEditableTrigger,
        multiselectable,
      };
    }
    return { ok: false, tag, role };
  }
  if (el.disabled) return { ok: false, disabled: true };
  const wanted = values.map((value) => String(value).trim());
  const matched = [];
  const matchedValues = [];
  for (const option of el.options) {
    const hit =
      wanted.includes(option.value) ||
      wanted.includes(option.label.trim()) ||
      wanted.includes(option.textContent.trim());
    const take = hit && (el.multiple || matched.length === 0);
    option.selected = take;
    if (take) {
      matched.push(option.label.trim() || option.value);
      matchedValues.push(String(option.value ?? ''));
    }
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return {
    ok: true,
    matched,
    matchedValues,
    available: Array.from(el.options).slice(0, 50).map((option) => option.label.trim() || option.value),
  };
}`;

const READ_CUSTOM_DROPDOWN_STATE = `function (controlIds) {
  const el = this;
  if (!el || !el.isConnected) return null;
  const norm = (value) => String(value ?? '').replace(/\\s+/g, ' ').trim();
  const isVisible = (node) => {
    if (!node || node.nodeType !== 1 || !node.isConnected) return false;
    if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') return false;
    const rect = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
    if (!rect || rect.width < 1 || rect.height < 1) return false;
    const style = window.getComputedStyle ? window.getComputedStyle(node) : null;
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    return true;
  };
  const isEditable = (node) => {
    if (!node || node.nodeType !== 1 || node.disabled || node.readOnly) return false;
    if (node.getAttribute && node.getAttribute('aria-disabled') === 'true') return false;
    const tag = (node.tagName || '').toLowerCase();
    if (node.isContentEditable || tag === 'textarea') return true;
    if (tag === 'input') {
      const blocked = ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'color', 'range', 'hidden'];
      return !blocked.includes((node.type || '').toLowerCase());
    }
    return false;
  };

  const ownIds = (((el.getAttribute && el.getAttribute('aria-controls')) || '') + ' ' + ((el.getAttribute && el.getAttribute('aria-owns')) || ''))
    .trim()
    .split(/\\s+/)
    .filter(Boolean);
  const mergedIds = Array.from(new Set([...(Array.isArray(controlIds) ? controlIds : []), ...ownIds]));
  const excludedIdSet = new Set(mergedIds);

  const STOP_TAGS = new Set(['BODY', 'HTML', 'MAIN', 'FORM', 'SECTION', 'ARTICLE', 'TABLE', 'UL', 'OL', 'NAV', 'DIALOG']);
  const extractNonMenuText = (root) => {
    const parts = [];
    const walk = (node, depth) => {
      if (!node || depth > 10) return;
      if (node.nodeType === 3) {
        const t = norm(node.nodeValue || '');
        if (t) parts.push(t);
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = (node.tagName || '').toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return;
      if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') return;
      if (node.id && excludedIdSet.has(node.id) && node !== el) return;
      const r = (node.getAttribute('role') || '').trim().toLowerCase();
      if ((r === 'listbox' || r === 'menu' || r === 'option' || r === 'status' || r === 'log' || r === 'alert') && node !== el) return;
      const ariaLive = (node.getAttribute('aria-live') || '').trim().toLowerCase();
      if (ariaLive && ariaLive !== 'off' && node !== el) return;
      const st = window.getComputedStyle ? window.getComputedStyle(node) : null;
      if (st && (st.display === 'none' || st.visibility === 'hidden')) return;
      if (node !== el && st && node.getBoundingClientRect) {
        const nr = node.getBoundingClientRect();
        if (nr.width <= 1 && nr.height <= 1 && (st.overflow === 'hidden' || (st.clip && st.clip !== 'auto') || (st.clipPath && st.clipPath !== 'none'))) {
          return;
        }
      }
      for (const child of node.childNodes || []) walk(child, depth + 1);
    };
    walk(root, 0);
    return norm(parts.join(' '));
  };

  let container = el;
  let cur = el.parentElement;
  for (let depth = 0; depth < 5 && cur; depth += 1) {
    const tag = (cur.tagName || '').toUpperCase();
    if (STOP_TAGS.has(tag)) break;
    const otherTriggers = cur.querySelectorAll
      ? Array.from(cur.querySelectorAll('[role="combobox"], select')).filter((n) => n !== el)
      : [];
    if (otherTriggers.length > 0) break;
    const candidateText = extractNonMenuText(cur);
    if (candidateText.length > 300) break;
    container = cur;
    const cls = typeof cur.className === 'string' ? cur.className : '';
    if (/container|select|combobox|dropdown|control|picker|autocomplete/i.test(cls) && candidateText.length > 0) {
      // Keep walking one more level if parent also wraps a hidden input or singleValue, otherwise good.
      const next = cur.parentElement;
      if (!next || STOP_TAGS.has((next.tagName || '').toUpperCase())) break;
      const nextOthers = next.querySelectorAll
        ? Array.from(next.querySelectorAll('[role="combobox"], select')).filter((n) => n !== el)
        : [];
      if (nextOthers.length > 0) break;
    }
    cur = cur.parentElement;
  }

  const containerText = extractNonMenuText(container);
  const hiddenInputValues = [];
  if (container && container.querySelectorAll) {
    for (const inp of container.querySelectorAll('input[type="hidden"]')) {
      const v = norm(inp.value || '');
      if (v) hiddenInputValues.push(v);
    }
  }

  const selectedOptions = [];
  let visibleOptionCount = 0;
  const optionRoots = [];
  for (const id of mergedIds) {
    const target = document.getElementById(id);
    if (target) optionRoots.push(target);
  }
  const elRole = (el.getAttribute && el.getAttribute('role') || '').trim().toLowerCase();
  if (elRole === 'listbox') optionRoots.push(el);
  if (optionRoots.length === 0 && container && container.querySelectorAll) {
    for (const lb of container.querySelectorAll('[role="listbox"], [role="menu"]')) {
      optionRoots.push(lb);
    }
  }
  const seenOpts = new Set();
  for (const root of optionRoots) {
    const opts = root.querySelectorAll
      ? root.querySelectorAll('[role="option"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]')
      : [];
    for (const opt of opts) {
      if (seenOpts.has(opt)) continue;
      seenOpts.add(opt);
      if (isVisible(opt)) visibleOptionCount += 1;
      if (opt.getAttribute('aria-selected') === 'true' || opt.getAttribute('aria-checked') === 'true') {
        const lbl = norm(opt.innerText || opt.textContent || opt.getAttribute('aria-label') || '');
        if (lbl) selectedOptions.push(lbl);
      }
    }
  }

  const isEditableTrigger = isEditable(el);
  let hasEditableInput = isEditableTrigger;
  if (!hasEditableInput && container && container.querySelectorAll) {
    for (const inp of container.querySelectorAll('input, textarea, [contenteditable="true"]')) {
      if (isEditable(inp) && isVisible(inp)) {
        hasEditableInput = true;
        break;
      }
    }
  }

  const ariaExpanded = el.getAttribute ? el.getAttribute('aria-expanded') : null;
  return {
    connected: true,
    expanded: ariaExpanded === 'true',
    controlIds: mergedIds,
    inputValue: 'value' in el && typeof el.value === 'string' ? norm(el.value) : '',
    text: norm(el.innerText || el.textContent || ''),
    containerText,
    ariaLabel: norm((el.getAttribute && el.getAttribute('aria-label')) || ''),
    selectedOptions,
    hiddenInputValues,
    visibleOptionCount,
    isEditableTrigger,
    hasEditableInput,
  };
}`;

const FIND_CUSTOM_OPTION = `function (wantedList, controlIds, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const preferOptionsOnly = Boolean(options.preferOptionsOnly);
  const PRIMARY_OPTION_SELECTOR = '[role="option"]';
  const ALL_OPTION_SELECTOR = '[role="option"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';
  const norm = (value) => String(value ?? '').replace(/\\s+/g, ' ').trim();
  const getActiveElement = () => {
    let active = document.activeElement;
    const seen = new Set();
    while (active && active.shadowRoot && active.shadowRoot.activeElement && !seen.has(active.shadowRoot)) {
      seen.add(active.shadowRoot);
      active = active.shadowRoot.activeElement;
    }
    return active;
  };
  const isEditable = (el) => {
    if (!el || el.nodeType !== 1 || el.disabled || el.readOnly) return false;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false;
    const tag = (el.tagName || '').toLowerCase();
    if (el.isContentEditable || tag === 'textarea') return true;
    if (tag === 'input') {
      const blocked = ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'color', 'range', 'hidden'];
      return !blocked.includes((el.type || '').toLowerCase());
    }
    return false;
  };
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    if (el.disabled || el.hasAttribute('hidden')) return false;
    if (el.getAttribute('aria-disabled') === 'true' || el.getAttribute('aria-hidden') === 'true') return false;
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!rect || rect.width < 1 || rect.height < 1) return false;
    const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    return true;
  };
  const collectInRoot = (root, selector, out, seenNodes, seenRoots) => {
    if (!root || seenRoots.has(root)) return;
    seenRoots.add(root);
    try {
      if (root.nodeType === 1 && root.matches && root.matches(selector) && !seenNodes.has(root)) {
        seenNodes.add(root);
        out.push(root);
      }
    } catch {}
    if (root.querySelectorAll) {
      try {
        for (const match of root.querySelectorAll(selector)) {
          if (!seenNodes.has(match)) {
            seenNodes.add(match);
            out.push(match);
          }
        }
      } catch {}
      try {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        let cur = walker.nextNode();
        while (cur) {
          if (cur.shadowRoot) collectInRoot(cur.shadowRoot, selector, out, seenNodes, seenRoots);
          cur = walker.nextNode();
        }
      } catch {}
    }
  };

  let rawOptions = [];
  const scopedContainers = [];
  if (Array.isArray(controlIds) && controlIds.length > 0) {
    const seenNodes = new Set();
    const seenRoots = new Set();
    for (const id of controlIds) {
      const container = document.getElementById(id);
      if (container) {
        scopedContainers.push(container);
        collectInRoot(container, ALL_OPTION_SELECTOR, rawOptions, seenNodes, seenRoots);
      }
    }
  }
  let candidates = rawOptions.filter(isVisible);
  if (candidates.length === 0) {
    const docRoot = document.documentElement || document.body;
    // For combobox/listbox triggers, search [role="option"] first so stray page
    // navigation [role="menuitem"] elements are never mistakenly clicked.
    rawOptions = [];
    collectInRoot(docRoot, preferOptionsOnly ? PRIMARY_OPTION_SELECTOR : ALL_OPTION_SELECTOR, rawOptions, new Set(), new Set());
    candidates = rawOptions.filter(isVisible);
    if (candidates.length === 0 && preferOptionsOnly) {
      const menus = document.querySelectorAll ? document.querySelectorAll('[role="listbox"], [role="menu"]') : [];
      const seenNodes = new Set();
      const seenRoots = new Set();
      for (const m of menus) {
        if (!isVisible(m)) continue;
        collectInRoot(m, ALL_OPTION_SELECTOR, rawOptions, seenNodes, seenRoots);
      }
      candidates = rawOptions.filter(isVisible);
    }
  }

  const entries = candidates.map((el) => {
    const text = norm(el.innerText || el.textContent || '');
    const ariaLabel = norm(el.getAttribute('aria-label') || '');
    const dataValue = norm(el.getAttribute('data-value') || '');
    const valueAttr = norm(el.getAttribute('value') || '');
    const display = text || ariaLabel || dataValue || valueAttr;
    const keys = [text, ariaLabel, dataValue, valueAttr].filter(Boolean);
    return { el, display, keys };
  });

  const available = entries.slice(0, 50).map((entry) => entry.display).filter(Boolean);
  const wanted = (Array.isArray(wantedList) ? wantedList : []).map((v) => norm(v).toLowerCase()).filter(Boolean);

  let hit = null;
  for (const w of wanted) {
    hit = entries.find((entry) => entry.keys.some((k) => k.toLowerCase() === w));
    if (hit) break;
  }
  if (!hit) {
    for (const w of wanted) {
      hit = entries.find((entry) => entry.keys.some((k) => k.toLowerCase().includes(w)));
      if (hit) break;
    }
  }

  let multiselectable = false;
  const checkMulti = (node) => Boolean(node && node.getAttribute && node.getAttribute('aria-multiselectable') === 'true');
  for (const container of scopedContainers) {
    if (checkMulti(container)) multiselectable = true;
  }
  if (!multiselectable && hit) {
    const lb = hit.el.closest ? hit.el.closest('[role="listbox"], [role="menu"]') : null;
    if (checkMulti(lb)) multiselectable = true;
  }

  if (hit) {
    try { hit.el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
    const rect = hit.el.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
    const visLeft = vw > 0 ? Math.max(0, rect.left) : rect.left;
    const visRight = vw > 0 ? Math.min(vw, rect.right) : rect.right;
    const visTop = vh > 0 ? Math.max(0, rect.top) : rect.top;
    const visBottom = vh > 0 ? Math.min(vh, rect.bottom) : rect.bottom;
    const cx = visRight - visLeft >= 1 ? (visLeft + visRight) / 2 : (rect.left + rect.right) / 2;
    const cy = visBottom - visTop >= 1 ? (visTop + visBottom) / 2 : (rect.top + rect.bottom) / 2;
    return {
      matched: {
        x: Math.round(cx),
        y: Math.round(cy),
        label: hit.display,
        selected: hit.el.getAttribute('aria-selected') === 'true' || hit.el.getAttribute('aria-checked') === 'true',
      },
      available,
      optionCount: entries.length,
      searchableInput: false,
      multiselectable,
    };
  }

  let searchableInput = isEditable(getActiveElement());
  if (!searchableInput) {
    const searchRoots = scopedContainers.length > 0
      ? scopedContainers
      : Array.from(document.querySelectorAll('[role="listbox"], [role="combobox"], [role="menu"], [role="dialog"]'));
    for (const root of searchRoots) {
      if (isEditable(root) && isVisible(root)) { searchableInput = true; break; }
      const inputs = root.querySelectorAll ? root.querySelectorAll('input, textarea, [contenteditable="true"]') : [];
      for (const inp of inputs) {
        if (isEditable(inp) && isVisible(inp)) { searchableInput = true; break; }
      }
      if (searchableInput) break;
    }
  }

  return {
    matched: null,
    available,
    optionCount: entries.length,
    searchableInput,
    multiselectable,
  };
}`;

const FOCUS_SEARCH_INPUT = `function (controlIds) {
  const getActiveElement = () => {
    let active = document.activeElement;
    const seen = new Set();
    while (active && active.shadowRoot && active.shadowRoot.activeElement && !seen.has(active.shadowRoot)) {
      seen.add(active.shadowRoot);
      active = active.shadowRoot.activeElement;
    }
    return active;
  };
  const isEditable = (el) => {
    if (!el || el.nodeType !== 1 || el.disabled || el.readOnly) return false;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false;
    const tag = (el.tagName || '').toLowerCase();
    if (el.isContentEditable || tag === 'textarea') return true;
    if (tag === 'input') {
      const blocked = ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'color', 'range', 'hidden'];
      return !blocked.includes((el.type || '').toLowerCase());
    }
    return false;
  };
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!rect || rect.width < 1 || rect.height < 1) return false;
    const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    return true;
  };
  const active = getActiveElement();
  let target = isEditable(active) ? active : null;
  if (!target) {
    const searchRoots = [];
    for (const id of Array.isArray(controlIds) ? controlIds : []) {
      const el = document.getElementById(id);
      if (el) searchRoots.push(el);
    }
    if (searchRoots.length === 0) {
      searchRoots.push(...document.querySelectorAll('[role="listbox"], [role="combobox"], [role="menu"], [role="dialog"]'));
    }
    for (const root of searchRoots) {
      if (isEditable(root) && isVisible(root)) { target = root; break; }
      const inputs = root.querySelectorAll ? root.querySelectorAll('input, textarea, [contenteditable="true"]') : [];
      for (const inp of inputs) {
        if (isEditable(inp) && isVisible(inp)) { target = inp; break; }
      }
      if (target) break;
    }
  }
  if (!target) return { ok: false, hadValue: false };
  target.focus();
  let hadValue = false;
  if ('value' in target && typeof target.value === 'string') {
    hadValue = target.value.length > 0;
    if (typeof target.select === 'function') target.select();
  } else {
    hadValue = (target.textContent || '').length > 0;
    try {
      const range = document.createRange();
      range.selectNodeContents(target);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    } catch {}
  }
  return { ok: true, hadValue };
}`;

const insertTextIntoFocused = async (tab, text, clearExisting = false) => {
  tab.markAgentInput?.();
  if (hasWebContents(tab)) {
    const wc = tab.view.webContents;
    if (text) {
      await wc.insertText(text);
    } else if (clearExisting) {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
    }
  } else {
    if (clearExisting) {
      await pressKey(tab, 'Backspace');
    }
    if (text) {
      await tab.cdp.send('Input.insertText', { text });
    }
  }
};

const normSelText = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

const customStateHasCompetingOption = (state, available, targets, { includeInputValue = true } = {}) => {
  if (!state || !Array.isArray(available) || available.length === 0) return false;
  const displayFields = [
    ...(includeInputValue ? [state.inputValue] : []),
    state.text,
    state.containerText,
  ]
    .map(normSelText)
    .filter(Boolean);
  if (displayFields.length === 0) return false;
  const competing = available
    .map(normSelText)
    .filter((opt) => opt && !targets.some((t) => opt === t || opt.includes(t) || t.includes(opt)));
  return competing.some((opt) => displayFields.some((f) => f === opt || f.includes(opt)));
};

const customStateContainsTarget = (state, targets, { available = [] } = {}) => {
  if (!state || targets.length === 0) return false;
  const nonInputFields = [
    state.text,
    state.containerText,
    state.ariaLabel,
    ...(Array.isArray(state.selectedOptions) ? state.selectedOptions : []),
    ...(Array.isArray(state.hiddenInputValues) ? state.hiddenInputValues : []),
  ]
    .map(normSelText)
    .filter(Boolean);
  if (nonInputFields.some((field) => targets.some((t) => field === t || field.includes(t)))) {
    return true;
  }
  // An editable combobox's raw `inputValue` only confirms selection when the popup
  // has closed and the surrounding control display does not still show a competing
  // option (otherwise typed search filter text would look like a false positive).
  const inp = normSelText(state.inputValue);
  if (
    inp &&
    !state.expanded &&
    (state.visibleOptionCount ?? 0) === 0 &&
    !customStateHasCompetingOption(state, available, targets, { includeInputValue: false }) &&
    targets.some((t) => inp === t || inp.includes(t))
  ) {
    return true;
  }
  return false;
};

const didCustomSelectionStick = (
  beforeState,
  afterState,
  { wantedStr, matchedLabel, available = [], isMulti = false, isEditable = false, wasAlreadySelected = false, menuWasOpen = false }
) => {
  if (!afterState) return true;
  const targets = [...new Set([normSelText(matchedLabel), normSelText(wantedStr)].filter(Boolean))];
  if (targets.length === 0) return true;

  const stillExpanded = Boolean(afterState.expanded) || (afterState.visibleOptionCount ?? 0) > 0;
  const hasCompetingDisplay = customStateHasCompetingOption(afterState, available, targets, {
    includeInputValue: false,
  });

  // For single-select editable comboboxes (e.g. react-select, MUI Autocomplete), an expanded
  // menu with a competing displayed value means the option was only highlighted/focused, NOT committed.
  if (!isMulti && isEditable && stillExpanded) {
    return false;
  }
  if (!isMulti && hasCompetingDisplay) {
    return false;
  }

  const afterHasTarget = customStateContainsTarget(afterState, targets, { available });
  const beforeHasTarget = customStateContainsTarget(beforeState, targets, { available });
  if (afterHasTarget && (!beforeHasTarget || wasAlreadySelected)) {
    return true;
  }
  if (afterHasTarget && beforeHasTarget && (!stillExpanded || isMulti)) {
    return true;
  }

  // Editable/searchable comboboxes (e.g. react-select, MUI Autocomplete) must reflect
  // the chosen option in their value/display/selectedOptions; merely closing on blur is NOT success.
  if (isEditable) {
    return false;
  }

  // Non-editable trigger whose text clearly remains on a competing option from the menu.
  if (customStateHasCompetingOption(afterState, available, targets)) {
    return false;
  }

  // Non-editable trigger with a static prompt label (e.g. "Choose tier"): verify single-select closed.
  if (!isMulti && menuWasOpen) {
    return !stillExpanded;
  }

  if (beforeState) {
    return (
      afterState.text !== beforeState.text ||
      afterState.containerText !== beforeState.containerText ||
      afterState.inputValue !== beforeState.inputValue ||
      JSON.stringify(afterState.selectedOptions || []) !== JSON.stringify(beforeState.selectedOptions || [])
    );
  }
  return true;
};

const describeObservedDropdownValue = (state) => {
  if (!state) return '';
  const shown =
    state.containerText ||
    state.text ||
    (Array.isArray(state.selectedOptions) && state.selectedOptions.length > 0
      ? state.selectedOptions.join(', ')
      : '') ||
    state.inputValue;
  return shown ? ` (still ${JSON.stringify(shown)})` : '';
};

const selectCustomDropdown = async (tab, { ref, objectId, sessionId, normalized, result, allowRecovery }) => {
  await tab.ensureAwake?.();
  let controlIds = Array.isArray(result.controlIds) ? [...result.controlIds] : [];
  const preferOptionsOnly = result.role === 'combobox' || result.role === 'listbox';

  const readControlState = async () => {
    try {
      const state = await callOn(tab, objectId, READ_CUSTOM_DROPDOWN_STATE, [controlIds], sessionId, 1_500);
      if (state && Array.isArray(state.controlIds) && state.controlIds.length > 0) {
        controlIds = Array.from(new Set([...controlIds, ...state.controlIds]));
      }
      return state && typeof state === 'object' ? state : null;
    } catch {
      return null;
    }
  };

  const refreshControlIds = async () => {
    const refreshed = await callOn(
      tab,
      objectId,
      `function () {
        const ids = ((this.getAttribute('aria-controls') || '') + ' ' + (this.getAttribute('aria-owns') || '')).trim();
        return ids ? ids.split(/\\s+/).filter(Boolean) : [];
      }`,
      [],
      sessionId,
      1_000
    ).catch(() => []);
    if (Array.isArray(refreshed) && refreshed.length > 0) {
      controlIds = Array.from(new Set([...controlIds, ...refreshed]));
    }
  };

  const beforeState = await readControlState();

  const openTrigger = async () => {
    const point = await elementPointForRef(tab, ref, { checkOcclusion: true, allowRecovery });
    await dispatchClick(tab, point);
    await sleep(40);
    await refreshControlIds();
  };

  if (!result.expanded && !beforeState?.expanded) {
    await openTrigger();
  }

  const findOption = async (wantedList) => {
    const { result: evalRes } = await sendCdp(
      tab,
      'Runtime.evaluate',
      {
        expression: `(${FIND_CUSTOM_OPTION})(${JSON.stringify(wantedList)}, ${JSON.stringify(controlIds)}, ${JSON.stringify({ preferOptionsOnly })})`,
        returnByValue: true,
      },
      2_000,
      sessionId
    );
    return evalRes?.value ?? { matched: null, available: [], optionCount: 0, searchableInput: false, multiselectable: false };
  };

  const pollForOptions = async (wantedList, maxWaitMs = 500) => {
    const started = Date.now();
    let last = await findOption(wantedList);
    while (!last.matched && last.optionCount === 0 && Date.now() - started < maxWaitMs) {
      if (tab.dialog) break;
      await sleep(50);
      if (controlIds.length === 0) await refreshControlIds();
      last = await findOption(wantedList);
    }
    return last;
  };

  const focusEditableCombobox = async () => {
    let prep = null;
    if (result.isEditableTrigger || beforeState?.isEditableTrigger) {
      const triggerCheck = await callOn(tab, objectId, EDITABLE_CHECK, [true], sessionId, 1_500).catch(() => null);
      if (triggerCheck?.ok) {
        const curState = await readControlState();
        prep = { ok: true, hadValue: Boolean(curState?.inputValue) };
      }
    }
    if (!prep?.ok) {
      try {
        const { result: focusRes } = await sendCdp(
          tab,
          'Runtime.evaluate',
          {
            expression: `(${FOCUS_SEARCH_INPUT})(${JSON.stringify(controlIds)})`,
            returnByValue: true,
          },
          2_000,
          sessionId
        );
        prep = focusRes?.value ?? null;
      } catch {}
    }
    return prep;
  };

  const typeAndRefind = async (wantedStr) => {
    const prep = await focusEditableCombobox();
    if (!prep?.ok) return null;
    await insertTextIntoFocused(tab, wantedStr, Boolean(prep.hadValue));
    await sleep(150);
    await refreshControlIds();
    return pollForOptions([wantedStr], 250);
  };

  const typeAndEnterFallback = async (targetLabel) => {
    let prep = await focusEditableCombobox();
    if (!prep?.ok) {
      await openTrigger().catch(() => {});
      prep = await focusEditableCombobox();
    }
    if (!prep?.ok) return false;
    await insertTextIntoFocused(tab, targetLabel, Boolean(prep.hadValue));
    await sleep(120);
    await pressKey(tab, 'Enter');
    await sleep(80);
    return true;
  };

  const clickMatched = async (matched) => {
    const offset = await oopifOffsetFor(tab, sessionId, { scrollIntoView: false });
    if (!offset) {
      throw new Error(`Could not resolve viewport bounds of cross-origin iframe containing ${ref}. Take a new browser_snapshot.`);
    }
    await dispatchClick(tab, {
      x: Math.round(matched.x + offset.x),
      y: Math.round(matched.y + offset.y),
    });
  };

  const waitForSettledControlState = async (checkFn, maxWaitMs = 220) => {
    await sleep(60);
    let state = await readControlState();
    const deadline = Date.now() + maxWaitMs;
    while (state && !checkFn(state) && Date.now() < deadline && !tab.dialog) {
      await sleep(40);
      state = await readControlState();
    }
    return state;
  };

  const clickAndVerify = async ({ matched, wantedStr, available, isMulti, isEditable, prevState }) => {
    const wasAlreadySelected = Boolean(matched.selected);
    const menuWasOpen = true;
    await clickMatched(matched);
    if (tab.dialog) return matched.label;

    const verifyOpts = {
      wantedStr,
      matchedLabel: matched.label,
      available,
      isMulti,
      isEditable,
      wasAlreadySelected,
      menuWasOpen,
    };
    let afterState = await waitForSettledControlState((st) =>
      didCustomSelectionStick(prevState, st, verifyOpts)
    );
    if (didCustomSelectionStick(prevState, afterState, verifyOpts)) {
      return matched.label;
    }

    if (isEditable) {
      const ranFallback = await typeAndEnterFallback(matched.label || wantedStr);
      if (ranFallback && !tab.dialog) {
        afterState = await waitForSettledControlState((st) =>
          didCustomSelectionStick(prevState, st, verifyOpts)
        );
        if (didCustomSelectionStick(prevState, afterState, verifyOpts)) {
          return matched.label;
        }
      }
    }

    throw new Error(
      `Failed to select ${JSON.stringify(matched.label || wantedStr)} in ${ref}: the dropdown value did not change${describeObservedDropdownValue(afterState)}. Try clicking the dropdown and selecting the option directly.`
    );
  };

  const wantedStrings = normalized.map((value) => String(value).trim()).filter(Boolean);
  if (wantedStrings.length === 0) {
    throw new Error(`Field ${ref} needs non-empty \`values\` (option values or labels).`);
  }

  let probe = await pollForOptions(wantedStrings, 500);
  if (!probe.matched && probe.optionCount === 0 && (result.isEditableTrigger || beforeState?.isEditableTrigger)) {
    const prep = await focusEditableCombobox();
    if (prep?.ok) {
      await pressKey(tab, 'ArrowDown');
      await sleep(80);
      await refreshControlIds();
      probe = await pollForOptions(wantedStrings, 350);
    }
  }

  const isMulti = Boolean(result.multiselectable || probe.multiselectable);
  const isEditable = Boolean(
    result.isEditableTrigger || probe.searchableInput || beforeState?.hasEditableInput
  );

  if (wantedStrings.length === 1 || !isMulti) {
    if (!probe.matched && isEditable) {
      const searched = await typeAndRefind(wantedStrings[0]);
      if (searched) probe = searched;
    }
    if (!probe.matched) {
      if (isEditable) {
        const ranFallback = await typeAndEnterFallback(wantedStrings[0]);
        if (ranFallback && !tab.dialog) {
          const verifyOpts = {
            wantedStr: wantedStrings[0],
            matchedLabel: wantedStrings[0],
            available: probe.available ?? [],
            isMulti: false,
            isEditable: true,
            wasAlreadySelected: false,
            menuWasOpen: false,
          };
          const afterState = await waitForSettledControlState((st) =>
            didCustomSelectionStick(beforeState, st, verifyOpts)
          );
          if (didCustomSelectionStick(beforeState, afterState, verifyOpts)) {
            markShadowEngineDirty(tab);
            tab.shadowLastTree = null;
            return [wantedStrings[0]];
          }
        }
      }
      throw new Error(
        `No option of ${ref} matches ${JSON.stringify(normalized)}. Options: ${JSON.stringify(probe.available ?? [])}.`
      );
    }
    const confirmedLabel = await clickAndVerify({
      matched: probe.matched,
      wantedStr: wantedStrings[0],
      available: probe.available ?? [],
      isMulti: false,
      isEditable,
      prevState: beforeState,
    });
    markShadowEngineDirty(tab);
    tab.shadowLastTree = null;
    return [confirmedLabel];
  }

  const selectedLabels = [];
  let lastAvailable = probe.available ?? [];
  let stepBeforeState = beforeState;
  for (let index = 0; index < wantedStrings.length; index += 1) {
    if (tab.dialog) break;
    const item = wantedStrings[index];
    let res = index === 0 ? await findOption([item]) : await pollForOptions([item], 250);
    if (!res.matched && res.optionCount === 0 && !result.expanded) {
      await openTrigger();
      res = await pollForOptions([item], 500);
    }
    const itemEditable = Boolean(isEditable || res.searchableInput);
    if (!res.matched && itemEditable) {
      const searched = await typeAndRefind(item);
      if (searched) res = searched;
    }
    if (res.available?.length) lastAvailable = res.available;
    if (res.matched) {
      const confirmed = await clickAndVerify({
        matched: res.matched,
        wantedStr: item,
        available: lastAvailable,
        isMulti: true,
        isEditable: itemEditable,
        prevState: stepBeforeState,
      });
      selectedLabels.push(confirmed);
      stepBeforeState = (await readControlState()) ?? stepBeforeState;
      if (index < wantedStrings.length - 1) await sleep(40);
    }
  }
  if (selectedLabels.length === 0) {
    throw new Error(
      `No option of ${ref} matches ${JSON.stringify(normalized)}. Options: ${JSON.stringify(lastAvailable)}.`
    );
  }
  markShadowEngineDirty(tab);
  tab.shadowLastTree = null;
  return selectedLabels;
};

const selectFieldOptions = async (tab, { ref, values, allowRecovery = true }) => {
  const normalized = Array.isArray(values) ? values : values !== undefined ? [values] : [];
  if (normalized.length === 0) throw new Error(`Field ${ref} needs non-empty \`values\` (option values or labels).`);
  const target = targetForRef(tab, ref);
  const { sessionId, shadowId } = target;

  const tryRecover = async () => {
    if (!allowRecovery) return null;
    const recovered = await recoverDetachedRef(tab, ref, target);
    if (!recovered) return null;
    return selectFieldOptions(tab, { ref: recovered.ref, values, allowRecovery: false });
  };

  // 1-shot Shadow Engine path for main-frame shadow refs.
  if (typeof shadowId === 'number' && !sessionId && isShadowEngineAttached(tab)) {
    tab.markAgentInput?.();
    const shadowRes = await shadowSelectOption(tab, shadowId, normalized);
    if (shadowRes?.detached) {
      const recovered = await tryRecover();
      if (recovered) return recovered;
      throw new Error(formatDetachedRefError(tab, ref, target?.meta));
    }
    if (shadowRes) {
      if (!shadowRes.ok) {
        if (shadowRes.disabled) {
          throw new Error(
            shadowRes.isCustomDropdown ? `Element ${ref} is disabled.` : `The <select> ${ref} is disabled.`
          );
        }
        if (shadowRes.isCustomDropdown) {
          const { objectId, release } = await resolveObjectForTarget(tab, target, ref);
          try {
            const labels = await selectCustomDropdown(tab, { ref, allowRecovery, objectId, sessionId: null, normalized, result: shadowRes });
            return { labels, values: [] };
          } finally {
            releaseRemoteObject(tab, objectId, release);
          }
        }
        throw new Error(
          `Element ${ref} is a ${shadowRes.tag}${shadowRes.role ? ` (role ${shadowRes.role})` : ''}, not a <select>. For custom dropdowns, click to open them and click the option.`
        );
      }
      if (shadowRes.matched.length === 0) {
        throw new Error(
          `No option of ${ref} matches ${JSON.stringify(normalized)}. Options: ${JSON.stringify(shadowRes.available)}.`
        );
      }
      return {
        labels: shadowRes.matched,
        values: Array.isArray(shadowRes.matchedValues) ? shadowRes.matchedValues : [],
      };
    }
  }

  let resolvedObj;
  try {
    resolvedObj = await resolveObjectForTarget(tab, target, ref);
  } catch (error) {
    if (/is no longer on the page/.test(error?.message)) {
      const recovered = await tryRecover();
      if (recovered) return recovered;
    }
    throw error;
  }
  const { objectId, release } = resolvedObj;
  try {
    tab.markAgentInput?.();
    const result = await callOn(tab, objectId, SELECT_OPTIONS, [normalized], sessionId);
    if (!result?.ok) {
      if (result?.disabled) {
        throw new Error(
          result?.isCustomDropdown ? `Element ${ref} is disabled.` : `The <select> ${ref} is disabled.`
        );
      }
      if (result?.isCustomDropdown) {
        const labels = await selectCustomDropdown(tab, { ref, allowRecovery, objectId, sessionId, normalized, result });
        return { labels, values: [] };
      }
      throw new Error(
        `Element ${ref} is a ${result?.tag}${result?.role ? ` (role ${result.role})` : ''}, not a <select>. For custom dropdowns, click to open them and click the option.`
      );
    }
    if (result.matched.length === 0) {
      throw new Error(`No option of ${ref} matches ${JSON.stringify(normalized)}. Options: ${JSON.stringify(result.available)}.`);
    }
    return {
      labels: result.matched,
      values: Array.isArray(result.matchedValues) ? result.matchedValues : [],
    };
  } finally {
    releaseRemoteObject(tab, objectId, release);
  }
};

const formatSelectedOptionValues = (labels, values) => {
  if (!Array.isArray(values) || values.length === 0) return '';
  const hasDistinct = values.some((val, idx) => val && val !== labels[idx]);
  if (!hasDistinct) return '';
  return values.length === 1
    ? ` (value=${JSON.stringify(values[0])})`
    : ` (values=${JSON.stringify(values)})`;
};

export const selectAction = async (tab, args) => {
  const values = Array.isArray(args.values) ? args.values : args.values !== undefined ? [args.values] : [];
  if (values.length === 0) throw new Error('browser_select needs `values` (option values or labels).');
  const resolved = await resolveRefOrSemantic(tab, args, { kind: 'select', preferValues: values });
  if (!resolved) throw new Error('browser_select needs a `ref` or semantic target (`query`/`role`/`name`) of a <select> or dropdown.');
  const selected = await selectFieldOptions(tab, { ref: resolved.ref, values, allowRecovery: resolved.allowRecovery });
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  const labels = Array.isArray(selected) ? selected : selected.labels;
  const rawValues = Array.isArray(selected) ? [] : selected.values;
  await settleAfterAction(tab, 2_000);
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  const what = resolved.matchedLabel || resolved.ref;
  const valueNote = formatSelectedOptionValues(labels, rawValues);
  return `Selected ${JSON.stringify(labels)}${valueNote} in ${what} (tab ${tab.id}).`;
};

const CHECK_TOGGLE_STATE = `function () {
  const el = this;
  const tag = (el.tagName || '').toLowerCase();
  const type = (el.type || '').toLowerCase();
  const role = (el.getAttribute && el.getAttribute('role') || '').toLowerCase();
  const isNative = tag === 'input' && (type === 'checkbox' || type === 'radio');
  const isAria = role === 'checkbox' || role === 'switch' || role === 'radio';
  if (!isNative && !isAria) {
    return { ok: false, tag, type, role };
  }
  if (el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')) {
    return { ok: false, disabled: true, tag };
  }
  const checked = isNative
    ? Boolean(el.checked)
    : el.getAttribute('aria-checked') === 'true';
  return { ok: true, checked };
}`;

export const FILL_MAX_FIELDS = 50;

const runSingleFillField = async (tab, field, argsSecretTyped) => {
  const ref = field.ref.trim();
  if (typeof field.value === 'string') {
    const secretTyped = Boolean(field[Symbol.for('durango.secretTyped')] || argsSecretTyped);
    await fillTextField(tab, {
      ref,
      text: field.value,
      allowRecovery: field.allowRecovery,
      clear: field.clear !== false,
      secretTyped,
    });
    return secretTyped ? `${ref}=the secret` : ref;
  }
  if (field.values !== undefined) {
    await selectFieldOptions(tab, { ref, values: field.values, allowRecovery: field.allowRecovery });
    return ref;
  }
  if (typeof field.checked === 'boolean') {
    let activeRef = ref;
    let target = targetForRef(tab, activeRef);
    let resolvedObj;
    try {
      resolvedObj = await resolveObjectForTarget(tab, target, activeRef);
    } catch (error) {
      if (field.allowRecovery !== false && /is no longer on the page/.test(error?.message)) {
        const recovered = await recoverDetachedRef(tab, activeRef, target);
        if (recovered) {
          activeRef = recovered.ref;
          target = recovered.target;
          resolvedObj = await resolveObjectForTarget(tab, target, activeRef);
        } else {
          throw error;
        }
      } else {
        throw error;
      }
    }
    const { objectId, release } = resolvedObj;
    let state;
    try {
      state = await callOn(tab, objectId, CHECK_TOGGLE_STATE, [], target.sessionId);
    } finally {
      releaseRemoteObject(tab, objectId, release);
    }
    if (!state?.ok) {
      throw new Error(
        state?.disabled
          ? `Element ${ref} is disabled.`
          : `Element ${ref} (${state?.tag}${state?.type ? ` type=${state.type}` : ''}${state?.role ? ` role=${state.role}` : ''}) is not a checkbox, switch, or radio control.`
      );
    }
    if (state.checked !== field.checked) {
      const point = await elementPointForRef(tab, activeRef, { checkOcclusion: true, allowRecovery: field.allowRecovery });
      await dispatchClick(tab, point);
    }
    return ref;
  }
  throw new Error(`Field ${ref} needs \`value\` (string), \`values\` (for <select>), or \`checked\` (boolean).`);
};

export const fillAction = async (tab, args) => {
  if (!Array.isArray(args?.fields) || args.fields.length === 0) {
    throw new Error('browser_fill needs a non-empty `fields` array.');
  }
  if (args.fields.length > FILL_MAX_FIELDS) {
    throw new Error(`browser_fill accepts at most ${FILL_MAX_FIELDS} fields per call.`);
  }
  await tab.ensureAwake?.();
  const argsSecretTyped = Boolean(args[Symbol.for('durango.secretTyped')]);
  const hasAnySecretField =
    argsSecretTyped || args.fields.some((f) => Boolean(f && typeof f === 'object' && f[Symbol.for('durango.secretTyped')]));
  if (hasAnySecretField) {
    void stopCompositorStream(tab).catch(() => {});
  }
  const hasSubmitQuery = typeof args.submit_query === 'string' && args.submit_query.trim().length > 0;
  const anySemantic =
    hasSubmitQuery ||
    args.fields.some((f) => f && typeof f === 'object' && !(typeof f.ref === 'string' && f.ref.trim()) && hasSemanticTarget(f));
  const semanticContext = {};
  if (anySemantic) {
    await snapshotTab(tab, { preserveRefs: true, internal: true, semanticContext });
  }
  const resolvedFields = [];
  for (const field of args.fields) {
    if (!field || typeof field !== 'object') {
      throw new Error('Each entry in `fields` needs a `ref` or semantic target (`query`/`role`/`name`).');
    }
    if (typeof field.ref === 'string' && field.ref.trim()) {
      if (field.within !== undefined) throw new Error('Use within with query, role or name, without ref.');
      const recovered = await resolveExplicitRefWithRecovery(tab, field.ref);
      resolvedFields.push(recovered.ref !== field.ref.trim() ? { ...field, ref: recovered.ref } : field);
      continue;
    }
    const kind =
      typeof field.value === 'string'
        ? 'type'
        : field.values !== undefined
          ? 'select'
          : typeof field.checked === 'boolean'
            ? 'toggle'
            : 'click';
    const preferValues =
      field.values !== undefined
        ? (Array.isArray(field.values) ? field.values : [field.values])
        : [];
    const resolved = await resolveRefOrSemantic(tab, field, { kind, refresh: 'if-missing', preferValues, semanticContext });
    if (!resolved) {
      throw new Error('Each entry in `fields` needs a `ref` or semantic target (`query`/`role`/`name`).');
    }
    resolvedFields.push({ ...field, ref: resolved.ref, allowRecovery: resolved.allowRecovery });
  }
  const filledLabels = [];

  let index = 0;
  while (index < resolvedFields.length) {
    const firstField = resolvedFields[index];
    if (!firstField || typeof firstField !== 'object' || typeof firstField.ref !== 'string' || !firstField.ref.trim()) {
      throw new Error('Each entry in `fields` needs a `ref` or semantic target (`query`/`role`/`name`).');
    }

    // Batch contiguous main-frame Shadow Engine fields into a single isolated-world round-trip.
    if (isShadowEngineAttached(tab)) {
      const batchOps = [];
      for (let j = index; j < resolvedFields.length; j += 1) {
        const field = resolvedFields[j];
        if (!field || typeof field !== 'object' || typeof field.ref !== 'string' || !field.ref.trim()) {
          if (batchOps.length === 0) {
            throw new Error('Each entry in `fields` needs a `ref` or semantic target (`query`/`role`/`name`).');
          }
          break;
        }
        const ref = field.ref.trim();
        const resolved = resolveRef(tab.refs, ref);
        if (!resolved.ok || typeof resolved.shadowId !== 'number' || resolved.sessionId) {
          break;
        }
        if (typeof field.value === 'string') {
          const isSecret = Boolean(field[Symbol.for('durango.secretTyped')] || argsSecretTyped);
          batchOps.push({
            ref,
            sid: resolved.shadowId,
            kind: 'text',
            value: field.value,
            clear: field.clear !== false,
            isSecret,
          });
        } else if (field.values !== undefined) {
          const normalized = Array.isArray(field.values) ? field.values : [field.values];
          if (normalized.length === 0) {
            if (batchOps.length === 0) {
              throw new Error(`Field ${ref} needs non-empty \`values\` (option values or labels).`);
            }
            break;
          }
          batchOps.push({ ref, sid: resolved.shadowId, kind: 'select', values: normalized });
        } else if (typeof field.checked === 'boolean') {
          batchOps.push({ ref, sid: resolved.shadowId, kind: 'toggle', checked: field.checked });
        } else {
          if (batchOps.length === 0) {
            throw new Error(`Field ${ref} needs \`value\` (string), \`values\` (for <select>), or \`checked\` (boolean).`);
          }
          break;
        }
      }

      if (batchOps.length > 0) {
        if (batchOps.some((op) => op.isSecret)) {
          void stopCompositorStream(tab).catch(() => {});
        }
        tab.markAgentInput?.();
        const batchRes = await shadowFillBatch(tab, batchOps);
        if (batchRes && Array.isArray(batchRes.results) && batchRes.results.length > 0) {
          let needsFallbackAtCurrent = false;
          for (let k = 0; k < batchRes.results.length; k += 1) {
            const r = batchRes.results[k];
            const op = batchOps[k];
            if (r.ok) {
              if (r.isPassword && typeof op.value === 'string' && op.value.length > 0) {
                tab.hasPasswordValue = true;
                void stopCompositorStream(tab).catch(() => {});
              }
              if (op.isSecret) {
                if (!tab.secretTaintedNodes) tab.secretTaintedNodes = new Map();
                const isPassword = Boolean(r.isPassword);
                const shadowWorldEpoch = tab.shadowWorld?.epoch ?? null;
                const shadowContextId = tab.shadowWorld?.contextId ?? null;
                let resolvedBackendId = null;
                if (!isPassword) {
                  resolvedBackendId = await resolveShadowBackendNodeId(tab, op.sid).catch(() => null);
                }
                tab.secretTaintedNodes.set(`shadow:${op.sid}`, {
                  ...(typeof resolvedBackendId === 'number' ? { backendNodeId: resolvedBackendId } : {}),
                  shadowId: op.sid,
                  ...(shadowWorldEpoch !== null ? { shadowWorldEpoch } : {}),
                  ...(shadowContextId !== null ? { shadowContextId } : {}),
                  sessionId: null,
                  isPassword,
                });
              }
              filledLabels.push(op.isSecret ? `${op.ref}=the secret` : op.ref);
              index += 1;
              if (tab.dialog) break;
              continue;
            }
            if (r.fallback || r.detached) {
              needsFallbackAtCurrent = true;
              break;
            }
            if (r.disabled) {
              throw new Error(
                op.kind === 'select'
                  ? `The <select> ${op.ref} is disabled.`
                  : op.kind === 'text'
                    ? `Element ${op.ref} is disabled or read-only.`
                    : `Element ${op.ref} is disabled.`
              );
            }
            if (r.error === 'not_editable') {
              throw new Error(
                `Element ${op.ref} (${r.tag}${r.type ? ` type=${r.type}` : ''}) does not take text. Pick a textbox ref from browser_snapshot.`
              );
            }
            if (r.error === 'no_match') {
              throw new Error(
                `No option of ${op.ref} matches ${JSON.stringify(op.values)}. Options: ${JSON.stringify(r.available ?? [])}.`
              );
            }
            if (r.error === 'not_toggle') {
              throw new Error(
                `Element ${op.ref} (${r.tag}${r.type ? ` type=${r.type}` : ''}${r.role ? ` role=${r.role}` : ''}) is not a checkbox, switch, or radio control.`
              );
            }
            needsFallbackAtCurrent = true;
            break;
          }
          if (tab.dialog) break;
          if (!needsFallbackAtCurrent) continue;
        }
      }
    }

    const label = await runSingleFillField(tab, resolvedFields[index], argsSecretTyped);
    filledLabels.push(label);
    index += 1;
    if (tab.dialog) break;
  }

  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);

  let submitSuffix = '';
  if (!tab.dialog) {
    let submitResolved = null;
    if (typeof args.submit_ref === 'string' && args.submit_ref.trim()) {
      const recoveredSubmit = await resolveExplicitRefWithRecovery(tab, args.submit_ref);
      submitResolved = { ref: recoveredSubmit.ref, matchedLabel: recoveredSubmit.matchedLabel };
    } else if (hasSubmitQuery) {
      submitResolved = await resolveRefOrSemantic(
        tab,
        { query: args.submit_query },
        { kind: 'click', refresh: 'if-missing' }
      );
    }
    if (submitResolved) {
      const submitRef = submitResolved.ref;
      const point = await elementPointForRef(tab, submitRef, { checkOcclusion: true });
      const before = captureNavState(tab, {
        beforeMutationSeq: typeof point.mutationSeq === 'number' ? point.mutationSeq : null,
      });
      await dispatchClick(tab, point);
      markShadowEngineDirty(tab);
      invalidateCompositorFrames(tab);
      await settleAfterAction(tab, 5_000, { ...before, expectNavigation: true });
      markShadowEngineDirty(tab);
      invalidateCompositorFrames(tab);
      submitSuffix = ` and clicked ${submitResolved.matchedLabel || submitRef}`;
    } else if (args.submit === true) {
      const before = captureNavState(tab);
      await pressKey(tab, 'Enter');
      markShadowEngineDirty(tab);
      invalidateCompositorFrames(tab);
      await settleAfterAction(tab, 5_000, { ...before, expectNavigation: true });
      markShadowEngineDirty(tab);
      invalidateCompositorFrames(tab);
      submitSuffix = ' and pressed Enter';
    }
  }

  const dialogSuffix = tab.dialog
    ? ` A ${tab.dialog.type} dialog is open: ${JSON.stringify(tab.dialog.message)}. Answer it with browser_dialog.`
    : '';
  return `Filled ${filledLabels.length} field${filledLabels.length === 1 ? '' : 's'} in tab ${tab.id} (${filledLabels.join(', ')})${submitSuffix}. Now at ${pageLine(tab)}.${dialogSuffix}`;
};

// ---- Script ------------------------------------------------------------------

export const evaluateAction = async (tab, args) => {
  if (typeof args.expression !== 'string' || !args.expression.trim()) {
    throw new Error('browser_evaluate needs a JavaScript `expression`.');
  }
  const timeout = clampTimeout(args.timeout_ms, 10_000, NAVIGATION_MAX_TIMEOUT_MS);
  tab.markAgentInput?.();
  if (args[Symbol.for('durango.secretTyped')]) {
    tab.secretTaintedByEval = true;
    void stopCompositorStream(tab).catch(() => {});
  }
  let result;
  let exceptionDetails;
  try {
    ({ result, exceptionDetails } = await tab.cdp.send(
      'Runtime.evaluate',
      {
        expression: args.expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
        timeout,
      },
      timeout + 2_000
    ));
  } finally {
    // Page scripts evaluated directly may mutate DOM/form values without triggering
    // MutationObserver attributes (e.g. programmatic `.value`/`.checked` changes).
    markShadowEngineDirty(tab);
    invalidateCompositorFrames(tab);
    tab.shadowLastTree = null;
  }
  if (exceptionDetails) {
    throw new Error(
      `The expression threw: ${exceptionDetails.exception?.description || exceptionDetails.text || 'unknown error'}`
    );
  }
  let text;
  if (result?.type === 'undefined') text = 'undefined';
  else if ('value' in (result ?? {})) {
    try {
      text = typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2);
    } catch {
      text = String(result.value);
    }
  } else text = result?.description ?? String(result?.type ?? 'undefined');
  if (text === undefined) text = result?.description ?? 'undefined';
  if (text.length > EVALUATE_MAX_CHARS) {
    text = `${text.slice(0, EVALUATE_MAX_CHARS)}\n… (truncated: the result was ${text.length} characters; return less)`;
  }
  return text;
};

export const waitForAction = async (tab, args, { signal } = {}) => {
  const text = args.text;
  const textGone = args.text_gone ?? args.textGone;
  const urlIncludes = args.url_includes ?? args.url ?? args.urlIncludes;
  if (!text && !textGone && !urlIncludes) {
    throw new Error('browser_wait_for needs `text`, `text_gone` or `url_includes`.');
  }
  const timeout = clampTimeout(args.timeout_ms ?? args.timeout ?? args.timeoutMs, WAIT_FOR_DEFAULT_TIMEOUT_MS, NAVIGATION_MAX_TIMEOUT_MS);
  const started = Date.now();
  const deadline = started + timeout;
  const urlMatches = () => !urlIncludes || getTabUrl(tab).includes(String(urlIncludes));
  const expression = `globalThis.__durangoShadow.checkText(${JSON.stringify(String(text || ''))},${JSON.stringify(String(textGone || ''))})`;
  const check = async () => {
    if (!urlMatches()) return false;
    if (!text && !textGone) return true;
    const budget = Math.min(2_000, Math.max(1, deadline - Date.now()));
    if (isShadowEngineAttached(tab)) {
      // Evaluate in the isolated world, so only a boolean crosses the bridge.
      const result = await evalInShadowWorld(tab, expression, { timeoutMs: budget, retryOnce: false });
      if (result.ok && typeof result.value === 'boolean') return result.value;
      if (result.navInterrupted || signal?.aborted || Date.now() >= deadline) return false;
    }
    // No isolated world (e.g. a frame transition). Keep the condition private
    // and don't treat a missing document or evaluation failure as text_gone.
    try {
      const { result, exceptionDetails } = await tab.cdp.send(
        'Runtime.evaluate',
        { expression: 'document.body ? document.body.innerText : null', returnByValue: true },
        Math.min(budget, Math.max(1, deadline - Date.now()))
      );
      const body = result?.value;
      return !exceptionDetails && typeof body === 'string' &&
        (!text || body.includes(String(text))) && (!textGone || !body.includes(String(textGone)));
    } catch {
      return false;
    }
  };
  for (;;) {
    if (signal?.aborted) throw new Error('Browser wait cancelled.');
    if (tab.dialog) {
      throw new Error(`A ${tab.dialog.type} dialog opened while waiting: ${JSON.stringify(tab.dialog.message)}. Answer it with browser_dialog.`);
    }
    // Observe before checking. A mutation can arrive while CDP is replying.
    const observed = tab.shadowDirtySeq || 0;
    const epoch = tab.navEpoch;
    const matched = await check();
    if (signal?.aborted) throw new Error('Browser wait cancelled.');
    if (matched && epoch === tab.navEpoch && urlMatches()) {
      return `Condition met after ${((Date.now() - started) / 1000).toFixed(1)} s in tab ${tab.id}. Now at ${pageLine(tab)}.`;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    // A bounded fallback covers renderer transitions and non-DOM changes.
    await waitForShadowChange(tab, observed, Math.min(100, remaining), signal);
  }
  throw new Error(`Timed out after ${Math.round(timeout / 1000)} s waiting in tab ${tab.id}. Now at ${pageLine(tab)}.`);
};

export const answerTabDialog = async (tab, { accept, promptText }) => {
  if (!tab.guestDialogs?.answer(accept !== false, promptText)) {
    await tab.cdp.send('Page.handleJavaScriptDialog', {
      accept: accept !== false,
      ...(typeof promptText === 'string' ? { promptText } : {}),
    });
    tab.dialog = null;
  }
  await settlePendingPress(tab);
};

export const dialogAction = async (tab, args) => {
  if (!tab.dialog) return `No dialog is open in tab ${tab.id}.`;
  const dialog = tab.dialog;
  const before = captureNavState(tab);
  await answerTabDialog(tab, { accept: args.accept, promptText: args.prompt_text });
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  await settleAfterAction(tab, 3_000, before);
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  const next = tab.dialog ? ` Another ${tab.dialog.type} dialog is open now: ${JSON.stringify(tab.dialog.message)}. Answer it with browser_dialog.` : '';
  return `${args.accept !== false ? 'Accepted' : 'Dismissed'} the ${dialog.type} dialog ${JSON.stringify(dialog.message)} in tab ${tab.id}.${next}`;
};

export const resizeAction = async (tab, args) => {
  const { cdp } = tab;
  if (args.preset === 'reset' || (args.preset === undefined && args.width === undefined && args.height === undefined)) {
    await cdp.send('Emulation.clearDeviceMetricsOverride', {});
    tab.viewport = null;
    markShadowEngineDirty(tab);
    invalidateCompositorFrames(tab);
    return `Tab ${tab.id} uses the panel's size again.`;
  }
  const preset = args.preset ? RESIZE_PRESETS[args.preset] : null;
  if (args.preset && !preset) throw new Error('`preset` must be mobile, tablet, desktop or reset.');
  const width = Math.round(Number(args.width ?? preset?.width ?? 1280));
  const height = Math.round(Number(args.height ?? preset?.height ?? 800));
  if (!(width >= 200 && width <= 3840 && height >= 200 && height <= 2160)) {
    throw new Error('Width must be 200–3840 and height 200–2160 CSS pixels.');
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: preset?.deviceScaleFactor ?? 0,
    mobile: preset?.mobile ?? false,
  });
  tab.viewport = { width, height };
  markShadowEngineDirty(tab);
  invalidateCompositorFrames(tab);
  return `Tab ${tab.id} now renders at ${width}×${height}${preset?.mobile ? ' as a mobile device' : ''}.`;
};

// ---- Screenshots (with optional [eN] ref annotation & secret-taint mask) ---

const uniqueOverlayId = (prefix) => `__durango_${prefix}_${crypto.randomBytes(8).toString('hex')}__`;

const CHECK_SECRET_NODE = `function () {
  const el = this;
  if (!el || !el.isConnected) return { connected: false, isPassword: true };
  const isPassword = el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'password';
  const hasValue =
    ('value' in el && typeof el.value === 'string' && el.value.length > 0) ||
    (el.isContentEditable && (el.textContent || '').length > 0);
  return { connected: true, isPassword, hasValue };
}`;

const SECRET_MASK_REFUSAL_MSG =
  'Screenshot refused: a secret (dsr_…) was typed into a non-password field on this page and could not be safely masked before persisting pixels. Clear the field or navigate away first.';

const injectSecretMaskOverlay = async (tab, entriesOverride = null) => {
  if (tab.secretTaintedByEval) {
    throw new Error(
      'Screenshot refused: a secret (dsr_…) was passed to browser_evaluate on this page and cannot be safely masked before persisting screenshot pixels. Navigate to another page first.'
    );
  }
  const entries = entriesOverride ?? (tab.secretTaintedNodes ? [...tab.secretTaintedNodes.entries()] : []);
  if (entries.length === 0) {
    return { overlayId: null, maskedCount: 0 };
  }

  const boxes = [];
  let unmaskedRisk = false;
  for (const [key, entry] of entries) {
    const { backendNodeId, sessionId } = entry;
    let isPassword = Boolean(entry.isPassword);
    if (typeof backendNodeId !== 'number') {
      if (!isPassword) unmaskedRisk = true;
      continue;
    }
    try {
      const { object } = await sendCdp(tab, 'DOM.resolveNode', { backendNodeId }, 1_500, sessionId);
      if (!object?.objectId) {
        tab.secretTaintedNodes?.delete(key);
        continue;
      }
      const info = await callOn(tab, object.objectId, CHECK_SECRET_NODE, [], sessionId).catch(() => null);
      if (info && info.connected === false) {
        tab.secretTaintedNodes?.delete(key);
        continue;
      }
      if (info && typeof info.isPassword === 'boolean') {
        isPassword = info.isPassword;
      }
      if (info && info.hasValue === false) continue;
    } catch {
      if (isPassword) continue;
      unmaskedRisk = true;
      continue;
    }
    if (isPassword) continue;
    // Non-password input containing a typed secret: compute its viewport box
    // and cover it with an opaque mask before taking any screenshot.
    try {
      const { quads } = await sendCdp(tab, 'DOM.getContentQuads', { backendNodeId }, 1_500, sessionId);
      const box = boundsOfQuads(quads);
      if (!box) continue;
      const offset = await oopifOffsetFor(tab, sessionId, { scrollIntoView: false });
      if (!offset) {
        unmaskedRisk = true;
        continue;
      }
      boxes.push({
        x: Math.round(box.x + offset.x),
        y: Math.round(box.y + offset.y),
        w: Math.round(box.width),
        h: Math.round(box.height),
      });
    } catch {
      unmaskedRisk = true;
    }
  }

  if (unmaskedRisk) {
    throw new Error(SECRET_MASK_REFUSAL_MSG);
  }
  if (boxes.length === 0) return { overlayId: null, maskedCount: 0 };

  const overlayId = uniqueOverlayId('secret_mask');
  const expr = `(() => {
    const root = document.createElement('div');
    root.id = ${JSON.stringify(overlayId)};
    root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
    const boxes = ${JSON.stringify(boxes)};
    for (const b of boxes) {
      const mask = document.createElement('div');
      mask.textContent = '[secret]';
      mask.style.cssText = 'position:fixed;box-sizing:border-box;display:flex;align-items:center;justify-content:center;background:#111827;color:#f9fafb;font:600 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;pointer-events:none;left:' + (b.x - 2) + 'px;top:' + (b.y - 2) + 'px;width:' + Math.max(24, b.w + 4) + 'px;height:' + Math.max(16, b.h + 4) + 'px;border-radius:3px;';
      root.appendChild(mask);
    }
    (document.documentElement || document.body).appendChild(root);
    return true;
  })()`;
  const evalRes = await tab.cdp
    .send('Runtime.evaluate', { expression: expr, returnByValue: true }, 3_000)
    .catch(() => null);
  if (evalRes?.result?.value !== true) {
    throw new Error(SECRET_MASK_REFUSAL_MSG);
  }
  return { overlayId, maskedCount: boxes.length };
};

const removeOverlayById = async (tab, overlayId) => {
  if (!overlayId) return;
  const expr = `(() => { const el = document.getElementById(${JSON.stringify(overlayId)}); if (el) el.remove(); })()`;
  await tab.cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, 2_000).catch(() => {});
};

// Resolves bounding boxes for CDP/OOPIF refs in parallel (never calls scrollIntoView).
const collectCdpAnnotationBoxes = async (tab, entries) => {
  if (!entries || entries.length === 0) return [];
  const offsetCache = new Map();
  const getOffset = (sessionId) => {
    const key = sessionId || '';
    if (!offsetCache.has(key)) {
      offsetCache.set(key, oopifOffsetFor(tab, sessionId, { scrollIntoView: false }));
    }
    return offsetCache.get(key);
  };
  const results = await Promise.all(
    entries.map(async ([ref, backendNodeId]) => {
      const sessionId = tab.refs?.sessions?.get(ref) ?? null;
      try {
        const [{ quads }, offset] = await Promise.all([
          sendCdp(tab, 'DOM.getContentQuads', { backendNodeId }, 1_000, sessionId),
          getOffset(sessionId),
        ]);
        const box = boundsOfQuads(quads);
        if (!box || !offset) return null;
        return {
          ref,
          x: Math.round(box.x + offset.x),
          y: Math.round(box.y + offset.y),
          w: Math.round(box.width),
          h: Math.round(box.height),
        };
      } catch {
        return null;
      }
    })
  );
  return results.filter(Boolean);
};

const injectAnnotationOverlay = async (tab) => {
  const entries = [...(tab.refs?.map?.entries() ?? [])].slice(0, ANNOTATE_MAX_REFS);
  if (entries.length === 0) return null;
  const boxes = await collectCdpAnnotationBoxes(tab, entries);
  if (boxes.length === 0) return null;
  const overlayId = uniqueOverlayId('annotate');
  const expr = `(() => {
    const root = document.createElement('div');
    root.id = ${JSON.stringify(overlayId)};
    root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
    const boxes = ${JSON.stringify(boxes)};
    for (const b of boxes) {
      if (b.x + b.w < 0 || b.y + b.h < 0 || b.x > window.innerWidth || b.y > window.innerHeight) continue;
      const outline = document.createElement('div');
      outline.style.cssText = 'position:fixed;box-sizing:border-box;border:1.5px solid rgba(59,130,246,0.85);border-radius:3px;pointer-events:none;left:' + b.x + 'px;top:' + b.y + 'px;width:' + Math.max(4, b.w) + 'px;height:' + Math.max(4, b.h) + 'px;';
      const badge = document.createElement('div');
      badge.textContent = '[' + b.ref + ']';
      badge.style.cssText = 'position:fixed;left:' + Math.max(0, b.x) + 'px;top:' + Math.max(0, b.y - 16) + 'px;background:#2563eb;color:#fff;font:600 10px/14px ui-monospace,SFMono-Regular,Menlo,monospace;padding:0 4px;border-radius:3px;pointer-events:none;box-shadow:0 1px 2px rgba(0,0,0,0.4);';
      root.appendChild(outline);
      root.appendChild(badge);
    }
    (document.documentElement || document.body).appendChild(root);
    return true;
  })()`;
  const evalRes = await tab.cdp
    .send('Runtime.evaluate', { expression: expr, returnByValue: true }, 3_000)
    .catch(() => null);
  return evalRes?.result?.value === true ? overlayId : null;
};

// Reads width/height from a JPEG buffer's SOF0/SOF2 marker when available.
const jpegDimensions = (buf) => {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buf[offset + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    const segLen = buf.readUInt16BE(offset + 2);
    if (segLen < 2) break;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb)) {
      if (offset + 9 <= buf.length) {
        return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
      }
      break;
    }
    offset += 2 + segLen;
  }
  return null;
};

export const computeShadowScreenshotClip = (viewport, maxWidth = SCREENSHOT_MAX_WIDTH) => {
  if (!viewport || !(maxWidth > 0)) return null;
  const vw = Number(viewport.width);
  const vh = Number(viewport.height);
  const rawDpr = Number(viewport.dpr);
  const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(4, Math.max(1, rawDpr)) : 1;
  if (Number.isFinite(vw) && vw > 0 && Number.isFinite(vh) && vh > 0) {
    // Cap target width at min(maxWidth, vw) so viewports <= SCREENSHOT_MAX_WIDTH
    // render 1:1 with CSS viewport pixels (matching browser_click x/y coordinates).
    const effectiveMaxWidth = Math.min(maxWidth, vw);
    const scale = Math.min(1, effectiveMaxWidth / (vw * dpr));
    if (scale < 0.99) {
      const vx = Number.isFinite(viewport.scrollX) ? Math.max(0, viewport.scrollX) : 0;
      const vy = Number.isFinite(viewport.scrollY) ? Math.max(0, viewport.scrollY) : 0;
      return { x: vx, y: vy, width: vw, height: vh, scale };
    }
  }
  return null;
};

const clipFromViewport = computeShadowScreenshotClip;

export const normalizeScreenshotRegion = (rawRegion, viewport = null) => {
  if (rawRegion === undefined || rawRegion === null) return null;
  if (typeof rawRegion !== 'object' || Array.isArray(rawRegion)) {
    throw new Error('Screenshot `region` must be an object with numeric `x`, `y`, `width` (> 0), and `height` (> 0) in CSS viewport pixels.');
  }
  const rawX = Number(rawRegion.x);
  const rawY = Number(rawRegion.y);
  const rawW = Number(rawRegion.width);
  const rawH = Number(rawRegion.height);
  if (
    !Number.isFinite(rawX) ||
    !Number.isFinite(rawY) ||
    !Number.isFinite(rawW) ||
    !Number.isFinite(rawH) ||
    rawW <= 0 ||
    rawH <= 0
  ) {
    throw new Error('Screenshot `region` needs finite numeric `x`, `y`, `width` (> 0), and `height` (> 0) in CSS viewport pixels.');
  }
  const rx = Math.round(rawX);
  const ry = Math.round(rawY);
  const rw = Math.round(rawW);
  const rh = Math.round(rawH);
  const vw = Number(viewport?.width);
  const vh = Number(viewport?.height);
  let x = rx;
  let y = ry;
  let right = rx + rw;
  let bottom = ry + rh;
  if (Number.isFinite(vw) && vw > 0 && Number.isFinite(vh) && vh > 0) {
    x = Math.max(0, Math.min(Math.round(vw), x));
    y = Math.max(0, Math.min(Math.round(vh), y));
    right = Math.max(0, Math.min(Math.round(vw), right));
    bottom = Math.max(0, Math.min(Math.round(vh), bottom));
  } else {
    x = Math.max(0, x);
    y = Math.max(0, y);
    right = x + rw;
    bottom = y + rh;
  }
  const width = Math.round(right - x);
  const height = Math.round(bottom - y);
  if (width < 1 || height < 1) {
    const vpDesc =
      Number.isFinite(vw) && vw > 0 && Number.isFinite(vh) && vh > 0
        ? ` (${Math.round(vw)}×${Math.round(vh)} CSS px)`
        : '';
    throw new Error(`Screenshot \`region\` (${rx}, ${ry}, ${rw}×${rh}) lies outside the current viewport${vpDesc}.`);
  }
  return { x, y, width, height };
};

export const computeRegionScreenshotClip = (region, viewport = null, maxWidth = SCREENSHOT_MAX_WIDTH) => {
  const clamped = normalizeScreenshotRegion(region, viewport);
  if (!clamped) return null;
  const rawDpr = Number(viewport?.dpr);
  const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(4, Math.max(1, rawDpr)) : 1;
  const scrollX = Number.isFinite(viewport?.scrollX) ? Math.max(0, viewport.scrollX) : 0;
  const scrollY = Number.isFinite(viewport?.scrollY) ? Math.max(0, viewport.scrollY) : 0;
  // Scale crisply up to SCREENSHOT_MAX_WIDTH or native DPR (capped at 2x on 1x displays)
  // without upscaling small regions wildly.
  const maxEffectiveScale = Math.max(dpr, 2);
  const targetEffectiveScale = Math.min(maxEffectiveScale, maxWidth / clamped.width);
  const scale = Math.max(0.1, targetEffectiveScale / dpr);
  return {
    x: scrollX + clamped.x,
    y: scrollY + clamped.y,
    width: clamped.width,
    height: clamped.height,
    scale,
  };
};

const fetchCdpViewportMetrics = async (tab) => {
  if (!tab?.cdp?.send) return null;
  const [metrics, dprRes] = await Promise.all([
    tab.cdp.send('Page.getLayoutMetrics', {}, 1_000).catch(() => null),
    tab.cdp
      .send('Runtime.evaluate', { expression: 'window.devicePixelRatio || 1', returnByValue: true }, 1_000)
      .catch(() => null),
  ]);
  const vp = metrics?.cssVisualViewport || metrics?.cssLayoutViewport || metrics?.layoutViewport;
  const vw = Number(vp?.clientWidth);
  const vh = Number(vp?.clientHeight);
  const rawDpr =
    typeof dprRes?.result?.value === 'number' ? dprRes.result.value : Number(dprRes?.result?.value);
  const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(4, Math.max(1, rawDpr)) : 1;
  if (Number.isFinite(vw) && vw > 0 && Number.isFinite(vh) && vh > 0) {
    return {
      width: vw,
      height: vh,
      dpr,
      scrollX: Number.isFinite(vp?.pageX) ? Math.max(0, vp.pageX) : 0,
      scrollY: Number.isFinite(vp?.pageY) ? Math.max(0, vp.pageY) : 0,
    };
  }
  return null;
};

// Computes a CDP Page.captureScreenshot `clip` that scales HiDPI / wide
// viewports down to min(maxWidth, vw) CSS-scaled output pixels, or null when no
// scaling is needed (or metrics are unavailable).
export const computeCdpScreenshotClip = async (tab, maxWidth = SCREENSHOT_MAX_WIDTH) => {
  if (!tab?.cdp?.send || !(maxWidth > 0)) return null;
  const vp = await fetchCdpViewportMetrics(tab);
  return vp ? computeShadowScreenshotClip(vp, maxWidth) : null;
};

export const captureScreenshot = async (tab, { directory, annotate = false, region = null } = {}) => {
  await tab.ensureAwake?.();
  if (region !== null && region !== undefined) {
    // Validate region shape upfront before mutating DOM with overlays.
    normalizeScreenshotRegion(region, null);
  }
  if (tab.secretTaintedByEval) {
    throw new Error(
      'Screenshot refused: a secret (dsr_…) was passed to browser_evaluate on this page and cannot be safely masked before persisting screenshot pixels. Navigate to another page first.'
    );
  }

  // 0ms Live Compositor Frame Buffer fast path when streaming is warm and no overlays/crops/masks apply.
  if (
    !annotate &&
    !region &&
    !tab.hasPasswordValue &&
    !tab.hasPasswordInputs &&
    (!tab.secretTaintedNodes || tab.secretTaintedNodes.size === 0)
  ) {
    const live = getLiveCompositorFrame(tab);
    if (live?.data) {
      const jpeg = Buffer.from(live.data, 'base64');
      let filePath = '';
      if (directory) {
        await fs.mkdir(directory, { recursive: true });
        filePath = path.join(directory, `${tab.id}-${Date.now()}.jpg`);
        await fs.writeFile(filePath, jpeg);
      }
      const dims = jpegDimensions(jpeg) || {
        width: live.viewportWidth || tab.viewport?.width || 1280,
        height: live.viewportHeight || tab.viewport?.height || 800,
      };
      return {
        filePath,
        data: live.data,
        mimeType: live.mimeType || 'image/jpeg',
        width: dims.width,
        height: dims.height,
        ...(live.viewportWidth && live.viewportHeight
          ? { viewportWidth: live.viewportWidth, viewportHeight: live.viewportHeight }
          : {}),
        maskedSecret: false,
        fromLiveBuffer: true,
        frameAgeMs: live.ageMs,
      };
    }
  }

  let shadowOverlayId = null;
  let secretMaskOverlayId = null;
  let annotateOverlayId = null;
  let maskedCount = 0;
  let shadowViewport = null;

  try {
    const useShadowOverlays = !tab.dialog && isShadowEngineAttached(tab);
    if (useShadowOverlays) {
      const shadowTaintedSids = [];
      const cdpTaintedEntries = [];
      if (tab.secretTaintedNodes && tab.secretTaintedNodes.size > 0) {
        for (const [key, entry] of tab.secretTaintedNodes.entries()) {
          if (typeof entry?.shadowId === 'number' && !entry.sessionId) {
            if (isTaintMatchingShadowWorld(tab, entry)) {
              shadowTaintedSids.push(entry.shadowId);
            } else if (typeof entry.backendNodeId === 'number') {
              cdpTaintedEntries.push([key, entry]);
            } else if (!entry.isPassword) {
              // Stale shadowId from a previous isolated world with no backendNodeId fallback: fail CLOSED.
              throw new Error(SECRET_MASK_REFUSAL_MSG);
            }
          } else {
            cdpTaintedEntries.push([key, entry]);
          }
        }
      }
      if (cdpTaintedEntries.length > 0) {
        const cdpMask = await injectSecretMaskOverlay(tab, cdpTaintedEntries);
        secretMaskOverlayId = cdpMask.overlayId;
        maskedCount += cdpMask.maskedCount;
      }

      const annotateEntries = [];
      const cdpAnnotateEntries = [];
      if (annotate) {
        const shadowMap = tab.refs?.shadowIds;
        if (shadowMap && shadowMap.size > 0) {
          for (const [ref, sid] of shadowMap.entries()) {
            if (annotateEntries.length >= ANNOTATE_MAX_REFS) break;
            annotateEntries.push({ ref, sid });
          }
        }
        const remaining = ANNOTATE_MAX_REFS - annotateEntries.length;
        if (remaining > 0 && tab.refs?.map?.size > 0) {
          for (const [ref, backendNodeId] of tab.refs.map.entries()) {
            if (shadowMap?.has(ref)) continue;
            if (cdpAnnotateEntries.length >= remaining) break;
            cdpAnnotateEntries.push([ref, backendNodeId]);
          }
        }
      }

      const extraAnnotateBoxes =
        cdpAnnotateEntries.length > 0 ? await collectCdpAnnotationBoxes(tab, cdpAnnotateEntries) : [];

      const overlayRes = await shadowRenderOverlays(tab, {
        overlayId: uniqueOverlayId('overlay'),
        annotateEntries,
        secretTaintedSids: shadowTaintedSids,
        extraAnnotateBoxes,
      });

      if (!overlayRes || overlayRes.unmaskedRisk) {
        if (shadowTaintedSids.length > 0) {
          throw new Error(SECRET_MASK_REFUSAL_MSG);
        }
        if (annotate) {
          annotateOverlayId = await injectAnnotationOverlay(tab);
        }
      } else {
        shadowOverlayId = overlayRes.overlayId || null;
        maskedCount += overlayRes.maskedCount || 0;
        shadowViewport = overlayRes.viewport || null;
      }
    } else {
      const cdpMask = await injectSecretMaskOverlay(tab);
      secretMaskOverlayId = cdpMask.overlayId;
      maskedCount += cdpMask.maskedCount;
      if (annotate) {
        annotateOverlayId = await injectAnnotationOverlay(tab);
      }
    }

    let viewportMetrics =
      shadowViewport && shadowViewport.width > 0 && shadowViewport.height > 0 ? shadowViewport : null;
    const ensureViewportMetrics = async () => {
      if (viewportMetrics) return viewportMetrics;
      const fromCdp = await fetchCdpViewportMetrics(tab);
      if (fromCdp) {
        viewportMetrics = fromCdp;
        return viewportMetrics;
      }
      if (tab.viewport?.width > 0 && tab.viewport?.height > 0) {
        viewportMetrics = { width: tab.viewport.width, height: tab.viewport.height, dpr: 1, scrollX: 0, scrollY: 0 };
        return viewportMetrics;
      }
      if (tab.bounds?.width > 0 && tab.bounds?.height > 0) {
        viewportMetrics = { width: tab.bounds.width, height: tab.bounds.height, dpr: 1, scrollX: 0, scrollY: 0 };
        return viewportMetrics;
      }
      return null;
    };

    const wantsRegion = region !== null && region !== undefined;
    if (wantsRegion) {
      await ensureViewportMetrics();
    }
    const clampedRegion = wantsRegion ? normalizeScreenshotRegion(region, viewportMetrics) : null;

    if (hasWebContents(tab)) {
      const wc = tab.view.webContents;
      // stayHidden: a tab that is not on screen still paints for the capture.
      // Guard with a timeout and fall back to CDP Page.captureScreenshot when
      // Electron's Viz compositor fails or stalls on a hidden view (e.g. Linux).
      let image = null;
      let captureTimer = null;
      try {
        image = await Promise.race([
          wc.capturePage(undefined, { stayHidden: true }),
          new Promise((_, reject) => {
            captureTimer = setTimeout(() => reject(new Error('capturePage timed out')), 3_000);
          }),
        ]);
      } catch {
        image = null;
      } finally {
        clearTimeout(captureTimer);
      }
      if (image && !image.isEmpty()) {
        const vpForCapture =
          viewportMetrics ||
          (tab.viewport?.width > 0 && tab.viewport?.height > 0
            ? { width: tab.viewport.width, height: tab.viewport.height }
            : tab.bounds?.width > 0 && tab.bounds?.height > 0
              ? { width: tab.bounds.width, height: tab.bounds.height }
              : await ensureViewportMetrics());
        const vw = vpForCapture?.width > 0 ? Math.round(vpForCapture.width) : null;
        const vh = vpForCapture?.height > 0 ? Math.round(vpForCapture.height) : null;

        if (clampedRegion && typeof image.crop === 'function') {
          const imgSize = image.getSize();
          const scaleX = vw && imgSize.width > 0 ? imgSize.width / vw : 1;
          const scaleY = vh && imgSize.height > 0 ? imgSize.height / vh : 1;
          const cropX = Math.max(0, Math.min(Math.max(0, imgSize.width - 1), Math.round(clampedRegion.x * scaleX)));
          const cropY = Math.max(0, Math.min(Math.max(0, imgSize.height - 1), Math.round(clampedRegion.y * scaleY)));
          const cropW = Math.max(1, Math.min(imgSize.width - cropX, Math.round(clampedRegion.width * scaleX)));
          const cropH = Math.max(1, Math.min(imgSize.height - cropY, Math.round(clampedRegion.height * scaleY)));
          image = image.crop({ x: cropX, y: cropY, width: cropW, height: cropH });
          if (image.getSize().width > SCREENSHOT_MAX_WIDTH) {
            image = image.resize({ width: SCREENSHOT_MAX_WIDTH, quality: 'good' });
          }
        } else {
          const targetWidth = vw ? Math.min(SCREENSHOT_MAX_WIDTH, vw) : SCREENSHOT_MAX_WIDTH;
          const scaleFactors = typeof image.getScaleFactors === 'function' ? image.getScaleFactors() : [];
          const maxScale = scaleFactors.length > 0 ? Math.max(1, ...scaleFactors) : 1;
          const physicalWidth = Math.round(image.getSize().width * maxScale);
          if (physicalWidth > targetWidth && typeof image.resize === 'function') {
            image = image.resize({ width: targetWidth, quality: 'good' });
          }
        }

        let jpeg = image.toJPEG(70);
        let dims = jpegDimensions(jpeg);
        if (!clampedRegion) {
          const targetWidth = vw ? Math.min(SCREENSHOT_MAX_WIDTH, vw) : SCREENSHOT_MAX_WIDTH;
          if (dims && dims.width > targetWidth && typeof image.resize === 'function') {
            image = image.resize({ width: targetWidth, quality: 'good' });
            jpeg = image.toJPEG(70);
            dims = jpegDimensions(jpeg);
          }
        }
        let filePath = '';
        if (directory) {
          await fs.mkdir(directory, { recursive: true });
          filePath = path.join(directory, `${tab.id}-${Date.now()}.jpg`);
          await fs.writeFile(filePath, jpeg);
        }
        const size = dims || image.getSize();
        return {
          filePath,
          data: jpeg.toString('base64'),
          mimeType: 'image/jpeg',
          width: size.width,
          height: size.height,
          ...(vw && vh ? { viewportWidth: vw, viewportHeight: vh } : {}),
          ...(clampedRegion ? { region: clampedRegion } : {}),
          maskedSecret: maskedCount > 0,
        };
      }
    }

    // Compute HiDPI / region clip once: 0 CDP calls when Shadow Engine returned viewport metrics.
    const vpMetrics = viewportMetrics || (await ensureViewportMetrics());
    const vw = vpMetrics?.width > 0 ? Math.round(vpMetrics.width) : null;
    const vh = vpMetrics?.height > 0 ? Math.round(vpMetrics.height) : null;
    const clip = clampedRegion
      ? computeRegionScreenshotClip(clampedRegion, vpMetrics, SCREENSHOT_MAX_WIDTH)
      : vpMetrics
        ? clipFromViewport(vpMetrics, SCREENSHOT_MAX_WIDTH)
        : null;

    // Fast Chrome compositor path (`capture_tab` RPC via Chrome extension) when available.
    // Disable `preferVisibleTab` whenever any overlay, secret mask, or region crop is active so
    // `Page.captureScreenshot` triggers BeginMainFrame paint/commit before capturing pixels.
    if (!hasWebContents(tab) && typeof tab.captureFast === 'function') {
      const hasOverlay = Boolean(shadowOverlayId || secretMaskOverlayId || annotateOverlayId || maskedCount > 0);
      const fast = await tab
        .captureFast({
          format: 'jpeg',
          quality: 70,
          clip,
          preferVisibleTab: Boolean(tab.active) && !hasOverlay && !clampedRegion,
        })
        .catch(() => null);
      const rawFast = typeof fast === 'string' ? fast : typeof fast?.data === 'string' ? fast.data : '';
      const fastData = rawFast.replace(/^data:image\/[^;]+;base64,/, '');
      if (fastData) {
        const jpeg = Buffer.from(fastData, 'base64');
        let filePath = '';
        if (directory) {
          await fs.mkdir(directory, { recursive: true });
          filePath = path.join(directory, `${tab.id}-${Date.now()}.jpg`);
          await fs.writeFile(filePath, jpeg);
        }
        const dims = jpegDimensions(jpeg) || {
          width: clampedRegion?.width ?? vw ?? tab.viewport?.width ?? 1280,
          height: clampedRegion?.height ?? vh ?? tab.viewport?.height ?? 800,
        };
        return {
          filePath,
          data: fastData,
          mimeType: 'image/jpeg',
          width: dims.width,
          height: dims.height,
          ...(vw && vh ? { viewportWidth: vw, viewportHeight: vh } : {}),
          ...(clampedRegion ? { region: clampedRegion } : {}),
          maskedSecret: maskedCount > 0,
        };
      }
    }

    // Pure CDP path (Chrome extension tabs, and fallback when capturePage/captureFast fails/stalls).
    const cdpTimeout = hasWebContents(tab) ? 5_000 : undefined;
    const baseShotParams = { format: 'jpeg', quality: 70, optimizeForSpeed: true, fromSurface: true };
    let shot = null;
    if (clip) {
      shot = await tab.cdp
        .send('Page.captureScreenshot', { ...baseShotParams, clip }, cdpTimeout)
        .catch(() => null);
    }
    if (!shot?.data && !clampedRegion) {
      shot = await tab.cdp.send('Page.captureScreenshot', baseShotParams, cdpTimeout);
    }
    const data = String(shot?.data ?? '');
    if (!data) throw new Error('The page has not painted yet; try again in a moment.');
    const jpeg = Buffer.from(data, 'base64');
    let filePath = '';
    if (directory) {
      await fs.mkdir(directory, { recursive: true });
      filePath = path.join(directory, `${tab.id}-${Date.now()}.jpg`);
      await fs.writeFile(filePath, jpeg);
    }
    const dims = jpegDimensions(jpeg) || {
      width: clampedRegion?.width ?? vw ?? tab.viewport?.width ?? 1280,
      height: clampedRegion?.height ?? vh ?? tab.viewport?.height ?? 800,
    };
    return {
      filePath,
      data,
      mimeType: 'image/jpeg',
      width: dims.width,
      height: dims.height,
      ...(vw && vh ? { viewportWidth: vw, viewportHeight: vh } : {}),
      ...(clampedRegion ? { region: clampedRegion } : {}),
      maskedSecret: maskedCount > 0,
    };
  } finally {
    if (shadowOverlayId) {
      const removed = await shadowRemoveOverlay(tab, shadowOverlayId);
      if (!removed) await removeOverlayById(tab, shadowOverlayId);
    }
    if (annotateOverlayId) {
      await removeOverlayById(tab, annotateOverlayId);
    }
    if (secretMaskOverlayId) {
      await removeOverlayById(tab, secretMaskOverlayId);
    }
  }
};

// ---- Navigation ------------------------------------------------------------------

// `auto` (the tools' default) returns at the load event, or this long after
// DOMContentLoaded if a slow image, ad or tracker is holding that event back.
export const NAV_LOAD_GRACE_MS = 2_000;

export const waitForNavigation = (wc, { waitUntil = 'load', timeoutMs = NAVIGATION_DEFAULT_TIMEOUT_MS } = {}) => {
  if (waitUntil === 'none') return { promise: Promise.resolve({ status: 'started' }), cancel: () => {} };
  let cleanup = () => {};
  const promise = new Promise((resolve) => {
    const doneEvent = waitUntil === 'domcontentloaded' ? 'dom-ready' : 'did-stop-loading';
    const onDone = () => finish({ status: 'loaded' });
    const onFail = (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // -3 (ERR_ABORTED) is a navigation replaced by another, e.g. a redirect.
      if (isMainFrame && errorCode !== -3) finish({ status: 'failed', errorCode, errorDescription, url: validatedURL });
    };
    const timer = setTimeout(() => finish({ status: 'timeout' }), timeoutMs);
    let graceTimer = null;
    const onDomReady = () => {
      clearTimeout(graceTimer);
      graceTimer = setTimeout(() => finish({ status: 'interactive' }), NAV_LOAD_GRACE_MS);
    };
    // Whatever the outgoing page reported does not count for the new one.
    const onCommit = () => clearTimeout(graceTimer);
    function finish(value) {
      cleanup();
      resolve(value);
    }
    cleanup = () => {
      clearTimeout(timer);
      clearTimeout(graceTimer);
      if (waitUntil === 'auto') {
        wc.removeListener('dom-ready', onDomReady);
        wc.removeListener('did-navigate', onCommit);
      }
      wc.removeListener(doneEvent, onDone);
      wc.removeListener('did-fail-load', onFail);
    };
    wc.on(doneEvent, onDone);
    if (waitUntil === 'auto') {
      wc.on('dom-ready', onDomReady);
      wc.on('did-navigate', onCommit);
    }
    wc.on('did-fail-load', onFail);
  });
  return { promise, cancel: () => cleanup() };
};

export const describeNavigation = (tab, result, timeoutMs) => {
  if (result.status === 'failed') {
    return { ok: false, text: `Could not load ${result.url || 'the page'} in tab ${tab.id}: ${result.errorDescription || 'error'} (${result.errorCode}).` };
  }
  if (result.status === 'timeout') {
    return { ok: true, text: `Tab ${tab.id} is still loading after ${Math.round(timeoutMs / 1000)} s: ${pageLine(tab)}. Take a browser_snapshot or browser_wait_for to continue.` };
  }
  if (result.status === 'started') return { ok: true, text: `Tab ${tab.id} started loading: ${pageLine(tab)}.` };
  if (result.status === 'interactive') {
    return { ok: true, text: `Tab ${tab.id} loaded ${pageLine(tab)} (some images or scripts are still loading).` };
  }
  return { ok: true, text: `Tab ${tab.id} loaded ${pageLine(tab)}.` };
};

export const navigationTimeout = (value) =>
  clampTimeout(value, NAVIGATION_DEFAULT_TIMEOUT_MS, NAVIGATION_MAX_TIMEOUT_MS);
