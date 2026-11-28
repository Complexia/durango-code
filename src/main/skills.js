import { app, dialog, shell } from 'electron';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFileAsync } from './shell-env.js';

// Agent skills are plain directories holding a SKILL.md with YAML frontmatter.
// Durango Code unifies the three user-level skill roots across providers:
//   - ~/.claude/skills          (Claude Code)
//   - ~/.agents/skills          (Antigravity & Codex — open Agent Skills root)
//   - ~/.gemini/config/skills   (Antigravity)
// Deactivating a skill moves its canonical directory and any managed/linked
// symlinks into sibling `skills-disabled` directories nothing scans, keeping
// the filesystem as the single source of truth with zero dangling symlinks.
const claudeHomeDirectory = () => path.join(os.homedir(), '.claude');
export const skillsDirectory = () => path.join(claudeHomeDirectory(), 'skills');
export const disabledSkillsDirectory = () => path.join(claudeHomeDirectory(), 'skills-disabled');

const agentsHomeDirectory = () => path.join(os.homedir(), '.agents');
export const agentsSkillsDirectory = () => path.join(agentsHomeDirectory(), 'skills');
export const disabledAgentsSkillsDirectory = () => path.join(agentsHomeDirectory(), 'skills-disabled');

const geminiConfigDirectory = () => path.join(os.homedir(), '.gemini', 'config');
export const geminiSkillsDirectory = () => path.join(geminiConfigDirectory(), 'skills');
export const disabledGeminiSkillsDirectory = () => path.join(geminiConfigDirectory(), 'skills-disabled');

const bundledSkillsReceiptPath = () => path.join(claudeHomeDirectory(), '.orion-bundled-skills.json');

const PROVIDER_ORDER = ['claude', 'antigravity', 'codex'];
const ROOT_PRIORITY = { claude: 0, agents: 1, gemini: 2 };

export const skillRoots = () => [
  {
    id: 'claude',
    label: 'Claude',
    activeDir: skillsDirectory(),
    disabledDir: disabledSkillsDirectory(),
    providers: ['claude'],
  },
  {
    id: 'agents',
    label: 'Antigravity & Codex',
    activeDir: agentsSkillsDirectory(),
    disabledDir: disabledAgentsSkillsDirectory(),
    providers: ['antigravity', 'codex'],
  },
  {
    id: 'gemini',
    label: 'Antigravity',
    activeDir: geminiSkillsDirectory(),
    disabledDir: disabledGeminiSkillsDirectory(),
    providers: ['antigravity'],
  },
];

const rootById = (rootId) => skillRoots().find((root) => root.id === rootId) ?? null;

const rootDirectoryFor = (rootId, enabled) => {
  const root = rootById(rootId);
  if (!root) return null;
  return enabled ? root.activeDir : root.disabledDir;
};

const allManagedRootDirectories = () =>
  skillRoots().flatMap((root) => [root.activeDir, root.disabledDir]);

const skillFileName = 'SKILL.md';
const archiveExtensions = new Set(['.zip']);
// Skills are small; these caps only stop a mis-picked folder (a repo, a home
// directory) from being walked or copied wholesale.
const maxTreeEntries = 5000;
const maxSearchDepth = 3;

const lstatSafe = async (target) => {
  try {
    return await fs.lstat(target);
  } catch {
    return null;
  }
};

const entryExists = async (target) => (await lstatSafe(target)) !== null;

const pathExists = async (target) => {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
};

const isDirectory = async (target) => {
  try {
    return (await fs.stat(target)).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Resolve a path to its canonical realpath when it exists, or resolve its
 * parent directory + basename when the leaf is missing (e.g. a dangling link
 * or not-yet-created destination on macOS where /var -> /private/var).
 */
const canonicalizePath = async (targetPath) => {
  try {
    return await fs.realpath(targetPath);
  } catch {
    const resolved = path.resolve(targetPath);
    const parent = path.dirname(resolved);
    const base = path.basename(resolved);
    if (parent === resolved) return resolved;
    try {
      return path.join(await fs.realpath(parent), base);
    } catch {
      return resolved;
    }
  }
};

/**
 * Resolve the physical path of `targetPath`'s parent directory without
 * following a symlink at the leaf itself. Used to check whether a symlink
 * directly targets a specific entry (rather than an external folder behind it).
 */
const physicalPathNoFollow = async (targetPath) => {
  const resolved = path.resolve(targetPath);
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);
  if (parent === resolved) return resolved;
  const physicalParent = await canonicalizePath(parent);
  return path.join(physicalParent, base);
};

const resolveSymlinkTarget = async (linkPath) => {
  try {
    const raw = await fs.readlink(linkPath);
    return { raw, resolved: path.resolve(path.dirname(linkPath), raw) };
  } catch {
    return null;
  }
};

const createDirectorySymlink = async (target, linkPath) => {
  await fs.mkdir(path.dirname(linkPath), { recursive: true });
  const resolvedTarget = path.resolve(target);
  // Directory junctions on Windows avoid requiring Administrator / Developer Mode.
  await fs.symlink(resolvedTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
};

const restoreRawSymlink = async (rawTarget, linkPath) => {
  await fs.mkdir(path.dirname(linkPath), { recursive: true });
  const target =
    process.platform === 'win32' && !path.isAbsolute(rawTarget)
      ? path.resolve(path.dirname(linkPath), rawTarget)
      : rawTarget;
  await fs.symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
};

const unlinkEntry = async (targetPath) => {
  try {
    await fs.unlink(targetPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    if (process.platform === 'win32' && (error?.code === 'EPERM' || error?.code === 'EISDIR')) {
      await fs.rmdir(targetPath);
      return;
    }
    throw error;
  }
};

const orderProviders = (providers) => {
  const unique = new Set(providers);
  return PROVIDER_ORDER.filter((provider) => unique.has(provider));
};

const readBundledSkillReceipts = async () => {
  try {
    const parsed = JSON.parse(await fs.readFile(bundledSkillsReceiptPath(), 'utf-8'));
    return {
      installed: new Set(Array.isArray(parsed?.installed) ? parsed.installed.filter(isSafeSkillId) : []),
      mirrored: new Set(Array.isArray(parsed?.mirrored) ? parsed.mirrored.filter(isSafeSkillId) : []),
    };
  } catch {
    return { installed: new Set(), mirrored: new Set() };
  }
};

const writeBundledSkillReceipts = async ({ installed, mirrored }) => {
  const receipt = bundledSkillsReceiptPath();
  const temporary = `${receipt}.${process.pid}.tmp`;
  await fs.mkdir(path.dirname(receipt), { recursive: true });
  await fs.writeFile(
    temporary,
    JSON.stringify(
      {
        installed: [...installed].sort(),
        mirrored: [...mirrored].sort(),
      },
      null,
      2
    )
  );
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

const pathWithinRoot = (candidate, root) =>
  candidate === root || candidate.startsWith(`${root}${path.sep}`);

const isInsideManagedRoots = async (target) => {
  const lexical = path.resolve(target);
  const physical = await physicalPathNoFollow(target);
  const roots = allManagedRootDirectories();
  const physicalRoots = await Promise.all(roots.map((root) => canonicalizePath(root)));
  return (
    roots.some((root) => pathWithinRoot(lexical, path.resolve(root))) ||
    physicalRoots.some((root) => pathWithinRoot(physical, root))
  );
};

/**
 * Find symlinks across all managed active/disabled skill roots whose direct
 * target (without following a symlink at the target itself) matches any path
 * in `directTargetPaths`. When `onlyDangling` is true, only matches symlinks
 * whose target is currently missing.
 */
const findSymlinksTargeting = async (
  directTargetPaths,
  { onlyDangling = false, excludePaths = [] } = {}
) => {
  const targetKeys = new Set(
    await Promise.all(directTargetPaths.filter(Boolean).map((target) => physicalPathNoFollow(target)))
  );
  if (targetKeys.size === 0) return [];
  const excluded = new Set(excludePaths.map((p) => path.resolve(p)));
  const matches = [];
  for (const root of skillRoots()) {
    for (const { dir, enabled } of [
      { dir: root.activeDir, enabled: true },
      { dir: root.disabledDir, enabled: false },
    ]) {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const entryPath = path.join(dir, entry.name);
        if (excluded.has(path.resolve(entryPath))) continue;
        const lstat = await lstatSafe(entryPath);
        if (!lstat?.isSymbolicLink()) continue;
        if (onlyDangling && (await isDirectory(entryPath))) continue;
        const link = await resolveSymlinkTarget(entryPath);
        if (!link) continue;
        const directTarget = await physicalPathNoFollow(link.resolved);
        if (targetKeys.has(directTarget)) {
          matches.push({
            root: root.id,
            id: entry.name,
            path: entryPath,
            enabled,
            isSymlink: true,
            rawTarget: link.raw,
            resolvedTarget: link.resolved,
            providers: root.providers,
          });
        }
      }
    }
  }
  return matches;
};

/**
 * Mirror a canonical skill directory into ~/.agents/skills/<id> via a managed
 * symlink so Antigravity and Codex pick it up automatically. Never clobbers an
 * unrelated real directory or symlink pointing to another skill.
 *
 * Returns `{ status: 'created' | 'exists' | 'collision' | 'error', error? }`.
 */
const ensureAgentsMirrorSymlink = async (id, canonicalTarget, { staleTargets = [] } = {}) => {
  if (!isSafeSkillId(id)) return { status: 'error', error: 'Invalid skill name.' };
  const linkPath = path.join(agentsSkillsDirectory(), id);
  const canonicalExpected = await canonicalizePath(canonicalTarget);
  const directExpected = await physicalPathNoFollow(canonicalTarget);
  const staleDirectSet = new Set(
    await Promise.all(staleTargets.filter(Boolean).map((p) => physicalPathNoFollow(p)))
  );

  // Clean up a stale disabled mirror ONLY if it points directly to the active
  // target or is a dangling symlink pointing to a removed stale target.
  const disabledLinkPath = path.join(disabledAgentsSkillsDirectory(), id);
  const disabledLstat = await lstatSafe(disabledLinkPath);
  if (disabledLstat?.isSymbolicLink()) {
    const link = await resolveSymlinkTarget(disabledLinkPath);
    if (link) {
      const linkDirect = await physicalPathNoFollow(link.resolved);
      const isDangling = !(await isDirectory(disabledLinkPath));
      if (linkDirect === directExpected || (isDangling && staleDirectSet.has(linkDirect))) {
        await unlinkEntry(disabledLinkPath).catch(() => {});
      }
    }
  }

  try {
    const existing = await lstatSafe(linkPath);
    if (existing) {
      if (!existing.isSymbolicLink()) return { status: 'collision' };
      const link = await resolveSymlinkTarget(linkPath);
      if (!link) return { status: 'collision' };
      const currentDirect = await physicalPathNoFollow(link.resolved);
      const currentCanonical = await canonicalizePath(link.resolved);
      if (currentCanonical === canonicalExpected && (await isDirectory(linkPath))) {
        return { status: 'exists' };
      }
      const isDangling = !(await isDirectory(linkPath));
      if (
        currentDirect !== directExpected &&
        !(isDangling && staleDirectSet.has(currentDirect))
      ) {
        // Symlink points to an unrelated skill; leave it untouched.
        return { status: 'collision' };
      }
      await unlinkEntry(linkPath);
    }

    await createDirectorySymlink(canonicalTarget, linkPath);
    return { status: 'created' };
  } catch (error) {
    return { status: 'error', error: error?.message || String(error) };
  }
};

/**
 * Install first-party skills exactly once and mirror them into ~/.agents/skills.
 * Existing active or inactive skills win, so the Settings toggle is authoritative
 * and deleting a bundled skill does not make it reappear on every launch.
 */
export const installBundledSkillsFrom = async (sourceRoot) => {
  if (!(await isDirectory(sourceRoot))) return { installed: [], skipped: [] };
  const receipts = await readBundledSkillReceipts();
  const installed = [];
  const skipped = [];
  let mirroredAny = false;
  const entries = await fs.readdir(sourceRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeSkillId(entry.name)) continue;
    const source = path.join(sourceRoot, entry.name);
    if (!(await hasSkillFile(source))) continue;

    const active = path.join(skillsDirectory(), entry.name);
    const inactive = path.join(disabledSkillsDirectory(), entry.name);
    if (receipts.installed.has(entry.name) || (await entryExists(active)) || (await entryExists(inactive))) {
      receipts.installed.add(entry.name);
      // One-time upgrade migration: mirror already-installed active bundled
      // skills into ~/.agents/skills if the user hasn't disabled/removed them.
      if (!receipts.mirrored.has(entry.name)) {
        if (
          (await isDirectory(active)) &&
          !(await entryExists(path.join(agentsSkillsDirectory(), entry.name))) &&
          !(await entryExists(path.join(disabledAgentsSkillsDirectory(), entry.name)))
        ) {
          const outcome = await ensureAgentsMirrorSymlink(entry.name, active);
          if (outcome.status === 'created') {
            mirroredAny = true;
            receipts.mirrored.add(entry.name);
          } else if (outcome.status !== 'error') {
            // Exists or collision: don't retry forever. Transient 'error' stays
            // unrecorded so a later launch can retry.
            receipts.mirrored.add(entry.name);
          }
        } else {
          receipts.mirrored.add(entry.name);
        }
      }
      skipped.push(entry.name);
      continue;
    }

    await fs.mkdir(skillsDirectory(), { recursive: true });
    const staging = await fs.mkdtemp(path.join(skillsDirectory(), '.orion-bundled-skill-'));
    try {
      const staged = path.join(staging, entry.name);
      await fs.cp(source, staged, { recursive: true, dereference: true });
      await fs.rename(staged, active);
      const mirrorOutcome = await ensureAgentsMirrorSymlink(entry.name, active, {
        staleTargets: [inactive],
      });
      if (mirrorOutcome.status === 'created') mirroredAny = true;
      receipts.installed.add(entry.name);
      if (mirrorOutcome.status !== 'error') {
        receipts.mirrored.add(entry.name);
      }
      installed.push(entry.name);
    } finally {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }
  await writeBundledSkillReceipts(receipts);
  return { installed, skipped, ...(mirroredAny ? { mirrored: true } : {}) };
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

const scanRootDirectory = async (root, dir, enabled) => {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const locations = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const directory = path.join(dir, entry.name);
    const lstat = await lstatSafe(directory);
    if (!lstat) continue;
    const isSymlink = lstat.isSymbolicLink();
    // Symlinked skill directories are common for shared and externally-managed skills.
    if (!lstat.isDirectory() && !(isSymlink && (await isDirectory(directory)))) continue;
    if (!(await hasSkillFile(directory))) continue;
    const realPath = await canonicalizePath(directory);
    locations.push({
      root: root.id,
      id: entry.name,
      path: directory,
      enabled,
      isSymlink,
      realPath,
      providers: root.providers,
    });
  }
  return locations;
};

const compareLocations = (a, b) => {
  if (a.isSymlink !== b.isSymlink) return a.isSymlink ? 1 : -1;
  if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
  const priorityDiff = (ROOT_PRIORITY[a.root] ?? 99) - (ROOT_PRIORITY[b.root] ?? 99);
  if (priorityDiff !== 0) return priorityDiff;
  return a.path.localeCompare(b.path);
};

/**
 * Scan Claude, ~/.agents/skills, and ~/.gemini/config/skills (active and
 * disabled) and deduplicate symlinked folders by canonical realPath.
 */
const scanSkillGroups = async () => {
  const scans = [];
  for (const root of skillRoots()) {
    scans.push(scanRootDirectory(root, root.activeDir, true));
    scans.push(scanRootDirectory(root, root.disabledDir, false));
  }
  const allLocations = (await Promise.all(scans)).flat();

  const grouped = new Map();
  for (const loc of allLocations) {
    let bucket = grouped.get(loc.realPath);
    if (!bucket) {
      bucket = [];
      grouped.set(loc.realPath, bucket);
    }
    bucket.push(loc);
  }

  const groups = [];
  for (const [realPath, locations] of grouped.entries()) {
    locations.sort(compareLocations);
    const canonical = locations.find((loc) => !loc.isSymlink) ?? null;
    const primary = canonical ?? locations[0];
    const enabled = locations.some((loc) => loc.enabled);
    const activeProviders = orderProviders(
      locations.filter((loc) => loc.enabled).flatMap((loc) => loc.providers)
    );
    const allProviders = orderProviders(locations.flatMap((loc) => loc.providers));
    const providers = enabled ? activeProviders : allProviders;
    groups.push({
      id: primary.id,
      path: primary.path,
      realPath,
      enabled,
      canonical,
      primary,
      locations,
      providers,
      activeProviders,
      allProviders,
      isExternalSymlink: canonical === null,
    });
  }
  return groups;
};

const readSkillGroup = async (group) => {
  let raw;
  try {
    raw = await fs.readFile(path.join(group.realPath, skillFileName), 'utf-8');
  } catch {
    return null;
  }
  const fields = parseSkillFrontmatter(raw);
  const stats = await fs.stat(group.realPath).catch(() => null);
  const { bytes, files } = await measureTree(group.realPath);
  const id = group.id;
  return {
    id,
    name: String(fields.name || id).trim() || id,
    description: String(fields.description || '').trim(),
    version: fields.version ? String(fields.version) : null,
    license: fields.license ? String(fields.license) : null,
    path: group.path,
    realPath: group.realPath,
    // Handed to the renderer so opening a skill in the Code tab doesn't have
    // to join paths itself.
    skillFile: path.join(group.path, skillFileName),
    enabled: group.enabled,
    scope: 'user',
    providers: group.providers,
    locations: group.locations.map(({ root, path: locPath, enabled, isSymlink }) => ({
      root,
      path: locPath,
      enabled,
      isSymlink,
    })),
    isExternalSymlink: group.isExternalSymlink,
    bytes,
    files,
    updatedAt: stats?.mtime ? stats.mtime.toISOString() : null,
  };
};

export const listSkills = async () => {
  const roots = skillRoots().map(({ id, label, activeDir, disabledDir, providers }) => ({
    id,
    label,
    path: activeDir,
    disabledPath: disabledDir,
    providers,
  }));
  try {
    const groups = await scanSkillGroups();
    const entries = (await Promise.all(groups.map(readSkillGroup))).filter(Boolean);
    const skills = entries.sort(
      (a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
        a.path.localeCompare(b.path)
    );
    return {
      ok: true,
      skills,
      skillsPath: skillsDirectory(),
      disabledPath: disabledSkillsDirectory(),
      roots,
    };
  } catch (error) {
    return {
      ok: false,
      skills: [],
      skillsPath: skillsDirectory(),
      disabledPath: disabledSkillsDirectory(),
      roots,
      error: error?.message || String(error),
    };
  }
};

export const locateSkillDirectory = async ({ id, skillPath, enabled }) => {
  if (!isSafeSkillId(id)) return null;
  const roots = skillRoots();
  if (typeof skillPath === 'string') {
    const resolved = path.resolve(skillPath);
    const candidates = roots.flatMap((root) => [
      { directory: path.join(root.activeDir, id), enabled: true },
      { directory: path.join(root.disabledDir, id), enabled: false },
    ]);
    const exact = candidates.find(
      (candidate) =>
        path.resolve(candidate.directory) === resolved &&
        (typeof enabled !== 'boolean' || candidate.enabled === enabled)
    );
    if (!exact || !(await entryExists(exact.directory))) return null;
    return exact;
  }
  if (typeof enabled === 'boolean') {
    const claudeCandidate = path.join(
      enabled === false ? disabledSkillsDirectory() : skillsDirectory(),
      id
    );
    if (await entryExists(claudeCandidate)) {
      return { directory: claudeCandidate, enabled: enabled !== false };
    }
    const otherMatches = [];
    for (const root of roots) {
      if (root.id === 'claude') continue;
      const expected = path.join(enabled === false ? root.disabledDir : root.activeDir, id);
      if (await entryExists(expected)) otherMatches.push(expected);
    }
    if (otherMatches.length === 1) {
      return { directory: otherMatches[0], enabled: enabled !== false };
    }
  }
  // Never guess active-first: duplicate IDs can legitimately exist after a
  // manual filesystem move, and guessing can delete or reveal the wrong row.
  return null;
};

const locateSkillGroup = async ({ id, skillPath, enabled }) => {
  if (!isSafeSkillId(id)) return null;
  const groups = await scanSkillGroups();
  if (typeof skillPath === 'string' && skillPath) {
    const resolved = path.resolve(skillPath);
    const match = groups.find(
      (group) =>
        group.locations.some((loc) => path.resolve(loc.path) === resolved) &&
        (typeof enabled !== 'boolean' || group.enabled === enabled)
    );
    return match ?? null;
  }
  if (typeof enabled === 'boolean') {
    const matches = groups.filter(
      (group) =>
        group.enabled === enabled &&
        (group.id === id || group.locations.some((loc) => loc.id === id))
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      // Legacy pathless calls target Claude's copy when unambiguous.
      const claudeMatches = matches.filter((group) =>
        group.locations.some((loc) => loc.root === 'claude')
      );
      if (claudeMatches.length === 1) return claudeMatches[0];
    }
  }
  return null;
};

const movePath = async (from, to) => {
  await fs.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.rename(from, to);
  } catch (error) {
    // EXDEV happens when a skill was installed on another volume and bind-mounted.
    if (error?.code !== 'EXDEV') throw error;
    const tempDest = `${to}.orion-move-${process.pid}-${Date.now()}`;
    try {
      await fs.cp(from, tempDest, { recursive: true, verbatimSymlinks: true });
      await fs.rename(tempDest, to);
    } catch (copyError) {
      await fs.rm(tempDest, { recursive: true, force: true }).catch(() => {});
      throw copyError;
    }
    await fs.rm(from, { recursive: true, force: true });
  }
};

export const setSkillEnabled = async ({ id, skillPath, enabled }) => {
  if (!isSafeSkillId(id)) return { ok: false, error: 'Invalid skill name.' };
  const want = enabled !== false;
  try {
    const groups = await scanSkillGroups();
    let group = null;
    if (typeof skillPath === 'string' && skillPath) {
      const resolved = path.resolve(skillPath);
      group =
        groups.find((candidate) =>
          candidate.locations.some((loc) => path.resolve(loc.path) === resolved)
        ) ?? null;
      if (!group) {
        return { ok: false, error: `"${id}" is no longer installed.` };
      }
    } else {
      const byId = groups.filter(
        (candidate) =>
          candidate.id === id || candidate.locations.some((loc) => loc.id === id)
      );
      const needingChange = byId.filter((candidate) => candidate.enabled !== want);
      if (needingChange.length === 1) {
        group = needingChange[0];
      } else if (needingChange.length > 1) {
        const claudeMatches = needingChange.filter((candidate) =>
          candidate.locations.some((loc) => loc.root === 'claude')
        );
        if (claudeMatches.length === 1) {
          group = claudeMatches[0];
        } else {
          return {
            ok: false,
            error: `Multiple skills named "${id}" exist; pass the skill path to choose which one to toggle.`,
          };
        }
      }
      if (!group) {
        // Already in the requested state is a success, not an error.
        if (byId.some((candidate) => candidate.enabled === want)) return { ok: true };
        return { ok: false, error: `"${id}" is no longer installed.` };
      }
    }

    if (group.locations.every((loc) => loc.enabled === want)) {
      return { ok: true };
    }

    const canonical = group.canonical;
    const canonicalFrom = canonical ? canonical.path : null;
    const canonicalTo = canonical
      ? canonical.enabled === want
        ? canonical.path
        : path.join(rootDirectoryFor(canonical.root, want), canonical.id)
      : null;
    const canonicalMoves = Boolean(canonical && canonicalFrom !== canonicalTo);

    // Gather every symlink in the group plus any extra symlinks directly
    // targeting a canonical directory that is moving.
    const symlinkByPath = new Map();
    for (const loc of group.locations) {
      if (loc.isSymlink) symlinkByPath.set(path.resolve(loc.path), loc);
    }
    if (canonicalMoves) {
      const extra = await findSymlinksTargeting([canonicalFrom], {
        excludePaths: [...symlinkByPath.keys()],
      });
      for (const loc of extra) {
        symlinkByPath.set(path.resolve(loc.path), loc);
      }
    }

    const plannedDirectTargets = new Set(
      await Promise.all(
        [canonicalFrom, canonicalTo, group.realPath]
          .filter(Boolean)
          .map((p) => physicalPathNoFollow(p))
      )
    );

    // Pre-flight collision checks before mutating anything on disk.
    if (canonicalMoves && (await entryExists(canonicalTo))) {
      return {
        ok: false,
        error: `Another skill folder named "${canonical.id}" already exists in ${path.dirname(canonicalTo)}.`,
      };
    }

    const symlinkOps = [];
    for (const loc of symlinkByPath.values()) {
      const destPath =
        loc.enabled === want ? loc.path : path.join(rootDirectoryFor(loc.root, want), loc.id);
      const movingLocation = path.resolve(destPath) !== path.resolve(loc.path);
      const linkInfo = await resolveSymlinkTarget(loc.path);

      let replaceStaleDest = null;
      if (movingLocation) {
        const destStat = await lstatSafe(destPath);
        if (destStat) {
          let canReplace = false;
          let staleRawTarget = null;
          if (destStat.isSymbolicLink() && !(await isDirectory(destPath))) {
            const destLink = await resolveSymlinkTarget(destPath);
            if (
              destLink &&
              plannedDirectTargets.has(await physicalPathNoFollow(destLink.resolved))
            ) {
              canReplace = true;
              staleRawTarget = destLink.raw;
            }
          }
          if (!canReplace) {
            return {
              ok: false,
              error: `Another skill folder named "${loc.id}" already exists in ${path.dirname(destPath)}.`,
            };
          }
          replaceStaleDest = { rawTarget: staleRawTarget };
        }
      }

      if (canonical) {
        // Retarget symlink to the canonical folder's destination so it never dangles.
        symlinkOps.push({
          from: loc.path,
          to: destPath,
          oldRawTarget: linkInfo?.raw ?? canonicalFrom,
          newTarget: canonicalTo,
          preserveRaw: false,
          replaceStaleDest,
        });
      } else {
        // External symlink: check whether it is chained through a managed root
        // (even if stationary!) so moving another alias never leaves it dangling.
        const rawTarget = linkInfo?.raw ?? group.realPath;
        const resolvedOld = linkInfo?.resolved ?? group.realPath;
        const isChainedInsideManaged = await isInsideManagedRoots(resolvedOld);
        if (!movingLocation && !isChainedInsideManaged) continue;

        let preservesTarget = false;
        if (movingLocation && !isChainedInsideManaged) {
          if (path.isAbsolute(rawTarget)) {
            preservesTarget = true;
          } else {
            const physicalDestParent = await canonicalizePath(path.dirname(destPath));
            const resolvedAtDest = await canonicalizePath(path.resolve(physicalDestParent, rawTarget));
            preservesTarget = resolvedAtDest === group.realPath;
          }
        }
        symlinkOps.push({
          from: loc.path,
          to: destPath,
          oldRawTarget: rawTarget,
          newTarget: group.realPath,
          preserveRaw: preservesTarget,
          replaceStaleDest,
        });
      }
    }

    const completed = [];
    try {
      if (canonicalMoves) {
        await movePath(canonicalFrom, canonicalTo);
        completed.push({ kind: 'canonical', from: canonicalFrom, to: canonicalTo });
      }
      for (const op of symlinkOps) {
        if (op.replaceStaleDest) {
          await unlinkEntry(op.to);
          completed.push({
            kind: 'unlinked',
            path: op.to,
            oldTarget: op.replaceStaleDest.rawTarget,
          });
        }
        if (op.preserveRaw) {
          await movePath(op.from, op.to);
          completed.push({ kind: 'move', from: op.from, to: op.to });
        } else if (path.resolve(op.from) !== path.resolve(op.to)) {
          // Create destination link FIRST so a failure never leaves the original missing.
          await createDirectorySymlink(op.newTarget, op.to);
          completed.push({ kind: 'created', path: op.to });
          await unlinkEntry(op.from);
          completed.push({ kind: 'unlinked', path: op.from, oldTarget: op.oldRawTarget });
        } else {
          // In-place retarget: record the unlink before recreating so rollback restores it.
          await unlinkEntry(op.from);
          completed.push({ kind: 'unlinked', path: op.from, oldTarget: op.oldRawTarget });
          await createDirectorySymlink(op.newTarget, op.to);
          completed.push({ kind: 'created', path: op.to });
        }
      }
    } catch (error) {
      // Best-effort rollback in reverse order if a later filesystem op failed.
      for (const step of completed.reverse()) {
        try {
          if (step.kind === 'canonical' || step.kind === 'move') {
            await movePath(step.to, step.from);
          } else if (step.kind === 'created') {
            await unlinkEntry(step.path);
          } else if (step.kind === 'unlinked' && step.oldTarget) {
            await restoreRawSymlink(step.oldTarget, step.path);
          }
        } catch {
          // Keep unwinding remaining steps.
        }
      }
      throw error;
    }

    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
};

const collectDeleteTargets = async (group) => {
  const canonical = group.canonical;
  const symlinksToRemove = new Map();
  for (const loc of group.locations) {
    if (loc.isSymlink) {
      const linkInfo = await resolveSymlinkTarget(loc.path);
      symlinksToRemove.set(path.resolve(loc.path), {
        path: loc.path,
        rawTarget: linkInfo?.raw ?? group.realPath,
      });
    }
  }

  if (canonical) {
    // Also clean up any symlink directly pointing at this canonical folder.
    const directExtras = await findSymlinksTargeting([canonical.path], {
      excludePaths: [...symlinksToRemove.keys()],
    });
    for (const link of directExtras) {
      symlinksToRemove.set(path.resolve(link.path), { path: link.path, rawTarget: link.rawTarget });
    }
    // Only clean up a dangling symlink pointing at the sibling active/disabled
    // path if that counterpart folder does NOT exist (so deleting a disabled
    // duplicate never unlinks a separate active skill with the same name).
    const counterpartDir = rootDirectoryFor(canonical.root, !canonical.enabled);
    const counterpartPath = counterpartDir ? path.join(counterpartDir, canonical.id) : null;
    if (counterpartPath && !(await entryExists(counterpartPath))) {
      const danglingCounterparts = await findSymlinksTargeting([counterpartPath], {
        onlyDangling: true,
        excludePaths: [...symlinksToRemove.keys()],
      });
      for (const link of danglingCounterparts) {
        symlinksToRemove.set(path.resolve(link.path), { path: link.path, rawTarget: link.rawTarget });
      }
    }
  }

  return [...symlinksToRemove.values()];
};

export const deleteSkill = async ({
  window,
  id,
  skillPath,
  enabled,
  confirm = true,
  trashItem = (target) => shell.trashItem(target),
}) => {
  if (!isSafeSkillId(id)) return { ok: false, error: 'Invalid skill name.' };
  const initialGroup = await locateSkillGroup({ id, skillPath, enabled });
  if (!initialGroup) return { ok: false, error: `"${id}" is no longer installed.` };

  const initialCanonical = initialGroup.canonical;
  const initialCanonicalStat = initialCanonical ? await lstatSafe(initialCanonical.path) : null;
  const initialSymlinks = await collectDeleteTargets(initialGroup);

  if (confirm) {
    const symlinkPaths = initialSymlinks.map((entry) => entry.path);
    let options;
    if (initialGroup.isExternalSymlink) {
      const plural = symlinkPaths.length !== 1;
      options = {
        type: 'warning',
        buttons: ['Remove', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
        message: `Remove the "${id}" skill link${plural ? 's' : ''}?`,
        detail: `${symlinkPaths.join('\n')}\n\nOnly the symlink${plural ? 's are' : ' is'} removed. The linked folder (${initialGroup.realPath}) is left untouched.`,
      };
    } else {
      const targetDir = initialCanonical.path;
      const linkNote =
        symlinkPaths.length > 0
          ? ` and ${symlinkPaths.length === 1 ? 'its linked entry is' : `its ${symlinkPaths.length} linked entries are`} removed`
          : '';
      options = {
        type: 'warning',
        buttons: ['Delete', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
        message: `Delete the "${id}" skill?`,
        detail: `${targetDir}\n\nThe folder is moved to the Trash${linkNote}.`,
      };
    }
    const { response } = window
      ? await dialog.showMessageBox(window, options)
      : await dialog.showMessageBox(options);
    if (response !== 0) return { ok: true, cancelled: true };
  }

  // Revalidate identity after confirmation so a concurrent replacement while
  // the dialog was open can never be deleted by mistake.
  const activeGroup = confirm
    ? await locateSkillGroup({ id, skillPath: initialGroup.path, enabled: initialGroup.enabled })
    : initialGroup;
  if (!activeGroup) return { ok: false, error: `"${id}" is no longer installed.` };
  if (confirm) {
    const currentCanonical = activeGroup.canonical;
    const currentStat = currentCanonical ? await lstatSafe(currentCanonical.path) : null;
    const sameIdentity =
      activeGroup.realPath === initialGroup.realPath &&
      activeGroup.isExternalSymlink === initialGroup.isExternalSymlink &&
      (currentCanonical?.path ?? null) === (initialCanonical?.path ?? null) &&
      (!initialCanonicalStat?.ino || currentStat?.ino === initialCanonicalStat.ino);
    if (!sameIdentity) {
      return {
        ok: false,
        error: `"${id}" changed on disk before it could be deleted. Refresh and try again.`,
      };
    }
  }

  const symlinksToRemove = confirm ? await collectDeleteTargets(activeGroup) : initialSymlinks;
  const unlinked = [];
  const restoreUnlinked = async () => {
    for (const item of unlinked.reverse()) {
      await restoreRawSymlink(item.rawTarget, item.path).catch(() => {});
    }
  };

  // Unlink symlinks first so nothing is left dangling, rolling back if anything fails.
  try {
    for (const item of symlinksToRemove) {
      await unlinkEntry(item.path);
      unlinked.push(item);
    }
  } catch (error) {
    await restoreUnlinked();
    return { ok: false, error: error?.message || String(error) };
  }

  let permanentlyDeleted = false;
  if (!activeGroup.isExternalSymlink) {
    const targetDir = activeGroup.canonical.path;
    try {
      await trashItem(targetDir);
    } catch {
      // Trash can be unavailable (no Finder session, a network volume) — the
      // user asked for the skill to be gone either way.
      try {
        await fs.rm(targetDir, { recursive: true, force: true });
        permanentlyDeleted = true;
      } catch (error) {
        await restoreUnlinked();
        return { ok: false, error: error?.message || String(error) };
      }
    }
  }

  return permanentlyDeleted ? { ok: true, permanentlyDeleted: true } : { ok: true };
};

export const revealSkill = async ({ id, skillPath, enabled }) => {
  const group = await locateSkillGroup({ id, skillPath, enabled });
  const directory =
    group?.path ?? (await locateSkillDirectory({ id, skillPath, enabled }))?.directory ?? null;
  if (!directory) return { ok: false, error: `"${id}" is no longer installed.` };
  const skillFile = path.join(directory, skillFileName);
  shell.showItemInFolder((await pathExists(skillFile)) ? skillFile : directory);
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

  const canonicalSource = await canonicalizePath(sourceDirectory);
  if (
    (await isInsideManagedRoots(sourceDirectory)) ||
    (await isInsideManagedRoots(canonicalSource))
  ) {
    return { result: { id, name, status: 'skipped', error: 'Already installed.' }, overwriteAll };
  }

  const enabledTarget = path.join(skillsDirectory(), id);
  const disabledTarget = path.join(disabledSkillsDirectory(), id);
  const existing = (await entryExists(enabledTarget))
    ? enabledTarget
    : (await entryExists(disabledTarget))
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

  // Record ONLY symlinks whose direct target is the disabled entry being
  // replaced — never unrelated symlinks pointing at an external folder behind it.
  const symlinksToExisting =
    existing && existing === disabledTarget ? await findSymlinksTargeting([disabledTarget]) : [];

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

    // Retarget disabled symlinks that pointed directly at the replaced disabled
    // entry: create the active link FIRST when the destination is free, then
    // remove the now-dead disabled symlink.
    const warnings = [];
    for (const link of symlinksToExisting) {
      try {
        const activeLinkPath = path.join(rootDirectoryFor(link.root, true), link.id);
        if (!(await entryExists(activeLinkPath))) {
          await createDirectorySymlink(enabledTarget, activeLinkPath);
          await unlinkEntry(link.path);
        } else {
          // Remove the now-dangling disabled link (its target was replaced),
          // but never overwrite the unrelated entry occupying activeLinkPath.
          const activeStat = await lstatSafe(activeLinkPath);
          const alreadyPointsHere =
            activeStat?.isSymbolicLink() &&
            (await canonicalizePath(activeLinkPath)) === (await canonicalizePath(enabledTarget));
          await unlinkEntry(link.path);
          if (!alreadyPointsHere) {
            warnings.push(`Could not restore link at ${activeLinkPath} because another entry already exists there.`);
          }
        }
      } catch (linkError) {
        warnings.push(`Could not update linked entry at ${link.path}: ${linkError?.message || String(linkError)}`);
      }
    }

    // Mirror into ~/.agents/skills/<id> so Antigravity & Codex see imported skills.
    const mirrorOutcome = await ensureAgentsMirrorSymlink(id, enabledTarget, {
      staleTargets: existing === disabledTarget ? [disabledTarget] : [],
    });
    if (mirrorOutcome.status === 'collision') {
      warnings.push(
        `Not mirrored to ~/.agents/skills/${id} because another folder with that name already exists there.`
      );
    } else if (mirrorOutcome.status === 'error') {
      warnings.push(`Could not mirror to ~/.agents/skills/${id}: ${mirrorOutcome.error}`);
    }

    return {
      result: {
        id,
        name,
        status: existing ? 'replaced' : 'imported',
        ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
      },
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
