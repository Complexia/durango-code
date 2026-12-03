// Main-process bridge to the open-source Durango Chrome Extension
// (extensions/chrome/) over Native Messaging -> local socket (src/chrome-native-host.cjs).
// Pure Node (no Electron imports) so unit tests run directly under Node.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_TAB_IDLE_CLOSE_MS,
  USER_OWNER,
  checkBrowserUrl,
  checkTabAccess,
  checkTabLimits,
  createRefState,
  invalidateRefs,
  normalizeBrowserUrl,
  ownerKeyFor,
  sameThreadFamily,
} from './policy.js';
import {
  createTabTelemetry,
  describeNavigation,
  navigationTimeout,
  settlePendingPress,
} from './actions.js';

export const NATIVE_HOST_NAME = 'com.complexia.orion.chrome_bridge';
// Deterministic extension ID derived from the RSA-2048 public key in
// code/extensions/chrome/manifest.json.
export const DURANGO_CHROME_EXTENSION_ID = 'eniemklcapmpgpcfhakjkaphfnbhamol';

const UNIX_SOCKET_MAX_PATH_BYTES = 100;
const RPC_DEFAULT_TIMEOUT_MS = 15_000;
const CDP_DOMAINS = ['Page.enable', 'DOM.enable', 'Accessibility.enable', 'Runtime.enable', 'Network.enable'];
const CDP_ENABLE_TIMEOUT_MS = 3_000;
const MAX_IDLE_CLOSED_TAB_IDS = 500;

/**
 * Derives Chrome's 32-character extension ID from the base64-encoded DER SPKI
 * public key stored in manifest.json's `key` field.
 */
export const extensionIdFromPublicKey = (base64Key) => {
  const der = Buffer.from(String(base64Key ?? '').trim(), 'base64');
  const hash = crypto.createHash('sha256').update(der).digest();
  let id = '';
  for (let i = 0; i < 16; i += 1) {
    id += String.fromCharCode(97 + ((hash[i] >> 4) & 0xf));
    id += String.fromCharCode(97 + (hash[i] & 0xf));
  }
  return id;
};

/**
 * Resolves the local IPC socket / named pipe path for the Chrome Native
 * Messaging host. Respects macOS's 104-byte sun_path limit.
 */
export const resolveChromeBridgeSocketPath = ({
  userDataDir,
  tmpDir = os.tmpdir(),
  platform = process.platform,
} = {}) => {
  const seed = String(userDataDir || tmpDir);
  const instanceId = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);
  if (platform === 'win32') return `\\\\.\\pipe\\durango-chrome-bridge-${instanceId}`;
  if (userDataDir) {
    const preferred = path.join(userDataDir, 'durango-chrome-bridge.sock');
    if (Buffer.byteLength(preferred, 'utf8') <= UNIX_SOCKET_MAX_PATH_BYTES) {
      return preferred;
    }
  }
  const tmpCandidate = path.join(tmpDir, `dcb-${instanceId}.sock`);
  if (Buffer.byteLength(tmpCandidate, 'utf8') <= UNIX_SOCKET_MAX_PATH_BYTES) {
    return tmpCandidate;
  }
  return path.join('/tmp', `dcb-${instanceId}.sock`);
};

/** Returns the directory containing the unpacked Durango Chrome Extension. */
export const chromeExtensionDirectory = ({
  isPackaged = false,
  resourcesPath = process.resourcesPath || '',
  appPath = process.cwd(),
} = {}) => {
  if (isPackaged && resourcesPath) {
    const packaged = path.join(resourcesPath, 'chrome');
    if (fsSync.existsSync(packaged)) return packaged;
  }
  const dev = path.join(appPath, 'extensions', 'chrome');
  if (fsSync.existsSync(dev)) return dev;
  return isPackaged && resourcesPath ? path.join(resourcesPath, 'chrome') : dev;
};

/**
 * NativeMessagingHosts directories for Chrome and Chromium-based browsers.
 * The primary Chrome directory is always included; sibling browsers (Canary,
 * Brave, Arc, Edge, Chromium) are included when their parent profile dir exists.
 */
export const chromeNativeMessagingManifestDirs = ({
  homeDir = os.homedir(),
  platform = process.platform,
  includeExistingOnly = false,
} = {}) => {
  if (platform === 'darwin') {
    const appSupport = path.join(homeDir, 'Library', 'Application Support');
    const primary = path.join(appSupport, 'Google', 'Chrome', 'NativeMessagingHosts');
    const extras = [
      path.join(appSupport, 'Google', 'Chrome Canary', 'NativeMessagingHosts'),
      path.join(appSupport, 'Google', 'Chrome Beta', 'NativeMessagingHosts'),
      path.join(appSupport, 'Chromium', 'NativeMessagingHosts'),
      path.join(appSupport, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
      path.join(appSupport, 'Arc', 'User Data', 'NativeMessagingHosts'),
      path.join(appSupport, 'Microsoft Edge', 'NativeMessagingHosts'),
    ];
    const dirs = includeExistingOnly ? [] : [primary];
    for (const candidate of includeExistingOnly ? [primary, ...extras] : extras) {
      if (fsSync.existsSync(path.dirname(candidate))) dirs.push(candidate);
    }
    return [...new Set(dirs)];
  }
  if (platform === 'linux') {
    const configDir = path.join(homeDir, '.config');
    const primary = path.join(configDir, 'google-chrome', 'NativeMessagingHosts');
    const extras = [
      path.join(configDir, 'google-chrome-beta', 'NativeMessagingHosts'),
      path.join(configDir, 'chromium', 'NativeMessagingHosts'),
      path.join(configDir, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
      path.join(configDir, 'microsoft-edge', 'NativeMessagingHosts'),
    ];
    const dirs = includeExistingOnly ? [] : [primary];
    for (const candidate of includeExistingOnly ? [primary, ...extras] : extras) {
      if (fsSync.existsSync(path.dirname(candidate))) dirs.push(candidate);
    }
    return [...new Set(dirs)];
  }
  return [];
};

const posixQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

const writeIfChanged = async (filePath, content, mode = null) => {
  try {
    const existing = await fs.readFile(filePath, 'utf8');
    if (existing === content) {
      if (mode !== null) await fs.chmod(filePath, mode).catch(() => {});
      return;
    }
  } catch {}
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(temp, content, { mode: mode ?? 0o644 });
  if (mode !== null) await fs.chmod(temp, mode).catch(() => {});
  await fs.rename(temp, filePath);
};

export const buildNativeHostManifest = ({ launcherPath, extraExtensionIds = [] }) => {
  const ids = [
    DURANGO_CHROME_EXTENSION_ID,
    ...(Array.isArray(extraExtensionIds) ? extraExtensionIds : []),
  ]
    .map((id) => String(id ?? '').trim().toLowerCase())
    .filter((id) => /^[a-p]{32}$/.test(id));
  const uniqueIds = [...new Set(ids)];
  return {
    name: NATIVE_HOST_NAME,
    description: 'Durango Code Browser Bridge',
    path: launcherPath,
    type: 'stdio',
    allowed_origins: uniqueIds.map((id) => `chrome-extension://${id}/`),
  };
};

/**
 * Installs the Native Messaging host shim, executable launcher, and manifest(s)
 * so Chrome can connect to Durango Code's local socket.
 */
export const installChromeNativeHost = async ({
  userDataDir,
  socketPath = resolveChromeBridgeSocketPath({ userDataDir }),
  shimSource,
  execPath = process.execPath,
  homeDir = os.homedir(),
  platform = process.platform,
  extraExtensionIds = [],
  manifestDirs = null,
  runRegAdd = null,
} = {}) => {
  if (!userDataDir) throw new Error('installChromeNativeHost requires userDataDir.');
  if (!shimSource) throw new Error('installChromeNativeHost requires shimSource.');

  await fs.mkdir(userDataDir, { recursive: true });
  const shimPath = path.join(userDataDir, 'chrome-native-host.cjs');
  await writeIfChanged(shimPath, shimSource, platform === 'win32' ? null : 0o755);

  const launcherPath = path.join(
    userDataDir,
    platform === 'win32' ? 'chrome-native-host.cmd' : 'chrome-native-host.sh'
  );
  const launcherContent =
    platform === 'win32'
      ? `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${execPath}" "${shimPath}" --socket "${socketPath}" %*\r\n`
      : `#!/bin/sh\n# Written by Durango Code: Native Messaging host launcher for Chrome.\nELECTRON_RUN_AS_NODE=1 exec ${posixQuote(execPath)} ${posixQuote(shimPath)} --socket ${posixQuote(socketPath)} "$@"\n`;
  await writeIfChanged(launcherPath, launcherContent, platform === 'win32' ? null : 0o755);

  const manifest = buildNativeHostManifest({ launcherPath, extraExtensionIds });
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const installedPaths = [];

  if (platform === 'win32') {
    const manifestPath = path.join(userDataDir, `${NATIVE_HOST_NAME}.json`);
    await writeIfChanged(manifestPath, manifestJson);
    installedPaths.push(manifestPath);
    const regKeys = [
      `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    ];
    const execReg =
      runRegAdd ??
      ((key, valuePath) =>
        spawnSync('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', valuePath, '/f'], {
          windowsHide: true,
          stdio: 'ignore',
        }));
    for (const key of regKeys) {
      try {
        execReg(key, manifestPath);
      } catch {}
    }
  } else {
    const targetDirs = Array.isArray(manifestDirs)
      ? manifestDirs
      : chromeNativeMessagingManifestDirs({ homeDir, platform });
    for (const dir of targetDirs) {
      const targetFile = path.join(dir, `${NATIVE_HOST_NAME}.json`);
      await writeIfChanged(targetFile, manifestJson);
      installedPaths.push(targetFile);
    }
  }

  return {
    ok: true,
    shimPath,
    launcherPath,
    socketPath,
    extensionId: DURANGO_CHROME_EXTENSION_ID,
    manifestPaths: installedPaths,
  };
};

/** Inspects whether the Native Messaging host is installed and Chrome is connected. */
export const getChromeExtensionStatus = ({
  userDataDir = '',
  homeDir = os.homedir(),
  platform = process.platform,
  bridge = null,
  extensionDir = '',
  manifestDirs = null,
} = {}) => {
  const candidateFiles = [];
  if (platform === 'win32') {
    if (userDataDir) candidateFiles.push(path.join(userDataDir, `${NATIVE_HOST_NAME}.json`));
  } else {
    const dirs = Array.isArray(manifestDirs)
      ? manifestDirs
      : chromeNativeMessagingManifestDirs({ homeDir, platform, includeExistingOnly: true });
    for (const dir of dirs) candidateFiles.push(path.join(dir, `${NATIVE_HOST_NAME}.json`));
  }

  const installedManifestPaths = [];
  for (const file of candidateFiles) {
    try {
      const parsed = JSON.parse(fsSync.readFileSync(file, 'utf8'));
      if (
        parsed?.name === NATIVE_HOST_NAME &&
        typeof parsed.path === 'string' &&
        fsSync.existsSync(parsed.path) &&
        Array.isArray(parsed.allowed_origins) &&
        parsed.allowed_origins.includes(`chrome-extension://${DURANGO_CHROME_EXTENSION_ID}/`)
      ) {
        installedManifestPaths.push(file);
      }
    } catch {}
  }

  const nativeHostInstalled = installedManifestPaths.length > 0;
  const bridgeStatus = bridge?.status?.() ?? {
    connected: false,
    tabCount: 0,
    agentTabCount: 0,
    sharedTabCount: 0,
  };
  const connected = Boolean(bridgeStatus.connected);
  const detail = connected
    ? `Connected to Chrome (${bridgeStatus.tabCount} open tab${bridgeStatus.tabCount === 1 ? '' : 's'})`
    : nativeHostInstalled
      ? 'Native host installed — load the Durango Chrome Extension in Chrome to connect.'
      : 'Click Install Native Host, then load the Durango Chrome Extension in Chrome.';

  return {
    connected,
    nativeHostInstalled,
    nativeHostPaths: installedManifestPaths,
    extensionId: DURANGO_CHROME_EXTENSION_ID,
    extensionDir,
    tabCount: bridgeStatus.tabCount ?? 0,
    agentTabCount: bridgeStatus.agentTabCount ?? 0,
    sharedTabCount: bridgeStatus.sharedTabCount ?? 0,
    socketPath: bridge?.socketPath ?? (userDataDir ? resolveChromeBridgeSocketPath({ userDataDir, platform }) : ''),
    detail,
  };
};

// ---- Main-process Chrome Bridge server & tab registry ----------------------

export const createChromeBridge = ({
  socketPath,
  emit = () => {},
  idleCloseMs = AGENT_TAB_IDLE_CLOSE_MS,
  rpcTimeoutMs = RPC_DEFAULT_TIMEOUT_MS,
} = {}) => {
  let server = null;
  let activeSocket = null;
  let nextRpcId = 1;
  let nextTabNumber = 1;
  let parents = new Map();
  let stateTimer = null;

  const pendingRpc = new Map(); // id -> { resolve, reject, timer }
  const tabs = new Map(); // durangoTabId ("c1") -> tab wrapper
  const chromeToDurangoId = new Map(); // numeric chromeTabId -> "c1"
  const lastTabByOwner = new Map(); // ownerKey -> "c1"
  const idleClosedTabIds = new Set();

  const rememberIdleClosedTab = (id) => {
    idleClosedTabIds.delete(id);
    idleClosedTabIds.add(id);
    while (idleClosedTabIds.size > MAX_IDLE_CLOSED_TAB_IDS) {
      idleClosedTabIds.delete(idleClosedTabIds.values().next().value);
    }
  };

  const isConnected = () => Boolean(activeSocket && !activeSocket.destroyed);

  const serializeTabSummary = (tab) => ({
    id: tab.id,
    backend: 'chrome',
    chromeTabId: tab.chromeTabId,
    threadId: tab.threadId,
    agentId: tab.agentId,
    ownerKey: tab.ownerKey,
    openedBy: tab.openedBy,
    controller: tab.controller,
    sharedByUser: tab.sharedByUser,
    url: tab.url,
    title: tab.title,
    loading: tab.loading,
    dialog: tab.dialog,
    agentBusy: tab.agentBusy > 0,
  });

  const status = () => {
    const all = [...tabs.values()];
    return {
      connected: isConnected(),
      tabCount: all.length,
      agentTabCount: all.filter((tab) => tab.openedBy === 'agent').length,
      sharedTabCount: all.filter((tab) => tab.openedBy === 'user' && tab.sharedByUser).length,
      tabs: all.map(serializeTabSummary),
    };
  };

  const flushState = () => {
    stateTimer = null;
    emit('browser:chromeState', status());
  };

  const scheduleState = () => {
    if (!stateTimer) stateTimer = setTimeout(flushState, 40);
  };

  // ---- RPC transport -------------------------------------------------------

  const rejectAllPending = (reason) => {
    for (const [id, entry] of pendingRpc.entries()) {
      clearTimeout(entry.timer);
      pendingRpc.delete(id);
      entry.reject(new Error(reason));
    }
  };

  const rpc = (method, params = {}, timeoutMs = rpcTimeoutMs) => {
    if (!isConnected()) {
      return Promise.reject(
        new Error('The Durango Chrome Extension is not connected. Open Settings → Computer Use → Browser use to install and connect it.')
      );
    }
    const id = nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new Error(`Chrome extension RPC "${method}" timed out after ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      pendingRpc.set(id, { resolve, reject, timer });
      try {
        activeSocket.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (error) {
        clearTimeout(timer);
        pendingRpc.delete(id);
        reject(error);
      }
    });
  };

  // ---- Chrome tab wrapper (matches actions.js / snapshot.js interface) -----

  const createChromeTabCdp = (tab) => {
    let attachPromise = null;

    const attach = () => {
      if (attachPromise) return attachPromise;
      attachPromise = (async () => {
        if (!tabs.has(tab.id)) throw new Error(`Tab ${tab.id} is closed.`);
        await rpc('cdp_attach', { tabId: tab.chromeTabId }, 5_000);
        for (const domain of CDP_DOMAINS) {
          await rpc('cdp_send', { tabId: tab.chromeTabId, method: domain, params: {} }, CDP_ENABLE_TIMEOUT_MS).catch(() => {});
        }
      })();
      attachPromise.catch(() => {
        attachPromise = null;
      });
      return attachPromise;
    };

    const send = async (method, params = {}, timeoutMs = rpcTimeoutMs) => {
      await attach();
      return rpc('cdp_send', { tabId: tab.chromeTabId, method, params }, timeoutMs);
    };

    const sendToSession = async (sessionId, method, params = {}, timeoutMs = rpcTimeoutMs) => {
      if (!sessionId) return send(method, params, timeoutMs);
      await attach();
      return rpc('cdp_send', { tabId: tab.chromeTabId, sessionId, method, params }, timeoutMs);
    };

    const detach = () => {
      attachPromise = null;
      if (isConnected()) {
        void rpc('cdp_detach', { tabId: tab.chromeTabId }, 3_000).catch(() => {});
      }
    };

    const markDetached = () => {
      attachPromise = null;
    };

    return { attach, send, sendToSession, detach, markDetached };
  };

  const idleCloseExempt = (tab) =>
    tab.openedBy === 'user' ||
    tab.ownerKey === USER_OWNER ||
    tab.controller === 'user' ||
    tab.agentBusy > 0;

  const scheduleIdleClose = (tab) => {
    if (tab.idleCloseTimer) clearTimeout(tab.idleCloseTimer);
    if (tab.openedBy === 'user') return;
    tab.idleCloseTimer = setTimeout(() => {
      tab.idleCloseTimer = null;
      if (!tabs.has(tab.id)) return;
      if (idleCloseExempt(tab)) {
        scheduleIdleClose(tab);
        return;
      }
      rememberIdleClosedTab(tab.id);
      void closeTab(tab).catch(() => {});
    }, idleCloseMs);
  };

  const removeTabRecord = (tab) => {
    tabs.delete(tab.id);
    chromeToDurangoId.delete(tab.chromeTabId);
    if (tab.idleCloseTimer) {
      clearTimeout(tab.idleCloseTimer);
      tab.idleCloseTimer = null;
    }
    tab.pendingPress = null;
    tab.dialog = null;
    for (const [owner, id] of lastTabByOwner) {
      if (id === tab.id) lastTabByOwner.delete(owner);
    }
    for (const waiter of tab.navWaiters) waiter.resolve({ status: 'failed', errorDescription: 'Tab closed', errorCode: -3 });
    tab.navWaiters.clear();
    scheduleState();
  };

  const ensureTabWrapper = (raw, overrides = {}) => {
    const existingId = chromeToDurangoId.get(raw.tabId);
    if (existingId && tabs.has(existingId)) {
      const tab = tabs.get(existingId);
      if (typeof raw.url === 'string' && raw.url) tab.url = raw.url;
      if (typeof raw.title === 'string') tab.title = raw.title;
      if (typeof raw.loading === 'boolean') tab.loading = raw.loading;
      if (typeof raw.windowId === 'number') tab.windowId = raw.windowId;
      if (typeof raw.sharedByUser === 'boolean' && tab.openedBy === 'user') {
        tab.sharedByUser = raw.sharedByUser;
        if (!raw.sharedByUser) tab.controller = 'user';
        else if (raw.controller === 'agent' || raw.controller === 'user') tab.controller = raw.controller;
      } else if (raw.controller === 'user' || raw.controller === 'agent') {
        if (tab.openedBy === 'agent') tab.controller = raw.controller;
      }
      return tab;
    }

    const id = `c${nextTabNumber++}`;
    const openedBy = overrides.openedBy ?? (raw.agentOwned ? 'agent' : 'user');
    const sharedByUser = openedBy === 'user' ? Boolean(raw.sharedByUser) : false;
    const tab = {
      id,
      backend: 'chrome',
      chromeTabId: raw.tabId,
      windowId: raw.windowId ?? null,
      ownerKey: overrides.ownerKey ?? USER_OWNER,
      threadId: overrides.threadId ?? null,
      agentId: overrides.agentId ?? null,
      projectPath: overrides.projectPath ?? null,
      openedBy,
      controller: overrides.controller ?? (openedBy === 'agent' ? 'agent' : sharedByUser ? 'agent' : 'user'),
      sharedByUser,
      fullAccess: overrides.fullAccess ?? true,
      url: raw.url || 'about:blank',
      title: raw.title || '',
      loading: Boolean(raw.loading),
      getUrl() {
        return this.url;
      },
      getTitle() {
        return this.title;
      },
      isLoading() {
        return this.loading;
      },
      refs: createRefState(),
      telemetry: createTabTelemetry(),
      oopifSessions: new Map(),
      oopifOwnerNodes: new Map(),
      dialog: null,
      pendingPress: null,
      crashed: false,
      agentBusy: 0,
      viewport: null,
      lastBlocked: null,
      pendingDownload: null,
      lastDownload: null,
      lastAgentActionAt: 0,
      lastUsedAt: Date.now(),
      createdAt: Date.now(),
      idleCloseTimer: null,
      navWaiters: new Set(),
      queue: Promise.resolve(),
    };

    tab.markAgentInput = () => {
      if (!tabs.has(tab.id)) throw new Error(`Tab ${tab.id} was closed.`);
      if (!isConnected()) throw new Error('The Durango Chrome Extension disconnected.');
      if (tab.openedBy === 'user' && !tab.sharedByUser) {
        throw new Error(
          `Tab ${tab.id} belongs to the user in Chrome. Ask them to click "Let agent use this tab" in the Durango Chrome extension popup.`
        );
      }
      if (tab.controller === 'user') throw new Error(`The user is controlling tab ${tab.id}; wait or ask them.`);
    };

    tab.cdp = createChromeTabCdp(tab);
    tabs.set(id, tab);
    chromeToDurangoId.set(raw.tabId, id);
    if (openedBy === 'agent') scheduleIdleClose(tab);
    scheduleState();
    return tab;
  };

  const syncTabs = (rawTabs) => {
    const seenChromeIds = new Set();
    for (const raw of Array.isArray(rawTabs) ? rawTabs : []) {
      if (typeof raw?.tabId !== 'number') continue;
      seenChromeIds.add(raw.tabId);
      ensureTabWrapper(raw);
    }
    for (const tab of [...tabs.values()]) {
      if (!seenChromeIds.has(tab.chromeTabId)) {
        removeTabRecord(tab);
      }
    }
    scheduleState();
  };

  // ---- Navigation helpers for Chrome tabs ----------------------------------

  const waitForChromeNavigation = (tab, { waitUntil = 'load', timeoutMs }) => {
    if (waitUntil === 'none') return { promise: Promise.resolve({ status: 'started' }), cancel: () => {} };
    let settled = false;
    let timer = null;
    const waiter = {
      waitUntil,
      resolve: null,
    };
    const promise = new Promise((resolve) => {
      waiter.resolve = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        tab.navWaiters.delete(waiter);
        resolve(result);
      };
      tab.navWaiters.add(waiter);
      timer = setTimeout(() => waiter.resolve({ status: 'timeout' }), timeoutMs);
    });
    return {
      promise,
      cancel: () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          tab.navWaiters.delete(waiter);
        }
      },
    };
  };

  const notifyNavigationEvent = (tab, kind) => {
    for (const waiter of [...tab.navWaiters]) {
      if (waiter.waitUntil === 'domcontentloaded' && (kind === 'domcontentloaded' || kind === 'load')) {
        waiter.resolve({ status: 'loaded' });
      } else if (waiter.waitUntil !== 'domcontentloaded' && kind === 'load') {
        waiter.resolve({ status: 'loaded' });
      }
    }
  };

  const loadUrl = async (tab, rawUrl, { waitUntil = 'load', timeoutMs } = {}) => {
    const url = normalizeBrowserUrl(rawUrl);
    const verdict = checkBrowserUrl(url, { projectPath: tab.projectPath, topLevel: true, fullAccess: tab.fullAccess });
    if (!verdict.ok) throw new Error(verdict.reason);
    const timeout = navigationTimeout(timeoutMs);
    await tab.cdp.attach().catch(() => {});
    const waiter = waitForChromeNavigation(tab, { waitUntil, timeoutMs: timeout });
    tab.loading = true;
    try {
      const nav = await tab.cdp.send('Page.navigate', { url }, timeout);
      if (nav?.errorText) {
        waiter.cancel();
        tab.loading = false;
        return describeNavigation(tab, { status: 'failed', errorDescription: nav.errorText, errorCode: -2, url }, timeout);
      }
    } catch (error) {
      // Fallback to chrome.tabs.update if Page.navigate wasn't available.
      try {
        const res = await rpc('navigate_tab', { tabId: tab.chromeTabId, url }, timeout);
        if (res?.tab?.url) tab.url = res.tab.url;
      } catch {
        waiter.cancel();
        tab.loading = false;
        throw error;
      }
    }
    const result = await waiter.promise;
    tab.loading = false;
    return describeNavigation(tab, result, timeout);
  };

  const navigateHistory = async (tab, action, { waitUntil = 'load', timeoutMs } = {}) => {
    const timeout = navigationTimeout(timeoutMs);
    await tab.cdp.attach().catch(() => {});
    if (action === 'back' || action === 'forward') {
      const history = await tab.cdp.send('Page.getNavigationHistory', {});
      const entries = Array.isArray(history?.entries) ? history.entries : [];
      const idx = typeof history?.currentIndex === 'number' ? history.currentIndex : 0;
      const targetIdx = action === 'back' ? idx - 1 : idx + 1;
      if (targetIdx < 0 || targetIdx >= entries.length) {
        return {
          ok: false,
          text: `Tab ${tab.id} has no page to go ${action} to.`,
        };
      }
      const waiter = waitForChromeNavigation(tab, { waitUntil, timeoutMs: timeout });
      tab.loading = true;
      await tab.cdp.send('Page.navigateToHistoryEntry', { entryId: entries[targetIdx].id });
      if (typeof entries[targetIdx].url === 'string' && entries[targetIdx].url) {
        tab.url = entries[targetIdx].url;
      }
      if (typeof entries[targetIdx].title === 'string') {
        tab.title = entries[targetIdx].title;
      }
      const result = await waiter.promise;
      tab.loading = false;
      return describeNavigation(tab, result, timeout);
    }
    if (action === 'reload') {
      const waiter = waitForChromeNavigation(tab, { waitUntil, timeoutMs: timeout });
      tab.loading = true;
      await tab.cdp.send('Page.reload', {});
      const result = await waiter.promise;
      tab.loading = false;
      return describeNavigation(tab, result, timeout);
    }
    return { ok: false, text: '`action` must be back, forward or reload.' };
  };

  // ---- Incoming event handling ---------------------------------------------

  const handleMessage = (message) => {
    if (!message || typeof message !== 'object') return;
    // RPC reply
    if (message.id !== undefined && pendingRpc.has(message.id)) {
      const entry = pendingRpc.get(message.id);
      pendingRpc.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok === false) {
        entry.reject(new Error(String(message.error || 'Chrome extension RPC failed.')));
      } else {
        entry.resolve(message.result);
      }
      return;
    }

    // Event from extension
    const event = message.event;
    if (!event) return;

    if (event === 'hello') {
      syncTabs(message.tabs);
      return;
    }

    if (event === 'tab_removed') {
      const id = chromeToDurangoId.get(message.tabId);
      const tab = id ? tabs.get(id) : null;
      if (tab) removeTabRecord(tab);
      return;
    }

    if (event === 'tab_updated') {
      if (message.tab && typeof message.tab.tabId === 'number') {
        const tab = ensureTabWrapper(message.tab);
        if (message.changeInfo?.status === 'complete') {
          tab.loading = false;
          notifyNavigationEvent(tab, 'load');
        } else if (message.changeInfo?.status === 'loading') {
          tab.loading = true;
        }
        scheduleState();
      }
      return;
    }

    if (event === 'tab_controller_changed') {
      const id = chromeToDurangoId.get(message.tabId);
      const tab = id ? tabs.get(id) : null;
      if (tab) {
        tab.controller = message.controller === 'user' ? 'user' : 'agent';
        scheduleState();
      }
      return;
    }

    if (event === 'tab_shared_changed') {
      const id = chromeToDurangoId.get(message.tabId);
      const tab = id ? tabs.get(id) : null;
      if (tab && tab.openedBy === 'user') {
        tab.sharedByUser = message.sharedByUser === true;
        tab.controller = tab.sharedByUser ? (message.controller === 'user' ? 'user' : 'agent') : 'user';
        scheduleState();
      }
      return;
    }

    if (event === 'cdp_detached') {
      const id = chromeToDurangoId.get(message.tabId);
      const tab = id ? tabs.get(id) : null;
      if (tab) {
        tab.cdp.markDetached();
        tab.oopifSessions.clear();
        tab.oopifOwnerNodes.clear();
      }
      return;
    }

    if (event === 'cdp_event') {
      const id = chromeToDurangoId.get(message.tabId);
      const tab = id ? tabs.get(id) : null;
      if (!tab) return;
      const { method, params = {}, sessionId = null } = message;
      if (method === 'Page.frameNavigated' && !sessionId && !params.frame?.parentId) {
        if (typeof params.frame?.url === 'string') tab.url = params.frame.url;
        if (tab.pendingPress) tab.pendingPress.cancel = true;
        tab.oopifSessions.clear();
        tab.oopifOwnerNodes.clear();
        invalidateRefs(tab.refs, 'navigation');
        scheduleState();
      } else if (method === 'Page.navigatedWithinDocument' && !sessionId) {
        if (typeof params.url === 'string') tab.url = params.url;
        scheduleState();
      } else if (method === 'Page.domContentEventFired' && !sessionId) {
        notifyNavigationEvent(tab, 'domcontentloaded');
      } else if (method === 'Page.loadEventFired' && !sessionId) {
        tab.loading = false;
        notifyNavigationEvent(tab, 'load');
        scheduleState();
      } else if (method === 'Page.javascriptDialogOpening') {
        tab.dialog = {
          type: params.type,
          message: String(params.message ?? ''),
          defaultPrompt: String(params.defaultPrompt ?? ''),
          url: String(params.url ?? ''),
        };
        scheduleState();
      } else if (method === 'Page.javascriptDialogClosed') {
        tab.dialog = null;
        scheduleState();
      } else if (method === 'Runtime.consoleAPICalled') {
        tab.telemetry.recordConsole(params);
      } else if (method === 'Network.requestWillBeSent') {
        tab.telemetry.recordNetworkRequest(params);
      } else if (method === 'Network.responseReceived') {
        tab.telemetry.recordNetworkResponse(params);
      } else if (method === 'Network.loadingFailed') {
        tab.telemetry.recordNetworkFailed(params);
      } else if (method === 'Target.attachedToTarget') {
        if (params?.sessionId && params?.targetInfo) {
          tab.oopifSessions.set(params.sessionId, {
            targetId: params.targetInfo.targetId,
            type: params.targetInfo.type,
            url: params.targetInfo.url || '',
          });
        }
      } else if (method === 'Target.detachedFromTarget') {
        if (params?.sessionId) {
          tab.oopifSessions.delete(params.sessionId);
          tab.oopifOwnerNodes.delete(params.sessionId);
        }
      }
    }
  };

  // ---- Socket attachment & server lifecycle --------------------------------

  const attachSocket = (socket) => {
    if (activeSocket && activeSocket !== socket) {
      const previous = activeSocket;
      activeSocket = null;
      rejectAllPending('Replaced by a newer Chrome extension connection.');
      try {
        previous.destroy();
      } catch {}
    }
    activeSocket = socket;
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          try {
            handleMessage(JSON.parse(line));
          } catch {}
        }
        idx = buffer.indexOf('\n');
      }
    });
    const onEnd = () => {
      if (activeSocket === socket) {
        activeSocket = null;
        rejectAllPending('The Durango Chrome Extension disconnected.');
        for (const tab of [...tabs.values()]) {
          removeTabRecord(tab);
        }
        scheduleState();
      }
    };
    socket.on('close', onEnd);
    socket.on('error', onEnd);
    scheduleState();
  };

  const start = async () => {
    if (server || !socketPath) return;
    if (process.platform !== 'win32') {
      await fs.mkdir(path.dirname(socketPath), { recursive: true }).catch(() => {});
      await fs.unlink(socketPath).catch(() => {});
    }
    const nextServer = net.createServer(attachSocket);
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      nextServer.once('error', onError);
      nextServer.listen(socketPath, () => {
        nextServer.off('error', onError);
        nextServer.on('error', (error) => console.error('Chrome bridge server error:', error));
        resolve();
      });
    });
    if (process.platform !== 'win32') {
      await fs.chmod(socketPath, 0o600).catch(() => {});
    }
    server = nextServer;
  };

  const close = async () => {
    if (stateTimer) {
      clearTimeout(stateTimer);
      stateTimer = null;
    }
    rejectAllPending('Durango Code is shutting down.');
    for (const tab of [...tabs.values()]) {
      if (tab.idleCloseTimer) clearTimeout(tab.idleCloseTimer);
    }
    tabs.clear();
    chromeToDurangoId.clear();
    if (activeSocket) {
      try {
        activeSocket.destroy();
      } catch {}
      activeSocket = null;
    }
    if (server) {
      const s = server;
      server = null;
      await new Promise((resolve) => s.close(() => resolve()));
      if (socketPath && process.platform !== 'win32') {
        await fs.unlink(socketPath).catch(() => {});
      }
    }
  };

  // ---- Agent-facing tab API (mirrors manager.js) ---------------------------

  const findTab = (id) => {
    const value = String(id ?? '').trim();
    return tabs.get(value) ?? null;
  };

  const touch = (tab, caller) => {
    tab.lastUsedAt = Date.now();
    if (tab.ownerKey === ownerKeyFor(caller)) lastTabByOwner.set(tab.ownerKey, tab.id);
  };

  const refreshTabs = async () => {
    if (!isConnected()) return [];
    try {
      const res = await rpc('list_tabs', {}, 5_000);
      if (Array.isArray(res?.tabs)) syncTabs(res.tabs);
    } catch {}
    return [...tabs.values()];
  };

  const tabsVisibleTo = (caller) =>
    [...tabs.values()].filter(
      (tab) =>
        tab.openedBy === 'user' ||
        sameThreadFamily(tab.threadId, caller.threadId, parents)
    );

  const resolveTabForCaller = (tabArg, caller, { mutating }) => {
    if (tabArg !== undefined && tabArg !== null && String(tabArg).trim() !== '') {
      const id = String(tabArg).trim();
      const tab = findTab(id);
      if (!tab) {
        if (idleClosedTabIds.has(id)) {
          throw new Error(
            `Tab ${tabArg} was closed after ${Math.round(idleCloseMs / 60_000)} minutes without use. Open the page again with browser_open({ target: "chrome" }).`
          );
        }
        throw new Error(`There is no Chrome tab ${tabArg}. browser_status lists the tabs you can use.`);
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
          .filter(
            (tab) =>
              tab.ownerKey === key ||
              (!mutating && tab.openedBy === 'agent' && sameThreadFamily(tab.threadId, caller.threadId, parents))
          )
          .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    const tab = candidates[0];
    if (!tab) throw new Error('You have no Chrome tab yet. Open one with browser_open({ target: "chrome" }).');
    const access = checkTabAccess(tab, caller, { mutating, parents });
    if (!access.ok) throw new Error(access.reason);
    return tab;
  };

  const runOnTab = (tab, caller, fn, { mutating, allowDialog = false } = {}) => {
    const checkAccess = () => {
      if (!tabs.has(tab.id)) throw new Error(`Tab ${tab.id} was closed.`);
      if (!isConnected()) throw new Error('The Durango Chrome Extension disconnected.');
      const access = checkTabAccess(tab, caller, { mutating, parents });
      if (!access.ok) throw new Error(access.reason);
    };
    const job = async () => {
      checkAccess();
      if (mutating && tab.openedBy !== 'user') {
        tab.fullAccess = (caller.accessMode ?? 'full-access') === 'full-access';
      }
      if (tab.dialog && !allowDialog) {
        throw new Error(
          `A ${tab.dialog.type} dialog is open in tab ${tab.id}: ${JSON.stringify(tab.dialog.message)}. Answer it with browser_dialog {accept: true|false} first.`
        );
      }
      touch(tab, caller);
      try {
        if (mutating) {
          tab.agentBusy += 1;
          tab.lastAgentActionAt = Date.now();
          scheduleState();
          try {
            checkAccess();
            await settlePendingPress(tab);
            return await fn(tab);
          } finally {
            tab.agentBusy -= 1;
            scheduleState();
          }
        }
        return await fn(tab);
      } finally {
        if (tabs.has(tab.id) && tab.openedBy === 'agent') scheduleIdleClose(tab);
      }
    };
    const result = tab.queue.then(job, job);
    tab.queue = result.catch(() => {});
    return result;
  };

  const openTabForAgent = async (caller, { url, waitUntil = 'load', timeoutMs } = {}) => {
    if (!isConnected()) {
      throw new Error(
        'The Durango Chrome Extension is not connected. Open Settings → Computer Use → Browser use to install the Native Host and load the Durango Chrome Extension in Chrome.'
      );
    }
    const ownerKey = ownerKeyFor(caller);
    const agentTabs = [...tabs.values()].filter((t) => t.openedBy === 'agent');
    const limits = checkTabLimits(agentTabs, ownerKey);
    if (!limits.ok) throw new Error(limits.reason);

    const targetUrl = url ? normalizeBrowserUrl(url) : 'about:blank';
    const fullAccess = (caller.accessMode ?? 'full-access') === 'full-access';
    const verdict = checkBrowserUrl(targetUrl, {
      projectPath: caller.projectPath ?? null,
      topLevel: true,
      fullAccess,
    });
    if (!verdict.ok) throw new Error(verdict.reason);

    const res = await rpc('open_tab', { url: 'about:blank', active: false });
    const rawTab = res?.tab;
    if (!rawTab || typeof rawTab.tabId !== 'number') {
      throw new Error('Chrome extension failed to create a new tab.');
    }
    const tab = ensureTabWrapper(rawTab, {
      ownerKey,
      threadId: caller.threadId,
      agentId: caller.agentId ?? null,
      projectPath: caller.projectPath ?? null,
      openedBy: 'agent',
      controller: 'agent',
      fullAccess,
    });
    touch(tab, caller);
    if (targetUrl === 'about:blank') {
      return { tab, text: `Opened Chrome tab ${tab.id} (blank, in your signed-in Chrome "Durango" group).` };
    }
    try {
      const navigation = await runOnTab(tab, caller, () => loadUrl(tab, targetUrl, { waitUntil, timeoutMs }), { mutating: true });
      return { tab, text: `Opened Chrome tab ${tab.id}. ${navigation.text}`, ok: navigation.ok };
    } catch (error) {
      return { tab, text: `Opened Chrome tab ${tab.id}, but: ${error?.message ?? error}`, ok: false };
    }
  };

  const closeTab = async (tab) => {
    if (!tab) return;
    if (tab.openedBy === 'user' && !tab.sharedByUser) {
      throw new Error(`Refusing to close user Chrome tab ${tab.id}.`);
    }
    const chromeTabId = tab.chromeTabId;
    removeTabRecord(tab);
    if (isConnected()) {
      await rpc('close_tab', { tabId: chromeTabId }, 5_000).catch(() => {});
    }
  };

  const closeThreadTabs = ({ threadId, finished = false } = {}) => {
    for (const tab of [...tabs.values()]) {
      // Never auto-close user Chrome tabs.
      if (tab.openedBy === 'user') continue;
      if (tab.threadId !== threadId) continue;
      if (finished && tab.controller === 'user') continue;
      void closeTab(tab).catch(() => {});
    }
    return { ok: true };
  };

  const setThreadParents = (map) => {
    const next = new Map();
    if (map && typeof map === 'object') {
      for (const [child, parent] of Object.entries(map)) {
        if (typeof parent === 'string' && parent) next.set(child, parent);
      }
    }
    parents = next;
    return { ok: true };
  };

  return {
    socketPath,
    tabs,
    start,
    close,
    attachSocket,
    handleMessage,
    isConnected,
    status,
    rpc,
    findTab,
    touch,
    refreshTabs,
    tabsVisibleTo,
    resolveTabForCaller,
    runOnTab,
    openTabForAgent,
    loadUrl,
    navigateHistory,
    closeTab,
    closeThreadTabs,
    setThreadParents,
  };
};
