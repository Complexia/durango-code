/**
 * Shared async control-flow micro-utilities for the Electron main process.
 * Pure Node ESM — zero external dependencies.
 */

/**
 * Wait `ms` milliseconds, rejecting early if `signal` aborts.
 * When `signal` is omitted, behaves like a standard `sleep(ms)`.
 */
export const sleep = (ms, signal = null, abortMessage = 'Operation aborted.') =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error(abortMessage));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error(abortMessage));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });

/**
 * Race `promise` against a `ms`-millisecond timeout, clearing the timer on settlement.
 */
export const withTimeout = (promise, ms, message = 'Operation timed out.') =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });

/**
 * Create a serialized async execution queue: each enqueued operation waits for
 * the previous one to settle (regardless of success or failure) before starting.
 */
export const createSerialQueue = () => {
  let tail = Promise.resolve();
  return {
    enqueue(operation) {
      const queued = tail.catch(() => {}).then(operation);
      tail = queued;
      return queued;
    },
    drain() {
      return tail.then(
        () => undefined,
        () => undefined
      );
    },
  };
};

/**
 * Return a debounced wrapper around `fn` with a `.cancel()` method.
 */
export const debounce = (fn, ms) => {
  let timer = null;
  const wrapped = (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, ms);
  };
  wrapped.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return wrapped;
};
