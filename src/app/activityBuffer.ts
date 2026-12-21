import type { AgentActivity } from '../store';
import { measureDesktop, perfStart } from './desktopPerformance';

export type ActivityInput = Omit<AgentActivity, 'id' | 'ts'>;

/** Upper bound on accumulated streaming activity `detail` (e.g. thought reasoning). */
export const MAX_ACTIVITY_DETAIL_CHARS = 32 * 1024;
export const ACTIVITY_DETAIL_TRUNCATED = '…[Earlier detail truncated]\n\n';

const sliceTailUtf16Safe = (text: string, maxChars: number): string => {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff && start < text.length) {
    start += 1;
  }
  return text.slice(start);
};

/** Keeps the newest tail of an activity detail string within `limit` chars (UTF-16 safe). */
export const clampActivityDetailTail = (
  text: string,
  limit = MAX_ACTIVITY_DETAIL_CHARS
): string => {
  if (text.length <= limit) return text;
  if (limit <= ACTIVITY_DETAIL_TRUNCATED.length) {
    return sliceTailUtf16Safe(text, limit);
  }
  const body = text.startsWith(ACTIVITY_DETAIL_TRUNCATED)
    ? text.slice(ACTIVITY_DETAIL_TRUNCATED.length)
    : text;
  const budget = limit - ACTIVITY_DETAIL_TRUNCATED.length;
  return `${ACTIVITY_DETAIL_TRUNCATED}${sliceTailUtf16Safe(body, budget)}`;
};

/** Appends a streaming `detailDelta` onto `existing` while capping total length to the newest tail. */
export const appendBoundedActivityDetail = (
  existing: string | undefined,
  delta: string,
  limit = MAX_ACTIVITY_DETAIL_CHARS
): string => {
  const base = existing ?? '';
  if (!delta) return base.length > limit ? clampActivityDetailTail(base, limit) : base;
  if (base.length + delta.length <= limit) return `${base}${delta}`;
  const budget = limit - ACTIVITY_DETAIL_TRUNCATED.length;
  if (budget > 0 && delta.length >= budget) {
    if (delta.startsWith(ACTIVITY_DETAIL_TRUNCATED) && delta.length <= limit) return delta;
    const body = delta.startsWith(ACTIVITY_DETAIL_TRUNCATED)
      ? delta.slice(ACTIVITY_DETAIL_TRUNCATED.length)
      : delta;
    return `${ACTIVITY_DETAIL_TRUNCATED}${sliceTailUtf16Safe(body, budget)}`;
  }
  return clampActivityDetailTail(`${base}${delta}`, limit);
};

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
    merged.detail =
      merged.type === 'thought' && next.detail.length > MAX_ACTIVITY_DETAIL_CHARS
        ? clampActivityDetailTail(next.detail)
        : next.detail;
    delete merged.detailDelta;
  } else if (next.detailDelta !== undefined) {
    if (next.detail !== undefined) {
      merged.detail = appendBoundedActivityDetail(next.detail, next.detailDelta);
      delete merged.detailDelta;
    } else if (prev.detail !== undefined && prev.detailDelta === undefined) {
      merged.detail = appendBoundedActivityDetail(prev.detail, next.detailDelta);
    } else {
      merged.detailDelta = appendBoundedActivityDetail(prev.detailDelta, next.detailDelta);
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
