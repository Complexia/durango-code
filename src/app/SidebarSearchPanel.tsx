import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquare, Search } from 'lucide-react';
import { type Project, useOrionStore } from '../store';
import { BODY_MATCH_WORD, normalizeSearchText, scoreBodyToken } from '../thread-shell.js';
import { ProjectIcon } from './ProjectIcon';
import { formatShortTime, getThreadActivityTime } from './time';
import {
  THREAD_SEARCH_INDEX_REFRESH_MS,
  buildThreadSearchSummary,
  compareThreadSearchResults,
  getThreadSearchEntry,
  getThreadSearchExcerpt,
  highlightMatches,
  parseSearchQuery,
  requestExcerptsFor,
  scoreNameToken,
  scoreThreadSearchEntry,
  useRemoteThreadSearch,
  type SearchQuery,
  type ThreadSearchEntry,
} from './threadSearch';

const RECENT_THREAD_LIMIT = 12;
const RESULT_LIMIT = 50;

const recencyBonus = (activityMs: number) => {
  if (!Number.isFinite(activityMs)) return 0;
  const ageHours = Math.max(0, (Date.now() - activityMs) / (1000 * 60 * 60));
  return Math.max(0, 8 - Math.log2(ageHours + 1));
};

type ProjectSearchEntry = { project: Project; name: string; folder: string; path: string };

const buildProjectSearchEntry = (project: Project): ProjectSearchEntry => {
  const path = normalizeSearchText(project.path);
  return {
    project,
    name: normalizeSearchText(project.name),
    folder: path.slice(path.lastIndexOf('/') + 1),
    path,
  };
};

// Projects are what the user names when they type a bare name, so a
// name hit ranks them just above a thread whose title matches equally well.
const ENTITY_NAME_WEIGHT = 1.15;

const scoreProjectSearchEntry = (entry: ProjectSearchEntry, query: SearchQuery, activityMs: number) => {
  let score = 0;
  for (const token of query.tokens) {
    let best = Math.max(
      scoreNameToken(entry.name, token) * ENTITY_NAME_WEIGHT,
      scoreNameToken(entry.folder, token) * 0.9
    );
    if (best < BODY_MATCH_WORD) best = Math.max(best, scoreBodyToken([entry.path], token));
    if (best === 0) return 0;
    score += best;
  }
  if (query.tokens.length > 1 && entry.name.includes(query.phrase)) score += 40;
  return score + recencyBonus(activityMs);
};

type SearchResult =
  | { kind: 'project'; key: string; score: number; project: Project; threadCount: number }
  | { kind: 'thread'; key: string; score: number; entry: ThreadSearchEntry };

const projectNameFor = (project: Project | undefined) => project?.name ?? 'Unknown project';

/**
 * Keeps the index a step behind the store while it is streaming: a running
 * agent replaces its transcript on every chunk, and re-scoring that often
 * would compete with the typing it is meant to serve.
 */
const useThrottledThreads = () => {
  const threads = useOrionStore((state) => state.threads);
  const transcripts = useOrionStore((state) => state.transcripts);
  const latestRef = useRef({ threads, transcripts });
  const [indexed, setIndexed] = useState(latestRef.current);
  const timerRef = useRef<number | null>(null);

  latestRef.current = { threads, transcripts };
  useEffect(() => {
    if ((threads === indexed.threads && transcripts === indexed.transcripts) || timerRef.current !== null) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setIndexed(latestRef.current);
    }, THREAD_SEARCH_INDEX_REFRESH_MS);
  }, [indexed, threads, transcripts]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    []
  );

  return indexed;
};

export type SidebarSearchPanelProps = {
  projects: Project[];
  onSelectThread: (threadId: string) => void;
  onOpenThreadInSplit?: (threadId: string) => void;
  onSelectProject: (projectId: string) => void;
};

/**
 * The sidebar search popover: input, keyboard navigation and ranked results
 * across projects and threads. It owns its query, so typing re-renders
 * only this panel rather than the application shell, and it is mounted only
 * while open, so live transcript changes cost nothing while search is closed.
 */
export const SidebarSearchPanel = React.memo(function SidebarSearchPanel({
  projects,
  onSelectThread,
  onOpenThreadInSplit,
  onSelectProject,
}: SidebarSearchPanelProps) {
  const [query, setQuery] = useState('');
  // Scoring runs against the deferred copy, so the input never waits on it.
  const deferredQuery = useDeferredValue(query);
  const { threads, transcripts } = useThrottledThreads();
  const [activeIndex, setActiveIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const parsedQuery = useMemo(() => parseSearchQuery(deferredQuery), [deferredQuery]);
  const hasQuery = parsedQuery.tokens.length > 0;
  // Bumped when main answers for the transcripts that aren't loaded.
  const remoteRevision = useRemoteThreadSearch(parsedQuery.tokens);

  const projectById = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects]);

  // Per project: newest thread activity (for recency) and thread count.
  const threadStats = useMemo(() => {
    const stats = new Map<string, { activityMs: number; count: number }>();
    const bump = (key: string, activityMs: number) => {
      const current = stats.get(key);
      if (current) {
        current.count += 1;
        if (activityMs > current.activityMs) current.activityMs = activityMs;
      } else {
        stats.set(key, { activityMs, count: 1 });
      }
    };
    for (const thread of threads) {
      const activityMs = getThreadActivityTime(thread).getTime();
      bump(`project:${thread.projectId}`, activityMs);
    }
    return stats;
  }, [threads]);

  const projectEntries = useMemo(() => projects.map(buildProjectSearchEntry), [projects]);

  const threadEntries = useMemo(() => {
    const candidates = hasQuery
      ? threads
      : threads
          .slice()
          .sort((a, b) => getThreadActivityTime(b).getTime() - getThreadActivityTime(a).getTime())
          .slice(0, RECENT_THREAD_LIMIT);
    const buildEntry = hasQuery ? getThreadSearchEntry : buildThreadSearchSummary;
    return candidates.map((thread) => {
      const project = projectById.get(thread.projectId);
      return buildEntry(thread, projectNameFor(project), project?.path ?? '');
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- transcripts: entries read them
  }, [hasQuery, projectById, threads, transcripts]);

  const allResults = useMemo<SearchResult[]>(() => {
    if (!hasQuery) {
      return threadEntries
        .map((entry) => ({ kind: 'thread', key: `thread:${entry.thread.id}`, score: 0, entry }));
    }

    const matches: SearchResult[] = [];
    for (const entry of projectEntries) {
      const stats = threadStats.get(`project:${entry.project.id}`);
      const score = scoreProjectSearchEntry(entry, parsedQuery, stats?.activityMs ?? NaN);
      if (score > 0) {
        matches.push({
          kind: 'project',
          key: `project:${entry.project.id}`,
          score,
          project: entry.project,
          threadCount: stats?.count ?? 0,
        });
      }
    }
    const threadMatches: Extract<SearchResult, { kind: 'thread' }>[] = [];
    for (const entry of threadEntries) {
      const score = scoreThreadSearchEntry(entry, parsedQuery);
      if (score > 0) threadMatches.push({ kind: 'thread', key: `thread:${entry.thread.id}`, score, entry });
    }
    threadMatches.sort(compareThreadSearchResults);
    matches.push(...threadMatches);
    return matches.sort((a, b) => b.score - a.score);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteRevision: scores read main's answers
  }, [hasQuery, parsedQuery, projectEntries, remoteRevision, threadEntries, threadStats]);

  const [requestedPage, setPage] = useState(0);
  const page = Math.min(requestedPage, Math.max(0, Math.ceil(allResults.length / RESULT_LIMIT) - 1));
  const offset = page * RESULT_LIMIT;
  const results = useMemo(() => allResults.slice(offset, offset + RESULT_LIMIT), [allResults, offset]);
  // Excerpts of listed threads whose transcript isn't loaded come from main.
  useEffect(() => {
    requestExcerptsFor(
      results.flatMap((result) => (result.kind === 'thread' ? [result.entry] : [])),
      parsedQuery
    );
  }, [parsedQuery, results]);

  useEffect(() => setPage(0), [parsedQuery]);
  useEffect(() => {
    setActiveIndex(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [parsedQuery, page]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-search-index="${activeIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const activate = (result: SearchResult | undefined, options?: { split?: boolean }) => {
    if (!result) return;
    if (result.kind === 'project') onSelectProject(result.project.id);
    else if (options?.split && onOpenThreadInSplit) onOpenThreadInSplit(result.entry.thread.id);
    else onSelectThread(result.entry.thread.id);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (activeIndex === RESULT_LIMIT - 1 && offset + results.length < allResults.length) setPage(page + 1);
      else setActiveIndex((index) => Math.max(0, Math.min(index + 1, results.length - 1)));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((index) => Math.max(0, index - 1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      activate(results[activeIndex], { split: event.metaKey || event.ctrlKey });
    }
  };

  const tokens = parsedQuery.tokens;
  const stale = query !== deferredQuery;

  return (
    <div className="thread-search-panel">
      <div className="thread-search-input">
        <Search size={14} />
        <input
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Search projects, threads..."
          aria-label="Search projects and threads"
        />
      </div>
      <div className={`thread-search-results ${stale ? 'stale' : ''}`} ref={listRef} role="listbox">
        {!hasQuery && results.length > 0 && <div className="thread-search-group-label">Recent threads</div>}
        {results.map((result, index) => {
          const active = index === activeIndex;
          const common = {
            type: 'button' as const,
            role: 'option',
            'aria-selected': active,
            'data-search-index': index,
            onMouseMove: () => {
              if (!active) setActiveIndex(index);
            },
            onClick: (event: React.MouseEvent<HTMLButtonElement>) =>
              activate(result, { split: event.metaKey || event.ctrlKey }),
          };

          if (result.kind === 'project') {
            return (
              <button key={result.key} {...common} className={`thread-search-result compact ${active ? 'active' : ''}`}>
                <span className="thread-search-row">
                  <ProjectIcon projectPath={result.project.path} size={13} className="thread-search-kind-icon" />
                  <span className="thread-search-title">{highlightMatches(result.project.name, tokens)}</span>
                  <span className="thread-search-kind">Project</span>
                </span>
                <span className="thread-search-meta">
                  {result.threadCount} {result.threadCount === 1 ? 'thread' : 'threads'} · {result.project.path}
                </span>
              </button>
            );
          }

          const { entry } = result;
          return (
            <button key={result.key} {...common} className={`thread-search-result ${active ? 'active' : ''}`}>
              <span className="thread-search-row">
                <MessageSquare size={13} className="thread-search-kind-icon" />
                <span className="thread-search-title">{highlightMatches(entry.thread.title, tokens)}</span>
              </span>
              <span className="thread-search-meta">
                {entry.projectName} · {formatShortTime(getThreadActivityTime(entry.thread))}
              </span>
              <span className="thread-search-excerpt">
                {highlightMatches(getThreadSearchExcerpt(entry, parsedQuery), tokens)}
              </span>
            </button>
          );
        })}
        {results.length === 0 && (
          <div className="thread-search-empty">{hasQuery ? 'No matches' : 'No threads yet'}</div>
        )}
      </div>
      {allResults.length > RESULT_LIMIT && (
        <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-[var(--text-secondary)]">
          <button type="button" className="disabled:opacity-40" disabled={!page} onClick={() => setPage(page - 1)}>Previous</button>
          <span aria-live="polite">{offset + 1}–{offset + results.length} of {allResults.length}</span>
          <button type="button" className="disabled:opacity-40" disabled={offset + results.length >= allResults.length} onClick={() => setPage(page + 1)}>Next</button>
        </div>
      )}
    </div>
  );
});
