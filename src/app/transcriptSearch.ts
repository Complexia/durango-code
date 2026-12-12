import { perfStart, measureDesktop } from './desktopPerformance';
import type { Message } from '../store';

export type TranscriptMatch = {
  messageId: string;
  messageIndex: number;
  activityId?: string;
  role: Message['role'];
  /** Number of occurrences of the query inside this message. */
  occurrences: number;
  /** Short single-line excerpt around the first occurrence. */
  snippet: string;
};

export type TranscriptSearchResult = {
  matches: TranscriptMatch[];
  totalOccurrences: number;
};

export type TurnOutlineEntry = {
  messageId: string;
  messageIndex: number;
  turnNumber: number;
  preview: string;
  ts: string;
};

/** Collects searchable text from a message (content, error, and activity details/output). */
export const messageTranscriptSearchableText = (message: Message): string => {
  const parts: string[] = [];
  if (message.content) parts.push(message.content);
  if (message.error) parts.push(message.error);
  if (message.statusText) parts.push(message.statusText);
  if (message.activities?.length) {
    for (const activity of message.activities) {
      if (activity.title) parts.push(activity.title);
      if (activity.detail) parts.push(activity.detail);
      if (activity.diff?.path) parts.push(activity.diff.path);
      if (activity.output) parts.push(activity.output);
    }
  }
  return parts.join('\n');
};

const buildSnippet = (text: string, matchIndex: number, queryLength: number): string => {
  const start = Math.max(0, matchIndex - 32);
  const end = Math.min(text.length, matchIndex + queryLength + 56);
  const raw = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${raw}${end < text.length ? '…' : ''}`;
};

// Stream updates replace the live message. Keep only a small result for
// the last query per immutable message, never a copy of the full text.
const matchCache = new WeakMap<Message, { query: string; match: TranscriptMatch | null }>();
const outlineCache = new WeakMap<Message, TurnOutlineEntry>();

/**
 * Searches across ALL loaded messages in a thread (including turns outside the
 * currently rendered transcript window).
 */
export const findTranscriptMatches = (
  messages: readonly Message[],
  rawQuery: string
): TranscriptSearchResult => {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return { matches: [], totalOccurrences: 0 };

  const startTime = perfStart();
  const matches: TranscriptMatch[] = [];
  let totalOccurrences = 0;

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const cached = matchCache.get(message);
    if (cached?.query === query) {
      if (cached.match) {
        totalOccurrences += cached.match.occurrences;
        matches.push(cached.match.messageIndex === index ? cached.match : { ...cached.match, messageIndex: index });
      }
      continue;
    }
    const text = messageTranscriptSearchableText(message);
    if (!text) continue;
    const lower = text.toLowerCase();
    const firstIdx = lower.indexOf(query);
    if (firstIdx === -1) {
      matchCache.set(message, { query, match: null });
      continue;
    }

    let count = 0;
    let cursor = firstIdx;
    while (cursor !== -1) {
      count += 1;
      cursor = lower.indexOf(query, cursor + query.length);
    }
    totalOccurrences += count;
    const activityId = message.activities?.find((activity) =>
      [activity.title, activity.detail, activity.diff?.path, activity.output].some((s) => s?.toLowerCase().includes(query))
    )?.id;
    const match = {
      activityId,
      messageId: message.id,
      messageIndex: index,
      role: message.role,
      occurrences: count,
      snippet: buildSnippet(text, firstIdx, query.length),
    };
    matchCache.set(message, { query, match });
    matches.push(match);
  }

  measureDesktop('find', startTime);
  return { matches, totalOccurrences };
};

/**
 * Computes the new `windowStartId` needed to reveal `targetMessageIndex` when
 * it lies above the currently mounted transcript window. Returns `null` if the
 * target is already inside the current window (no expansion needed).
 */
export const computeExpandedWindowStartId = (
  messages: readonly Message[],
  currentWindowStart: number,
  targetMessageIndex: number,
  contextBefore = 2
): string | null => {
  if (targetMessageIndex < 0 || targetMessageIndex >= messages.length) return null;
  if (targetMessageIndex >= currentWindowStart) return null;
  const nextStart = Math.max(0, targetMessageIndex - contextBefore);
  return messages[nextStart]?.id ?? null;
};

/** Extracts user turns for the thread's turn-jump outline popover. */
export const extractTurnOutline = (messages: readonly Message[]): TurnOutlineEntry[] => {
  const entries: TurnOutlineEntry[] = [];
  let turnNumber = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== 'user') continue;
    turnNumber += 1;
    const cached = outlineCache.get(message);
    if (cached && cached.messageIndex === index && cached.turnNumber === turnNumber) {
      entries.push(cached);
      continue;
    }
    const normalized = message.content.replace(/\s+/g, ' ').trim();
    const attachmentSummary =
      !normalized && message.attachments?.length
        ? `[${message.attachments.length} attachment${message.attachments.length === 1 ? '' : 's'}]`
        : '';
    const base = normalized || attachmentSummary || '(empty prompt)';
    const preview = base.length > 96 ? `${base.slice(0, 95)}…` : base;
    const entry = {
      messageId: message.id,
      messageIndex: index,
      turnNumber,
      preview,
      ts: message.ts,
    };
    outlineCache.set(message, entry);
    entries.push(entry);
  }
  return entries;
};

/** Formats a thread's transcript as clean, shareable Markdown. */
export const formatThreadAsMarkdown = (
  thread: { title: string; modelId?: string; messages: readonly Message[] },
  options?: { projectName?: string | null }
): string => {
  const lines: string[] = [];
  lines.push(`# ${thread.title || 'Untitled thread'}`);
  const meta: string[] = [];
  if (options?.projectName) meta.push(`Project: ${options.projectName}`);
  if (thread.modelId) meta.push(`Model: ${thread.modelId}`);
  if (meta.length > 0) {
    lines.push('');
    lines.push(`_${meta.join(' · ')}_`);
  }

  for (const message of thread.messages) {
    if (message.kind === 'claude-background-intervention') continue;
    const heading =
      message.role === 'user'
        ? '## User'
        : message.role === 'agent'
          ? '## Assistant'
          : '## System';
    const bodyParts: string[] = [];
    const trimmed = message.content.trim();
    if (trimmed) bodyParts.push(trimmed);
    if (message.attachments?.length) {
      const names = message.attachments.map((att) => `\`${att.name}\``).join(', ');
      bodyParts.push(`_Attachments: ${names}_`);
    }
    if (message.error) {
      bodyParts.push(`> **Error:** ${message.error}`);
    }
    if (bodyParts.length === 0) continue;
    lines.push('');
    lines.push(heading);
    lines.push('');
    lines.push(bodyParts.join('\n\n'));
  }

  return `${lines.join('\n')}\n`;
};

export const sanitizeExportFilename = (title: string): string => {
  const cleaned = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `${cleaned || 'thread'}.md`;
};
