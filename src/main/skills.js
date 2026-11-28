import { app, dialog, shell } from 'electron';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFileAsync } from './shell-env.js';

// Agent skills are plain directories holding a SKILL.md with YAML frontmatter.
// Durango Code unifies the documented user skill roots across Claude Code
// (~/.claude/skills) and Antigravity (~/.agents/skills, ~/.gemini/config/skills,
// ~/.gemini/skills), deduplicating symlinked skills by canonical realpath.
// "Deactivate" moves a skill's canonical folder and any companion symlinks into
// each root's sibling `*-disabled` directory so nothing scans them and zero
// dangling symlinks are left behind.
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

export const managedSkillRoots = () => [
  {
    key: 'claude',
    provider: 'claude',
    activeDir: skillsDirectory(),
    disabledDir: disabledSkillsDirectory(),
  },
  {
    key: 'gemini',
    provider: 'antigravity',
    activeDir: geminiSkillsDirectory(),
    disabledDir: geminiDisabledSkillsDirectory(),
  },
  {
    key: 'gemini-user',
    provider: 'antigravity',
    activeDir: geminiUserSkillsDirectory(),
    disabledDir: geminiUserDisabledSkillsDirectory(),
  },
  {
    key: 'agents',
    provider: 'antigravity',
    activeDir: agentsSkillsDirectory(),
    disabledDir: agentsDisabledSkillsDirectory(),
  },
];

const skillFileName = 'SKILL.md';
const archiveExtensions = new Set(['.zip']);
// Skills are small; these caps only stop a mis-picked folder (a repo, a home
// directory) from being walked or copied wholesale.
const maxTreeEntries = 5000;
const maxSearchDepth = 3;
const maxSymlinkHops = 4;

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
 * Create a managed symlink in `~/.agents/skills/<id>` pointing to the canonical
 * folder in `~/.claude/skills/<id>` so Antigravity discovers bundled and
 * imported skills automatically. Never clobbers an existing real folder or a
 * symlink pointing elsewhere.
 */
const ensureAgentsSymlink = async (id, canonicalTarget) => {
  if (!isSafeSkillId(id)) return false;
  const linkPath = path.join(agentsSkillsDirectory(), id);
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
 * When a disabled skill in `~/.claude/skills-disabled/<id>` is replaced and
 * reactivated at `enabledTarget`, restore any companion symlinks parked in
 * other roots' `*-disabled` directories back into their active roots if their
 * active slot is free.
 */
const restoreCompanionDisabledSymlinks = async (enabledTarget, previousTargets = []) => {
  const matchSet = new Set([await canonicalizePath(enabledTarget)]);
  for (const prev of previousTargets) {
    if (prev) matchSet.add(await canonicalizePath(prev));
  }

  for (const root of managedSkillRoots()) {
    if (root.key === 'claude') continue;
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
      await movePath(disabledLink, activeLink).catch(() => {});
    }
  }
};

/**
 * Install first-party skills exactly once. Existing active or inactive skills
 * win, so the Settings toggle is authoritative and deleting a bundled skill
 * does not make it reappear on every launch.
 */
export const installBundledSkillsFrom = async (sourceRoot) => {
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
    if (receipts.has(entry.name) || (await pathExists(active)) || (await pathExists(inactive))) {
      receipts.add(entry.name);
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
};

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

const getCanonicalRoots = async () => {
  const roots = managedSkillRoots();
  return Promise.all(
    roots.map(async (root, index) => ({
      ...root,
      order: index,
      canonActiveDir: await canonicalizePath(root.activeDir),
      canonDisabledDir: await canonicalizePath(root.disabledDir),
    }))
  );
};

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

const scanSkillGroups = async () => {
  const canonicalRoots = await getCanonicalRoots();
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

    groups.push({
      canonicalPath: group.canonicalPath,
      canonicalEntry,
      primaryEntry,
      entries: group.entries,
      enabled,
      providers,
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
    scope: 'user',
    providers: group.providers,
    locations,
    bytes,
    files,
    updatedAt: stats?.mtime ? stats.mtime.toISOString() : null,
  };
};

export const listSkills = async () => {
  const roots = managedSkillRoots();
  try {
    const groups = await scanSkillGroups();
    const built = await Promise.all(groups.map((group) => buildSkillEntry(group)));
    const skills = built
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    return {
      ok: true,
      skills,
      skillsPath: skillsDirectory(),
      disabledPath: disabledSkillsDirectory(),
      roots: roots.map((root) => ({
        key: root.key,
        provider: root.provider,
        activePath: root.activeDir,
        disabledPath: root.disabledDir,
      })),
    };
  } catch (error) {
    return {
      ok: false,
      skills: [],
      skillsPath: skillsDirectory(),
      disabledPath: disabledSkillsDirectory(),
      roots: roots.map((root) => ({
        key: root.key,
        provider: root.provider,
        activePath: root.activeDir,
        disabledPath: root.disabledDir,
      })),
      error: error?.message || String(error),
    };
  }
};

const matchManagedSlot = (id, skillPath) => {
  if (!isSafeSkillId(id) || typeof skillPath !== 'string' || !skillPath) return null;
  const resolved = path.resolve(skillPath);
  for (const root of managedSkillRoots()) {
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

export const locateSkillDirectory = async ({ id, skillPath, enabled }) => {
  if (!isSafeSkillId(id)) return null;
  if (typeof skillPath === 'string') {
    const matched = matchManagedSlot(id, skillPath);
    if (!matched) return null;
    if (typeof enabled === 'boolean' && matched.enabled !== enabled) return null;
    if (!(await lstatExists(matched.directory))) return null;
    return { directory: matched.directory, enabled: matched.enabled };
  }
  if (typeof enabled === 'boolean') {
    const claudeExpected = path.join(enabled === false ? disabledSkillsDirectory() : skillsDirectory(), id);
    if (await lstatExists(claudeExpected)) return { directory: claudeExpected, enabled: enabled !== false };

    const otherMatches = [];
    for (const root of managedSkillRoots()) {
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

const movePath = async (from, to) => {
  await fs.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.rename(from, to);
  } catch (error) {
    // Active and disabled roots are siblings, so EXDEV only happens on unusual
    // mounts/bind-mounts. Preserve symlinks verbatim instead of copying targets.
    if (error?.code !== 'EXDEV') throw error;
    const stat = await fs.lstat(from);
    if (stat.isSymbolicLink()) {
      const target = await fs.readlink(from);
      await createDirectorySymlink(target, to);
      await fs.unlink(from);
      return;
    }
    await fs.cp(from, to, { recursive: true });
    await fs.rm(from, { recursive: true, force: true });
  }
};

const findGroupForToggle = (groups, { id, skillPath, want }) => {
  if (typeof skillPath === 'string' && skillPath) {
    const slot = matchManagedSlot(id, skillPath);
    if (!slot) return { error: 'Invalid skill path.' };
    const resolved = path.resolve(slot.directory);
    const exact = groups.find((group) =>
      group.entries.some((entry) => entry.id === id && path.resolve(entry.path) === resolved)
    );
    if (exact) return { group: exact };

    // Idempotent check: already moved to the target sibling slot in the same root.
    const siblingDir = want ? slot.root.activeDir : slot.root.disabledDir;
    const siblingResolved = path.resolve(path.join(siblingDir, id));
    const already = groups.find(
      (group) =>
        group.enabled === want &&
        group.entries.some((entry) => entry.id === id && path.resolve(entry.path) === siblingResolved)
    );
    if (already) return { alreadyInState: true };
    return { error: `"${id}" is no longer installed.` };
  }

  // Legacy `{ id, enabled }` without `skillPath`: prefer Claude root match,
  // or a unique match across other roots.
  const matchingGroups = groups.filter((group) => group.entries.some((entry) => entry.id === id));
  if (matchingGroups.length === 0) return { error: `"${id}" is no longer installed.` };

  const needingMove = matchingGroups.filter((group) =>
    group.entries.some((entry) => entry.enabled !== want || (want && entry.dangling))
  );
  if (needingMove.length === 0) return { alreadyInState: true };

  const claudeMatch = needingMove.find((group) =>
    group.entries.some((entry) => entry.root.key === 'claude' && entry.id === id)
  );
  if (claudeMatch) return { group: claudeMatch };
  if (needingMove.length === 1) return { group: needingMove[0] };
  return { error: `Multiple skills named "${id}" exist; specify which one to update.` };
};

export const setSkillEnabled = async ({ id, skillPath, enabled }) => {
  if (!isSafeSkillId(id)) return { ok: false, error: 'Invalid skill name.' };
  const want = enabled !== false;
  try {
    const groups = await scanSkillGroups();
    const resolved = findGroupForToggle(groups, { id, skillPath, want });
    if (resolved.alreadyInState) return { ok: true };
    if (resolved.error || !resolved.group) return { ok: false, error: resolved.error || `"${id}" is no longer installed.` };

    const group = resolved.group;
    const moves = [];
    for (const entry of group.entries) {
      if (!isSafeSkillId(entry.id)) {
        return { ok: false, error: `Invalid skill name "${entry.id}".` };
      }
      const targetDir = want ? entry.root.activeDir : entry.root.disabledDir;
      const to = path.join(targetDir, entry.id);
      if (path.resolve(entry.path) === path.resolve(to)) continue;
      moves.push({ from: entry.path, to, isSymlink: entry.isSymlink });
    }

    if (moves.length === 0) return { ok: true };

    // Disable: move symlinks out of active roots BEFORE moving the canonical
    // folder so no active root ever holds a dangling symlink even transiently.
    // Enable: restore the canonical folder FIRST so companion symlinks resolve
    // immediately upon returning to their active roots.
    moves.sort((a, b) => {
      if (a.isSymlink === b.isSymlink) return 0;
      return want ? (a.isSymlink ? 1 : -1) : a.isSymlink ? -1 : 1;
    });

    for (const move of moves) {
      if (await lstatExists(move.to)) {
        return {
          ok: false,
          error: `Another skill folder named "${path.basename(move.to)}" already exists in ${path.dirname(move.to)}.`,
        };
      }
    }

    const completed = [];
    try {
      for (const move of moves) {
        await movePath(move.from, move.to);
        completed.push(move);
      }
      return { ok: true };
    } catch (error) {
      for (let i = completed.length - 1; i >= 0; i -= 1) {
        const done = completed[i];
        await movePath(done.to, done.from).catch(() => {});
      }
      return { ok: false, error: error?.message || String(error) };
    }
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
};

const isDirectManagedChild = (targetPath) => {
  const resolved = path.resolve(targetPath);
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);
  if (!isSafeSkillId(base)) return false;
  return managedSkillRoots().some(
    (root) => path.resolve(root.activeDir) === parent || path.resolve(root.disabledDir) === parent
  );
};

export const deleteSkill = async ({ window, id, skillPath, enabled, confirm = true }) => {
  if (!isSafeSkillId(id)) return { ok: false, error: 'Invalid skill name.' };
  const located = await locateSkillDirectory({ id, skillPath, enabled });
  if (!located) return { ok: false, error: `"${id}" is no longer installed.` };

  const groups = await scanSkillGroups().catch(() => []);
  const locatedResolved = path.resolve(located.directory);
  const group = groups.find((candidate) =>
    candidate.entries.some((entry) => path.resolve(entry.path) === locatedResolved)
  );

  const canonicalEntry = group?.canonicalEntry ?? null;
  const symlinkEntries = group ? group.entries.filter((entry) => entry.isSymlink) : [];
  const locatedStat = await safeLstat(located.directory);
  if (!locatedStat) return { ok: false, error: `"${id}" is no longer installed.` };

  const targetDirectory = canonicalEntry ? canonicalEntry.path : located.directory;
  const isSymlinkOnly = !canonicalEntry && locatedStat.isSymbolicLink();

  if (confirm) {
    const companionCount = canonicalEntry ? symlinkEntries.length : Math.max(0, symlinkEntries.length - 1);
    const detailLines = [targetDirectory, ''];
    if (isSymlinkOnly) {
      detailLines.push('Only the symlink in your skills folder will be removed; the linked folder itself stays intact.');
    } else if (companionCount > 0) {
      detailLines.push(
        `The folder is moved to the Trash and ${companionCount} linked shortcut${companionCount === 1 ? '' : 's'} will be removed.`
      );
    } else {
      detailLines.push('The folder is moved to the Trash.');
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

  if (isSymlinkOnly) {
    const linksToRemove = symlinkEntries.length > 0 ? symlinkEntries.map((entry) => entry.path) : [located.directory];
    try {
      for (const linkPath of linksToRemove) {
        if (!isDirectManagedChild(linkPath)) continue;
        const stat = await safeLstat(linkPath);
        if (stat?.isSymbolicLink()) {
          await fs.unlink(linkPath);
        }
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  }

  try {
    // Electron's `shell.trashItem` blocks indefinitely if invoked before the app
    // finishes booting (for example, inside top-level-await Electron test
    // harnesses); fall through to direct removal when not ready.
    if (!app?.isReady?.()) throw new Error('Electron app not ready');
    await shell.trashItem(targetDirectory);
  } catch {
    // Trash can be unavailable (no Finder session, a network volume) — the
    // user asked for the skill to be gone either way.
    try {
      await fs.rm(targetDirectory, { recursive: true, force: true });
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  }

  // Clean up any companion symlinks across managed roots so zero dangling
  // symlinks are left behind.
  for (const entry of symlinkEntries) {
    if (!isDirectManagedChild(entry.path)) continue;
    const stat = await safeLstat(entry.path);
    if (!stat?.isSymbolicLink()) continue;
    await fs.unlink(entry.path).catch(() => {});
  }

  return { ok: true };
};

export const revealSkill = async ({ id, skillPath, enabled }) => {
  const located = await locateSkillDirectory({ id, skillPath, enabled });
  if (!located) return { ok: false, error: `"${id}" is no longer installed.` };
  const skillFile = path.join(located.directory, skillFileName);
  shell.showItemInFolder((await pathExists(skillFile)) ? skillFile : located.directory);
  return { ok: true };
};

export const openSkillsFolder = async () => {
  const target = skillsDirectory();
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

const isInsideManagedRoots = (target) => {
  const resolved = path.resolve(target);
  const dirs = managedSkillRoots().flatMap((root) => [root.activeDir, root.disabledDir]);
  return dirs.some((root) => {
    const resolvedRoot = path.resolve(root);
    return resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${path.sep}`);
  });
};

export const installSkillFrom = async (sourceDirectory, { window, overwriteAll }) => {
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

  if (isInsideManagedRoots(sourceDirectory)) {
    return { result: { id, name, status: 'skipped', error: 'Already installed.' }, overwriteAll };
  }

  const enabledTarget = path.join(skillsDirectory(), id);
  const disabledTarget = path.join(disabledSkillsDirectory(), id);
  const existing = (await pathExists(enabledTarget))
    ? enabledTarget
    : (await pathExists(disabledTarget))
      ? disabledTarget
      : null;

  let nextOverwriteAll = overwriteAll;
  if (existing && !overwriteAll) {
    const options = {
      type: 'question',
      buttons: ['Replace', 'Skip'],
      defaultId: 1,
      cancelId: 1,
      message: `"${id}" is already installed.`,
      detail: `${existing}\n\nReplace it with the version you are importing?`,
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

  let stagingRoot = null;
  let backup = null;
  let preserveStaging = false;
  try {
    await fs.mkdir(skillsDirectory(), { recursive: true });
    stagingRoot = await fs.mkdtemp(path.join(skillsDirectory(), '.orion-skill-import-'));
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
      await restoreCompanionDisabledSymlinks(enabledTarget, [disabledTarget]);
    }
    await ensureAgentsSymlink(id, enabledTarget);
    return {
      result: { id, name, status: existing ? 'replaced' : 'imported' },
      overwriteAll: nextOverwriteAll,
    };
  } catch (error) {
    return {
      result: { id, name, status: 'error', error: error?.message || String(error) },
      overwriteAll: nextOverwriteAll,
    };
  } finally {
    if (stagingRoot && !preserveStaging) {
      await fs.rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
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
 * Import skills from folders, SKILL.md files, or .zip archives. With no
 * `paths`, the user picks them; a picked SKILL.md imports its whole folder so
 * bundled references come along.
 */
export const importSkills = async ({ window, paths } = {}) => {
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
      const outcome = await installSkillFrom(source, { window, overwriteAll });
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
