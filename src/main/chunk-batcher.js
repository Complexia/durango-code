// Micro-batcher for high-frequency streaming text chunks (`chunk` and
// `subagent-chunk`) so token-by-token provider output coalesces into ~20ms
// IPC frames without reordering against any non-chunk event (activity, done,
// error, waiting, question, etc.).

export const CHUNK_BATCH_FLUSH_MS = 20;
export const CHUNK_BATCH_MAX_CHARS = 64 * 1024;

const BATCHABLE_CHUNK_KEYS = new Set(['type', 'runId', 'threadId', 'chunk', 'subagentId', 'providerId']);

const isBatchableChunkEvent = (event) => {
  if (!event || typeof event !== 'object') return false;
  if (event.type !== 'chunk' && event.type !== 'subagent-chunk') return false;
  if (typeof event.runId !== 'string' || !event.runId) return false;
  if (typeof event.chunk !== 'string') return false;
  if (event.type === 'subagent-chunk' && (typeof event.subagentId !== 'string' || !event.subagentId)) return false;
  for (const key in event) {
    if (Object.prototype.hasOwnProperty.call(event, key) && !BATCHABLE_CHUNK_KEYS.has(key)) return false;
  }
  return true;
};

const streamKeyFor = (event) => (event.type === 'subagent-chunk' ? `subagent:${event.subagentId}` : 'chunk');

export const createAgentChunkBatcher = ({
  deliver,
  flushIntervalMs = CHUNK_BATCH_FLUSH_MS,
  maxBufferedChars = CHUNK_BATCH_MAX_CHARS,
}) => {
  // runId -> Map<streamKey, { target, baseEvent, chunks, chars }>
  const pendingByRun = new Map();
  let flushTimer = null;

  const scheduleFlush = () => {
    if (flushTimer || pendingByRun.size === 0) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushAll();
    }, flushIntervalMs);
    flushTimer.unref?.();
  };

  const clearTimerIfIdle = () => {
    if (pendingByRun.size === 0 && flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const emitEntry = (entry) => {
    const chunk = entry.chunks.length === 1 ? entry.chunks[0] : entry.chunks.join('');
    deliver(entry.target, { ...entry.baseEvent, chunk });
  };

  const flushStream = (runId, streamKey) => {
    const streams = pendingByRun.get(runId);
    if (!streams) return;
    const entry = streams.get(streamKey);
    if (!entry) return;
    streams.delete(streamKey);
    if (streams.size === 0) pendingByRun.delete(runId);
    clearTimerIfIdle();
    emitEntry(entry);
  };

  const flushRun = (runId) => {
    if (typeof runId !== 'string' || !runId) return;
    const streams = pendingByRun.get(runId);
    if (!streams) return;
    pendingByRun.delete(runId);
    clearTimerIfIdle();
    for (const entry of streams.values()) {
      emitEntry(entry);
    }
  };

  const flushAll = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (pendingByRun.size === 0) return;
    const runs = [...pendingByRun.values()];
    pendingByRun.clear();
    for (const streams of runs) {
      for (const entry of streams.values()) {
        emitEntry(entry);
      }
    }
  };

  const push = (target, rawEvent) => {
    const runId = typeof rawEvent?.runId === 'string' && rawEvent.runId ? rawEvent.runId : null;
    if (!isBatchableChunkEvent(rawEvent)) {
      if (runId) flushRun(runId);
      deliver(target, rawEvent);
      return;
    }

    const streamKey = streamKeyFor(rawEvent);
    let streams = pendingByRun.get(runId);
    let existing = streams?.get(streamKey);

    if (
      existing &&
      (existing.target !== target ||
        existing.baseEvent.threadId !== rawEvent.threadId ||
        existing.baseEvent.providerId !== rawEvent.providerId)
    ) {
      flushStream(runId, streamKey);
      streams = pendingByRun.get(runId);
      existing = undefined;
    }

    if (existing) {
      existing.chunks.push(rawEvent.chunk);
      existing.chars += rawEvent.chunk.length;
      if (existing.chars >= maxBufferedChars) {
        flushStream(runId, streamKey);
      }
      return;
    }

    if (!streams) {
      streams = new Map();
      pendingByRun.set(runId, streams);
    }
    const { chunk, ...baseEvent } = rawEvent;
    const entry = {
      target,
      baseEvent,
      chunks: [chunk],
      chars: chunk.length,
    };
    streams.set(streamKey, entry);

    if (entry.chars >= maxBufferedChars) {
      flushStream(runId, streamKey);
      return;
    }
    scheduleFlush();
  };

  return {
    push,
    flushRun,
    flushAll,
    pendingCount: () => {
      let count = 0;
      for (const streams of pendingByRun.values()) count += streams.size;
      return count;
    },
  };
};
