import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { killAgentChild, trackAgentShutdown } from './run-registry.js';
import { spawnInShell } from './shell-env.js';
import { ANTIGRAVITY_SESSION_CLOSE_TIMEOUT_MS, closeAntigravitySession } from './antigravity-protocol.js';

// Persistent per-thread `agy acp` session pool with shared `--process-per-session`
// router multiplexing.
//
// `agy` is a large standalone binary (~200 MB); cold-starting it and running
// `session/load` on every turn wastes seconds and replays the whole history
// over stdio just to discard it. Keeping the live ACP session warm per thread
// lets follow-up turns skip initialize + session/load completely, switch
// model/mode in-session, and use graceful `session/cancel` on Stop.
//
// When `--process-per-session` is enabled, compatible threads (matching CLI
// flags and spawn environment) multiplex over a single shared front router
// process while `agy` still isolates each session in its own worker process.
// Stopping, evicting, or closing one thread sends `session/close` for that
// session only without disrupting sibling threads on the same router.
//
// Each warm entry also owns its `orionMcp` bridge lease so the MCP connection
// registered at `session/new` / `session/resume` stays valid across turns, and
// recycles automatically after being idle or when the thread/app shuts down.

export const ANTIGRAVITY_SESSION_IDLE_MS = 10 * 60 * 1000;
export const MAX_IDLE_ANTIGRAVITY_SESSIONS = 3;

const defaultSpawnProcess = ({ commandArgs, cwd, env }) =>
  spawnInShell(commandArgs, {
    cwd,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', ...(env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  }, spawn);

// envKey: what of the spawn environment must match to reuse a warm process
// (the run's DURANGO_MODEL and AGY_CLI_AUTO_COMPACT_OVERRIDE), since a running
// process keeps its environment.
// agent & additionalDirectories are also included explicitly so a thread with
// custom per-project / per-thread overrides never reuses a warm ACP worker
// spawned or initialized with different agent / workspace directory roots.
const signatureFor = ({ cwd, accessMode, commandArgs, mcpKey, envKey, agent, additionalDirectories }) =>
  JSON.stringify([
    cwd || '',
    accessMode || '',
    commandArgs || [],
    mcpKey || '',
    envKey || '',
    typeof agent === 'string' ? agent : '',
    Array.isArray(additionalDirectories) ? additionalDirectories : [],
  ]);

// Shared `--process-per-session` router key: only process-level launch
// invariants belong here. Per-session properties (`cwd`, `mcpKey`,
// `additionalDirectories`, `sessionId`) travel over ACP RPCs.
const routerSignatureFor = ({ commandArgs, envKey, agent }) =>
  JSON.stringify([
    commandArgs || [],
    envKey || '',
    typeof agent === 'string' ? agent : '',
  ]);

const supportsSharedRouter = (commandArgs) =>
  Array.isArray(commandArgs) && commandArgs.includes('--process-per-session');

export const createAntigravitySessionManager = ({
  spawnProcess = defaultSpawnProcess,
  terminateProcess = killAgentChild,
  trackShutdown = trackAgentShutdown,
  idleTimeoutMs = ANTIGRAVITY_SESSION_IDLE_MS,
  maxIdleSessions = MAX_IDLE_ANTIGRAVITY_SESSIONS,
  sessionCloseTimeoutMs = ANTIGRAVITY_SESSION_CLOSE_TIMEOUT_MS,
} = {}) => {
  /** @type {Map<string, any>} */
  const sessions = new Map();
  /** @type {Set<any>} */
  const retiringEntries = new Set();
  /** @type {Map<string, any>} */
  const routers = new Map();
  /** @type {Set<Promise<void>>} */
  const pendingDestroys = new Set();
  /** @type {Map<string, Set<{ promise: Promise<void>, entry: any }>>} */
  const pendingCloses = new Map();
  /** @type {Set<string>} */
  const cleanupReservedSessionIds = new Set();
  let shuttingDown = false;

  const allLiveEntries = () => {
    if (retiringEntries.size === 0) return [...sessions.values()];
    const combined = new Set(sessions.values());
    for (const entry of retiringEntries) {
      combined.add(entry);
    }
    return [...combined];
  };

  const normalizeSessionId = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

  const entrySessionIds = (entry) => {
    const ids = new Set();
    const active = normalizeSessionId(entry?.sessionId);
    const pending = normalizeSessionId(entry?.pendingResumeSessionId);
    if (active) ids.add(active);
    if (pending) ids.add(pending);
    if (entry?.boundSessionIds) {
      for (const boundId of entry.boundSessionIds) {
        const normalized = normalizeSessionId(boundId);
        if (normalized) ids.add(normalized);
      }
    }
    return [...ids];
  };

  const entryMatchesSessionId = (entry, target) =>
    Boolean(
      entry &&
        (normalizeSessionId(entry.sessionId) === target ||
          normalizeSessionId(entry.pendingResumeSessionId) === target ||
          entry.boundSessionIds?.has?.(target))
    );

  const isChildStillAlive = (child) =>
    Boolean(child && child.exitCode === null && child.signalCode === null && !child.killed);

  const isRouterAlive = (router) =>
    Boolean(router && !router.destroyed && isChildStillAlive(router.child));

  const trackPendingClose = (sessionIds, record) => {
    for (const id of sessionIds) {
      let bucket = pendingCloses.get(id);
      if (!bucket) {
        bucket = new Set();
        pendingCloses.set(id, bucket);
      }
      bucket.add(record);
    }
  };

  const untrackPendingClose = (sessionIds, record) => {
    for (const id of sessionIds) {
      const bucket = pendingCloses.get(id);
      if (!bucket) continue;
      bucket.delete(record);
      if (bucket.size === 0) pendingCloses.delete(id);
    }
  };

  const clearIdleTimer = (entry) => {
    if (!entry?.idleTimer) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  };

  const clearExitTimer = (target) => {
    if (!target?.exitFallbackTimer) return;
    clearTimeout(target.exitFallbackTimer);
    target.exitFallbackTimer = null;
  };

  const replyIdleRequestToChild = (targetChild, parsed) => {
    if (parsed.id === undefined || !parsed.method) return;
    const payload =
      parsed.method === 'session/request_permission'
        ? { jsonrpc: '2.0', id: parsed.id, result: { outcome: { outcome: 'cancelled' } } }
        : parsed.method === 'elicitation/create'
          ? { jsonrpc: '2.0', id: parsed.id, result: { action: 'cancel' } }
          : { jsonrpc: '2.0', id: parsed.id, error: { code: -32601, message: 'Session idle' } };
    try {
      targetChild?.stdin?.write?.(`${JSON.stringify(payload)}\n`);
    } catch {}
  };

  const replyIdleRequest = (entry, parsed) => {
    replyIdleRequestToChild(entry?.router ? entry.router.child : entry?.child, parsed);
  };

  const deliverToEntry = (entry, parsed, rawLine) => {
    if (!entry) return;
    if (entry.onMessage) {
      try {
        entry.onMessage(parsed);
      } catch (error) {
        console.error('Antigravity ACP message handler error:', error);
      }
      return;
    }
    // During teardown (e.g. closeAntigravitySession({ child: entry.child })),
    // `onMessage` is cleared while a temporary stdout listener awaits the
    // `session/close` reply on the virtual child.
    if (entry.router && entry.child?.stdout?.listenerCount?.('data') > 0) {
      try {
        entry.child.stdout.emit('data', `${rawLine ?? JSON.stringify(parsed)}\n`);
      } catch {}
    }
  };

  const bindRouterSessionId = (router, sessionId, entry) => {
    const normalized = normalizeSessionId(sessionId);
    if (!router || !normalized || !entry || entry.destroyed) return;
    router.entriesBySessionId.set(normalized, entry);
    entry.boundSessionIds?.add(normalized);
  };

  const unbindEntryFromRouter = (entry) => {
    const router = entry?.router;
    if (!router) return;
    router.entries.delete(entry);
    for (const [sid, owner] of router.entriesBySessionId.entries()) {
      if (owner === entry) router.entriesBySessionId.delete(sid);
    }
    for (const [reqId, req] of router.pendingRequests.entries()) {
      if (req.entry === entry && !req.isInit) {
        router.pendingRequests.delete(reqId);
      }
    }
    if (router.initState.waiters.length > 0) {
      router.initState.waiters = router.initState.waiters.filter((waiter) => waiter.entry !== entry);
    }
  };

  const destroyRouter = (router, { threadId = null } = {}) => {
    if (!router) return Promise.resolve();
    if (router.destroyPromise) return router.destroyPromise;
    if (router.destroyed) return Promise.resolve();
    router.destroyed = true;
    clearExitTimer(router);
    if (routers.get(router.signature) === router) {
      routers.delete(router.signature);
    }
    const op = (async () => {
      let teardownError = null;
      if (router.child) {
        try {
          await Promise.resolve(terminateProcess(router.child, threadId));
        } catch (error) {
          teardownError = error instanceof Error ? error : new Error(String(error));
        }
      }
      router.teardownError = teardownError;
    })().finally(() => {
      pendingDestroys.delete(op);
    });
    router.destroyPromise = op;
    pendingDestroys.add(op);
    if (typeof trackShutdown === 'function') {
      trackShutdown(op);
    }
    return op;
  };

  const finalizeVirtualChild = (vChild, { code = 0, signal = null } = {}) => {
    if (!vChild || vChild._finalized) return;
    vChild._finalized = true;
    vChild.killed = true;
    vChild.exitCode = code;
    vChild.signalCode = signal;
    vChild.emit('exit', code, signal);
    vChild.emit('close', code, signal);
  };

  const isAlive = (entry) =>
    Boolean(
      entry &&
        !entry.destroyed &&
        (entry.router ? isRouterAlive(entry.router) && isChildStillAlive(entry.child) : isChildStillAlive(entry.child))
    );

  const destroyEntry = (
    entry,
    { notifyClose = false, code = 1, signal = 'SIGTERM', requireCleanClose = false } = {}
  ) => {
    if (!entry) return Promise.resolve();
    if (entry.destroyPromise) return entry.destroyPromise;
    if (entry.destroyed) return Promise.resolve();
    const aliveBeforeDestroy = isAlive(entry);
    const trackedSessionIds = entrySessionIds(entry);
    const closeHandler = notifyClose ? entry.onClose : null;
    entry.onMessage = null;
    entry.onStderr = null;
    entry.onClose = null;
    entry.busy = false;
    entry.destroyed = true;
    clearIdleTimer(entry);
    clearExitTimer(entry);
    if (sessions.get(entry.threadId) === entry) {
      sessions.delete(entry.threadId);
    }
    retiringEntries.delete(entry);
    const closeRecord = { promise: null, entry };
    const op = (async () => {
      let closeConfirmed = true;
      if (aliveBeforeDestroy && entry.sessionId) {
        try {
          const requestId = entry.router ? entry.router.nextRequestId++ : entry.nextRequestId++;
          closeConfirmed = await closeAntigravitySession({
            child: entry.child,
            sessionId: entry.sessionId,
            requestId,
            timeoutMs: sessionCloseTimeoutMs,
          });
        } catch {
          closeConfirmed = false;
        }
      }
      const mcp = entry.orionMcp;
      entry.orionMcp = null;
      try {
        mcp?.release?.();
      } catch {}

      let teardownError = null;
      if (entry.router) {
        const router = entry.router;
        unbindEntryFromRouter(entry);
        const routerEmpty = router.entries.size === 0;
        if (routerEmpty) {
          await destroyRouter(router, { threadId: entry.threadId });
          if (router.teardownError) teardownError = router.teardownError;
          if (!teardownError && !isChildStillAlive(router.child)) {
            finalizeVirtualChild(entry.child, { code: 0, signal: null });
          } else if (!teardownError) {
            // Router child stayed alive after terminateProcess; preserve live child
            // signal so fail-closed storage cleanup detects it.
            teardownError = new Error('Active Antigravity process did not exit cleanly before cleanup.');
          }
        } else if (requireCleanClose && aliveBeforeDestroy && entry.sessionId && !closeConfirmed) {
          // Sibling sessions keep the shared router running; fail closed for
          // storage cleanup if `session/close` did not confirm worker shutdown.
          teardownError = new Error('Antigravity session/close did not confirm worker shutdown.');
        } else {
          finalizeVirtualChild(entry.child, { code: 0, signal: null });
        }
      } else if (entry.child) {
        try {
          await Promise.resolve(terminateProcess(entry.child, entry.threadId));
        } catch (error) {
          teardownError = error instanceof Error ? error : new Error(String(error));
        }
      }

      entry.teardownError = teardownError;
      if (closeHandler) {
        try {
          closeHandler(code, signal);
        } catch {}
      }
    })().finally(() => {
      pendingDestroys.delete(op);
      untrackPendingClose(trackedSessionIds, closeRecord);
    });
    closeRecord.promise = op;
    entry.destroyPromise = op;
    pendingDestroys.add(op);
    trackPendingClose(trackedSessionIds, closeRecord);
    if (typeof trackShutdown === 'function') {
      trackShutdown(op);
    }
    return op;
  };

  const evictOverflowIdleSessions = () => {
    if (!(maxIdleSessions >= 0)) return;
    const idleEntries = [...sessions.values()]
      .filter((candidate) => !candidate.busy && !candidate.destroyed)
      .sort((a, b) => (a.idleSince ?? 0) - (b.idleSince ?? 0));
    while (idleEntries.length > maxIdleSessions) {
      const oldest = idleEntries.shift();
      if (oldest) void destroyEntry(oldest);
    }
  };

  const scheduleIdleRecycle = (entry) => {
    clearIdleTimer(entry);
    if (shuttingDown || !entry || entry.destroyed || entry.busy) return;
    entry.idleSince = Date.now();
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (!entry.busy) void destroyEntry(entry);
    }, Math.max(0, idleTimeoutMs));
    entry.idleTimer.unref?.();
    evictOverflowIdleSessions();
  };

  const handleDedicatedEntryTermination = (entry, code, signal) => {
    if (entry.destroyed) return;
    const closeHandler = entry.onClose;
    entry.onMessage = null;
    entry.onStderr = null;
    entry.onClose = null;
    entry.busy = false;
    clearIdleTimer(entry);
    clearExitTimer(entry);
    if (entry.threadId && sessions.get(entry.threadId) === entry) {
      sessions.delete(entry.threadId);
    }
    retiringEntries.delete(entry);
    const mcp = entry.orionMcp;
    entry.orionMcp = null;
    try {
      mcp?.release?.();
    } catch {}
    entry.destroyed = true;
    closeHandler?.(code, signal);
  };

  const acquireOrCreateRouter = ({ routerSignature, commandArgs, cwd, env }) => {
    const existing = routers.get(routerSignature);
    if (existing && isRouterAlive(existing)) {
      return existing;
    }
    if (existing) {
      void destroyRouter(existing);
    }
    const child = spawnProcess({ commandArgs, cwd, env });
    const router = {
      signature: routerSignature,
      commandArgs,
      child,
      destroyed: false,
      destroyPromise: null,
      teardownError: null,
      exitFallbackTimer: null,
      nextRequestId: 1,
      stdoutBuffer: '',
      entries: new Set(),
      entriesBySessionId: new Map(),
      pendingRequests: new Map(),
      initState: {
        status: 'none', // 'none' | 'pending' | 'ready'
        result: null,
        waiters: [],
      },
    };
    routers.set(routerSignature, router);

    const handleRouterTermination = (code, signal) => {
      if (router.destroyed && router.entries.size === 0) return;
      router.destroyed = true;
      clearExitTimer(router);
      if (routers.get(routerSignature) === router) {
        routers.delete(routerSignature);
      }
      // Fail any pending initialize waiters so callers do not hang.
      if (router.initState.waiters.length > 0) {
        const waiters = router.initState.waiters;
        router.initState.waiters = [];
        router.initState.status = 'none';
        for (const waiter of waiters) {
          deliverToEntry(waiter.entry, {
            jsonrpc: '2.0',
            id: waiter.id,
            error: { message: 'Antigravity ACP router exited during initialize.' },
          });
        }
      }
      router.pendingRequests.clear();
      router.entriesBySessionId.clear();
      const attached = [...router.entries];
      router.entries.clear();
      for (const entry of attached) {
        finalizeVirtualChild(entry.child, { code: code ?? (signal ? 1 : 0), signal: signal ?? null });
        handleDedicatedEntryTermination(entry, code, signal);
      }
    };

    child.stdout?.on?.('data', (data) => {
      router.stdoutBuffer += data.toString();
      const lines = router.stdoutBuffer.split(/\r?\n/);
      router.stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (parsed.id !== undefined && !parsed.method) {
          const req = router.pendingRequests.get(parsed.id);
          if (!req) continue;
          router.pendingRequests.delete(parsed.id);
          if (req.isInit) {
            const waiters = router.initState.waiters;
            router.initState.waiters = [];
            if (!parsed.error && parsed.result) {
              router.initState.status = 'ready';
              router.initState.result = parsed.result;
              deliverToEntry(req.entry, parsed, trimmed);
              for (const waiter of waiters) {
                deliverToEntry(waiter.entry, {
                  jsonrpc: '2.0',
                  id: waiter.id,
                  result: parsed.result,
                });
              }
            } else {
              router.initState.status = 'none';
              deliverToEntry(req.entry, parsed, trimmed);
              for (const waiter of waiters) {
                deliverToEntry(waiter.entry, {
                  jsonrpc: '2.0',
                  id: waiter.id,
                  error: parsed.error ?? { message: 'Antigravity ACP initialize failed.' },
                });
              }
            }
            continue;
          }
          if (!parsed.error && typeof parsed.result?.sessionId === 'string' && parsed.result.sessionId) {
            bindRouterSessionId(router, parsed.result.sessionId, req.entry);
          }
          deliverToEntry(req.entry, parsed, trimmed);
          continue;
        }

        const sid = typeof parsed.params?.sessionId === 'string' ? parsed.params.sessionId : null;
        let targetEntry = sid ? router.entriesBySessionId.get(sid) ?? null : null;
        if (!targetEntry && !sid && router.entries.size === 1) {
          targetEntry = [...router.entries][0];
        }
        if (targetEntry && !targetEntry.destroyed) {
          if (targetEntry.onMessage) {
            deliverToEntry(targetEntry, parsed, trimmed);
          } else {
            replyIdleRequestToChild(router.child, parsed);
            void destroyEntry(targetEntry);
          }
        } else if (parsed.id !== undefined && parsed.method) {
          replyIdleRequestToChild(router.child, parsed);
        }
      }
    });

    child.stderr?.on?.('data', (data) => {
      const text = data.toString();
      for (const entry of router.entries) {
        if (entry.busy && entry.onStderr) {
          try {
            entry.onStderr(text);
          } catch {}
        }
      }
    });

    child.on?.('exit', (code, signal) => {
      if (router.destroyed && router.entries.size === 0) return;
      if (router.exitFallbackTimer) return;
      router.exitFallbackTimer = setTimeout(() => {
        router.exitFallbackTimer = null;
        handleRouterTermination(code ?? (signal ? 1 : 0), signal ?? null);
      }, 2000);
      router.exitFallbackTimer.unref?.();
    });
    child.on?.('close', (code, signal) => handleRouterTermination(code, signal));
    child.on?.('error', () => handleRouterTermination(1, null));

    return router;
  };

  const createVirtualSessionChild = (router, getEntry) => {
    const vChild = new EventEmitter();
    vChild.pid = null;
    vChild.socket = true;
    vChild.exitCode = null;
    vChild.signalCode = null;
    vChild.killed = false;
    vChild._finalized = false;
    vChild.stdout = new EventEmitter();
    vChild.stderr = new EventEmitter();
    const stdin = new EventEmitter();
    stdin.destroyed = false;
    stdin.writableEnded = false;
    stdin.write = (chunk) => {
      const entry = getEntry();
      if (!entry || !isRouterAlive(router)) return false;
      const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
      const lines = text.split(/\r?\n/);
      let wroteAny = false;
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        let msg = null;
        try {
          msg = JSON.parse(trimmed);
        } catch {}
        if (msg && msg.method === 'initialize' && msg.id !== undefined) {
          if (router.initState.status === 'ready') {
            queueMicrotask(() => {
              deliverToEntry(entry, {
                jsonrpc: '2.0',
                id: msg.id,
                result: router.initState.result,
              });
            });
            wroteAny = true;
            continue;
          }
          if (router.initState.status === 'pending') {
            router.initState.waiters.push({ entry, id: msg.id });
            wroteAny = true;
            continue;
          }
          router.initState.status = 'pending';
          router.pendingRequests.set(msg.id, { entry, method: 'initialize', isInit: true });
        } else if (msg && msg.id !== undefined && msg.method) {
          router.pendingRequests.set(msg.id, { entry, method: msg.method });
          if (
            (msg.method === 'session/resume' ||
              msg.method === 'session/load' ||
              msg.method === 'session/close') &&
            typeof msg.params?.sessionId === 'string'
          ) {
            bindRouterSessionId(router, msg.params.sessionId, entry);
          }
        }
        try {
          router.child.stdin.write(`${trimmed}\n`);
          wroteAny = true;
        } catch {
          return false;
        }
      }
      return wroteAny;
    };
    vChild.stdin = stdin;
    vChild.kill = () => {
      const entry = getEntry();
      if (entry && !entry.destroyed) {
        void destroyEntry(entry, { notifyClose: entry.busy });
      }
      return true;
    };
    return vChild;
  };

  /**
   * Acquire a warm `agy acp` session for `threadId`, or open a new one
   * (multiplexed onto a shared `--process-per-session` router when enabled).
   *
   * If an idle warm session already exists with a matching signature
   * (same cwd, accessMode, argv, MCP key) and compatible session id, it is
   * reused without respawning. Otherwise any stale warm session for that
   * thread is torn down first.
   */
  const acquire = async ({
    threadId,
    cwd,
    accessMode,
    commandArgs,
    env,
    mcpKey = '',
    envKey = '',
    agent = '',
    additionalDirectories = [],
    resumeSessionId = null,
    createMcp,
    rebindMcp,
  }) => {
    const key = typeof threadId === 'string' && threadId ? threadId : null;
    const normalizedResumeId = normalizeSessionId(resumeSessionId);
    if (normalizedResumeId && cleanupReservedSessionIds.has(normalizedResumeId)) {
      const err = new Error(`Antigravity session "${normalizedResumeId}" is currently reserved for cleanup.`);
      err.code = 'CLEANUP_RESERVED';
      throw err;
    }
    const signature = signatureFor({ cwd, accessMode, commandArgs, mcpKey, envKey, agent, additionalDirectories });
    const existing = key ? sessions.get(key) : null;

    if (
      existing &&
      !existing.busy &&
      isAlive(existing) &&
      existing.signature === signature &&
      existing.initialized &&
      Boolean(normalizedResumeId && existing.sessionId && existing.sessionId === normalizedResumeId)
    ) {
      clearIdleTimer(existing);
      existing.busy = true;
      if (existing.orionMcp && rebindMcp) {
        rebindMcp(existing.orionMcp);
      }
      return makeLease(existing, true);
    }

    if (existing && !existing.busy) {
      await destroyEntry(existing);
    }

    if (normalizedResumeId && cleanupReservedSessionIds.has(normalizedResumeId)) {
      const err = new Error(`Antigravity session "${normalizedResumeId}" is currently reserved for cleanup.`);
      err.code = 'CLEANUP_RESERVED';
      throw err;
    }

    const orionMcp = createMcp ? await createMcp() : null;
    if (normalizedResumeId && cleanupReservedSessionIds.has(normalizedResumeId)) {
      try {
        orionMcp?.release?.();
      } catch {}
      const err = new Error(`Antigravity session "${normalizedResumeId}" is currently reserved for cleanup.`);
      err.code = 'CLEANUP_RESERVED';
      throw err;
    }

    if (supportsSharedRouter(commandArgs)) {
      const routerSignature = routerSignatureFor({ commandArgs, envKey, agent });
      let router;
      try {
        router = acquireOrCreateRouter({ routerSignature, commandArgs, cwd, env });
      } catch (error) {
        try {
          orionMcp?.release?.();
        } catch {}
        throw error;
      }
      let entry = null;
      const vChild = createVirtualSessionChild(router, () => entry);
      entry = {
        threadId: key,
        signature,
        cwd,
        accessMode,
        commandArgs,
        router,
        child: vChild,
        orionMcp,
        busy: true,
        retireOnRelease: false,
        destroyed: false,
        recycleOnRelease: false,
        idleTimer: null,
        idleSince: 0,
        exitFallbackTimer: null,
        nextRequestId: 1,
        initialized: null,
        sessionId: null,
        pendingResumeSessionId: normalizedResumeId,
        boundSessionIds: new Set(),
        teardownError: null,
        currentModelKey: null,
        currentModeId: null,
        availableModes: [],
        systemPromptAppendApplied: null,
        onMessage: null,
        onStderr: null,
        onClose: null,
        stdoutBuffer: '',
      };
      router.entries.add(entry);
      if (normalizedResumeId) {
        bindRouterSessionId(router, normalizedResumeId, entry);
      }
      if (key && !shuttingDown && !sessions.has(key)) {
        sessions.set(key, entry);
      } else {
        retiringEntries.add(entry);
      }
      return makeLease(entry, false);
    }

    let child;
    try {
      child = spawnProcess({ commandArgs, cwd, env });
    } catch (error) {
      try {
        orionMcp?.release?.();
      } catch {}
      throw error;
    }
    const entry = {
      threadId: key,
      signature,
      cwd,
      accessMode,
      commandArgs,
      router: null,
      child,
      orionMcp,
      busy: true,
      retireOnRelease: false,
      destroyed: false,
      recycleOnRelease: false,
      idleTimer: null,
      idleSince: 0,
      exitFallbackTimer: null,
      nextRequestId: 1,
      initialized: null,
      sessionId: null,
      pendingResumeSessionId: normalizedResumeId,
      boundSessionIds: new Set(),
      teardownError: null,
      currentModelKey: null,
      currentModeId: null,
      availableModes: [],
      systemPromptAppendApplied: null,
      onMessage: null,
      onStderr: null,
      onClose: null,
      stdoutBuffer: '',
    };

    if (key && !shuttingDown && !sessions.has(key)) {
      sessions.set(key, entry);
    } else {
      retiringEntries.add(entry);
    }

    child.stdout?.on?.('data', (data) => {
      entry.stdoutBuffer += data.toString();
      const lines = entry.stdoutBuffer.split(/\r?\n/);
      entry.stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (entry.onMessage) {
          try {
            entry.onMessage(parsed);
          } catch (error) {
            console.error('Antigravity ACP message handler error:', error);
          }
        } else if (!entry.destroyed) {
          // Unexpected traffic while idle: decline any agent->client request so
          // agy never blocks, and recycle the warm process so stale activity
          // cannot bleed into the next turn.
          replyIdleRequest(entry, parsed);
          void destroyEntry(entry);
        }
      }
    });

    child.stderr?.on?.('data', (data) => {
      try {
        entry.onStderr?.(data.toString());
      } catch {}
    });

    const handleTermination = (code, signal) => handleDedicatedEntryTermination(entry, code, signal);

    // An agent-spawned daemon can inherit stdout/stderr pipes and keep 'close'
    // from firing after agy exits: mirror main.js's 2s 'exit' fallback timer.
    child.on?.('exit', (code, signal) => {
      if (entry.destroyed || entry.exitFallbackTimer) return;
      entry.exitFallbackTimer = setTimeout(() => {
        entry.exitFallbackTimer = null;
        handleTermination(code ?? (signal ? 1 : 0), signal ?? null);
      }, 2000);
      entry.exitFallbackTimer.unref?.();
    });
    child.on?.('close', (code, signal) => handleTermination(code, signal));
    child.on?.('error', () => handleTermination(1, null));

    return makeLease(entry, false);
  };

  const makeLease = (entry, reused) => {
    let released = false;
    return {
      reused,
      entry,
      child: entry.child,
      orionMcp: entry.orionMcp,
      nextRequestId: () => (entry.router ? entry.router.nextRequestId++ : entry.nextRequestId++),
      attachHandlers({ onMessage, onStderr, onClose }) {
        entry.onMessage = onMessage ?? null;
        entry.onStderr = onStderr ?? null;
        entry.onClose = onClose ?? null;
      },
      /**
       * Release the lease after a turn finishes.
       * `keepAlive: true` keeps the session warm for the next turn;
       * `keepAlive: false` closes the session and releases its MCP bridge lease.
       */
      release: async ({ keepAlive = false } = {}) => {
        if (released) return;
        released = true;
        entry.onMessage = null;
        entry.onStderr = null;
        entry.onClose = null;
        entry.busy = false;
        const activeSessionId = normalizeSessionId(entry.sessionId);
        if (entry.router && activeSessionId) {
          bindRouterSessionId(entry.router, activeSessionId, entry);
        }
        const canKeep =
          keepAlive &&
          !shuttingDown &&
          !entry.retireOnRelease &&
          !entry.recycleOnRelease &&
          entry.threadId &&
          sessions.get(entry.threadId) === entry &&
          isAlive(entry) &&
          Boolean(entry.initialized) &&
          Boolean(activeSessionId) &&
          !cleanupReservedSessionIds.has(activeSessionId);
        if (canKeep) {
          scheduleIdleRecycle(entry);
          return;
        }
        await destroyEntry(entry);
      },
    };
  };

  const disposeThread = async (threadId) => {
    const entry = sessions.get(threadId);
    if (!entry) return false;
    await destroyEntry(entry, { notifyClose: entry.busy });
    return true;
  };

  const getThreadSessionId = (threadId) => {
    const entry = typeof threadId === 'string' && threadId ? sessions.get(threadId) : null;
    if (!entry || entry.destroyed) return null;
    return normalizeSessionId(entry.sessionId) ?? normalizeSessionId(entry.pendingResumeSessionId);
  };

  const isSessionCleanupReserved = (sessionId) => {
    const target = normalizeSessionId(sessionId);
    return Boolean(target && cleanupReservedSessionIds.has(target));
  };

  /**
   * Closes and evicts any active warm `agy acp` session currently bound to
   * `sessionId`, and awaits any already-in-flight close for `sessionId`, so
   * on-disk cleanup (`agy conversations clean`) never races an open handle.
   */
  const disposeBySessionId = async (sessionId) => {
    const target = normalizeSessionId(sessionId);
    if (!target) return 0;
    const matches = [];
    for (const entry of sessions.values()) {
      if (!entry.destroyed && entryMatchesSessionId(entry, target)) {
        matches.push(entry);
      }
    }
    const destroyOps = matches.map((entry) => destroyEntry(entry, { notifyClose: entry.busy }));
    const inFlight = [...(pendingCloses.get(target) ?? [])].map((record) => record.promise);
    if (destroyOps.length > 0 || inFlight.length > 0) {
      await Promise.all([...destroyOps, ...inFlight]);
    }
    return matches.length;
  };

  /**
   * Iteratively reserves an entire batch of `sessionIds` against new acquisitions
   * before awaiting any teardown, verifies both active and retiring busy leases
   * (failing closed with `SESSION_ACTIVE` without killing any busy turn unless
   * `allowBusy` is explicitly true), disposes matching idle warm entries, awaits
   * all in-flight closes, and rolls back all reservations cleanly in `finally`.
   */
  const reserveSessionsForStorageMutation = async (
    sessionIds,
    fn,
    { allowThreadIds = null, allowBusy = false } = {}
  ) => {
    if (!Array.isArray(sessionIds)) {
      const err = new Error('Invalid Antigravity session ids');
      err.code = 'INVALID_SESSION_ID';
      throw err;
    }

    const targets = [];
    const targetSet = new Set();
    for (const rawId of sessionIds) {
      const normalized = normalizeSessionId(rawId);
      if (!normalized) {
        const err = new Error('Invalid Antigravity session id');
        err.code = 'INVALID_SESSION_ID';
        throw err;
      }
      if (!targetSet.has(normalized)) {
        targetSet.add(normalized);
        targets.push(normalized);
      }
    }
    if (targets.length === 0) {
      return await fn();
    }

    const allowedThreads =
      allowThreadIds instanceof Set
        ? allowThreadIds
        : Array.isArray(allowThreadIds)
          ? new Set(allowThreadIds.filter((id) => typeof id === 'string' && id))
          : null;

    const entryMatchesTargetSet = (entry) => {
      if (!entry || entry.destroyed) return false;
      const active = normalizeSessionId(entry.sessionId);
      if (active && targetSet.has(active)) return true;
      const pending = normalizeSessionId(entry.pendingResumeSessionId);
      if (pending && targetSet.has(pending)) return true;
      if (entry.boundSessionIds) {
        for (const boundId of entry.boundSessionIds) {
          if (targetSet.has(boundId)) return true;
        }
      }
      return false;
    };

    const assertEntryAllowedForMutation = (entry) => {
      if (allowedThreads && (!entry.threadId || !allowedThreads.has(entry.threadId))) {
        const err = new Error('Another active thread currently holds this Antigravity session.');
        err.code = 'SESSION_ACTIVE';
        throw err;
      }
      if (!allowBusy && entry.busy) {
        const err = new Error('Cannot modify an Antigravity conversation while a turn is running in it.');
        err.code = 'SESSION_ACTIVE';
        throw err;
      }
    };

    // Synchronous atomic pre-check BEFORE reserving or awaiting any teardown.
    for (const target of targets) {
      if (cleanupReservedSessionIds.has(target)) {
        const err = new Error('Cleanup is already in progress for this Antigravity session.');
        err.code = 'CLEANUP_IN_PROGRESS';
        throw err;
      }
    }
    for (const entry of allLiveEntries()) {
      if (!entryMatchesTargetSet(entry)) continue;
      assertEntryAllowedForMutation(entry);
    }

    // Reserve the ENTIRE target set synchronously so no target can be acquired
    // or start a busy turn while another target is closing.
    for (const target of targets) {
      cleanupReservedSessionIds.add(target);
    }

    try {
      for (let pass = 0; pass < 4; pass += 1) {
        const matches = [];
        for (const entry of allLiveEntries()) {
          if (!entryMatchesTargetSet(entry)) continue;
          assertEntryAllowedForMutation(entry);
          matches.push(entry);
        }

        const pendingRecords = [];
        const seenPendingRecords = new Set();
        for (const target of targets) {
          const bucket = pendingCloses.get(target);
          if (!bucket) continue;
          for (const record of bucket) {
            if (seenPendingRecords.has(record)) continue;
            seenPendingRecords.add(record);
            pendingRecords.push(record);
          }
        }

        if (matches.length === 0 && pendingRecords.length === 0) {
          break;
        }

        const destroyOps = [];
        const destroyEntries = new Set();
        for (const entry of matches) {
          // Re-verify live busy/ownership state right before evicting.
          assertEntryAllowedForMutation(entry);
          destroyEntries.add(entry);
          destroyOps.push({
            entry,
            promise: destroyEntry(entry, { notifyClose: entry.busy, requireCleanClose: true }),
          });
        }

        const allRecords = [
          ...destroyOps,
          ...pendingRecords.filter((record) => !destroyEntries.has(record.entry)),
        ];
        await Promise.all(allRecords.map((record) => record.promise));

        for (const record of allRecords) {
          if (record.entry?.teardownError) {
            const err = new Error(
              `Could not close active Antigravity session before cleanup: ${record.entry.teardownError.message}`
            );
            err.code = 'TEARDOWN_FAILED';
            throw err;
          }
          if (isChildStillAlive(record.entry?.child)) {
            const err = new Error('Active Antigravity process did not exit cleanly before cleanup.');
            err.code = 'TEARDOWN_FAILED';
            throw err;
          }
        }
      }

      // Final fail-closed verification across both active and retiring entries
      // plus any unresolved closes.
      for (const entry of allLiveEntries()) {
        if (entryMatchesTargetSet(entry)) {
          const err = new Error('Another active session currently holds this Antigravity conversation.');
          err.code = 'SESSION_ACTIVE';
          throw err;
        }
      }
      for (const target of targets) {
        if ((pendingCloses.get(target)?.size ?? 0) > 0) {
          const err = new Error('Antigravity session close did not settle before cleanup.');
          err.code = 'TEARDOWN_FAILED';
          throw err;
        }
      }

      return await fn();
    } finally {
      for (const target of targets) {
        cleanupReservedSessionIds.delete(target);
      }
    }
  };

  /**
   * Reserves `sessionId` against new acquisitions, disposes any matching active
   * warm entry, awaits all in-flight closes for `sessionId`, and fails closed
   * if teardown fails or another live owner still holds `sessionId`.
   */
  const withSessionCleanupReservation = async (sessionId, fn, { allowThreadIds = null } = {}) => {
    const target = normalizeSessionId(sessionId);
    if (!target) {
      const err = new Error('Invalid Antigravity session id');
      err.code = 'INVALID_SESSION_ID';
      throw err;
    }
    return await reserveSessionsForStorageMutation([target], fn, {
      allowThreadIds,
      allowBusy: true,
    });
  };

  /**
   * Recycle all idle warm `agy acp` sessions immediately (and mark any
   * currently busy ones to recycle once their active turn finishes) so
   * changes to user skills take effect on the very next turn.
   */
  const recycleIdleSessions = async () => {
    const idleEntries = [];
    for (const entry of sessions.values()) {
      if (entry.destroyed) continue;
      if (entry.busy) {
        entry.recycleOnRelease = true;
      } else {
        idleEntries.push(entry);
      }
    }
    if (idleEntries.length === 0) return 0;
    await Promise.all(idleEntries.map((entry) => destroyEntry(entry)));
    return idleEntries.length;
  };

  // Recycles idle warm sessions immediately. Busy sessions are retired on
  // release by default (so in-flight turns finish cleanly without hanging), or
  // terminated immediately with their close callback fired once when
  // `terminateBusy: true` (explicit logout / app shutdown).
  const disposeAll = async ({ terminateBusy = false } = {}) => {
    const all = allLiveEntries();
    sessions.clear();
    retiringEntries.clear();
    const toDestroy = [];
    for (const entry of all) {
      if (entry.destroyed) continue;
      if (entry.busy && !terminateBusy) {
        entry.retireOnRelease = true;
        retiringEntries.add(entry);
      } else {
        toDestroy.push(destroyEntry(entry, { notifyClose: entry.busy }));
      }
    }
    await Promise.all(toDestroy);
    if (terminateBusy) {
      const remainingRouters = [...routers.values()].filter((router) => !router.destroyed);
      await Promise.all(remainingRouters.map((router) => destroyRouter(router)));
    }
  };

  const shutdown = () => {
    shuttingDown = true;
    void disposeAll({ terminateBusy: true });
    if (!pendingDestroys.size) return Promise.resolve();
    const drain = (async () => {
      while (pendingDestroys.size > 0) {
        await Promise.all([...pendingDestroys]);
      }
    })();
    if (typeof trackShutdown === 'function') {
      trackShutdown(drain);
    }
    return drain;
  };

  const snapshot = () => ({
    count: sessions.size,
    routerCount: routers.size,
    threads: [...sessions.entries()].map(([threadId, entry]) => ({
      threadId,
      busy: entry.busy,
      sessionId: entry.sessionId,
      alive: isAlive(entry),
    })),
  });

  return {
    acquire,
    disposeThread,
    disposeBySessionId,
    reserveSessionsForStorageMutation,
    withSessionCleanupReservation,
    getThreadSessionId,
    isSessionCleanupReserved,
    disposeAll,
    recycleIdleSessions,
    shutdown,
    snapshot,
  };
};

export const antigravitySessionManager = createAntigravitySessionManager();
