// Lifetime of signed-in Chrome tabs: when the debugger lets go, which tab makes
// room at the limit, navigation waits, and what the extension allows and
// captures on its side.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { NAV_LOAD_GRACE_MS } from '../src/main/browser/actions.js';
import { createChromeBridge } from '../src/main/browser/chrome-bridge.js';
import { classifyBodyCaptureEligibility } from '../src/main/browser/network-capture.js';
import { MAX_TABS_TOTAL, pickEvictableChromeTab } from '../src/main/browser/policy.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dcb-tabs-'));
const TOKEN = 'a'.repeat(64);

const connect = async (name, options, tabs = []) => {
  const socketPath = path.join(testRoot, name, 'b.sock');
  const bridge = createChromeBridge({ socketPath, authToken: TOKEN, ...options });
  await bridge.start();
  const calls = [];
  let nextTabId = 1000;
  let onCdp = () => ({});
  const client = net.createConnection(socketPath);
  const send = (message) => client.write(`${JSON.stringify(message)}\n`);
  let buffer = '';
  client.on('data', (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const { id, method, params } = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      if (!method) continue;
      calls.push({ method, params });
      let result = {};
      if (method === 'open_tab') {
        result = { tab: { ...params, tabId: nextTabId++, url: 'about:blank', agentOwned: true, controller: 'agent' } };
      } else if (method === 'cdp_send') {
        result = onCdp(params) ?? {};
      }
      send({ id, ok: true, result });
    }
  });
  await new Promise((resolve) => client.once('connect', resolve));
  send({ event: 'auth', token: TOKEN });
  send({ event: 'hello', version: '1.2.6', profileId: 'p', tabs });
  for (let i = 0; i < 100 && !bridge.isConnected(); i += 1) await sleep(5);
  return {
    bridge,
    calls,
    send,
    handleCdp: (fn) => { onCdp = fn; },
    cdpEvent: (tab, method, params = {}) => send({ event: 'cdp_event', tabId: tab.chromeTabId, method, params }),
    close: async () => { client.destroy(); await bridge.close(); },
  };
};
const caller = (threadId) => ({ threadId, agentId: null, accessMode: 'full-access' });
const read = (bridge, tab, who) => bridge.runOnTab(tab, who, (t) => t.cdp.send('Accessibility.getFullAXTree'), { mutating: false });

const detachTiming = async () => {
  const personal = { tabId: 1, url: 'https://bank.example/', agentOwned: false, controller: 'user', sharedByUser: false };
  const { bridge, send, close } = await connect('detach', { idleDetachMs: 400, unsharedDetachMs: 120 }, [personal]);
  const mine = bridge.findTab('c1');
  const { tab } = await bridge.openTabForAgent(caller('a'), {});
  await read(bridge, mine, caller('a'));
  await read(bridge, tab, caller('a'));
  assert.equal(mine.cdp.isAttached(), true);

  // A page that keeps changing its title must not keep the debugger attached.
  const ticker = setInterval(() => send({
    event: 'tab_updated', tabId: tab.chromeTabId, changeInfo: { title: 'tick' },
    tab: { tabId: tab.chromeTabId, agentOwned: true, controller: 'agent', url: 'https://x.test/', title: 'tick' },
  }), 40);
  await sleep(250);
  assert.equal(mine.cdp.isAttached(), false, 'an unshared personal tab is let go soon after a read');
  assert.equal(tab.cdp.isAttached(), true, 'an agent tab keeps the longer idle period');
  await sleep(400);
  clearInterval(ticker);
  assert.equal(tab.cdp.isAttached(), false, 'page updates do not restart the idle countdown');

  // A read longer than the countdown is not cut off.
  await bridge.runOnTab(mine, caller('a'), async (t) => {
    await t.cdp.send('Accessibility.getFullAXTree');
    await sleep(300);
    assert.equal(t.cdp.isAttached(), true, 'still attached while the read runs');
  }, { mutating: false });
  await close();
};

const eviction = async () => {
  const { bridge, calls, close } = await connect('evict', { idleCloseMs: 60_000 });
  const tabs = [];
  for (let i = 0; i < MAX_TABS_TOTAL; i += 1) {
    tabs.push((await bridge.openTabForAgent(caller(`t${i}`), {})).tab);
  }
  const closed = () => calls.filter((c) => c.method === 'close_tab').map((c) => c.params.tabId);
  await assert.rejects(bridge.openTabForAgent(caller('new'), {}), /^Error: Chrome already has 20 agent tabs open/);

  for (const threadId of ['t3', 't5', 't7', 't9']) bridge.closeThreadTabs({ threadId, finished: true });
  await assert.rejects(bridge.openTabForAgent(caller('new'), {}), /already has 20/, 'recently used tabs stay: a login may be in progress');

  const age = (tab, ms) => { tab.finishedAt -= ms; tab.lastUsedAt = Date.now() - ms; };
  for (const i of [3, 5, 7]) age(tabs[i], 100_000 + i);
  tabs[7].controller = 'user';
  tabs[0].lastUsedAt = 0; // idle, but its thread is still running
  await bridge.openTabForAgent(caller('new'), {});
  assert.deepEqual(closed(), [tabs[5].chromeTabId], 'closes the longest-unused tab of a finished thread');

  // Using a tab again makes it current.
  bridge.touch(tabs[3], caller('t3'));
  await assert.rejects(bridge.openTabForAgent(caller('new2'), {}), /already has 20/);
  assert.equal(closed().length, 1);
  const old = { openedBy: 'agent', controller: 'agent', finishedAt: 1, lastUsedAt: 1 };
  assert.equal(pickEvictableChromeTab([{ ...old, active: true, id: 'front' }, { ...old, lastUsedAt: 5, id: 'back' }]).id, 'back');
  assert.equal(pickEvictableChromeTab([{ ...old, openedBy: 'user' }, { ...old, dialog: {} }, { ...old, agentBusy: 1 }]), null);
  await close();

  // Tabs left from before an app restart have no running thread.
  const left = { tabId: 7, url: 'https://x.test/', agentOwned: true, controller: 'agent', ownerKey: 'gone', threadId: 'gone' };
  const restarted = await connect('restart', {}, [left]);
  const tab = restarted.bridge.findTab('c1');
  assert.equal(tab.threadId, 'gone');
  assert.ok(tab.finishedAt > 0);
  await restarted.close();
};

const navigation = async () => {
  const { bridge, handleCdp, cdpEvent, close } = await connect('nav', {});
  const { tab } = await bridge.openTabForAgent(caller('a'), {});
  await tab.cdp.attach();
  const commit = (url) => cdpEvent(tab, 'Page.frameNavigated', { frame: { id: 'main', loaderId: url, url } });
  const go = async (url, afterCommit, opts) => {
    handleCdp(({ method }) => {
      if (method !== 'Page.navigate') return {};
      cdpEvent(tab, 'Page.domContentEventFired'); // the outgoing page's
      setTimeout(() => { commit(url); afterCommit(); }, 300);
      return { frameId: 'main', loaderId: url };
    });
    const start = Date.now();
    const result = await bridge.loadUrl(tab, url, opts);
    return { ...result, ms: Date.now() - start };
  };

  const quick = await go('https://a.test/', () => {
    cdpEvent(tab, 'Page.domContentEventFired');
    cdpEvent(tab, 'Page.loadEventFired');
  });
  assert.ok(quick.ms < 1_000);
  assert.doesNotMatch(quick.text, /still loading/);

  const slow = await go('https://b.test/', () => setTimeout(() => cdpEvent(tab, 'Page.domContentEventFired'), 200));
  assert.ok(slow.ms >= NAV_LOAD_GRACE_MS + 450, `counts from the new page's DOMContentLoaded, returned after ${slow.ms} ms`);
  assert.match(slow.text, /loaded https:\/\/b\.test\/.*still loading/);
  assert.equal(tab.loading, true);
  cdpEvent(tab, 'Page.loadEventFired');
  await sleep(30);
  assert.equal(tab.loading, false);

  const full = await go('https://c.test/', () => cdpEvent(tab, 'Page.domContentEventFired'), { waitUntil: 'load', timeoutMs: 2_600 });
  assert.match(full.text, /still loading after 3 s/, 'an explicit load wait is not cut short');
  await close();
};

const extension = async () => {
  const source = await fs.readFile(fileURLToPath(new URL('../extensions/chrome/background.js', import.meta.url)), 'utf8');
  const event = { addListener() {} };
  const chrome = {
    runtime: { id: 'x', getManifest: () => ({ version: '1' }), connectNative: () => { throw new Error('offline'); }, onMessage: event, onInstalled: event, onStartup: event },
    storage: { local: { get: async () => ({}), set: async () => {} } },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    alarms: { create: async () => {}, onAlarm: event },
    tabs: { query: async () => [], onRemoved: event, onUpdated: event, onCreated: event },
    debugger: { onEvent: event, onDetach: event },
  };
  const sandbox = vm.createContext({ chrome, URL, TextEncoder, crypto, console, setTimeout: () => 0, clearTimeout() {} });
  vm.runInContext(source, sandbox);

  for (const method of ['Input.dispatchMouseEvent', 'Runtime.evaluate', 'DOM.focus', 'DOM.scrollIntoViewIfNeeded', 'DOM.setAttributeValue',
    'Page.setDocumentContent', 'Storage.clearDataForOrigin', 'Network.setCookie', 'Network.getAllCookies', 'Some.futureMethod', '']) {
    assert.equal(sandbox.isMutatingCdpMethod(method), true, `${method || '(empty)'} needs a grant`);
  }
  for (const method of ['Accessibility.getFullAXTree', 'DOM.getDocument', 'Page.captureScreenshot', 'Network.enable', 'Target.setAutoAttach']) {
    assert.equal(sandbox.isMutatingCdpMethod(method), false, `${method} only reads`);
  }

  // Both copies of the capture rules agree.
  const json = 'application/json';
  for (const [url, mimeType, expected] of [
    ['https://api.test/v1/events', json, 'json'],
    ['https://api.test/v1/updates?page=2', 'application/vnd.api+json', 'json'],
    ['https://api.test/analytics/summary', json, 'json'],
    ['https://api.test/metrics/cpu', json, 'json'],
    ['https://us.posthog.com/api/insights', json, 'json'],
    ['https://us.posthog.com/capture/', json, 'analytics_or_beacon'],
    ['https://www.google-analytics.com/g/collect', json, 'analytics_or_beacon'],
    ['https://o1.ingest.sentry.io/api/42/envelope/', json, 'analytics_or_beacon'],
    ['https://api.test/v1/events', 'text/event-stream', 'streaming'],
    ['https://api.test/live/feed', 'text/plain', 'streaming'],
    ['https://api.test/collect', 'text/plain', 'analytics_or_beacon'],
    ['data:application/json,{}', json, 'streaming'],
  ]) {
    const input = { url, mimeType, type: 'Fetch', status: 200 };
    for (const [where, classify] of [['app', classifyBodyCaptureEligibility], ['extension', sandbox.classifyBodyCaptureEligibility]]) {
      const got = classify(input);
      assert.equal(got.kind ?? got.reason, expected, `${where}: ${mimeType} ${url}`);
    }
  }
};

try {
  await Promise.all([detachTiming(), eviction(), navigation(), extension()]);
  console.log('chrome bridge tabs: ok');
} finally {
  await fs.rm(testRoot, { recursive: true, force: true });
}
