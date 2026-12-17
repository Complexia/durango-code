import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import { isRasterImageFilePath } from '../../app/codeFiles.ts';
import { mediaPreviewExtensions, sanitizeAttachmentName } from '../media.js';
import { sleep } from '../lib/async.js';
import {
  ATTACHMENT_CHUNK_BYTES,
  LEGACY_MAX_REMOTE_ATTACHMENT_BYTES,
  MAX_MIRRORED_ATTACHMENT_BYTES,
  MAX_OPEN_UPLOADS,
  MAX_REMOTE_LINKED_TEXT_BYTES,
  REQUEST_TIMEOUT_MS,
  TRANSFER_SESSION_IDLE_MS,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_CHUNK_TIMEOUT_MS,
  UPLOAD_RESUME_ATTEMPTS,
  UPLOAD_WINDOW_CHUNKS,
  remoteState,
  transferSessionKey,
} from './state.js';
import { writeFully } from './host-uploads.js';

// --- Uploads (controller side) ------------------------------------------------
//
// One transfer per machine and file (as the file is now: path, size, mtime).
// The prompt box starts it as soon as a file is attached to a thread on
// another machine (prepareRemoteAttachmentUpload), so a large file is often
// there by the time the turn is sent; the command that sends the file waits
// for the same transfer (uploadAttachmentToHost). Hosts with resumable uploads
// (`uploads2`) get chunks several at a time over a session of their own, and a
// dropped connection resumes where the host's copy stops; older hosts get the
// original one-chunk-at-a-time upload on the thread's session, up to the size
// they accept. Progress goes to the renderer as `remote:uploadProgress`.

const UPLOAD_PROGRESS_INTERVAL_MS = 250;
const REMOTE_MEDIA_CACHE_TTL_MS = 15_000;
const MAX_REMOTE_MEDIA_CACHE_ENTRIES = 512;

const remoteMediaCache = new Map();
const remoteMediaInFlight = new Map();

const clearRemoteMediaCache = (machineId = null) => {
  if (!machineId) {
    remoteMediaCache.clear();
    return;
  }
  for (const [key, entry] of remoteMediaCache.entries()) {
    if (entry.machineId === machineId) remoteMediaCache.delete(key);
  }
};

const rememberRemoteMedia = (key, machineId, localPath) => {
  remoteMediaCache.delete(key);
  remoteMediaCache.set(key, { machineId, localPath, fetchedAt: Date.now() });
  while (remoteMediaCache.size > MAX_REMOTE_MEDIA_CACHE_ENTRIES) {
    const oldestKey = remoteMediaCache.keys().next().value;
    if (oldestKey === undefined) break;
    remoteMediaCache.delete(oldestKey);
  }
};

/** A refusal from the host (or a problem with the file): retrying won't help. */
class UploadRefusal extends Error {}
/** A prompt-box upload to a host without resumable uploads: sent with the turn instead. */
class DeferredUpload extends Error {}

const TRANSIENT_UPLOAD_ERROR =
  /Disconnected|did not respond in time|Could not reach|closed the connection|timed out|was lost on the host|not reading data/i;

const hostUploadKey = (machineId, localPath, size, mtimeMs) =>
  [machineId, localPath, size, mtimeMs].join('\u0000');

const machineDisplayName = (machineId) =>
  remoteState.remoteMachines.find((machine) => machine.id === machineId)?.name ?? 'That machine';

const clientErrorResult = (error) => ({ ok: false, error: error?.message ?? String(error) });

const publishUploadProgress = (transfer, force = false) => {
  const now = Date.now();
  if (!force && now - transfer.publishedAt < UPLOAD_PROGRESS_INTERVAL_MS) {
    // Throttled, not dropped: the latest value goes out at the end of the window.
    if (!transfer.publishTimer) {
      transfer.publishTimer = setTimeout(() => {
        transfer.publishTimer = null;
        if (transfer.state === 'uploading') publishUploadProgress(transfer, true);
      }, UPLOAD_PROGRESS_INTERVAL_MS - (now - transfer.publishedAt));
      transfer.publishTimer.unref?.();
    }
    return;
  }
  clearTimeout(transfer.publishTimer);
  transfer.publishTimer = null;
  transfer.publishedAt = now;
  remoteState.deps?.broadcast?.('remote:uploadProgress', {
    machineId: transfer.machineId,
    machineName: machineDisplayName(transfer.machineId),
    path: transfer.localPath,
    size: transfer.size,
    sent: transfer.sent,
    state: transfer.state,
    route: transfer.route ?? null,
    ...(transfer.error ? { error: transfer.error } : {}),
  });
};

// Chunks in flight per machine, shared by every upload to it: the transports
// close a connection whose unsent data passes MAX_PENDING_WRITE_BYTES.
const MAX_UPLOAD_SLOT_MACHINES = 128;

const pruneIdleSlotMap = (map, capacity) => {
  if (map.size <= MAX_UPLOAD_SLOT_MACHINES) return;
  for (const [id, entry] of map) {
    if (entry.waiters.length === 0 && entry.free >= capacity) {
      map.delete(id);
      if (map.size <= MAX_UPLOAD_SLOT_MACHINES) break;
    }
  }
};

const acquireFrom = (slots, signal, onIdle) => {
  if (signal?.aborted) {
    onIdle?.();
    return Promise.reject(signal.reason ?? new Error('The upload was cancelled.'));
  }
  if (slots.free > 0) {
    slots.free -= 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = {
      resolve: () => {
        signal?.removeEventListener?.('abort', onAbort);
        resolve();
      },
    };
    const onAbort = () => {
      const index = slots.waiters.indexOf(waiter);
      if (index === -1) return;
      slots.waiters.splice(index, 1);
      onIdle?.();
      reject(signal.reason ?? new Error('The upload was cancelled.'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    slots.waiters.push(waiter);
  });
};

const releaseTo = (slots, capacity) => {
  if (!slots) return;
  const next = slots.waiters.shift();
  if (next) next.resolve();
  else slots.free = Math.min(capacity, slots.free + 1);
};

const acquireUploadSlot = (machineId, signal) => {
  let slots = remoteState.uploadSlots.get(machineId);
  if (!slots) {
    slots = { free: UPLOAD_WINDOW_CHUNKS, waiters: [] };
    remoteState.uploadSlots.set(machineId, slots);
    pruneIdleSlotMap(remoteState.uploadSlots, UPLOAD_WINDOW_CHUNKS);
  }
  return acquireFrom(slots, signal, () => {
    if (
      slots.waiters.length === 0 &&
      slots.free >= UPLOAD_WINDOW_CHUNKS &&
      remoteState.uploadSlots.get(machineId) === slots
    ) {
      remoteState.uploadSlots.delete(machineId);
    }
  });
};

const releaseUploadSlot = (machineId) => {
  const slots = remoteState.uploadSlots.get(machineId);
  releaseTo(slots, UPLOAD_WINDOW_CHUNKS);
  if (slots && slots.waiters.length === 0 && slots.free >= UPLOAD_WINDOW_CHUNKS) {
    remoteState.uploadSlots.delete(machineId);
  }
};

// Uploads to hosts without resumable uploads use 3 MiB chunks (4 MiB of
// base64) on the thread's own session: at most two of those in flight per
// machine, whatever the number of files.
const LEGACY_UPLOAD_WINDOW_CHUNKS = 2;

const acquireLegacyUploadSlot = (machineId, signal) => {
  let slots = remoteState.legacyUploadSlots.get(machineId);
  if (!slots) {
    slots = { free: LEGACY_UPLOAD_WINDOW_CHUNKS, waiters: [] };
    remoteState.legacyUploadSlots.set(machineId, slots);
    pruneIdleSlotMap(remoteState.legacyUploadSlots, LEGACY_UPLOAD_WINDOW_CHUNKS);
  }
  return acquireFrom(slots, signal, () => {
    if (
      slots.waiters.length === 0 &&
      slots.free >= LEGACY_UPLOAD_WINDOW_CHUNKS &&
      remoteState.legacyUploadSlots.get(machineId) === slots
    ) {
      remoteState.legacyUploadSlots.delete(machineId);
    }
  });
};

const releaseLegacyUploadSlot = (machineId) => {
  const slots = remoteState.legacyUploadSlots.get(machineId);
  releaseTo(slots, LEGACY_UPLOAD_WINDOW_CHUNKS);
  if (slots && slots.waiters.length === 0 && slots.free >= LEGACY_UPLOAD_WINDOW_CHUNKS) {
    remoteState.legacyUploadSlots.delete(machineId);
  }
};

// The transfer session closes once no upload to the machine has needed it for
// a while.
const noteUploadActivity = (machineId, delta) => {
  const count = (remoteState.activeUploadCounts.get(machineId) ?? 0) + delta;
  clearTimeout(remoteState.transferIdleTimers.get(machineId));
  remoteState.transferIdleTimers.delete(machineId);
  if (count > 0) {
    remoteState.activeUploadCounts.set(machineId, count);
    return;
  }
  remoteState.activeUploadCounts.delete(machineId);
  const idleMs = Number.isFinite(remoteState.deps?.transferSessionIdleMs)
    ? remoteState.deps.transferSessionIdleMs
    : TRANSFER_SESSION_IDLE_MS;
  const timer = setTimeout(() => {
    remoteState.transferIdleTimers.delete(machineId);
    if (!remoteState.activeUploadCounts.get(machineId)) {
      remoteState.hooks.closeClientSession(transferSessionKey(machineId), null);
    }
  }, idleMs);
  timer.unref?.();
  remoteState.transferIdleTimers.set(machineId, timer);
};

/** Read one chunk of the file being sent; a file that shrank under us is refused. */
const readUploadChunk = async (transfer, handle, offset, length) => {
  const buffer = Buffer.alloc(length);
  if (length === 0) return buffer;
  const { bytesRead } = await handle.read(buffer, 0, length, offset);
  if (bytesRead !== length) throw new UploadRefusal(`${transfer.name} changed while it was being sent.`);
  return buffer;
};

// Late-bound controller RPC primitives set by `controller-client.js` via `bindControllerUploadTransport`.
let ensureClientSessionRef = null;
let clientRequestRef = null;

export const bindControllerUploadTransport = ({ ensureClientSession, clientRequest }) => {
  ensureClientSessionRef = ensureClientSession;
  clientRequestRef = clientRequest;
};

/** Hosts without resumable uploads: one chunk at a time on the thread's session. */
const sendLegacyUpload = async (transfer) => {
  if (transfer.size > LEGACY_MAX_REMOTE_ATTACHMENT_BYTES) {
    throw new UploadRefusal(
      `${transfer.name} is too large for ${machineDisplayName(transfer.machineId)} (100 MB at most). Update Durango Code there to send larger files.`
    );
  }
  transfer.route = remoteState.clientSessions.get(transfer.machineId)?.route ?? null;
  const handle = await fs.open(transfer.localPath, 'r');
  try {
    let uploadId;
    let offset = 0;
    for (;;) {
      const length = Math.min(ATTACHMENT_CHUNK_BYTES, transfer.size - offset);
      const buffer = await readUploadChunk(transfer, handle, offset, length);
      await acquireLegacyUploadSlot(transfer.machineId, transfer.signal);
      let response;
      try {
        response = await clientRequestRef(transfer.machineId, {
          t: 'attachmentUpload',
          ...(uploadId ? { uploadId } : { name: transfer.name, mimeType: transfer.mimeType, size: transfer.size }),
          offset,
          data: buffer.toString('base64'),
        });
      } finally {
        releaseLegacyUploadSlot(transfer.machineId);
      }
      if (!response.ok) {
        throw new UploadRefusal(
          response.error === 'Unsupported request.'
            ? 'That machine cannot receive attachments yet. Update Durango Code on it.'
            : (response.error ?? 'The attachment could not be sent.')
        );
      }
      uploadId = response.uploadId;
      offset += length;
      transfer.sent = offset;
      publishUploadProgress(transfer);
      if (response.done) return { uploadId, hostPath: typeof response.path === 'string' ? response.path : null };
      if (length === 0 || response.received !== offset) throw new UploadRefusal('The host did not accept the attachment.');
      if (transfer.signal.aborted) throw transfer.signal.reason ?? new Error('The upload was cancelled.');
    }
  } finally {
    await handle.close().catch(() => {});
  }
};

/** One pass of a resumable upload: open it (or find where the host's copy stops), then send the rest. */
const sendResumableUpload = async (transfer) => {
  const request = (message, timeoutMs = REQUEST_TIMEOUT_MS) =>
    clientRequestRef(transfer.machineId, message, timeoutMs, { transfer: true, signal: transfer.signal });
  const finished = (response) => ({
    uploadId: transfer.uploadId,
    hostPath: typeof response.path === 'string' ? response.path : null,
  });
  const stats = await fs.stat(transfer.localPath);
  if (stats.size !== transfer.size || stats.mtimeMs !== transfer.mtimeMs) {
    throw new UploadRefusal(`${transfer.name} changed while it was being sent. Attach it again.`);
  }
  let start = 0;
  if (transfer.uploadId) {
    const status = await request({ t: 'uploadStatus', uploadId: transfer.uploadId });
    if (status.ok) {
      if (status.done) return finished(status);
      start = Number.isSafeInteger(status.received) ? status.received : 0;
    } else if (status.unknownUpload) {
      transfer.uploadId = null;
    } else {
      throw new UploadRefusal(status.error ?? 'The attachment could not be sent.');
    }
  }
  if (!transfer.uploadId) {
    const opened = await request({
      t: 'uploadOpen',
      name: transfer.name,
      mimeType: transfer.mimeType,
      size: transfer.size,
    });
    if (!opened.ok) throw new UploadRefusal(opened.error ?? 'The attachment could not be sent.');
    // Cancelled while the host was opening it: the cancel could not name it.
    if (transfer.signal.aborted) {
      void clientRequestRef(
        transfer.machineId,
        { t: 'uploadDiscard', uploadIds: [String(opened.uploadId)] },
        REQUEST_TIMEOUT_MS,
        { transfer: true }
      ).catch(() => {});
      throw transfer.signal.reason ?? new Error('The upload was cancelled.');
    }
    if (opened.chunkBytes !== UPLOAD_CHUNK_BYTES) {
      throw new UploadRefusal('That machine expects a different upload format. Update Durango Code on both machines.');
    }
    transfer.uploadId = String(opened.uploadId);
    if (opened.done) return finished(opened);
    start = 0;
  }
  if (start % UPLOAD_CHUNK_BYTES !== 0 || start > transfer.size) throw new Error('The upload was lost on the host.');
  transfer.route = remoteState.clientSessions.get(transferSessionKey(transfer.machineId))?.route ?? null;
  transfer.sent = start;
  publishUploadProgress(transfer, true);

  const uploadId = transfer.uploadId;
  const handle = await fs.open(transfer.localPath, 'r');
  const inFlight = new Set();
  let failure = null;
  let last = null;
  try {
    for (let offset = start; offset < transfer.size && !failure; offset += UPLOAD_CHUNK_BYTES) {
      await acquireUploadSlot(transfer.machineId, transfer.signal);
      if (failure) {
        releaseUploadSlot(transfer.machineId);
        break;
      }
      const chunkOffset = offset;
      const length = Math.min(UPLOAD_CHUNK_BYTES, transfer.size - chunkOffset);
      const task = (async () => {
        try {
          const buffer = await readUploadChunk(transfer, handle, chunkOffset, length);
          const response = await request(
            { t: 'uploadChunk', uploadId, offset: chunkOffset, data: buffer.toString('base64') },
            Number.isFinite(remoteState.deps?.uploadChunkTimeoutMs)
              ? remoteState.deps.uploadChunkTimeoutMs
              : UPLOAD_CHUNK_TIMEOUT_MS
          );
          if (!response.ok) {
            if (response.unknownUpload) {
              transfer.uploadId = null;
              throw new Error('The upload was lost on the host.');
            }
            throw new UploadRefusal(response.error ?? 'The attachment could not be sent.');
          }
          transfer.sent = Math.min(transfer.size, transfer.sent + length);
          publishUploadProgress(transfer);
          if (response.done) last = response;
        } finally {
          releaseUploadSlot(transfer.machineId);
        }
      })().catch((error) => {
        failure ??= error;
      });
      inFlight.add(task);
      void task.then(() => inFlight.delete(task));
    }
  } catch (error) {
    failure ??= error;
  } finally {
    await Promise.all([...inFlight]);
    await handle.close().catch(() => {});
  }
  if (failure) throw failure;
  if (!last) {
    const status = await request({ t: 'uploadStatus', uploadId });
    if (!status.ok || !status.done) throw new Error('The upload was lost on the host.');
    last = status;
  }
  return finished(last);
};

const runHostUpload = async (transfer) => {
  noteUploadActivity(transfer.machineId, 1);
  try {
    const session = await ensureClientSessionRef(transfer.machineId);
    if (!session.hostFeatures.has('uploads2')) {
      if (transfer.prepared) throw new DeferredUpload('Sent with the turn.');
      return await sendLegacyUpload(transfer);
    }
    transfer.resumable = true;
    let lastError = null;
    for (let attempt = 0; attempt < UPLOAD_RESUME_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await sleep(Math.min(8000, 500 * 2 ** attempt), transfer.signal, 'The upload was cancelled.');
      }
      try {
        return await sendResumableUpload(transfer);
      } catch (error) {
        if (transfer.signal.aborted || error instanceof UploadRefusal) throw error;
        if (!TRANSIENT_UPLOAD_ERROR.test(error?.message ?? '')) throw error;
        lastError = error;
      }
    }
    throw lastError;
  } finally {
    noteUploadActivity(transfer.machineId, -1);
  }
};

/**
 * The transfer of this file to this machine: the one under way (or done), or a
 * new one. `claim` takes it for a command (counted before this returns): a
 * host lets one command use an upload, so a second command sending the same
 * file at the same time gets a transfer of its own.
 */
const startHostUpload = async (machineId, attachment, { prepared = false, claim = false } = {}) => {
  const localPath = String(attachment?.path ?? '');
  const name = String(attachment?.name ?? path.basename(localPath));
  const stats = await fs.stat(localPath);
  if (!stats.isFile()) throw new Error(`${name} is not a file.`);
  const baseKey = hostUploadKey(machineId, localPath, stats.size, stats.mtimeMs);
  const existing = remoteState.hostUploadTransfers.get(baseKey);
  if (existing && (existing.state === 'uploading' || existing.state === 'done') && !(claim && existing.users > 0)) {
    if (claim) existing.users += 1;
    return existing;
  }
  const key = existing && claim && existing.users > 0 ? `${baseKey}\u0000${crypto.randomUUID()}` : baseKey;
  const abortController = new AbortController();
  const transfer = {
    key,
    machineId,
    localPath,
    name,
    mimeType: typeof attachment?.mimeType === 'string' ? attachment.mimeType : undefined,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    sent: 0,
    state: 'uploading',
    error: null,
    uploadId: null,
    resumable: false,
    prepared,
    users: claim ? 1 : 0,
    publishedAt: 0,
    publishTimer: null,
    route: null,
    abortController,
    signal: abortController.signal,
  };
  remoteState.hostUploadTransfers.set(key, transfer);
  publishUploadProgress(transfer, true);
  transfer.promise = runHostUpload(transfer).then(
    (result) => {
      transfer.state = 'done';
      transfer.sent = transfer.size;
      publishUploadProgress(transfer, true);
      return result;
    },
    (error) => {
      if (error instanceof DeferredUpload) {
        if (remoteState.hostUploadTransfers.get(key) === transfer) remoteState.hostUploadTransfers.delete(key);
        transfer.state = 'deferred';
      } else {
        transfer.state = transfer.signal.aborted ? 'cancelled' : 'error';
        transfer.error = error?.message ?? String(error);
      }
      publishUploadProgress(transfer, true);
      throw error;
    }
  );
  // A prompt-box upload may never be awaited.
  transfer.promise.catch(() => {});
  return transfer;
};

/**
 * Send one local file to a paired host for a command → { uploadId, hostPath,
 * transfer }. Settle the transfer with settleHostUploads once the command
 * that names it has an answer.
 */
const uploadAttachmentToHost = async (machineId, attachment) => {
  for (let attempt = 0; ; attempt += 1) {
    const transfer = await startHostUpload(machineId, attachment, { claim: true });
    const reused = transfer.state === 'done';
    try {
      const result = await transfer.promise;
      // Uploaded a while ago (from the prompt box): make sure the host still
      // has it (it drops unused files after a while, and on restart).
      if (reused && transfer.resumable && attempt === 0) {
        const status = await clientRequestRef(
          machineId,
          { t: 'uploadStatus', uploadId: result.uploadId },
          REQUEST_TIMEOUT_MS,
          { transfer: true }
        ).catch(() => null);
        if (status && !(status.ok && status.done)) {
          transfer.users -= 1;
          if (remoteState.hostUploadTransfers.get(transfer.key) === transfer) {
            remoteState.hostUploadTransfers.delete(transfer.key);
          }
          continue;
        }
      }
      return { ...result, transfer };
    } catch (error) {
      transfer.users -= 1;
      // Started from the prompt box for a host that takes files only with the
      // turn: send it now, the original way.
      if (error instanceof DeferredUpload && attempt === 0) continue;
      throw error;
    }
  }
};

/** Every file of a command, at once (they share the machine's chunk slots). */
export const uploadAttachmentsToHost = async (machineId, attachments) => {
  const list = Array.isArray(attachments) ? attachments : [];
  if (list.length > MAX_OPEN_UPLOADS) throw new Error(`Send at most ${MAX_OPEN_UPLOADS} attachments per turn. Split these files into batches.`);
  if (list.length > 16 && !(await ensureClientSessionRef(machineId)).hostFeatures.has('uploads32')) {
    throw new Error('Send at most 16 attachments per turn or update Durango Code on the destination.');
  }
  const settled = await Promise.allSettled(list.map((attachment) => uploadAttachmentToHost(machineId, attachment)));
  const failed = settled.find((result) => result.status === 'rejected');
  if (failed) {
    settleHostUploads(
      settled.filter((result) => result.status === 'fulfilled').map((result) => result.value),
      { ok: false }
    );
    throw failed.reason;
  }
  return settled.map((result, index) => ({ ...result.value, attachment: list[index] }));
};

/**
 * The command that named these uploads has answered. The host keeps a file it
 * used; one a failed command named stays there for a retry (resumable hosts),
 * so it stays known here too, unless the host no longer has it.
 */
export const settleHostUploads = (uploads, { ok, error } = {}) => {
  const lostOnHost = !ok && /did not finish uploading|revoked|no longer authorized/i.test(String(error ?? ''));
  for (const upload of uploads) {
    const transfer = upload?.transfer;
    if (!transfer) continue;
    transfer.users = Math.max(0, transfer.users - 1);
    if (remoteState.hostUploadTransfers.get(transfer.key) !== transfer) continue;
    if (ok || lostOnHost || !transfer.resumable) {
      remoteState.hostUploadTransfers.delete(transfer.key);
      transfer.state = ok ? 'sent' : transfer.state;
      if (ok) publishUploadProgress(transfer, true);
    }
  }
};

/** Abort transfers (all, or one machine's), e.g. when a machine is removed. */
export const cancelHostUploadTransfers = (reason, machineId = null) => {
  clearRemoteMediaCache(machineId);
  for (const transfer of [...remoteState.hostUploadTransfers.values()]) {
    if (machineId && transfer.machineId !== machineId) continue;
    remoteState.hostUploadTransfers.delete(transfer.key);
    transfer.abortController.abort(new Error(reason));
  }
};

/**
 * The prompt box got a file for a thread on `machineId`: start sending it now
 * so the turn doesn't wait for it. Progress arrives as remote:uploadProgress.
 */
export const prepareRemoteAttachmentUpload = async ({ machineId, attachment } = {}) => {
  try {
    await startHostUpload(String(machineId ?? ''), attachment, { prepared: true });
    return { ok: true };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/**
 * The file was taken out of the prompt box (or the thread moved to another
 * machine): stop sending it and let the host drop its copy. A file a command
 * is sending right now is left alone.
 */
export const cancelRemoteAttachmentUpload = ({ machineId, path: localPath } = {}) => {
  const targetMachineId = String(machineId ?? '');
  for (const transfer of [...remoteState.hostUploadTransfers.values()]) {
    if (transfer.machineId !== targetMachineId || transfer.localPath !== String(localPath ?? '')) continue;
    if (transfer.users > 0) continue;
    remoteState.hostUploadTransfers.delete(transfer.key);
    const wasUploading = transfer.state === 'uploading';
    transfer.abortController.abort(new Error('The upload was cancelled.'));
    if (transfer.resumable && transfer.uploadId) {
      void clientRequestRef(
        targetMachineId,
        { t: 'uploadDiscard', uploadIds: [transfer.uploadId] },
        REQUEST_TIMEOUT_MS,
        { transfer: true }
      ).catch(() => {});
    }
    if (!wasUploading) {
      transfer.state = 'cancelled';
      publishUploadProgress(transfer, true);
    }
  }
  return { ok: true };
};

/** Uploads under way or waiting to be used, for a renderer that just loaded. */
export const listRemoteAttachmentUploads = () =>
  [...remoteState.hostUploadTransfers.values()].map((transfer) => ({
    machineId: transfer.machineId,
    machineName: machineDisplayName(transfer.machineId),
    path: transfer.localPath,
    size: transfer.size,
    sent: transfer.sent,
    state: transfer.state,
    route: transfer.route ?? null,
    ...(transfer.error ? { error: transfer.error } : {}),
  }));

/**
 * A copy of one of a paired host's attachments (shown in this machine's
 * mirror of its thread), kept in this machine's attachment cache. Reused when
 * already fetched.
 */
export const fetchRemoteAttachment = async ({ machineId, path: hostPath } = {}) => {
  try {
    const targetMachineId = String(machineId ?? '');
    const requestedPath = String(hostPath ?? '');
    if (typeof remoteState.deps?.getRemoteAttachmentCacheDir !== 'function') {
      return { ok: false, error: 'Attachments from other machines are unavailable.' };
    }
    const directory = path.join(
      remoteState.deps.getRemoteAttachmentCacheDir(),
      crypto.createHash('sha256').update(targetMachineId).digest('hex').slice(0, 16)
    );
    const localPath = path.join(
      directory,
      `${crypto.createHash('sha256').update(requestedPath).digest('hex').slice(0, 16)}-${sanitizeAttachmentName(path.basename(requestedPath))}`
    );
    try {
      await fs.access(localPath);
      return { ok: true, path: localPath };
    } catch {}
    // Written to disk as it arrives (never held whole in memory), under a
    // temporary name until complete.
    await fs.mkdir(directory, { recursive: true });
    const temporary = `${localPath}.${crypto.randomUUID()}.part`;
    const handle = await fs.open(temporary, 'w');
    let complete = false;
    try {
      let offset = 0;
      let size = null;
      for (;;) {
        const response = await clientRequestRef(targetMachineId, { t: 'attachmentRead', path: requestedPath, offset });
        if (!response.ok) return {
          ok: false, tooLarge: response.tooLarge === true || /too large/i.test(response.error ?? ''),
          error: response.error ?? 'Could not fetch the attachment.',
        };
        if (!Number.isSafeInteger(response.size) || response.size < 0) {
          throw new Error('The host sent an invalid attachment.');
        }
        // The mirror shows a large file of that machine by name only.
        if (response.size > MAX_MIRRORED_ATTACHMENT_BYTES) {
          return { ok: false, tooLarge: true, error: 'This attachment is too large to copy here.' };
        }
        if (size === null) size = response.size;
        if (response.size !== size || response.offset !== offset) throw new Error('The host sent an invalid attachment.');
        const chunk = Buffer.from(String(response.data ?? ''), 'base64');
        if (chunk.length > ATTACHMENT_CHUNK_BYTES || offset + chunk.length > size) {
          throw new Error('The host sent an invalid attachment.');
        }
        if (chunk.length > 0) await writeFully(handle, chunk, offset);
        offset += chunk.length;
        if (response.nextOffset === null) break;
        // Bounded by the size the host announced: a host cannot keep a fetch
        // going past it.
        if (response.nextOffset !== offset || chunk.length === 0 || offset >= size) {
          throw new Error('The host sent an invalid attachment.');
        }
      }
      if (offset !== size) throw new Error('The host sent an incomplete attachment.');
      await handle.close();
      await fs.rename(temporary, localPath);
      complete = true;
    } finally {
      if (!complete) {
        await handle.close().catch(() => {});
        await fs.rm(temporary, { force: true }).catch(() => {});
      }
    }
    return { ok: true, path: localPath };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/**
 * Fetch a linked file on demand from a paired host (resolving relative paths
 * against that host's thread workspace/project/artifact directories). Text
 * files return UTF-8 content directly; binary preview files (image/PDF/video, or
 * any media file when `media: true`) are written to the local remote
 * attachment cache so the Code tab and inline markdown previews can load them.
 */
export const fetchRemoteLinkedFile = async ({
  machineId,
  href,
  threadId,
  projectId,
  baseDirs,
  messageId,
  source,
  media = false,
} = {}) => {
  try {
    const targetMachineId = String(machineId ?? '');
    const requestedHref = String(href ?? '').trim();
    if (!targetMachineId || !requestedHref) {
      return { ok: false, error: 'The linked file could not be found.' };
    }
    const cleanThreadId = typeof threadId === 'string' ? threadId.trim() : '';
    const cleanProjectId = typeof projectId === 'string' ? projectId.trim() : '';
    const cleanMessageId = typeof messageId === 'string' ? messageId.trim() : '';
    const cleanSource = typeof source === 'string' ? source.trim() : '';
    const cleanBaseDirs = Array.isArray(baseDirs)
      ? baseDirs.filter((dir) => typeof dir === 'string' && dir.trim()).slice(0, 16)
      : [];
    const mediaOnly = media === true;
    const linkedScope = {
      ...(cleanThreadId ? { threadId: cleanThreadId } : {}),
      ...(cleanProjectId ? { projectId: cleanProjectId } : {}),
      ...(cleanMessageId ? { messageId: cleanMessageId } : {}),
      ...(cleanSource ? { source: cleanSource } : {}),
      ...(cleanBaseDirs.length ? { baseDirs: cleanBaseDirs } : {}),
    };

    let first;
    try {
      first = await clientRequestRef(targetMachineId, {
        t: 'linkedFileRead',
        href: requestedHref,
        ...linkedScope,
        ...(mediaOnly ? { media: true } : {}),
        offset: 0,
      });
    } catch (error) {
      return { ...clientErrorResult(error), transportError: true };
    }
    if (!first.ok) {
      const error =
        first.error === 'Unsupported request.'
          ? 'That machine cannot open linked files remotely yet. Update Durango Code on it.'
          : (first.error ?? 'The linked file could not be found on that machine.');
      return { ok: false, ...(first.tooLarge ? { tooLarge: true } : {}), error };
    }

    const resolvedPath = typeof first.path === 'string' ? first.path : '';
    if (!resolvedPath || !Number.isSafeInteger(first.size) || first.size < 0 || first.offset !== 0) {
      throw new Error('The host sent an invalid linked file.');
    }
    if (mediaOnly && !mediaPreviewExtensions.has(path.extname(resolvedPath).toLowerCase())) {
      return { ok: false, error: 'That file is not a previewable media file.' };
    }
    // Older hosts send images as text. Cache the original bytes before UTF-8 decoding.
    const preview = mediaOnly || first.preview === true || isRasterImageFilePath(resolvedPath);
    const size = first.size;
    const maxBytes = preview ? MAX_MIRRORED_ATTACHMENT_BYTES : MAX_REMOTE_LINKED_TEXT_BYTES;
    if (size > maxBytes) {
      return {
        ok: false,
        tooLarge: true,
        error: preview
          ? `The linked file exceeds the ${maxBytes / 1024 ** 2} MiB preview limit. Open it on the host.`
          : `The linked file exceeds the ${maxBytes / 1024 ** 2} MiB text limit. Open it on the host.`,
      };
    }

    const firstChunk = Buffer.from(String(first.data ?? ''), 'base64');
    if (firstChunk.length > ATTACHMENT_CHUNK_BYTES || firstChunk.length > size) {
      throw new Error('The host sent an invalid linked file.');
    }

    if (!preview) {
      const chunks = firstChunk.length > 0 ? [firstChunk] : [];
      let offset = firstChunk.length;
      let nextOffset = first.nextOffset ?? null;
      while (nextOffset !== null) {
        if (nextOffset !== offset || firstChunk.length === 0 || offset >= size) {
          throw new Error('The host sent an invalid linked file.');
        }
        let response;
        try {
          response = await clientRequestRef(targetMachineId, {
            t: 'linkedFileRead',
            href: resolvedPath,
            ...linkedScope,
            offset,
          });
        } catch (error) {
          return { ...clientErrorResult(error), transportError: true };
        }
        if (!response.ok) {
          return { ok: false, error: response.error ?? 'Could not finish reading the linked file.' };
        }
        if (response.size !== size || response.offset !== offset) {
          throw new Error('The host sent an invalid linked file.');
        }
        const chunk = Buffer.from(String(response.data ?? ''), 'base64');
        if (chunk.length === 0 || chunk.length > ATTACHMENT_CHUNK_BYTES || offset + chunk.length > size) {
          throw new Error('The host sent an invalid linked file.');
        }
        chunks.push(chunk);
        offset += chunk.length;
        nextOffset = response.nextOffset ?? null;
      }
      if (offset !== size) throw new Error('The host sent an incomplete linked file.');
      return {
        ok: true,
        path: resolvedPath,
        content: Buffer.concat(chunks).toString('utf-8'),
        preview: false,
      };
    }

    if (typeof remoteState.deps?.getRemoteAttachmentCacheDir !== 'function') {
      return { ok: false, error: 'Preview files from other machines are unavailable.' };
    }
    const directory = path.join(
      remoteState.deps.getRemoteAttachmentCacheDir(),
      'linked',
      crypto.createHash('sha256').update(targetMachineId).digest('hex').slice(0, 16)
    );
    const cacheStamp = `${resolvedPath}\u0000${size}\u0000${Number.isFinite(first.mtimeMs) ? first.mtimeMs : 0}`;
    const localPreviewPath = path.join(
      directory,
      `${crypto.createHash('sha256').update(cacheStamp).digest('hex').slice(0, 16)}-${sanitizeAttachmentName(path.basename(resolvedPath))}`
    );
    try {
      await fs.access(localPreviewPath);
      return { ok: true, path: resolvedPath, content: '', preview: true, localPreviewPath };
    } catch {}

    await fs.mkdir(directory, { recursive: true });
    const temporary = `${localPreviewPath}.${crypto.randomUUID()}.part`;
    const handle = await fs.open(temporary, 'w');
    let complete = false;
    try {
      let offset = 0;
      if (firstChunk.length > 0) {
        await writeFully(handle, firstChunk, 0);
        offset += firstChunk.length;
      }
      let nextOffset = first.nextOffset ?? null;
      while (nextOffset !== null) {
        if (nextOffset !== offset || offset === 0 || offset >= size) {
          throw new Error('The host sent an invalid linked file.');
        }
        let response;
        try {
          response = await clientRequestRef(targetMachineId, {
            t: 'linkedFileRead',
            href: resolvedPath,
            ...linkedScope,
            ...(mediaOnly ? { media: true } : {}),
            offset,
          });
        } catch (error) {
          return { ...clientErrorResult(error), transportError: true };
        }
        if (!response.ok) {
          return { ok: false, error: response.error ?? 'Could not finish fetching the linked file.' };
        }
        if (response.size !== size || response.offset !== offset) {
          throw new Error('The host sent an invalid linked file.');
        }
        const chunk = Buffer.from(String(response.data ?? ''), 'base64');
        if (chunk.length === 0 || chunk.length > ATTACHMENT_CHUNK_BYTES || offset + chunk.length > size) {
          throw new Error('The host sent an invalid linked file.');
        }
        await writeFully(handle, chunk, offset);
        offset += chunk.length;
        nextOffset = response.nextOffset ?? null;
      }
      if (offset !== size) throw new Error('The host sent an incomplete linked file.');
      await handle.close();
      await fs.rename(temporary, localPreviewPath);
      complete = true;
    } finally {
      if (!complete) {
        await handle.close().catch(() => {});
        await fs.rm(temporary, { force: true }).catch(() => {});
      }
    }
    return { ok: true, path: resolvedPath, content: '', preview: true, localPreviewPath };
  } catch (error) {
    return clientErrorResult(error);
  }
};

/**
 * Fetch and cache an inline media file (image/video) referenced in a remote
 * thread or remote markdown preview, deduplicating concurrent requests and
 * serving warm/Range hits directly from the local attachment cache.
 */
export const fetchRemoteLinkedMedia = async ({
  machineId,
  href,
  threadId = '',
  projectId = '',
  messageId = '',
  source = '',
  baseDirs = [],
  allowStaleCache = false,
  cacheTtlMs = REMOTE_MEDIA_CACHE_TTL_MS,
} = {}) => {
  const targetMachineId = String(machineId ?? '').trim();
  const requestedHref = String(href ?? '').trim();
  if (!targetMachineId || !requestedHref) {
    return { ok: false, error: 'The linked media file could not be found.' };
  }
  const cleanThreadId = typeof threadId === 'string' ? threadId.trim() : '';
  const cleanProjectId = typeof projectId === 'string' ? projectId.trim() : '';
  const cleanMessageId = typeof messageId === 'string' ? messageId.trim() : '';
  const cleanSource = typeof source === 'string' ? source.trim() : '';
  const cleanBaseDirs = Array.isArray(baseDirs)
    ? baseDirs.filter((dir) => typeof dir === 'string' && dir.trim()).slice(0, 16)
    : [];
  const cacheKey = JSON.stringify([
    targetMachineId,
    requestedHref,
    cleanThreadId,
    cleanProjectId,
    cleanMessageId,
    cleanSource,
    cleanBaseDirs,
  ]);

  const cached = remoteMediaCache.get(cacheKey);
  if (cached && (allowStaleCache || Date.now() - cached.fetchedAt < cacheTtlMs)) {
    const exists = await fs
      .access(cached.localPath)
      .then(() => true)
      .catch(() => false);
    if (exists) {
      return { ok: true, localPath: cached.localPath };
    }
    remoteMediaCache.delete(cacheKey);
  }

  const inFlight = remoteMediaInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const task = (async () => {
    const result = await fetchRemoteLinkedFile({
      machineId: targetMachineId,
      href: requestedHref,
      ...(cleanThreadId ? { threadId: cleanThreadId } : {}),
      ...(cleanProjectId ? { projectId: cleanProjectId } : {}),
      ...(cleanMessageId ? { messageId: cleanMessageId } : {}),
      ...(cleanSource ? { source: cleanSource } : {}),
      ...(cleanBaseDirs.length ? { baseDirs: cleanBaseDirs } : {}),
      media: true,
    });
    if (result.ok && result.localPreviewPath) {
      rememberRemoteMedia(cacheKey, targetMachineId, result.localPreviewPath);
      return { ok: true, localPath: result.localPreviewPath, path: result.path };
    }
    // If the host is temporarily unreachable, fall back to a previously cached
    // copy on disk so already-viewed screenshots keep rendering offline.
    if (result.transportError && cached?.localPath) {
      const exists = await fs
        .access(cached.localPath)
        .then(() => true)
        .catch(() => false);
      if (exists) {
        return { ok: true, localPath: cached.localPath };
      }
    }
    if (!result.transportError) {
      remoteMediaCache.delete(cacheKey);
    }
    return { ok: false, error: result.error ?? 'Could not fetch remote media.' };
  })().finally(() => {
    if (remoteMediaInFlight.get(cacheKey) === task) {
      remoteMediaInFlight.delete(cacheKey);
    }
  });

  remoteMediaInFlight.set(cacheKey, task);
  return task;
};
