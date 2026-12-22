import { Worker } from 'node:worker_threads';

// Keep one worker warm for heavy off-thread transcript serialization and
// cold search-index extraction. Requests are tagged by id so concurrent
// search builds and serialized saves can share the same worker safely.
// Never interpolate thread data into the worker source.
const WORKER_THRESHOLD_BYTES = 256 * 1024;
const WORKER_IDLE_MS = 30_000;
const WORKER_REQUEST_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT_SEARCH_INDEX = 4;

const source = `
  const { parentPort } = require('node:worker_threads');
  const { createHash } = require('node:crypto');

  const NON_ASCII = /[^\\x00-\\x7f]/;
  const ACTIVITY_DETAIL_INDEX_LIMIT = 400;
  const SUBAGENT_REPORT_ACTIVITY_PREFIX = 'subagent-report:';

  const normalizeSearchText = (value) => {
    let text = String(value ?? '').toLowerCase();
    if (NON_ASCII.test(text)) text = text.normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '');
    return text
      .replace(/[^\\p{L}\\p{M}\\p{N}/_ .:-]+/gu, ' ')
      .replace(/\\s+/g, ' ')
      .trim();
  };

  const flattenText = (text) => String(text ?? '').replace(/\\s+/g, ' ').trim();

  const messageSearchText = (message) => {
    const parts = [typeof message?.content === 'string' ? message.content : ''];
    for (const activity of Array.isArray(message?.activities) ? message.activities : []) {
      if (typeof activity?.title === 'string') parts.push(activity.title);
      if (typeof activity?.detail === 'string' && activity.detail.length <= ACTIVITY_DETAIL_INDEX_LIMIT) {
        parts.push(activity.detail);
      }
      if (
        activity &&
        typeof activity === 'object' &&
        (activity.questionAnswers?.length ||
          (typeof activity.key === 'string' && activity.key.startsWith(SUBAGENT_REPORT_ACTIVITY_PREFIX))) &&
        typeof activity.output === 'string'
      ) {
        parts.push(activity.output);
      }
    }
    for (const file of Array.isArray(message?.changedFiles) ? message.changedFiles : []) {
      if (typeof file?.path === 'string') parts.push(file.path);
    }
    for (const attachment of Array.isArray(message?.attachments) ? message.attachments : []) {
      if (typeof attachment?.name === 'string') parts.push(attachment.name);
    }
    return normalizeSearchText(parts.join(' '));
  };

  parentPort.on('message', (request) => {
    const { id, op } = request;
    try {
      if (op === 'serialize') {
        const raw = new TextEncoder().encode(JSON.stringify(request.transcript));
        const hash = createHash('sha256').update(raw).digest('hex');
        parentPort.postMessage({ id, ok: true, result: { raw, hash, bytes: raw.byteLength } }, [raw.buffer]);
        return;
      }
      if (op === 'indexSearch') {
        const parsed = JSON.parse(request.raw);
        const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
        const searchLines = new Array(messages.length);
        const excerptLines = new Array(messages.length);
        for (let i = 0; i < messages.length; i += 1) {
          searchLines[i] = messageSearchText(messages[i]);
          excerptLines[i] = flattenText(messages[i]?.content);
        }
        parentPort.postMessage({
          id,
          ok: true,
          result: {
            searchText: searchLines.join('\\n'),
            excerptText: excerptLines.join('\\n'),
          },
        });
        return;
      }
      parentPort.postMessage({ id, ok: false, error: 'Unknown transcript worker operation.' });
    } catch (error) {
      parentPort.postMessage({
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
`;

let worker = null;
let idleTimer = null;
let nextRequestId = 1;
const pendingRequests = new Map();

const failAllPending = (error) => {
  for (const entry of pendingRequests.values()) {
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  pendingRequests.clear();
};

const retire = (instance, error = null) => {
  if (worker !== instance) return;
  worker = null;
  clearTimeout(idleTimer);
  idleTimer = null;
  if (error) failAllPending(error);
  void instance.terminate().catch(() => {});
};

const maybeScheduleIdle = (instance) => {
  if (worker !== instance || pendingRequests.size > 0) return;
  instance.unref();
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => retire(instance), WORKER_IDLE_MS);
  idleTimer.unref();
};

const ensureWorker = () => {
  if (worker) return worker;
  const instance = new Worker(source, { eval: true });
  worker = instance;
  instance.on('message', (response) => {
    const entry = pendingRequests.get(response?.id);
    if (!entry) return;
    pendingRequests.delete(response.id);
    clearTimeout(entry.timer);
    maybeScheduleIdle(instance);
    if (response.ok) entry.resolve(response.result);
    else entry.reject(new Error(response.error || 'Transcript worker request failed.'));
  });
  instance.on('error', (error) => {
    retire(instance, error);
  });
  instance.on('exit', () => {
    if (worker === instance) {
      retire(instance, new Error('Transcript worker exited before responding.'));
    }
  });
  return instance;
};

const dispatchWorker = (payload) =>
  new Promise((resolve, reject) => {
    clearTimeout(idleTimer);
    idleTimer = null;
    const instance = ensureWorker();
    const id = nextRequestId++;
    const timer = setTimeout(() => {
      if (!pendingRequests.delete(id)) return;
      retire(instance, new Error('Transcript worker timed out.'));
      reject(new Error('Transcript worker timed out.'));
    }, WORKER_REQUEST_TIMEOUT_MS);
    pendingRequests.set(id, { resolve, reject, timer });
    instance.ref();
    try {
      instance.postMessage({ id, ...payload });
    } catch (error) {
      pendingRequests.delete(id);
      clearTimeout(timer);
      maybeScheduleIdle(instance);
      reject(error);
    }
  });

let activeSearchIndexes = 0;
const searchIndexWaiters = [];
const withSearchIndexSlot = async (task) => {
  if (activeSearchIndexes >= MAX_CONCURRENT_SEARCH_INDEX) {
    await new Promise((resolve) => searchIndexWaiters.push(resolve));
  }
  activeSearchIndexes += 1;
  try {
    return await task();
  } finally {
    activeSearchIndexes -= 1;
    const next = searchIndexWaiters.shift();
    if (next) next();
  }
};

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
  const limit = WORKER_THRESHOLD_BYTES;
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
    return await dispatchWorker({ op: 'serialize', transcript });
  } catch (error) {
    console.warn('Saving transcript inline after worker failure', error);
    return null;
  }
};

/**
 * Off-thread search + excerpt text extraction from a large stored transcript
 * JSON string. Returns `{ searchText, excerptText }`, or `null` when small
 * enough to parse inline or if the worker fails.
 */
export const indexTranscriptSearch = async (raw) => {
  if (typeof raw !== 'string' || raw.length < WORKER_THRESHOLD_BYTES) return null;
  try {
    return await withSearchIndexSlot(() => dispatchWorker({ op: 'indexSearch', raw }));
  } catch (error) {
    console.warn('Indexing transcript search inline after worker failure', error);
    return null;
  }
};
