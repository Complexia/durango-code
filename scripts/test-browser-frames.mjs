// Embedded frames, workers and slow resources in a real Chromium page:
// - hidden cross-process frames and workers keep the fast snapshot path
// - visible frames (also inside a closed shadow root) are still read
// - a slow image does not hold back navigation or the next click
//
// Run: node scripts/run-electron-test.mjs scripts/test-browser-frames.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { app, BrowserWindow } from 'electron';

import { createBrowserManager } from '../src/main/browser/manager.js';
import { disposeBrowserReplAll, runBrowserTool, setBrowserManager } from '../src/main/browser-tools.js';

const SLOW_IMAGE_MS = 5_000;
const testRoot = path.join(os.tmpdir(), `orion-browser-frames-${process.pid}`);
app.setPath('userData', path.join(testRoot, 'userData'));
app.on('window-all-closed', (event) => event.preventDefault());

const rows = Array.from({ length: 1500 }, (_, i) => `<tr><td>Row ${i}</td><td><button>Edit ${i}</button></td></tr>`).join('');

const main = async () => {
  let server;
  let window;
  let manager;
  try {
    await fs.mkdir(testRoot, { recursive: true });
    await app.whenReady();
    // localhost and 127.0.0.1 are different sites, so frames get their own process.
    let frameUrl = '';
    const embeds = {
      none: () => '',
      hidden: () => `<iframe id="f" src="${frameUrl}" style="display:none"></iframe>`,
      pixel: () => `<iframe src="${frameUrl}" style="width:1px;height:1px;border:0"></iframe>`,
      worker: () => `<script>window.w = new Worker(URL.createObjectURL(new Blob(['onmessage=()=>{}'])))</script>`,
      visible: () => `<iframe src="${frameUrl}" width="300" height="80"></iframe>`,
      closed: () => `<div id="host"></div><script>
        const root = document.getElementById('host').attachShadow({ mode: 'closed' });
        root.innerHTML = '<iframe src="${frameUrl}" width="300" height="80"></iframe>';</script>`,
      slow: () => '<img src="/slow.png">',
    };
    server = http.createServer((request, response) => {
      const url = new URL(request.url, 'http://x');
      if (url.pathname === '/slow.png') {
        setTimeout(() => response.end(), SLOW_IMAGE_MS);
        return;
      }
      response.setHeader('content-type', 'text/html');
      if (url.pathname === '/frame') {
        response.end('<p>Frame words</p><button>Verify you are human</button>');
        return;
      }
      const embed = embeds[url.searchParams.get('f')] ?? embeds.none;
      response.end(`<!doctype html><title>Host</title>
        <button onclick="c.textContent = Number(c.textContent) + 1">Bump</button><p>Count <b id="c">0</b></p>
        ${embed()}<table>${url.searchParams.has('big') ? rows : ''}</table>`);
    });
    await new Promise((resolve) => server.listen(0, resolve));
    const { port } = server.address();
    const origin = `http://127.0.0.1:${port}`;
    frameUrl = `http://localhost:${port}/frame`;

    window = new BrowserWindow({ show: false, width: 1280, height: 800 });
    manager = createBrowserManager({ getWindow: () => window, emit: () => {} });
    setBrowserManager(manager, { screenshotsDirectory: path.join(testRoot, 'shots') });
    const caller = { threadId: 'frames', projectPath: testRoot, accessMode: 'full-access' };
    const run = async (name, args = {}) => {
      const out = await runBrowserTool(name, args, caller);
      assert.equal(out.ok, true, `${name}: ${out.text}`);
      return out.text;
    };

    const opened = await run('browser_open', { url: origin });
    const tab = manager.findTab(opened.match(/\bTab (t\d+)\b/)[1]);
    let fullTreeReads = 0;
    const { send } = tab.cdp;
    tab.cdp.send = (method, ...rest) => {
      if (method === 'Accessibility.getFullAXTree') fullTreeReads += 1;
      return send(method, ...rest);
    };
    const load = async (embed, { attached }) => {
      await run('browser_navigate', { url: `${origin}/?big=1&f=${embed}`, snapshot: false });
      for (let i = 0; attached && tab.oopifSessions.size === 0 && i < 40; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(tab.oopifSessions.size > 0, attached, `${embed}: child target attached`);
      fullTreeReads = 0;
    };

    const clickMs = {};
    for (const embed of ['none', 'hidden', 'pixel', 'worker']) {
      await load(embed, { attached: embed !== 'none' });
      const samples = [];
      for (let i = 1; i <= 5; i += 1) {
        const start = performance.now();
        await run('browser_click', { role: 'button', name: 'Bump' });
        samples.push(performance.now() - start);
      }
      assert.match(await run('browser_snapshot', { query: 'Edit 1400' }), /button "Edit 1400" \[ref=e\d+\]/);
      assert.match(await run('browser_snapshot', { mode: 'text', query: 'Count' }), /Count 5/);
      assert.equal(fullTreeReads, 0, `${embed}: stays on the fast snapshot path`);
      clickMs[embed] = Math.round(samples.sort((a, b) => a - b)[2]);
    }

    for (const embed of ['visible', 'closed']) {
      await load(embed, { attached: true });
      assert.match(await run('browser_snapshot', { query: 'Verify' }), /button "Verify you are human"/, `${embed}: outline`);
      assert.match(await run('browser_snapshot', { mode: 'text', query: 'Frame words' }), /Frame words/, `${embed}: text`);
    }

    // A hidden frame that opens later, like a chat or payment dialog.
    await load('hidden', { attached: true });
    assert.doesNotMatch(await run('browser_snapshot'), /Verify you are human/);
    await run('browser_evaluate', { expression: 'document.getElementById("f").style.display = "block"' });
    assert.match(await run('browser_snapshot', { query: 'Verify' }), /button "Verify you are human"/, 'opened frame is read');

    // The load event waits for the image; navigation and actions do not.
    const timed = async (name, args) => {
      const start = performance.now();
      const text = await run(name, args);
      return { text, ms: performance.now() - start };
    };
    const nav = await timed('browser_navigate', { url: `${origin}/?f=slow` });
    assert.ok(nav.ms < SLOW_IMAGE_MS - 1_000, `navigation returned after ${Math.round(nav.ms)} ms`);
    assert.match(nav.text, /still loading/);
    assert.match(nav.text, /button "Bump"/);
    const click = await timed('browser_click', { role: 'button', name: 'Bump' });
    assert.ok(click.ms < 1_000, `click on a loading page took ${Math.round(click.ms)} ms`);
    assert.match(click.text, /"?1"?/);
    const full = await timed('browser_navigate', { url: `${origin}/?f=slow&again`, wait_until: 'load' });
    assert.ok(full.ms >= SLOW_IMAGE_MS - 100, `wait_until load waited ${Math.round(full.ms)} ms`);
    assert.doesNotMatch(full.text, /still loading/);

    console.log(`click p50 on 1,500 rows: ${JSON.stringify(clickMs)} ms; slow page: navigate ${Math.round(nav.ms)} ms, click ${Math.round(click.ms)} ms`);
    console.log('browser frames: ok');
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await disposeBrowserReplAll();
    manager?.closeAll();
    server?.closeAllConnections();
    server?.close();
    window?.destroy();
    await fs.rm(testRoot, { recursive: true, force: true }).catch(() => {});
    app.exit(process.exitCode ?? 0);
  }
};

void main();
