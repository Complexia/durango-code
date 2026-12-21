// Comprehensive unit tests for native Computer Use runtime:
// coords.js, ax-tree.js, policy.js, helper-client.js, repl.js, hud.js, computer-tools.js
// Runs under plain Node with mocked helper driver and mock Electron BrowserWindow.
//   node scripts/test-computer-use.mjs

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import vm from 'node:vm';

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
  diffAxSnapshots,
  findNodes,
  formatRoleLabel,
  mergeOcrNodes,
  resolveSemanticTarget,
  stripAxPrefix,
} from '../src/main/computer/ax-tree.js';
import {
  runDesktopBatch,
  isDesktopStepReadOnly,
  evaluateDesktopGuards,
} from '../src/main/computer/speculative.js';
import { locateDesktopTarget } from '../src/main/computer/spatial-grounding.js';
import {
  BUILTIN_DESKTOP_RECIPES,
  compileDesktopTrajectoryToPlaybook,
  createDesktopPlaybookStore,
  detectDesktopSecretMaterial,
  replayDesktopPlaybook,
  substituteDesktopParams,
} from '../src/main/computer/playbooks.js';
import {
  configureComputerMotorCortex,
  getComputerMotorCortexConfig,
  runDesktopMotorCortex,
} from '../src/main/computer/motor-cortex.js';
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
import { createComputerReplManager, parseKeyChord, pickTargetWindow } from '../src/main/computer/repl.js';
import { buildHudHtml, createComputerHud, isHudWindow } from '../src/main/computer/hud.js';
import {
  fingerprintClaudeMcpServers,
  loadClaudeMcpServers,
  setClaudeLiveMcpServers,
} from '../src/main/claude-on-demand-mcps.js';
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

  // Cross-realm RegExp + structured { __regex } + SecureTextField subrole masking + invalid filter rejection
  {
    const crossRealmRe = vm.runInNewContext('/^hel/i');
    assert.equal(findNodes(snap1, { value: crossRealmRe }).length, 1);
    assert.equal(findNodes(snap1, { value: { __regex: true, source: '^hel', flags: 'i' } }).length, 1);
    assert.throws(() => findNodes(snap1, {}), /no recognized filter fields/i);
    assert.throws(() => findNodes(snap1, { bogusKey: 'x' }), /no recognized filter fields/i);

    const subroleStore = createAxRefStore();
    const subroleSnap = buildAxSnapshot({
      app: 'Vault',
      pid: 900,
      windowId: 88,
      nodes: [
        {
          depth: 0,
          role: 'AXTextField',
          subrole: 'AXSecureTextField',
          title: 'PIN 1',
          value: 'secret-pin-1',
          path: [0],
        },
        {
          depth: 0,
          role: 'AXTextField',
          subrole: 'SecureTextField',
          title: 'PIN 2',
          value: 'secret-pin-2',
          path: [1],
        },
      ],
      refStore: subroleStore,
    });
    assert.ok(!subroleSnap.text.includes('secret-pin-1'), 'AXSecureTextField subrole must be masked');
    assert.ok(!subroleSnap.text.includes('secret-pin-2'), 'SecureTextField subrole must be masked');
    assert.equal(subroleSnap.refs[0].isPassword, true);
    assert.equal(subroleSnap.refs[1].isPassword, true);
    assert.equal(subroleSnap.refs[0].value, '••••••');
    assert.equal(subroleSnap.refs[1].value, '••••••');
  }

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
  const watcherStartPromise = driver.startTakeoverWatcher({
    parentPid: 999,
    mouseThreshold: 32,
    onTakeover: (reason) => {
      gotTakeover = reason;
    },
  });
  queueMicrotask(() => {
    watcherStdout.write('{"event":"ready"}\n');
  });
  await watcherStartPromise;

  await driver.input({ op: 'click', x: 250, y: 180, button: 'left', count: 1 });
  const expectMsg = JSON.parse(watcherLines.join('').trim());
  assert.equal(expectMsg.expect.x, 250);
  assert.equal(expectMsg.expect.y, 180);
  assert.ok(expectMsg.expect.untilMs > Date.now() - 1000);

  // Synthetic Escape press sends suppressEscUntilMs to watch-takeover
  watcherLines.length = 0;
  await driver.input({ op: 'press', key: 'Escape', modifiers: [] });
  const escMsg = JSON.parse(watcherLines.join('').trim());
  assert.ok(escMsg.suppressEscUntilMs > Date.now() - 1000, 'synthetic Escape must send suppressEscUntilMs');

  watcherStdout.write('{"event":"takeover","reason":"mouse"}\n');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(gotTakeover, 'mouse');

  driver.dispose();
  assert.equal(driver.getActiveWatcher(), null);

  // Stale v1 helper binary fails cleanly on first CUA call
  const v1Driver = createHelperClient({
    platform: 'darwin',
    execHelper: async ({ args }) => {
      if (args[0] === 'version') return { ok: true, version: 1, capabilities: ['snapshot'] };
      return { ok: true };
    },
  });
  await assert.rejects(() => v1Driver.displays(), /outdated|version >= 2/i);

  // Takeover watcher fails if it exits before reporting ready
  const failingWatcherDriver = createHelperClient({
    platform: 'darwin',
    execHelper: async ({ args }) => {
      if (args[0] === 'version') return { ok: true, version: 2, capabilities: ['cua'] };
      return { ok: true };
    },
    spawnWatcher: () => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        exitCode: null,
        kill() {
          this.exitCode = 1;
        },
      });
      setTimeout(() => {
        child.exitCode = 1;
        child.emit('exit', 1, null);
      }, 15);
      return child;
    },
  });
  await assert.rejects(() => failingWatcherDriver.startTakeoverWatcher({ readyTimeoutMs: 500 }), /exited before ready/i);

  // Takeover watcher fires onLost if it exits unexpectedly mid-run
  let lostReason = null;
  let midRunChild = null;
  const lostWatcherDriver = createHelperClient({
    platform: 'darwin',
    execHelper: async ({ args }) => {
      if (args[0] === 'version') return { ok: true, version: 2, capabilities: ['cua'] };
      return { ok: true };
    },
    spawnWatcher: () => {
      const stdout = new PassThrough();
      midRunChild = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout,
        exitCode: null,
        kill() {
          this.exitCode = 0;
        },
      });
      queueMicrotask(() => stdout.write('{"event":"ready"}\n'));
      return midRunChild;
    },
  });
  await lostWatcherDriver.startTakeoverWatcher({
    onLost: (reason) => {
      lostReason = reason;
    },
  });
  midRunChild.exitCode = 1;
  midRunChild.emit('exit', 1, null);
  assert.ok(lostReason && /exit/.test(lostReason), 'onLost must fire on unexpected mid-run watcher exit');

  // Graceful SIGTERM -> SIGKILL termination on abort for `input` (passes gracefulTerminateMs=150)
  let recordedGracefulMs = null;
  const sigtermDriver = createHelperClient({
    platform: 'darwin',
    execHelper: async ({ args, gracefulTerminateMs }) => {
      if (args[0] === 'version') return { ok: true, version: 2, capabilities: ['cua'] };
      recordedGracefulMs = gracefulTerminateMs;
      return { ok: true };
    },
  });
  await sigtermDriver.input({ op: 'drag', fromX: 10, fromY: 10, toX: 200, toY: 200, durationMs: 200 });
  assert.equal(recordedGracefulMs, 150, 'input must request 150ms graceful SIGTERM window before SIGKILL');

  // Real subprocess SIGTERM test on abort during input
  const realSigtermDriver = createHelperClient({
    platform: 'darwin',
    resolveHelperPath: async () => process.execPath,
    execHelper: null,
  });
  // Verify defaultExecHelper sends SIGTERM first when aborted (using a tiny node script)
  {
    const { spawnSync } = await import('node:child_process');
    assert.ok(typeof spawnSync === 'function');
    const fsPromises = await import('node:fs/promises');
    const osMod = await import('node:os');
    const pathMod = await import('node:path');
    const tmpDir = await fsPromises.mkdtemp(pathMod.join(osMod.tmpdir(), 'durango-cua-sigterm-'));
    const readyFile = pathMod.join(tmpDir, 'ready.txt');
    const sigFile = pathMod.join(tmpDir, 'signal.txt');
    const fakeHelper = pathMod.join(tmpDir, 'fake-helper.cjs');
    await fsPromises.writeFile(
      fakeHelper,
      `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === 'version') {
  console.log(JSON.stringify({ ok: true, version: 2, capabilities: ['cua'] }));
  process.exit(0);
}
process.on('SIGTERM', () => {
  fs.writeFileSync(${JSON.stringify(sigFile)}, 'SIGTERM');
  process.exit(0);
});
fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');
setInterval(() => {}, 1000);
`,
      { mode: 0o755 }
    );
    try {
      const subDriver = createHelperClient({
        platform: 'darwin',
        resolveHelperPath: async () => fakeHelper,
      });
      await subDriver.version();
      const ac = new AbortController();
      const inputPromise = subDriver.input(
        { op: 'drag', fromX: 0, fromY: 0, toX: 100, toY: 100 },
        { signal: ac.signal }
      );
      const waitReadyDeadline = Date.now() + 2000;
      while (Date.now() < waitReadyDeadline) {
        try {
          await fsPromises.access(readyFile);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      ac.abort();
      await assert.rejects(() => inputPromise, /aborted/i);
      const caught = (await fsPromises.readFile(sigFile, 'utf8')).trim();
      assert.equal(caught, 'SIGTERM', 'aborting input must deliver SIGTERM before SIGKILL so Swift can release drag');
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  }
  realSigtermDriver.dispose();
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

  // Post-await infinite loop killed cleanly via worker SIGKILL without blocking parent event loop
  let parentTicked = false;
  const parentHeartbeat = setTimeout(() => {
    parentTicked = true;
  }, 80);
  const postAwaitStart = Date.now();
  const postAwaitLoopRes = await repl.run('thread-1', `await computer.sleep(10); while (true) {}`, { timeoutMs: 500 });
  clearTimeout(parentHeartbeat);
  assert.equal(postAwaitLoopRes.ok, false);
  assert.match(postAwaitLoopRes.text, /timed out/i);
  assert.equal(parentTicked, true, 'parent event loop must stay responsive while worker is stuck in post-await loop');
  assert.ok(Date.now() - postAwaitStart < 2500, 'worker SIGKILL must return promptly after timeout');

  // Worker respawns cleanly after forced kill and blocks constructor-chain VM escape
  const afterKillRes = await repl.run(
    'thread-1',
    `
    let escapeBlocked = false;
    try {
      computer.click.constructor.constructor('return process')();
    } catch {
      escapeBlocked = true;
    }
    return { ok: true, escapeBlocked };
    `
  );
  assert.equal(afterKillRes.ok, true);
  assert.deepEqual(afterKillRes.value, { ok: true, escapeBlocked: true });

  // Cross-realm RegExp & unrecognized filter rejection inside worker
  await repl.run('thread-1', `await computer.snapshot({ screenshot: false });`);
  const workerRegexRes = await repl.run(
    'thread-1',
    `
    const found = computer.find({ title: /^sa/i });
    const waited = await computer.waitFor({ role: 'button', title: /^Done$/i }, { timeoutMs: 1000, intervalMs: 50 });
    return { foundCount: found.length, waitedLabel: waited.label };
    `
  );
  assert.equal(workerRegexRes.ok, true);
  assert.deepEqual(workerRegexRes.value, { foundCount: 1, waitedLabel: 'Done' });

  const badFindRes = await repl.run('thread-1', `return computer.find({ nonexistent: 'Save' });`);
  assert.equal(badFindRes.ok, false);
  assert.match(badFindRes.text, /no recognized filter fields/i);

  // Explicit snapshot target resolution: missing app / windowId / displayId must fail explicitly
  const missingAppRes = await repl.run('thread-1', `return await computer.snapshot({ app: 'NoSuchAppXYZ', screenshot: true });`);
  assert.equal(missingAppRes.ok, false);
  assert.match(missingAppRes.text, /No visible window found for app "NoSuchAppXYZ"/i);

  const missingWinRes = await repl.run('thread-1', `return await computer.snapshot({ windowId: 999999, screenshot: true });`);
  assert.equal(missingWinRes.ok, false);
  assert.match(missingWinRes.text, /Window #999999 not found/i);

  const missingDispRes = await repl.run('thread-1', `return await computer.snapshot({ displayId: 42, screenshot: true });`);
  assert.equal(missingDispRes.ok, false);
  assert.match(missingDispRes.text, /Display #42 not found/i);

  const bothTargetsRes = await repl.run('thread-1', `return await computer.snapshot({ windowId: 10, displayId: 1, screenshot: true });`);
  assert.equal(bothTargetsRes.ok, false);
  assert.match(bothTargetsRes.text, /not both/i);

  // Display capture sends strictly displayId (never windowId) and JPEG quality 0.8 (not 80)
  const capCallsBefore = calls.filter((c) => c.op === 'capture').length;
  const dispSnapRes = await repl.run('thread-1', `return await computer.snapshot({ displayId: 1, screenshot: true, ax: false });`);
  assert.equal(dispSnapRes.ok, true);
  const lastCap = calls.filter((c) => c.op === 'capture')[capCallsBefore];
  assert.equal(lastCap.params.displayId, 1);
  assert.equal(lastCap.params.windowId, undefined);
  assert.equal(lastCap.params.quality, 0.8);

  // Secret ref rejected in clipboard.set
  const clipSecretRes = await repl.run('thread-1', `return await computer.clipboard.set(${JSON.stringify(secretRef)});`);
  assert.equal(clipSecretRes.ok, false);
  assert.match(clipSecretRes.text, /cannot be placed on the clipboard/i);

  // Scrub-before-truncate: a secret straddling MAX_LOG_LINE_CHARS must not leak a prefix
  const longPrefix = 'A'.repeat(1990);
  const straddleSample = ['ZZZ', 'STRADDLE', 'BOUNDARY', 'TEST'].join('_');
  const straddleRef = saveSecretRef(straddleSample, 'thread-1');
  const scrubRes = await repl.run(
    'thread-1',
    `
    const field = computer.find({ editable: true })[0];
    await computer.type(${JSON.stringify(straddleRef)}, { ref: field.ref });
    console.log(${JSON.stringify(longPrefix)} + ${JSON.stringify(straddleSample)});
    return 'ok';
    `
  );
  assert.equal(scrubRes.ok, true);
  assert.ok(!scrubRes.text.includes('ZZZ_STRADDLE'), 'secret straddling log truncation boundary must be scrubbed before truncation');

  // Typing secret into non-password field suppresses immediate unmasked screenshot
  const suppressedShotRes = await repl.run('thread-1', `return await computer.screenshot({ windowId: 10 });`);
  assert.equal(suppressedShotRes.ok, true);
  assert.equal(suppressedShotRes.value.suppressed, true);
  assert.equal(suppressedShotRes.images.length, 0);
  assert.match(suppressedShotRes.value.warning, /Screenshot suppressed/i);

  // Reset clears sensitive window flag
  await repl.run('thread-1', `return true;`, { reset: true });

  // Stale AX ref refusal: helper returning stale:true must NOT fall back to CGEvent
  const inputCallsBeforeStale = calls.filter((c) => c.op === 'input').length;
  const origAxAction = mockDriver.axAction;
  mockDriver.axAction = async (params) => {
    calls.push({ op: 'ax-action', params });
    assert.equal(params.windowId, 10, 'ax-action must pass windowId');
    assert.equal(params.expectedRole, 'AXButton', 'ax-action must pass expectedRole');
    assert.equal(params.expectedTitle, 'Save', 'ax-action must pass expectedTitle');
    return { ok: false, stale: true, error: 'role/title mismatch' };
  };
  await repl.run('thread-1', `await computer.snapshot({ screenshot: false });`);
  const staleClickRes = await repl.run(
    'thread-1',
    `const b = computer.find({ title: 'Save' })[0]; return await computer.click(b.ref);`
  );
  mockDriver.axAction = origAxAction;
  assert.equal(staleClickRes.ok, false);
  assert.match(staleClickRes.text, /Stale element/i);
  assert.equal(calls.filter((c) => c.op === 'input').length, inputCallsBeforeStale, 'stale AX refusal must never fall back to CGEvent');

  // AX append (clear: false) uses axGetValue for unabridged live value (> 200 chars)
  const longExistingValue = 'L'.repeat(260);
  mockDriver.axGetValue = async (params) => {
    calls.push({ op: 'ax-get-value', params });
    assert.equal(params.windowId, 10);
    return { ok: true, value: longExistingValue };
  };
  const appendRes = await repl.run(
    'thread-1',
    `const f = computer.find({ editable: true })[0]; return await computer.type('-TAIL', { ref: f.ref, clear: false });`
  );
  assert.equal(appendRes.ok, true);
  assert.equal(appendRes.value.method, 'ax-set-value');
  const lastAppendSet = [...calls].reverse().find((c) => c.op === 'ax-set-value');
  assert.equal(lastAppendSet.params.value, `${longExistingValue}-TAIL`);
  assert.equal(lastAppendSet.params.windowId, 10);
  assert.equal(lastAppendSet.params.expectedTitle, 'Title');
  delete mockDriver.axGetValue;

  // Paste mode skips clipboard clobbering when hasNonText is true, and passes expectedChangeCount when restoring text
  const origClipGet = mockDriver.clipboardGet;
  const origClipSet = mockDriver.clipboardSet;
  let clipSetCount = 0;
  mockDriver.clipboardGet = async () => ({ ok: true, text: '', hasNonText: true, changeCount: 7 });
  mockDriver.clipboardSet = async (text, opts) => {
    clipSetCount += 1;
    calls.push({ op: 'clipboard-set', text, opts });
    return { ok: true, changeCount: 8 };
  };
  const nonTextPasteRes = await repl.run(
    'thread-1',
    `const f = computer.find({ editable: true })[0]; return await computer.type('hello', { ref: f.ref, paste: true });`
  );
  assert.equal(nonTextPasteRes.ok, true);
  assert.equal(nonTextPasteRes.value.method, 'cgevent');
  assert.equal(nonTextPasteRes.value.pasteFallbackReason, 'clipboard-has-non-text');
  assert.equal(clipSetCount, 0, 'non-text clipboard must not be clobbered');

  let restoreExpectedChangeCount = null;
  mockDriver.clipboardGet = async () => ({ ok: true, text: 'orig-text', hasNonText: false, changeCount: 10 });
  mockDriver.clipboardSet = async (text, opts) => {
    calls.push({ op: 'clipboard-set', text, opts });
    if (text === 'orig-text') restoreExpectedChangeCount = opts?.expectedChangeCount ?? null;
    return { ok: true, changeCount: 11 };
  };
  const textPasteRes = await repl.run(
    'thread-1',
    `const f = computer.find({ editable: true })[0]; return await computer.type('pasted', { ref: f.ref, paste: true });`
  );
  assert.equal(textPasteRes.ok, true);
  assert.equal(textPasteRes.value.method, 'paste');
  assert.equal(restoreExpectedChangeCount, 11, 'paste restore must pass expectedChangeCount');
  mockDriver.clipboardGet = origClipGet;
  mockDriver.clipboardSet = origClipSet;

  // Allowed apps passes allowedApps to driver.input and rejects cross-app drags
  const origWindows = mockDriver.windows;
  mockDriver.windows = async () => ({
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
        bounds: { x: 0, y: 0, width: 400, height: 400 },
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
        bounds: { x: 500, y: 0, width: 400, height: 400 },
      },
    ],
  });
  currentSettings = { ...DEFAULT_DESKTOP_CONTROL_SETTINGS, enabled: true, scopeMode: 'allowed-apps', allowedApps: ['Notes', 'Terminal'] };
  const clickInputRes = await repl.run('thread-1', `return await computer.click({ x: 150, y: 120, coordSpace: 'logical' });`);
  assert.equal(clickInputRes.ok, true);
  const lastAllowedInput = [...calls].reverse().find((c) => c.op === 'input');
  assert.deepEqual(lastAllowedInput.payload.allowedApps, ['Notes', 'Terminal']);

  const crossAppDragRes = await repl.run(
    'thread-1',
    `return await computer.drag({ x: 150, y: 120, coordSpace: 'logical' }, { x: 600, y: 120, coordSpace: 'logical' });`
  );
  assert.equal(crossAppDragRes.ok, false);
  assert.match(crossAppDragRes.text, /Cross-app drags are not allowed/i);

  // Restrict to Terminal only while Notes is topmost at (150, 120) -> rejected despite stale lastWindow!
  currentSettings = { ...DEFAULT_DESKTOP_CONTROL_SETTINGS, enabled: true, scopeMode: 'allowed-apps', allowedApps: ['Terminal'] };
  const deniedPointRes = await repl.run('thread-1', `return await computer.click({ x: 150, y: 120, coordSpace: 'logical' });`);
  assert.equal(deniedPointRes.ok, false);
  assert.match(deniedPointRes.text, /Allowed apps only/i);
  mockDriver.windows = origWindows;
  currentSettings = { ...DEFAULT_DESKTOP_CONTROL_SETTINGS, enabled: true, scopeMode: 'all', allowedApps: [] };

  // Concurrent calls on the same thread serialize cleanly without clobbering callId/state
  const [c1, c2] = await Promise.all([
    repl.run('thread-1', `await computer.sleep(60); state.seq = (state.seq || ''); state.seq += 'A'; return state.seq;`),
    repl.run('thread-1', `state.seq = (state.seq || ''); state.seq += 'B'; return state.seq;`),
  ]);
  assert.equal(c1.ok, true);
  assert.equal(c2.ok, true);
  assert.equal(c1.value, 'A');
  assert.equal(c2.value, 'AB');

  // Packaged-build workerSource materialization works identically to on-disk worker
  {
    const fsPromises = await import('node:fs/promises');
    const workerRawSource = await fsPromises.readFile(new URL('../src/main/computer/repl-worker.cjs', import.meta.url), 'utf8');
    const packagedRepl = createComputerReplManager({
      driver: mockDriver,
      takeover,
      getSettings: () => currentSettings,
      workerSource: workerRawSource,
    });
    const matRes = await packagedRepl.run('thread-packaged', `state.x = 21; return state.x * 2;`);
    assert.equal(matRes.ok, true);
    assert.equal(matRes.value, 42);
    packagedRepl.disposeAll();
  }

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
  assert.match(html, /durango-hud:/);
  assert.doesNotMatch(html, /window\.location\.hash/);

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
  assert.equal(lastWindowOptions.acceptFirstMouse, true);
  assert.equal(lastWindowOptions.transparent, true);
  assert.equal(lastWindowOptions.frame, false);
  assert.equal(shownInactive, true);
  assert.equal(createdWin.bounds.y, 37); // 25 + 12
  assert.ok(executedScripts.some((s) => s.includes('"mode":"screen"')));

  // Unrelated titles are ignored; durango-hud:* titles trigger takeover/resume and preventDefault
  let prevented = 0;
  createdWin.webContents.emit('page-title-updated', { preventDefault: () => { prevented += 1; } }, 'Durango Desktop Control');
  assert.equal(takeoverFromHud, null);
  assert.equal(resumedFromHud, false);
  assert.equal(prevented, 0);

  createdWin.webContents.emit('page-title-updated', { preventDefault: () => { prevented += 1; } }, 'durango-hud:takeover:1:123');
  assert.equal(takeoverFromHud, 'hud');
  assert.equal(prevented, 1);

  createdWin.webContents.emit('page-title-updated', { preventDefault: () => { prevented += 1; } }, 'durango-hud:resume:2:456');
  assert.equal(resumedFromHud, true);
  assert.equal(prevented, 2);

  // Backwards-compatible fallback on did-navigate-in-page
  takeoverFromHud = null;
  resumedFromHud = false;
  createdWin.webContents.emit('did-navigate-in-page', {}, 'data:text/html,#takeover-123');
  assert.equal(takeoverFromHud, 'hud');
  createdWin.webContents.emit('did-navigate-in-page', {}, 'data:text/html,#resume-456');
  assert.equal(resumedFromHud, true);

  hud.hide();
  assert.equal(hidden, true);
  assert.equal(isHudWindow(createdWin), true, 'isHudWindow must identify HUD BrowserWindow');
  assert.equal(isHudWindow({}), false);
  hud.dispose();
  assert.equal(destroyed, true);

  // HUD single-flight creation + hide() during loadURL never leaves a stray visible window
  let createCount = 0;
  let resolveSlowLoad = null;
  let slowShown = false;
  let slowHidden = false;
  let slowDestroyed = false;
  const slowElectron = {
    BrowserWindow: class extends EventEmitter {
      constructor() {
        super();
        createCount += 1;
        this.webContents = Object.assign(new EventEmitter(), {
          executeJavaScript: () => Promise.resolve(),
        });
      }
      isDestroyed() {
        return slowDestroyed;
      }
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      setBounds() {}
      loadURL() {
        return new Promise((r) => {
          resolveSlowLoad = r;
        });
      }
      showInactive() {
        slowShown = true;
      }
      hide() {
        slowHidden = true;
      }
      destroy() {
        slowDestroyed = true;
      }
    },
    screen: {
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
    },
  };
  const slowHud = createComputerHud({ electron: slowElectron });
  const pShow1 = slowHud.show({ state: 'active', mode: 'screen', action: 'A' });
  const pShow2 = slowHud.show({ state: 'active', mode: 'screen', action: 'B' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(createCount, 1, 'overlapping show() calls must create at most one HUD BrowserWindow');
  slowHud.hide();
  resolveSlowLoad();
  const [r1, r2] = await Promise.all([pShow1, pShow2]);
  assert.equal(r1, false);
  assert.equal(r2, false);
  assert.equal(slowShown, false, 'hide() during loadURL must prevent showing the HUD');
  assert.equal(slowHidden, true);
  // close() destroys BrowserWindow without permanently disposing controller (for window-all-closed + Dock reopen)
  slowHud.close();
  assert.equal(slowDestroyed, true);
  slowDestroyed = false;
  slowShown = false;
  const pReopen = slowHud.show({ state: 'active', mode: 'background', action: 'Reopened' });
  await new Promise((r) => setTimeout(r, 10));
  resolveSlowLoad();
  assert.equal(await pReopen, true, 'HUD must recreate cleanly after close()');
  assert.equal(slowShown, true);
  assert.equal(createCount, 2);
  slowHud.dispose();
  assert.equal(slowDestroyed, true);
}

// =============================================================================
// 7. computer-tools.js
// =============================================================================
{
  assert.deepEqual(COMPUTER_TOOL_NAMES, [
    'computer_repl',
    'computer_state',
    'computer_snapshot',
    'computer_action',
    'computer_batch',
    'computer_run',
    'computer_playbook',
  ]);
  assert.deepEqual(READ_ONLY_COMPUTER_TOOL_NAMES, ['computer_state', 'computer_snapshot']);
  assert.equal(computerToolsForAccessMode('full-access').length, 7);
  assert.equal(computerToolsForAccessMode('workspace-write').length, 2);
  assert.equal(computerToolsForAccessMode('read-only').length, 2);
  assert.equal(computerBridgeToolDefinitions('full-access', { enabled: false }).length, 0);
  assert.equal(computerBridgeToolDefinitions('full-access', { enabled: true }).length, 7);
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

  // Global physical-control mutex serializes concurrent threads so they never overlap watcher/mouse
  const mutexEvents = [];
  let activeHolders = 0;
  let maxConcurrentHolders = 0;
  const origStartWatcher = mockDriver.startTakeoverWatcher;
  const origStopWatcher = mockDriver.stopTakeoverWatcher;
  mockDriver.startTakeoverWatcher = async () => {
    activeHolders += 1;
    maxConcurrentHolders = Math.max(maxConcurrentHolders, activeHolders);
    mutexEvents.push('start');
    return { expect: () => true, stop: () => {}, isRunning: () => true };
  };
  mockDriver.stopTakeoverWatcher = () => {
    activeHolders -= 1;
    mutexEvents.push('stop');
  };
  const [tARes, tBRes] = await Promise.all([
    runComputerTool('computer_repl', { code: 'await computer.sleep(60); return "A";' }, { threadId: 'thread-A', accessMode: 'full-access' }),
    runComputerTool('computer_repl', { code: 'await computer.sleep(10); return "B";' }, { threadId: 'thread-B', accessMode: 'full-access' }),
  ]);
  assert.equal(tARes.ok, true);
  assert.equal(tBRes.ok, true);
  assert.equal(maxConcurrentHolders, 1, 'physical control across threads must serialize strictly');
  assert.deepEqual(mutexEvents, ['start', 'stop', 'start', 'stop']);

  // Refuses unmonitored control if takeover watcher fails to start while pauseOnTakeover is enabled
  mockDriver.startTakeoverWatcher = async () => {
    throw new Error('watcher spawn failed');
  };
  const unmonitoredRes = await runComputerTool(
    'computer_action',
    { action: 'press', key: 'Enter' },
    { threadId: 't2', accessMode: 'full-access' }
  );
  assert.equal(unmonitoredRes.ok, false);
  assert.match(unmonitoredRes.text, /Refusing to run physical Desktop Control unmonitored/i);

  // Mid-run takeover watcher exit aborts active control cleanly
  mockDriver.startTakeoverWatcher = async ({ onLost } = {}) => {
    setTimeout(() => onLost?.('exit (code=1)'), 40);
    return { expect: () => true, stop: () => {}, isRunning: () => true };
  };
  const midRunLostRes = await runComputerTool(
    'computer_repl',
    { code: 'await computer.sleep(5000); return "should-not-finish";' },
    { threadId: 't2', accessMode: 'full-access' }
  );
  assert.equal(midRunLostRes.ok, false);
  assert.match(midRunLostRes.text, /Takeover watcher exited unexpectedly/i);

  mockDriver.startTakeoverWatcher = origStartWatcher;
  mockDriver.stopTakeoverWatcher = origStopWatcher;

  // Live Desktop Control revocation (configure({ enabled: false })) aborts active runs immediately
  const activeRunPromise = runComputerTool(
    'computer_repl',
    { code: 'await computer.sleep(10000); return "should-not-finish";' },
    { threadId: 't-revoke', accessMode: 'full-access' }
  );
  await new Promise((r) => setTimeout(r, 50));
  manager.configure({ enabled: false });
  const revokedRes = await activeRunPromise;
  assert.equal(revokedRes.ok, false);
  assert.match(revokedRes.text, /disabled|aborted|cancelled/i);

  manager.dispose();
  setComputerManager(null);
}

// =============================================================================
// 8. claude-on-demand-mcps.js SDK server fingerprinting (circular-safe)
// =============================================================================
{
  const circularInstance = { name: 'desktop-control-mcp' };
  circularInstance.self = circularInstance;
  const sdkServer1 = { type: 'sdk', name: 'desktop-control', instance: circularInstance };
  const sdkServer2 = { type: 'sdk', name: 'desktop-control', instance: { self: null } };
  sdkServer2.instance.self = sdkServer2.instance;

  const fp1a = fingerprintClaudeMcpServers({ 'desktop-control': sdkServer1 });
  const fp1b = fingerprintClaudeMcpServers({ 'desktop-control': sdkServer1 });
  const fp2 = fingerprintClaudeMcpServers({ 'desktop-control': sdkServer2 });
  assert.equal(fp1a, fp1b, 'identical SDK server instance must produce stable fingerprint');
  assert.notEqual(fp1a, fp2, 'distinct SDK server instance must produce different fingerprint');

  let setMcpCalls = 0;
  const session = {
    orionMcpServer: { type: 'sdk', name: 'orion', instance: circularInstance },
    orionMcpServers: { 'desktop-control': sdkServer1 },
    loadedMcpServers: [],
    query: {
      setMcpServers: async () => {
        setMcpCalls += 1;
        return { errors: {} };
      },
    },
  };
  const loadText = await loadClaudeMcpServers(session, ['desktop-control']);
  assert.match(loadText, /Loaded desktop-control/);
  assert.equal(setMcpCalls, 1);
  // Repeating setClaudeLiveMcpServers with identical SDK instance must be a no-op (cached key)
  await setClaudeLiveMcpServers(session, 5000);
  assert.equal(setMcpCalls, 1);
  // Replacing SDK instance triggers a fresh sync
  session.orionMcpServers = { 'desktop-control': sdkServer2 };
  await setClaudeLiveMcpServers(session, 5000);
  assert.equal(setMcpCalls, 2);
}

// =============================================================================
// 9. mcp-bridge-shim.cjs listChanged + notifications/cancelled
// =============================================================================
{
  const require = createRequire(import.meta.url);
  const { createOrionMcpBridgeHandler } = require('../src/mcp-bridge-shim.cjs');

  const notifications = [];
  const cancelledIds = [];
  const callSignals = new Map();

  const handler = createOrionMcpBridgeHandler({
    onNotification: (n) => notifications.push(n),
    onCancel: (requestId) => cancelledIds.push(requestId),
    callOrion: (tool, _args, { requestId, signal } = {}) => {
      if (tool === '__tools') {
        return Promise.resolve({
          ok: true,
          tools: [
            {
              name: 'computer_repl',
              description: 'Run desktop REPL',
              inputSchema: { type: 'object', properties: { code: { type: 'string' } } },
              onDemandOnly: true,
            },
          ],
        });
      }
      callSignals.set(requestId, signal);
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: true, text: `done:${requestId}` }), 200);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve({ ok: false, text: 'aborted' });
          },
          { once: true }
        );
      });
    },
  });

  const init = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  });
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: true } });

  // Before load_tools, onDemandOnly tool is hidden
  const listBefore = await handler.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(listBefore.result.tools.some((t) => t.name === 'computer_repl'), false);

  // load_tools adds computer_repl and emits notifications/tools/list_changed
  const loaded = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'load_tools', arguments: { tools: ['computer_repl'] } },
  });
  assert.equal(loaded.result.isError, false);
  assert.equal(notifications.some((n) => n.method === 'notifications/tools/list_changed'), true);

  const listAfter = await handler.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
  assert.equal(listAfter.result.tools.some((t) => t.name === 'computer_repl'), true);

  // `load_tools({ apps: ["desktop-control"] })` alias also loads computer_* tools and emits list_changed
  const aliasNotifs = [];
  const aliasHandler = createOrionMcpBridgeHandler({
    onNotification: (n) => aliasNotifs.push(n),
    callOrion: (tool) => {
      if (tool === '__tools') {
        return Promise.resolve({
          ok: true,
          tools: [
            {
              name: 'computer_repl',
              description: 'Run desktop REPL',
              inputSchema: { type: 'object', properties: { code: { type: 'string' } } },
              onDemandOnly: true,
            },
            {
              name: 'computer_state',
              description: 'Inspect desktop state',
              inputSchema: { type: 'object', properties: {} },
              onDemandOnly: true,
            },
          ],
        });
      }
      return Promise.resolve({ ok: true, text: 'ok' });
    },
  });
  const aliasLoaded = await aliasHandler.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'load_tools', arguments: { apps: ['desktop-control'] } },
  });
  assert.equal(aliasLoaded.result.isError, false);
  assert.equal(aliasNotifs.some((n) => n.method === 'notifications/tools/list_changed'), true);
  const aliasList = await aliasHandler.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(aliasList.result.tools.some((t) => t.name === 'computer_repl'), true);
  assert.equal(aliasList.result.tools.some((t) => t.name === 'computer_state'), true);

  // Per-request cancellation aborts ONLY the target requestId without killing sibling call
  const slow1 = handler.handleMessage({
    jsonrpc: '2.0',
    id: 'req-cancel-me',
    method: 'tools/call',
    params: { name: 'computer_repl', arguments: { code: '1' } },
  });
  const slow2 = handler.handleMessage({
    jsonrpc: '2.0',
    id: 'req-keep-running',
    method: 'tools/call',
    params: { name: 'computer_repl', arguments: { code: '2' } },
  });
  await new Promise((r) => setTimeout(r, 20));
  const notifReply = await handler.handleMessage({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 'req-cancel-me', reason: 'user-stop' },
  });
  assert.equal(notifReply, null);
  const [res1, res2] = await Promise.all([slow1, slow2]);
  assert.equal(res1, null, 'cancelled request must not emit a stale JSON-RPC response');
  assert.equal(callSignals.get('req-cancel-me')?.aborted, true);
  assert.equal(callSignals.get('req-keep-running')?.aborted, false);
  assert.equal(res2.result.content[0].text, 'done:req-keep-running');
  assert.deepEqual(cancelledIds, ['req-cancel-me']);
}

// =============================================================================
// 10. Ergonomics & reliability regressions (modifiers, single-object click,
//     state/activate/screen/elements aliases, window filtering, sheet submit)
// =============================================================================
{
  // parseKeyChord supports separate modifiers, object form, and validation
  assert.deepEqual(parseKeyChord('g', { modifiers: ['cmd', 'shift'] }), { key: 'g', modifiers: ['cmd', 'shift'] });
  assert.deepEqual(parseKeyChord('g', ['command', 'Shift']), { key: 'g', modifiers: ['cmd', 'shift'] });
  assert.deepEqual(parseKeyChord({ key: 'g', modifiers: ['meta', 'shift'] }), { key: 'g', modifiers: ['cmd', 'shift'] });
  assert.deepEqual(parseKeyChord('Cmd+g', { modifiers: ['cmd', 'shift'] }), { key: 'g', modifiers: ['cmd', 'shift'] });
  assert.throws(() => parseKeyChord('g', { modifiers: ['hyper'] }), /Unknown modifier/);

  // resolveTargetPoint normalizes coordSpace: "screen" -> "logical"
  assert.deepEqual(resolveTargetPoint({ x: 857, y: 472, coordSpace: 'screen' }), {
    x: 857,
    y: 472,
    coordSpace: 'logical',
  });

  // pickTargetWindow skips tiny helper windows when matching by app name
  const chromeWindows = [
    {
      windowId: 10885,
      pid: 1035,
      app: 'Google Chrome',
      bundleId: 'com.google.Chrome',
      title: 'Extensions - Google Chrome - Roma',
      layer: 0,
      onScreen: true,
      bounds: { x: 0, y: 0, width: 66, height: 20 },
    },
    {
      windowId: 17575,
      pid: 1035,
      app: 'Google Chrome',
      bundleId: 'com.google.Chrome',
      title: '',
      layer: 0,
      onScreen: true,
      bounds: { x: 627, y: 393, width: 460, height: 264 },
    },
    {
      windowId: 45,
      pid: 1035,
      app: 'Google Chrome',
      bundleId: 'com.google.Chrome',
      title: 'Extensions - Google Chrome',
      layer: 0,
      onScreen: true,
      bounds: { x: 100, y: 40, width: 1528, height: 983 },
    },
  ];
  assert.equal(pickTargetWindow(chromeWindows, 1035, { app: 'Google Chrome' })?.windowId, 17575);
  assert.equal(
    pickTargetWindow([chromeWindows[0]], 1035, { app: 'Google Chrome' })?.windowId,
    10885,
    'falls back to small window when no ordinary window exists'
  );

  // The prompt stays short and names the fast tools; the SDK and action
  // cheat sheet lives in the tool definitions.
  const tips = computerToolTips({ enabled: true, toolLoading: 'always' });
  for (const name of ['computer_run', 'computer_batch', 'computer_repl']) assert.ok(tips.includes(name), `prompt tips name ${name}`);
  assert.ok(tips.length < 900, `prompt tips stay short (${tips.length})`);
  const definitionFor = (name) => JSON.stringify(COMPUTER_TOOLS.find((tool) => tool.name === name));
  assert.ok(definitionFor('computer_repl').includes('computer.state'), 'computer_repl documents computer.state');
  assert.ok(definitionFor('computer_repl').includes('computer.press'), 'computer_repl documents computer.press');
  assert.ok(definitionFor('computer_action').includes('coord_space'), 'computer_action documents coord_space');

  // End-to-end REPL + atomic tool regressions
  const recorded = [];
  const ergoDriver = {
    supported: true,
    async displays() {
      return { ok: true, displays: [{ id: 1, main: true, scale: 2, bounds: { x: 0, y: 0, width: 1710, height: 1107 } }] };
    },
    async windows({ app } = {}) {
      const list = app
        ? chromeWindows.filter((w) => w.app.toLowerCase().includes(app.toLowerCase()))
        : chromeWindows;
      return { ok: true, activePid: 1035, windows: list };
    },
    async capture() {
      return {
        ok: true,
        data: Buffer.from('fake-jpg').toString('base64'),
        mimeType: 'image/jpeg',
        imageWidth: 920,
        imageHeight: 528,
        scale: 2,
        logicalBounds: { x: 627, y: 393, width: 460, height: 264 },
        windowId: 17575,
      };
    },
    async ax() {
      return {
        ok: true,
        pid: 1035,
        app: 'Google Chrome',
        title: '',
        windowBounds: { x: 627, y: 393, width: 460, height: 264 },
        nodes: [
          {
            depth: 0,
            role: 'AXTextField',
            title: 'Go to the folder',
            value: '/old/path',
            editable: true,
            focused: true,
            actions: [], // no AXConfirm advertised (like macOS NSOpenPanel sheet)
            frame: { x: 642, y: 400, width: 344, height: 22 },
            path: [0, 0],
          },
          {
            depth: 0,
            role: 'AXCell',
            title: 'chrome',
            value: '',
            actions: ['AXPress'],
            frame: { x: 643, y: 461, width: 428, height: 22 },
            path: [0, 1],
          },
        ],
      };
    },
    async axAction(payload) {
      recorded.push({ op: 'ax-action', payload });
      return { ok: false, unsupported: true, fallbackRecommended: true };
    },
    async axSetValue(payload) {
      recorded.push({ op: 'ax-set-value', payload });
      return { ok: true };
    },
    async input(payload) {
      recorded.push({ op: 'input', payload });
      return { ok: true };
    },
    async app(payload) {
      recorded.push({ op: 'app', payload });
      return { ok: true, pid: 1035, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
    },
    async clipboardGet() {
      return { ok: true, text: '', hasNonText: false };
    },
    async clipboardSet() {
      return { ok: true, changeCount: 1 };
    },
    startTakeoverWatcher() {},
    stopTakeoverWatcher() {},
    dispose() {},
  };

  const ergoMgr = createComputerManager({
    driver: ergoDriver,
    settings: { enabled: true, scopeMode: 'all-apps', showHud: false },
  });
  setComputerManager(ergoMgr);

  try {
    // 1. computer_action press forwards modifiers array
    const pressRes = await runComputerTool(
      'computer_action',
      { action: 'press', key: 'g', modifiers: ['cmd', 'shift'] },
      { threadId: 'ergo-1', accessMode: 'full-access' }
    );
    assert.equal(pressRes.ok, true);
    const pressInput = recorded.findLast((c) => c.op === 'input' && c.payload.op === 'press');
    assert.deepEqual(pressInput.payload.modifiers, ['cmd', 'shift']);
    assert.equal(pressInput.payload.key, 'g');

    // 2. computer_repl: press with modifiers, app activate alias, state(), snap.elements alias, single-object click
    recorded.length = 0;
    const replRes = await runComputerTool(
      'computer_repl',
      {
        code: `
          await computer.app({ action: "activate", bundleId: "com.google.Chrome" });
          await computer.press("g", { modifiers: ["cmd", "shift"] });
          const st = await computer.state({ app: "Google Chrome" });
          const snap = await computer.snapshot({ app: "Google Chrome", screenshot: true, interactiveOnly: true });
          const hasElementsAlias = Array.isArray(snap.elements) && snap.elements.length === snap.refs.length;
          const elementsNotEnumerable = !Object.keys(snap).includes("elements");
          const cell = snap.elements.find((e) => e.role === "cell");
          const dbl = await computer.click({ ref: cell.ref, physical: true, double: true });
          const field = snap.refs.find((e) => e.editable);
          const typed = await computer.type("/Applications/Durango Code.app/Contents/Resources/chrome", {
            ref: field.ref,
            clear: true,
            submit: true,
          });
          return {
            windowId: snap.window.windowId,
            stateWindows: st.windows.length,
            hasElementsAlias,
            elementsNotEnumerable,
            dbl,
            typed,
          };
        `,
      },
      { threadId: 'ergo-1', accessMode: 'full-access' }
    );
    assert.equal(replRes.ok, true, replRes.text);
    const parsed = JSON.parse(replRes.text);
    assert.equal(parsed.windowId, 17575, 'snapshot skips 66x20 helper window');
    assert.equal(parsed.stateWindows, 3);
    assert.equal(parsed.hasElementsAlias, true);
    assert.equal(parsed.elementsNotEnumerable, true);
    assert.equal(parsed.dbl.method, 'cgevent');
    assert.equal(parsed.dbl.count, 2);
    assert.equal(parsed.typed.method, 'ax-set-value');
    assert.equal(parsed.typed.submitMethod, 'enter');

    // Verify activate normalized to focus
    const firstAppCall = recorded.find((c) => c.op === 'app');
    assert.equal(firstAppCall.payload.action, 'focus');
    // Verify press in REPL forwarded modifiers
    const replPress = recorded.find((c) => c.op === 'input' && c.payload.op === 'press' && c.payload.key === 'g');
    assert.deepEqual(replPress.payload.modifiers, ['cmd', 'shift']);
    // Verify submit fallback focused app + clicked field + pressed Enter without wasting an unsupported AXConfirm call
    const axConfirmCalls = recorded.filter((c) => c.op === 'ax-action' && c.payload.action === 'AXConfirm');
    assert.equal(axConfirmCalls.length, 0);
    const enterPress = recorded.findLast((c) => c.op === 'input' && c.payload.op === 'press');
    assert.equal(enterPress.payload.key, 'Enter');

    // 3. computer_action accepts coord_space: "screen"
    const screenClick = await runComputerTool(
      'computer_action',
      { action: 'double_click', coord_space: 'screen', x: 857, y: 472 },
      { threadId: 'ergo-1', accessMode: 'full-access' }
    );
    assert.equal(screenClick.ok, true, screenClick.text);
    const lastClick = recorded.findLast((c) => c.op === 'input' && c.payload.op === 'click');
    assert.equal(lastClick.payload.x, 857);
    assert.equal(lastClick.payload.y, 472);
    assert.equal(lastClick.payload.count, 2);
  } finally {
    ergoMgr.dispose();
    setComputerManager(null);
  }
}

// =============================================================================
// 11. Computer Use Turbo — Phases 1, 2, 3, and 4
// =============================================================================
{
  const fsPromises = await import('node:fs/promises');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');

  // --- Phase 1: Passive-action StaticText filtering, [offscreen], popups, OCR fusion, diffing, semantic ranking
  {
    const store = createAxRefStore();
    const winBounds = { x: 0, y: 0, width: 1000, height: 700 };
    const snapA = buildAxSnapshot({
      app: 'Google Chrome',
      bundleId: 'com.google.Chrome',
      pid: 901,
      windowId: 501,
      title: 'Store Listing',
      windowBounds: winBounds,
      interactiveOnly: true,
      nodes: [
        { depth: 0, role: 'AXWindow', title: 'Store Listing', frame: [0, 0, 1000, 700], path: [] },
        // StaticText with passive-only AXScrollToVisible must NOT be treated as interactive
        {
          depth: 1,
          role: 'AXStaticText',
          value: 'Help tip text',
          actions: ['AXScrollToVisible', 'AXShowMenu'],
          frame: [20, 40, 200, 20],
          path: [0],
        },
        // On-screen button
        {
          depth: 1,
          role: 'AXButton',
          title: 'Save draft',
          actions: ['AXPress'],
          frame: [800, 100, 120, 36],
          path: [1],
          handleId: 42,
        },
        // Off-screen button (below viewport)
        {
          depth: 1,
          role: 'AXButton',
          title: 'Submit for review',
          actions: ['AXPress'],
          frame: [800, 1200, 150, 36],
          path: [2],
          handleId: 43,
        },
        // Open popup menu option (allowed outside main window clip)
        {
          depth: 1,
          role: 'AXMenuItem',
          title: 'English',
          actions: ['AXPress'],
          popup: true,
          frame: [900, 720, 140, 28],
          path: [3],
          handleId: 44,
        },
      ],
      refStore: store,
    });

    assert.ok(!snapA.text.includes('Help tip text'), 'StaticText with passive-only actions must be filtered in interactiveOnly');
    assert.match(snapA.text, /button "Submit for review".*\[offscreen\]/);
    assert.match(snapA.text, /menu-item "English".*\[popup\]/);
    const offBtn = snapA.refs.find((r) => r.label === 'Submit for review');
    assert.equal(offBtn.offscreen, true);
    assert.equal(offBtn.handleId, 43);
    const popItem = snapA.refs.find((r) => r.label === 'English');
    assert.equal(popItem.popup, true);
    assert.equal(popItem.offscreen, false);

    // Semantic ranking with `|` OR clauses prefers exact + on-screen + popup
    const orHits = resolveSemanticTarget(snapA, 'Nonexistent|Save draft');
    assert.equal(orHits.length, 1);
    assert.equal(orHits[0].label, 'Save draft');

    // OCR fusion deduplicates overlapping AX text and keeps unique OCR text
    const fused = mergeOcrNodes(
      [{ depth: 1, role: 'AXButton', title: 'Save draft', frame: [800, 100, 120, 36], path: [1] }],
      [
        { text: 'Save draft', confidence: 0.99, frame: [810, 108, 90, 20] },
        { text: 'Upload Icon', confidence: 0.96, frame: [300, 400, 110, 24] },
      ]
    );
    assert.equal(fused.length, 2);
    assert.equal(fused[1].source, 'ocr');
    assert.equal(fused[1].title, 'Upload Icon');

    // Incremental snapshot diffing
    const snapB = buildAxSnapshot({
      app: 'Google Chrome',
      bundleId: 'com.google.Chrome',
      pid: 901,
      windowId: 501,
      title: 'Store Listing',
      windowBounds: winBounds,
      interactiveOnly: true,
      nodes: [
        { depth: 0, role: 'AXWindow', title: 'Store Listing', frame: [0, 0, 1000, 700], path: [] },
        { depth: 1, role: 'AXButton', title: 'Save draft', actions: ['AXPress'], frame: [800, 100, 120, 36], path: [1] },
        { depth: 1, role: 'AXButton', title: 'Submit for review', actions: ['AXPress'], frame: [800, 1200, 150, 36], path: [2] },
        { depth: 1, role: 'AXMenuItem', title: 'English', actions: ['AXPress'], popup: true, frame: [900, 720, 140, 28], path: [3] },
        { depth: 1, role: 'AXButton', title: 'Saved!', actions: ['AXPress'], frame: [650, 100, 90, 36], path: [4] },
      ],
      refStore: store,
    });
    const diffRes = diffAxSnapshots(snapA, snapB);
    assert.equal(diffRes.isDiff, true);
    assert.equal(diffRes.added, 1);
    assert.match(diffRes.text, /\+ - button "Saved!"/);
  }

  // --- Phase 2: Resident Daemon JSON-RPC + Integrated Takeover + Zero Extra Spawns
  {
    let daemonSpawnCount = 0;
    let execFallbackCount = 0;
    const daemonRequests = [];
    let emitDaemonLine = null;

    const fakeSpawnDaemon = () => {
      daemonSpawnCount += 1;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr: new PassThrough(),
        exitCode: null,
        kill() {
          this.exitCode = 0;
          this.emit('exit', 0, null);
        },
      });
      emitDaemonLine = (obj) => stdout.write(`${JSON.stringify(obj)}\n`);

      let buf = '';
      stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const req = JSON.parse(line);
          daemonRequests.push(req);
          if (req.cmd === 'displays') {
            emitDaemonLine({ id: req.id, ok: true, displays: [{ id: 1, main: true, scale: 2, bounds: { x: 0, y: 0, width: 1440, height: 900 } }] });
          } else if (req.cmd === 'windows') {
            emitDaemonLine({ id: req.id, ok: true, activePid: 100, windows: [] });
          } else if (req.cmd === 'takeover-start' || req.cmd === 'takeover-stop' || req.cmd === 'takeover-expect') {
            emitDaemonLine({ id: req.id, ok: true });
          } else if (req.cmd === 'ocr') {
            emitDaemonLine({ id: req.id, ok: true, items: [{ text: 'Settings', confidence: 0.98, frame: [10, 20, 80, 22] }] });
          } else if (req.cmd === 'input-batch') {
            emitDaemonLine({ id: req.id, ok: true, completed: req.payload.steps.length, results: [] });
          } else if (req.cmd === 'menu') {
            emitDaemonLine({ id: req.id, ok: true, path: req.payload.path });
          } else if (req.cmd === 'select-file') {
            emitDaemonLine({ id: req.id, ok: true, paths: req.payload.paths });
          } else {
            emitDaemonLine({ id: req.id, ok: true });
          }
        }
      });

      setImmediate(() => {
        emitDaemonLine({
          event: 'ready',
          version: 3,
          capabilities: ['snapshot', 'cua', 'ax-actions', 'screencapture', 'takeover-watch', 'daemon', 'vision-ocr', 'ax-handles', 'compound-ops'],
        });
      });
      return child;
    };

    const daemonClient = createHelperClient({
      platform: 'darwin',
      resolveHelperPath: async () => '/fake/durango-snapshot',
      execHelper: async ({ args }) => {
        execFallbackCount += 1;
        if (args[0] === 'version') {
          return {
            stdout: JSON.stringify({
              ok: true,
              version: 3,
              capabilities: ['snapshot', 'cua', 'ax-actions', 'screencapture', 'takeover-watch', 'daemon', 'vision-ocr', 'ax-handles', 'compound-ops'],
            }),
          };
        }
        return { stdout: JSON.stringify({ ok: true }) };
      },
      spawnDaemon: fakeSpawnDaemon,
    });

    await daemonClient.displays();
    await daemonClient.windows();
    const ocrRes = await daemonClient.ocr({ windowId: 1 });
    assert.equal(ocrRes.items[0].text, 'Settings');
    const menuRes = await daemonClient.menu({ pid: 100, path: ['File', 'Export…'] });
    assert.deepEqual(menuRes.path, ['File', 'Export…']);
    const fileRes = await daemonClient.selectFile({ paths: ['/tmp/demo.png'], pid: 100 });
    assert.deepEqual(fileRes.paths, ['/tmp/demo.png']);
    const batchRes = await daemonClient.inputBatch({ steps: [{ op: 'click', x: 10, y: 20 }, { op: 'paste', text: 'abc' }] });
    assert.equal(batchRes.completed, 2);

    // Only 1 daemon process spawned across all 6 RPCs + 1 initial version check!
    assert.equal(daemonSpawnCount, 1);
    assert.equal(execFallbackCount, 1);
    assert.equal(daemonClient.isDaemonRunning(), true);

    // Integrated daemon takeover watcher emits events with 0 extra processes
    let takeoverReason = null;
    const watcher = await daemonClient.startTakeoverWatcher({
      onTakeover: (reason) => {
        takeoverReason = reason;
      },
    });
    assert.equal(watcher.isRunning(), true);
    emitDaemonLine({ event: 'takeover', reason: 'escape', at: Date.now() });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(takeoverReason, 'escape');
    daemonClient.stopTakeoverWatcher();
    assert.equal(daemonSpawnCount, 1);
    daemonClient.dispose();
  }

  // --- Phase 3 & 4: Semantic SDK, Auto-Paste, Offscreen Scroll, Browser Bridge Hint, Batch, Spatial Grounding, Playbooks, Motor Cortex
  {
    const tmpDir = await fsPromises.mkdtemp(pathMod.join(osMod.tmpdir(), 'durango-cua-turbo-'));
    const pbPath = pathMod.join(tmpDir, 'computer-playbooks.json');
    const turboStore = createDesktopPlaybookStore({ filePath: pbPath });
    const turboLog = [];
    let currentTitle = 'Draft Form';
    let submitted = false;

    const turboDriver = {
      supported: true,
      platform: 'darwin',
      isDaemonRunning: () => false,
      displays: async () => ({
        ok: true,
        displays: [{ id: 1, main: true, scale: 2, bounds: { x: 0, y: 0, width: 1440, height: 900 } }],
      }),
      windows: async () => ({
        ok: true,
        activePid: 800,
        windows: [
          {
            windowId: 808,
            pid: 800,
            app: 'Google Chrome',
            bundleId: 'com.google.Chrome',
            title: currentTitle,
            layer: 0,
            onScreen: true,
            focused: true,
            displayId: 1,
            bounds: { x: 0, y: 0, width: 1200, height: 800 },
          },
        ],
      }),
      capture: async (params) => ({
        ok: true,
        path: params.out,
        data: Buffer.from('turbo-jpeg').toString('base64'),
        mimeType: 'image/jpeg',
        imageWidth: 1200,
        imageHeight: 800,
        logicalBounds: { x: 0, y: 0, width: 1200, height: 800 },
        scale: 1,
        windowId: 808,
      }),
      ax: async () => ({
        ok: true,
        app: 'Google Chrome',
        pid: 800,
        title: currentTitle,
        windowBounds: { x: 0, y: 0, width: 1200, height: 800 },
        truncated: false,
        nodes: [
          {
            depth: 1,
            role: 'AXTextField',
            title: 'Description',
            value: '',
            editable: true,
            frame: [100, 120, 400, 80],
            path: [0, 0],
            handleId: 101,
          },
          {
            depth: 1,
            role: 'AXButton',
            title: 'Submit',
            actions: ['AXPress'],
            // Offscreen initially so auto-scroll-into-view fires on physical click
            frame: [100, 1200, 120, 36],
            path: [0, 1],
            handleId: 102,
          },
          ...(submitted
            ? [{ depth: 1, role: 'AXStaticText', value: 'Submitted successfully', frame: [100, 260, 240, 24], path: [0, 2] }]
            : []),
        ],
      }),
      axAction: async (params) => {
        turboLog.push({ op: 'ax-action', params });
        if (params.action === 'AXPress' && params.expectedTitle === 'Submit') {
          submitted = true;
          currentTitle = 'Submitted Form';
        }
        return { ok: true, performed: params.action };
      },
      axSetValue: async (params) => {
        turboLog.push({ op: 'ax-set-value', params });
        // Force physical fallback so we verify auto-paste for long text!
        return { ok: false, error: 'unsupported', fallbackRecommended: true };
      },
      axScrollIntoView: async (params) => {
        turboLog.push({ op: 'ax-scroll-into-view', params });
        return { ok: true, scrolled: true, frame: [100, 500, 120, 36] };
      },
      ocr: async () => ({
        ok: true,
        items: [{ text: 'Visual Badge', confidence: 0.97, frame: [500, 300, 120, 28] }],
      }),
      menu: async (params) => {
        turboLog.push({ op: 'menu', params });
        return { ok: true, path: params.path };
      },
      selectFile: async (params) => {
        turboLog.push({ op: 'select-file', params });
        return { ok: true, paths: params.paths };
      },
      input: async (payload) => {
        turboLog.push({ op: 'input', payload });
        return { ok: true };
      },
      app: async (payload) => {
        turboLog.push({ op: 'app', payload });
        return { ok: true, pid: 800, app: 'Google Chrome' };
      },
      clipboardGet: async () => ({ ok: true, text: 'orig-clip', hasNonText: false }),
      clipboardSet: async (text) => {
        turboLog.push({ op: 'clipboard-set', text });
        return { ok: true, changeCount: 7 };
      },
      startTakeoverWatcher: async () => ({ expect: () => true, suppressEsc: () => true, stop: () => {}, isRunning: () => true }),
      stopTakeoverWatcher: () => {},
      dispose: () => {},
    };

    const turboMgr = createComputerManager({
      driver: turboDriver,
      hud: { show: async () => true, update: () => {}, hide: () => {}, dispose: () => {} },
      settings: { enabled: true },
      isChromeBridgeConnected: () => true,
      playbookStore: turboStore,
      cortexFetch: async () => {
        const body = JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  done: true,
                  summary: 'Form submitted via Motor Cortex',
                }),
              },
            },
          ],
        });
        return {
          ok: true,
          status: 200,
          text: async () => body,
          json: async () => JSON.parse(body),
        };
      },
    });
    setComputerManager(turboMgr);

    try {
      // 1. Browser Bridge tip appears in snapshot when Chrome Bridge is connected
      const snapToolRes = await runComputerTool(
        'computer_snapshot',
        { screenshot: false },
        { threadId: 'turbo-1', accessMode: 'full-access' }
      );
      assert.equal(snapToolRes.ok, true);
      assert.match(snapToolRes.text, /Durango Browser Bridge is connected/i);

      // 2. Semantic fill + auto-paste for long text + menu + selectFile + locate (AX + OCR)
      const longText = 'A'.repeat(64);
      const replTurbo = await runComputerTool(
        'computer_repl',
        {
          code: `
            const filled = await computer.fill([{ query: "Description", value: ${JSON.stringify(longText)} }]);
            const menuOut = await computer.menu(["File", "Save"]);
            const fileOut = await computer.selectFile(["/tmp/icon.png"]);
            const ocrLoc = await computer.locate("Visual Badge");
            return { filled, menuOut, fileOut, ocrLoc };
          `,
        },
        { threadId: 'turbo-1', accessMode: 'full-access' }
      );
      assert.equal(replTurbo.ok, true, replTurbo.text);
      const turboParsed = JSON.parse(replTurbo.text);
      assert.equal(turboParsed.filled.filled, 1);
      assert.equal(turboParsed.filled.results[0].method, 'paste', 'long text should auto-paste on physical fallback');
      assert.deepEqual(turboParsed.menuOut.path, ['File', 'Save']);
      assert.deepEqual(turboParsed.fileOut.paths, ['/tmp/icon.png']);
      assert.equal(turboParsed.ocrLoc.found, true);
      assert.equal(turboParsed.ocrLoc.source, 'ocr');

      // 3. computer_batch with guards, optional skip, semantic click, and expect assertion
      const batchToolRes = await runComputerTool(
        'computer_batch',
        {
          actions: [
            { action: 'click', query: 'NonexistentOptional', optional: true },
            { action: 'click', query: 'Submit', if_present: 'Submit', expect: { text: 'Submitted successfully', timeout_ms: 1000 } },
          ],
        },
        { threadId: 'turbo-1', accessMode: 'full-access' }
      );
      assert.equal(batchToolRes.ok, true, batchToolRes.text);
      assert.match(batchToolRes.text, /SKIPPED \(optional\)/);
      assert.equal(submitted, true);
      // Verify handleId was passed through to ax-action!
      const pressCall = turboLog.find((e) => e.op === 'ax-action' && e.params.action === 'AXPress');
      assert.equal(pressCall.params.handleId, 102);

      // 4. Spatial grounding suppresses vision call on sensitive windows
      const sensRes = await locateDesktopTarget({
        description: 'Unknown Button',
        snapshot: null,
        isSensitive: true,
        captureFrame: async () => {
          throw new Error('captureFrame must not be called when window is sensitive');
        },
      });
      assert.equal(sensRes.ok, false);
      assert.equal(sensRes.reason, 'sensitive_window_suppressed');

      // 5. Playbooks: secret rejection, ephemeral ref rejection, save, list, 0-LLM replay
      assert.ok(BUILTIN_DESKTOP_RECIPES.length >= 3);
      const secretCompile = compileDesktopTrajectoryToPlaybook({
        name: 'Bad Secret Flow',
        goal: 'Type password',
        app: 'Notes',
        steps: [{ action: 'type', query: 'Password', text: 'sk-proj-1234567890abcdefghij12345' }],
      });
      assert.equal(secretCompile.ok, false);

      const ephCompile = compileDesktopTrajectoryToPlaybook({
        name: 'Bad Ref Flow',
        goal: 'Click e5',
        app: 'Notes',
        steps: [{ action: 'click', ref: 'e5' }],
      });
      assert.equal(ephCompile.ok, false);

      const goodCompile = compileDesktopTrajectoryToPlaybook({
        name: 'Save File Via Menu',
        goal: 'Save current document via menu',
        app: 'Google Chrome',
        steps: [{ action: 'menu', menu_path: ['File', 'Save'] }],
      });
      assert.equal(goodCompile.ok, true);
      await turboStore.save(goodCompile.playbook);

      const pbList = await runComputerTool(
        'computer_playbook',
        { action: 'list' },
        { threadId: 'turbo-1', accessMode: 'full-access' }
      );
      assert.equal(pbList.ok, true);
      assert.match(pbList.text, /Save File Via Menu/);

      const notificationFlow = await turboStore.save({
        name: 'Enable email notifications', app: 'FakeMail',
        steps: [{ action: 'menu', menu_path: ['Settings', 'Enable email notifications'] }],
      });
      const actions = [];
      const runGoal = (goal, playbook) => runDesktopMotorCortex({
        goal, playbook, app: 'FakeMail', playbookStore: turboStore,
        executeStep: async (step) => { actions.push(step); return { ok: true }; },
        getSnapshot: async () => ({ text: 'Mock', refs: [], items: [] }),
        complete: async () => JSON.stringify({ done: true, summary: 'No changes' }),
      });
      for (const goal of ['Disable email notifications', 'View email notifications', notificationFlow.name]) {
        const result = await runGoal(goal);
        assert.equal(result.turns, 1, result.summary);
        assert.equal(result.replayUsed, false);
      }
      for (const id of ['Disable email notifications', notificationFlow.slug, notificationFlow.name, notificationFlow]) {
        assert.equal((await runGoal('Inspect email', id)).ok, false);
      }
      assert.equal(await turboStore.get(notificationFlow.id, { app: 'Mail', exactId: true }), null);
      assert.deepEqual(actions, []);

      // 6. computer_run hits Phase A 0-LLM playbook replay without calling any model!
      let modelCalled = false;
      const savedCortexConfig = getComputerMotorCortexConfig();
      configureComputerMotorCortex({
        readGatewayApiKey: async () => 'test-gateway-key',
      });
      try {
        const replayGoal = await runDesktopMotorCortex({
          goal: 'Save current document via menu',
          playbook: goodCompile.playbook.id,
          app: 'Google Chrome',
          playbookStore: turboStore,
          executeStep: async (step) => ({ ok: true, text: `ran ${step.action}` }),
          getSnapshot: async () => ({ text: 'Window #808', refs: [], items: [] }),
          getWindows: async () => [],
          fetchImpl: async () => {
            modelCalled = true;
            throw new Error('should not call LLM on 0-LLM playbook hit');
          },
        });
        assert.equal(replayGoal.ok, true);
        assert.equal(replayGoal.replayUsed, true);
        assert.equal(replayGoal.turns, 0);
        assert.equal(modelCalled, false);

        // 7. computer_run Phase B fast Motor Cortex loop (multi-turn step execution + done)
        let cortexTurn = 0;
        const multiTurnMgr = createComputerManager({
          driver: turboDriver,
          hud: { show: async () => true, update: () => {}, hide: () => {}, dispose: () => {} },
          settings: { enabled: true },
          playbookStore: turboStore,
          cortexFetch: async () => {
            cortexTurn += 1;
            const payload =
              cortexTurn === 1
                ? { steps: [{ action: 'menu', menu_path: ['File', 'Save'] }], note: 'Save via menu' }
                : { done: true, summary: 'Saved via multi-turn Motor Cortex' };
            const body = JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] });
            return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
          },
        });
        setComputerManager(multiTurnMgr);
        try {
          const cortexRes = await runComputerTool(
            'computer_run',
            { goal: 'Save current document', use_playbook: false },
            { threadId: 'turbo-mt', accessMode: 'full-access' }
          );
          assert.equal(cortexRes.ok, true, cortexRes.text);
          assert.equal(cortexTurn, 2);
          assert.match(cortexRes.text, /Saved via multi-turn Motor Cortex/);

          // Access-mode gating refuses computer_batch, computer_run, computer_playbook in workspace-write / read-only
          for (const gatedTool of ['computer_batch', 'computer_run', 'computer_playbook']) {
            const denied = await runComputerTool(gatedTool, { action: 'list', goal: 'x', actions: [{ action: 'snapshot' }] }, { threadId: 'turbo-mt', accessMode: 'workspace-write' });
            assert.equal(denied.ok, false);
            assert.match(denied.text, /requires Full access/i);
          }

          // computer_playbook get / run (built-in recipe) / delete
          const pbGet = await runComputerTool(
            'computer_playbook',
            { action: 'get', id: 'macos-open-system-settings-pane' },
            { threadId: 'turbo-mt', accessMode: 'full-access' }
          );
          assert.equal(pbGet.ok, true, pbGet.text);
          assert.match(pbGet.text, /app_action": "launch"/);

          for (const input of [{ query: goodCompile.playbook.name }, { id: 'Save current document' }]) {
            const refused = await runComputerTool('computer_playbook', { action: 'run', ...input },
              { threadId: 'turbo-mt', accessMode: 'full-access' });
            assert.equal(refused.ok, false, refused.text);
          }
          const pbRun = await runComputerTool(
            'computer_playbook',
            { action: 'run', id: goodCompile.playbook.id },
            { threadId: 'turbo-mt', accessMode: 'full-access' }
          );
          assert.equal(pbRun.ok, true, pbRun.text);

          const pbDel = await runComputerTool(
            'computer_playbook',
            { action: 'delete', id: goodCompile.playbook.id },
            { threadId: 'turbo-mt', accessMode: 'full-access' }
          );
          assert.equal(pbDel.ok, true, pbDel.text);
        } finally {
          multiTurnMgr.dispose();
          setComputerManager(turboMgr);
        }

        // 8. Pure speculative, OCR merge, diff ref stability, secret & ReDoS regression checks (Review Cycle 1)
        assert.equal(isDesktopStepReadOnly('snapshot'), true);
        assert.equal(isDesktopStepReadOnly('ocr'), true);
        assert.equal(isDesktopStepReadOnly('click'), false);
        const batchReadOnlyFail = await runDesktopBatch({
          actions: [{ action: 'click', query: 'Submit' }],
          readOnly: true,
          executeStep: async () => ({ ok: true }),
        });
        assert.equal(batchReadOnlyFail.ok, false);
        assert.equal(batchReadOnlyFail.readOnlyBlocked, true);
        assert.equal(evaluateDesktopGuards({ guards: { if_text: 'foo|bar' } }, { text: 'hello bar' }).shouldRun, true);
        // Fail closed on null snapshot for negative guards
        assert.equal(evaluateDesktopGuards({ guards: { if_absent: 'Modal' } }, null).shouldRun, false);
        assert.equal(evaluateDesktopGuards({ guards: { if_not_text: 'Error' } }, null).shouldRun, false);

        // mergeOcrNodes must NOT drop OCR items inside untitled AX containers
        const ocrInsideUntitled = mergeOcrNodes(
          [{ depth: 0, role: 'AXWindow', title: '', frame: [0, 0, 1200, 800], path: [] }],
          [{ text: 'Canvas CTA', confidence: 0.95, frame: [200, 300, 100, 30] }]
        );
        assert.equal(ocrInsideUntitled.length, 2, 'untitled container must not suppress OCR items');
        assert.equal(ocrInsideUntitled[1].title, 'Canvas CTA');

        // buildAxSnapshot carryForwardFrom keeps unchanged ref IDs active across diff snapshots
        const cfStore = createAxRefStore();
        const cfNodes1 = [
          { depth: 1, role: 'AXButton', title: 'Keep Me', actions: ['AXPress'], frame: [10, 10, 80, 30], path: [0] },
        ];
        const cfSnap1 = buildAxSnapshot({ app: 'Notes', pid: 1, windowId: 9, windowBounds: [0, 0, 400, 300], nodes: cfNodes1, refStore: cfStore });
        const keepRef = cfSnap1.refs[0].ref;
        const cfSnap2 = buildAxSnapshot({
          app: 'Notes',
          pid: 1,
          windowId: 9,
          windowBounds: [0, 0, 400, 300],
          nodes: [
            ...cfNodes1,
            { depth: 1, role: 'AXButton', title: 'Added', actions: ['AXPress'], frame: [100, 10, 80, 30], path: [1] },
          ],
          refStore: cfStore,
          carryForwardFrom: cfSnap1,
        });
        assert.equal(cfStore.resolve(keepRef).label, 'Keep Me', 'unchanged ref must stay valid after diff carry-forward');
        assert.equal(cfSnap2.refs.find((r) => r.label === 'Keep Me').ref, keepRef);

        // ReDoS guard rejects nested-quantifier patterns without hanging
        assert.equal(findNodes(cfSnap2, { title: { __regex: true, source: '(a+)+$', flags: '' } }).length, 0);

        // Extended secret detection catches camelCase keys and password-field roles
        const camelSecretKey = ['api', 'Key'].join('');
        assert.equal(detectDesktopSecretMaterial({ [camelSecretKey]: 'sample-fixture-value' }).secret, true);
        assert.equal(detectDesktopSecretMaterial({ action: 'type', role: 'password-field', text: 'sample-pw' }).secret, true);
        assert.equal(detectDesktopSecretMaterial({ [camelSecretKey]: '{{my_param}}' }).secret, false);

        // substituteDesktopParams ignores Object.prototype keys
        assert.throws(
          () => substituteDesktopParams([{ action: 'type', text: '{{toString}}' }], {}),
          /Missing required.*toString/i
        );

        // Daemon HELPER_TIMEOUT must NOT fall back and re-execute mutating commands
        let cliMutatingCalls = 0;
        const timeoutDaemonClient = createHelperClient({
          platform: 'darwin',
          resolveHelperPath: async () => '/fake/durango-snapshot',
          execHelper: async ({ args }) => {
            if (args[0] === 'version') {
              return { stdout: JSON.stringify({ ok: true, version: 3, capabilities: ['cua', 'daemon'] }) };
            }
            cliMutatingCalls += 1;
            return { stdout: JSON.stringify({ ok: true }) };
          },
          spawnDaemon: () => {
            const stdin = new PassThrough();
            const stdout = new PassThrough();
            const child = Object.assign(new EventEmitter(), {
              stdin,
              stdout,
              stderr: new PassThrough(),
              exitCode: null,
              kill() {
                this.exitCode = 0;
                this.emit('exit', 0, null);
              },
            });
            setImmediate(() => {
              stdout.write(`${JSON.stringify({ event: 'ready', version: 3, capabilities: ['cua', 'daemon'] })}\n`);
            });
            return child;
          },
        });
        await assert.rejects(
          () => timeoutDaemonClient.input({ op: 'click', x: 10, y: 10 }, { timeoutMs: 80 }),
          /timed out/i
        );
        assert.equal(cliMutatingCalls, 0, 'mutating daemon timeout must never double-execute via CLI fallback');
        timeoutDaemonClient.dispose();
      } finally {
        configureComputerMotorCortex(savedCortexConfig);
      }
    } finally {
      turboMgr.dispose();
      setComputerManager(null);
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  }
}

// =============================================================================
// 12. Review Cycle 2 regressions
// =============================================================================
{
  // 1. waitFor matches unreferenced AXStaticText (e.g. "Submitted successfully")
  // 2. computer_batch scroll with app / window_id succeeds without target error
  // 3. locate with explicit app or windowId different from lastWindow does NOT leak Stage 1 cached snapshot
  // 4. CLI-mode popup ref (popup: true, handleId: null) falls back cleanly to CGEvent without STALE_REF
  {
    const c2Log = [];
    let staticTextVisible = false;
    let locateSnapshotsSeen = [];

    const c2Driver = {
      supported: true,
      platform: 'darwin',
      isDaemonRunning: () => false,
      displays: async () => ({
        ok: true,
        displays: [{ id: 1, main: true, scale: 2, bounds: { x: 0, y: 0, width: 1440, height: 900 } }],
      }),
      windows: async ({ app } = {}) => {
        const all = [
          {
            windowId: 808,
            pid: 800,
            app: 'Google Chrome',
            bundleId: 'com.google.Chrome',
            title: 'Checkout',
            layer: 0,
            alpha: 1,
            onScreen: true,
            focused: true,
            displayId: 1,
            bounds: { x: 0, y: 0, width: 1200, height: 800 },
          },
          {
            windowId: 909,
            pid: 900,
            app: 'Notes',
            bundleId: 'com.apple.Notes',
            title: 'Scratchpad',
            layer: 0,
            alpha: 1,
            onScreen: true,
            focused: false,
            displayId: 1,
            bounds: { x: 100, y: 100, width: 600, height: 500 },
          },
        ];
        const filtered = app
          ? all.filter(
              (w) =>
                w.app.toLowerCase().includes(app.toLowerCase()) ||
                w.bundleId.toLowerCase().includes(app.toLowerCase())
            )
          : all;
        return { ok: true, activePid: 800, windows: filtered };
      },
      capture: async (params) => ({
        ok: true,
        path: params.out,
        data: Buffer.from('c2-jpeg').toString('base64'),
        mimeType: 'image/jpeg',
        imageWidth: 1200,
        imageHeight: 800,
        logicalBounds: { x: 0, y: 0, width: 1200, height: 800 },
        scale: 1,
        windowId: params.windowId ?? 808,
      }),
      ax: async (params) => {
        if (params.windowId === 909) {
          return {
            ok: true,
            app: 'Notes',
            pid: 900,
            title: 'Scratchpad',
            windowBounds: { x: 100, y: 100, width: 600, height: 500 },
            truncated: false,
            nodes: [
              {
                depth: 1,
                role: 'AXButton',
                title: 'New Note',
                actions: ['AXPress'],
                frame: [120, 120, 90, 30],
                path: [0, 0],
              },
            ],
          };
        }
        return {
          ok: true,
          app: 'Google Chrome',
          pid: 800,
          title: 'Checkout',
          windowBounds: { x: 0, y: 0, width: 1200, height: 800 },
          truncated: false,
          nodes: [
            {
              depth: 1,
              role: 'AXButton',
              title: 'Submit Order',
              actions: ['AXPress'],
              frame: [500, 600, 140, 36],
              path: [0, 0],
            },
            // CLI-mode popup item: popup=true, handleId=null (no daemon handle!)
            {
              depth: 1,
              role: 'AXMenuItem',
              title: 'Express Shipping',
              actions: ['AXPress'],
              popup: true,
              handleId: null,
              frame: [520, 650, 160, 28],
              path: [0, 1],
            },
            ...(staticTextVisible
              ? [
                  {
                    depth: 1,
                    role: 'AXStaticText',
                    value: 'Submitted successfully',
                    frame: [100, 200, 260, 24],
                    path: [0, 2],
                  },
                ]
              : []),
          ],
        };
      },
      axAction: async (params) => {
        c2Log.push({ op: 'ax-action', params });
        // Simulate CLI helper rejecting popup AX action without handleId as stale
        if (params.popup && !params.handleId) {
          return { ok: false, stale: true, error: 'popup element requires daemon handleId' };
        }
        return { ok: true, performed: params.action };
      },
      axSetValue: async (params) => {
        c2Log.push({ op: 'ax-set-value', params });
        return { ok: true };
      },
      ocr: async (params) => {
        c2Log.push({ op: 'ocr', params });
        return { ok: true, items: [] };
      },
      input: async (payload) => {
        c2Log.push({ op: 'input', payload });
        return { ok: true };
      },
      app: async (payload) => {
        c2Log.push({ op: 'app', payload });
        return { ok: true, pid: 800, app: payload.name || 'Google Chrome' };
      },
      clipboardGet: async () => ({ ok: true, text: '' }),
      clipboardSet: async () => ({ ok: true }),
      startTakeoverWatcher: async () => ({ expect: () => true, suppressEsc: () => true, stop: () => {}, isRunning: () => true }),
      stopTakeoverWatcher: () => {},
      dispose: () => {},
    };

    const c2Mgr = createComputerManager({
      driver: c2Driver,
      hud: { show: async () => true, update: () => {}, hide: () => {}, dispose: () => {} },
      settings: { enabled: true },
      locateTarget: async (opts) => {
        locateSnapshotsSeen.push(opts.snapshot);
        return locateDesktopTarget(opts);
      },
    });
    setComputerManager(c2Mgr);

    try {
      // Seed snapshot of window #808 (Google Chrome)
      const seedSnap = await runComputerTool(
        'computer_snapshot',
        { screenshot: false },
        { threadId: 'c2-thread', accessMode: 'full-access' }
      );
      assert.equal(seedSnap.ok, true, seedSnap.text);

      // (1) waitFor matches unreferenced AXStaticText ("Submitted successfully")
      setTimeout(() => {
        staticTextVisible = true;
      }, 40);
      const waitStaticRes = await runComputerTool(
        'computer_repl',
        {
          code: `
            const hit = await computer.waitFor("Submitted successfully", { timeoutMs: 1500, intervalMs: 50 });
            return { ref: hit.ref, role: hit.role, rawRole: hit.rawRole, label: hit.label, value: hit.value };
          `,
        },
        { threadId: 'c2-thread', accessMode: 'full-access' }
      );
      assert.equal(waitStaticRes.ok, true, waitStaticRes.text);
      const waitParsed = JSON.parse(waitStaticRes.text);
      assert.equal(waitParsed.ref, null);
      assert.equal(waitParsed.role, 'text');
      assert.equal(waitParsed.rawRole, 'AXStaticText');
      assert.equal(waitParsed.value, 'Submitted successfully');

      // (2) computer_batch scroll with app or window_id (and no semantic query) succeeds without target error
      const scrollBatchRes = await runComputerTool(
        'computer_batch',
        {
          actions: [
            { action: 'scroll', direction: 'down', app: 'Google Chrome' },
            { action: 'scroll', direction: 'down', window_id: 808 },
          ],
        },
        { threadId: 'c2-thread', accessMode: 'full-access' }
      );
      assert.equal(scrollBatchRes.ok, true, scrollBatchRes.text);
      const scrollInputs = c2Log.filter((e) => e.op === 'input' && e.payload.op === 'scroll');
      assert.equal(scrollInputs.length, 2, 'both scroll batch steps must execute without target error');

      // (3) locate with explicit app or windowId different from lastWindow (#808) does NOT leak cached snapshot
      locateSnapshotsSeen = [];
      const locateOtherApp = await runComputerTool(
        'computer_repl',
        {
          code: `
            const byApp = await computer.locate("Submit Order", { app: "Notes" });
            const byWin = await computer.locate("Submit Order", { windowId: 909 });
            const sameWin = await computer.locate("Submit Order", { windowId: 808 });
            return { byApp, byWin, sameWin };
          `,
        },
        { threadId: 'c2-thread', accessMode: 'full-access' }
      );
      assert.equal(locateOtherApp.ok, true, locateOtherApp.text);
      const locateParsed = JSON.parse(locateOtherApp.text);
      assert.equal(locateSnapshotsSeen[0], null, 'locate(app="Notes") must NOT pass Chrome snapshot to Stage 1');
      assert.equal(locateSnapshotsSeen[1], null, 'locate(windowId=909) must NOT pass Chrome snapshot to Stage 1');
      assert.equal(locateSnapshotsSeen[2]?.window?.windowId, 808, 'locate(windowId=808) passes matching Chrome snapshot');
      assert.equal(locateParsed.byApp.found, false, 'Submit Order from Chrome must not leak into Notes locate');
      assert.equal(locateParsed.byWin.found, false, 'Submit Order from Chrome must not leak into window 909 locate');
      assert.equal(locateParsed.sameWin.found, true, 'Submit Order matches when locating on same window 808');

      // (4) CLI-mode popup ref (popup: true, handleId: null) falls back cleanly to CGEvent click without STALE_REF
      c2Log.length = 0;
      const popupClickRes = await runComputerTool(
        'computer_repl',
        {
          code: `
            const snap = await computer.snapshot({ windowId: 808, screenshot: false });
            const item = snap.refs.find((r) => r.label === "Express Shipping");
            const res = await computer.click(item.ref);
            return { popup: item.popup, res };
          `,
        },
        { threadId: 'c2-thread', accessMode: 'full-access' }
      );
      assert.equal(popupClickRes.ok, true, popupClickRes.text);
      const popupParsed = JSON.parse(popupClickRes.text);
      assert.equal(popupParsed.popup, true);
      assert.equal(popupParsed.res.method, 'cgevent', 'CLI-mode popup without handleId must fall back to CGEvent');
      assert.equal(
        c2Log.filter((e) => e.op === 'ax-action').length,
        0,
        'CLI-mode popup without handleId must not call ax-action and trigger STALE_REF'
      );
    } finally {
      c2Mgr.dispose();
      setComputerManager(null);
    }
  }

  // (5) Playbook secret detection: focus-preserving press + clipboard_set + token-boundary key matching
  {
    assert.equal(
      detectDesktopSecretMaterial([
        { action: 'click', query: 'Password' },
        { action: 'press', key: 'Cmd+a' },
        { action: 'type', text: 'hunter2' },
      ]).secret,
      true,
      'click(Password) -> press(Cmd+a) -> type(literal) must be rejected'
    );
    assert.equal(
      detectDesktopSecretMaterial([
        { action: 'click', query: 'Password' },
        { action: 'clipboard_set', text: 'hunter2' },
      ]).secret,
      true,
      'click(Password) -> clipboard_set(literal) must be rejected'
    );
    assert.equal(
      detectDesktopSecretMaterial([
        { action: 'clipboard_set', text: 'hunter2' },
        { action: 'click', query: 'Password' },
        { action: 'press', key: 'Cmd+v' },
      ]).secret,
      true,
      'clipboard_set(literal) -> click(Password) -> press(Cmd+v) must be rejected'
    );
    // Benign keys must NOT trigger false positives
    assert.equal(
      detectDesktopSecretMaterial({
        author: 'Ada',
        shippingAddress: '123 Main',
        pinned: true,
        mapping: 'one-to-one',
        clipping: 'none',
      }).secret,
      false,
      'benign keys (author, shippingAddress, pinned, mapping, clipping) must be allowed'
    );
    // True sensitive camelCase / compound keys must still trigger
    for (const key of ['apiKey', 'userPassword', 'accessToken', 'mfaCode', 'pin', 'cardPin', 'authToken', 'clientSecret']) {
      assert.equal(
        detectDesktopSecretMaterial({ [key]: 'literal-value-123' }).secret,
        true,
        `sensitive key "${key}" must be rejected`
      );
    }
  }

  // (6) { action: 'app', args: { action: 'launch', name: 'Notes' } } compiles cleanly to { action: 'app', app_action: 'launch', name: 'Notes' }
  {
    const compiled = compileDesktopTrajectoryToPlaybook({
      name: 'Launch Notes',
      goal: 'Open Notes app',
      app: 'Notes',
      steps: [{ action: 'app', args: { action: 'launch', name: 'Notes' } }],
    });
    assert.equal(compiled.ok, true, compiled.detail);
    assert.deepEqual(compiled.playbook.steps[0], {
      action: 'app',
      app_action: 'launch',
      name: 'Notes',
    });
  }

  // (7) stopDaemon() (via dispose()) during ensureDaemon() startup never installs a killed daemon as daemonState
  {
    let spawnedChild = null;
    let killCalled = false;
    let emitReady = null;
    const raceClient = createHelperClient({
      platform: 'darwin',
      resolveHelperPath: async () => '/fake/durango-snapshot',
      execHelper: async ({ args }) => {
        if (args[0] === 'version') {
          return { stdout: JSON.stringify({ ok: true, version: 3, capabilities: ['cua', 'daemon'] }) };
        }
        throw new Error('unexpected CLI fallback');
      },
      spawnDaemon: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        spawnedChild = Object.assign(new EventEmitter(), {
          stdin,
          stdout,
          stderr: new PassThrough(),
          exitCode: null,
          kill() {
            killCalled = true;
            // Intentionally do NOT synchronously emit 'exit' so we hit the ready-vs-stop race window!
          },
        });
        emitReady = () => {
          stdout.write(`${JSON.stringify({ event: 'ready', version: 3, capabilities: ['cua', 'daemon'] })}\n`);
        };
        return spawnedChild;
      },
    });

    // Warm capability cache so displays() enters ensureDaemon() directly
    await raceClient.version();
    const pendingCall = raceClient.displays();
    // Wait a tick for spawnDaemon to run and await ready
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(spawnedChild, 'daemon child should have been spawned');
    // Stop daemon mid-startup, then emit 'ready' on stdout right after!
    raceClient.dispose();
    emitReady();
    await assert.rejects(() => pendingCall);
    assert.equal(killCalled, true, 'stopped-during-startup daemon must be killed');
    assert.equal(raceClient.isDaemonRunning(), false, 'killed daemon must NEVER be installed as daemonState');
  }

  // (8) Popup-preserving truncation in buildAxSnapshot (large window + active dialog/sheet at tail)
  {
    const manyMainNodes = Array.from({ length: 120 }, (_, i) => ({
      depth: 1,
      role: 'AXButton',
      title: `Background Chrome Dashboard Item Number ${i} With Extra Description Text`,
      actions: ['AXPress'],
      frame: [100, 100 + i * 24, 320, 22],
      path: [0, i],
    }));
    const popupSheetNodes = [
      {
        depth: 0,
        role: 'AXSheet',
        title: 'Open',
        popup: true,
        frame: [220, 140, 640, 420],
        path: [],
      },
      {
        depth: 1,
        role: 'AXTextField',
        title: 'Go to the folder:',
        editable: true,
        focused: true,
        popup: true,
        frame: [260, 220, 480, 28],
        path: [0],
      },
      {
        depth: 1,
        role: 'AXButton',
        title: 'Upload',
        actions: ['AXPress'],
        popup: true,
        frame: [740, 510, 90, 28],
        path: [1],
      },
    ];
    const snap = buildAxSnapshot({
      app: 'Google Chrome',
      pid: 901,
      windowId: 9010,
      title: 'Chrome Web Store Developer Dashboard',
      windowBounds: { x: 0, y: 0, width: 1200, height: 800 },
      nodes: [...manyMainNodes, ...popupSheetNodes],
      maxChars: 2_000,
    });
    assert.equal(snap.truncated, true);
    assert.match(snap.text, /Go to the folder:.*\[popup\]/, 'active popup field must survive maxChars truncation');
    assert.match(snap.text, /button "Upload".*\[popup\]/, 'active popup confirm button must survive maxChars truncation');
  }

  // (9) Punctuation key chord aliases in parseKeyChord
  {
    assert.deepEqual(parseKeyChord('Cmd+Plus'), { key: '+', modifiers: ['cmd'] });
    assert.deepEqual(parseKeyChord('Cmd++'), { key: '+', modifiers: ['cmd'] });
    assert.deepEqual(parseKeyChord('Cmd+Minus'), { key: '-', modifiers: ['cmd'] });
    assert.deepEqual(parseKeyChord('Cmd+Equal'), { key: '=', modifiers: ['cmd'] });
    assert.deepEqual(parseKeyChord('Cmd+Slash'), { key: '/', modifiers: ['cmd'] });
    assert.deepEqual(parseKeyChord('Cmd+BracketLeft'), { key: '[', modifiers: ['cmd'] });
  }

  // (10) select_file singular `path`, app/name forwarding, allowed-apps check, and error surfacing
  {
    const selectCalls = [];
    let shouldFailSelect = false;
    const sfDriver = {
      platform: 'darwin',
      supported: true,
      isDaemonRunning: () => true,
      displays: async () => ({
        ok: true,
        displays: [{ id: 1, main: true, scale: 2, bounds: { x: 0, y: 0, width: 1440, height: 900 } }],
      }),
      windows: async () => ({
        ok: true,
        activePid: 400,
        windows: [
          {
            windowId: 4001,
            pid: 400,
            app: 'Google Chrome',
            bundleId: 'com.google.Chrome',
            title: 'Chrome Web Store',
            layer: 0,
            onScreen: true,
            focused: true,
            displayId: 1,
            bounds: { x: 0, y: 0, width: 1200, height: 800 },
          },
          {
            windowId: 4002,
            pid: 401,
            app: 'Notes',
            bundleId: 'com.apple.Notes',
            title: 'Scratch',
            layer: 0,
            onScreen: true,
            focused: false,
            displayId: 1,
            bounds: { x: 100, y: 100, width: 600, height: 500 },
          },
        ],
      }),
      selectFile: async (params) => {
        selectCalls.push(params);
        if (shouldFailSelect) {
          throw new Error('select-file: Go to Folder did not accept path "/tmp/missing.png"');
        }
        return { ok: true, paths: params.paths, selected: params.paths[0], method: 'clipboard', verified: true };
      },
      startTakeoverWatcher: async () => ({ expect() {}, suppressEsc() {}, stop() {}, isRunning: () => true }),
      stopTakeoverWatcher: () => {},
      dispose: () => {},
    };
    const sfMgr = createComputerManager({
      driver: sfDriver,
      settings: { enabled: true, scopeMode: 'allowed-apps', allowedApps: ['Google Chrome'], showHud: false, pauseOnTakeover: false },
    });
    setComputerManager(sfMgr);
    try {
      const okRes = await runComputerTool(
        'computer_action',
        { action: 'select_file', path: '/tmp/store-icon.png', name: 'Google Chrome' },
        { threadId: 'sf-thread', accessMode: 'full-access' }
      );
      assert.equal(okRes.ok, true, okRes.text);
      assert.equal(selectCalls.length, 1);
      assert.deepEqual(selectCalls[0].paths, ['/tmp/store-icon.png']);
      assert.equal(selectCalls[0].name, 'Google Chrome');

      const deniedRes = await runComputerTool(
        'computer_action',
        { action: 'select_file', path: '/tmp/store-icon.png', name: 'Notes' },
        { threadId: 'sf-thread', accessMode: 'full-access' }
      );
      assert.equal(deniedRes.ok, false);
      assert.match(deniedRes.text, /Allowed apps only/i);
      assert.equal(selectCalls.length, 1, 'disallowed app must not reach driver.selectFile');

      shouldFailSelect = true;
      const errRes = await runComputerTool(
        'computer_action',
        { action: 'select_file', paths: ['/tmp/missing.png'], name: 'Google Chrome' },
        { threadId: 'sf-thread', accessMode: 'full-access' }
      );
      assert.equal(errRes.ok, false);
      assert.match(errRes.text, /Go to Folder did not accept path/);
    } finally {
      sfMgr.dispose();
      setComputerManager(null);
    }
  }

  // (11) Semantic targeting: app switch refresh, 1-shot STALE_REF recovery (semantic only), and closed-window fallback
  {
    let dialogOpen = true;
    let firstUploadAxStale = true;
    const axClicks = [];
    const semDriver = {
      platform: 'darwin',
      supported: true,
      isDaemonRunning: () => true,
      displays: async () => ({
        ok: true,
        displays: [{ id: 1, main: true, scale: 2, bounds: { x: 0, y: 0, width: 1440, height: 900 } }],
      }),
      windows: async () => ({
        ok: true,
        activePid: dialogOpen ? 501 : 500,
        windows: [
          ...(dialogOpen
            ? [
                {
                  windowId: 5010,
                  pid: 501,
                  app: 'Finder',
                  bundleId: 'com.apple.finder',
                  title: 'Picker',
                  layer: 0,
                  onScreen: true,
                  focused: true,
                  displayId: 1,
                  bounds: { x: 200, y: 150, width: 600, height: 400 },
                },
              ]
            : []),
          {
            windowId: 5001,
            pid: 500,
            app: 'Google Chrome',
            bundleId: 'com.google.Chrome',
            title: 'Store Listing',
            layer: 0,
            onScreen: true,
            focused: !dialogOpen,
            displayId: 1,
            bounds: { x: 0, y: 0, width: 1200, height: 800 },
          },
        ],
      }),
      ax: async ({ windowId }) => {
        if (windowId === 5010) {
          return {
            ok: true,
            pid: 501,
            app: 'Finder',
            title: 'Picker',
            windowBounds: { x: 200, y: 150, width: 600, height: 400 },
            nodes: [
              {
                depth: 1,
                role: 'AXButton',
                title: 'Save',
                actions: ['AXPress'],
                handleId: 10,
                frame: [680, 500, 80, 28],
                path: [0],
              },
            ],
          };
        }
        return {
          ok: true,
          pid: 500,
          app: 'Google Chrome',
          title: 'Store Listing',
          windowBounds: { x: 0, y: 0, width: 1200, height: 800 },
          nodes: [
            {
              depth: 1,
              role: 'AXButton',
              title: 'Save',
              actions: ['AXPress'],
              handleId: 20,
              frame: [1050, 720, 90, 28],
              path: [0],
            },
            {
              depth: 1,
              role: 'AXButton',
              title: 'Upload',
              actions: ['AXPress'],
              handleId: firstUploadAxStale ? 21 : 22,
              frame: [400, 300, 90, 28],
              path: [1],
            },
          ],
        };
      },
      axAction: async (params) => {
        axClicks.push({ pid: params.pid, windowId: params.windowId, handleId: params.handleId, title: params.expectedTitle });
        if (params.windowId === 5010 && !dialogOpen) {
          return { ok: false, stale: true, error: 'stale-element: window 5010 no longer exists' };
        }
        if (params.expectedTitle === 'Upload' && firstUploadAxStale) {
          firstUploadAxStale = false;
          return { ok: false, stale: true, error: 'stale-element: handle expired' };
        }
        return { ok: true, performed: params.action };
      },
      startTakeoverWatcher: async () => ({ expect() {}, suppressEsc() {}, stop() {}, isRunning: () => true }),
      stopTakeoverWatcher: () => {},
      dispose: () => {},
    };
    const semMgr = createComputerManager({
      driver: semDriver,
      settings: { enabled: true, scopeMode: 'all', showHud: false, pauseOnTakeover: false },
    });
    setComputerManager(semMgr);
    try {
      // Snapshot Finder (5010), then click { query: 'Save', app: 'Google Chrome' } -> must snapshot Chrome, NOT click Finder!
      const crossAppRes = await runComputerTool(
        'computer_repl',
        {
          code: `
            await computer.snapshot({ windowId: 5010, screenshot: false });
            return await computer.click({ query: 'Save', app: 'Google Chrome' });
          `,
        },
        { threadId: 'sem-thread', accessMode: 'full-access' }
      );
      assert.equal(crossAppRes.ok, true, crossAppRes.text);
      assert.equal(axClicks[0].windowId, 5001, 'semantic click with explicit app must not hit stale Finder snapshot');

      // Cached semantic click on Upload hits STALE_REF once -> auto-refreshes and succeeds on retry
      const staleRetryRes = await runComputerTool(
        'computer_repl',
        {
          code: `return await computer.click({ query: 'Upload' });`,
        },
        { threadId: 'sem-thread', accessMode: 'full-access' }
      );
      assert.equal(staleRetryRes.ok, true, staleRetryRes.text);
      const uploadClicks = axClicks.filter((c) => c.title === 'Upload');
      assert.equal(uploadClicks.length, 2, 'semantic stale target should auto-refresh and retry once');
      assert.equal(uploadClicks[0].handleId, 21);
      assert.equal(uploadClicks[1].handleId, 22);

      // Snapshot window 5010, then close 5010 -> subsequent batch / semantic click must fall back cleanly instead of throwing Window #5010 not found
      await runComputerTool(
        'computer_snapshot',
        { window_id: 5010, screenshot: false },
        { threadId: 'sem-thread', accessMode: 'full-access' }
      );
      dialogOpen = false;
      const afterCloseRes = await runComputerTool(
        'computer_batch',
        { actions: [{ action: 'click', query: 'Save' }] },
        { threadId: 'sem-thread', accessMode: 'full-access' }
      );
      assert.equal(afterCloseRes.ok, true, afterCloseRes.text);
      assert.equal(axClicks[axClicks.length - 1].windowId, 5001, 'closed lastWindow must fall back to active window');
    } finally {
      semMgr.dispose();
      setComputerManager(null);
    }
  }

  // (12) Desktop Motor Cortex: Turn 2+ retains full current window state alongside diff, and ping-pong failure escalates
  {
    const turnPrompts = [];
    let snapCall = 0;
    const makeSnap = (checked) => ({
      text: `Window #70 · Settings\n- checkbox "Dark Mode" [ref=e1]${checked ? ' [checked]' : ''}\n- button "Apply" [ref=e2]`,
      header: 'Window #70 · Settings',
      window: { windowId: 70, pid: 700, app: 'Settings', title: 'Settings' },
      refs: [
        { ref: 'e1', role: 'checkbox', label: 'Dark Mode', checked, offscreen: false },
        { ref: 'e2', role: 'button', label: 'Apply', offscreen: false },
      ],
      items: [
        { ref: 'e1', role: 'checkbox', label: 'Dark Mode', checked, line: `- checkbox "Dark Mode" [ref=e1]${checked ? ' [checked]' : ''}` },
        { ref: 'e2', role: 'button', label: 'Apply', line: '- button "Apply" [ref=e2]' },
      ],
      refCount: 2,
    });
    const mcRes = await runDesktopMotorCortex({
      goal: 'Enable Dark Mode and Apply',
      usePlaybook: false,
      maxTurns: 4,
      getSnapshot: async () => {
        snapCall += 1;
        return makeSnap(snapCall >= 2);
      },
      executeStep: async () => ({ ok: true, text: 'clicked' }),
      complete: async ({ messages }) => {
        const userMsg = messages[messages.length - 1]?.content || '';
        turnPrompts.push(userMsg);
        if (turnPrompts.length === 1) {
          return JSON.stringify({ steps: [{ action: 'click', query: 'Dark Mode' }] });
        }
        return JSON.stringify({ done: true, summary: 'Applied Dark Mode' });
      },
    });
    assert.equal(mcRes.ok, true, mcRes.summary);
    assert.equal(turnPrompts.length, 2);
    assert.match(
      turnPrompts[1],
      /button "Apply"/,
      'Turn 2 prompt must still show unchanged controls (Apply) alongside the diff'
    );
    assert.match(turnPrompts[1], /diff vs previous snapshot/, 'Turn 2 prompt should include compact diff context');

    // Ping-pong failing batches (A -> B -> A) must escalate immediately instead of burning all maxTurns
    let pingTurn = 0;
    const pingRes = await runDesktopMotorCortex({
      goal: 'Upload file to dialog',
      usePlaybook: false,
      maxTurns: 8,
      getSnapshot: async () => makeSnap(false),
      executeStep: async () => ({ ok: false, error: 'select-file: Go to Folder stuck' }),
      complete: async () => {
        pingTurn += 1;
        const pathArg = pingTurn % 2 === 1 ? '/tmp/a.png' : '/tmp/b.png';
        return JSON.stringify({ steps: [{ action: 'select_file', path: pathArg }] });
      },
    });
    assert.equal(pingRes.ok, false);
    assert.equal(pingRes.escalated, true);
    assert.equal(pingRes.escalationReason, 'blocked');
    assert.equal(pingRes.turns, 3, 'A -> B -> A repeated failing batch must stop on turn 3, not burn all 8 turns');

    // Leading-sleep failing ping-pong ([sleep, select_file(a)] -> [sleep, select_file(b)] -> [sleep, select_file(a)])
    // must STILL escalate even though step 1 (sleep) completed!
    let sleepPingTurn = 0;
    const sleepPingRes = await runDesktopMotorCortex({
      goal: 'Upload with leading sleep',
      usePlaybook: false,
      maxTurns: 8,
      getSnapshot: async () => makeSnap(false),
      executeStep: async (step) => {
        if (step.action === 'sleep') return { ok: true, text: 'slept' };
        return { ok: false, error: 'select-file: dialog stuck' };
      },
      complete: async () => {
        sleepPingTurn += 1;
        const p = sleepPingTurn % 2 === 1 ? '/tmp/a.png' : '/tmp/b.png';
        return JSON.stringify({
          steps: [
            { action: 'sleep', ms: 10 },
            { action: 'select_file', path: p },
          ],
        });
      },
    });
    assert.equal(sleepPingRes.ok, false);
    assert.equal(sleepPingRes.escalated, true);
    assert.equal(sleepPingRes.escalationReason, 'blocked');
    assert.equal(sleepPingRes.turns, 3, 'leading sleep must not defeat repeated-failure loop detection');

    // Intervening successful turn must reset failedBatchCounts so retrying the same action later does not false-escalate
    let recoveryTurn = 0;
    const recoveryRes = await runDesktopMotorCortex({
      goal: 'Retry Save after enabling checkbox',
      usePlaybook: false,
      maxTurns: 5,
      getSnapshot: async () => makeSnap(recoveryTurn >= 2),
      executeStep: async (step) => {
        if (step.action === 'click' && step.args?.query === 'Save' && recoveryTurn === 1) {
          return { ok: false, error: 'Save disabled before checkbox' };
        }
        if (step.action === 'click' && step.args?.query === 'Save' && recoveryTurn === 3) {
          return { ok: false, error: 'transient failure after checkbox' };
        }
        return { ok: true, text: 'ok' };
      },
      complete: async () => {
        recoveryTurn += 1;
        if (recoveryTurn === 1) return JSON.stringify({ steps: [{ action: 'click', query: 'Save' }] });
        if (recoveryTurn === 2) return JSON.stringify({ steps: [{ action: 'click', query: 'Dark Mode' }] });
        if (recoveryTurn === 3) return JSON.stringify({ steps: [{ action: 'click', query: 'Save' }] });
        return JSON.stringify({ done: true, summary: 'Recovered cleanly' });
      },
    });
    assert.equal(recoveryRes.ok, true, `expected recovery after intervening success, got: ${recoveryRes.summary}`);
    assert.equal(recoveryRes.turns, 4);

    // resilientGetSnapshot must NEVER drop explicit `app` targeting or swallow APP_SCOPE_DENIED
    const snapshotCalls = [];
    const scopeErrRes = await runDesktopMotorCortex({
      goal: 'Check Chrome window',
      app: 'Google Chrome',
      windowId: 999,
      usePlaybook: false,
      maxTurns: 2,
      getSnapshot: async (opts) => {
        snapshotCalls.push({ app: opts.app, windowId: opts.windowId });
        if (opts.windowId === 999) throw new Error('Window #999 not found.');
        // Return null or fail without dropping `app`
        throw new Error('No visible window found for app "Google Chrome".');
      },
      executeStep: async () => ({ ok: true }),
      complete: async () => JSON.stringify({ done: true, summary: 'done' }),
    });
    assert.equal(scopeErrRes.ok, true);
    assert.equal(snapshotCalls.length, 2, 'should only retry stale windowId -> same app, never drop explicit app');
    assert.equal(snapshotCalls[0].app, 'Google Chrome');
    assert.equal(snapshotCalls[1].app, 'Google Chrome');
    assert.equal(snapshotCalls[1].windowId, undefined);

    // Empty-AX (OCR-only) window must STILL trip the repeat-failure breaker instead of treating `!delta.isDiff` as progress
    let emptyTurn = 0;
    const makeEmptySnap = () => ({
      text: 'Window #80 · CanvasApp\n- (the window exposed no readable accessibility elements)',
      header: 'Window #80 · CanvasApp',
      window: { windowId: 80, pid: 800, app: 'CanvasApp', title: 'CanvasApp' },
      refs: [],
      items: [],
      refCount: 0,
    });
    const emptyLoopRes = await runDesktopMotorCortex({
      goal: 'Click canvas button',
      usePlaybook: false,
      maxTurns: 8,
      getSnapshot: async () => makeEmptySnap(),
      executeStep: async () => ({ ok: false, error: 'not found' }),
      complete: async () => {
        emptyTurn += 1;
        return JSON.stringify({ steps: [{ action: 'click', query: emptyTurn % 2 === 1 ? 'A' : 'B' }] });
      },
    });
    assert.equal(emptyLoopRes.ok, false);
    assert.equal(emptyLoopRes.escalated, true);
    assert.equal(emptyLoopRes.escalationReason, 'blocked');
    assert.equal(emptyLoopRes.turns, 3, 'empty-AX ping-pong failure must stop on turn 3');

    // TAKEOVER_PAUSED thrown during initial snapshot must return an escalated takeover result (not reject)
    const takeoverSnapRes = await runDesktopMotorCortex({
      goal: 'Observe window',
      usePlaybook: false,
      maxTurns: 2,
      getSnapshot: async () => {
        const err = new Error('Paused because you pressed Escape.');
        err.code = 'TAKEOVER_PAUSED';
        throw err;
      },
      executeStep: async () => ({ ok: true }),
      complete: async () => JSON.stringify({ done: true, summary: 'done' }),
    });
    assert.equal(takeoverSnapRes.ok, false);
    assert.equal(takeoverSnapRes.escalated, true);
    assert.equal(takeoverSnapRes.escalationReason, 'takeover');

    // Desktop Motor Cortex sends one stable run-scoped x-session-affinity across turns on gateway endpoints,
    // and omits it on direct env-openai endpoints.
    const seenGatewayAffinity = [];
    let gatewayTurn = 0;
    const affRes = await runDesktopMotorCortex({
      goal: 'Complete two-step desktop task',
      usePlaybook: false,
      maxTurns: 3,
      env: { AI_GATEWAY_API_KEY: 'vck_test_key' },
      sources: { isDurangoSignedIn: async () => false, getDurangoCredentials: null, readGatewayApiKey: async () => null },
      getSnapshot: async () => ({ window: { windowId: 1, app: 'Notes' }, text: 'button "Next" [ref=d1]', refs: [] }),
      executeStep: async () => ({ ok: true }),
      fetchImpl: async (_url, init) => {
        seenGatewayAffinity.push(init.headers['x-session-affinity']);
        gatewayTurn += 1;
        const payload = gatewayTurn === 1
          ? { steps: [{ action: 'sleep', ms: 1 }] }
          : { done: true, summary: 'finished' };
        return Response.json({ choices: [{ message: { content: JSON.stringify(payload) } }] });
      },
    });
    assert.equal(affRes.ok, true);
    assert.equal(seenGatewayAffinity.length, 2);
    assert.match(seenGatewayAffinity[0], /^cortex-desktop-/);
    assert.equal(seenGatewayAffinity[0], seenGatewayAffinity[1]);

    let directOpenAiHeaders = null;
    const directRes = await runDesktopMotorCortex({
      goal: 'Direct OpenAI affinity omission check',
      usePlaybook: false,
      maxTurns: 1,
      env: { OPENAI_API_KEY: 'sk-direct-test' },
      sources: { isDurangoSignedIn: async () => false, getDurangoCredentials: null, readGatewayApiKey: async () => null },
      getSnapshot: async () => ({ window: { windowId: 1, app: 'Notes' }, text: 'Notes ready', refs: [] }),
      executeStep: async () => ({ ok: true }),
      fetchImpl: async (_url, init) => {
        directOpenAiHeaders = init.headers;
        return Response.json({ choices: [{ message: { content: JSON.stringify({ done: true, summary: 'ok' }) } }] });
      },
    });
    assert.equal(directRes.ok, true);
    assert.equal(directOpenAiHeaders['x-session-affinity'], undefined);
  }

  // (13) computer.type 1-shot semantic STALE_REF retry vs explicit ref STALE_REF,
  //      captureMeta bounds-drift invalidation, and selectFile conflicting name+bundleId
  {
    let firstTypeStale = true;
    let winBounds = { x: 0, y: 0, width: 1000, height: 700 };
    const setValueCalls = [];
    const clickCoords = [];
    const t13Driver = {
      platform: 'darwin',
      supported: true,
      isDaemonRunning: () => true,
      displays: async () => ({
        ok: true,
        displays: [{ id: 1, main: true, scale: 2, bounds: { x: 0, y: 0, width: 1440, height: 900 } }],
      }),
      windows: async () => ({
        ok: true,
        activePid: 600,
        windows: [
          {
            windowId: 6001,
            pid: 600,
            app: 'Google Chrome',
            bundleId: 'com.google.Chrome',
            title: 'Form',
            layer: 0,
            onScreen: true,
            focused: true,
            displayId: 1,
            bounds: { ...winBounds },
          },
          {
            windowId: 6002,
            pid: 601,
            app: 'Notes',
            bundleId: 'com.apple.Notes',
            title: 'Note',
            layer: 0,
            onScreen: true,
            focused: false,
            displayId: 1,
            bounds: { x: 50, y: 50, width: 500, height: 400 },
          },
        ],
      }),
      capture: async () => ({
        ok: true,
        mimeType: 'image/jpeg',
        data: Buffer.from('fake-img').toString('base64'),
        imageWidth: 500,
        imageHeight: 350,
        logicalBounds: { ...winBounds },
        scale: 2,
        windowId: 6001,
      }),
      ax: async () => ({
        ok: true,
        pid: 600,
        app: 'Google Chrome',
        title: 'Form',
        windowBounds: { ...winBounds },
        nodes: [
          {
            depth: 1,
            role: 'AXTextField',
            title: 'Summary',
            editable: true,
            handleId: firstTypeStale ? 70 : 71,
            frame: [100, 100, 300, 30],
            path: [0],
          },
        ],
      }),
      axSetValue: async (params) => {
        setValueCalls.push(params.handleId);
        if (firstTypeStale) {
          firstTypeStale = false;
          return { ok: false, stale: true, error: 'stale-element: handle 70 expired' };
        }
        return { ok: true };
      },
      input: async (params) => {
        if (params.op === 'click') clickCoords.push({ x: params.x, y: params.y });
        return { ok: true };
      },
      selectFile: async () => ({ ok: true, verified: true }),
      startTakeoverWatcher: async () => ({ expect() {}, suppressEsc() {}, stop() {}, isRunning: () => true }),
      stopTakeoverWatcher: () => {},
      dispose: () => {},
    };
    const t13Mgr = createComputerManager({
      driver: t13Driver,
      settings: {
        enabled: true,
        scopeMode: 'allowed-apps',
        allowedApps: ['Google Chrome', 'Notes', 'com.apple.Notes'],
        showHud: false,
        pauseOnTakeover: false,
      },
    });
    setComputerManager(t13Mgr);
    try {
      // Semantic type hits stale once -> auto-refreshes and succeeds
      const semType = await runComputerTool(
        'computer_repl',
        {
          code: `
            await computer.snapshot({ windowId: 6001, screenshot: true });
            return await computer.type('hello world', { query: 'Summary' });
          `,
        },
        { threadId: 't13-thread', accessMode: 'full-access' }
      );
      assert.equal(semType.ok, true, semType.text);
      assert.deepEqual(setValueCalls, [70, 71]);

      // Explicit ref hitting stale MUST still fail with STALE_REF (no silent retry!)
      firstTypeStale = true;
      const explicitStale = await runComputerTool(
        'computer_repl',
        {
          code: `
            const snap = await computer.snapshot({ windowId: 6001, screenshot: false });
            const field = snap.refs.find((r) => r.label === 'Summary');
            return await computer.type('again', { ref: field.ref });
          `,
        },
        { threadId: 't13-thread', accessMode: 'full-access' }
      );
      assert.equal(explicitStale.ok, false, 'explicit ref must not auto-retry on STALE_REF');
      assert.match(explicitStale.text, /Stale element/i);

      // Moving/resizing window invalidates old captureMeta so subsequent coordinate clicks don't scale with stale image meta
      await runComputerTool(
        'computer_snapshot',
        { window_id: 6001, screenshot: true },
        { threadId: 't13-drift', accessMode: 'full-access' }
      );
      winBounds = { x: 200, y: 150, width: 1000, height: 700 };
      await runComputerTool(
        'computer_snapshot',
        { window_id: 6001, screenshot: false },
        { threadId: 't13-drift', accessMode: 'full-access' }
      );
      const clickAfterDrift = await runComputerTool(
        'computer_action',
        { action: 'click', x: 300, y: 250 },
        { threadId: 't13-drift', accessMode: 'full-access' }
      );
      assert.equal(clickAfterDrift.ok, true, clickAfterDrift.text);
      // Since captureMeta was invalidated by bounds drift, (300, 250) stays logical (300, 250) instead of being scaled 2x to (600, 500)
      assert.deepEqual(clickCoords[clickCoords.length - 1], { x: 300, y: 250 });

      // selectFile with conflicting name + bundleId in allowed-apps mode must be rejected
      const conflictRes = await runComputerTool(
        'computer_action',
        { action: 'select_file', path: '/tmp/a.png', name: 'Google Chrome', bundle_id: 'com.apple.Notes' },
        { threadId: 't13-thread', accessMode: 'full-access' }
      );
      assert.equal(conflictRes.ok, false);
      assert.match(conflictRes.text, /Ambiguous computer\.selectFile target/i);
    } finally {
      t13Mgr.dispose();
      setComputerManager(null);
    }
  }
}

console.log('computer-use tests passed');
