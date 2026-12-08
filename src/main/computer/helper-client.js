// Platform-agnostic driver adapter over the bundled `durango-snapshot` v2 helper.
// Speaks the exact JSON / `--stdin-json` / JSONL protocol with timeouts,
// takeover-watcher lifecycle management, cursor expectation tagging before
// synthetic mouse input, and injectable hooks for deterministic unit tests.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export const HELPER_NAME = 'durango-snapshot';
export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
export const DEFAULT_AX_DEADLINE_MS = 2_500;
export const DEFAULT_CAPTURE_TIMEOUT_MS = 15_000;
export const DEFAULT_MOUSE_THRESHOLD = 28;
export const DEFAULT_WATCHER_READY_TIMEOUT_MS = 2_000;
export const DEFAULT_INPUT_GRACEFUL_TERMINATE_MS = 150;
export const DEFAULT_DAEMON_IDLE_MS = 120_000;
export const DEFAULT_DAEMON_READY_TIMEOUT_MS = 2_500;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const CURSOR_EXPECT_PAD_MS = 450;
const ESC_SUPPRESS_PAD_MS = 500;

const normalizeQuality = (value) => {
  if (!Number.isFinite(value)) return undefined;
  const scaled = value > 1 && value <= 100 ? value / 100 : value;
  return Math.min(1, Math.max(0.05, Number(scaled)));
};

const isEscapeKeyPress = (payload) => {
  if (!payload || payload.op !== 'press') return false;
  const raw = String(payload.key ?? '').trim().toLowerCase();
  if (!raw) return false;
  if (raw === 'escape' || raw === 'esc') return true;
  const parts = raw.split('+').map((p) => p.trim()).filter(Boolean);
  const last = parts[parts.length - 1];
  return last === 'escape' || last === 'esc';
};

const createUnsupportedError = (platform) => {
  const error = new Error(
    `Computer Use requires macOS (current platform: ${platform}). Windows and Linux native drivers are not available yet.`
  );
  error.code = 'UNSUPPORTED_PLATFORM';
  return error;
};

const defaultResolveHelperPath = async () => {
  const candidates = [];
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, HELPER_NAME));
  }
  try {
    const electron = await import('electron');
    const appPath = electron?.app?.getAppPath?.();
    if (appPath) {
      candidates.push(path.join(appPath, 'native', 'snapshot-helper', 'build', HELPER_NAME));
    }
  } catch {
    // Plain Node (tests or CLI): resolve relative to cwd.
  }
  candidates.push(path.resolve(process.cwd(), 'native', 'snapshot-helper', 'build', HELPER_NAME));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
};

const defaultExecHelper = ({
  helperPath,
  args,
  stdinJson,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  signal,
  gracefulTerminateMs = 0,
}) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error('Helper command aborted.');
      abortErr.code = 'ABORTED';
      reject(abortErr);
      return;
    }

    const child = spawn(helperPath, args, {
      stdio: [stdinJson !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let settled = false;
    let pendingTerminateError = null;
    let escalationTimer = null;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (escalationTimer) clearTimeout(escalationTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(value);
    };

    const killImmediate = () => {
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch {
        // ignore
      }
    };

    const terminateChild = (error) => {
      if (settled) return;
      if (gracefulTerminateMs > 0 && child.exitCode === null) {
        if (pendingTerminateError) return;
        pendingTerminateError = error;
        try {
          child.kill('SIGTERM');
        } catch {
          killImmediate();
          finish(error);
          return;
        }
        escalationTimer = setTimeout(() => {
          killImmediate();
          finish(pendingTerminateError);
        }, gracefulTerminateMs);
        escalationTimer.unref?.();
        return;
      }
      killImmediate();
      finish(error);
    };

    const onAbort = () => {
      const abortErr = new Error('Helper command aborted.');
      abortErr.code = 'ABORTED';
      terminateChild(abortErr);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            const timeoutErr = new Error(`durango-snapshot timed out after ${timeoutMs}ms (${args[0] ?? 'command'}).`);
            timeoutErr.code = 'HELPER_TIMEOUT';
            terminateChild(timeoutErr);
          }, timeoutMs)
        : null;
    timer?.unref?.();

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_OUTPUT_BYTES) {
        killImmediate();
        finish(new Error('durango-snapshot output exceeded maximum buffer size.'));
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      stderrChunks.push(chunk);
    });

    child.on('error', (error) => {
      finish(pendingTerminateError ?? new Error(`Could not start durango-snapshot: ${error?.message ?? error}`));
    });

    child.on('close', (code) => {
      if (pendingTerminateError) {
        finish(pendingTerminateError);
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0 && !stdout.trim()) {
        finish(new Error(stderr || `durango-snapshot exited with code ${code}.`));
        return;
      }
      finish(null, { stdout, stderr, exitCode: code });
    });

    if (stdinJson !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(`${JSON.stringify(stdinJson)}\n`);
    }
  });

const defaultSpawnWatcher = ({ helperPath, args }) =>
  spawn(helperPath, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

const parseHelperJson = (raw, command) => {
  if (raw && typeof raw === 'object' && !('stdout' in raw)) {
    return raw;
  }
  const text = typeof raw === 'string' ? raw : String(raw?.stdout ?? '');
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const lastLine = lines[lines.length - 1];
  if (!lastLine) {
    const stderr = typeof raw === 'object' && raw?.stderr ? `: ${raw.stderr}` : '';
    throw new Error(`durango-snapshot (${command}) returned no JSON output${stderr}`);
  }
  try {
    return JSON.parse(lastLine);
  } catch (error) {
    throw new Error(`durango-snapshot (${command}) returned invalid JSON: ${error?.message ?? error}`);
  }
};

const formatBoundsArg = (bounds) => {
  if (!bounds) return null;
  if (Array.isArray(bounds) && bounds.length === 4) {
    return bounds.map((n) => Math.round(Number(n))).join(',');
  }
  if (typeof bounds === 'object') {
    const { x, y, width, height } = bounds;
    if ([x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n))) {
      return [x, y, width, height].map((n) => Math.round(n)).join(',');
    }
  }
  return null;
};

/**
 * Creates a native Computer Use helper client backed by `durango-snapshot` v2.
 * Supports dependency injection (`execHelper`, `spawnWatcher`, `resolveHelperPath`,
 * `platform`) so all protocol behavior can be tested without macOS or Electron.
 */
export const createHelperClient = ({
  platform = process.platform,
  resolveHelperPath = defaultResolveHelperPath,
  execHelper = null,
  spawnWatcher = null,
  spawnDaemon = null,
  enableDaemon = true,
  daemonIdleMs = DEFAULT_DAEMON_IDLE_MS,
  defaultTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
} = {}) => {
  let cachedHelperPath = null;
  let activeWatcher = null;
  let cuaCapabilityVerified = false;
  let cuaCapabilityPromise = null;
  let helperCapabilities = new Set();
  let daemonState = null;
  let daemonStartPromise = null;
  let daemonTakeoverCallbacks = null;
  let nextDaemonRpcId = 1;

  const assertSupported = () => {
    if (platform !== 'darwin') {
      throw createUnsupportedError(platform);
    }
  };

  const getHelperPath = async () => {
    if (execHelper) return cachedHelperPath ?? HELPER_NAME;
    if (cachedHelperPath && existsSync(cachedHelperPath)) return cachedHelperPath;
    const resolved = await resolveHelperPath();
    if (!resolved) {
      const error = new Error(
        'The durango-snapshot helper binary is not available in this build. Rebuild it with `bun run build:snapshot-helper`.'
      );
      error.code = 'HELPER_MISSING';
      throw error;
    }
    cachedHelperPath = resolved;
    return resolved;
  };

  const isCuaCapableVersion = (res) =>
    Boolean(
      res &&
        res.ok !== false &&
        Number(res.version) >= 2 &&
        Array.isArray(res.capabilities) &&
        res.capabilities.includes('cua')
    );

  const recordCapabilities = (res) => {
    if (Array.isArray(res?.capabilities)) {
      helperCapabilities = new Set(res.capabilities.filter((c) => typeof c === 'string'));
    }
  };

  const canUseDaemon = () =>
    Boolean(
      enableDaemon &&
        (spawnDaemon || !execHelper) &&
        helperCapabilities.has('daemon')
    );

  const buildHelperError = (parsed, command) => {
    const errText = String(parsed.error || `durango-snapshot ${command} failed.`);
    const error = new Error(errText);
    if (parsed.fallbackRecommended) error.fallbackRecommended = true;
    if (parsed.stale) error.stale = true;
    if (parsed.unsupported) error.unsupported = true;
    error.code = errText.toLowerCase().startsWith('scope-violation:') ? 'APP_SCOPE_DENIED' : 'HELPER_ERROR';
    return error;
  };

  const stopDaemon = () => {
    const current = daemonState;
    daemonState = null;
    if (!current) return;
    if (current.idleTimer) clearTimeout(current.idleTimer);
    current.stoppedIntentionally = true;
    for (const [, pending] of current.pending) {
      pending.finish(new Error('durango-snapshot daemon stopped.'));
    }
    current.pending.clear();
    current.rl?.close();
    try {
      current.child.stdin?.end?.();
    } catch {
      // ignore
    }
    try {
      if (current.child.exitCode === null || current.child.exitCode === undefined) {
        current.child.kill?.('SIGTERM');
      }
    } catch {
      // ignore
    }
  };

  const resetDaemonIdleTimer = (state) => {
    if (!state || daemonIdleMs <= 0) return;
    if (state.idleTimer) clearTimeout(state.idleTimer);
    if (state.takeoverActive || state.pending.size > 0) {
      state.idleTimer = null;
      return;
    }
    state.idleTimer = setTimeout(() => {
      if (daemonState === state && !state.takeoverActive && state.pending.size === 0) {
        stopDaemon();
      }
    }, daemonIdleMs);
    state.idleTimer.unref?.();
  };

  const ensureDaemon = async ({ signal } = {}) => {
    if (daemonState && daemonState.alive) return daemonState;
    if (daemonStartPromise) return daemonStartPromise;
    daemonStartPromise = (async () => {
      const helperPath = await getHelperPath();
      const args = ['serve', '--parent-pid', String(process.pid)];
      const launcher = spawnDaemon ?? defaultSpawnWatcher;
      const child = launcher({ helperPath, args });
      const pending = new Map();
      const rl = child.stdout ? readline.createInterface({ input: child.stdout }) : null;
      const state = {
        child,
        rl,
        pending,
        alive: true,
        ready: false,
        stoppedIntentionally: false,
        takeoverActive: false,
        idleTimer: null,
      };

      const failAllPending = (err) => {
        for (const [, entry] of [...pending.entries()]) {
          entry.finish(err);
        }
        pending.clear();
      };

      await new Promise((resolve, reject) => {
        let settled = false;
        const finishReady = (err) => {
          if (settled) return;
          settled = true;
          if (readyTimer) clearTimeout(readyTimer);
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
          if (err) {
            state.alive = false;
            state.stoppedIntentionally = true;
            rl?.close();
            try {
              child.kill?.();
            } catch {
              // ignore
            }
            reject(err);
          } else {
            state.ready = true;
            resolve();
          }
        };

        const onAbort = () => {
          const err = new Error('Daemon startup aborted.');
          err.code = 'ABORTED';
          finishReady(err);
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        const readyTimer = setTimeout(() => {
          const err = new Error(`durango-snapshot daemon did not report ready within ${DEFAULT_DAEMON_READY_TIMEOUT_MS}ms.`);
          err.code = 'DAEMON_START_TIMEOUT';
          finishReady(err);
        }, DEFAULT_DAEMON_READY_TIMEOUT_MS);
        readyTimer.unref?.();

        rl?.on('line', (line) => {
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            return;
          }
          if (msg?.event === 'ready') {
            recordCapabilities(msg);
            finishReady(null);
            return;
          }
          if (msg?.event === 'takeover') {
            daemonTakeoverCallbacks?.onTakeover?.(msg.reason || 'user', msg);
            return;
          }
          if (msg && msg.id !== undefined) {
            const entry = pending.get(msg.id);
            if (entry) {
              pending.delete(msg.id);
              entry.finish(null, msg);
              resetDaemonIdleTimer(state);
            }
          }
        });

        child.stdin?.on?.('error', () => {});
        child.on?.('error', (error) => {
          state.alive = false;
          rl?.close();
          if (daemonState === state) daemonState = null;
          const err = new Error(`durango-snapshot daemon error: ${error?.message ?? error}`);
          if (!settled) {
            finishReady(err);
          } else {
            failAllPending(err);
            if (state.takeoverActive && !state.stoppedIntentionally) {
              state.takeoverActive = false;
              daemonTakeoverCallbacks?.onLost?.(`error: ${error?.message ?? error}`);
            }
          }
        });
        child.on?.('exit', (code, sig) => {
          state.alive = false;
          rl?.close();
          if (daemonState === state) daemonState = null;
          const reason = `exit (code=${code ?? 'null'}, signal=${sig ?? 'null'})`;
          const err = new Error(`durango-snapshot daemon exited (${reason}).`);
          if (!settled) {
            finishReady(err);
          } else {
            failAllPending(err);
            if (state.takeoverActive && !state.stoppedIntentionally) {
              state.takeoverActive = false;
              daemonTakeoverCallbacks?.onLost?.(reason);
            }
          }
        });
      });

      daemonState = state;
      resetDaemonIdleTimer(state);
      return state;
    })().finally(() => {
      daemonStartPromise = null;
    });
    return daemonStartPromise;
  };

  const callDaemon = async (
    cmd,
    payload = {},
    { timeoutMs = defaultTimeoutMs, signal, allowNotOk = false, terminateOnAbort = false } = {}
  ) => {
    const state = await ensureDaemon({ signal });
    if (signal?.aborted) {
      const abortErr = new Error('Helper command aborted.');
      abortErr.code = 'ABORTED';
      throw abortErr;
    }
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
    const id = nextDaemonRpcId++;
    const raw = await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        state.pending.delete(id);
        resetDaemonIdleTimer(state);
        if (err) reject(err);
        else resolve(value);
      };
      const onAbort = () => {
        const abortErr = new Error('Helper command aborted.');
        abortErr.code = 'ABORTED';
        if (terminateOnAbort) {
          stopDaemon();
        }
        finish(abortErr);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const timeoutErr = new Error(`durango-snapshot timed out after ${timeoutMs}ms (${cmd}).`);
              timeoutErr.code = 'HELPER_TIMEOUT';
              finish(timeoutErr);
            }, timeoutMs)
          : null;
      timer?.unref?.();

      state.pending.set(id, { finish });
      try {
        state.child.stdin.write(`${JSON.stringify({ id, cmd, payload })}\n`);
      } catch (err) {
        finish(new Error(`Could not write to durango-snapshot daemon: ${err?.message ?? err}`));
      }
    });
    if (raw.ok === false && !allowNotOk) {
      throw buildHelperError(raw, cmd);
    }
    return raw;
  };

  const runRawCommand = async (
    args,
    { stdinJson, timeoutMs = defaultTimeoutMs, signal, allowNotOk = false, gracefulTerminateMs = 0 } = {}
  ) => {
    assertSupported();
    const helperPath = await getHelperPath();
    const runner = execHelper ?? defaultExecHelper;
    const raw = await runner({ helperPath, args, stdinJson, timeoutMs, signal, gracefulTerminateMs });
    const parsed = parseHelperJson(raw, args[0] ?? 'unknown');
    if (parsed.ok === false && !allowNotOk) {
      throw buildHelperError(parsed, args[0] ?? 'unknown');
    }
    return parsed;
  };

  const ensureCuaCapabilities = async ({ signal } = {}) => {
    if (cuaCapabilityVerified) return;
    if (!cuaCapabilityPromise) {
      cuaCapabilityPromise = (async () => {
        const res = await runRawCommand(['version'], {
          timeoutMs: Math.min(defaultTimeoutMs, 5_000),
          signal,
        });
        if (!isCuaCapableVersion(res)) {
          const ver = res?.version ?? 'unknown';
          const error = new Error(
            `The durango-snapshot helper binary is outdated (version ${ver}; requires version >= 2 with "cua" capability). Rebuild it with \`bun run build:snapshot-helper\` or update Durango Code.`
          );
          error.code = 'HELPER_OUTDATED';
          throw error;
        }
        recordCapabilities(res);
        cuaCapabilityVerified = true;
      })().finally(() => {
        if (!cuaCapabilityVerified) cuaCapabilityPromise = null;
      });
    }
    await cuaCapabilityPromise;
  };

  const runCommand = async (args, opts = {}) => {
    assertSupported();
    if (!opts.skipCapabilityCheck) {
      await ensureCuaCapabilities({ signal: opts.signal });
    }
    if (opts.daemonCmd && canUseDaemon()) {
      try {
        return await callDaemon(opts.daemonCmd, opts.daemonPayload ?? opts.stdinJson ?? {}, {
          timeoutMs: opts.timeoutMs,
          signal: opts.signal,
          allowNotOk: opts.allowNotOk,
          terminateOnAbort: opts.terminateOnAbort === true,
        });
      } catch (err) {
        if (err?.code === 'ABORTED' || err?.code === 'APP_SCOPE_DENIED' || err?.code === 'HELPER_ERROR') {
          throw err;
        }
        // Daemon failed to start or crashed; fall back seamlessly to one-shot CLI spawn.
      }
    }
    return runRawCommand(args, opts);
  };

  const version = async (opts = {}) => {
    const res = await runCommand(['version'], { ...opts, skipCapabilityCheck: true });
    if (isCuaCapableVersion(res)) {
      recordCapabilities(res);
      cuaCapabilityVerified = true;
    }
    return res;
  };

  const displays = (opts = {}) =>
    runCommand(['displays'], { ...opts, daemonCmd: 'displays', daemonPayload: {} });

  const windows = ({ limit, app, timeoutMs, signal } = {}) => {
    const args = ['windows'];
    const daemonPayload = {};
    if (Number.isInteger(limit) && limit > 0) {
      args.push('--limit', String(limit));
      daemonPayload.limit = limit;
    }
    if (typeof app === 'string' && app.trim()) {
      args.push('--app', app.trim());
      daemonPayload.app = app.trim();
    }
    return runCommand(args, { timeoutMs, signal, daemonCmd: 'windows', daemonPayload });
  };

  const capture = ({
    windowId,
    displayId,
    region,
    regionSpace,
    maxEdge,
    format,
    quality,
    out,
    inlineBase64,
    maxAgeMs,
    timeoutMs,
    signal,
  } = {}) => {
    const payload = {};
    if (out) payload.out = out;
    if (inlineBase64 === true) payload.inlineBase64 = true;
    if (Number.isFinite(maxAgeMs) && maxAgeMs >= 0) payload.maxAgeMs = Math.round(maxAgeMs);
    if (windowId !== undefined && windowId !== null) payload.windowId = windowId;
    if (displayId !== undefined && displayId !== null) payload.displayId = displayId;
    if (region) payload.region = region;
    if (regionSpace === 'global' || regionSpace === 'window' || regionSpace === 'display') {
      payload.regionSpace = regionSpace;
    }
    if (Number.isFinite(maxEdge) && maxEdge > 0) payload.maxEdge = Math.round(maxEdge);
    if (format === 'jpeg' || format === 'png') payload.format = format;
    const normQuality = normalizeQuality(quality);
    if (normQuality !== undefined) payload.quality = normQuality;
    return runCommand(['capture', '--stdin-json'], {
      stdinJson: payload,
      daemonCmd: 'capture',
      daemonPayload: payload,
      timeoutMs: timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS,
      signal,
    });
  };

  const ax = ({
    pid,
    windowId,
    windowBounds,
    title,
    maxNodes = 2000,
    maxDepth = 40,
    deadlineMs = DEFAULT_AX_DEADLINE_MS,
    interactiveOnly = false,
    visibleOnly = false,
    includePopups = true,
    timeoutMs,
    signal,
  } = {}) => {
    if (!Number.isInteger(pid) || pid <= 0) {
      return Promise.reject(new Error('ax requires a positive integer pid.'));
    }
    const args = ['ax', '--pid', String(pid)];
    const daemonPayload = { pid, maxNodes, maxDepth, deadlineMs, interactiveOnly: interactiveOnly === true };
    if (windowId !== undefined && windowId !== null) {
      args.push('--window-id', String(windowId));
      daemonPayload.windowId = windowId;
    }
    const boundsStr = formatBoundsArg(windowBounds);
    if (boundsStr) {
      args.push('--window-bounds', boundsStr);
      daemonPayload.windowBounds = windowBounds;
    }
    if (typeof title === 'string' && title) {
      args.push('--title', title);
      daemonPayload.title = title;
    }
    if (Number.isInteger(maxNodes) && maxNodes > 0) args.push('--max-nodes', String(maxNodes));
    if (Number.isInteger(maxDepth) && maxDepth > 0) args.push('--max-depth', String(maxDepth));
    if (Number.isInteger(deadlineMs) && deadlineMs > 0) args.push('--deadline-ms', String(deadlineMs));
    if (interactiveOnly === true) args.push('--interactive-only');
    if (visibleOnly === true) {
      args.push('--visible-only');
      daemonPayload.visibleOnly = true;
    }
    if (includePopups === false) {
      args.push('--no-popups');
      daemonPayload.includePopups = false;
    } else {
      daemonPayload.includePopups = true;
    }
    return runCommand(args, {
      daemonCmd: 'ax',
      daemonPayload,
      timeoutMs: timeoutMs ?? Math.max(deadlineMs + 1500, 4000),
      signal,
    });
  };

  const buildAxTargetPayload = ({
    handleId,
    pid,
    windowId,
    windowBounds,
    title,
    path: axPath,
    expectedRole,
    expectedTitle,
    allowedApps,
  }) => {
    const payload = { pid, path: axPath };
    if (Number.isInteger(handleId) && handleId > 0) payload.handleId = handleId;
    if (windowId !== undefined && windowId !== null) payload.windowId = windowId;
    if (windowBounds) payload.windowBounds = windowBounds;
    if (title) payload.title = title;
    if (expectedRole) payload.expectedRole = expectedRole;
    if (expectedTitle) payload.expectedTitle = expectedTitle;
    if (Array.isArray(allowedApps) && allowedApps.length > 0) payload.allowedApps = allowedApps;
    return payload;
  };

  const axAction = (target, { timeoutMs, signal } = {}) => {
    const payload = { ...buildAxTargetPayload(target), action: target.action };
    return runCommand(['ax-action', '--stdin-json'], {
      stdinJson: payload,
      daemonCmd: 'ax-action',
      daemonPayload: payload,
      timeoutMs,
      signal,
      allowNotOk: true,
    });
  };

  const axSetValue = (target, { timeoutMs, signal } = {}) => {
    const payload = { ...buildAxTargetPayload(target), value: String(target.value ?? '') };
    return runCommand(['ax-set-value', '--stdin-json'], {
      stdinJson: payload,
      daemonCmd: 'ax-set-value',
      daemonPayload: payload,
      timeoutMs,
      signal,
      allowNotOk: true,
    });
  };

  const axGetValue = (target, { timeoutMs, signal } = {}) => {
    const payload = buildAxTargetPayload(target);
    return runCommand(['ax-get-value', '--stdin-json'], {
      stdinJson: payload,
      daemonCmd: 'ax-get-value',
      daemonPayload: payload,
      timeoutMs,
      signal,
      allowNotOk: true,
    });
  };

  const axScrollIntoView = (target, { timeoutMs, signal } = {}) => {
    const payload = buildAxTargetPayload(target);
    return runCommand(['ax-scroll-into-view', '--stdin-json'], {
      stdinJson: payload,
      daemonCmd: 'ax-scroll-into-view',
      daemonPayload: payload,
      timeoutMs,
      signal,
      allowNotOk: true,
    });
  };

  const ocr = ({ windowId, displayId, region, regionSpace, fast = true, maxAgeMs = 250, timeoutMs, signal } = {}) => {
    const payload = { fast: fast !== false };
    if (windowId !== undefined && windowId !== null) payload.windowId = windowId;
    if (displayId !== undefined && displayId !== null) payload.displayId = displayId;
    if (region) payload.region = region;
    if (regionSpace === 'global' || regionSpace === 'window' || regionSpace === 'display') {
      payload.regionSpace = regionSpace;
    }
    if (Number.isFinite(maxAgeMs) && maxAgeMs >= 0) payload.maxAgeMs = Math.round(maxAgeMs);
    return runCommand(['ocr', '--stdin-json'], {
      stdinJson: payload,
      daemonCmd: 'ocr',
      daemonPayload: payload,
      timeoutMs: timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS,
      signal,
    });
  };

  const menu = ({ pid, bundleId, name, path: menuPath, allowedApps, timeoutMs, signal } = {}) => {
    if (!Array.isArray(menuPath) || menuPath.length === 0) {
      return Promise.reject(new Error('menu requires a non-empty `path` array (e.g. ["File", "Save"]).'));
    }
    const payload = { path: menuPath.map((s) => String(s)) };
    if (Number.isInteger(pid) && pid > 0) payload.pid = pid;
    if (bundleId) payload.bundleId = bundleId;
    if (name) payload.name = name;
    if (Array.isArray(allowedApps) && allowedApps.length > 0) payload.allowedApps = allowedApps;
    return runCommand(['menu', '--stdin-json'], {
      stdinJson: payload,
      daemonCmd: 'menu',
      daemonPayload: payload,
      timeoutMs,
      signal,
    });
  };

  const selectFile = ({ paths, pid, windowId, allowedApps, timeoutMs, signal } = {}) => {
    const list = Array.isArray(paths) ? paths.filter(Boolean).map(String) : [];
    if (list.length === 0) {
      return Promise.reject(new Error('selectFile requires at least one file path.'));
    }
    const payload = { paths: list };
    if (Number.isInteger(pid) && pid > 0) payload.pid = pid;
    if (Number.isInteger(windowId) && windowId > 0) payload.windowId = windowId;
    if (Array.isArray(allowedApps) && allowedApps.length > 0) payload.allowedApps = allowedApps;
    return runCommand(['select-file', '--stdin-json'], {
      stdinJson: payload,
      daemonCmd: 'select-file',
      daemonPayload: payload,
      timeoutMs: timeoutMs ?? Math.max(defaultTimeoutMs, 15_000),
      signal,
    });
  };

  const prepareWatcherForInput = (payload) => {
    if (!activeWatcher || !activeWatcher.isRunning()) return;
    const now = Date.now();
    if (payload.op === 'click' || payload.op === 'move' || payload.op === 'scroll') {
      if (Number.isFinite(payload.x) && Number.isFinite(payload.y)) {
        activeWatcher.expect({ x: payload.x, y: payload.y, untilMs: now + CURSOR_EXPECT_PAD_MS });
      }
    } else if (payload.op === 'drag') {
      const dur = Number.isFinite(payload.durationMs) ? payload.durationMs : 300;
      if (Number.isFinite(payload.fromX) && Number.isFinite(payload.fromY)) {
        activeWatcher.expect({ x: payload.fromX, y: payload.fromY, untilMs: now + dur + CURSOR_EXPECT_PAD_MS });
      }
      if (Number.isFinite(payload.toX) && Number.isFinite(payload.toY)) {
        activeWatcher.expect({ x: payload.toX, y: payload.toY, untilMs: now + dur + CURSOR_EXPECT_PAD_MS });
      }
    } else if (isEscapeKeyPress(payload)) {
      activeWatcher.suppressEsc(now + ESC_SUPPRESS_PAD_MS);
    }
  };

  const input = (payload, { timeoutMs, signal, gracefulTerminateMs = DEFAULT_INPUT_GRACEFUL_TERMINATE_MS } = {}) => {
    if (!payload || typeof payload !== 'object' || !payload.op) {
      return Promise.reject(new Error('input requires an `op` payload.'));
    }
    prepareWatcherForInput(payload);
    return runCommand(['input', '--stdin-json'], {
      stdinJson: payload,
      daemonCmd: 'input',
      daemonPayload: payload,
      timeoutMs,
      signal,
      gracefulTerminateMs,
      terminateOnAbort: payload.op === 'drag',
    });
  };

  const inputBatch = ({ steps, allowedApps } = {}, { timeoutMs, signal } = {}) => {
    if (!Array.isArray(steps) || steps.length === 0) {
      return Promise.reject(new Error('inputBatch requires a non-empty `steps` array.'));
    }
    for (const step of steps) {
      if (step && typeof step === 'object') {
        prepareWatcherForInput(step);
      }
    }
    const payload = {
      steps,
      ...(Array.isArray(allowedApps) && allowedApps.length > 0 ? { allowedApps } : {}),
    };
    return runCommand(['input-batch', '--stdin-json'], {
      stdinJson: payload,
      daemonCmd: 'input-batch',
      daemonPayload: payload,
      timeoutMs: timeoutMs ?? Math.max(defaultTimeoutMs, 15_000),
      signal,
    });
  };

  const app = (payload, { timeoutMs, signal } = {}) => {
    if (!payload || typeof payload !== 'object' || !payload.action) {
      return Promise.reject(new Error('app requires an `action` ("launch" | "focus" | "hide" | "focus-window").'));
    }
    return runCommand(['app', '--stdin-json'], {
      stdinJson: payload,
      daemonCmd: 'app',
      daemonPayload: payload,
      timeoutMs,
      signal,
    });
  };

  const clipboardGet = (opts = {}) =>
    runCommand(['clipboard-get'], { ...opts, daemonCmd: 'clipboard-get', daemonPayload: {} });

  const clipboardSet = (text, { expectedChangeCount, timeoutMs, signal } = {}) => {
    const stdinJson = { text: String(text ?? '') };
    if (Number.isInteger(expectedChangeCount)) {
      stdinJson.expectedChangeCount = expectedChangeCount;
    }
    return runCommand(['clipboard-set', '--stdin-json'], {
      timeoutMs,
      signal,
      stdinJson,
      daemonCmd: 'clipboard-set',
      daemonPayload: stdinJson,
    });
  };

  const stopTakeoverWatcher = () => {
    const current = activeWatcher;
    activeWatcher = null;
    if (current) current.stop();
  };

  const startTakeoverWatcher = async ({
    parentPid = process.pid,
    mouseThreshold = DEFAULT_MOUSE_THRESHOLD,
    readyTimeoutMs = DEFAULT_WATCHER_READY_TIMEOUT_MS,
    onTakeover,
    onError,
    onExit,
    onLost,
    signal,
  } = {}) => {
    assertSupported();
    await ensureCuaCapabilities({ signal });
    stopTakeoverWatcher();

    // Fast path: run takeover monitoring inside the resident daemon (0ms spawn!).
    if (canUseDaemon()) {
      try {
        const state = await ensureDaemon({ signal });
        daemonTakeoverCallbacks = { onTakeover, onLost };
        await callDaemon(
          'takeover-start',
          { mouseThreshold: Math.round(mouseThreshold) },
          { timeoutMs: readyTimeoutMs, signal }
        );
        state.takeoverActive = true;
        let running = true;
        const handle = {
          expect({ x, y, untilMs }) {
            if (!running || !state.alive || !state.child.stdin || state.child.stdin.destroyed) return false;
            try {
              const id = nextDaemonRpcId++;
              state.child.stdin.write(
                `${JSON.stringify({ id, cmd: 'takeover-expect', payload: { x, y, untilMs } })}\n`
              );
              return true;
            } catch {
              return false;
            }
          },
          suppressEsc(untilMs) {
            if (!running || !state.alive || !state.child.stdin || state.child.stdin.destroyed) return false;
            try {
              const id = nextDaemonRpcId++;
              state.child.stdin.write(
                `${JSON.stringify({ id, cmd: 'takeover-suppress-esc', payload: { untilMs } })}\n`
              );
              return true;
            } catch {
              return false;
            }
          },
          stop() {
            if (!running) return;
            running = false;
            state.takeoverActive = false;
            daemonTakeoverCallbacks = null;
            if (state.alive && state.child.stdin && !state.child.stdin.destroyed) {
              try {
                const id = nextDaemonRpcId++;
                state.child.stdin.write(`${JSON.stringify({ id, cmd: 'takeover-stop', payload: {} })}\n`);
              } catch {
                // ignore
              }
            }
            resetDaemonIdleTimer(state);
            if (activeWatcher === handle) activeWatcher = null;
          },
          isRunning() {
            return running && state.alive;
          },
        };
        activeWatcher = handle;
        return handle;
      } catch (err) {
        if (err?.code === 'ABORTED') throw err;
        // Fall through to standalone watch-takeover process if daemon failed.
      }
    }

    const helperPath = await getHelperPath();
    const args = ['watch-takeover', '--parent-pid', String(parentPid)];
    if (Number.isFinite(mouseThreshold) && mouseThreshold > 0) {
      args.push('--mouse-threshold', String(Math.round(mouseThreshold)));
    }
    const launcher = spawnWatcher ?? defaultSpawnWatcher;
    const child = launcher({ helperPath, args });
    let running = true;
    let ready = false;
    let stoppedIntentionally = false;
    let lostNotified = false;

    const notifyLost = (reason) => {
      if (stoppedIntentionally || lostNotified || !ready) return;
      lostNotified = true;
      onLost?.(reason);
    };

    const handle = {
      expect({ x, y, untilMs }) {
        if (!running || !child.stdin || child.stdin.destroyed) return false;
        try {
          child.stdin.write(`${JSON.stringify({ expect: { x, y, untilMs } })}\n`);
          return true;
        } catch {
          return false;
        }
      },
      suppressEsc(untilMs) {
        if (!running || !child.stdin || child.stdin.destroyed) return false;
        try {
          child.stdin.write(`${JSON.stringify({ suppressEscUntilMs: untilMs })}\n`);
          return true;
        } catch {
          return false;
        }
      },
      stop() {
        stoppedIntentionally = true;
        if (!running) return;
        running = false;
        rl?.close();
        try {
          child.stdin?.end?.();
        } catch {
          // ignore
        }
        try {
          if (child.exitCode === null || child.exitCode === undefined) child.kill?.();
        } catch {
          // ignore
        }
        if (activeWatcher === handle) activeWatcher = null;
      },
      isRunning() {
        return running;
      },
    };

    const rl = child.stdout ? readline.createInterface({ input: child.stdout }) : null;

    await new Promise((resolve, reject) => {
      let settled = false;
      const finishReady = (err) => {
        if (settled) return;
        settled = true;
        if (readyTimer) clearTimeout(readyTimer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        if (err) {
          handle.stop();
          reject(err);
        } else {
          ready = true;
          resolve();
        }
      };

      const onAbort = () => {
        const err = new Error('Takeover watcher startup was aborted.');
        err.code = 'ABORTED';
        finishReady(err);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      const readyTimer =
        readyTimeoutMs > 0
          ? setTimeout(() => {
              const err = new Error(`Takeover watcher did not report ready within ${readyTimeoutMs}ms.`);
              err.code = 'TAKEOVER_WATCHER_FAILED';
              finishReady(err);
            }, readyTimeoutMs)
          : null;

      rl?.on('line', (line) => {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg?.event === 'ready') {
          finishReady(null);
          return;
        }
        if (msg?.event === 'takeover' && typeof onTakeover === 'function') {
          onTakeover(msg.reason || 'user', msg);
        }
      });

      child.stdin?.on?.('error', () => {});
      child.on?.('error', (error) => {
        running = false;
        rl?.close();
        if (activeWatcher === handle) activeWatcher = null;
        if (!settled) {
          const err = new Error(`Takeover watcher failed to start: ${error?.message ?? error}`);
          err.code = 'TAKEOVER_WATCHER_FAILED';
          finishReady(err);
        } else {
          notifyLost(`error: ${error?.message ?? error}`);
        }
        onError?.(error);
      });
      child.on?.('exit', (code, sig) => {
        running = false;
        rl?.close();
        if (activeWatcher === handle) activeWatcher = null;
        if (!settled) {
          const err = new Error(
            `Takeover watcher exited before ready (code=${code ?? 'null'}, signal=${sig ?? 'null'}).`
          );
          err.code = 'TAKEOVER_WATCHER_FAILED';
          finishReady(err);
        } else {
          notifyLost(`exit (code=${code ?? 'null'}, signal=${sig ?? 'null'})`);
        }
        onExit?.(code, sig);
      });
    });

    activeWatcher = handle;
    return handle;
  };

  const dispose = () => {
    stopTakeoverWatcher();
    stopDaemon();
  };

  return {
    platform,
    supported: platform === 'darwin',
    version,
    displays,
    windows,
    capture,
    ax,
    axAction,
    axSetValue,
    axGetValue,
    axScrollIntoView,
    ocr,
    input,
    inputBatch,
    app,
    menu,
    selectFile,
    clipboardGet,
    clipboardSet,
    startTakeoverWatcher,
    stopTakeoverWatcher,
    getActiveWatcher: () => activeWatcher,
    isDaemonRunning: () => Boolean(daemonState?.alive),
    getCapabilities: () => [...helperCapabilities],
    dispose,
  };
};
