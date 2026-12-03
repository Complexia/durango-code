// Unit tests for the Durango Chrome Extension, Native Messaging host shim,
// main-process Chrome bridge, unified CDP actions, and multi-provider routing.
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

import {
  DURANGO_CHROME_EXTENSION_ID,
  NATIVE_HOST_NAME,
  createChromeBridge,
  extensionIdFromPublicKey,
  getChromeExtensionStatus,
  installChromeNativeHost,
  resolveChromeBridgeSocketPath,
} from '../src/main/browser/chrome-bridge.js';
import {
  BROWSER_TOOL_NAMES,
  READ_ONLY_BROWSER_TOOL_NAMES,
  browserModeFor,
  builtinBrowserTips,
  hasBuiltinBrowser,
  runBrowserTool,
  setBrowserManager,
  setChromeBridge,
  signedInBrowserFor,
} from '../src/main/browser-tools.js';
import { codexBrowserEnvironmentNote, codexBrowserMcpConfig } from '../src/main/codex-config.js';
import { BROWSER_READ_TOOL_NAMES, isPreapprovedOrionTool } from '../src/main/thread-reader-routing.js';

const require = createRequire(import.meta.url);
const { encodeNativeMessage, createNativeMessageDecoder } = require('../src/chrome-native-host.cjs');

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

  // 2. Native messaging 4-byte LE framing (pure decoder + real child process round-trip)
  {
    const frame1 = encodeNativeMessage({ id: 1, method: 'ping' });
    const frame2 = encodeNativeMessage({ id: 2, text: 'hello 🌍' });
    assert.equal(frame1.readUInt32LE(0), frame1.length - 4);
    const decoded = [];
    const push = createNativeMessageDecoder((msg) => decoded.push(msg), (err) => { throw err; });
    const combined = Buffer.concat([frame1, frame2]);
    // Feed in awkward byte slices to verify reassembly across chunk boundaries.
    for (let i = 0; i < combined.length; i += 3) {
      push(combined.subarray(i, i + 3));
    }
    assert.deepEqual(decoded, [{ id: 1, method: 'ping' }, { id: 2, text: 'hello 🌍' }]);

    // Real process round-trip through src/chrome-native-host.cjs
    const sockPath = path.join(testRoot, 'host-roundtrip.sock');
    const receivedByServer = [];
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
            conn.write(`${JSON.stringify({ echo: msg, from: 'app' })}\n`);
          }
          idx = buf.indexOf('\n');
        }
      });
    });
    await new Promise((resolve) => server.listen(sockPath, resolve));

    const shimFile = path.join(codeDir, 'src', 'chrome-native-host.cjs');
    const child = spawn(process.execPath, [shimFile, '--socket', sockPath], {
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
    child.stdin.write(encodeNativeMessage({ id: 7, ok: true, result: { pong: true } }));
    await replyReady;
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
    await new Promise((resolve) => server.close(resolve));

    assert.deepEqual(receivedByServer, [
      { event: 'hello', tabs: [] },
      { id: 7, ok: true, result: { pong: true } },
    ]);
    assert.deepEqual(replies, [
      { echo: { event: 'hello', tabs: [] }, from: 'app' },
      { echo: { id: 7, ok: true, result: { pong: true } }, from: 'app' },
    ]);
  }

  // 3. Native host manifest generation & installation to a temp dir
  {
    const userDataDir = path.join(testRoot, 'userData');
    const manifestDir = path.join(testRoot, 'NativeMessagingHosts');
    const shimSource = await fs.readFile(path.join(codeDir, 'src', 'chrome-native-host.cjs'), 'utf8');
    const socketPath = resolveChromeBridgeSocketPath({ userDataDir, platform: 'linux' });

    const beforeStatus = getChromeExtensionStatus({
      userDataDir,
      platform: 'linux',
      manifestDirs: [manifestDir],
      extensionDir: path.join(codeDir, 'extensions', 'chrome'),
    });
    assert.equal(beforeStatus.nativeHostInstalled, false);
    assert.equal(beforeStatus.connected, false);

    const installed = await installChromeNativeHost({
      userDataDir,
      socketPath,
      shimSource,
      execPath: process.execPath,
      platform: 'linux',
      manifestDirs: [manifestDir],
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.manifestPaths.length, 1);
    const manifestContent = JSON.parse(await fs.readFile(installed.manifestPaths[0], 'utf8'));
    assert.equal(manifestContent.name, NATIVE_HOST_NAME);
    assert.equal(manifestContent.type, 'stdio');
    assert.equal(manifestContent.path, installed.launcherPath);
    assert.deepEqual(manifestContent.allowed_origins, [`chrome-extension://${DURANGO_CHROME_EXTENSION_ID}/`]);
    const launcher = await fs.readFile(installed.launcherPath, 'utf8');
    assert.match(launcher, /ELECTRON_RUN_AS_NODE=1/);
    assert.ok(launcher.includes(socketPath));

    const afterStatus = getChromeExtensionStatus({
      userDataDir,
      platform: 'linux',
      manifestDirs: [manifestDir],
      extensionDir: path.join(codeDir, 'extensions', 'chrome'),
    });
    assert.equal(afterStatus.nativeHostInstalled, true);
    assert.equal(afterStatus.extensionId, DURANGO_CHROME_EXTENSION_ID);

    // Windows manifest + reg add hook
    const winDir = path.join(testRoot, 'winUserData');
    const regCalls = [];
    const winInstalled = await installChromeNativeHost({
      userDataDir: winDir,
      socketPath: '\\\\.\\pipe\\test-pipe',
      shimSource,
      execPath: 'C:\\Durango\\Durango Code.exe',
      platform: 'win32',
      runRegAdd: (key, value) => regCalls.push({ key, value }),
    });
    assert.equal(winInstalled.ok, true);
    assert.ok(winInstalled.launcherPath.endsWith('.cmd'));
    assert.ok(regCalls.some((c) => c.key.includes('Google\\Chrome\\NativeMessagingHosts')));
  }

  // 4. Chrome bridge lifecycle, ownership, Take Over / Hand Back, user-tab sharing, and CDP-only actions
  {
    const sockPath = path.join(testRoot, 'bridge.sock');
    const shotsDir = path.join(testRoot, 'shots');
    const events = [];
    const bridge = createChromeBridge({
      socketPath: sockPath,
      emit: (channel, payload) => events.push({ channel, payload }),
      idleCloseMs: 600,
    });
    await bridge.start();
    setBrowserManager(null, { screenshotsDirectory: shotsDir });
    setChromeBridge(bridge);

    // Disconnected error guidance
    const disconnectedOpen = await runBrowserTool(
      'browser_open',
      { url: 'https://dash.cloudflare.com', target: 'chrome' },
      { threadId: 'thread-a' }
    );
    assert.equal(disconnectedOpen.ok, false);
    assert.match(disconnectedOpen.text, /Durango Chrome Extension is not connected/);
    assert.match(disconnectedOpen.text, /Settings → Computer Use → Browser use/);

    // Connect a mock extension client over the real Unix socket
    const cdpLog = [];
    let nextChromeTabId = 200;
    const mockTabs = new Map([
      [100, { tabId: 100, windowId: 1, url: 'https://mail.example.com/inbox', title: 'Inbox', active: true, loading: false, agentOwned: false, controller: 'user', sharedByUser: false }],
    ]);
    const historyByTab = new Map([
      [200, { currentIndex: 1, entries: [{ id: 1, url: 'https://first.example/' }, { id: 2, url: 'https://second.example/' }] }],
    ]);
    let overlayInjected = false;
    let overlayRemoved = false;

    const client = net.createConnection(sockPath);
    await new Promise((resolve) => client.once('connect', resolve));
    const sendToBridge = (obj) => client.write(`${JSON.stringify(obj)}\n`);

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
        const reply = (result) => sendToBridge({ id: req.id, ok: true, result });
        const failRpc = (error) => sendToBridge({ id: req.id, ok: false, error });

        if (req.method === 'list_tabs') {
          reply({ tabs: [...mockTabs.values()] });
        } else if (req.method === 'open_tab') {
          const tabId = nextChromeTabId++;
          const tab = { tabId, windowId: 1, url: req.params.url || 'about:blank', title: 'New Tab', active: false, loading: false, agentOwned: true, controller: 'agent', sharedByUser: false };
          mockTabs.set(tabId, tab);
          reply({ tab });
        } else if (req.method === 'close_tab') {
          mockTabs.delete(req.params.tabId);
          reply({ closed: true, tabId: req.params.tabId });
        } else if (req.method === 'cdp_attach') {
          reply({ attached: true });
        } else if (req.method === 'cdp_detach') {
          reply({ detached: true });
        } else if (req.method === 'cdp_send') {
          const { tabId, sessionId = null, method, params } = req.params;
          cdpLog.push({ tabId, sessionId, method, params });

          if (method === 'Page.navigate') {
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
            reply({
              frameTree: {
                frame: { id: 'main-frame', url: mockTabs.get(tabId)?.url || '' },
                childFrames: [{ frame: { id: 'oopif-target-1', url: 'https://checkout.stripe.com/frame' } }],
              },
            });
          } else if (method === 'DOM.getFrameOwner') {
            reply({ backendNodeId: 50 });
          } else if (method === 'Accessibility.getFullAXTree') {
            if (params?.frameId === 'oopif-target-1') {
              failRpc('Cross-origin OOPIF cannot be queried via parent frameId');
            } else if (sessionId === 'oopif-session-1') {
              reply({
                nodes: [
                  { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'], backendDOMNodeId: 500 },
                  { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Pay with Stripe' }, backendDOMNodeId: 501 },
                ],
              });
            } else {
              reply({
                nodes: [
                  { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2', '3', '4', '5'], backendDOMNodeId: 1 },
                  { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Save' }, backendDOMNodeId: 10 },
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
              // Iframe box at (100, 200)
              reply({ quads: [[100, 200, 500, 200, 500, 400, 100, 400]] });
            } else if (sessionId === 'oopif-session-1' && params.backendNodeId === 501) {
              // Button inside iframe at local (20, 30) -> (60, 50), center (40, 40) => viewport (140, 240)
              reply({ quads: [[20, 30, 60, 30, 60, 50, 20, 50]] });
            } else {
              reply({ quads: [[10, 20, 110, 20, 110, 60, 10, 60]] });
            }
          } else if (method === 'DOM.getNodeForLocation') {
            reply({ backendNodeId: 10 });
          } else if (method === 'DOM.resolveNode') {
            reply({ object: { objectId: `obj-${params.backendNodeId}` } });
          } else if (method === 'Runtime.callFunctionOn') {
            reply({ result: { value: { ok: true } } });
          } else if (method === 'Runtime.evaluate') {
            const expr = String(params?.expression || '');
            if (expr.includes('__durango_annotate_overlay__')) {
              if (expr.includes('appendChild')) overlayInjected = true;
              else if (expr.includes('el.remove()')) overlayRemoved = true;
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

    // Send hello with existing user tab 100
    sendToBridge({ event: 'hello', tabs: [...mockTabs.values()] });
    await sleep(60);
    assert.equal(bridge.isConnected(), true);

    // Status lists user Chrome tab c1 as read-only
    const status1 = await runBrowserTool('browser_status', {}, { threadId: 'thread-a' });
    assert.equal(status1.ok, true);
    assert.match(status1.text, /Signed-in Chrome \(Durango Extension\)/);
    assert.match(status1.text, /c1 · https:\/\/mail\.example\.com\/inbox/);
    assert.match(status1.text, /read-only/);

    // Unshared user Chrome tab c1: read works, mutate refused, close refused
    const snapUser = await runBrowserTool('browser_snapshot', { tab: 'c1' }, { threadId: 'thread-a' });
    assert.equal(snapUser.ok, true);
    assert.match(snapUser.text, /user Chrome tab: read-only/);

    const mutateUser = await runBrowserTool('browser_click', { tab: 'c1', x: 10, y: 10 }, { threadId: 'thread-a' });
    assert.equal(mutateUser.ok, false);
    assert.match(mutateUser.text, /Let agent use this tab/);

    const closeUser = await runBrowserTool('browser_close', { tab: 'c1' }, { threadId: 'thread-a' });
    assert.equal(closeUser.ok, false);
    assert.match(closeUser.text, /Let agent use this tab/);

    // User clicks "Let agent use this tab" -> mutations succeed!
    sendToBridge({ event: 'tab_shared_changed', tabId: 100, sharedByUser: true, controller: 'agent' });
    await sleep(30);
    const clickShared = await runBrowserTool('browser_click', { tab: 'c1', x: 25, y: 35 }, { threadId: 'thread-a' });
    assert.equal(clickShared.ok, true);

    // Revoking sharing blocks mutations again
    sendToBridge({ event: 'tab_shared_changed', tabId: 100, sharedByUser: false, controller: 'user' });
    await sleep(30);
    const clickAfterRevoke = await runBrowserTool('browser_click', { tab: 'c1', x: 25, y: 35 }, { threadId: 'thread-a' });
    assert.equal(clickAfterRevoke.ok, false);

    // Open agent Chrome tab c2
    const opened = await runBrowserTool('browser_open', { url: 'https://dash.example.com', target: 'chrome' }, { threadId: 'thread-a' });
    assert.equal(opened.ok, true);
    assert.match(opened.text, /Opened Chrome tab c2/);

    // Thread isolation: thread-b cannot read or mutate thread-a's Chrome tab
    const otherRead = await runBrowserTool('browser_snapshot', { tab: 'c2' }, { threadId: 'thread-b' });
    assert.equal(otherRead.ok, false);
    assert.match(otherRead.text, /another Durango Code thread/);

    // Attach an OOPIF session to c2 and take an annotated screenshot snapshot!
    sendToBridge({
      event: 'cdp_event',
      tabId: 200,
      method: 'Target.attachedToTarget',
      params: { sessionId: 'oopif-session-1', targetInfo: { targetId: 'oopif-target-1', type: 'iframe', url: 'https://checkout.stripe.com/frame' } },
    });
    await sleep(20);

    const snap = await runBrowserTool(
      'browser_snapshot',
      { tab: 'c2', screenshot: true, annotate: true },
      { threadId: 'thread-a' }
    );
    assert.equal(snap.ok, true);
    assert.match(snap.text, /button "Save" \[ref=e\d+\]/);
    assert.match(snap.text, /button "Pay with Stripe" \[ref=e\d+\]/, 'OOPIF cross-origin iframe button appears in snapshot');
    assert.match(snap.text, /Screenshot \(16×12, annotated\)/);
    assert.equal(snap.images?.length, 1);
    assert.equal(overlayInjected, true, 'annotate overlay was injected');
    assert.equal(overlayRemoved, true, 'annotate overlay was removed in finally');

    // Click the OOPIF button ref and verify coordinates include the iframe offset (100+40=140, 200+40=240)!
    const stripeRef = snap.text.match(/button "Pay with Stripe" \[ref=(e\d+)\]/)?.[1];
    assert.ok(stripeRef, 'OOPIF ref allocated');
    const cdpLenBefore = cdpLog.length;
    const clickOopif = await runBrowserTool('browser_click', { tab: 'c2', ref: stripeRef }, { threadId: 'thread-a' });
    assert.equal(clickOopif.ok, true);
    const mousePressed = cdpLog.slice(cdpLenBefore).find((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed');
    assert.equal(mousePressed.params.x, 140);
    assert.equal(mousePressed.params.y, 240);

    // Type (pure CDP Input.insertText + Backspace on clear + submit)
    const searchRef = snap.text.match(/textbox "Search" \[ref=(e\d+)\]/)?.[1];
    const typeRes = await runBrowserTool(
      'browser_type',
      { tab: 'c2', ref: searchRef, text: 'hello world', clear: true, submit: true },
      { threadId: 'thread-a' }
    );
    assert.equal(typeRes.ok, true);
    assert.ok(cdpLog.some((c) => c.method === 'Input.insertText' && c.params.text === 'hello world'));

    // Press shortcut (pure CDP Input.dispatchKeyEvent)
    const pressRes = await runBrowserTool('browser_press', { tab: 'c2', key: 'Control+a' }, { threadId: 'thread-a' });
    assert.equal(pressRes.ok, true);
    assert.ok(cdpLog.some((c) => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'a' && c.params.modifiers === 2));

    // Scroll (direction, dx/dy, into_view)
    const scrollDir = await runBrowserTool('browser_scroll', { tab: 'c2', direction: 'down', amount: 300 }, { threadId: 'thread-a' });
    assert.equal(scrollDir.ok, true);
    assert.ok(cdpLog.some((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseWheel' && c.params.deltaY === 300));
    const scrollIntoView = await runBrowserTool('browser_scroll', { tab: 'c2', ref: searchRef, into_view: true }, { threadId: 'thread-a' });
    assert.equal(scrollIntoView.ok, true);

    // Hover
    const hoverRes = await runBrowserTool('browser_hover', { tab: 'c2', ref: searchRef }, { threadId: 'thread-a' });
    assert.equal(hoverRes.ok, true);
    assert.match(hoverRes.text, /Hovered over/);

    // Upload (real temp file + missing file error)
    const uploadRef = snap.text.match(/button "Upload avatar" \[ref=(e\d+)\]/)?.[1];
    const uploadFile = path.join(testRoot, 'avatar.txt');
    await fs.writeFile(uploadFile, 'png-bytes');
    const uploadRes = await runBrowserTool('browser_upload', { tab: 'c2', ref: uploadRef, files: [uploadFile] }, { threadId: 'thread-a' });
    assert.equal(uploadRes.ok, true);
    assert.ok(cdpLog.some((c) => c.method === 'DOM.setFileInputFiles' && c.params.files[0] === uploadFile));
    const missingUpload = await runBrowserTool('browser_upload', { tab: 'c2', ref: uploadRef, files: [path.join(testRoot, 'missing.png')] }, { threadId: 'thread-a' });
    assert.equal(missingUpload.ok, false);
    assert.match(missingUpload.text, /does not exist/);

    // Console & Network ring buffers (push 105 entries -> bounded to 100)
    for (let i = 0; i < 105; i += 1) {
      sendToBridge({
        event: 'cdp_event',
        tabId: 200,
        method: 'Runtime.consoleAPICalled',
        params: { type: i % 5 === 0 ? 'error' : 'log', args: [{ value: `msg-${i}` }] },
      });
      sendToBridge({
        event: 'cdp_event',
        tabId: 200,
        method: 'Network.requestWillBeSent',
        params: { requestId: `r${i}`, request: { method: 'GET', url: `https://api.example.com/${i}` }, type: 'Fetch' },
      });
      if (i % 10 === 0) {
        sendToBridge({ event: 'cdp_event', tabId: 200, method: 'Network.loadingFailed', params: { requestId: `r${i}`, errorText: 'net::ERR_FAILED' } });
      } else {
        sendToBridge({ event: 'cdp_event', tabId: 200, method: 'Network.responseReceived', params: { requestId: `r${i}`, response: { status: 200, statusText: 'OK', url: `https://api.example.com/${i}` } } });
      }
    }
    await sleep(40);
    const consoleAll = await runBrowserTool('browser_console', { tab: 'c2' }, { threadId: 'thread-a', accessMode: 'read-only' });
    assert.equal(consoleAll.ok, true);
    assert.match(consoleAll.text, /\(100\):/, 'console buffer capped at 100');
    assert.doesNotMatch(consoleAll.text, /msg-0\b/, 'oldest entries evicted');
    assert.match(consoleAll.text, /msg-104\b/);
    const consoleErrors = await runBrowserTool('browser_console', { tab: 'c2', level: 'error', clear: true }, { threadId: 'thread-a' });
    assert.equal(consoleErrors.ok, true);
    assert.match(consoleErrors.text, /\[error\]/);
    const consoleEmpty = await runBrowserTool('browser_console', { tab: 'c2' }, { threadId: 'thread-a' });
    assert.match(consoleEmpty.text, /No console messages/);

    const netAll = await runBrowserTool('browser_network', { tab: 'c2' }, { threadId: 'thread-a', accessMode: 'read-only' });
    assert.equal(netAll.ok, true);
    assert.match(netAll.text, /\(100\):/, 'network buffer capped at 100');
    const netFailed = await runBrowserTool('browser_network', { tab: 'c2', failed_only: true, clear: true }, { threadId: 'thread-a' });
    assert.equal(netFailed.ok, true);
    assert.match(netFailed.text, /ERR_FAILED/);
    assert.doesNotMatch(netFailed.text, /200 OK/);

    // Navigate back & reload + Resize
    const navBack = await runBrowserTool('browser_navigate', { tab: 'c2', action: 'back' }, { threadId: 'thread-a' });
    assert.equal(navBack.ok, true);
    assert.match(navBack.text, /first\.example/);
    const navReload = await runBrowserTool('browser_navigate', { tab: 'c2', action: 'reload' }, { threadId: 'thread-a' });
    assert.equal(navReload.ok, true);
    const resizeRes = await runBrowserTool('browser_resize', { tab: 'c2', preset: 'mobile' }, { threadId: 'thread-a' });
    assert.equal(resizeRes.ok, true);
    assert.match(resizeRes.text, /390×844/);

    // Take Over / Hand Back
    sendToBridge({ event: 'tab_controller_changed', tabId: 200, controller: 'user' });
    await sleep(30);
    const blockedClick = await runBrowserTool('browser_click', { tab: 'c2', x: 10, y: 10 }, { threadId: 'thread-a' });
    assert.equal(blockedClick.ok, false);
    assert.match(blockedClick.text, /The user is controlling tab c2/);
    // Finished thread leaves user-controlled agent tab AND user Chrome tab open
    bridge.closeThreadTabs({ threadId: 'thread-a', finished: true });
    assert.ok(bridge.findTab('c2'), 'user-controlled agent tab survives finished');
    assert.ok(bridge.findTab('c1'), 'user Chrome tab survives finished');

    // Hand back -> mutations work again
    sendToBridge({ event: 'tab_controller_changed', tabId: 200, controller: 'agent' });
    await sleep(30);
    const resumedClick = await runBrowserTool('browser_click', { tab: 'c2', x: 10, y: 10 }, { threadId: 'thread-a' });
    assert.equal(resumedClick.ok, true);

    // Idle close closes unused agent tab c2, but NEVER closes user tab c1
    await sleep(800);
    assert.equal(bridge.findTab('c2'), null, 'unused agent Chrome tab idle-closed');
    assert.ok(bridge.findTab('c1'), 'user Chrome tab never idle-closes');
    const afterIdle = await runBrowserTool('browser_snapshot', { tab: 'c2' }, { threadId: 'thread-a' });
    assert.equal(afterIdle.ok, false);
    assert.match(afterIdle.text, /was closed after/);

    client.destroy();
    await bridge.close();
    setChromeBridge(null);
  }

  // 5. Multi-provider routing, read-only tool sync, and prompt tips
  {
    assert.deepEqual([...BROWSER_READ_TOOL_NAMES], [...READ_ONLY_BROWSER_TOOL_NAMES]);
    for (const readTool of ['browser_status', 'browser_snapshot', 'browser_console', 'browser_network']) {
      assert.equal(isPreapprovedOrionTool(readTool, 'read-only'), true, `${readTool} allowed in read-only`);
    }
    for (const mutTool of ['browser_scroll', 'browser_hover', 'browser_upload']) {
      assert.ok(BROWSER_TOOL_NAMES.includes(mutTool), `${mutTool} in BROWSER_TOOL_NAMES`);
      assert.equal(isPreapprovedOrionTool(mutTool, 'read-only'), false, `${mutTool} blocked in read-only`);
      assert.equal(isPreapprovedOrionTool(mutTool, 'workspace-write'), true, `${mutTool} preapproved in workspace-write`);
    }

    const providers = ['antigravity', 'codex', 'claude', 'grok', 'kimi', 'opencode', 'fx', 'muse'];
    for (const p of providers) {
      // Explicit durango-chrome works for every provider (except read-only -> builtin)
      const opt = p === 'codex' ? { browserUseMode: 'durango-chrome' } : { browser: 'durango-chrome' };
      assert.equal(browserModeFor(p, opt, 'full-access'), 'durango-chrome', `${p} supports durango-chrome`);
      assert.equal(browserModeFor(p, opt, 'read-only'), 'builtin', `${p} drops durango-chrome in read-only`);
      // Connected extension promotes default unset option to durango-chrome
      assert.equal(browserModeFor(p, {}, 'full-access', { chromeConnected: true }), 'durango-chrome', `${p} auto-enables durango-chrome when connected`);
      assert.equal(browserModeFor(p, {}, 'read-only', { chromeConnected: true }), 'builtin', `${p} stays builtin in read-only even when connected`);
      // Explicit builtin / off are respected even when connected
      const builtinOpt = p === 'codex' ? { browserUseMode: 'builtin' } : { browser: 'builtin' };
      const offOpt = p === 'codex' ? { browserUseMode: 'disabled' } : { browser: 'off' };
      assert.equal(browserModeFor(p, builtinOpt, 'full-access', { chromeConnected: true }), 'builtin', `${p} respects explicit builtin`);
      assert.equal(browserModeFor(p, offOpt, 'full-access', { chromeConnected: true }), 'off', `${p} respects explicit off`);
    }

    assert.equal(hasBuiltinBrowser('durango-chrome'), true);
    const durangoSignedIn = signedInBrowserFor('durango-chrome');
    assert.match(durangoSignedIn, /target: "chrome"/);
    assert.match(durangoSignedIn, /target: "builtin"/);
    const tips = builtinBrowserTips(durangoSignedIn);
    assert.match(tips, /Cloudflare/);
    assert.match(tips, /target: "chrome"/);
    assert.match(tips, /target: "builtin"/);

    const codexDurangoNote = codexBrowserEnvironmentNote({ browserUseMode: 'durango-chrome' }, 'full-access');
    assert.match(codexDurangoNote, /target: "chrome"/);
    assert.match(codexDurangoNote, /target: "builtin"/);
    assert.deepEqual(codexBrowserMcpConfig({ browserUseMode: 'durango-chrome' }, 'full-access', 'test'), {});
  }

  console.log('Chrome bridge & unified browser tests passed.');
} finally {
  setChromeBridge(null);
  setBrowserManager(null);
  await fs.rm(testRoot, { recursive: true, force: true });
}
