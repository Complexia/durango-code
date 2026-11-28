import { type AgentModel, type ClaudeContextWindow } from '../agentCatalog';

export const MID_TURN_PICKER_HINT = 'Changes apply to the next turn or /btw';

/**
 * Model id of a thread's currently running turn, independent of any model the
 * user has already picked for the next turn. Keeps mid-turn steering and auth
 * error attribution tied to the active run rather than the next-turn selection.
 */
export const resolveActiveRunModelId = (options: {
  trackedRunModelId?: string | null;
  remoteHostModelId?: string | null;
  remoteRunning?: boolean;
  threadModelId?: string | null;
}): string | undefined => {
  if (options.trackedRunModelId) return options.trackedRunModelId;
  if (options.remoteRunning && options.remoteHostModelId) return options.remoteHostModelId;
  return options.threadModelId ?? undefined;
};

export const claudeOneMillionOnlyModelSlugs = new Set([
  'claude-fable-5-1',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-fable-5',
  'claude-opus-5',
]);

export const getEffectiveClaudeContextWindow = (
  model: AgentModel | undefined,
  selectedContextWindow: ClaudeContextWindow
): ClaudeContextWindow => {
  if (model?.providerId === 'claude' && claudeOneMillionOnlyModelSlugs.has(model.slug)) {
    return '1m';
  }
  return selectedContextWindow;
};
