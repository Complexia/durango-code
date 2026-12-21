import crypto from 'node:crypto';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { MAX_THREAD_TRANSFER_BYTES, MAX_THREAD_TRANSFERS, THREAD_CHUNK_BYTES } from './state.js';

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

// Level 4 hits ~85-90% of max JSON compression ratio at ~3x the speed of level 6.
const THREAD_GZIP_LEVEL = 4;
const MAX_DELTA_ANCHOR_MESSAGES = 100_000;

export const compressThreadPayload = (buffer) => gzipAsync(buffer, { level: THREAD_GZIP_LEVEL });

export const decompressThreadPayload = (buffer, { maxOutputLength = MAX_THREAD_TRANSFER_BYTES } = {}) =>
  gunzipAsync(buffer, { maxOutputLength });

/**
 * Splits a raw uncompressed snapshot buffer into independent full-size
 * `THREAD_CHUNK_BYTES` leading copies so `rememberThreadPrefix` never pins the
 * entire joined slab in memory.
 */
export const splitPrefixChunks = (buffer) => {
  const chunks = [];
  for (let offset = 0; offset + THREAD_CHUNK_BYTES <= buffer.length; offset += THREAD_CHUNK_BYTES) {
    chunks.push(Buffer.from(buffer.subarray(offset, offset + THREAD_CHUNK_BYTES)));
  }
  return chunks;
};

/**
 * Leading message count excluding any running message (and anything after it)
 * so settled prefix messages form a stable delta anchor while running tail
 * messages continue to stream/update cleanly.
 */
export const stablePrefixCount = (messages) => {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  let count = 0;
  while (count < messages.length) {
    const msg = messages[count];
    if (!msg || typeof msg !== 'object' || msg.status === 'running') break;
    count += 1;
  }
  return count;
};

/**
 * Deterministic rolling SHA-256 hash chain over `messages[baseCount .. keepCount - 1]`.
 * Because each step hashes `(prevDigest, '\0', JSON.stringify(message))`, the
 * controller can advance its anchor over newly settled `tailMessages` without
 * retaining previous message bodies in main-process memory.
 */
export const computeMessagePrefixDigest = (messages, keepCount, { baseDigest = '', baseCount = 0 } = {}) => {
  if (!Array.isArray(messages) || keepCount < baseCount || keepCount > messages.length) return '';
  let digest = baseDigest;
  for (let i = baseCount; i < keepCount; i += 1) {
    const encoded = JSON.stringify(messages[i]);
    if (typeof encoded !== 'string') return '';
    digest = crypto
      .createHash('sha256')
      .update(digest)
      .update('\0')
      .update(encoded)
      .digest('base64url');
  }
  return digest;
};

export const buildThreadDeltaAnchor = (messages) => {
  const keepCount = stablePrefixCount(messages);
  if (keepCount <= 0) return null;
  const lastMessageId = typeof messages[keepCount - 1]?.id === 'string' ? messages[keepCount - 1].id : '';
  if (!lastMessageId || lastMessageId.length > 200) return null;
  const prefixDigest = computeMessagePrefixDigest(messages, keepCount);
  return prefixDigest ? { keepCount, lastMessageId, prefixDigest } : null;
};

export const advanceThreadDeltaAnchor = (baseAnchor, tailMessages) => {
  if (!baseAnchor) return null;
  const tailStable = stablePrefixCount(tailMessages);
  if (tailStable <= 0) return baseAnchor;
  const lastMessageId = typeof tailMessages[tailStable - 1]?.id === 'string' ? tailMessages[tailStable - 1].id : '';
  if (!lastMessageId || lastMessageId.length > 200) return baseAnchor;
  const prefixDigest = computeMessagePrefixDigest(tailMessages, tailStable, {
    baseDigest: baseAnchor.prefixDigest,
    baseCount: 0,
  });
  return prefixDigest
    ? { keepCount: baseAnchor.keepCount + tailStable, lastMessageId, prefixDigest }
    : baseAnchor;
};

export const sanitizeDeltaAnchor = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const keepCount = Number(raw.keepCount);
  const lastMessageId = typeof raw.lastMessageId === 'string' ? raw.lastMessageId : '';
  const prefixDigest = typeof raw.prefixDigest === 'string' ? raw.prefixDigest : '';
  if (
    !Number.isSafeInteger(keepCount) ||
    keepCount < 1 ||
    keepCount > MAX_DELTA_ANCHOR_MESSAGES ||
    !lastMessageId ||
    lastMessageId.length > 200 ||
    !prefixDigest ||
    prefixDigest.length > 128
  ) {
    return null;
  }
  return { keepCount, lastMessageId, prefixDigest };
};

/**
 * Attempts to represent `thread` as a tail delta against `deltaAnchor`.
 * Returns `null` (falling back to full transfer) if the prefix shrank, its
 * anchor message ID changed, or any message in `[0 .. keepCount - 1]` mutated.
 */
export const tryBuildThreadDelta = (thread, deltaAnchor) => {
  if (!deltaAnchor || !thread || typeof thread !== 'object' || !Array.isArray(thread.messages)) return null;
  const { keepCount, lastMessageId, prefixDigest } = deltaAnchor;
  if (thread.messages.length < keepCount) return null;
  if (thread.messages[keepCount - 1]?.id !== lastMessageId) return null;
  if (computeMessagePrefixDigest(thread.messages, keepCount) !== prefixDigest) return null;
  const { messages: _messages, ...shellFields } = thread;
  return {
    ...shellFields,
    keepCount,
    tailMessages: thread.messages.slice(keepCount),
  };
};

// Reserve before the first request, which may allocate a transfer on the host.
// Same-thread pulls also need serialization: the host keys snapshots by id.
// Pin each queue to its original session so reconnects cannot inherit old work.
const queues = new WeakMap();
export const withThreadTransfer = (session, threadId, run) => {
  let queue = queues.get(session);
  if (!queue) {
    queue = { active: new Set(), waiting: [] };
    queues.set(session, queue);
  }
  return new Promise((resolve, reject) => {
    const pump = () => {
      while (queue.active.size < MAX_THREAD_TRANSFERS) {
        const index = queue.waiting.findIndex((item) => !queue.active.has(item.threadId));
        if (index < 0) return;
        const [item] = queue.waiting.splice(index, 1);
        queue.active.add(item.threadId);
        Promise.resolve().then(item.run).then(item.resolve, item.reject).finally(() => {
          queue.active.delete(item.threadId);
          pump();
        });
      }
    };
    queue.waiting.push({ threadId, run, resolve, reject });
    pump();
  });
};

export const hashChunk = (chunk) => crypto.createHash('sha256').update(chunk).digest('base64url');

// Reuse only complete leading chunks. Always send the final chunk, including
// when a thread shrank to an exact multiple of the chunk size.
export const matchingThreadOffset = (bytes, hashes) => {
  let offset = 0;
  if (Array.isArray(hashes)) {
    for (const hash of hashes) {
      const end = offset + THREAD_CHUNK_BYTES;
      if (end >= bytes.length || hashChunk(bytes.subarray(offset, end)) !== hash) break;
      offset = end;
    }
  }
  return offset;
};

// Only large, recently opened snapshots benefit. Share one hard byte budget
// across all hosts. Keep references to full network chunks, never a slice of
// an entire joined snapshot. Release on disconnect, expiry or displacement.
const prefixes = new Set();
let retainedBytes = 0;
const discard = (entry) => {
  if (!prefixes.delete(entry)) return;
  clearTimeout(entry.timer);
  retainedBytes -= entry.bytes;
};
export const clearThreadPrefixes = (session, threadId) => {
  for (const entry of prefixes) {
    if (entry.session === session && (threadId === undefined || entry.threadId === threadId)) discard(entry);
  }
};
export const threadPrefix = (session, threadId) => {
  for (const entry of prefixes) {
    if (entry.session === session && entry.threadId === threadId) return entry;
  }
};
export const rememberThreadPrefix = (session, threadId, chunks) => {
  clearThreadPrefixes(session, threadId);
  const prefix = [];
  for (const chunk of chunks) {
    if (chunk.length !== THREAD_CHUNK_BYTES) break;
    prefix.push(chunk);
  }
  const bytes = prefix.length * THREAD_CHUNK_BYTES;
  if (!bytes || bytes > MAX_THREAD_TRANSFER_BYTES) return;
  while (retainedBytes + bytes > MAX_THREAD_TRANSFER_BYTES) discard(prefixes.values().next().value);
  const entry = { session, threadId, bytes, chunks: prefix, hashes: prefix.map(hashChunk) };
  entry.timer = setTimeout(() => discard(entry), 30_000);
  entry.timer.unref?.();
  prefixes.add(entry);
  retainedBytes += bytes;
};
