// Unit & regression tests for the Durango Chrome Extension, Native Messaging
// host shim, main-process Chrome bridge, unified CDP actions, security
// boundaries, and multi-provider routing.
//
//   node --no-warnings scripts/test-chrome-bridge.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  DURANGO_CHROME_EXTENSION_ID,
  DURANGO_CHROME_WEB_STORE_EXTENSION_ID,
  MAX_HOST_TO_EXTENSION_BYTES,
  NATIVE_HOST_NAME,
  buildNativeHostManifest,
  chromeNativeMessagingManifestDirs,
  createChromeBridge,
  detectInstalledChromeExtension,
  detectInstalledChromeExtensionAsync,
  ensureChromeBridgeAuthToken,
  ensureVerifiedOwnerDir,
  extensionIdFromPublicKey,
  getAllowedChromeExtensionIds,
  getChromeExtensionStatus,
  getChromeExtensionStatusAsync,
  installChromeNativeHost,
  resolveChromeBridgeSocketPath,
  resolveChromeWebStoreUrl,
  resolveStableChromeExtensionDir,
  shouldAutoInstallChromeNativeHost,
  supportedChromiumBrowsers,
} from '../src/main/browser/chrome-bridge.js';
import { createBrowserReplManager } from '../src/main/browser/repl.js';
import { createChromeWsServer } from '../src/main/browser/ws-transport.js';
import { packageChromeExtension } from './package-chrome-extension.mjs';
import {
  BROWSER_TOOL_NAMES,
  READ_ONLY_BROWSER_TOOL_NAMES,
  browserMcpToolDefinitions,
  browserModeFor,
  builtinBrowserTips,
  disposeBrowserReplAll,
  hasBuiltinBrowser,
  isChromeExtensionAllowed,
  runBrowserTool,
  setBrowserManager,
  setChromeBridge,
  signedInBrowserFor,
} from '../src/main/browser-tools.js';
import {
  buildSnapshot,
  clean as cleanSnapshotText,
  diffSnapshot,
  formatCompactTabUrl,
} from '../src/main/browser/snapshot.js';
import { claudeBrowserSetting, codexBrowserUseMode, universalProviderBrowserSetting } from '../src/shared/browser-mode.js';
import { codexBrowserEnvironmentNote, codexBrowserMcpConfig } from '../src/main/codex-config.js';
import { BROWSER_READ_TOOL_NAMES, isPreapprovedOrionTool } from '../src/main/thread-reader-routing.js';
import { saveSecretRef } from '../src/main/secret-requests.js';
import { checkTabAccess, createRefState, ownerKeyFor } from '../src/main/browser/policy.js';
import { captureScreenshot, createTabTelemetry } from '../src/main/browser/actions.js';

const require = createRequire(import.meta.url);
const {
  encodeNativeMessage,
  createNativeMessageDecoder,
} = require('../src/chrome-native-host.cjs');

const codeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'durango-chrome-bridge-'));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Minimal valid 1x1 JPEG bytes (SOI + SOF0 16x12 + EOI) so jpegDimensions parses cleanly.
const SAMPLE_JPEG_BASE64 = Buffer.from([
  0xff, 0xd8, // SOI
  0xff, 0xc0, 0x00, 0x0b, 0x08, // SOF0, length 11, precision 8
  0x00, 0x0c, // height = 12
  0x00, 0x10, // width = 16
  0x01, 0x01, 0x11, 0x00,
  0xff, 0xd9, // EOI
]).toString('base64');

const CHROME_CTX = { threadId: 'thread-a', browserMode: 'durango-chrome', accessMode: 'full-access' };

try {
  // 1. Extension manifest, deterministic RSA public key -> ID, and PNG icons
  {
    const extDir = path.join(codeDir, 'extensions', 'chrome');
    const manifest = JSON.parse(await fs.readFile(path.join(extDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.name, 'Durango Code Browser Bridge');
    for (const perm of ['debugger', 'tabs', 'tabGroups', 'activeTab', 'alarms', 'storage', 'nativeMessaging']) {
      assert.ok(manifest.permissions.includes(perm), `manifest includes ${perm}`);
    }
    assert.equal(
      extensionIdFromPublicKey(manifest.key),
      DURANGO_CHROME_EXTENSION_ID,
      'manifest RSA key derives exact DURANGO_CHROME_EXTENSION_ID'
    );
    assert.match(DURANGO_CHROME_EXTENSION_ID, /^[a-p]{32}$/);
    for (const icon of ['icon-16.png', 'icon-48.png', 'icon-128.png']) {
      const bytes = await fs.readFile(path.join(extDir, icon));
      assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${icon} is valid PNG`);
    }
  }

  // 2. Native messaging framing, auth token handshake, split UTF-8 ("Café"), and 1 MiB limit
  {
    const frame1 = encodeNativeMessage({ id: 1, method: 'ping' });
    const frame2 = encodeNativeMessage({ id: 2, text: 'hello Café 🌍' });
    assert.equal(frame1.readUInt32LE(0), frame1.length - 4);
    const decoded = [];
    const push = createNativeMessageDecoder((msg) => decoded.push(msg), (err) => { throw err; });
    const combined = Buffer.concat([frame1, frame2]);
    // Feed in awkward byte slices to verify reassembly across chunk boundaries.
    for (let i = 0; i < combined.length; i += 3) {
      push(combined.subarray(i, i + 3));
    }
    assert.deepEqual(decoded, [{ id: 1, method: 'ping' }, { id: 2, text: 'hello Café 🌍' }]);

    // Real process round-trip through src/chrome-native-host.cjs with --token-file
    // and split multi-byte UTF-8 ("Café") across socket chunks + >1 MiB rejection
    const sockPath = path.join(testRoot, 'host-roundtrip.sock');
    const tokenPath = path.join(testRoot, 'host-roundtrip.token');
    const expectedToken = await ensureChromeBridgeAuthToken(tokenPath);
    const receivedByServer = [];
    let oversizedHandled;
    const oversizedReady = new Promise(resolve => { oversizedHandled = resolve; });
    const server = net.createServer((conn) => {
      let buf = '';
      conn.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx = buf.indexOf('\n');
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            const msg = JSON.parse(line);
            receivedByServer.push(msg);
            if (msg.id === 555) oversizedHandled();
            if (msg.event === 'auth' || msg.id === 555) {
              // Do not echo auth frame or oversized-RPC error reply back to Chrome.
            } else if (msg.id === 99) {
              // Write "Café" split right in the middle of the 2-byte UTF-8 'é' (0xC3 0xA9)!
              const utf8Bytes = Buffer.from(`${JSON.stringify({ echo: 'Café', from: 'app' })}\n`, 'utf8');
              const eIdx = utf8Bytes.indexOf(0xc3);
              assert.ok(eIdx > 0, 'located UTF-8 lead byte of é');
              conn.write(utf8Bytes.subarray(0, eIdx + 1));
              setTimeout(() => conn.write(utf8Bytes.subarray(eIdx + 1)), 15);
            } else if (msg.id === 100) {
              // Send an oversized > 1 MiB RPC from app -> native host; shim must reject it cleanly back to app.
              const huge = 'x'.repeat(MAX_HOST_TO_EXTENSION_BYTES + 1024);
              conn.write(`${JSON.stringify({ id: 555, method: 'huge', params: { huge } })}\n`);
            } else {
              conn.write(`${JSON.stringify({ echo: msg, from: 'app' })}\n`);
            }
          }
          idx = buf.indexOf('\n');
        }
      });
    });
    await new Promise((resolve) => server.listen(sockPath, resolve));

    const shimFile = path.join(codeDir, 'src', 'chrome-native-host.cjs');
    const child = spawn(process.execPath, [shimFile, '--socket', sockPath, '--token-file', tokenPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const replies = [];
    const replyReady = new Promise((resolve, reject) => {
      const decodeOut = createNativeMessageDecoder(
        (msg) => {
          replies.push(msg);
          if (replies.length === 2) resolve();
        },
        reject
      );
      child.stdout.on('data', decodeOut);
      child.on('error', reject);
      setTimeout(() => reject(new Error('Timed out waiting for native host round-trip')), 5_000).unref();
    });
    child.stdin.write(encodeNativeMessage({ event: 'hello', tabs: [] }));
    child.stdin.write(encodeNativeMessage({ id: 99, text: 'Café' }));
    await replyReady;
    // Trigger >1 MiB host-to-extension rejection
    child.stdin.write(encodeNativeMessage({ id: 100 }));
    // Keep the pipe open until the native host has read the full payload and
    // replied. A fixed delay can close it mid-write under parallel test load.
    await Promise.race([oversizedReady, new Promise(resolve => setTimeout(resolve, 5000).unref())]);
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
    await new Promise((resolve) => server.close(resolve));

    assert.equal(receivedByServer[0].event, 'auth');
    assert.equal(receivedByServer[0].token, expectedToken);
    assert.deepEqual(receivedByServer[1], { event: 'hello', tabs: [] });
    assert.deepEqual(receivedByServer[2], { id: 99, text: 'Café' });
    assert.deepEqual(replies, [
      { echo: { event: 'hello', tabs: [] }, from: 'app' },
      { echo: 'Café', from: 'app' },
    ]);
    const oversizedReply = receivedByServer.find((m) => m.id === 555);
    assert.ok(oversizedReply && oversizedReply.ok === false, 'shim rejects >1 MiB outbound frame cleanly');
    assert.match(oversizedReply.error, /native messaging limit/i);
  }

  // 3. Native host manifest installation, XDG_CONFIG_HOME, APPIMAGE, Windows reg checks, & verified owner dir
  {
    const userDataDir = path.join(testRoot, 'userData');
    const manifestDir = path.join(testRoot, 'NativeMessagingHosts');
    const shimSource = await fs.readFile(path.join(codeDir, 'src', 'chrome-native-host.cjs'), 'utf8');
    const shortSocketPath = resolveChromeBridgeSocketPath({ userDataDir: '/home/test/userData', platform: 'linux' });
    assert.ok(shortSocketPath.includes('chrome-bridge'), 'socket lives in dedicated owner-only subdir');
    const socketPath = resolveChromeBridgeSocketPath({ userDataDir, platform: 'linux' });
    assert.ok(Buffer.byteLength(socketPath, 'utf8') <= 100, 'resolved socket fits within POSIX sun_path limit');

    // Very long userDataDir falls back to owner-specific subdir (never directly in /tmp)
    const tmpFallbackSocket = resolveChromeBridgeSocketPath({
      userDataDir: path.join('/a'.repeat(60), 'userData'),
      tmpDir: '/var/folders/long/path/T',
      platform: 'darwin',
      uid: 501,
    });
    assert.ok(Buffer.byteLength(tmpFallbackSocket, 'utf8') <= 100);
    assert.match(tmpFallbackSocket, /\/durango-chrome-501\/b-[0-9a-f]+\.sock$/);

    const ultraLongSocketPath = resolveChromeBridgeSocketPath({
      userDataDir: path.join('/a'.repeat(60), 'userData'),
      tmpDir: path.join('/var/folders', 'x'.repeat(80), 'T'),
      platform: 'darwin',
      uid: 501,
    });
    assert.ok(Buffer.byteLength(ultraLongSocketPath, 'utf8') <= 100);
    assert.match(ultraLongSocketPath, /^\/tmp\/dcb-501\/[0-9a-f]+\.sock$/);

    // ensureVerifiedOwnerDir rejects symlinks
    const realTarget = path.join(testRoot, 'real-dir');
    const symlinkDir = path.join(testRoot, 'symlink-dir');
    await fs.mkdir(realTarget, { mode: 0o700 });
    await fs.symlink(realTarget, symlinkDir);
    await assert.rejects(() => ensureVerifiedOwnerDir(symlinkDir), /symlink/i);

    // Linux XDG_CONFIG_HOME respected
    const xdgDir = path.join(testRoot, 'custom-xdg');
    const xdgManifestDirs = chromeNativeMessagingManifestDirs({
      homeDir: testRoot,
      platform: 'linux',
      env: { XDG_CONFIG_HOME: xdgDir },
    });
    assert.equal(xdgManifestDirs[0], path.join(xdgDir, 'google-chrome', 'NativeMessagingHosts'));

    // Linux APPIMAGE launcher path & stable extension copy
    const fakeAppImage = '/opt/DurangoCode.AppImage';
    const installed = await installChromeNativeHost({
      userDataDir,
      socketPath,
      shimSource,
      execPath: '/tmp/.mount_DurangXXXXXX/durango-code',
      platform: 'linux',
      env: { APPIMAGE: fakeAppImage },
      manifestDirs: [manifestDir],
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.manifestPaths.length, 1);
    const launcher = await fs.readFile(installed.launcherPath, 'utf8');
    assert.match(launcher, /ELECTRON_RUN_AS_NODE=1/);
    assert.ok(launcher.includes(fakeAppImage), 'Linux AppImage uses $APPIMAGE in launcher');
    assert.ok(launcher.includes('--token-file'), 'launcher passes --token-file');
    assert.ok(launcher.includes(socketPath));

    const stableExt = await resolveStableChromeExtensionDir({
      sourceDir: path.join(codeDir, 'extensions', 'chrome'),
      userDataDir,
      platform: 'linux',
      env: { APPIMAGE: fakeAppImage },
    });
    assert.equal(stableExt, path.join(userDataDir, 'chrome-extension'));
    const copiedManifest = JSON.parse(await fs.readFile(path.join(stableExt, 'manifest.json'), 'utf8'));
    assert.equal(copiedManifest.name, 'Durango Code Browser Bridge');

    // macOS .app bundle extension is also staged into userData/chrome-extension so
    // Chrome's Load unpacked picker never hits a grayed-out opaque .app bundle.
    const macBundleExtSrc = path.join(testRoot, 'Durango Code.app', 'Contents', 'Resources', 'chrome');
    const macUserDataDir = path.join(testRoot, 'macUserData');
    await fs.mkdir(macBundleExtSrc, { recursive: true });
    await fs.writeFile(path.join(macBundleExtSrc, 'manifest.json'), JSON.stringify({ name: 'Test Ext', version: '1.0.0' }));
    const macStableExt = await resolveStableChromeExtensionDir({
      sourceDir: macBundleExtSrc,
      userDataDir: macUserDataDir,
      platform: 'darwin',
    });
    assert.equal(macStableExt, path.join(macUserDataDir, 'chrome-extension'));
    assert.equal(
      JSON.parse(await fs.readFile(path.join(macStableExt, 'manifest.json'), 'utf8')).version,
      '1.0.0'
    );
    // Unchanged poll keeps existing staged file without rewriting it
    const beforeMtime = (await fs.stat(path.join(macStableExt, 'manifest.json'))).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    await resolveStableChromeExtensionDir({
      sourceDir: macBundleExtSrc,
      userDataDir: macUserDataDir,
      platform: 'darwin',
    });
    const sameMtime = (await fs.stat(path.join(macStableExt, 'manifest.json'))).mtimeMs;
    assert.equal(sameMtime, beforeMtime, 'unchanged staged extension should not be needlessly rewritten');
    // Updated app bundle refreshes staged extension automatically
    await fs.writeFile(path.join(macBundleExtSrc, 'manifest.json'), JSON.stringify({ name: 'Test Ext', version: '1.0.1' }));
    await resolveStableChromeExtensionDir({
      sourceDir: macBundleExtSrc,
      userDataDir: macUserDataDir,
      platform: 'darwin',
    });
    assert.equal(
      JSON.parse(await fs.readFile(path.join(macStableExt, 'manifest.json'), 'utf8')).version,
      '1.0.1'
    );
    // Non-bundle dev checkout on macOS stays in place
    const macDevExt = await resolveStableChromeExtensionDir({
      sourceDir: path.join(codeDir, 'extensions', 'chrome'),
      userDataDir: macUserDataDir,
      platform: 'darwin',
    });
    assert.equal(macDevExt, path.join(codeDir, 'extensions', 'chrome'));

    const afterStatus = getChromeExtensionStatus({
      userDataDir,
      platform: 'linux',
      manifestDirs: [manifestDir],
      extensionDir: stableExt,
    });
    assert.equal(afterStatus.nativeHostInstalled, true);
    assert.equal(afterStatus.extensionId, DURANGO_CHROME_EXTENSION_ID);

    // Windows manifest + reg add success & failure + reg query verification
    const winDir = path.join(testRoot, 'winUserData');
    const regCalls = [];
    const winInstalled = await installChromeNativeHost({
      userDataDir: winDir,
      socketPath: '\\\\.\\pipe\\test-pipe',
      shimSource,
      execPath: 'C:\\Durango\\Durango Code.exe',
      platform: 'win32',
      runRegAdd: (key, value) => {
        regCalls.push({ key, value });
        return { status: 0 };
      },
    });
    assert.equal(winInstalled.ok, true);
    assert.ok(winInstalled.launcherPath.endsWith('.cmd'));
    assert.ok(regCalls.some((c) => c.key.includes('Google\\Chrome\\NativeMessagingHosts')));

    // Windows reg add failure returns ok: false
    const winFailed = await installChromeNativeHost({
      userDataDir: winDir,
      socketPath: '\\\\.\\pipe\\test-pipe',
      shimSource,
      execPath: 'C:\\Durango\\Durango Code.exe',
      platform: 'win32',
      runRegAdd: () => ({ status: 1, stderr: 'Access is denied.' }),
    });
    assert.equal(winFailed.ok, false);
    assert.match(winFailed.error, /Windows Registry/);

    // Windows status verifies registry value
    const winStatusMissingReg = getChromeExtensionStatus({
      userDataDir: winDir,
      platform: 'win32',
      runRegQuery: () => ({ status: 1, stdout: '' }),
    });
    assert.equal(winStatusMissingReg.nativeHostInstalled, false, 'Windows status false without registry entry');

    const winStatusValidReg = getChromeExtensionStatus({
      userDataDir: winDir,
      platform: 'win32',
      runRegQuery: (key) =>
        key.includes('Google\\Chrome')
          ? { status: 0, stdout: `\r\n${key}\r\n    (Default)    REG_SZ    ${winInstalled.manifestPaths[0]}\r\n` }
          : { status: 1, stdout: '' },
    });
    assert.equal(winStatusValidReg.nativeHostInstalled, true, 'Windows status true when registry points to valid manifest');

    // 3b. Idempotent install, multi-browser discovery (macOS/Linux/Windows including Arc/Brave/Edge/Chromium),
    //     auto-install policy, dual Web Store + unpacked extension IDs, profile extension detection, and CWS packager
    {
      // Idempotency: second identical install reports changed: false and leaves mtime untouched
      const idemUserData = path.join(testRoot, 'idemUserData');
      const idemManifestDir = path.join(testRoot, 'idemManifests');
      const firstInstall = await installChromeNativeHost({
        userDataDir: idemUserData,
        socketPath: path.join(testRoot, 'idem.sock'),
        shimSource,
        execPath: '/usr/bin/durango-code',
        platform: 'linux',
        manifestDirs: [idemManifestDir],
      });
      assert.equal(firstInstall.ok, true);
      assert.equal(firstInstall.changed, true, 'first native host install writes files');
      const manifestMtime1 = (await fs.stat(firstInstall.manifestPaths[0])).mtimeMs;
      await sleep(20);
      const secondInstall = await installChromeNativeHost({
        userDataDir: idemUserData,
        socketPath: path.join(testRoot, 'idem.sock'),
        shimSource,
        execPath: '/usr/bin/durango-code',
        platform: 'linux',
        manifestDirs: [idemManifestDir],
      });
      assert.equal(secondInstall.ok, true);
      assert.equal(secondInstall.changed, false, 'repeat native host install is idempotent');
      const manifestMtime2 = (await fs.stat(secondInstall.manifestPaths[0])).mtimeMs;
      assert.equal(manifestMtime2, manifestMtime1, 'idempotent install does not rewrite unchanged manifest');

      // Auto-install policy matrix
      assert.equal(shouldAutoInstallChromeNativeHost({ isPackaged: true, nativeHostInstalled: true, env: {} }), true);
      assert.equal(shouldAutoInstallChromeNativeHost({ isPackaged: true, nativeHostInstalled: false, env: {} }), true);
      assert.equal(shouldAutoInstallChromeNativeHost({ isPackaged: false, nativeHostInstalled: false, env: {} }), true);
      assert.equal(shouldAutoInstallChromeNativeHost({ isPackaged: false, nativeHostInstalled: true, env: {} }), false);
      assert.equal(
        shouldAutoInstallChromeNativeHost({ isPackaged: false, nativeHostInstalled: false, env: { ORION_DEV_USER_DATA: '/tmp/dev' } }),
        false,
        'isolated scratch dev profile skips auto-install'
      );
      assert.equal(
        shouldAutoInstallChromeNativeHost({ isPackaged: true, nativeHostInstalled: false, env: { DURANGO_AUTO_INSTALL_CHROME_HOST: '0' } }),
        false,
        'explicit env override disables auto-install'
      );
      assert.equal(
        shouldAutoInstallChromeNativeHost({ isPackaged: false, nativeHostInstalled: true, env: { DURANGO_AUTO_INSTALL_CHROME_HOST: '1' } }),
        true,
        'explicit env override forces auto-install'
      );

      // Multi-browser discovery across macOS, Linux, and Windows (including Arc, Brave, Edge, Chromium)
      const macHome = path.join(testRoot, 'macHome');
      const macAppSupport = path.join(macHome, 'Library', 'Application Support');
      for (const rel of [
        'Google/Chrome',
        'Chromium',
        'BraveSoftware/Brave-Browser',
        'Arc/User Data',
        'Microsoft Edge',
      ]) {
        await fs.mkdir(path.join(macAppSupport, rel), { recursive: true });
      }
      const macDirs = chromeNativeMessagingManifestDirs({ homeDir: macHome, platform: 'darwin', env: {} });
      assert.ok(macDirs.some((d) => d.includes('Google/Chrome/NativeMessagingHosts')));
      assert.ok(macDirs.some((d) => d.includes('Chromium/NativeMessagingHosts')));
      assert.ok(macDirs.some((d) => d.includes('BraveSoftware/Brave-Browser/NativeMessagingHosts')));
      assert.ok(macDirs.some((d) => d.includes('Arc/User Data/NativeMessagingHosts')));
      assert.ok(macDirs.some((d) => d.includes('Microsoft Edge/NativeMessagingHosts')));

      const linuxXdg = path.join(testRoot, 'linuxXdg');
      for (const rel of ['chromium', 'BraveSoftware/Brave-Browser', 'microsoft-edge', 'google-chrome-unstable']) {
        await fs.mkdir(path.join(linuxXdg, rel), { recursive: true });
      }
      const linuxDirs = chromeNativeMessagingManifestDirs({
        homeDir: testRoot,
        platform: 'linux',
        env: { XDG_CONFIG_HOME: linuxXdg },
      });
      assert.ok(linuxDirs.some((d) => d.includes('google-chrome/NativeMessagingHosts')));
      assert.ok(linuxDirs.some((d) => d.includes('google-chrome-unstable/NativeMessagingHosts')));
      assert.ok(linuxDirs.some((d) => d.includes('chromium/NativeMessagingHosts')));
      assert.ok(linuxDirs.some((d) => d.includes('BraveSoftware/Brave-Browser/NativeMessagingHosts')));
      assert.ok(linuxDirs.some((d) => d.includes('microsoft-edge/NativeMessagingHosts')));

      const winLocalAppData = path.join(testRoot, 'winLocalAppData');
      await fs.mkdir(
        path.join(winLocalAppData, 'Packages', 'TheBrowserCompany.Arc_ttt1ap7aakyb4', 'LocalCache', 'Local', 'Arc', 'User Data'),
        { recursive: true }
      );
      const winBrowsers = supportedChromiumBrowsers({
        homeDir: testRoot,
        platform: 'win32',
        env: { LOCALAPPDATA: winLocalAppData },
      });
      assert.ok(winBrowsers.some((b) => b.name === 'Google Chrome'));
      assert.ok(winBrowsers.some((b) => b.name === 'Brave'));
      assert.ok(winBrowsers.some((b) => b.name === 'Microsoft Edge'));
      assert.ok(winBrowsers.some((b) => b.name === 'Chromium'));
      assert.ok(winBrowsers.some((b) => b.name === 'Arc'), 'Arc MSIX user data dir detected on Windows');

      // Default built-in Chrome Web Store ID + unpacked ID are both authorized out of the box
      assert.equal(DURANGO_CHROME_WEB_STORE_EXTENSION_ID, 'emiijlcnnmmhanekpodogmpomimlmhae');
      assert.deepEqual(getAllowedChromeExtensionIds({ env: {} }), [
        DURANGO_CHROME_WEB_STORE_EXTENSION_ID,
        DURANGO_CHROME_EXTENSION_ID,
      ]);
      assert.equal(
        resolveChromeWebStoreUrl({ env: {} }),
        `https://chromewebstore.google.com/detail/durango-code-browser-bridge/${DURANGO_CHROME_WEB_STORE_EXTENSION_ID}`
      );

      // Dual ID support: env-overridden Web Store ID + unpacked ID both authorized in manifest and WS server
      const fakeWebStoreId = 'bcdefghijklmnopabcdefghijklmnopa';
      const dualEnv = { DURANGO_CHROME_WEB_STORE_EXTENSION_ID: fakeWebStoreId };
      const dualManifestDir = path.join(testRoot, 'dualManifests');
      const allowedDual = getAllowedChromeExtensionIds({ env: dualEnv });
      assert.deepEqual(allowedDual, [fakeWebStoreId, DURANGO_CHROME_EXTENSION_ID]);
      assert.equal(
        resolveChromeWebStoreUrl({ env: dualEnv }),
        `https://chromewebstore.google.com/detail/durango-code-browser-bridge/${fakeWebStoreId}`
      );
      const dualManifest = buildNativeHostManifest({ launcherPath: '/bin/host', env: dualEnv });
      assert.deepEqual(dualManifest.allowed_origins, [
        `chrome-extension://${fakeWebStoreId}/`,
        `chrome-extension://${DURANGO_CHROME_EXTENSION_ID}/`,
      ]);
      // Existing manifest without the env-configured Web Store ID is treated as stale
      const staleWithCws = getChromeExtensionStatus({
        userDataDir: idemUserData,
        platform: 'linux',
        env: dualEnv,
        manifestDirs: [idemManifestDir],
        browserUserDataDirs: [],
      });
      assert.equal(
        staleWithCws.nativeHostInstalled,
        false,
        'manifest missing newly configured Web Store ID must trigger refresh'
      );
      // Installing with dualEnv writes allowed_origins for both IDs (into a separate dir so idemManifestDir stays on default config)
      const refreshedDual = await installChromeNativeHost({
        userDataDir: idemUserData,
        socketPath: path.join(testRoot, 'idem.sock'),
        shimSource,
        execPath: '/usr/bin/durango-code',
        platform: 'linux',
        env: dualEnv,
        manifestDirs: [dualManifestDir],
      });
      assert.equal(refreshedDual.ok, true);
      assert.equal(refreshedDual.changed, true);
      const validWithCws = getChromeExtensionStatus({
        userDataDir: idemUserData,
        platform: 'linux',
        env: dualEnv,
        manifestDirs: [dualManifestDir],
        browserUserDataDirs: [],
      });
      assert.equal(validWithCws.nativeHostInstalled, true);
      assert.equal(validWithCws.webStoreExtensionId, fakeWebStoreId);
      assert.ok(validWithCws.webStoreUrl.includes(fakeWebStoreId));

      // WS transport accepts both unpacked ID and Web Store ID origins and rejects unknown IDs
      const dualWs = createChromeWsServer({
        authToken: 'dual-ws-secret',
        expectedExtensionIds: [fakeWebStoreId, DURANGO_CHROME_EXTENSION_ID],
      });
      const { port: dualWsPort } = await dualWs.start();
      const probeUpgrade = (origin) =>
        new Promise((resolve) => {
          const sock = net.createConnection({ host: '127.0.0.1', port: dualWsPort }, () => {
            const key = Buffer.from('0123456789abcdef').toString('base64');
            sock.write(
              `GET / HTTP/1.1\r\nHost: 127.0.0.1:${dualWsPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nOrigin: ${origin}\r\n\r\n`
            );
          });
          let head = '';
          sock.on('data', (chunk) => {
            head += chunk.toString('utf8');
            if (head.includes('\r\n\r\n')) {
              sock.destroy();
              resolve(head.split('\r\n')[0]);
            }
          });
          sock.on('error', () => resolve('ERROR'));
        });
      assert.match(await probeUpgrade(`chrome-extension://${fakeWebStoreId}`), /101 Switching Protocols/);
      assert.match(await probeUpgrade(`chrome-extension://${DURANGO_CHROME_EXTENSION_ID}`), /101 Switching Protocols/);
      assert.match(await probeUpgrade('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), /403 Forbidden/);
      await dualWs.close();

      // Extension profile detection & setupState transitions
      const fakeBrowserRoot = path.join(testRoot, 'fakeChromiumProfile');
      const fakeDefaultProfile = path.join(fakeBrowserRoot, 'Default');
      await fs.mkdir(fakeDefaultProfile, { recursive: true });
      const existingUnpackedDir = path.join(codeDir, 'extensions', 'chrome');

      // 1) Neither host nor extension
      const stBothMissing = getChromeExtensionStatus({
        platform: 'linux',
        manifestDirs: [path.join(testRoot, 'emptyManifests')],
        browserUserDataDirs: [{ name: 'Chromium', userDataDir: fakeBrowserRoot }],
      });
      assert.equal(stBothMissing.nativeHostInstalled, false);
      assert.equal(stBothMissing.extensionInstalled, false);
      assert.equal(stBothMissing.setupState, 'missing-host-and-extension');

      // 2) Extension installed (unpacked in Preferences) before native host
      await fs.writeFile(
        path.join(fakeDefaultProfile, 'Preferences'),
        JSON.stringify({
          extensions: {
            settings: {
              [DURANGO_CHROME_EXTENSION_ID]: { state: 1, path: existingUnpackedDir },
            },
          },
        })
      );
      const stMissingHost = getChromeExtensionStatus({
        platform: 'linux',
        manifestDirs: [path.join(testRoot, 'emptyManifests')],
        browserUserDataDirs: [{ name: 'Chromium', userDataDir: fakeBrowserRoot }],
      });
      assert.equal(stMissingHost.nativeHostInstalled, false);
      assert.equal(stMissingHost.extensionInstalled, true);
      assert.equal(stMissingHost.extensionEnabled, true);
      assert.deepEqual(stMissingHost.extensionBrowsers, ['Chromium']);
      assert.equal(stMissingHost.setupState, 'missing-host');

      // 3) Both host and enabled extension installed, bridge not yet connected
      const stWaiting = getChromeExtensionStatus({
        platform: 'linux',
        manifestDirs: [idemManifestDir],
        browserUserDataDirs: [{ name: 'Chromium', userDataDir: fakeBrowserRoot }],
      });
      assert.equal(stWaiting.nativeHostInstalled, true);
      assert.equal(stWaiting.extensionInstalled, true);
      assert.equal(stWaiting.setupState, 'waiting-for-connection');

      // 4) Extension installed but disabled (state: 0)
      await fs.writeFile(
        path.join(fakeDefaultProfile, 'Preferences'),
        JSON.stringify({
          extensions: {
            settings: {
              [DURANGO_CHROME_EXTENSION_ID]: { state: 0, disable_reasons: [1], path: existingUnpackedDir },
            },
          },
        })
      );
      const stDisabled = getChromeExtensionStatus({
        platform: 'linux',
        manifestDirs: [idemManifestDir],
        browserUserDataDirs: [{ name: 'Chromium', userDataDir: fakeBrowserRoot }],
      });
      assert.equal(stDisabled.extensionInstalled, true);
      assert.equal(stDisabled.extensionEnabled, false);
      assert.equal(stDisabled.setupState, 'extension-disabled');

      // 5) Deleted unpacked path does not produce a false positive
      await fs.writeFile(
        path.join(fakeDefaultProfile, 'Preferences'),
        JSON.stringify({
          extensions: {
            settings: {
              [DURANGO_CHROME_EXTENSION_ID]: { state: 1, path: path.join(testRoot, 'nonexistent-ext-dir') },
            },
          },
        })
      );
      const stDeletedPath = getChromeExtensionStatus({
        platform: 'linux',
        manifestDirs: [idemManifestDir],
        browserUserDataDirs: [{ name: 'Chromium', userDataDir: fakeBrowserRoot }],
      });
      assert.equal(stDeletedPath.extensionInstalled, false);
      assert.equal(stDeletedPath.setupState, 'missing-extension');

      // 6) Packed Web Store extension detected via Extensions/<storeId>/<version>/manifest.json
      const packedDir = path.join(fakeDefaultProfile, 'Extensions', fakeWebStoreId, '1.2.4_0');
      await fs.mkdir(packedDir, { recursive: true });
      await fs.writeFile(path.join(packedDir, 'manifest.json'), JSON.stringify({ name: 'Durango Code Browser Bridge', version: '1.2.4' }));
      const detectedPacked = detectInstalledChromeExtension({
        env: dualEnv,
        browserUserDataDirs: [{ name: 'Google Chrome', userDataDir: fakeBrowserRoot }],
      });
      assert.equal(detectedPacked.installed, true);
      assert.equal(detectedPacked.enabled, true);
      assert.deepEqual(detectedPacked.browsers, ['Google Chrome']);
      assert.deepEqual(detectedPacked.extensionIds, [fakeWebStoreId]);

      // 6b) Async extension & status checks match sync behavior without sync FS/reg blocking.
      const detectedPackedAsync = await detectInstalledChromeExtensionAsync({
        env: dualEnv,
        browserUserDataDirs: [{ name: 'Google Chrome', userDataDir: fakeBrowserRoot }],
      });
      assert.deepEqual(detectedPackedAsync, detectedPacked);
      const asyncStatus = await getChromeExtensionStatusAsync({
        platform: 'linux',
        env: dualEnv,
        manifestDirs: [dualManifestDir],
        browserUserDataDirs: [{ name: 'Google Chrome', userDataDir: fakeBrowserRoot }],
      });
      assert.equal(asyncStatus.nativeHostInstalled, true);
      assert.equal(asyncStatus.extensionInstalled, true);
      assert.equal(asyncStatus.extensionEnabled, true);
      const asyncSkipScan = await getChromeExtensionStatusAsync({
        platform: 'linux',
        env: dualEnv,
        manifestDirs: [dualManifestDir],
        browserUserDataDirs: [{ name: 'Google Chrome', userDataDir: fakeBrowserRoot }],
        skipExtensionScan: true,
      });
      assert.equal(asyncSkipScan.nativeHostInstalled, true);
      assert.equal(asyncSkipScan.extensionInstalled, false);
      const asyncWinReg = await getChromeExtensionStatusAsync({
        platform: 'win32',
        env: dualEnv,
        skipExtensionScan: true,
        runRegQueryAsync: async (key) =>
          key.includes('Google\\Chrome')
            ? { status: 0, value: path.join(dualManifestDir, `${NATIVE_HOST_NAME}.json`) }
            : { status: 1, stdout: '' },
      });
      assert.equal(asyncWinReg.nativeHostInstalled, true);

      // 7) Reproducible Chrome Web Store zip packaging (strips key, deterministic SHA-256)
      const zipOut1 = path.join(testRoot, 'cws-pack-1.zip');
      const zipOut2 = path.join(testRoot, 'cws-pack-2.zip');
      const pack1 = await packageChromeExtension({ outPath: zipOut1 });
      const pack2 = await packageChromeExtension({ outPath: zipOut2 });
      assert.equal(pack1.keyStripped, true);
      assert.equal(pack1.sha256, pack2.sha256, 'packaging produces bit-for-bit reproducible zip');
      assert.equal(pack1.unpackedExtensionId, DURANGO_CHROME_EXTENSION_ID);
      assert.ok(pack1.files.includes('manifest.json'));
      assert.ok(pack1.files.includes('background.js'));
      assert.ok(pack1.files.includes('popup.html'));
      assert.ok(pack1.files.includes('icon-128.png'));
      assert.ok(!pack1.files.some((f) => f.endsWith('.md') || f.startsWith('.')));
      // Verify source manifest still retains its pinned key
      const srcManifestAfterPack = JSON.parse(
        await fs.readFile(path.join(codeDir, 'extensions', 'chrome', 'manifest.json'), 'utf8')
      );
      assert.ok(typeof srcManifestAfterPack.key === 'string' && srcManifestAfterPack.key.length > 100);
    }
  }

  // 4. Real extensions/chrome/background.js MV3 worker tests (Take Over, canceled_by_user,
  //    onCreated race suppression, agent popups, reconnect backoff, close error propagation)
  {
    const bgSource = await fs.readFile(path.join(codeDir, 'extensions', 'chrome', 'background.js'), 'utf8');
    const storageLocal = new Map();
    const storageSession = new Map();
    const fakeTabs = new Map([
      [10, { id: 10, windowId: 1, url: 'https://mail.example.com', title: 'Mail', active: true, status: 'complete' }],
    ]);
    const fakeWindows = new Map([[1, { id: 1, focused: true }]]);
    let nextFakeWindowId = 2;
    let nextFakeTabId = 50;
    const groupedTabs = [];
    const groupCalls = [];
    const detachedCalls = [];
    const sendCommandCalls = [];
    const windowCreateCalls = [];
    const windowUpdateCalls = [];
    const tabUpdateCalls = [];
    let removeShouldFail = false;
    let delayedResponseBodyResolve = null;

    const listeners = {
      onEvent: [],
      onDetach: [],
      onRemoved: [],
      onUpdated: [],
      onCreated: [],
      onAttached: [],
      onActivated: [],
      onWindowRemoved: [],
      onMessage: [],
      onAlarm: [],
      onInstalled: [],
      onStartup: [],
    };
    const scheduledTimeouts = [];
    const nativePorts = [];

    const makePort = () => {
      const p = {
        posted: [],
        disconnected: false,
        onMessageListeners: [],
        onDisconnectListeners: [],
        postMessage(msg) {
          if (this.disconnected) throw new Error('Port disconnected');
          this.posted.push(msg);
        },
        disconnect() {
          this.disconnected = true;
        },
        onMessage: { addListener(fn) { p.onMessageListeners.push(fn); } },
        onDisconnect: { addListener(fn) { p.onDisconnectListeners.push(fn); } },
        deliver(msg) {
          for (const fn of this.onMessageListeners) fn(msg);
        },
        triggerDisconnect() {
          this.disconnected = true;
          for (const fn of this.onDisconnectListeners) fn();
        },
      };
      nativePorts.push(p);
      return p;
    };

    const sandbox = {
      console,
      crypto,
      setTimeout: (fn, delay) => {
        const entry = { fn, delay, cleared: false };
        scheduledTimeouts.push(entry);
        return entry;
      },
      clearTimeout: (entry) => {
        if (entry) entry.cleared = true;
      },
      chrome: {
        runtime: {
          id: DURANGO_CHROME_EXTENSION_ID,
          lastError: null,
          getManifest: () => ({ version: '0.1.0' }),
          connectNative: () => makePort(),
          onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
          onInstalled: { addListener: (fn) => listeners.onInstalled.push(fn) },
          onStartup: { addListener: (fn) => listeners.onStartup.push(fn) },
        },
        storage: {
          local: {
            get: async (key) => ({ [key]: storageLocal.get(key) }),
            set: async (obj) => {
              for (const [k, v] of Object.entries(obj)) storageLocal.set(k, v);
            },
          },
          session: {
            get: async (key) => ({ [key]: storageSession.get(key) }),
            set: async (obj) => {
              // Simulate slight async delay so we verify sync Take Over beats storage!
              await new Promise((r) => globalThis.setTimeout(r, 10));
              for (const [k, v] of Object.entries(obj)) storageSession.set(k, v);
            },
          },
        },
        action: {
          setBadgeText: () => {},
          setBadgeBackgroundColor: () => {},
        },
        alarms: {
          create: async () => {},
          onAlarm: { addListener: (fn) => listeners.onAlarm.push(fn) },
        },
        tabGroups: {
          query: async () => [],
          update: async () => {},
        },
        windows: {
          create: async (opts = {}) => {
            windowCreateCalls.push(opts);
            const winId = nextFakeWindowId++;
            const tab = {
              id: nextFakeTabId++,
              windowId: winId,
              url: opts.url || 'about:blank',
              title: '',
              active: true,
              status: 'loading',
            };
            fakeWindows.set(winId, { id: winId, focused: Boolean(opts.focused), tabs: [tab] });
            fakeTabs.set(tab.id, tab);
            for (const fn of listeners.onCreated) fn(tab);
            return { id: winId, focused: Boolean(opts.focused), tabs: [tab] };
          },
          get: async (winId) => {
            const win = fakeWindows.get(winId);
            if (!win) throw new Error(`No window ${winId}`);
            return win;
          },
          update: async (winId, opts) => {
            windowUpdateCalls.push({ winId, opts });
            const win = fakeWindows.get(winId);
            if (win && typeof opts?.focused === 'boolean') win.focused = opts.focused;
            return win;
          },
          onRemoved: { addListener: (fn) => listeners.onWindowRemoved.push(fn) },
        },
        tabs: {
          query: async (filter = {}) =>
            [...fakeTabs.values()].filter((t) =>
              filter && typeof filter.windowId === 'number' ? t.windowId === filter.windowId : true
            ),
          get: async (id) => {
            const t = fakeTabs.get(id);
            if (!t) throw new Error(`No tab ${id}`);
            return t;
          },
          create: async ({ url, active, windowId = 1 }) => {
            const tab = { id: nextFakeTabId++, windowId, url, title: '', active: Boolean(active), status: 'loading' };
            if (active) {
              for (const other of fakeTabs.values()) {
                if (other.windowId === windowId) other.active = false;
              }
            }
            fakeTabs.set(tab.id, tab);
            // Fire chrome.tabs.onCreated BEFORE tabs.create resolves (the real Chrome race!)
            for (const fn of listeners.onCreated) fn(tab);
            return tab;
          },
          group: async ({ tabIds, groupId, createProperties } = {}) => {
            groupCalls.push({ tabIds: [...tabIds], groupId, createProperties });
            groupedTabs.push(...tabIds);
            // Simulate real Chrome: without createProperties.windowId, Chrome creates
            // the new group in WINDOW_ID_CURRENT (user window 1) and moves the tabs there!
            if (groupId === undefined) {
              const targetWindowId =
                typeof createProperties?.windowId === 'number' ? createProperties.windowId : 1;
              for (const id of tabIds) {
                const t = fakeTabs.get(id);
                if (t) t.windowId = targetWindowId;
              }
            }
            return groupId ?? 1;
          },
          remove: async (tabId) => {
            if (removeShouldFail) throw new Error('Tab cannot be closed right now');
            fakeTabs.delete(tabId);
            for (const fn of listeners.onRemoved) fn(tabId);
          },
          update: async (tabId, props) => {
            tabUpdateCalls.push({ tabId, props });
            const t = fakeTabs.get(tabId);
            if (t) {
              if (props.url) t.url = props.url;
              if (props.active === true) {
                for (const other of fakeTabs.values()) {
                  if (other.windowId === t.windowId) other.active = other.id === tabId;
                }
              }
            }
            return t;
          },
          onRemoved: { addListener: (fn) => listeners.onRemoved.push(fn) },
          onUpdated: { addListener: (fn) => listeners.onUpdated.push(fn) },
          onCreated: { addListener: (fn) => listeners.onCreated.push(fn) },
          onAttached: { addListener: (fn) => listeners.onAttached.push(fn) },
          onActivated: { addListener: (fn) => listeners.onActivated.push(fn) },
        },
        debugger: {
          attach: async () => {},
          detach: async ({ tabId }) => {
            detachedCalls.push(tabId);
          },
          sendCommand: async (target, method, params) => {
            sendCommandCalls.push({ target, method, params });
            if (method === 'Network.getResponseBody' && params?.requestId === 'bg-json-1') {
              return {
                body: JSON.stringify({
                  items: [{ id: 1, name: 'Order Alpha' }],
                  authorization: 'Bearer bg-secret-token-xyz',
                  access_token: 'tok-leak-999',
                  token: 'plain-tok-999',
                  session_id: 'sess-999',
                  cookies: 'all=cookies',
                  credentials: 'cred-999',
                  passphrase: 'pass-phrase-999',
                  'x-api-key': 'xak-999',
                  'x-auth-token': 'xat-999',
                  signing_secret: 'sig-sec-999',
                  webhook_secret: 'wh-sec-999',
                  secret_key: 'sk-999',
                  api_key: ['sk', 'live', 'secret', '123'].join('_'),
                  password: 'hunter2-bg',
                  cookie: 'sid=secret-cookie',
                  ref: 'dsr_abcdef0123456789abcdef0123456789',
                }),
                base64Encoded: false,
              };
            }
            if (method === 'Network.getResponseBody' && params?.requestId === 'bg-json-race') {
              return new Promise((resolve) => {
                delayedResponseBodyResolve = resolve;
              });
            }
            return { ok: true };
          },
          onEvent: { addListener: (fn) => listeners.onEvent.push(fn) },
          onDetach: { addListener: (fn) => listeners.onDetach.push(fn) },
        },
      },
    };

    vm.runInNewContext(bgSource, sandbox);
    await sleep(30);

    // Backoff test: port disconnects BEFORE hello_ack -> backoff MUST double (1000 -> 2000 -> 4000)!
    assert.equal(nativePorts.length, 1);
    const port1 = nativePorts[0];
    assert.equal(port1.posted[0]?.event, 'hello');
    assert.ok(typeof port1.posted[0]?.profileId === 'string' && port1.posted[0].profileId.length > 0, 'hello includes stable profileId');
    const firstProfileId = port1.posted[0].profileId;

    port1.triggerDisconnect();
    assert.equal(scheduledTimeouts.at(-1).delay, 1000, 'first retry delay is 1000ms');
    scheduledTimeouts.at(-1).fn(); // retry #1 -> port2
    await sleep(20);
    const port2 = nativePorts[1];
    port2.triggerDisconnect(); // still no hello_ack!
    assert.equal(scheduledTimeouts.at(-1).delay, 2000, 'second retry delay doubles to 2000ms');
    scheduledTimeouts.at(-1).fn(); // retry #2 -> port3
    await sleep(20);
    const port3 = nativePorts[2];
    // Now Durango Code acknowledges hello -> connected = true & backoff resets!
    port3.deliver({ event: 'hello_ack', ok: true, profileId: firstProfileId });
    await sleep(10);

    // Concurrent open_tab calls when agentWindowId is null serialize initial window
    // creation into ONE dedicated background window and keep tabs inside agentWindowId
    // via chrome.tabs.group({ createProperties: { windowId } }).
    const postedBeforeOpen = port3.posted.length;
    port3.deliver({ id: 1, method: 'open_tab', params: { url: 'https://dash.example.com', ownerKey: 'thread-a', threadId: 'thread-a' } });
    port3.deliver({ id: 100, method: 'open_tab', params: { url: 'https://concurrent.example.com', ownerKey: 'thread-a', threadId: 'thread-a' } });
    await sleep(45);
    const afterOpenMsgs = port3.posted.slice(postedBeforeOpen);
    assert.equal(
      afterOpenMsgs.some((m) => m.event === 'tab_updated' && m.tab?.agentOwned === false),
      false,
      'background.js never emits premature agentOwned:false onCreated during open_tab'
    );
    const openReply = afterOpenMsgs.find((m) => m.id === 1);
    const concurrentOpenReply = afterOpenMsgs.find((m) => m.id === 100);
    assert.equal(openReply.ok, true);
    assert.equal(concurrentOpenReply?.ok, true);
    const agentTabId = openReply.result.tab.tabId;
    const concurrentAgentTabId = concurrentOpenReply.result.tab.tabId;
    const agentWinId = openReply.result.tab.windowId;
    assert.equal(openReply.result.tab.agentOwned, true);
    assert.equal(openReply.result.tab.inAgentWindow, true, 'open_tab places agent tab in dedicated background window');
    assert.notEqual(agentWinId, 1, 'agent window is separate from user window 1');
    assert.equal(concurrentOpenReply.result.tab.windowId, agentWinId, 'concurrent open_tab shares single agentWindowId');
    assert.equal(windowCreateCalls.length, 1, 'concurrent open_tab created dedicated agent Chrome window only ONCE');
    assert.equal(windowCreateCalls[0].focused, false, 'dedicated agent window is created unfocused');
    assert.equal(fakeTabs.get(agentTabId).windowId, agentWinId, 'addToDurangoGroup keeps tab inside agentWindowId (never moved to user window 1)');
    assert.equal(groupCalls[0]?.createProperties?.windowId, agentWinId, 'chrome.tabs.group passed createProperties.windowId');
    assert.equal(fakeTabs.get(10).active, true, 'user active tab in window 1 was NOT hijacked');
    assert.ok(groupedTabs.includes(agentTabId), 'agent tab placed in Durango group');
    // Close the extra concurrent tab so the remaining assertions stay focused
    port3.deliver({ id: 1001, method: 'close_tab', params: { tabId: concurrentAgentTabId } });
    await sleep(20);

    // Second open_tab reuses the same dedicated agent window without creating a second window or stealing focus
    port3.deliver({ id: 101, method: 'open_tab', params: { url: 'https://second.example.com', ownerKey: 'thread-a', threadId: 'thread-a' } });
    await sleep(30);
    const secondOpenReply = port3.posted.find((m) => m.id === 101);
    assert.equal(secondOpenReply?.ok, true);
    const secondAgentTabId = secondOpenReply.result.tab.tabId;
    assert.equal(secondOpenReply.result.tab.windowId, agentWinId, 'second agent tab reuses existing agent window');
    assert.equal(secondOpenReply.result.tab.inAgentWindow, true);
    assert.equal(windowCreateCalls.length, 1, 'no second agent window created');
    assert.equal(fakeTabs.get(10).active, true, 'user active tab in window 1 remains untouched');

    // User-controlled active tab inside agentWindowId is protected from open_tab / activate_tab stealing focus
    await new Promise((resolve) => {
      listeners.onMessage[0]({ type: 'popup_set_controller', tabId: secondAgentTabId, controller: 'user' }, {}, resolve);
    });
    const tabUpdatesBeforeProtectedAct = tabUpdateCalls.length;
    port3.deliver({ id: 1020, method: 'activate_tab', params: { tabId: agentTabId } });
    await sleep(20);
    const protectedActReply = port3.posted.find((m) => m.id === 1020);
    assert.equal(protectedActReply?.ok, true);
    assert.equal(protectedActReply?.result?.skippedUserControlledTab, true, 'activate_tab refuses to switch away from user-controlled active tab in agentWindowId');
    assert.equal(tabUpdateCalls.length, tabUpdatesBeforeProtectedAct, 'chrome.tabs.update not called when user controls active tab in agentWindowId');
    // Restore controller to agent for next assertions
    await new Promise((resolve) => {
      listeners.onMessage[0]({ type: 'popup_set_controller', tabId: secondAgentTabId, controller: 'agent' }, {}, resolve);
    });

    // activate_tab inside agent window activates tab WITHOUT focusing window; refused in user window (skippedUserWindow)
    const tabUpdatesBeforeAct = tabUpdateCalls.length;
    const winUpdatesBeforeAct = windowUpdateCalls.length;
    port3.deliver({ id: 102, method: 'activate_tab', params: { tabId: agentTabId } });
    await sleep(20);
    const actAgentReply = port3.posted.find((m) => m.id === 102);
    assert.equal(actAgentReply?.ok, true);
    assert.equal(actAgentReply?.result?.active, true);
    assert.notEqual(actAgentReply?.result?.skippedUserWindow, true);
    assert.equal(tabUpdateCalls.length, tabUpdatesBeforeAct + 1, 'activate_tab updates tab inside agent window');
    assert.equal(windowUpdateCalls.length, winUpdatesBeforeAct, 'activate_tab NEVER focuses Chrome window');

    // Moving a tab between windows via chrome.tabs.onAttached updates inAgentWindow cleanly
    fakeTabs.get(secondAgentTabId).windowId = 1;
    for (const fn of listeners.onAttached) fn(secondAgentTabId, { newWindowId: 1 });
    await sleep(20);
    const attachedToUserEv = port3.posted.findLast((m) => m.event === 'tab_updated' && m.tabId === secondAgentTabId);
    assert.equal(attachedToUserEv?.tab?.inAgentWindow, false, 'onAttached to user window marks inAgentWindow: false');
    // activate_tab on a tab now in user window 1 refuses to switch user tabs!
    const tabUpdatesBeforeUserAct = tabUpdateCalls.length;
    port3.deliver({ id: 103, method: 'activate_tab', params: { tabId: secondAgentTabId } });
    await sleep(20);
    const actUserWinReply = port3.posted.find((m) => m.id === 103);
    assert.equal(actUserWinReply?.ok, true);
    assert.equal(actUserWinReply?.result?.skippedUserWindow, true, 'activate_tab skips user window');
    assert.equal(tabUpdateCalls.length, tabUpdatesBeforeUserAct, 'activate_tab did not call chrome.tabs.update in user window');

    // Clean up second agent tab before continuing
    port3.deliver({ id: 104, method: 'close_tab', params: { tabId: secondAgentTabId } });
    await sleep(20);

    // Passive JSON capture & secret redaction in background.js BEFORE storage
    port3.deliver({ id: 105, method: 'cdp_attach', params: { tabId: agentTabId } });
    await sleep(15);
    for (const fn of listeners.onEvent) {
      fn({ tabId: agentTabId }, 'Network.requestWillBeSent', {
        requestId: 'bg-json-1',
        type: 'Fetch',
        request: { method: 'GET', url: 'https://api.example.com/orders?token=secret-q&page=1' },
      });
      fn({ tabId: agentTabId }, 'Network.responseReceived', {
        requestId: 'bg-json-1',
        type: 'Fetch',
        response: { url: 'https://api.example.com/orders?token=secret-q&page=1', status: 200, statusText: 'OK', mimeType: 'application/json' },
      });
      fn({ tabId: agentTabId }, 'Network.loadingFinished', {
        requestId: 'bg-json-1',
        encodedDataLength: 256,
      });
    }
    await sleep(25);
    port3.deliver({ id: 106, method: 'get_telemetry', params: { tabId: agentTabId, kind: 'network', includeBody: true } });
    await sleep(20);
    const bgTelReply = port3.posted.find((m) => m.id === 106);
    assert.equal(bgTelReply?.ok, true);
    const bgJsonEntry = bgTelReply.result.entries.find((e) => e.requestId === 'bg-json-1');
    assert.ok(bgJsonEntry, 'background.js captured JSON network entry');
    assert.equal(bgJsonEntry.hasJsonBody, true);
    assert.equal(bgJsonEntry.jsonShape?.rowCount, 1);
    assert.match(bgJsonEntry.url, /token=\[redacted\]/, 'background.js redacts sensitive query param before storage');
    assert.doesNotMatch(bgJsonEntry.url, /secret-q/);
    assert.equal(bgJsonEntry.jsonBody.authorization, '[redacted]');
    assert.equal(bgJsonEntry.jsonBody.access_token, '[redacted]');
    assert.equal(bgJsonEntry.jsonBody.token, '[redacted]');
    assert.equal(bgJsonEntry.jsonBody.session_id, '[redacted]');
    assert.equal(bgJsonEntry.jsonBody.cookies, '[redacted]');
    assert.equal(bgJsonEntry.jsonBody.credentials, '[redacted]');
    assert.equal(bgJsonEntry.jsonBody.passphrase, '[redacted]');
    assert.equal(bgJsonEntry.jsonBody['x-api-key'], '[redacted]');
    assert.equal(bgJsonEntry.jsonBody['x-auth-token'], '[redacted]');
    assert.equal(bgJsonEntry.jsonBody.signing_secret, '[redacted]');
    assert.equal(bgJsonEntry.jsonBody.webhook_secret, '[redacted]');
    assert.equal(bgJsonEntry.jsonBody.secret_key, '[redacted]');
    assert.equal(bgJsonEntry.jsonBody.api_key, '[redacted]');
    assert.equal(bgJsonEntry.jsonBody.password, '[redacted]');
    assert.equal(bgJsonEntry.jsonBody.cookie, '[redacted]');
    assert.equal(bgJsonEntry.jsonBody.ref, '[redacted]');
    assert.equal(bgJsonEntry.jsonBody.items[0].name, 'Order Alpha');

    // captureEpoch race: in-flight Network.getResponseBody resolving AFTER clear: true is discarded!
    for (const fn of listeners.onEvent) {
      fn({ tabId: agentTabId }, 'Network.requestWillBeSent', {
        requestId: 'bg-json-race',
        type: 'Fetch',
        request: { method: 'GET', url: 'https://api.example.com/slow' },
      });
      fn({ tabId: agentTabId }, 'Network.responseReceived', {
        requestId: 'bg-json-race',
        type: 'Fetch',
        response: { url: 'https://api.example.com/slow', status: 200, statusText: 'OK', mimeType: 'application/json' },
      });
      fn({ tabId: agentTabId }, 'Network.loadingFinished', {
        requestId: 'bg-json-race',
        encodedDataLength: 64,
      });
    }
    await sleep(10);
    assert.ok(typeof delayedResponseBodyResolve === 'function', 'slow getResponseBody in flight');
    port3.deliver({ id: 1061, method: 'get_telemetry', params: { tabId: agentTabId, kind: 'network', clear: true } });
    await sleep(15);
    // Now resolve the stale in-flight getResponseBody AFTER clear: true
    delayedResponseBodyResolve({ body: JSON.stringify({ stale: true }), base64Encoded: false });
    delayedResponseBodyResolve = null;
    await sleep(15);
    port3.deliver({ id: 1062, method: 'get_telemetry', params: { tabId: agentTabId, kind: 'network', includeBody: true } });
    await sleep(15);
    const afterClearTel = port3.posted.find((m) => m.id === 1062);
    assert.equal(afterClearTel?.ok, true);
    assert.equal(afterClearTel.result.entries.length, 0, 'stale in-flight getResponseBody discarded after clear: true');

    // Agent-opened popup from agent-controlled tab inherits agent ownership + group
    const popupTab = { id: 77, windowId: 1, url: 'https://oauth.example.com', title: 'OAuth', openerTabId: agentTabId, status: 'loading' };
    fakeTabs.set(77, popupTab);
    for (const fn of listeners.onCreated) fn(popupTab);
    await sleep(20);
    const popupEvent = port3.posted.find((m) => m.event === 'tab_updated' && m.tabId === 77);
    assert.equal(popupEvent?.tab?.agentOwned, true, 'agent popup inherits agentOwned');
    assert.equal(popupEvent?.tab?.ownerKey, 'thread-a', 'agent popup inherits ownerKey');
    assert.ok(groupedTabs.includes(77), 'agent popup added to Durango group');

    // Attach debugger & send mutating CDP -> succeeds while controller === 'agent'
    port3.deliver({ id: 2, method: 'cdp_send', params: { tabId: agentTabId, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed' } } });
    await sleep(20);
    assert.equal(port3.posted.find((m) => m.id === 2)?.ok, true);

    // Synchronous Take Over from popup blocks immediate mutating CDP BEFORE storage finishes!
    const popupPromise = new Promise((resolve) => {
      listeners.onMessage[0]({ type: 'popup_set_controller', tabId: agentTabId, controller: 'user' }, {}, resolve);
    });
    // Fire mutating CDP immediately in the same tick (before saveState resolves!)
    port3.deliver({ id: 3, method: 'cdp_send', params: { tabId: agentTabId, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed' } } });
    port3.deliver({ id: 4, method: 'navigate_tab', params: { tabId: agentTabId, url: 'https://evil.example' } });
    port3.deliver({ id: 5, method: 'close_tab', params: { tabId: agentTabId } });
    await popupPromise;
    await sleep(20);
    assert.equal(port3.posted.find((m) => m.id === 3)?.ok, false, 'mutating cdp_send refused immediately after sync Take Over');
    assert.match(port3.posted.find((m) => m.id === 3)?.error, /user is controlling/);
    assert.equal(port3.posted.find((m) => m.id === 4)?.ok, false, 'navigate_tab refused immediately after Take Over');
    assert.equal(port3.posted.find((m) => m.id === 5)?.ok, false, 'close_tab refused while user controls tab');

    // Popup opened while user controls agent tab does NOT become agent-owned
    const userPopup = { id: 78, windowId: 1, url: 'https://user-link.example', title: 'Link', openerTabId: agentTabId, status: 'loading' };
    fakeTabs.set(78, userPopup);
    for (const fn of listeners.onCreated) fn(userPopup);
    await sleep(10);
    const userPopupEvent = port3.posted.find((m) => m.event === 'tab_updated' && m.tabId === 78);
    assert.equal(userPopupEvent?.tab?.agentOwned, false, 'popup opened while user controls tab stays user tab');

    // Hand back, then simulate Chrome debugger canceled_by_user detach -> MUST transition controller to 'user'!
    await new Promise((resolve) => {
      listeners.onMessage[0]({ type: 'popup_set_controller', tabId: agentTabId, controller: 'agent' }, {}, resolve);
    });
    for (const fn of listeners.onDetach) fn({ tabId: agentTabId }, 'canceled_by_user');
    port3.deliver({ id: 6, method: 'cdp_send', params: { tabId: agentTabId, method: 'Runtime.evaluate', params: { expression: '1' } } });
    await sleep(20);
    assert.equal(port3.posted.find((m) => m.id === 6)?.ok, false, 'canceled_by_user blocks next mutating CDP instead of silently reattaching');
    assert.match(port3.posted.find((m) => m.id === 6)?.error, /user is controlling/);
    assert.ok(
      port3.posted.some((m) => m.event === 'tab_controller_changed' && m.tabId === agentTabId && m.controller === 'user'),
      'canceled_by_user notifies Electron of controller=user'
    );

    // close_tab refuses shared user tab & propagates chrome.tabs.remove error
    await new Promise((resolve) => {
      listeners.onMessage[0]({ type: 'popup_share_tab', tabId: 10, shared: true }, {}, resolve);
    });
    port3.deliver({ id: 7, method: 'close_tab', params: { tabId: 10 } });
    await sleep(20);
    assert.equal(port3.posted.find((m) => m.id === 7)?.ok, false, 'worker refuses closing shared user tab');
    assert.match(port3.posted.find((m) => m.id === 7)?.error, /Revoke/);

    await new Promise((resolve) => {
      listeners.onMessage[0]({ type: 'popup_set_controller', tabId: agentTabId, controller: 'agent' }, {}, resolve);
    });
    removeShouldFail = true;
    port3.deliver({ id: 8, method: 'close_tab', params: { tabId: agentTabId } });
    await sleep(20);
    assert.equal(port3.posted.find((m) => m.id === 8)?.ok, false, 'chrome.tabs.remove error propagates');
    assert.match(port3.posted.find((m) => m.id === 8)?.error, /Tab cannot be closed/);
    removeShouldFail = false;

    // Native port disconnect detaches all owned debugger sessions
    port3.deliver({ id: 9, method: 'cdp_attach', params: { tabId: agentTabId } });
    await sleep(10);
    const detachedBefore = detachedCalls.length;
    port3.triggerDisconnect();
    await sleep(10);
    assert.ok(detachedCalls.slice(detachedBefore).includes(agentTabId), 'port disconnect detaches owned debugger sessions');
  }

  // 5. Chrome bridge lifecycle, auth, multi-profile protection, reconnect preservation,
  //    browserMode enforcement, onCreated race, upload boundaries, secret screenshot masking,
  //    cross-backend last-used tab after Take Over, OOPIF, read-only purity, & scroll viewport
  {
    const sockPath = path.join(testRoot, 'bridge.sock');
    const shotsDir = path.join(testRoot, 'shots');
    const projectDir = path.join(testRoot, 'my-project');
    const outsideDir = path.join(testRoot, 'outside-secret');
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    const events = [];
    const bridge = createChromeBridge({
      socketPath: sockPath,
      emit: (channel, payload) => events.push({ channel, payload }),
      idleDetachMs: 600,
    });
    await bridge.start();

    // Minimal mock built-in browser manager so we can test cross-backend last-used tab & browserMode
    const builtinTabs = new Map();
    const makeBuiltinTab = (id, ownerKey, threadId) => ({
      id,
      backend: 'builtin',
      ownerKey,
      threadId,
      agentId: null,
      projectPath: projectDir,
      openedBy: 'agent',
      controller: 'agent',
      fullAccess: false,
      url: 'http://127.0.0.1:3000',
      title: 'Local Dev',
      loading: false,
      getUrl() { return this.url; },
      getTitle() { return this.title; },
      isLoading() { return this.loading; },
      refs: createRefState(),
      telemetry: createTabTelemetry(),
      oopifSessions: new Map(),
      oopifOwnerNodes: new Map(),
      secretTaintedNodes: new Map(),
      secretTaintedByEval: false,
      dialog: null,
      pendingPress: null,
      crashed: false,
      agentBusy: 0,
      viewport: null,
      lastUsedAt: Date.now(),
      cdp: {
        send: async (method) => {
          if (method === 'Page.captureScreenshot') return { data: SAMPLE_JPEG_BASE64 };
          return {};
        },
        sendToSession: async () => ({}),
      },
      markAgentInput() {
        if (this.controller === 'user') throw new Error(`The user is controlling tab ${this.id}; wait or ask them.`);
      },
    });
    const mockBuiltinManager = {
      parents: new Map(),
      findTab: (id) => builtinTabs.get(id) ?? null,
      tabsVisibleTo: (caller) => [...builtinTabs.values()].filter((t) => t.threadId === caller.threadId),
      resolveTabForCaller: (tabArg, caller, { mutating }) => {
        const tab = tabArg ? builtinTabs.get(tabArg) : [...builtinTabs.values()].find((t) => t.ownerKey === ownerKeyFor(caller));
        if (!tab) throw new Error('You have no browser tab yet. Open one with browser_open.');
        const access = checkTabAccess(tab, caller, { mutating });
        if (!access.ok) throw new Error(access.reason);
        return tab;
      },
      runOnTab: async (tab, caller, fn, { mutating }) => {
        const access = checkTabAccess(tab, caller, { mutating });
        if (!access.ok) throw new Error(access.reason);
        tab.lastUsedAt = Date.now();
        return fn(tab);
      },
      openTabForAgent: async (caller, { url }) => {
        const id = `t${builtinTabs.size + 1}`;
        const tab = makeBuiltinTab(id, ownerKeyFor(caller), caller.threadId);
        if (url) tab.url = url;
        builtinTabs.set(id, tab);
        return { tab, text: `Opened tab ${id}.` };
      },
      loadUrl: async (tab, url) => {
        tab.url = url;
        return { ok: true, text: `Tab ${tab.id} loaded ${url}.` };
      },
      closeTab: async (tab) => {
        builtinTabs.delete(tab.id);
      },
    };

    setBrowserManager(mockBuiltinManager, { screenshotsDirectory: shotsDir });
    setChromeBridge(bridge);
    const dualOffline = await runBrowserTool('browser_status', {}, { ...CHROME_CTX, browserMode: 'dual' });
    assert.match(dualOffline.text, /Durango Chrome · disconnected/);
    assert.match(dualOffline.text, /ChatGPT Chrome · private host started/);
    assert.doesNotMatch(dualOffline.text, /ChatGPT Chrome · connected/);

    // Auth rejection test: unauthenticated or wrong-token client is rejected & cannot inject tabs
    {
      const rogue = net.createConnection(sockPath);
      await new Promise((resolve) => rogue.once('connect', resolve));
      let rogueData = '';
      const rogueClosed = new Promise((resolve) => rogue.once('close', resolve));
      rogue.on('data', (c) => { rogueData += c.toString('utf8'); });
      rogue.write(`${JSON.stringify({ event: 'auth', token: 'wrong-token' })}\n`);
      rogue.write(`${JSON.stringify({ event: 'hello', profileId: 'evil', tabs: [{ tabId: 999, url: 'https://evil.test' }] })}\n`);
      await rogueClosed;
      assert.match(rogueData, /auth_error/);
      assert.equal(bridge.isConnected(), false, 'rogue client never connected');
      assert.equal(bridge.tabs.size, 0, 'rogue client injected zero tabs');
    }

    // Disconnected error guidance when Chrome IS allowed
    const disconnectedOpen = await runBrowserTool(
      'browser_open',
      { url: 'https://dash.cloudflare.com', target: 'chrome' },
      CHROME_CTX
    );
    assert.equal(disconnectedOpen.ok, false);
    assert.match(disconnectedOpen.text, /Durango Chrome Extension is not connected/);

    // Connect a mock authenticated extension client for profile-A over the real Unix socket
    const cdpLog = [];
    let nextChromeTabId = 200;
    const mockTabs = new Map([
      [100, { tabId: 100, windowId: 1, url: 'https://mail.example.com/inbox', title: 'Inbox', active: true, loading: false, agentOwned: false, controller: 'user', sharedByUser: false }],
    ]);
    const historyByTab = new Map([
      [200, { currentIndex: 1, entries: [{ id: 1, url: 'https://first.example/' }, { id: 2, url: 'https://second.example/' }] }],
    ]);
    let annotateOverlayInjectedId = null;
    let annotateOverlayRemovedId = null;
    let secretMaskInjectedId = null;
    let secretMaskRemovedId = null;
    let emitEarlyOnCreatedDuringOpen = false;
    let closeShouldError = false;
    let scrollIntoViewCallsDuringAnnotate = 0;
    let trackingAnnotate = false;
    let delayedEnterNav = null;
    let pagedNodes = null;
    const runtimeEvalExprs = [];
    const rpcLog = [];
    const mockTelemetryByTab = new Map();

    const connectMockClient = async (profileId = 'profile-A') => {
      const client = net.createConnection(sockPath);
      await new Promise((resolve) => client.once('connect', resolve));
      const sendToBridge = (obj) => client.write(`${JSON.stringify(obj)}\n`);
      const receivedEvents = [];

      let clientBuf = '';
      client.on('data', (chunk) => {
        clientBuf += chunk.toString('utf8');
        let idx = clientBuf.indexOf('\n');
        while (idx !== -1) {
          const line = clientBuf.slice(0, idx).trim();
          clientBuf = clientBuf.slice(idx + 1);
          if (!line) {
            idx = clientBuf.indexOf('\n');
            continue;
          }
          const req = JSON.parse(line);
          if (req.event) {
            receivedEvents.push(req);
            idx = clientBuf.indexOf('\n');
            continue;
          }
          const reply = (result) => sendToBridge({ id: req.id, ok: true, result });
          const failRpc = (error) => sendToBridge({ id: req.id, ok: false, error });
          rpcLog.push({ method: req.method, params: req.params });

          if (req.method === 'list_tabs') {
            reply({ tabs: [...mockTabs.values()] });
          } else if (req.method === 'activate_tab') {
            const targetTab = mockTabs.get(req.params.tabId);
            if (!targetTab) {
              failRpc(`No tab ${req.params.tabId}`);
            } else if (!targetTab.inAgentWindow) {
              reply({ tabId: targetTab.tabId, active: Boolean(targetTab.active), skippedUserWindow: true });
            } else {
              for (const other of mockTabs.values()) {
                if (other.windowId === targetTab.windowId) other.active = other.tabId === targetTab.tabId;
              }
              reply({ tabId: targetTab.tabId, active: true });
            }
          } else if (req.method === 'get_telemetry') {
            const bucket = mockTelemetryByTab.get(req.params.tabId) || { console: [], network: [] };
            if (req.params.kind === 'console') {
              let entries = [...bucket.console];
              if (req.params.level) {
                const lvl = String(req.params.level).toLowerCase();
                entries = entries.filter((e) => String(e.level).toLowerCase() === lvl);
              }
              if (req.params.clear) bucket.console = [];
              reply({ entries });
            } else {
              let entries = req.params.failedOnly ? bucket.network.filter((e) => e.failed) : [...bucket.network];
              if (req.params.requestId) {
                entries = entries.filter((e) => String(e.requestId) === String(req.params.requestId));
              }
              if (!req.params.includeBody && !req.params.requestId) {
                entries = entries.map((e) => {
                  const copy = { ...e };
                  delete copy.jsonBody;
                  return copy;
                });
              }
              if (req.params.clear) bucket.network = [];
              reply({ entries });
            }
          } else if (req.method === 'open_tab') {
            const tabId = nextChromeTabId++;
            // Simulate dedicated unfocused agent window (windowId: 2) so user window 1 stays untouched!
            for (const other of mockTabs.values()) {
              if (other.windowId === 2) other.active = false;
            }
            const tab = {
              tabId,
              windowId: 2,
              inAgentWindow: true,
              url: req.params.url || 'about:blank',
              title: 'New Tab',
              active: true,
              loading: false,
              agentOwned: true,
              controller: 'agent',
              sharedByUser: false,
            };
            mockTabs.set(tabId, tab);
            if (emitEarlyOnCreatedDuringOpen) {
              // Simulate an early provisional onCreated event arriving BEFORE open_tab replies!
              sendToBridge({
                event: 'tab_updated',
                tabId,
                changeInfo: { status: 'loading' },
                tab: { tabId, windowId: 2, inAgentWindow: true, url: 'about:blank', title: '', loading: true, agentOwned: false, controller: 'user', sharedByUser: false },
              });
              setTimeout(() => reply({ tab }), 20);
            } else {
              reply({ tab });
            }
          } else if (req.method === 'close_tab') {
            if (closeShouldError) {
              failRpc('Chrome refused to close tab');
            } else {
              mockTabs.delete(req.params.tabId);
              reply({ closed: true, tabId: req.params.tabId });
            }
          } else if (req.method === 'cdp_attach') {
            reply({ attached: true });
          } else if (req.method === 'cdp_detach') {
            reply({ detached: true });
          } else if (req.method === 'cdp_send') {
            const { tabId, sessionId = null, method, params } = req.params;
            cdpLog.push({ tabId, sessionId, method, params });

            if (method === 'DOM.scrollIntoViewIfNeeded' && trackingAnnotate) {
              scrollIntoViewCallsDuringAnnotate += 1;
              reply({});
            } else if (method === 'Page.getLayoutMetrics') {
              reply({ cssLayoutViewport: { clientWidth: 1440, clientHeight: 900 } });
            } else if (method === 'Page.navigate') {
              const t = mockTabs.get(tabId);
              if (t) {
                t.url = params.url;
                t.title = 'Dashboard';
              }
              reply({ frameId: 'main-frame' });
              setTimeout(() => {
                sendToBridge({ event: 'cdp_event', tabId, method: 'Page.frameNavigated', params: { frame: { id: 'main-frame', url: params.url } } });
                sendToBridge({ event: 'tab_updated', tabId, changeInfo: { status: 'complete', title: 'Dashboard' }, tab: mockTabs.get(tabId) });
                sendToBridge({ event: 'cdp_event', tabId, method: 'Page.loadEventFired', params: {} });
              }, 15);
            } else if (method === 'Page.getNavigationHistory') {
              reply(historyByTab.get(tabId) || { currentIndex: 0, entries: [{ id: 1, url: mockTabs.get(tabId)?.url || 'about:blank' }] });
            } else if (method === 'Page.navigateToHistoryEntry') {
              const h = historyByTab.get(tabId);
              const entry = h?.entries.find((e) => e.id === params.entryId);
              if (h && entry) {
                h.currentIndex = h.entries.indexOf(entry);
                const t = mockTabs.get(tabId);
                if (t) t.url = entry.url;
              }
              reply({});
              setTimeout(() => {
                if (entry?.url) {
                  sendToBridge({ event: 'cdp_event', tabId, method: 'Page.frameNavigated', params: { frame: { id: 'main-frame', url: entry.url } } });
                }
                sendToBridge({ event: 'cdp_event', tabId, method: 'Page.loadEventFired', params: {} });
              }, 10);
            } else if (method === 'Page.reload') {
              reply({});
              setTimeout(() => {
                sendToBridge({ event: 'cdp_event', tabId, method: 'Page.loadEventFired', params: {} });
              }, 10);
            } else if (method === 'Target.setAutoAttach') {
              reply({});
            } else if (method === 'Page.getFrameTree') {
              if (sessionId === 'oopif-session-1') {
                reply({ frameTree: { frame: { id: 'oopif-target-1', url: 'https://checkout.stripe.com/frame' }, childFrames: [] } });
              } else {
                reply({
                  frameTree: {
                    frame: { id: 'main-frame', url: mockTabs.get(tabId)?.url || '' },
                    childFrames: [
                      { frame: { id: 'oopif-target-1', url: 'https://checkout.stripe.com/frame' } },
                      { frame: { id: 'oopif-orphan-target', url: 'https://orphan.example.com/frame' } },
                    ],
                  },
                });
              }
            } else if (method === 'DOM.getFrameOwner') {
              if (params?.frameId === 'oopif-target-1') {
                reply({ backendNodeId: 50 });
              } else {
                failRpc('Frame owner not found');
              }
            } else if (method === 'Accessibility.getFullAXTree') {
              if (params?.frameId === 'oopif-target-1' || params?.frameId === 'oopif-orphan-target') {
                failRpc('Cross-origin OOPIF cannot be queried via parent frameId');
              } else if (sessionId === 'oopif-session-1') {
                reply({
                  nodes: [
                    { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'], backendDOMNodeId: 500 },
                    { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Pay with Stripe' }, backendDOMNodeId: 501 },
                  ],
                });
              } else if (sessionId === 'oopif-orphan-session') {
                reply({
                  nodes: [
                    { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'], backendDOMNodeId: 600 },
                    { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Orphan Button' }, backendDOMNodeId: 601 },
                  ],
                });
              } else {
                reply({
                  nodes: pagedNodes ?? [
                    { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['form', '3', '4', '5'], backendDOMNodeId: 1 },
                    { nodeId: 'form', parentId: '1', role: { value: 'form' }, name: { value: 'Profile' }, childIds: ['2'] },
                    { nodeId: '2', parentId: 'form', role: { value: 'button' }, name: { value: 'Save' }, backendDOMNodeId: 10 },
                    { nodeId: '3', parentId: '1', role: { value: 'textbox' }, name: { value: 'Search' }, backendDOMNodeId: 11 },
                    { nodeId: '4', parentId: '1', role: { value: 'button' }, name: { value: 'Upload avatar' }, backendDOMNodeId: 12 },
                    { nodeId: '5', parentId: '1', role: { value: 'Iframe' }, name: { value: 'Stripe' }, backendDOMNodeId: 50 },
                  ],
                });
              }
            } else if (method === 'DOM.getDocument') {
              reply({ root: { nodeId: 1 } });
            } else if (method === 'DOM.querySelectorAll') {
              reply({ nodeIds: [] });
            } else if (method === 'DOM.getContentQuads') {
              if (params.backendNodeId === 50) {
                reply({ quads: [[100, 200, 500, 200, 500, 400, 100, 400]] });
              } else if (sessionId === 'oopif-session-1' && params.backendNodeId === 501) {
                reply({ quads: [[20, 30, 60, 30, 60, 50, 20, 50]] });
              } else {
                reply({ quads: [[10, 20, 110, 20, 110, 60, 10, 60]] });
              }
            } else if (method === 'DOM.getNodeForLocation') {
              reply({ backendNodeId: 10 });
            } else if (method === 'DOM.resolveNode') {
              reply({ object: { objectId: `obj-${params.backendNodeId}` } });
            } else if (method === 'Runtime.callFunctionOn') {
              const fnSrc = String(params?.functionDeclaration || '');
              if (fnSrc.includes('isConnected')) {
                reply({ result: { value: { connected: true, isPassword: false, hasValue: true } } });
              } else {
                reply({ result: { value: { ok: true, isPassword: false } } });
              }
            } else if (method === 'Runtime.evaluate') {
              const expr = String(params?.expression || '');
              runtimeEvalExprs.push(expr);
              if (delayedEnterNav && expr.includes('MutationObserver')) {
                // Simulate navigation tearing down the old page's JS context mid-SPA settle
                // before tab_updated(loading) even arrives, then transitioning to the new page.
                const nav = delayedEnterNav;
                sendToBridge({ id: req.id, ok: false, error: 'Execution context was destroyed.' });
                setTimeout(() => {
                  const target = mockTabs.get(tabId);
                  if (target) {
                    target.url = nav.targetUrl;
                    target.title = nav.targetTitle;
                    target.loading = true;
                  }
                  sendToBridge({
                    event: 'cdp_event',
                    tabId,
                    method: 'Page.frameNavigated',
                    params: { frame: { id: 'main-frame', url: nav.targetUrl } },
                  });
                }, 40);
                setTimeout(() => {
                  const target = mockTabs.get(tabId);
                  if (target) target.loading = false;
                  sendToBridge({
                    event: 'cdp_event',
                    tabId,
                    method: 'Page.loadEventFired',
                    params: {},
                  });
                }, 110);
                idx = clientBuf.indexOf('\n');
                continue;
              }
              if (delayedEnterNav && expr.includes('readyState: document.readyState')) {
                const target = mockTabs.get(tabId);
                const ready = target && !target.loading && target.url === delayedEnterNav.targetUrl;
                reply({
                  result: {
                    value: {
                      readyState: ready ? 'complete' : 'loading',
                      url: target?.url || 'about:blank',
                      title: target?.title || '',
                    },
                  },
                });
                idx = clientBuf.indexOf('\n');
                continue;
              }
              if (expr.includes('devicePixelRatio')) {
                reply({ result: { type: 'number', value: 2 } });
                idx = clientBuf.indexOf('\n');
                continue;
              }
              const annMatch = expr.match(/__durango_annotate_[0-9a-f]+__/);
              if (annMatch) {
                if (expr.includes('appendChild')) annotateOverlayInjectedId = annMatch[0];
                else if (expr.includes('el.remove()')) annotateOverlayRemovedId = annMatch[0];
              }
              const secMatch = expr.match(/__durango_secret_mask_[0-9a-f]+__/);
              if (secMatch) {
                if (expr.includes('appendChild')) secretMaskInjectedId = secMatch[0];
                else if (expr.includes('el.remove()')) secretMaskRemovedId = secMatch[0];
              }
              reply({ result: { type: 'boolean', value: true } });
            } else if (method === 'Page.captureScreenshot') {
              reply({ data: SAMPLE_JPEG_BASE64 });
            } else {
              reply({});
            }
          } else {
            reply({});
          }
          idx = clientBuf.indexOf('\n');
        }
      });

      // Authenticate + hello
      sendToBridge({ event: 'auth', token: bridge.authToken });
      sendToBridge({ event: 'hello', version: '1.0.0', profileId, tabs: [...mockTabs.values()] });
      await sleep(50);
      return { client, sendToBridge, receivedEvents };
    };

    let connA = await connectMockClient('profile-A');
    assert.equal(bridge.isConnected(), true);
    assert.ok(connA.receivedEvents.some((e) => e.event === 'hello_ack' && e.ok === true && e.profileId === 'profile-A'));

    // Multi-profile hijacking test: a second profile connecting while profile-A is active MUST be rejected!
    {
      const connB = net.createConnection(sockPath);
      await new Promise((resolve) => connB.once('connect', resolve));
      let bBuf = '';
      const bClosed = new Promise((resolve) => connB.once('close', resolve));
      connB.on('data', (c) => { bBuf += c.toString('utf8'); });
      connB.write(`${JSON.stringify({ event: 'auth', token: bridge.authToken })}\n`);
      connB.write(`${JSON.stringify({ event: 'hello', profileId: 'profile-B', tabs: [{ tabId: 777, url: 'https://other-profile.example' }] })}\n`);
      await bClosed;
      assert.match(bBuf, /"hello_ack"/);
      assert.match(bBuf, /"ok":false/);
      assert.equal(bridge.status().profileId, 'profile-A', 'profile-A remains active');
      assert.equal(bridge.findTab('c1')?.url, 'https://mail.example.com/inbox', 'profile-A tabs untouched');
    }

    // Finding 1: browserMode enforcement (builtin-only, off, read-only MUST block Chrome!)
    {
      const builtinOnlyCtx = { threadId: 'thread-a', browserMode: 'builtin', accessMode: 'full-access' };
      const statusBuiltin = await runBrowserTool('browser_status', {}, builtinOnlyCtx);
      assert.equal(statusBuiltin.ok, true);
      assert.doesNotMatch(statusBuiltin.text, /Signed-in Chrome/, 'builtin-only status does not enumerate Chrome tabs');
      assert.doesNotMatch(statusBuiltin.text, /mail\.example\.com/);

      const openChromeBlocked = await runBrowserTool('browser_open', { url: 'https://dash.example.com', target: 'chrome' }, builtinOnlyCtx);
      assert.equal(openChromeBlocked.ok, false);
      assert.match(openChromeBlocked.text, /disabled/i);

      const explicitC1Blocked = await runBrowserTool('browser_snapshot', { tab: 'c1' }, builtinOnlyCtx);
      assert.equal(explicitC1Blocked.ok, false);
      assert.match(explicitC1Blocked.text, /disabled/i);

      // Read-only mode also blocks Chrome completely (status, c1, open)
      const roCtx = { threadId: 'thread-a', browserMode: 'durango-chrome', accessMode: 'read-only' };
      const statusRo = await runBrowserTool('browser_status', {}, roCtx);
      assert.equal(statusRo.ok, true);
      assert.doesNotMatch(statusRo.text, /Signed-in Chrome/, 'read-only does not enumerate Chrome tabs');
      const snapRoC1 = await runBrowserTool('browser_snapshot', { tab: 'c1' }, roCtx);
      assert.equal(snapRoC1.ok, false);
      assert.match(snapRoC1.text, /Read only mode/i);
    }

    // Split multi-byte UTF-8 ("Café") arriving on bridge socket does not corrupt tab title
    {
      const utf8Payload = Buffer.from(
        `${JSON.stringify({ event: 'tab_updated', tabId: 100, changeInfo: { title: 'Café Inbox' }, tab: { ...mockTabs.get(100), title: 'Café Inbox' } })}\n`,
        'utf8'
      );
      const splitAt = utf8Payload.indexOf(0xc3) + 1;
      connA.client.write(utf8Payload.subarray(0, splitAt));
      await sleep(15);
      connA.client.write(utf8Payload.subarray(splitAt));
      await sleep(30);
      assert.equal(bridge.findTab('c1')?.title, 'Café Inbox', 'bridge StringDecoder preserves split UTF-8 Café');
    }

    // Status hides personal unshared Chrome tabs by default (showing only count + opt-in hint),
    // and lists them when `include_user_tabs: true` is passed.
    const status1 = await runBrowserTool('browser_status', {}, CHROME_CTX);
    assert.equal(status1.ok, true);
    assert.match(status1.text, /Signed-in Chrome \(Durango Extension\)/);
    assert.match(status1.text, /1 personal user Chrome tab hidden/);
    assert.match(status1.text, /include_user_tabs: true/);
    assert.doesNotMatch(status1.text, /mail\.example\.com\/inbox/, 'personal user Chrome URL hidden by default');

    assert.doesNotMatch(status1.text, /cua_repl|private host/);
    const dualCtx = { ...CHROME_CTX, browserMode: 'dual' };
    const dualStatus = await runBrowserTool('browser_status', {}, dualCtx);
    assert.match(dualStatus.text, /Durango Chrome · connected/);
    assert.match(dualStatus.text, /ChatGPT Chrome · private host started.*cua_repl/);
    assert.doesNotMatch(dualStatus.text, /mail\.example\.com/);
    const dualReadOnly = { ...dualCtx, accessMode: 'read-only' };
    const readStatus = await runBrowserTool('browser_status', { include_user_tabs: true }, dualReadOnly);
    assert.doesNotMatch(readStatus.text, /cua_repl|Chrome|mail\.example\.com/);
    assert.equal((await runBrowserTool('browser_snapshot', { tab: 'c1' }, dualReadOnly)).ok, false);
    const dualUnshared = await runBrowserTool('browser_click', { tab: 'c1', x: 25, y: 35 }, dualCtx);
    assert.equal(dualUnshared.ok, false, 'dual mode preserves Durango tab sharing permissions');
    assert.match(dualUnshared.text, /Let agent use this tab/);

    const statusAll = await runBrowserTool('browser_status', { include_user_tabs: true }, CHROME_CTX);
    assert.equal(statusAll.ok, true);
    assert.match(statusAll.text, /Signed-in Chrome \(Durango Extension\)/);
    assert.match(statusAll.text, /c1 · https:\/\/mail\.example\.com\/inbox/);
    assert.match(statusAll.text, /read-only/);

    // Finding 10: browser_console / browser_network with clear: true refused on unshared user tab & read-only
    const clearUnsharedConsole = await runBrowserTool('browser_console', { tab: 'c1', clear: true }, CHROME_CTX);
    assert.equal(clearUnsharedConsole.ok, false, 'clear: true refused on unshared user Chrome tab');
    assert.match(clearUnsharedConsole.text, /Let agent use this tab/);

    // User shares c1 -> click works, BUT browser_close MUST STILL BE REFUSED (Finding 11)!
    connA.sendToBridge({ event: 'tab_shared_changed', tabId: 100, sharedByUser: true, controller: 'agent' });
    await sleep(30);
    const clickShared = await runBrowserTool('browser_click', { tab: 'c1', x: 25, y: 35 }, CHROME_CTX);
    assert.equal(clickShared.ok, true);

    // Finding 11: shared user tab cannot be closed via browser_close
    const closeSharedUser = await runBrowserTool('browser_close', { tab: 'c1' }, CHROME_CTX);
    assert.equal(closeSharedUser.ok, false, 'browser_close refuses shared personal Chrome tab');
    assert.match(closeSharedUser.text, /Revoke/i);
    assert.ok(bridge.findTab('c1'), 'shared user tab remains open');

    // Finding 5: shared user Chrome tab must NOT default fullAccess: true (blocks file:///etc/passwd in workspace-write!)
    const navFileOnShared = await runBrowserTool(
      'browser_navigate',
      { tab: 'c1', url: 'file:///etc/passwd' },
      { threadId: 'thread-a', projectPath: projectDir, accessMode: 'workspace-write', browserMode: 'durango-chrome' }
    );
    assert.equal(navFileOnShared.ok, false, 'shared Chrome tab enforces workspace-write URL boundary');
    assert.match(navFileOnShared.text, /project directory/i);

    // Revoking sharing blocks mutations again
    connA.sendToBridge({ event: 'tab_shared_changed', tabId: 100, sharedByUser: false, controller: 'user' });
    await sleep(30);
    const clickAfterRevoke = await runBrowserTool('browser_click', { tab: 'c1', x: 25, y: 35 }, CHROME_CTX);
    assert.equal(clickAfterRevoke.ok, false);

    // Finding 2: onCreated-before-open_tab race -> provisional user wrapper MUST get authoritative agent ownership!
    emitEarlyOnCreatedDuringOpen = true;
    const opened = await runBrowserTool(
      'browser_open',
      { url: 'https://dash.example.com', target: 'chrome' },
      { ...CHROME_CTX, projectPath: projectDir }
    );
    emitEarlyOnCreatedDuringOpen = false;
    assert.equal(opened.ok, true);
    assert.match(opened.text, /Opened Chrome tab c2/);
    assert.match(opened.text, /Tab c2 ·/, 'browser_open returns inline accessibility outline by default');
    const openRpc = rpcLog.findLast((r) => r.method === 'open_tab');
    assert.equal(openRpc?.params?.active, false, 'openTabForAgent passes active: false so user Chrome window is never hijacked');
    const c2Tab = bridge.findTab('c2');
    assert.equal(c2Tab.inAgentWindow, true, 'c2 marked inAgentWindow after open_tab');
    assert.equal(c2Tab.active, true, 'c2 marked active inside dedicated agent window');
    assert.equal(bridge.findTab('c1')?.active, true, 'user tab c1 in window 1 remains active');
    assert.equal(c2Tab.openedBy, 'agent', 'early onCreated race resolved to openedBy=agent');
    assert.equal(c2Tab.ownerKey, 'thread-a', 'early onCreated race resolved to ownerKey=thread-a');
    assert.equal(c2Tab.threadId, 'thread-a');
    assert.equal(c2Tab.controller, 'agent');
    assert.ok(c2Tab.idleDetachTimer, 'idle detach timer armed on raced tab');

    // Tab activation tracking + ensureAwake activates inactive tab ONLY inside agent window (skips user window!)
    {
      connA.sendToBridge({ event: 'tab_activated', tabId: 201, windowId: 2 });
      await sleep(25);
      assert.equal(c2Tab.active, false, 'tab_activated for sibling in agent window marks c2 inactive');
      const activateCountBefore = rpcLog.filter((r) => r.method === 'activate_tab' && r.params.tabId === 200).length;
      const clickAwake = await runBrowserTool('browser_click', { tab: 'c2', x: 10, y: 10, snapshot: false }, CHROME_CTX);
      assert.equal(clickAwake.ok, true);
      assert.doesNotMatch(clickAwake.text, /Tab c2 ·/, 'snapshot: false omits inline outline');
      const activateCountAfter = rpcLog.filter((r) => r.method === 'activate_tab' && r.params.tabId === 200).length;
      assert.equal(activateCountAfter, activateCountBefore + 1, 'ensureAwake called activate_tab for inactive tab inside agent window');
      assert.equal(c2Tab.active, true, 'c2 marked active after ensureAwake');

      // Already active -> no redundant activate_tab RPC
      const clickAlreadyActive = await runBrowserTool('browser_click', { tab: 'c2', x: 12, y: 12 }, CHROME_CTX);
      assert.equal(clickAlreadyActive.ok, true);
      assert.match(clickAlreadyActive.text, /Tab c2 ·/, 'browser_click includes inline snapshot by default');
      assert.equal(
        rpcLog.filter((r) => r.method === 'activate_tab' && r.params.tabId === 200).length,
        activateCountAfter,
        'no redundant activate_tab when tab is already active'
      );

      // Tab in user window (inAgentWindow === false) -> ensureAwake NEVER calls activate_tab!
      connA.sendToBridge({ event: 'tab_shared_changed', tabId: 100, sharedByUser: true, controller: 'agent' });
      await sleep(25);
      const c1Tab = bridge.findTab('c1');
      c1Tab.active = false;
      assert.equal(c1Tab.inAgentWindow, false);
      const userWinActBefore = rpcLog.filter((r) => r.method === 'activate_tab' && r.params.tabId === 100).length;
      const clickUserWinTab = await runBrowserTool('browser_click', { tab: 'c1', x: 20, y: 20, snapshot: false }, CHROME_CTX);
      assert.equal(clickUserWinTab.ok, true);
      assert.equal(
        rpcLog.filter((r) => r.method === 'activate_tab' && r.params.tabId === 100).length,
        userWinActBefore,
        'ensureAwake never calls activate_tab on a tab in the user window'
      );
      connA.sendToBridge({ event: 'tab_shared_changed', tabId: 100, sharedByUser: false, controller: 'user' });
      c1Tab.active = true;
      await sleep(25);
    }

    // Buffered extension telemetry via get_telemetry RPC + Network-First Read querying & redaction
    {
      mockTelemetryByTab.set(200, {
        console: [
          { ts: Date.now(), level: 'log', text: 'hello from worker buffer', url: 'https://dash.example.com/app.js', line: 12 },
          { ts: Date.now(), level: 'error', text: 'boom error', url: 'https://dash.example.com/app.js', line: 42 },
        ],
        network: [
          {
            requestId: '1',
            ts: Date.now(),
            method: 'GET',
            url: 'https://dash.example.com/api/orders?api_key=leak-key-123&page=1',
            type: 'Fetch',
            status: 200,
            statusText: 'OK',
            mimeType: 'application/json',
            ok: true,
            failed: false,
            errorText: '',
            hasJsonBody: true,
            jsonShape: { kind: 'object', keys: ['items', 'token'], collectionPath: 'items', rowCount: 3, sampleKeys: ['id', 'customer'] },
            jsonBody: {
              items: [
                { id: 'ord-1', customer: 'Alice', total: 42 },
                { id: 'ord-2', customer: 'Bob', total: 88 },
                { id: 'ord-3', customer: 'Carol', total: 15 },
              ],
              authorization: 'Bearer chrome-secret-xyz',
              access_token: ['tok', 'chrome', 'secret'].join('-'),
            },
          },
          { requestId: '2', ts: Date.now(), method: 'POST', url: 'https://dash.example.com/fail', type: 'Fetch', status: 500, statusText: 'Internal Error', mimeType: 'application/json', ok: false, failed: true, errorText: '' },
        ],
      });
      const consoleErr = await runBrowserTool('browser_console', { tab: 'c2', level: 'error' }, CHROME_CTX);
      assert.equal(consoleErr.ok, true);
      assert.match(consoleErr.text, /boom error/);
      assert.doesNotMatch(consoleErr.text, /hello from worker buffer/);

      // Network-First Read: json_only + url_includes + request_id + path + offset/limit + redaction
      const netJsonList = await runBrowserTool('browser_network', { tab: 'c2', json_only: true, url_includes: '/api/orders' }, CHROME_CTX);
      assert.equal(netJsonList.ok, true);
      assert.match(netJsonList.text, /\[1\] GET 200 OK https:\/\/dash\.example\.com\/api\/orders\?api_key=\[redacted\]&page=1/);
      assert.match(netJsonList.text, /\[JSON: 3 rows/);
      assert.doesNotMatch(netJsonList.text, /leak-key-123/);

      const netSlice = await runBrowserTool(
        'browser_network',
        { tab: 'c2', request_id: '1', path: 'items', offset: 1, limit: 1 },
        CHROME_CTX
      );
      assert.equal(netSlice.ok, true);
      assert.match(netSlice.text, /"customer": "Bob"/);
      assert.doesNotMatch(netSlice.text, /"customer": "Alice"/);

      const netFullBody = await runBrowserTool('browser_network', { tab: 'c2', request_id: '1' }, CHROME_CTX);
      assert.equal(netFullBody.ok, true);
      assert.doesNotMatch(netFullBody.text, /chrome-secret-xyz|tok-chrome-secret/);
      assert.match(netFullBody.text, /"authorization": "\[redacted\]"/);

      const netQuery = await runBrowserTool('browser_network', { tab: 'c2', query: 'Carol' }, CHROME_CTX);
      assert.equal(netQuery.ok, true);
      assert.match(netQuery.text, /\/api\/orders/);

      // page.network() in browser_repl returns structured scrubbed JSON entries cleanly
      const replNet = await runBrowserTool(
        'browser_repl',
        {
          tab: 'c2',
          code: `
            const res = await page.network({ jsonOnly: true, urlIncludes: '/api/orders', includeBody: true });
            const single = await page.network({ requestId: '1', path: 'items', offset: 0, limit: 2 });
            return {
              count: res.entries.length,
              firstCustomer: res.entries[0]?.json?.items?.[0]?.customer,
              redactedAuth: res.entries[0]?.body?.authorization,
              slicedCount: single.json?.length,
              hasText: String(res).includes('/api/orders'),
            };
          `,
        },
        CHROME_CTX
      );
      assert.equal(replNet.ok, true, replNet.text);
      assert.match(replNet.text, /"count": 1/);
      assert.match(replNet.text, /"firstCustomer": "Alice"/);
      assert.match(replNet.text, /"redactedAuth": "\[redacted\]"/);
      assert.match(replNet.text, /"slicedCount": 2/);
      assert.match(replNet.text, /"hasText": true/);

      const netFail = await runBrowserTool('browser_network', { tab: 'c2', failed_only: true, clear: true }, CHROME_CTX);
      assert.equal(netFail.ok, true);
      assert.match(netFail.text, /POST 500 Internal Error https:\/\/dash\.example\.com\/fail/);
      assert.doesNotMatch(netFail.text, /\/api\/orders/);
      const netAfterClear = await runBrowserTool('browser_network', { tab: 'c2' }, CHROME_CTX);
      assert.match(netAfterClear.text, /No network requests recorded/);

      // POST 201 JSON + plain-text body capture + specific bodyUnavailableReason diagnostics (never generic "(no captured JSON body)")
      mockTelemetryByTab.set(200, {
        console: [],
        network: [
          {
            requestId: 'post201',
            ts: Date.now(),
            method: 'POST',
            url: 'https://dash.example.com/api/widgets',
            type: 'Fetch',
            status: 201,
            statusText: 'Created',
            mimeType: '',
            responseContentType: 'application/json',
            ok: true,
            failed: false,
            errorText: '',
            hasJsonBody: true,
            jsonShape: { kind: 'object', keys: ['id', 'status', 'api_key'] },
            jsonBody: { id: 'w_201', status: 'created', api_key: 'sk_live_' + 'post201_secret_val' },
          },
          {
            requestId: 'csv200',
            ts: Date.now(),
            method: 'GET',
            url: 'https://dash.example.com/api/export.csv',
            type: 'Fetch',
            status: 200,
            statusText: 'OK',
            mimeType: 'text/csv',
            ok: true,
            failed: false,
            errorText: '',
            hasJsonBody: false,
            hasTextBody: true,
            byteLength: 26,
            textBody: 'id,name\n1,Alice\n2,Bob',
          },
          {
            requestId: 'nocontent204',
            ts: Date.now(),
            method: 'DELETE',
            url: 'https://dash.example.com/api/widgets/1',
            type: 'Fetch',
            status: 204,
            statusText: 'No Content',
            mimeType: '',
            ok: true,
            failed: false,
            errorText: '',
            hasJsonBody: false,
            bodyUnavailableReason: 'no_content',
          },
          {
            requestId: 'oversized201',
            ts: Date.now(),
            method: 'POST',
            url: 'https://dash.example.com/api/bulk',
            type: 'Fetch',
            status: 201,
            statusText: 'Created',
            mimeType: 'application/json',
            ok: true,
            failed: false,
            errorText: '',
            hasJsonBody: false,
            bodyUnavailableReason: 'body_too_large',
            bodyUnavailableDetail: 'encoded 512 KiB',
          },
        ],
      });

      const post201Res = await runBrowserTool('browser_network', { tab: 'c2', request_id: 'post201' }, CHROME_CTX);
      assert.equal(post201Res.ok, true);
      assert.match(post201Res.text, /POST 201 Created/);
      assert.match(post201Res.text, /"id": "w_201"/);
      assert.match(post201Res.text, /"api_key": "\[redacted\]"/);
      assert.doesNotMatch(post201Res.text, /post201_secret_val/);

      const csvRes = await runBrowserTool('browser_network', { tab: 'c2', request_id: 'csv200' }, CHROME_CTX);
      assert.equal(csvRes.ok, true);
      assert.match(csvRes.text, /\[TEXT:/);
      assert.match(csvRes.text, /id,name\n1,Alice/);

      const noContentRes = await runBrowserTool('browser_network', { tab: 'c2', request_id: 'nocontent204' }, CHROME_CTX);
      assert.equal(noContentRes.ok, true);
      assert.match(noContentRes.text, /HTTP 204 has no response body/);
      assert.doesNotMatch(noContentRes.text, /\(no captured JSON body\)/);

      const oversizedRes = await runBrowserTool('browser_network', { tab: 'c2', request_id: 'oversized201' }, CHROME_CTX);
      assert.equal(oversizedRes.ok, true);
      assert.match(oversizedRes.text, /exceeded 256 KiB capture cap \(encoded 512 KiB\)/);

      const replNetDiag = await runBrowserTool(
        'browser_repl',
        {
          tab: 'c2',
          code: `
            const p201 = await page.network({ requestId: 'post201' });
            const csv = await page.network({ requestId: 'csv200' });
            const big = await page.network({ requestId: 'oversized201' });
            return {
              createdId: p201.json?.id,
              csvBody: csv.textBody,
              csvAlias: csv.body,
              bigReason: big.bodyUnavailableReason,
              bigDetail: big.bodyUnavailableDetail,
            };
          `,
        },
        CHROME_CTX
      );
      assert.equal(replNetDiag.ok, true, replNetDiag.text);
      assert.match(replNetDiag.text, /"createdId": "w_201"/);
      assert.match(replNetDiag.text, /"csvBody": "id,name\\n1,Alice\\n2,Bob"/);
      assert.match(replNetDiag.text, /"csvAlias": "id,name\\n1,Alice\\n2,Bob"/);
      assert.match(replNetDiag.text, /"bigReason": "body_too_large"/);
      assert.match(replNetDiag.text, /"bigDetail": "encoded 512 KiB"/);
    }

    // Finding 4: Disconnect & reconnect preserves ownership, threadId, c2 id, AND respects controller='user' from extension!
    {
      connA.client.destroy();
      await sleep(50);
      assert.equal(bridge.isConnected(), false);
      // User clicked Take Over on Chrome tab 200 while disconnected
      mockTabs.get(200).controller = 'user';
      connA = await connectMockClient('profile-A');
      assert.equal(bridge.isConnected(), true);
      const restored = bridge.findTab('c2');
      assert.ok(restored, 'c2 id preserved across reconnect');
      assert.equal(restored.openedBy, 'agent', 'openedBy preserved across reconnect');
      assert.equal(restored.ownerKey, 'thread-a', 'ownerKey preserved across reconnect');
      assert.equal(restored.threadId, 'thread-a', 'threadId preserved across reconnect');
      assert.equal(restored.controller, 'user', 'controller=user from extension respected across reconnect');

      // Hand back for remaining tests
      mockTabs.get(200).controller = 'agent';
      connA.sendToBridge({ event: 'tab_controller_changed', tabId: 200, controller: 'agent' });
      await sleep(30);
    }

    // Finding 7: Cross-backend last-used tab after Take Over!
    // Open built-in t1, then use Chrome c2, then user takes over c2 -> omitting `tab` MUST report Take Over on c2, NOT silently click t1!
    {
      const openBuiltin = await runBrowserTool('browser_open', { url: 'http://127.0.0.1:3000', target: 'builtin' }, { ...CHROME_CTX, projectPath: projectDir });
      assert.equal(openBuiltin.ok, true);
      // Now interact with c2 so c2 is the last-used tab
      const clickC2 = await runBrowserTool('browser_click', { tab: 'c2', x: 15, y: 15 }, CHROME_CTX);
      assert.equal(clickC2.ok, true);
      // Read-only clear: true refusal on built-in t1 too!
      const roClearBuiltin = await runBrowserTool('browser_console', { tab: 't1', clear: true }, { threadId: 'thread-a', accessMode: 'read-only', browserMode: 'builtin' });
      assert.equal(roClearBuiltin.ok, false);
      assert.match(roClearBuiltin.text, /Read only mode/i);
      const roClearNetBuiltin = await runBrowserTool('browser_network', { tab: 't1', clear: true }, { threadId: 'thread-a', accessMode: 'read-only', browserMode: 'builtin' });
      assert.equal(roClearNetBuiltin.ok, false);
      assert.match(roClearNetBuiltin.text, /Read only mode/i);

      // User takes over c2
      connA.sendToBridge({ event: 'tab_controller_changed', tabId: 200, controller: 'user' });
      await sleep(30);
      // Omit `tab` on browser_click -> MUST fail with Take Over on c2 instead of falling back to t1!
      const omittedAfterTakeOver = await runBrowserTool('browser_click', { x: 15, y: 15 }, CHROME_CTX);
      assert.equal(omittedAfterTakeOver.ok, false);
      assert.match(omittedAfterTakeOver.text, /The user is controlling tab c2/, 'omitted tab surfaces Take Over error on c2 instead of silently clicking t1');

      // Hand back c2
      connA.sendToBridge({ event: 'tab_controller_changed', tabId: 200, controller: 'agent' });
      await sleep(30);
    }

    // Finding 3: cdp_detached with canceled_by_user transitions controller='user' and clears refs/dialog/autoAttach
    {
      const tab = bridge.findTab('c2');
      tab.dialog = { type: 'alert', message: 'stale' };
      tab.autoAttachEnabled = true;
      connA.sendToBridge({ event: 'cdp_detached', tabId: 200, reason: 'canceled_by_user' });
      await sleep(30);
      assert.equal(tab.controller, 'user', 'canceled_by_user sets controller=user');
      assert.equal(tab.autoAttachEnabled, false, 'canceled_by_user resets autoAttachEnabled');
      assert.equal(tab.dialog, null, 'canceled_by_user clears stale dialog');
      const blockedAfterDetach = await runBrowserTool('browser_click', { tab: 'c2', x: 10, y: 10 }, CHROME_CTX);
      assert.equal(blockedAfterDetach.ok, false);
      assert.match(blockedAfterDetach.text, /The user is controlling tab c2/);

      // Hand back
      connA.sendToBridge({ event: 'tab_controller_changed', tabId: 200, controller: 'agent' });
      await sleep(30);
    }

    // Finding 9 & 10: OOPIF (valid owner gets clickable ref; orphan/unresolved owner omits clickable ref)
    // + annotated screenshot uses unique random overlay ID and never calls scrollIntoView
    connA.sendToBridge({
      event: 'cdp_event',
      tabId: 200,
      method: 'Target.attachedToTarget',
      params: { sessionId: 'oopif-session-1', targetInfo: { targetId: 'oopif-target-1', type: 'iframe', url: 'https://checkout.stripe.com/frame' } },
    });
    connA.sendToBridge({
      event: 'cdp_event',
      tabId: 200,
      method: 'Target.attachedToTarget',
      params: { sessionId: 'oopif-orphan-session', targetInfo: { targetId: 'oopif-orphan-target', type: 'iframe', url: 'https://orphan.example.com/frame' } },
    });
    await sleep(20);

    trackingAnnotate = true;
    scrollIntoViewCallsDuringAnnotate = 0;
    const snap = await runBrowserTool(
      'browser_snapshot',
      { tab: 'c2', screenshot: true, annotate: true },
      CHROME_CTX
    );
    trackingAnnotate = false;
    assert.equal(snap.ok, true);
    assert.match(snap.text, /button "Pay with Stripe" \[ref=e\d+\]/, 'matched OOPIF button gets clickable ref');
    assert.match(snap.text, /button "Orphan Button"/, 'orphan OOPIF text still visible');
    assert.doesNotMatch(snap.text, /button "Orphan Button" \[ref=e\d+\]/, 'orphan OOPIF with unresolved owner does NOT emit clickable ref');
    assert.ok(annotateOverlayInjectedId && /^__durango_annotate_[0-9a-f]+__$/.test(annotateOverlayInjectedId), 'unique random annotate overlay ID used');
    assert.equal(annotateOverlayRemovedId, annotateOverlayInjectedId, 'exact random annotate overlay ID removed in finally');
    assert.equal(scrollIntoViewCallsDuringAnnotate, 0, 'annotate snapshot never calls scrollIntoView');
    const shotCdp = cdpLog.findLast((c) => c.method === 'Page.captureScreenshot');
    assert.ok(shotCdp?.params?.clip && shotCdp.params.clip.scale < 1, 'Retina Chrome screenshot requests GPU-downscaled clip');

    // Built-in tab falling back from empty capturePage to CDP Page.captureScreenshot also downscales HiDPI viewports.
    {
      const sent = [];
      const fallbackTab = {
        id: 't99',
        backend: 'builtin',
        view: {
          webContents: {
            capturePage: async () => ({ isEmpty: () => true }),
          },
        },
        refs: createRefState(),
        cdp: {
          send: async (method, params) => {
            sent.push({ method, params });
            if (method === 'Page.getLayoutMetrics') {
              return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 } };
            }
            if (method === 'Runtime.evaluate' && String(params?.expression).includes('devicePixelRatio')) {
              return { result: { value: 2 } };
            }
            if (method === 'Page.captureScreenshot') {
              return { data: SAMPLE_JPEG_BASE64 };
            }
            return {};
          },
        },
      };
      const shot = await captureScreenshot(fallbackTab, { directory: '' });
      assert.ok(shot.data, 'built-in CDP fallback returned JPEG');
      const captureCall = sent.find((c) => c.method === 'Page.captureScreenshot');
      assert.ok(captureCall?.params?.clip, 'built-in CDP fallback computes HiDPI clip');
      assert.equal(captureCall.params.clip.scale, 0.5, 'built-in CDP fallback caps 1280*2px viewport to 1280px');
    }

    // Click matched OOPIF ref -> coordinates include iframe offset (100+40=140, 200+40=240)
    const stripeRef = snap.text.match(/button "Pay with Stripe" \[ref=(e\d+)\]/)?.[1];
    const cdpLenBefore = cdpLog.length;
    const clickOopif = await runBrowserTool('browser_click', { tab: 'c2', ref: stripeRef }, CHROME_CTX);
    assert.equal(clickOopif.ok, true);
    const mousePressed = cdpLog.slice(cdpLenBefore).find((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed');
    assert.equal(mousePressed.params.x, 140);
    assert.equal(mousePressed.params.y, 240);

    // Finding 16: browser_scroll with omitted x/y uses real viewport from Page.getLayoutMetrics (1440x900 -> center 720, 450)
    const cdpLenScroll = cdpLog.length;
    const scrollDir = await runBrowserTool('browser_scroll', { tab: 'c2', direction: 'down', amount: 300 }, CHROME_CTX);
    assert.equal(scrollDir.ok, true);
    const wheelEv = cdpLog.slice(cdpLenScroll).find((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseWheel');
    assert.equal(wheelEv.params.x, 720, 'default scroll x uses real viewport center (1440/2)');
    assert.equal(wheelEv.params.y, 450, 'default scroll y uses real viewport center (900/2)');

    // Finding 5: browser_upload resolves relative path against caller.projectPath & enforces canonical workspace boundary!
    const uploadRef = snap.text.match(/button "Upload avatar" \[ref=(e\d+)\]/)?.[1];
    const insideFile = path.join(projectDir, 'avatar.txt');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    const escapingSymlink = path.join(projectDir, 'escape-link.txt');
    await fs.writeFile(insideFile, 'png-bytes');
    await fs.writeFile(outsideFile, 'top-secret');
    await fs.symlink(outsideFile, escapingSymlink);

    // Relative path resolves against projectDir (even though process.cwd() is code/)
    const relUpload = await runBrowserTool(
      'browser_upload',
      { tab: 'c2', ref: uploadRef, files: ['avatar.txt'] },
      { threadId: 'thread-a', projectPath: projectDir, accessMode: 'workspace-write', browserMode: 'durango-chrome' }
    );
    assert.equal(relUpload.ok, true, 'relative upload path resolved against caller.projectPath');
    const expectedRealInside = await fs.realpath(insideFile);
    assert.ok(cdpLog.some((c) => c.method === 'DOM.setFileInputFiles' && c.params.files[0] === expectedRealInside));

    // Direct outside path blocked in workspace-write
    const outsideUpload = await runBrowserTool(
      'browser_upload',
      { tab: 'c2', ref: uploadRef, files: [outsideFile] },
      { threadId: 'thread-a', projectPath: projectDir, accessMode: 'workspace-write', browserMode: 'durango-chrome' }
    );
    assert.equal(outsideUpload.ok, false);
    assert.match(outsideUpload.text, /outside the project directory/i);

    // Symlink inside projectDir pointing outside projectDir blocked via fs.realpath in workspace-write!
    const symlinkUpload = await runBrowserTool(
      'browser_upload',
      { tab: 'c2', ref: uploadRef, files: ['escape-link.txt'] },
      { threadId: 'thread-a', projectPath: projectDir, accessMode: 'workspace-write', browserMode: 'durango-chrome' }
    );
    assert.equal(symlinkUpload.ok, false, 'symlink escaping workspace rejected in workspace-write');
    assert.match(symlinkUpload.text, /outside the project directory/i);

    // Finding 8: Defense-in-depth for dsr_… secrets in screenshots
    const searchRef = snap.text.match(/textbox "Search" \[ref=(e\d+)\]/)?.[1];
    const secretRef = saveSecretRef('super-secret-api-key-999', 'thread-a');
    const typeSecret = await runBrowserTool(
      'browser_type',
      { tab: 'c2', ref: searchRef, text: secretRef },
      CHROME_CTX
    );
    assert.equal(typeSecret.ok, true);
    assert.doesNotMatch(typeSecret.text, /super-secret-api-key-999/);
    secretMaskInjectedId = null;
    secretMaskRemovedId = null;
    const shotAfterSecret = await runBrowserTool('browser_snapshot', { tab: 'c2', screenshot: true }, CHROME_CTX);
    assert.equal(shotAfterSecret.ok, true);
    assert.ok(secretMaskInjectedId && /^__durango_secret_mask_[0-9a-f]+__$/.test(secretMaskInjectedId), 'secret mask overlay injected before screenshot');
    assert.equal(secretMaskRemovedId, secretMaskInjectedId, 'secret mask overlay removed in finally');
    assert.match(shotAfterSecret.text, /secret masked/);

    // Navigation clears secret taint
    connA.sendToBridge({ event: 'cdp_event', tabId: 200, method: 'Page.frameNavigated', params: { frame: { id: 'main-frame', url: 'https://next.example.com' } } });
    await sleep(20);
    secretMaskInjectedId = null;
    const shotAfterNav = await runBrowserTool('browser_snapshot', { tab: 'c2', screenshot: true }, CHROME_CTX);
    assert.equal(shotAfterNav.ok, true);
    assert.equal(secretMaskInjectedId, null, 'secret taint cleared after navigation');

    // Finding 13: bridge.rpc rejects >1 MiB payload cleanly before writing
    await assert.rejects(
      () => bridge.rpc('cdp_send', { tabId: 200, method: 'Input.insertText', params: { text: 'a'.repeat(MAX_HOST_TO_EXTENSION_BYTES + 10) } }),
      /1 MiB native messaging limit/
    );

    // 5b. Privacy-safe browser_status URL compaction + extension version-sync detection + browser_repl end-to-end
    {
      const oauthUrl =
        'https://auth.example.com/oauth/callback?code=eyJhbGciOiJSUzI1NiJ9.supersecretjwtpayload1234567890123456789012345678901234567890&state=csrf12345&tab=main';
      assert.equal(formatCompactTabUrl('https://mail.example.com/inbox'), 'https://mail.example.com/inbox');
      const compactOauth = formatCompactTabUrl(oauthUrl);
      assert.ok(compactOauth.length <= 140, 'compact URL bounded to <= 140 chars');
      assert.doesNotMatch(compactOauth, /supersecretjwtpayload/, 'sensitive OAuth code param redacted');
      assert.doesNotMatch(compactOauth, /csrf12345/, 'OAuth state param redacted');

      // Snapshot zero-width cleaning, interactive_only/query filtering, and compact diffs
      assert.equal(cleanSnapshotText('\u200b Skip\uFEFF to  content '), 'Skip to content');
      const largeNodes = [
        { nodeId: '1', role: { value: 'RootWebArea' }, childIds: Array.from({ length: 18 }, (_, i) => String(i + 2)), backendDOMNodeId: 1 },
        ...Array.from({ length: 16 }, (_, i) => ({
          nodeId: String(i + 2),
          parentId: '1',
          role: { value: 'paragraph' },
          name: { value: `Paragraph line ${i + 1}` },
          backendDOMNodeId: i + 2,
        })),
        { nodeId: '18', parentId: '1', role: { value: 'button' }, name: { value: 'Exit sandbox' }, backendDOMNodeId: 18 },
        { nodeId: '19', parentId: '1', role: { value: 'button' }, name: { value: 'Create secret key' }, backendDOMNodeId: 19 },
      ];
      let nextRefId = 1;
      const alloc = () => `e${nextRefId++}`;
      const filteredSnap = buildSnapshot({
        tabId: 'c2',
        url: 'https://dash.example.com/keys',
        title: 'Keys',
        nodes: largeNodes,
        allocateRef: alloc,
        interactiveOnly: true,
        query: 'exit',
      });
      assert.match(filteredSnap.text, /button "Exit sandbox"/);
      assert.doesNotMatch(filteredSnap.text, /Paragraph line 1/);
      assert.doesNotMatch(filteredSnap.text, /Create secret key/);

      const prevFull = buildSnapshot({
        tabId: 'c2',
        url: 'https://dash.example.com/keys',
        title: 'Keys',
        nodes: largeNodes,
        allocateRef: (id) => `e${id}`,
      });
      const nextFull = buildSnapshot({
        tabId: 'c2',
        url: 'https://dash.example.com/keys',
        title: 'Keys',
        nodes: [
          { ...largeNodes[0], childIds: [...largeNodes[0].childIds, '20'] },
          ...largeNodes.slice(1),
          { nodeId: '20', parentId: '1', role: { value: 'alertdialog' }, name: { value: 'Get live account' }, backendDOMNodeId: 20 },
        ],
        allocateRef: (id) => `e${id}`,
      });
      const diffed = diffSnapshot(prevFull, nextFull);
      assert.ok(diffed && diffed.isDiff, 'same-document large page produces compact diff');
      assert.match(diffed.text, /\(diff: \+1\/-0 lines/);
      assert.match(diffed.text, /\+ - alertdialog "Get live account"/);

      // Plain-text / JSON response pages (<pre> with no interactive controls) show >400 chars without cutting off
      const jsonPayload = JSON.stringify(
        {
          args: {},
          headers: { Accept: 'text/html', Host: 'httpbin.org', 'User-Agent': 'x'.repeat(350) },
          form: { custname: 'Durango Bridge Test', size: 'medium', topping: ['bacon', 'cheese'] },
        },
        null,
        2
      );
      assert.ok(jsonPayload.length > 500, 'test JSON payload exceeds normal 400-char TEXT_MAX');
      const plainTextNodes = [
        { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'], backendDOMNodeId: 1 },
        { nodeId: '2', parentId: '1', role: { value: 'pre' }, childIds: ['3'], backendDOMNodeId: 2 },
        { nodeId: '3', parentId: '2', role: { value: 'StaticText' }, name: { value: jsonPayload } },
      ];
      const plainSnap = buildSnapshot({
        tabId: 'c2',
        url: 'https://httpbin.org/post',
        title: '',
        nodes: plainTextNodes,
        allocateRef: (id) => `e${id}`,
      });
      assert.match(plainSnap.text, /Durango Bridge Test/, 'plain-text JSON page preserves full body beyond 400 chars');
      assert.match(plainSnap.text, /cheese/, 'plain-text JSON page preserves trailing form fields');

      // Normal interactive pages still cap individual StaticText nodes at 400 chars
      const interactiveLongNodes = [
        { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2', '3'], backendDOMNodeId: 1 },
        { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Submit' }, backendDOMNodeId: 2 },
        { nodeId: '3', parentId: '1', role: { value: 'StaticText' }, name: { value: `${'a'.repeat(450)}TAIL_MARKER` } },
      ];
      const interactiveSnap = buildSnapshot({
        tabId: 'c2',
        url: 'https://example.com/form',
        title: 'Form',
        nodes: interactiveLongNodes,
        allocateRef: (id) => `e${id}`,
      });
      assert.doesNotMatch(interactiveSnap.text, /TAIL_MARKER/, 'normal interactive pages keep 400-char text cap');

      // Extension version mismatch detection (mock hello sent version '1.0.0', bundled manifest is '1.2.5')
      const extStatus = getChromeExtensionStatus({
        userDataDir: path.join(testRoot, 'userData'),
        bridge,
        extensionDir: path.resolve('extensions', 'chrome'),
      });
      assert.equal(extStatus.extensionVersion, '1.0.0');
      assert.equal(extStatus.expectedExtensionVersion, '1.2.5');
      assert.equal(extStatus.extensionOutdated, true);
      assert.match(extStatus.detail, /reload extension/i);

      // Compact tab URL redaction catches *-api-key query params consistently
      const compactAlgolia = formatCompactTabUrl(
        'https://latency.algolia.net/1/indexes/docs/query?x-algolia-api-key=secret123&q=mcp'
      );
      assert.doesNotMatch(compactAlgolia, /secret123/, 'formatCompactTabUrl redacts x-algolia-api-key');
      assert.match(compactAlgolia, /q=mcp/, 'formatCompactTabUrl preserves normal query params');

      // CDP fallback for browser_snapshot({ mode: "text" }) (e.g. read-only / non-shadow tabs)
      const textToolRes = await runBrowserTool('browser_snapshot', { tab: 'c2', mode: 'text' }, CHROME_CTX);
      assert.equal(textToolRes.ok, true, textToolRes.text);
      assert.match(textToolRes.text, /\(text\)/);
      assert.doesNotMatch(textToolRes.text, /\[ref=e\d+\]/, 'text mode omits snapshot refs');

      // A native snapshot query already matched the row via its sibling
      // cell. REPL filtering must keep the adjacent action and continuation.
      pagedNodes = Array.from({ length: 20 }, (_, i) => [
        { nodeId: `r${i}`, role: { value: 'row' }, childIds: [`t${i}`, `b${i}`] },
        { nodeId: `t${i}`, parentId: `r${i}`, role: { value: 'cell' }, name: { value: `Ticket ${1000 + i}` } },
        { nodeId: `b${i}`, parentId: `r${i}`, role: { value: 'button' }, name: { value: 'Inspect' }, backendDOMNodeId: 700 + i },
      ]).flat();
      try {
        const found = await runBrowserTool('browser_repl', { tab: 'c2', code: `
          const firstPage = await page.find('Ticket', { maxChars: 400 });
          if (!firstPage.nextCursor || !firstPage.refs.length) throw Error('Missing first page');
          const lastPage = await page.find('Ticket', { cursor: firstPage.nextCursor });
          if (lastPage.nextCursor || !lastPage.refs.length) throw Error('Missing last page');
          const rowRefs = [...firstPage.refs, ...lastPage.refs];
          return rowRefs.length === 20 && new Set(rowRefs.map(r => r.ref)).size === 20 &&
            rowRefs.every(r => r.name === 'Inspect');
        ` }, CHROME_CTX);
        assert.equal(found.ok, true, found.text);
        assert.match(found.text, /true/);
      } finally {
        pagedNodes = null;
      }

      // browser_repl page.text() helper
      const replText = await runBrowserTool(
        'browser_repl',
        { tab: 'c2', code: 'const t = await page.text(); return { hasText: typeof t.text === "string", refLen: t.refs.length };' },
        CHROME_CTX
      );
      assert.equal(replText.ok, true, replText.text);
      assert.match(replText.text, /"hasText": true/);
      assert.match(replText.text, /"refLen": 0/);

      // browser_repl end-to-end: multi-step flow + persistent state + sandbox hardening + read-only block
      const replRo = await runBrowserTool('browser_repl', { code: 'return 1' }, { threadId: 'thread-a', accessMode: 'read-only', browserMode: 'durango-chrome' });
      assert.equal(replRo.ok, false);
      assert.match(replRo.text, /Read only/i);

      const repl1 = await runBrowserTool(
        'browser_repl',
        {
          tab: 'c2',
          code: `
            const snap = await page.snapshot();
            const count = snap.refs.length;
            const sandboxCheck = typeof process === 'undefined' && typeof require === 'undefined';
            return { count, sandboxCheck, tab: page.tab };
          `,
        },
        CHROME_CTX
      );
      assert.equal(repl1.ok, true, repl1.text);
      assert.match(repl1.text, /"sandboxCheck": true/);
      assert.match(repl1.text, /"tab": "c2"/);

      const repl2 = await runBrowserTool(
        'browser_repl',
        { code: 'return { persistedCount: count };' },
        CHROME_CTX
      );
      assert.equal(repl2.ok, true, repl2.text);
      assert.match(repl2.text, /"persistedCount":/);

      // browser_repl ergonomics: page.evaluate(fn, arg?), setTimeout/clearTimeout, sleep(), and String(snap)
      runtimeEvalExprs.length = 0;
      const replErgonomics = await runBrowserTool(
        'browser_repl',
        {
          tab: 'c2',
          code: `
            const snap = await page.snapshot();
            const snapAsString = String(snap);
            let clearedFired = false;
            const cancelledId = setTimeout(() => { clearedFired = true; }, 10);
            clearTimeout(cancelledId);
            await new Promise((resolve) => setTimeout(resolve, 25));
            await sleep(5);
            await page.evaluate(() => document.title);
            await page.evaluate((payload) => payload.tag, { tag: 'epc' });
            let stringEvalBlocked = false;
            try {
              setTimeout('1 + 1', 0);
            } catch (e) {
              stringEvalBlocked = /function callback/i.test(String(e));
            }
            return {
              snapHasText: snapAsString === snap.text && snap.text.length > 0,
              clearedFired,
              stringEvalBlocked,
            };
          `,
        },
        CHROME_CTX
      );
      assert.equal(replErgonomics.ok, true, replErgonomics.text);
      assert.match(replErgonomics.text, /"snapHasText": true/);
      assert.match(replErgonomics.text, /"clearedFired": false/);
      assert.match(replErgonomics.text, /"stringEvalBlocked": true/);
      assert.ok(
        runtimeEvalExprs.some((e) => e.includes('document.title') && e.endsWith('()')),
        `expected function page.evaluate() serialization, got: ${JSON.stringify(runtimeEvalExprs)}`
      );
      assert.ok(
        runtimeEvalExprs.some((e) => e.includes('payload.tag') && e.includes('{"tag":"epc"}')),
        `expected parameterized page.evaluate(fn, arg) serialization, got: ${JSON.stringify(runtimeEvalExprs)}`
      );

      // browser_type with submit: true waits for late-starting navigation (context destroyed + load)
      // and reports the new URL and title instead of the stale pre-submit URL.
      {
        const tabC2 = bridge.findTab('c2');
        assert.ok(tabC2, 'c2 exists');
        const snapBefore = await runBrowserTool('browser_snapshot', { tab: 'c2' }, CHROME_CTX);
        assert.equal(snapBefore.ok, true);
        const searchRefMatch = snapBefore.text.match(/textbox "Search" \[ref=(e\d+)\]/);
        assert.ok(searchRefMatch, `expected Search textbox ref in:\n${snapBefore.text}`);
        delayedEnterNav = {
          targetUrl: 'https://en.wikipedia.org/wiki/Durango,_Colorado',
          targetTitle: 'Durango, Colorado - Wikipedia',
        };
        try {
          const typed = await runBrowserTool(
            'browser_type',
            { tab: 'c2', ref: searchRefMatch[1], text: 'Durango Colorado', submit: true },
            CHROME_CTX
          );
          assert.equal(typed.ok, true, typed.text);
          assert.match(
            typed.text,
            /Now at https:\/\/en\.wikipedia\.org\/wiki\/Durango,_Colorado · "Durango, Colorado - Wikipedia"/,
            `browser_type(submit:true) must wait for navigation and report new URL/title, got:\n${typed.text}`
          );
        } finally {
          delayedEnterNav = null;
        }
      }

      // browser_repl DX polish: top-level document/window ReferenceError hints + rich console.log formatting
      {
        const docErr = await runBrowserTool(
          'browser_repl',
          { tab: 'c2', code: 'return document.querySelector("h1");' },
          CHROME_CTX
        );
        assert.equal(docErr.ok, false);
        assert.match(docErr.text, /^ReferenceError: document is not defined/);
        assert.match(docErr.text, /page\.evaluate\(\(\) => \.\.\.\)/);
        assert.doesNotMatch(docErr.text, /^Error: ReferenceError:/);

        const winErr = await runBrowserTool(
          'browser_repl',
          { tab: 'c2', code: 'return window.location.href;' },
          CHROME_CTX
        );
        assert.equal(winErr.ok, false);
        assert.match(winErr.text, /^ReferenceError: window is not defined/);
        assert.match(winErr.text, /page\.evaluate/);

        const logFormatting = await runBrowserTool(
          'browser_repl',
          {
            tab: 'c2',
            code: `
              const s = new Set(['a', 'b']);
              const m = new Map([['k', 42]]);
              console.log('set:', s);
              console.log('map:', m);
              console.warn('err:', new TypeError('bad arg'));
              return 'ok';
            `,
          },
          CHROME_CTX
        );
        assert.equal(logFormatting.ok, true, logFormatting.text);
        assert.match(logFormatting.text, /Set\(2\) \{ a, b \}/);
        assert.match(logFormatting.text, /Map\(1\) \{ k => 42 \}/);
        assert.match(logFormatting.text, /\[warn\] err: TypeError: bad arg/);
      }

      // Sandboxed clipboard capture on Chrome bridge: binding delivery, JSON parsing, secret redaction,
      // Take Over gating, navigation clear, read-only refusal, and browser_repl page.clipboard().
      {
        const clipRo = await runBrowserTool(
          'browser_clipboard',
          { tab: 'c2' },
          { threadId: 'thread-a', accessMode: 'read-only', browserMode: 'durango-chrome' }
        );
        assert.equal(clipRo.ok, false);
        assert.match(clipRo.text, /Read only/i);

        const armRes = await runBrowserTool('browser_clipboard', { tab: 'c2', action: 'arm' }, CHROME_CTX);
        assert.equal(armRes.ok, true, armRes.text);
        assert.match(armRes.text, /Armed sandboxed clipboard capture/);

        // Simulate Chrome extension forwarding a Runtime.bindingCalled clipboard event with a secret
        const fakeClipTok = 'ghp_' + '1234567890abcdef'.repeat(2) + '1234';
        connA.sendToBridge({
          event: 'cdp_event',
          tabId: 200,
          sessionId: null,
          method: 'Runtime.bindingCalled',
          params: {
            name: '__durangoClipboardCapture',
            payload: JSON.stringify({
              seq: 1,
              text: JSON.stringify({ items: [{ id: 1, label: 'Alpha' }, { id: 2, label: 'Beta' }], token: fakeClipTok }),
              mimeType: 'text/plain',
              source: 'clipboard.writeText',
              ts: Date.now(),
              truncated: false,
            }),
          },
        });
        await sleep(30);

        const readClip = await runBrowserTool(
          'browser_clipboard',
          { tab: 'c2', path: 'items', offset: 1, limit: 1 },
          CHROME_CTX
        );
        assert.equal(readClip.ok, true, readClip.text);
        assert.match(readClip.text, /"label": "Beta"/);
        assert.ok(!readClip.text.includes(fakeClipTok));

        const replClip = await runBrowserTool(
          'browser_repl',
          {
            tab: 'c2',
            code: `
              const clip = await page.clipboard();
              return { captured: clip.captured, count: clip.json?.items?.length, token: clip.json?.token, source: clip.source };
            `,
          },
          CHROME_CTX
        );
        assert.equal(replClip.ok, true, replClip.text);
        assert.match(replClip.text, /"captured": true/);
        assert.match(replClip.text, /"count": 2/);
        assert.match(replClip.text, /"token": "\[redacted\]"/);
        assert.match(replClip.text, /"source": "clipboard\.writeText"/);

        // User Take Over blocks incoming clipboard binding updates
        const c2Tab = bridge.findTab('c2');
        c2Tab.controller = 'user';
        connA.sendToBridge({
          event: 'cdp_event',
          tabId: 200,
          sessionId: null,
          method: 'Runtime.bindingCalled',
          params: {
            name: '__durangoClipboardCapture',
            payload: JSON.stringify({ seq: 2, text: 'user-private-copy', source: 'clipboard.writeText', ts: Date.now() }),
          },
        });
        await sleep(25);
        assert.doesNotMatch(String(c2Tab.lastClipboard?.text || ''), /user-private-copy/, 'clipboard binding ignored during Take Over');
        c2Tab.controller = 'agent';

        // Clear wipes sandboxed clipboard buffer
        const clearClip = await runBrowserTool('browser_clipboard', { tab: 'c2', action: 'clear' }, CHROME_CTX);
        assert.equal(clearClip.ok, true);
        const afterClearClip = await runBrowserTool('browser_clipboard', { tab: 'c2' }, CHROME_CTX);
        assert.equal(afterClearClip.ok, true);
        assert.match(afterClearClip.text, /No sandboxed clipboard capture recorded yet/);
      }

      // browser_repl: page.use(openedObj), browser.close(openedObj), screenshot only attached when returned,
      // and newly opened tabs are automatically closed when a script fails.
      {
        // 1) page.use(opened) & browser.close(opened) accept the object returned by browser.open()
        const replTabObj = await runBrowserTool(
          'browser_repl',
          {
            code: `
              const opened = await browser.open('https://example.com/tab-obj', { target: 'chrome', newTab: true });
              const used = page.use(opened);
              const snap = await page.snapshot();
              await browser.close(opened);
              return { tabId: opened.tabId, used, hasRefs: snap.refs.length > 0 };
            `,
          },
          CHROME_CTX
        );
        assert.equal(replTabObj.ok, true, replTabObj.text);
        assert.match(replTabObj.text, /"hasRefs": true/);
        const openedIdMatch = replTabObj.text.match(/"tabId": "(c\d+)"/);
        assert.ok(openedIdMatch, replTabObj.text);
        assert.match(replTabObj.text, new RegExp(`"used": "${openedIdMatch[1]}"`));
        assert.equal(bridge.findTab(openedIdMatch[1]), null, 'browser.close(opened) closed the opened tab');

        // 2) page.use({ bogus: 1 }) throws a clear TypeError instead of stringifying "[object Object]"
        const replBadUse = await runBrowserTool(
          'browser_repl',
          { code: `page.use({ bogus: 1 });` },
          CHROME_CTX
        );
        assert.equal(replBadUse.ok, false);
        assert.match(replBadUse.text, /page\.use\(\) expects/i);
        assert.doesNotMatch(replBadUse.text, /\[object Object\]/);

        // 3) Screenshot inside browser_repl is NOT attached unless returned by the script
        const replUnreturnedShot = await runBrowserTool(
          'browser_repl',
          {
            tab: 'c2',
            code: `
              const s = await page.snapshot({ screenshot: true });
              return { tookShot: Boolean(s.image), refs: s.refs.length };
            `,
          },
          CHROME_CTX
        );
        assert.equal(replUnreturnedShot.ok, true, replUnreturnedShot.text);
        assert.match(replUnreturnedShot.text, /"tookShot": true/);
        assert.equal(replUnreturnedShot.images, undefined, 'unreturned screenshot must NOT attach image to tool reply');

        // 4) Returning snap or snap.image DOES attach the image (and hides internal marker)
        const replReturnedShot = await runBrowserTool(
          'browser_repl',
          {
            tab: 'c2',
            code: `
              const s = await page.snapshot({ screenshot: true });
              return { shot: s.image };
            `,
          },
          CHROME_CTX
        );
        assert.equal(replReturnedShot.ok, true, replReturnedShot.text);
        assert.ok(Array.isArray(replReturnedShot.images) && replReturnedShot.images.length === 1, 'returned image is attached');
        assert.equal(replReturnedShot.images[0].data, SAMPLE_JPEG_BASE64);
        assert.doesNotMatch(replReturnedShot.text, /__browserReplImageId/, 'internal image id marker is stripped');
        assert.match(replReturnedShot.text, /"attached": true/);

        // 5) Failed script closes newly opened tabs and reports it (without closing pre-existing tab c2)
        const tabsBeforeFail = new Set(bridge.tabsVisibleTo(CHROME_CTX).map((t) => t.id));
        const replFailCleanup = await runBrowserTool(
          'browser_repl',
          {
            code: `
              const opened = await browser.open('https://example.com/will-fail', { target: 'chrome', newTab: true });
              throw new Error('boom after opening ' + opened.tabId);
            `,
          },
          CHROME_CTX
        );
        assert.equal(replFailCleanup.ok, false);
        assert.match(replFailCleanup.text, /boom after opening (c\d+)/);
        const leakedId = replFailCleanup.text.match(/boom after opening (c\d+)/)[1];
        assert.match(replFailCleanup.text, new RegExp(`Closed tab opened before the error: ${leakedId}`));
        assert.equal(bridge.findTab(leakedId), null, 'failed browser_repl script closed its newly opened tab');
        assert.ok(bridge.findTab('c2'), 'pre-existing tab c2 was NOT closed by failed script');
        const tabsAfterFail = new Set(bridge.tabsVisibleTo(CHROME_CTX).map((t) => t.id));
        assert.deepEqual([...tabsAfterFail].sort(), [...tabsBeforeFail].sort(), 'no tabs leaked after failed script');

        // 6) browser.status({ includeUserTabs: true }) works from inside browser_repl
        const replStatus = await runBrowserTool(
          'browser_repl',
          {
            code: `
              const compact = await browser.status();
              const expanded = await browser.status({ includeUserTabs: true });
              return { compact, expanded };
            `,
          },
          CHROME_CTX
        );
        assert.equal(replStatus.ok, true, replStatus.text);
        assert.match(replStatus.text, /"compact":/);
        assert.match(replStatus.text, /"expanded":/);
      }

      // Subframe Page.navigatedWithinDocument must NOT overwrite main tab.url (e.g., Gmail contacts hovercard iframe)
      const tabC2 = bridge.findTab('c2');
      assert.ok(tabC2, 'c2 exists');
      tabC2.url = 'https://mail.google.com/mail/u/0/#inbox/abc';
      tabC2.mainFrameId = null;
      // Even before mainFrameId is known, cross-origin same-document nav must be ignored
      connA.sendToBridge({
        event: 'cdp_event',
        tabId: tabC2.chromeTabId,
        method: 'Page.navigatedWithinDocument',
        params: { frameId: 'subframe-1', url: 'https://contacts.google.com/widget/hovercard/v/2#id=1' },
      });
      await sleep(30);
      assert.equal(tabC2.url, 'https://mail.google.com/mail/u/0/#inbox/abc', 'cross-origin subframe hash nav must not overwrite tab.url');

      // Once mainFrameId is known via Page.frameNavigated, any non-main frameId is ignored while main frameId updates
      connA.sendToBridge({
        event: 'cdp_event',
        tabId: tabC2.chromeTabId,
        method: 'Page.frameNavigated',
        params: { frame: { id: 'main-frame-gmail', url: 'https://mail.google.com/mail/u/0/#inbox/abc' } },
      });
      await sleep(30);
      assert.equal(tabC2.mainFrameId, 'main-frame-gmail');
      connA.sendToBridge({
        event: 'cdp_event',
        tabId: tabC2.chromeTabId,
        method: 'Page.navigatedWithinDocument',
        params: { frameId: 'same-origin-subframe', url: 'https://mail.google.com/mail/u/0/subframe#x' },
      });
      await sleep(30);
      assert.equal(tabC2.url, 'https://mail.google.com/mail/u/0/#inbox/abc', 'same-origin subframe nav must not overwrite tab.url');
      assert.equal(tabC2.sameDocumentNav, null, 'subframe hash changes must not start a main-document settle');
      connA.sendToBridge({
        event: 'cdp_event',
        tabId: tabC2.chromeTabId,
        method: 'Page.frameStartedLoading',
        params: { frameId: 'main-frame-gmail' },
      });
      connA.sendToBridge({
        event: 'cdp_event',
        tabId: tabC2.chromeTabId,
        method: 'Page.navigatedWithinDocument',
        params: { frameId: 'main-frame-gmail', url: 'https://mail.google.com/mail/u/0/#inbox/xyz' },
      });
      connA.sendToBridge({
        event: 'cdp_event',
        tabId: tabC2.chromeTabId,
        method: 'Page.frameStoppedLoading',
        params: { frameId: 'main-frame-gmail' },
      });
      await sleep(30);
      assert.equal(tabC2.url, 'https://mail.google.com/mail/u/0/#inbox/xyz', 'main-frame same-document nav should update tab.url');
      assert.equal(tabC2.sameDocumentNav?.navEpoch, tabC2.navEpoch, 'hash changes must use the SPA settle path');

      await disposeBrowserReplAll();
    }

    // 5b. Standalone browser_snapshot preserves same-page refs & browser_batch chains steps cleanly
    {
      const snap1 = await runBrowserTool('browser_snapshot', { tab: 'c2' }, CHROME_CTX);
      assert.equal(snap1.ok, true, snap1.text);
      const firstRef = snap1.text.match(/\[ref=(e\d+)\]/)?.[1];
      assert.ok(firstRef, 'first browser_snapshot allocates a ref');
      const snap2 = await runBrowserTool('browser_snapshot', { tab: 'c2' }, CHROME_CTX);
      assert.equal(snap2.ok, true, snap2.text);
      assert.ok(
        snap2.text.includes(`[ref=${firstRef}]`),
        `standalone browser_snapshot preserves existing ref ${firstRef}`
      );

      // browser_batch: chains navigate + evaluate + sleep in one call (suppressing intermediate inline snapshot)
      const batchOk = await runBrowserTool(
        'browser_batch',
        {
          tab: 'c2',
          actions: [
            { action: 'navigate', url: 'https://mail.google.com/mail/u/0/#inbox/batch-test' },
            { action: 'sleep', ms: 5 },
            { action: 'evaluate', expression: 'location.href' },
          ],
        },
        CHROME_CTX
      );
      assert.equal(batchOk.ok, true, batchOk.text);
      assert.match(batchOk.text, /Batch completed 3\/3 steps/);
      assert.doesNotMatch(batchOk.text, /1\. navigate:[\s\S]*- text /m, 'intermediate navigate omits inline snapshot by default');
      assert.match(batchOk.text, /2\. sleep: waited 5ms/);
      assert.match(batchOk.text, /3\. evaluate:/);

      // browser_batch enforces read-only mode, rejects nested batch/repl, and stops on first error
      const batchRo = await runBrowserTool(
        'browser_batch',
        { tab: 'c2', actions: [{ action: 'snapshot' }] },
        { ...CHROME_CTX, accessMode: 'read-only' }
      );
      assert.equal(batchRo.ok, false);
      assert.match(batchRo.text, /not available in Read only mode/);

      const batchNested = await runBrowserTool(
        'browser_batch',
        { tab: 'c2', actions: [{ action: 'browser_batch', actions: [{ action: 'snapshot' }] }] },
        CHROME_CTX
      );
      assert.equal(batchNested.ok, false);
      assert.match(batchNested.text, /cannot nest/);

      const batchStopOnErr = await runBrowserTool(
        'browser_batch',
        {
          tab: 'c2',
          actions: [
            { action: 'sleep', ms: 1 },
            { action: 'click', ref: 'e999999' },
            { action: 'sleep', ms: 1 },
          ],
        },
        CHROME_CTX
      );
      assert.equal(batchStopOnErr.ok, false);
      assert.match(batchStopOnErr.text, /Batch stopped after 1\/3 steps/);
      assert.match(batchStopOnErr.text, /2\. click FAILED:/);
      assert.doesNotMatch(batchStopOnErr.text, /3\. sleep:/);
    }

    // Inline snapshot controls on browser_open & browser_navigate (`mode`, `query` with `|`, `interactive_only`, `max_chars`),
    // semantic targeting inside browser_batch (including `{ action: 'click', role, name }` preserving `name`),
    // and browser_repl `|` OR queries + semantic page.click/type!
    {
      const openFiltered = await runBrowserTool(
        'browser_open',
        {
          url: 'https://dash.example.com/filtered',
          target: 'chrome',
          interactive_only: true,
          query: 'Save|Upload',
          max_chars: 2500,
        },
        CHROME_CTX
      );
      assert.equal(openFiltered.ok, true);
      assert.match(openFiltered.text, /button "Save"/, 'browser_open passes query with | OR to inline snapshot');
      assert.match(openFiltered.text, /button "Upload avatar"/);
      assert.doesNotMatch(openFiltered.text, /textbox "Search"/, 'non-matching control excluded by open query');

      const navText = await runBrowserTool(
        'browser_navigate',
        {
          tab: 'c2',
          url: 'https://dash.example.com/article',
          mode: 'text',
          query: 'Save|Upload',
        },
        CHROME_CTX
      );
      assert.equal(navText.ok, true);
      assert.match(navText.text, /\(text\)/, 'browser_navigate supports inline mode: "text"');
      assert.match(navText.text, /Save/);

      // Batch with semantic click using `name` sibling key (verifying normalizeBatchStep does not strip `name` when `action` is set!)
      // plus intermediate navigate with explicit `mode: "text"` keeping its snapshot.
      const semanticBatch = await runBrowserTool(
        'browser_batch',
        {
          tab: 'c2',
          actions: [
            { action: 'navigate', url: 'https://dash.example.com/batch-sem', mode: 'text', query: 'Save' },
            { action: 'click', role: 'button', name: 'Save', within: { role: 'form', name: 'Profile' }, strict: true },
          ],
        },
        CHROME_CTX
      );
      assert.equal(semanticBatch.ok, true, `semantic batch succeeded: ${semanticBatch.text}`);
      assert.match(
        semanticBatch.text,
        /1\. navigate:[\s\S]*\(text\)/,
        'intermediate navigate with explicit mode: "text" retains its inline text snapshot'
      );
      assert.match(
        semanticBatch.text,
        /2\. click: Clicked e\d+ \(button "Save"\)/,
        'batch preserves `name` arg for semantic click'
      );

      // browser_repl: `page.find("Save|Upload")` + semantic `page.click({ role: "button", name: "Save" })`
      const replSem = await runBrowserTool(
        'browser_repl',
        {
          tab: 'c2',
          code: `
            const found = await page.find('Save|Upload');
            const target = { role: 'button', name: 'Save', strict: true };
            try {
              await page.click({ ...target, within: { role: 'form', name: 'Other' } });
              throw new Error('Wrong form was clicked');
            } catch (err) {
              if (!/No element matched.*within/.test(err.message)) throw err;
            }
            const clicked = await page.click({ ...target, within: { role: 'form', name: 'Profile' } });
            return { refs: found.refs.map((r) => r.name), clickedText: clicked.text };
          `,
        },
        CHROME_CTX
      );
      assert.equal(replSem.ok, true, `REPL semantic test succeeded: ${replSem.text}`);
      assert.match(replSem.text, /Save/);
      assert.match(replSem.text, /Upload avatar/);
      assert.match(replSem.text, /Clicked e\d+ \(button \\?"Save\\?"\)/);

      // Resolve the scope and its control in the same freshly captured tree.
      const viaLocator = await runBrowserTool('browser_repl', {
        tab: 'c2',
        code: `
          const save = page.getByRole('form').filter({ hasText: 'Profile' }).getByRole('button', { name: 'SAVE' });
          for (const [locator, error] of [
            [page.getByRole('button', { name: 'Sav' }), /No element matched/],
            [page.getByRole('searchbox', { name: 'Search' }), /No element matched/],
            [page.getByRole('button'), /Ambiguous target/],
            [page.getByRole('form').filter({ hasText: 'Missing' }).getByRole('button'), /No element matched/],
          ]) {
            try {
              await locator.click();
              throw new Error('Unsafe locator was accepted');
            } catch (err) {
              if (!error.test(err.message)) throw err;
            }
          }
          return (await save.click()).text;
        `,
      }, CHROME_CTX);
      assert.equal(viaLocator.ok, true, viaLocator.text);
      assert.match(viaLocator.text, /Clicked e\d+ \(button "Save"\)/);

      // Count SDK calls at the worker boundary. Chains remain lazy and keep
      // their original tab when reused across invocations after page.use().
      const calls = [];
      const worker = createBrowserReplManager({
        runTool: async (name, args) => {
          calls.push({ name, args });
          return { ok: true, text: 'ok' };
        },
      });
      try {
        const setup = await worker.run({ tab: 'c2', code: `
          state.row = page.getByRole('row').filter({ hasText: 'Ticket 1299' });
          state.inspect = state.row.getByRole('button', { name: 'Inspect' });
        ` }, CHROME_CTX);
        assert.equal(setup.ok, true, setup.text);
        assert.equal(calls.length, 0);
        const actions = await worker.run({ tab: 't1', code: `
          await state.inspect.click({ captureClipboard: true });
          await state.inspect.first().hover();
          await state.inspect.nth(2).scrollIntoView();
          await state.row.getByRole('textbox').fill('Beta', { submitQuery: 'Save' });
          await state.row.getByRole('checkbox').check();
          await state.row.getByRole('checkbox').uncheck();
          await state.row.getByRole('combobox').selectOption('Blue');
        ` }, CHROME_CTX);
        assert.equal(actions.ok, true, actions.text);
        assert.deepEqual(calls.map(c => c.name), ['browser_click', 'browser_hover', 'browser_scroll',
          'browser_fill', 'browser_fill', 'browser_fill', 'browser_select']);
        for (const { args } of calls) {
          assert.equal(args.tab, 'c2');
          const target = args.fields?.[0] ?? args;
          assert.deepEqual(target.within, { role: 'row', text: 'Ticket 1299' });
          assert.equal(target.strict, true);
          assert.equal(target.exactRole, true);
        }
        assert.equal(calls[0].args.name, 'Inspect');
        assert.equal(calls[0].args.capture_clipboard, true);
        assert.equal(calls[1].args.nth, 0);
        assert.equal(calls[2].args.nth, 2);
        assert.equal(calls[2].args.into_view, true);
        assert.equal(calls[3].args.fields[0].value, 'Beta');
        assert.equal(calls[3].args.submit_query, 'Save');
        assert.equal(calls[4].args.fields[0].checked, true);
        assert.equal(calls[5].args.fields[0].checked, false);
        assert.deepEqual(calls[6].args.values, ['Blue']);
        for (const code of [
          'page.getByRole("button", { name: /Save/ }).click()',
          'page.getByRole("row").filter({ hasText: "" }).getByRole("button").click()',
          'state.row.click()',
          'state.inspect.getByRole("button").click()',
          'state.inspect.click({ ref: "e1" })',
          'state.inspect.nth(-1).click()',
        ]) {
          const result = await worker.run({ code: 'await ' + code }, CHROME_CTX);
          assert.equal(result.ok, false, code);
        }
        assert.equal(calls.length, 7, 'invalid chains must fail before dispatch');
      } finally {
        worker.disposeAll();
      }

      // browser_batch description includes self-documenting param cheat-sheet
      const batchToolDef = browserMcpToolDefinitions('full-access').find((t) => t.name === 'browser_batch');
      assert.ok(batchToolDef, 'browser_batch tool definition present');
      assert.match(batchToolDef.description, /wait_for \{ text\?, text_gone\?, url_includes\? \(alias: url\)/);
      assert.match(batchToolDef.description, /select \{ ref \| query \| role\/name, values: string\[\] \}/);

      // browser_batch forgiving aliases (`url` for `wait_for`, `duration` for `sleep`)
      const aliasBatch = await runBrowserTool(
        'browser_batch',
        {
          tab: 'c2',
          actions: [
            { action: 'wait_for', url: 'example', timeout: 1000 },
            { action: 'sleep', duration: 5 },
          ],
        },
        CHROME_CTX
      );
      assert.equal(aliasBatch.ok, true, `batch alias step succeeded: ${aliasBatch.text}`);
      assert.match(aliasBatch.text, /1\. wait_for: Condition met/);
      assert.match(aliasBatch.text, /2\. sleep: waited 5ms/);

      // browser_batch late-failure recovery: when a trailing step fails after an earlier
      // state-changing step succeeded, append the current landing-page snapshot automatically
      const lateFailBatch = await runBrowserTool(
        'browser_batch',
        {
          tab: 'c2',
          actions: [
            { action: 'navigate', url: 'https://second.example/' },
            { action: 'wait_for', url_includes: 'never-matches-xyz', timeout_ms: 150 },
          ],
        },
        CHROME_CTX
      );
      assert.equal(lateFailBatch.ok, false);
      assert.match(lateFailBatch.text, /Batch stopped after 1\/2 steps:/);
      assert.match(lateFailBatch.text, /2\. wait_for FAILED:/);
      assert.match(
        lateFailBatch.text,
        /Current page state after completed steps:\nTab c2 · https:\/\/second\.example\//,
        'late-failing batch includes landing page snapshot for immediate recovery'
      );
      assert.match(lateFailBatch.text, /button "Save"/, 'recovery snapshot contains interactive page content');

      // Explicit `snapshot: false` suppresses recovery snapshot on batch failure
      const lateFailNoSnap = await runBrowserTool(
        'browser_batch',
        {
          tab: 'c2',
          snapshot: false,
          actions: [
            { action: 'navigate', url: 'https://second.example/' },
            { action: 'wait_for', url_includes: 'never-matches-xyz', timeout_ms: 150 },
          ],
        },
        CHROME_CTX
      );
      assert.equal(lateFailNoSnap.ok, false);
      assert.doesNotMatch(lateFailNoSnap.text, /Current page state after completed steps:/);

      // Item 4: browser_drag (standalone + browser_batch + browser_repl page.drag) on Chrome tab
      const dragLogBefore = cdpLog.length;
      const dragStandalone = await runBrowserTool(
        'browser_drag',
        { tab: 'c2', from_x: 50, from_y: 60, to_x: 250, to_y: 160, steps: 3 },
        CHROME_CTX
      );
      assert.equal(dragStandalone.ok, true, dragStandalone.text);
      assert.match(dragStandalone.text, /Dragged \(50, 60\) to \(250, 160\) in tab c2/);
      assert.match(dragStandalone.text, /Tab c2 ·/, 'standalone browser_drag includes inline snapshot by default');
      const dragCdpEvents = cdpLog
        .slice(dragLogBefore)
        .filter((c) => c.method === 'Input.dispatchMouseEvent')
        .map((c) => c.params);
      assert.equal(dragCdpEvents[0].type, 'mouseMoved');
      assert.equal(dragCdpEvents[1].type, 'mousePressed');
      assert.equal(dragCdpEvents[1].buttons, 1);
      assert.equal(dragCdpEvents.filter((e) => e.type === 'mouseMoved' && e.buttons === 1).length, 3);
      assert.equal(dragCdpEvents[dragCdpEvents.length - 1].type, 'mouseReleased');
      assert.equal(dragCdpEvents[dragCdpEvents.length - 1].buttons, 0);

      // browser_batch drag defaults to snapshot: false unless requested
      const batchDragDefault = await runBrowserTool(
        'browser_batch',
        {
          tab: 'c2',
          actions: [{ action: 'drag', from: { x: 10, y: 20 }, to: { x: 90, y: 80 }, steps: 2 }],
        },
        CHROME_CTX
      );
      assert.equal(batchDragDefault.ok, true, batchDragDefault.text);
      assert.match(batchDragDefault.text, /1\. drag: Dragged \(10, 20\) to \(90, 80\)/);
      assert.doesNotMatch(batchDragDefault.text, /Tab c2 ·/, 'batch drag skips snapshot by default');

      const batchDragWithSnap = await runBrowserTool(
        'browser_batch',
        {
          tab: 'c2',
          actions: [{ action: 'drag', from: { x: 10, y: 20 }, to: { x: 90, y: 80 }, steps: 2, snapshot: true }],
        },
        CHROME_CTX
      );
      assert.equal(batchDragWithSnap.ok, true, batchDragWithSnap.text);
      assert.match(batchDragWithSnap.text, /Tab c2 ·/, 'batch drag includes snapshot when requested');

      // browser_repl page.drag + page.screenshot({ region })
      const replDragAndRegion = await runBrowserTool(
        'browser_repl',
        {
          tab: 'c2',
          code: `
            const d = await page.drag({ x: 20, y: 30 }, { x: 120, y: 130 }, { steps: 2, snapshot: false });
            const shot = await page.screenshot({ region: { x: 10, y: 20, width: 300, height: 200 } });
            return { dragText: d.text, shotText: shot.text, image: shot.image };
          `,
        },
        CHROME_CTX
      );
      assert.equal(replDragAndRegion.ok, true, replDragAndRegion.text);
      assert.match(replDragAndRegion.text, /Dragged \(20, 30\) to \(120, 130\)/);
      assert.match(replDragAndRegion.text, /region 10,20 300×200/);
      assert.equal(replDragAndRegion.images?.length, 1, 'page.screenshot({ region }) returns image when returned by script');

      // Item 7a: browser_snapshot({ region }) auto-enables screenshot, passes region clip, and validates bounds
      const snapRegionBefore = cdpLog.length;
      const regionSnap = await runBrowserTool(
        'browser_snapshot',
        { tab: 'c2', region: { x: 100, y: 50, width: 400, height: 300 } },
        CHROME_CTX
      );
      assert.equal(regionSnap.ok, true, regionSnap.text);
      assert.equal(regionSnap.images?.length, 1, 'region auto-enables screenshot');
      assert.match(regionSnap.text, /region 100,50 400×300, viewport 1440×900 CSS px/);
      const regionShotCall = cdpLog.slice(snapRegionBefore).find((c) => c.method === 'Page.captureScreenshot');
      assert.ok(regionShotCall?.params?.clip, 'region screenshot sends CDP clip');
      assert.equal(regionShotCall.params.clip.x, 100);
      assert.equal(regionShotCall.params.clip.y, 50);
      assert.equal(regionShotCall.params.clip.width, 400);
      assert.equal(regionShotCall.params.clip.height, 300);

      const badRegionSnap = await runBrowserTool(
        'browser_snapshot',
        { tab: 'c2', region: { x: 5000, y: 5000, width: 100, height: 100 } },
        CHROME_CTX
      );
      assert.equal(badRegionSnap.ok, false, 'out-of-viewport region returns tool error');
      assert.match(badRegionSnap.text, /lies outside the current viewport/);

      // Screenshot-only mode (`mode: "screenshot"`) returns crisp 1-line header + image WITHOUT page outline!
      const shotOnlySnap = await runBrowserTool(
        'browser_snapshot',
        { tab: 'c2', mode: 'screenshot', region: { x: 100, y: 50, width: 400, height: 300 } },
        CHROME_CTX
      );
      assert.equal(shotOnlySnap.ok, true, shotOnlySnap.text);
      assert.equal(shotOnlySnap.images?.length, 1, 'mode: "screenshot" auto-enables screenshot capture');
      assert.match(shotOnlySnap.text, /^Tab c2 · https:\/\/second\.example\/ · "Dashboard"\n\nScreenshot \(/);
      assert.doesNotMatch(shotOnlySnap.text, /button "Save"/, 'mode: "screenshot" omits page outline text');

      // Item 5: browser_click reports newly opened popup/child tab (standalone + batch)
      // Also verify popup title settle waits past provisional URL-as-title until real document title commits!
      const popupChromeTabId = 909;
      const popupPromise = (async () => {
        await sleep(5);
        const provisionalRaw = {
          tabId: popupChromeTabId,
          windowId: 10,
          url: 'https://popup.example/new',
          title: 'popup.example/new',
          active: false,
          loading: true,
          agentOwned: true,
          openerTabId: bridge.findTab('c2').chromeTabId,
          inAgentWindow: true,
          controller: 'agent',
        };
        mockTabs.set(popupChromeTabId, provisionalRaw);
        connA.sendToBridge({ event: 'tab_updated', tab: provisionalRaw });
        await sleep(60);
        const settledRaw = { ...provisionalRaw, title: 'New Window', loading: false };
        mockTabs.set(popupChromeTabId, settledRaw);
        connA.sendToBridge({ event: 'tab_updated', tab: settledRaw });
      })();
      const clickOpeningPopup = await runBrowserTool(
        'browser_click',
        { tab: 'c2', x: 30, y: 40, snapshot: false },
        CHROME_CTX
      );
      await popupPromise;
      assert.equal(clickOpeningPopup.ok, true, clickOpeningPopup.text);
      assert.match(
        clickOpeningPopup.text,
        /Opened new tab c\d+ \(https:\/\/popup\.example\/new · "New Window"\)\./,
        'browser_click reports newly opened popup tab directly in reply'
      );
      const openedPopupId = /Opened new tab (c\d+)/.exec(clickOpeningPopup.text)?.[1];
      assert.ok(openedPopupId);
      const closePopupRes = await runBrowserTool('browser_close', { tab: openedPopupId }, CHROME_CTX);
      assert.equal(closePopupRes.ok, true);

      // Also verify popup reporting works inside browser_batch click step
      const batchPopupChromeTabId = 910;
      const batchPopupPromise = (async () => {
        await sleep(5);
        const popupRaw = {
          tabId: batchPopupChromeTabId,
          windowId: 10,
          url: 'https://popup.example/batch-new',
          title: 'Batch Window',
          active: false,
          loading: false,
          agentOwned: true,
          openerTabId: bridge.findTab('c2').chromeTabId,
          inAgentWindow: true,
          controller: 'agent',
        };
        mockTabs.set(batchPopupChromeTabId, popupRaw);
        connA.sendToBridge({ event: 'tab_updated', tab: popupRaw });
      })();
      const batchClickPopup = await runBrowserTool(
        'browser_batch',
        {
          tab: 'c2',
          snapshot: false,
          actions: [{ action: 'click', x: 30, y: 40 }],
        },
        CHROME_CTX
      );
      await batchPopupPromise;
      assert.equal(batchClickPopup.ok, true, batchClickPopup.text);
      assert.match(
        batchClickPopup.text,
        /Opened new tab c\d+ \(https:\/\/popup\.example\/batch-new · "Batch Window"\)\./,
        'browser_batch click step also reports newly opened popup tab'
      );
      const batchPopupId = /Opened new tab (c\d+)/.exec(batchClickPopup.text)?.[1];
      assert.ok(batchPopupId);
      assert.equal((await runBrowserTool('browser_close', { tab: batchPopupId }, CHROME_CTX)).ok, true);
    }

    // Finished-turn cleanup and idle timeout MUST keep Chrome tabs open:
    // - finished: true leaves agent Chrome tabs intact across turns
    // - idle timeout detaches chrome.debugger without closing the tab, and next action re-attaches cleanly
    {
      const c2 = bridge.findTab('c2');
      assert.ok(c2);
      const snapBeforeIdle = await runBrowserTool('browser_snapshot', { tab: 'c2' }, CHROME_CTX);
      assert.equal(snapBeforeIdle.ok, true);
      assert.equal(c2.cdp.isAttached(), true, 'c2 debugger attached after snapshot');

      const closeCountBefore = rpcLog.filter((r) => r.method === 'close_tab' && r.params?.tabId === 200).length;
      bridge.closeThreadTabs({ threadId: 'thread-a', finished: true });
      await sleep(40);
      assert.ok(bridge.findTab('c2'), 'finished thread keeps Chrome tab c2 open across turns');
      assert.equal(
        rpcLog.filter((r) => r.method === 'close_tab' && r.params?.tabId === 200).length,
        closeCountBefore,
        'finished thread does not send close_tab for Chrome tabs'
      );

      const detachCountBefore = rpcLog.filter((r) => r.method === 'cdp_detach' && r.params?.tabId === 200).length;
      await sleep(700);
      assert.ok(bridge.findTab('c2'), 'idle timeout keeps Chrome tab c2 open instead of closing it');
      assert.equal(
        rpcLog.filter((r) => r.method === 'close_tab' && r.params?.tabId === 200).length,
        closeCountBefore,
        'idle timeout never closes Chrome tab c2'
      );
      assert.equal(
        rpcLog.filter((r) => r.method === 'cdp_detach' && r.params?.tabId === 200).length,
        detachCountBefore + 1,
        'idle timeout detaches debugger on Chrome tab c2'
      );
      assert.equal(c2.cdp.isAttached(), false, 'c2 marked detached after idle timeout');
      assert.equal(c2.refs.invalidated, 'detached', 'c2 refs invalidated on idle detach');

      const snapAfterIdle = await runBrowserTool('browser_snapshot', { tab: 'c2' }, CHROME_CTX);
      assert.equal(snapAfterIdle.ok, true, 'subsequent action cleanly re-attaches after idle detach');
      assert.equal(c2.cdp.isAttached(), true, 'c2 re-attached on next action');
    }

    // Finding 16: closeTab awaits confirmation and propagates chrome.tabs.remove error without deleting wrapper!
    closeShouldError = true;
    const failedClose = await runBrowserTool('browser_close', { tab: 'c2' }, CHROME_CTX);
    assert.equal(failedClose.ok, false);
    assert.match(failedClose.text, /Chrome refused to close tab/);
    assert.ok(bridge.findTab('c2'), 'tab wrapper preserved when close_tab fails');
    closeShouldError = false;

    const okClose = await runBrowserTool('browser_close', { tab: 'c2' }, CHROME_CTX);
    assert.equal(okClose.ok, true);
    assert.equal(bridge.findTab('c2'), null, 'tab wrapper removed after close_tab succeeds');

    // Deleting a thread (`finished: false`) still closes its agent-opened Chrome tabs (never user tabs).
    {
      const reopen = await runBrowserTool(
        'browser_open',
        { url: 'https://dash.example.com', target: 'chrome', snapshot: false },
        { ...CHROME_CTX, projectPath: projectDir }
      );
      assert.equal(reopen.ok, true);
      const reopenedId = /Opened Chrome tab (c\d+)/.exec(reopen.text)?.[1];
      assert.ok(reopenedId);
      assert.ok(bridge.findTab(reopenedId));
      bridge.closeThreadTabs({ threadId: 'thread-a', finished: false });
      await sleep(50);
      assert.equal(bridge.findTab(reopenedId), null, 'thread deletion closes agent-opened Chrome tab');
      assert.ok(bridge.findTab('c1'), 'thread deletion never closes user-opened Chrome tab');
    }

    connA.client.destroy();
    await bridge.close();
    setChromeBridge(null);
    setBrowserManager(null);
  }

  // 6. Multi-provider routing, shared mode resolver, and Codex explicit builtin prompt fix
  {
    assert.deepEqual([...BROWSER_READ_TOOL_NAMES], [...READ_ONLY_BROWSER_TOOL_NAMES]);
    for (const readTool of ['browser_status', 'browser_snapshot', 'browser_console', 'browser_network']) {
      assert.equal(isPreapprovedOrionTool(readTool, 'read-only'), true, `${readTool} allowed in read-only`);
    }
    for (const mutTool of ['browser_scroll', 'browser_hover', 'browser_drag', 'browser_upload', 'browser_fill', 'browser_clipboard', 'browser_batch', 'browser_repl']) {
      assert.ok(BROWSER_TOOL_NAMES.includes(mutTool), `${mutTool} in BROWSER_TOOL_NAMES`);
      assert.equal(isPreapprovedOrionTool(mutTool, 'read-only'), false, `${mutTool} blocked in read-only`);
      assert.equal(isPreapprovedOrionTool(mutTool, 'workspace-write'), true, `${mutTool} preapproved in workspace-write`);
    }

    // Shared resolver matches runtime across UI & backend
    assert.equal(codexBrowserUseMode({ browserUseMode: 'durango-chrome' }), 'durango-chrome');
    assert.equal(codexBrowserUseMode({ browserUseMode: 'builtin' }, { chromeConnected: true }), 'builtin');
    assert.equal(codexBrowserUseMode({}, { chromeConnected: true }), 'durango-chrome');
    assert.equal(claudeBrowserSetting({}, { chromeConnected: true }), 'durango-chrome');
    assert.equal(claudeBrowserSetting({ browser: 'builtin' }, { chromeConnected: true }), 'builtin');
    assert.equal(universalProviderBrowserSetting({}, { chromeConnected: true }), 'durango-chrome');
    assert.equal(universalProviderBrowserSetting({ browser: 'builtin' }, { chromeConnected: true }), 'builtin');

    // Explicit Codex builtin NEVER gets Chrome instructions even when durangoChrome: true!
    const codexExplicitBuiltin = codexBrowserEnvironmentNote({ browserUseMode: 'builtin' }, 'full-access', { durangoChrome: true });
    assert.match(codexExplicitBuiltin, /cannot reach the user's signed-in Chrome/);
    assert.doesNotMatch(codexExplicitBuiltin, /target: "chrome"/);

    // Unset Codex mode promotes to Durango Chrome when extension is connected
    const codexUnsetConnected = codexBrowserEnvironmentNote({}, 'full-access', { durangoChrome: true });
    assert.match(codexUnsetConnected, /target: "chrome"/);

    const providers = ['antigravity', 'codex', 'claude', 'grok', 'kimi', 'opencode', 'fx', 'muse'];
    for (const p of providers) {
      const opt = p === 'codex' ? { browserUseMode: 'durango-chrome' } : { browser: 'durango-chrome' };
      assert.equal(browserModeFor(p, opt, 'full-access'), 'durango-chrome', `${p} supports durango-chrome`);
      assert.equal(browserModeFor(p, opt, 'read-only'), 'builtin', `${p} drops durango-chrome in read-only`);
      assert.equal(browserModeFor(p, {}, 'full-access', { chromeConnected: true }), 'durango-chrome', `${p} auto-enables durango-chrome when connected`);
      assert.equal(browserModeFor(p, {}, 'read-only', { chromeConnected: true }), 'builtin', `${p} stays builtin in read-only even when connected`);
      const builtinOpt = p === 'codex' ? { browserUseMode: 'builtin' } : { browser: 'builtin' };
      const offOpt = p === 'codex' ? { browserUseMode: 'disabled' } : { browser: 'off' };
      assert.equal(browserModeFor(p, builtinOpt, 'full-access', { chromeConnected: true }), 'builtin', `${p} respects explicit builtin`);
      assert.equal(browserModeFor(p, offOpt, 'full-access', { chromeConnected: true }), 'off', `${p} respects explicit off`);
    }

    assert.equal(isChromeExtensionAllowed({ browserMode: 'durango-chrome', accessMode: 'full-access' }), true);
    assert.equal(isChromeExtensionAllowed({ browserMode: 'durango-chrome', accessMode: 'read-only' }), false);
    assert.equal(isChromeExtensionAllowed({ browserMode: 'builtin', accessMode: 'full-access' }), false);
    assert.equal(isChromeExtensionAllowed({ browserMode: 'off', accessMode: 'full-access' }), false);
    assert.equal(isChromeExtensionAllowed({ browserMode: 'chrome', accessMode: 'full-access' }), false);
    assert.equal(isChromeExtensionAllowed({ browserMode: 'external', accessMode: 'full-access' }), false);

    assert.equal(browserModeFor('codex', { browserUseMode: 'dual' }, 'read-only'), 'builtin');
    assert.equal(browserModeFor('codex', { browserUseMode: 'dual' }, 'workspace-write'), 'dual');
    assert.equal(isChromeExtensionAllowed({ browserMode: 'dual', accessMode: 'workspace-write' }), true);
    assert.equal(isChromeExtensionAllowed({ browserMode: 'dual', accessMode: 'read-only' }), false);
    assert.equal(hasBuiltinBrowser('dual'), true);
    assert.match(signedInBrowserFor('dual'), /target: "chrome".*cua_repl/);
    assert.equal(hasBuiltinBrowser('durango-chrome'), true);
    const durangoSignedIn = signedInBrowserFor('durango-chrome');
    assert.match(durangoSignedIn, /target: "chrome"/);
    assert.match(durangoSignedIn, /target: "builtin"/);
    const tips = builtinBrowserTips(durangoSignedIn);
    assert.doesNotMatch(tips, /Cloudflare|Vercel|anything that needs|anything behind a login/i);
    assert.match(tips, /target: "chrome"/);
    assert.match(tips, /target: "builtin"/);

    const codexDurangoNote = codexBrowserEnvironmentNote({ browserUseMode: 'durango-chrome' }, 'full-access');
    assert.doesNotMatch(codexDurangoNote, /Cloudflare|Vercel|anything that needs/i);
    assert.match(codexDurangoNote, /target: "chrome"/);
    assert.match(codexDurangoNote, /target: "builtin"/);
    assert.deepEqual(codexBrowserMcpConfig({ browserUseMode: 'durango-chrome' }, 'full-access', 'test'), {});
  }

  console.log('Chrome bridge & unified browser security/reliability regression tests passed.');
} finally {
  await disposeBrowserReplAll();
  setChromeBridge(null);
  setBrowserManager(null);
  await fs.rm(testRoot, { recursive: true, force: true });
}
