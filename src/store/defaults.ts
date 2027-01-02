import {
  sameThreadSummary,
  summarizeThreadMessages,
  threadShellOf,
  withSubagentDetails,
  type ThreadSummary,
} from '../thread-shell.js';
import { defaultWorkspaceSyncConsentSettings } from '../app/workspaceSyncConsent';
import {
  APPEARANCE_SETTINGS_VERSION,
  BASE_UI_ZOOM_FACTOR,
  DEFAULT_UI_SCALE,
  migrateAppearanceSettings,
  UI_SCALE_OPTIONS,
  zoomFactorForUiScale,
} from '../shared/ui-scale';
import type {
  AntigravityScopeOverrides,
  AppearanceSettings,
  BotNotificationPrefs,
  BrowserSettings,
  DeploymentSettings,
  DesktopControlScopeMode,
  DesktopControlSettings,
  DesktopControlToolLoading,
  DurangoBotAllowedProvidersSetting,
  DurangoBotsSettings,
  DurangoChatInferenceAllowedProvidersSetting,
  DurangoChatInferenceSettings,
  DurangoDeployWatcherSettings,
  DurangoDispatchSettings,
  DurangoSettings,
  DurangoWorkspaceSettings,
  InstructionsSettings,
  Message,
  NotificationSettings,
  OrionState,
  PaneSelection,
  PaneUpdate,
  Project,
  ProviderSettings,
  RemoteControlSettings,
  RemoteThreadListing,
  SavedView,
  SidebarTab,
  SidebarV2Settings,
  SidebarV3Settings,
  SnapShotSettings,
  SplitViewSettings,
  TextGenerationSettings,
  Thread,
  ThreadRecord,
  ThreadSidebarState,
  ThreadTranscript,
  UserAction,
  WorkspaceSyncSettings,
} from './types';

export const normalizeAntigravityScopeOverrides = (
  overrides: AntigravityScopeOverrides | undefined | null
): AntigravityScopeOverrides | undefined => {
  if (!overrides || typeof overrides !== 'object') return undefined;
  const hasAgent = typeof overrides.agent === 'string';
  const dirs = Array.isArray(overrides.additionalDirectories)
    ? [...new Set(overrides.additionalDirectories.map((dir) => String(dir).trim()).filter(Boolean))]
    : [];
  const replace = overrides.replaceAdditionalDirectories === true;
  if (!hasAgent && dirs.length === 0 && !replace) return undefined;
  return {
    ...(hasAgent ? { agent: overrides.agent!.trim() } : {}),
    ...(dirs.length > 0 ? { additionalDirectories: dirs } : {}),
    ...(replace ? { replaceAdditionalDirectories: true } : {}),
  };
};

/**
 * Pseudo-project for agents started with "No project" selected (a plain chat,
 * not tied to a repository). It is never stored in `projects`, so project
 * lists and repository controls don't see it; threads reference it by
 * id and run in an Orion-owned scratch directory (`noProject.path`).
 */
export const NO_PROJECT_ID = 'orion:no-project';
export const NO_PROJECT_NAME = 'No project';
export const isNoProjectId = (id: string | null | undefined) => id === NO_PROJECT_ID;

/** Looks up a thread's project, resolving the No project pseudo-project too. */
export const findProjectById = (
  state: { projects: Project[]; noProject: Project | null },
  id: string | null | undefined
): Project | undefined => {
  if (!id) return undefined;
  if (id === NO_PROJECT_ID) return state.noProject ?? undefined;
  return state.projects.find((project) => project.id === id);
};

export const defaultTextGenerationSettings: TextGenerationSettings = {
  modelId: null,
  reasoningEffort: null,
};

export const defaultDeploymentSettings: DeploymentSettings = {
  agentModelId: null,
  reasoningEffort: null,
  preferAgentDeploys: false,
};

export const SIDEBAR_TABS: readonly SidebarTab[] = ['threads', 'bots'];

/**
 * The tab a stored profile opens on: the one it saved, else Bots for a store
 * from when Bots was the "Sidebar v3" switch in Settings → Experimental and
 * it was on, else Threads.
 */
export const sidebarTabFromPersisted = (persisted: unknown): SidebarTab => {
  const state = (persisted ?? {}) as { sidebarTab?: unknown; sidebarV3Settings?: { enabled?: unknown } };
  if (SIDEBAR_TABS.includes(state.sidebarTab as SidebarTab)) return state.sidebarTab as SidebarTab;
  return state.sidebarV3Settings?.enabled === true ? 'bots' : 'threads';
};

export const defaultSidebarV3Settings: SidebarV3Settings = { selectedBotId: null };

/** Drops the switches Settings → Experimental used to hold from a stored value. */
export const withoutSidebarSwitch = <T extends object>(value: T | undefined): Omit<T, 'enabled' | 'version'> => {
  const { enabled: _enabled, version: _version, ...rest } = (value ?? {}) as T & {
    enabled?: unknown;
    version?: unknown;
  };
  return rest;
};

export { BASE_UI_ZOOM_FACTOR, migrateAppearanceSettings, UI_SCALE_OPTIONS, zoomFactorForUiScale };

export const defaultAppearanceSettings: AppearanceSettings = {
  uiScale: DEFAULT_UI_SCALE,
  version: APPEARANCE_SETTINGS_VERSION,
};

export const defaultSidebarV2Settings: SidebarV2Settings = {
  views: { pinned: false, working: false, recent: true, snoozed: false, settled: false },
};

/**
 * Settles every thread sidebar v2 would list (not pinned, snoozed, settled or
 * running), as if the user had clicked Settle on each.
 */
export const settleThreadsForSidebarV2 = (threads: Thread[], at: string): Thread[] =>
  threads.map((thread) =>
    thread.pinnedAt || thread.snoozedAt || thread.settledAt || thread.surfacedAt || thread.status === 'running'
      ? thread
      : { ...thread, settledAt: at, wokeAt: undefined, wokeReason: undefined, finishedUnseenAt: undefined }
  );

export const defaultDurangoWorkspaceSettings: DurangoWorkspaceSettings = {
  enabled: false,
  version: 2,
};

export const defaultWorkspaceSyncSettings: WorkspaceSyncSettings = {
  ...defaultWorkspaceSyncConsentSettings,
};

export const defaultDurangoBotAllowedProviders: DurangoBotAllowedProvidersSetting = {
  claude: true,
  codex: true,
  antigravity: true,
  grok: true,
  muse: true,
};

const resolvedLocalTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};

export const defaultBotNotificationPrefs: BotNotificationPrefs = {
  quietHoursEnabled: false,
  quietStart: '22:00',
  quietEnd: '08:00',
  timeZone: resolvedLocalTimeZone(),
  dndEnabled: false,
  dndUntil: null,
  digestEnabled: false,
  digestIntervalMinutes: 60,
  urgentBreakthrough: true,
};

export const defaultDurangoBotsSettings: DurangoBotsSettings = {
  enabled: true,
  accessMode: 'full-access',
  allowedBotProviders: { ...defaultDurangoBotAllowedProviders },
  unattendedLocalTriggers: false,
  notificationPrefs: { ...defaultBotNotificationPrefs },
};

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export const mergeBotNotificationPrefs = (value: unknown): BotNotificationPrefs => {
  const input = (value && typeof value === 'object' ? value : {}) as Partial<BotNotificationPrefs>;
  const interval = Number(input.digestIntervalMinutes);
  const dndUntil = typeof input.dndUntil === 'number' && Number.isFinite(input.dndUntil) ? input.dndUntil : null;
  return {
    quietHoursEnabled: input.quietHoursEnabled === true,
    quietStart: typeof input.quietStart === 'string' && HHMM_RE.test(input.quietStart) ? input.quietStart : defaultBotNotificationPrefs.quietStart,
    quietEnd: typeof input.quietEnd === 'string' && HHMM_RE.test(input.quietEnd) ? input.quietEnd : defaultBotNotificationPrefs.quietEnd,
    timeZone: typeof input.timeZone === 'string' && input.timeZone.trim() ? input.timeZone.trim().slice(0, 64) : resolvedLocalTimeZone(),
    dndEnabled: input.dndEnabled === true,
    dndUntil,
    digestEnabled: input.digestEnabled === true,
    digestIntervalMinutes: Number.isFinite(interval) && interval >= 5 && interval <= 1440 ? Math.round(interval) : defaultBotNotificationPrefs.digestIntervalMinutes,
    urgentBreakthrough: input.urgentBreakthrough !== false,
  };
};

export const mergeDurangoBotsSettings = (value: unknown): DurangoBotsSettings => {
  const input = (value && typeof value === 'object' ? value : {}) as Partial<DurangoBotsSettings>;
  const rawProviders = (input.allowedBotProviders && typeof input.allowedBotProviders === 'object'
    ? input.allowedBotProviders
    : {}) as Partial<DurangoBotAllowedProvidersSetting>;
  return {
    enabled: input.enabled !== false,
    accessMode:
      input.accessMode === 'read-only' || input.accessMode === 'workspace-write' || input.accessMode === 'full-access'
        ? input.accessMode
        : defaultDurangoBotsSettings.accessMode,
    allowedBotProviders: {
      claude: rawProviders.claude !== false,
      codex: rawProviders.codex !== false,
      antigravity: rawProviders.antigravity !== false,
      grok: rawProviders.grok !== false,
      muse: rawProviders.muse !== false,
    },
    unattendedLocalTriggers: input.unattendedLocalTriggers === true,
    notificationPrefs: mergeBotNotificationPrefs(input.notificationPrefs),
  };
};

export const defaultDurangoDeployWatcherSettings: DurangoDeployWatcherSettings = {
  enabled: false,
};

export const defaultDurangoDispatchSettings: DurangoDispatchSettings = {
  enabled: false,
  allowedProjectIds: null,
  accessMode: 'read-only',
  modelId: null,
  maxRunning: null,
};

export const defaultDurangoChatInferenceAllowedProviders: DurangoChatInferenceAllowedProvidersSetting = {
  codex: true,
  claude: true,
  antigravity: true,
  grok: true,
  muse: true,
};

export const defaultDurangoChatInferenceSettings: DurangoChatInferenceSettings = {
  enabled: false,
  accessMode: 'full-access',
  allowedProviders: { ...defaultDurangoChatInferenceAllowedProviders },
};

export const mergeDurangoChatInferenceSettings = (value: unknown): DurangoChatInferenceSettings => {
  const input = (value && typeof value === 'object' ? value : {}) as Partial<DurangoChatInferenceSettings>;
  const rawProviders = (input.allowedProviders && typeof input.allowedProviders === 'object'
    ? input.allowedProviders
    : {}) as Partial<DurangoChatInferenceAllowedProvidersSetting>;
  const accessMode =
    input.accessMode === 'read-only' || input.accessMode === 'workspace-write' || input.accessMode === 'full-access'
      ? input.accessMode
      : 'full-access';
  return {
    enabled: input.enabled === true,
    accessMode,
    allowedProviders: {
      codex: rawProviders.codex !== false,
      claude: rawProviders.claude !== false,
      antigravity: rawProviders.antigravity !== false,
      grok: rawProviders.grok !== false,
      muse: rawProviders.muse !== false,
    },
  };
};

export const defaultDurangoSettings: DurangoSettings = {
  includeProfileMemory: false,
  dispatch: defaultDurangoDispatchSettings,
  deployWatcher: defaultDurangoDeployWatcherSettings,
  chatInference: defaultDurangoChatInferenceSettings,
};

export const defaultSnapShotSettings: SnapShotSettings = {
  enabled: false,
  includeAppText: true,
  shortcut: { kind: 'modifier-pair', modifier: 'shift' },
  sound: true,
};

/** Persisted (possibly older or hand-edited) SnapShot settings over the defaults. */
export const mergeSnapShotSettings = (value: unknown): SnapShotSettings => {
  const input = (value && typeof value === 'object' ? value : {}) as Partial<SnapShotSettings>;
  const shortcut = input.shortcut as Partial<{ kind: string; accelerator: unknown }> | undefined;
  return {
    enabled: input.enabled === true,
    includeAppText: input.includeAppText !== false,
    shortcut:
      shortcut?.kind === 'accelerator' && typeof shortcut.accelerator === 'string' && shortcut.accelerator
        ? { kind: 'accelerator', accelerator: shortcut.accelerator }
        : defaultSnapShotSettings.shortcut,
    sound: input.sound !== false,
  };
};

export const defaultDesktopControlSettings: DesktopControlSettings = {
  enabled: false,
  scopeMode: 'all',
  allowedApps: [],
  showHud: true,
  pauseOnTakeover: true,
  toolLoading: 'auto',
};

/** Persisted Desktop Control settings over the defaults. */
export const mergeDesktopControlSettings = (value: unknown): DesktopControlSettings => {
  const input = (value && typeof value === 'object' ? value : {}) as Partial<DesktopControlSettings>;
  const scopeMode: DesktopControlScopeMode = input.scopeMode === 'allowed-apps' ? 'allowed-apps' : 'all';
  const toolLoading: DesktopControlToolLoading = input.toolLoading === 'on-demand' ? 'on-demand' : 'auto';
  const seen = new Set<string>();
  const allowedApps: string[] = [];
  if (Array.isArray(input.allowedApps)) {
    for (const item of input.allowedApps) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      allowedApps.push(trimmed);
    }
  }
  return {
    enabled: input.enabled === true,
    scopeMode,
    allowedApps,
    showHud: input.showHud !== false,
    pauseOnTakeover: input.pauseOnTakeover !== false,
    toolLoading,
  };
};

export const defaultRemoteControlSettings: RemoteControlSettings = {
  enabled: false,
  allowIncoming: false,
  port: 47615,
  connectionMode: 'direct',
  fleet: { enabled: false, machines: {} },
};

export const defaultBrowserSettings: BrowserSettings = {
  autoOpenPanel: true,
  askBeforeDownload: true,
};

export const defaultProviderSettings: ProviderSettings = {
  grok: { enabled: true },
  codex: { enabled: true },
  claude: { enabled: true },
  cursor: { enabled: true },
  kimi: { enabled: true },
  antigravity: { enabled: true },
  fx: { enabled: true },
  muse: { enabled: true },
  opencode: { enabled: true },
};

export const defaultInstructionsSettings: InstructionsSettings = {
  generalInstructions: '',
  providerInstructions: {},
  modelInstructions: {},
};

export const defaultNotificationSettings: NotificationSettings = {
  enabled: true,
  needsYou: true,
  badge: true,
  sound: true,
};

// Apply the preference only to additions. Existing or saved views must
// survive turning the larger layout off.
export const MAX_THREAD_PANES = 9;
export const paneLimit = (settings?: SplitViewSettings) => settings?.largeGrid === true ? MAX_THREAD_PANES : 6;

export const defaultSplitViewSettings: SplitViewSettings = {
  autoSave: true,
};

// ---------------------------------------------------------------------------
// Remote sidebar / mirror helpers

export const THREAD_SIDEBAR_STATE_KEYS = ['settledAt', 'snoozedAt', 'pinnedAt'] as const;

/** The sidebar state a thread itself has (what a mirror sends its machine). */
export const threadSidebarStateOf = (
  thread: Pick<Thread, 'settledAt' | 'snoozedAt' | 'pinnedAt'>,
  keys: readonly (typeof THREAD_SIDEBAR_STATE_KEYS)[number][] = THREAD_SIDEBAR_STATE_KEYS
): ThreadSidebarState => Object.fromEntries(keys.map((key) => [key, thread[key] || null]));

/**
 * What a mirror takes from its machine (a listing, or a refresh of the
 * thread): each of settle, snooze and pin that changed there since it was
 * last seen. Every report is recorded, an out-of-date one too, so the next
 * report puts right whatever an out-of-date one changed. The first report of
 * a key only records it, so a mirror filed differently before both machines
 * shared this keeps its place until one of them changes it.
 */
export const remoteSidebarStatePatch = (
  current: Pick<Thread, 'settledAt' | 'snoozedAt' | 'pinnedAt' | 'remote'>,
  entry: Partial<Record<(typeof THREAD_SIDEBAR_STATE_KEYS)[number], unknown>>
): { patch: Partial<Thread>; hostSidebarState?: ThreadSidebarState } => {
  const known = current.remote?.hostSidebarState;
  const seen: ThreadSidebarState = { ...known };
  const patch: Partial<Thread> = {};
  let changed = false;
  for (const key of THREAD_SIDEBAR_STATE_KEYS) {
    if (!(key in entry)) continue;
    const value = typeof entry[key] === 'string' && entry[key] ? (entry[key] as string) : null;
    if (known && key in known && known[key] === value) continue;
    seen[key] = value;
    changed = true;
    // Never seen before: recorded, not applied.
    if (!known || !(key in known)) continue;
    // Even when this mirror has it already: the caller applies the patch
    // after the run's own updates, which may undo it here (a run that ended
    // wakes a snoozed thread; one that started restores a settled one) while
    // that machine took it after those.
    patch[key] = value ?? undefined;
  }
  // The same side effects as doing it here (App's settle, snooze, unpin).
  if (patch.settledAt) {
    Object.assign(patch, {
      snoozedAt: undefined,
      wokeAt: undefined,
      wokeReason: undefined,
      finishedUnseenAt: undefined,
      surfacedAt: undefined,
    });
  } else if (patch.snoozedAt) {
    Object.assign(patch, { wokeAt: undefined, wokeReason: undefined });
  }
  if ('pinnedAt' in patch && !patch.pinnedAt && current.pinnedAt) {
    Object.assign(patch, { unpinnedAt: new Date().toISOString(), hiddenFromRecent: false });
  }
  return changed ? { patch, hostSidebarState: seen } : { patch };
};

/** What the other machine says the thread waits on the user for, as a mirror patch. */
export const remoteAttentionPatch = (
  current: Pick<Thread, 'userActions' | 'remote'>,
  userActions: UserAction[] | undefined,
  waitingOnQuestion: boolean
): Partial<Thread> => {
  const patch: Partial<Thread> = {};
  const next = userActions && userActions.length > 0 ? userActions : undefined;
  if (JSON.stringify(next ?? null) !== JSON.stringify(current.userActions ?? null)) patch.userActions = next;
  const since = current.remote?.needsInputSince;
  if (waitingOnQuestion !== Boolean(since) && current.remote) {
    patch.remote = { ...current.remote, needsInputSince: waitingOnQuestion ? new Date().toISOString() : undefined };
  }
  return patch;
};

export const REMOTE_SETTING_KEYS = [
  'accessMode',
  'codexReasoningEffort',
  'codexServiceTier',
  'claudeReasoningEffort',
  'claudeContextWindow',
  'grokReasoningEffort',
  'grokServiceTier',
  'museReasoningEffort',
  'antigravityReasoningEffort',
  'openCodeReasoningEffort',
] as const;

// Whether that machine listed the thread's full summary. An older host, or
// one whose listing was too large to send whole (fitSnapshot), gives only its
// message count and last activity time.
export const hasListedSummary = (entry: RemoteThreadListing) =>
  Boolean(entry.summary && typeof entry.summary === 'object' && Number.isSafeInteger(entry.summary.messageCount));

export const remoteListingSummary = (entry: RemoteThreadListing): ThreadSummary => {
  if (hasListedSummary(entry)) return entry.summary!;
  // An older host lists counts and times only.
  return {
    ...summarizeThreadMessages([]),
    messageCount: entry.messageCount,
    lastMessage: entry.updatedAt ? { id: `remote:${entry.id}`, role: 'agent', ts: entry.updatedAt } : null,
    hasUserMessage: entry.messageCount > 0,
  };
};

// Whether summary `a` is of a later point in the thread than `b`: more
// messages, or a newer last message (sent or completed).
export const summaryAhead = (a: ThreadSummary, b: ThreadSummary) => {
  if (a.messageCount !== b.messageCount) return a.messageCount > b.messageCount;
  const at = (summary: ThreadSummary) =>
    Math.max(Date.parse(summary.lastMessage?.ts ?? '') || 0, Date.parse(summary.lastMessage?.completedAt ?? '') || 0);
  return at(a) > at(b);
};

// The id there of the thread `entry` is a subagent of, if any.
export const remoteListingParentOf = (entry: RemoteThreadListing): string | null =>
  typeof entry.parentThreadId === 'string' && entry.parentThreadId && entry.parentThreadId !== entry.id
    ? entry.parentThreadId
    : null;

/**
 * A machine's listing with each thread after the thread it is a subagent of
 * (subagents can have subagents), so a parent's mirror exists before its
 * subagents are filed under it. Subagents of threads not in the listing (or
 * in a cycle) come last.
 */
export const remoteListingParentsFirst = (listed: RemoteThreadListing[]): RemoteThreadListing[] => {
  const valid = listed.filter((entry) => entry && typeof entry.id === 'string');
  const ordered: RemoteThreadListing[] = [];
  const placed = new Set<string>();
  let pending = valid;
  for (;;) {
    const next: RemoteThreadListing[] = [];
    for (const entry of pending) {
      const parentId = remoteListingParentOf(entry);
      if (!parentId || placed.has(parentId)) {
        ordered.push(entry);
        placed.add(entry.id);
      } else next.push(entry);
    }
    if (next.length === 0 || next.length === pending.length) return [...ordered, ...next];
    pending = next;
  }
};

/**
 * The summary a listing gives a mirror here, or null to keep its own. A full
 * summary from that machine always counts. A count-and-time one only once
 * that machine has moved on, and it keeps the worked time and last run this
 * machine already knows (it has none of its own).
 */
export const listedMirrorSummary = (entry: RemoteThreadListing, current: ThreadSummary): ThreadSummary | null => {
  const listed = remoteListingSummary(entry);
  if (hasListedSummary(entry)) return sameThreadSummary(listed, current) ? null : listed;
  if (listed.messageCount === current.messageCount && !summaryAhead(listed, current)) return null;
  return {
    ...listed,
    agentRunCount: Math.max(listed.agentRunCount, current.agentRunCount),
    lastAgentRun: current.lastAgentRun,
    workedMs: current.workedMs,
  };
};

// ---------------------------------------------------------------------------
// Shells, records, indexing, panes, and saved-view helpers

export const isAgentsPanelVisible = (state: {
  activeTab: 'agents' | 'code';
  settingsOpen: boolean;
}) => state.activeTab === 'agents' && !state.settingsOpen;

/**
 * A thread with `updates` applied, plus what a change of status brings with
 * it. Every status change goes through here (updateThread, and the listings
 * of threads that run on another machine), so a run that ends wakes and flags
 * a thread the same way wherever it ran.
 */
export const withThreadUpdates = (
  state: { activeTab: 'agents' | 'code'; settingsOpen: boolean; paneThreadIds: string[] },
  t: Thread,
  updates: Partial<Thread>
): Thread => {
  const next = { ...t, ...updates };
  if (next.projectId !== t.projectId || next.remote) delete next.sourceTarget;
  if (!updates.status || updates.status === t.status) return next;
  const onScreen = isAgentsPanelVisible(state) && state.paneThreadIds.includes(t.id);
  // A run that ends while the user is elsewhere leaves a dot in the sidebar
  // until the thread is opened; starting a new run (or finishing one in the
  // open thread) clears it again. Only a run that ran to completion counts —
  // a stop (-> idle) was deliberate, so it needs no follow-up marker.
  const ranToEnd = t.status === 'running' && (updates.status === 'done' || updates.status === 'error');
  next.finishedUnseenAt = ranToEnd && !onScreen ? new Date().toISOString() : undefined;
  // A snoozed thread wakes when its run ends: finished, or (on a failure)
  // needing the user. A stop was deliberate and keeps it snoozed. Questions
  // and approvals wake it too (App).
  if (t.snoozedAt && !('snoozedAt' in updates) && ranToEnd) {
    next.snoozedAt = undefined;
    // Already on screen: nothing to flag, it just rejoins the list.
    if (!onScreen) {
      next.wokeAt = new Date().toISOString();
      next.wokeReason = updates.status === 'error' ? 'attention' : 'finished';
    }
  }
  // New work in a settled thread brings it back to the sidebar.
  if (t.settledAt && updates.status === 'running' && !('settledAt' in updates)) {
    next.settledAt = undefined;
  }
  return next;
};

/** The transcript part of a stored thread. */
export const transcriptOfRecord = (record: Pick<ThreadRecord, 'messages' | 'btwExchanges'>): ThreadTranscript => {
  const messages = Array.isArray(record.messages) ? record.messages : [];
  return Array.isArray(record.btwExchanges) ? { messages, btwExchanges: record.btwExchanges } : { messages };
};

/** The shell of a stored thread, with its summary computed from the transcript. */
export const shellOfRecord = (record: ThreadRecord): Thread =>
  ({ ...threadShellOf(record), summary: summarizeThreadMessages(record.messages) }) as Thread;

/** `shell` with the subagent details its light manifest copy left out, from the stored thread. */
export const withStoredSubagentDetails = (shell: Thread, record: ThreadRecord): Thread => {
  let next = shell;
  if (next.subagent) {
    const subagent = withSubagentDetails(next.subagent, record.subagent);
    if (subagent !== next.subagent) next = { ...next, subagent };
  }
  if (next.inheritedSubagent) {
    const inheritedSubagent = withSubagentDetails(next.inheritedSubagent, record.inheritedSubagent);
    if (inheritedSubagent !== next.inheritedSubagent) next = { ...next, inheritedSubagent };
  }
  return next;
};

/** A whole thread from its shell and transcript (what main stores). */
export const threadRecordOf = (shell: Thread, transcript: ThreadTranscript): ThreadRecord => {
  const { summary: _summary, ...fields } = shell;
  return {
    ...fields,
    messages: transcript.messages,
    ...(transcript.btwExchanges ? { btwExchanges: transcript.btwExchanges } : {}),
  };
};

// Thread lookups by id, built once per `threads` array (which only changes
// when a shell does), so per-update selectors don't scan every thread.
const threadIndexCache = new WeakMap<Thread[], Map<string, number>>();
export const threadIndexById = (threads: Thread[]) => {
  let index = threadIndexCache.get(threads);
  if (!index) {
    index = new Map();
    for (let i = 0; i < threads.length; i += 1) index.set(threads[i].id, i);
    threadIndexCache.set(threads, index);
  }
  return index;
};

/** The thread with this id, in O(1) for a `threads` array already looked up once. */
export const findThread = (threads: Thread[], id: string | null | undefined): Thread | undefined => {
  if (!id) return undefined;
  const index = threadIndexById(threads).get(id);
  return index === undefined ? undefined : threads[index];
};

export const replaceThreadAt = (threads: Thread[], index: number, thread: Thread) => {
  const next = threads.slice();
  next[index] = thread;
  // The ids and positions are unchanged: reuse the index.
  const index_ = threadIndexCache.get(threads);
  if (index_) threadIndexCache.set(next, index_);
  return next;
};

export const mapMessage = (
  transcript: ThreadTranscript,
  messageId: string,
  update: (message: Message) => Message
): ThreadTranscript => {
  // Streaming chunks and live tool updates target the tail message almost always;
  // scanning backwards makes the hot path O(1).
  let index = -1;
  for (let i = transcript.messages.length - 1; i >= 0; i -= 1) {
    if (transcript.messages[i].id === messageId) {
      index = i;
      break;
    }
  }
  if (index === -1) return transcript;
  const current = transcript.messages[index];
  const next = update(current);
  if (next === current) return transcript;
  const messages = transcript.messages.slice();
  messages[index] = next;
  return { ...transcript, messages };
};

// Message fields the shell summary reads; other updates skip recomputing it.
export const SUMMARY_MESSAGE_FIELDS = new Set([
  'status',
  'completedAt',
  'startedAt',
  'ts',
  'kind',
  'role',
  'stats',
  'statusText',
  'steer',
]);

// Opening a thread already on screen just moves focus to its pane. Opening any
// other thread leaves the split behind and shows that thread alone: clicking a
// thread means "show me this thread", and a split the user can neither grow by
// browsing nor step out of would be a trap. The split isn't lost — its Saved
// views entry puts it back in one click. Extra panes only arrive by drag
// (openThreadInSplit).
export const panesForSelection = (
  state: Pick<OrionState, 'selectedThreadId' | 'paneThreadIds'>,
  id: string | null
): { selectedThreadId: string | null; paneThreadIds: string[] } => {
  if (!id) return { selectedThreadId: null, paneThreadIds: [] };
  if (state.paneThreadIds.includes(id)) {
    return { selectedThreadId: id, paneThreadIds: state.paneThreadIds };
  }
  return { selectedThreadId: id, paneThreadIds: [id] };
};

// Dropping a thread out of the split (closed, deleted, its project removed)
// hands focus to the pane that slid into its place, so the main view is never
// left blank while other panes are still open.
export const panesAfterRemoval = (
  state: Pick<OrionState, 'selectedThreadId' | 'paneThreadIds'>,
  removed: (id: string) => boolean
): { selectedThreadId: string | null; paneThreadIds: string[] } => {
  const paneThreadIds = state.paneThreadIds.filter((id) => !removed(id));
  if (state.selectedThreadId && paneThreadIds.includes(state.selectedThreadId)) {
    return { selectedThreadId: state.selectedThreadId, paneThreadIds };
  }
  const previousIndex = state.selectedThreadId
    ? state.paneThreadIds.indexOf(state.selectedThreadId)
    : 0;
  const fallback = paneThreadIds[Math.min(Math.max(previousIndex, 0), paneThreadIds.length - 1)];
  return { selectedThreadId: fallback ?? null, paneThreadIds };
};

// A saved view is labelled by what's in it, so the sidebar reads as the panes
// do rather than as "Split view 3".
export const savedViewName = (threads: Thread[], threadIds: string[]): string => {
  const titles = threadIds.map(
    (id) => threads.find((thread) => thread.id === id)?.title ?? 'Untitled'
  );
  if (titles.length <= 2) return titles.join(' + ');
  return `${titles[0]} +${titles.length - 1}`;
};

export const sameIds = (a: string[], b: string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/**
 * Mirror the on-screen split into its sidebar entry.
 *
 * `ejectOnCollapse` marks a change the user made by closing panes: falling back
 * to a single thread then throws the entry away, because a "view" that restores
 * one pane is just that thread. Every other route to one pane — opening a
 * thread elsewhere — only stops tracking, so the saved view
 * survives to be reopened.
 */
export const syncSavedView = (
  state: OrionState,
  panes: PaneSelection,
  options?: {
    ejectOnCollapse?: boolean;
    /** Save an already-open split, such as when auto-save is enabled. */
    createIfUntracked?: boolean;
    /** Thread list to name panes from, when the caller is adding one. */
    threads?: Thread[];
  }
): PaneUpdate => {
  const tracked = state.activeSavedViewId
    ? state.savedViews.find((view) => view.id === state.activeSavedViewId)
    : undefined;

  if (panes.paneThreadIds.length < 2) {
    if (!tracked) return panes;
    return {
      ...panes,
      activeSavedViewId: null,
      savedViews: options?.ejectOnCollapse
        ? state.savedViews.filter((view) => view.id !== tracked.id)
        : state.savedViews,
    };
  }

  if (!state.splitViewSettings.autoSave) return panes;
  // An untracked split that did not change is intentionally left alone. This
  // is how deleting the active saved view remains a deletion even though its
  // panes stay on screen; growing or otherwise changing the split saves it
  // again as a new view.
  if (
    !tracked &&
    !options?.createIfUntracked &&
    sameIds(state.paneThreadIds, panes.paneThreadIds)
  ) {
    return panes;
  }
  const now = new Date().toISOString();
  const threads = options?.threads ?? state.threads;
  const threadIds = panes.paneThreadIds;

  // The same set of panes must never occupy two sidebar rows, so a split that
  // already has an entry adopts it instead of adding a second one.
  const duplicate = state.savedViews.find(
    (view) => view.id !== tracked?.id && sameIds(view.threadIds, threadIds)
  );

  if (tracked) {
    if (sameIds(tracked.threadIds, threadIds)) {
      const name = savedViewName(threads, threadIds);
      if (tracked.name === name) return panes;
      return {
        ...panes,
        savedViews: state.savedViews.map((view) =>
          view.id === tracked.id ? { ...view, name, updatedAt: now } : view
        ),
      };
    }
    if (duplicate) {
      // The split has become one that's already saved; the entry it was
      // tracking would otherwise linger as a stale copy of this one.
      return {
        ...panes,
        savedViews: state.savedViews.filter((view) => view.id !== tracked.id),
        activeSavedViewId: duplicate.id,
      };
    }
    return {
      ...panes,
      savedViews: state.savedViews.map((view) =>
        view.id === tracked.id
          ? { ...view, threadIds, name: savedViewName(threads, threadIds), updatedAt: now }
          : view
      ),
    };
  }

  if (duplicate) return { ...panes, activeSavedViewId: duplicate.id };

  const created: SavedView = {
    id: crypto.randomUUID(),
    name: savedViewName(threads, threadIds),
    threadIds,
    createdAt: now,
    updatedAt: now,
  };
  return {
    ...panes,
    savedViews: [created, ...state.savedViews],
    activeSavedViewId: created.id,
  };
};

// Threads that no longer exist drop out of every saved view, and a view left
// with fewer than two of them stops being a split and goes with them.
export const pruneSavedViews = (savedViews: SavedView[], threads: Thread[]) => {
  const liveThreadIds = new Set(threads.map((thread) => thread.id));
  return savedViews.flatMap((view) => {
    const threadIds = view.threadIds.filter((id) => liveThreadIds.has(id));
    if (threadIds.length < 2) return [];
    const name = savedViewName(threads, threadIds);
    return [
      sameIds(threadIds, view.threadIds) && name === view.name
        ? view
        : { ...view, threadIds, name },
    ];
  });
};

// Every thread visible in an opened pane clears its "finished while you were
// away" mark, including background panes in a saved/restored split.
export const threadsWithOpenedSeen = (state: OrionState, ids: string | string[]) => {
  const openedIds = new Set(Array.isArray(ids) ? ids : [ids]);
  const isUnseen = (thread: Thread) =>
    Boolean(thread.finishedUnseenAt || thread.importedUnseen || thread.wokeAt || thread.wokeReason);
  if (!state.threads.some((thread) => openedIds.has(thread.id) && isUnseen(thread))) {
    return state.threads;
  }
  return state.threads.map((thread) =>
    openedIds.has(thread.id) && isUnseen(thread)
      ? { ...thread, finishedUnseenAt: undefined, importedUnseen: undefined, wokeAt: undefined, wokeReason: undefined }
      : thread
  );
};
