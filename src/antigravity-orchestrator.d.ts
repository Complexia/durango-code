export type OrchestratorModelLike = {
  slug: string;
  label?: string;
  reasoningEfforts?: string[];
  defaultReasoningEffort?: string;
};

export type ResolvedOrchestratorModelRef = {
  raw: string;
  modelSlug: string;
  effort: string | null;
  matched: boolean;
  canonicalId: string;
};

export type OrchestratorExecutionMode = 'default' | 'single-agent' | 'two-phase' | 'unknown';

export function isOrchestratorCompositeSlug(value: string | null | undefined): boolean;
export function normalizeOrchestratorEffort(rawEffort: string | null | undefined): string | null;
export function defaultOrchestratorEffortForModel(
  model: OrchestratorModelLike | undefined
): string | null;
export function resolveOrchestratorModelRef(
  rawValue: string | null | undefined,
  models?: readonly OrchestratorModelLike[]
): ResolvedOrchestratorModelRef | null;
export function resolveOrchestratorExecutionMode(
  planner: string | null | undefined,
  executor: string | null | undefined,
  models?: readonly OrchestratorModelLike[]
): OrchestratorExecutionMode;
export function isOrchestratorSingleAgentFastPath(
  planner: string | null | undefined,
  executor: string | null | undefined,
  models?: readonly OrchestratorModelLike[]
): boolean;
