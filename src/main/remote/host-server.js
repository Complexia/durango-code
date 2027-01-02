import {
  compressThreadPayload,
  hashChunk,
  matchingThreadOffset,
  sanitizeDeltaAnchor,
  tryBuildThreadDelta,
} from './thread-transfer.js';
import crypto from 'node:crypto';
import net from 'node:net';
import {
  MAX_FRAME_BYTES,
  PQ_SUITE_V2,
  REMOTE_PROTOCOL_VERSION,
  SecureChannel,
  confirmationMac,
  createEphemeralKeyPair,
  decodeStrictBase64,
  deriveHandshakeKeys,
  deriveHandshakeKeysV2,
  derivePairingProofChallengeV2,
  generatePairingCode,
  handshakeTranscript,
  handshakeTranscriptV2,
  macsEqual,
  mlKemEncapsulate,
  pairingCodeToPsk,
  pairingCodeToPskV2,
} from '../remote-crypto.js';
import { sanitizeRemoteAntigravityHealth } from '../../remote-antigravity-health.js';
import { runExecCommand } from '../remote-exec.js';
import { wrapTcpSocket } from '../remote-transport.js';
import { optionalString } from '../lib/strings.js';
import {
  ACCESS_MODE_RANK,
  ENCRYPTED_FRAME_OVERHEAD_BYTES,
  FAIL_LIMIT,
  FAIL_WINDOW_MS,
  HANDSHAKE_FRAME_BYTES,
  HANDSHAKE_TIMEOUT_MS,
  HOST_FEATURES,
  MAX_INBOUND_CONNECTIONS,
  MAX_INBOUND_PER_IP,
  MAX_SESSIONS_PER_DEVICE,
  MAX_THREAD_TRANSFER_BYTES,
  MAX_THREAD_TRANSFERS,
  MAX_TURN_CONTEXT_CHARS,
  PAIRING_MAX_ATTEMPTS,
  PAIRING_TTL_MS,
  RELAY_SOURCE,
  REQUEST_TIMEOUT_MS,
  RUN_TURN_TIMEOUT_MS,
  THREAD_CHUNK_BYTES,
  THREAD_GZIP_MIN_BYTES,
  THREAD_SIDEBAR_STATE_KEYS,
  THREAD_TRANSFER_TTL_MS,
  WORKSPACE_EVENT_DEBOUNCE_MS,
  checkHostFirewall,
  hostAcceptingConnections,
  lanAddresses,
  localAddresses,
  mutatePersistedState,
  publishState,
  readLocalAntigravityHealth,
  refreshAccount,
  remoteState,
  requirePairingPersistence,
  sanitizeAccessMode,
  sanitizeClaudeContextWindow,
  sanitizeCodexServiceTier,
  sanitizeGrokServiceTier,
  sanitizeHopDepth,
  sanitizeReasoningEffort,
  sanitizeRemoteOriginChain,
  sanitizeThreadSidebarState,
} from './state.js';
import {
  discardResumableUploads,
  discardUnfinishedUploads,
  handleAttachmentRead,
  handleAttachmentUpload,
  handleUploadChunk,
  handleUploadDiscard,
  handleUploadOpen,
  handleUploadStatus,
  resolveUploadedAttachments,
  settleUploadedAttachments,
} from './host-uploads.js';
import { handleLinkedFileRead } from './host-linked-files.js';
import { readTurnDiff } from '../turn-diffs.js';
import {
  MAX_HANDOVER_ARCHIVE_BYTES,
  applyHandoverGitBundle,
  handoverCaptureIssue,
  captureHandoverGitBundle,
  checkGitHandoverTarget,
  decodeHandoverBundle,
  encodeHandoverBundle,
} from '../thread-handover-git.js';

// ---------------------------------------------------------------------------
// Host side: TCP server, pairing, inbound sessions, renderer command bridge,
// request dispatcher, and host → controller push events.

const rateLimitKeyFor = (ip, deviceId = null) =>
  ip === RELAY_SOURCE && deviceId ? `${RELAY_SOURCE}:${deviceId}` : ip;

const registerHandshakeFailure = (key) => {
  if (!key) return;
  const now = Date.now();
  // Sweep expired entries so a rotating source range can't grow the map for
  // the life of the process.
  for (const [entryKey, value] of remoteState.handshakeFailures) {
    if (value.resetAt <= now) remoteState.handshakeFailures.delete(entryKey);
  }
  const entry = remoteState.handshakeFailures.get(key);
  if (!entry || entry.resetAt <= now) {
    remoteState.handshakeFailures.set(key, { count: 1, resetAt: now + FAIL_WINDOW_MS });
  } else {
    entry.count += 1;
  }
};

const isRateLimited = (key) => {
  if (!key) return false;
  const entry = remoteState.handshakeFailures.get(key);
  if (!entry) return false;
  if (entry.resetAt <= Date.now()) {
    remoteState.handshakeFailures.delete(key);
    return false;
  }
  return entry.count >= FAIL_LIMIT;
};

// Resolves once the listener is up (or has failed) so a configure → pair
// sequence never races the async bind.
export const startServer = (port) =>
  new Promise((resolve) => {
    if (remoteState.shuttingDown) {
      resolve();
      return;
    }
    remoteState.listenError = null;
    const createdServer = net.createServer((socket) =>
      handleInboundConnection(wrapTcpSocket(socket), { ip: socket.remoteAddress ?? null })
    );
    remoteState.server = createdServer;
    createdServer.maxConnections = MAX_INBOUND_CONNECTIONS;
    createdServer.on('error', (error) => {
      remoteState.listenError = error?.message ?? String(error);
      remoteState.listening = false;
      remoteState.listeningPort = null;
      try {
        createdServer.close();
      } catch {}
      if (remoteState.server === createdServer) remoteState.server = null;
      publishState();
      resolve();
    });
    createdServer.listen(port, () => {
      // stopServer may have cleared the global reference while bind was still
      // pending. Close this exact server rather than consulting that now-null
      // reference, or it can survive shutdown as an orphan listener.
      if (remoteState.shuttingDown || remoteState.server !== createdServer) {
        try {
          createdServer.close();
        } catch {}
        if (remoteState.server === createdServer) remoteState.server = null;
        resolve();
        return;
      }
      remoteState.listening = true;
      remoteState.listeningPort = port;
      remoteState.listenError = null;
      publishState();
      void checkHostFirewall(port);
      resolve();
    });
  });

export const stopServer = () => {
  remoteState.hostAuthorizationGeneration += 1;
  cancelPendingRendererCommands('Incoming remote control stopped.', {
    unclaimedOnly: false,
    includeInternalStop: remoteState.shuttingDown,
  });
  stopActiveDeviceTurns(null, 'Incoming remote control stopped.');
  const activeServer = remoteState.server;
  remoteState.server = null;
  if (activeServer) {
    try {
      activeServer.close();
    } catch {}
  }
  remoteState.listening = false;
  remoteState.listeningPort = null;
  // Every inbound connection, handshaking ones included — server.close() only
  // stops new accepts, it does not touch sockets already open.
  for (const session of [...remoteState.inboundConnections]) {
    session.abortController?.abort(new Error('Incoming remote control stopped.'));
    session.channel.destroy();
  }
  remoteState.inboundConnections.clear();
  remoteState.hostSessions.clear();
  cancelRemotePairing();
};

export const startRemotePairing = () => {
  if (!remoteState.identity) {
    return { ok: false, error: remoteState.stateError ?? 'Remote control is unavailable on this machine.' };
  }
  if (!hostAcceptingConnections()) {
    return { ok: false, error: 'Enable remote control first.' };
  }
  if (!remoteState.currentUserId) {
    return { ok: false, error: 'Sign in to your Durango account first.', needsAuth: true };
  }
  try {
    requirePairingPersistence();
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  cancelRemotePairing();
  const code = generatePairingCode();
  const pskV2 = pairingCodeToPskV2(code);
  const pskV1 = pairingCodeToPsk(code);
  const nextPairing = {
    code,
    psk: pskV2,
    pskV2,
    pskV1,
    expiresAt: Date.now() + PAIRING_TTL_MS,
    attempts: 0,
    activeV2Sessions: new Set(),
    timer: null,
  };
  nextPairing.timer = setTimeout(() => {
    if (remoteState.pairing === nextPairing) cancelRemotePairing();
  }, PAIRING_TTL_MS);
  remoteState.pairing = nextPairing;
  publishState();
  return {
    ok: true,
    code,
    expiresAt: new Date(remoteState.pairing.expiresAt).toISOString(),
    addresses: localAddresses(),
    port: remoteState.listeningPort,
  };
};

export const cancelRemotePairing = ({ preserveSession = null } = {}) => {
  if (remoteState.pairing?.timer) clearTimeout(remoteState.pairing.timer);
  const hadPairing = Boolean(remoteState.pairing);
  remoteState.pairing = null;
  // Pairing proof verification belongs to the exact live code/session. Code
  // cancellation, expiry, or replacement must stop stale Cloud work instead
  // of merely making its eventual result unusable.
  for (const session of [...remoteState.inboundConnections]) {
    if (session === preserveSession || session.mode !== 'pair') continue;
    session.abortController?.abort(new Error('The pairing code was cancelled.'));
    session.channel.destroy(new Error('The pairing code was cancelled.'));
  }
  if (hadPairing) publishState();
  return { ok: true };
};

export const revokeRemoteDevice = async ({ deviceId } = {}) => {
  if (remoteState.shuttingDown) return { ok: false, error: 'Remote control is shutting down.' };
  try {
    requirePairingPersistence();
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  const id = String(deviceId ?? '');
  let outcome;
  try {
    outcome = await mutatePersistedState({
      mutate: () => {
        const nextDevices = remoteState.hostDevices.filter((device) => device.id !== id);
        if (nextDevices.length === remoteState.hostDevices.length) {
          return { changed: false, value: { found: false } };
        }
        remoteState.hostDevices = nextDevices;
        return { value: { found: true } };
      },
    });
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  if (!outcome.value?.found) return { ok: false, error: 'Device not found.' };
  retireHostDeviceAuthorization(id, 'This controlling device was revoked.');
  discardResumableUploads(id);
  publishState();
  return { ok: true };
};

const activePairing = () => {
  if (!remoteState.pairing) return null;
  if (remoteState.pairing.expiresAt <= Date.now()) {
    cancelRemotePairing();
    return null;
  }
  if (remoteState.pairing.attempts >= PAIRING_MAX_ATTEMPTS) return null;
  return remoteState.pairing;
};

/**
 * Charge a pairing attempt against the exact code this connection challenged.
 * On v2 pairing, this runs BEFORE sending serverConfirm (so an attacker who
 * connects directly to the host still burns 1 of 5 attempts even if they
 * disconnect before sending client confirm).
 */
const consumePairingAttempt = (challengedPairing, { cancelIfExhausted = true } = {}) => {
  if (!remoteState.pairing || !challengedPairing || challengedPairing !== remoteState.pairing) return;
  remoteState.pairing.attempts += 1;
  if (cancelIfExhausted && remoteState.pairing.attempts >= PAIRING_MAX_ATTEMPTS) {
    cancelRemotePairing();
  }
};

const isActivePairingChallenge = (session) =>
  Boolean(
    remoteState.pairing &&
      remoteState.pairing.expiresAt > Date.now() &&
      session.challengedPairing &&
      remoteState.pairing === session.challengedPairing &&
      (session.protocolVersion === REMOTE_PROTOCOL_VERSION ||
        remoteState.pairing.attempts < PAIRING_MAX_ATTEMPTS)
  );

const validHello = (message) =>
  message?.t === 'hello' &&
  (message.v === 1 || message.v === REMOTE_PROTOCOL_VERSION) &&
  (message.mode === 'pair' || message.mode === 'session') &&
  typeof message.pub === 'string' &&
  message.pub.length <= 256 &&
  (message.v !== REMOTE_PROTOCOL_VERSION ||
    (typeof message.pqPub === 'string' && message.pqPub.length > 0 && message.pqPub.length <= 4096)) &&
  typeof message.nonce === 'string' &&
  message.nonce.length <= 128 &&
  (message.mode === 'pair' || (typeof message.deviceId === 'string' && message.deviceId.length <= 128));

const preAuthInboundCountForIp = (ip) => {
  let count = 0;
  for (const session of remoteState.inboundConnections) {
    if (session.ip === ip && !session.ready) count += 1;
  }
  return count;
};

const authenticatedCountForDevice = (deviceId) => {
  let count = 0;
  for (const session of remoteState.hostSessions) {
    if (session.ready && session.deviceId === deviceId) count += 1;
  }
  return count;
};

const updateHostDeviceMetadata = (session, updates) => {
  const deviceId = session?.deviceId;
  if (!deviceId) return;
  void mutatePersistedState({
    mutate: () => {
      const index = remoteState.hostDevices.findIndex((candidate) => candidate.id === deviceId);
      if (index === -1) return { changed: false };
      const current = remoteState.hostDevices[index];
      const next = { ...current, ...updates };
      const changed =
        next.lastSeenAt !== current.lastSeenAt ||
        (next.minProtocolVersion ?? 1) !== (current.minProtocolVersion ?? 1);
      if (!changed) return { changed: false };
      const nextDevices = remoteState.hostDevices.slice();
      nextDevices[index] = next;
      remoteState.hostDevices = nextDevices;
      return { value: next };
    },
    afterPersist: (updated) => {
      if (!updated) return;
      for (const active of remoteState.hostSessions) {
        if (active.deviceId === deviceId) active.device = updated;
      }
      if (session.deviceId === deviceId) session.device = updated;
    },
  }).catch(() => {});
};

/**
 * The single inbound entry point, shared by accepted TCP sockets and relay
 * streams. `transport` is whichever pipe carried the connection; nothing below
 * this line knows or cares which, and no relay-supplied value influences
 * authentication.
 */
export const handleInboundConnection = (transport, { ip = null } = {}) => {
  if (
    isRateLimited(ip) ||
    remoteState.inboundConnections.size >= MAX_INBOUND_CONNECTIONS ||
    preAuthInboundCountForIp(ip) >= MAX_INBOUND_PER_IP
  ) {
    transport.destroy();
    return;
  }
  const channel = new SecureChannel(transport, { maxFrame: HANDSHAKE_FRAME_BYTES });
  const session = {
    channel,
    abortController: new AbortController(),
    ip,
    transportKind: transport.kind ?? 'unknown',
    protocolVersion: null,
    pqSuite: null,
    mode: null,
    deviceId: null,
    device: null,
    ready: false,
    stage: 'hello',
    eph: null,
    helloRaw: null,
    keys: null,
    transcript: null,
    authRealPsk: false,
    challengedPairing: null,
    serverConfirmSent: false,
    pairingInFlight: false,
    handshakeFailureCounted: false,
    // Chunked thread pulls in progress, one per thread (threadId → transfer).
    threadTransfers: new Map(),
    // Attachments the controller uploaded in this session: uploadId → file.
    uploads: new Map(),
    // Shell commands running for this controller (exec): execId → AbortController.
    execs: new Map(),
    // Streaming chunk backpressure coalescing state.
    pendingChunks: new Map(),
    streamSeqs: new Map(),
  };
  // A peer that opens a slot and then says nothing is as much of an abuse as a
  // bad MAC — it just costs the attacker less. Count it, so repeat offenders
  // hit the rate limit instead of holding the connection cap forever.
  const handshakeTimer = setTimeout(() => {
    registerHandshakeFailure(rateLimitKeyFor(ip, session.deviceId));
    channel.destroy();
  }, HANDSHAKE_TIMEOUT_MS);
  remoteState.inboundConnections.add(session);

  channel.onClose(() => {
    clearTimeout(handshakeTimer);
    clearSessionPendingChunks(session);
    clearThreadTransfer(session);
    clearHandoverTransfers(session);
    discardUnfinishedUploads(session);
    session.abortController.abort(new Error('The remote session closed.'));
    remoteState.inboundConnections.delete(session);
    session.challengedPairing?.activeV2Sessions?.delete(session);
    if (
      session.mode === 'pair' &&
      session.protocolVersion === REMOTE_PROTOCOL_VERSION &&
      session.stage === 'confirm' &&
      session.authRealPsk &&
      !session.handshakeFailureCounted
    ) {
      session.handshakeFailureCounted = true;
      registerHandshakeFailure(rateLimitKeyFor(ip, session.deviceId));
    }
    if (
      session.mode === 'pair' &&
      session.protocolVersion === REMOTE_PROTOCOL_VERSION &&
      session.challengedPairing &&
      session.challengedPairing === remoteState.pairing &&
      remoteState.pairing.attempts >= PAIRING_MAX_ATTEMPTS &&
      remoteState.pairing.activeV2Sessions.size === 0
    ) {
      cancelRemotePairing();
    }
    cancelPendingRendererCommands('The controlling device disconnected.', {
      unclaimedOnly: true,
      session,
    });
    if (remoteState.hostSessions.delete(session) && session.ready) publishState();
  });

  channel.onMessage((message, raw) => {
    if (session.stage === 'hello') {
      if (!validHello(message)) {
        registerHandshakeFailure(ip);
        channel.destroy();
        return;
      }
      const version = message.v === REMOTE_PROTOCOL_VERSION ? REMOTE_PROTOCOL_VERSION : 1;
      session.protocolVersion = version;
      session.pqSuite = version === REMOTE_PROTOCOL_VERSION ? PQ_SUITE_V2 : null;
      session.mode = message.mode;
      session.helloRaw = Buffer.from(raw);
      let psk = null;
      if (message.mode === 'pair') {
        const current = activePairing();
        if (current) {
          psk = version === REMOTE_PROTOCOL_VERSION ? current.pskV2 : current.pskV1;
          session.authRealPsk = true;
          // Remember which code this connection was challenged against, so a
          // later failure charges that code and not its replacement.
          session.challengedPairing = current;
        }
      } else {
        session.deviceId = message.deviceId;
        if (isRateLimited(rateLimitKeyFor(ip, session.deviceId))) {
          channel.destroy();
          return;
        }
        session.device = remoteState.hostDevices.find((device) => device.id === message.deviceId) ?? null;
        // Anti-downgrade pinning: once a paired device has upgraded to v2,
        // refuse any v1 session handshake without an early hello-stage close
        // (substituting a random PSK so pinned deviceIds cannot be enumerated).
        const downgradedPinnedDevice = Boolean(
          version === 1 && session.device && (session.device.minProtocolVersion ?? 1) >= 2
        );
        if (
          !downgradedPinnedDevice &&
          session.device &&
          remoteState.currentUserId &&
          session.device.userId === remoteState.currentUserId
        ) {
          const decodedSecret = decodeStrictBase64(session.device.secret, 32);
          if (decodedSecret) {
            psk = decodedSecret;
            session.authRealPsk = true;
          }
        }
      }
      // Unknown device / no active pairing: continue with a random PSK so the
      // failure is indistinguishable from a wrong secret (no enumeration).
      if (!psk) psk = crypto.randomBytes(32);

      session.eph = createEphemeralKeyPair();
      const peerPublicDer = Buffer.from(message.pub, 'base64');
      if (version === REMOTE_PROTOCOL_VERSION) {
        let pqEnc;
        try {
          pqEnc = mlKemEncapsulate(Buffer.from(message.pqPub, 'base64'));
        } catch {
          registerHandshakeFailure(rateLimitKeyFor(ip, session.deviceId));
          channel.destroy();
          return;
        }
        const ackRaw = channel.send({
          t: 'helloAck',
          v: REMOTE_PROTOCOL_VERSION,
          pub: session.eph.publicDer.toString('base64'),
          pqCt: pqEnc.cipherText.toString('base64'),
          nonce: crypto.randomBytes(16).toString('base64'),
        });
        if (!ackRaw) return;
        session.transcript = handshakeTranscriptV2(session.helloRaw, ackRaw);
        try {
          session.keys = deriveHandshakeKeysV2({
            privateKey: session.eph.privateKey,
            peerPublicDer,
            mlKemSharedSecret: pqEnc.sharedSecret,
            psk,
            transcript: session.transcript,
            isClient: false,
          });
        } catch {
          registerHandshakeFailure(rateLimitKeyFor(ip, session.deviceId));
          channel.destroy();
          return;
        }
        // On v2 pairing, the host commits to the code FIRST (server-first confirm),
        // burning 1 of the 5 allowed attempts before emitting serverConfirm so a
        // direct-to-host attacker cannot harvest unlimited MACs, while a MITM
        // without the code gets ZERO MACs from the client.
        if (session.mode === 'pair') {
          if (session.authRealPsk) {
            session.challengedPairing.activeV2Sessions.add(session);
            consumePairingAttempt(session.challengedPairing, { cancelIfExhausted: false });
          }
          channel.send({
            t: 'confirm',
            mac: confirmationMac(session.keys.macKey, 'server', session.transcript).toString('base64'),
          });
          session.serverConfirmSent = true;
        }
      } else {
        const ackRaw = channel.send({
          t: 'helloAck',
          v: 1,
          pub: session.eph.publicDer.toString('base64'),
          nonce: crypto.randomBytes(16).toString('base64'),
        });
        if (!ackRaw) return;
        session.transcript = handshakeTranscript(session.helloRaw, ackRaw);
        try {
          session.keys = deriveHandshakeKeys({
            privateKey: session.eph.privateKey,
            peerPublicDer,
            psk,
            transcript: session.transcript,
            isClient: false,
          });
        } catch {
          registerHandshakeFailure(rateLimitKeyFor(ip, session.deviceId));
          channel.destroy();
          return;
        }
      }
      session.stage = 'confirm';
      return;
    }

    if (session.stage === 'confirm') {
      if (
        session.mode === 'pair' &&
        session.protocolVersion === 1 &&
        session.challengedPairing &&
        session.challengedPairing.attempts >= PAIRING_MAX_ATTEMPTS
      ) {
        channel.destroy();
        return;
      }
      const expected = confirmationMac(session.keys.macKey, 'client', session.transcript);
      let received = null;
      try {
        received = Buffer.from(String(message?.mac ?? ''), 'base64');
      } catch {}
      if (message?.t !== 'confirm' || !session.authRealPsk || !received || !macsEqual(expected, received)) {
        // A pairing attempt while this machine shows no code can never
        // succeed and is what a controller pairing by code alone sends to
        // each of the account's machines in turn (pairByCode): don't let it
        // count toward the rate limit that relay connections share, or a few
        // mistyped codes would lock this machine out of the relay. Pairing
        // attempts against a live code, and session handshakes, still count.
        const pairWithoutCode = session.mode === 'pair' && !session.challengedPairing;
        if (!pairWithoutCode && !session.handshakeFailureCounted) {
          session.handshakeFailureCounted = true;
          registerHandshakeFailure(rateLimitKeyFor(ip, session.deviceId));
        }
        if (session.mode === 'pair') {
          if (session.protocolVersion === 1) {
            consumePairingAttempt(session.challengedPairing);
          } else {
            session.challengedPairing?.activeV2Sessions?.delete(session);
            if (
              session.challengedPairing &&
              session.challengedPairing === remoteState.pairing &&
              remoteState.pairing.attempts >= PAIRING_MAX_ATTEMPTS &&
              remoteState.pairing.activeV2Sessions.size === 0
            ) {
              cancelRemotePairing();
            }
          }
        }
        channel.destroy();
        return;
      }
      // The PSK was chosen at hello; re-authorize against live state before
      // promoting. A connection parked between hello and confirm must not
      // survive a revoke, a sign-out, or the listener being turned off — none
      // of which can reach a session that is not yet in hostSessions.
      if (session.mode === 'session') {
        const device = remoteState.hostDevices.find((candidate) => candidate.id === session.deviceId);
        if (
          !hostAcceptingConnections() ||
          !remoteState.currentUserId ||
          !device ||
          device.userId !== remoteState.currentUserId ||
          (session.protocolVersion === 1 && (device.minProtocolVersion ?? 1) >= 2) ||
          authenticatedCountForDevice(device.id) >= MAX_SESSIONS_PER_DEVICE
        ) {
          channel.destroy();
          return;
        }
        session.device = device;
      } else if (!hostAcceptingConnections() || !remoteState.currentUserId || !isActivePairingChallenge(session)) {
        channel.destroy();
        return;
      }
      if (!session.serverConfirmSent) {
        channel.send({
          t: 'confirm',
          mac: confirmationMac(session.keys.macKey, 'server', session.transcript).toString('base64'),
        });
      }
      channel.enableEncryption({
        ...session.keys,
        version: session.protocolVersion,
        isClient: false,
      });
      // Authenticated: allow full-size frames (thread transcripts).
      channel.setMaxFrame(MAX_FRAME_BYTES);
      clearTimeout(handshakeTimer);
      session.stage = session.mode === 'pair' ? 'pairing' : 'established';
      if (session.mode === 'pair') {
        // Same-account authorization is separate from possession of the
        // pairing code. Bind the controller's short-lived Orion Cloud proof
        // to this connection and this host so it cannot be replayed against a
        // different pairing session or used as an account bearer credential.
        session.accountChallenge = crypto.randomBytes(32).toString('base64url');
        channel.send({
          t: 'pairChallenge',
          host: { id: remoteState.identity.machineId, name: remoteState.identity.machineName },
          challenge: session.accountChallenge,
        });
      } else {
        session.ready = true;
        remoteState.hostSessions.add(session);
        channel.transport?.onDrain?.(() => flushSessionPendingChunks(session));
        const metadataUpdates = {
          lastSeenAt: new Date().toISOString(),
          ...(session.protocolVersion >= 2 && (session.device.minProtocolVersion ?? 1) < 2
            ? { minProtocolVersion: session.protocolVersion }
            : {}),
        };
        updateHostDeviceMetadata(session, metadataUpdates);
        const antigravityHealth = readLocalAntigravityHealth({ triggerRefresh: true });
        channel.send({
          t: 'welcome',
          machine: { id: remoteState.identity.machineId, name: remoteState.identity.machineName },
          userId: remoteState.currentUserId,
          appVersion: remoteState.deps.getAppVersion?.() ?? null,
          features: remoteState.deps.hostFeatures ?? HOST_FEATURES,
          protocolVersion: session.protocolVersion,
          pqSuite: session.pqSuite,
          // Where this machine listens on its own networks: a controller that
          // reached it through the relay tries these first next time.
          lan:
            remoteState.listening && remoteState.listeningPort
              ? { port: remoteState.listeningPort, addresses: lanAddresses() }
              : null,
          ...(antigravityHealth ? { health: { antigravity: antigravityHealth } } : {}),
        });
        publishState();
      }
      return;
    }

    if (session.stage === 'pairing') {
      void handlePairRequest(session, message);
      return;
    }

    if (session.stage === 'established') {
      void handleHostRequest(session, message);
    }
  });
};

const handlePairRequest = async (session, message) => {
  if (session.pairingInFlight) return;
  session.pairingInFlight = true;
  const ownsPairingSession = () =>
    remoteState.inboundConnections.has(session) &&
    session.stage === 'pairing' &&
    hostAcceptingConnections() &&
    Boolean(remoteState.currentUserId) &&
    isActivePairingChallenge(session);
  const fail = (error) => {
    if (!remoteState.inboundConnections.has(session)) return;
    session.channel.send({ t: 'res', reqId: message?.reqId ?? null, ok: false, error });
    session.channel.close();
  };
  if (message?.t !== 'pair') return fail('Unexpected message.');
  const deviceId = String(message?.device?.id ?? '');
  const deviceName = String(message?.device?.name ?? '').slice(0, 120) || 'Unknown device';
  const accountProof = String(message?.accountProof ?? '');
  const controllerChallenge =
    typeof message?.controllerChallenge === 'string' ? message.controllerChallenge.trim() : '';
  if (!deviceId || deviceId.length > 128) return fail('Invalid device id.');
  if (!accountProof || accountProof.length > 16_384 || !session.accountChallenge) {
    return fail('The controller did not provide a valid Durango account proof.');
  }
  if (session.protocolVersion >= 2 && (!controllerChallenge || controllerChallenge.length < 16 || controllerChallenge.length > 256)) {
    return fail('The controller did not provide a valid pairing challenge.');
  }
  const hostAccountSession = await refreshAccount();
  if (!ownsPairingSession()) return;
  if (!remoteState.currentUserId || !hostAccountSession?.token) return fail('The host is signed out.');
  const expectedControllerChallenge =
    session.protocolVersion === REMOTE_PROTOCOL_VERSION
      ? derivePairingProofChallengeV2('controller', session.transcript, session.accountChallenge)
      : session.accountChallenge;
  let controllerUserId = null;
  try {
    controllerUserId = await remoteState.deps.verifyRemotePairingProof({
      proof: accountProof,
      challenge: expectedControllerChallenge,
      machineId: remoteState.identity.machineId,
      token: hostAccountSession.token,
      signal: session.abortController.signal,
    });
  } catch {}
  if (!ownsPairingSession()) return;
  const hostAccountSessionAfter = await refreshAccount();
  if (!ownsPairingSession()) return;
  if (!remoteState.currentUserId || !hostAccountSessionAfter?.token) return fail('The host is signed out.');
  if (!controllerUserId || controllerUserId !== remoteState.currentUserId) {
    return fail('Both machines must be signed in to the same Durango account.');
  }
  if (deviceId === remoteState.identity.machineId) return fail('A machine cannot pair with itself.');
  try {
    requirePairingPersistence();
  } catch (error) {
    return fail(error?.message ?? String(error));
  }

  let hostAccountProof = null;
  if (controllerChallenge) {
    const hostProofChallenge =
      session.protocolVersion === REMOTE_PROTOCOL_VERSION
        ? derivePairingProofChallengeV2('host', session.transcript, controllerChallenge)
        : controllerChallenge;
    try {
      hostAccountProof = await remoteState.deps.createRemotePairingProof({
        token: hostAccountSessionAfter.token,
        challenge: hostProofChallenge,
        machineId: deviceId,
        signal: session.abortController.signal,
      });
    } catch {
      if (!ownsPairingSession()) return;
      return fail('Could not authenticate the host Durango account.');
    }
    if (!ownsPairingSession()) return;
    if (typeof hostAccountProof !== 'string' || !hostAccountProof) {
      return fail('Could not authenticate the host Durango account.');
    }
  }

  const secret = crypto.randomBytes(32).toString('base64');
  const pairingUserId = remoteState.currentUserId;
  const existingDevice = remoteState.hostDevices.find((device) => device.id === deviceId) ?? null;
  const existingMinProtocolVersion = existingDevice?.minProtocolVersion ?? 1;
  if (session.protocolVersion < existingMinProtocolVersion) {
    return fail('Refused protocol downgrade while re-pairing a v2-pinned device.');
  }
  const minProtocolVersion = Math.max(
    existingMinProtocolVersion,
    session.protocolVersion >= 2 ? session.protocolVersion : 1
  );
  const stillOwnsPairing = () => ownsPairingSession() && remoteState.currentUserId === pairingUserId;
  let outcome;
  try {
    outcome = await mutatePersistedState({
      canStart: stillOwnsPairing,
      canCommit: stillOwnsPairing,
      mutate: () => {
        remoteState.hostDevices = remoteState.hostDevices.filter((device) => device.id !== deviceId);
        remoteState.hostDevices.push({
          id: deviceId,
          name: deviceName,
          userId: pairingUserId,
          secret,
          pairedAt: new Date().toISOString(),
          lastSeenAt: null,
          minProtocolVersion,
        });
      },
      // No await may separate the final ownership check, delivery of the
      // credential, and retirement of the single-use code.
      afterPersist: () => {
        // The replacement is durable now. Retire every session and unclaimed
        // renderer command authorized by the previous device secret before
        // handing the new secret to this pairing connection.
        retireHostDeviceAuthorization(deviceId, 'This controlling device was paired again.');
        session.channel.send({
          t: 'res',
          reqId: message?.reqId ?? null,
          ok: true,
          host: { id: remoteState.identity.machineId, name: remoteState.identity.machineName },
          userId: pairingUserId,
          secret,
          ...(hostAccountProof ? { hostAccountProof } : {}),
        });
        cancelRemotePairing({ preserveSession: session });
        session.channel.close();
      },
    });
  } catch (error) {
    return fail(error?.message ?? String(error));
  }
  if (!outcome.committed) return;
  publishState();
};

// Renderer command bridge (host side): remote runTurn/stopTurn are executed by
// the host's renderer exactly like local user actions, so the host UI and
// store stay authoritative. Same shape as the orchestration spawnRequest flow.
const currentHostSessionDevice = (session) => {
  const device = remoteState.hostDevices.find((candidate) => candidate.id === session?.deviceId);
  if (
    !remoteState.settings.enabled ||
    !remoteState.settings.allowIncoming ||
    !remoteState.currentUserId ||
    !hostAcceptingConnections() ||
    !session?.ready ||
    session.channel?.closed ||
    !remoteState.hostSessions.has(session) ||
    !device ||
    !session.device ||
    device.secret !== session.device.secret ||
    device.userId !== remoteState.currentUserId
  ) {
    return null;
  }
  return device;
};

const hostDeviceAuthorizationGeneration = (deviceId) =>
  remoteState.hostDeviceAuthorizationGenerations.get(deviceId) ?? 0;

const trackDeviceActiveTurn = (deviceId, threadId) => {
  if (!deviceId || typeof threadId !== 'string' || !threadId) return;
  let active = remoteState.deviceActiveTurns.get(deviceId);
  if (!active) {
    active = new Set();
    remoteState.deviceActiveTurns.set(deviceId, active);
  }
  active.add(threadId);
};

const untrackActiveThread = (threadId) => {
  if (typeof threadId !== 'string' || !threadId) return;
  for (const [deviceId, threads] of [...remoteState.deviceActiveTurns]) {
    if (threads.delete(threadId) && threads.size === 0) {
      remoteState.deviceActiveTurns.delete(deviceId);
    }
  }
};

const dispatchInternalStopTurn = (threadId, deviceId) => {
  if (remoteState.shuttingDown || typeof remoteState.deps?.dispatchRendererCommand !== 'function') return;
  const commandId = crypto.randomUUID();
  const expiresAt = Date.now() + REQUEST_TIMEOUT_MS;
  const timer = setTimeout(() => {
    remoteState.pendingRendererCommands.delete(commandId);
  }, REQUEST_TIMEOUT_MS);
  timer.unref?.();
  remoteState.pendingRendererCommands.set(commandId, {
    resolve: () => {},
    timer,
    claimed: false,
    onClaim: null,
    internalRevocationStop: true,
    authorization: null,
  });
  const delivered = remoteState.deps.dispatchRendererCommand({
    commandId,
    expiresAt,
    command: {
      kind: 'stopTurn',
      threadId,
      source: { machineId: deviceId, machineName: 'Revoked device' },
    },
  });
  if (delivered === 0) {
    clearTimeout(timer);
    remoteState.pendingRendererCommands.delete(commandId);
  }
};

const stopActiveDeviceTurns = (deviceId = null, reason = 'Remote control stopped.') => {
  const targets = [];
  for (const [ownerDeviceId, threads] of [...remoteState.deviceActiveTurns]) {
    if (deviceId && ownerDeviceId !== deviceId) continue;
    for (const threadId of threads) targets.push({ ownerDeviceId, threadId });
    remoteState.deviceActiveTurns.delete(ownerDeviceId);
  }
  for (const { ownerDeviceId, threadId } of targets) {
    if (typeof remoteState.deps?.stopTurn === 'function') {
      void Promise.resolve(remoteState.deps.stopTurn({ threadId, deviceId: ownerDeviceId, reason })).catch(() => {});
    }
    dispatchInternalStopTurn(threadId, ownerDeviceId);
  }
};

const pendingRendererCommandIsAuthorized = (pending) => {
  if (pending?.internalRevocationStop === true) return !remoteState.shuttingDown;
  const { authorization } = pending;
  const device = currentHostSessionDevice(authorization?.session);
  return Boolean(
    device &&
      authorization.hostGeneration === remoteState.hostAuthorizationGeneration &&
      authorization.deviceGeneration === hostDeviceAuthorizationGeneration(device.id)
  );
};

const settlePendingRendererCommand = (commandId, pending, result) => {
  if (remoteState.pendingRendererCommands.get(commandId) !== pending) return false;
  remoteState.pendingRendererCommands.delete(commandId);
  clearTimeout(pending.timer);
  pending.resolve(result);
  return true;
};

export const cancelPendingRendererCommands = (
  error,
  { unclaimedOnly = false, session = null, deviceId = null, includeInternalStop = false } = {}
) => {
  for (const [commandId, pending] of remoteState.pendingRendererCommands) {
    if (pending.internalRevocationStop && !includeInternalStop) continue;
    if (unclaimedOnly && pending.claimed) continue;
    if (session && pending.authorization?.session !== session) continue;
    if (deviceId && pending.authorization?.deviceId !== deviceId) continue;
    settlePendingRendererCommand(commandId, pending, { ok: false, error });
  }
};

export const notifyRemoteCommandRendererLost = () => {
  cancelPendingRendererCommands(
    'Open a Durango Code window on the host to run remote commands.',
    { unclaimedOnly: true }
  );
};

const retireHostDeviceAuthorization = (deviceId, reason) => {
  remoteState.hostDeviceAuthorizationGenerations.set(
    deviceId,
    hostDeviceAuthorizationGeneration(deviceId) + 1
  );
  cancelPendingRendererCommands(reason, { unclaimedOnly: false, deviceId });
  stopActiveDeviceTurns(deviceId, reason);
  // Includes established sessions and connections parked between hello and
  // confirm. Rotation/revocation retires the old credential everywhere.
  for (const session of [...remoteState.inboundConnections]) {
    if (session.deviceId === deviceId) session.channel.destroy(new Error(reason));
  }
};

const requestRendererCommand = (command, timeoutMs, session, onClaim = null) => {
  const device = currentHostSessionDevice(session);
  if (!device) {
    return Promise.resolve({ ok: false, error: 'The controlling device is no longer authorized.' });
  }
  const commandId = crypto.randomUUID();
  const expiresAt = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const pending = remoteState.pendingRendererCommands.get(commandId);
      if (pending) {
        settlePendingRendererCommand(commandId, pending, {
          ok: false,
          error: 'The host did not respond in time.',
        });
      }
    }, timeoutMs);
    timer.unref?.();
    const pending = {
      resolve,
      timer,
      claimed: false,
      steer: command.kind === 'steerTurn',
      onClaim,
      authorization: {
        session,
        deviceId: device.id,
        hostGeneration: remoteState.hostAuthorizationGeneration,
        deviceGeneration: hostDeviceAuthorizationGeneration(device.id),
      },
    };
    remoteState.pendingRendererCommands.set(commandId, pending);
    const delivered = remoteState.deps.dispatchRendererCommand({ commandId, expiresAt, command });
    // On macOS the app remains alive after its last window closes. Reject
    // immediately when broadcast had no renderer recipient instead of leaving
    // the controller waiting for the command timeout.
    if (delivered === 0 && remoteState.pendingRendererCommands.get(commandId) === pending) {
      settlePendingRendererCommand(commandId, pending, {
        ok: false,
        error: 'Open a Durango Code window on the host to run remote commands.',
      });
    }
  });
};

// A run command may spend most of its timeout downloading linked-task media or
// preparing an embedded terminal. The renderer atomically claims ownership
// immediately before it starts the actual turn. Once claimed, the startup
// deadline can no longer report a timeout before that start; a shorter result
// deadline still protects against a renderer disappearing mid-response.
export const claimRemoteCommand = ({ commandId, threadId } = {}) => {
  const pending = remoteState.pendingRendererCommands.get(commandId);
  if (!pending || pending.claimed) return { ok: false };
  if (!pendingRendererCommandIsAuthorized(pending)) {
    settlePendingRendererCommand(commandId, pending, {
      ok: false,
      error: 'The controlling device is no longer authorized.',
    });
    return { ok: false };
  }
  pending.claimed = true;
  clearTimeout(pending.timer);
  const completionTimeoutMs = Number.isFinite(remoteState.deps?.rendererCommandCompletionTimeoutMs)
    ? Math.max(1, remoteState.deps.rendererCommandCompletionTimeoutMs)
    : REQUEST_TIMEOUT_MS;
  pending.timer = setTimeout(() => {
    if (remoteState.pendingRendererCommands.get(commandId) !== pending) return;
    remoteState.pendingRendererCommands.delete(commandId);
    pending.resolve({
      ok: false, error: 'The host did not confirm the remote command in time.',
      ...(pending.steer ? { deliveryUnconfirmed: true } : {}),
    });
  }, completionTimeoutMs);
  pending.timer.unref?.();
  try {
    pending.onClaim?.(completionTimeoutMs, typeof threadId === 'string' ? threadId : null);
  } catch {}
  return { ok: true };
};

export const resolveRemoteCommand = (payload) => {
  const pending = remoteState.pendingRendererCommands.get(payload?.commandId);
  if (!pending) return { ok: false };
  settlePendingRendererCommand(payload.commandId, pending, {
    ok: payload?.ok === true,
    ...(payload?.deliveryUnconfirmed === true ? { deliveryUnconfirmed: true } : {}),
    ...(payload?.notRunning === true ? { notRunning: true } : {}),
    threadId: typeof payload?.threadId === 'string' ? payload.threadId : undefined,
    projectId: typeof payload?.projectId === 'string' ? payload.projectId : undefined,
    error: typeof payload?.error === 'string' ? payload.error : undefined,
  });
  return { ok: true };
};

const buildSnapshot = async () => {
  const state = (await remoteState.deps.readStoreState()) ?? {};
  const threadIndex = remoteState.deps.readThreadsIndex
    ? await remoteState.deps.readThreadsIndex()
    : { entries: (await remoteState.deps.readThreadsFile())?.threads ?? [] };
  const entries = Array.isArray(threadIndex?.entries) ? threadIndex.entries : [];
  // A thread whose subagent waits on the user waits on the user: roll
  // questions and actions up to the top-level thread a controller lists.
  const rootOf = (() => {
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    return (id) => {
      let current = id;
      const seen = new Set();
      for (;;) {
        const parentId = parentIdOf(byId.get(current));
        if (!parentId || seen.has(parentId) || !byId.has(parentId)) return current;
        seen.add(current);
        current = parentId;
      }
    };
  })();
  const waitingRoots = new Set();
  const actionsByRoot = new Map();
  for (const entry of entries) {
    const shell = entry?.shell ?? entry;
    if (!shell?.id || shell.remote) continue;
    const root = rootOf(shell.id);
    if (remoteState.deps.hasPendingQuestions?.(shell.id) === true) waitingRoots.add(root);
    if (Array.isArray(shell.userActions) && shell.userActions.length > 0) {
      if (!actionsByRoot.has(root)) actionsByRoot.set(root, []);
      actionsByRoot.get(root).push(...shell.userActions.map((action) => ({ ...action, ownerThreadId: shell.id })));
    }
  }
  const projects = [
    ...(state.noProject ? [state.noProject] : []),
    ...(Array.isArray(state.projects) ? state.projects : []),
  ];
  // Durango Source repository ids let a controller match these projects to
  // its own checkouts of the same repositories.
  const repoIds = remoteState.deps.projectRepoIds
    ? await remoteState.deps.projectRepoIds(projects).catch(() => null)
    : null;
  return {
    machine: { id: remoteState.identity.machineId, name: remoteState.identity.machineName },
    capturedAt: new Date().toISOString(),
    // Remote clients group threads by these entries. Include the scratch
    // workspace on the wire without adding it to the host's saved projects.
    projects: projects.map((project) => ({
      id: project.id,
      name: project.name,
      path: project.path,
      repoId: repoIds?.get?.(project.path) ?? null,
    })),
    threads: entries
      .map((entry) => ({ shell: entry?.shell ?? entry, summary: entry?.summary ?? null, entry }))
      // A thread that itself runs on another machine is that machine's to
      // list: mirroring a mirror would loop between two paired machines.
      // Threads that were handed over to another machine are also omitted.
      .filter(({ shell }) => shell && typeof shell.id === 'string' && !shell.remote && !shell.handedOverTo)
      .map(({ shell, summary, entry }) => {
        const base = {
          id: shell.id,
          projectId: shell.projectId,
          parentThreadId: shell.parentThreadId ?? null,
          subagent: Boolean(shell.subagent),
          // Its type (Explore, general-purpose, …), for a controller's subagent switcher.
          ...(typeof shell.subagent?.kind === 'string' && shell.subagent.kind
            ? { subagentKind: shell.subagent.kind.slice(0, 200) }
            : {}),
          // Started by an agent on a paired machine: that machine lists it
          // under the thread there instead of in its sidebar.
          ...(typeof shell.spawnedBy?.machineId === 'string' && typeof shell.spawnedBy?.threadId === 'string'
            ? { spawnedBy: { machineId: shell.spawnedBy.machineId, threadId: shell.spawnedBy.threadId } }
            : {}),
          title: shell.title,
          status: shell.status,
          modelId: shell.modelId,
          createdAt: shell.createdAt,
          updatedAt: entry.updatedAt ?? summary?.lastMessage?.ts ?? shell.messages?.at?.(-1)?.ts ?? shell.createdAt,
          messageCount: Number.isSafeInteger(entry.messageCount)
            ? entry.messageCount
            : Number.isSafeInteger(summary?.messageCount)
              ? summary.messageCount
              : Array.isArray(shell.messages)
                ? shell.messages.length
                : 0,
        };
        // Subagent threads ride along for clients that show them under their
        // parent (app.durango.sh, a desktop's subagent switcher); the details
        // below are for listing threads in a controller's sidebar, which
        // never lists them.
        if (base.parentThreadId || base.subagent) return base;
        const userActions = actionsByRoot.get(shell.id) ?? [];
        return {
          ...base,
          ...(summary && typeof summary === 'object' ? { summary } : {}),
          // What the thread (or a subagent of it) waits on the user for, so a
          // controller's sidebar can say "Needs you" without opening it.
          ...(userActions.length > 0 ? { userActions } : {}),
          ...(waitingRoots.has(shell.id) ? { waitingOnQuestion: true } : {}),
          // Where the thread sits in the sidebar there. A controller follows
          // changes to these (settle, snooze, pin) and sends its own back
          // (`threadState`), so both machines file the thread the same way.
          settledAt: optionalString(shell.settledAt),
          snoozedAt: optionalString(shell.snoozedAt),
          pinnedAt: optionalString(shell.pinnedAt),
          hiddenFromRecent: shell.hiddenFromRecent === true,
          workspaceName: optionalString(shell.durangoWorkspace?.name),
          ...(optionalString(shell.startedByBot) ? { startedByBot: optionalString(shell.startedByBot) } : {}),
          ...(optionalString(shell.startedByBotId) ? { startedByBotId: optionalString(shell.startedByBotId) } : {}),
          // What the controller's prompt box shows for the thread.
          settings: Object.fromEntries(
            [
              'accessMode',
              'codexReasoningEffort',
              'codexServiceTier',
              'claudeReasoningEffort',
              'claudeContextWindow',
              'grokReasoningEffort',
              'grokServiceTier',
              'museReasoningEffort',
              'antigravityReasoningEffort',
              'openCodeReasoningEffort',
            ]
              .filter((key) => typeof shell[key] === 'string')
              .map((key) => [key, shell[key]])
          ),
        };
      }),
  };
};

// A frame larger than MAX_FRAME_BYTES ends the connection, so a host with
// very many threads progressively trims optional fields and older entries
// until the full serialized response frame is guaranteed to fit.
const SNAPSHOT_SOFT_LIMIT_BYTES = 6 * 1024 * 1024;
const FRAME_SAFETY_MARGIN_BYTES = 64;
const SNAPSHOT_MAX_ENVELOPE_BYTES = MAX_FRAME_BYTES - ENCRYPTED_FRAME_OVERHEAD_BYTES - FRAME_SAFETY_MARGIN_BYTES;

const snapshotResponseBytes = (reqId, snapshot) =>
  Buffer.byteLength(JSON.stringify({ t: 'res', reqId, ok: true, snapshot }), 'utf8');

export const fitSnapshot = (snapshot, { reqId = null, maxBytes = SNAPSHOT_MAX_ENVELOPE_BYTES } = {}) => {
  const limit = Math.max(1024, Math.min(maxBytes, SNAPSHOT_MAX_ENVELOPE_BYTES));
  if (snapshotResponseBytes(reqId, snapshot) <= Math.min(SNAPSHOT_SOFT_LIMIT_BYTES, limit)) return snapshot;
  const strippedSummary = {
    ...snapshot,
    threads: (Array.isArray(snapshot.threads) ? snapshot.threads : []).map(
      ({ summary: _summary, settings: _settings, ...thread }) => thread
    ),
  };
  if (snapshotResponseBytes(reqId, strippedSummary) <= limit) return strippedSummary;
  const compactThreads = strippedSummary.threads.map((thread) => ({
    id: thread.id,
    projectId: thread.projectId,
    parentThreadId: thread.parentThreadId ?? null,
    subagent: Boolean(thread.subagent),
    title: typeof thread.title === 'string' ? thread.title.slice(0, 120) : '',
    status: thread.status,
    modelId: thread.modelId,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    messageCount: thread.messageCount,
    ...(thread.waitingOnQuestion ? { waitingOnQuestion: true } : {}),
  }));
  const strippedMetadata = { ...strippedSummary, threads: compactThreads };
  if (snapshotResponseBytes(reqId, strippedMetadata) <= limit) return strippedMetadata;
  // Still over the frame ceiling: keep the most recently updated threads first
  // via binary search so the response never exceeds MAX_FRAME_BYTES.
  const sortedThreads = compactThreads
    .slice()
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  let projects = Array.isArray(strippedMetadata.projects) ? strippedMetadata.projects : [];
  if (snapshotResponseBytes(reqId, { ...strippedMetadata, projects, threads: [] }) > limit) {
    projects = projects.map((project) => ({
      id: project.id,
      name: String(project.name ?? '').slice(0, 80),
      path: String(project.path ?? '').slice(0, 256),
      repoId: project.repoId ?? null,
    }));
    while (
      projects.length > 0 &&
      snapshotResponseBytes(reqId, { ...strippedMetadata, projects, threads: [] }) > limit
    ) {
      projects = projects.slice(0, Math.floor(projects.length / 2));
    }
  }
  let lo = 0;
  let hi = sortedThreads.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = { ...strippedMetadata, projects, threads: sortedThreads.slice(0, mid) };
    if (snapshotResponseBytes(reqId, candidate) <= limit) lo = mid;
    else hi = mid - 1;
  }
  return { ...strippedMetadata, projects, threads: sortedThreads.slice(0, lo) };
};

// Kept in sync with src/app/remote-control-policy.ts (remoteThreadRuntime):
// remote turns on Claude Code CLI terminal threads are rejected there, so the
// model catalog must not offer that entry to remote controllers either.
const REMOTE_UNSUPPORTED_MODEL_ID = 'claude:claude-code-cli';

// Shape every entry explicitly: the discovered catalog is an internal object
// (per-provider CLI details may grow fields) and must not be serialized
// verbatim onto the wire.
const buildModelCatalog = (models) =>
  (Array.isArray(models) ? models : [])
    .filter((model) => typeof model?.id === 'string' && model.id !== REMOTE_UNSUPPORTED_MODEL_ID)
    .map((model) => ({
      id: model.id,
      providerId: String(model.providerId ?? ''),
      providerLabel: String(model.providerLabel ?? ''),
      label: String(model.label ?? ''),
      slug: String(model.slug ?? ''),
      ...(typeof model.shortcut === 'string' ? { shortcut: model.shortcut } : {}),
      ...(model.favorite === true ? { favorite: true } : {}),
      ...(Array.isArray(model.reasoningVariants)
        ? { reasoningVariants: model.reasoningVariants.filter((value) => typeof value === 'string') }
        : {}),
      ...(typeof model.available === 'boolean' ? { available: model.available } : {}),
      ...(typeof model.unavailableReason === 'string'
        ? { unavailableReason: model.unavailableReason }
        : {}),
    }));

const MAX_SKILL_BUNDLE_FILES = 500;
const MAX_SKILL_BUNDLE_BYTES = 4 * 1024 * 1024;
const MAX_SKILL_BUNDLE_BASE64_CHARS = Math.ceil(MAX_SKILL_BUNDLE_BYTES / 3) * 4 + MAX_SKILL_BUNDLE_FILES * 4;
const SKILLS_LIST_SOFT_LIMIT_BYTES = 6 * 1024 * 1024;

const parseSkillProviders = (value) => {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'Invalid providers map.' };
  }
  const entries = Object.entries(value);
  if (entries.length > 32) return { ok: false, error: 'Too many providers.' };
  const providers = {};
  for (const [key, enabled] of entries) {
    if (!key || key.length > 64 || typeof enabled !== 'boolean') {
      return { ok: false, error: 'Invalid providers map.' };
    }
    providers[key] = enabled;
  }
  return { ok: true, value: providers };
};

const parseSkillScope = (value, { defaultScope = undefined } = {}) => {
  if (value === undefined || value === null || value === '') return { ok: true, value: defaultScope };
  if (value === 'user' || value === 'project') return { ok: true, value };
  return { ok: false, error: 'Invalid skill scope.' };
};

const parseOptionalProjectDir = (value) => {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: 'Invalid project directory.' };
  const trimmed = value.trim();
  return { ok: true, value: trimmed ? trimmed.slice(0, 4096) : null };
};

const parseSkillBundleFiles = (rawFiles) => {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    return { ok: false, error: 'Skill bundle has no files.' };
  }
  if (rawFiles.length > MAX_SKILL_BUNDLE_FILES) {
    return { ok: false, error: `Skill bundle exceeds the ${MAX_SKILL_BUNDLE_FILES}-file limit.` };
  }
  const files = [];
  let totalBytes = 0;
  let totalBase64Chars = 0;
  for (const entry of rawFiles) {
    if (!entry || typeof entry !== 'object') {
      return { ok: false, error: 'Invalid skill bundle file entry.' };
    }
    if (
      typeof entry.relPath !== 'string' ||
      !entry.relPath.trim() ||
      entry.relPath.length > 1024 ||
      entry.relPath.includes('\0')
    ) {
      return { ok: false, error: 'Invalid skill file path.' };
    }
    if (typeof entry.contentBase64 !== 'string') {
      return { ok: false, error: 'Invalid skill file content.' };
    }
    totalBase64Chars += entry.contentBase64.length;
    if (totalBase64Chars > MAX_SKILL_BUNDLE_BASE64_CHARS) {
      return { ok: false, error: 'Skill bundle exceeds the 4 MB size limit.' };
    }
    totalBytes += Buffer.byteLength(entry.contentBase64, 'base64');
    if (totalBytes > MAX_SKILL_BUNDLE_BYTES) {
      return { ok: false, error: 'Skill bundle exceeds the 4 MB size limit.' };
    }
    files.push({ relPath: entry.relPath, contentBase64: entry.contentBase64 });
  }
  return { ok: true, value: files };
};

const shapeSkillsListPayload = (result) => {
  if (!result || typeof result !== 'object') {
    return { ok: false, error: 'Could not list skills on this host.' };
  }
  return {
    ok: result.ok === true,
    ...(Array.isArray(result.skills) ? { skills: result.skills } : {}),
    ...(Array.isArray(result.userSkills) ? { userSkills: result.userSkills } : {}),
    ...(Array.isArray(result.projectSkills) ? { projectSkills: result.projectSkills } : {}),
    ...(typeof result.projectDir === 'string' || result.projectDir === null
      ? { projectDir: result.projectDir }
      : {}),
    ...(typeof result.projectDirError === 'string' && result.projectDirError
      ? { projectDirError: result.projectDirError }
      : {}),
    ...(typeof result.skillsPath === 'string' ? { skillsPath: result.skillsPath } : {}),
    ...(typeof result.disabledPath === 'string' ? { disabledPath: result.disabledPath } : {}),
    ...(typeof result.projectSkillsPath === 'string' || result.projectSkillsPath === null
      ? { projectSkillsPath: result.projectSkillsPath }
      : {}),
    ...(typeof result.homeDir === 'string' ? { homeDir: result.homeDir } : {}),
    ...(Array.isArray(result.roots) ? { roots: result.roots } : {}),
    ...(Array.isArray(result.projectRoots) ? { projectRoots: result.projectRoots } : {}),
    ...(typeof result.error === 'string' && result.error ? { error: result.error } : {}),
  };
};

const compactSkillList = (list) =>
  Array.isArray(list)
    ? list.map((skill) => {
        if (!skill || typeof skill !== 'object') return skill;
        const { files: _files, locations: _locations, conflicts: _conflicts, ...rest } = skill;
        return typeof rest.description === 'string' && rest.description.length > 500
          ? { ...rest, description: rest.description.slice(0, 500) }
          : rest;
      })
    : list;

const frameSizeForResponse = (reqId, payload) =>
  Buffer.byteLength(JSON.stringify({ t: 'res', reqId, ...payload }), 'utf8') + ENCRYPTED_FRAME_OVERHEAD_BYTES;

const fitSkillsListPayload = (reqId, result) => {
  const shaped = shapeSkillsListPayload(result);
  if (frameSizeForResponse(reqId, shaped) <= SKILLS_LIST_SOFT_LIMIT_BYTES) return shaped;
  const compacted = {
    ...shaped,
    ...(Array.isArray(shaped.skills) ? { skills: compactSkillList(shaped.skills) } : {}),
    ...(Array.isArray(shaped.userSkills) ? { userSkills: compactSkillList(shaped.userSkills) } : {}),
    ...(Array.isArray(shaped.projectSkills) ? { projectSkills: compactSkillList(shaped.projectSkills) } : {}),
  };
  if (frameSizeForResponse(reqId, compacted) <= MAX_FRAME_BYTES) return compacted;
  return { ok: false, error: 'Skills list is too large to transfer safely.' };
};

// A controller may pull a few large threads at once (one per open pane), so
// transfers are kept per thread, a few at most: the oldest goes first.

const dropThreadTransfer = (session, threadId) => {
  const transfer = session.threadTransfers?.get(threadId);
  if (!transfer) return;
  clearTimeout(transfer.expiryTimer);
  session.threadTransfers.delete(threadId);
};

const clearThreadTransfer = (session) => {
  for (const threadId of [...(session.threadTransfers?.keys() ?? [])]) dropThreadTransfer(session, threadId);
};

const retainThreadTransfer = (
  session,
  threadId,
  serialized,
  { encoding = null, rawOffset = 0, rawBytes = serialized.length, version = null, isDelta = false } = {}
) => {
  dropThreadTransfer(session, threadId);
  if (session.channel?.closed) return null;
  while (session.threadTransfers.size >= MAX_THREAD_TRANSFERS) {
    dropThreadTransfer(session, session.threadTransfers.keys().next().value);
  }
  const transfer = {
    threadId,
    serialized,
    encoding,
    rawOffset,
    rawBytes,
    isDelta,
    version: version ?? crypto.createHash('sha256').update(serialized).digest('base64url'),
    expiryTimer: null,
  };
  transfer.expiryTimer = setTimeout(() => {
    if (session.threadTransfers.get(threadId) === transfer) session.threadTransfers.delete(threadId);
  }, THREAD_TRANSFER_TTL_MS);
  transfer.expiryTimer.unref?.();
  session.threadTransfers.set(threadId, transfer);
  return transfer;
};

const indexEntries = async () => {
  if (!remoteState.deps?.readThreadsIndex) return [];
  try {
    const index = await remoteState.deps.readThreadsIndex();
    return Array.isArray(index?.entries) ? index.entries : [];
  } catch {
    return [];
  }
};

const parentIdOf = (entry) => entry?.parentThreadId ?? entry?.shell?.parentThreadId ?? null;

/** A thread's subagent threads here, at any depth. */
const descendantThreadIds = async (threadId, entries = null) => {
  const all = entries ?? (await indexEntries());
  const children = new Map();
  for (const entry of all) {
    const parentId = parentIdOf(entry);
    if (!parentId) continue;
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId).push(entry.id);
  }
  const found = [];
  const queue = [threadId];
  const seen = new Set(queue);
  while (queue.length > 0 && found.length < 500) {
    for (const child of children.get(queue.shift()) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      found.push(child);
      queue.push(child);
    }
  }
  return found;
};

/**
 * The actions a thread or any of its subagents waits on the user for here,
 * each with the thread that asked (`ownerThreadId`): a controller shows them
 * on the thread it lists (it doesn't list subagents).
 */
const pendingUserActionsOf = async (threadId, entries = null) => {
  const all = entries ?? (await indexEntries());
  const byId = new Map(all.map((entry) => [entry.id, entry]));
  const ids = [threadId, ...(await descendantThreadIds(threadId, all))];
  return ids.flatMap((id) => {
    const actions = byId.get(id)?.shell?.userActions;
    return Array.isArray(actions) ? actions.map((action) => ({ ...action, ownerThreadId: id })) : [];
  });
};

// The stored version of a thread (its threads-index hash), so a controller
// that already has it can skip the transfer.
const storedThreadVersion = async (threadId) => {
  if (!remoteState.deps?.readThreadsIndex) return null;
  try {
    const index = await remoteState.deps.readThreadsIndex();
    const entry = (index?.entries ?? []).find((candidate) => candidate?.id === threadId);
    return typeof entry?.hash === 'string' ? entry.hash : null;
  } catch {
    return null;
  }
};

export const threadResponseFitsFrame = (
  reqId,
  directPayload,
  { maxBytes = MAX_FRAME_BYTES, threadBytes, payloadKey = 'thread' } = {},
) => {
  let envelopeBytes;
  if (typeof threadBytes === 'number' && Number.isFinite(threadBytes)) {
    const rest = { ...(directPayload ?? {}) };
    delete rest[payloadKey];
    const restBytes = Buffer.byteLength(JSON.stringify({ t: 'res', reqId, ...rest }), 'utf8');
    // Account for `,"<payloadKey>":` key overhead plus exact UTF-8 serialized payload size.
    envelopeBytes = restBytes + threadBytes + payloadKey.length + 6;
  } else {
    envelopeBytes = Buffer.byteLength(JSON.stringify({ t: 'res', reqId, ...directPayload }), 'utf8');
  }
  return envelopeBytes + ENCRYPTED_FRAME_OVERHEAD_BYTES + FRAME_SAFETY_MARGIN_BYTES <= maxBytes;
};

const resolveThreadAccessMode = (rawAccessMode, unknownFallback = 'read-only') => {
  if (rawAccessMode === undefined || rawAccessMode === null || rawAccessMode === '') {
    return 'full-access';
  }
  if (typeof rawAccessMode !== 'string') return unknownFallback;
  const trimmed = rawAccessMode.trim();
  if (!trimmed) return 'full-access';
  return sanitizeAccessMode(trimmed) ?? unknownFallback;
};

const readHostThreadAccessMode = async (threadId, { unknownFallback = 'read-only' } = {}) => {
  const id = typeof threadId === 'string' ? threadId.trim() : '';
  if (!id) return null;
  if (typeof remoteState.deps?.readThreadsIndex === 'function') {
    try {
      const index = await remoteState.deps.readThreadsIndex();
      const entry = (index?.entries ?? []).find((candidate) => candidate?.id === id);
      if (entry) {
        const shell = entry?.shell ?? entry;
        return resolveThreadAccessMode(shell?.accessMode, unknownFallback);
      }
    } catch {}
  }
  try {
    let thread = null;
    if (typeof remoteState.deps?.readThreadById === 'function') {
      thread = await remoteState.deps.readThreadById(id);
    } else if (typeof remoteState.deps?.readThreadsFile === 'function') {
      const threadsFile = await remoteState.deps.readThreadsFile({ threadId: id });
      thread = (threadsFile?.threads ?? []).find((candidate) => candidate?.id === id) ?? null;
    }
    if (!thread) return null;
    return resolveThreadAccessMode(thread?.accessMode, unknownFallback);
  } catch {
    return null;
  }
};

const resolveIncomingRemoteHop = (session, message) => {
  const rawHopDepth = sanitizeHopDepth(message?.hopDepth);
  const isAgentHop = message?.fromAgent === true || (rawHopDepth !== undefined && rawHopDepth >= 1);
  if (!isAgentHop) {
    return { hopDepth: undefined, remoteOriginChain: undefined };
  }
  const hopDepth = Math.max(1, rawHopDepth ?? 1);
  const incomingChain = sanitizeRemoteOriginChain(message?.remoteOriginChain) ?? [];
  const deviceId = typeof session?.deviceId === 'string' ? session.deviceId.trim().slice(0, 128) : '';
  const mergedChain = deviceId ? [...new Set([...incomingChain, deviceId])].slice(-16) : incomingChain;
  return {
    hopDepth,
    remoteOriginChain: mergedChain.length > 0 ? mergedChain : undefined,
  };
};

// ---------------------------------------------------------------------------
// Thread handover transfers (host side).
// Bounded gzipped bundles transferred inline (<= 3 MiB) or in 3 MiB chunks.

const HANDOVER_CHUNK_BYTES = 3 * 1024 * 1024;
const HANDOVER_TRANSFER_TTL_MS = 10 * 60 * 1000;
const HANDOVER_MAX_TRANSFERS_PER_SESSION = 4;
const HANDOVER_IMPORT_TIMEOUT_MS = 180_000;

const clearHandoverTransfers = (session) => {
  for (const entry of session.handoverExports?.values?.() ?? []) clearTimeout(entry.timer);
  session.handoverExports?.clear?.();
  for (const entry of session.handoverImports?.values?.() ?? []) clearTimeout(entry.timer);
  session.handoverImports?.clear?.();
};

const retainHandoverExport = (session, compressed) => {
  if (!session.handoverExports) session.handoverExports = new Map();
  while (session.handoverExports.size >= HANDOVER_MAX_TRANSFERS_PER_SESSION) {
    const oldestKey = session.handoverExports.keys().next().value;
    const oldest = session.handoverExports.get(oldestKey);
    if (oldest) clearTimeout(oldest.timer);
    session.handoverExports.delete(oldestKey);
  }
  const transferId = crypto.randomUUID();
  const timer = setTimeout(() => {
    session.handoverExports?.delete(transferId);
  }, HANDOVER_TRANSFER_TTL_MS);
  timer.unref?.();
  session.handoverExports.set(transferId, { compressed, timer });
  return transferId;
};

const resolveHostProjectById = async (projectId) => {
  const state = (await remoteState.deps.readStoreState?.()) ?? {};
  const all = [
    ...(state.noProject ? [state.noProject] : []),
    ...(Array.isArray(state.projects) ? state.projects : []),
  ];
  return all.find((candidate) => candidate?.id === projectId) ?? null;
};

const executeHandoverImport = async (session, { projectId, compressed, autoContinue, acknowledgeClaim }) => {
  let bundle;
  try {
    bundle = await decodeHandoverBundle(compressed);
  } catch (error) {
    return { ok: false, error: error?.message ?? 'Invalid handover archive.' };
  }
  const targetProjectId = typeof projectId === 'string' && projectId ? projectId : 'orion:no-project';
  const project = await resolveHostProjectById(targetProjectId);
  if (!project && targetProjectId !== 'orion:no-project') {
    return { ok: false, error: 'Target project was not found on this machine.' };
  }

  const issue = handoverCaptureIssue(bundle, Boolean(project?.path) && targetProjectId !== 'orion:no-project');
  if (issue) return { ok: false, error: issue };
  let appliedGit = {
    ok: true,
    workingDir: project?.path ?? null,
    branch: bundle.git?.branch ?? null,
    durangoWorkspace: null,
    durangoWorkspaces: [],
    gitSummary: null,
    warnings: [],
  };
  if (bundle.git && project?.path && targetProjectId !== 'orion:no-project') {
    appliedGit = await applyHandoverGitBundle(project.path, bundle, {
      inspectDurangoProject: remoteState.deps?.inspectDurangoWorkspaceProject ?? null,
      createDurangoWorkspace: remoteState.deps?.createDurangoWorkspace ?? null,
      verifyPendingSourceTarget: remoteState.deps?.verifyPendingSourceTarget,
    });
    if (!appliedGit.ok) {
      return { ok: false, error: appliedGit.error ?? 'Could not apply git state on the target machine.' };
    }
  }

  const onClaim = (completionTimeoutMs, claimedThreadId = null) => {
    if (claimedThreadId && autoContinue) trackDeviceActiveTurn(session.deviceId, claimedThreadId);
    acknowledgeClaim(completionTimeoutMs, claimedThreadId);
  };
  const sourceMachineName =
    typeof bundle.sourceMachineName === 'string' && bundle.sourceMachineName.trim()
      ? bundle.sourceMachineName.trim().slice(0, 120)
      : (session.device?.name ?? 'Remote');

  const result = await requestRendererCommand(
    {
      kind: 'importHandoverThread',
      projectId: targetProjectId,
      thread: { ...bundle.thread, sourceTarget: appliedGit.sourceTarget },
      autoContinue: Boolean(autoContinue),
      sourceMachineName,
      gitSummary: appliedGit.gitSummary,
      ...(appliedGit.durangoWorkspace ? { durangoWorkspace: appliedGit.durangoWorkspace } : {}),
      ...(Array.isArray(appliedGit.durangoWorkspaces) && appliedGit.durangoWorkspaces.length > 0
        ? { durangoWorkspaces: appliedGit.durangoWorkspaces }
        : {}),
      warnings: appliedGit.warnings ?? [],
      source: { machineId: session.deviceId, machineName: session.device?.name ?? 'Remote' },
    },
    Math.max(
      HANDOVER_IMPORT_TIMEOUT_MS,
      Number.isFinite(remoteState.deps?.runTurnTimeoutMs) ? remoteState.deps.runTurnTimeoutMs : RUN_TURN_TIMEOUT_MS
    ),
    session,
    onClaim
  );

  if (result?.ok === true && typeof result.threadId === 'string' && result.threadId && autoContinue) {
    trackDeviceActiveTurn(session.deviceId, result.threadId);
  }
  return {
    ...result,
    gitSummary: appliedGit.gitSummary,
    ...(appliedGit.durangoWorkspace ? { durangoWorkspace: appliedGit.durangoWorkspace } : {}),
    ...(appliedGit.branch ? { branch: appliedGit.branch } : {}),
    warnings: appliedGit.warnings ?? [],
  };
};

// Shell commands running at once for one controller.
const MAX_EXECS_PER_SESSION = 16;

const handleExec = async (session, message) => {
  // The slot is taken before anything is awaited: the limit holds for
  // requests that arrive together, and an execCancel that comes while the
  // project is looked up still finds the command.
  if (session.execs.size >= MAX_EXECS_PER_SESSION) {
    return { ok: false, error: `${MAX_EXECS_PER_SESSION} commands are already running here for that machine.` };
  }
  const execId =
    typeof message?.execId === 'string' && message.execId && message.execId.length <= 128
      ? message.execId
      : crypto.randomUUID();
  if (session.execs.has(execId)) return { ok: false, error: 'A command with that id is already running.' };
  const controller = new AbortController();
  session.execs.set(execId, controller);
  try {
    // A project of this machine (its id, from the snapshot) is the base
    // folder for a relative cwd.
    let baseDir = null;
    if (typeof message?.projectId === 'string' && message.projectId) {
      const state = (await remoteState.deps.readStoreState()) ?? {};
      const project = [
        ...(state.noProject ? [state.noProject] : []),
        ...(Array.isArray(state.projects) ? state.projects : []),
      ].find((candidate) => candidate?.id === message.projectId);
      if (!project?.path) return { ok: false, error: 'Project not found on this machine.' };
      baseDir = project.path;
    }
    return await runExecCommand({
      command: message?.command,
      cwd: typeof message?.cwd === 'string' ? message.cwd.slice(0, 4096) : undefined,
      baseDir,
      stdin: typeof message?.stdin === 'string' ? message.stdin : undefined,
      timeoutMs: Number(message?.timeoutMs),
      signal: AbortSignal.any([controller.signal, session.abortController.signal]),
      env: {
        DURANGO_REMOTE_MACHINE: String(session.device?.name ?? 'Remote').slice(0, 120),
      },
    });
  } finally {
    if (session.execs.get(execId) === controller) session.execs.delete(execId);
  }
};

const handleHostRequest = async (session, message) => {
  if (!currentHostSessionDevice(session)) {
    session.channel.destroy();
    return;
  }
  const reqId =
    typeof message?.reqId === 'string' && message.reqId.length <= 128 ? message.reqId : null;
  const respond = (payload) => {
    if (!session.channel.closed) session.channel.send({ t: 'res', reqId, ...payload });
  };
  const acknowledgeClaim = (completionTimeoutMs, threadId = null) => {
    if (session.channel.closed) return;
    const claimedThreadId =
      typeof threadId === 'string' && threadId && threadId.length <= 128 ? threadId : null;
    // The turn's thread streams to this controller from the start (it can't
    // follow a new thread before it knows its id).
    if (claimedThreadId && session.followedThreads && session.followedThreads.size < 128) {
      session.followedThreads.add(claimedThreadId);
    }
    session.channel.send({
      t: 'claimed',
      reqId,
      completionTimeoutMs,
      ...(claimedThreadId ? { threadId: claimedThreadId } : {}),
    });
  };
  try {
    // Hosts without a renderer can expose a subset of the protocol.
    if (remoteState.deps.supportsRequest && !remoteState.deps.supportsRequest(message?.t)) {
      respond({ ok: false, error: 'This host does not support that request.' });
      return;
    }
    switch (message?.t) {
      case 'ping': {
        const antigravityHealth = readLocalAntigravityHealth({ triggerRefresh: true });
        respond({
          ok: true,
          ...(antigravityHealth ? { health: { antigravity: antigravityHealth } } : {}),
        });
        return;
      }
      case 'health': {
        const antigravityHealth = readLocalAntigravityHealth({ triggerRefresh: true });
        respond({
          ok: true,
          health: {
            antigravity: antigravityHealth,
          },
        });
        return;
      }
      case 'snapshot':
        // Touch cached Antigravity health non-blockingly so periodic thread-snapshot
        // polls kick off background TTL refreshes (pushing `hostHealth` once ready)
        // without delaying the snapshot response.
        readLocalAntigravityHealth({ triggerRefresh: true });
        respond({ ok: true, snapshot: fitSnapshot(await buildSnapshot(), { reqId }) });
        return;
      case 'models':
        respond({ ok: true, models: buildModelCatalog(await remoteState.deps.listAgentModels()) });
        return;
      case 'skillsList': {
        if (typeof remoteState.deps?.listSkillsForRemote !== 'function') {
          respond({ ok: false, error: 'This host does not support remote skills yet.' });
          return;
        }
        const projectDir =
          typeof message?.projectDir === 'string' && message.projectDir.trim()
            ? message.projectDir.trim().slice(0, 4096)
            : null;
        const result = await remoteState.deps.listSkillsForRemote({ projectDir });
        respond(fitSkillsListPayload(reqId, result));
        return;
      }
      case 'skillsSetEnabled': {
        if (typeof remoteState.deps?.setSkillEnabledForRemote !== 'function') {
          respond({ ok: false, error: 'This host does not support remote skills yet.' });
          return;
        }
        const id = typeof message?.id === 'string' ? message.id.trim() : '';
        if (!id || id.length > 256) {
          respond({ ok: false, error: 'Invalid skill id.' });
          return;
        }
        if (typeof message?.enabled !== 'boolean') {
          respond({ ok: false, error: 'Invalid enabled state.' });
          return;
        }
        if (message?.path !== undefined && message?.path !== null && typeof message.path !== 'string') {
          respond({ ok: false, error: 'Invalid skill path.' });
          return;
        }
        if (message?.provider !== undefined && message?.provider !== null && typeof message.provider !== 'string') {
          respond({ ok: false, error: 'Invalid provider.' });
          return;
        }
        const providersResult = parseSkillProviders(message?.providers);
        if (!providersResult.ok) {
          respond({ ok: false, error: providersResult.error });
          return;
        }
        const scopeResult = parseSkillScope(message?.scope);
        if (!scopeResult.ok) {
          respond({ ok: false, error: scopeResult.error });
          return;
        }
        const projectDirResult = parseOptionalProjectDir(message?.projectDir);
        if (!projectDirResult.ok) {
          respond({ ok: false, error: projectDirResult.error });
          return;
        }
        const skillPath =
          typeof message?.path === 'string' && message.path.trim() ? message.path.trim().slice(0, 4096) : undefined;
        const provider =
          typeof message?.provider === 'string' && message.provider.trim()
            ? message.provider.trim().slice(0, 64)
            : undefined;
        const result = await remoteState.deps.setSkillEnabledForRemote({
          id,
          enabled: message.enabled,
          ...(skillPath !== undefined ? { path: skillPath } : {}),
          ...(provider !== undefined ? { provider } : {}),
          ...(providersResult.value !== undefined ? { providers: providersResult.value } : {}),
          ...(scopeResult.value !== undefined ? { scope: scopeResult.value } : {}),
          projectDir: projectDirResult.value,
        });
        respond(result && typeof result === 'object' ? result : { ok: false, error: 'Could not update skill.' });
        return;
      }
      case 'skillsPush': {
        if (typeof remoteState.deps?.installSkillBundleForRemote !== 'function') {
          respond({ ok: false, error: 'This host does not support remote skills yet.' });
          return;
        }
        const id = typeof message?.id === 'string' ? message.id.trim() : '';
        if (!id || id.length > 256) {
          respond({ ok: false, error: 'Invalid skill id.' });
          return;
        }
        const filesResult = parseSkillBundleFiles(message?.files);
        if (!filesResult.ok) {
          respond({ ok: false, error: filesResult.error });
          return;
        }
        const scopeResult = parseSkillScope(message?.scope, { defaultScope: 'user' });
        if (!scopeResult.ok) {
          respond({ ok: false, error: scopeResult.error });
          return;
        }
        const projectDirResult = parseOptionalProjectDir(message?.projectDir);
        if (!projectDirResult.ok) {
          respond({ ok: false, error: projectDirResult.error });
          return;
        }
        const providersResult = parseSkillProviders(message?.providers);
        if (!providersResult.ok) {
          respond({ ok: false, error: providersResult.error });
          return;
        }
        if (message?.overwrite !== undefined && typeof message.overwrite !== 'boolean') {
          respond({ ok: false, error: 'Invalid overwrite flag.' });
          return;
        }
        const overwrite = message?.overwrite === undefined ? true : message.overwrite;
        const result = await remoteState.deps.installSkillBundleForRemote({
          id,
          files: filesResult.value,
          scope: scopeResult.value,
          projectDir: projectDirResult.value,
          ...(providersResult.value !== undefined ? { providers: providersResult.value } : {}),
          overwrite,
        });
        respond(
          result && typeof result === 'object' ? result : { ok: false, error: 'Could not install skill bundle.' }
        );
        return;
      }
      case 'attachmentUpload':
        respond(await handleAttachmentUpload(session, message));
        return;
      case 'attachmentRead':
        respond(await handleAttachmentRead(message));
        return;
      case 'linkedFileRead':
        respond(await handleLinkedFileRead(message));
        return;
      case 'uploadOpen':
        respond(await handleUploadOpen(session, message));
        return;
      case 'uploadChunk':
        respond(await handleUploadChunk(session, message));
        return;
      case 'uploadStatus':
        respond(handleUploadStatus(session, message));
        return;
      case 'uploadDiscard':
        respond(handleUploadDiscard(session, message));
        return;
      case 'follow': {
        // The threads this controller shows: their streams come through.
        session.followedThreads = new Set(
          (Array.isArray(message?.threadIds) ? message.threadIds : [])
            .slice(0, 64)
            .map((id) => String(id).slice(0, 128))
        );
        respond({ ok: true });
        return;
      }
      case 'questions': {
        // The questions and approvals a thread's agent (or one of its
        // subagents) is waiting on here.
        const threadId = String(message?.threadId ?? '');
        const ids = [threadId, ...(await descendantThreadIds(threadId))];
        const questions = remoteState.deps.listAgentQuestions
          ? (await Promise.all(ids.map((id) => remoteState.deps.listAgentQuestions(id)))).flat()
          : null;
        if (!Array.isArray(questions)) {
          respond({ ok: false, error: 'This machine cannot share agent questions. Update Durango Code on it.' });
          return;
        }
        respond({ ok: true, questions });
        return;
      }
      case 'answerQuestion': {
        // Answered here exactly as this machine's own question card would.
        const dismissing = message?.op === 'dismiss';
        const answers = message?.answers;
        if (!dismissing && (!answers || typeof answers !== 'object' || Array.isArray(answers))) {
          respond({ ok: false, error: 'Invalid answers.' });
          return;
        }
        const result = await requestRendererCommand(
          {
            kind: 'answerQuestion',
            threadId: String(message?.threadId ?? ''),
            runId: String(message?.runId ?? ''),
            requestId:
              typeof message?.requestId === 'number' ? message.requestId : String(message?.requestId ?? ''),
            ...(dismissing ? { op: 'dismiss' } : {
              answers: Object.fromEntries(
                Object.entries(answers)
                  .slice(0, 50)
                  .map(([key, values]) => [
                    String(key).slice(0, 200),
                    (Array.isArray(values) ? values : []).slice(0, 50).map((value) => String(value).slice(0, 20_000)),
                  ])
              ),
            }),
            source: { machineId: session.deviceId, machineName: session.device?.name ?? 'Remote' },
          },
          Number.isFinite(remoteState.deps?.requestTimeoutMs)
            ? Math.max(1, remoteState.deps.requestTimeoutMs)
            : REQUEST_TIMEOUT_MS,
          session,
          acknowledgeClaim
        );
        respond(result);
        return;
      }
      case 'userAction': {
        // Done, Reply, Dismiss or Watch on an action a thread here asked for.
        const op = message?.op;
        if (op !== 'done' && op !== 'reply' && op !== 'dismiss' && op !== 'watch' && op !== 'secret') {
          respond({ ok: false, error: 'Invalid user action operation.' });
          return;
        }
        // A request_secret card's answer: the value (or a decline), for this
        // machine's agent, never stored on the controller.
        const secretAnswer =
          op !== 'secret'
            ? null
            : message?.secretAnswer?.type === 'save' && typeof message.secretAnswer.value === 'string'
              ? { type: 'save', value: message.secretAnswer.value.slice(0, 100_000) }
              : message?.secretAnswer?.type === 'decline'
                ? { type: 'decline' }
                : undefined;
        if (secretAnswer === undefined) {
          respond({ ok: false, error: 'Invalid secret answer.' });
          return;
        }
        let attachments;
        try {
          attachments = resolveUploadedAttachments(session, message?.attachments);
        } catch (error) {
          respond({ ok: false, error: error?.message ?? String(error) });
          return;
        }
        const targetThreadId = String(message?.threadId ?? '');
        const onUserActionClaim = (completionTimeoutMs, claimedThreadId = null) => {
          if (op === 'reply') {
            const effectiveThreadId = claimedThreadId ?? targetThreadId;
            if (effectiveThreadId) trackDeviceActiveTurn(session.deviceId, effectiveThreadId);
          }
          acknowledgeClaim(completionTimeoutMs, claimedThreadId);
        };
        const result = await requestRendererCommand(
          {
            kind: 'userAction',
            threadId: targetThreadId,
            actionId: String(message?.actionId ?? ''),
            op,
            ...(op === 'reply' ? { reply: String(message?.reply ?? '').slice(0, 200_000), attachments } : {}),
            ...(op === 'watch' ? { watching: message?.watching === true } : {}),
            ...(secretAnswer ? { secretAnswer } : {}),
            // A bot of the controller answering for the person (answer_thread_request):
            // shown with the answer, and never a secret card's.
            ...(op !== 'secret' &&
            op !== 'watch' &&
            typeof message?.answeredBy?.botName === 'string' &&
            message.answeredBy.botName.trim()
              ? { answeredBy: { botName: message.answeredBy.botName.trim().slice(0, 80) } }
              : {}),
            source: { machineId: session.deviceId, machineName: session.device?.name ?? 'Remote' },
          },
          Number.isFinite(remoteState.deps?.requestTimeoutMs)
            ? Math.max(1, remoteState.deps.requestTimeoutMs)
            : REQUEST_TIMEOUT_MS,
          session,
          onUserActionClaim
        );
        if (op === 'reply' && result?.ok === true) {
          const effectiveThreadId =
            typeof result.threadId === 'string' && result.threadId ? result.threadId : targetThreadId;
          if (effectiveThreadId) trackDeviceActiveTurn(session.deviceId, effectiveThreadId);
        }
        settleUploadedAttachments(session, attachments, result?.ok === true);
        respond(result);
        return;
      }
      case 'threadGit': {
        // Where a thread works on this machine: its branch (and workspace),
        // for the controller's prompt box.
        if (typeof remoteState.deps?.threadGitState !== 'function') {
          respond({ ok: false, error: 'This machine cannot report branches. Update Durango Code on it.' });
          return;
        }
        respond(await remoteState.deps.threadGitState(String(message?.threadId ?? '')));
        return;
      }
      case 'turnDiff': {
        // What this machine's turns changed in one file, saved when they ended.
        respond(await readTurnDiff({ ids: message?.ids, root: message?.root, path: message?.path }));
        return;
      }
      case 'thread': {
        const threadId = String(message?.threadId ?? '');
        const isContinuation = message?.threadOffset !== undefined;
        if (isContinuation) {
          if (message?.threadChunking !== true) {
            respond({
              ok: false,
              error: 'This thread is too large for this version of the controller. Update Durango Code and try again.',
            });
            return;
          }
          const transfer = session.threadTransfers.get(threadId);
          if (
            !transfer ||
            transfer.threadId !== threadId ||
            typeof message?.threadVersion !== 'string' ||
            message.threadVersion !== transfer.version
          ) {
            respond({ ok: false, error: 'The thread transfer expired. Refresh and try again.' });
            return;
          }
          const offset = Number(message.threadOffset);
          if (!Number.isSafeInteger(offset) || offset < 0 || offset >= transfer.serialized.length) {
            respond({ ok: false, error: 'Invalid thread chunk offset.' });
            return;
          }
          const end = Math.min(transfer.serialized.length, offset + THREAD_CHUNK_BYTES);
          if (end === transfer.serialized.length) dropThreadTransfer(session, threadId);
          respond({
            ok: true,
            threadChunk: transfer.serialized.subarray(offset, end).toString('base64'),
            threadOffset: offset,
            nextThreadOffset: end < transfer.serialized.length ? end : null,
            threadVersion: transfer.version,
            threadBytes: transfer.serialized.length,
            ...(transfer.encoding ? { threadEncoding: transfer.encoding, threadRawBytes: transfer.rawBytes } : {}),
            ...(transfer.rawOffset ? { threadRawOffset: transfer.rawOffset } : {}),
            ...(transfer.isDelta ? { threadDelta: true } : {}),
          });
          return;
        }
        // The controller's copy is current: nothing to send.
        const storedVersion = await storedThreadVersion(threadId);
        if (storedVersion && typeof message?.knownVersion === 'string' && message.knownVersion === storedVersion) {
          respond({ ok: true, unchanged: true, storedVersion });
          return;
        }
        let thread = null;
        try {
          if (remoteState.deps.readThreadById) {
            thread = await remoteState.deps.readThreadById(threadId);
          } else {
            const threadsFile = await remoteState.deps.readThreadsFile({ threadId });
            thread = (threadsFile?.threads ?? []).find((candidate) => candidate?.id === threadId) ?? null;
          }
        } catch {}
        if (session.channel?.closed) return;
        if (!thread) {
          respond({ ok: false, error: 'Thread not found on the host (it may not be saved yet).' });
          return;
        }
        const pendingUserActions = await pendingUserActionsOf(threadId);
        if (session.channel?.closed) return;
        // Settled, snoozed and pinned, read with the status the thread
        // carries: the controller records it like a listing's, so an older
        // response never leaves the mirror filed differently for good.
        const sidebarState = Object.fromEntries(
          THREAD_SIDEBAR_STATE_KEYS.map((key) => [key, optionalString(thread[key])])
        );
        const wantsGzip = message?.threadCompression === 'gzip';
        const deltaAnchor = sanitizeDeltaAnchor(message?.deltaAnchor);

        // Computes how many raw bytes fit into chunk 0's base64 `threadChunk`
        // field alongside `commonMeta` without overflowing MAX_FRAME_BYTES.
        const maxChunkBytesForFrame = (baseEnvelope) => {
          const overhead =
            Buffer.byteLength(JSON.stringify({ t: 'res', reqId, ...baseEnvelope, threadChunk: '' }), 'utf8') +
            ENCRYPTED_FRAME_OVERHEAD_BYTES +
            FRAME_SAFETY_MARGIN_BYTES +
            32;
          const availBase64 = MAX_FRAME_BYTES - overhead;
          if (availBase64 < 4) return 0;
          return Math.min(THREAD_CHUNK_BYTES, Math.floor(availBase64 / 4) * 3);
        };

        // Helper that sends a serialized payload (delta or full) with optional
        // gzip + chunking while respecting frame limits and legacy callers.
        const sendSerializedPayload = async ({
          serialized,
          rawOffset = 0,
          isDelta = false,
          directObject = null,
          directKey = 'thread',
        }) => {
          if (session.channel?.closed) return;
          if (serialized.length > MAX_THREAD_TRANSFER_BYTES) {
            respond({
              ok: false,
              error: `This thread exceeds the ${MAX_THREAD_TRANSFER_BYTES / 1024 ** 2} MiB remote limit. Open it on the host or start a shorter thread there.`,
            });
            return;
          }
          const commonMeta = {
            pendingUserActions,
            sidebarState,
            ...(storedVersion ? { storedVersion } : {}),
          };
          const tail = rawOffset > 0 ? serialized.subarray(rawOffset) : serialized;
          if (wantsGzip && tail.length >= THREAD_GZIP_MIN_BYTES) {
            try {
              const compressed = await compressThreadPayload(tail);
              if (session.channel?.closed) return;
              const base64Bytes = Math.ceil(compressed.length / 3) * 4;
              // Use gzip when it genuinely shrinks wire bytes vs sending `tail` raw
              // (or vs sending base64 chunks for oversized transfers).
              const rawWireBytes =
                !rawOffset && serialized.length < MAX_FRAME_BYTES
                  ? serialized.length
                  : Math.ceil(tail.length / 3) * 4;
              if (compressed.length > 0 && base64Bytes < rawWireBytes) {
                const fullVersion = hashChunk(serialized);
                if (compressed.length <= THREAD_CHUNK_BYTES) {
                  const threadGzip = compressed.toString('base64');
                  const gzipDirect = {
                    ok: true,
                    threadGzip,
                    threadEncoding: 'gzip',
                    ...(rawOffset ? { threadRawOffset: rawOffset } : {}),
                    threadRawBytes: serialized.length,
                    threadVersion: fullVersion,
                    ...(isDelta ? { threadDelta: true } : {}),
                    ...commonMeta,
                  };
                  if (
                    threadResponseFitsFrame(reqId, gzipDirect, {
                      payloadKey: 'threadGzip',
                      threadBytes: threadGzip.length + 2,
                    })
                  ) {
                    respond(gzipDirect);
                    return;
                  }
                }
                if (message?.threadChunking !== true) {
                  respond({
                    ok: false,
                    error: 'This thread is too large for this version of the controller. Update Durango Code and try again.',
                  });
                  return;
                }
                const firstChunkMeta = {
                  ok: true,
                  threadOffset: 0,
                  nextThreadOffset: compressed.length,
                  threadVersion: fullVersion,
                  threadBytes: compressed.length,
                  threadEncoding: 'gzip',
                  ...(rawOffset ? { threadRawOffset: rawOffset } : {}),
                  threadRawBytes: serialized.length,
                  ...(isDelta ? { threadDelta: true } : {}),
                  ...commonMeta,
                };
                const firstChunkMax = maxChunkBytesForFrame(firstChunkMeta);
                if (firstChunkMax <= 0) {
                  respond({ ok: false, error: 'Thread metadata exceeds the remote frame limit.' });
                  return;
                }
                const transfer = retainThreadTransfer(session, threadId, compressed, {
                  encoding: 'gzip',
                  rawOffset,
                  rawBytes: serialized.length,
                  version: fullVersion,
                  isDelta,
                });
                if (!transfer) return;
                const end = Math.min(compressed.length, firstChunkMax);
                if (end === compressed.length) dropThreadTransfer(session, threadId);
                respond({
                  ok: true,
                  threadChunk: compressed.subarray(0, end).toString('base64'),
                  threadOffset: 0,
                  nextThreadOffset: end < compressed.length ? end : null,
                  threadVersion: transfer.version,
                  threadBytes: compressed.length,
                  threadEncoding: 'gzip',
                  ...(rawOffset ? { threadRawOffset: rawOffset } : {}),
                  threadRawBytes: serialized.length,
                  ...(isDelta ? { threadDelta: true } : {}),
                  ...commonMeta,
                });
                return;
              }
            } catch {
              // Fall back cleanly to uncompressed transfer on any zlib error.
            }
          }

          if (session.channel?.closed) return;
          if (directObject !== null) {
            const directPayload = {
              ok: true,
              [directKey]: directObject,
              ...commonMeta,
            };
            if (
              serialized.length < MAX_FRAME_BYTES &&
              threadResponseFitsFrame(reqId, directPayload, {
                payloadKey: directKey,
                threadBytes: serialized.length,
              })
            ) {
              respond(directPayload);
              return;
            }
          }
          if (message?.threadChunking !== true) {
            respond({
              ok: false,
              error: 'This thread is too large for this version of the controller. Update Durango Code and try again.',
            });
            return;
          }
          const offset = isDelta ? 0 : rawOffset;
          const firstChunkMeta = {
            ok: true,
            threadOffset: offset,
            nextThreadOffset: serialized.length,
            threadVersion: '0'.repeat(44),
            threadBytes: serialized.length,
            ...(isDelta ? { threadDelta: true } : {}),
            ...commonMeta,
          };
          const firstChunkMax = maxChunkBytesForFrame(firstChunkMeta);
          if (firstChunkMax <= 0) {
            respond({ ok: false, error: 'Thread metadata exceeds the remote frame limit.' });
            return;
          }
          const transfer = retainThreadTransfer(session, threadId, serialized, {
            isDelta,
            rawBytes: serialized.length,
          });
          if (!transfer) return;
          const end = Math.min(serialized.length, offset + firstChunkMax);
          if (end === serialized.length) dropThreadTransfer(session, threadId);
          respond({
            ok: true,
            threadChunk: serialized.subarray(offset, end).toString('base64'),
            threadOffset: offset,
            nextThreadOffset: end < serialized.length ? end : null,
            threadVersion: transfer.version,
            threadBytes: serialized.length,
            ...(isDelta ? { threadDelta: true } : {}),
            ...commonMeta,
          });
        };

        // Tail-delta fast path: when the controller's settled message prefix
        // matches verbatim, send only shell fields + trailing messages.
        const deltaPayload = deltaAnchor ? tryBuildThreadDelta(thread, deltaAnchor) : null;
        if (deltaPayload) {
          const deltaSerialized = Buffer.from(JSON.stringify(deltaPayload), 'utf8');
          await sendSerializedPayload({
            serialized: deltaSerialized,
            rawOffset: 0,
            isDelta: true,
            directObject: deltaPayload,
            directKey: 'threadDelta',
          });
          return;
        }

        // Keep volatile shell fields after the stable messages so that appends
        // and status changes reuse the same prefix on updated controllers.
        const incremental = Array.isArray(message?.threadChunkHashes);
        const wireThread = incremental && Array.isArray(thread.messages) ? { messages: thread.messages, ...thread } : thread;
        const serialized = Buffer.from(JSON.stringify(wireThread), 'utf8');
        const rawOffset = incremental ? matchingThreadOffset(serialized, message.threadChunkHashes) : 0;
        await sendSerializedPayload({
          serialized,
          rawOffset,
          isDelta: false,
          directObject: thread,
          directKey: 'thread',
        });
        return;
      }
      case 'runTurn': {
        const prompt = typeof message?.prompt === 'string' ? message.prompt.trim() : '';
        const hasAttachments = Array.isArray(message?.attachments) && message.attachments.length > 0;
        if (!prompt && !hasAttachments) {
          respond({ ok: false, error: 'Empty prompt.' });
          return;
        }
        const targetThreadId = typeof message?.threadId === 'string' ? message.threadId : undefined;
        const requestedAccessMode = sanitizeAccessMode(message?.accessMode);
        if (targetThreadId && requestedAccessMode) {
          const existingAccessMode = await readHostThreadAccessMode(targetThreadId);
          if (existingAccessMode && ACCESS_MODE_RANK[requestedAccessMode] > ACCESS_MODE_RANK[existingAccessMode]) {
            respond({ ok: false, error: 'Cannot escalate access mode on an existing thread remotely.' });
            return;
          }
        }
        const { hopDepth, remoteOriginChain } = resolveIncomingRemoteHop(session, message);
        let attachments;
        try {
          attachments = resolveUploadedAttachments(session, message?.attachments);
        } catch (error) {
          respond({ ok: false, error: error?.message ?? String(error) });
          return;
        }
        // A peer can name a prepared job, never supply a working path.
        let fleetClaim;
        if (message.fleetJobId !== undefined) {
          if (targetThreadId || message.fromAgent !== true || !message.projectId || !requestedAccessMode) {
            throw new Error('A Fleet snapshot can only start a new agent.');
          }
          fleetClaim = await remoteState.hooks.fleet.claimAgent(
            currentHostSessionDevice(session), message.fleetJobId, message.projectId
          );
          if (!currentHostSessionDevice(session)) throw new Error('The controller disconnected.');
        }
        const onRunClaim = (completionTimeoutMs, claimedThreadId = null) => {
          if (claimedThreadId && fleetClaim) void fleetClaim.link(claimedThreadId).catch(() => {});
          if (claimedThreadId) trackDeviceActiveTurn(session.deviceId, claimedThreadId);
          acknowledgeClaim(completionTimeoutMs, claimedThreadId);
        };
        const result = await requestRendererCommand(
          {
            kind: 'runTurn',
            ...(fleetClaim ? { fleetWorkingDir: fleetClaim.workingDir } : {}),
            prompt: prompt.slice(0, 200_000),
            ...(attachments.length > 0 ? { attachments } : {}),
            // Context the agent gets but the transcript doesn't show: the
            // controller's copies of threads the prompt @-mentions that this
            // machine can't read itself.
            ...(typeof message?.context === 'string' && message.context.trim()
              ? { context: message.context.slice(0, MAX_TURN_CONTEXT_CHARS) }
              : {}),
            threadId: targetThreadId,
            projectId: typeof message?.projectId === 'string' ? message.projectId : undefined,
            modelId: typeof message?.modelId === 'string' ? message.modelId : undefined,
            accessMode: requestedAccessMode,
            reasoningEffort: sanitizeReasoningEffort(message?.reasoningEffort),
            codexServiceTier: sanitizeCodexServiceTier(message?.codexServiceTier),
            grokServiceTier: sanitizeGrokServiceTier(message?.grokServiceTier),
            claudeContextWindow: sanitizeClaudeContextWindow(message?.claudeContextWindow),
            ...(message.suppressPromptSuggestions === true ? { suppressPromptSuggestions: true } : {}),
            source: { machineId: session.deviceId, machineName: session.device?.name ?? 'Remote' },
            ...(hopDepth !== undefined ? { hopDepth } : {}),
            ...(remoteOriginChain ? { remoteOriginChain } : {}),
            // An agent of the controller sent this turn (machine_run_agent).
            // In a thread that agent created, its non-blocking questions go
            // back to that agent in the reply, not to a card here (App.tsx).
            ...(message?.fromAgent === true ? { fromAgent: true } : {}),
            // A new thread an agent of the controller started (machine_run_agent):
            // its subagent, listed back to that controller under the thread there.
            ...(typeof message?.spawnedBy?.threadId === 'string' &&
            message.spawnedBy.threadId &&
            message.spawnedBy.threadId.length <= 200 &&
            typeof message?.threadId !== 'string'
              ? {
                  spawnedBy: {
                    machineId: session.deviceId,
                    machineName: session.device?.name ?? 'Remote',
                    threadId: message.spawnedBy.threadId,
                  },
                }
              : {}),
          },
          Number.isFinite(remoteState.deps?.runTurnTimeoutMs)
            ? Math.max(1, remoteState.deps.runTurnTimeoutMs)
            : RUN_TURN_TIMEOUT_MS,
          session,
          onRunClaim
        );
        if (result?.ok === true && typeof result.threadId === 'string' && result.threadId) {
          trackDeviceActiveTurn(session.deviceId, result.threadId);
          if (fleetClaim) await fleetClaim.link(result.threadId);
        }
        settleUploadedAttachments(session, attachments, result?.ok === true);
        respond(result);
        return;
      }
      case 'checkoutSource': {
        // The controller wants to run in a Durango Source repository this
        // machine may not have: clone it (main/source-checkout.js), add it as
        // a project, and answer its project id for a following runTurn.
        if (typeof remoteState.deps?.checkoutSourceProject !== 'function') {
          respond({
            ok: false,
            error: 'This machine cannot check out Durango Source repositories. Update Durango Code on it.',
          });
          return;
        }
        const repoId = typeof message?.repoId === 'string' ? message.repoId : '';
        const name = typeof message?.name === 'string' ? message.name.slice(0, 200) : null;
        try {
          const project = await remoteState.deps.checkoutSourceProject({ repoId, name });
          respond({ ok: true, projectId: project.id, projectName: project.name, path: project.path });
        } catch (error) {
          respond({ ok: false, error: error?.message ?? String(error) });
        }
        return;
      }
      case 'steerTurn': {
        // A message for the turn running here right now: delivered into it
        // like this machine's own "Steer now", or refused (never queued here).
        const prompt = typeof message?.prompt === 'string' ? message.prompt.trim() : '';
        const hasAttachments = Array.isArray(message?.attachments) && message.attachments.length > 0;
        if (!prompt && !hasAttachments) {
          respond({ ok: false, error: 'Empty prompt.' });
          return;
        }
        const targetThreadId = String(message?.threadId ?? '');
        let callerAccessMode = null;
        if (message?.callerAccessMode !== undefined && message?.callerAccessMode !== null) {
          callerAccessMode = sanitizeAccessMode(message.callerAccessMode);
          if (!callerAccessMode) {
            respond({ ok: false, error: 'Invalid caller access mode.' });
            return;
          }
          const targetAccessMode = await readHostThreadAccessMode(targetThreadId, { unknownFallback: 'full-access' });
          if (targetAccessMode && ACCESS_MODE_RANK[targetAccessMode] > ACCESS_MODE_RANK[callerAccessMode]) {
            respond({ ok: false, error: 'Cannot steer a thread with higher access permissions than the caller.' });
            return;
          }
          // Fail closed if the thread's accessMode cannot be resolved from disk
          // unless the caller is full-access (or the renderer enforces it live
          // below — in headless/non-renderer setups, refuse non-full-access).
          if (!targetAccessMode && callerAccessMode !== 'full-access' && !remoteState.deps?.hasLiveRenderer?.()) {
            respond({ ok: false, error: 'Cannot verify target thread access permissions for steering.' });
            return;
          }
        }
        const { hopDepth, remoteOriginChain } = resolveIncomingRemoteHop(session, message);
        let attachments;
        try {
          attachments = resolveUploadedAttachments(session, message?.attachments);
        } catch (error) {
          respond({ ok: false, error: error?.message ?? String(error) });
          return;
        }
        let hopRestrictionApplied = false;
        const applySteerHopRestriction = (effectiveThreadId) => {
          if (hopRestrictionApplied || hopDepth === undefined || hopDepth < 1 || !effectiveThreadId) return;
          hopRestrictionApplied = true;
          try {
            remoteState.deps?.applyRemoteHopRestriction?.(effectiveThreadId, {
              hopDepth,
              remoteOriginChain,
            });
          } catch {}
        };
        const onSteerClaim = (completionTimeoutMs, claimedThreadId = null) => {
          const effectiveThreadId = claimedThreadId ?? targetThreadId;
          if (effectiveThreadId) trackDeviceActiveTurn(session.deviceId, effectiveThreadId);
          applySteerHopRestriction(effectiveThreadId);
          acknowledgeClaim(completionTimeoutMs, claimedThreadId);
        };
        const result = await requestRendererCommand(
          {
            kind: 'steerTurn',
            threadId: targetThreadId,
            ...(typeof message.clientUserMessageId === 'string' && /^[0-9a-f-]{36}$/i.test(message.clientUserMessageId)
              ? { clientUserMessageId: message.clientUserMessageId } : {}),
            prompt: prompt.slice(0, 200_000),
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(callerAccessMode ? { callerAccessMode } : {}),
            ...(hopDepth !== undefined ? { hopDepth } : {}),
            ...(remoteOriginChain ? { remoteOriginChain } : {}),
            ...(message?.fromAgent === true ? { fromAgent: true } : {}),
            source: { machineId: session.deviceId, machineName: session.device?.name ?? 'Remote' },
          },
          Number.isFinite(remoteState.deps?.requestTimeoutMs)
            ? Math.max(1, remoteState.deps.requestTimeoutMs)
            : REQUEST_TIMEOUT_MS,
          session,
          onSteerClaim
        );
        if (result?.ok === true) {
          const effectiveThreadId =
            typeof result.threadId === 'string' && result.threadId ? result.threadId : targetThreadId;
          if (effectiveThreadId) trackDeviceActiveTurn(session.deviceId, effectiveThreadId);
          applySteerHopRestriction(effectiveThreadId);
        }
        // A lost acknowledgement after claim is different from a rejection:
        // the agent may be reading those uploads already.
        settleUploadedAttachments(session, attachments, result?.ok === true || result?.deliveryUnconfirmed === true);
        respond(result);
        return;
      }
      case 'fleet': {
        const device = currentHostSessionDevice(session);
        if (!device || !remoteState.hooks.fleet?.enabled()) {
          respond({ ok: false, error: 'Enable Fleet in Settings on the worker.' });
          return;
        }
        respond(await remoteState.hooks.fleet.request(device, message.request));
        return;
      }
      case 'exec': {
        // A shell command (the controller's machine_exec agent tool). No
        // renderer in the loop: it is not a turn. A paired controller can
        // already start Full access turns here, so this grants nothing new.
        respond(await handleExec(session, message));
        return;
      }
      case 'execCancel': {
        session.execs.get(String(message?.execId ?? ''))?.abort();
        respond({ ok: true });
        return;
      }
      case 'stopTurn': {
        const stopThreadId = String(message?.threadId ?? '');
        const result = await requestRendererCommand(
          {
            kind: 'stopTurn',
            threadId: stopThreadId,
            source: { machineId: session.deviceId, machineName: session.device?.name ?? 'Remote' },
          },
          Number.isFinite(remoteState.deps?.requestTimeoutMs)
            ? Math.max(1, remoteState.deps.requestTimeoutMs)
            : REQUEST_TIMEOUT_MS,
          session,
          acknowledgeClaim
        );
        if (result?.ok === true) untrackActiveThread(stopThreadId);
        respond(result);
        return;
      }
      case 'btw': {
        const { threadId, action, exchangeId } = message;
        const question = typeof message.question === 'string' ? message.question.trim() : '';
        const validQuestion = question && question.length <= 200_000;
        const asking = action === 'ask' && validQuestion;
        const existing = typeof exchangeId === 'string' && exchangeId && exchangeId.length <= 128 &&
          (action === 'dismiss' || action === 'branch' || (action === 'reply' && validQuestion));
        if (typeof threadId !== 'string' || !threadId || threadId.length > 128 || (!asking && !existing)) {
          respond({ ok: false, error: 'Invalid /btw request.' });
          return;
        }
        // The host owns the session, access mode and run id. Dismissal can
        // only address a side exchange on this thread, never the main turn.
        const btw = existing
          ? { action, exchangeId, ...(action === 'reply' ? { question } : {}) }
          : {
              action,
              question,
              modelId: typeof message.modelId === 'string' ? message.modelId : undefined,
              reasoningEffort: sanitizeReasoningEffort(message.reasoningEffort),
              codexServiceTier: sanitizeCodexServiceTier(message.codexServiceTier),
              grokServiceTier: sanitizeGrokServiceTier(message.grokServiceTier),
              claudeContextWindow: sanitizeClaudeContextWindow(message.claudeContextWindow),
            };
        const result = await requestRendererCommand(
          {
            kind: 'btw',
            threadId,
            btw,
            source: { machineId: session.deviceId, machineName: session.device?.name ?? 'Remote' },
          },
          Number.isFinite(remoteState.deps?.requestTimeoutMs)
            ? Math.max(1, remoteState.deps.requestTimeoutMs)
            : REQUEST_TIMEOUT_MS,
          session,
          acknowledgeClaim
        );
        respond(result);
        return;
      }
      case 'retryTurn': {
        const threadId = String(message?.threadId ?? '').slice(0, 128);
        const messageId = String(message?.messageId ?? '').slice(0, 128);
        const mode = message?.mode === 'retry' ? 'retry' : message?.mode === 'continue' ? 'continue' : null;
        if (!threadId || !messageId || !mode) {
          respond({ ok: false, error: 'Invalid retry request.' });
          return;
        }
        const onRetryClaim = (completionTimeoutMs, claimedThreadId = null) => {
          const effectiveThreadId = claimedThreadId ?? threadId;
          if (effectiveThreadId) trackDeviceActiveTurn(session.deviceId, effectiveThreadId);
          acknowledgeClaim(completionTimeoutMs, claimedThreadId);
        };
        const result = await requestRendererCommand(
          {
            kind: 'retryTurn',
            threadId,
            messageId,
            mode,
            source: { machineId: session.deviceId, machineName: session.device?.name ?? 'Remote' },
          },
          Number.isFinite(remoteState.deps?.requestTimeoutMs)
            ? Math.max(1, remoteState.deps.requestTimeoutMs)
            : REQUEST_TIMEOUT_MS,
          session,
          onRetryClaim
        );
        if (result?.ok === true) {
          const effectiveThreadId =
            typeof result.threadId === 'string' && result.threadId ? result.threadId : threadId;
          if (effectiveThreadId) trackDeviceActiveTurn(session.deviceId, effectiveThreadId);
        }
        respond(result);
        return;
      }
      case 'threadState': {
        // Settle, snooze or pin (or undo one) on a controller's mirror of a
        // thread here: this machine's sidebar files it the same way.
        const sidebarState = sanitizeThreadSidebarState(message?.state);
        if (!sidebarState) {
          respond({ ok: false, error: 'Invalid thread state.' });
          return;
        }
        const result = await requestRendererCommand(
          {
            kind: 'threadState',
            threadId: String(message?.threadId ?? '').slice(0, 128),
            sidebarState,
            source: { machineId: session.deviceId, machineName: session.device?.name ?? 'Remote' },
          },
          Number.isFinite(remoteState.deps?.requestTimeoutMs)
            ? Math.max(1, remoteState.deps.requestTimeoutMs)
            : REQUEST_TIMEOUT_MS,
          session,
          acknowledgeClaim
        );
        respond(result);
        return;
      }
      case 'handoverPreflight': {
        const projectId = typeof message?.projectId === 'string' ? message.projectId : 'orion:no-project';
        const project = await resolveHostProjectById(projectId);
        if (!project && projectId !== 'orion:no-project') {
          respond({ ok: false, error: 'Target project was not found on this machine.' });
          return;
        }
        if (!project?.path || projectId === 'orion:no-project') {
          respond({ ok: true, isDurangoRepo: false, isGitRepo: false });
          return;
        }
        const check = await checkGitHandoverTarget(project.path, {
          hasGitChanges: message?.hasGitChanges === true,
          branch: typeof message?.branch === 'string' ? message.branch : null,
          inspectDurangoProject: remoteState.deps?.inspectDurangoWorkspaceProject ?? null,
        });
        respond(check);
        return;
      }
      case 'handoverExport': {
        const threadId = String(message?.threadId ?? '').slice(0, 128);
        if (!threadId) {
          respond({ ok: false, error: 'Missing thread id.' });
          return;
        }
        const targetMachineName =
          typeof message?.targetMachineName === 'string' && message.targetMachineName.trim()
            ? message.targetMachineName.trim().slice(0, 120)
            : (session.device?.name ?? 'another machine');
        const stopIfRunning = message?.stopIfRunning !== false;
        let stoppedRunning = false;
        if (stopIfRunning) {
          const stopRes = await requestRendererCommand(
            {
              kind: 'stopTurn',
              threadId,
              handoverTargetName: targetMachineName,
              source: { machineId: session.deviceId, machineName: session.device?.name ?? 'Remote' },
            },
            Number.isFinite(remoteState.deps?.requestTimeoutMs)
              ? Math.max(1, remoteState.deps.requestTimeoutMs)
              : REQUEST_TIMEOUT_MS,
            session,
            acknowledgeClaim
          );
          if (stopRes?.ok === true) {
            stoppedRunning = true;
            untrackActiveThread(threadId);
          } else if (stopRes?.error !== 'No running turn on that thread.') {
            respond({ ok: false, error: stopRes?.error ?? 'Could not pause the thread for handover.' });
            return;
          }
        }
        // Read latest persisted copy of the thread.
        let thread = null;
        try {
          if (remoteState.deps.readThreadById) {
            thread = await remoteState.deps.readThreadById(threadId);
          } else {
            const threadsFile = await remoteState.deps.readThreadsFile?.({ threadId });
            thread = (threadsFile?.threads ?? []).find((candidate) => candidate?.id === threadId) ?? null;
          }
        } catch {}
        if (!thread) {
          respond({ ok: false, error: 'Thread not found on this machine.' });
          return;
        }
        if (thread.status === 'running' && !stoppedRunning) {
          respond({ ok: false, error: 'This thread is still running on the source. Stop it there and retry.' });
          return;
        }
        const project = await resolveHostProjectById(thread.projectId);
        const workingDir = thread.durangoWorkspace?.workingDir ?? thread.durangoWorkspace?.path ?? project?.path ?? null;
        const threadMessages = Array.isArray(thread.messages) ? thread.messages : [];
        const captured = await captureHandoverGitBundle({
          threadId: thread.id,
          projectPath: project?.path ?? null,
          workingDir,
          durangoWorkspace: thread.durangoWorkspace ?? null,
          durangoWorkspaces: Array.isArray(thread.durangoWorkspaces) ? thread.durangoWorkspaces : null,
          messages: threadMessages,
          inspectDurangoProject: remoteState.deps?.inspectDurangoWorkspaceProject ?? null,
          listThreadWorkspaces: remoteState.deps?.listThreadDurangoWorkspaces ?? null,
          findWorkspace: remoteState.deps?.findDurangoWorkspace ?? null,
          lookupWorkspaceTargets: remoteState.deps?.lookupDurangoWorkspaceTargets ?? null,
          workspaceHandoverDestination: remoteState.deps?.workspaceHandoverDestination,
          sourceTarget: thread.sourceTarget,
        });
        const repoId =
          project?.path && typeof remoteState.deps?.projectRepoIds === 'function'
            ? (await remoteState.deps.projectRepoIds([project]).catch(() => null))?.get?.(project.path) ?? null
            : null;
        const wasRunning = stoppedRunning || thread.status === 'running';
        const bundle = {
          version: 1,
          sourceMachineName: remoteState.identity?.machineName ?? 'Remote',
          sourceThreadId: thread.id,
          thread: {
            title: thread.title,
            modelId: thread.modelId,
            accessMode: thread.accessMode,
            mcpServerIds: thread.mcpServerIds,
            codexReasoningEffort: thread.codexReasoningEffort,
            codexServiceTier: thread.codexServiceTier,
            claudeReasoningEffort: thread.claudeReasoningEffort,
            claudeContextWindow: thread.claudeContextWindow,
            grokReasoningEffort: thread.grokReasoningEffort,
            grokServiceTier: thread.grokServiceTier,
            museReasoningEffort: thread.museReasoningEffort,
            antigravityReasoningEffort: thread.antigravityReasoningEffort,
            openCodeReasoningEffort: thread.openCodeReasoningEffort,
            createdAt: thread.createdAt,
            messages: threadMessages,
            btwExchanges: Array.isArray(thread.btwExchanges) ? thread.btwExchanges : undefined,
            wasRunning,
            durangoWorkspaceName: captured.primaryWorkspace?.name ?? thread.durangoWorkspace?.name ?? null,
          },
          git: captured.git,
          ...(captured.extraWorkspaces.length > 0 ? { extraWorkspaces: captured.extraWorkspaces } : {}),
        };
        const compressed = await encodeHandoverBundle(bundle);
        const projectMeta = project
          ? { id: project.id, name: project.name, path: project.path, repoId }
          : null;
        if (compressed.length <= HANDOVER_CHUNK_BYTES) {
          respond({
            ok: true,
            wasRunning,
            project: projectMeta,
            bundleBase64: compressed.toString('base64'),
            totalBytes: compressed.length,
          });
          return;
        }
        const transferId = retainHandoverExport(session, compressed);
        const end = Math.min(compressed.length, HANDOVER_CHUNK_BYTES);
        respond({
          ok: true,
          wasRunning,
          project: projectMeta,
          transferId,
          chunkBase64: compressed.subarray(0, end).toString('base64'),
          offset: 0,
          nextOffset: end < compressed.length ? end : null,
          totalBytes: compressed.length,
        });
        return;
      }
      case 'handoverExportChunk': {
        const transferId = String(message?.transferId ?? '');
        const entry = session.handoverExports?.get(transferId);
        if (!entry) {
          respond({ ok: false, error: 'Handover export transfer expired.' });
          return;
        }
        const offset = Number(message?.offset);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset >= entry.compressed.length) {
          respond({ ok: false, error: 'Invalid handover chunk offset.' });
          return;
        }
        const end = Math.min(entry.compressed.length, offset + HANDOVER_CHUNK_BYTES);
        const nextOffset = end < entry.compressed.length ? end : null;
        const chunkBase64 = entry.compressed.subarray(offset, end).toString('base64');
        if (nextOffset === null) {
          clearTimeout(entry.timer);
          session.handoverExports.delete(transferId);
        }
        respond({ ok: true, chunkBase64, offset, nextOffset, totalBytes: entry.compressed.length });
        return;
      }
      case 'handoverImport': {
        const rawB64 = typeof message?.bundleBase64 === 'string' ? message.bundleBase64 : '';
        if (!rawB64) {
          respond({ ok: false, error: 'Missing handover bundle.' });
          return;
        }
        const compressed = Buffer.from(rawB64, 'base64');
        if (compressed.length === 0 || compressed.length > MAX_HANDOVER_ARCHIVE_BYTES) {
          respond({ ok: false, error: 'Handover bundle exceeds transfer size limit.' });
          return;
        }
        respond(
          await executeHandoverImport(session, {
            projectId: message?.projectId,
            compressed,
            autoContinue: message?.autoContinue === true,
            acknowledgeClaim,
          })
        );
        return;
      }
      case 'handoverImportBegin': {
        const totalBytes = Number(message?.totalBytes);
        if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 || totalBytes > MAX_HANDOVER_ARCHIVE_BYTES) {
          respond({ ok: false, error: 'Invalid handover transfer size.' });
          return;
        }
        if (!session.handoverImports) session.handoverImports = new Map();
        if (session.handoverImports.size >= HANDOVER_MAX_TRANSFERS_PER_SESSION) {
          respond({ ok: false, error: 'Too many handover transfers in progress.' });
          return;
        }
        const transferId = crypto.randomUUID();
        const timer = setTimeout(() => {
          session.handoverImports?.delete(transferId);
        }, HANDOVER_TRANSFER_TTL_MS);
        timer.unref?.();
        session.handoverImports.set(transferId, {
          totalBytes,
          receivedBytes: 0,
          chunks: [],
          projectId: typeof message?.projectId === 'string' ? message.projectId : 'orion:no-project',
          autoContinue: message?.autoContinue === true,
          timer,
        });
        respond({ ok: true, transferId });
        return;
      }
      case 'handoverImportChunk': {
        const transferId = String(message?.transferId ?? '');
        const entry = session.handoverImports?.get(transferId);
        if (!entry) {
          respond({ ok: false, error: 'Handover import transfer expired.' });
          return;
        }
        const chunkB64 = typeof message?.chunkBase64 === 'string' ? message.chunkBase64 : '';
        if (!chunkB64) {
          respond({ ok: false, error: 'Empty handover chunk.' });
          return;
        }
        const chunk = Buffer.from(chunkB64, 'base64');
        if (chunk.length === 0 || entry.receivedBytes + chunk.length > entry.totalBytes) {
          clearTimeout(entry.timer);
          session.handoverImports.delete(transferId);
          respond({ ok: false, error: 'Handover chunk exceeds declared size.' });
          return;
        }
        entry.chunks.push(chunk);
        entry.receivedBytes += chunk.length;
        respond({ ok: true, receivedBytes: entry.receivedBytes });
        return;
      }
      case 'handoverImportCommit': {
        const transferId = String(message?.transferId ?? '');
        const entry = session.handoverImports?.get(transferId);
        if (!entry) {
          respond({ ok: false, error: 'Handover import transfer expired.' });
          return;
        }
        clearTimeout(entry.timer);
        session.handoverImports.delete(transferId);
        if (entry.receivedBytes !== entry.totalBytes) {
          respond({ ok: false, error: 'Handover transfer was incomplete.' });
          return;
        }
        const compressed = Buffer.concat(entry.chunks, entry.totalBytes);
        respond(
          await executeHandoverImport(session, {
            projectId: entry.projectId,
            compressed,
            autoContinue: entry.autoContinue,
            acknowledgeClaim,
          })
        );
        return;
      }
      case 'handoverFinalize': {
        const threadId = String(message?.threadId ?? '').slice(0, 128);
        const targetMachineName =
          typeof message?.targetMachineName === 'string' && message.targetMachineName.trim()
            ? message.targetMachineName.trim().slice(0, 120)
            : 'another machine';
        if (!threadId) {
          respond({ ok: false, error: 'Missing thread id.' });
          return;
        }
        const result = await requestRendererCommand(
          {
            kind: 'finalizeHandoverThread',
            threadId,
            targetMachineName,
            source: { machineId: session.deviceId, machineName: session.device?.name ?? 'Remote' },
          },
          Number.isFinite(remoteState.deps?.requestTimeoutMs)
            ? Math.max(1, remoteState.deps.requestTimeoutMs)
            : REQUEST_TIMEOUT_MS,
          session,
          acknowledgeClaim
        );
        respond(result);
        return;
      }
      default:
        respond({ ok: false, error: 'Unsupported request.' });
    }
  } catch (error) {
    respond({ ok: false, error: error?.message ?? String(error) });
  }
};

// Host → controllers push events.
const pushToControllers = (payload) => {
  for (const session of remoteState.hostSessions) {
    if (session.ready && !session.channel.closed) session.channel.send(payload);
  }
};

// Turn events every controller gets whatever it follows: a run started or
// ended, or a question asked or answered. The rest (streamed text, tool
// activity) go only to controllers following that thread.
const LIFECYCLE_EVENT_TYPES = new Set(['started', 'done', 'error', 'user-input']);
const STREAM_COALESCE_HIGH_WATER_BYTES = 256 * 1024;
const STREAM_COALESCE_FLUSH_MS = 50;
const STREAM_COALESCE_MAX_CHUNK_CHARS = 1024 * 1024;

const clearSessionPendingChunks = (session) => {
  for (const entry of session.pendingChunks?.values?.() ?? []) {
    clearTimeout(entry.timer);
  }
  session.pendingChunks?.clear?.();
  session.streamSeqs?.clear?.();
};

const flushSessionPendingChunk = (session, key) => {
  const entry = session.pendingChunks?.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  session.pendingChunks.delete(key);
  if (session.ready && !session.channel.closed) {
    session.channel.send(entry.wirePayload);
  }
};

const flushSessionPendingChunks = (session) => {
  if (!session.pendingChunks || session.pendingChunks.size === 0) return;
  for (const key of [...session.pendingChunks.keys()]) {
    flushSessionPendingChunk(session, key);
  }
};

const nextSessionStreamSeq = (session, runId, globalSeqBeforeIncrement) => {
  if (!session.streamSeqs) session.streamSeqs = new Map();
  let seq = session.streamSeqs.get(runId);
  if (seq === undefined) seq = globalSeqBeforeIncrement;
  session.streamSeqs.set(runId, seq + 1);
  return seq;
};

/**
 * Tap of agent turn events; forwarded so controllers can follow live runs.
 * A controller that named the threads it follows (`follow`) gets the stream
 * of those only; one that never did (app.durango.sh, older desktops) gets all.
 * Under transport backpressure, consecutive text chunks per (threadId, runId)
 * are coalesced and flushed when drained rather than overflowing the transport.
 */
export const forwardAgentEventToRemote = (event) => {
  const runId = typeof event?.runId === 'string' ? event.runId : null;
  // Only the run's own thread writes into its message (subagent threads
  // have messages of their own).
  const tracked = runId ? remoteState.runOutputs.get(runId) : undefined;
  const output = tracked && tracked.threadId === event?.threadId ? tracked : undefined;
  const ended = event?.type === 'done' || event?.type === 'error';
  if (ended && runId) remoteState.runOutputs.delete(runId);
  // Asides travel in the saved transcript. Their events (including fork
  // session ids and completion) do not describe the thread's foreground turn.
  if (tracked?.aside) {
    if (ended && remoteState.hostSessions.size) remoteState.deps?.flushRendererThreads?.();
    return;
  }
  if (ended && event?.threadId) untrackActiveThread(event.threadId);
  // Numbered whether or not a controller is connected, so a controller
  // that joins mid-run sees it did not get the message from its start.
  const streamed = event?.type === 'chunk' || event?.type === 'activity';
  const globalSeqBefore = output && streamed ? output.seq : undefined;
  if (output && streamed) output.seq += 1;
  if (remoteState.hostSessions.size === 0) return;

  const lifecycle = LIFECYCLE_EVENT_TYPES.has(event?.type);
  const chunkKey = `${event?.threadId ?? ''}\u0000${runId ?? ''}`;
  const highWater = Number.isFinite(remoteState.deps?.streamCoalesceHighWaterBytes)
    ? Math.max(0, remoteState.deps.streamCoalesceHighWaterBytes)
    : STREAM_COALESCE_HIGH_WATER_BYTES;
  let followedHere = false;

  for (const session of remoteState.hostSessions) {
    if (!session.ready || session.channel.closed) continue;
    const followed = session.followedThreads;
    const following = !followed || followed.has(event?.threadId) || followed.has(event?.parentThreadId);
    if (!following) {
      if (streamed) {
        if (runId) session.streamSeqs?.delete(runId);
        if (event?.threadId && session.pendingChunks?.size) {
          const prefix = `${event.threadId}\u0000`;
          for (const [key, entry] of [...session.pendingChunks]) {
            if (key.startsWith(prefix)) {
              clearTimeout(entry.timer);
              session.pendingChunks.delete(key);
            }
          }
        }
      }
      if (!lifecycle) continue;
    }
    if (following) followedHere = true;

    const isCoalesceableChunk = event?.type === 'chunk' && typeof event.chunk === 'string';
    const pendingBytes = Number.isFinite(session.channel.transport?.pendingWriteBytes)
      ? session.channel.transport.pendingWriteBytes
      : 0;

    if (isCoalesceableChunk) {
      const existing = session.pendingChunks?.get(chunkKey);
      if (existing) {
        if (existing.wirePayload.payload.chunk.length + event.chunk.length <= STREAM_COALESCE_MAX_CHUNK_CHARS) {
          existing.wirePayload.payload.chunk += event.chunk;
          continue;
        }
        flushSessionPendingChunk(session, chunkKey);
      }
      if (pendingBytes >= highWater) {
        const sessionSeq =
          output && runId && globalSeqBefore !== undefined
            ? nextSessionStreamSeq(session, runId, globalSeqBefore)
            : undefined;
        const wirePayload = {
          t: 'event',
          kind: 'turnEvent',
          payload:
            output && event?.threadId
              ? { ...event, outputMessageId: output.messageId, ...(sessionSeq !== undefined ? { streamSeq: sessionSeq } : {}) }
              : { ...event },
        };
        const timer = setTimeout(() => flushSessionPendingChunk(session, chunkKey), STREAM_COALESCE_FLUSH_MS);
        timer.unref?.();
        session.pendingChunks.set(chunkKey, { wirePayload, timer });
        continue;
      }
    } else {
      // Flush any buffered chunks for this (threadId, runId) before non-chunk
      // events (activity, done, error, etc.) so wire order stays intact.
      flushSessionPendingChunk(session, chunkKey);
    }

    const sessionSeq =
      output && streamed && runId && globalSeqBefore !== undefined
        ? nextSessionStreamSeq(session, runId, globalSeqBefore)
        : undefined;
    const payload = {
      t: 'event',
      kind: 'turnEvent',
      payload:
        output && event?.threadId
          ? { ...event, outputMessageId: output.messageId, ...(sessionSeq !== undefined ? { streamSeq: sessionSeq } : {}) }
          : event,
    };
    session.channel.send(payload);
    if (ended && runId) session.streamSeqs?.delete(runId);
  }
  // Controllers read a finished run (or a newly asked question/user-action)
  // from the saved threads file, which a running thread only reaches every few
  // seconds: save it now so waitForTurn / fetchThread sees it promptly.
  if (((ended && followedHere) || event?.type === 'user-input') && event?.threadId) {
    remoteState.deps?.flushRendererThreads?.();
  }
};

const MAX_TRACKED_RUN_OUTPUTS = 256;

/** Track the message a run writes to, or an aside with no foreground message. */
export const noteAgentRunOutputMessage = (runId, messageId, threadId, aside = false) => {
  if (typeof runId !== 'string' || !runId || runId.length > 128) return;
  if (!aside && (typeof messageId !== 'string' || !messageId || messageId.length > 128)) return;
  if (typeof threadId !== 'string' || !threadId) return;
  remoteState.runOutputs.delete(runId);
  remoteState.runOutputs.set(runId, aside ? { aside: true } : { messageId, threadId, seq: 0 });
  // Runs that never report an end (failed starts) must not pile up.
  while (remoteState.runOutputs.size > MAX_TRACKED_RUN_OUTPUTS) {
    remoteState.runOutputs.delete(remoteState.runOutputs.keys().next().value);
  }
};

/**
 * The run may write elsewhere from now on (a steer can continue it in a new
 * message): its events go out untagged, and controllers read the rest from
 * this machine's saved copy.
 */
export const forgetAgentRunOutputMessage = (runId) => {
  if (typeof runId === 'string') remoteState.runOutputs.delete(runId);
};

/** Store or threads file changed on disk — tell controllers to refresh. */
export const notifyRemoteWorkspaceChanged = () => {
  if (remoteState.hostSessions.size === 0) return;
  if (remoteState.workspaceEventTimer) return;
  remoteState.workspaceEventTimer = setTimeout(() => {
    remoteState.workspaceEventTimer = null;
    pushToControllers({ t: 'event', kind: 'workspaceChanged' });
  }, WORKSPACE_EVENT_DEBOUNCE_MS);
};

/**
 * Cached Antigravity health snapshot updated on this machine — refresh local
 * remote:state (for local version-lag baseline) and push to any connected
 * controllers so they pick up newly completed probes or plan/storage updates.
 */
export const notifyRemoteAntigravityHealthChanged = (snapshot = null) => {
  if (remoteState.shuttingDown) return;
  const sanitized =
    snapshot !== null && snapshot !== undefined
      ? sanitizeRemoteAntigravityHealth(snapshot)
      : readLocalAntigravityHealth({ triggerRefresh: false });
  publishState();
  if (sanitized && remoteState.hostSessions.size > 0) {
    pushToControllers({
      t: 'event',
      kind: 'hostHealth',
      payload: { antigravity: sanitized },
    });
  }
};
