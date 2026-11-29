import { app, dialog, shell } from 'electron';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFileAsync } from './shell-env.js';

// Agent skills are plain directories holding a SKILL.md with YAML frontmatter.
// Durango Code unifies the documented user and project skill roots across
// Claude Code (.claude/skills) and Antigravity (.agents/skills, .agent/skills,
// ~/.gemini/config/skills, .gemini/skills), deduplicating symlinked skills by
// canonical realpath within each scope.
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
export const geminiUserSkillsDirectory = () => path.join(geminiHomeDirectory(), 'skills');
export const geminiUserDisabledSkillsDirectory = () => path.join(geminiHomeDirectory(), 'skills-disabled');

const bundledSkillsReceiptPath = () => path.join(claudeHomeDirectory(), '.orion-bundled-skills.json');

const PROVIDER_ORDER = ['claude', 'antigravity'];
const VALID_PROVIDERS = new Set(PROVIDER_ORDER);

const ROOT_DISPLAY_LABELS = {
  user: {
    claude: '~/.claude/skills',
    gemini: '~/.gemini/config/skills',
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
};

// Matches Claude Code precedence (project > user) and Antigravity precedence
// from `src/main/antigravity-skills.js` (`~/.gemini/config/skills` >
// `<project>/.gemini/skills` > `<project>/.agents/skills` >
// `<project>/.agent/skills` > `~/.gemini/skills` > `~/.agents/skills`).
const PROVIDER_PRECEDENCE = {
  claude: {
    'project:claude': 1,
    'user:claude': 2,
  },
  antigravity: {
    'user:gemini': 1,
    'project:gemini': 2,
    'project:agents': 3,
    'project:agent': 4,
    'user:gemini-user': 5,
    'user:agents': 6,
  },
};

export const managedSkillRoots = () => {
  const home = os.homedir();
  return [
    {
      key: 'claude',
      scope: 'user',
      provider: 'claude',
      activeDir: skillsDirectory(),
      disabledDir: disabledSkillsDirectory(),
      baseDir: home,
    },
    {
      key: 'gemini',
      scope: 'user',
      provider: 'antigravity',
      activeDir: geminiSkillsDirectory(),
      disabledDir: geminiDisabledSkillsDirectory(),
      baseDir: home,
    },
    {
      key: 'gemini-user',
      scope: 'user',
      provider: 'antigravity',
      activeDir: geminiUserSkillsDirectory(),
      disabledDir: geminiUserDisabledSkillsDirectory(),
      baseDir: home,
    },
    {
      key: 'agents',
      scope: 'user',
      provider: 'antigravity',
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
      activeDir: path.join(resolved, '.claude', 'skills'),
      disabledDir: path.join(resolved, '.claude', 'skills-disabled'),
      baseDir: resolved,
    },
    {
      key: 'gemini',
      scope: 'project',
      provider: 'antigravity',
      activeDir: path.join(resolved, '.gemini', 'skills'),
      disabledDir: path.join(resolved, '.gemini', 'skills-disabled'),
      baseDir: resolved,
    },
    {
      key: 'agents',
      scope: 'project',
      provider: 'antigravity',
      activeDir: path.join(resolved, '.agents', 'skills'),
      disabledDir: path.join(resolved, '.agents', 'skills-disabled'),
      baseDir: resolved,
    },
    {
      key: 'agent',
      scope: 'project',
      provider: 'antigravity',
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

// Serialize filesystem mutations across IPC calls so concurrent toggles,
// imports, and deletes cannot race on destination checks or rollback state.
let skillMutationQueue = Promise.resolve();

const enqueueSkillMutation = (fn) => {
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

const isPathInside = (target, container) => {
  const resolvedTarget = path.resolve(target);
  const resolvedContainer = path.resolve(container);
  return resolvedTarget === resolvedContainer || resolvedTarget.startsWith(`${resolvedContainer}${path.sep}`);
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
 * Requires an existing directory path and rejects `$HOME` itself so project
 * roots never alias user roots.
 */
const validateProjectDir = async (projectDir) => {
  if (typeof projectDir !== 'string') return { ok: false, error: 'Project directory is required.' };
  const trimmed = projectDir.trim();
  if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) {
    return { ok: false, error: 'Project directory must be an absolute path.' };
  }
  const resolved = path.resolve(trimmed);
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    return { ok: false, error: 'Project directory does not exist.' };
  }
  if (!stat.isDirectory()) {
    return { ok: false, error: 'Project path is not a directory.' };
  }
  const [canonicalProjectDir, canonicalHome] = await Promise.all([
    canonicalizePath(resolved),
    canonicalizePath(os.homedir()),
  ]);
  if (canonicalProjectDir === canonicalHome) {
    return { ok: false, error: 'Project directory matches your home directory; manage those skills under User scope.' };
  }
  return { ok: true, projectDir: resolved, canonicalProjectDir };
};

/**
 * Check whether a managed root directory chain below `baseDir` (defaults to
 * `os.homedir()` for user roots, or `projectDir` for project roots) traverses
 * a symlink/junction or resolves outside `baseDir`. Redirected roots are
 * treated as discovery-only so Durango Code never mutates or deletes external
 * directories behind a user-managed dotfiles symlink.
 */
const isRootRedirected = async (dirPath, baseDir = os.homedir()) => {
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

const readBundledSkillReceipts = async () => {
  try {
    const parsed = JSON.parse(await fs.readFile(bundledSkillsReceiptPath(), 'utf-8'));
    return new Set(Array.isArray(parsed?.installed) ? parsed.installed.filter(isSafeSkillId) : []);
  } catch {
    return new Set();
  }
};

const writeBundledSkillReceipts = async (installed) => {
  const receipt = bundledSkillsReceiptPath();
  const temporary = `${receipt}.${process.pid}.tmp`;
  await fs.mkdir(path.dirname(receipt), { recursive: true });
  await fs.writeFile(temporary, JSON.stringify({ installed: [...installed].sort() }, null, 2));
  await fs.rename(temporary, receipt);
};

/** Directory names only — never a path segment that could escape the roots. */
const isSafeSkillId = (id) =>
  typeof id === 'string' && id.length > 0 && id !== '.' && id !== '..' && /^[A-Za-z0-9._-]+$/.test(id);

const sanitizeSkillId = (value) => {
  const slug = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 64);
  return isSafeSkillId(slug) ? slug : '';
};

const createDirectorySymlink = async (target, linkPath) => {
  await fs.mkdir(path.dirname(linkPath), { recursive: true });
  await fs.symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
};

/**
 * Atomically replace an existing symlink at `linkPath` with `newTarget`.
 */
const replaceSymlinkInPlace = async (linkPath, newTarget) => {
  const dir = path.dirname(linkPath);
  const tempPath = path.join(dir, `.orion-link-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await createDirectorySymlink(newTarget, tempPath);
  try {
    await fs.rename(tempPath, linkPath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
};

/**
 * Create a managed symlink in the scope's `.agents/skills/<id>` root pointing
 * to `canonicalTarget` so Antigravity discovers bundled and imported skills
 * automatically. Never clobbers an existing real folder, a symlink pointing
 * elsewhere, or an externally symlinked `.agents/skills`.
 */
const ensureAgentsSymlink = async (id, canonicalTarget, roots = managedSkillRoots()) => {
  if (!isSafeSkillId(id)) return false;
  const agentsRoot = roots.find((root) => root.key === 'agents');
  if (!agentsRoot) return false;
  if (await isRootRedirected(agentsRoot.activeDir, agentsRoot.baseDir)) return false;
  const linkPath = path.join(agentsRoot.activeDir, id);
  const existing = await safeLstat(linkPath);
  if (existing) return false;
  try {
    await createDirectorySymlink(canonicalTarget, linkPath);
    return true;
  } catch {
    return false;
  }
};

/**
 * When a disabled skill in `.claude/skills-disabled/<id>` is replaced and
 * reactivated at `enabledTarget`, restore any companion symlinks parked in
 * other roots' `*-disabled` directories back into their active roots if their
 * active slot is free, retargeting links that pointed into `skills-disabled`.
 */
const restoreCompanionDisabledSymlinks = async (enabledTarget, previousTargets = [], roots = managedSkillRoots()) => {
  const canonEnabled = await canonicalizePath(enabledTarget);
  const matchSet = new Set([canonEnabled]);
  for (const prev of previousTargets) {
    if (prev) matchSet.add(await canonicalizePath(prev));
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
      const canonTarget = await canonicalizePath(logicalTarget);
      if (!matchSet.has(canonTarget)) continue;

      const activeLink = path.join(root.activeDir, entry.name);
      if (await lstatExists(activeLink)) continue;

      const wouldResolve = await canonicalizePath(path.resolve(path.dirname(activeLink), rawTarget));
      if (wouldResolve !== canonEnabled) {
        const nextTarget = path.isAbsolute(rawTarget)
          ? enabledTarget
          : path.relative(path.dirname(activeLink), enabledTarget);
        try {
          await createDirectorySymlink(nextTarget, activeLink);
          await fs.unlink(disabledLink);
        } catch {
          await fs.unlink(activeLink).catch(() => {});
        }
      } else {
        await movePath(disabledLink, activeLink).catch(() => {});
      }
    }
  }
};

/**
 * Install first-party skills exactly once. Existing active or inactive skills
 * win, so the Settings toggle is authoritative and deleting a bundled skill
 * does not make it reappear on every launch. On upgrade, existing active
 * bundled skills reconcile a missing `~/.agents/skills/<id>` link when free.
 */
export const installBundledSkillsFrom = async (sourceRoot) =>
  enqueueSkillMutation(async () => {
    if (!(await isDirectory(sourceRoot))) return { installed: [], skipped: [] };
    const receipts = await readBundledSkillReceipts();
    const installed = [];
    const skipped = [];
    const entries = await fs.readdir(sourceRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !isSafeSkillId(entry.name)) continue;
      const source = path.join(sourceRoot, entry.name);
      if (!(await hasSkillFile(source))) continue;

      const active = path.join(skillsDirectory(), entry.name);
      const inactive = path.join(disabledSkillsDirectory(), entry.name);
      const hasActive = await pathExists(active);
      const hasInactive = await pathExists(inactive);
      if (receipts.has(entry.name) || hasActive || hasInactive) {
        // Existing active bundled installs that predate Antigravity linking get
        // a managed `~/.agents/skills/<id>` link when both the active and
        // disabled slots in `~/.agents` are free. Parked or deliberately deleted
        // bundles stay untouched.
        if (hasActive && !(await lstatExists(path.join(agentsDisabledSkillsDirectory(), entry.name)))) {
          await ensureAgentsSymlink(entry.name, active);
        }
        receipts.add(entry.name);
        skipped.push(entry.name);
        continue;
      }

      if (await isRootRedirected(skillsDirectory())) {
        skipped.push(entry.name);
        continue;
      }

      await fs.mkdir(skillsDirectory(), { recursive: true });
      const staging = await fs.mkdtemp(path.join(skillsDirectory(), '.orion-bundled-skill-'));
      try {
        const staged = path.join(staging, entry.name);
        await fs.cp(source, staged, { recursive: true, dereference: true });
        await fs.rename(staged, active);
        await ensureAgentsSymlink(entry.name, active);
        receipts.add(entry.name);
        installed.push(entry.name);
      } finally {
        await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
      }
    }
    await writeBundledSkillReceipts(receipts);
    return { installed, skipped };
  });

export const ensureBundledSkills = async () => {
  const sourceRoot = app.isPackaged
    ? path.join(process.resourcesPath, 'bundled-skills')
    : path.join(app.getAppPath(), 'assets', 'bundled-skills');
  return installBundledSkillsFrom(sourceRoot);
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

const buildProviderStates = (entries) => {
  const states = {};
  for (const provider of PROVIDER_ORDER) {
    const providerEntries = entries.filter((entry) => entry.root.provider === provider);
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
    const providerSet = new Set(group.entries.map((entry) => entry.root.provider));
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
    });
  }

  return groups;
};

const buildSkillEntry = async (group) => {
  let raw;
  try {
    raw = await fs.readFile(path.join(group.canonicalPath, skillFileName), 'utf-8');
  } catch {
    return null;
  }
  const fields = parseSkillFrontmatter(raw);
  const stats = await fs.stat(group.canonicalPath).catch(() => null);
  const { bytes, files } = await measureTree(group.canonicalPath);
  const primary = group.primaryEntry;
  const id = primary.id;
  const locations = [...group.entries]
    .sort((a, b) => a.root.order - b.root.order || a.id.localeCompare(b.id))
    .map((entry) => ({
      root: entry.root.key,
      scope: group.scope,
      provider: entry.root.provider,
      id: entry.id,
      path: entry.path,
      enabled: entry.enabled && !entry.dangling,
      isSymlink: entry.isSymlink,
    }));

  return {
    id,
    name: String(fields.name || id).trim() || id,
    description: String(fields.description || '').trim(),
    version: fields.version ? String(fields.version) : null,
    license: fields.license ? String(fields.license) : null,
    path: primary.path,
    canonicalPath: group.canonicalPath,
    // Handed to the renderer so opening a skill in the Code tab doesn't have
    // to join paths itself.
    skillFile: path.join(group.canonicalPath, skillFileName),
    enabled: group.enabled,
    scope: group.scope,
    ...(group.scope === 'project' ? { projectDir: group.baseDir } : {}),
    providers: group.providers,
    providerStates: group.providerStates,
    locations,
    shadowedBy: [],
    shadows: [],
    conflicts: [],
    bytes,
    files,
    updatedAt: stats?.mtime ? stats.mtime.toISOString() : null,
  };
};

const formatRootDisplay = (scope, rootKey) => {
  const base = ROOT_DISPLAY_LABELS[scope]?.[rootKey] || rootKey;
  return scope === 'project' ? `project ${base}` : base;
};

const getBestActiveLocationForProvider = (skill, provider) => {
  const ranks = PROVIDER_PRECEDENCE[provider] || {};
  let best = null;
  let bestRank = Infinity;
  for (const loc of skill.locations || []) {
    if (loc.provider !== provider || !loc.enabled) continue;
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
 * - Claude: project `.claude/skills` > user `~/.claude/skills`
 * - Antigravity: `~/.gemini/config/skills` > `<project>/.gemini/skills` >
 *   `<project>/.agents/skills` > `<project>/.agent/skills` >
 *   `~/.gemini/skills` > `~/.agents/skills`
 */
const annotateSkillConflicts = (skills) => {
  const byName = new Map();
  for (const skill of skills) {
    skill.shadowedBy = [];
    skill.shadows = [];
    skill.conflicts = [];
    const nameKey = String(skill.name || skill.id || '')
      .trim()
      .toLowerCase();
    if (!nameKey) continue;
    let bucket = byName.get(nameKey);
    if (!bucket) {
      bucket = [];
      byName.set(nameKey, bucket);
    }
    bucket.push(skill);
  }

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
        const aProviderLabel = PROVIDER_DISPLAY_LABELS[aLoc.provider] || aLoc.provider;
        const bProviderLabel = PROVIDER_DISPLAY_LABELS[bLoc.provider] || bLoc.provider;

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

export const listSkills = async ({ projectDir } = {}) => {
  const userRoots = managedSkillRoots();
  let validatedProject = null;
  let projectDirError;

  if (typeof projectDir === 'string' && projectDir.trim()) {
    const check = await validateProjectDir(projectDir);
    if (check.ok) validatedProject = check;
    else projectDirError = check.error;
  }

  const projRoots = validatedProject ? projectSkillRoots(validatedProject.projectDir) : [];

  try {
    const [userGroups, projectGroups] = await Promise.all([
      scanSkillGroups(userRoots),
      validatedProject ? scanSkillGroups(projRoots) : Promise.resolve([]),
    ]);
    const [builtUser, builtProject] = await Promise.all([
      Promise.all(userGroups.map((group) => buildSkillEntry(group))),
      Promise.all(projectGroups.map((group) => buildSkillEntry(group))),
    ]);

    const sortByName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    const userSkills = builtUser.filter(Boolean).sort(sortByName);
    const projectSkills = builtProject.filter(Boolean).sort(sortByName);
    const allSkills = [...userSkills, ...projectSkills];

    annotateSkillConflicts(allSkills);

    return {
      ok: true,
      skills: allSkills,
      userSkills,
      projectSkills,
      projectDir: validatedProject ? validatedProject.projectDir : null,
      ...(projectDirError ? { projectDirError } : {}),
      skillsPath: skillsDirectory(),
      disabledPath: disabledSkillsDirectory(),
      projectSkillsPath: validatedProject ? path.join(validatedProject.projectDir, '.claude', 'skills') : null,
      roots: userRoots.map((root) => ({
        key: root.key,
        scope: 'user',
        provider: root.provider,
        activePath: root.activeDir,
        disabledPath: root.disabledDir,
      })),
      projectRoots: projRoots.map((root) => ({
        key: root.key,
        scope: 'project',
        provider: root.provider,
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
      projectDir: validatedProject ? validatedProject.projectDir : null,
      ...(projectDirError ? { projectDirError } : {}),
      skillsPath: skillsDirectory(),
      disabledPath: disabledSkillsDirectory(),
      projectSkillsPath: validatedProject ? path.join(validatedProject.projectDir, '.claude', 'skills') : null,
      roots: userRoots.map((root) => ({
        key: root.key,
        scope: 'user',
        provider: root.provider,
        activePath: root.activeDir,
        disabledPath: root.disabledDir,
      })),
      projectRoots: projRoots.map((root) => ({
        key: root.key,
        scope: 'project',
        provider: root.provider,
        activePath: root.activeDir,
        disabledPath: root.disabledDir,
      })),
      error: error?.message || String(error),
    };
  }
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
const resolveScopeContext = async ({ scope, projectDir, skillPath, id } = {}) => {
  if (scope !== undefined && scope !== 'user' && scope !== 'project') {
    return { ok: false, error: 'Invalid skill scope.' };
  }

  if (scope === 'project') {
    const check = await validateProjectDir(projectDir);
    if (!check.ok) return { ok: false, error: check.error };
    return {
      ok: true,
      scope: 'project',
      projectDir: check.projectDir,
      canonicalProjectDir: check.canonicalProjectDir,
      baseDir: check.projectDir,
      roots: projectSkillRoots(check.projectDir),
    };
  }

  if (scope === undefined && typeof projectDir === 'string' && projectDir.trim()) {
    const check = await validateProjectDir(projectDir);
    if (!check.ok) return { ok: false, error: check.error };
    const projRoots = projectSkillRoots(check.projectDir);
    if (!skillPath || (isSafeSkillId(id) && matchManagedSlot(id, skillPath, projRoots))) {
      return {
        ok: true,
        scope: 'project',
        projectDir: check.projectDir,
        canonicalProjectDir: check.canonicalProjectDir,
        baseDir: check.projectDir,
        roots: projRoots,
      };
    }
  }

  return {
    ok: true,
    scope: 'user',
    projectDir: null,
    canonicalProjectDir: null,
    baseDir: os.homedir(),
    roots: managedSkillRoots(),
  };
};

export const locateSkillDirectory = async ({ id, skillPath, enabled, scope, projectDir }) => {
  if (!isSafeSkillId(id)) return null;
  const ctx = await resolveScopeContext({ scope, projectDir, skillPath, id });
  if (!ctx.ok) return null;
  const roots = ctx.roots;

  if (typeof skillPath === 'string') {
    const matched = matchManagedSlot(id, skillPath, roots);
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

const movePath = async (from, to) => {
  await fs.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.rename(from, to);
  } catch (error) {
    // Active and disabled roots are siblings, so EXDEV only happens on unusual
    // mounts/bind-mounts. Preserve symlinks verbatim and stage directory copies
    // beside the destination so partial copies never appear at `to`.
    if (error?.code !== 'EXDEV') throw error;
    const stat = await fs.lstat(from);
    if (stat.isSymbolicLink()) {
      const target = await fs.readlink(from);
      await createDirectorySymlink(target, to);
      try {
        await fs.unlink(from);
      } catch (unlinkError) {
        await fs.unlink(to).catch(() => {});
        throw unlinkError;
      }
      return;
    }
    const staging = await fs.mkdtemp(path.join(path.dirname(to), '.orion-skill-move-'));
    try {
      const staged = path.join(staging, path.basename(to));
      await fs.cp(from, staged, { recursive: true, verbatimSymlinks: true });
      await fs.rename(staged, to);
    } finally {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
    await fs.rm(from, { recursive: true, force: true });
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

  return { hasPerProvider, overrides };
};

const computeDesiredProviders = (group, { hasPerProvider, overrides, want }) => {
  const desired = {};
  if (hasPerProvider) {
    for (const p of PROVIDER_ORDER) {
      desired[p] = typeof overrides[p] === 'boolean' ? overrides[p] : Boolean(group.providerStates[p]?.enabled);
    }
  } else {
    // Global toggle: toggle every provider already present in this skill group,
    // without creating brand-new symlinks for providers that didn't have it.
    for (const p of PROVIDER_ORDER) {
      desired[p] = group.providerStates[p]?.installed ? want : false;
    }
  }
  return desired;
};

const groupNeedsProviderChange = (group, desired, hasPerProvider) => {
  for (const p of PROVIDER_ORDER) {
    if (Boolean(group.providerStates[p]?.enabled) !== Boolean(desired[p])) return true;
  }
  // Also repair dangling active symlinks or canonical folders living in the
  // wrong active/disabled root for the desired provider state.
  for (const entry of group.entries) {
    const wantEntry = Boolean(desired[entry.root.provider]);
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
      const desired = computeDesiredProviders(exact, { hasPerProvider, overrides, want });
      return groupNeedsProviderChange(exact, desired, hasPerProvider)
        ? { group: exact, desired }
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
      const desired = computeDesiredProviders(already, { hasPerProvider, overrides, want });
      if (!groupNeedsProviderChange(already, desired, hasPerProvider)) return { alreadyInState: true };
      return { group: already, desired };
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
    const desired = computeDesiredProviders(claudeGroups[0], { hasPerProvider, overrides, want });
    return groupNeedsProviderChange(claudeGroups[0], desired, hasPerProvider)
      ? { group: claudeGroups[0], desired }
      : { alreadyInState: true };
  }
  if (claudeGroups.length > 1) {
    const claudeNeedingMove = claudeGroups.find((group) => {
      const desired = computeDesiredProviders(group, { hasPerProvider, overrides, want });
      return groupNeedsProviderChange(group, desired, hasPerProvider);
    });
    if (!claudeNeedingMove) return { alreadyInState: true };
    return {
      group: claudeNeedingMove,
      desired: computeDesiredProviders(claudeNeedingMove, { hasPerProvider, overrides, want }),
    };
  }

  // No Claude skill matches; allow ID-only toggle only when uniquely unambiguous.
  if (matchingGroups.length === 1) {
    const desired = computeDesiredProviders(matchingGroups[0], { hasPerProvider, overrides, want });
    return groupNeedsProviderChange(matchingGroups[0], desired, hasPerProvider)
      ? { group: matchingGroups[0], desired }
      : { alreadyInState: true };
  }
  return { error: `Multiple skills named "${id}" exist; specify which one to update.` };
};

const defaultRootForProvider = (roots, provider) => {
  if (provider === 'claude') return roots.find((root) => root.key === 'claude') ?? null;
  return roots.find((root) => root.key === 'agents') ?? roots.find((root) => root.provider === 'antigravity') ?? null;
};

/**
 * Pick the active root + directory name where a managed skill's canonical
 * folder should be promoted when its current hosting provider is disabled
 * while another provider remains enabled.
 */
const choosePromotionTarget = (group, desired, roots) => {
  const enabledProviders = PROVIDER_ORDER.filter((provider) => desired[provider]);
  for (const provider of enabledProviders) {
    const existingEntries = group.entries.filter((entry) => entry.root.provider === provider);
    // Prefer an existing `.agents/skills` entry for Antigravity, otherwise the
    // highest-priority existing entry for that provider, else the default root.
    const preferredEntry =
      (provider === 'antigravity' ? existingEntries.find((entry) => entry.root.key === 'agents') : null) ??
      existingEntries[0] ??
      null;
    if (preferredEntry) {
      return {
        root: preferredEntry.root,
        id: preferredEntry.id,
        destPath: path.join(preferredEntry.root.activeDir, preferredEntry.id),
      };
    }
    const fallbackRoot = defaultRootForProvider(roots, provider);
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

const buildSymlinkTarget = (originalTarget, linkPath, canonicalFinalPath) => {
  if (typeof originalTarget === 'string' && originalTarget && !path.isAbsolute(originalTarget)) {
    return path.relative(path.dirname(linkPath), canonicalFinalPath);
  }
  return canonicalFinalPath;
};

/**
 * Execute a list of transactional filesystem operations with automatic
 * reverse-order rollback if any step or post-condition fails.
 */
const executeTransactionalOps = async (ops, verify) => {
  const completed = [];
  try {
    for (const op of ops) {
      if (op.kind === 'unlink-symlink') {
        await fs.unlink(op.path);
      } else if (op.kind === 'create-symlink') {
        await createDirectorySymlink(op.target, op.path);
      } else if (op.kind === 'replace-symlink') {
        await replaceSymlinkInPlace(op.path, op.newTarget);
      } else if (op.kind === 'move-symlink') {
        if (op.retarget) {
          await createDirectorySymlink(op.newTarget, op.to);
          try {
            await fs.unlink(op.from);
          } catch (unlinkError) {
            await fs.unlink(op.to).catch(() => {});
            throw unlinkError;
          }
        } else {
          await movePath(op.from, op.to);
        }
      } else if (op.kind === 'move-dir') {
        await movePath(op.from, op.to);
      }
      completed.push(op);
    }

    if (typeof verify === 'function') {
      await verify();
    }

    return { ok: true };
  } catch (error) {
    for (let i = completed.length - 1; i >= 0; i -= 1) {
      const done = completed[i];
      if (done.kind === 'unlink-symlink') {
        await createDirectorySymlink(done.originalTarget, done.path).catch(() => {});
      } else if (done.kind === 'create-symlink') {
        await fs.unlink(done.path).catch(() => {});
      } else if (done.kind === 'replace-symlink') {
        await replaceSymlinkInPlace(done.path, done.originalTarget).catch(() => {});
      } else if (done.kind === 'move-symlink') {
        if (done.retarget) {
          await createDirectorySymlink(done.originalTarget, done.from).catch(() => {});
          await fs.unlink(done.to).catch(() => {});
        } else {
          await movePath(done.to, done.from).catch(() => {});
        }
      } else if (done.kind === 'move-dir') {
        await movePath(done.to, done.from).catch(() => {});
      }
    }
    return { ok: false, error: error?.message || String(error) };
  }
};

export const setSkillEnabled = async ({ id, skillPath, enabled, provider, providers, scope, projectDir }) => {
  if (!isSafeSkillId(id)) return { ok: false, error: 'Invalid skill name.' };
  const want = enabled !== false;
  const parsedProviders = parseDesiredProviderOverrides({ provider, providers, want });
  if (parsedProviders.error) return { ok: false, error: parsedProviders.error };

  return enqueueSkillMutation(async () => {
    try {
      const ctx = await resolveScopeContext({ scope, projectDir, skillPath, id });
      if (!ctx.ok) return { ok: false, error: ctx.error };

      const groups = await scanSkillGroups(ctx.roots);
      const resolved = findGroupForToggle(groups, {
        id,
        skillPath,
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
      const anyEnabled = PROVIDER_ORDER.some((p) => desired[p]);

      // Strict containment for project-scoped skills: never follow, promote, or
      // link a symlink whose canonical target escapes the project directory.
      if (ctx.scope === 'project' && !isPathInside(group.canonicalPath, ctx.canonicalProjectDir)) {
        return {
          ok: false,
          error: `"${id}" points outside the project directory and cannot be modified from Durango Code.`,
        };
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
        } else if (desired[hostProvider]) {
          // Hosting provider wants ON: ensure canonical directory sits in its own activeDir.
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
          // Hosting provider wants OFF while another provider wants ON:
          // promote canonical directory into an enabled provider's active root
          // so the active provider NEVER gets a dangling symlink.
          promotionTarget = choosePromotionTarget(group, desired, ctx.roots);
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

      const canonExpectedTarget = canonicalEntry
        ? await canonicalizeSlotPath(canonicalFinalPath)
        : await canonicalizePath(canonicalFinalPath);
      const ops = [];
      const vacatedPaths = new Set();
      const plannedWritePaths = new Set();
      const activeSymlinksToVerify = [];

      // Phase 1: Move active symlinks of providers turning OFF out of active
      // roots FIRST, so no active root holds a dangling link even transiently.
      const preCanonicalOps = [];
      const promotionUnlinkOps = [];
      const postCanonicalOps = [];

      for (const entry of group.entries) {
        if (!entry.isSymlink) continue;

        const entryProvider = entry.root.provider;
        const entryWant = Boolean(desired[entryProvider]);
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
        const logicalTarget = path.resolve(path.dirname(to), originalTarget);
        const wouldResolve = canonicalEntry
          ? await canonicalizeSlotPath(logicalTarget)
          : await canonicalizePath(logicalTarget);
        const needsRetarget = wouldResolve !== canonExpectedTarget;
        const newTarget = needsRetarget
          ? buildSymlinkTarget(originalTarget, to, canonicalFinalPath)
          : originalTarget;

        if (entryWant) {
          activeSymlinksToVerify.push(to);
        }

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

      // Phase 3: Create brand-new symlinks for providers that want ON but had
      // no entry yet in this skill group (and aren't receiving the promoted
      // canonical folder itself).
      for (const p of PROVIDER_ORDER) {
        if (!desired[p]) continue;
        const alreadyHasProvider =
          group.entries.some((entry) => entry.root.provider === p) ||
          (promotionTarget && promotionTarget.root.provider === p);
        if (alreadyHasProvider) continue;

        const targetRoot = defaultRootForProvider(ctx.roots, p);
        if (!targetRoot) {
          return { ok: false, error: `No managed root available for provider "${p}".` };
        }
        const linkId = canonicalEntry?.id || group.primaryEntry.id;
        if (!isSafeSkillId(linkId)) return { ok: false, error: `Invalid skill name "${linkId}".` };
        const linkPath = path.join(targetRoot.activeDir, linkId);
        postCanonicalOps.push({
          kind: 'create-symlink',
          path: linkPath,
          target: canonicalFinalPath,
          root: targetRoot,
        });
        plannedWritePaths.add(path.resolve(linkPath));
        activeSymlinksToVerify.push(linkPath);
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
            target: canonicalFinalPath,
            root: canonicalEntry.root,
          });
          plannedWritePaths.add(parkedResolved);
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

      // Preflight 1: Refuse to mutate inside any externally-symlinked managed root.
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

      // Execute atomically with post-condition verification & rollback.
      const outcome = await executeTransactionalOps(ops, async () => {
        const expectedReal = await fs.realpath(canonicalFinalPath);
        if (!(await isDirectory(expectedReal)) || !(await hasSkillFile(expectedReal))) {
          throw new Error(`Canonical skill folder "${canonicalFinalPath}" is missing ${skillFileName}.`);
        }
        if (ctx.scope === 'project' && !isPathInside(expectedReal, ctx.canonicalProjectDir)) {
          throw new Error(`Skill "${id}" resolved outside the project directory.`);
        }
        for (const activeLink of activeSymlinksToVerify) {
          const actualReal = await fs.realpath(activeLink).catch(() => null);
          if (!actualReal || actualReal !== expectedReal || !(await hasSkillFile(actualReal))) {
            throw new Error(`Activated symlink "${activeLink}" failed to resolve to "${canonicalFinalPath}".`);
          }
        }
      });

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

  const canonicalEntry = group?.canonicalEntry ?? null;
  const symlinkEntries = group ? group.entries.filter((entry) => entry.isSymlink) : [];
  const locatedStat = await safeLstat(located.directory);
  if (!locatedStat) return { error: `"${id}" is no longer installed.` };

  const targetDirectory = canonicalEntry ? canonicalEntry.path : located.directory;
  const isSymlinkOnly = !canonicalEntry && locatedStat.isSymbolicLink();
  const touchesAntigravity = Boolean(group?.entries.some((entry) => entry.root.provider === 'antigravity'));

  if (isSymlinkOnly) {
    // In project scope, refuse to follow or manage symlinks whose realpath
    // escapes the project directory; never touch any external target.
    if (ctx.scope === 'project' && group && !isPathInside(group.canonicalPath, ctx.canonicalProjectDir)) {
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
    return { located, targetDirectory, isSymlinkOnly: true, symlinkPaths: safeLinks, touchesAntigravity };
  }

  if (await isRootRedirected(path.dirname(targetDirectory), ctx.baseDir)) {
    return {
      error: `"${id}" lives in a symlinked skills directory and cannot be deleted from Durango Code.`,
    };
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

  return { located, targetDirectory, isSymlinkOnly: false, symlinkPaths: companionLinks, touchesAntigravity };
};

export const deleteSkill = async ({ window, id, skillPath, enabled, confirm = true, scope, projectDir }) => {
  if (!isSafeSkillId(id)) return { ok: false, error: 'Invalid skill name.' };

  const previewCtx = await resolveScopeContext({ scope, projectDir, skillPath, id });
  if (!previewCtx.ok) return { ok: false, error: previewCtx.error };

  let previewPlan;
  try {
    previewPlan = await resolveDeletePlan({ id, skillPath, enabled, ctx: previewCtx });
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
    const { response } = window
      ? await dialog.showMessageBox(window, options)
      : await dialog.showMessageBox(options);
    if (response !== 0) return { ok: true, cancelled: true };
  }

  return enqueueSkillMutation(async () => {
    // Revalidate scope, target entry, and root safety after confirmation so a
    // concurrent filesystem change cannot redirect deletion outside managed roots.
    const ctx = await resolveScopeContext({ scope, projectDir, skillPath, id });
    if (!ctx.ok) return { ok: false, error: ctx.error };

    let plan;
    try {
      plan = await resolveDeletePlan({ id, skillPath, enabled, ctx });
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
    if (plan.error) return { ok: false, error: plan.error };

    if (plan.isSymlinkOnly) {
      let removedLinks = 0;
      try {
        for (const linkPath of plan.symlinkPaths) {
          if (!isDirectManagedChild(linkPath, ctx.roots)) continue;
          if (await isRootRedirected(path.dirname(linkPath), ctx.baseDir)) continue;
          const stat = await safeLstat(linkPath);
          if (stat?.isSymbolicLink()) {
            await fs.unlink(linkPath);
            removedLinks += 1;
          }
        }
        return { ok: true, disposition: 'unlinked', removedLinks };
      } catch (error) {
        return { ok: false, error: error?.message || String(error) };
      }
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
        await fs.unlink(linkPath);
        removedLinks += 1;
      } catch {}
    }

    return { ok: true, disposition, removedLinks };
  });
};

export const revealSkill = async ({ id, skillPath, enabled, scope, projectDir }) => {
  const ctx = await resolveScopeContext({ scope, projectDir, skillPath, id });
  if (!ctx.ok) return { ok: false, error: ctx.error };
  const located = await locateManagedEntry({ id, skillPath, enabled, roots: ctx.roots });
  if (!located) return { ok: false, error: `"${id}" is no longer installed.` };
  if (ctx.scope === 'project') {
    const canonLocated = await canonicalizePath(located.directory);
    if (!isPathInside(canonLocated, ctx.canonicalProjectDir)) {
      return { ok: false, error: `"${id}" resolves outside the project directory.` };
    }
  }
  const skillFile = path.join(located.directory, skillFileName);
  shell.showItemInFolder((await pathExists(skillFile)) ? skillFile : located.directory);
  return { ok: true };
};

export const openSkillsFolder = async ({ scope = 'user', projectDir } = {}) => {
  const ctx = await resolveScopeContext({ scope, projectDir });
  if (!ctx.ok) return { ok: false, error: ctx.error };
  const claudeRoot = ctx.roots.find((root) => root.key === 'claude');
  if (!claudeRoot) return { ok: false, error: 'Could not determine skills directory.' };
  if (await isRootRedirected(claudeRoot.activeDir, claudeRoot.baseDir)) {
    return { ok: false, error: 'Skills directory is symlinked outside its allowed root.' };
  }
  const target = claudeRoot.activeDir;
  await fs.mkdir(target, { recursive: true });
  const error = await shell.openPath(target);
  return error ? { ok: false, error } : { ok: true };
};

const hasSkillFile = async (directory) => pathExists(path.join(directory, skillFileName));

/**
 * A picked folder can be a skill, a pack of skills, or a repo that holds one
 * somewhere shallow — collect every skill root without descending forever.
 */
const collectSkillSources = async (directory, depth = 0) => {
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

const extractArchive = async (archivePath) => {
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

const isInsideManagedRoots = (target, roots = managedSkillRoots()) => {
  const resolved = path.resolve(target);
  const dirs = roots.flatMap((root) => [root.activeDir, root.disabledDir]);
  return dirs.some((root) => {
    const resolvedRoot = path.resolve(root);
    return resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${path.sep}`);
  });
};

export const installSkillFrom = async (sourceDirectory, { window, overwriteAll, scope = 'user', projectDir } = {}) => {
  const ctx = await resolveScopeContext({ scope, projectDir });
  const raw = await fs.readFile(path.join(sourceDirectory, skillFileName), 'utf-8').catch(() => '');
  const fields = parseSkillFrontmatter(raw);
  const fallbackName = path.basename(sourceDirectory);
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

  if (isInsideManagedRoots(sourceDirectory, ctx.roots)) {
    return { result: { id, name, status: 'skipped', error: 'Already installed.' }, overwriteAll };
  }

  const enabledTarget = path.join(claudeRoot.activeDir, id);
  const disabledTarget = path.join(claudeRoot.disabledDir, id);
  const existingPreview = (await pathExists(enabledTarget))
    ? enabledTarget
    : (await pathExists(disabledTarget))
      ? disabledTarget
      : null;

  let nextOverwriteAll = overwriteAll;
  if (existingPreview && !overwriteAll) {
    const options = {
      type: 'question',
      buttons: ['Replace', 'Skip'],
      defaultId: 1,
      cancelId: 1,
      message: `"${id}" is already installed.`,
      detail: `${existingPreview}\n\nReplace it with the version you are importing?`,
      checkboxLabel: 'Apply to every remaining conflict',
      checkboxChecked: false,
    };
    const { response, checkboxChecked } = window
      ? await dialog.showMessageBox(window, options)
      : await dialog.showMessageBox(options);
    if (response !== 0) {
      return { result: { id, name, status: 'skipped' }, overwriteAll: nextOverwriteAll };
    }
    if (checkboxChecked) nextOverwriteAll = true;
  }

  const result = await enqueueSkillMutation(async () => {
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

    const existing = (await pathExists(enabledTarget))
      ? enabledTarget
      : (await pathExists(disabledTarget))
        ? disabledTarget
        : null;

    let stagingRoot = null;
    let backup = null;
    let preserveStaging = false;
    try {
      await fs.mkdir(claudeRoot.activeDir, { recursive: true });
      stagingRoot = await fs.mkdtemp(path.join(claudeRoot.activeDir, '.orion-skill-import-'));
      const stagedTarget = path.join(stagingRoot, id);
      // Finish the fallible recursive copy before touching the installed skill.
      await fs.cp(sourceDirectory, stagedTarget, { recursive: true, dereference: true });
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
      if (existing === disabledTarget) {
        await restoreCompanionDisabledSymlinks(enabledTarget, [disabledTarget], ctx.roots);
      }
      await ensureAgentsSymlink(id, enabledTarget, ctx.roots);
      return { id, name, status: existing ? 'replaced' : 'imported' };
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
export const importSkills = async ({ window, paths, scope = 'user', projectDir } = {}) => {
  const ctx = await resolveScopeContext({ scope, projectDir });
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
      const outcome = await installSkillFrom(source, { window, overwriteAll, scope, projectDir });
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
