// The API returns the picker order. Only use this shortlist before discovery
// or when neither a live response nor a cached catalog is available.
const offline = [
  ['openai/gpt-6.3-astra', 'GPT-6.3 Astra'],
  ['anthropic/claude-fable-5.2', 'Claude Fable 5.2'],
  ['anthropic/claude-opus-5.6', 'Claude Opus 5.6'],
  ['openai/gpt-6.2-sol', 'GPT-6.2 Sol'],
  ['x-ai/grok-4.7', 'Grok 4.7'],
  ['google/gemini-4-argon', 'Gemini 4 Argon'],
  ['meta/muse-wonder', 'Muse Wonder'],
  ['moonshotai/kimi-k3.1-pro', 'Kimi K3.1 Pro'],
  ['qwen/qwen4-max', 'Qwen 4 Max'],
  ['google/gemini-3.8-flash', 'Gemini 3.8 Flash'],
  ['deepseek/deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash 1214'],
  ['openai/gpt-6-luna', 'GPT-6 Luna'],
  ['anthropic/claude-sonnet-5.6', 'Claude Sonnet 5.6'],
  ['anthropic/claude-haiku-5.5', 'Claude Haiku 5.5'],
];

// These models use a separate, adult-confirmed billing route. Never infer
// eligibility for that route from the public catalog.
export const codingModels = [
  { id: 'venice/text/deepseek-v4-1-flash-1214-unrestricted', label: 'DeepSeek V4.1 Flash · Uncensored' },
  { id: 'venice/text/obliteratus-kimi-k3-1-pro', label: 'Kimi K3.1 Pro · Uncensored' },
];

export const fxRows = (catalog) => [...catalog, ...codingModels].map(({ id, label, favorite, description }, index) => ({
  id: 'fx:' + id,
  providerId: 'fx',
  providerLabel: 'fx',
  slug: id,
  label,
  ...(description ? { description } : {}),
  ...(index < 9 && index < catalog.length ? { shortcut: '⌘' + (index + 1) } : {}),
  favorite: Boolean(favorite),
}));

export const fxFallbackRows = fxRows(offline.map(([id, label], index) => ({ id, label, favorite: index < 5 })));
