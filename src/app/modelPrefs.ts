import {
  providerFollowUpSupport,
  type AgentModel,
  type AgentProviderId,
  type ClaudeContextWindow,
} from '../agentCatalog';

export const MID_TURN_PICKER_HINT = 'Changes apply to the next turn or /btw';

export type ActiveRunTracking = {
  threadId: string;
  /** Resolved provider model id executing the run (e.g. 'claude:claude-opus-5-5'). */
  modelId?: string | null;
  /** Thread model id at dispatch. */
  dispatchModelId?: string | null;
  /** Access submitted to the driver for this run, independent of the saved picker. */
  accessMode?: string;
  /** Resume this run's Stop cleanup if the native terminal event arrives late. */
  onInterrupted?: () => Promise<void>;
  /** Captured steering capability at dispatch. */
  steerSupported?: boolean;
  /** True only for Codex /goal runs started by startGoalRunForThread. */
  isCodexGoal?: boolean;
};

/**
 * Model id of a thread's currently running turn, independent of any model the
 * user has already picked for the next turn. Keeps mid-turn steering, subagent
 * stop matching, and auth error attribution tied to the active run rather than
 * the next-turn selection.
 */
export const resolveActiveRunModelId = (options: {
  trackedRunModelId?: string | null;
  remoteActiveModelId?: string | null;
  runningMessageModelId?: string | null;
  remoteHostModelId?: string | null;
  remoteRunning?: boolean;
  threadModelId?: string | null;
}): string | undefined => {
  if (options.trackedRunModelId) return options.trackedRunModelId;
  if (options.remoteRunning) {
    if (options.remoteActiveModelId) return options.remoteActiveModelId;
    if (options.runningMessageModelId) return options.runningMessageModelId;
    if (options.remoteHostModelId) return options.remoteHostModelId;
  }
  return options.threadModelId ?? undefined;
};

/**
 * Whether an active turn can be steered mid-run. Retains tracked state during
 * Claude background-wait, and pins remote mirror steering to the active run's
 * model rather than mutable hostSettings.
 */
export const resolveActiveRunSteerSupport = (options: {
  trackedRun?: Pick<ActiveRunTracking, 'modelId' | 'dispatchModelId' | 'steerSupported'> | null;
  remoteActive?: Pick<ActiveRunTracking, 'modelId' | 'dispatchModelId' | 'steerSupported'> | null;
  runningMessageModelId?: string | null;
  remoteHostModelId?: string | null;
  remoteRunning?: boolean;
  threadModelId?: string | null;
  findModel: (modelId: string) => Pick<AgentModel, 'providerId'> | undefined;
}): boolean => {
  if (options.trackedRun && typeof options.trackedRun.steerSupported === 'boolean') {
    return options.trackedRun.steerSupported;
  }
  if (options.remoteRunning && options.remoteActive && typeof options.remoteActive.steerSupported === 'boolean') {
    return options.remoteActive.steerSupported;
  }
  const activeModelId = resolveActiveRunModelId({
    trackedRunModelId: options.trackedRun?.modelId,
    remoteActiveModelId: options.remoteActive?.modelId,
    runningMessageModelId: options.runningMessageModelId,
    remoteHostModelId: options.remoteHostModelId,
    remoteRunning: options.remoteRunning,
    threadModelId: options.threadModelId,
  });
  if (!activeModelId) return false;
  const model = options.findModel(activeModelId);
  return Boolean(model && providerFollowUpSupport[model.providerId as AgentProviderId]?.steer === true);
};

/**
 * Verify that `/btw` forks a session matching the thread's active turn
 * (or latest turn when idle) rather than an unrelated older session
 * left over before another provider's turn.
 */
export const validateBtwSessionContext = (options: {
  providerId?: 'claude' | 'antigravity' | 'codex';
  activeRunModelId?: string | null;
  hasActiveRun: boolean;
  latestRunModelId?: string | null;
  findModel: (modelId: string) => Pick<AgentModel, 'providerId'> | undefined;
}): { ok: true } | { ok: false; error: string } => {
  const providerId = options.providerId ?? 'claude';
  const providerLabel = providerId === 'antigravity' ? 'Antigravity' : providerId === 'codex' ? 'Codex' : 'Claude';
  const article = providerId === 'antigravity' ? 'an' : 'a';
  if (options.hasActiveRun && options.activeRunModelId) {
    const activeModel = options.findModel(options.activeRunModelId);
    if (activeModel && activeModel.providerId !== providerId) {
      return {
        ok: false,
        error: `/btw cannot fork ${article} ${providerLabel} session while another provider’s turn is running.`,
      };
    }
  }
  if (options.latestRunModelId) {
    const latestModel = options.findModel(options.latestRunModelId);
    if (latestModel && latestModel.providerId !== providerId) {
      return {
        ok: false,
        error: `Start ${article} ${providerLabel} turn first — the saved ${providerLabel} session predates this thread’s latest non-${providerLabel} turn.`,
      };
    }
  }
  return { ok: true };
};

/**
 * Returns the run id to stop for `/goal pause` or `/goal clear`, only when the
 * thread's active run actually owns the Codex goal (never an unrelated
 * foreground run on another provider or non-goal turn).
 */
export const activeCodexGoalRunId = (
  activeRunId: string | null | undefined,
  activeRunMeta: Pick<ActiveRunTracking, 'isCodexGoal'> | null | undefined
): string | null => (activeRunId && activeRunMeta?.isCodexGoal === true ? activeRunId : null);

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
