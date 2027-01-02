import type { StateCreator } from 'zustand';
import {
  STEERED_RUN_CAPTION,
  WAITING_ON_BACKGROUND_CAPTION,
  type ThreadSummary,
} from '../thread-shell.js';
import type { RemoteSettingField } from '../app/remoteThreads';
import type { WorkSummarySettings } from '../app/workSummarySettings';

export { STEERED_RUN_CAPTION, WAITING_ON_BACKGROUND_CAPTION };
export type { ThreadSummary };

/**
 * Scoped Antigravity overrides persisted per project or per thread, layered on
 * top of global `providerSettings.antigravity.options`:
 * - `agent`: `undefined` inherits parent; `""` explicitly clears to the default agent;
 *   non-empty string overrides `--agent <name>`.
 * - `additionalDirectories`: extra directories merged with inherited directories
 *   (or replacing them when `replaceAdditionalDirectories` is true).
 */
export type AntigravityScopeOverrides = {
  agent?: string;
  additionalDirectories?: string[];
  replaceAdditionalDirectories?: boolean;
};

export type Project = {
  id: string;
  name: string;
  path: string;
  /** Only set for verified local checkouts opened from Durango Build. */
  buildProjectId?: string;
  antigravityOverrides?: AntigravityScopeOverrides;
};

/**
 * The model behind Orion's hidden text-generation turns: thread titles,
 * commit messages, and PR descriptions. These are short, latency-sensitive
 * one-shots, so the default is the fastest model on whichever providers the
 * user actually has installed.
 */
export type TextGenerationSettings = {
  /**
   * AgentModel id. `null` means the user has never picked one, so the model is
   * resolved from the built-in preference order (GPT-6 Luna, then Claude Haiku
   * 5.5; see UTILITY_MODEL_PREFERENCE in App.tsx) against the installed,
   * enabled providers, and the user is asked to pick when neither is usable.
   */
  modelId: string | null;
  /**
   * Reasoning effort for the providers that take one (codex, claude, grok).
   * `null` means unset, which resolves to the cheapest tier — these turns are
   * a title or a commit message, not work worth thinking hard about. Kept as a
   * plain string because the accepted values differ per provider; the renderer
   * clamps it to the selected model's own options.
   */
  reasoningEffort: string | null;
};

/**
 * Orion Cloud deploys. Simple apps deploy straight from the navbar; anything
 * Railpack can't build unattended (monorepos, compose stacks) is handed to a
 * visible agent thread that drives `orion-cli` instead.
 */
export type DeploymentSettings = {
  /**
   * AgentModel id for the deployment agent. `null` means never picked, which
   * falls back to the text-generation model (see resolvedDeploymentModelId in
   * App.tsx).
   */
  agentModelId: string | null;
  /**
   * Reasoning effort for the deployment agent. Kept provider-agnostic like
   * TextGenerationSettings because each model family exposes different tiers;
   * the renderer clamps it to the selected deployment model's options.
   */
  reasoningEffort: string | null;
  /** Route every deploy through the agent, even ones Orion judges simple. */
  preferAgentDeploys: boolean;
};

/**
 * The sidebar's Threads | Bots switch (src/app/SidebarModeHeader.tsx).
 * Threads: the flat thread list (SidebarV2) next to the thread view. Bots:
 * the person's Durango bots (src/app/BotsWorkspace.tsx) next to the picked
 * bot's conversation. Remembered across launches; Threads on a fresh profile.
 */
export type SidebarTab = 'threads' | 'bots';

/** A spot a thread was dragged to in the Threads sidebar. */
export type SidebarPlacement = {
  /** Epoch ms it sorts by instead of its own time. */
  rank: number;
  /** Its own time when it was placed: tells later events from earlier ones. */
  base: number;
};

/**
 * The Threads tab: one flat thread list with snooze and settle. `views` are
 * the lists toggled from its header menu.
 */
export type SidebarV2Settings = {
  views: { pinned: boolean; working: boolean; recent: boolean; snoozed: boolean; settled: boolean };
  /**
   * Set once the threads from before sidebar v2 were settled. On the first
   * launch with it, every listed thread except pinned ones is settled so the
   * sidebar starts empty instead of holding the whole history.
   */
  settledExistingAt?: string;
};

/**
 * The Bots tab's state: the sidebar lists the person's Durango bots, and the
 * main panel shows the picked bot's conversation (src/app/BotsWorkspace.tsx).
 * Stored under its old "Sidebar v3" name so existing picks carry over.
 */
export type SidebarV3Settings = {
  /** The bot open in the main panel. */
  selectedBotId?: string | null;
  /** What the main panel shows: the picked bot, the selected thread (the usual thread view), the projects command center, one project, or the CEO sweep inbox. */
  view?: 'bot' | 'thread' | 'projects' | 'project' | 'sweep';
  /** The project open in the projects window: a Durango Code project id, or `project:<key>` / `bot:<botId>` for a remote project. */
  selectedProjectId?: string | null;
  /** The thread open in the thread view came from this project's page (Esc goes back to it). */
  threadFromProjectId?: string | null;
  /** Which Command Center view opened the thread (Esc returns there when set). */
  threadFromView?: 'projects' | 'project' | 'sweep' | null;
  /** Preferred layout on Project pages: List or Kanban Board. */
  projectViewMode?: 'list' | 'board';
  /** Whether the right-hand Active Work / Fleet Radar rail is open inside bot chats. */
  botRadarOpen?: boolean;
  /** Bots whose nested active threads preview is expanded in the Bots sidebar. */
  expandedBotThreadIds?: string[];
  /** Project keys (or "other") currently collapsed in the Bots sidebar. */
  collapsedBotProjects?: string[];
};

/** Settings → Cosmetics. */
export type AppearanceSettings = {
  /** Relative scale for the whole window (1 = 100% default, applied on top of BASE_UI_ZOOM_FACTOR). */
  uiScale: number;
  /** Schema version (v2 rebased 100% onto the 1.2x window zoom baseline). */
  version?: number;
};

/**
 * Durango workspaces (docs/workspaces.md): an isolated checkout per thread.
 * Agents create one themselves (`durango-code ws new`, the bundled
 * durango-workspaces skill) when they start work in a repository that has a
 * durango.toml; with `enabled` the app instead creates it before every new
 * thread's first turn.
 */
export type DurangoWorkspaceSettings = {
  /** Create a workspace before the first turn of every new thread in Durango repositories. */
  enabled: boolean;
  /**
   * 2 since agents create workspaces themselves: stores from before then had
   * `enabled` on by default and are switched off once.
   */
  version?: number;
};

/**
 * Work sharing ("Share coding work with Durango") — workspace sync to Durango
 * Code web: projects, threads (full transcripts), token usage, and — when
 * syncCode is also enabled — code as private Durango Cloud repos with full git
 * history. Durango Chat uses summaries of synced threads for memory, and
 * durango.sh shows Usage and Source profile stats. Both sharing and code sync
 * are opt-in and off by default (consentVersion 2, see
 * app/workspaceSyncConsent.ts); while off (or signed out) the desktop makes no
 * sync calls of any kind and captures nothing extra.
 */
export type WorkspaceSyncSettings = {
  /** Master switch; opt-in, off by default, requires a signed-in Durango account. */
  enabled: boolean;
  /**
   * Auto-publish git projects and auto-push branch save points (commits).
   * Separate opt-in, off by default even when sharing is on. Dirty
   * working-tree files are never uploaded by workspace sync.
   */
  syncCode: boolean;
  /** Consent policy these settings were reconciled with (2 = opt-in). */
  consentVersion: number;
  /** The one-time opt-in consent prompt was answered (or settled in Settings). */
  consentNoticeSeen: boolean;
};

export type BotTrustTier = 'supervised' | 'workspace-write' | 'full-access';

export type BotNotificationPrefs = {
  quietHoursEnabled: boolean;
  /** 24h local time "HH:MM", e.g. "22:00". */
  quietStart: string;
  /** 24h local time "HH:MM", e.g. "08:00". */
  quietEnd: string;
  timeZone: string;
  dndEnabled: boolean;
  /** Epoch ms when DND ends automatically, or null for indefinite while dndEnabled is true. */
  dndUntil: number | null;
  digestEnabled: boolean;
  /** Minutes between routine/non-urgent notification digest batches. */
  digestIntervalMinutes: number;
  /** Let "Needs you" approvals and questions break through Quiet Hours / DND. */
  urgentBreakthrough: boolean;
};

export type DurangoBotAllowedProvidersSetting = {
  claude: boolean;
  codex: boolean;
  antigravity: boolean;
  grok: boolean;
  muse: boolean;
};

export type DurangoBotsSettings = {
  /**
   * Answer the person's Durango bots on this computer's enabled local harnesses
   * (Claude Code, Codex, Antigravity, Grok, Muse). On by default: replies run
   * here unless a bot's own order says otherwise.
   */
  enabled: boolean;
  /** What a bot reply (and a thread it starts) may do here. */
  accessMode: 'read-only' | 'workspace-write' | 'full-access';
  /** Per-provider opt-in for local bot replies on this machine. */
  allowedBotProviders?: DurangoBotAllowedProvidersSetting;
  /** Explicit opt-in to run unattended triggers (routines, webhooks, bot-to-bot wakes) on local subscriptions. Default off. */
  unattendedLocalTriggers?: boolean;
  /** Quiet Hours, Do Not Disturb, and digest batching preferences for bot notifications. */
  notificationPrefs?: BotNotificationPrefs;
};

export type DurangoDeployWatcherSettings = {
  /**
   * Off by default: deploys run on this Mac with its railway/convex/wrangler
   * logins, so turning it on is the user's call (and per Mac).
   */
  enabled: boolean;
};

export type DurangoDispatchSettings = {
  /** Off by default. Requires a signed-in Durango account. */
  enabled: boolean;
  /** Projects dispatched agents may run in; null = all projects. */
  allowedProjectIds: string[] | null;
  /**
   * Access for dispatched runs, and the ceiling: a run never gets more even
   * if Durango Chat asks for it. Read only by default.
   */
  accessMode: 'read-only' | 'workspace-write' | 'full-access';
  /** Model for dispatched runs when Durango Chat names none; null = the project's usual model. */
  modelId: string | null;
  /** Dispatched runs at a time on this Mac; null = no limit. */
  maxRunning: number | null;
};

export type DurangoChatInferenceProviderId = 'codex' | 'claude' | 'antigravity' | 'grok' | 'muse';

export type DurangoChatInferenceAllowedProvidersSetting = {
  codex: boolean;
  claude: boolean;
  antigravity: boolean;
  grok: boolean;
  muse: boolean;
};

export type DurangoChatInferenceAccessMode = 'full-access' | 'workspace-write' | 'read-only';

export type DurangoChatInferenceSettings = {
  /**
   * Opt-in (off by default). When enabled and signed in, answers Durango Chat
   * turns on this computer via unmodified local CLIs with full Durango Code
   * and Durango Chat tool capabilities.
   */
  enabled: boolean;
  /** Execution access level on this computer (default 'full-access', matching Bots). */
  accessMode?: DurangoChatInferenceAccessMode;
  /** Per-provider opt-in toggles for local Durango Chat inference. */
  allowedProviders: DurangoChatInferenceAllowedProvidersSetting;
};

/** Durango (durango.sh) integration preferences. */
export type DurangoSettings = {
  /**
   * Add a compact "[Durango memory]" block (what Durango remembers about the
   * user) to the agent instructions when a thread starts. Off by default:
   * memory is otherwise pull-based through the recall_memory tool.
   */
  includeProfileMemory: boolean;
  /** "Allow Durango Chat to start agents on this Mac" (main: durango-dispatch.js). */
  dispatch: DurangoDispatchSettings;
  /** "Deploy changes landed elsewhere" (main: durango-deploy-watcher.js). */
  deployWatcher: DurangoDeployWatcherSettings;
  /** Durango bots on this computer (main: bot-replies.js, local-bots.js). Absent = defaults. */
  bots?: DurangoBotsSettings;
  /** "Answer Durango Chat on this computer" (main: chat-inference-worker.js). Off by default. */
  chatInference?: DurangoChatInferenceSettings;
};

export type FleetPreference = 'prefer' | 'normal' | 'spare' | 'manual';

export type FleetSettings = {
  enabled: boolean;
  /** A paired host joins Fleet only after the user adds it here. */
  machines: Record<string, FleetPreference>;
  /** Enrolled hosts whose snapshot agents can submit jobs back through this computer. */
  trustedAgents?: string[];
  /** Paired controllers that may still use Remote, but can't submit jobs here. */
  blockedDevices?: string[];
  local?: FleetPreference;
  autoChecks?: boolean;
};

/**
 * Remote control between paired Orion instances signed in to the same
 * account. `enabled` is the master switch: it shows the sidebar Machines
 * section and lets this machine drive its paired hosts. `allowIncoming`
 * additionally lets paired machines drive THIS one (starts a listener on
 * `port`); it is meaningless while `enabled` is off or the user is signed
 * out — the main-process engine enforces both. The settings UI keeps the two
 * in lockstep (enabling remote control implies being controllable — pairing
 * codes are still required for anything to connect); the field survives for
 * the engine contract and persisted-state compatibility.
 */
export type RemoteControlSettings = {
  enabled: boolean;
  allowIncoming: boolean;
  port: number;
  /**
   * How paired machines reach each other. `'direct'` is LAN/VPN only and
   * contacts nothing outside your network. `'relay'` additionally lets this
   * machine be reached over the internet through Orion Cloud's relay, which
   * brokers an already-encrypted connection it cannot read. Defaults to
   * `'direct'` — being reachable from outside is always an explicit choice.
   */
  connectionMode: 'direct' | 'relay';
  fleet?: FleetSettings;
};

/**
 * SnapShot (macOS): a global trigger captures the window you're working in
 * and attaches it to the selected thread's draft. Main mirrors these to
 * userData/snapshot.json (src/main/snapshot.js) so the trigger is armed at
 * launch; normalizeSnapShotSettings there validates them.
 */
export type SnapShotSettings = {
  enabled: boolean;
  /** Also attach the window's accessibility outline (needs Accessibility). */
  includeAppText: boolean;
  shortcut:
    | { kind: 'modifier-pair'; modifier: 'shift' }
    | { kind: 'accelerator'; accelerator: string };
  /** Play the screenshot sound on capture. */
  sound: boolean;
};

export type DesktopControlScopeMode = 'all' | 'allowed-apps';
export type DesktopControlToolLoading = 'auto' | 'on-demand';

/**
 * Native Desktop Control (Computer Use, macOS): mirrored to userData/computer-use.json
 * so agents and the main-process CUA runtime share the user's preferences.
 */
export type DesktopControlSettings = {
  enabled: boolean;
  scopeMode: DesktopControlScopeMode;
  allowedApps: string[];
  showHud: boolean;
  pauseOnTakeover: boolean;
  toolLoading: DesktopControlToolLoading;
};

export type AgentToolSource = { url: string; title?: string };

export type AgentPlanEntryStatus = 'pending' | 'in_progress' | 'completed' | 'skipped' | 'failed';

export type AgentPlanEntry = {
  content: string;
  status: AgentPlanEntryStatus;
};

/** A page an agent showed with show_html (src/main/visual-tools.js). */
export type AgentVisual = {
  /** Inline HTML (present for small visuals, remote mirrors, or legacy threads). */
  html?: string;
  /** Content-addressed SHA-256 blob hash when HTML is externalized to `<threadsDir>/blobs/<hash>.html`. */
  htmlBlob?: string;
  title: string;
  /** Fixed frame height in CSS pixels; absent = fit the content. */
  height?: number;
};

/** Optional SEP-1865 (`io.modelcontextprotocol/ui`) CSP domain allowlists. */
export type McpAppCsp = {
  connectDomains?: string[];
  resourceDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
};

/** Optional SEP-1865 permission declarations from an MCP App resource. */
export type McpAppPermissions = {
  camera?: Record<string, unknown>;
  microphone?: Record<string, unknown>;
  geolocation?: Record<string, unknown>;
  clipboardWrite?: Record<string, unknown>;
};

/** Structured MCP tool call result forwarded to an MCP App via `ui/notifications/tool-result`. */
export type McpAppToolResult = {
  content?: Array<{ type: string; text?: string; mimeType?: string; data?: string; resource?: unknown }>;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  isError?: boolean;
  text?: string;
  truncated?: boolean;
  truncationError?: string;
};

/**
 * SEP-1865 (`io.modelcontextprotocol/ui`) interactive UI attached to an MCP
 * tool call activity, rendered inline in a sandboxed iframe (`McpAppVisual`).
 */
export type McpAppDescriptor = {
  /** Main-process opaque handle bound to this exact tool call's server + URI. */
  resourceHandle?: string;
  resourceUri: string;
  serverName: string;
  serverId?: string;
  toolName: string;
  title?: string;
  toolInput?: Record<string, unknown>;
  toolResult?: McpAppToolResult;
  csp?: McpAppCsp;
  permissions?: McpAppPermissions;
  /** Optional inline HTML when the tool result itself embedded a ui:// resource. */
  inlineHtml?: string;
  /** Content-addressed SHA-256 blob hash when inlineHtml is externalized on disk. */
  inlineHtmlBlob?: string;
  mimeType?: string;
};

export type AgentActivityAutoReview = {
  decision?: string;
  mode?: string;
  triggerType?: string;
  triggerDetail?: string;
  label?: string;
};

export type QuestionAnswer = { question: string; answer: string };

export type AgentActivity = {
  questionAnswers?: QuestionAnswer[];
  id: string;
  key?: string;
  type: 'thought' | 'command' | 'tool' | 'result' | 'error' | 'plan';
  /** Provider tool kind (execute/edit/read/search/fetch/task/plan) for iconography. */
  kind?: string;
  title: string;
  /**
   * The tool a tool step calls, as the provider names it (`Bash`,
   * `mcp__orion__wait_for_background_tasks`, Codex's `orion.machine_run_agent`):
   * read by code that acts on which tool runs, so it doesn't parse `title`.
   */
  toolName?: string;
  detail?: string;
  /** Transient IPC-only append. It is folded into detail before persistence. */
  detailDelta?: string;
  /** Full tool input (command, pretty-printed arguments) shown when the row is expanded. */
  input?: string;
  /** Live tool output (streaming terminal stdout, tool result text). */
  output?: string;
  exitCode?: number;
  /** Line counts (and optional unified diff patch) for a file edit, rendered as a +N −N chip. */
  diff?: { path: string; additions: number; deletions: number; patch?: string };
  /** Web search / fetch result links. */
  sources?: AgentToolSource[];
  /** Live task checklist (agent plan / todo-list updates). */
  plan?: AgentPlanEntry[];
  /** 'waiting' = blocked on a permission decision. */
  status?: 'running' | 'done' | 'error' | 'waiting';
  /** Auto-review decision attached to tool calls in auto/accept-edits modes (Antigravity). */
  autoReview?: AgentActivityAutoReview;
  /** An inline HTML page from show_html, rendered as its own block (HtmlVisual). */
  visual?: AgentVisual;
  /** An interactive SEP-1865 MCP App attached to a tool call (McpAppVisual). */
  mcpApp?: McpAppDescriptor;
  /** A theme an agent applied (src/main/theme-tools.js), rendered as a card (ThemeCard). */
  theme?: import('../ui-themes.js').ThemeSummary;
  ts: string;
  /**
   * Length of the message content when this activity was added — lets the
   * transcript interleave activities with the streamed text in order.
   * Activities updated in place (by key) keep their original offset.
   */
  contentOffset?: number;
};

export type TurnTokenStats = {
  codexUsageBoundaries?: Omit<TurnTokenStats, 'codexUsageBoundaries'>[];
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  reasoningTokens?: number;
  /** Input carried by the most recent model request, not the cumulative thread total. */
  contextTokens?: number;
  contextWindow?: number;
  modelId?: string;
};

export type ChangedFileSummary = {
  path: string;
  status: 'added' | 'copied' | 'conflicted' | 'deleted' | 'modified' | 'renamed' | 'untracked';
  additions: number;
  deletions: number;
  /** Folder `path` is in. Missing on turns from before it was recorded. */
  root?: string;
  /** Durango workspace the file was changed in, and the repository it lands in. */
  workspace?: string;
  repo?: string;
  /** Names the saved diffs of the turn. Missing on turns from before they were saved. */
  diff?: string;
};

export type SnapShotAttachmentInfo = {
  kind: 'image' | 'accessibility';
  appName: string;
  windowTitle: string;
  bundleId?: string;
  truncated?: boolean;
};

export type FileAttachment = {
  id: string;
  name: string;
  path: string;
  mimeType: string;
  size: number;
  /** Set on the files of a SnapShot (window capture): the image, and the
   * window's accessibility outline when app text was included. */
  snapshot?: SnapShotAttachmentInfo;
};

/** What the user typed into a thread's composer but has not sent yet. */
export type ComposerDraft = {
  text: string;
  attachments: FileAttachment[];
};

/** A file in an unsent bot message: a path on this computer (thumbnails are rebuilt from it). */
export type BotDraftFile = { path: string; name: string; size: number };

/** What the user typed into a bot's prompt box but has not sent yet. */
export type BotDraft = {
  text: string;
  files: BotDraftFile[];
};

export type Message = {
  /** A question answered after the original run ended, delivered as a follow-up. */
  questionAnswers?: QuestionAnswer[];
  id: string;
  role: 'user' | 'agent' | 'system';
  content: string;
  ts: string;
  attachments?: FileAttachment[];
  kind?: 'text' | 'agent-run' | 'claude-background-intervention';
  status?: 'running' | 'done' | 'error' | 'stopped';
  statusText?: string;
  /** Only on the temporary composer placeholder. */
  preparationStage?: string;
  command?: string;
  activities?: AgentActivity[];
  startedAt?: string;
  completedAt?: string;
  error?: string;
  /** Optional machine-readable error code reported by the provider. */
  errorCode?: string;
  /** Set when a turn ended with a transient/retryable error so the transcript offers a one-click Continue/Retry button. */
  retryable?: boolean;
  /** Preferred recovery action for a retryable turn error ('continue' resumes the session, 'retry' resends the prompt). */
  resumeWith?: 'continue' | 'retry';
  /** Set when switching models is recommended to resolve the turn error (renders a model picker button). */
  suggestModelSwitch?: boolean;
  /** Optional safe https:// URL for an actionable resolution link on a turn error. */
  actionUrl?: string;
  /** Optional button label for `actionUrl` (defaults to "Learn more"). */
  actionLabel?: string;
  /**
   * Set when the turn's error text reads as a logged-out provider CLI: the
   * transcript offers an Authenticate button for this provider instead of a
   * dead-end error.
   */
  authProviderId?: string;
  changedFiles?: ChangedFileSummary[];
  /** Per-turn token usage, when the provider reports it (grok ACP). */
  stats?: TurnTokenStats;
  /** Native boundary for forking this completed Codex turn. */
  codexCheckpoint?: { sessionId: string; turnId: string };
  /** Codex emitted a proposed plan in this message. */
  codexPlan?: boolean;
  codexPlanMarkdown?: string;
  /**
   * Model the turn was dispatched with ("<providerId>:<slug>"), stamped when
   * the run starts. Thread.modelId is mutable, so per-message attribution
   * needs this frozen copy.
   */
  modelId?: string;
  /**
   * An agent run that continues the previous one rather than a turn the
   * person sent: one the thread started on its own (a background command it
   * waited on finished, a subagent reported back, the person answered a
   * request), or the rest of a run a steer split in two.
   */
  continuation?: boolean;
  /**
   * Compact metadata for uncollected background subagent reports delivered to
   * this silent continuation run, so retries can recover the full child
   * transcript from the host without storing a duplicate user prompt bubble.
   */
  subagentReports?: import('../subagent-reports.js').SubagentReportRef[];
  /** Retry a silent completion with its original context instead of the last human prompt. */
  actionCompletions?: ActionCompletion[];
  /** Orion-authored prompt shown when a completed Claude turn is held open only by local shell tasks. */
  claudeBackgroundIntervention?: {
    runId: string;
    tasks: string[];
    status: 'pending' | 'stopping' | 'stopped' | 'settled' | 'error';
    error?: string;
  };
  /** Native review and compaction runs reject steering, including from another device. */
  steerDisabled?: boolean;
  /** A user message steered into a running turn (⌘⏎): it doesn't start new work. */
  steer?: boolean;
  /** Receipt shared with the sending controller and Codex. */
  steerClientId?: string;
  /** Provider record identity preserved on imported messages for stable re-sync alignment. */
  externalId?: string;
  /** Zero-based position in the source provider transcript at import/sync time. */
  sourceTurnIndex?: number;
};

export type ActionCompletion = { text: string; title: string };

export type QueuedMessage = {
  /** A question answered after the original run ended, delivered as a follow-up. */
  questionAnswers?: QuestionAnswer[];
  id: string;
  /** Ambiguous delivery must never be automatically retried. */
  deliveryUnconfirmed?: boolean;
  text: string;
  attachments?: FileAttachment[];
  /**
   * The person's answer to a request the agent made (request_user_action),
   * queued because no live session could take it: the turn it starts
   * continues the agent's work (Message.continuation).
   */
  continuation?: boolean;
};

/**
 * A request_secret card: the agent waits for a value typed into a private
 * input. Only the request is kept here, never the value (the main process
 * writes it to an owner-only file and hands the agent the path).
 */
export type UserActionSecret = {
  label: string;
  /** What the agent will use it for and where to get it. */
  reason: string;
  placeholder?: string;
  /** file: saved to an owner-only file; ref: kept in memory for the agent's tools. */
  delivery?: 'file' | 'ref';
  /** When the agent stops waiting. */
  expiresAt: string;
};

/**
 * A `/btw` aside: a quick question answered by a read-only fork of the
 * thread's agent session. It has the thread's full context but never joins
 * the thread — the main session and transcript are untouched.
 */
export type UserAction = {
  /** Id the agent resolves it by (`ua_…`; `sr_…` for a secret request). */
  id: string;
  /** One instruction, as the agent wrote it (Markdown). */
  action: string;
  url?: string;
  requestedAt: string;
  /** Command that exits 0 once the action is done (request_user_action `check`). */
  check?: string;
  /** Where `check` runs: the agent's working directory. */
  checkCwd?: string;
  /**
   * Whether Durango Code runs `check` on a schedule. Starts on in Full
   * access; otherwise the user starts it from the card. Off again when the
   * watch gives up.
   */
  watching?: boolean;
  /** Set for request_secret: the card asks for the value instead of Done/Reply. */
  secret?: UserActionSecret;
};

export type BtwTurn = {
  question: string;
  answer: string;
  askedAt: string;
  completedAt?: string;
  error?: string;
};

export type BtwExchange = {
  /** The anchor stays fixed while the current question and answer stream. */
  askedAt?: string;
  history?: BtwTurn[];
  fork?: { providerId: ProviderId; modelId: string; sessionId: string };
  activityCount?: number;
  id: string;
  question: string;
  answer: string;
  status: 'running' | 'done' | 'error';
  createdAt: string;
  completedAt?: string;
  error?: string;
  /** Set when the aside failed because the provider CLI is logged out — renders an Authenticate button. */
  authProviderId?: string;
  /**
   * Id of the transcript message the aside was asked after, so it renders at
   * its chronological spot instead of pinned below the whole transcript.
   * Pre-anchor exchanges (and asides asked on empty threads) fall back to
   * their timestamp when the renderer rebuilds the combined timeline.
   */
  afterMessageId?: string;
  /**
   * Character offset inside a streaming agent-run message at which the aside
   * was asked. Later chunks and tool activity render below the aside even
   * though they belong to the same message.
   */
  contentOffset?: number;
};

/**
 * Codex goal (/goal): a persistent objective the agent pursues autonomously
 * across turns. Owned by codex (~/.codex/goals_1.sqlite, keyed by the
 * thread's codex session id); this is Orion's mirror for the goal chip and
 * /goal status. Updated live from `goal` turn events during goal runs.
 */
export type ThreadGoal = {
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
  tokenBudget?: number | null;
  tokensUsed?: number;
  timeUsedSeconds?: number;
  updatedAt?: number;
};

/**
 * A provider-native subagent (claude Agent/Task tool, codex collaboration
 * spawn, cursor Task tool, grok spawn_subagent) rendered as a read-only child
 * thread. Streamed live from the subagent's on-disk transcript by main.
 */
export type NativeSubagentInfo = {
  /** Provider-side id (claude task_id, codex thread id, cursor agentId, grok child session id). */
  id: string;
  providerId: ProviderId;
  /** Subagent type/role label (Explore, general-purpose, codex nickname role, …). */
  kind?: string;
  model?: string;
  reasoningEffort?: string;
  prompt?: string;
  /** Final output summary, when the provider reports one. */
  summary?: string;
};

export type BotThreadTurn = {
  /** Agent runs the thread had before this turn started. */
  runOffset: number;
  /** Monotonic run-index offset added after transcript edits so `seq` never repeats. */
  seqBase?: number;
  trigger: 'person' | 'ship_button' | 'external';
  changeId?: string;
  surface?: string;
  promptPreview?: string;
  startedAt: string;
  reportedAt?: string;
  reportedSeq?: number;
};

export type ThreadSpawnedBy = {
  /** The paired machine whose agent started it. */
  machineId: string;
  machineName: string;
  /** The thread on that machine whose agent started it. */
  threadId: string;
};

/**
 * Where a thread sits in the sidebar, as paired machines tell each other:
 * when it was settled, snoozed or pinned, or null for not. A key left out is
 * not known (an older machine) or not changed.
 */
export type ThreadSidebarState = {
  settledAt?: string | null;
  snoozedAt?: string | null;
  pinnedAt?: string | null;
};

export type ThreadRemote = {
  /** The paired machine's id (remote control). */
  machineId: string;
  /** Its name when chosen, for the sidebar and the prompt box. */
  machineName: string;
  /** The thread's id on that machine; absent until its first turn starts there. */
  threadId?: string;
  /** The project on that machine the thread runs in. */
  projectId?: string;
  /** Its name there; shown when no project here matches it (filed under No project). */
  projectName?: string;
  /** Started on that machine and listed here from it (not from this machine's prompt box). */
  imported?: boolean;
  /** That machine's path of an attachment → this machine's copy, for showing the mirror. */
  attachmentPaths?: Record<string, string>;
  /**
   * The thread's agent settings as that machine last reported them (model,
   * access, effort). A turn sends only the settings changed here since.
   */
  hostSettings?: Partial<Record<string, string>>;
  /**
   * Setting fields edited locally on this mirror before the host acknowledges
   * them (including fields the host's initial baseline omitted).
   */
  localEditedSettings?: RemoteSettingField[];
  /** Since when its agent waits there on a question or approval (sidebar "Needs you"). */
  needsInputSince?: string;
  /** Its title there when last seen: a rename here stands until it changes there. */
  hostTitle?: string;
  /**
   * Whether it was settled, snoozed or pinned there when last seen. A change
   * there is applied here (remoteSidebarStatePatch); the same on the mirror
   * here is sent there (remote:threadState).
   */
  hostSidebarState?: ThreadSidebarState;
};

export type ThreadDurangoWorkspace = {
  /** A non-default Source destination. Independent of local git and dependency targets. */
  targetBranch?: string;
  baseOid?: string;
  /** `durango-code ws` name, unique per repository. */
  name: string;
  /** Workspace root (a git worktree of `repo`). */
  path: string;
  /** Where the agent runs: the project's directory inside the workspace. */
  workingDir: string;
  /** Base checkout the workspace was created from. */
  repo: string;
  portBase: number;
  portBlock: number;
  createdAt: string;
  /** Optional target scope passed to `durango-code ws new --target …`. */
  targets?: string[];
  /**
   * The agent made this workspace itself during a turn (`durango-code ws new`)
   * instead of the app making it before the first one. The thread's sessions
   * were recorded in the project directory, so its turns keep running there
   * and the agent works in the workspace by path; the app still shows it in
   * the header and cleans it up with the thread.
   */
  adopted?: boolean;
};

export type ThreadLastKnownChange = {
  changeId: string;
  status: 'open' | 'queued' | 'landed' | 'archived' | 'abandoned';
  url?: string | null;
  title?: string | null;
  sourceConfirmed?: boolean;
  updatedAt: string;
};

export type Thread = {
  id: string;
  projectId: string;
  title: string;
  status: 'idle' | 'running' | 'done' | 'error';
  modelId: string;
  accessMode: 'read-only' | 'workspace-write' | 'auto' | 'full-access';
  /** Plan mode applies to Codex turns until toggled off or implemented. */
  codexPlanMode?: boolean;
  codexReasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
  codexServiceTier?: 'default' | 'priority';
  claudeReasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultracode' | 'ultrathink';
  claudeContextWindow?: '200k' | '1m';
  grokReasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  grokServiceTier?: 'default' | 'fast';
  museReasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  antigravityReasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  antigravityOverrides?: AntigravityScopeOverrides;
  openCodeReasoningEffort?: string;
  createdAt: string;
  /** Removed from the sidebar Recent agents list (still listed under its project). */
  hiddenFromRecent?: boolean;
  /** Shown in the sidebar Pinned section (and excluded from Recent agents) while set. */
  pinnedAt?: string;
  /** Set on unpin so the thread surfaces at the top of Recent agents. */
  unpinnedAt?: string;
  /** Set when explicitly surfaced to the top of Recent (e.g. selected from sidebar search). */
  surfacedAt?: string;
  /** Where it was dragged to in Recent and Working (threadLists.ts sidebarV2PlacedRank). */
  recentPlacement?: SidebarPlacement;
  /** Where it was dragged to in Pinned. */
  pinnedPlacement?: SidebarPlacement;
  /**
   * Set when a run finished while the user was looking at something else, and
   * cleared once the thread is opened. Drives the green sidebar dot.
   */
  finishedUnseenAt?: string;
  /**
   * Sidebar v2: snoozed threads leave the list until their run finishes or
   * they need the user (a question, an approval, a failure), then wake up.
   */
  snoozedAt?: string;
  /** Set when a snoozed thread woke; cleared once it is opened. */
  wokeAt?: string;
  wokeReason?: 'finished' | 'attention';
  /** Sidebar v2: settled (archived) threads leave the list until restored or run again. */
  settledAt?: string;
  /** Started by one of the person's bots (its name). */
  startedByBot?: string;
  /** Started by one of the person's bots (its id, stable across renames). */
  startedByBotId?: string;
  /**
   * Originating bot dispatch id (`bottask:…`, `localbot:…`, or cloud dispatch id).
   * Preserved even after `durangoDispatch` is overwritten by a later follow-up.
   */
  startedByBotDispatchId?: string;
  /**
   * Latest non-bot-dispatched turn started in a bot-started thread (Ship button,
   * person typing on desktop/web/phone/remote, or external agent/API): reported
   * back to the starting bot's inbox when it settles and watched for
   * NEEDS THE PERSON / LOOKS STUCK.
   */
  botThreadTurn?: BotThreadTurn;
  /** Earlier unreported non-bot-dispatched turns kept until delivered (queued/offline turns). */
  pendingBotThreadTurns?: BotThreadTurn[];
  /** Monotonic run-index offset bumped when a message edit truncates the transcript so `seq` never repeats. */
  botThreadTurnSeqBase?: number;
  /**
   * Set on threads imported from a Claude Code, Codex, or Antigravity session
   * the user ran outside Orion. The session id doubles as the dedupe key for
   * re-imports. Local sessions resume using agentSessionIds. Hosted ChatGPT
   * copies have no local session and start with pendingResumeContext.
   */
  importedFrom?: {
    providerId: 'claude' | 'codex' | 'antigravity' | 'grok';
    sessionId: string;
    importedAt: string;
    lastSyncedAt?: string;
    syncedMessageCount?: number;
    sourceTurnCount?: number;
    sourceMessageCount?: number;
    sourceUpdatedAt?: string;
  };
  /** Imported but not opened yet: the sidebar shows the source provider's icon until then. */
  importedUnseen?: boolean;
  /**
   * What the shell knows about the transcript (thread-shell.js). Kept current
   * by the store's transcript actions; never stored in the thread file.
   */
  summary: ThreadSummary;
  // Per-provider harness session ids so follow-up turns resume the same
  // conversation (claude --resume, codex exec resume, etc.).
  agentSessionIds?: Partial<Record<ProviderId, string>>;
  /**
   * Providers whose session id was inherited by branching and must be forked
   * (never resumed in place) on this thread's next turn, so runs here don't
   * append to the parent thread's CLI-side conversation. Cleared per provider
   * once the fork reports its own session id.
   */
  pendingForkProviders?: ProviderId[];
  /** Pin a delayed native fork to the transcript visible when the branch was made. */
  codexForkPoint?: { sessionId: string; turnId: string };
  /**
   * Set when the user edited an earlier message: the transcript was cut
   * before it and every provider session dropped (no CLI can rewind its own
   * conversation), so the next turn starts a fresh session and carries the
   * kept conversation as context. Cleared once that turn starts.
   */
  pendingResumeContext?: string;
  /** Thread this one was branched from, if any. */
  branchedFromThreadId?: string;
  /** Driver thread that spawned this one as a subagent, if any. */
  parentThreadId?: string;
  /**
   * Started here by an agent on a paired machine (machine_run_agent): it is
   * that agent's subagent, listed to that machine under its thread there
   * and kept out of Recent here.
   */
  spawnedBy?: ThreadSpawnedBy;
  /** Persisted multi-hop remote delegation depth (threads created/run/steered remotely). */
  remoteHopDepth?: number;
  /** Persisted chain of remote machine ids that delegated work to this thread. */
  remoteOriginChain?: string[];
  /** Set when this thread was handed over to another machine (omitted from remote snapshots). */
  handedOverTo?: { machineName: string; at: string };
  /** Set when this thread is a provider-native subagent's live transcript (read-only). */
  subagent?: NativeSubagentInfo;
  /** Native subagent metadata retained by an editable branch copy. */
  inheritedSubagent?: NativeSubagentInfo;
  /** Latest start, prompt, or exit observed from an embedded terminal. */
  terminalActivityAt?: string;
  /**
   * Pending spawn_subagent call awaiting this thread's result. Persisted so
   * stop/delete/reload can still resolve the driver's blocked tool call;
   * cleared after the first report.
   */
  spawnId?: string;
  /** Follow-ups submitted while a run was in flight; dispatched in order when the run ends. */
  queuedMessages?: QueuedMessage[];
  /** Action acknowledgements waiting for the host to resume the agent. */
  pendingActionCompletions?: ActionCompletion[];
  queuePaused?: boolean;
  /**
   * Things the agent asked the user to do outside the chat (request_user_action),
   * oldest first. While any is pending the thread reads as needing the user and
   * the actions stay pinned above the composer, until the agent or the user
   * resolves them.
   */
  userActions?: UserAction[];
  /**
   * Set when Durango started this thread (Phase 5 dispatch) or sent it a
   * follow-up. The outcome is reported back once that run settles.
   */
  durangoDispatch?: {
    id: string;
    claimAttempt?: number;
    sourceUrl: string | null;
    startedAt: string;
    /** Follow-up: agent runs the thread had before this one (absent = its first run). */
    runOffset?: number;
    /** Identity at runOffset, so editing history cannot retarget a pending Stop. */
    runMessageId?: string;
    /** True when this dispatch continued an existing thread rather than creating it. */
    followUp?: boolean;
    /** Set once the outcome went back to Durango Chat. */
    reportedAt?: string;
    /**
     * The last report's sequence number (`seq` of durangoDispatchOutcome: two
     * per agent run, odd while it still waited). A turn the thread resumes by
     * itself after that, or the end of that wait, reports again.
     * Absent with `reportedAt`: reported by an older build, once.
     */
    reportedSeq?: number;
  };
  /** Codex goal (/goal) this thread is pursuing, if any. Null after /goal clear. */
  goal?: ThreadGoal | null;
  /** Source target for a fresh workspace, retained when this thread needs to recreate it. */
  sourceTarget?: { repoId: string; projectPath: string; branch: string; isDefault?: boolean };
  /**
   * Durango workspace this thread's agents run in, created before its first
   * turn. Branches and subagents share their source thread's workspace, so a
   * resumed or forked session keeps the cwd it was recorded under. `null`
   * means the thread works in its project directory and never gets one.
   */
  durangoWorkspace?: ThreadDurangoWorkspace | null;
  /** An isolated worktree owned by Fleet. Never applied to unrelated threads. */
  fleetWorkingDir?: string;
  /**
   * All Durango workspaces associated with this thread (e.g. parallel subagents
   * or swarm workers created during a turn), deduplicated by path.
   * `durangoWorkspace` remains the primary workspace for backwards compatibility.
   */
  durangoWorkspaces?: ThreadDurangoWorkspace[];
  /** Set when the thread's workspace was removed; its next turn creates a new one. */
  durangoWorkspaceRemovedAt?: string;
  /**
   * Last confirmed Durango Source change owned by this thread (retained across
   * post-land workspace cleanup so terminal statuses like `landed` stay visible
   * for "Settle landed" without assuming missing workspace directories merged).
   */
  lastKnownChange?: ThreadLastKnownChange;
  /**
   * Orion MCP servers this thread attached with @nickname mentions. They load
   * on every turn here (even when switched off in Settings) until detached.
   */
  mcpServerIds?: string[];
  /**
   * Set when the thread's agents run on another machine (remote control):
   * the prompt box sends its turns there and the transcript is a mirror of
   * that machine's copy. Absent = this machine.
   */
  remote?: ThreadRemote;
};

/** One of a paired machine's threads, as remote:listThreads lists it. */
export type RemoteThreadListing = {
  id: string;
  projectId: string;
  title: string;
  status: Thread['status'];
  modelId: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  summary?: ThreadSummary;
  settledAt?: string | null;
  /** Absent from an older machine's listing. */
  snoozedAt?: string | null;
  pinnedAt?: string | null;
  hiddenFromRecent?: boolean;
  startedByBot?: string | null;
  startedByBotId?: string | null;
  settings?: Record<string, string>;
  userActions?: UserAction[];
  waitingOnQuestion?: boolean;
  localProjectId: string | null;
  projectName: string | null;
  /** The thread here whose agent started it there (machine_run_agent): it shows as its subagent. */
  localParentThreadId?: string | null;
  /**
   * A subagent of one of that machine's threads: the parent's id there (not
   * here). It is listed under the parent's mirror, not in the sidebar.
   */
  parentThreadId?: string | null;
  /** A provider-native subagent there (read-only), and its type. */
  subagent?: boolean;
  subagentKind?: string;
};

/**
 * A thread's transcript. The store keeps every thread's shell (`Thread`) but
 * only some transcripts (`transcripts`): the open panes', running threads',
 * recently opened ones' and any with unsaved changes. The rest load from disk
 * on demand (ensureThreadTranscript).
 */
export type ThreadTranscript = {
  messages: Message[];
  /** `/btw` asides answered by session forks; rendered alongside the transcript, never part of it. */
  btwExchanges?: BtwExchange[];
};

/** A thread as stored on disk and exchanged whole: the shell's fields plus the transcript. */
export type ThreadRecord = Omit<Thread, 'summary'> & ThreadTranscript;

/** What the store sends main to persist (thread-storage.js writeThreadsPatch). */
export type ThreadsPatch = {
  version: 2;
  /** Whole threads: shell and transcript. */
  upserts: ThreadRecord[];
  /** Shell-only saves of threads whose transcript isn't loaded; main keeps the stored transcript. */
  shells: Array<Omit<Thread, 'summary'>>;
  deletes: string[];
  order?: string[];
};

export type OpenFileRemote = {
  machineId: string;
  machineName: string;
  hostPath: string;
  /** Local cached copy for binary previews (image/PDF/video) fetched from the host. */
  localPreviewPath?: string;
};

export type OpenFile = {
  /** Exact disk text when the tab first became dirty. Survives unmount and recovery. */
  savedContent?: string;
  preview?: 'binary' | 'large';
  path: string;
  content: string;
  isDirty: boolean;
  /** Changes whenever a clean tab is refreshed from disk, including binary previews. */
  diskRevision?: number;
  /** Set when this tab displays a read-only file fetched from a paired remote machine. */
  remote?: OpenFileRemote;
};

export type ProviderId =
  | 'grok'
  | 'codex'
  | 'claude'
  | 'cursor'
  | 'kimi'
  | 'antigravity'
  | 'fx'
  | 'muse'
  | 'opencode';

export type CodexSettingMode = 'inherit' | 'enabled' | 'disabled';
export type BrowserUseMode = 'disabled' | 'builtin' | 'durango-chrome' | 'extension' | 'auto' | 'dual' | 'mcp';
/** Built-in browser panel, Durango Chrome Extension + built-in, Claude in Chrome (--chrome), or off. */
export type ProviderBrowserMode = 'builtin' | 'durango-chrome' | 'chrome' | 'off';

export type BrowserSettings = {
  /** Open the browser panel when an agent of the focused thread opens a tab. */
  autoOpenPanel: boolean;
  /** Hold built-in browser downloads until the user clicks Save (like Chrome's "Ask where to save"). */
  askBeforeDownload: boolean;
};

// Per-provider harness capabilities, passed through to the CLI invocation.
export type ProviderRuntimeOptions = {
  /** claude: extra tools auto-approved outside Full Access (--allowedTools) */
  allowedTools?: string;
  /** codex: allow network inside the workspace-write sandbox */
  networkAccess?: boolean;
  /** codex: enable the web search tool */
  webSearch?: boolean;
  /** codex: automatic enables notes/searchable history for Astra only */
  codexContextManagementMode?: 'inherit' | 'enabled' | 'disabled' | 'codex';
  /** codex: inherit, enable, or disable local memory use and generation */
  codexMemoryMode?: CodexSettingMode;
  /** codex: inherit, enable, or disable Chronicle integration */
  codexChronicleMode?: CodexSettingMode;
  /** codex: allow or exclude MCP/web/tool-search chats from memory generation */
  codexMemoryExternalContextMode?: CodexSettingMode;
  /** codex: per-Orion personality override */
  codexPersonality?: 'inherit' | 'none' | 'friendly' | 'pragmatic';
  /** codex: additional developer instructions for Orion-launched sessions */
  codexDeveloperInstructions?: string;
  codexAskForApproval?: boolean;
  codexStepSwitching?: boolean;
  codexPromptSuggestions?: boolean;
  promptSuggestions?: boolean;
  /** grok: enable cross-session memory (--experimental-memory) */
  experimentalMemory?: boolean;
  /** legacy claude toggle for Claude in Chrome; `browser: 'chrome'` replaces it */
  chrome?: boolean;
  /** claude: builtin | chrome | off (default builtin); other non-Codex providers: builtin | off */
  browser?: ProviderBrowserMode;
  /** legacy codex browser toggle, retained for migration */
  browserControl?: boolean;
  /** legacy codex opt-in to attach MCP browser control to signed-in Chrome */
  browserAutoConnect?: boolean;
  /** Codex browser preference. Auto picks one extension, dual enables both in the same run. */
  browserUseMode?: BrowserUseMode;
  /** fx: bill models without a connected subscription to Durango usage credits (default on) */
  fxDurangoInference?: boolean;
  /** fx: billed provider tried first when no subscription serves the model */
  fxBilledProvider?: 'durango' | 'gateway';
  /** antigravity: run `agy acp` with `--sandbox` */
  antigravitySandbox?: boolean;
  /** antigravity: named agent passed via `--agent <name>` */
  antigravityAgent?: string;
  /** antigravity: extra directories passed via repeatable `--add-dir <dir>` */
  antigravityAdditionalDirectories?: string[];
  /** antigravity: optional threshold passed via `AGY_CLI_AUTO_COMPACT_OVERRIDE` (number, percentage like '80%', or token shorthand like '800K' / '0.5M') */
  antigravityAutoCompactOverride?: number | string | null;
  /** antigravity: opt-in sync delete of local Antigravity conversation when deleting a Durango thread (default false) */
  antigravitySyncDeleteOnThreadDelete?: boolean;
  /** antigravity: optional disk-usage warning threshold in bytes (null/0 = disabled) */
  antigravityStorageThresholdBytes?: number | null;
  /** any provider: extra CLI flags appended to every run */
  extraArgs?: string;
};

export type ProviderSettings = Record<
  ProviderId,
  { enabled: boolean; options?: ProviderRuntimeOptions }
>;

export type InstructionSnapshot = { revision: number; fields: Record<string, string> };

export type InstructionsSettings = {
  machineInstructions?: string;
  sync?: InstructionSnapshot & { conflicts: string[]; pending?: string[] };
  /** Standing instructions injected into every agent run started from Durango Code. */
  generalInstructions: string;
  /** Standing instructions layered onto every model of a provider (keyed by ProviderId). */
  providerInstructions?: Partial<Record<ProviderId, string>>;
  /** Standing instructions layered onto a specific model (keyed by AgentModel['id']). */
  modelInstructions?: Record<string, string>;
};

export type NotificationSettings = {
  /** Notify when a thread finishes while the user isn't looking at it. */
  enabled: boolean;
  /** Notify when a thread asks a question or needs an approval or action. */
  needsYou: boolean;
  /** Show how many threads need the user on the Dock icon. */
  badge: boolean;
  /** Play the system notification sound. */
  sound: boolean;
};

/**
 * A split the user can get back to from the sidebar. It holds thread ids only —
 * nothing about a thread is copied, so opening a saved view is navigation, and
 * deleting one never touches a transcript.
 */
export type SavedView = {
  id: string;
  /** Derived from the pane titles; refreshed whenever the split changes. */
  name: string;
  /** Panes in display order. Always at least two: one pane isn't a split. */
  threadIds: string[];
  createdAt: string;
  updatedAt: string;
};

export type SplitViewSettings = {
  largeGrid?: boolean;
  /**
   * Record every split into the sidebar's Saved views section as it is formed.
   * Off means splits are never written down: closing one loses it, which is the
   * point — some users don't want a growing list of views they didn't ask for.
   */
  autoSave: boolean;
};

export type TranscriptRecipe = (transcript: ThreadTranscript) => ThreadTranscript;

export type PaneSelection = { selectedThreadId: string | null; paneThreadIds: string[] };
export type PaneUpdate = PaneSelection & Partial<Pick<OrionState, 'savedViews' | 'activeSavedViewId'>>;

export interface OrionState {
  // Tabs
  activeTab: 'agents' | 'code';
  /** Settings replaces the main content, so panes remain mounted in state but are not visible. */
  settingsOpen: boolean;

  // Projects & Threads
  projects: Project[];
  /** The No project pseudo-project, once its scratch directory is known. */
  noProject: Project | null;
  /** Every thread's shell, in stored order. Streaming output never replaces these. */
  threads: Thread[];
  /**
   * Loaded transcripts by thread id (see ThreadTranscript). Read one with
   * `state.transcripts[id]`; load one with ensureThreadTranscript.
   */
  transcripts: Record<string, ThreadTranscript>;
  selectedProjectId: string | null;
  selectedThreadId: string | null;
  /**
   * Threads currently shown in the main view, left-to-right / top-to-bottom.
   * The split view renders one pane per entry and `selectedThreadId` is the
   * focused one — it is always a member of this list, or null when it's empty.
   */
  paneThreadIds: string[];

  /**
   * Unsent composer text and attachments by thread id, so a restart brings
   * them back. Only non-empty drafts are kept. They live here rather than on
   * the thread so typing doesn't churn `threads` (and every transcript save)
   * on each keystroke.
   */
  composerDrafts: Record<string, ComposerDraft>;

  /**
   * Unsent bot prompts by box: a bot's conversation (`bot:<botId>`) or a
   * project page's ask box (`project:<projectId>`). Only non-empty drafts.
   */
  botDrafts: Record<string, BotDraft>;

  // Saved views (splits the user can return to)
  savedViews: SavedView[];
  /**
   * The saved view the on-screen split is currently mirroring, if any. Set by
   * forming or opening a split while auto-save is on; cleared by navigating
   * away, so a view stops following panes the user has moved on from.
   */
  activeSavedViewId: string | null;
  splitViewSettings: SplitViewSettings;

  durangoWorkspaceSettings: DurangoWorkspaceSettings;
  workspaceSyncSettings: WorkspaceSyncSettings;
  durangoSettings: DurangoSettings;
  remoteControlSettings: RemoteControlSettings;
  snapShotSettings: SnapShotSettings;
  desktopControlSettings: DesktopControlSettings;
  deploymentSettings: DeploymentSettings;
  sidebarTab: SidebarTab;
  sidebarV2Settings: SidebarV2Settings;
  sidebarV3Settings: SidebarV3Settings;
  browserSettings: BrowserSettings;
  appearanceSettings: AppearanceSettings;

  // Code tab workspace
  workspacePath: string | null;
  openFiles: OpenFile[];
  activeFilePath: string | null;

  // UI
  expandedProjects: string[];
  providerSettings: ProviderSettings;
  instructionsSettings: InstructionsSettings;
  instructionOwner: string;
  instructionProfiles: Record<string, InstructionsSettings>;
  notificationSettings: NotificationSettings;
  textGenerationSettings: TextGenerationSettings;
  workSummarySettings: WorkSummarySettings;
  onboardingCompleted: boolean;
  durangoCreditsOnRampDismissed: boolean;
  defaultModelId: string | null;
  codexEffortByModel: Record<string, Exclude<Thread['codexReasoningEffort'], 'persistent'>>;
  /** Mask display name, email address, and profile photo across Settings for screen-sharing or streaming. */
  hideAccountDetails: boolean;

  // Actions
  setActiveTab: (tab: 'agents' | 'code') => void;
  setSettingsOpen: (open: boolean) => void;
  setProviderEnabled: (id: ProviderId, enabled: boolean) => void;
  setProviderOptions: (id: ProviderId, options: Partial<ProviderRuntimeOptions>) => void;
  setGeneralInstructions: (text: string) => void;
  setProviderInstructions: (providerId: ProviderId, text: string) => void;
  setModelInstructions: (modelId: string, text: string) => void;
  setNotificationSettings: (updates: Partial<NotificationSettings>) => void;
  setTextGenerationSettings: (updates: Partial<TextGenerationSettings>) => void;
  setWorkSummarySettings: (updates: Partial<WorkSummarySettings>) => void;
  setOnboardingCompleted: (completed: boolean) => void;
  setDurangoCreditsOnRampDismissed: (dismissed: boolean) => void;
  setDefaultModelId: (modelId: string | null) => void;
  rememberCodexEffort: (modelId: string, effort: Thread['codexReasoningEffort']) => void;
  setHideAccountDetails: (value: boolean) => void;
  setThreadAgentSession: (threadId: string, providerId: ProviderId, sessionId: string) => void;

  addProject: (project: Omit<Project, 'id'>) => string; // returns new project id
  setNoProjectPath: (path: string) => void;
  /** Adds imported threads (and the projects created for them) without changing selection. */
  importThreads: (input: { projects: Project[]; threads: ThreadRecord[] }) => void;
  /**
   * Monotonically merges newly added external turns into an existing thread
   * without duplicating messages, creating a duplicate thread, or clobbering
   * composer drafts or user-edited metadata.
   */
  syncImportedThread: (
    threadId: string,
    incoming: {
      providerId: 'claude' | 'codex' | 'antigravity' | 'grok';
      sessionId: string;
      messages: Message[];
      title?: string;
      updatedAt?: string;
      sourceTurnCount?: number;
      sourceMessageCount?: number;
      sourceUpdatedAt?: string;
      expectedAgentSessionId?: string | null;
      expectedImportedSessionId?: string | null;
    }
  ) => {
    addedCount: number;
    updatedCount: number;
    changed: boolean;
    skippedReason?: 'not-found' | 'active-run' | 'binding-changed';
  };
  /**
   * List a paired machine's threads here, like this machine's own: add a
   * mirror for each new one, keep the rest current, and drop the mirrors of
   * threads that machine no longer has. `skip` = mirrors kept current one by
   * one (open or running: useRemoteThreadSync); `dismissed` = that machine's
   * thread ids deleted here.
   */
  syncRemoteMachineThreads: (
    machine: { id: string; name: string },
    listed: RemoteThreadListing[],
    options: { skip: Set<string>; dismissed: Set<string> }
  ) => void;
  removeProject: (id: string) => void;
  renameProject: (id: string, name: string) => void;
  setProjectAntigravityOverrides: (id: string, overrides: AntigravityScopeOverrides | undefined) => void;

  setDurangoWorkspaceSettings: (updates: Partial<DurangoWorkspaceSettings>) => void;
  setWorkspaceSyncSettings: (updates: Partial<WorkspaceSyncSettings>) => void;
  setDurangoSettings: (updates: Partial<DurangoSettings>) => void;
  setRemoteControlSettings: (updates: Partial<RemoteControlSettings>) => void;
  setSnapShotSettings: (updates: Partial<SnapShotSettings>) => void;
  setDesktopControlSettings: (updates: Partial<DesktopControlSettings>) => void;
  setDeploymentSettings: (updates: Partial<DeploymentSettings>) => void;
  setSidebarTab: (tab: SidebarTab) => void;
  setSidebarV2Settings: (updates: Partial<SidebarV2Settings>) => void;
  setSidebarV3Settings: (updates: Partial<SidebarV3Settings>) => void;
  setAppearanceSettings: (updates: Partial<AppearanceSettings>) => void;

  createThread: (
    projectId: string,
    title?: string,
    options?: {
      parentThreadId?: string;
      modelId?: string;
      hiddenFromRecent?: boolean;
      spawnId?: string;
      accessMode?: Thread['accessMode'];
      subagent?: NativeSubagentInfo;
      /** Durango workspace to work in; defaults to the parent thread's. `null` opts out. */
      durangoWorkspace?: ThreadDurangoWorkspace | null;
      /** false = don't switch the UI to the new thread (background spawns). */
      select?: boolean;
      fleetWorkingDir?: string;
      /** Started by an agent on a paired machine (machine_run_agent). */
      spawnedBy?: ThreadSpawnedBy;
      /** Persisted remote multi-hop delegation depth. */
      remoteHopDepth?: number;
      /** Persisted remote multi-hop origin chain. */
      remoteOriginChain?: string[];
    }
  ) => string; // returns new thread id
  /**
   * Copies a thread (and its settled subagents) into a new one. Loads the
   * transcripts it copies first; resolves to the new thread id.
   */
  branchThread: (sourceThreadId: string, options?: { select?: boolean; btwId?: string }) => Promise<string | null>;
  selectProject: (id: string | null) => void;
  selectThread: (id: string | null) => void;
  /** Add a thread as an extra pane beside the ones already open, and focus it. */
  openThreadInSplit: (id: string) => void;
  /** Remove a pane from the split; the thread itself is untouched. */
  closeThreadPane: (id: string) => void;
  /** Keep only this pane open and close all other split panes. */
  maximizeThreadPane: (id: string) => void;
  /** Restore a saved split into the main view. Copies nothing. */
  openSavedView: (id: string) => void;
  /** Forget a saved view. Its threads are untouched. */
  deleteSavedView: (id: string) => void;
  setSplitViewSettings: (updates: Partial<SplitViewSettings>) => void;
  setBrowserSettings: (updates: Partial<BrowserSettings>) => void;
  updateThread: (id: string, updates: Partial<Omit<Thread, 'id' | 'summary'>>) => void;
  /** Saves the spots threads were dragged to in the sidebar. */
  placeSidebarThreads: (
    field: 'recentPlacement' | 'pinnedPlacement',
    placements: ReadonlyMap<string, SidebarPlacement>
  ) => void;
  /**
   * Replace a thread's transcript with `recipe(transcript)`. When it isn't
   * loaded the change waits for it (loading it now), so it is never lost.
   */
  updateThreadTranscript: (threadId: string, recipe: (transcript: ThreadTranscript) => ThreadTranscript) => void;
  /** Remember (or, when empty, forget) a thread's unsent composer draft. */
  setComposerDraft: (threadId: string, draft: ComposerDraft) => void;
  /** Remember (or, when empty, forget) an unsent bot prompt. */
  setBotDraft: (key: string, draft: BotDraft) => void;
  deleteThread: (id: string) => void;
  /** `id` keeps a placeholder's id (a composer send shown before it started). */
  addMessageToThread: (threadId: string, message: Omit<Message, 'id' | 'ts'> & { id?: string }) => string;
  appendToThreadMessage: (threadId: string, messageId: string, chunk: string) => void;
  updateThreadMessage: (
    threadId: string,
    messageId: string,
    updates: Partial<Omit<Message, 'id'>>
  ) => void;
  addActivityToThreadMessage: (
    threadId: string,
    messageId: string,
    activity: Omit<AgentActivity, 'id' | 'ts'>
  ) => void;
  /**
   * A run that ended successfully has finished whatever task it was on, even
   * when the agent skipped the final checklist update — flip lingering
   * in-progress plan entries to completed so the widget can't spin forever.
   */
  completeInProgressPlanEntries: (threadId: string, messageId: string) => void;
  queueMessageToThread: (threadId: string, message: Omit<QueuedMessage, 'id'>) => string;
  removeQueuedThreadMessage: (threadId: string, messageId: string) => void;
  addBtwExchange: (threadId: string, question: string) => string;
  appendToBtwExchange: (threadId: string, exchangeId: string, chunk: string) => void;
  updateBtwExchange: (
    threadId: string,
    exchangeId: string,
    updates: Partial<Omit<BtwExchange, 'id'>>
  ) => void;
  removeBtwExchange: (threadId: string, exchangeId: string) => void;

  toggleProjectExpanded: (id: string) => void;

  setWorkspacePath: (path: string | null) => void;

  openFile: (path: string, content: string, options?: { remote?: OpenFileRemote; preview?: OpenFile["preview"] }) => void;
  closeFile: (path: string) => void;
  setActiveFile: (path: string) => void;
  updateOpenFileContent: (path: string, content: string) => void;
  markFileSaved: (path: string, content?: string, latest?: string) => void;
  refreshOpenFileFromDisk: (path: string, content?: string, preview?: OpenFile["preview"]) => void;
  closeAllFiles: () => void;
}

export type OrionSliceCreator<Slice> = StateCreator<OrionState, [], [], Slice>;
