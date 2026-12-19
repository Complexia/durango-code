import { Worker } from 'node:worker_threads';

// Called only by the serialized async patch writer. Keep one worker warm
// during a run. Never interpolate thread data into the worker source.
const source = `
  const { parentPort } = require('node:worker_threads');
  const { createHash } = require('node:crypto');
  parentPort.on('message', (transcript) => {
    const raw = new TextEncoder().encode(JSON.stringify(transcript));
    const hash = createHash('sha256').update(raw).digest('hex');
    parentPort.postMessage({ raw, hash, bytes: raw.byteLength }, [raw.buffer]);
  });
`;
let worker = null;
let idleTimer = null;

const retire = (instance) => {
  if (worker !== instance) return;
  worker = null;
  clearTimeout(idleTimer);
  void instance.terminate().catch(() => {});
};

const serialize = (transcript) => new Promise((resolve, reject) => {
  clearTimeout(idleTimer);
  const instance = worker ??= new Worker(source, { eval: true });
  const cleanup = () => {
    clearTimeout(timeout);
    instance.off('error', failed);
    instance.off('exit', exited);
    instance.off('message', completed);
  };
  const failed = (error) => {
    cleanup();
    retire(instance);
    reject(error);
  };
  const exited = () => failed(new Error('Transcript worker exited before responding.'));
  const completed = (result) => {
    cleanup();
    instance.unref();
    idleTimer = setTimeout(() => retire(instance), 30_000);
    idleTimer.unref();
    resolve(result);
  };
  const timeout = setTimeout(() => failed(new Error('Transcript worker timed out.')), 30_000);
  instance.ref();
  instance.once('error', failed);
  instance.once('exit', exited);
  instance.once('message', completed);
  try {
    instance.postMessage(transcript);
  } catch (error) {
    failed(error);
  }
});

const estimateMcpToolResultBytes = (toolResult, remaining) => {
  if (!toolResult || typeof toolResult !== 'object') return 0;
  let total = 256;
  if (Array.isArray(toolResult.content)) {
    for (const part of toolResult.content) {
      if (total >= remaining) return total;
      if (typeof part?.text === 'string') total += part.text.length;
      else if (typeof part?.data === 'string') total += part.data.length;
      else total += 128;
    }
  }
  if (total < remaining && toolResult.structuredContent && typeof toolResult.structuredContent === 'object') {
    try {
      total += JSON.stringify(toolResult.structuredContent).length;
    } catch {}
  }
  return total;
};

// Small saves are faster inline. Prior file size also catches large tool
// results and attachments without a recursive traversal on every update.
export const prepareTranscript = async (transcript, previousBytes = 0) => {
  const limit = 256 * 1024;
  let size = previousBytes;
  if (size < limit) {
    size = transcript.messages.length * 256;
    for (const message of transcript.messages) {
      if (size >= limit) break;
      size += message?.content?.length ?? 0;
      for (const activity of message?.activities ?? []) {
        if (size >= limit) break;
        size +=
          (activity?.detail?.length ?? 0) +
          (activity?.input?.length ?? 0) +
          (activity?.output?.length ?? 0) +
          (activity?.diff?.patch?.length ?? 0) +
          (activity?.visual?.html?.length ?? 0) +
          (activity?.mcpApp?.inlineHtml?.length ?? 0) +
          128;
        if (size < limit && activity?.mcpApp?.toolResult) {
          size += estimateMcpToolResultBytes(activity.mcpApp.toolResult, limit - size);
        }
      }
    }
  }
  if (size < limit) return null;
  try {
    return await serialize(transcript);
  } catch (error) {
    console.warn('Saving transcript inline after worker failure', error);
    return null;
  }
};
