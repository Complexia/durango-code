import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  createDiagnosticsLog,
  diagnosticsReport,
  originOnly,
  recordConsole,
  recordPageErrors,
  recordProcessFailures,
} from '../src/main/diagnostics.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'diagnostics-'));
try {
  const directory = path.join(root, 'logs');
  const log = createDiagnosticsLog({ directory, redact: (text) => text.replaceAll('hunter2', '[redacted]') });

  // The console still prints; warnings and errors are also kept, without secrets.
  const printed = [];
  const fakeConsole = { log: () => {}, warn: (...args) => printed.push(args), error: (...args) => printed.push(args) };
  recordConsole(log, fakeConsole);
  fakeConsole.warn('Slow save', { ms: 12 });
  fakeConsole.error('Save failed:', new Error('disk full, password hunter2'));
  assert.equal(printed.length, 2);

  // Crashes name the process and the site, never the page's address.
  const app = Object.assign(new EventEmitter(), {
    getVersion: () => '1.2.3',
    getAppMetrics: () => [{ type: 'GPU', memory: { workingSetSize: 2048 }, cpu: { percentCPUUsage: 1 } }],
  });
  recordProcessFailures(log, app);
  const contents = { getType: () => 'webview', getURL: () => 'https://example.com/private?token=abc' };
  app.emit('render-process-gone', {}, contents, { reason: 'crashed', exitCode: 5 });
  app.emit('render-process-gone', {}, contents, { reason: 'clean-exit', exitCode: 0 });
  app.emit('child-process-gone', {}, { type: 'Utility', reason: 'oom', exitCode: 9, name: 'Network Service' });
  const page = new EventEmitter();
  recordPageErrors(log, page);
  page.emit('console-message', { level: 'error', message: `render failed in ${os.homedir()}/app` });
  page.emit('console-message', { level: 'info', message: 'chatter' });

  const text = await log.read();
  assert.match(text, /WARN Slow save \{ ms: 12 \}/);
  assert.match(text, /ERROR Save failed: Error: disk full, password \[redacted\]/);
  assert.match(text, /CRASH page process gone: crashed, exit code 5 \(webview https:\/\/example\.com\)/);
  assert.match(text, /CRASH Utility process gone: oom, exit code 9 \(Network Service\)/);
  assert.doesNotMatch(text, /hunter2|private|token|clean-exit|chatter/);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(path.join(directory, 'durango-code.log'))).mode & 0o077, 0, 'only the user can read it');
  }

  const report = await diagnosticsReport({ log, app });
  assert.match(report, /^Durango Code 1\.2\.3\n/);
  assert.match(report, /GPU: 2 MB, 1\.0% CPU/);
  assert.match(report, /render failed in ~\/app/);
  assert.ok(!report.includes(os.homedir()));

  assert.equal(originOnly('file:///Users/me/index.html'), 'file:');
  assert.equal(originOnly('not a url'), '');

  // Two files at most, and one entry can't fill them.
  const small = createDiagnosticsLog({ directory: path.join(root, 'small'), maxBytes: 3_000 });
  for (let i = 0; i < 20; i += 1) {
    small.write('ERROR', `entry ${i} ${'x'.repeat(400)}`);
    small.flush();
  }
  assert.deepEqual((await fs.readdir(path.join(root, 'small'))).sort(), ['durango-code.log', 'durango-code.previous.log']);
  assert.ok((await small.read()).length <= 6_000);
  assert.match(await small.read(), /entry 19 /);
  small.write('ERROR', 'y'.repeat(100_000));
  assert.match(await small.read(), /… \(100000 characters\)/);

  // Periodic timer flushes asynchronously and coalesces overlapping writes.
  const asyncDir = path.join(root, 'async-timer');
  const asyncLog = createDiagnosticsLog({ directory: asyncDir, flushMs: 25 });
  asyncLog.write('WARN', 'first async entry');
  asyncLog.write('ERROR', 'second async entry');
  await new Promise((resolve) => setTimeout(resolve, 100));
  const timerWritten = await fs.readFile(path.join(asyncDir, 'durango-code.log'), 'utf8');
  assert.match(timerWritten, /WARN first async entry/);
  assert.match(timerWritten, /ERROR second async entry/);

  // Overlapping flushAsync + concurrent writes drain cleanly without losing entries.
  assert.equal(typeof asyncLog.flushAsync, 'function', 'flushAsync is exposed on diagnostics logger');
  asyncLog.write('WARN', 'burst-1');
  const firstFlush = asyncLog.flushAsync();
  asyncLog.write('WARN', 'burst-2');
  const secondFlush = asyncLog.flushAsync();
  assert.strictEqual(secondFlush, firstFlush, 'overlapping flushAsync calls coalesce onto in-flight flush');
  await firstFlush;
  const afterBurst = await fs.readFile(path.join(asyncDir, 'durango-code.log'), 'utf8');
  assert.match(afterBurst, /WARN burst-1/);
  assert.match(afterBurst, /WARN burst-2/);

  // Sync flush() during an in-flight flushAsync() persists inFlightText + pending
  // immediately (simulating process.on('exit')) and guards rotation against stale
  // async rename overwriting durango-code.previous.log.
  const raceDir = path.join(root, 'sync-async-race');
  const raceLog = createDiagnosticsLog({ directory: raceDir, maxBytes: 120, flushMs: 10_000 });
  raceLog.write('INFO', `seed-entry-${'a'.repeat(80)}`);
  raceLog.flush();
  raceLog.write('WARN', `inflight-entry-${'b'.repeat(80)}`);
  const pendingAsync = raceLog.flushAsync();
  raceLog.write('ERROR', `exit-entry-${'c'.repeat(20)}`);
  // Synchronous flush fires while flushAsync() is awaiting fs I/O.
  raceLog.flush();
  const immediateDisk =
    (await fs.readFile(path.join(raceDir, 'durango-code.previous.log'), 'utf8').catch(() => '')) +
    (await fs.readFile(path.join(raceDir, 'durango-code.log'), 'utf8').catch(() => ''));
  assert.match(immediateDisk, /seed-entry-/, 'previous log preserved immediately after sync flush');
  assert.match(immediateDisk, /inflight-entry-/, 'in-flight async entry persisted synchronously by flush()');
  assert.match(immediateDisk, /exit-entry-/, 'pending exit entry persisted synchronously by flush()');
  // Letting the superseded flushAsync() finish must not clobber previous.log or duplicate entries.
  await pendingAsync;
  const prevAfterAsync = await fs.readFile(path.join(raceDir, 'durango-code.previous.log'), 'utf8');
  const currAfterAsync = await fs.readFile(path.join(raceDir, 'durango-code.log'), 'utf8');
  assert.match(prevAfterAsync, /seed-entry-/, 'stale async flush must not overwrite freshly rotated previous log');
  assert.equal((currAfterAsync.match(/inflight-entry-/g) || []).length, 1, 'superseded async flush does not duplicate in-flight entry');

  // read() drains entries written right as an in-flight flushAsync() settles.
  raceLog.write('WARN', 'tail-before-settle');
  const settling = raceLog.flushAsync();
  settling.then(() => {
    raceLog.write('WARN', 'tail-in-microtask');
  });
  const readPromise = raceLog.read();
  const fullRaceLog = await readPromise;
  assert.match(fullRaceLog, /tail-before-settle/);
  assert.match(fullRaceLog, /tail-in-microtask/, 'read() loops until entries added during flushAsync settlement are flushed');

  // An unwritable folder is not an error.
  await fs.writeFile(path.join(root, 'blocked'), '');
  const blocked = createDiagnosticsLog({ directory: path.join(root, 'blocked', 'logs') });
  blocked.write('ERROR', 'lost');
  assert.equal(await blocked.read(), '');
  console.log('Diagnostics checks passed.');
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
