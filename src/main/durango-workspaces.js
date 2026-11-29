import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { bundledCliCommand, bundledCliEntry, bundledCliError, runBundledCli } from './bundled-cli.js';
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

/**
 * Read-only view of `~/.durango/server-slots.json` with live PID/process-group
 * filtering matching `cli/orion/src/server-slots.ts` (`pruneState`).
 */
export const readWorkspaceServerSlots = () => {
  const parsed = readCachedJsonFile(slotsPath());
  const running = new Set();
  const queued = new Set();
  if (Array.isArray(parsed?.running)) {
    for (const server of parsed.running) {
      if (server?.workspace && (pidAlive(server.pid) || groupAlive(server.childPid))) {
        running.add(server.workspace);
      }
    }
  }
  if (Array.isArray(parsed?.queue)) {
    for (const waiter of parsed.queue) {
      if (waiter?.workspace && pidAlive(waiter.pid)) {
        queued.add(waiter.workspace);
      }
    }
  }
  return { running, queued };
};

const realpath = (value) => {
  try {
    return realpathSync(value);
  } catch {
    return path.resolve(value);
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
  if (typeof projectPath !== 'string' || !projectPath || !existsSync(projectPath)) {
    return { ok: true, eligible: false, reason: 'missing' };
  }
  let gitRoot;
  try {
    gitRoot = realpath(await git(projectPath, ['rev-parse', '--show-toplevel']));
  } catch {
    return { ok: true, eligible: false, reason: 'not-git' };
  }
  let baseRoot = gitRoot;
  try {
    const listing = await git(gitRoot, ['worktree', 'list', '--porcelain']);
    const first = /^worktree (.+)$/m.exec(listing)?.[1];
    if (first) baseRoot = realpath(first);
  } catch {}
  if (baseRoot !== gitRoot) return { ok: true, eligible: false, reason: 'worktree', gitRoot, baseRoot };
  if (!existsSync(path.join(baseRoot, 'durango.toml'))) {
    return { ok: true, eligible: false, reason: 'no-config', gitRoot, baseRoot };
  }
  const relativeDir = path.relative(gitRoot, realpath(projectPath));
  return { ok: true, eligible: true, gitRoot, baseRoot, relativeDir: relativeDir.startsWith('..') ? '' : relativeDir };
};

const workspaceFromCli = (workspace, relativeDir) => ({
  name: workspace.name,
  path: workspace.path,
  workingDir: relativeDir ? path.join(workspace.path, relativeDir) : workspace.path,
  repo: workspace.repo,
  portBase: workspace.portBase,
  portBlock: workspace.portBlock,
  createdAt: workspace.createdAt ?? new Date().toISOString(),
});

/**
 * `ws new` from the project's base checkout. A name taken by an earlier
 * workspace gets a numeric suffix rather than failing the thread's turn.
 * `threadId` (DURANGO_THREAD_ID, which CLIs without thread support ignore)
 * records the thread on the workspace, so the changes opened from it carry it
 * and a Durango task linked to the thread follows them.
 */
export const createDurangoWorkspace = async ({ projectPath, name, threadId, env }) => {
  const project = await inspectDurangoWorkspaceProject(projectPath);
  if (!project.eligible) {
    return { ok: false, error: 'This project is not in a Durango repository (no durango.toml at its root).' };
  }
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const candidate = attempt === 0 ? name : `${name.slice(0, 45)}-${attempt + 1}`;
    const result = await runBundledCli(['ws', 'new', candidate, '--repo', project.baseRoot, '--json'], {
      cwd: project.baseRoot,
      env: typeof threadId === 'string' && threadId ? { ...env, DURANGO_THREAD_ID: threadId } : env,
      timeout: WS_NEW_TIMEOUT_MS,
    });
    if (result.json?.ok && result.json.workspace) {
      return {
        ok: true,
        workspace: workspaceFromCli(result.json.workspace, project.relativeDir),
        failedClones: (result.json.clones ?? []).filter((clone) => !clone.ok).map((clone) => clone.path),
        hints: result.json.hints ?? [],
        configErrors: result.json.configErrors ?? [],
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
  const entry = readWorkspaceRegistry().find(
    (workspace) =>
      workspace?.name === name &&
      typeof workspace.path === 'string' &&
      existsSync(workspace.path) &&
      realpath(workspace.repo ?? '') === project.baseRoot
  );
  return { ok: true, workspace: entry ? workspaceFromCli(entry, project.relativeDir) : null };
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
}) => {
  let verifiedPath = workspacePath;
  if (expectedPath || expectedCreatedAt || expectedFingerprint) {
    const registry = readWorkspaceRegistry();
    const canonicalRepo = repo ? realpath(repo) : null;
    const entry = registry.find(
      (candidate) =>
        candidate?.name === name &&
        (!canonicalRepo || (typeof candidate.repo === 'string' && realpath(candidate.repo) === canonicalRepo))
    );
    if (!entry) return { ok: true, alreadyRemoved: true };
    if (expectedPath && realpath(entry.path ?? '') !== realpath(expectedPath)) {
      return { ok: false, error: 'Workspace registration changed since the last scan; rescan before removing.' };
    }
    if (expectedCreatedAt && entry.createdAt !== expectedCreatedAt) {
      return { ok: false, error: 'Workspace was recreated since the last scan; rescan before removing.' };
    }
    if (expectedFingerprint && existsSync(entry.path)) {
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
  const cwd = repo && existsSync(repo) ? repo : os.homedir();
  const buildArgs = (includeExpected) => [
    'ws',
    'rm',
    name,
    ...(repo ? ['--repo', repo] : []),
    ...(includeExpected && expectedCreatedAt ? ['--expected-created-at', expectedCreatedAt] : []),
    '--json',
    ...(force ? ['--force'] : []),
  ];
  let result = await runBundledCli(buildArgs(Boolean(expectedCreatedAt)), { cwd, timeout: 120_000 });
  if (expectedCreatedAt && !result.json?.ok) {
    const errText = bundledCliError(result, '');
    if (/Unknown option '--expected-created-at'/i.test(errText)) {
      // Re-verify registration identity right before retrying on an older bundled CLI.
      const canonicalRepo = repo ? realpath(repo) : null;
      const latest = readWorkspaceRegistry().find(
        (candidate) =>
          candidate?.name === name &&
          (!canonicalRepo || (typeof candidate.repo === 'string' && realpath(candidate.repo) === canonicalRepo))
      );
      if (!latest) return { ok: true, alreadyRemoved: true };
      if (latest.createdAt !== expectedCreatedAt || (expectedPath && realpath(latest.path ?? '') !== realpath(expectedPath))) {
        return { ok: false, error: 'Workspace registration changed since the last scan; rescan before removing.' };
      }
      result = await runBundledCli(buildArgs(false), { cwd, timeout: 120_000 });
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
export const pruneDurangoWorkspaces = ({ keep = [], only = [], dryRun = false, idleDays, checkMain = false } = {}) => {
  const buildArgs = (includeCheckMain) => {
    const args = ['ws', 'prune', '--json'];
    if (dryRun) args.push('--dry-run');
    if (includeCheckMain) args.push('--check-main');
    if (Number.isFinite(idleDays) && idleDays >= 0) args.push('--idle-days', String(idleDays));
    for (const dir of keep) args.push('--keep', dir);
    for (const dir of only) args.push('--only', dir);
    return args;
  };
  const args = buildArgs(checkMain === true);
  const key = JSON.stringify(args);
  const pending = pruneRuns.get(key);
  if (pending) return pending;
  const run = pruneTail
    .then(async () => {
      let result = await runBundledCli(args, { cwd: os.homedir(), timeout: PRUNE_TIMEOUT_MS });
      let checkMainUnsupported = false;
      if (checkMain && !(result.json && Array.isArray(result.json.removed))) {
        const errText = bundledCliError(result, '');
        if (/Unknown option '--check-main'/i.test(errText)) {
          checkMainUnsupported = true;
          result = await runBundledCli(buildArgs(false), { cwd: os.homedir(), timeout: PRUNE_TIMEOUT_MS });
        }
      }
      if (result.json && Array.isArray(result.json.removed)) {
        // Attach registration `createdAt` from workspaces.json when an older bundled CLI omits it.
        const createdByPath = new Map(
          readWorkspaceRegistry()
            .filter((entry) => typeof entry?.path === 'string' && typeof entry?.createdAt === 'string')
            .map((entry) => [realpath(entry.path), entry.createdAt])
        );
        const enrich = (items) =>
          (Array.isArray(items) ? items : []).map((item) =>
            item?.createdAt || typeof item?.path !== 'string'
              ? item
              : { ...item, createdAt: createdByPath.get(realpath(item.path)) ?? null }
          );
        return {
          ok: result.json.ok !== false,
          removed: enrich(result.json.removed),
          kept: enrich(result.json.kept),
          failed: enrich(result.json.failed),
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

const mtimeMs = (filePath) => {
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
};

const workspaceLastUsedMs = (workspacePath, createdAt) => {
  let gitDir = null;
  const dotGit = path.join(workspacePath, '.git');
  try {
    const content = readFileSync(dotGit, 'utf8');
    const match = /^gitdir:\s*(.+)$/m.exec(content);
    if (match) gitDir = path.resolve(workspacePath, match[1].trim());
  } catch {
    if (existsSync(dotGit)) gitDir = dotGit;
  }
  return Math.max(
    Date.parse(createdAt ?? '') || 0,
    mtimeMs(path.join(workspacePath, '.durango', 'change.json')),
    ...(gitDir
      ? [
          mtimeMs(path.join(gitDir, 'index')),
          mtimeMs(path.join(gitDir, 'HEAD')),
          mtimeMs(path.join(gitDir, 'logs', 'HEAD')),
        ]
      : [])
  );
};

const readLocalChange = (workspacePath) => {
  try {
    const state = JSON.parse(readFileSync(path.join(workspacePath, '.durango', 'change.json'), 'utf8'));
    return state && typeof state === 'object' ? state : {};
  } catch {
    return {};
  }
};

const landRuns = new Map(); // workspace path -> { promise, startedAt }
const serveRuns = new Map(); // workspace path -> { child, queued }

const CHANGE_ID = /^chg_[a-z0-9]{8,40}$/;
const VALID_CHANGE_STATUSES = new Set(['open', 'queued', 'landed', 'archived', 'abandoned']);
const BATCH_CONCURRENCY = 16;

const validChangeId = (value) => (typeof value === 'string' && CHANGE_ID.test(value.trim()) ? value.trim() : null);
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

const realpathAsync = async (value) => {
  try {
    return await fs.realpath(value);
  } catch {
    return path.resolve(value);
  }
};

const indexWorkspaceRegistry = (registry) => {
  const byRawPath = new Map();
  const byCanonicalPath = new Map();
  const byNameRepo = new Map();
  const byNameCanonicalRepo = new Map();
  for (const entry of registry) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.path === 'string' && entry.path) {
      if (!byRawPath.has(entry.path)) byRawPath.set(entry.path, entry);
      const canon = realpath(entry.path);
      if (!byCanonicalPath.has(canon)) byCanonicalPath.set(canon, entry);
    }
    if (typeof entry.name === 'string' && entry.name && typeof entry.repo === 'string' && entry.repo) {
      const rawKey = `${entry.name}\0${entry.repo}`;
      if (!byNameRepo.has(rawKey)) byNameRepo.set(rawKey, entry);
      const canonKey = `${entry.name}\0${realpath(entry.repo)}`;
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

const resolveWorkspaceStatusLocal = ({ path: workspacePath, name, repo }, registry, slots) => {
  const exists = typeof workspacePath === 'string' && existsSync(workspacePath);
  const local = exists ? readLocalChange(workspacePath) : {};
  const index = indexWorkspaceRegistry(registry);
  const canonicalPath = typeof workspacePath === 'string' && workspacePath ? realpath(workspacePath) : null;
  const canonicalRepo = typeof repo === 'string' && repo ? realpath(repo) : null;
  const entry = findIndexedWorkspace(index, { path: workspacePath, canonicalPath, name, repo, canonicalRepo });
  let server = null;
  if (entry?.name) {
    server = slots.running.has(entry.name) ? 'running' : slots.queued.has(entry.name) ? 'queued' : null;
  }
  const served = serveRuns.get(workspacePath);
  if (!server && served) server = served.queued ? 'queued' : 'starting';
  const change = localChangeSummary(local);
  const lastUsed = exists ? workspaceLastUsedMs(workspacePath, entry?.createdAt) : 0;
  const staleDays = lastUsed > 0 ? Math.floor((Date.now() - lastUsed) / (24 * 60 * 60 * 1000)) : 0;
  return {
    ok: true,
    exists,
    registered: Boolean(entry),
    server,
    change,
    landing: landRuns.has(workspacePath),
    lastUsedAt: lastUsed > 0 ? new Date(lastUsed).toISOString() : null,
    staleDays,
  };
};

/**
 * Everything the workspace bar shows. Local by default (reads
 * `~/.durango/workspaces.json`, `~/.durango/server-slots.json`, and the
 * workspace's `.durango/change.json` directly with zero subprocess spawns);
 * `remote` adds the change's Source status and URL, which needs the network
 * and a signed-in CLI.
 */
export const durangoWorkspaceStatus = async ({ path: workspacePath, name, repo, remote = false, env }) => {
  const registry = readWorkspaceRegistry();
  const slots = readWorkspaceServerSlots();
  const base = resolveWorkspaceStatusLocal({ path: workspacePath, name, repo }, registry, slots);
  let change = base.change;
  if (remote && change && base.exists) {
    const shown = await runBundledCli(['change', 'show', change.changeId, '--json'], { cwd: workspacePath, env, timeout: 30_000 }).catch(
      () => null
    );
    if (shown?.json?.ok && shown.json.change) {
      change = {
        ...change,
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

  const registry = readWorkspaceRegistry();
  const slots = readWorkspaceServerSlots();
  const index = indexWorkspaceRegistry(registry);

  // Deduplicate disk probes by canonical path so shared/branched workspaces read once.
  const uniquePaths = [...new Set(list.map((item) => item.path))];
  const diskByRawPath = new Map();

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

  const probeByCanonical = new Map();
  await runBounded(uniquePaths, BATCH_CONCURRENCY, async (rawPath) => {
    let exists = false;
    try {
      await fs.access(rawPath);
      exists = true;
    } catch {
      exists = false;
    }
    const canonicalPath = exists ? await realpathAsync(rawPath) : path.resolve(rawPath);
    let probe = probeByCanonical.get(canonicalPath);
    if (!probe) {
      const local = exists ? await readLocalChangeAsync(canonicalPath) : {};
      probe = { exists, canonicalPath, change: localChangeSummary(local) };
      probeByCanonical.set(canonicalPath, probe);
    }
    diskByRawPath.set(rawPath, probe);
  });

  const canonicalRepoCache = new Map();
  const statuses = {};
  for (const item of list) {
    const probe = diskByRawPath.get(item.path) ?? { exists: false, canonicalPath: path.resolve(item.path), change: null };
    const name = typeof item.name === 'string' ? item.name : undefined;
    const repo = typeof item.repo === 'string' ? item.repo : undefined;
    let canonicalRepo = null;
    if (repo) {
      if (canonicalRepoCache.has(repo)) canonicalRepo = canonicalRepoCache.get(repo);
      else {
        canonicalRepo = realpath(repo);
        canonicalRepoCache.set(repo, canonicalRepo);
      }
    }
    const entry = findIndexedWorkspace(index, {
      path: item.path,
      canonicalPath: probe.canonicalPath,
      name,
      repo,
      canonicalRepo,
    });
    let server = null;
    if (entry?.name) {
      server = slots.running.has(entry.name) ? 'running' : slots.queued.has(entry.name) ? 'queued' : null;
    }
    const served = serveRuns.get(item.path) ?? serveRuns.get(probe.canonicalPath);
    if (!server && served) server = served.queued ? 'queued' : 'starting';
    statuses[item.id] = {
      ok: true,
      exists: probe.exists,
      registered: Boolean(entry),
      server,
      change: probe.change,
      landing: landRuns.has(item.path) || landRuns.has(probe.canonicalPath),
    };
  }
  return { ok: true, statuses };
};

/**
 * `land`, waiting until the change is merged and live (or sent back), exactly
 * as the CLI does for an agent. Killing it would change nothing on the server,
 * so a run that outlives the window is simply forgotten on quit.
 */
export const landDurangoWorkspace = ({ path: workspacePath, env }) => {
  const existing = landRuns.get(workspacePath);
  if (existing) return existing.promise;
  const promise = runBundledCli(['land', '--json'], { cwd: workspacePath, env, timeout: LAND_TIMEOUT_MS })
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
    .finally(() => landRuns.delete(workspacePath));
  landRuns.set(workspacePath, { promise, startedAt: Date.now() });
  return promise;
};

/**
 * Where a Durango Source change can be acted on from this computer (a bot's
 * Ship / View change buttons): the workspace holding it, else a checkout of
 * its repository that knows it (`change show`). → `{ workspace?, repo, url, status }` or null.
 */
export const locateDurangoChange = async (changeId) => {
  if (!CHANGE_ID.test(String(changeId ?? ''))) return null;
  const workspaces = readWorkspaceRegistry().filter(
    (entry) => typeof entry?.path === 'string' && existsSync(entry.path)
  );
  const holder = workspaces.find((entry) => readLocalChange(entry.path).changeId === changeId);
  const show = async (cwd) => {
    const shown = await runBundledCli(['change', 'show', changeId, '--json'], { cwd, timeout: 30_000 }).catch(() => null);
    return shown?.json?.ok ? { url: shown.json.url ?? null, status: shown.json.change?.status ?? null } : null;
  };
  if (holder) return { workspace: holder.path, repo: holder.repo ?? null, ...((await show(holder.path)) ?? { url: null, status: null }) };
  const repos = [...new Set(workspaces.map((entry) => entry.repo).filter((repo) => typeof repo === 'string' && existsSync(repo)))];
  for (const repo of repos) {
    const shown = await show(repo);
    if (shown) return { repo, ...shown };
  }
  return null;
};

/**
 * Lands a change by id, the way the thread header's Land button does: from
 * the workspace holding it (`land` there, which checks and amends the tree
 * first), else `land <id>` in a checkout of its repository. Waits like the CLI.
 */
export const landDurangoChange = async ({ changeId, env }) => {
  const found = await locateDurangoChange(changeId);
  if (!found) return { ok: false, error: `Couldn't find ${changeId} in a Durango Source checkout on this computer.` };
  if (found.status && found.status !== 'open' && found.status !== 'queued') {
    return { ok: false, error: `${changeId} is ${found.status}, so there is nothing to land.`, url: found.url };
  }
  if (found.workspace) return landDurangoWorkspace({ path: found.workspace, env });
  const key = `change:${changeId}`;
  const existing = landRuns.get(key);
  if (existing) return existing.promise;
  const promise = runBundledCli(['land', changeId, '--json'], { cwd: found.repo, env, timeout: LAND_TIMEOUT_MS })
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

/** `ws serve` in the background: the CLI waits for a server slot and runs `[workspace] serve`. */
export const serveDurangoWorkspace = ({ path: workspacePath, name, repo, onExit }) => {
  if (serveRuns.has(workspacePath)) return { ok: true };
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
    if (serveRuns.get(workspacePath) !== run) return;
    serveRuns.delete(workspacePath);
    onExit?.({ code, error: code ? run.stderr.trim().split('\n').at(-1) ?? null : null });
  };
  child.on('error', () => finish(1));
  child.on('close', (code) => finish(code ?? 0));
  serveRuns.set(workspacePath, run);
  return { ok: true };
};

export const stopDurangoWorkspaceServer = async ({ path: workspacePath, name, repo }) => {
  const run = serveRuns.get(workspacePath);
  const result = await runBundledCli(['ws', 'stop', name, '--json'], {
    cwd: repo && existsSync(repo) ? repo : os.homedir(),
    timeout: 30_000,
  }).catch(() => null);
  // A server still waiting for a slot holds none, so `ws stop` cannot see it.
  if (run && serveRuns.get(workspacePath) === run) run.child.kill('SIGTERM');
  return result?.json?.ok === false ? { ok: false, error: result.json.error } : { ok: true };
};

/** Quit: servers the app started stop with it (SIGTERM is forwarded to the dev server). */
export const stopAllDurangoWorkspaceServers = () => {
  for (const run of serveRuns.values()) run.child.kill('SIGTERM');
  serveRuns.clear();
};

const dirSizeBytes = async (dirPath) => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return null;
  try {
    const { stdout } = await execFileAsync('du', ['-sk', dirPath], { timeout: 3_000, maxBuffer: 1024 * 1024 });
    const kb = Number(String(stdout).trim().split(/\s+/)[0]);
    return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
  } catch {
    return null;
  }
};

const isRealDirectory = (targetPath) => {
  try {
    const stat = lstatSync(targetPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
};

const knownDebrisRepos = (trustedProjectPaths = []) => {
  const repos = new Set();
  const addRepo = (candidate) => {
    if (typeof candidate !== 'string' || !candidate || !existsSync(candidate)) return;
    const canonical = realpath(candidate);
    if (existsSync(path.join(canonical, '.git'))) repos.add(canonical);
  };
  for (const entry of readWorkspaceRegistry()) addRepo(entry?.repo);
  for (const candidate of trustedProjectPaths) addRepo(candidate);
  return [...repos];
};

const isUntrackedRiftsDir = async (repoRoot, riftsPath) => {
  if (!isRealDirectory(riftsPath)) return false;
  try {
    // Never treat a git-tracked `.rifts` folder as legacy debris.
    const tracked = await execFileAsync('git', ['-C', repoRoot, 'ls-files', '--', '.rifts'], { timeout: 10_000 });
    return tracked.stdout.trim().length === 0;
  } catch {
    return false;
  }
};

/** Legacy leftovers (`~/.durango/legacy-backup` and untracked `<repo>/.rifts`) surfaced in Settings → Workspaces. */
export const inspectDurangoWorkspaceDebris = async ({ trustedProjectPaths = [] } = {}) => {
  const candidates = [];
  const home = durangoHome();
  const legacyBackup = path.join(home, 'legacy-backup');
  if (isRealDirectory(home) && isRealDirectory(legacyBackup)) {
    candidates.push({ path: path.join(realpath(home), 'legacy-backup'), kind: 'legacy-backup' });
  }
  for (const repo of knownDebrisRepos(trustedProjectPaths)) {
    const rifts = path.join(repo, '.rifts');
    if (await isUntrackedRiftsDir(repo, rifts)) {
      candidates.push({ path: rifts, kind: 'rifts' });
    }
  }
  const items = await Promise.all(
    candidates.map(async (item) => ({
      ...item,
      bytes: await dirSizeBytes(item.path),
    }))
  );
  return { ok: true, items };
};

/**
 * Safely deletes a verified legacy debris directory (`~/.durango/legacy-backup`
 * or an untracked, non-symlink `<trusted-repo>/.rifts` directory). Always derives
 * trusted repos from main-process state and deletes only the validated canonical path.
 */
export const cleanDurangoWorkspaceDebris = async ({ targetPath, trustedProjectPaths = [] } = {}) => {
  if (typeof targetPath !== 'string' || !targetPath) {
    return { ok: false, error: 'Missing debris path.' };
  }
  const home = durangoHome();
  let validatedCanonical = null;
  if (isRealDirectory(home)) {
    const canonicalLegacy = path.join(realpath(home), 'legacy-backup');
    if (path.resolve(targetPath) === path.resolve(path.join(home, 'legacy-backup')) || path.resolve(targetPath) === canonicalLegacy) {
      if (isRealDirectory(canonicalLegacy)) validatedCanonical = canonicalLegacy;
    }
  }
  if (!validatedCanonical) {
    const resolved = path.resolve(targetPath);
    if (path.basename(resolved) === '.rifts' && isRealDirectory(resolved)) {
      const canonicalParent = realpath(path.dirname(resolved));
      const candidatePath = path.join(canonicalParent, '.rifts');
      if (knownDebrisRepos(trustedProjectPaths).includes(canonicalParent) && (await isUntrackedRiftsDir(canonicalParent, candidatePath))) {
        validatedCanonical = candidatePath;
      }
    }
  }
  if (!validatedCanonical || !isRealDirectory(validatedCanonical)) {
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
    const local = readLocalChange(workspacePath);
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
        const stat = lstatSync(full);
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
  const canonical = realpath(workspacePath);
  const entry = readWorkspaceRegistry().find(
    (candidate) =>
      typeof candidate?.path === 'string' &&
      candidate.path &&
      (candidate.path === workspacePath || realpath(candidate.path) === canonical)
  );
  if (!entry) {
    return { ok: false, error: 'Workspace is not in the Durango workspace registry.' };
  }
  if (!existsSync(entry.path)) {
    return { ok: false, error: 'Workspace directory is missing.' };
  }
  const local = readLocalChange(entry.path);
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
