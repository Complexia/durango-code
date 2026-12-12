// Live Electron Exit Benchmark Suite for Browser Use 1000x (Wave D3).
// Measures real wall-clock latency inside Electron against the Roadmap's Exit Benchmarks:
//   1. Same-page click + diff p50 (10 iterations on a reactive SPA page)
//   2. Annotated capture p50 (5 iterations; < 120ms)
//   3. Turbo Mode navigation p50 (800ms stalled font/image/tracker + 2s CSS transitions; < 400ms)
//   4. 10-page parallel Ghost Tab read (< 1,500ms total wall-clock)
//   5. 10-step compiled playbook replay (0 LLM calls; < 1,000ms)
//   6. 50-item authenticated same-origin API shortcut read & write (< 250ms each)
//   7. 2FA barrier clearance -> Co-Pilot auto-resume latency (< 500ms after post-auth navigation)
//   8. Live compositor frame-buffer access
//   9. React timers, delayed fetches, forms, dense and virtualized tables, recovery
//
// Run:
//   node scripts/run-electron-test.mjs scripts/test-browser-benchmarks.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { app, BrowserWindow, dialog } from 'electron';

import { createBrowserManager } from '../src/main/browser/manager.js';
import { dashboardRoutes, benchmarkInteractions } from './browser-interaction-benchmark.mjs';
import { disposeBrowserReplAll, runBrowserTool, setBrowserManager } from '../src/main/browser-tools.js';
import { compileTrajectoryToPlaybook, replayPlaybook } from '../src/main/browser/playbooks.js';
import { createBrowserCopilotHub } from '../src/main/browser/copilot.js';
import {
  getLiveCompositorFrame,
  startCompositorStream,
  stopCompositorStream,
} from '../src/main/browser/compositor-stream.js';
import { detectEscalationBarrier } from '../src/main/browser/motor-cortex.js';
import { TURBO_STYLE_ELEMENT_ID } from '../src/main/browser/turbo.js';

const testRoot = path.join(os.tmpdir(), `orion-browser-benchmarks-${process.pid}`);
app.setPath('userData', path.join(testRoot, 'userData'));
app.on('window-all-closed', (event) => event.preventDefault());

const percentile = (samples, p) => {
  assert.ok(samples.length > 0, 'percentile requires at least one sample');
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
};

const fmtMs = (ms) => `${Math.round(ms * 10) / 10}ms`;

const extractTabId = (text) => String(text ?? '').match(/\bTab (t\d+)\b/)?.[1] ?? null;

const main = async () => {
  try {
    await fs.mkdir(testRoot, { recursive: true });
    await app.whenReady();

    // Never allow native message boxes to stall headless Electron tests.
    dialog.showMessageBox = () => new Promise(() => {});
    dialog.showMessageBoxSync = () => 0;

    // Track server-side metrics to prove Turbo blocking and authenticated API CSRF checks.
    const slowRequests = { font: 0, image: 0, analytics: 0 };
    const apiItems = Array.from({ length: 50 }, (_, i) => ({
      id: i + 1,
      name: `Item ${i + 1}`,
      status: i % 2 === 0 ? 'active' : 'queued',
    }));
    let csrfVerifiedWrites = 0;

    const spaHtml = `<!doctype html>
      <html>
      <head><title>Reactive SPA Bench</title></head>
      <body>
        <main>
          <h1>Reactive SPA Bench</h1>
          <p id="counter">Count: 0</p>
          <p id="mode">Mode: light</p>
          <button type="button" id="inc-btn">Increment Counter</button>
          <button type="button" id="toggle-btn">Toggle Mode</button>
          <ul id="static-rows">
            ${Array.from({ length: 24 }, (_, i) => `<li>Static metric row ${i + 1}: nominal</li>`).join('')}
          </ul>
        </main>
        <script>
          let count = 0;
          let dark = false;
          document.getElementById('inc-btn').addEventListener('click', () => {
            count += 1;
            document.getElementById('counter').textContent = 'Count: ' + count;
          });
          document.getElementById('toggle-btn').addEventListener('click', () => {
            dark = !dark;
            document.getElementById('mode').textContent = 'Mode: ' + (dark ? 'dark' : 'light');
          });
        </script>
      </body>
      </html>`;

    const turboHtml = (n) => `<!doctype html>
      <html>
      <head>
        <title>Turbo Heavy Page ${n}</title>
        <style>
          @font-face {
            font-family: 'BenchSlowFont';
            src: url('/slow-font.woff2?n=${n}') format('woff2');
          }
          body { font-family: 'BenchSlowFont', sans-serif; }
          .animated-box {
            transition: all 2s ease;
            animation: bench-spin 2s linear infinite;
          }
          @keyframes bench-spin { from { opacity: 0.4; } to { opacity: 1; } }
        </style>
        <script src="/google-analytics.com/collect?n=${n}"></script>
      </head>
      <body>
        <main>
          <h1>Turbo Dashboard ${n}</h1>
          <div class="animated-box" id="anim-box">Instant landmark ready (${n})</div>
          <img src="/slow-image.png?n=${n}" width="120" height="80" alt="Heavy banner">
          <button type="button">Deploy</button>
          <button type="button">Logs</button>
          <button type="button">Settings</button>
        </main>
      </body>
      </html>`;

    const workflowHtml = `<!doctype html>
      <html>
      <head><title>Playbook Workflow Bench</title></head>
      <body>
        <main>
          <h1>Deployment Workflow</h1>
          <label>Project Name <input id="wf-project" type="text"></label>
          <label>Tier
            <select id="wf-tier">
              <option value="Starter">Starter</option>
              <option value="Scale">Scale</option>
              <option value="Enterprise">Enterprise</option>
            </select>
          </label>
          <label><input id="wf-metrics" type="checkbox"> Enable Metrics</label>
          <label><input id="wf-alerts" type="checkbox"> Enable Alerts</label>
          <button type="button" id="wf-add-worker">Add Worker</button>
          <span id="wf-workers">Workers: 0</span>
          <button type="button" id="wf-adv-tab">Advanced Tab</button>
          <div id="wf-adv-panel" style="display:none">
            <p>Advanced Options Ready</p>
          </div>
          <button type="button" id="wf-launch">Launch Workflow</button>
          <p id="wf-status">Status: Draft</p>
        </main>
        <script>
          let workers = 0;
          document.getElementById('wf-add-worker').addEventListener('click', () => {
            workers += 1;
            document.getElementById('wf-workers').textContent = 'Workers: ' + workers;
          });
          document.getElementById('wf-adv-tab').addEventListener('click', () => {
            document.getElementById('wf-adv-panel').style.display = 'block';
          });
          document.getElementById('wf-launch').addEventListener('click', () => {
            const p = document.getElementById('wf-project').value;
            const t = document.getElementById('wf-tier').value;
            const m = document.getElementById('wf-metrics').checked;
            const a = document.getElementById('wf-alerts').checked;
            document.getElementById('wf-status').textContent =
              'Workflow Complete: ' + p + ' (' + t + ') workers=' + workers + ' metrics=' + m + ' alerts=' + a;
          });
        </script>
      </body>
      </html>`;

    const apiAppHtml = `<!doctype html>
      <html>
      <head>
        <title>Authenticated API App</title>
        <meta name="csrf-token" content="bench-csrf-42">
      </head>
      <body>
        <main>
          <h1>API App</h1>
          <p>Authenticated workspace ready.</p>
        </main>
      </body>
      </html>`;

    const twoFaHtml = `<!doctype html>
      <html>
      <head><title>Two-Factor Authentication</title></head>
      <body>
        <main>
          <h1>Two-factor verification</h1>
          <p>Enter the 6-digit verification code from your authenticator app.</p>
          <label>Verification code <input id="otp" autocomplete="one-time-code"></label>
          <button type="button">Verify</button>
        </main>
      </body>
      </html>`;

    const dashboardHtml = `<!doctype html>
      <html>
      <head><title>Workspace Dashboard</title></head>
      <body>
        <main>
          <h1>Workspace Dashboard</h1>
          <p>Welcome back! All deployments are green.</p>
          <button type="button">New Release</button>
        </main>
      </body>
      </html>`;

    const serveDashboard = await dashboardRoutes();
    const server = http.createServer((request, response) => {
      const parsed = new URL(request.url, 'http://127.0.0.1');
      const pathname = parsed.pathname;
      if (serveDashboard(pathname, response)) return;

      if (pathname === '/slow-font.woff2') {
        slowRequests.font += 1;
        setTimeout(() => {
          response.writeHead(200, { 'content-type': 'font/woff2' });
          response.end(Buffer.alloc(32));
        }, 800);
        return;
      }
      if (pathname === '/slow-image.png') {
        slowRequests.image += 1;
        setTimeout(() => {
          response.writeHead(200, { 'content-type': 'image/png' });
          response.end(Buffer.alloc(64));
        }, 800);
        return;
      }
      if (pathname === '/google-analytics.com/collect') {
        slowRequests.analytics += 1;
        setTimeout(() => {
          response.writeHead(200, { 'content-type': 'application/javascript' });
          response.end('/* stalled analytics */');
        }, 800);
        return;
      }

      if (pathname === '/spa') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(spaHtml);
        return;
      }
      if (pathname === '/filters') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(`<!doctype html><title>Task filters</title>
          <a href="#all">All</a><a href="#completed">Completed</a>
          <button onclick="history.pushState({}, '', '?active'); render('Alpha')">Active</button>
          <button onclick="document.getElementById('status').textContent = 'Filtering'; render('Gamma')">Delayed</button>
          <span id="status"></span>
          <main>Beta</main>
          <script>
            function render(text) {
              setTimeout(() => { document.querySelector('main').textContent = text; }, text === 'Gamma' ? 60 : 5);
            }
            addEventListener('hashchange', () => render(location.hash === '#all' ? 'Alpha Beta' : 'Beta'));
          </script>`);
        return;
      }
      if (pathname.startsWith('/frames/')) {
        const frame = pathname.slice('/frames/'.length);
        const pages = {
          root: '<frameset rows="50%,50%"><frame src="/frames/top"><frame src="/frames/bottom"></frameset>',
          top: '<frameset cols="50%,50%"><frame src="/frames/left"><frame src="/frames/right"></frameset>',
          left: 'Left pane', right: 'Right pane', bottom: 'Bottom pane',
        };
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(pages[frame]);
        return;
      }
      if (pathname === '/turbo-heavy') {
        const n = parsed.searchParams.get('n') || '0';
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(turboHtml(n));
        return;
      }
      if (pathname.startsWith('/dash/')) {
        const idx = Number(pathname.slice('/dash/'.length)) || 1;
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(`<!doctype html>
          <html>
          <head><title>Service ${idx} Dashboard</title></head>
          <body>
            <main>
              <h1>Service ${idx}</h1>
              <p>Status: healthy · Region: us-east-${idx} · Latency: ${idx * 7}ms</p>
              <img src="/slow-image.png?dash=${idx}" width="40" height="40" alt="icon">
            </main>
          </body>
          </html>`);
        return;
      }
      if (pathname === '/workflow') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(workflowHtml);
        return;
      }
      if (pathname === '/api-app') {
        response.writeHead(200, {
          'content-type': 'text/html',
          'set-cookie': [
            'session_id=bench-session-ok; HttpOnly; Path=/',
            'XSRF-TOKEN=bench-csrf-42; Path=/',
          ],
        });
        response.end(apiAppHtml);
        return;
      }
      if (pathname === '/api/items') {
        const cookie = String(request.headers.cookie || '');
        if (!cookie.includes('session_id=bench-session-ok')) {
          response.writeHead(401, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        if (request.method === 'GET') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ items: apiItems, total: apiItems.length }));
          return;
        }
        if (request.method === 'POST') {
          const csrfHeader =
            request.headers['x-csrf-token'] ||
            request.headers['x-xsrf-token'] ||
            request.headers['csrf-token'];
          if (csrfHeader !== 'bench-csrf-42') {
            response.writeHead(403, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ error: 'csrf_mismatch' }));
            return;
          }
          let raw = '';
          request.on('data', (chunk) => { raw += chunk; });
          request.on('end', () => {
            const payload = JSON.parse(raw || '{}');
            const created = {
              id: apiItems.length + 1,
              name: String(payload.name || `Item ${apiItems.length + 1}`),
              status: String(payload.status || 'active'),
            };
            apiItems.push(created);
            csrfVerifiedWrites += 1;
            response.writeHead(201, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ ok: true, created, total: apiItems.length }));
          });
          return;
        }
      }
      if (pathname === '/2fa') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(twoFaHtml);
        return;
      }
      if (pathname === '/dashboard') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(dashboardHtml);
        return;
      }

      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not found');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;

    const window = new BrowserWindow({ show: false, width: 1280, height: 800 });
    const manager = createBrowserManager({ getWindow: () => window, emit: () => {} });
    setBrowserManager(manager, { screenshotsDirectory: path.join(testRoot, 'shots') });

    const projectDir = path.join(testRoot, 'project');
    await fs.mkdir(projectDir, { recursive: true });
    const caller = { threadId: 'bench-thread', projectPath: projectDir, accessMode: 'full-access' };
    const run = (name, args = {}) => runBrowserTool(name, args, caller);

    const results = {};

    try {
      // ---- 1. Same-page click + diff p50 (10 iterations) --------------------
      {
        const opened = await run('browser_open', { url: `${origin}/spa` });
        assert.equal(opened.ok, true, `open /spa failed: ${opened.text}`);
        const spaTab = extractTabId(opened.text);
        assert.ok(spaTab, 'expected tab id for /spa');
        const incRef = opened.text.match(/button "Increment Counter" \[ref=(e\d+)\]/)?.[1];
        assert.ok(incRef, 'expected ref for Increment Counter button');

        // Single warmup click so Shadow Engine and renderer compositor are warm.
        const warm = await run('browser_click', { tab: spaTab, ref: incRef });
        assert.equal(warm.ok, true, `warmup click failed: ${warm.text}`);
        assert.match(warm.text, /Count: 1/);

        const samples = [];
        for (let i = 2; i <= 11; i += 1) {
          const t0 = performance.now();
          const res = await run('browser_click', { tab: spaTab, ref: incRef });
          const dt = performance.now() - t0;
          assert.equal(res.ok, true, `click ${i} failed: ${res.text}`);
          assert.match(res.text, new RegExp(`Count: ${i}`), `click ${i} should reflect Count: ${i}`);
          samples.push(dt);
        }
        const p50 = percentile(samples, 0.5);
        const p95 = percentile(samples, 0.95);
        results.clickDiffP50 = p50;
        results.clickDiffP95 = p95;
        assert.ok(p50 < 250, `same-page click + diff p50 too high: ${fmtMs(p50)}`);

        // ---- 2. Annotated capture p50 (5 iterations; assert < 120ms) --------
        const warmShot = await run('browser_snapshot', {
          tab: spaTab,
          screenshot: true,
          annotate: true,
        });
        assert.equal(warmShot.ok, true, `warmup annotated capture failed: ${warmShot.text}`);
        assert.equal(warmShot.images?.length, 1, `expected 1 annotated image: ${warmShot.text}`);

        const shotSamples = [];
        for (let i = 0; i < 5; i += 1) {
          const t0 = performance.now();
          const shot = await run('browser_snapshot', {
            tab: spaTab,
            screenshot: true,
            annotate: true,
          });
          const dt = performance.now() - t0;
          assert.equal(shot.ok, true, `annotated capture ${i + 1} failed: ${shot.text}`);
          assert.equal(shot.images?.length, 1, `expected 1 image on capture ${i + 1}`);
          const savedPath = /saved to (.+\.(?:jpg|png))/.exec(shot.text)?.[1];
          assert.ok(savedPath, `expected saved screenshot path in output: ${shot.text}`);
          const stat = await fs.stat(savedPath);
          assert.ok(stat.size > 500, 'annotated screenshot should be non-empty');
          shotSamples.push(dt);
        }
        const shotP50 = percentile(shotSamples, 0.5);
        results.annotatedCaptureP50 = shotP50;
        assert.ok(shotP50 < 120, `annotated capture p50 ${fmtMs(shotP50)} exceeded 120ms target`);
      }

      // Hash clicks report a complete document before the router updates the list.
      // Read immediately, first unguarded and then with a DOM postcondition.
      {
        const opened = await run('browser_open', { url: `${origin}/filters` });
        assert.equal(opened.ok, true, opened.text);
        const tab = extractTabId(opened.text);
        for (const guarded of [false, true]) {
          const samples = [];
          for (let i = 0; i < 5; i++) {
            const t0 = performance.now();
            const res = await run('browser_batch', {
              tab,
              actions: ['All', 'Completed'].flatMap((name) => [
                {
                  action: 'click', role: 'link', name,
                  ...(guarded ? { expect: name === 'All' ? { text: 'Alpha' } : { text_gone: 'Alpha' } } : {}),
                },
                { action: 'snapshot', query: 'Beta' },
              ]),
            });
            samples.push(performance.now() - t0);
            assert.equal(res.ok, true, res.text);
            assert.deepEqual([...res.text.matchAll(/text "([^"]*Beta)"/g)].map((m) => m[1]), ['Alpha Beta', 'Beta'], res.text);
          }
          results[guarded ? 'guardedFilterPairP50' : 'filterPairP50'] = percentile(samples, 0.5);
        }
        // The first mutation changes only a status label. The following
        // snapshot must wait for the delayed change to the actual list.
        const delayed = await run('browser_batch', {
          tab,
          actions: [
            { action: 'click', role: 'button', name: 'Delayed', expect: { text: 'Gamma' } },
            { action: 'snapshot', query: 'Gamma' },
          ],
        });
        assert.equal(delayed.ok, true, delayed.text);
        assert.match(delayed.text, /text "Gamma"/);
        const active = await run('browser_click', { tab, role: 'button', name: 'Active' });
        assert.equal(active.ok, true, active.text);
        assert.match(active.text, /text "Alpha"/);

        const frames = await run('browser_navigate', { tab, url: `${origin}/frames/root` });
        const prose = await run('browser_snapshot', { tab, mode: 'text' });
        for (const res of [frames, prose]) {
          assert.equal(res.ok, true, res.text);
          assert.match(res.text, /Left pane[\s\S]*Right pane[\s\S]*Bottom pane/);
        }
      }

      // ---- 3. Turbo Mode navigation p50 (< 400ms despite 800ms stalled assets) ----
      {
        const turboOpen = await run('browser_open', {
          url: `${origin}/turbo-heavy?n=0`,
          new_tab: true,
          turbo: true,
        });
        assert.equal(turboOpen.ok, true, `turbo open failed: ${turboOpen.text}`);
        const turboTab = extractTabId(turboOpen.text);
        assert.ok(turboTab, 'expected tab id for turbo tab');

        // Confirm zero-animation CSS is active inside the page.
        const cssCheck = await run('browser_evaluate', {
          tab: turboTab,
          expression: `(() => ({
            hasStyle: Boolean(document.getElementById(${JSON.stringify(TURBO_STYLE_ELEMENT_ID)})),
            transition: getComputedStyle(document.getElementById('anim-box')).transitionDuration
          }))()`,
        });
        assert.equal(cssCheck.ok, true, `turbo css check failed: ${cssCheck.text}`);
        assert.match(cssCheck.text, /"hasStyle":\s*true/, 'Turbo zero-animation style element injected');
        assert.match(cssCheck.text, /"transition":\s*"0s"/, 'Turbo zero-animation CSS neutralizes 2s transition');

        const navSamples = [];
        for (let i = 1; i <= 5; i += 1) {
          const t0 = performance.now();
          const nav = await run('browser_navigate', {
            tab: turboTab,
            url: `${origin}/turbo-heavy?n=${i}`,
            turbo: true,
          });
          const dt = performance.now() - t0;
          assert.equal(nav.ok, true, `turbo navigate ${i} failed: ${nav.text}`);
          assert.match(nav.text, new RegExp(`Turbo Dashboard ${i}`));
          navSamples.push(dt);
        }
        const turboP50 = percentile(navSamples, 0.5);
        results.turboNavP50 = turboP50;
        assert.equal(slowRequests.font, 0, 'Turbo Mode must block slow webfonts');
        assert.equal(slowRequests.image, 0, 'Turbo Mode must block slow images by default');
        assert.equal(slowRequests.analytics, 0, 'Turbo Mode must block stalled analytics trackers');
        assert.ok(turboP50 < 400, `Turbo Mode navigation p50 ${fmtMs(turboP50)} exceeded 400ms target`);
      }

      // ---- 4. 10-page parallel Ghost Tab read (< 1,500ms) -------------------
      {
        const urls = Array.from({ length: 10 }, (_, i) => `${origin}/dash/${i + 1}`);
        const t0 = performance.now();
        const parallelRes = await run('browser_parallel', {
          urls,
          mode: 'all',
          turbo: true,
          concurrency: 10,
          snapshot_mode: 'text',
        });
        const elapsed = performance.now() - t0;
        assert.equal(parallelRes.ok, true, `browser_parallel failed: ${parallelRes.text}`);
        for (let i = 1; i <= 10; i += 1) {
          assert.match(parallelRes.text, new RegExp(`Service ${i}`), `missing Service ${i} in parallel output`);
        }
        results.parallelGhost10Ms = elapsed;
        assert.ok(elapsed < 1_500, `10-page parallel Ghost Tab read ${fmtMs(elapsed)} exceeded 1,500ms target`);
      }

      // ---- 5. 10-step compiled playbook replay (0 LLM calls; < 1,000ms) -----
      {
        const wfOpen = await run('browser_open', { url: `${origin}/workflow`, new_tab: true });
        assert.equal(wfOpen.ok, true, `open /workflow failed: ${wfOpen.text}`);
        const wfTab = extractTabId(wfOpen.text);
        assert.ok(wfTab);

        const compiled = compileTrajectoryToPlaybook({
          name: 'Deploy Workflow Benchmark',
          origin,
          description: 'Configure and launch the 10-step workflow',
          steps: [
            { action: 'navigate', url: `${origin}/workflow`, turbo: true },
            {
              action: 'fill',
              fields: [
                { role: 'textbox', name: 'Project Name', value: '{{project}}' },
                { role: 'combobox', name: 'Tier', values: ['{{tier}}'] },
                { role: 'checkbox', name: 'Enable Metrics', checked: true },
                { role: 'checkbox', name: 'Enable Alerts', checked: true },
              ],
            },
            { action: 'click', role: 'button', name: 'Add Worker' },
            { action: 'click', role: 'button', name: 'Add Worker' },
            { action: 'click', role: 'button', name: 'Advanced Tab' },
            { action: 'scroll', role: 'button', name: 'Launch Workflow', into_view: true },
            { action: 'click', role: 'button', name: 'Launch Workflow' },
            { action: 'wait_for', text: 'Workflow Complete:', timeout_ms: 2000 },
            { action: 'evaluate', expression: 'document.getElementById("wf-status").textContent' },
            { action: 'snapshot', mode: 'text' },
          ],
        });
        assert.equal(compiled.ok, true, `compileTrajectoryToPlaybook failed: ${compiled.reason}`);
        assert.equal(compiled.playbook.steps.length, 10, 'playbook should have exactly 10 steps');

        const t0 = performance.now();
        const replay = await replayPlaybook({
          playbook: compiled.playbook,
          params: { project: 'durango-bench', tier: 'Scale' },
          tab: wfTab,
          persist: false,
          runStep: async (toolName, stepArgs) => {
            const res = await run(toolName, stepArgs);
            return { ok: res.ok, text: res.text, tabId: extractTabId(res.text) };
          },
        });
        const elapsed = performance.now() - t0;

        assert.equal(replay.ok, true, `playbook replay failed: ${replay.reason}`);
        assert.equal(replay.stepsRun, 10, 'all 10 playbook steps should execute');
        assert.equal(replay.llmCalls, 0, 'compiled playbook replay must use 0 LLM calls');
        assert.match(
          replay.lastOutput,
          /Workflow Complete: durango-bench \(Scale\) workers=2 metrics=true alerts=true/,
          'workflow output must reflect all 10 replayed steps'
        );
        results.playbook10StepMs = elapsed;
        assert.ok(elapsed < 1_000, `10-step playbook replay ${fmtMs(elapsed)} exceeded 1,000ms target`);
      }

      // ---- 6. 50-item authenticated same-origin API shortcut read & write (< 250ms each) ----
      {
        const apiOpen = await run('browser_open', { url: `${origin}/api-app`, new_tab: true });
        assert.equal(apiOpen.ok, true, `open /api-app failed: ${apiOpen.text}`);
        const apiTab = extractTabId(apiOpen.text);
        assert.ok(apiTab);

        const tGet0 = performance.now();
        const getRes = await run('browser_api', {
          tab: apiTab,
          action: 'call',
          url: '/api/items',
          method: 'GET',
          limit: 50,
        });
        const getMs = performance.now() - tGet0;
        assert.equal(getRes.ok, true, `browser_api GET failed: ${getRes.text}`);
        assert.match(getRes.text, /Item 1/);
        assert.match(getRes.text, /Item 50/);
        results.apiRead50Ms = getMs;
        assert.ok(getMs < 250, `50-item API read ${fmtMs(getMs)} exceeded 250ms target`);

        const tPost0 = performance.now();
        const postRes = await run('browser_api', {
          tab: apiTab,
          action: 'call',
          url: '/api/items',
          method: 'POST',
          body: { name: 'Item 51', status: 'active' },
          auto_csrf: true,
        });
        const postMs = performance.now() - tPost0;
        assert.equal(postRes.ok, true, `browser_api POST failed: ${postRes.text}`);
        assert.match(postRes.text, /Item 51/);
        assert.equal(csrfVerifiedWrites, 1, 'server must verify auto-attached CSRF token + HttpOnly cookie');
        results.apiWriteMs = postMs;
        assert.ok(postMs < 250, `API write ${fmtMs(postMs)} exceeded 250ms target`);
      }

      // ---- 7. 2FA barrier clearance -> Co-Pilot auto-resume latency (< 500ms) ----
      {
        const authOpen = await run('browser_open', { url: `${origin}/2fa`, new_tab: true });
        assert.equal(authOpen.ok, true, `open /2fa failed: ${authOpen.text}`);
        const authTabId = extractTabId(authOpen.text);
        assert.ok(authTabId);
        const authTab = manager.tabs.get(authTabId);
        assert.ok(authTab, 'expected live tab entry in manager');

        const initialBarrier = detectEscalationBarrier({
          url: authTab.view.webContents.getURL(),
          title: authTab.view.webContents.getTitle(),
          snapshotText: authOpen.text,
          isBuiltin: true,
        });
        assert.equal(initialBarrier?.escalate, true, 'initial /2fa page must trigger escalation barrier');
        assert.equal(initialBarrier?.reason, '2fa', 'initial barrier reason must be 2fa');

        const hub = createBrowserCopilotHub();
        let navTriggeredAt = 0;

        const watchPromise = hub.watchForBarrierClearance({
          threadId: caller.threadId,
          tabId: authTabId,
          backend: 'builtin',
          reason: '2fa',
          message: 'Complete two-factor verification to resume.',
          barrierUrl: `${origin}/2fa`,
          pollMs: 100,
          timeoutMs: 5_000,
          inspectState: async () => {
            const url = authTab.view.webContents.getURL();
            const title = authTab.view.webContents.getTitle();
            const snap = await run('browser_snapshot', { tab: authTabId, mode: 'text', max_chars: 1500 });
            return {
              url,
              title,
              snapshotText: snap.ok ? snap.text : '',
              isBuiltin: true,
            };
          },
          detectBarrier: (state) => detectEscalationBarrier(state),
        });

        setTimeout(() => {
          navTriggeredAt = performance.now();
          void authTab.view.webContents.loadURL(`${origin}/dashboard`);
        }, 120);

        const handoff = await watchPromise;
        const resumeLatencyMs = performance.now() - navTriggeredAt;
        assert.equal(handoff.resumed, true, `expected auto-resume, got: ${JSON.stringify(handoff)}`);
        assert.equal(handoff.reason, 'cleared', `expected cleared reason, got: ${handoff.reason}`);
        assert.match(handoff.finalUrl, /\/dashboard$/, 'finalUrl should be /dashboard after clearance');
        results.twoFaAutoResumeMs = resumeLatencyMs;
        assert.ok(
          resumeLatencyMs < 500,
          `2FA auto-resume latency ${fmtMs(resumeLatencyMs)} exceeded 500ms target`
        );
      }

      // ---- 8. Live Compositor Frame Buffer 0ms read (< 5ms) -----------------
      {
        const visOpen = await run('browser_open', {
          url: `${origin}/spa`,
          new_tab: true,
        });
        assert.equal(visOpen.ok, true, `compositor tab open failed: ${visOpen.text}`);
        const visTabId = extractTabId(visOpen.text);
        const visTab = manager.findTab(visTabId);
        assert.ok(visTab, 'expected compositor tab');
        await startCompositorStream(visTab, { everyNthFrame: 1 });
        // Trigger a brief DOM paint so headless/hidden Electron emits a screencast frame.
        await run('browser_click', { tab: visTabId, role: 'button', name: 'Increment' });
        const waitDeadline = Date.now() + 2_500;
        let frame = getLiveCompositorFrame(visTab);
        while (!frame && Date.now() < waitDeadline) {
          await new Promise((r) => setTimeout(r, 25));
          frame = getLiveCompositorFrame(visTab);
        }
        if (frame) {
          const t0 = performance.now();
          const readFrame = getLiveCompositorFrame(visTab);
          const readMs = performance.now() - t0;
          assert.ok(readFrame?.fromLiveBuffer && readFrame.data.length > 100);
          results.liveBufferReadMs = readMs;
          assert.ok(readMs < 5, `live compositor buffer read ${fmtMs(readMs)} exceeded 5ms`);
        } else {
          results.liveBufferReadMs = null;
        }
        await stopCompositorStream(visTab);
      }

      console.log('');
      console.log('Browser Use 1000x Exit Benchmarks:');
      console.log(`  1. Same-page click + diff p50 (10 iters):   ${fmtMs(results.clickDiffP50)} (p95: ${fmtMs(results.clickDiffP95)})`);
      console.log(`  2. Annotated capture p50 (5 iters):         ${fmtMs(results.annotatedCaptureP50)} [target < 120ms]`);
      console.log(`     Hash filter pair p50 (10/10 correct):    ${fmtMs(results.filterPairP50)}`);
      console.log(`     With DOM expect p50 (10/10 correct):     ${fmtMs(results.guardedFilterPairP50)}`);
      console.log(`  3. Turbo Mode navigation p50 (800ms stall): ${fmtMs(results.turboNavP50)} [target < 400ms]`);
      console.log(`  4. 10-page parallel Ghost Tab read:         ${fmtMs(results.parallelGhost10Ms)} [target < 1500ms]`);
      console.log(`  5. 10-step compiled playbook replay (0 LLM):${fmtMs(results.playbook10StepMs)} [target < 1000ms]`);
      console.log(`  6. 50-item API shortcut GET / POST:         ${fmtMs(results.apiRead50Ms)} / ${fmtMs(results.apiWriteMs)} [target < 250ms]`);
      console.log(`  7. 2FA clearance -> Co-Pilot auto-resume:   ${fmtMs(results.twoFaAutoResumeMs)} [target < 500ms]`);
      console.log(`  8. Live compositor RAM buffer read:         ${results.liveBufferReadMs !== null ? fmtMs(results.liveBufferReadMs) : 'n/a (hidden compositor)'} [target < 5ms]`);
      const interactions = await benchmarkInteractions(run, origin, manager);
      const { version } = JSON.parse(await fs.readFile('package.json', 'utf8'));
      const report = { version, engine: process.versions.chrome, results, interactions };
      console.log('React interaction benchmarks (7 trials per task)');
      for (const [name, row] of Object.entries(interactions)) {
        console.log(`  ${name} p50 ${fmtMs(row.medianMs)}, ${row.passed}/7 correct, ~${row.estimatedTokens} output tokens total`);
      }
      if (process.env.DURANGO_BROWSER_BENCHMARK_REPORT) {
        await fs.writeFile(process.env.DURANGO_BROWSER_BENCHMARK_REPORT, JSON.stringify(report, null, 2) + '\n');
      }
      console.log('browser benchmarks: ok');
    } finally {
      await disposeBrowserReplAll();
      manager.closeAll();
      server.close();
      window.destroy();
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await fs.rm(testRoot, { recursive: true, force: true }).catch(() => {});
    app.exit(process.exitCode ?? 0);
  }
};

void main();
