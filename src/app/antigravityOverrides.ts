import type { AgentModel } from '../agentCatalog';
import type { AntigravityScopeOverrides, ProviderRuntimeOptions } from '../store';
import {
  defaultOrchestratorEffortForModel,
  isOrchestratorCompositeSlug,
  resolveOrchestratorExecutionMode,
  resolveOrchestratorModelRef,
  type OrchestratorExecutionMode,
} from '../antigravity-orchestrator.js';

export {
  defaultOrchestratorEffortForModel,
  resolveOrchestratorExecutionMode,
  type OrchestratorExecutionMode,
};

export const ANTIGRAVITY_MAX_AGENT_LENGTH = 256;
export const ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES = 64;
export const ANTIGRAVITY_MAX_DIR_LENGTH = 4096;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

export const validateAntigravityAgentInput = (
  raw: string
): { ok: true; value: string } | { ok: false; error: string } => {
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    return { ok: false, error: 'Agent name cannot contain control characters.' };
  }
  const trimmed = raw.trim();
  if (trimmed.length > ANTIGRAVITY_MAX_AGENT_LENGTH) {
    return { ok: false, error: `Agent name is too long (max ${ANTIGRAVITY_MAX_AGENT_LENGTH} characters).` };
  }
  if (trimmed.startsWith('-')) {
    return { ok: false, error: 'Agent name cannot start with "-".' };
  }
  return { ok: true, value: trimmed };
};

export const validateAntigravityDirectoryInput = (
  raw: string
): { ok: true; value: string } | { ok: false; error: string } => {
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    return { ok: false, error: 'Directory path cannot contain control characters.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter a directory path.' };
  }
  if (trimmed.length > ANTIGRAVITY_MAX_DIR_LENGTH) {
    return { ok: false, error: `Directory path is too long (max ${ANTIGRAVITY_MAX_DIR_LENGTH} characters).` };
  }
  if (trimmed.startsWith('-')) {
    return { ok: false, error: 'Directory path cannot start with "-".' };
  }
  return { ok: true, value: trimmed };
};

/**
 * Browser-safe path normalizer for deduplicating and counting additional
 * directories in the UI consistently with main's path normalization.
 */
export const normalizeDirectoryForDedupe = (raw: string): string => {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  // Preserve leading UNC `\\` or Windows drive roots while collapsing repeated separators.
  const isUnc = trimmed.startsWith('\\\\');
  const slashCollapsed = isUnc
    ? `\\\\${trimmed.slice(2).replace(/[\\/]+/g, '\\')}`
    : trimmed.replace(/\/{2,}/g, '/');
  // Strip trailing slashes except root `/` or drive root `C:\` / `C:/`.
  if (slashCollapsed === '/' || /^[A-Za-z]:[\\/]$/.test(slashCollapsed)) {
    return slashCollapsed;
  }
  const stripped = slashCollapsed.replace(/[\\/]+$/, '');
  return stripped || slashCollapsed;
};

export const countEffectiveAdditionalDirectories = ({
  inheritedDirs = [],
  localDirs = [],
  replaceInherited = false,
  candidate,
}: {
  inheritedDirs?: readonly string[];
  localDirs?: readonly string[];
  replaceInherited?: boolean;
  candidate?: string;
}): number => {
  const seen = new Set<string>();
  const add = (dir: string) => {
    const normalized = normalizeDirectoryForDedupe(dir);
    if (normalized) seen.add(normalized);
  };
  if (!replaceInherited) {
    for (const dir of inheritedDirs) add(dir);
  }
  for (const dir of localDirs) add(dir);
  if (candidate) add(candidate);
  return seen.size;
};

export const hasAntigravityScopeOverrides = (overrides: AntigravityScopeOverrides | undefined | null): boolean => {
  if (!overrides) return false;
  return (
    typeof overrides.agent === 'string' ||
    (Array.isArray(overrides.additionalDirectories) && overrides.additionalDirectories.length > 0) ||
    overrides.replaceAdditionalDirectories === true
  );
};

export type TaggedDirectory = {
  path: string;
  source: 'global' | 'project' | 'thread';
};

export type ResolvedAntigravityPreview = {
  effectiveAgent: string;
  effectiveAgentSource: 'default' | 'global' | 'project' | 'thread';
  inheritedAgent: string;
  inheritedAgentSource: 'default' | 'global' | 'project';
  inheritedDirs: TaggedDirectory[];
  effectiveDirs: TaggedDirectory[];
};

const dedupeTagged = (entries: TaggedDirectory[]): TaggedDirectory[] => {
  const seen = new Set<string>();
  const out: TaggedDirectory[] = [];
  for (const entry of entries) {
    const clean = entry.path.trim();
    const key = normalizeDirectoryForDedupe(clean);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ path: clean, source: entry.source });
  }
  return out;
};

/**
 * Computes inherited vs effective Antigravity `--agent` and `--add-dir` preview
 * for either the project scope (omit `threadOverrides`) or the thread scope.
 */
export const resolveAntigravityPreview = ({
  globalOptions,
  projectOverrides,
  threadOverrides,
  scope,
}: {
  globalOptions?: ProviderRuntimeOptions | null;
  projectOverrides?: AntigravityScopeOverrides | null;
  threadOverrides?: AntigravityScopeOverrides | null;
  scope: 'project' | 'thread';
}): ResolvedAntigravityPreview => {
  const globalAgent = typeof globalOptions?.antigravityAgent === 'string' ? globalOptions.antigravityAgent.trim() : '';
  const globalDirs: TaggedDirectory[] = (
    Array.isArray(globalOptions?.antigravityAdditionalDirectories)
      ? globalOptions.antigravityAdditionalDirectories
      : []
  )
    .map((dir) => String(dir).trim())
    .filter(Boolean)
    .map((path) => ({ path, source: 'global' as const }));

  const hasProjectAgent = typeof projectOverrides?.agent === 'string';
  const projectAgent = hasProjectAgent ? projectOverrides!.agent!.trim() : '';
  const projectDirs: TaggedDirectory[] = (
    Array.isArray(projectOverrides?.additionalDirectories) ? projectOverrides!.additionalDirectories : []
  )
    .map((dir) => String(dir).trim())
    .filter(Boolean)
    .map((path) => ({ path, source: 'project' as const }));

  const afterProjectAgent = hasProjectAgent ? projectAgent : globalAgent;
  const afterProjectAgentSource: 'default' | 'global' | 'project' = hasProjectAgent
    ? 'project'
    : globalAgent
      ? 'global'
      : 'default';
  const afterProjectDirs = dedupeTagged(
    projectOverrides?.replaceAdditionalDirectories === true ? projectDirs : [...globalDirs, ...projectDirs]
  );

  if (scope === 'project') {
    return {
      effectiveAgent: afterProjectAgent,
      effectiveAgentSource: afterProjectAgentSource,
      inheritedAgent: globalAgent,
      inheritedAgentSource: globalAgent ? 'global' : 'default',
      inheritedDirs: dedupeTagged(globalDirs),
      effectiveDirs: afterProjectDirs,
    };
  }

  const hasThreadAgent = typeof threadOverrides?.agent === 'string';
  const threadAgent = hasThreadAgent ? threadOverrides!.agent!.trim() : '';
  const threadDirs: TaggedDirectory[] = (
    Array.isArray(threadOverrides?.additionalDirectories) ? threadOverrides!.additionalDirectories : []
  )
    .map((dir) => String(dir).trim())
    .filter(Boolean)
    .map((path) => ({ path, source: 'thread' as const }));

  const effectiveAgent = hasThreadAgent ? threadAgent : afterProjectAgent;
  const effectiveAgentSource: 'default' | 'global' | 'project' | 'thread' = hasThreadAgent
    ? 'thread'
    : afterProjectAgentSource;
  const effectiveDirs = dedupeTagged(
    threadOverrides?.replaceAdditionalDirectories === true ? threadDirs : [...afterProjectDirs, ...threadDirs]
  );

  return {
    effectiveAgent,
    effectiveAgentSource,
    inheritedAgent: afterProjectAgent,
    inheritedAgentSource: afterProjectAgentSource,
    inheritedDirs: afterProjectDirs,
    effectiveDirs,
  };
};

// ---------------------------------------------------------------------------
// Orchestrator Planner & Executor UI helpers (shared with src/antigravity-orchestrator.js)
// ---------------------------------------------------------------------------

export const isOrchestratorCompositeModel = (model: Pick<AgentModel, 'slug' | 'label'>): boolean =>
  isOrchestratorCompositeSlug(model.slug) || isOrchestratorCompositeSlug(model.label);

export const selectableOrchestratorModels = (models: AgentModel[]): AgentModel[] =>
  models.filter((model) => model.providerId === 'antigravity' && !isOrchestratorCompositeModel(model));

const EFFORT_LABELS: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra',
};

export const orchestratorEffortLabel = (effort: string): string => EFFORT_LABELS[effort] ?? effort;

export const formatOrchestratorWireValue = (model: AgentModel | undefined, effort: string | null): string | null => {
  if (!model) return null;
  const efforts =
    Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length > 0 ? model.reasoningEfforts : null;
  if (!efforts) return model.slug;
  const effectiveEffort =
    effort && efforts.includes(effort) ? effort : defaultOrchestratorEffortForModel(model);
  return effectiveEffort ? `${model.slug}-${effectiveEffort}` : model.slug;
};

export type ParsedOrchestratorSelection = {
  /** Model slug from `models`, or `''` for default, or `'__custom__'` when unrecognized. */
  modelSlug: string;
  effort: string | null;
  customRaw: string | null;
  canonicalId: string | null;
};

export const parseOrchestratorSelection = (
  rawValue: string | null | undefined,
  models: AgentModel[]
): ParsedOrchestratorSelection => {
  const resolved = resolveOrchestratorModelRef(rawValue, models);
  if (!resolved) {
    return { modelSlug: '', effort: null, customRaw: null, canonicalId: null };
  }
  if (resolved.matched) {
    return {
      modelSlug: resolved.modelSlug,
      effort: resolved.effort,
      customRaw: null,
      canonicalId: resolved.canonicalId,
    };
  }
  return {
    modelSlug: '__custom__',
    effort: null,
    customRaw: resolved.raw,
    canonicalId: resolved.canonicalId,
  };
};

export const isOrchestratorSingleAgentSelection = (
  plannerRaw: string | null | undefined,
  executorRaw: string | null | undefined,
  models: AgentModel[]
): boolean => resolveOrchestratorExecutionMode(plannerRaw, executorRaw, models) === 'single-agent';
