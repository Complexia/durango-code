import {
  advanceThreadDeltaAnchor,
  buildThreadDeltaAnchor,
  clearThreadPrefixes,
  decompressThreadPayload,
  hashChunk,
  rememberThreadPrefix,
  sanitizeDeltaAnchor,
  splitPrefixChunks,
  threadPrefix,
  withThreadTransfer,
} from './thread-transfer.js';
import crypto from 'node:crypto';
import net from 'node:net';
import {
  MAX_FRAME_BYTES,
  PAIRING_CODE_MIN_LENGTH,
  PQ_SUITE_V2,
  REMOTE_PROTOCOL_VERSION,
  SecureChannel,
  confirmationMac,
  createEphemeralKeyPair,
  createEphemeralPqKeyPair,
  decodeStrictBase64,
  deriveHandshakeKeys,
  deriveHandshakeKeysV2,
  derivePairingProofChallengeV2,
  handshakeTranscript,
  handshakeTranscriptV2,
  macsEqual,
  mlKemDecapsulate,
  normalizePairingCode,
  pairingCodeToPsk,
  pairingCodeToPskV2,
} from '../remote-crypto.js';
import { sanitizeRemoteAntigravityHealth } from '../../remote-antigravity-health.js';
import { EXEC_MAX_TIMEOUT_MS } from '../remote-exec.js';
import { describeRelayHostUnavailable, sanitizeRelayHostStatus } from './unreachable-reason.js';
import {
  createRelayTransport,
  preloadRelayTransport,
  createTcpTransport,
  wrapTcpSocket,
} from '../remote-transport.js';
import {
  CLIENT_HEARTBEAT_IDLE_MS,
  CLIENT_HEARTBEAT_TIMEOUT_MS,
  CLIENT_RESPONSE_GRACE_MS,
  DIRECT_RETRY_AFTER_MS,
  HANDSHAKE_FRAME_BYTES,
  HANDSHAKE_TIMEOUT_MS,
  HAPPY_EYEBALLS_DELAY_MS,
  LAN_CONNECT_TIMEOUT_MS,
  LAN_RETRY_AFTER_MS,
  LAN_UPGRADE_CHECK_INTERVAL_MS,
  MAX_THREAD_TRANSFER_BYTES,
  MAX_TURN_CONTEXT_CHARS,
  PAIR_BY_CODE_MIN_VERSION,
  REQUEST_TIMEOUT_MS,
  RESUME_PING_TIMEOUT_MS,
  RUN_TURN_TIMEOUT_MS,
  SOURCE_CHECKOUT_TIMEOUT_MS,
  THREAD_CHUNK_BYTES,
  cancelOutboundPairingAttempts,
  localAddresses,
  mutatePersistedState,
  publishState,
  refreshAccount,
  relayEnabled,
  remoteState,
  requirePairingPersistence,
  sanitizeAccessMode,
  sanitizeClaudeContextWindow,
  sanitizeCodexServiceTier,
  sanitizeGrokServiceTier,
  sanitizeHopDepth,
  sanitizeLanRoute,
  sanitizeReasoningEffort,
  sanitizeRemoteOriginChain,
  sanitizeThreadSidebarState,
  transferSessionKey,
} from './state.js';
import {
  cancelHostUploadTransfers,
  settleHostUploads,
  uploadAttachmentsToHost,
} from './controller-uploads.js';

// ---------------------------------------------------------------------------
// Controller side: pair with hosts, maintain outbound sessions, proxy requests.

// Short-lived, non-persisted memory of unpinned legacy v1 hosts so repeated
// reconnects don't trip an un-updated v1 host's failed-handshake rate limiter.
// Strictly ignored (and evicted) whenever `minProtocolVersion >= 2`.
const V1_FALLBACK_CACHE_TTL_MS = 7 * 60 * 1000;
const v1FallbackCache = new Map(); // machineId -> expiresAt

const clearSessionTimers = (session) => {
  if (session?.heartbeatTimer) {
    clearTimeout(session.heartbeatTimer);
    session.heartbeatTimer = null;
  }
  if (session?.lanUpgradeTimer) {
    clearTimeout(session.lanUpgradeTimer);
    session.lanUpgradeTimer = null;
  }
};

export const closeClientSession = (key, reason) => {
  const session = remoteState.clientSessions.get(key);
  if (!session) return;
  remoteState.clientSessions.delete(key);
  clearThreadPrefixes(session);
  clearSessionTimers(session);
  if (reason) session.lastError = reason;
  session.abortController?.abort(new Error(reason ?? 'Disconnected.'));
  for (const ch of [...(session.connectingChannels ?? [])]) {
    ch.destroy();
  }
  session.connectingChannels?.clear?.();
  session.channel?.destroy();
  for (const pending of session.pending.values()) {
    clearTimeout(pending.timer);
    pending.reject(new Error(reason ?? 'Disconnected.'));
  }
  session.pending.clear();
  publishState();
};

/** Both of a machine's sessions: its threads' and its uploads'. */
const closeMachineSessions = (machineId, reason) => {
  closeClientSession(machineId, reason);
  closeClientSession(transferSessionKey(machineId), reason);
};

const clientSessionCanContinue = (machineId, session, machine, route = session.route) => {
  const liveMachine = remoteState.remoteMachines.find((candidate) => candidate.id === machine?.id);
  return (
    !remoteState.shuttingDown &&
    remoteState.settings.enabled &&
    Boolean(remoteState.currentUserId) &&
    (route !== 'relay' || relayEnabled()) &&
    remoteState.clientSessions.get(session.key ?? machineId) === session &&
    Boolean(liveMachine) &&
    liveMachine.secret === machine.secret &&
    (!liveMachine.userId || liveMachine.userId === remoteState.currentUserId)
  );
};

const cancelledClientSessionError = () => {
  const error = new Error(
    remoteState.settings.enabled ? 'The remote session was cancelled.' : 'Remote control is disabled in Settings.'
  );
  error.cancelled = true;
  return error;
};

// ---------------------------------------------------------------------------
// Route selection (controller side).
//
// Direct first, then the local network, then the relay. Direct is the address
// the user typed. A machine paired over the relay has no such address, but
// each session's `welcome` says where the host listens on its own networks
// (machine.lan): those are dialed next, all at once and briefly, so two
// machines on the same network talk directly even though they paired over
// the internet. The relay is the fallback when neither answers. A local route
// that failed is skipped for a while (lanFailures), so a laptop away from home
// doesn't pay the timeout on every connection.

/** The learned local addresses worth dialing for a machine. */
const lanCandidates = (machine) => {
  const lan = machine.lan;
  if (!lan || !Number.isInteger(lan.port)) return [];
  const own = new Set(localAddresses());
  return lan.addresses.filter(
    (address) => !own.has(address) && !(machine.host === address && machine.port === lan.port)
  );
};

const clientRoutes = (machine) => {
  const routes = [];
  const hasRelay = relayEnabled();
  if (machine.host && Number.isInteger(machine.port)) {
    const directFailedAt = remoteState.directFailures.get(machine.id);
    if (!hasRelay || !(directFailedAt && Date.now() - directFailedAt < DIRECT_RETRY_AFTER_MS)) {
      routes.push('direct');
    }
  }
  const failedAt = remoteState.lanFailures.get(machine.id);
  if (lanCandidates(machine).length > 0 && !(failedAt && Date.now() - failedAt < LAN_RETRY_AFTER_MS)) {
    routes.push('lan');
  }
  if (hasRelay) routes.push('relay');
  return routes;
};

/** A TCP connection to whichever of `addresses` answers first. */
const connectFirstAddress = (addresses, port, timeoutMs, signal) =>
  new Promise((resolve, reject) => {
    const sockets = [];
    let settled = false;
    let failures = 0;
    const settle = (error, winner = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      for (const socket of sockets) if (socket !== winner) socket.destroy();
      if (winner) resolve(winner);
      else reject(error);
    };
    const unreachable = () => new Error('Not reachable on its local network.');
    const onAbort = () => settle(cancelledClientSessionError());
    const timer = setTimeout(() => settle(unreachable()), timeoutMs);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    for (const address of addresses) {
      const socket = net.connect({ host: address, port });
      sockets.push(socket);
      // Stays attached: a later error on a socket that lost the race (or on
      // the winner before its transport takes over) must not go unhandled.
      socket.on('error', () => {
        failures += 1;
        if (failures === addresses.length) settle(unreachable());
      });
      socket.once('connect', () => settle(null, socket));
    }
  });

/** A failed connection's message and reason ('signed_out' | 'offline' | null). */
const explainConnectFailure = (machine, error, hostStatus) => {
  if (error?.cancelled) return { message: error.message, reason: null };
  if (error?.unreachableReason) return { message: error.message, reason: error.unreachableReason };
  const explained = describeRelayHostUnavailable(machine?.name, hostStatus);
  return explained ?? { message: error?.message ?? String(error), reason: null };
};

const createControllerTransport = async (route, { host, port, machineId, machine, session }, signal) => {
  if (route === 'lan') {
    const candidates = lanCandidates(machine);
    const timeoutMs = Number.isFinite(remoteState.deps?.lanConnectTimeoutMs)
      ? remoteState.deps.lanConnectTimeoutMs
      : LAN_CONNECT_TIMEOUT_MS;
    const socket = await connectFirstAddress(candidates, machine.lan.port, timeoutMs, signal);
    return { ...wrapTcpSocket(socket), kind: 'tcp' };
  }
  if (route !== 'relay') return createTcpTransport({ host, port });
  if (session) session.relayHostStatus = null;
  // A controller ticket authorizes exactly one socket to exactly one machine.
  // It is not an account credential and is never shown to the peer.
  const [issued] = await Promise.all([
    remoteState.deps.mintRelayTicket({ role: 'controller', machineId, signal }),
    preloadRelayTransport(),
  ]);
  if (signal?.aborted) throw cancelledClientSessionError();
  const ticket = typeof issued === 'string' ? issued : issued?.ticket;
  const relayUrl = typeof issued === 'string' ? remoteState.deps.getRelayUrl?.() : issued?.relayUrl;
  if (!ticket || !relayUrl) throw new Error('Durango Cloud returned invalid relay connection details.');
  const hostStatus = sanitizeRelayHostStatus(typeof issued === 'string' ? null : issued?.host);
  if (session) session.relayHostStatus = hostStatus;
  // Signed out there: no relay socket can answer, so say so without dialing.
  const unavailable = hostStatus?.signedOutAt ? describeRelayHostUnavailable(machine?.name, hostStatus) : null;
  if (unavailable) {
    const error = new Error(unavailable.message);
    error.unreachableReason = unavailable.reason;
    error.nonFallback = true;
    throw error;
  }
  return createRelayTransport({ relayUrl, ticket, machineId });
};

/**
 * One outbound handshake. Resolves once encryption is up, with an `onReady`
 * hook for post-handshake messages.
 *
 * The hook exists because SecureChannel drains every complete frame in a
 * transport read synchronously, while this promise resolves on a microtask: if
 * the host writes `confirm` and `welcome` in the same tick and they arrive
 * coalesced, `welcome` reaches the frame loop before the caller can rebind
 * onMessage. Queueing those frames and flushing them into the caller's handler
 * keeps that race from stalling the session until the request timeout.
 */
const openChannel = async ({
  createTransport,
  psk,
  mode,
  deviceId,
  protocolVersion = REMOTE_PROTOCOL_VERSION,
  onChannel,
}) => {
  const transport = await createTransport();
  return new Promise((resolve, reject) => {
    let settled = false;
    const version = protocolVersion === 2 ? 2 : 1;
    let helloSent = false;
    let stage = 'helloAck';
    const fail = (error, { preAuthProtocolReject = false } = {}) => {
      if (settled) return;
      settled = true;
      const err = error instanceof Error ? error : new Error(String(error));
      if (preAuthProtocolReject) err.preAuthProtocolReject = true;
      reject(err);
    };
    const channel = new SecureChannel(transport, { maxFrame: HANDSHAKE_FRAME_BYTES });
    const handshakeTimer = setTimeout(() => {
      const err = new Error('Handshake timed out.');
      err.nonFallback = true;
      channel.destroy(err);
    }, HANDSHAKE_TIMEOUT_MS);
    const eph = createEphemeralKeyPair();
    const pqEph = version === 2 ? createEphemeralPqKeyPair() : null;
    let helloRaw = null;
    let transcript = null;
    let keys = null;
    const readyQueue = [];
    let readyHandler = null;
    const onReady = (handler) => {
      readyHandler = handler;
      while (readyQueue.length > 0) handler(readyQueue.shift());
    };

    channel.onClose((error) => {
      clearTimeout(handshakeTimer);
      // Only fall back to v1 on a clean pre-auth peer close (e.g. a v1 host
      // closing upon seeing hello.v === 2) or an explicit v === 1 helloAck.
      // Timeouts and transport/relay errors (4401/4404/4408/4429, refused,
      // etc.) must NEVER trigger v1 downgrade fallback.
      const cleanPeerClose = !error;
      const explicitV1Ack = error?.explicitV1Ack === true;
      const isFallbackEligible =
        version === 2 &&
        helloSent &&
        stage === 'helloAck' &&
        !error?.nonFallback &&
        (cleanPeerClose || explicitV1Ack);
      if (!isFallbackEligible && error && !error.nonFallback) {
        error.nonFallback = true;
      }
      fail(error ?? new Error('The host closed the connection.'), {
        preAuthProtocolReject: isFallbackEligible,
      });
    });
    try {
      onChannel?.(channel);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      err.nonFallback = true;
      channel.destroy(err);
    }

    transport.onOpen(() => {
      if (channel.closed) return;
      helloSent = true;
      helloRaw = channel.send({
        t: 'hello',
        v: version,
        mode,
        ...(mode === 'session' ? { deviceId } : {}),
        pub: eph.publicDer.toString('base64'),
        ...(pqEph ? { pqPub: pqEph.publicKey.toString('base64') } : {}),
        nonce: crypto.randomBytes(16).toString('base64'),
      });
    });

    channel.onMessage((message, raw) => {
      if (stage === 'helloAck') {
        if (version === 2 && message?.t === 'helloAck' && message.v === 1) {
          const err = new Error('Peer requested protocol v1.');
          err.explicitV1Ack = true;
          channel.destroy(err);
          return;
        }
        if (
          message?.t !== 'helloAck' ||
          message.v !== version ||
          typeof message.pub !== 'string' ||
          (version === 2 && typeof message.pqCt !== 'string')
        ) {
          const err = new Error('Unexpected handshake response.');
          err.nonFallback = true;
          channel.destroy(err);
          return;
        }
        try {
          if (version === 2) {
            const mlKemSharedSecret = mlKemDecapsulate(Buffer.from(message.pqCt, 'base64'), pqEph.secretKey);
            transcript = handshakeTranscriptV2(helloRaw, raw);
            keys = deriveHandshakeKeysV2({
              privateKey: eph.privateKey,
              peerPublicDer: Buffer.from(message.pub, 'base64'),
              mlKemSharedSecret,
              psk,
              transcript,
              isClient: true,
            });
          } else {
            transcript = handshakeTranscript(helloRaw, raw);
            keys = deriveHandshakeKeys({
              privateKey: eph.privateKey,
              peerPublicDer: Buffer.from(message.pub, 'base64'),
              psk,
              transcript,
              isClient: true,
            });
          }
        } catch {
          const err = new Error('Handshake failed.');
          err.nonFallback = true;
          channel.destroy(err);
          return;
        }
        // On v2 pairing, the host commits FIRST (server-first confirm): wait
        // to verify the host's MAC before sending the client's MAC so a MITM
        // without the pairing code never gets a MAC to brute-force offline.
        if (!(version === 2 && mode === 'pair')) {
          channel.send({
            t: 'confirm',
            mac: confirmationMac(keys.macKey, 'client', transcript).toString('base64'),
          });
        }
        stage = 'confirm';
        return;
      }
      if (stage === 'confirm') {
        if (message?.t !== 'confirm') {
          const err = new Error('Unexpected handshake confirmation.');
          err.nonFallback = true;
          channel.destroy(err);
          return;
        }
        const expected = confirmationMac(keys.macKey, 'server', transcript);
        let received = null;
        try {
          received = Buffer.from(String(message?.mac ?? ''), 'base64');
        } catch {}
        if (!received || !macsEqual(expected, received)) {
          const err = new Error('The host could not be authenticated.');
          err.nonFallback = true;
          channel.destroy(err);
          return;
        }
        if (version === 2 && mode === 'pair') {
          channel.send({
            t: 'confirm',
            mac: confirmationMac(keys.macKey, 'client', transcript).toString('base64'),
          });
        }
        channel.enableEncryption({
          ...keys,
          version,
          isClient: true,
        });
        channel.setMaxFrame(MAX_FRAME_BYTES);
        clearTimeout(handshakeTimer);
        stage = 'ready';
        if (!settled) {
          settled = true;
          resolve({
            channel,
            transport,
            onReady,
            transcript,
            protocolVersion: version,
            pqSuite: version === 2 ? PQ_SUITE_V2 : null,
          });
        }
        return;
      }
      // stage === 'ready': hold anything that arrives before the caller's
      // handler is installed, then hand it over in order.
      if (readyHandler) readyHandler(message);
      else readyQueue.push(message);
    });
  });
};

const openChannelWithFallback = async ({
  createTransport,
  pskV2,
  pskV1,
  mode,
  deviceId,
  minProtocolVersion = 1,
  cacheKey = null,
  canRetry,
  onChannel,
}) => {
  if (cacheKey) {
    const cachedUntil = v1FallbackCache.get(cacheKey);
    if (cachedUntil !== undefined) {
      if (minProtocolVersion >= 2 || cachedUntil <= Date.now()) {
        v1FallbackCache.delete(cacheKey);
      } else {
        return await openChannel({
          createTransport,
          psk: pskV1 ?? pskV2,
          mode,
          deviceId,
          protocolVersion: 1,
          onChannel,
        });
      }
    }
  }
  try {
    const connection = await openChannel({
      createTransport,
      psk: pskV2,
      mode,
      deviceId,
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      onChannel,
    });
    if (cacheKey) v1FallbackCache.delete(cacheKey);
    return connection;
  } catch (error) {
    // Anti-downgrade pinning: once pinned to v2, never fall back to v1.
    // Only retry v1 when an unpinned peer rejected our v2 hello pre-auth.
    if (
      minProtocolVersion >= 2 ||
      error?.preAuthProtocolReject !== true ||
      (canRetry && !canRetry())
    ) {
      throw error;
    }
    const v1Connection = await openChannel({
      createTransport,
      psk: pskV1 ?? pskV2,
      mode,
      deviceId,
      protocolVersion: 1,
      onChannel,
    });
    if (cacheKey && minProtocolVersion < 2) {
      v1FallbackCache.set(cacheKey, Date.now() + V1_FALLBACK_CACHE_TTL_MS);
    }
    return v1Connection;
  }
};

const outboundPairingCanContinue = (attempt) =>
  remoteState.outboundPairingAttempts.has(attempt) &&
  !attempt.cancelledReason &&
  !remoteState.shuttingDown &&
  remoteState.settings.enabled &&
  Boolean(remoteState.currentUserId) &&
  (attempt.route !== 'relay' || relayEnabled());

const cancelledOutboundPairingResult = (attempt) => ({
  ok: false,
  cancelled: true,
  error:
    attempt?.cancelledReason ??
    (remoteState.settings.enabled ? 'The pairing attempt was cancelled.' : 'Remote control is disabled in Settings.'),
});

/**
 * Pair with a host. Over the internet the pairing code is all the user types:
 * pass just `code` and the machine is found among this account's machines
 * (pairByCode). `host` + `port` reach a machine directly on the local network,
 * and `machineId` names a relay machine explicitly. Same pairing code, same
 * handshake, same account proof, same single-use semantics either way.
 */
export const pairWithRemoteHost = async ({ host, port, code, machineId } = {}) =>
  String(machineId ?? '').trim() || String(host ?? '').trim()
    ? pairWithTarget({ host, port, code, machineId })
    : pairByCode(code);

const versionParts = (value) =>
  String(value ?? '')
    .split(/[.+-]/)
    .slice(0, 3)
    .map((part) => Number.parseInt(part, 10));

const compareVersions = (left, right) => {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (Number.isFinite(a[index]) ? a[index] : -1) - (Number.isFinite(b[index]) ? b[index] : -1);
    if (difference !== 0) return difference;
  }
  return 0;
};

/**
 * Whether a machine (by the version it registered with) can be offered a
 * code. A development build of this machine also tries machines on its own
 * version, so two builds of the same tree can pair.
 */
export const canOfferCodeTo = (machineVersion, ownVersion) => {
  const own =
    ownVersion && compareVersions(ownVersion, PAIR_BY_CODE_MIN_VERSION) < 0 ? ownVersion : PAIR_BY_CODE_MIN_VERSION;
  return Boolean(machineVersion) && compareVersions(machineVersion, own) >= 0;
};

const pairByCode = async (code) => {
  if (!remoteState.identity) {
    return { ok: false, error: remoteState.stateError ?? 'Remote control is unavailable on this machine.' };
  }
  if (!remoteState.settings.enabled) {
    return { ok: false, error: 'Remote control is disabled in Settings.' };
  }
  if (!relayEnabled()) {
    return {
      ok: false,
      error:
        'Turn on “Connect over the internet” to pair with a code alone, or enter the other machine’s address.',
    };
  }
  if (normalizePairingCode(code).length < PAIRING_CODE_MIN_LENGTH) {
    return { ok: false, error: 'Enter the full pairing code shown on the other machine.' };
  }
  if (typeof remoteState.deps?.listRelayDevices !== 'function') {
    return { ok: false, error: 'This build cannot look up your machines at Durango Cloud.' };
  }
  let devices;
  try {
    devices = await remoteState.deps.listRelayDevices();
  } catch (error) {
    return { ok: false, error: `Could not list your machines at Durango Cloud: ${error?.message ?? error}` };
  }
  const paired = new Set(remoteState.remoteMachines.map((machine) => machine.id));
  const online = (Array.isArray(devices) ? devices : []).filter(
    (device) =>
      typeof device?.machineId === 'string' &&
      device.machineId &&
      device.online === true &&
      device.machineId !== remoteState.identity.machineId
  );
  const ownVersion = remoteState.deps.getAppVersion?.() ?? null;
  const candidates = online
    .filter((device) => canOfferCodeTo(device.appVersion, ownVersion))
    .sort((left, right) => Number(paired.has(left.machineId)) - Number(paired.has(right.machineId)));
  if (candidates.length === 0) {
    const outdated = online.map((device) => device.name).filter(Boolean);
    return {
      ok: false,
      error:
        outdated.length > 0
          ? `Update Durango Code on ${outdated.join(', ')} to pair with a code alone (or pair by its address on your own network).`
          : 'None of your other machines is online over the internet. On the machine you want to control, turn on remote control and “Connect over the internet”, then generate a code.',
    };
  }
  // Precompute scrypt v2 + v1 PSKs once across all candidate machines so
  // pairing by code never re-runs scrypt per candidate.
  const normalizedCode = normalizePairingCode(code);
  const pskV2 = pairingCodeToPskV2(normalizedCode);
  const pskV1 = pairingCodeToPsk(normalizedCode);
  // A machine that took the handshake (the code matched) and then failed says
  // why; that beats the handshake failures of the machines the code wasn't for.
  let specificError = null;
  for (const device of candidates) {
    const result = await pairWithTarget({ machineId: device.machineId, code, pskV2, pskV1 });
    if (result.ok || result.cancelled || result.needsAuth) return result;
    if (result.error && !/^Could not pair:/.test(result.error)) specificError = result.error;
  }
  return {
    ok: false,
    error: specificError ?? 'None of your machines accepted that code. Check it and that it has not expired.',
  };
};

const pairWithTarget = async ({ host, port, code, machineId, pskV2: precomputedPskV2, pskV1: precomputedPskV1 } = {}) => {
  if (!remoteState.identity) {
    return { ok: false, error: remoteState.stateError ?? 'Remote control is unavailable on this machine.' };
  }
  if (!remoteState.settings.enabled) {
    return { ok: false, error: 'Remote control is disabled in Settings.' };
  }
  const accountSession = await refreshAccount();
  if (!remoteState.settings.enabled || remoteState.shuttingDown) {
    return { ok: false, error: 'Remote control is disabled in Settings.' };
  }
  if (!remoteState.currentUserId || !accountSession?.token) {
    return { ok: false, error: 'Sign in to your Durango account first.', needsAuth: true };
  }
  try {
    requirePairingPersistence();
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  const targetMachineId = String(machineId ?? '').trim();
  const overRelay = targetMachineId.length > 0;
  const targetHost = overRelay ? '' : String(host ?? '').trim();
  const targetPort = overRelay ? null : Number(port);
  const normalizedCode = normalizePairingCode(code);
  if (overRelay) {
    if (!relayEnabled()) {
      return {
        ok: false,
        error: 'Set this machine’s connection to “Over the internet” to pair by machine ID.',
      };
    }
    if (targetMachineId.length > 128) return { ok: false, error: 'Enter a valid machine ID.' };
    if (targetMachineId === remoteState.identity.machineId) {
      return { ok: false, error: 'A machine cannot pair with itself.' };
    }
  } else {
    if (!targetHost) return { ok: false, error: 'Enter the host machine’s address.' };
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      return { ok: false, error: 'Enter a valid port.' };
    }
  }
  if (normalizedCode.length < PAIRING_CODE_MIN_LENGTH) return { ok: false, error: 'Enter the full pairing code.' };

  // A retry supersedes any older controller-side attempt. Abort its transport
  // and Cloud proof request before registering the replacement owner.
  cancelOutboundPairingAttempts('A newer pairing attempt started.');
  const attempt = {
    route: overRelay ? 'relay' : 'direct',
    channel: null,
    cancelledReason: null,
    abortController: new AbortController(),
  };
  remoteState.outboundPairingAttempts.add(attempt);
  try {
    let connection;
    const existingMachine = targetMachineId
      ? remoteState.remoteMachines.find((machine) => machine.id === targetMachineId) ?? null
      : null;
    const existingMinProtocolVersion = existingMachine?.minProtocolVersion ?? 1;
    // v2 hosts exclusively generate 12-char pairing codes (v1 hosts generated
    // 10-char codes), so a 12-char code or an already v2-pinned machine must
    // never fall back to v1 pairing (closing MITM v1 pairing-code oracle downgrade).
    const requiredPairingMinVersion =
      existingMinProtocolVersion >= 2 || normalizedCode.length >= 12 ? 2 : 1;
    try {
      const pskV2 = precomputedPskV2 ?? pairingCodeToPskV2(normalizedCode);
      const pskV1 = precomputedPskV1 ?? pairingCodeToPsk(normalizedCode);
      connection = await openChannelWithFallback({
        createTransport: () =>
          createControllerTransport(
            overRelay ? 'relay' : 'direct',
            {
              host: targetHost,
              port: targetPort,
              machineId: targetMachineId,
            },
            attempt.abortController.signal
          ),
        pskV2,
        pskV1,
        mode: 'pair',
        minProtocolVersion: requiredPairingMinVersion,
        canRetry: () => outboundPairingCanContinue(attempt),
        onChannel: (channel) => {
          attempt.channel = channel;
          if (!outboundPairingCanContinue(attempt)) {
            throw new Error(cancelledOutboundPairingResult(attempt).error);
          }
        },
      });
    } catch (error) {
      if (!outboundPairingCanContinue(attempt)) return cancelledOutboundPairingResult(attempt);
      return {
        ok: false,
        error: overRelay
          ? `Could not pair: ${error?.message ?? error}. Check the code, and that the other machine is online over the internet.`
          : `Could not pair: ${error?.message ?? error}. Check the address, port, and code.`,
      };
    }

    if (!outboundPairingCanContinue(attempt)) {
      connection.channel.destroy();
      return cancelledOutboundPairingResult(attempt);
    }

    const { channel, onReady } = connection;
    const controllerChallenge = crypto.randomBytes(32).toString('base64url');
    const result = await new Promise((resolve) => {
      let requestSent = false;
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        channel.destroy();
        resolve({ ok: false, error: 'The host did not answer the pairing request.' });
      }, REQUEST_TIMEOUT_MS);
      channel.onClose(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, error: 'The host closed the connection during pairing.' });
      });
      onReady((message) => {
        if (message?.t === 'pairChallenge' && !requestSent) {
          const challenge = String(message?.challenge ?? '');
          const hostMachineId = String(message?.host?.id ?? '');
          // Over the relay the user names the machine, so hold the peer to it.
          // The handshake MAC already makes misrouting unexploitable; this makes
          // it visible instead of silently pairing with the wrong machine.
          if (
            !challenge ||
            challenge.length > 256 ||
            !hostMachineId ||
            hostMachineId === remoteState.identity.machineId ||
            (overRelay && hostMachineId !== targetMachineId)
          ) {
            settled = true;
            clearTimeout(timer);
            channel.destroy();
            resolve({ ok: false, error: 'The host sent an invalid pairing challenge.' });
            return;
          }
          requestSent = true;
          const controllerProofChallenge =
            connection.protocolVersion === REMOTE_PROTOCOL_VERSION
              ? derivePairingProofChallengeV2('controller', connection.transcript, challenge)
              : challenge;
          void remoteState.deps
            .createRemotePairingProof({
              token: accountSession.token,
              challenge: controllerProofChallenge,
              machineId: hostMachineId,
              signal: attempt.abortController.signal,
            })
            .then((accountProof) => {
              if (settled) return;
              if (!outboundPairingCanContinue(attempt)) {
                settled = true;
                clearTimeout(timer);
                channel.destroy();
                resolve(cancelledOutboundPairingResult(attempt));
                return;
              }
              channel.send({
                t: 'pair',
                reqId: crypto.randomUUID(),
                device: { id: remoteState.identity.machineId, name: remoteState.identity.machineName },
                accountProof,
                controllerChallenge,
              });
            })
            .catch((error) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              channel.destroy();
              resolve({
                ok: false,
                error: error?.message ?? 'Could not authenticate the controlling Durango account.',
              });
            });
          return;
        }
        if (message?.t !== 'res' || settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(message);
        channel.close();
      });
    });

    if (!outboundPairingCanContinue(attempt)) return cancelledOutboundPairingResult(attempt);
    if (!result?.ok) {
      return { ok: false, error: result?.error ?? 'Pairing failed.' };
    }
    const refreshedSession = await refreshAccount();
    if (!outboundPairingCanContinue(attempt)) return cancelledOutboundPairingResult(attempt);
    if (!remoteState.currentUserId || !refreshedSession?.token) {
      return { ok: false, error: 'The controlling machine signed out during pairing.', needsAuth: true };
    }
    if (
      typeof result.secret !== 'string' ||
      !decodeStrictBase64(result.secret, 32) ||
      typeof result.host?.id !== 'string'
    ) {
      return { ok: false, error: 'The host sent an invalid pairing response.' };
    }
    if (result.userId !== remoteState.currentUserId) {
      return { ok: false, error: 'The host is signed in to a different Durango account.' };
    }
    if (overRelay && result.host.id !== targetMachineId) {
      return { ok: false, error: 'The relay connected a different machine than the one requested.' };
    }
    // Mutual Durango account proof: required on v2 pairing, and verified
    // whenever present on v1. On v2, channel-bound to `connection.transcript`.
    const hostAccountProof = typeof result.hostAccountProof === 'string' ? result.hostAccountProof : '';
    if (connection.protocolVersion >= 2 || hostAccountProof) {
      if (!hostAccountProof || hostAccountProof.length > 16_384) {
        return { ok: false, error: 'The host did not provide a valid Durango account proof.' };
      }
      const expectedHostChallenge =
        connection.protocolVersion === REMOTE_PROTOCOL_VERSION
          ? derivePairingProofChallengeV2('host', connection.transcript, controllerChallenge)
          : controllerChallenge;
      let verifiedHostUserId = null;
      try {
        verifiedHostUserId = await remoteState.deps.verifyRemotePairingProof({
          proof: hostAccountProof,
          challenge: expectedHostChallenge,
          machineId: remoteState.identity.machineId,
          token: refreshedSession.token,
          signal: attempt.abortController.signal,
        });
      } catch {}
      if (!outboundPairingCanContinue(attempt)) return cancelledOutboundPairingResult(attempt);
      if (!verifiedHostUserId || verifiedHostUserId !== remoteState.currentUserId) {
        return { ok: false, error: 'The host could not be authenticated on your Durango account.' };
      }
    }
    const priorMachine = remoteState.remoteMachines.find((machine) => machine.id === result.host.id);
    const minProtocolVersion = Math.max(
      priorMachine?.minProtocolVersion ?? 1,
      connection.protocolVersion >= 2 ? connection.protocolVersion : 1
    );
    if (connection.protocolVersion < minProtocolVersion) {
      return { ok: false, error: 'Refused protocol downgrade while re-pairing a v2-pinned machine.' };
    }
    let outcome;
    try {
      outcome = await mutatePersistedState({
        canStart: () => outboundPairingCanContinue(attempt),
        canCommit: () => outboundPairingCanContinue(attempt),
        mutate: () => {
          const nextMachines = remoteState.remoteMachines.filter((machine) => machine.id !== result.host.id);
          nextMachines.push({
            id: result.host.id,
            name: String(result.host.name ?? targetHost ?? result.host.id).slice(0, 120),
            host: overRelay ? null : targetHost,
            port: overRelay ? null : targetPort,
            relay: overRelay,
            userId: result.userId,
            secret: result.secret,
            pairedAt: new Date().toISOString(),
            minProtocolVersion,
          });
          remoteState.remoteMachines = nextMachines;
        },
      });
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
    if (!outcome.committed) {
      publishState();
      return cancelledOutboundPairingResult(attempt);
    }
    publishState();
    return { ok: true, machine: { id: result.host.id, name: result.host.name } };
  } finally {
    attempt.abortController.abort(new Error('Pairing attempt finished.'));
    remoteState.outboundPairingAttempts.delete(attempt);
  }
};

export const removeRemoteMachine = async ({ machineId } = {}) => {
  if (remoteState.shuttingDown) return { ok: false, error: 'Remote control is shutting down.' };
  try {
    requirePairingPersistence();
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  const id = String(machineId ?? '');
  let outcome;
  try {
    outcome = await mutatePersistedState({
      mutate: () => {
        const nextMachines = remoteState.remoteMachines.filter((machine) => machine.id !== id);
        if (nextMachines.length === remoteState.remoteMachines.length) {
          return { changed: false, value: { found: false } };
        }
        remoteState.remoteMachines = nextMachines;
        return { value: { found: true } };
      },
    });
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  if (!outcome.value?.found) return { ok: false, error: 'Machine not found.' };
  v1FallbackCache.delete(id);
  cancelHostUploadTransfers('This machine was removed.', id);
  closeMachineSessions(id, null);
  publishState();
  return { ok: true };
};

const updateRemoteMachineMetadata = (machineId, updates) => {
  void mutatePersistedState({
    mutate: () => {
      const index = remoteState.remoteMachines.findIndex((candidate) => candidate.id === machineId);
      if (index === -1) return { changed: false };
      const current = remoteState.remoteMachines[index];
      const next = { ...current, ...updates };
      const changed =
        next.name !== current.name ||
        JSON.stringify(next.lan ?? null) !== JSON.stringify(current.lan ?? null) ||
        (next.minProtocolVersion ?? 1) !== (current.minProtocolVersion ?? 1);
      if (!changed) return { changed: false };
      const nextMachines = remoteState.remoteMachines.slice();
      nextMachines[index] = next;
      remoteState.remoteMachines = nextMachines;
      return { value: next };
    },
    afterPersist: () => publishState(),
  }).catch(() => {});
};

const sendSessionRequest = (
  session,
  message,
  timeoutMs = REQUEST_TIMEOUT_MS,
  { extendOnClaim = false, onDispatch, onClaimed } = {}
) => {
  if (
    !remoteState.settings.enabled ||
    (session.route === 'relay' && !relayEnabled()) ||
    remoteState.clientSessions.get(session.key) !== session ||
    !session.ready ||
    !session.channel ||
    session.channel.closed
  ) {
    return Promise.reject(
      new Error(
        remoteState.settings.enabled ? 'The remote session was cancelled.' : 'Remote control is disabled in Settings.'
      )
    );
  }
  resetSessionHeartbeat(session);
  return new Promise((resolve, reject) => {
    const reqId = crypto.randomUUID();
    let pending = null;
    const onTimeout = () => {
      if (session.pending.get(reqId) !== pending) return;
      session.pending.delete(reqId);
      reject(new Error('The host did not respond in time.'));
    };
    const timer = setTimeout(onTimeout, timeoutMs);
    pending = { resolve, reject, timer, onTimeout, extendOnClaim, claimed: false, onClaimed };
    session.pending.set(reqId, pending);
    session.channel.send({ ...message, reqId });
    onDispatch?.();
  });
};

const probeSessionHeartbeat = async (session) => {
  if (
    !session.ready ||
    session.heartbeatInFlight ||
    remoteState.clientSessions.get(session.key) !== session ||
    !session.channel ||
    session.channel.closed
  ) {
    return;
  }
  // Never kill an active resumable upload transfer session with a 5s ping
  // while chunks are actively in flight over a slow link.
  if (session.transfer && session.pending.size > 0) {
    resetSessionHeartbeat(session);
    return;
  }
  session.heartbeatInFlight = true;
  const timeoutMs = Number.isFinite(remoteState.deps?.clientHeartbeatTimeoutMs)
    ? Math.max(1, remoteState.deps.clientHeartbeatTimeoutMs)
    : CLIENT_HEARTBEAT_TIMEOUT_MS;
  try {
    const response = await sendSessionRequest(session, { t: 'ping' }, timeoutMs);
    if (response?.ok && response.health?.antigravity !== undefined) {
      const nextHealth = sanitizeRemoteAntigravityHealth(response.health.antigravity);
      if (JSON.stringify(nextHealth) !== JSON.stringify(session.antigravityHealth ?? null)) {
        session.antigravityHealth = nextHealth;
        publishState();
      }
    }
  } catch {
    if (remoteState.clientSessions.get(session.key) === session) {
      closeClientSession(session.key, 'Connection timed out.');
    }
  } finally {
    session.heartbeatInFlight = false;
    if (remoteState.clientSessions.get(session.key) === session && session.ready) {
      resetSessionHeartbeat(session);
    }
  }
};

const resetSessionHeartbeat = (session) => {
  if (session.heartbeatTimer) {
    clearTimeout(session.heartbeatTimer);
    session.heartbeatTimer = null;
  }
  if (
    !session.ready ||
    session.heartbeatInFlight ||
    !session.channel ||
    session.channel.closed ||
    remoteState.clientSessions.get(session.key) !== session
  ) {
    return;
  }
  const idleMs = Number.isFinite(remoteState.deps?.clientHeartbeatIdleMs)
    ? Math.max(1, remoteState.deps.clientHeartbeatIdleMs)
    : CLIENT_HEARTBEAT_IDLE_MS;
  session.heartbeatTimer = setTimeout(() => {
    session.heartbeatTimer = null;
    void probeSessionHeartbeat(session);
  }, idleMs);
  session.heartbeatTimer.unref?.();
};

const scheduleLanUpgradeCheck = (session) => {
  if (session.lanUpgradeTimer) {
    clearTimeout(session.lanUpgradeTimer);
    session.lanUpgradeTimer = null;
  }
  if (
    session.transfer ||
    session.route !== 'relay' ||
    !session.ready ||
    remoteState.clientSessions.get(session.key) !== session
  ) {
    return;
  }
  const intervalMs = Number.isFinite(remoteState.deps?.lanUpgradeCheckIntervalMs)
    ? Math.max(10, remoteState.deps.lanUpgradeCheckIntervalMs)
    : LAN_UPGRADE_CHECK_INTERVAL_MS;
  session.lanUpgradeTimer = setTimeout(() => {
    session.lanUpgradeTimer = null;
    if (remoteState.clientSessions.get(session.key) !== session || !session.ready || session.route !== 'relay') {
      return;
    }
    const machine = remoteState.remoteMachines.find((candidate) => candidate.id === session.machineId);
    const candidates = machine ? lanCandidates(machine) : [];
    if (!machine || candidates.length === 0) return;
    const timeoutMs = Number.isFinite(remoteState.deps?.lanConnectTimeoutMs)
      ? remoteState.deps.lanConnectTimeoutMs
      : LAN_CONNECT_TIMEOUT_MS;
    let probeSucceeded = false;
    void connectFirstAddress(candidates, machine.lan.port, timeoutMs, session.abortController.signal)
      .then((probeSocket) => {
        probeSocket.destroy();
        probeSucceeded = true;
        remoteState.lanFailures.delete(machine.id);
      })
      .catch(() => {})
      .finally(() => {
        if (
          !probeSucceeded &&
          remoteState.clientSessions.get(session.key) === session &&
          session.ready &&
          session.route === 'relay'
        ) {
          scheduleLanUpgradeCheck(session);
        }
      });
  }, intervalMs);
  session.lanUpgradeTimer.unref?.();
};

/**
 * Called on OS powerMonitor resume: probe every active outbound session with a
 * short ping; tear down and reconnect any that silently died during sleep,
 * immediately reconnect paired machines whose sockets already closed before
 * wake, and notify the renderer to refresh watched remote threads.
 */
export const probeClientSessionsOnResume = () => {
  const timeoutMs = Number.isFinite(remoteState.deps?.resumePingTimeoutMs)
    ? Math.max(1, remoteState.deps.resumePingTimeoutMs)
    : RESUME_PING_TIMEOUT_MS;
  const activeMachineIds = new Set();
  for (const [key, session] of [...remoteState.clientSessions]) {
    if (!session.transfer && session.machineId) activeMachineIds.add(session.machineId);
    if (!session.ready || !session.channel || session.channel.closed) continue;
    void sendSessionRequest(session, { t: 'ping' }, timeoutMs)
      .then(() => {
        if (!session.transfer && remoteState.clientSessions.get(key) === session) {
          const event = { machineId: session.machineId, kind: 'systemResume' };
          remoteState.deps?.broadcast?.('remote:event', event);
          notifyRemoteEventListeners(event);
        }
      })
      .catch(() => {
        if (remoteState.clientSessions.get(key) !== session) return;
        const machineId = session.machineId;
        const isTransfer = session.transfer;
        closeClientSession(key, 'Connection lost during sleep.');
        if (
          !isTransfer &&
          !remoteState.shuttingDown &&
          remoteState.settings.enabled &&
          remoteState.currentUserId &&
          remoteState.remoteMachines.some((candidate) => candidate.id === machineId)
        ) {
          void ensureClientSession(machineId).catch(() => {});
        }
      });
  }
  // Reconnect paired machines whose sessions already closed before or during sleep
  // instead of waiting for the renderer's 60s reconnect poll.
  if (!remoteState.shuttingDown && remoteState.settings.enabled && remoteState.currentUserId) {
    for (const machine of remoteState.remoteMachines) {
      if (activeMachineIds.has(machine.id)) continue;
      void ensureClientSession(machine.id).catch(() => {});
    }
  }
};

// A relay presence change is only a hint. Never disturb a live session,
// pair a new device or trust the event to authenticate a machine.
export const wakeRelayMachines = () => {
  if (!remoteState.settings.enabled || !relayEnabled() || !remoteState.currentUserId ||
      remoteState.shuttingDown || remoteState.suspendedAt != null) return;
  for (const machine of remoteState.remoteMachines) {
    const session = remoteState.clientSessions.get(machine.id);
    if (session?.ready || session?.connecting) continue;
    void ensureClientSession(machine.id).catch(() => {});
  }
};

const attemptClientRoute = async (route, routeSignal, machineId, session, machine) => {
  if (routeSignal?.aborted || !clientSessionCanContinue(machineId, session, machine, route)) {
    throw cancelledClientSessionError();
  }
  const secretPsk = decodeStrictBase64(machine.secret, 32);
  if (!secretPsk) {
    throw new Error('Stored remote machine secret is invalid.');
  }
  let routeChannel = null;
  const onAbort = () => {
    routeChannel?.destroy(cancelledClientSessionError());
  };
  routeSignal?.addEventListener?.('abort', onAbort, { once: true });
  try {
    const connection = await openChannelWithFallback({
      createTransport: () =>
        createControllerTransport(
          route,
          {
            host: machine.host,
            port: machine.port,
            machineId: machine.id,
            machine,
            session,
          },
          routeSignal
        ),
      pskV2: secretPsk,
      pskV1: secretPsk,
      mode: 'session',
      deviceId: remoteState.identity.machineId,
      minProtocolVersion: machine.minProtocolVersion ?? 1,
      cacheKey: machine.id,
      canRetry: () => !routeSignal?.aborted && clientSessionCanContinue(machineId, session, machine, route),
      onChannel: (channel) => {
        if (routeSignal?.aborted || !clientSessionCanContinue(machineId, session, machine, route)) {
          throw cancelledClientSessionError();
        }
        if (routeChannel && routeChannel !== channel) {
          session.connectingChannels.delete(routeChannel);
        }
        routeChannel = channel;
        session.connectingChannels.add(channel);
        session.channel = channel;
      },
    });
    if (routeSignal?.aborted || !clientSessionCanContinue(machineId, session, machine, route)) {
      connection.channel.destroy();
      throw cancelledClientSessionError();
    }
    return { route, connection };
  } finally {
    routeSignal?.removeEventListener?.('abort', onAbort);
    if (routeChannel) session.connectingChannels.delete(routeChannel);
  }
};

const connectClientRoutes = async (machineId, session, machine, routes) => {
  const localRoutes = routes.filter((route) => route !== 'relay');
  const hasRelay = routes.includes('relay');
  if (localRoutes.length === 0 || !hasRelay) {
    let lastError = new Error('No route to this machine. Add its address, or switch to internet mode.');
    for (const route of routes) {
      session.route = route;
      if (!clientSessionCanContinue(machineId, session, machine, route)) {
        lastError = cancelledClientSessionError();
        break;
      }
      try {
        const result = await attemptClientRoute(route, session.abortController.signal, machineId, session, machine);
        if (route === 'lan') remoteState.lanFailures.delete(machine.id);
        if (route === 'direct') remoteState.directFailures.delete(machine.id);
        return result;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (!clientSessionCanContinue(machineId, session, machine, route)) break;
        if (route === 'lan') remoteState.lanFailures.set(machine.id, Date.now());
        if (route === 'direct') remoteState.directFailures.set(machine.id, Date.now());
      }
    }
    throw lastError;
  }

  // Happy-Eyeballs style delayed relay dial: give direct/LAN routes a short
  // head-start so a TCP blackhole never stalls failover for 10s; start relay
  // immediately if all local routes fail fast, and close whichever loses.
  const delayMs = Number.isFinite(remoteState.deps?.happyEyeballsDelayMs)
    ? Math.max(0, remoteState.deps.happyEyeballsDelayMs)
    : HAPPY_EYEBALLS_DELAY_MS;
  return new Promise((resolve, reject) => {
    const localAbort = new AbortController();
    const relayAbort = new AbortController();
    const onParentAbort = () => {
      const reason = session.abortController.signal.reason ?? cancelledClientSessionError();
      localAbort.abort(reason);
      relayAbort.abort(reason);
    };
    if (session.abortController.signal.aborted) onParentAbort();
    else session.abortController.signal.addEventListener('abort', onParentAbort, { once: true });

    let settled = false;
    let localDone = false;
    let relayStarted = false;
    let relayDone = false;
    let activeLocalRoute = null;
    let lastError = new Error('No route to this machine. Add its address, or switch to internet mode.');
    let relayDelayTimer = null;

    const cleanup = () => {
      if (relayDelayTimer) {
        clearTimeout(relayDelayTimer);
        relayDelayTimer = null;
      }
      session.abortController.signal.removeEventListener('abort', onParentAbort);
    };

    const finishSuccess = (winner) => {
      if (settled) {
        winner.connection.channel.destroy();
        return;
      }
      settled = true;
      cleanup();
      if (winner.route === 'relay') {
        if (activeLocalRoute === 'lan') remoteState.lanFailures.set(machine.id, Date.now());
        if (activeLocalRoute === 'direct') remoteState.directFailures.set(machine.id, Date.now());
        localAbort.abort(new Error('Relay route connected first.'));
      } else {
        if (winner.route === 'lan') remoteState.lanFailures.delete(machine.id);
        if (winner.route === 'direct') remoteState.directFailures.delete(machine.id);
        relayAbort.abort(new Error('Local route connected first.'));
      }
      session.route = winner.route;
      resolve(winner);
    };

    const maybeFinishFailure = () => {
      if (settled || !localDone || !relayDone) return;
      settled = true;
      cleanup();
      reject(lastError);
    };

    const startRelay = () => {
      if (settled || relayStarted) return;
      relayStarted = true;
      if (relayDelayTimer) {
        clearTimeout(relayDelayTimer);
        relayDelayTimer = null;
      }
      if (!clientSessionCanContinue(machineId, session, machine, 'relay')) {
        relayDone = true;
        maybeFinishFailure();
        return;
      }
      void attemptClientRoute('relay', relayAbort.signal, machineId, session, machine)
        .then((result) => finishSuccess(result))
        .catch((error) => {
          if (!settled) lastError = error instanceof Error ? error : new Error(String(error));
          relayDone = true;
          maybeFinishFailure();
        });
    };

    relayDelayTimer = setTimeout(() => {
      relayDelayTimer = null;
      startRelay();
    }, delayMs);
    relayDelayTimer.unref?.();

    void (async () => {
      for (const route of localRoutes) {
        if (settled || localAbort.signal.aborted) break;
        activeLocalRoute = route;
        try {
          const result = await attemptClientRoute(route, localAbort.signal, machineId, session, machine);
          finishSuccess(result);
          return;
        } catch (error) {
          if (!settled) {
            lastError = error instanceof Error ? error : new Error(String(error));
            if (clientSessionCanContinue(machineId, session, machine, route)) {
              if (route === 'lan') remoteState.lanFailures.set(machine.id, Date.now());
              if (route === 'direct') remoteState.directFailures.set(machine.id, Date.now());
            } else {
              break;
            }
          }
        }
      }
      activeLocalRoute = null;
      localDone = true;
      if (!settled) {
        if (!clientSessionCanContinue(machineId, session, machine, 'relay')) {
          relayDone = true;
          maybeFinishFailure();
        } else {
          startRelay();
          maybeFinishFailure();
        }
      }
    })();
  });
};

/**
 * The machine's session: the one that carries its threads, or with `transfer`
 * a second one that carries uploads, so a large file doesn't hold up the
 * thread's streamed events behind it. The transfer session closes itself when
 * unused (TRANSFER_SESSION_IDLE_MS).
 */
export const ensureClientSession = async (machineId, { transfer = false } = {}) => {
  if (!remoteState.identity) {
    throw new Error(remoteState.stateError ?? 'Remote control is unavailable on this machine.');
  }
  if (!remoteState.settings.enabled) throw new Error('Remote control is disabled in Settings.');
  await refreshAccount();
  if (!remoteState.currentUserId) throw new Error('Sign in to your Durango account first.');
  const machine = remoteState.remoteMachines.find((candidate) => candidate.id === machineId);
  if (!machine) throw new Error('This machine is not paired.');
  if (machine.userId && machine.userId !== remoteState.currentUserId) {
    throw new Error('This machine was paired under a different Durango account.');
  }

  const key = transfer ? transferSessionKey(machineId) : machineId;
  const existing = remoteState.clientSessions.get(key);
  if (existing?.ready) return existing;
  if (existing?.connectPromise) return existing.connectPromise;

  const session = {
    key,
    transfer,
    machineId,
    hostFeatures: new Set(),
    antigravityHealth: null,
    protocolVersion: null,
    pqSuite: null,
    channel: null,
    connectingChannels: new Set(),
    heartbeatTimer: null,
    heartbeatInFlight: false,
    lanUpgradeTimer: null,
    ready: false,
    connecting: true,
    lastError: null,
    lastErrorReason: null,
    relayHostStatus: null,
    pending: new Map(), // reqId -> { resolve, reject, timer }
    connectPromise: null,
    route: null,
    abortController: new AbortController(),
  };
  remoteState.clientSessions.set(key, session);
  publishState();

  session.connectPromise = (async () => {
    const routes = clientRoutes(machine);
    let connection = null;
    let lastError = new Error('No route to this machine. Add its address, or switch to internet mode.');
    try {
      const connected = await connectClientRoutes(machineId, session, machine, routes);
      session.route = connected.route;
      connection = connected.connection;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
    if (!connection) {
      session.connecting = false;
      session.connectPromise = null;
      const explained = explainConnectFailure(machine, lastError, session.relayHostStatus);
      session.lastError = explained.message;
      session.lastErrorReason = explained.reason;
      publishState();
      throw new Error(`Could not reach ${machine.name}: ${session.lastError}`);
    }

    const { channel, onReady } = connection;
    session.protocolVersion = connection.protocolVersion ?? 1;
    session.pqSuite = connection.pqSuite ?? null;
    // Re-check after the awaited handshake as defense in depth: the master
    // switch, account, or pairing ownership may have changed as it completed.
    if (!clientSessionCanContinue(machineId, session, machine)) {
      channel.destroy();
      throw cancelledClientSessionError();
    }
    session.channel = channel;

    // Frames that arrive before the post-welcome router is installed are
    // queued by openChannel, so nothing is lost between these two handlers.
    // Frames coalesced into the same read AFTER welcome (the host can push an
    // event immediately) are held here and replayed once the router exists.
    let routeMessage = null;
    const beforeRouter = [];
    const welcome = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), REQUEST_TIMEOUT_MS);
      onReady((message) => {
        if (routeMessage) {
          routeMessage(message);
          return;
        }
        if (message?.t !== 'welcome') {
          beforeRouter.push(message);
          return;
        }
        clearTimeout(timer);
        resolve(message);
      });
      channel.onClose(() => {
        clearTimeout(timer);
        resolve(null);
      });
    });

    if (!clientSessionCanContinue(machineId, session, machine)) {
      channel.destroy();
      throw cancelledClientSessionError();
    }

    if (
      !welcome ||
      welcome.machine?.id !== machine.id ||
      typeof welcome.userId !== 'string' ||
      welcome.userId !== remoteState.currentUserId
    ) {
      channel.destroy();
      session.connecting = false;
      session.connectPromise = null;
      session.lastError = !welcome
        ? 'The host did not complete the session.'
        : 'The host’s identity or account did not match the pairing.';
      publishState();
      throw new Error(session.lastError);
    }

    // Session is live: route responses and pushed events.
    routeMessage = (message) => {
      resetSessionHeartbeat(session);
      if (message?.t === 'claimed' && typeof message.reqId === 'string') {
        const pending = session.pending.get(message.reqId);
        if (
          pending?.onClaimed &&
          typeof message.threadId === 'string' &&
          message.threadId &&
          message.threadId.length <= 128
        ) {
          try {
            pending.onClaimed(message.threadId);
          } catch {}
        }
        const completionTimeoutMs = Math.min(
          REQUEST_TIMEOUT_MS,
          Math.max(1, Number(message.completionTimeoutMs))
        );
        if (pending?.extendOnClaim && !pending.claimed && Number.isFinite(completionTimeoutMs)) {
          pending.claimed = true;
          clearTimeout(pending.timer);
          pending.timer = setTimeout(
            pending.onTimeout,
            completionTimeoutMs +
              (Number.isFinite(remoteState.deps?.clientResponseGraceMs)
                ? Math.max(0, remoteState.deps.clientResponseGraceMs)
                : CLIENT_RESPONSE_GRACE_MS)
          );
        }
        return;
      }
      if (message?.t === 'res' && typeof message.reqId === 'string') {
        const pending = session.pending.get(message.reqId);
        if (pending) {
          session.pending.delete(message.reqId);
          clearTimeout(pending.timer);
          pending.resolve(message);
        }
        return;
      }
      // The transfer session gets the host's lifecycle events too; the
      // thread's session already delivered them.
      if (message?.t === 'event' && !session.transfer) {
        if (message.kind === 'hostHealth') {
          const nextHealth = sanitizeRemoteAntigravityHealth(message.payload?.antigravity);
          if (JSON.stringify(nextHealth) !== JSON.stringify(session.antigravityHealth ?? null)) {
            session.antigravityHealth = nextHealth;
            publishState();
          }
          return;
        }
        const event = { machineId, kind: message.kind, payload: message.payload ?? null };
        remoteState.deps.broadcast('remote:event', event);
        notifyRemoteEventListeners(event);
      }
    };
    session.antigravityHealth = sanitizeRemoteAntigravityHealth(welcome.health?.antigravity);
    while (beforeRouter.length > 0) routeMessage(beforeRouter.shift());
    channel.onClose(() => {
      clearThreadPrefixes(session);
      clearSessionTimers(session);
      if (remoteState.clientSessions.get(key) === session) {
        remoteState.clientSessions.delete(key);
        session.ready = false;
        session.connecting = false;
        session.connectPromise = null;
        session.lastError = 'Disconnected from the host.';
        for (const pending of session.pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error('Disconnected from the host.'));
        }
        session.pending.clear();
        publishState();
      }
    });
    // `onClose` replays a close that landed during the handler handoff above.
    // Do not promote the now-unowned local object after that synchronous replay.
    if (channel.closed || remoteState.clientSessions.get(key) !== session) {
      throw new Error(session.lastError ?? 'Disconnected from the host.');
    }

    session.hostFeatures = new Set(
      (Array.isArray(welcome.features) ? welcome.features : []).slice(0, 32).map(String)
    );
    // Refresh display name, learned local route, and v2 anti-downgrade pin
    // through serialized persisted-state mutations.
    const metadataUpdates = {};
    if (typeof welcome.machine?.name === 'string' && welcome.machine.name && welcome.machine.name !== machine.name) {
      metadataUpdates.name = welcome.machine.name.slice(0, 120);
    }
    if (session.hostFeatures.has('lan')) {
      const lan = sanitizeLanRoute(welcome.lan);
      if (JSON.stringify(lan) !== JSON.stringify(machine.lan ?? null)) {
        metadataUpdates.lan = lan;
        remoteState.lanFailures.delete(machine.id);
      }
    }
    if (session.protocolVersion >= 2 && (machine.minProtocolVersion ?? 1) < 2) {
      metadataUpdates.minProtocolVersion = session.protocolVersion;
    }
    if (Object.keys(metadataUpdates).length > 0) {
      updateRemoteMachineMetadata(machine.id, metadataUpdates);
    }

    session.ready = true;
    session.connecting = false;
    session.connectPromise = null;
    resetSessionHeartbeat(session);
    scheduleLanUpgradeCheck(session);
    publishState();
    return session;
  })();

  return session.connectPromise;
};

export const clientRequest = async (
  machineId,
  message,
  timeoutMs = REQUEST_TIMEOUT_MS,
  { extendOnClaim = false, signal, onDispatch, onClaimed, transfer = false } = {}
) => {
  const session = await ensureClientSession(machineId, { transfer });
  // Stopped while connecting: never sent.
  if (signal?.aborted) throw new Error('Cancelled before it started.');
  // `await ensureClientSession` yields even for an already-ready session. The
  // settings/account reconciliation may close it during that gap, so dispatch
  // must verify live ownership instead of sending on the stale object.
  return sendSessionRequest(session, message, timeoutMs, { extendOnClaim, onDispatch, onClaimed });
};

const clientErrorResult = (error) => ({ ok: false, error: error?.message ?? String(error) });

// Main-process taps on events pushed by the machines this one controls
// (machine-tools.js waits on a remote turn's end through them).
export const addRemoteEventListener = (listener) => {
  remoteState.remoteEventListeners.add(listener);
  return () => remoteState.remoteEventListeners.delete(listener);
};

const notifyRemoteEventListeners = (event) => {
  for (const listener of remoteState.remoteEventListeners) {
    try {
      listener(event);
    } catch (error) {
      console.error('remote event listener error', error);
    }
  }
};

export const connectRemoteMachine = async ({ machineId } = {}) => {
  try {
    await ensureClientSession(String(machineId ?? ''));
    return { ok: true };
  } catch (error) {
    return clientErrorResult(error);
  }
};

export const disconnectRemoteMachine = ({ machineId } = {}) => {
  closeMachineSessions(String(machineId ?? ''), null);
  return { ok: true };
};

export const fetchRemoteSnapshot = async ({ machineId } = {}) => {
  try {
    const response = await clientRequest(String(machineId ?? ''), { t: 'snapshot' });
    return response.ok
      ? { ok: true, snapshot: response.snapshot }
      : { ok: false, error: response.error ?? 'Snapshot failed.' };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/**
 * A paired host's thread. With `knownVersion` (the storedVersion of the copy
 * this machine has), a host that still has that version answers
 * `{ unchanged: true }` instead of sending it again.
 */
export const fetchRemoteThread = async ({ machineId, threadId, knownVersion, deltaAnchor } = {}) => {
  try {
    const targetMachineId = String(machineId ?? '');
    const targetThreadId = String(threadId ?? '');
    const session = await ensureClientSession(targetMachineId);
    return await withThreadTransfer(session, targetThreadId, () =>
      pullThread(session, targetThreadId, knownVersion, deltaAnchor)
    );
  } catch (error) {
    return clientErrorResult(error);
  }
};

const pullThread = async (session, targetThreadId, knownVersion, rawDeltaAnchor) => {
  const incremental = session.hostFeatures.has('threadPrefixes');
  const supportsGzip = session.hostFeatures.has('threadGzip');
  const supportsDelta = session.hostFeatures.has('threadDelta');
  const sanitizedAnchor = supportsDelta ? sanitizeDeltaAnchor(rawDeltaAnchor) : null;
  const prefix = incremental ? threadPrefix(session, targetThreadId) : null;
  const chunks = [];
  let expectedOffset;
  let expectedVersion;
  let expectedBytes;
  let expectedEncoding;
  let expectedRawOffset = 0;
  let expectedRawBytes;
  let expectedIsDelta = false;
  let storedVersion;
  let pendingUserActions;
  let sidebarState;

  const validateDeltaPayload = (delta) => {
    if (
      !sanitizedAnchor ||
      !delta ||
      typeof delta !== 'object' ||
      delta.keepCount !== sanitizedAnchor.keepCount ||
      !Array.isArray(delta.tailMessages)
    ) {
      throw new Error('The host sent an invalid thread delta.');
    }
    return delta;
  };

  const finalizeAssembledRaw = (joinedRaw, { isDelta, extras }) => {
    let parsed;
    try {
      parsed = JSON.parse(joinedRaw.toString('utf8'));
    } catch {
      throw new Error('The host sent a malformed thread.');
    }
    if (isDelta) {
      const threadDelta = validateDeltaPayload(parsed);
      const nextAnchor = advanceThreadDeltaAnchor(sanitizedAnchor, threadDelta.tailMessages);
      return {
        ok: true,
        threadDelta,
        ...(nextAnchor ? { deltaAnchor: nextAnchor } : {}),
        ...extras(),
      };
    }
    if (incremental && remoteState.clientSessions.get(session.key) === session) {
      rememberThreadPrefix(session, targetThreadId, splitPrefixChunks(joinedRaw));
    }
    const nextAnchor = buildThreadDeltaAnchor(parsed?.messages);
    return {
      ok: true,
      thread: parsed,
      ...(nextAnchor ? { deltaAnchor: nextAnchor } : {}),
      ...extras(),
    };
  };

  for (;;) {
    const response = await sendSessionRequest(session, {
      t: 'thread',
      threadId: targetThreadId,
      threadChunking: true,
      ...(supportsGzip && expectedOffset === undefined ? { threadCompression: 'gzip' } : {}),
      ...(sanitizedAnchor && expectedOffset === undefined ? { deltaAnchor: sanitizedAnchor } : {}),
      ...(incremental && expectedOffset === undefined ? { threadChunkHashes: prefix?.hashes ?? [] } : {}),
      ...(expectedOffset === undefined && typeof knownVersion === 'string' && knownVersion
        ? { knownVersion: knownVersion.slice(0, 200) }
        : {}),
      ...(expectedOffset === undefined ? {} : { threadOffset: expectedOffset }),
      ...(expectedVersion === undefined ? {} : { threadVersion: expectedVersion }),
    }, REQUEST_TIMEOUT_MS);
    if (!response.ok) return { ok: false, error: response.error ?? 'Thread fetch failed.' };
    if (expectedOffset === undefined && typeof response.storedVersion === 'string') {
      storedVersion = response.storedVersion.slice(0, 200);
    }
    if (response.unchanged === true && expectedOffset === undefined) {
      return { ok: true, unchanged: true, storedVersion };
    }
    // Ordinary and older hosts return the complete thread in one response.
    if (expectedOffset === undefined && Array.isArray(response.pendingUserActions)) {
      pendingUserActions = response.pendingUserActions;
    }
    // Absent from older hosts: the mirror then keeps what listings say.
    if (expectedOffset === undefined) sidebarState = sanitizeThreadSidebarState(response.sidebarState) ?? undefined;
    const extras = () => ({
      ...(storedVersion ? { storedVersion } : {}),
      ...(pendingUserActions ? { pendingUserActions } : {}),
      ...(sidebarState ? { sidebarState } : {}),
    });
    if (response.thread !== undefined && expectedOffset === undefined) {
      clearThreadPrefixes(session, targetThreadId);
      const nextAnchor = buildThreadDeltaAnchor(response.thread?.messages);
      return {
        ok: true,
        thread: response.thread,
        ...(nextAnchor ? { deltaAnchor: nextAnchor } : {}),
        ...extras(),
      };
    }
    if (
      response.threadDelta &&
      typeof response.threadDelta === 'object' &&
      expectedOffset === undefined
    ) {
      const threadDelta = validateDeltaPayload(response.threadDelta);
      const nextAnchor = advanceThreadDeltaAnchor(sanitizedAnchor, threadDelta.tailMessages);
      return {
        ok: true,
        threadDelta,
        ...(nextAnchor ? { deltaAnchor: nextAnchor } : {}),
        ...extras(),
      };
    }
    // Single-shot gzipped thread or delta.
    if (
      typeof response.threadGzip === 'string' &&
      response.threadEncoding === 'gzip' &&
      expectedOffset === undefined
    ) {
      const isDelta = response.threadDelta === true;
      if (isDelta && !sanitizedAnchor) {
        throw new Error('The host sent an unsolicited thread delta.');
      }
      const rawBytes = response.threadRawBytes;
      const rawOffset = response.threadRawOffset === undefined ? 0 : response.threadRawOffset;
      if (
        typeof response.threadVersion !== 'string' ||
        !Number.isSafeInteger(rawBytes) ||
        rawBytes <= 0 ||
        rawBytes > MAX_THREAD_TRANSFER_BYTES ||
        !Number.isSafeInteger(rawOffset) ||
        rawOffset < 0 ||
        rawOffset >= rawBytes ||
        (isDelta && rawOffset !== 0) ||
        (rawOffset > 0 && (!prefix || rawOffset > prefix.bytes || rawOffset % THREAD_CHUNK_BYTES !== 0))
      ) {
        throw new Error('The host sent an invalid compressed thread.');
      }
      const compressed = Buffer.from(response.threadGzip, 'base64');
      if (compressed.length === 0 || compressed.length > MAX_THREAD_TRANSFER_BYTES) {
        throw new Error('The host sent an invalid compressed thread.');
      }
      let rawTail;
      try {
        rawTail = await decompressThreadPayload(compressed, {
          maxOutputLength: rawBytes - rawOffset,
        });
      } catch {
        throw new Error('The host sent a malformed compressed thread.');
      }
      if (rawOffset + rawTail.length !== rawBytes) {
        throw new Error('The host sent an incomplete compressed thread.');
      }
      const joinedRaw =
        rawOffset > 0
          ? Buffer.concat([...prefix.chunks.slice(0, rawOffset / THREAD_CHUNK_BYTES), rawTail], rawBytes)
          : rawTail;
      if (hashChunk(joinedRaw) !== response.threadVersion) {
        throw new Error('The host sent a malformed thread.');
      }
      return finalizeAssembledRaw(joinedRaw, { isDelta, extras });
    }

    if (response.threadEncoding !== undefined && response.threadEncoding !== 'gzip') {
      throw new Error('The host sent an unsupported thread encoding.');
    }
    const chunkEncoding = response.threadEncoding === 'gzip' ? 'gzip' : null;
    const chunkIsDelta = response.threadDelta === true;
    if (chunkIsDelta && !sanitizedAnchor) {
      throw new Error('The host sent an unsolicited thread delta.');
    }
    if (expectedOffset === undefined) {
      expectedEncoding = chunkEncoding;
      expectedIsDelta = chunkIsDelta;
      if (chunkEncoding === 'gzip') {
        const rawBytes = response.threadRawBytes;
        const rawOffset = response.threadRawOffset === undefined ? 0 : response.threadRawOffset;
        if (
          !Number.isSafeInteger(rawBytes) ||
          rawBytes <= 0 ||
          rawBytes > MAX_THREAD_TRANSFER_BYTES ||
          !Number.isSafeInteger(rawOffset) ||
          rawOffset < 0 ||
          rawOffset >= rawBytes ||
          (chunkIsDelta && rawOffset !== 0) ||
          (rawOffset > 0 && (!prefix || rawOffset > prefix.bytes || rawOffset % THREAD_CHUNK_BYTES !== 0))
        ) {
          throw new Error('The host sent an invalid thread chunk.');
        }
        expectedRawBytes = rawBytes;
        expectedRawOffset = rawOffset;
      } else if (
        !chunkIsDelta &&
        prefix &&
        response.threadOffset > 0 &&
        response.threadOffset <= prefix.bytes &&
        response.threadOffset % THREAD_CHUNK_BYTES === 0
      ) {
        expectedOffset = response.threadOffset;
        chunks.push(...prefix.chunks.slice(0, expectedOffset / THREAD_CHUNK_BYTES));
      }
    } else if (
      chunkEncoding !== expectedEncoding ||
      chunkIsDelta !== expectedIsDelta ||
      (expectedEncoding === 'gzip' &&
        (response.threadRawBytes !== expectedRawBytes ||
          (response.threadRawOffset === undefined ? 0 : response.threadRawOffset) !== expectedRawOffset))
    ) {
      throw new Error('The host sent an invalid thread chunk.');
    }

    if (
      typeof response.threadChunk !== 'string' ||
      !Number.isSafeInteger(response.threadOffset) ||
      response.threadOffset !== (expectedOffset ?? 0) ||
      typeof response.threadVersion !== 'string' ||
      !Number.isSafeInteger(response.threadBytes) ||
      response.threadBytes <= 0 ||
      response.threadBytes > MAX_THREAD_TRANSFER_BYTES ||
      (expectedVersion !== undefined && response.threadVersion !== expectedVersion) ||
      (expectedBytes !== undefined && response.threadBytes !== expectedBytes)
    ) {
      throw new Error('The host sent an invalid thread chunk.');
    }
    const chunk = Buffer.from(response.threadChunk, 'base64');
    if (chunk.length === 0 || chunk.length > THREAD_CHUNK_BYTES) {
      throw new Error('The host sent an invalid thread chunk.');
    }
    chunks.push(chunk);
    expectedVersion = response.threadVersion;
    expectedBytes = response.threadBytes;
    const receivedBytes = response.threadOffset + chunk.length;
    if (response.nextThreadOffset === null) {
      if (receivedBytes !== expectedBytes) throw new Error('The host sent an incomplete thread.');
      let joinedRaw;
      if (expectedEncoding === 'gzip') {
        const wireCompressed = Buffer.concat(chunks, expectedBytes);
        let rawTail;
        try {
          rawTail = await decompressThreadPayload(wireCompressed, {
            maxOutputLength: expectedRawBytes - expectedRawOffset,
          });
        } catch {
          throw new Error('The host sent a malformed compressed thread.');
        }
        if (expectedRawOffset + rawTail.length !== expectedRawBytes) {
          throw new Error('The host sent an incomplete thread.');
        }
        joinedRaw =
          expectedRawOffset > 0
            ? Buffer.concat([...prefix.chunks.slice(0, expectedRawOffset / THREAD_CHUNK_BYTES), rawTail], expectedRawBytes)
            : rawTail;
        if (hashChunk(joinedRaw) !== expectedVersion) {
          throw new Error('The host sent a malformed thread.');
        }
      } else {
        joinedRaw = Buffer.concat(chunks, expectedBytes);
        if ((incremental || expectedIsDelta) && hashChunk(joinedRaw) !== expectedVersion) {
          throw new Error('The host sent a malformed thread.');
        }
      }
      return finalizeAssembledRaw(joinedRaw, { isDelta: expectedIsDelta, extras });
    }
    if (
      !Number.isSafeInteger(response.nextThreadOffset) ||
      response.nextThreadOffset !== receivedBytes ||
      response.nextThreadOffset >= expectedBytes
    ) {
      throw new Error('The host sent an invalid thread chunk.');
    }
    expectedOffset = response.nextThreadOffset;
  }
};

export const runRemoteTurn = async ({
  machineId,
  threadId,
  projectId,
  prompt,
  context,
  attachments,
  modelId,
  accessMode,
  reasoningEffort,
  codexServiceTier,
  grokServiceTier,
  claudeContextWindow,
  suppressPromptSuggestions,
  fleetJobId,
  spawnedBy,
  fromAgent,
  hopDepth,
  remoteOriginChain,
  turnKey,
} = {}) => {
  try {
    const targetMachineId = String(machineId ?? '');
    const requestedAccessMode = sanitizeAccessMode(accessMode);
    const requestedReasoningEffort = sanitizeReasoningEffort(reasoningEffort);
    const requestedCodexServiceTier = sanitizeCodexServiceTier(codexServiceTier);
    const requestedGrokServiceTier = sanitizeGrokServiceTier(grokServiceTier);
    const requestedClaudeContextWindow = sanitizeClaudeContextWindow(claudeContextWindow);
    const requestedHopDepth = sanitizeHopDepth(hopDepth);
    const requestedOriginChain = sanitizeRemoteOriginChain(remoteOriginChain);
    // The turn's files go first (often already there: the prompt box started
    // them); the turn names them by upload id.
    const uploaded = (await uploadAttachmentsToHost(targetMachineId, attachments)).map(
      ({ uploadId, hostPath, transfer, attachment }) => ({
        uploadId,
        hostPath,
        transfer,
        localPath: String(attachment.path),
        name: String(attachment?.name ?? ''),
        ...(attachment?.snapshot ? { snapshot: attachment.snapshot } : {}),
      })
    );
    let response;
    try {
      response = await clientRequest(
        targetMachineId,
        {
          t: 'runTurn',
          ...(fleetJobId ? { fleetJobId } : {}),
          ...(threadId ? { threadId: String(threadId) } : {}),
          ...(projectId ? { projectId: String(projectId) } : {}),
          ...(modelId ? { modelId: String(modelId) } : {}),
          ...(requestedAccessMode ? { accessMode: requestedAccessMode } : {}),
          ...(requestedReasoningEffort ? { reasoningEffort: requestedReasoningEffort } : {}),
          ...(requestedCodexServiceTier ? { codexServiceTier: requestedCodexServiceTier } : {}),
          ...(requestedGrokServiceTier ? { grokServiceTier: requestedGrokServiceTier } : {}),
          ...(requestedClaudeContextWindow ? { claudeContextWindow: requestedClaudeContextWindow } : {}),
          ...(suppressPromptSuggestions === true ? { suppressPromptSuggestions: true } : {}),
          ...(requestedHopDepth !== undefined ? { hopDepth: requestedHopDepth } : {}),
          ...(requestedOriginChain ? { remoteOriginChain: requestedOriginChain } : {}),
          ...(uploaded.length > 0
            ? {
                attachments: uploaded.map(({ uploadId, name, snapshot }) => ({
                  uploadId,
                  name,
                  ...(snapshot ? { snapshot } : {}),
                })),
              }
            : {}),
          prompt: String(prompt ?? ''),
          ...(typeof context === 'string' && context.trim() ? { context: context.slice(0, MAX_TURN_CONTEXT_CHARS) } : {}),
          ...(!threadId && typeof spawnedBy?.threadId === 'string' && spawnedBy.threadId
            ? { spawnedBy: { threadId: spawnedBy.threadId } }
            : {}),
          // An agent here sent the turn (machine_run_agent), not the user.
          ...(fromAgent === true ? { fromAgent: true } : {}),
        },
        (Number.isFinite(remoteState.deps?.runTurnTimeoutMs)
          ? Math.max(1, remoteState.deps.runTurnTimeoutMs)
          : RUN_TURN_TIMEOUT_MS) +
          (Number.isFinite(remoteState.deps?.clientResponseGraceMs)
            ? Math.max(0, remoteState.deps.clientResponseGraceMs)
            : CLIENT_RESPONSE_GRACE_MS),
        {
          extendOnClaim: true,
          // The host made (or found) the turn's thread and is starting it: tell
          // the renderer its id now, so the turn streams here while it starts.
          onClaimed:
            typeof turnKey === 'string' && turnKey
              ? (hostThreadId) =>
                  remoteState.deps.broadcast('remote:event', {
                    machineId: targetMachineId,
                    kind: 'turnClaimed',
                    payload: { turnKey, threadId: hostThreadId },
                  })
              : undefined,
        }
      );
    } catch (error) {
      settleHostUploads(uploaded, { ok: false, error: error?.message });
      throw error;
    }
    settleHostUploads(uploaded, { ok: response.ok === true, error: response.error });
    return {
      ok: response.ok === true,
      threadId: typeof response.threadId === 'string' ? response.threadId : undefined,
      // Where each attachment landed on the host, so the controller's mirror
      // can show its own copy.
      ...(uploaded.length > 0
        ? {
            attachments: uploaded
              .filter((item) => item.hostPath)
              .map(({ hostPath, localPath }) => ({ hostPath, localPath })),
          }
        : {}),
      error: response.ok ? undefined : (response.error ?? 'The remote turn could not start.'),
    };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/** Name the host threads this machine shows, so their streams come through. */
export const followRemoteThreads = async ({ machineId, threadIds } = {}) => {
  try {
    const response = await clientRequest(String(machineId ?? ''), {
      t: 'follow',
      threadIds: (Array.isArray(threadIds) ? threadIds : []).slice(0, 64).map(String),
    });
    return { ok: response.ok === true };
  } catch (error) {
    return clientErrorResult(error);
  }
};

const unsupportedMessage = (response, what) =>
  response.error === 'Unsupported request.' ? `That machine cannot ${what} yet. Update Durango Code on it.` : null;

/** The questions and approvals a host thread's agent is waiting on. */
export const listRemoteQuestions = async ({ machineId, threadId } = {}) => {
  try {
    const response = await clientRequest(String(machineId ?? ''), { t: 'questions', threadId: String(threadId ?? '') });
    if (!response.ok) {
      return {
        ok: false,
        error: unsupportedMessage(response, 'share agent questions') ?? response.error ?? 'Could not read the questions.',
      };
    }
    return { ok: true, questions: Array.isArray(response.questions) ? response.questions : [] };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/** Answer one of them there. */
export const answerRemoteQuestion = async ({ machineId, threadId, runId, requestId, answers, op } = {}) => {
  try {
    const response = await clientRequest(
      String(machineId ?? ''),
      {
        t: 'answerQuestion', threadId: String(threadId ?? ''), runId: String(runId ?? ''), requestId,
        // Omit answers so older hosts reject a dismissal instead of submitting an empty form.
        ...(op === 'dismiss' ? { op } : { answers }),
      },
      (Number.isFinite(remoteState.deps?.requestTimeoutMs)
        ? Math.max(1, remoteState.deps.requestTimeoutMs)
        : REQUEST_TIMEOUT_MS) +
        (Number.isFinite(remoteState.deps?.clientResponseGraceMs)
          ? Math.max(0, remoteState.deps.clientResponseGraceMs)
          : CLIENT_RESPONSE_GRACE_MS),
      { extendOnClaim: true }
    );
    if (!response.ok) {
      return {
        ok: false,
        error: unsupportedMessage(response, 'take answers') ?? response.error ?? 'The answer was not accepted.',
      };
    }
    return { ok: true };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/**
 * Done, Reply (with files), Dismiss or Watch on an action a host thread asked
 * the user for (request_user_action).
 */
export const remoteUserAction = async ({
  machineId,
  threadId,
  actionId,
  op,
  reply,
  attachments,
  watching,
  secretAnswer,
  answeredBy,
} = {}) => {
  try {
    const targetMachineId = String(machineId ?? '');
    const uploaded =
      op === 'reply'
        ? (await uploadAttachmentsToHost(targetMachineId, attachments)).map(({ uploadId, transfer, attachment }) => ({
            uploadId,
            transfer,
            name: String(attachment?.name ?? ''),
          }))
        : [];
    let response;
    try {
      response = await clientRequest(
        targetMachineId,
        {
          t: 'userAction',
          threadId: String(threadId ?? ''),
          actionId: String(actionId ?? ''),
          op,
          ...(op === 'reply'
            ? { reply: String(reply ?? ''), attachments: uploaded.map(({ uploadId, name }) => ({ uploadId, name })) }
            : {}),
          ...(op === 'watch' ? { watching: watching === true } : {}),
          ...(op === 'secret' ? { secretAnswer } : {}),
          ...(typeof answeredBy?.botName === 'string' && answeredBy.botName
            ? { answeredBy: { botName: answeredBy.botName.slice(0, 80) } }
            : {}),
        },
        (Number.isFinite(remoteState.deps?.requestTimeoutMs)
          ? Math.max(1, remoteState.deps.requestTimeoutMs)
          : REQUEST_TIMEOUT_MS) +
          (Number.isFinite(remoteState.deps?.clientResponseGraceMs)
            ? Math.max(0, remoteState.deps.clientResponseGraceMs)
            : CLIENT_RESPONSE_GRACE_MS),
        { extendOnClaim: true }
      );
    } catch (error) {
      settleHostUploads(uploaded, { ok: false, error: error?.message });
      throw error;
    }
    settleHostUploads(uploaded, { ok: response.ok === true, error: response.error });
    if (!response.ok) {
      return {
        ok: false,
        error:
          unsupportedMessage(response, 'take user action answers') ?? response.error ?? 'That machine did not take it.',
      };
    }
    return { ok: true };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/** What a host's turns changed in one file, line by line. */
export const fetchRemoteTurnDiff = async ({ machineId, ids, root, path: file } = {}) => {
  try {
    const response = await clientRequest(String(machineId ?? ''), {
      t: 'turnDiff',
      ids: Array.isArray(ids) ? ids.map(String) : [],
      root: String(root ?? ''),
      path: String(file ?? ''),
    });
    if (!response.ok) {
      return {
        ok: false,
        error:
          response.error === 'Unsupported request.'
            ? 'That machine cannot show changes yet. Update Durango Code on it.'
            : (response.error ?? 'Could not read the changes.'),
      };
    }
    return {
      ok: true,
      patches: (Array.isArray(response.patches) ? response.patches : [])
        .filter((entry) => typeof entry?.patch === 'string')
        .map((entry) => ({ patch: entry.patch, ...(entry.cut === true ? { cut: true } : {}) })),
    };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/** The branch (and Durango workspace) a host's thread works in. */
export const fetchRemoteThreadGit = async ({ machineId, threadId } = {}) => {
  try {
    const response = await clientRequest(String(machineId ?? ''), { t: 'threadGit', threadId: String(threadId ?? '') });
    if (!response.ok) {
      return {
        ok: false,
        error:
          response.error === 'Unsupported request.'
            ? 'That machine cannot report branches yet. Update Durango Code on it.'
            : (response.error ?? 'Could not read the branch.'),
      };
    }
    return {
      ok: true,
      branch: typeof response.branch === 'string' ? response.branch.slice(0, 300) : null,
      detachedHead: typeof response.detachedHead === 'string' ? response.detachedHead.slice(0, 64) : null,
      workspaceName: typeof response.workspaceName === 'string' ? response.workspaceName.slice(0, 200) : null,
      changeId: typeof response.changeId === 'string' ? response.changeId.slice(0, 100) : null,
      dirty: response.dirty === true,
    };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/**
 * Asks a paired host to clone a Durango Source repository it doesn't have and
 * add it as a project (an existing checkout is reused) → { ok, projectId }.
 * The clone can take a while (a monorepo), hence the long timeout.
 */
export const checkoutRemoteSource = async ({ machineId, repoId, name } = {}) => {
  try {
    const response = await clientRequest(
      String(machineId ?? ''),
      { t: 'checkoutSource', repoId: String(repoId ?? ''), ...(name ? { name: String(name).slice(0, 200) } : {}) },
      SOURCE_CHECKOUT_TIMEOUT_MS
    );
    return response.ok
      ? { ok: true, projectId: typeof response.projectId === 'string' ? response.projectId : undefined }
      : { ok: false, error: response.error ?? 'The host could not check out the repository.' };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/**
 * Send a message into a host thread's running turn ("Steer now"). ok = it is
 * in the turn; anything else stays the controller's to send later.
 */
export const steerRemoteTurn = async ({
  machineId,
  clientUserMessageId,
  threadId,
  prompt,
  attachments,
  callerAccessMode,
  hopDepth,
  remoteOriginChain,
  fromAgent,
} = {}) => {
  try {
    const targetMachineId = String(machineId ?? '');
    const requestedCallerAccessMode = sanitizeAccessMode(callerAccessMode);
    const requestedHopDepth = sanitizeHopDepth(hopDepth);
    const requestedOriginChain = sanitizeRemoteOriginChain(remoteOriginChain);
    const uploaded = (await uploadAttachmentsToHost(targetMachineId, attachments)).map(
      ({ uploadId, transfer, attachment }) => ({
        uploadId,
        transfer,
        name: String(attachment?.name ?? ''),
        ...(attachment?.snapshot ? { snapshot: attachment.snapshot } : {}),
      })
    );
    let response;
    let dispatched = false;
    try {
      response = await clientRequest(
        targetMachineId,
        {
          t: 'steerTurn',
          ...(clientUserMessageId ? { clientUserMessageId } : {}),
          threadId: String(threadId ?? ''),
          prompt: String(prompt ?? ''),
          ...(requestedCallerAccessMode ? { callerAccessMode: requestedCallerAccessMode } : {}),
          ...(requestedHopDepth !== undefined ? { hopDepth: requestedHopDepth } : {}),
          ...(requestedOriginChain ? { remoteOriginChain: requestedOriginChain } : {}),
          ...(fromAgent === true ? { fromAgent: true } : {}),
          ...(uploaded.length > 0
            ? { attachments: uploaded.map(({ transfer: _transfer, ...attachment }) => attachment) }
            : {}),
        },
        (Number.isFinite(remoteState.deps?.requestTimeoutMs)
          ? Math.max(1, remoteState.deps.requestTimeoutMs)
          : REQUEST_TIMEOUT_MS) +
          (Number.isFinite(remoteState.deps?.clientResponseGraceMs)
            ? Math.max(0, remoteState.deps.clientResponseGraceMs)
            : CLIENT_RESPONSE_GRACE_MS),
        { extendOnClaim: true, onDispatch: () => { dispatched = true; } }
      );
    } catch (error) {
      settleHostUploads(uploaded, { ok: false, error: error?.message });
      if (dispatched) return { ...clientErrorResult(error), deliveryUnconfirmed: true };
      throw error;
    }
    settleHostUploads(uploaded, { ok: response.ok === true, error: response.error });
    if (!response.ok) {
      return {
        ok: false,
        ...(response.deliveryUnconfirmed || /did not confirm the remote command|changed the host, but/i.test(response.error ?? '')
          ? { deliveryUnconfirmed: true } : {}),
        ...(response.notRunning === true ? { notRunning: true } : {}),
        error: unsupportedMessage(response, 'take steering messages') ?? response.error ?? 'Steer failed.',
      };
    }
    return { ok: true };
  } catch (error) {
    return clientErrorResult(error);
  }
};

export const stopRemoteTurn = async ({ machineId, threadId } = {}) => {
  try {
    const response = await clientRequest(
      String(machineId ?? ''),
      {
        t: 'stopTurn',
        threadId: String(threadId ?? ''),
      },
      (Number.isFinite(remoteState.deps?.requestTimeoutMs)
        ? Math.max(1, remoteState.deps.requestTimeoutMs)
        : REQUEST_TIMEOUT_MS) +
        (Number.isFinite(remoteState.deps?.clientResponseGraceMs)
          ? Math.max(0, remoteState.deps.clientResponseGraceMs)
          : CLIENT_RESPONSE_GRACE_MS),
      { extendOnClaim: true }
    );
    return response.ok ? { ok: true } : { ok: false, error: response.error ?? 'Stop failed.' };
  } catch (error) {
    return clientErrorResult(error);
  }
};

// Always use a distinct request. An older host must never interpret /btw as a turn.
export const remoteBtw = async ({
  machineId, threadId, action, exchangeId, question, modelId, reasoningEffort, codexServiceTier, grokServiceTier, claudeContextWindow,
} = {}) => {
  try {
    const response = await clientRequest(
      String(machineId ?? ''),
      {
        t: 'btw',
        threadId,
        action,
        ...(action === 'ask'
          ? { question, modelId, reasoningEffort, codexServiceTier, grokServiceTier, claudeContextWindow }
          : { exchangeId, ...(action === 'reply' ? { question } : {}) }),
      },
      REQUEST_TIMEOUT_MS + CLIENT_RESPONSE_GRACE_MS,
      { extendOnClaim: true }
    );
    if (!response.ok) {
      return { ok: false, error: unsupportedMessage(response, 'handle /btw') ?? response.error ?? 'Remote /btw failed.' };
    }
    return action === 'branch' ? { ok: true, threadId: response.threadId } : { ok: true };
  } catch (error) {
    return clientErrorResult(error);
  }
};

export const retryRemoteTurn = async ({ machineId, threadId, messageId, mode } = {}) => {
  const validMode = mode === 'retry' ? 'retry' : mode === 'continue' ? 'continue' : null;
  if (!validMode || !threadId || !messageId) {
    return { ok: false, error: 'Invalid retry request.' };
  }
  try {
    const response = await clientRequest(
      String(machineId ?? ''),
      {
        t: 'retryTurn',
        threadId: String(threadId ?? ''),
        messageId: String(messageId ?? ''),
        mode: validMode,
      },
      (Number.isFinite(remoteState.deps?.requestTimeoutMs)
        ? Math.max(1, remoteState.deps.requestTimeoutMs)
        : REQUEST_TIMEOUT_MS) +
        (Number.isFinite(remoteState.deps?.clientResponseGraceMs)
          ? Math.max(0, remoteState.deps.clientResponseGraceMs)
          : CLIENT_RESPONSE_GRACE_MS),
      { extendOnClaim: true }
    );
    if (!response.ok) {
      const unsupported = response.error === 'Unsupported request.';
      return {
        ok: false,
        ...(unsupported ? { unsupported: true } : {}),
        error: unsupportedMessage(response, 'retry failed turns on the host') ?? response.error ?? 'Retry failed.',
      };
    }
    return { ok: true };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/**
 * Settles, snoozes or pins (or undoes it for) a host thread, so that machine
 * files it like the mirror here: `state` as sanitizeThreadSidebarState.
 */
export const setRemoteThreadState = async ({ machineId, threadId, state } = {}) => {
  const sidebarState = sanitizeThreadSidebarState(state);
  if (!sidebarState) return { ok: false, error: 'Invalid thread state.' };
  try {
    const response = await clientRequest(
      String(machineId ?? ''),
      { t: 'threadState', threadId: String(threadId ?? ''), state: sidebarState },
      (Number.isFinite(remoteState.deps?.requestTimeoutMs)
        ? Math.max(1, remoteState.deps.requestTimeoutMs)
        : REQUEST_TIMEOUT_MS) +
        (Number.isFinite(remoteState.deps?.clientResponseGraceMs)
          ? Math.max(0, remoteState.deps.clientResponseGraceMs)
          : CLIENT_RESPONSE_GRACE_MS),
      { extendOnClaim: true }
    );
    if (!response.ok) {
      return {
        ok: false,
        error:
          unsupportedMessage(response, 'settle or snooze threads from here') ??
          response.error ??
          'That machine did not take it.',
      };
    }
    return { ok: true };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/**
 * Runs a shell command on a paired host (its `exec` request) →
 * { ok, exitCode, stdout, stderr, … } (see remote-exec.js) or { ok: false, error }.
 * Aborting `signal` cancels the command there.
 */
export const execOnRemoteMachine = async ({ machineId, command, cwd, projectId, stdin, timeoutMs, signal } = {}) => {
  const targetMachineId = String(machineId ?? '');
  const execId = crypto.randomUUID();
  const limit = Math.min(EXEC_MAX_TIMEOUT_MS, Math.max(1_000, Number(timeoutMs) || 120_000));
  if (signal?.aborted) return { ok: false, error: 'Cancelled before it started.' };
  // Cancel there only once the command was sent: clientRequest itself
  // refuses to send it after an abort.
  let dispatched = false;
  const onAbort = () => {
    if (dispatched) void clientRequest(targetMachineId, { t: 'execCancel', execId }).catch(() => {});
  };
  signal?.addEventListener?.('abort', onAbort, { once: true });
  try {
    const response = await clientRequest(
      targetMachineId,
      {
        t: 'exec',
        execId,
        command: String(command ?? ''),
        ...(typeof cwd === 'string' && cwd ? { cwd } : {}),
        ...(typeof projectId === 'string' && projectId ? { projectId } : {}),
        ...(typeof stdin === 'string' ? { stdin } : {}),
        timeoutMs: limit,
      },
      // The host ends the command at its timeout and kills it within a few
      // seconds; the reply may take that long on top.
      limit + 15_000 + CLIENT_RESPONSE_GRACE_MS,
      {
        signal,
        onDispatch: () => {
          dispatched = true;
        },
      }
    );
    if (!response.ok) {
      return {
        ok: false,
        error:
          response.error === 'Unsupported request.'
            ? 'That machine cannot run commands for other machines yet. Update Durango Code on it.'
            : (response.error ?? 'The command could not run.'),
      };
    }
    return response;
  } catch (error) {
    return clientErrorResult(error);
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
  }
};

/** A paired host's agent models (its `models` request) → { ok, models }. */
export const fetchRemoteModels = async ({ machineId } = {}) => {
  try {
    const response = await clientRequest(String(machineId ?? ''), { t: 'models' });
    return response.ok && Array.isArray(response.models)
      ? { ok: true, models: response.models }
      : { ok: false, error: response.error ?? 'Could not list the models there.' };
  } catch (error) {
    return clientErrorResult(error);
  }
};

const SKILL_PUSH_TIMEOUT_MS = 30_000;

/** A paired host's installed skills (its `skillsList` request). */
export const listRemoteSkills = async (machineId, options) => {
  const singleArg = machineId && typeof machineId === 'object' && options === undefined;
  const opts = singleArg ? machineId : (options ?? {});
  const targetMachineId = String(singleArg ? (machineId.machineId ?? '') : (machineId ?? ''));
  const projectDir =
    typeof opts?.projectDir === 'string' && opts.projectDir.trim() ? opts.projectDir.trim() : null;
  try {
    const response = await clientRequest(targetMachineId, {
      t: 'skillsList',
      ...(projectDir ? { projectDir } : {}),
    });
    if (!response.ok) {
      return {
        ok: false,
        error:
          unsupportedMessage(response, 'manage skills remotely') ??
          response.error ??
          'Could not list skills on that machine.',
      };
    }
    const { t: _t, reqId: _reqId, ...rest } = response;
    return {
      ...rest,
      ok: true,
      skills: Array.isArray(response.skills) ? response.skills : [],
      userSkills: Array.isArray(response.userSkills) ? response.userSkills : [],
      projectSkills: Array.isArray(response.projectSkills) ? response.projectSkills : [],
    };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/** Enable or disable a skill on a paired host (its `skillsSetEnabled` request). */
export const setRemoteSkillEnabled = async (machineId, input) => {
  const singleArg = machineId && typeof machineId === 'object' && input === undefined;
  const opts = singleArg ? machineId : (input ?? {});
  const targetMachineId = String(singleArg ? (machineId.machineId ?? '') : (machineId ?? ''));
  const id = typeof opts?.id === 'string' ? opts.id.trim() : '';
  if (!id) return { ok: false, error: 'Invalid skill id.' };
  if (typeof opts?.enabled !== 'boolean') return { ok: false, error: 'Invalid enabled state.' };
  const skillPath =
    typeof opts?.path === 'string' && opts.path
      ? opts.path
      : typeof opts?.skillPath === 'string' && opts.skillPath
        ? opts.skillPath
        : undefined;
  const provider = typeof opts?.provider === 'string' && opts.provider ? opts.provider : undefined;
  const providers =
    opts?.providers && typeof opts.providers === 'object' && !Array.isArray(opts.providers)
      ? opts.providers
      : undefined;
  if (opts?.scope !== undefined && opts.scope !== null && opts.scope !== '' && opts.scope !== 'user' && opts.scope !== 'project') {
    return { ok: false, error: 'Invalid skill scope.' };
  }
  const scope = opts?.scope === 'user' || opts?.scope === 'project' ? opts.scope : undefined;
  const projectDir =
    typeof opts?.projectDir === 'string' && opts.projectDir.trim() ? opts.projectDir.trim() : null;
  try {
    const response = await clientRequest(targetMachineId, {
      t: 'skillsSetEnabled',
      id,
      ...(skillPath !== undefined ? { path: skillPath } : {}),
      enabled: opts.enabled,
      ...(provider !== undefined ? { provider } : {}),
      ...(providers !== undefined ? { providers } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(projectDir !== null ? { projectDir } : {}),
    });
    if (!response.ok) {
      return {
        ok: false,
        error:
          unsupportedMessage(response, 'manage skills remotely') ??
          response.error ??
          'Could not update the skill on that machine.',
      };
    }
    const { t: _t, reqId: _reqId, ...rest } = response;
    return { ...rest, ok: true };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/** Install a serialized skill bundle onto a paired host (its `skillsPush` request). */
export const pushSkillToRemote = async (machineId, input) => {
  const singleArg = machineId && typeof machineId === 'object' && input === undefined;
  const opts = singleArg ? machineId : (input ?? {});
  const targetMachineId = String(singleArg ? (machineId.machineId ?? '') : (machineId ?? ''));
  const id = typeof opts?.id === 'string' ? opts.id.trim() : '';
  if (!id) return { ok: false, error: 'Invalid skill id.' };
  if (!Array.isArray(opts?.files) || opts.files.length === 0) {
    return { ok: false, error: 'Skill bundle has no files.' };
  }
  if (opts?.scope !== undefined && opts.scope !== null && opts.scope !== '' && opts.scope !== 'user' && opts.scope !== 'project') {
    return { ok: false, error: 'Invalid skill scope.' };
  }
  const scope = opts?.scope === 'project' ? 'project' : 'user';
  const projectDir =
    typeof opts?.projectDir === 'string' && opts.projectDir.trim() ? opts.projectDir.trim() : null;
  const providers =
    opts?.providers && typeof opts.providers === 'object' && !Array.isArray(opts.providers)
      ? opts.providers
      : undefined;
  const overwrite = typeof opts?.overwrite === 'boolean' ? opts.overwrite : true;
  try {
    const response = await clientRequest(
      targetMachineId,
      {
        t: 'skillsPush',
        id,
        files: opts.files,
        scope,
        ...(projectDir !== null ? { projectDir } : {}),
        ...(providers !== undefined ? { providers } : {}),
        overwrite,
      },
      SKILL_PUSH_TIMEOUT_MS
    );
    if (!response.ok) {
      return {
        ok: false,
        error:
          unsupportedMessage(response, 'receive synced skills') ??
          response.error ??
          'Could not push the skill to that machine.',
      };
    }
    const { t: _t, reqId: _reqId, ...rest } = response;
    return { ...rest, ok: true };
  } catch (error) {
    return clientErrorResult(error);
  }
};

const HANDOVER_CHUNK_BYTES = 3 * 1024 * 1024;
const HANDOVER_IMPORT_TIMEOUT_MS = 180_000;

/** Preflight check on a target remote host before stopping a running source thread. */
export const handoverPreflightRemote = async ({ machineId, projectId, hasGitChanges = false, branch = null } = {}) => {
  const targetMachineId = String(machineId ?? '');
  try {
    const response = await clientRequest(targetMachineId, {
      t: 'handoverPreflight',
      projectId,
      hasGitChanges: Boolean(hasGitChanges),
      ...(branch ? { branch } : {}),
    });
    if (!response.ok) {
      return {
        ok: false,
        error:
          unsupportedMessage(response, 'hand over threads') ??
          response.error ??
          'Target machine cannot accept this thread handover right now.',
      };
    }
    return {
      ok: true,
      isDurangoRepo: response.isDurangoRepo === true,
      isGitRepo: response.isGitRepo === true,
      dirty: response.dirty === true,
    };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/** Pull a thread's transcript and git handover bundle from a remote host. */
export const handoverExportFromRemote = async ({
  machineId,
  threadId,
  stopIfRunning = true,
  targetMachineName = null,
} = {}) => {
  const sourceMachineId = String(machineId ?? '');
  try {
    const first = await clientRequest(
      sourceMachineId,
      {
        t: 'handoverExport',
        threadId: String(threadId ?? ''),
        stopIfRunning: Boolean(stopIfRunning),
        ...(targetMachineName ? { targetMachineName } : {}),
      },
      HANDOVER_IMPORT_TIMEOUT_MS
    );
    if (!first.ok) {
      return {
        ok: false,
        error:
          unsupportedMessage(first, 'hand over threads') ??
          first.error ??
          'Could not export the thread from that machine.',
      };
    }
    let compressed;
    if (typeof first.bundleBase64 === 'string' && first.bundleBase64) {
      compressed = Buffer.from(first.bundleBase64, 'base64');
    } else if (typeof first.transferId === 'string' && typeof first.chunkBase64 === 'string') {
      const chunks = [Buffer.from(first.chunkBase64, 'base64')];
      let nextOffset = first.nextOffset;
      while (typeof nextOffset === 'number') {
        const next = await clientRequest(
          sourceMachineId,
          { t: 'handoverExportChunk', transferId: first.transferId, offset: nextOffset },
          REQUEST_TIMEOUT_MS
        );
        if (!next.ok || typeof next.chunkBase64 !== 'string') {
          return { ok: false, error: next.error ?? 'Handover download was interrupted.' };
        }
        chunks.push(Buffer.from(next.chunkBase64, 'base64'));
        nextOffset = next.nextOffset;
      }
      compressed = Buffer.concat(chunks);
    } else {
      return { ok: false, error: 'Host returned an empty handover archive.' };
    }
    return {
      ok: true,
      wasRunning: first.wasRunning === true,
      project: first.project ?? null,
      compressed,
    };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/** Push a gzipped handover bundle to a target remote host and import/continue it there. */
export const handoverImportToRemote = async ({
  machineId,
  projectId,
  compressed,
  autoContinue = false,
} = {}) => {
  const targetMachineId = String(machineId ?? '');
  const buf = Buffer.isBuffer(compressed) ? compressed : Buffer.from(compressed);
  try {
    const session = await ensureClientSession(targetMachineId);
    const checked = session.hostFeatures.has('checkedHandover');
    if (autoContinue && !checked) {
      return { ok: false, error: 'Update Durango Code on the destination before continuing automatically.' };
    }
    let response;
    if (buf.length <= HANDOVER_CHUNK_BYTES) {
      response = await clientRequest(
        targetMachineId,
        {
          t: 'handoverImport',
          projectId,
          bundleBase64: buf.toString('base64'),
          autoContinue: Boolean(autoContinue),
        },
        HANDOVER_IMPORT_TIMEOUT_MS
      );
    } else {
      const begin = await clientRequest(
        targetMachineId,
        {
          t: 'handoverImportBegin',
          projectId,
          totalBytes: buf.length,
          autoContinue: Boolean(autoContinue),
        },
        REQUEST_TIMEOUT_MS
      );
      if (!begin.ok || typeof begin.transferId !== 'string') {
        return {
          ok: false,
          error:
            unsupportedMessage(begin, 'hand over threads') ??
            begin.error ??
            'Could not start handover transfer to that machine.',
        };
      }
      for (let offset = 0; offset < buf.length; offset += HANDOVER_CHUNK_BYTES) {
        const end = Math.min(buf.length, offset + HANDOVER_CHUNK_BYTES);
        const chunkRes = await clientRequest(
          targetMachineId,
          {
            t: 'handoverImportChunk',
            transferId: begin.transferId,
            chunkBase64: buf.subarray(offset, end).toString('base64'),
          },
          REQUEST_TIMEOUT_MS
        );
        if (!chunkRes.ok) {
          return { ok: false, error: chunkRes.error ?? 'Handover upload failed.' };
        }
      }
      response = await clientRequest(
        targetMachineId,
        {
          t: 'handoverImportCommit',
          transferId: begin.transferId,
        },
        HANDOVER_IMPORT_TIMEOUT_MS
      );
    }
    if (!response.ok) {
      return {
        ok: false,
        error:
          unsupportedMessage(response, 'hand over threads') ??
          response.error ??
          'Target machine could not import the thread.',
      };
    }
    const warnings = Array.isArray(response.warnings) ? response.warnings : [];
    if (!checked && warnings.length) {
      return { ok: false, error: `Check the imported copy on the destination. ${warnings.join(' ')} The source was kept.` };
    }
    return {
      ok: true,
      threadId: response.threadId,
      projectId: response.projectId ?? projectId,
      durangoWorkspace: response.durangoWorkspace ?? null,
      branch: response.branch ?? null,
      gitSummary: response.gitSummary ?? null,
      continued: Boolean(autoContinue && !response.error),
      warnings: response.error ? [`Continue manually. ${response.error}`, ...warnings] : warnings,
    };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/** Mark the old thread on a source remote host as handed over and settled. */
export const handoverFinalizeRemote = async ({ machineId, threadId, targetMachineName } = {}) => {
  const sourceMachineId = String(machineId ?? '');
  try {
    const response = await clientRequest(sourceMachineId, {
      t: 'handoverFinalize',
      threadId: String(threadId ?? ''),
      ...(targetMachineName ? { targetMachineName } : {}),
    });
    return response.ok ? { ok: true } : { ok: false, error: response.error ?? 'Could not finalize handover.' };
  } catch (error) {
    return clientErrorResult(error);
  }
};
