import type { AgentModel, AgentProvider } from '../agentCatalog';

/**
 * Whether a model is eligible for hidden utility one-shot completions
 * (thread titles, commit messages, approval explanations).
 *
 * Excludes models explicitly marked `supportsUtilityOneShot === false` by main,
 * plus Antigravity and OpenCode as a static safety floor before live discovery completes.
 */
export const isUtilityOneShotModel = (
  model: Pick<AgentModel, 'providerId' | 'supportsUtilityOneShot'> | null | undefined
): boolean => {
  if (!model) return false;
  if (model.supportsUtilityOneShot === false) return false;
  if (model.providerId === 'antigravity' || model.providerId === 'opencode') return false;
  return true;
};

/** Filters candidate models for the Settings → General → Text generation picker. */
export const filterUtilityOneShotModels = <T extends Pick<AgentModel, 'providerId' | 'supportsUtilityOneShot'>>(
  models: readonly T[]
): T[] => models.filter(isUtilityOneShotModel);

/** Filters providers to those that have at least one eligible utility one-shot model. */
export const filterUtilityOneShotProviders = <T extends Pick<AgentProvider, 'id'>>(
  providers: readonly T[],
  models: readonly Pick<AgentModel, 'providerId' | 'supportsUtilityOneShot'>[]
): T[] => {
  const allowedProviderIds = new Set(filterUtilityOneShotModels(models).map((model) => model.providerId));
  return providers.filter((provider) => allowedProviderIds.has(provider.id));
};
