// Durango Code Browser Bridge — Manifest V3 background service worker.
// Connects to Durango Code over Native Messaging, isolates agent tabs in a
// "Durango" tab group, attaches chrome.debugger lazily on demand, and relays
// CDP commands/events and Take Over / Let Agent Use controls.

const NATIVE_HOST_NAME = 'com.complexia.orion.chrome_bridge';
const KEEPALIVE_ALARM = 'durango-bridge-keepalive';
const STORAGE_KEY = 'durango_bridge_tab_state_v1';
const TAB_GROUP_TITLE = 'Durango';
const TAB_GROUP_COLOR = 'blue';

const FORWARDED_CDP_EVENTS = new Set([
  'Page.frameNavigated',
  'Page.navigatedWithinDocument',
  'Page.loadEventFired',
  'Page.domContentEventFired',
  'Page.javascriptDialogOpening',
  'Page.javascriptDialogClosed',
  'Runtime.consoleAPICalled',
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFailed',
  'Target.attachedToTarget',
  'Target.detachedFromTarget',
]);

// State persisted in chrome.storage.session so MV3 service worker restarts
// preserve which tabs belong to Durango agents or were shared by the user.
// tabId (number) -> { agentOwned: boolean, sharedByUser: boolean, controller: 'agent' | 'user' }
const trackedTabs = new Map();
const attachedTabs = new Set();

let port = null;
let connected = false;
let reconnectTimer = null;
let reconnectDelayMs = 1000;
const RECONNECT_MAX_MS = 30000;

const storageArea = () => chrome.storage.session || chrome.storage.local;

async function loadState() {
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
  };
}

function postNative(message) {
  if (!port || !connected) return false;
  try {
    port.postMessage(message);
    return true;
  } catch {
    handleDisconnect();
    return false;
  }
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

function handleDisconnect() {
  const wasConnected = connected;
  connected = false;
  port = null;
  updateBadge();
  if (wasConnected) {
    reconnectDelayMs = 1000;
  }
  scheduleReconnect();
}

async function sendHello() {
  try {
    const tabs = await chrome.tabs.query({});
    postNative({
      event: 'hello',
      version: chrome.runtime.getManifest().version,
      extensionId: chrome.runtime.id,
      tabs: tabs.map(serializeTab),
    });
  } catch {}
}

function connectNative() {
  if (port && connected) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    const nextPort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    port = nextPort;
    connected = true;
    reconnectDelayMs = 1000;
    updateBadge();

    nextPort.onMessage.addListener((message) => {
      void handleNativeMessage(message);
    });
    nextPort.onDisconnect.addListener(() => {
      // Access lastError so Chrome does not log an unchecked runtime.lastError.
      void chrome.runtime.lastError;
      if (port === nextPort) handleDisconnect();
    });

    void sendHello();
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

// ---- RPC handlers ----------------------------------------------------------

async function handleRpc(method, params = {}) {
  switch (method) {
    case 'ping':
      return { ok: true, version: chrome.runtime.getManifest().version, extensionId: chrome.runtime.id };

    case 'list_tabs': {
      const tabs = await chrome.tabs.query({});
      return { tabs: tabs.map(serializeTab) };
    }

    case 'open_tab': {
      const url = typeof params.url === 'string' && params.url.trim() ? params.url.trim() : 'about:blank';
      const active = params.active === true;
      const tab = await chrome.tabs.create({ url, active });
      trackedTabs.set(tab.id, { agentOwned: true, sharedByUser: false, controller: 'agent' });
      await addToDurangoGroup(tab);
      await saveState();
      const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
      return { tab: serializeTab(fresh) };
    }

    case 'close_tab': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('close_tab requires a numeric tabId.');
      const meta = trackedTabs.get(tabId);
      if (!meta || (!meta.agentOwned && !meta.sharedByUser)) {
        throw new Error(`Refusing to close user Chrome tab ${tabId}. Only Durango-opened or user-shared tabs can be closed.`);
      }
      await detachDebugger(tabId);
      trackedTabs.delete(tabId);
      await saveState();
      await chrome.tabs.remove(tabId).catch(() => {});
      return { closed: true, tabId };
    }

    case 'navigate_tab': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('navigate_tab requires a numeric tabId.');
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
      await ensureDebuggerAttached(tabId);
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
      const controller = params.controller === 'user' ? 'user' : 'agent';
      if (!Number.isInteger(tabId)) throw new Error('set_controller requires a numeric tabId.');
      const existing = trackedTabs.get(tabId);
      if (!existing || (!existing.agentOwned && !existing.sharedByUser)) {
        throw new Error(`Tab ${tabId} is not an agent or shared tab.`);
      }
      existing.controller = controller;
      await saveState();
      postNative({ event: 'tab_controller_changed', tabId, controller });
      return { tabId, controller };
    }

    case 'share_tab': {
      const tabId = Number(params.tabId);
      const shared = params.shared !== false;
      if (!Number.isInteger(tabId)) throw new Error('share_tab requires a numeric tabId.');
      const existing = trackedTabs.get(tabId);
      if (existing?.agentOwned) {
        existing.controller = shared ? 'agent' : 'user';
        await saveState();
        postNative({ event: 'tab_controller_changed', tabId, controller: existing.controller });
        return { tabId, sharedByUser: false, controller: existing.controller };
      }
      if (shared) {
        trackedTabs.set(tabId, { agentOwned: false, sharedByUser: true, controller: 'agent' });
      } else {
        trackedTabs.delete(tabId);
        await detachDebugger(tabId);
      }
      await saveState();
      postNative({
        event: 'tab_shared_changed',
        tabId,
        sharedByUser: shared,
        controller: shared ? 'agent' : 'user',
      });
      return { tabId, sharedByUser: shared, controller: shared ? 'agent' : 'user' };
    }

    default:
      throw new Error(`Unknown method: ${method}`);
  }
}

async function handleNativeMessage(message) {
  if (!message || typeof message !== 'object') return;
  const { id, method, params } = message;
  if (typeof method !== 'string') return;
  try {
    const result = await handleRpc(method, params);
    if (id !== undefined) postNative({ id, ok: true, result });
  } catch (error) {
    if (id !== undefined) {
      postNative({ id, ok: false, error: error?.message || String(error) });
    }
  }
}

// ---- Chrome listeners ------------------------------------------------------

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!FORWARDED_CDP_EVENTS.has(method)) return;
  if (typeof source?.tabId !== 'number') return;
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
  attachedTabs.delete(source.tabId);
  postNative({
    event: 'cdp_detached',
    tabId: source.tabId,
    reason: String(reason || ''),
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  const existed = trackedTabs.delete(tabId);
  if (existed) void saveState();
  postNative({ event: 'tab_removed', tabId });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && !changeInfo.title && !changeInfo.status) return;
  postNative({
    event: 'tab_updated',
    tabId,
    changeInfo,
    tab: serializeTab(tab),
  });
});

chrome.tabs.onCreated.addListener((tab) => {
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
          });
          sendResponse({ ok: true, ...res });
          return;
        }
        case 'popup_share_tab': {
          const res = await handleRpc('share_tab', {
            tabId: message.tabId,
            shared: message.shared,
          });
          sendResponse({ ok: true, ...res });
          return;
        }
        case 'popup_close_tab': {
          const res = await handleRpc('close_tab', { tabId: message.tabId });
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
          reconnectDelayMs = 1000;
          connectNative();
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
    connectNative();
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
