import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { build } from 'esbuild';

// Serve from the benchmark's existing loopback origin. No remote assets, accounts,
// real user data, or persistent browser profiles are needed.
export async function dashboardRoutes() {
  const bundle = await build({
    entryPoints: ['scripts/fixtures/browser-dashboard.jsx'],
    bundle: true, write: false, minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  let request = 0;
  return (pathname, response) => {
    switch (pathname) {
      case '/interactive':
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('<!doctype html><title>Tickets</title><div id="root"></div><script src="/dashboard.js"></script>');
        return true;
      case '/dashboard.js':
        response.writeHead(200, { 'content-type': 'application/javascript' });
        response.end(bundle.outputFiles[0].contents);
        return true;
      case '/delayed': {
        const n = ++request;
        setTimeout(() => {
          response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
          response.end('Result ' + n);
        }, 180);
        return true;
      }
      default: return false;
    }
  };
}

export async function benchmarkInteractions(run, origin, manager) {
  const opened = await run('browser_open', { url: origin + '/interactive' });
  assert.ok(opened.ok, opened.text);
  const tab = opened.text.match(/\bTab (t\d+)\b/)?.[1];
  assert.ok(tab);
  // Hidden Electron views throttle timers to ~1 Hz. Measure a foreground SPA
  // on this fixture tab only, then close it before returning.
  manager.findTab(tab).view.webContents.setBackgroundThrottling(false);
  const metrics = {};
  const tool = async (name, args = {}) => {
    const out = await run('browser_' + name, { tab, ...args });
    assert.ok(out.ok, out.text.slice(0, 800));
    return out.text;
  };
  const measure = async (name, trial) => {
    const samples = [];
    let chars = 0;
    let staleReplies = 0;
    for (let i = 0; i < 7; i++) {
      const start = performance.now();
      const { text, correct, stale = false } = await trial(i);
      samples.push(Math.round((performance.now() - start) * 10) / 10);
      chars += text.length;
      if (stale) staleReplies++;
      assert.ok(correct, name + ' stale or incorrect at trial ' + (i + 1) + ': ' + text.slice(0, 600));
    }
    const sorted = [...samples].sort((a, b) => a - b);
    metrics[name] = {
      samplesMs: samples, medianMs: sorted[3], passed: samples.length,
      ...(name === 'delayedResponse' ? { staleReplies } : {}),
      responseChars: chars, estimatedTokens: Math.ceil(chars / 4),
    };
  };
  await tool('wait_for', { text: 'Ticket 1300' });
  // Warm up the sandbox worker separately from the measured calls.
  await tool('repl', { code: 'return (await page.snapshot()).text.includes("Fetch result")' });
  await measure('timerRender', async i => {
    const expected = i % 2 ? 'Odd' : 'Even';
    const text = await tool('repl', {
      code: `await page.getByRole('button',{name:'Refresh'}).click({snapshot:false});
        await page.waitFor({text:'${expected}',textGone:'Pending',timeoutMs:2000});
        return (await page.snapshot({query:'Odd|Even'})).text;`,
    });
    return { text, correct: text.includes(expected) };
  });
  await measure('delayedResponse', async i => {
    const expected = 'Result ' + (i + 1);
    const text = await tool('repl', {
      code: `const click = await page.getByRole('button',{name:'Fetch result'}).click();
        const stale = !click.text.includes('${expected}');
        await page.waitFor({text:'${expected}', textGone:'Loading', timeoutMs:2000});
        return [stale ? 'awaited' : 'immediate', (await page.snapshot({query:'Result'})).text];`,
    });
    return { text, correct: text.includes(expected), stale: text.includes('awaited') };
  });
  await measure('controlledForm', async i => {
    const text = await tool('fill', {
      fields: [{ role: 'textbox', name: 'Project', value: 'Demo' + i }], submit_query: 'Save draft',
    });
    return { text, correct: text.includes('Saved Demo' + i) };
  });
  const ids = [1299, 1003, 1250, 1010, 1200, 1001, 1300];
  await measure('replaceRows', async i => {
    const text = await tool('repl', {
      code: `return (await page.getByRole('row').filter({hasText:'Ticket ${ids[i]}'})
        .getByRole('button',{name:'Inspect'}).click()).text;`,
    });
    return { text, correct: text.includes('Inspected ' + ids[i] + ' run ' + (i + 1)) };
  });
  await measure('denseSnapshot', async () => {
    const text = await tool('snapshot', { max_chars: 60000 });
    return { text, correct: text.includes('Ticket 1001') && text.includes('Ticket 1300') &&
      (text.match(/button "Inspect"/g) ?? []).length === 300 };
  });
  await measure('filteredRow', async i => {
    const text = await tool('snapshot', { query: 'Ticket ' + ids[i] });
    return { text, correct: text.includes('Ticket ' + ids[i]) && text.includes('button "Inspect"') };
  });

  // Only the visible slice and overscan exist. Scroll the viewport to recycle
  // its nodes and require the new row to be actionable before proceeding.
  await tool('click', { role: 'button', name: 'Virtualize' });
  await measure('recycledRows', async i => {
    const end = i % 2 === 0;
    const ticket = end ? 1298 : 1002;
    const row = { role: 'row', text: 'Ticket ' + ticket };
    const text = await tool('batch', { actions: [
      { action: 'evaluate', expression: 'document.querySelector("main > div").scrollTop=' + (end ? 8200 : 0),
        expect: { present: { role: 'button', name: 'Inspect', within: row }, timeout_ms: 1500 } },
      { action: 'click', role: 'button', name: 'Inspect', within: row, strict: true,
        expect: { text: 'Inspected ' + ticket + ' run ' + (i + 8) } },
    ] });
    return { text, correct: text.includes('Batch completed 2/2') };
  });
  // Force an expectation miss and recover using only the returned state.
  await measure('recovery', async i => {
    const expected = 'Result ' + (i + 8);
    const failure = await run('browser_batch', { tab, actions: [{
      action: 'click', role: 'button', name: 'Fetch result', expect: { text: 'Impossible', timeout_ms: 0 },
    }] });
    assert.equal(failure.ok, false);
    assert.match(failure.text, /Current page state after completed steps:/);
    const ref = failure.text.match(/button "Save draft" \[ref=(e\d+)\]/)?.[1];
    assert.ok(ref, failure.text.slice(0, 500));
    const retry = await tool('batch', { actions: [
      { action: 'click', ref },
      { action: 'wait_for', text: expected, timeout_ms: 2000 },
      { action: 'snapshot', query: 'Result' },
    ] });
    return { text: failure.text + retry, correct: retry.includes(expected) };
  });
  await tool('close');
  return metrics;
}
