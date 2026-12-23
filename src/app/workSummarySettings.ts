// Who writes the summaries Durango Chat reads of synced threads: Durango (the
// default), or a model on this computer, on the user's own plan.
//
// Dependency-free: shared by the renderer store and main's startup seeding.

export type WorkSummarySettings = {
  /** Write summaries on this computer. Only applies while work sharing is on. */
  onDevice: boolean;
  /** AgentModel id that writes them. Set when the switch is turned on. */
  modelId: string | null;
  /** Reasoning effort for providers that take one. `null` is the cheapest tier. */
  reasoningEffort: string | null;
};

export const defaultWorkSummarySettings: WorkSummarySettings = {
  onDevice: false,
  modelId: null,
  reasoningEffort: null,
};

/** The model main should write summaries with, or null to leave them to Durango. */
export const localSummaryModel = (settings: Partial<WorkSummarySettings> | null | undefined) =>
  settings?.onDevice === true && settings.modelId
    ? { modelId: settings.modelId, reasoningEffort: settings.reasoningEffort ?? null }
    : null;
