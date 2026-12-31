import { codexFallbackDefault, codexFallbackEfforts, codexFallbackModels, gpt56CodexModelSlugs } from './shared/codex-catalog.js';
import {
  AntigravityBrandIcon,
  ClaudeBrandIcon,
  CodexBrandIcon,
  CursorBrandIcon,
  FxBrandIcon,
  GrokBrandIcon,
  KimiBrandIcon,
  MuseBrandIcon,
  OpenCodeBrandIcon,
  type ProviderIconComponent,
} from './providerIcons';

export type AgentProviderId =
  | 'grok'
  | 'codex'
  | 'claude'
  | 'cursor'
  | 'kimi'
  | 'antigravity'
  | 'fx'
  | 'muse'
  | 'opencode';

export type AgentModel = {
  id: string;
  providerId: AgentProviderId;
  providerLabel: string;
  label: string;
  slug: string;
  description?: string;
  shortcut?: string;
  favorite?: boolean;
  reasoningVariants?: string[];
  // Effort tiers (low → high) and default from the provider's live catalog;
  // absent on static fallback rows.
  reasoningEfforts?: string[];
  defaultReasoningEffort?: string;
  inputModalities?: Array<'text' | 'image' | 'audio'>;
  codexServiceTiers?: Array<{ id: string; name: string; description: string }>;
  grokFastSupported?: boolean;
  supportsImageDetailOriginal?: boolean;
  supportsExperimentalContext?: boolean;
  contextWindow?: number;
  available?: boolean;
  unavailableReason?: string;
  /** False for harnesses excluded from hidden utility one-shot completions (e.g. Antigravity, OpenCode). */
  supportsUtilityOneShot?: boolean;
};

export type AgentProvider = {
  id: AgentProviderId;
  label: string;
  icon: ProviderIconComponent;
};

export type CodexReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
export type CodexServiceTier = 'default' | 'priority';
export type ClaudeReasoningEffort =
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultracode'
  | 'ultrathink';
export type ClaudeContextWindow = '200k' | '1m';
export type GrokReasoningEffort =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra';
export type GrokServiceTier = 'default' | 'fast';
export type MuseReasoningEffort =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra';
export type AntigravityReasoningEffort =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra';

type ReasoningEffortOption = {
  value: string;
  label: string;
  default?: boolean;
  description?: string;
};

// Canonical low → high order of every tier any harness advertises; mirrors
// reasoningEffortTiers in src/main/models.js.
const reasoningEffortTiers = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const reasoningEffortLabels: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra',
};

const effortRank = (effort: string) => {
  const rank = reasoningEffortTiers.indexOf(effort);
  return rank === -1 ? reasoningEffortTiers.length : rank;
};

// A model's effort menu: the given tiers (live catalog or static fallback)
// in low → high order, labelled from the provider's option table, with the
// default mark on `defaultEffort` (else the table's default, if offered).
const effortMenu = <T extends ReasoningEffortOption>(
  table: readonly T[],
  efforts: readonly string[],
  defaultEffort?: string
): T[] => {
  const tiers = [...new Set(efforts)].sort((a, b) => effortRank(a) - effortRank(b));
  const menuDefault =
    defaultEffort && tiers.includes(defaultEffort)
      ? defaultEffort
      : table.find((option) => option.default && tiers.includes(option.value))?.value;
  return tiers.map((value) => {
    const { default: _default, ...option } =
      table.find((candidate) => candidate.value === value) ??
      ({ value, label: reasoningEffortLabels[value] ?? value } as T);
    return (value === menuDefault ? { ...option, default: true } : option) as T;
  });
};

// Keep an effort the menu offers; otherwise step down to the nearest offered
// tier (Ultra → Max → Extra High), else the menu's default. Mirrors
// clampReasoningEffort in src/main/models.js.
const clampEffort = <T extends string>(
  options: readonly ReasoningEffortOption[],
  effort: string | undefined,
  fallback: T
): T => {
  const offered = (value: string) => options.some((option) => option.value === value);
  const menuDefault = (options.find((option) => option.default)?.value ?? fallback) as T;
  if (!effort) return menuDefault;
  if (offered(effort)) return effort as T;
  for (let rank = reasoningEffortTiers.indexOf(effort) - 1; rank >= 0; rank -= 1) {
    if (offered(reasoningEffortTiers[rank])) return reasoningEffortTiers[rank] as T;
  }
  return menuDefault;
};

const liveEfforts = (model: AgentModel | undefined) =>
  model?.reasoningEfforts && model.reasoningEfforts.length > 0 ? model.reasoningEfforts : null;

export type CodexReasoningOption = {
  value: CodexReasoningEffort;
  label: string;
  default?: boolean;
  description?: string;
};

export const codexReasoningOptions: CodexReasoningOption[] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium', default: true },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra High' },
];

// The GPT-5.6 family renames Low to Light.
const gpt56CodexReasoningOptions: CodexReasoningOption[] = [
  { value: 'low', label: 'Light' },
  { value: 'medium', label: 'Medium', default: true },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra High' },
  { value: 'max', label: 'Max' },
  { value: 'ultra', label: 'Ultra', description: 'Consumes usage limits faster' },
];

const gpt6CodexReasoningOptions: CodexReasoningOption[] = [
  ...codexReasoningOptions,
  { value: 'max', label: 'Max' },
  { value: 'ultra', label: 'Ultra', description: 'Maximum reasoning with automatic task delegation' },
  { value: 'persistent', label: '∞ Persistent', description: 'Keeps working across follow-ups and may use substantially more tokens' },
];

export { gpt6CodexModelSlugs } from './shared/codex-catalog.js';

export const codexReasoningOptionsForModel = (
  model: AgentModel | undefined
): CodexReasoningOption[] => {
  const slug = model?.slug ?? '';
  const isGpt56 = gpt56CodexModelSlugs.has(slug);
  const table = isGpt56 ? gpt56CodexReasoningOptions : gpt6CodexReasoningOptions;
  return effortMenu(
    table,
    liveEfforts(model) ?? codexFallbackEfforts(slug),
    model?.defaultReasoningEffort ?? codexFallbackDefault(slug)
  );
};

// Clamp a stored effort to what the model actually offers (e.g. a thread that
// picked Ultra on Sol and then switched to Luna steps down to Max).
export const getEffectiveCodexReasoningEffort = (
  model: AgentModel | undefined,
  effort: CodexReasoningEffort | undefined
): CodexReasoningEffort =>
  clampEffort(codexReasoningOptionsForModel(model), effort, defaultCodexReasoningEffort);

export const codexServiceTierOptions: Array<{
  value: CodexServiceTier;
  label: string;
  description?: string;
  default?: boolean;
}> = [
  { value: 'default', label: 'Standard', default: true },
  { value: 'priority', label: 'Fast' },
];

export const codexServiceTiersForModel = (model?: AgentModel): typeof codexServiceTierOptions => {
  if (!Array.isArray(model?.codexServiceTiers)) return codexServiceTierOptions;
  const fast = model.codexServiceTiers.find((tier) => tier?.id === 'priority');
  return fast
    ? [codexServiceTierOptions[0], { value: 'priority', label: fast.name || 'Fast', description: fast.description }]
    : [codexServiceTierOptions[0]];
};

export const defaultCodexReasoningEffort: CodexReasoningEffort = 'medium';
export const defaultCodexServiceTier: CodexServiceTier = 'default';
export const defaultClaudeReasoningEffort: ClaudeReasoningEffort = 'high';
export const defaultClaudeContextWindow: ClaudeContextWindow = '200k';

export const claudeReasoningOptions: Array<{
  value: ClaudeReasoningEffort;
  label: string;
}> = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra High' },
  { value: 'max', label: 'Max' },
  { value: 'ultracode', label: 'Ultracode' },
  { value: 'ultrathink', label: 'Ultrathink' },
];

// Ultracode and Ultrathink are Durango Code modes that run the CLI at Extra
// High and High (see claudeEffortForCli), so they need those tiers.
const claudeCliEffortForOption: Partial<Record<ClaudeReasoningEffort, string>> = {
  ultracode: 'xhigh',
  ultrathink: 'high',
};

// Claude Code's catalog lists each model's effort tiers; without it every
// option is offered. Durango Code keeps High as its default effort.
export const claudeReasoningOptionsForModel = (model: AgentModel | undefined) => {
  const efforts = liveEfforts(model);
  if (!efforts) return claudeReasoningOptions;
  return claudeReasoningOptions.filter((option) =>
    efforts.includes(claudeCliEffortForOption[option.value] ?? option.value)
  );
};

export const getEffectiveClaudeReasoningEffort = (
  model: AgentModel | undefined,
  effort: ClaudeReasoningEffort | undefined
): ClaudeReasoningEffort => {
  const options = claudeReasoningOptionsForModel(model);
  const fallback = options.some((option) => option.value === defaultClaudeReasoningEffort)
    ? defaultClaudeReasoningEffort
    : ((options.find((option) => option.value === model?.defaultReasoningEffort) ?? options[0])?.value ??
      defaultClaudeReasoningEffort);
  return clampEffort(options, effort, fallback);
};

export const claudeContextWindowOptions: Array<{
  value: ClaudeContextWindow;
  label: string;
}> = [
  { value: '200k', label: '200k' },
  { value: '1m', label: '1M' },
];

// Grok exposes reasoning effort over ACP; labels/descriptions mirror the
// tiers the agent itself advertises in session/new model metadata. Without
// the CLI's model cache, Extra High is assumed only for Grok 4.6 and newer.
export const defaultGrokReasoningEffort: GrokReasoningEffort = 'high';

export const grokExtraHighReasoningSlugs: ReadonlySet<string> = new Set([
  'grok-4.7',
  'grok-4.7-build-fast',
  'grok-4.6',
]);

export type GrokReasoningOption = {
  value: GrokReasoningEffort;
  label: string;
  default?: boolean;
  description?: string;
};

export const grokReasoningOptions: GrokReasoningOption[] = [
  { value: 'low', label: 'Low', description: 'Quick, fast implementations' },
  { value: 'medium', label: 'Medium', description: 'Balanced effort with standard implementation and testing' },
  { value: 'high', label: 'High', default: true, description: 'Higher implementation quality with extensive reasoning' },
  { value: 'xhigh', label: 'Extra High', description: 'Highest effort and reasoning level' },
];

const grokAllReasoningOptions: GrokReasoningOption[] = [
  { value: 'none', label: 'None' },
  { value: 'minimal', label: 'Minimal' },
  ...grokReasoningOptions,
  { value: 'max', label: 'Max' },
  { value: 'ultra', label: 'Ultra' },
];

export const grokReasoningOptionsForModel = (
  model: AgentModel | undefined
): GrokReasoningOption[] =>
  effortMenu(
    grokAllReasoningOptions,
    liveEfforts(model) ??
      grokReasoningOptions
        .map((option) => option.value)
        .filter((value) => value !== 'xhigh' || Boolean(model?.slug && grokExtraHighReasoningSlugs.has(model.slug))),
    model?.defaultReasoningEffort
  );

export const getEffectiveGrokReasoningEffort = (
  model: AgentModel | undefined,
  effort: GrokReasoningEffort | undefined
): GrokReasoningEffort => {
  const options = grokReasoningOptionsForModel(model);
  const fallback =
    model?.defaultReasoningEffort &&
    options.some((option) => option.value === model.defaultReasoningEffort)
      ? (model.defaultReasoningEffort as GrokReasoningEffort)
      : defaultGrokReasoningEffort;
  return clampEffort(options, effort, fallback);
};

export const defaultGrokServiceTier: GrokServiceTier = 'default';

export const grokServiceTierOptions: Array<{
  value: GrokServiceTier;
  label: string;
  description?: string;
  default?: boolean;
}> = [
  { value: 'default', label: 'Standard', default: true },
  { value: 'fast', label: 'Fast', description: 'Significantly faster, consumes more usage' },
];

export const grokServiceTiersForModel = (model?: AgentModel): typeof grokServiceTierOptions =>
  model?.grokFastSupported ? grokServiceTierOptions : [grokServiceTierOptions[0]];

export const getEffectiveGrokServiceTier = (
  model: AgentModel | undefined,
  tier: GrokServiceTier | undefined
): GrokServiceTier =>
  tier === 'fast' && model?.grokFastSupported ? 'fast' : defaultGrokServiceTier;

// Muse Code's reasoning-effort tiers, the wire values `muse exec
// --reasoning-effort` accepts. The CLI defaults to high; its model catalog
// narrows the tiers per model (e.g. Spark 1.2 has no Max).
export const defaultMuseReasoningEffort: MuseReasoningEffort = 'high';

export const museReasoningOptions: Array<{
  value: MuseReasoningEffort;
  label: string;
  default?: boolean;
}> = [
  { value: 'none', label: 'None' },
  { value: 'minimal', label: 'Minimal' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High', default: true },
  { value: 'xhigh', label: 'Extra High' },
  { value: 'max', label: 'Max' },
  { value: 'ultra', label: 'Ultra' },
];

export const museReasoningOptionsForModel = (model: AgentModel | undefined) =>
  effortMenu(
    museReasoningOptions,
    liveEfforts(model) ?? museReasoningOptions.map((option) => option.value),
    model?.defaultReasoningEffort
  );

export const getEffectiveMuseReasoningEffort = (
  model: AgentModel | undefined,
  effort: MuseReasoningEffort | undefined
): MuseReasoningEffort => clampEffort(museReasoningOptionsForModel(model), effort, defaultMuseReasoningEffort);

// Antigravity (`agy models`) publishes flat `<model>-<effort>` variants that
// models.js groups into one model row with `reasoningEfforts`. Models without
// grouped effort variants (e.g. Orchestrator, single-tier models) return no
// options so the composer omits the reasoning selector for them.
export const defaultAntigravityReasoningEffort: AntigravityReasoningEffort = 'high';

export const antigravityReasoningOptions: Array<{
  value: AntigravityReasoningEffort;
  label: string;
  default?: boolean;
}> = [
  { value: 'none', label: 'None' },
  { value: 'minimal', label: 'Minimal' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High', default: true },
  { value: 'xhigh', label: 'Extra High' },
  { value: 'max', label: 'Max' },
  { value: 'ultra', label: 'Ultra' },
];

export const antigravityReasoningOptionsForModel = (model: AgentModel | undefined) => {
  const efforts = liveEfforts(model);
  if (!efforts) return [];
  return effortMenu(antigravityReasoningOptions, efforts, model?.defaultReasoningEffort);
};

export const getEffectiveAntigravityReasoningEffort = (
  model: AgentModel | undefined,
  effort: AntigravityReasoningEffort | undefined
): AntigravityReasoningEffort | undefined => {
  const options = antigravityReasoningOptionsForModel(model);
  if (options.length === 0) return undefined;
  return clampEffort(options, effort, defaultAntigravityReasoningEffort);
};

export const splitLegacyAntigravityModelId = (
  id: string | null | undefined
): { baseId: string; effort: AntigravityReasoningEffort } | null => {
  if (!id || !id.startsWith('antigravity:')) return null;
  const slug = id.slice('antigravity:'.length);
  const match = /^(.+)-(none|minimal|low|medium|high|xhigh|max|ultra)$/i.exec(slug);
  if (!match) return null;
  return {
    baseId: `antigravity:${match[1]}`,
    effort: match[2].toLowerCase() as AntigravityReasoningEffort,
  };
};

export type OpenCodeReasoningOption = {
  value: string;
  label: string;
  default?: boolean;
};

export const openCodeReasoningOptionsForModel = (
  model: AgentModel | undefined
): OpenCodeReasoningOption[] => [
  { value: 'default', label: 'Default', default: true },
  ...(model?.reasoningVariants ?? []).map((variant) => ({ value: variant, label: variant })),
];

export const getEffectiveOpenCodeReasoningEffort = (
  model: AgentModel | undefined,
  effort: string | undefined
): string => {
  const options = openCodeReasoningOptionsForModel(model);
  return effort && options.some((option) => option.value === effort) ? effort : 'default';
};

export type ProviderOptionDef = {
  key:
    | 'allowedTools'
    | 'networkAccess'
    | 'webSearch'
    | 'codexContextManagementMode'
    | 'codexMemoryMode'
    | 'codexChronicleMode'
    | 'codexMemoryExternalContextMode'
    | 'codexPersonality'
    | 'codexDeveloperInstructions'
    | 'codexAskForApproval'
    | 'codexStepSwitching'
    | 'codexPromptSuggestions'
    | 'promptSuggestions'
    | 'experimentalMemory'
    | 'chrome'
    | 'browserControl'
    | 'extraArgs';
  label: string;
  description: string;
  type: 'boolean' | 'string' | 'select' | 'textarea';
  defaultChecked?: boolean;
  placeholder?: string;
  options?: Array<{ value: string; label: string }>;
};

const extraArgsOption = (command: string): ProviderOptionDef => ({
  key: 'extraArgs',
  label: 'Extra CLI flags',
  description: `Appended to every ${command} invocation. Quotes are respected.`,
  type: 'string',
  placeholder: '--flag value',
});

const promptSuggestionsOption: ProviderOptionDef = {
  key: 'promptSuggestions',
  label: 'Suggest follow-ups',
  description: 'Let the thread’s model suggest your next prompt in the message box. Press Tab to use it or Esc to dismiss.',
  type: 'boolean',
  defaultChecked: true,
};

// Harness capabilities surfaced per provider. Everything here maps directly
// onto a CLI flag or config override in main.js's commandForModel.
export const providerOptionDefs: Record<AgentProviderId, ProviderOptionDef[]> = {
  claude: [
    {
      key: 'allowedTools',
      label: 'Auto-allowed tools',
      description:
        'Tools approved without prompting in Read only / Workspace write modes (headless runs cannot ask). E.g. Bash, WebFetch, WebSearch. Browser tools remain disabled in Read only. Full Access already allows everything.',
      type: 'string',
      placeholder: 'Bash, WebFetch, WebSearch',
    },
    extraArgsOption('claude'),
  ],
  codex: [
    {
      key: 'codexContextManagementMode',
      label: 'Long-session context',
      description:
        'Keep notes and search earlier context windows within a chat. Experimental; requires a recent Codex CLI and eligible ChatGPT sign-in. Automatic enables it for GPT-6 Astra when supported. This is separate from cross-chat memories.',
      type: 'select',
      options: [
        { value: 'inherit', label: 'Automatic (GPT-6 Astra)' },
        { value: 'enabled', label: 'Enabled in Durango Code' },
        { value: 'disabled', label: 'Disabled in Durango Code' },
        { value: 'codex', label: 'Use Codex configuration' },
      ],
    },
    {
      key: 'codexAskForApproval',
      label: 'Interactive approvals',
      description: 'In workspace-write mode, let Codex request one-time approval for commands and edits outside its sandbox.',
      type: 'boolean',
    },
    {
      key: 'codexStepSwitching',
      label: 'Change settings during a turn',
      description: 'Experimental. Show an action to apply model, reasoning and speed changes to the next step of a running Codex turn. Requires a compatible model and CLI.',
      type: 'boolean',
    },
    {
      ...promptSuggestionsOption,
      key: 'codexPromptSuggestions',
      description: 'Ask the thread’s Codex model to suggest your next prompt. Uses extra model tokens. Press Tab to use it or Esc to dismiss.',
    },
    {
      key: 'codexDeveloperInstructions',
      label: 'Custom instructions',
      description:
        'Additional instructions and context for Codex chats launched from Durango Code. Leave blank to use only your normal Codex configuration and AGENTS.md guidance.',
      type: 'textarea',
      placeholder: 'Add your custom instructions…',
    },
    {
      key: 'codexMemoryMode',
      label: 'Local memories',
      description:
        'Use locally stored Codex context across Durango Code chats and allow eligible Durango Code chats to contribute to future memories. Inherit follows $CODEX_HOME/config.toml.',
      type: 'select',
      options: [
        { value: 'inherit', label: 'Inherit Codex setting' },
        { value: 'enabled', label: 'Enabled in Durango Code' },
        { value: 'disabled', label: 'Disabled in Durango Code' },
      ],
    },
    {
      key: 'codexChronicleMode',
      label: 'Chronicle memories',
      description:
        'Let Codex use Chronicle screen-context memories in Durango Code when the ChatGPT desktop recorder is running. Chronicle is a macOS ChatGPT Pro research preview; Durango Code does not start or capture the recorder itself.',
      type: 'select',
      options: [
        { value: 'inherit', label: 'Inherit Codex setting' },
        { value: 'enabled', label: 'Enabled in Durango Code' },
        { value: 'disabled', label: 'Disabled in Durango Code' },
      ],
    },
    {
      key: 'codexMemoryExternalContextMode',
      label: 'Tool-assisted chat memories',
      description:
        'Choose whether chats that used MCP tools, web search, or tool search may generate local memories. Inherit keeps the host Codex privacy setting.',
      type: 'select',
      options: [
        { value: 'inherit', label: 'Inherit Codex setting' },
        { value: 'enabled', label: 'Allow generation' },
        { value: 'disabled', label: 'Exclude these chats' },
      ],
    },
    {
      key: 'codexPersonality',
      label: 'Personality',
      description:
        'Default communication style for Codex models that support personality. Inherit uses your normal Codex setting.',
      type: 'select',
      options: [
        { value: 'inherit', label: 'Inherit Codex setting' },
        { value: 'none', label: 'None' },
        { value: 'friendly', label: 'Friendly' },
        { value: 'pragmatic', label: 'Pragmatic' },
      ],
    },
    {
      key: 'networkAccess',
      label: 'Network access in sandbox',
      description:
        'Allow network inside the workspace-write sandbox (web fetches, npm install). Full Access is never sandboxed.',
      type: 'boolean',
    },
    {
      key: 'webSearch',
      label: 'Web search',
      description: 'Enable the Codex web search tool for all runs.',
      type: 'boolean',
    },
    extraArgsOption('codex'),
  ],
  // Grok turns run over `grok agent stdio` (ACP), which accepts far fewer
  // flags than the TUI — e.g. --experimental-memory is rejected there, so the
  // old cross-session memory toggle is gone.
  grok: [
    promptSuggestionsOption,
    {
      key: 'extraArgs',
      label: 'Extra CLI flags',
      description:
        'Appended to every `grok agent` invocation. Flags must be valid for `grok agent` (not the interactive TUI). Quotes are respected.',
      type: 'string',
      placeholder: '--reasoning-effort high',
    },
  ],
  cursor: [promptSuggestionsOption, extraArgsOption('cursor-agent')],
  // Kimi turns run over `kimi acp` (ACP over stdio), which takes no
  // model/permission flags — those travel in the JSON-RPC dialog. Extra flags
  // are inserted before the `acp` subcommand (e.g. --skills-dir, --add-dir).
  kimi: [
    promptSuggestionsOption,
    {
      key: 'extraArgs',
      label: 'Extra CLI flags',
      description:
        'Inserted before the `acp` subcommand on every kimi invocation (e.g. --skills-dir, --add-dir). Quotes are respected.',
      type: 'string',
      placeholder: '--add-dir /path',
    },
  ],
  // Antigravity turns run over `agy acp`; model and permissions travel in
  // the JSON-RPC dialog. Extra flags follow the subcommand (e.g. --add-dir).
  antigravity: [
    promptSuggestionsOption,
    {
      key: 'extraArgs',
      label: 'Extra CLI flags',
      description:
        'Appended after `agy acp` on every Antigravity invocation (e.g. --add-dir /path, --sandbox). Quotes are respected.',
      type: 'string',
      placeholder: '--add-dir /path',
    },
  ],
  // fx turns run over `fx acp`; global flags (--add-dir, --context-limit)
  // must precede the subcommand. Routing (subscriptions, Durango credits,
  // Vercel AI Gateway) has its own panel in Settings → Providers → fx.
  fx: [
    promptSuggestionsOption,
    {
      key: 'extraArgs',
      label: 'Extra CLI flags',
      description:
        'Inserted before the `acp` subcommand on every fx invocation (e.g. --add-dir, --context-limit). Quotes are respected.',
      type: 'string',
      placeholder: '--add-dir /path',
    },
  ],
  // Muse turns run over `muse exec` (headless JSONL); flags land between
  // `exec` and the prompt argument.
  muse: [
    promptSuggestionsOption,
    {
      key: 'extraArgs',
      label: 'Extra CLI flags',
      description:
        'Appended to every `muse exec` invocation, before the prompt. Quotes are respected.',
      type: 'string',
      placeholder: '--sandbox-network enabled',
    },
  ],
  opencode: [promptSuggestionsOption, extraArgsOption('opencode')],
};

// What each harness supports for messages sent while a run is in flight.
// queue: hold the message and send it as the next turn (session resume);
// dispatches automatically the moment the current turn ends.
// steer: deliver the message INTO the running turn without interrupting it —
// the same behavior as typing while Claude Code works. This needs a live
// mid-turn input channel: Claude folds the message into its persistent SDK
// session, Codex uses app-server's native turn/steer, and fx and Antigravity
// take a steering session/prompt over their ACP dialog. The other
// harnesses run one-shot per turn or hold a single-prompt ACP dialog, so a
// follow-up cannot reach the running turn — it queues and sends when that
// turn finishes. Steer must never kill the running process; that is Stop's job.
export const providerFollowUpSupport: Record<AgentProviderId, { queue: boolean; steer: boolean }> = {
  grok: { queue: true, steer: false },
  codex: { queue: true, steer: true },
  claude: { queue: true, steer: true },
  cursor: { queue: true, steer: false },
  kimi: { queue: true, steer: false },
  antigravity: { queue: true, steer: true },
  fx: { queue: true, steer: true },
  muse: { queue: true, steer: false },
  opencode: { queue: true, steer: false },
};

export const agentProviders: AgentProvider[] = [
  { id: 'grok', label: 'Grok', icon: GrokBrandIcon },
  { id: 'codex', label: 'Codex', icon: CodexBrandIcon },
  { id: 'claude', label: 'Claude', icon: ClaudeBrandIcon },
  { id: 'kimi', label: 'Kimi', icon: KimiBrandIcon },
  { id: 'antigravity', label: 'Antigravity', icon: AntigravityBrandIcon },
  { id: 'fx', label: 'fx', icon: FxBrandIcon },
  { id: 'muse', label: 'Muse', icon: MuseBrandIcon },
  { id: 'cursor', label: 'Cursor', icon: CursorBrandIcon },
  { id: 'opencode', label: 'OpenCode', icon: OpenCodeBrandIcon },
];

export const normalizeModelDescription = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || undefined;
};

/**
 * Concise built-in model descriptions shown in the model picker info tooltip
 * whenever a provider's live catalog does not supply a description of its own.
 * Live provider-discovered descriptions always take precedence over this map.
 */
export const builtinModelDescriptions: Record<string, string> = {
  // Antigravity
  'antigravity:gemini-4-neon':
    'Flagship Gemini 4 model for complex coding, architecture, and deep multi-step reasoning.',
  'antigravity:gemini-4-hydrogen':
    'High-capability Gemini 4 reasoning model tuned for demanding engineering and research tasks.',
  'antigravity:gemini-4-carbon':
    'Balanced, lower-latency Gemini 4 model for everyday coding, iteration, and quick edits.',
  'antigravity:gemini-helium':
    'Fast, lightweight Gemini model with tunable reasoning effort for quick answers and agile workflows.',
  'antigravity:gemini-4-argon':
    'Fast Gemini 4 model suited for lighter tasks and rapid iterations.',
  'antigravity:gemini-pro-orchestrator-neon':
    'Multi-agent orchestrator powered by Gemini 4 Neon that plans and delegates across specialized workers.',
  'antigravity:gemini-pro-orchestrator':
    'Configurable Antigravity orchestrator that runs single-agent or two-phase plan-and-execute workflows based on your Antigravity Orchestrator settings.',
  'antigravity:gemini-pro-orchestrator-argon':
    'Lightweight multi-agent orchestrator powered by Gemini 4 Argon for quick coordinated workflows.',
  'antigravity:gemini-pro-orchestrator-hydrogen':
    'Multi-agent orchestrator powered by Gemini 4 Hydrogen for deep planning and delegated execution.',
  'antigravity:gemini-3.8-flash':
    'Fast, lightweight Gemini Flash model for quick questions and rapid code edits.',
  'antigravity:claude-sonnet-5-5':
    'Anthropic Claude Sonnet 5.5 via Antigravity — fast, efficient coding and everyday engineering.',
  'antigravity:claude-opus-5-5':
    'Anthropic Claude Opus 5.5 via Antigravity — deep reasoning for complex software engineering.',
  'antigravity:gpt-oss-120b-medium':
    'Open-weight 120B reasoning model hosted through Antigravity.',

  // Grok
  'grok:grok-4.7': 'Flagship Grok coding model for complex tasks and thorough reasoning.',
  'grok:grok-4.7-build-fast': 'High-speed Grok 4.7 variant optimized for lower latency at 2× usage.',
  'grok:grok-4.6': 'Previous-generation Grok model with broad reasoning effort support.',
  'grok:grok-4.5': 'Earlier Grok model for general coding and quick tasks.',

  // Codex (fallback when Codex's live models_cache.json is unavailable)
  'codex:gpt-6.3-astra': 'Advanced Codex model for complex coding and professional work.',
  'codex:gpt-6.2-sol': 'Fast, go-to model for coding and everyday work.',
  'codex:gpt-6.2-astra': 'Previous-generation model for complex coding and professional work.',
  'codex:gpt-6.1-terra': 'Efficient model tuned for visual understanding and computer use.',
  'codex:gpt-6.1-sol': 'Fast coding model for everyday engineering tasks.',
  'codex:gpt-6-astra': 'High-capability model for complex coding and architecture.',
  'codex:gpt-6-sol': 'Balanced Codex model for coding and everyday work.',
  'codex:gpt-6-luna': 'Fast, affordable Codex model for simpler tasks.',
  'codex:gpt-5.6-sol': 'Previous-generation Codex model for coding and everyday work.',
  'codex:gpt-5.6-terra': 'Previous-generation balanced model for agentic coding.',
  'codex:gpt-5.6-luna': 'Previous-generation fast model for simpler tasks.',

  // Claude (fallback when Claude's live model-catalog is unavailable or omits a description)
  'claude:claude-fable-5-2': 'Flagship Claude model for your toughest engineering challenges.',
  'claude:claude-fable-5-1': 'High-intelligence Claude Fable model for complex reasoning and architecture.',
  'claude:claude-opus-5-6': 'For complex work and everyday engineering tasks.',
  'claude:claude-opus-5-5': 'For complex work and everyday engineering tasks.',
  'claude:claude-sonnet-5-5': 'Most efficient Claude model for fast coding and everyday tasks.',
  'claude:claude-haiku-5-5': 'Fastest Claude model for quick answers and lightweight edits.',
  'claude:claude-fable-5': 'Previous-generation Claude Fable model for demanding tasks.',
  'claude:claude-opus-5': 'Previous-generation Claude Opus model for complex work.',
  'claude:claude-code-cli': 'Runs the interactive Claude Code terminal UI inside an embedded PTY.',

  // Kimi
  'kimi:kimi-code/k3.1-pro': 'Flagship Kimi coding model for complex software engineering.',
  'kimi:kimi-code/k3.1-pro-highspeed': 'Accelerated K3.1 Pro variant tuned for faster token generation.',
  'kimi:kimi-code/k3': 'Balanced Kimi K3 model for general coding and problem solving.',
  'kimi:kimi-code/kimi-for-coding': 'Preview Kimi coding model for everyday development workflows.',
  'kimi:kimi-code/kimi-for-coding-highspeed': 'High-speed Kimi coding model for rapid iterations.',
  'kimi:kimi-code/k3-256k': 'Extended 256K-context Kimi K3 variant for large codebases.',

  // fx
  'fx:anthropic/claude-sonnet-5.5': 'Claude Sonnet 5.5 routed through fx (Durango credits or Vercel AI Gateway).',
  'fx:openai/gpt-6-astra': 'GPT-6 Astra routed through fx (ChatGPT subscription, Durango credits, or AI Gateway).',
  'fx:anthropic/claude-opus-5.5': 'Claude Opus 5.5 routed through fx (Durango credits or Vercel AI Gateway).',
  'fx:openai/gpt-6.1-sol': 'GPT-6.1 Sol routed through fx (ChatGPT subscription, Durango credits, or AI Gateway).',
  'fx:x-ai/grok-4.7': 'Grok 4.7 routed through fx (Grok subscription, Durango credits, or AI Gateway).',
  'fx:google/gemini-3.8-flash': 'Fast Gemini 3.8 Flash routed through fx.',
  'fx:moonshotai/kimi-k3': 'Kimi K3 routed through fx.',
  'fx:openai/gpt-6-luna': 'Lightweight GPT-6 Luna routed through fx.',
  'fx:anthropic/claude-haiku-5.5': 'Fast Claude Haiku 5.5 routed through fx.',

  // Muse
  'muse:muse-wonder-full-1.0': 'Full-capacity Muse Wonder model (subscription-only Power/Maximum plans).',
  'muse:muse-wonder-1.0': 'Flagship Muse Wonder model for complex reasoning and coding.',
  'muse:muse-spark-1.3': 'Latest Muse Spark model for fast, everyday coding.',
  'muse:muse-spark-1.3-contributor':
    'Discounted Muse Spark 1.3 contributor tier; sessions may be used by Meta to improve products.',
  'muse:muse-spark-1.2': 'Previous-generation Muse Spark model for everyday coding.',
  'muse:muse-spark-1.2-contributor':
    'Discounted Muse Spark 1.2 contributor tier; sessions may be used by Meta to improve products.',

  // Cursor
  'cursor:auto': 'Automatically picks a balanced model for each request in Cursor.',
  'cursor:composer-2.5': "Cursor's fast, agentic Composer model built for multi-file edits.",
  'cursor:cursor-grok-4.6-high-fast': 'Fast Grok 4.6 variant served through Cursor.',
};

export const resolveModelDescription = (
  model: Pick<AgentModel, 'id' | 'providerId' | 'slug' | 'description'> | null | undefined
): string | undefined => {
  if (!model) return undefined;
  const discovered = normalizeModelDescription(model.description);
  if (discovered) return discovered;
  const exact = builtinModelDescriptions[model.id];
  if (exact) return exact;
  if (model.providerId === 'antigravity') {
    const legacy = splitLegacyAntigravityModelId(model.id);
    if (legacy && builtinModelDescriptions[legacy.baseId]) {
      return builtinModelDescriptions[legacy.baseId];
    }
    if (/orchestrator/i.test(model.slug)) {
      return 'Configurable Antigravity orchestrator that coordinates planning and execution based on your Antigravity Orchestrator settings.';
    }
  }
  return undefined;
};

export const withResolvedModelDescriptions = <T extends AgentModel>(models: readonly T[]): T[] =>
  models.map((model) => {
    const description = resolveModelDescription(model);
    if (!description) {
      if (model.description === undefined) return model;
      const { description: _dropped, ...rest } = model;
      return rest as T;
    }
    return model.description === description ? model : { ...model, description };
  });

const rawFallbackAgentModels: AgentModel[] = [
  {
    id: 'grok:grok-4.7',
    providerId: 'grok',
    providerLabel: 'Grok',
    label: 'Grok 4.7',
    slug: 'grok-4.7',
    grokFastSupported: true,
    shortcut: '⌘1',
    favorite: true,
  },
  {
    id: 'grok:grok-4.7-build-fast',
    providerId: 'grok',
    providerLabel: 'Grok',
    label: 'Grok 4.7 Fast',
    slug: 'grok-4.7-build-fast',
    shortcut: '⌘2',
  },
  {
    id: 'grok:grok-4.6',
    providerId: 'grok',
    providerLabel: 'Grok',
    label: 'Grok 4.6',
    slug: 'grok-4.6',
    grokFastSupported: true,
    shortcut: '⌘3',
  },
  {
    id: 'grok:grok-4.5',
    providerId: 'grok',
    providerLabel: 'Grok',
    label: 'Grok 4.5',
    slug: 'grok-4.5',
    shortcut: '⌘4',
  },
  ...codexFallbackModels,
  {
    id: 'claude:claude-fable-5-1',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Fable 5.1',
    slug: 'claude-fable-5-1',
    shortcut: '⌘1',
  },
  {
    id: 'claude:claude-opus-5-6',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Opus 5.6',
    slug: 'claude-opus-5-6',
    shortcut: '⌘2',
  },
  {
    id: 'claude:claude-opus-5-5',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Opus 5.5',
    slug: 'claude-opus-5-5',
  },
  {
    id: 'claude:claude-sonnet-5-5',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Sonnet 5.5',
    slug: 'claude-sonnet-5-5',
    shortcut: '⌘3',
  },
  {
    id: 'claude:claude-haiku-5-5',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Haiku 5.5',
    slug: 'claude-haiku-5-5',
    shortcut: '⌘4',
  },
  {
    id: 'claude:claude-fable-5',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Fable 5',
    slug: 'claude-fable-5',
    shortcut: '⌘5',
  },
  {
    id: 'claude:claude-opus-5',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Opus 5',
    slug: 'claude-opus-5',
    shortcut: '⌘6',
  },
  {
    id: 'claude:claude-code-cli',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Code CLI',
    slug: 'claude-code-cli',
  },
  {
    id: 'kimi:kimi-code/k3.1-pro',
    providerId: 'kimi',
    providerLabel: 'Kimi',
    label: 'K3.1 Pro',
    slug: 'kimi-code/k3.1-pro',
    shortcut: '⌘1',
    favorite: true,
  },
  {
    id: 'kimi:kimi-code/k3.1-pro-highspeed',
    providerId: 'kimi',
    providerLabel: 'Kimi',
    label: 'K3.1 Pro Highspeed',
    slug: 'kimi-code/k3.1-pro-highspeed',
    shortcut: '⌘2',
  },
  {
    id: 'kimi:kimi-code/k3',
    providerId: 'kimi',
    providerLabel: 'Kimi',
    label: 'K3',
    slug: 'kimi-code/k3',
    shortcut: '⌘3',
    favorite: true,
  },
  {
    id: 'kimi:kimi-code/kimi-for-coding',
    providerId: 'kimi',
    providerLabel: 'Kimi',
    label: 'K2.8 Preview',
    slug: 'kimi-code/kimi-for-coding',
    shortcut: '⌘4',
  },
  {
    id: 'kimi:kimi-code/kimi-for-coding-highspeed',
    providerId: 'kimi',
    providerLabel: 'Kimi',
    label: 'K2.7 Code Highspeed',
    slug: 'kimi-code/kimi-for-coding-highspeed',
    shortcut: '⌘5',
  },
  {
    id: 'kimi:kimi-code/k3-256k',
    providerId: 'kimi',
    providerLabel: 'Kimi',
    label: 'K3-256k',
    slug: 'kimi-code/k3-256k',
    shortcut: '⌘6',
  },
  {
    id: 'antigravity:gemini-4-neon',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Gemini 4 Neon',
    slug: 'gemini-4-neon',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
    shortcut: '⌘1',
    favorite: true,
  },
  {
    id: 'antigravity:gemini-4-hydrogen',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Gemini 4 Hydrogen',
    slug: 'gemini-4-hydrogen',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
    shortcut: '⌘2',
    favorite: true,
  },
  {
    id: 'antigravity:gemini-4-carbon',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Gemini 4 Carbon',
    slug: 'gemini-4-carbon',
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'medium',
    shortcut: '⌘3',
  },
  {
    id: 'antigravity:gemini-helium',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Gemini Helium',
    slug: 'gemini-helium',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
    shortcut: '⌘4',
  },
  {
    id: 'antigravity:gemini-pro-orchestrator-neon',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Orchestrator (Neon)',
    slug: 'gemini-pro-orchestrator-neon',
    shortcut: '⌘5',
    favorite: true,
  },
  {
    id: 'antigravity:gemini-pro-orchestrator',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Orchestrator (Carbon)',
    slug: 'gemini-pro-orchestrator',
    shortcut: '⌘6',
  },
  {
    id: 'antigravity:claude-sonnet-5-5',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Claude Sonnet 5.5',
    slug: 'claude-sonnet-5-5',
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'high',
    shortcut: '⌘7',
  },
  {
    id: 'antigravity:claude-opus-5-5',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Claude Opus 5.5',
    slug: 'claude-opus-5-5',
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'high',
    shortcut: '⌘8',
  },
  // fx models are Durango catalog ids; each turn routes to a connected
  // subscription first, then Durango credits or Vercel AI Gateway. Mirrors
  // fxFallbackModels in src/main/fx-provider.js; Durango's live catalog
  // replaces this block when signed in.
  ...([
    ['anthropic/claude-sonnet-5.5', 'Claude Sonnet 5.5'],
    ['openai/gpt-6-astra', 'GPT-6 Astra'],
    ['anthropic/claude-opus-5.5', 'Claude Opus 5.5'],
    ['openai/gpt-6.1-sol', 'GPT-6.1 Sol'],
    ['x-ai/grok-4.7', 'Grok 4.7'],
    ['google/gemini-3.8-flash', 'Gemini 3.8 Flash'],
    ['moonshotai/kimi-k3', 'Kimi K3'],
    ['openai/gpt-6-luna', 'GPT-6 Luna'],
    ['anthropic/claude-haiku-5.5', 'Claude Haiku 5.5'],
    ['venice/text/deepseek-v4-1-flash-1214-unrestricted', 'DeepSeek V4.1 Flash · Uncensored'],
    ['venice/text/obliteratus-kimi-k3-1-pro', 'Kimi K3.1 Pro · Uncensored'],
  ] as const).map(
    ([slug, label], index): AgentModel => ({
      id: `fx:${slug}`,
      providerId: 'fx',
      providerLabel: 'fx',
      label,
      slug,
      ...(index < 9 ? { shortcut: `⌘${index + 1}` } : {}),
      ...(index < 5 ? { favorite: true } : {}),
    })
  ),
  // Muse Wonder (Full is subscription-only), then Muse Spark, which ships in
  // two tiers per generation: standard, and a discounted "contributor" tier
  // whose sessions Meta may use for product improvement. Mirrors
  // museFallbackModels in src/main/models.js; live discovery from the CLI's
  // model-catalog cache replaces this block when muse is installed.
  ...([
    ['muse-wonder-full-1.0', 'Muse Wonder Full 1.0'],
    ['muse-wonder-1.0', 'Muse Wonder 1.0'],
    ['muse-spark-1.3', 'Muse Spark 1.3'],
    ['muse-spark-1.3-contributor', 'Muse Spark 1.3 Contributor'],
    ['muse-spark-1.2', 'Muse Spark 1.2'],
    ['muse-spark-1.2-contributor', 'Muse Spark 1.2 Contributor'],
  ] as Array<[string, string]>).map(([slug, label], index) => ({
    id: `muse:${slug}`,
    providerId: 'muse' as const,
    providerLabel: 'Muse',
    label,
    slug,
    shortcut: `⌘${index + 1}`,
    favorite: slug === 'muse-wonder-1.0' || slug.startsWith('muse-spark-1.3'),
  })),
  {
    id: 'cursor:auto',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Auto',
    slug: 'auto',
    favorite: true,
  },
  {
    id: 'cursor:cursor-grok-4.6-high-fast',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Cursor Grok 4.6 Fast',
    slug: 'cursor-grok-4.6-high-fast',
    favorite: true,
  },
  {
    id: 'cursor:claude-opus-5-thinking-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Opus 5 1M Thinking',
    slug: 'claude-opus-5-thinking-high',
  },
  {
    id: 'cursor:claude-fable-5-thinking-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Fable 5 1M Thinking (NO ZDR)',
    slug: 'claude-fable-5-thinking-high',
  },
  {
    id: 'cursor:claude-sonnet-5-thinking-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Sonnet 5 1M Thinking',
    slug: 'claude-sonnet-5-thinking-high',
  },
  {
    id: 'cursor:gpt-5.6-sol-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'GPT-5.6 Sol 1M High',
    slug: 'gpt-5.6-sol-high',
  },
  {
    id: 'cursor:gpt-5.6-terra-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'GPT-5.6 Terra 1M High',
    slug: 'gpt-5.6-terra-high',
  },
  {
    id: 'cursor:gpt-5.6-luna-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'GPT-5.6 Luna 1M High',
    slug: 'gpt-5.6-luna-high',
  },
  {
    id: 'cursor:kimi-k3-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Kimi K3 High',
    slug: 'kimi-k3-high',
  },
  {
    id: 'cursor:gemini-3.6-flash-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Gemini 3.6 Flash',
    slug: 'gemini-3.6-flash-high',
  },
  {
    id: 'cursor:composer-2.5',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Composer 2.5',
    slug: 'composer-2.5',
    favorite: true,
  },
  {
    id: 'cursor:cursor-grok-4.5-high-fast',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Cursor Grok 4.5 Fast',
    slug: 'cursor-grok-4.5-high-fast',
  },
  {
    id: 'cursor:claude-opus-4-8-thinking-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Opus 4.8 1M Thinking',
    slug: 'claude-opus-4-8-thinking-high',
  },
  {
    id: 'cursor:gpt-5.5-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'GPT-5.5 1M High',
    slug: 'gpt-5.5-high',
  },
  ...([
    ['opencode/flint-40b-free', 'Flint 40B Free', ['low', 'medium', 'high', 'xhigh', 'max']],
    ['opencode/nemotron-3.5-super-vl-free', 'Nemotron 3.5 Super VL Free', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']],
    ['opencode/beam-free', 'Beam Free', ['low', 'medium', 'high', 'xhigh', 'max']],
    ['opencode/mimo-v2.6-flash-free', 'MiMo-V2.6-Flash Free', []],
    ['opencode/deepseek-v4.1-flash-free', 'DeepSeek V4.1 Flash Free', ['low', 'high', 'max']],
    ['opencode/glm-5.3-flash-free', 'GLM-5.3-Flash Free', ['low', 'high', 'max']],
    ['opencode/nemotron-3.5-lightning-free', 'Nemotron 3.5 Lightning Free', []],
    ['opencode/nemotron-3-ultra-free', 'Nemotron 3 Ultra Free', []],
    ['opencode/big-pickle', 'Big Pickle', []],
  ] as Array<[string, string, string[]]>).map(([slug, label, reasoningVariants], index) => ({
    id: `opencode:${slug}`,
    providerId: 'opencode' as const,
    providerLabel: 'OpenCode',
    label,
    slug,
    ...(reasoningVariants.length > 0 ? { reasoningVariants } : {}),
    ...(index < 9 ? { shortcut: `⌘${index + 1}` } : {}),
    favorite: slug === 'opencode/big-pickle',
  })),
];

export const fallbackAgentModels: AgentModel[] = withResolvedModelDescriptions(rawFallbackAgentModels);

export const defaultAgentModelId = 'grok:grok-4.7';

// Claude Code CLI pseudo-model: the thread hosts the interactive `claude` TUI
// in an embedded terminal instead of the chat transcript. Turns never go
// through agent:runTurn — the composer feeds straight into the PTY.
export const claudeCodeCliModelId = 'claude:claude-code-cli';

export const isClaudeCodeCliModelId = (modelId: string | undefined | null): boolean =>
  modelId === claudeCodeCliModelId;

// Retired models with a direct successor in the catalog. Saved threads and
// settings that still name one resolve to its successor instead of the
// generic same-provider fallback below.
export const agentModelSuccessors: Record<string, string> = {
  'claude:claude-sonnet-5': 'claude:claude-sonnet-5-5',
  'claude:claude-haiku-4-5': 'claude:claude-haiku-5-5',
  'codex:gpt-5.5': 'codex:gpt-6.1-sol',
  'codex:gpt-5.4': 'codex:gpt-6.1-sol',
  'codex:gpt-5.4-mini': 'codex:gpt-6-luna',
  'codex:gpt-5.3-codex-spark': 'codex:gpt-6-luna',
  'grok:grok-composer-2.5-fast': 'grok:grok-4.7-build-fast',
  'antigravity:gemini-4-argon': 'antigravity:gemini-4-carbon',
  'antigravity:gemini-3.8-flash': 'antigravity:gemini-4-carbon',
  'antigravity:claude-sonnet-4-6': 'antigravity:claude-sonnet-5-5',
  'antigravity:claude-opus-4-6-thinking': 'antigravity:claude-opus-5-5',
  'antigravity:gpt-oss-120b-medium': 'antigravity:gemini-4-carbon',
};

const providerIdOfModelId = (id: string | null | undefined) =>
  id && id.includes(':') ? id.slice(0, id.indexOf(':')) : '';

export const providerSupportsSteer = (providerId: string | null | undefined): boolean =>
  Boolean(providerId && providerFollowUpSupport[providerId as AgentProviderId]?.steer === true);

export const modelSupportsSteer = (modelId: string | null | undefined): boolean =>
  providerSupportsSteer(providerIdOfModelId(modelId));

export const resolveAntigravityModelAndEffort = (
  models: AgentModel[],
  id: string | null | undefined
): { model: AgentModel; effort?: AntigravityReasoningEffort } | null => {
  if (!id || !id.startsWith('antigravity:')) return null;
  const exact = models.find((model) => model.id === id);
  if (exact) return { model: exact };
  const directSuccessorId = agentModelSuccessors[id];
  if (directSuccessorId) {
    const directSuccessor = models.find((model) => model.id === directSuccessorId);
    if (directSuccessor) return { model: directSuccessor };
  }
  const legacy = splitLegacyAntigravityModelId(id);
  if (!legacy) return null;
  const grouped = models.find((model) => model.id === legacy.baseId);
  if (grouped) {
    return {
      model: grouped,
      effort: getEffectiveAntigravityReasoningEffort(grouped, legacy.effort),
    };
  }
  const successorId = agentModelSuccessors[legacy.baseId];
  if (successorId) {
    const successor = models.find((model) => model.id === successorId);
    if (successor) {
      return {
        model: successor,
        effort: getEffectiveAntigravityReasoningEffort(successor, legacy.effort),
      };
    }
  }
  return null;
};

export const findAgentModel = (models: AgentModel[], id: string | null | undefined) => {
  const exact = models.find((model) => model.id === id);
  if (exact) return exact;
  if (id && agentModelSuccessors[id]) {
    const successor = models.find((model) => model.id === agentModelSuccessors[id]);
    if (successor) return successor;
  }
  const resolvedAntigravity = resolveAntigravityModelAndEffort(models, id);
  if (resolvedAntigravity) return resolvedAntigravity.model;
  // Threads saved on a model the provider no longer lists (live discovery
  // dropped it, or it was retired) stay on that provider rather than
  // dropping to another provider's default.
  const sameProvider = providerIdOfModelId(id)
    ? models.find((model) => model.providerId === providerIdOfModelId(id))
    : undefined;
  return sameProvider ?? models.find((model) => model.id === defaultAgentModelId) ?? models[0];
};
