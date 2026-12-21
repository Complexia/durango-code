// Tests main-process startup gate, lazy single-run tasks, and single-IPC
// hydration preload coordination (src/main/startup-gate.js).
import assert from 'node:assert/strict';
import {
  createHydrationPreload,
  createLazyTask,
  createStartupGate,
  paneThreadIdsFromStoreState,
} from '../src/main/startup-gate.js';

// 1. paneThreadIdsFromStoreState extracts unique string IDs safely.
assert.deepEqual(paneThreadIdsFromStoreState(null), []);
assert.deepEqual(paneThreadIdsFromStoreState([]), []);
assert.deepEqual(
  paneThreadIdsFromStoreState({
    selectedThreadId: 't1',
    paneThreadIds: ['t2', 't1', '', 42, 't3', 't2'],
  }),
  ['t1', 't2', 't3'],
);

// 2. Startup gate releases once on renderer hydration and cancels fallback timer.
{
  let timerId = 0;
  const activeTimers = new Map();
  const releases = [];
  const gate = createStartupGate({
    fallbackDelayMs: 1500,
    onRelease: (reason) => releases.push(reason),
    setTimeoutFn: (fn, ms) => {
      const id = ++timerId;
      activeTimers.set(id, { fn, ms });
      return { id, unref() {} };
    },
    clearTimeoutFn: (handle) => {
      activeTimers.delete(handle.id);
    },
  });

  gate.startFallbackTimer();
  assert.equal(activeTimers.size, 1, 'fallback timer armed');
  assert.equal(gate.isReleased(), false);

  assert.equal(gate.release('renderer-hydrated'), true);
  assert.equal(gate.release('fallback-timeout'), false, 'second release is a no-op');
  assert.equal(activeTimers.size, 0, 'fallback timer cleared on release');
  assert.deepEqual(releases, ['renderer-hydrated']);
  assert.equal(await gate.ready, 'renderer-hydrated');
}

// 3. Startup gate releases via fallback timeout if renderer never hydrates.
{
  let scheduledFn = null;
  const releases = [];
  const gate = createStartupGate({
    fallbackDelayMs: 1500,
    onRelease: (reason) => releases.push(reason),
    setTimeoutFn: (fn) => {
      scheduledFn = fn;
      return { unref() {} };
    },
    clearTimeoutFn: () => {
      scheduledFn = null;
    },
  });

  gate.startFallbackTimer();
  assert.ok(scheduledFn);
  scheduledFn();
  assert.equal(gate.isReleased(), true);
  assert.equal(gate.reason(), 'fallback-timeout');
  assert.deepEqual(releases, ['fallback-timeout']);
  assert.equal(await gate.ready, 'fallback-timeout');
}

// 4. Disposing before release prevents fallback or late hydration from running startup work.
{
  let cleared = false;
  const releases = [];
  const gate = createStartupGate({
    fallbackDelayMs: 1500,
    onRelease: (reason) => releases.push(reason),
    setTimeoutFn: () => ({ unref() {} }),
    clearTimeoutFn: () => {
      cleared = true;
    },
  });

  gate.startFallbackTimer();
  gate.dispose();
  assert.equal(cleared, true);
  assert.equal(gate.release('renderer-hydrated'), false);
  assert.equal(gate.isReleased(), false);
  assert.equal(gate.isDisposed(), true);
  assert.deepEqual(releases, []);
}

// 5. Lazy task executes exactly once across early on-demand IPC and post-hydration release.
{
  let calls = 0;
  const task = createLazyTask(async () => {
    calls += 1;
    return `init-${calls}`;
  });
  assert.equal(task.isStarted(), false);
  const [a, b] = await Promise.all([task.run(), task.run()]);
  assert.equal(task.isStarted(), true);
  assert.equal(calls, 1);
  assert.equal(a, 'init-1');
  assert.equal(b, 'init-1');
}

// 6. Hydration preload overlaps store + recovery + open-pane shells and serves one-shot.
{
  const seqs = { storageWriteSeq: 0, threadsWriteSeq: 0, recoveryWriteSeq: 0 };
  let storeReads = 0;
  let shellReads = 0;
  let recoveryReads = 0;
  let seenIds = null;

  const preload = createHydrationPreload({
    readStore: async () => {
      storeReads += 1;
      return {
        ok: true,
        value: '{"version":1,"state":{"selectedThreadId":"t1","paneThreadIds":["t2"]}}',
        state: { selectedThreadId: 't1', paneThreadIds: ['t2'] },
      };
    },
    readShells: async (ids) => {
      shellReads += 1;
      seenIds = ids;
      return { ok: true, value: '{"version":2,"present":true,"shells":[],"threads":[]}' };
    },
    readRecovery: async () => {
      recoveryReads += 1;
      return null;
    },
    getWriteSeqs: () => ({ ...seqs }),
  });

  await preload.start();
  assert.equal(preload.hasPending(), true);
  assert.deepEqual(seenIds, ['t1', 't2']);

  // First consume returns the preloaded snapshot with zero extra disk reads.
  const first = await preload.consume();
  assert.equal(preload.hasPending(), false);
  assert.equal(storeReads, 1);
  assert.equal(shellReads, 1);
  assert.equal(recoveryReads, 1);
  assert.equal(first.store.ok, true);
  assert.equal(first.shells.ok, true);
  assert.equal(first.shells.recovery, null);

  // Second consume (e.g. reload) reads fresh from disk.
  const second = await preload.consume();
  assert.equal(storeReads, 2);
  assert.equal(shellReads, 2);
  assert.equal(recoveryReads, 2);
  assert.equal(second.store.ok, true);
}

// 7. Concurrent write invalidates an in-flight preload so stale data is never returned.
{
  const seqs = { storageWriteSeq: 0, threadsWriteSeq: 0, recoveryWriteSeq: 0 };
  let readVersion = 0;
  let releaseFirstRead = null;

  const preload = createHydrationPreload({
    readStore: async () => {
      const v = ++readVersion;
      if (v === 1) await new Promise((r) => { releaseFirstRead = r; });
      return { ok: true, value: `{"v":${v}}`, state: {} };
    },
    readShells: async () => ({ ok: true, value: '{"version":2,"present":true,"shells":[],"threads":[]}' }),
    readRecovery: async () => null,
    getWriteSeqs: () => ({ ...seqs }),
  });

  preload.start();
  const consumePromise = preload.consume();
  // A write arrives while the preloaded read is still in flight.
  seqs.storageWriteSeq += 1;
  releaseFirstRead();
  const result = await consumePromise;
  assert.equal(result.store.value, '{"v":2}', 'stale in-flight preload discarded after concurrent write');
}

// 8. Corrupt/unreadable store still returns valid thread shells + recovery journal.
{
  const seqs = { storageExternalWriteSeq: 0, threadsWriteSeq: 0, threadsCommittedSeq: 0, recoveryWriteSeq: 0 };
  const preload = createHydrationPreload({
    readStore: async () => ({ ok: false, value: null, state: null }),
    readShells: async (ids) => {
      assert.deepEqual(ids, []);
      return { ok: true, value: '{"version":2,"present":true,"shells":[{"id":"t9"}],"threads":[]}' };
    },
    readRecovery: async () => [{ id: 't9' }],
    getWriteSeqs: () => ({ ...seqs }),
  });

  const result = await preload.consume();
  assert.deepEqual(result.store, { ok: false, value: null });
  assert.equal(result.shells.ok, true);
  assert.deepEqual(result.shells.recovery, [{ id: 't9' }]);
}

// 9. Internal self-sanitize rewrite during readStore does not invalidate preload,
//    while pre-queued uncommitted writes skip preloading until committed.
{
  let storageWriteSeq = 0;
  let storageCommittedSeq = 0;
  let storageExternalWriteSeq = 0;
  let storeReads = 0;
  const preload = createHydrationPreload({
    readStore: async () => {
      storeReads += 1;
      // Simulate readAndSanitizeStore repairing trailing bytes (self-rewrite).
      const seq = ++storageWriteSeq;
      storageCommittedSeq = seq;
      return { ok: true, value: '{"version":1,"state":{}}', state: {} };
    },
    readShells: async () => ({ ok: true, value: '{"version":2,"present":true,"shells":[],"threads":[]}' }),
    readRecovery: async () => null,
    getWriteSeqs: () => ({ storageExternalWriteSeq, threadsWriteSeq: 0, threadsCommittedSeq: 0, recoveryWriteSeq: 0 }),
    hasPendingWrites: () => storageWriteSeq !== storageCommittedSeq,
  });

  await preload.start();
  const result = await preload.consume();
  assert.equal(storeReads, 1, 'self-sanitize rewrite must not invalidate its own preload');
  assert.equal(result.store.ok, true);

  // Now simulate a pre-queued uncommitted write before start().
  storageExternalWriteSeq += 1;
  storageWriteSeq += 1;
  assert.equal(preload.start(), null, 'start() skips preloading when writes are uncommitted');
  assert.equal(preload.hasPending(), false);
  storageCommittedSeq = storageWriteSeq;
  const afterCommit = await preload.consume();
  assert.equal(storeReads, 2, 'consume() reads fresh after queued write commits');
  assert.equal(afterCommit.store.ok, true);
}

console.log('startup gate: ok');
