import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { sanitizeAttachmentName } from '../media.js';
import { formatBytes } from '../lib/strings.js';
import {
  ATTACHMENT_CHUNK_BYTES,
  LEGACY_MAX_REMOTE_ATTACHMENT_BYTES,
  MAX_MIRRORED_ATTACHMENT_BYTES,
  MAX_OPEN_UPLOADS,
  MAX_REMOTE_ATTACHMENT_BYTES,
  UNCLAIMED_UPLOAD_TTL_MS,
  UNFINISHED_UPLOAD_TTL_MS,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_DISK_HEADROOM_BYTES,
  remoteState,
} from './state.js';

// --- Attachments (host side) ---------------------------------------------

// The name a person sees (in the transcript); files on disk are named with
// sanitizeAttachmentName (media.js), a whitelist safe on every platform.
const safeAttachmentName = (value) => {
  const name = String(value ?? '')
    .replace(/[\\/\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  return name || 'file';
};

const sanitizeSnapshotInfo = (value) => {
  if (!value || typeof value !== 'object') return undefined;
  if (value.kind !== 'image' && value.kind !== 'accessibility') return undefined;
  return {
    kind: value.kind,
    appName: String(value.appName ?? '').slice(0, 200),
    windowTitle: String(value.windowTitle ?? '').slice(0, 300),
    ...(value.truncated === true ? { truncated: true } : {}),
  };
};

// When the session ends, files no turn used are deleted (unfinished ones, and
// finished ones whose turn never came or failed).
// (A command still running with some of them settles those itself.)
export const discardUnfinishedUploads = (session) => {
  for (const upload of [...(session.uploads?.values?.() ?? [])]) {
    if (upload.claimed) continue;
    session.uploads.delete(upload.id);
    if (!upload.used) void fs.rm(upload.path, { force: true }).catch(() => {});
  }
};

const discardUpload = (session, upload) => {
  session.uploads.delete(upload.id);
  void fs.rm(upload.path, { force: true }).catch(() => {});
};

export const settleUploadedAttachments = (session, attachments, succeeded) => {
  for (const attachment of attachments) {
    const upload = session.uploads.get(attachment.id);
    if (!upload) {
      settleResumableUpload(session, attachment.id, succeeded);
      continue;
    }
    if (succeeded) {
      upload.used = true;
      session.uploads.delete(upload.id);
    } else {
      discardUpload(session, upload);
    }
  }
};

// --- Resumable uploads (host side) ------------------------------------------
//
// Held per controller device rather than per session, so an upload survives a
// dropped connection and can be sent on a connection of its own while the
// thread's connection stays free. A command that names one claims it; when the
// command fails the upload goes back to waiting, because the controller keeps
// it for a retry (the file was often uploaded while the user was typing).
// Unused ones expire (scheduleResumableUploadExpiry).

const resumableUploadsOf = (deviceId) => {
  let uploads = remoteState.deviceUploads.get(deviceId);
  if (!uploads) {
    uploads = new Map();
    remoteState.deviceUploads.set(deviceId, uploads);
  }
  return uploads;
};

const findResumableUpload = (session, uploadId) =>
  remoteState.deviceUploads.get(session.deviceId)?.get(String(uploadId ?? '')) ?? null;

const uploadTtl = (upload) => {
  const override = upload.done ? remoteState.deps?.unclaimedUploadTtlMs : remoteState.deps?.unfinishedUploadTtlMs;
  if (Number.isFinite(override)) return Math.max(1, override);
  return upload.done ? UNCLAIMED_UPLOAD_TTL_MS : UNFINISHED_UPLOAD_TTL_MS;
};

const scheduleResumableUploadExpiry = (upload) => {
  clearTimeout(upload.timer);
  upload.timer = null;
  if (upload.claimed || upload.discarded) return;
  upload.timer = setTimeout(() => discardResumableUpload(upload), uploadTtl(upload));
  upload.timer.unref?.();
};

const discardResumableUpload = (upload) => {
  if (upload.discarded) return;
  upload.discarded = true;
  clearTimeout(upload.timer);
  const uploads = remoteState.deviceUploads.get(upload.deviceId);
  uploads?.delete(upload.id);
  if (uploads?.size === 0) remoteState.deviceUploads.delete(upload.deviceId);
  const handle = upload.handle;
  upload.handle = null;
  void (async () => {
    await handle?.close().catch(() => {});
    if (!upload.used) await fs.rm(upload.path, { force: true }).catch(() => {});
  })();
};

/** Every resumable upload not claimed by a running command (of one device, or all).
 * Claimed uploads are marked revoked so a failed settle discards them immediately. */
export const discardResumableUploads = (deviceId = null) => {
  for (const [owner, uploads] of [...remoteState.deviceUploads]) {
    if (deviceId && owner !== deviceId) continue;
    for (const upload of [...uploads.values()]) {
      if (upload.claimed) {
        upload.revoked = true;
      } else {
        discardResumableUpload(upload);
      }
    }
  }
};

/**
 * At quit: files no command has used would be orphans (nothing would expire
 * them after a restart). A controller that still wants one finds it gone
 * (uploadStatus) and sends it again.
 */
export const removeUnusedUploadFilesSync = () => {
  for (const uploads of remoteState.deviceUploads.values()) {
    for (const upload of uploads.values()) {
      if (upload.used || upload.claimed) continue;
      const handle = upload.handle;
      upload.handle = null;
      if (handle) {
        try {
          if (typeof handle.fd === 'number' && handle.fd >= 0) fsSync.closeSync(handle.fd);
        } catch {}
        void handle.close?.().catch(() => {});
      }
      try {
        fsSync.rmSync(upload.path, { force: true });
      } catch {}
    }
  }
  for (const session of remoteState.inboundConnections) {
    for (const upload of session.uploads?.values?.() ?? []) {
      if (upload.used || upload.claimed) continue;
      try {
        fsSync.rmSync(upload.path, { force: true });
      } catch {}
    }
  }
};

const isAuthorizedUploadDevice = (deviceId) =>
  Boolean(deviceId && remoteState.hostDevices.some((device) => device.id === deviceId));

const settleResumableUpload = (session, uploadId, succeeded) => {
  const upload = findResumableUpload(session, uploadId);
  if (!upload) return;
  upload.claimed = false;
  if (succeeded) {
    // The transcript that references the file keeps it.
    upload.used = true;
    discardResumableUpload(upload);
  } else if (upload.revoked || !isAuthorizedUploadDevice(upload.deviceId)) {
    discardResumableUpload(upload);
  } else {
    scheduleResumableUploadExpiry(upload);
  }
};

// upload.chunks[i]: CHUNK_MISSING, CHUNK_WRITING (a write is under way, in
// upload.writes), or CHUNK_WRITTEN. Only written chunks count as received.
const CHUNK_MISSING = 0;
const CHUNK_WRITING = 1;
const CHUNK_WRITTEN = 2;

/** Where a resumed upload continues: the end of the written chunks from the start. */
const contiguousUploadBytes = (upload) => {
  if (upload.done) return upload.size;
  const index = upload.chunks.findIndex((state) => state !== CHUNK_WRITTEN);
  return index === -1 ? upload.size : Math.min(upload.size, index * UPLOAD_CHUNK_BYTES);
};

/** FileHandle.write may write less than asked: write all of it. */
export const writeFully = async (handle, buffer, position) => {
  let written = 0;
  while (written < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, written, buffer.length - written, position + written);
    if (!(bytesWritten > 0)) throw new Error('Could not write the attachment.');
    written += bytesWritten;
  }
};

const freeDiskBytes = async (directory) => {
  if (typeof remoteState.deps?.freeDiskBytes === 'function') return remoteState.deps.freeDiskBytes(directory);
  try {
    const stats = await fs.statfs(directory);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
};

const resumableUploadReply = (upload) => ({
  ok: true,
  uploadId: upload.id,
  chunkBytes: UPLOAD_CHUNK_BYTES,
  received: contiguousUploadBytes(upload),
  done: upload.done,
  ...(upload.done ? { path: upload.path } : {}),
});

/** Open a resumable upload: room for it is checked and the file made up front. */
export const handleUploadOpen = async (session, message) => {
  if (typeof remoteState.deps?.getAttachmentDirectoryPath !== 'function') {
    return { ok: false, error: 'This machine cannot receive attachments. Update Durango Code on it.' };
  }
  const size = Number(message?.size);
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_REMOTE_ATTACHMENT_BYTES) {
    return { ok: false, error: 'This attachment is too large to send to another machine.' };
  }
  const uploads = resumableUploadsOf(session.deviceId);
  const waiting = [...uploads.values()].filter((upload) => !upload.claimed).length;
  if (waiting >= MAX_OPEN_UPLOADS) return { ok: false, error: `All ${MAX_OPEN_UPLOADS} attachment slots are in use. Send or remove files from other drafts and retry.` };
  const id = crypto.randomUUID();
  const directory = remoteState.deps.getAttachmentDirectoryPath();
  const name = sanitizeAttachmentName(message?.name);
  const upload = {
    id,
    deviceId: session.deviceId,
    name: safeAttachmentName(message?.name),
    mimeType: String(message?.mimeType ?? '').slice(0, 200) || 'application/octet-stream',
    size,
    // One byte per chunk (CHUNK_MISSING / CHUNK_WRITING / CHUNK_WRITTEN), and
    // the writes under way by chunk index.
    chunks: new Uint8Array(Math.ceil(size / UPLOAD_CHUNK_BYTES)),
    writes: new Map(),
    received: 0,
    done: size === 0,
    claimed: false,
    used: false,
    discarded: false,
    handle: null,
    timer: null,
    path: path.join(directory, `${id}-${name}`),
  };
  // Counted (and the slot taken) before any await, so concurrent opens cannot
  // get past the cap together.
  uploads.set(id, upload);
  try {
    await fs.mkdir(directory, { recursive: true });
    const free = await freeDiskBytes(directory);
    // Other uploads still arriving (from any controller) need their room too.
    let reserved = 0;
    for (const deviceUploadList of remoteState.deviceUploads.values()) {
      for (const other of deviceUploadList.values()) {
        if (other !== upload && !other.done) reserved += other.size - other.received;
      }
    }
    if (!Number.isFinite(free)) {
      discardResumableUpload(upload);
      return {
        ok: false,
        error: `${remoteState.identity?.machineName ?? 'That machine'} could not determine free disk space for ${upload.name}.`,
      };
    }
    if (free - reserved < size + UPLOAD_DISK_HEADROOM_BYTES) {
      discardResumableUpload(upload);
      return {
        ok: false,
        error: `${remoteState.identity?.machineName ?? 'That machine'} has ${formatBytes(Math.max(0, free - reserved))} of disk space free; ${upload.name} needs ${formatBytes(size)}.`,
      };
    }
    if (upload.done) {
      await fs.writeFile(upload.path, Buffer.alloc(0));
    } else {
      const handle = await fs.open(upload.path, 'w');
      // Discarded (device revoked, signed out) while it was being made: the
      // discard could not reach this handle or file.
      if (upload.discarded) {
        await handle.close().catch(() => {});
        await fs.rm(upload.path, { force: true }).catch(() => {});
        return { ok: false, error: 'The upload was cancelled.' };
      }
      upload.handle = handle;
    }
  } catch (error) {
    discardResumableUpload(upload);
    throw error;
  }
  if (upload.discarded) {
    await fs.rm(upload.path, { force: true }).catch(() => {});
    return { ok: false, error: 'The upload was cancelled.' };
  }
  scheduleResumableUploadExpiry(upload);
  return resumableUploadReply(upload);
};

/** One chunk, written where it belongs; repeats are acknowledged, not rewritten. */
export const handleUploadChunk = async (session, message) => {
  const upload = findResumableUpload(session, message?.uploadId);
  if (!upload) return { ok: false, unknownUpload: true, error: 'Unknown attachment upload.' };
  if (upload.done) return resumableUploadReply(upload);
  const offset = Number(message?.offset);
  const chunk = typeof message?.data === 'string' ? Buffer.from(message.data, 'base64') : null;
  const index = offset / UPLOAD_CHUNK_BYTES;
  if (
    !chunk ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= upload.size ||
    !Number.isInteger(index) ||
    chunk.length !== Math.min(UPLOAD_CHUNK_BYTES, upload.size - offset)
  ) {
    return { ok: false, error: 'Invalid attachment chunk.' };
  }
  if (upload.chunks[index] === CHUNK_WRITING) {
    // Sent again (a resume) while the first copy is still being written:
    // answer once that write has settled, with what it left.
    await upload.writes.get(index)?.catch(() => {});
    if (upload.discarded) return { ok: false, unknownUpload: true, error: 'Unknown attachment upload.' };
    if (upload.chunks[index] !== CHUNK_WRITTEN) return { ok: false, error: 'Could not write the attachment.' };
    return resumableUploadReply(upload);
  }
  if (upload.chunks[index] === CHUNK_MISSING) {
    upload.chunks[index] = CHUNK_WRITING;
    scheduleResumableUploadExpiry(upload);
    const write = (async () => {
      // Tests slow uploads down enough to interrupt one.
      if (typeof remoteState.deps?.beforeUploadChunk === 'function') await remoteState.deps.beforeUploadChunk(offset);
      if (!upload.handle) throw new Error('The upload was cancelled.');
      await writeFully(upload.handle, chunk, offset);
    })();
    upload.writes.set(index, write);
    try {
      await write;
    } catch (error) {
      upload.chunks[index] = CHUNK_MISSING;
      if (upload.discarded) return { ok: false, unknownUpload: true, error: 'Unknown attachment upload.' };
      throw error;
    } finally {
      upload.writes.delete(index);
    }
    if (upload.discarded) return { ok: false, unknownUpload: true, error: 'Unknown attachment upload.' };
    upload.chunks[index] = CHUNK_WRITTEN;
    upload.received += chunk.length;
    if (upload.received === upload.size && !upload.done) {
      const handle = upload.handle;
      upload.handle = null;
      await handle?.close();
      upload.done = true;
      scheduleResumableUploadExpiry(upload);
    }
  }
  return resumableUploadReply(upload);
};

export const handleUploadStatus = (session, message) => {
  const upload = findResumableUpload(session, message?.uploadId);
  if (!upload) return { ok: false, unknownUpload: true, error: 'Unknown attachment upload.' };
  return resumableUploadReply(upload);
};

/** The controller no longer wants these (removed from its prompt box). */
export const handleUploadDiscard = (session, message) => {
  for (const uploadId of (Array.isArray(message?.uploadIds) ? message.uploadIds : []).slice(0, 64)) {
    const upload = findResumableUpload(session, uploadId);
    if (upload && !upload.claimed) discardResumableUpload(upload);
  }
  return { ok: true };
};

/**
 * One chunk of a file the controller attaches to a turn. The first chunk
 * (offset 0, no uploadId) opens the upload; chunks must arrive in order; the
 * one that reaches `size` completes it. The file lands in this machine's
 * attachment folder, like a file attached here, and stays there with the
 * transcript that references it.
 */
export const handleAttachmentUpload = async (session, message, runtimeDeps = remoteState.deps) => {
  if (typeof runtimeDeps?.getAttachmentDirectoryPath !== 'function') {
    return { ok: false, error: 'This machine cannot receive attachments. Update Durango Code on it.' };
  }
  const offset = Number(message?.offset);
  const chunk = typeof message?.data === 'string' ? Buffer.from(message.data, 'base64') : null;
  if (!chunk || !Number.isSafeInteger(offset) || offset < 0 || chunk.length > ATTACHMENT_CHUNK_BYTES) {
    return { ok: false, error: 'Invalid attachment chunk.' };
  }
  const runUploadSerialized = (target, work) => {
    const next = (target.queue ?? Promise.resolve()).then(work, work);
    target.queue = next.catch(() => {});
    return next;
  };
  let upload;
  let needsCreate = false;
  if (offset === 0 && !message?.uploadId) {
    const size = Number(message?.size);
    if (!Number.isSafeInteger(size) || size < 0 || size > LEGACY_MAX_REMOTE_ATTACHMENT_BYTES) {
      return { ok: false, error: 'This attachment is too large to send to another machine.' };
    }
    // Counted (and the slot taken) before any await, so concurrent first
    // chunks cannot get past the cap together.
    const unused = [...session.uploads.values()].filter((candidate) => !candidate.used).length;
    if (unused >= MAX_OPEN_UPLOADS) return { ok: false, error: `All ${MAX_OPEN_UPLOADS} attachment slots are in use. Send or remove files from other drafts and retry.` };
    const id = crypto.randomUUID();
    const directory = runtimeDeps.getAttachmentDirectoryPath();
    upload = {
      id,
      name: safeAttachmentName(message?.name),
      mimeType: String(message?.mimeType ?? '').slice(0, 200) || 'application/octet-stream',
      size,
      written: 0,
      done: false,
      used: false,
      directory,
      path: path.join(directory, `${id}-${sanitizeAttachmentName(message?.name)}`),
      queue: Promise.resolve(),
    };
    session.uploads.set(id, upload);
    needsCreate = true;
  } else {
    upload = session.uploads.get(String(message?.uploadId ?? ''));
    if (!upload || upload.done) return { ok: false, error: 'Unknown attachment upload.' };
  }
  return await runUploadSerialized(upload, async () => {
    if (session.uploads.get(upload.id) !== upload || upload.done) {
      return { ok: false, error: 'Unknown attachment upload.' };
    }
    if (needsCreate) {
      try {
        await fs.mkdir(upload.directory, { recursive: true });
        await fs.writeFile(upload.path, Buffer.alloc(0));
      } catch (error) {
        discardUpload(session, upload);
        throw error;
      }
    }
    if (offset !== upload.written || upload.written + chunk.length > upload.size) {
      discardUpload(session, upload);
      return { ok: false, error: 'Attachment chunks arrived out of order.' };
    }
    if (chunk.length > 0) {
      try {
        await fs.appendFile(upload.path, chunk);
      } catch (error) {
        discardUpload(session, upload);
        throw error;
      }
    }
    upload.written += chunk.length;
    if (upload.written === upload.size) upload.done = true;
    return {
      ok: true,
      uploadId: upload.id,
      done: upload.done,
      received: upload.written,
      ...(upload.done ? { path: upload.path } : {}),
    };
  });
};

/**
 * The controller's attachments for a turn (or a reply), as files on this
 * machine. They stay the session's until the command that names them settles
 * (settleUploadedAttachments): kept with the transcript that references them
 * when it succeeded, deleted when it didn't.
 */
export const resolveUploadedAttachments = (session, list) => {
  if (!Array.isArray(list) || list.length === 0) return [];
  if (list.length > MAX_OPEN_UPLOADS) throw new Error(`Send at most ${MAX_OPEN_UPLOADS} attachments per turn.`);
  const uploads = list.map((item) => {
    const uploadId = String(item?.uploadId ?? '');
    const upload = session.uploads.get(uploadId) ?? findResumableUpload(session, uploadId);
    if (!upload?.done || upload.claimed) throw new Error('An attachment did not finish uploading.');
    return { item, upload };
  });
  // Claimed together, after all were found: a missing one claims none.
  for (const { upload } of uploads) {
    if (upload.chunks) clearTimeout(upload.timer);
  }
  return uploads.map(({ item, upload }) => {
    // One command per upload: a second naming it is refused.
    upload.claimed = true;
    return {
      id: upload.id,
      name: safeAttachmentName(item?.name ?? upload.name),
      path: upload.path,
      mimeType: upload.mimeType,
      size: upload.size,
      ...(sanitizeSnapshotInfo(item?.snapshot) ? { snapshot: sanitizeSnapshotInfo(item.snapshot) } : {}),
    };
  });
};

/**
 * One chunk of an attachment of this machine's threads, so the controller can
 * show it. Only files in this machine's attachment folder are served.
 */
export const handleAttachmentRead = async (message) => {
  if (typeof remoteState.deps?.getAttachmentDirectoryPath !== 'function') {
    return { ok: false, error: 'This machine cannot share attachments. Update Durango Code on it.' };
  }
  const rawPath = typeof message?.path === 'string' ? message.path : '';
  // Reject Windows UNC paths (\\server\share, //server/share) and device paths
  // (\\?\..., \\.\...) before path.resolve/fs.realpath to avoid SMB/device I/O.
  if (!rawPath || rawPath.includes('\0') || /^(?:\\\\|\/\/)/.test(rawPath) || /^\\\\[?.]\\/.test(rawPath)) {
    return { ok: false, error: 'Not an attachment.' };
  }
  const directory = path.resolve(remoteState.deps.getAttachmentDirectoryPath());
  const candidate = path.resolve(rawPath);
  const offset = Number(message?.offset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) return { ok: false, error: 'Invalid offset.' };
  let handle;
  try {
    const [canonicalAttachmentDir, canonicalCandidate] = await Promise.all([
      fs.realpath(directory),
      fs.realpath(candidate),
    ]);
    const dirPrefix = canonicalAttachmentDir.endsWith(path.sep)
      ? canonicalAttachmentDir
      : canonicalAttachmentDir + path.sep;
    if (!canonicalCandidate.startsWith(dirPrefix)) return { ok: false, error: 'Not an attachment.' };
    const openFlags = fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0);
    handle = await fs.open(canonicalCandidate, openFlags);
    const [stats, linkStats] = await Promise.all([handle.stat(), fs.lstat(canonicalCandidate)]);
    if (!stats.isFile() || !linkStats.isFile() || stats.dev !== linkStats.dev || stats.ino !== linkStats.ino) {
      return { ok: false, error: 'Not an attachment.' };
    }
    const { size } = stats;
    if (size > MAX_MIRRORED_ATTACHMENT_BYTES) return {
      ok: false, tooLarge: true,
      error: `This attachment exceeds the ${MAX_MIRRORED_ATTACHMENT_BYTES / 1024 ** 2} MiB copy limit. Open it on the host.`,
    };
    if (offset > size) return { ok: false, error: 'Invalid offset.' };
    const length = Math.min(ATTACHMENT_CHUNK_BYTES, size - offset);
    const buffer = Buffer.alloc(length);
    let bytesRead = 0;
    if (length > 0) {
      ({ bytesRead } = await handle.read(buffer, 0, length, offset));
    }
    const chunk = buffer.subarray(0, bytesRead);
    return {
      ok: true,
      size,
      offset,
      data: chunk.toString('base64'),
      nextOffset: bytesRead === length && offset + bytesRead < size ? offset + bytesRead : null,
    };
  } catch {
    return { ok: false, error: 'Attachment not found on the host.' };
  } finally {
    await handle?.close().catch(() => {});
  }
};
