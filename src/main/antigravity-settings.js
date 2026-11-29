import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAntigravityEffortVariant } from './models.js';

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
// - Writes preserve every unknown/existing key, refuse symlinks, refuse to overwrite
//   unparseable JSON, and atomically rename a mode-0600 temp file in the same directory.

export const ANTIGRAVITY_ORCHESTRATOR_MODEL_MAX_LENGTH = 256;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

export const antigravitySettingsPath = (homeDir = os.homedir()) =>
  path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');

export const isOrchestratorCompositeSlug = (value) => {
  const clean = String(value || '').trim().toLowerCase();
  if (!clean) return false;
  return (
    clean === 'orchestrator' ||
    clean.startsWith('orchestrator ') ||
    clean.startsWith('orchestrator(') ||
    clean.startsWith('gemini-pro-orchestrator') ||
    /(?:^|-)orchestrator(?:$|-)/.test(clean)
  );
};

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

const normalizeLabelEffort = (rawEffort) => {
  const clean = String(rawEffort || '').trim().toLowerCase();
  if (!clean) return null;
  if (clean === 'extra' || clean === 'extra high' || clean === 'extra_high' || clean === 'extra-high') {
    return 'xhigh';
  }
  return clean;
};

/**
 * Resolves a saved `"orchestrator"` role string (either a wire model slug like
 * `"gemini-4-neon-high"` or a display label like `"Gemini 4 Neon (High)"`) into
 * a canonical `{ raw, modelSlug, effort, canonicalId }` descriptor for UI matching
 * and single-agent fast-path detection.
 */
export const resolveOrchestratorModelRef = (rawValue, models = []) => {
  const raw = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!raw) return null;

  const list = Array.isArray(models) ? models : [];
  const lower = raw.toLowerCase();

  // 1. Direct exact match against a model's slug or label (single-tier or base slug).
  for (const model of list) {
    if (!model || typeof model !== 'object') continue;
    const slug = typeof model.slug === 'string' ? model.slug.trim() : '';
    const label = typeof model.label === 'string' ? model.label.trim() : '';
    if (!slug) continue;
    if (slug.toLowerCase() === lower || (label && label.toLowerCase() === lower)) {
      const hasEfforts = Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length > 0;
      const effort = hasEfforts ? null : null;
      return { raw, modelSlug: slug, effort, canonicalId: slug.toLowerCase() };
    }
  }

  // 2. Slug with trailing effort suffix: e.g. "gemini-4-neon-high".
  const slugEffortMatch = /^(.+)-(none|minimal|low|medium|high|xhigh|max|ultra)$/i.exec(raw);
  if (slugEffortMatch) {
    const base = slugEffortMatch[1];
    const effort = slugEffortMatch[2].toLowerCase();
    const matched = list.find(
      (model) => typeof model?.slug === 'string' && model.slug.trim().toLowerCase() === base.toLowerCase()
    );
    const modelSlug = matched ? matched.slug.trim() : base;
    return {
      raw,
      modelSlug,
      effort,
      canonicalId: `${modelSlug.toLowerCase()}-${effort}`,
    };
  }

  // 3. Display label with trailing "(Effort)": e.g. "Gemini 4 Neon (High)" or "Gemini 4 Neon (Extra High)".
  const labelEffortMatch = /^(.+?)\s*\((none|minimal|low|medium|high|xhigh|extra\s*high|extra|max|ultra)\)$/i.exec(raw);
  if (labelEffortMatch) {
    const baseLabel = labelEffortMatch[1].trim();
    const effort = normalizeLabelEffort(labelEffortMatch[2]);
    const matched = list.find(
      (model) =>
        (typeof model?.label === 'string' && model.label.trim().toLowerCase() === baseLabel.toLowerCase()) ||
        (typeof model?.slug === 'string' && model.slug.trim().toLowerCase() === baseLabel.toLowerCase())
    );
    if (matched && typeof matched.slug === 'string' && matched.slug.trim()) {
      const modelSlug = matched.slug.trim();
      // Single-tier models whose slug already carries the effort (e.g. gpt-oss-120b-medium).
      const parsed = parseAntigravityEffortVariant(modelSlug, raw);
      if (parsed && parsed.baseSlug) {
        return {
          raw,
          modelSlug,
          effort: parsed.effort,
          canonicalId: modelSlug.toLowerCase(),
        };
      }
      return {
        raw,
        modelSlug,
        effort,
        canonicalId: effort ? `${modelSlug.toLowerCase()}-${effort}` : modelSlug.toLowerCase(),
      };
    }
    return {
      raw,
      modelSlug: baseLabel,
      effort,
      canonicalId: `${baseLabel.toLowerCase()}|${effort ?? ''}`,
    };
  }

  return { raw, modelSlug: raw, effort: null, canonicalId: lower };
};

/**
 * True when both Planner and Executor are explicitly configured and resolve to
 * the exact same model and thinking effort (Antigravity 1.5.17+ runs single-agent
 * directly on that model). Distinct models or distinct effort levels of the same
 * model family return `false` (two-phase plan-and-execute).
 */
export const isOrchestratorSingleAgentFastPath = (planner, executor, models = []) => {
  const left = resolveOrchestratorModelRef(planner, models);
  const right = resolveOrchestratorModelRef(executor, models);
  if (!left || !right) return false;
  return left.canonicalId === right.canonicalId;
};

const assertNotSymlink = async (targetPath, label) => {
  try {
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) {
      return { ok: false, error: `Refusing to access ${label} through a symbolic link.` };
    }
    return { ok: true, stat };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, stat: null };
    return { ok: false, error: error?.message || `Could not inspect ${label}.` };
  }
};

const assertSafeSettingsPath = async (targetPath) => {
  const fileCheck = await assertNotSymlink(targetPath, 'Antigravity settings.json');
  if (!fileCheck.ok) return fileCheck;
  if (fileCheck.stat && !fileCheck.stat.isFile()) {
    return { ok: false, error: 'Antigravity settings.json path is not a regular file.' };
  }
  const dirCheck = await assertNotSymlink(path.dirname(targetPath), 'Antigravity settings directory');
  if (!dirCheck.ok) return dirCheck;
  if (dirCheck.stat && !dirCheck.stat.isDirectory()) {
    return { ok: false, error: 'Antigravity settings directory path is not a directory.' };
  }
  return { ok: true, exists: Boolean(fileCheck.stat) };
};

export const readAntigravityOrchestratorConfig = async ({
  settingsPath,
  homeDir = os.homedir(),
  models = [],
} = {}) => {
  const resolvedPath = settingsPath || antigravitySettingsPath(homeDir);
  const safe = await assertSafeSettingsPath(resolvedPath);
  if (!safe.ok) {
    return { ok: false, path: resolvedPath, planner: null, executor: null, singleAgentFastPath: false, error: safe.error };
  }
  if (!safe.exists) {
    return {
      ok: true,
      exists: false,
      path: resolvedPath,
      planner: null,
      executor: null,
      singleAgentFastPath: false,
    };
  }

  let rawText;
  try {
    rawText = await fs.readFile(resolvedPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        ok: true,
        exists: false,
        path: resolvedPath,
        planner: null,
        executor: null,
        singleAgentFastPath: false,
      };
    }
    return {
      ok: false,
      path: resolvedPath,
      planner: null,
      executor: null,
      singleAgentFastPath: false,
      error: error?.message || 'Could not read Antigravity settings.json.',
    };
  }

  let parsed;
  try {
    const trimmed = rawText.replace(/^\uFEFF/, '').trim();
    parsed = trimmed ? JSON.parse(trimmed) : {};
  } catch {
    return {
      ok: false,
      path: resolvedPath,
      planner: null,
      executor: null,
      singleAgentFastPath: false,
      error: `Antigravity settings.json contains invalid JSON (${resolvedPath}). Repair it before editing Orchestrator settings.`,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      path: resolvedPath,
      planner: null,
      executor: null,
      singleAgentFastPath: false,
      error: `Antigravity settings.json must contain a JSON object (${resolvedPath}).`,
    };
  }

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

  return {
    ok: true,
    exists: true,
    path: resolvedPath,
    planner,
    executor,
    singleAgentFastPath: isOrchestratorSingleAgentFastPath(planner, executor, models),
  };
};

export const writeAntigravityOrchestratorConfig = async ({
  planner,
  executor,
  settingsPath,
  homeDir = os.homedir(),
  models = [],
} = {}) => {
  const checkedPlanner = validateOrchestratorModelInput(planner, 'Orchestrator planner');
  if (!checkedPlanner.ok) return checkedPlanner;
  const checkedExecutor = validateOrchestratorModelInput(executor, 'Orchestrator executor');
  if (!checkedExecutor.ok) return checkedExecutor;

  const resolvedPath = settingsPath || antigravitySettingsPath(homeDir);
  const safe = await assertSafeSettingsPath(resolvedPath);
  if (!safe.ok) return { ok: false, error: safe.error };

  let existing = {};
  if (safe.exists) {
    let rawText;
    try {
      rawText = await fs.readFile(resolvedPath, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        return { ok: false, error: error?.message || 'Could not read Antigravity settings.json.' };
      }
      rawText = '';
    }
    const trimmed = rawText.replace(/^\uFEFF/, '').trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return {
            ok: false,
            error: `Refusing to overwrite non-object Antigravity settings.json (${resolvedPath}).`,
          };
        }
        existing = parsed;
      } catch {
        return {
          ok: false,
          error: `Refusing to overwrite malformed Antigravity settings.json (${resolvedPath}). Repair the file first.`,
        };
      }
    }
  }

  const next = { ...existing };
  const existingOrchestrator =
    existing.orchestrator && typeof existing.orchestrator === 'object' && !Array.isArray(existing.orchestrator)
      ? { ...existing.orchestrator }
      : {};

  if (checkedPlanner.value) existingOrchestrator.planner = checkedPlanner.value;
  else delete existingOrchestrator.planner;

  if (checkedExecutor.value) existingOrchestrator.executor = checkedExecutor.value;
  else delete existingOrchestrator.executor;

  if (Object.keys(existingOrchestrator).length > 0) {
    next.orchestrator = existingOrchestrator;
  } else {
    delete next.orchestrator;
  }

  const dir = path.dirname(resolvedPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  // Re-check symlink safety right before writing the temp file.
  const safeAfterMkdir = await assertSafeSettingsPath(resolvedPath);
  if (!safeAfterMkdir.ok) return { ok: false, error: safeAfterMkdir.error };

  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  const tmpName = `.settings.json.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  const openFlags =
    fsSync.constants.O_WRONLY |
    fsSync.constants.O_CREAT |
    fsSync.constants.O_EXCL |
    (fsSync.constants.O_NOFOLLOW || 0);

  let handle = null;
  try {
    handle = await fs.open(tmpPath, openFlags, 0o600);
    await handle.writeFile(serialized, 'utf8');
    await handle.sync().catch(() => {});
    await handle.close();
    handle = null;
    if (process.platform !== 'win32') {
      await fs.chmod(tmpPath, 0o600).catch(() => {});
    }
    await fs.rename(tmpPath, resolvedPath);
    if (process.platform !== 'win32') {
      await fs.chmod(resolvedPath, 0o600).catch(() => {});
    }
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

  return {
    ok: true,
    path: resolvedPath,
    planner: checkedPlanner.value,
    executor: checkedExecutor.value,
    singleAgentFastPath: isOrchestratorSingleAgentFastPath(checkedPlanner.value, checkedExecutor.value, models),
  };
};
