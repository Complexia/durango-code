// Main-process bridge to the open-source Durango Chrome Extension
// (extensions/chrome/) over Native Messaging -> local socket (src/chrome-native-host.cjs).
// Pure Node (no Electron imports) so unit tests run directly under Node.
import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import {
  DURANGO_CHROME_EXTENSION_ID,
  DURANGO_CHROME_UNPACKED_EXTENSION_ID,
  DURANGO_CHROME_WEB_STORE_EXTENSION_ID,
  DURANGO_CHROME_WEB_STORE_URL,
  NATIVE_HOST_NAME,
  getAllowedChromeExtensionIds,
  resolveChromeWebStoreExtensionId,
  resolveChromeWebStoreUrl,
} from '../../shared/chrome-extension-config.js';
import {
  AGENT_TAB_IDLE_CLOSE_MS,
  UNSHARED_TAB_DETACH_MS,
  USER_OWNER,
  checkBrowserUrl,
  checkTabAccess,
  checkTabLimits,
  createRefState,
  invalidateRefs,
  normalizeBrowserUrl,
  ownerKeyFor,
  pickEvictableChromeTab,
  sameThreadFamily,
} from './policy.js';
import { CLIPBOARD_BINDING_NAME, parseClipboardBindingPayload } from './clipboard-capture.js';
import {
  NAV_LOAD_GRACE_MS,
  createTabTelemetry,
  describeNavigation,
  navigationTimeout,
  settlePendingPress,
} from './actions.js';
import { redactSecrets } from '../secret-requests.js';
import { createChromeWsServer } from './ws-transport.js';
import {
  createInFlightNetworkTracker,
  redactJsonSecrets,
  sanitizeCapturedUrl,
} from './network-capture.js';
import { SHADOW_NOTIFY_BINDING, invalidateShadowEngine, markShadowEngineDirty, noteSameDocumentNavigation } from './shadow-engine.js';
import { handleScreencastFrame, stopCompositorStream } from './compositor-stream.js';
import { compileTrajectoryToPlaybook, savePlaybook } from './playbooks.js';
import { disableTurboMode, enableTurboMode, waitForTurboLandmark } from './turbo.js';

export {
  DURANGO_CHROME_EXTENSION_ID,
  DURANGO_CHROME_UNPACKED_EXTENSION_ID,
  DURANGO_CHROME_WEB_STORE_EXTENSION_ID,
  DURANGO_CHROME_WEB_STORE_URL,
  NATIVE_HOST_NAME,
  getAllowedChromeExtensionIds,
  resolveChromeWebStoreExtensionId,
  resolveChromeWebStoreUrl,
};
export const MAX_HOST_TO_EXTENSION_BYTES = 1024 * 1024;

const execFileAsync = promisify(execFile);

const UNIX_SOCKET_MAX_PATH_BYTES = 100;
const RPC_DEFAULT_TIMEOUT_MS = 15_000;
const WS_DROP_RPC_GRACE_MS = 250;
const AUTH_HANDSHAKE_TIMEOUT_MS = 5_000;
const RECONNECT_GRACE_MS = 10 * 60_000;
const MAX_INCOMING_LINE_CHARS = 32 * 1024 * 1024;
const CDP_DOMAINS = ['Page.enable', 'DOM.enable', 'Accessibility.enable', 'Runtime.enable', 'Network.enable'];
const CDP_ENABLE_TIMEOUT_MS = 3_000;

const WINDOWS_REG_KEYS = [
  `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
  `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
  `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
  `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
];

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
 * Verifies that `dirPath` exists as a real (non-symlink) directory owned by the
 * current user with strict `0700` permissions on POSIX. Throws if ownership or
 * permissions cannot be verified so we never listen inside a world-writable dir.
 */
export const ensureVerifiedOwnerDir = async (
  dirPath,
  { platform = process.platform, getuid = process.getuid } = {}
) => {
  if (!dirPath) throw new Error('Socket directory path is empty.');
  if (platform === 'win32') {
    await fs.mkdir(dirPath, { recursive: true });
    return dirPath;
  }
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
  let stat = await fs.lstat(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to use non-directory or symlink socket directory: ${dirPath}`);
  }
  const expectedUid = typeof getuid === 'function' ? getuid() : null;
  if (expectedUid !== null && stat.uid !== expectedUid) {
    throw new Error(`Refusing to use socket directory not owned by current user: ${dirPath}`);
  }
  if ((stat.mode & 0o077) !== 0) {
    await fs.chmod(dirPath, 0o700);
    stat = await fs.lstat(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Refusing to use non-directory or symlink socket directory: ${dirPath}`);
    }
    if (expectedUid !== null && stat.uid !== expectedUid) {
      throw new Error(`Refusing to use socket directory not owned by current user: ${dirPath}`);
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(`Could not enforce owner-only 0700 permissions on socket directory: ${dirPath}`);
    }
  }
  return dirPath;
};

/**
 * Resolves the local IPC socket / named pipe path for the Chrome Native
 * Messaging host. Never places a Unix socket directly in world-writable `/tmp`:
 * always uses a dedicated owner-only subdirectory (verified `0700` on start)
 * while respecting macOS's 104-byte sun_path limit.
 */
export const resolveChromeBridgeSocketPath = ({
  userDataDir,
  tmpDir = os.tmpdir(),
  platform = process.platform,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
} = {}) => {
  const seed = String(userDataDir || tmpDir);
  const instanceId = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);
  if (platform === 'win32') return `\\\\.\\pipe\\durango-chrome-bridge-${instanceId}`;
  if (userDataDir) {
    const preferred = path.join(userDataDir, 'chrome-bridge', 'bridge.sock');
    if (Buffer.byteLength(preferred, 'utf8') <= UNIX_SOCKET_MAX_PATH_BYTES) {
      return preferred;
    }
  }
  const uidTag = uid !== null && uid !== undefined ? String(uid) : 'user';
  const tmpCandidate = path.join(tmpDir, `durango-chrome-${uidTag}`, `b-${instanceId.slice(0, 12)}.sock`);
  if (Buffer.byteLength(tmpCandidate, 'utf8') <= UNIX_SOCKET_MAX_PATH_BYTES) {
    return tmpCandidate;
  }
  return path.join('/tmp', `dcb-${uidTag}`, `${instanceId.slice(0, 12)}.sock`);
};

/** Path of the per-install `0600` shared auth token file for the local bridge. */
export const resolveChromeBridgeTokenPath = ({ userDataDir, socketPath } = {}) => {
  if (userDataDir) return path.join(userDataDir, 'chrome-bridge', 'auth-token');
  if (socketPath && !String(socketPath).startsWith('\\\\.\\pipe\\')) {
    return `${socketPath}.token`;
  }
  return '';
};

/**
 * Reads or creates the per-install random shared auth token stored in a `0600`
 * file inside a verified `0700` directory.
 */
export const ensureChromeBridgeAuthToken = async (
  tokenPath,
  { platform = process.platform, getuid = process.getuid, explicitToken = null } = {}
) => {
  if (!tokenPath) {
    return explicitToken || crypto.randomBytes(32).toString('hex');
  }
  const dir = path.dirname(tokenPath);
  await ensureVerifiedOwnerDir(dir, { platform, getuid });
  const expectedUid = platform !== 'win32' && typeof getuid === 'function' ? getuid() : null;

  if (!explicitToken) {
    try {
      const stat = await fs.lstat(tokenPath);
      if (!stat.isSymbolicLink() && stat.isFile() && (expectedUid === null || stat.uid === expectedUid)) {
        if (platform !== 'win32' && (stat.mode & 0o077) !== 0) {
          await fs.chmod(tokenPath, 0o600);
        }
        const existing = (await fs.readFile(tokenPath, 'utf8')).trim();
        if (/^[0-9a-f]{32,}$/i.test(existing)) return existing;
      } else {
        await fs.unlink(tokenPath).catch(() => {});
      }
    } catch {}
  }

  const token = explicitToken || crypto.randomBytes(32).toString('hex');
  const temp = `${tokenPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(temp, `${token}\n`, { mode: 0o600 });
  if (platform !== 'win32') await fs.chmod(temp, 0o600);
  await fs.rename(temp, tokenPath);
  return token;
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

/** Reads the trimmed `version` string from an unpacked Chrome extension's manifest.json. */
export const readChromeExtensionManifestVersion = (extensionDir) => {
  if (!extensionDir || typeof extensionDir !== 'string') return null;
  try {
    const parsed = JSON.parse(fsSync.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
    const version = typeof parsed?.version === 'string' ? parsed.version.trim() : '';
    return version || null;
  } catch {
    return null;
  }
};

const directoriesMatch = async (sourceDir, targetDir) => {
  try {
    const entries = await fs.readdir(sourceDir, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(sourceDir, entry.name);
      const dstPath = path.join(targetDir, entry.name);
      if (entry.isDirectory()) {
        if (!(await directoriesMatch(srcPath, dstPath))) return false;
      } else if (entry.isFile()) {
        const [srcStat, dstStat] = await Promise.all([fs.stat(srcPath), fs.stat(dstPath)]);
        if (!dstStat.isFile() || srcStat.size !== dstStat.size) return false;
        const [srcBuf, dstBuf] = await Promise.all([fs.readFile(srcPath), fs.readFile(dstPath)]);
        if (!srcBuf.equals(dstBuf)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
};

/**
 * Stages the unpacked Chrome extension into a normal, stable
 * `userData/chrome-extension` folder when the bundled path is unsuitable for
 * Chrome's "Load unpacked" picker or persistence:
 * - Linux AppImage mounts (`/tmp/.mount_*`), which disappear on exit.
 * - macOS `.app` bundles (`/Applications/Durango Code.app/Contents/Resources/chrome`),
 *   which macOS Open dialogs treat as opaque grayed-out packages.
 */
export const resolveStableChromeExtensionDir = async ({
  sourceDir,
  userDataDir = '',
  platform = process.platform,
  env = process.env,
} = {}) => {
  const sourceStr = String(sourceDir || '');
  const isTransientAppImage =
    platform === 'linux' &&
    Boolean((typeof env?.APPIMAGE === 'string' && env.APPIMAGE.trim()) || /\/\.mount_/.test(sourceStr));
  const isMacAppBundle = platform === 'darwin' && /\.app(?:\/|$)/i.test(sourceStr);
  if ((!isTransientAppImage && !isMacAppBundle) || !userDataDir || !sourceDir || !fsSync.existsSync(sourceDir)) {
    return sourceDir;
  }
  const stableDir = path.join(userDataDir, 'chrome-extension');
  if (await directoriesMatch(sourceDir, stableDir)) {
    return stableDir;
  }
  await fs.mkdir(stableDir, { recursive: true });
  await fs.cp(sourceDir, stableDir, { recursive: true, force: true });
  return stableDir;
};

/**
 * Supported Chromium-based browsers and their profile/NativeMessagingHosts locations
 * across macOS, Linux, and Windows (Chrome, Chrome Beta/Canary, Chromium, Brave,
 * Arc, and Microsoft Edge).
 */
export const supportedChromiumBrowsers = ({
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
} = {}) => {
  if (platform === 'darwin') {
    const appSupport = path.join(homeDir, 'Library', 'Application Support');
    return [
      {
        name: 'Google Chrome',
        userDataDir: path.join(appSupport, 'Google', 'Chrome'),
        nativeMessagingDir: path.join(appSupport, 'Google', 'Chrome', 'NativeMessagingHosts'),
        primary: true,
      },
      {
        name: 'Google Chrome Canary',
        userDataDir: path.join(appSupport, 'Google', 'Chrome Canary'),
        nativeMessagingDir: path.join(appSupport, 'Google', 'Chrome Canary', 'NativeMessagingHosts'),
        primary: false,
      },
      {
        name: 'Google Chrome Beta',
        userDataDir: path.join(appSupport, 'Google', 'Chrome Beta'),
        nativeMessagingDir: path.join(appSupport, 'Google', 'Chrome Beta', 'NativeMessagingHosts'),
        primary: false,
      },
      {
        name: 'Chromium',
        userDataDir: path.join(appSupport, 'Chromium'),
        nativeMessagingDir: path.join(appSupport, 'Chromium', 'NativeMessagingHosts'),
        primary: false,
      },
      {
        name: 'Brave',
        userDataDir: path.join(appSupport, 'BraveSoftware', 'Brave-Browser'),
        nativeMessagingDir: path.join(appSupport, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
        primary: false,
      },
      {
        name: 'Arc',
        userDataDir: path.join(appSupport, 'Arc', 'User Data'),
        nativeMessagingDir: path.join(appSupport, 'Arc', 'User Data', 'NativeMessagingHosts'),
        primary: false,
      },
      {
        name: 'Microsoft Edge',
        userDataDir: path.join(appSupport, 'Microsoft Edge'),
        nativeMessagingDir: path.join(appSupport, 'Microsoft Edge', 'NativeMessagingHosts'),
        primary: false,
      },
    ];
  }
  if (platform === 'linux') {
    const configDir =
      typeof env?.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()
        ? env.XDG_CONFIG_HOME.trim()
        : path.join(homeDir, '.config');
    return [
      {
        name: 'Google Chrome',
        userDataDir: path.join(configDir, 'google-chrome'),
        nativeMessagingDir: path.join(configDir, 'google-chrome', 'NativeMessagingHosts'),
        primary: true,
      },
      {
        name: 'Google Chrome Beta',
        userDataDir: path.join(configDir, 'google-chrome-beta'),
        nativeMessagingDir: path.join(configDir, 'google-chrome-beta', 'NativeMessagingHosts'),
        primary: false,
      },
      {
        name: 'Google Chrome Dev',
        userDataDir: path.join(configDir, 'google-chrome-unstable'),
        nativeMessagingDir: path.join(configDir, 'google-chrome-unstable', 'NativeMessagingHosts'),
        primary: false,
      },
      {
        name: 'Chromium',
        userDataDir: path.join(configDir, 'chromium'),
        nativeMessagingDir: path.join(configDir, 'chromium', 'NativeMessagingHosts'),
        primary: false,
      },
      {
        name: 'Brave',
        userDataDir: path.join(configDir, 'BraveSoftware', 'Brave-Browser'),
        nativeMessagingDir: path.join(configDir, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
        primary: false,
      },
      {
        name: 'Microsoft Edge',
        userDataDir: path.join(configDir, 'microsoft-edge'),
        nativeMessagingDir: path.join(configDir, 'microsoft-edge', 'NativeMessagingHosts'),
        primary: false,
      },
    ];
  }
  if (platform === 'win32') {
    const localAppData =
      typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()
        ? env.LOCALAPPDATA.trim()
        : path.join(homeDir, 'AppData', 'Local');
    const browsers = [
      {
        name: 'Google Chrome',
        userDataDir: path.join(localAppData, 'Google', 'Chrome', 'User Data'),
        nativeMessagingDir: null,
        primary: true,
      },
      {
        name: 'Google Chrome Beta',
        userDataDir: path.join(localAppData, 'Google', 'Chrome Beta', 'User Data'),
        nativeMessagingDir: null,
        primary: false,
      },
      {
        name: 'Google Chrome Canary',
        userDataDir: path.join(localAppData, 'Google', 'Chrome SxS', 'User Data'),
        nativeMessagingDir: null,
        primary: false,
      },
      {
        name: 'Chromium',
        userDataDir: path.join(localAppData, 'Chromium', 'User Data'),
        nativeMessagingDir: null,
        primary: false,
      },
      {
        name: 'Brave',
        userDataDir: path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'),
        nativeMessagingDir: null,
        primary: false,
      },
      {
        name: 'Microsoft Edge',
        userDataDir: path.join(localAppData, 'Microsoft', 'Edge', 'User Data'),
        nativeMessagingDir: null,
        primary: false,
      },
    ];
    // Arc on Windows stores profiles under MSIX Packages/TheBrowserCompany.Arc_*.
    const packagesDir = path.join(localAppData, 'Packages');
    try {
      if (fsSync.existsSync(packagesDir)) {
        const entries = fsSync.readdirSync(packagesDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && /^TheBrowserCompany\.Arc_/i.test(entry.name)) {
            browsers.push({
              name: 'Arc',
              userDataDir: path.join(packagesDir, entry.name, 'LocalCache', 'Local', 'Arc', 'User Data'),
              nativeMessagingDir: null,
              primary: false,
            });
          }
        }
      }
    } catch {}
    return browsers;
  }
  return [];
};

/**
 * NativeMessagingHosts directories for Chrome and Chromium-based browsers.
 * The primary Chrome directory is always included; sibling browsers (Canary,
 * Brave, Arc, Edge, Chromium) are included when their parent profile dir exists.
 */
export const chromeNativeMessagingManifestDirs = ({
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  includeExistingOnly = false,
} = {}) => {
  const browsers = supportedChromiumBrowsers({ homeDir, platform, env }).filter((b) => b.nativeMessagingDir);
  const dirs = [];
  for (const browser of browsers) {
    if (!includeExistingOnly && browser.primary) {
      dirs.push(browser.nativeMessagingDir);
      continue;
    }
    if (fsSync.existsSync(browser.userDataDir)) {
      dirs.push(browser.nativeMessagingDir);
    }
  }
  return [...new Set(dirs)];
};

const MAX_BROWSER_PROFILES_PER_APP = 24;

const listBrowserProfileDirs = (userDataDir) => {
  if (!userDataDir || !fsSync.existsSync(userDataDir)) return [];
  const profiles = [];
  const defaultDir = path.join(userDataDir, 'Default');
  if (fsSync.existsSync(defaultDir)) profiles.push(defaultDir);
  try {
    const entries = fsSync.readdirSync(userDataDir, { withFileTypes: true });
    const numbered = entries
      .filter((entry) => entry.isDirectory() && /^Profile \d+$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const name of numbered) {
      if (profiles.length >= MAX_BROWSER_PROFILES_PER_APP) break;
      profiles.push(path.join(userDataDir, name));
    }
  } catch {}
  return profiles;
};

const isExtensionEntryPresentOnDisk = (profileDir, extensionId, entry) => {
  const entryPath = typeof entry?.path === 'string' ? entry.path.trim() : '';
  if (!entryPath) return true;
  if (path.isAbsolute(entryPath)) {
    return fsSync.existsSync(entryPath);
  }
  // Chrome Web Store extensions store relative version dirs like "1.2.4_0" under Extensions/<id>/.
  const extRoot = path.join(profileDir, 'Extensions', extensionId);
  if (fsSync.existsSync(extRoot)) {
    return fsSync.existsSync(path.join(extRoot, entryPath));
  }
  return true;
};

const hasPackedExtensionDir = (profileDir, extensionId) => {
  const extDir = path.join(profileDir, 'Extensions', extensionId);
  try {
    if (!fsSync.existsSync(extDir)) return false;
    const entries = fsSync.readdirSync(extDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && fsSync.existsSync(path.join(extDir, entry.name, 'manifest.json'))) {
        return true;
      }
    }
  } catch {}
  return false;
};

/**
 * Inspects local Chromium-based browser profiles to detect whether the Durango
 * Chrome Extension (Web Store or unpacked) is installed and whether it is enabled.
 * Uses a fast substring pre-check before parsing Preferences JSON so profiles
 * without our extension skip JSON parsing entirely.
 */
export const detectInstalledChromeExtension = ({
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  extensionIds = null,
  webStoreExtensionId = null,
  extraExtensionIds = [],
  browserUserDataDirs = null,
} = {}) => {
  const targetIds =
    Array.isArray(extensionIds) && extensionIds.length > 0
      ? [...new Set(extensionIds.map((id) => String(id ?? '').trim().toLowerCase()).filter((id) => /^[a-p]{32}$/.test(id)))]
      : getAllowedChromeExtensionIds({ env, webStoreExtensionId, extraExtensionIds });

  if (targetIds.length === 0) {
    return { installed: false, enabled: null, browsers: [], extensionIds: [] };
  }

  const browsers = Array.isArray(browserUserDataDirs)
    ? browserUserDataDirs.map((entry, idx) =>
        typeof entry === 'string'
          ? { name: path.basename(entry) || `Browser ${idx + 1}`, userDataDir: entry }
          : { name: String(entry?.name || `Browser ${idx + 1}`), userDataDir: String(entry?.userDataDir || '') }
      )
    : supportedChromiumBrowsers({ homeDir, platform, env });

  const foundBrowsers = new Set();
  const foundIds = new Set();
  let anyEnabled = false;

  for (const browser of browsers) {
    const profileDirs = listBrowserProfileDirs(browser.userDataDir);
    for (const profileDir of profileDirs) {
      const matchedInPrefs = new Set();
      for (const prefName of ['Secure Preferences', 'Preferences']) {
        const prefPath = path.join(profileDir, prefName);
        let raw;
        try {
          if (!fsSync.existsSync(prefPath)) continue;
          raw = fsSync.readFileSync(prefPath, 'utf8');
        } catch {
          continue;
        }
        if (!targetIds.some((id) => raw.includes(id))) continue;
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }
        const settings = parsed?.extensions?.settings;
        if (!settings || typeof settings !== 'object') continue;
        for (const id of targetIds) {
          const entry = settings[id];
          if (!entry || typeof entry !== 'object') continue;
          if (!isExtensionEntryPresentOnDisk(profileDir, id, entry)) continue;
          matchedInPrefs.add(id);
          foundIds.add(id);
          foundBrowsers.add(browser.name);
          const disabledByState = entry.state === 0;
          const disabledByReasons = Array.isArray(entry.disable_reasons) && entry.disable_reasons.length > 0;
          if (!disabledByState && !disabledByReasons) {
            anyEnabled = true;
          }
        }
      }
      for (const id of targetIds) {
        if (matchedInPrefs.has(id)) continue;
        if (hasPackedExtensionDir(profileDir, id)) {
          foundIds.add(id);
          foundBrowsers.add(browser.name);
          anyEnabled = true;
        }
      }
    }
  }

  return {
    installed: foundIds.size > 0,
    enabled: foundIds.size === 0 ? null : anyEnabled,
    browsers: [...foundBrowsers],
    extensionIds: [...foundIds],
  };
};

const posixQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

const writeIfChanged = async (filePath, content, mode = null) => {
  try {
    const existing = await fs.readFile(filePath, 'utf8');
    if (existing === content) {
      if (mode !== null) await fs.chmod(filePath, mode).catch(() => {});
      return false;
    }
  } catch {}
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(temp, content, { mode: mode ?? 0o644 });
  if (mode !== null) await fs.chmod(temp, mode).catch(() => {});
  await fs.rename(temp, filePath);
  return true;
};

export const buildNativeHostManifest = ({
  launcherPath,
  env = process.env,
  webStoreExtensionId = null,
  extraExtensionIds = [],
}) => {
  const uniqueIds = getAllowedChromeExtensionIds({ env, webStoreExtensionId, extraExtensionIds });
  return {
    name: NATIVE_HOST_NAME,
    description: 'Durango Code Browser Bridge',
    path: launcherPath,
    type: 'stdio',
    allowed_origins: uniqueIds.map((id) => `chrome-extension://${id}/`),
  };
};

/**
 * Decides whether desktop app startup should automatically install/refresh the
 * Chrome Native Messaging host silently in the background.
 * - Packaged builds always refresh on launch (idempotent, silent).
 * - Isolated scratch profiles (`ORION_DEV_USER_DATA`) skip auto-install so test
 *   runs never clobber the user's real browser NativeMessagingHosts.
 * - Normal dev runs only auto-install when no valid host is installed yet.
 * - Explicit `DURANGO_AUTO_INSTALL_CHROME_HOST=0|1` overrides both.
 */
export const shouldAutoInstallChromeNativeHost = ({
  isPackaged = false,
  env = process.env,
  nativeHostInstalled = false,
} = {}) => {
  const override = typeof env?.DURANGO_AUTO_INSTALL_CHROME_HOST === 'string'
    ? env.DURANGO_AUTO_INSTALL_CHROME_HOST.trim()
    : '';
  if (override === '0' || override.toLowerCase() === 'false') return false;
  if (override === '1' || override.toLowerCase() === 'true') return true;
  if (isPackaged) return true;
  if (typeof env?.ORION_DEV_USER_DATA === 'string' && env.ORION_DEV_USER_DATA.trim()) {
    return false;
  }
  return !nativeHostInstalled;
};

const parseWindowsRegDefaultValue = (stdout) => {
  const lines = String(stdout ?? '').split(/\r?\n/);
  for (const line of lines) {
    const match = /^\s*\(Default\)\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i.exec(line);
    if (match) return match[1].trim();
  }
  return '';
};

const runWindowsRegAddAsync = async (key, valuePath) => {
  try {
    const { stdout, stderr } = await execFileAsync(
      'reg',
      ['add', key, '/ve', '/t', 'REG_SZ', '/d', valuePath, '/f'],
      { windowsHide: true, encoding: 'utf8' }
    );
    return { status: 0, stdout, stderr };
  } catch (error) {
    return {
      status: typeof error?.code === 'number' ? error.code : 1,
      stdout: error?.stdout || '',
      stderr: error?.stderr || '',
      error: typeof error?.code === 'number' ? null : error,
    };
  }
};

/**
 * Installs or refreshes the Native Messaging host shim, executable launcher,
 * per-install auth token file, and manifest(s) so Chrome, Brave, Edge, Arc,
 * and Chromium can connect to Durango Code's authenticated local socket.
 * Idempotent: leaves unchanged files untouched on disk.
 */
export const installChromeNativeHost = async ({
  userDataDir,
  socketPath = resolveChromeBridgeSocketPath({ userDataDir }),
  tokenPath = null,
  authToken = null,
  shimSource,
  execPath = process.execPath,
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  webStoreExtensionId = null,
  extraExtensionIds = [],
  manifestDirs = null,
  runRegAdd = null,
} = {}) => {
  if (!userDataDir) throw new Error('installChromeNativeHost requires userDataDir.');
  if (!shimSource) throw new Error('installChromeNativeHost requires shimSource.');

  await fs.mkdir(userDataDir, { recursive: true });
  const resolvedTokenPath = tokenPath || resolveChromeBridgeTokenPath({ userDataDir, socketPath });
  const resolvedAuthToken = await ensureChromeBridgeAuthToken(resolvedTokenPath, {
    platform,
    explicitToken: authToken,
  });

  let changed = false;

  const shimPath = path.join(userDataDir, 'chrome-native-host.cjs');
  if (await writeIfChanged(shimPath, shimSource, platform === 'win32' ? null : 0o755)) {
    changed = true;
  }

  // On Linux AppImage launches, `process.execPath` points inside a transient
  // `/tmp/.mount_*` directory that vanishes on exit; point Chrome at $APPIMAGE.
  const effectiveExecPath =
    platform === 'linux' && typeof env?.APPIMAGE === 'string' && env.APPIMAGE.trim()
      ? env.APPIMAGE.trim()
      : execPath;

  const launcherPath = path.join(
    userDataDir,
    platform === 'win32' ? 'chrome-native-host.cmd' : 'chrome-native-host.sh'
  );
  const launcherContent =
    platform === 'win32'
      ? `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${effectiveExecPath}" "${shimPath}" --socket "${socketPath}" --token-file "${resolvedTokenPath}" %*\r\n`
      : `#!/bin/sh\n# Written by Durango Code: Native Messaging host launcher for Chrome.\nELECTRON_RUN_AS_NODE=1 exec ${posixQuote(effectiveExecPath)} ${posixQuote(shimPath)} --socket ${posixQuote(socketPath)} --token-file ${posixQuote(resolvedTokenPath)} "$@"\n`;
  if (await writeIfChanged(launcherPath, launcherContent, platform === 'win32' ? null : 0o755)) {
    changed = true;
  }

  const allowedExtensionIds = getAllowedChromeExtensionIds({ env, webStoreExtensionId, extraExtensionIds });
  const manifest = buildNativeHostManifest({ launcherPath, env, webStoreExtensionId, extraExtensionIds });
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const installedPaths = [];

  if (platform === 'win32') {
    const manifestPath = path.join(userDataDir, `${NATIVE_HOST_NAME}.json`);
    if (await writeIfChanged(manifestPath, manifestJson)) {
      changed = true;
    }
    installedPaths.push(manifestPath);
    const execReg = runRegAdd ?? runWindowsRegAddAsync;
    const regErrors = [];
    for (const key of WINDOWS_REG_KEYS) {
      try {
        const res = await execReg(key, manifestPath);
        if (res && typeof res === 'object') {
          if (res.error) {
            regErrors.push(`${key}: ${res.error.message || String(res.error)}`);
          } else if (typeof res.status === 'number' && res.status !== 0) {
            const detail = String(res.stderr || res.stdout || '').trim();
            regErrors.push(`${key}: reg exited with code ${res.status}${detail ? ` (${detail})` : ''}`);
          }
        }
      } catch (error) {
        regErrors.push(`${key}: ${error?.message || String(error)}`);
      }
    }
    if (regErrors.length > 0) {
      return {
        ok: false,
        changed,
        error: `Failed to register Native Messaging host in Windows Registry: ${regErrors.join('; ')}`,
        shimPath,
        launcherPath,
        socketPath,
        tokenPath: resolvedTokenPath,
        authToken: resolvedAuthToken,
        extensionId: DURANGO_CHROME_EXTENSION_ID,
        allowedExtensionIds,
        manifestPaths: installedPaths,
      };
    }
  } else {
    const targetDirs = Array.isArray(manifestDirs)
      ? manifestDirs
      : chromeNativeMessagingManifestDirs({ homeDir, platform, env });
    for (const dir of targetDirs) {
      const targetFile = path.join(dir, `${NATIVE_HOST_NAME}.json`);
      if (await writeIfChanged(targetFile, manifestJson)) {
        changed = true;
      }
      installedPaths.push(targetFile);
    }
  }

  return {
    ok: true,
    changed,
    shimPath,
    launcherPath,
    socketPath,
    tokenPath: resolvedTokenPath,
    authToken: resolvedAuthToken,
    extensionId: DURANGO_CHROME_EXTENSION_ID,
    allowedExtensionIds,
    manifestPaths: installedPaths,
  };
};

const isValidInstalledManifestFile = (file, requiredExtensionIds = [DURANGO_CHROME_EXTENSION_ID]) => {
  try {
    const parsed = JSON.parse(fsSync.readFileSync(file, 'utf8'));
    if (
      parsed?.name !== NATIVE_HOST_NAME ||
      typeof parsed.path !== 'string' ||
      !fsSync.existsSync(parsed.path) ||
      !Array.isArray(parsed.allowed_origins)
    ) {
      return false;
    }
    return requiredExtensionIds.every((id) => parsed.allowed_origins.includes(`chrome-extension://${id}/`));
  } catch {
    return false;
  }
};

/** Inspects whether the Native Messaging host is installed, whether the extension is installed, and whether Chrome is connected. */
export const getChromeExtensionStatus = ({
  userDataDir = '',
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  bridge = null,
  extensionDir = '',
  expectedExtensionVersion = null,
  webStoreExtensionId = null,
  webStoreUrl = null,
  extraExtensionIds = [],
  manifestDirs = null,
  browserUserDataDirs = null,
  runRegQuery = null,
  nativeHostError = null,
} = {}) => {
  const allowedExtensionIds = getAllowedChromeExtensionIds({ env, webStoreExtensionId, extraExtensionIds });
  const resolvedWebStoreExtensionId = resolveChromeWebStoreExtensionId({ env, webStoreExtensionId });
  const resolvedWebStoreUrl = resolveChromeWebStoreUrl({
    env,
    webStoreExtensionId: resolvedWebStoreExtensionId || null,
    webStoreUrl,
  });

  const installedManifestPaths = [];
  if (platform === 'win32') {
    const execRegQuery =
      runRegQuery ??
      ((key) =>
        spawnSync('reg', ['query', key, '/ve'], {
          windowsHide: true,
          encoding: 'utf8',
        }));
    const seen = new Set();
    for (const key of WINDOWS_REG_KEYS) {
      try {
        const res = execRegQuery(key);
        if (!res || res.error || (typeof res.status === 'number' && res.status !== 0)) continue;
        const manifestFile =
          typeof res.value === 'string' ? res.value.trim() : parseWindowsRegDefaultValue(res.stdout);
        if (
          manifestFile &&
          !seen.has(manifestFile) &&
          isValidInstalledManifestFile(manifestFile, allowedExtensionIds)
        ) {
          seen.add(manifestFile);
          installedManifestPaths.push(manifestFile);
        }
      } catch {}
    }
  } else {
    const dirs = Array.isArray(manifestDirs)
      ? manifestDirs
      : chromeNativeMessagingManifestDirs({ homeDir, platform, env, includeExistingOnly: true });
    for (const dir of dirs) {
      const file = path.join(dir, `${NATIVE_HOST_NAME}.json`);
      if (isValidInstalledManifestFile(file, allowedExtensionIds)) installedManifestPaths.push(file);
    }
  }

  const detectedExtension = detectInstalledChromeExtension({
    homeDir,
    platform,
    env,
    extensionIds: allowedExtensionIds,
    browserUserDataDirs,
  });
  const expected =
    (typeof expectedExtensionVersion === 'string' && expectedExtensionVersion.trim()
      ? expectedExtensionVersion.trim()
      : null) || (extensionDir ? readChromeExtensionManifestVersion(extensionDir) : null);

  return formatChromeExtensionStatus({
    userDataDir,
    platform,
    bridge,
    extensionDir,
    allowedExtensionIds,
    resolvedWebStoreExtensionId,
    resolvedWebStoreUrl,
    installedManifestPaths,
    detectedExtension,
    expected,
    nativeHostError,
  });
};

const pathExistsAsync = async (targetPath) => {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
};

const listBrowserProfileDirsAsync = async (userDataDir) => {
  if (!userDataDir || !(await pathExistsAsync(userDataDir))) return [];
  const profiles = [];
  const defaultDir = path.join(userDataDir, 'Default');
  if (await pathExistsAsync(defaultDir)) profiles.push(defaultDir);
  try {
    const entries = await fs.readdir(userDataDir, { withFileTypes: true });
    const numbered = entries
      .filter((entry) => entry.isDirectory() && /^Profile \d+$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const name of numbered) {
      if (profiles.length >= MAX_BROWSER_PROFILES_PER_APP) break;
      profiles.push(path.join(userDataDir, name));
    }
  } catch {}
  return profiles;
};

const isExtensionEntryPresentOnDiskAsync = async (profileDir, extensionId, entry) => {
  const entryPath = typeof entry?.path === 'string' ? entry.path.trim() : '';
  if (!entryPath) return true;
  if (path.isAbsolute(entryPath)) {
    return pathExistsAsync(entryPath);
  }
  const extRoot = path.join(profileDir, 'Extensions', extensionId);
  if (await pathExistsAsync(extRoot)) {
    return pathExistsAsync(path.join(extRoot, entryPath));
  }
  return true;
};

const hasPackedExtensionDirAsync = async (profileDir, extensionId) => {
  const extDir = path.join(profileDir, 'Extensions', extensionId);
  try {
    const entries = await fs.readdir(extDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && (await pathExistsAsync(path.join(extDir, entry.name, 'manifest.json')))) {
        return true;
      }
    }
  } catch {}
  return false;
};

const supportedChromiumBrowsersAsync = async ({
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
} = {}) => {
  if (platform !== 'win32') {
    return supportedChromiumBrowsers({ homeDir, platform, env });
  }
  const localAppData = env?.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
  const browsers = [
    {
      name: 'Google Chrome',
      userDataDir: path.join(localAppData, 'Google', 'Chrome', 'User Data'),
      nativeMessagingDir: null,
      primary: true,
    },
    {
      name: 'Google Chrome Beta',
      userDataDir: path.join(localAppData, 'Google', 'Chrome Beta', 'User Data'),
      nativeMessagingDir: null,
      primary: false,
    },
    {
      name: 'Google Chrome Canary',
      userDataDir: path.join(localAppData, 'Google', 'Chrome SxS', 'User Data'),
      nativeMessagingDir: null,
      primary: false,
    },
    {
      name: 'Chromium',
      userDataDir: path.join(localAppData, 'Chromium', 'User Data'),
      nativeMessagingDir: null,
      primary: false,
    },
    {
      name: 'Brave',
      userDataDir: path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'),
      nativeMessagingDir: null,
      primary: false,
    },
    {
      name: 'Microsoft Edge',
      userDataDir: path.join(localAppData, 'Microsoft', 'Edge', 'User Data'),
      nativeMessagingDir: null,
      primary: false,
    },
  ];
  const packagesDir = path.join(localAppData, 'Packages');
  try {
    const entries = await fs.readdir(packagesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && /^TheBrowserCompany\.Arc_/i.test(entry.name)) {
        browsers.push({
          name: 'Arc',
          userDataDir: path.join(packagesDir, entry.name, 'LocalCache', 'Local', 'Arc', 'User Data'),
          nativeMessagingDir: null,
          primary: false,
        });
      }
    }
  } catch {}
  return browsers;
};

/**
 * Async version of `detectInstalledChromeExtension` using `fs.promises` so
 * inspecting up to 24 Chromium profiles (each with 1-10 MB Preferences files)
 * never blocks the Electron main event loop.
 */
export const detectInstalledChromeExtensionAsync = async ({
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  extensionIds = null,
  webStoreExtensionId = null,
  extraExtensionIds = [],
  browserUserDataDirs = null,
} = {}) => {
  const targetIds =
    Array.isArray(extensionIds) && extensionIds.length > 0
      ? [...new Set(extensionIds.map((id) => String(id ?? '').trim().toLowerCase()).filter((id) => /^[a-p]{32}$/.test(id)))]
      : getAllowedChromeExtensionIds({ env, webStoreExtensionId, extraExtensionIds });

  if (targetIds.length === 0) {
    return { installed: false, enabled: null, browsers: [], extensionIds: [] };
  }

  const browsers = Array.isArray(browserUserDataDirs)
    ? browserUserDataDirs.map((entry, idx) =>
        typeof entry === 'string'
          ? { name: path.basename(entry) || `Browser ${idx + 1}`, userDataDir: entry }
          : { name: String(entry?.name || `Browser ${idx + 1}`), userDataDir: String(entry?.userDataDir || '') }
      )
    : await supportedChromiumBrowsersAsync({ homeDir, platform, env });

  const foundBrowsers = new Set();
  const foundIds = new Set();
  let anyEnabled = false;

  for (const browser of browsers) {
    const profileDirs = await listBrowserProfileDirsAsync(browser.userDataDir);
    for (const profileDir of profileDirs) {
      const matchedInPrefs = new Set();
      for (const prefName of ['Secure Preferences', 'Preferences']) {
        const prefPath = path.join(profileDir, prefName);
        let raw;
        try {
          raw = await fs.readFile(prefPath, 'utf8');
        } catch {
          continue;
        }
        if (!targetIds.some((id) => raw.includes(id))) continue;
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }
        const settings = parsed?.extensions?.settings;
        if (!settings || typeof settings !== 'object') continue;
        for (const id of targetIds) {
          const entry = settings[id];
          if (!entry || typeof entry !== 'object') continue;
          if (!(await isExtensionEntryPresentOnDiskAsync(profileDir, id, entry))) continue;
          matchedInPrefs.add(id);
          foundIds.add(id);
          foundBrowsers.add(browser.name);
          const disabledByState = entry.state === 0;
          const disabledByReasons = Array.isArray(entry.disable_reasons) && entry.disable_reasons.length > 0;
          if (!disabledByState && !disabledByReasons) {
            anyEnabled = true;
          }
        }
      }
      for (const id of targetIds) {
        if (matchedInPrefs.has(id)) continue;
        if (await hasPackedExtensionDirAsync(profileDir, id)) {
          foundIds.add(id);
          foundBrowsers.add(browser.name);
          anyEnabled = true;
        }
      }
    }
  }

  return {
    installed: foundIds.size > 0,
    enabled: foundIds.size === 0 ? null : anyEnabled,
    browsers: [...foundBrowsers],
    extensionIds: [...foundIds],
  };
};

const chromeNativeMessagingManifestDirsAsync = async ({
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  includeExistingOnly = false,
} = {}) => {
  const browsers = (await supportedChromiumBrowsersAsync({ homeDir, platform, env })).filter(
    (b) => b.nativeMessagingDir
  );
  const dirs = [];
  for (const browser of browsers) {
    if (!includeExistingOnly && browser.primary) {
      dirs.push(browser.nativeMessagingDir);
      continue;
    }
    if (await pathExistsAsync(browser.userDataDir)) {
      dirs.push(browser.nativeMessagingDir);
    }
  }
  return [...new Set(dirs)];
};

const isValidInstalledManifestFileAsync = async (file, requiredExtensionIds = [DURANGO_CHROME_EXTENSION_ID]) => {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    if (
      parsed?.name !== NATIVE_HOST_NAME ||
      typeof parsed.path !== 'string' ||
      !(await pathExistsAsync(parsed.path)) ||
      !Array.isArray(parsed.allowed_origins)
    ) {
      return false;
    }
    return requiredExtensionIds.every((id) => parsed.allowed_origins.includes(`chrome-extension://${id}/`));
  } catch {
    return false;
  }
};

const readChromeExtensionManifestVersionAsync = async (extensionDir) => {
  if (!extensionDir) return null;
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(extensionDir, 'manifest.json'), 'utf8'));
    return typeof manifest?.version === 'string' && manifest.version.trim() ? manifest.version.trim() : null;
  } catch {
    return null;
  }
};

const formatChromeExtensionStatus = ({
  userDataDir,
  platform,
  bridge,
  extensionDir,
  allowedExtensionIds,
  resolvedWebStoreExtensionId,
  resolvedWebStoreUrl,
  installedManifestPaths,
  detectedExtension,
  expected,
  nativeHostError,
}) => {
  const nativeHostInstalled = installedManifestPaths.length > 0;
  const bridgeStatus = bridge?.status?.() ?? {
    connected: false,
    extensionVersion: null,
    tabCount: 0,
    agentTabCount: 0,
    sharedTabCount: 0,
  };
  const connected = Boolean(bridgeStatus.connected);
  const extensionInstalled = connected || detectedExtension.installed;
  const extensionEnabled = connected ? true : detectedExtension.enabled;
  const extensionBrowsers = detectedExtension.browsers;
  const actual =
    typeof bridgeStatus.extensionVersion === 'string' && bridgeStatus.extensionVersion.trim()
      ? bridgeStatus.extensionVersion.trim()
      : null;
  const extensionOutdated = Boolean(connected && actual && expected && actual !== expected);
  const tabCountLabel = `${bridgeStatus.tabCount} open tab${bridgeStatus.tabCount === 1 ? '' : 's'}`;

  let setupState;
  let detail;
  if (connected) {
    setupState = 'connected';
    detail = extensionOutdated
      ? `Connected to Chrome (v${actual} — reload extension in chrome://extensions to update to v${expected}; ${tabCountLabel})`
      : `Connected to Chrome (${tabCountLabel})`;
  } else if (!nativeHostInstalled && !extensionInstalled) {
    setupState = 'missing-host-and-extension';
    detail = resolvedWebStoreUrl
      ? 'Native host and Chrome extension are not installed yet. Click Install Native Host, then Add from Chrome Web Store.'
      : 'Native host and Chrome extension are not installed yet. Click Install Native Host, then load the unpacked extension folder in chrome://extensions.';
  } else if (!nativeHostInstalled && extensionInstalled) {
    setupState = 'missing-host';
    detail = 'The Durango Chrome Extension is installed, but the Native Messaging host is missing. Click Install Native Host (or Repair Native Host) to connect.';
  } else if (nativeHostInstalled && !extensionInstalled) {
    setupState = 'missing-extension';
    detail = resolvedWebStoreUrl
      ? 'Native host is ready — install the Durango Chrome Extension from the Chrome Web Store to connect.'
      : 'Native host is ready — load the Durango Chrome Extension in chrome://extensions to connect.';
  } else if (extensionEnabled === false) {
    setupState = 'extension-disabled';
    detail = 'The Durango Chrome Extension is installed but disabled. Open chrome://extensions and enable "Durango Code Browser Bridge".';
  } else {
    setupState = 'waiting-for-connection';
    detail = 'Native host and extension are installed — open your browser or click Reconnect in the extension popup.';
  }

  return {
    connected,
    nativeHostInstalled,
    nativeHostPaths: installedManifestPaths,
    nativeHostError: nativeHostInstalled ? null : nativeHostError || null,
    extensionInstalled,
    extensionEnabled,
    extensionBrowsers,
    setupState,
    extensionId: DURANGO_CHROME_EXTENSION_ID,
    allowedExtensionIds,
    webStoreExtensionId: resolvedWebStoreExtensionId,
    webStoreUrl: resolvedWebStoreUrl,
    extensionDir,
    extensionVersion: actual,
    expectedExtensionVersion: expected,
    extensionOutdated,
    tabCount: bridgeStatus.tabCount ?? 0,
    agentTabCount: bridgeStatus.agentTabCount ?? 0,
    sharedTabCount: bridgeStatus.sharedTabCount ?? 0,
    socketPath: bridge?.socketPath ?? (userDataDir ? resolveChromeBridgeSocketPath({ userDataDir, platform }) : ''),
    detail,
  };
};

/**
 * Async version of `getChromeExtensionStatus` using `fs.promises` and async
 * `execFile('reg', ...)` on Windows so main-process boot and status checks
 * never block on Chrome Preferences scans or synchronous registry queries.
 */
export const getChromeExtensionStatusAsync = async ({
  userDataDir = '',
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  bridge = null,
  extensionDir = '',
  expectedExtensionVersion = null,
  webStoreExtensionId = null,
  webStoreUrl = null,
  extraExtensionIds = [],
  manifestDirs = null,
  browserUserDataDirs = null,
  runRegQueryAsync = null,
  nativeHostError = null,
  skipExtensionScan = false,
} = {}) => {
  const allowedExtensionIds = getAllowedChromeExtensionIds({ env, webStoreExtensionId, extraExtensionIds });
  const resolvedWebStoreExtensionId = resolveChromeWebStoreExtensionId({ env, webStoreExtensionId });
  const resolvedWebStoreUrl = resolveChromeWebStoreUrl({
    env,
    webStoreExtensionId: resolvedWebStoreExtensionId || null,
    webStoreUrl,
  });

  const installedManifestPaths = [];
  if (platform === 'win32') {
    const execRegQuery =
      runRegQueryAsync ??
      (async (key) => {
        try {
          const { stdout } = await execFileAsync('reg', ['query', key, '/ve'], {
            windowsHide: true,
            encoding: 'utf8',
            timeout: 5_000,
          });
          return { status: 0, stdout };
        } catch (error) {
          return { status: typeof error?.code === 'number' ? error.code : 1, error, stdout: error?.stdout ?? '' };
        }
      });
    const results = await Promise.all(
      WINDOWS_REG_KEYS.map(async (key) => {
        try {
          return await execRegQuery(key);
        } catch {
          return null;
        }
      })
    );
    const seen = new Set();
    for (const res of results) {
      if (!res || res.error || (typeof res.status === 'number' && res.status !== 0)) continue;
      const manifestFile =
        typeof res.value === 'string' ? res.value.trim() : parseWindowsRegDefaultValue(res.stdout);
      if (
        manifestFile &&
        !seen.has(manifestFile) &&
        (await isValidInstalledManifestFileAsync(manifestFile, allowedExtensionIds))
      ) {
        seen.add(manifestFile);
        installedManifestPaths.push(manifestFile);
      }
    }
  } else {
    const dirs = Array.isArray(manifestDirs)
      ? manifestDirs
      : await chromeNativeMessagingManifestDirsAsync({ homeDir, platform, env, includeExistingOnly: true });
    for (const dir of dirs) {
      const file = path.join(dir, `${NATIVE_HOST_NAME}.json`);
      if (await isValidInstalledManifestFileAsync(file, allowedExtensionIds)) {
        installedManifestPaths.push(file);
      }
    }
  }

  const [detectedExtension, expected] = await Promise.all([
    skipExtensionScan
      ? Promise.resolve({ installed: false, enabled: null, browsers: [], extensionIds: [] })
      : detectInstalledChromeExtensionAsync({
          homeDir,
          platform,
          env,
          extensionIds: allowedExtensionIds,
          browserUserDataDirs,
        }),
    typeof expectedExtensionVersion === 'string' && expectedExtensionVersion.trim()
      ? Promise.resolve(expectedExtensionVersion.trim())
      : extensionDir
        ? readChromeExtensionManifestVersionAsync(extensionDir)
        : Promise.resolve(null),
  ]);

  return formatChromeExtensionStatus({
    userDataDir,
    platform,
    bridge,
    extensionDir,
    allowedExtensionIds,
    resolvedWebStoreExtensionId,
    resolvedWebStoreUrl,
    installedManifestPaths,
    detectedExtension,
    expected,
    nativeHostError,
  });
};

// ---- Main-process Chrome Bridge server & tab registry ----------------------

const constantTimeEqual = (a, b) => {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const parseSemverParts = (version) => {
  if (typeof version !== 'string') return null;
  const cleaned = version.trim().replace(/^v/i, '').split('-')[0];
  if (!cleaned) return null;
  const parts = cleaned.split('.').map((p) => Number(p));
  if (parts.length === 0 || parts.some((n) => !Number.isInteger(n) || n < 0)) return null;
  return parts;
};

const isVersionAtLeast = (version, minVersion) => {
  const actual = parseSemverParts(version);
  const minimum = parseSemverParts(minVersion);
  if (!actual || !minimum) return false;
  const len = Math.max(actual.length, minimum.length);
  for (let i = 0; i < len; i += 1) {
    const a = actual[i] ?? 0;
    const b = minimum[i] ?? 0;
    if (a > b) return true;
    if (a < b) return false;
  }
  return true;
};

const clearCompositorFrames = (tab) => {
  if (tab?.compositorStream && typeof tab.compositorStream === 'object') {
    tab.compositorStream.frames = [];
    tab.compositorStream.lastFrameHash = null;
  }
};

export const createChromeBridge = ({
  socketPath,
  authToken = crypto.randomBytes(32).toString('hex'),
  emit = () => {},
  idleDetachMs,
  idleCloseMs = AGENT_TAB_IDLE_CLOSE_MS,
  unsharedDetachMs = UNSHARED_TAB_DETACH_MS,
  rpcTimeoutMs = RPC_DEFAULT_TIMEOUT_MS,
  reconnectGraceMs = RECONNECT_GRACE_MS,
  allowedExtensionIds = null,
} = {}) => {
  const effectiveAllowedExtensionIds =
    Array.isArray(allowedExtensionIds) && allowedExtensionIds.length > 0
      ? allowedExtensionIds
      : getAllowedChromeExtensionIds({ env: process.env });
  const effectiveIdleDetachMs = idleDetachMs ?? idleCloseMs;
  const expectedAuthToken = String(authToken || '').trim() || crypto.randomBytes(32).toString('hex');
  let wsToken = crypto.randomBytes(32).toString('hex');

  let server = null;
  let activeSocket = null;
  let activeProfileId = null;
  let connectedExtensionVersion = null;
  let nextRpcId = 1;
  let nextTabNumber = 1;
  let parents = new Map();
  let stateTimer = null;

  const pendingRpc = new Map(); // id -> { resolve, reject, timer }
  const tabs = new Map(); // durangoTabId ("c1") -> tab wrapper
  const chromeToDurangoId = new Map(); // numeric chromeTabId -> "c1"
  const lastTabByOwner = new Map(); // ownerKey -> "c1"
  // Preserves agent tab ownership and IDs across brief extension disconnects,
  // keyed by `${profileId}:${chromeTabId}` so profiles can never collide.
  const disconnectedTabRegistry = new Map();

  let wsServer = null;

  const registryKey = (profileId, chromeTabId) => `${profileId || 'default'}:${chromeTabId}`;

  const pruneDisconnectedRegistry = (now = Date.now()) => {
    for (const [key, entry] of disconnectedTabRegistry.entries()) {
      if (entry.expiresAt <= now) disconnectedTabRegistry.delete(key);
    }
  };

  const snapshotTabsForReconnect = (profileId) => {
    if (!profileId) return;
    const expiresAt = Date.now() + reconnectGraceMs;
    for (const tab of tabs.values()) {
      disconnectedTabRegistry.set(registryKey(profileId, tab.chromeTabId), {
        id: tab.id,
        ownerKey: tab.ownerKey,
        threadId: tab.threadId,
        agentId: tab.agentId,
        projectPath: tab.projectPath,
        openedBy: tab.openedBy,
        controller: tab.controller,
        fullAccess: tab.fullAccess,
        lastUsedAt: tab.lastUsedAt,
        finishedAt: tab.finishedAt,
        expiresAt,
      });
    }
  };

  const isConnected = () => Boolean(activeSocket && !activeSocket.destroyed);

  const serializeTabSummary = (tab) => ({
    id: tab.id,
    backend: 'chrome',
    chromeTabId: tab.chromeTabId,
    inAgentWindow: Boolean(tab.inAgentWindow),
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
      wsPort: wsServer?.port ?? null,
      wsConnected: Boolean(wsServer?.isConnected()),
      profileId: activeProfileId,
      extensionVersion: connectedExtensionVersion,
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
      clearTimeout(entry.dropTimer);
      pendingRpc.delete(id);
      entry.reject(new Error(reason));
    }
  };

  const rotateWsToken = () => {
    wsToken = crypto.randomBytes(32).toString('hex');
    wsServer?.setAuthToken?.(wsToken);
    return wsToken;
  };

  const sendBridgeMessage = (payloadObj) => {
    if (!isConnected()) return false;
    let payload;
    try {
      payload = JSON.stringify(payloadObj);
    } catch {
      return false;
    }
    if (wsServer?.isConnected()) {
      try {
        if (wsServer.send(payload)) return true;
      } catch {}
    }
    if (
      activeSocket &&
      !activeSocket.destroyed &&
      Buffer.byteLength(payload, 'utf8') <= MAX_HOST_TO_EXTENSION_BYTES
    ) {
      try {
        activeSocket.write(`${payload}\n`);
        return true;
      } catch {}
    }
    return false;
  };

  const rpc = (method, params = {}, timeoutMs = rpcTimeoutMs) => {
    if (!isConnected()) {
      return Promise.reject(
        new Error('The Durango Chrome Extension is not connected. Open Settings → Computer Use → Browser use to install and connect it.')
      );
    }
    const id = nextRpcId++;
    const payload = JSON.stringify({ id, method, params });
    const useWs = Boolean(wsServer?.isConnected());
    if (!useWs && Buffer.byteLength(payload, 'utf8') > MAX_HOST_TO_EXTENSION_BYTES) {
      return Promise.reject(
        new Error(`Chrome extension RPC "${method}" exceeds Chrome's 1 MiB native messaging limit.`)
      );
    }
    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timer: null,
        dropTimer: null,
        transport: 'native',
        method,
      };
      entry.timer = setTimeout(() => {
        clearTimeout(entry.dropTimer);
        pendingRpc.delete(id);
        reject(new Error(`Chrome extension RPC "${method}" timed out after ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      pendingRpc.set(id, entry);
      try {
        let sentViaWs = false;
        if (useWs) {
          sentViaWs = wsServer.send(payload);
        }
        if (sentViaWs) {
          entry.transport = 'ws';
        } else {
          if (Buffer.byteLength(payload, 'utf8') > MAX_HOST_TO_EXTENSION_BYTES) {
            throw new Error(`Chrome extension RPC "${method}" exceeds Chrome's 1 MiB native messaging limit.`);
          }
          activeSocket.write(`${payload}\n`);
        }
      } catch (error) {
        clearTimeout(entry.timer);
        clearTimeout(entry.dropTimer);
        pendingRpc.delete(id);
        reject(error);
      }
    });
  };

  // ---- Chrome tab wrapper (matches actions.js / snapshot.js interface) -----

  const createChromeTabCdp = (tab) => {
    let attachPromise = null;
    let attached = false;

    const attach = () => {
      if (attachPromise) return attachPromise;
      attachPromise = (async () => {
        if (!tabs.has(tab.id)) throw new Error(`Tab ${tab.id} is closed.`);
        await rpc('cdp_attach', { tabId: tab.chromeTabId }, 5_000);
        attached = true;
        if (!tab.idleDetachTimer) scheduleIdleDetach(tab);
        const enableTasks = CDP_DOMAINS.map((domain) =>
          rpc('cdp_send', { tabId: tab.chromeTabId, method: domain, params: {} }, CDP_ENABLE_TIMEOUT_MS).catch(() => {})
        );
        if (tab.controller === 'agent') {
          enableTasks.push(
            rpc(
              'cdp_send',
              {
                tabId: tab.chromeTabId,
                method: 'Emulation.setFocusEmulationEnabled',
                params: { enabled: true },
              },
              CDP_ENABLE_TIMEOUT_MS
            )
              .then(() => {
                if (tab.controller === 'agent' && attached) tab.focusEmulated = true;
              })
              .catch(() => {})
          );
        }
        await Promise.all(enableTasks);
        // Seed mainFrameId on attach (mirrors built-in cdp.js) so already-open SPAs
        // with iframes never misclassify subframe Document loads as main-frame navigations.
        const postEnableTasks = [
          !tab.dialog && !tab.autoAttachEnabled
            ? rpc(
                'cdp_send',
                {
                  tabId: tab.chromeTabId,
                  method: 'Target.setAutoAttach',
                  params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
                },
                CDP_ENABLE_TIMEOUT_MS
              )
                .then(() => {
                  tab.autoAttachEnabled = true;
                })
                .catch(() => {})
            : Promise.resolve(),
          !tab.mainFrameId
            ? rpc(
                'cdp_send',
                {
                  tabId: tab.chromeTabId,
                  method: 'Page.getFrameTree',
                  params: {},
                },
                CDP_ENABLE_TIMEOUT_MS
              )
                .then((tree) => {
                  const frameId = tree?.frameTree?.frame?.id;
                  if (typeof frameId === 'string' && frameId && attached) {
                    tab.mainFrameId = frameId;
                  }
                })
                .catch(() => {})
            : Promise.resolve(),
        ];
        await Promise.all(postEnableTasks);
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
      const wasAttached = attached || attachPromise !== null;
      attachPromise = null;
      attached = false;
      tab.autoAttachEnabled = false;
      tab.focusEmulated = false;
      tab.turboActive = false;
      tab.turboAllowImages = false;
      tab.turboScriptId = null;
      tab.turboTargetHost = '';
      tab.mainFrameId = null;
      tab.lastClipboard = null;
      tab.enabledOopifSessions?.clear();
      tab.oopifSessions?.clear();
      tab.oopifOwnerNodes?.clear();
      invalidateShadowEngine(tab);
      void stopCompositorStream(tab, { skipRemoteStop: true }).catch(() => {});
      tab.inFlightNetwork?.clear();
      if (wasAttached) {
        invalidateRefs(tab.refs, 'detached');
        if (isConnected()) {
          void rpc('cdp_detach', { tabId: tab.chromeTabId }, 3_000).catch(() => {});
        }
        scheduleState();
      }
    };

    const markDetached = () => {
      attachPromise = null;
      attached = false;
      tab.autoAttachEnabled = false;
      tab.focusEmulated = false;
      tab.turboActive = false;
      tab.turboAllowImages = false;
      tab.turboScriptId = null;
      tab.turboTargetHost = '';
      tab.enabledOopifSessions?.clear();
    };

    const isAttached = () => attached;

    return {
      attach,
      send,
      sendToSession,
      detach,
      markDetached,
      isAttached,
      get hasShadowDirtyListener() {
        return isVersionAtLeast(connectedExtensionVersion, '1.2.4');
      },
    };
  };

  const idleDetachBusy = (tab) =>
    tab.agentBusy > 0 || tab.activeRuns > 0 || (tab.queuedMutatingCount || 0) > 0 || Boolean(tab.dialog);

  // Detach chrome.debugger when a Chrome tab sits unused so Chrome drops the
  // debugging banner/overhead without closing the tab or wiping page state.
  const scheduleIdleDetach = (tab) => {
    if (tab.idleDetachTimer) {
      clearTimeout(tab.idleDetachTimer);
      tab.idleDetachTimer = null;
    }
    const unshared = tab.openedBy === 'user' && !tab.sharedByUser;
    const delayMs = unshared ? Math.min(unsharedDetachMs, effectiveIdleDetachMs) : effectiveIdleDetachMs;
    if (!Number.isFinite(delayMs) || delayMs <= 0) return;
    tab.idleDetachTimer = setTimeout(() => {
      tab.idleDetachTimer = null;
      if (!tabs.has(tab.id)) return;
      if (idleDetachBusy(tab)) {
        scheduleIdleDetach(tab);
        return;
      }
      if (tab.cdp?.isAttached?.()) {
        tab.cdp.detach();
      }
    }, delayMs);
    tab.idleDetachTimer.unref?.();
  };

  const markTabActive = (tab) => {
    tab.active = true;
    if (typeof tab.windowId === 'number') {
      for (const other of tabs.values()) {
        if (other !== tab && other.windowId === tab.windowId) {
          other.active = false;
        }
      }
    }
  };

  const removeTabRecord = (tab) => {
    tabs.delete(tab.id);
    chromeToDurangoId.delete(tab.chromeTabId);
    if (tab.idleDetachTimer) {
      clearTimeout(tab.idleDetachTimer);
      tab.idleDetachTimer = null;
    }
    tab.pendingPress = null;
    tab.dialog = null;
    tab.lastClipboard = null;
    invalidateShadowEngine(tab);
    void stopCompositorStream(tab, { skipRemoteStop: true }).catch(() => {});
    tab.inFlightNetwork?.clear();
    tab.focusEmulated = false;
    tab.enabledOopifSessions?.clear();
    tab.secretTaintedNodes?.clear();
    tab.secretTaintedByEval = false;
    for (const [owner, id] of lastTabByOwner) {
      if (id === tab.id) lastTabByOwner.delete(owner);
    }
    for (const waiter of tab.navWaiters) waiter.resolve({ status: 'failed', errorDescription: 'Tab closed', errorCode: -3 });
    tab.navWaiters.clear();
    scheduleState();
  };

  const inheritedAgentOverrides = (raw) => {
    if (!raw?.agentOwned) return null;
    if (typeof raw.openerTabId === 'number') {
      const openerId = chromeToDurangoId.get(raw.openerTabId);
      const opener = openerId ? tabs.get(openerId) : null;
      if (opener && opener.openedBy === 'agent') {
        return {
          openedBy: 'agent',
          ownerKey: opener.ownerKey,
          threadId: opener.threadId,
          agentId: opener.agentId,
          projectPath: opener.projectPath,
          fullAccess: opener.fullAccess,
          controller: raw.controller === 'user' ? 'user' : 'agent',
        };
      }
    }
    if (typeof raw.ownerKey === 'string' && raw.ownerKey) {
      return {
        openedBy: 'agent',
        ownerKey: raw.ownerKey,
        threadId: typeof raw.threadId === 'string' ? raw.threadId : null,
        agentId: typeof raw.agentId === 'string' ? raw.agentId : null,
        projectPath: typeof raw.projectPath === 'string' ? raw.projectPath : null,
        controller: raw.controller === 'user' ? 'user' : 'agent',
      };
    }
    return null;
  };

  const ensureTabWrapper = (raw, overrides = {}) => {
    const existingId = chromeToDurangoId.get(raw.tabId);
    if (existingId && tabs.has(existingId)) {
      const tab = tabs.get(existingId);
      if (typeof raw.url === 'string' && raw.url) tab.url = raw.url;
      if (typeof raw.title === 'string') tab.title = raw.title;
      if (typeof raw.loading === 'boolean') tab.loading = raw.loading;
      if (typeof raw.active === 'boolean') tab.active = raw.active;
      if (typeof raw.windowId === 'number') tab.windowId = raw.windowId;
      if (typeof raw.inAgentWindow === 'boolean') tab.inAgentWindow = raw.inAgentWindow;

      // Apply authoritative ownership overrides (fixes onCreated racing ahead
      // of open_tab returning its authoritative agent ownership).
      const hasOwnershipOverrides =
        overrides.openedBy !== undefined ||
        overrides.ownerKey !== undefined ||
        overrides.threadId !== undefined ||
        overrides.agentId !== undefined ||
        overrides.projectPath !== undefined ||
        overrides.fullAccess !== undefined ||
        overrides.controller !== undefined;

      const effectiveOverrides = hasOwnershipOverrides
        ? overrides
        : tab.openedBy === 'user' && tab.ownerKey === USER_OWNER && raw.agentOwned
          ? inheritedAgentOverrides(raw) || {}
          : {};

      if (effectiveOverrides.openedBy !== undefined) tab.openedBy = effectiveOverrides.openedBy;
      if (effectiveOverrides.ownerKey !== undefined) tab.ownerKey = effectiveOverrides.ownerKey;
      if (effectiveOverrides.threadId !== undefined) tab.threadId = effectiveOverrides.threadId;
      if (effectiveOverrides.agentId !== undefined) tab.agentId = effectiveOverrides.agentId;
      if (effectiveOverrides.projectPath !== undefined) tab.projectPath = effectiveOverrides.projectPath;
      if (effectiveOverrides.fullAccess !== undefined) tab.fullAccess = effectiveOverrides.fullAccess;

      if (tab.openedBy === 'agent') {
        tab.sharedByUser = false;
        if (raw.controller === 'user') {
          tab.controller = 'user';
        } else if (effectiveOverrides.controller === 'user' || effectiveOverrides.controller === 'agent') {
          tab.controller = effectiveOverrides.controller;
        } else if (raw.controller === 'agent') {
          tab.controller = 'agent';
        }
        // Only agent use restarts the countdown: a page that keeps changing its
        // title reports an update every time.
        if (!tab.idleDetachTimer) scheduleIdleDetach(tab);
      } else if (typeof raw.sharedByUser === 'boolean') {
        tab.sharedByUser = raw.sharedByUser;
        if (!raw.sharedByUser) tab.controller = 'user';
        else if (raw.controller === 'agent' || raw.controller === 'user') tab.controller = raw.controller;
      }
      if (tab.controller === 'user') {
        tab.focusEmulated = false;
      }

      scheduleState();
      return tab;
    }

    const inherited =
      overrides.ownerKey === undefined && overrides.openedBy === undefined ? inheritedAgentOverrides(raw) : null;
    const merged = inherited ? { ...inherited, ...overrides } : overrides;

    let id =
      typeof merged.id === 'string' && /^c\d+$/.test(merged.id) && !tabs.has(merged.id)
        ? merged.id
        : `c${nextTabNumber++}`;
    const numMatch = /^c(\d+)$/.exec(id);
    if (numMatch) {
      nextTabNumber = Math.max(nextTabNumber, Number(numMatch[1]) + 1);
    }

    const openedBy = merged.openedBy ?? (raw.agentOwned ? 'agent' : 'user');
    const sharedByUser = openedBy === 'user' ? Boolean(raw.sharedByUser) : false;
    const controller =
      openedBy === 'agent'
        ? raw.controller === 'user'
          ? 'user'
          : (merged.controller ?? (raw.controller === 'agent' ? 'agent' : 'agent'))
        : sharedByUser
          ? raw.controller === 'user'
            ? 'user'
            : (merged.controller ?? 'agent')
          : 'user';

    const tab = {
      id,
      backend: 'chrome',
      chromeTabId: raw.tabId,
      windowId: raw.windowId ?? null,
      inAgentWindow: Boolean(raw.inAgentWindow),
      ownerKey: merged.ownerKey ?? USER_OWNER,
      threadId: merged.threadId ?? null,
      agentId: merged.agentId ?? null,
      projectPath: merged.projectPath ?? null,
      openedBy,
      controller,
      sharedByUser,
      // Never default Chrome tabs (especially user-shared tabs) to fullAccess;
      // derive URL/file policy from the active caller's accessMode/projectPath.
      fullAccess: merged.fullAccess ?? false,
      url: raw.url || 'about:blank',
      title: raw.title || '',
      active: Boolean(raw.active),
      loading: Boolean(raw.loading),
      navEpoch: 0,
      focusEmulated: false,
      queuedMutatingCount: 0,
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
      shadowWorld: null,
      shadowLastTree: null,
      telemetry: createTabTelemetry({ redactString: (text) => redactSecrets(text) }),
      inFlightNetwork: createInFlightNetworkTracker(),
      lastClipboard: null,
      mainFrameId: null,
      autoAttachEnabled: false,
      enabledOopifSessions: new Set(),
      oopifSessions: new Map(),
      oopifOwnerNodes: new Map(),
      secretTaintedNodes: new Map(),
      secretTaintedByEval: false,
      dialog: null,
      pendingPress: null,
      crashed: false,
      agentBusy: 0,
      activeRuns: 0,
      viewport: null,
      lastBlocked: null,
      pendingDownload: null,
      lastDownload: null,
      lastAgentActionAt: 0,
      lastUsedAt: merged.lastUsedAt ?? Date.now(),
      // When the owning thread last finished without using the tab again.
      finishedAt: merged.finishedAt ?? 0,
      createdAt: Date.now(),
      idleDetachTimer: null,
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

    tab.getInFlightNetworkState = () => tab.inFlightNetwork.getState();
    tab.waitForNetworkQuiet = (opts) => tab.inFlightNetwork.waitForQuiet(opts);
    tab.captureFast = async ({ format = 'jpeg', quality = 70, clip = null, preferVisibleTab = false } = {}) =>
      rpc('capture_tab', { tabId: tab.chromeTabId, format, quality, clip, preferVisibleTab }, 10_000);

    tab.ensureAwake = async () => {
      if (tab.controller !== 'agent' || !tabs.has(tab.id) || !isConnected()) return;
      // Only activate tabs inside Durango's dedicated background agent window —
      // NEVER switch tabs or steal focus inside the user's own Chrome window!
      if (tab.inAgentWindow === true && !tab.active) {
        await rpc('activate_tab', { tabId: tab.chromeTabId }, 2_000)
          .then((res) => {
            if (!res?.skippedUserWindow && !res?.skippedUserControlledTab) markTabActive(tab);
          })
          .catch(() => {});
      }
      if (!tab.focusEmulated && tab.cdp.isAttached() && tab.controller === 'agent' && tabs.has(tab.id) && isConnected()) {
        await rpc(
          'cdp_send',
          {
            tabId: tab.chromeTabId,
            method: 'Emulation.setFocusEmulationEnabled',
            params: { enabled: true },
          },
          CDP_ENABLE_TIMEOUT_MS
        )
          .then(() => {
            if (tab.controller === 'agent' && tab.cdp.isAttached()) tab.focusEmulated = true;
          })
          .catch(() => {});
      }
    };

    tab.getConsole = async ({ level, clear = false } = {}) => {
      if (isConnected()) {
        try {
          const res = await rpc(
            'get_telemetry',
            { tabId: tab.chromeTabId, kind: 'console', level, clear },
            3_000
          );
          if (Array.isArray(res?.entries)) {
            const local = tab.telemetry.getConsole({ level, clear });
            if (local.length === 0) return res.entries;
            if (res.entries.length === 0) return local;
            return [...res.entries, ...local].sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
          }
        } catch (error) {
          if (!/unknown method/i.test(String(error?.message || error))) throw error;
        }
      }
      return tab.telemetry.getConsole({ level, clear });
    };

    const scrubNetworkEntry = (entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const next = {
        ...entry,
        url: sanitizeCapturedUrl(entry.url || '', { redactString: (text) => redactSecrets(text) }),
      };
      if (next.jsonBody !== undefined) {
        next.jsonBody = redactJsonSecrets(next.jsonBody, { redactString: (text) => redactSecrets(text) });
      }
      if (typeof next.textBody === 'string') {
        next.textBody = redactSecrets(next.textBody);
      }
      if (typeof next.bodyUnavailableDetail === 'string' && next.bodyUnavailableDetail) {
        next.bodyUnavailableDetail = redactSecrets(next.bodyUnavailableDetail);
      }
      return redactSecrets(next);
    };

    tab.getNetworkPageEpoch = () =>
      typeof tab.networkPageEpoch === 'number' && Number.isFinite(tab.networkPageEpoch)
        ? Math.max(tab.networkPageEpoch, tab.telemetry.getPageEpoch())
        : tab.telemetry.getPageEpoch();

    tab.getNetwork = async ({ failedOnly = false, clear = false, includeBody = false, requestId = null } = {}) => {
      const targetReqId = requestId !== null && requestId !== undefined ? String(requestId).trim() : '';
      if (isConnected()) {
        try {
          const rpcParams = {
            tabId: tab.chromeTabId,
            kind: 'network',
            failedOnly,
            clear,
            ...(includeBody ? { includeBody: true } : {}),
            ...(targetReqId ? { requestId: targetReqId } : {}),
          };
          const res = await rpc('get_telemetry', rpcParams, 5_000);
          if (typeof res?.pageEpoch === 'number' && Number.isFinite(res.pageEpoch)) {
            tab.networkPageEpoch = res.pageEpoch;
          }
          if (Array.isArray(res?.entries)) {
            const apiIdx = tab.telemetry.getApiIndex?.();
            if (apiIdx) {
              for (const entry of res.entries) {
                if (!entry || typeof entry !== 'object') continue;
                const safeHeaders = {};
                if (entry.contentType) safeHeaders['content-type'] = entry.contentType;
                if (Array.isArray(entry.csrfHeaderNames)) {
                  for (const h of entry.csrfHeaderNames) {
                    if (typeof h === 'string' && h.trim()) safeHeaders[h.trim()] = '1';
                  }
                }
                apiIdx.recordRequest({
                  method: entry.method || 'GET',
                  url: entry.url || '',
                  type: entry.type || '',
                  requestHeaders: safeHeaders,
                  postData: entry.graphqlOperation
                    ? JSON.stringify({ operationName: entry.graphqlOperation })
                    : null,
                  pageEpoch: entry.pageEpoch ?? tab.networkPageEpoch ?? null,
                });
                if (typeof entry.status === 'number' || entry.mimeType || entry.jsonShape) {
                  apiIdx.recordResponse({
                    method: entry.method || 'GET',
                    url: entry.url || '',
                    status: typeof entry.status === 'number' ? entry.status : null,
                    mimeType: entry.mimeType || '',
                    jsonShape: entry.jsonShape ?? null,
                  });
                }
              }
            }
            const local = tab.telemetry.getNetwork({ failedOnly, clear });
            const combined =
              local.length === 0
                ? res.entries
                : res.entries.length === 0
                  ? local
                  : [...res.entries, ...local].sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
            return combined.map(scrubNetworkEntry);
          }
        } catch (error) {
          if (!/unknown method/i.test(String(error?.message || error))) throw error;
        }
      }
      return tab.telemetry.getNetwork({ failedOnly, clear }).map(scrubNetworkEntry);
    };

    tab.getApiEndpoints = (opts = {}) => tab.telemetry.listApiEndpoints?.(opts) ?? [];
    tab.getCsrfHints = (origin) => tab.telemetry.getCsrfHints?.(origin || tab.url) ?? [];

    tab.waitForLoadSettle = (maxMs = 2_000) => {
      if (!tab.loading) return Promise.resolve();
      const timeoutMs = Math.max(0, Number(maxMs) || 0);
      if (timeoutMs <= 0) return Promise.resolve();
      const { promise } = waitForChromeNavigation(tab, { waitUntil: 'load', timeoutMs });
      return promise.then(() => {});
    };

    tab.cdp = createChromeTabCdp(tab);
    tabs.set(id, tab);
    chromeToDurangoId.set(raw.tabId, id);
    if (openedBy === 'agent') scheduleIdleDetach(tab);
    scheduleState();
    return tab;
  };

  const syncTabs = (rawTabs, { profileId = activeProfileId } = {}) => {
    const now = Date.now();
    pruneDisconnectedRegistry(now);
    const seenChromeIds = new Set();
    for (const raw of Array.isArray(rawTabs) ? rawTabs : []) {
      if (typeof raw?.tabId !== 'number') continue;
      seenChromeIds.add(raw.tabId);
      const savedKey = registryKey(profileId, raw.tabId);
      const saved = disconnectedTabRegistry.get(savedKey);
      let overrides = {};
      if (saved && saved.expiresAt > now) {
        disconnectedTabRegistry.delete(savedKey);
        const restoredController =
          saved.openedBy === 'agent'
            ? raw.controller === 'user'
              ? 'user'
              : raw.controller === 'agent'
                ? 'agent'
                : saved.controller
            : raw.sharedByUser
              ? raw.controller === 'user'
                ? 'user'
                : 'agent'
              : 'user';
        overrides = {
          id: saved.id,
          ownerKey: saved.ownerKey,
          threadId: saved.threadId,
          agentId: saved.agentId,
          projectPath: saved.projectPath,
          openedBy: saved.openedBy,
          controller: restoredController,
          fullAccess: saved.fullAccess,
          lastUsedAt: saved.lastUsedAt,
          finishedAt: saved.finishedAt,
        };
      } else if (raw.agentOwned && !chromeToDurangoId.has(raw.tabId)) {
        // Left over from before the app restarted: no thread is using it.
        overrides = { ...inheritedAgentOverrides(raw), finishedAt: now };
      }
      const tab = ensureTabWrapper(raw, overrides);
      if (tab.openedBy === 'agent' && tab.ownerKey && tab.ownerKey !== USER_OWNER) {
        lastTabByOwner.set(tab.ownerKey, tab.id);
      }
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
      graceTimer: null,
    };
    const promise = new Promise((resolve) => {
      waiter.resolve = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(waiter.graceTimer);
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
          clearTimeout(waiter.graceTimer);
          tab.navWaiters.delete(waiter);
        }
      },
    };
  };

  const notifyNavigationEvent = (tab, kind) => {
    for (const waiter of [...tab.navWaiters]) {
      if (waiter.waitUntil === 'auto' && kind !== 'load') {
        // `committed` drops what the outgoing page reported.
        clearTimeout(waiter.graceTimer);
        if (kind === 'domcontentloaded') {
          waiter.graceTimer = setTimeout(() => waiter.resolve({ status: 'interactive' }), NAV_LOAD_GRACE_MS);
        }
      } else if (waiter.waitUntil === 'domcontentloaded' && (kind === 'domcontentloaded' || kind === 'load')) {
        waiter.resolve({ status: 'loaded' });
      } else if (waiter.waitUntil !== 'domcontentloaded' && kind === 'load') {
        waiter.resolve({ status: 'loaded' });
      }
    }
  };

  const loadUrl = async (
    tab,
    rawUrl,
    { waitUntil = 'auto', timeoutMs, caller = null, turbo, allowImages = false, signal } = {}
  ) => {
    const url = normalizeBrowserUrl(rawUrl);
    const fullAccess =
      caller?.accessMode !== undefined ? caller.accessMode === 'full-access' : Boolean(tab.fullAccess);
    const projectPath = caller?.projectPath ?? tab.projectPath ?? null;
    const verdict = checkBrowserUrl(url, { projectPath, topLevel: true, fullAccess });
    if (!verdict.ok) throw new Error(verdict.reason);
    const timeout = navigationTimeout(timeoutMs);
    await tab.cdp.attach().catch(() => {});
    if (turbo === true) {
      await enableTurboMode(tab, { allowImages: allowImages === true, targetUrl: url }).catch(() => {});
    } else if (turbo === false && tab.turboActive) {
      await disableTurboMode(tab).catch(() => {});
    }
    const useTurboSettle = turbo === true && waitUntil !== 'none';
    const waiter = waitForChromeNavigation(tab, {
      waitUntil: useTurboSettle ? 'domcontentloaded' : waitUntil,
      timeoutMs: timeout,
    });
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
    if (useTurboSettle && (result.status === 'loaded' || result.status === 'ok')) {
      await waitForTurboLandmark(tab, { timeoutMs: Math.min(timeout, 4_000), signal }).catch(() => {});
    }
    tab.loading = result.status === 'interactive';
    return describeNavigation(tab, result, timeout);
  };

  const navigateHistory = async (tab, action, { waitUntil = 'auto', timeoutMs } = {}) => {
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
      tab.loading = result.status === 'interactive';
      return describeNavigation(tab, result, timeout);
    }
    if (action === 'reload') {
      const waiter = waitForChromeNavigation(tab, { waitUntil, timeoutMs: timeout });
      tab.loading = true;
      await tab.cdp.send('Page.reload', {});
      const result = await waiter.promise;
      tab.loading = result.status === 'interactive';
      return describeNavigation(tab, result, timeout);
    }
    return { ok: false, text: '`action` must be back, forward or reload.' };
  };

  // ---- Incoming event handling ---------------------------------------------

  const handleMessage = (message, sourceSocket = activeSocket) => {
    if (!message || typeof message !== 'object') return;
    // Ignore messages from non-active sockets unless it's a hello handshake
    // (which is handled inside attachSocket before promotion).
    if (sourceSocket && activeSocket && sourceSocket !== activeSocket) return;

    // RPC reply
    if (message.id !== undefined && pendingRpc.has(message.id)) {
      const entry = pendingRpc.get(message.id);
      pendingRpc.delete(message.id);
      clearTimeout(entry.timer);
      clearTimeout(entry.dropTimer);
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
      const profileId =
        typeof message.profileId === 'string' && message.profileId.trim()
          ? message.profileId.trim()
          : activeProfileId || 'default';
      activeProfileId = profileId;
      connectedExtensionVersion =
        typeof message.version === 'string' && message.version.trim() ? message.version.trim() : null;
      syncTabs(message.tabs, { profileId });
      wsServer?.dropClient(1000, 'Session rotated');
      const nextWsToken = rotateWsToken();
      try {
        const ack = {
          event: 'hello_ack',
          ok: true,
          profileId,
          ...(wsServer?.port ? { wsPort: wsServer.port, wsToken: nextWsToken } : {}),
        };
        activeSocket?.write(`${JSON.stringify(ack)}\n`);
      } catch {}
      scheduleState();
      return;
    }

    if (event === 'recorded_playbook') {
      const requestId = typeof message.requestId === 'string' ? message.requestId : null;
      const rawName = String(message.name || message.title || 'Recorded Flow').trim() || 'Recorded Flow';
      const rawOrigin = String(message.origin || message.startUrl || '').trim();
      const cleanStartUrl = message.startUrl
        ? sanitizeCapturedUrl(String(message.startUrl), { redactString: (text) => redactSecrets(text) })
        : '';
      const rawSteps = Array.isArray(message.steps) ? message.steps : [];
      const compiled = compileTrajectoryToPlaybook({
        name: rawName,
        description: cleanStartUrl ? `Recorded in Chrome on ${cleanStartUrl}` : 'Recorded in Chrome extension',
        origin: rawOrigin,
        steps: rawSteps,
      });
      if (!compiled.ok || !compiled.playbook) {
        sendBridgeMessage({
          event: 'recorded_playbook_ack',
          requestId,
          ok: false,
          reason: compiled.reason || 'compile_failed',
          error: compiled.message || 'Could not compile recorded flow into a playbook.',
        });
        return;
      }
      void savePlaybook(compiled.playbook)
        .then((saved) => {
          sendBridgeMessage({
            event: 'recorded_playbook_ack',
            requestId,
            ok: true,
            id: saved.id,
            name: saved.name,
            stepCount: Array.isArray(saved.steps) ? saved.steps.length : 0,
          });
          emit('browser:playbooksChanged', { id: saved.id, action: 'recorded' });
        })
        .catch((error) => {
          sendBridgeMessage({
            event: 'recorded_playbook_ack',
            requestId,
            ok: false,
            error: error?.message || String(error),
          });
        });
      return;
    }

    if (event === 'net_activity') {
      const id = chromeToDurangoId.get(message.tabId);
      const tab = id ? tabs.get(id) : null;
      if (tab) {
        const apiIdx = tab.telemetry.getApiIndex?.();
        if (message.phase === 'start') {
          tab.inFlightNetwork.onRequestStart(message.requestId, message.type, message.url);
          if (apiIdx && typeof message.url === 'string' && message.url) {
            const safeHeaders = {};
            if (typeof message.contentType === 'string' && message.contentType) {
              safeHeaders['content-type'] = message.contentType;
            }
            if (Array.isArray(message.csrfHeaderNames)) {
              for (const h of message.csrfHeaderNames) {
                if (typeof h === 'string' && h.trim()) safeHeaders[h.trim()] = '1';
              }
            }
            apiIdx.recordRequest({
              method: message.method || 'GET',
              url: message.url,
              type: message.type || '',
              requestHeaders: safeHeaders,
              postData:
                typeof message.graphqlOperation === 'string' && message.graphqlOperation
                  ? JSON.stringify({ operationName: message.graphqlOperation })
                  : null,
              pageEpoch: tab.networkPageEpoch ?? tab.telemetry.getPageEpoch(),
            });
          }
        } else if (message.phase === 'end') {
          tab.inFlightNetwork.onRequestEnd(message.requestId);
          if (apiIdx && typeof message.url === 'string' && message.url && (typeof message.status === 'number' || message.mimeType)) {
            apiIdx.recordResponse({
              method: message.method || 'GET',
              url: message.url,
              status: typeof message.status === 'number' ? message.status : null,
              mimeType: message.mimeType || '',
            });
          }
        }
      }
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
          tab.navEpoch = (tab.navEpoch ?? 0) + 1;
        }
        scheduleState();
      }
      return;
    }

    if (event === 'tab_activated') {
      const targetChromeId = message.tabId;
      const targetId = chromeToDurangoId.get(targetChromeId);
      const targetTab = targetId ? tabs.get(targetId) : null;
      const winId = typeof message.windowId === 'number' ? message.windowId : targetTab?.windowId;
      for (const tab of tabs.values()) {
        if (tab.chromeTabId === targetChromeId) {
          tab.active = true;
        } else if (typeof winId === 'number' && tab.windowId === winId) {
          tab.active = false;
        }
      }
      scheduleState();
      return;
    }

    if (event === 'tab_controller_changed') {
      const id = chromeToDurangoId.get(message.tabId);
      const tab = id ? tabs.get(id) : null;
      if (tab) {
        tab.controller = message.controller === 'user' ? 'user' : 'agent';
        if (tab.controller === 'user') {
          const wasFocusEmulated = tab.focusEmulated;
          tab.focusEmulated = false;
          void stopCompositorStream(tab, { skipRemoteStop: true }).catch(() => {});
          if (tab.turboActive) {
            void disableTurboMode(tab).catch(() => {});
          }
          if (wasFocusEmulated && tab.cdp.isAttached() && isConnected()) {
            void rpc(
              'cdp_send',
              {
                tabId: tab.chromeTabId,
                method: 'Emulation.setFocusEmulationEnabled',
                params: { enabled: false },
              },
              2_000
            ).catch(() => {});
          }
        }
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
        if (tab.controller === 'user' || !tab.sharedByUser) {
          const wasFocusEmulated = tab.focusEmulated;
          tab.focusEmulated = false;
          void stopCompositorStream(tab, { skipRemoteStop: true }).catch(() => {});
          if (tab.turboActive) {
            void disableTurboMode(tab).catch(() => {});
          }
          if (wasFocusEmulated && tab.cdp.isAttached() && isConnected()) {
            void rpc(
              'cdp_send',
              {
                tabId: tab.chromeTabId,
                method: 'Emulation.setFocusEmulationEnabled',
                params: { enabled: false },
              },
              2_000
            ).catch(() => {});
          }
        }
        if (!tab.sharedByUser) {
          for (const [owner, tabId] of lastTabByOwner) {
            if (tabId === tab.id) lastTabByOwner.delete(owner);
          }
        }
        scheduleState();
      }
      return;
    }

    if (event === 'cdp_detached') {
      const id = chromeToDurangoId.get(message.tabId);
      const tab = id ? tabs.get(id) : null;
      if (tab) {
        if (tab.idleDetachTimer) {
          clearTimeout(tab.idleDetachTimer);
          tab.idleDetachTimer = null;
        }
        tab.cdp.markDetached();
        tab.autoAttachEnabled = false;
        tab.focusEmulated = false;
        tab.turboActive = false;
        tab.turboAllowImages = false;
        tab.turboScriptId = null;
        tab.turboTargetHost = '';
        tab.mainFrameId = null;
        tab.lastClipboard = null;
        tab.enabledOopifSessions.clear();
        tab.oopifSessions.clear();
        tab.oopifOwnerNodes.clear();
        tab.dialog = null;
        invalidateShadowEngine(tab);
        void stopCompositorStream(tab, { skipRemoteStop: true }).catch(() => {});
        tab.inFlightNetwork?.clear();
        invalidateRefs(tab.refs, 'detached');
        if (message.reason === 'canceled_by_user') {
          tab.controller = 'user';
        }
        scheduleState();
      }
      return;
    }

    if (event === 'cdp_event') {
      const id = chromeToDurangoId.get(message.tabId);
      const tab = id ? tabs.get(id) : null;
      if (!tab) return;
      const { method, params = {}, sessionId = null } = message;
      if (method === 'Page.screencastFrame' && !sessionId) {
        handleScreencastFrame(tab, params);
        return;
      }
      if (method === 'Runtime.bindingCalled' && !sessionId && params?.name === SHADOW_NOTIFY_BINDING) {
        if (
          !tab.shadowWorld?.contextId ||
          !params?.executionContextId ||
          params.executionContextId === tab.shadowWorld.contextId
        ) {
          markShadowEngineDirty(tab);
        }
        return;
      }
      if (method === 'Runtime.bindingCalled' && !sessionId && params?.name === CLIPBOARD_BINDING_NAME) {
        if (tab.controller !== 'agent') return;
        const captured = parseClipboardBindingPayload(params?.payload, {
          redactString: (text) => redactSecrets(text),
        });
        if (captured) {
          tab.lastClipboard = captured;
        }
        return;
      }
      if (method === 'Page.frameRequestedNavigation' && !sessionId) {
        if (!tab.mainFrameId || !params.frameId || params.frameId === tab.mainFrameId) {
          tab.navEpoch = (tab.navEpoch ?? 0) + 1;
        }
      } else if (method === 'Page.frameStartedLoading' && !sessionId) {
        if (!tab.mainFrameId || !params.frameId || params.frameId === tab.mainFrameId) {
          tab.loading = true;
          tab.navEpoch = (tab.navEpoch ?? 0) + 1;
        }
      } else if (method === 'Page.frameStoppedLoading' && !sessionId) {
        if (!tab.mainFrameId || !params.frameId || params.frameId === tab.mainFrameId) {
          tab.loading = false;
          notifyNavigationEvent(tab, 'load');
          scheduleState();
        }
      } else if (method === 'Page.frameNavigated' && !sessionId && !params.frame?.parentId) {
        if (typeof params.frame?.id === 'string' && params.frame.id) tab.mainFrameId = params.frame.id;
        if (typeof params.frame?.url === 'string') tab.url = params.frame.url;
        notifyNavigationEvent(tab, 'committed');
        tab.navEpoch = (tab.navEpoch ?? 0) + 1;
        tab.telemetry.markNavigation({
          frameId: params.frame?.id ?? null,
          loaderId: params.frame?.loaderId ?? null,
        });
        if (tab.pendingPress) tab.pendingPress.cancel = true;
        tab.enabledOopifSessions.clear();
        tab.oopifSessions.clear();
        tab.oopifOwnerNodes.clear();
        tab.secretTaintedNodes?.clear();
        tab.secretTaintedByEval = false;
        tab.lastClipboard = null;
        invalidateShadowEngine(tab);
        clearCompositorFrames(tab);
        tab.inFlightNetwork?.clear();
        invalidateRefs(tab.refs, 'navigation');
        scheduleState();
      } else if (method === 'Page.navigatedWithinDocument' && !sessionId) {
        if (typeof params.url === 'string' && params.url) {
          let isMainFrameNav = true;
          if (tab.mainFrameId && params.frameId && params.frameId !== tab.mainFrameId) {
            isMainFrameNav = false;
          } else if (!tab.mainFrameId && typeof tab.url === 'string' && /^https?:\/\//i.test(tab.url)) {
            try {
              const curOrigin = new URL(tab.url).origin;
              const nextOrigin = new URL(params.url).origin;
              if (curOrigin !== nextOrigin) isMainFrameNav = false;
            } catch {
              isMainFrameNav = false;
            }
          }
          if (isMainFrameNav) {
            tab.url = params.url;
            noteSameDocumentNavigation(tab);
            clearCompositorFrames(tab);
            scheduleState();
          }
        }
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
        tab.inFlightNetwork.onRequestStart(params?.requestId, params?.type, params?.request?.url);
      } else if (method === 'Network.responseReceived') {
        tab.telemetry.recordNetworkResponse(params);
      } else if (method === 'Network.loadingFinished') {
        tab.inFlightNetwork.onRequestEnd(params?.requestId);
      } else if (method === 'Network.loadingFailed') {
        tab.telemetry.recordNetworkFailed(params);
        tab.inFlightNetwork.onRequestEnd(params?.requestId);
      } else if (method === 'Target.attachedToTarget') {
        if (params?.sessionId && params?.targetInfo) {
          tab.oopifSessions.set(params.sessionId, {
            targetId: params.targetInfo.targetId,
            type: params.targetInfo.type,
            url: params.targetInfo.url || '',
            parentSessionId: sessionId || null,
          });
        }
      } else if (method === 'Target.detachedFromTarget') {
        if (params?.sessionId) {
          tab.enabledOopifSessions.delete(params.sessionId);
          tab.oopifSessions.delete(params.sessionId);
          tab.oopifOwnerNodes.delete(params.sessionId);
        }
      }
    }
  };

  // ---- Socket attachment & server lifecycle --------------------------------

  const promoteAuthenticatedSocket = (socket, helloMessage) => {
    const incomingProfileId =
      typeof helloMessage.profileId === 'string' && helloMessage.profileId.trim()
        ? helloMessage.profileId.trim()
        : 'default';

    // Do not allow a second Chrome profile to silently hijack an active
    // connection from another profile.
    if (activeSocket && !activeSocket.destroyed && activeSocket !== socket) {
      if (activeProfileId && incomingProfileId !== activeProfileId) {
        try {
          socket.write(
            `${JSON.stringify({
              event: 'hello_ack',
              ok: false,
              error: 'Another Chrome profile is already connected to Durango Code.',
            })}\n`
          );
        } catch {}
        try {
          socket.end();
          socket.destroy();
        } catch {}
        return false;
      }
      // Same profile reconnecting (e.g. MV3 service worker restart): preserve
      // ownership state across the handoff before closing the stale socket.
      const previous = activeSocket;
      snapshotTabsForReconnect(activeProfileId);
      wsServer?.dropClient(1000, 'Replaced by newer connection');
      activeSocket = null;
      connectedExtensionVersion = null;
      rejectAllPending('Replaced by a newer Chrome extension connection.');
      try {
        previous.destroy();
      } catch {}
    }

    activeSocket = socket;
    activeProfileId = incomingProfileId;
    connectedExtensionVersion =
      typeof helloMessage.version === 'string' && helloMessage.version.trim()
        ? helloMessage.version.trim()
        : null;
    syncTabs(helloMessage.tabs, { profileId: incomingProfileId });
    wsServer?.dropClient(1000, 'Session rotated');
    const nextWsToken = rotateWsToken();
    try {
      const ack = {
        event: 'hello_ack',
        ok: true,
        profileId: incomingProfileId,
        ...(wsServer?.port ? { wsPort: wsServer.port, wsToken: nextWsToken } : {}),
      };
      socket.write(`${JSON.stringify(ack)}\n`);
    } catch {}
    scheduleState();
    return true;
  };

  const attachSocket = (socket) => {
    let authenticated = false;
    let promoted = false;
    const decoder = new StringDecoder('utf8');
    let buffer = '';

    const authTimer = setTimeout(() => {
      if (!authenticated && !socket.destroyed) {
        try {
          socket.write(`${JSON.stringify({ event: 'auth_error', error: 'Authentication timeout' })}\n`);
        } catch {}
        socket.destroy();
      }
    }, AUTH_HANDSHAKE_TIMEOUT_MS);
    authTimer.unref?.();

    const failUnauthorized = (error = 'Unauthorized') => {
      clearTimeout(authTimer);
      try {
        socket.write(`${JSON.stringify({ event: 'auth_error', error })}\n`);
      } catch {}
      try {
        socket.destroy();
      } catch {}
    };

    const dispatchParsed = (parsed) => {
      if (!parsed || typeof parsed !== 'object') return;
      if (!authenticated) {
        if (parsed.event === 'auth' && constantTimeEqual(parsed.token, expectedAuthToken)) {
          authenticated = true;
          clearTimeout(authTimer);
          return;
        }
        failUnauthorized('Missing or invalid bridge auth token.');
        return;
      }
      if (!promoted) {
        if (parsed.event === 'hello') {
          promoted = promoteAuthenticatedSocket(socket, parsed);
          return;
        }
        // Authenticated client sent a non-hello frame before hello (e.g. legacy
        // test or ping): promote with default profile only if no other profile
        // is already connected.
        if (activeSocket && !activeSocket.destroyed && activeSocket !== socket) {
          failUnauthorized('Another Chrome profile is already connected to Durango Code.');
          return;
        }
        activeSocket = socket;
        activeProfileId = activeProfileId || 'default';
        promoted = true;
        scheduleState();
      }
      handleMessage(parsed, socket);
    };

    const processLines = () => {
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch {
            idx = buffer.indexOf('\n');
            continue;
          }
          dispatchParsed(parsed);
          if (socket.destroyed) return;
        }
        idx = buffer.indexOf('\n');
      }
      if (buffer.length > MAX_INCOMING_LINE_CHARS) {
        socket.destroy();
      }
    };

    socket.on('data', (chunk) => {
      buffer += decoder.write(chunk);
      processLines();
    });

    socket.on('end', () => {
      const tail = decoder.end();
      if (tail) {
        buffer += tail;
        processLines();
      }
    });

    const onEnd = () => {
      clearTimeout(authTimer);
      if (activeSocket === socket) {
        snapshotTabsForReconnect(activeProfileId);
        wsServer?.dropClient(1000, 'Native Messaging disconnected');
        rotateWsToken();
        activeSocket = null;
        activeProfileId = null;
        connectedExtensionVersion = null;
        rejectAllPending('The Durango Chrome Extension disconnected.');
        for (const tab of [...tabs.values()]) {
          removeTabRecord(tab);
        }
        scheduleState();
      }
    };
    socket.on('close', onEnd);
    socket.on('error', onEnd);
  };

  wsServer = createChromeWsServer({
    authToken: wsToken,
    expectedExtensionIds: effectiveAllowedExtensionIds,
    onAuthenticated: ({ profileId }) => {
      if (!isConnected() || !activeProfileId || !profileId || profileId !== activeProfileId) {
        return false;
      }
      scheduleState();
      return true;
    },
    onMessage: (message) => {
      handleMessage(message, null);
    },
    onClose: () => {
      // Only WS dropped; Native Messaging socket may still be alive. Give in-flight
      // WS-sent RPCs a brief grace window in case a reply was already written onto
      // the Native Messaging fallback channel, then reject instead of hanging 15s.
      for (const [id, entry] of pendingRpc.entries()) {
        if (entry.transport === 'ws' && !entry.dropTimer) {
          entry.dropTimer = setTimeout(() => {
            if (!pendingRpc.has(id)) return;
            pendingRpc.delete(id);
            clearTimeout(entry.timer);
            entry.reject(
              new Error(`Chrome extension WebSocket disconnected while awaiting RPC "${entry.method}".`)
            );
          }, WS_DROP_RPC_GRACE_MS);
          entry.dropTimer.unref?.();
        }
      }
      scheduleState();
    },
  });

  const start = async () => {
    if (server || !socketPath) return;
    if (process.platform !== 'win32') {
      await ensureVerifiedOwnerDir(path.dirname(socketPath));
      await fs.unlink(socketPath).catch(() => {});
    }
    await wsServer.start();
    const nextServer = net.createServer(attachSocket);
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => reject(error);
        nextServer.once('error', onError);
        nextServer.listen(socketPath, () => {
          nextServer.off('error', onError);
          nextServer.on('error', (error) => console.error('Chrome bridge server error:', error));
          resolve();
        });
      });
    } catch (error) {
      await wsServer.close().catch(() => {});
      throw error;
    }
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
      if (tab.idleDetachTimer) clearTimeout(tab.idleDetachTimer);
      tab.inFlightNetwork?.clear();
    }
    tabs.clear();
    chromeToDurangoId.clear();
    disconnectedTabRegistry.clear();
    activeProfileId = null;
    connectedExtensionVersion = null;
    await wsServer?.close().catch(() => {});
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
    if (tab.threadId === caller?.threadId) tab.finishedAt = 0;
    const key = ownerKeyFor(caller);
    if (key && (tab.ownerKey === key || (tab.openedBy === 'user' && tab.sharedByUser))) {
      lastTabByOwner.set(key, tab.id);
    }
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
    if (mutating) {
      tab.queuedMutatingCount = (tab.queuedMutatingCount || 0) + 1;
    }
    const checkAccess = () => {
      if (!tabs.has(tab.id)) throw new Error(`Tab ${tab.id} was closed.`);
      if (!isConnected()) throw new Error('The Durango Chrome Extension disconnected.');
      const access = checkTabAccess(tab, caller, { mutating, parents });
      if (!access.ok) throw new Error(access.reason);
    };
    const job = async () => {
      tab.activeRuns += 1;
      try {
        checkAccess();
        if (mutating) {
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
          if (tabs.has(tab.id)) scheduleIdleDetach(tab);
        }
      } finally {
        tab.activeRuns -= 1;
        if (mutating) {
          tab.queuedMutatingCount = Math.max(0, (tab.queuedMutatingCount || 1) - 1);
        }
      }
    };
    const result = tab.queue.then(job, job);
    tab.queue = result.catch(() => {});
    return result;
  };

  const openTabForAgent = async (
    caller,
    { url, waitUntil = 'auto', timeoutMs, turbo, allowImages = false, signal } = {}
  ) => {
    if (!isConnected()) {
      throw new Error(
        'The Durango Chrome Extension is not connected. Open Settings → Computer Use → Browser use to install the Native Host and load the Durango Chrome Extension in Chrome.'
      );
    }
    const ownerKey = ownerKeyFor(caller);
    const targetUrl = url ? normalizeBrowserUrl(url) : 'about:blank';
    const fullAccess = (caller.accessMode ?? 'full-access') === 'full-access';
    const verdict = checkBrowserUrl(targetUrl, {
      projectPath: caller.projectPath ?? null,
      topLevel: true,
      fullAccess,
    });
    if (!verdict.ok) throw new Error(verdict.reason);

    const checkLimits = () =>
      checkTabLimits([...tabs.values()].filter((t) => t.openedBy === 'agent'), ownerKey, { place: 'Chrome' });
    let limits = checkLimits();
    if (limits.full) {
      const leftover = pickEvictableChromeTab(tabs.values(), { idleMs: idleCloseMs });
      if (leftover) {
        await closeTab(leftover).catch(() => {});
        limits = checkLimits();
      }
    }
    if (!limits.ok) throw new Error(limits.reason);

    const res = await rpc('open_tab', {
      url: 'about:blank',
      active: false,
      ownerKey,
      threadId: caller.threadId,
      agentId: caller.agentId ?? null,
      projectPath: caller.projectPath ?? null,
    });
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
      return { tab, text: `Opened Chrome tab ${tab.id} (blank, in Durango's background Chrome window).` };
    }
    try {
      const navigation = await runOnTab(
        tab,
        caller,
        () => loadUrl(tab, targetUrl, { waitUntil, timeoutMs, caller, turbo, allowImages, signal }),
        { mutating: true }
      );
      return { tab, text: `Opened Chrome tab ${tab.id}. ${navigation.text}`, ok: navigation.ok };
    } catch (error) {
      return { tab, text: `Opened Chrome tab ${tab.id}, but: ${error?.message ?? error}`, ok: false };
    }
  };

  const closeTab = async (tab) => {
    if (!tab) return;
    if (tab.openedBy !== 'agent') {
      throw new Error(
        `Refusing to close user Chrome tab ${tab.id}. Only agent-opened tabs can be closed with browser_close; ask the user to click Revoke in the Durango Chrome extension popup instead.`
      );
    }
    if (!isConnected()) {
      throw new Error('The Durango Chrome Extension is not connected.');
    }
    const chromeTabId = tab.chromeTabId;
    // Await extension confirmation before removing the local wrapper so errors
    // from chrome.tabs.remove propagate cleanly.
    await rpc('close_tab', { tabId: chromeTabId }, 5_000);
    if (tabs.has(tab.id)) removeTabRecord(tab);
  };

  const closeThreadTabs = ({ threadId, finished = false } = {}) => {
    // Keep Chrome tabs open when a thread merely finishes a turn (`finished: true`):
    // signed-in Chrome flows routinely pause for CAPTCHAs, logins, confirmations,
    // or payments, and closing the last agent tab would close the Chrome window
    // and lose unsaved progress. Only close agent-opened Chrome tabs when the
    // thread itself is deleted (`finished: false`). A finished thread's tabs only
    // make room for new ones at the tab limit (`pickEvictableChromeTab`).
    if (finished) {
      for (const tab of tabs.values()) {
        if (tab.openedBy === 'agent' && tab.threadId === threadId) tab.finishedAt ||= Date.now();
      }
      return { ok: true };
    }
    for (const tab of [...tabs.values()]) {
      // Never auto-close user Chrome tabs.
      if (tab.openedBy === 'user') continue;
      if (tab.threadId !== threadId) continue;
      void closeTab(tab).catch(() => {});
    }
    return { ok: true };
  };

  const getCookiesForOriginWithMeta = async (origin, { urls } = {}) => {
    const raw = String(origin ?? '').trim();
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error('getCookiesForOrigin requires a valid http(s) origin.');
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      throw new Error('getCookiesForOrigin requires a valid http(s) origin.');
    }
    if (!isConnected()) return { cookies: [], note: 'disconnected' };
    const rpcParams = { origin: parsed.origin };
    if (Array.isArray(urls) && urls.length > 0) {
      const validUrls = urls
        .map((u) => String(u ?? '').trim())
        .filter((u) => {
          try {
            return new URL(u).origin === parsed.origin;
          } catch {
            return false;
          }
        });
      if (validUrls.length > 0) rpcParams.urls = validUrls;
    }
    const res = await rpc('get_domain_cookies', rpcParams, 5_000);
    return {
      cookies: Array.isArray(res?.cookies) ? res.cookies : [],
      note: typeof res?.note === 'string' && res.note ? res.note : null,
    };
  };

  const getCookiesForOrigin = async (origin, opts = {}) => {
    const res = await getCookiesForOriginWithMeta(origin, opts);
    return res.cookies;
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
    authToken: expectedAuthToken,
    get wsPort() {
      return wsServer?.port ?? null;
    },
    isWsConnected: () => Boolean(wsServer?.isConnected()),
    tabs,
    get parents() {
      return parents;
    },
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
    getCookiesForOrigin,
    getCookiesForOriginWithMeta,
    setThreadParents,
  };
};
