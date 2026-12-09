import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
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
      unpushedCount = 0;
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

  // Staged diff (index vs HEAD, or empty tree if unborn).
  let stagedPatch = null;
  try {
    const { stdout } = await git(gitRoot, ['diff', '--cached', '--binary'], {
      maxBuffer: MAX_HANDOVER_PATCH_BYTES + 1024 * 1024,
    });
    if (stdout && Buffer.byteLength(stdout, 'utf8') <= MAX_HANDOVER_PATCH_BYTES) {
      stagedPatch = stdout;
    } else if (stdout) {
      warnings.push('Staged diff exceeded the handover size limit and was omitted.');
    }
  } catch (error) {
    warnings.push(`Could not capture staged changes: ${error?.message ?? String(error)}`);
  }

  // Unstaged diff (working tree vs index).
  let unstagedPatch = null;
  try {
    const { stdout } = await git(gitRoot, ['diff', '--binary'], {
      maxBuffer: MAX_HANDOVER_PATCH_BYTES + 1024 * 1024,
    });
    if (stdout && Buffer.byteLength(stdout, 'utf8') <= MAX_HANDOVER_PATCH_BYTES) {
      unstagedPatch = stdout;
    } else if (stdout) {
      warnings.push('Unstaged diff exceeded the handover size limit and was omitted.');
    }
  } catch (error) {
    warnings.push(`Could not capture unstaged changes: ${error?.message ?? String(error)}`);
  }

  // Untracked non-ignored files.
  const untrackedFiles = [];
  let untrackedBytes = 0;
  let skippedUntrackedCount = 0;
  try {
    const { stdout } = await git(gitRoot, ['ls-files', '--others', '--exclude-standard', '-z'], {
      maxBuffer: 8 * 1024 * 1024,
    });
    const relPaths = stdout.split('\0').filter(Boolean);
    const resolvedRoot = await fs.realpath(gitRoot).catch(() => path.resolve(gitRoot));
    for (const rawRel of relPaths) {
      if (untrackedFiles.length >= MAX_HANDOVER_UNTRACKED_FILES) {
        skippedUntrackedCount += 1;
        continue;
      }
      const rel = sanitizeHandoverRelativePath(rawRel);
      if (!rel) continue;
      const absPath = path.resolve(gitRoot, rel);
      try {
        const lstat = await fs.lstat(absPath);
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
          skippedUntrackedCount += 1;
          continue;
        }
        const realFile = await fs.realpath(absPath);
        if (!realFile.startsWith(`${resolvedRoot}${path.sep}`)) {
          skippedUntrackedCount += 1;
          continue;
        }
        if (lstat.size > MAX_HANDOVER_UNTRACKED_FILE_BYTES) {
          warnings.push(`Skipped large untracked file ${rel} (${Math.round(lstat.size / (1024 * 1024))} MB).`);
          continue;
        }
        if (untrackedBytes + lstat.size > MAX_HANDOVER_UNTRACKED_TOTAL_BYTES) {
          skippedUntrackedCount += 1;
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
        skippedUntrackedCount += 1;
      }
    }
    if (skippedUntrackedCount > 0) {
      warnings.push(`Skipped ${skippedUntrackedCount} untracked file(s) due to size/count/symlink limits.`);
    }
  } catch (error) {
    warnings.push(`Could not capture untracked files: ${error?.message ?? String(error)}`);
  }

  const dirty = Boolean(stagedPatch || unstagedPatch || untrackedFiles.length > 0);
  const changedFileCount =
    (await readGitStatusEntries(gitRoot)
      .then((entries) => entries.length)
      .catch(() => 0)) || untrackedFiles.length;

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
    warnings,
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
  const entries = await readGitStatusEntries(gitRoot).catch(() => []);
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
    threadId = undefined,
  } = {}
) => {
  const warnings = [...(Array.isArray(gitState?.warnings) ? gitState.warnings : [])];
  if (!gitState || typeof projectPath !== 'string' || !projectPath.trim()) {
    return {
      ok: true,
      workingDir: projectPath || null,
      branch: gitState?.branch ?? null,
      durangoWorkspace: null,
      warnings,
    };
  }

  let workingDir = projectPath;
  let durangoWorkspace = null;

  // Durango repos must never mutate the shared base checkout: only cut an
  // isolated workspace when there are local git mutations or a non-base branch
  // to transfer. Clean handovers on the base branch stay directly on the
  // project checkout without creating a throwaway workspace or running git
  // mutations against the shared checkout.
  if (typeof inspectDurangoProject === 'function' && typeof createDurangoWorkspace === 'function') {
    const info = await inspectDurangoProject(projectPath).catch(() => null);
    if (info?.eligible) {
      let baseBranch = null;
      try {
        const baseGitRoot = await getGitRoot(projectPath);
        baseBranch = await getCurrentGitBranch(baseGitRoot).catch(() => null);
      } catch {
        baseBranch = null;
      }
      if (!needsDurangoHandoverWorkspace(gitState, baseBranch)) {
        return {
          ok: true,
          workingDir: projectPath,
          branch: baseBranch ?? gitState.branch ?? null,
          durangoWorkspace: null,
          warnings,
        };
      }
      const wsName = sanitizeHandoverWorkspaceName(workspaceNameHint || gitState.branch || 'handover');
      const created = await createDurangoWorkspace({
        projectPath,
        name: wsName,
        ...(threadId ? { threadId } : {}),
      });
      if (!created?.ok || !created.workspace) {
        return {
          ok: false,
          error: created?.error ?? 'Could not create an isolated Durango workspace on the target machine.',
        };
      }
      durangoWorkspace = created.workspace;
      workingDir = created.workspace.workingDir || created.workspace.path;
    }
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
    const existingDirty = await readGitStatusEntries(gitRoot).catch(() => []);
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
  let effectiveBranch = currentTargetBranch;
  if (headAvailable && gitState.headSha) {
    const desiredBranch =
      typeof gitState.branch === 'string' && gitState.branch.trim() ? gitState.branch.trim() : null;
    if (desiredBranch) {
      let targetBranch = desiredBranch;
      // Avoid force-moving a pre-existing local branch with divergent commits.
      if (!durangoWorkspace && (await gitBranchExists(gitRoot, desiredBranch))) {
        const sameOrAncestor = await gitIsAncestor(gitRoot, `refs/heads/${desiredBranch}`, gitState.headSha);
        if (!sameOrAncestor) {
          targetBranch = `${desiredBranch}-handover-${gitState.headSha.slice(0, 7)}`;
          warnings.push(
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
    warnings.push(
      `Commit ${gitState.headSha.slice(0, 7)} was not found on the target repository; applied working tree changes onto ${
        currentTargetBranch ?? 'current HEAD'
      }.`
    );
  }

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

  // 5. Write untracked files safely inside gitRoot.
  if (Array.isArray(gitState.untrackedFiles) && gitState.untrackedFiles.length > 0) {
    const resolvedRoot = await fs.realpath(gitRoot).catch(() => path.resolve(gitRoot));
    for (const file of gitState.untrackedFiles) {
      const rel = sanitizeHandoverRelativePath(file?.path);
      if (!rel || typeof file?.contentBase64 !== 'string') continue;
      const destPath = path.resolve(resolvedRoot, rel);
      if (!destPath.startsWith(`${resolvedRoot}${path.sep}`)) continue;
      try {
        const buf = Buffer.from(file.contentBase64, 'base64');
        if (buf.length > MAX_HANDOVER_UNTRACKED_FILE_BYTES) continue;
        await fs.mkdir(path.dirname(destPath), { recursive: true });
        await fs.writeFile(destPath, buf);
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
    branch: effectiveBranch,
    durangoWorkspace,
    warnings,
  };
};

/** Serializes and gzips a handover bundle into a Buffer under MAX_HANDOVER_ARCHIVE_BYTES. */
export const encodeHandoverBundle = async (bundle) => {
  const json = Buffer.from(JSON.stringify(bundle), 'utf8');
  if (json.length > MAX_HANDOVER_UNCOMPRESSED_BYTES) {
    throw new Error('Handover bundle is too large to transfer.');
  }
  const compressed = await gzipAsync(json, { level: 6 });
  if (compressed.length > MAX_HANDOVER_ARCHIVE_BYTES) {
    throw new Error('Compressed handover bundle exceeds the transfer size limit.');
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
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !parsed.thread) {
    throw new Error('Invalid thread handover bundle.');
  }
  return parsed;
};
