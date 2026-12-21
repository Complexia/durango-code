import path from 'node:path';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { execFileAsync } from './shell-env.js';
import { classifyRemoteUrl, isOrionRepoRemoteUrl } from './source-control.js';

export const getGitStatusKind = (rawStatus) => {
  if (rawStatus === '??') return 'untracked';
  if (rawStatus.includes('U')) return 'conflicted';
  if (rawStatus.includes('D')) return 'deleted';
  if (rawStatus.includes('R')) return 'renamed';
  if (rawStatus.includes('C')) return 'copied';
  if (rawStatus.includes('A')) return 'added';
  if (rawStatus.includes('M')) return 'modified';
  return null;
};

export const getGitRoot = async (dirPath) => {
  const { stdout } = await execFileAsync('git', [
    '--no-optional-locks',
    '-C',
    dirPath,
    'rev-parse',
    '--show-toplevel',
  ]);
  return stdout.trim();
};

export const parseGitStatusOutput = (stdout, gitRoot) => {
  const entries = [];

  // In porcelain -z the destination comes first. The source is a separate
  // field. Git does no quoting, including for line breaks and literal arrows.
  const fields = stdout.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const line = fields[i];
    if (!line) continue;
    const rawStatus = line.slice(0, 2);
    if (/[RC]/.test(rawStatus)) i++;
    const kind = getGitStatusKind(rawStatus);
    if (!kind) continue;
    const relativePath = line.slice(3);
    entries.push({ kind, relativePath, fullPath: path.resolve(gitRoot, relativePath) });
  }

  return entries;
};

export const readGitStatusEntries = async (gitRoot) => {
  const { stdout } = await execFileAsync('git', [
    '--no-optional-locks',
    '-C',
    gitRoot,
    'status',
    '--porcelain=v1', '-z',
    '--untracked-files=all',
  ], { maxBuffer: 32 * 1024 * 1024, timeout: 30_000 });

  return parseGitStatusOutput(stdout, gitRoot);
};

export const GIT_FILE_READ_CONCURRENCY = 16;
export const GIT_MAX_HASH_FILE_BYTES = 2 * 1024 * 1024;
const GIT_BINARY_SNIFF_BYTES = 8192;
const GIT_KNOWN_BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.bmp', '.heic', '.heif', '.avif', '.tiff', '.tif',
  '.mp4', '.mov', '.avi', '.mkv', '.webm', '.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac',
  '.pdf', '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.zst', '.dmg', '.pkg', '.deb', '.rpm', '.AppImage',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.wasm', '.node', '.exe', '.dll', '.so', '.dylib', '.o', '.a', '.pyc', '.class', '.jar',
  '.sqlite', '.sqlite3', '.db', '.db-wal', '.db-shm', '.bin', '.dat', '.pak', '.asar',
]);

const isKnownBinaryPath = (filePath) =>
  GIT_KNOWN_BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase());

const isBinaryBuffer = (buffer) => {
  const limit = Math.min(buffer.length, GIT_BINARY_SNIFF_BYTES);
  return buffer.subarray(0, limit).includes(0);
};

const countLinesInBuffer = (buffer) => {
  if (buffer.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i];
    if (byte === 0x0a) {
      lines += 1;
    } else if (byte === 0x0d) {
      lines += 1;
      if (i + 1 < buffer.length && buffer[i + 1] === 0x0a) i += 1;
    }
  }
  const last = buffer[buffer.length - 1];
  return last === 0x0a || last === 0x0d ? lines : lines + 1;
};

const mapConcurrent = async (items, limit, worker) => {
  const results = new Array(items.length);
  let next = 0;
  const runWorker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  return results;
};

// No file contents retained. ctime protects against editors preserving mtime,
// inode against rename-saves. Don't cache a read if the file moved under it.
const signatureCache = new Map();
const stamp = (s) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
const inspectFileForSnapshot = async (
  filePath,
  { needLineCount = false, maxHashBytes = GIT_MAX_HASH_FILE_BYTES } = {}
) => {
  try {
    const stat = await fs.stat(filePath);
    if (stat.isDirectory()) {
      return { signature: `dir:${stat.mtimeMs}`, lineCount: 0 };
    }
    if (stat.size > maxHashBytes || isKnownBinaryPath(filePath)) {
      return { signature: `stat:${stat.size}:${stat.mtimeMs}`, lineCount: 0 };
    }

    const cached = signatureCache.get(filePath);
    const version = stamp(stat);
    if (cached?.version === version && (!needLineCount || cached.lineCount !== null)) return cached;
    const content = await fs.readFile(filePath);
    if (isBinaryBuffer(content)) {
      return { signature: `stat:${stat.size}:${stat.mtimeMs}`, lineCount: 0 };
    }
    const hash = crypto.createHash('sha1').update(content).digest('hex');
    const result = {
      version,
      signature: `file:${stat.size}:${hash}`,
      lineCount: needLineCount ? countLinesInBuffer(content) : null,
    };
    if (stamp(await fs.stat(filePath)) === version) {
      signatureCache.set(filePath, result);
      if (signatureCache.size > 8192) signatureCache.delete(signatureCache.keys().next().value);
    }
    return result;
  } catch (error) {
    if (error?.code === 'ENOENT') return { signature: 'missing', lineCount: 0 };
    return { signature: 'unknown', lineCount: 0 };
  }
};

export const getFileSignature = async (filePath, { maxHashBytes = GIT_MAX_HASH_FILE_BYTES } = {}) =>
  (await inspectFileForSnapshot(filePath, { maxHashBytes })).signature;

// Bounded cache of the most recent post-turn snapshot / gitRoot per directory
// (recorded automatically by summarizeChangedFilesWithSnapshot across all
// drivers). Used to skip redundant `git rev-parse --show-toplevel` spawns when
// the directory itself is already a known git root (verified via `.git` stat)
// and to let callers explicitly reuse a fresh afterSnapshot for back-to-back
// harness-initiated turns.
const RECENT_SNAPSHOTS_MAX_DIRS = 64;
const recentTurnSnapshots = new Map(); // resolvedDir -> { snapshot, capturedAt }

export const getRecentGitSnapshot = (dirPath, { maxAgeMs = Infinity } = {}) => {
  if (typeof dirPath !== 'string' || !dirPath) return null;
  const entry = recentTurnSnapshots.get(path.resolve(dirPath));
  if (!entry) return null;
  if (Number.isFinite(maxAgeMs) && Date.now() - entry.capturedAt > maxAgeMs) return null;
  return entry.snapshot;
};

export const clearRecentGitSnapshots = () => {
  recentTurnSnapshots.clear();
};

const resolveGitRootForSnapshot = async (dirPath, gitRootHint = null) => {
  const resolvedDir = path.resolve(dirPath);
  const candidate = gitRootHint ?? recentTurnSnapshots.get(resolvedDir)?.snapshot?.gitRoot ?? null;
  // When dirPath itself is the previously verified git root and `.git` still
  // exists directly inside it, skip spawning `git rev-parse --show-toplevel`.
  if (candidate && path.resolve(candidate) === resolvedDir) {
    try {
      await fs.stat(path.join(candidate, '.git'));
      return candidate;
    } catch {
      recentTurnSnapshots.delete(resolvedDir);
    }
  }
  return getGitRoot(dirPath);
};

export const captureGitChangeSnapshot = async (
  dirPath,
  { maxHashBytes = GIT_MAX_HASH_FILE_BYTES, concurrency = GIT_FILE_READ_CONCURRENCY, gitRootHint = null } = {}
) => {
  try {
    const gitRoot = await resolveGitRootForSnapshot(dirPath, gitRootHint);
    const entries = await readGitStatusEntries(gitRoot);
    const signatures = new Map();

    await mapConcurrent(entries, concurrency, async (entry) => {
      const { signature } = await inspectFileForSnapshot(entry.fullPath, { maxHashBytes });
      signatures.set(entry.relativePath, signature);
    });

    return { gitRoot, signatures };
  } catch {
    return null;
  }
};

export const hasGitHead = async (gitRoot) => {
  try {
    await execFileAsync('git', ['-C', gitRoot, 'rev-parse', '--verify', 'HEAD']);
    return true;
  } catch {
    return false;
  }
};

export const getLineCount = async (filePath, { maxHashBytes = GIT_MAX_HASH_FILE_BYTES } = {}) => {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxHashBytes || isKnownBinaryPath(filePath)) {
      return 0;
    }
    const content = await fs.readFile(filePath);
    if (isBinaryBuffer(content)) return 0;
    return countLinesInBuffer(content);
  } catch {
    return 0;
  }
};

export const readNumstatMap = async (gitRoot) => {
  const numstat = new Map();

  if (!(await hasGitHead(gitRoot))) {
    return numstat;
  }

  try {
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', '-C', gitRoot, 'diff', '--numstat', '-z', 'HEAD'],
      { maxBuffer: 32 * 1024 * 1024, timeout: 30_000 });
    const fields = stdout.split('\0');
    for (let i = 0; i < fields.length; i++) {
      if (!fields[i]) continue;
      const [rawAdditions, rawDeletions, ...pathParts] = fields[i].split('\t');
      let relativePath = pathParts.join('\t');
      if (!relativePath) {
        // Rename/copy: empty name, old path, new path.
        i += 2;
        relativePath = fields[i];
      }
      if (!relativePath) continue;
      numstat.set(relativePath, {
        additions: Number.parseInt(rawAdditions, 10) || 0,
        deletions: Number.parseInt(rawDeletions, 10) || 0,
      });
    }
  } catch {}

  return numstat;
};

// Content versions already reported by a finished run: gitRoot ->
// (relativePath -> signature). Concurrent turns in the same workspace (threads
// sharing a Durango workspace) each diff the working tree against their own
// turn-start snapshot, so one agent's save lands inside every overlapping
// turn's window and would show up in each of their summaries. The first run
// to finalize claims that content version; later runs skip it unless they
// wrote the file themselves (`toolWrittenPaths`).
const ATTRIBUTED_SIGNATURES_MAX_ROOTS = 64;
const attributedSignatures = new Map();
const setBoundedMapEntry = (map, key, value, maxSize) => {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
};

export const summarizeChangedFilesWithSnapshot = async (
  dirPath,
  beforeSnapshot,
  { toolWrittenPaths, maxHashBytes = GIT_MAX_HASH_FILE_BYTES, concurrency = GIT_FILE_READ_CONCURRENCY } = {}
) => {
  try {
    const resolvedBefore = await beforeSnapshot;
    const gitRoot = resolvedBefore?.gitRoot ?? (await resolveGitRootForSnapshot(dirPath));
    const [entries, numstat] = await Promise.all([readGitStatusEntries(gitRoot), readNumstatMap(gitRoot)]);
    const claimed = attributedSignatures.get(gitRoot);
    const nextClaimed = new Map();
    // git reports the physical toplevel while tool inputs may spell the same
    // file through a symlink (e.g. /tmp vs /private/tmp) — index both forms.
    let writtenPaths = null;
    if (toolWrittenPaths?.size) {
      writtenPaths = new Set();
      for (const writtenPath of toolWrittenPaths) {
        writtenPaths.add(writtenPath);
        try {
          writtenPaths.add(await fs.realpath(writtenPath));
        } catch {}
      }
    }

    const inspected = await mapConcurrent(entries, concurrency, async (entry) => {
      const needLineCount =
        !numstat.has(entry.relativePath) && (entry.kind === 'added' || entry.kind === 'untracked');
      const info = await inspectFileForSnapshot(entry.fullPath, { needLineCount, maxHashBytes });
      return { entry, ...info };
    });

    const afterSignatures = new Map();
    const summaries = [];

    for (const { entry, signature, lineCount } of inspected) {
      afterSignatures.set(entry.relativePath, signature);
      const priorClaim = claimed?.get(entry.relativePath);
      if (resolvedBefore?.signatures.get(entry.relativePath) === signature) {
        if (priorClaim !== undefined) nextClaimed.set(entry.relativePath, priorClaim);
        continue;
      }

      const wroteItself = writtenPaths?.has(entry.fullPath) === true;
      if (!wroteItself && priorClaim === signature) {
        nextClaimed.set(entry.relativePath, signature);
        continue;
      }
      nextClaimed.set(entry.relativePath, signature);

      let counts = numstat.get(entry.relativePath);
      if (!counts && (entry.kind === 'added' || entry.kind === 'untracked')) {
        counts = {
          additions: lineCount ?? 0,
          deletions: 0,
        };
      }

      summaries.push({
        path: entry.relativePath,
        status: entry.kind,
        additions: counts?.additions ?? 0,
        deletions: counts?.deletions ?? 0,
      });
    }

    setBoundedMapEntry(attributedSignatures, gitRoot, nextClaimed, ATTRIBUTED_SIGNATURES_MAX_ROOTS);
    summaries.sort((a, b) => a.path.localeCompare(b.path));
    const afterSnapshot = { gitRoot, signatures: afterSignatures };
    const snapshotRecord = { snapshot: afterSnapshot, capturedAt: Date.now() };
    setBoundedMapEntry(recentTurnSnapshots, path.resolve(dirPath), snapshotRecord, RECENT_SNAPSHOTS_MAX_DIRS);
    if (path.resolve(gitRoot) !== path.resolve(dirPath)) {
      setBoundedMapEntry(recentTurnSnapshots, path.resolve(gitRoot), snapshotRecord, RECENT_SNAPSHOTS_MAX_DIRS);
    }
    return {
      summaries,
      afterSnapshot,
    };
  } catch {
    return { summaries: [], afterSnapshot: null };
  }
};

export const summarizeChangedFiles = async (dirPath, beforeSnapshot, options = {}) =>
  (await summarizeChangedFilesWithSnapshot(dirPath, beforeSnapshot, options)).summaries;

export const gitStatusLabels = {
  added: 'A',
  copied: 'C',
  conflicted: '!',
  deleted: 'D',
  modified: 'M',
  renamed: 'R',
  untracked: 'U',
};

export const gitStatusRank = {
  conflicted: 0,
  deleted: 1,
  modified: 2,
  added: 3,
  renamed: 4,
  copied: 5,
  untracked: 6,
};

export const buildGitStatusMaps = (entries, gitRoot, pathApi = path) => {
  // Git for Windows prints C:/repo, while parseGitStatusOutput resolves
  // entries with native separators. Compare like paths for folder badges.
  const root = pathApi.resolve(gitRoot);
  const prefix = root.endsWith(pathApi.sep) ? root : root + pathApi.sep;
  const directStatuses = new Map();
  const aggregateStatuses = new Map();

  for (const entry of entries) {
    const status = {
      kind: entry.kind,
      label: gitStatusLabels[entry.kind],
    };

    directStatuses.set(entry.fullPath, status);

    let ancestor = pathApi.dirname(entry.fullPath);
    while (ancestor !== root && ancestor.startsWith(prefix)) {
      const existing = aggregateStatuses.get(ancestor);
      if (!existing || gitStatusRank[entry.kind] < gitStatusRank[existing.kind]) {
        aggregateStatuses.set(ancestor, status);
      }
      ancestor = pathApi.dirname(ancestor);
    }
  }

  return { directStatuses, aggregateStatuses };
};

// A tree refresh fans one fs:readDirectory out per expanded folder, and each
// call needs the same repo-wide status. Without sharing, one agent completion
// launches dozens of full `git status --untracked-files=all` scans. Both maps
// depend only on the git root, so concurrent and near-in-time callers share a
// single scan. A refresh burst lands within one render tick, so the TTL
// stays short; keeping it under the renderer's 300ms post-turn debounce
// guarantees the refresh after a completed turn never reuses a scan taken
// before the agent's final writes, and re-resolves the git root so an agent
// creating or removing a nested repo is honored on that same refresh (the
// rev-parse is trivial next to the status scan). The cache is deliberately
// local to the tree path — change-snapshot and diff logic keep their
// uncached reads.
export const GIT_TREE_CACHE_TTL_MS = 250;
const TREE_GIT_ROOT_CACHE_MAX = 256;
const TREE_GIT_STATUS_CACHE_MAX = 64;
export const treeGitRootCache = new Map(); // dirPath → { at, promise }
export const treeGitStatusCache = new Map(); // gitRoot → { at, settled, promise }

// Explorer-driven mutations (save, create, delete, rename) reload the tree
// immediately — inside the TTL — so a surviving pre-mutation scan would pin
// stale badges until some later refresh. Agent-driven writes don't need this:
// their refresh is debounced past the TTL.
export const invalidateTreeGitStatusCache = () => {
  treeGitStatusCache.clear();
};

// Checks whether any directory strictly below `ancestorRoot` down to `dirPath`
// is a symlink or contains a `.git` entry (nested repo or submodule). Uses
// async fs.lstat so child folders in a repo can reuse their parent's cached
// gitRoot safely without spawning a `git rev-parse` subprocess per folder,
// while falling back to `getGitRoot` for symlinks, nested repos, or errors.
const hasIntermediateGitEntry = async (resolvedDir, resolvedAncestorRoot) => {
  let cursor = resolvedDir;
  while (cursor && cursor !== resolvedAncestorRoot) {
    try {
      const dirStat = await fs.lstat(cursor);
      if (dirStat.isSymbolicLink()) return true;
    } catch {
      return true;
    }
    try {
      await fs.lstat(path.join(cursor, '.git'));
      return true;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return true;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return false;
};

// Finds a fresh (< GIT_TREE_CACHE_TTL_MS) cached ancestor gitRoot for
// `resolvedDir` so expanding 15 subdirectories in the same repo reuses one
// `git rev-parse --show-toplevel` instead of spawning 15 subprocesses.
const resolveTreeGitRoot = async (dirPath, now) => {
  const resolvedDir = path.resolve(dirPath);
  const direct = treeGitRootCache.get(resolvedDir);
  if (direct && now - direct.at < GIT_TREE_CACHE_TTL_MS) {
    return direct.promise;
  }

  // Walk up parent directories looking for a fresh cached entry.
  let cursor = path.dirname(resolvedDir);
  while (cursor && cursor !== resolvedDir) {
    const ancestorEntry = treeGitRootCache.get(cursor);
    if (ancestorEntry && now - ancestorEntry.at < GIT_TREE_CACHE_TTL_MS) {
      const inherited = ancestorEntry.promise.then(
        async (ancestorRoot) => {
          const resolvedRoot = path.resolve(ancestorRoot);
          const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
          if (resolvedDir === resolvedRoot || resolvedDir.startsWith(prefix)) {
            if (!(await hasIntermediateGitEntry(resolvedDir, resolvedRoot))) {
              return ancestorRoot;
            }
          }
          return getGitRoot(dirPath);
        },
        () => getGitRoot(dirPath)
      );
      const entry = { at: ancestorEntry.at, promise: inherited };
      entry.promise.catch(() => {
        if (treeGitRootCache.get(resolvedDir) === entry) treeGitRootCache.delete(resolvedDir);
      });
      setBoundedMapEntry(treeGitRootCache, resolvedDir, entry, TREE_GIT_ROOT_CACHE_MAX);
      return entry.promise;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  const root = { at: now, promise: getGitRoot(dirPath) };
  root.promise.catch(() => {
    if (treeGitRootCache.get(resolvedDir) === root) treeGitRootCache.delete(resolvedDir);
  });
  setBoundedMapEntry(treeGitRootCache, resolvedDir, root, TREE_GIT_ROOT_CACHE_MAX);
  const gitRoot = await root.promise;
  // Seed the resolved gitRoot itself so sibling subdirectories inherit it too.
  const resolvedRoot = path.resolve(gitRoot);
  if (resolvedRoot !== resolvedDir) {
    const existingRoot = treeGitRootCache.get(resolvedRoot);
    if (!existingRoot || now - existingRoot.at >= GIT_TREE_CACHE_TTL_MS) {
      setBoundedMapEntry(
        treeGitRootCache,
        resolvedRoot,
        { at: now, promise: Promise.resolve(gitRoot) },
        TREE_GIT_ROOT_CACHE_MAX
      );
    }
  }
  return gitRoot;
};

export const getGitStatusMap = async (dirPath) => {
  try {
    const now = Date.now();
    const gitRoot = await resolveTreeGitRoot(dirPath, now);

    let status = treeGitStatusCache.get(gitRoot);
    if (!status || now - status.at >= GIT_TREE_CACHE_TTL_MS) {
      // In a repo whose scan outlives the TTL, an expired-but-pending entry
      // must not spawn a concurrent duplicate — that recreates the fan-out
      // this cache exists to prevent. Chain the fresh scan behind it instead:
      // it starts after the in-flight one finishes (still after this caller
      // arrived, preserving post-write freshness) and is shared by every
      // caller that found the old entry expired.
      const inFlight = status && !status.settled ? status.promise : null;
      const scan = () =>
        readGitStatusEntries(gitRoot).then((entries) => buildGitStatusMaps(entries, gitRoot));
      const entry = { at: now, settled: false, promise: null };
      entry.promise = inFlight ? inFlight.then(scan, scan) : scan();
      entry.promise.then(
        () => {
          entry.settled = true;
        },
        () => {
          entry.settled = true;
          if (treeGitStatusCache.get(gitRoot) === entry) treeGitStatusCache.delete(gitRoot);
        }
      );
      setBoundedMapEntry(treeGitStatusCache, gitRoot, entry, TREE_GIT_STATUS_CACHE_MAX);
      status = entry;
    }
    return await status.promise;
  } catch {
    return { directStatuses: new Map(), aggregateStatuses: new Map() };
  }
};

export const commandSucceeds = async (command, args) => {
  try {
    await execFileAsync(command, args);
    return true;
  } catch {
    return false;
  }
};

export const getCurrentGitBranch = async (gitRoot) => {
  const { stdout } = await execFileAsync('git', ['-C', gitRoot, 'branch', '--show-current']);
  const branch = stdout.trim();
  return branch || null;
};

export const getDetachedGitHead = async (gitRoot) => {
  try {
    const { stdout } = await execFileAsync('git', ['-C', gitRoot, 'rev-parse', '--short', 'HEAD']);
    return stdout.trim() || null;
  } catch {
    return null;
  }
};

const formatGitBranches = (stdout, currentBranch) =>
  stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, upstream] = line.split('\t');
      return {
        name,
        current: name === currentBranch,
        hasUpstream: Boolean(upstream),
      };
    })
    .sort((a, b) => {
      if (a.current !== b.current) return a.current ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

const readGitBranchesRaw = async (gitRoot) => {
  const { stdout } = await execFileAsync('git', [
    '--no-optional-locks',
    '-C',
    gitRoot,
    'for-each-ref',
    '--format=%(refname:short)\t%(upstream:short)',
    'refs/heads',
  ]);
  return stdout;
};

export const readGitBranches = async (gitRoot, currentBranch) =>
  formatGitBranches(await readGitBranchesRaw(gitRoot), currentBranch);

/**
 * Parses `git status --porcelain=v2 --branch -z --untracked-files=all` into
 * branch head, detached short OID, ahead/behind counts, and uncommitted flag.
 */
export const parseGitStatusV2Output = (stdout) => {
  let branchOid = null;
  let branchHead = null;
  let ahead = 0;
  let behind = 0;
  let hasUncommittedChanges = false;

  const fields = stdout.split('\0');
  for (let i = 0; i < fields.length; i += 1) {
    const record = fields[i];
    if (!record) continue;
    if (record.startsWith('# ')) {
      if (record.startsWith('# branch.oid ')) {
        branchOid = record.slice('# branch.oid '.length).trim();
      } else if (record.startsWith('# branch.head ')) {
        branchHead = record.slice('# branch.head '.length).trim();
      } else if (record.startsWith('# branch.ab ')) {
        const match = /\+(\d+)\s+-(\d+)/.exec(record.slice('# branch.ab '.length));
        if (match) {
          ahead = Number.parseInt(match[1], 10) || 0;
          behind = Number.parseInt(match[2], 10) || 0;
        }
      }
      continue;
    }
    // Renamed/copied entries (`2 ...`) consume one extra NUL-terminated origPath field.
    if (record.startsWith('2 ')) i += 1;
    // Ignored (`! `) records are not uncommitted changes; everything else (1, 2, u, ?) is.
    if (!record.startsWith('! ')) {
      hasUncommittedChanges = true;
    }
  }

  const detached = !branchHead || branchHead === '(detached)';
  const currentBranch = detached ? null : branchHead;
  const detachedHead =
    detached && branchOid && branchOid !== '(initial)' ? branchOid.slice(0, 7) : null;

  return {
    currentBranch,
    detachedHead,
    ahead,
    behind,
    hasUncommittedChanges,
  };
};

/**
 * Parses `git config --list --show-scope -z` (or unscoped `--local --list -z`
 * fallback for Git < 2.26) into:
 * - `localEntries`: last-wins map of `local`-scope entries (matches `git config --local --get`)
 * - `firstRemoteUrls`: first-wins map for `remote.origin.url` / `remote.github.url`
 *   across all scopes + `[include]` + worktree config (matches `git remote get-url`)
 * - `insteadOfPrefixes`: all `url.*.insteadof` prefixes across every scope so we
 *   only spawn `git remote get-url` when a configured rewrite prefix matches.
 */
export const parseGitConfigListOutput = (stdout, { scoped = true } = {}) => {
  const localEntries = new Map();
  const firstRemoteUrls = new Map();
  const insteadOfPrefixes = [];

  const recordEntry = (scope, record) => {
    if (!record) return;
    const nl = record.indexOf('\n');
    const key = nl === -1 ? record : record.slice(0, nl);
    const value = nl === -1 ? '' : record.slice(nl + 1);
    if (scope === 'local') {
      localEntries.set(key, value);
    }
    if ((key === 'remote.origin.url' || key === 'remote.github.url') && !firstRemoteUrls.has(key)) {
      firstRemoteUrls.set(key, value);
    }
    if (key.startsWith('url.') && key.endsWith('.insteadof') && value) {
      insteadOfPrefixes.push(value);
    }
  };

  const parts = stdout.split('\0');
  if (scoped) {
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const scope = parts[i];
      const record = parts[i + 1];
      if (!scope || !record) continue;
      recordEntry(scope, record);
    }
  } else {
    for (const record of parts) {
      if (!record) continue;
      recordEntry('local', record);
    }
  }

  return {
    localEntries,
    firstRemoteUrls,
    insteadOfPrefixes,
    alwaysResolveRemoteUrl: !scoped,
  };
};

const readEffectiveGitConfig = async (gitRoot) => {
  try {
    const { stdout } = await execFileAsync('git', [
      '--no-optional-locks',
      '-C',
      gitRoot,
      'config',
      '--list',
      '--show-scope',
      '-z',
    ]);
    return parseGitConfigListOutput(stdout, { scoped: true });
  } catch {
    // Fallback for Git < 2.26 where `--show-scope` is unavailable: read local
    // config and mark `alwaysResolveRemoteUrl` so `git remote get-url` still
    // resolves `[include]`, global `insteadOf`, and worktree config accurately.
    try {
      const { stdout } = await execFileAsync('git', [
        '--no-optional-locks',
        '-C',
        gitRoot,
        'config',
        '--local',
        '--list',
        '-z',
      ]);
      return parseGitConfigListOutput(stdout, { scoped: false });
    } catch {
      return {
        localEntries: new Map(),
        firstRemoteUrls: new Map(),
        insteadOfPrefixes: [],
        alwaysResolveRemoteUrl: true,
      };
    }
  }
};

export const readGitAheadBehind = async (gitRoot) => {
  try {
    const { stdout } = await execFileAsync('git', [
      '--no-optional-locks',
      '-C',
      gitRoot,
      'rev-list',
      '--left-right',
      '--count',
      '@{u}...HEAD',
    ]);
    const [behind, ahead] = stdout.trim().split(/\s+/).map((value) => Number.parseInt(value, 10) || 0);
    return { ahead, behind };
  } catch {
    return { ahead: 0, behind: 0 };
  }
};

export const sourceProviderForRemoteUrl = (remoteUrl) => classifyRemoteUrl(remoteUrl).kind;

const needsRemoteUrlRewrite = (url, gitConfig) =>
  Boolean(
    gitConfig.alwaysResolveRemoteUrl ||
      (url && gitConfig.insteadOfPrefixes.some((prefix) => prefix && url.startsWith(prefix)))
  );

const resolveOriginFromConfig = async (gitRoot, gitConfig) => {
  let url = (gitConfig.firstRemoteUrls.get('remote.origin.url') ?? '').trim();
  if (needsRemoteUrlRewrite(url, gitConfig)) {
    try {
      const { stdout } = await execFileAsync('git', ['--no-optional-locks', '-C', gitRoot, 'remote', 'get-url', 'origin']);
      url = stdout.trim();
    } catch {}
  }
  if (!url) return { url: null, provider: 'none' };
  let provider = sourceProviderForRemoteUrl(url);
  const configured = (gitConfig.localEntries.get('orion.sourcecontrol') ?? '').trim();
  const repoId = (gitConfig.localEntries.get('orion.cloudrepoid') ?? '').trim();
  if (configured === 'orion' && isOrionRepoRemoteUrl(url, repoId)) {
    provider = 'orion';
  }
  return { url, provider };
};

const resolveGithubMirrorFromConfig = async (gitRoot, gitConfig) => {
  const mirrorUrl = (gitConfig.localEntries.get('orion.githubmirrorurl') ?? '').trim();
  if (mirrorUrl && sourceProviderForRemoteUrl(mirrorUrl) === 'github') return mirrorUrl;
  let githubUrl = (gitConfig.firstRemoteUrls.get('remote.github.url') ?? '').trim();
  if (needsRemoteUrlRewrite(githubUrl, gitConfig)) {
    try {
      const { stdout } = await execFileAsync('git', ['--no-optional-locks', '-C', gitRoot, 'remote', 'get-url', 'github']);
      githubUrl = stdout.trim();
    } catch {}
  }
  if (githubUrl && sourceProviderForRemoteUrl(githubUrl) === 'github') return githubUrl;
  return null;
};

export const readOriginRemote = async (gitRoot) => {
  const gitConfig = await readEffectiveGitConfig(gitRoot);
  return resolveOriginFromConfig(gitRoot, gitConfig);
};

export const readGithubMirrorRemote = async (gitRoot) => {
  const gitConfig = await readEffectiveGitConfig(gitRoot);
  return resolveGithubMirrorFromConfig(gitRoot, gitConfig);
};

export const getGitStateForPath = async (projectPath) => {
  // Collapse what used to be 8-11 sequential/parallel git spawns into 3-4
  // parallel lock-free spawns (3 when gitRoot is already cached & verified):
  // 1) status --porcelain=v2 --branch -z --untracked-files=all (branch, detached OID, ahead/behind, dirty)
  // 2) config --list --show-scope -z (remotes + includes + insteadOf across all scopes, plus local orion.* metadata)
  // 3) for-each-ref refs/heads (branches + upstream)
  // 4) rev-parse --show-toplevel (skipped when resolveGitRootForSnapshot hits a verified cached root)
  const [gitRoot, statusStdout, gitConfig, branchesStdout] = await Promise.all([
    resolveGitRootForSnapshot(projectPath),
    execFileAsync(
      'git',
      ['--no-optional-locks', '-C', projectPath, 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'],
      { maxBuffer: 32 * 1024 * 1024, timeout: 30_000 }
    ).then((res) => res.stdout),
    readEffectiveGitConfig(projectPath),
    readGitBranchesRaw(projectPath),
  ]);

  const status = parseGitStatusV2Output(statusStdout);
  const [origin, githubMirrorUrl] = await Promise.all([
    resolveOriginFromConfig(gitRoot, gitConfig),
    resolveGithubMirrorFromConfig(gitRoot, gitConfig),
  ]);
  const branches = formatGitBranches(branchesStdout, status.currentBranch);

  return {
    ok: true,
    isGitRepository: true,
    root: gitRoot,
    originUrl: origin.url,
    sourceProvider: origin.provider,
    githubMirrorUrl,
    currentBranch: status.currentBranch,
    detachedHead: status.detachedHead,
    branches,
    hasUncommittedChanges: status.hasUncommittedChanges,
    ahead: status.ahead,
    behind: status.behind,
  };
};

export const validateNewBranchName = async (branchName) => {
  if (!branchName || branchName.startsWith('-')) return false;
  return commandSucceeds('git', ['check-ref-format', '--branch', branchName]);
};

export const commitMessageForEntries = (entries) => {
  if (entries.length === 0) return 'Update project';
  if (entries.length === 1) {
    const [entry] = entries;
    const verbs = {
      added: 'Add',
      copied: 'Copy',
      conflicted: 'Resolve',
      deleted: 'Remove',
      modified: 'Update',
      renamed: 'Rename',
      untracked: 'Add',
    };
    return `${verbs[entry.kind] ?? 'Update'} ${entry.relativePath}`;
  }

  const counts = entries.reduce((acc, entry) => {
    acc[entry.kind] = (acc[entry.kind] ?? 0) + 1;
    return acc;
  }, {});
  const dominant = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'modified';
  const labels = {
    added: 'new files',
    copied: 'copied files',
    conflicted: 'conflict resolutions',
    deleted: 'removed files',
    modified: 'files',
    renamed: 'renamed files',
    untracked: 'new files',
  };
  return `Update ${entries.length} ${labels[dominant] ?? 'files'}`;
};
