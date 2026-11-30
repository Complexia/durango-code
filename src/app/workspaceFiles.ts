import { isWordStart, normalizeSearchText } from '../thread-shell.js';

export type WorkspaceFileEntry = {
  /** Workspace-relative POSIX-style path (e.g. "src/app/Composer.tsx"). */
  relativePath: string;
  /** Absolute path on disk. */
  fullPath: string;
  /** File basename (e.g. "Composer.tsx"). */
  name: string;
};

const CACHE_TTL_MS = 15_000;
const FALLBACK_MAX_FILES = 1_200;
const FALLBACK_MAX_DEPTH = 5;
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.vite',
  '.turbo',
  '.cache',
  '.durango',
  'dist',
  'build',
  'out',
  'target',
  '__pycache__',
  '.venv',
  'venv',
]);

type CachedFiles = {
  fetchedAt: number;
  files: WorkspaceFileEntry[];
};

const cacheByRoot = new Map<string, CachedFiles>();
const inFlightByRoot = new Map<string, Promise<WorkspaceFileEntry[]>>();

const toPosixRelative = (fullPath: string, root: string): string => {
  const normalizedRoot = root.replace(/[\\/]+$/, '');
  if (fullPath.startsWith(normalizedRoot)) {
    const rest = fullPath.slice(normalizedRoot.length).replace(/^[\\/]+/, '');
    if (rest) return rest.replace(/\\/g, '/');
  }
  return fullPath.replace(/\\/g, '/');
};

const basenameOf = (filePath: string): string => {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
};

const fallbackWalkDirectory = async (root: string): Promise<WorkspaceFileEntry[]> => {
  if (typeof window === 'undefined' || !window.orion?.readDirectory) return [];
  const results: WorkspaceFileEntry[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];

  while (queue.length > 0 && results.length < FALLBACK_MAX_FILES) {
    const current = queue.shift()!;
    let entries: Array<{ name: string; path: string; isDirectory: boolean }> = [];
    try {
      entries = await window.orion.readDirectory(current.dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory) {
        if (current.depth < FALLBACK_MAX_DEPTH && !IGNORED_DIRS.has(entry.name)) {
          queue.push({ dir: entry.path, depth: current.depth + 1 });
        }
      } else {
        results.push({
          relativePath: toPosixRelative(entry.path, root),
          fullPath: entry.path,
          name: entry.name,
        });
        if (results.length >= FALLBACK_MAX_FILES) break;
      }
    }
  }
  return results;
};

/**
 * Fetches workspace files with a short TTL cache so @file mentions and Cmd+P
 * quick-open stay instantaneous without re-walking disk on every keystroke.
 */
export const fetchWorkspaceFiles = async (
  root: string,
  options?: { force?: boolean }
): Promise<WorkspaceFileEntry[]> => {
  if (!root) return [];
  const cached = cacheByRoot.get(root);
  if (!options?.force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.files;
  }
  const existing = inFlightByRoot.get(root);
  if (existing && !options?.force) return existing;

  const task = (async () => {
    let files: WorkspaceFileEntry[] = [];
    try {
      if (typeof window !== 'undefined' && typeof window.orion?.listFiles === 'function') {
        const raw = await window.orion.listFiles(root);
        if (Array.isArray(raw)) {
          files = raw.map((item) => {
            if (typeof item === 'string') {
              const relativePath = toPosixRelative(item, root);
              return { relativePath, fullPath: item, name: basenameOf(relativePath) };
            }
            const relativePath = item.relativePath.replace(/\\/g, '/');
            return {
              relativePath,
              fullPath: item.fullPath,
              name: item.name || basenameOf(relativePath),
            };
          });
        }
      } else {
        files = await fallbackWalkDirectory(root);
      }
    } catch {
      files = await fallbackWalkDirectory(root);
    }
    cacheByRoot.set(root, { fetchedAt: Date.now(), files });
    return files;
  })().finally(() => {
    if (inFlightByRoot.get(root) === task) inFlightByRoot.delete(root);
  });

  inFlightByRoot.set(root, task);
  return task;
};

export const invalidateWorkspaceFilesCache = (root?: string) => {
  if (root) cacheByRoot.delete(root);
  else cacheByRoot.clear();
};

/** Subsequence fuzzy match score against a filename or path (0 = no match). */
const subsequenceScore = (haystack: string, needle: string): number => {
  let hi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ni = 0; ni < needle.length; ni += 1) {
    const ch = needle[ni];
    let found = haystack.indexOf(ch, hi);
    if (found === -1) return 0;
    // Prefer a word-boundary match over an arbitrary mid-word letter when close.
    if (found > hi && !isWordStart(haystack, found)) {
      const boundary = haystack.indexOf(ch, found + 1);
      if (boundary !== -1 && isWordStart(haystack, boundary) && boundary - found < 16) {
        found = boundary;
      }
    }
    if (found === hi) {
      consecutive += 1;
      score += 5 + Math.min(consecutive * 2, 10);
    } else {
      consecutive = 0;
      score += isWordStart(haystack, found) ? 4 : 1;
    }
    hi = found + 1;
  }
  return score;
};

/**
 * Scores how well a workspace file matches a query (0 = no match).
 * Matches multi-token queries where every token must appear in either the
 * filename or the relative path, rewarding basename hits and prefix/word-start matches.
 */
export const scoreWorkspaceFile = (file: WorkspaceFileEntry, rawQuery: string): number => {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return 1;
  const tokens = query.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 1;

  const lowerName = file.name.toLowerCase();
  const lowerPath = file.relativePath.toLowerCase();
  const normalizedPath = normalizeSearchText(file.relativePath);
  let total = 0;

  for (const token of tokens) {
    let best = 0;
    if (lowerName === token) best = 200;
    else if (lowerName.startsWith(token)) best = 150;
    else if (lowerName.includes(token)) {
      const idx = lowerName.indexOf(token);
      best = isWordStart(lowerName, idx) ? 120 : 95;
    } else if (lowerPath.endsWith(`/${token}`) || lowerPath === token) {
      best = 140;
    } else if (lowerPath.includes(token)) {
      const idx = lowerPath.indexOf(token);
      best = isWordStart(lowerPath, idx) ? 85 : 65;
    } else {
      const nameFuzzy = subsequenceScore(lowerName, token);
      const pathFuzzy = subsequenceScore(lowerPath, token);
      const normFuzzy = subsequenceScore(normalizedPath, token);
      best = Math.max(nameFuzzy * 1.4, pathFuzzy * 0.85, normFuzzy * 0.75);
    }
    if (best <= 0) return 0;
    total += best;
  }

  // Slight tie-breaker favoring shallower / shorter paths.
  return total - Math.min(file.relativePath.length * 0.05, 10);
};

export const rankWorkspaceFiles = (
  files: readonly WorkspaceFileEntry[],
  query: string,
  limit = 40
): WorkspaceFileEntry[] => {
  const trimmed = query.trim();
  if (!trimmed) {
    return files.slice(0, limit);
  }
  const scored: Array<{ file: WorkspaceFileEntry; score: number }> = [];
  for (const file of files) {
    const score = scoreWorkspaceFile(file, trimmed);
    if (score > 0) scored.push({ file, score });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.file.relativePath.length - b.file.relativePath.length ||
      a.file.relativePath.localeCompare(b.file.relativePath)
  );
  return scored.slice(0, limit).map((item) => item.file);
};

export const formatFileMentionToken = (relativePath: string): string =>
  /\s/.test(relativePath) ? `@"${relativePath}"` : `@${relativePath}`;
