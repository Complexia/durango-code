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
  'out',
  'target',
  '__pycache__',
  '.venv',
  'venv',
]);

export type WorkspaceFileIndex = {
  root: string;
  files: WorkspaceFileEntry[];
  incomplete: boolean;
};

type CachedFiles = { fetchedAt: number; index: WorkspaceFileIndex };

const cacheByRoot = new Map<string, CachedFiles>();
const inFlightByRoot = new Map<string, Promise<WorkspaceFileIndex>>();

const toPosixRelative = (fullPath: string, root: string): string => {
  const normalizedRoot = root.replace(/[\\/]+$/, '');
  if (fullPath.startsWith(normalizedRoot)) {
    const rest = fullPath.slice(normalizedRoot.length).replace(/^[\\/]+/, '');
    if (rest) return rest.replace(/\\/g, '/');
  }
  return fullPath.replace(/\\/g, '/');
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

const hydrateRelativePaths = (root: string, relativePaths: string[], sep?: string): WorkspaceFileEntry[] => {
  const effectiveSep = sep === '\\' || (!sep && root.includes('\\') && !root.includes('/')) ? '\\' : '/';
  const isWin = effectiveSep === '\\';
  const normalizedRoot = isWin ? root.replace(/\//g, '\\') : root;
  const trimmedRoot =
    normalizedRoot.length > 1 && (normalizedRoot.endsWith('/') || normalizedRoot.endsWith('\\'))
      ? normalizedRoot.replace(/[\\/]+$/, '') || effectiveSep
      : normalizedRoot;
  const prefix = trimmedRoot === '/' || trimmedRoot === '\\' ? trimmedRoot : `${trimmedRoot}${effectiveSep}`;
  const files = new Array<WorkspaceFileEntry>(relativePaths.length);
  for (let i = 0; i < relativePaths.length; i += 1) {
    const relativePath = relativePaths[i];
    const lastSlash = relativePath.lastIndexOf('/');
    const name = lastSlash === -1 ? relativePath : relativePath.slice(lastSlash + 1);
    const fullPath = isWin ? `${prefix}${relativePath.replace(/\//g, '\\')}` : `${prefix}${relativePath}`;
    files[i] = { relativePath, fullPath, name };
  }
  return files;
};

/**
 * Fetches workspace files with a short TTL cache so @file mentions and Cmd+P
 * quick-open stay instantaneous without re-walking disk on every keystroke.
 */
export const fetchWorkspaceFiles = async (
  root: string,
  options?: { force?: boolean }
): Promise<WorkspaceFileIndex> => {
  if (!root) return { root, files: [], incomplete: false };
  const cached = cacheByRoot.get(root);
  if (!options?.force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.index;
  }
  const existing = inFlightByRoot.get(root);
  if (existing && !options?.force) return existing;

  const task = (async (): Promise<WorkspaceFileIndex> => {
    try {
      if (typeof window !== 'undefined' && typeof window.orion?.listFiles === 'function') {
        const result = await window.orion.listFiles(root);
        // An older main process may still return the capped array on a hot reload.
        if (Array.isArray(result)) return { root, files: result, incomplete: result.length >= 5000 };
        if (result && 'relativePaths' in result && Array.isArray(result.relativePaths)) {
          const baseRoot = typeof result.root === 'string' && result.root ? result.root : root;
          return {
            root,
            files: hydrateRelativePaths(baseRoot, result.relativePaths, result.sep),
            incomplete: Boolean(result.incomplete),
          };
        }
        const files = result && 'files' in result && Array.isArray(result.files) ? result.files : [];
        return { root, files, incomplete: Boolean(result?.incomplete) };
      }
    } catch {
      // Allow quick-open with a legacy bridge or a transient IPC error.
    }
    return { root, files: await fallbackWalkDirectory(root), incomplete: true };
  })().then(index => {
    if (inFlightByRoot.get(root) === task) {
      cacheByRoot.delete(root);
      cacheByRoot.set(root, { fetchedAt: Date.now(), index });
      if (cacheByRoot.size > 5) cacheByRoot.delete(cacheByRoot.keys().next().value!);
    }
    return index;
  }).finally(() => {
    if (inFlightByRoot.get(root) === task) inFlightByRoot.delete(root);
  });

  inFlightByRoot.set(root, task);
  return task;
};

export const invalidateWorkspaceFilesCache = (root?: string) => {
  if (root) {
    cacheByRoot.delete(root);
    inFlightByRoot.delete(root);
  } else {
    cacheByRoot.clear();
    inFlightByRoot.clear();
  }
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

const normalizedByFile = new WeakMap<WorkspaceFileEntry, { name: string; path: string; normalized?: string }>();

/** Reuse path normalization across keystrokes, tokenize only once per query. */
const scoreTokens = (file: WorkspaceFileEntry, tokens: string[]): number => {
  let fields = normalizedByFile.get(file);
  if (!fields) {
    fields = { name: file.name.toLowerCase(), path: file.relativePath.toLowerCase() };
    normalizedByFile.set(file, fields);
  }
  const { name: lowerName, path: lowerPath } = fields;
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
      const normFuzzy = subsequenceScore(fields.normalized ??= normalizeSearchText(file.relativePath), token);
      best = Math.max(nameFuzzy * 1.4, pathFuzzy * 0.85, normFuzzy * 0.75);
    }
    if (best <= 0) return 0;
    total += best;
  }

  // Slight tie-breaker favoring shallower / shorter paths.
  return total - Math.min(file.relativePath.length * 0.05, 10);
};

export const scoreWorkspaceFile = (file: WorkspaceFileEntry, rawQuery: string): number => {
  const query = rawQuery.trim().toLowerCase();
  return query ? scoreTokens(file, query.split(/\s+/)) : 1;
};

type RankedFile = { file: WorkspaceFileEntry; score: number };
const compareRanked = (a: RankedFile, b: RankedFile) =>
  b.score - a.score ||
  a.file.relativePath.length - b.file.relativePath.length ||
  a.file.relativePath.localeCompare(b.file.relativePath);

export const rankWorkspaceFiles = (
  files: readonly WorkspaceFileEntry[],
  query: string,
  limit = 40
): WorkspaceFileEntry[] => {
  const trimmed = query.trim();
  if (!trimmed) {
    return files.slice(0, limit);
  }
  if (limit <= 0) return [];
  const tokens = trimmed.toLowerCase().split(/\s+/);
  // A broad match in a monorepo can cover nearly every path. Retain only
  // the visible results instead of allocating and sorting the entire index.
  const scored: RankedFile[] = [];
  for (const file of files) {
    const score = scoreTokens(file, tokens);
    if (score <= 0 || (scored.length === limit && score < scored[limit - 1].score)) continue;
    const entry = { file, score };
    let low = 0;
    let high = scored.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compareRanked(entry, scored[mid]) < 0) high = mid;
      else low = mid + 1;
    }
    if (low >= limit) continue;
    scored.splice(low, 0, entry);
    if (scored.length > limit) scored.pop();
  }
  return scored.map(item => item.file);
};

export const formatFileMentionToken = (relativePath: string): string =>
  /\s/.test(relativePath) ? `@"${relativePath}"` : `@${relativePath}`;
