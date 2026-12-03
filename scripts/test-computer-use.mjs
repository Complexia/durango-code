// Comprehensive unit tests for native Computer Use runtime:
// coords.js, ax-tree.js, policy.js, helper-client.js, repl.js, hud.js, computer-tools.js
// Runs under plain Node with mocked helper driver and mock Electron BrowserWindow.
//   node scripts/test-computer-use.mjs

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import {
  clampPointToBounds,
  imageRectToLogicalRect,
  imageToLogicalPoint,
  intersectBounds,
  logicalRectToImageRect,
  logicalToImagePoint,
  logicalToWindowRelative,
  normalizeBounds,
  pointInBounds,
  rectCenter,
  resolveTargetPoint,
  unionBounds,
  windowRelativeToLogical,
} from '../src/main/computer/coords.js';
import {
  buildAxSnapshot,
  createAxRefStore,
  findNodes,
  formatRoleLabel,
  stripAxPrefix,
} from '../src/main/computer/ax-tree.js';
import {
  DEFAULT_DESKTOP_CONTROL_SETTINGS,
  canMutateDesktop,
  checkAppScope,
  checkToolPolicy,
  createTakeoverController,
  matchesAllowedApp,
  normalizeDesktopControlSettings,
} from '../src/main/computer/policy.js';
import { createHelperClient } from '../src/main/computer/helper-client.js';
import { createComputerReplManager, parseKeyChord } from '../src/main/computer/repl.js';
import { buildHudHtml, createComputerHud } from '../src/main/computer/hud.js';
import {
  COMPUTER_TOOLS,
  COMPUTER_TOOL_NAMES,
  READ_ONLY_COMPUTER_TOOL_NAMES,
  computerBridgeToolDefinitions,
  computerToolTips,
  computerToolsForAccessMode,
  createComputerManager,
  getComputerManager,
  runComputerTool,
  setComputerManager,
} from '../src/main/computer-tools.js';
import { saveSecretRef } from '../src/main/secret-requests.js';

// =============================================================================
// 1. coords.js
// =============================================================================
{
  // Retina 2x standard window
  const meta2x = {
    imageWidth: 1600,
    imageHeight: 1200,
    logicalBounds: { x: 100, y: 50, width: 800, height: 600 },
  };
  assert.deepEqual(imageToLogicalPoint({ x: 800, y: 600 }, meta2x), { x: 500, y: 350 });
  assert.deepEqual(logicalToImagePoint({ x: 500, y: 350 }, meta2x), { x: 800, y: 600 });

  // Multi-monitor negative coordinates (display to the left & above main)
  const negMeta = {
    imageWidth: 1920,
    imageHeight: 1080,
    logicalBounds: { x: -2560, y: -360, width: 2560, height: 1440 },
  };
  const midLogical = imageToLogicalPoint({ x: 960, y: 540 }, negMeta);
  assert.deepEqual(midLogical, { x: -1280, y: 360 });
  assert.deepEqual(logicalToImagePoint(midLogical, negMeta, { round: true }), { x: 960, y: 540 });

  // Cropped region capture
  const croppedMeta = {
    imageWidth: 400,
    imageHeight: 200,
    logicalBounds: { x: 300, y: 200, width: 200, height: 100 },
  };
  assert.deepEqual(imageToLogicalPoint({ x: 100, y: 50 }, croppedMeta), { x: 350, y: 225 });
  assert.deepEqual(
    logicalRectToImageRect({ x: 325, y: 210, width: 50, height: 20 }, croppedMeta),
    { x: 50, y: 20, width: 100, height: 40 }
  );
  // Clipped rect & out-of-bounds rect
  assert.deepEqual(
    logicalRectToImageRect({ x: 290, y: 190, width: 30, height: 30 }, croppedMeta),
    { x: 0, y: 0, width: 40, height: 40 }
  );
  assert.equal(logicalRectToImageRect({ x: 0, y: 0, width: 50, height: 50 }, croppedMeta), null);

  // Image rect back to logical rect
  assert.deepEqual(
    imageRectToLogicalRect({ x: 50, y: 20, width: 100, height: 40 }, croppedMeta),
    { x: 325, y: 210, width: 50, height: 20 }
  );

  // Window-relative ↔ global logical + clamping + array normalization
  const winBounds = normalizeBounds([-1000, 100, 800, 600]);
  assert.deepEqual(winBounds, { x: -1000, y: 100, width: 800, height: 600 });
  assert.deepEqual(windowRelativeToLogical({ x: 40, y: 60 }, winBounds), { x: -960, y: 160 });
  assert.deepEqual(logicalToWindowRelative({ x: -960, y: 160 }, winBounds), { x: 40, y: 60 });
  assert.deepEqual(clampPointToBounds({ x: -1200, y: 900 }, winBounds), { x: -1000, y: 700 });
  assert.deepEqual(clampPointToBounds({ x: -100, y: 900 }, winBounds, { inset: 1 }), { x: -201, y: 699 });
  assert.deepEqual(rectCenter(winBounds), { x: -600, y: 400 });
  assert.equal(pointInBounds({ x: -600, y: 400 }, winBounds), true);
  assert.equal(pointInBounds({ x: 0, y: 400 }, winBounds), false);

  assert.deepEqual(
    intersectBounds({ x: 0, y: 0, width: 100, height: 100 }, { x: 50, y: 50, width: 100, height: 100 }),
    { x: 50, y: 50, width: 50, height: 50 }
  );
  assert.equal(
    intersectBounds({ x: 0, y: 0, width: 10, height: 10 }, { x: 20, y: 20, width: 10, height: 10 }),
    null
  );
  assert.deepEqual(
    unionBounds([
      { x: -100, y: 0, width: 100, height: 50 },
      { x: 0, y: -20, width: 50, height: 100 },
    ]),
    { x: -100, y: -20, width: 150, height: 100 }
  );

  // resolveTargetPoint
  assert.deepEqual(
    resolveTargetPoint({ x: 800, y: 600, coordSpace: 'image' }, { captureMeta: meta2x }),
    { x: 500, y: 350, coordSpace: 'image' }
  );
  assert.deepEqual(
    resolveTargetPoint({ x: 25, y: 30, coordSpace: 'window' }, { windowBounds: winBounds }),
    { x: -975, y: 130, coordSpace: 'window' }
  );
  assert.deepEqual(
    resolveTargetPoint({ x: 12, y: 34 }, { captureMeta: meta2x, defaultCoordSpace: 'logical' }),
    { x: 12, y: 34, coordSpace: 'logical' }
  );
}

// =============================================================================
// 2. ax-tree.js
// =============================================================================
{
  assert.equal(stripAxPrefix('AXButton'), 'Button');
  assert.equal(stripAxPrefix('Button'), 'Button');
  assert.equal(formatRoleLabel('AXTextField'), 'text-field');
  assert.equal(formatRoleLabel('AXPopUpButton'), 'popup-button');

  const refStore = createAxRefStore();
  const windowBounds = { x: 0, y: 40, width: 1000, height: 700 };
  const captureMeta = { imageWidth: 2000, imageHeight: 1400, logicalBounds: windowBounds };
  const nodes = [
    { depth: 0, role: 'AXWindow', title: 'Notes', frame: { x: 0, y: 40, width: 1000, height: 700 }, path: [] },
    { depth: 1, role: 'AXGroup', frame: { x: 0, y: 40, width: 1000, height: 700 }, path: [0] },
    {
      depth: 2,
      role: 'AXButton',
      title: 'New Note',
      actions: ['AXPress'],
      frame: { x: 20, y: 60, width: 80, height: 30 },
      path: [0, 0],
    },
    // Redundant static text child repeating button label
    { depth: 3, role: 'AXStaticText', value: 'New Note', path: [0, 0, 0] },
    {
      depth: 2,
      role: 'AXTextField',
      title: 'Search',
      value: 'hello',
      editable: true,
      focused: true,
      actions: ['AXConfirm'],
      frame: { x: 120, y: 60, width: 200, height: 28 },
      path: [0, 1],
    },
    {
      depth: 2,
      role: 'AXSecureTextField',
      title: 'Vault Password',
      value: 'super-secret-value',
      editable: true,
      frame: { x: 120, y: 100, width: 200, height: 28 },
      path: [0, 2],
    },
    { depth: 2, role: 'AXScrollBar', path: [0, 3] },
    { depth: 3, role: 'AXValueIndicator', value: '0.5', path: [0, 3, 0] },
    { depth: 2, role: 'AXCheckBox', title: 'Pin Note', value: '1', actions: ['AXPress'], path: [0, 4] },
    { depth: 2, role: 'AXStaticText', value: 'Plain status text', path: [0, 5] },
  ];

  const snap1 = buildAxSnapshot({
    app: 'Notes',
    bundleId: 'com.apple.Notes',
    pid: 4242,
    windowId: 77,
    title: 'Notes',
    windowBounds,
    nodes,
    captureMeta,
    refStore,
  });

  assert.match(snap1.text, /^Window #77 · Notes · "Notes" \(com\.apple\.Notes\)/);
  assert.match(snap1.text, /button "New Note" \[ref=e\d+\]/);
  assert.match(snap1.text, /text-field "Search" \[ref=e\d+\] \[value="hello"\] \[focused\]/);
  // Password values must be masked
  assert.ok(!snap1.text.includes('super-secret-value'), 'SecureTextField value should be masked');
  assert.match(snap1.text, /password-field "Vault Password".*\[value="••••••"\]/);
  // ScrollBar subtree skipped
  assert.ok(!snap1.text.includes('scroll-bar'));
  assert.ok(!snap1.text.includes('value-indicator'));
  // Checkbox value=1 shown as [checked]
  assert.match(snap1.text, /checkbox "Pin Note" \[ref=e\d+\] \[checked\]/);

  // findNodes queries
  const buttons = findNodes(snap1, { role: 'button', title: 'new' });
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].label, 'New Note');
  assert.deepEqual(buttons[0].logicalCenter, { x: 60, y: 75 });
  assert.deepEqual(buttons[0].imageBounds, { x: 40, y: 40, width: 160, height: 60 });

  const editables = findNodes(snap1, { editable: true });
  assert.equal(editables.length, 2);
  const byRegex = findNodes(snap1, { value: /^hel/i });
  assert.equal(byRegex.length, 1);
  assert.equal(byRegex[0].label, 'Search');

  const btnRef1 = buttons[0].ref;
  assert.equal(refStore.resolve(btnRef1).label, 'New Note');

  // Second snapshot retires snap1 refs and keeps monotonic numbering
  const snap2 = buildAxSnapshot({
    app: 'Notes',
    bundleId: 'com.apple.Notes',
    pid: 4242,
    windowId: 77,
    title: 'Notes',
    windowBounds,
    nodes: [{ depth: 0, role: 'AXButton', title: 'Save', actions: ['AXPress'], path: [0] }],
    interactiveOnly: true,
    refStore,
  });
  const saveRef = findNodes(snap2, { title: 'Save' })[0].ref;
  assert.notEqual(saveRef, btnRef1);
  assert.ok(Number(saveRef.slice(1)) > Number(btnRef1.slice(1)), 'refs must be monotonically increasing');

  // Stale ref fails with explicit stale-ref error
  const staleCheck = refStore.get(btnRef1);
  assert.equal(staleCheck.ok, false);
  assert.equal(staleCheck.stale, true);
  assert.match(staleCheck.error, /stale ref/i);
  assert.throws(() => refStore.resolve(btnRef1), /stale ref/i);

  // Unknown ref is distinct from stale ref
  const unknownCheck = refStore.get('e99999');
  assert.equal(unknownCheck.ok, false);
  assert.equal(unknownCheck.stale, false);
  assert.match(unknownCheck.error, /unknown ref/i);
}

// =============================================================================
// 3. policy.js
// =============================================================================
{
  assert.deepEqual(normalizeDesktopControlSettings(null), {
    enabled: false,
    scopeMode: 'all',
    allowedApps: [],
    showHud: true,
    pauseOnTakeover: true,
    toolLoading: 'auto',
  });
  assert.deepEqual(
    normalizeDesktopControlSettings({
      enabled: true,
      scopeMode: 'allowed-apps',
      allowedApps: [' Safari ', 'safari', 'com.apple.Notes', ''],
      showHud: false,
      toolLoading: 'on-demand',
    }),
    {
      enabled: true,
      scopeMode: 'allowed-apps',
      allowedApps: ['Safari', 'com.apple.Notes'],
      showHud: false,
      pauseOnTakeover: true,
      toolLoading: 'on-demand',
    }
  );

  // Access mode gating
  const enabledSettings = { ...DEFAULT_DESKTOP_CONTROL_SETTINGS, enabled: true };
  assert.equal(checkToolPolicy({ isReadOnly: true, accessMode: 'full-access', settings: DEFAULT_DESKTOP_CONTROL_SETTINGS }).allowed, false);
  assert.equal(checkToolPolicy({ isReadOnly: true, accessMode: 'read-only', settings: enabledSettings }).allowed, true);
  assert.equal(checkToolPolicy({ isReadOnly: false, accessMode: 'read-only', settings: enabledSettings }).allowed, false);
  assert.equal(checkToolPolicy({ isReadOnly: true, accessMode: 'workspace-write', settings: enabledSettings }).allowed, true);
  assert.equal(checkToolPolicy({ isReadOnly: false, accessMode: 'workspace-write', settings: enabledSettings }).allowed, false);
  assert.equal(checkToolPolicy({ isReadOnly: false, accessMode: 'full-access', settings: enabledSettings }).allowed, true);
  assert.equal(canMutateDesktop({ accessMode: 'full-access', settings: enabledSettings }), true);
  assert.equal(canMutateDesktop({ accessMode: 'workspace-write', settings: enabledSettings }), false);

  // Allowed Apps scope
  assert.equal(matchesAllowedApp({ app: 'Safari.app', bundleId: 'com.apple.Safari' }, ['Safari']), true);
  assert.equal(matchesAllowedApp({ app: 'Notes', bundleId: 'com.apple.Notes' }, ['com.apple.notes']), true);
  assert.equal(matchesAllowedApp({ app: 'Terminal', bundleId: 'com.apple.Terminal' }, ['Safari']), false);

  const scopedSettings = { enabled: true, scopeMode: 'allowed-apps', allowedApps: ['Safari', 'com.apple.Notes'] };
  assert.equal(checkAppScope({ app: 'Safari' }, scopedSettings).allowed, true);
  assert.equal(checkAppScope({ app: 'Finder', bundleId: 'com.apple.finder' }, scopedSettings).allowed, false);
  assert.equal(checkAppScope(null, scopedSettings).allowed, false);
  assert.equal(checkAppScope({ app: 'Safari' }, { enabled: true, scopeMode: 'allowed-apps', allowedApps: [] }).allowed, false);

  // Takeover state machine
  const transitions = [];
  const takeover = createTakeoverController({ onStateChange: (s) => transitions.push(s.state) });
  let takeoverReason = null;
  takeover.onTakeover((r) => {
    takeoverReason = r;
  });

  assert.equal(takeover.getState().state, 'idle');
  takeover.beginSession({ threadId: 't1', mode: 'background', action: 'Click Save' });
  assert.equal(takeover.isActive, true);
  takeover.updateActivity({ mode: 'screen', action: 'Fallback click' });
  assert.equal(takeover.getState().activeMode, 'screen');

  takeover.triggerTakeover('escape');
  assert.equal(takeover.isPaused, true);
  assert.equal(takeoverReason, 'escape');
  assert.throws(() => takeover.assertCanAct(), /pressed Escape/i);

  // endSession while paused keeps paused state
  takeover.endSession({ threadId: 't1' });
  assert.equal(takeover.isPaused, true);

  takeover.resume();
  assert.equal(takeover.getState().state, 'idle');
  takeover.assertCanAct(); // does not throw
  assert.ok(transitions.includes('active'));
  assert.ok(transitions.includes('paused_by_user'));
}

// =============================================================================
// 4. helper-client.js
// =============================================================================
{
  // Unsupported platform error
  const linuxDriver = createHelperClient({ platform: 'linux' });
  assert.equal(linuxDriver.supported, false);
  await assert.rejects(() => linuxDriver.displays(), /Computer Use requires macOS/);

  // Protocol calls + watch-takeover cursor expectation tagging
  const recorded = [];
  const watcherStdin = new PassThrough();
  const watcherStdout = new PassThrough();
  const watcherLines = [];
  watcherStdin.on('data', (chunk) => watcherLines.push(chunk.toString('utf8')));

  const fakeChild = Object.assign(new EventEmitter(), {
    stdin: watcherStdin,
    stdout: watcherStdout,
    exitCode: null,
    kill() {
      this.exitCode = 0;
      this.emit('exit', 0, null);
    },
  });

  const driver = createHelperClient({
    platform: 'darwin',
    execHelper: async ({ args, stdinJson }) => {
      recorded.push({ args, stdinJson });
      const cmd = args[0];
      if (cmd === 'version') return { ok: true, version: 2, capabilities: ['snapshot', 'cua', 'ax-actions', 'screencapture', 'takeover-watch'] };
      if (cmd === 'displays') return { ok: true, displays: [{ id: 1, main: true, scale: 2, bounds: { x: 0, y: 0, width: 1440, height: 900 } }] };
      if (cmd === 'ax-action') return { ok: false, error: 'AXPress unsupported', fallbackRecommended: true };
      return { ok: true };
    },
    spawnWatcher: ({ args }) => {
      recorded.push({ watcherArgs: args });
      return fakeChild;
    },
  });

  const ver = await driver.version();
  assert.equal(ver.version, 2);
  assert.deepEqual(recorded[0].args, ['version']);

  // ax-action returns ok:false with fallbackRecommended instead of throwing
  const axRes = await driver.axAction({ pid: 100, path: [0, 1], action: 'AXPress' });
  assert.equal(axRes.ok, false);
  assert.equal(axRes.fallbackRecommended, true);

  let gotTakeover = null;
  await driver.startTakeoverWatcher({
    parentPid: 999,
    mouseThreshold: 32,
    onTakeover: (reason) => {
      gotTakeover = reason;
    },
  });

  await driver.input({ op: 'click', x: 250, y: 180, button: 'left', count: 1 });
  const expectMsg = JSON.parse(watcherLines.join('').trim());
  assert.equal(expectMsg.expect.x, 250);
  assert.equal(expectMsg.expect.y, 180);
  assert.ok(expectMsg.expect.untilMs > Date.now() - 1000);

  watcherStdout.write('{"event":"takeover","reason":"mouse"}\n');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(gotTakeover, 'mouse');

  driver.dispose();
  assert.equal(driver.getActiveWatcher(), null);
}

// =============================================================================
// 5. repl.js (sandbox, persistence, background AX + fallback, secrets, waitFor, takeover, timeout)
// =============================================================================
{
  assert.deepEqual(parseKeyChord('Cmd+Shift+P'), { key: 'p', modifiers: ['cmd', 'shift'] });
  assert.deepEqual(parseKeyChord('Enter'), { key: 'Enter', modifiers: [] });
  assert.deepEqual(parseKeyChord('Alt+Space'), { key: 'Space', modifiers: ['alt'] });
  assert.throws(() => parseKeyChord('Hyper+A'), /Unknown modifier/);

  const calls = [];
  let axPressShouldFail = false;
  let axSetValueShouldFail = false;
  let clipboardText = 'initial-clip';
  let waitCounter = 0;

  const mockDriver = {
    supported: true,
    platform: 'darwin',
    async displays() {
      calls.push({ op: 'displays' });
      return {
        ok: true,
        displays: [{ id: 1, main: true, scale: 2, bounds: { x: 0, y: 0, width: 1440, height: 900 } }],
      };
    },
    async windows(opts) {
      calls.push({ op: 'windows', opts });
      return {
        ok: true,
        activePid: 500,
        windows: [
          {
            windowId: 10,
            pid: 500,
            app: 'Notes',
            bundleId: 'com.apple.Notes',
            title: 'Meeting Notes',
            layer: 0,
            onScreen: true,
            focused: true,
            displayId: 1,
            bounds: { x: 100, y: 80, width: 800, height: 600 },
          },
          {
            windowId: 11,
            pid: 600,
            app: 'Terminal',
            bundleId: 'com.apple.Terminal',
            title: 'bash',
            layer: 0,
            onScreen: true,
            focused: false,
            displayId: 1,
            bounds: { x: 200, y: 120, width: 700, height: 500 },
          },
        ],
      };
    },
    async capture(params) {
      calls.push({ op: 'capture', params });
      return {
        ok: true,
        path: params.out,
        data: Buffer.from('fake-jpeg-bytes').toString('base64'),
        mimeType: 'image/jpeg',
        imageWidth: 1600,
        imageHeight: 1200,
        logicalBounds: { x: 100, y: 80, width: 800, height: 600 },
        scale: 2,
        windowId: params.windowId ?? 10,
      };
    },
    async ax(params) {
      calls.push({ op: 'ax', params });
      waitCounter += 1;
      const nodes = [
        {
          depth: 0,
          role: 'AXButton',
          title: 'Save',
          actions: ['AXPress'],
          frame: { x: 120, y: 100, width: 80, height: 30 },
          path: [0, 0],
        },
        {
          depth: 0,
          role: 'AXTextField',
          title: 'Title',
          value: '',
          editable: true,
          actions: ['AXConfirm'],
          frame: { x: 220, y: 100, width: 200, height: 30 },
          path: [0, 1],
        },
      ];
      if (waitCounter >= 3) {
        nodes.push({
          depth: 0,
          role: 'AXButton',
          title: 'Done',
          actions: ['AXPress'],
          frame: { x: 440, y: 100, width: 60, height: 30 },
          path: [0, 2],
        });
      }
      return {
        ok: true,
        app: 'Notes',
        pid: 500,
        title: 'Meeting Notes',
        windowBounds: { x: 100, y: 80, width: 800, height: 600 },
        truncated: false,
        nodes,
      };
    },
    async axAction(params) {
      calls.push({ op: 'ax-action', params });
      if (axPressShouldFail) return { ok: false, error: 'AX failed', fallbackRecommended: true };
      return { ok: true, performed: params.action };
    },
    async axSetValue(params) {
      calls.push({ op: 'ax-set-value', params });
      if (axSetValueShouldFail) return { ok: false, error: 'AXSetValue unsupported', fallbackRecommended: true };
      return { ok: true };
    },
    async input(payload) {
      calls.push({ op: 'input', payload });
      return { ok: true };
    },
    async app(payload) {
      calls.push({ op: 'app', payload });
      return { ok: true, pid: 500, app: payload.name || 'Notes' };
    },
    async clipboardGet() {
      calls.push({ op: 'clipboard-get' });
      return { ok: true, text: clipboardText };
    },
    async clipboardSet(text) {
      calls.push({ op: 'clipboard-set', text });
      clipboardText = text;
      return { ok: true };
    },
    async startTakeoverWatcher() {
      return { expect: () => true, stop: () => {}, isRunning: () => true };
    },
    stopTakeoverWatcher() {},
    dispose() {},
  };

  let currentSettings = { ...DEFAULT_DESKTOP_CONTROL_SETTINGS, enabled: true };
  const takeover = createTakeoverController();
  const repl = createComputerReplManager({
    driver: mockDriver,
    takeover,
    getSettings: () => currentSettings,
  });

  // Sandbox isolation: no process, no require, no eval/Function codegen
  const isoRes = await repl.run(
    'thread-1',
    `
    console.log('checking sandbox');
    let evalBlocked = false;
    try { eval('1+1'); } catch { evalBlocked = true; }
    let fnBlocked = false;
    try { new Function('return 1')(); } catch { fnBlocked = true; }
    return {
      hasProcess: typeof process !== 'undefined',
      hasRequire: typeof require !== 'undefined',
      hasBuffer: typeof Buffer !== 'undefined',
      evalBlocked,
      fnBlocked,
    };
    `
  );
  assert.equal(isoRes.ok, true);
  assert.deepEqual(isoRes.value, {
    hasProcess: false,
    hasRequire: false,
    hasBuffer: false,
    evalBlocked: true,
    fnBlocked: true,
  });
  assert.equal(isoRes.logs[0].message, 'checking sandbox');

  // Persistence across calls + snapshot + find + background-first AXPress click
  const step1 = await repl.run(
    'thread-1',
    `
    const snap = await computer.snapshot({ screenshot: true });
    state.saveBtn = computer.find({ role: 'button', title: 'Save' })[0];
    const clickRes = await computer.click(state.saveBtn.ref);
    return { ref: state.saveBtn.ref, method: clickRes.method, imgW: snap.image.width };
    `
  );
  assert.equal(step1.ok, true);
  assert.equal(step1.value.method, 'ax-action');
  assert.equal(step1.value.imgW, 1600);
  assert.equal(step1.images.length, 1);

  // Second call uses persisted `state.saveBtn` and tests fallback to CGEvent when AX fails
  axPressShouldFail = true;
  const step2 = await repl.run(
    'thread-1',
    `
    const res = await computer.click(state.saveBtn.ref);
    return res;
    `
  );
  assert.equal(step2.ok, true);
  assert.equal(step2.value.method, 'cgevent');
  assert.equal(step2.value.x, 160); // 120 + 80/2
  assert.equal(step2.value.y, 115); // 100 + 30/2
  axPressShouldFail = false;

  // Secret ref (`dsr_…`) resolution outside VM + redaction from logs/output
  const secretValue = 'TopSecretPass_998877!';
  const secretRef = saveSecretRef(secretValue, 'thread-1');
  const secretTypeRes = await repl.run(
    'thread-1',
    `
    const field = computer.find({ editable: true })[0];
    const res = await computer.type(${JSON.stringify(secretRef)}, { ref: field.ref });
    return res;
    `
  );
  assert.equal(secretTypeRes.ok, true);
  assert.equal(secretTypeRes.value.method, 'ax-set-value');
  assert.equal(secretTypeRes.value.secret, true);
  const lastAxSet = [...calls].reverse().find((c) => c.op === 'ax-set-value');
  assert.equal(lastAxSet.params.value, secretValue);
  assert.ok(!secretTypeRes.text.includes(secretValue), 'secret must never appear in REPL text output');

  // Paste fallback restores clipboard and does not leave secret on clipboard
  axSetValueShouldFail = true;
  clipboardText = 'keep-my-clipboard';
  const pasteRes = await repl.run(
    'thread-1',
    `
    const field = computer.find({ editable: true })[0];
    return await computer.type(${JSON.stringify(secretRef)}, { ref: field.ref, paste: true, clear: true, submit: true });
    `
  );
  assert.equal(pasteRes.ok, true);
  assert.equal(pasteRes.value.method, 'paste');
  assert.equal(clipboardText, 'keep-my-clipboard', 'clipboard must be restored after secret paste');
  axSetValueShouldFail = false;

  // waitFor polls until "Done" appears
  const waitRes = await repl.run(
    'thread-1',
    `
    const done = await computer.waitFor({ role: 'button', title: 'Done' }, { timeoutMs: 2000, intervalMs: 50 });
    return done.label;
    `
  );
  assert.equal(waitRes.ok, true);
  assert.equal(waitRes.value, 'Done');

  // Allowed apps scoping blocks disallowed app
  currentSettings = { ...DEFAULT_DESKTOP_CONTROL_SETTINGS, enabled: true, scopeMode: 'allowed-apps', allowedApps: ['Safari'] };
  const blockedRes = await repl.run(
    'thread-1',
    `await computer.app({ action: 'focus', name: 'Terminal' });`
  );
  assert.equal(blockedRes.ok, false);
  assert.match(blockedRes.text, /Allowed apps only/i);
  currentSettings = { ...DEFAULT_DESKTOP_CONTROL_SETTINGS, enabled: true, scopeMode: 'all', allowedApps: [] };

  // reset: true clears persisted state
  const resetRes = await repl.run('thread-1', `return typeof state.saveBtn;`, { reset: true });
  assert.equal(resetRes.ok, true);
  assert.equal(resetRes.value, 'undefined');

  // Instant abort on user takeover during sleep
  const sleepingPromise = repl.run('thread-1', `await computer.sleep(10000); return 'done';`);
  await new Promise((r) => setTimeout(r, 30));
  takeover.triggerTakeover('escape');
  const tookOverRes = await sleepingPromise;
  assert.equal(tookOverRes.ok, false);
  assert.equal(tookOverRes.tookOver, true);
  assert.match(tookOverRes.text, /takeover/i);
  takeover.resume();

  // Timeout enforcement (async)
  const timeoutRes = await repl.run('thread-1', `await computer.sleep(5000);`, { timeoutMs: 500 });
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.text, /timed out/i);

  // Sync infinite loop timeout enforcement
  const syncLoopRes = await repl.run('thread-1', `while (true) {}`, { timeoutMs: 500 });
  assert.equal(syncLoopRes.ok, false);
  assert.match(syncLoopRes.text, /timed out/i);

  assert.equal(repl.disposeThread('thread-1'), true);
  assert.equal(repl.activeSessionCount, 0);
}

// =============================================================================
// 6. hud.js
// =============================================================================
{
  const html = buildHudHtml();
  assert.match(html, /Esc or move mouse to pause/);
  assert.match(html, /Take Over/);
  assert.match(html, /window\.__setHudState/);

  let takeoverFromHud = null;
  let resumedFromHud = false;
  let lastWindowOptions = null;
  let shownInactive = false;
  let hidden = false;
  let destroyed = false;
  const executedScripts = [];

  class MockBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      lastWindowOptions = options;
      this.bounds = null;
      this.webContents = Object.assign(new EventEmitter(), {
        executeJavaScript: (code) => {
          executedScripts.push(code);
          return Promise.resolve();
        },
      });
    }
    isDestroyed() {
      return destroyed;
    }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) {
      this.bounds = b;
    }
    loadURL() {
      return Promise.resolve();
    }
    showInactive() {
      shownInactive = true;
    }
    hide() {
      hidden = true;
    }
    destroy() {
      destroyed = true;
      this.emit('closed');
    }
  }

  let createdWin = null;
  const mockElectron = {
    BrowserWindow: class extends MockBrowserWindow {
      constructor(opts) {
        super(opts);
        createdWin = this;
      }
    },
    screen: {
      getCursorScreenPoint: () => ({ x: 500, y: 300 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
    },
  };

  const hud = createComputerHud({
    electron: mockElectron,
    onTakeover: (r) => {
      takeoverFromHud = r;
    },
    onResume: () => {
      resumedFromHud = true;
    },
  });

  await hud.show({ state: 'active', mode: 'screen', action: 'Click Save' });
  assert.equal(lastWindowOptions.focusable, false);
  assert.equal(lastWindowOptions.transparent, true);
  assert.equal(lastWindowOptions.frame, false);
  assert.equal(shownInactive, true);
  assert.equal(createdWin.bounds.y, 37); // 25 + 12
  assert.ok(executedScripts.some((s) => s.includes('"mode":"screen"')));

  createdWin.webContents.emit('did-navigate-in-page', {}, 'data:text/html,#takeover-123');
  assert.equal(takeoverFromHud, 'hud');
  createdWin.webContents.emit('did-navigate-in-page', {}, 'data:text/html,#resume-456');
  assert.equal(resumedFromHud, true);

  hud.hide();
  assert.equal(hidden, true);
  hud.dispose();
  assert.equal(destroyed, true);
}

// =============================================================================
// 7. computer-tools.js
// =============================================================================
{
  assert.deepEqual(COMPUTER_TOOL_NAMES, ['computer_repl', 'computer_state', 'computer_snapshot', 'computer_action']);
  assert.deepEqual(READ_ONLY_COMPUTER_TOOL_NAMES, ['computer_state', 'computer_snapshot']);
  assert.equal(computerToolsForAccessMode('full-access').length, 4);
  assert.equal(computerToolsForAccessMode('workspace-write').length, 2);
  assert.equal(computerToolsForAccessMode('read-only').length, 2);
  assert.equal(computerBridgeToolDefinitions('full-access', { enabled: false }).length, 0);
  assert.equal(computerBridgeToolDefinitions('full-access', { enabled: true }).length, 4);
  assert.equal(computerBridgeToolDefinitions('workspace-write', { enabled: true }).length, 2);
  assert.match(computerToolTips({ enabled: true, scopeMode: 'allowed-apps', allowedApps: ['Safari'] }), /Safari/);
  assert.equal(COMPUTER_TOOLS.every((t) => typeof t.description === 'string' && t.inputSchema?.type === 'object'), true);

  const mockDriver = {
    supported: true,
    platform: 'darwin',
    displays: async () => ({
      ok: true,
      displays: [{ id: 1, main: true, scale: 2, bounds: { x: 0, y: 0, width: 1440, height: 900 } }],
    }),
    windows: async () => ({
      ok: true,
      activePid: 700,
      windows: [
        {
          windowId: 55,
          pid: 700,
          app: 'Safari',
          bundleId: 'com.apple.Safari',
          title: 'Docs',
          layer: 0,
          onScreen: true,
          focused: true,
          displayId: 1,
          bounds: { x: 0, y: 40, width: 1200, height: 800 },
        },
      ],
    }),
    capture: async (params) => ({
      ok: true,
      path: params.out,
      data: Buffer.from('jpeg-data').toString('base64'),
      mimeType: 'image/jpeg',
      imageWidth: 1200,
      imageHeight: 800,
      logicalBounds: { x: 0, y: 40, width: 1200, height: 800 },
      scale: 1,
      windowId: 55,
    }),
    ax: async () => ({
      ok: true,
      app: 'Safari',
      pid: 700,
      title: 'Docs',
      windowBounds: { x: 0, y: 40, width: 1200, height: 800 },
      truncated: false,
      nodes: [
        {
          depth: 0,
          role: 'AXButton',
          title: 'Reload',
          actions: ['AXPress'],
          frame: { x: 50, y: 60, width: 40, height: 30 },
          path: [0, 0],
        },
      ],
    }),
    axAction: async () => ({ ok: true, performed: 'AXPress' }),
    axSetValue: async () => ({ ok: true }),
    input: async () => ({ ok: true }),
    app: async () => ({ ok: true, pid: 700, app: 'Safari' }),
    clipboardGet: async () => ({ ok: true, text: 'hello-clip' }),
    clipboardSet: async () => ({ ok: true }),
    startTakeoverWatcher: async () => ({ expect: () => true, stop: () => {}, isRunning: () => true }),
    stopTakeoverWatcher: () => {},
    dispose: () => {},
  };

  const mockHud = { show: async () => true, update: () => {}, hide: () => {}, dispose: () => {} };
  const manager = createComputerManager({
    driver: mockDriver,
    hud: mockHud,
    settings: { enabled: false },
  });
  setComputerManager(manager);
  assert.equal(getComputerManager(), manager);

  // Disabled blocks all tools
  const disabledState = await runComputerTool('computer_state', {}, { threadId: 't2', accessMode: 'full-access' });
  assert.equal(disabledState.ok, false);
  assert.match(disabledState.text, /Desktop Control is off/i);

  // Enable and test read-only & full-access dispatch
  manager.configure({ enabled: true, scopeMode: 'all', showHud: true, pauseOnTakeover: true });

  const stateRes = await runComputerTool('computer_state', {}, { threadId: 't2', accessMode: 'read-only' });
  assert.equal(stateRes.ok, true);
  assert.match(stateRes.text, /Displays \(1\)/);
  assert.match(stateRes.text, /#55 · Safari "Docs"/);

  const snapRes = await runComputerTool('computer_snapshot', {}, { threadId: 't2', accessMode: 'read-only' });
  assert.equal(snapRes.ok, true);
  assert.match(snapRes.text, /button "Reload" \[ref=e\d+\]/);
  assert.equal(snapRes.images.length, 1);
  assert.equal(snapRes.content.length, 2);

  // Mutating tool refused in workspace-write
  const deniedAction = await runComputerTool(
    'computer_action',
    { action: 'click', ref: 'e1' },
    { threadId: 't2', accessMode: 'workspace-write' }
  );
  assert.equal(deniedAction.ok, false);
  assert.match(deniedAction.text, /Full access/i);

  // Atomic click using ref produced by computer_snapshot succeeds via AXPress!
  const refMatch = snapRes.text.match(/\[ref=(e\d+)\]/);
  assert.ok(refMatch);
  const clickRes = await runComputerTool(
    'computer_action',
    { action: 'click', ref: refMatch[1] },
    { threadId: 't2', accessMode: 'full-access' }
  );
  assert.equal(clickRes.ok, true);
  assert.match(clickRes.text, /"method": "ax-action"/);

  // Clipboard get & repl dispatch
  const clipRes = await runComputerTool(
    'computer_action',
    { action: 'clipboard_get' },
    { threadId: 't2', accessMode: 'full-access' }
  );
  assert.equal(clipRes.ok, true);
  assert.match(clipRes.text, /hello-clip/);

  const replRes = await runComputerTool(
    'computer_repl',
    { code: 'const w = await computer.windows(); return w[0].app;' },
    { threadId: 't2', accessMode: 'full-access' }
  );
  assert.equal(replRes.ok, true);
  assert.equal(replRes.text, 'Safari');

  // Takeover pause blocks subsequent tool calls until resumed
  manager.triggerTakeover('hud');
  const pausedRes = await runComputerTool(
    'computer_action',
    { action: 'press', key: 'Enter' },
    { threadId: 't2', accessMode: 'full-access' }
  );
  assert.equal(pausedRes.ok, false);
  assert.match(pausedRes.text, /paused/i);
  manager.resume();

  manager.dispose();
  setComputerManager(null);
}

console.log('computer-use tests passed');
