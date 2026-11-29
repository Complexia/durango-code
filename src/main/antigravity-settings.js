import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isOrchestratorCompositeSlug,
  isOrchestratorSingleAgentFastPath,
  resolveOrchestratorExecutionMode,
  resolveOrchestratorModelRef,
} from '../antigravity-orchestrator.js';

// Safe, atomic reader/writer for Antigravity CLI's `~/.gemini/antigravity-cli/settings.json`
// `"orchestrator"` block (`{ planner?: string, executor?: string }`).
//
// Verified against `agy 1.5.20` (`agy --settings <file> agents`):
// - `"orchestrator"` is an object whose validated keys are `"planner"` (string)
//   and `"executor"` (string). Non-string values are rejected by `agy`.
// - Each string identifies a concrete model + effort tier (e.g. `"gemini-4-neon-high"`
//   or display label `"Gemini 4 Neon (High)"`).
// - When both Planner and Executor resolve to the same model and thinking effort,
//   Antigravity 1.5.17+ runs single-agent directly on that model; distinct models
//   or distinct effort levels of the same model family run two-phase plan-and-execute.
// - Writes preserve every unknown/existing key, verify ancestor directories are real
//   directories (never symlinks), open existing files via `O_NOFOLLOW`, refuse to
//   overwrite blank or unparseable JSON, serialize concurrent saves per path, detect
//   concurrent external modifications before renaming, and atomically rename a
//   mode-0600 temp file (chmod on the handle before rename, never pathname chmod after).

export {
  isOrchestratorCompositeSlug,
  isOrchestratorSingleAgentFastPath,
  resolveOrchestratorExecutionMode,
  resolveOrchestratorModelRef,
};

export const ANTIGRAVITY_ORCHESTRATOR_MODEL_MAX_LENGTH = 256;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const HAS_O_NOFOLLOW = typeof fsSync.constants?.O_NOFOLLOW === 'number' && fsSync.constants.O_NOFOLLOW !== 0;
const O_NOFOLLOW_FLAG = HAS_O_NOFOLLOW ? fsSync.constants.O_NOFOLLOW : 0;

// Per-canonical-path write serialization queue so concurrent saves from
// multiple Settings windows never clobber each other's read-modify-write.
const settingsWriteQueues = new Map();

const enqueueSettingsWrite = (canonicalPath, task) => {
  const prev = settingsWriteQueues.get(canonicalPath) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  const tail = next.then(
    () => {},
    () => {}
  );
  settingsWriteQueues.set(canonicalPath, tail);
  tail.finally(() => {
    if (settingsWriteQueues.get(canonicalPath) === tail) {
      settingsWriteQueues.delete(canonicalPath);
    }
  });
  return next;
};

export const antigravitySettingsPath = (homeDir = os.homedir()) =>
  path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');

export const validateOrchestratorModelInput = (value, roleLabel = 'Orchestrator model') => {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: null };
  }
  if (typeof value !== 'string') {
    return { ok: false, error: `${roleLabel} must be a string.` };
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    return { ok: false, error: `${roleLabel} cannot contain control characters.` };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (trimmed.length > ANTIGRAVITY_ORCHESTRATOR_MODEL_MAX_LENGTH) {
    return {
      ok: false,
      error: `${roleLabel} is too long (max ${ANTIGRAVITY_ORCHESTRATOR_MODEL_MAX_LENGTH} characters).`,
    };
  }
  if (isOrchestratorCompositeSlug(trimmed)) {
    return {
      ok: false,
      error: `${roleLabel} cannot be a composite Orchestrator entry.`,
    };
  }
  return { ok: true, value: trimmed };
};

const getAncestorDirsToVerify = (resolvedPath, homeDir) => {
  const target = path.resolve(resolvedPath);
  const parentDir = path.dirname(target);
  const baseDir = path.resolve(homeDir || os.homedir());
  const rel = path.relative(baseDir, parentDir);

  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    const segments = rel.split(path.sep).filter(Boolean);
    const dirs = [];
    let cursor = baseDir;
    for (const seg of segments) {
      cursor = path.join(cursor, seg);
      dirs.push(cursor);
    }
    return dirs;
  }

  // Fallback for explicit settingsPath outside homeDir: verify the immediate
  // parent and grandparent directories (matching `.gemini/antigravity-cli`).
  const dirs = [];
  const grandParent = path.dirname(parentDir);
  if (grandParent && grandParent !== parentDir && grandParent !== path.parse(grandParent).root) {
    dirs.push(grandParent);
  }
  if (parentDir && parentDir !== path.parse(parentDir).root) {
    dirs.push(parentDir);
  }
  return dirs;
};

const assertSafeAncestorDirs = async (resolvedPath, homeDir) => {
  const ancestors = getAncestorDirsToVerify(resolvedPath, homeDir);
  for (const dir of ancestors) {
    try {
      const stat = await fs.lstat(dir);
      if (stat.isSymbolicLink()) {
        return {
          ok: false,
          error: `Refusing to access Antigravity settings directory through a symbolic link (${dir}).`,
        };
      }
      if (!stat.isDirectory()) {
        return {
          ok: false,
          error: `Antigravity settings directory path is not a directory (${dir}).`,
        };
      }
    } catch (error) {
      if (error?.code === 'ENOENT') {
        // Missing ancestor means settings.json does not exist yet; remaining
        // descendants cannot exist either.
        return { ok: true, missingFrom: dir };
      }
      if (error?.code === 'ENOTDIR') {
        return {
          ok: false,
          error: `Antigravity settings directory path is not a directory (${dir}).`,
        };
      }
      return {
        ok: false,
        error: error?.message || `Could not inspect Antigravity settings directory (${dir}).`,
      };
    }
  }
  return { ok: true, missingFrom: null };
};

const ensureSafeAncestorDirs = async (resolvedPath, homeDir) => {
  const ancestors = getAncestorDirsToVerify(resolvedPath, homeDir);
  for (const dir of ancestors) {
    let stat = null;
    try {
      stat = await fs.lstat(dir);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        return {
          ok: false,
          error: error?.message || `Could not inspect Antigravity settings directory (${dir}).`,
        };
      }
    }
    if (stat) {
      if (stat.isSymbolicLink()) {
        return {
          ok: false,
          error: `Refusing to access Antigravity settings directory through a symbolic link (${dir}).`,
        };
      }
      if (!stat.isDirectory()) {
        return {
          ok: false,
          error: `Antigravity settings directory path is not a directory (${dir}).`,
        };
      }
      continue;
    }
    try {
      await fs.mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        return {
          ok: false,
          error: error?.message || `Could not create Antigravity settings directory (${dir}).`,
        };
      }
    }
    // Re-verify the created/existing directory is a real directory, not a symlink.
    try {
      const after = await fs.lstat(dir);
      if (after.isSymbolicLink()) {
        return {
          ok: false,
          error: `Refusing to access Antigravity settings directory through a symbolic link (${dir}).`,
        };
      }
      if (!after.isDirectory()) {
        return {
          ok: false,
          error: `Antigravity settings directory path is not a directory (${dir}).`,
        };
      }
    } catch (error) {
      return {
        ok: false,
        error: error?.message || `Could not verify Antigravity settings directory (${dir}).`,
      };
    }
  }
  return { ok: true };
};

/**
 * Opens an existing `settings.json` directly via `O_RDONLY | O_NOFOLLOW`,
 * verifies `handle.stat().isFile()`, and reads from that open handle so there
 * is never a `lstat` + pathname reopen TOCTOU window.
 */
const openAndReadSettingsRaw = async (resolvedPath, homeDir) => {
  const ancestorCheck = await assertSafeAncestorDirs(resolvedPath, homeDir);
  if (!ancestorCheck.ok) return ancestorCheck;
  if (ancestorCheck.missingFrom) {
    return { ok: true, exists: false, rawText: null, identity: null };
  }

  // Fallback check on platforms without O_NOFOLLOW (e.g. Windows).
  if (!HAS_O_NOFOLLOW) {
    try {
      const linkStat = await fs.lstat(resolvedPath);
      if (linkStat.isSymbolicLink()) {
        return { ok: false, error: 'Refusing to access Antigravity settings.json through a symbolic link.' };
      }
      if (!linkStat.isFile()) {
        return { ok: false, error: 'Antigravity settings.json path is not a regular file.' };
      }
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { ok: true, exists: false, rawText: null, identity: null };
      }
      return { ok: false, error: error?.message || 'Could not inspect Antigravity settings.json.' };
    }
  }

  let handle = null;
  try {
    handle = await fs.open(resolvedPath, fsSync.constants.O_RDONLY | O_NOFOLLOW_FLAG);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return { ok: false, error: 'Antigravity settings.json path is not a regular file.' };
    }
    const rawText = await handle.readFile('utf8');
    return {
      ok: true,
      exists: true,
      rawText,
      identity: {
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
      },
    };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: true, exists: false, rawText: null, identity: null };
    }
    if (error?.code === 'ELOOP') {
      return { ok: false, error: 'Refusing to access Antigravity settings.json through a symbolic link.' };
    }
    if (error?.code === 'ENOTDIR') {
      return { ok: false, error: 'Antigravity settings directory path is not a directory.' };
    }
    return {
      ok: false,
      error: error?.message || 'Could not read Antigravity settings.json.',
    };
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
};

const parseSettingsJsonStrict = (rawText, resolvedPath) => {
  const trimmed = String(rawText ?? '').replace(/^\uFEFF/, '').trim();
  // Only ENOENT is treated as unconfigured; an existing 0-byte or whitespace-only
  // file is invalid JSON and must not be silently treated as `{}` or overwritten.
  if (!trimmed) {
    return {
      ok: false,
      error: `Antigravity settings.json is empty or contains invalid JSON (${resolvedPath}). Repair it before editing Orchestrator settings.`,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      error: `Antigravity settings.json contains invalid JSON (${resolvedPath}). Repair it before editing Orchestrator settings.`,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `Antigravity settings.json must contain a JSON object (${resolvedPath}).`,
    };
  }
  return { ok: true, parsed };
};

const sameFileSnapshot = (before, after) => {
  if (before.exists !== after.exists) return false;
  if (!before.exists) return true;
  if (!before.identity || !after.identity) return false;
  return (
    before.identity.dev === after.identity.dev &&
    before.identity.ino === after.identity.ino &&
    before.identity.size === after.identity.size &&
    before.identity.mtimeMs === after.identity.mtimeMs &&
    before.rawText === after.rawText
  );
};

export const readAntigravityOrchestratorConfig = async ({
  settingsPath,
  homeDir = os.homedir(),
  models = [],
} = {}) => {
  const resolvedPath = settingsPath || antigravitySettingsPath(homeDir);
  const raw = await openAndReadSettingsRaw(resolvedPath, homeDir);
  if (!raw.ok) {
    return {
      ok: false,
      path: resolvedPath,
      planner: null,
      executor: null,
      executionMode: 'default',
      singleAgentFastPath: false,
      error: raw.error,
    };
  }
  if (!raw.exists) {
    return {
      ok: true,
      exists: false,
      path: resolvedPath,
      planner: null,
      executor: null,
      executionMode: 'default',
      singleAgentFastPath: false,
    };
  }

  const parsedResult = parseSettingsJsonStrict(raw.rawText, resolvedPath);
  if (!parsedResult.ok) {
    return {
      ok: false,
      path: resolvedPath,
      planner: null,
      executor: null,
      executionMode: 'default',
      singleAgentFastPath: false,
      error: parsedResult.error,
    };
  }

  const parsed = parsedResult.parsed;
  const orchestrator =
    parsed.orchestrator && typeof parsed.orchestrator === 'object' && !Array.isArray(parsed.orchestrator)
      ? parsed.orchestrator
      : null;
  const planner =
    typeof orchestrator?.planner === 'string' && orchestrator.planner.trim()
      ? orchestrator.planner.trim()
      : null;
  const executor =
    typeof orchestrator?.executor === 'string' && orchestrator.executor.trim()
      ? orchestrator.executor.trim()
      : null;
  const executionMode = resolveOrchestratorExecutionMode(planner, executor, models);

  return {
    ok: true,
    exists: true,
    path: resolvedPath,
    planner,
    executor,
    executionMode,
    singleAgentFastPath: executionMode === 'single-agent',
  };
};

export const writeAntigravityOrchestratorConfig = async (input = {}) => {
  const safeInput = input && typeof input === 'object' ? input : {};
  const hasPlannerPatch = 'planner' in safeInput && safeInput.planner !== undefined;
  const hasExecutorPatch = 'executor' in safeInput && safeInput.executor !== undefined;
  const {
    planner,
    executor,
    settingsPath,
    homeDir = os.homedir(),
    models = [],
    _beforeRename = null,
  } = safeInput;

  const checkedPlanner = hasPlannerPatch
    ? validateOrchestratorModelInput(planner, 'Orchestrator planner')
    : { ok: true, value: undefined };
  if (!checkedPlanner.ok) return checkedPlanner;
  const checkedExecutor = hasExecutorPatch
    ? validateOrchestratorModelInput(executor, 'Orchestrator executor')
    : { ok: true, value: undefined };
  if (!checkedExecutor.ok) return checkedExecutor;

  const resolvedPath = settingsPath || antigravitySettingsPath(homeDir);
  const canonicalKey = path.resolve(resolvedPath);

  return enqueueSettingsWrite(canonicalKey, async () => {
    const initial = await openAndReadSettingsRaw(resolvedPath, homeDir);
    if (!initial.ok) return { ok: false, error: initial.error };

    let existing = {};
    if (initial.exists) {
      const parsedResult = parseSettingsJsonStrict(initial.rawText, resolvedPath);
      if (!parsedResult.ok) {
        return {
          ok: false,
          error: parsedResult.error.replace(/^Antigravity settings\.json/, 'Refusing to overwrite Antigravity settings.json'),
        };
      }
      existing = parsedResult.parsed;
    }

    const next = { ...existing };
    const existingOrchestrator =
      existing.orchestrator && typeof existing.orchestrator === 'object' && !Array.isArray(existing.orchestrator)
        ? { ...existing.orchestrator }
        : {};

    if (hasPlannerPatch) {
      if (checkedPlanner.value) existingOrchestrator.planner = checkedPlanner.value;
      else delete existingOrchestrator.planner;
    }

    if (hasExecutorPatch) {
      if (checkedExecutor.value) existingOrchestrator.executor = checkedExecutor.value;
      else delete existingOrchestrator.executor;
    }

    if (Object.keys(existingOrchestrator).length > 0) {
      next.orchestrator = existingOrchestrator;
    } else {
      delete next.orchestrator;
    }

    const effectivePlanner =
      typeof existingOrchestrator.planner === 'string' && existingOrchestrator.planner.trim()
        ? existingOrchestrator.planner.trim()
        : null;
    const effectiveExecutor =
      typeof existingOrchestrator.executor === 'string' && existingOrchestrator.executor.trim()
        ? existingOrchestrator.executor.trim()
        : null;

    const ensured = await ensureSafeAncestorDirs(resolvedPath, homeDir);
    if (!ensured.ok) return { ok: false, error: ensured.error };

    const dir = path.dirname(resolvedPath);
    const serialized = `${JSON.stringify(next, null, 2)}\n`;
    const tmpName = `.settings.json.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const tmpPath = path.join(dir, tmpName);
    const openFlags =
      fsSync.constants.O_WRONLY |
      fsSync.constants.O_CREAT |
      fsSync.constants.O_EXCL |
      O_NOFOLLOW_FLAG;

    let handle = null;
    try {
      handle = await fs.open(tmpPath, openFlags, 0o600);
      await handle.writeFile(serialized, 'utf8');
      if (process.platform !== 'win32') {
        await handle.chmod(0o600);
      }
      await handle.sync().catch(() => {});
      await handle.close();
      handle = null;

      if (typeof _beforeRename === 'function') {
        await _beforeRename({ settingsPath: resolvedPath, tmpPath });
      }

      // Re-verify ancestor safety, symlink safety (O_NOFOLLOW), and file
      // identity/content right before renaming so concurrent external CLI edits
      // (or a symlink swap) are never clobbered.
      const beforeRenameSnapshot = await openAndReadSettingsRaw(resolvedPath, homeDir);
      if (!beforeRenameSnapshot.ok) {
        await fs.unlink(tmpPath).catch(() => {});
        return { ok: false, error: beforeRenameSnapshot.error };
      }
      if (!sameFileSnapshot(initial, beforeRenameSnapshot)) {
        await fs.unlink(tmpPath).catch(() => {});
        return {
          ok: false,
          conflict: true,
          error:
            'Antigravity settings.json was modified externally while saving. Reload and try again.',
        };
      }

      await fs.rename(tmpPath, resolvedPath);
    } catch (error) {
      if (handle) {
        await handle.close().catch(() => {});
      }
      await fs.unlink(tmpPath).catch(() => {});
      return {
        ok: false,
        error: error?.message || 'Could not write Antigravity settings.json.',
      };
    }

    const executionMode = resolveOrchestratorExecutionMode(
      effectivePlanner,
      effectiveExecutor,
      models
    );
    return {
      ok: true,
      path: resolvedPath,
      planner: effectivePlanner,
      executor: effectiveExecutor,
      executionMode,
      singleAgentFastPath: executionMode === 'single-agent',
    };
  });
};
