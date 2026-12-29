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

let andromedusSdkPromise = null;
const loadAndromedusSdk = () => {
  andromedusSdkPromise ??= import('andromedus-sdk').catch((error) => {
    andromedusSdkPromise = null;
    throw error;
  });
  return andromedusSdkPromise;
};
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

const defaultCreateWebSocket = (Agent, wsUrl, protocols) => {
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

// Source watchers use absolute, independently authorized repo topics.
// Bound the request so the token stays within the server's header budget.
const SOURCE_TOPIC = /^source:([\w.-]{1,128}):(changes|deploys)$/;
const fullTopic = (userId, suffix) => SOURCE_TOPIC.test(suffix) ? suffix : `user:${userId}:${suffix}`;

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
  let inFlightAttempt = null;
  let reconnectTimer = null;
  let expiryTimer = null;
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

  const requestedRepos = () => [...new Set([...requestedSuffixes()]
    .map(suffix => SOURCE_TOPIC.exec(suffix)?.[1]).filter(Boolean))].sort().slice(0, 8);
  let requestedScope = '';
  const hasDemand = () => requestedSuffixes().size > 0;

  const canRun = () => signedIn && !suspended && !stopped && !revoked && hasDemand();

  const isConnLive = (conn) =>
    Boolean(conn && conn.subscribedAt > 0 && now() < conn.expiresAt);

  const isTopicSubscribed = (suffix) => {
    if (!suffix || !isConnLive(activeConn)) return false;
    return activeConn.subscribed.has(fullTopic(activeConn.userId, suffix));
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

  const teardownAll = () => {
    generation++;
    reconnectTimer = clearTimer(reconnectTimer);
    offlineTimer = clearTimer(offlineTimer);
    expiryTimer = clearTimer(expiryTimer);
    inFlightAttempt?.abort();
    inFlightAttempt = null;
    const conn = activeConn;
    activeConn = null;
    conn?.client.dispose();
    conn?.releaseAll();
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
        void connect();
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
    if (reconnectTimer || activeConn || inFlightAttempt || !canRun()) return;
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
      void connect();
    }, delay);
    reconnectTimer.unref?.();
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
    const sourceRepoIds = requestedRepos();
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: sourceRepoIds.length ? JSON.stringify({ sourceRepoIds }) : '{}',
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

  // Keep the grant boundary in desktop. The SDK handles framing, replay, keepalive,
  // rotation and socket retries. Re-bootstrap if a refresh changes the routing scope.
  const scopeKey = ({ userId, grant }) =>
    JSON.stringify([userId, grant.wsUrl, [...grant.topics].sort()]);

  const syncActiveSubscriptions = () => {
    const conn = activeConn;
    if (!conn) return;
    const wanted = new Map();
    for (const suffix of requestedSuffixes()) {
      const topic = fullTopic(conn.userId, suffix);
      if (conn.grant.topics.includes(topic)) wanted.set(topic, suffix);
    }
    if (!wanted.size) {
      noGrantKey = [...requestedSuffixes()].sort().join(',');
      teardownAll();
      setStatus('idle');
      return;
    }
    for (const [topic, unsubscribe] of conn.subscriptions) {
      if (wanted.has(topic)) continue;
      conn.subscriptions.delete(topic);
      conn.topicToSuffix.delete(topic);
      conn.subscribed.delete(topic);
      unsubscribe();
    }
    for (const [topic, suffix] of wanted) {
      if (conn.subscriptions.has(topic)) continue;
      conn.topicToSuffix.set(topic, suffix);
      const wake = (kind, seq) => {
        if (conn !== activeConn || !conn.verified) return;
        if (Number.isSafeInteger(seq)) lastSeqByTopic.set(topic, seq);
        wakeConsumersForTopic(conn, topic, kind, seq);
      };
      conn.subscriptions.set(topic, conn.client.subscribe(topic, {
        since: lastSeqByTopic.get(topic),
        onEvent: event => wake('event', event.seq),
        onResync: (_, seq) => wake('resync', seq),
      }));
    }
    publish();
    notifyConsumers();
  };

  function startClient(initial, Agent, createAndromedusClient) {
    const { userId, grant } = initial;
    const releases = new Set();
    const conn = {
      grant, userId, subscribedAt: 0, expiresAt: 0, verified: false,
      subscribed: new Set(), topicToSuffix: new Map(), subscriptions: new Map(),
      releaseAll: () => { for (const release of releases) release(); },
    };
    let first = true;
    let expiresAt = initial.expiresAt;
    const previousCursors = new Set(lastSeqByTopic.keys());
    function disconnected() {
      if (conn !== activeConn) return;
      if (conn.subscribedAt && now() - conn.subscribedAt >= healthyConnectionMs) failures = 0;
      if (conn.subscribedAt) failures++;
      conn.subscribedAt = 0;
      conn.verified = false;
      conn.subscribed.clear();
      previousCursors.clear();
      for (const topic of lastSeqByTopic.keys()) previousCursors.add(topic);
      expiryTimer = clearTimer(expiryTimer);
      setStatus('reconnecting');
      notifyConsumers();
    }
    function restart() {
      if (conn !== activeConn) return;
      teardownAll();
      setStatus('reconnecting');
      scheduleReconnect();
    }
    function Socket(url, protocols) {
      // Match the exact URL returned by the validated grant. Each rotation
      // owns its dispatcher until the corresponding socket closes.
      try {
        if (conn !== activeConn || url !== grant.wsUrl) throw new Error('Unexpected realtime endpoint');
        const { socket, destroy } = createWebSocket
          ? createWebSocket(url, protocols)
          : defaultCreateWebSocket(Agent, url, protocols);
        const release = () => {
          if (releases.delete(release)) destroy?.();
        };
        releases.add(release);
        socket.addEventListener('close', release);
        return socket;
      } catch {
        // Surface synchronous Undici setup errors through the SDK's normal close path.
        const failed = new EventTarget();
        failed.readyState = 3;
        failed.close = () => {};
        queueMicrotask(() => failed.dispatchEvent(new Event('close')));
        return failed;
      }
    }
    conn.client = createAndromedusClient({
      url: new URL(grant.wsUrl).origin.replace(/^ws/, 'http'),
      project: grant.projectSlug,
      WebSocket: Socket,
      authTransport: 'subprotocol',
      tokenRotation: 'reconnect-overlap',
      tokenRefreshLeadMs: ttl => Math.min(20000, ttl / 5),
      getTokenExpiresAt: () => Date.now() + expiresAt - now(),
      async getToken(signal) {
        if (first) {
          first = false;
          return grant.token;
        }
        if (!isOnline()) {
          restart();
          throw new Error('Offline');
        }
        const started = now();
        const next = await mintGrant(signal);
        if (conn !== activeConn || signal?.aborted) throw new Error('Superseded');
        if (next.kind === 'revoked') handleRevoked();
        else if (next.kind === 'signed_out') {
          signedIn = false;
          lastSeqByTopic.clear();
          teardownAll();
          setStatus('signed_out');
        } else if (scopeKey(next) !== scopeKey(initial)) {
          lastSeqByTopic.clear();
          restart();
        } else {
          expiresAt = started + next.grant.expiresIn * 1000;
          if (Number.isFinite(expiresAt) && expiresAt > now()) return next.grant.token;
        }
        throw new Error('Invalid or changed realtime grant');
      },
      strictFrames: true,
      handshakeTimeoutMs,
      stableResetMs: healthyConnectionMs,
      pingIntervalMs,
      pongTimeoutMs: Math.max(1, idleTimeoutMs - pingIntervalMs),
      baseBackoffMs: backoffBaseMs,
      maxBackoffMs: backoffMaxMs,
      lifecycle: { subscribe: () => () => {} },
      validateHello(frame, socket) {
        if (conn !== activeConn || !validHelloFrame(socket, grant.projectSlug, userId, frame)) return false;
        conn.verified = true;
        return true;
      },
      onSubscribed(topic, seq) {
        if (conn !== activeConn || !conn.verified) return;
        lastSeqByTopic.set(topic, seq);
        conn.subscribed.add(topic);
        if (conn.subscribedAt) {
          publish();
          notifyConsumers();
        }
      },
      onReady({ seamless }) {
        if (conn !== activeConn || !conn.verified) return;
        conn.subscribedAt = now();
        conn.expiresAt = expiresAt;
        clearTimer(expiryTimer);
        expiryTimer = setTimeout(restart, Math.max(1, expiresAt - now()));
        expiryTimer.unref?.();
        setStatus('connected');
        notifyConsumers();
        if (!seamless) {
          for (const topic of conn.subscribed) {
            const kind = wakeOnResume ? 'resume' : hasConnectedOnce && !previousCursors.has(topic) ? 'reconnect' : null;
            if (kind) wakeConsumersForTopic(conn, topic, kind, lastSeqByTopic.get(topic));
          }
        }
        hasConnectedOnce = true;
        wakeOnResume = false;
      },
      onClose({ code, pending }) {
        if (conn !== activeConn) return 'stop';
        if (code === 4001) {
          handleRevoked();
          return 'stop';
        }
        if (!pending) disconnected();
        return 'retry';
      },
    });
    activeConn = conn;
    conn.client.onStatus(next => {
      if (next === 'reconnecting' || (next === 'connecting' && conn.subscribedAt)) disconnected();
    });
    syncActiveSubscriptions();
  }

  async function connect() {
    if (!canRun() || activeConn || inFlightAttempt) return;
    if (!isOnline()) {
      setStatus('offline');
      scheduleOfflineRecheck();
      return;
    }
    const attempt = new AbortController();
    inFlightAttempt = attempt;
    const started = now();
    setStatus('connecting');
    try {
      const [initial, transport, sdk] = await Promise.all([
        mintGrant(attempt.signal),
        createWebSocket ? null : loadUndici(),
        loadAndromedusSdk(),
      ]);
      if (attempt !== inFlightAttempt || !canRun()) return;
      inFlightAttempt = null;
      if (initial.kind === 'revoked') return handleRevoked();
      if (initial.kind === 'signed_out') {
        signedIn = false;
        lastSeqByTopic.clear();
        setStatus('signed_out');
        return;
      }
      const expiresAt = started + initial.grant.expiresIn * 1000;
      if (!Number.isFinite(expiresAt) || expiresAt <= now()) throw new Error('Expired grant');
      startClient({ ...initial, expiresAt }, transport?.Agent, sdk.createAndromedusClient);
    } catch {
      if (attempt.signal.aborted || !canRun()) return;
      inFlightAttempt = null;
      teardownAll();
      log('Unable to start realtime. Retrying.');
      setStatus('reconnecting', 'Realtime connection failed.');
      scheduleReconnect();
    }
  }

  const reconcile = () => {
    if (stopped) return;
    if (!hasDemand()) {
      noGrantKey = null;
      if (activeConn || inFlightAttempt || reconnectTimer || expiryTimer || offlineTimer) {
        teardownAll();
      }
      setStatus(!signedIn ? 'signed_out' : suspended ? 'paused' : revoked ? 'revoked' : 'idle', null);
      return;
    }
    if (!signedIn || suspended || revoked) return;
    if (!isOnline()) {
      if (activeConn || inFlightAttempt) teardownAll();
      setStatus('offline', null);
      scheduleOfflineRecheck();
      return;
    }
    const scope = requestedRepos().join(',');
    if (scope !== requestedScope) {
      requestedScope = scope;
      noGrantKey = null;
      teardownAll();
    }
    if (activeConn) {
      syncActiveSubscriptions();
      return;
    }
    const key = [...requestedSuffixes()].sort().join(',');
    if (noGrantKey === key) return;
    if (!inFlightAttempt && !reconnectTimer) {
      void connect();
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
      if (inFlightAttempt) {
        teardownAll();
        reconcile();
        return;
      }
      // If already connected, verify the signed-in user did not switch accounts.
      if (activeConn) {
        const myGen = generation;
        void Promise.resolve(readSession?.())
          .catch(() => null)
          .then((session) => {
            if (myGen !== generation || !activeConn) return;
            const nextUserId = typeof session?.user?.id === 'string' ? session.user.id.trim() : null;
            if (nextUserId !== activeConn.userId) {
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
