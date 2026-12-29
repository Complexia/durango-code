import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync, watch as fsWatch } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  bundledCliCommand,
  bundledCliEntry,
  bundledCliError,
  bundledCliVersion,
  CLI_DEFAULT_ORIGIN,
  CLI_EQUIVALENT_ORIGINS,
  runBundledCli,
} from './bundled-cli.js';
import { checkedTarget, isCommitOid, isSourceBranch, sourceCapabilities, targetCliError } from './source-target.js';
import { execFileAsync } from './shell-env.js';

// Durango workspaces (docs/workspaces.md): an isolated checkout per thread,
// owned by the bundled durango-code CLI. Main never edits the workspace
// registry (~/.durango/workspaces.json) or server-slots.json itself; it runs
// `ws new`, `ws rm`, `ws serve`, `ws stop`, `change show` and `land` with
// --json, and reads ~/.durango/workspaces.json, ~/.durango/server-slots.json
// and the workspace's own `.durango/change.json` directly (read-only) for
// status lookups without spawning a CLI process on every poll.

const WS_NEW_TIMEOUT_MS = 15 * 60_000;
const LAND_TIMEOUT_MS = 3 * 60 * 60_000;

const durangoHome = () => path.join(os.homedir(), '.durango');
const registryPath = () => path.join(durangoHome(), 'workspaces.json');
const slotsPath = () => path.join(durangoHome(), 'server-slots.json');

const jsonFileCache = new Map(); // path -> { mtimeNs, ctimeNs, size, ino, data }
const TRANSIENT_READ_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

const readCachedJsonFile = (filePath) => {
  const cached = jsonFileCache.get(filePath);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const stats = statSync(filePath, { bigint: true });
      if (
        cached &&
        cached.mtimeNs === stats.mtimeNs &&
        cached.ctimeNs === stats.ctimeNs &&
        cached.size === stats.size &&
        cached.ino === stats.ino
      ) {
        return cached.data;
      }
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      jsonFileCache.set(filePath, {
        mtimeNs: stats.mtimeNs,
        ctimeNs: stats.ctimeNs,
        size: stats.size,
        ino: stats.ino,
        data: parsed,
      });
      return parsed;
    } catch (error) {
      const code = error?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        jsonFileCache.delete(filePath);
        return null;
      }
      if (TRANSIENT_READ_CODES.has(code)) {
        if (attempt === 0) continue;
        // On Windows, a concurrent atomic renameSync can briefly raise
        // EBUSY/EPERM/EACCES; keep the last-known-good snapshot rather than
        // flashing registered:false / server:null.
        return cached ? cached.data : null;
      }
      jsonFileCache.delete(filePath);
      return null;
    }
  }
  return cached ? cached.data : null;
};

const readCachedJsonFileAsync = async (filePath) => {
  const cached = jsonFileCache.get(filePath);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const stats = await fs.stat(filePath, { bigint: true });
      if (
        cached &&
        cached.mtimeNs === stats.mtimeNs &&
        cached.ctimeNs === stats.ctimeNs &&
        cached.size === stats.size &&
        cached.ino === stats.ino
      ) {
        return cached.data;
      }
      const parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
      jsonFileCache.set(filePath, {
        mtimeNs: stats.mtimeNs,
        ctimeNs: stats.ctimeNs,
        size: stats.size,
        ino: stats.ino,
        data: parsed,
      });
      return parsed;
    } catch (error) {
      const code = error?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        jsonFileCache.delete(filePath);
        return null;
      }
      if (TRANSIENT_READ_CODES.has(code)) {
        if (attempt === 0) continue;
        return cached ? cached.data : null;
      }
      jsonFileCache.delete(filePath);
      return null;
    }
  }
  return cached ? cached.data : null;
};

const pidAlive = (pid) => {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

const groupAlive = (pgid) => {
  if (typeof pgid !== 'number' || !Number.isInteger(pgid) || pgid <= 0) return false;
  if (process.platform === 'win32') return pidAlive(pgid);
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

/** Read-only view of `~/.durango/workspaces.json` (written atomically by the CLI). */
export const readWorkspaceRegistry = () => {
  const parsed = readCachedJsonFile(registryPath());
  return Array.isArray(parsed?.workspaces) ? parsed.workspaces.slice() : [];
};

const readWorkspaceRegistryAsync = async () => {
  const parsed = await readCachedJsonFileAsync(registryPath());
  return Array.isArray(parsed?.workspaces) ? parsed.workspaces.slice() : [];
};

/**
 * Read-only view of `~/.durango/server-slots.json` with live PID/process-group
 * filtering matching the durango-code CLI's `pruneState`.
 * Indexes by canonical `path` when present so same-named workspaces in
 * different repositories never alias each other, falling back to workspace name
 * only for legacy entries lacking `path`.
 */
export const readWorkspaceServerSlots = () => {
  const parsed = readCachedJsonFile(slotsPath());
  const running = new Set();
  const runningPaths = new Set();
  const queued = new Set();
  const queuedPaths = new Set();
  if (Array.isArray(parsed?.running)) {
    for (const server of parsed.running) {
      if (!(pidAlive(server?.pid) || groupAlive(server?.childPid))) continue;
      if (typeof server?.path === 'string' && server.path.trim()) {
        runningPaths.add(realpath(server.path));
      } else if (typeof server?.workspace === 'string' && server.workspace) {
        running.add(server.workspace);
      }
    }
  }
  if (Array.isArray(parsed?.queue)) {
    for (const waiter of parsed.queue) {
      if (!pidAlive(waiter?.pid)) continue;
      if (typeof waiter?.path === 'string' && waiter.path.trim()) {
        queuedPaths.add(realpath(waiter.path));
      } else if (typeof waiter?.workspace === 'string' && waiter.workspace) {
        queued.add(waiter.workspace);
      }
    }
  }
  return { running, runningPaths, queued, queuedPaths };
};

const readWorkspaceServerSlotsAsync = async (memo) => {
  const parsed = await readCachedJsonFileAsync(slotsPath());
  const running = new Set();
  const runningPaths = new Set();
  const queued = new Set();
  const queuedPaths = new Set();
  if (Array.isArray(parsed?.running)) {
    const runningPathPromises = [];
    for (const server of parsed.running) {
      if (!(pidAlive(server?.pid) || groupAlive(server?.childPid))) continue;
      if (typeof server?.path === 'string' && server.path.trim()) {
        runningPathPromises.push(realpathAsync(server.path, memo));
      } else if (typeof server?.workspace === 'string' && server.workspace) {
        running.add(server.workspace);
      }
    }
    for (const resolved of await Promise.all(runningPathPromises)) runningPaths.add(resolved);
  }
  if (Array.isArray(parsed?.queue)) {
    const queuedPathPromises = [];
    for (const waiter of parsed.queue) {
      if (!pidAlive(waiter?.pid)) continue;
      if (typeof waiter?.path === 'string' && waiter.path.trim()) {
        queuedPathPromises.push(realpathAsync(waiter.path, memo));
      } else if (typeof waiter?.workspace === 'string' && waiter.workspace) {
        queued.add(waiter.workspace);
      }
    }
    for (const resolved of await Promise.all(queuedPathPromises)) queuedPaths.add(resolved);
  }
  return { running, runningPaths, queued, queuedPaths };
};

const workspaceServerSlotState = (slots, { canonicalPath, name }) => {
  if (canonicalPath && slots.runningPaths?.has(canonicalPath)) return 'running';
  if (name && slots.running?.has(name)) return 'running';
  if (canonicalPath && slots.queuedPaths?.has(canonicalPath)) return 'queued';
  if (name && slots.queued?.has(name)) return 'queued';
  return null;
};

/**
 * Verifies that `targetPath` matches a registered workspace's canonical path in
 * `~/.durango/workspaces.json` and resolves to an existing real directory (not a
 * file or a symlink to a file) before passing it to `shell.openPath`.
 */
export const resolveOpenableWorkspaceDir = (targetPath) => {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return { ok: false, error: 'Missing workspace path.' };
  }
  let targetCanonical;
  try {
    targetCanonical = realpathSync(targetPath);
  } catch {
    return { ok: false, error: 'Workspace folder not found.' };
  }
  const matched = readWorkspaceRegistry().find((entry) => {
    if (typeof entry?.path !== 'string' || !entry.path) return false;
    try {
      return realpathSync(entry.path) === targetCanonical;
    } catch {
      return false;
    }
  });
  if (!matched) {
    return { ok: false, error: 'Path is not a registered Durango workspace.' };
  }
  try {
    const lstat = lstatSync(targetCanonical);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
      return { ok: false, error: 'Workspace path is not a directory.' };
    }
    const stat = statSync(targetCanonical);
    if (!stat.isDirectory()) {
      return { ok: false, error: 'Workspace path is not a directory.' };
    }
  } catch {
    return { ok: false, error: 'Workspace folder not found.' };
  }
  return { ok: true, path: targetCanonical };
};

const realpath = (value) => {
  try {
    return realpathSync(value);
  } catch {
    return path.resolve(value);
  }
};

const createRealpathMemo = () => new Map();

const realpathAsync = (value, memo) => {
  if (memo?.has(value)) return memo.get(value);
  const promise = fs.realpath(value).catch(() => path.resolve(value));
  if (memo) memo.set(value, promise);
  return promise;
};

const pathExistsAsync = async (targetPath) => {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
};

const isRealDirectoryAsync = async (targetPath) => {
  try {
    const stat = await fs.lstat(targetPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
};

const git = async (cwd, args) => (await execFileAsync('git', ['-C', cwd, ...args], { timeout: 15_000 })).stdout.trim();

/**
 * Whether threads in `projectPath` get a workspace: it must be inside the main
 * checkout of a git repository with a durango.toml at its root. A project that
 * is itself a worktree (a workspace opened as a project, say) is not eligible —
 * workspaces are always cut from the base checkout.
 */
export const inspectDurangoWorkspaceProject = async (projectPath) => {
  if (typeof projectPath !== 'string' || !projectPath || !(await pathExistsAsync(projectPath))) {
    return { ok: true, eligible: false, reason: 'missing' };
  }
  const memo = createRealpathMemo();
  let gitRoot;
  try {
    gitRoot = await realpathAsync(await git(projectPath, ['rev-parse', '--show-toplevel']), memo);
  } catch {
    return { ok: true, eligible: false, reason: 'not-git' };
  }
  let baseRoot = gitRoot;
  try {
    const listing = await git(gitRoot, ['worktree', 'list', '--porcelain']);
    const first = /^worktree (.+)$/m.exec(listing)?.[1];
    if (first) baseRoot = await realpathAsync(first, memo);
  } catch {}
  if (baseRoot !== gitRoot) return { ok: true, eligible: false, reason: 'worktree', gitRoot, baseRoot };
  if (!(await pathExistsAsync(path.join(baseRoot, 'durango.toml')))) {
    return { ok: true, eligible: false, reason: 'no-config', gitRoot, baseRoot };
  }
  const relativeDir = path.relative(gitRoot, await realpathAsync(projectPath, memo));
  return { ok: true, eligible: true, gitRoot, baseRoot, relativeDir: relativeDir.startsWith('..') ? '' : relativeDir };
};

const workspaceFromCli = (workspace, relativeDir) => {
  const targets = Array.isArray(workspace.targets)
    ? workspace.targets.filter((target) => typeof target === 'string' && target.trim()).map((target) => target.trim())
    : [];
  return {
    name: workspace.name,
    ...(workspace.targetBranch != null ? { targetBranch: workspace.targetBranch } : {}),
    ...(workspace.baseOid ? { baseOid: workspace.baseOid } : {}),
    path: workspace.path,
    workingDir: relativeDir ? path.join(workspace.path, relativeDir) : workspace.path,
    repo: workspace.repo,
    portBase: workspace.portBase,
    portBlock: workspace.portBlock,
    createdAt: workspace.createdAt ?? new Date().toISOString(),
    ...(targets.length > 0 ? { targets } : {}),
  };
};

const normalizeRelDir = (value) =>
  String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');

/**
 * Strips a TOML inline comment (`# ...`) outside quoted strings.
 */
const stripTomlComment = (line) => {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
};

/**
 * Extracts string elements from a TOML string array literal (`["a", "b"]`).
 */
const parseTomlStringArray = (raw) => {
  const items = [];
  const pattern = /"((?:\\.|[^"\\])*)"|'([^']*)'/g;
  let match;
  while ((match = pattern.exec(raw)) !== null) {
    const value = match[1] !== undefined ? match[1].replace(/\\(["\\])/g, '$1') : match[2];
    if (typeof value === 'string') items.push(value);
  }
  return items;
};

const parseDurangoTargetsToml = (text, rel) => {
  const matched = [];
  const seen = new Set();
  let currentTarget = null;
  let collectingRoots = false;
  let rootsBuffer = '';

  const flushRoots = () => {
    if (!currentTarget || !collectingRoots) return;
    const roots = parseTomlStringArray(rootsBuffer);
    const hits = roots.some((rawRoot) => {
      const root = normalizeRelDir(rawRoot);
      if (!root || root === '.') return true;
      return rel === root || rel.startsWith(`${root}/`) || root.startsWith(`${rel}/`);
    });
    if (hits && !seen.has(currentTarget)) {
      seen.add(currentTarget);
      matched.push(currentTarget);
    }
    collectingRoots = false;
    rootsBuffer = '';
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (collectingRoots) {
      rootsBuffer += ` ${line}`;
      if (line.includes(']')) flushRoots();
      continue;
    }
    const section = /^\[([^[\]]+)\]$/.exec(line);
    if (section) {
      const header = section[1].trim();
      const targetMatch = /^target\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9._-]+))$/.exec(header);
      currentTarget = targetMatch ? (targetMatch[1] ?? targetMatch[2] ?? targetMatch[3]) : null;
      continue;
    }
    if (!currentTarget) continue;
    const rootsMatch = /^roots\s*=\s*(.+)$/.exec(line);
    if (rootsMatch) {
      rootsBuffer = rootsMatch[1];
      collectingRoots = true;
      if (rootsBuffer.includes(']')) flushRoots();
    }
  }
  flushRoots();
  return matched;
};

/**
 * Inspects `<baseRoot>/durango.toml` for `[target.<name>]` sections whose
 * `roots` match `relativeDir` (e.g., when a sub-package of a monorepo like
 * `apps/web` is opened as a project). Returns matching target
 * names in declaration order.
 */
export const inferDurangoTargetsForDir = (baseRoot, relativeDir) => {
  const rel = normalizeRelDir(relativeDir);
  if (!rel || typeof baseRoot !== 'string' || !baseRoot) return [];
  let text;
  try {
    text = readFileSync(path.join(baseRoot, 'durango.toml'), 'utf8');
  } catch {
    return [];
  }
  return parseDurangoTargetsToml(text, rel);
};

const inferDurangoTargetsForDirAsync = async (baseRoot, relativeDir) => {
  const rel = normalizeRelDir(relativeDir);
  if (!rel || typeof baseRoot !== 'string' || !baseRoot) return [];
  let text;
  try {
    text = await fs.readFile(path.join(baseRoot, 'durango.toml'), 'utf8');
  } catch {
    return [];
  }
  return parseDurangoTargetsToml(text, rel);
};

const parseSemver = (version) => {
  if (typeof version !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
};

const semverAtLeast = (version, minMajor, minMinor, minPatch) => {
  const parsed = parseSemver(version);
  if (!parsed) return true; // unknown/dev version: assume capable and rely on runtime fallback
  const [major, minor, patch] = parsed;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
};

/**
 * `durango-code 0.13.0` declares `--target` in its global option parser (for
 * `deploys hotfix`), so `ws new --target` is silently accepted and ignored on
 * `< 0.14.0`. Require `>= 0.14.0` (defaulting to `true` when unknown/dev).
 */
export const cliSupportsWorkspaceTargets = (version) => semverAtLeast(version, 0, 14, 0);

/** `ws sync` was introduced in `durango-code >= 0.14.0` (defaults to `true` when unknown/dev). */
export const cliSupportsWorkspaceSync = (version) => semverAtLeast(version, 0, 14, 0);

/** `ws seed` was introduced in `durango-code >= 0.14.0` (defaults to `true` when unknown/dev). */
export const cliSupportsWorkspaceSeeds = (version) => semverAtLeast(version, 0, 14, 0);

/** `ws warm` and `ws new --lazy-deps` were introduced in `durango-code >= 0.17.0` (defaults to `true` when unknown/dev). */
export const cliSupportsWorkspaceWarm = (version) => semverAtLeast(version, 0, 17, 0);

const landRuns = new Map(); // canonical workspace path (or `change:<id>`) -> { promise, startedAt }
const syncRuns = new Map(); // canonical workspace path -> { promise, startedAt }
const seedRuns = new Map(); // canonical repo/seed key -> { promise, startedAt }
const serveRuns = new Map(); // workspace path -> { child, queued }
const warmRuns = new Map(); // canonical baseRoot -> Promise<...>
const warmLastFinishedAt = new Map(); // canonical baseRoot -> timestamp ms
const warmTimers = new Map(); // canonical baseRoot -> Timeout
const depsRuns = new Map(); // canonical workspace path -> Promise<...>

const WARM_COOLDOWN_MS = 15_000;
const WARM_REPLENISH_DELAY_MS = 2_000;

/**
 * Ensures a pre-warmed spare workspace exists for `projectPath` (`ws warm`)
 * so subsequent `ws new` and machine handovers claim a ready worktree with
 * cloned dependencies in under a second. Deduplicated per repository and safe
 * to invoke fire-and-forget on older bundled CLIs.
 */
export const warmDurangoWorkspaceSpare = async ({
  projectPath,
  count = 1,
  targets,
  env,
  cliRunner = runBundledCli,
  cliVersion,
  force = false,
} = {}) => {
  const supportsWarm =
    cliVersion !== undefined
      ? cliSupportsWorkspaceWarm(cliVersion)
      : cliRunner !== runBundledCli
        ? true
        : cliSupportsWorkspaceWarm(bundledCliVersion());
  if (!supportsWarm) return { ok: false, unsupported: true };
  const project = await inspectDurangoWorkspaceProject(projectPath);
  if (!project.eligible) return { ok: false, error: 'Not a Durango workspace repository.' };
  const key = project.baseRoot;
  const existing = warmRuns.get(key);
  if (existing) return existing;
  if (!force) {
    const lastAt = warmLastFinishedAt.get(key) ?? 0;
    if (Date.now() - lastAt < WARM_COOLDOWN_MS) return { ok: true, skipped: true };
  }
  const normalizedTargets = Array.isArray(targets)
    ? [...new Set(targets.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim()))]
    : [];
  const args = [
    'ws',
    'warm',
    '--repo',
    project.baseRoot,
    '--count',
    String(Math.max(1, Math.min(4, Math.floor(count || 1)))),
    ...(normalizedTargets.length > 0 ? ['--target', normalizedTargets.join(',')] : []),
    '--json',
  ];
  const promise = (async () => {
    try {
      const result = await cliRunner(args, {
        cwd: project.baseRoot,
        env,
        timeout: WS_NEW_TIMEOUT_MS,
      });
      if (result.json?.ok) {
        return {
          ok: true,
          spares: Array.isArray(result.json.spares) ? result.json.spares : [],
          created: Number(result.json.created) || 0,
          refreshed: Number(result.json.refreshed) || 0,
        };
      }
      const errText = bundledCliError(result, 'durango-code ws warm failed.');
      if (/Unknown ws command:\s*warm/i.test(errText)) {
        return { ok: false, unsupported: true };
      }
      return { ok: false, error: errText };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      warmRuns.delete(key);
      warmLastFinishedAt.set(key, Date.now());
    }
  })();
  warmRuns.set(key, promise);
  return promise;
};

/** Schedules a debounced background spare-pool replenishment for `projectPath`. */
export const scheduleWarmDurangoWorkspaceSpare = (projectPath, options = {}) => {
  if (typeof projectPath !== 'string' || !projectPath.trim()) return;
  const key = realpath(projectPath);
  const existingTimer = warmTimers.get(key);
  if (existingTimer) clearTimeout(existingTimer);
  const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, options.delayMs) : WARM_REPLENISH_DELAY_MS;
  const timer = setTimeout(() => {
    warmTimers.delete(key);
    void warmDurangoWorkspaceSpare({ projectPath, ...options, force: true }).catch(() => {});
  }, delayMs);
  timer.unref?.();
  warmTimers.set(key, timer);
};

/**
 * Materializes dependencies into an existing workspace (`ws deps`) in the
 * background after a cold-pool `--lazy-deps` workspace creation. Deduplicated
 * per canonical workspace path.
 */
export const materializeDurangoWorkspaceDeps = async ({
  path: workspacePath,
  name,
  repo,
  targets,
  env,
  cliRunner = runBundledCli,
} = {}) => {
  if (typeof name !== 'string' || !name) return { ok: false, error: 'Missing workspace name.' };
  const key = typeof workspacePath === 'string' && workspacePath ? await realpathAsync(workspacePath) : name;
  const existing = depsRuns.get(key);
  if (existing) return existing;
  const normalizedTargets = Array.isArray(targets)
    ? [...new Set(targets.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim()))]
    : [];
  const args = [
    'ws',
    'deps',
    name,
    ...(typeof repo === 'string' && repo ? ['--repo', repo] : []),
    ...(normalizedTargets.length > 0 ? ['--target', normalizedTargets.join(',')] : ['--all']),
    '--json',
  ];
  const promise = (async () => {
    try {
      const cwd = typeof workspacePath === 'string' && workspacePath && (await pathExistsAsync(workspacePath))
        ? workspacePath
        : typeof repo === 'string' && repo && (await pathExistsAsync(repo))
          ? repo
          : undefined;
      const result = await cliRunner(args, { cwd, env, timeout: WS_NEW_TIMEOUT_MS });
      if (result.json?.ok) return { ok: true, clones: result.json.clones ?? [] };
      return { ok: false, error: bundledCliError(result, 'durango-code ws deps failed.') };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      depsRuns.delete(key);
    }
  })();
  depsRuns.set(key, promise);
  return promise;
};

/**
 * `ws new` from the project's base checkout. A name taken by an earlier
 * workspace gets a numeric suffix rather than failing the thread's turn.
 * `threadId` (DURANGO_THREAD_ID, which CLIs without thread support ignore)
 * records the thread on the workspace, so the changes opened from it carry it
 * and a Durango task linked to the thread follows them.
 */
export const createDurangoWorkspace = async ({
  projectPath,
  name,
  threadId,
  targets: explicitTargets,
  from,
  targetBranch,
  expectedRepoId,
  defaultTarget = false,
  targetBaseOid,
  fetchImpl,
  fast = false,
  replenishSpare,
  env,
  cliRunner = runBundledCli,
  cliVersion,
}) => {
  const project = await inspectDurangoWorkspaceProject(projectPath);
  if (!project.eligible) {
    return { ok: false, error: 'This project is not in a Durango repository (no durango.toml at its root).' };
  }
  let legacyDefaultOid;
  if (targetBranch !== undefined || targetBaseOid !== undefined || expectedRepoId !== undefined) {
    if (!isSourceBranch(targetBranch) || from != null || (targetBaseOid !== undefined && !isCommitOid(targetBaseOid))) {
      return { ok: false, error: 'Invalid Source workspace target or base.' };
    }
    if (expectedRepoId !== undefined && (!expectedRepoId ||
        expectedRepoId !== await resolveCloudRepoId({ repoPath: project.baseRoot, bypassCache: true }))) {
      return { ok: false, error: 'Source repository changed. Choose the correct project and branch again.' };
    }
    const caps = await sourceCapabilities(cliRunner, { cwd: project.baseRoot, env });
    if (caps.targetBranch !== true && defaultTarget && expectedRepoId && !targetBaseOid) {
      // Legacy ws new follows the repository default. Recheck it at creation
      // (possibly a later turn) and reject a CLI fallback to stale local HEAD.
      const tip = await sourceDefaultBranch(expectedRepoId, { env, fetchImpl });
      if (tip.name !== targetBranch || !tip.canWrite) {
        return { ok: false, error: 'The default branch or access changed. Refresh the workspace target.' };
      }
      legacyDefaultOid = tip.oid;
    } else if (caps.targetBranch !== true || (targetBaseOid && caps.workspaceTargetBase !== true)) {
      return { ok: false, error: targetCliError };
    }
  }
  const normalizedExplicitTargets = Array.isArray(explicitTargets)
    ? [...new Set(explicitTargets.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim()))]
    : [];
  const targets =
    normalizedExplicitTargets.length > 0
      ? normalizedExplicitTargets
      : await inferDurangoTargetsForDirAsync(project.baseRoot, project.relativeDir);
  const resolvedVersion = cliVersion !== undefined ? cliVersion : cliRunner !== runBundledCli ? undefined : bundledCliVersion();
  const supportsTargets =
    cliVersion !== undefined
      ? cliSupportsWorkspaceTargets(cliVersion)
      : cliRunner !== runBundledCli
        ? true
        : cliSupportsWorkspaceTargets(resolvedVersion);
  const supportsWarm =
    cliVersion !== undefined
      ? cliSupportsWorkspaceWarm(cliVersion)
      : cliRunner !== runBundledCli
        ? true
        : cliSupportsWorkspaceWarm(resolvedVersion);
  const fromRev = typeof from === 'string' && from.trim() ? from.trim() : null;
  let includeTargets = targets.length > 0 && supportsTargets;
  let includeLazyDeps = Boolean(fast) && supportsWarm;
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const candidate = attempt === 0 ? name : `${name.slice(0, 45)}-${attempt + 1}`;
    const buildArgs = (withTargets, withLazyDeps) => [
      'ws',
      'new',
      candidate,
      '--repo',
      project.baseRoot,
      ...(fromRev ? ['--from', fromRev] : []),
      ...(targetBranch && !legacyDefaultOid ? ['--target-branch', targetBranch] : []),
      ...(targetBaseOid ? ['--base', targetBaseOid] : []),
      ...(withTargets && targets.length > 0 ? ['--target', targets.join(',')] : []),
      ...(withLazyDeps ? ['--lazy-deps'] : []),
      '--json',
    ];
    const runOpts = {
      cwd: project.baseRoot,
      env: typeof threadId === 'string' && threadId ? { ...env, DURANGO_THREAD_ID: threadId } : env,
      timeout: WS_NEW_TIMEOUT_MS,
    };
    let result = await cliRunner(buildArgs(includeTargets, includeLazyDeps), runOpts);
    for (let fallbackStep = 0; fallbackStep < 2 && !(result.json?.ok && result.json.workspace); fallbackStep += 1) {
      const errText = bundledCliError(result, '');
      if (includeLazyDeps && /Unknown option '--lazy-deps'/i.test(errText)) {
        includeLazyDeps = false;
        result = await cliRunner(buildArgs(includeTargets, false), runOpts);
        continue;
      }
      if (includeTargets && /Unknown option '--target'|unknown target|no target/i.test(errText)) {
        includeTargets = false;
        result = await cliRunner(buildArgs(false, includeLazyDeps), runOpts);
        continue;
      }
      break;
    }
    if (result.json?.ok && result.json.workspace) {
      const workspace = workspaceFromCli(result.json.workspace, project.relativeDir);
      if ((targetBranch && workspace.targetBranch !== targetBranch && !(defaultTarget && !workspace.targetBranch)) ||
          (legacyDefaultOid && workspace.baseOid !== legacyDefaultOid) ||
          (targetBaseOid && workspace.baseOid !== targetBaseOid)) {
        const cleanup = await removeDurangoWorkspace({
          name: workspace.name, repo: workspace.repo, path: workspace.path,
          expectedPath: workspace.path, expectedCreatedAt: workspace.createdAt, cliRunner,
        });
        return { ok: false, error: 'The CLI did not preserve the requested branch or base. Choose the target again.' +
          (cleanup.ok ? '' : ` Check ${workspace.path}. ${cleanup.error}`) };
      }
      const depsPending = result.json.depsPending === true;
      const claimedFromSpare = result.json.claimedFromSpare === true;
      if (depsPending) {
        void materializeDurangoWorkspaceDeps({
          path: workspace.path,
          name: workspace.name,
          repo: project.baseRoot,
          targets: includeTargets ? targets : [],
          env,
          cliRunner,
        }).catch(() => {});
      }
      const autoWarmEnabled = (env?.DURANGO_AUTO_WARM ?? process.env.DURANGO_AUTO_WARM) === '1';
      const shouldReplenish =
        replenishSpare !== undefined ? Boolean(replenishSpare) : autoWarmEnabled && cliRunner === runBundledCli && supportsWarm;
      if (shouldReplenish && (claimedFromSpare || fast)) {
        scheduleWarmDurangoWorkspaceSpare(project.baseRoot, { env, cliRunner, cliVersion });
      }
      return {
        ok: true,
        workspace,
        failedClones: (result.json.clones ?? []).filter((clone) => !clone.ok).map((clone) => clone.path),
        hints: result.json.hints ?? [],
        configErrors: result.json.configErrors ?? [],
        claimedFromSpare,
        depsPending,
      };
    }
    lastError = bundledCliError(result, 'durango-code ws new failed.');
    if (!/already exists|already uses the workspace directory/i.test(lastError)) break;
  }
  return { ok: false, error: lastError };
};

/**
 * A workspace an agent made itself (`durango-code ws new` in a turn), by name,
 * from the workspace registry (`~/.durango/workspaces.json`). Null when the
 * CLI doesn't know it, its directory is gone, or it belongs to another repo.
 */
export const findDurangoWorkspace = async ({ projectPath, name }) => {
  const project = await inspectDurangoWorkspaceProject(projectPath);
  if (!project.eligible) return { ok: true, workspace: null };
  const memo = createRealpathMemo();
  const registry = await readWorkspaceRegistryAsync();
  let entry = null;
  for (const workspace of registry) {
    if (workspace?.spare === true || workspace?.name !== name || typeof workspace.path !== 'string') continue;
    if (!(await pathExistsAsync(workspace.path))) continue;
    if ((await realpathAsync(workspace.repo ?? '', memo)) === project.baseRoot) {
      entry = workspace;
      break;
    }
  }
  return { ok: true, workspace: entry ? workspaceFromCli(entry, project.relativeDir) : null };
};

/**
 * All existing registered workspaces in `~/.durango/workspaces.json` associated
 * with `threadId` (e.g. parallel subagents or swarm workers sharing a thread).
 * Reads the registry directly with zero subprocess spawns.
 */
export const listThreadDurangoWorkspaces = ({ threadId, projectPath } = {}) => {
  if (typeof threadId !== 'string' || !threadId) return { ok: true, workspaces: [] };
  const canonicalProject = typeof projectPath === 'string' && projectPath && existsSync(projectPath) ? realpath(projectPath) : null;
  const seen = new Set();
  const workspaces = [];
  for (const entry of readWorkspaceRegistry()) {
    if (entry?.spare === true) continue;
    if (entry?.threadId !== threadId) continue;
    if (typeof entry.path !== 'string' || !entry.path || !existsSync(entry.path)) continue;
    const canonicalPath = realpath(entry.path);
    if (seen.has(canonicalPath)) continue;
    seen.add(canonicalPath);
    let relativeDir = '';
    if (canonicalProject && typeof entry.repo === 'string' && entry.repo && existsSync(entry.repo)) {
      const rel = path.relative(realpath(entry.repo), canonicalProject);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) relativeDir = rel;
    }
    workspaces.push({ ...workspaceFromCli(entry, relativeDir), adopted: true });
  }
  return { ok: true, workspaces };
};

/** Looks up the scoped `--target` list for a registered workspace path, if any. */
export const lookupDurangoWorkspaceTargets = (workspacePath) => {
  if (typeof workspacePath !== 'string' || !workspacePath) return [];
  const canonical = realpath(workspacePath);
  const entry = readWorkspaceRegistry().find(
    (workspace) => typeof workspace?.path === 'string' && workspace.path && realpath(workspace.path) === canonical
  );
  if (!entry || !Array.isArray(entry.targets)) return [];
  return entry.targets
    .filter((target) => typeof target === 'string' && target.trim())
    .map((target) => target.trim());
};

/**
 * `ws sync <name> --json`: rebases or fast-forwards onto the workspace target.
 * Deduplicates in-flight syncs per canonical workspace path, refuses while a
 * `land` run is active on the same workspace, and gracefully reports
 * `{ ok: false, unsupported: true }` when an older bundled CLI predates `ws sync`.
 */
export const syncDurangoWorkspace = async ({
  path: workspacePath,
  name,
  repo,
  targetBranch,
  env,
  fetchImpl,
  cliRunner = runBundledCli,
  cliVersion,
} = {}) => {
  if (typeof name !== 'string' || !name) return { ok: false, error: 'Missing workspace name.' };

  const memo = createRealpathMemo();
  let canonicalPath = null;
  if (typeof workspacePath === 'string' && workspacePath) {
    canonicalPath = realpath(workspacePath);
    memo.set(workspacePath, Promise.resolve(canonicalPath));
  } else {
    const canonicalRepo = typeof repo === 'string' && repo ? await realpathAsync(repo, memo) : null;
    const registry = await readWorkspaceRegistryAsync();
    let entry = null;
    for (const candidate of registry) {
      if (candidate?.name !== name) continue;
      if (!canonicalRepo || (typeof candidate.repo === 'string' && (await realpathAsync(candidate.repo, memo)) === canonicalRepo)) {
        entry = candidate;
        break;
      }
    }
    if (typeof entry?.path === 'string' && entry.path) {
      canonicalPath = await realpathAsync(entry.path, memo);
    }
  }
  const runKey = canonicalPath ?? `${name}\0${typeof repo === 'string' && repo ? await realpathAsync(repo, memo) : ''}`;

  if ((canonicalPath && landRuns.has(canonicalPath)) || (workspacePath && landRuns.has(workspacePath))) {
    return {
      ok: false,
      error: 'Cannot sync workspace while a land operation is in progress.',
      conflict: false,
      conflictFiles: null,
    };
  }

  const existing = syncRuns.get(runKey);
  if (existing) return existing.promise;

  const supportsSync =
    cliVersion !== undefined
      ? cliSupportsWorkspaceSync(cliVersion)
      : cliRunner !== runBundledCli
        ? true
        : cliSupportsWorkspaceSync(bundledCliVersion());
  if (!supportsSync) {
    return {
      ok: false,
      error: 'durango-code ws sync requires CLI >= 0.14.0.',
      conflict: false,
      conflictFiles: null,
      unsupported: true,
    };
  }

  const args = ['ws', 'sync', name, ...(typeof repo === 'string' && repo ? ['--repo', repo] : []), '--json'];
  const promise = Promise.resolve()
    .then(async () => {
      const cwd =
        typeof workspacePath === 'string' && workspacePath && (await pathExistsAsync(workspacePath))
          ? workspacePath
          : typeof repo === 'string' && repo && (await pathExistsAsync(repo))
            ? repo
            : os.homedir();
      const destination = await lookupWorkspaceDestinationAsync(canonicalPath, memo);
      const branch = checkedTarget(targetBranch, destination.targetBranch);
      if (!destination.targetBranch && destination.local?.changeId) {
        const change = await showSourceChange({ cwd, changeId: destination.local.changeId, env, fetchImpl, cliRunner });
        checkedTarget(targetBranch, change?.branch);
        await verifyDefaultBranch({ cwd, branch: change?.branch, repoId: change?.repoId, env, fetchImpl });
      } else if (branch) {
        if (branch !== destination.targetBranch || destination.entry?.name !== name ||
            (repo && (await realpathAsync(destination.entry.repo, memo)) !== (await realpathAsync(repo, memo)))) {
          throw new Error('The workspace target changed. Refresh before syncing.');
        }
        const caps = await sourceCapabilities(cliRunner, { cwd, env });
        if (caps.targetBranch !== true || caps.workspaceTargetBase !== true) throw new Error(targetCliError);
        args.push('--target-branch', branch);
      }
      const result = await cliRunner(args, { cwd, env, timeout: 120_000 });
      if (result.json?.ok) {
        return {
          ok: true,
          upToDate: Boolean(result.json.upToDate),
          baseOid: typeof result.json.baseOid === 'string' ? result.json.baseOid : null,
          previousBase: typeof result.json.previousBase === 'string' ? result.json.previousBase : null,
          branch: typeof result.json.branch === 'string' ? result.json.branch : null,
          hints: Array.isArray(result.json.hints) ? result.json.hints : [],
        };
      }
      const error = bundledCliError(result, 'durango-code ws sync failed.');
      const unsupported = /Unknown ws command/i.test(error);
      const conflict = !unsupported && (result.code === 3 || result.json?.conflict === true || /conflict/i.test(error));
      const conflictFiles = Array.isArray(result.json?.conflictFiles) ? result.json.conflictFiles : null;
      return {
        ok: false,
        error,
        conflict,
        conflictFiles,
        exitCode: result.code,
        ...(unsupported ? { unsupported: true } : {}),
      };
    })
    .catch((error) => ({ ok: false, error: error?.message ?? String(error), conflict: false, conflictFiles: null }))
    .finally(() => {
      if (syncRuns.get(runKey)?.promise === promise) syncRuns.delete(runKey);
    });
  syncRuns.set(runKey, { promise, startedAt: Date.now() });
  return promise;
};

/**
 * `ws rm`. Without `force` the CLI refuses while the workspace holds work that
 * has not landed; that refusal comes back as `unlanded` so the renderer can
 * ask before discarding it. A workspace the CLI no longer knows is reported
 * as removed.
 */
export const removeDurangoWorkspace = async ({
  name,
  repo,
  path: workspacePath,
  force = false,
  expectedPath,
  expectedCreatedAt,
  expectedFingerprint,
  stopServer = false,
  cliRunner = runBundledCli,
}) => {
  const memo = createRealpathMemo();
  const findRegistryEntryByNameRepo = async (registry) => {
    const canonicalRepo = repo ? await realpathAsync(repo, memo) : null;
    for (const candidate of registry) {
      if (candidate?.name !== name) continue;
      if (!canonicalRepo || (typeof candidate.repo === 'string' && (await realpathAsync(candidate.repo, memo)) === canonicalRepo)) {
        return candidate;
      }
    }
    return undefined;
  };
  let verifiedPath = workspacePath;
  if (expectedPath || expectedCreatedAt || expectedFingerprint) {
    const registry = await readWorkspaceRegistryAsync();
    const entry = await findRegistryEntryByNameRepo(registry);
    if (!entry) return { ok: true, alreadyRemoved: true };
    if (expectedPath && (await realpathAsync(entry.path ?? '', memo)) !== (await realpathAsync(expectedPath, memo))) {
      return { ok: false, error: 'Workspace registration changed since the last scan; rescan before removing.' };
    }
    if (expectedCreatedAt && entry.createdAt !== expectedCreatedAt) {
      return { ok: false, error: 'Workspace was recreated since the last scan; rescan before removing.' };
    }
    if (expectedFingerprint && (await pathExistsAsync(entry.path))) {
      const current = await workspaceStateFingerprint(entry.path, entry.baseOid);
      if (!current || current !== expectedFingerprint) {
        return { ok: false, changed: true, error: 'Workspace contents changed since you reviewed the diff; inspect the updated diff first.' };
      }
    }
    verifiedPath = entry.path;
  }
  if (stopServer && typeof verifiedPath === 'string' && verifiedPath) {
    await stopDurangoWorkspaceServer({ path: verifiedPath, name, repo });
  }
  const cwd = repo && (await pathExistsAsync(repo)) ? repo : os.homedir();
  const buildArgs = (includeExpected) => [
    'ws',
    'rm',
    name,
    ...(repo ? ['--repo', repo] : []),
    ...(includeExpected && expectedCreatedAt ? ['--expected-created-at', expectedCreatedAt] : []),
    '--json',
    ...(force ? ['--force'] : []),
  ];
  let result = await cliRunner(buildArgs(Boolean(expectedCreatedAt)), { cwd, timeout: 120_000 });
  if (expectedCreatedAt && !result.json?.ok) {
    const errText = bundledCliError(result, '');
    if (/Unknown option '--expected-created-at'/i.test(errText)) {
      // Re-verify registration identity right before retrying on an older bundled CLI.
      const latest = await findRegistryEntryByNameRepo(await readWorkspaceRegistryAsync());
      if (!latest) return { ok: true, alreadyRemoved: true };
      if (
        latest.createdAt !== expectedCreatedAt ||
        (expectedPath && (await realpathAsync(latest.path ?? '', memo)) !== (await realpathAsync(expectedPath, memo)))
      ) {
        return { ok: false, error: 'Workspace registration changed since the last scan; rescan before removing.' };
      }
      result = await cliRunner(buildArgs(false), { cwd, timeout: 120_000 });
    }
  }
  if (result.json?.ok) return { ok: true };
  const error = bundledCliError(result, 'durango-code ws rm failed.');
  if (/^No workspace named/i.test(error)) return { ok: true, alreadyRemoved: true };
  return { ok: false, error, unlanded: /unlanded change/i.test(error) };
};

const PRUNE_TIMEOUT_MS = 10 * 60_000;
let pruneTail = Promise.resolve();
const pruneRuns = new Map(); // args key -> pending result

/**
 * `ws prune` (docs/workspaces.md): the CLI decides which workspaces are done
 * with (change merged or abandoned, or idle with no change and no edits) and
 * never touches one a process runs in. `keep` names the workspaces of threads
 * that are running; `only` limits it to the given workspaces; `dryRun` asks
 * what it would remove. Runs go one at a time; an identical pending one is shared.
 * `unsupported` means the bundled CLI predates `ws prune`.
 */
export const pruneDurangoWorkspaces = ({
  keep = [], only = [], dryRun = false, idleDays, checkMain = false, cliRunner = runBundledCli,
} = {}) => {
  const protectedPaths = new Set(keep);
  const buildArgs = (includeCheckMain) => {
    const args = ['ws', 'prune', '--json'];
    if (dryRun) args.push('--dry-run');
    if (includeCheckMain) args.push('--check-main');
    if (Number.isFinite(idleDays) && idleDays >= 0) args.push('--idle-days', String(idleDays));
    for (const dir of protectedPaths) args.push('--keep', dir);
    for (const dir of only) args.push('--only', dir);
    return args;
  };
  const args = buildArgs(checkMain === true);
  const key = JSON.stringify(args);
  const pending = pruneRuns.get(key);
  if (pending) return pending;
  const run = pruneTail
    .then(async () => {
      // Older CLIs compare against the default branch even for backports.
      // Re-read inside the queue, and retain exclusions on every retry.
      const cwd = os.homedir();
      const registry = await readWorkspaceRegistryAsync();
      const candidates = [];
      for (const ws of registry) {
        if (!ws?.path) continue;
        if (ws.targetBranch != null || (await readLocalChangeAsync(ws.path)).targetBranch != null) {
          candidates.push(ws);
        }
      }
      if (candidates.length && (await sourceCapabilities(cliRunner, { cwd })).targetBranch !== true) {
        for (const ws of candidates) protectedPaths.add(ws.path);
      }
      let result = await cliRunner(buildArgs(checkMain === true), { cwd, timeout: PRUNE_TIMEOUT_MS });
      let checkMainUnsupported = false;
      if (checkMain && !(result.json && Array.isArray(result.json.removed))) {
        const errText = bundledCliError(result, '');
        if (/Unknown option '--check-main'/i.test(errText)) {
          checkMainUnsupported = true;
          result = await cliRunner(buildArgs(false), { cwd, timeout: PRUNE_TIMEOUT_MS });
        }
      }
      if (result.json && Array.isArray(result.json.removed)) {
        // Attach registration `createdAt` from workspaces.json when an older bundled CLI omits it.
        const memo = createRealpathMemo();
        const latestRegistry = await readWorkspaceRegistryAsync();
        const createdByPath = new Map(
          await Promise.all(
            latestRegistry
              .filter((entry) => typeof entry?.path === 'string' && typeof entry?.createdAt === 'string')
              .map(async (entry) => [await realpathAsync(entry.path, memo), entry.createdAt])
          )
        );
        const enrich = async (items) =>
          Promise.all(
            (Array.isArray(items) ? items : []).map(async (item) =>
              item?.createdAt || typeof item?.path !== 'string'
                ? item
                : { ...item, createdAt: createdByPath.get(await realpathAsync(item.path, memo)) ?? null }
            )
          );
        const [removed, kept, failed] = await Promise.all([
          enrich(result.json.removed),
          enrich(result.json.kept),
          enrich(result.json.failed),
        ]);
        return {
          ok: result.json.ok !== false,
          removed,
          kept,
          failed,
          legacyDebris: Array.isArray(result.json.legacyDebris) ? result.json.legacyDebris : [],
          ...(checkMainUnsupported ? { checkMainUnsupported: true } : {}),
        };
      }
      const error = bundledCliError(result, 'durango-code ws prune failed.');
      return { ok: false, error, unsupported: /Unknown ws command/i.test(error) };
    })
    .catch((error) => ({ ok: false, error: error?.message ?? String(error) }))
    .finally(() => pruneRuns.delete(key));
  pruneRuns.set(key, run);
  pruneTail = run.then(() => undefined);
  return run;
};

/**
 * The workspace directories in `paths` that no longer exist: removed by an
 * agent's own `ws rm`, or outside the app. Cheap enough to poll.
 */
export const missingDurangoWorkspaces = (paths) => paths.filter((workspacePath) => !existsSync(workspacePath));

/** Async variant for IPC polling so up to 500 path checks never block the main loop. */
export const missingDurangoWorkspacesAsync = async (paths) => {
  if (!Array.isArray(paths) || paths.length === 0) return [];
  const missing = [];
  const concurrency = 16;
  let cursor = 0;
  const worker = async () => {
    while (cursor < paths.length) {
      const idx = cursor++;
      const workspacePath = paths[idx];
      try {
        await fs.access(workspacePath);
      } catch {
        missing.push({ idx, workspacePath });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, paths.length) }, worker));
  missing.sort((a, b) => a.idx - b.idx);
  return missing.map((item) => item.workspacePath);
};

const mtimeMsAsync = async (filePath) => {
  try {
    return (await fs.stat(filePath)).mtimeMs;
  } catch {
    return 0;
  }
};

const workspaceLastUsedMsAsync = async (workspacePath, createdAt) => {
  let gitDir = null;
  const dotGit = path.join(workspacePath, '.git');
  try {
    const content = await fs.readFile(dotGit, 'utf8');
    const match = /^gitdir:\s*(.+)$/m.exec(content);
    if (match) gitDir = path.resolve(workspacePath, match[1].trim());
  } catch {
    if (await pathExistsAsync(dotGit)) gitDir = dotGit;
  }
  const statPaths = [path.join(workspacePath, '.durango', 'change.json')];
  if (gitDir) {
    statPaths.push(
      path.join(gitDir, 'index'),
      path.join(gitDir, 'HEAD'),
      path.join(gitDir, 'logs', 'HEAD')
    );
  }
  const times = await Promise.all(statPaths.map(mtimeMsAsync));
  return Math.max(Date.parse(createdAt ?? '') || 0, ...times);
};

const readLocalChange = (workspacePath) => {
  try {
    const state = JSON.parse(readFileSync(path.join(workspacePath, '.durango', 'change.json'), 'utf8'));
    return state && typeof state === 'object' ? state : {};
  } catch {
    return {};
  }
};

// Read again at action time. A workspace can be synced, attached to a
// change or removed in a terminal while the thread is still open.
export const lookupWorkspaceDestination = (workspacePath) => {
  if (!workspacePath) return {};
  const canonical = realpath(workspacePath);
  const entry = readWorkspaceRegistry().find((item) => item?.path && realpath(item.path) === canonical);
  const local = readLocalChange(canonical);
  return {
    entry,
    local,
    targetBranch: checkedTarget(entry?.targetBranch, local.targetBranch),
    baseOid: local.baseOid ?? entry?.baseOid,
  };
};

const lookupWorkspaceDestinationAsync = async (workspacePath, memo = createRealpathMemo()) => {
  if (!workspacePath) return {};
  const [canonical, registry] = await Promise.all([
    realpathAsync(workspacePath, memo),
    readWorkspaceRegistryAsync(),
  ]);
  let entry;
  for (const item of registry) {
    if (item?.path && (await realpathAsync(item.path, memo)) === canonical) {
      entry = item;
      break;
    }
  }
  const local = await readLocalChangeAsync(canonical);
  return {
    entry,
    local,
    targetBranch: checkedTarget(entry?.targetBranch, local.targetBranch),
    baseOid: local.baseOid ?? entry?.baseOid,
  };
};

export const workspaceHandoverDestination = async (ws) => {
  const { entry, local, baseOid, targetBranch } = await lookupWorkspaceDestinationAsync(ws.path);
  const branch = checkedTarget(targetBranch, ws.targetBranch);
  if (!branch) return { baseOid };
  const repoId = await resolveCloudRepoId({ workspacePath: ws.path, bypassCache: true });
  if (!repoId || (local?.repoId && local.repoId !== repoId) || !isCommitOid(baseOid) ||
      entry?.targetBranch !== branch || (ws.createdAt && entry.createdAt !== ws.createdAt)) {
    throw new Error('The Source workspace target or base is missing or changed. Check the workspace before handover.');
  }
  return { baseOid, targetBranch: branch, repoId };
};

const CHANGE_ID = /^chg_[a-z0-9]{8,40}$/;
const VALID_CHANGE_STATUSES = new Set(['open', 'queued', 'landed', 'archived', 'abandoned']);
const BATCH_CONCURRENCY = 16;

export const validChangeId = (value) => (typeof value === 'string' && CHANGE_ID.test(value.trim()) ? value.trim() : null);
const validChangeStatus = (value) => (typeof value === 'string' && VALID_CHANGE_STATUSES.has(value) ? value : null);

const localChangeSummary = (local) => {
  if (!local || typeof local !== 'object') return null;
  const openChangeId = validChangeId(local.changeId);
  const lastChangeId = validChangeId(local.lastChangeId);
  const changeId = openChangeId ?? lastChangeId;
  if (!changeId) return null;

  const editsDigest = typeof local.editsDigest === 'string' && local.editsDigest.trim() ? local.editsDigest.trim() : null;
  const baseOid = typeof local.baseOid === 'string' && local.baseOid.trim() ? local.baseOid.trim() : null;
  const checked = local.checked && typeof local.checked === 'object' ? local.checked : null;
  // Require both matching editsDigest AND matching baseOid so checks from a prior
  // revision or missing digest can never certify a different tree.
  const checksPassed = Boolean(
    checked &&
      editsDigest &&
      baseOid &&
      typeof checked.digest === 'string' &&
      typeof checked.baseOid === 'string' &&
      checked.digest === editsDigest &&
      checked.baseOid === baseOid
  );
  const checkedTargets =
    checksPassed && checked.commands && typeof checked.commands === 'object'
      ? Object.keys(checked.commands)
          .filter((name) => typeof name === 'string' && name.trim().length > 0)
          .slice(0, 32)
      : [];
  const conflictCount = Array.isArray(local.conflictFiles)
    ? local.conflictFiles.filter((file) => typeof file === 'string' && file.trim().length > 0).length
    : 0;
  const parsedStatus = validChangeStatus(local.status);
  const status = openChangeId ? (parsedStatus ?? 'open') : (parsedStatus ?? (lastChangeId ? 'landed' : null));
  const updatedAt =
    typeof local.updatedAt === 'string' && Number.isFinite(Date.parse(local.updatedAt)) ? local.updatedAt : null;

  return {
    changeId,
    status,
    url: null,
    title: null,
    rejection: null,
    ...(checksPassed ? { checksPassed: true } : {}),
    ...(checkedTargets.length ? { checkedTargets } : {}),
    ...(conflictCount > 0 ? { conflictCount } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
};

const readLocalChangeAsync = async (workspacePath) => {
  try {
    const raw = await fs.readFile(path.join(workspacePath, '.durango', 'change.json'), 'utf8');
    const state = JSON.parse(raw);
    return state && typeof state === 'object' && !Array.isArray(state) ? state : {};
  } catch {
    return {};
  }
};

const indexWorkspaceRegistryAsync = async (registry, memo = createRealpathMemo()) => {
  const byRawPath = new Map();
  const byCanonicalPath = new Map();
  const byNameRepo = new Map();
  const byNameCanonicalRepo = new Map();
  const validEntries = [];
  const uniquePathsToResolve = new Set();
  for (const entry of registry) {
    if (!entry || typeof entry !== 'object') continue;
    validEntries.push(entry);
    if (typeof entry.path === 'string' && entry.path) uniquePathsToResolve.add(entry.path);
    if (typeof entry.name === 'string' && entry.name && typeof entry.repo === 'string' && entry.repo) {
      uniquePathsToResolve.add(entry.repo);
    }
  }
  await runBounded([...uniquePathsToResolve], BATCH_CONCURRENCY, async (rawPath) => {
    await realpathAsync(rawPath, memo);
  });
  for (const entry of validEntries) {
    if (typeof entry.path === 'string' && entry.path) {
      if (!byRawPath.has(entry.path)) byRawPath.set(entry.path, entry);
      const canon = await realpathAsync(entry.path, memo);
      if (!byCanonicalPath.has(canon)) byCanonicalPath.set(canon, entry);
    }
    if (typeof entry.name === 'string' && entry.name && typeof entry.repo === 'string' && entry.repo) {
      const rawKey = `${entry.name}\0${entry.repo}`;
      if (!byNameRepo.has(rawKey)) byNameRepo.set(rawKey, entry);
      const canonKey = `${entry.name}\0${await realpathAsync(entry.repo, memo)}`;
      if (!byNameCanonicalRepo.has(canonKey)) byNameCanonicalRepo.set(canonKey, entry);
    }
  }
  return { byRawPath, byCanonicalPath, byNameRepo, byNameCanonicalRepo };
};

const findIndexedWorkspace = (index, { path: workspacePath, canonicalPath, name, repo, canonicalRepo }) => {
  if (workspacePath && index.byRawPath.has(workspacePath)) return index.byRawPath.get(workspacePath);
  if (name && repo) {
    const rawKey = `${name}\0${repo}`;
    if (index.byNameRepo.has(rawKey)) return index.byNameRepo.get(rawKey);
  }
  if (canonicalPath && index.byCanonicalPath.has(canonicalPath)) return index.byCanonicalPath.get(canonicalPath);
  if (name && canonicalRepo) {
    const canonKey = `${name}\0${canonicalRepo}`;
    if (index.byNameCanonicalRepo.has(canonKey)) return index.byNameCanonicalRepo.get(canonKey);
  }
  return undefined;
};

const REPO_ID_TTL_MS = 60_000;
const MAX_REPO_ID_CACHE_ENTRIES = 256;
const repoIdCache = new Map(); // canonical dir -> { repoId: string | null, at: number }
const repoWebUrlCache = new Map(); // `${origin}\0${repoId}` -> string (base repo web URL without trailing slash)
const dirSizeCache = new Map(); // canonicalPath -> { mtimeMs: number, bytes: number | null, at: number }
const inFlightDirSizes = new Map(); // canonicalPath -> Promise<number | null>

const setBoundedRepoIdCache = (cacheKey, repoId) => {
  const now = Date.now();
  repoIdCache.delete(cacheKey);
  repoIdCache.set(cacheKey, { repoId, at: now });
  if (repoIdCache.size > MAX_REPO_ID_CACHE_ENTRIES) {
    for (const [key, entry] of repoIdCache) {
      if (now - entry.at >= REPO_ID_TTL_MS) repoIdCache.delete(key);
    }
    while (repoIdCache.size > MAX_REPO_ID_CACHE_ENTRIES) {
      repoIdCache.delete(repoIdCache.keys().next().value);
    }
  }
};
const DIR_SIZE_TTL_MS = 30_000;
const DIR_SIZE_CONCURRENCY = 4;
let activeDirSizeScans = 0;
const dirSizeQueue = [];

const runWithDirSizeSlot = (fn) =>
  new Promise((resolve, reject) => {
    const start = () => {
      activeDirSizeScans += 1;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          activeDirSizeScans -= 1;
          const next = dirSizeQueue.shift();
          if (next) next();
        });
    };
    if (activeDirSizeScans < DIR_SIZE_CONCURRENCY) {
      start();
    } else {
      dirSizeQueue.push(start);
    }
  });

const runBounded = async (inputs, concurrency, worker) => {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, inputs.length) }, async () => {
    while (cursor < inputs.length) {
      const current = inputs[cursor];
      cursor += 1;
      await worker(current);
    }
  });
  await Promise.all(workers);
};

export const readDirectCliCredentials = (env) => {
  const originRaw =
    env?.DURANGO_CODE_ORIGIN ||
    env?.ORION_ORIGIN ||
    process.env.DURANGO_CODE_ORIGIN ||
    process.env.ORION_ORIGIN ||
    CLI_DEFAULT_ORIGIN;
  const origin = String(originRaw).replace(/\/+$/, '');
  const envToken =
    env?.DURANGO_CODE_TOKEN || env?.ORION_TOKEN || process.env.DURANGO_CODE_TOKEN || process.env.ORION_TOKEN;
  if (typeof envToken === 'string' && envToken.trim()) {
    return { origin, token: envToken.trim() };
  }
  const customConfigDir =
    env?.DURANGO_CODE_CONFIG_DIR ||
    env?.ORION_CONFIG_DIR ||
    process.env.DURANGO_CODE_CONFIG_DIR ||
    process.env.ORION_CONFIG_DIR;
  const configDir = customConfigDir || path.join(os.homedir(), '.config', 'durango-code');
  const primary = readCachedJsonFile(path.join(configDir, 'credentials.json'));
  const legacy = customConfigDir ? null : readCachedJsonFile(path.join(os.homedir(), '.config', 'orion', 'credentials.json'));
  const all = primary ?? legacy ?? {};
  const candidates = CLI_EQUIVALENT_ORIGINS.includes(origin)
    ? [origin, ...CLI_EQUIVALENT_ORIGINS.filter((item) => item !== origin)]
    : [origin];
  for (const candidate of candidates) {
    const token = all?.[candidate]?.token;
    if (typeof token === 'string' && token.trim()) {
      return { origin, token: token.trim() };
    }
  }
  return null;
};

const readDirectCliCredentialsAsync = async (env) => {
  const originRaw =
    env?.DURANGO_CODE_ORIGIN ||
    env?.ORION_ORIGIN ||
    process.env.DURANGO_CODE_ORIGIN ||
    process.env.ORION_ORIGIN ||
    CLI_DEFAULT_ORIGIN;
  const origin = String(originRaw).replace(/\/+$/, '');
  const envToken =
    env?.DURANGO_CODE_TOKEN || env?.ORION_TOKEN || process.env.DURANGO_CODE_TOKEN || process.env.ORION_TOKEN;
  if (typeof envToken === 'string' && envToken.trim()) {
    return { origin, token: envToken.trim() };
  }
  const customConfigDir =
    env?.DURANGO_CODE_CONFIG_DIR ||
    env?.ORION_CONFIG_DIR ||
    process.env.DURANGO_CODE_CONFIG_DIR ||
    process.env.ORION_CONFIG_DIR;
  const configDir = customConfigDir || path.join(os.homedir(), '.config', 'durango-code');
  const primary = await readCachedJsonFileAsync(path.join(configDir, 'credentials.json'));
  const legacy =
    primary || customConfigDir
      ? null
      : await readCachedJsonFileAsync(path.join(os.homedir(), '.config', 'orion', 'credentials.json'));
  const all = primary ?? legacy ?? {};
  const candidates = CLI_EQUIVALENT_ORIGINS.includes(origin)
    ? [origin, ...CLI_EQUIVALENT_ORIGINS.filter((item) => item !== origin)]
    : [origin];
  for (const candidate of candidates) {
    const token = all?.[candidate]?.token;
    if (typeof token === 'string' && token.trim()) {
      return { origin, token: token.trim() };
    }
  }
  return null;
};

const invalidateCloudRepoIdCacheAsync = async ({ workspacePath, repoPath } = {}) => {
  for (const dir of [workspacePath, repoPath]) {
    if (typeof dir === 'string' && dir) {
      repoIdCache.delete(await realpathAsync(dir));
    }
  }
};

/**
 * Resolves `orion.cloudrepoid` via `git config --get` (respecting git's real
 * last-value-wins precedence, worktree config, and `include`/`includeIf`),
 * cached per canonical path with a 60s TTL.
 */
export const resolveCloudRepoId = async ({ workspacePath, repoPath, bypassCache = false } = {}) => {
  const rawCandidates = [workspacePath, repoPath].filter((value) => typeof value === 'string' && value);
  const now = Date.now();
  for (const dir of rawCandidates) {
    if (!(await pathExistsAsync(dir))) continue;
    const cacheKey = await realpathAsync(dir);
    if (!bypassCache) {
      const cached = repoIdCache.get(cacheKey);
      if (cached && now - cached.at < REPO_ID_TTL_MS) {
        if (cached.repoId) return cached.repoId;
        continue;
      }
    }
    try {
      const value = await git(cacheKey, ['config', '--get', 'orion.cloudrepoid']);
      if (value) {
        setBoundedRepoIdCache(cacheKey, value);
        return value;
      }
    } catch {}
    setBoundedRepoIdCache(cacheKey, null);
  }
  return null;
};

export const resolveRepoWebPageUrl = async ({ origin, repoId, token, fetchImpl }) => {
  const key = `${origin}\0${repoId}`;
  const cached = repoWebUrlCache.get(key);
  if (cached) return cached;
  const fallback = `${origin}/repos/${encodeURIComponent(repoId)}`;
  try {
    const response = await fetchImpl(`${origin}/api/git/repos/${encodeURIComponent(repoId)}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) {
      const state = await response.json().catch(() => null);
      const webUrl = typeof state?.repo?.webUrl === 'string' ? state.repo.webUrl.replace(/\/+$/, '') : '';
      if (webUrl) {
        repoWebUrlCache.set(key, webUrl);
        return webUrl;
      }
    }
  } catch {}
  return fallback;
};

/**
 * Fetches a Durango Source change directly via HTTP (matching the CLI's
 * `getChange` + `changeUrl`), avoiding `durango-code change show` subprocess
 * spawns. Returns `{ ok: false, fallback: true }` when credentials/repoId are
 * unavailable or the response shape is unexpected so callers can fall back to
 * the bundled CLI cleanly. On HTTP 404, invalidates cached `orion.cloudrepoid`
 * and retries once if git config now points at a different repoId.
 */
export const fetchDurangoChangeDirect = async ({
  workspacePath,
  repoPath,
  changeId,
  env,
  fetchImpl = globalThis.fetch,
} = {}) => {
  if (typeof fetchImpl !== 'function') return { ok: false, fallback: true, reason: 'no-fetch' };
  const validId = validChangeId(changeId);
  if (!validId) return { ok: false, fallback: true, reason: 'invalid-change-id' };
  const creds = await readDirectCliCredentialsAsync(env);
  if (!creds) return { ok: false, fallback: true, reason: 'no-credentials' };
  let repoId = await resolveCloudRepoId({ workspacePath, repoPath });
  if (!repoId) return { ok: false, fallback: true, reason: 'no-repo-id' };

  const requestChange = async (targetRepoId) => {
    const url = `${creds.origin}/api/repos/${encodeURIComponent(targetRepoId)}/changes/${encodeURIComponent(validId)}`;
    return fetchImpl(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${creds.token}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(15_000),
    });
  };

  let response;
  try {
    response = await requestChange(repoId);
  } catch (error) {
    return { ok: false, fallback: false, error: error?.message ?? 'Could not reach Durango Source for change status.' };
  }

  if (response.status === 404) {
    await invalidateCloudRepoIdCacheAsync({ workspacePath, repoPath });
    const refreshedRepoId = await resolveCloudRepoId({ workspacePath, repoPath, bypassCache: true });
    if (refreshedRepoId && refreshedRepoId !== repoId) {
      repoId = refreshedRepoId;
      try {
        response = await requestChange(repoId);
      } catch (error) {
        return { ok: false, fallback: false, error: error?.message ?? 'Could not reach Durango Source for change status.' };
      }
    } else {
      return { ok: false, fallback: true, status: 404, reason: 'http-404' };
    }
  }

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 404) {
      return { ok: false, fallback: true, status: 404, reason: 'http-404' };
    }
    if (data && typeof data.error === 'string' && data.error) {
      return { ok: false, fallback: false, status: response.status, error: data.error };
    }
    return { ok: false, fallback: true, status: response.status, reason: `http-${response.status}` };
  }
  if (!data || typeof data !== 'object' || !data.change || typeof data.change !== 'object') {
    return { ok: false, fallback: true, reason: 'unexpected-response' };
  }

  let changeUrl = typeof data.url === 'string' && data.url ? data.url : null;
  if (!changeUrl) {
    const repoPage = await resolveRepoWebPageUrl({
      origin: creds.origin,
      repoId,
      token: creds.token,
      fetchImpl,
    });
    changeUrl = `${repoPage}/changes/${encodeURIComponent(validId)}`;
  }

  return {
    ok: true,
    repoId,
    change: data.change,
    url: changeUrl,
  };
};

const resolveWorkspaceStatusLocalAsync = async ({ path: workspacePath, name, repo }, registry, slots, memo = createRealpathMemo()) => {
  const exists = typeof workspacePath === 'string' && workspacePath ? await pathExistsAsync(workspacePath) : false;
  const [local, index, canonicalPath, canonicalRepo] = await Promise.all([
    exists ? readLocalChangeAsync(workspacePath) : Promise.resolve({}),
    indexWorkspaceRegistryAsync(registry, memo),
    typeof workspacePath === 'string' && workspacePath ? realpathAsync(workspacePath, memo) : Promise.resolve(null),
    typeof repo === 'string' && repo ? realpathAsync(repo, memo) : Promise.resolve(null),
  ]);
  const entry = findIndexedWorkspace(index, { path: workspacePath, canonicalPath, name, repo, canonicalRepo });
  const entryCanonicalPath =
    typeof entry?.path === 'string' && entry.path ? await realpathAsync(entry.path, memo) : canonicalPath;
  let server = entry
    ? workspaceServerSlotState(slots, { canonicalPath: entryCanonicalPath, name: entry.name })
    : null;
  const served = serveRuns.get(workspacePath) ?? (canonicalPath ? serveRuns.get(canonicalPath) : undefined);
  if (!server && served) server = served.queued ? 'queued' : 'starting';
  const change = localChangeSummary(local);
  const lastUsed = exists ? await workspaceLastUsedMsAsync(workspacePath, entry?.createdAt) : 0;
  const staleDays = lastUsed > 0 ? Math.floor((Date.now() - lastUsed) / (24 * 60 * 60 * 1000)) : 0;
  return {
    ok: true,
    exists,
    registered: Boolean(entry),
    targetBranch: entry?.targetBranch ?? local.targetBranch,
    sourceRepoId: local.repoId,
    server,
    change,
    landing: Boolean((workspacePath && landRuns.has(workspacePath)) || (canonicalPath && landRuns.has(canonicalPath))),
    lastUsedAt: lastUsed > 0 ? new Date(lastUsed).toISOString() : null,
    staleDays,
    _entryRepo: entry?.repo ?? null,
  };
};

/**
 * Everything the workspace bar shows. Local by default (reads
 * `~/.durango/workspaces.json`, `~/.durango/server-slots.json`, and the
 * workspace's `.durango/change.json` directly with zero subprocess spawns);
 * `remote` adds the change's Source status and URL via direct HTTP (falling
 * back to `durango-code change show` only if direct credentials/repoId are
 * unavailable).
 */
export const durangoWorkspaceStatus = async ({
  path: workspacePath,
  name,
  repo,
  remote = false,
  env,
  fetchImpl,
  cliRunner = runBundledCli,
}) => {
  const memo = createRealpathMemo();
  const [registry, slots] = await Promise.all([
    readWorkspaceRegistryAsync(),
    readWorkspaceServerSlotsAsync(memo),
  ]);
  const { _entryRepo, ...base } = await resolveWorkspaceStatusLocalAsync(
    { path: workspacePath, name, repo },
    registry,
    slots,
    memo
  );
  let change = base.change;
  if (remote && change && base.exists) {
    const direct = await fetchDurangoChangeDirect({
      workspacePath,
      repoPath: repo ?? _entryRepo,
      changeId: change.changeId,
      env,
      fetchImpl,
    });
    if (direct.ok && direct.change) {
      change = {
        ...change,
        branch: direct.change.branch,
        status: validChangeStatus(direct.change.status) ?? change.status,
        url: typeof direct.url === 'string' ? direct.url : null,
        title: typeof direct.change.title === 'string' ? direct.change.title : null,
        rejection: typeof direct.change.rejection?.message === 'string' ? direct.change.rejection.message : null,
      };
    } else if (!direct.fallback) {
      change = { ...change, error: direct.error || 'Could not fetch change status.' };
    } else {
      const shown = await cliRunner(['change', 'show', change.changeId, '--json'], { cwd: workspacePath, env, timeout: 30_000 }).catch(
        () => null
      );
      if (shown?.json?.ok && shown.json.change) {
        change = {
          ...change,
          branch: shown.json.change.branch,
          status: validChangeStatus(shown.json.change.status) ?? change.status,
          url: typeof shown.json.url === 'string' ? shown.json.url : null,
          title: typeof shown.json.change.title === 'string' ? shown.json.change.title : null,
          rejection: typeof shown.json.change.rejection?.message === 'string' ? shown.json.change.rejection.message : null,
        };
      } else if (shown?.json && !shown.json.ok) {
        change = { ...change, error: typeof shown.json.error === 'string' ? shown.json.error : 'Could not fetch change status.' };
      } else if (!shown) {
        change = { ...change, error: 'Could not reach Durango Source for change status.' };
      }
    }
  }
  return { ...base, change };
};

/**
 * Fast async local-only batch lookup for many thread workspaces (Command Center,
 * Project Pipeline, Fleet Radar, Sweep). Indexes the registry once, deduplicates
 * canonical paths, reads `.durango/change.json` asynchronously with bounded
 * concurrency, and skips unused git stat probes to keep Electron's main process
 * completely non-blocking.
 */
export const durangoWorkspaceStatuses = async (items) => {
  const list = Array.isArray(items)
    ? items.filter((item) => item && typeof item.id === 'string' && typeof item.path === 'string' && item.path)
    : [];
  if (list.length === 0) return { ok: true, statuses: {} };

  const memo = createRealpathMemo();
  const [registry, slots] = await Promise.all([
    readWorkspaceRegistryAsync(),
    readWorkspaceServerSlotsAsync(memo),
  ]);
  const index = await indexWorkspaceRegistryAsync(registry, memo);

  // Deduplicate disk probes by canonical path so shared/branched workspaces read once.
  const uniquePaths = [...new Set(list.map((item) => item.path))];
  const uniqueRepos = [...new Set(list.map((item) => item.repo).filter((repo) => typeof repo === 'string' && repo))];
  const diskByRawPath = new Map();

  const probeByCanonical = new Map();
  await Promise.all([
    runBounded(uniquePaths, BATCH_CONCURRENCY, async (rawPath) => {
      const exists = await pathExistsAsync(rawPath);
      const canonicalPath = exists ? await realpathAsync(rawPath, memo) : path.resolve(rawPath);
      let probe = probeByCanonical.get(canonicalPath);
      if (!probe) {
        const local = exists ? await readLocalChangeAsync(canonicalPath) : {};
        probe = { exists, canonicalPath, change: localChangeSummary(local), targetBranch: local.targetBranch };
        probeByCanonical.set(canonicalPath, probe);
      }
      diskByRawPath.set(rawPath, probe);
    }),
    runBounded(uniqueRepos, BATCH_CONCURRENCY, async (repo) => {
      await realpathAsync(repo, memo);
    }),
  ]);

  const statuses = {};
  for (const item of list) {
    const probe = diskByRawPath.get(item.path) ?? { exists: false, canonicalPath: path.resolve(item.path), change: null };
    const name = typeof item.name === 'string' ? item.name : undefined;
    const repo = typeof item.repo === 'string' ? item.repo : undefined;
    const canonicalRepo = repo ? await realpathAsync(repo, memo) : null;
    const entry = findIndexedWorkspace(index, {
      path: item.path,
      canonicalPath: probe.canonicalPath,
      name,
      repo,
      canonicalRepo,
    });
    const entryCanonicalPath =
      typeof entry?.path === 'string' && entry.path ? await realpathAsync(entry.path, memo) : probe.canonicalPath;
    let server = entry
      ? workspaceServerSlotState(slots, { canonicalPath: entryCanonicalPath, name: entry.name })
      : null;
    const served = serveRuns.get(item.path) ?? serveRuns.get(probe.canonicalPath);
    if (!server && served) server = served.queued ? 'queued' : 'starting';
    statuses[item.id] = {
      ok: true,
      exists: probe.exists,
      registered: Boolean(entry),
      targetBranch: entry?.targetBranch ?? probe.targetBranch,
      server,
      change: probe.change,
      landing: landRuns.has(item.path) || landRuns.has(probe.canonicalPath),
    };
  }
  return { ok: true, statuses };
};

const cachedDirSizeBytes = async (dirPath, { sizeRunner = dirSizeBytes } = {}) => {
  const canonical = await realpathAsync(dirPath);
  const currentMtime = await mtimeMsAsync(canonical);
  const cached = dirSizeCache.get(canonical);
  if (cached && cached.mtimeMs === currentMtime && Date.now() - cached.at < DIR_SIZE_TTL_MS) {
    return cached.bytes;
  }
  const existing = inFlightDirSizes.get(canonical);
  if (existing) return existing;
  const promise = runWithDirSizeSlot(async () => {
    const latestMtime = await mtimeMsAsync(canonical);
    const rechecked = dirSizeCache.get(canonical);
    if (rechecked && rechecked.mtimeMs === latestMtime && Date.now() - rechecked.at < DIR_SIZE_TTL_MS) {
      return rechecked.bytes;
    }
    const bytes = await sizeRunner(canonical, 8_000);
    dirSizeCache.set(canonical, { mtimeMs: latestMtime, bytes, at: Date.now() });
    return bytes;
  }).finally(() => {
    if (inFlightDirSizes.get(canonical) === promise) {
      inFlightDirSizes.delete(canonical);
    }
  });
  inFlightDirSizes.set(canonical, promise);
  return promise;
};

const readFreshCachedDirSizeAsync = async (canonicalPath) => {
  const cached = dirSizeCache.get(canonicalPath);
  if (!cached || Date.now() - cached.at >= DIR_SIZE_TTL_MS) return null;
  const currentMtime = await mtimeMsAsync(canonicalPath);
  return cached.mtimeMs === currentMtime ? cached.bytes : null;
};

/**
 * Full live inventory of every workspace registered in `~/.durango/workspaces.json`
 * combined with `~/.durango/server-slots.json` and `.durango/change.json` (zero
 * CLI subprocess spawns). Fast (<20ms) with `includeSizes: false`; pass
 * `includeSizes: true` in a follow-up call to progressively hydrate apparent
 * disk usage with bounded concurrency and a 30s mtime cache.
 */
export const listDurangoWorkspaces = async ({ includeSizes = false, sizeRunner } = {}) => {
  const memo = createRealpathMemo();
  const [registry, slots] = await Promise.all([
    readWorkspaceRegistryAsync(),
    readWorkspaceServerSlotsAsync(memo),
  ]);
  const validEntries = registry.filter(
    (entry) =>
      entry &&
      entry.spare !== true &&
      typeof entry.name === 'string' &&
      entry.name &&
      typeof entry.path === 'string' &&
      entry.path
  );
  if (validEntries.length === 0) return { ok: true, workspaces: [] };

  const probes = new Array(validEntries.length);
  await runBounded(
    validEntries.map((entry, idx) => ({ entry, idx })),
    BATCH_CONCURRENCY,
    async ({ entry, idx }) => {
      const exists = await pathExistsAsync(entry.path);
      const canonicalPath = exists ? await realpathAsync(entry.path, memo) : path.resolve(entry.path);
      const [local, lastUsed, sizeBytes] = exists
        ? await Promise.all([
            readLocalChangeAsync(canonicalPath),
            workspaceLastUsedMsAsync(canonicalPath, entry.createdAt),
            readFreshCachedDirSizeAsync(canonicalPath),
          ])
        : [{}, Date.parse(entry.createdAt ?? '') || 0, null];
      const change = localChangeSummary(local);
      const staleDays = lastUsed > 0 ? Math.max(0, Math.floor((Date.now() - lastUsed) / (24 * 60 * 60 * 1000))) : 0;
      const portBase = typeof entry.portBase === 'number' && Number.isFinite(entry.portBase) ? entry.portBase : null;
      const portBlock = typeof entry.portBlock === 'number' && Number.isFinite(entry.portBlock) ? entry.portBlock : 10;
      let server = workspaceServerSlotState(slots, { canonicalPath, name: entry.name });
      const served = serveRuns.get(entry.path) ?? serveRuns.get(canonicalPath);
      if (!server && served) server = served.queued ? 'queued' : 'starting';
      const repo = typeof entry.repo === 'string' ? entry.repo : '';
      const repoName =
        typeof entry.repoName === 'string' && entry.repoName.trim()
          ? entry.repoName.trim()
          : repo
            ? path.basename(repo)
            : 'unknown';
      const status =
        typeof entry.status === 'string' && entry.status
          ? exists
            ? entry.status
            : 'missing'
          : exists
            ? 'ready'
            : 'missing';

      probes[idx] = {
        name: entry.name,
        repo,
        repoName,
        targetBranch: entry.targetBranch ?? local.targetBranch,
        path: entry.path,
        exists,
        status,
        abandoned: Boolean(entry.abandoned),
        createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : null,
        lastUsedAt: lastUsed > 0 ? new Date(lastUsed).toISOString() : null,
        staleDays,
        portBase,
        portBlock,
        ports: portBase !== null ? [portBase, portBase + portBlock - 1] : null,
        threadId: typeof entry.threadId === 'string' && entry.threadId ? entry.threadId : null,
        server,
        landing: landRuns.has(entry.path) || landRuns.has(canonicalPath),
        change,
        sizeBytes,
        _canonicalPath: canonicalPath,
        _lastUsedMs: lastUsed,
      };
    }
  );

  if (includeSizes) {
    const needSize = probes.filter((item) => item && item.exists && item.sizeBytes === null);
    await Promise.all(
      needSize.map(async (item) => {
        item.sizeBytes = await cachedDirSizeBytes(item._canonicalPath, sizeRunner ? { sizeRunner } : undefined);
      })
    );
  }

  const workspaces = probes
    .filter(Boolean)
    .sort((a, b) => {
      const aRunning = a.server === 'running' ? 1 : 0;
      const bRunning = b.server === 'running' ? 1 : 0;
      if (aRunning !== bRunning) return bRunning - aRunning;
      if (a._lastUsedMs !== b._lastUsedMs) return b._lastUsedMs - a._lastUsedMs;
      return a.name.localeCompare(b.name);
    })
    .map(({ _canonicalPath, _lastUsedMs, ...rest }) => rest);

  return { ok: true, workspaces };
};

const showSourceChange = async ({ cwd, repoPath, changeId, env, fetchImpl, cliRunner }) => {
  const direct = await fetchDurangoChangeDirect({ workspacePath: cwd, repoPath, changeId, env, fetchImpl });
  const detail = direct.fallback
    ? (await cliRunner(['change', 'show', changeId, '--json'], { cwd, env, timeout: 30_000 }).catch(() => null))?.json
    : direct;
  if (!detail?.ok || detail.change?.changeId !== changeId) return null;
  return {
    repoId: detail.repoId, url: detail.url ?? null, status: detail.change.status ?? null, branch: detail.change.branch,
  };
};

export const sourceDefaultBranch = async (repoId, { env, fetchImpl = globalThis.fetch } = {}) => {
  const creds = await readDirectCliCredentialsAsync(env);
  if (!creds) throw new Error('Sign in to Durango Code to use Source branches.');
  const response = await fetchImpl(`${creds.origin}/api/git/repos/${encodeURIComponent(repoId)}`, {
    headers: { authorization: `Bearer ${creds.token}`, accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || `Could not load the Source repository (${response.status}).`);
  const name = data?.repo?.defaultBranch;
  const ref = Array.isArray(data?.refs) && data.refs.find((item) => item?.name === `refs/heads/${name}` || item?.name === name);
  if (data?.repo?.id !== repoId || !isSourceBranch(name) || !isCommitOid(ref?.oid) || ref.oid === '0'.repeat(40)) {
    throw new Error('Could not verify the default Source branch. Refresh before continuing.');
  }
  return { name, oid: ref.oid, canWrite: data.repo.role !== 'read' };
};

const verifyDefaultBranch = async ({ cwd, branch, repoId, env, fetchImpl = globalThis.fetch }) => {
  const creds = await readDirectCliCredentialsAsync(env);
  if (!creds || !repoId || !isSourceBranch(branch) ||
      repoId !== await resolveCloudRepoId({ workspacePath: cwd, bypassCache: true })) {
    throw new Error('Could not verify the default Source branch. Sign in and refresh before continuing.');
  }
  const response = await fetchImpl(`${creds.origin}/api/git/repos/${encodeURIComponent(repoId)}`, {
    headers: { authorization: `Bearer ${creds.token}`, accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok || (await response.json())?.repo?.defaultBranch !== branch) throw new Error(targetCliError);
};

// Unpinned trees can hold a secondary change picked up by a legacy CLI.
// Only trust the server for those. A capable CLI verifies the explicit
// destination again before amending or queueing the immutable change ID.
const runSourceLand = async ({ cwd, changeId, expected, pinned, known, env, fetchImpl, cliRunner }) => {
  if (!validChangeId(changeId)) throw new Error('Refresh before landing an open change.');
  const capable = (await sourceCapabilities(cliRunner, { cwd, env })).targetBranch === true;
  if (pinned && !capable) throw new Error(targetCliError);
  const detail = known ?? (!pinned ? await showSourceChange({ cwd, changeId, env, fetchImpl, cliRunner }) : null);
  if (!pinned && !isSourceBranch(detail?.branch)) throw new Error('Could not verify the change’s Source target. Refresh before landing.');
  const branch = checkedTarget(expected, pinned, detail?.branch);
  if (!capable) await verifyDefaultBranch({ cwd, branch, repoId: detail.repoId, env, fetchImpl });
  return cliRunner(['land', changeId, ...(capable ? ['--target-branch', branch] : []), '--json'],
    { cwd, env, timeout: LAND_TIMEOUT_MS });
};

/**
 * `land`, waiting until the change is merged and live (or sent back), exactly
 * as the CLI does for an agent. Killing it would change nothing on the server,
 * so a run that outlives the window is simply forgotten on quit.
 */
export const landDurangoWorkspace = ({ path: workspacePath, targetBranch, changeId, env, fetchImpl, cliRunner = runBundledCli }) => {
  const canonicalPath = typeof workspacePath === 'string' && workspacePath ? realpath(workspacePath) : workspacePath;
  const existing = landRuns.get(canonicalPath);
  if (existing) return existing.promise;
  const promise = Promise.resolve().then(async () => {
      const destination = await lookupWorkspaceDestinationAsync(workspacePath);
      if (changeId !== undefined && (!validChangeId(changeId) || destination.local?.changeId !== changeId)) {
        throw new Error('The workspace change has changed. Refresh before landing.');
      }
      return runSourceLand({
        cwd: workspacePath, changeId: changeId ?? destination.local?.changeId, expected: targetBranch,
        pinned: destination.targetBranch, env, fetchImpl, cliRunner,
      });
    })
    .then((result) => {
      if (result.json?.ok) {
        return { ok: true, changeId: result.json.changeId ?? null, url: result.json.url ?? null };
      }
      return {
        ok: false,
        error: bundledCliError(result, 'durango-code land failed.'),
        code: result.json?.code ?? null,
        url: result.json?.url ?? null,
        conflictFiles: result.json?.conflictFiles ?? null,
        exitCode: result.code,
      };
    })
    .catch((error) => ({ ok: false, error: error?.message ?? String(error) }))
    .finally(() => {
      if (landRuns.get(canonicalPath)?.promise === promise) landRuns.delete(canonicalPath);
    });
  landRuns.set(canonicalPath, { promise, startedAt: Date.now() });
  return promise;
};

/**
 * Where a Durango Source change can be acted on from this computer (a bot's
 * Ship / View change buttons): the workspace holding it, else a checkout of
 * its repository that knows it (direct HTTP first, fallback `change show`).
 * → `{ workspace?, repo, url, status }` or null.
 */
export const locateDurangoChange = async (changeId, { env, fetchImpl, cliRunner = runBundledCli } = {}) => {
  if (!CHANGE_ID.test(String(changeId ?? ''))) return null;
  const registry = await readWorkspaceRegistryAsync();
  const workspaces = [];
  await runBounded(
    registry.filter((entry) => typeof entry?.path === 'string' && entry.path),
    BATCH_CONCURRENCY,
    async (entry) => {
      if (await pathExistsAsync(entry.path)) workspaces.push(entry);
    }
  );
  let holder = null;
  for (const entry of workspaces) {
    if ((await readLocalChangeAsync(entry.path)).changeId === changeId) {
      holder = entry;
      break;
    }
  }
  const show = (cwd, repoPath) => showSourceChange({ cwd, repoPath, changeId, env, fetchImpl, cliRunner });
  if (holder) {
    return {
      workspace: holder.path,
      repo: holder.repo ?? null,
      ...((await show(holder.path, holder.repo ?? null)) ?? { url: null, status: null }),
    };
  }
  const uniqueRepos = [...new Set(workspaces.map((entry) => entry.repo).filter((repo) => typeof repo === 'string' && repo))];
  for (const repo of uniqueRepos) {
    if (!(await pathExistsAsync(repo))) continue;
    const shown = await show(repo, repo);
    if (shown) return { repo, ...shown };
  }
  return null;
};

/**
 * Lands a change by id, the way the thread header's Land button does: from
 * the workspace holding it (`land` there, which checks and amends the tree
 * first), else `land <id>` in a checkout of its repository. Waits like the CLI.
 */
export const landDurangoChange = async ({ changeId, env, fetchImpl, cliRunner = runBundledCli }) => {
  const found = await locateDurangoChange(changeId, { env, fetchImpl, cliRunner });
  if (!found) return { ok: false, error: `Couldn't find ${changeId} in a Durango Source checkout on this computer.` };
  if (found.status && found.status !== 'open' && found.status !== 'queued') {
    return { ok: false, error: `${changeId} is ${found.status}, so there is nothing to land.`, url: found.url };
  }
  if (found.workspace) return landDurangoWorkspace({ path: found.workspace, changeId, targetBranch: found.branch, env, fetchImpl, cliRunner });
  const key = `change:${changeId}`;
  const existing = landRuns.get(key);
  if (existing) return existing.promise;
  const promise = runSourceLand({ cwd: found.repo, changeId, known: found, env, fetchImpl, cliRunner })
    .then((result) =>
      result.json?.ok
        ? { ok: true, changeId: result.json.changeId ?? changeId, url: result.json.url ?? found.url ?? null }
        : {
            ok: false,
            error: bundledCliError(result, 'durango-code land failed.'),
            code: result.json?.code ?? null,
            url: result.json?.url ?? found.url ?? null,
            exitCode: result.code,
          }
    )
    .catch((error) => ({ ok: false, error: error?.message ?? String(error) }))
    .finally(() => landRuns.delete(key));
  landRuns.set(key, { promise, startedAt: Date.now() });
  return promise;
};

const serveRunKey = (workspacePath) => {
  if (!workspacePath) return '';
  try {
    return realpathSync(workspacePath);
  } catch {
    return path.resolve(workspacePath);
  }
};

/** `ws serve` in the background: the CLI waits for a server slot and runs `[workspace] serve`. */
export const serveDurangoWorkspace = ({ path: workspacePath, name, repo, onExit }) => {
  const key = serveRunKey(workspacePath);
  if (serveRuns.has(key)) return { ok: true };
  if (!existsSync(workspacePath)) return { ok: false, error: 'The workspace directory is missing.' };
  if (!bundledCliEntry()) return { ok: false, error: 'This Durango Code build does not include the durango-code CLI.' };
  const cli = bundledCliCommand();
  const child = spawn(cli.command, [...cli.args, 'ws', 'serve', name, ...(repo ? ['--repo', repo] : [])], {
    cwd: workspacePath,
    env: { ...process.env, ...cli.env },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  const run = { child, queued: false, stderr: '' };
  child.stderr.on('data', (chunk) => {
    run.stderr = `${run.stderr}${chunk}`.slice(-4000);
    if (/Waiting for a server slot/.test(chunk)) run.queued = true;
    if (/Server slot \d+\/\d+/.test(chunk)) run.queued = false;
  });
  const finish = (code) => {
    if (serveRuns.get(key) !== run) return;
    serveRuns.delete(key);
    onExit?.({ code, error: code ? run.stderr.trim().split('\n').at(-1) ?? null : null });
  };
  child.on('error', () => finish(1));
  child.on('close', (code) => finish(code ?? 0));
  serveRuns.set(key, run);
  return { ok: true };
};

export const stopDurangoWorkspaceServer = async ({ path: workspacePath, name, repo }) => {
  const key = workspacePath ? await realpathAsync(workspacePath) : '';
  const run = serveRuns.get(key) ?? serveRuns.get(workspacePath);
  const cwd = repo && (await pathExistsAsync(repo)) ? repo : os.homedir();
  const result = await runBundledCli(['ws', 'stop', name, '--json'], {
    cwd,
    timeout: 30_000,
  }).catch(() => null);
  // A server still waiting for a slot holds none, so `ws stop` cannot see it.
  if (run && (serveRuns.get(key) === run || serveRuns.get(workspacePath) === run)) {
    run.child.kill('SIGTERM');
  }
  return result?.json?.ok === false ? { ok: false, error: result.json.error } : { ok: true };
};

/** Quit: servers the app started stop with it (SIGTERM is forwarded to the dev server). */
export const stopAllDurangoWorkspaceServers = () => {
  for (const run of serveRuns.values()) run.child.kill('SIGTERM');
  serveRuns.clear();
};

let activeWorkspaceWatch = null;

const dirIdentityAsync = async (dir) => {
  try {
    const stat = await fs.stat(dir, { bigint: true });
    return { dev: stat.dev, ino: stat.ino };
  } catch {
    return null;
  }
};

/**
 * Watches `~/.durango/` for atomic writes/renames of `workspaces.json` and
 * `server-slots.json`, debouncing rapid bursts (~150ms) and invoking
 * `onChange({ reason })`. Records the watched directory's `dev`/`ino` and
 * revalidates every `revalidateMs` (60s) and on watcher error so replacing
 * `~/.durango` reattaches and emits a refresh event. If `~/.durango/` does not
 * exist yet, retries slowly until it appears. Returns a stop function;
 * `stopDurangoWorkspaceWatch()` also stops the active watcher.
 */
export const startDurangoWorkspaceWatch = (
  onChange,
  { debounceMs = 150, retryMs = 5_000, revalidateMs = 60_000 } = {}
) => {
  stopDurangoWorkspaceWatch();
  let stopped = false;
  let watcher = null;
  let watchedIdentity = null;
  let debounceTimer = null;
  let retryTimer = null;
  let revalidateTimer = null;
  let attaching = false;
  let revalidating = false;
  const pendingReasons = new Set();

  const clearTimers = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (revalidateTimer) {
      clearInterval(revalidateTimer);
      revalidateTimer = null;
    }
  };

  const closeWatcher = () => {
    if (watcher) {
      try {
        watcher.close();
      } catch {}
      watcher = null;
    }
    watchedIdentity = null;
  };

  const scheduleEmit = (reason) => {
    if (stopped) return;
    pendingReasons.add(reason);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (stopped) return;
      const reasons = [...pendingReasons];
      pendingReasons.clear();
      const summary =
        reasons.length === 1 ? reasons[0] : reasons.includes('workspaces') ? 'workspaces' : 'changed';
      try {
        onChange?.({ reason: summary });
      } catch {}
    }, debounceMs);
    debounceTimer.unref?.();
  };

  const scheduleRetry = () => {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void attach({ emitOnAttach: true });
    }, retryMs);
    retryTimer.unref?.();
  };

  const revalidate = async () => {
    if (stopped || revalidating) return;
    revalidating = true;
    try {
      const current = await dirIdentityAsync(durangoHome());
      if (stopped) return;
      if (!current) {
        if (watcher) {
          closeWatcher();
          scheduleEmit('changed');
        }
        scheduleRetry();
        return;
      }
      if (
        !watcher ||
        !watchedIdentity ||
        current.dev !== watchedIdentity.dev ||
        current.ino !== watchedIdentity.ino
      ) {
        closeWatcher();
        await attach({ emitOnAttach: true });
      }
    } finally {
      revalidating = false;
    }
  };

  const attach = async ({ emitOnAttach = false } = {}) => {
    if (stopped || watcher || attaching) return;
    attaching = true;
    try {
      const dir = durangoHome();
      const identity = await dirIdentityAsync(dir);
      if (stopped || watcher) return;
      if (!identity) {
        scheduleRetry();
        return;
      }
      watcher = fsWatch(dir, { persistent: false }, (_eventType, filename) => {
        const name = typeof filename === 'string' ? filename : filename ? String(filename) : '';
        if (!name) {
          scheduleEmit('changed');
          return;
        }
        if (name === 'workspaces.json') {
          scheduleEmit('workspaces');
        } else if (name === 'server-slots.json') {
          scheduleEmit('server-slots');
        }
      });
      watchedIdentity = identity;
      watcher.on('error', () => {
        closeWatcher();
        void revalidate();
      });
      if (emitOnAttach) scheduleEmit('changed');
    } catch {
      closeWatcher();
      scheduleRetry();
    } finally {
      attaching = false;
    }
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    pendingReasons.clear();
    clearTimers();
    closeWatcher();
    if (activeWorkspaceWatch === stop) activeWorkspaceWatch = null;
  };

  activeWorkspaceWatch = stop;
  void attach();
  if (revalidateMs > 0) {
    revalidateTimer = setInterval(() => {
      void revalidate();
    }, revalidateMs);
    revalidateTimer.unref?.();
  }
  return stop;
};

export const stopDurangoWorkspaceWatch = () => {
  const current = activeWorkspaceWatch;
  activeWorkspaceWatch = null;
  current?.();
};

const dirSizeBytes = async (dirPath, timeoutMs = 3_000) => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return null;
  try {
    const { stdout } = await execFileAsync('du', ['-sk', dirPath], { timeout: timeoutMs, maxBuffer: 1024 * 1024 });
    const kb = Number(String(stdout).trim().split(/\s+/)[0]);
    return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
  } catch {
    return null;
  }
};

const knownDebrisReposAsync = async (trustedProjectPaths = [], memo = createRealpathMemo()) => {
  const repos = new Set();
  const registry = await readWorkspaceRegistryAsync();
  const candidates = [
    ...registry.map((entry) => entry?.repo),
    ...(Array.isArray(trustedProjectPaths) ? trustedProjectPaths : []),
  ].filter((candidate) => typeof candidate === 'string' && candidate);
  await runBounded([...new Set(candidates)], BATCH_CONCURRENCY, async (candidate) => {
    if (!(await pathExistsAsync(candidate))) return;
    const canonical = await realpathAsync(candidate, memo);
    if (await pathExistsAsync(path.join(canonical, '.git'))) repos.add(canonical);
  });
  return [...repos];
};

const isUntrackedRiftsDir = async (repoRoot, riftsPath) => {
  if (!(await isRealDirectoryAsync(riftsPath))) return false;
  try {
    // Never treat a git-tracked `.rifts` folder as legacy debris.
    const tracked = await execFileAsync('git', ['-C', repoRoot, 'ls-files', '--', '.rifts'], { timeout: 10_000 });
    return tracked.stdout.trim().length === 0;
  } catch {
    return false;
  }
};

const STALE_TMP_PATTERN = /^.+\.(\d+)\.\d+\.tmp$/;
const STALE_TMP_GRACE_MS = 5 * 60_000;

const listStaleTmpFilesAsync = async (canonicalHome, now = Date.now()) => {
  const results = [];
  let names;
  try {
    names = await fs.readdir(canonicalHome);
  } catch {
    return results;
  }
  const candidates = [];
  for (const name of names) {
    const match = STALE_TMP_PATTERN.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (Number.isFinite(pid) && pid > 0 && pidAlive(pid)) continue;
    candidates.push(path.join(canonicalHome, name));
  }
  await runBounded(candidates, BATCH_CONCURRENCY, async (filePath) => {
    try {
      const st = await fs.lstat(filePath);
      if (st.isSymbolicLink() || !st.isFile()) return;
      if (now - st.mtimeMs < STALE_TMP_GRACE_MS) return;
      results.push({ path: filePath, bytes: st.size });
    } catch {
      // Ignore vanished/unreadable files.
    }
  });
  return results;
};

const listEmptyWorkspaceRepoDirsAsync = async (canonicalHome) => {
  const wsDir = path.join(canonicalHome, 'ws');
  if (!(await isRealDirectoryAsync(wsDir))) return [];
  let names;
  try {
    names = await fs.readdir(wsDir);
  } catch {
    return [];
  }
  const registry = await readWorkspaceRegistryAsync();
  const activeRepoDirs = new Set(
    registry
      .map((entry) => entry?.repoName)
      .filter((name) => typeof name === 'string' && name.length > 0)
  );
  const candidates = [];
  for (const name of names) {
    if (name === '.durango-trash' || name.startsWith('.') || activeRepoDirs.has(name)) continue;
    candidates.push(path.join(wsDir, name));
  }
  const results = [];
  await runBounded(candidates, BATCH_CONCURRENCY, async (candidate) => {
    if (!(await isRealDirectoryAsync(candidate))) return;
    try {
      if ((await fs.readdir(candidate)).length === 0) results.push(candidate);
    } catch {
      // Ignore unreadable entries.
    }
  });
  return results;
};

const seedsRoot = () => process.env.DURANGO_SEEDS_ROOT || path.join(durangoHome(), 'seeds');
const binaryCacheRoot = () => process.env.DURANGO_BINARY_CACHE_ROOT || path.join(durangoHome(), 'cache', 'binaries');

/**
 * Read-only inspection of managed dependency seeds (`~/.durango/seeds/`) and
 * the shared postinstall binary cache (`~/.durango/cache/binaries/`).
 */
export const inspectDurangoWorkspaceCaches = async ({ includeSizes = true } = {}) => {
  const memo = createRealpathMemo();
  const seeds = [];
  const rawSeedsRoot = seedsRoot();
  if (await isRealDirectoryAsync(rawSeedsRoot)) {
    const canonicalSeedsRoot = await realpathAsync(rawSeedsRoot, memo);
    let names = [];
    try {
      names = await fs.readdir(canonicalSeedsRoot);
    } catch {
      names = [];
    }
    const visibleNames = names.filter((name) => !name.startsWith('.'));
    await runBounded(visibleNames, BATCH_CONCURRENCY, async (name) => {
      const seedDir = path.join(canonicalSeedsRoot, name);
      if (!(await isRealDirectoryAsync(seedDir))) return;
      const manifestPath = path.join(seedDir, '.durango-seed.json');
      let manifest = null;
      try {
        const st = await fs.lstat(manifestPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
        }
      } catch {
        manifest = null;
      }
      const entryNames =
        manifest?.entries && typeof manifest.entries === 'object'
          ? Object.keys(manifest.entries).sort()
          : [];
      const repoPath = typeof manifest?.repo === 'string' ? manifest.repo : null;
      const repoExists = Boolean(repoPath && (await isRealDirectoryAsync(repoPath)));
      seeds.push({
        key: name,
        repoName: typeof manifest?.repoName === 'string' ? manifest.repoName : name,
        repo: repoPath,
        repoExists,
        seedDir,
        updatedAt: typeof manifest?.updatedAt === 'string' ? manifest.updatedAt : null,
        entries: entryNames,
        entryCount: entryNames.length,
        bytes: null,
      });
    });
  }

  const rawBinaryRoot = binaryCacheRoot();
  const binaryCacheExists = await isRealDirectoryAsync(rawBinaryRoot);
  const canonicalBinaryRoot = binaryCacheExists ? await realpathAsync(rawBinaryRoot, memo) : rawBinaryRoot;
  let binaryEntries = [];
  if (binaryCacheExists) {
    try {
      const names = (await fs.readdir(canonicalBinaryRoot)).filter((name) => !name.startsWith('.'));
      const dirs = [];
      await runBounded(names, BATCH_CONCURRENCY, async (name) => {
        if (await isRealDirectoryAsync(path.join(canonicalBinaryRoot, name))) dirs.push(name);
      });
      binaryEntries = dirs.sort();
    } catch {
      binaryEntries = [];
    }
  }

  let binaryBytes = null;
  if (includeSizes) {
    await Promise.all([
      ...seeds.map(async (seed) => {
        seed.bytes = await runWithDirSizeSlot(() => dirSizeBytes(seed.seedDir, 8_000));
      }),
      (async () => {
        if (binaryCacheExists && binaryEntries.length > 0) {
          binaryBytes = await runWithDirSizeSlot(() => dirSizeBytes(canonicalBinaryRoot, 8_000));
        } else if (binaryCacheExists) {
          binaryBytes = 0;
        }
      })(),
    ]);
  }

  seeds.sort((a, b) => a.repoName.localeCompare(b.repoName) || a.key.localeCompare(b.key));
  return {
    ok: true,
    seeds,
    binaryCache: {
      path: canonicalBinaryRoot,
      exists: binaryCacheExists && binaryEntries.length > 0,
      entries: binaryEntries,
      entryCount: binaryEntries.length,
      bytes: binaryBytes,
    },
  };
};

/** Runs `durango-code ws seed refresh --repo <repoPath> --json` (deduplicated per repo). */
export const refreshDurangoWorkspaceSeed = async ({
  repoPath,
  trustedProjectPaths = [],
  env,
  cliRunner = runBundledCli,
  cliVersion,
} = {}) => {
  if (typeof repoPath !== 'string' || !repoPath.trim()) {
    return { ok: false, error: 'Missing repository path.' };
  }
  const memo = createRealpathMemo();
  const canonicalRepo = await realpathAsync(repoPath, memo);
  const [known, hasDurangoToml, isDir, hasGit] = await Promise.all([
    knownDebrisReposAsync(trustedProjectPaths, memo),
    pathExistsAsync(path.join(canonicalRepo, 'durango.toml')),
    isRealDirectoryAsync(canonicalRepo),
    pathExistsAsync(path.join(canonicalRepo, '.git')),
  ]);
  const isKnownRepo = known.includes(canonicalRepo) || hasDurangoToml;
  if (!isDir || !hasGit || !isKnownRepo) {
    return { ok: false, error: 'Path is not a recognized Durango repository.' };
  }
  const supportsSeeds =
    cliVersion !== undefined
      ? cliSupportsWorkspaceSeeds(cliVersion)
      : cliRunner !== runBundledCli
        ? true
        : cliSupportsWorkspaceSeeds(bundledCliVersion());
  if (!supportsSeeds) {
    return { ok: false, error: 'durango-code ws seed requires CLI >= 0.14.0.', unsupported: true };
  }
  const runKey = `refresh:${canonicalRepo}`;
  const existing = seedRuns.get(runKey);
  if (existing) return existing.promise;

  const promise = Promise.resolve()
    .then(async () => {
      const result = await cliRunner(['ws', 'seed', 'refresh', '--repo', canonicalRepo, '--json'], {
        cwd: canonicalRepo,
        env,
        timeout: 180_000,
      });
      if (result.json?.ok) {
        return {
          ok: true,
          repo: result.json.repo ?? canonicalRepo,
          repoName: result.json.repoName ?? path.basename(canonicalRepo),
          updated: Array.isArray(result.json.results)
            ? result.json.results.filter((r) => r.action === 'updated').length
            : 0,
          upToDate: Array.isArray(result.json.results)
            ? result.json.results.filter((r) => r.action === 'up-to-date').length
            : 0,
        };
      }
      const error = bundledCliError(result, 'durango-code ws seed refresh failed.');
      const unsupported = /Unknown ws command/i.test(error);
      return { ok: false, error, ...(unsupported ? { unsupported: true } : {}) };
    })
    .finally(() => {
      if (seedRuns.get(runKey)?.promise === promise) seedRuns.delete(runKey);
    });
  seedRuns.set(runKey, { promise, startedAt: Date.now() });
  return promise;
};

/** Cleans a managed dependency seed via CLI (`ws seed clean`) or removes a verified orphaned seed directory. */
export const cleanDurangoWorkspaceSeed = async ({
  repoPath,
  seedDir,
  env,
  cliRunner = runBundledCli,
  cliVersion,
} = {}) => {
  if (
    typeof repoPath === 'string' &&
    repoPath.trim() &&
    (await isRealDirectoryAsync(repoPath)) &&
    (await pathExistsAsync(path.join(repoPath, '.git')))
  ) {
    const canonicalRepo = await realpathAsync(repoPath);
    const supportsSeeds =
      cliVersion !== undefined
        ? cliSupportsWorkspaceSeeds(cliVersion)
        : cliRunner !== runBundledCli
          ? true
          : cliSupportsWorkspaceSeeds(bundledCliVersion());
    if (!supportsSeeds) {
      return { ok: false, error: 'durango-code ws seed requires CLI >= 0.14.0.', unsupported: true };
    }
    const runKey = `clean:${canonicalRepo}`;
    const existing = seedRuns.get(runKey);
    if (existing) return existing.promise;
    const promise = Promise.resolve()
      .then(async () => {
        const result = await cliRunner(['ws', 'seed', 'clean', '--repo', canonicalRepo, '--json'], {
          cwd: canonicalRepo,
          env,
          timeout: 60_000,
        });
        if (result.json?.ok) return { ok: true, removed: Boolean(result.json.removed) };
        const error = bundledCliError(result, 'durango-code ws seed clean failed.');
        const unsupported = /Unknown ws command/i.test(error);
        return { ok: false, error, ...(unsupported ? { unsupported: true } : {}) };
      })
      .finally(() => {
        if (seedRuns.get(runKey)?.promise === promise) seedRuns.delete(runKey);
      });
    seedRuns.set(runKey, { promise, startedAt: Date.now() });
    return promise;
  }

  // Fallback for orphaned seeds whose repository directory was deleted on disk.
  if (typeof seedDir === 'string' && seedDir.trim()) {
    const rawRoot = seedsRoot();
    if (!(await isRealDirectoryAsync(rawRoot))) return { ok: false, error: 'Seeds directory does not exist.' };
    const canonicalRoot = await realpathAsync(rawRoot);
    const resolved = path.resolve(seedDir);
    if (path.dirname(resolved) !== canonicalRoot || !(await isRealDirectoryAsync(resolved))) {
      return { ok: false, error: 'Seed directory is not inside the managed seeds folder.' };
    }
    try {
      await fs.rm(resolved, { recursive: true, force: true });
      return { ok: true, removed: true };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  }
  return { ok: false, error: 'Missing repository or seed directory.' };
};

/** Removes the verified shared postinstall binary cache (`~/.durango/cache/binaries`). */
export const cleanDurangoBinaryCache = async () => {
  const rawRoot = binaryCacheRoot();
  if (!(await pathExistsAsync(rawRoot))) return { ok: true, removed: false };
  if (!(await isRealDirectoryAsync(rawRoot))) {
    return { ok: false, error: 'Refusing to remove symlinked or non-directory binary cache.' };
  }
  const canonicalCache = await realpathAsync(rawRoot);
  if (!process.env.DURANGO_BINARY_CACHE_ROOT) {
    const home = durangoHome();
    if (!(await isRealDirectoryAsync(home))) return { ok: false, error: 'Durango home directory is invalid.' };
    const expected = path.join(await realpathAsync(home), 'cache', 'binaries');
    if (canonicalCache !== expected) {
      return { ok: false, error: 'Binary cache path did not match expected Durango cache location.' };
    }
  }
  try {
    await fs.rm(canonicalCache, { recursive: true, force: true });
    return { ok: true, removed: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
};

/** Legacy leftovers & local workspace debris surfaced in Settings → Workspaces. */
export const inspectDurangoWorkspaceDebris = async ({ trustedProjectPaths = [] } = {}) => {
  const memo = createRealpathMemo();
  const candidates = [];
  const home = durangoHome();
  const homeValid = await isRealDirectoryAsync(home);
  const canonicalHome = homeValid ? await realpathAsync(home, memo) : null;
  if (canonicalHome) {
    const legacyBackup = path.join(canonicalHome, 'legacy-backup');
    const releaseDir = path.join(canonicalHome, 'release');
    const [hasLegacyBackup, hasReleaseDir, staleTmps, emptyWsDirs] = await Promise.all([
      isRealDirectoryAsync(legacyBackup),
      isRealDirectoryAsync(releaseDir),
      listStaleTmpFilesAsync(canonicalHome),
      listEmptyWorkspaceRepoDirsAsync(canonicalHome),
    ]);
    if (hasLegacyBackup) {
      candidates.push({ path: legacyBackup, kind: 'legacy-backup' });
    }
    if (hasReleaseDir) {
      try {
        if ((await fs.readdir(releaseDir)).length > 0) {
          candidates.push({ path: releaseDir, kind: 'release-cache' });
        }
      } catch {
        // Ignore unreadable release directory.
      }
    }
    if (staleTmps.length > 0) {
      const totalBytes = staleTmps.reduce((sum, item) => sum + item.bytes, 0);
      candidates.push({
        path: path.join(canonicalHome, '.stale-tmp'),
        kind: 'stale-tmp',
        count: staleTmps.length,
        bytes: totalBytes,
      });
    }
    if (emptyWsDirs.length > 0) {
      candidates.push({
        path: path.join(canonicalHome, 'ws', '.empty-dirs'),
        kind: 'empty-ws-dirs',
        count: emptyWsDirs.length,
        bytes: 0,
      });
    }
  }
  for (const repo of await knownDebrisReposAsync(trustedProjectPaths, memo)) {
    const rifts = path.join(repo, '.rifts');
    if (await isUntrackedRiftsDir(repo, rifts)) {
      candidates.push({ path: rifts, kind: 'rifts' });
    }
  }
  const items = await Promise.all(
    candidates.map(async (item) => ({
      ...item,
      bytes: item.bytes !== undefined ? item.bytes : await runWithDirSizeSlot(() => dirSizeBytes(item.path, 8_000)),
    }))
  );
  return { ok: true, items };
};

/**
 * Safely deletes a verified local workspace debris item (`~/.durango/legacy-backup`,
 * `~/.durango/release`, dead-PID `~/.durango/*.tmp` files, empty `~/.durango/ws/*`
 * repo folders, or an untracked, non-symlink `<trusted-repo>/.rifts` directory).
 * Always derives trusted repos from main-process state and deletes only validated paths.
 */
export const cleanDurangoWorkspaceDebris = async ({ targetPath, trustedProjectPaths = [] } = {}) => {
  if (typeof targetPath !== 'string' || !targetPath) {
    return { ok: false, error: 'Missing debris path.' };
  }
  const memo = createRealpathMemo();
  const home = durangoHome();
  if (await isRealDirectoryAsync(home)) {
    const canonicalHome = await realpathAsync(home, memo);
    const resolvedTarget = path.resolve(targetPath);

    // Dead-PID atomic-write temp files directly under ~/.durango/
    if (resolvedTarget === path.join(canonicalHome, '.stale-tmp') || resolvedTarget === path.resolve(path.join(home, '.stale-tmp'))) {
      const stale = await listStaleTmpFilesAsync(canonicalHome);
      await Promise.all(stale.map((item) => fs.rm(item.path, { force: true }).catch(() => {})));
      return { ok: true };
    }

    // Empty repo folders under ~/.durango/ws/
    if (resolvedTarget === path.join(canonicalHome, 'ws', '.empty-dirs') || resolvedTarget === path.resolve(path.join(home, 'ws', '.empty-dirs'))) {
      const emptyDirs = await listEmptyWorkspaceRepoDirsAsync(canonicalHome);
      await Promise.all(emptyDirs.map((dir) => fs.rmdir(dir).catch(() => {})));
      return { ok: true };
    }

    // ~/.durango/legacy-backup or ~/.durango/release
    for (const allowedName of ['legacy-backup', 'release']) {
      const canonicalAllowed = path.join(canonicalHome, allowedName);
      if (resolvedTarget === path.resolve(path.join(home, allowedName)) || resolvedTarget === canonicalAllowed) {
        if (!(await isRealDirectoryAsync(canonicalAllowed))) {
          return { ok: false, error: 'Path is not a recognized legacy debris directory.' };
        }
        try {
          await fs.rm(canonicalAllowed, { recursive: true, force: true });
          return { ok: true };
        } catch (error) {
          return { ok: false, error: error?.message ?? String(error) };
        }
      }
    }
  }

  let validatedCanonical = null;
  const resolved = path.resolve(targetPath);
  if (path.basename(resolved) === '.rifts' && (await isRealDirectoryAsync(resolved))) {
    const canonicalParent = await realpathAsync(path.dirname(resolved), memo);
    const candidatePath = path.join(canonicalParent, '.rifts');
    const known = await knownDebrisReposAsync(trustedProjectPaths, memo);
    if (known.includes(canonicalParent) && (await isUntrackedRiftsDir(canonicalParent, candidatePath))) {
      validatedCanonical = candidatePath;
    }
  }
  if (!validatedCanonical || !(await isRealDirectoryAsync(validatedCanonical))) {
    return { ok: false, error: 'Path is not a recognized legacy debris directory.' };
  }
  try {
    await fs.rm(validatedCanonical, { recursive: true, force: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
};

const OID_PATTERN = /^[0-9a-f]{40,64}$/;
const MAX_DIFF_CHARS = 48_000;

/** Runs git and collects up to `maxChars` of stdout without hitting maxBuffer; rejects on non-zero exit (unless killed after cap). */
const runGitBounded = (cwd, args, maxChars = MAX_DIFF_CHARS) =>
  new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        child.kill('SIGKILL');
        settled = true;
        reject(new Error('git command timed out'));
      }
    }, 15_000);
    child.stdout.on('data', (chunk) => {
      if (truncated) return;
      const text = chunk.toString('utf8');
      if (stdout.length + text.length > maxChars) {
        stdout += text.slice(0, Math.max(0, maxChars - stdout.length));
        truncated = true;
        child.kill('SIGTERM');
      } else {
        stdout += text;
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (truncated || code === 0) resolve({ stdout, truncated });
      else reject(new Error(stderr.trim() || `git exited with code ${code}`));
    });
  });

/**
 * Cryptographic fingerprint of the workspace's exact contents (HEAD, base,
 * working tree including unstaged & untracked file bytes via an isolated
 * scratch git index/object dir, plus staged-only index state) so Discard
 * detects any edit made after the user reviewed the diff.
 */
const workspaceStateFingerprint = async (workspacePath, fallbackBase) => {
  let scratch = null;
  try {
    const local = await readLocalChangeAsync(workspacePath);
    const candidateBase = local.baseOid ?? fallbackBase ?? null;
    const baseRef = typeof candidateBase === 'string' && OID_PATTERN.test(candidateBase) ? candidateBase : 'HEAD';
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-ws-fp-'));
    const objectsDir = path.join(scratch, 'objects');
    await fs.mkdir(objectsDir, { recursive: true });
    const commonDir = path.resolve(
      workspacePath,
      (await execFileAsync('git', ['-C', workspacePath, 'rev-parse', '--git-common-dir'], { timeout: 10_000 })).stdout.trim()
    );
    const altObjects = path.join(commonDir, 'objects');
    const scratchEnv = {
      ...process.env,
      GIT_INDEX_FILE: path.join(scratch, 'index'),
      GIT_OBJECT_DIRECTORY: objectsDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES
        ? `${altObjects}${path.delimiter}${process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES}`
        : altObjects,
    };
    await execFileAsync('git', ['-C', workspacePath, 'read-tree', baseRef], { timeout: 10_000, env: scratchEnv });
    await execFileAsync('git', ['-C', workspacePath, 'add', '-A', '--', '.'], { timeout: 15_000, env: scratchEnv });
    await execFileAsync('git', ['-C', workspacePath, 'rm', '-rf', '--cached', '--ignore-unmatch', '--', '.durango'], {
      timeout: 10_000,
      env: scratchEnv,
    }).catch(() => {});
    const [treeOid, head, status, cachedRaw, ignoredCachedRaw] = await Promise.all([
      execFileAsync('git', ['-C', workspacePath, 'write-tree'], { timeout: 10_000, env: scratchEnv }).then((r) => r.stdout.trim()),
      execFileAsync('git', ['-C', workspacePath, 'rev-parse', 'HEAD'], { timeout: 10_000 }).then((r) => r.stdout.trim()),
      execFileAsync('git', ['-C', workspacePath, 'status', '--porcelain', '-z', '--untracked-files=all'], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }).then((r) => r.stdout),
      execFileAsync('git', ['-C', workspacePath, 'diff', '--cached', '--raw', '--no-ext-diff', baseRef, '--'], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }).then((r) => r.stdout),
      execFileAsync('git', ['-C', workspacePath, 'ls-files', '-z', '--cached', '--ignored', '--exclude-standard'], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }).then((r) => r.stdout),
    ]);
    const hash = createHash('sha256').update(`${head}\0${baseRef}\0${treeOid}\0${status}\0${cachedRaw}`);
    // Scratch `git add -A` skips gitignored files, so hash on-disk bytes of any force-added ignored paths too.
    for (const rel of ignoredCachedRaw.split('\0').filter(Boolean).sort()) {
      hash.update(`\0ignored:${rel}\0`);
      const full = path.join(workspacePath, rel);
      try {
        const stat = await fs.lstat(full);
        if (stat.isSymbolicLink()) hash.update(`link:${await fs.readlink(full)}`);
        else if (stat.isFile()) hash.update(await fs.readFile(full));
        else hash.update(`mode:${stat.mode}`);
      } catch {
        hash.update('missing');
      }
    }
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    if (scratch) await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
};

/**
 * Returns a bounded status + diff preview for a registered workspace so the
 * user can inspect stale unlanded edits before discarding them. Propagates real
 * git errors rather than pretending the workspace is clean.
 */
export const diffDurangoWorkspace = async ({ path: workspacePath } = {}) => {
  if (typeof workspacePath !== 'string' || !workspacePath) {
    return { ok: false, error: 'Missing workspace path.' };
  }
  const memo = createRealpathMemo();
  const [canonical, registry] = await Promise.all([
    realpathAsync(workspacePath, memo),
    readWorkspaceRegistryAsync(),
  ]);
  let entry = null;
  for (const candidate of registry) {
    if (typeof candidate?.path !== 'string' || !candidate.path) continue;
    if (candidate.path === workspacePath || (await realpathAsync(candidate.path, memo)) === canonical) {
      entry = candidate;
      break;
    }
  }
  if (!entry) {
    return { ok: false, error: 'Workspace is not in the Durango workspace registry.' };
  }
  if (!(await pathExistsAsync(entry.path))) {
    return { ok: false, error: 'Workspace directory is missing.' };
  }
  const local = await readLocalChangeAsync(entry.path);
  const candidateBase = local.baseOid ?? entry.baseOid ?? null;
  const baseRef = typeof candidateBase === 'string' && OID_PATTERN.test(candidateBase) ? candidateBase : 'HEAD';
  try {
    const [statusRes, statRes, diffRes, fingerprint] = await Promise.all([
      runGitBounded(entry.path, ['status', '--short', '--untracked-files=normal'], 16_000),
      runGitBounded(entry.path, ['diff', '--stat', '--no-ext-diff', baseRef, '--'], 16_000),
      runGitBounded(entry.path, ['diff', '--no-ext-diff', baseRef, '--'], MAX_DIFF_CHARS),
      workspaceStateFingerprint(entry.path, entry.baseOid),
    ]);
    return {
      ok: true,
      status: statusRes.stdout.trim(),
      stat: statRes.stdout.trim(),
      diff: diffRes.truncated ? `${diffRes.stdout}\n… (diff truncated)` : diffRes.stdout,
      truncated: statusRes.truncated || statRes.truncated || diffRes.truncated,
      fingerprint,
    };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
};
