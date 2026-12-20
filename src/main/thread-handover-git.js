import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { checkedTarget, isCommitOid, isSourceBranch } from './source-target.js';
import { execFileAsync } from './shell-env.js';
import { getCurrentGitBranch, getGitRoot, readGitStatusEntries } from './git-utils.js';

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

export const MAX_HANDOVER_BUNDLE_BYTES = 20 * 1024 * 1024;
export const MAX_HANDOVER_PATCH_BYTES = 16 * 1024 * 1024;
export const MAX_HANDOVER_UNTRACKED_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_HANDOVER_UNTRACKED_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_HANDOVER_UNTRACKED_FILES = 500;
export const MAX_HANDOVER_UNPUSHED_COMMITS = 200;
export const MAX_HANDOVER_ARCHIVE_BYTES = 48 * 1024 * 1024;
export const MAX_HANDOVER_UNCOMPRESSED_BYTES = 96 * 1024 * 1024;
const MAX_HANDOVER_CHANGED_FILES_SUMMARY = 50;
const MAX_HANDOVER_EXTRA_WORKSPACES = 4;

const WS_CLI_EXECUTABLES = new Set(['durango-code', 'ds', 'durango-source', 'orion-cli']);
const WS_VALUE_FLAGS = new Set(['--from', '--repo', '--change', '--thread', '--project', '--token', '--path', '--target', '--target-branch', '--base', '--from-ref']);
const WS_WRAPPER_EXECUTABLES = new Set(['env', 'nohup', 'nice', 'command', 'exec', 'time']);
const WS_WRAPPER_VALUE_FLAGS = {
  env: new Set(['-u', '-C', '--chdir', '--unset']),
  nice: new Set(['-n', '--adjustment']),
};
const COMMAND_TITLE_PREFIX = /^(?:Command|Bash|Shell)\s*[-—:]\s*/i;

const wsBaseName = (token) => {
  const idx = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  return idx >= 0 ? token.slice(idx + 1) : token;
};

const splitShellCommands = (text) => {
  const commands = [];
  let tokens = [];
  let current = '';
  let quote = null;
  let inToken = false;
  const pushToken = () => {
    if (inToken) {
      tokens.push(current);
      current = '';
      inToken = false;
    }
  };
  const pushCommand = () => {
    pushToken();
    if (tokens.length > 0) {
      commands.push(tokens);
      tokens = [];
    }
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && i + 1 < text.length) {
        current += text[i + 1];
        i += 1;
      } else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (ch === '\\' && i + 1 < text.length) {
      current += text[i + 1];
      inToken = true;
      i += 1;
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '\n' || ch === '\r') {
      pushCommand();
      if ((ch === '&' || ch === '|') && text[i + 1] === ch) i += 1;
    } else if (ch === ' ' || ch === '\t') {
      pushToken();
    } else {
      current += ch;
      inToken = true;
    }
  }
  pushCommand();
  return commands;
};

const parseWsCommandTokens = (tokens) => {
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      i += 1;
      continue;
    }
    const exe = wsBaseName(token);
    if (exe === 'timeout' || exe === 'gtimeout') {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const flag = tokens[i];
        i += 1;
        if ((flag === '-s' || flag === '-k' || flag === '--signal' || flag === '--kill-after') && i < tokens.length) {
          i += 1;
        }
      }
      if (i < tokens.length) i += 1;
      continue;
    }
    if (WS_WRAPPER_EXECUTABLES.has(exe)) {
      i += 1;
      const valueFlags = WS_WRAPPER_VALUE_FLAGS[exe];
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const flag = tokens[i];
        i += 1;
        if (flag === '--') break;
        if (valueFlags?.has(flag) && i < tokens.length) i += 1;
      }
      continue;
    }
    break;
  }
  if (i >= tokens.length || !WS_CLI_EXECUTABLES.has(wsBaseName(tokens[i]))) return null;
  const positionals = [];
  let skipNext = false;
  for (let idx = i + 1; idx < tokens.length; idx += 1) {
    const token = tokens[idx];
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token === '--') break;
    if (WS_VALUE_FLAGS.has(token)) {
      skipNext = true;
      continue;
    }
    if (token.startsWith('-')) continue;
    positionals.push(token);
  }
  const [group, verb, name] = positionals;
  if (group !== 'ws' && group !== 'workspace') return null;
  if (!name || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(name)) return null;
  if (verb === 'new' || verb === 'create') return { action: 'new', name };
  if (verb === 'rm' || verb === 'remove') return { action: 'rm', name };
  return null;
};

const parseWsCommandsInText = (text) => {
  if (typeof text !== 'string' || !text) return [];
  const results = [];
  for (const tokens of splitShellCommands(text)) {
    const parsed = parseWsCommandTokens(tokens);
    if (parsed) results.push(parsed);
  }
  return results;
};

/**
 * Extracts active Durango workspace names created via `durango-code ws new`
 * (and not later removed with `ws rm`) from a thread's message activities.
 */
export const extractWorkspaceNamesFromMessages = (messages) => {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const active = [];
  const activeSet = new Set();
  const applyCmd = (cmd) => {
    if (cmd.action === 'new') {
      if (!activeSet.has(cmd.name)) {
        activeSet.add(cmd.name);
        active.push(cmd.name);
      }
    } else if (cmd.action === 'rm') {
      activeSet.delete(cmd.name);
      const idx = active.indexOf(cmd.name);
      if (idx >= 0) active.splice(idx, 1);
    }
  };
  for (const message of messages) {
    const activities = Array.isArray(message?.activities) ? message.activities : [];
    for (const activity of activities) {
      if (!activity || activity.status === 'error') continue;
      if (typeof activity.exitCode === 'number' && activity.exitCode !== 0) continue;
      let cmds = [];
      const rawInput = typeof activity.input === 'string' ? activity.input.trim() : '';
      if (rawInput) {
        if (rawInput.startsWith('{')) {
          try {
            const parsed = JSON.parse(rawInput);
            for (const key of ['CommandLine', 'command', 'cmd', 'script']) {
              if (typeof parsed?.[key] === 'string' && parsed[key].trim()) {
                cmds = cmds.concat(parseWsCommandsInText(parsed[key]));
              }
            }
          } catch {
            cmds = parseWsCommandsInText(rawInput);
          }
        } else {
          cmds = parseWsCommandsInText(rawInput);
        }
      }
      if (cmds.length === 0 && typeof activity.detail === 'string' && activity.detail.trim()) {
        cmds = parseWsCommandsInText(activity.detail);
      }
      if (cmds.length === 0 && typeof activity.title === 'string' && activity.title.trim()) {
        cmds = parseWsCommandsInText(activity.title.replace(COMMAND_TITLE_PREFIX, ''));
      }
      for (const cmd of cmds) applyCmd(cmd);
    }
  }
  return active;
};

const GIT_TIMEOUT_MS = 30_000;
const GIT_FETCH_TIMEOUT_MS = 20_000;

const git = async (cwd, args, { maxBuffer = 24 * 1024 * 1024, timeout = GIT_TIMEOUT_MS, encoding = 'utf8' } = {}) =>
  execFileAsync('git', ['-C', cwd, ...args], { maxBuffer, timeout, encoding });

const gitCommitExists = async (cwd, sha) => {
  if (!sha || !/^[0-9a-f]{40}$/i.test(sha)) return false;
  try {
    await git(cwd, ['cat-file', '-e', `${sha}^{commit}`], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
};

const gitBranchExists = async (cwd, branch) => {
  if (!branch) return false;
  try {
    await git(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
};

const gitIsAncestor = async (cwd, ancestorRef, descendantRef) => {
  try {
    await git(cwd, ['merge-base', '--is-ancestor', ancestorRef, descendantRef], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
};

/** Validates a relative path from a handover bundle (no traversal, no .git). */
export const sanitizeHandoverRelativePath = (rawPath) => {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0')) return null;
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null;
  const segments = normalized.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment === '.git')) {
    return null;
  }
  return segments.join('/');
};

/** Sanitizes a branch or thread name into a valid Durango workspace slug. */
export const sanitizeHandoverWorkspaceName = (hint) => {
  const cleaned = String(hint ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || `handover-${crypto.randomBytes(3).toString('hex')}`;
};

const isDefaultBranchName = (name) => name === 'main' || name === 'master';

/**
 * Picks a readable workspace name hint when a Durango handover needs an
 * isolated workspace, avoiding generic `main`/`master` names when a thread
 * title is available.
 */
export const resolveHandoverWorkspaceNameHint = ({ durangoWorkspaceName, branch, title } = {}) => {
  const ws = typeof durangoWorkspaceName === 'string' ? durangoWorkspaceName.trim() : '';
  if (ws && !isDefaultBranchName(ws)) return ws;
  const br = typeof branch === 'string' ? branch.trim() : '';
  if (br && !isDefaultBranchName(br)) return br;
  const threadTitle = typeof title === 'string' ? title.trim() : '';
  if (threadTitle) return threadTitle;
  return ws || br || 'handover';
};

/**
 * Returns whether handing over `gitState` into a Durango repository requires
 * cutting an isolated workspace. Clean handovers on the base checkout's branch
 * (e.g. `main` with no dirty diff, untracked files, or unpushed commits) stay
 * directly on the untouched base checkout so the thread does not get bound to a
 * throwaway app-managed workspace.
 */
export const needsDurangoHandoverWorkspace = (gitState, currentBaseBranch = null) => {
  if (!gitState) return false;
  if (gitState.fromDurangoWorkspace === true) return true;
  const hasGitMutation = Boolean(
    gitState.stagedPatch ||
      gitState.unstagedPatch ||
      (Array.isArray(gitState.untrackedFiles) && gitState.untrackedFiles.length > 0) ||
      gitState.bundleBase64 ||
      gitState.dirty ||
      (Number(gitState.unpushedCount) || 0) > 0
  );
  if (hasGitMutation) return true;
  const incomingBranch =
    typeof gitState.branch === 'string' && gitState.branch.trim() ? gitState.branch.trim() : null;
  const baseBranch =
    typeof currentBaseBranch === 'string' && currentBaseBranch.trim() ? currentBaseBranch.trim() : null;
  if (incomingBranch && incomingBranch !== baseBranch) {
    if (baseBranch || !isDefaultBranchName(incomingBranch)) return true;
  }
  return false;
};

/**
 * Captures the branch, unpushed commits (as a git bundle), staged diff,
 * unstaged diff, and untracked non-ignored files from `workingDir`.
 * Returns null if `workingDir` is not inside a git repository.
 */
export const captureGitHandoverState = async (workingDir) => {
  if (typeof workingDir !== 'string' || !workingDir.trim()) return null;
  let gitRoot;
  try {
    gitRoot = await getGitRoot(workingDir);
  } catch {
    return null;
  }
  const warnings = [];
  const branch = await getCurrentGitBranch(gitRoot).catch(() => null);
  let headSha = null;
  try {
    const { stdout } = await git(gitRoot, ['rev-parse', '--verify', 'HEAD'], { timeout: 10_000 });
    const parsed = stdout.trim();
    if (/^[0-9a-f]{40}$/i.test(parsed)) headSha = parsed;
  } catch {
    headSha = null;
  }

  // Capture unpushed commits via git bundle when HEAD has commits not on any remote.
  let bundleBase64 = null;
  let unpushedCount = 0;
  let hasRemotes = false;
  if (headSha) {
    try {
      const { stdout: remotesOut } = await git(gitRoot, ['remote'], { timeout: 5_000 });
      hasRemotes = remotesOut.trim().length > 0;
    } catch {
      hasRemotes = false;
    }
    try {
      const countArgs = hasRemotes
        ? ['rev-list', '--count', 'HEAD', '--not', '--remotes']
        : ['rev-list', '--count', 'HEAD'];
      const { stdout: countOut } = await git(gitRoot, countArgs, { timeout: 10_000 });
      unpushedCount = Number.parseInt(countOut.trim(), 10) || 0;
    } catch {
      warnings.push('Could not verify unpushed commits. Check Git history and retry.');
    }
    if (unpushedCount > 0 && unpushedCount <= MAX_HANDOVER_UNPUSHED_COMMITS) {
      const tmpFile = path.join(os.tmpdir(), `durango-handover-${crypto.randomUUID()}.bundle`);
      try {
        const bundleArgs = hasRemotes
          ? ['bundle', 'create', tmpFile, 'HEAD', '--not', '--remotes']
          : ['bundle', 'create', tmpFile, 'HEAD'];
        await git(gitRoot, bundleArgs, { timeout: GIT_TIMEOUT_MS });
        const stat = await fs.stat(tmpFile);
        if (stat.size > 0 && stat.size <= MAX_HANDOVER_BUNDLE_BYTES) {
          bundleBase64 = (await fs.readFile(tmpFile)).toString('base64');
        } else if (stat.size > MAX_HANDOVER_BUNDLE_BYTES) {
          warnings.push(
            `Skipped bundling ${unpushedCount} unpushed commit(s) because the bundle exceeded ${Math.round(
              MAX_HANDOVER_BUNDLE_BYTES / (1024 * 1024)
            )} MB.`
          );
        }
      } catch (error) {
        warnings.push(`Could not bundle unpushed commits: ${error?.message ?? String(error)}`);
      } finally {
        await fs.rm(tmpFile, { force: true }).catch(() => {});
      }
    } else if (unpushedCount > MAX_HANDOVER_UNPUSHED_COMMITS) {
      warnings.push(
        `Skipped bundling ${unpushedCount} unpushed commits (limit ${MAX_HANDOVER_UNPUSHED_COMMITS}); push the branch to sync full history.`
      );
    }
  }

  // Capture staged diff, unstaged diff, untracked non-ignored files, and git status in parallel for speed.
  let stagedPatch = null;
  let unstagedPatch = null;
  const untrackedFiles = [];
  let untrackedBytes = 0;
  let skippedUntrackedCount = 0;
  const skippedNames = [];
  const skipFile = (name) => {
    skippedUntrackedCount += 1;
    if (skippedNames.length < 4) skippedNames.push(name);
  };

  const [stagedRes, unstagedRes, untrackedListRes, statusEntries] = await Promise.all([
    git(gitRoot, ['diff', '--cached', '--binary'], {
      maxBuffer: MAX_HANDOVER_PATCH_BYTES + 1024 * 1024,
    }).catch((error) => ({ error })),
    git(gitRoot, ['diff', '--binary'], {
      maxBuffer: MAX_HANDOVER_PATCH_BYTES + 1024 * 1024,
    }).catch((error) => ({ error })),
    git(gitRoot, ['ls-files', '--others', '--exclude-standard', '-z'], {
      maxBuffer: 8 * 1024 * 1024,
    }).catch((error) => ({ error })),
    readGitStatusEntries(gitRoot).catch(() => {
      warnings.push('Could not inspect changed files. Check Git status and retry.');
      return [];
    }),
  ]);

  if (stagedRes?.error) {
    warnings.push(`Could not capture staged changes: ${stagedRes.error?.message ?? String(stagedRes.error)}`);
  } else if (stagedRes?.stdout) {
    if (Buffer.byteLength(stagedRes.stdout, 'utf8') <= MAX_HANDOVER_PATCH_BYTES) {
      stagedPatch = stagedRes.stdout;
    } else {
      warnings.push('Staged diff exceeded the handover size limit and was omitted.');
    }
  }

  if (unstagedRes?.error) {
    warnings.push(`Could not capture unstaged changes: ${unstagedRes.error?.message ?? String(unstagedRes.error)}`);
  } else if (unstagedRes?.stdout) {
    if (Buffer.byteLength(unstagedRes.stdout, 'utf8') <= MAX_HANDOVER_PATCH_BYTES) {
      unstagedPatch = unstagedRes.stdout;
    } else {
      warnings.push('Unstaged diff exceeded the handover size limit and was omitted.');
    }
  }

  if (untrackedListRes?.error) {
    warnings.push(
      `Could not capture untracked files: ${untrackedListRes.error?.message ?? String(untrackedListRes.error)}`
    );
  } else {
    const relPaths = String(untrackedListRes?.stdout ?? '').split('\0').filter(Boolean);
    const resolvedRoot = await fs.realpath(gitRoot).catch(() => path.resolve(gitRoot));
    for (const rawRel of relPaths) {
      if (untrackedFiles.length >= MAX_HANDOVER_UNTRACKED_FILES) {
        skipFile(rawRel);
        continue;
      }
      const rel = sanitizeHandoverRelativePath(rawRel);
      if (!rel) { skipFile(rawRel); continue; }
      const absPath = path.resolve(gitRoot, rel);
      try {
        const lstat = await fs.lstat(absPath);
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
          skipFile(rawRel);
          continue;
        }
        const realFile = await fs.realpath(absPath);
        if (!realFile.startsWith(`${resolvedRoot}${path.sep}`)) {
          skipFile(rawRel);
          continue;
        }
        if (lstat.size > MAX_HANDOVER_UNTRACKED_FILE_BYTES) {
          skipFile(`${rel} (over ${MAX_HANDOVER_UNTRACKED_FILE_BYTES / 1024 ** 2} MiB)`);
          continue;
        }
        if (untrackedBytes + lstat.size > MAX_HANDOVER_UNTRACKED_TOTAL_BYTES) {
          skipFile(rawRel);
          continue;
        }
        const buf = await fs.readFile(absPath);
        untrackedBytes += buf.length;
        untrackedFiles.push({
          path: rel,
          contentBase64: buf.toString('base64'),
          ...(process.platform !== 'win32' && (lstat.mode & 0o111) !== 0 ? { executable: true } : {}),
        });
      } catch {
        skipFile(rawRel);
      }
    }
    if (skippedUntrackedCount > 0) {
      warnings.push(`Skipped ${skippedUntrackedCount} untracked file(s) including ${skippedNames.join(", ")}. Check permissions, symlinks and limits (${MAX_HANDOVER_UNTRACKED_FILES} files, ${MAX_HANDOVER_UNTRACKED_TOTAL_BYTES / 1024 ** 2} MiB total).`);
    }
  }

  const dirty = Boolean(stagedPatch || unstagedPatch || untrackedFiles.length > 0);
  const changedFileSet = new Set();
  for (const entry of statusEntries) {
    const rel = entry?.relativePath || entry?.path;
    if (typeof rel === 'string' && rel) changedFileSet.add(rel);
  }
  for (const file of untrackedFiles) {
    if (file?.path) changedFileSet.add(file.path);
  }
  const changedFiles = [...changedFileSet].sort().slice(0, MAX_HANDOVER_CHANGED_FILES_SUMMARY);
  const changedFileCount = Math.max(statusEntries.length, changedFileSet.size);

  return {
    branch,
    headSha,
    unpushedCount,
    bundleBase64,
    stagedPatch,
    unstagedPatch,
    untrackedFiles,
    dirty,
    changedFileCount,
    changedFiles,
    warnings,
  };
};

const canonicalExistingDir = async (dir) => {
  if (typeof dir !== 'string' || !dir.trim()) return null;
  try {
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) return null;
    return await fs.realpath(dir);
  } catch {
    return null;
  }
};

/**
 * Discovers the active Durango workspace(s) belonging to a thread (including
 * app-managed workspaces, agent-created `adopted` workspaces, workspaces tagged
 * with `threadId` in `~/.durango/workspaces.json`, and workspaces created via
 * `durango-code ws new` in thread activities) and snapshots their git state so
 * unfinished edits transfer seamlessly across machines.
 */
export const captureHandoverGitBundle = async ({
  threadId = null,
  projectPath = null,
  workingDir = null,
  durangoWorkspace = null,
  durangoWorkspaces = null,
  messages = null,
  inspectDurangoProject = null,
  listThreadWorkspaces = null,
  findWorkspace = null,
  lookupWorkspaceTargets = null,
  workspaceHandoverDestination,
  sourceTarget,
} = {}) => {
  const inspection =
    projectPath && typeof inspectDurangoProject === 'function'
      ? await inspectDurangoProject(projectPath).catch(() => null)
      : null;

  if (sourceTarget && (!inspection?.eligible || !inspection.baseRoot ||
      sourceTarget.projectPath !== projectPath || !validTarget(sourceTarget))) {
    throw new Error('The project or workspace target changed. Choose the Source branch again before moving.');
  }

  if (inspection?.eligible && inspection.baseRoot) {
    const canonicalBase = await canonicalExistingDir(inspection.baseRoot);
    const candidates = [];
    const seenPaths = new Set();

    const addCandidate = async (ws, active = false) => {
      if (!ws || typeof ws !== 'object') return;
      const rawPath = ws.workingDir || ws.path;
      const canonical = await canonicalExistingDir(rawPath);
      if (!canonical) {
        if (active || ws.targetBranch) throw new Error(`Could not read the active workspace ${ws.name || rawPath}. Check the path and retry.`);
        return;
      }
      if (canonicalBase && canonical === canonicalBase) return;
      if (ws.repo && canonicalBase) {
        const wsRepo = await canonicalExistingDir(ws.repo);
        if (wsRepo && wsRepo !== canonicalBase) {
          if (active || ws.targetBranch) throw new Error('Workspace belongs to another project. Check the project before handover.');
          return;
        }
      }
      if (seenPaths.has(canonical)) {
        // Never downgrade a primary managed (!adopted) workspace to adopted.
        const existing = candidates.find((c) => c.canonical === canonical);
        if (existing && existing.ws.adopted && !ws.adopted) {
          existing.ws = { ...existing.ws, ...ws, adopted: ws.adopted };
        }
        return;
      }
      seenPaths.add(canonical);
      let targets = Array.isArray(ws.targets)
        ? ws.targets.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim())
        : [];
      if (targets.length === 0 && typeof lookupWorkspaceTargets === 'function') {
        try {
          const lookedUp = lookupWorkspaceTargets(ws.path || rawPath);
          if (Array.isArray(lookedUp) && lookedUp.length > 0) targets = lookedUp;
        } catch {}
      }
      candidates.push({
        canonical,
        ws: {
          ...ws,
          workingDir: ws.workingDir || ws.path,
          ...(targets.length > 0 ? { targets } : {}),
        },
      });
    };

    if (durangoWorkspace) await addCandidate(durangoWorkspace, true);
    if (Array.isArray(durangoWorkspaces)) {
      for (const ws of durangoWorkspaces) await addCandidate(ws);
    }
    if (threadId && typeof listThreadWorkspaces === 'function') {
      const listed = await Promise.resolve().then(() => listThreadWorkspaces({ threadId, projectPath })).catch(() => null);
      if (listed?.ok && Array.isArray(listed.workspaces)) {
        for (const ws of listed.workspaces) await addCandidate(ws);
      } else if (sourceTarget) {
        throw new Error('Could not check the thread’s workspaces. Retry the handover.');
      }
    }
    if (typeof findWorkspace === 'function' && Array.isArray(messages) && messages.length > 0) {
      const names = extractWorkspaceNamesFromMessages(messages);
      const knownNames = new Set(candidates.map((c) => c.ws.name).filter(Boolean));
      const toLookup = names.filter((name) => !knownNames.has(name));
      if (toLookup.length > 0) {
        const foundList = await Promise.all(
          toLookup.map((name) => Promise.resolve(findWorkspace({ projectPath, name })).catch(() => null))
        );
        for (const found of foundList) {
          if (sourceTarget && !found?.ok) throw new Error('Could not check the thread’s workspaces. Retry the handover.');
          if (found?.ok && found.workspace) {
            await addCandidate({ ...found.workspace, adopted: true });
          }
        }
      }
    }

    if (candidates.length > 0) {
      const unreadable = [];
      const captured = (
        await Promise.all(
          candidates.map(async ({ ws }, order) => {
            const gitState = await captureGitHandoverState(ws.workingDir || ws.path);
            if (!gitState) {
              unreadable.push(ws.name || ws.path || ws.workingDir);
              return null;
            }
            const metadata = await workspaceHandoverDestination?.(ws);
            const branch = checkedTarget(metadata?.targetBranch, ws.targetBranch);
            const baseOid = metadata?.baseOid ?? ws.baseOid;
            const enriched = {
              ...gitState,
              fromDurangoWorkspace: true,
              ...(baseOid ? { sourceWorkspaceBaseOid: baseOid } : {}),
              ...(branch ? { sourceTarget: { branch, repoId: metadata?.repoId } } : {}),
              sourceWorkspaceName: ws.name ?? null,
              sourceWorkspacePath: ws.workingDir || ws.path,
              ...(Array.isArray(ws.targets) && ws.targets.length > 0 ? { sourceWorkspaceTargets: ws.targets } : {}),
            };
            const hasEdits = Boolean(enriched.dirty || (Number(enriched.unpushedCount) || 0) > 0);
            const createdMs = Date.parse(ws.createdAt ?? '') || 0;
            return { ws, git: enriched, hasEdits, managed: !ws.adopted, createdMs, order };
          })
        )
      ).filter(Boolean);

      if (captured.length > 0) {
        captured.sort((a, b) => {
          if (sourceTarget && a.managed !== b.managed) return a.managed ? -1 : 1;
          if (a.hasEdits !== b.hasEdits) return a.hasEdits ? -1 : 1;
          if (a.managed !== b.managed) return a.managed ? -1 : 1;
          if (a.createdMs !== b.createdMs) return b.createdMs - a.createdMs;
          return b.order - a.order;
        });
        const [primary, ...rest] = captured;
        if (sourceTarget && (sourceTarget.branch !== primary.git.sourceTarget?.branch ||
            sourceTarget.repoId !== primary.git.sourceTarget?.repoId)) {
          throw new Error('The Source target no longer matches the primary workspace. Check the workspace before moving.');
        }
        const omitted = rest.slice(MAX_HANDOVER_EXTRA_WORKSPACES);
        if (omitted.length || unreadable.length) {
          const names = [...omitted.map(({ ws }) => ws.name || ws.path || ws.workingDir), ...unreadable];
          primary.git.warnings.unshift(
            `Captured ${captured.length - omitted.length} of ${candidates.length} workspaces. ` +
            `Omitted ${names.slice(0, 5).join(', ')}${names.length > 5 ? '…' : ''}. ` +
            (omitted.length ? `Finish or detach workspaces until at most ${MAX_HANDOVER_EXTRA_WORKSPACES + 1} remain.` : 'Check workspace access.')
          );
        }
        const extraWorkspaces = rest
          .slice(0, MAX_HANDOVER_EXTRA_WORKSPACES)
          .map(({ ws, git: extraGit }) => ({
            name: ws.name,
            sourcePath: ws.workingDir || ws.path,
            ...(Array.isArray(ws.targets) && ws.targets.length > 0 ? { targets: ws.targets } : {}),
            git: extraGit,
          }));
        return {
          git: primary.git,
          extraWorkspaces,
          primaryWorkspace: primary.ws,
        };
      }
      throw new Error(`Could not read any workspace for handover. Check access to ${unreadable.slice(0, 5).join(', ')}.`);
    }
  }

  if (durangoWorkspace?.workingDir || durangoWorkspace?.path) {
    throw new Error('Could not inspect the active workspace. Check the project and retry.');
  }
  if (sourceTarget) {
    if (durangoWorkspace || durangoWorkspaces?.length) {
      throw new Error('Could not locate the targeted workspace. Check the project before moving.');
    }
    // A new or detached thread has no workspace yet. Only after checking
    // host registrations and commands can we safely omit the shared checkout.
    const { branch, repoId, isDefault } = sourceTarget;
    return {
      git: { pendingSourceTarget: { branch, repoId, isDefault: isDefault === true } },
      extraWorkspaces: [], primaryWorkspace: null,
    };
  }
  const fallbackDir = workingDir || projectPath || null;
  const gitState = fallbackDir ? await captureGitHandoverState(fallbackDir) : null;
  if (gitState && inspection?.gitRoot && workspaceHandoverDestination) {
    const metadata = await workspaceHandoverDestination({ path: inspection.gitRoot });
    if (metadata?.targetBranch) {
      gitState.fromDurangoWorkspace = true;
      gitState.sourceWorkspaceBaseOid = metadata.baseOid;
      gitState.sourceTarget = { branch: metadata.targetBranch, repoId: metadata.repoId };
    }
  }
  return {
    git: gitState,
    extraWorkspaces: [],
    primaryWorkspace: null,
  };
};

/**
 * Checks whether `projectPath` can safely receive a git handover state before
 * stopping an active turn on the source machine.
 */
export const checkGitHandoverTarget = async (
  projectPath,
  { hasGitChanges = false, branch = null, inspectDurangoProject = null } = {}
) => {
  if (typeof projectPath !== 'string' || !projectPath.trim()) {
    return { ok: true, isDurangoRepo: false, isGitRepo: false };
  }
  if (typeof inspectDurangoProject === 'function') {
    const info = await inspectDurangoProject(projectPath).catch(() => null);
    if (info?.eligible) {
      // Durango repos never mutate the shared base checkout: clean base-branch
      // handovers stay on the project checkout untouched, while dirty or
      // non-base-branch handovers cut a fresh isolated workspace.
      return { ok: true, isDurangoRepo: true, isGitRepo: true };
    }
  }
  let gitRoot;
  try {
    gitRoot = await getGitRoot(projectPath);
  } catch {
    return { ok: true, isDurangoRepo: false, isGitRepo: false };
  }
  const entries = await readGitStatusEntries(gitRoot).catch(() => null);
  if (!entries) return { ok: false, error: 'Could not verify the destination working tree. Check Git status and retry.' };
  const targetBranch = await getCurrentGitBranch(gitRoot).catch(() => null);
  const needsBranchSwitch = Boolean(branch && targetBranch && branch !== targetBranch);
  if (entries.length > 0 && (hasGitChanges || needsBranchSwitch)) {
    return {
      ok: false,
      isDurangoRepo: false,
      isGitRepo: true,
      dirty: true,
      error: `The project on the target machine has ${entries.length} uncommitted change(s). Commit or stash them there first before handing over.`,
    };
  }
  return { ok: true, isDurangoRepo: false, isGitRepo: true, dirty: entries.length > 0 };
};

/**
 * Applies a captured `gitState` to `projectPath` (creating an isolated Durango
 * workspace first when `projectPath` is a Durango repository).
 */
export const applyGitHandoverState = async (
  projectPath,
  gitState,
  {
    inspectDurangoProject = null,
    createDurangoWorkspace = null,
    workspaceNameHint = null,
    workspaceTargets = null,
    requireWorkspace = false,
    threadId = undefined,
  } = {}
) => {
  const target = gitState?.sourceTarget;
  const baseOid = gitState?.sourceWorkspaceBaseOid;
  if (target && (!projectPath || !validWorkspaceTarget(gitState))) {
    return { ok: false, error: 'Invalid Source workspace target or base. Update both machines and retry.' };
  }
  const warnings = [...(Array.isArray(gitState?.warnings) ? gitState.warnings : [])];
  if (!gitState || typeof projectPath !== 'string' || !projectPath.trim()) {
    return {
      ok: true,
      workingDir: projectPath || null,
      branch: gitState?.branch ?? null,
      durangoWorkspace: null,
      sourceWorkspacePath: gitState?.sourceWorkspacePath ?? null,
      changedFiles: Array.isArray(gitState?.changedFiles) ? gitState.changedFiles : [],
      warnings,
    };
  }

  let workingDir = projectPath;
  let durangoWorkspace = null;
  let claimedFromSpare = false;
  let depsPending = false;

  // Durango repos must never mutate the shared base checkout: only cut an
  // isolated workspace when there are local git mutations, a non-base branch,
  // or the source thread explicitly worked inside a Durango workspace. Clean
  // handovers on the base branch stay directly on the project checkout without
  // creating a throwaway workspace or running git mutations against it.
  if (typeof inspectDurangoProject === 'function' && typeof createDurangoWorkspace === 'function') {
    const info = await inspectDurangoProject(projectPath).catch(() => null);
    if (info?.eligible) {
      let baseBranch = null;
      let headExistsInBase = false;
      try {
        const baseGitRoot = await getGitRoot(projectPath);
        [baseBranch, headExistsInBase] = await Promise.all([
          getCurrentGitBranch(baseGitRoot).catch(() => null),
          gitState.headSha ? gitCommitExists(baseGitRoot, gitState.headSha) : Promise.resolve(false),
        ]);
      } catch {
        baseBranch = null;
      }
      if (!needsDurangoHandoverWorkspace(gitState, baseBranch)) {
        return {
          ok: true,
          workingDir: projectPath,
          branch: baseBranch ?? gitState.branch ?? null,
          durangoWorkspace: null,
          sourceWorkspacePath: gitState.sourceWorkspacePath ?? null,
          changedFiles: Array.isArray(gitState.changedFiles) ? gitState.changedFiles : [],
          warnings,
        };
      }
      const wsName = sanitizeHandoverWorkspaceName(
        workspaceNameHint || gitState.sourceWorkspaceName || gitState.branch || 'handover'
      );
      const effectiveTargets = Array.isArray(workspaceTargets) && workspaceTargets.length > 0
        ? workspaceTargets
        : Array.isArray(gitState.sourceWorkspaceTargets) && gitState.sourceWorkspaceTargets.length > 0
          ? gitState.sourceWorkspaceTargets
          : undefined;
      // HEAD may include unsubmitted commits. Cut at the original base,
      // then restore HEAD and patches below. Never substitute a local git
      // branch or dependency target for the Source destination.
      const created = await createDurangoWorkspace({
        projectPath,
        name: wsName,
        ...(target
          ? { targetBranch: target.branch, expectedRepoId: target.repoId, targetBaseOid: baseOid }
          : { from: baseOid ?? (headExistsInBase && gitState.headSha ? gitState.headSha : 'HEAD') }),
        fast: true,
        ...(effectiveTargets ? { targets: effectiveTargets } : {}),
        ...(threadId ? { threadId } : {}),
      });
      if (!created?.ok || !created.workspace) {
        return {
          ok: false,
          error: created?.error ?? 'Could not create an isolated Durango workspace on the target machine.',
        };
      }
      if ((target && created.workspace.targetBranch !== target.branch) || (baseOid && created.workspace.baseOid !== baseOid)) {
        return { ok: false, error: 'The destination did not preserve the Source branch and base. Update both machines and retry.' };
      }
      durangoWorkspace = created.workspace;
      claimedFromSpare = Boolean(created.claimedFromSpare);
      depsPending = Boolean(created.depsPending);
      workingDir = created.workspace.workingDir || created.workspace.path;
    }
  }

  if (target && !durangoWorkspace) {
    return { ok: false, error: 'Choose a workspace-enabled checkout of the same Source repository.' };
  }
  if (requireWorkspace && !durangoWorkspace) {
    return { ok: false, error: 'Multiple workspaces require a workspace-enabled destination project.' };
  }
  let gitRoot;
  try {
    gitRoot = await getGitRoot(workingDir);
  } catch {
    warnings.push('Target project folder is not a git repository; skipped branch and diff transfer.');
    return { ok: true, workingDir, branch: null, durangoWorkspace, warnings };
  }

  // If this is a regular (non-workspace) git repo, refuse to clobber dirty files.
  const hasGitMutation = Boolean(
    gitState.stagedPatch ||
      gitState.unstagedPatch ||
      (Array.isArray(gitState.untrackedFiles) && gitState.untrackedFiles.length > 0) ||
      gitState.bundleBase64
  );
  const currentTargetBranch = await getCurrentGitBranch(gitRoot).catch(() => null);
  const needsBranchSwitch = Boolean(gitState.branch && currentTargetBranch && gitState.branch !== currentTargetBranch);
  if (!durangoWorkspace && (hasGitMutation || needsBranchSwitch)) {
    const existingDirty = await readGitStatusEntries(gitRoot).catch(() => null);
    if (!existingDirty) return { ok: false, error: 'Could not verify the destination working tree. Check Git status and retry.' };
    if (existingDirty.length > 0) {
      return {
        ok: false,
        error: `The project on the target machine has ${existingDirty.length} uncommitted change(s). Commit or stash them there first before handing over.`,
      };
    }
  }

  // 1. Ensure HEAD commit exists locally (fetch if missing, then unbundle unpushed commits).
  let headAvailable = await gitCommitExists(gitRoot, gitState.headSha);
  if (gitState.headSha && !headAvailable) {
    try {
      await git(gitRoot, ['fetch', '--all', '--quiet'], { timeout: GIT_FETCH_TIMEOUT_MS });
      headAvailable = await gitCommitExists(gitRoot, gitState.headSha);
    } catch {
      // Best-effort fetch; offline or local-only repos proceed to unbundle.
    }
  }
  if (gitState.bundleBase64 && typeof gitState.bundleBase64 === 'string') {
    const tmpBundle = path.join(os.tmpdir(), `durango-handover-in-${crypto.randomUUID()}.bundle`);
    try {
      const raw = Buffer.from(gitState.bundleBase64, 'base64');
      if (raw.length > MAX_HANDOVER_BUNDLE_BYTES) {
        warnings.push('Incoming git bundle exceeded size limit and was skipped.');
      } else {
        await fs.writeFile(tmpBundle, raw);
        await git(gitRoot, ['bundle', 'unbundle', tmpBundle], { timeout: GIT_TIMEOUT_MS });
        headAvailable = await gitCommitExists(gitRoot, gitState.headSha);
      }
    } catch (error) {
      warnings.push(
        `Could not import unpushed commits from bundle (target repo may be missing prerequisite commits): ${
          error?.message ?? String(error)
        }`
      );
    } finally {
      await fs.rm(tmpBundle, { force: true }).catch(() => {});
    }
  }

  // 2. Checkout branch / HEAD commit safely.
  const notes = [];
  let effectiveBranch = currentTargetBranch;
  if (headAvailable && gitState.headSha) {
    const desiredBranch =
      typeof gitState.branch === 'string' && gitState.branch.trim() ? gitState.branch.trim() : null;
    if (desiredBranch && !target) {
      let targetBranch = desiredBranch;
      // Avoid force-moving a pre-existing local branch with divergent commits.
      if (!durangoWorkspace && (await gitBranchExists(gitRoot, desiredBranch))) {
        const sameOrAncestor = await gitIsAncestor(gitRoot, `refs/heads/${desiredBranch}`, gitState.headSha);
        if (!sameOrAncestor) {
          targetBranch = `${desiredBranch}-handover-${gitState.headSha.slice(0, 7)}`;
          notes.push(
            `Local branch "${desiredBranch}" had divergent commits on target; checked out "${targetBranch}" instead.`
          );
        }
      }
      try {
        await git(gitRoot, ['checkout', '-B', targetBranch, gitState.headSha], { timeout: GIT_TIMEOUT_MS });
        effectiveBranch = targetBranch;
      } catch (error) {
        const errText = `${error?.stderr ?? ''} ${error?.message ?? ''}`;
        if (durangoWorkspace && /already used by worktree|already checked out/i.test(errText)) {
          try {
            await git(gitRoot, ['checkout', '--detach', gitState.headSha], { timeout: GIT_TIMEOUT_MS });
            effectiveBranch = null;
          } catch (detachError) {
            warnings.push(
              `Could not check out commit ${gitState.headSha.slice(0, 7)}: ${detachError?.message ?? String(detachError)}`
            );
          }
        } else {
          warnings.push(`Could not check out branch "${targetBranch}": ${error?.message ?? String(error)}`);
        }
      }
    } else {
      try {
        await git(gitRoot, ['checkout', '--detach', gitState.headSha], { timeout: GIT_TIMEOUT_MS });
        effectiveBranch = null;
      } catch (error) {
        warnings.push(`Could not check out commit ${gitState.headSha.slice(0, 7)}: ${error?.message ?? String(error)}`);
      }
    }
  } else if (gitState.headSha) {
    warnings.push(`Commit ${gitState.headSha.slice(0, 7)} is missing on the destination. Push or fetch it first.`);
  }
  // The incoming diffs are relative to the captured commit. Never replay
  // them onto a fallback branch or continue after a conflicted application.
  if (warnings.length) return { ok: true, workingDir, durangoWorkspace, warnings };

  // 3. Apply staged diff into index & working tree.
  if (typeof gitState.stagedPatch === 'string' && gitState.stagedPatch.length > 0) {
    const tmpPatch = path.join(os.tmpdir(), `durango-handover-staged-${crypto.randomUUID()}.patch`);
    try {
      await fs.writeFile(tmpPatch, gitState.stagedPatch, 'utf8');
      await git(gitRoot, ['apply', '--index', '--binary', '--whitespace=nowarn', tmpPatch], {
        timeout: GIT_TIMEOUT_MS,
      });
    } catch (error) {
      // Fallback: try 3-way apply if base commit differed slightly.
      try {
        await git(gitRoot, ['apply', '--index', '--3way', '--whitespace=nowarn', tmpPatch], {
          timeout: GIT_TIMEOUT_MS,
        });
      } catch {
        warnings.push(`Could not apply staged changes cleanly: ${error?.message ?? String(error)}`);
      }
    } finally {
      await fs.rm(tmpPatch, { force: true }).catch(() => {});
    }
  }

  if (warnings.length) return { ok: true, workingDir, durangoWorkspace, warnings };

  // 4. Apply unstaged diff into working tree.
  if (typeof gitState.unstagedPatch === 'string' && gitState.unstagedPatch.length > 0) {
    const tmpPatch = path.join(os.tmpdir(), `durango-handover-unstaged-${crypto.randomUUID()}.patch`);
    try {
      await fs.writeFile(tmpPatch, gitState.unstagedPatch, 'utf8');
      await git(gitRoot, ['apply', '--binary', '--whitespace=nowarn', tmpPatch], {
        timeout: GIT_TIMEOUT_MS,
      });
    } catch (error) {
      try {
        await git(gitRoot, ['apply', '--3way', '--whitespace=nowarn', tmpPatch], {
          timeout: GIT_TIMEOUT_MS,
        });
      } catch {
        warnings.push(`Could not apply unstaged changes cleanly: ${error?.message ?? String(error)}`);
      }
    } finally {
      await fs.rm(tmpPatch, { force: true }).catch(() => {});
    }
  }

  if (warnings.length) return { ok: true, workingDir, durangoWorkspace, warnings };

  // 5. Write untracked files safely inside gitRoot.
  if (Array.isArray(gitState.untrackedFiles) && gitState.untrackedFiles.length > 0) {
    const resolvedRoot = await fs.realpath(gitRoot).catch(() => path.resolve(gitRoot));
    for (const file of gitState.untrackedFiles) {
      const rel = sanitizeHandoverRelativePath(file?.path);
      if (!rel || typeof file?.contentBase64 !== 'string') {
        warnings.push('Could not restore an invalid untracked file.');
        continue;
      }
      const destPath = path.resolve(resolvedRoot, rel);
      try {
        if (!destPath.startsWith(`${resolvedRoot}${path.sep}`)) throw new Error('Invalid destination path.');
        const buf = Buffer.from(file.contentBase64, 'base64');
        if (buf.length > MAX_HANDOVER_UNTRACKED_FILE_BYTES) throw new Error('File too large.');
        await fs.mkdir(path.dirname(destPath), { recursive: true });
        await fs.writeFile(destPath, buf, { flag: 'wx' });
        if (file.executable && process.platform !== 'win32') {
          await fs.chmod(destPath, 0o755).catch(() => {});
        }
      } catch (error) {
        warnings.push(`Could not restore untracked file ${rel}: ${error?.message ?? String(error)}`);
      }
    }
  }

  return {
    ok: true,
    workingDir,
    notes,
    branch: effectiveBranch,
    durangoWorkspace,
    claimedFromSpare,
    depsPending,
    sourceWorkspacePath: gitState.sourceWorkspacePath ?? null,
    changedFiles: Array.isArray(gitState.changedFiles) ? gitState.changedFiles : [],
    warnings,
  };
};

/**
 * Applies a full handover git bundle (primary `git` plus any `extraWorkspaces`
 * from multi-workspace threads) onto `projectPath`, returning the primary
 * workspace, all created workspaces, a rich `gitSummary`, and any warnings.
 */
export const applyHandoverGitBundle = async (
  projectPath,
  bundle,
  {
    inspectDurangoProject = null,
    createDurangoWorkspace = null,
    verifyPendingSourceTarget,
    threadId = undefined,
  } = {}
) => {
  const issue = handoverCaptureIssue(bundle, Boolean(projectPath));
  if (issue) return { ok: false, error: issue };
  const primaryGit = bundle?.git ?? null;
  const pending = primaryGit?.pendingSourceTarget;
  if (pending) {
    if (!verifyPendingSourceTarget) return { ok: false, error: 'Update Durango Code to transfer the Source target.' };
    try {
      await verifyPendingSourceTarget(projectPath, pending);
    } catch (error) {
      return { ok: false, error: error?.message ?? 'Could not verify the Source target.' };
    }
    return {
      ok: true, workingDir: projectPath, branch: null, durangoWorkspace: null, durangoWorkspaces: [],
      sourceTarget: { projectPath, branch: pending.branch, repoId: pending.repoId, isDefault: pending.isDefault },
      gitSummary: { targetBranch: pending.branch }, warnings: [],
    };
  }
  const primaryResult = await applyGitHandoverState(projectPath, primaryGit, {
    inspectDurangoProject,
    createDurangoWorkspace,
    workspaceNameHint: resolveHandoverWorkspaceNameHint({
      durangoWorkspaceName: primaryGit?.sourceWorkspaceName ?? bundle?.thread?.durangoWorkspaceName,
      branch: primaryGit?.branch,
      title: bundle?.thread?.title,
    }),
    workspaceTargets: primaryGit?.sourceWorkspaceTargets ?? null,
    requireWorkspace: Boolean(bundle.extraWorkspaces?.length),
    threadId,
  });
  if (!primaryResult.ok) return primaryResult;

  const incomplete = (reason) => ({
    ok: false,
    error: `Handover stopped. ${reason} Check for partial changes on the destination before retrying. The source thread was kept.`,
  });
  if (primaryResult.warnings?.length) return incomplete(primaryResult.warnings.join(' '));
  const warnings = [...(primaryResult.notes ?? [])];
  const durangoWorkspaces = primaryResult.durangoWorkspace ? [primaryResult.durangoWorkspace] : [];
  const extraWorkspaceSummaries = [];

  const extras = bundle.extraWorkspaces ?? [];
  for (const extra of extras) {
    const appliedExtra = await applyGitHandoverState(projectPath, extra.git, {
      inspectDurangoProject,
      createDurangoWorkspace,
      workspaceNameHint: extra.name || extra.git?.sourceWorkspaceName || 'handover-extra',
      workspaceTargets: extra.targets ?? extra.git?.sourceWorkspaceTargets ?? null,
      requireWorkspace: true,
      threadId,
    });
    if (!appliedExtra.ok || appliedExtra.warnings?.length || !appliedExtra.durangoWorkspace) {
      const detail = appliedExtra.error || appliedExtra.warnings?.join(' ') || 'Workspace creation failed.';
      return incomplete(`Could not transfer workspace "${extra.name ?? 'workspace'}". ${detail}`);
    }
    if (appliedExtra.notes?.length) warnings.push(...appliedExtra.notes);
    if (appliedExtra.durangoWorkspace) {
      durangoWorkspaces.push({ ...appliedExtra.durangoWorkspace, adopted: true });
      extraWorkspaceSummaries.push({
        name: appliedExtra.durangoWorkspace.name,
        path: appliedExtra.durangoWorkspace.workingDir || appliedExtra.durangoWorkspace.path,
        sourcePath: extra.sourcePath ?? extra.git?.sourceWorkspacePath ?? null,
        dirty: Boolean(extra.git?.dirty),
        changedFileCount: Number(extra.git?.changedFileCount) || 0,
        unpushedCount: Number(extra.git?.unpushedCount) || 0,
      });
    }
  }

  const gitSummary = primaryGit
    ? {
        branch: primaryResult.branch ?? primaryGit.branch ?? null,
        unpushedCount: Number(primaryGit.unpushedCount) || 0,
        changedFileCount: Number(primaryGit.changedFileCount) || 0,
        ...(Array.isArray(primaryResult.changedFiles) && primaryResult.changedFiles.length > 0
          ? { changedFiles: primaryResult.changedFiles }
          : {}),
        dirty: Boolean(primaryGit.dirty),
        workspaceName: primaryResult.durangoWorkspace?.name ?? null,
        targetBranch: primaryResult.durangoWorkspace?.targetBranch,
        workspacePath: primaryResult.durangoWorkspace
          ? primaryResult.durangoWorkspace.workingDir || primaryResult.durangoWorkspace.path
          : null,
        ...(primaryResult.sourceWorkspacePath ? { sourceWorkspacePath: primaryResult.sourceWorkspacePath } : {}),
        ...(primaryResult.depsPending ? { depsPending: true } : {}),
        ...(extraWorkspaceSummaries.length > 0 ? { extraWorkspaces: extraWorkspaceSummaries } : {}),
      }
    : null;

  return {
    ok: true,
    workingDir: primaryResult.workingDir,
    branch: primaryResult.branch,
    ...(primaryGit?.sourceTarget ? {
      sourceTarget: { projectPath, branch: primaryGit.sourceTarget.branch, repoId: primaryGit.sourceTarget.repoId },
    } : {}),
    durangoWorkspace: primaryResult.durangoWorkspace ?? null,
    durangoWorkspaces,
    gitSummary,
    warnings,
  };
};

const validTarget = (target) => isSourceBranch(target?.branch) && typeof target.repoId === 'string' && !!target.repoId;

const validWorkspaceTarget = (state) =>
  state.fromDurangoWorkspace === true && isCommitOid(state.sourceWorkspaceBaseOid) &&
  validTarget(state.sourceTarget);

const hasSourceTarget = (bundle) => Boolean(bundle.git?.pendingSourceTarget || bundle.git?.sourceTarget || bundle.extraWorkspaces?.some((extra) => extra.git?.sourceTarget));

// Enforce at both ends. Older peers may send archives with capture warnings,
// and older receivers would otherwise resume even with omitted source changes.
export const handoverCaptureIssue = (bundle, hasProject = true) => {
  const extras = bundle.extraWorkspaces ?? [];
  if (!Array.isArray(extras) || extras.length > MAX_HANDOVER_EXTRA_WORKSPACES ||
      extras.some((extra) => !extra?.git) || (extras.length && !bundle.git)) {
    return `Incomplete workspace archive. Transfer at most ${MAX_HANDOVER_EXTRA_WORKSPACES + 1} workspaces.`;
  }
  const states = [bundle.git, ...extras.map((extra) => extra.git)].filter(Boolean);
  if (states.some((state) => state.pendingSourceTarget !== undefined)) {
    const pending = bundle.git?.pendingSourceTarget;
    if (!hasProject || extras.length || !validTarget(pending) || typeof pending.isDefault !== 'boolean' ||
        Object.keys(bundle.git).length !== 1) return 'Choose the same Source repository for the pending branch.';
  }
  if (bundle.version === 2 && !hasSourceTarget(bundle)) return 'Missing Source target. Re-export the workspace.';
  for (const state of states) {
    if ((state.sourceTarget != null && !validWorkspaceTarget(state)) ||
        (state.sourceWorkspaceBaseOid !== undefined && !isCommitOid(state.sourceWorkspaceBaseOid))) {
      return 'Invalid Source workspace target or base. Update both machines and retry.';
    }
    const label = state.sourceWorkspaceName ? `${state.sourceWorkspaceName} — ` : '';
    if (state.warnings?.length) {
      return `Handover stopped. ${label}${state.warnings.slice(0, 4).join(' ')} Resolve the omissions on the source and retry.`;
    }
    if ((state.unpushedCount > 0 && !state.bundleBase64) ||
        (state.dirty && !state.stagedPatch && !state.unstagedPatch && !state.untrackedFiles?.length)) {
      return `Handover stopped. ${label}Missing local changes. Commit and push on the source, then retry.`;
    }
    if (!hasProject && (state.dirty || state.unpushedCount || state.fromDurangoWorkspace)) {
      return 'Choose a destination project to receive the workspace and local changes.';
    }
  }
  return null;
};

/** Serializes and gzips a handover bundle into a Buffer under MAX_HANDOVER_ARCHIVE_BYTES. */
export const encodeHandoverBundle = async (bundle) => {
  const issue = handoverCaptureIssue(bundle);
  if (issue) throw new Error(issue);
  // Legacy decoders accept only v1 and would silently lose a branch pin.
  const json = Buffer.from(JSON.stringify(hasSourceTarget(bundle) ? { ...bundle, version: 2 } : bundle), 'utf8');
  if (json.length > MAX_HANDOVER_UNCOMPRESSED_BYTES) {
    throw new Error(`Handover exceeds ${MAX_HANDOVER_UNCOMPRESSED_BYTES / 1024 ** 2} MiB. Push changes or shorten the thread and retry.`);
  }
  const compressed = await gzipAsync(json, { level: 6 });
  if (compressed.length > MAX_HANDOVER_ARCHIVE_BYTES) {
    throw new Error(`Compressed handover exceeds ${MAX_HANDOVER_ARCHIVE_BYTES / 1024 ** 2} MiB. Push changes or shorten the thread and retry.`);
  }
  return compressed;
};

/** Gunzips and parses a handover bundle Buffer with size bounds. */
export const decodeHandoverBundle = async (compressed) => {
  const buf = Buffer.isBuffer(compressed) ? compressed : Buffer.from(compressed);
  if (buf.length === 0 || buf.length > MAX_HANDOVER_ARCHIVE_BYTES) {
    throw new Error('Handover archive size is out of bounds.');
  }
  const json = await gunzipAsync(buf, { maxOutputLength: MAX_HANDOVER_UNCOMPRESSED_BYTES });
  const parsed = JSON.parse(json.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || ![1, 2].includes(parsed.version) || !parsed.thread) {
    throw new Error('Invalid thread handover bundle.');
  }
  return parsed;
};
