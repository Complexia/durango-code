import { loadUndici } from './lib/mcp-sdk.js';

// Shared main-process realtime wakeup client for Durango Code desktop workers
// (deploy watcher, dispatch worker, bot replies).
//
// Demand-driven: holds zero sockets and makes zero `/api/realtime/token`
// requests while signed out, suspended, offline, or when no consumer is
// enabled. Every WebSocket endpoint and project slug comes dynamically from
// the token grant — no private hostnames or project slugs are hardcoded here.

export const REALTIME_PROTOCOL = 'durango-live.v1';
export const REALTIME_AUTH_PREFIX = 'durango-live.auth.';
export const REALTIME_GRANT_TIMEOUT_MS = 15_000;
export const REALTIME_HANDSHAKE_TIMEOUT_MS = 12_000;
export const REALTIME_PING_INTERVAL_MS = 30_000;
export const REALTIME_IDLE_TIMEOUT_MS = 75_000;
export const REALTIME_HEALTHY_CONNECTION_MS = 30_000;
export const REALTIME_MAX_PAYLOAD_BYTES = 64 * 1024;
export const REALTIME_BACKOFF_BASE_MS = 1_500;
export const REALTIME_BACKOFF_MAX_MS = 60_000;
const OFFLINE_RECHECK_MS = 15_000;

const PROJECT_SLUG_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const isLoopbackHost = (hostname) => LOOPBACK_HOSTS.has(String(hostname ?? '').toLowerCase());

/**
 * Validate a realtime token grant returned by `POST <baseUrl>/api/realtime/token`
 * and build the WebSocket URL (`/v1/projects/<slug>/ws`, with no query params).
 *
 * Packaged builds require `https:`. Unpackaged dev builds also allow `http:`
 * strictly for loopback (`localhost`, `127.0.0.1`, `[::1]`).
 */
export const validateRealtimeGrant = (grant, { isPackaged = false } = {}) => {
  if (!grant || typeof grant !== 'object' || Array.isArray(grant)) {
    throw new Error('Invalid realtime grant.');
  }
  const rawUrl = typeof grant.url === 'string' ? grant.url.trim() : '';
  if (!rawUrl) throw new Error('Invalid realtime grant URL.');
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid realtime grant URL.');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Realtime grant URL must not contain credentials, query params, or a fragment.');
  }
  const loopback = isLoopbackHost(parsed.hostname);
  const validProtocol = isPackaged
    ? parsed.protocol === 'https:'
    : parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback);
  if (!validProtocol) {
    throw new Error(
      isPackaged
        ? 'Realtime grant URL must use https: in packaged builds.'
        : 'Realtime grant URL must use https: (or http: on loopback).'
    );
  }
  const projectSlug = typeof grant.projectSlug === 'string' ? grant.projectSlug : '';
  if (!PROJECT_SLUG_PATTERN.test(projectSlug)) {
    throw new Error('Invalid realtime grant projectSlug.');
  }
  const token = typeof grant.token === 'string' ? grant.token.trim() : '';
  if (!token || /[\s,]/.test(token)) {
    throw new Error('Invalid realtime grant token.');
  }
  if (typeof grant.expiresIn !== 'number' || !Number.isFinite(grant.expiresIn) || grant.expiresIn <= 0) {
    throw new Error('Invalid realtime grant expiresIn.');
  }
  if (!Array.isArray(grant.topics)) {
    throw new Error('Invalid realtime grant topics.');
  }
  const wsUrl = new URL(parsed.origin);
  wsUrl.protocol = parsed.protocol === 'http:' ? 'ws:' : 'wss:';
  wsUrl.pathname = `/v1/projects/${encodeURIComponent(projectSlug)}/ws`;
  wsUrl.search = '';
  wsUrl.hash = '';
  return {
    wsUrl: wsUrl.href,
    projectSlug,
    token,
    expiresIn: grant.expiresIn,
    topics: grant.topics.filter((topic) => typeof topic === 'string' && topic.length > 0),
  };
};

const defaultCreateWebSocket = async (wsUrl, protocols) => {
  const { Agent } = await loadUndici();
  const dispatcher = new Agent({
    webSocket: {
      maxFragments: 16,
      maxPayloadSize: REALTIME_MAX_PAYLOAD_BYTES,
    },
  });
  try {
    const socket = new globalThis.WebSocket(wsUrl, {
      protocols,
      dispatcher,
    });
    return {
      socket,
      destroy() {
        void dispatcher.destroy().catch(() => {});
      },
    };
  } catch (error) {
    void dispatcher.destroy().catch(() => {});
    throw error;
  }
};

const normalizeTopics = (topics) => {
  const out = new Set();
  for (const raw of topics ?? []) {
    const suffix = typeof raw === 'string' ? raw.trim() : '';
    if (suffix) out.add(suffix);
  }
  return out;
};

const addSocketListener = (socket, event, handler) => {
  if (typeof socket.addEventListener === 'function') {
    socket.addEventListener(event, handler);
    return;
  }
  const prop = `on${event}`;
  socket[prop] = handler;
};

const validHelloFrame = (socket, projectSlug, userId, frame) =>
  socket.protocol === REALTIME_PROTOCOL &&
  frame?.type === 'hello' &&
  frame.project === projectSlug &&
  frame.user?.id === userId &&
  typeof frame.connId === 'string' &&
  frame.connId.length > 0;

/**
 * Shared realtime wakeup client for Durango Code main-process workers.
 */
export const createDurangoRealtimeClient = ({
  readSession,
  baseUrl,
  isPackaged = () => false,
  isOnline = () => true,
  fetchImpl = fetch,
  createWebSocket = null,
  onStateChange = () => {},
  onRevoked = () => {},
  now = () => Date.now(),
  random = Math.random,
  grantTimeoutMs = REALTIME_GRANT_TIMEOUT_MS,
  handshakeTimeoutMs = REALTIME_HANDSHAKE_TIMEOUT_MS,
  pingIntervalMs = REALTIME_PING_INTERVAL_MS,
  idleTimeoutMs = REALTIME_IDLE_TIMEOUT_MS,
  healthyConnectionMs = REALTIME_HEALTHY_CONNECTION_MS,
  backoffBaseMs = REALTIME_BACKOFF_BASE_MS,
  backoffMaxMs = REALTIME_BACKOFF_MAX_MS,
  offlineRecheckMs = OFFLINE_RECHECK_MS,
  log = (...args) => console.warn('[durango realtime]', ...args),
} = {}) => {
  /** id -> { id, enabled, topics: Set<string>, onWake, onConnectedChange, lastConnected } */
  const consumers = new Map();
  /** fullTopic ("user:<id>:<suffix>") -> last seen integer seq */
  const lastSeqByTopic = new Map();

  let signedIn = false;
  let suspended = false;
  let stopped = false;
  let revoked = false;
  let status = 'idle';
  let lastError = null;
  let failures = 0;
  let hasConnectedOnce = false;
  let wakeOnResume = false;
  let noGrantKey = null;

  let generation = 0;
  let activeConn = null;
  let pendingConn = null;
  let inFlightAttempt = null;
  let reconnectTimer = null;
  let rotateTimer = null;
  let offlineTimer = null;
  let lastPublishedSignature = null;

  const requestedSuffixes = () => {
    const suffixes = new Set();
    for (const consumer of consumers.values()) {
      if (!consumer.enabled) continue;
      for (const suffix of consumer.topics) suffixes.add(suffix);
    }
    return suffixes;
  };

  const hasDemand = () => requestedSuffixes().size > 0;

  const canRun = () => signedIn && !suspended && !stopped && !revoked && hasDemand();

  const isConnLive = (conn) =>
    Boolean(conn && !conn.closed && conn.subscribedAt > 0 && now() < conn.expiresAt);

  const isTopicSubscribed = (suffix) => {
    if (!suffix || !isConnLive(activeConn)) return false;
    return activeConn.subscribed.has(`user:${activeConn.userId}:${suffix}`);
  };

  const isConnected = () => isConnLive(activeConn) && activeConn.subscribed.size > 0;

  function getState() {
    const subscribedTopics = isConnLive(activeConn) ? [...activeConn.subscribed].sort() : [];
    return {
      status,
      signedIn,
      suspended,
      connected: isConnected(),
      subscribedTopics,
      failures,
      lastError,
    };
  }

  const publish = () => {
    const state = getState();
    const signature = JSON.stringify(state);
    if (signature === lastPublishedSignature) return;
    lastPublishedSignature = signature;
    try {
      onStateChange(state);
    } catch {}
  };

  const setStatus = (nextStatus, error = null) => {
    status = nextStatus;
    lastError = error;
    publish();
  };

  const notifyConsumers = () => {
    for (const consumer of consumers.values()) {
      const next =
        consumer.enabled &&
        consumer.topics.size > 0 &&
        [...consumer.topics].every((suffix) => isTopicSubscribed(suffix));
      if (next === consumer.lastConnected) continue;
      consumer.lastConnected = next;
      try {
        consumer.onConnectedChange(next);
      } catch {}
    }
  };

  const wakeConsumersForTopic = (conn, topic, kind, seq) => {
    const suffix = conn?.topicToSuffix.get(topic);
    if (!suffix) return;
    for (const consumer of consumers.values()) {
      if (!consumer.enabled || !consumer.topics.has(suffix)) continue;
      try {
        consumer.onWake({
          topic,
          kind,
          ...(typeof seq === 'number' && Number.isFinite(seq) ? { seq } : {}),
        });
      } catch {}
    }
  };

  const clearTimer = (timer) => {
    if (timer) clearTimeout(timer);
    return null;
  };

  const clearIntervalTimer = (timer) => {
    if (timer) clearInterval(timer);
    return null;
  };

  const clearScheduledTimers = () => {
    reconnectTimer = clearTimer(reconnectTimer);
    rotateTimer = clearTimer(rotateTimer);
    offlineTimer = clearTimer(offlineTimer);
  };

  const teardownConn = (conn, { closeCode, closeReason } = {}) => {
    if (!conn || conn.closed) return;
    conn.closed = true;
    conn.handshakeTimer = clearTimer(conn.handshakeTimer);
    conn.idleTimer = clearTimer(conn.idleTimer);
    conn.healthyTimer = clearTimer(conn.healthyTimer);
    conn.pingTimer = clearIntervalTimer(conn.pingTimer);
    if (activeConn === conn) activeConn = null;
    if (pendingConn === conn) pendingConn = null;
    try {
      if (closeCode !== undefined) conn.socket.close(closeCode, closeReason);
      else conn.socket.close();
    } catch {}
    try {
      conn.destroy?.();
    } catch {}
  };

  const teardownAll = () => {
    generation += 1;
    clearScheduledTimers();
    if (inFlightAttempt) {
      inFlightAttempt.controller.abort();
      inFlightAttempt = null;
    }
    teardownConn(pendingConn);
    teardownConn(activeConn);
    notifyConsumers();
  };

  const scheduleOfflineRecheck = () => {
    if (offlineTimer || !canRun()) return;
    const myGen = generation;
    offlineTimer = setTimeout(() => {
      offlineTimer = null;
      if (myGen !== generation || !canRun()) return;
      if (isOnline()) {
        failures = 0;
        void connect(false);
      } else {
        scheduleOfflineRecheck();
      }
    }, offlineRecheckMs);
    offlineTimer.unref?.();
  };

  const computeBackoffMs = () => {
    const step = Math.min(backoffMaxMs, backoffBaseMs * 2 ** Math.min(failures, 6));
    failures += 1;
    const r = random();
    const jitter = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
    return Math.min(backoffMaxMs, Math.round(step * (0.85 + jitter * 0.3)));
  };

  const scheduleReconnect = () => {
    if (reconnectTimer || activeConn || pendingConn || inFlightAttempt || !canRun()) return;
    if (!isOnline()) {
      setStatus('offline', null);
      scheduleOfflineRecheck();
      return;
    }
    const myGen = generation;
    const delay = computeBackoffMs();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (myGen !== generation || !canRun()) return;
      void connect(false);
    }, delay);
    reconnectTimer.unref?.();
  };

  const scheduleRotation = (conn) => {
    rotateTimer = clearTimer(rotateTimer);
    if (!conn || conn.closed || conn !== activeConn || !canRun()) return;
    const early = Math.min(20_000, conn.grant.expiresIn * 200);
    const delay = Math.max(10, Math.round(conn.expiresAt - early - now()));
    const myGen = generation;
    rotateTimer = setTimeout(() => {
      rotateTimer = null;
      if (myGen !== generation || activeConn !== conn || conn.closed || !canRun()) return;
      void connect(true);
    }, delay);
    rotateTimer.unref?.();
  };

  const armIdleWatchdog = (conn) => {
    if (!conn || conn.closed) return;
    conn.idleTimer = clearTimer(conn.idleTimer);
    const myGen = generation;
    conn.idleTimer = setTimeout(() => {
      conn.idleTimer = null;
      if (myGen !== generation || conn.closed) return;
      const wasActive = conn === activeConn;
      if (conn.subscribedAt > 0 && now() - conn.subscribedAt >= healthyConnectionMs) {
        failures = 0;
      }
      teardownConn(conn);
      if (wasActive) {
        notifyConsumers();
        if (!pendingConn) {
          setStatus('reconnecting', 'Realtime connection went quiet; reconnecting.');
          scheduleReconnect();
        }
      } else if (activeConn && !activeConn.closed && now() < activeConn.expiresAt) {
        scheduleRotationRetry(activeConn);
      } else {
        teardownConn(activeConn);
        notifyConsumers();
        setStatus('reconnecting', 'Realtime connection went quiet; reconnecting.');
        scheduleReconnect();
      }
    }, idleTimeoutMs);
    conn.idleTimer.unref?.();
  };

  const startPingLoop = (conn) => {
    conn.pingTimer = clearIntervalTimer(conn.pingTimer);
    if (!conn || conn.closed || !(pingIntervalMs > 0)) return;
    const myGen = generation;
    conn.pingTimer = setInterval(() => {
      if (myGen !== generation || conn.closed || conn !== activeConn) {
        conn.pingTimer = clearIntervalTimer(conn.pingTimer);
        return;
      }
      if (now() >= conn.expiresAt) {
        teardownConn(conn);
        notifyConsumers();
        setStatus('reconnecting', 'Realtime grant expired; reconnecting.');
        scheduleReconnect();
        return;
      }
      try {
        if (conn.socket.readyState === undefined || conn.socket.readyState === 1) {
          conn.socket.send(JSON.stringify({ type: 'ping' }));
        }
      } catch {}
    }, pingIntervalMs);
    conn.pingTimer.unref?.();
  };

  const scheduleRotationRetry = (conn) => {
    rotateTimer = clearTimer(rotateTimer);
    if (!conn || conn.closed || conn !== activeConn || !canRun()) return;
    const remaining = conn.expiresAt - now();
    if (remaining <= 0) {
      teardownConn(conn);
      notifyConsumers();
      setStatus('reconnecting', 'Realtime grant expired; reconnecting.');
      scheduleReconnect();
      return;
    }
    const myGen = generation;
    const delay = Math.min(1_500, Math.max(50, Math.floor(remaining / 2)));
    rotateTimer = setTimeout(() => {
      rotateTimer = null;
      if (myGen !== generation || activeConn !== conn || conn.closed || !canRun()) return;
      void connect(true);
    }, delay);
    rotateTimer.unref?.();
  };

  const handleRevoked = () => {
    if (stopped || revoked) return;
    revoked = true;
    lastSeqByTopic.clear();
    hasConnectedOnce = false;
    wakeOnResume = false;
    noGrantKey = null;
    teardownAll();
    setStatus('revoked', 'Realtime session was revoked.');
    try {
      onRevoked();
    } catch {}
  };

  const sendSubscribe = (conn, topic) => {
    const since = lastSeqByTopic.get(topic);
    conn.hadCursorOnSubscribe.set(topic, since !== undefined);
    conn.socket.send(
      JSON.stringify({
        type: 'subscribe',
        topic,
        ...(since !== undefined ? { since } : {}),
      })
    );
  };

  const mintGrant = async (signal) => {
    const session = await Promise.resolve(readSession?.()).catch(() => null);
    const token = typeof session?.token === 'string' && session.token.trim() ? session.token.trim() : null;
    const userId = typeof session?.user?.id === 'string' && session.user.id.trim() ? session.user.id.trim() : null;
    if (!token || !userId || (session?.expiresAt && Date.parse(session.expiresAt) <= now())) {
      return { kind: 'signed_out' };
    }
    const resolvedBase = typeof baseUrl === 'function' ? await baseUrl() : baseUrl;
    const endpoint = new URL('/api/realtime/token', resolvedBase);
    const timeout = AbortSignal.timeout(grantTimeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: '{}',
      signal: combinedSignal,
      redirect: 'error',
    });
    if (response.status === 401 || response.status === 409) {
      return { kind: 'revoked', status: response.status };
    }
    let data = null;
    try {
      data = await response.json();
    } catch {}
    if (!response.ok) {
      const msg = typeof data?.error === 'string' ? data.error : data?.error?.message;
      throw new Error(msg || `Realtime grant failed (${response.status}).`);
    }
    const validated = validateRealtimeGrant(data, { isPackaged: Boolean(isPackaged()) });
    return { kind: 'ok', userId, grant: validated };
  };

  const failConn = (conn, reason) => {
    if (conn.closed) return;
    const isPending = conn === pendingConn;
    const isActive = conn === activeConn;
    if (conn.subscribedAt > 0 && now() - conn.subscribedAt >= healthyConnectionMs) {
      failures = 0;
    }
    teardownConn(conn);
    if (isPending) {
      if (activeConn && !activeConn.closed && now() < activeConn.expiresAt) {
        scheduleRotationRetry(activeConn);
      } else {
        teardownConn(activeConn);
        notifyConsumers();
        setStatus('reconnecting', reason);
        scheduleReconnect();
      }
      return;
    }
    if (isActive) {
      notifyConsumers();
      if (!pendingConn) {
        setStatus('reconnecting', reason);
        scheduleReconnect();
      }
    }
  };

  const completeAllSubscribed = (conn) => {
    conn.handshakeTimer = clearTimer(conn.handshakeTimer);
    const wasPending = conn === pendingConn;
    const seamless = wasPending && Boolean(activeConn && !activeConn.closed);
    if (wasPending) {
      const previous = activeConn;
      pendingConn = null;
      activeConn = conn;
      teardownConn(previous, { closeCode: 1000, closeReason: 'rotated' });
    }
    conn.subscribedAt = now();
    conn.healthyTimer = clearTimer(conn.healthyTimer);
    const myGen = generation;
    conn.healthyTimer = setTimeout(() => {
      conn.healthyTimer = null;
      if (myGen !== generation || activeConn !== conn || conn.closed) return;
      failures = 0;
    }, Math.max(1, healthyConnectionMs));
    conn.healthyTimer.unref?.();
    startPingLoop(conn);
    armIdleWatchdog(conn);
    scheduleRotation(conn);

    const reconnected = hasConnectedOnce;
    hasConnectedOnce = true;
    const shouldWakeForResume = wakeOnResume;
    wakeOnResume = false;

    setStatus('connected', null);
    notifyConsumers();
    syncActiveSubscriptions();

    if (!seamless) {
      if (shouldWakeForResume) {
        for (const topic of conn.subscribed) {
          wakeConsumersForTopic(conn, topic, 'resume', lastSeqByTopic.get(topic));
        }
      } else if (reconnected) {
        for (const topic of conn.subscribed) {
          if (!conn.hadCursorOnSubscribe.get(topic)) {
            wakeConsumersForTopic(conn, topic, 'reconnect', lastSeqByTopic.get(topic));
          }
        }
      }
    }
  };

  const handleMessage = (conn, data) => {
    if (conn.closed || (conn !== activeConn && conn !== pendingConn)) return;
    armIdleWatchdog(conn);
    if (typeof data !== 'string') {
      failConn(conn, 'Realtime server sent a non-text frame.');
      return;
    }
    if (Buffer.byteLength(data, 'utf8') > REALTIME_MAX_PAYLOAD_BYTES) {
      failConn(conn, 'Realtime frame exceeded payload limit.');
      return;
    }
    let frame;
    try {
      frame = JSON.parse(data);
    } catch {
      failConn(conn, 'Realtime server sent malformed JSON.');
      return;
    }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      failConn(conn, 'Realtime server sent a malformed frame.');
      return;
    }

    if (!conn.hello) {
      if (!validHelloFrame(conn.socket, conn.grant.projectSlug, conn.userId, frame)) {
        failConn(conn, 'Realtime hello verification failed.');
        return;
      }
      conn.hello = true;
      try {
        for (const topic of conn.allowed) sendSubscribe(conn, topic);
      } catch (error) {
        failConn(conn, error?.message ?? 'Failed to subscribe to realtime topics.');
      }
      return;
    }

    if (frame.type === 'pong') return;
    if (frame.type === 'hello' || frame.type === 'error' || frame.type === 'unsubscribed') {
      failConn(conn, frame.message || `Realtime received ${frame.type}.`);
      return;
    }

    const topic = typeof frame.topic === 'string' ? frame.topic : '';
    if (!topic || !conn.allowed.has(topic)) return;

    if (frame.type === 'subscribed') {
      const seq = typeof frame.seq === 'number' && Number.isFinite(frame.seq) ? frame.seq : undefined;
      if (seq !== undefined) {
        const prev = lastSeqByTopic.get(topic);
        if (prev === undefined || seq > prev) lastSeqByTopic.set(topic, seq);
      }
      const alreadyReady = conn.subscribedAt > 0;
      conn.subscribed.add(topic);
      if (alreadyReady) {
        // Dynamically subscribed topic on an already-connected socket.
        publish();
        notifyConsumers();
        return;
      }
      if (conn.subscribed.size === conn.allowed.size) {
        completeAllSubscribed(conn);
      }
      return;
    }

    if (frame.type === 'resync') {
      const seq = typeof frame.seq === 'number' && Number.isFinite(frame.seq) ? frame.seq : undefined;
      if (seq !== undefined) {
        const prev = lastSeqByTopic.get(topic);
        if (prev === undefined || seq > prev) lastSeqByTopic.set(topic, seq);
      }
      wakeConsumersForTopic(conn, topic, 'resync', seq);
      return;
    }

    if (frame.type === 'event') {
      const seq = typeof frame.seq === 'number' && Number.isFinite(frame.seq) ? frame.seq : undefined;
      if (seq !== undefined) {
        const prev = lastSeqByTopic.get(topic);
        if (prev !== undefined && seq <= prev) return;
        lastSeqByTopic.set(topic, seq);
      }
      wakeConsumersForTopic(conn, topic, 'event', seq);
    }
  };

  async function connect(rotating = false) {
    if (!canRun() || inFlightAttempt || pendingConn) return;
    if (!rotating && activeConn) return;
    if (rotating && !activeConn) rotating = false;
    if (!isOnline()) {
      if (!activeConn) {
        setStatus('offline', null);
        scheduleOfflineRecheck();
      }
      return;
    }

    reconnectTimer = clearTimer(reconnectTimer);
    offlineTimer = clearTimer(offlineTimer);
    if (!rotating) setStatus('connecting', null);

    const myGen = generation;
    const attempt = { controller: new AbortController(), rotating };
    inFlightAttempt = attempt;
    const startMs = now();

    let minted;
    try {
      minted = await mintGrant(attempt.controller.signal);
    } catch (error) {
      if (inFlightAttempt === attempt) inFlightAttempt = null;
      if (myGen !== generation || !canRun()) return;
      const message = error?.message ?? String(error);
      log('grant request failed:', message);
      if (rotating && activeConn && !activeConn.closed && now() < activeConn.expiresAt) {
        scheduleRotationRetry(activeConn);
        return;
      }
      teardownConn(activeConn);
      notifyConsumers();
      setStatus('reconnecting', message);
      scheduleReconnect();
      return;
    }

    if (inFlightAttempt === attempt) inFlightAttempt = null;
    if (myGen !== generation || !canRun()) return;

    if (minted.kind === 'revoked') {
      handleRevoked();
      return;
    }
    if (minted.kind === 'signed_out') {
      signedIn = false;
      lastSeqByTopic.clear();
      teardownAll();
      setStatus('signed_out', null);
      return;
    }

    const { userId, grant } = minted;
    const expiresAt = startMs + grant.expiresIn * 1000;
    if (!Number.isFinite(expiresAt) || expiresAt <= now()) {
      if (rotating && activeConn && !activeConn.closed && now() < activeConn.expiresAt) {
        scheduleRotationRetry(activeConn);
        return;
      }
      teardownConn(activeConn);
      notifyConsumers();
      setStatus('reconnecting', 'Realtime grant already expired.');
      scheduleReconnect();
      return;
    }

    const demanded = requestedSuffixes();
    const allowed = new Set();
    const topicToSuffix = new Map();
    const grantedSet = new Set(grant.topics);
    for (const suffix of demanded) {
      const fullTopic = `user:${userId}:${suffix}`;
      if (grantedSet.has(fullTopic)) {
        allowed.add(fullTopic);
        topicToSuffix.set(fullTopic, suffix);
      }
    }

    if (allowed.size === 0) {
      // Server did not grant any requested desktop wakeup topics: keep workers on polling.
      noGrantKey = [...demanded].sort().join(',');
      if (rotating) {
        teardownConn(activeConn);
        notifyConsumers();
      }
      setStatus('idle', null);
      return;
    }
    noGrantKey = null;

    const protocols = [REALTIME_PROTOCOL, `${REALTIME_AUTH_PREFIX}${grant.token}`];
    const wsFactory = createWebSocket ?? defaultCreateWebSocket;
    let created;
    try {
      created = await wsFactory(grant.wsUrl, protocols);
    } catch (error) {
      if (myGen !== generation || !canRun()) return;
      const message = error?.message ?? String(error);
      log('WebSocket creation failed:', message);
      if (rotating && activeConn && !activeConn.closed && now() < activeConn.expiresAt) {
        scheduleRotationRetry(activeConn);
        return;
      }
      teardownConn(activeConn);
      notifyConsumers();
      setStatus('reconnecting', message);
      scheduleReconnect();
      return;
    }

    const socket = created?.socket ?? created;
    const destroy = typeof created?.destroy === 'function' ? created.destroy : null;

    if (myGen !== generation || !canRun() || (!rotating && activeConn) || (rotating && pendingConn)) {
      try {
        socket?.close?.();
      } catch {}
      try {
        destroy?.();
      } catch {}
      return;
    }

    const conn = {
      socket,
      destroy,
      grant,
      userId,
      expiresAt,
      allowed,
      topicToSuffix,
      subscribed: new Set(),
      hadCursorOnSubscribe: new Map(),
      hello: false,
      subscribedAt: 0,
      closed: false,
      handshakeTimer: null,
      pingTimer: null,
      idleTimer: null,
      healthyTimer: null,
    };

    if (rotating && activeConn && !activeConn.closed) pendingConn = conn;
    else activeConn = conn;

    conn.handshakeTimer = setTimeout(() => {
      conn.handshakeTimer = null;
      if (myGen !== generation || conn.closed) return;
      failConn(conn, 'Realtime handshake timed out.');
    }, handshakeTimeoutMs);
    conn.handshakeTimer.unref?.();

    addSocketListener(socket, 'message', (event) => {
      if (myGen !== generation) return;
      handleMessage(conn, event?.data);
    });

    addSocketListener(socket, 'error', () => {
      // `close` follows with the authoritative code.
    });

    addSocketListener(socket, 'close', (event) => {
      if (myGen !== generation || conn.closed) return;
      if (event?.code === 4001) {
        handleRevoked();
        return;
      }
      failConn(conn, event?.reason || `Realtime socket closed (${event?.code ?? 1006}).`);
    });
  }

  const syncActiveSubscriptions = () => {
    if (!activeConn || activeConn.closed || !activeConn.hello) return;
    const demanded = requestedSuffixes();
    const grantedSet = new Set(activeConn.grant.topics);

    // Unsubscribe topics no longer demanded by any enabled consumer.
    for (const [topic, suffix] of [...activeConn.topicToSuffix.entries()]) {
      if (demanded.has(suffix)) continue;
      activeConn.allowed.delete(topic);
      activeConn.subscribed.delete(topic);
      activeConn.topicToSuffix.delete(topic);
      try {
        if (activeConn.socket.readyState === undefined || activeConn.socket.readyState === 1) {
          activeConn.socket.send(JSON.stringify({ type: 'unsubscribe', topic }));
        }
      } catch {}
    }

    // Subscribe newly demanded topics that are already included in the active grant.
    for (const suffix of demanded) {
      const fullTopic = `user:${activeConn.userId}:${suffix}`;
      if (activeConn.allowed.has(fullTopic) || !grantedSet.has(fullTopic)) continue;
      activeConn.allowed.add(fullTopic);
      activeConn.topicToSuffix.set(fullTopic, suffix);
      try {
        if (activeConn.socket.readyState === undefined || activeConn.socket.readyState === 1) {
          sendSubscribe(activeConn, fullTopic);
        }
      } catch (error) {
        failConn(activeConn, error?.message ?? 'Failed to subscribe to realtime topic.');
        return;
      }
    }

    if (activeConn.allowed.size === 0) {
      teardownConn(activeConn);
      notifyConsumers();
      noGrantKey = [...demanded].sort().join(',');
      setStatus('idle', null);
      return;
    }

    publish();
    notifyConsumers();
  };

  const reconcile = () => {
    if (stopped) return;
    if (!hasDemand()) {
      noGrantKey = null;
      if (activeConn || pendingConn || inFlightAttempt || reconnectTimer || rotateTimer || offlineTimer) {
        teardownAll();
      }
      setStatus(!signedIn ? 'signed_out' : suspended ? 'paused' : revoked ? 'revoked' : 'idle', null);
      return;
    }
    if (!signedIn || suspended || revoked) return;
    if (!isOnline()) {
      if (activeConn || pendingConn || inFlightAttempt) teardownAll();
      setStatus('offline', null);
      scheduleOfflineRecheck();
      return;
    }
    if (activeConn && !activeConn.closed) {
      syncActiveSubscriptions();
      return;
    }
    const key = [...requestedSuffixes()].sort().join(',');
    if (noGrantKey === key) return;
    if (!inFlightAttempt && !reconnectTimer) {
      void connect(false);
    }
  };

  return {
    getState,
    isConnected,
    isTopicSubscribed,
    registerConsumer(id, { enabled = false, topics = [], onWake = () => {}, onConnectedChange = () => {} } = {}) {
      if (typeof id !== 'string' || !id) throw new Error('Consumer id is required.');
      consumers.set(id, {
        id,
        enabled: Boolean(enabled),
        topics: normalizeTopics(topics),
        onWake,
        onConnectedChange,
        lastConnected: false,
      });
      reconcile();
      return () => {
        const existing = consumers.get(id);
        if (!existing) return;
        consumers.delete(id);
        if (existing.lastConnected) {
          try {
            existing.onConnectedChange(false);
          } catch {}
        }
        reconcile();
      };
    },
    updateConsumer(id, { enabled, topics } = {}) {
      const consumer = consumers.get(id);
      if (!consumer) return;
      if (typeof enabled === 'boolean') consumer.enabled = enabled;
      if (topics !== undefined) consumer.topics = normalizeTopics(topics);
      reconcile();
    },
    accountChanged(isSignedInNow) {
      if (stopped) return;
      const next = Boolean(isSignedInNow);
      if (!next) {
        signedIn = false;
        revoked = false;
        failures = 0;
        hasConnectedOnce = false;
        wakeOnResume = false;
        noGrantKey = null;
        lastSeqByTopic.clear();
        teardownAll();
        setStatus('signed_out', null);
        return;
      }
      const wasReady = signedIn && !revoked && status !== 'revoked' && status !== 'error';
      signedIn = true;
      revoked = false;
      noGrantKey = null;
      if (!wasReady) {
        failures = 0;
        lastSeqByTopic.clear();
        reconcile();
        return;
      }
      // If already connected, verify the signed-in user did not switch accounts.
      if (activeConn && !activeConn.closed) {
        const myGen = generation;
        void Promise.resolve(readSession?.())
          .catch(() => null)
          .then((session) => {
            if (myGen !== generation || !activeConn || activeConn.closed) return;
            const nextUserId = typeof session?.user?.id === 'string' ? session.user.id.trim() : null;
            if (nextUserId && nextUserId !== activeConn.userId) {
              failures = 0;
              hasConnectedOnce = false;
              lastSeqByTopic.clear();
              teardownAll();
              reconcile();
            }
          });
        return;
      }
      reconcile();
    },
    suspend() {
      if (stopped || suspended) return;
      suspended = true;
      teardownAll();
      setStatus('paused', null);
    },
    resume() {
      if (stopped || !suspended) return;
      suspended = false;
      failures = 0;
      noGrantKey = null;
      wakeOnResume = true;
      reconcile();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      signedIn = false;
      revoked = false;
      lastSeqByTopic.clear();
      teardownAll();
      setStatus('stopped', null);
    },
  };
};
