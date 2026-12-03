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
  defaultTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
} = {}) => {
  let cachedHelperPath = null;
  let activeWatcher = null;
  let cuaCapabilityVerified = false;
  let cuaCapabilityPromise = null;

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
      const errText = String(parsed.error || `durango-snapshot ${args[0] ?? ''} failed.`);
      const error = new Error(errText);
      if (parsed.fallbackRecommended) error.fallbackRecommended = true;
      if (parsed.stale) error.stale = true;
      if (parsed.unsupported) error.unsupported = true;
      error.code = errText.toLowerCase().startsWith('scope-violation:') ? 'APP_SCOPE_DENIED' : 'HELPER_ERROR';
      throw error;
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
    return runRawCommand(args, opts);
  };

  const version = async (opts = {}) => {
    const res = await runCommand(['version'], { ...opts, skipCapabilityCheck: true });
    if (isCuaCapableVersion(res)) {
      cuaCapabilityVerified = true;
    }
    return res;
  };

  const displays = (opts = {}) => runCommand(['displays'], opts);

  const windows = ({ limit, app, timeoutMs, signal } = {}) => {
    const args = ['windows'];
    if (Number.isInteger(limit) && limit > 0) args.push('--limit', String(limit));
    if (typeof app === 'string' && app.trim()) args.push('--app', app.trim());
    return runCommand(args, { timeoutMs, signal });
  };

  const capture = ({ windowId, displayId, region, regionSpace, maxEdge, format, quality, out, timeoutMs, signal } = {}) => {
    const payload = { out };
    if (windowId !== undefined && windowId !== null) payload.windowId = windowId;
    if (displayId !== undefined && displayId !== null) payload.displayId = displayId;
    if (region) payload.region = region;
    if (regionSpace === 'global' || regionSpace === 'window') payload.regionSpace = regionSpace;
    if (Number.isFinite(maxEdge) && maxEdge > 0) payload.maxEdge = Math.round(maxEdge);
    if (format === 'jpeg' || format === 'png') payload.format = format;
    const normQuality = normalizeQuality(quality);
    if (normQuality !== undefined) payload.quality = normQuality;
    return runCommand(['capture', '--stdin-json'], {
      stdinJson: payload,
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
    timeoutMs,
    signal,
  } = {}) => {
    if (!Number.isInteger(pid) || pid <= 0) {
      return Promise.reject(new Error('ax requires a positive integer pid.'));
    }
    const args = ['ax', '--pid', String(pid)];
    if (windowId !== undefined && windowId !== null) args.push('--window-id', String(windowId));
    const boundsStr = formatBoundsArg(windowBounds);
    if (boundsStr) args.push('--window-bounds', boundsStr);
    if (typeof title === 'string' && title) args.push('--title', title);
    if (Number.isInteger(maxNodes) && maxNodes > 0) args.push('--max-nodes', String(maxNodes));
    if (Number.isInteger(maxDepth) && maxDepth > 0) args.push('--max-depth', String(maxDepth));
    if (Number.isInteger(deadlineMs) && deadlineMs > 0) args.push('--deadline-ms', String(deadlineMs));
    if (interactiveOnly === true) args.push('--interactive-only');
    return runCommand(args, {
      timeoutMs: timeoutMs ?? Math.max(deadlineMs + 1500, 4000),
      signal,
    });
  };

  const axAction = (
    { pid, windowId, windowBounds, title, path: axPath, expectedRole, expectedTitle, action },
    { timeoutMs, signal } = {}
  ) => {
    const payload = { pid, path: axPath, action };
    if (windowId !== undefined && windowId !== null) payload.windowId = windowId;
    if (windowBounds) payload.windowBounds = windowBounds;
    if (title) payload.title = title;
    if (expectedRole) payload.expectedRole = expectedRole;
    if (expectedTitle) payload.expectedTitle = expectedTitle;
    return runCommand(['ax-action', '--stdin-json'], {
      stdinJson: payload,
      timeoutMs,
      signal,
      allowNotOk: true,
    });
  };

  const axSetValue = (
    { pid, windowId, windowBounds, title, path: axPath, expectedRole, expectedTitle, value },
    { timeoutMs, signal } = {}
  ) => {
    const payload = { pid, path: axPath, value: String(value ?? '') };
    if (windowId !== undefined && windowId !== null) payload.windowId = windowId;
    if (windowBounds) payload.windowBounds = windowBounds;
    if (title) payload.title = title;
    if (expectedRole) payload.expectedRole = expectedRole;
    if (expectedTitle) payload.expectedTitle = expectedTitle;
    return runCommand(['ax-set-value', '--stdin-json'], {
      stdinJson: payload,
      timeoutMs,
      signal,
      allowNotOk: true,
    });
  };

  const axGetValue = (
    { pid, windowId, windowBounds, title, path: axPath, expectedRole, expectedTitle },
    { timeoutMs, signal } = {}
  ) => {
    const payload = { pid, path: axPath };
    if (windowId !== undefined && windowId !== null) payload.windowId = windowId;
    if (windowBounds) payload.windowBounds = windowBounds;
    if (title) payload.title = title;
    if (expectedRole) payload.expectedRole = expectedRole;
    if (expectedTitle) payload.expectedTitle = expectedTitle;
    return runCommand(['ax-get-value', '--stdin-json'], {
      stdinJson: payload,
      timeoutMs,
      signal,
      allowNotOk: true,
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
      timeoutMs,
      signal,
      gracefulTerminateMs,
    });
  };

  const app = (payload, { timeoutMs, signal } = {}) => {
    if (!payload || typeof payload !== 'object' || !payload.action) {
      return Promise.reject(new Error('app requires an `action` ("launch" | "focus" | "hide" | "focus-window").'));
    }
    return runCommand(['app', '--stdin-json'], {
      stdinJson: payload,
      timeoutMs,
      signal,
    });
  };

  const clipboardGet = (opts = {}) => runCommand(['clipboard-get'], opts);

  const clipboardSet = (text, { expectedChangeCount, timeoutMs, signal } = {}) => {
    const stdinJson = { text: String(text ?? '') };
    if (Number.isInteger(expectedChangeCount)) {
      stdinJson.expectedChangeCount = expectedChangeCount;
    }
    return runCommand(['clipboard-set', '--stdin-json'], {
      timeoutMs,
      signal,
      stdinJson,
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
    input,
    app,
    clipboardGet,
    clipboardSet,
    startTakeoverWatcher,
    stopTakeoverWatcher,
    getActiveWatcher: () => activeWatcher,
    dispose,
  };
};
