import fs from 'node:fs/promises';
import path from 'node:path';
import { CHUNK_BYTES, MAX_OUTPUT, MiB } from './policy.js';
import { readLogFile, validFleetOutput } from './supervisor.js';
import { privateDir, writePrivate } from './storage.js';

export async function sendInput(file, bytes, offset, request) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes) throw new Error('Invalid upload offset.');
  const input = await fs.open(file, 'r');
  try {
    while (offset < bytes) {
      const { bytesRead, buffer } = await input.read(Buffer.allocUnsafe(Math.min(CHUNK_BYTES, bytes - offset)), 0,
        Math.min(CHUNK_BYTES, bytes - offset), offset);
      if (!bytesRead) throw new Error('Incomplete job input.');
      const reply = await request({ op: 'upload', offset, data: buffer.toString('base64', 0, bytesRead) });
      offset += bytesRead;
      if (!reply.ok || reply.job?.offset !== offset) throw new Error(reply.error || 'Upload offset mismatch.');
    }
  } finally { await input.close(); }
}

export function validateLog({ text, next }, offset) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MiB ||
      !Number.isSafeInteger(next) || next < offset || next > 17 * MiB ||
      (text.length && offset === next)) throw new Error('Invalid job log.');
  return { text, next };
}

// Keep a local copy after completion so logs remain available when the other
// machine goes offline. The cursor is the worker's byte offset, not a JS index.
export async function collectLogs(directory, request) {
  const parts = [];
  let offset = 0;
  for (let page = 0; page < 256; page++) {
    const reply = await request({ op: 'logs', offset, raw: true });
    if (!reply.ok) throw new Error(reply.error || 'Job log unavailable.');
    if (typeof reply.data !== 'string' || reply.data.length > CHUNK_BYTES * 2) throw new Error('Invalid job log.');
    const bytes = Buffer.from(reply.data, 'base64');
    if (bytes.toString('base64') !== reply.data || reply.next !== offset + bytes.length || reply.next > 17 * MiB) {
      throw new Error('Invalid job log size.');
    }
    if (!bytes.length) {
      await writePrivate(path.join(directory, 'log'), Buffer.concat(parts));
      return;
    }
    parts.push(bytes);
    offset = reply.next;
  }
  throw new Error('Invalid job log length.');
}

export function readCollectedLog(directory, offset, limit = 131072) {
  return readLogFile(path.join(directory, 'log'), offset, limit);
}

// Never extract an archive from a peer. Validate the manifest independently,
// write only exact requested paths below a fresh private job directory, and
// expose the result in a single rename after all bytes arrive.
export async function collectOutputs(directory, requested, manifest, request) {
  if (!Array.isArray(manifest) || manifest.length > 2048) throw new Error('Invalid output manifest.');
  let size = 0;
  for (const item of manifest) {
    if (!validFleetOutput(item?.path) ||
        !requested.some(root => item.path === root || item.path.startsWith(root + '/')) ||
        !Number.isSafeInteger(item.size) || item.size < 0 || (size += item.size) > MAX_OUTPUT) {
      throw new Error('Invalid or unexpected output.');
    }
  }
  const target = path.join(directory, 'outputs');
  if (await fs.lstat(target).catch(() => null)) return target;
  const temp = await fs.mkdtemp(path.join(directory, 'receiving-'));
  try {
    for (const item of manifest) {
      const output = path.join(temp, item.path);
      await privateDir(path.dirname(output));
      const handle = await fs.open(output, 'wx', 0o600);
      try {
        let offset = 0;
        do {
          const reply = await request({ op: 'output', path: item.path, offset });
          if (!reply.ok || typeof reply.data !== 'string' || reply.data.length > CHUNK_BYTES * 2) {
            throw new Error(reply.error || 'Invalid output chunk.');
          }
          const bytes = Buffer.from(reply.data, 'base64');
          if (bytes.toString('base64') !== reply.data || (!bytes.length && offset !== item.size) || bytes.length > CHUNK_BYTES ||
              reply.next !== offset + bytes.length || reply.next > item.size ||
              reply.done !== (reply.next === item.size)) throw new Error('Partial output.');
          await handle.writeFile(bytes);
          offset = reply.next;
        } while (offset < item.size);
      } finally { await handle.close(); }
    }
    await fs.rename(temp, target);
    return target;
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}
