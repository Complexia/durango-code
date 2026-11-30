import { spawn } from 'node:child_process';
import { killAgentChild, trackAgentShutdown } from './run-registry.js';
import { spawnInShell } from './shell-env.js';
import { ANTIGRAVITY_SESSION_CLOSE_TIMEOUT_MS, closeAntigravitySession } from './antigravity-protocol.js';

// Persistent per-thread `agy acp` process pool.
//
// `agy` is a large standalone binary (~200 MB); cold-starting it and running
// `session/load` on every turn wastes seconds and replays the whole history
// over stdio just to discard it. Keeping the live ACP process warm per thread
// lets follow-up turns skip initialize + session/load completely, switch
// model/mode in-session, and use graceful `session/cancel` on Stop.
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
// (the run's DURANGO_MODEL), since a running process keeps its environment.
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
    return [...ids];
  };

  const entryMatchesSessionId = (entry, target) =>
    Boolean(
      entry &&
        (normalizeSessionId(entry.sessionId) === target ||
          normalizeSessionId(entry.pendingResumeSessionId) === target)
    );

  const isChildStillAlive = (child) =>
    Boolean(child && child.exitCode === null && child.signalCode === null && !child.killed);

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

  const clearExitTimer = (entry) => {
    if (!entry?.exitFallbackTimer) return;
    clearTimeout(entry.exitFallbackTimer);
    entry.exitFallbackTimer = null;
  };

  const destroyEntry = (entry, { notifyClose = false, code = 1, signal = 'SIGTERM' } = {}) => {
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
      if (aliveBeforeDestroy && entry.sessionId) {
        try {
          await closeAntigravitySession({
            child: entry.child,
            sessionId: entry.sessionId,
            requestId: entry.nextRequestId++,
            timeoutMs: sessionCloseTimeoutMs,
          });
        } catch {}
      }
      const mcp = entry.orionMcp;
      entry.orionMcp = null;
      try {
        mcp?.release?.();
      } catch {}
      let teardownError = null;
      if (entry.child) {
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

  const replyIdleRequest = (entry, parsed) => {
    if (parsed.id === undefined || !parsed.method) return;
    const payload =
      parsed.method === 'session/request_permission'
        ? { jsonrpc: '2.0', id: parsed.id, result: { outcome: { outcome: 'cancelled' } } }
        : parsed.method === 'elicitation/create'
          ? { jsonrpc: '2.0', id: parsed.id, result: { action: 'cancel' } }
          : { jsonrpc: '2.0', id: parsed.id, error: { code: -32601, message: 'Session idle' } };
    try {
      entry.child?.stdin?.write?.(`${JSON.stringify(payload)}\n`);
    } catch {}
  };

  const isAlive = (entry) =>
    Boolean(
      entry &&
        !entry.destroyed &&
        entry.child &&
        entry.child.exitCode === null &&
        entry.child.signalCode === null &&
        !entry.child.killed
    );

  /**
   * Acquire a warm `agy acp` process for `threadId`, or spawn a new one.
   *
   * If an idle warm process already exists with a matching signature
   * (same cwd, accessMode, argv, MCP key) and compatible session id, it is
   * reused without respawning. Otherwise any stale warm process for that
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

    const handleTermination = (code, signal) => {
      if (entry.destroyed) return;
      const closeHandler = entry.onClose;
      entry.onMessage = null;
      entry.onStderr = null;
      entry.onClose = null;
      entry.busy = false;
      clearIdleTimer(entry);
      clearExitTimer(entry);
      if (key && sessions.get(key) === entry) {
        sessions.delete(key);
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
      nextRequestId: () => entry.nextRequestId++,
      attachHandlers({ onMessage, onStderr, onClose }) {
        entry.onMessage = onMessage ?? null;
        entry.onStderr = onStderr ?? null;
        entry.onClose = onClose ?? null;
      },
      /**
       * Release the lease after a turn finishes.
       * `keepAlive: true` keeps the process warm for the next turn;
       * `keepAlive: false` destroys the process and its MCP bridge lease.
       */
      release: async ({ keepAlive = false } = {}) => {
        if (released) return;
        released = true;
        entry.onMessage = null;
        entry.onStderr = null;
        entry.onClose = null;
        entry.busy = false;
        const activeSessionId = normalizeSessionId(entry.sessionId);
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
   * Closes and evicts any active warm `agy acp` process currently bound to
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
            promise: destroyEntry(entry, { notifyClose: entry.busy }),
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
   * Recycle all idle warm `agy acp` processes immediately (and mark any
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
