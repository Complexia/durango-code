export const codexFallbackModels: ReadonlyArray<{
  id: string;
  providerId: 'codex';
  providerLabel: 'Codex';
  label: string;
  slug: string;
}>;
export const gpt6CodexModelSlugs: ReadonlySet<string>;
export const gpt56CodexModelSlugs: ReadonlySet<string>;
export function codexFallbackDefault(slug: string): 'low' | 'medium';
export function codexFallbackEfforts(slug: string): string[];
