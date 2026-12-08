// Native macOS CUA helper (native/snapshot-helper/main.swift) tests:
// version/capabilities, displays, windows, dry-run input validation/keycodes,
// takeover-steps mouse & Escape detection, and live read-only capture/AX checks
// when permissions are granted.
//   node scripts/test-computer-helper.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSnapshotHelper } from './build-snapshot-helper.mjs';

if (process.platform !== 'darwin') {
  console.log('skipping macOS computer helper tests on non-darwin platform');
  process.exit(0);
}

let hasSwiftc = true;
try {
  execFileSync('xcrun', ['--find', 'swiftc'], { stdio: 'ignore' });
} catch {
  hasSwiftc = false;
  console.warn('skipping computer helper tests: swiftc is not available');
}

if (hasSwiftc) {
  const helper = buildSnapshotHelper({ ifNeeded: true, hostOnly: true, log: null });

  const runJson = (args, stdinObj = null) => {
    const out = execFileSync(helper, args, {
      encoding: 'utf8',
      ...(stdinObj !== null ? { input: JSON.stringify(stdinObj) } : {}),
    });
    return JSON.parse(String(out).trim());
  };

  const runJsonAllowExit = (args, stdinObj = null) => {
    try {
      const out = execFileSync(helper, args, {
        encoding: 'utf8',
        ...(stdinObj !== null ? { input: JSON.stringify(stdinObj) } : {}),
      });
      return { status: 0, json: JSON.parse(String(out).trim()) };
    } catch (err) {
      const stdout = String(err?.stdout ?? '').trim();
      return {
        status: typeof err?.status === 'number' ? err.status : 1,
        json: stdout ? JSON.parse(stdout) : null,
      };
    }
  };

  // --- version & capabilities -----------------------------------------------
  {
    const v = runJson(['version']);
    assert.equal(v.ok, true);
    assert.ok(v.version >= 3, `expected version >= 3, got ${v.version}`);
    assert.ok(Array.isArray(v.capabilities));
    for (const cap of [
      'snapshot',
      'cua',
      'ax-actions',
      'screencapture',
      'takeover-watch',
      'daemon',
      'screen-capture-kit',
      'vision-ocr',
      'ax-handles',
      'ax-popups',
      'compound-ops',
    ]) {
      assert.ok(v.capabilities.includes(cap), `missing capability ${cap}`);
    }
  }

  // --- displays -------------------------------------------------------------
  {
    const d = runJson(['displays']);
    assert.equal(d.ok, true);
    assert.ok(Array.isArray(d.displays) && d.displays.length >= 1);
    const main = d.displays.find((item) => item.main) ?? d.displays[0];
    assert.ok(main.scale >= 1);
    assert.ok(main.bounds.width > 0 && main.bounds.height > 0);
    assert.ok(main.visibleBounds.width > 0 && main.visibleBounds.height > 0);
  }

  // --- windows --------------------------------------------------------------
  {
    const w = runJson(['windows', '--limit', '20']);
    assert.equal(w.ok, true);
    assert.ok(Array.isArray(w.windows));
    if (w.windows.length > 0) {
      const sample = w.windows[0];
      assert.equal(typeof sample.windowId, 'number');
      assert.equal(typeof sample.pid, 'number');
      assert.equal(typeof sample.app, 'string');
      assert.equal(sample.app, sample.appName);
      assert.equal(typeof sample.displayId, 'number');
      assert.equal(typeof sample.focused, 'boolean');
    }
  }

  // --- input dry-run (click, move, drag, scroll, type, press) ---------------
  {
    const click = runJson(['input', '--stdin-json', '--dry-run'], {
      op: 'click',
      x: 120,
      y: 240,
      button: 'right',
      count: 2,
      modifiers: ['Cmd', 'Shift'],
    });
    assert.equal(click.ok, true);
    assert.equal(click.dryRun, true);
    assert.equal(click.button, 'right');
    assert.equal(click.count, 2);
    assert.ok(click.modifiers > 0);

    const drag = runJson(['input', '--stdin-json', '--dry-run'], {
      op: 'drag',
      fromX: 10,
      fromY: 20,
      toX: 300,
      toY: 400,
      durationMs: 320,
    });
    assert.equal(drag.ok, true);
    assert.ok(drag.steps >= 4);

    const scroll = runJson(['input', '--stdin-json', '--dry-run'], {
      op: 'scroll',
      x: 100,
      y: 100,
      dx: -10,
      dy: 120,
    });
    assert.equal(scroll.ok, true);
    assert.equal(scroll.dy, 120);

    const typed = runJson(['input', '--stdin-json', '--dry-run'], {
      op: 'type',
      text: 'Hello 🌍\nLine 2',
    });
    assert.equal(typed.ok, true);
    assert.equal(typed.length, 14);
    assert.equal(typed.returns, 1);
    assert.equal(typed.splitSurrogate, false);

    // Emoji straddling the 16 UTF-16 unit boundary must NOT be split across chunks,
    // and CRLF must collapse to a single Return.
    const tricky = runJson(['input', '--stdin-json', '--dry-run'], {
      op: 'type',
      text: '123456789012345🌍abc\r\nline2\rline3\t!',
    });
    assert.equal(tricky.ok, true);
    assert.equal(tricky.splitSurrogate, false);
    assert.deepEqual(tricky.chunkSizes, [15, 5, 5, 5, 1]);
    assert.equal(tricky.returns, 2);
    assert.equal(tricky.tabs, 1);

    const press = runJson(['input', '--stdin-json', '--dry-run'], {
      op: 'press',
      key: 'Cmd+Shift+P',
    });
    assert.equal(press.ok, true);
    assert.equal(press.key, 'p');
    assert.equal(press.keyCode, 35);
    assert.ok(press.modifiers > 0);

    const enter = runJson(['input', '--stdin-json', '--dry-run'], {
      op: 'press',
      key: 'Enter',
    });
    assert.equal(enter.ok, true);
    assert.equal(enter.keyCode, 36);

    const plusAlias = runJson(['input', '--stdin-json', '--dry-run'], {
      op: 'press',
      key: 'Cmd+Plus',
    });
    assert.equal(plusAlias.ok, true);
    assert.equal(plusAlias.keyCode, 24);
    // CGEventFlags: .maskShift = 0x20000 (131072), .maskCommand = 0x100000 (1048576)
    assert.equal((plusAlias.modifiers & 0x120000), 0x120000, 'Cmd+Plus must set both Command and Shift flags');

    const plusRaw = runJson(['input', '--stdin-json', '--dry-run'], {
      op: 'press',
      key: 'Cmd++',
    });
    assert.equal(plusRaw.ok, true);
    assert.equal(plusRaw.keyCode, 24);
    assert.equal((plusRaw.modifiers & 0x120000), 0x120000, 'Cmd++ must set both Command and Shift flags');

    const minusAlias = runJson(['input', '--stdin-json', '--dry-run'], {
      op: 'press',
      key: 'Cmd+Minus',
    });
    assert.equal(minusAlias.ok, true);
    assert.equal(minusAlias.keyCode, 27);
    assert.equal((minusAlias.modifiers & 0x100000), 0x100000, 'Cmd+Minus must set Command flag');

    // select-file dry-run validation (tilde expansion, trailing slash normalization, relative path exit 2)
    const sfDry = runJson(['select-file', '--stdin-json', '--dry-run'], {
      paths: ['~/Desktop/example.png/'],
    });
    assert.equal(sfDry.ok, true);
    assert.equal(sfDry.dryRun, true);
    assert.ok(sfDry.selected.startsWith('/'), 'tilde path should expand to absolute path');
    assert.ok(!sfDry.selected.endsWith('/'), 'trailing slash should be normalized');

    const sfRel = runJsonAllowExit(['select-file', '--stdin-json', '--dry-run'], {
      paths: ['relative/file.png'],
    });
    assert.equal(sfRel.status, 2);
    assert.equal(sfRel.json?.ok, false);
    assert.match(String(sfRel.json?.error || ''), /absolute path/i);
  }

  // --- input-batch dry-run & validation -------------------------------------
  {
    const batchOk = runJson(['input-batch', '--stdin-json', '--dry-run'], {
      steps: [
        { op: 'focus', name: 'Finder' },
        { op: 'click', x: 100, y: 120, button: 'left', count: 1 },
        { op: 'sleep', ms: 25 },
        { op: 'type', text: 'hello' },
        { op: 'press', key: 'Enter' },
      ],
    });
    assert.equal(batchOk.ok, true);
    assert.equal(batchOk.completed, 5);
    assert.ok(Array.isArray(batchOk.results) && batchOk.results.length === 5);
    for (const stepRes of batchOk.results) {
      assert.equal(stepRes.ok, true);
      assert.equal(stepRes.dryRun, true);
    }

    const batchMissingOp = runJson(['input-batch', '--stdin-json', '--dry-run'], {
      steps: [{ op: 'sleep', ms: 10 }, { x: 10, y: 20 }],
    });
    assert.equal(batchMissingOp.ok, false);
    assert.equal(batchMissingOp.completed, 1);
    assert.match(String(batchMissingOp.error || ''), /missing `op`/i);

    const batchUnknownOp = runJson(['input-batch', '--stdin-json', '--dry-run'], {
      steps: [{ op: 'nonexistent-op' }],
    });
    assert.equal(batchUnknownOp.ok, false);
    assert.equal(batchUnknownOp.completed, 0);
    assert.match(String(batchUnknownOp.error || ''), /unknown input-batch op/i);
  }

  // --- resident daemon (`serve`: ping, displays, windows, shutdown) ---------
  {
    const child = spawn(helper, ['serve', '--parent-pid', String(process.pid)], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buffer = '';
    const lineQueue = [];
    const waiters = [];

    const pushLine = (line) => {
      if (waiters.length > 0) {
        const resolve = waiters.shift();
        resolve(line);
      } else {
        lineQueue.push(line);
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) pushLine(line);
      }
    });

    const nextJsonLine = (timeoutMs = 5_000) =>
      new Promise((resolve, reject) => {
        if (lineQueue.length > 0) {
          try {
            resolve(JSON.parse(lineQueue.shift()));
          } catch (err) {
            reject(err);
          }
          return;
        }
        const timer = setTimeout(() => {
          const pos = waiters.indexOf(onLine);
          if (pos !== -1) waiters.splice(pos, 1);
          reject(new Error(`Timed out waiting for daemon response after ${timeoutMs}ms`));
        }, timeoutMs);
        const onLine = (line) => {
          clearTimeout(timer);
          try {
            resolve(JSON.parse(line));
          } catch (err) {
            reject(err);
          }
        };
        waiters.push(onLine);
      });

    const waitForResponses = async (ids, timeoutMs = 5_000) => {
      const remaining = new Set(ids);
      const results = new Map();
      const deadline = Date.now() + timeoutMs;
      while (remaining.size > 0) {
        const left = deadline - Date.now();
        if (left <= 0) {
          throw new Error(`Timed out waiting for daemon response(s): ${[...remaining].join(', ')}`);
        }
        const msg = await nextJsonLine(left);
        if (msg && msg.id !== undefined && remaining.has(msg.id)) {
          remaining.delete(msg.id);
          results.set(msg.id, msg);
        }
      }
      return results;
    };

    const sendCmd = async (id, cmd, payload = {}) => {
      child.stdin.write(`${JSON.stringify({ id, cmd, payload })}\n`);
      const res = await waitForResponses([id]);
      return res.get(id);
    };

    try {
      const ready = await nextJsonLine();
      assert.equal(ready.event, 'ready');
      assert.ok(ready.version >= 3);
      assert.ok(Array.isArray(ready.capabilities) && ready.capabilities.includes('daemon'));

      const pong = await sendCmd(1, 'ping');
      assert.equal(pong.id, 1);
      assert.equal(pong.ok, true);
      assert.equal(pong.pong, true);

      const displays = await sendCmd(2, 'displays');
      assert.equal(displays.id, 2);
      assert.equal(displays.ok, true);
      assert.ok(Array.isArray(displays.displays) && displays.displays.length >= 1);

      const windows = await sendCmd(3, 'windows', { limit: 5 });
      assert.equal(windows.id, 3);
      assert.equal(windows.ok, true);
      assert.ok(Array.isArray(windows.windows));

      // Pipelined concurrent read-only requests on the daemon's concurrent readQueue.
      child.stdin.write(
        `${JSON.stringify({ id: 4, cmd: 'displays', payload: {} })}\n`
        + `${JSON.stringify({ id: 5, cmd: 'windows', payload: { limit: 5 } })}\n`,
      );
      const pipelined = await waitForResponses([4, 5]);
      const pDisplays = pipelined.get(4);
      const pWindows = pipelined.get(5);
      assert.equal(pDisplays.id, 4);
      assert.equal(pDisplays.ok, true);
      assert.ok(Array.isArray(pDisplays.displays) && pDisplays.displays.length >= 1);
      assert.equal(pWindows.id, 5);
      assert.equal(pWindows.ok, true);
      assert.ok(Array.isArray(pWindows.windows));

      // Takeover watcher lifecycle via resident daemon.
      const tStart = await sendCmd(6, 'takeover-start', { mouseThreshold: 40, intervalMs: 50 });
      assert.equal(tStart.id, 6);
      assert.equal(tStart.ok, true);
      assert.equal(tStart.running, true);
      assert.equal(tStart.threshold, 40);
      assert.equal(tStart.intervalMs, 50);

      const tExpect = await sendCmd(7, 'takeover-expect', {
        x: 100,
        y: 100,
        untilMs: Date.now() + 1000,
      });
      assert.equal(tExpect.id, 7);
      assert.equal(tExpect.ok, true);

      const tStop = await sendCmd(8, 'takeover-stop');
      assert.equal(tStop.id, 8);
      assert.equal(tStop.ok, true);
      assert.equal(tStop.running, false);

      const shutdownRes = await sendCmd(9, 'shutdown');
      assert.equal(shutdownRes.id, 9);
      assert.equal(shutdownRes.ok, true);
      assert.equal(shutdownRes.shutdown, true);

      const exitCode = await new Promise((resolve, reject) => {
        if (child.exitCode !== null) {
          resolve(child.exitCode);
          return;
        }
        const timer = setTimeout(() => reject(new Error('Daemon did not exit after shutdown')), 3_000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(exitCode, 0);
    } finally {
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  }

  // --- takeover-steps (synthetic cursor suppression vs user takeover) -------
  {
    const res = runJson(['takeover-steps', '--stdin-json'], {
      threshold: 28,
      steps: [
        { x: 100, y: 100, nowMs: 0 },
        // Small jitter below threshold: no takeover
        { x: 110, y: 105, nowMs: 40 },
        // Agent-expected jump to (500, 500): suppressed
        { x: 500, y: 500, nowMs: 80, expect: { x: 500, y: 500, untilMs: 600 } },
        // Point along drag path toward (800, 500): suppressed
        { x: 650, y: 500, nowMs: 120, expect: { x: 800, y: 500, untilMs: 600 } },
        { x: 800, y: 500, nowMs: 160, expect: { x: 800, y: 500, untilMs: 600 } },
        // After expect expires, physical move > 28pt fires takeover
        { x: 900, y: 500, nowMs: 700 },
        // Pressing Escape fires takeover once (not while held)
        { x: 900, y: 500, nowMs: 750, esc: true },
        { x: 900, y: 500, nowMs: 800, esc: true },
        // Releasing and pressing Escape while suppressed does NOT fire
        { x: 900, y: 500, nowMs: 850, esc: false },
        { x: 900, y: 500, nowMs: 900, esc: true, suppressEscUntilMs: 1000 },
        // Releasing and pressing Escape after suppression expires fires
        { x: 900, y: 500, nowMs: 1050, esc: false },
        { x: 900, y: 500, nowMs: 1100, esc: true, suppressEscUntilMs: 1000 },
      ],
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.events, [
      { index: 5, reason: 'mouse' },
      { index: 6, reason: 'escape' },
      { index: 11, reason: 'escape' },
    ]);
  }

  // --- clipboard-get metadata -----------------------------------------------
  {
    const cb = runJson(['clipboard-get']);
    assert.equal(cb.ok, true);
    assert.equal(typeof cb.text, 'string');
    assert.equal(typeof cb.changeCount, 'number');
    assert.equal(typeof cb.hasNonText, 'boolean');
  }

  // --- capture error validation (missing display / out-of-bounds region) ----
  {
    const winInfo = runJson(['windows', '--limit', '1']);
    if (winInfo.screenRecording === true) {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'durango-cua-cap-'));
      try {
        const outFile = path.join(tmpDir, 'screen.jpg');
        const cap = runJson(['capture', '--stdin-json'], {
          maxEdge: 640,
          format: 'jpeg',
          quality: 80, // percentage normalized cleanly to 0.8
          out: outFile,
        });
        assert.equal(cap.ok, true);
        assert.equal(cap.mimeType, 'image/jpeg');
        assert.ok(cap.imageWidth > 0 && cap.imageWidth <= 640);
        assert.ok(cap.imageHeight > 0 && cap.imageHeight <= 640);
        assert.ok(cap.logicalBounds.width > 0 && cap.logicalBounds.height > 0);
        const stat = await fs.stat(outFile);
        assert.ok(stat.size > 500);

        const inlineCap = runJson(['capture', '--stdin-json'], {
          maxEdge: 320,
          format: 'jpeg',
          quality: 75,
          inlineBase64: true,
        });
        assert.equal(inlineCap.ok, true);
        assert.equal(inlineCap.mimeType, 'image/jpeg');
        assert.ok(inlineCap.imageWidth > 0 && inlineCap.imageWidth <= 320);
        assert.ok(inlineCap.imageHeight > 0 && inlineCap.imageHeight <= 320);
        assert.ok(typeof inlineCap.data === 'string' && inlineCap.data.length > 100);
        assert.ok(Buffer.from(inlineCap.data, 'base64').length > 100);
        assert.equal(inlineCap.path, undefined);

        const missingDisplay = runJson(['capture', '--stdin-json'], {
          displayId: 99999999,
          out: path.join(tmpDir, 'bad-display.jpg'),
        });
        assert.equal(missingDisplay.ok, false);
        assert.match(missingDisplay.error, /display 99999999 not found/);

        const outsideRegion = runJson(['capture', '--stdin-json'], {
          region: { x: 99999, y: 99999, width: 100, height: 100 },
          out: path.join(tmpDir, 'outside.jpg'),
        });
        assert.equal(outsideRegion.ok, false);
        assert.match(outsideRegion.error, /outside display bounds/);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    }
  }
}

console.log('computer helper tests passed');
