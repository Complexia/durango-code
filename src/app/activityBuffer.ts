import type { AgentActivity } from '../store';
import { measureDesktop, perfStart } from './desktopPerformance';

export type ActivityInput = Omit<AgentActivity, 'id' | 'ts'>;

export type BufferedActivityEntry = {
  threadId: string;
  messageId: string;
  activity: ActivityInput;
};

const entryKey = (threadId: string, messageId: string, key: string) =>
  `${threadId}\u0000${messageId}\u0000${key}`;

const messagePrefix = (threadId: string, messageId: string) =>
  `${threadId}\u0000${messageId}\u0000`;

/**
 * Activities that represent terminal states, permission waits, standalone cards,
 * unkeyed steps, or brand-new non-delta step transitions must flush immediately
 * instead of sitting in the 60ms coalescing window.
 */
export const isImmediateActivity = (
  activity: ActivityInput,
  hasExistingKey: boolean
): boolean => {
  if (!activity.key) return true;
  if (
    activity.status === 'done' ||
    activity.status === 'error' ||
    activity.status === 'waiting' ||
    activity.exitCode !== undefined ||
    activity.type === 'error'
  ) {
    return true;
  }
  if (activity.visual || activity.mcpApp || activity.theme) return true;
  if (!activity.detailDelta && !hasExistingKey) return true;
  return false;
};

/**
 * Coalesces two keyed updates for the same activity, matching store.ts's
 * `addActivityToThreadMessage` merge semantics (defined fields overwrite;
 * `detailDelta` appends cleanly onto buffered `detail` or `detailDelta`).
 */
export const mergeBufferedActivity = (
  prev: ActivityInput,
  next: ActivityInput
): ActivityInput => {
  const merged: ActivityInput = { ...prev };
  for (const [field, value] of Object.entries(next)) {
    if (field === 'detail' || field === 'detailDelta' || value === undefined) continue;
    (merged as Record<string, unknown>)[field] = value;
  }

  if (next.detail !== undefined && next.detailDelta === undefined) {
    merged.detail = next.detail;
    delete merged.detailDelta;
  } else if (next.detailDelta !== undefined) {
    if (next.detail !== undefined) {
      merged.detail = next.detail;
      merged.detailDelta = `${prev.detailDelta ?? ''}${next.detailDelta}`;
    } else if (prev.detail !== undefined && prev.detailDelta === undefined) {
      merged.detail = `${prev.detail}${next.detailDelta}`;
    } else {
      merged.detailDelta = `${prev.detailDelta ?? ''}${next.detailDelta}`;
    }
  }

  return merged;
};

/**
 * Ref-backed coalescing buffer for high-frequency streaming activity updates
 * (e.g. thought `detailDelta` streams and keyed live tool output updates).
 * Flushed on the same ~60ms cadence as text `chunkBuffers`, and synchronously
 * drained on terminal transitions, rich cards, or text/activity interleaving.
 */
export class ActivityStreamBuffer {
  private entries = new Map<string, BufferedActivityEntry>();

  get size(): number {
    return this.entries.size;
  }

  hasKey(threadId: string, messageId: string, key: string): boolean {
    return this.entries.has(entryKey(threadId, messageId, key));
  }

  hasPendingForMessage(threadId: string, messageId: string): boolean {
    if (this.entries.size === 0) return false;
    const prefix = messagePrefix(threadId, messageId);
    for (const mapKey of this.entries.keys()) {
      if (mapKey.startsWith(prefix)) return true;
    }
    return false;
  }

  /**
   * Accepts an incoming activity update.
   * - Returns `null` when the update was coalesced into the buffer (caller
   *   should ensure a flush timer is scheduled).
   * - Returns an ordered list of entries to apply synchronously when the
   *   update requires immediate flushing.
   */
  push(
    threadId: string,
    messageId: string,
    activity: ActivityInput,
    hasExistingKeyInStore: boolean
  ): BufferedActivityEntry[] | null {
    const key = activity.key;
    const bufferedKey = key ? entryKey(threadId, messageId, key) : null;
    const existingBuffered = bufferedKey ? this.entries.get(bufferedKey) : undefined;
    const hasExisting = hasExistingKeyInStore || Boolean(existingBuffered);

    if (!isImmediateActivity(activity, hasExisting) && bufferedKey) {
      if (existingBuffered) {
        existingBuffered.activity = mergeBufferedActivity(existingBuffered.activity, activity);
      } else {
        this.entries.set(bufferedKey, { threadId, messageId, activity });
      }
      return null;
    }

    if (existingBuffered && bufferedKey) {
      existingBuffered.activity = mergeBufferedActivity(existingBuffered.activity, activity);
      return this.drainMessage(threadId, messageId);
    }

    const pending = this.drainMessage(threadId, messageId);
    pending.push({ threadId, messageId, activity });
    return pending;
  }

  drainMessage(threadId: string, messageId: string): BufferedActivityEntry[] {
    if (this.entries.size === 0) return [];
    const prefix = messagePrefix(threadId, messageId);
    const out: BufferedActivityEntry[] = [];
    for (const [mapKey, entry] of this.entries) {
      if (mapKey.startsWith(prefix)) {
        out.push(entry);
        this.entries.delete(mapKey);
      }
    }
    return out;
  }

  drainAll(): BufferedActivityEntry[] {
    if (this.entries.size === 0) return [];
    const out = Array.from(this.entries.values());
    this.entries.clear();
    return out;
  }
}

// A large message is expensive to render. Give it a slower cadence without
// making another pane or a newly started turn wait behind its timer.
export const chunkFlushDelay = (length: number) =>
  length < 128_000 ? 60 : length < 512_000 ? 250 : length < 2_000_000 ? 600 : 1500;

export class MessageChunkBuffer {
  private pending = new Map<string, { text: string; timer: number; deliver: () => void }>();

  constructor(
    private readonly append: (threadId: string, messageId: string, text: string) => void,
    private readonly length: (threadId: string, messageId: string) => number,
    private readonly visible: (threadId: string) => boolean
  ) {}

  push(threadId: string, messageId: string, chunk: string) {
    const key = messagePrefix(threadId, messageId);
    const current = this.pending.get(key);
    if (current) {
      current.text += chunk;
      return;
    }
    const delay = Math.max(this.visible(threadId) ? 0 : 120, chunkFlushDelay(this.length(threadId, messageId) + chunk.length));
    const deliver = () => {
      const entry = this.pending.get(key);
      if (entry?.deliver !== deliver) return;
      this.pending.delete(key);
      window.clearTimeout(entry.timer);
      const flushStart = perfStart();
      this.append(threadId, messageId, entry.text);
      measureDesktop('chunk-flush', flushStart);
    };
    this.pending.set(key, { text: chunk, timer: window.setTimeout(deliver, delay), deliver });
  }

  flushMessage(threadId: string, messageId: string) {
    this.pending.get(messagePrefix(threadId, messageId))?.deliver();
  }

  dropMessage(threadId: string, messageId: string) {
    const key = messagePrefix(threadId, messageId);
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    window.clearTimeout(entry.timer);
  }

  flushAll() {
    for (const entry of [...this.pending.values()]) entry.deliver();
  }
}
