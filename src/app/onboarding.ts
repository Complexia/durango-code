import { claudeCodeCliModelId, type AgentModel, type AgentProviderId } from '../agentCatalog';
import type { DetectedProviderItem, ProviderDetectionState } from './appTypes';
import {
  isFxOnlyDurangoCredits,
  pickRecommendedDurangoValueModel,
} from './durangoCreditsOnRamp';

// A timeout or unreadable response is not a sign-out. A definitive result,
// removal, or a different executable must still replace the old account.
export const mergeProviderDetection = (
  current: ProviderDetectionState | null,
  next: ProviderDetectionState
): ProviderDetectionState => ({
  ...next,
  providers: next.providers.map((item) => {
    if (!item.installed || !item.enabled || item.auth.authenticated !== null || item.updateRequired) return item;
    const previous = current?.providers.find((row) => row.id === item.id && row.path === item.path);
    return previous?.auth.authenticated ? { ...item, auth: previous.auth } : item;
  }),
});

export const confirmProviderSignIn = (current: ProviderDetectionState | null, providerId: string) => {
  if (!current) return current;
  return {
    ...current,
    checkedAt: new Date().toISOString(),
    providers: current.providers.map((row): DetectedProviderItem =>
      row.id === providerId && row.installed && row.enabled
        ? { ...row, auth: { authenticated: true, status: 'authenticated', label: 'Authenticated' } }
        : row
    ),
  };
};

// Preference order when choosing a first-time default model across multiple
// active subscriptions on the user's machine.
export const DEFAULT_PROVIDER_PREFERENCE: readonly AgentProviderId[] = [
  'claude',
  'codex',
  'antigravity',
  'grok',
  'cursor',
  'kimi',
  'muse',
  'fx',
  'opencode',
];

const providerPreferenceRank = (providerId: string): number => {
  const rank = DEFAULT_PROVIDER_PREFERENCE.indexOf(providerId as AgentProviderId);
  return rank === -1 ? DEFAULT_PROVIDER_PREFERENCE.length : rank;
};

/**
 * Returns providers detected on this machine, ordered with authenticated
 * subscriptions first and then by provider preference order.
 */
export const getDetectedProviders = (
  providers: readonly DetectedProviderItem[] | null | undefined
): DetectedProviderItem[] => {
  if (!Array.isArray(providers)) return [];
  return providers
    .filter((provider) => provider.installed === true && provider.enabled !== false)
    .sort((left, right) => {
      const leftAuth = left.auth?.authenticated === true ? 0 : 1;
      const rightAuth = right.auth?.authenticated === true ? 0 : 1;
      if (leftAuth !== rightAuth) return leftAuth - rightAuth;
      return providerPreferenceRank(left.id) - providerPreferenceRank(right.id);
    });
};

const pickModelForProvider = (
  models: readonly AgentModel[],
  providerId: string
): AgentModel | undefined => {
  const candidates = models.filter(
    (model) => model.providerId === providerId && model.id !== claudeCodeCliModelId
  );
  return (
    candidates.find((model) => model.available !== false && model.favorite) ??
    candidates.find((model) => model.available !== false) ??
    candidates.find((model) => model.favorite) ??
    candidates[0]
  );
};

/**
 * Picks the initial default model for a first-time user from their active
 * subscriptions/providers instead of always falling back to Grok 4.7:
 *  1. First installed & authenticated provider (in preference order)
 *  2. First installed provider (in preference order)
 *  3. When provider detection has not returned yet, first provider with an
 *     explicitly available model in `models`
 */
export const pickDefaultModelForProviders = ({
  providers,
  models,
  enabledProviderIds,
}: {
  providers?: readonly DetectedProviderItem[] | null;
  models: readonly AgentModel[];
  enabledProviderIds?: ReadonlySet<string>;
}): string | null => {
  const isEnabled = (providerId: string) =>
    !enabledProviderIds || enabledProviderIds.has(providerId);

  if (Array.isArray(providers) && providers.length > 0) {
    const detected = getDetectedProviders(providers).filter((provider) => isEnabled(provider.id));
    for (const provider of detected) {
      if (provider.auth?.authenticated !== true) continue;
      const model =
        isFxOnlyDurangoCredits(provider)
          ? (pickRecommendedDurangoValueModel(models) ?? pickModelForProvider(models, provider.id))
          : pickModelForProvider(models, provider.id);
      if (model) return model.id;
    }
    for (const provider of detected) {
      const model = pickModelForProvider(models, provider.id);
      if (model) return model.id;
    }
    return null;
  }

  for (const providerId of DEFAULT_PROVIDER_PREFERENCE) {
    if (!isEnabled(providerId)) continue;
    const hasAvailable = models.some(
      (model) =>
        model.providerId === providerId &&
        model.id !== claudeCodeCliModelId &&
        model.available === true
    );
    if (!hasAvailable) continue;
    const model = pickModelForProvider(models, providerId);
    if (model) return model.id;
  }

  return null;
};

/**
 * Determines `onboardingCompleted` during store hydration:
 * - Brand new install (`persisted` is null/undefined): `false` so onboarding shows.
 * - Existing store with an explicit boolean: honors that value.
 * - Existing store from before onboarding shipped (field absent): `true` so
 *   returning users upgrading do not get shown the first-download modal.
 */
export const resolveOnboardingCompletedOnMerge = (persisted: unknown): boolean => {
  if (!persisted || typeof persisted !== 'object') return false;
  const value = (persisted as { onboardingCompleted?: unknown }).onboardingCompleted;
  if (typeof value === 'boolean') return value;
  return true;
};
