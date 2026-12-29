import React, { useEffect, useId, useSyncExternalStore } from 'react';
import { type Message, type Thread, type ThreadTranscript, useOrionStore } from '../store';
import {
  BODY_MATCH_WORD,
  isWordStart,
  messageSearchText,
  normalizeSearchText,
  scoreBodyToken,
  transcriptExcerpt,
} from '../thread-shell.js';
import { getThreadActivityTime } from './time';

export { normalizeSearchText };

export const THREAD_SEARCH_INDEX_REFRESH_MS = 150;

const SEARCH_BATCH = 16;

export type SearchQuery = {
  /** Distinct normalized words; every one must match for a result to count. */
  tokens: string[];
  /** The whole normalized query, rewarded when it appears verbatim. */
  phrase: string;
};

export const parseSearchQuery = (query: string): SearchQuery => {
  const phrase = normalizeSearchText(query);
  return { phrase, tokens: Array.from(new Set(phrase.split(' ').filter(Boolean))) };
};

/**
 * Loose match for short names only: the token's first letter must start a
 * word, later letters either follow on directly or start later words, so
 * "ors" finds "orion search" but not arbitrary letters scattered through text.
 */
const fuzzyNameScore = (name: string, token: string) => {
  if (token.length < 2 || name.length > 160) return 0;
  const first = token[0];
  let best = 0;
  for (let start = name.indexOf(first); start !== -1; start = name.indexOf(first, start + 1)) {
    if (!isWordStart(name, start)) continue;
    let score = 0;
    let last = start;
    let matched = true;
    for (let i = 1; i < token.length; i += 1) {
      const char = token[i];
      if (name[last + 1] === char) {
        score += 3;
        last += 1;
        continue;
      }
      let next = name.indexOf(char, last + 1);
      while (next !== -1 && !isWordStart(name, next)) next = name.indexOf(char, next + 1);
      if (next === -1) {
        matched = false;
        break;
      }
      score += 2;
      last = next;
    }
    if (matched) best = Math.max(best, score / (3 * (token.length - 1)));
  }
  return best >= 0.5 ? Math.round(12 + 23 * best) : 0;
};

/** How well one query token matches a short name (title, project): 0–100. */
export const scoreNameToken = (name: string, token: string) => {
  if (!name) return 0;
  if (name === token) return 100;
  if (name.startsWith(token)) return 85;
  let index = name.indexOf(token);
  let substring = false;
  while (index !== -1) {
    if (isWordStart(name, index)) return 70;
    substring = true;
    index = name.indexOf(token, index + 1);
  }
  // A single letter inside a word says nothing about intent.
  if (substring && token.length > 1) return 45;
  return fuzzyNameScore(name, token);
};

const recencyBonus = (activityMs: number) => {
  if (!Number.isFinite(activityMs)) return 0;
  const ageHours = Math.max(0, (Date.now() - activityMs) / (1000 * 60 * 60));
  return Math.max(0, 8 - Math.log2(ageHours + 1));
};

// Normalized transcript text per message. Messages are replaced, never
// mutated, so a streaming reply re-normalizes only the message that changed
// and every other message is reused across threads updates and reopenings.
const messageTextCache = new WeakMap<Message, string>();
const normalizedMessageText = (message: Message) => {
  let text = messageTextCache.get(message);
  if (text === undefined) {
    text = messageSearchText(message);
    messageTextCache.set(message, text);
  }
  return text;
};

// ---------------------------------------------------------------------------
// Transcripts the renderer hasn't loaded are searched in main, against the
// stored copies (thread-storage.js searchThreadBodies). Scores arrive per
// query token and are kept briefly; a revision tells searches to re-score.

const REMOTE_SCORES_TTL_MS = 30_000;
type RemoteTokenScores = { fetchedAt: number; scores: Map<string, number> };
const remoteBodyScores = new Map<string, RemoteTokenScores>();
// Main runs one scan at a time. A newer search supersedes the scan,
// rebuilding the queue from all open surfaces so none loses its tokens.
const activeSearchTokens = new Map<string, readonly string[]>();
let remoteBodyRequest: { tokens: ReadonlySet<string> } | null = null;
const remoteExcerpts = new Map<string, string | null>();
const remoteExcerptsPending = new Set<string>();
let remoteRevision = 0;
const remoteListeners = new Set<() => void>();
const bumpRemoteRevision = () => {
  remoteRevision += 1;
  for (const listener of [...remoteListeners]) listener();
};
const subscribeRemote = (listener: () => void) => {
  remoteListeners.add(listener);
  return () => {
    remoteListeners.delete(listener);
  };
};

const fresh = (entry: RemoteTokenScores | undefined, asOf: number) =>
  Boolean(entry && asOf - entry.fetchedAt < REMOTE_SCORES_TTL_MS);

const missingRemoteTokens = (asOf: number) => {
  const missing = new Set<string>();
  for (const tokens of activeSearchTokens.values()) {
    // Main doesn't score tokens over 200 characters (a pasted path or URL).
    for (const token of tokens) {
      if (token.length >= 2 && token.length <= 200 && !fresh(remoteBodyScores.get(token), asOf)) missing.add(token);
    }
  }
  return [...missing];
};

// A slow scan can outlive the cache TTL. Keep a single freshness cutoff
// throughout pagination so later pages cannot invalidate earlier pages.
const sendRemoteBodyRequest = (retryIfSupersededElsewhere = true, asOf = Date.now()) => {
  const wanted = missingRemoteTokens(asOf).slice(0, SEARCH_BATCH);
  if (wanted.length === 0 || typeof window === 'undefined' || !window.orion?.searchThreads) return;
  // Other active searches may need additional pages after this one.
  if (remoteBodyRequest && wanted.every((token) => remoteBodyRequest!.tokens.has(token))) return;
  const request = { tokens: new Set(wanted) };
  remoteBodyRequest = request;
  void window.orion
    .searchThreads({ tokens: wanted })
    .then((result) => {
      if (!result?.ok || !result.scores) {
        // Superseded by a scan this renderer didn't ask for (only possible
        // when it is still the newest request): ask once more.
        if (result && 'superseded' in result && remoteBodyRequest === request && retryIfSupersededElsewhere) {
          remoteBodyRequest = null;
          sendRemoteBodyRequest(false, asOf);
        }
        return;
      }
      // Scores are aligned with the tokens main actually scored (it skips
      // over-long ones and keeps at most 16): record those, and nothing — not
      // even "no match" — for tokens it didn't score.
      const scored = Array.isArray(result.tokens) ? result.tokens.filter((token) => request.tokens.has(token)) : [];
      const fetchedAt = Date.now();
      const byToken = scored.map(() => new Map<string, number>());
      const position = new Map((result.tokens ?? []).map((token, index) => [token, index]));
      for (const [threadId, scores] of Object.entries(result.scores)) {
        scored.forEach((token, index) => {
          const score = scores[position.get(token)!];
          if (score > 0) byToken[index].set(threadId, score);
        });
      }
      scored.forEach((token, index) => remoteBodyScores.set(token, { fetchedAt, scores: byToken[index] }));
      if (remoteBodyScores.size > 128) {
        const active = new Set([...activeSearchTokens.values()].flat());
        for (const token of remoteBodyScores.keys()) {
          if (remoteBodyScores.size <= 128) break;
          if (!active.has(token)) remoteBodyScores.delete(token);
        }
      }
      bumpRemoteRevision();
      // Continue only when main completed this entire page. Skipped tokens
      // must not cause an automatic retry loop.
      if (remoteBodyRequest === request && scored.length === SEARCH_BATCH) {
        remoteBodyRequest = null;
        sendRemoteBodyRequest(true, asOf);
      }
    })
    .catch(() => {})
    .finally(() => {
      if (remoteBodyRequest === request) remoteBodyRequest = null;
    });
};

/**
 * The transcript scores search `searchId` needs for `tokens`, asked of main
 * for any it hasn't answered recently (together with what other open
 * searches still lack).
 */
export const requestRemoteBodyScores = (tokens: readonly string[], searchId = 'default') => {
  activeSearchTokens.set(searchId, tokens);
  sendRemoteBodyRequest();
};

/** A search that closed no longer needs its tokens. */
export const releaseRemoteBodyScores = (searchId = 'default') => {
  activeSearchTokens.delete(searchId);
};

const excerptKey = (threadId: string, tokens: readonly string[]) => `${threadId}\u0000${tokens.join(' ')}`;

/** Ask main for search-result excerpts of threads whose transcript isn't loaded. */
export const requestRemoteExcerpts = (items: Array<{ threadId: string; tokens: string[] }>) => {
  if (items.length > 100) {
    for (let index = 0; index < items.length; index += 100) requestRemoteExcerpts(items.slice(index, index + 100));
    return;
  }
  const wanted = items.filter((item) => {
    const key = excerptKey(item.threadId, item.tokens);
    return !remoteExcerpts.has(key) && !remoteExcerptsPending.has(key);
  });
  if (wanted.length === 0 || typeof window === 'undefined' || !window.orion?.threadSearchExcerpts) return;
  const keys = wanted.map((item) => excerptKey(item.threadId, item.tokens));
  for (const key of keys) remoteExcerptsPending.add(key);
  void window.orion
    .threadSearchExcerpts({ items: wanted.map((item) => ({ id: item.threadId, tokens: item.tokens })) })
    .then((result) => {
      if (!result?.ok || !result.excerpts) return;
      wanted.forEach((item, index) => remoteExcerpts.set(keys[index], result.excerpts![item.threadId] ?? null));
      // Bounded: excerpts are only for what a result list shows.
      while (remoteExcerpts.size > 500) remoteExcerpts.delete(remoteExcerpts.keys().next().value!);
      bumpRemoteRevision();
    })
    .catch(() => {})
    .finally(() => {
      for (const key of keys) remoteExcerptsPending.delete(key);
    });
};

/**
 * Re-renders when main answers a transcript search, and asks it about
 * `tokens`. Searches pass the result to their memos so they re-score.
 */
const noSearchSubscription = () => () => {};
export const useRemoteThreadSearch = (tokens: readonly string[], enabled = true) => {
  const revision = useSyncExternalStore(enabled ? subscribeRemote : noSearchSubscription, () => remoteRevision, () => remoteRevision);
  const searchId = useId();
  const key = tokens.join(' ');
  useEffect(() => {
    if (enabled) requestRemoteBodyScores(tokens, searchId);
    else releaseRemoteBodyScores(searchId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key, searchId]);
  useEffect(() => () => releaseRemoteBodyScores(searchId), [searchId]);
  return revision;
};

export type ThreadSearchEntry = {
  thread: Thread;
  projectName: string;
  projectPath: string;
  title: string;
  project: string;
  /** Path, model and status: matched like transcript text, at half weight. */
  meta: string;
  /** The loaded transcript's messages, when it is loaded. */
  messages: Message[] | null;
  /**
   * Normalized text per message, index-aligned with `messages`. Null when the
   * transcript isn't loaded: main scores it then (requestRemoteBodyScores).
   */
  body: string[] | null;
};

type CachedThreadSearchEntry = {
  projectName: string;
  projectPath: string;
  entry: ThreadSearchEntry;
};

// Shared by every search surface (sidebar, composer @-mentions) and kept
// across opens, so an unchanged thread is never indexed twice.
const threadEntryCache = new WeakMap<ThreadTranscript, CachedThreadSearchEntry>();

// Recent results need metadata and one excerpt, not a transcript index.
export const buildThreadSearchSummary = (
  thread: Thread,
  projectName: string,
  projectPath: string
): ThreadSearchEntry => ({
  thread,
  projectName,
  projectPath,
  title: normalizeSearchText(thread.title),
  project: normalizeSearchText(projectName),
  meta: normalizeSearchText(`${projectPath} ${thread.modelId} ${thread.status}`),
  messages: useOrionStore.getState().transcripts?.[thread.id]?.messages ?? null,
  body: null,
});

export const getThreadSearchEntry = (
  thread: Thread,
  projectName: string,
  projectPath: string
): ThreadSearchEntry => {
  const transcript = useOrionStore.getState().transcripts?.[thread.id];
  const cached = transcript && threadEntryCache.get(transcript);
  if (
    cached &&
    cached.projectName === projectName &&
    cached.projectPath === projectPath &&
    cached.entry.thread === thread
  ) {
    return cached.entry;
  }
  const entry: ThreadSearchEntry = {
    ...buildThreadSearchSummary(thread, projectName, projectPath),
    messages: transcript?.messages ?? null,
    body: transcript ? transcript.messages.map(normalizedMessageText) : null,
  };
  if (transcript) threadEntryCache.set(transcript, { projectName, projectPath, entry });
  return entry;
};

// A loaded transcript is scored here (it may hold unsaved output); any other
// from main's answer, 0 until it arrives.
const bodyTokenScore = (entry: ThreadSearchEntry, token: string) => {
  if (entry.body) return scoreBodyToken(entry.body, token);
  return remoteBodyScores.get(token)?.scores.get(entry.thread.id) ?? 0;
};

export const scoreThreadSearchEntry = (entry: ThreadSearchEntry, query: string | SearchQuery) => {
  const { tokens, phrase } = typeof query === 'string' ? parseSearchQuery(query) : query;
  if (tokens.length === 0) return 0;

  let score = 0;
  for (const token of tokens) {
    let best = Math.max(
      scoreNameToken(entry.title, token),
      scoreNameToken(entry.project, token) * 0.4
    );
    if (best < BODY_MATCH_WORD) {
      best = Math.max(best, bodyTokenScore(entry, token), scoreBodyToken([entry.meta], token) * 0.5);
    }
    // Every word has to land somewhere, or the thread isn't a match.
    if (best === 0) return 0;
    score += best;
  }
  if (tokens.length > 1 && entry.title.includes(phrase)) score += 40;
  return score + recencyBonus(getThreadActivityTime(entry.thread).getTime());
};

export const compareThreadSearchResults = (
  a: { score: number; entry: ThreadSearchEntry },
  b: { score: number; entry: ThreadSearchEntry }
) => b.score - a.score ||
  getThreadActivityTime(b.entry.thread).getTime() - getThreadActivityTime(a.entry.thread).getTime();

// The words a result's excerpt looks for: those its title doesn't explain.
const excerptTokens = (entry: ThreadSearchEntry, query: SearchQuery) =>
  query.tokens.filter((token) => token.length > 1 && !entry.title.includes(token));

/**
 * The line under a result: where the transcript matched a word the title
 * didn't explain (the most recent mention), else the newest message. From
 * main for transcripts that aren't loaded (requestRemoteExcerpts), the
 * project path until it answers.
 */
export const getThreadSearchExcerpt = (entry: ThreadSearchEntry, query: SearchQuery) => {
  const tokens = excerptTokens(entry, query);
  if (entry.messages) {
    return transcriptExcerpt(entry.messages, tokens, entry.body ?? undefined) ?? entry.projectPath;
  }
  return remoteExcerpts.get(excerptKey(entry.thread.id, tokens)) ?? entry.projectPath;
};

export const requestExcerptsFor = (entries: ThreadSearchEntry[], query: SearchQuery) =>
  requestRemoteExcerpts(
    entries
      .filter((entry) => !entry.messages)
      .map((entry) => ({ threadId: entry.thread.id, tokens: excerptTokens(entry, query) }))
  );

/** Wraps each occurrence of a query word in <mark>. */
export const highlightMatches = (text: string, tokens: readonly string[]): React.ReactNode => {
  if (!text || tokens.length === 0) return text;
  const lower = text.toLowerCase();
  const ranges: Array<[number, number]> = [];
  for (const token of tokens) {
    if (!token) continue;
    for (let index = lower.indexOf(token); index !== -1 && ranges.length < 24; index = lower.indexOf(token, index + token.length)) {
      if (token.length > 1 || isWordStart(lower, index)) ranges.push([index, index + token.length]);
    }
  }
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (end <= cursor) continue;
    const from = Math.max(start, cursor);
    if (from > cursor) nodes.push(text.slice(cursor, from));
    nodes.push(
      <mark key={from} className="search-hit">
        {text.slice(from, end)}
      </mark>
    );
    cursor = end;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
};

let lastWarmup = 0;
// Use WeakRef so warmup cache invalidation never strongly retains evicted
// transcripts or deleted threads in memory.
let lastWarmThreadsRef: WeakRef<object> | null = null;
let lastWarmTranscriptsRef: WeakRef<object> | null = null;

/**
 * Get transcript search ready before the first keystroke (hover, focus):
 * main loads its search texts, building any that are missing.
 */
export const warmSearchIndex = () => {
  const now = Date.now();
  // Hover and focus can arrive together; main keeps the texts a while anyway.
  if (now - lastWarmup < REMOTE_SCORES_TTL_MS) return;
  lastWarmup = now;
  // Only drop cached remote scores/excerpts when thread or transcript state
  // actually changed since the last warmup.
  const state = useOrionStore.getState();
  if (
    state.threads !== lastWarmThreadsRef?.deref() ||
    state.transcripts !== lastWarmTranscriptsRef?.deref()
  ) {
    lastWarmThreadsRef = new WeakRef(state.threads);
    lastWarmTranscriptsRef = new WeakRef(state.transcripts);
    remoteBodyScores.clear();
    remoteExcerpts.clear();
  }
  void window.orion?.warmThreadSearch?.().catch(() => {});
};
