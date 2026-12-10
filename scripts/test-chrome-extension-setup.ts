// Unit tests for the Durango Chrome Extension setup checklist view-model
// (Settings → Computer Use → Browser use).
//
//   bun scripts/test-chrome-extension-setup.ts
import assert from 'node:assert/strict';
import { deriveChromeExtensionSetupModel } from '../src/app/chromeExtensionSetup';

const baseStatus: OrionChromeExtensionStatus = {
  connected: false,
  nativeHostInstalled: false,
  nativeHostPaths: [],
  nativeHostError: null,
  extensionInstalled: false,
  extensionEnabled: null,
  extensionBrowsers: [],
  setupState: 'missing-host-and-extension',
  extensionId: 'eniemklcapmpgpcfhakjkaphfnbhamol',
  allowedExtensionIds: ['eniemklcapmpgpcfhakjkaphfnbhamol'],
  webStoreExtensionId: '',
  webStoreUrl: '',
  extensionDir: '/tmp/chrome-extension',
  extensionVersion: null,
  expectedExtensionVersion: '1.2.4',
  extensionOutdated: false,
  tabCount: 0,
  agentTabCount: 0,
  sharedTabCount: 0,
  socketPath: '/tmp/bridge.sock',
  detail: '',
};

// 1. Initial loading state (defaults to built-in Chrome Web Store URL)
{
  const vm = deriveChromeExtensionSetupModel(null);
  assert.equal(vm.chipLabel, 'Checking…');
  assert.equal(
    vm.webStoreUrl,
    'https://chromewebstore.google.com/detail/durango-code-browser-bridge/emiijlcnnmmhanekpodogmpomimlmhae'
  );
  assert.equal(vm.steps.length, 3);
  assert.ok(vm.steps.every((s) => s.state === 'checking'));
}

// 2. Both native host and extension missing (unpacked fallback when no Web Store URL)
{
  const vm = deriveChromeExtensionSetupModel(baseStatus);
  assert.equal(vm.chipLabel, 'Not set up · Host & extension missing');
  assert.equal(vm.chipClass, 'unauthenticated');
  assert.equal(vm.webStoreUrl, '');
  assert.equal(vm.steps[0].state, 'missing');
  assert.equal(vm.steps[1].state, 'missing');
  assert.equal(vm.steps[2].state, 'waiting');
  assert.match(vm.steps[1].summary, /Load unpacked/);
  assert.match(vm.guidance || '', /Install Native Host/);
}

// 3. Extension loaded first, native host missing (explains exact missing step!)
{
  const vm = deriveChromeExtensionSetupModel({
    ...baseStatus,
    nativeHostInstalled: false,
    nativeHostError: 'Permission denied',
    extensionInstalled: true,
    extensionEnabled: true,
    extensionBrowsers: ['Chromium'],
    setupState: 'missing-host',
  });
  assert.equal(vm.chipLabel, 'Not set up · Native host missing');
  assert.equal(vm.steps[0].state, 'missing');
  assert.match(vm.steps[0].summary, /Permission denied/);
  assert.equal(vm.steps[1].state, 'done');
  assert.match(vm.steps[1].summary, /Chromium/);
  assert.equal(vm.steps[2].state, 'waiting');
  assert.match(vm.guidance || '', /Native Messaging host is missing/);
}

// 4. Native host auto-installed, extension missing — with Chrome Web Store URL configured
{
  const storeUrl = 'https://chromewebstore.google.com/detail/durango-code-browser-bridge/bcdefghijklmnopabcdefghijklmnopa';
  const vm = deriveChromeExtensionSetupModel({
    ...baseStatus,
    nativeHostInstalled: true,
    extensionInstalled: false,
    webStoreExtensionId: 'bcdefghijklmnopabcdefghijklmnopa',
    webStoreUrl: storeUrl,
    setupState: 'missing-extension',
  });
  assert.equal(vm.chipLabel, 'Not set up · Extension missing');
  assert.equal(vm.webStoreUrl, storeUrl);
  assert.equal(vm.steps[0].state, 'done');
  assert.equal(vm.steps[1].state, 'missing');
  assert.match(vm.steps[1].summary, /Add from Chrome Web Store/);
  assert.match(vm.guidance || '', /Add from Chrome Web Store/);
}

// 5. Extension installed but disabled in browser
{
  const vm = deriveChromeExtensionSetupModel({
    ...baseStatus,
    nativeHostInstalled: true,
    extensionInstalled: true,
    extensionEnabled: false,
    extensionBrowsers: ['Google Chrome'],
    setupState: 'extension-disabled',
  });
  assert.equal(vm.chipLabel, 'Extension disabled in browser');
  assert.equal(vm.steps[0].state, 'done');
  assert.equal(vm.steps[1].state, 'warning');
  assert.match(vm.steps[1].summary, /disabled/);
  assert.match(vm.guidance || '', /disabled/);
}

// 6. Both host and enabled extension installed, waiting for browser connection
{
  const vm = deriveChromeExtensionSetupModel({
    ...baseStatus,
    nativeHostInstalled: true,
    extensionInstalled: true,
    extensionEnabled: true,
    extensionBrowsers: ['Chromium'],
    setupState: 'waiting-for-connection',
  });
  assert.equal(vm.chipLabel, 'Waiting for browser connection');
  assert.equal(vm.chipClass, '');
  assert.equal(vm.steps[0].state, 'done');
  assert.equal(vm.steps[1].state, 'done');
  assert.equal(vm.steps[2].state, 'waiting');
  assert.match(vm.guidance || '', /Reconnect/);
}

// 7. Fully connected & up-to-date
{
  const vm = deriveChromeExtensionSetupModel({
    ...baseStatus,
    connected: true,
    nativeHostInstalled: true,
    extensionInstalled: true,
    extensionEnabled: true,
    extensionBrowsers: ['Chromium'],
    extensionVersion: '1.2.4',
    expectedExtensionVersion: '1.2.4',
    tabCount: 3,
    setupState: 'connected',
  });
  assert.equal(vm.chipLabel, 'Connected · 3 tabs');
  assert.equal(vm.chipClass, 'authenticated');
  assert.ok(vm.steps.every((s) => s.state === 'done'));
  assert.equal(vm.guidance, null);
}

// 8. Connected but outdated version
{
  const vm = deriveChromeExtensionSetupModel({
    ...baseStatus,
    connected: true,
    nativeHostInstalled: true,
    extensionInstalled: true,
    extensionEnabled: true,
    extensionVersion: '1.2.3',
    expectedExtensionVersion: '1.2.4',
    extensionOutdated: true,
    tabCount: 1,
    setupState: 'connected',
  });
  assert.equal(vm.chipLabel, 'Connected · update available');
  assert.equal(vm.steps[1].state, 'warning');
  assert.match(vm.guidance || '', /1\.2\.4/);
}

console.log('test-chrome-extension-setup: all assertions passed');
