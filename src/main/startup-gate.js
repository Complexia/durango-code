// Main-process startup coordination:
// 1. `createStartupGate`: holds non-critical background initialization off the
//    first-window boot path until the renderer finishes hydrating (or a short
//    fallback timeout elapses), and cancels cleanly on app shutdown.
// 2. `createLazyTask`: starts an async init task once on demand so early IPC
//    callers never wait for the fallback timer, while the post-hydration gate
//    shares the exact same in-flight promise.
// 3. `createHydrationPreload`: overlaps reading orion-store.json, the thread
//    manifest, open-pane transcripts, and the recovery journal with Chromium
//    booting the renderer, serving a single-IPC `storage:hydrate` response with
//    zero redundant disk I/O unless a write/clear invalidated the snapshot.

export const DEFAULT_STARTUP_FALLBACK_MS = 1500;

/**
 * Extracts the unique thread IDs needed for the renderer's initial paint
 * (`selectedThreadId` and `paneThreadIds`) from a parsed store state object.
 */
export const paneThreadIdsFromStoreState = (state) => {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return [];
  const ids = new Set();
  if (typeof state.selectedThreadId === 'string' && state.selectedThreadId) {
    ids.add(state.selectedThreadId);
  }
  if (Array.isArray(state.paneThreadIds)) {
    for (const id of state.paneThreadIds) {
      if (typeof id === 'string' && id) ids.add(id);
    }
  }
  return [...ids];
};

/**
 * One-shot release gate with a fallback timeout and clean shutdown disposal.
 */
export const createStartupGate = ({
  fallbackDelayMs = DEFAULT_STARTUP_FALLBACK_MS,
  onRelease,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) => {
  let released = false;
  let disposed = false;
  let releaseReason = null;
  let timer = null;
  let resolveReady = null;

  const ready = new Promise((resolve) => {
    resolveReady = resolve;
  });

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  };

  const release = (reason = 'hydrated') => {
    if (released || disposed) return false;
    clearTimer();
    released = true;
    releaseReason = reason;
    resolveReady?.(reason);
    try {
      onRelease?.(reason);
    } catch (error) {
      console.error('Deferred startup hook failed:', error);
    }
    return true;
  };

  const startFallbackTimer = () => {
    if (released || disposed || timer !== null) return;
    timer = setTimeoutFn(() => {
      timer = null;
      release('fallback-timeout');
    }, fallbackDelayMs);
    timer?.unref?.();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimer();
  };

  return {
    ready,
    release,
    startFallbackTimer,
    dispose,
    isReleased: () => released,
    isDisposed: () => disposed,
    reason: () => releaseReason,
  };
};

/**
 * Memoizes a single-run async initialization function so early on-demand IPC
 * callers and the post-hydration gate share one execution.
 */
export const createLazyTask = (fn) => {
  let promise = null;
  return {
    run: () => {
      if (!promise) {
        promise = Promise.resolve().then(() => fn());
      }
      return promise;
    },
    isStarted: () => promise !== null,
  };
};

const seqsEqual = (a, b) => {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
};

/**
 * Coordinates a one-shot startup hydration preload so main can read
 * `orion-store.json`, the thread manifest + open-pane transcripts, and the
 * recovery journal while the BrowserWindow loads.
 */
export const createHydrationPreload = ({
  readStore,
  readShells,
  readRecovery,
  getWriteSeqs,
  hasPendingWrites = () => false,
}) => {
  let pending = null; // { seqs, promise } | null

  const runFresh = async () => {
    // Overlap reading orion-store.json with the recovery journal immediately.
    const recoveryPromise = readRecovery();
    const storeResult = await readStore();
    const ids = storeResult.ok ? paneThreadIdsFromStoreState(storeResult.state) : [];
    const [shellsResult, recovery] = await Promise.all([readShells(ids), recoveryPromise]);
    return {
      store: { ok: storeResult.ok, value: storeResult.ok ? storeResult.value : null },
      shells: shellsResult.ok
        ? { ok: true, value: shellsResult.value, recovery }
        : { ok: false },
    };
  };

  const start = () => {
    if (pending) return pending.promise;
    if (hasPendingWrites()) return null;
    const seqs = { ...getWriteSeqs() };
    const promise = runFresh().catch((error) => {
      // Never leave an unhandled rejection if the preload fails before consume()
      // (e.g. app quits before the renderer hydrates).
      return { __error: error };
    });
    pending = { seqs, promise };
    return promise;
  };

  const invalidate = () => {
    pending = null;
  };

  const consume = async () => {
    const entry = pending;
    pending = null;
    if (entry && !hasPendingWrites() && seqsEqual(entry.seqs, getWriteSeqs())) {
      const result = await entry.promise;
      if (!hasPendingWrites() && seqsEqual(entry.seqs, getWriteSeqs()) && !result?.__error) {
        return result;
      }
    }
    return runFresh();
  };

  return {
    start,
    invalidate,
    consume,
    hasPending: () => pending !== null,
  };
};
