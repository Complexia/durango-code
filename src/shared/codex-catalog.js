// Last resort when neither Codex nor a previous discovery is available.
// Keep the picker, local runs and remote controllers in the same priority
// order with the same effort defaults (Codex 0.180).
export const codexFallbackModels = [
  ['gpt-6.3-astra', 'GPT-6.3 Astra'],
  ['gpt-6.2-astra', 'GPT-6.2 Astra'],
  ['gpt-6.2-sol', 'GPT-6.2 Sol'],
  ['gpt-6.1-terra', 'GPT-6.1 Terra'],
  ['gpt-6.1-sol', 'GPT-6.1 Sol'],
  ['gpt-6-astra', 'GPT-6 Astra'],
  ['gpt-6-sol', 'GPT-6 Sol'],
  ['gpt-6-luna', 'GPT-6 Luna'],
  ['gpt-5.6-luna', 'GPT-5.6 Luna'],
].map(([slug, label]) => ({ id: `codex:${slug}`, providerId: 'codex', providerLabel: 'Codex', label, slug }));

export const gpt6CodexModelSlugs = new Set(
  codexFallbackModels.map(({ slug }) => slug).filter((slug) => slug.startsWith('gpt-6'))
);
// Keep effort support for older CLIs that still list Sol and Terra.
export const gpt56CodexModelSlugs = new Set(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']);
const lowDefault = new Set(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-5.6-sol']);
export const codexFallbackDefault = (slug) => lowDefault.has(slug) ? 'low' : 'medium';

export const codexFallbackEfforts = (slug) => {
  const efforts = ['low', 'medium', 'high', 'xhigh'];
  if (gpt6CodexModelSlugs.has(slug) || gpt56CodexModelSlugs.has(slug)) {
    efforts.push('max');
    if (!slug.endsWith('-luna')) efforts.push('ultra');
    if (slug === 'gpt-6.3-astra') efforts.push('persistent');
  }
  return efforts;
};
