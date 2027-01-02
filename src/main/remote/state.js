import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { app, safeStorage } from 'electron';
import { sanitizeRemoteAntigravityHealth } from '../../remote-antigravity-health.js';
import { HANDSHAKE_FRAME_BYTES } from '../remote-crypto.js';
import { createRelayListener } from '../remote-transport.js';

export { HANDSHAKE_FRAME_BYTES };

// Shared constants, persisted/runtime state, network/firewall helpers,
// account & relay lifecycle, and reconcile loop for the remote-control engine.

export const DEFAULT_REMOTE_PORT = 47615;
export const PAIRING_TTL_MS = 10 * 60 * 1000;
export const PAIRING_MAX_ATTEMPTS = 5;
export const HANDSHAKE_TIMEOUT_MS = 15_000;
export const REQUEST_TIMEOUT_MS = 30_000;
export const RUN_TURN_TIMEOUT_MS = 120_000;
/** A Durango Source clone on the host (checkoutSource). */
export const SOURCE_CHECKOUT_TIMEOUT_MS = 65 * 60_000;
export const CLIENT_RESPONSE_GRACE_MS = 10_000;
/** Hidden agent context a controller may send with a turn (runTurn `context`). */
export const MAX_TURN_CONTEXT_CHARS = 400_000;
export const WORKSPACE_EVENT_DEBOUNCE_MS = 1500;
// Failed-handshake rate limit per remote IP (brute-force backstop; the real
// guard is the 78+ bit code / 256-bit secret).
export const FAIL_LIMIT = 10;
export const FAIL_WINDOW_MS = 10 * 60 * 1000;
// Unauthenticated connections are cheap to open and expensive to buffer, so
// they are capped globally and per source address, and held to a frame budget
// that fits a handshake (a few hundred bytes) until encryption is up.
export const MAX_INBOUND_CONNECTIONS = 32;
export const MAX_INBOUND_PER_IP = 6;
export const MAX_SESSIONS_PER_DEVICE = 6;
// Large saved threads travel as independently requested chunks. Base64 grows
// each chunk by a third; 4 MiB leaves ample room for the response envelope and
// authenticated-encryption overhead under MAX_FRAME_BYTES.
export const THREAD_CHUNK_BYTES = 4 * 1024 * 1024;
// Remote transcript pulls are intentionally bounded even after authentication.
// A paired host controls threadBytes, and the controller accumulates chunks
// before parsing them, so accepting an arbitrary total would permit unbounded
// memory growth and request loops.
export const MAX_THREAD_TRANSFER_BYTES = 64 * 1024 * 1024;
export const MAX_THREAD_TRANSFERS = 2;
// Compress remote thread payloads (full or delta) at or above this raw byte threshold.
export const THREAD_GZIP_MIN_BYTES = 8 * 1024;
// Retain at most two serialized transcripts per authenticated host session, and
// release it if a controller abandons the pull transfer.
export const THREAD_TRANSFER_TTL_MS = 2 * 60 * 1000;
export const ENCRYPTED_FRAME_OVERHEAD_BYTES = 8 + 16;
// Attachments travel as chunks too (controller → host for a turn's files, host
// → controller to show the host's attachments in the controller's mirror).
// 3 MiB of raw bytes is 4 MiB of base64, well under MAX_FRAME_BYTES.
export const ATTACHMENT_CHUNK_BYTES = 3 * 1024 * 1024;
// What a host without resumable uploads (`uploads2`) accepts, and the largest
// host attachment this machine copies for its mirror of a thread there.
export const LEGACY_MAX_REMOTE_ATTACHMENT_BYTES = 100 * 1024 * 1024;
export const MAX_MIRRORED_ATTACHMENT_BYTES = 100 * 1024 * 1024;
// Largest text/markdown file a controller may open directly from a paired host.
export const MAX_REMOTE_LINKED_TEXT_BYTES = 16 * 1024 * 1024;
// Resumable uploads (uploadOpen / uploadChunk / uploadStatus): fixed-size
// chunks at chunk-aligned offsets, several in flight at once and written where
// they belong, so they may land in any order and a dropped connection resumes
// where the host's copy stops. The size bound is a sanity check; the real
// limit is the host's free disk space.
export const UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;
export const MAX_REMOTE_ATTACHMENT_BYTES = 64 * 1024 * 1024 * 1024;
export const UPLOAD_DISK_HEADROOM_BYTES = 512 * 1024 * 1024;
// Chunks in flight per host. Each is ~2.7 MiB of base64 on the wire; four stay
// well under the transports' pending-write ceiling (MAX_PENDING_WRITE_BYTES).
export const UPLOAD_WINDOW_CHUNKS = 4;
// A chunk queued behind the others on a slow uplink waits for them too.
export const UPLOAD_CHUNK_TIMEOUT_MS = 120_000;
export const UPLOAD_RESUME_ATTEMPTS = 6;
// A resumable upload outlives the session it started on: a controller that
// reconnects picks it up. Unfinished ones go after this long without a chunk,
// finished ones no turn has used (yet) after the second.
export const UNFINISHED_UPLOAD_TTL_MS = 30 * 60 * 1000;
export const UNCLAIMED_UPLOAD_TTL_MS = 60 * 60 * 1000;
// What this host supports beyond the base protocol, announced in `welcome`.
export const HOST_FEATURES = [
  'uploads2',
  'lan',
  'health',
  'handover',
  'checkedHandover',
  'threadPrefixes',
  'uploads32',
  'threadGzip',
  'threadDelta',
  'fleet1',
];
// The controller's connection that carries uploads, separate from the one
// that carries the thread, closes after this long unused.
export const TRANSFER_SESSION_IDLE_MS = 60_000;
// Learned local-network route to a machine paired over the internet: tried
// before the relay, briefly, and not again for a while once it failed.
export const LAN_CONNECT_TIMEOUT_MS = 1500;
export const LAN_RETRY_AFTER_MS = 2 * 60 * 1000;
export const DIRECT_RETRY_AFTER_MS = 2 * 60 * 1000;
export const HAPPY_EYEBALLS_DELAY_MS = 1500;
export const LAN_UPGRADE_CHECK_INTERVAL_MS = 2 * 60 * 1000;
export const CLIENT_HEARTBEAT_IDLE_MS = 45_000;
export const CLIENT_HEARTBEAT_TIMEOUT_MS = 5_000;
export const RESUME_PING_TIMEOUT_MS = 3_000;
export const MAX_LAN_ADDRESSES = 6;
// A composer can send one batch of 32, including files staged while typing.
// These count against one device across sessions until a turn claims them.
export const MAX_OPEN_UPLOADS = 32;
// Relay streams have no meaningful source address — the relay is the only peer
// the socket layer can see. They therefore share one bucket for the per-source
// connection cap and the failed-handshake rate limit. That is the conservative
// choice: it means a flood arriving over the relay is throttled like a flood
// from a single IP, at the cost of one abusive controller being able to slow
// relay handshakes for the others. Direct connections are unaffected.
export const RELAY_SOURCE = 'relay';
export const PAIR_BY_CODE_MIN_VERSION = '1.0.190';
export const THREAD_SIDEBAR_STATE_KEYS = ['settledAt', 'snoozedAt', 'pinnedAt'];

const remoteStateFileName = 'orion-remote-control.json';
const getRemoteStateFilePath = () => path.join(app.getPath('userData'), remoteStateFileName);

export const transferSessionKey = (machineId) => `${machineId}\u0000transfer`;

/**
 * Shared mutable engine state accessed across the host and controller modules.
 * Keeping mutable fields on one state container preserves exact single-module
 * semantics without circular ES module initialization hazards.
 */
export const remoteState = {
  deps: null,
  settings: {
    enabled: false,
    allowIncoming: false,
    port: DEFAULT_REMOTE_PORT,
    connectionMode: 'direct',
  },
  identity: null, // { machineId, machineName }
  hostDevices: [], // controllers allowed to control this machine
  remoteMachines: [], // machines this instance can control
  currentUserId: null, // refreshed from the account session on reconcile

  server: null,
  listening: false,
  listenError: null,
  listeningPort: null,
  pairing: null, // { code, psk, expiresAt, attempts, timer }

  // Relay (internet) mode. All three stay untouched — and every relay code path
  // stays unreached — while connectionMode is 'direct'.
  relayListener: null,
  relayOnline: false,
  relayError: null,
  relayRegisteredFor: null, // userId this machine is registered with

  reconcileQueue: Promise.resolve(),
  accountExpiryTimer: null,
  accountGeneration: 0,
  /** Expiry (ms) of the account session applied last; a change for the same user is a renewal. */
  accountExpiresAt: null,
  workspaceEventTimer: null,
  stateLoaded: false,
  // Terminal process-lifecycle guard. Once Electron begins quitting, no queued
  // settings/account reconciliation may recreate sockets behind the quit
  // barrier.
  shuttingDown: false,
  // Set when pairings cannot be read or persisted at all; surfaced to the
  // renderer instead of pretending the feature works.
  stateError: null,
  // Serializes complete persisted-state operations, not just their writes. A
  // mutation that later rolls back must finish before another mutation can take
  // its snapshot, otherwise an earlier failed save can restore stale credentials
  // over a later successful revoke.
  persistedStateQueue: Promise.resolve(),

  // Host firewall notice (Linux ufw)
  firewallNotice: null, // { tool, port, command } | null
  firewallCheckedPort: null,

  // Deferred user-id migrations queued before init finishes loading state.
  pendingUserIdMigrations: [],

  // Renderer work is authorized by both the current incoming-control lifetime
  // and the exact credential lifetime of the controller that submitted it.
  hostAuthorizationGeneration: 0,

  // Collections
  hostSessions: new Set(), // inbound controller sessions (post-handshake)
  // Every live inbound connection, including ones still handshaking. Revoking a
  // device, signing out, or stopping the listener must reach these too — a
  // connection parked between hello and confirm is not in hostSessions yet.
  inboundConnections: new Set(),
  // Outbound sessions by key: the machine id for the session that carries a
  // machine's threads, transferSessionKey(machineId) for the one that carries
  // its uploads.
  clientSessions: new Map(),
  // Resumable uploads this host holds, by the controller device that sent them
  // (deviceId -> uploadId -> upload): any session of that device may continue
  // or use one.
  deviceUploads: new Map(),
  // Learned local-network routes that just failed: machineId -> when.
  lanFailures: new Map(),
  // Direct TCP routes that just failed: machineId -> when.
  directFailures: new Map(),
  // Active turns initiated by each paired controller: deviceId -> Set<threadId>.
  deviceActiveTurns: new Map(),
  suspendedAt: null,
  // Pairing connections are intentionally separate from reusable client
  // sessions, but must still be lifecycle-owned so disabling Remote Control can
  // abort a handshake or an in-flight account-proof request.
  outboundPairingAttempts: new Set(),
  pendingRendererCommands: new Map(), // commandId -> { resolve, timer }
  hostDeviceAuthorizationGenerations: new Map(), // deviceId -> generation
  handshakeFailures: new Map(), // ip -> { count, resetAt }
  runOutputs: new Map(), // runId -> { messageId, threadId, seq }
  remoteEventListeners: new Set(),

  // Controller-side upload state
  hostUploadTransfers: new Map(), // key -> transfer
  uploadSlots: new Map(), // machineId -> { free, waiters }
  legacyUploadSlots: new Map(), // machineId -> { free, waiters }
  activeUploadCounts: new Map(), // machineId -> uploads running
  transferIdleTimers: new Map(), // machineId -> timer

  // Cross-module lifecycle hooks wired once by `src/main/remote/index.js`.
  hooks: {
    startServer: async () => {},
    stopServer: () => {},
    handleInboundConnection: () => {},
    cancelPendingRendererCommands: () => {},
    discardResumableUploads: () => {},
    removeUnusedUploadFilesSync: () => {},
    closeClientSession: () => {},
    cancelHostUploadTransfers: () => {},
    probeClientSessionsOnResume: () => {},
  },
};

// ---------------------------------------------------------------------------
// Shared wire sanitizers

// Where a thread sits in the sidebar (settled, snoozed, pinned), as paired
// machines send it to each other: each key present is a time it was set, or
// null for cleared; absent keys stay as they are. Null when nothing valid.
export const sanitizeThreadSidebarState = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const state = {};
  for (const key of THREAD_SIDEBAR_STATE_KEYS) {
    if (!(key in value)) continue;
    const time = value[key];
    if (time === null) state[key] = null;
    else if (typeof time === 'string' && time.length <= 64 && Number.isFinite(Date.parse(time))) state[key] = time;
    else return null;
  }
  return Object.keys(state).length > 0 ? state : null;
};

// Anything but a known access mode is dropped rather than failing the
// request, so peers with a newer option set still get their turn started.
export const ACCESS_MODE_RANK = {
  'read-only': 0,
  'workspace-write': 1,
  'full-access': 2,
};

export const sanitizeAccessMode = (value) => {
  if (value === 'auto') return 'workspace-write';
  return value === 'read-only' || value === 'workspace-write' || value === 'full-access'
    ? value
    : undefined;
};

export const sanitizeHopDepth = (value) =>
  Number.isInteger(value) && value >= 0 && value <= 16 ? value : undefined;

export const sanitizeRemoteOriginChain = (value) => {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const cleaned = value
    .slice(0, 16)
    .map((entry) => (typeof entry === 'string' ? entry.trim().slice(0, 128) : ''))
    .filter(Boolean);
  return cleaned.length > 0 ? cleaned : undefined;
};

// Provider-agnostic reasoning effort on the wire. The renderer maps it onto
// the thread field for the turn's model (codex / claude / grok). Unknown
// values are dropped so older hosts and newer controllers stay compatible.
const REASONING_EFFORTS = new Set([
  'default',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'ultra',
  'max',
  'ultracode',
  'ultrathink',
  'persistent',
]);

export const sanitizeReasoningEffort = (value) =>
  typeof value === 'string' && REASONING_EFFORTS.has(value) ? value : undefined;

export const sanitizeCodexServiceTier = (value) =>
  value === 'default' || value === 'priority' ? value : undefined;

export const sanitizeGrokServiceTier = (value) =>
  value === 'default' || value === 'fast' ? value : undefined;

export const sanitizeClaudeContextWindow = (value) =>
  value === '200k' || value === '1m' ? value : undefined;

// ---------------------------------------------------------------------------
// Persistence (device secrets encrypted like the account token: OS keychain in
// packaged builds, plaintext in dev to avoid keychain prompts under the stock
// Electron signature).

const selectedSafeStorageBackend = () => {
  if (!app.isPackaged || typeof safeStorage.getSelectedStorageBackend !== 'function') return null;
  try {
    return safeStorage.getSelectedStorageBackend();
  } catch {
    return null;
  }
};

export const pairingPersistenceUnavailable = () => {
  if (!app.isPackaged) return null;
  if (!safeStorage.isEncryptionAvailable()) {
    return 'This system has no secure storage available, so pairings cannot be saved. Remote control is unavailable.';
  }
  if (selectedSafeStorageBackend() === 'basic_text') {
    return 'This system is using unprotected basic-text credential storage, so pairings cannot be saved. Remote control is unavailable.';
  }
  return null;
};

const canUseSafeStorage = () => app.isPackaged && !pairingPersistenceUnavailable();

export const requirePairingPersistence = () => {
  if (remoteState.stateLoaded && !remoteState.identity) {
    throw new Error(remoteState.stateError ?? 'Remote control pairing state is unavailable.');
  }
  const error = pairingPersistenceUnavailable();
  if (!error) return;
  remoteState.stateError = error;
  publishState();
  throw new Error(error);
};

const encryptSecret = (secretBase64) => {
  if (!canUseSafeStorage()) return { encrypted: false, value: secretBase64 };
  return { encrypted: true, value: safeStorage.encryptString(secretBase64).toString('base64') };
};

const decryptSecret = (stored) => {
  if (!stored || typeof stored !== 'object') return null;
  if (stored.encrypted) {
    if (!app.isPackaged) return null;
    try {
      return safeStorage.decryptString(Buffer.from(String(stored.value || ''), 'base64'));
    } catch {
      return null;
    }
  }
  // Never silently load plaintext secrets in packaged builds without safeStorage.
  if (app.isPackaged && !canUseSafeStorage()) return null;
  return typeof stored.value === 'string' ? stored.value : null;
};

export const loadPersistedState = async () => {
  remoteState.identity = null;
  remoteState.hostDevices = [];
  remoteState.remoteMachines = [];
  remoteState.hostDeviceAuthorizationGenerations.clear();
  let needsInitialSave = false;
  let needsPlaintextMigration = false;
  try {
    const raw = await fs.readFile(getRemoteStateFilePath(), 'utf-8');
    const parsed = JSON.parse(raw);
    // A file that parses but carries no usable machine id is as damaged as one
    // that does not parse: minting a fresh id here would silently orphan this
    // machine from every controller that has it paired.
    if (typeof parsed?.machineId !== 'string' || !parsed.machineId) {
      throw new Error('Pairing file has no machine id.');
    }
    remoteState.identity = {
      machineId: parsed.machineId,
      machineName:
        typeof parsed.machineName === 'string' && parsed.machineName
          ? parsed.machineName
          : os.hostname(),
    };
    for (const entry of Array.isArray(parsed?.hostDevices) ? parsed.hostDevices : []) {
      if (app.isPackaged && entry?.secret && entry.secret.encrypted !== true) {
        const persistenceErr = pairingPersistenceUnavailable();
        if (persistenceErr) throw new Error(persistenceErr);
        needsPlaintextMigration = true;
      }
      const secret = decryptSecret(entry?.secret);
      if (!secret) throw new Error('A controller credential could not be decrypted.');
      if (typeof entry?.id !== 'string' || !entry.id) {
        throw new Error('A persisted controller credential is malformed.');
      }
      remoteState.hostDevices.push({
        id: entry.id,
        name: typeof entry.name === 'string' ? entry.name : 'Unknown device',
        userId: typeof entry.userId === 'string' ? entry.userId : null,
        secret,
        pairedAt: typeof entry.pairedAt === 'string' ? entry.pairedAt : null,
        lastSeenAt: typeof entry.lastSeenAt === 'string' ? entry.lastSeenAt : null,
        minProtocolVersion:
          Number.isInteger(entry?.minProtocolVersion) && entry.minProtocolVersion >= 2 ? entry.minProtocolVersion : 1,
      });
    }
    for (const entry of Array.isArray(parsed?.remoteMachines) ? parsed.remoteMachines : []) {
      if (app.isPackaged && entry?.secret && entry.secret.encrypted !== true) {
        const persistenceErr = pairingPersistenceUnavailable();
        if (persistenceErr) throw new Error(persistenceErr);
        needsPlaintextMigration = true;
      }
      const secret = decryptSecret(entry?.secret);
      // A machine paired over the relay has no address of its own — the
      // machine id IS the route. Entries written before relay support always
      // carry host+port and load exactly as before.
      const host = typeof entry?.host === 'string' && entry.host ? entry.host : null;
      const port = Number.isInteger(entry?.port) ? entry.port : null;
      const relay = entry?.relay === true;
      if (!secret) throw new Error('A remote-machine credential could not be decrypted.');
      if (typeof entry?.id !== 'string' || !entry.id || (!relay && (!host || port === null))) {
        throw new Error('A persisted remote-machine credential is malformed.');
      }
      remoteState.remoteMachines.push({
        id: entry.id,
        name: typeof entry.name === 'string' ? entry.name : (host ?? entry.id),
        host,
        port,
        relay,
        // Where the host said it listens on its local network (sanitized
        // again: the file is ours, but its contents decide where we dial).
        lan: sanitizeLanRoute(entry?.lan),
        userId: typeof entry.userId === 'string' ? entry.userId : null,
        secret,
        pairedAt: typeof entry.pairedAt === 'string' ? entry.pairedAt : null,
        minProtocolVersion:
          Number.isInteger(entry?.minProtocolVersion) && entry.minProtocolVersion >= 2 ? entry.minProtocolVersion : 1,
      });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      // A corrupt or unreadable file must not silently mint a new identity and
      // overwrite it: that would drop every pairing AND change the machine id
      // every paired controller knows us by. Refuse to run instead.
      console.error('remote-control: load error', error);
      remoteState.identity = null;
      remoteState.hostDevices = [];
      remoteState.remoteMachines = [];
      remoteState.hostDeviceAuthorizationGenerations.clear();
      remoteState.stateError =
        pairingPersistenceUnavailable() ??
        'Could not read the remote control pairing file. Remote control is unavailable.';
      remoteState.stateLoaded = true;
      return;
    }
  }
  if (!remoteState.identity) {
    remoteState.identity = { machineId: crypto.randomUUID(), machineName: os.hostname() };
    needsInitialSave = true;
  }
  const persistenceError = pairingPersistenceUnavailable();
  if (persistenceError) {
    remoteState.hostDevices = [];
    remoteState.remoteMachines = [];
    remoteState.stateError = persistenceError;
    remoteState.stateLoaded = true;
    return;
  }
  // A newly minted identity or migrated plaintext secret must be durable
  // before the engine is exposed. A write failure disables remote control
  // without preventing Orion itself from finishing startup.
  if (needsInitialSave || needsPlaintextMigration) {
    try {
      await savePersistedState();
    } catch {
      remoteState.identity = null;
      remoteState.hostDevices = [];
      remoteState.remoteMachines = [];
      remoteState.stateLoaded = true;
      return;
    }
  }
  remoteState.stateLoaded = true;
};

const writePersistedState = async () => {
  // No identity means the pairing file could not be loaded; writing now would
  // overwrite it with a half-built state.
  if (!remoteState.identity) throw new Error(remoteState.stateError ?? 'Remote control pairing state is unavailable.');
  // Packaged builds never persist device secrets without OS-backed
  // encryption. Nothing would survive a restart, so say so rather than let
  // pairings appear to succeed and silently vanish.
  requirePairingPersistence();
  const filePath = getRemoteStateFilePath();
  const tempPath = `${filePath}.${process.pid}.tmp`;
  const payload = {
    version: 1,
    machineId: remoteState.identity.machineId,
    machineName: remoteState.identity.machineName,
    hostDevices: remoteState.hostDevices.map((device) => ({
      id: device.id,
      name: device.name,
      userId: device.userId,
      secret: encryptSecret(device.secret),
      pairedAt: device.pairedAt,
      lastSeenAt: device.lastSeenAt,
      ...(device.minProtocolVersion >= 2 ? { minProtocolVersion: device.minProtocolVersion } : {}),
    })),
    remoteMachines: remoteState.remoteMachines.map((machine) => ({
      id: machine.id,
      name: machine.name,
      host: machine.host,
      port: machine.port,
      relay: machine.relay === true,
      ...(machine.lan ? { lan: machine.lan } : {}),
      userId: machine.userId,
      secret: encryptSecret(machine.secret),
      pairedAt: machine.pairedAt,
      ...(machine.minProtocolVersion >= 2 ? { minProtocolVersion: machine.minProtocolVersion } : {}),
    })),
  };
  // Written through a temp file: a torn write here would cost every pairing on
  // this machine. Mode 0600 — device secrets each grant full control of this
  // Orion instance. Callers serialize this together with the state mutation.
  try {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const handle = await fs.open(tempPath, 'w', 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf-8' });
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tempPath, filePath);
    // A transient EIO must not pin an error banner for the rest of the
    // process; a recovered write clears it.
    if (remoteState.stateError) {
      remoteState.stateError = null;
      publishState();
    }
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    console.error('remote-control: save error', error);
    remoteState.stateError = 'Could not save remote control pairings.';
    publishState();
    throw new Error(remoteState.stateError, { cause: error });
  }
};

const queuePersistedStateOperation = (operation) => {
  const queued = remoteState.persistedStateQueue.catch(() => {}).then(operation);
  remoteState.persistedStateQueue = queued;
  return queued;
};

export const savePersistedState = () => queuePersistedStateOperation(() => writePersistedState());

/**
 * Run a credential mutation and its durable write as one serialized unit.
 * `canStart` and `canCommit` are checked on opposite sides of the write so an
 * async owner (for example a pairing channel) cannot disappear while the new
 * credential is becoming durable. `afterPersist` must remain synchronous: it
 * is the no-yield handoff between the final ownership check and success.
 */
export const mutatePersistedState = ({ mutate, canStart, canCommit, afterPersist } = {}) =>
  queuePersistedStateOperation(async () => {
    if (canStart && !canStart()) return { committed: false, value: null };
    const previousDevices = remoteState.hostDevices;
    const previousMachines = remoteState.remoteMachines;
    const mutation = mutate();
    if (mutation?.changed === false) {
      return { committed: false, value: mutation?.value ?? null };
    }
    let persisted = false;
    try {
      await writePersistedState();
      persisted = true;
      if (canCommit && !canCommit()) {
        remoteState.hostDevices = previousDevices;
        remoteState.remoteMachines = previousMachines;
        await writePersistedState();
        return { committed: false, value: mutation?.value ?? null };
      }
      afterPersist?.(mutation?.value ?? null);
      return { committed: true, value: mutation?.value ?? null };
    } catch (error) {
      remoteState.hostDevices = previousDevices;
      remoteState.remoteMachines = previousMachines;
      // If the first write succeeded but the synchronous handoff failed, make
      // the rollback durable before releasing the operation to later callers.
      if (persisted) {
        try {
          await writePersistedState();
        } catch {}
      }
      publishState();
      throw error;
    }
  });

// ---------------------------------------------------------------------------
// State for the renderer

export const localAddresses = () => {
  const addresses = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address);
    }
  }
  return addresses;
};

// Private (RFC 1918) and carrier-grade NAT (Tailscale and similar VPNs)
// IPv4 addresses: the only kind a host announces for its local route, and the
// only kind a controller dials from one.
const isPrivateIPv4 = (value) => {
  if (!net.isIPv4(value)) return false;
  const [a, b] = value.split('.').map(Number);
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
};

// Tests run both machines on one: they may announce loopback.
const isLanAddress = (value) =>
  isPrivateIPv4(value) ||
  (remoteState.deps?.allowLoopbackLan === true && net.isIPv4(value) && value.startsWith('127.'));

// Container and VM bridges: addresses that exist on many machines at once
// (docker0 is 172.17.0.1 everywhere), so dialing one could reach the wrong
// machine — or this one.
const VIRTUAL_INTERFACE_PATTERN = /^(docker|br-|veth|virbr|vmnet|vboxnet|lxc|lxd|cni|flannel|podman|bridge\d)/i;

/** Where this host can be reached on its own networks, for `welcome`. */
export const lanAddresses = () => {
  if (typeof remoteState.deps?.lanAddresses === 'function') {
    return (remoteState.deps.lanAddresses() ?? []).filter(isLanAddress).slice(0, MAX_LAN_ADDRESSES);
  }
  const addresses = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL_INTERFACE_PATTERN.test(name)) continue;
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && isPrivateIPv4(entry.address)) addresses.push(entry.address);
    }
  }
  return [...new Set(addresses)].slice(0, MAX_LAN_ADDRESSES);
};

export const sanitizeLanRoute = (value) => {
  if (!value || typeof value !== 'object') return null;
  const port = Number(value.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  const addresses = [
    ...new Set((Array.isArray(value.addresses) ? value.addresses : []).map(String).filter(isLanAddress)),
  ].slice(0, MAX_LAN_ADDRESSES);
  return addresses.length > 0 ? { addresses, port } : null;
};

// ---------------------------------------------------------------------------
// Host firewall (Linux, ufw): a host whose firewall drops its port is only
// reachable through the relay, which is far slower for large files. Settings
// says so and gives the command that opens it. Read from ufw's own rule files
// (world-readable on the distributions that ship it); anything unreadable or
// unusual reports nothing rather than a guess.

const portInUfwSpec = (spec, port) => {
  if (spec === 'any') return true;
  return spec.split(',').some((part) => {
    const [from, to] = part.split(':').map(Number);
    if (!Number.isInteger(from)) return false;
    return Number.isInteger(to) ? port >= from && port <= to : port === from;
  });
};

export const ufwBlocksPort = ({ conf, rules, defaults }, port) => {
  if (!/^\s*ENABLED\s*=\s*yes\s*$/im.test(String(conf ?? ''))) return false;
  const policy = /^\s*DEFAULT_INPUT_POLICY\s*=\s*"?(\w+)"?/im.exec(String(defaults ?? ''))?.[1]?.toUpperCase();
  if (policy === 'ACCEPT') return false;
  // `### tuple ### allow tcp 47615 0.0.0.0/0 any 192.168.1.0/24 in`:
  // action, protocol, destination port, destination, source port, source, direction.
  for (const line of String(rules ?? '').split('\n')) {
    const match = /^###\s+tuple\s+###\s+(\S+)\s+(\S+)\s+(\S+)\s+\S+\s+\S+\s+\S+(?:\s+(\S+))?/.exec(line.trim());
    if (!match) continue;
    const [, action, protocol, destinationPort, direction = 'in'] = match;
    if (!action.startsWith('allow') || direction !== 'in') continue;
    if (protocol !== 'tcp' && protocol !== 'any') continue;
    if (portInUfwSpec(destinationPort, port)) return false;
  }
  return true;
};

export const checkHostFirewall = async (port) => {
  if ((remoteState.deps?.platform ?? process.platform) !== 'linux') return;
  remoteState.firewallCheckedPort = port;
  const read = (file) =>
    (typeof remoteState.deps?.readFirewallFile === 'function'
      ? remoteState.deps.readFirewallFile(file)
      : fs.readFile(file, 'utf8')
    ).catch(() => null);
  try {
    const [conf, rules, defaults] = await Promise.all([
      read('/etc/ufw/ufw.conf'),
      read('/etc/ufw/user.rules'),
      read('/etc/default/ufw'),
    ]);
    if (remoteState.firewallCheckedPort !== port) return;
    const blocked = conf !== null && rules !== null && ufwBlocksPort({ conf, rules, defaults }, port);
    const next = blocked ? { tool: 'ufw', port, command: `sudo ufw allow ${port}/tcp` } : null;
    if (JSON.stringify(next) !== JSON.stringify(remoteState.firewallNotice)) {
      remoteState.firewallNotice = next;
      publishState();
    }
  } catch {}
};

export const readLocalAntigravityHealth = ({ triggerRefresh = false } = {}) => {
  if (remoteState.shuttingDown || typeof remoteState.deps?.getAntigravityHealth !== 'function') return null;
  try {
    return sanitizeRemoteAntigravityHealth(remoteState.deps.getAntigravityHealth({ triggerRefresh }));
  } catch {
    return null;
  }
};

const clientStatus = (machineId) => {
  const session = remoteState.clientSessions.get(machineId);
  if (!session) return { status: 'offline', error: null, protocolVersion: null, pqSuite: null };
  if (session.ready) {
    return {
      status: 'connected',
      route: session.route,
      error: null,
      protocolVersion: session.protocolVersion ?? null,
      pqSuite: session.pqSuite ?? null,
      features: session.hostFeatures ? [...session.hostFeatures] : [],
      ...(session.antigravityHealth ? { antigravity: session.antigravityHealth } : {}),
    };
  }
  if (session.connecting) return { status: 'connecting', error: null, protocolVersion: null, pqSuite: null };
  return {
    status: session.lastError ? 'error' : 'offline',
    error: session.lastError,
    // 'signed_out' | 'offline' when Durango's registry explains the failure.
    reason: session.lastError ? session.lastErrorReason ?? null : null,
    protocolVersion: null,
    pqSuite: null,
  };
};

export const getRemoteControlState = () => {
  if (!remoteState.stateLoaded || !remoteState.identity || pairingPersistenceUnavailable()) {
    // `authenticated` and `starting` let the settings panel tell "sign in
    // first" apart from "still starting" and "cannot run here"; without them
    // an engine that failed to start read as a signed-out account.
    return {
      available: false,
      starting: !remoteState.stateLoaded,
      authenticated: Boolean(remoteState.currentUserId),
      error:
        remoteState.stateError ??
        pairingPersistenceUnavailable() ??
        (remoteState.stateLoaded ? 'Remote control could not start on this machine.' : null),
    };
  }
  const activeHostSessionsByDevice = new Map();
  for (const session of remoteState.hostSessions) {
    if (!session.ready || !session.deviceId) continue;
    const prev = activeHostSessionsByDevice.get(session.deviceId);
    if (!prev || (session.protocolVersion ?? 0) > (prev.protocolVersion ?? 0)) {
      activeHostSessionsByDevice.set(session.deviceId, session);
    }
  }
  const localAntigravity = readLocalAntigravityHealth({
    triggerRefresh: Boolean(remoteState.settings.enabled && remoteState.currentUserId),
  });
  return {
    available: true,
    error: remoteState.stateError,
    machineId: remoteState.identity.machineId,
    machineName: remoteState.identity.machineName,
    authenticated: Boolean(remoteState.currentUserId),
    connectionMode: remoteState.settings.connectionMode,
    ...(localAntigravity ? { antigravity: localAntigravity } : {}),
    host: {
      enabled: Boolean(remoteState.settings.enabled && remoteState.settings.allowIncoming),
      listening: remoteState.listening,
      port: remoteState.listeningPort ?? remoteState.settings.port,
      addresses: remoteState.listening ? localAddresses() : [],
      error: remoteState.listenError,
      firewall: remoteState.listening ? remoteState.firewallNotice : null,
      relay: {
        enabled: Boolean(remoteState.relayListener),
        online: remoteState.relayOnline,
        error: remoteState.relayError,
      },
      pairing:
        remoteState.pairing && remoteState.pairing.expiresAt > Date.now()
          ? { code: remoteState.pairing.code, expiresAt: new Date(remoteState.pairing.expiresAt).toISOString() }
          : null,
      devices: remoteState.hostDevices.map((device) => {
        const activeSession = activeHostSessionsByDevice.get(device.id) ?? null;
        return {
          id: device.id,
          name: device.name,
          pairedAt: device.pairedAt,
          lastSeenAt: device.lastSeenAt,
          connected: Boolean(activeSession),
          protocolVersion: activeSession?.protocolVersion ?? null,
          pqSuite: activeSession?.pqSuite ?? null,
        };
      }),
    },
    machines: remoteState.remoteMachines.map((machine) => ({
      id: machine.id,
      name: machine.name,
      host: machine.host,
      port: machine.port,
      relay: machine.relay === true,
      pairedAt: machine.pairedAt,
      ...clientStatus(machine.id),
    })),
  };
};

export const publishState = () => {
  remoteState.deps?.broadcast?.('remote:state', getRemoteControlState());
};

/**
 * Is this machine currently offering itself for control at all? Used as the
 * confirm-stage liveness check, so a connection parked mid-handshake cannot
 * outlive the listener being switched off — over either transport.
 */
export const hostAcceptingConnections = () => remoteState.listening || Boolean(remoteState.relayListener);

/**
 * Whether this machine can drive another one now: remote control is on and
 * at least one machine is paired (whether or not it is online).
 */
export const canControlRemoteMachines = () =>
  Boolean(
    remoteState.stateLoaded &&
      remoteState.identity &&
      remoteState.settings.enabled &&
      remoteState.currentUserId &&
      remoteState.remoteMachines.length > 0
  );

// ---------------------------------------------------------------------------
// Reconcile: settings + account decide what runs.

const clearAccountExpiryTimer = () => {
  if (remoteState.accountExpiryTimer) clearTimeout(remoteState.accountExpiryTimer);
  remoteState.accountExpiryTimer = null;
};

const scheduleAccountExpiry = (expiresAt) => {
  clearAccountExpiryTimer();
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() || remoteState.shuttingDown) return;
  // Node clamps larger delays to 1 ms. Wake at the largest supported delay
  // and reconcile again for sessions whose expiry is more than ~25 days out.
  const delay = Math.min(expiresAt - Date.now() + 1, 2_147_483_647);
  remoteState.accountExpiryTimer = setTimeout(() => {
    remoteState.accountExpiryTimer = null;
    void reconcile();
  }, delay);
  remoteState.accountExpiryTimer.unref?.();
};

export const refreshAccount = async () => {
  const generation = remoteState.accountGeneration;
  let session = null;
  try {
    session = await remoteState.deps.readSession();
  } catch {
    session = null;
  }
  // A synchronous account transition supersedes every read that was already
  // in flight. In particular, a stale pre-sign-out read may never restore the
  // old user after notifyRemoteControlAccountChanged(null) tore it down.
  if (generation !== remoteState.accountGeneration) return null;
  applyAccountSession(session);
  return remoteState.currentUserId ? session : null;
};

const applyAccountSession = (session) => {
  const previousUserId = remoteState.currentUserId;
  const hasExpiry = session?.expiresAt !== null && session?.expiresAt !== undefined;
  const expiresAt = hasExpiry ? Date.parse(session.expiresAt) : null;
  const validExpiry = !hasExpiry || (Number.isFinite(expiresAt) && expiresAt > Date.now());
  remoteState.currentUserId = session?.token && validExpiry ? session?.user?.id ?? null : null;
  const previousExpiresAt = remoteState.accountExpiresAt;
  remoteState.accountExpiresAt = remoteState.currentUserId ? expiresAt : null;
  if (remoteState.currentUserId && expiresAt !== null) scheduleAccountExpiry(expiresAt);
  else clearAccountExpiryTimer();
  if (remoteState.currentUserId !== previousUserId) {
    teardownForAccountChange();
    remoteState.hooks.fleet?.changed();
  } else if (remoteState.currentUserId && expiresAt !== previousExpiresAt) {
    // Renewed session: register again so Durango records the new expiry and
    // keeps telling controllers this machine is signed in, not signed out.
    remoteState.relayRegisteredFor = null;
    if (remoteState.relayListener) void ensureRelayRegistration().catch(() => {});
  }
};

// ---------------------------------------------------------------------------
// Relay (internet mode). Every function below is only ever reached while
// settings.connectionMode === 'relay'; in 'direct' mode the engine issues no
// request of any kind to the relay or to the relay APIs.

/** True when this build was given the deps needed to talk to Orion Cloud. */
export const relaySupported = () => typeof remoteState.deps?.mintRelayTicket === 'function';

export const relayEnabled = () => remoteState.settings.connectionMode === 'relay' && relaySupported();

/**
 * Registration announces "this machine belongs to my account and can be
 * reached at the relay". It is not pairing and confers no control: a
 * controller still needs the paired device secret to get past the handshake.
 */
const ensureRelayRegistration = async (signal) => {
  if (!remoteState.currentUserId) throw new Error('Sign in to your Durango account first.');
  if (remoteState.relayRegisteredFor === remoteState.currentUserId) return;
  const registrationUserId = remoteState.currentUserId;
  const registrationGeneration = remoteState.accountGeneration;
  if (typeof remoteState.deps?.registerRelayDevice === 'function') {
    await remoteState.deps.registerRelayDevice({
      machineId: remoteState.identity.machineId,
      name: remoteState.identity.machineName,
      platform: process.platform,
      appVersion: remoteState.deps.getAppVersion?.() ?? null,
      signal,
    });
  }
  if (signal?.aborted) throw new Error('The relay registration request was cancelled.');
  if (
    registrationGeneration !== remoteState.accountGeneration ||
    registrationUserId !== remoteState.currentUserId
  ) {
    throw new Error('The Durango account changed during relay registration.');
  }
  remoteState.relayRegisteredFor = registrationUserId;
};

/**
 * Remove this machine from the account's machine list at Orion Cloud. This is
 * the explicit revoke: merely turning internet mode off keeps the machine
 * registered (it just shows offline), so a controller's list stays stable.
 * Stops the relay listener first so a ticket-mint reconnect cannot re-register
 * the row in the same breath.
 */
export const deregisterRelayMachine = async () => {
  if (!remoteState.identity) {
    return { ok: false, error: remoteState.stateError ?? 'Remote control is unavailable on this machine.' };
  }
  if (!remoteState.currentUserId) return { ok: false, error: 'Sign in to your Durango account first.' };
  if (typeof remoteState.deps?.deregisterRelayDevice !== 'function') {
    return { ok: false, error: 'This build cannot manage Durango Cloud registrations.' };
  }
  // Leave relay mode in the engine's own settings copy as well: the renderer
  // sends its matching configure({connectionMode:'direct'}) asynchronously,
  // and a reconcile triggered in between (account refresh, expiry timer)
  // must not restart the listener and re-register the row we are deleting.
  remoteState.settings = { ...remoteState.settings, connectionMode: 'direct' };
  stopRelayListener();
  closeRelaySessions('This machine was removed from Durango Cloud.');
  remoteState.relayRegisteredFor = null;
  try {
    await remoteState.deps.deregisterRelayDevice({ machineId: remoteState.identity.machineId });
  } catch (error) {
    publishState();
    return { ok: false, error: error?.message ?? String(error) };
  }
  publishState();
  return { ok: true };
};

/**
 * Mint a short-lived, single-socket relay ticket. Tickets are the ONLY
 * credential that ever reaches the relay — never the desktop account bearer
 * token, and never anything a peer sends us.
 */
const mintHostRelayTicket = async (signal) => {
  await ensureRelayRegistration(signal);
  if (signal?.aborted) throw new Error('The relay ticket request was cancelled.');
  return remoteState.deps.mintRelayTicket({ role: 'host', machineId: remoteState.identity.machineId, signal });
};

const startRelayListener = () => {
  if (remoteState.relayListener || remoteState.shuttingDown) return;
  remoteState.relayError = null;
  remoteState.relayOnline = false;
  remoteState.relayListener = createRelayListener({
    getTicket: (_role, { signal } = {}) => mintHostRelayTicket(signal),
    // Identical entry point to an accepted TCP socket — same caps, same
    // pre-auth frame budget, same rate limiting, same confirm-stage recheck.
    onStream: (transport) => remoteState.hooks.handleInboundConnection(transport, { ip: RELAY_SOURCE }),
    onStatus: ({ online, error }) => {
      remoteState.relayOnline = online;
      remoteState.relayError = error ?? null;
      publishState();
    },
    ...(Number.isFinite(remoteState.deps?.relayReconnectBaseMs)
      ? { reconnectBaseMs: remoteState.deps.relayReconnectBaseMs }
      : {}),
    ...(Number.isFinite(remoteState.deps?.relayReconnectMaxMs)
      ? { reconnectMaxMs: remoteState.deps.relayReconnectMaxMs }
      : {}),
  });
  remoteState.relayListener.start();
};

const stopRelayListener = () => {
  const active = remoteState.relayListener;
  remoteState.relayListener = null;
  remoteState.relayOnline = false;
  remoteState.relayError = null;
  // Forget the cached registration so the next start re-POSTs it. The upsert
  // is idempotent and revives a soft-deleted row — without this, a machine
  // removed at Orion Cloud (or whose name/version changed) stays wrong until
  // the app restarts or the account changes.
  remoteState.relayRegisteredFor = null;
  active?.stop();
};

export const cancelOutboundPairingAttempts = (reason, { relayOnly = false } = {}) => {
  for (const attempt of remoteState.outboundPairingAttempts) {
    if (relayOnly && attempt.route !== 'relay') continue;
    attempt.cancelledReason = reason;
    attempt.abortController?.abort(new Error(reason));
    attempt.channel?.destroy(new Error(reason));
  }
};

const closeRelaySessions = (reason) => {
  for (const session of [...remoteState.inboundConnections]) {
    if (session.transportKind === 'relay') {
      session.abortController?.abort(new Error(reason));
      session.channel.destroy(new Error(reason));
    }
  }
  for (const [machineId, session] of remoteState.clientSessions) {
    if (session.route === 'relay') remoteState.hooks.closeClientSession(machineId, reason);
  }
  cancelOutboundPairingAttempts(reason, { relayOnly: true });
};

const teardownForAccountChange = () => {
  remoteState.relayRegisteredFor = null;
  remoteState.hooks.stopServer();
  remoteState.hooks.discardResumableUploads();
  stopRelayListener();
  cancelOutboundPairingAttempts('The Durango account changed.');
  for (const [machineId] of remoteState.clientSessions) {
    remoteState.hooks.closeClientSession(machineId, 'The Durango account changed.');
  }
  remoteState.hooks.cancelPendingRendererCommands('The Durango account changed.');
};

export const reconcile = () => {
  remoteState.reconcileQueue = remoteState.reconcileQueue
    .catch(() => {})
    .then(async () => {
      if (remoteState.shuttingDown) return;
      // No identity means the pairing file could not be read: refuse to
      // listen or connect rather than operate on half-loaded state.
      if (!remoteState.stateLoaded || !remoteState.identity) return;
      await refreshAccount();
      // refreshAccount can outlive will-quit. Re-check the terminal guard
      // before consulting settings or opening any socket.
      if (remoteState.shuttingDown) {
        remoteState.hooks.stopServer();
        cancelOutboundPairingAttempts('Shutting down.');
        for (const [machineId] of remoteState.clientSessions) {
          remoteState.hooks.closeClientSession(machineId, 'Shutting down.');
        }
        return;
      }
      if (pairingPersistenceUnavailable()) {
        remoteState.stateError = pairingPersistenceUnavailable();
        remoteState.hooks.stopServer();
        stopRelayListener();
        cancelOutboundPairingAttempts('Remote control persistence is unavailable.');
        for (const [machineId] of remoteState.clientSessions) {
          remoteState.hooks.closeClientSession(machineId, 'Remote control persistence is unavailable.');
        }
        publishState();
        return;
      }
      const shouldListen = Boolean(
        remoteState.settings.enabled && remoteState.settings.allowIncoming && remoteState.currentUserId
      );
      if (!shouldListen) {
        remoteState.hooks.stopServer();
      } else if (!remoteState.server || remoteState.listeningPort !== remoteState.settings.port) {
        remoteState.hooks.stopServer();
        await remoteState.hooks.startServer(remoteState.settings.port);
      }
      // The relay is held only while this machine is actually offering itself
      // to be controlled, over the internet, on a live account.
      if (shouldListen && relayEnabled()) {
        if (remoteState.relayListener) {
          // If a post-renewal registration failed transiently while the socket
          // stayed connected, retry it on the next reconcile.
          if (remoteState.relayOnline && remoteState.relayRegisteredFor !== remoteState.currentUserId) {
            void ensureRelayRegistration().catch(() => {});
          }
        } else {
          startRelayListener();
        }
      } else {
        stopRelayListener();
      }
      if (!relayEnabled()) closeRelaySessions('Internet mode is off.');
      if (!remoteState.settings.enabled || !remoteState.currentUserId) {
        cancelOutboundPairingAttempts('Remote control is off.');
        for (const [machineId] of remoteState.clientSessions) {
          remoteState.hooks.closeClientSession(machineId, 'Remote control is off.');
        }
      }
      publishState();
    });
  return remoteState.reconcileQueue;
};

export const initRemoteControl = async (dependencies) => {
  remoteState.deps = dependencies;
  remoteState.shuttingDown = false;
  try {
    await loadPersistedState();
    await applyPendingUserIdMigrations();
    // The renderer may have read a `starting` state already; reconcile only
    // publishes when the engine is usable, so report the loaded state here.
    publishState();
  } catch (error) {
    // Leave a reason on the state instead of an engine that never finished
    // loading, which the settings panel cannot explain.
    console.error('remote-control: start error', error);
    remoteState.identity = null;
    remoteState.stateError = `Remote control could not start: ${error?.message || String(error)}`;
    remoteState.stateLoaded = true;
    publishState();
    throw error;
  }
  await reconcile();
};

export const configureRemoteControl = async (value) => {
  if (remoteState.shuttingDown) return { ok: false, error: 'Remote control is shutting down.' };
  const previousConnectionMode = remoteState.settings.connectionMode;
  const port = Number.isInteger(value?.port) && value.port >= 1024 && value.port <= 65535
    ? value.port
    : DEFAULT_REMOTE_PORT;
  remoteState.settings = {
    enabled: value?.enabled === true,
    fleet: remoteState.hooks.fleet?.preferences(value?.fleet),
    allowIncoming: value?.allowIncoming === true,
    port,
    // Anything but an explicit 'relay' means LAN/VPN only. Defaulting the
    // other way — treating an unknown value as internet — would silently opt a
    // machine into being reachable from outside its network.
    connectionMode: value?.connectionMode === 'relay' ? 'relay' : 'direct',
  };
  remoteState.hooks.fleet?.changed();
  // Settings change synchronously, while account reconciliation has an await.
  // Enforce inbound opt-outs at that boundary so no listener, handshake, or
  // established controller survives until readSession happens to finish.
  if (!remoteState.settings.enabled || !remoteState.settings.allowIncoming) {
    remoteState.hooks.stopServer();
    stopRelayListener();
  }
  if (!remoteState.settings.enabled) {
    cancelOutboundPairingAttempts('Remote control is off.');
    // Outbound sessions can already have a run/stop request waiting on the
    // host renderer. Close them at the synchronous settings boundary so a
    // stalled account refresh cannot leave that command claimable after the
    // user has disabled Remote Control.
    for (const [machineId] of remoteState.clientSessions) {
      remoteState.hooks.closeClientSession(machineId, 'Remote control is off.');
    }
  }
  if (previousConnectionMode === 'relay' && remoteState.settings.connectionMode === 'direct') {
    stopRelayListener();
    closeRelaySessions('Internet mode is off.');
  }
  await reconcile();
  return { ok: true };
};

export const notifyRemoteControlAccountChanged = (session, { reconcile: shouldReconcile = true } = {}) => {
  if (remoteState.shuttingDown) return;
  if (session !== undefined) {
    remoteState.accountGeneration += 1;
    applyAccountSession(session);
    publishState();
  }
  if (!remoteState.deps || !shouldReconcile) return;
  void reconcile();
};

export const handleRemoteControlSystemSuspend = () => {
  remoteState.suspendedAt = Date.now();
};

export const handleRemoteControlSystemResume = () => {
  remoteState.suspendedAt = null;
  if (remoteState.shuttingDown || !remoteState.stateLoaded || !remoteState.identity) return;
  remoteState.lanFailures.clear();
  remoteState.directFailures.clear();
  remoteState.relayListener?.reconnectNow?.();
  remoteState.hooks.probeClientSessionsOnResume?.();
};

export const shutdownRemoteControl = () => {
  remoteState.shuttingDown = true;
  remoteState.hooks.fleet?.changed();
  clearAccountExpiryTimer();
  remoteState.hooks.removeUnusedUploadFilesSync();
  remoteState.hooks.cancelHostUploadTransfers('Shutting down.');
  remoteState.hooks.stopServer();
  stopRelayListener();
  cancelOutboundPairingAttempts('Shutting down.');
  for (const [machineId] of remoteState.clientSessions) {
    remoteState.hooks.closeClientSession(machineId, 'Shutting down.');
  }
  remoteState.hooks.cancelPendingRendererCommands('Remote control is shutting down.');
};

// Durango identity cutover: the account's native Clerk id (`session.user.id`)
// changes while the desktop session (and the app user id behind it) does not.
// Every stored pairing carries the account id it was made under — controllers
// this host accepted and hosts this controller can drive are always the same
// account — so without this, existing pairings would stop matching the
// refreshed account and users would have to re-pair every machine.
const rewritePairingUserIds = (fromUserId, toUserId) => {
  let changed = 0;
  const rewrite = (entry) => {
    if (entry.userId !== fromUserId) return entry;
    changed += 1;
    return { ...entry, userId: toUserId };
  };
  // Copies, not in-place writes: mutatePersistedState rolls back by restoring
  // the previous array references if the durable write fails.
  remoteState.hostDevices = remoteState.hostDevices.map(rewrite);
  remoteState.remoteMachines = remoteState.remoteMachines.map(rewrite);
  return changed;
};

/**
 * Rebind stored pairings from the account's previous user id to its current
 * one. Only call this for the SAME signed-in session whose `user.id` changed
 * (GET /api/desktop-auth/session returned a different id for the same token);
 * a different account signing in must never inherit pairings. Safe to call
 * before init: the rewrite is applied right after the pairing file loads.
 */
export const migrateRemoteControlUserId = async ({ fromUserId, toUserId } = {}) => {
  if (typeof fromUserId !== 'string' || typeof toUserId !== 'string') return { migrated: 0 };
  if (!fromUserId || !toUserId || fromUserId === toUserId) return { migrated: 0 };
  if (!remoteState.stateLoaded) {
    remoteState.pendingUserIdMigrations.push({ fromUserId, toUserId });
    return { migrated: 0, deferred: true };
  }
  if (!remoteState.identity) return { migrated: 0 };
  try {
    const result = await mutatePersistedState({
      mutate: () => {
        const changed = rewritePairingUserIds(fromUserId, toUserId);
        return { changed: changed > 0, value: changed };
      },
      afterPersist: () => publishState(),
    });
    return { migrated: result.committed ? result.value : 0 };
  } catch (error) {
    return { migrated: 0, error: error?.message ?? String(error) };
  }
};

const applyPendingUserIdMigrations = async () => {
  const migrations = remoteState.pendingUserIdMigrations;
  remoteState.pendingUserIdMigrations = [];
  for (const migration of migrations) {
    await migrateRemoteControlUserId(migration);
  }
};

/** Drain credential mutations before Electron is allowed to terminate. */
export const waitForRemoteControlPersistence = () =>
  Promise.all([remoteState.persistedStateQueue, remoteState.hooks.fleet?.settle()]).then(
    () => undefined,
    () => undefined
  );
