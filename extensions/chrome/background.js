// Durango Code Browser Bridge — Manifest V3 background service worker.
// Connects to Durango Code over Native Messaging, isolates agent tabs in a
// "Durango" tab group, attaches chrome.debugger lazily on demand, and relays
// CDP commands/events and Take Over / Let Agent Use controls.

const NATIVE_HOST_NAME = 'com.complexia.orion.chrome_bridge';
const KEEPALIVE_ALARM = 'durango-bridge-keepalive';
const STORAGE_KEY = 'durango_bridge_tab_state_v1';
const PROFILE_ID_KEY = 'durango_bridge_profile_id_v1';
const TAB_GROUP_TITLE = 'Durango';
const TAB_GROUP_COLOR = 'blue';

const TELEMETRY_MAX = 100;

const FORWARDED_CDP_EVENTS = new Set([
  'Page.frameRequestedNavigation',
  'Page.frameStartedLoading',
  'Page.frameStoppedLoading',
  'Page.frameNavigated',
  'Page.navigatedWithinDocument',
  'Page.loadEventFired',
  'Page.domContentEventFired',
  'Page.javascriptDialogOpening',
  'Page.javascriptDialogClosed',
  'Target.attachedToTarget',
  'Target.detachedFromTarget',
]);

// Mutating CDP methods guarded directly inside the extension by the current
// in-memory Take Over / Revoke state immediately prior to execution.
const MUTATING_CDP_METHODS = new Set([
  'Page.navigate',
  'Page.navigateToHistoryEntry',
  'Page.reload',
  'Page.handleJavaScriptDialog',
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'DOM.setFileInputFiles',
]);

function isMutatingCdpMethod(method) {
  const m = String(method || '');
  return (
    m.startsWith('Input.') ||
    m.startsWith('Emulation.') ||
    MUTATING_CDP_METHODS.has(m)
  );
}

// State persisted in chrome.storage.session so MV3 service worker restarts
// preserve which tabs belong to Durango agents or were shared by the user.
// tabId (number) -> { agentOwned, sharedByUser, controller, ownerKey?, threadId?, agentId?, projectPath?, openerTabId? }
const trackedTabs = new Map();
const attachedTabs = new Set();
// Per-tab console & network telemetry ring buffers (kept in-worker to avoid
// flooding Native Messaging on chatty pages).
// tabId (number) -> { console: [], network: [], networkById: Map<string, object> }
const tabTelemetry = new Map();

function formatRemoteArg(arg) {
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
}

function getOrCreateTelemetry(tabId) {
  let store = tabTelemetry.get(tabId);
  if (!store) {
    store = { console: [], network: [], networkById: new Map() };
    tabTelemetry.set(tabId, store);
  }
  return store;
}

function recordConsole(tabId, params = {}) {
  const store = getOrCreateTelemetry(tabId);
  const args = Array.isArray(params.args) ? params.args : [];
  const text = args.map(formatRemoteArg).join(' ').slice(0, 2000);
  const frame = params.stackTrace?.callFrames?.[0];
  store.console.push({
    ts: Date.now(),
    level: String(params.type || 'log'),
    text,
    url: typeof frame?.url === 'string' ? frame.url : '',
    line: typeof frame?.lineNumber === 'number' ? frame.lineNumber + 1 : null,
  });
  if (store.console.length > TELEMETRY_MAX) {
    store.console = store.console.slice(store.console.length - TELEMETRY_MAX);
  }
}

function recordNetworkRequest(tabId, params = {}) {
  const requestId = String(params.requestId ?? '');
  if (!requestId) return;
  const store = getOrCreateTelemetry(tabId);
  const entry = {
    requestId,
    ts: Date.now(),
    method: String(params.request?.method || 'GET'),
    url: String(params.request?.url || ''),
    type: String(params.type || ''),
    status: null,
    statusText: '',
    mimeType: '',
    ok: null,
    failed: false,
    errorText: '',
  };
  const existing = store.networkById.get(requestId);
  if (existing) {
    Object.assign(existing, entry);
    return;
  }
  store.network.push(entry);
  store.networkById.set(requestId, entry);
  while (store.network.length > TELEMETRY_MAX) {
    const dropped = store.network.shift();
    if (dropped) store.networkById.delete(dropped.requestId);
  }
}

function recordNetworkResponse(tabId, params = {}) {
  const requestId = String(params.requestId ?? '');
  const response = params.response || {};
  const store = getOrCreateTelemetry(tabId);
  let entry = store.networkById.get(requestId);
  if (!entry) {
    entry = {
      requestId,
      ts: Date.now(),
      method: 'GET',
      url: String(response.url || ''),
      type: String(params.type || ''),
      status: null,
      statusText: '',
      mimeType: '',
      ok: null,
      failed: false,
      errorText: '',
    };
    store.network.push(entry);
    if (requestId) store.networkById.set(requestId, entry);
    while (store.network.length > TELEMETRY_MAX) {
      const dropped = store.network.shift();
      if (dropped) store.networkById.delete(dropped.requestId);
    }
  }
  const status = typeof response.status === 'number' ? response.status : null;
  entry.status = status;
  entry.statusText = String(response.statusText || '');
  entry.mimeType = String(response.mimeType || '');
  if (status !== null) {
    entry.ok = status < 400;
    entry.failed = status >= 400;
  }
}

function recordNetworkFailed(tabId, params = {}) {
  const requestId = String(params.requestId ?? '');
  const store = tabTelemetry.get(tabId);
  if (!store) return;
  const entry = store.networkById.get(requestId);
  if (!entry) return;
  entry.failed = true;
  entry.ok = false;
  entry.errorText = String(params.errorText || (params.canceled ? 'canceled' : 'failed'));
}

// Tracks in-flight agent open_tab calls so premature chrome.tabs.onCreated /
// onUpdated events cannot register the tab as a user tab before open_tab tags it.
let pendingAgentOpens = 0;
const deferredCreatedTabs = new Map(); // tabId -> chrome.tabs.Tab

let profileId = null;
let port = null;
let connected = false; // Only true after Durango Code sends authenticated hello_ack.
let reconnectTimer = null;
let reconnectDelayMs = 1000;
const RECONNECT_INITIAL_MS = 1000;
const RECONNECT_MAX_MS = 30000;

const storageArea = () => chrome.storage.session || chrome.storage.local;

async function ensureProfileId() {
  if (profileId) return profileId;
  try {
    const data = await chrome.storage.local.get(PROFILE_ID_KEY);
    if (typeof data?.[PROFILE_ID_KEY] === 'string' && data[PROFILE_ID_KEY].trim()) {
      profileId = data[PROFILE_ID_KEY].trim();
      return profileId;
    }
  } catch {}
  const generated =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `prof-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  profileId = generated;
  try {
    await chrome.storage.local.set({ [PROFILE_ID_KEY]: profileId });
  } catch {}
  return profileId;
}

async function loadState() {
  await ensureProfileId();
  try {
    const data = await storageArea().get(STORAGE_KEY);
    const saved = data && data[STORAGE_KEY];
    if (saved && typeof saved === 'object') {
      trackedTabs.clear();
      for (const [key, value] of Object.entries(saved)) {
        const tabId = Number(key);
        if (Number.isInteger(tabId) && value && typeof value === 'object') {
          trackedTabs.set(tabId, {
            agentOwned: value.agentOwned === true,
            sharedByUser: value.sharedByUser === true,
            controller: value.controller === 'agent' ? 'agent' : 'user',
            ...(typeof value.ownerKey === 'string' ? { ownerKey: value.ownerKey } : {}),
            ...(typeof value.threadId === 'string' ? { threadId: value.threadId } : {}),
            ...(typeof value.agentId === 'string' ? { agentId: value.agentId } : {}),
            ...(typeof value.projectPath === 'string' ? { projectPath: value.projectPath } : {}),
            ...(typeof value.openerTabId === 'number' ? { openerTabId: value.openerTabId } : {}),
          });
        }
      }
    }
  } catch {
    // Storage unavailable; keep in-memory map.
  }
  // Prune any tabIds that no longer exist.
  try {
    const open = await chrome.tabs.query({});
    const openIds = new Set(open.map((t) => t.id));
    let changed = false;
    for (const tabId of [...trackedTabs.keys()]) {
      if (!openIds.has(tabId)) {
        trackedTabs.delete(tabId);
        changed = true;
      }
    }
    if (changed) await saveState();
  } catch {}
  updateBadge();
}

async function saveState() {
  const serialized = {};
  for (const [tabId, meta] of trackedTabs.entries()) {
    serialized[String(tabId)] = meta;
  }
  try {
    await storageArea().set({ [STORAGE_KEY]: serialized });
  } catch {}
  updateBadge();
}

function updateBadge() {
  let activeCount = 0;
  for (const meta of trackedTabs.values()) {
    if (meta.agentOwned || meta.sharedByUser) activeCount += 1;
  }
  try {
    if (activeCount > 0) {
      chrome.action.setBadgeText({ text: String(activeCount) });
      chrome.action.setBadgeBackgroundColor({ color: connected ? '#3b82f6' : '#64748b' });
    } else {
      chrome.action.setBadgeText({ text: '' });
    }
  } catch {}
}

function serializeTab(tab) {
  const meta = trackedTabs.get(tab.id);
  const agentOwned = meta?.agentOwned === true;
  const sharedByUser = meta?.sharedByUser === true;
  const controller = meta ? meta.controller : 'user';
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    url: tab.url || tab.pendingUrl || 'about:blank',
    title: tab.title || '',
    active: tab.active === true,
    loading: tab.status === 'loading',
    agentOwned,
    controller,
    sharedByUser,
    ...(meta?.ownerKey ? { ownerKey: meta.ownerKey } : {}),
    ...(meta?.threadId ? { threadId: meta.threadId } : {}),
    ...(meta?.agentId ? { agentId: meta.agentId } : {}),
    ...(meta?.projectPath ? { projectPath: meta.projectPath } : {}),
    ...(typeof meta?.openerTabId === 'number' ? { openerTabId: meta.openerTabId } : {}),
  };
}

function postRaw(message) {
  if (!port) return false;
  try {
    port.postMessage(message);
    return true;
  } catch {
    handleDisconnect();
    return false;
  }
}

function postNative(message) {
  if (!port || !connected) return false;
  return postRaw(message);
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(RECONNECT_MAX_MS, reconnectDelayMs * 2);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectNative();
  }, delay);
}

function detachAllDebuggers() {
  for (const tabId of [...attachedTabs]) {
    void detachDebugger(tabId);
  }
}

function handleDisconnect({ resetBackoff = false } = {}) {
  const wasConnected = connected;
  connected = false;
  const oldPort = port;
  port = null;
  if (oldPort) {
    try {
      oldPort.disconnect();
    } catch {}
  }
  detachAllDebuggers();
  updateBadge();
  // Only reset backoff when a previously acknowledged connection drops.
  // Failed attempts (Durango Code closed / rejected) keep doubling up to 30s.
  if (wasConnected || resetBackoff) {
    reconnectDelayMs = RECONNECT_INITIAL_MS;
  }
  scheduleReconnect();
}

async function sendHello(targetPort) {
  try {
    const id = await ensureProfileId();
    const tabs = await chrome.tabs.query({});
    if (port !== targetPort) return;
    postRaw({
      event: 'hello',
      version: chrome.runtime.getManifest().version,
      extensionId: chrome.runtime.id,
      profileId: id,
      tabs: tabs.map(serializeTab),
    });
  } catch {}
}

function connectNative() {
  if (port) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    const nextPort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    port = nextPort;
    // Do NOT mark connected or reset reconnectDelayMs here — wait until
    // Durango Code acknowledges with an authenticated `hello_ack`.
    updateBadge();

    nextPort.onMessage.addListener((message) => {
      void handleNativeMessage(message, nextPort);
    });
    nextPort.onDisconnect.addListener(() => {
      // Access lastError so Chrome does not log an unchecked runtime.lastError.
      void chrome.runtime.lastError;
      if (port === nextPort) handleDisconnect();
    });

    void sendHello(nextPort);
  } catch {
    handleDisconnect();
  }
}

// ---- Tab group management --------------------------------------------------

async function addToDurangoGroup(tab) {
  if (!chrome.tabGroups || typeof chrome.tabs.group !== 'function') return;
  try {
    const existing = await chrome.tabGroups.query({
      windowId: tab.windowId,
      title: TAB_GROUP_TITLE,
    });
    if (existing && existing.length > 0) {
      await chrome.tabs.group({ groupId: existing[0].id, tabIds: [tab.id] });
      return;
    }
    const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
    await chrome.tabGroups.update(groupId, {
      title: TAB_GROUP_TITLE,
      color: TAB_GROUP_COLOR,
    });
  } catch {
    // Tab groups may be unsupported in some Chromium forks or window types.
  }
}

// ---- Debugger management ---------------------------------------------------

async function ensureDebuggerAttached(tabId) {
  if (attachedTabs.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    attachedTabs.add(tabId);
  } catch (error) {
    const msg = String(error?.message || error || '');
    if (/already attached/i.test(msg)) {
      attachedTabs.add(tabId);
      return;
    }
    throw new Error(`Could not attach debugger to Chrome tab ${tabId}: ${msg}`);
  }
}

async function detachDebugger(tabId) {
  if (!attachedTabs.has(tabId)) return;
  attachedTabs.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
}

// ---- In-memory Take Over / Revoke grant enforcement ------------------------

function assertMutatingGrant(tabId, actionName = 'action') {
  const meta = trackedTabs.get(tabId);
  if (!meta || (!meta.agentOwned && !meta.sharedByUser)) {
    throw new Error(
      `Tab ${tabId} belongs to the user in Chrome. Ask them to click "Let agent use this tab" in the Durango Chrome extension popup to allow ${actionName}.`
    );
  }
  if (meta.controller === 'user') {
    throw new Error(`The user is controlling tab ${tabId}; ${actionName} refused.`);
  }
}

function clearFocusEmulationBestEffort(tabId) {
  if (!attachedTabs.has(tabId)) return;
  try {
    Promise.resolve(
      chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: false })
    ).catch(() => {});
  } catch {}
}

function applyControllerChangeSync(tabId, controller) {
  const existing = trackedTabs.get(tabId);
  if (!existing || (!existing.agentOwned && !existing.sharedByUser)) {
    throw new Error(`Tab ${tabId} is not an agent or shared tab.`);
  }
  const next = controller === 'user' ? 'user' : 'agent';
  existing.controller = next;
  if (next === 'user') clearFocusEmulationBestEffort(tabId);
  // Notify Electron synchronously BEFORE awaiting storage so in-flight RPCs
  // see the Take Over immediately on both sides.
  postNative({ event: 'tab_controller_changed', tabId, controller: next });
  updateBadge();
  return next;
}

function applyShareChangeSync(tabId, shared) {
  const existing = trackedTabs.get(tabId);
  if (existing?.agentOwned) {
    const controller = shared ? 'agent' : 'user';
    existing.controller = controller;
    if (controller === 'user') clearFocusEmulationBestEffort(tabId);
    postNative({ event: 'tab_controller_changed', tabId, controller });
    updateBadge();
    return { tabId, sharedByUser: false, controller, shouldDetach: false };
  }
  const controller = shared ? 'agent' : 'user';
  if (shared) {
    trackedTabs.set(tabId, { agentOwned: false, sharedByUser: true, controller: 'agent' });
  } else {
    trackedTabs.delete(tabId);
    clearFocusEmulationBestEffort(tabId);
  }
  postNative({
    event: 'tab_shared_changed',
    tabId,
    sharedByUser: shared,
    controller,
  });
  updateBadge();
  return { tabId, sharedByUser: shared, controller, shouldDetach: !shared };
}

// ---- RPC handlers ----------------------------------------------------------

async function handleRpc(method, params = {}, { fromPopup = false } = {}) {
  switch (method) {
    case 'ping':
      return { ok: true, version: chrome.runtime.getManifest().version, extensionId: chrome.runtime.id, profileId };

    case 'list_tabs': {
      const tabs = await chrome.tabs.query({});
      return { tabs: tabs.map(serializeTab) };
    }

    case 'open_tab': {
      const url = typeof params.url === 'string' && params.url.trim() ? params.url.trim() : 'about:blank';
      const active = params.active === true;
      pendingAgentOpens += 1;
      let createdTabId = null;
      try {
        const tab = await chrome.tabs.create({ url, active });
        createdTabId = tab.id;
        deferredCreatedTabs.delete(tab.id);
        trackedTabs.set(tab.id, {
          agentOwned: true,
          sharedByUser: false,
          controller: 'agent',
          ...(typeof params.ownerKey === 'string' && params.ownerKey ? { ownerKey: params.ownerKey } : {}),
          ...(typeof params.threadId === 'string' && params.threadId ? { threadId: params.threadId } : {}),
          ...(typeof params.agentId === 'string' && params.agentId ? { agentId: params.agentId } : {}),
          ...(typeof params.projectPath === 'string' && params.projectPath ? { projectPath: params.projectPath } : {}),
        });
        await addToDurangoGroup(tab);
        await saveState();
        const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
        return { tab: serializeTab(fresh) };
      } finally {
        pendingAgentOpens = Math.max(0, pendingAgentOpens - 1);
        if (pendingAgentOpens === 0 && deferredCreatedTabs.size > 0) {
          for (const [id, deferredTab] of [...deferredCreatedTabs.entries()]) {
            deferredCreatedTabs.delete(id);
            if (id !== createdTabId) {
              postNative({
                event: 'tab_updated',
                tabId: deferredTab.id,
                changeInfo: { status: deferredTab.status || 'loading' },
                tab: serializeTab(deferredTab),
              });
            }
          }
        }
      }
    }

    case 'close_tab': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('close_tab requires a numeric tabId.');
      const meta = trackedTabs.get(tabId);
      // Reserve close strictly for agent-opened tabs; refuse closing user tabs
      // even when shared (suggest Revoke in the popup instead).
      if (!meta || !meta.agentOwned) {
        throw new Error(
          `Refusing to close user Chrome tab ${tabId}. Only agent-opened tabs can be closed; use Revoke in the Durango extension popup instead.`
        );
      }
      if (!fromPopup && meta.controller === 'user') {
        throw new Error(`The user is controlling tab ${tabId}; close refused.`);
      }
      await detachDebugger(tabId);
      // Await chrome.tabs.remove and propagate errors before removing state.
      await chrome.tabs.remove(tabId);
      trackedTabs.delete(tabId);
      tabTelemetry.delete(tabId);
      await saveState();
      return { closed: true, tabId };
    }

    case 'activate_tab': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('activate_tab requires a numeric tabId.');
      assertMutatingGrant(tabId, 'activate_tab');
      const current = await chrome.tabs.get(tabId);
      if (!current?.active) {
        await chrome.tabs.update(tabId, { active: true });
      }
      return { tabId, active: true };
    }

    case 'get_telemetry': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('get_telemetry requires a numeric tabId.');
      const kind = params.kind === 'network' ? 'network' : params.kind === 'console' ? 'console' : null;
      if (!kind) throw new Error('get_telemetry requires kind ("console" or "network").');
      const clear = params.clear === true;
      if (clear) assertMutatingGrant(tabId, 'clear telemetry');
      const store = tabTelemetry.get(tabId);
      if (!store) return { entries: [] };
      if (kind === 'console') {
        const normalized =
          typeof params.level === 'string' && params.level.trim()
            ? params.level.trim().toLowerCase()
            : null;
        const entries = normalized
          ? store.console.filter((entry) => entry.level.toLowerCase() === normalized)
          : [...store.console];
        if (clear) store.console = [];
        return { entries };
      }
      const failedOnly = params.failedOnly === true;
      const entries = failedOnly
        ? store.network.filter((entry) => entry.failed === true)
        : [...store.network];
      if (clear) {
        store.network = [];
        store.networkById.clear();
      }
      return { entries };
    }

    case 'navigate_tab': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('navigate_tab requires a numeric tabId.');
      assertMutatingGrant(tabId, 'navigation');
      if (params.action === 'back') {
        await chrome.tabs.goBack(tabId);
      } else if (params.action === 'forward') {
        await chrome.tabs.goForward(tabId);
      } else if (params.action === 'reload') {
        await chrome.tabs.reload(tabId);
      } else if (typeof params.url === 'string' && params.url.trim()) {
        await chrome.tabs.update(tabId, { url: params.url.trim() });
      } else {
        throw new Error('navigate_tab requires url or action (back, forward, reload).');
      }
      const fresh = await chrome.tabs.get(tabId).catch(() => null);
      return { tab: fresh ? serializeTab(fresh) : { tabId } };
    }

    case 'cdp_attach': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('cdp_attach requires a numeric tabId.');
      await ensureDebuggerAttached(tabId);
      return { attached: true, tabId };
    }

    case 'cdp_detach': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('cdp_detach requires a numeric tabId.');
      await detachDebugger(tabId);
      return { detached: true, tabId };
    }

    case 'cdp_send': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('cdp_send requires a numeric tabId.');
      const cdpMethod = String(params.method || '');
      if (!cdpMethod) throw new Error('cdp_send requires a CDP method.');
      const mutating = isMutatingCdpMethod(cdpMethod);
      if (mutating) assertMutatingGrant(tabId, cdpMethod);
      await ensureDebuggerAttached(tabId);
      // Re-check synchronously right before executing in case Take Over / Revoke
      // happened while chrome.debugger.attach was awaiting.
      if (mutating) assertMutatingGrant(tabId, cdpMethod);
      const target =
        typeof params.sessionId === 'string' && params.sessionId
          ? { tabId, sessionId: params.sessionId }
          : { tabId };
      const result = await chrome.debugger.sendCommand(target, cdpMethod, params.params || {});
      return result ?? {};
    }

    case 'capture_tab': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('capture_tab requires a numeric tabId.');
      await ensureDebuggerAttached(tabId);
      const format = params.format === 'png' ? 'png' : 'jpeg';
      const quality = format === 'jpeg' ? Math.max(10, Math.min(100, Number(params.quality) || 70)) : undefined;
      const result = await chrome.debugger.sendCommand(
        { tabId },
        'Page.captureScreenshot',
        quality !== undefined ? { format, quality } : { format }
      );
      return {
        data: result?.data || '',
        mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
      };
    }

    case 'set_controller': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('set_controller requires a numeric tabId.');
      const controller = applyControllerChangeSync(tabId, params.controller);
      await saveState();
      return { tabId, controller };
    }

    case 'share_tab': {
      const tabId = Number(params.tabId);
      const shared = params.shared !== false;
      if (!Number.isInteger(tabId)) throw new Error('share_tab requires a numeric tabId.');
      const applied = applyShareChangeSync(tabId, shared);
      if (applied.shouldDetach) await detachDebugger(tabId);
      await saveState();
      return { tabId, sharedByUser: applied.sharedByUser, controller: applied.controller };
    }

    default:
      throw new Error(`Unknown method: ${method}`);
  }
}

async function handleNativeMessage(message, sourcePort) {
  if (!message || typeof message !== 'object') return;
  if (port !== sourcePort) return;

  if (message.event === 'hello_ack') {
    if (message.ok === true) {
      connected = true;
      reconnectDelayMs = RECONNECT_INITIAL_MS;
      updateBadge();
    } else {
      // Rejected (e.g. another Chrome profile is already active or auth failed):
      // disconnect cleanly and let exponential backoff continue.
      handleDisconnect({ resetBackoff: false });
    }
    return;
  }

  if (message.event === 'auth_error') {
    handleDisconnect({ resetBackoff: false });
    return;
  }

  const { id, method, params } = message;
  if (typeof method !== 'string') return;
  try {
    const result = await handleRpc(method, params);
    if (id !== undefined) postRaw({ id, ok: true, result });
  } catch (error) {
    if (id !== undefined) {
      postRaw({ id, ok: false, error: error?.message || String(error) });
    }
  }
}

// ---- Chrome listeners ------------------------------------------------------

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (typeof source?.tabId !== 'number') return;
  if (method === 'Runtime.consoleAPICalled') {
    recordConsole(source.tabId, params || {});
    return;
  }
  if (method === 'Network.requestWillBeSent') {
    recordNetworkRequest(source.tabId, params || {});
    return;
  }
  if (method === 'Network.responseReceived') {
    recordNetworkResponse(source.tabId, params || {});
    return;
  }
  if (method === 'Network.loadingFailed') {
    recordNetworkFailed(source.tabId, params || {});
    return;
  }
  if (!FORWARDED_CDP_EVENTS.has(method)) return;
  postNative({
    event: 'cdp_event',
    tabId: source.tabId,
    sessionId: source.sessionId || null,
    method,
    params: params || {},
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (typeof source?.tabId !== 'number') return;
  const tabId = source.tabId;
  attachedTabs.delete(tabId);
  const reasonStr = String(reason || '');
  // If the user dismissed Chrome's debugging infobar ("Cancel"), treat it as
  // an explicit Take Over so the next agent action fails cleanly instead of
  // silently reattaching the debugger.
  if (reasonStr === 'canceled_by_user') {
    const meta = trackedTabs.get(tabId);
    if (meta && (meta.agentOwned || meta.sharedByUser) && meta.controller !== 'user') {
      meta.controller = 'user';
      postNative({ event: 'tab_controller_changed', tabId, controller: 'user' });
      void saveState();
    }
  }
  postNative({
    event: 'cdp_detached',
    tabId,
    reason: reasonStr,
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  deferredCreatedTabs.delete(tabId);
  tabTelemetry.delete(tabId);
  const existed = trackedTabs.delete(tabId);
  if (existed) void saveState();
  postNative({ event: 'tab_removed', tabId });
});

chrome.tabs.onActivated?.addListener?.((activeInfo) => {
  if (!activeInfo || typeof activeInfo.tabId !== 'number') return;
  postNative({
    event: 'tab_activated',
    tabId: activeInfo.tabId,
    windowId: activeInfo.windowId,
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && !changeInfo.title && !changeInfo.status) return;
  if (deferredCreatedTabs.has(tabId)) {
    deferredCreatedTabs.set(tabId, tab);
    return;
  }
  postNative({
    event: 'tab_updated',
    tabId,
    changeInfo,
    tab: serializeTab(tab),
  });
});

chrome.tabs.onCreated.addListener((tab) => {
  // Agent-opened popups (window.open / target=_blank from an agent-controlled
  // tab) inherit agent ownership, metadata, and the "Durango" tab group.
  if (typeof tab.openerTabId === 'number') {
    const opener = trackedTabs.get(tab.openerTabId);
    if (opener && opener.agentOwned && opener.controller === 'agent') {
      trackedTabs.set(tab.id, {
        agentOwned: true,
        sharedByUser: false,
        controller: 'agent',
        ...(opener.ownerKey ? { ownerKey: opener.ownerKey } : {}),
        ...(opener.threadId ? { threadId: opener.threadId } : {}),
        ...(opener.agentId ? { agentId: opener.agentId } : {}),
        ...(opener.projectPath ? { projectPath: opener.projectPath } : {}),
        openerTabId: tab.openerTabId,
      });
      void addToDurangoGroup(tab);
      void saveState();
      postNative({
        event: 'tab_updated',
        tabId: tab.id,
        changeInfo: { status: tab.status || 'loading' },
        tab: serializeTab(tab),
      });
      return;
    }
  }

  // Suppress premature user onCreated emission while open_tab is awaiting
  // chrome.tabs.create so the tab cannot race in as a user tab.
  if (pendingAgentOpens > 0) {
    deferredCreatedTabs.set(tab.id, tab);
    return;
  }

  postNative({
    event: 'tab_updated',
    tabId: tab.id,
    changeInfo: { status: tab.status || 'loading' },
    tab: serializeTab(tab),
  });
});

// ---- Popup messaging -------------------------------------------------------

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  void (async () => {
    try {
      switch (message?.type) {
        case 'popup_get_state': {
          const all = await chrome.tabs.query({});
          const serialized = all.map(serializeTab);
          const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
          const activeTab = activeTabs[0] ? serializeTab(activeTabs[0]) : null;
          const agentTabs = serialized.filter((t) => t.agentOwned || t.sharedByUser);
          sendResponse({ ok: true, connected, activeTab, agentTabs });
          return;
        }
        case 'popup_set_controller': {
          const res = await handleRpc('set_controller', {
            tabId: message.tabId,
            controller: message.controller,
          }, { fromPopup: true });
          sendResponse({ ok: true, ...res });
          return;
        }
        case 'popup_share_tab': {
          const res = await handleRpc('share_tab', {
            tabId: message.tabId,
            shared: message.shared,
          }, { fromPopup: true });
          sendResponse({ ok: true, ...res });
          return;
        }
        case 'popup_close_tab': {
          const res = await handleRpc('close_tab', { tabId: message.tabId }, { fromPopup: true });
          sendResponse({ ok: true, ...res });
          return;
        }
        case 'popup_focus_tab': {
          const tab = await chrome.tabs.update(message.tabId, { active: true });
          if (tab?.windowId !== undefined) {
            await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
          }
          sendResponse({ ok: true });
          return;
        }
        case 'popup_reconnect': {
          reconnectDelayMs = RECONNECT_INITIAL_MS;
          if (!port) connectNative();
          sendResponse({ ok: true, connected });
          return;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown message' });
      }
    } catch (error) {
      sendResponse({ ok: false, error: error?.message || String(error) });
    }
  })();
  return true;
});

// ---- Keepalive & startup ---------------------------------------------------

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  if (!connected) {
    if (!port && !reconnectTimer) connectNative();
  } else {
    postNative({ event: 'keepalive', ts: Date.now() });
  }
});

async function init() {
  await loadState();
  try {
    await chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  } catch {}
  connectNative();
}

chrome.runtime.onInstalled.addListener(() => {
  void init();
});

chrome.runtime.onStartup.addListener(() => {
  void init();
});

void init();
