// Shared Orchestrator Planner & Executor model resolver used by both main
// (`src/main/antigravity-settings.js`) and renderer (`src/app/antigravityOverrides.ts`).
// Keeps bare-family-slug normalization, label-to-slug resolution, and
// execution-mode classification identical across processes.

const EFFORT_SUFFIX_PATTERN = /^(.+)-(none|minimal|low|medium|high|xhigh|max|ultra)$/i;
const LABEL_EFFORT_PATTERN =
  /^(.+?)\s*\((none|minimal|low|medium|high|xhigh|extra\s*high|extra|max|ultra)\)$/i;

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

export const normalizeOrchestratorEffort = (rawEffort) => {
  const clean = String(rawEffort || '').trim().toLowerCase();
  if (!clean) return null;
  if (
    clean === 'extra' ||
    clean === 'extra high' ||
    clean === 'extra_high' ||
    clean === 'extra-high'
  ) {
    return 'xhigh';
  }
  return clean;
};

export const defaultOrchestratorEffortForModel = (model) => {
  const efforts = model?.reasoningEfforts;
  if (!Array.isArray(efforts) || efforts.length === 0) return null;
  if (
    typeof model?.defaultReasoningEffort === 'string' &&
    efforts.includes(model.defaultReasoningEffort)
  ) {
    return model.defaultReasoningEffort;
  }
  // Matches agy 1.5.15+: Orchestrator Planner/Executor defaults to `high` when available,
  // falling back to the model's highest offered tier otherwise.
  if (efforts.includes('high')) return 'high';
  return efforts[efforts.length - 1] ?? null;
};

/**
 * Resolves a saved `"orchestrator"` role string (either a wire model slug like
 * `"gemini-4-neon-high"`, a bare family slug like `"gemini-4-neon"`, or a
 * display label like `"Gemini 4 Neon (High)"`) into a canonical descriptor
 * `{ raw, modelSlug, effort, matched, canonicalId }`.
 */
export const resolveOrchestratorModelRef = (rawValue, models = []) => {
  const raw = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!raw) return null;

  const list = Array.isArray(models) ? models : [];
  const lower = raw.toLowerCase();

  // 1. Direct exact match against a model's slug or label (single-tier or bare family slug).
  for (const model of list) {
    if (!model || typeof model !== 'object') continue;
    const slug = typeof model.slug === 'string' ? model.slug.trim() : '';
    const label = typeof model.label === 'string' ? model.label.trim() : '';
    if (!slug) continue;
    if (slug.toLowerCase() === lower || (label && label.toLowerCase() === lower)) {
      const hasEfforts = Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length > 0;
      const effort = hasEfforts ? defaultOrchestratorEffortForModel(model) : null;
      return {
        raw,
        modelSlug: slug,
        effort,
        matched: true,
        canonicalId: effort ? `${slug.toLowerCase()}-${effort}` : slug.toLowerCase(),
      };
    }
  }

  // 2. Slug with trailing effort suffix: e.g. "gemini-4-neon-high".
  const slugEffortMatch = EFFORT_SUFFIX_PATTERN.exec(raw);
  if (slugEffortMatch) {
    const base = slugEffortMatch[1];
    const effort = slugEffortMatch[2].toLowerCase();
    const matched = list.find(
      (model) =>
        typeof model?.slug === 'string' && model.slug.trim().toLowerCase() === base.toLowerCase()
    );
    if (matched) {
      const modelSlug = matched.slug.trim();
      const hasEfforts =
        Array.isArray(matched.reasoningEfforts) && matched.reasoningEfforts.length > 0;
      return {
        raw,
        modelSlug,
        effort: hasEfforts ? effort : null,
        matched: true,
        canonicalId: `${modelSlug.toLowerCase()}-${effort}`,
      };
    }
    return {
      raw,
      modelSlug: base,
      effort,
      matched: false,
      canonicalId: `${base.toLowerCase()}-${effort}`,
    };
  }

  // 3. Display label with trailing "(Effort)": e.g. "Gemini 4 Neon (High)" or "Gemini 4 Neon (Extra High)".
  const labelEffortMatch = LABEL_EFFORT_PATTERN.exec(raw);
  if (labelEffortMatch) {
    const baseLabel = labelEffortMatch[1].trim();
    const effort = normalizeOrchestratorEffort(labelEffortMatch[2]);
    const matched = list.find(
      (model) =>
        (typeof model?.label === 'string' &&
          model.label.trim().toLowerCase() === baseLabel.toLowerCase()) ||
        (typeof model?.slug === 'string' &&
          model.slug.trim().toLowerCase() === baseLabel.toLowerCase())
    );
    if (matched && typeof matched.slug === 'string' && matched.slug.trim()) {
      const modelSlug = matched.slug.trim();
      const hasEfforts =
        Array.isArray(matched.reasoningEfforts) && matched.reasoningEfforts.length > 0;
      // Single-tier models whose slug already embeds the effort (e.g. gpt-oss-120b-medium).
      if (!hasEfforts && effort && modelSlug.toLowerCase().endsWith(`-${effort}`)) {
        return {
          raw,
          modelSlug,
          effort: null,
          matched: true,
          canonicalId: modelSlug.toLowerCase(),
        };
      }
      return {
        raw,
        modelSlug,
        effort: hasEfforts ? effort : null,
        matched: true,
        canonicalId:
          hasEfforts && effort ? `${modelSlug.toLowerCase()}-${effort}` : modelSlug.toLowerCase(),
      };
    }
    return {
      raw,
      modelSlug: baseLabel,
      effort,
      matched: false,
      canonicalId: `${baseLabel.toLowerCase()}|${effort ?? ''}`,
    };
  }

  return { raw, modelSlug: raw, effort: null, matched: false, canonicalId: lower };
};

/**
 * Classifies how Antigravity's Orchestrator runs for the given Planner and Executor:
 * - `'default'`: neither role is configured (Antigravity manages both).
 * - `'unknown'`: only one role is configured while the other is unset/Antigravity-managed,
 *   so Durango cannot know whether Antigravity's managed default matches the configured role.
 * - `'single-agent'`: both roles are configured and resolve to the exact same model + effort.
 * - `'two-phase'`: both roles are configured and resolve to different models or effort levels.
 */
export const resolveOrchestratorExecutionMode = (planner, executor, models = []) => {
  const left = resolveOrchestratorModelRef(planner, models);
  const right = resolveOrchestratorModelRef(executor, models);
  if (!left && !right) return 'default';
  if (!left || !right) return 'unknown';
  return left.canonicalId === right.canonicalId ? 'single-agent' : 'two-phase';
};

export const isOrchestratorSingleAgentFastPath = (planner, executor, models = []) =>
  resolveOrchestratorExecutionMode(planner, executor, models) === 'single-agent';
