import type { AgentModel } from '../agentCatalog';
import type {
  DetectedProviderItem,
  ProviderDetectionState,
  ProviderUpdateState,
} from './appTypes';

export const DEFAULT_DURANGO_ORIGIN = 'https://durango.sh';
export const DURANGO_CREDITS_URL = 'https://durango.sh/?settings=usage&section=buy-credits';

/**
 * URL to Durango's billing & credits top-up flow (`/?settings=usage&section=buy-credits`).
 */
export const durangoCreditsUrl = (webOrigin?: string | null): string => {
  try {
    return new URL(
      '/?settings=usage&section=buy-credits',
      webOrigin || DEFAULT_DURANGO_ORIGIN
    ).toString();
  } catch {
    return DURANGO_CREDITS_URL;
  }
};

/**
 * Picks the freshest available provider detection snapshot between onboarding's
 * fast `providers:detect` scan and the background `providers:checkUpdates` pass,
 * avoiding any extra shell checks. Returns `null` until at least one scan has
 * completed.
 */
export const resolveLatestDetectedProviders = (
  detectedProvidersState: ProviderDetectionState | null | undefined,
  providerUpdateState: ProviderUpdateState | null | undefined
): readonly DetectedProviderItem[] | null => {
  const detected =
    detectedProvidersState && Array.isArray(detectedProvidersState.providers)
      ? detectedProvidersState
      : null;
  const updated =
    providerUpdateState && Array.isArray(providerUpdateState.providers)
      ? providerUpdateState
      : null;

  if (!detected && !updated) return null;
  if (detected && !updated) return detected.providers;
  if (!detected && updated) return updated.providers;

  const detectedMs = Date.parse(detected!.checkedAt);
  const updatedMs = Date.parse(updated!.checkedAt);
  if (Number.isFinite(updatedMs) && (!Number.isFinite(detectedMs) || updatedMs >= detectedMs)) {
    return updated!.providers.length > 0 ? updated!.providers : detected!.providers;
  }
  return detected!.providers.length > 0 ? detected!.providers : updated!.providers;
};

/**
 * True when an `fx` provider entry is ready solely because Durango credits are
 * available (no separate ChatGPT, Grok, or Vercel AI Gateway connection).
 * Mirrors `getFxAuthStatus` in `src/main/provider-updates.js`, which formats
 * `detail` as `Ready — Durango credits · ChatGPT · …`.
 */
export const isFxOnlyDurangoCredits = (
  provider: Pick<DetectedProviderItem, 'id' | 'auth'> | null | undefined
): boolean => {
  if (!provider || provider.id !== 'fx') return false;
  if (provider.auth?.authenticated !== true) return false;
  const detail = provider.auth.detail?.trim() ?? '';
  if (!detail) return false;
  const body = detail.replace(/^Ready\s*[—–-]\s*/i, '').trim();
  const routes = body
    .split(/\s*·\s*/)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  return routes.length > 0 && routes.every((route) => route === 'durango credits');
};

/**
 * True when the user already has at least one local coding agent CLI /
 * subscription authenticated (Claude Code, Codex, Cursor, Antigravity/Gemini,
 * Grok, Kimi, Muse, OpenCode, or `fx` backed by ChatGPT, Grok, or Vercel AI
 * Gateway). When true, the Durango Credits on-ramp MUST stay hidden.
 */
export const hasAuthenticatedLocalCodingAgent = (
  providers: readonly DetectedProviderItem[] | null | undefined
): boolean => {
  if (!Array.isArray(providers) || providers.length === 0) return false;
  return providers.some((provider) => {
    if (provider.installed !== true || provider.enabled === false) return false;
    if (provider.auth?.authenticated !== true) return false;
    if (provider.id === 'fx' && isFxOnlyDurangoCredits(provider)) return false;
    return true;
  });
};

/**
 * True when any installed, enabled provider has an indeterminate or errored
 * auth probe (e.g. CLI timeout, missing status, or error). Used to fail closed
 * so the Durango Credits on-ramp never appears when a local subscription's
 * auth state could not be confirmed.
 */
export const hasIndeterminateProviderAuth = (
  providers: readonly DetectedProviderItem[] | null | undefined
): boolean => {
  if (!Array.isArray(providers) || providers.length === 0) return false;
  return providers.some((provider) => {
    if (provider.installed !== true || provider.enabled === false) return false;
    const auth = provider.auth;
    if (!auth) return true;
    if (auth.authenticated === null || auth.authenticated === undefined) return true;
    return auth.status === 'error' || auth.status === 'unknown';
  });
};

/**
 * Determines whether to show the Durango Credits on-ramp:
 * - Never shown when dismissed by the user.
 * - Never shown before provider detection completes (avoids flashing for users
 *   who already have a local coding agent authenticated).
 * - Never shown when any installed, enabled provider has an indeterminate or
 *   errored auth probe (fail closed).
 * - Never shown when any local coding agent subscription/CLI is authenticated.
 */
export const shouldShowDurangoCreditsOnRamp = ({
  providers,
  dismissed = false,
}: {
  providers: readonly DetectedProviderItem[] | null | undefined;
  dismissed?: boolean;
}): boolean => {
  if (dismissed) return false;
  if (!Array.isArray(providers) || providers.length === 0) return false;
  if (hasIndeterminateProviderAuth(providers)) return false;
  return !hasAuthenticatedLocalCodingAgent(providers);
};

// Heavy / expensive frontier models that would burn through a $5 credit top-up
// in very few prompts — never recommend these as starter value models (they
// always remain freely selectable in the model picker).
const FRONTIER_EXPENSIVE_PATTERN =
  /\b(?:opus|fable|sonnet|astra|sol|neon|hydrogen|wonder|ultra|o1|o3|grok-4(?:\.\d+)?|pro)\b/i;

// Higher-priced priority/speed/prime tiers that cost significantly more per
// token than standard value models.
const PREMIUM_SPEED_PATTERN =
  /(?:^|[^a-z0-9])(?:fast|ultrafast|highspeed|prime)(?:$|[^a-z0-9])/i;

type ValueModelFamily = {
  id: 'haiku' | 'luna' | 'deepseek' | 'glm' | 'flash' | 'kimi';
  displayName: string;
  matches: (slug: string, label: string) => boolean;
};

// Ordered value-model families that let a $5 Durango Credits top-up stretch
// across many coding tasks.
export const DURANGO_VALUE_MODEL_FAMILIES: readonly ValueModelFamily[] = [
  {
    id: 'haiku',
    displayName: 'Claude Haiku',
    matches: (slug, label) => /\bhaiku\b/i.test(slug) || /\bhaiku\b/i.test(label),
  },
  {
    id: 'luna',
    displayName: 'GPT-6 Luna',
    matches: (slug, label) => /\bluna\b/i.test(slug) || /\bluna\b/i.test(label),
  },
  {
    id: 'deepseek',
    displayName: 'DeepSeek',
    matches: (slug, label) => /\bdeepseek\b/i.test(slug) || /\bdeepseek\b/i.test(label),
  },
  {
    id: 'glm',
    displayName: 'GLM',
    matches: (slug, label) =>
      /(?:^|[/\-_\s])glm(?:[-0-9.\s]|$)/i.test(slug) ||
      /(?:^|[/\-_\s])glm(?:[-0-9.\s]|$)/i.test(label),
  },
  {
    id: 'flash',
    displayName: 'Gemini Flash',
    matches: (slug, label) =>
      (/gemini/i.test(slug) && /flash/i.test(slug)) ||
      (/gemini/i.test(label) && /flash/i.test(label)),
  },
  {
    id: 'kimi',
    displayName: 'Kimi',
    matches: (slug, label) => /\bkimi\b/i.test(slug) || /\bkimi\b/i.test(label),
  },
];

const findValueFamilyIndex = (
  model: Pick<AgentModel, 'providerId' | 'slug' | 'label'>
): number => {
  if (model.providerId !== 'fx') return -1;
  const slug = model.slug ?? '';
  // Adult-only routes require a deliberate pick and their own turn approval.
  if (slug.startsWith('venice/')) return -1;
  const label = model.label ?? '';
  if (
    FRONTIER_EXPENSIVE_PATTERN.test(slug) ||
    FRONTIER_EXPENSIVE_PATTERN.test(label) ||
    PREMIUM_SPEED_PATTERN.test(slug) ||
    PREMIUM_SPEED_PATTERN.test(label)
  ) {
    return -1;
  }
  return DURANGO_VALUE_MODEL_FAMILIES.findIndex((family) => family.matches(slug, label));
};

/**
 * True when an `fx` model belongs to a recommended value family (Haiku, Luna,
 * DeepSeek, GLM, Gemini Flash, Kimi) so a $5 credit top-up stretches across
 * many coding tasks.
 */
export const isDurangoValueModel = (
  model: Pick<AgentModel, 'providerId' | 'slug' | 'label'> | null | undefined
): boolean => {
  if (!model) return false;
  return findValueFamilyIndex(model) >= 0;
};

/**
 * Returns up to `limit` diverse recommended value models from the `fx` catalog
 * (at most one per family, ordered Haiku → Luna → DeepSeek → GLM → Flash → Kimi).
 * Prefers currently available models when `fx` is installed, and falls back to
 * catalog entries when `fx` has not been installed yet so the user can install
 * and select a starter model in one click.
 */
export const getRecommendedDurangoValueModels = (
  models: readonly AgentModel[],
  limit = 4
): AgentModel[] => {
  if (!Array.isArray(models) || models.length === 0 || limit <= 0) return [];
  const fxModels = models.filter((model) => model.providerId === 'fx');
  if (fxModels.length === 0) return [];

  const availableFx = fxModels.filter((model) => model.available !== false);
  const pool = availableFx.length > 0 ? availableFx : fxModels;

  const pickedByFamily = new Map<number, AgentModel>();
  for (const model of pool) {
    const familyIndex = findValueFamilyIndex(model);
    if (familyIndex < 0) continue;
    if (!pickedByFamily.has(familyIndex)) {
      pickedByFamily.set(familyIndex, model);
    }
  }

  return [...pickedByFamily.entries()]
    .sort(([a], [b]) => a - b)
    .slice(0, limit)
    .map(([, model]) => model);
};

/**
 * Picks the single best starter value model for a user running on Durango
 * Credits (e.g. Claude Haiku 5.5, then GPT-6 Luna, DeepSeek, GLM, …).
 */
export const pickRecommendedDurangoValueModel = (
  models: readonly AgentModel[]
): AgentModel | null => getRecommendedDurangoValueModels(models, 1)[0] ?? null;

/**
 * Checks whether the `fx` harness CLI is installed according to provider
 * detection or model availability.
 */
export const isFxInstalledInModels = (
  models: readonly AgentModel[],
  providers?: readonly DetectedProviderItem[] | null
): boolean => {
  const fxProvider = providers?.find((provider) => provider.id === 'fx');
  if (fxProvider) return fxProvider.installed === true;
  return models.some((model) => model.providerId === 'fx' && model.available !== false);
};
