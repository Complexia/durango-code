import { spawn } from 'node:child_process';

export const DEFAULT_PROBE_FORCE_KILL_MS = 1500;
export const DEFAULT_PROBE_FALLBACK_MS = 1500;
export const DEFAULT_MAX_BUFFER = 1024 * 1024;
const GROUP_POLL_INTERVAL_MS = 25;

// Active short-lived CLI probe processes and process groups tracked for clean
// termination on app quit so orphaned wrapper/shell trees cannot survive exit.
const activeProbeEntries = new Set();
const pendingProbeShutdowns = new Set();

const trackProbeShutdown = (operation) => {
  let tracked;
  tracked = Promise.resolve(operation)
    .catch(() => {})
    .then(() => {
      pendingProbeShutdowns.delete(tracked);
    });
  pendingProbeShutdowns.add(tracked);
  return tracked;
};

export const getActiveProbeCount = () => activeProbeEntries.size;

export const isProcessGroupAlive = (pid, platform = process.platform) => {
  if (platform === 'win32' || typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    // EPERM means at least one process in the group still exists.
    return error?.code !== 'ESRCH';
  }
};

export const signalProcessGroup = (child, signal = 'SIGTERM', { pid, platform = process.platform } = {}) => {
  const targetPid = typeof pid === 'number' && pid > 0 ? pid : child?.pid;

  if (platform === 'win32') {
    if (typeof targetPid === 'number' && targetPid > 0) {
      try {
        const killer = spawn('taskkill', ['/pid', String(targetPid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.on('error', () => {
          try {
            child?.kill?.(signal);
          } catch {}
        });
        return true;
      } catch {
        // Fall through to direct child.kill().
      }
    }
    try {
      child?.kill?.(signal);
      return true;
    } catch (error) {
      return error?.code !== 'ESRCH';
    }
  }

  let groupSignaled = false;
  if (typeof targetPid === 'number' && targetPid > 0) {
    try {
      process.kill(-targetPid, signal);
      groupSignaled = true;
    } catch (error) {
      if (error?.code === 'ESRCH') {
        // Process group is gone; still check if an undetached child exists.
      }
    }
  }
  if (groupSignaled) return true;

  if (child && typeof child.kill === 'function') {
    try {
      const sent = child.kill(signal);
      if (sent === false && typeof targetPid === 'number' && targetPid > 0) {
        try {
          process.kill(targetPid, 0);
          return true;
        } catch (probeError) {
          return probeError?.code !== 'ESRCH';
        }
      }
      return true;
    } catch (error) {
      return error?.code !== 'ESRCH';
    }
  }

  return false;
};

/**
 * Terminates a child process and (on POSIX) its entire process group using
 * SIGTERM followed by SIGKILL escalation after a short grace period.
 */
export const terminateProcessGroup = (
  child,
  {
    pid,
    signal = 'SIGTERM',
    forceKillDelayMs = DEFAULT_PROBE_FORCE_KILL_MS,
    fallbackDelayMs = DEFAULT_PROBE_FALLBACK_MS,
    platform = process.platform,
  } = {}
) => {
  const targetPid = typeof pid === 'number' && pid > 0 ? pid : child?.pid;
  const childAlreadyClosed =
    !child ||
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined);

  if (childAlreadyClosed && !isProcessGroupAlive(targetPid, platform)) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    let forceTimer = null;
    let fallbackTimer = null;
    let pollTimer = null;
    let childExited = childAlreadyClosed;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (forceTimer) clearTimeout(forceTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (pollTimer) clearInterval(pollTimer);
      child?.removeListener?.('close', onChildDone);
      child?.removeListener?.('exit', onChildDone);
      child?.removeListener?.('error', onChildDone);
      resolve();
    };

    const checkDone = () => {
      if (settled) return;
      if (!childExited) return;
      if (platform !== 'win32' && isProcessGroupAlive(targetPid, platform)) {
        // Leader exited, but a descendant in the process group is still alive.
        if (!pollTimer) {
          pollTimer = setInterval(() => {
            if (!isProcessGroupAlive(targetPid, platform)) finish();
          }, GROUP_POLL_INTERVAL_MS);
        }
        return;
      }
      finish();
    };

    const onChildDone = () => {
      childExited = true;
      checkDone();
    };

    if (!childExited && child) {
      child.once?.('close', onChildDone);
      child.once?.('exit', onChildDone);
      child.once?.('error', onChildDone);
    }

    const escalate = () => {
      if (settled) return;
      const alive = signalProcessGroup(child, 'SIGKILL', { pid: targetPid, platform });
      if (!alive && (childExited || !isProcessGroupAlive(targetPid, platform))) {
        finish();
        return;
      }
      if (platform !== 'win32' && !pollTimer) {
        pollTimer = setInterval(() => {
          if (childExited && !isProcessGroupAlive(targetPid, platform)) finish();
        }, GROUP_POLL_INTERVAL_MS);
      }
      fallbackTimer = setTimeout(finish, Math.max(50, fallbackDelayMs));
    };

    const sentInitial = signalProcessGroup(child, signal, { pid: targetPid, platform });
    if (!sentInitial && childExited && !isProcessGroupAlive(targetPid, platform)) {
      finish();
      return;
    }

    if (signal === 'SIGKILL') {
      fallbackTimer = setTimeout(finish, Math.max(50, fallbackDelayMs));
      checkDone();
      return;
    }

    forceTimer = setTimeout(escalate, Math.max(10, forceKillDelayMs));
    checkDone();
  });
};

/**
 * Registers an externally spawned probe child (e.g. ACP probe or streaming
 * update shell) so app shutdown terminates its process group cleanly.
 * Returns an idempotent unregister callback.
 */
export const trackActiveProbeChild = (
  child,
  { forceKillDelayMs = DEFAULT_PROBE_FORCE_KILL_MS, onTerminate } = {}
) => {
  if (!child) return () => {};
  const entry = {
    child,
    pid: child.pid,
    terminate: (options = {}) => {
      const pid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : entry.pid;
      if (typeof onTerminate === 'function') {
        try {
          return Promise.resolve(onTerminate(options));
        } catch {}
      }
      return terminateProcessGroup(child, {
        pid,
        forceKillDelayMs: options.forceKillDelayMs ?? forceKillDelayMs,
      });
    },
  };
  activeProbeEntries.add(entry);

  const unregister = () => {
    activeProbeEntries.delete(entry);
    child.removeListener?.('close', unregister);
    child.removeListener?.('error', unregister);
  };

  child.once?.('spawn', () => {
    if (typeof child.pid === 'number' && child.pid > 0) entry.pid = child.pid;
  });
  child.once?.('close', unregister);
  child.once?.('error', unregister);
  return unregister;
};

/**
 * Terminates every in-flight probe subprocess (and its POSIX process group).
 * Safe to call repeatedly from before-quit / will-quit / updater teardown.
 */
export const disposeActiveProbeProcesses = ({ forceKillDelayMs = 800 } = {}) => {
  const entries = [...activeProbeEntries];
  if (entries.length === 0) return Promise.resolve();
  const terminations = entries.map((entry) => {
    activeProbeEntries.delete(entry);
    return trackProbeShutdown(entry.terminate({ forceKillDelayMs, reason: 'shutdown' }));
  });
  return Promise.all(terminations).then(() => {});
};

export const waitForPendingProbeShutdowns = async () => {
  while (pendingProbeShutdowns.size > 0) {
    await Promise.all([...pendingProbeShutdowns]);
  }
};

const createAbortError = (extra = {}) => {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  Object.assign(error, extra);
  return error;
};

/**
 * Process-group-aware replacement for `promisify(execFile)`.
 * Spawns POSIX children in their own process group (`detached: true`), tracks
 * them in the shared probe registry for app-quit cleanup, and kills the entire
 * process group with SIGTERM -> SIGKILL escalation on timeout, AbortSignal,
 * maxBuffer overflow, or app shutdown.
 */
export const execFileInProcessGroup = async (file, argsOrOptions, maybeOptions, hooks = {}) => {
  let args = [];
  let options = {};
  if (Array.isArray(argsOrOptions)) {
    args = argsOrOptions.map(String);
    options = maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {};
  } else if (argsOrOptions && typeof argsOrOptions === 'object') {
    options = argsOrOptions;
  }

  const {
    cwd,
    env,
    timeout = 0,
    maxBuffer = DEFAULT_MAX_BUFFER,
    encoding = 'utf8',
    killSignal = 'SIGTERM',
    signal,
    shell,
    windowsHide = true,
    windowsVerbatimArguments,
    forceKillDelayMs = DEFAULT_PROBE_FORCE_KILL_MS,
    fallbackDelayMs = DEFAULT_PROBE_FALLBACK_MS,
    sanitizeMisePath = true,
  } = options;

  const returnBuffer = encoding === null || encoding === 'buffer';
  const emptyOutput = returnBuffer ? Buffer.alloc(0) : '';

  if (signal?.aborted) {
    throw createAbortError({ killed: false, stdout: emptyOutput, stderr: emptyOutput });
  }

  let resolvedFile = String(file);
  let resolvedEnv = env ? { ...env } : { ...process.env };
  if (typeof hooks.prepareSpawn === 'function') {
    const prepared = await hooks.prepareSpawn({
      file: resolvedFile,
      args,
      env: resolvedEnv,
      sanitizeMisePath,
      shell,
    });
    if (prepared?.file) resolvedFile = prepared.file;
    if (prepared?.env) resolvedEnv = prepared.env;
  }

  if (signal?.aborted) {
    throw createAbortError({ killed: false, stdout: emptyOutput, stderr: emptyOutput });
  }

  const cmd = [resolvedFile, ...args].join(' ');
  const isWin = process.platform === 'win32';

  return new Promise((resolve, reject) => {
    const spawnOptions = {
      ...(cwd !== undefined ? { cwd } : {}),
      env: resolvedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !isWin,
      windowsHide,
      ...(shell !== undefined ? { shell } : {}),
      ...(windowsVerbatimArguments !== undefined ? { windowsVerbatimArguments } : {}),
    };

    let child;
    try {
      child = spawn(resolvedFile, args, spawnOptions);
    } catch (spawnError) {
      spawnError.cmd = cmd;
      spawnError.stdout = emptyOutput;
      spawnError.stderr = emptyOutput;
      reject(spawnError);
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLength = 0;
    let stderrLength = 0;
    let settled = false;
    let killed = false;
    let killReason = null;
    let maxBufferError = null;
    let timeoutTimer = null;
    let terminationPromise = null;
    let childPid = child.pid;

    child.once('spawn', () => {
      if (typeof child.pid === 'number' && child.pid > 0) {
        childPid = child.pid;
        if (killed) {
          signalProcessGroup(child, killSignal, { pid: childPid });
        }
      }
    });

    const formatOutput = (chunks) => {
      if (chunks.length === 0) return emptyOutput;
      const buf = Buffer.concat(chunks);
      return returnBuffer ? buf : buf.toString(encoding);
    };

    const cleanupListeners = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      signal?.removeEventListener('abort', onAbort);
      activeProbeEntries.delete(registryEntry);
    };

    const triggerTermination = (sigName, reason, overrideForceDelayMs) => {
      if (terminationPromise) return terminationPromise;
      killed = true;
      killReason = reason;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      const pid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : childPid;
      terminationPromise = terminateProcessGroup(child, {
        pid,
        signal: sigName,
        forceKillDelayMs: overrideForceDelayMs ?? forceKillDelayMs,
        fallbackDelayMs,
      }).finally(() => {
        if (settled) return;
        // If a detached grandchild escaped the process group while keeping
        // inherited stdio pipes open, destroy the pipe handles so the promise
        // still settles promptly instead of hanging forever.
        try {
          child.stdout?.destroy();
        } catch {}
        try {
          child.stderr?.destroy();
        } catch {}
        const fallbackSettleTimer = setTimeout(() => {
          if (settled) return;
          const stdout = formatOutput(stdoutChunks);
          const stderr = formatOutput(stderrChunks);
          if (killReason === 'abort' || signal?.aborted) {
            settle(
              createAbortError({
                killed: true,
                signal: child.signalCode || sigName,
                cmd,
                stdout,
                stderr,
              })
            );
            return;
          }
          if (killReason === 'maxBuffer' && maxBufferError) {
            maxBufferError.killed = true;
            maxBufferError.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
            maxBufferError.signal = child.signalCode || sigName;
            maxBufferError.cmd = cmd;
            maxBufferError.stdout = stdout;
            maxBufferError.stderr = stderr;
            settle(maxBufferError);
            return;
          }
          const error = new Error(
            killReason === 'shutdown'
              ? `Command terminated on shutdown: ${cmd}`
              : `Command timed out: ${cmd}`
          );
          error.killed = true;
          error.code = child.exitCode;
          error.signal = child.signalCode || sigName;
          error.cmd = cmd;
          error.stdout = stdout;
          error.stderr = stderr;
          if (killReason === 'timeout') error.timedOut = true;
          settle(error);
        }, 50);
        fallbackSettleTimer.unref?.();
      });
      return terminationPromise;
    };

    const registryEntry = {
      child,
      get pid() {
        return typeof child.pid === 'number' && child.pid > 0 ? child.pid : childPid;
      },
      terminate: ({ forceKillDelayMs: shutdownForceMs } = {}) =>
        triggerTermination(killSignal, 'shutdown', shutdownForceMs ?? 800),
    };
    activeProbeEntries.add(registryEntry);

    const onAbort = () => {
      void triggerTermination(killSignal, 'abort');
    };

    const settle = (error, result) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (error) reject(error);
      else resolve(result);
    };

    const onData = (streamName, chunk) => {
      if (maxBufferError) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (streamName === 'stdout') {
        if (maxBuffer > 0 && stdoutLength + buf.length > maxBuffer) {
          maxBufferError = new Error('stdout maxBuffer length exceeded');
          maxBufferError.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
          void triggerTermination(killSignal, 'maxBuffer');
          return;
        }
        stdoutLength += buf.length;
        stdoutChunks.push(buf);
      } else {
        if (maxBuffer > 0 && stderrLength + buf.length > maxBuffer) {
          maxBufferError = new Error('stderr maxBuffer length exceeded');
          maxBufferError.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
          void triggerTermination(killSignal, 'maxBuffer');
          return;
        }
        stderrLength += buf.length;
        stderrChunks.push(buf);
      }
    };

    child.stdout?.on('data', (chunk) => onData('stdout', chunk));
    child.stderr?.on('data', (chunk) => onData('stderr', chunk));

    child.on('error', (error) => {
      error.cmd = cmd;
      error.stdout = formatOutput(stdoutChunks);
      error.stderr = formatOutput(stderrChunks);
      settle(error);
    });

    child.on('close', async (code, processSignal) => {
      if (terminationPromise) {
        // Wait for process-group termination (including SIGKILL escalation if a
        // stubborn descendant survived leader exit) before settling.
        await terminationPromise;
      }
      const stdout = formatOutput(stdoutChunks);
      const stderr = formatOutput(stderrChunks);

      if (killReason === 'abort' || signal?.aborted) {
        settle(
          createAbortError({
            killed: true,
            signal: processSignal || killSignal,
            cmd,
            stdout,
            stderr,
          })
        );
        return;
      }

      if (killReason === 'maxBuffer' && maxBufferError) {
        maxBufferError.killed = true;
        maxBufferError.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        maxBufferError.signal = processSignal || killSignal;
        maxBufferError.cmd = cmd;
        maxBufferError.stdout = stdout;
        maxBufferError.stderr = stderr;
        settle(maxBufferError);
        return;
      }

      if (killReason === 'timeout' || killReason === 'shutdown') {
        const error = new Error(
          killReason === 'shutdown'
            ? `Command terminated on shutdown: ${cmd}`
            : `Command timed out: ${cmd}`
        );
        error.killed = true;
        error.code = code;
        error.signal = processSignal || killSignal;
        error.cmd = cmd;
        error.stdout = stdout;
        error.stderr = stderr;
        if (killReason === 'timeout') error.timedOut = true;
        settle(error);
        return;
      }

      if (code === 0 && !processSignal) {
        settle(null, { stdout, stderr });
        return;
      }

      const error = new Error(
        processSignal
          ? `Command was killed with ${processSignal}: ${cmd}`
          : `Command failed: ${cmd}`
      );
      error.killed = killed;
      error.code = code;
      error.signal = processSignal;
      error.cmd = cmd;
      error.stdout = stdout;
      error.stderr = stderr;
      settle(error);
    });

    if (timeout > 0) {
      timeoutTimer = setTimeout(() => {
        void triggerTermination(killSignal, 'timeout');
      }, timeout);
      timeoutTimer.unref?.();
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
};
