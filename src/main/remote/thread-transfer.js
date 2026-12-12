import crypto from 'node:crypto';
import { MAX_THREAD_TRANSFER_BYTES, MAX_THREAD_TRANSFERS, THREAD_CHUNK_BYTES } from './state.js';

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
