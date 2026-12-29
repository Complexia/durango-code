import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { killAgentChild, trackAgentShutdown } from './run-registry.js';
import { spawnInShell } from './shell-env.js';

// Persistent per-thread `grok agent stdio` ACP session pool.
//
// Cold-booting `grok agent stdio` on every turn adds daemon startup wait and
// forces a fresh initialize + session/resume handshake. Keeping a warm ACP
// process per thread lets follow-up turns (including reasoning-effort and
// Fast/Standard toggles) skip initialize and session setup completely and
// dispatch `session/prompt` immediately after lightweight `session/set_config_option`
// updates.
//
// Each warm entry owns its `orionMcp` bridge lease so the HTTP/stdio MCP
// connection registered at `session/new` / `session/resume` stays valid across
// turns, and recycles automatically after being idle or on thread/app shutdown.

export const GROK_SESSION_IDLE_MS = 10 * 60 * 1000;
export const MAX_IDLE_GROK_SESSIONS = 3;
export const GROK_SESSION_CLOSE_TIMEOUT_MS = 1500;

const defaultSpawnProcess = ({ commandArgs, cwd, env }) =>
  spawnInShell(
    commandArgs,
    {
      cwd,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', ...(env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    },
    spawn
  );

const signatureFor = ({ cwd, accessMode, signatureArgs, mcpKey, envKey }) =>
  JSON.stringify([
    cwd || '',
    accessMode || '',
    Array.isArray(signatureArgs) ? signatureArgs : [],
    mcpKey || '',
    envKey || '',
  ]);

const isChildStillAlive = (child) =>
  Boolean(child && child.exitCode === null && child.signalCode === null && !child.killed);

export const createGrokSessionManager = ({
  spawnProcess = defaultSpawnProcess,
  terminateProcess = killAgentChild,
  trackShutdown = trackAgentShutdown,
  idleTimeoutMs = GROK_SESSION_IDLE_MS,
  maxIdleSessions = MAX_IDLE_GROK_SESSIONS,
  sessionCloseTimeoutMs = GROK_SESSION_CLOSE_TIMEOUT_MS,
} = {}) => {
  /** @type {Map<string, any>} */
  const sessions = new Map();
  /** @type {Set<Promise<void>>} */
  const pendingDestroys = new Set();
  /** @type {Set<() => void>} */
  const disposeListeners = new Set();
  let shuttingDown = false;

  const clearIdleTimer = (entry) => {
    if (!entry?.idleTimer) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  };

  const replyIdleRequest = (entry, parsed) => {
    if (parsed.id === undefined || !parsed.method) return;
    const payload =
      parsed.method === 'session/request_permission'
        ? { jsonrpc: '2.0', id: parsed.id, result: { outcome: { outcome: 'cancelled' } } }
        : { jsonrpc: '2.0', id: parsed.id, error: { code: -32601, message: 'Session idle' } };
    try {
      entry.child?.stdin?.write?.(`${JSON.stringify(payload)}\n`);
    } catch {}
  };

  const closeWarmSession = (entry) => {
    if (
      !entry ||
      entry.sessionClosed ||
      !entry.sessionId ||
      !entry.initialized?.agentCapabilities?.sessionCapabilities?.close ||
      !isChildStillAlive(entry.child)
    ) {
      return Promise.resolve();
    }
    entry.sessionClosed = true;
    const id = entry.nextReqId++;
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (entry.closeWaiter?.id === id) entry.closeWaiter = null;
        resolve();
      };
      entry.closeWaiter = { id, done };
      if (Number.isFinite(sessionCloseTimeoutMs) && sessionCloseTimeoutMs > 0) {
        timer = setTimeout(done, sessionCloseTimeoutMs);
        timer.unref?.();
      }
      try {
        entry.child.stdin.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'session/close',
            params: { sessionId: entry.sessionId },
          })}\n`
        );
      } catch {
        done();
      }
    });
  };

  const destroyEntry = (entry, { notifyClose = false } = {}) => {
    if (!entry) return Promise.resolve();
    if (entry.destroyPromise) return entry.destroyPromise;
    entry.destroyed = true;
    entry.busy = false;
    clearIdleTimer(entry);
    if (sessions.get(entry.threadId) === entry) {
      sessions.delete(entry.threadId);
    }
    const onClose = notifyClose ? entry.onClose : null;
    entry.onMessage = null;
    entry.onStderr = null;
    entry.onClose = null;

    const op = (async () => {
      try {
        await closeWarmSession(entry);
      } catch {}
      try {
        if (entry.child) {
          await Promise.resolve(terminateProcess(entry.child, entry.threadId));
        }
      } catch {}
      try {
        entry.orionMcp?.release?.();
      } catch {}
      entry.orionMcp = null;
      if (typeof onClose === 'function') {
        try {
          onClose(entry.child?.exitCode ?? 1);
        } catch {}
      }
    })().finally(() => {
      pendingDestroys.delete(op);
    });

    entry.destroyPromise = op;
    pendingDestroys.add(op);
    if (typeof trackShutdown === 'function') trackShutdown(op);
    return op;
  };

  const evictExcessIdle = () => {
    const idle = [...sessions.values()]
      .filter((entry) => !entry.destroyed && !entry.busy)
      .sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0));
    while (idle.length > maxIdleSessions) {
      const oldest = idle.shift();
      if (oldest) void destroyEntry(oldest);
    }
  };

  const scheduleIdleEviction = (entry) => {
    clearIdleTimer(entry);
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (!entry.busy && !entry.destroyed) {
        void destroyEntry(entry);
      }
    }, idleTimeoutMs);
    entry.idleTimer.unref?.();
  };

  const wireChild = (entry) => {
    const decoder = new StringDecoder('utf8');
    let buffer = '';

    entry.child.stdout?.on('data', (chunk) => {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        newlineIdx = buffer.indexOf('\n');
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry.closeWaiter && parsed.id === entry.closeWaiter.id && !parsed.method) {
          entry.closeWaiter.done();
          continue;
        }
        if (entry.onMessage) {
          try {
            entry.onMessage(parsed);
          } catch (error) {
            console.error('Grok ACP message handler error:', error);
          }
        } else {
          replyIdleRequest(entry, parsed);
        }
      }
    });

    entry.child.stderr?.on('data', (chunk) => {
      const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
      if (!text) return;
      if (entry.onStderr) {
        try {
          entry.onStderr(text);
        } catch {}
      }
    });

    const handleChildEnd = (code) => {
      if (entry.closeWaiter) entry.closeWaiter.done();
      const tail = decoder.end();
      const remaining = `${buffer}${tail}`.trim();
      buffer = '';
      if (remaining && entry.onMessage) {
        try {
          entry.onMessage(JSON.parse(remaining));
        } catch {}
      }
      if (entry.destroyed) return;
      entry.destroyed = true;
      entry.busy = false;
      clearIdleTimer(entry);
      if (sessions.get(entry.threadId) === entry) {
        sessions.delete(entry.threadId);
      }
      const onClose = entry.onClose;
      entry.onMessage = null;
      entry.onStderr = null;
      entry.onClose = null;
      try {
        entry.orionMcp?.release?.();
      } catch {}
      entry.orionMcp = null;
      if (typeof onClose === 'function') {
        try {
          onClose(code ?? 1);
        } catch {}
      }
    };

    entry.child.once('close', (code) => handleChildEnd(code));
    entry.child.once('error', () => handleChildEnd(1));
  };

  const makeLease = (entry, reused) => {
    let released = false;
    return {
      reused,
      child: entry.child,
      orionMcp: entry.orionMcp,
      entry,
      nextRequestId: () => entry.nextReqId++,
      attachHandlers({ onMessage, onStderr, onClose } = {}) {
        entry.onMessage = typeof onMessage === 'function' ? onMessage : null;
        entry.onStderr = typeof onStderr === 'function' ? onStderr : null;
        entry.onClose = typeof onClose === 'function' ? onClose : null;
      },
      async release({ keepAlive = true } = {}) {
        if (released) return;
        released = true;
        entry.onMessage = null;
        entry.onStderr = null;
        entry.onClose = null;
        if (
          !keepAlive ||
          entry.destroyed ||
          entry.recycleAfterTurn ||
          shuttingDown ||
          !isChildStillAlive(entry.child)
        ) {
          await destroyEntry(entry);
          return;
        }
        entry.busy = false;
        entry.lastUsedAt = Date.now();
        scheduleIdleEviction(entry);
        evictExcessIdle();
      },
    };
  };

  const acquire = async ({
    threadId,
    cwd,
    accessMode,
    commandArgs,
    signatureArgs = commandArgs,
    env,
    envKey = '',
    mcpKey = '',
    resumeSessionId = null,
    createMcp = null,
    rebindMcp = null,
  }) => {
    if (shuttingDown || typeof threadId !== 'string' || !threadId) return null;
    const signature = signatureFor({ cwd, accessMode, signatureArgs, mcpKey, envKey });
    const existing = sessions.get(threadId);
    const sessionMatches = Boolean(
      existing?.initialized &&
        resumeSessionId &&
        existing.sessionId &&
        existing.sessionId === resumeSessionId
    );

    if (
      existing &&
      !existing.destroyed &&
      !existing.busy &&
      !existing.recycleAfterTurn &&
      isChildStillAlive(existing.child) &&
      existing.signature === signature &&
      sessionMatches
    ) {
      clearIdleTimer(existing);
      existing.busy = true;
      existing.lastUsedAt = Date.now();
      if (existing.orionMcp && typeof rebindMcp === 'function') {
        rebindMcp(existing.orionMcp);
      }
      return makeLease(existing, true);
    }

    if (existing) {
      await destroyEntry(existing);
    }

    let orionMcp = null;
    if (typeof createMcp === 'function') {
      orionMcp = await createMcp();
    }
    if (shuttingDown) {
      orionMcp?.release?.();
      return null;
    }

    let child;
    try {
      child = spawnProcess({ commandArgs, cwd, env });
    } catch (error) {
      orionMcp?.release?.();
      throw error;
    }

    const entry = {
      threadId,
      signature,
      child,
      orionMcp,
      initialized: null,
      sessionId: null,
      modeId: null,
      modelId: null,
      reasoningEffort: null,
      fast: null,
      configOptions: null,
      sessionClosed: false,
      nextReqId: 1,
      busy: true,
      destroyed: false,
      recycleAfterTurn: false,
      destroyPromise: null,
      idleTimer: null,
      closeWaiter: null,
      lastUsedAt: Date.now(),
      onMessage: null,
      onStderr: null,
      onClose: null,
    };
    sessions.set(threadId, entry);
    wireChild(entry);
    return makeLease(entry, false);
  };

  const disposeThread = async (threadId) => {
    if (typeof threadId !== 'string' || !threadId) return false;
    const entry = sessions.get(threadId);
    if (!entry) return false;
    await destroyEntry(entry, { notifyClose: entry.busy });
    return true;
  };

  const recycleIdleSessions = async () => {
    const idleEntries = [];
    for (const entry of sessions.values()) {
      if (entry.destroyed) continue;
      if (entry.busy) entry.recycleAfterTurn = true;
      else idleEntries.push(entry);
    }
    if (idleEntries.length > 0) {
      await Promise.all(idleEntries.map((entry) => destroyEntry(entry)));
    }
  };

  const disposeAll = async ({ terminateBusy = false } = {}) => {
    shuttingDown = terminateBusy ? true : shuttingDown;
    for (const listener of disposeListeners) {
      try {
        listener();
      } catch {}
    }
    const ops = [];
    for (const entry of [...sessions.values()]) {
      if (entry.destroyed) continue;
      if (entry.busy && !terminateBusy) {
        entry.recycleAfterTurn = true;
      } else {
        ops.push(destroyEntry(entry, { notifyClose: entry.busy }));
      }
    }
    if (ops.length > 0) await Promise.all(ops);
    if (pendingDestroys.size > 0) await Promise.all([...pendingDestroys]);
  };

  const snapshot = () => {
    let busy = 0;
    let idle = 0;
    const threads = [];
    for (const entry of sessions.values()) {
      if (entry.destroyed) continue;
      if (entry.busy) busy += 1;
      else idle += 1;
      threads.push({
        threadId: entry.threadId,
        busy: entry.busy,
        sessionId: entry.sessionId,
      });
    }
    return { total: busy + idle, busy, idle, threads };
  };

  const onDispose = (listener) => {
    if (typeof listener !== 'function') return () => {};
    disposeListeners.add(listener);
    return () => disposeListeners.delete(listener);
  };

  return {
    acquire,
    disposeThread,
    recycleIdleSessions,
    disposeAll,
    onDispose,
    shutdown: () => disposeAll({ terminateBusy: true }),
    snapshot,
  };
};

export const grokSessionManager = createGrokSessionManager();
