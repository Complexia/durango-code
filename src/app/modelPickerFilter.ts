import type { AgentModel, AgentProvider, AgentProviderId } from '../agentCatalog';

export type FilteredPickerModels = {
  models: AgentModel[];
  crossProvider: boolean;
};

/**
 * Filters models for the ModelPickerPopover.
 * - Empty query: shows only models for `activeProviderId` in their catalog order.
 * - Non-empty query: searches across ALL providers (multi-word AND match on
 *   label, providerLabel, slug, providerId, and id), ordering active-provider
 *   hits first, followed by other providers in rail order.
 */
export const filterAndOrderPickerModels = (
  models: readonly AgentModel[],
  providers: readonly Pick<AgentProvider, 'id'>[],
  activeProviderId: AgentProviderId,
  search: string
): FilteredPickerModels => {
  const query = search.trim().toLowerCase();
  if (!query) {
    return {
      models: models.filter((model) => model.providerId === activeProviderId),
      crossProvider: false,
    };
  }

  const tokens = query.split(/\s+/).filter(Boolean);
  const providerOrder = new Map<string, number>();
  providers.forEach((provider, index) => {
    providerOrder.set(provider.id, index);
  });

  const matched = models.filter((model) => {
    const provider = model.providerId === 'fx' ? 'Durango fx' : model.providerLabel;
    const haystack = `${model.label} ${provider} ${model.slug} ${model.providerId} ${model.id}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });

  matched.sort((a, b) => {
    const aActive = a.providerId === activeProviderId ? 0 : 1;
    const bActive = b.providerId === activeProviderId ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    const aOrder = providerOrder.get(a.providerId) ?? Number.MAX_SAFE_INTEGER;
    const bOrder = providerOrder.get(b.providerId) ?? Number.MAX_SAFE_INTEGER;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return 0;
  });

  return { models: matched, crossProvider: true };
};

/**
 * Resolves which visible model a ⌘1–⌘9 / Ctrl+1–9 shortcut should select.
 */
export const findModelForShortcutDigit = (
  visibleModels: readonly AgentModel[],
  digit: number,
  crossProvider: boolean
): AgentModel | null => {
  if (!Number.isInteger(digit) || digit < 1 || digit > 9) return null;
  if (!crossProvider) {
    const suffix = String(digit);
    const badged = visibleModels.find((model) => model.shortcut?.trim().endsWith(suffix));
    if (badged) return badged;
  }
  return visibleModels[digit - 1] ?? null;
};

/**
 * Steps `highlightedIndex` up or down, wrapping around and skipping disabled
 * entries when any enabled model exists.
 */
export const findNextEnabledIndex = <T,>(
  items: readonly T[],
  currentIndex: number,
  delta: 1 | -1,
  isDisabled: (item: T) => boolean
): number => {
  const count = items.length;
  if (count === 0) return -1;
  const start = currentIndex >= 0 && currentIndex < count ? currentIndex : delta === 1 ? -1 : 0;
  for (let step = 1; step <= count; step += 1) {
    const candidate = (start + delta * step + count * 2) % count;
    if (!isDisabled(items[candidate])) return candidate;
  }
  return currentIndex >= 0 && currentIndex < count ? currentIndex : 0;
};

/** Cycles to the previous or next provider tab on the rail. */
export const cycleProviderId = (
  providers: readonly Pick<AgentProvider, 'id'>[],
  activeProviderId: AgentProviderId,
  delta: 1 | -1
): AgentProviderId | null => {
  if (providers.length === 0) return null;
  const index = providers.findIndex((provider) => provider.id === activeProviderId);
  if (index === -1) return providers[0].id;
  const nextIndex = (index + delta + providers.length) % providers.length;
  return providers[nextIndex].id;
};
