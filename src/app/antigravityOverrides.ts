import type { AgentModel } from '../agentCatalog';
import type { AntigravityScopeOverrides, ProviderRuntimeOptions } from '../store';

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
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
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
// Orchestrator Planner & Executor UI helpers (mirrors src/main/antigravity-settings.js)
// ---------------------------------------------------------------------------

export const isOrchestratorCompositeModel = (model: Pick<AgentModel, 'slug' | 'label'>): boolean => {
  const slug = String(model.slug || '').trim().toLowerCase();
  const label = String(model.label || '').trim().toLowerCase();
  return (
    slug.startsWith('gemini-pro-orchestrator') ||
    /(?:^|-)orchestrator(?:$|-)/.test(slug) ||
    label === 'orchestrator' ||
    label.startsWith('orchestrator (')
  );
};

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

export const defaultOrchestratorEffortForModel = (model: AgentModel | undefined): string | null => {
  const efforts = model?.reasoningEfforts;
  if (!Array.isArray(efforts) || efforts.length === 0) return null;
  // Matches agy 1.5.15+: Orchestrator Planner/Executor defaults to `high` when available,
  // falling back to the model's highest offered tier otherwise.
  if (efforts.includes('high')) return 'high';
  return efforts[efforts.length - 1] ?? null;
};

export const formatOrchestratorWireValue = (model: AgentModel | undefined, effort: string | null): string | null => {
  if (!model) return null;
  const efforts = Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length > 0 ? model.reasoningEfforts : null;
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

const normalizeLabelEffort = (raw: string): string => {
  const lower = raw.trim().toLowerCase();
  if (lower === 'extra' || lower === 'extra high' || lower === 'extra_high' || lower === 'extra-high') {
    return 'xhigh';
  }
  return lower;
};

export const parseOrchestratorSelection = (
  rawValue: string | null | undefined,
  models: AgentModel[]
): ParsedOrchestratorSelection => {
  const raw = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!raw) {
    return { modelSlug: '', effort: null, customRaw: null, canonicalId: null };
  }
  const lower = raw.toLowerCase();

  // Exact slug or label match (single-tier or base slug)
  for (const model of models) {
    if (model.slug.toLowerCase() === lower || model.label.toLowerCase() === lower) {
      const hasEfforts = Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length > 0;
      const effort = hasEfforts ? defaultOrchestratorEffortForModel(model) : null;
      return {
        modelSlug: model.slug,
        effort,
        customRaw: null,
        canonicalId: effort ? `${model.slug.toLowerCase()}-${effort}` : model.slug.toLowerCase(),
      };
    }
  }

  // Slug with effort suffix: e.g. "gemini-4-neon-high"
  const slugMatch = /^(.+)-(none|minimal|low|medium|high|xhigh|max|ultra)$/i.exec(raw);
  if (slugMatch) {
    const base = slugMatch[1];
    const effort = slugMatch[2].toLowerCase();
    const matched = models.find((model) => model.slug.toLowerCase() === base.toLowerCase());
    if (matched) {
      const hasEfforts = Array.isArray(matched.reasoningEfforts) && matched.reasoningEfforts.length > 0;
      return {
        modelSlug: matched.slug,
        effort: hasEfforts ? effort : null,
        customRaw: null,
        canonicalId: `${matched.slug.toLowerCase()}-${effort}`,
      };
    }
  }

  // Label with "(Effort)": e.g. "Gemini 4 Neon (High)"
  const labelMatch = /^(.+?)\s*\((none|minimal|low|medium|high|xhigh|extra\s*high|extra|max|ultra)\)$/i.exec(raw);
  if (labelMatch) {
    const baseLabel = labelMatch[1].trim().toLowerCase();
    const effort = normalizeLabelEffort(labelMatch[2]);
    const matched = models.find(
      (model) => model.label.toLowerCase() === baseLabel || model.slug.toLowerCase() === baseLabel
    );
    if (matched) {
      const hasEfforts = Array.isArray(matched.reasoningEfforts) && matched.reasoningEfforts.length > 0;
      return {
        modelSlug: matched.slug,
        effort: hasEfforts ? effort : null,
        customRaw: null,
        canonicalId: hasEfforts ? `${matched.slug.toLowerCase()}-${effort}` : matched.slug.toLowerCase(),
      };
    }
  }

  return {
    modelSlug: '__custom__',
    effort: null,
    customRaw: raw,
    canonicalId: lower,
  };
};

export const isOrchestratorSingleAgentSelection = (
  plannerRaw: string | null | undefined,
  executorRaw: string | null | undefined,
  models: AgentModel[]
): boolean => {
  const left = parseOrchestratorSelection(plannerRaw, models);
  const right = parseOrchestratorSelection(executorRaw, models);
  return Boolean(left.canonicalId && right.canonicalId && left.canonicalId === right.canonicalId);
};
