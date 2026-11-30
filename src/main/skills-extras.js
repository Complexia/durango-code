import { dialog } from 'electron';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  analyzeSkillDiagnostics,
  antigravityCliSkillsDirectory,
  collectSkillSources,
  deleteSkill,
  enqueueSkillMutation,
  estimateSkillPromptTokens,
  extractArchive,
  installSkillFrom,
  isPathInside,
  isRootRedirected,
  isSafeSkillId,
  locateSkillDirectory,
  managedSkillRoots,
  parseSkillFrontmatter,
  projectSkillRoots,
  resolveContainedSkillFile,
  resolveScopeContext,
  sanitizeSkillId,
  setSkillEnabled,
} from './skills.js';

const SKILL_FILE_NAME = 'SKILL.md';
const VALID_PROVIDERS = new Set(['claude', 'antigravity', 'codex']);
const MAX_READ_SKILL_MD_BYTES = 256 * 1024;
const MAX_SKILL_FILE_BYTES = 512 * 1024;
const MAX_SKILL_FILES_LIST = 200;
const MAX_SKILL_FILES_DEPTH = 5;
const MAX_URL_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const MAX_URL_MARKDOWN_BYTES = 512 * 1024;
const DEFAULT_URL_TIMEOUT_MS = 25_000;
const DEFAULT_BUNDLE_MAX_BYTES = 4 * 1024 * 1024;
const MAX_ZIP_EXPORT_BYTES = 25 * 1024 * 1024;

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.heic',
  '.heif',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.wasm',
  '.mp4',
  '.mov',
  '.webm',
  '.mp3',
  '.wav',
  '.ogg',
  '.flac',
  '.sqlite',
  '.db',
]);

// --- Shared internal helpers ---

const safeLstat = async (target) => {
  try {
    return await fs.lstat(target);
  } catch {
    return null;
  }
};

const isDirectory = async (target) => {
  try {
    return (await fs.stat(target)).isDirectory();
  } catch {
    return false;
  }
};

const hasSkillFile = async (directory) => {
  try {
    return (await fs.stat(path.join(directory, SKILL_FILE_NAME))).isFile();
  } catch {
    return false;
  }
};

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

const readBoundedUtf8 = async (filePath, maxBytes = MAX_READ_SKILL_MD_BYTES) => {
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      const err = new Error(`Expected a regular file at "${filePath}".`);
      err.code = 'EISDIR';
      throw err;
    }
    const bytesToRead = Math.min(stat.size, maxBytes);
    if (bytesToRead <= 0) return { text: '', size: stat.size, truncated: false };
    const buffer = Buffer.alloc(bytesToRead);
    let offset = 0;
    while (offset < bytesToRead) {
      const { bytesRead } = await handle.read(buffer, offset, bytesToRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return {
      text: buffer.subarray(0, offset).toString('utf-8'),
      size: stat.size,
      truncated: stat.size > maxBytes,
    };
  } finally {
    await handle.close().catch(() => {});
  }
};

const writeFileAtomic = async (targetPath, content) => {
  const dir = path.dirname(targetPath);
  const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = path.join(dir, `.orion-skill-write-${nonce}.tmp`);
  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.writeFile(tmpPath, content);
    await fs.rename(tmpPath, targetPath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
};

const validateProvidersInput = (providers, defaultAll = false) => {
  if (providers === undefined || providers === null) {
    return defaultAll
      ? { ok: true, explicit: false, desired: { claude: true, antigravity: true, codex: true } }
      : { ok: true, explicit: false, desired: null };
  }
  if (typeof providers !== 'object' || Array.isArray(providers)) {
    return { ok: false, error: 'Invalid providers map.' };
  }
  for (const [key, value] of Object.entries(providers)) {
    if (!VALID_PROVIDERS.has(key)) {
      return { ok: false, error: `Unknown skill provider "${key}".` };
    }
    if (typeof value !== 'boolean') {
      return { ok: false, error: `Invalid enabled value for provider "${key}".` };
    }
  }
  const desired = {
    claude: providers.claude === true,
    antigravity: providers.antigravity === true,
    codex: providers.codex === true,
  };
  if (desired.antigravity === false && desired.codex === true) {
    return {
      ok: false,
      error: 'Codex shares .agents/skills with Antigravity and cannot be enabled while disabling Antigravity.',
    };
  }
  return { ok: true, explicit: true, desired };
};

const formatYamlField = (key, rawValue) => {
  const value = String(rawValue ?? '').replace(/\r\n/g, '\n').trim();
  if (!value) return null;
  if (value.includes('\n')) {
    const indented = value
      .split('\n')
      .map((line) => (line ? `  ${line}` : ''))
      .join('\n');
    return `${key}: |\n${indented}`;
  }
  const needsQuotes =
    /^(?:true|false|yes|no|null|~|[-+]?\d+(?:\.\d+)?)$/i.test(value) ||
    /^[-?:,[\]{}#&*!|>'"%@`]/.test(value) ||
    /:\s|#|["']/.test(value);
  if (!needsQuotes) return `${key}: ${value}`;
  if (!value.includes("'")) return `${key}: '${value}'`;
  return `${key}: "${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
};

const buildSkillMarkdown = ({ name, description, instructions, version }) => {
  const fmLines = ['---'];
  const nameLine = formatYamlField('name', name);
  if (nameLine) fmLines.push(nameLine);
  const descLine = formatYamlField('description', description);
  if (descLine) fmLines.push(descLine);
  const versionLine = formatYamlField('version', version);
  if (versionLine) fmLines.push(versionLine);
  fmLines.push('---');

  const trimmedInstructions = typeof instructions === 'string' ? instructions.trim() : '';
  const body =
    trimmedInstructions ||
    [
      `# ${String(name).trim()}`,
      '',
      'Describe when the agent should use this skill and the steps it should follow.',
      '',
      '## Guidelines',
      '',
      '- Keep instructions clear, specific, and actionable.',
      '- Include concrete examples, commands, or verification checks where helpful.',
    ].join('\n');

  return `${fmLines.join('\n')}\n\n${body}\n`;
};

const normalizeRelativeSkillFilePath = (relPath) => {
  if (typeof relPath !== 'string') return { ok: false, error: 'File path is required.' };
  if (!relPath || relPath.includes('\0')) return { ok: false, error: 'Invalid file path.' };
  if (path.isAbsolute(relPath) || relPath.startsWith('/') || relPath.startsWith('\\') || /^[A-Za-z]:/.test(relPath)) {
    return { ok: false, error: 'File path must be relative to the skill directory.' };
  }
  const normalized = relPath.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (segments.length === 0) return { ok: false, error: 'Invalid file path.' };
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment === '.git') {
      return { ok: false, error: 'Invalid or unsafe relative file path.' };
    }
  }
  return { ok: true, normalized: segments.join('/'), segments };
};

const isEditableFile = (relPath, size) => {
  if (size > MAX_SKILL_FILE_BYTES) return false;
  const ext = path.extname(relPath).toLowerCase();
  if (ext && BINARY_EXTENSIONS.has(ext)) return false;
  return true;
};

const pickAntigravityOnlyRoot = (ctx) =>
  ctx.scope === 'user'
    ? ctx.roots.find((root) => root.key === 'gemini-user') ?? ctx.roots.find((root) => root.key === 'gemini') ?? null
    : ctx.roots.find((root) => root.key === 'gemini') ?? null;

/**
 * Locate a skill directory and verify its canonical path and project containment.
 */
const locateVerifiedSkill = async ({ id, skillPath, enabled, scope = 'user', projectDir, allowedProjectDirs }) => {
  if (!isSafeSkillId(id)) return { ok: false, error: 'Invalid skill name.' };
  const ctx = await resolveScopeContext({ scope, projectDir, skillPath, id, allowedProjectDirs });
  if (!ctx.ok) return { ok: false, error: ctx.error };

  let located = null;
  if (typeof skillPath === 'string' && skillPath) {
    located = await locateSkillDirectory({
      id,
      skillPath,
      enabled,
      scope: ctx.scope,
      projectDir: ctx.canonicalProjectDir ?? projectDir,
      allowedProjectDirs,
    });
    // Mixed-state rows (e.g. parked canonical folder with active symlink) may pass
    // aggregate enabled=true while skillPath points to disabledDir: retry without enabled filter.
    if (!located && typeof enabled === 'boolean') {
      located = await locateSkillDirectory({
        id,
        skillPath,
        scope: ctx.scope,
        projectDir: ctx.canonicalProjectDir ?? projectDir,
        allowedProjectDirs,
      });
    }
  } else if (typeof enabled === 'boolean') {
    located = await locateSkillDirectory({
      id,
      enabled,
      scope: ctx.scope,
      projectDir: ctx.canonicalProjectDir ?? projectDir,
      allowedProjectDirs,
    });
  } else {
    const [activeMatch, disabledMatch] = await Promise.all([
      locateSkillDirectory({
        id,
        enabled: true,
        scope: ctx.scope,
        projectDir: ctx.canonicalProjectDir ?? projectDir,
        allowedProjectDirs,
      }),
      locateSkillDirectory({
        id,
        enabled: false,
        scope: ctx.scope,
        projectDir: ctx.canonicalProjectDir ?? projectDir,
        allowedProjectDirs,
      }),
    ]);
    if (activeMatch && disabledMatch) {
      const [realActive, realDisabled] = await Promise.all([
        fs.realpath(activeMatch.directory).catch(() => null),
        fs.realpath(disabledMatch.directory).catch(() => null),
      ]);
      if (realActive && realDisabled && realActive === realDisabled) {
        located = activeMatch;
      } else {
        return { ok: false, error: `Multiple versions of "${id}" exist; specify skillPath or enabled.` };
      }
    } else {
      located = activeMatch || disabledMatch;
    }
  }

  if (!located) return { ok: false, error: `"${id}" is no longer installed.` };

  const canonicalPath = await fs.realpath(located.directory).catch(() => null);
  if (!canonicalPath || !(await isDirectory(canonicalPath))) {
    return { ok: false, error: `"${id}" is no longer installed or points to a missing folder.` };
  }

  if (ctx.scope === 'project' && !isPathInside(canonicalPath, ctx.canonicalProjectDir)) {
    return { ok: false, error: `"${id}" points outside the project directory and cannot be accessed.` };
  }

  return { ok: true, ctx, located, canonicalPath };
};

/**
 * List regular files inside a canonical skill directory, skipping `.git`/`.DS_Store`
 * and any symlinks escaping the skill directory (or project directory).
 */
const listSkillRegularFiles = async (
  canonicalPath,
  { maxFiles = MAX_SKILL_FILES_LIST, maxDepth = MAX_SKILL_FILES_DEPTH, canonBaseDir = null } = {}
) => {
  const results = [];
  const walk = async (dir, relPrefix, depth) => {
    if (results.length >= maxFiles || depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) return;
      if (entry.name === '.git' || entry.name === '.DS_Store') continue;
      const fullPath = path.join(dir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const lstat = await safeLstat(fullPath);
      if (!lstat) continue;

      if (lstat.isSymbolicLink()) {
        const realTarget = await fs.realpath(fullPath).catch(() => null);
        if (!realTarget || !isPathInside(realTarget, canonicalPath)) continue;
        if (canonBaseDir && !isPathInside(realTarget, canonBaseDir)) continue;
        const targetStat = await fs.stat(realTarget).catch(() => null);
        if (!targetStat) continue;
        if (targetStat.isFile()) {
          results.push({
            relPath,
            fullPath: realTarget,
            size: targetStat.size,
            mtime: targetStat.mtime,
            editable: isEditableFile(relPath, targetStat.size),
          });
        }
        continue;
      }

      if (lstat.isDirectory()) {
        await walk(fullPath, relPath, depth + 1);
        continue;
      }

      if (lstat.isFile()) {
        results.push({
          relPath,
          fullPath,
          size: lstat.size,
          mtime: lstat.mtime,
          editable: isEditableFile(relPath, lstat.size),
        });
      }
    }
  };

  await walk(canonicalPath, '', 0);
  results.sort((a, b) => {
    const aIsSkill = a.relPath === SKILL_FILE_NAME;
    const bIsSkill = b.relPath === SKILL_FILE_NAME;
    if (aIsSkill !== bIsSkill) return aIsSkill ? -1 : 1;
    return a.relPath.localeCompare(b.relPath);
  });
  return results;
};

const measureSkillTree = async (root) => {
  const files = await listSkillRegularFiles(root, { maxFiles: 5000, maxDepth: 6 });
  let bytes = 0;
  for (const file of files) bytes += file.size;
  return { files: files.length, bytes };
};

const computeSkillMetrics = (id, rawText, frontmatter, byteSize) => {
  const displayName = String(frontmatter?.name || id).trim() || id;
  const description = String(frontmatter?.description || '').trim();
  const diagnostics = analyzeSkillDiagnostics(rawText, frontmatter, byteSize);
  const promptTokens = estimateSkillPromptTokens(displayName, description);
  return { diagnostics, promptTokens };
};

const applyDesiredProvidersAfterInstall = async ({ id, desired, ctx, projectDir, allowedProjectDirs }) => {
  if (!desired) return { ok: true };
  const anyEnabled = desired.claude || desired.antigravity || desired.codex;
  return setSkillEnabled({
    id,
    enabled: anyEnabled,
    providers: desired,
    scope: ctx.scope,
    projectDir: ctx.canonicalProjectDir ?? projectDir,
    allowedProjectDirs,
  });
};

// --- 1. Authoring: createSkill ---

export const createSkill = async ({
  name,
  id,
  description = '',
  instructions = '',
  version,
  scope = 'user',
  projectDir,
  providers,
  allowedProjectDirs,
} = {}) => {
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  if (!trimmedName) {
    return { ok: false, error: 'Skill name is required.' };
  }

  const derivedId = typeof id === 'string' && id.trim() ? sanitizeSkillId(id) : sanitizeSkillId(trimmedName);
  if (!derivedId || !isSafeSkillId(derivedId)) {
    return { ok: false, error: 'Could not derive a valid skill ID (use letters, numbers, dots, hyphens, or underscores).' };
  }

  const providerCheck = validateProvidersInput(providers, true);
  if (!providerCheck.ok) {
    return { ok: false, error: providerCheck.error };
  }
  const desired = providerCheck.desired;

  const ctx = await resolveScopeContext({ scope, projectDir, allowedProjectDirs });
  if (!ctx.ok) {
    return { ok: false, error: ctx.error };
  }

  const anyEnabled = desired.claude || desired.antigravity || desired.codex;
  let primaryRoot;
  if (desired.claude) {
    primaryRoot = ctx.roots.find((root) => root.key === 'claude');
  } else if (desired.codex) {
    primaryRoot = ctx.roots.find((root) => root.key === 'agents');
  } else if (desired.antigravity) {
    primaryRoot = pickAntigravityOnlyRoot(ctx);
  } else {
    primaryRoot = ctx.roots.find((root) => root.key === 'claude');
  }

  if (!primaryRoot) {
    return { ok: false, error: 'Could not determine target skills directory.' };
  }

  const targetParentDir = anyEnabled ? primaryRoot.activeDir : primaryRoot.disabledDir;
  const destPath = path.join(targetParentDir, derivedId);
  const skillMarkdown = buildSkillMarkdown({
    name: trimmedName,
    description,
    instructions,
    version,
  });

  const createOutcome = await enqueueSkillMutation(async () => {
    if (
      (await isRootRedirected(primaryRoot.activeDir, primaryRoot.baseDir)) ||
      (await isRootRedirected(primaryRoot.disabledDir, primaryRoot.baseDir))
    ) {
      return { ok: false, error: 'Target skills directory is symlinked outside its allowed root.' };
    }

    const activeSlot = path.join(primaryRoot.activeDir, derivedId);
    const disabledSlot = path.join(primaryRoot.disabledDir, derivedId);
    if ((await safeLstat(activeSlot)) || (await safeLstat(disabledSlot))) {
      return { ok: false, error: `A skill named "${derivedId}" already exists.` };
    }

    await fs.mkdir(targetParentDir, { recursive: true });
    const stagingRoot = await fs.mkdtemp(path.join(targetParentDir, '.orion-skill-create-'));
    try {
      const stagedDir = path.join(stagingRoot, derivedId);
      await fs.mkdir(stagedDir, { recursive: true });
      await fs.writeFile(path.join(stagedDir, SKILL_FILE_NAME), skillMarkdown, 'utf-8');
      await fs.rename(stagedDir, destPath);
    } finally {
      await fs.rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
    }

    return { ok: true };
  });

  if (!createOutcome.ok) return createOutcome;

  // Add companion symlinks when multiple providers are targeted (e.g. Claude +
  // Agents for All, or Claude + Gemini for Claude + Antigravity without Codex).
  let warning;
  const needsCompanionLinks = desired.claude && (desired.antigravity || desired.codex);
  if (needsCompanionLinks) {
    const syncOutcome = await setSkillEnabled({
      id: derivedId,
      skillPath: destPath,
      enabled: true,
      providers: desired,
      scope: ctx.scope,
      projectDir: ctx.canonicalProjectDir ?? projectDir,
      allowedProjectDirs,
    });
    if (!syncOutcome.ok) {
      warning = `Created skill, but could not link all providers: ${syncOutcome.error}`;
    }
  }

  return {
    ok: true,
    id: derivedId,
    path: destPath,
    skillFile: path.join(destPath, SKILL_FILE_NAME),
    ...(warning ? { warning } : {}),
  };
};

// --- 2. Inline reading & editing ---

export const readSkillContent = async ({
  id,
  skillPath,
  enabled,
  scope = 'user',
  projectDir,
  allowedProjectDirs,
} = {}) => {
  const located = await locateVerifiedSkill({ id, skillPath, enabled, scope, projectDir, allowedProjectDirs });
  if (!located.ok) return { ok: false, error: located.error };

  const { ctx, canonicalPath } = located;
  const canonBaseDir = ctx.scope === 'project' ? ctx.canonicalProjectDir : null;
  const skillFileCheck = await resolveContainedSkillFile(canonicalPath, {
    scope: ctx.scope,
    canonBaseDir,
  });
  if (!skillFileCheck.ok) {
    return {
      ok: false,
      error:
        skillFileCheck.reason === 'outside-project'
          ? `"${id}" has a SKILL.md pointing outside the project directory.`
          : `"${id}" is missing a valid SKILL.md file.`,
    };
  }
  if (!isPathInside(skillFileCheck.realSkillFile, canonicalPath)) {
    return { ok: false, error: `"${id}" has a SKILL.md pointing outside the skill directory.` };
  }

  let readResult;
  try {
    readResult = await readBoundedUtf8(skillFileCheck.realSkillFile, MAX_READ_SKILL_MD_BYTES);
  } catch (error) {
    return { ok: false, error: `Could not read SKILL.md: ${error?.message || String(error)}` };
  }

  const rawFiles = await listSkillRegularFiles(canonicalPath, {
    maxFiles: MAX_SKILL_FILES_LIST,
    maxDepth: MAX_SKILL_FILES_DEPTH,
    canonBaseDir,
  });
  const files = rawFiles.map(({ relPath, size, editable }) => ({ relPath, size, editable }));
  const frontmatter = parseSkillFrontmatter(readResult.text);
  const { diagnostics, promptTokens } = computeSkillMetrics(id, readResult.text, frontmatter, readResult.size);

  return {
    ok: true,
    id,
    canonicalPath,
    skillFile: skillFileCheck.realSkillFile,
    content: readResult.text,
    ...(readResult.truncated ? { truncated: true } : {}),
    files,
    frontmatter,
    diagnostics,
    promptTokens,
  };
};

export const readSkillFile = async ({
  id,
  skillPath,
  enabled,
  relPath,
  scope = 'user',
  projectDir,
  allowedProjectDirs,
} = {}) => {
  const relCheck = normalizeRelativeSkillFilePath(relPath);
  if (!relCheck.ok) return { ok: false, error: relCheck.error };

  const located = await locateVerifiedSkill({ id, skillPath, enabled, scope, projectDir, allowedProjectDirs });
  if (!located.ok) return { ok: false, error: located.error };

  const { ctx, canonicalPath } = located;
  const targetPath = path.join(canonicalPath, ...relCheck.segments);
  if (!isPathInside(targetPath, canonicalPath) || path.resolve(targetPath) === path.resolve(canonicalPath)) {
    return { ok: false, error: 'File path escapes the skill directory.' };
  }

  const realTarget = await fs.realpath(targetPath).catch(() => null);
  if (!realTarget) {
    return { ok: false, error: `File "${relCheck.normalized}" does not exist.` };
  }
  if (!isPathInside(realTarget, canonicalPath)) {
    return { ok: false, error: 'File resolves outside the skill directory.' };
  }
  if (ctx.scope === 'project' && !isPathInside(realTarget, ctx.canonicalProjectDir)) {
    return { ok: false, error: 'File resolves outside the project directory.' };
  }

  let readResult;
  try {
    readResult = await readBoundedUtf8(realTarget, MAX_SKILL_FILE_BYTES);
  } catch (error) {
    return { ok: false, error: `Could not read "${relCheck.normalized}": ${error?.message || String(error)}` };
  }

  return {
    ok: true,
    relPath: relCheck.normalized,
    path: realTarget,
    content: readResult.text,
    size: readResult.size,
    ...(readResult.truncated ? { truncated: true } : {}),
  };
};

export const saveSkillFile = async ({
  id,
  skillPath,
  enabled,
  relPath,
  content,
  scope = 'user',
  projectDir,
  allowedProjectDirs,
} = {}) => {
  const relCheck = normalizeRelativeSkillFilePath(relPath);
  if (!relCheck.ok) return { ok: false, error: relCheck.error };

  if (typeof content !== 'string') {
    return { ok: false, error: 'File content must be a string.' };
  }
  const byteSize = Buffer.byteLength(content, 'utf-8');
  if (byteSize > MAX_SKILL_FILE_BYTES) {
    return { ok: false, error: `File exceeds the ${Math.floor(MAX_SKILL_FILE_BYTES / 1024)} KiB size limit.` };
  }

  return enqueueSkillMutation(async () => {
    const located = await locateVerifiedSkill({ id, skillPath, enabled, scope, projectDir, allowedProjectDirs });
    if (!located.ok) return { ok: false, error: located.error };

    const { ctx, canonicalPath } = located;
    const targetPath = path.join(canonicalPath, ...relCheck.segments);
    if (!isPathInside(targetPath, canonicalPath) || path.resolve(targetPath) === path.resolve(canonicalPath)) {
      return { ok: false, error: 'File path escapes the skill directory.' };
    }

    // Walk intermediate directories and refuse any symlink component.
    let cursor = canonicalPath;
    for (let i = 0; i < relCheck.segments.length - 1; i += 1) {
      cursor = path.join(cursor, relCheck.segments[i]);
      const stat = await safeLstat(cursor);
      if (stat) {
        if (stat.isSymbolicLink()) {
          return { ok: false, error: 'Cannot write through a symlinked directory inside a skill.' };
        }
        if (!stat.isDirectory()) {
          return { ok: false, error: `Path component "${relCheck.segments[i]}" is not a directory.` };
        }
      } else {
        await fs.mkdir(cursor);
      }
    }

    const leafStat = await safeLstat(targetPath);
    if (leafStat) {
      if (leafStat.isSymbolicLink()) {
        return { ok: false, error: 'Cannot overwrite a symlink inside a skill.' };
      }
      if (!leafStat.isFile()) {
        return { ok: false, error: `"${relCheck.normalized}" is not a regular file.` };
      }
    }

    const realParent = await fs.realpath(path.dirname(targetPath)).catch(() => null);
    if (!realParent || !isPathInside(realParent, canonicalPath)) {
      return { ok: false, error: 'Target parent directory resolves outside the skill directory.' };
    }
    if (ctx.scope === 'project' && !isPathInside(realParent, ctx.canonicalProjectDir)) {
      return { ok: false, error: 'Target parent directory resolves outside the project directory.' };
    }

    try {
      await writeFileAtomic(targetPath, content);
    } catch (error) {
      return { ok: false, error: `Could not save "${relCheck.normalized}": ${error?.message || String(error)}` };
    }

    if (relCheck.normalized === SKILL_FILE_NAME) {
      const frontmatter = parseSkillFrontmatter(content);
      const { diagnostics, promptTokens } = computeSkillMetrics(id, content, frontmatter, byteSize);
      return {
        ok: true,
        relPath: relCheck.normalized,
        path: targetPath,
        frontmatter,
        diagnostics,
        promptTokens,
      };
    }

    return {
      ok: true,
      relPath: relCheck.normalized,
      path: targetPath,
    };
  });
};

// --- 3. GitHub / URL parsing, preview, and import ---

const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]+$/;

const validateSubpathSegments = (segments) => {
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.includes('\\') || segment.includes('\0')) {
      return false;
    }
  }
  return true;
};

export const parseSkillUrl = (rawUrl) => {
  if (typeof rawUrl !== 'string') return { error: 'Enter a URL or GitHub repository.' };
  const trimmed = rawUrl.trim().replace(/^<|>$/g, '').trim();
  if (!trimmed) return { error: 'Enter a URL or GitHub repository.' };

  // Shorthand without URL scheme: `owner/repo` or `owner/repo/path/to/skill`
  if (!trimmed.includes('://')) {
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) {
      return { error: 'Only HTTPS URLs or GitHub owner/repo shorthands are supported.' };
    }
    const clean = trimmed.replace(/^\/+|\/+$/g, '');
    const parts = clean.split('/').filter(Boolean);
    if (parts.length < 2) {
      return { error: 'Enter a valid HTTPS URL or GitHub shorthand like "owner/repo".' };
    }
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/i, '');
    const subpathParts = parts.slice(2);
    if (!GITHUB_OWNER_RE.test(owner) || !GITHUB_REPO_RE.test(repo) || repo === '.' || repo === '..') {
      return { error: 'Invalid GitHub owner or repository name.' };
    }
    if (!validateSubpathSegments(subpathParts)) {
      return { error: 'Invalid repository subpath.' };
    }
    const subpath = subpathParts.join('/');
    return {
      kind: 'github',
      owner,
      repo,
      branch: null,
      subpath,
      sourceLabel: subpath ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}`,
      url: `https://github.com/${owner}/${repo}${subpath ? `/tree/HEAD/${subpath}` : ''}`,
    };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: 'Invalid URL.' };
  }

  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]');
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    return { error: 'Only HTTPS URLs are supported.' };
  }

  const hostname = parsed.hostname.toLowerCase();
  const rawSegments = parsed.pathname
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });

  if (hostname === 'github.com' || hostname === 'www.github.com') {
    if (parsed.pathname.toLowerCase().endsWith('.zip')) {
      return {
        kind: 'zip',
        url: parsed.toString(),
        sourceLabel: `${hostname}${parsed.pathname}`,
      };
    }
    if (rawSegments.length < 2) {
      return { error: 'GitHub URL must include owner and repository.' };
    }
    const owner = rawSegments[0];
    const repo = rawSegments[1].replace(/\.git$/i, '');
    if (!GITHUB_OWNER_RE.test(owner) || !GITHUB_REPO_RE.test(repo) || repo === '.' || repo === '..') {
      return { error: 'Invalid GitHub owner or repository name.' };
    }

    if (rawSegments.length === 2) {
      return {
        kind: 'github',
        owner,
        repo,
        branch: null,
        subpath: '',
        sourceLabel: `${owner}/${repo}`,
        url: parsed.toString(),
      };
    }

    if (rawSegments[2] === 'tree' && rawSegments.length >= 4) {
      const branch = rawSegments[3];
      const subpathParts = rawSegments.slice(4);
      if (!branch || !validateSubpathSegments(subpathParts)) {
        return { error: 'Invalid GitHub tree path.' };
      }
      const subpath = subpathParts.join('/');
      return {
        kind: 'github',
        owner,
        repo,
        branch,
        subpath,
        sourceLabel: subpath ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}`,
        url: parsed.toString(),
      };
    }

    if (rawSegments[2] === 'blob' && rawSegments.length >= 5) {
      const branch = rawSegments[3];
      const fileParts = rawSegments.slice(4);
      if (!branch || !validateSubpathSegments(fileParts)) {
        return { error: 'Invalid GitHub blob path.' };
      }
      const fileName = fileParts[fileParts.length - 1];
      if (fileName.toLowerCase() === SKILL_FILE_NAME.toLowerCase()) {
        const subpath = fileParts.slice(0, -1).join('/');
        return {
          kind: 'github',
          owner,
          repo,
          branch,
          subpath,
          sourceLabel: subpath ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}`,
          url: parsed.toString(),
        };
      }
      if (fileName.toLowerCase().endsWith('.md')) {
        const rawMdUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(branch)}/${fileParts.map(encodeURIComponent).join('/')}`;
        return {
          kind: 'markdown',
          url: rawMdUrl,
          sourceLabel: `${owner}/${repo}/${fileParts.join('/')}`,
        };
      }
      return { error: 'GitHub file URL must point to a SKILL.md or .md file.' };
    }

    return { error: 'Unsupported GitHub URL format. Use a repo, /tree/<branch>/..., or /blob/<branch>/.../SKILL.md URL.' };
  }

  const lowerPath = parsed.pathname.toLowerCase();
  if (lowerPath.endsWith('.zip')) {
    return {
      kind: 'zip',
      url: parsed.toString(),
      sourceLabel: `${hostname}${parsed.pathname}`,
    };
  }
  if (lowerPath.endsWith('.md')) {
    return {
      kind: 'markdown',
      url: parsed.toString(),
      sourceLabel: `${hostname}${parsed.pathname}`,
    };
  }

  return { error: 'URL must be a GitHub repository/path, a direct .zip archive, or a direct .md file.' };
};

const downloadBoundedBytes = async (
  targetUrl,
  { fetchImpl, maxBytes = MAX_URL_DOWNLOAD_BYTES, timeoutMs = DEFAULT_URL_TIMEOUT_MS, headers = {} } = {}
) => {
  const fetchFn = fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('Fetch API is not available in this runtime.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(targetUrl, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Durango-Code',
        ...headers,
      },
    });
    if (!response || !response.ok) {
      const err = new Error(`Download failed with HTTP ${response?.status ?? 'error'} for ${targetUrl}.`);
      err.status = response?.status ?? 0;
      throw err;
    }

    const contentLengthHeader = response.headers?.get?.('content-length');
    const contentLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error(`Download exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB size limit.`);
    }

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
          total += chunk.length;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`Download exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB size limit.`);
          }
          chunks.push(chunk);
        }
      } finally {
        reader.releaseLock?.();
      }
      return Buffer.concat(chunks, total);
    }

    if (typeof response.arrayBuffer === 'function') {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.length > maxBytes) {
        throw new Error(`Download exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB size limit.`);
      }
      return buf;
    }

    if (typeof response.text === 'function') {
      const buf = Buffer.from(await response.text(), 'utf-8');
      if (buf.length > maxBytes) {
        throw new Error(`Download exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB size limit.`);
      }
      return buf;
    }

    throw new Error('Unsupported fetch response body.');
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`Download timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

const deriveMarkdownSkillId = (rawUrl, fields) => {
  const fromFrontmatter = sanitizeSkillId(fields?.name);
  if (fromFrontmatter) return fromFrontmatter;
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] || '';
    if (last.toLowerCase() === SKILL_FILE_NAME.toLowerCase() && segments.length >= 2) {
      const fromParent = sanitizeSkillId(decodeURIComponent(segments[segments.length - 2]));
      if (fromParent) return fromParent;
    }
    const base = path.basename(decodeURIComponent(last), path.extname(last));
    const fromFile = sanitizeSkillId(base);
    if (fromFile && fromFile !== 'skill') return fromFile;
  } catch {
    // Fall through to default.
  }
  return 'imported-skill';
};

const stageSkillsFromParsedUrl = async (parsed, { fetchImpl } = {}) => {
  const tempDirs = [];
  const stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-skill-url-'));
  tempDirs.push(stagingDir);

  const cleanup = async () => {
    await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => {})));
  };

  try {
    let sourceDirs = [];

    if (parsed.kind === 'github') {
      const ownerEnc = encodeURIComponent(parsed.owner);
      const repoEnc = encodeURIComponent(parsed.repo);
      const candidates = parsed.branch
        ? [
            `https://codeload.github.com/${ownerEnc}/${repoEnc}/zip/refs/heads/${encodeURIComponent(parsed.branch)}`,
            `https://codeload.github.com/${ownerEnc}/${repoEnc}/zip/${encodeURIComponent(parsed.branch)}`,
          ]
        : [
            `https://api.github.com/repos/${ownerEnc}/${repoEnc}/zipball`,
            `https://codeload.github.com/${ownerEnc}/${repoEnc}/zip/refs/heads/main`,
            `https://codeload.github.com/${ownerEnc}/${repoEnc}/zip/refs/heads/master`,
          ];

      let zipBuffer = null;
      let lastError = null;
      for (const candidateUrl of candidates) {
        try {
          zipBuffer = await downloadBoundedBytes(candidateUrl, {
            fetchImpl,
            maxBytes: MAX_URL_DOWNLOAD_BYTES,
            timeoutMs: DEFAULT_URL_TIMEOUT_MS,
            headers: { 'User-Agent': 'Durango-Code' },
          });
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!zipBuffer) {
        throw lastError || new Error(`Could not download GitHub repository ${parsed.owner}/${parsed.repo}.`);
      }

      const zipPath = path.join(stagingDir, 'repo.zip');
      await fs.writeFile(zipPath, zipBuffer);
      const extractedDir = await extractArchive(zipPath);
      tempDirs.push(extractedDir);

      // GitHub zipballs wrap files in a single top-level `<repo>-<ref>/` directory.
      let rootSearchDir = extractedDir;
      if (!(await hasSkillFile(extractedDir))) {
        const topEntries = await fs.readdir(extractedDir, { withFileTypes: true });
        const dirs = topEntries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'));
        if (dirs.length === 1) {
          rootSearchDir = path.join(extractedDir, dirs[0].name);
        }
      }

      if (parsed.subpath) {
        const subParts = parsed.subpath.split('/').filter(Boolean);
        const scopedDir = path.join(rootSearchDir, ...subParts);
        if (!isPathInside(scopedDir, rootSearchDir) || !(await isDirectory(scopedDir))) {
          throw new Error(`Path "${parsed.subpath}" was not found in ${parsed.owner}/${parsed.repo}.`);
        }
        rootSearchDir = scopedDir;
      }

      sourceDirs = await collectSkillSources(rootSearchDir);
    } else if (parsed.kind === 'zip') {
      const zipBuffer = await downloadBoundedBytes(parsed.url, {
        fetchImpl,
        maxBytes: MAX_URL_DOWNLOAD_BYTES,
        timeoutMs: DEFAULT_URL_TIMEOUT_MS,
      });
      const zipPath = path.join(stagingDir, 'archive.zip');
      await fs.writeFile(zipPath, zipBuffer);
      const extractedDir = await extractArchive(zipPath);
      tempDirs.push(extractedDir);
      sourceDirs = await collectSkillSources(extractedDir);
    } else if (parsed.kind === 'markdown') {
      const mdBuffer = await downloadBoundedBytes(parsed.url, {
        fetchImpl,
        maxBytes: MAX_URL_MARKDOWN_BYTES,
        timeoutMs: DEFAULT_URL_TIMEOUT_MS,
      });
      const text = mdBuffer.toString('utf-8');
      const trimmed = text.trim();
      if (!trimmed) {
        throw new Error('Downloaded markdown file is empty.');
      }
      if (/^<!doctype\s+html\b|^<html\b/i.test(trimmed)) {
        throw new Error('URL returned an HTML page instead of a raw SKILL.md file.');
      }
      const fields = parseSkillFrontmatter(text);
      const id = deriveMarkdownSkillId(parsed.url, fields);
      const skillDir = path.join(stagingDir, id);
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(path.join(skillDir, SKILL_FILE_NAME), text, 'utf-8');
      sourceDirs = [skillDir];
    }

    const discovered = [];
    const seenIds = new Set();
    for (const sourceDir of sourceDirs) {
      const skillFile = path.join(sourceDir, SKILL_FILE_NAME);
      const readRes = await readBoundedUtf8(skillFile, MAX_READ_SKILL_MD_BYTES).catch(() => ({ text: '', size: 0 }));
      if (!readRes.text) continue;
      const fields = parseSkillFrontmatter(readRes.text);
      const id = sanitizeSkillId(fields.name) || sanitizeSkillId(path.basename(sourceDir));
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);

      const { files, bytes } = await measureSkillTree(sourceDir);
      const { diagnostics, promptTokens } = computeSkillMetrics(id, readRes.text, fields, readRes.size);

      discovered.push({
        id,
        name: String(fields.name || id).trim() || id,
        description: String(fields.description || '').trim(),
        version: fields.version ? String(fields.version) : null,
        files,
        bytes,
        diagnostics,
        promptTokens,
        sourceDir,
      });
    }

    return { sourceLabel: parsed.sourceLabel, discovered, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
};

export const previewSkillUrl = async ({ url, fetchImpl } = {}) => {
  const parsed = parseSkillUrl(url);
  if (parsed.error) return { ok: false, error: parsed.error };

  let staged;
  try {
    staged = await stageSkillsFromParsedUrl(parsed, { fetchImpl });
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }

  try {
    if (staged.discovered.length === 0) {
      return { ok: false, error: 'No SKILL.md found at that URL.' };
    }
    return {
      ok: true,
      sourceLabel: staged.sourceLabel,
      skills: staged.discovered.map(({ sourceDir: _omit, ...summary }) => summary),
    };
  } finally {
    await staged.cleanup();
  }
};

export const importSkillFromUrl = async ({
  url,
  scope = 'user',
  projectDir,
  providers,
  selectedIds,
  overwrite = false,
  allowedProjectDirs,
  fetchImpl,
} = {}) => {
  const parsed = parseSkillUrl(url);
  if (parsed.error) return { ok: false, results: [], error: parsed.error };

  const providerCheck = validateProvidersInput(providers, false);
  if (!providerCheck.ok) return { ok: false, results: [], error: providerCheck.error };

  const ctx = await resolveScopeContext({ scope, projectDir, allowedProjectDirs });
  if (!ctx.ok) return { ok: false, results: [], error: ctx.error };

  let staged;
  try {
    staged = await stageSkillsFromParsedUrl(parsed, { fetchImpl });
  } catch (error) {
    return { ok: false, results: [], error: error?.message || String(error) };
  }

  try {
    const filterSet =
      Array.isArray(selectedIds) && selectedIds.length > 0
        ? new Set(selectedIds.map((item) => sanitizeSkillId(item)).filter(Boolean))
        : null;

    const toInstall = filterSet
      ? staged.discovered.filter((item) => filterSet.has(item.id))
      : staged.discovered;

    if (toInstall.length === 0) {
      return { ok: false, results: [], error: 'No matching skills found to import.' };
    }

    const results = [];
    for (const item of toInstall) {
      const outcome = await installSkillFrom(item.sourceDir, {
        overwriteAll: Boolean(overwrite),
        scope: ctx.scope,
        projectDir: ctx.canonicalProjectDir ?? projectDir,
        allowedProjectDirs,
        confirmHandler: overwrite ? undefined : () => ({ replace: false }),
      });

      const entryResult = { ...outcome.result };
      if (
        providerCheck.explicit &&
        (entryResult.status === 'imported' || entryResult.status === 'replaced')
      ) {
        const providerOutcome = await applyDesiredProvidersAfterInstall({
          id: entryResult.id || item.id,
          desired: providerCheck.desired,
          ctx,
          projectDir,
          allowedProjectDirs,
        });
        if (!providerOutcome.ok) {
          entryResult.warning = entryResult.warning
            ? `${entryResult.warning} ${providerOutcome.error}`
            : `Imported skill, but could not configure providers: ${providerOutcome.error}`;
        }
      }
      results.push(entryResult);
    }

    return {
      ok: true,
      sourceLabel: staged.sourceLabel,
      results,
    };
  } finally {
    await staged.cleanup();
  }
};

// --- 4. Scope copy / move ---

export const copySkillToScope = async ({
  id,
  skillPath,
  enabled,
  fromScope,
  toScope,
  projectDir,
  providers,
  move = false,
  overwrite = false,
  allowedProjectDirs,
} = {}) => {
  if (!isSafeSkillId(id)) return { ok: false, error: 'Invalid skill name.' };
  if (fromScope !== 'user' && fromScope !== 'project') {
    return { ok: false, error: 'Invalid source scope.' };
  }
  if (toScope !== 'user' && toScope !== 'project') {
    return { ok: false, error: 'Invalid destination scope.' };
  }
  if (fromScope === toScope) {
    return { ok: false, error: 'Source and destination scopes must be different.' };
  }

  const providerCheck = validateProvidersInput(providers, false);
  if (!providerCheck.ok) return { ok: false, error: providerCheck.error };

  const source = await locateVerifiedSkill({
    id,
    skillPath,
    enabled,
    scope: fromScope,
    projectDir,
    allowedProjectDirs,
  });
  if (!source.ok) return { ok: false, error: source.error };

  const destCtx = await resolveScopeContext({ scope: toScope, projectDir, allowedProjectDirs });
  if (!destCtx.ok) return { ok: false, error: destCtx.error };

  const installOutcome = await installSkillFrom(source.canonicalPath, {
    overwriteAll: Boolean(overwrite),
    scope: destCtx.scope,
    projectDir: destCtx.canonicalProjectDir ?? projectDir,
    allowedProjectDirs,
    confirmHandler: overwrite ? undefined : () => ({ replace: false }),
  });

  const installedResult = installOutcome.result;
  if (installedResult.status !== 'imported' && installedResult.status !== 'replaced') {
    return {
      ok: false,
      status: installedResult.status,
      error:
        installedResult.error ||
        (installedResult.status === 'skipped'
          ? `"${installedResult.id || id}" already exists in ${toScope} scope.`
          : 'Could not copy skill.'),
    };
  }

  const installedId = installedResult.id || id;
  let warning = installedResult.warning;

  if (providerCheck.explicit) {
    const providerOutcome = await applyDesiredProvidersAfterInstall({
      id: installedId,
      desired: providerCheck.desired,
      ctx: destCtx,
      projectDir,
      allowedProjectDirs,
    });
    if (!providerOutcome.ok) {
      warning = warning
        ? `${warning} ${providerOutcome.error}`
        : `Copied skill, but could not configure providers: ${providerOutcome.error}`;
    }
  }

  let moved = false;
  if (move) {
    const destVerify = await locateVerifiedSkill({
      id: installedId,
      scope: destCtx.scope,
      projectDir: destCtx.canonicalProjectDir ?? projectDir,
      allowedProjectDirs,
    });
    if (!destVerify.ok) {
      return {
        ok: false,
        id: installedId,
        error: 'Destination skill could not be verified after copy; source was preserved.',
      };
    }

    const delOutcome = await deleteSkill({
      id,
      skillPath: skillPath || source.located.directory,
      enabled: typeof enabled === 'boolean' ? enabled : source.located.enabled,
      confirm: false,
      scope: source.ctx.scope,
      projectDir: source.ctx.canonicalProjectDir ?? projectDir,
      allowedProjectDirs,
    });
    if (delOutcome.ok) {
      moved = true;
    } else {
      warning = warning
        ? `${warning} Could not remove original skill: ${delOutcome.error}`
        : `Copied to ${toScope} scope, but could not remove original skill: ${delOutcome.error}`;
    }
  }

  return {
    ok: true,
    id: installedId,
    status: installedResult.status,
    fromScope,
    toScope,
    moved,
    ...(warning ? { warning } : {}),
  };
};

// --- 5. Zero-dependency .zip writer & exportSkillZip ---

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const computeCrc32 = (buffer) => {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buffer) >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const toDosDateTime = (dateInput) => {
  const d = dateInput instanceof Date && !Number.isNaN(dateInput.getTime()) ? dateInput : new Date();
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { dosTime, dosDate };
};

/**
 * Pure zero-dependency PKZIP 2.0 writer using Node's built-in `zlib.deflateRawSync`.
 * `entries`: Array<{ name: string, data: Buffer | Uint8Array | string, mtime?: Date }>
 */
export const buildZipBuffer = (entries = []) => {
  if (!Array.isArray(entries)) {
    throw new TypeError('ZIP entries must be an array.');
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const rawName = String(entry?.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rawName || rawName.split('/').some((seg) => seg === '..')) {
      throw new Error(`Invalid ZIP entry name "${entry?.name}".`);
    }
    const nameBuf = Buffer.from(rawName, 'utf-8');
    const rawBuf = Buffer.isBuffer(entry.data)
      ? entry.data
      : entry.data instanceof Uint8Array
        ? Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength)
        : Buffer.from(String(entry.data ?? ''), 'utf-8');

    const crc = computeCrc32(rawBuf);
    const { dosTime, dosDate } = toDosDateTime(entry.mtime);

    let method = 0; // STORE
    let payloadBuf = rawBuf;
    if (rawBuf.length > 0) {
      const deflated = zlib.deflateRawSync(rawBuf);
      if (deflated.length < rawBuf.length) {
        method = 8; // DEFLATE
        payloadBuf = deflated;
      }
    }

    // Local File Header (30 bytes + name)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payloadBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localParts.push(localHeader, nameBuf, payloadBuf);

    // Central Directory File Header (46 bytes + name)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix, 2.0
    centralHeader.writeUInt16LE(20, 6); // version needed: 2.0
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payloadBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0x81a40000, 38); // regular file 0644
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + payloadBuf.length;
  }

  const centralDirOffset = offset;
  let centralDirSize = 0;
  for (const part of centralParts) centralDirSize += part.length;

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(centralDirOffset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, ...centralParts, eocd]);
};

export const exportSkillZip = async ({
  window,
  id,
  skillPath,
  enabled,
  scope = 'user',
  projectDir,
  outputPath,
  allowedProjectDirs,
} = {}) => {
  const located = await locateVerifiedSkill({ id, skillPath, enabled, scope, projectDir, allowedProjectDirs });
  if (!located.ok) return { ok: false, error: located.error };

  const { ctx, canonicalPath } = located;
  const canonBaseDir = ctx.scope === 'project' ? ctx.canonicalProjectDir : null;
  const files = await listSkillRegularFiles(canonicalPath, {
    maxFiles: 2000,
    maxDepth: 6,
    canonBaseDir,
  });

  if (files.length === 0) {
    return { ok: false, error: `Skill "${id}" contains no exportable files.` };
  }

  let totalRawBytes = 0;
  const zipEntries = [];
  for (const file of files) {
    totalRawBytes += file.size;
    if (totalRawBytes > MAX_ZIP_EXPORT_BYTES) {
      return { ok: false, error: `Skill "${id}" exceeds the 25 MiB export limit.` };
    }
    const data = await fs.readFile(file.fullPath);
    zipEntries.push({
      name: `${id}/${file.relPath}`,
      data,
      mtime: file.mtime,
    });
  }

  let targetPath = typeof outputPath === 'string' && outputPath.trim() ? path.resolve(outputPath.trim()) : null;
  if (!targetPath) {
    const saveOptions = {
      title: `Export "${id}" skill`,
      defaultPath: `${id}.zip`,
      filters: [{ name: 'ZIP Archive', extensions: ['zip'] }],
    };
    const picked = window
      ? await dialog.showSaveDialog(window, saveOptions)
      : await dialog.showSaveDialog(saveOptions);
    if (picked.canceled || !picked.filePath) {
      return { ok: true, cancelled: true };
    }
    targetPath = picked.filePath;
  }

  try {
    const zipBuffer = buildZipBuffer(zipEntries);
    await writeFileAtomic(targetPath, zipBuffer);
    return {
      ok: true,
      id,
      outputPath: targetPath,
      files: zipEntries.length,
      bytes: zipBuffer.length,
    };
  } catch (error) {
    return { ok: false, error: `Could not export ZIP archive: ${error?.message || String(error)}` };
  }
};

// --- 6. Remote bundle serialization ---

export const serializeSkillBundle = async ({
  id,
  skillPath,
  enabled,
  scope = 'user',
  projectDir,
  maxBytes = DEFAULT_BUNDLE_MAX_BYTES,
  allowedProjectDirs,
} = {}) => {
  const located = await locateVerifiedSkill({ id, skillPath, enabled, scope, projectDir, allowedProjectDirs });
  if (!located.ok) return { ok: false, error: located.error };

  const { ctx, canonicalPath } = located;
  const canonBaseDir = ctx.scope === 'project' ? ctx.canonicalProjectDir : null;
  const skillFileCheck = await resolveContainedSkillFile(canonicalPath, {
    scope: ctx.scope,
    canonBaseDir,
  });
  if (!skillFileCheck.ok) {
    return { ok: false, error: `"${id}" is missing a valid SKILL.md file.` };
  }

  const rawFiles = await listSkillRegularFiles(canonicalPath, {
    maxFiles: 500,
    maxDepth: MAX_SKILL_FILES_DEPTH,
    canonBaseDir,
  });

  const serializedFiles = [];
  let totalBytes = 0;
  for (const file of rawFiles) {
    const data = await fs.readFile(file.fullPath);
    totalBytes += data.length;
    if (totalBytes > maxBytes) {
      return {
        ok: false,
        error: `Skill "${id}" exceeds the ${maxBytes}-byte remote transfer limit.`,
      };
    }
    serializedFiles.push({
      relPath: file.relPath,
      contentBase64: data.toString('base64'),
    });
  }

  if (!serializedFiles.some((file) => file.relPath === SKILL_FILE_NAME)) {
    return { ok: false, error: `"${id}" is missing SKILL.md.` };
  }

  return {
    ok: true,
    id,
    files: serializedFiles,
    totalBytes,
  };
};

export const installSerializedSkillBundle = async ({
  id,
  files,
  scope = 'user',
  projectDir,
  providers,
  overwrite = true,
  maxBytes = DEFAULT_BUNDLE_MAX_BYTES,
  allowedProjectDirs,
} = {}) => {
  if (!isSafeSkillId(id)) {
    return { ok: false, error: 'Invalid skill ID.' };
  }
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, error: 'Skill bundle must contain at least one file.' };
  }

  const providerCheck = validateProvidersInput(providers, false);
  if (!providerCheck.ok) return { ok: false, error: providerCheck.error };

  const ctx = await resolveScopeContext({ scope, projectDir, allowedProjectDirs });
  if (!ctx.ok) return { ok: false, error: ctx.error };

  const decodedFiles = [];
  const seenPaths = new Set();
  let totalBytes = 0;
  let hasSkillMd = false;

  for (const file of files) {
    const relCheck = normalizeRelativeSkillFilePath(file?.relPath);
    if (!relCheck.ok) {
      return { ok: false, error: `Invalid file path in skill bundle: ${relCheck.error}` };
    }
    if (seenPaths.has(relCheck.normalized)) {
      return { ok: false, error: `Duplicate file "${relCheck.normalized}" in skill bundle.` };
    }
    seenPaths.add(relCheck.normalized);

    if (typeof file?.contentBase64 !== 'string') {
      return { ok: false, error: `Missing base64 content for "${relCheck.normalized}".` };
    }
    const buf = Buffer.from(file.contentBase64, 'base64');
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      return { ok: false, error: `Skill bundle exceeds the ${maxBytes}-byte size limit.` };
    }
    if (relCheck.normalized === SKILL_FILE_NAME) hasSkillMd = true;
    decodedFiles.push({ segments: relCheck.segments, data: buf });
  }

  if (!hasSkillMd) {
    return { ok: false, error: 'Skill bundle is missing SKILL.md.' };
  }

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-skill-bundle-'));
  try {
    const stagedSkillDir = path.join(tempRoot, id);
    await fs.mkdir(stagedSkillDir, { recursive: true });
    for (const file of decodedFiles) {
      const target = path.join(stagedSkillDir, ...file.segments);
      if (!isPathInside(target, stagedSkillDir)) {
        return { ok: false, error: 'Bundle file path escaped staging directory.' };
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.data);
    }

    const installOutcome = await installSkillFrom(stagedSkillDir, {
      overwriteAll: Boolean(overwrite),
      scope: ctx.scope,
      projectDir: ctx.canonicalProjectDir ?? projectDir,
      allowedProjectDirs,
      confirmHandler: overwrite ? undefined : () => ({ replace: false }),
    });

    const result = installOutcome.result;
    if (result.status !== 'imported' && result.status !== 'replaced') {
      return {
        ok: false,
        id: result.id || id,
        status: result.status,
        error: result.error || `Skill "${result.id || id}" was not installed (${result.status}).`,
      };
    }

    const installedId = result.id || id;
    let warning = result.warning;
    if (providerCheck.explicit) {
      const providerOutcome = await applyDesiredProvidersAfterInstall({
        id: installedId,
        desired: providerCheck.desired,
        ctx,
        projectDir,
        allowedProjectDirs,
      });
      if (!providerOutcome.ok) {
        warning = warning
          ? `${warning} ${providerOutcome.error}`
          : `Installed skill, but could not configure providers: ${providerOutcome.error}`;
      }
    }

    return {
      ok: true,
      id: installedId,
      status: result.status,
      totalBytes,
      ...(warning ? { warning } : {}),
    };
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
};

// --- 7. Conflict resolution ---

const readContainedConflictPeer = async ({ otherPath, otherScope, projectDir, allowedProjectDirs }) => {
  if (typeof otherPath !== 'string' || !otherPath.trim()) {
    return { ok: false, error: 'Comparison skill path is required.' };
  }

  const resolvedOther = path.resolve(otherPath.trim());
  const otherId = path.basename(resolvedOther);
  const otherParent = path.dirname(resolvedOther);
  if (!isSafeSkillId(otherId)) {
    return { ok: false, error: 'Invalid comparison skill path.' };
  }

  const candidateScopes = [];
  if (otherScope === 'user' || otherScope === 'project') {
    const ctx = await resolveScopeContext({ scope: otherScope, projectDir, allowedProjectDirs });
    if (!ctx.ok) return { ok: false, error: ctx.error };
    candidateScopes.push(ctx);
  } else {
    const userCtx = await resolveScopeContext({ scope: 'user' });
    if (userCtx.ok) candidateScopes.push(userCtx);
    if (typeof projectDir === 'string' && projectDir.trim()) {
      const projCtx = await resolveScopeContext({ scope: 'project', projectDir, allowedProjectDirs });
      if (projCtx.ok) candidateScopes.push(projCtx);
    }
  }

  let matchedScope = null;
  let matchedCanonBaseDir = null;
  for (const ctx of candidateScopes) {
    const allowedParents = ctx.roots.flatMap((root) => [path.resolve(root.activeDir), path.resolve(root.disabledDir)]);
    if (ctx.scope === 'user') {
      allowedParents.push(path.resolve(antigravityCliSkillsDirectory()));
    }
    const canonParents = await Promise.all(allowedParents.map((dir) => canonicalizePath(dir)));
    const canonOtherParent = await canonicalizePath(otherParent);
    if (allowedParents.includes(otherParent) || canonParents.includes(canonOtherParent)) {
      matchedScope = ctx.scope;
      matchedCanonBaseDir = ctx.scope === 'project' ? ctx.canonicalProjectDir : null;
      break;
    }
  }

  if (!matchedScope) {
    return { ok: false, error: 'Comparison path is not inside a managed skills directory.' };
  }

  const canonicalOther = await fs.realpath(resolvedOther).catch(() => null);
  if (!canonicalOther || !(await isDirectory(canonicalOther))) {
    return { ok: false, error: 'Comparison skill folder does not exist.' };
  }
  if (matchedScope === 'project' && matchedCanonBaseDir && !isPathInside(canonicalOther, matchedCanonBaseDir)) {
    return { ok: false, error: 'Comparison skill resolves outside the project directory.' };
  }

  const sfCheck = await resolveContainedSkillFile(canonicalOther, {
    scope: matchedScope,
    canonBaseDir: matchedCanonBaseDir,
  });
  if (!sfCheck.ok || !isPathInside(sfCheck.realSkillFile, canonicalOther)) {
    return { ok: false, error: 'Comparison skill is missing a valid contained SKILL.md.' };
  }

  const { text } = await readBoundedUtf8(sfCheck.realSkillFile, MAX_READ_SKILL_MD_BYTES);
  const frontmatter = parseSkillFrontmatter(text);

  return {
    ok: true,
    id: otherId,
    scope: matchedScope,
    path: canonicalOther,
    skillFile: sfCheck.realSkillFile,
    content: text,
    frontmatter,
  };
};

export const resolveSkillConflict = async ({
  action,
  id,
  skillPath,
  enabled,
  scope = 'user',
  projectDir,
  otherPath,
  otherScope,
  provider,
  allowedProjectDirs,
} = {}) => {
  if (action === 'disable-shadowed') {
    const outcome = await setSkillEnabled({
      id,
      skillPath,
      enabled: false,
      ...(provider ? { provider } : {}),
      scope,
      projectDir,
      allowedProjectDirs,
    });
    if (!outcome.ok) return { ok: false, error: outcome.error };
    return { ok: true, action, id, provider: provider || null };
  }

  if (action === 'read-diff') {
    const primary = await readSkillContent({
      id,
      skillPath,
      enabled,
      scope,
      projectDir,
      allowedProjectDirs,
    });
    if (!primary.ok) return { ok: false, error: primary.error };

    const other = await readContainedConflictPeer({
      otherPath,
      otherScope,
      projectDir,
      allowedProjectDirs,
    });
    if (!other.ok) return { ok: false, error: other.error };

    return {
      ok: true,
      action,
      primary: {
        id: primary.id,
        scope,
        path: primary.canonicalPath,
        skillFile: primary.skillFile,
        content: primary.content,
        frontmatter: primary.frontmatter,
      },
      other: {
        id: other.id,
        scope: other.scope,
        path: other.path,
        skillFile: other.skillFile,
        content: other.content,
        frontmatter: other.frontmatter,
      },
    };
  }

  return { ok: false, error: `Unsupported conflict action "${action}".` };
};

// --- 8. Live filesystem watcher ---

export const createSkillsWatcher = ({ onChange, debounceMs = 300 } = {}) => {
  let started = false;
  let currentProjectDir = null;
  let debounceTimer = null;
  const watchers = new Map();

  const scheduleNotify = () => {
    if (!started) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!started) return;
      try {
        const result = onChange?.();
        if (result && typeof result.catch === 'function') {
          result.catch(() => {});
        }
      } catch {
        // Ignore listener errors so watching stays alive.
      }
    }, debounceMs);
    debounceTimer.unref?.();
  };

  const closeAllWatchers = () => {
    for (const watcher of watchers.values()) {
      try {
        watcher.close();
      } catch {}
    }
    watchers.clear();
  };

  const collectTargetDirs = () => {
    const dirs = new Set();
    for (const root of managedSkillRoots()) {
      dirs.add(path.resolve(root.activeDir));
      dirs.add(path.resolve(root.disabledDir));
    }
    dirs.add(path.resolve(antigravityCliSkillsDirectory()));
    if (typeof currentProjectDir === 'string' && currentProjectDir.trim()) {
      for (const root of projectSkillRoots(currentProjectDir.trim())) {
        dirs.add(path.resolve(root.activeDir));
        dirs.add(path.resolve(root.disabledDir));
      }
    }
    return [...dirs];
  };

  const attachDirWatcher = (dirPath, { recursive = true, matchBasenames = null } = {}) => {
    const key = `${recursive ? 'rec' : 'flat'}:${dirPath}`;
    if (watchers.has(key)) return;

    const handleEvent = (_eventType, filename) => {
      if (matchBasenames) {
        const name = filename ? String(filename) : '';
        if (name && !matchBasenames.has(name)) return;
        if (started) refreshWatchers();
      }
      scheduleNotify();
    };

    let watcher = null;
    try {
      watcher = fsSync.watch(dirPath, { recursive, persistent: false }, handleEvent);
    } catch (error) {
      if (recursive && error?.code !== 'ENOENT') {
        try {
          watcher = fsSync.watch(dirPath, { persistent: false }, handleEvent);
        } catch {
          return;
        }
      } else {
        return;
      }
    }

    watcher.on('error', () => {
      try {
        watcher.close();
      } catch {}
      watchers.delete(key);
    });
    watchers.set(key, watcher);
  };

  const refreshWatchers = () => {
    closeAllWatchers();
    if (!started) return;

    const targetDirs = collectTargetDirs();
    const missingParents = new Map();

    for (const dir of targetDirs) {
      if (fsSync.existsSync(dir)) {
        attachDirWatcher(dir, { recursive: true });
      } else {
        const parent = path.dirname(dir);
        const childName = path.basename(dir);
        if (fsSync.existsSync(parent)) {
          let set = missingParents.get(parent);
          if (!set) {
            set = new Set();
            missingParents.set(parent, set);
          }
          set.add(childName);
        }
      }
    }

    for (const [parent, childNames] of missingParents.entries()) {
      attachDirWatcher(parent, { recursive: false, matchBasenames: childNames });
    }
  };

  return {
    setProjectDir(projectDir) {
      const normalized = typeof projectDir === 'string' && projectDir.trim() ? path.resolve(projectDir.trim()) : null;
      if (normalized === currentProjectDir) return;
      currentProjectDir = normalized;
      if (started) refreshWatchers();
    },
    start() {
      if (started) return;
      started = true;
      refreshWatchers();
    },
    stop() {
      started = false;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      closeAllWatchers();
    },
  };
};
