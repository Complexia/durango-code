import { app, dialog, shell } from 'electron';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFileAsync } from './shell-env.js';

// Agent skills are plain directories holding a SKILL.md with YAML frontmatter.
// Durango Code unifies the documented user and project skill roots across
// Claude Code (.claude/skills), Antigravity & Codex (.agents/skills), and
// Antigravity (.agent/skills, ~/.gemini/config/skills, .gemini/skills),
// deduplicating symlinked skills by canonical realpath within each scope.
// "Deactivate" moves a skill's canonical folder and/or provider symlinks into
// each root's sibling `*-disabled` directory so nothing scans them and zero
// dangling symlinks are left behind. Per-provider toggles promote the canonical
// folder cleanly when disabling the provider that hosted it while keeping
// another provider active.
const claudeHomeDirectory = () => path.join(os.homedir(), '.claude');
const agentsHomeDirectory = () => path.join(os.homedir(), '.agents');
const geminiHomeDirectory = () => path.join(os.homedir(), '.gemini');

export const skillsDirectory = () => path.join(claudeHomeDirectory(), 'skills');
export const disabledSkillsDirectory = () => path.join(claudeHomeDirectory(), 'skills-disabled');
export const agentsSkillsDirectory = () => path.join(agentsHomeDirectory(), 'skills');
export const agentsDisabledSkillsDirectory = () => path.join(agentsHomeDirectory(), 'skills-disabled');
export const geminiSkillsDirectory = () => path.join(geminiHomeDirectory(), 'config', 'skills');
export const geminiDisabledSkillsDirectory = () => path.join(geminiHomeDirectory(), 'config', 'skills-disabled');
export const antigravityCliSkillsDirectory = () => path.join(geminiHomeDirectory(), 'antigravity-cli', 'skills');
export const geminiUserSkillsDirectory = () => path.join(geminiHomeDirectory(), 'skills');
export const geminiUserDisabledSkillsDirectory = () => path.join(geminiHomeDirectory(), 'skills-disabled');

const bundledSkillsReceiptPath = () => path.join(claudeHomeDirectory(), '.orion-bundled-skills.json');

const PROVIDER_ORDER = ['claude', 'antigravity', 'codex'];
const VALID_PROVIDERS = new Set(PROVIDER_ORDER);

const ROOT_DISPLAY_LABELS = {
  user: {
    claude: '~/.claude/skills',
    gemini: '~/.gemini/config/skills',
    'antigravity-cli': '~/.gemini/antigravity-cli/skills',
    'gemini-user': '~/.gemini/skills',
    agents: '~/.agents/skills',
  },
  project: {
    claude: '.claude/skills',
    gemini: '.gemini/skills',
    agents: '.agents/skills',
    agent: '.agent/skills',
  },
};

const PROVIDER_DISPLAY_LABELS = {
  claude: 'Claude',
  antigravity: 'Antigravity',
  codex: 'Codex',
};

// Matches Claude Code's documented skill precedence (personal `~/.claude/skills`
// > project `<project>/.claude/skills`), Antigravity's precedence from
// `src/main/antigravity-skills.js` (`~/.gemini/config/skills` >
// `<project>/.gemini/skills` > `~/.gemini/antigravity-cli/skills` >
// `<project>/.agents/skills` > `<project>/.agent/skills` >
// `~/.gemini/skills` > `~/.agents/skills`), and Codex's precedence
// (`<project>/.agents/skills` > `~/.agents/skills`).
const PROVIDER_PRECEDENCE = {
  claude: {
    'user:claude': 1,
    'project:claude': 2,
  },
  antigravity: {
    'user:gemini': 1,
    'project:gemini': 2,
    'user:antigravity-cli': 3,
    'project:agents': 4,
    'project:agent': 5,
    'user:gemini-user': 6,
    'user:agents': 7,
  },
  codex: {
    'project:agents': 1,
    'user:agents': 2,
  },
};

export const managedSkillRoots = () => {
  const home = os.homedir();
  return [
    {
      key: 'claude',
      scope: 'user',
      provider: 'claude',
      providers: ['claude'],
      activeDir: skillsDirectory(),
      disabledDir: disabledSkillsDirectory(),
      baseDir: home,
    },
    {
      key: 'gemini',
      scope: 'user',
      provider: 'antigravity',
      providers: ['antigravity'],
      activeDir: geminiSkillsDirectory(),
      disabledDir: geminiDisabledSkillsDirectory(),
      baseDir: home,
    },
    {
      key: 'gemini-user',
      scope: 'user',
      provider: 'antigravity',
      providers: ['antigravity'],
      activeDir: geminiUserSkillsDirectory(),
      disabledDir: geminiUserDisabledSkillsDirectory(),
      baseDir: home,
    },
    {
      key: 'agents',
      scope: 'user',
      provider: 'antigravity',
      providers: ['antigravity', 'codex'],
      activeDir: agentsSkillsDirectory(),
      disabledDir: agentsDisabledSkillsDirectory(),
      baseDir: home,
    },
  ];
};

export const projectSkillRoots = (projectDir) => {
  const resolved = path.resolve(projectDir);
  return [
    {
      key: 'claude',
      scope: 'project',
      provider: 'claude',
      providers: ['claude'],
      activeDir: path.join(resolved, '.claude', 'skills'),
      disabledDir: path.join(resolved, '.claude', 'skills-disabled'),
      baseDir: resolved,
    },
    {
      key: 'gemini',
      scope: 'project',
      provider: 'antigravity',
      providers: ['antigravity'],
      activeDir: path.join(resolved, '.gemini', 'skills'),
      disabledDir: path.join(resolved, '.gemini', 'skills-disabled'),
      baseDir: resolved,
    },
    {
      key: 'agents',
      scope: 'project',
      provider: 'antigravity',
      providers: ['antigravity', 'codex'],
      activeDir: path.join(resolved, '.agents', 'skills'),
      disabledDir: path.join(resolved, '.agents', 'skills-disabled'),
      baseDir: resolved,
    },
    {
      key: 'agent',
      scope: 'project',
      provider: 'antigravity',
      providers: ['antigravity'],
      activeDir: path.join(resolved, '.agent', 'skills'),
      disabledDir: path.join(resolved, '.agent', 'skills-disabled'),
      baseDir: resolved,
    },
  ];
};

const skillFileName = 'SKILL.md';
const archiveExtensions = new Set(['.zip']);
// Skills are small; these caps only stop a mis-picked folder (a repo, a home
// directory) from being walked or copied wholesale.
const maxTreeEntries = 5000;
const maxSearchDepth = 3;
const maxSymlinkHops = 4;
const maxSkillMetadataBytes = 64 * 1024;

// Serialize filesystem mutations across IPC calls so concurrent toggles,
// imports, and deletes cannot race on destination checks or rollback state.
let skillMutationQueue = Promise.resolve();

export const enqueueSkillMutation = (fn) => {
  const run = skillMutationQueue.then(fn, fn);
  skillMutationQueue = run.catch(() => {});
  return run;
};

const pathExists = async (target) => {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
};

const safeLstat = async (target) => {
  try {
    return await fs.lstat(target);
  } catch {
    return null;
  }
};

const lstatExists = async (target) => Boolean(await safeLstat(target));

const isDirectory = async (target) => {
  try {
    return (await fs.stat(target)).isDirectory();
  } catch {
    return false;
  }
};

export const isPathInside = (target, container) => {
  const resolvedTarget = path.resolve(target);
  const resolvedContainer = path.resolve(container);
  return resolvedTarget === resolvedContainer || resolvedTarget.startsWith(`${resolvedContainer}${path.sep}`);
};

/**
 * Read at most `maxBytes` of a verified regular file so oversized files or
 * special device/FIFO nodes can never hang or exhaust memory while scanning.
 */
const readBoundedUtf8 = async (filePath, maxBytes = maxSkillMetadataBytes) => {
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      const err = new Error(`Expected a regular file at "${filePath}".`);
      err.code = 'EISDIR';
      throw err;
    }
    const bytesToRead = Math.min(stat.size, maxBytes);
    if (bytesToRead <= 0) return '';
    const buffer = Buffer.alloc(bytesToRead);
    let offset = 0;
    while (offset < bytesToRead) {
      const { bytesRead } = await handle.read(buffer, offset, bytesToRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString('utf-8');
  } finally {
    await handle.close().catch(() => {});
  }
};

/**
 * Resolve `directory/SKILL.md` with `fs.realpath`, require it to be a regular
 * file, and — when `canonBaseDir` is provided (project scope or import root) —
 * require the resolved target to stay strictly inside `canonBaseDir`.
 */
export const resolveContainedSkillFile = async (directory, { scope = 'user', canonBaseDir = null } = {}) => {
  const candidate = path.join(directory, skillFileName);
  const realSkillFile = await fs.realpath(candidate).catch(() => null);
  if (!realSkillFile) return { ok: false, reason: 'missing' };
  const stat = await fs.stat(realSkillFile).catch(() => null);
  if (!stat || !stat.isFile()) return { ok: false, reason: 'not-a-file' };
  if (scope === 'project' && canonBaseDir && !isPathInside(realSkillFile, canonBaseDir)) {
    return { ok: false, reason: 'outside-project', realSkillFile };
  }
  return { ok: true, realSkillFile, stat };
};

/**
 * Resolve `targetPath` to its canonical realpath. When the target itself does
 * not exist (for example, a dangling symlink pointing into an active folder
 * whose real directory was moved to `*-disabled`), canonicalize the deepest
 * existing ancestor so symlinked OS prefixes like `/var` -> `/private/var`
 * compare identically.
 */
const canonicalizePath = async (targetPath) => {
  const resolved = path.resolve(targetPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    const tail = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.unshift(path.basename(current));
      current = parent;
      try {
        const realParent = await fs.realpath(current);
        return path.join(realParent, ...tail);
      } catch {
        // Keep walking up.
      }
    }
  }
};

const canonicalizeSlotPath = async (slotPath) => {
  const resolved = path.resolve(slotPath);
  const realParent = await canonicalizePath(path.dirname(resolved));
  return path.join(realParent, path.basename(resolved));
};

/**
 * Validate a project directory for project-scoped skill discovery/mutations.
 * Requires an existing directory path, pins its canonical realpath + inode
 * identity, rejects `$HOME` itself, and (when `allowedProjectDirs` is supplied
 * by the IPC boundary) requires it to match a registered project path.
 */
const validateProjectDir = async (projectDir, { allowedProjectDirs } = {}) => {
  if (typeof projectDir !== 'string') return { ok: false, error: 'Project directory is required.' };
  const trimmed = projectDir.trim();
  if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) {
    return { ok: false, error: 'Project directory must be an absolute path.' };
  }
  const resolved = path.resolve(trimmed);
  let canonicalProjectDir;
  try {
    canonicalProjectDir = await fs.realpath(resolved);
  } catch {
    return { ok: false, error: 'Project directory does not exist.' };
  }
  let stat;
  try {
    stat = await fs.stat(canonicalProjectDir);
  } catch {
    return { ok: false, error: 'Project directory does not exist.' };
  }
  if (!stat.isDirectory()) {
    return { ok: false, error: 'Project path is not a directory.' };
  }
  const canonicalHome = await canonicalizePath(os.homedir());
  if (canonicalProjectDir === canonicalHome) {
    return { ok: false, error: 'Project directory matches your home directory; manage those skills under User scope.' };
  }
  if (Array.isArray(allowedProjectDirs)) {
    const allowedCanonical = new Set();
    for (const candidate of allowedProjectDirs) {
      if (typeof candidate !== 'string' || !candidate.trim()) continue;
      const canon = await fs.realpath(path.resolve(candidate.trim())).catch(() => null);
      if (canon) allowedCanonical.add(canon);
    }
    if (!allowedCanonical.has(canonicalProjectDir)) {
      return { ok: false, error: 'Project directory is not a registered Durango Code project.' };
    }
  }
  return {
    ok: true,
    projectDir: canonicalProjectDir,
    requestedProjectDir: resolved,
    canonicalProjectDir,
    projectIdentity: { dev: stat.dev, ino: stat.ino },
  };
};

/**
 * Re-verify that a pinned project directory has not been swapped/relinked to
 * another filesystem object before performing a destructive write under lock.
 */
const verifyProjectDirIdentity = async (ctx) => {
  if (ctx.scope !== 'project' || !ctx.canonicalProjectDir || !ctx.projectIdentity) return { ok: true };
  try {
    const currentReal = await fs.realpath(ctx.canonicalProjectDir);
    if (currentReal !== ctx.canonicalProjectDir) {
      return { ok: false, error: 'Project directory changed on disk before mutation.' };
    }
    const stat = await fs.stat(currentReal);
    if (!stat.isDirectory() || stat.dev !== ctx.projectIdentity.dev || stat.ino !== ctx.projectIdentity.ino) {
      return { ok: false, error: 'Project directory identity changed on disk before mutation.' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Project directory is no longer available.' };
  }
};

/**
 * Check whether a managed root directory chain below `baseDir` (defaults to
 * `os.homedir()` for user roots, or `projectDir` for project roots) traverses
 * a symlink/junction or resolves outside `baseDir`. Redirected roots are
 * treated as discovery-only so Durango Code never mutates or deletes external
 * directories behind a user-managed dotfiles symlink.
 */
export const isRootRedirected = async (dirPath, baseDir = os.homedir()) => {
  const base = path.resolve(baseDir);
  const resolved = path.resolve(dirPath);
  const rel = path.relative(base, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true;

  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = base;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const stat = await safeLstat(cursor);
    if (!stat) break;
    if (stat.isSymbolicLink()) return true;
  }

  const [canonBase, canonDir] = await Promise.all([canonicalizePath(base), canonicalizePath(resolved)]);
  if (canonDir !== canonBase && !canonDir.startsWith(`${canonBase}${path.sep}`)) return true;
  return false;
};

/**
 * Resolve the physical path of `targetPath`'s parent directory without
 * following a symlink at the leaf itself.
 */
const physicalPathNoFollow = async (targetPath) => {
  const resolved = path.resolve(targetPath);
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);
  if (parent === resolved) return resolved;
  return path.join(await canonicalizePath(parent), base);
};

const readBundledSkillReceipts = async () => {
  try {
    const parsed = JSON.parse(await fs.readFile(bundledSkillsReceiptPath(), 'utf-8'));
    const hashes = {};
    if (parsed?.hashes && typeof parsed.hashes === 'object' && !Array.isArray(parsed.hashes)) {
      for (const [key, value] of Object.entries(parsed.hashes)) {
        if (isSafeSkillId(key) && typeof value === 'string' && value.length > 0) {
          hashes[key] = value;
        }
      }
    }
    return {
      installed: new Set(Array.isArray(parsed?.installed) ? parsed.installed.filter(isSafeSkillId) : []),
      mirrored: new Set(Array.isArray(parsed?.mirrored) ? parsed.mirrored.filter(isSafeSkillId) : []),
      hashes,
      stamp: typeof parsed?.stamp === 'string' && parsed.stamp.length > 0 ? parsed.stamp : null,
      hasFile: true,
    };
  } catch {
    return { installed: new Set(), mirrored: new Set(), hashes: {}, stamp: null, hasFile: false };
  }
};

const writeBundledSkillReceipts = async ({ installed, mirrored, hashes = {}, stamp = null }) => {
  const receipt = bundledSkillsReceiptPath();
  const temporary = `${receipt}.${process.pid}.tmp`;
  await fs.mkdir(path.dirname(receipt), { recursive: true });
  const sortedHashes = {};
  for (const key of Object.keys(hashes).sort()) {
    if (isSafeSkillId(key) && typeof hashes[key] === 'string' && hashes[key].length > 0) {
      sortedHashes[key] = hashes[key];
    }
  }
  const payload = {
    installed: [...installed].sort(),
    mirrored: [...mirrored].sort(),
    hashes: sortedHashes,
    ...(typeof stamp === 'string' && stamp.length > 0 ? { stamp } : {}),
  };
  await fs.writeFile(temporary, JSON.stringify(payload, null, 2));
  await fs.rename(temporary, receipt);
};

/** Directory names only — never a path segment that could escape the roots. */
export const isSafeSkillId = (id) =>
  typeof id === 'string' && id.length > 0 && id !== '.' && id !== '..' && /^[A-Za-z0-9._-]+$/.test(id);

export const sanitizeSkillId = (value) => {
  const slug = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 64);
  return isSafeSkillId(slug) ? slug : '';
};

const shouldSkipHashEntry = (name) =>
  name === '.DS_Store' ||
  name.startsWith('._') ||
  name.startsWith('.orion-') ||
  (name.startsWith('.') && (name.endsWith('.tmp') || name.endsWith('.swp') || name.endsWith('~')));

/**
 * Compute a deterministic SHA-256 hash over a skill directory's sorted relative
 * POSIX file paths and regular file contents (skipping `.DS_Store` and dot-temp
 * files).
 */
export const hashSkillTree = async (dir) => {
  const canonRoot = await fs.realpath(dir).catch(() => null);
  if (!canonRoot) return null;
  const rootStat = await fs.stat(canonRoot).catch(() => null);
  if (!rootStat?.isDirectory()) return null;

  const files = [];
  let count = 0;
  const walk = async (currentDir, relPrefix, depth) => {
    if (depth > 8 || count >= maxTreeEntries) return;
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (count >= maxTreeEntries) return;
      if (shouldSkipHashEntry(entry.name)) continue;
      const fullPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, relPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      count += 1;
      files.push({ relPath, fullPath });
    }
  };

  await walk(canonRoot, '', 0);
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  const hash = crypto.createHash('sha256');
  for (const file of files) {
    const content = await fs.readFile(file.fullPath);
    hash.update(file.relPath, 'utf-8');
    hash.update('\0');
    hash.update(String(content.length));
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
  }
  return hash.digest('hex');
};

const createDirectorySymlink = async (target, linkPath) => {
  await fs.mkdir(path.dirname(linkPath), { recursive: true });
  await fs.symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
};

/**
 * Remove a symlink/junction entry without ever descending into its target.
 */
const removeSymlinkEntry = async (linkPath) => {
  try {
    await fs.unlink(linkPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    // On Windows, removing a directory junction can require rmdir instead of unlink.
    if (process.platform === 'win32' && (error?.code === 'EPERM' || error?.code === 'EISDIR')) {
      const stat = await safeLstat(linkPath);
      if (stat?.isSymbolicLink()) {
        await fs.rmdir(linkPath);
        return;
      }
    }
    throw error;
  }
};

/**
 * Format a managed symlink target. In-project links on POSIX use relative
 * targets so renaming, moving, or cloning the project checkout never breaks or
 * cross-links to the old path. Windows junctions require absolute paths.
 */
const formatManagedSymlinkTarget = (linkPath, canonicalTarget, scope) => {
  if (scope === 'project' && process.platform !== 'win32') {
    return path.relative(path.dirname(linkPath), canonicalTarget);
  }
  return canonicalTarget;
};

/**
 * Atomically replace an existing symlink/junction at `linkPath` with
 * `newTarget`. Uses a recoverable backup-swap on Windows (where renaming over
 * an existing directory junction fails) and as a fallback if direct rename
 * returns EEXIST/EPERM/EISDIR.
 */
export const replaceSymlinkInPlace = async (linkPath, newTarget, { forceBackupSwap = false } = {}) => {
  const dir = path.dirname(linkPath);
  const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tempPath = path.join(dir, `.orion-link-${nonce}`);
  await createDirectorySymlink(newTarget, tempPath);

  const recoverableSwap = async () => {
    const backupPath = path.join(dir, `.orion-link-bak-${nonce}`);
    await fs.rename(linkPath, backupPath);
    try {
      await fs.rename(tempPath, linkPath);
    } catch (swapError) {
      let restoreError = null;
      await fs.rename(backupPath, linkPath).catch((err) => {
        restoreError = err;
      });
      await removeSymlinkEntry(tempPath).catch(() => {});
      if (restoreError) {
        throw new Error(
          `${swapError?.message || String(swapError)} (failed to restore symlink backup ${backupPath}: ${restoreError?.message || String(restoreError)})`
        );
      }
      throw swapError;
    }
    await removeSymlinkEntry(backupPath).catch((cleanupError) => {
      console.error('[skills] failed to remove symlink backup:', backupPath, cleanupError?.message || cleanupError);
    });
  };

  if (process.platform === 'win32' || forceBackupSwap) {
    try {
      await recoverableSwap();
      return;
    } catch (error) {
      await removeSymlinkEntry(tempPath).catch(() => {});
      throw error;
    }
  }

  try {
    await fs.rename(tempPath, linkPath);
  } catch (error) {
    if (error?.code === 'EEXIST' || error?.code === 'EPERM' || error?.code === 'EISDIR') {
      try {
        await recoverableSwap();
        return;
      } catch (swapError) {
        await removeSymlinkEntry(tempPath).catch(() => {});
        throw swapError;
      }
    }
    await removeSymlinkEntry(tempPath).catch(() => {});
    throw error;
  }
};

/**
 * Create a managed symlink in the scope's `.agents/skills/<id>` root pointing
 * to `canonicalTarget` so Antigravity and Codex discover bundled and imported
 * skills automatically. Never clobbers an existing real folder, a symlink
 * pointing elsewhere, or an externally symlinked `.agents/skills`.
 *
 * Returns `{ status: 'created' | 'exists' | 'collision' | 'redirected' | 'error', error? }`.
 */
const ensureAgentsSymlink = async (id, canonicalTarget, roots = managedSkillRoots()) => {
  if (!isSafeSkillId(id)) return { status: 'error', error: 'Invalid skill name.' };
  const agentsRoot = roots.find((root) => root.key === 'agents');
  if (!agentsRoot) return { status: 'error', error: 'No .agents/skills root configured.' };
  const linkDir = agentsRoot.activeDir;
  if (await isRootRedirected(linkDir, agentsRoot.baseDir)) return { status: 'redirected' };
  const linkPath = path.join(linkDir, id);
  const existing = await safeLstat(linkPath);
  if (existing) {
    if (existing.isSymbolicLink() && (await isDirectory(linkPath))) {
      const [existingCanon, expectedCanon] = await Promise.all([
        canonicalizePath(linkPath),
        canonicalizePath(canonicalTarget),
      ]);
      if (existingCanon === expectedCanon) return { status: 'exists' };
    }
    return { status: 'collision' };
  }
  try {
    const linkTarget = formatManagedSymlinkTarget(linkPath, canonicalTarget, agentsRoot.scope);
    await createDirectorySymlink(linkTarget, linkPath);
    return { status: 'created' };
  } catch (error) {
    return { status: 'error', error: error?.message || String(error) };
  }
};

/**
 * When a disabled skill in `.claude/skills-disabled/<id>` is replaced and
 * reactivated at `enabledTarget`, restore any companion symlinks parked in
 * other roots' `*-disabled` directories whose direct target was the replaced
 * disabled entry (or `enabledTarget`), never hijacking an independent alias
 * pointing at an external directory behind a replaced external symlink.
 */
const restoreCompanionDisabledSymlinks = async (enabledTarget, previousTargets = [], roots = managedSkillRoots()) => {
  const warnings = [];
  const canonEnabled = await canonicalizePath(enabledTarget);
  const directMatchSet = new Set([await physicalPathNoFollow(enabledTarget)]);
  for (const prev of previousTargets) {
    if (prev) directMatchSet.add(await physicalPathNoFollow(prev));
  }

  for (const root of roots) {
    if (root.key === 'claude') continue;
    if ((await isRootRedirected(root.activeDir, root.baseDir)) || (await isRootRedirected(root.disabledDir, root.baseDir))) {
      continue;
    }
    let entries;
    try {
      entries = await fs.readdir(root.disabledDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isSymbolicLink() || !isSafeSkillId(entry.name)) continue;
      const disabledLink = path.join(root.disabledDir, entry.name);
      let rawTarget;
      try {
        rawTarget = await fs.readlink(disabledLink);
      } catch {
        continue;
      }
      const logicalTarget = path.resolve(path.dirname(disabledLink), rawTarget);
      const directTarget = await physicalPathNoFollow(logicalTarget);
      if (!directMatchSet.has(directTarget)) continue;

      const activeLink = path.join(root.activeDir, entry.name);
      if (await lstatExists(activeLink)) {
        const activeStat = await safeLstat(activeLink);
        const alreadyPointsHere =
          activeStat?.isSymbolicLink() &&
          (await isDirectory(activeLink)) &&
          (await canonicalizePath(activeLink)) === canonEnabled;
        await removeSymlinkEntry(disabledLink).catch(() => {});
        if (!alreadyPointsHere) {
          warnings.push(`Could not restore link at ${activeLink} because another entry already exists there.`);
        }
        continue;
      }

      const wouldResolve = await canonicalizePath(path.resolve(path.dirname(activeLink), rawTarget));
      const wantsRelative = root.scope === 'project' && process.platform !== 'win32';
      if (wouldResolve !== canonEnabled || (wantsRelative && path.isAbsolute(rawTarget))) {
        const nextTarget =
          wantsRelative || !path.isAbsolute(rawTarget)
            ? path.relative(path.dirname(activeLink), enabledTarget)
            : enabledTarget;
        try {
          await createDirectorySymlink(nextTarget, activeLink);
          await removeSymlinkEntry(disabledLink);
        } catch (error) {
          await removeSymlinkEntry(activeLink).catch(() => {});
          warnings.push(`Could not restore link at ${activeLink}: ${error?.message || String(error)}`);
        }
      } else {
        await movePath(disabledLink, activeLink).catch((error) => {
          warnings.push(`Could not restore link at ${activeLink}: ${error?.message || String(error)}`);
        });
      }
    }
  }
  return warnings;
};

// Assembled by scripts/bundled-skills.mjs from assets/bundled-skills and the
// durango-code CLI package.
export const bundledSkillsSourceRoot = () =>
  app?.isPackaged
    ? path.join(process.resourcesPath, 'bundled-skills')
    : path.join(app.getAppPath(), 'build', 'generated', 'bundled-skills');

const safeBundledSkillsSourceRoot = () => {
  try {
    return bundledSkillsSourceRoot();
  } catch {
    return null;
  }
};

const replaceSkillDirectoryAtomically = async (sourceDir, targetDir) => {
  const parentDir = path.dirname(targetDir);
  const name = path.basename(targetDir);
  await fs.mkdir(parentDir, { recursive: true });
  const stagingRoot = await fs.mkdtemp(path.join(parentDir, '.orion-bundled-update-'));
  let preserveStaging = false;
  try {
    const stagedTarget = path.join(stagingRoot, name);
    await fs.cp(sourceDir, stagedTarget, { recursive: true, dereference: true });
    const hasExisting = await lstatExists(targetDir);
    const backup = path.join(stagingRoot, '.previous');
    if (hasExisting) {
      await fs.rename(targetDir, backup);
    }
    try {
      await fs.rename(stagedTarget, targetDir);
    } catch (error) {
      let replaceError = error;
      if (hasExisting) {
        await fs.rename(backup, targetDir).catch((rollbackError) => {
          preserveStaging = true;
          replaceError = new Error(
            `${error?.message || String(error)} (rollback failed; previous skill remains at ${backup}: ${rollbackError?.message || String(rollbackError)})`
          );
        });
      }
      throw replaceError;
    }
  } finally {
    if (!preserveStaging) {
      await fs.rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
};

const findExistingCanonicalForId = (id, userGroups) => {
  const candidates = userGroups.filter(
    (group) => group.canonicalEntry && group.entries.some((entry) => entry.id === id)
  );
  if (candidates.length === 0) return null;
  const preferred =
    candidates.find((group) => group.canonicalEntry.id === id && group.canonicalEntry.root.key === 'claude') ??
    candidates.find((group) => group.canonicalEntry.id === id) ??
    candidates[0];
  return preferred.canonicalEntry;
};

// Skills the app no longer ships. They were installed switched off.
const retiredBundles = ['andromedus'];

/**
 * Remove a retired skill's leftover copy when it is still switched off and
 * unedited. A copy that is enabled, edited or was never ours stays. Either way
 * its receipts go, so this runs once and the copy that stays is the user's own.
 */
const retireBundledSkill = async (id, receipts, userGroups) => {
  const recordedHash = receipts.hashes[id];
  const enabled = userGroups.some((group) => group.enabled && group.entries.some((entry) => entry.id === id));
  const canonical = findExistingCanonicalForId(id, userGroups);
  if (recordedHash && !enabled && canonical && canonical.id === id) {
    const group = userGroups.find((candidate) => candidate.canonicalEntry === canonical);
    let redirected = false;
    for (const entry of group.entries) {
      if (await isRootRedirected(path.dirname(entry.path), entry.root.baseDir)) redirected = true;
    }
    if (!redirected && (await hashSkillTree(canonical.path)) === recordedHash) {
      for (const entry of group.entries) {
        if (entry.isSymlink) await removeSymlinkEntry(entry.path);
      }
      await fs.rm(canonical.path, { recursive: true, force: true });
    }
  }
  receipts.installed.delete(id);
  receipts.mirrored.delete(id);
  delete receipts.hashes[id];
};

const computeBundledSkillsStamp = async (sourceRoot) => {
  const entries = await fs.readdir(sourceRoot, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const skillEntries = [];
  const hash = crypto.createHash('sha256');
  const appVersion = typeof app?.getVersion === 'function' ? String(app.getVersion() || '') : '';
  hash.update(`v1\0${appVersion}\0${path.resolve(sourceRoot)}\0`);

  const statTree = async (rootDir) => {
    const records = [];
    let count = 0;
    const walk = async (currentDir, relPrefix, depth) => {
      if (depth > 8 || count >= maxTreeEntries) return;
      let dirEntries;
      try {
        dirEntries = await fs.readdir(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      dirEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of dirEntries) {
        if (count >= maxTreeEntries) return;
        if (shouldSkipHashEntry(entry.name)) continue;
        const fullPath = path.join(currentDir, entry.name);
        const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(fullPath, relPath, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        count += 1;
        try {
          const st = await fs.stat(fullPath, { bigint: true });
          records.push(`${relPath}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`);
        } catch {
          records.push(`${relPath}:missing`);
        }
      }
    };
    await walk(rootDir, '', 0);
    return records;
  };

  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeSkillId(entry.name)) continue;
    const source = path.join(sourceRoot, entry.name);
    if (!(await hasSkillFile(source))) continue;
    skillEntries.push({ name: entry.name, source });
    hash.update(`skill:${entry.name}\0`);
    const records = await statTree(source);
    for (const record of records) {
      hash.update(record);
      hash.update('\0');
    }
  }

  return { stamp: hash.digest('hex'), skillEntries };
};

const hasAnyManagedSkillTarget = async (id, roots) => {
  // Fast check primary Claude active/disabled slots first; fall back to other roots.
  for (const root of roots) {
    if ((await lstatExists(path.join(root.activeDir, id))) || (await lstatExists(path.join(root.disabledDir, id)))) {
      return true;
    }
  }
  return false;
};

/**
 * Install first-party skills exactly once. Existing active or inactive skills
 * win, so the Settings toggle is authoritative and deleting a bundled skill
 * does not make it reappear on every launch. On upgrade, existing active
 * bundled skills reconcile a missing `~/.agents/skills/<id>` link once when
 * free (tracked via `mirrored` receipts so intentional unlinking is respected),
 * and unmodified installed bundles auto-update cleanly in place.
 */
export const installBundledSkillsFrom = async (sourceRoot) =>
  enqueueSkillMutation(async () => {
    if (!(await isDirectory(sourceRoot))) return { installed: [], skipped: [] };
    const { stamp: sourceStamp, skillEntries } = await computeBundledSkillsStamp(sourceRoot);
    if (skillEntries.length === 0) return { installed: [], skipped: [] };

    const receipts = await readBundledSkillReceipts();
    const roots = managedSkillRoots();

    // Fast path: when the bundled source stamp matches and every bundled skill
    // is already recorded as installed + mirrored with an existing
    // target directory on disk, skip full root scanning, tree hashing, and
    // redundant receipt rewrites.
    const retired = retiredBundles.filter(
      (id) => receipts.installed.has(id) && !skillEntries.some(({ name }) => name === id)
    );
    if (
      receipts.hasFile &&
      retired.length === 0 &&
      receipts.stamp === sourceStamp &&
      skillEntries.every(({ name }) => receipts.installed.has(name) && receipts.mirrored.has(name))
    ) {
      const targetsExist = await Promise.all(
        skillEntries.map(({ name }) => hasAnyManagedSkillTarget(name, roots))
      );
      if (targetsExist.every(Boolean)) {
        return { installed: [], skipped: skillEntries.map(({ name }) => name) };
      }
    }

    const userGroups = await scanSkillGroups(roots);
    const installed = [];
    const skipped = [];
    const updated = [];
    let mirroredAny = false;
    let receiptsDirty = !receipts.hasFile;
    let hadMirrorError = false;

    const markInstalled = (id) => {
      if (!receipts.installed.has(id)) {
        receipts.installed.add(id);
        receiptsDirty = true;
      }
    };
    const markMirrored = (id) => {
      if (!receipts.mirrored.has(id)) {
        receipts.mirrored.add(id);
        receiptsDirty = true;
      }
    };
    const setRecordedHash = (id, hash) => {
      if (hash && receipts.hashes[id] !== hash) {
        receipts.hashes[id] = hash;
        receiptsDirty = true;
      }
    };

    for (const id of retired) {
      try {
        await retireBundledSkill(id, receipts, userGroups);
        receiptsDirty = true;
      } catch (error) {
        console.error('[skills] failed to retire bundled skill:', id, error?.message || error);
      }
    }

    for (const { name: skillId, source } of skillEntries) {
      const sourceHash = await hashSkillTree(source);
      const active = path.join(skillsDirectory(), skillId);
      const inactive = path.join(disabledSkillsDirectory(), skillId);
      const hasActiveEntry = await lstatExists(active);
      const hasInactiveEntry = await lstatExists(inactive);
      const hasActiveDir = hasActiveEntry && (await isDirectory(active));
      const existingCanonical = findExistingCanonicalForId(skillId, userGroups);

      if (receipts.installed.has(skillId) || hasActiveEntry || hasInactiveEntry || existingCanonical) {
        markInstalled(skillId);
        // Existing active bundled installs that predate Antigravity/Codex linking
        // get a one-time managed `~/.agents/skills/<id>` link when both the active
        // and disabled slots in `~/.agents` are free. Parked or deliberately
        // deleted bundles stay untouched.
        if (!receipts.mirrored.has(skillId)) {
          if (
            hasActiveDir &&
            !(await lstatExists(path.join(agentsSkillsDirectory(), skillId))) &&
            !(await lstatExists(path.join(agentsDisabledSkillsDirectory(), skillId)))
          ) {
            const outcome = await ensureAgentsSymlink(skillId, active);
            if (outcome.status === 'created') {
              mirroredAny = true;
              markMirrored(skillId);
            } else if (outcome.status !== 'error') {
              // Exists, collision, or redirected: don't retry forever.
              // Transient I/O errors stay unrecorded so a later launch can retry.
              markMirrored(skillId);
            } else {
              hadMirrorError = true;
            }
          } else {
            markMirrored(skillId);
          }
        }

        // Auto-update unmodified bundled skills in place while preserving active/disabled
        // state, promoted root location, and all companion symlinks. Skip deleted bundles.
        let didUpdate = false;
        if (
          existingCanonical &&
          sourceHash &&
          !(await isRootRedirected(path.dirname(existingCanonical.path), existingCanonical.root.baseDir))
        ) {
          const diskHash = await hashSkillTree(existingCanonical.path);
          const recordedHash = receipts.hashes[skillId];
          if (!recordedHash) {
            if (diskHash && diskHash === sourceHash) {
              setRecordedHash(skillId, sourceHash);
            }
          } else if (recordedHash !== sourceHash) {
            if (diskHash && diskHash === recordedHash) {
              await replaceSkillDirectoryAtomically(source, existingCanonical.path);
              setRecordedHash(skillId, sourceHash);
              updated.push(skillId);
              didUpdate = true;
            } else if (diskHash && diskHash === sourceHash) {
              setRecordedHash(skillId, sourceHash);
            }
          }
        }

        if (!didUpdate) skipped.push(skillId);
        continue;
      }

      const installDir = skillsDirectory();
      if (await isRootRedirected(installDir)) {
        skipped.push(skillId);
        continue;
      }

      await fs.mkdir(installDir, { recursive: true });
      const staging = await fs.mkdtemp(path.join(installDir, '.orion-bundled-skill-'));
      try {
        const staged = path.join(staging, skillId);
        await fs.cp(source, staged, { recursive: true, dereference: true });
        await fs.rename(staged, active);
        const mirrorOutcome = await ensureAgentsSymlink(skillId, active);
        if (mirrorOutcome.status === 'created') mirroredAny = true;
        markInstalled(skillId);
        if (mirrorOutcome.status !== 'error') {
          markMirrored(skillId);
        } else {
          hadMirrorError = true;
        }
        if (sourceHash) {
          setRecordedHash(skillId, sourceHash);
        }
        installed.push(skillId);
      } finally {
        await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
      }
    }
    if (!hadMirrorError && receipts.stamp !== sourceStamp) {
      receipts.stamp = sourceStamp;
      receiptsDirty = true;
    }
    if (receiptsDirty) {
      await writeBundledSkillReceipts(receipts);
    }
    return {
      installed,
      skipped,
      ...(updated.length ? { updated } : {}),
      ...(mirroredAny ? { mirrored: true } : {}),
    };
  });

/**
 * Reset or update a bundled user-scoped skill to the latest bundled version.
 * Replaces the canonical folder in place across any user root (preserving
 * active/disabled state and symlinks), or installs fresh if previously deleted.
 */
export const updateBundledSkill = async ({ id, sourceRoot } = {}) => {
  if (!isSafeSkillId(id)) return { ok: false, error: 'Invalid skill name.' };
  return enqueueSkillMutation(async () => {
    try {
      const root = sourceRoot ?? bundledSkillsSourceRoot();
      const source = path.join(root, id);
      if (!(await isDirectory(source)) || !(await hasSkillFile(source))) {
        return { ok: false, error: `Bundled skill "${id}" was not found.` };
      }
      const sourceHash = await hashSkillTree(source);
      const receipts = await readBundledSkillReceipts();
      const userGroups = await scanSkillGroups(managedSkillRoots());
      const existingCanonical = findExistingCanonicalForId(id, userGroups);

      if (existingCanonical) {
        if (await isRootRedirected(path.dirname(existingCanonical.path), existingCanonical.root.baseDir)) {
          return {
            ok: false,
            error: `"${id}" lives in a symlinked skills directory and cannot be updated from Durango Code.`,
          };
        }
        await replaceSkillDirectoryAtomically(source, existingCanonical.path);
        receipts.installed.add(id);
        if (sourceHash) receipts.hashes[id] = sourceHash;
        await writeBundledSkillReceipts(receipts);
        return { ok: true, id };
      }

      const installDir = skillsDirectory();
      if (await isRootRedirected(installDir)) {
        return { ok: false, error: 'Target skills directory is symlinked outside its allowed root.' };
      }
      const destination = path.join(installDir, id);
      if (await lstatExists(destination)) {
        return {
          ok: false,
          error: `"${id}" already exists as a symlink or non-managed entry in ${installDir}.`,
        };
      }
      await replaceSkillDirectoryAtomically(source, destination);
      const mirrorOutcome = await ensureAgentsSymlink(id, destination);
      receipts.installed.add(id);
      if (mirrorOutcome.status !== 'error') {
        receipts.mirrored.add(id);
      }
      if (sourceHash) receipts.hashes[id] = sourceHash;
      await writeBundledSkillReceipts(receipts);
      return { ok: true, id };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });
};

export const ensureBundledSkills = async () => installBundledSkillsFrom(bundledSkillsSourceRoot());

export const estimateSkillPromptTokens = (name, description) =>
  Math.ceil((String(name || '').length + String(description || '').length + 24) / 4);

export const analyzeSkillDiagnostics = (rawText, fields = {}, bytes = 0, hasDanglingSymlink = false) => {
  const diagnostics = [];
  const text = String(rawText || '');
  const hasFrontmatter = /^---\r?\n[\s\S]*?\r?\n---/.test(text);
  if (!hasFrontmatter) {
    diagnostics.push({
      level: 'warning',
      code: 'missing-frontmatter',
      message: 'SKILL.md is missing a YAML frontmatter block (--- ... ---).',
    });
  }

  const description = String(fields?.description || '').trim();
  if (!description) {
    diagnostics.push({
      level: 'warning',
      code: 'missing-description',
      message: 'Add a description in frontmatter so agents know when to invoke this skill.',
    });
  } else if (description.length < 15) {
    diagnostics.push({
      level: 'info',
      code: 'short-description',
      message: 'Description is very short; adding trigger keywords helps agents pick this skill accurately.',
    });
  } else if (description.length > 500) {
    diagnostics.push({
      level: 'warning',
      code: 'long-description',
      message: `Description is ${description.length} characters and is injected into every prompt turn.`,
    });
  }

  const skillFileBytes =
    typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : Buffer.byteLength(text, 'utf-8');
  if (skillFileBytes > 32768) {
    diagnostics.push({
      level: 'warning',
      code: 'large-skill-file',
      message: `SKILL.md is ${Math.round(skillFileBytes / 1024)} KB; consider moving detailed references into separate files.`,
    });
  }

  if (hasDanglingSymlink) {
    diagnostics.push({
      level: 'warning',
      code: 'dangling-symlink',
      message: 'One or more provider symlinks for this skill are broken or dangling.',
    });
  }

  return diagnostics;
};

const unquote = (value) => {
  const trimmed = String(value).trim();
  if (trimmed.length >= 2 && /^(['"]).*\1$/s.test(trimmed)) return trimmed.slice(1, -1);
  return trimmed;
};

// Deliberately minimal: SKILL.md frontmatter is a flat map of scalars, and we
// only need name/description/version to render a row. Anything exotic falls
// back to the directory name.
export const parseSkillFrontmatter = (text) => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ''));
  if (!match) return {};
  const fields = {};
  let key = null;
  let blockStyle = null;
  for (const line of match[1].split(/\r?\n/)) {
    if (key && blockStyle && (line.trim() === '' || /^\s/.test(line))) {
      const piece = line.trim();
      fields[key] = fields[key] ? `${fields[key]}${blockStyle === '|' ? '\n' : ' '}${piece}` : piece;
      continue;
    }
    const entry = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (entry) {
      key = entry[1];
      const value = entry[2].trim();
      if (value === '|' || value === '>' || value === '|-' || value === '>-' || value === '|+' || value === '>+') {
        blockStyle = value[0];
        fields[key] = '';
      } else {
        blockStyle = null;
        fields[key] = unquote(value);
      }
      continue;
    }
    // Wrapped continuation of a plain scalar.
    if (key && !blockStyle && /^\s+\S/.test(line)) {
      fields[key] = `${fields[key]} ${line.trim()}`.trim();
    }
  }
  return fields;
};

const measureTree = async (root) => {
  let bytes = 0;
  let files = 0;
  const walk = async (dir, depth) => {
    if (files >= maxTreeEntries || depth > 6) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files >= maxTreeEntries) return;
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(child, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      files += 1;
      try {
        bytes += (await fs.stat(child)).size;
      } catch {
        // A file that vanished mid-walk just doesn't count toward the total.
      }
    }
  };
  await walk(root, 0);
  return { bytes, files };
};

const getCanonicalRoots = async (roots = managedSkillRoots()) =>
  Promise.all(
    roots.map(async (root, index) => ({
      ...root,
      order: index,
      canonActiveDir: await canonicalizePath(root.activeDir),
      canonDisabledDir: await canonicalizePath(root.disabledDir),
      canonBaseDir: await canonicalizePath(root.baseDir),
    }))
  );

/**
 * Map a managed active path to its sibling disabled path (or vice versa) when
 * resolving a symlink whose immediate target has been parked in `*-disabled`.
 */
const findManagedSiblingPath = (canonTarget, canonicalRoots) => {
  const parent = path.dirname(canonTarget);
  const name = path.basename(canonTarget);
  if (!name || name === '.' || name === '..') return null;
  for (const root of canonicalRoots) {
    if (parent === root.canonActiveDir) return path.join(root.disabledDir, name);
    if (parent === root.canonDisabledDir) return path.join(root.activeDir, name);
  }
  return null;
};

/**
 * Resolve a dangling symlink to the canonical realpath of a skill parked in a
 * managed root's sibling `*-disabled` (or active) folder, following up to
 * `maxSymlinkHops` chained symlinks safely without cycles.
 */
const resolveDanglingSymlinkCanonical = async (linkPath, canonicalRoots) => {
  const visited = new Set([path.resolve(linkPath)]);
  let currentLink = linkPath;

  for (let hop = 0; hop < maxSymlinkHops; hop += 1) {
    let rawTarget;
    try {
      rawTarget = await fs.readlink(currentLink);
    } catch {
      return null;
    }
    const logicalTarget = path.resolve(path.dirname(currentLink), rawTarget);
    const canonTarget = await canonicalizePath(logicalTarget);
    const sibling = findManagedSiblingPath(canonTarget, canonicalRoots);
    if (!sibling) return null;

    const siblingResolved = path.resolve(sibling);
    if (visited.has(siblingResolved)) return null;
    visited.add(siblingResolved);

    const siblingLstat = await safeLstat(sibling);
    if (!siblingLstat) return null;

    if (siblingLstat.isSymbolicLink()) {
      const liveReal = await fs.realpath(sibling).catch(() => null);
      if (liveReal) {
        return (await isDirectory(liveReal)) && (await hasSkillFile(liveReal)) ? liveReal : null;
      }
      currentLink = sibling;
      continue;
    }

    if (siblingLstat.isDirectory() && (await hasSkillFile(sibling))) {
      return canonicalizePath(sibling);
    }
    return null;
  }

  return null;
};

const scanRootDirectory = async (root, dir, enabled, canonicalRoots) => {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }

  const found = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(dir, entry.name);

    if (entry.isSymbolicLink()) {
      const liveReal = await fs.realpath(fullPath).catch(() => null);
      if (liveReal) {
        if (!(await isDirectory(liveReal)) || !(await hasSkillFile(liveReal))) continue;
        found.push({
          root,
          id: entry.name,
          path: fullPath,
          enabled,
          isSymlink: true,
          dangling: false,
          canonicalPath: liveReal,
        });
        continue;
      }

      // Dangling symlink: associate it with its sibling disabled/active skill
      // if it points into a managed root, rather than creating a ghost row.
      const parkedCanonical = await resolveDanglingSymlinkCanonical(fullPath, canonicalRoots);
      if (!parkedCanonical) continue;
      found.push({
        root,
        id: entry.name,
        path: fullPath,
        enabled,
        isSymlink: true,
        dangling: true,
        canonicalPath: parkedCanonical,
      });
      continue;
    }

    if (!entry.isDirectory()) continue;
    if (!(await hasSkillFile(fullPath))) continue;
    const canonical = await canonicalizePath(fullPath);
    found.push({
      root,
      id: entry.name,
      path: fullPath,
      enabled,
      isSymlink: false,
      dangling: false,
      canonicalPath: canonical,
    });
  }
  return found;
};

const entryProviders = (entry) => entry.root.providers ?? [entry.root.provider];

const buildProviderStates = (entries) => {
  const states = {};
  for (const provider of PROVIDER_ORDER) {
    const providerEntries = entries.filter((entry) => entryProviders(entry).includes(provider));
    states[provider] = {
      enabled: providerEntries.some((entry) => entry.enabled && !entry.dangling),
      installed: providerEntries.length > 0,
      roots: [...new Set(providerEntries.map((entry) => entry.root.key))],
    };
  }
  return states;
};

const scanSkillGroups = async (roots = managedSkillRoots()) => {
  const canonicalRoots = await getCanonicalRoots(roots);
  const scope = canonicalRoots[0]?.scope ?? 'user';
  const baseDir = canonicalRoots[0]?.baseDir ?? os.homedir();
  const canonBaseDir = canonicalRoots[0]?.canonBaseDir ?? (await canonicalizePath(baseDir));

  const scanTasks = [];
  for (const root of canonicalRoots) {
    scanTasks.push(scanRootDirectory(root, root.activeDir, true, canonicalRoots));
    scanTasks.push(scanRootDirectory(root, root.disabledDir, false, canonicalRoots));
  }
  const perDirResults = await Promise.all(scanTasks);
  const byCanonical = new Map();

  for (const items of perDirResults) {
    for (const item of items) {
      let group = byCanonical.get(item.canonicalPath);
      if (!group) {
        group = { canonicalPath: item.canonicalPath, entries: [] };
        byCanonical.set(item.canonicalPath, group);
      }
      group.entries.push(item);
    }
  }

  const groups = [];
  for (const group of byCanonical.values()) {
    group.entries.sort((a, b) => {
      if (a.isSymlink !== b.isSymlink) return a.isSymlink ? 1 : -1;
      if (a.root.order !== b.root.order) return a.root.order - b.root.order;
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return a.id.localeCompare(b.id);
    });
    const canonicalEntry = group.entries.find((entry) => !entry.isSymlink) ?? null;
    const primaryEntry = canonicalEntry ?? group.entries[0];
    const enabled = group.entries.some((entry) => entry.enabled && !entry.dangling);
    const providerSet = new Set(group.entries.flatMap((entry) => entry.root.providers ?? [entry.root.provider]));
    const providers = PROVIDER_ORDER.filter((provider) => providerSet.has(provider));
    const providerStates = buildProviderStates(group.entries);

    groups.push({
      scope,
      baseDir,
      canonBaseDir,
      canonicalPath: group.canonicalPath,
      canonicalEntry,
      primaryEntry,
      entries: group.entries,
      enabled,
      providers,
      providerStates,
      isExternalSymlink: canonicalEntry === null,
    });
  }

  return groups;
};

const buildSkillEntry = async (group) => {
  const primary = group.primaryEntry;
  const id = primary.id;
  const locations = [...group.entries]
    .sort((a, b) => a.root.order - b.root.order || a.id.localeCompare(b.id))
    .map((entry) => ({
      root: entry.root.key,
      scope: group.scope,
      provider: entry.root.provider,
      providers: entry.root.providers ?? [entry.root.provider],
      id: entry.id,
      path: entry.path,
      enabled: entry.enabled && !entry.dangling,
      isSymlink: entry.isSymlink,
    }));

  const buildReadOnlyOutsideEntry = (reason) => ({
    id,
    name: id,
    description: '',
    version: null,
    license: null,
    path: primary.path,
    canonicalPath: group.canonicalPath,
    skillFile: null,
    readOnly: true,
    readOnlyReason: reason,
    enabled: group.enabled,
    scope: group.scope,
    ...(group.scope === 'project' ? { projectDir: group.baseDir } : {}),
    providers: group.providers,
    providerStates: group.providerStates,
    locations,
    isExternalSymlink: group.isExternalSymlink,
    shadowedBy: [],
    shadows: [],
    conflicts: [],
    promptTokens: 0,
    diagnostics: [],
    bytes: 0,
    files: 0,
    updatedAt: null,
  });

  // Strict containment for project-scoped skills: never read SKILL.md metadata
  // or return an openable `skillFile` if the skill directory or its SKILL.md
  // resolves outside the canonical project directory.
  if (group.scope === 'project' && !isPathInside(group.canonicalPath, group.canonBaseDir)) {
    return buildReadOnlyOutsideEntry('Points outside the project directory.');
  }

  const skillFileCheck = await resolveContainedSkillFile(group.canonicalPath, {
    scope: group.scope,
    canonBaseDir: group.scope === 'project' ? group.canonBaseDir : null,
  });
  if (!skillFileCheck.ok) {
    if (skillFileCheck.reason === 'outside-project') {
      return buildReadOnlyOutsideEntry('SKILL.md points outside the project directory.');
    }
    return null;
  }

  let raw;
  try {
    raw = await readBoundedUtf8(skillFileCheck.realSkillFile);
  } catch {
    return null;
  }
  const fields = parseSkillFrontmatter(raw);
  const stats = await fs.stat(group.canonicalPath).catch(() => null);
  const { bytes, files } = await measureTree(group.canonicalPath);
  const name = String(fields.name || id).trim() || id;
  const description = String(fields.description || '').trim();
  const hasDanglingSymlink = group.entries.some((entry) => entry.dangling);
  const promptTokens = estimateSkillPromptTokens(name, description);
  const diagnostics = analyzeSkillDiagnostics(raw, fields, skillFileCheck.stat?.size, hasDanglingSymlink);

  return {
    id,
    name,
    description,
    version: fields.version ? String(fields.version) : null,
    license: fields.license ? String(fields.license) : null,
    path: primary.path,
    canonicalPath: group.canonicalPath,
    // Canonical verified SKILL.md path handed to the renderer for opening in the Code tab.
    skillFile: skillFileCheck.realSkillFile,
    enabled: group.enabled,
    scope: group.scope,
    ...(group.scope === 'project' ? { projectDir: group.baseDir } : {}),
    providers: group.providers,
    providerStates: group.providerStates,
    locations,
    isExternalSymlink: group.isExternalSymlink,
    shadowedBy: [],
    shadows: [],
    conflicts: [],
    promptTokens,
    diagnostics,
    bytes,
    files,
    updatedAt: stats?.mtime ? stats.mtime.toISOString() : null,
  };
};

/**
 * Scan `~/.gemini/antigravity-cli/skills` as a read-only Antigravity contender
 * so conflict/shadowing detection matches `src/main/antigravity-skills.js`
 * without exposing the CLI's directory for mutation or deletion.
 */
const scanAntigravityCliContenders = async () => {
  const dir = antigravityCliSkillsDirectory();
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const contenders = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(dir, entry.name);
    let canonicalPath;
    if (entry.isSymbolicLink()) {
      canonicalPath = await fs.realpath(fullPath).catch(() => null);
      if (!canonicalPath || !(await isDirectory(canonicalPath))) continue;
    } else if (entry.isDirectory()) {
      canonicalPath = await canonicalizePath(fullPath);
    } else {
      continue;
    }
    const skillFileCheck = await resolveContainedSkillFile(canonicalPath, { scope: 'user' });
    if (!skillFileCheck.ok) continue;
    let raw;
    try {
      raw = await readBoundedUtf8(skillFileCheck.realSkillFile);
    } catch {
      continue;
    }
    const fields = parseSkillFrontmatter(raw);
    const name = String(fields.name || entry.name).trim() || entry.name;
    contenders.push({
      id: entry.name,
      name,
      path: fullPath,
      canonicalPath,
      scope: 'user',
      enabled: true,
      readOnlyContender: true,
      locations: [
        {
          root: 'antigravity-cli',
          scope: 'user',
          provider: 'antigravity',
          id: entry.name,
          path: fullPath,
          enabled: true,
          isSymlink: entry.isSymbolicLink(),
        },
      ],
      shadowedBy: [],
      shadows: [],
      conflicts: [],
    });
  }
  return contenders;
};

const formatRootDisplay = (scope, rootKey) => {
  const base = ROOT_DISPLAY_LABELS[scope]?.[rootKey] || rootKey;
  return scope === 'project' ? `project ${base}` : base;
};

const normalizeSkillCommandName = (skill) =>
  String(skill?.name || skill?.id || '')
    .trim()
    .replace(/^\/+/, '');

const getBestActiveLocationForProvider = (skill, provider) => {
  const ranks = PROVIDER_PRECEDENCE[provider] || {};
  let best = null;
  let bestRank = Infinity;
  for (const loc of skill.locations || []) {
    const locProviders = loc.providers ?? [loc.provider];
    if (!locProviders.includes(provider) || !loc.enabled) continue;
    const rank = ranks[`${loc.scope}:${loc.root}`] ?? 999;
    if (rank < bestRank) {
      bestRank = rank;
      best = loc;
    }
  }
  return best ? { loc: best, rank: bestRank } : null;
};

/**
 * Annotate all discovered skills (across user and project scopes) with
 * structured shadowing (`shadowedBy`, `shadows`) and divergent-copy
 * (`conflicts`) metadata.
 *
 * Precedence follows each provider's actual discovery rules:
 * - Claude: personal `~/.claude/skills` > project `<project>/.claude/skills`
 * - Antigravity: `~/.gemini/config/skills` > `<project>/.gemini/skills` >
 *   `~/.gemini/antigravity-cli/skills` > `<project>/.agents/skills` >
 *   `<project>/.agent/skills` > `~/.gemini/skills` > `~/.agents/skills`
 *
 * Command-name comparison strips leading slashes and is case-sensitive to match
 * `src/main/antigravity-skills.js`.
 */
const annotateSkillConflicts = (skills, readOnlyContenders = []) => {
  const byName = new Map();
  const register = (skill) => {
    skill.shadowedBy = [];
    skill.shadows = [];
    skill.conflicts = [];
    if (skill.readOnly) return;
    const nameKey = normalizeSkillCommandName(skill);
    if (!nameKey) return;
    let bucket = byName.get(nameKey);
    if (!bucket) {
      bucket = [];
      byName.set(nameKey, bucket);
    }
    bucket.push(skill);
  };

  for (const skill of skills) register(skill);
  for (const contender of readOnlyContenders) register(contender);

  for (const bucket of byName.values()) {
    if (bucket.length < 2) continue;

    // Track pairs already related by provider-level shadowing so we don't also
    // emit redundant `divergent` entries for the same pair.
    const shadowedPairs = new Set();
    const pairKey = (a, b) =>
      a.canonicalPath < b.canonicalPath
        ? `${a.scope}:${a.canonicalPath}||${b.scope}:${b.canonicalPath}`
        : `${b.scope}:${b.canonicalPath}||${a.scope}:${a.canonicalPath}`;

    for (const provider of PROVIDER_ORDER) {
      const contenders = [];
      for (const skill of bucket) {
        const best = getBestActiveLocationForProvider(skill, provider);
        if (!best) continue;
        contenders.push({ skill, loc: best.loc, rank: best.rank });
      }
      if (contenders.length < 2) continue;

      contenders.sort((a, b) => a.rank - b.rank || a.skill.path.localeCompare(b.skill.path));
      const winner = contenders[0];
      const winnerLabel = formatRootDisplay(winner.skill.scope, winner.loc.root);
      const providerLabel = PROVIDER_DISPLAY_LABELS[provider] || provider;

      for (let i = 1; i < contenders.length; i += 1) {
        const loser = contenders[i];
        // Identical canonical targets (e.g. a project symlink pointing at a
        // user skill) load the exact same SKILL.md and are not a conflict.
        if (loser.skill.canonicalPath === winner.skill.canonicalPath) continue;

        shadowedPairs.add(pairKey(winner.skill, loser.skill));
        const loserLabel = formatRootDisplay(loser.skill.scope, loser.loc.root);

        const shadowedRef = {
          provider,
          scope: winner.skill.scope,
          root: winner.loc.root,
          id: winner.skill.id,
          name: winner.skill.name,
          path: winner.loc.path,
          canonicalPath: winner.skill.canonicalPath,
          reason: `Overridden by ${winnerLabel} for ${providerLabel}`,
        };
        loser.skill.shadowedBy.push(shadowedRef);
        loser.skill.conflicts.push({ kind: 'shadowed', ...shadowedRef });

        const shadowsRef = {
          provider,
          scope: loser.skill.scope,
          root: loser.loc.root,
          id: loser.skill.id,
          name: loser.skill.name,
          path: loser.loc.path,
          canonicalPath: loser.skill.canonicalPath,
          reason: `Overrides ${loserLabel} for ${providerLabel}`,
        };
        winner.skill.shadows.push(shadowsRef);
        winner.skill.conflicts.push({ kind: 'shadows', ...shadowsRef });
      }
    }

    // Detect divergent active copies across different roots/providers (e.g.
    // separate directories in `.claude/skills` and `.agents/skills` with the
    // same name) that don't already shadow each other within one provider.
    const activeSkills = bucket.filter((skill) => skill.enabled);
    for (let i = 0; i < activeSkills.length; i += 1) {
      for (let j = i + 1; j < activeSkills.length; j += 1) {
        const a = activeSkills[i];
        const b = activeSkills[j];
        if (a.canonicalPath === b.canonicalPath) continue;
        if (shadowedPairs.has(pairKey(a, b))) continue;

        const aLoc = (a.locations || []).find((loc) => loc.enabled) ?? a.locations?.[0];
        const bLoc = (b.locations || []).find((loc) => loc.enabled) ?? b.locations?.[0];
        if (!aLoc || !bLoc) continue;

        const aLabel = formatRootDisplay(a.scope, aLoc.root);
        const bLabel = formatRootDisplay(b.scope, bLoc.root);
        const aProviderLabel = (aLoc.providers ?? [aLoc.provider])
          .map((p) => PROVIDER_DISPLAY_LABELS[p] || p)
          .join(' & ');
        const bProviderLabel = (bLoc.providers ?? [bLoc.provider])
          .map((p) => PROVIDER_DISPLAY_LABELS[p] || p)
          .join(' & ');

        a.conflicts.push({
          kind: 'divergent',
          provider: bLoc.provider,
          scope: b.scope,
          root: bLoc.root,
          id: b.id,
          name: b.name,
          path: bLoc.path,
          canonicalPath: b.canonicalPath,
          reason: `Separate copy in ${bLabel} (${bProviderLabel}); providers load different versions`,
        });
        b.conflicts.push({
          kind: 'divergent',
          provider: aLoc.provider,
          scope: a.scope,
          root: aLoc.root,
          id: a.id,
          name: a.name,
          path: aLoc.path,
          canonicalPath: a.canonicalPath,
          reason: `Separate copy in ${aLabel} (${aProviderLabel}); providers load different versions`,
        });
      }
    }
  }
};

const scanBundledSkillHashes = async (sourceRoot) => {
  const map = new Map();
  if (!sourceRoot || !(await isDirectory(sourceRoot))) return map;
  let entries;
  try {
    entries = await fs.readdir(sourceRoot, { withFileTypes: true });
  } catch {
    return map;
  }
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isDirectory() || !isSafeSkillId(entry.name)) return;
      const source = path.join(sourceRoot, entry.name);
      if (!(await hasSkillFile(source))) return;
      const hash = await hashSkillTree(source).catch(() => null);
      if (hash) map.set(entry.name, hash);
    })
  );
  return map;
};

const lookupSkillUsage = (usageMap, skill) => {
  if (!usageMap) return null;
  const get = (key) => (usageMap instanceof Map ? usageMap.get(key) : usageMap[key]);
  return get(skill.id) ?? get(skill.name) ?? null;
};

export const listSkills = async ({ projectDir, allowedProjectDirs, bundledSourceRoot, usageMap } = {}) => {
  const userRoots = managedSkillRoots();
  const homeDir = os.homedir();
  let validatedProject = null;
  let projectDirError;

  if (typeof projectDir === 'string' && projectDir.trim()) {
    const check = await validateProjectDir(projectDir, { allowedProjectDirs });
    if (check.ok) validatedProject = check;
    else projectDirError = check.error;
  }

  const projRoots = validatedProject ? projectSkillRoots(validatedProject.canonicalProjectDir) : [];
  const effectiveBundledRoot = bundledSourceRoot !== undefined ? bundledSourceRoot : safeBundledSkillsSourceRoot();

  try {
    const [userGroups, projectGroups, antigravityCliContenders, bundledHashes] = await Promise.all([
      scanSkillGroups(userRoots),
      validatedProject ? scanSkillGroups(projRoots) : Promise.resolve([]),
      scanAntigravityCliContenders(),
      scanBundledSkillHashes(effectiveBundledRoot).catch(() => new Map()),
    ]);
    const [builtUser, builtProject] = await Promise.all([
      Promise.all(userGroups.map((group) => buildSkillEntry(group))),
      Promise.all(projectGroups.map((group) => buildSkillEntry(group))),
    ]);

    const sortByName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    const userSkills = builtUser.filter(Boolean).sort(sortByName);
    const projectSkills = builtProject.filter(Boolean).sort(sortByName);

    if (bundledHashes.size > 0) {
      await Promise.all(
        userSkills.map(async (skill) => {
          if (skill.readOnly || skill.isExternalSymlink) return;
          const bundledHash = bundledHashes.get(skill.id);
          if (!bundledHash) return;
          const diskHash = await hashSkillTree(skill.canonicalPath).catch(() => null);
          skill.isBundled = true;
          skill.bundledUpdateAvailable = Boolean(diskHash && diskHash !== bundledHash);
        })
      );
    }

    const allSkills = [...userSkills, ...projectSkills];

    if (usageMap) {
      for (const skill of allSkills) {
        const usage = lookupSkillUsage(usageMap, skill);
        if (usage && typeof usage === 'object') {
          const count = Number(usage.usageCount ?? usage.count ?? 0);
          if (Number.isFinite(count) && count > 0) skill.usageCount = count;
          if (usage.lastUsedAt) skill.lastUsedAt = usage.lastUsedAt;
        }
      }
    }

    annotateSkillConflicts(allSkills, antigravityCliContenders);

    return {
      ok: true,
      skills: allSkills,
      userSkills,
      projectSkills,
      homeDir,
      projectDir: validatedProject ? validatedProject.canonicalProjectDir : null,
      ...(projectDirError ? { projectDirError } : {}),
      skillsPath: skillsDirectory(),
      disabledPath: disabledSkillsDirectory(),
      projectSkillsPath: validatedProject ? path.join(validatedProject.canonicalProjectDir, '.claude', 'skills') : null,
      roots: userRoots.map((root) => ({
        key: root.key,
        scope: 'user',
        provider: root.provider,
        providers: root.providers,
        activePath: root.activeDir,
        disabledPath: root.disabledDir,
      })),
      projectRoots: projRoots.map((root) => ({
        key: root.key,
        scope: 'project',
        provider: root.provider,
        providers: root.providers,
        activePath: root.activeDir,
        disabledPath: root.disabledDir,
      })),
    };
  } catch (error) {
    return {
      ok: false,
      skills: [],
      userSkills: [],
      projectSkills: [],
      homeDir,
      projectDir: validatedProject ? validatedProject.canonicalProjectDir : null,
      ...(projectDirError ? { projectDirError } : {}),
      skillsPath: skillsDirectory(),
      disabledPath: disabledSkillsDirectory(),
      projectSkillsPath: validatedProject ? path.join(validatedProject.canonicalProjectDir, '.claude', 'skills') : null,
      roots: userRoots.map((root) => ({
        key: root.key,
        scope: 'user',
        provider: root.provider,
        providers: root.providers,
        activePath: root.activeDir,
        disabledPath: root.disabledDir,
      })),
      projectRoots: projRoots.map((root) => ({
        key: root.key,
        scope: 'project',
        provider: root.provider,
        providers: root.providers,
        activePath: root.activeDir,
        disabledPath: root.disabledDir,
      })),
      error: error?.message || String(error),
    };
  }
};

const normalizeProjectSkillPath = (skillPath, projectCheck) => {
  if (typeof skillPath !== 'string' || !skillPath || !projectCheck) return skillPath;
  const resolved = path.resolve(skillPath);
  const req = projectCheck.requestedProjectDir;
  const canon = projectCheck.canonicalProjectDir;
  if (req && canon && req !== canon && isPathInside(resolved, req)) {
    return path.join(canon, path.relative(req, resolved));
  }
  return resolved;
};

const matchManagedSlot = (id, skillPath, roots = managedSkillRoots()) => {
  if (!isSafeSkillId(id) || typeof skillPath !== 'string' || !skillPath) return null;
  const resolved = path.resolve(skillPath);
  for (const root of roots) {
    const activeCandidate = path.join(root.activeDir, id);
    if (path.resolve(activeCandidate) === resolved) {
      return { root, directory: activeCandidate, enabled: true };
    }
    const disabledCandidate = path.join(root.disabledDir, id);
    if (path.resolve(disabledCandidate) === resolved) {
      return { root, directory: disabledCandidate, enabled: false };
    }
  }
  return null;
};

/**
 * Resolve which scope + roots an operation targets.
 * - Explicit `scope: 'project'` requires a valid existing `projectDir`.
 * - Explicit `scope: 'user'` targets user roots.
 * - Omitted `scope` infers `'project'` if `projectDir` is provided and either
 *   `skillPath` matches a project root or no `skillPath` was given alongside a
 *   `projectDir`.
 */
export const resolveScopeContext = async ({ scope, projectDir, skillPath, id, allowedProjectDirs } = {}) => {
  if (scope !== undefined && scope !== 'user' && scope !== 'project') {
    return { ok: false, error: 'Invalid skill scope.' };
  }

  if (scope === 'project') {
    const check = await validateProjectDir(projectDir, { allowedProjectDirs });
    if (!check.ok) return { ok: false, error: check.error };
    const normalizedSkillPath = normalizeProjectSkillPath(skillPath, check);
    return {
      ok: true,
      scope: 'project',
      projectDir: check.canonicalProjectDir,
      requestedProjectDir: check.requestedProjectDir,
      canonicalProjectDir: check.canonicalProjectDir,
      projectIdentity: check.projectIdentity,
      baseDir: check.canonicalProjectDir,
      roots: projectSkillRoots(check.canonicalProjectDir),
      normalizedSkillPath,
    };
  }

  if (scope === undefined && typeof projectDir === 'string' && projectDir.trim()) {
    const check = await validateProjectDir(projectDir, { allowedProjectDirs });
    if (!check.ok) return { ok: false, error: check.error };
    const projRoots = projectSkillRoots(check.canonicalProjectDir);
    const normalizedSkillPath = normalizeProjectSkillPath(skillPath, check);
    if (!skillPath || (isSafeSkillId(id) && matchManagedSlot(id, normalizedSkillPath, projRoots))) {
      return {
        ok: true,
        scope: 'project',
        projectDir: check.canonicalProjectDir,
        requestedProjectDir: check.requestedProjectDir,
        canonicalProjectDir: check.canonicalProjectDir,
        projectIdentity: check.projectIdentity,
        baseDir: check.canonicalProjectDir,
        roots: projRoots,
        normalizedSkillPath,
      };
    }
  }

  return {
    ok: true,
    scope: 'user',
    projectDir: null,
    requestedProjectDir: null,
    canonicalProjectDir: null,
    projectIdentity: null,
    baseDir: os.homedir(),
    roots: managedSkillRoots(),
    normalizedSkillPath: skillPath,
  };
};

export const locateSkillDirectory = async ({ id, skillPath, enabled, scope, projectDir, allowedProjectDirs }) => {
  if (!isSafeSkillId(id)) return null;
  const ctx = await resolveScopeContext({ scope, projectDir, skillPath, id, allowedProjectDirs });
  if (!ctx.ok) return null;
  const roots = ctx.roots;
  const effectiveSkillPath = ctx.normalizedSkillPath;

  if (typeof effectiveSkillPath === 'string') {
    const matched = matchManagedSlot(id, effectiveSkillPath, roots);
    if (!matched) return null;
    if (typeof enabled === 'boolean' && matched.enabled !== enabled) return null;
    if (!(await lstatExists(matched.directory))) return null;
    return { directory: matched.directory, enabled: matched.enabled };
  }
  if (typeof enabled === 'boolean') {
    const claudeRoot = roots.find((root) => root.key === 'claude');
    if (claudeRoot) {
      const claudeExpected = path.join(enabled === false ? claudeRoot.disabledDir : claudeRoot.activeDir, id);
      if (await lstatExists(claudeExpected)) return { directory: claudeExpected, enabled: enabled !== false };
    }

    const otherMatches = [];
    for (const root of roots) {
      if (root.key === 'claude') continue;
      const candidate = path.join(enabled === false ? root.disabledDir : root.activeDir, id);
      if (await lstatExists(candidate)) otherMatches.push(candidate);
    }
    if (otherMatches.length === 1) return { directory: otherMatches[0], enabled: enabled !== false };
  }
  // Never guess active-first: duplicate IDs can legitimately exist after a
  // manual filesystem move, and guessing can delete or reveal the wrong row.
  return null;
};

/**
 * Locate a skill for Delete or Reveal. When a validated `skillPath` is given,
 * resolve it directly so mixed-state rows (for example, a parked canonical
 * folder referenced by an active symlink, whose aggregate `enabled` is true)
 * are never rejected by an `enabled` mismatch.
 */
const locateManagedEntry = async ({ id, skillPath, enabled, roots }) => {
  if (!isSafeSkillId(id)) return null;
  if (typeof skillPath === 'string' && skillPath) {
    const matched = matchManagedSlot(id, skillPath, roots);
    if (!matched) return null;
    if (!(await lstatExists(matched.directory))) return null;
    return { directory: matched.directory, enabled: matched.enabled };
  }
  if (typeof enabled === 'boolean') {
    const claudeRoot = roots.find((root) => root.key === 'claude');
    if (claudeRoot) {
      const claudeExpected = path.join(enabled === false ? claudeRoot.disabledDir : claudeRoot.activeDir, id);
      if (await lstatExists(claudeExpected)) return { directory: claudeExpected, enabled: enabled !== false };
    }
    const otherMatches = [];
    for (const root of roots) {
      if (root.key === 'claude') continue;
      const candidate = path.join(enabled === false ? root.disabledDir : root.activeDir, id);
      if (await lstatExists(candidate)) otherMatches.push(candidate);
    }
    if (otherMatches.length === 1) return { directory: otherMatches[0], enabled: enabled !== false };
  }
  return null;
};

export const movePath = async (from, to, { forceExdev = false, _onBeforeRemoveSource } = {}) => {
  await fs.mkdir(path.dirname(to), { recursive: true });
  try {
    if (forceExdev) {
      const simulated = new Error('Simulated cross-device link');
      simulated.code = 'EXDEV';
      throw simulated;
    }
    await fs.rename(from, to);
  } catch (error) {
    // Active and disabled roots are siblings, so EXDEV only happens on unusual
    // mounts/bind-mounts. Preserve symlinks verbatim and journal copy ->
    // quarantine -> publish -> remove phases so partial failures recover cleanly.
    if (error?.code !== 'EXDEV') throw error;
    const stat = await fs.lstat(from);
    if (stat.isSymbolicLink()) {
      const target = await fs.readlink(from);
      await createDirectorySymlink(target, to);
      try {
        await removeSymlinkEntry(from);
      } catch (unlinkError) {
        let rollbackError = null;
        await removeSymlinkEntry(to).catch((err) => {
          rollbackError = err;
          console.error('[skills] EXDEV symlink rollback failed:', err?.message || err);
        });
        if (rollbackError) {
          throw new Error(
            `${unlinkError?.message || String(unlinkError)} (rollback failed for ${to}: ${rollbackError?.message || String(rollbackError)})`
          );
        }
        throw unlinkError;
      }
      return;
    }

    const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const staging = await fs.mkdtemp(path.join(path.dirname(to), '.orion-skill-move-'));
    const fromQuarantine = path.join(path.dirname(from), `.orion-skill-src-${nonce}`);
    const journal = { copied: false, quarantined: false, published: false };
    try {
      // Phase 1: Copy into same-volume staging beside `to`.
      const staged = path.join(staging, path.basename(to));
      await fs.cp(from, staged, { recursive: true, verbatimSymlinks: true });
      journal.copied = true;

      // Phase 2: Atomically quarantine `from` on its own volume before publishing `to`.
      await fs.rename(from, fromQuarantine);
      journal.quarantined = true;

      // Phase 3: Atomically publish `staged` -> `to`.
      await fs.rename(staged, to);
      journal.published = true;

      // Phase 4: Remove the quarantined source copy.
      if (typeof _onBeforeRemoveSource === 'function') {
        await _onBeforeRemoveSource({ from, to, fromQuarantine });
      }
      await fs.rm(fromQuarantine, { recursive: true, force: true });
    } catch (moveError) {
      const rollbackErrors = [];
      if (journal.published) {
        // `to` is complete and `fromQuarantine` may have been partially deleted.
        // Restore `from` from `to` if `from` is absent, then remove `to` and `fromQuarantine`.
        let restored = false;
        if (!(await lstatExists(from))) {
          let restoreStaging = null;
          try {
            restoreStaging = await fs.mkdtemp(path.join(path.dirname(from), '.orion-skill-restore-'));
            const restoredDir = path.join(restoreStaging, path.basename(from));
            await fs.cp(to, restoredDir, { recursive: true, verbatimSymlinks: true });
            await fs.rename(restoredDir, from);
            restored = true;
          } catch (restoreError) {
            rollbackErrors.push(`restore ${from}: ${restoreError?.message || String(restoreError)}`);
            console.error('[skills] EXDEV restore failed:', restoreError?.message || restoreError);
          } finally {
            if (restoreStaging) {
              await fs.rm(restoreStaging, { recursive: true, force: true }).catch(() => {});
            }
          }
        } else {
          restored = true;
        }
        if (restored) {
          await fs.rm(to, { recursive: true, force: true }).catch((rmToError) => {
            rollbackErrors.push(`remove ${to}: ${rmToError?.message || String(rmToError)}`);
            console.error('[skills] EXDEV cleanup of published destination failed:', rmToError?.message || rmToError);
          });
          await fs.rm(fromQuarantine, { recursive: true, force: true }).catch((rmQError) => {
            rollbackErrors.push(`remove ${fromQuarantine}: ${rmQError?.message || String(rmQError)}`);
            console.error('[skills] EXDEV cleanup of quarantine failed:', rmQError?.message || rmQError);
          });
        }
      } else if (journal.quarantined) {
        // `to` was never published; atomically rename `fromQuarantine` back to `from`.
        await fs.rename(fromQuarantine, from).catch((restoreError) => {
          rollbackErrors.push(`restore ${from}: ${restoreError?.message || String(restoreError)}`);
          console.error('[skills] EXDEV quarantine restore failed:', restoreError?.message || restoreError);
        });
      }

      if (rollbackErrors.length > 0) {
        throw new Error(
          `${moveError?.message || String(moveError)} (rollback failed: ${rollbackErrors.join('; ')})`
        );
      }
      throw moveError;
    } finally {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }
};

const parseDesiredProviderOverrides = ({ provider, providers, want }) => {
  const overrides = {};
  let hasPerProvider = false;

  if (provider !== undefined && provider !== null) {
    if (!VALID_PROVIDERS.has(provider)) {
      return { error: `Unknown skill provider "${provider}".` };
    }
    overrides[provider] = want;
    hasPerProvider = true;
  }

  if (providers !== undefined && providers !== null) {
    if (typeof providers !== 'object' || Array.isArray(providers)) {
      return { error: 'Invalid providers map.' };
    }
    for (const [key, value] of Object.entries(providers)) {
      if (!VALID_PROVIDERS.has(key)) {
        return { error: `Unknown skill provider "${key}".` };
      }
      if (typeof value !== 'boolean') {
        return { error: `Invalid enabled value for provider "${key}".` };
      }
      overrides[key] = value;
      hasPerProvider = true;
    }
  }

  if (overrides.antigravity === false && overrides.codex === true) {
    return {
      error: 'Codex shares .agents/skills with Antigravity and cannot be enabled while disabling Antigravity.',
    };
  }

  return { hasPerProvider, overrides };
};

const computeEntryDesiredState = (entry, { hasPerProvider, overrides, want }) => {
  if (!hasPerProvider) return want;
  const providers = entryProviders(entry);
  const overridden = providers.filter((p) => typeof overrides[p] === 'boolean');
  if (overridden.length === 0) {
    return Boolean(entry.enabled && !entry.dangling);
  }
  if (overridden.length === 1) {
    return Boolean(overrides[overridden[0]]);
  }
  // When a shared root (like `.agents/skills` for Antigravity + Codex) has
  // explicit overrides for multiple providers, disable it whenever any of its
  // providers is explicitly turned OFF (e.g. Antigravity ON + Codex OFF).
  return overridden.every((p) => overrides[p]);
};

const computeDesiredState = (group, { hasPerProvider, overrides, want }) => {
  const entryDesired = new Map();
  for (const entry of group.entries) {
    entryDesired.set(entry, computeEntryDesiredState(entry, { hasPerProvider, overrides, want }));
  }
  const desired = {};
  for (const p of PROVIDER_ORDER) {
    if (hasPerProvider && typeof overrides[p] === 'boolean') {
      desired[p] = overrides[p];
    } else if (!hasPerProvider) {
      desired[p] = group.providerStates[p]?.installed ? want : false;
    } else {
      const serving = group.entries.filter((entry) => entryProviders(entry).includes(p));
      desired[p] = serving.some((entry) => entryDesired.get(entry));
    }
  }
  return { desired, entryDesired };
};

const groupNeedsProviderChange = (group, { desired, entryDesired }, hasPerProvider) => {
  for (const p of PROVIDER_ORDER) {
    if (Boolean(group.providerStates[p]?.enabled) !== Boolean(desired[p])) return true;
  }
  // Also repair dangling active symlinks or canonical folders living in the
  // wrong active/disabled root for the desired provider state.
  for (const entry of group.entries) {
    const wantEntry = Boolean(entryDesired.get(entry));
    if (entry.enabled !== wantEntry || (wantEntry && entry.dangling)) return true;
  }
  if (!hasPerProvider && group.canonicalEntry) {
    const wantAny = PROVIDER_ORDER.some((p) => desired[p]);
    if (group.canonicalEntry.enabled !== wantAny) return true;
  }
  return false;
};

const findGroupForToggle = (groups, { id, skillPath, want, hasPerProvider, overrides, roots }) => {
  if (typeof skillPath === 'string' && skillPath) {
    const slot = matchManagedSlot(id, skillPath, roots);
    if (!slot) return { error: 'Invalid skill path.' };
    const resolved = path.resolve(slot.directory);
    const exact = groups.find((group) =>
      group.entries.some((entry) => entry.id === id && path.resolve(entry.path) === resolved)
    );
    if (exact) {
      const plan = computeDesiredState(exact, { hasPerProvider, overrides, want });
      return groupNeedsProviderChange(exact, plan, hasPerProvider)
        ? { group: exact, ...plan }
        : { alreadyInState: true };
    }

    // Idempotent check: already moved to the target sibling slot in the same root
    // (or promoted to another root in the same scope during a per-provider toggle).
    const siblingDir = want ? slot.root.activeDir : slot.root.disabledDir;
    const siblingResolved = path.resolve(path.join(siblingDir, id));
    const already = groups.find((group) =>
      group.entries.some((entry) => entry.id === id && path.resolve(entry.path) === siblingResolved)
    );
    if (already) {
      const plan = computeDesiredState(already, { hasPerProvider, overrides, want });
      if (!groupNeedsProviderChange(already, plan, hasPerProvider)) return { alreadyInState: true };
      return { group: already, ...plan };
    }
    return { error: `"${id}" is no longer installed.` };
  }

  // Legacy `{ id, enabled }` without `skillPath`: resolve the Claude identity
  // FIRST before checking enabled state so an already-enabled Claude skill
  // never falls through to toggling a separate non-Claude skill with the same id.
  const matchingGroups = groups.filter((group) => group.entries.some((entry) => entry.id === id));
  if (matchingGroups.length === 0) return { error: `"${id}" is no longer installed.` };

  const claudeGroups = matchingGroups.filter((group) =>
    group.entries.some((entry) => entry.root.key === 'claude' && entry.id === id)
  );
  if (claudeGroups.length === 1) {
    const plan = computeDesiredState(claudeGroups[0], { hasPerProvider, overrides, want });
    return groupNeedsProviderChange(claudeGroups[0], plan, hasPerProvider)
      ? { group: claudeGroups[0], ...plan }
      : { alreadyInState: true };
  }
  if (claudeGroups.length > 1) {
    const claudeNeedingMove = claudeGroups.find((group) => {
      const plan = computeDesiredState(group, { hasPerProvider, overrides, want });
      return groupNeedsProviderChange(group, plan, hasPerProvider);
    });
    if (!claudeNeedingMove) return { alreadyInState: true };
    return {
      group: claudeNeedingMove,
      ...computeDesiredState(claudeNeedingMove, { hasPerProvider, overrides, want }),
    };
  }

  // No Claude skill matches; allow ID-only toggle only when uniquely unambiguous.
  if (matchingGroups.length === 1) {
    const plan = computeDesiredState(matchingGroups[0], { hasPerProvider, overrides, want });
    return groupNeedsProviderChange(matchingGroups[0], plan, hasPerProvider)
      ? { group: matchingGroups[0], ...plan }
      : { alreadyInState: true };
  }
  return { error: `Multiple skills named "${id}" exist; specify which one to update.` };
};

const defaultRootForProvider = (roots, provider, desired = null) => {
  if (provider === 'claude') return roots.find((root) => root.key === 'claude') ?? null;
  if (provider === 'codex') return roots.find((root) => root.key === 'agents') ?? null;
  if (provider === 'antigravity' && desired?.codex === false) {
    return (
      roots.find((root) => root.key === 'gemini-user') ??
      roots.find((root) => root.key === 'gemini') ??
      roots.find((root) => root.key === 'agent') ??
      null
    );
  }
  return roots.find((root) => root.key === 'agents') ?? roots.find((root) => root.provider === 'antigravity') ?? null;
};

const rootSelectionDesired = (desired, overrides) => ({
  ...desired,
  // Preserve legacy `agents`-first preference unless Codex was explicitly turned OFF.
  codex: typeof overrides?.codex === 'boolean' ? overrides.codex : desired?.codex ? true : undefined,
});

/**
 * Pick the active root + directory name where a managed skill's canonical
 * folder should be promoted when its current hosting provider is disabled
 * while another provider remains enabled.
 */
const choosePromotionTarget = (group, desired, entryDesired, roots) => {
  const enabledProviders = PROVIDER_ORDER.filter((provider) => desired[provider]);
  for (const provider of enabledProviders) {
    const existingEntries = group.entries.filter(
      (entry) => entryProviders(entry).includes(provider) && entryDesired.get(entry)
    );
    // When Antigravity is ON with Codex explicitly OFF, prefer an existing
    // Antigravity-only entry (`gemini-user` / `gemini` / `agent`) instead of `.agents/skills`.
    // Otherwise keep the existing `.agents/skills`-first preference for Antigravity/Codex.
    let preferredEntry = null;
    if (provider === 'antigravity' && desired?.codex === false) {
      preferredEntry =
        existingEntries.find((entry) => entry.root.key === 'gemini-user') ??
        existingEntries.find((entry) => entry.root.key === 'gemini') ??
        existingEntries.find((entry) => entry.root.key === 'agent') ??
        existingEntries.find((entry) => entry.root.key !== 'agents') ??
        null;
    } else if (provider === 'antigravity' || provider === 'codex') {
      preferredEntry = existingEntries.find((entry) => entry.root.key === 'agents') ?? existingEntries[0] ?? null;
    } else {
      preferredEntry = existingEntries[0] ?? null;
    }
    if (preferredEntry) {
      return {
        root: preferredEntry.root,
        id: preferredEntry.id,
        destPath: path.join(preferredEntry.root.activeDir, preferredEntry.id),
      };
    }
    const fallbackRoot = defaultRootForProvider(roots, provider, desired);
    if (fallbackRoot) {
      const fallbackId = group.canonicalEntry?.id || group.primaryEntry.id;
      return {
        root: fallbackRoot,
        id: fallbackId,
        destPath: path.join(fallbackRoot.activeDir, fallbackId),
      };
    }
  }
  return null;
};

const buildSymlinkTarget = (originalTarget, linkPath, canonicalFinalPath, scope = 'user') => {
  if (
    (scope === 'project' && process.platform !== 'win32') ||
    (typeof originalTarget === 'string' && originalTarget && !path.isAbsolute(originalTarget))
  ) {
    return path.relative(path.dirname(linkPath), canonicalFinalPath);
  }
  return canonicalFinalPath;
};

/**
 * Check whether any known project directory has a symlink alias referencing
 * `canonicalPath` (for example, `<project>/.claude/skills/<id>` pointing to a
 * user-scoped skill in `~/.claude/skills/<id>`). Moving or promoting the
 * user-scope canonical folder would strand that project symlink.
 */
const findCrossScopeProjectReference = async (canonicalPath, projectDirs = []) => {
  const seenProjects = new Set();
  for (const candidate of projectDirs) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const check = await validateProjectDir(candidate);
    if (!check.ok || seenProjects.has(check.canonicalProjectDir)) continue;
    seenProjects.add(check.canonicalProjectDir);

    const projRoots = projectSkillRoots(check.canonicalProjectDir);
    let projGroups;
    try {
      projGroups = await scanSkillGroups(projRoots);
    } catch {
      continue;
    }
    for (const projGroup of projGroups) {
      if (projGroup.canonicalPath !== canonicalPath) continue;
      const alias = projGroup.entries.find((entry) => entry.isSymlink);
      if (alias) {
        return { projectDir: check.canonicalProjectDir, aliasPath: alias.path };
      }
    }
  }
  return null;
};

/**
 * Execute a list of transactional filesystem operations with automatic
 * reverse-order rollback if any step or post-condition fails.
 */
const executeTransactionalOps = async (ops, verify, hooks = null) => {
  const completed = [];
  try {
    for (let index = 0; index < ops.length; index += 1) {
      const op = ops[index];
      if (op.kind === 'unlink-symlink') {
        await removeSymlinkEntry(op.path);
      } else if (op.kind === 'create-symlink') {
        await createDirectorySymlink(op.target, op.path);
      } else if (op.kind === 'replace-symlink') {
        await replaceSymlinkInPlace(op.path, op.newTarget);
      } else if (op.kind === 'move-symlink') {
        if (op.retarget) {
          await createDirectorySymlink(op.newTarget, op.to);
          try {
            await removeSymlinkEntry(op.from);
          } catch (unlinkError) {
            await removeSymlinkEntry(op.to).catch((err) => {
              console.error('[skills] retarget symlink rollback failed:', err?.message || err);
            });
            throw unlinkError;
          }
        } else {
          await movePath(op.from, op.to);
        }
      } else if (op.kind === 'move-dir') {
        await movePath(op.from, op.to);
      }
      completed.push(op);
      if (typeof hooks?.afterOp === 'function') {
        await hooks.afterOp(op, index);
      }
    }

    if (typeof verify === 'function') {
      await verify();
    }

    return { ok: true };
  } catch (error) {
    const rollbackErrors = [];
    const recordRollbackError = (label, rbError) => {
      const detail = `${label}: ${rbError?.message || String(rbError)}`;
      rollbackErrors.push(detail);
      console.error('[skills] transactional rollback failed:', detail);
    };

    for (let i = completed.length - 1; i >= 0; i -= 1) {
      const done = completed[i];
      if (done.kind === 'unlink-symlink') {
        await createDirectorySymlink(done.originalTarget, done.path).catch((err) =>
          recordRollbackError(`restore symlink ${done.path}`, err)
        );
      } else if (done.kind === 'create-symlink') {
        await removeSymlinkEntry(done.path).catch((err) =>
          recordRollbackError(`remove symlink ${done.path}`, err)
        );
      } else if (done.kind === 'replace-symlink') {
        await replaceSymlinkInPlace(done.path, done.originalTarget).catch((err) =>
          recordRollbackError(`restore symlink target ${done.path}`, err)
        );
      } else if (done.kind === 'move-symlink') {
        if (done.retarget) {
          await createDirectorySymlink(done.originalTarget, done.from).catch((err) =>
            recordRollbackError(`restore symlink ${done.from}`, err)
          );
          await removeSymlinkEntry(done.to).catch((err) =>
            recordRollbackError(`remove moved symlink ${done.to}`, err)
          );
        } else {
          await movePath(done.to, done.from).catch((err) =>
            recordRollbackError(`move symlink back to ${done.from}`, err)
          );
        }
      } else if (done.kind === 'move-dir') {
        await movePath(done.to, done.from).catch((err) =>
          recordRollbackError(`move directory back to ${done.from}`, err)
        );
      }
    }
    const baseMessage = error?.message || String(error);
    return {
      ok: false,
      error: rollbackErrors.length > 0 ? `${baseMessage} (rollback failed: ${rollbackErrors.join('; ')})` : baseMessage,
    };
  }
};

export const setSkillEnabled = async ({
  id,
  skillPath,
  enabled,
  provider,
  providers,
  scope,
  projectDir,
  allowedProjectDirs,
  knownProjectDirs,
  _testHooks,
}) => {
  if (!isSafeSkillId(id)) return { ok: false, error: 'Invalid skill name.' };
  const want = enabled !== false;
  const parsedProviders = parseDesiredProviderOverrides({ provider, providers, want });
  if (parsedProviders.error) return { ok: false, error: parsedProviders.error };

  return enqueueSkillMutation(async () => {
    try {
      const ctx = await resolveScopeContext({ scope, projectDir, skillPath, id, allowedProjectDirs });
      if (!ctx.ok) return { ok: false, error: ctx.error };

      const idCheck = await verifyProjectDirIdentity(ctx);
      if (!idCheck.ok) return { ok: false, error: idCheck.error };

      const groups = await scanSkillGroups(ctx.roots);
      const resolved = findGroupForToggle(groups, {
        id,
        skillPath: ctx.normalizedSkillPath,
        want,
        hasPerProvider: parsedProviders.hasPerProvider,
        overrides: parsedProviders.overrides,
        roots: ctx.roots,
      });
      if (resolved.alreadyInState) return { ok: true };
      if (resolved.error || !resolved.group) {
        return { ok: false, error: resolved.error || `"${id}" is no longer installed.` };
      }

      const group = resolved.group;
      const desired = resolved.desired;
      const entryDesired = resolved.entryDesired;
      const rootDesired = rootSelectionDesired(desired, parsedProviders.overrides);
      const anyEnabled = PROVIDER_ORDER.some((p) => desired[p]);

      // Strict containment for project-scoped skills: never follow, promote, or
      // link a symlink whose canonical target or SKILL.md escapes the project directory.
      if (ctx.scope === 'project') {
        if (!isPathInside(group.canonicalPath, ctx.canonicalProjectDir)) {
          return {
            ok: false,
            error: `"${id}" points outside the project directory and cannot be modified from Durango Code.`,
          };
        }
        const skillFileCheck = await resolveContainedSkillFile(group.canonicalPath, {
          scope: 'project',
          canonBaseDir: ctx.canonicalProjectDir,
        });
        if (!skillFileCheck.ok) {
          return {
            ok: false,
            error:
              skillFileCheck.reason === 'outside-project'
                ? `"${id}" has a SKILL.md pointing outside the project directory and cannot be modified from Durango Code.`
                : `"${id}" is missing a valid SKILL.md file.`,
          };
        }
      }

      for (const entry of group.entries) {
        if (!isSafeSkillId(entry.id)) {
          return { ok: false, error: `Invalid skill name "${entry.id}".` };
        }
      }

      const canonicalEntry = group.canonicalEntry;
      let canonicalFinalPath = group.canonicalPath;
      let canonicalMove = null;
      let promotionTarget = null;
      let parkOldCanonicalAsSymlink = false;

      if (canonicalEntry) {
        const hostProvider = canonicalEntry.root.provider;
        const hostWant = Boolean(entryDesired.get(canonicalEntry));
        if (!anyEnabled) {
          // Disabling all providers: park canonical directory in its own root's disabledDir.
          canonicalFinalPath = path.join(canonicalEntry.root.disabledDir, canonicalEntry.id);
          if (path.resolve(canonicalEntry.path) !== path.resolve(canonicalFinalPath)) {
            canonicalMove = {
              from: canonicalEntry.path,
              to: canonicalFinalPath,
              fromProvider: hostProvider,
              toProvider: hostProvider,
            };
          }
        } else if (hostWant) {
          // Hosting root wants ON: ensure canonical directory sits in its own activeDir.
          canonicalFinalPath = path.join(canonicalEntry.root.activeDir, canonicalEntry.id);
          if (path.resolve(canonicalEntry.path) !== path.resolve(canonicalFinalPath)) {
            canonicalMove = {
              from: canonicalEntry.path,
              to: canonicalFinalPath,
              fromProvider: hostProvider,
              toProvider: hostProvider,
            };
          }
        } else {
          // Hosting root wants OFF while another provider wants ON:
          // promote canonical directory into an enabled provider's active root
          // so the active provider NEVER gets a dangling symlink.
          promotionTarget = choosePromotionTarget(group, rootDesired, entryDesired, ctx.roots);
          if (!promotionTarget || !isSafeSkillId(promotionTarget.id)) {
            return { ok: false, error: `Could not choose a destination root for "${id}".` };
          }
          canonicalFinalPath = promotionTarget.destPath;
          canonicalMove = {
            from: canonicalEntry.path,
            to: canonicalFinalPath,
            fromProvider: hostProvider,
            toProvider: promotionTarget.root.provider,
          };
          parkOldCanonicalAsSymlink = true;
        }
      }

      // Cross-scope alias protection: before moving or promoting a user-scope
      // canonical directory, check whether any known project has a symlink
      // referencing it so we never strand an active project alias.
      if (ctx.scope === 'user' && canonicalMove) {
        const candidateProjects = [
          projectDir,
          ...(Array.isArray(knownProjectDirs) ? knownProjectDirs : []),
          ...(Array.isArray(allowedProjectDirs) ? allowedProjectDirs : []),
        ].filter(Boolean);
        if (candidateProjects.length > 0) {
          const crossRef = await findCrossScopeProjectReference(group.canonicalPath, candidateProjects);
          if (crossRef) {
            return {
              ok: false,
              error: `Cannot move "${id}" because a project-scoped symlink (${crossRef.aliasPath}) in ${crossRef.projectDir} references its canonical folder. Remove or update the project symlink first.`,
            };
          }
        }
      }

      const canonExpectedTarget = canonicalEntry
        ? await canonicalizeSlotPath(canonicalFinalPath)
        : await canonicalizePath(canonicalFinalPath);
      const ops = [];
      const vacatedPaths = new Set();
      const plannedWritePaths = new Set();
      const symlinksToVerify = [];

      // Phase 1: Move active symlinks of providers turning OFF out of active
      // roots FIRST, so no active root holds a dangling link even transiently.
      const preCanonicalOps = [];
      const promotionUnlinkOps = [];
      const postCanonicalOps = [];

      for (const entry of group.entries) {
        if (!entry.isSymlink) continue;

        const entryWant = Boolean(entryDesired.get(entry));
        const originalTarget = await fs.readlink(entry.path);

        // If canonical is being promoted into this entry's root (whether this
        // entry is currently active at the exact destination OR parked in that
        // root's disabledDir), unlink this symlink so the real directory takes
        // over the root cleanly without duplicate entries.
        if (promotionTarget && entry.root.key === promotionTarget.root.key && entry.id === promotionTarget.id) {
          const unlinkOp = {
            kind: 'unlink-symlink',
            path: entry.path,
            originalTarget,
            root: entry.root,
          };
          if (path.resolve(entry.path) === path.resolve(promotionTarget.destPath)) {
            promotionUnlinkOps.push(unlinkOp);
            vacatedPaths.add(path.resolve(entry.path));
          } else {
            // Parked disabled symlink in the same root we're promoting into.
            postCanonicalOps.push(unlinkOp);
            vacatedPaths.add(path.resolve(entry.path));
          }
          continue;
        }

        const targetDir = entryWant ? entry.root.activeDir : entry.root.disabledDir;
        const to = path.join(targetDir, entry.id);
        const samePath = path.resolve(entry.path) === path.resolve(to);
        const logicalOldTarget = path.resolve(path.dirname(entry.path), originalTarget);
        const logicalTarget = path.resolve(path.dirname(to), originalTarget);
        const wouldResolve = canonicalEntry
          ? await canonicalizeSlotPath(logicalTarget)
          : await canonicalizePath(logicalTarget);
        const chainedInsideManaged = !canonicalEntry && (await isInsideManagedRoots(logicalOldTarget, ctx.roots));
        const needsRetarget =
          wouldResolve !== canonExpectedTarget ||
          (chainedInsideManaged && (await physicalPathNoFollow(logicalOldTarget)) !== group.canonicalPath);
        const newTarget = needsRetarget
          ? buildSymlinkTarget(originalTarget, to, canonicalFinalPath, ctx.scope)
          : originalTarget;

        symlinksToVerify.push(to);

        if (samePath && !needsRetarget) continue;

        if (samePath && needsRetarget) {
          const op = {
            kind: 'replace-symlink',
            path: to,
            originalTarget,
            newTarget,
            root: entry.root,
          };
          postCanonicalOps.push(op);
          continue;
        }

        const op = {
          kind: 'move-symlink',
          from: entry.path,
          to,
          originalTarget,
          newTarget,
          retarget: needsRetarget,
          root: entry.root,
        };
        vacatedPaths.add(path.resolve(entry.path));
        plannedWritePaths.add(path.resolve(to));

        if (!entryWant) {
          // Moving OUT of activeDir -> run BEFORE moving canonical directory!
          preCanonicalOps.push(op);
        } else {
          // Moving INTO activeDir -> run AFTER canonical directory is in place!
          postCanonicalOps.push(op);
        }
      }

      // Phase 2: Canonical directory move (if needed).
      if (canonicalMove) {
        vacatedPaths.add(path.resolve(canonicalMove.from));
        plannedWritePaths.add(path.resolve(canonicalMove.to));
      }

      // Phase 3: Create brand-new symlinks for providers that want ON but have
      // no desired active entry yet in this skill group (and aren't receiving
      // the promoted canonical folder itself).
      const plannedRootKeys = new Set();
      for (const p of PROVIDER_ORDER) {
        if (!desired[p]) continue;
        const alreadyHasProvider =
          group.entries.some((entry) => entryProviders(entry).includes(p) && entryDesired.get(entry)) ||
          (promotionTarget && (promotionTarget.root.providers ?? [promotionTarget.root.provider]).includes(p));
        if (alreadyHasProvider) continue;

        const targetRoot = defaultRootForProvider(ctx.roots, p, rootDesired);
        if (!targetRoot) {
          return { ok: false, error: `No managed root available for provider "${p}".` };
        }
        if (plannedRootKeys.has(targetRoot.key)) continue;
        plannedRootKeys.add(targetRoot.key);
        const linkId = canonicalEntry?.id || group.primaryEntry.id;
        if (!isSafeSkillId(linkId)) return { ok: false, error: `Invalid skill name "${linkId}".` };
        const linkPath = path.join(targetRoot.activeDir, linkId);
        postCanonicalOps.push({
          kind: 'create-symlink',
          path: linkPath,
          target: formatManagedSymlinkTarget(linkPath, canonicalFinalPath, ctx.scope),
          root: targetRoot,
        });
        plannedWritePaths.add(path.resolve(linkPath));
        symlinksToVerify.push(linkPath);
      }

      // Phase 4: When canonical was promoted away from a disabled provider,
      // park a live symlink in that provider's `disabledDir` pointing to the
      // promoted canonical folder (if the slot is free) so the provider stays
      // cleanly associated with the skill and can be re-enabled in one click.
      if (parkOldCanonicalAsSymlink && canonicalEntry) {
        const parkedLinkPath = path.join(canonicalEntry.root.disabledDir, canonicalEntry.id);
        const parkedResolved = path.resolve(parkedLinkPath);
        const slotAlreadyOccupied =
          !vacatedPaths.has(parkedResolved) &&
          !plannedWritePaths.has(parkedResolved) &&
          (await lstatExists(parkedLinkPath));
        const disabledRootRedirected = await isRootRedirected(
          canonicalEntry.root.disabledDir,
          canonicalEntry.root.baseDir
        );
        if (!slotAlreadyOccupied && !disabledRootRedirected) {
          postCanonicalOps.push({
            kind: 'create-symlink',
            path: parkedLinkPath,
            target: formatManagedSymlinkTarget(parkedLinkPath, canonicalFinalPath, ctx.scope),
            root: canonicalEntry.root,
          });
          plannedWritePaths.add(parkedResolved);
          symlinksToVerify.push(parkedLinkPath);
        }
      }

      // Assemble final execution order:
      // 1. Move symlinks out of active roots for providers turning OFF.
      // 2. Unlink symlink at promotion destination (if promoting into an existing symlink).
      // 3. Move canonical folder (if moving/promoting).
      // 4. Move/create/retarget remaining symlinks (now pointing at live canonical).
      ops.push(...preCanonicalOps);
      ops.push(...promotionUnlinkOps);
      if (canonicalMove) {
        ops.push({
          kind: 'move-dir',
          from: canonicalMove.from,
          to: canonicalMove.to,
        });
      }
      ops.push(...postCanonicalOps);

      if (ops.length === 0) return { ok: true };

      // Preflight 1: Refuse to mutate inside any externally-symlinked managed root,
      // and revalidate the pinned project directory identity right before writing.
      const recheckId = await verifyProjectDirIdentity(ctx);
      if (!recheckId.ok) return { ok: false, error: recheckId.error };

      const dirsToCheck = new Set();
      for (const op of ops) {
        if (op.from) dirsToCheck.add(path.dirname(op.from));
        if (op.to) dirsToCheck.add(path.dirname(op.to));
        if (op.path) dirsToCheck.add(path.dirname(op.path));
      }
      for (const dir of dirsToCheck) {
        if (await isRootRedirected(dir, ctx.baseDir)) {
          return {
            ok: false,
            error: `"${id}" lives in a symlinked skills directory and cannot be toggled from Durango Code.`,
          };
        }
      }

      // Preflight 2: Abort before touching disk if any write destination already
      // exists and is NOT being vacated by an earlier op in this transaction.
      const seenVacatedBeforeOp = new Set();
      for (const op of ops) {
        if (op.kind === 'unlink-symlink') {
          seenVacatedBeforeOp.add(path.resolve(op.path));
          continue;
        }
        if (op.kind === 'move-symlink' || op.kind === 'move-dir') {
          const destResolved = path.resolve(op.to);
          if (!seenVacatedBeforeOp.has(destResolved) && (await lstatExists(op.to))) {
            return {
              ok: false,
              error: `Another skill folder named "${path.basename(op.to)}" already exists in ${path.dirname(op.to)}.`,
            };
          }
          seenVacatedBeforeOp.add(path.resolve(op.from));
          continue;
        }
        if (op.kind === 'create-symlink') {
          const destResolved = path.resolve(op.path);
          if (!seenVacatedBeforeOp.has(destResolved) && (await lstatExists(op.path))) {
            return {
              ok: false,
              error: `Another skill folder named "${path.basename(op.path)}" already exists in ${path.dirname(op.path)}.`,
            };
          }
        }
      }

      // Execute atomically with post-condition verification & rollback
      // (zero dangling symlinks in either active or disabled roots).
      const outcome = await executeTransactionalOps(
        ops,
        async () => {
          const expectedReal = await fs.realpath(canonicalFinalPath);
          if (!(await isDirectory(expectedReal)) || !(await hasSkillFile(expectedReal))) {
            throw new Error(`Canonical skill folder "${canonicalFinalPath}" is missing ${skillFileName}.`);
          }
          if (ctx.scope === 'project') {
            if (!isPathInside(expectedReal, ctx.canonicalProjectDir)) {
              throw new Error(`Skill "${id}" resolved outside the project directory.`);
            }
            const sfCheck = await resolveContainedSkillFile(expectedReal, {
              scope: 'project',
              canonBaseDir: ctx.canonicalProjectDir,
            });
            if (!sfCheck.ok) {
              throw new Error(`Skill "${id}" SKILL.md resolved outside the project directory.`);
            }
          }
          for (const linkPath of symlinksToVerify) {
            const actualReal = await fs.realpath(linkPath).catch(() => null);
            if (!actualReal || actualReal !== expectedReal || !(await hasSkillFile(actualReal))) {
              throw new Error(`Toggled symlink "${linkPath}" failed to resolve to "${canonicalFinalPath}".`);
            }
          }
        },
        _testHooks
      );

      if (!outcome.ok) return outcome;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });
};

const isDirectManagedChild = (targetPath, roots = managedSkillRoots()) => {
  const resolved = path.resolve(targetPath);
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);
  if (!isSafeSkillId(base)) return false;
  return roots.some(
    (root) => path.resolve(root.activeDir) === parent || path.resolve(root.disabledDir) === parent
  );
};

const collectSymlinkIdentities = async (linkPaths) => {
  const identities = [];
  for (const linkPath of linkPaths) {
    const stat = await safeLstat(linkPath);
    if (!stat?.isSymbolicLink()) continue;
    const rawTarget = await fs.readlink(linkPath).catch(() => null);
    identities.push({
      path: path.resolve(linkPath),
      dev: stat.dev,
      ino: stat.ino,
      rawTarget,
    });
  }
  identities.sort((a, b) => a.path.localeCompare(b.path));
  return identities;
};

const deleteIdentityMatches = (expected, actual) => {
  if (!expected || !actual) return false;
  if (expected.isSymlinkOnly !== actual.isSymlinkOnly) return false;
  if (expected.canonicalPath !== actual.canonicalPath) return false;
  if (expected.targetDirectory !== actual.targetDirectory) return false;
  if (!expected.isSymlinkOnly) {
    if (!expected.target || !actual.target) return false;
    if (
      expected.target.dev !== actual.target.dev ||
      expected.target.ino !== actual.target.ino ||
      expected.target.skillFileDev !== actual.target.skillFileDev ||
      expected.target.skillFileIno !== actual.target.skillFileIno
    ) {
      return false;
    }
  }
  if (expected.symlinks.length !== actual.symlinks.length) return false;
  for (let i = 0; i < expected.symlinks.length; i += 1) {
    const a = expected.symlinks[i];
    const b = actual.symlinks[i];
    if (a.path !== b.path || a.dev !== b.dev || a.ino !== b.ino || a.rawTarget !== b.rawTarget) {
      return false;
    }
  }
  return true;
};

const resolveDeletePlan = async ({ id, skillPath, enabled, ctx }) => {
  const roots = ctx.roots;
  const located = await locateManagedEntry({ id, skillPath, enabled, roots });
  if (!located) return { error: `"${id}" is no longer installed.` };

  // Never swallow scanning errors: abort safely instead of deleting an
  // unverified directory.
  const groups = await scanSkillGroups(roots);
  const locatedResolved = path.resolve(located.directory);
  const group = groups.find((candidate) =>
    candidate.entries.some((entry) => path.resolve(entry.path) === locatedResolved)
  );

  const locatedStat = await safeLstat(located.directory);
  if (!locatedStat) return { error: `"${id}" is no longer installed.` };

  // Never fall back to `located.directory` for recursive directory deletion
  // when the slot is absent from the skill scan; only allow strictly
  // unlink-only cleanup when the slot itself is a symlink (e.g. a dangling link).
  if (!group) {
    if (!locatedStat.isSymbolicLink()) {
      return {
        error: `"${id}" is not a recognized skill folder and cannot be deleted from Durango Code.`,
      };
    }
    if (!isDirectManagedChild(located.directory, roots) || (await isRootRedirected(path.dirname(located.directory), ctx.baseDir))) {
      return {
        error: `"${id}" lives in a symlinked skills directory and cannot be deleted from Durango Code.`,
      };
    }
    if (ctx.scope === 'project') {
      const rawTarget = await fs.readlink(located.directory).catch(() => null);
      if (rawTarget) {
        const canonTarget = await canonicalizePath(path.resolve(path.dirname(located.directory), rawTarget));
        if (!isPathInside(canonTarget, ctx.canonicalProjectDir)) {
          return {
            error: `"${id}" points outside the project directory and cannot be deleted from Durango Code.`,
          };
        }
      }
    }
    const symlinkPaths = [located.directory];
    const symlinks = await collectSymlinkIdentities(symlinkPaths);
    return {
      located,
      targetDirectory: located.directory,
      isSymlinkOnly: true,
      symlinkPaths,
      touchesAntigravity: false,
      identity: {
        isSymlinkOnly: true,
        canonicalPath: null,
        targetDirectory: path.resolve(located.directory),
        target: null,
        symlinks,
      },
    };
  }

  const canonicalEntry = group.canonicalEntry ?? null;
  const symlinkEntries = group.entries.filter((entry) => entry.isSymlink);
  const touchesAntigravity = Boolean(group.entries.some((entry) => entry.root.provider === 'antigravity'));

  if (!canonicalEntry) {
    // Symlink-only skill group pointing at an external target: unlink-only.
    if (ctx.scope === 'project' && !isPathInside(group.canonicalPath, ctx.canonicalProjectDir)) {
      return {
        error: `"${id}" points outside the project directory and cannot be deleted from Durango Code.`,
      };
    }

    const rawLinks = symlinkEntries.length > 0 ? symlinkEntries.map((entry) => entry.path) : [located.directory];
    const safeLinks = [];
    for (const linkPath of rawLinks) {
      if (!isDirectManagedChild(linkPath, roots)) continue;
      if (await isRootRedirected(path.dirname(linkPath), ctx.baseDir)) continue;
      const stat = await safeLstat(linkPath);
      if (stat?.isSymbolicLink()) safeLinks.push(linkPath);
    }
    if (safeLinks.length === 0) {
      return {
        error: `"${id}" lives in a symlinked skills directory and cannot be deleted from Durango Code.`,
      };
    }
    const symlinks = await collectSymlinkIdentities(safeLinks);
    return {
      located,
      targetDirectory: located.directory,
      isSymlinkOnly: true,
      symlinkPaths: safeLinks,
      touchesAntigravity,
      identity: {
        isSymlinkOnly: true,
        canonicalPath: group.canonicalPath,
        targetDirectory: path.resolve(located.directory),
        target: null,
        symlinks,
      },
    };
  }

  // Discovered real canonical skill directory.
  const targetDirectory = canonicalEntry.path;
  if (!isDirectManagedChild(targetDirectory, roots) || (await isRootRedirected(path.dirname(targetDirectory), ctx.baseDir))) {
    return {
      error: `"${id}" lives in a symlinked skills directory and cannot be deleted from Durango Code.`,
    };
  }

  const targetStat = await safeLstat(targetDirectory);
  if (!targetStat || !targetStat.isDirectory() || targetStat.isSymbolicLink()) {
    return { error: `"${id}" is no longer a valid skill directory.` };
  }

  if (ctx.scope === 'project') {
    const canonTarget = await canonicalizePath(targetDirectory);
    if (!isPathInside(canonTarget, ctx.canonicalProjectDir)) {
      return {
        error: `"${id}" resolves outside the project directory and cannot be deleted from Durango Code.`,
      };
    }
  }

  const companionLinks = [];
  for (const entry of symlinkEntries) {
    if (!isDirectManagedChild(entry.path, roots)) continue;
    if (await isRootRedirected(path.dirname(entry.path), ctx.baseDir)) continue;
    const stat = await safeLstat(entry.path);
    if (stat?.isSymbolicLink()) companionLinks.push(entry.path);
  }

  const skillFileStat = await safeLstat(path.join(targetDirectory, skillFileName));
  const symlinks = await collectSymlinkIdentities(companionLinks);

  return {
    located,
    targetDirectory,
    isSymlinkOnly: false,
    symlinkPaths: companionLinks,
    touchesAntigravity,
    identity: {
      isSymlinkOnly: false,
      canonicalPath: group.canonicalPath,
      targetDirectory: path.resolve(targetDirectory),
      target: {
        dev: targetStat.dev,
        ino: targetStat.ino,
        skillFileDev: skillFileStat?.dev ?? null,
        skillFileIno: skillFileStat?.ino ?? null,
      },
      symlinks,
    },
  };
};

export const deleteSkill = async ({
  window,
  id,
  skillPath,
  enabled,
  confirm = true,
  scope,
  projectDir,
  allowedProjectDirs,
  confirmHandler,
}) => {
  if (!isSafeSkillId(id)) return { ok: false, error: 'Invalid skill name.' };

  const previewCtx = await resolveScopeContext({ scope, projectDir, skillPath, id, allowedProjectDirs });
  if (!previewCtx.ok) return { ok: false, error: previewCtx.error };

  let previewPlan;
  try {
    previewPlan = await resolveDeletePlan({
      id,
      skillPath: previewCtx.normalizedSkillPath,
      enabled,
      ctx: previewCtx,
    });
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
  if (previewPlan.error) return { ok: false, error: previewPlan.error };

  if (confirm) {
    const detailLines = [];
    if (previewPlan.isSymlinkOnly) {
      detailLines.push(...previewPlan.symlinkPaths, '');
      detailLines.push(
        `Only ${previewPlan.symlinkPaths.length === 1 ? 'this symlink' : 'these symlinks'} will be removed; the linked folder itself stays intact.`
      );
    } else if (previewPlan.symlinkPaths.length > 0) {
      detailLines.push(previewPlan.targetDirectory, '');
      detailLines.push(
        `Also unlinks ${previewPlan.symlinkPaths.length} companion ${previewPlan.symlinkPaths.length === 1 ? 'alias' : 'aliases'}:`
      );
      detailLines.push(...previewPlan.symlinkPaths, '');
      detailLines.push(
        'The skill folder is moved to the Trash (or permanently removed if Trash is unavailable), and the listed aliases are unlinked.'
      );
    } else {
      detailLines.push(previewPlan.targetDirectory, '');
      detailLines.push('The folder is moved to the Trash (or permanently removed if Trash is unavailable).');
    }
    const options = {
      type: 'warning',
      buttons: ['Delete', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      message: `Delete the "${id}" skill?`,
      detail: detailLines.join('\n'),
    };
    let approved;
    if (typeof confirmHandler === 'function') {
      approved = Boolean(await confirmHandler({ options, preview: previewPlan }));
    } else {
      const { response } = window
        ? await dialog.showMessageBox(window, options)
        : await dialog.showMessageBox(options);
      approved = response === 0;
    }
    if (!approved) return { ok: true, cancelled: true };
  }

  return enqueueSkillMutation(async () => {
    // Revalidate scope, pinned project identity, target identity, and alias set
    // under the mutation lock so a concurrent replacement while the dialog was
    // open cannot delete a different skill or unexpected aliases.
    const ctx = await resolveScopeContext({ scope, projectDir, skillPath, id, allowedProjectDirs });
    if (!ctx.ok) return { ok: false, error: ctx.error };
    if (
      previewCtx.scope === 'project' &&
      (ctx.canonicalProjectDir !== previewCtx.canonicalProjectDir ||
        ctx.projectIdentity?.dev !== previewCtx.projectIdentity?.dev ||
        ctx.projectIdentity?.ino !== previewCtx.projectIdentity?.ino)
    ) {
      return { ok: false, error: 'Project directory changed on disk while awaiting confirmation. Please try again.' };
    }
    const idCheck = await verifyProjectDirIdentity(ctx);
    if (!idCheck.ok) return { ok: false, error: idCheck.error };

    let plan;
    try {
      plan = await resolveDeletePlan({ id, skillPath: ctx.normalizedSkillPath, enabled, ctx });
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
    if (plan.error) return { ok: false, error: plan.error };

    if (!deleteIdentityMatches(previewPlan.identity, plan.identity)) {
      return {
        ok: false,
        error: `"${id}" changed on disk while awaiting confirmation. Please review and try deleting again.`,
      };
    }

    if (plan.isSymlinkOnly) {
      let removedLinks = 0;
      try {
        for (const linkPath of plan.symlinkPaths) {
          if (!isDirectManagedChild(linkPath, ctx.roots)) continue;
          if (await isRootRedirected(path.dirname(linkPath), ctx.baseDir)) continue;
          const stat = await safeLstat(linkPath);
          if (stat?.isSymbolicLink()) {
            await removeSymlinkEntry(linkPath);
            removedLinks += 1;
          }
        }
        return { ok: true, disposition: 'unlinked', removedLinks };
      } catch (error) {
        return { ok: false, error: error?.message || String(error) };
      }
    }

    // Final non-symlink directory verification right before destructive removal.
    const preRemoveStat = await safeLstat(plan.targetDirectory);
    if (
      !preRemoveStat ||
      !preRemoveStat.isDirectory() ||
      preRemoveStat.isSymbolicLink() ||
      preRemoveStat.dev !== plan.identity.target.dev ||
      preRemoveStat.ino !== plan.identity.target.ino
    ) {
      return {
        ok: false,
        error: `"${id}" changed on disk right before deletion. Please review and try deleting again.`,
      };
    }

    let disposition = 'trashed';
    try {
      // Electron's `shell.trashItem` blocks indefinitely if invoked before the app
      // finishes booting (for example, inside top-level-await Electron test
      // harnesses); fall through to direct removal when not ready.
      if (!app?.isReady?.()) throw new Error('Electron app not ready');
      await shell.trashItem(plan.targetDirectory);
    } catch {
      // Trash can be unavailable (no Finder session, a network volume) — the
      // user asked for the skill to be gone either way.
      try {
        await fs.rm(plan.targetDirectory, { recursive: true, force: true });
        disposition = 'removed';
      } catch (error) {
        return { ok: false, error: error?.message || String(error) };
      }
    }

    // Clean up any companion symlinks across managed roots so zero dangling
    // symlinks are left behind.
    let removedLinks = 0;
    for (const linkPath of plan.symlinkPaths) {
      if (!isDirectManagedChild(linkPath, ctx.roots)) continue;
      if (await isRootRedirected(path.dirname(linkPath), ctx.baseDir)) continue;
      const stat = await safeLstat(linkPath);
      if (!stat?.isSymbolicLink()) continue;
      try {
        await removeSymlinkEntry(linkPath);
        removedLinks += 1;
      } catch {}
    }

    return { ok: true, disposition, removedLinks };
  });
};

export const revealSkill = async ({ id, skillPath, enabled, scope, projectDir, allowedProjectDirs }) => {
  const ctx = await resolveScopeContext({ scope, projectDir, skillPath, id, allowedProjectDirs });
  if (!ctx.ok) return { ok: false, error: ctx.error };
  const located = await locateManagedEntry({ id, skillPath: ctx.normalizedSkillPath, enabled, roots: ctx.roots });
  if (!located) return { ok: false, error: `"${id}" is no longer installed.` };
  if (ctx.scope === 'project') {
    const canonLocated = await canonicalizePath(located.directory);
    if (!isPathInside(canonLocated, ctx.canonicalProjectDir)) {
      return { ok: false, error: `"${id}" resolves outside the project directory.` };
    }
    const skillFileCheck = await resolveContainedSkillFile(canonLocated, {
      scope: 'project',
      canonBaseDir: ctx.canonicalProjectDir,
    });
    if (skillFileCheck.reason === 'outside-project') {
      return { ok: false, error: `"${id}" has a SKILL.md pointing outside the project directory.` };
    }
    shell.showItemInFolder(skillFileCheck.ok ? skillFileCheck.realSkillFile : canonLocated);
    return { ok: true };
  }
  const skillFileCheck = await resolveContainedSkillFile(located.directory, { scope: 'user' });
  shell.showItemInFolder(skillFileCheck.ok ? skillFileCheck.realSkillFile : located.directory);
  return { ok: true };
};

export const openSkillsFolder = async ({ scope = 'user', projectDir, allowedProjectDirs } = {}) => {
  const ctx = await resolveScopeContext({ scope, projectDir, allowedProjectDirs });
  if (!ctx.ok) return { ok: false, error: ctx.error };
  const claudeRoot = ctx.roots.find((root) => root.key === 'claude');
  if (!claudeRoot) return { ok: false, error: 'Could not determine skills directory.' };
  if (await isRootRedirected(claudeRoot.activeDir, claudeRoot.baseDir)) {
    return { ok: false, error: 'Skills directory is symlinked outside its allowed root.' };
  }
  const idCheck = await verifyProjectDirIdentity(ctx);
  if (!idCheck.ok) return { ok: false, error: idCheck.error };
  const target = claudeRoot.activeDir;
  await fs.mkdir(target, { recursive: true });
  const error = await shell.openPath(target);
  return error ? { ok: false, error } : { ok: true };
};

const hasSkillFile = async (directory) => {
  try {
    return (await fs.stat(path.join(directory, skillFileName))).isFile();
  } catch {
    return false;
  }
};

/**
 * Recursively inspect an import source tree before dereferencing/copying it.
 * Rejects escaping symlinks, broken symlinks, circular symlinks/directories,
 * special files (FIFOs/sockets/devices), and oversized trees.
 */
const validateImportSourceTree = async (sourceDirectory) => {
  let canonRoot;
  try {
    canonRoot = await fs.realpath(sourceDirectory);
  } catch {
    return { ok: false, error: 'Source skill folder does not exist.' };
  }
  const rootStat = await fs.stat(canonRoot).catch(() => null);
  if (!rootStat?.isDirectory()) {
    return { ok: false, error: 'Source skill path is not a directory.' };
  }

  let entryCount = 0;
  const walk = async (dir, activeAncestors) => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      throw new Error(`Could not inspect source skill folder: ${error?.message || String(error)}`);
    }

    for (const entry of entries) {
      entryCount += 1;
      if (entryCount > maxTreeEntries) {
        throw new Error(`Source skill folder exceeds the ${maxTreeEntries}-entry limit.`);
      }
      const child = path.join(dir, entry.name);
      const lstat = await fs.lstat(child);
      const relLabel = path.relative(canonRoot, child) || entry.name;

      if (lstat.isSymbolicLink()) {
        let resolvedTarget;
        try {
          resolvedTarget = await fs.realpath(child);
        } catch (error) {
          if (error?.code === 'ELOOP') {
            throw new Error(`Source skill contains a circular symlink ("${relLabel}").`);
          }
          throw new Error(`Source skill contains a broken symlink ("${relLabel}").`);
        }
        if (!isPathInside(resolvedTarget, canonRoot)) {
          throw new Error(`Source skill contains a symlink pointing outside the skill folder ("${relLabel}").`);
        }
        const targetStat = await fs.stat(resolvedTarget);
        if (targetStat.isDirectory()) {
          if (activeAncestors.has(resolvedTarget)) {
            throw new Error(`Source skill contains a circular directory symlink ("${relLabel}").`);
          }
          const nextAncestors = new Set(activeAncestors);
          nextAncestors.add(resolvedTarget);
          await walk(resolvedTarget, nextAncestors);
        } else if (!targetStat.isFile()) {
          throw new Error(`Source skill contains an unsupported file type ("${relLabel}").`);
        }
        continue;
      }

      if (lstat.isDirectory()) {
        const realChild = await fs.realpath(child);
        if (!isPathInside(realChild, canonRoot)) {
          throw new Error(`Source skill subdirectory escapes the skill folder ("${relLabel}").`);
        }
        if (activeAncestors.has(realChild)) {
          throw new Error(`Source skill contains a directory cycle ("${relLabel}").`);
        }
        const nextAncestors = new Set(activeAncestors);
        nextAncestors.add(realChild);
        await walk(realChild, nextAncestors);
        continue;
      }

      if (!lstat.isFile()) {
        throw new Error(`Source skill contains an unsupported file type ("${relLabel}").`);
      }
    }
  };

  try {
    await walk(canonRoot, new Set([canonRoot]));
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }

  const skillFileCheck = await resolveContainedSkillFile(canonRoot, { scope: 'project', canonBaseDir: canonRoot });
  if (!skillFileCheck.ok) {
    return { ok: false, error: 'Source skill folder is missing a valid SKILL.md file.' };
  }

  return { ok: true, canonRoot, skillFile: skillFileCheck.realSkillFile };
};

/**
 * A picked folder can be a skill, a pack of skills, or a repo that holds one
 * somewhere shallow — collect every skill root without descending forever.
 */
export const collectSkillSources = async (directory, depth = 0) => {
  if (await hasSkillFile(directory)) return [directory];
  if (depth >= maxSearchDepth) return [];
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    found.push(...(await collectSkillSources(path.join(directory, entry.name), depth + 1)));
  }
  return found;
};

export const extractArchive = async (archivePath) => {
  const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-skill-'));
  if (process.platform === 'win32') {
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        'Expand-Archive -LiteralPath $env:ORION_SKILL_ARCHIVE -DestinationPath $env:ORION_SKILL_DEST -Force',
      ],
      {
        timeout: 60000,
        env: {
          ...process.env,
          ORION_SKILL_ARCHIVE: archivePath,
          ORION_SKILL_DEST: workingDir,
        },
      }
    );
  } else {
    await execFileAsync('unzip', ['-q', '-o', archivePath, '-d', workingDir], { timeout: 60000 });
  }
  // Zips made in Finder carry a __MACOSX sidecar that looks like a tree of
  // skills to the collector.
  await fs.rm(path.join(workingDir, '__MACOSX'), { recursive: true, force: true });
  return workingDir;
};

const pathWithinRoot = (candidate, root) =>
  candidate === root || candidate.startsWith(`${root}${path.sep}`);

const isInsideManagedRoots = async (target, roots = managedSkillRoots()) => {
  const lexical = path.resolve(target);
  const physical = await physicalPathNoFollow(target);
  const dirs = roots.flatMap((root) => [root.activeDir, root.disabledDir]);
  const physicalRoots = await Promise.all(dirs.map((root) => canonicalizePath(root)));
  return (
    dirs.some((root) => pathWithinRoot(lexical, path.resolve(root))) ||
    physicalRoots.some((root) => pathWithinRoot(physical, root))
  );
};

/**
 * Inspect whether an imported skill `id` already exists in `ctx.roots`
 * (either directly in Claude's active/disabled slot OR promoted to another
 * managed root like `.agents/skills` while Claude keeps a symlink to it).
 * Captures a filesystem identity snapshot for concurrent-conflict verification.
 */
const inspectImportDestination = async (id, ctx, claudeRoot) => {
  const enabledTarget = path.join(claudeRoot.activeDir, id);
  const disabledTarget = path.join(claudeRoot.disabledDir, id);
  const enabledLstat = await safeLstat(enabledTarget);
  const disabledLstat = await safeLstat(disabledTarget);

  const slotPath = enabledLstat ? enabledTarget : disabledLstat ? disabledTarget : null;
  const slotLstat = enabledLstat ?? disabledLstat ?? null;
  if (!slotPath || !slotLstat) {
    return {
      exists: false,
      mode: 'fresh',
      enabledTarget,
      disabledTarget,
      displayPath: null,
      identity: null,
    };
  }

  const slotResolved = path.resolve(slotPath);
  const groups = await scanSkillGroups(ctx.roots);
  const group = groups.find((candidate) =>
    candidate.entries.some((entry) => path.resolve(entry.path) === slotResolved)
  );

  const slotIdentity = {
    slotPath: slotResolved,
    dev: slotLstat.dev,
    ino: slotLstat.ino,
    isSymbolicLink: slotLstat.isSymbolicLink(),
    isDirectory: slotLstat.isDirectory(),
  };

  // Promoted canonical directory in another managed root (e.g. `.agents/skills/<id>`
  // after disabling Claude): replace the canonical folder in place so re-importing
  // never splits the skill into two divergent copies.
  if (
    group?.canonicalEntry &&
    path.resolve(group.canonicalEntry.path) !== path.resolve(enabledTarget) &&
    path.resolve(group.canonicalEntry.path) !== path.resolve(disabledTarget)
  ) {
    const canonLstat = await safeLstat(group.canonicalEntry.path);
    return {
      exists: true,
      mode: 'in-place-canonical',
      enabledTarget,
      disabledTarget,
      displayPath: group.canonicalEntry.path,
      canonicalEntry: group.canonicalEntry,
      group,
      slotPath,
      identity: {
        mode: 'in-place-canonical',
        slot: slotIdentity,
        canonicalPath: group.canonicalPath,
        canonDev: canonLstat?.dev ?? null,
        canonIno: canonLstat?.ino ?? null,
      },
    };
  }

  return {
    exists: true,
    mode: 'claude-slot',
    enabledTarget,
    disabledTarget,
    displayPath: slotPath,
    existingPath: slotPath,
    group: group ?? null,
    identity: {
      mode: 'claude-slot',
      slot: slotIdentity,
      canonicalPath: group?.canonicalPath ?? null,
    },
  };
};

const importIdentityMatches = (a, b) => {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.mode !== b.mode || a.canonicalPath !== b.canonicalPath) return false;
  if (
    a.slot.slotPath !== b.slot.slotPath ||
    a.slot.dev !== b.slot.dev ||
    a.slot.ino !== b.slot.ino ||
    a.slot.isSymbolicLink !== b.slot.isSymbolicLink ||
    a.slot.isDirectory !== b.slot.isDirectory
  ) {
    return false;
  }
  if (a.mode === 'in-place-canonical') {
    if (a.canonDev !== b.canonDev || a.canonIno !== b.canonIno) return false;
  }
  return true;
};

export const installSkillFrom = async (
  sourceDirectory,
  { window, overwriteAll, scope = 'user', projectDir, allowedProjectDirs, confirmHandler, _testHooks } = {}
) => {
  const ctx = await resolveScopeContext({ scope, projectDir, allowedProjectDirs });
  const fallbackName = path.basename(sourceDirectory);

  const sourceCheck = await validateImportSourceTree(sourceDirectory);
  if (!sourceCheck.ok) {
    const fallbackId = sanitizeSkillId(fallbackName) || fallbackName;
    return {
      result: { id: fallbackId, name: fallbackName, status: 'error', error: sourceCheck.error },
      overwriteAll,
    };
  }

  const raw = await readBoundedUtf8(sourceCheck.skillFile).catch(() => '');
  const fields = parseSkillFrontmatter(raw);
  const id = sanitizeSkillId(fields.name) || sanitizeSkillId(fallbackName);
  if (!id) {
    return {
      result: { id: fallbackName, name: fallbackName, status: 'error', error: 'Could not derive a skill folder name.' },
      overwriteAll,
    };
  }
  const name = String(fields.name || id).trim() || id;

  if (!ctx.ok) {
    return { result: { id, name, status: 'error', error: ctx.error }, overwriteAll };
  }

  const claudeRoot = ctx.roots.find((root) => root.key === 'claude');
  if (!claudeRoot) {
    return { result: { id, name, status: 'error', error: 'Could not resolve target skills directory.' }, overwriteAll };
  }

  if (
    (await isRootRedirected(claudeRoot.activeDir, claudeRoot.baseDir)) ||
    (await isRootRedirected(claudeRoot.disabledDir, claudeRoot.baseDir))
  ) {
    return {
      result: {
        id,
        name,
        status: 'error',
        error: 'Target skills directory is symlinked outside its allowed root.',
      },
      overwriteAll,
    };
  }

  if (
    (await isInsideManagedRoots(sourceDirectory, ctx.roots)) ||
    (await isInsideManagedRoots(sourceCheck.canonRoot, ctx.roots))
  ) {
    return { result: { id, name, status: 'skipped', error: 'Already installed.' }, overwriteAll };
  }

  const previewDest = await inspectImportDestination(id, ctx, claudeRoot);

  let nextOverwriteAll = overwriteAll;
  if (previewDest.exists && !overwriteAll) {
    const options = {
      type: 'question',
      buttons: ['Replace', 'Skip'],
      defaultId: 1,
      cancelId: 1,
      message: `"${id}" is already installed.`,
      detail: `${previewDest.displayPath}\n\nReplace it with the version you are importing?`,
      checkboxLabel: 'Apply to every remaining conflict',
      checkboxChecked: false,
    };
    let response;
    let checkboxChecked = false;
    if (typeof confirmHandler === 'function') {
      const outcome = await confirmHandler({ options, preview: previewDest });
      response = outcome === true || outcome?.replace === true ? 0 : 1;
      checkboxChecked = Boolean(outcome?.applyToAll);
    } else {
      const box = window
        ? await dialog.showMessageBox(window, options)
        : await dialog.showMessageBox(options);
      response = box.response;
      checkboxChecked = box.checkboxChecked;
    }
    if (response !== 0) {
      return { result: { id, name, status: 'skipped' }, overwriteAll: nextOverwriteAll };
    }
    if (checkboxChecked) nextOverwriteAll = true;
  }

  if (typeof _testHooks?.beforeLock === 'function') {
    await _testHooks.beforeLock({ id, previewDest });
  }

  const result = await enqueueSkillMutation(async () => {
    const idCheck = await verifyProjectDirIdentity(ctx);
    if (!idCheck.ok) {
      return { id, name, status: 'error', error: idCheck.error };
    }

    if (
      (await isRootRedirected(claudeRoot.activeDir, claudeRoot.baseDir)) ||
      (await isRootRedirected(claudeRoot.disabledDir, claudeRoot.baseDir))
    ) {
      return {
        id,
        name,
        status: 'error',
        error: 'Target skills directory is symlinked outside its allowed root.',
      };
    }

    // Re-validate source tree under lock so symlinks cannot be swapped between
    // preview and `fs.cp(..., { dereference: true })`.
    const lockedSourceCheck = await validateImportSourceTree(sourceDirectory);
    if (!lockedSourceCheck.ok) {
      return { id, name, status: 'error', error: lockedSourceCheck.error };
    }

    const currentDest = await inspectImportDestination(id, ctx, claudeRoot);

    // Concurrent import conflict guard: never silently overwrite a slot that
    // appeared or changed identity after preview unless `overwriteAll` is set.
    if (!overwriteAll) {
      if (!previewDest.exists && currentDest.exists) {
        return {
          id,
          name,
          status: 'error',
          error: `"${id}" appeared in the destination folder while importing. Re-run import to confirm replacing it.`,
        };
      }
      if (previewDest.exists && currentDest.exists && !importIdentityMatches(previewDest.identity, currentDest.identity)) {
        return {
          id,
          name,
          status: 'error',
          error: `"${id}" changed on disk while awaiting confirmation. Re-run import to confirm replacing it.`,
        };
      }
    }

    let stagingRoot = null;
    let backup = null;
    let preserveStaging = false;
    try {
      // Case 1: Existing promoted canonical skill group (e.g. Claude was
      // disabled and canonical moved to `.agents/skills/<id>`). Replace the
      // single canonical folder in place without splitting into two copies.
      if (currentDest.mode === 'in-place-canonical') {
        const canonEntry = currentDest.canonicalEntry;
        const canonParent = path.dirname(canonEntry.path);
        const targetDir = currentDest.group.enabled
          ? canonEntry.path
          : path.join(canonEntry.root.activeDir, canonEntry.id);
        const targetParent = path.dirname(targetDir);

        if (
          (await isRootRedirected(canonParent, ctx.baseDir)) ||
          (await isRootRedirected(targetParent, ctx.baseDir))
        ) {
          return {
            id,
            name,
            status: 'error',
            error: 'Target skills directory is symlinked outside its allowed root.',
          };
        }
        if (ctx.scope === 'project' && !isPathInside(targetDir, ctx.canonicalProjectDir)) {
          return {
            id,
            name,
            status: 'error',
            error: `"${id}" resolves outside the project directory.`,
          };
        }
        if (path.resolve(targetDir) !== path.resolve(canonEntry.path) && (await lstatExists(targetDir))) {
          return {
            id,
            name,
            status: 'error',
            error: `Another skill folder named "${path.basename(targetDir)}" already exists in ${targetParent}.`,
          };
        }

        await fs.mkdir(targetParent, { recursive: true });
        stagingRoot = await fs.mkdtemp(path.join(targetParent, '.orion-skill-import-'));
        const stagedTarget = path.join(stagingRoot, canonEntry.id);
        await fs.cp(lockedSourceCheck.canonRoot, stagedTarget, { recursive: true, dereference: true });

        backup = path.join(stagingRoot, '.previous');
        await fs.rename(canonEntry.path, backup);
        try {
          await fs.rename(stagedTarget, targetDir);
        } catch (error) {
          let installError = error;
          await fs.rename(backup, canonEntry.path).catch((rollbackError) => {
            preserveStaging = true;
            installError = new Error(
              `${error?.message || String(error)} (rollback failed; previous skill remains at ${backup}: ${rollbackError?.message || String(rollbackError)})`
            );
          });
          throw installError;
        }

        const warnings = [];
        if (!currentDest.group.enabled) {
          warnings.push(...(await restoreCompanionDisabledSymlinks(targetDir, [canonEntry.path], ctx.roots)));
        }
        return {
          id,
          name,
          status: 'replaced',
          ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
        };
      }

      // Case 2: Fresh install or Claude-hosted canonical/slot replacement.
      const enabledTarget = currentDest.enabledTarget;
      const disabledTarget = currentDest.disabledTarget;
      const existing = currentDest.exists ? currentDest.existingPath : null;

      await fs.mkdir(claudeRoot.activeDir, { recursive: true });
      stagingRoot = await fs.mkdtemp(path.join(claudeRoot.activeDir, '.orion-skill-import-'));
      const stagedTarget = path.join(stagingRoot, id);
      // Finish the fallible recursive copy before touching the installed skill.
      await fs.cp(lockedSourceCheck.canonRoot, stagedTarget, { recursive: true, dereference: true });
      if (existing) {
        backup = path.join(stagingRoot, '.previous');
        await fs.rename(existing, backup);
      }
      try {
        // Staging lives beside the active root, so this final install is an
        // atomic same-volume rename. Deactivated replacements become active.
        await fs.rename(stagedTarget, enabledTarget);
      } catch (error) {
        let installError = error;
        if (backup) {
          await fs.rename(backup, existing).catch((rollbackError) => {
            preserveStaging = true;
            installError = new Error(
              `${error?.message || String(error)} (rollback failed; previous skill remains at ${backup}: ${rollbackError?.message || String(rollbackError)})`
            );
          });
        }
        throw installError;
      }
      const warnings = [];
      if (existing === disabledTarget) {
        warnings.push(...(await restoreCompanionDisabledSymlinks(enabledTarget, [disabledTarget], ctx.roots)));
      }
      const agentsLabel = ROOT_DISPLAY_LABELS[ctx.scope]?.agents ?? '~/.agents/skills';
      const mirrorOutcome = await ensureAgentsSymlink(id, enabledTarget, ctx.roots);
      if (mirrorOutcome.status === 'collision') {
        warnings.push(
          `Not mirrored to ${agentsLabel}/${id} because another entry with that name already exists there.`
        );
      } else if (mirrorOutcome.status === 'redirected') {
        warnings.push(
          `Not mirrored to ${agentsLabel}/${id} because ${agentsLabel} is an externally symlinked directory.`
        );
      } else if (mirrorOutcome.status === 'error') {
        warnings.push(`Could not mirror to ${agentsLabel}/${id}: ${mirrorOutcome.error}`);
      }
      return {
        id,
        name,
        status: existing ? 'replaced' : 'imported',
        ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
      };
    } catch (error) {
      return { id, name, status: 'error', error: error?.message || String(error) };
    } finally {
      if (stagingRoot && !preserveStaging) {
        await fs.rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
      }
    }
  });

  return { result, overwriteAll: nextOverwriteAll };
};

export const skillPickerOptions = (platform, kind = null) => {
  const base = {
    title: 'Import skills',
    buttonLabel: 'Import',
  };
  if (platform === 'darwin') {
    return {
      ...base,
      properties: ['openFile', 'openDirectory', 'multiSelections'],
      filters: [{ name: 'Skills', extensions: ['md', 'zip'] }],
    };
  }
  if (kind === 'directory') return { ...base, properties: ['openDirectory', 'multiSelections'] };
  return {
    ...base,
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Skills', extensions: ['md', 'zip'] }],
  };
};

const pickSkillPaths = async (window) => {
  let kind = null;
  if (process.platform !== 'darwin') {
    const chooser = {
      type: 'question',
      buttons: ['Files or archives', 'Folder', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      message: 'What would you like to import?',
      detail: 'Choose SKILL.md or .zip files, or choose a folder containing one or more skills.',
    };
    const { response } = window
      ? await dialog.showMessageBox(window, chooser)
      : await dialog.showMessageBox(chooser);
    if (response === 2) return null;
    kind = response === 1 ? 'directory' : 'file';
  }
  const options = skillPickerOptions(process.platform, kind);
  const picked = window
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options);
  return picked.canceled || picked.filePaths.length === 0 ? null : picked.filePaths;
};

/**
 * Import skills from folders, SKILL.md files, or .zip archives into user or
 * project scope. With no `paths`, the user picks them; a picked SKILL.md
 * imports its whole folder so bundled references come along.
 */
export const importSkills = async ({ window, paths, scope = 'user', projectDir, allowedProjectDirs } = {}) => {
  const ctx = await resolveScopeContext({ scope, projectDir, allowedProjectDirs });
  if (!ctx.ok) return { ok: false, results: [], error: ctx.error };

  let selected = Array.isArray(paths) ? paths.filter((entry) => typeof entry === 'string' && entry) : [];
  if (selected.length === 0) {
    const pickedPaths = await pickSkillPaths(window);
    if (!pickedPaths) return { ok: true, cancelled: true, results: [] };
    selected = pickedPaths;
  }

  const temporaryDirectories = [];
  const sources = [];
  const results = [];
  try {
    for (const entry of selected) {
      if (await isDirectory(entry)) {
        const found = await collectSkillSources(entry);
        if (found.length === 0) {
          results.push({
            id: path.basename(entry),
            name: path.basename(entry),
            status: 'error',
            error: 'No SKILL.md found in that folder.',
          });
          continue;
        }
        sources.push(...found);
        continue;
      }

      const extension = path.extname(entry).toLowerCase();
      if (archiveExtensions.has(extension)) {
        try {
          const extracted = await extractArchive(entry);
          temporaryDirectories.push(extracted);
          const found = await collectSkillSources(extracted);
          if (found.length === 0) {
            results.push({
              id: path.basename(entry),
              name: path.basename(entry),
              status: 'error',
              error: 'No SKILL.md found in that archive.',
            });
            continue;
          }
          sources.push(...found);
        } catch (error) {
          results.push({
            id: path.basename(entry),
            name: path.basename(entry),
            status: 'error',
            error: `Could not unpack the archive: ${error?.message || String(error)}`,
          });
        }
        continue;
      }

      if (path.basename(entry).toLowerCase() === skillFileName.toLowerCase()) {
        // Import the folder around it so references/ and scripts/ come too.
        sources.push(path.dirname(entry));
        continue;
      }

      results.push({
        id: path.basename(entry),
        name: path.basename(entry),
        status: 'error',
        error: 'Pick a skill folder, its SKILL.md, or a .zip archive.',
      });
    }

    const seen = new Set();
    let overwriteAll = false;
    for (const source of sources) {
      const key = path.resolve(source);
      if (seen.has(key)) continue;
      seen.add(key);
      const outcome = await installSkillFrom(source, {
        window,
        overwriteAll,
        scope,
        projectDir: ctx.canonicalProjectDir ?? projectDir,
        allowedProjectDirs,
      });
      overwriteAll = outcome.overwriteAll;
      results.push(outcome.result);
    }
  } finally {
    await Promise.all(
      temporaryDirectories.map((directory) => fs.rm(directory, { recursive: true, force: true }).catch(() => {}))
    );
  }

  return { ok: true, results };
};
