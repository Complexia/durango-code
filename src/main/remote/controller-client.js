import crypto from 'node:crypto';
import net from 'node:net';
import {
  MAX_FRAME_BYTES,
  PAIRING_CODE_LENGTH,
  REMOTE_PROTOCOL_VERSION,
  SecureChannel,
  confirmationMac,
  createEphemeralKeyPair,
  deriveHandshakeKeys,
  handshakeTranscript,
  macsEqual,
  normalizePairingCode,
  pairingCodeToPsk,
} from '../remote-crypto.js';
import { sanitizeRemoteAntigravityHealth } from '../../remote-antigravity-health.js';
import { EXEC_MAX_TIMEOUT_MS } from '../remote-exec.js';
import {
  createRelayTransport,
  createTcpTransport,
  wrapTcpSocket,
} from '../remote-transport.js';
import {
  CLIENT_RESPONSE_GRACE_MS,
  HANDSHAKE_FRAME_BYTES,
  HANDSHAKE_TIMEOUT_MS,
  LAN_CONNECT_TIMEOUT_MS,
  LAN_RETRY_AFTER_MS,
  MAX_THREAD_TRANSFER_BYTES,
  MAX_TURN_CONTEXT_CHARS,
  PAIR_BY_CODE_MIN_VERSION,
  REQUEST_TIMEOUT_MS,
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
  sanitizeLanRoute,
  sanitizeReasoningEffort,
  sanitizeThreadSidebarState,
  savePersistedState,
  transferSessionKey,
} from './state.js';
import {
  cancelHostUploadTransfers,
  settleHostUploads,
  uploadAttachmentsToHost,
} from './controller-uploads.js';

// ---------------------------------------------------------------------------
// Controller side: pair with hosts, maintain outbound sessions, proxy requests.

export const closeClientSession = (key, reason) => {
  const session = remoteState.clientSessions.get(key);
  if (!session) return;
  remoteState.clientSessions.delete(key);
  if (reason) session.lastError = reason;
  session.abortController?.abort(new Error(reason ?? 'Disconnected.'));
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

const clientSessionCanContinue = (machineId, session, machine) =>
  !remoteState.shuttingDown &&
  remoteState.settings.enabled &&
  Boolean(remoteState.currentUserId) &&
  (session.route !== 'relay' || relayEnabled()) &&
  remoteState.clientSessions.get(session.key ?? machineId) === session &&
  remoteState.remoteMachines.includes(machine) &&
  (!machine.userId || machine.userId === remoteState.currentUserId);

const cancelledClientSessionError = () =>
  new Error(remoteState.settings.enabled ? 'The remote session was cancelled.' : 'Remote control is disabled in Settings.');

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
  if (machine.host && Number.isInteger(machine.port)) routes.push('direct');
  const failedAt = remoteState.lanFailures.get(machine.id);
  if (lanCandidates(machine).length > 0 && !(failedAt && Date.now() - failedAt < LAN_RETRY_AFTER_MS)) {
    routes.push('lan');
  }
  if (relayEnabled()) routes.push('relay');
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

const createControllerTransport = async (route, { host, port, machineId, machine }, signal) => {
  if (route === 'lan') {
    const candidates = lanCandidates(machine);
    const timeoutMs = Number.isFinite(remoteState.deps?.lanConnectTimeoutMs)
      ? remoteState.deps.lanConnectTimeoutMs
      : LAN_CONNECT_TIMEOUT_MS;
    const socket = await connectFirstAddress(candidates, machine.lan.port, timeoutMs, signal);
    return { ...wrapTcpSocket(socket), kind: 'tcp' };
  }
  if (route !== 'relay') return createTcpTransport({ host, port });
  // A controller ticket authorizes exactly one socket to exactly one machine.
  // It is not an account credential and is never shown to the peer.
  const issued = await remoteState.deps.mintRelayTicket({ role: 'controller', machineId, signal });
  if (signal?.aborted) throw cancelledClientSessionError();
  const ticket = typeof issued === 'string' ? issued : issued?.ticket;
  const relayUrl = typeof issued === 'string' ? remoteState.deps.getRelayUrl?.() : issued?.relayUrl;
  if (!ticket || !relayUrl) throw new Error('Durango Cloud returned invalid relay connection details.');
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
const openChannel = async ({ createTransport, psk, mode, deviceId, onChannel }) => {
  const transport = await createTransport();
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const channel = new SecureChannel(transport, { maxFrame: HANDSHAKE_FRAME_BYTES });
    const handshakeTimer = setTimeout(() => channel.destroy(new Error('Handshake timed out.')), HANDSHAKE_TIMEOUT_MS);
    const eph = createEphemeralKeyPair();
    let stage = 'helloAck';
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
      fail(error ?? new Error('The host closed the connection.'));
    });
    try {
      onChannel?.(channel);
    } catch (error) {
      channel.destroy(error instanceof Error ? error : new Error(String(error)));
    }

    transport.onOpen(() => {
      if (channel.closed) return;
      helloRaw = channel.send({
        t: 'hello',
        v: REMOTE_PROTOCOL_VERSION,
        mode,
        ...(mode === 'session' ? { deviceId } : {}),
        pub: eph.publicDer.toString('base64'),
        nonce: crypto.randomBytes(16).toString('base64'),
      });
    });

    channel.onMessage((message, raw) => {
      if (stage === 'helloAck') {
        if (message?.t !== 'helloAck' || message.v !== REMOTE_PROTOCOL_VERSION || typeof message.pub !== 'string') {
          channel.destroy(new Error('Unexpected handshake response.'));
          return;
        }
        transcript = handshakeTranscript(helloRaw, raw);
        try {
          keys = deriveHandshakeKeys({
            privateKey: eph.privateKey,
            peerPublicDer: Buffer.from(message.pub, 'base64'),
            psk,
            transcript,
            isClient: true,
          });
        } catch {
          channel.destroy(new Error('Handshake failed.'));
          return;
        }
        channel.send({
          t: 'confirm',
          mac: confirmationMac(keys.macKey, 'client', transcript).toString('base64'),
        });
        stage = 'confirm';
        return;
      }
      if (stage === 'confirm') {
        const expected = confirmationMac(keys.macKey, 'server', transcript);
        let received = null;
        try {
          received = Buffer.from(String(message?.mac ?? ''), 'base64');
        } catch {}
        if (!received || !macsEqual(expected, received)) {
          channel.destroy(new Error('The host could not be authenticated.'));
          return;
        }
        channel.enableEncryption(keys);
        channel.setMaxFrame(MAX_FRAME_BYTES);
        clearTimeout(handshakeTimer);
        stage = 'ready';
        if (!settled) {
          settled = true;
          resolve({ channel, transport, onReady });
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
  if (normalizePairingCode(code).length < PAIRING_CODE_LENGTH) {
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
  // A machine that took the handshake (the code matched) and then failed says
  // why; that beats the handshake failures of the machines the code wasn't for.
  let specificError = null;
  for (const device of candidates) {
    const result = await pairWithTarget({ machineId: device.machineId, code });
    if (result.ok || result.cancelled || result.needsAuth) return result;
    if (result.error && !/^Could not pair:/.test(result.error)) specificError = result.error;
  }
  return {
    ok: false,
    error: specificError ?? 'None of your machines accepted that code. Check it and that it has not expired.',
  };
};

const pairWithTarget = async ({ host, port, code, machineId } = {}) => {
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
  if (normalizedCode.length < PAIRING_CODE_LENGTH) return { ok: false, error: 'Enter the full pairing code.' };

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
    try {
      connection = await openChannel({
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
        psk: pairingCodeToPsk(normalizedCode),
        mode: 'pair',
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
          void remoteState.deps
            .createRemotePairingProof({
              token: accountSession.token,
              challenge,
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
    if (typeof result.secret !== 'string' || typeof result.host?.id !== 'string') {
      return { ok: false, error: 'The host sent an invalid pairing response.' };
    }
    if (result.userId !== remoteState.currentUserId) {
      return { ok: false, error: 'The host is signed in to a different Durango account.' };
    }
    if (overRelay && result.host.id !== targetMachineId) {
      return { ok: false, error: 'The relay connected a different machine than the one requested.' };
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
  cancelHostUploadTransfers('This machine was removed.', id);
  closeMachineSessions(id, null);
  publishState();
  return { ok: true };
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
    channel: null,
    ready: false,
    connecting: true,
    lastError: null,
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
    for (const route of routes) {
      session.route = route;
      if (!clientSessionCanContinue(machineId, session, machine)) {
        lastError = cancelledClientSessionError();
        break;
      }
      try {
        connection = await openChannel({
          createTransport: () =>
            createControllerTransport(
              route,
              {
                host: machine.host,
                port: machine.port,
                machineId: machine.id,
                machine,
              },
              session.abortController.signal
            ),
          psk: Buffer.from(machine.secret, 'base64'),
          mode: 'session',
          deviceId: remoteState.identity.machineId,
          // Attach before the handshake resolves so reconciliation can destroy a
          // parked socket immediately when Remote Control is switched off.
          onChannel: (channel) => {
            if (!clientSessionCanContinue(machineId, session, machine)) throw cancelledClientSessionError();
            session.channel = channel;
          },
        });
        if (route === 'lan') remoteState.lanFailures.delete(machine.id);
        break;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        // A cancelled session is not a routing failure — do not try the next
        // route after remote control has been switched off underneath us.
        if (!clientSessionCanContinue(machineId, session, machine)) break;
        if (route === 'lan') remoteState.lanFailures.set(machine.id, Date.now());
      }
    }
    if (!connection) {
      session.connecting = false;
      session.connectPromise = null;
      session.lastError = lastError?.message ?? String(lastError);
      publishState();
      throw new Error(`Could not reach ${machine.name}: ${session.lastError}`);
    }

    const { channel, onReady } = connection;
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
    // Refresh the display name and the local route we hold for the host.
    const previous = { name: machine.name, lan: machine.lan };
    let changed = false;
    if (typeof welcome.machine?.name === 'string' && welcome.machine.name && welcome.machine.name !== machine.name) {
      machine.name = welcome.machine.name.slice(0, 120);
      changed = true;
    }
    if (session.hostFeatures.has('lan')) {
      const lan = sanitizeLanRoute(welcome.lan);
      if (JSON.stringify(lan) !== JSON.stringify(machine.lan ?? null)) {
        machine.lan = lan;
        remoteState.lanFailures.delete(machine.id);
        changed = true;
      }
    }
    if (changed) {
      void savePersistedState().catch(() => {
        machine.name = previous.name;
        machine.lan = previous.lan;
        publishState();
      });
    }

    session.ready = true;
    session.connecting = false;
    session.connectPromise = null;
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
  if (
    !remoteState.settings.enabled ||
    (session.route === 'relay' && !relayEnabled()) ||
    remoteState.clientSessions.get(session.key) !== session ||
    !session.ready ||
    !session.channel
  ) {
    throw new Error(
      remoteState.settings.enabled ? 'The remote session was cancelled.' : 'Remote control is disabled in Settings.'
    );
  }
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
export const fetchRemoteThread = async ({ machineId, threadId, knownVersion } = {}) => {
  try {
    const targetMachineId = String(machineId ?? '');
    const targetThreadId = String(threadId ?? '');
    const chunks = [];
    let expectedOffset;
    let expectedVersion;
    let expectedBytes;
    let storedVersion;
    let pendingUserActions;
    let sidebarState;
    for (;;) {
      const response = await clientRequest(targetMachineId, {
        t: 'thread',
        threadId: targetThreadId,
        threadChunking: true,
        ...(expectedOffset === undefined && typeof knownVersion === 'string' && knownVersion
          ? { knownVersion: knownVersion.slice(0, 200) }
          : {}),
        ...(expectedOffset === undefined ? {} : { threadOffset: expectedOffset }),
        ...(expectedVersion === undefined ? {} : { threadVersion: expectedVersion }),
      });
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
        return { ok: true, thread: response.thread, ...extras() };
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
        let thread;
        try {
          thread = JSON.parse(Buffer.concat(chunks, expectedBytes).toString('utf8'));
        } catch {
          throw new Error('The host sent a malformed thread.');
        }
        return { ok: true, thread, ...extras() };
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
  } catch (error) {
    return clientErrorResult(error);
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
  claudeContextWindow,
  spawnedBy,
  fromAgent,
  turnKey,
} = {}) => {
  try {
    const targetMachineId = String(machineId ?? '');
    const requestedAccessMode = sanitizeAccessMode(accessMode);
    const requestedReasoningEffort = sanitizeReasoningEffort(reasoningEffort);
    const requestedCodexServiceTier = sanitizeCodexServiceTier(codexServiceTier);
    const requestedClaudeContextWindow = sanitizeClaudeContextWindow(claudeContextWindow);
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
          ...(threadId ? { threadId: String(threadId) } : {}),
          ...(projectId ? { projectId: String(projectId) } : {}),
          ...(modelId ? { modelId: String(modelId) } : {}),
          ...(requestedAccessMode ? { accessMode: requestedAccessMode } : {}),
          ...(requestedReasoningEffort ? { reasoningEffort: requestedReasoningEffort } : {}),
          ...(requestedCodexServiceTier ? { codexServiceTier: requestedCodexServiceTier } : {}),
          ...(requestedClaudeContextWindow ? { claudeContextWindow: requestedClaudeContextWindow } : {}),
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
export const answerRemoteQuestion = async ({ machineId, threadId, runId, requestId, answers } = {}) => {
  try {
    const response = await clientRequest(
      String(machineId ?? ''),
      { t: 'answerQuestion', threadId: String(threadId ?? ''), runId: String(runId ?? ''), requestId, answers },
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
export const steerRemoteTurn = async ({ machineId, threadId, prompt, attachments } = {}) => {
  try {
    const targetMachineId = String(machineId ?? '');
    const uploaded = (await uploadAttachmentsToHost(targetMachineId, attachments)).map(
      ({ uploadId, transfer, attachment }) => ({
        uploadId,
        transfer,
        name: String(attachment?.name ?? ''),
        ...(attachment?.snapshot ? { snapshot: attachment.snapshot } : {}),
      })
    );
    let response;
    try {
      response = await clientRequest(
        targetMachineId,
        {
          t: 'steerTurn',
          threadId: String(threadId ?? ''),
          prompt: String(prompt ?? ''),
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
