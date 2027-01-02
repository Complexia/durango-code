// Used only until Claude Code supplies the account's catalog. Keep the same
// defaults in onboarding, the renderer and the main process.
export const claudeFallbackModels = [
  ['claude-fable-5-2', 'Fable 5.2'],
  ['claude-opus-5-6', 'Opus 5.6'],
  ['claude-sonnet-5-6', 'Sonnet 5.6'],
  ['claude-haiku-5-5', 'Haiku 5.5'],
  ['claude-fable-5', 'Fable 5'],
  ['claude-opus-5', 'Opus 5'],
  ['claude-fable-5-1', 'Fable 5.1'],
  ['claude-opus-5-5', 'Opus 5.5'],
  ['claude-sonnet-5-5', 'Sonnet 5.5'],
].map(([slug, name], index) => ({
  id: `claude:${slug}`, providerId: 'claude', providerLabel: 'Claude', label: `Claude ${name}`, slug,
  ...(index < 6 ? { shortcut: `⌘${index + 1}` } : {}),
}));

export const claudeOneMillionContextModels = new Set(claudeFallbackModels.map(({ slug }) => slug));
