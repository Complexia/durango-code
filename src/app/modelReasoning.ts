import {
  antigravityReasoningOptionsForModel,
  claudeReasoningOptionsForModel,
  codexReasoningOptionsForModel,
  getEffectiveAntigravityReasoningEffort,
  getEffectiveClaudeReasoningEffort,
  getEffectiveCodexReasoningEffort,
  getEffectiveGrokReasoningEffort,
  getEffectiveMuseReasoningEffort,
  getEffectiveOpenCodeReasoningEffort,
  grokReasoningOptionsForModel,
  museReasoningOptionsForModel,
  openCodeReasoningOptionsForModel,
  resolveAntigravityModelAndEffort,
  type AgentModel,
  type AntigravityReasoningEffort,
  type ClaudeReasoningEffort,
  type CodexReasoningEffort,
  type GrokReasoningEffort,
  type MuseReasoningEffort,
} from '../agentCatalog';
import type { Message, Thread } from '../store';
import { loadedMessages } from './threadHelpers';

// Default order for Orion's hidden text-generation turns (thread titles,
// commit messages, PR descriptions) when the user hasn't picked a model in
// Settings. There is deliberately no further fallback: with neither model
// usable, the user is asked to pick one (TextGenerationModelPrompt).
export const UTILITY_MODEL_PREFERENCE = ['codex:gpt-6-luna', 'claude:claude-haiku-5-5'];

export type ReasoningOption = { value: string; label: string };

export const reasoningOptionsForModel = (model: AgentModel | null | undefined): ReasoningOption[] => {
  const toOptions = (options: Array<{ value: string; label: string }>) =>
    options.map(({ value, label }) => ({ value, label }));
  if (!model) return [];
  if (model.providerId === 'codex') return toOptions(codexReasoningOptionsForModel(model));
  if (model.providerId === 'claude') return toOptions(claudeReasoningOptionsForModel(model));
  if (model.providerId === 'grok') return toOptions(grokReasoningOptionsForModel(model));
  if (model.providerId === 'muse') return toOptions(museReasoningOptionsForModel(model));
  if (model.providerId === 'antigravity') return toOptions(antigravityReasoningOptionsForModel(model));
  if (model.providerId === 'opencode') return toOptions(openCodeReasoningOptionsForModel(model));
  return [];
};

export const defaultReasoningEffortForModel = (model: AgentModel | null | undefined): string | null => {
  if (!model) return null;
  if (model.providerId === 'codex') return getEffectiveCodexReasoningEffort(model, undefined);
  if (model.providerId === 'claude') return getEffectiveClaudeReasoningEffort(model, undefined);
  if (model.providerId === 'grok') return getEffectiveGrokReasoningEffort(model, undefined);
  if (model.providerId === 'muse') return getEffectiveMuseReasoningEffort(model, undefined);
  if (model.providerId === 'antigravity') return getEffectiveAntigravityReasoningEffort(model, undefined) ?? null;
  if (model.providerId === 'opencode') return getEffectiveOpenCodeReasoningEffort(model, undefined);
  return null;
};

export type ThreadReasoningPatch = Partial<
  Pick<
    Thread,
    | 'codexReasoningEffort'
    | 'claudeReasoningEffort'
    | 'grokReasoningEffort'
    | 'museReasoningEffort'
    | 'antigravityReasoningEffort'
    | 'openCodeReasoningEffort'
  >
>;

export const threadReasoningPatchForModel = (
  model: AgentModel | null | undefined,
  effort: string | null
): ThreadReasoningPatch => {
  if (!model || !effort) return {};
  if (model.providerId === 'codex') return { codexReasoningEffort: effort as CodexReasoningEffort };
  if (model.providerId === 'claude') return { claudeReasoningEffort: effort as ClaudeReasoningEffort };
  if (model.providerId === 'grok') return { grokReasoningEffort: effort as GrokReasoningEffort };
  if (model.providerId === 'muse') return { museReasoningEffort: effort as MuseReasoningEffort };
  if (model.providerId === 'antigravity') {
    return { antigravityReasoningEffort: effort as AntigravityReasoningEffort };
  }
  if (model.providerId === 'opencode') return { openCodeReasoningEffort: effort };
  return {};
};

export const legacyAntigravityEffortForThread = (
  thread: Pick<Thread, 'modelId' | 'antigravityReasoningEffort'> | null | undefined,
  model: AgentModel | undefined
): AntigravityReasoningEffort | undefined => {
  if (thread?.antigravityReasoningEffort) return thread.antigravityReasoningEffort;
  if (!thread || !model || model.providerId !== 'antigravity' || thread.modelId === model.id) return undefined;
  const resolved = resolveAntigravityModelAndEffort([model], thread.modelId);
  return resolved && resolved.model.id === model.id ? resolved.effort : undefined;
};

export const dispatchedModelIdForProvider = (
  thread: Thread,
  providerId: string,
  preferredMessageId?: string
) => {
  const messages = loadedMessages(thread.id) ?? [];
  const matchesProvider = (message: Message) =>
    message.kind === 'agent-run' && message.modelId?.split(':', 1)[0] === providerId;
  const preferred = preferredMessageId
    ? messages.find((message) => message.id === preferredMessageId)
    : undefined;
  if (preferred && matchesProvider(preferred)) return preferred.modelId;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (matchesProvider(messages[index])) return messages[index].modelId;
  }
  return undefined;
};

export const qualifyProviderModelId = (providerId: string, modelId?: string) => {
  if (!modelId) return undefined;
  return modelId.includes(':') ? modelId : `${providerId}:${modelId}`;
};
