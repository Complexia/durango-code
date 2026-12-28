import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

// Handy's Apache-2.0 conversion of Cohere Transcribe 2 Nano, Q8_0.
// Pinned to the catalog revision and digest, never a mutable branch.
const name = 'cohere-transcribe-2.0-nano-Q8_0.gguf';
const url = 'https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf/resolve/e964315c3683c5c767418452ccce0819f455ac11/' + name;
const bytes = 527797280;
const digest = '2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89';
export const modelFile = dir => path.join(dir, 'speech', name);
export const installed = async file => (await stat(file).catch(() => null))?.size === bytes;

export async function installModel(file, signal, progress) {
  if (await installed(file)) return;
  await mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID();
  try {
    const res = await fetch(url, { signal });
    if (!res.ok || !res.body) throw new Error('Download failed');
    const hash = createHash('sha256');
    let size = 0;
    let percent = -1;
    await pipeline(res.body, async function* (source) {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > bytes) throw new Error('Invalid download size');
        hash.update(chunk);
        const next = Math.floor(100 * size / bytes);
        if (percent !== next) progress(percent = next);
        yield chunk;
      }
    }, createWriteStream(temp, { flags: 'wx' }), { signal });
    if (size !== bytes || hash.digest('hex') !== digest) throw new Error('Invalid model');
    signal.throwIfAborted();
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

export function transcribeLocal(fork, entry, file, pcm, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = fork(entry, [], { serviceName: 'Durango Dictation', stdio: 'ignore' });
    const fail = () => reject(new Error('On-device transcription stopped.'));
    const cancel = () => { child.kill(); fail(); };
    signal.addEventListener('abort', cancel, { once: true });
    child.once('exit', () => {
      signal.removeEventListener('abort', cancel);
      fail();
    });
    child.once('message', result => {
      if (typeof result?.text === 'string') resolve(result.text);
      else fail();
      child.kill();
    });
    child.once('spawn', () => child.postMessage({ file, pcm }));
  });
}
