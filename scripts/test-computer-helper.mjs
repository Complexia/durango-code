// Native macOS CUA helper (native/snapshot-helper/main.swift) tests:
// version/capabilities, displays, windows, dry-run input validation/keycodes,
// takeover-steps mouse & Escape detection, and live read-only capture/AX checks
// when permissions are granted.
//   node scripts/test-computer-helper.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
