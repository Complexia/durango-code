import { StorageRecoveryBanner, useStorageStartupBlocked } from './app/StorageRecovery';
import React, {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import { CodexQuestions, asyncAnswerText, canDismissQuestion, questionAnswersComplete, resolveLocalQuestion, type CodexQuestionRequest } from './app/CodexQuestions';
import type { ExplainApproval } from './app/ApprovalCard';
import { localCodexSessionId } from './shared/codex-thread.js';
import { isRestartInterruptedMessage, restartResumePromptForMessage } from './restart-recovery.js';
import { openRemoteLinkedFileInCode } from './app/remoteLinkedFiles';
import {
  Plus,
  Trash2,
  MessageSquare,
  Code2,
  GitBranch,
  GitCommit,
  ChevronDown,
  Columns3,
  Ellipsis,
  SquarePen,
  Check,
  X,
  Play,
  Pause,
  Target,
  Shield,
  Terminal,
  Bot,
  Paperclip,
  RefreshCw,
  AppWindow,
  SquareArrowOutUpRight,
  CircleCheck,
  Menu,
  SlidersHorizontal,
  Plug,
  AtSign,
  Copy,
  Download,
  PanelLeft,
  Sparkles,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import {
  useOrionStore,
  ensureThreadTranscript,
  ensureThreadTranscripts,
  findThread,
  flushIntoStoreBeforeUnload,
  flushOrionThreadsSave,
  holdThreadTranscript,
  defaultProviderSettings,
  defaultInstructionsSettings,
  defaultNotificationSettings,
  defaultDurangoSettings,
  defaultDurangoDispatchSettings,
  defaultDurangoBotsSettings,
  defaultDurangoDeployWatcherSettings,
  defaultSidebarV2Settings,
  defaultAppearanceSettings,
  zoomFactorForUiScale,
  findProjectById,
  isAgentsPanelVisible,
  isNoProjectId,
  paneLimit,
  settleThreadsForSidebarV2,
  threadSidebarStateOf,
  type ThreadSidebarState,
  STEERED_RUN_CAPTION,
  type AgentActivity,
  type BtwExchange,
  type ChangedFileSummary,
  type FileAttachment,
  type Message,
  type Project,
  type ProviderId,
  type SidebarV2Settings,
  type Thread,
  type ThreadDurangoWorkspace,
  type ThreadGoal,
  type ThreadTranscript,
  type TurnTokenStats,
} from './store';
import {
  isLegacySubagentReportText,
  legacySubagentReportActivity,
  SUBAGENT_REPORT_ACTIVITY_PREFIX,
  subagentReportActivities,
  subagentReportsMessage,
  toSubagentReportRef,
  type BackgroundSubagentReport,
  type InitialAgentActivity,
} from './subagent-reports.js';
import type {
  OrionMcpEntry,
  RemoteBtwAction,
  RemoteCommandRequest,
  RemoteControlState,
  RemoteMachineEntry,
  SkillEntry,
  SkillProviderId,
  SkillScope,
} from './types';
import {
  nextBtwTurn,
  withoutBtwForks,
  inheritedSubagentResumeContext,
} from './thread-branching';
import { classifySteerTurnResult, createThreadSteeringCoordinator } from './app/thread-steering';
import { setSourceAttachmentAccount } from './app/sourceAttachments';
import { activityRanWorkspaceCommand, workspaceCommandsFromActivities } from './app/durangoWorkspaceCommand';
import { Toaster, toast } from 'sonner';
import { isPreviewFilePath } from './app/codeFiles';
import { guardDirtyFilesClose } from './app/dirtyFileGuard';
import { saveEditorFile, startEditorRecovery } from './app/editorSession';
import {
  agentShortcutFor,
  answerVisibleApproval,
  formatShortcut,
  hasOpenModalOrPopover,
  isEditableTarget,
  isImeComposingEvent,
  isPrimaryMod,
  nextWaitingThread,
  shouldCloseSettingsOnEscape,
  type AgentShortcut,
} from './app/keyboardShortcuts';
import { formatThreadAsMarkdown, sanitizeExportFilename } from './app/transcriptSearch';
import { pendingTurns, type PendingTurn } from './app/pendingTurns';
import { pendingRemoteSteers, queueAfterSteer, remoteSteerContent, steeredMessageIds } from './app/pendingRemoteSteers';
import {
  agentProviders,
  pickerProvider,
  antigravityReasoningOptionsForModel,
  claudeCodeCliModelId,
  claudeContextWindowOptions,
  claudeReasoningOptionsForModel,
  codexReasoningOptionsForModel,
  codexServiceTiersForModel,
  defaultAgentModelId,
  defaultClaudeContextWindow,
  defaultClaudeReasoningEffort,
  defaultCodexServiceTier,
  getEffectiveAntigravityReasoningEffort,
  getEffectiveClaudeReasoningEffort,
  getEffectiveCodexReasoningEffort,
  getEffectiveGrokReasoningEffort,
  getEffectiveGrokServiceTier,
  getEffectiveMuseReasoningEffort,
  getEffectiveOpenCodeReasoningEffort,
  grokReasoningOptionsForModel,
  grokServiceTiersForModel,
  museReasoningOptionsForModel,
  openCodeReasoningOptionsForModel,
  fallbackAgentModels,
  findAgentModel,
  isClaudeCodeCliModelId,
  modelSupportsSteer,
  providerFollowUpSupport,
  providerSupportsSteer,
  resolveAntigravityModelAndEffort,
  withResolvedModelDescriptions,
  type AgentModel,
  type AgentProviderId,
  type AntigravityReasoningEffort,
  type ClaudeContextWindow,
  type ClaudeReasoningEffort,
  type CodexReasoningEffort,
  type CodexServiceTier,
  type GrokReasoningEffort,
  type GrokServiceTier,
  type MuseReasoningEffort,
} from './agentCatalog';
import { removeBootSkeleton } from './app/bootSkeleton';

// Reuses public/icon.png emitted next to index.html (avoids a duplicate PNG in app.asar).
const orionIconUrl = './icon.png';
import { SavedViewsSection, THREAD_DRAG_MIME } from './app/SavedViewsSection';
import { SidebarV2, type SidebarV2Actions } from './app/SidebarV2';
import ThemeSlot from './app/themes/ThemeSlot';
import type { ProjectPickerView } from './app/ProjectPickerModal';
import {
  compareSidebarV2Placed,
  countSidebarThreadsStatus,
  mergeAttentionSince,
  pendingUserActions,
  remoteThreadsNeedingInput,
  sidebarRootThread,
  sidebarV2ThreadLists,
  subagentQuestionSources,
  subagentReportText,
  surfaceThreadInSidebarPatch,
  turnReportsToAgent,
  threadsAwaitingUserAction,
  useStableIdList,
  useThreadsNeedingInput,
  type PendingUserAction,
} from './app/threadLists';
import { actionCompletionTurn, appendActionCompletions, deliverActionCompletions } from './app/actionCompletions';
import { UserActionCards } from './app/UserActions';
import { perfStart, traceDispatch, traceFirstText } from './app/desktopPerformance';
import { SplitPanesGrid, ThreadPane } from './app/ThreadPane';
import { PaneErrorBoundary } from './app/PaneErrorBoundary';
import { tabsForThread, useBrowserTabs, useCloseTabsOfFinishedThreads, useThreadParents, type BrowserTab } from './app/useBrowserTabs';
import { DeviceCard } from './app/DeviceCard';
import { ImageLightbox } from './app/imageLightbox';
import { LinkPreviewHost } from './app/LinkPreviewCard';
import { ProjectBadge } from './app/ProjectBadge';
import { SourceTargetControl } from './app/SourceTarget';
import DurangoWorkspaceControl from './app/DurangoWorkspaceControl';
import { createFocusCooldown, isSameGitState } from './app/focusCooldown';
import { ActiveSkillsPopover } from './app/ActiveSkillsPopover';
import {
  Composer,
  useLatestCallback,
  type ComposerReviewRequest,
} from './app/Composer';
import { useAttentionAlerts } from './app/attentionAlerts';
import { createComposerDraftController, draftWithRestoredMessage } from './app/composerDraft';
import { isInsideModelInfoTooltip } from './app/modelInfoTooltip';
import { goalStatusLabels, goalSummaryLine, goalUsageSummary } from './app/activity';
import { ActivityStreamBuffer, MessageChunkBuffer, type ActivityInput } from './app/activityBuffer';
import {
  activeThreadReasoningEffort,
  claimRemoteSideEffect,
  claimRemoteThreadStart,
  mergeSynchronouslyTrackedRuns,
  persistSuccessfulRemoteCommand,
  type RemoteCommandOutcome,
  remoteAgentSettingsPatch,
  remoteControlIsAuthenticated,
  remoteModelEfforts,
  remoteThreadAccess,
  remoteThreadRunError,
  remoteThreadRuntime,
  reportedSubagentSettingsPatch,
} from './app/remote-control-policy';
import {
  applyBotThreadTurnReported,
  botThreadOwner,
  botThreadTurnStateAfterEdit,
  isActiveDispatch,
  dispatchProjectsPayload,
  stampNextBotThreadTurn,
  startDurangoDispatchNotices,
  startDurangoDispatchReporter,
} from './app/durangoDispatch';
import { pendingInputCardText, recordBotThreadRequestResolution, startBotThreadRequestSync } from './app/botThreadRequests';
import MachinePicker, { canChooseBestMachine } from './app/MachinePicker';
import RemoteBranchPill from './app/RemoteBranchPill';
import {
  classifyRemoteStopOutcome,
  dismissRemoteThread,
  remoteSettingsOf,
  remoteTurnSettingsToSend,
} from './app/remoteThreads';
import {
  hasThreadHandoverState,
  buildHandoverContinuePrompt,
  buildHandoverResumeContext,
  buildHandoverSystemNote,
  handoverSummary,
  nextPendingHandoverState,
  normalizeHandoverMessages,
  resolvePendingHandoverTarget,
  type PendingHandoverTarget,
} from './app/threadHandover';
import { resolveWithSourceSync } from './app/resolveWithSourceSync';
import { useRemoteThreadSync, type RemoteThreadSync } from './app/useRemoteThreadSync';
import { preserveCompletedReplyImages } from './app/markdown';
import { buildPromptWithAttachments, saveFilesAsAttachments } from './app/attachments';
import {
  AgentFamilySwitcher,
  type ChatScrollPosition,
  ChatTranscript,
  isProviderAuthErrorText,
  type PaneChatRefs,
  type RemoteMachineUnreachable,
} from './app/chat';
import { InlineRenameInput } from './app/fileTree';
import {
  activeCodexGoalRunId,
  claudeOneMillionOnlyModelSlugs,
  getEffectiveClaudeContextWindow,
  MID_TURN_PICKER_HINT,
  modelSelectionPatch,
  preferredCodexEffort,
  resolveActiveRunModelId,
  resolveActiveRunSteerSupport,
  validateBtwSessionContext,
  type ActiveRunTracking,
} from './app/modelPrefs';
import {
  accessModeOptions,
  antigravityAccessModeOptions,
  buildDurangoWorkspaceContext,
  buildGeneralInstructionsContext,
  buildModelMentionsContext,
  buildReviewThreadContext,
  buildEditedThreadContext,
  buildRemoteThreadMentionsContext,
  buildSubagentThreadTitle,
  buildThreadMentionsContext,
  formatScopedInstructionsBody,
  parseModelMentions,
  parseThreadMentions,
  resolveScopedInstructions,
  retargetThreadMention,
  threadMentionToken,
  workspaceRemovedResumeContext,
} from './app/promptContext';
import {
  buildDetachedWorkspaceThreadPatch,
  detachThreadDurangoWorkspace,
  durangoWorkspaceName,
  canChooseSourceTarget,
  canClearSourceTarget,
  handoverSourceTargetPatch,
  managedThreadDurangoWorkspace,
  mergeThreadDurangoWorkspaces,
  normalizeWorkspacePath,
  threadDurangoWorkspaces,
} from './app/durangoWorkspace';
import { hasThreadReaderSupport } from './app/chatMentions';
import { buildChatMentionsContext, knownDurangoChats, parseChatMentions } from './app/durangoChats';
import {
  WORKSPACE_SYNC_CONSENT_VERSION,
  shouldShowWorkspaceSyncConsentPrompt,
} from './app/workspaceSyncConsent';
import { isMissingWorkspaceError } from './app/workspaceRecovery';
import { pickDefaultModelForProviders } from './app/onboarding';
import { DurangoCreditsOnRampCard } from './app/DurangoCreditsBanner';
import {
  durangoCreditsUrl,
  getRecommendedDurangoValueModels,
  isFxInstalledInModels,
  resolveLatestDetectedProviders,
  shouldShowDurangoCreditsOnRamp,
} from './app/durangoCreditsOnRamp';
import { getFxInstallState, installFx, useFxInstall } from './app/fxInstall';
import { RestartToUpdateDialog, WhatsNewNotice } from './app/AppUpdateUi';
import { ConfirmDialogHost, confirmDialog } from './app/ConfirmDialog';
import { confirmDeleteThreadDialog } from './app/deleteThreadDialog';
import { syncAntigravityThreadLatestTurns } from './app/sessionSync';
import {
  collectAntigravityCleanupTargets,
  getLocalAntigravitySessionId,
} from './antigravity-storage-helpers.js';
import { hasAntigravityScopeOverrides } from './app/antigravityOverrides';
import { addPromptContext, parseCodexCommand, parseCodexReviewCommand } from './app/slashCommands';
import { implementCodexPlan, branchCodexThread, codexContextModeLabel, newCodexWorkspace, runCodexCommand } from './app/codexComposerActions';
import { CodexContext, CodexPlanBar, type CodexContextHandle } from './app/CodexContext';
import type { SlashCommandInfo } from './types';
import { withThreadStartReservation } from './app/turnStart';
import {
  ORION_MCPS_CHANGED_EVENT,
  buildMcpMentionsContext,
  mergeMcpAttachments,
  parseMcpMentions,
} from './app/orionMcps';
import { getThreadActivityTime } from './app/time';
import { sortProjectsByLatestThreadStart } from './app/projectOrder';
import {
  decideNativeSessionTitle,
  deriveTitle,
  getGoalTitleSeed,
  isDefaultTitle,
  isPlausibleTitle,
  tryGenerateBetterTitle,
} from './app/titles';
import type { SidebarFooterProps } from './app/SidebarFooter';
import type { SettingsPageProps } from './app/SettingsPage';
import type {
  AppUpdateState,
  WhatsNewState,
  GitRepoState,
  OrionAccountState,
  ProviderUpdateProgress,
  ProviderUpdateState,
  SettingsTab,
  WorkspaceSyncStatus,
} from './app/appTypes';

// Lazy-loaded so xterm (and the TerminalView code) is split into its own
// chunk and only fetched/parsed when a Claude Code CLI thread is actually
// opened — the pseudo-model costs nothing at startup. (Its main-process
// counterpart, node-pty, is likewise only import()ed on first terminal:ensure.)
const TerminalView = React.lazy(() => import('./TerminalView'));
const SettingsPage = React.lazy(() => import('./app/SettingsPage'));
const CodeWorkspace = React.lazy(() =>
  import('./app/CodeWorkspace').then((module) => ({ default: module.CodeWorkspace }))
);
const BrowserPanel = React.lazy(() => import('./app/BrowserPanel'));
const BrowserHandoffOverlay = React.lazy(() =>
  import('./app/BrowserPanel').then((module) => ({ default: module.BrowserHandoffOverlay }))
);
const ProjectPickerModal = React.lazy(() => import('./app/ProjectPickerModal'));
// Rare modals/dialogs & popovers split out of the boot-critical renderer chunk.
const CommandPalette = React.lazy(() =>
  import('./app/CommandPalette').then((m) => ({ default: m.CommandPalette }))
);
const OnboardingModal = React.lazy(() =>
  import('./app/OnboardingModal').then((m) => ({ default: m.OnboardingModal }))
);
const OnboardingSettingsHint = React.lazy(() =>
  import('./app/OnboardingModal').then((m) => ({ default: m.OnboardingSettingsHint }))
);
const WorkspaceSyncConsentDialog = React.lazy(() =>
  import('./app/WorkspaceSyncConsentDialog').then((m) => ({ default: m.WorkspaceSyncConsentDialog }))
);
const TextGenerationModelPrompt = React.lazy(() =>
  import('./app/TextGenerationModelPrompt').then((m) => ({ default: m.TextGenerationModelPrompt }))
);
const ProviderUpdatePrompt = React.lazy(() =>
  import('./app/ProviderUpdatePrompt').then((m) => ({ default: m.ProviderUpdatePrompt }))
);
const ProviderSignInPrompt = React.lazy(() =>
  import('./app/ProviderSignInPrompt').then((m) => ({ default: m.ProviderSignInPrompt }))
);
const ProviderAuthCodePrompt = React.lazy(() =>
  import('./app/ProviderAuthCodePrompt').then((m) => ({ default: m.ProviderAuthCodePrompt }))
);
const AntigravityThreadOverrides = React.lazy(() =>
  import('./app/AntigravityThreadOverrides').then((m) => ({ default: m.AntigravityThreadOverrides }))
);
const ModelPickerPopover = React.lazy(() =>
  import('./app/ModelPickerPopover').then((m) => ({ default: m.ModelPickerPopover }))
);
// The sidebar's Bots tab: loaded the first time it opens (or when the pointer
// reaches its tab), so the Threads tab costs nothing extra.
const BotsWorkspace = React.lazy(() => loadBotsWorkspace().then((module) => ({ default: module.BotsWorkspace })));
import ThemeLayer from './app/themes/ThemeLayer';
import { CommunityInstallDialogHost } from './app/themes/communityInstallStore';
import { setBotsShellSlot } from './app/botsShellSlot';
import {
  getBotFileDropHandler,
  hasFileDrag,
  hasOpenModalDialog,
  resolveRootFileDropTarget,
  rootFileDropOverlayLabel,
  useBotFileDropHandler,
} from './app/rootFileDrop';
import { useBuildOpenLinks } from './app/buildLinks';
import { BotsTabLoading, loadBotsWorkspace } from './app/SidebarModeHeader';
import {
  normalizeRepositoryPath,
  EMPTY_REMOTE_MACHINES,
  EMPTY_THREAD_IDS,
  threadFamilyIds,
  loadedMessages,
  QUEUE_RETRY_DELAY_MS,
  TRANSCRIPT_UNAVAILABLE_ERROR,
  loadThreadMessages,
  pendingTurnPlaceholders,
  formatBytes,
  THREADS_VISIBLE_LIMIT,
  APP_LAUNCHED_AT,
  type ThreadTurnStartResult,
  type ComposerMenuSection,
  estimateChipWidth,
  threadWorkingDir,
  WORKSPACE_SWEEP_FIRST_MS,
  WORKSPACE_SWEEP_EVERY_MS,
  WORKSPACE_SWEEP_GRACE_MS,
  WORKSPACE_SWEEP_IDLE_DAYS,
  releaseMissingDurangoWorkspaces,
  resolveWorkspaceRemovedResumeContext,
  syncAgentWorkspace,
  getStoredThreadTitle,
  descendantThreadIds,
  selectThreadShellSignatures,
  formatCheckedTime,
  fetchDurangoProfileMemoryBlock,
  waitingOnBackgroundStatusText,
  waitingOnUserStatusText,
  threadRequestsForBots,
  botFollowUpReplyText,
  settleWaitingOnUserCaptions,
  type SteerOutcome,
} from './app/threadHelpers';
import {
  UTILITY_MODEL_PREFERENCE,
  reasoningOptionsForModel,
  defaultReasoningEffortForModel,
  type ThreadReasoningPatch,
  threadReasoningPatchForModel,
  legacyAntigravityEffortForThread,
  dispatchedModelIdForProvider,
  qualifyProviderModelId,
} from './app/modelReasoning';
import {
  createAnswerAsyncQuestion,
  createEnsureThreadDurangoWorkspace,
  createExplainApproval,
  createRecordSteeredMessage,
  createStampBotThreadTurn,
  createSteerHelpers,
} from './app/turnController';
import { useInstructionSync } from './app/hooks/useInstructionSync';
import { providerLabel, useAppLifecycleAndAuth } from './app/hooks/useAppLifecycleAndAuth';
import { useRootFileDrop } from './app/hooks/useRootFileDrop';
import { useSourceAndCloudActions } from './app/hooks/useSourceAndCloudActions';
const slugifySkillName = (value?: string): string => {
  const cleaned = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'my-skill';
};

const buildDraftSkillPrompt = (input: {
  name?: string;
  description?: string;
  scope: SkillScope;
  projectDir: string | null;
  providers: Record<SkillProviderId, boolean>;
}): string => {
  const slug = slugifySkillName(input.name);
  const displayName = input.name?.trim() || slug;
  const basePrefix =
    input.scope === 'project'
      ? (input.projectDir?.replace(/[\\/]+$/, '') || '<project>')
      : '~';

  const targetPaths: string[] = [];
  if (input.providers.claude) {
    targetPaths.push(`${basePrefix}/.claude/skills/${slug}/SKILL.md`);
  }
  if (input.providers.codex) {
    targetPaths.push(`${basePrefix}/.agents/skills/${slug}/SKILL.md`);
  } else if (input.providers.antigravity) {
    targetPaths.push(`${basePrefix}/.gemini/skills/${slug}/SKILL.md`);
  }
  if (targetPaths.length === 0) {
    targetPaths.push(`${basePrefix}/.claude/skills/${slug}/SKILL.md`);
  }

  const enabledProviders: string[] = [];
  if (input.providers.claude) enabledProviders.push('Claude');
  if (input.providers.antigravity) enabledProviders.push('Antigravity');
  if (input.providers.codex) enabledProviders.push('Codex');

  const lines = [
    `Draft a complete agent skill named "${displayName}" (${input.scope} scope${
      enabledProviders.length > 0 ? `, enabled for ${enabledProviders.join(', ')}` : ''
    }).`,
  ];
  if (input.description?.trim()) {
    lines.push(`Description / goal: ${input.description.trim()}`);
  }
  if (targetPaths.length === 1) {
    lines.push(`Target file: \`${targetPaths[0]}\``);
  } else {
    lines.push(`Primary file: \`${targetPaths[0]}\``);
    lines.push(
      `Also symlink the skill directory into: ${targetPaths
        .slice(1)
        .map((p) => `\`${p.replace(/\/SKILL\.md$/, '')}\``)
        .join(', ')}`
    );
  }
  lines.push(
    '',
    'Please create the `SKILL.md` with valid YAML frontmatter (`name` and a crisp, trigger-clear `description`), clear step-by-step instructions, concrete examples, and guardrails. Ask me if any workflow details are unclear before writing.'
  );
  return lines.join('\n');
};

const renderThreadCliBadge = (thread: Thread) =>
  isClaudeCodeCliModelId(thread.modelId) ? (
    <span className="thread-cli-badge" title="Claude Code CLI" aria-label="Claude Code CLI">
      <Terminal size={10} strokeWidth={2.4} aria-hidden />
    </span>
  ) : null;

const DEFAULT_TASKS_CARD_STATE = {
  position: null as { x: number; y: number } | null,
  collapsed: false,
  dismissedFor: null as string | null,
};

type AgentThreadPaneProps = {
  thread: Thread;
  project: Project | null;
  projectPath?: string;
  focused: boolean;
  split: boolean;
  needsAttention: boolean;
  isTerminal: boolean;
  workspaceUnavailable: boolean;
  canChangeProject: boolean;
  mediaBaseDirs: string[];
  isSending: boolean;
  steerSupported: boolean;
  steerReady: boolean;
  userActions: React.ComponentProps<typeof UserActionCards>['actions'];
  questionSubagents: React.ComponentProps<typeof CodexQuestions>['subagents'];
  remoteMachineUnreachable: React.ComponentProps<typeof ChatTranscript>['remoteMachineUnreachable'];
  welcomeBanner: React.ComponentProps<typeof ChatTranscript>['welcomeBanner'];
  tasksCardPosition: React.ComponentProps<typeof ChatTranscript>['tasksCardPosition'];
  tasksCardCollapsed: boolean;
  tasksCardDismissedFor: string | null;
  chatRefs: PaneChatRefs;
  chatScrollPositionsRef: React.ComponentProps<typeof ChatTranscript>['chatScrollPositionsRef'];
  terminalGeneralInstructions: string;
  composerNode: React.ReactNode;
  agentModels: AgentModel[];
  authenticatingProviderId: React.ComponentProps<typeof ChatTranscript>['authenticatingProviderId'];
  onFocus: (threadId: string) => void;
  onClose: (threadId: string) => void;
  onMaximize?: (threadId: string) => void;
  onOpenProjectPicker: React.ComponentProps<typeof ChatTranscript>['onOpenProjectPicker'];
  onMoveTasksCard: React.ComponentProps<typeof ChatTranscript>['onMoveTasksCard'];
  onToggleTasksCard: React.ComponentProps<typeof ChatTranscript>['onToggleTasksCard'];
  onDismissTasksCard: React.ComponentProps<typeof ChatTranscript>['onDismissTasksCard'];
  onContinueBtw: React.ComponentProps<typeof ChatTranscript>['onContinueBtw'];
  onDismissBtwExchange: React.ComponentProps<typeof ChatTranscript>['onDismissBtwExchange'];
  onAuthenticateProvider: React.ComponentProps<typeof ChatTranscript>['onAuthenticateProvider'];
  onContinueRetryableError: React.ComponentProps<typeof ChatTranscript>['onContinueRetryableError'];
  onSelectAnotherModel: React.ComponentProps<typeof ChatTranscript>['onSelectAnotherModel'];
  onDiscardClaudeBackgroundTasks: React.ComponentProps<typeof ChatTranscript>['onDiscardClaudeBackgroundTasks'];
  onSteerQueuedMessage: React.ComponentProps<typeof ChatTranscript>['onSteerQueuedMessage'];
  onEditQueuedMessage: React.ComponentProps<typeof ChatTranscript>['onEditQueuedMessage'];
  onEditMessage: React.ComponentProps<typeof ChatTranscript>['onEditMessage'];
  onSendMcpAppMessage: React.ComponentProps<typeof ChatTranscript>['onSendMcpAppMessage'];
  onOpenFileInCode: React.ComponentProps<typeof ChatTranscript>['onOpenFileInCode'];
  onUserActionDone: React.ComponentProps<typeof UserActionCards>['onDone'];
  onUserActionReply: React.ComponentProps<typeof UserActionCards>['onReply'];
  onUserActionDismiss: React.ComponentProps<typeof UserActionCards>['onDismiss'];
  onUserActionWatch: React.ComponentProps<typeof UserActionCards>['onWatch'];
  onSecretAnswer: React.ComponentProps<typeof UserActionCards>['onSecretAnswer'];
  onAsyncAnswer: React.ComponentProps<typeof CodexQuestions>['onAsyncAnswer'];
  explainApproval: React.ComponentProps<typeof CodexQuestions>['explainApproval'];
  remoteTitle: React.ComponentProps<typeof CodexQuestions>['remoteTitle'];
};

// Memoized per-pane boundary so background split panes skip reconciling
// ThreadPane, DeviceCard, ChatTranscript, UserActionCards, and CodexQuestions
// when unrelated App state or the focused pane updates.
const AgentThreadPane = React.memo(function AgentThreadPane({
  thread,
  project,
  projectPath,
  focused,
  split,
  needsAttention,
  isTerminal,
  workspaceUnavailable,
  canChangeProject,
  mediaBaseDirs,
  isSending,
  steerSupported,
  steerReady,
  userActions,
  questionSubagents,
  remoteMachineUnreachable,
  welcomeBanner,
  tasksCardPosition,
  tasksCardCollapsed,
  tasksCardDismissedFor,
  chatRefs,
  chatScrollPositionsRef,
  terminalGeneralInstructions,
  composerNode,
  agentModels,
  authenticatingProviderId,
  onFocus,
  onClose,
  onMaximize,
  onOpenProjectPicker,
  onMoveTasksCard,
  onToggleTasksCard,
  onDismissTasksCard,
  onContinueBtw,
  onDismissBtwExchange,
  onAuthenticateProvider,
  onContinueRetryableError,
  onSelectAnotherModel,
  onDiscardClaudeBackgroundTasks,
  onSteerQueuedMessage,
  onEditQueuedMessage,
  onEditMessage,
  onSendMcpAppMessage,
  onOpenFileInCode,
  onUserActionDone,
  onUserActionReply,
  onUserActionDismiss,
  onUserActionWatch,
  onSecretAnswer,
  onAsyncAnswer,
  explainApproval,
  remoteTitle,
}: AgentThreadPaneProps) {
  return (
    <ThreadPane
      thread={thread}
      project={project}
      focused={focused}
      split={split}
      needsAttention={needsAttention}
      onFocus={onFocus}
      onClose={onClose}
      onMaximize={onMaximize}
    >
      <DeviceCard threadId={thread.id} />
      {isTerminal ? (
        // Mounting spawns the CLI: hold off while the thread's
        // workspace is being removed so it never opens in a
        // directory that is about to go away.
        workspaceUnavailable ? (
          <div className="terminal-view" />
        ) : (
          <React.Suspense fallback={<div className="terminal-view" />}>
            <TerminalView
              key={thread.id}
              threadId={thread.id}
              projectPath={projectPath ?? ''}
              accessMode={
                thread.accessMode === 'auto'
                  ? 'workspace-write'
                  : (thread.accessMode ?? 'full-access')
              }
              focused={focused}
              resumeSessionId={thread.agentSessionIds?.claude}
              forkSession={thread.pendingForkProviders?.includes('claude')}
              generalInstructions={terminalGeneralInstructions}
            />
          </React.Suspense>
        )
      ) : (
        <PaneErrorBoundary name="Conversation" resetKey={thread.id}>
          <ChatTranscript
            threadId={thread.id}
            focused={focused}
            projectName={project?.name}
            canChangeProject={canChangeProject}
            onOpenProjectPicker={onOpenProjectPicker}
            agentModels={agentModels}
            welcomeBanner={welcomeBanner}
            mediaBaseDirs={mediaBaseDirs}
            isSending={isSending}
            remoteMachineUnreachable={remoteMachineUnreachable}
            steerSupported={steerSupported}
            steerReady={steerReady}
            authenticatingProviderId={authenticatingProviderId}
            {...chatRefs}
            chatScrollPositionsRef={chatScrollPositionsRef}
            tasksCardPosition={tasksCardPosition}
            tasksCardCollapsed={tasksCardCollapsed}
            tasksCardDismissedFor={tasksCardDismissedFor}
            onMoveTasksCard={onMoveTasksCard}
            onToggleTasksCard={onToggleTasksCard}
            onDismissTasksCard={onDismissTasksCard}
            onContinueBtw={onContinueBtw}
            onDismissBtwExchange={onDismissBtwExchange}
            onAuthenticateProvider={onAuthenticateProvider}
            onContinueRetryableError={onContinueRetryableError}
            onSelectAnotherModel={onSelectAnotherModel}
            onDiscardClaudeBackgroundTasks={onDiscardClaudeBackgroundTasks}
            onSteerQueuedMessage={onSteerQueuedMessage}
            onEditQueuedMessage={onEditQueuedMessage}
            onEditMessage={onEditMessage}
            onSendMcpAppMessage={onSendMcpAppMessage}
            onOpenFileInCode={onOpenFileInCode}
          />
        </PaneErrorBoundary>
      )}
      <div className={`pane-attention-area${focused ? ' with-composer' : ''}`}>
        <UserActionCards
          actions={userActions}
          currentThreadId={thread.id}
          onDone={onUserActionDone}
          onReply={onUserActionReply}
          onDismiss={onUserActionDismiss}
          onWatch={onUserActionWatch}
          onSecretAnswer={onSecretAnswer}
        />
        <CodexQuestions
          threadId={thread.id}
          onAsyncAnswer={onAsyncAnswer}
          explainApproval={explainApproval}
          subagents={questionSubagents}
          remoteTitle={remoteTitle}
          remote={
            thread.remote?.threadId
              ? (thread.remote as { machineId: string; machineName: string; threadId: string })
              : undefined
          }
        />
      </div>
      {composerNode}
    </ThreadPane>
  );
});

const replyBaseDirs = (thread: Thread | undefined, projectPath?: string, extraDirs: string[] = []) => {
  // Candidate dirs for resolving relative media paths in agent markdown: the
  // thread's workspaces and project dir, plus the grok CLI's per-session dir —
  // Grok Imagine saves generated images there (~/.grok/sessions/<encoded-cwd>/
  // <session-id>/images/N.jpg) and references them relative to it.
  const dirs: string[] = [];
  const pushDir = (candidate?: string | null) => {
    if (typeof candidate === 'string' && candidate.trim() && !dirs.includes(candidate.trim())) {
      dirs.push(candidate.trim());
    }
  };
  pushDir(projectPath);
  for (const extra of extraDirs) pushDir(extra);
  for (const ws of threadDurangoWorkspaces(thread)) {
    pushDir(ws.workingDir);
    pushDir(ws.path);
  }
  const grokSessionId = thread?.agentSessionIds?.grok;
  if (grokSessionId) {
    for (const dir of [...dirs]) {
      pushDir(`~/.grok/sessions/${encodeURIComponent(dir)}/${grokSessionId}`);
    }
    pushDir(`~/.grok/agent-host/sessions/${grokSessionId}`);
  }
  return dirs;
};

const preserveRunImages = (threadId: string, messageId: string, extraDirs: string[] = []): Promise<void> => {
  const state = useOrionStore.getState();
  const thread = findThread(state.threads, threadId);
  const message = state.transcripts[threadId]?.messages.findLast((m) => m.id === messageId);
  if (thread && !thread.remote && message?.role === 'agent') {
    const projectPath = findProjectById(state, thread.projectId)?.path;
    const primaryDir = thread.durangoWorkspace?.workingDir ?? projectPath;
    const baseDirs = replyBaseDirs(thread, primaryDir, projectPath ? [...extraDirs, projectPath] : extraDirs);
    return preserveCompletedReplyImages(message.content, baseDirs, message.id);
  }
  return Promise.resolve();
};

// Snapshot every agent reply image in a thread before removing or sweeping its
// workspace, including transcripts that were never opened in this session.
const preserveThreadReplyImages = async (threadId: string, extraDirs: string[] = []): Promise<void> => {
  const state = useOrionStore.getState();
  const thread = findThread(state.threads, threadId);
  if (!thread || thread.remote) return;
  const transcript = state.transcripts[threadId] ?? (await ensureThreadTranscript(threadId).catch(() => null));
  if (!transcript?.messages?.length) return;
  const projectPath = findProjectById(state, thread.projectId)?.path;
  const primaryDir = thread.durangoWorkspace?.workingDir ?? projectPath;
  const baseDirs = replyBaseDirs(thread, primaryDir, projectPath ? [...extraDirs, projectPath] : extraDirs);
  for (const message of transcript.messages) {
    if (message.role !== 'agent' || !message.content) continue;
    await preserveCompletedReplyImages(message.content, baseDirs, message.id);
  }
};

const App: React.FC = () => {
  const {
    activeTab,
    setActiveTab,
    settingsOpen,
    setSettingsOpen,
    projects,
    noProject,
    setNoProjectPath,
    selectedProjectId,
    selectedThreadId,
    paneThreadIds,
    openThreadInSplit,
    closeThreadPane,
    maximizeThreadPane,
    savedViews,
    activeSavedViewId,
    openSavedView,
    deleteSavedView,
    splitViewSettings,
    setSplitViewSettings,
    durangoWorkspaceSettings,
    setDurangoWorkspaceSettings,
    workspaceSyncSettings,
    setWorkspaceSyncSettings,
    remoteControlSettings,
    setRemoteControlSettings,
    snapShotSettings,
    desktopControlSettings,
    deploymentSettings,
    setDeploymentSettings,
    sidebarV2Settings,
    setSidebarV2Settings,
    placeSidebarThreads,
    addProject,
    removeProject,
    createThread,
    branchThread,
    selectProject,
    selectThread,
    updateThread,
    deleteThread,
    addMessageToThread,
    appendToThreadMessage,
    updateThreadMessage,
    addActivityToThreadMessage,
    workspacePath,
    setWorkspacePath,
    activeFilePath,
    closeAllFiles,
    providerSettings,
    setProviderEnabled,
    setProviderOptions,
    instructionsSettings,
    setGeneralInstructions,
    setProviderInstructions,
    setModelInstructions,
    notificationSettings,
    setNotificationSettings,
    textGenerationSettings,
    setTextGenerationSettings,
    onboardingCompleted,
    setOnboardingCompleted,
    durangoCreditsOnRampDismissed,
    setDurangoCreditsOnRampDismissed,
    defaultModelId,
    setDefaultModelId,
    setThreadAgentSession,
    queueMessageToThread,
    removeQueuedThreadMessage,
    addBtwExchange,
    appendToBtwExchange,
    updateBtwExchange,
    removeBtwExchange,
  } = useOrionStore(
    useShallow((state) => ({
      activeTab: state.activeTab,
      setActiveTab: state.setActiveTab,
      settingsOpen: state.settingsOpen,
      setSettingsOpen: state.setSettingsOpen,
      projects: state.projects,
      noProject: state.noProject,
      setNoProjectPath: state.setNoProjectPath,
      selectedProjectId: state.selectedProjectId,
      selectedThreadId: state.selectedThreadId,
      paneThreadIds: state.paneThreadIds,
      openThreadInSplit: state.openThreadInSplit,
      closeThreadPane: state.closeThreadPane,
      maximizeThreadPane: state.maximizeThreadPane,
      savedViews: state.savedViews,
      activeSavedViewId: state.activeSavedViewId,
      openSavedView: state.openSavedView,
      deleteSavedView: state.deleteSavedView,
      splitViewSettings: state.splitViewSettings,
      setSplitViewSettings: state.setSplitViewSettings,
      durangoWorkspaceSettings: state.durangoWorkspaceSettings,
      setDurangoWorkspaceSettings: state.setDurangoWorkspaceSettings,
      workspaceSyncSettings: state.workspaceSyncSettings,
      setWorkspaceSyncSettings: state.setWorkspaceSyncSettings,
      remoteControlSettings: state.remoteControlSettings,
      setRemoteControlSettings: state.setRemoteControlSettings,
      snapShotSettings: state.snapShotSettings,
      desktopControlSettings: state.desktopControlSettings,
      deploymentSettings: state.deploymentSettings,
      setDeploymentSettings: state.setDeploymentSettings,
      sidebarV2Settings: state.sidebarV2Settings,
      setSidebarV2Settings: state.setSidebarV2Settings,
      placeSidebarThreads: state.placeSidebarThreads,
      addProject: state.addProject,
      removeProject: state.removeProject,
      createThread: state.createThread,
      branchThread: state.branchThread,
      selectProject: state.selectProject,
      selectThread: state.selectThread,
      updateThread: state.updateThread,
      deleteThread: state.deleteThread,
      addMessageToThread: state.addMessageToThread,
      appendToThreadMessage: state.appendToThreadMessage,
      updateThreadMessage: state.updateThreadMessage,
      addActivityToThreadMessage: state.addActivityToThreadMessage,
      workspacePath: state.workspacePath,
      setWorkspacePath: state.setWorkspacePath,
      activeFilePath: state.activeFilePath,
      closeAllFiles: state.closeAllFiles,
      providerSettings: state.providerSettings,
      setProviderEnabled: state.setProviderEnabled,
      setProviderOptions: state.setProviderOptions,
      instructionsSettings: state.instructionsSettings,
      setGeneralInstructions: state.setGeneralInstructions,
      setProviderInstructions: state.setProviderInstructions,
      setModelInstructions: state.setModelInstructions,
      notificationSettings: state.notificationSettings,
      setNotificationSettings: state.setNotificationSettings,
      textGenerationSettings: state.textGenerationSettings,
      setTextGenerationSettings: state.setTextGenerationSettings,
      onboardingCompleted: state.onboardingCompleted,
      setOnboardingCompleted: state.setOnboardingCompleted,
      durangoCreditsOnRampDismissed: state.durangoCreditsOnRampDismissed,
      setDurangoCreditsOnRampDismissed: state.setDurangoCreditsOnRampDismissed,
      defaultModelId: state.defaultModelId,
      setDefaultModelId: state.setDefaultModelId,
      setThreadAgentSession: state.setThreadAgentSession,
      queueMessageToThread: state.queueMessageToThread,
      removeQueuedThreadMessage: state.removeQueuedThreadMessage,
      addBtwExchange: state.addBtwExchange,
      appendToBtwExchange: state.appendToBtwExchange,
      updateBtwExchange: state.updateBtwExchange,
      removeBtwExchange: state.removeBtwExchange,
    }))
  );
  const threadShellSignatures = useOrionStore(useShallow(selectThreadShellSignatures));
  // Branching loads the transcripts it copies; one that can't be read fails
  // the branch, and the user is told rather than given a partial copy.
  const branchThreadWithFeedback = useCallback(
    async (sourceThreadId: string) => {
      try {
        return await branchThread(sourceThreadId);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'The thread could not be branched.');
        return null;
      }
    },
    [branchThread]
  );
  const threads = useMemo(() => useOrionStore.getState().threads, [threadShellSignatures]);
  // Bumped when a turn completes without the thread leaving 'running' (a
  // Claude turn still waiting on background agents) — invisible to the
  // runningAgentCount-based refresh below, but its files are on disk.
  const [treeTurnRefreshTick, setTreeTurnRefreshTick] = useState(0);
  // One agent run may be active per thread; runs in other threads are
  // independent, so starting/stopping one never blocks the rest.
  const [activeRunsByThread, setActiveRunsByThread] = useState<Record<string, string>>({});
  // Suggestions are ephemeral and belong to the model that made them.
  // Older remote hosts may omit the model id.
  const [promptSuggestions, setPromptSuggestions] = useState<Record<string, { text: string; modelId?: string }>>({});
  // The run that most recently started on each thread. A suggestion lands a
  // moment after its run's result; one from an older run (the user already
  // sent again, maybe on another provider) is stale.
  const latestStartedRunByThread = useRef(new Map<string, string>());
  const activeRunsByThreadRef = useRef(activeRunsByThread);
  useEffect(() => {
    activeRunsByThreadRef.current = activeRunsByThread;
  }, [activeRunsByThread]);
  const activeRunId = selectedThreadId ? (activeRunsByThread[selectedThreadId] ?? null) : null;
  const isSending = Boolean(activeRunId);
  // Per-run metadata retained for the full lifetime of an active run id
  // (including Claude background-wait after runOutputMessages drops the
  // foreground bubble) until clearActiveRun releases the run.
  const activeRunMetaRef = useRef(new Map<string, ActiveRunTracking>());
  // Pinned active-run model/steer state for remote mirrors while running,
  // independent of mutable hostSettings or next-turn picks.
  const remoteActiveRunsRef = useRef(
    new Map<string, Pick<ActiveRunTracking, 'modelId' | 'dispatchModelId' | 'steerSupported'>>()
  );
  const clearActiveRun = useCallback((runId: string) => {
    activeRunMetaRef.current.delete(runId);
    setActiveRunsByThread((current) => {
      const next: Record<string, string> = {};
      let changed = false;
      for (const [threadId, id] of Object.entries(current)) {
        if (id === runId) changed = true;
        else next[threadId] = id;
      }
      return changed ? next : current;
    });
  }, []);
  const [agentModels, setAgentModels] = useState<AgentModel[]>(fallbackAgentModels);
  // Whether agentModels holds the main process's list (with availability)
  // rather than the static fallback, which claims every model is usable.
  const [agentModelsLoaded, setAgentModelsLoaded] = useState(false);
  const [textGenerationPromptDismissed, setTextGenerationPromptDismissed] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  // Settings → General → Text generation drives its own copy of the picker
  // state so opening it never disturbs the composer's picker.
  const [utilityModelPickerOpen, setUtilityModelPickerOpen] = useState(false);
  const [utilityModelSearch, setUtilityModelSearch] = useState('');
  const [utilityModelTab, setUtilityModelTab] = useState<AgentProviderId>('codex');
  const [threadReaderSupport, setThreadReaderSupport] = useState<{
    providerId: AgentProviderId;
    supported: boolean;
  } | null>(null);
  // Slash-command menu (Claude Code style): the real command list reported by
  // each project's Claude session (the menu itself lives in the Composer).
  const [slashCommandsByProject, setSlashCommandsByProject] = useState<
    Record<string, SlashCommandInfo[]>
  >({});
  const [antigravitySlashCommandsByProject, setAntigravitySlashCommandsByProject] = useState<
    Record<string, SlashCommandInfo[]>
  >({});
  const [grokSlashCommandsByProject, setGrokSlashCommandsByProject] = useState<
    Record<string, SlashCommandInfo[]>
  >({});
  const [codexSlashCommandsByProject, setCodexSlashCommandsByProject] = useState<
    Record<string, SlashCommandInfo[]>
  >({});
  const [activeProviderTab, setActiveProviderTab] = useState<AgentProviderId>('grok');
  const [codexSettingsOpen, setCodexSettingsOpen] = useState(false);
  const [accessModeOpen, setAccessModeOpen] = useState(false);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [projectPickerView, setProjectPickerView] = useState<ProjectPickerView>('projects');
  const openProjectPicker = useCallback(() => {
    setProjectPickerView('projects');
    setProjectPickerOpen(true);
  }, []);
  const openAddProjectPicker = useCallback(() => {
    setProjectPickerView('add-project');
    setProjectPickerOpen(true);
  }, []);
  const closeProjectPicker = useCallback(() => setProjectPickerOpen(false), []);
  const [branchPickerOpen, setBranchPickerOpen] = useState(false);
  const [creatingBranch, setCreatingBranch] = useState(false);

  useEffect(() => {
    if (!branchPickerOpen) setCreatingBranch(false);
  }, [branchPickerOpen]);
  const [openWithApps, setOpenWithApps] = useState<Array<{ id: string; name: string; icon: string | null }>>([]);
  const [openWithOpen, setOpenWithOpen] = useState(false);
  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [threadMenuOpen, setThreadMenuOpen] = useState(false);
  const [goalMenuOpen, setGoalMenuOpen] = useState(false);
  // The shell bar's thread title rename ("shell:<id>").
  const [threadRenameKey, setThreadRenameKey] = useState<string | null>(null);
  const [savedViewsSectionOpen, setSavedViewsSectionOpen] = useState(true);
  // Threads whose Durango workspace is being created (before their first
  // turn) or removed. Mirrored in refs so turn dispatch, which reads state at
  // call time, never starts an agent while its working directory is changing.
  const [workspaceSetupThreadIds, setWorkspaceSetupThreadIds] = useState<Record<string, boolean>>({});
  const workspaceSetupThreadIdsRef = useRef<Set<string>>(new Set());
  const [workspaceRemovalThreadIds, setWorkspaceRemovalThreadIds] = useState<Record<string, boolean>>({});
  const workspaceRemovalThreadIdsRef = useRef<Set<string>>(new Set());
  const markWorkspaceThreads = useCallback(
    (kind: 'setup' | 'removal', threadIds: Iterable<string>, pending: boolean) => {
      const ref = kind === 'setup' ? workspaceSetupThreadIdsRef : workspaceRemovalThreadIdsRef;
      const setIds = kind === 'setup' ? setWorkspaceSetupThreadIds : setWorkspaceRemovalThreadIds;
      const ids = [...threadIds];
      for (const threadId of ids) {
        if (pending) ref.current.add(threadId);
        else ref.current.delete(threadId);
      }
      setIds((current) => {
        const next = { ...current };
        for (const threadId of ids) {
          if (pending) next[threadId] = true;
          else delete next[threadId];
        }
        return next;
      });
    },
    []
  );
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('account');
  // "Edit" on an earlier user message: its text is in the composer, and the
  // next send from that thread replaces it and everything after it.
  const [editingMessages, setEditingMessages] = useState<
    Record<string, { messageId: string; previousDraft: { text: string; attachments: FileAttachment[] } }>
  >({});
  const [revealedProviderEmails, setRevealedProviderEmails] = useState<Record<string, boolean>>({});
  const [revealedAccountIdentity, setRevealedAccountIdentity] = useState<string | null>(null);
  const [expandedProviderOptions, setExpandedProviderOptions] = useState<Record<string, boolean>>({});
  const projectPickerRef = useRef<HTMLDivElement>(null);
  const branchPickerRef = useRef<HTMLDivElement>(null);
  const openWithRef = useRef<HTMLDivElement>(null);
  const threadSearchRef = useRef<HTMLDivElement>(null);
  const threadMenuRef = useRef<HTMLDivElement>(null);
  const goalMenuRef = useRef<HTMLDivElement>(null);
  const runOutputMessages = useRef(
    new Map<string, { threadId: string; messageId: string; modelId?: string }>()
  );
  // Tracks auto-seeded first-turn titles waiting on a provider-native title
  // (e.g. Antigravity ACP `session_info_update`) so we never cold-spawn a
  // redundant title subprocess when the provider names the session itself.
  const pendingNativeTitles = useRef(
    new Map<
      string,
      { expectedTitle: string; titleSeed: string; workingDir: string; deferFallback: boolean }
    >()
  );
  // Threads whose next turn starts from a queued answer to the agent's own
  // request: that turn's run continues the agent's work (Message.continuation).
  const continuationTurnsRef = useRef(new Set<string>());
  // `/btw` side-question runs, routed to a thread's btwExchanges instead of
  // its transcript. Kept separate from runOutputMessages so aside runs never
  // touch thread status, queued-message dispatch, or the active-run map.
  const btwRuns = useRef(new Map<string, { threadId: string; exchangeId: string; providerId: ProviderId; modelId: string }>());
  // Provider-native subagents streamed by main (subagent/subagent-chunk/
  // subagent-activity events): `${parentThreadId}:${providerId}:${subagentId}`
  // → the child thread + agent-run message their transcript streams into.
  const nativeSubagentTargets = useRef(new Map<string, { threadId: string; messageId: string }>());
  // Subagents whose events arrived with no thread to bind to (keys as above).
  const unboundNativeSubagents = useRef(new Set<string>());
  const agentModelsRef = useRef<AgentModel[]>(fallbackAgentModels);
  const startRemoteTurnRef = useRef<
    (threadId: string, promptText: string, attachments?: FileAttachment[]) => Promise<{ ok: boolean; error?: string }>
  >(
    async () => ({ ok: false, error: 'Remote control is not ready.' })
  );
  const startTurnForThreadRef = useRef<
    | ((
        threadId: string,
        promptText: string,
        attachments: FileAttachment[],
        claimStart?: (threadId?: string) => Promise<boolean>,
        applyClaimedSettings?: () => void,
        extraContext?: string,
        fromAgent?: boolean,
        botTurnTrigger?: { trigger: 'person' | 'ship_button' | 'external'; changeId?: string; surface?: string } | null,
        turnOptions?: {
          followUpAccess?: RemoteCommandRequest['command']['accessMode'];
          suppressPromptSuggestions?: boolean;
          codexCompact?: boolean;
          claudeCompact?: boolean;
          codexPlan?: boolean;
          codexApprovedPlan?: string;
          queuedMessageId?: string;
          questionAnswers?: Message['questionAnswers'];
          omitUserMessage?: boolean;
          continuation?: boolean;
          humanInput?: boolean;
          initialActivities?: InitialAgentActivity[];
          initialStatusText?: string;
          actionCompletions?: Message['actionCompletions'];
          subagentReports?: BackgroundSubagentReport[];
          shouldCancel?: () => boolean;
          hopDepth?: number;
          remoteOriginChain?: string[];
          preserveRemoteHop?: boolean;
        }
      ) => Promise<ThreadTurnStartResult>)
    | null
  >(null);
  const handleContinueRetryableErrorRef = useRef<
    (threadId: string, messageId: string, mode: 'continue' | 'retry') => Promise<{ ok: boolean; error?: string }>
  >(async () => ({ ok: false, error: 'Retry handler is not ready.' }));
  // Full untruncated subagent reports per continuation run message id so
  // clicking Retry on a failed report-delivery turn resends the exact report
  // silently (fallback after restart re-reads each childThreadId's transcript).
  const subagentReportPromptsByMessageIdRef = useRef(new Map<string, BackgroundSubagentReport[]>());
  // Background subagent report delivery state (main/background-subagents.js):
  // uncollected reports stay in main until acknowledged after startup, never
  // stored in thread.queuedMessages (so they never flash as user bubbles or
  // dump into the composer on Stop, and survive renderer reloads).
  const subagentReportThreadsRef = useRef(new Set<string>());
  // Tracks active remote-delegated hop context per thread so subagents spawned
  // from a remote-spawned or remote-steered turn inherit hopDepth & chain.
  const remoteTurnHopByThreadRef = useRef(
    new Map<string, { hopDepth: number; remoteOriginChain?: string[] }>()
  );
  // Bumped by stopThreadTree so an in-flight turn preflight aborts before runAgentTurn.
  const stoppedPendingTurnGenRef = useRef(new Map<string, number>());
  const existingRemoteHopForThread = useCallback(
    (threadId: string, thread: Thread | undefined): { hopDepth: number; remoteOriginChain?: string[] } | null => {
      const mem = remoteTurnHopByThreadRef.current.get(threadId);
      const persistedDepth =
        typeof thread?.remoteHopDepth === 'number' && thread.remoteHopDepth >= 1
          ? Math.floor(thread.remoteHopDepth)
          : 0;
      const spawnedFloor = thread?.spawnedBy ? 1 : 0;
      const hopDepth = Math.max(mem?.hopDepth ?? 0, persistedDepth, spawnedFloor);
      if (hopDepth < 1) return null;
      const mergedChain = [
        ...new Set([
          ...(Array.isArray(thread?.remoteOriginChain) ? thread.remoteOriginChain : []),
          ...(mem?.remoteOriginChain ?? []),
        ]),
      ];
      return {
        hopDepth,
        ...(mergedChain.length > 0 ? { remoteOriginChain: mergedChain } : {}),
      };
    },
    []
  );
  const takingSubagentReportsRef = useRef(new Set<string>());
  const subagentReportRetryAfterRef = useRef(new Map<string, number>());
  const subagentReportGenerationRef = useRef(new Map<string, number>());
  // Child threads currently awaiting loadThreadMessages to report their final
  // result back to main (`childThreadId -> spawnId`). Stop/Delete removes the
  // entry so a late transcript load never reports `ok: true` after cancellation.
  const reportingSubagentSpawnsRef = useRef(new Map<string, string>());
  const clearPendingSubagentReports = useCallback(
    (threadIds: Iterable<string>, { discardInMain = true }: { discardInMain?: boolean } = {}) => {
      const ids: string[] = [];
      for (const threadId of threadIds) {
        if (!threadId) continue;
        ids.push(threadId);
        subagentReportGenerationRef.current.set(
          threadId,
          (subagentReportGenerationRef.current.get(threadId) ?? 0) + 1
        );
        subagentReportThreadsRef.current.delete(threadId);
        subagentReportRetryAfterRef.current.delete(threadId);
      }
      if (discardInMain && ids.length > 0) {
        void window.orion?.discardSubagentReports?.(ids);
      }
    },
    []
  );
  const pendingTurnStartsRef = useRef(new Set<string>());
  // Threads on another machine stopped here while their turn was still
  // starting there: stopped there once the start completes.
  const stopRemoteAfterStartRef = useRef(new Set<string>());
  // In-flight remoteStopTurn promises per mirror thread: deduplicates repeat
  // Stop clicks and lets an immediate follow-up Send wait for the stop to land.
  const stoppingRemoteThreadsRef = useRef(new Map<string, Promise<void>>());
  // In-flight host stopThreadTree promises per root thread: coalesces
  // concurrent Stop commands arriving while process shutdown is still running.
  const stoppingThreadTreesRef = useRef(new Map<string, Promise<boolean>>());
  // A steer reserves its thread synchronously, before linked-task refreshes or
  // transcript saves yield. This preserves submission order and prevents two
  // steers from consuming the same uninjected Board context.
  const steeringCoordinatorRef = useRef(createThreadSteeringCoordinator());
  const cancelPendingSteersAndCompletions = useCallback((threadIds: Iterable<string>) => {
    const state = useOrionStore.getState();
    const ids = [...threadIds];
    steeringCoordinatorRef.current.cancel(ids);
    for (const id of ids) {
      if (findThread(state.threads, id)?.pendingActionCompletions?.length) {
        state.updateThread(id, { pendingActionCompletions: undefined });
      }
    }
  }, []);
  // Each pane scrolls its own transcript, so the DOM refs and the pinned/offset
  // bookkeeping are per thread rather than per shell. Entries are plain objects
  // created on demand — no hooks — so a pane opening mid-render is fine.
  const paneChatRefsRef = useRef(new Map<string, PaneChatRefs>());
  const paneChatRefs = useCallback((threadId: string): PaneChatRefs => {
    const existing = paneChatRefsRef.current.get(threadId);
    if (existing) return existing;
    const created: PaneChatRefs = {
      chatScrollRef: { current: null },
      chatEndRef: { current: null },
      chatPinnedRef: { current: true },
      chatScrollTopRef: { current: 0 },
    };
    paneChatRefsRef.current.set(threadId, created);
    return created;
  }, []);
  // Per-thread transcript positions, owned here so they survive ChatTranscript
  // unmounting (Code tab) and are shared by every thread the switcher can reach.
  const chatScrollPositionsRef = useRef(new Map<string, ChatScrollPosition>());
  // Sending or receiving in a thread sticks its transcript to the bottom. Any
  // pane showing that thread follows along, not just the focused one.
  const pinThreadToBottom = useCallback(
    (threadId: string) => {
      paneChatRefs(threadId).chatPinnedRef.current = true;
      const saved = chatScrollPositionsRef.current.get(threadId);
      if (saved && !saved.pinned) {
        chatScrollPositionsRef.current.set(threadId, {
          top: saved.top,
          pinned: true,
          windowStartId: null,
          anchor: null,
        });
      }
    },
    [paneChatRefs]
  );
  const modelPickerRef = useRef<HTMLDivElement>(null);
  const utilityModelPickerRef = useRef<HTMLDivElement>(null);
  const skillsPickerRef = useRef<HTMLDivElement>(null);
  const [skillsPopoverOpen, setSkillsPopoverOpen] = useState(false);
  const [composerSkills, setComposerSkills] = useState<SkillEntry[]>([]);
  const [composerSkillsLoading, setComposerSkillsLoading] = useState(false);
  const composerSkillsSeqRef = useRef(0);
  const selectedThreadProjectPathRef = useRef<string | null>(null);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const codexContextRef = useRef<CodexContextHandle>(null);
  const [initialSkillsSubtab, setInitialSkillsSubtab] = useState<'skills' | 'mcps'>('skills');
  const codexSettingsRef = useRef<HTMLDivElement>(null);
  const accessModeRef = useRef<HTMLDivElement>(null);
  // Composer controls collapse into one overflow menu when the row runs out of
  // room (narrow split panes); see composerControlsCompact below.
  const composerMenuRef = useRef<HTMLDivElement>(null);
  const composerMenuPopoverRef = useRef<HTMLDivElement>(null);
  const [composerMenuOpen, setComposerMenuOpen] = useState(false);
  const [composerMenuSection, setComposerMenuSection] = useState<ComposerMenuSection>(null);
  const [composerControlsCompact, setComposerControlsCompact] = useState(false);
  const composerControlsWidthRef = useRef<number | null>(null);
  const composerControlsNeededWidthRef = useRef(0);
  const composerControlsObserverRef = useRef<ResizeObserver | null>(null);
  // A callback ref, not useEffect: the composer unmounts and remounts as panes
  // take focus, and the row has to be re-measured each time. Only update React
  // state when the compact boolean actually flips so dragging the sidebar or
  // split dividers does not re-render App.tsx on every pixel.
  const composerControlsRef = useCallback((node: HTMLDivElement | null) => {
    composerControlsObserverRef.current?.disconnect();
    composerControlsObserverRef.current = null;
    if (!node) {
      // Unmeasured means "assume there is room", so the full-width composer
      // never flashes the compact menu on mount.
      composerControlsWidthRef.current = null;
      setComposerControlsCompact(false);
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const width = entries[entries.length - 1]?.contentRect.width;
      if (typeof width === 'number') {
        composerControlsWidthRef.current = width;
        const nextCompact = width < composerControlsNeededWidthRef.current;
        setComposerControlsCompact((prev) => (prev === nextCompact ? prev : nextCompact));
      }
    });
    observer.observe(node);
    composerControlsObserverRef.current = observer;
  }, []);

  useEffect(() => () => composerControlsObserverRef.current?.disconnect(), []);

  // Everything the main view needs to render one thread. The split view shows
  // up to MAX_THREAD_PANES threads at once, so this has to resolve per thread
  // rather than only for the focused one.
  const threadViewContext = useCallback(
    (thread: Thread | undefined) => {
      const project = thread ? (findProjectById({ projects, noProject }, thread.projectId) ?? null) : null;
      const workspacePending = Boolean(thread && workspaceSetupThreadIds[thread.id]);
      const workspaceRemoving = Boolean(thread && workspaceRemovalThreadIds[thread.id]);
      const workspaceUnavailable = workspacePending || workspaceRemoving;
      // Threads with a Durango workspace work inside it.
      const projectPath = workspaceUnavailable
        ? undefined
        : (thread?.durangoWorkspace?.workingDir ?? project?.path);
      const mediaBaseDirs = replyBaseDirs(thread, projectPath);
      return { project, workspacePending, workspaceRemoving, workspaceUnavailable, projectPath, mediaBaseDirs };
    },
    [noProject, projects, workspaceRemovalThreadIds, workspaceSetupThreadIds]
  );

  const selectedThread = threads.find((t) => t.id === selectedThreadId);
  const selectedThreadContext = threadViewContext(selectedThread);
  // Per-pane pending user actions & subagent question sources, keyed by content
  // so streaming output doesn't re-render the cards every token.
  const paneUserActionsCacheRef = useRef(new Map<string, { key: string; value: PendingUserAction[] }>());
  const stablePaneUserActions = useCallback(
    (threadId: string): PendingUserAction[] => {
      const next = pendingUserActions(threads, threadId);
      const key = JSON.stringify(next);
      const cached = paneUserActionsCacheRef.current.get(threadId);
      if (cached && cached.key === key) return cached.value;
      paneUserActionsCacheRef.current.set(threadId, { key, value: next });
      return next;
    },
    [threads]
  );
  const paneQuestionSubagentsCacheRef = useRef(
    new Map<string, { key: string; value: ReturnType<typeof subagentQuestionSources> }>()
  );
  const stablePaneQuestionSubagents = useCallback(
    (threadId: string) => {
      const next = subagentQuestionSources(threads, threadId);
      const key = JSON.stringify(next);
      const cached = paneQuestionSubagentsCacheRef.current.get(threadId);
      if (cached && cached.key === key) return cached.value;
      paneQuestionSubagentsCacheRef.current.set(threadId, { key, value: next });
      return next;
    },
    [threads]
  );
  // A thread on another machine by its id there (names the subagent there
  // that asked a question).
  const remoteThreadTitle = useCallback(
    (machineId: string, hostThreadId: string) =>
      useOrionStore
        .getState()
        .threads.find((thread) => thread.remote?.machineId === machineId && thread.remote.threadId === hostThreadId)
        ?.title,
    []
  );
  const selectedThreadProject = selectedThreadContext.project;
  const selectedThreadWorkspacePending = selectedThreadContext.workspacePending;
  const selectedThreadWorkspaceRemoving = selectedThreadContext.workspaceRemoving;
  const selectedThreadWorkspaceUnavailable = selectedThreadContext.workspaceUnavailable;
  const selectedThreadProjectPath = selectedThreadContext.projectPath;
  // threadViewContext returns a fresh array per call; every pane re-derives one
  // on each render, which would defeat ChatTranscript's memo. Hand back the
  // previous array whenever the dirs are unchanged so identity tracks content.
  const mediaBaseDirsCacheRef = useRef(new Map<string, string[]>());
  const stableMediaBaseDirs = useCallback((threadId: string, dirs: string[]) => {
    const cached = mediaBaseDirsCacheRef.current.get(threadId);
    if (cached && cached.length === dirs.length && cached.every((dir, index) => dir === dirs[index])) {
      return cached;
    }
    mediaBaseDirsCacheRef.current.set(threadId, dirs);
    return dirs;
  }, []);
  // Card placement survives switching to Code and back, but each simultaneously
  // mounted transcript owns an independent position, collapse state, and
  // dismissed plan id.
  type TasksCardState = {
    position: { x: number; y: number } | null;
    collapsed: boolean;
    dismissedFor: string | null;
  };
  const [tasksCardStates, setTasksCardStates] = useState<Record<string, TasksCardState>>({});
  const updateTasksCardState = useCallback(
    (threadId: string, update: (current: TasksCardState) => TasksCardState) => {
      setTasksCardStates((states) => {
        const current = states[threadId] ?? {
          position: null,
          collapsed: false,
          dismissedFor: null,
        };
        return { ...states, [threadId]: update(current) };
      });
    },
    []
  );
  const moveTasksCard = useCallback(
    (threadId: string, position: { x: number; y: number }) => {
      updateTasksCardState(threadId, (current) => ({ ...current, position }));
    },
    [updateTasksCardState]
  );
  const toggleTasksCard = useCallback(
    (threadId: string) => {
      updateTasksCardState(threadId, (current) => ({ ...current, collapsed: !current.collapsed }));
    },
    [updateTasksCardState]
  );
  const dismissTasksCard = useCallback(
    (threadId: string, messageId: string) => {
      updateTasksCardState(threadId, (current) => ({ ...current, dismissedFor: messageId }));
    },
    [updateTasksCardState]
  );
  // Selecting a thread no longer forces the transcript to the bottom — the
  // transcript restores that thread's own position (bottom for never-visited
  // ones). Per-thread refs, memo caches, and ephemeral UI state for deleted
  // threads are pruned here so long sessions track only the live thread set.
  useEffect(() => {
    const liveThreadIds = new Set(threads.map((thread) => thread.id));
    const pruneMap = (map: Map<string, unknown>) => {
      for (const threadId of map.keys()) {
        if (!liveThreadIds.has(threadId)) map.delete(threadId);
      }
    };
    pruneMap(chatScrollPositionsRef.current);
    pruneMap(paneChatRefsRef.current);
    pruneMap(paneUserActionsCacheRef.current);
    pruneMap(paneQuestionSubagentsCacheRef.current);
    pruneMap(mediaBaseDirsCacheRef.current);
    const dropStale = <T,>(states: Record<string, T>) => {
      const staleThreadIds = Object.keys(states).filter((threadId) => !liveThreadIds.has(threadId));
      if (staleThreadIds.length === 0) return states;
      const next = { ...states };
      for (const threadId of staleThreadIds) delete next[threadId];
      return next;
    };
    setTasksCardStates(dropStale);
    setPromptSuggestions(dropStale);
  }, [threads]);
  // A deleted thread's devices: end its agent-device sessions and shut down
  // devices Durango Code booted. Main ignores threads that never opened one.
  const deviceThreadIdsRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    const liveThreadIds = new Set(threads.map((thread) => thread.id));
    const previous = deviceThreadIdsRef.current;
    deviceThreadIdsRef.current = liveThreadIds;
    if (!previous) return;
    for (const threadId of previous) {
      if (!liveThreadIds.has(threadId)) void window.orion?.closeThreadDevices?.(threadId);
    }
  }, [threads]);
  const selectedProject =
    findProjectById({ projects, noProject }, selectedProjectId) ?? selectedThreadProject ?? null;
  const latestThreadProjectId = useMemo(() => {
    let latestProjectId: string | null = null;
    let latestCreatedAt = -Infinity;
    for (const thread of threads) {
      const createdAt = new Date(thread.createdAt).getTime();
      if (createdAt > latestCreatedAt) {
        latestCreatedAt = createdAt;
        latestProjectId = thread.projectId;
      }
    }
    return latestProjectId;
  }, [threads]);
  // May be the No project pseudo-project (the user's current choice, or the
  // only option before any project is added).
  const defaultNewThreadProject =
    selectedProject ??
    findProjectById({ projects, noProject }, latestThreadProjectId) ??
    projects[0] ??
    noProject ??
    null;
  // Unsent composer drafts are kept per thread so switching threads swaps the
  // draft instead of carrying it along, and a fresh thread starts with an
  // empty composer. Non-empty ones are also saved with the store
  // (composerDrafts), so they survive a restart. The draft lives in this
  // controller, not in App state: typing re-renders only the Composer, and
  // the store gets the draft debounced (flushed on switch, send, blur, hide
  // and unload) instead of on every keystroke.
  const composerDraftKey = selectedThreadId ?? null;
  // Empty threads whose composer has been typed into (or given an attachment)
  // this session, or that came back from the last one with a saved draft.
  // Sidebar v2 lists a blank draft only once it is in here, so the fresh
  // composer opened after a snooze or settle stays out of the list.
  const [typedDraftThreadIds, setTypedDraftThreadIds] = useState<ReadonlySet<string>>(() => new Set());
  const [composerDraft] = useState(() =>
    createComposerDraftController({
      load: (threadId) => useOrionStore.getState().composerDrafts[threadId],
      save: (threadId, draft) => {
        const state = useOrionStore.getState();
        // A debounced save landing after its thread was deleted must not
        // bring the draft back as an orphan.
        if (!(threadId in state.composerDrafts) && !state.threads.some((thread) => thread.id === threadId)) return;
        state.setComposerDraft(threadId, draft);
      },
      // Once per thread per session, not per keystroke.
      onDraftTyped: (threadId) =>
        setTypedDraftThreadIds((prev) => (prev.has(threadId) ? prev : new Set(prev).add(threadId))),
    })
  );
  const hasComposerDraft = (threadId: string) => composerDraft.hasThreadDraft(threadId);
  // Mid-run, a non-empty draft adds the queue/steer buttons, which the
  // controls row's width estimate counts. A boolean that is only read while a
  // run is active: typing re-renders App at most when the draft turns
  // empty/non-empty during a run, and clearing it on send never does.
  const composerHasDraft = useSyncExternalStore(
    composerDraft.subscribe,
    () => isSending && composerDraft.hasActiveContent()
  );
  // Swap drafts in the same commit that selects the thread, so the composer
  // never shows the previous thread's draft for a frame. Starts from no key,
  // so the first selected thread's saved draft is restored, not overwritten.
  useLayoutEffect(() => {
    composerDraft.switchTo(composerDraftKey);
  }, [composerDraft, composerDraftKey]);
  // Pending drafts reach the store before the window can go away: on unload
  // (ahead of the store's synchronous write), on blur and when hidden.
  useEffect(() => {
    const flush = () => composerDraft.flush();
    const flushWhenHidden = () => {
      if (document.visibilityState === 'hidden') composerDraft.flush();
    };
    const stopUnloadFlush = flushIntoStoreBeforeUnload(flush);
    window.addEventListener('blur', flush);
    document.addEventListener('visibilitychange', flushWhenHidden);
    return () => {
      stopUnloadFlush();
      window.removeEventListener('blur', flush);
      document.removeEventListener('visibilitychange', flushWhenHidden);
      composerDraft.flush();
    };
  }, [composerDraft]);

  // The spawn-request listener mounts once; it reads the live model catalog
  // through this ref instead of a stale closure.
  useEffect(() => {
    agentModelsRef.current = agentModels;
  }, [agentModels]);

  const canChangeSelectedThreadProject =
    !!selectedThread &&
    !selectedThread.durangoWorkspace &&
    !selectedThreadWorkspacePending &&
    selectedThread.summary.messageCount === 0 &&
    selectedThread.status === 'idle' &&
    !isSending;

  const botsTabOpen = useOrionStore((state) => state.sidebarTab === 'bots');
  const sidebarV3View = useOrionStore((state) => state.sidebarV3Settings?.view ?? 'bot');
  // The Bots tab showing a bot, sweep inbox, or the projects window: no thread is on screen.
  const v3AwayFromThread = activeTab === 'agents' && botsTabOpen && sidebarV3View !== 'thread';
  // ...and on a bot (not projects or sweep): the bot's header takes the title spot.
  const v3BotOnScreen = v3AwayFromThread && sidebarV3View !== 'projects' && sidebarV3View !== 'project' && sidebarV3View !== 'sweep';
  const shellTitle = v3AwayFromThread
    ? sidebarV3View === 'projects' || sidebarV3View === 'project'
      ? 'Projects'
      : sidebarV3View === 'sweep'
        ? 'Inbox'
        : 'Bots'
    : activeTab === 'agents'
      ? (selectedThread?.title ?? 'New thread')
      : activeFilePath
        ? (activeFilePath.split(/[\\/]/).pop() ?? 'Code')
        : 'Code';
  const shellSubtitle =
    activeTab === 'agents'
      ? undefined
      : workspacePath
        ? (workspacePath.split(/[\\/]/).pop() ?? workspacePath)
        : undefined;
  const effectiveDefaultModelId = defaultModelId ?? defaultAgentModelId;
  const selectedAgentModel = findAgentModel(agentModels, selectedThread?.modelId ?? effectiveDefaultModelId);
  // Claude Code CLI threads host the interactive `claude` TUI in an embedded
  // terminal; the composer feeds the PTY instead of dispatching agent turns.
  const isTerminalThread = selectedAgentModel?.id === claudeCodeCliModelId;
  // MCP servers connected to Orion (Settings → Skills & MCPs): the composer's
  // @-mention list and the per-turn attachment resolution read this copy.
  const [orionMcps, setOrionMcps] = useState<OrionMcpEntry[]>([]);
  const orionMcpsRef = useRef<OrionMcpEntry[]>([]);
  useEffect(() => {
    let active = true;
    const focusCooldown = createFocusCooldown(10_000);
    const load = async () => {
      focusCooldown.mark();
      try {
        const result = await window.orion?.listOrionMcps?.();
        if (active && result?.ok) {
          orionMcpsRef.current = result.servers;
          setOrionMcps(result.servers);
        }
      } catch {
        // Keep the last known list; the composer simply offers fewer mentions.
      }
    };
    const onFocus = () => {
      focusCooldown.trigger(() => {
        if (active) void load();
      });
    };
    void load();
    window.addEventListener(ORION_MCPS_CHANGED_EVENT, load);
    window.addEventListener('focus', onFocus);
    return () => {
      active = false;
      focusCooldown.cancel();
      window.removeEventListener(ORION_MCPS_CHANGED_EVENT, load);
      window.removeEventListener('focus', onFocus);
    };
  }, []);
  const attachedOrionMcps = useMemo(() => {
    const ids = selectedThread?.mcpServerIds ?? [];
    return orionMcps.filter((server) => ids.includes(server.id));
  }, [orionMcps, selectedThread?.mcpServerIds]);
  // Provider-native subagent transcripts are read-only mirrors of a CLI's
  // internal agent — there is no session of their own to talk to. Steering
  // happens from the parent thread.
  const isNativeSubagentThread = Boolean(selectedThread?.subagent);
  const selectedCodexReasoningOptions = codexReasoningOptionsForModel(selectedAgentModel);
  const selectedCodexReasoning = getEffectiveCodexReasoningEffort(
    selectedAgentModel,
    selectedThread?.codexReasoningEffort
  );
  const codexServiceTierOptions = codexServiceTiersForModel(selectedAgentModel);
  const selectedCodexServiceTier = codexServiceTierOptions.find(
    (option) => option.value === selectedThread?.codexServiceTier
  )?.value ?? defaultCodexServiceTier;
  const selectedCodexReasoningLabel =
    selectedCodexReasoningOptions.find((option) => option.value === selectedCodexReasoning)?.label ?? 'Medium';
  const selectedCodexServiceTierLabel =
    codexServiceTierOptions.find((option) => option.value === selectedCodexServiceTier)?.label ?? 'Standard';
  const selectedClaudeReasoningOptions = claudeReasoningOptionsForModel(selectedAgentModel);
  const selectedClaudeReasoning = getEffectiveClaudeReasoningEffort(
    selectedAgentModel,
    selectedThread?.claudeReasoningEffort
  );
  const selectedClaudeContextWindow = selectedThread?.claudeContextWindow ?? defaultClaudeContextWindow;
  const effectiveClaudeContextWindow = getEffectiveClaudeContextWindow(selectedAgentModel, selectedClaudeContextWindow);
  const selectedClaudeReasoningLabel =
    selectedClaudeReasoningOptions.find((option) => option.value === selectedClaudeReasoning)?.label ?? 'High';
  const selectedClaudeContextWindowLabel =
    claudeContextWindowOptions.find((option) => option.value === effectiveClaudeContextWindow)?.label ?? '200k';
  const selectedGrokReasoningOptions = grokReasoningOptionsForModel(selectedAgentModel);
  const selectedGrokReasoning = getEffectiveGrokReasoningEffort(
    selectedAgentModel,
    selectedThread?.grokReasoningEffort
  );
  const selectedGrokReasoningLabel =
    selectedGrokReasoningOptions.find((option) => option.value === selectedGrokReasoning)?.label ?? 'High';
  const selectedGrokServiceTierOptions = grokServiceTiersForModel(selectedAgentModel);
  const selectedGrokServiceTier = getEffectiveGrokServiceTier(
    selectedAgentModel,
    selectedThread?.grokServiceTier
  );
  const selectedGrokServiceTierLabel =
    selectedGrokServiceTierOptions.find((option) => option.value === selectedGrokServiceTier)?.label ??
    'Standard';
  const selectedMuseReasoningOptions = museReasoningOptionsForModel(selectedAgentModel);
  const selectedMuseReasoning = getEffectiveMuseReasoningEffort(
    selectedAgentModel,
    selectedThread?.museReasoningEffort
  );
  const selectedMuseReasoningLabel =
    selectedMuseReasoningOptions.find((option) => option.value === selectedMuseReasoning)?.label ?? 'High';
  const selectedAntigravityReasoningOptions = antigravityReasoningOptionsForModel(selectedAgentModel);
  const selectedAntigravityReasoning = getEffectiveAntigravityReasoningEffort(
    selectedAgentModel,
    legacyAntigravityEffortForThread(selectedThread, selectedAgentModel)
  );
  const selectedAntigravityReasoningLabel =
    selectedAntigravityReasoningOptions.find((option) => option.value === selectedAntigravityReasoning)?.label ??
    'High';
  const selectedAntigravitySettingsSummary = (() => {
    const hasOverrides =
      !selectedThread?.remote && hasAntigravityScopeOverrides(selectedThread?.antigravityOverrides);
    if (selectedAntigravityReasoningOptions.length > 0) {
      return hasOverrides
        ? `${selectedAntigravityReasoningLabel} · Custom`
        : selectedAntigravityReasoningLabel;
    }
    return hasOverrides ? 'Custom' : 'Options';
  })();
  const selectedOpenCodeReasoningOptions = openCodeReasoningOptionsForModel(selectedAgentModel);
  const selectedOpenCodeReasoning = getEffectiveOpenCodeReasoningEffort(
    selectedAgentModel,
    selectedThread?.openCodeReasoningEffort
  );
  const selectedOpenCodeReasoningLabel =
    selectedOpenCodeReasoningOptions.find((option) => option.value === selectedOpenCodeReasoning)?.label ??
    'Default';
  const selectedAccessMode = selectedThread?.accessMode ?? 'full-access';
  const selectedAccessModeOptions =
    selectedAgentModel?.providerId === 'antigravity' ? antigravityAccessModeOptions : accessModeOptions;
  const selectedAccessModeLabel =
    selectedAccessModeOptions.find((option) => option.value === selectedAccessMode)?.label ??
    antigravityAccessModeOptions.find((option) => option.value === selectedAccessMode)?.label ??
    'Full access';
  const shouldShowAgentSettings =
    !isTerminalThread &&
    (selectedAgentModel?.providerId === 'codex' ||
      selectedAgentModel?.providerId === 'claude' ||
      selectedAgentModel?.providerId === 'grok' ||
      selectedAgentModel?.providerId === 'muse' ||
      selectedAgentModel?.providerId === 'antigravity' ||
      (selectedAgentModel?.providerId === 'opencode' && selectedOpenCodeReasoningOptions.length > 1));
  const normalizedProviderSettings = useMemo(
    () => ({
      ...defaultProviderSettings,
      ...providerSettings,
    }),
    [providerSettings]
  );
  const suggestionsDisabled = (providerId?: AgentProviderId) => {
    const options = providerId && normalizedProviderSettings[providerId]?.options;
    return (providerId === 'codex' ? options?.codexPromptSuggestions : options?.promptSuggestions) === false;
  };
  const normalizedInstructionsSettings = useMemo(
    () => ({
      ...defaultInstructionsSettings,
      ...instructionsSettings,
      providerInstructions: {
        ...instructionsSettings?.providerInstructions,
      },
      modelInstructions: {
        ...instructionsSettings?.modelInstructions,
      },
    }),
    [instructionsSettings]
  );
  const threadReaderProviderId = isTerminalThread ? null : (selectedAgentModel?.providerId ?? null);
  useEffect(() => {
    let active = true;
    if (!threadReaderProviderId || !window.orion?.supportsThreadReader) {
      setThreadReaderSupport(null);
      return () => {
        active = false;
      };
    }
    void window.orion.supportsThreadReader(threadReaderProviderId).then(
      (supported) => {
        if (active) setThreadReaderSupport({ providerId: threadReaderProviderId, supported });
      },
      () => {
        if (active) setThreadReaderSupport({ providerId: threadReaderProviderId, supported: false });
      }
    );
    return () => {
      active = false;
    };
  }, [threadReaderProviderId]);
  const canReferenceThreads = hasThreadReaderSupport(threadReaderProviderId, threadReaderSupport);
  const enabledProviderIdsKey = agentProviders
    .map((provider) => provider.id)
    .filter((id) => normalizedProviderSettings[id as ProviderId]?.enabled !== false)
    .join(',');
  const enabledProviderIds = useMemo(
    () => (enabledProviderIdsKey ? enabledProviderIdsKey.split(',') : []),
    [enabledProviderIdsKey]
  );
  const enabledProviderIdSet = useMemo(() => new Set(enabledProviderIds), [enabledProviderIds]);

  const refreshAgentModels = useCallback(async (force = false, refreshClaude = force && enabledProviderIdSet.has('claude')) => {
    if (!window.orion?.listAgentModels) return;
    try {
      const models = await window.orion.listAgentModels({ force, refreshClaude });
      if (models.length > 0) {
        setAgentModels(withResolvedModelDescriptions(models));
        setAgentModelsLoaded(true);
      }
    } catch {
      // The fallback catalog remains usable when the bridge is unavailable.
    }
  }, [enabledProviderIdSet]);

  const {
    storeHydrated,
    missingProjectPaths,
    detectedProvidersState,
    detectingProviders,
    providerUpdateState,
    providerUpdatesChecking,
    providerUpdatesRunning,
    providerUpdateProgress,
    appUpdateState,
    appUpdateBusy,
    restartToUpdateConfirmOpen,
    whatsNew,
    authenticatingProviderId,
    verifyingProviderId,
    providerAuthCodePrompt,
    setProviderAuthCodePrompt,
    providerSignIn,
    cancelProviderSignIn,
    providerUpdatePrompt,
    cancelProviderUpdatePrompt,
    confirmProviderUpdatePrompt,
    updatingProviderId,
    handleUpdateProvider,
    accountState,
    accountLoading,
    accountBusy,
    computerUsePerms,
    computerUseBusyKind,
    workspaceSyncStatus,
    showWorkspaceSyncConsentPrompt,
    declineWorkspaceSyncConsent,
    acceptWorkspaceSyncConsent,
    terminalDurangoMemoryBlock,
    handleWorkspaceSyncNow,
    refreshDetectedProviders,
    refreshProviderUpdates,
    handleRequestComputerUsePermission,
    handleOpenChromeDebugSetup,
    handleUpdateProviders,
    handleCancelProviderUpdate,
    handleDismissProviderUpdateProgress,
    handleAppUpdateClick,
    cancelRestartToUpdate,
    confirmRestartToUpdate,
    dismissWhatsNew,
    handleStartAccountAuth,
    handleSignOutAccount,
    handleAuthenticateProvider,
  } = useAppLifecycleAndAuth({
    enabledProviderIds,
    onboardingCompleted,
    settingsOpen,
    settingsTab,
    workspacePath,
    projects,
    workspaceSyncSettings,
    setWorkspacePath,
    setNoProjectPath,
    setWorkspaceSyncSettings,
    setTypedDraftThreadIds,
    refreshAgentModels,
  });

  useEffect(() => {
    if (storeHydrated) return startEditorRecovery();
  }, [storeHydrated]);

  const storageStartupBlocked = useStorageStartupBlocked();
  const instructionSyncError = useInstructionSync(
    storeHydrated && !storageStartupBlocked && !accountLoading
      ? (accountState.authenticated ? accountState.user?.id ?? null : '')
      : null,
    settingsOpen && settingsTab === 'instructions'
  );
  const showOnboardingModal = storeHydrated && !storageStartupBlocked && !onboardingCompleted;
  const [showOnboardingSettingsHint, setShowOnboardingSettingsHint] = useState(false);
  const startedFreshRef = useRef(false);
  const userPickedModelRef = useRef(false);
  const lastAutoDefaultModelIdRef = useRef<string | null>(null);
  const defaultModelFromDetectionRef = useRef(false);

  if (showOnboardingModal) {
    startedFreshRef.current = true;
  }

  const applyOnboardingDefaultModel = useCallback(
    (pickedModelId: string | null) => {
      if (!pickedModelId) return;
      const state = useOrionStore.getState();
      if (state.defaultModelId !== pickedModelId) {
        setDefaultModelId(pickedModelId);
      }
      if (startedFreshRef.current && !userPickedModelRef.current) {
        const untouchedInitialThread =
          state.threads.length === 1 &&
          state.threads[0].summary.messageCount === 0 &&
          !state.threads[0].remote &&
          !state.threads[0].subagent &&
          (state.threads[0].modelId === defaultAgentModelId ||
            state.threads[0].modelId === lastAutoDefaultModelIdRef.current)
            ? state.threads[0]
            : null;
        if (untouchedInitialThread && untouchedInitialThread.modelId !== pickedModelId) {
          updateThread(untouchedInitialThread.id, { modelId: pickedModelId });
        }
      }
      lastAutoDefaultModelIdRef.current = pickedModelId;
    },
    [setDefaultModelId, updateThread]
  );

  // Default first-time users to one of their active detected subscriptions
  // rather than Grok 4.7 (which many users do not have installed).
  useEffect(() => {
    if (!storeHydrated) return;
    const hasDetection = Boolean(detectedProvidersState?.providers);
    const awaitingInitialDetection =
      startedFreshRef.current && !userPickedModelRef.current && hasDetection && !defaultModelFromDetectionRef.current;
    if (onboardingCompleted && !awaitingInitialDetection && (defaultModelId || userPickedModelRef.current)) {
      return;
    }
    const pickedModelId = pickDefaultModelForProviders({
      providers: detectedProvidersState?.providers,
      models: agentModels,
      enabledProviderIds: enabledProviderIdSet,
    });
    if (hasDetection) {
      defaultModelFromDetectionRef.current = true;
    }
    if (pickedModelId) {
      applyOnboardingDefaultModel(pickedModelId);
    }
  }, [
    agentModels,
    applyOnboardingDefaultModel,
    defaultModelId,
    detectedProvidersState,
    enabledProviderIdSet,
    onboardingCompleted,
    storeHydrated,
  ]);

  const handleCompleteOnboarding = useCallback(
    (showSettingsHint = false) => {
      const pickedModelId = pickDefaultModelForProviders({
        providers: detectedProvidersState?.providers,
        models: agentModels,
        enabledProviderIds: enabledProviderIdSet,
      });
      if (pickedModelId) {
        applyOnboardingDefaultModel(pickedModelId);
      }
      setOnboardingCompleted(true);
      if (showSettingsHint) {
        setShowOnboardingSettingsHint(true);
      }
    },
    [
      agentModels,
      applyOnboardingDefaultModel,
      detectedProvidersState,
      enabledProviderIdSet,
      setOnboardingCompleted,
    ]
  );

  const handleRecheckOnboardingProviders = useCallback(() => {
    void refreshDetectedProviders(true).then(() => refreshProviderUpdates({ background: true }));
    void refreshAgentModels(true);
  }, [refreshAgentModels, refreshDetectedProviders, refreshProviderUpdates]);

  const handleOnboardingOpenProviderSettings = useCallback(() => {
    setShowOnboardingSettingsHint(false);
    handleCompleteOnboarding(false);
    setSettingsTab('providers');
    setSettingsOpen(true);
  }, [handleCompleteOnboarding, setSettingsOpen]);

  useEffect(() => {
    if (settingsOpen && showOnboardingSettingsHint) {
      setShowOnboardingSettingsHint(false);
    }
  }, [settingsOpen, showOnboardingSettingsHint]);

  // The popover handles provider tabs and cross-provider searches. Keep
  // the terminal shortcut separate from selectable model rows.
  const visibleAgentModels = useMemo(
    () => agentModels.filter(model => model.id !== claudeCodeCliModelId && enabledProviderIdSet.has(model.providerId)),
    [agentModels, enabledProviderIdSet]
  );
  const claudeCodeCliModel = useMemo(
    () => agentModels.find((model) => model.id === claudeCodeCliModelId),
    [agentModels]
  );
  // Gates the Claude slash-command menu, /btw hint, and /clear dispatch.
  const selectedThreadClaudeBacked = selectedAgentModel?.providerId === 'claude';
  const selectedThreadAntigravity = selectedAgentModel?.providerId === 'antigravity';
  const selectedThreadGrok = selectedAgentModel?.providerId === 'grok';
  const selectedThreadCodex = selectedAgentModel?.providerId === 'codex';
  const selectedThreadSkillProvider: SkillProviderId | null = selectedThreadClaudeBacked
    ? 'claude'
    : selectedThreadAntigravity
      ? 'antigravity'
      : selectedThreadCodex
        ? 'codex'
        : null;
  const activeSkillsForThread = useMemo(() => {
    if (!selectedThreadSkillProvider) return [];
    return composerSkills.filter(
      (skill) =>
        !skill.readOnly &&
        (skill.providerStates?.[selectedThreadSkillProvider]?.enabled ?? false)
    );
  }, [composerSkills, selectedThreadSkillProvider]);
  const slashCommandsProjectKey = selectedThreadProjectPath ?? '';
  // The selected project's live command list for the Composer's slash menu
  // (null until reported; the menu falls back to a static list).
  const selectedThreadSlashCommands = selectedThreadCodex
    ? (codexSlashCommandsByProject[slashCommandsProjectKey] ?? null)
    : selectedThreadAntigravity
      ? (antigravitySlashCommandsByProject[slashCommandsProjectKey] ?? null)
      : selectedThreadGrok
        ? (grokSlashCommandsByProject[slashCommandsProjectKey] ?? null)
        : !selectedThreadProjectPath
          ? null
          : (slashCommandsByProject[selectedThreadProjectPath] ?? null);
  // Model options for Settings pickers (e.g. Dispatch, Antigravity): every real
  // non-terminal model grouped by provider.
  const agentModelGroups = useMemo(
    () =>
      agentProviders
        .map((provider) => ({
          provider,
          models: agentModels.filter((model) => model.providerId === provider.id && model.id !== claudeCodeCliModelId),
        }))
        .filter((group) => group.models.length > 0),
    [agentModels]
  );
  // Settings → Instructions can also target the Claude Code CLI terminal.
  const instructionModelGroups = useMemo(
    () =>
      agentProviders
        .map((provider) => ({
          provider,
          models: agentModels.filter((model) => model.providerId === provider.id),
        }))
        .filter((group) => group.models.length > 0),
    [agentModels]
  );
  const availableProviderUpdates = useMemo(
    () => providerUpdateState?.providers.filter((provider) => provider.updateAvailable) ?? [],
    [providerUpdateState]
  );
  const providerUpdateSummary =
    availableProviderUpdates.length === 1
      ? `${availableProviderUpdates[0].label} update available`
      : `${availableProviderUpdates.length} CLI updates available`;
  const providerUpdateTooltip = useMemo(
    () =>
      availableProviderUpdates
        .map((provider) => {
          const versionLabel =
            provider.currentVersion && provider.latestVersion
              ? `${provider.currentVersion} -> ${provider.latestVersion}`
              : 'update available';
          return `${provider.label}: ${versionLabel}`;
        })
        .join('\n'),
    [availableProviderUpdates]
  );
  const providerStatusById = useMemo(
    () => new Map((providerUpdateState?.providers ?? []).map((provider) => [provider.id, provider])),
    [providerUpdateState]
  );
  const appUpdateVisible =
    !!appUpdateState &&
    ['available', 'downloading', 'downloaded', 'restarting', 'error'].includes(appUpdateState.status);
  const appUpdatePercent = Math.max(0, Math.min(100, Math.round(appUpdateState?.progress?.percent ?? 0)));
  const appUpdateLabel =
    appUpdateState?.status === 'restarting'
      ? 'Restarting…'
      : appUpdateState?.status === 'downloaded'
        ? 'Restart to update'
        : appUpdateState?.status === 'downloading'
          ? `Downloading ${appUpdatePercent}%`
          : appUpdateState?.status === 'error'
            ? 'Update failed'
            : appUpdateState?.availableVersion
              ? `Update ${appUpdateState.availableVersion}`
              : 'Update available';
  const appUpdateTitle =
    appUpdateState?.status === 'error'
      ? (appUpdateState.error ?? 'Update failed')
      : appUpdateState?.status === 'restarting'
        ? 'Finishing the update, then reopening Durango Code'
        : appUpdateState?.availableVersion
          ? `Durango Code ${appUpdateState.availableVersion} is available`
          : appUpdateLabel;
  const accountName = accountState.user?.name || (accountState.authenticated ? 'Durango account' : 'Not signed in');
  const accountEmail = accountState.user?.email ?? null;
  const accountIdentity = accountState.user ? `${accountState.user.id}\n${accountEmail ?? ''}` : null;
  const accountEmailRevealed = accountIdentity !== null && revealedAccountIdentity === accountIdentity;
  const accountInitials = (accountState.user?.name || accountState.user?.email || 'D')
    .split(/\s+|@/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join('');

  // Projects where a thread was most recently started come first (see
  // sortProjectsByLatestThreadStart); selecting a project doesn't reorder it.
  const sortedProjects = useMemo(() => sortProjectsByLatestThreadStart(projects, threads), [projects, threads]);

  // Subagent threads live in the in-thread subagents bar, not the sidebar.
  // A thread counts as a child only while its parent still exists — orphans
  // render as top-level.
  const childThreadIds = useMemo(() => {
    const threadIds = new Set(threads.map((t) => t.id));
    const ids = new Set<string>();
    for (const thread of threads) {
      if (thread.parentThreadId && threadIds.has(thread.parentThreadId)) ids.add(thread.id);
    }
    return ids;
  }, [threads]);

  // Settle, snooze or pin (or undo it) on a thread that runs on a paired
  // machine: that machine files it the same way, and its listing then shows
  // the change (remoteSidebarStatePatch). Unreachable or too old: it stays
  // filed this way here only.
  const sendSidebarStateToHost = useCallback(
    (threadId: string, keys: readonly (keyof ThreadSidebarState)[]) => {
      const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
      const remote = thread?.remote;
      if (!thread || !remote?.threadId || !window.orion?.remoteThreadState) return;
      void window.orion
        .remoteThreadState({
          machineId: remote.machineId,
          threadId: remote.threadId,
          state: threadSidebarStateOf(thread, keys),
        })
        .then((result) => {
          if (!result.ok) console.warn(`[remote] ${remote.machineName} kept its sidebar as it was: ${result.error}`);
        })
        .catch(() => {});
    },
    []
  );
  const pinThread = useCallback(
    (threadId: string) => {
      updateThread(threadId, { pinnedAt: new Date().toISOString() });
      sendSidebarStateToHost(threadId, ['pinnedAt']);
    },
    [sendSidebarStateToHost, updateThread]
  );
  // Unpinning surfaces the thread at the top of Recent (see
  // compareSidebarV2Recent) so an accidental unpin of an old thread is easy to
  // recover instead of sinking back to its chronological spot.
  const unpinThread = useCallback(
    (threadId: string) => {
      updateThread(threadId, {
        pinnedAt: undefined,
        unpinnedAt: new Date().toISOString(),
        hiddenFromRecent: false,
      });
      sendSidebarStateToHost(threadId, ['pinnedAt']);
    },
    [sendSidebarStateToHost, updateThread]
  );

  const runningAgentCount = useMemo(() => threads.filter((t) => t.status === 'running').length, [threads]);

  // Settings → Cosmetics → Text size zooms the whole window relative to the 100% baseline.
  const uiScale = useOrionStore((state) => state.appearanceSettings?.uiScale ?? defaultAppearanceSettings.uiScale);
  useEffect(() => {
    window.orion?.setZoomFactor?.(zoomFactorForUiScale(uiScale));
  }, [uiScale]);
  // The Threads tab (sidebar v2): flat Pinned / Recent / Snoozed / Settled
  // lists, and the threads waiting on a question or approval.
  const sidebarV2Settled = !!sidebarV2Settings?.settledExistingAt;
  const sidebarV2Views = sidebarV2Settings?.views ?? defaultSidebarV2Settings.views;
  const runningThreadIds = useStableIdList(
    threads.filter((thread) => thread.status === 'running').map((thread) => thread.id)
  );
  // A question or approval wakes a snoozed thread (its run ending does so in
  // the store's updateThread).
  const wakeThreadForAttention = useCallback(
    (threadId: string) => {
      const state = useOrionStore.getState();
      const thread = state.threads.find((candidate) => candidate.id === threadId);
      if (!thread?.snoozedAt) return;
      const onScreen = isAgentsPanelVisible(state) && state.paneThreadIds.includes(threadId);
      updateThread(threadId, {
        snoozedAt: undefined,
        ...(onScreen ? {} : { wokeAt: new Date().toISOString(), wokeReason: 'attention' as const }),
      });
    },
    [updateThread]
  );
  const threadsNeedingInput = useThreadsNeedingInput(runningThreadIds, wakeThreadForAttention);
  // Threads with an action pending on the user (request_user_action) need
  // them too, running or not, until the action is resolved. Keyed by content
  // so streaming output doesn't hand the sidebar a new map every token.
  const { awaitingUserAction, awaitingUserActionKey, remoteNeedingInput, remoteNeedingInputKey } = useMemo(() => {
    const awaiting = threadsAwaitingUserAction(threads);
    const awaitingKey = [...awaiting].map(([id, since]) => `${id}:${since}`).join(',');
    const remote = remoteThreadsNeedingInput(threads);
    const remoteKey = [...remote].map(([id, since]) => `${id}:${since}`).join(',');
    return {
      awaitingUserAction: awaiting,
      awaitingUserActionKey: awaitingKey,
      remoteNeedingInput: remote,
      remoteNeedingInputKey: remoteKey,
    };
  }, [threads]);
  const attentionThreadIds = useMemo(
    () => mergeAttentionSince(threadsNeedingInput, awaitingUserAction, remoteNeedingInput),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [threadsNeedingInput, awaitingUserActionKey, remoteNeedingInputKey]
  );
  useAttentionAlerts(attentionThreadIds, notificationSettings?.badge ?? true);
  const attentionThreadIdsRef = useRef(attentionThreadIds);
  attentionThreadIdsRef.current = attentionThreadIds;
  const recordBotRequestResolution = useCallback(
    (
      threads: Thread[],
      input: {
        threadId: string;
        requestId: string;
        kind: 'action' | 'secret' | 'input';
        text?: string;
        op: 'done' | 'reply' | 'dismiss' | 'save' | 'decline' | 'answered' | 'resolved';
        by: 'person' | 'bot' | 'agent';
        byName?: string;
      }
    ) => {
      const recorded = recordBotThreadRequestResolution(threads, input);
      if (recorded?.owner.mode === 'local' && recorded.owner.botId) {
        void window.orion?.resolveLocalBotNotice?.({
          botId: recorded.owner.botId,
          threadId: recorded.root.id,
          requestId: recorded.requestId,
          kind: input.kind,
          op: recorded.resolution.op,
          by: recorded.resolution.by,
          ...(recorded.resolution.byName ? { byName: recorded.resolution.byName } : {}),
          at: recorded.resolution.at,
        });
      }
    },
    []
  );

  // Done, Reply, or a `check` seeing it done: clears the action and tells the
  // agent that asked without interrupting it (agent:notifyTurn): at its next
  // tool call while it works, or in a turn of its own once it is idle.
  // Only explicit replies can fall back to an editable follow-up.
  const answerUserAction = useCallback(
    (
      threadId: string,
      actionId: string,
      answer: { reply?: string; attachments?: FileAttachment[]; detected?: boolean; byBot?: string } = {}
    ) => {
      const threads = useOrionStore.getState().threads;
      const thread = threads.find((candidate) => candidate.id === threadId);
      const done = thread?.userActions?.find((action) => action.id === actionId);
      const remaining = (thread?.userActions ?? []).filter((action) => action.id !== actionId);
      updateThread(threadId, { userActions: remaining.length ? remaining : undefined });
      if (!thread || !done) return;
      const byBotRaw = answer.byBot?.trim() || '';
      recordBotRequestResolution(threads, {
        threadId,
        requestId: actionId,
        kind: done.secret ? 'secret' : 'action',
        text: done.action,
        op: answer.reply !== undefined ? 'reply' : 'done',
        by: byBotRaw ? 'bot' : answer.detected ? 'agent' : 'person',
        ...(byBotRaw ? { byName: byBotRaw } : {}),
      });
      // A provider-native subagent's transcript is read-only; its driver
      // thread is the one that can take the message.
      let target: Thread | undefined = thread;
      while (target?.subagent) {
        const parentId: string | undefined = target.parentThreadId;
        target = parentId ? threads.find((candidate) => candidate.id === parentId) : undefined;
      }
      if (!target) return;
      const targetId = target.id;
      const providerId = findAgentModel(agentModels, target.modelId ?? defaultAgentModelId)?.providerId;
      settleWaitingOnUserCaptions(threadId);
      const { reply, detected } = answer;
      // A bot the user told (answer_thread_request, or its message_thread to
      // this thread): the same answer, saying who gave it.
      const byBot = answer.byBot?.trim() || '';
      const attachments = reply !== undefined ? (answer.attachments ?? []) : [];
      // A reply may be only files (a screenshot of where the user is stuck).
      // A bot's reply isn't necessarily "not done" (it relays what the user
      // said), so it says whose it is instead.
      const replyText =
        reply !== undefined
          ? (byBot
              ? [`The user's bot "${byBot}" answered for them: ${done.action}`, reply]
              : [`Not done: ${done.action}`, reply]
            )
              .filter(Boolean)
              .join('\n\n')
          : '';
      // Files go to the running agent as paths it can read (every provider's
      // notify path is text); a queued fallback carries them as attachments.
      const text =
        reply !== undefined
          ? buildPromptWithAttachments(replyText, attachments)
          : detected && done.check
            ? `Done: ${done.action}\n\n(Durango Code saw \`${done.check}\` succeed.)`
            : byBot
              ? `Done: ${done.action}\n\n(The user told their bot "${byBot}" it is done, and it marked it done for them.)`
              : `Done: ${done.action}`;
      const notice =
        reply !== undefined
          ? {
              title: byBot ? `Your bot ${byBot} answered it for you` : 'You replied instead of marking it done',
              detail: buildPromptWithAttachments([done.action, reply].filter(Boolean).join('\n\n'), attachments),
            }
          : detected && done.check
            ? { title: `Done: \`${done.check}\` succeeded`, detail: done.action }
            : { title: byBot ? `Your bot ${byBot} marked it done for you` : 'You marked it done', detail: done.action };
      // In order with steers, and cancelled with them by Stop: a fallback
      // queued after Stop would start the stopped agent again.
      void steeringCoordinatorRef.current.enqueue(targetId, async (cancelled) => {
        let accepted = false;
        try {
          accepted =
            (await window.orion?.notifyAgentTurn?.({
              threadId: targetId,
              runId: activeRunsByThreadRef.current[targetId],
              providerId,
              text,
              notice: reply === undefined ? { ...notice, kind: 'completion' } : notice,
            })) === true;
        } catch {
          accepted = false;
        }
        if (accepted || cancelled()) return;
        if (reply === undefined) {
          const host = findThread(useOrionStore.getState().threads, targetId);
          if (host) updateThread(targetId, appendActionCompletions(host, [{ text, title: notice.title }]));
          return;
        }
        pinThreadToBottom(targetId);
        // The answer continues the agent's work: a bot that started the
        // thread hears how the turn it starts ends.
        queueMessageToThread(
          targetId,
          attachments.length > 0 ? { text: replyText, attachments, continuation: true } : { text, continuation: true }
        );
      });
    },
    [agentModels, pinThreadToBottom, queueMessageToThread, recordBotRequestResolution, updateThread]
  );
  const answerUserActionRef = useRef(answerUserAction);
  useLayoutEffect(() => {
    answerUserActionRef.current = answerUserAction;
  });
  const markUserActionDone = useCallback(
    (threadId: string, actionId: string, byBot?: string) => answerUserAction(threadId, actionId, { byBot }),
    [answerUserAction]
  );
  const replyToUserAction = useCallback(
    (threadId: string, actionId: string, reply: string, attachments: FileAttachment[], byBot?: string) =>
      answerUserAction(threadId, actionId, { reply, attachments, byBot }),
    [answerUserAction]
  );
  // The X on a card: the action is redundant (already done, superseded, or
  // asked twice), so it goes away without telling the agent anything.
  const dismissUserAction = useCallback(
    (threadId: string, actionId: string, options?: { byBot?: string; silent?: boolean }) => {
      const threads = useOrionStore.getState().threads;
      const thread = threads.find((candidate) => candidate.id === threadId);
      const current = thread?.userActions ?? [];
      const dismissed = current.find((action) => action.id === actionId);
      const remaining = current.filter((action) => action.id !== actionId);
      if (remaining.length === current.length) return;
      updateThread(threadId, { userActions: remaining.length ? remaining : undefined });
      if (remaining.length === 0) settleWaitingOnUserCaptions(threadId);
      if (dismissed) {
        const byBot = options?.byBot?.trim() || undefined;
        recordBotRequestResolution(threads, {
          threadId,
          requestId: actionId,
          kind: dismissed.secret ? 'secret' : 'action',
          text: dismissed.secret ? dismissed.secret.label : dismissed.action,
          op: options?.silent ? 'resolved' : 'dismiss',
          by: options?.silent ? 'agent' : byBot ? 'bot' : 'person',
          ...(byBot ? { byName: byBot } : {}),
        });
      }
    },
    [recordBotRequestResolution, updateThread]
  );
  const setUserActionWatching = useCallback(
    (threadId: string, actionId: string, watching: boolean) => {
      const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
      if (!thread?.userActions?.some((action) => action.id === actionId)) return;
      updateThread(threadId, {
        userActions: thread.userActions.map((action) => (action.id === actionId ? { ...action, watching } : action)),
      });
    },
    [updateThread]
  );

  const remoteThreadSyncRef = useRef<RemoteThreadSync | null>(null);
  // The action cards of a thread on another machine act there: the agent that
  // asked runs there, and so does its `check`. The card updates here at once;
  // the mirror brings that machine's state back after.
  const sendRemoteUserAction = useCallback(
    (
      threadId: string,
      actionId: string,
      op: 'done' | 'reply' | 'dismiss' | 'watch',
      extra: { reply?: string; attachments?: FileAttachment[]; watching?: boolean } = {}
    ) => {
      const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
      const remote = thread?.remote;
      if (!thread || !remote?.threadId) return;
      const before = thread.userActions;
      if (op === 'watch') {
        updateThread(threadId, {
          userActions: (thread.userActions ?? []).map((action) =>
            action.id === actionId ? { ...action, watching: extra.watching === true } : action
          ),
        });
      } else {
        const remaining = (thread.userActions ?? []).filter((action) => action.id !== actionId);
        updateThread(threadId, { userActions: remaining.length ? remaining : undefined });
      }
      void window.orion
        ?.remoteUserAction?.({ machineId: remote.machineId, threadId: remote.threadId, actionId, op, ...extra })
        .then((result) => result?.ok === true ? null : (result?.error ?? `Could not reach ${remote.machineName}.`))
        .catch(() => `Could not reach ${remote.machineName}.`)
        .then((error) => {
          if (!error) {
            remoteThreadSyncRef.current?.refreshSoon(threadId);
            return;
          }
          // It didn't go through: the card comes back as it was, and the
          // thread is read whole from that machine when it can be.
          updateThread(threadId, { userActions: before });
          toast.error(op === 'reply' ? `Your reply wasn't sent: ${error}` : error);
          remoteThreadSyncRef.current?.refreshSoon(threadId, { force: true });
        });
    },
    [updateThread]
  );
  const isRemoteThread = (threadId: string) =>
    Boolean(useOrionStore.getState().threads.find((candidate) => candidate.id === threadId)?.remote?.threadId);
  const onUserActionDone = useCallback(
    (threadId: string, actionId: string) =>
      isRemoteThread(threadId) ? sendRemoteUserAction(threadId, actionId, 'done') : markUserActionDone(threadId, actionId),
    [markUserActionDone, sendRemoteUserAction]
  );
  const onUserActionReply = useCallback(
    (threadId: string, actionId: string, reply: string, attachments: FileAttachment[]) =>
      isRemoteThread(threadId)
        ? sendRemoteUserAction(threadId, actionId, 'reply', { reply, attachments })
        : replyToUserAction(threadId, actionId, reply, attachments),
    [replyToUserAction, sendRemoteUserAction]
  );
  const onUserActionDismiss = useCallback(
    (threadId: string, actionId: string) =>
      isRemoteThread(threadId) ? sendRemoteUserAction(threadId, actionId, 'dismiss') : dismissUserAction(threadId, actionId),
    [dismissUserAction, sendRemoteUserAction]
  );
  const onUserActionWatch = useCallback(
    (threadId: string, actionId: string, watching: boolean) =>
      isRemoteThread(threadId)
        ? sendRemoteUserAction(threadId, actionId, 'watch', { watching })
        : setUserActionWatching(threadId, actionId, watching),
    [sendRemoteUserAction, setUserActionWatching]
  );
  // request_user_action / resolve_user_action from any run. Asking pins the
  // action on the thread and, like a question, brings the thread the sidebar
  // lists (a subagent's driver) back from Snoozed or Settled.
  useEffect(() => {
    if (!window.orion?.onUserAction) return undefined;
    return window.orion.onUserAction((request) => {
      const state = useOrionStore.getState();
      const thread = state.threads.find((candidate) => candidate.id === request.threadId);
      if (!thread) return;
      const current = thread.userActions ?? [];
      if (request.type === 'detected') {
        // A check that finished just as the user stopped watching it.
        if (!current.some((action) => action.id === request.id && action.watching)) return;
        answerUserActionRef.current(thread.id, request.id, { detected: true });
        return;
      }
      if (request.type === 'watch-stopped') {
        setUserActionWatching(thread.id, request.id, false);
        return;
      }
      if (request.type === 'undelivered') {
        // The agent's session ended before it saw these answers: continue its active run chain.
        if (request.completions?.length) {
          updateThread(thread.id, appendActionCompletions(thread, request.completions));
        }
        for (const text of request.texts) queueMessageToThread(thread.id, { text, continuation: true });
        return;
      }
      if (request.type === 'resolve') {
        // resolve_user_action never clears a secret card: its request is still
        // waiting in the main process, which sends its own resolve (with its
        // id) when it ends.
        const remaining = current.filter((action) =>
          request.id ? action.id !== request.id || (action.secret && request.source !== 'secret') : Boolean(action.secret)
        );
        if (remaining.length !== current.length) {
          const remainingIds = new Set(remaining.map((action) => action.id));
          if (request.source !== 'secret') {
            for (const removed of current) {
              if (remainingIds.has(removed.id)) continue;
              recordBotRequestResolution(state.threads, {
                threadId: thread.id,
                requestId: removed.id,
                kind: removed.secret ? 'secret' : 'action',
                text: removed.secret ? removed.secret.label : removed.action,
                op: 'resolved',
                by: 'agent',
              });
            }
          }
          updateThread(thread.id, { userActions: remaining.length ? remaining : undefined });
          if (remaining.length === 0) settleWaitingOnUserCaptions(thread.id);
        }
        return;
      }
      const now = new Date().toISOString();
      updateThread(thread.id, {
        userActions: [
          ...current.filter((action) => action.id !== request.id),
          {
            id: request.id,
            action: request.action,
            ...(request.url ? { url: request.url } : {}),
            requestedAt: now,
            ...(request.check
              ? { check: request.check, checkCwd: request.cwd, watching: request.autoWatch === true }
              : {}),
            ...(request.secret ? { secret: request.secret } : {}),
          },
        ],
      });
      const root = sidebarRootThread(state.threads, thread);
      if (!root.snoozedAt && !root.settledAt) return;
      const onScreen = isAgentsPanelVisible(state) && state.paneThreadIds.includes(root.id);
      updateThread(root.id, {
        snoozedAt: undefined,
        settledAt: undefined,
        ...(onScreen ? {} : { wokeAt: now, wokeReason: 'attention' as const }),
      });
    });
  }, [queueMessageToThread, recordBotRequestResolution, setUserActionWatching, updateThread]);
  // A secret card's answer (request_secret) goes straight to the main
  // process, which saves the value to a file and ends the agent's wait; its
  // `resolve` then clears the card. A request that already ended (the run
  // stopped) loses its card here.
  const answerSecretRequest = useCallback(
    async (
      threadId: string,
      actionId: string,
      answer: { type: 'save'; value: string } | { type: 'decline' }
    ): Promise<string | undefined> => {
      const threads = useOrionStore.getState().threads;
      const asked = threads.find((candidate) => candidate.id === threadId)?.userActions?.find((action) => action.id === actionId);
      const result = await window.orion?.answerSecretRequest?.({ threadId, id: actionId, answer });
      if (result?.ok) {
        recordBotRequestResolution(threads, {
          threadId,
          requestId: actionId,
          kind: 'secret',
          text: asked?.secret?.label || asked?.action || 'Secret request',
          op: answer.type,
          by: 'person',
        });
        return undefined;
      }
      if (!result || result.ended) dismissUserAction(threadId, actionId, { silent: true });
      return result?.error ?? 'Durango Code could not take the answer.';
    },
    [dismissUserAction, recordBotRequestResolution]
  );
  // A secret card of a thread on another machine is answered there: the value
  // goes to that machine (end-to-end encrypted), whose agent asked for it, and
  // is never written here.
  const onSecretAnswer = useCallback(
    async (
      threadId: string,
      actionId: string,
      answer: { type: 'save'; value: string } | { type: 'decline' }
    ): Promise<string | undefined> => {
      const remote = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId)?.remote;
      if (!remote?.threadId) return answerSecretRequest(threadId, actionId, answer);
      const result = await window.orion
        ?.remoteUserAction?.({ machineId: remote.machineId, threadId: remote.threadId, actionId, op: 'secret', secretAnswer: answer })
        .catch(() => null);
      remoteThreadSyncRef.current?.refreshSoon(threadId, { force: !result?.ok });
      return result?.ok ? undefined : (result?.error ?? `Could not reach ${remote.machineName}.`);
    },
    [answerSecretRequest]
  );
  // Secret cards saved with the thread outlive the request after a restart
  // (or a window reload during which it ended): once the saved threads have
  // loaded, drop the cards the main process no longer waits on. Cards asked
  // for after the check started stay.
  useEffect(() => {
    let cancelled = false;
    const reconcile = () => {
      const startedAt = Date.now();
      void window.orion?.listSecretRequests?.().then((pending) => {
        if (cancelled) return;
        const live = new Set(pending.map((entry) => entry.id));
        for (const thread of useOrionStore.getState().threads) {
          // Another machine's secret cards are pending there, not here.
          if (thread.remote) continue;
          for (const action of thread.userActions ?? []) {
            if (!action.secret || live.has(action.id)) continue;
            if ((Date.parse(action.requestedAt) || 0) >= startedAt) continue;
            dismissUserAction(thread.id, action.id, { silent: true });
          }
        }
      });
    };
    const unsubscribe = useOrionStore.persist.hasHydrated()
      ? (reconcile(), () => {})
      : useOrionStore.persist.onFinishHydration(reconcile);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [dismissUserAction]);
  // Keep the main process watching exactly the actions whose `check` is on
  // (it holds only timers, so this also re-arms them after a restart), and
  // stop the watch once an action is answered, resolved or deleted.
  // Not for threads on another machine: their checks run there.
  const watchedUserActionsKey = threads
    .filter((thread) => !thread.remote)
    .flatMap((thread) =>
      (thread.userActions ?? [])
        .filter((action) => action.check && action.watching)
        .map((action) => `${thread.id}:${action.id}`)
    )
    .join(',');
  const watchedUserActionsRef = useRef(new Map<string, { threadId: string; id: string }>());
  useEffect(() => {
    const watched = watchedUserActionsRef.current;
    const wanted = new Map<string, { threadId: string; id: string; check: string; cwd?: string }>();
    for (const thread of useOrionStore.getState().threads) {
      if (thread.remote) continue;
      for (const action of thread.userActions ?? []) {
        if (!action.check || !action.watching) continue;
        wanted.set(`${thread.id}:${action.id}`, { threadId: thread.id, id: action.id, check: action.check, cwd: action.checkCwd });
      }
    }
    for (const [key, entry] of watched) {
      if (wanted.has(key)) continue;
      watched.delete(key);
      void window.orion?.unwatchUserAction?.({ threadId: entry.threadId, id: entry.id });
    }
    for (const [key, entry] of wanted) {
      if (watched.has(key)) continue;
      watched.set(key, { threadId: entry.threadId, id: entry.id });
      void window.orion?.watchUserAction?.(entry);
    }
  }, [watchedUserActionsKey]);
  // A blank draft (nothing sent, nothing typed) is just the composer the
  // Agents panel opens with nothing else to show; it joins the list once used.
  // CLI threads keep their conversation in the terminal, so they always show.
  // Until the first-switch settle runs (once every thread has loaded), the
  // lists show the threads from before this launch as it will leave them, so
  // the history never flashes into Recent on the launch that turns sidebar v2
  // on.
  const sidebarV2Lists = useMemo(
    () =>
      sidebarV2ThreadLists(
        (sidebarV2Settled
          ? threads
          : threads.map((thread) =>
              Date.parse(thread.createdAt) < APP_LAUNCHED_AT
                ? settleThreadsForSidebarV2([thread], new Date(APP_LAUNCHED_AT).toISOString())[0]
                : thread
            )
        ).filter(
          (thread) =>
            thread.summary.messageCount > 0 ||
            thread.status === 'running' ||
            thread.modelId === claudeCodeCliModelId ||
            !!thread.pinnedAt ||
            !!thread.snoozedAt ||
            !!thread.settledAt ||
            !!thread.surfacedAt ||
            typedDraftThreadIds.has(thread.id)
        ),
        (thread) => childThreadIds.has(thread.id),
        compareSidebarV2Placed(attentionThreadIds)
      ),
    [attentionThreadIds, childThreadIds, sidebarV2Settled, threads, typedDraftThreadIds]
  );
  const sidebarThreadStatusCounts = useMemo(
    () => countSidebarThreadsStatus(sidebarV2Lists, attentionThreadIds),
    [attentionThreadIds, sidebarV2Lists]
  );
  const setSidebarV2ViewVisible = useCallback(
    (view: keyof SidebarV2Settings['views'], visible: boolean) =>
      setSidebarV2Settings({ views: { ...useOrionStore.getState().sidebarV2Settings.views, [view]: visible } }),
    [setSidebarV2Settings]
  );
  const snoozeThread = useCallback(
    (threadId: string) => {
      updateThread(threadId, { snoozedAt: new Date().toISOString(), wokeAt: undefined, wokeReason: undefined });
      sendSidebarStateToHost(threadId, ['snoozedAt']);
    },
    [sendSidebarStateToHost, updateThread]
  );
  const unsnoozeThread = useCallback(
    (threadId: string) => {
      updateThread(threadId, { snoozedAt: undefined });
      sendSidebarStateToHost(threadId, ['snoozedAt']);
    },
    [sendSidebarStateToHost, updateThread]
  );
  // A thread still running can't be settled; it would leave the sidebar
  // mid-run.
  const settleThread = useCallback(
    (threadId: string) => {
      const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
      if (thread?.status === 'running') return;
      updateThread(threadId, {
        settledAt: new Date().toISOString(),
        snoozedAt: undefined,
        wokeAt: undefined,
        wokeReason: undefined,
        finishedUnseenAt: undefined,
        surfacedAt: undefined,
      });
      sendSidebarStateToHost(threadId, ['settledAt', 'snoozedAt']);
    },
    [sendSidebarStateToHost, updateThread]
  );
  const unsettleThread = useCallback(
    (threadId: string) => {
      updateThread(threadId, { settledAt: undefined });
      sendSidebarStateToHost(threadId, ['settledAt']);
    },
    [sendSidebarStateToHost, updateThread]
  );
  // Picking a thread from sidebar search brings it to the top of Recent (and
  // restores it if settled or snoozed) so it's visible and selected right away.
  const surfaceThreadInSidebar = useCallback(
    (threadId: string): Thread | null => {
      const state = useOrionStore.getState();
      const picked = state.threads.find((candidate) => candidate.id === threadId);
      if (!picked) return null;
      const target = sidebarRootThread(state.threads, picked);
      const { patch, hostKeys } = surfaceThreadInSidebarPatch(target, new Date().toISOString());
      updateThread(target.id, patch);
      if (hostKeys.length > 0) sendSidebarStateToHost(target.id, hostKeys);
      return target;
    },
    [sendSidebarStateToHost, updateThread]
  );


  const runningThreadCount = useMemo(
    () =>
      restartToUpdateConfirmOpen
        ? threads.filter((thread) => thread.status === 'running' || activeRunsByThread[thread.id]).length
        : 0,
    [activeRunsByThread, restartToUpdateConfirmOpen, threads]
  );

  const activeThreadProject = selectedThreadProject ?? defaultNewThreadProject;
  const activeIsNoProject = isNoProjectId(activeThreadProject?.id);
  // The header breadcrumb's project label. Another machine's thread whose project isn't here: its name there.
  const breadcrumbProjectName =
    activeIsNoProject && selectedThread?.remote?.projectName
      ? selectedThread.remote.projectName
      : (activeThreadProject?.name ?? '');

  // The directory the repository controls act on: the selected thread's
  // viewed Durango workspace when it has any, otherwise the project.
  // (`threadWorkingDir` stays anchored to the thread's managed execution workspace.)
  const [selectedWorkspacePathByThread, setSelectedWorkspacePathByThread] = useState<Record<string, string>>({});
  const activeDurangoWorkspaces = useMemo(() => threadDurangoWorkspaces(selectedThread), [selectedThread]);
  const primaryDurangoWorkspace = activeDurangoWorkspaces[0] ?? null;
  const viewedWorkspacePath = selectedThread ? selectedWorkspacePathByThread[selectedThread.id] : undefined;
  const activeDurangoWorkspace = useMemo(() => {
    if (!primaryDurangoWorkspace) return null;
    if (!viewedWorkspacePath) return primaryDurangoWorkspace;
    const viewedKey = normalizeWorkspacePath(viewedWorkspacePath);
    return (
      activeDurangoWorkspaces.find((ws) => normalizeWorkspacePath(ws.path) === viewedKey) ?? primaryDurangoWorkspace
    );
  }, [activeDurangoWorkspaces, primaryDurangoWorkspace, viewedWorkspacePath]);
  const activeWorkspaceUnavailable = selectedThreadWorkspaceUnavailable;
  const activeWorkingDir = activeWorkspaceUnavailable
    ? null
    : (activeDurangoWorkspace?.workingDir ?? activeThreadProject?.path ?? null);
  const previousActiveWorkingDirRef = useRef(activeWorkingDir);

  // ---- Built-in browser panel (tabs live in main; see app/BrowserPanel) ----
  const browserAutoOpen = useOrionStore((state) => state.browserSettings?.autoOpenPanel !== false);
  const browserAskBeforeDownload = useOrionStore((state) => state.browserSettings?.askBeforeDownload !== false);
  useEffect(() => {
    void window.orion?.browser?.setOptions?.({ askBeforeDownload: browserAskBeforeDownload });
  }, [browserAskBeforeDownload]);
  const [browserPanelOpen, setBrowserPanelOpenState] = useState(() => {
    try {
      return window.localStorage.getItem('orion.browserPanel.open') === '1';
    } catch {
      return false;
    }
  });
  const setBrowserPanelOpen = useCallback((open: boolean) => {
    setBrowserPanelOpenState(open);
    try {
      window.localStorage.setItem('orion.browserPanel.open', open ? '1' : '0');
    } catch {}
  }, []);
  // The browser shows as a preview in the corner; expanded, as a modal.
  const [browserExpanded, setBrowserExpanded] = useState(false);
  // Minimized: the corner preview retracts to its title bar (remembered).
  const [browserMinimized, setBrowserMinimizedState] = useState(() => {
    try {
      return window.localStorage.getItem('orion.browserPanel.minimized') === '1';
    } catch {
      return false;
    }
  });
  const setBrowserMinimized = useCallback((minimized: boolean) => {
    setBrowserMinimizedState(minimized);
    try {
      window.localStorage.setItem('orion.browserPanel.minimized', minimized ? '1' : '0');
    } catch {}
  }, []);
  const [browserSelectedTabId, setBrowserSelectedTabId] = useState<string | null>(null);
  const browserThreadParents = useThreadParents(threads);
  useCloseTabsOfFinishedThreads(threads);
  const browserEventContextRef = useRef({ selectedThreadId, parents: browserThreadParents, autoOpen: browserAutoOpen, open: browserPanelOpen });
  browserEventContextRef.current = { selectedThreadId, parents: browserThreadParents, autoOpen: browserAutoOpen, open: browserPanelOpen };
  const browserState = useBrowserTabs((event) => {
    if (event.type !== 'agent-opened' && event.type !== 'popup-opened' && event.type !== 'download-requested') return;
    const context = browserEventContextRef.current;
    // Only tabs of the thread on screen (or its subagents) pull the panel open.
    const ownTab = tabsForThread(
      [{ ownerKey: event.ownerKey ?? event.threadId ?? '', threadId: event.threadId } as BrowserTab],
      context.selectedThreadId,
      context.parents
    ).length > 0;
    if (!ownTab) return;
    // A download waits for the user's answer, so it always opens the panel.
    if (context.open || context.autoOpen || event.type === 'download-requested') {
      setBrowserSelectedTabId(event.tabId);
      if (!context.open) setBrowserPanelOpen(true);
      // The Save / Cancel prompt is in the expanded view.
      if (event.type === 'download-requested') setBrowserExpanded(true);
    }
  });
  const browserPanelTabs = useMemo(
    () => tabsForThread(browserState.tabs, selectedThreadId, browserThreadParents),
    [browserState.tabs, selectedThreadId, browserThreadParents]
  );
  const browserActiveTabId = useMemo(() => {
    if (browserSelectedTabId && browserPanelTabs.some((tab) => tab.id === browserSelectedTabId)) return browserSelectedTabId;
    const recent = [...browserPanelTabs].sort(
      (a, b) => Math.max(b.lastAgentActionAt, b.createdAt) - Math.max(a.lastAgentActionAt, a.createdAt)
    )[0];
    return recent?.id ?? null;
  }, [browserSelectedTabId, browserPanelTabs]);
  const browserOwnerLabel = useCallback(
    (tab: BrowserTab) => {
      if (tab.ownerKey === 'user') return 'You';
      const title = threads.find((thread) => thread.id === tab.threadId)?.title?.trim() || 'Agent';
      return tab.agentId ? `${title} · subagent` : title;
    },
    [threads]
  );
  // With no tab there is nothing to preview: only the expanded view shows.
  const browserVisible = browserPanelOpen && (browserExpanded || browserPanelTabs.length > 0);
  const collapseBrowser = useCallback(() => {
    setBrowserExpanded(false);
    if (browserPanelTabs.length === 0) setBrowserPanelOpen(false);
  }, [browserPanelTabs.length, setBrowserPanelOpen]);
  const expandBrowser = useCallback(() => setBrowserExpanded(true), []);
  const closeBrowser = useCallback(() => {
    setBrowserExpanded(false);
    setBrowserPanelOpen(false);
  }, [setBrowserPanelOpen]);
  useLayoutEffect(() => {
    const workingDirChanged = previousActiveWorkingDirRef.current !== activeWorkingDir;
    previousActiveWorkingDirRef.current = activeWorkingDir;
    // Keep the editor mounted only while it still belongs to the active
    // thread. Leaving Code preserves any open-file state; reopening it
    // goes through handleSetActiveTab, which switches the workspace root.
    // A Build handoff selects the project and opens its checkout together.
    // Keep Code open when the editor already points to that exact folder.
    if (activeTab === 'code' && (activeWorkspaceUnavailable || (workingDirChanged && workspacePath !== activeWorkingDir))) {
      setActiveTab('agents');
    }
  }, [activeWorkspaceUnavailable, activeWorkingDir, activeTab, setActiveTab, workspacePath]);

  // Models eligible for the hidden text-generation turns. The Claude Code CLI
  // pseudo-model is an interactive terminal, and OpenCode's non-interactive
  // command has no mode Durango Code can pin to read-only — hidden turns there
  // fail closed in main, so it is never offered.
  const utilityCandidateModels = useMemo(
    () =>
      agentModels.filter(
        (model) => model.id !== claudeCodeCliModelId && model.providerId !== 'opencode' && !model.id.startsWith('fx:venice/text/')
      ),
    [agentModels]
  );
  const utilityProviders = useMemo(
    () =>
      agentProviders.filter(
        (provider) =>
          enabledProviderIdSet.has(provider.id) &&
          utilityCandidateModels.some((model) => model.providerId === provider.id)
      ),
    [enabledProviderIdSet, utilityCandidateModels]
  );
  // The model behind thread titles and commit/PR messages: the Settings
  // pick when it's installed and its provider is enabled, else the first
  // usable model in UTILITY_MODEL_PREFERENCE, else none.
  const resolvedUtilityModelId = useMemo(() => {
    const isUsable = (id: string | null | undefined): id is string => {
      if (!id) return false;
      const model = utilityCandidateModels.find((candidate) => candidate.id === id);
      return !!model && model.available !== false && enabledProviderIdSet.has(model.providerId);
    };
    const preferred = textGenerationSettings?.modelId ?? null;
    if (isUsable(preferred)) return preferred;
    return UTILITY_MODEL_PREFERENCE.find(isUsable) ?? null;
  }, [enabledProviderIdSet, textGenerationSettings?.modelId, utilityCandidateModels]);
  const resolvedUtilityModel = useMemo(
    () => utilityCandidateModels.find((model) => model.id === resolvedUtilityModelId) ?? null,
    [resolvedUtilityModelId, utilityCandidateModels]
  );
  const utilityModelProviderId = resolvedUtilityModel?.providerId ?? null;
  // Reasoning tiers the picked model actually accepts, cheapest first. Cursor
  // and Kimi take none, so they get no picker at all.
  const utilityReasoningOptions = useMemo(
    () => reasoningOptionsForModel(resolvedUtilityModel),
    [resolvedUtilityModel]
  );
  // A hidden turn writes a title or a commit message, so an unset effort — and
  // one the current model doesn't offer, e.g. Claude's Ultrathink after a
  // switch to Codex — falls back to the cheapest tier rather than a provider
  // default that would spend real reasoning on one sentence.
  const resolvedUtilityReasoningEffort = useMemo(() => {
    if (utilityReasoningOptions.length === 0) return null;
    const stored = textGenerationSettings?.reasoningEffort ?? null;
    if (stored && utilityReasoningOptions.some((option) => option.value === stored)) return stored;
    return utilityReasoningOptions[0].value;
  }, [textGenerationSettings?.reasoningEffort, utilityReasoningOptions]);
  // Callers reach for these at the moment they fire a turn, so reading through
  // a ref keeps them off the resolvers' identity and out of re-render churn.
  const utilityTurnRef = useRef({
    modelId: resolvedUtilityModelId,
    reasoningEffort: resolvedUtilityReasoningEffort,
  });
  utilityTurnRef.current = {
    modelId: resolvedUtilityModelId,
    reasoningEffort: resolvedUtilityReasoningEffort,
  };
  /** `{ modelId, reasoningEffort }` for a hidden text-generation turn. */
  const resolveUtilityTurn = useCallback(() => utilityTurnRef.current, []);

  // The model behind agent deploys: the Deployments pick when it's installed
  // and its provider is enabled, else whatever the text-generation turns use.
  const resolvedDeploymentModelId = useMemo(() => {
    const picked = deploymentSettings?.agentModelId ?? null;
    const model = picked ? utilityCandidateModels.find((candidate) => candidate.id === picked) : null;
    if (model && model.available !== false && enabledProviderIdSet.has(model.providerId)) return picked;
    return resolvedUtilityModelId;
  }, [
    deploymentSettings?.agentModelId,
    enabledProviderIdSet,
    resolvedUtilityModelId,
    utilityCandidateModels,
  ]);
  const resolvedDeploymentModel = useMemo(
    () => utilityCandidateModels.find((model) => model.id === resolvedDeploymentModelId) ?? null,
    [resolvedDeploymentModelId, utilityCandidateModels]
  );
  const deploymentReasoningOptions = useMemo(
    () => reasoningOptionsForModel(resolvedDeploymentModel),
    [resolvedDeploymentModel]
  );
  // A deploy is a real implementation task, so an unset or stale effort uses
  // the selected model's normal default rather than Text generation's cheap
  // one-shot fallback.
  const resolvedDeploymentReasoningEffort = useMemo(() => {
    if (deploymentReasoningOptions.length === 0) return null;
    const stored = deploymentSettings?.reasoningEffort ?? null;
    if (stored && deploymentReasoningOptions.some((option) => option.value === stored)) return stored;
    return defaultReasoningEffortForModel(resolvedDeploymentModel);
  }, [deploymentReasoningOptions, deploymentSettings?.reasoningEffort, resolvedDeploymentModel]);
  const deploymentThreadReasoningPatch = useMemo(
    () => threadReasoningPatchForModel(resolvedDeploymentModel, resolvedDeploymentReasoningEffort),
    [resolvedDeploymentModel, resolvedDeploymentReasoningEffort]
  );

  const disposeThreadRuntime = useCallback(async (threadId: string) => {
    try {
      await window.orion?.disposeAgentThread?.(threadId);
    } catch (error) {
      console.error('Could not dispose agent thread runtime', error);
    }
  }, []);

  const [syncingAntigravityThreadId, setSyncingAntigravityThreadId] = useState<string | null>(null);

  const handleSyncAntigravityThreadTurns = useCallback(async (thread: Thread) => {
    if (
      !thread ||
      thread.remote ||
      thread.status === 'running' ||
      Boolean(activeRunsByThreadRef.current[thread.id]) ||
      pendingTurnStartsRef.current.has(thread.id)
    ) {
      return;
    }
    if (syncingAntigravityThreadId === thread.id) return;
    const state = useOrionStore.getState();
    const project = findProjectById({ projects: state.projects, noProject: state.noProject }, thread.projectId);
    setSyncingAntigravityThreadId(thread.id);
    try {
      const result = await syncAntigravityThreadLatestTurns(thread, project?.path ?? null, {
        isThreadBusy: () => {
          const latest = useOrionStore.getState().threads.find((candidate) => candidate.id === thread.id);
          return Boolean(
            !latest ||
              latest.status === 'running' ||
              activeRunsByThreadRef.current[thread.id] ||
              pendingTurnStartsRef.current.has(thread.id)
          );
        },
      });
      if (!result.ok) {
        toast.warning('Could not sync Antigravity turns', { description: result.error });
        return;
      }
      if (result.addedCount > 0 || result.updatedCount > 0) {
        toast.success('Synced latest Antigravity turns', {
          description:
            result.addedCount > 0
              ? `Added ${result.addedCount} new ${result.addedCount === 1 ? 'message' : 'messages'}.`
              : 'Updated the latest turn from local Antigravity storage.',
        });
      } else {
        toast('Thread is already up to date', {
          description: 'No newer turns were found in local Antigravity storage.',
        });
      }
    } finally {
      setSyncingAntigravityThreadId((current) => (current === thread.id ? null : current));
    }
  }, [syncingAntigravityThreadId]);

  const deleteThreadWithRuntime = useCallback(
    async (
      threadId: string,
      options?: { deleteAntigravitySession?: boolean; cleanSessionIds?: string[] }
    ) => {
      const state = useOrionStore.getState();
      // Deleting another machine's thread here removes it from this
      // machine's list only (that machine keeps it): don't list it again.
      const remote = state.threads.find((thread) => thread.id === threadId)?.remote;
      if (remote?.threadId) dismissRemoteThread(remote.machineId, remote.threadId);
      const threadIds = new Set([threadId]);
      // A spawned child has an independent runtime. Deleting its parent must
      // therefore walk the whole subtree instead of merely orphaning work
      // that can continue changing the workspace in the background.
      let foundChild = true;
      while (foundChild) {
        foundChild = false;
        for (const thread of state.threads) {
          if (thread.parentThreadId && threadIds.has(thread.parentThreadId) && !threadIds.has(thread.id)) {
            threadIds.add(thread.id);
            foundChild = true;
          }
        }
      }

      const removedThreads = state.threads.filter((thread) => threadIds.has(thread.id));
      // Other machines' threads an agent of it started there go with it here
      // too, and must not come back as top-level threads with the next listing.
      for (const thread of removedThreads) {
        if (thread.id !== threadId && thread.remote?.threadId) {
          dismissRemoteThread(thread.remote.machineId, thread.remote.threadId);
        }
      }
      const runIds: string[] = [];
      const spawnIds: string[] = [];
      // Invalidate any pending background subagent report delivery synchronously
      // BEFORE awaiting runtime teardown so no report turn can race past Delete.
      clearPendingSubagentReports(removedThreads.map((thread) => thread.id));
      for (const thread of removedThreads) {
        const runId = activeRunsByThread[thread.id];
        if (runId) {
          runIds.push(runId);
          runOutputMessages.current.delete(runId);
          clearActiveRun(runId);
        }
        if (thread.spawnId) spawnIds.push(thread.spawnId);
        const reportingSpawnId = reportingSubagentSpawnsRef.current.get(thread.id);
        if (reportingSpawnId) {
          reportingSubagentSpawnsRef.current.delete(thread.id);
          if (!spawnIds.includes(reportingSpawnId)) spawnIds.push(reportingSpawnId);
        }
      }

      await Promise.all(runIds.map((runId) => window.orion?.stopAgentTurn?.(runId, { terminateBackground: true })));
      await Promise.all(removedThreads.map((thread) => disposeThreadRuntime(thread.id)));
      // Their built-in browser tabs go with them.
      for (const thread of removedThreads) void window.orion?.browser?.closeThreadTabs(thread.id);
      for (const spawnId of spawnIds) {
        void window.orion?.reportSubagentResult?.({
          spawnId,
          ok: false,
          stopped: true,
          result: 'Subagent thread was deleted by the user.',
        });
      }
      // Delete children first so no orphan can briefly surface as a top-level
      // thread while the persisted store updates.
      for (const thread of [...removedThreads].reverse()) {
        deleteThread(thread.id);
        subagentReportGenerationRef.current.delete(thread.id);
      }

      // Optional thread-delete sync with local Antigravity storage (`agy conversations clean`).
      // NEVER silently inherit host settings for unprompted/paired deletions: only clean
      // when explicitly requested, and restrict targets strictly to the confirmed snapshot
      // intersected with currently cleanable (non-shared) sessions.
      const shouldSyncDeleteAntigravity = options?.deleteAntigravitySession === true;
      const confirmedSessionIdSet = Array.isArray(options?.cleanSessionIds)
        ? new Set(options.cleanSessionIds.filter((id) => typeof id === 'string' && id.trim()))
        : null;
      const remaining = useOrionStore.getState().threads;
      if (shouldSyncDeleteAntigravity && window.orion?.deleteAntigravityThreadSession) {
        const { cleanableSessionIds, skippedSharedSessionIds, remainingAntigravitySessionIds } =
          collectAntigravityCleanupTargets(removedThreads, remaining);
        const targetsToClean = confirmedSessionIdSet
          ? cleanableSessionIds.filter((id) => confirmedSessionIdSet.has(id))
          : [];
        const skippedConfirmedShared = confirmedSessionIdSet
          ? skippedSharedSessionIds.filter((id) => confirmedSessionIdSet.has(id))
          : skippedSharedSessionIds;
        if (skippedConfirmedShared.length > 0) {
          toast('Kept local Antigravity conversation', {
            description: 'Another active Durango thread still uses the same Antigravity session.',
          });
        }
        const deletedThreadIds = removedThreads.map((candidate) => candidate.id);
        for (const sessionId of targetsToClean) {
          const owner = removedThreads.find((candidate) => getLocalAntigravitySessionId(candidate) === sessionId);
          void window.orion
            .deleteAntigravityThreadSession({
              sessionId,
              threadId: owner?.id ?? threadId,
              deletedThreadIds,
              remainingSessionIds: remainingAntigravitySessionIds,
            })
            .then((result) => {
              if (result.ok) {
                if (result.alreadyRemoved) {
                  toast('Thread deleted', {
                    description: 'The local Antigravity conversation had already been removed on disk.',
                  });
                } else {
                  toast.success('Deleted local Antigravity conversation', {
                    description: result.totalSizeLabel ? `Freed ${result.totalSizeLabel}.` : undefined,
                  });
                }
              } else if (result.skipped && result.reason === 'shared-session') {
                toast('Kept local Antigravity conversation', {
                  description: result.error,
                });
              } else {
                toast.warning('Thread deleted, but Antigravity storage was not cleaned', {
                  description: result.error,
                });
              }
            })
            .catch((error: unknown) => {
              toast.warning('Thread deleted, but Antigravity storage was not cleaned', {
                description: error instanceof Error ? error.message : String(error),
              });
            });
        }
      }

      setSelectedWorkspacePathByThread((prev) => {
        let mutated = false;
        const next = { ...prev };
        for (const thread of removedThreads) {
          if (thread.id in next) {
            delete next[thread.id];
            mutated = true;
          }
        }
        return mutated ? next : prev;
      });

      // Every Durango workspace no remaining thread uses goes with them, unless
      // it still holds work that has not landed: that is never discarded silently.
      // Union store-tracked workspaces with registry-tagged entries (`threadId`)
      // so workspaces created mid-turn or by subagents are also cleaned up.
      const remainingWorkspacePaths = new Set(
        remaining.flatMap((candidate) =>
          threadDurangoWorkspaces(candidate).map((ws) => normalizeWorkspacePath(ws.path))
        )
      );
      const registryResults = typeof window.orion?.listThreadDurangoWorkspaces === 'function'
        ? await Promise.all(
            removedThreads.map((thread) =>
              window.orion!.listThreadDurangoWorkspaces!({ threadId: thread.id }).catch(() => null)
            )
          )
        : [];
      const orphaned = new Map<string, ThreadDurangoWorkspace>();
      const considerOrphan = (ws: ThreadDurangoWorkspace) => {
        if (!ws?.path) return;
        const key = normalizeWorkspacePath(ws.path);
        if (!remainingWorkspacePaths.has(key) && !orphaned.has(key)) {
          orphaned.set(key, ws);
        }
      };
      for (const thread of removedThreads) {
        for (const ws of threadDurangoWorkspaces(thread)) {
          considerOrphan(ws);
        }
      }
      for (const res of registryResults) {
        if (res?.ok && Array.isArray(res.workspaces)) {
          for (const ws of res.workspaces) {
            considerOrphan(ws);
          }
        }
      }
      for (const workspace of orphaned.values()) {
        void window.orion
          ?.removeDurangoWorkspace?.({
            name: workspace.name,
            repo: workspace.repo,
            path: workspace.path,
            expectedPath: workspace.path,
            expectedCreatedAt: workspace.createdAt || undefined,
          })
          .then((result) => {
            if (result.ok) return;
            toast.warning(`Kept Durango workspace ${workspace.name}`, {
              description: result.unlanded
                ? `It has work that has not landed. Remove it with \`durango-code ws rm ${workspace.name} --force\`.`
                : result.error,
            });
          });
      }
    },
    [activeRunsByThread, clearActiveRun, deleteThread, disposeThreadRuntime]
  );

  // A workspace removed outside its thread (by another thread's agent, or in a
  // terminal) is released from every thread that still points at it. Driven by
  // main's `~/.durango/` watcher (with mount, focus/visibility, and a 60s
  // visible-window safety poll for direct folder deletions like `rm -rf`).
  useEffect(() => {
    const focusCooldown = createFocusCooldown(10_000);
    const isVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible';
    const check = () => {
      focusCooldown.mark();
      void releaseMissingDurangoWorkspaces();
    };
    const onResume = () => {
      if (!isVisible()) return;
      focusCooldown.trigger(() => {
        if (isVisible()) void releaseMissingDurangoWorkspaces();
      });
    };
    check();
    const timer = window.setInterval(() => {
      if (isVisible()) void releaseMissingDurangoWorkspaces();
    }, 60_000);
    const unsubscribeChanged = window.orion?.onDurangoWorkspaceChanged?.(() => {
      void releaseMissingDurangoWorkspaces();
    });
    window.addEventListener('focus', onResume);
    document.addEventListener('visibilitychange', onResume);
    return () => {
      focusCooldown.cancel();
      window.clearInterval(timer);
      unsubscribeChanged?.();
      window.removeEventListener('focus', onResume);
      document.removeEventListener('visibilitychange', onResume);
    };
  }, []);

  // Finished Durango workspaces are swept now and then, so they stop piling up
  // on disk: `ws prune` removes the ones whose change was merged or abandoned
  // and the ones that sat idle with no change and no edits, never one a process
  // runs in. On top of that, a workspace stays while a thread using it is
  // running, or was active recently (the user may still ask for more), and the
  // threads that used it start a fresh session in a new one next time.
  const sweepDurangoWorkspaces = useCallback(async () => {
    const orion = window.orion;
    if (!orion?.pruneDurangoWorkspaces) return;
    // A turn holds pendingTurnStartsRef from before its "workspace is being
    // removed" check until it shows as running, so a start in preflight counts.
    const busy = (thread: Thread, ownRemoval: Set<string> = new Set()) =>
      thread.status === 'running' ||
      Boolean(activeRunsByThreadRef.current[thread.id]) ||
      pendingTurnStartsRef.current.has(thread.id) ||
      workspaceSetupThreadIdsRef.current.has(thread.id) ||
      (workspaceRemovalThreadIdsRef.current.has(thread.id) && !ownRemoval.has(thread.id));
    const busyPaths = async (exceptIds: Set<string> = new Set()) => {
      const threads = useOrionStore.getState().threads;
      const busyThreadIds = new Set<string>();
      const keep = new Set<string>();
      for (const thread of threads) {
        if (exceptIds.has(thread.id) || !busy(thread)) continue;
        busyThreadIds.add(thread.id);
        for (const ws of threadDurangoWorkspaces(thread)) {
          keep.add(ws.path);
        }
      }
      // Also protect any workspace in ~/.durango/workspaces.json whose threadId
      // belongs to a busy thread (e.g. parallel subagents not yet adopted into the store).
      if (busyThreadIds.size > 0 && orion.listDurangoWorkspaces) {
        const listed = await orion.listDurangoWorkspaces({ includeSizes: false }).catch(() => null);
        if (listed?.ok && Array.isArray(listed.workspaces)) {
          for (const entry of listed.workspaces) {
            if (entry.threadId && busyThreadIds.has(entry.threadId) && entry.path) {
              keep.add(entry.path);
            }
          }
        }
      }
      return [...keep];
    };
    const plan = await orion.pruneDurangoWorkspaces({
      dryRun: true,
      keep: await busyPaths(),
      idleDays: WORKSPACE_SWEEP_IDLE_DAYS,
    });
    if (!plan.ok || !plan.removed?.length) return;
    const now = Date.now();
    const sharing = (workspacePath: string) => {
      const targetKey = normalizeWorkspacePath(workspacePath);
      return useOrionStore
        .getState()
        .threads.filter((thread) =>
          threadDurangoWorkspaces(thread).some((ws) => normalizeWorkspacePath(ws.path) === targetKey)
        );
    };
    const quietFor = (reason: string) =>
      reason === 'idle' ? WORKSPACE_SWEEP_IDLE_DAYS * 24 * 60 * 60_000 : reason === 'missing' ? 0 : WORKSPACE_SWEEP_GRACE_MS;
    const candidates = plan.removed.filter((verdict) =>
      sharing(verdict.path).every(
        (thread) => !busy(thread) && now - getThreadActivityTime(thread).getTime() >= quietFor(verdict.reason)
      )
    );
    if (candidates.length === 0) return;
    const marked = new Set(candidates.flatMap((verdict) => sharing(verdict.path).map((thread) => thread.id)));
    markWorkspaceThreads('removal', marked, true);
    // Marked and re-checked in one synchronous step: a turn that reserved its
    // start before the mark is seen here, one after it refuses to start.
    const stillQuiet = candidates.filter((verdict) => sharing(verdict.path).every((thread) => !busy(thread, marked)));
    const threadIds = new Set(stillQuiet.flatMap((verdict) => sharing(verdict.path).map((thread) => thread.id)));
    markWorkspaceThreads(
      'removal',
      [...marked].filter((id) => !threadIds.has(id)),
      false
    );
    if (stillQuiet.length === 0) return;
    try {
      const removingPaths = stillQuiet.map((verdict) => verdict.path);
      await Promise.all([...threadIds].map((id) => preserveThreadReplyImages(id, removingPaths)));
      await Promise.all([...threadIds].map((id) => disposeThreadRuntime(id)));
      const result = await orion.pruneDurangoWorkspaces({
        only: removingPaths,
        keep: await busyPaths(threadIds),
        idleDays: WORKSPACE_SWEEP_IDLE_DAYS,
      });
      if (!result.removed?.length) return;
      await releaseMissingDurangoWorkspaces(result.removed.map((verdict) => verdict.path));
      const shown = result.removed.filter((verdict) => verdict.reason !== 'missing');
      if (shown.length > 0) {
        toast(`Removed ${shown.length} finished Durango workspace${shown.length === 1 ? '' : 's'}`, {
          description: shown.map((verdict) => verdict.name).join(', '),
        });
      }
    } finally {
      markWorkspaceThreads('removal', threadIds, false);
    }
  }, [disposeThreadRuntime, markWorkspaceThreads]);

  useEffect(() => {
    if (!window.orion?.pruneDurangoWorkspaces) return;
    let sweeping = false;
    const sweep = () => {
      if (sweeping) return;
      sweeping = true;
      void sweepDurangoWorkspaces()
        .catch((error) => console.error('Durango workspace sweep failed', error))
        .finally(() => {
          sweeping = false;
        });
    };
    const first = window.setTimeout(sweep, WORKSPACE_SWEEP_FIRST_MS);
    const timer = window.setInterval(sweep, WORKSPACE_SWEEP_EVERY_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [sweepDurangoWorkspaces]);

  // Removes a thread's Durango workspace (and detaches it from every branch or
  // subagent sharing it). When the primary app-managed workspace is removed,
  // sessions recorded inside it are cleared so the next message starts fresh.
  const handleRemoveThreadWorkspace = useCallback(
    async (threadId: string, targetWorkspace?: ThreadDurangoWorkspace) => {
      const state = useOrionStore.getState();
      const targetThread = state.threads.find((thread) => thread.id === threadId);
      const workspace = targetWorkspace ?? targetThread?.durangoWorkspace ?? threadDurangoWorkspaces(targetThread)[0];
      if (!workspace || !window.orion?.removeDurangoWorkspace) return;
      const targetKey = normalizeWorkspacePath(workspace.path);
      const sharing = state.threads.filter((thread) =>
        threadDurangoWorkspaces(thread).some((ws) => normalizeWorkspacePath(ws.path) === targetKey)
      );
      const sharingIds = sharing.map((thread) => thread.id);
      if (sharingIds.some((id) => workspaceRemovalThreadIdsRef.current.has(id))) return;
      if (sharing.some((thread) => thread.status === 'running' || activeRunsByThreadRef.current[thread.id])) {
        toast.error('Stop the agents working in this workspace before removing it');
        return;
      }
      const confirmed = await confirmDialog({
        title: `Remove Durango workspace ${workspace.name}?`,
        description:
          'Its directory is deleted. ' +
          (sharing.length > 1 ? `${sharing.length} threads work in it; they ` : 'The thread ') +
          'keep their transcripts, and the next message starts a fresh agent session in a new workspace.',
        confirmLabel: 'Remove',
        tone: 'danger',
      });
      if (!confirmed) {
        return;
      }
      markWorkspaceThreads('removal', sharingIds, true);
      try {
        const removingDirs = [workspace.workingDir, workspace.path].filter(
          (dir): dir is string => typeof dir === 'string' && dir.length > 0
        );
        await Promise.all(sharingIds.map((id) => preserveThreadReplyImages(id, removingDirs)));
        await Promise.all(sharingIds.map((id) => disposeThreadRuntime(id)));
        let result = await window.orion.removeDurangoWorkspace({
          name: workspace.name,
          repo: workspace.repo,
          path: workspace.path,
          expectedPath: workspace.path,
          expectedCreatedAt: workspace.createdAt || undefined,
        });
        if (!result.ok && result.unlanded) {
          const discardConfirmed = await confirmDialog({
            title: `${workspace.name} has unlanded work`,
            description: 'Discard the unlanded work and remove the workspace anyway?',
            detail: result.error?.trim() || undefined,
            confirmLabel: 'Discard and remove',
            tone: 'danger',
          });
          if (!discardConfirmed) {
            return;
          }
          result = await window.orion.removeDurangoWorkspace({
            name: workspace.name,
            repo: workspace.repo,
            path: workspace.path,
            force: true,
            expectedPath: workspace.path,
            expectedCreatedAt: workspace.createdAt || undefined,
          });
        }
        if (!result.ok) {
          toast.error(`Could not remove ${workspace.name}`, { description: result.error });
          return;
        }
        const removedAt = new Date().toISOString();
        for (const thread of sharing) {
          const currentThread =
            useOrionStore.getState().threads.find((candidate) => candidate.id === thread.id) ?? thread;
          const detached = detachThreadDurangoWorkspace(currentThread, workspace.path);
          if (!detached.changed) continue;
          const resumeContext = detached.removedWasPrimaryNonAdopted
            ? await resolveWorkspaceRemovedResumeContext(currentThread)
            : undefined;
          const liveThread =
            useOrionStore.getState().threads.find((candidate) => candidate.id === thread.id) ?? currentThread;
          const update = buildDetachedWorkspaceThreadPatch({
            thread: liveThread,
            removedPath: workspace.path,
            removedAt,
            resumeContext,
          });
          if (!update.changed) continue;
          updateThread(liveThread.id, update.patch);
        }
        await flushOrionThreadsSave();
        toast.success(`Removed Durango workspace ${workspace.name}`);
      } finally {
        markWorkspaceThreads('removal', sharingIds, false);
      }
    },
    [disposeThreadRuntime, markWorkspaceThreads, updateThread]
  );

  const removeProjectWithRuntimes = useCallback(
    async (projectId: string) => {
      const projectThreads = useOrionStore.getState().threads.filter((thread) => thread.projectId === projectId);
      const runIds = projectThreads
        .map((thread) => activeRunsByThread[thread.id])
        .filter((runId): runId is string => Boolean(runId));
      for (const runId of runIds) {
        runOutputMessages.current.delete(runId);
        clearActiveRun(runId);
      }
      await Promise.all(runIds.map((runId) => window.orion?.stopAgentTurn?.(runId, { terminateBackground: true })));
      await Promise.all(projectThreads.map((thread) => disposeThreadRuntime(thread.id)));
      for (const thread of projectThreads) {
        if (!thread.spawnId) continue;
        void window.orion?.reportSubagentResult?.({
          spawnId: thread.spawnId,
          ok: false,
          stopped: true,
          result: 'Subagent project was removed by the user.',
        });
      }
      removeProject(projectId);
    },
    [activeRunsByThread, clearActiveRun, disposeThreadRuntime, removeProject]
  );

  // Claude Code CLI terminal threads: main discovers the live CLI session id
  // from claude's on-disk session store (the interactive TUI ignores
  // --session-id) and pushes it here. Stored on the thread so later spawns
  // can --resume it after an app restart. Registered app-wide (not in
  // TerminalView) so ids aren't missed while the terminal view is unmounted.
  useEffect(() => {
    if (!window.orion?.onTerminalSession) return undefined;
    return window.orion.onTerminalSession((event) => {
      setThreadAgentSession(event.threadId, 'claude', event.sessionId);
    });
  }, [setThreadAgentSession]);

  // Live slash-command lists pushed by Claude, Antigravity, Grok, or Codex sessions.
  // Full replacement per project (kept separate per provider).
  useEffect(() => {
    if (!window.orion?.onSlashCommands) return undefined;
    return window.orion.onSlashCommands(({ projectPath, providerId, commands }) => {
      const key = projectPath ?? '';
      if (providerId === 'antigravity') {
        setAntigravitySlashCommandsByProject((prev) => ({ ...prev, [key]: commands }));
      } else if (providerId === 'grok') {
        setGrokSlashCommandsByProject((prev) => ({ ...prev, [key]: commands }));
      } else if (providerId === 'codex') {
        setCodexSlashCommandsByProject((prev) => ({ ...prev, [key]: commands }));
      } else {
        setSlashCommandsByProject((prev) => ({ ...prev, [key]: commands }));
      }
    });
  }, []);

  // Prefetch the project's command list when a Claude-backed, Antigravity, Grok,
  // or Codex thread is selected, so the first "/" keystroke shows real commands
  // and discovered skills instead of only the static fallback.
  useEffect(() => {
    if (
      (!selectedThreadClaudeBacked &&
        !selectedThreadAntigravity &&
        !selectedThreadGrok &&
        !selectedThreadCodex) ||
      !selectedThreadId
    ) {
      return;
    }
    const providerKey = selectedThreadCodex
      ? 'codex'
      : selectedThreadAntigravity
        ? 'antigravity'
        : selectedThreadGrok
          ? 'grok'
          : 'claude';
    if (providerKey === 'claude' && !selectedThreadProjectPath) {
      return;
    }
    const projectKey = selectedThreadProjectPath ?? '';
    const existing =
      providerKey === 'codex'
        ? codexSlashCommandsByProject[projectKey]
        : providerKey === 'antigravity'
          ? antigravitySlashCommandsByProject[projectKey]
          : providerKey === 'grok'
            ? grokSlashCommandsByProject[projectKey]
            : slashCommandsByProject[projectKey];
    if (existing) return;
    let cancelled = false;
    void window.orion
      ?.listSlashCommands?.({
        threadId: selectedThreadId,
        projectPath: selectedThreadProjectPath || null,
        providerId: providerKey,
      })
      .then((result) => {
        if (cancelled || !result?.ok || !result.commands) return;
        const commands = result.commands;
        if (providerKey === 'codex') {
          setCodexSlashCommandsByProject((prev) => ({ ...prev, [projectKey]: commands }));
        } else if (providerKey === 'antigravity') {
          setAntigravitySlashCommandsByProject((prev) => ({ ...prev, [projectKey]: commands }));
        } else if (providerKey === 'grok') {
          setGrokSlashCommandsByProject((prev) => ({ ...prev, [projectKey]: commands }));
        } else {
          setSlashCommandsByProject((prev) => ({ ...prev, [projectKey]: commands }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    antigravitySlashCommandsByProject,
    codexSlashCommandsByProject,
    grokSlashCommandsByProject,
    selectedThreadAntigravity,
    selectedThreadClaudeBacked,
    selectedThreadCodex,
    selectedThreadGrok,
    selectedThreadId,
    selectedThreadProjectPath,
    slashCommandsByProject,
  ]);

  selectedThreadProjectPathRef.current = selectedThreadProjectPath ?? null;

  const refreshComposerSkills = useCallback(async (projectDirOverride?: string | null) => {
    if (!window.orion?.listSkills) {
      setComposerSkills([]);
      return;
    }
    const seq = ++composerSkillsSeqRef.current;
    const projectDir =
      projectDirOverride !== undefined ? projectDirOverride : selectedThreadProjectPathRef.current;
    setComposerSkillsLoading(true);
    try {
      const result = await window.orion.listSkills(projectDir ? { projectDir } : undefined);
      if (seq !== composerSkillsSeqRef.current) return;
      if (result?.ok) {
        setComposerSkills(result.skills ?? []);
      }
    } catch {
      // Non-fatal: keep the last known skills snapshot.
    } finally {
      if (seq === composerSkillsSeqRef.current) {
        setComposerSkillsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void refreshComposerSkills(selectedThreadProjectPath ?? null);
  }, [refreshComposerSkills, selectedThreadProjectPath]);

  useEffect(() => {
    if (!skillsPopoverOpen && composerMenuSection !== 'skills') return;
    void refreshComposerSkills(selectedThreadProjectPath ?? null);
  }, [composerMenuSection, refreshComposerSkills, selectedThreadProjectPath, skillsPopoverOpen]);

  useEffect(() => {
    if (!window.orion?.onSkillsChanged) return undefined;
    return window.orion.onSkillsChanged(() => {
      void refreshComposerSkills();
    });
  }, [refreshComposerSkills]);

  useEffect(() => {
    if (!selectedThreadSkillProvider) {
      setSkillsPopoverOpen(false);
    }
  }, [selectedThreadSkillProvider]);

  // No default text-generation model and no usable pick: ask, once per launch,
  // as long as there is something installed to choose from.
  const showTextGenerationModelPrompt =
    storeHydrated &&
    agentModelsLoaded &&
    !resolvedUtilityModelId &&
    !textGenerationPromptDismissed &&
    !settingsOpen &&
    !showOnboardingModal &&
    !showWorkspaceSyncConsentPrompt &&
    utilityCandidateModels.some(
      (model) => model.available !== false && enabledProviderIdSet.has(model.providerId)
    );
  // Remote control engine lives in main; push the persisted opt-in settings on
  // hydration and every change, and mirror its state for the prompt box's
  // machine picker (the settings tab keeps its own subscription while mounted).
  const [remoteControlState, setRemoteControlState] = useState<RemoteControlState | null>(null);
  const remoteControlStateRef = useRef<RemoteControlState | null>(null);
  const updateRemoteControlState = useCallback((next: RemoteControlState | null) => {
    remoteControlStateRef.current = next;
    setRemoteControlState(next);
  }, []);
  useEffect(() => {
    let cancelled = false;
    let unsubscribeHydration = () => {};
    let finishHydrationWait = () => {};
    const configure = async () => {
      if (!useOrionStore.persist.hasHydrated()) {
        await new Promise<void>((resolve) => {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            unsubscribeHydration();
            resolve();
          };
          finishHydrationWait = finish;
          unsubscribeHydration = useOrionStore.persist.onFinishHydration(finish);
          if (useOrionStore.persist.hasHydrated()) finish();
        });
      }
      if (cancelled) return;
      // The effect may have mounted with defaults; after the await, read the
      // hydrated store rather than sending that stale closure to main.
      await window.orion?.remoteControlConfigure?.(useOrionStore.getState().remoteControlSettings);
      if (cancelled) return;
      const state = await window.orion?.remoteControlGetState?.();
      if (!cancelled) updateRemoteControlState(state ?? null);
    };
    void configure();
    return () => {
      cancelled = true;
      finishHydrationWait();
    };
  }, [remoteControlSettings, updateRemoteControlState]);
  useEffect(() => {
    const unsubscribe = window.orion?.onRemoteState?.((state) => updateRemoteControlState(state));
    return () => unsubscribe?.();
  }, [updateRemoteControlState]);
  const remoteMachines = remoteControlState?.machines ?? EMPTY_REMOTE_MACHINES;
  // The prompt box offers other machines once remote control is on, signed
  // in, and at least one machine is paired.
  const remoteMachinesAvailable = Boolean(
    remoteControlSettings.enabled &&
      remoteControlIsAuthenticated(accountState.authenticated, remoteControlState?.authenticated) &&
      remoteMachines.length > 0
  );
  const localMachineName = remoteControlState?.machineName ?? 'This machine';
  const [handingOverByThread, setHandingOverByThread] = useState<Record<string, string>>({});
  const [pendingHandoverByThread, setPendingHandoverByThread] = useState<Record<string, PendingHandoverTarget>>({});
  const clearPendingHandover = useCallback((threadId: string) => {
    setPendingHandoverByThread((prev) => {
      if (!(threadId in prev)) return prev;
      const next = { ...prev };
      delete next[threadId];
      return next;
    });
  }, []);
  const stageThreadHandover = useCallback(
    (threadId: string, machine: RemoteMachineEntry | null) => {
      const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
      if (!thread) return;
      const nextTarget = nextPendingHandoverState(thread.remote?.machineId ?? null, machine, localMachineName);
      setPendingHandoverByThread((prev) => {
        if (!nextTarget) {
          if (!(threadId in prev)) return prev;
          const next = { ...prev };
          delete next[threadId];
          return next;
        }
        return { ...prev, [threadId]: nextTarget };
      });
    },
    [localMachineName]
  );
  // A thread left running on a machine that is no longer paired (or with
  // remote control off) can't be followed or stopped from here: it shows as
  // stopped rather than running forever. Turning remote control back on and
  // reaching the machine brings its real status back.
  const remoteEngineReady = Boolean(remoteControlState && !remoteControlState.starting);
  // Why a remote thread's copy can't come from its machine now; undefined
  // while it can (connected, connecting) or the pairings are still loading.
  const remoteMachineById = useMemo(
    () => new Map(remoteMachines.map((machine) => [machine.id, machine])),
    [remoteMachines]
  );
  const remoteMachineUnreachableReason = (machineId: string): RemoteMachineUnreachable | undefined => {
    if (!remoteEngineReady) return undefined;
    if (!remoteControlSettings.enabled) return 'disabled';
    const machine = remoteMachineById.get(machineId);
    if (!machine) return 'unpaired';
    if (machine.status !== 'offline' && machine.status !== 'error') return undefined;
    return machine.reason === 'signed_out' ? 'signed_out' : 'offline';
  };
  useEffect(() => {
    if (!storeHydrated || (remoteControlSettings.enabled && !remoteEngineReady)) return;
    const paired = new Set(remoteControlSettings.enabled ? remoteMachines.map((machine) => machine.id) : []);
    for (const thread of useOrionStore.getState().threads) {
      if (thread.remote && thread.status === 'running' && !paired.has(thread.remote.machineId)) {
        useOrionStore.getState().updateThread(thread.id, { status: 'idle' });
      }
    }
  }, [remoteControlSettings.enabled, remoteEngineReady, remoteMachines, storeHydrated, threads]);

  // A long-lived renderer may outlast the main process catalog TTL.
  // A normal read serves cached rows and refreshes expired providers in the background.
  const lastPickerModelRead = useRef({ fx: 0, claude: 0 });
  useEffect(() => {
    if (!modelPickerOpen || (activeProviderTab !== 'fx' && activeProviderTab !== 'claude')) return;
    const claude = activeProviderTab === 'claude';
    if (Date.now() - lastPickerModelRead.current[activeProviderTab] < (claude ? 60_000 : 5 * 60_000)) return;
    lastPickerModelRead.current[activeProviderTab] = Date.now();
    void refreshAgentModels(false, claude);
  }, [activeProviderTab, modelPickerOpen, refreshAgentModels]);

  useEffect(() => {
    if (!modelPickerOpen) return undefined;

    const handlePointerDown = (event: MouseEvent) => {
      if (isInsideModelInfoTooltip(event.target)) return;
      if (!modelPickerRef.current?.contains(event.target as Node)) {
        setModelPickerOpen(false);
        setModelSearch('');
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setModelPickerOpen(false);
        setModelSearch('');
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [modelPickerOpen]);

  useEffect(() => {
    if (!utilityModelPickerOpen) return undefined;

    const close = () => {
      setUtilityModelPickerOpen(false);
      setUtilityModelSearch('');
    };
    const handlePointerDown = (event: MouseEvent) => {
      if (isInsideModelInfoTooltip(event.target)) return;
      if (!utilityModelPickerRef.current?.contains(event.target as Node)) close();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [utilityModelPickerOpen]);

  useEffect(() => {
    if (!skillsPopoverOpen) return undefined;

    const handlePointerDown = (event: MouseEvent) => {
      if (!skillsPickerRef.current?.contains(event.target as Node)) {
        setSkillsPopoverOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSkillsPopoverOpen(false);
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [skillsPopoverOpen]);

  useEffect(() => {
    if (!codexSettingsOpen) return undefined;

    const handlePointerDown = (event: MouseEvent) => {
      if (!codexSettingsRef.current?.contains(event.target as Node)) {
        setCodexSettingsOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setCodexSettingsOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [codexSettingsOpen]);

  useEffect(() => {
    if (!accessModeOpen) return undefined;

    const handlePointerDown = (event: MouseEvent) => {
      if (!accessModeRef.current?.contains(event.target as Node)) {
        setAccessModeOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setAccessModeOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [accessModeOpen]);

  useEffect(() => {
    if (!shouldShowAgentSettings) {
      setCodexSettingsOpen(false);
    }
  }, [shouldShowAgentSettings]);

  // Re-blur the account email when Settings closes or the signed-in identity
  // changes. Keying the reveal to the identity also keeps a newly rendered
  // account concealed before this effect clears the previous state.
  useEffect(() => {
    setRevealedAccountIdentity(null);
  }, [settingsOpen, accountIdentity]);

  const selectedThreadRunning = selectedThread?.status === 'running';
  const {
    gitState,
    gitLoading,
    gitBusy,
    cloudState,
    cloudBusy,
    cloudApp,
    cloudDeployingDir,
    repositoryOperationBusy,
    refreshGitState,
    refreshCloudState,
    recordCloudApp,
    handleCheckoutBranch,
    handleCreateBranch,
    handleCommitAndPush,
    handleChangeSourceControlToOrion,
    handleAuthorizeGithubMirror,
    handleCloudPull,
    handleOpenCloudApp,
    handleCloudDeploy,
  } = useSourceAndCloudActions({
    activeWorkingDir,
    activeThreadProject,
    activeDurangoWorkspace,
    selectedThreadRunning,
    accountState,
    deploymentSettings,
    resolvedDeploymentModelId,
    deploymentThreadReasoningPatch,
    resolveUtilityTurn,
    createThread,
    updateThread,
    setActiveTab,
    setSettingsTab,
    setSettingsOpen,
    setProjectPickerOpen,
    setBranchPickerOpen,
    startTurnForThreadRef,
  });

  // Durango Credits on-ramp: ONLY shown when provider detection has finished
  // and NO local coding agent subscription/CLI is authenticated.
  const fxInstall = useFxInstall();
  const latestDetectedProviders = useMemo(
    () => resolveLatestDetectedProviders(detectedProvidersState, providerUpdateState),
    [detectedProvidersState, providerUpdateState]
  );
  const showDurangoCreditsOnRamp = useMemo(
    () =>
      storeHydrated &&
      shouldShowDurangoCreditsOnRamp({
        providers: latestDetectedProviders,
        dismissed: durangoCreditsOnRampDismissed,
      }),
    [durangoCreditsOnRampDismissed, latestDetectedProviders, storeHydrated]
  );
  const recommendedDurangoValueModels = useMemo(
    () => getRecommendedDurangoValueModels(agentModels),
    [agentModels]
  );
  const fxInstalled = useMemo(
    () => isFxInstalledInModels(agentModels, latestDetectedProviders),
    [agentModels, latestDetectedProviders]
  );
  const handleOpenDurangoCredits = useCallback(() => {
    void window.orion?.openExternalUrl?.(durangoCreditsUrl(cloudState?.webUrl));
  }, [cloudState?.webUrl]);
  const handleDismissDurangoCreditsOnRamp = useCallback(() => {
    setDurangoCreditsOnRampDismissed(true);
  }, [setDurangoCreditsOnRampDismissed]);
  const handleSelectDurangoStarterModel = useCallback(
    async (model: AgentModel) => {
      if (!accountState.authenticated) {
        void handleStartAccountAuth();
        return;
      }
      const state = useOrionStore.getState();
      if (state.providerSettings.fx?.enabled === false) {
        setProviderEnabled('fx', true);
      }
      if (!fxInstalled) {
        const ok = await installFx();
        if (!ok) {
          toast.error(getFxInstallState().error || 'Could not install fx.');
          return;
        }
      }
      userPickedModelRef.current = true;
      setActiveProviderTab('fx');
      setDefaultModelId(model.id);
      const activeId = useOrionStore.getState().selectedThreadId;
      const activeThread = activeId
        ? useOrionStore.getState().threads.find((candidate) => candidate.id === activeId)
        : undefined;
      if (activeThread && !activeThread.subagent && !activeThread.remote) {
        updateThread(activeThread.id, { modelId: model.id });
      }
      if (!useOrionStore.getState().onboardingCompleted) {
        setOnboardingCompleted(true);
      }
      toast.success(`Selected ${model.label}`);
    },
    [
      accountState.authenticated,
      fxInstalled,
      handleStartAccountAuth,
      setDefaultModelId,
      setOnboardingCompleted,
      setProviderEnabled,
      updateThread,
    ]
  );
  const durangoCreditsWelcomeBanner = useMemo(() => {
    if (!showDurangoCreditsOnRamp) return undefined;
    return (
      <DurangoCreditsOnRampCard
        variant="welcome"
        accountAuthenticated={accountState.authenticated}
        accountBusy={accountBusy}
        fxInstalled={fxInstalled}
        installError={fxInstall.error}
        recommendedModels={recommendedDurangoValueModels}
        selectedModelId={selectedAgentModel?.id ?? selectedThread?.modelId ?? null}
        onSignInToDurango={() => void handleStartAccountAuth()}
        onOpenCreditsBilling={handleOpenDurangoCredits}
        onSelectStarterModel={(model) => void handleSelectDurangoStarterModel(model)}
        onDismiss={handleDismissDurangoCreditsOnRamp}
      />
    );
  }, [
    accountBusy,
    accountState.authenticated,
    fxInstall.error,
    fxInstalled,
    handleDismissDurangoCreditsOnRamp,
    handleOpenDurangoCredits,
    handleSelectDurangoStarterModel,
    handleStartAccountAuth,
    recommendedDurangoValueModels,
    selectedAgentModel?.id,
    selectedThread?.modelId,
    showDurangoCreditsOnRamp,
  ]);
  const durangoCreditsModelPickerHint = useMemo(
    () =>
      showDurangoCreditsOnRamp
        ? {
            accountAuthenticated: accountState.authenticated,
            recommendedModels: recommendedDurangoValueModels,
            onSignInToDurango: () => void handleStartAccountAuth(),
            onOpenCredits: handleOpenDurangoCredits,
            onDismiss: handleDismissDurangoCreditsOnRamp,
          }
        : undefined,
    [
      accountState.authenticated,
      handleDismissDurangoCreditsOnRamp,
      handleOpenDurangoCredits,
      handleStartAccountAuth,
      recommendedDurangoValueModels,
      showDurangoCreditsOnRamp,
    ]
  );

  // "Edit" on an earlier user message: its text (and attachments) go back
  // to the composer; sendMessage cuts the transcript when it's sent.
  const beginEditMessage = useCallback(
    (threadId: string, messageId: string) => {
      // A turn still starting (preflight) would put its own draft back if it fails.
      if (pendingTurnStartsRef.current.has(threadId)) return;
      const message = loadedMessages(threadId)?.find((entry) => entry.id === messageId);
      if (!message || message.role !== 'user') return;
      const attachments = (message.attachments ?? []).map((attachment) => ({ ...attachment }));
      // An attachments-only message stores a placeholder as its text.
      const text = attachments.length > 0 && message.content === 'Attached file' ? '' : message.content;
      let previousDraft: { text: string; attachments: FileAttachment[] } = { text: '', attachments: [] };
      composerDraft.updateThreadDraft(threadId, (draft) => {
        previousDraft = { text: draft.text, attachments: draft.attachments };
        return { ...draft, text, attachments };
      });
      setEditingMessages((current) => ({
        ...current,
        // Editing another message of the same thread keeps the draft from before the first edit.
        [threadId]: { messageId, previousDraft: current[threadId]?.previousDraft ?? previousDraft },
      }));
    },
    [composerDraft]
  );

  // "Edit" on a queued follow-up bubble: restore text + attachments to the
  // composer (above anything already typed there) and remove it from the queue.
  const editQueuedMessage = useCallback(
    (threadId: string, queuedId: string) => {
      const queued = useOrionStore
        .getState()
        .threads.find((candidate) => candidate.id === threadId)
        ?.queuedMessages?.find((item) => item.id === queuedId);
      if (!queued) return;
      composerDraft.updateThreadDraft(threadId, (draft) => draftWithRestoredMessage(draft, queued));
      removeQueuedThreadMessage(threadId, queuedId);
      requestAnimationFrame(() => composerDraft.focus(queued.text.length));
    },
    [composerDraft, removeQueuedThreadMessage]
  );

  useEffect(() => {
    if (
      !branchPickerOpen &&
      !threadSearchOpen &&
      !threadMenuOpen &&
      !goalMenuOpen &&
      !openWithOpen
    )
      return undefined;

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (branchPickerOpen && !branchPickerRef.current?.contains(target)) {
        setBranchPickerOpen(false);
      }
      if (openWithOpen && !openWithRef.current?.contains(target)) {
        setOpenWithOpen(false);
      }
      // Sidebar v2's search panel is portaled out of the header row.
      if (
        threadSearchOpen &&
        !threadSearchRef.current?.contains(target) &&
        !(target instanceof Element && target.closest('[data-thread-search-popover]'))
      ) {
        setThreadSearchOpen(false);
      }
      if (threadMenuOpen && !threadMenuRef.current?.contains(target)) {
        setThreadMenuOpen(false);
      }
      if (goalMenuOpen && !goalMenuRef.current?.contains(target)) {
        setGoalMenuOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setBranchPickerOpen(false);
        setThreadSearchOpen(false);
        setThreadMenuOpen(false);
        setGoalMenuOpen(false);
        setOpenWithOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    branchPickerOpen,
    threadMenuOpen,
    goalMenuOpen,
    threadSearchOpen,
    openWithOpen,
  ]);

  useEffect(() => {
    setThreadMenuOpen(false);
  }, [selectedThreadId]);

  useEffect(() => {
    let cancelled = false;
    void window.orion?.listOpenWithApps?.().then((apps) => {
      if (!cancelled && Array.isArray(apps)) setOpenWithApps(apps);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Streamed chunks and incremental activity deltas can arrive many times per
  // second; buffer them briefly so each token doesn't trigger a full store
  // update (and a store persist).
  const [chunkBuffers] = useState(() => new MessageChunkBuffer(
    appendToThreadMessage,
    (threadId, messageId) => loadedMessages(threadId)?.find((message) => message.id === messageId)?.content.length ?? 0,
    (threadId) => useOrionStore.getState().paneThreadIds.includes(threadId)
  ));
  const [btwChunkBuffers] = useState(() => new MessageChunkBuffer(
    appendToBtwExchange,
    (threadId, exchangeId) =>
      useOrionStore
        .getState()
        .transcripts[threadId]?.btwExchanges?.find((exchange) => exchange.id === exchangeId)
        ?.answer.length ?? 0,
    (threadId) => useOrionStore.getState().paneThreadIds.includes(threadId)
  ));
  const activityBuffer = useRef(new ActivityStreamBuffer());
  const activityTimer = useRef<number | null>(null);

  // Desktop notification when a thread finishes. Suppressed while the user is
  // already looking at that thread in any visible pane. Sound rides on the OS
  // notification via `silent`, so there is no separate audio path to keep in
  // sync.
  const notifyThreadFinished = useCallback((threadId: string, outcome: 'done' | 'error') => {
    const state = useOrionStore.getState();
    const settings = {
      ...defaultNotificationSettings,
      ...state.notificationSettings,
    };
    if (!settings.enabled) return;
    // Its "needs you" notification already says what to do next.
    if (outcome === 'done' && settings.needsYou && attentionThreadIdsRef.current.has(threadId)) return;
    if (
      document.hasFocus() &&
      isAgentsPanelVisible(state) &&
      state.paneThreadIds.includes(threadId)
    ) {
      return;
    }
    if (typeof Notification === 'undefined' || Notification.permission === 'denied') return;
    const thread = state.threads.find((t) => t.id === threadId);
    const notification = new Notification(outcome === 'error' ? 'Agent stopped with an error' : 'Agent finished', {
      body: thread?.title?.trim() || 'Agent thread',
      silent: !settings.sound,
      tag: `thread-finished-${threadId}`,
    });
    notification.onclick = () => {
      window.orion?.focusWindow?.().catch(() => {});
      const store = useOrionStore.getState();
      store.setActiveTab('agents');
      store.selectThread(threadId);
    };
  }, []);

  // Embedded terminals do not emit agent-run events, so mirror their prompt
  // and process lifecycle into the persisted thread/board state explicitly.
  useEffect(() => {
    if (!window.orion?.onTerminalActivity || !window.orion?.onTerminalExit) return undefined;
    const offActivity = window.orion.onTerminalActivity((event) => {
      const thread = useOrionStore.getState().threads.find((t) => t.id === event.threadId);
      if (!thread || thread.modelId !== claudeCodeCliModelId) return;
      if (event.kind === 'turn-complete') {
        // Claude's Stop hook fired: the turn is done even though the TUI (and
        // its PTY) stay alive waiting for the next prompt.
        if (thread.status !== 'running') return;
        updateThread(event.threadId, {
          status: 'done',
          terminalActivityAt: new Date().toISOString(),
        });
        notifyThreadFinished(event.threadId, 'done');
        return;
      }
      if (event.kind === 'started') {
        // A freshly spawned/reattached TUI is idle at its prompt — record the
        // activity for recency ordering but leave the run status alone.
        if (thread.status !== 'running') {
          updateThread(event.threadId, {
            terminalActivityAt: new Date().toISOString(),
          });
        }
        return;
      }
      updateThread(event.threadId, {
        status: 'running',
        terminalActivityAt: new Date().toISOString(),
      });
    });
    const offExit = window.orion.onTerminalExit((event) => {
      const thread = useOrionStore.getState().threads.find((t) => t.id === event.threadId);
      if (!thread || thread.modelId !== claudeCodeCliModelId) return;
      const failed = event.exitCode != null && event.exitCode !== 0;
      updateThread(event.threadId, {
        status: failed ? 'error' : 'done',
        terminalActivityAt: new Date().toISOString(),
      });
      if (thread.status === 'running') {
        notifyThreadFinished(event.threadId, failed ? 'error' : 'done');
      }
    });
    return () => {
      offActivity?.();
      offExit?.();
    };
  }, [notifyThreadFinished, updateThread]);

  const flushActivityBuffers = useCallback(() => {
    if (activityTimer.current !== null) window.clearTimeout(activityTimer.current);
    activityTimer.current = null;
    const entries = activityBuffer.current.drainAll();
    for (const { threadId, messageId, activity } of entries) {
      addActivityToThreadMessage(threadId, messageId, activity);
    }
  }, [addActivityToThreadMessage]);

  const flushChunkBuffers = useCallback(() => {
    chunkBuffers.flushAll();
    btwChunkBuffers.flushAll();
    flushActivityBuffers();
  }, [btwChunkBuffers, chunkBuffers, flushActivityBuffers]);

  useEffect(() => flushIntoStoreBeforeUnload(flushChunkBuffers), [flushChunkBuffers]);

  const enqueueTextChunk = useCallback((threadId: string, messageId: string, text: string) => {
    for (const entry of activityBuffer.current.drainMessage(threadId, messageId)) {
      addActivityToThreadMessage(threadId, messageId, entry.activity);
    }
    chunkBuffers.push(threadId, messageId, text);
  }, [addActivityToThreadMessage, chunkBuffers]);

  const enqueueBufferedActivity = useCallback(
    (threadId: string, messageId: string, activity: ActivityInput) => {
      // Flush buffered text first so the activity anchors after the text
      // that streamed before it (contentOffset), not before it.
      chunkBuffers.flushMessage(threadId, messageId);
      const hasExistingKey = Boolean(
        activity.key &&
          loadedMessages(threadId)
            ?.find((message) => message.id === messageId)
            ?.activities?.some((existing) => existing.key === activity.key)
      );
      const immediate = activityBuffer.current.push(threadId, messageId, activity, hasExistingKey);
      if (immediate) {
        for (const entry of immediate) {
          addActivityToThreadMessage(entry.threadId, entry.messageId, entry.activity);
        }
        return;
      }
      if (activityTimer.current === null) {
        activityTimer.current = window.setTimeout(flushActivityBuffers, 60);
      }
    },
    [addActivityToThreadMessage, chunkBuffers, flushActivityBuffers]
  );

  // Threads running on another machine: that machine's agent makes the
  // suggestion and forwards it with the run's other events (to controllers
  // following the thread). Its runs are tracked under the mirror's id, so a
  // suggestion from a run the host has since superseded is dropped too.
  useEffect(() => {
    if (!window.orion?.onRemoteEvent) return undefined;
    return window.orion.onRemoteEvent((event) => {
      if (event.kind !== 'turnEvent' || !event.payload) return;
      const { type, threadId: hostThreadId, runId } = event.payload;
      if (!hostThreadId || !runId || (type !== 'started' && type !== 'prompt-suggestion')) return;
      const mirrorIds = useOrionStore
        .getState()
        .threads.filter((thread) => thread.remote?.machineId === event.machineId && thread.remote.threadId === hostThreadId)
        .map((thread) => thread.id);
      if (mirrorIds.length === 0) return;
      if (type === 'started') {
        for (const id of mirrorIds) latestStartedRunByThread.current.set(id, runId);
        setPromptSuggestions((current) => {
          if (!mirrorIds.some((id) => id in current)) return current;
          const next = { ...current };
          for (const id of mirrorIds) delete next[id];
          return next;
        });
        return;
      }
      const suggestion = event.payload.suggestion?.trim();
      const modelId = event.payload.suggestionModelId;
      if (!suggestion) return;
      // Following since before the run started: it must be the latest one.
      // (Following only since after it started: the host already drops a
      // suggestion that lands while a newer turn runs.)
      const accepted = mirrorIds.filter((id) => {
        const latest = latestStartedRunByThread.current.get(id);
        return latest === undefined || latest === runId;
      });
      if (accepted.length === 0) return;
      setPromptSuggestions((current) => {
        const next = { ...current };
        for (const id of accepted) next[id] = { text: suggestion, modelId };
        return next;
      });
    });
  }, []);

  useEffect(() => {
    if (!window.orion?.onAgentTurnEvent) return undefined;
    type AgentTurnEvent = Parameters<Parameters<NonNullable<typeof window.orion.onAgentTurnEvent>>[0]>[0];
    const handleEvent = (event: AgentTurnEvent) => {
      if (event.type === 'prompt-suggestion') {
        const suggestion = event.suggestion?.trim();
        if (
          event.threadId &&
          suggestion &&
          latestStartedRunByThread.current.get(event.threadId) === event.runId
        ) {
          setPromptSuggestions((current) => ({
            ...current,
            [event.threadId]: { text: suggestion, modelId: event.suggestionModelId },
          }));
        }
        return;
      }
      // Any new turn on the thread makes its suggestion stale.
      if (event.type === 'started' && event.threadId && !btwRuns.current.has(event.runId)) {
        latestStartedRunByThread.current.set(event.threadId, event.runId);
        setPromptSuggestions((current) => {
          if (!(event.threadId in current)) return current;
          const { [event.threadId]: _stale, ...rest } = current;
          return rest;
        });
      }
      // `/btw` aside runs stream into their exchange, not the transcript.
      // Only the exchange receives the completed fork id.
      const btwRun = btwRuns.current.get(event.runId);
      if (btwRun) {
        if (event.type === 'chunk' && event.chunk) {
          btwChunkBuffers.push(btwRun.threadId, btwRun.exchangeId, event.chunk);
        }
        if (event.type === 'done') {
          btwChunkBuffers.flushMessage(btwRun.threadId, btwRun.exchangeId);
          updateBtwExchange(btwRun.threadId, btwRun.exchangeId, {
            fork: event.sessionId
              ? { sessionId: event.sessionId, providerId: btwRun.providerId, modelId: btwRun.modelId }
              : undefined,
            status: 'done',
            completedAt: new Date().toISOString(),
          });
          btwRuns.current.delete(event.runId);
        }
        if (event.type === 'error') {
          btwChunkBuffers.flushMessage(btwRun.threadId, btwRun.exchangeId);
          // Same logged-out detection as transcript turns: the aside's answer
          // tail carries the CLI's stderr text.
          const asideAnswerTail =
            useOrionStore
              .getState()
              .transcripts[btwRun.threadId]?.btwExchanges?.find((exchange) => exchange.id === btwRun.exchangeId)
              ?.answer.slice(-1200) ?? '';
          const asideLoggedOut = isProviderAuthErrorText(event.error) || isProviderAuthErrorText(asideAnswerTail);
          updateBtwExchange(btwRun.threadId, btwRun.exchangeId, {
            status: 'error',
            completedAt: new Date().toISOString(),
            error: event.error,
            authProviderId: asideLoggedOut ? event.providerId : undefined,
          });
          btwRuns.current.delete(event.runId);
        }
        return;
      }

      // Goal state belongs to the thread, not to the transcript message. Stop
      // deliberately untracks a run before IPC so late text/result events
      // cannot rewrite the stopped message; the persisted paused-goal update
      // must still land after that untracking.
      if (event.type === 'goal') {
        updateThread(event.threadId, { goal: event.goal ?? null });
        return;
      }

      // A Claude session's background work settled with no re-invocation
      // coming (task killed/failed, notification suppressed, or the session
      // itself was disposed). Resolve any monitor card even when its turn was
      // already done; only the awaited-agent path needs a thread transition.
      if (event.type === 'background-settled') {
        const retainedRunId = activeRunsByThreadRef.current[event.threadId];
        // A mapping without a tracked output message is the retained
        // background-session handle. A mapping with one is a genuine live
        // foreground turn, which this stale settle event must not finish.
        if (retainedRunId && runOutputMessages.current.has(retainedRunId)) return;
        // runOutputMessages updates synchronously when a run starts, so it
        // also covers the render tick before activeRunsByThreadRef syncs.
        for (const run of runOutputMessages.current.values()) {
          if (run.threadId === event.threadId) return;
        }
        if (retainedRunId) clearActiveRun(retainedRunId);
        const thread = useOrionStore.getState().threads.find((t) => t.id === event.threadId);
        if (!thread) return;
        const threadMessages = loadedMessages(thread.id) ?? [];
        for (const message of threadMessages) {
          const intervention = message.claudeBackgroundIntervention;
          if (
            message.kind !== 'claude-background-intervention' ||
            !intervention ||
            (intervention.status !== 'pending' && intervention.status !== 'stopping')
          ) {
            continue;
          }
          updateThreadMessage(thread.id, message.id, {
            claudeBackgroundIntervention: {
              ...intervention,
              status: intervention.status === 'stopping' ? 'stopped' : 'settled',
              error: undefined,
            },
          });
        }
        if (thread.status !== 'running') return;
        const lastRun = [...threadMessages].reverse().find((m) => m.kind === 'agent-run');
        updateThread(event.threadId, { status: 'done' });
        notifyThreadFinished(event.threadId, 'done');
        if (lastRun && lastRun.status === 'done') {
          updateThreadMessage(event.threadId, lastRun.id, {
            statusText: 'Finished.',
          });
        }
        return;
      }

      // Provider-native subagents (claude Agent tool, codex collaboration
      // spawns, cursor Task tool, grok spawn_subagent): main tails each
      // subagent's on-disk transcript and streams it here. Every subagent
      // becomes a hidden child thread of the run's thread, so the agents
      // switcher can flip between main and subagents uniformly.
      if (
        (event.type === 'subagent' && event.subagent) ||
        ((event.type === 'subagent-chunk' || event.type === 'subagent-activity') && event.subagentId)
      ) {
        const info = event.type === 'subagent' ? event.subagent : undefined;
        const subagentId = info?.id ?? event.subagentId;
        if (!subagentId) return;
        const state = useOrionStore.getState();
        const runThread = findThread(state.threads, event.threadId);
        if (!runThread) return;
        const providerId = (info?.providerId ?? event.providerId ?? runThread.modelId.split(':')[0]) as ProviderId;
        const reportedNativeModelId = qualifyProviderModelId(providerId, info?.model);
        const key = `${event.threadId}:${providerId}:${subagentId}`;
        let target = nativeSubagentTargets.current.get(key) ?? null;
        // Streamed output for a subagent that has no thread (and no info to
        // make one) is dropped as before; don't search for it on every chunk.
        if (!target && !info && unboundNativeSubagents.current.has(key)) return;
        // The rest is for a subagent seen for the first time (or rebound after
        // a reload), not for every streamed chunk: whole-thread scans happen
        // only on that rare path.
        let familyThreadIds: Set<string> | null = null;
        const findFamilySubagent = (providerSubagentId: string) => {
          familyThreadIds ??= descendantThreadIds(state.threads, runThread.id);
          const family = familyThreadIds;
          return state.threads.find(
            (thread) =>
              family.has(thread.id) &&
              thread.subagent?.providerId === providerId &&
              thread.subagent.id === providerSubagentId
          );
        };
        const nativeModelIdFor = () => {
          if (reportedNativeModelId) return reportedNativeModelId;
          const trackedRun = runOutputMessages.current.get(event.runId);
          return dispatchedModelIdForProvider(
            runThread,
            providerId,
            trackedRun?.threadId === runThread.id ? trackedRun.messageId : undefined
          );
        };

        // Rebind after an app reload: the child thread persists, the ref map
        // doesn't. Search the run's descendants for nested agents, but keep
        // provider-local ids inside this run's thread family.
        if (!target) {
          const existing = findFamilySubagent(subagentId);
          // The shell knows the child's last run without loading it; its
          // events load it (store actions wait for the transcript).
          const lastRun = existing?.summary.lastAgentRun;
          if (existing && lastRun) {
            target = { threadId: existing.id, messageId: lastRun.id };
            nativeSubagentTargets.current.set(key, target);
          }
        }

        if (!target && info) {
          // A subagent can spawn its own subagents (codex collaboration
          // spawns). Hang it off the spawning subagent's thread when main
          // reports one, so the switcher shows the real tree instead of
          // flattening every descendant onto the run's thread.
          const parent = (info.parentSubagentId && findFamilySubagent(info.parentSubagentId)) || runThread;
          const nativeModelId = nativeModelIdFor();
          const childThreadId = state.createThread(parent.projectId, info.title || info.kind || 'Subagent', {
            parentThreadId: parent.id,
            modelId: nativeModelId ?? parent.modelId,
            hiddenFromRecent: true,
            accessMode: parent.accessMode,
            select: false,
            subagent: {
              id: subagentId,
              providerId,
              kind: info.kind,
              model: info.model,
              prompt: info.prompt,
            },
          });
          if (info.prompt) {
            addMessageToThread(childThreadId, {
              role: 'user',
              content: info.prompt,
            });
          }
          const messageId = addMessageToThread(childThreadId, {
            role: 'agent',
            content: '',
            kind: 'agent-run',
            status: 'running',
            statusText: 'Subagent working…',
            startedAt: new Date(info.startedAt ?? Date.now()).toISOString(),
            activities: [],
            ...(nativeModelId ? { modelId: nativeModelId } : {}),
          });
          updateThread(childThreadId, { status: 'running' });
          target = { threadId: childThreadId, messageId };
          nativeSubagentTargets.current.set(key, target);
        }
        if (!target) {
          unboundNativeSubagents.current.add(key);
          return;
        }
        unboundNativeSubagents.current.delete(key);

        if (event.type === 'subagent-chunk' && event.chunk) {
          enqueueTextChunk(target.threadId, target.messageId, event.chunk);
        } else if (event.type === 'subagent-activity' && event.activity) {
          enqueueBufferedActivity(target.threadId, target.messageId, event.activity);
        } else if (info) {
          const fresh = useOrionStore.getState();
          const childThread = fresh.threads.find((t) => t.id === target.threadId);
          if (childThread) {
            const threadPatch: Partial<Thread> = {};
            if (
              childThread.subagent &&
              (info.model || info.reasoningEffort || info.prompt || info.summary)
            ) {
              threadPatch.subagent = {
                ...childThread.subagent,
                ...(info.model ? { model: info.model } : {}),
                ...(info.reasoningEffort ? { reasoningEffort: info.reasoningEffort } : {}),
                ...(info.prompt ? { prompt: info.prompt } : {}),
                ...(info.summary ? { summary: info.summary } : {}),
              };
            }
            const settingsModelId = reportedNativeModelId ?? childThread.modelId;
            const reportedModel = agentModelsRef.current.find(
              (model) => model.id === settingsModelId && model.providerId === providerId
            );
            Object.assign(
              threadPatch,
              reportedSubagentSettingsPatch(
                childThread,
                reportedModel,
                reportedNativeModelId,
                info.reasoningEffort
              ) as Partial<Thread>
            );
            if (threadPatch.modelId) {
              updateThreadMessage(target.threadId, target.messageId, {
                modelId: threadPatch.modelId,
              });
            }
            if (Object.keys(threadPatch).length > 0) {
              updateThread(target.threadId, threadPatch);
            }
          }
          // A late-arriving prompt (codex delivers it inside the rollout)
          // fills in the transcript's opening user bubble.
          if (childThread && info.prompt && !childThread.summary.hasUserMessage) {
            const prompt = info.prompt;
            useOrionStore.getState().updateThreadTranscript(target.threadId, (transcript) =>
              transcript.messages.some((m) => m.role === 'user')
                ? transcript
                : {
                    ...transcript,
                    messages: [
                      {
                        id: crypto.randomUUID(),
                        role: 'user',
                        content: prompt,
                        ts: transcript.messages[0]?.ts ?? new Date().toISOString(),
                      },
                      ...transcript.messages,
                    ],
                  }
            );
          }
          if (info.status && info.status !== 'running') {
            flushChunkBuffers();
            preserveRunImages(target.threadId, target.messageId);
            const failed = info.status === 'error';
            const stopped = info.status === 'stopped';
            updateThreadMessage(target.threadId, target.messageId, {
              status: stopped ? 'stopped' : failed ? 'error' : 'done',
              completedAt: new Date(info.completedAt ?? Date.now()).toISOString(),
              statusText: stopped ? 'Stopped by user.' : failed ? 'The subagent stopped with an error.' : 'Finished.',
              ...(info.stats?.totalTokens ? { stats: { totalTokens: info.stats.totalTokens } } : {}),
            });
            updateThread(target.threadId, {
              status: stopped ? 'idle' : failed ? 'error' : 'done',
            });
          }
        }
        return;
      }

      const tracked = runOutputMessages.current.get(event.runId);
      if (!tracked) {
        // A persistent claude session can start a turn on its own when a
        // background subagent finishes (task notification re-invokes the
        // model). Grow the transcript with a fresh agent message for it.
        if (event.type === 'started' && event.background) {
          const thread = useOrionStore.getState().threads.find((t) => t.id === event.threadId);
          if (!thread) return;
          for (const message of loadedMessages(thread.id) ?? []) {
            const intervention = message.claudeBackgroundIntervention;
            if (
              message.kind === 'claude-background-intervention' &&
              intervention?.status === 'pending'
            ) {
              updateThreadMessage(thread.id, message.id, {
                claudeBackgroundIntervention: {
                  ...intervention,
                  status: 'settled',
                  error: undefined,
                },
              });
            }
          }
          const backgroundModelId =
            dispatchedModelIdForProvider(thread, 'claude') ??
            agentModelsRef.current.find(
              (model) =>
                model.providerId === 'claude' &&
                Boolean(event.command?.includes(`--model ${model.slug}`))
            )?.id;
          const messageId = addMessageToThread(event.threadId, {
            role: 'agent',
            content: '',
            kind: 'agent-run',
            status: 'running',
            statusText: 'Continuing background work.',
            continuation: true,
            command: event.command,
            startedAt: new Date().toISOString(),
            activities: [],
            ...(backgroundModelId ? { modelId: backgroundModelId } : {}),
          });
          runOutputMessages.current.set(event.runId, {
            threadId: event.threadId,
            messageId,
            modelId: backgroundModelId,
          });
          const previousRunId = activeRunsByThreadRef.current[event.threadId];
          const previousMeta = previousRunId ? activeRunMetaRef.current.get(previousRunId) : undefined;
          const dispatchModelId = previousMeta?.dispatchModelId ?? thread.modelId;
          activeRunMetaRef.current.set(event.runId, {
            threadId: event.threadId,
            modelId: backgroundModelId ?? previousMeta?.modelId,
            dispatchModelId,
            steerSupported:
              previousMeta?.steerSupported ??
              providerFollowUpSupport.claude?.steer === true,
          });
          setActiveRunsByThread((current) => ({
            ...current,
            [event.threadId]: event.runId,
          }));
          updateThread(event.threadId, { status: 'running' });
        }
        return;
      }

      if (event.type === 'turn-stats') {
        if (tracked.threadId === event.threadId && event.stats) {
          updateThreadMessage(tracked.threadId, tracked.messageId, { stats: event.stats });
        }
        return;
      }

      if (event.type === 'codexStats' || event.type === 'codexPlan') {
        if (tracked.threadId === event.threadId && tracked.modelId?.startsWith('codex:')) {
          if (event.type === 'codexPlan') {
            const revision = event.planRevision;
            if (revision) flushChunkBuffers();
            const content = revision && loadedMessages(tracked.threadId)?.find(m => m.id === tracked.messageId)?.content;
            updateThreadMessage(tracked.threadId, tracked.messageId, {
              codexPlan: true,
              codexPlanMarkdown: event.planMarkdown,
              ...(revision && content?.endsWith(revision.streamed)
                ? { content: content.slice(0, -revision.streamed.length) + revision.text } : {}),
            });
          } else if (event.stats) updateThreadMessage(tracked.threadId, tracked.messageId, { stats: event.stats });
        }
        return;
      }

      if (event.type === 'started') {
        updateThreadMessage(tracked.threadId, tracked.messageId, {
          kind: 'agent-run',
          status: 'running',
          statusText: "I'm working on this now.",
          command: event.command,
          startedAt: new Date().toISOString(),
        });
      }

      if (event.type === 'activity' && event.activity) {
        enqueueBufferedActivity(tracked.threadId, tracked.messageId, event.activity);
        const { key } = event.activity;
        const merged = key
          ? loadedMessages(tracked.threadId)
              ?.find((message) => message.id === tracked.messageId)
              ?.activities?.find((activity) => activity.key === key)
          : undefined;
        const isWorkspaceCmd = activityRanWorkspaceCommand(merged ?? event.activity);
        if (isWorkspaceCmd) {
          if (event.activity.status === 'done' || event.activity.exitCode !== undefined) {
            void syncAgentWorkspace(tracked.threadId, tracked.messageId, false).finally(
              () => void preserveRunImages(tracked.threadId, tracked.messageId)
            );
          } else {
            // Snapshot any screenshots already written before a mid-turn `ws rm` / `land` deletes the workspace.
            flushChunkBuffers();
            void preserveRunImages(tracked.threadId, tracked.messageId);
          }
        }
      }

      if (event.type === 'session' && event.sessionId && event.providerId) {
        setThreadAgentSession(tracked.threadId, event.providerId as ProviderId, event.sessionId);
      }
      if (event.type === 'session-title' && event.title) {
        const pendingTitle = pendingNativeTitles.current.get(tracked.threadId);
        const currentTitle = useOrionStore
          .getState()
          .threads.find((candidate) => candidate.id === tracked.threadId)?.title;
        const decision = decideNativeSessionTitle(
          currentTitle,
          pendingTitle?.expectedTitle,
          event.title
        );
        if (decision.consumePending) {
          pendingNativeTitles.current.delete(tracked.threadId);
        }
        if (decision.action === 'apply') {
          updateThread(tracked.threadId, { title: decision.title });
        }
      }
      // The provider's native session can't continue (Antigravity's saved
      // thinking no longer validates): the next turn starts a fresh one and
      // carries this thread's conversation, as after an edit.
      if (event.type === 'session-broken' && event.providerId) {
        const brokenThread = useOrionStore.getState().threads.find((candidate) => candidate.id === tracked.threadId);
        if (brokenThread) {
          updateThread(tracked.threadId, {
            agentSessionIds: { ...brokenThread.agentSessionIds, [event.providerId]: undefined },
            pendingResumeContext:
              buildEditedThreadContext(loadedMessages(tracked.threadId) ?? [], 'session-broken') || undefined,
          });
        }
      }

      if (event.type === 'chunk' && event.chunk) {
        traceFirstText(event.runId);
        enqueueTextChunk(tracked.threadId, tracked.messageId, event.chunk);
      }

      if (event.type === 'done' || event.type === 'error') {
        flushChunkBuffers();
        preserveRunImages(tracked.threadId, tracked.messageId);
      }

      if (event.type === 'done') {
        // Agents/workflows can re-invoke Claude and keep the thread working.
        // Shell-only work follows Claude Code's monitor semantics: the turn is
        // finished, but the process remains visible and explicitly stoppable.
        const waitingOn = event.pendingBackgroundTasks ?? [];
        const waiting = waitingOn.length > 0;
        const discardableShellTasks = event.pendingBackgroundShellTasks ?? [];
        updateThreadMessage(tracked.threadId, tracked.messageId, {
          status: 'done',
          completedAt: new Date().toISOString(),
          statusText: waiting
            ? waitingOnBackgroundStatusText(waitingOn)
            : (waitingOnUserStatusText(tracked.threadId) ?? 'Finished.'),
          changedFiles: event.changedFiles ?? [],
          ...(event.stats ? { stats: event.stats } : {}),
          ...(event.codexCheckpoint ? { codexCheckpoint: event.codexCheckpoint } : {}),
        });
        void syncAgentWorkspace(tracked.threadId, tracked.messageId, true).finally(
          () => void preserveRunImages(tracked.threadId, tracked.messageId)
        );
        if (discardableShellTasks.length > 0) {
          const content = `Left running in the background: ${discardableShellTasks.join('; ')}`;
          const existingMonitor = [...(loadedMessages(tracked.threadId) ?? [])]
            .reverse()
            .find(
              (message) =>
                message.kind === 'claude-background-intervention' &&
                message.claudeBackgroundIntervention?.status === 'pending'
            );
          if (existingMonitor?.claudeBackgroundIntervention) {
            updateThreadMessage(tracked.threadId, existingMonitor.id, {
              content,
              claudeBackgroundIntervention: {
                ...existingMonitor.claudeBackgroundIntervention,
                runId: event.runId,
                tasks: discardableShellTasks,
                status: 'pending',
                error: undefined,
              },
            });
          } else {
            addMessageToThread(tracked.threadId, {
              role: 'system',
              kind: 'claude-background-intervention',
              content,
              claudeBackgroundIntervention: {
                runId: event.runId,
                tasks: discardableShellTasks,
                status: 'pending',
              },
            });
          }
        }
        if (waiting) {
          updateThread(tracked.threadId, { status: 'running' });
          // The thread stays 'running', so the count-based tree refresh
          // can't see this turn's completion — tick it explicitly so the
          // files the foreground turn wrote surface in the Code tree.
          setTreeTurnRefreshTick((t) => t + 1);
        } else {
          updateThread(tracked.threadId, { status: 'done' });
          notifyThreadFinished(tracked.threadId, 'done');
          // A successful end means the in-flight checklist task is finished
          // even if the agent never sent the closing update — stop the spinner
          // and let the widget read n/n instead of "ended mid-task".
          useOrionStore
            .getState()
            .completeInProgressPlanEntries(tracked.threadId, tracked.messageId);
        }
        runOutputMessages.current.delete(event.runId);
        const pendingTitle = pendingNativeTitles.current.get(tracked.threadId);
        if (pendingTitle) {
          pendingNativeTitles.current.delete(tracked.threadId);
          const currentTitle = useOrionStore
            .getState()
            .threads.find((candidate) => candidate.id === tracked.threadId)?.title;
          if (pendingTitle.deferFallback && currentTitle === pendingTitle.expectedTitle) {
            void tryGenerateBetterTitle(
              tracked.threadId,
              pendingTitle.titleSeed,
              resolveUtilityTurn(),
              pendingTitle.workingDir,
              updateThread,
              pendingTitle.expectedTitle,
              (id) => useOrionStore.getState().threads.find((candidate) => candidate.id === id)?.title
            );
          }
        }
        // Awaited agents keep the run mapping so Stop/queue UI remains active.
        // Shell monitors use the intervention card's run id directly and do
        // not make the completed turn look active.
        if (!waiting) clearActiveRun(event.runId);
      }

      if (event.type === 'error') {
        if (event.error) {
          appendToThreadMessage(tracked.threadId, tracked.messageId, `\n\n${event.error}`);
        }
        // A logged-out provider CLI surfaces as a turn error. Recognize it —
        // in the terminal error text or in the tail of the streamed output,
        // where stderr lands — and mark the message so the transcript offers
        // an Authenticate button instead of a dead-end error.
        const errorThread = useOrionStore.getState().threads.find((thread) => thread.id === tracked.threadId);
        const contentTail =
          loadedMessages(tracked.threadId)?.find((message) => message.id === tracked.messageId)?.content.slice(-1200) ?? '';
        const looksLoggedOut = isProviderAuthErrorText(event.error) || isProviderAuthErrorText(contentTail);
        const activeRunModelId = resolveActiveRunModelId({
          trackedRunModelId: activeRunMetaRef.current.get(event.runId)?.modelId ?? tracked.modelId,
          threadModelId: errorThread?.modelId,
        });
        const authProviderId = looksLoggedOut ? (event.providerId ?? activeRunModelId?.split(':')[0]) : undefined;
        const safeActionUrl = (() => {
          if (typeof event.actionUrl !== 'string' || !event.actionUrl.trim()) return undefined;
          try {
            const parsed = new URL(event.actionUrl.trim());
            if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
            return parsed.href;
          } catch {
            return undefined;
          }
        })();
        updateThreadMessage(tracked.threadId, tracked.messageId, {
          status: 'error',
          completedAt: new Date().toISOString(),
          statusText: authProviderId ? 'The agent is logged out.' : 'The agent stopped with an error.',
          error: event.error,
          errorCode: typeof event.errorCode === 'string' && event.errorCode ? event.errorCode : undefined,
          retryable: !authProviderId && event.retryable ? true : undefined,
          resumeWith: !authProviderId && event.retryable ? (event.resumeWith ?? 'continue') : undefined,
          suggestModelSwitch: !authProviderId && event.suggestModelSwitch ? true : undefined,
          actionUrl: !authProviderId ? safeActionUrl : undefined,
          actionLabel:
            !authProviderId && safeActionUrl && typeof event.actionLabel === 'string' && event.actionLabel.trim()
              ? event.actionLabel.trim()
              : undefined,
          authProviderId,
          changedFiles: event.changedFiles ?? [],
        });
        updateThread(tracked.threadId, { status: 'error' });
        notifyThreadFinished(tracked.threadId, 'error');
        pendingNativeTitles.current.delete(tracked.threadId);
        runOutputMessages.current.delete(event.runId);
        clearActiveRun(event.runId);
      }
    };

    // The handler reads the transcript of the event's thread. When that
    // thread's transcript isn't loaded (a background session's turn on a
    // thread nobody has open), its events wait, in order, until it is: none
    // is dropped or handled against a missing transcript.
    const waitingForTranscript = new Map<string, AgentTurnEvent[]>();
    const unsubscribe = window.orion.onAgentTurnEvent((event) => {
      const threadId = event.threadId;
      const waiting = threadId ? waitingForTranscript.get(threadId) : undefined;
      if (waiting) {
        waiting.push(event);
        return;
      }
      const state = useOrionStore.getState();
      if (threadId && !state.transcripts[threadId] && findThread(state.threads, threadId)) {
        waitingForTranscript.set(threadId, [event]);
        void ensureThreadTranscript(threadId)
          .catch((error) => console.warn('Could not load the transcript of a thread with agent events', error))
          .finally(() => {
            const events = waitingForTranscript.get(threadId) ?? [];
            waitingForTranscript.delete(threadId);
            for (const queued of events) handleEvent(queued);
          });
        return;
      }
      handleEvent(event);
    });

    return () => {
      unsubscribe?.();
      flushChunkBuffers();
    };
  }, [
    addActivityToThreadMessage,
    addMessageToThread,
    appendToThreadMessage,
    appendToBtwExchange,
    clearActiveRun,
    enqueueBufferedActivity,
    enqueueTextChunk,
    flushChunkBuffers,
    notifyThreadFinished,
    resolveUtilityTurn,
    setThreadAgentSession,
    updateBtwExchange,
    updateThread,
    updateThreadMessage,
  ]);

  // Runs and /btw asides the previous session left going are cleaned up
  // when their transcript loads (store.ts restoreTranscriptFromPreviousRun).

  // Add a project. Keep this stable because it crosses the memoized transcript
  // boundary and App also renders on every composer edit.
  // Add a project: the folder the user typed in the project picker (`path`,
  // created if missing), or one chosen in the system folder dialog. Keep this
  // stable because it crosses the memoized transcript boundary and App also
  // renders on every composer edit.
  const handleAddProject = useCallback(
    async (options?: { path?: string; createInitialThread?: boolean }) => {
      if (!window.orion || repositoryOperationBusy) return;
      let dir: string | null;
      if (options?.path) {
        const resolved = await window.orion.resolveProjectDirectory?.(options.path, { create: true });
        if (!resolved) return;
        if (!resolved.ok) {
          toast.error('Couldn’t add that folder', { description: resolved.error });
          return;
        }
        if (resolved.created) toast.success(`Created ${resolved.path}`);
        dir = resolved.path;
      } else {
        dir = await window.orion.openDirectory();
      }
      if (!dir) return;
      const folder = dir;

      // Adding a folder that is already a project just switches to it.
      const existing = useOrionStore
        .getState()
        .projects.find((project) => normalizeRepositoryPath(project.path) === normalizeRepositoryPath(folder));
      let projectId: string;
      if (existing) {
        projectId = existing.id;
        selectProject(projectId);
      } else {
        const name = await window.orion.basename(dir);
        projectId = addProject({ name, path: dir });
      }

      // Also set workspace to this project
      setWorkspacePath(dir);

      // Adding a project means the user wants to work in it now — drop them
      // straight into a fresh thread for it unless a caller needs to attach its
      // own thread metadata first.
      if (options?.createInitialThread !== false) createThread(projectId);
      setActiveTab('agents');
      return projectId;
    },
    [addProject, createThread, repositoryOperationBusy, selectProject, setActiveTab, setWorkspacePath]
  );

  // Settings → Skills hands a skill to the Code tab: its folder becomes the
  // explorer root (references/, scripts/ and all) with SKILL.md already open.
  // Deliberately not routed through handleSetActiveTab, which would snap the
  // workspace back to the active thread's working directory.
  const handleOpenSkillInEditor = useCallback(
    async (skill: { path: string; skillFile?: string | null; name: string; readOnly?: boolean; readOnlyReason?: string }) => {
      if (!window.orion) return;
      if (activeWorkspaceUnavailable) {
        toast.error('Wait for the thread’s Durango workspace to become available');
        return;
      }
      if (skill?.readOnly || skill?.skillFile === null) {
        toast.error(`Cannot open ${skill?.name ?? 'this skill'}`, {
          description: skill?.readOnlyReason || 'This skill points outside the project directory and is read-only.',
        });
        return;
      }
      if (!skill?.path) {
        toast.error(`Could not locate ${skill?.name ?? 'that skill'} on disk`);
        return;
      }
      // A main process that predates the skillFile field (main is not
      // hot-reloaded) sends `undefined` — derive the file only when undefined,
      // never when main explicitly returned `null` for a read-only skill.
      const separator = skill.path.includes('\\') && !skill.path.includes('/') ? '\\' : '/';
      const skillFile = skill.skillFile !== undefined ? skill.skillFile : `${skill.path}${separator}SKILL.md`;
      const result = await window.orion.readFileResult(skillFile)
        .catch(() => ({ ok: false as const, error: 'Could not read file' }));
      if (!result.ok) {
        toast.error('Could not open ' + skill.name + '/SKILL.md', { description: result.error });
        return;
      }
      const decision = await guardDirtyFilesClose({
        files: useOrionStore.getState().openFiles,
        actionLabel: 'opening ' + skill.name,
        saveFile: saveEditorFile,
      });
      if (decision !== 'proceed') return;
      setWorkspacePath(skill.path);
      closeAllFiles();
      useOrionStore.getState().openFile(skillFile, result.content, { preview: result.preview });
      setSettingsOpen(false);
      setActiveTab('code');
    },
    [activeWorkspaceUnavailable, closeAllFiles, setActiveTab, setSettingsOpen, setWorkspacePath]
  );

  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  const guardCodeWorkspaceSwitch = useCallback(
    async (actionLabel: string): Promise<boolean> => {
      const currentFiles = useOrionStore.getState().openFiles;
      const decision = await guardDirtyFilesClose({
        files: currentFiles,
        actionLabel,
        saveFile: saveEditorFile,
      });
      return decision === 'proceed';
    },
    []
  );

  useBuildOpenLinks({
    ready: storeHydrated && !storageStartupBlocked && !accountLoading && !showOnboardingModal && !repositoryOperationBusy,
    userId: accountState.authenticated ? accountState.user?.id ?? null : null,
    signIn: handleStartAccountAuth,
    guard: guardCodeWorkspaceSwitch,
  });

  const handleSetActiveTab = useCallback(
    async (tab: 'agents' | 'code') => {
      // Open the directory the agents are actually editing: the thread's
      // Durango workspace when it has one, else the project.
      const codeRoot = activeWorkingDir;
      if (tab === 'code' && activeWorkspaceUnavailable) {
        toast.error('Wait for the thread’s Durango workspace to become available');
        return;
      }
      if (tab === 'code' && codeRoot && workspacePath !== codeRoot) {
        const ok = await guardCodeWorkspaceSwitch('switching workspaces');
        if (!ok) return;
        setWorkspacePath(codeRoot);
        closeAllFiles();
      }

      setActiveTab(tab);
    },
    [activeWorkingDir, activeWorkspaceUnavailable, closeAllFiles, guardCodeWorkspaceSwitch, setActiveTab, setWorkspacePath, workspacePath]
  );

  const handleOpenWorkspaceInCode = useCallback(
    async (ws: ThreadDurangoWorkspace) => {
      if (!ws?.path) return;
      if (workspacePath !== ws.path) {
        const ok = await guardCodeWorkspaceSwitch(`opening ${ws.name}`);
        if (!ok) return;
        setWorkspacePath(ws.path);
        closeAllFiles();
      }
      setSettingsOpen(false);
      setActiveTab('code');
    },
    [closeAllFiles, guardCodeWorkspaceSwitch, setActiveTab, setSettingsOpen, setWorkspacePath, workspacePath]
  );

  const handleOpenFileInCode = useCallback(
    async (rawFilePath: string, remote?: Thread['remote']) => {
      if (!window.orion || !rawFilePath.trim()) return;
      if (remote) {
        await openRemoteLinkedFileInCode({
          target: {
            machineId: remote.machineId,
            machineName: remote.machineName,
            ...(remote.threadId ? { threadId: remote.threadId } : {}),
            ...(remote.projectId ? { projectId: remote.projectId } : {}),
          },
          href: rawFilePath.trim(),
        });
        return;
      }
      if (activeWorkspaceUnavailable) {
        toast.error('Wait for the thread’s Durango workspace to become available');
        return;
      }
      const trimmed = rawFilePath.trim();
      const isAbsolute =
        trimmed.startsWith('/') ||
        /^[A-Za-z]:[\\/]/.test(trimmed) ||
        trimmed.startsWith('\\\\');
      const baseRoot = activeWorkingDir || workspacePath || '';
      const sep = baseRoot.includes('\\') && !baseRoot.includes('/') ? '\\' : '/';
      const resolvedPath = isAbsolute
        ? trimmed
        : baseRoot
          ? `${baseRoot.replace(/[\\/]+$/, '')}${sep}${trimmed.replace(/^[./\\]+/, '')}`
          : trimmed;

      let content = '';
      let preview: 'binary' | 'large' | undefined;
      if (!isPreviewFilePath(resolvedPath)) {
        const result = await window.orion.readFileResult(resolvedPath).catch(() => ({ ok: false as const, error: 'Could not read file' }));
        if (!result.ok) {
          toast.error(`Could not open ${trimmed}`, { description: result.error });
          return;
        }
        content = result.content;
        preview = result.preview;
      }

      if (baseRoot && workspacePath !== baseRoot) {
        const ok = await guardCodeWorkspaceSwitch('switching workspaces');
        if (!ok) return;
        setWorkspacePath(baseRoot);
        closeAllFiles();
      }
      useOrionStore.getState().openFile(resolvedPath, content, { preview });
      setSettingsOpen(false);
      setActiveTab('code');
    },
    [activeWorkingDir, activeWorkspaceUnavailable, closeAllFiles, guardCodeWorkspaceSwitch, setActiveTab, setSettingsOpen, setWorkspacePath, workspacePath]
  );

  const handleCopyThreadReference = useCallback(async (threadId: string) => {
    const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
    if (!thread) return;
    try {
      await navigator.clipboard.writeText(`@${threadMentionToken(thread)}`);
      toast.success('Copied thread ID');
    } catch {
      toast.error('Could not copy to clipboard');
    }
  }, []);

  const handleCopyThreadMarkdown = useCallback(async (thread: Thread) => {
    const transcript = await ensureThreadTranscript(thread.id);
    const project = findProjectById(
      { projects: useOrionStore.getState().projects, noProject: useOrionStore.getState().noProject },
      thread.projectId
    );
    const md = formatThreadAsMarkdown(
      { title: thread.title, modelId: thread.modelId, messages: transcript?.messages ?? [] },
      { projectName: project?.name ?? null }
    );
    try {
      await navigator.clipboard.writeText(md);
      toast.success('Copied thread as Markdown');
    } catch {
      toast.error('Could not copy to clipboard');
    }
  }, []);

  const handleExportThreadMarkdown = useCallback(async (thread: Thread) => {
    const transcript = await ensureThreadTranscript(thread.id);
    const project = findProjectById(
      { projects: useOrionStore.getState().projects, noProject: useOrionStore.getState().noProject },
      thread.projectId
    );
    const md = formatThreadAsMarkdown(
      { title: thread.title, modelId: thread.modelId, messages: transcript?.messages ?? [] },
      { projectName: project?.name ?? null }
    );
    try {
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = sanitizeExportFilename(thread.title);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success(`Exported ${sanitizeExportFilename(thread.title)}`);
    } catch {
      toast.error('Could not export transcript');
    }
  }, []);

  const handleNewAgent = () => {
    // The new agent starts where the most recent thread ran (skipping projects
    // whose directory is known to be missing on disk); the project picker in
    // the new thread changes it.
    const latestProject = findProjectById({ projects, noProject }, latestThreadProjectId);
    const usableLatest =
      latestProject && (isNoProjectId(latestProject.id) || !missingProjectPaths.has(latestProject.path))
        ? latestProject
        : null;
    const usableDefault =
      defaultNewThreadProject &&
      (isNoProjectId(defaultNewThreadProject.id) || !missingProjectPaths.has(defaultNewThreadProject.path))
        ? defaultNewThreadProject
        : (projects.find((project) => !missingProjectPaths.has(project.path)) ??
            noProject ??
            defaultNewThreadProject);
    const projectId = usableLatest?.id ?? usableDefault?.id;
    if (!projectId) {
      void handleAddProject();
      return;
    }
    openNewAgentIn(projectId);
  };

  // A fresh composer in a project. It reuses an untouched draft there
  // (nothing sent, nothing typed) rather than stacking empty threads at the
  // top of the flat list.
  const openNewAgentIn = (projectId: string) => {
    const draft = useOrionStore
      .getState()
      .threads.find(
        (thread) =>
          thread.projectId === projectId &&
          thread.summary.messageCount === 0 &&
          thread.status !== 'running' &&
          // Another machine's thread is never a draft here.
          !thread.remote?.threadId &&
          thread.modelId !== claudeCodeCliModelId &&
          !thread.parentThreadId &&
          !thread.subagent &&
          !thread.settledAt &&
          !thread.snoozedAt &&
          !hasComposerDraft(thread.id)
      );
    if (draft) {
      // Restamp it as new: Recent ranks an empty thread by createdAt, so a
      // draft left from hours ago would otherwise open below newer threads.
      const now = new Date();
      updateThread(draft.id, {
        createdAt: now.toISOString(),
        ...(isDefaultTitle(draft.title)
          ? { title: `Thread ${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` }
          : {}),
      });
      selectThread(draft.id);
      setActiveTab('agents');
      return;
    }

    handleCreateThread(projectId);
  };

  const handleChangeSelectedThreadProject = useCallback(
    (projectId: string) => {
      if (repositoryOperationBusy) return;
      const project = findProjectById(useOrionStore.getState(), projectId);
      if (!project) return;

      // Read the thread at call time instead of depending on the Thread
      // object: its identity churns with every shell-signature change, and a
      // churning callback would break ChatTranscript's memo boundary.
      const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === selectedThreadId);
      if (!thread) {
        selectProject(projectId);
        setProjectPickerOpen(false);
        return;
      }

      if (thread.durangoWorkspace || workspaceSetupThreadIdsRef.current.has(thread.id)) {
        toast.error('Threads in a Durango workspace stay bound to their project');
        setProjectPickerOpen(false);
        return;
      }
      if (!canChangeSelectedThreadProject) {
        toast.error('Project can only be changed before the agent runs in this thread');
        setProjectPickerOpen(false);
        return;
      }

      updateThread(thread.id, { projectId });
      selectProject(projectId);
      setProjectPickerOpen(false);
    },
    [canChangeSelectedThreadProject, repositoryOperationBusy, selectProject, selectedThreadId, updateThread]
  );

  // Create new thread for a project
  const handleCreateThread = (projectId: string) => {
    // Prevent spamming empty threads: if selected thread for this project is empty and nothing typed, do nothing.
    // CLI threads are exempt — their conversation lives in the terminal PTY, so
    // messages.length is always 0 even when the thread is heavily used.
    if (
      selectedThread &&
      selectedThread.projectId === projectId &&
      selectedThread.modelId !== claudeCodeCliModelId &&
      selectedThread.summary.messageCount === 0 &&
      !composerDraft.hasThreadDraft(selectedThread.id)
    ) {
      setActiveTab('agents');
      return selectedThread.id;
    }
    const id = createThread(projectId);
    setActiveTab('agents');
    return id;
  };

  // The thread new attachments go to: the selected one, or a new thread in
  // the selected project when none is open. Brings the composer forward.
  const resolveComposerTarget = useCallback(() => {
    let targetThreadId = selectedThreadId;
    if (!targetThreadId) {
      const projectId = selectedProject?.id ?? projects[0]?.id;
      if (!projectId) {
        toast.error('Add a project before attaching files');
        return null;
      }
      targetThreadId = handleCreateThread(projectId);
    }

    if (activeTab !== 'agents') {
      setActiveTab('agents');
    }
    selectThread(targetThreadId);
    return targetThreadId;
  }, [activeTab, handleCreateThread, projects, selectThread, selectedProject?.id, selectedThreadId, setActiveTab]);

  // Appends already-saved files to a thread's draft. The composer only holds
  // the draft of the thread it shows; a thread it is about to switch to (just
  // selected or created) gets them in its saved draft, which the swap effect
  // loads.
  const appendComposerAttachments = useCallback(
    (threadId: string, attachments: FileAttachment[]) => {
      if (attachments.length === 0) return;
      composerDraft.updateThreadDraft(threadId, (draft) => ({
        ...draft,
        attachments: [...draft.attachments, ...attachments],
      }));
    },
    [composerDraft]
  );

  const attachFilesToThread = useCallback(
    async (threadId: string, files: FileList | File[]) => {
      const selectedFiles = Array.from(files);
      if (selectedFiles.length === 0) return false;

      const savedAttachments = await saveFilesAsAttachments(selectedFiles);
      if (!savedAttachments) return true;
      appendComposerAttachments(threadId, savedAttachments);

      return true;
    },
    [appendComposerAttachments]
  );

  const attachFiles = useCallback(
    async (files: FileList | File[]) => {
      const selectedFiles = Array.from(files);
      if (selectedFiles.length === 0) return false;

      const targetThreadId = resolveComposerTarget();
      if (!targetThreadId) return true;

      return attachFilesToThread(targetThreadId, selectedFiles);
    },
    [attachFilesToThread, resolveComposerTarget]
  );

  // SnapShot captures (src/main/snapshot.js) wait in main until collected:
  // on mount, and whenever main announces one. They join the selected
  // thread's draft even while it runs. The listener mounts once and reaches
  // the current target through this ref.
  const takeSnapShotsRef = useRef<() => Promise<void>>(async () => {});
  takeSnapShotsRef.current = async () => {
    const attachments = (await window.orion?.snapShotTakePending?.()) ?? [];
    if (attachments.length === 0) return;
    const targetThreadId = resolveComposerTarget();
    if (!targetThreadId) return;
    setSettingsOpen(false);
    appendComposerAttachments(targetThreadId, attachments);
    const capture = attachments.find((attachment) => attachment.snapshot)?.snapshot;
    if (capture) toast.success(`SnapShot of ${capture.appName} attached`);
  };
  useEffect(() => {
    if (!window.orion?.snapShotTakePending) return undefined;
    let hydrationUnsubscribe = () => {};
    const take = () => void takeSnapShotsRef.current().catch(() => {});
    // Before hydration the selected thread is unknown; collect afterwards.
    if (useOrionStore.persist.hasHydrated()) take();
    else hydrationUnsubscribe = useOrionStore.persist.onFinishHydration(take);
    const unsubscribeAvailable = window.orion.onSnapShotAvailable?.(() => {
      if (useOrionStore.persist.hasHydrated()) take();
    });
    const unsubscribeError = window.orion.onSnapShotError?.((error) => {
      toast.error(error.message);
    });
    return () => {
      hydrationUnsubscribe();
      unsubscribeAvailable?.();
      unsubscribeError?.();
    };
  }, []);

  // Main arms the SnapShot trigger from its own copy of these settings at
  // launch; push the persisted ones after hydration and on every change.
  useEffect(() => {
    if (!window.orion?.snapShotConfigure) return undefined;
    const push = () => void window.orion?.snapShotConfigure?.(useOrionStore.getState().snapShotSettings);
    if (useOrionStore.persist.hasHydrated()) {
      push();
      return undefined;
    }
    return useOrionStore.persist.onFinishHydration(push);
  }, [snapShotSettings]);

  // Mirror Desktop Control settings to the main-process CUA runtime on
  // hydration and whenever the user changes them.
  useEffect(() => {
    if (!window.orion?.computerSetSettings) return undefined;
    const push = () => void window.orion?.computerSetSettings?.(useOrionStore.getState().desktopControlSettings);
    if (useOrionStore.persist.hasHydrated()) {
      push();
      return undefined;
    }
    return useOrionStore.persist.onFinishHydration(push);
  }, [desktopControlSettings]);

  const {
    draggingFiles,
    rootFileDropTarget,
    rootFileDropLabel,
    handleRootDragEnter,
    handleRootDragOver,
    handleRootDragLeave,
    handleRootDrop,
  } = useRootFileDrop({
    settingsOpen,
    activeTab,
    botsTabOpen,
    sidebarV3View,
    selectedThread,
    paneThreadIds,
    isNativeSubagentThread,
    selectedThreadWorkspaceUnavailable,
    attachFilesToThread,
  });

  // Durango workspaces (docs/workspaces.md). A thread that has never run gets
  // its own workspace when its project is in a Durango repository (a
  // durango.toml at the repository root) and the setting is on. Threads that
  // already ran keep the directory their sessions were recorded in; branches
  // and subagents were given their source's workspace (or none) when created.
  const ensureThreadDurangoWorkspace = useCallback(
    createEnsureThreadDurangoWorkspace({ markWorkspaceThreads, updateThread }),
    [markWorkspaceThreads, updateThread]
  );

  // When a non-bot-dispatched turn (Ship button, or a message the person typed
  // on desktop, web, phone or remote) starts in a bot-started thread, record
  // its run offset so its outcome and NEEDS THE PERSON / LOOKS STUCK notices
  // report back to that bot's inbox. Bot-dispatched turns pass `null` and
  // continuations keep the current chain's tracker, so nothing double-reports.
  const stampBotThreadTurn = useCallback(
    createStampBotThreadTurn({ continuationTurnsRef, updateThread }),
    [updateThread]
  );

  // Internal turn setup. The wrapper below owns the per-thread reservation
  // across this whole promise, including every asynchronous preflight.
  const startTurnForThreadUnlocked = useCallback(
    async (
      threadId: string,
      promptText: string,
      attachments: FileAttachment[],
      claimStart?: (threadId?: string) => Promise<boolean>,
      applyClaimedSettings?: () => void,
      // Agent context the transcript doesn't show (a controller's copies of
      // threads its prompt mentions that this machine can't read).
      extraContext?: string,
      // An agent sent this turn (machine_run_agent from another machine);
      // it counts as the agent's only in a thread that agent created.
      fromAgent?: boolean,
      // Null for bot-dispatched turns (reported by durangoDispatch); omitted for
      // local person turns; explicit for Ship button / remote / external turns.
      botTurnTrigger?: { trigger: 'person' | 'ship_button' | 'external'; changeId?: string; surface?: string } | null,
      // Silent continuation turn options (e.g. uncollected background subagent
      // reports delivered in the continuation run's work log without adding a
      // user message bubble to the main chat transcript).
      turnOptions?: {
        followUpAccess?: RemoteCommandRequest['command']['accessMode'];
        suppressPromptSuggestions?: boolean;
        codexCompact?: boolean;
        claudeCompact?: boolean;
        codexPlan?: boolean;
        codexApprovedPlan?: string;
        queuedMessageId?: string;
        questionAnswers?: Message['questionAnswers'];
        omitUserMessage?: boolean;
        continuation?: boolean;
        humanInput?: boolean;
        initialActivities?: InitialAgentActivity[];
        initialStatusText?: string;
        actionCompletions?: Message['actionCompletions'];
        subagentReports?: BackgroundSubagentReport[];
        shouldCancel?: () => boolean;
        hopDepth?: number;
        remoteOriginChain?: string[];
        preserveRemoteHop?: boolean;
      }
    ): Promise<ThreadTurnStartResult> => {
      const preparationStart = perfStart();
      const omitUserMessage = turnOptions?.omitUserMessage === true;
      const isContinuation = turnOptions?.continuation === true || continuationTurnsRef.current.has(threadId);
      const initialActivities = turnOptions?.initialActivities;
      const isCancelled = () => turnOptions?.shouldCancel?.() === true;
      if (isCancelled()) return { ok: false, error: 'Cancelled.' };
      if (claimStart && !(await claimRemoteThreadStart(() => claimStart(threadId), applyClaimedSettings))) {
        return { ok: false, error: 'The remote command expired before the turn started.' };
      }
      let state = useOrionStore.getState();
      let thread = state.threads.find((t) => t.id === threadId);
      if (!thread) return { ok: false, error: 'Thread no longer exists' };
      if (thread.subagent) {
        return {
          ok: false,
          error: 'Subagent transcripts are read-only — steer from the parent thread.',
        };
      }
      const project = findProjectById(state, thread.projectId);
      if (!project) return { ok: false, error: 'Select a project for this thread first' };
      if (workspaceRemovalThreadIdsRef.current.has(thread.id)) {
        return { ok: false, error: 'This thread’s Durango workspace is being removed' };
      }
      // A first turn in a Durango repository creates the thread's workspace
      // before anything runs: a session recorded against the project directory
      // could not be resumed from inside the workspace afterwards.
      pendingTurns.stage(threadId, 'Preparing workspace…');
      const workspaceSetup = await ensureThreadDurangoWorkspace(threadId, promptText);
      if (!workspaceSetup.ok) return { ok: false, error: workspaceSetup.error };
      if (isCancelled()) return { ok: false, error: 'Cancelled.' };
      state = useOrionStore.getState();
      const threadAfterWorkspace = state.threads.find((candidate) => candidate.id === threadId);
      if (!threadAfterWorkspace) return { ok: false, error: 'Thread no longer exists' };
      thread = threadAfterWorkspace;
      const workingDir = threadWorkingDir(thread, project);
      const model = findAgentModel(agentModels, thread.modelId ?? defaultAgentModelId);
      const dispatchModelId = thread.modelId ?? defaultAgentModelId;
      if (!model) return { ok: false, error: 'Select an agent model first' };

      // Embedded Claude Code owns a persistent PTY and must never reach the
      // one-shot agent IPC below. Keep this guard ahead of every transcript
      // mutation even though current local and remote callers route it first.
      if (model.id === claudeCodeCliModelId) {
        return { ok: false, error: 'Claude Code CLI threads use the embedded terminal runtime.' };
      }

      const providerId: ProviderId = model.providerId;
      const codexPlan = turnOptions?.codexPlan ?? thread.codexPlanMode;
      if (turnOptions?.codexApprovedPlan && (providerId !== 'codex' || thread.remote || thread.agentSessionIds?.codex ||
          thread.summary.messageCount || codexPlan)) {
        return { ok: false, error: 'Implement the plan in a fresh local Codex thread.' };
      }
      if (turnOptions?.codexPlan && (providerId !== 'codex' || thread.remote)) {
        return { ok: false, error: 'Select a local Codex model to start a plan.' };
      }
      if (turnOptions?.codexCompact && (providerId !== 'codex' || !thread.agentSessionIds?.codex || thread.remote || thread.pendingForkProviders?.includes('codex'))) {
        return { ok: false, error: 'Start a local Codex session before compacting.' };
      }
      if (turnOptions?.claudeCompact && (providerId !== 'claude' || !thread.agentSessionIds?.claude || thread.remote || thread.pendingForkProviders?.includes('claude'))) {
        return { ok: false, error: 'Start a local Claude session before compacting.' };
      }

      if (normalizedProviderSettings[providerId]?.enabled === false) {
        return { ok: false, error: `${model.providerLabel} is disabled` };
      }
      if (model.available === false) {
        return {
          ok: false,
          error: model.unavailableReason ?? `${model.label} is unavailable`,
        };
      }
      if (!window.orion?.runAgentTurn) {
        return { ok: false, error: 'Agent runtime is unavailable' };
      }

      const mentionedThreads =
        !omitUserMessage && promptText
          ? parseThreadMentions(promptText, state.threads, threadId)
          : [];
      // @chat mentions of Durango Chat conversations: ids/titles/links only;
      // the agent reads them with read_chat (same bridge as read_thread).
      const mentionedChats =
        !omitUserMessage && promptText ? parseChatMentions(promptText, knownDurangoChats()) : [];
      if (mentionedThreads.length > 0 || mentionedChats.length > 0) {
        let supportsThreadReader = false;
        try {
          supportsThreadReader =
            (await window.orion?.supportsThreadReader?.(model.providerId)) === true;
        } catch {
          supportsThreadReader = false;
        }
        if (!supportsThreadReader) {
          return {
            ok: false,
            error:
              mentionedThreads.length > 0
                ? `${model.providerLabel} cannot read referenced threads with this installation`
                : `${model.providerLabel} cannot read Durango chats with this installation`,
          };
        }
        if (isCancelled()) return { ok: false, error: 'Cancelled.' };
      }
      if (mentionedThreads.length > 0) {
        // read_thread runs in main and reads the on-disk transcript snapshot.
        // Persist all live renderer threads before exposing those ids so a
        // just-created or just-updated reference is immediately readable.
        pendingTurns.stage(threadId, 'Saving linked threads…');
        if (!(await flushOrionThreadsSave())) {
          return {
            ok: false,
            error: 'Referenced threads could not be saved before starting this turn',
          };
        }
        if (isCancelled()) return { ok: false, error: 'Cancelled.' };
        // Capability probing and persistence both yield. Continue from the
        // current source thread so edits made during preflight are preserved.
        state = useOrionStore.getState();
        const refreshedThread = state.threads.find((candidate) => candidate.id === threadId);
        if (!refreshedThread) return { ok: false, error: 'Thread no longer exists' };
        thread = refreshedThread;
      }
      // Optional "[Durango memory]" block (Settings → Durango, default off):
      // only when this provider's session starts fresh — later turns resume
      // a session that already has it.
      let durangoMemoryBlock = '';
      if (
        !model.id.startsWith('fx:venice/text/') &&
        state.durangoSettings?.includeProfileMemory === true &&
        !thread.agentSessionIds?.[providerId]
      ) {
        pendingTurns.stage(threadId, 'Loading memory…');
        durangoMemoryBlock = await fetchDurangoProfileMemoryBlock();
        if (isCancelled()) return { ok: false, error: 'Cancelled.' };
        state = useOrionStore.getState();
        const refreshedThread = state.threads.find((candidate) => candidate.id === threadId);
        if (!refreshedThread) return { ok: false, error: 'Thread no longer exists' };
        thread = refreshedThread;
      }

      if (!promptText && attachments.length === 0) {
        return { ok: false, error: 'Type a message first' };
      }
      const turnAttachments = [...attachments];
      const userContent = turnOptions?.codexApprovedPlan
        ? `${promptText}\n\n${turnOptions.codexApprovedPlan}`
        : promptText || (attachments.length > 0 ? 'Attached file' : '');
      let agentPrompt = attachments.length ? buildPromptWithAttachments(promptText, attachments) : promptText;
      // Claude, Antigravity, and Grok expand slash commands (/compact, /context, …)
      // only at the very start of the prompt, so added context goes after them.
      const isClaudeCompact = turnOptions?.claudeCompact === true;
      const preserveSlashCommandStart =
        (isClaudeCompact || !omitUserMessage) &&
        (model.providerId === 'claude' ||
          model.providerId === 'antigravity' ||
          model.providerId === 'grok') &&
        promptText.trimStart().startsWith('/');
      const addAgentContext = (context: string | null) => {
        if (context && !isClaudeCompact) {
          agentPrompt = addPromptContext(agentPrompt, context, preserveSlashCommandStart);
        }
      };
      // Inherited children normally fork their own provider session. If the
      // user picks another model/provider (or the native provider exposed no
      // independently resumable session), carry the visible child transcript
      // into this first fresh turn. The branched parent still does not absorb
      // every child transcript.
      // startTurnForThread loaded and holds the transcript.
      // The user edited an earlier message (or the native session broke): this
      // fresh session gets the conversation kept before it, which already
      // covers what an inherited child would carry. Cleared once the run
      // has started, so a failed start keeps it for the retry.
      const priorLoadedMessages = loadedMessages(threadId) ?? [];
      const resumeContext =
        thread.pendingResumeContext || workspaceRemovedResumeContext(thread, priorLoadedMessages);
      if (resumeContext) addAgentContext(resumeContext);
      else addAgentContext(inheritedSubagentResumeContext(thread, priorLoadedMessages, providerId));
      // @-model mentions in the user's original text: tell the agent which
      // models were referenced so it can delegate to them. Works on any
      // thread, not just Orion ones.
      const mentionedModels = !omitUserMessage && promptText ? parseModelMentions(promptText, agentModels) : [];
      if (mentionedModels.length > 0) {
        addAgentContext(buildModelMentionsContext(mentionedModels));
      }
      // @nickname mentions of Orion MCP servers attach them to the thread:
      // they load for this turn and every later one until detached from the
      // composer, even while switched off in Settings.
      const mentionedMcps = !omitUserMessage && promptText ? parseMcpMentions(promptText, orionMcpsRef.current) : [];
      const mcpServerIds =
        mentionedMcps.length > 0
          ? mergeMcpAttachments(thread.mcpServerIds, mentionedMcps, orionMcpsRef.current)
          : (thread.mcpServerIds ?? []);
      if (mentionedMcps.length > 0) {
        addAgentContext(buildMcpMentionsContext(mentionedMcps));
        updateThread(threadId, { mcpServerIds });
      }
      // @-thread mentions: hand the agent pointers to the referenced Orion
      // threads (id + metadata), not their transcripts — it browses them on
      // demand through the read_thread MCP tool.
      if (mentionedThreads.length > 0) {
        const threadMentionsContext = buildThreadMentionsContext(
          mentionedThreads,
          new Map(state.projects.map((project) => [project.id, project.name]))
        );
        addAgentContext(threadMentionsContext);
      }
      if (mentionedChats.length > 0) {
        addAgentContext(buildChatMentionsContext(mentionedChats));
      }
      addAgentContext(extraContext?.trim() ? extraContext : null);
      // A fresh session in a Durango workspace is told it is already in one.
      if (thread.durangoWorkspace && (thread.durangoWorkspace.targetBranch || !thread.agentSessionIds?.[providerId])) {
        addAgentContext(buildDurangoWorkspaceContext(thread.durangoWorkspace));
      }
      const scopedInstructions = resolveScopedInstructions(state.instructionsSettings, model);
      // For Antigravity, send standing instructions + fresh-session Durango
      // memory via native `_meta.antigravity.systemPrompt.append` (with automatic
      // fallback to prompt prepending inside the driver if the runtime is older
      // or the session is resumed).
      const useAntigravitySystemPromptAppend = model.providerId === 'antigravity';
      let antigravitySystemPromptAppend = '';
      if (useAntigravitySystemPromptAppend) {
        const parts = [
          buildGeneralInstructionsContext(scopedInstructions),
          durangoMemoryBlock,
        ].filter((part): part is string => Boolean(part && part.trim()));
        antigravitySystemPromptAppend = parts.join('\n\n');
      } else {
        addAgentContext(durangoMemoryBlock);
        // The Codex driver chooses native context or the legacy prompt prefix
        // after negotiating the app-server version.
        if (model.providerId !== 'codex') {
          addAgentContext(buildGeneralInstructionsContext(scopedInstructions));
        }
      }

      // Auto-generate a relevant thread title from the first user message (like Codex / T3 Code)
      if (!omitUserMessage && thread.summary.messageCount === 0 && isDefaultTitle(thread.title)) {
        const titleSeed = userContent;
        const initialTitle = deriveTitle(titleSeed);
        const expectedTitle = isPlausibleTitle(initialTitle) ? initialTitle : thread.title;
        if (isPlausibleTitle(initialTitle)) {
          updateThread(threadId, { title: initialTitle });
        }
        // Antigravity streams native thread titles via ACP `session_info_update`,
        // so defer the separate utility-turn title subprocess until turn end
        // (and skip it completely once a native title arrives).
        const deferToNativeTitle = model.providerId === 'antigravity';
        pendingNativeTitles.current.set(threadId, {
          expectedTitle,
          titleSeed,
          workingDir,
          deferFallback: deferToNativeTitle,
        });
        if (!deferToNativeTitle) {
          // Kick off async LLM refinement for a nicer title. The thread's own
          // model may be a slow reasoning one (or Orion, which can't run a
          // one-shot), so this goes through the text-generation model instead.
          void tryGenerateBetterTitle(
            threadId,
            titleSeed,
            resolveUtilityTurn(),
            workingDir,
            updateThread,
            expectedTitle,
            getStoredThreadTitle
          );
        }
      }

      if (isCancelled()) return { ok: false, error: 'Cancelled.' };
      if (!omitUserMessage) pinThreadToBottom(threadId);
      // The composer already shows this turn's prompt and run (pendingTurns):
      // they become these messages, with the same ids and start time.
      // Silent continuation turns (e.g. uncollected background subagent
      // reports) omit the user message bubble so the report lives in the
      // continuation run's work log instead of polluting the main chat area.
      const shownTurn = omitUserMessage ? undefined : pendingTurns.take(threadId);
      const clientUserMessageId = turnOptions?.queuedMessageId ?? shownTurn?.userMessage.id ?? crypto.randomUUID();
      // Clear any stale restart-interrupted Resume prompts once the user or
      // system moves the thread forward with a new turn.
      for (const prior of loadedMessages(threadId) ?? []) {
        if (prior.retryable && isRestartInterruptedMessage(prior)) {
          updateThreadMessage(threadId, prior.id, { retryable: undefined, resumeWith: undefined });
        }
      }
      if (!omitUserMessage) {
        addMessageToThread(threadId, {
          id: clientUserMessageId,
          role: 'user',
          content: userContent,
          ...(turnOptions?.questionAnswers ? { questionAnswers: turnOptions.questionAnswers } : {}),
          attachments: turnAttachments,
        });
      }
      updateThread(threadId, { status: 'running' });
      stampBotThreadTurn(threadId, promptText, isContinuation || turnOptions?.codexCompact ? null : botTurnTrigger);

      const subagentReportRefs = turnOptions?.subagentReports?.length
        ? turnOptions.subagentReports.map(toSubagentReportRef)
        : undefined;
      const messageId = addMessageToThread(threadId, {
        ...(shownTurn ? { id: shownTurn.runMessage.id } : {}),
        role: 'agent',
        content: '',
        kind: 'agent-run',
        status: 'running',
        statusText: turnOptions?.initialStatusText ?? "I'm working on this now.",
        ...(turnOptions?.codexCompact ? { steerDisabled: true } : {}),
        startedAt: shownTurn?.runMessage.startedAt ?? new Date().toISOString(),
        activities: [],
        modelId: model.id,
        // A queued answer to the agent's own request or a background subagent report.
        ...(isContinuation ? { continuation: true } : {}),
        ...(turnOptions?.actionCompletions ? { actionCompletions: turnOptions.actionCompletions } : {}),
        ...(subagentReportRefs ? { subagentReports: subagentReportRefs } : {}),
      });
      if (turnOptions?.subagentReports?.length) {
        const prompts = subagentReportPromptsByMessageIdRef.current;
        prompts.set(messageId, turnOptions.subagentReports);
        while (prompts.size > 64) {
          const oldest = prompts.keys().next().value;
          if (oldest === undefined) break;
          prompts.delete(oldest);
        }
      }
      const runId = crypto.randomUUID();
      const runMeta: ActiveRunTracking = {
        threadId,
        modelId: model.id,
        dispatchModelId,
        steerSupported: !turnOptions?.codexCompact && providerFollowUpSupport[model.providerId]?.steer === true,
      };
      runOutputMessages.current.set(runId, { threadId, messageId, modelId: model.id });
      activeRunMetaRef.current.set(runId, runMeta);
      setActiveRunsByThread((current) => ({ ...current, [threadId]: runId }));

      const shouldInheritRemoteHop =
        isContinuation ||
        omitUserMessage ||
        Boolean(turnOptions?.subagentReports?.length) ||
        turnOptions?.preserveRemoteHop === true;
      const explicitHopDepth =
        typeof turnOptions?.hopDepth === 'number' && turnOptions.hopDepth > 0
          ? Math.floor(turnOptions.hopDepth)
          : fromAgent === true
            ? 1
            : 0;
      const explicitRemoteOriginChain =
        Array.isArray(turnOptions?.remoteOriginChain) && turnOptions.remoteOriginChain.length > 0
          ? turnOptions.remoteOriginChain
          : undefined;
      const inheritedRemoteHop = existingRemoteHopForThread(threadId, thread);
      let effectiveHopDepth = 0;
      let effectiveRemoteOriginChain: string[] | undefined;
      if (explicitHopDepth > 0) {
        effectiveHopDepth = Math.max(
          explicitHopDepth,
          shouldInheritRemoteHop ? (inheritedRemoteHop?.hopDepth ?? 0) : 0,
          thread.spawnedBy ? 1 : 0
        );
        const mergedChain = [
          ...new Set([
            ...(shouldInheritRemoteHop ? (inheritedRemoteHop?.remoteOriginChain ?? []) : []),
            ...(explicitRemoteOriginChain ?? []),
          ]),
        ];
        effectiveRemoteOriginChain = mergedChain.length > 0 ? mergedChain : undefined;
      } else if (shouldInheritRemoteHop) {
        effectiveHopDepth = inheritedRemoteHop?.hopDepth ?? 0;
        effectiveRemoteOriginChain = inheritedRemoteHop?.remoteOriginChain;
      }
      if (effectiveHopDepth > 0) {
        remoteTurnHopByThreadRef.current.set(threadId, {
          hopDepth: effectiveHopDepth,
          ...(effectiveRemoteOriginChain ? { remoteOriginChain: effectiveRemoteOriginChain } : {}),
        });
        const chainChanged =
          JSON.stringify(thread.remoteOriginChain ?? null) !== JSON.stringify(effectiveRemoteOriginChain ?? null);
        if (thread.remoteHopDepth !== effectiveHopDepth || chainChanged) {
          updateThread(threadId, {
            remoteHopDepth: effectiveHopDepth,
            remoteOriginChain: effectiveRemoteOriginChain,
          });
        }
      } else {
        remoteTurnHopByThreadRef.current.delete(threadId);
        if (thread.remoteHopDepth !== undefined || thread.remoteOriginChain !== undefined) {
          updateThread(threadId, {
            remoteHopDepth: undefined,
            remoteOriginChain: undefined,
          });
        }
      }
      if (isCancelled()) {
        runOutputMessages.current.delete(runId);
        activeRunMetaRef.current.delete(runId);
        setActiveRunsByThread((current) => {
          if (current[threadId] !== runId) return current;
          const next = { ...current };
          delete next[threadId];
          return next;
        });
        updateThreadMessage(threadId, messageId, {
          status: 'stopped',
          completedAt: new Date().toISOString(),
          statusText: 'Cancelled.',
        });
        updateThread(threadId, { status: 'idle' });
        return { ok: false, error: 'Cancelled.' };
      }
      traceDispatch(runId, preparationStart);
      const turnInput: Parameters<typeof window.orion.runAgentTurn>[0] = {
        runId,
        threadId,
        outputMessageId: messageId,
        ...(initialActivities?.length ? { initialActivities } : {}),
        projectPath: workingDir,
        // The thread's project (project_notes reads its notes by it, wherever the run's folder is).
        projectId: project.id,
        prompt: agentPrompt,
        ...(turnOptions?.suppressPromptSuggestions ? { suppressPromptSuggestions: true } : {}),
        humanOrigin:
          turnOptions?.humanInput !== undefined
            ? turnOptions.humanInput
            : !fromAgent &&
              botTurnTrigger !== null &&
              botTurnTrigger?.trigger !== 'external' &&
              !omitUserMessage &&
              !isContinuation &&
              !turnReportsToAgent(thread, fromAgent) &&
              effectiveHopDepth === 0,
        ...(antigravitySystemPromptAppend ? { systemPromptAppend: antigravitySystemPromptAppend } : {}),
        modelId: model.id,
        accessMode: turnOptions?.followUpAccess ?? (
          model.providerId === 'antigravity'
            ? (thread.accessMode ?? 'full-access')
            : thread.accessMode === 'auto'
              ? 'workspace-write'
              : (thread.accessMode ?? 'full-access')),
        resumeSessionId: thread.agentSessionIds?.[providerId],
        ...(providerId === 'codex' && thread.codexForkPoint?.sessionId === thread.agentSessionIds?.codex
          ? { codexLastTurnId: thread.codexForkPoint?.turnId } : {}),
        // Branched thread's first turn per provider: fork the inherited
        // session instead of resuming the parent's in place.
        forkSession: Boolean(
          thread.agentSessionIds?.[providerId] && thread.pendingForkProviders?.includes(providerId)
        ),
        providerOptions: normalizedProviderSettings[providerId]?.options,
        ...(model.providerId === 'antigravity' && project.antigravityOverrides
          ? { antigravityProjectOverrides: project.antigravityOverrides }
          : {}),
        ...(model.providerId === 'antigravity' && thread.antigravityOverrides
          ? { antigravityThreadOverrides: thread.antigravityOverrides }
          : {}),
        // These native providers consume attachments directly as well as
        // retaining the text/path context for later file and crop tools.
        ...(['kimi', 'antigravity', 'fx', 'claude', 'codex', 'grok'].includes(model.providerId) && turnAttachments.length > 0
          ? { attachments: turnAttachments } : {}),
        ...(model.providerId === 'codex'
          ? {
              ...(turnOptions?.codexCompact ? { codexCompact: true } : { codexPlan }),
              ...(turnOptions?.codexApprovedPlan ? { codexApprovedPlan: turnOptions.codexApprovedPlan } : {}),
              codexStandingInstructions: formatScopedInstructionsBody(scopedInstructions),
              // Never resolve a skill out of the surrounding instructions or a pasted attachment.
              codexUserText: !omitUserMessage && /(^\s*\/|\$|\[@)/.test(promptText) ? promptText : '',
              ...(!omitUserMessage ? { clientUserMessageId } : {}),
              ...(turnOptions?.queuedMessageId ? { codexQueued: true } : {}),
              codexReasoningEffort: getEffectiveCodexReasoningEffort(model, thread.codexReasoningEffort),
              codexServiceTier: thread.codexServiceTier ?? defaultCodexServiceTier,
            }
          : {}),
        ...(model.providerId === 'claude'
          ? {
              claudeReasoningEffort: getEffectiveClaudeReasoningEffort(model, thread.claudeReasoningEffort),
              claudeContextWindow: getEffectiveClaudeContextWindow(
                model,
                thread.claudeContextWindow ?? defaultClaudeContextWindow
              ),
            }
          : {}),
        ...(model.providerId === 'grok'
          ? {
              grokReasoningEffort: getEffectiveGrokReasoningEffort(model, thread.grokReasoningEffort),
              grokServiceTier: getEffectiveGrokServiceTier(model, thread.grokServiceTier),
            }
          : {}),
        ...(model.providerId === 'muse'
          ? {
              museReasoningEffort: getEffectiveMuseReasoningEffort(model, thread.museReasoningEffort),
            }
          : {}),
        ...(model.providerId === 'antigravity'
          ? (() => {
              const antigravityReasoningEffort = getEffectiveAntigravityReasoningEffort(
                model,
                legacyAntigravityEffortForThread(thread, model)
              );
              return antigravityReasoningEffort ? { antigravityReasoningEffort } : {};
            })()
          : {}),
        ...(model.providerId === 'opencode'
          ? {
              openCodeReasoningEffort: getEffectiveOpenCodeReasoningEffort(
                model,
                thread.openCodeReasoningEffort
              ),
            }
          : {}),
        ...(mentionedModels.length > 0 ? { mentions: mentionedModels } : {}),
        ...(mentionedThreads.length > 0 ? { hasThreadMentions: true } : {}),
        ...(mentionedChats.length > 0 ? { hasChatMentions: true } : {}),
        ...(mcpServerIds.length > 0 ? { mcpServerIds } : {}),
        // A turn an agent sent in a thread it created reports to that agent.
        ...(turnReportsToAgent(thread, fromAgent) ? { spawnedSubagent: true } : {}),
        ...(effectiveHopDepth > 0 ? { hopDepth: effectiveHopDepth } : {}),
        ...(effectiveRemoteOriginChain && effectiveRemoteOriginChain.length > 0
          ? { remoteOriginChain: effectiveRemoteOriginChain }
          : {}),
      };
      const startup = window.orion.runAgentTurn(turnInput)
        .catch((error): { ok: false; error: string } => ({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }));
      void startup.then((result) => {
        if (!runOutputMessages.current.has(runId)) return;
        if (result.ok && providerId === 'codex' && !turnOptions?.codexCompact && codexPlan === false) {
          // Reset the collaboration mode explicitly once. Subsequent ordinary
          // follow-ups can use the native queue, which inherits turn settings.
          const current = findThread(useOrionStore.getState().threads, threadId);
          if (current?.codexPlanMode === false) updateThread(threadId, { codexPlanMode: undefined });
        }
        if (result.ok && resumeContext && !turnOptions?.codexCompact) {
          const current = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
          if (current?.pendingResumeContext === resumeContext) updateThread(threadId, { pendingResumeContext: undefined });
        }
        if (result.ok && result.runId) {
          if (result.runId !== runId) {
            runOutputMessages.current.delete(runId);
            runOutputMessages.current.set(result.runId, {
              threadId,
              messageId,
              modelId: model.id,
            });
            activeRunMetaRef.current.delete(runId);
            activeRunMetaRef.current.set(result.runId, runMeta);
            setActiveRunsByThread((current) =>
              current[threadId] === runId ? { ...current, [threadId]: result.runId! } : current
            );
          }
        } else {
          runOutputMessages.current.delete(runId);
          clearActiveRun(runId);
          appendToThreadMessage(threadId, messageId, result.error ?? 'The agent failed to start.');
          updateThreadMessage(threadId, messageId, {
            status: 'error',
            completedAt: new Date().toISOString(),
            statusText: 'The agent failed to start.',
            error: result.error,
            ...(subagentReportRefs || turnOptions?.actionCompletions ? { retryable: true, resumeWith: 'retry' as const } : {}),
          });
          updateThread(threadId, { status: 'error' });
        }
      });

      return {
        ok: true,
        startup,
        // Capture the selection submitted to the driver, before a local change
        // to the picker can affect the next turn.
        settings: {
          modelId: turnInput.modelId,
          reasoningEffort: activeThreadReasoningEffort(turnInput),
          accessMode: turnInput.accessMode,
        },
      };
    },
    [
      agentModels,
      normalizedProviderSettings,
      addMessageToThread,
      appendToThreadMessage,
      updateThread,
      updateThreadMessage,
      clearActiveRun,
      ensureThreadDurangoWorkspace,
      existingRemoteHopForThread,
      stampBotThreadTurn,
    ]
  );

  // Start a turn on any thread — not just the selected one — so queued
  // follow-ups can dispatch for threads running in the background. The
  // reservation is acquired synchronously and released only after setup has
  // failed or the active run has been registered.
  const startTurnForThread = useCallback(
    async (
      threadId: string,
      promptText: string,
      attachments: FileAttachment[],
      claimStart?: (threadId?: string) => Promise<boolean>,
      applyClaimedSettings?: () => void,
      // Agent context the transcript doesn't show (a controller's copies of
      // threads its prompt mentions that this machine can't read).
      extraContext?: string,
      // An agent sent this turn (machine_run_agent from another machine);
      // it counts as the agent's only in a thread that agent created.
      fromAgent?: boolean,
      botTurnTrigger?: { trigger: 'person' | 'ship_button' | 'external'; changeId?: string; surface?: string } | null,
      turnOptions?: {
        followUpAccess?: RemoteCommandRequest['command']['accessMode'];
        suppressPromptSuggestions?: boolean;
        codexCompact?: boolean;
        claudeCompact?: boolean;
        codexPlan?: boolean;
        codexApprovedPlan?: string;
        queuedMessageId?: string;
        questionAnswers?: Message['questionAnswers'];
        omitUserMessage?: boolean;
        continuation?: boolean;
        humanInput?: boolean;
        initialActivities?: InitialAgentActivity[];
        initialStatusText?: string;
        actionCompletions?: Message['actionCompletions'];
        subagentReports?: BackgroundSubagentReport[];
        shouldCancel?: () => boolean;
        hopDepth?: number;
        remoteOriginChain?: string[];
        preserveRemoteHop?: boolean;
      }
    ): Promise<ThreadTurnStartResult> => {
      // A thread on another machine starts its turns there, whichever path
      // (retry, follow-up, composer) asked for one.
      if (findThread(useOrionStore.getState().threads, threadId)?.remote) {
        if (turnOptions?.codexCompact) return { ok: false, error: 'Compact on the host machine.' };
        if (turnOptions?.codexPlan || turnOptions?.codexApprovedPlan) return { ok: false, error: 'Start a plan on the host machine.' };
        if (turnOptions?.omitUserMessage) {
          return { ok: false, error: 'Background subagent reports only run on the thread host.' };
        }
        const remoteStart = await startRemoteTurnRef.current(threadId, promptText, attachments);
        return remoteStart.ok ? { ok: true, startup: Promise.resolve({ ok: true }) } : { ok: false, error: remoteStart.error };
      }
      const turnStart = await withThreadStartReservation(
        pendingTurnStartsRef.current,
        threadId,
        async () => {
          // The turn reads and grows the transcript: load it first (threads
          // started from elsewhere may not be open) and keep it loaded.
          pendingTurns.stage(threadId, 'Loading conversation…');
          const release = holdThreadTranscript(threadId);
          try {
            if (turnOptions?.shouldCancel?.()) return { ok: false as const, error: 'Cancelled.' };
            if (
              !(await loadThreadMessages(threadId)) &&
              findThread(useOrionStore.getState().threads, threadId)
            ) {
              return { ok: false as const, error: TRANSCRIPT_UNAVAILABLE_ERROR };
            }
            if (turnOptions?.shouldCancel?.()) return { ok: false as const, error: 'Cancelled.' };
            return await startTurnForThreadUnlocked(
              threadId,
              promptText,
              attachments,
              claimStart,
              applyClaimedSettings,
              extraContext,
              fromAgent,
              botTurnTrigger,
              turnOptions
            );
          } finally {
            release();
          }
        }
      );
      return turnStart.acquired
        ? turnStart.value
        : { ok: false, error: 'An agent turn is already starting' };
    },
    [startTurnForThreadUnlocked]
  );

  useEffect(() => {
    startTurnForThreadRef.current = startTurnForThread;
  }, [startTurnForThread]);

  const handleContinueRetryableError = useCallback(
    async (
      threadId: string,
      messageId: string,
      mode: 'continue' | 'retry'
    ): Promise<{ ok: boolean; error?: string }> => {
      const state = useOrionStore.getState();
      const thread = state.threads.find((candidate) => candidate.id === threadId);
      if (!thread) return { ok: false, error: 'Thread no longer exists.' };
      if (thread.status === 'running' || activeRunsByThreadRef.current[threadId]) {
        return { ok: false, error: 'This thread is already running.' };
      }
      // For a thread hosted on a paired machine, ask the host directly so it
      // clears its own retryable flag and recovers the full report payload
      // silently without adding a user prompt bubble.
      if (thread.remote?.threadId && window.orion?.remoteRetryTurn) {
        updateThreadMessage(threadId, messageId, { retryable: undefined, resumeWith: undefined });
        const remoteResult = await window.orion.remoteRetryTurn({
          machineId: thread.remote.machineId,
          threadId: thread.remote.threadId,
          messageId,
          mode,
        });
        if (remoteResult?.ok) {
          updateThread(threadId, { status: 'running' });
          remoteThreadSyncRef.current?.clearStarted(threadId);
          remoteThreadSyncRef.current?.markStarted(threadId);
          remoteThreadSyncRef.current?.refreshSoon(threadId, { force: true, immediate: true });
          return { ok: true };
        }
        if (!remoteResult?.unsupported) {
          updateThreadMessage(threadId, messageId, { retryable: true, resumeWith: mode });
          const error = remoteResult?.error ?? 'Could not retry on the remote machine.';
          toast.error(error);
          return { ok: false, error };
        }
        // Older host without retryTurn: fall through for ordinary user turns,
        // but never dump a subagent report as a user prompt bubble.
        const failedRemote = (loadedMessages(threadId) ?? []).find((candidate) => candidate.id === messageId);
        if (failedRemote?.subagentReports?.length) {
          updateThreadMessage(threadId, messageId, { retryable: true, resumeWith: mode });
          const error = `${thread.remote.machineName} needs a newer Durango Code to retry background subagent reports remotely.`;
          toast.error(error);
          return { ok: false, error };
        }
      }
      const transcript = loadedMessages(threadId) ?? [];
      const failedIndex = transcript.findIndex((candidate) => candidate.id === messageId);
      if (failedIndex === -1) {
        return { ok: false, error: 'The failed message no longer exists.' };
      }
      updateThreadMessage(threadId, messageId, { retryable: undefined, resumeWith: undefined });
      const failedMessage = transcript[failedIndex];
      const reportRefs = failedMessage?.subagentReports;
      let promptText =
        mode === 'continue' && isRestartInterruptedMessage(failedMessage)
          ? restartResumePromptForMessage(failedMessage)
          : 'Continue.';
      let attachments: FileAttachment[] = [];
      let retryTurnOptions:
        | {
            omitUserMessage?: boolean;
            continuation?: boolean;
            initialActivities?: InitialAgentActivity[];
            initialStatusText?: string;
            actionCompletions?: Message['actionCompletions'];
            subagentReports?: BackgroundSubagentReport[];
          }
        | undefined;
      if (mode === 'retry') {
        if (failedMessage.actionCompletions?.length) {
          const turn = actionCompletionTurn(failedMessage.actionCompletions);
          promptText = turn.prompt;
          retryTurnOptions = turn.options;
        } else if (reportRefs?.length) {
          // Recover full untruncated reports: in-memory cache first, then each
          // child subthread's persisted transcript on disk (sliced to the
          // snapshot length captured when the subagent finished), falling back
          // to the keyed activity output only if the child thread was deleted.
          const cachedReports = subagentReportPromptsByMessageIdRef.current.get(messageId);
          let recovered: BackgroundSubagentReport[];
          if (cachedReports?.length) {
            recovered = cachedReports;
          } else {
            recovered = await Promise.all(
              reportRefs.map(async (ref): Promise<BackgroundSubagentReport> => {
                const activityOutput = failedMessage?.activities?.find(
                  (activity) => activity.key === `${SUBAGENT_REPORT_ACTIVITY_PREFIX}${ref.spawnId}`
                )?.output;
                if (ref.childThreadId) {
                  const rawChildMessages = await loadThreadMessages(ref.childThreadId);
                  if (rawChildMessages) {
                    const childMessages =
                      typeof ref.childMessageCount === 'number' && ref.childMessageCount >= 0
                        ? rawChildMessages.slice(0, ref.childMessageCount)
                        : rawChildMessages;
                    const lastAgent = [...childMessages]
                      .reverse()
                      .find((message) => message.role === 'agent' && (message.content.trim() || message.error));
                    const output = subagentReportText(childMessages);
                    const result = ref.ok
                      ? output || '(subagent returned no output)'
                      : `Subagent failed: ${lastAgent?.error || output || 'The subagent run failed.'}`;
                    return { ...ref, result };
                  }
                }
                return {
                  ...ref,
                  result: activityOutput || (ref.ok ? '(subagent returned no output)' : 'Subagent failed: unknown error'),
                };
              })
            );
          }
          promptText = subagentReportsMessage(recovered);
          retryTurnOptions = {
            omitUserMessage: true,
            continuation: true,
            initialActivities: subagentReportActivities(recovered),
            initialStatusText:
              recovered.length === 1
                ? 'Continuing with subagent report.'
                : `Continuing with ${recovered.length} subagent reports.`,
            subagentReports: recovered,
          };
        } else {
          const searchEnd = failedIndex === -1 ? transcript.length - 1 : failedIndex - 1;
          for (let index = searchEnd; index >= 0; index -= 1) {
            const candidate = transcript[index];
            if (candidate?.role === 'user' && (candidate.content.trim() || (candidate.attachments?.length ?? 0) > 0)) {
              promptText = candidate.content;
              attachments = candidate.attachments ?? [];
              break;
            }
          }
        }
      } else if (reportRefs?.length || failedMessage.actionCompletions?.length) {
        // Continuing a background turn after partial output still belongs
        // to the active continuation chain.
        retryTurnOptions = { continuation: true };
      }
      const result = await startTurnForThread(
        threadId,
        promptText,
        attachments,
        undefined,
        undefined,
        undefined,
        undefined,
        retryTurnOptions?.continuation ? null : undefined,
        { ...(retryTurnOptions ?? {}), preserveRemoteHop: true }
      );
      if (result.ok === false) {
        updateThreadMessage(threadId, messageId, { retryable: true, resumeWith: mode });
        const error = ('error' in result && result.error) || 'Could not retry the turn.';
        toast.error(error);
        return { ok: false, error };
      }
      return { ok: true };
    },
    [startTurnForThread, updateThreadMessage]
  );

  useEffect(() => {
    handleContinueRetryableErrorRef.current = handleContinueRetryableError;
  }, [handleContinueRetryableError]);

  const handleSendMcpAppMessage = useCallback(
    async (threadId: string, text: string): Promise<{ ok: boolean; error?: string }> => {
      const trimmed = text.trim();
      if (!trimmed) return { ok: false, error: 'Message text is empty.' };
      const state = useOrionStore.getState();
      const thread = state.threads.find((candidate) => candidate.id === threadId);
      if (!thread) return { ok: false, error: 'Thread is no longer available.' };
      if (thread.status === 'running' || activeRunsByThreadRef.current[threadId]) {
        const msg = 'Wait for the current turn to finish before sending that MCP App message.';
        toast.info(msg);
        return { ok: false, error: msg };
      }
      const result = await startTurnForThread(threadId, trimmed, [], undefined, undefined, undefined, false, undefined, {
        humanInput: false,
      });
      if (!result.ok) {
        const err = 'error' in result && result.error ? result.error : 'Could not send message.';
        toast.error(err);
        return { ok: false, error: err };
      }
      return { ok: true };
    },
    [startTurnForThread]
  );

  // Orchestrator spawn_subagent requests from main: create a hidden child
  // thread in the driver's project, run the prompt on the requested model,
  // and report the final output back (which unblocks the driver's MCP tool
  // call). Mounts once; live state comes from the store and refs.
  useEffect(() => {
    if (!window.orion?.onSubagentSpawnRequest) return undefined;
    const unsubscribe = window.orion.onSubagentSpawnRequest((request) => {
      const report = (ok: boolean, result: string) => {
        void window.orion?.reportSubagentResult?.({
          spawnId: request.spawnId,
          ok,
          result,
        });
      };
      const state = useOrionStore.getState();
      const driverThread = state.threads.find((t) => t.id === request.threadId);
      if (!driverThread) {
        report(false, 'Driver thread not found');
        return;
      }
      if (
        workspaceSetupThreadIdsRef.current.has(driverThread.id) ||
        workspaceRemovalThreadIdsRef.current.has(driverThread.id)
      ) {
        report(false, 'The driver thread’s Durango workspace is not available');
        return;
      }
      const projectId = driverThread.projectId;
      if (!findProjectById(state, projectId)) {
        report(false, 'Driver project not found');
        return;
      }

      // Resolve the model fuzzily: exact id → exact slug → exact label →
      // includes on slug/label.
      const models = agentModelsRef.current;
      const wanted = request.model.trim();
      const wantedLower = wanted.toLowerCase();
      const model =
        models.find((m) => m.id === wanted) ??
        models.find((m) => m.slug.toLowerCase() === wantedLower) ??
        models.find((m) => m.label.toLowerCase() === wantedLower) ??
        models.find((m) => m.slug.toLowerCase().includes(wantedLower) || m.label.toLowerCase().includes(wantedLower));
      if (!model) {
        const available = models
          .slice(0, 10)
          .map((m) => m.slug)
          .join(', ');
        report(false, `Unknown model "${request.model}". Available: ${available}`);
        return;
      }
      if (model.id === claudeCodeCliModelId) {
        report(false, 'Claude Code CLI is an interactive terminal and cannot run as a subagent');
        return;
      }

      // A requested effort must be one the model's own picker offers (value
      // or label), so the child never stores a level its composer can't show.
      // Without one the child keeps the effort createThread inherits.
      let reasoningPatch: ThreadReasoningPatch = {};
      const wantedEffort = request.effort?.trim().toLowerCase();
      if (wantedEffort) {
        const options = reasoningOptionsForModel(model);
        const option = options.find(
          (candidate) =>
            candidate.value.toLowerCase() === wantedEffort || candidate.label.toLowerCase() === wantedEffort
        );
        if (!option) {
          report(
            false,
            options.length > 0
              ? `${model.label} does not support effort "${request.effort}". Available: ${options
                  .map((candidate) => candidate.value)
                  .join(', ')}`
              : `${model.label} has no reasoning effort setting; spawn it without \`effort\``
          );
          return;
        }
        reasoningPatch = threadReasoningPatchForModel(model, option.value);
      }

      const title = buildSubagentThreadTitle(request, model.label);

      // Background spawn: never touch the user's selection (thread or
      // project).
      const childThreadId = state.createThread(projectId, title, {
        parentThreadId: request.threadId,
        modelId: model.id,
        hiddenFromRecent: true,
        select: false,
        // Persisted on the thread so stop/delete/reload can still resolve the
        // driver's blocked spawn_subagent call.
        spawnId: request.spawnId,
        // Deterministic: subagents run with the driver's access mode, never
        // whatever an unrelated project thread last used.
        accessMode: request.accessMode ?? driverThread.accessMode,
        // ...and in the driver's directory, so they work on the same tree.
        durangoWorkspace: driverThread.durangoWorkspace ?? null,
      });
      if (Object.keys(reasoningPatch).length > 0) state.updateThread(childThreadId, reasoningPatch);
      // A background spawn (providers whose MCP calls time out) returns to
      // its driver now; sent before the turn starts so a start failure's
      // report always comes after it.
      void window.orion?.reportSubagentStarted?.({
        spawnId: request.spawnId,
        childThreadId,
        title,
        model: model.label,
      });

      // The spawnId was persisted at creation so the completion watcher can't
      // miss a fast run. Async start failures set the thread status to
      // 'error', which the watcher reports.
      const inheritedRemoteHop = existingRemoteHopForThread(request.threadId, driverThread);
      const start = startTurnForThreadRef.current?.(
        childThreadId,
        request.prompt,
        [],
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        inheritedRemoteHop
          ? {
              hopDepth: inheritedRemoteHop.hopDepth,
              ...(inheritedRemoteHop.remoteOriginChain
                ? { remoteOriginChain: inheritedRemoteHop.remoteOriginChain }
                : {}),
            }
          : undefined
      );
      if (!start) {
        state.updateThread(childThreadId, { spawnId: undefined });
        report(false, 'The subagent turn could not start');
        return;
      }
      void start.then(
        (result) => {
          if (result.ok) return;
          state.updateThread(childThreadId, { spawnId: undefined });
          report(false, result.error ?? 'The subagent turn could not start');
        },
        (error) => {
          state.updateThread(childThreadId, { spawnId: undefined });
          report(false, error instanceof Error ? error.message : 'The subagent turn could not start');
        }
      );
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

  // A run id can outlive its runOutputMessages entry: a Claude turn that
  // finishes while background agents are still live is untracked by the done
  // handler but keeps its run id in activeRunsByThread as a cancellable
  // handle. Stopping such a run finds no tracked message to mark, so without
  // this the thread's last agent-run bubble would say "Waiting on N
  // background agents…" forever after the runtime is disposed.
  const markUntrackedRunStopped = useCallback(
    (threadId: string, statusText: string) => {
      // The shell knows the last run; the update waits for the transcript if
      // it isn't loaded.
      const lastRun = findThread(useOrionStore.getState().threads, threadId)?.summary.lastAgentRun;
      if (!lastRun) return;
      updateThreadMessage(threadId, lastRun.id, {
        statusText,
        completedAt: new Date().toISOString(),
      });
    },
    [updateThreadMessage]
  );

  // Orchestrator stop_subagent requests from main: match the target among the
  // driver's running child threads (by model and/or title, or the single
  // running one when neither is given), halt its runtime like the user's stop
  // button would, resolve its pending spawn_subagent call, and report what
  // was stopped back to the driver's blocked stop_subagent call.
  const stopSubagentsForRequest = useCallback(
    async (request: { stopId: string; threadId: string; model?: string; title?: string; all?: boolean }) => {
      const report = (ok: boolean, result: string) => {
        void window.orion?.reportSubagentStopResult?.({
          stopId: request.stopId,
          ok,
          result,
        });
      };
      const state = useOrionStore.getState();
      // activeRunsByThreadRef only catches up in an effect after the next
      // render, so a stop arriving right after a spawn would miss the child's
      // just-registered run there and falsely report success without ever
      // terminating the provider process. runOutputMessages is maintained
      // synchronously through registration, runId swaps, and completion, so
      // its entries win over the ref.
      const runsByThread = new Map<string, string>(Object.entries(activeRunsByThreadRef.current));
      for (const [runId, tracked] of runOutputMessages.current) {
        runsByThread.set(tracked.threadId, runId);
      }
      const models = agentModelsRef.current;
      const activeModelIdOf = (thread: Thread) => {
        const runId = runsByThread.get(thread.id);
        const tracked = runId
          ? activeRunMetaRef.current.get(runId)?.modelId ?? runOutputMessages.current.get(runId)?.modelId
          : undefined;
        return (
          resolveActiveRunModelId({
            trackedRunModelId: tracked,
            threadModelId: thread.modelId,
          }) ?? thread.modelId
        );
      };
      const describe = (thread: Thread) => {
        const activeModelId = activeModelIdOf(thread);
        const model = models.find((m) => m.id === activeModelId);
        return `"${thread.title}" (${model?.slug ?? activeModelId})`;
      };

      // Native subagent mirrors have no independent runtime to stop; the provider CLI owns that subagent.
      // Threads on other machines (machine_run_agent) stop with machine_stop_agent.
      const running = state.threads.filter(
        (thread) =>
          thread.parentThreadId === request.threadId &&
          !thread.subagent &&
          !thread.remote &&
          (thread.status === 'running' || runsByThread.has(thread.id))
      );
      if (running.length === 0) {
        report(false, 'This agent has no running subagents.');
        return;
      }

      const wantedModel = request.model?.trim().toLowerCase();
      const wantedTitle = request.title?.trim().toLowerCase();
      let targets = running;
      if (wantedModel) {
        targets = targets.filter((thread) => {
          const activeModelId = activeModelIdOf(thread);
          const model = models.find((m) => m.id === activeModelId);
          return [activeModelId, model?.slug, model?.label]
            .filter((value): value is string => Boolean(value))
            .some((value) => value.toLowerCase().includes(wantedModel));
        });
      }
      if (wantedTitle) {
        targets = targets.filter((thread) => thread.title.toLowerCase().includes(wantedTitle));
      }
      if (targets.length === 0) {
        report(false, `No running subagent matches. Running subagents: ${running.map(describe).join(', ')}.`);
        return;
      }
      // A broad selector (or none) must not take down parallel siblings by
      // accident: multiple matches only proceed when the caller explicitly
      // asked for every match.
      if (targets.length > 1 && !request.all) {
        report(
          false,
          `Matched ${targets.length} running subagents — pass a more specific model/title, or all=true to stop every match: ${targets.map(describe).join(', ')}.`
        );
        return;
      }

      // Each target's own spawned children have independent runtimes, so walk
      // the full subtree — same as the user's stop button.
      const threadIds = new Set(targets.map((thread) => thread.id));
      let foundChild = true;
      while (foundChild) {
        foundChild = false;
        for (const candidate of state.threads) {
          if (candidate.parentThreadId && threadIds.has(candidate.parentThreadId) && !threadIds.has(candidate.id)) {
            threadIds.add(candidate.id);
            foundChild = true;
          }
        }
      }

      // Threads on other machines keep the status that machine reports; their
      // queued follow-ups go, or they'd start again once that machine is idle.
      for (const candidate of state.threads) {
        if (candidate.remote && threadIds.has(candidate.id) && (candidate.queuedMessages?.length ?? 0) > 0) {
          updateThread(candidate.id, { queuedMessages: [], queuePaused: undefined });
        }
      }
      const stoppedThreads = state.threads.filter((candidate) => threadIds.has(candidate.id) && !candidate.remote);
      const runsToStop: Array<{ threadId: string; runId: string }> = [];
      for (const candidate of stoppedThreads) {
        const runId = runsByThread.get(candidate.id);
        if (runId) runsToStop.push({ threadId: candidate.id, runId });
      }
      const pendingSpawnIds: string[] = [];

      // Invalidate async steering preparation before releasing any run owner;
      // otherwise a late fallback can enqueue a fresh turn after this stop.
      cancelPendingSteersAndCompletions(threadIds);
      clearPendingSubagentReports(threadIds);
      // Untrack and mark every run in the subtree stopped BEFORE the IPC
      // calls: interrupted result events can otherwise race in and mark them
      // Finished.
      for (const { threadId: runThreadId, runId } of runsToStop) {
        const tracked = runOutputMessages.current.get(runId);
        runOutputMessages.current.delete(runId);
        clearActiveRun(runId);
        if (tracked) {
          appendToThreadMessage(tracked.threadId, tracked.messageId, '\n\nStopped by the parent agent.');
          updateThreadMessage(tracked.threadId, tracked.messageId, {
            status: 'stopped',
            completedAt: new Date().toISOString(),
            statusText: 'Stopped by the parent agent.',
          });
        } else {
          markUntrackedRunStopped(runThreadId, 'Stopped by the parent agent.');
        }
      }
      for (const stoppedThread of stoppedThreads) {
        if (stoppedThread.status === 'running') updateThread(stoppedThread.id, { status: 'idle' });
        if ((stoppedThread.queuedMessages?.length ?? 0) > 0) {
          updateThread(stoppedThread.id, { queuedMessages: [], queuePaused: undefined });
        }
        if (stoppedThread.spawnId) {
          updateThread(stoppedThread.id, { spawnId: undefined });
          pendingSpawnIds.push(stoppedThread.spawnId);
        }
        const reportingSpawnId = reportingSubagentSpawnsRef.current.get(stoppedThread.id);
        if (reportingSpawnId) {
          reportingSubagentSpawnsRef.current.delete(stoppedThread.id);
          if (!pendingSpawnIds.includes(reportingSpawnId)) pendingSpawnIds.push(reportingSpawnId);
        }
      }
      flushChunkBuffers();

      // Each Orion child is its own provider runtime, so terminate every
      // active run and dispose every stopped thread before reporting back.
      await Promise.all(
        runsToStop.map(({ runId }) => window.orion?.stopAgentTurn?.(runId, { terminateBackground: true }))
      );
      await Promise.all(stoppedThreads.map((candidate) => disposeThreadRuntime(candidate.id)));
      for (const spawnId of pendingSpawnIds) {
        void window.orion?.reportSubagentResult?.({
          spawnId,
          ok: false,
          stopped: true,
          result: 'Subagent run was stopped by the parent agent.',
        });
      }
      report(true, `Stopped subagent ${targets.map(describe).join(', ')}.`);
    },
    [
      clearActiveRun,
      appendToThreadMessage,
      updateThreadMessage,
      updateThread,
      flushChunkBuffers,
      disposeThreadRuntime,
      markUntrackedRunStopped,
      cancelPendingSteersAndCompletions,
      clearPendingSubagentReports,
    ]
  );

  const stopSubagentsForRequestRef = useRef(stopSubagentsForRequest);
  useEffect(() => {
    stopSubagentsForRequestRef.current = stopSubagentsForRequest;
  }, [stopSubagentsForRequest]);

  useEffect(() => {
    if (!window.orion?.onSubagentStopRequest) return undefined;
    const unsubscribe = window.orion.onSubagentStopRequest((request) => {
      void stopSubagentsForRequestRef.current?.(request);
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

  // A spawned subthread reaching 'done' or 'error' (turn finished, failed to
  // start, or app-restart recovery) resolves the driver's blocked
  // spawn_subagent call with the child's final output. The persisted spawnId
  // is cleared after the first report — later runs on the subthread
  // (steer/queued follow-ups) fire more transitions, but main also ignores
  // unknown spawnIds.
  useEffect(() => {
    for (const thread of threads) {
      const spawnId = thread.spawnId;
      if (!spawnId) continue;
      if (thread.status !== 'done' && thread.status !== 'error') continue;
      updateThread(thread.id, { spawnId: undefined });
      const status = thread.status;
      reportingSubagentSpawnsRef.current.set(thread.id, spawnId);
      // A run that just ended has its transcript loaded; load it otherwise.
      void loadThreadMessages(thread.id).then((messages) => {
        // Stop/Delete removed this entry while the transcript was loading:
        // that path already sent `stopped: true`, so never send a late report.
        if (reportingSubagentSpawnsRef.current.get(thread.id) !== spawnId) return;
        reportingSubagentSpawnsRef.current.delete(thread.id);
        if (!messages) {
          // Never report an unreadable transcript as a finished run with no
          // output: the driver would act on a result that doesn't exist.
          void window.orion?.reportSubagentResult?.({
            spawnId,
            ok: false,
            result: `The subagent ${status === 'done' ? 'finished' : 'stopped'}, but Durango Code could not read its transcript to report the result. Read the subagent thread instead.`,
          });
          return;
        }
        const lastAgentMessage = [...messages]
          .reverse()
          .find((message) => message.role === 'agent' && (message.content.trim() || message.error));
        const output = subagentReportText(messages);
        void window.orion?.reportSubagentResult?.({
          spawnId,
          ok: status === 'done',
          childMessageCount: messages.length,
          result:
            status === 'done'
              ? output || '(no output)'
              : lastAgentMessage?.error || output || 'The subagent run failed.',
        });
      });
    }
  }, [threads, updateThread]);

  const continueThreadRef = useRef<string | null>(null);
  useEffect(() => {
    if (!modelPickerOpen) continueThreadRef.current = null;
  }, [modelPickerOpen]);
  const handleSelectAnotherModel = useCallback(
    (threadId: string) => {
      const state = useOrionStore.getState();
      if (state.selectedThreadId !== threadId) {
        selectThread(threadId);
      }
      const targetThread = findThread(state.threads, threadId);
      const targetProviderId = findAgentModel(agentModels, targetThread?.modelId ?? defaultAgentModelId)?.providerId;
      continueThreadRef.current = threadId;
      setModelSearch('');
      if (targetProviderId) setActiveProviderTab(targetProviderId);
      setModelPickerOpen(true);
    },
    [agentModels, selectThread]
  );

  // `/btw` — ask the agent a side question without interrupting the thread
  // (Claude Code, Codex and Antigravity). The question runs against a read-only FORK of
  // the thread's session, so it sees the full conversation context while leaving
  // the main session, transcript, thread status, and queued-message dispatch
  // untouched. Works mid-run: the fork reads whatever the session holds so far.
  const askBtwQuestion = useCallback(
    (
      threadId: string,
      question: string,
      requested?: Extract<RemoteBtwAction, { action: 'ask' }>,
      replyTo?: string
    ): { ok: boolean; error?: string } => {
      const state = useOrionStore.getState();
      const thread = findThread(state.threads, threadId);
      if (!thread || thread.remote || thread.subagent || thread.modelId === claudeCodeCliModelId) {
        return { ok: false, error: 'This thread cannot answer /btw on this machine.' };
      }
      const project = findProjectById(state, thread.projectId);
      if (!project) return { ok: false, error: 'Select a project for this thread first' };
      if (workspaceSetupThreadIdsRef.current.has(thread.id) || workspaceRemovalThreadIdsRef.current.has(thread.id)) {
        return { ok: false, error: 'This thread’s Durango workspace is not available' };
      }
      const workingDir = threadWorkingDir(thread, project);
      const previous = replyTo
        ? state.transcripts[threadId]?.btwExchanges?.find(item => item.id === replyTo)
        : undefined;
      if (replyTo && (!previous?.fork || previous.status === 'running')) {
        return { ok: false, error: 'This side conversation isn’t available for replies.' };
      }
      const modelId = previous?.fork?.modelId ?? requested?.modelId;
      const model = modelId
        ? agentModels.find((candidate) => candidate.id === modelId)
        : findAgentModel(agentModels, thread.modelId ?? defaultAgentModelId);
      if (!model || model.id === claudeCodeCliModelId) {
        return { ok: false, error: 'The selected model is unavailable for /btw on this machine.' };
      }
      // Picker edits on a mirror apply to the fork alone. Validate against
      // the host catalog and leave the real thread and its active run intact.
      const settings = requested
        ? { ...thread, ...(remoteAgentSettingsPatch(thread, model, requested) as Partial<Thread>) }
        : thread;
      if (model.providerId !== 'claude' && model.providerId !== 'antigravity' && model.providerId !== 'codex') {
        return {
          ok: false,
          error: '/btw requires a Codex, Claude or Antigravity thread.',
        };
      }
      const btwProviderId = model.providerId;
      if (normalizedProviderSettings[btwProviderId]?.enabled === false) {
        return { ok: false, error: `${model.providerLabel} is disabled` };
      }
      if (model.available === false) {
        return {
          ok: false,
          error: model.unavailableReason ?? `${model.label} is unavailable`,
        };
      }
      if (!window.orion?.runAgentTurn) {
        return { ok: false, error: 'Agent runtime is unavailable' };
      }

      const parentId = thread.agentSessionIds?.[btwProviderId];
      if (previous?.fork && (previous.fork.providerId !== btwProviderId || previous.fork.sessionId === parentId)) {
        return { ok: false, error: 'This side conversation no longer has a separate session.' };
      }
      const sessionId = previous?.fork?.sessionId ?? parentId;
      if (!sessionId || (!previous && btwProviderId === 'codex' && thread.pendingForkProviders?.includes('codex'))) {
        return {
          ok: false,
          error: `Wait for ${model.providerLabel} to start this thread before using /btw.`,
        };
      }
      if (!previous) {
        const activeRunId = activeRunsByThreadRef.current[threadId];
        const activeTracked = activeRunId ? activeRunMetaRef.current.get(activeRunId) : undefined;
        const latestRunMessage = loadedMessages(threadId)?.findLast(
          (message) => message.role === 'agent' && message.kind === 'agent-run'
        );
        const sessionCheck = validateBtwSessionContext({
          providerId: btwProviderId,
          hasActiveRun: Boolean(activeRunId),
          activeRunModelId: activeRunId
            ? resolveActiveRunModelId({
                trackedRunModelId: activeTracked?.modelId ?? runOutputMessages.current.get(activeRunId)?.modelId,
                threadModelId: thread.modelId,
              })
            : undefined,
          latestRunModelId: latestRunMessage?.modelId,
          findModel: (id) => findAgentModel(agentModels, id),
        });
        if (!sessionCheck.ok) {
          return sessionCheck;
        }
      }
      const prompt =
        'The user has a quick aside question about this session (asked via /btw). ' +
        'Answer it directly and concisely. Do not make any changes and do not treat ' +
        'it as a new task — this exchange is a side conversation that the main ' +
        'session will never see.\n\n' +
        question;

      // Persist any already-received main-turn text before recording the
      // anchor offset. Chunks that arrive after this point then sort below the
      // aside even though the main turn continues in the same message.
      flushChunkBuffers();
      const exchangeId = previous?.id ?? addBtwExchange(threadId, question);
      if (previous) updateBtwExchange(threadId, exchangeId, nextBtwTurn(previous, question));
      const runId = crypto.randomUUID();
      btwRuns.current.set(runId, { threadId, exchangeId, providerId: btwProviderId, modelId: model.id });
      if (!previous) pinThreadToBottom(threadId);

      const antigravityReasoningEffort =
        btwProviderId === 'antigravity'
          ? getEffectiveAntigravityReasoningEffort(model, legacyAntigravityEffortForThread(settings, model))
          : undefined;

      void window.orion
        .runAgentTurn({
          runId,
          threadId,
          projectPath: workingDir,
          // The thread's project (project_notes reads its notes by it, wherever the run's folder is).
          projectId: project.id,
          prompt,
          modelId: model.id,
          // Plan mode: the aside can read the repo but never mutate it.
          accessMode: 'read-only',
          resumeSessionId: sessionId,
          forkSession: Boolean(sessionId),
          // Asides run one-shot on a forked session; they must never reuse (or
          // replace) the thread's persistent provider session.
          aside: true,
          providerOptions: normalizedProviderSettings[btwProviderId]?.options,
          ...(btwProviderId === 'codex'
            ? {
                // A quick aside should not inherit opt-in long-running mode.
                codexReasoningEffort: getEffectiveCodexReasoningEffort(model,
                  settings.codexReasoningEffort === 'persistent' ? undefined : settings.codexReasoningEffort),
                codexServiceTier: settings.codexServiceTier ?? defaultCodexServiceTier,
              }
            : {}),
          ...(btwProviderId === 'claude'
            ? {
                claudeReasoningEffort: getEffectiveClaudeReasoningEffort(model, settings.claudeReasoningEffort),
                claudeContextWindow: getEffectiveClaudeContextWindow(
                  model,
                  settings.claudeContextWindow ?? defaultClaudeContextWindow
                ),
              }
            : {}),
          ...(btwProviderId === 'antigravity'
            ? {
                ...(antigravityReasoningEffort ? { antigravityReasoningEffort } : {}),
                ...(project.antigravityOverrides ? { antigravityProjectOverrides: project.antigravityOverrides } : {}),
                ...(thread.antigravityOverrides ? { antigravityThreadOverrides: thread.antigravityOverrides } : {}),
              }
            : {}),
        })
        .then((result) => {
          if (result.ok && result.runId) {
            if (result.runId !== runId) {
              const tracked = btwRuns.current.get(runId);
              btwRuns.current.delete(runId);
              if (tracked) btwRuns.current.set(result.runId, tracked);
            }
          } else {
            btwRuns.current.delete(runId);
            updateBtwExchange(threadId, exchangeId, {
              status: 'error',
              completedAt: new Date().toISOString(),
              error: result.error ?? 'The agent failed to start.',
            });
          }
        })
        .catch((error) => {
          if (!btwRuns.current.delete(runId)) return;
          updateBtwExchange(threadId, exchangeId, {
            status: 'error',
            completedAt: new Date().toISOString(),
            error: error instanceof Error ? error.message : 'The agent failed to start.',
          });
        });

      return { ok: true };
    },
    [agentModels, normalizedProviderSettings, addBtwExchange, flushChunkBuffers, pinThreadToBottom, updateBtwExchange]
  );

  // `/goal` — codex goal runs. The whole pursuit (codex auto-continues turns
  // until the goal completes, blocks, or hits budget) is one agent-run
  // message driven over `codex app-server`.
  const startGoalRunForThreadLoaded = useCallback(
    (
      threadId: string,
      rawText: string,
      goalAction: {
        action: 'set' | 'resume';
        objective?: string;
        tokenBudget?: number;
      }
    ): { ok: boolean; error?: string } => {
      const state = useOrionStore.getState();
      const thread = state.threads.find((t) => t.id === threadId);
      if (!thread) return { ok: false, error: 'Thread no longer exists' };
      const project = findProjectById(state, thread.projectId);
      if (!project) return { ok: false, error: 'Select a project for this thread first' };
      if (workspaceSetupThreadIdsRef.current.has(thread.id) || workspaceRemovalThreadIdsRef.current.has(thread.id)) {
        return { ok: false, error: 'This thread’s Durango workspace is not available' };
      }
      const workingDir = threadWorkingDir(thread, project);
      const model = findAgentModel(agentModels, thread.modelId ?? defaultAgentModelId);
      if (!model) return { ok: false, error: 'Select an agent model first' };
      if (model.providerId !== 'codex') {
        return { ok: false, error: '/goal is only available on Codex agents' };
      }
      if (normalizedProviderSettings.codex?.enabled === false) {
        return { ok: false, error: `${model.providerLabel} is disabled` };
      }
      if (model.available === false) {
        return {
          ok: false,
          error: model.unavailableReason ?? `${model.label} is unavailable`,
        };
      }
      if (!window.orion?.runAgentTurn) {
        return { ok: false, error: 'Agent runtime is unavailable' };
      }
      // startGoalRunForThread loaded and holds the transcript.
      const inheritedResumeContext = inheritedSubagentResumeContext(thread, loadedMessages(threadId) ?? [], 'codex');

      // Goal commands bypass the normal send flow, so seed the title here
      // from the objective before the first transcript messages are added.
      // Resuming a goal must preserve the thread's existing title.
      const titleSeed = getGoalTitleSeed(thread, goalAction);
      if (titleSeed) {
        const initialTitle = deriveTitle(titleSeed);
        const expectedTitle = isPlausibleTitle(initialTitle) ? initialTitle : thread.title;
        if (isPlausibleTitle(initialTitle)) {
          updateThread(threadId, { title: initialTitle });
        }
        void tryGenerateBetterTitle(
          threadId,
          titleSeed,
          resolveUtilityTurn(),
          workingDir,
          updateThread,
          expectedTitle,
          getStoredThreadTitle
        );
      }

      updateThread(threadId, { status: 'running' });
      stampBotThreadTurn(threadId, rawText);
      addMessageToThread(threadId, { role: 'user', content: rawText });
      const messageId = addMessageToThread(threadId, {
        role: 'agent',
        content: '',
        kind: 'agent-run',
        status: 'running',
        statusText: 'Pursuing the goal.',
        startedAt: new Date().toISOString(),
        activities: [],
        modelId: model.id,
      });
      const runId = crypto.randomUUID();
      const goalRunMeta: ActiveRunTracking = {
        threadId,
        modelId: model.id,
        dispatchModelId: model.id,
        steerSupported: providerFollowUpSupport[model.providerId]?.steer === true,
        isCodexGoal: true,
      };
      runOutputMessages.current.set(runId, { threadId, messageId, modelId: model.id });
      activeRunMetaRef.current.set(runId, goalRunMeta);
      setActiveRunsByThread((current) => ({ ...current, [threadId]: runId }));
      pinThreadToBottom(threadId);

      void window.orion
        .runAgentTurn({
          runId,
          threadId,
          projectPath: workingDir,
          // The thread's project (project_notes reads its notes by it, wherever the run's folder is).
          projectId: project.id,
          prompt: goalAction.objective || 'Resume the goal.',
          modelId: model.id,
          accessMode:
            thread.accessMode === 'auto'
              ? 'workspace-write'
              : (thread.accessMode ?? 'full-access'),
          ...(thread.mcpServerIds?.length ? { mcpServerIds: thread.mcpServerIds } : {}),
          resumeSessionId: thread.agentSessionIds?.codex,
          codexLastTurnId: thread.codexForkPoint?.sessionId === thread.agentSessionIds?.codex
            ? thread.codexForkPoint?.turnId : undefined,
          forkSession: Boolean(thread.agentSessionIds?.codex && thread.pendingForkProviders?.includes('codex')),
          providerOptions: normalizedProviderSettings.codex?.options,
          codexReasoningEffort: getEffectiveCodexReasoningEffort(model, thread.codexReasoningEffort),
          codexServiceTier: thread.codexServiceTier ?? defaultCodexServiceTier,
          // Goal runs do not consume the ordinary prompt field. Seed a fresh
          // app-server thread with the inherited child transcript without
          // folding that transcript into the persisted goal objective.
          ...(inheritedResumeContext ? { codexInitialContext: inheritedResumeContext } : {}),
          codexGoal: goalAction,
        })
        .then((result) => {
          if (!runOutputMessages.current.has(runId)) return;
          if (result.ok && result.runId) {
            if (result.runId !== runId) {
              runOutputMessages.current.delete(runId);
              runOutputMessages.current.set(result.runId, {
                threadId,
                messageId,
                modelId: model.id,
              });
              activeRunMetaRef.current.delete(runId);
              activeRunMetaRef.current.set(result.runId, goalRunMeta);
              setActiveRunsByThread((current) =>
                current[threadId] === runId ? { ...current, [threadId]: result.runId! } : current
              );
            }
          } else {
            runOutputMessages.current.delete(runId);
            clearActiveRun(runId);
            appendToThreadMessage(threadId, messageId, result.error ?? 'The agent failed to start.');
            updateThreadMessage(threadId, messageId, {
              status: 'error',
              completedAt: new Date().toISOString(),
              statusText: 'The agent failed to start.',
              error: result.error,
            });
            updateThread(threadId, { status: 'error' });
          }
        });

      return { ok: true };
    },
    [
      agentModels,
      normalizedProviderSettings,
      addMessageToThread,
      appendToThreadMessage,
      updateThread,
      updateThreadMessage,
      clearActiveRun,
      resolveUtilityTurn,
      stampBotThreadTurn,
    ]
  );

  // The run's context comes from the transcript: load it (and keep it
  // loaded) first, and refuse rather than run without it.
  const startGoalRunForThread = useCallback(
    async (threadId: string, rawText: string, goalAction: Parameters<typeof startGoalRunForThreadLoaded>[2]): Promise<{ ok: boolean; error?: string }> => {
      const release = holdThreadTranscript(threadId);
      try {
        if (!(await loadThreadMessages(threadId)) && findThread(useOrionStore.getState().threads, threadId)) {
          return { ok: false, error: TRANSCRIPT_UNAVAILABLE_ERROR };
        }
        return startGoalRunForThreadLoaded(threadId, rawText, goalAction);
      } finally {
        release();
      }
    },
    [startGoalRunForThreadLoaded]
  );

  // `/review` — Codex's dedicated reviewer, run inline on the current native
  // Codex session so it can see the conversation that led to the changes.
  const startReviewForThreadLoaded = useCallback(
    (
      threadId: string,
      rawText: string,
      review: {
        mode: 'uncommitted' | 'base' | 'commit' | 'custom';
        base?: string;
        commit?: string;
        instructions?: string;
      },
      botTurnTrigger?: { trigger: 'person' | 'ship_button' | 'external'; changeId?: string; surface?: string } | null
    ): { ok: boolean; error?: string } => {
      const state = useOrionStore.getState();
      const thread = state.threads.find((t) => t.id === threadId);
      // The transcript before this review's own messages (its review context).
      // startReviewForThread loaded and holds the transcript.
      const priorMessages = loadedMessages(threadId) ?? [];
      if (!thread) return { ok: false, error: 'Thread no longer exists' };
      const project = findProjectById(state, thread.projectId);
      if (!project) return { ok: false, error: 'Select a project for this thread first' };
      if (workspaceSetupThreadIdsRef.current.has(thread.id) || workspaceRemovalThreadIdsRef.current.has(thread.id)) {
        return { ok: false, error: 'This thread’s Durango workspace is not available' };
      }
      const workingDir = threadWorkingDir(thread, project);
      const model = findAgentModel(agentModels, thread.modelId ?? defaultAgentModelId);
      if (!model) return { ok: false, error: 'Select an agent model first' };
      if (model.providerId !== 'codex') {
        return {
          ok: false,
          error: '/review is only available on Codex agents',
        };
      }
      if (normalizedProviderSettings.codex?.enabled === false) {
        return { ok: false, error: `${model.providerLabel} is disabled` };
      }
      if (model.available === false) {
        return {
          ok: false,
          error: model.unavailableReason ?? `${model.label} is unavailable`,
        };
      }
      if (!window.orion?.runAgentTurn) {
        return { ok: false, error: 'Agent runtime is unavailable' };
      }

      const reviewLabel =
        review.mode === 'base'
          ? `Code review against ${review.base}`
          : review.mode === 'commit'
            ? `Code review of commit ${review.commit}`
            : review.mode === 'custom'
              ? 'Code review (custom instructions)'
              : 'Code review (uncommitted changes)';

      // Codex titles review threads "Review Changes" — mirror that rather
      // than leaving the default timestamp title in the sidebar. The /review
      // path never reaches the normal send flow that seeds thread titles.
      if (isDefaultTitle(thread.title)) {
        updateThread(threadId, { title: 'Review Changes' });
      }

      updateThread(threadId, { status: 'running' });
      stampBotThreadTurn(threadId, rawText, botTurnTrigger);
      addMessageToThread(threadId, { role: 'user', content: rawText });
      const messageId = addMessageToThread(threadId, {
        role: 'agent',
        content: '',
        kind: 'agent-run',
        status: 'running',
        statusText: 'Reviewing changes.',
        steerDisabled: true,
        startedAt: new Date().toISOString(),
        activities: [],
        modelId: model.id,
      });
      const runId = crypto.randomUUID();
      const reviewRunMeta: ActiveRunTracking = {
        threadId,
        modelId: model.id,
        dispatchModelId: model.id,
        steerSupported: false,
      };
      runOutputMessages.current.set(runId, { threadId, messageId, modelId: model.id });
      activeRunMetaRef.current.set(runId, reviewRunMeta);
      setActiveRunsByThread((current) => ({ ...current, [threadId]: runId }));
      pinThreadToBottom(threadId);

      void window.orion
        .runAgentTurn({
          runId,
          threadId,
          projectPath: workingDir,
          // The thread's project (project_notes reads its notes by it, wherever the run's folder is).
          projectId: project.id,
          prompt: review.instructions || reviewLabel,
          modelId: model.id,
          accessMode:
            thread.accessMode === 'auto'
              ? 'workspace-write'
              : (thread.accessMode ?? 'full-access'),
          resumeSessionId: thread.agentSessionIds?.codex,
          codexLastTurnId: thread.codexForkPoint?.sessionId === thread.agentSessionIds?.codex
            ? thread.codexForkPoint?.turnId : undefined,
          forkSession: Boolean(thread.agentSessionIds?.codex && thread.pendingForkProviders?.includes('codex')),
          providerOptions: normalizedProviderSettings.codex?.options,
          codexReasoningEffort: getEffectiveCodexReasoningEffort(model, thread.codexReasoningEffort),
          codexServiceTier: thread.codexServiceTier ?? defaultCodexServiceTier,
          codexReview: {
            ...review,
            threadContext: buildReviewThreadContext(thread, priorMessages),
          },
        })
        .then((result) => {
          if (!runOutputMessages.current.has(runId)) return;
          if (result.ok && result.runId) {
            if (result.runId !== runId) {
              runOutputMessages.current.delete(runId);
              runOutputMessages.current.set(result.runId, {
                threadId,
                messageId,
                modelId: model.id,
              });
              activeRunMetaRef.current.delete(runId);
              activeRunMetaRef.current.set(result.runId, reviewRunMeta);
              setActiveRunsByThread((current) =>
                current[threadId] === runId ? { ...current, [threadId]: result.runId! } : current
              );
            }
          } else {
            runOutputMessages.current.delete(runId);
            clearActiveRun(runId);
            appendToThreadMessage(threadId, messageId, result.error ?? 'The review failed to start.');
            updateThreadMessage(threadId, messageId, {
              status: 'error',
              completedAt: new Date().toISOString(),
              statusText: 'The review failed to start.',
              error: result.error,
            });
            updateThread(threadId, { status: 'error' });
          }
        });

      return { ok: true };
    },
    [
      agentModels,
      normalizedProviderSettings,
      addMessageToThread,
      appendToThreadMessage,
      updateThread,
      updateThreadMessage,
      clearActiveRun,
      stampBotThreadTurn,
    ]
  );

  // The run's context comes from the transcript: load it (and keep it
  // loaded) first, and refuse rather than run without it.
  const startReviewForThread = useCallback(
    async (
      threadId: string,
      rawText: string,
      review: Parameters<typeof startReviewForThreadLoaded>[2],
      botTurnTrigger?: Parameters<typeof startReviewForThreadLoaded>[3]
    ): Promise<{ ok: boolean; error?: string }> => {
      const release = holdThreadTranscript(threadId);
      try {
        if (!(await loadThreadMessages(threadId)) && findThread(useOrionStore.getState().threads, threadId)) {
          return { ok: false, error: TRANSCRIPT_UNAVAILABLE_ERROR };
        }
        return startReviewForThreadLoaded(threadId, rawText, review, botTurnTrigger);
      } finally {
        release();
      }
    },
    [startReviewForThreadLoaded]
  );

  const sendRemoteBtw = useCallback(async (thread: Thread, action: RemoteBtwAction) => {
    const remote = thread.remote;
    if (!remote?.threadId) return { ok: false, error: 'Start a turn on that machine before using /btw.' };
    if (!window.orion?.remoteBtw) return { ok: false, error: 'Remote /btw is unavailable in this build.' };
    try {
      const result = await window.orion.remoteBtw({ machineId: remote.machineId, threadId: remote.threadId, ...action });
      if (result.ok) remoteThreadSyncRef.current?.refreshSoon(thread.id, { immediate: true });
      return result;
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Remote /btw failed.' };
    }
  }, []);

  const continueBtw = useCallback(async (threadId: string, exchangeId: string, question?: string) => {
    const thread = findThread(useOrionStore.getState().threads, threadId);
    if (!thread) return false;
    try {
      if (thread.remote) {
        const result = await sendRemoteBtw(thread, question
          ? { action: 'reply', exchangeId, question }
          : { action: 'branch', exchangeId });
        if (!result.ok) throw new Error(result.error);
        if (!question && 'threadId' in result && result.threadId) {
          const machineId = thread.remote.machineId;
          // The host may still be committing the new transcript to its listing.
          for (const delay of [0, 350, 1000, 2000]) {
            if (delay) await new Promise(resolve => setTimeout(resolve, delay));
            await remoteThreadSyncRef.current?.listMachine(machineId);
            const mirror = useOrionStore.getState().threads.find(candidate =>
              candidate.remote?.machineId === machineId && candidate.remote.threadId === result.threadId);
            if (mirror) {
              selectThread(mirror.id);
              return true;
            }
          }
          toast.info('Thread created on ' + thread.remote.machineName + '. It will appear when the sidebar syncs.');
        }
      } else if (question) {
        const result = askBtwQuestion(threadId, question, undefined, exchangeId);
        if (!result.ok) throw new Error(result.error);
      } else if (!(await branchThread(threadId, { btwId: exchangeId }))) {
        throw new Error('The side conversation is unavailable.');
      }
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not continue this side conversation.');
      return false;
    }
  }, [askBtwQuestion, branchThread, selectThread, sendRemoteBtw]);

  // Dismissing a still-running aside also kills its forked run.
  const dismissBtwExchange = useCallback(
    (threadId: string, exchangeId: string) => {
      const thread = findThread(useOrionStore.getState().threads, threadId);
      if (thread?.remote) {
        void sendRemoteBtw(thread, { action: 'dismiss', exchangeId }).then((result) => {
          if (!result.ok) toast.error(result.error);
        });
        return;
      }
      for (const [runId, tracked] of btwRuns.current) {
        if (tracked.threadId === threadId && tracked.exchangeId === exchangeId) {
          btwRuns.current.delete(runId);
          void window.orion?.stopAgentTurn?.(runId);
        }
      }
      btwChunkBuffers.dropMessage(threadId, exchangeId);
      removeBtwExchange(threadId, exchangeId);
    },
    [btwChunkBuffers, removeBtwExchange, sendRemoteBtw]
  );

  // Queued follow-ups dispatch as soon as their thread has no run in flight —
  // after a turn finishes (done or error) and after app-restart recovery. Each
  // dispatch resumes the provider session, so the agent keeps its context.
  // One that can't start goes back to the front of its queue (never lost) and
  // the error is shown as a toast: the transcript may be what failed to load.
  // That thread's queue then waits a while before trying again.
  const queueRetryAfterRef = useRef(new Map<string, number>());
  const [queueRetryTick, setQueueRetryTick] = useState(0);
  // Remote threads with a "Steer now" on its way to their machine (count per
  // thread): their queue waits, so it can't overtake the steer.
  const pendingRemoteSteersRef = useRef(new Map<string, number>());
  useEffect(() => {
    for (const thread of threads) {
      const next = thread.queuedMessages?.[0];
      // Explicit follow-ups take priority. Completions wait for the host to be idle
      // and share the same start reservation and retry delay.
      const completions = !thread.remote && !next ? thread.pendingActionCompletions : undefined;
      if ((!next && !completions?.length) || thread.queuePaused || next?.deliveryUnconfirmed) continue;
      // The queue may have been edited between rendering and this effect.
      const live = findThread(useOrionStore.getState().threads, thread.id);
      if (!live || live.queuedMessages?.[0] !== next || live.queuePaused) continue;
      if (
        live.status === 'running' ||
        activeRunsByThread[thread.id] ||
        pendingTurnStartsRef.current.has(thread.id) ||
        pendingRemoteSteersRef.current.has(thread.id)
      ) {
        continue;
      }
      if ((queueRetryAfterRef.current.get(thread.id) ?? 0) > Date.now()) continue;
      queueRetryAfterRef.current.delete(thread.id);
      const retryLater = (message: string) => {
        queueRetryAfterRef.current.set(thread.id, Date.now() + QUEUE_RETRY_DELAY_MS);
        window.setTimeout(() => setQueueRetryTick((tick) => tick + 1), QUEUE_RETRY_DELAY_MS);
        toast.error(message);
      };
      if (!next) {
        if (!completions?.length) continue;
        void deliverActionCompletions(
          completions,
          () => findThread(useOrionStore.getState().threads, thread.id)?.pendingActionCompletions,
          (prompt, options) =>
            startTurnForThread(thread.id, prompt, [], undefined, undefined, undefined, undefined, null, options),
          (remaining) => updateThread(thread.id, { pendingActionCompletions: remaining }),
          (error) => retryLater(`Could not deliver the completed action in "${thread.title}": ${error}`)
        );
        continue;
      }
      removeQueuedThreadMessage(thread.id, next.id);
      const putBack = (error: string) => {
        const current = findThread(useOrionStore.getState().threads, thread.id);
        if (!current) return;
        if (!current.queuedMessages?.some((queued) => queued.id === next.id)) {
          updateThread(thread.id, { queuedMessages: [next, ...(current.queuedMessages ?? [])] });
        }
        retryLater(`Could not send the queued message in "${current.title}": ${error}`);
      };
      const isLegacySubagentReport =
        next.continuation === true && !thread.remote && isLegacySubagentReportText(next.text);
      if (next.continuation) continuationTurnsRef.current.add(thread.id);
      void startTurnForThread(
        thread.id,
        next.text,
        next.attachments ?? [],
        undefined,
        undefined,
        undefined,
        undefined,
        isLegacySubagentReport ? null : undefined,
        isLegacySubagentReport
          ? {
              omitUserMessage: true,
              continuation: true,
              preserveRemoteHop: true,
              initialActivities: [legacySubagentReportActivity(next.id, next.text)],
              initialStatusText: 'Continuing with subagent report.',
              subagentReports: [
                {
                  spawnId: `legacy-${next.id}`,
                  childThreadId: '',
                  title: 'Background subagent',
                  model: '',
                  ok: true,
                  result: next.text,
                },
              ],
            }
          : next.continuation
            ? { continuation: true, preserveRemoteHop: true }
            : { queuedMessageId: next.id, questionAnswers: next.questionAnswers }
      )
        .then(
          (result) => {
            if (result.ok === false) putBack(('error' in result && result.error) || 'the agent turn could not start');
          },
          (error) => putBack(error instanceof Error ? error.message : String(error))
        )
        .finally(() => continuationTurnsRef.current.delete(thread.id));
    }
  }, [threads, activeRunsByThread, removeQueuedThreadMessage, startTurnForThread, updateThread, queueRetryTick]);

  // Background subagent reports the driver never collected with
  // wait_subagents (main/background-subagents.js) wake it once its turn has
  // ended: they stay in main until acknowledged after turn startup (surviving
  // renderer reloads) and start a silent continuation turn with each report
  // recorded inside the run's work log instead of as a user prompt bubble.
  const [subagentReportsTick, setSubagentReportsTick] = useState(0);
  useEffect(() => {
    let active = true;
    const unsubscribe = window.orion?.onSubagentReportsReady?.(({ threadId }) => {
      subagentReportThreadsRef.current.add(threadId);
      setSubagentReportsTick((tick) => tick + 1);
    });
    // Pick up any finished uncollected reports already waiting in main (e.g.
    // after a renderer reload while a user turn or retry backoff was active).
    void window.orion?.listSubagentReportThreads?.().then((result) => {
      if (!active || !Array.isArray(result?.threadIds) || result.threadIds.length === 0) return;
      for (const threadId of result.threadIds) subagentReportThreadsRef.current.add(threadId);
      setSubagentReportsTick((tick) => tick + 1);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);
  useEffect(() => {
    // Wait until the persisted thread list has hydrated so recovered thread ids
    // from listSubagentReportThreads() are never pruned against an empty store.
    if (!storeHydrated) return;
    for (const threadId of [...subagentReportThreadsRef.current]) {
      const thread = findThread(threads, threadId);
      if (!thread || thread.remote) {
        subagentReportThreadsRef.current.delete(threadId);
        subagentReportRetryAfterRef.current.delete(threadId);
        continue;
      }
      if (takingSubagentReportsRef.current.has(threadId)) continue;
      if (
        thread.status === 'running' ||
        activeRunsByThread[threadId] ||
        pendingTurnStartsRef.current.has(threadId) ||
        pendingRemoteSteersRef.current.has(threadId) ||
        (thread.queuedMessages?.length ?? 0) > 0
      ) {
        continue;
      }
      if ((subagentReportRetryAfterRef.current.get(threadId) ?? 0) > Date.now()) continue;
      subagentReportRetryAfterRef.current.delete(threadId);
      const generation = subagentReportGenerationRef.current.get(threadId) ?? 0;
      const isCancelled = () => (subagentReportGenerationRef.current.get(threadId) ?? 0) !== generation;
      takingSubagentReportsRef.current.add(threadId);

      void (async () => {
        const scheduleBackoff = (error: string) => {
          if (isCancelled()) return;
          const current = findThread(useOrionStore.getState().threads, threadId);
          if (!current || current.remote) return;
          subagentReportThreadsRef.current.add(threadId);
          subagentReportRetryAfterRef.current.set(threadId, Date.now() + QUEUE_RETRY_DELAY_MS);
          window.setTimeout(() => setSubagentReportsTick((tick) => tick + 1), QUEUE_RETRY_DELAY_MS);
          toast.error(`Could not deliver subagent report in "${current.title}": ${error}`);
        };
        try {
          // Non-destructive read: entries stay in main until acknowledged
          // after provider startup settles (or discarded on Stop/Delete).
          const peeked = await window.orion?.peekSubagentReports?.(threadId);
          const reports = Array.isArray(peeked?.reports) ? peeked.reports : [];
          if (isCancelled()) return;
          if (reports.length === 0) {
            subagentReportThreadsRef.current.delete(threadId);
            return;
          }
          const liveThread = findThread(useOrionStore.getState().threads, threadId);
          if (!liveThread || liveThread.remote) {
            subagentReportThreadsRef.current.delete(threadId);
            return;
          }
          if (
            liveThread.status === 'running' ||
            activeRunsByThreadRef.current[threadId] ||
            pendingTurnStartsRef.current.has(threadId) ||
            pendingRemoteSteersRef.current.has(threadId) ||
            (liveThread.queuedMessages?.length ?? 0) > 0
          ) {
            return;
          }
          const prompt = subagentReportsMessage(reports);
          const activities = subagentReportActivities(reports);
          const start = await startTurnForThread(
            threadId,
            prompt,
            [],
            undefined,
            undefined,
            undefined,
            undefined,
            null,
            {
              omitUserMessage: true,
              continuation: true,
              preserveRemoteHop: true,
              initialActivities: activities,
              initialStatusText:
                reports.length === 1
                  ? 'Continuing with subagent report.'
                  : `Continuing with ${reports.length} subagent reports.`,
              subagentReports: reports,
              shouldCancel: isCancelled,
            }
          );
          if (isCancelled()) return;
          if (start.ok === false) {
            scheduleBackoff(('error' in start && start.error) || 'the agent turn could not start');
            return;
          }
          // Wait for Electron startup to settle before acknowledging: if
          // startup failed, flush the persisted transcript first so the
          // retryable error message (and its subagentReports metadata) is
          // durable on disk before main drops the pending report.
          const startupResult = await start.startup;
          if (isCancelled()) return;
          if (!startupResult?.ok) {
            const saved = await flushOrionThreadsSave();
            if (!saved) {
              scheduleBackoff('could not save the failed delivery before acknowledging');
              return;
            }
          }
          await window.orion?.ackSubagentReports?.({
            threadId,
            spawnIds: reports.map((entry) => entry.spawnId),
          });
          // Re-check main in case another subagent finished during startup.
          const remaining = await window.orion?.peekSubagentReports?.(threadId);
          if (!Array.isArray(remaining?.reports) || remaining.reports.length === 0) {
            subagentReportThreadsRef.current.delete(threadId);
          }
        } catch (error) {
          scheduleBackoff(error instanceof Error ? error.message : String(error));
        } finally {
          takingSubagentReportsRef.current.delete(threadId);
          const backingOff = (subagentReportRetryAfterRef.current.get(threadId) ?? 0) > Date.now();
          if (!backingOff && subagentReportThreadsRef.current.has(threadId)) {
            setSubagentReportsTick((tick) => tick + 1);
          }
        }
      })();
    }
  }, [storeHydrated, threads, activeRunsByThread, startTurnForThread, subagentReportsTick]);

  // Goal pause/clear is an intentional cancellation, so detach the live run
  // before stopping its app-server. Otherwise the SIGTERM tail can race back
  // through the normal error handler and turn a successful pause into a
  // failed transcript entry.
  const stopTrackedGoalRun = async (runId: string, statusText: string) => {
    const tracked = runOutputMessages.current.get(runId);
    if (tracked) cancelPendingSteersAndCompletions([tracked.threadId]);
    runOutputMessages.current.delete(runId);
    clearActiveRun(runId);
    flushChunkBuffers();
    if (tracked) {
      void preserveRunImages(tracked.threadId, tracked.messageId);
      updateThreadMessage(tracked.threadId, tracked.messageId, {
        status: 'stopped',
        completedAt: new Date().toISOString(),
        statusText,
      });
      updateThread(tracked.threadId, { status: 'idle' });
    }
    return (await window.orion?.stopAgentTurn?.(runId)) ?? false;
  };

  // `/goal <objective> [budget:500k]` sets (or replaces) the codex goal and
  // starts pursuing it; `/goal pause|resume|clear|status` manage it. Stop on
  // a goal run pauses the goal, so pause and Stop are the same gesture.
  const handleGoalCommand = async (promptText: string, rest: string) => {
    if (!selectedThreadId || !selectedThread) return;
    const state = useOrionStore.getState();
    const model = findAgentModel(agentModels, selectedThread.modelId ?? defaultAgentModelId);
    const goal = selectedThread.goal;
    const sessionId = selectedThread.agentSessionIds?.codex;
    const currentActiveRunId = activeRunsByThreadRef.current[selectedThreadId] ?? activeRunsByThread[selectedThreadId];
    const currentActiveMeta = currentActiveRunId
      ? activeRunMetaRef.current.get(currentActiveRunId)
      : undefined;
    const liveGoalRunId = activeCodexGoalRunId(currentActiveRunId, currentActiveMeta);
    const sub = rest.toLowerCase();
    const isManageExisting =
      (!rest || sub === 'status' || sub === 'pause' || sub === 'clear') &&
      (Boolean(goal) || Boolean(liveGoalRunId));
    if (model?.providerId !== 'codex' && !isManageExisting) {
      toast.error('/goal is only available on Codex agents');
      return;
    }
    const project = findProjectById(state, selectedThread.projectId);
    const workingDir = project ? threadWorkingDir(selectedThread, project) : null;
    const finishInput = () => {
      composerDraft.setText('');
    };

    if (!rest || sub === 'status') {
      if (!goal && !sessionId) {
        toast.error('No goal on this thread yet — set one with “/goal <objective>”.');
        return;
      }
      if (sessionId && workingDir && window.orion?.codexGoalCommand) {
        void window.orion
          .codexGoalCommand({
            sessionId,
            threadId: selectedThreadId,
            projectPath: workingDir,
            action: 'get',
          })
          .then((result) => {
            if (result.ok) updateThread(selectedThreadId, { goal: result.goal ?? null });
            const latest = result.ok ? result.goal : goal;
            if (latest) toast.success(goalSummaryLine(latest));
            else toast.error(result.ok ? 'No goal on this thread.' : (result.error ?? 'Could not read the goal.'));
          });
      } else if (goal) {
        toast.success(goalSummaryLine(goal));
      } else {
        toast.error('No goal on this thread.');
      }
      finishInput();
      return;
    }

    if (sub === 'pause') {
      if (!goal || goal.status !== 'active') {
        toast.error('No active goal to pause.');
        return;
      }
      if (liveGoalRunId) {
        // Stopping the goal run pauses the goal (main records it in codex).
        void stopTrackedGoalRun(liveGoalRunId, 'Goal paused.').then((stopped) => {
          if (!stopped) {
            toast.error('Could not stop the live goal run.');
            return;
          }
          // The main-process goal event normally installed the authoritative
          // paused state while stopAgentTurn was awaiting the app-server. Use
          // a local fallback only if that event did not arrive.
          const latest = useOrionStore.getState().threads.find((thread) => thread.id === selectedThreadId)?.goal;
          if (latest?.status === 'active') {
            updateThread(selectedThreadId, {
              goal: { ...latest, status: 'paused' },
            });
          }
          toast.success('Goal paused.');
        });
      } else if (sessionId && workingDir && window.orion?.codexGoalCommand) {
        void window.orion
          .codexGoalCommand({
            sessionId,
            threadId: selectedThreadId,
            projectPath: workingDir,
            action: 'pause',
          })
          .then((result) => {
            if (result.ok) {
              updateThread(selectedThreadId, {
                goal: result.goal ?? { ...goal, status: 'paused' },
              });
              toast.success('Goal paused.');
            } else {
              toast.error(result.error ?? 'Could not pause the goal.');
            }
          });
      }
      finishInput();
      return;
    }

    if (sub === 'clear') {
      if (!goal) {
        toast.error('No goal to clear.');
        return;
      }
      const clearGoal = () => {
        if (sessionId && workingDir && window.orion?.codexGoalCommand) {
          void window.orion
            .codexGoalCommand({
              sessionId,
              threadId: selectedThreadId,
              projectPath: workingDir,
              action: 'clear',
            })
            .then((result) => {
              if (result.ok) {
                updateThread(selectedThreadId, { goal: null });
                toast.success('Goal cleared.');
              } else {
                toast.error(result.error ?? 'Could not clear the goal.');
              }
            });
        } else {
          updateThread(selectedThreadId, { goal: null });
        }
      };
      if (liveGoalRunId) {
        void stopTrackedGoalRun(liveGoalRunId, 'Goal stopped.').then((stopped) => {
          if (!stopped) {
            toast.error('Could not stop the live goal run.');
            return;
          }
          // Let the killed app-server release the thread before a short-lived
          // goal-op process resumes it to clear the persisted goal.
          setTimeout(clearGoal, 500);
        });
      } else {
        clearGoal();
      }
      finishInput();
      return;
    }

    if (sub === 'resume') {
      if (!goal) {
        toast.error('No goal to resume — set one with “/goal <objective>”.');
        return;
      }
      if (isSending) {
        toast.error('A run is already in flight on this thread.');
        return;
      }
      await startFromComposer(selectedThreadId, promptText, () =>
        startGoalRunForThread(selectedThreadId, promptText, { action: 'resume' })
      );
      return;
    }

    // New objective. Optional trailing "budget:500k" / "budget:2m" caps tokens.
    if (isSending) {
      toast.error('Stop or finish the current run before setting a goal.');
      return;
    }
    let objective = rest;
    let tokenBudget: number | undefined;
    const budgetMatch = rest.match(/(?:^|\s)budget[:=]\s*(\d+(?:\.\d+)?)\s*([km])?\s*$/i);
    if (budgetMatch) {
      const value = parseFloat(budgetMatch[1]);
      const unit = (budgetMatch[2] ?? '').toLowerCase();
      tokenBudget = Math.round(value * (unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1));
      objective = rest.slice(0, budgetMatch.index).trim();
    }
    if (!objective) {
      toast.error('Describe the goal, e.g. “/goal get all tests passing budget:500k”.');
      return;
    }
    await startFromComposer(selectedThreadId, promptText, () =>
      startGoalRunForThread(selectedThreadId, promptText, {
        action: 'set',
        objective,
        ...(tokenBudget ? { tokenBudget } : {}),
      })
    );
  };

  // `/review` → codex reviewer. Bare = uncommitted changes; `base <branch>`,
  // `commit <sha>`, anything else = custom instructions (codex's own modes).
  const dispatchReview = async (
    rawText: string,
    review: {
      mode: 'uncommitted' | 'base' | 'commit' | 'custom';
      base?: string;
      commit?: string;
      instructions?: string;
    }
  ) => {
    if (!selectedThreadId) return;
    // On another machine, that machine parses /review itself.
    if (selectedThread?.remote) {
      await sendMessage(rawText);
      return;
    }
    if (isSending) {
      toast.error('Wait for the current run to finish before starting a review.');
      return;
    }
    await startFromComposer(selectedThreadId, rawText, () => startReviewForThread(selectedThreadId, rawText, review));
  };

  // A composer command that starts a run (/goal, /review) may wait on the
  // thread's transcript. Like a send, it takes the command out of the composer
  // and marks the thread starting first — so a second Enter can't start it
  // again, and whatever the user types meanwhile (or another thread's draft)
  // is never what gets cleared — and puts the command back on its own thread
  // if the run doesn't start.
  const startFromComposer = async (
    threadId: string,
    commandText: string,
    start: () => Promise<{ ok: boolean; error?: string }>
  ) => {
    composerDraft.setText('');
    composerDraft.setStarting(threadId, true);
    let result: { ok: boolean; error?: string };
    try {
      result = await start();
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : 'The run could not start' };
    } finally {
      composerDraft.setStarting(threadId, false);
    }
    if (!result.ok) {
      restoreComposerDraft(threadId, commandText, []);
      toast.error(result.error);
      return false;
    }
    composerDraft.flush();
    return true;
  };

  const handleReviewCommand = (promptText: string) => {
    if (!selectedThread) return;
    const model = findAgentModel(agentModels, selectedThread.modelId ?? defaultAgentModelId);
    if (model?.providerId !== 'codex') {
      toast.error('/review is only available on Codex agents');
      return;
    }
    const parsed = parseCodexReviewCommand(promptText);
    if (!parsed) return;
    if ('error' in parsed && parsed.error !== undefined) {
      toast.error(parsed.error);
      return;
    }
    void dispatchReview(promptText, parsed.review);
  };

  // Async delivery can outlive the originating thread selection. Restore a
  // failed submission to that thread's draft rather than overwriting whatever
  // the user is currently composing elsewhere.
  const restoreComposerDraft = (threadId: string, promptText: string, attachments: FileAttachment[]) => {
    composerDraft.updateThreadDraft(threadId, (draft) => ({
      text: [promptText, draft.text].filter(Boolean).join('\n\n'),
      attachments: [...attachments, ...draft.attachments],
    }));
  };

  // Threads that run on another machine (remote control, Thread.remote): the
  // mirror of their transcript is kept current here, and their turns start
  // there instead of in a local agent run.
  const remoteThreadSync = useRemoteThreadSync({
    enabled: remoteControlSettings.enabled,
    threads,
    openThreadIds: paneThreadIds.length > 0 ? paneThreadIds : selectedThreadId ? [selectedThreadId] : EMPTY_THREAD_IDS,
    machines: remoteMachines,
  });
  remoteThreadSyncRef.current = remoteThreadSync;

  /**
   * Start a turn of a thread on its machine: the first one finds (or clones)
   * the project there and creates the thread there; later ones continue it.
   * The prompt shows in the mirror at once; the other machine's copy replaces
   * the mirror as soon as it has the turn.
   */
  const startRemoteTurn = async (
    threadId: string,
    promptText: string,
    attachments: FileAttachment[] = []
  ): Promise<{ ok: boolean; error?: string; cancelled?: boolean }> => {
    const state = useOrionStore.getState();
    const thread = state.threads.find((candidate) => candidate.id === threadId);
    const remote = thread?.remote;
    if (!thread || !remote) return { ok: false, error: 'This thread does not run on another machine.' };
    if (!window.orion?.remoteRunTurn || !window.orion.remoteResolveProject) {
      return { ok: false, error: 'Remote control is unavailable in this build.' };
    }
    const unsupported = remoteThreadRunError(thread.modelId);
    if (unsupported) return { ok: false, error: unsupported };
    // One start at a time: the queued-message effect must not send the next
    // follow-up before this turn shows as running.
    if (pendingTurnStartsRef.current.has(threadId)) return { ok: false, error: 'This thread is already starting a turn.' };
    pendingTurnStartsRef.current.add(threadId);
    stopRemoteAfterStartRef.current.delete(threadId);
    if (!promptText && attachments.length === 0) {
      pendingTurnStartsRef.current.delete(threadId);
      return { ok: false, error: 'Type a message first' };
    }
    const turnAttachments = [...attachments];
    const turnPrompt = promptText;
    const agentModel = findAgentModel(agentModelsRef.current, thread.modelId);
    const userMessageId = addMessageToThread(threadId, {
      role: 'user',
      content: turnPrompt,
      ...(turnAttachments.length > 0 ? { attachments: turnAttachments } : {}),
    });
    const derivedTitle = isDefaultTitle(thread.title) && promptText ? deriveTitle(promptText) : null;
    if (derivedTitle && isPlausibleTitle(derivedTitle)) updateThread(threadId, { title: derivedTitle });
    // Working from the moment it is sent, like a local turn: reaching that
    // machine and starting the agent there takes a few round trips. Refreshes
    // of that machine's copy that predate the turn are ignored meanwhile.
    const statusBefore = thread.status;
    updateThread(threadId, { status: 'running' });
    remoteThreadSync.clearStarted(threadId);
    remoteThreadSync.markStarted(threadId);
    // The host thread id told early (turnClaimed), for a thread new there.
    let claimedHostThreadId: string | null = null;
    // A start that fails leaves the thread as it was: no prompt, its old title
    // and status.
    const dropUserMessage = () => {
      const store = useOrionStore.getState();
      store.updateThreadTranscript(threadId, (transcript) => ({
        ...transcript,
        messages: transcript.messages.filter((message) => message.id !== userMessageId),
      }));
      const current = store.threads.find((candidate) => candidate.id === threadId);
      if (derivedTitle && current?.title === derivedTitle) {
        updateThread(threadId, { title: thread.title });
      }
      if (current?.status === 'running') updateThread(threadId, { status: statusBefore === 'running' ? 'idle' : statusBefore });
      // That machine drops a new thread whose turn failed to start.
      if (claimedHostThreadId && current?.remote?.threadId === claimedHostThreadId) {
        updateThread(threadId, { remote: { ...current.remote, threadId: undefined } });
      }
      stopRemoteAfterStartRef.current.delete(threadId);
      remoteThreadSync.clearStarted(threadId);
    };
    let unsubscribeClaim: (() => void) | undefined;
    try {
      // Wait for any in-flight remote Stop on this thread to finish on the host
      // before sending a new turn, so the host doesn't reject it as still running.
      const pendingStop = stoppingRemoteThreadsRef.current.get(threadId);
      if (pendingStop) {
        await pendingStop;
        if (stopRemoteAfterStartRef.current.delete(threadId)) {
          dropUserMessage();
          return { ok: false, error: 'Cancelled.' };
        }
      }
      // @-mentioned threads: that machine reads its own (the mention is
      // pointed at its id there); this machine's and other machines' threads
      // can't be read there, so their newest page goes along as context.
      let hostPrompt = turnPrompt;
      let mentionContext: string | undefined;
      const mentioned = promptText ? parseThreadMentions(promptText, state.threads, threadId) : [];
      const readHere: typeof mentioned = [];
      for (const mention of mentioned) {
        const hostThreadId =
          mention.thread.remote?.machineId === remote.machineId ? mention.thread.remote.threadId : undefined;
        if (hostThreadId) hostPrompt = retargetThreadMention(hostPrompt, mention.thread, hostThreadId);
        else readHere.push(mention);
      }
      if (readHere.length > 0 && window.orion.readThreadsForMention) {
        // read_thread reads the saved copy: save what changed here first.
        if (!(await flushOrionThreadsSave())) {
          dropUserMessage();
          return { ok: false, error: 'Referenced threads could not be saved before sending this turn.' };
        }
        const pages = await window.orion.readThreadsForMention({
          threadIds: readHere.map((mention) => mention.thread.id),
        });
        mentionContext = buildRemoteThreadMentionsContext(readHere, pages, remote.machineName);
      }
      let hostProjectId = remote.projectId;
      if (!remote.threadId && !hostProjectId) {
        const project = findProjectById(state, thread.projectId);
        const projectRef = project ? { id: project.id, name: project.name, path: project.path } : null;
        const resolved = await resolveWithSourceSync({
          localProject: projectRef,
          machineName: remote.machineName,
          handover: false,
          resolve: () => window.orion?.remoteResolveProject({ machineId: remote.machineId, project: projectRef }),
          isCurrent: () => {
            const current = findThread(useOrionStore.getState().threads, threadId);
            return (
              !stopRemoteAfterStartRef.current.has(threadId) &&
              current?.remote?.machineId === remote.machineId &&
              !current.remote.threadId &&
              current.projectId === thread.projectId
            );
          },
        });
        if (!resolved?.ok || !resolved.projectId) {
          dropUserMessage();
          if (resolved?.cancelled) return { ok: false, cancelled: true };
          return { ok: false, error: resolved?.error ?? `Could not reach ${remote.machineName}.` };
        }
        hostProjectId = resolved.projectId;
      }
      // That machine has made the new thread and is starting the agent
      // (workspace, process): point the mirror at it now, so the turn streams
      // here from its first output instead of after the start completes.
      const turnKey = crypto.randomUUID();
      if (!remote.threadId) {
        unsubscribeClaim = window.orion.onRemoteEvent?.((event) => {
          if (event.kind !== 'turnClaimed' || event.machineId !== remote.machineId) return;
          const hostThreadId = event.payload?.threadId;
          if (event.payload?.turnKey !== turnKey || !hostThreadId) return;
          const current = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
          if (current?.remote?.machineId !== remote.machineId || current.remote.threadId) return;
          claimedHostThreadId = hostThreadId;
          updateThread(threadId, {
            remote: { ...current.remote, threadId: hostThreadId, projectId: hostProjectId ?? current.remote.projectId },
          });
          // Its copy there predates the turn until saved: the grace runs from here.
          remoteThreadSync.markStarted(threadId);
        });
      }
      const result = await window.orion.remoteRunTurn({
        machineId: remote.machineId,
        ...(remote.threadId ? { threadId: remote.threadId } : { projectId: hostProjectId }),
        turnKey,
        prompt: hostPrompt,
        // An opt-out applies to this request only. Never override the host's own preference.
        ...(suggestionsDisabled(agentModel?.providerId) ? { suppressPromptSuggestions: true } : {}),
        ...(mentionContext ? { context: mentionContext } : {}),
        // Uploaded to that machine first (main).
        ...(turnAttachments.length > 0 ? { attachments: turnAttachments } : {}),
        // Only what changed here (all of it for a new thread there), so a
        // stale value here never overrides a change made there.
        ...(remoteTurnSettingsToSend(thread, agentModel?.providerId) as Partial<
          Parameters<NonNullable<NonNullable<Window['orion']>['remoteRunTurn']>>[0]
        >),
      });
      if (!result?.ok) {
        // Started there, then it failed to report (its threads could not be
        // saved): the thread is there and may be running, so it stays linked.
        const keptThere = Boolean(claimedHostThreadId && result?.threadId === claimedHostThreadId);
        const stopThere = stopRemoteAfterStartRef.current.has(threadId);
        if (keptThere) claimedHostThreadId = null;
        dropUserMessage();
        if (keptThere && result?.threadId) {
          if (stopThere && window.orion.remoteStopTurn) {
            void window.orion.remoteStopTurn({ machineId: remote.machineId, threadId: result.threadId }).catch(() => undefined);
          }
          remoteThreadSync.refreshSoon(threadId, { force: true });
        }
        return { ok: false, error: result?.error ?? `${remote.machineName} could not start the agent.` };
      }
      const fresh = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
      // Stopped here while it was starting there: stop it there now.
      const stopNow = stopRemoteAfterStartRef.current.delete(threadId);
      if (fresh?.remote?.machineId === remote.machineId) {
        const hostThreadId = result.threadId ?? fresh.remote.threadId;
        // This machine's copies of the files it sent, for showing the mirror.
        const sentPaths = Object.fromEntries((result.attachments ?? []).map((item) => [item.hostPath, item.localPath]));
        const sentSettings = remoteSettingsOf(thread);
        const remainingLocalEdits = (fresh.remote.localEditedSettings ?? []).filter(
          (field) => fresh[field] !== sentSettings[field]
        );
        if (stopNow) {
          remoteActiveRunsRef.current.delete(threadId);
        } else {
          remoteActiveRunsRef.current.set(threadId, {
            modelId: thread.modelId,
            dispatchModelId: thread.modelId,
            steerSupported: Boolean(agentModel && providerFollowUpSupport[agentModel.providerId]?.steer === true),
          });
        }
        updateThread(threadId, {
          status: stopNow ? 'idle' : 'running',
          remote: {
            ...fresh.remote,
            threadId: hostThreadId,
            projectId: hostProjectId ?? fresh.remote.projectId,
            // What the turn set there.
            hostSettings: { ...fresh.remote.hostSettings, ...sentSettings },
            localEditedSettings: remainingLocalEdits.length > 0 ? remainingLocalEdits : undefined,
            ...(Object.keys(sentPaths).length > 0
              ? { attachmentPaths: { ...fresh.remote.attachmentPaths, ...sentPaths } }
              : {}),
          },
        });
        // A listing of that machine may have picked the new thread up first.
        for (const duplicate of useOrionStore.getState().threads) {
          if (
            duplicate.id !== threadId &&
            duplicate.remote?.imported &&
            duplicate.remote.machineId === remote.machineId &&
            duplicate.remote.threadId === hostThreadId
          ) {
            // Its subagents' mirrors (listed with it) go under this one.
            for (const child of useOrionStore.getState().threads) {
              if (child.parentThreadId === duplicate.id) updateThread(child.id, { parentThreadId: threadId });
            }
            useOrionStore.getState().deleteThread(duplicate.id);
          }
        }
        if (stopNow && hostThreadId && window.orion.remoteStopTurn) {
          void window.orion
            .remoteStopTurn({ machineId: remote.machineId, threadId: hostThreadId })
            .catch(() => undefined)
            .finally(() => {
              remoteThreadSync.clearStarted(threadId);
              remoteThreadSync.refreshSoon(threadId, { force: true, immediate: true });
            });
        } else {
          // Started there now (the start may have taken a while): the grace
          // for its copy to show the turn runs from here.
          remoteThreadSync.markStarted(threadId);
        }
      }
      return { ok: true };
    } catch (error) {
      dropUserMessage();
      return { ok: false, error: error instanceof Error ? error.message : `Could not reach ${remote.machineName}.` };
    } finally {
      unsubscribeClaim?.();
      pendingTurnStartsRef.current.delete(threadId);
    }
  };

  startRemoteTurnRef.current = startRemoteTurn;

  const handleHandoverThread = async (
    threadId: string,
    targetMachine: RemoteMachineEntry | null,
    { autoContinue, forUserPrompt = false }: { autoContinue: boolean; forUserPrompt?: boolean }
  ): Promise<{ ok: boolean; error?: string }> => {
    if (handingOverByThread[threadId]) {
      return { ok: false, error: 'A thread handover is already in progress.' };
    }
    const state = useOrionStore.getState();
    const thread = state.threads.find((candidate) => candidate.id === threadId);
    if (!thread) return { ok: false, error: 'Thread no longer exists.' };
    const sourceRemote = thread.remote ?? null;
    const targetMachineId = targetMachine?.id ?? null;
    if ((sourceRemote?.machineId ?? null) === targetMachineId) {
      clearPendingHandover(threadId);
      return { ok: true };
    }

    if (targetMachine) {
      const unsupported = remoteThreadRunError(thread.modelId);
      if (unsupported) {
        toast.error('Cannot move this thread remotely', { description: unsupported });
        return { ok: false, error: unsupported };
      }
      if (
        Array.isArray(targetMachine.features) &&
        targetMachine.features.length > 0 &&
        !targetMachine.features.includes('handover')
      ) {
        const message = `Update Durango Code on ${targetMachine.name} to hand over threads.`;
        toast.error(message);
        return { ok: false, error: message };
      }
    }
    if (targetMachine && (autoContinue || thread.status === 'running') && !targetMachine.features?.includes('checkedHandover')) {
      const error = `Update Durango Code on ${targetMachine.name} before continuing automatically.`;
      toast.error(error);
      return { ok: false, error };
    }
    if (sourceRemote) {
      const sourceEntry = remoteMachines.find((candidate) => candidate.id === sourceRemote.machineId);
      if ((autoContinue || thread.status === 'running') && !sourceEntry?.features?.includes('checkedHandover')) {
        const error = `Update Durango Code on ${sourceRemote.machineName} before continuing automatically.`;
        toast.error(error);
        return { ok: false, error };
      }
      if (sourceEntry && sourceEntry.status !== 'connected') {
        const message = `${sourceEntry.name} must be online to move this thread.`;
        toast.error(message);
        return { ok: false, error: message };
      }
      if (
        sourceEntry &&
        Array.isArray(sourceEntry.features) &&
        sourceEntry.features.length > 0 &&
        !sourceEntry.features.includes('handover')
      ) {
        const message = `Update Durango Code on ${sourceEntry.name} to hand over threads.`;
        toast.error(message);
        return { ok: false, error: message };
      }
    }

    const targetLabel = targetMachine ? targetMachine.name : localMachineName;
    setHandingOverByThread((prev) => ({ ...prev, [threadId]: targetLabel }));
    try {
      const project = findProjectById(state, thread.projectId);
      const projectRef =
        project && !isNoProjectId(project.id)
          ? { id: project.id, name: project.name, path: project.path }
          : null;

      // Preflight BEFORE stopping a running turn so missing projects or dirty
      // non-Durango targets fail fast without interrupting active work.
      const preflight = await resolveWithSourceSync({
        // A mirror's local project may only match by name. Never publish it
        // on behalf of a different source machine.
        localProject: sourceRemote ? null : projectRef,
        machineName: targetLabel,
        handover: true,
        resolve: () => window.orion?.remoteHandoverPreflight?.({
          targetMachineId,
          project: projectRef,
          hasGitChanges: Boolean(projectRef),
        }),
        isCurrent: () => {
          const current = findThread(useOrionStore.getState().threads, threadId);
          return Boolean(current && !current.remote && current.projectId === thread.projectId);
        },
      });
      if (preflight?.cancelled) return { ok: false };
      if (!preflight?.ok) {
        const error = preflight?.error ?? `Could not reach ${targetLabel}.`;
        toast.error(`Could not move thread to ${targetLabel}`, { description: error });
        return { ok: false, error };
      }

      // Case A: Local -> Remote
      if (!sourceRemote && targetMachine) {
        const wasRunning =
          !forUserPrompt &&
          (thread.status === 'running' ||
            Boolean(activeRunsByThreadRef.current[threadId]) ||
            pendingTurnStartsRef.current.has(threadId));
        if (wasRunning) {
          await stopThreadTree({
            rootThreadId: threadId,
            stoppedText: `Paused for handover to ${targetMachine.name}.`,
            spawnStoppedText: `Subagent stopped for handover to ${targetMachine.name}.`,
          });
        }
        const loaded = await loadThreadMessages(threadId);
        if (!loaded) throw new Error('Could not load the transcript. Reopen the thread and retry.');
        const lastAgentMessage = [...loaded].reverse().find((candidate) => candidate.role === 'agent');
        if (lastAgentMessage) {
          await syncAgentWorkspace(threadId, lastAgentMessage.id, true).catch(() => {});
        }
        if (!(await flushOrionThreadsSave())) throw new Error('Could not save the source thread. Retry after saving.');
        const latestState = useOrionStore.getState();
        const freshThread = latestState.threads.find((candidate) => candidate.id === threadId);
        if (!freshThread || freshThread.remote || freshThread.status === 'running') {
          throw new Error('The source thread changed while preparing the handover. Retry when idle.');
        }
        const freshTranscript = latestState.transcripts[threadId];
        const workingDir = projectRef && project ? threadWorkingDir(freshThread, project) : null;
        const normalizedMessages = normalizeHandoverMessages(freshTranscript?.messages ?? loaded, targetMachine.name);
        const shouldContinue = !forUserPrompt && (autoContinue || wasRunning);

        const transferred = await window.orion?.remoteHandoverToMachine?.({
          targetMachineId: targetMachine.id,
          targetProjectId: preflight.projectId ?? 'orion:no-project',
          sourceThreadId: threadId,
          projectPath: projectRef?.path ?? null,
          workingDir,
          sourceTarget: freshThread.sourceTarget,
          durangoWorkspace: freshThread.durangoWorkspace ?? null,
          durangoWorkspaces: freshThread.durangoWorkspaces ?? null,
          autoContinue: shouldContinue,
          thread: {
            title: freshThread.title,
            modelId: freshThread.modelId,
            accessMode: freshThread.accessMode,
            mcpServerIds: freshThread.mcpServerIds,
            codexReasoningEffort: freshThread.codexReasoningEffort,
            codexServiceTier: freshThread.codexServiceTier,
            claudeReasoningEffort: freshThread.claudeReasoningEffort,
            claudeContextWindow: freshThread.claudeContextWindow,
            grokReasoningEffort: freshThread.grokReasoningEffort,
            grokServiceTier: freshThread.grokServiceTier,
            museReasoningEffort: freshThread.museReasoningEffort,
            antigravityReasoningEffort: freshThread.antigravityReasoningEffort,
            openCodeReasoningEffort: freshThread.openCodeReasoningEffort,
            createdAt: freshThread.createdAt,
            messages: normalizedMessages,
            btwExchanges: withoutBtwForks(freshTranscript?.btwExchanges),
            wasRunning: shouldContinue,
            durangoWorkspaceName: freshThread.durangoWorkspace?.name ?? null,
          },
        });
        if (!transferred?.ok || !transferred.threadId) {
          const error = transferred?.error ?? `${targetMachine.name} rejected the handover.`;
          toast.error(`Could not hand over to ${targetMachine.name}`, { description: error });
          return { ok: false, error };
        }
        const continued = shouldContinue && transferred.continued !== false;
        const hostThreadId = transferred.threadId;
        // Drop any duplicate mirror that a background listing may have imported first.
        for (const duplicate of useOrionStore.getState().threads) {
          if (
            duplicate.id !== threadId &&
            duplicate.remote?.imported &&
            duplicate.remote.machineId === targetMachine.id &&
            duplicate.remote.threadId === hostThreadId
          ) {
            useOrionStore.getState().deleteThread(duplicate.id);
          }
        }
        clearPendingHandover(threadId);
        updateThread(threadId, {
          status: continued ? 'running' : freshThread.status,
          agentSessionIds: {},
          pendingForkProviders: undefined,
          pendingResumeContext: undefined,
          durangoWorkspace: undefined,
          durangoWorkspaces: undefined,
          remote: {
            machineId: targetMachine.id,
            machineName: targetMachine.name,
            threadId: hostThreadId,
            projectId: transferred.projectId ?? preflight.projectId,
            hostSettings: remoteSettingsOf(freshThread),
          },
        });
        if (continued) remoteThreadSync.markStarted(threadId);
        if (!forUserPrompt) remoteThreadSync.refreshSoon(threadId, { force: true });
        toast.success(
          shouldContinue ? `Handed over to ${targetMachine.name}` : `Switched thread to ${targetMachine.name}`,
          { description: handoverSummary(transferred.gitSummary, transferred.warnings) }
        );
        return { ok: true };
      }

      // Case B: Remote -> Local
      if (sourceRemote?.threadId && !targetMachine) {
        const stopIfRunning = !forUserPrompt && (autoContinue || thread.status === 'running');
        const pulled = await window.orion?.remoteHandoverFromMachine?.({
          sourceMachineId: sourceRemote.machineId,
          sourceThreadId: sourceRemote.threadId,
          localProjectId: project?.id ?? 'orion:no-project',
          localProjectPath: projectRef?.path ?? null,
          localThreadId: threadId,
          stopIfRunning,
        });
        if (!pulled?.ok || !pulled.thread) {
          const error = pulled?.error ?? `Could not export from ${sourceRemote.machineName}.`;
          toast.error(`Could not move thread from ${sourceRemote.machineName}`, { description: error });
          return { ok: false, error };
        }
        const shouldContinue = !forUserPrompt && (autoContinue || (stopIfRunning && pulled.wasRunning === true));
        const sourceName = pulled.sourceMachineName ?? sourceRemote.machineName;
        const normalizedMessages = normalizeHandoverMessages(pulled.thread.messages ?? [], localMachineName);
        const warnings = pulled.warnings ?? [];
        const systemNote: Message = {
          id: crypto.randomUUID(),
          role: 'system',
          content: buildHandoverSystemNote({
            sourceMachineName: sourceName,
            targetMachineName: localMachineName,
            wasRunning: shouldContinue,
            gitSummary: pulled.gitSummary,
            warnings,
          }),
          ts: new Date().toISOString(),
        };
        const resumeContext = buildHandoverResumeContext(normalizedMessages, {
          sourceMachineName: sourceName,
          targetMachineName: localMachineName,
          wasRunning: shouldContinue,
          gitSummary: pulled.gitSummary,
          warnings,
        });
        remoteThreadSync.clearStarted(threadId);
        remoteActiveRunsRef.current.delete(threadId);
        const localEdits = new Set(sourceRemote.localEditedSettings ?? []);
        const importedModelId =
          !localEdits.has('modelId') &&
          pulled.thread.modelId &&
          agentModelsRef.current.some((m) => m.id === pulled.thread!.modelId)
            ? pulled.thread.modelId
            : thread.modelId;
        clearPendingHandover(threadId);
        useOrionStore.getState().updateThreadTranscript(threadId, () => ({
          messages: [...normalizedMessages, systemNote],
          ...(pulled.thread?.btwExchanges ? { btwExchanges: withoutBtwForks(pulled.thread.btwExchanges) } : {}),
        }));
        const importedWorkspaces =
          Array.isArray(pulled.durangoWorkspaces) && pulled.durangoWorkspaces.length > 0
            ? pulled.durangoWorkspaces
            : pulled.durangoWorkspace
              ? [pulled.durangoWorkspace]
              : undefined;
        updateThread(threadId, {
          remote: undefined,
          status: 'idle',
          modelId: importedModelId,
          ...(!localEdits.has('accessMode') && pulled.thread.accessMode
            ? { accessMode: pulled.thread.accessMode }
            : {}),
          agentSessionIds: {},
          pendingForkProviders: undefined,
          pendingResumeContext: resumeContext,
          ...handoverSourceTargetPatch(
            pulled.thread.sourceTarget, pulled.durangoWorkspace, findThread(useOrionStore.getState().threads, threadId)
          ),
          durangoWorkspace: pulled.durangoWorkspace ?? undefined,
          durangoWorkspaces: importedWorkspaces,
        });
        if (!(await flushOrionThreadsSave())) {
          throw new Error('Could not save the imported thread. The source copy is still available. Check local storage before continuing.');
        }
        // Prevent the old remote thread from re-appearing as a duplicate mirror.
        dismissRemoteThread(sourceRemote.machineId, sourceRemote.threadId);
        void window.orion
          ?.remoteHandoverFinalize?.({
            machineId: sourceRemote.machineId,
            threadId: sourceRemote.threadId,
            targetMachineName: localMachineName,
          })
          .catch(() => {});
        if (shouldContinue) {
          void startTurnForThreadRef.current?.(
            threadId,
            buildHandoverContinuePrompt(sourceName),
            [],
            undefined,
            undefined,
            undefined,
            false,
            undefined,
            {
              omitUserMessage: true,
              continuation: true,
              initialStatusText: `Continuing after handover from ${sourceName}…`,
            }
          );
        }
        toast.success(
          shouldContinue ? `Handed over to ${localMachineName}` : `Switched thread to ${localMachineName}`,
          { description: handoverSummary(pulled.gitSummary, warnings) }
        );
        return { ok: true };
      }

      // Case C: Remote A -> Remote B
      if (sourceRemote?.threadId && targetMachine) {
        const stopIfRunning = !forUserPrompt && (autoContinue || thread.status === 'running');
        const shouldContinue = !forUserPrompt && (autoContinue || thread.status === 'running');
        const moved = await window.orion?.remoteHandoverBetweenMachines?.({
          sourceMachineId: sourceRemote.machineId,
          sourceThreadId: sourceRemote.threadId,
          targetMachineId: targetMachine.id,
          targetMachineName: targetMachine.name,
          targetProjectId: preflight.projectId ?? 'orion:no-project',
          stopIfRunning,
          autoContinue: shouldContinue,
        });
        if (!moved?.ok || !moved.threadId) {
          const error = moved?.error ?? `Could not transfer thread to ${targetMachine.name}.`;
          toast.error(`Could not hand over to ${targetMachine.name}`, { description: error });
          return { ok: false, error };
        }
        const newHostThreadId = moved.threadId;
        const effectiveRunning = moved.continued !== false && !forUserPrompt && (shouldContinue || (stopIfRunning && moved.wasRunning === true));
        dismissRemoteThread(sourceRemote.machineId, sourceRemote.threadId);
        for (const duplicate of useOrionStore.getState().threads) {
          if (
            duplicate.id !== threadId &&
            duplicate.remote?.imported &&
            duplicate.remote.machineId === targetMachine.id &&
            duplicate.remote.threadId === newHostThreadId
          ) {
            useOrionStore.getState().deleteThread(duplicate.id);
          }
        }
        remoteThreadSync.clearStarted(threadId);
        clearPendingHandover(threadId);
        updateThread(threadId, {
          status: effectiveRunning ? 'running' : thread.status === 'running' ? 'idle' : thread.status,
          remote: {
            machineId: targetMachine.id,
            machineName: targetMachine.name,
            threadId: newHostThreadId,
            projectId: moved.projectId ?? preflight.projectId,
            hostSettings: sourceRemote.hostSettings ?? remoteSettingsOf(thread),
            ...(sourceRemote.localEditedSettings?.length
              ? { localEditedSettings: sourceRemote.localEditedSettings }
              : {}),
          },
        });
        if (effectiveRunning) remoteThreadSync.markStarted(threadId);
        if (!forUserPrompt) remoteThreadSync.refreshSoon(threadId, { force: true });
        toast.success(
          effectiveRunning ? `Handed over to ${targetMachine.name}` : `Switched thread to ${targetMachine.name}`,
          { description: handoverSummary(moved.gitSummary, moved.warnings) }
        );
        return { ok: true };
      }

      return { ok: false, error: `Could not move thread to ${targetLabel}.` };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(`Could not move thread to ${targetLabel}`, { description: message });
      return { ok: false, error: message };
    } finally {
      setHandingOverByThread((prev) => {
        if (!(threadId in prev)) return prev;
        const next = { ...prev };
        delete next[threadId];
        return next;
      });
    }
  };

  const compactClaudeThread = async (thread: Thread) => {
    const id = thread.id;
    if (activeRunsByThreadRef.current[id] || pendingTurnStartsRef.current.has(id) || thread.status === 'running') {
      toast.error('Wait for the current turn to finish before compacting.');
      return;
    }
    try {
      const result = await startTurnForThread(id, '/compact', [], undefined, undefined, undefined, false, undefined, {
        claudeCompact: true,
        omitUserMessage: true,
        humanInput: true,
        initialStatusText: 'Compacting context…',
      });
      if (!result.ok) toast.error(result.error ?? 'Could not compact the thread.');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not compact the thread.');
    }
  };

  const compactCodexThread = async (thread: Thread) => {
    const id = thread.id;
    if (activeRunsByThreadRef.current[id] || pendingTurnStartsRef.current.has(id) || thread.status === 'running') {
      toast.error('Wait for the current turn to finish before compacting.');
      return;
    }
    try {
      const result = await startTurnForThread(id, '/compact', [], undefined, undefined, undefined, false, undefined, {
        codexCompact: true,
        omitUserMessage: true,
        initialStatusText: 'Compacting context…',
      });
      if (!result.ok) toast.error(result.error ?? 'Could not compact the thread.');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not compact the thread.');
    }
  };

  const sendMessage = async (overrideText?: string) => {
    if (!selectedThreadId || !selectedThread) return;
    // Native subagent transcripts are read-only mirrors — nothing to talk to.
    if (selectedThread.subagent) {
      toast.error('This is a read-only subagent transcript. Steer from the parent thread.');
      return;
    }
    if (handingOverByThread[selectedThreadId]) return;
    // Guard against being used directly as an event handler (onClick passes
    // the event as the first argument) — only real strings override the draft.
    const forcedText = typeof overrideText === 'string' ? overrideText : null;
    // Read at send time: the draft lives in the composer, not in App state.
    const draft = composerDraft.getDraft();
    const draftText = forcedText ?? draft.text;
    const draftAttachments = draft.attachments;
    let promptText = draftText.trim();
    if (!promptText && draftAttachments.length === 0) return;

    if (selectedThreadWorkspaceUnavailable) {
      toast.error(
        selectedThreadWorkspaceRemoving
          ? 'This thread’s Durango workspace is being removed'
          : 'This thread’s Durango workspace is still being created — try again in a moment'
      );
      return;
    }

    // Sending to a snoozed thread wakes it at once, rather than when the run
    // it starts ends (or right away for a follow-up queued mid-run).
    if (selectedThread.snoozedAt) unsnoozeThread(selectedThreadId);

    // `/model` — open the model picker locally instead of sending or queueing
    // anything (works on both local and remote threads, including mid-turn;
    // terminal threads keep Claude Code CLI's own `/model` command).
    if (!isTerminalThread && /^\/model$/i.test(promptText)) {
      composerDraft.setText('');
      const providerId = selectedAgentModel?.providerId;
      if (providerId) setActiveProviderTab(providerId);
      setModelPickerOpen(true);
      return;
    }

    const codexCommand = selectedThreadCodex && !isTerminalThread ? parseCodexCommand(promptText) : null;
    if (codexCommand && codexCommand.name !== 'btw' && selectedAgentModel) {
      if (pendingHandoverByThread[selectedThreadId]) {
        toast.error('Finish switching machines before using a Codex command.');
        return;
      }
      if (editingMessages[selectedThreadId] && ['plan', 'persistent', 'init'].includes(codexCommand.name)) {
        toast.error('Finish editing the previous message before starting this task.');
        return;
      }
      const task = runCodexCommand({
        command: codexCommand, thread: selectedThread, model: selectedAgentModel,
        busy: isSending || selectedThread.status === 'running' || pendingTurnStartsRef.current.has(selectedThreadId),
        hasAttachments: draftAttachments.length > 0,
        clear: () => composerDraft.updateThreadDraft(selectedThreadId, (now) =>
          now.text === draft.text ? { ...now, text: '' } : now),
        openStatus: () => codexContextRef.current?.open(),
        openReasoning: () => {
          if (composerControlsCompact) {
            setComposerMenuSection('agent');
            setComposerMenuOpen(true);
          } else setCodexSettingsOpen(true);
        },
        openSettings: (tab) => {
          if (tab === 'skills') setInitialSkillsSubtab('mcps');
          setSettingsTab(tab);
          setSettingsOpen(true);
        },
        setReasoning: (codexReasoningEffort) => updateSelectedThreadAgentSetting({ codexReasoningEffort }),
        setTier: (codexServiceTier) => updateSelectedThreadAgentSetting({ codexServiceTier }),
        compact: () => void compactCodexThread(selectedThread),
        togglePin: selectedThread.pinnedAt ? unpinThread : pinThread,
        archive: settleThreadFromSidebar,
        rename: () => setThreadRenameKey('shell:' + selectedThreadId),
        branch: (side, question) => branchCodexThread(selectedThread, side, question, startTurnForThread, restoreComposerDraft),
        worktree: (name) => newCodexWorkspace(selectedThread, name, pendingTurnStartsRef.current, ensureThreadDurangoWorkspace),
      });
      if (!task) return;
      promptText = task;
    }

    // `/btw <question>` — side question, handled before the remote-thread and
    // mid-run queue branches so it is never queued as an ordinary prompt.
    const btwMatch = !isTerminalThread && (!codexCommand || codexCommand.name === 'btw') ? promptText.match(/^\/btw(?:\s+([\s\S]+))?$/i) : null;
    if (btwMatch) {
      const question = btwMatch[1]?.trim();
      if (!question) {
        toast.error('Ask something after /btw, e.g. “/btw why did you pick zustand?”');
        return;
      }
      if (selectedThread.remote) {
        const { modelId, reasoningEffort, codexServiceTier, grokServiceTier, claudeContextWindow } =
          remoteTurnSettingsToSend(selectedThread, selectedAgentModel?.providerId);
        composerDraft.setText('');
        pinThreadToBottom(selectedThreadId);
        const result = await sendRemoteBtw(selectedThread, {
          action: 'ask', question, modelId, reasoningEffort,
          ...(codexServiceTier === 'priority' || codexServiceTier === 'default' ? { codexServiceTier } : {}),
          ...(grokServiceTier === 'fast' || grokServiceTier === 'default' ? { grokServiceTier } : {}),
          ...(claudeContextWindow === '200k' || claudeContextWindow === '1m' ? { claudeContextWindow } : {}),
        });
        if (!result.ok) {
          restoreComposerDraft(selectedThreadId, draftText, []);
          toast.error(result.error);
        }
        return;
      }
      const result = askBtwQuestion(selectedThreadId, question);
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      composerDraft.setText('');
      return;
    }

    // Deferred handover for an idle started thread: the user switched machines
    // in the dropdown and is now sending their prompt. Transfer the thread
    // first, then dispatch the prompt on the destination machine.
    const threadCurrentlyRunning =
      isSending ||
      selectedThread.status === 'running' ||
      pendingTurnStartsRef.current.has(selectedThreadId);
    const activePendingHandover = resolvePendingHandoverTarget(
      selectedThread.remote?.machineId ?? null,
      pendingHandoverByThread[selectedThreadId],
      {
        isStarted: hasThreadHandoverState(selectedThread) || Boolean(selectedThread.remote?.threadId),
        isRunning: threadCurrentlyRunning,
      }
    );
    const uploadDestination = activePendingHandover ? activePendingHandover.machineId : selectedThread.remote?.machineId;
    if (uploadDestination && draftAttachments.length > 16) {
      const host = remoteMachines.find((candidate) => candidate.id === uploadDestination);
      const maximum = host?.features?.includes('uploads32') ? 32 : 16;
      if (draftAttachments.length > maximum) {
        toast.error(`Send at most ${maximum} attachments at a time to ${host?.name ?? 'this machine'}.`, {
          description: 'Remove some files and send them in a follow-up.',
        });
        return;
      }
    }
    if (activePendingHandover) {
      if (selectedThreadCodex && selectedThread.codexPlanMode) {
        toast.error('Exit plan mode before sending this task to another machine.');
        return;
      }
      const submittedThreadId = selectedThreadId;
      let targetMachine: RemoteMachineEntry | null = null;
      if (activePendingHandover.machineId !== null) {
        targetMachine =
          remoteMachines.find((candidate) => candidate.id === activePendingHandover.machineId) ?? null;
        if (!targetMachine) {
          clearPendingHandover(submittedThreadId);
          toast.error(`${activePendingHandover.machineName} is no longer paired.`);
          return;
        }
        if (targetMachine.status !== 'connected') {
          const currentLabel = selectedThread.remote?.machineName ?? localMachineName;
          toast.error(
            `${targetMachine.name} is offline — reconnect it or switch back to ${currentLabel} to send.`
          );
          return;
        }
      }
      const submittedInput = draftText;
      const submittedAttachments = draftAttachments;
      const targetLabel = targetMachine ? targetMachine.name : localMachineName;
      composerDraft.updateThreadDraft(submittedThreadId, () => ({ text: '', attachments: [] }));
      composerDraft.setStarting(submittedThreadId, true);
      const handoverTurn = pendingTurnPlaceholders(selectedThread, promptText, submittedAttachments);
      if (handoverTurn) {
        handoverTurn.runMessage.statusText = `Handing over to ${targetLabel}…`;
        pinThreadToBottom(submittedThreadId);
        pendingTurns.set(submittedThreadId, handoverTurn);
      }
      const handoverResult = await handleHandoverThread(submittedThreadId, targetMachine, {
        autoContinue: false,
        forUserPrompt: true,
      });
      if (!handoverResult.ok) {
        if (handoverTurn) pendingTurns.clear(submittedThreadId, handoverTurn);
        composerDraft.setStarting(submittedThreadId, false);
        restoreComposerDraft(submittedThreadId, submittedInput, submittedAttachments);
        return;
      }
      setEditingMessages((current) => {
        if (!(submittedThreadId in current)) return current;
        const { [submittedThreadId]: _cleared, ...rest } = current;
        return rest;
      });
      const handedThread = useOrionStore.getState().threads.find((candidate) => candidate.id === submittedThreadId);
      if (!handedThread) {
        if (handoverTurn) pendingTurns.clear(submittedThreadId, handoverTurn);
        composerDraft.setStarting(submittedThreadId, false);
        return;
      }
      if (handedThread.remote) {
        if (handoverTurn) pendingTurns.clear(submittedThreadId, handoverTurn);
        const result = await startRemoteTurn(submittedThreadId, promptText, submittedAttachments);
        composerDraft.setStarting(submittedThreadId, false);
        composerDraft.flush();
        if (!result.ok) {
          restoreComposerDraft(submittedThreadId, submittedInput, submittedAttachments);
          toast.error(result.error ?? `${handedThread.remote.machineName} could not start the agent.`);
          return;
        }
        setModelPickerOpen(false);
        setCodexSettingsOpen(false);
        setAccessModeOpen(false);
        return;
      }
      const localTurn = handoverTurn
        ? {
            ...handoverTurn,
            runMessage: { ...handoverTurn.runMessage, statusText: "I'm working on this now." },
          }
        : null;
      if (localTurn) pendingTurns.set(submittedThreadId, localTurn);
      let result: { ok: boolean; error?: string };
      try {
        const turnStart = startTurnForThread(submittedThreadId, promptText, submittedAttachments);
        composerDraft.flush();
        result = await turnStart;
      } catch (error) {
        if (localTurn) pendingTurns.clear(submittedThreadId, localTurn);
        composerDraft.setStarting(submittedThreadId, false);
        restoreComposerDraft(submittedThreadId, submittedInput, submittedAttachments);
        toast.error(error instanceof Error ? error.message : 'The agent turn could not start');
        return;
      }
      if (localTurn) pendingTurns.clear(submittedThreadId, localTurn);
      composerDraft.setStarting(submittedThreadId, false);
      if (!result.ok) {
        restoreComposerDraft(submittedThreadId, submittedInput, submittedAttachments);
        toast.error(result.error);
        return;
      }
      setModelPickerOpen(false);
      setCodexSettingsOpen(false);
      setAccessModeOpen(false);
      return;
    }

    // The thread runs on another machine: the turn starts there.
    if (selectedThread.remote) {
      const machineName = selectedThread.remote.machineName;
      const remoteStarting = selectedThread.status === 'running' || pendingTurnStartsRef.current.has(selectedThreadId);
      if (!promptText && draftAttachments.length === 0) return;
      if (remoteStarting) {
        pinThreadToBottom(selectedThreadId);
        queueMessageToThread(selectedThreadId, { text: promptText, attachments: draftAttachments });
        composerDraft.clear();
        composerDraft.flush();
        return;
      }
      const submittedThreadId = selectedThreadId;
      composerDraft.clear();
      composerDraft.setStarting(submittedThreadId, true);
      pinThreadToBottom(submittedThreadId);
      const result = await startRemoteTurn(submittedThreadId, promptText, draftAttachments);
      composerDraft.setStarting(submittedThreadId, false);
      composerDraft.flush();
      if (!result.ok) {
        restoreComposerDraft(submittedThreadId, draftText, draftAttachments);
        if (!result.cancelled) toast.error(result.error ?? `${machineName} could not start the agent.`);
      }
      return;
    }

    // Claude Code CLI thread: the composer feeds the embedded terminal —
    // the draft is delivered to the TUI exactly as if typed there (so claude
    // slash commands like /compact work too). Nothing goes through runTurn.
    if (isTerminalThread) {
      if (pendingTurnStartsRef.current.has(selectedThreadId)) return;
      const submittedThreadId = selectedThreadId;
      const submittedInput = draftText;
      const submittedAttachments = draftAttachments;
      composerDraft.clear();
      composerDraft.flush();
      const currentThread = useOrionStore.getState().threads.find((thread) => thread.id === submittedThreadId);
      if (currentThread && workspaceRemovalThreadIdsRef.current.has(currentThread.id)) {
        restoreComposerDraft(submittedThreadId, submittedInput, submittedAttachments);
        toast.error('This thread’s Durango workspace is being removed');
        return;
      }
      // Inherited subagent context comes from the transcript.
      const currentMessages = currentThread ? await loadThreadMessages(currentThread.id) : [];
      if (!currentMessages) {
        restoreComposerDraft(submittedThreadId, submittedInput, submittedAttachments);
        toast.error(TRANSCRIPT_UNAVAILABLE_ERROR);
        return;
      }
      let text = buildPromptWithAttachments(promptText, submittedAttachments);
      if (currentThread) {
        const inheritedContext = inheritedSubagentResumeContext(currentThread, currentMessages, 'claude');
        if (inheritedContext) text = addPromptContext(text, inheritedContext, true);
      }
      if (!text) {
        restoreComposerDraft(submittedThreadId, submittedInput, submittedAttachments);
        return;
      }
      const restoreTerminalDraft = () => {
        restoreComposerDraft(submittedThreadId, submittedInput, submittedAttachments);
      };
      let result: Awaited<ReturnType<NonNullable<typeof window.orion>['terminalSendPrompt']>> | undefined;
      pendingTurnStartsRef.current.add(submittedThreadId);
      try {
        result = await window.orion?.terminalSendPrompt?.({
          threadId: submittedThreadId,
          text,
        });
      } catch (error) {
        restoreTerminalDraft();
        toast.error(error instanceof Error ? error.message : 'The Claude Code terminal is not running.');
        return;
      } finally {
        pendingTurnStartsRef.current.delete(submittedThreadId);
      }
      if (!result?.ok) {
        restoreTerminalDraft();
        toast.error(result?.error ?? 'The Claude Code terminal is not running.');
        return;
      }
      // Terminal threads have no transcript, so seed the sidebar title from
      // the first prompt sent through the composer.
      if (currentThread && isDefaultTitle(currentThread.title) && promptText) {
        const initialTitle = deriveTitle(promptText);
        const expectedTitle = isPlausibleTitle(initialTitle) ? initialTitle : currentThread.title;
        if (isPlausibleTitle(initialTitle)) {
          updateThread(submittedThreadId, { title: initialTitle });
        }
        void tryGenerateBetterTitle(
          submittedThreadId,
          promptText,
          resolveUtilityTurn(),
          selectedThreadProjectPath ?? '',
          updateThread,
          expectedTitle,
          getStoredThreadTitle
        );
      }
      return;
    }

    // `/goal …` — codex goal management. Handled before the mid-run queue
    // branch: pause/clear act on the live run, and set/resume must never be
    // queued as plain follow-up text. Claude-backed threads fall through so a
    // custom Claude command named /goal still reaches the CLI's expander.
    // Antigravity runs /goal natively: the text goes to agy as typed, and the
    // turn lasts until agy reports the goal done (or the user stops it).
    const goalMatch = codexCommand ? null : promptText.match(/^\/goal(?:\s+([\s\S]+))?$/i);
    const goalSub = (goalMatch?.[1]?.trim() ?? '').toLowerCase();
    const activeGoalRun = activeCodexGoalRunId(
      activeRunsByThreadRef.current[selectedThreadId],
      activeRunsByThreadRef.current[selectedThreadId]
        ? activeRunMetaRef.current.get(activeRunsByThreadRef.current[selectedThreadId])
        : undefined
    );
    const manageExistingGoal =
      Boolean(goalMatch) &&
      (Boolean(selectedThread.goal) || Boolean(activeGoalRun)) &&
      (!goalSub || goalSub === 'status' || goalSub === 'pause' || goalSub === 'clear');
    if (
      goalMatch &&
      (manageExistingGoal || (!selectedThreadClaudeBacked && selectedAgentModel?.providerId !== 'antigravity'))
    ) {
      void handleGoalCommand(promptText, goalMatch[1]?.trim() ?? '');
      return;
    }

    // `/review …` — codex code review (uncommitted / base branch / commit /
    // custom instructions). Also before the queue branch: it must never be
    // queued as plain follow-up text. Claude-backed threads fall through:
    // Claude Code has its own /review, expanded CLI-side like any other
    // slash command.
    const reviewCommand = codexCommand ? null : parseCodexReviewCommand(promptText);
    if (reviewCommand && !selectedThreadClaudeBacked) {
      handleReviewCommand(promptText);
      return;
    }

    // `/clear` — Claude: drop the thread's persistent session so the next
    // message starts with fresh context. The transcript stays; a divider
    // marks the boundary. Never sent to the model, never queued.
    if (selectedThreadClaudeBacked && /^\/clear$/i.test(promptText)) {
      if (isSending) {
        toast.error('Stop the run before using /clear.');
        return;
      }
      const clearedThreadId = selectedThreadId;
      const clearedThread = selectedThread;
      composerDraft.setText('');
      // The fresh session can't see what the old suggestion refers to; a late
      // one from the cleared session is dropped as a superseded run.
      latestStartedRunByThread.current.delete(clearedThreadId);
      setPromptSuggestions((current) => {
        if (!(clearedThreadId in current)) return current;
        const { [clearedThreadId]: _cleared, ...rest } = current;
        return rest;
      });
      void window.orion?.clearClaudeSession?.(clearedThreadId).catch(() => {});
      updateThread(clearedThreadId, {
        agentSessionIds: { ...clearedThread.agentSessionIds, claude: undefined },
      });
      addMessageToThread(clearedThreadId, {
        role: 'system',
        content: 'Context cleared — the next message starts a fresh Claude session.',
      });
      return;
    }

    const submittedThreadId = selectedThreadId;
    const submittedInput = draftText;
    const submittedAttachments = draftAttachments;
    // Keep a submitted plan in plan mode even if the user exits while a
    // transcript or workspace is still being prepared for this turn.
    const submittedPlan = selectedThreadCodex
      ? findThread(useOrionStore.getState().threads, submittedThreadId)?.codexPlanMode
      : undefined;

    // Sending an edited earlier message (only an ordinary message: the slash
    // commands above act without consuming the edit). Cut the transcript
    // before it. A completed Codex turn can anchor a native fork, otherwise
    // pass the kept messages as text to a new provider session.
    const pendingEdit = editingMessages[submittedThreadId];
    if (pendingEdit) {
      if (isSending || pendingTurnStartsRef.current.has(submittedThreadId)) {
        toast.error('Wait for the agent to finish, or stop it, before sending the edited message.');
        return;
      }
      const editedThreadId = submittedThreadId;
      pendingTurnStartsRef.current.add(editedThreadId);
      composerDraft.setStarting(editedThreadId, true);
      let editFinished = false;
      try {
        setEditingMessages(({ [editedThreadId]: _done, ...rest }) => rest);
        const initialMessages = loadedMessages(editedThreadId) ?? [];
        if (initialMessages.some((message) => message.id === pendingEdit.messageId)) {
          // Claude and Antigravity keep live sessions per thread in main and
          // would carry on the old conversation whatever the renderer drops.
          try {
            await window.orion?.clearClaudeSession?.(editedThreadId);
          } catch {}
          try {
            await window.orion?.disposeAgentThread?.(editedThreadId);
          } catch {}
          let kept: Message[] | null = null;
          let priorRunCount = 0;
          useOrionStore.getState().updateThreadTranscript(editedThreadId, (transcript) => {
            const index = transcript.messages.findIndex((message) => message.id === pendingEdit.messageId);
            if (index === -1) return transcript;
            priorRunCount = transcript.messages.filter(
              (message) => message.role === 'agent' && message.kind === 'agent-run'
            ).length;
            kept = transcript.messages.slice(0, index);
            return {
              ...transcript,
              messages: kept,
              btwExchanges: transcript.btwExchanges?.filter(
                (exchange) =>
                  !exchange.afterMessageId ||
                  kept!.some((message) => message.id === exchange.afterMessageId)
              ),
            };
          });
          if (kept) {
            const keptMessages: Message[] = kept;
            const keptRunCount = keptMessages.filter(
              (message) => message.role === 'agent' && message.kind === 'agent-run'
            ).length;
            const editedThread = findThread(useOrionStore.getState().threads, editedThreadId);
            const previous = keptMessages.at(-1);
            const point = !editedThread?.remote && selectedAgentModel?.providerId === 'codex' &&
              previous?.status === 'done' && previous.codexCheckpoint?.sessionId === editedThread?.agentSessionIds?.codex
              ? previous.codexCheckpoint : undefined;
            const context = point ? '' : buildEditedThreadContext(keptMessages);
            updateThread(editedThreadId, {
              agentSessionIds: point ? { codex: point.sessionId } : {},
              pendingForkProviders: point ? ['codex'] : undefined,
              codexForkPoint: point,
              // A Codex goal lived in the dropped session.
              goal: undefined,
              pendingResumeContext: context || undefined,
              ...(editedThread ? botThreadTurnStateAfterEdit(editedThread, priorRunCount, keptRunCount) : {}),
            });
          }
        }
        editFinished = true;
      } finally {
        pendingTurnStartsRef.current.delete(editedThreadId);
        if (!editFinished) composerDraft.setStarting(editedThreadId, false);
      }
    }

    // Agent mid-run: hold the message; it dispatches when the current turn ends.
    if (isSending) {
      pinThreadToBottom(submittedThreadId);
      queueMessageToThread(submittedThreadId, {
        text: promptText,
        attachments: submittedAttachments,
      });
      composerDraft.updateThreadDraft(submittedThreadId, () => ({ text: '', attachments: [] }));
      composerDraft.flush();
      return;
    }

    // Empty the composer and show "Starting" before any preflight (linked-task
    // refresh, workspace setup, mention checks) — only the composer re-renders.
    // A failed start restores the draft below. Clear by submittedThreadId so a
    // thread switch during an async edit teardown never wipes another thread.
    composerDraft.updateThreadDraft(submittedThreadId, () => ({ text: '', attachments: [] }));
    composerDraft.setStarting(submittedThreadId, true);
    // The prompt and a working run show in the chat at once; the turn start
    // turns them into the real messages (or they go if it fails).
    const shownTurn = pendingTurnPlaceholders(
      findThread(useOrionStore.getState().threads, submittedThreadId) ?? selectedThread,
      promptText,
      submittedAttachments
    );
    if (shownTurn) {
      pinThreadToBottom(submittedThreadId);
      pendingTurns.set(submittedThreadId, shownTurn);
    }
    let result: { ok: boolean; error?: string };
    try {
      const turnStart = startTurnForThread(
        submittedThreadId, promptText, submittedAttachments,
        undefined, undefined, undefined, undefined, undefined,
        submittedPlan === undefined ? undefined : { codexPlan: submittedPlan }
      );
      // The sent draft is gone from disk too (after the turn's synchronous
      // start, so it never delays it).
      composerDraft.flush();
      result = await turnStart;
    } catch (error) {
      if (shownTurn) pendingTurns.clear(submittedThreadId, shownTurn);
      composerDraft.setStarting(submittedThreadId, false);
      restoreComposerDraft(submittedThreadId, submittedInput, submittedAttachments);
      toast.error(error instanceof Error ? error.message : 'The agent turn could not start');
      return;
    }
    if (shownTurn) pendingTurns.clear(submittedThreadId, shownTurn);
    composerDraft.setStarting(submittedThreadId, false);
    if (!result.ok) {
      restoreComposerDraft(submittedThreadId, submittedInput, submittedAttachments);
      if (isMissingWorkspaceError(result.error) && noProject) {
        const failedThread = findThread(useOrionStore.getState().threads, submittedThreadId);
        const canRebindToNoProject = Boolean(
          failedThread &&
            failedThread.summary.messageCount === 0 &&
            !failedThread.durangoWorkspace &&
            !Object.values(failedThread.agentSessionIds ?? {}).some(Boolean)
        );
        toast.error(result.error, {
          action: canRebindToNoProject
            ? {
                label: 'Switch to No project',
                onClick: () => {
                  updateThread(submittedThreadId, { projectId: noProject.id });
                  selectProject(noProject.id);
                },
              }
            : {
                label: 'New No project chat',
                onClick: () => openNewAgentIn(noProject.id),
              },
        });
      } else {
        toast.error(result.error);
      }
      return;
    }
    setModelPickerOpen(false);
    setCodexSettingsOpen(false);
    setAccessModeOpen(false);
  };

  // Steering = tell the run in flight without stopping it, like typing into
  // Claude Code while it works: the agent reads the message once its current
  // command or tool call finishes (Codex and fx at their next model step;
  // Claude at its next tool call, or as the turn's continuation under the
  // same visible run id). Stop is the only interrupt. If the run can't take
  // it, the message falls back to the ordinary end-of-turn queue.
  // Keep remoteActiveRunsRef pinned to each running remote mirror's initial
  // active model/steer state so mid-turn edits to thread.modelId or mutable
  // hostSettings never shift steering capability mid-run.
  useEffect(() => {
    const runningRemoteIds = new Set<string>();
    const transcripts = useOrionStore.getState().transcripts;
    for (const thread of threads) {
      if (!thread.remote || thread.status !== 'running') continue;
      runningRemoteIds.add(thread.id);
      if (remoteActiveRunsRef.current.has(thread.id)) continue;
      const messages = transcripts[thread.id]?.messages;
      const runningMsgModelId = messages
        ? [...messages]
            .reverse()
            .find((message) => message.role === 'agent' && message.kind === 'agent-run' && message.status === 'running')
            ?.modelId
        : undefined;
      const dispatchModelId = thread.remote.hostSettings?.modelId ?? thread.modelId ?? defaultAgentModelId;
      const modelId = runningMsgModelId ?? dispatchModelId;
      const model = findAgentModel(agentModels, modelId);
      remoteActiveRunsRef.current.set(thread.id, {
        modelId,
        dispatchModelId,
        steerSupported: Boolean(model && providerFollowUpSupport[model.providerId]?.steer === true),
      });
    }
    for (const id of [...remoteActiveRunsRef.current.keys()]) {
      if (!runningRemoteIds.has(id)) remoteActiveRunsRef.current.delete(id);
    }
  }, [agentModels, threads]);

  const runningAgentMessage = (threadId: string) => {
    const messages = loadedMessages(threadId);
    if (!messages?.length) return undefined;
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message.role === 'agent' && message.kind === 'agent-run' && message.status === 'running') return message;
    }
    return undefined;
  };

  const selectedRemoteRunning = Boolean(selectedThread?.remote) && selectedThread?.status === 'running';
  // A thread on another machine is busy while its run goes on there: the
  // composer queues follow-ups and its Stop button stops that run.
  const composerIsSending = isSending || selectedRemoteRunning;
  const selectedTerminalRunning = isTerminalThread && selectedThread?.status === 'running';
  const accessModeLocked = composerIsSending || isNativeSubagentThread;
  useEffect(() => {
    if (accessModeLocked) {
      setAccessModeOpen(false);
      setComposerMenuSection((section) => (section === 'access' ? null : section));
    }
    if (isNativeSubagentThread || selectedTerminalRunning) {
      setModelPickerOpen(false);
    }
    if (isNativeSubagentThread) {
      setCodexSettingsOpen(false);
      setComposerMenuSection((section) => (section === 'agent' ? null : section));
    }
  }, [accessModeLocked, isNativeSubagentThread, selectedTerminalRunning]);
  const runningMessage = composerIsSending && selectedThread ? runningAgentMessage(selectedThread.id) : undefined;
  const steerSupported =
    composerIsSending &&
    Boolean(selectedThread) &&
    !runningMessage?.steerDisabled &&
    resolveActiveRunSteerSupport({
      trackedRun: activeRunId ? activeRunMetaRef.current.get(activeRunId) : undefined,
      remoteActive: selectedThread ? remoteActiveRunsRef.current.get(selectedThread.id) : undefined,
      runningMessageModelId: runningMessage?.modelId,
      remoteHostModelId: selectedThread?.remote?.hostSettings?.modelId,
      remoteRunning: selectedRemoteRunning,
      threadModelId: selectedThread?.modelId ?? defaultAgentModelId,
      findModel: (id) => findAgentModel(agentModels, id),
    });
  const steerReady =
    steerSupported &&
    (selectedRemoteRunning
      ? Boolean(selectedThread?.remote?.threadId && window.orion?.remoteSteerTurn)
      : !!window.orion?.steerAgentTurn);

  const { steerTargetForThread, remoteSteerTarget, steerRemoteThread } = createSteerHelpers({
    activeRunsByThreadRef,
    activeRunMetaRef,
    remoteActiveRunsRef,
    runOutputMessages,
    agentModels,
    runningAgentMessage,
    pendingRemoteSteersRef,
    removeQueuedThreadMessage,
    restoreComposerDraft,
    updateThread,
    pinThreadToBottom,
    steeringCoordinatorRef,
    remoteThreadSyncRef,
    setQueueRetryTick,
  });
  const canSteerNow = () =>
    !!selectedThreadId && !!(steerTargetForThread(selectedThreadId) ?? remoteSteerTarget(selectedThreadId));

  const recordSteeredMessage = createRecordSteeredMessage({
    pinThreadToBottom,
    flushChunkBuffers,
    runOutputMessages,
    getThreads: () => useOrionStore.getState().threads,
    getLoadedMessages: loadedMessages,
    addActivityToThreadMessage,
    updateThreadMessage,
    updateThread,
    updateThreadTranscript: (threadId, updater) =>
      useOrionStore.getState().updateThreadTranscript(threadId, updater),
    addMessageToThread,
  });

  const performSteerWithContent = async (
    threadId: string,
    promptText: string,
    attachments: FileAttachment[],
    cancelled: () => boolean,
    {
      queueFallback = true,
      sameTurnOnly,
      humanInput = true,
      clientUserMessageId = crypto.randomUUID() as string,
      originalQueue,
      questionAnswers = originalQueue?.queuedMessages?.find((item) => item.id === clientUserMessageId)?.questionAnswers,
      beforeInject,
      onValidationError,
    }: {
      /**
       * false: a message that can't go into the turn is handed back
       * ('unsteered') instead of queued here (a paired controller's steer,
       * which stays in that machine's queue).
       */
      queueFallback?: boolean;
      sameTurnOnly?: boolean;
      humanInput?: boolean;
      clientUserMessageId?: string;
      originalQueue?: Thread;
      questionAnswers?: Message['questionAnswers'];
      /** Last gate before the message goes into the turn (a remote command's claim). */
      beforeInject?: () => Promise<boolean>;
      /** Called when pre-flight validation rejects a steer attachment. */
      onValidationError?: (message: string) => void;
    } = {}
  ): Promise<SteerOutcome> => {
    if (!promptText && attachments.length === 0) return 'cancelled';
    // Fallback for every path that can't inject: hold the message and let the
    // queue-dispatch effect send it — immediately if the thread is idle,
    // otherwise the moment the current turn ends. Never interrupts anything.
    const restore = (unconfirmed = false) => {
      const current = findThread(useOrionStore.getState().threads, threadId);
      if (current) updateThread(threadId, queueAfterSteer(current, {
        id: clientUserMessageId, text: promptText, attachments,
        ...(questionAnswers ? { questionAnswers } : {}),
        ...(unconfirmed ? { deliveryUnconfirmed: true } : {}),
      }, originalQueue));
    };
    const queueForTurnEnd = (): SteerOutcome => {
      if (cancelled()) return 'cancelled';
      if (!queueFallback) return 'unsteered';
      pinThreadToBottom(threadId);
      restore();
      return 'queued';
    };
    const target = steerTargetForThread(threadId);
    if (!target) {
      return queueForTurnEnd();
    }
    let prepared:
      | {
          agentPrompt: string;
          turnAttachments: FileAttachment[];
          userContent: string;
        }
      | undefined;
    try {
      if (cancelled()) return 'cancelled';
      if (activeRunsByThreadRef.current[threadId] !== target.runId) {
        return queueForTurnEnd();
      }
      let state = useOrionStore.getState();
      let thread = state.threads.find((candidate) => candidate.id === threadId);
      if (!thread) {
        return queueForTurnEnd();
      }
      const mentionedThreads = promptText
        ? parseThreadMentions(promptText, state.threads, threadId)
        : [];
      const mentionedChats = promptText ? parseChatMentions(promptText, knownDurangoChats()) : [];
      if (mentionedThreads.length > 0 || mentionedChats.length > 0) {
        const supportsThreadReader =
          (await window.orion?.supportsThreadReader?.(target.agentModel.providerId)) === true;
        if (cancelled()) return 'cancelled';
        if (activeRunsByThreadRef.current[threadId] !== target.runId) {
          return queueForTurnEnd();
        }
        if (
          !supportsThreadReader ||
          (mentionedThreads.length > 0 && !(await flushOrionThreadsSave()))
        ) {
          return queueForTurnEnd();
        }
        if (cancelled()) return 'cancelled';
        if (activeRunsByThreadRef.current[threadId] !== target.runId) {
          return queueForTurnEnd();
        }
        state = useOrionStore.getState();
        thread = state.threads.find((candidate) => candidate.id === threadId);
        if (!thread) {
          return queueForTurnEnd();
        }
      }

      // Inherited subagent context comes from the transcript.
      const threadMessages = await loadThreadMessages(thread.id);
      if (cancelled()) return 'cancelled';
      if (!threadMessages || activeRunsByThreadRef.current[threadId] !== target.runId) {
        return queueForTurnEnd();
      }
      const turnAttachments = [...attachments];
      let agentPrompt = buildPromptWithAttachments(promptText, attachments);
      const preserveSlashCommandStart = promptText.trimStart().startsWith('/');
      const addAgentContext = (context: string | null) => {
        if (context) {
          agentPrompt = addPromptContext(agentPrompt, context, preserveSlashCommandStart);
        }
      };
      addAgentContext(
        inheritedSubagentResumeContext(thread, threadMessages, target.agentModel.providerId)
      );
      const mentionedModels = promptText ? parseModelMentions(promptText, agentModels) : [];
      if (mentionedModels.length > 0) {
        addAgentContext(buildModelMentionsContext(mentionedModels));
      }
      const mentionedMcps = promptText ? parseMcpMentions(promptText, orionMcpsRef.current) : [];
      if (mentionedMcps.some((server) => !(thread?.mcpServerIds ?? []).includes(server.id))) {
        // A newly attached MCP server can only be loaded when a turn starts.
        return queueForTurnEnd();
      }
      if (mentionedMcps.length > 0) {
        addAgentContext(buildMcpMentionsContext(mentionedMcps));
      }
      if (mentionedThreads.length > 0) {
        addAgentContext(
          buildThreadMentionsContext(
            mentionedThreads,
            new Map(state.projects.map((project) => [project.id, project.name]))
          )
        );
      }
      if (mentionedChats.length > 0) {
        addAgentContext(buildChatMentionsContext(mentionedChats));
      }
      prepared = {
        agentPrompt,
        turnAttachments,
        userContent: promptText || (attachments.length > 0 ? 'Attached file' : ''),
      };
    } catch {
      prepared = undefined;
    }
    if (cancelled()) return 'cancelled';
    if (!prepared) {
      return queueForTurnEnd();
    }
    // Preparation may have outlived the run it targeted. A natural finish
    // becomes an ordinary queued follow-up; Stop is distinguished by the
    // generation check above and discards the pending steer instead.
    if (activeRunsByThreadRef.current[threadId] !== target.runId) {
      return queueForTurnEnd();
    }
    if (beforeInject) {
      if (!(await beforeInject()) || cancelled()) return 'cancelled';
      if (activeRunsByThreadRef.current[threadId] !== target.runId) return queueForTurnEnd();
    }
    let steerResult: Awaited<ReturnType<NonNullable<typeof window.orion>['steerAgentTurn']>> = false;
    try {
      steerResult =
        (await window.orion?.steerAgentTurn?.(
          target.runId,
          prepared.agentPrompt,
          prepared.turnAttachments,
          { clientUserMessageId, rawText: promptText, sameTurnOnly, humanOrigin: humanInput }
        )) ?? false;
    } catch {
      // IPC can fail after the host wrote the message to the provider.
      steerResult = { ok: false, deliveryUnconfirmed: true };
    }
    const classified = classifySteerTurnResult(steerResult);
    if (classified.status === 'unconfirmed') {
      if (queueFallback) restore(true);
      return 'unconfirmed';
    }
    if (classified.status === 'validation_error') {
      // Pre-flight rejected an invalid attachment: surface the exact error
      // immediately, restore the editable draft, keep the active turn running,
      // and do NOT queue the bad attachment for end-of-turn retry.
      if (queueFallback) {
        toast.error(classified.error);
        restoreComposerDraft(threadId, promptText, attachments);
      }
      onValidationError?.(classified.error);
      return 'rejected';
    }
    const injected = classified.status === 'steered';
    if (cancelled()) {
      // Stopped while the push was landing. A paired controller's message
      // that did go in is delivered: say so (and show it), or that machine
      // would send it again. The stopped run itself is left as Stop left it.
      if (injected) {
        addMessageToThread(threadId, {
          role: 'user',
          content: prepared.userContent,
          ...(questionAnswers ? { questionAnswers } : {}),
          attachments: prepared.turnAttachments,
          steerClientId: clientUserMessageId,
          steer: true,
        });
        return 'steered';
      }
      return 'cancelled';
    }
    // The run settled (or its session vanished) before the push could land —
    // the message becomes an ordinary follow-up turn instead.
    if (!injected) {
      // A run that already finished dispatches the queue right away; only a
      // rejection while it is still running needs explaining.
      if (queueFallback && activeRunsByThreadRef.current[threadId] === target.runId) {
        toast.info("Couldn't steer the running turn — the message will send when it ends.");
      }
      return queueForTurnEnd();
    }
    recordSteeredMessage(threadId, target.runId, { ...prepared, clientUserMessageId, questionAnswers });
    return 'steered';
  };

  const steerWithContent = (
    threadId: string,
    promptText: string,
    attachments: FileAttachment[],
    clientUserMessageId: string = crypto.randomUUID(),
    originalQueue?: Thread
  ): Promise<SteerOutcome> => {
    // enqueue captures cancellation identity and publishes the reservation
    // synchronously. Later submissions preserve user order through preflight,
    // IPC dispatch, and linked-task consumption.
    const pending = pendingRemoteSteersRef.current;
    pending.set(threadId, (pending.get(threadId) ?? 0) + 1);
    const content = remoteSteerContent(promptText, attachments);
    pendingRemoteSteers.add(threadId, {
      id: clientUserMessageId, content, attachments, state: 'sending',
      ts: new Date().toISOString(), earlierIds: steeredMessageIds(loadedMessages(threadId), content),
    });
    return steeringCoordinatorRef.current.enqueue(threadId, (cancelled) =>
      performSteerWithContent(threadId, promptText, attachments, cancelled, { clientUserMessageId, originalQueue })
    ).finally(() => {
      pendingRemoteSteers.remove(threadId, clientUserMessageId);
      const count = (pending.get(threadId) ?? 1) - 1;
      if (count > 0) pending.set(threadId, count);
      else pending.delete(threadId);
      setQueueRetryTick((tick) => tick + 1);
    });
  };

  // The approval card's "What it will do": a hidden turn on the
  // text-generation model. Without one, the card shows the call as is.
  // Keep both callbacks referentially stable across App re-renders so
  // CodexQuestions' React.memo boundary is preserved.
  const canExplainApproval =
    typeof window.orion?.explainApproval === 'function' && Boolean(resolvedUtilityModelId);
  const explainApprovalStable = useLatestCallback<Parameters<ExplainApproval>, ReturnType<ExplainApproval>>(
    (approval, key) => {
      const explain = createExplainApproval({
        resolveUtilityTurn,
        selectedThread,
        activeWorkingDir,
      });
      return explain ? explain(approval, key) : Promise.resolve(null);
    }
  );
  const explainApproval: ExplainApproval | undefined = useMemo(
    () => (canExplainApproval ? explainApprovalStable : undefined),
    [canExplainApproval, explainApprovalStable]
  );

  const answerAsyncQuestionImpl = createAnswerAsyncQuestion({
    steeringCoordinatorRef,
    recordSteeredMessage,
    performSteerWithContent,
  });
  const answerAsyncQuestion = useLatestCallback(answerAsyncQuestionImpl);

  // Composer ⚡ / ⌘⏎: steer with the current draft.
  const steerActiveAgent = async () => {
    if (!canSteerNow()) return;
    const draft = composerDraft.getDraft();
    const promptText = draft.text.trim();
    const attachments = draft.attachments;
    if (!promptText && attachments.length === 0) return;
    composerDraft.clear();
    composerDraft.flush();
    if (!selectedThreadId) return;
    if (selectedThread?.remote) {
      await steerRemoteThread(selectedThreadId, promptText, attachments);
      return;
    }
    await steerWithContent(selectedThreadId, promptText, attachments);
  };

  // "Steer now" on a queued transcript bubble: deliver that message into the
  // running turn immediately instead of waiting for the turn to end.
  const steerQueuedMessageRef = useRef<(threadId: string, queuedId: string) => Promise<void>>(
    async () => {}
  );
  useLayoutEffect(() => {
    steerQueuedMessageRef.current = async (threadId: string, queuedId: string) => {
      if (useOrionStore.getState().threads.find((candidate) => candidate.id === threadId)?.remote) {
        const queued = useOrionStore
          .getState()
          .threads.find((candidate) => candidate.id === threadId)
          ?.queuedMessages?.find((q) => q.id === queuedId);
        if (!queued || queued.deliveryUnconfirmed) return;
        await steerRemoteThread(threadId, queued.text, queued.attachments ?? [], queuedId);
        return;
      }
      if (!steerTargetForThread(threadId)) return;
      const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
      const queued = thread?.queuedMessages?.find((q) => q.id === queuedId);
      if (!queued || queued.deliveryUnconfirmed) return;
      removeQueuedThreadMessage(threadId, queuedId);
      await steerWithContent(threadId, queued.text, queued.attachments ?? [], queued.id, thread);
    };
  });
  const steerQueuedMessage = useCallback((threadId: string, queuedId: string) => {
    void steerQueuedMessageRef.current(threadId, queuedId);
  }, []);

  const stopThreadTree = async ({
    rootThreadId,
    stoppedText,
    spawnStoppedText,
    restoreRootQueueToComposer = false,
    requireInterrupt = false,
  }: {
    rootThreadId: string;
    stoppedText: string;
    spawnStoppedText: string;
    restoreRootQueueToComposer?: boolean;
    requireInterrupt?: boolean;
  }): Promise<boolean> => {
    const inflightStop = stoppingThreadTreesRef.current.get(rootThreadId);
    if (inflightStop) return requireInterrupt ? false : inflightStop;
    const runStop = (async (): Promise<boolean> => {
      if (!window.orion?.stopAgentTurn) return false;
      const state = useOrionStore.getState();
      const rootThread = state.threads.find((thread) => thread.id === rootThreadId);
      if (!rootThread) return false;
      const threadIds = descendantThreadIds(state.threads, rootThread.id);
      const hadPendingTurnStart = [...threadIds].some((id) => pendingTurnStartsRef.current.has(id));
      for (const id of threadIds) {
        stoppedPendingTurnGenRef.current.set(id, (stoppedPendingTurnGenRef.current.get(id) ?? 0) + 1);
      }
      // Turns its agent started on other machines (machine_run_agent) stop
      // there, and their queued follow-ups go (or they'd start again once that
      // machine reports them idle); their mirrors here keep the status that
      // machine reports.
      for (const candidate of state.threads) {
        if (candidate.id === rootThread.id || !threadIds.has(candidate.id) || !candidate.remote) continue;
        if ((candidate.queuedMessages?.length ?? 0) > 0) updateThread(candidate.id, { queuedMessages: [], queuePaused: undefined });
        const hostThreadId = candidate.remote.threadId;
        if (candidate.status === 'running' && hostThreadId && window.orion?.remoteStopTurn) {
          void window.orion
            .remoteStopTurn({ machineId: candidate.remote.machineId, threadId: hostThreadId })
            .catch(() => undefined)
            .finally(() => remoteThreadSync.refreshSoon(candidate.id));
        }
      }
      const stoppedThreads = state.threads.filter(
        (candidate) => threadIds.has(candidate.id) && (candidate.id === rootThread.id || !candidate.remote)
      );
      const runsByThread = mergeSynchronouslyTrackedRuns(
        activeRunsByThreadRef.current,
        runOutputMessages.current
      );
      const runsToStop: Array<{ threadId: string; runId: string }> = [];
      for (const candidate of stoppedThreads) {
        const runId = runsByThread.get(candidate.id);
        if (runId) runsToStop.push({ threadId: candidate.id, runId });
      }
      const hadPendingSubagentDelivery = [...threadIds].some(
        (id) => subagentReportThreadsRef.current.has(id) || takingSubagentReportsRef.current.has(id)
      );
      // Invalidate pending/in-flight subagent report deliveries BEFORE the
      // runsToStop early return: a report turn still awaiting transcript load or
      // workspace setup has no runId yet and must still be cancelled by Stop.
      clearPendingSubagentReports(threadIds);
      if (runsToStop.length === 0) {
        if (hadPendingTurnStart) {
          cancelPendingSteersAndCompletions(threadIds);
          const queued = rootThread.queuedMessages ?? [];
          if (queued.length > 0) {
            updateThread(rootThread.id, { queuedMessages: [], queuePaused: undefined });
          }
          if (restoreRootQueueToComposer && queued.length > 0) {
            const restorable = queued.filter((q) => !(q.continuation && isLegacySubagentReportText(q.text)));
            if (restorable.length > 0) {
              composerDraft.setText((current) => [...restorable.map((q) => q.text), current].filter(Boolean).join('\n\n'));
              composerDraft.setAttachments((current) => [...restorable.flatMap((q) => q.attachments ?? []), ...current]);
            }
          }
          for (const stoppedThread of stoppedThreads) {
            if (stoppedThread.status === 'running') updateThread(stoppedThread.id, { status: 'idle' });
            if (stoppedThread.id !== rootThread.id && (stoppedThread.queuedMessages?.length ?? 0) > 0) {
              updateThread(stoppedThread.id, { queuedMessages: [], queuePaused: undefined });
            }
          }
        }
        return hadPendingSubagentDelivery || hadPendingTurnStart;
      }

      // Stop cancellation is synchronous with the user's action. Any steering
      // refresh/save/IPC completion carrying an older generation must now exit
      // without restoring its prompt to the queue.
      cancelPendingSteersAndCompletions(threadIds);
      // Stop means "halt everything": clear every queued follow-up before any
      // active mapping is released, otherwise the queue-dispatch effect can
      // immediately start another turn. A local button restores only the root
      // queue to its visible composer; remote Stop has no local composer target
      // and deliberately discards it along with descendant queues.
      const queued = rootThread.queuedMessages ?? [];
      if (queued.length > 0) {
        updateThread(rootThread.id, { queuedMessages: [], queuePaused: undefined });
      }
      if (restoreRootQueueToComposer && queued.length > 0) {
        const restorable = queued.filter((q) => !(q.continuation && isLegacySubagentReportText(q.text)));
        if (restorable.length > 0) {
          composerDraft.setText((current) => [...restorable.map((q) => q.text), current].filter(Boolean).join('\n\n'));
          composerDraft.setAttachments((current) => [...restorable.flatMap((q) => q.attachments ?? []), ...current]);
        }
      }
      const pendingSpawnIds: string[] = [];

      for (const stoppedThread of stoppedThreads) {
        if (stoppedThread.status === 'running') updateThread(stoppedThread.id, { status: 'idle' });
        if (stoppedThread.id !== rootThread.id && (stoppedThread.queuedMessages?.length ?? 0) > 0) {
          updateThread(stoppedThread.id, { queuedMessages: [], queuePaused: undefined });
        }
        if (stoppedThread.spawnId) {
          updateThread(stoppedThread.id, { spawnId: undefined });
          pendingSpawnIds.push(stoppedThread.spawnId);
        }
        const reportingSpawnId = reportingSubagentSpawnsRef.current.get(stoppedThread.id);
        if (reportingSpawnId) {
          reportingSubagentSpawnsRef.current.delete(stoppedThread.id);
          if (!pendingSpawnIds.includes(reportingSpawnId)) pendingSpawnIds.push(reportingSpawnId);
        }
      }

      // Untrack and mark every run in the subtree stopped BEFORE the IPC calls:
      // interrupted result events can otherwise race in and mark them Finished.
      for (const { threadId: runThreadId, runId } of runsToStop) {
        const tracked = runOutputMessages.current.get(runId);
        runOutputMessages.current.delete(runId);
        clearActiveRun(runId);
        if (tracked) {
          appendToThreadMessage(tracked.threadId, tracked.messageId, `\n\n${stoppedText}`);
          updateThreadMessage(tracked.threadId, tracked.messageId, {
            status: 'stopped',
            completedAt: new Date().toISOString(),
            statusText: stoppedText,
          });
        } else {
          markUntrackedRunStopped(runThreadId, stoppedText);
        }
      }
      flushChunkBuffers();

      // Each Orion child is its own provider runtime, so terminate every active
      // run and dispose every descendant before unblocking the parent's tool.
      const interrupts = await Promise.allSettled(runsToStop.map(({ runId }) => window.orion.stopAgentTurn(runId, { terminateBackground: true })));
      await Promise.allSettled(
        stoppedThreads
          .filter((candidate) => candidate.id !== rootThread.id)
          .map((candidate) => disposeThreadRuntime(candidate.id))
      );
      for (const spawnId of pendingSpawnIds) {
        void window.orion?.reportSubagentResult?.({
          spawnId,
          ok: false,
          stopped: true,
          result: spawnStoppedText,
        });
      }
      return !requireInterrupt || interrupts.every((result) => result.status === 'fulfilled' && result.value);
    })();
    stoppingThreadTreesRef.current.set(rootThreadId, runStop);
    try {
      return await runStop;
    } finally {
      if (stoppingThreadTreesRef.current.get(rootThreadId) === runStop) {
        stoppingThreadTreesRef.current.delete(rootThreadId);
      }
    }
  };

  const stopActiveAgent = async () => {
    const remote = selectedThread?.remote;
    if (remote && selectedThreadId) {
      const stoppedThreadId = selectedThreadId;
      // Steers still on their way go back to the composer, not out to it.
      cancelPendingSteersAndCompletions([stoppedThreadId]);
      // Like a local Stop: the follow-ups waiting on this run go back to the
      // composer rather than out to that machine once it stops.
      const queued = selectedThread?.queuedMessages ?? [];
      if (queued.length > 0) {
        updateThread(stoppedThreadId, { queuedMessages: [], queuePaused: undefined });
        composerDraft.setText((current) => [...queued.map((q) => q.text), current].filter(Boolean).join('\n\n'));
        composerDraft.setAttachments((current) => [...queued.flatMap((q) => q.attachments ?? []), ...current]);
      }
      // Still starting there: stop it as soon as it has started (a stop that
      // arrives first would find nothing to stop).
      if (pendingTurnStartsRef.current.has(stoppedThreadId)) {
        stopRemoteAfterStartRef.current.add(stoppedThreadId);
        remoteActiveRunsRef.current.delete(stoppedThreadId);
        remoteThreadSync.clearStarted(stoppedThreadId);
        updateThread(stoppedThreadId, { status: 'idle' });
        return;
      }
      // Already stopping this remote thread: avoid firing duplicate stopTurn
      // requests that race with the in-flight stop on the host.
      if (stoppingRemoteThreadsRef.current.has(stoppedThreadId)) return;
      if (!remote.threadId || !window.orion?.remoteStopTurn) {
        remoteActiveRunsRef.current.delete(stoppedThreadId);
        remoteThreadSync.clearStarted(stoppedThreadId);
        updateThread(stoppedThreadId, { status: 'idle' });
        return;
      }
      const hostThreadId = remote.threadId;
      // Mark idle right away (like a local Stop) and suppress stale pre-stop
      // "running" refreshes/listings while the host tears down and persists
      // the stopped turn. Clearing start grace ensures stops within 15s of
      // starting accept the host's idle copy immediately.
      remoteActiveRunsRef.current.delete(stoppedThreadId);
      remoteThreadSync.markStopping(stoppedThreadId);
      updateThread(stoppedThreadId, { status: 'idle' });
      const stopPromise = (async () => {
        const result = await window.orion
          .remoteStopTurn({ machineId: remote.machineId, threadId: hostThreadId })
          .catch((error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : undefined }));
        const outcome = classifyRemoteStopOutcome(result);
        if (outcome.kind === 'failed') {
          // Unreachable or host failed to confirm: leave marked idle here; the
          // next refresh from that machine shows it running again if it still is.
          if (!pendingTurnStartsRef.current.has(stoppedThreadId)) {
            updateThread(stoppedThreadId, { status: 'idle' });
          }
          toast.error(
            `Could not stop the agent on ${remote.machineName}${outcome.error ? ` (${outcome.error})` : ''}. Marked stopped here; it may still be running there.`
          );
        }
      })().finally(() => {
        if (stoppingRemoteThreadsRef.current.get(stoppedThreadId) === stopPromise) {
          stoppingRemoteThreadsRef.current.delete(stoppedThreadId);
        }
        remoteThreadSync.clearStopping(stoppedThreadId);
        if (!pendingTurnStartsRef.current.has(stoppedThreadId)) {
          remoteThreadSync.refreshSoon(stoppedThreadId, { force: true, immediate: true });
        }
      });
      stoppingRemoteThreadsRef.current.set(stoppedThreadId, stopPromise);
      await stopPromise;
      return;
    }
    if (!activeRunId || !selectedThreadId) return;
    await stopThreadTree({
      rootThreadId: selectedThreadId,
      stoppedText: 'Stopped by user.',
      spawnStoppedText: 'Subagent run was stopped by the user before completing.',
      restoreRootQueueToComposer: true,
    });
  };

  const discardClaudeBackgroundTasks = useCallback(
    async (threadId: string, messageId: string, runId: string) => {
      // Clicked on a card in an open transcript, so it is loaded.
      const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
      const message = loadedMessages(threadId)?.find((candidate) => candidate.id === messageId);
      const intervention = message?.claudeBackgroundIntervention;
      if (!thread || !message || !intervention || intervention.runId !== runId) return;

      updateThreadMessage(threadId, messageId, {
        claudeBackgroundIntervention: {
          ...intervention,
          status: 'stopping',
          error: undefined,
        },
      });

      let result:
        | { ok: boolean; alreadySettled?: boolean; tasks?: string[]; error?: string }
        | undefined;
      try {
        result = await window.orion?.discardClaudeBackgroundShellTasks?.(runId);
      } catch (error) {
        result = {
          ok: false,
          error: error instanceof Error ? error.message : 'Durango Code could not stop the background processes.',
        };
      }

      const currentMessage = (await ensureThreadTranscript(threadId).catch(() => null))?.messages.find(
        (candidate) => candidate.id === messageId
      );
      const currentIntervention = currentMessage?.claudeBackgroundIntervention;
      if (!currentIntervention || currentIntervention.runId !== runId) return;

      if (!result?.ok) {
        updateThreadMessage(threadId, messageId, {
          claudeBackgroundIntervention: {
            ...currentIntervention,
            status: 'error',
            error: result?.error ?? 'Durango Code could not stop the background processes.',
          },
        });
        return;
      }

      updateThreadMessage(threadId, messageId, {
        claudeBackgroundIntervention: {
          ...currentIntervention,
          status: result.alreadySettled ? 'settled' : 'stopped',
          error: undefined,
        },
      });
      const currentRunId = activeRunsByThreadRef.current[threadId];
      // A newer foreground turn may have taken ownership while this click was
      // in flight. Resolve the historical card, but never finish that newer
      // work or clear its run mapping.
      if (currentRunId && currentRunId !== runId) return;
      if (currentRunId === runId) clearActiveRun(runId);
      const freshThread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
      if (freshThread?.status === 'running') {
        // Running: its transcript is loaded.
        const lastRun = [...(loadedMessages(threadId) ?? [])]
          .reverse()
          .find((candidate) => candidate.kind === 'agent-run');
        updateThread(threadId, { status: 'done' });
        notifyThreadFinished(threadId, 'done');
        if (lastRun?.status === 'done') {
          updateThreadMessage(threadId, lastRun.id, {
            statusText: result.alreadySettled
              ? 'Finished.'
              : 'Finished — background shell processes stopped by user.',
          });
        }
      }
    },
    [
      clearActiveRun,
      notifyThreadFinished,
      updateThread,
      updateThreadMessage,
    ]
  );

  // Remote runTurn/stopTurn commands from paired controllers (host side of
  // remote control). Executed exactly like local user actions so this
  // machine's UI and store remain authoritative; the outcome is reported back
  // to unblock the controller's pending request. Ref-forwarded (like
  // steerQueuedMessageRef) so the mount-once subscription always sees the
  // committed render's closures.
  const remoteCommandHandlerRef = useRef<
    (
      command: RemoteCommandRequest['command'],
      canPrepare: () => boolean,
      claimStart: (threadId?: string) => Promise<boolean>
    ) => Promise<RemoteCommandOutcome & { mirrored?: boolean }>
  >(async () => ({ ok: false, error: 'Remote commands are unavailable.' }));
  useLayoutEffect(() => {
    remoteCommandHandlerRef.current = async (command, canPrepare, claimStart) => {
      const state = useOrionStore.getState();
      // A thread that itself runs on another machine is that machine's to
      // drive (and isn't listed to controllers): no relaying through here.
      if (command.threadId && state.threads.find((candidate) => candidate.id === command.threadId)?.remote) {
        return { ok: false, error: 'That thread runs on another machine.' };
      }
      if (command.kind === 'setDispatchPersistence') {
        const { threadId, persistent } = command;
        if (!threadId || typeof persistent !== 'boolean' || !(await claimRemoteSideEffect(canPrepare, claimStart))) {
          return { ok: false, error: 'The settings request expired or was cancelled.' };
        }
        const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
        if (!thread || thread.remote || thread.subagent || pendingTurnStartsRef.current.has(threadId)) {
          return { ok: false, error: 'Thread unavailable or still starting. Retry the settings change later.' };
        }
        const model = findAgentModel(agentModelsRef.current, thread.modelId);
        if (model?.providerId !== 'codex' ||
            (persistent && !codexReasoningOptionsForModel(model).some((item) => item.value === 'persistent'))) {
          return { ok: false, error: 'Persistent mode is unavailable for this model. Check the Codex catalog.' };
        }
        const patch = remoteAgentSettingsPatch(thread, model, { persistent }) as Partial<Thread>;
        const effort = getEffectiveCodexReasoningEffort(model, { ...thread, ...patch }.codexReasoningEffort);
        if ((effort === 'persistent') !== persistent) return { ok: false, error: 'Unsupported persistence setting.' };
        if (Object.keys(patch).length) updateThread(threadId, patch);
        const runId = activeRunsByThreadRef.current[threadId];
        const run = runId && activeRunMetaRef.current.get(runId);
        let appliedToTurn = false;
        if (command.applyNow && command.liveDispatchId && command.callerAccessMode && runId && run && run.modelId === model.id &&
            isActiveDispatch(thread, useOrionStore.getState().transcripts[threadId]?.messages ?? [],
              command.liveDispatchId, runOutputMessages.current.get(runId)?.messageId) &&
            run.steerSupported && !run.isCodexGoal && normalizedProviderSettings.codex?.options?.codexStepSwitching) {
          const result = await window.orion?.codexStepSettings({
            threadId, runId, modelId: model.id, effort,
            tier: thread.codexServiceTier ?? defaultCodexServiceTier,
            persistenceCeiling: command.callerAccessMode,
          }).catch(() => null);
          appliedToTurn = result?.ok === true;
        }
        return { ok: true, threadId, modelId: model.id, reasoningEffort: effort, appliedToTurn };
      }
      if (command.kind === 'runTurn') {
        const promptText = command.durangoDispatch?.origin === 'chat' ? command.prompt ?? '' : (command.prompt ?? '').trim();
        if (!promptText && !(command.attachments?.length ?? 0)) return { ok: false, error: 'Empty prompt.' };
        // Main already dropped unknown access modes / effort values; re-validate
        // here so the thread never stores a value the local picker could not set.
        const requestedAccessMode =
          command.accessMode &&
          accessModeOptions.some((option) => option.value === command.accessMode)
            ? command.accessMode
            : undefined;
        const requestedReasoningEffort = command.reasoningEffort;
        const requestedCodexServiceTier =
          command.codexServiceTier === 'default' || command.codexServiceTier === 'priority'
            ? command.codexServiceTier
            : undefined;
        const requestedGrokServiceTier =
          command.grokServiceTier === 'default' || command.grokServiceTier === 'fast'
            ? command.grokServiceTier
            : undefined;
        const requestedClaudeContextWindow =
          command.claudeContextWindow === '200k' || command.claudeContextWindow === '1m'
            ? command.claudeContextWindow
            : undefined;
        let threadId: string;
        let createdThread = false;
        let turnModelId: string | undefined;
        let applyClaimedSettings: (() => void) | undefined;
        let followUpAccess: typeof requestedAccessMode;
        let saveAccessOnStart: (() => void) | undefined;
        if (command.threadId) {
          const thread = state.threads.find((candidate) => candidate.id === command.threadId);
          if (!thread) return { ok: false, error: 'Thread not found on this machine.' };
          const unsupportedError = remoteThreadRunError(thread.modelId);
          if (unsupportedError) return { ok: false, threadId: thread.id, error: unsupportedError };
          // A bot's follow-up (message_thread, delegate_task with thread_id)
          // to a thread waiting on one "Needs you" request is the person's
          // answer, relayed: it goes to that request as their reply, as the
          // card's Reply would, rather than bouncing off the waiting turn.
          if (command.durangoDispatch?.origin === 'bot' && command.durangoDispatch.followUp) {
            const { requests } = threadRequestsForBots(state.threads, thread.id);
            if (requests.length === 1) {
              const [request] = requests;
              if (!(await claimRemoteSideEffect(canPrepare, claimStart))) {
                return { ok: false, error: 'The follow-up expired or was cancelled.' };
              }
              const botName =
                command.durangoDispatch.botName?.trim() ||
                command.durangoDispatch.sourceLabel?.replace(/^your bot\s*/i, '').trim() ||
                command.source?.machineName ||
                'your bot';
              replyToUserAction(request.threadId ?? thread.id, request.id, botFollowUpReplyText(promptText), [], botName);
              return { ok: true, threadId: thread.id, answeredRequest: request.id };
            }
          }
          // React publishes activeRunsByThreadRef only after a render. The
          // output registry and pending-start set are updated synchronously,
          // so they close admission before a concurrent remote request can
          // launch a second process for the same thread.
          const synchronouslyTracked =
            pendingTurnStartsRef.current.has(thread.id) ||
            [...runOutputMessages.current.values()].some((tracked) => tracked.threadId === thread.id);
          if (
            synchronouslyTracked ||
            Boolean(activeRunsByThreadRef.current[thread.id])
          ) {
            return { ok: false, error: 'That thread is already running a turn.' };
          }
          // Same store action as the local model/access pickers. Unknown model
          // ids are silently ignored (matching the new-thread path), and the
          // terminal pseudo-model stays local-only.
          const patch: Partial<
            Pick<
              Thread,
              | 'modelId'
              | 'accessMode'
              | 'codexReasoningEffort'
              | 'codexServiceTier'
              | 'claudeReasoningEffort'
              | 'claudeContextWindow'
              | 'grokReasoningEffort'
              | 'grokServiceTier'
              | 'museReasoningEffort'
              | 'antigravityReasoningEffort'
              | 'openCodeReasoningEffort'
            >
          > = {};
          if (
            command.modelId &&
            command.modelId !== thread.modelId &&
            command.modelId !== claudeCodeCliModelId &&
            agentModelsRef.current.some((model) => model.id === command.modelId)
          ) {
            patch.modelId = command.modelId;
          }
          if (command.durangoDispatch?.threadAccess && (thread.subagent || !requestedAccessMode)) {
            return { ok: false, threadId: thread.id, error: 'This thread cannot accept the requested access mode.' };
          }
          if (requestedAccessMode) {
            const access = remoteThreadAccess(thread, requestedAccessMode, command.durangoDispatch);
            if ('error' in access) return { ok: false, threadId: thread.id, error: access.error };
            if (command.durangoDispatch?.threadAccess) {
              followUpAccess = access.mode;
              // The driver receives the selection directly. A failed launch must
              // not leave the picker elevated or overwrite a newer local choice.
              if (access.save) saveAccessOnStart = () => {
                const latest = findThread(useOrionStore.getState().threads, thread.id);
                if (latest && latest.projectId === thread.projectId && latest.accessMode === thread.accessMode) {
                  updateThread(thread.id, { accessMode: access.mode });
                }
              };
            } else if (access.save) patch.accessMode = access.mode;
          }
          // Apply provider-specific agent settings against the model that will
          // actually run (pending model switch, else the thread's current one).
          const targetModelId = patch.modelId ?? thread.modelId;
          turnModelId = targetModelId;
          const targetModel = findAgentModel(agentModelsRef.current, targetModelId);
          Object.assign(
            patch,
            remoteAgentSettingsPatch(thread, targetModel, {
              reasoningEffort: requestedReasoningEffort,
              persistent: command.persistent,
              codexServiceTier: requestedCodexServiceTier,
              grokServiceTier: requestedGrokServiceTier,
              claudeContextWindow: requestedClaudeContextWindow,
            }) as Partial<Thread>
          );
          if (Object.keys(patch).length > 0 || followUpAccess) {
            // Renderer preparation (including linked-task refresh below) may
            // outlive the remote command. Commit controller-requested thread
            // settings only after main atomically claims the command.
            applyClaimedSettings = () => {
              if (followUpAccess) {
                const latest = useOrionStore.getState().threads.find((item) => item.id === thread.id);
                if (!latest || latest.remote || latest.subagent || latest.projectId !== thread.projectId ||
                    latest.accessMode !== thread.accessMode) {
                  throw new Error('The thread or its access changed before launch. Check its settings and try again.');
                }
              }
              if (Object.keys(patch).length) updateThread(thread.id, patch);
            };
          }
          threadId = thread.id;
        } else {
          const project = findProjectById(state, command.projectId);
          if (!project) return { ok: false, error: 'Project not found on this machine.' };
          const initialRemoteHopDepth =
            typeof command.hopDepth === 'number' && command.hopDepth >= 1
              ? Math.floor(command.hopDepth)
              : command.fromAgent === true || Boolean(command.spawnedBy)
                ? 1
                : undefined;
          const initialRemoteOriginChain =
            Array.isArray(command.remoteOriginChain) && command.remoteOriginChain.length > 0
              ? command.remoteOriginChain
              : undefined;
          threadId = state.createThread(project.id, undefined, {
            ...(command.modelId && agentModelsRef.current.some((model) => model.id === command.modelId)
              ? { modelId: command.modelId }
              : {}),
            ...(requestedAccessMode ? { accessMode: requestedAccessMode } : {}),
            // An agent on the controller started it (machine_run_agent): its
            // subagent, not something the user started, so not in Recent here
            // either (still listed under its project).
            ...(command.spawnedBy ? { spawnedBy: command.spawnedBy, hiddenFromRecent: true } : {}),
            ...(initialRemoteHopDepth !== undefined ? { remoteHopDepth: initialRemoteHopDepth } : {}),
            ...(initialRemoteOriginChain ? { remoteOriginChain: initialRemoteOriginChain } : {}),
            ...(command.fleetWorkingDir ? { fleetWorkingDir: command.fleetWorkingDir } : {}),
            select: false,
          });
          createdThread = true;
          // createThread inherits effort from the last project thread; overlay
          // any controller-requested settings for the model that actually ran.
          const created = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
          if (created) {
            turnModelId = created.modelId;
            const targetModel = findAgentModel(agentModelsRef.current, created.modelId);
            const settingsPatch = remoteAgentSettingsPatch(created, targetModel, {
              reasoningEffort: requestedReasoningEffort,
              persistent: command.persistent,
              codexServiceTier: requestedCodexServiceTier,
              grokServiceTier: requestedGrokServiceTier,
              claudeContextWindow: requestedClaudeContextWindow,
            }) as Partial<Thread>;
            if (Object.keys(settingsPatch).length > 0) updateThread(threadId, settingsPatch);
          }
        }
        const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
        const unsupportedError = thread ? remoteThreadRunError(thread.modelId) : null;
        if (unsupportedError) {
          if (createdThread) useOrionStore.getState().deleteThread(threadId);
          return { ok: false, ...(createdThread ? {} : { threadId }), error: unsupportedError };
        }
        // A Durango dispatch (API / Durango MCP) that names a model or effort
        // this machine can't apply fails here rather than quietly running the
        // thread's own model or effort (main already resolved the model id).
        if (command.durangoDispatch && thread) {
          const dispatchModelId = turnModelId ?? thread.modelId;
          const dispatchModel = findAgentModel(agentModelsRef.current, dispatchModelId);
          let dispatchError: string | null = null;
          // findAgentModel maps a retired id to its successor: that is not the model asked for.
          if (command.modelId && dispatchModel?.id !== command.modelId) {
            dispatchError = `Durango Code on this machine has no model "${command.modelId}".`;
          } else if (command.persistent === true && (dispatchModel?.providerId !== 'codex' ||
            !codexReasoningOptionsForModel(dispatchModel).some((item) => item.value === 'persistent'))) {
            dispatchError = 'Persistent mode is unavailable for this model. Check the Codex catalog.';
          } else if (command.reasoningEffort) {
            const efforts = remoteModelEfforts(dispatchModel);
            const label = dispatchModel?.label ?? dispatchModelId;
            if (!requestedReasoningEffort || !efforts.includes(requestedReasoningEffort)) {
              dispatchError =
                efforts.length > 0
                  ? `${label} takes effort ${efforts.join(', ')}, not "${command.reasoningEffort}".`
                  : `${label} has no effort setting; leave effort out.`;
            }
          }
          if (dispatchError) {
            if (createdThread) useOrionStore.getState().deleteThread(threadId);
            return { ok: false, ...(createdThread ? {} : { threadId }), error: dispatchError };
          }
        }
        // Orion-native slash commands do not belong to an agent's ordinary
        // prompt stream. In particular, Codex `/review` must use
        // `review/start`; sending the text through a generic remote run makes
        // the model see it as prose and silently skips the dedicated reviewer.
        // Parse on the authoritative host so existing web clients gain the fix
        // as soon as Desktop is updated. Claude's own `/review` remains an
        // ordinary Claude slash command and deliberately falls through.
        // Dispatches need the normal turn's startup, access and settlement
        // tracking even when the brief itself begins with /review.
        const reviewCommand = command.durangoDispatch ? null : parseCodexReviewCommand(promptText);
        const turnModel = findAgentModel(
          agentModelsRef.current,
          turnModelId ?? thread?.modelId ?? defaultAgentModelId
        );
        if (thread && reviewCommand && turnModel?.providerId === 'codex') {
          if ('error' in reviewCommand && reviewCommand.error !== undefined) {
            if (createdThread) useOrionStore.getState().deleteThread(threadId);
            return {
              ok: false,
              ...(createdThread ? {} : { threadId }),
              error: reviewCommand.error,
            };
          }
          if (!(await claimRemoteSideEffect(canPrepare, () => claimStart(threadId)))) {
            if (createdThread) useOrionStore.getState().deleteThread(threadId);
            return { ok: false, error: 'The remote review command expired or was cancelled.' };
          }
          applyClaimedSettings?.();
          const latestThread = useOrionStore
            .getState()
            .threads.find((candidate) => candidate.id === threadId);
          const synchronouslyTracked =
            pendingTurnStartsRef.current.has(threadId) ||
            [...runOutputMessages.current.values()].some((tracked) => tracked.threadId === threadId);
          if (
            !latestThread ||
            synchronouslyTracked ||
            Boolean(activeRunsByThreadRef.current[threadId])
          ) {
            if (createdThread && latestThread) useOrionStore.getState().deleteThread(threadId);
            return {
              ok: false,
              ...(createdThread ? {} : { threadId }),
              error: latestThread
                ? 'That thread is already running a turn.'
                : 'Thread not found on this machine.',
            };
          }
          const reviewBotTrigger =
            command.botTurnTrigger ??
            (command.fromAgent === true
              ? {
                  trigger: 'external' as const,
                  surface: command.source?.machineName?.trim()
                    ? `another agent on ${command.source.machineName.trim()}`
                    : 'another agent',
                }
              : { trigger: 'person' as const, surface: command.source?.machineName?.trim() || 'remote' });
          const result = await startReviewForThread(threadId, promptText, reviewCommand.review, reviewBotTrigger);
          if (!result.ok && createdThread) useOrionStore.getState().deleteThread(threadId);
          return result.ok
            ? { ok: true, threadId }
            : { ok: false, ...(createdThread ? {} : { threadId }), error: result.error };
        }
        // Durango dispatch (main: durango-dispatch.js): a fresh thread, or a
        // follow-up in an existing one (from the API / Durango MCP). Leave a
        // visible note that the turn came from outside.
        const dispatch =
          command.durangoDispatch && thread && (createdThread || command.durangoDispatch.followUp)
            ? command.durangoDispatch
            : null;
        const fromChat = dispatch?.origin === 'chat' && dispatch.hasSourceChat;
        const dispatchSource =
          dispatch?.sourceLabel ??
          (dispatch?.origin === 'bot' ? 'your bot' : 'Durango Chat');
        // A follow-up's outcome is its own run, not the thread's first one.
        const dispatchRunOffset =
          dispatch && !createdThread
            ? thread!.summary.agentRunCount
            : 0;
        if (dispatch && !createdThread) {
          const accessLabel =
            accessModeOptions.find((option) => option.value === (followUpAccess ?? requestedAccessMode ?? thread!.accessMode))?.label ??
            'Read only';
          const applySettings = applyClaimedSettings;
          applyClaimedSettings = () => {
            applySettings?.();
            addMessageToThread(threadId, {
              role: 'system',
              content:
                `Follow-up sent remotely from ${dispatchSource}${dispatch.sourceUrl ? ` (${dispatch.sourceUrl})` : ''}. ` +
                `Access: ${accessLabel}.` +
                (fromChat ? '' : ' Review the changes before you ship them.'),
            });
          };
        } else if (dispatch) {
          // A bot's thread is titled after its task (threads from older versions start with a project-notes block).
          const firstLine =
            dispatch.title?.trim() ||
            (promptText
              .replace(/^\[Project notes: [^\]]*\][\s\S]*?\[\/Project notes\]\s*/, '')
              .split('\n')
              .map((line) => line.trim())
              .find((line) => line && !/^\[(Started|Sent) from /.test(line)) ?? '');
          const title = firstLine.length > 60 ? `${firstLine.slice(0, 59).trimEnd()}…` : firstLine;
          if (title) updateThread(threadId, { title });
          // A bot's thread: record which bot started it.
          if (dispatch.origin === 'bot') {
            const botId =
              typeof dispatch.botId === 'string' && dispatch.botId.trim() ? dispatch.botId.trim().slice(0, 128) : undefined;
            const rawBotName =
              typeof dispatch.botName === 'string' && dispatch.botName.trim()
                ? dispatch.botName.trim()
                : typeof dispatch.sourceLabel === 'string'
                  ? dispatch.sourceLabel.replace(/^your bot(?: |$)/, '').trim()
                  : '';
            const botName = rawBotName.slice(0, 80) || undefined;
            updateThread(threadId, {
              ...(botName ? { startedByBot: botName } : !botId ? { startedByBot: 'bot' } : {}),
              ...(botId ? { startedByBotId: botId } : {}),
              startedByBotDispatchId: dispatch.id,
            });
          }
          const accessLabel =
            accessModeOptions.find((option) => option.value === requestedAccessMode)?.label ?? 'Read only';
          const accessClampedByMachine =
            (dispatch.requestedAccessMode === 'full-access' && requestedAccessMode !== 'full-access') ||
            ((dispatch.requestedAccessMode === 'workspace-write' || dispatch.requestedAccessMode === 'auto-edit') &&
              requestedAccessMode === 'read-only');
          addMessageToThread(threadId, {
            role: 'system',
            content:
              `${dispatch.origin === 'bot' ? 'Started by' : 'Started remotely from'} ${dispatchSource}${dispatch.sourceUrl ? ` (${dispatch.sourceUrl})` : ''}. ` +
              `Access: ${accessLabel}${accessClampedByMachine ? ' (this Mac\'s limit for agents started from Durango)' : ''}.` +
              (fromChat
                ? ''
                : dispatch.origin === 'bot'
                  ? ' The prompt came from your bot; review the changes before you ship them.'
                  : dispatch.origin === 'api'
                    ? ' The prompt came from an app connected to your Durango account; review the changes before you ship them.'
                    : ' The prompt came from your chat and may quote chat or memory content; review the changes before you ship them.'),
          });
        }
        const remoteBotTurnTrigger =
          dispatch?.origin === 'bot'
            ? null
            : command.botTurnTrigger ??
              (command.fromAgent === true
                ? {
                    trigger: 'external' as const,
                    surface: command.source?.machineName?.trim()
                      ? `another agent on ${command.source.machineName.trim()}`
                      : 'another agent',
                  }
                : dispatch?.origin === 'api'
                  ? {
                      trigger: 'external' as const,
                      surface: dispatch.sourceLabel?.trim() || 'a connected app (API)',
                    }
                  : dispatch?.origin === 'chat'
                    ? {
                        trigger: 'person' as const,
                        surface: dispatch.sourceLabel?.trim() || 'Durango Chat',
                      }
                    : {
                        trigger: 'person' as const,
                        surface: command.source?.machineName?.trim() || 'remote',
                      });
        const startGen = stoppedPendingTurnGenRef.current.get(threadId) ?? 0;
        const sourceDeviceId = !command.durangoDispatch ? command.source?.machineId : undefined;
        let remoteClaimed = false;
        const claimRemoteRunStart = async (claimedId?: string) => {
          const ok = await claimStart(claimedId);
          if (ok) remoteClaimed = true;
          return ok;
        };
        const isRemoteTurnCancelled = () => {
          if ((stoppedPendingTurnGenRef.current.get(threadId) ?? 0) !== startGen) return true;
          if (!remoteClaimed && !canPrepare()) return true;
          if (sourceDeviceId) {
            const liveRemote = remoteControlStateRef.current;
            if (liveRemote?.available) {
              if (!liveRemote.host?.enabled) return true;
              if (!liveRemote.host.devices.some((device) => device.id === sourceDeviceId)) return true;
            }
          }
          return false;
        };
        const start = thread
          ? startTurnForThreadRef.current?.(
              threadId,
              promptText,
              // Files the controller sent, already saved here (main).
              Array.isArray(command.attachments) ? command.attachments : [],
              claimRemoteRunStart,
              applyClaimedSettings,
              typeof command.context === 'string' ? command.context : undefined,
              command.fromAgent === true,
              remoteBotTurnTrigger,
              {
                shouldCancel: isRemoteTurnCancelled,
                followUpAccess,
                suppressPromptSuggestions: command.suppressPromptSuggestions,
                ...(typeof command.hopDepth === 'number' ||
                (Array.isArray(command.remoteOriginChain) && command.remoteOriginChain.length > 0) ||
                command.fromAgent === true
                  ? {
                      hopDepth:
                        typeof command.hopDepth === 'number'
                          ? command.hopDepth
                          : command.fromAgent === true
                            ? 1
                            : undefined,
                      remoteOriginChain: command.remoteOriginChain,
                    }
                  : {}),
              }
            )
          : undefined;
        if (!start) {
          if (createdThread) {
            useOrionStore.getState().deleteThread(threadId);
          }
          return { ok: false, error: 'The agent turn could not start.' };
        }
        let result: ThreadTurnStartResult;
        try {
          result = await start;
        } catch (error) {
          if (createdThread) {
            useOrionStore.getState().deleteThread(threadId);
          }
          return {
            ok: false,
            error: error instanceof Error ? error.message : 'The agent turn could not start.',
          };
        }
        if (!result.ok && createdThread) {
          useOrionStore.getState().deleteThread(threadId);
        }
        const startedModelId = result.ok ? result.settings?.modelId : undefined;
        const isCodex = startedModelId?.startsWith('codex:') === true;
        const supportsSteer = modelSupportsSteer(startedModelId);
        let steerRunId: string | undefined;
        if (result.ok && dispatch && (followUpAccess || isCodex || (fromChat && supportsSteer))) {
          const startup = await result.startup;
          if (!startup.ok) return { ok: false, threadId, error: startup.error || 'The agent could not start.' };
          if (fromChat && supportsSteer) {
            steerRunId = startup.runId;
          }
          saveAccessOnStart?.();
          // The driver's current model catalog may differ from the picker's.
          if (isCodex && result.settings) result.settings.reasoningEffort = startup.codexReasoningEffort;
        }
        if (result.ok && dispatch) {
          // From here the settle watcher reports the outcome to Durango Chat.
          const runMessageId = useOrionStore.getState().transcripts[threadId]?.messages
            .filter((message) => message.role === 'agent' && message.kind === 'agent-run')[dispatchRunOffset]?.id;
          updateThread(threadId, {
            durangoDispatch: {
              id: dispatch.id,
              ...(dispatch.claimAttempt ? { claimAttempt: dispatch.claimAttempt } : {}),
              sourceUrl: dispatch.sourceUrl,
              startedAt: new Date().toISOString(),
              ...(dispatchRunOffset ? { runOffset: dispatchRunOffset } : {}),
              ...(runMessageId ? { runMessageId } : {}),
              ...(!createdThread ? { followUp: true } : {}),
            },
          });
        }
        const startedThread = useOrionStore.getState().threads.find((t) => t.id === threadId);
        const startedEffort = activeThreadReasoningEffort(startedThread);
        return result.ok
          ? {
              ok: true,
              threadId,
              ...(dispatch ? { threadTitle: startedThread?.title } : {}),
              ...(steerRunId ? { steerRunId } : {}),
              ...(startedThread?.modelId ? { modelId: startedThread.modelId } : {}),
              ...(startedEffort ? { reasoningEffort: startedEffort } : {}),
              ...(!followUpAccess && startedThread?.accessMode ? { accessMode: startedThread.accessMode } : {}),
              ...(dispatch ? result.settings : {}),
            }
          : { ok: false, ...(createdThread ? {} : { threadId }), error: result.error };
      }
      if (command.kind === 'addProject') {
        // A Durango Source checkout main cloned for a run from Durango or a
        // paired machine. Added like a folder the user picked, except that it
        // doesn't take over the sidebar selection or open a thread.
        const projectPath = command.projectPath ?? '';
        if (!projectPath) return { ok: false, error: 'Missing project path.' };
        const existing = state.projects.find(
          (project) => normalizeRepositoryPath(project.path) === normalizeRepositoryPath(projectPath)
        );
        if (existing) return { ok: true, projectId: existing.id };
        if (!(await claimRemoteSideEffect(canPrepare, claimStart))) {
          return { ok: false, error: 'Adding the project expired or was cancelled.' };
        }
        const before = useOrionStore.getState();
        const name = command.projectName?.trim() || (await window.orion?.basename(projectPath)) || projectPath;
        const projectId = before.addProject({ name, path: projectPath });
        useOrionStore.setState({
          selectedProjectId: before.selectedProjectId,
          ...(before.workspacePath ? { workspacePath: before.workspacePath } : {}),
        });
        return { ok: true, projectId };
      }
      if (command.kind === 'btw') {
        const { threadId, btw } = command;
        if (!threadId || !btw || !findThread(state.threads, threadId)) {
          return { ok: false, error: 'Thread not found on this machine.' };
        }
        // A controller can ask about a thread that isn't open on the host.
        // Load it before checking the latest session and anchoring the aside.
        const release = holdThreadTranscript(threadId);
        try {
          if (!(await loadThreadMessages(threadId))) return { ok: false, error: TRANSCRIPT_UNAVAILABLE_ERROR };
          if (!(await claimRemoteSideEffect(canPrepare, claimStart))) {
            return { ok: false, error: 'The /btw request expired or was cancelled.' };
          }
          const thread = findThread(useOrionStore.getState().threads, threadId);
          if (!thread || thread.remote) return { ok: false, error: 'Thread no longer available on this machine.' };
          if (btw.action === 'dismiss') {
            dismissBtwExchange(threadId, btw.exchangeId);
            return { ok: true, threadId };
          }
          if (btw.action === 'branch') {
            const id = await state.branchThread(threadId, { select: false, btwId: btw.exchangeId });
            return id ? { ok: true, threadId: id } : { ok: false, error: 'The side conversation is unavailable.' };
          }
          if (btw.action === 'reply') {
            return { ...askBtwQuestion(threadId, btw.question, undefined, btw.exchangeId), threadId };
          }
          if (btw.action === 'ask') return { ...askBtwQuestion(threadId, btw.question, btw), threadId };
          return { ok: false, error: 'Invalid side conversation action.' };
        } finally {
          release();
        }
      }
      if (command.kind === 'retryTurn') {
        const threadId = command.threadId ?? '';
        const messageId = command.messageId ?? '';
        const mode = command.mode === 'retry' ? 'retry' : command.mode === 'continue' ? 'continue' : null;
        if (!threadId || !messageId || !mode) {
          return { ok: false, error: 'Invalid retry request.' };
        }
        if (!state.threads.some((candidate) => candidate.id === threadId)) {
          return { ok: false, error: 'Thread not found on this machine.' };
        }
        if (!(await claimRemoteSideEffect(canPrepare, claimStart))) {
          return { ok: false, error: 'The remote Retry command expired or was cancelled.' };
        }
        const release = holdThreadTranscript(threadId);
        try {
          if (
            !(await loadThreadMessages(threadId)) &&
            findThread(useOrionStore.getState().threads, threadId)
          ) {
            return { ok: false, error: TRANSCRIPT_UNAVAILABLE_ERROR };
          }
          return await handleContinueRetryableErrorRef.current(threadId, messageId, mode);
        } finally {
          release();
        }
      }
      if (command.kind === 'stopTurn') {
        const threadId = command.threadId ?? '';
        if (!(await claimRemoteSideEffect(canPrepare, claimStart))) {
          return { ok: false, error: 'The remote Stop command expired or was cancelled.' };
        }
        // Claiming yields to main, so resolve the thread again only after main
        // has atomically confirmed that this command is still authorized.
        const current = useOrionStore.getState();
        const thread = current.threads.find((candidate) => candidate.id === threadId);
        if (command.stopDispatchId) {
          const runId = mergeSynchronouslyTrackedRuns(activeRunsByThreadRef.current, runOutputMessages.current).get(threadId);
          const messageId = runId && runOutputMessages.current.get(runId)?.messageId;
          if (!isActiveDispatch(thread, current.transcripts[threadId]?.messages ?? [], command.stopDispatchId, messageId)) {
            return { ok: false, error: 'That dispatch is no longer the running turn.' };
          }
        }
        if (thread && remoteThreadRuntime(thread.modelId) === 'terminal') {
          if (thread.status !== 'running') {
            void flushOrionThreadsSave();
            return { ok: false, error: 'No running turn on that thread.' };
          }
          if (!window.orion?.terminalKill) {
            return { ok: false, error: 'The Claude Code terminal runtime is unavailable.' };
          }
          const stopped = await window.orion.terminalKill(threadId);
          if (!stopped) {
            if (!command.stopDispatchId) {
              updateThread(threadId, { status: 'idle' });
              await flushOrionThreadsSave();
              return { ok: true, threadId };
            }
            return { ok: false, error: 'No running turn on that thread.' };
          }
          updateThread(threadId, { status: 'idle' });
          return { ok: true, threadId };
        }
        const stoppedText = command.handoverTargetName
          ? `Paused for handover to ${command.handoverTargetName}.`
          : `Stopped remotely${
              command.source?.machineName ? ` from ${command.source.machineName}` : ''
            }.`;
        const stopped = await stopThreadTree({
          rootThreadId: threadId,
          requireInterrupt: Boolean(command.stopDispatchId),
          stoppedText,
          spawnStoppedText: 'Subagent run was stopped by a paired remote machine before completing.',
        });
        if (!stopped) {
          const latest = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
          if (
            !command.stopDispatchId &&
            latest?.status === 'running' &&
            !activeRunsByThreadRef.current[threadId] &&
            !pendingTurnStartsRef.current.has(threadId) &&
            !mergeSynchronouslyTrackedRuns(activeRunsByThreadRef.current, runOutputMessages.current).has(threadId)
          ) {
            const stoppedAt = new Date().toISOString();
            for (const message of loadedMessages(threadId) ?? []) {
              if (message.status === 'running') {
                updateThreadMessage(threadId, message.id, {
                  status: 'stopped',
                  completedAt: message.completedAt ?? stoppedAt,
                  statusText: stoppedText,
                });
              }
            }
            updateThread(threadId, { status: 'idle' });
            await flushOrionThreadsSave();
            return { ok: true, threadId };
          }
          void flushOrionThreadsSave();
          return { ok: false, error: 'No running turn on that thread.' };
        }
        if (command.handoverTargetName && !(await flushOrionThreadsSave())) {
          return { ok: false, error: 'Could not save the paused thread. Retry after saving.' };
        }
        return { ok: true, threadId };
      }
      if (command.kind === 'steerTurn') {
        // A paired controller's "Steer now": the same steer as this machine's
        // own, so the steered message shows here and in every mirror. The
        // controller keeps the message until it is in the turn: anything that
        // can't go in is handed back, never queued here.
        const threadId = command.threadId ?? '';
        const promptText = command.liveDispatchId ? command.prompt ?? '' : (command.prompt ?? '').trim();
        const attachments = command.attachments ?? [];
        if (!promptText && attachments.length === 0) return { ok: false, error: 'Empty prompt.' };
        const targetThread = state.threads.find((candidate) => candidate.id === threadId);
        if (!targetThread) {
          return { ok: false, error: 'Thread not found on this machine.' };
        }
        if (command.callerAccessMode) {
          const modeRank: Record<string, number> = {
            'read-only': 0,
            'workspace-write': 1,
            auto: 1,
            'full-access': 2,
          };
          const targetEffectiveMode =
            typeof targetThread.accessMode === 'string' && targetThread.accessMode.trim()
              ? targetThread.accessMode.trim()
              : 'full-access';
          const targetRank = targetEffectiveMode in modeRank ? modeRank[targetEffectiveMode] : 2;
          const callerRank =
            typeof command.callerAccessMode === 'string' && command.callerAccessMode in modeRank
              ? modeRank[command.callerAccessMode]
              : 0;
          if (targetRank > callerRank) {
            return {
              ok: false,
              threadId,
              error: 'Cannot steer a thread with higher access permissions than the caller.',
            };
          }
        }
        // A Chat dispatch is bound to the driver run that started it. A
        // thread can still carry its stamp during a later manual turn.
        const matchesDispatch = () => {
          if (!command.liveDispatchId) return true;
          const current = useOrionStore.getState();
          const thread = current.threads.find(candidate => candidate.id === threadId);
          const run = steerTargetForThread(threadId);
          return !!thread && !thread.remote && !thread.subagent && thread.projectId === command.projectId &&
            thread.accessMode === targetThread.accessMode && !!command.callerAccessMode &&
            !!run && run.runId === command.runId && providerSupportsSteer(run.agentModel.providerId) &&
            isActiveDispatch(thread, current.transcripts[threadId]?.messages ?? [], command.liveDispatchId,
              runOutputMessages.current.get(run.runId)?.messageId);
        };
        if (!command.liveDispatchId) {
          const hasLiveTurn = Boolean(
            activeRunsByThreadRef.current[threadId] ||
              pendingTurnStartsRef.current.has(threadId) ||
              mergeSynchronouslyTrackedRuns(activeRunsByThreadRef.current, runOutputMessages.current).has(threadId) ||
              (remoteThreadRuntime(targetThread.modelId) === 'terminal' && targetThread.status === 'running')
          );
          if (!hasLiveTurn) {
            if (targetThread.status === 'running') {
              const now = new Date().toISOString();
              for (const message of loadedMessages(threadId) ?? []) {
                if (message.status === 'running') {
                  updateThreadMessage(threadId, message.id, {
                    status: 'stopped',
                    completedAt: message.completedAt ?? now,
                    statusText: 'Interrupted by app restart.',
                  });
                }
              }
              updateThread(threadId, { status: 'idle' });
            }
            void flushOrionThreadsSave();
            return { ok: false, threadId, notRunning: true, error: 'No running turn on that thread.' };
          }
        }
        if (!steerTargetForThread(threadId) || !matchesDispatch()) {
          return { ok: false, threadId, error: 'That turn cannot be steered.' };
        }
        // Reserved now, before any await, so a Stop from here on cancels it.
        // The claim is the commit point, right before the message goes in:
        // a command that expired first never reaches the turn.
        let claimed = true;
        let validationError: string | null = null;
        const outcome = await steeringCoordinatorRef.current.enqueue(threadId, (cancelled: () => boolean) =>
          performSteerWithContent(threadId, promptText, attachments, cancelled, {
            queueFallback: false,
            sameTurnOnly: !!command.liveDispatchId,
            humanInput:
              command.fromAgent !== true &&
              command.source?.machineId !== 'durango-bot' &&
              !(typeof command.hopDepth === 'number' && command.hopDepth >= 1) &&
              !command.liveDispatchId,
            clientUserMessageId: command.clientUserMessageId,
            beforeInject: async () => {
              claimed = matchesDispatch() && await claimRemoteSideEffect(canPrepare, () => claimStart(threadId)) && matchesDispatch();
              if (claimed) {
                const steerHopDepth =
                  typeof command.hopDepth === 'number' && command.hopDepth >= 1
                    ? Math.floor(command.hopDepth)
                    : command.fromAgent === true
                      ? 1
                      : 0;
                if (steerHopDepth >= 1) {
                  const latestThread = useOrionStore
                    .getState()
                    .threads.find((candidate) => candidate.id === threadId);
                  const prev = existingRemoteHopForThread(threadId, latestThread);
                  const nextHopDepth = Math.max(prev?.hopDepth ?? 0, steerHopDepth);
                  const mergedChain = [
                    ...new Set([...(prev?.remoteOriginChain ?? []), ...(command.remoteOriginChain ?? [])]),
                  ];
                  remoteTurnHopByThreadRef.current.set(threadId, {
                    hopDepth: nextHopDepth,
                    ...(mergedChain.length > 0 ? { remoteOriginChain: mergedChain } : {}),
                  });
                  updateThread(threadId, {
                    remoteHopDepth: nextHopDepth,
                    ...(mergedChain.length > 0 ? { remoteOriginChain: mergedChain } : {}),
                  });
                }
              }
              return claimed;
            },
            onValidationError: (message) => {
              validationError = message;
            },
          })
        );
        if (outcome === 'steered') return { ok: true, threadId };
        if (outcome === 'unconfirmed') {
          return { ok: false, threadId, deliveryUnconfirmed: true, error: 'Steer delivery could not be confirmed.' };
        }
        return {
          ok: false,
          threadId,
          error: validationError
            ? validationError
            : !claimed
              ? 'The steer expired or was cancelled.'
              : outcome === 'cancelled'
                ? 'The turn was stopped before the message reached it.'
                : 'That turn cannot be steered.',
        };
      }
      if (command.kind === 'answerQuestion') {
        // A paired controller answering a question this machine's agent asked:
        // exactly what this machine's own question card does.
        const threadId = command.threadId ?? '';
        // Its subagents' questions too (controllers show them on the thread).
        const pending = (
          await Promise.all(
            threadFamilyIds(state.threads, threadId).map(async (id) => [
              ...((await window.orion?.getCodexQuestions?.(id)) ?? []),
              ...((await window.orion?.getClaudeQuestions?.(id)) ?? []),
            ])
          )
        ).flat();
        const request = pending.find(
          (candidate) =>
            candidate.runId === command.runId && String(candidate.requestId) === String(command.requestId)
        ) as CodexQuestionRequest | undefined;
        if (!request) return { ok: false, error: 'This question is no longer waiting for an answer.' };
        const answers = command.answers ?? {};
        const dismissing = command.op === 'dismiss';
        if (dismissing && !canDismissQuestion(request)) return { ok: false, error: 'This request cannot be dismissed.' };
        if (!dismissing && !questionAnswersComplete(request, (id) => answers[id] ?? [])) {
          return { ok: false, error: 'Complete all required fields.' };
        }
        if (!(await claimRemoteSideEffect(canPrepare, claimStart))) {
          return { ok: false, error: 'The answer expired or was cancelled.' };
        }
        const accepted = await resolveLocalQuestion(request, dismissing ? { op: 'dismiss' } : { answers }, answerAsyncQuestion);
        if (accepted && !request.async) {
          recordBotRequestResolution(state.threads, {
            threadId: request.threadId,
            requestId: String(request.requestId),
            kind: 'input',
            text: pendingInputCardText(request),
            op: dismissing ? 'dismiss' : 'answered',
            by: 'person',
          });
        }
        return accepted
          ? { ok: true, threadId }
          : { ok: false, error: 'This question is no longer waiting for an answer.' };
      }
      if (command.kind === 'threadTurnState') {
        // A bot's look before it messages a thread (bot-thread-tools.js
        // routeMessage, answer_thread_request): whether a turn runs, and the
        // "Needs you" requests it waits on (its subagents' too, as on its card).
        const threadId = command.threadId ?? '';
        const thread = state.threads.find((candidate) => candidate.id === threadId);
        if (!thread) return { ok: false, error: 'Thread not found on this machine.' };
        const running =
          thread.status === 'running' ||
          pendingTurnStartsRef.current.has(threadId) ||
          [...runOutputMessages.current.values()].some((tracked) => tracked.threadId === threadId) ||
          Boolean(activeRunsByThreadRef.current[threadId]);
        return { ok: true, threadId, running, ...threadRequestsForBots(state.threads, threadId) };
      }
      if (command.kind === 'userAction') {
        // Done / Reply / Dismiss / Watch from a paired controller, through the
        // same handlers as this machine's own action cards.
        const actionId = command.actionId ?? '';
        // The action may be a subagent's (controllers show them on the thread
        // they list): find the thread that asked.
        const family = threadFamilyIds(state.threads, command.threadId ?? '');
        const threadId =
          family.find((id) =>
            state.threads.find((candidate) => candidate.id === id)?.userActions?.some((action) => action.id === actionId)
          ) ?? '';
        if (!threadId) return { ok: false, error: 'That action is no longer waiting.' };
        // A bot answering for the person (answer_thread_request) presses Done,
        // Reply or X, never a secret card's Save.
        const byBot = command.answeredBy?.botName?.trim() || undefined;
        if (byBot) {
          if (command.op !== 'done' && command.op !== 'reply' && command.op !== 'dismiss') {
            return { ok: false, error: 'Invalid user action operation.' };
          }
          const asked = state.threads
            .find((candidate) => candidate.id === threadId)
            ?.userActions?.find((action) => action.id === actionId);
          if (asked?.secret) {
            return { ok: false, error: 'That is a secret request: only the person can answer it, on its card in Durango Code.' };
          }
        }
        if (!(await claimRemoteSideEffect(canPrepare, claimStart))) {
          return { ok: false, error: 'The action expired or was cancelled.' };
        }
        if (command.op === 'done') markUserActionDone(threadId, actionId, byBot);
        else if (command.op === 'reply') {
          replyToUserAction(threadId, actionId, command.reply ?? '', Array.isArray(command.attachments) ? command.attachments : [], byBot);
        } else if (command.op === 'dismiss') dismissUserAction(threadId, actionId, { byBot });
        else if (command.op === 'watch') setUserActionWatching(threadId, actionId, command.watching === true);
        else if (command.op === 'secret' && command.secretAnswer) {
          const error = await answerSecretRequest(threadId, actionId, command.secretAnswer);
          if (error) return { ok: false, error };
        } else return { ok: false, error: 'Invalid user action operation.' };
        return { ok: true, threadId };
      }
      if (command.kind === 'threadState') {
        // Settle, unsettle, snooze, unsnooze, pin or unpin from a paired
        // controller's mirror or a bot (manage_thread): filed here exactly as
        // this machine's own buttons would.
        const threadId = command.threadId ?? '';
        const sidebarState = command.sidebarState ?? {};
        if (!state.threads.some((candidate) => candidate.id === threadId)) {
          return { ok: false, error: 'Thread not found on this machine.' };
        }
        if (!(await claimRemoteSideEffect(canPrepare, claimStart))) {
          return { ok: false, error: 'The command expired or was cancelled.' };
        }
        const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
        if (!thread) return { ok: false, error: 'Thread not found on this machine.' };
        const updates: Partial<Thread> = {};
        const changedKeys: (keyof ThreadSidebarState)[] = [];
        if (sidebarState.settledAt) {
          // Like settleThread: a thread running or starting a turn stays in the sidebar.
          if (
            thread.status === 'running' ||
            pendingTurnStartsRef.current.has(threadId) ||
            Boolean(activeRunsByThreadRef.current[threadId])
          ) {
            return { ok: false, threadId, error: 'That thread is running a turn: settle it only once its work is finished.' };
          }
          if (!thread.settledAt) {
            Object.assign(updates, {
              settledAt: sidebarState.settledAt,
              snoozedAt: undefined,
              wokeAt: undefined,
              wokeReason: undefined,
              finishedUnseenAt: undefined,
              surfacedAt: undefined,
            });
            changedKeys.push('settledAt', 'snoozedAt');
          }
        } else if ('settledAt' in sidebarState && thread.settledAt) {
          updates.settledAt = undefined;
          changedKeys.push('settledAt');
        }
        if ('snoozedAt' in sidebarState && !updates.settledAt && !sidebarState.settledAt) {
          if (sidebarState.snoozedAt) {
            if (!thread.snoozedAt) {
              Object.assign(updates, { snoozedAt: sidebarState.snoozedAt, wokeAt: undefined, wokeReason: undefined });
              changedKeys.push('snoozedAt');
            }
          } else if (thread.snoozedAt) {
            updates.snoozedAt = undefined;
            changedKeys.push('snoozedAt');
          }
        }
        if (sidebarState.pinnedAt) {
          if (!thread.pinnedAt) {
            updates.pinnedAt = sidebarState.pinnedAt;
            changedKeys.push('pinnedAt');
          }
        } else if ('pinnedAt' in sidebarState && thread.pinnedAt) {
          Object.assign(updates, { pinnedAt: undefined, unpinnedAt: new Date().toISOString(), hiddenFromRecent: false });
          changedKeys.push('pinnedAt');
        }
        if (Object.keys(updates).length > 0) {
          updateThread(threadId, updates);
          if (changedKeys.length > 0) sendSidebarStateToHost(threadId, changedKeys);
        }
        return { ok: true, threadId };
      }
      if (command.kind === 'renameThread') {
        const threadId = command.threadId ?? '';
        const title = (command.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (!title) return { ok: false, threadId, error: 'A new title is required to rename a thread.' };
        if (!state.threads.some((candidate) => candidate.id === threadId)) {
          return { ok: false, error: 'Thread not found on this machine.' };
        }
        if (!(await claimRemoteSideEffect(canPrepare, claimStart))) {
          return { ok: false, error: 'The command expired or was cancelled.' };
        }
        const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
        if (!thread) return { ok: false, error: 'Thread not found on this machine.' };
        const mirrored = Boolean(thread.remote?.threadId);
        updateThread(threadId, { title });
        return { ok: true, threadId, threadTitle: title, ...(mirrored ? { mirrored: true } : {}) };
      }
      if (command.kind === 'configureThread') {
        const threadId = command.threadId ?? '';
        const existing = state.threads.find((candidate) => candidate.id === threadId);
        if (!existing) return { ok: false, error: 'Thread not found on this machine.' };
        if (
          existing.status === 'running' ||
          pendingTurnStartsRef.current.has(threadId) ||
          Boolean(activeRunsByThreadRef.current[threadId])
        ) {
          return {
            ok: false,
            threadId,
            error: 'That thread is running a turn: stop it first or wait for it to finish before changing its settings.',
          };
        }
        const requestedAccessMode =
          command.accessMode && accessModeOptions.some((option) => option.value === command.accessMode)
            ? command.accessMode
            : undefined;
        if (command.accessMode && !requestedAccessMode) {
          return { ok: false, threadId, error: `Unsupported access mode "${command.accessMode}".` };
        }
        const requestedCodexServiceTier =
          command.codexServiceTier === 'default' || command.codexServiceTier === 'priority'
            ? command.codexServiceTier
            : undefined;
        const requestedGrokServiceTier =
          command.grokServiceTier === 'default' || command.grokServiceTier === 'fast'
            ? command.grokServiceTier
            : undefined;
        const requestedClaudeContextWindow =
          command.claudeContextWindow === '200k' || command.claudeContextWindow === '1m'
            ? command.claudeContextWindow
            : undefined;
        if (command.modelId) {
          if (command.modelId === claudeCodeCliModelId) {
            return { ok: false, threadId, error: 'Claude Code CLI terminal threads cannot be selected remotely.' };
          }
          const matchedModel = findAgentModel(agentModelsRef.current, command.modelId);
          if (!matchedModel || matchedModel.id !== command.modelId) {
            return { ok: false, threadId, error: `Durango Code on this machine has no model "${command.modelId}".` };
          }
        }
        const targetModelId = command.modelId ?? existing.modelId;
        const targetModel = findAgentModel(agentModelsRef.current, targetModelId);
        if (command.codexServiceTier && targetModel?.providerId !== 'codex') {
          return {
            ok: false,
            threadId,
            error: `codex_service_tier only applies to Codex models (this thread uses ${targetModel?.label ?? targetModelId}).`,
          };
        }
        if (command.grokServiceTier && targetModel?.providerId !== 'grok') {
          return {
            ok: false,
            threadId,
            error: `grok_service_tier only applies to Grok models (this thread uses ${targetModel?.label ?? targetModelId}).`,
          };
        }
        if (command.claudeContextWindow && targetModel?.providerId !== 'claude') {
          return {
            ok: false,
            threadId,
            error: `claude_context_window only applies to Claude models (this thread uses ${targetModel?.label ?? targetModelId}).`,
          };
        }
        if (command.reasoningEffort) {
          const efforts = remoteModelEfforts(targetModel);
          const label = targetModel?.label ?? targetModelId;
          if (!efforts.includes(command.reasoningEffort)) {
            return {
              ok: false,
              threadId,
              error:
                efforts.length > 0
                  ? `${label} takes effort ${efforts.join(', ')}, not "${command.reasoningEffort}".`
                  : `${label} has no effort setting; leave effort out.`,
            };
          }
        }
        if (!(await claimRemoteSideEffect(canPrepare, claimStart))) {
          return { ok: false, error: 'The command expired or was cancelled.' };
        }
        const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
        if (!thread) return { ok: false, error: 'Thread not found on this machine.' };
        if (
          thread.status === 'running' ||
          pendingTurnStartsRef.current.has(threadId) ||
          Boolean(activeRunsByThreadRef.current[threadId])
        ) {
          return {
            ok: false,
            threadId,
            error: 'That thread is running a turn: stop it first or wait for it to finish before changing its settings.',
          };
        }
        const patch: Partial<
          Pick<
            Thread,
            | 'modelId'
            | 'accessMode'
            | 'codexReasoningEffort'
            | 'codexServiceTier'
            | 'claudeReasoningEffort'
            | 'claudeContextWindow'
            | 'grokReasoningEffort'
            | 'grokServiceTier'
            | 'museReasoningEffort'
            | 'antigravityReasoningEffort'
            | 'openCodeReasoningEffort'
          >
        > = {};
        if (command.modelId && command.modelId !== thread.modelId) patch.modelId = command.modelId;
        if (requestedAccessMode && requestedAccessMode !== thread.accessMode) patch.accessMode = requestedAccessMode;
        Object.assign(
          patch,
          remoteAgentSettingsPatch(thread, targetModel, {
            reasoningEffort: command.reasoningEffort,
            codexServiceTier: requestedCodexServiceTier,
            grokServiceTier: requestedGrokServiceTier,
            claudeContextWindow: requestedClaudeContextWindow,
          }) as Partial<Thread>
        );
        if (Object.keys(patch).length > 0) updateThread(threadId, patch);
        const updated = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId) ?? thread;
        const activeEffort = activeThreadReasoningEffort(updated);
        return {
          ok: true,
          threadId,
          modelId: updated.modelId,
          ...(activeEffort ? { reasoningEffort: activeEffort } : {}),
          accessMode: updated.accessMode,
        };
      }
      if (command.kind === 'branchThread') {
        const threadId = command.threadId ?? '';
        if (!state.threads.some((candidate) => candidate.id === threadId)) {
          return { ok: false, error: 'Thread not found on this machine.' };
        }
        if (!(await claimRemoteSideEffect(canPrepare, claimStart))) {
          return { ok: false, error: 'The command expired or was cancelled.' };
        }
        const branchedId = await useOrionStore.getState().branchThread(threadId, { select: false });
        if (!branchedId) return { ok: false, threadId, error: 'The thread could not be branched.' };
        const branched = useOrionStore.getState().threads.find((candidate) => candidate.id === branchedId);
        const activeEffort = activeThreadReasoningEffort(branched);
        return {
          ok: true,
          threadId: branchedId,
          ...(branched?.title ? { threadTitle: branched.title } : {}),
          ...(branched?.modelId ? { modelId: branched.modelId } : {}),
          ...(activeEffort ? { reasoningEffort: activeEffort } : {}),
          ...(branched?.accessMode ? { accessMode: branched.accessMode } : {}),
        };
      }
      if (command.kind === 'deleteThread') {
        const threadId = command.threadId ?? '';
        if (!state.threads.some((candidate) => candidate.id === threadId)) {
          return { ok: false, error: 'Thread not found on this machine.' };
        }
        if (!(await claimRemoteSideEffect(canPrepare, claimStart))) {
          return { ok: false, error: 'The command expired or was cancelled.' };
        }
        const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
        if (!thread) return { ok: false, error: 'Thread not found on this machine.' };
        const mirrored = Boolean(thread.remote?.threadId);
        // Paired remote delete commands never inherit the host's Antigravity
        // thread-delete sync preference without explicit storage-cleanup intent.
        await deleteThreadWithRuntime(threadId, { deleteAntigravitySession: false });
        return { ok: true, threadId, ...(mirrored ? { mirrored: true } : {}) };
      }
      if (command.kind === 'importHandoverThread') {
        const incoming = command.thread;
        if (!incoming) return { ok: false, error: 'Missing handover thread payload.' };
        const project = findProjectById(state, command.projectId ?? 'orion:no-project');
        if (!project) return { ok: false, error: 'Project not found on this machine.' };
        const targetModelId =
          incoming.modelId && agentModelsRef.current.some((model) => model.id === incoming.modelId)
            ? incoming.modelId
            : defaultAgentModelId;
        const requestedAccessMode =
          incoming.accessMode && accessModeOptions.some((option) => option.value === incoming.accessMode)
            ? incoming.accessMode
            : undefined;
        const newThreadId = state.createThread(project.id, undefined, {
          modelId: targetModelId,
          ...(requestedAccessMode ? { accessMode: requestedAccessMode } : {}),
          select: false,
        });
        if (!(await claimRemoteSideEffect(canPrepare, () => claimStart(newThreadId)))) {
          useOrionStore.getState().deleteThread(newThreadId);
          return { ok: false, error: 'The thread handover expired or was cancelled.' };
        }
        const sourceName = command.sourceMachineName?.trim() || command.source?.machineName?.trim() || 'another machine';
        const ownName = remoteControlStateRef.current?.machineName ?? 'this machine';
        const wasRunning = command.autoContinue === true || incoming.wasRunning === true;
        const normalizedMessages = normalizeHandoverMessages(
          Array.isArray(incoming.messages) ? incoming.messages : [],
          ownName
        );
        const warnings = Array.isArray(command.warnings) ? command.warnings : [];
        const systemNote: Message = {
          id: crypto.randomUUID(),
          role: 'system',
          content: buildHandoverSystemNote({
            sourceMachineName: sourceName,
            targetMachineName: ownName,
            wasRunning,
            gitSummary: command.gitSummary ?? null,
            warnings,
          }),
          ts: new Date().toISOString(),
        };
        const resumeContext = buildHandoverResumeContext(normalizedMessages, {
          sourceMachineName: sourceName,
          targetMachineName: ownName,
          wasRunning,
          gitSummary: command.gitSummary ?? null,
          warnings,
        });
        useOrionStore.getState().updateThreadTranscript(newThreadId, () => ({
          messages: [...normalizedMessages, systemNote],
          ...(Array.isArray(incoming.btwExchanges) ? { btwExchanges: withoutBtwForks(incoming.btwExchanges) } : {}),
        }));
        updateThread(newThreadId, {
          ...(incoming.title ? { title: incoming.title } : {}),
          ...(incoming.mcpServerIds ? { mcpServerIds: incoming.mcpServerIds } : {}),
          ...(incoming.codexReasoningEffort ? { codexReasoningEffort: incoming.codexReasoningEffort } : {}),
          ...(incoming.codexServiceTier ? { codexServiceTier: incoming.codexServiceTier } : {}),
          ...(incoming.claudeReasoningEffort ? { claudeReasoningEffort: incoming.claudeReasoningEffort } : {}),
          ...(incoming.claudeContextWindow ? { claudeContextWindow: incoming.claudeContextWindow } : {}),
          ...(incoming.grokReasoningEffort ? { grokReasoningEffort: incoming.grokReasoningEffort } : {}),
          ...(incoming.grokServiceTier ? { grokServiceTier: incoming.grokServiceTier } : {}),
          ...(incoming.museReasoningEffort ? { museReasoningEffort: incoming.museReasoningEffort } : {}),
          ...(incoming.antigravityReasoningEffort
            ? { antigravityReasoningEffort: incoming.antigravityReasoningEffort }
            : {}),
          ...(incoming.openCodeReasoningEffort ? { openCodeReasoningEffort: incoming.openCodeReasoningEffort } : {}),
          ...handoverSourceTargetPatch(
            incoming.sourceTarget, command.durangoWorkspace, findThread(useOrionStore.getState().threads, newThreadId)
          ),
          ...(command.durangoWorkspace
            ? {
                durangoWorkspace: command.durangoWorkspace,
                durangoWorkspaces:
                  Array.isArray(command.durangoWorkspaces) && command.durangoWorkspaces.length > 0
                    ? command.durangoWorkspaces
                    : [command.durangoWorkspace],
              }
            : {}),
          agentSessionIds: {},
          pendingForkProviders: undefined,
          pendingResumeContext: resumeContext,
          status: 'idle',
        });
        if (command.autoContinue === true) {
          const started = await startTurnForThreadRef.current?.(
            newThreadId,
            buildHandoverContinuePrompt(sourceName),
            [],
            undefined,
            undefined,
            undefined,
            false,
            { trigger: 'person', surface: sourceName },
            {
              omitUserMessage: true,
              continuation: true,
              initialStatusText: `Continuing after handover from ${sourceName}…`,
            }
          );
          if (!started?.ok) {
            // Keep the imported thread intact even if auto-continue failed so
            // the user can still continue manually on the target machine.
            return {
              ok: true,
              threadId: newThreadId,
              projectId: project.id,
              error: started?.error || 'The imported thread could not start automatically.',
            };
          }
        }
        return { ok: true, threadId: newThreadId, projectId: project.id };
      }
      if (command.kind === 'finalizeHandoverThread') {
        const threadId = command.threadId ?? '';
        if (!state.threads.some((candidate) => candidate.id === threadId)) {
          return { ok: true, threadId };
        }
        if (!(await claimRemoteSideEffect(canPrepare, claimStart))) {
          return { ok: false, error: 'The handover finalization expired or was cancelled.' };
        }
        const now = new Date().toISOString();
        const targetName = command.targetMachineName?.trim() || 'another machine';
        addMessageToThread(threadId, {
          role: 'system',
          content: `Handed over to ${targetName}.`,
        });
        updateThread(threadId, {
          handedOverTo: { machineName: targetName, at: now },
          settledAt: now,
          status: 'idle',
        });
        return { ok: true, threadId };
      }
      return { ok: false, error: 'Unsupported remote command.' };
    };
  });
  useEffect(() => {
    if (!window.orion?.onRemoteCommandRequest) return undefined;
    const unsubscribe = window.orion.onRemoteCommandRequest((request) => {
      void (async () => {
        let outcome: {
          ok: boolean;
          deliveryUnconfirmed?: boolean;
          threadId?: string;
          threadTitle?: string;
          projectId?: string;
          modelId?: string;
          reasoningEffort?: string;
          accessMode?: 'read-only' | 'workspace-write' | 'full-access';
          mirrored?: boolean;
          error?: string;
        };
        const canPrepare = () => Date.now() < request.expiresAt;
        let claimPromise: Promise<boolean> | null = null;
        // `threadId`: the turn's thread, told to the controller with the claim.
        const claimStart = (threadId?: string) => {
          if (!canPrepare()) return Promise.resolve(false);
          claimPromise ??=
            window.orion
              ?.remoteClaimCommand?.({ commandId: request.commandId, ...(threadId ? { threadId } : {}) })
              .then((result) => result.ok)
              .catch(() => false) ?? Promise.resolve(false);
          return claimPromise;
        };
        try {
          outcome = await remoteCommandHandlerRef.current(request.command, canPrepare, claimStart);
          // Main serves remote snapshots and transcripts from disk. Do not
          // expose a successful mutation until the exact thread state the
          // controller will immediately read has crossed that boundary.
          const deliveredSteer = request.command.kind === 'steerTurn' && outcome.ok;
          const persisted = await persistSuccessfulRemoteCommand(outcome, flushOrionThreadsSave);
          // A failed save must not convert an accepted steer to a rejection.
          const deliveredDispatch = request.command.kind === 'runTurn' && request.command.durangoDispatch && outcome.ok;
          if ((deliveredSteer || deliveredDispatch) && !persisted.ok) toast.error(persisted.error);
          else outcome = persisted;
        } catch (error) {
          outcome = { ok: false, error: error instanceof Error ? error.message : String(error),
            ...(request.command.kind === 'steerTurn' && claimPromise ? { deliveryUnconfirmed: true } : {}) };
        }
        void window.orion?.reportRemoteCommandResult?.({ commandId: request.commandId, ...outcome });
      })();
    });
    // Main dispatches only after this subscription exists. Reload/navigation
    // clears readiness in main until this effect mounts again.
    void window.orion.remoteRendererReady?.();
    return () => unsubscribe?.();
  }, []);

  // A run a paired machine follows ended here: it reads the finished turn
  // from the saved threads, so save them now rather than at the next tick.
  useEffect(
    () => window.orion?.onRemoteFlushThreads?.(() => void flushOrionThreadsSave().catch(() => false)),
    []
  );

  // Durango Chat dispatch and bots: report each dispatched thread's outcome
  // back to whoever started it, plus every later person / Ship-button turn in
  // a bot-started thread back to the starting bot (app/durangoDispatch.ts).
  useEffect(() => {
    const settle = window.orion?.durangoDispatchSettled;
    if (!settle) return undefined;
    const settleBotTurn = window.orion?.botThreadTurnSettled;
    return startDurangoDispatchReporter({
      getState: () => useOrionStore.getState(),
      subscribe: (listener) => useOrionStore.subscribe(listener),
      ensureTranscript: (threadId) => ensureThreadTranscript(threadId),
      settle: (input) => settle(input),
      markReported: (threadId, dispatchId, reported) => {
        const current = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId)?.durangoDispatch;
        if (current?.id === dispatchId) updateThread(threadId, { durangoDispatch: { ...current, ...reported } });
      },
      ...(settleBotTurn
        ? {
            settleBotTurn: (input) => settleBotTurn(input),
            markBotTurnReported: (threadId, runOffset, reported, seqBase) => {
              const current = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
              if (!current) return;
              const patch = applyBotThreadTurnReported(current, runOffset, reported, seqBase);
              if (patch) updateThread(threadId, patch);
            },
          }
        : {}),
      getProjectName: (projectId) =>
        projectId ? useOrionStore.getState().projects.find((project) => project.id === projectId)?.name : undefined,
    });
  }, [updateThread]);

  // While a dispatched thread (a bot's task) or a later person / Ship-button
  // turn in a bot-started thread still runs, its bot hears at once when it
  // needs the person or looks stuck (startDurangoDispatchNotices).
  useEffect(() => {
    const notice = window.orion?.durangoDispatchNotice;
    if (!notice) return undefined;
    const noticeBotTurn = window.orion?.botThreadTurnNotice;
    return startDurangoDispatchNotices({
      getState: () => useOrionStore.getState(),
      subscribe: (listener) => useOrionStore.subscribe(listener),
      onTurnEvent: (listener) => window.orion?.onAgentTurnEvent?.(listener),
      pendingInput: async (threadId) => {
        const [codex, claude] = await Promise.all([
          window.orion?.getCodexQuestions?.(threadId),
          window.orion?.getClaudeQuestions?.(threadId),
        ]);
        return [...(codex ?? []), ...(claude ?? [])].filter((request) => request.threadId === threadId);
      },
      runMessageId: (runId) => runOutputMessages.current.get(runId)?.messageId,
      notice: (input) => notice(input),
      ...(noticeBotTurn ? { noticeBotTurn: (input) => noticeBotTurn(input) } : {}),
      getProjectName: (projectId) =>
        projectId ? useOrionStore.getState().projects.find((project) => project.id === projectId)?.name : undefined,
    });
  }, []);

  // A bot-started thread's "Needs you" cards show in its bot's chat on every
  // device (app/botThreadRequests.ts): this machine tells Durango what its
  // bot-started threads wait on, and presses the card buttons the person
  // pressed in a bot's chat elsewhere, as the card here would.
  const userActionHandlersRef = useRef({ onUserActionDone, onUserActionReply, onUserActionDismiss, dismissUserAction });
  useLayoutEffect(() => {
    userActionHandlersRef.current = { onUserActionDone, onUserActionReply, onUserActionDismiss, dismissUserAction };
  });
  useEffect(() => {
    const sync = window.orion?.syncBotThreadRequests;
    if (!sync) return undefined;
    const FLAG = 'orion.botThreadRequests.pending';
    return startBotThreadRequestSync({
      getState: () => useOrionStore.getState(),
      subscribe: (listener) => useOrionStore.subscribe(listener),
      onTurnEvent: (listener) => window.orion?.onAgentTurnEvent?.(listener),
      pendingInput: async (threadId) => {
        const [codex, claude] = await Promise.all([
          window.orion?.getCodexQuestions?.(threadId),
          window.orion?.getClaudeQuestions?.(threadId),
        ]);
        return [...(codex ?? []), ...(claude ?? [])].filter((request) => request.threadId === threadId);
      },
      sync: (input) => sync(input),
      // Not before the saved threads are loaded: an empty set would clear Durango's copy.
      whenReady: () =>
        useOrionStore.persist.hasHydrated()
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              const unsubscribe = useOrionStore.persist.onFinishHydration(() => {
                unsubscribe();
                resolve();
              });
            }),
      // A secret request that ended before its answer arrived: its card goes, as in the thread view.
      dropCard: (threadId, requestId) => userActionHandlersRef.current.dismissUserAction(threadId, requestId, { silent: true }),
      apply: (answer) => {
        const handlers = userActionHandlersRef.current;
        if (answer.op === 'done') handlers.onUserActionDone(answer.actionThreadId, answer.requestId);
        else if (answer.op === 'reply') handlers.onUserActionReply(answer.actionThreadId, answer.requestId, answer.reply ?? '', []);
        else handlers.onUserActionDismiss(answer.actionThreadId, answer.requestId);
      },
      projectName: (projectId) =>
        projectId ? useOrionStore.getState().projects.find((project) => project.id === projectId)?.name : undefined,
      hadRequests: () => window.localStorage.getItem(FLAG) === '1',
      setHadRequests: (value) => {
        if (value) window.localStorage.setItem(FLAG, '1');
        else window.localStorage.removeItem(FLAG);
      },
    });
  }, []);
  const botUserActionHandlers = useMemo(
    () => ({
      onDone: onUserActionDone,
      onReply: onUserActionReply,
      onDismiss: onUserActionDismiss,
      onWatch: onUserActionWatch,
      onSecretAnswer,
    }),
    [onSecretAnswer, onUserActionDismiss, onUserActionDone, onUserActionReply, onUserActionWatch]
  );

  // Clicking the "Durango Chat started an agent" notification.
  useEffect(
    () =>
      window.orion?.onDurangoFocusThread?.(({ threadId }) => {
        const store = useOrionStore.getState();
        if (!store.threads.some((thread) => thread.id === threadId)) return;
        store.setActiveTab('agents');
        store.selectThread(threadId);
      }),
    []
  );

  const openAccountSettings = useCallback(() => {
    setSettingsTab('account');
    setSettingsOpen(true);
  }, []);
  const openProviderSettings = useCallback(() => {
    setSettingsTab('providers');
    setSettingsOpen(true);
  }, []);
  const openRemoteControlSettings = useCallback(() => {
    setSettingsTab('remote-control');
    setSettingsOpen(true);
  }, []);
  const openSettings = useCallback(() => setSettingsOpen(true), []);
  const sidebarFooterProps = useMemo<SidebarFooterProps>(
    () => ({
      appUpdateVisible,
      appUpdateState,
      appUpdateBusy,
      appUpdatePercent,
      appUpdateLabel,
      appUpdateTitle,
      accountState,
      accountName,
      accountInitials,
      accountLoading,
      accountBusy,
      onAppUpdateClick: handleAppUpdateClick,
      onOpenAccount: openAccountSettings,
      onStartAccountAuth: handleStartAccountAuth,
      onOpenSettings: openSettings,
    }),
    [
      accountBusy,
      accountInitials,
      accountLoading,
      accountName,
      accountState,
      appUpdateBusy,
      appUpdateLabel,
      appUpdatePercent,
      appUpdateState,
      appUpdateTitle,
      appUpdateVisible,
      handleAppUpdateClick,
      handleStartAccountAuth,
      openAccountSettings,
      openSettings,
    ]
  );

  const openSkillsSettings = useCallback(() => {
    setSkillsPopoverOpen(false);
    setComposerMenuOpen(false);
    setComposerMenuSection(null);
    setInitialSkillsSubtab('skills');
    setSettingsTab('skills');
    setSettingsOpen(true);
  }, []);

  const handleToggleComposerSkill = useCallback(
    async (skill: SkillEntry, enabledForProvider: boolean) => {
      if (!window.orion?.setSkillEnabled || !selectedThreadSkillProvider) return;
      const prevClaude = Boolean(skill.providerStates?.claude?.enabled);
      const prevAntigravity = Boolean(skill.providerStates?.antigravity?.enabled);
      const prevCodex = Boolean(skill.providerStates?.codex?.enabled);

      // Preserve every other provider's enabled state while honoring the shared
      // `.agents/skills` constraint between Codex and Antigravity.
      const nextProviders: Record<SkillProviderId, boolean> = {
        claude: selectedThreadSkillProvider === 'claude' ? enabledForProvider : prevClaude,
        antigravity:
          selectedThreadSkillProvider === 'antigravity'
            ? enabledForProvider
            : selectedThreadSkillProvider === 'codex' && enabledForProvider
              ? true
              : prevAntigravity,
        codex:
          selectedThreadSkillProvider === 'codex'
            ? enabledForProvider
            : selectedThreadSkillProvider === 'antigravity' && !enabledForProvider
              ? false
              : prevCodex,
      };

      const targetProjectDir = skill.projectDir ?? selectedThreadProjectPath ?? null;
      try {
        const result = await window.orion.setSkillEnabled({
          id: skill.id,
          path: skill.path,
          enabled: nextProviders.claude || nextProviders.antigravity || nextProviders.codex,
          providers: nextProviders,
          scope: skill.scope,
          ...(skill.scope === 'project' ? { projectDir: targetProjectDir } : {}),
        });
        if (!result?.ok) {
          toast.error(result?.error ?? `Could not update ${skill.name}.`);
        }
      } catch (caught) {
        toast.error(caught instanceof Error ? caught.message : String(caught));
      } finally {
        await refreshComposerSkills(selectedThreadProjectPath ?? null);
      }
    },
    [refreshComposerSkills, selectedThreadProjectPath, selectedThreadSkillProvider]
  );

  // Settings → Skills or Composer Skills popover: focus/create a thread in the
  // target project and prefill a structured skill-authoring prompt.
  const handleDraftSkillWithAgent = (input: {
    name?: string;
    description?: string;
    scope: SkillScope;
    projectDir: string | null;
    providers: Record<SkillProviderId, boolean>;
  }) => {
    const matchedProject =
      input.scope === 'project' && input.projectDir
        ? projects.find((project) => project.path === input.projectDir)
        : null;
    const projectId =
      matchedProject?.id ??
      selectedThreadProject?.id ??
      selectedProject?.id ??
      defaultNewThreadProject?.id ??
      noProject?.id ??
      projects[0]?.id;
    if (!projectId) {
      toast.error('Add a project first');
      return;
    }
    setSettingsOpen(false);
    setSkillsPopoverOpen(false);
    setComposerMenuOpen(false);
    setComposerMenuSection(null);
    const threadId = handleCreateThread(projectId);
    if (!threadId) return;
    const resolvedProjectDir =
      input.projectDir ??
      matchedProject?.path ??
      (input.scope === 'project' ? selectedThreadProjectPath ?? null : null);
    const prompt = buildDraftSkillPrompt({
      ...input,
      projectDir: resolvedProjectDir,
    });
    composerDraft.updateThreadDraft(threadId, (current) => ({
      text: prompt,
      attachments: current.attachments,
    }));
  };

  // Settings → Themes: a regular new thread, its composer filled
  // with the look the user described (theme-tools.js does the restyling).
  // Not tied to a project when the no-project space exists.
  const handleCustomizeWithAgent = (prompt: string) => {
    const projectId = noProject?.id ?? defaultNewThreadProject?.id ?? projects[0]?.id;
    if (!projectId) {
      toast.error('Add a project first');
      return;
    }
    setSettingsOpen(false);
    const threadId = handleCreateThread(projectId);
    if (!threadId) return;
    composerDraft.updateThreadDraft(threadId, (current) => ({ text: prompt, attachments: current.attachments }));
  };
  const handleOpenThreadFromSettings = (threadId: string) => {
    setSettingsOpen(false);
    setActiveTab('agents');
    selectThread(threadId);
  };
  const hasThread = (threadId: string) => useOrionStore.getState().threads.some((thread) => thread.id === threadId);

  const settingsPageModel: SettingsPageProps | null = settingsOpen ? {
    instructionSyncError,
    onDraftSkillWithAgent: handleDraftSkillWithAgent,
    handleCustomizeWithAgent,
    handleOpenThreadFromSettings,
    hasThread,
    notificationSettings,
    setNotificationSettings,
    setTextGenerationSettings,
    splitViewSettings,
    setSplitViewSettings,
    savedViews,
    deleteSavedView,
    providerSettings,
    setProviderEnabled,
    setProviderOptions,
    setGeneralInstructions,
    setProviderInstructions,
    setModelInstructions,
    workspaceSyncSettings,
    setWorkspaceSyncSettings,
    remoteControlSettings,
    setRemoteControlSettings,
    deploymentSettings,
    setDeploymentSettings,
    resolvedDeploymentModel,
    resolvedDeploymentModelId,
    deploymentReasoningOptions,
    resolvedDeploymentReasoningEffort,
    cloudApp,
    handleOpenCloudApp,
    workspaceSyncStatus,
    handleWorkspaceSyncNow,
    setUtilityModelPickerOpen,
    utilityModelPickerOpen,
    setUtilityModelSearch,
    utilityModelSearch,
    setUtilityModelTab,
    utilityModelTab,
    providerUpdateState,
    providerUpdatesChecking,
    providerUpdatesRunning,
    providerUpdateProgress,
    appUpdateState,
    appUpdateBusy,
    whatsNew,
    setSettingsOpen,
    initialSkillsSubtab,
    settingsTab,
    setSettingsTab,
    handleOpenSkillInEditor,
    authenticatingProviderId,
    accountState,
    accountLoading,
    accountBusy,
    computerUsePerms,
    computerUseBusyKind,
    handleOpenChromeDebugSetup,
    revealedProviderEmails,
    setRevealedProviderEmails,
    setRevealedAccountIdentity,
    expandedProviderOptions,
    setExpandedProviderOptions,
    utilityModelPickerRef,
    normalizedProviderSettings,
    normalizedInstructionsSettings,
    agentModelGroups,
    instructionModelGroups,
    providerStatusById,
    accountName,
    accountEmail,
    accountIdentity,
    accountEmailRevealed,
    accountInitials,
    utilityCandidateModels,
    utilityProviders,
    resolvedUtilityModelId,
    resolvedUtilityModel,
    utilityModelProviderId,
    utilityReasoningOptions,
    resolvedUtilityReasoningEffort,
    refreshProviderUpdates,
    handleUpdateProviders,
    handleCancelProviderUpdate,
    handleDismissProviderUpdateProgress,
    handleAppUpdateClick,
    handleRequestComputerUsePermission,
    handleStartAccountAuth,
    handleSignOutAccount,
    handleOpenDurangoCredits,
    handleUpdateProvider,
    updatingProviderId,
    handleAuthenticateProvider,
    formatCheckedTime,
    formatBytes,
  } : null;


  // Keep the memoized sidebar detached from composer typing. These wrappers
  // retain stable identities while their targets advance only after a render
  // commits, so they never point at an abandoned concurrent render.
  const agentsSidebarActionsRef = useRef({
    handleNewAgent,
    handleCreateThread,
    openNewAgentIn,
  });
  useLayoutEffect(() => {
    agentsSidebarActionsRef.current = {
      handleNewAgent,
      handleCreateThread,
      openNewAgentIn,
    };
  });
  const stableAgentsSidebarActions = useMemo(
    () => ({
      handleNewAgent: (...args: Parameters<typeof handleNewAgent>) =>
        agentsSidebarActionsRef.current.handleNewAgent(...args),
      handleCreateThread: (...args: Parameters<typeof handleCreateThread>) =>
        agentsSidebarActionsRef.current.handleCreateThread(...args),
    }),
    []
  );

  // Saved views hold ids only, so the sidebar reads its pane titles from here.
  const threadTitlesById = useMemo(
    () => new Map(threads.map((thread) => [thread.id, thread.title])),
    [threads]
  );


  const sidebarV2ModelLabel = useCallback(
    (thread: Thread) => findAgentModel(agentModelsRef.current, thread.modelId)?.label ?? null,
    []
  );
  // Snoozing or settling the open thread takes it off screen too: the main
  // view moves to a fresh composer in the same project, where sending starts
  // a new thread.
  const putAwayThread = useCallback((threadId: string, putAway: (threadId: string) => void) => {
    const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
    putAway(threadId);
    if (thread && useOrionStore.getState().selectedThreadId === threadId) {
      agentsSidebarActionsRef.current.openNewAgentIn(thread.projectId);
    }
  }, []);
  const snoozeThreadFromSidebar = useCallback(
    (threadId: string) => putAwayThread(threadId, snoozeThread),
    [putAwayThread, snoozeThread]
  );
  const settleThreadFromSidebar = useCallback(
    (threadId: string) => {
      const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
      if (thread?.status !== 'running') putAwayThread(threadId, settleThread);
    },
    [putAwayThread, settleThread]
  );
  const readAheadRemoteThread = useCallback((threadId: string) => {
    remoteThreadSyncRef.current?.readAhead(threadId);
  }, []);
  const sidebarV2Actions = useMemo<SidebarV2Actions>(
    () => ({
      selectThread,
      openThreadInSplit,
      surfaceThreadInSidebar,
      setActiveTab,
      updateThread,
      branchThread: branchThreadWithFeedback,
      copyThreadReference: handleCopyThreadReference,
      pinThread,
      unpinThread,
      snoozeThread: snoozeThreadFromSidebar,
      unsnoozeThread,
      settleThread: settleThreadFromSidebar,
      unsettleThread,
      deleteThreadWithRuntime,
      readAheadRemoteThread,
      modelLabel: sidebarV2ModelLabel,
      renderThreadCliBadge,
    }),
    [
      branchThreadWithFeedback,
      deleteThreadWithRuntime,
      handleCopyThreadReference,
      openThreadInSplit,
      pinThread,
      readAheadRemoteThread,
      selectThread,
      setActiveTab,
      settleThreadFromSidebar,
      sidebarV2ModelLabel,
      snoozeThreadFromSidebar,
      surfaceThreadInSidebar,
      unpinThread,
      unsettleThread,
      unsnoozeThread,
      updateThread,
    ]
  );
  const sidebarV2ExtraSections = useMemo(
    () =>
      savedViews.length > 0 ? (
        <SavedViewsSection
          setActiveTab={setActiveTab}
          savedViews={savedViews}
          activeSavedViewId={activeSavedViewId}
          threadTitlesById={threadTitlesById}
          openSavedView={openSavedView}
          deleteSavedView={deleteSavedView}
          savedViewsSectionOpen={savedViewsSectionOpen}
          setSavedViewsSectionOpen={setSavedViewsSectionOpen}
        />
      ) : null,
    [
      activeSavedViewId,
      deleteSavedView,
      openSavedView,
      savedViews,
      savedViewsSectionOpen,
      setActiveTab,
      threadTitlesById,
    ]
  );
  const handleSidebarV2AddProject = useCallback(() => {
    if (repositoryOperationBusy) return;
    openAddProjectPicker();
  }, [openAddProjectPicker, repositoryOperationBusy]);

  // The main view's unit of display. paneThreadIds is authoritative; falling
  // back to the selected thread only matters for a store written before the
  // split view existed, or if a pane ever outlives its thread.
  const threadPanes = useMemo(() => {
    const ids = paneThreadIds.length > 0 ? paneThreadIds : selectedThreadId ? [selectedThreadId] : [];
    return ids.flatMap((threadId) => {
      const thread = threads.find((candidate) => candidate.id === threadId);
      if (!thread) return [];
      const context = threadViewContext(thread);
      const agentModel = findAgentModel(agentModels, thread.modelId ?? defaultAgentModelId);
      const paneRunId = activeRunsByThread[threadId];
      const paneRemoteRunning = Boolean(thread.remote) && thread.status === 'running';
      const paneSending = Boolean(paneRunId) || paneRemoteRunning;
      const paneRun = paneSending ? runningAgentMessage(threadId) : undefined;
      const paneSteerSupported =
        paneSending &&
        !paneRun?.steerDisabled &&
        resolveActiveRunSteerSupport({
          trackedRun: paneRunId ? activeRunMetaRef.current.get(paneRunId) : undefined,
          remoteActive: remoteActiveRunsRef.current.get(threadId),
          runningMessageModelId: paneRun?.modelId,
          remoteHostModelId: thread.remote?.hostSettings?.modelId,
          remoteRunning: paneRemoteRunning,
          threadModelId: thread.modelId ?? defaultAgentModelId,
          findModel: (id) => findAgentModel(agentModels, id),
        });
      const focused = threadId === selectedThreadId;
      return [
        {
          thread,
          focused,
          project: context.project,
          projectPath: context.projectPath,
          workspaceUnavailable: context.workspaceUnavailable,
          mediaBaseDirs: stableMediaBaseDirs(threadId, context.mediaBaseDirs),
          isTerminal: agentModel?.id === claudeCodeCliModelId,
          isSending: paneSending,
          steerSupported: paneSteerSupported,
          steerReady:
            paneSteerSupported &&
            (thread.remote
              ? Boolean(thread.remote.threadId && window.orion?.remoteSteerTurn)
              : !!window.orion?.steerAgentTurn),
          // Retargeting an empty thread's project runs through the composer's
          // handler, which only ever addresses the focused thread.
          canChangeProject: focused && canChangeSelectedThreadProject,
          userActions: stablePaneUserActions(threadId),
          questionSubagents: stablePaneQuestionSubagents(threadId),
        },
      ];
    });
  }, [
    activeRunsByThread,
    agentModels,
    canChangeSelectedThreadProject,
    paneThreadIds,
    selectedThreadId,
    stableMediaBaseDirs,
    stablePaneQuestionSubagents,
    stablePaneUserActions,
    threadViewContext,
    threads,
  ]);
  const maxPanes = paneLimit(splitViewSettings);
  const splitFull = threadPanes.length >= maxPanes;

  // With nothing open the Agents panel shows a fresh composer, not a "Select
  // a thread" placeholder. New-agent reuses an untouched draft (sidebar v2),
  // so closing or deleting the last thread doesn't stack empty ones.
  const showsEmptyAgentsPanel =
    storeHydrated &&
    activeTab === 'agents' &&
    !settingsOpen &&
    !showOnboardingModal &&
    threadPanes.length === 0 &&
    !!defaultNewThreadProject;
  useEffect(() => {
    if (showsEmptyAgentsPanel) agentsSidebarActionsRef.current.handleNewAgent();
  }, [showsEmptyAgentsPanel]);

  // Threads dragged out of the sidebar land here as an extra pane. Other drags
  // (image files, text) fall through to the shell's own handlers untouched.
  const [threadDropActive, setThreadDropActive] = useState(false);
  const isThreadDrag = (event: React.DragEvent) =>
    Array.from(event.dataTransfer.types).includes(THREAD_DRAG_MIME);

  const handleThreadDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!isThreadDrag(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = splitFull ? 'none' : 'copy';
      setThreadDropActive(true);
    },
    [splitFull]
  );

  const handleThreadDragLeave = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (!isThreadDrag(event)) return;
    // Moving between panes fires leave on the panel before enter on the child;
    // ignore those so the hint doesn't strobe across the split.
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setThreadDropActive(false);
  }, []);

  const handleThreadDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!isThreadDrag(event)) return;
      event.preventDefault();
      setThreadDropActive(false);
      const threadId = event.dataTransfer.getData(THREAD_DRAG_MIME);
      if (threadId) openThreadInSplit(threadId);
    },
    [openThreadInSplit]
  );

  // Width every composer chip would take if they all stayed on the row. Depends
  // only on the labels, so it never changes as a result of collapsing them —
  // the compact row can't measure the full one, and a measured switch would
  // oscillate at the boundary.
  const composerControlsNeededWidth = (() => {
    const widths: number[] = [
      Math.min(260, estimateChipWidth(selectedAgentModel?.label ?? 'Select model', 6.6, 68)),
    ];
    if (shouldShowAgentSettings) {
      widths.push(
        estimateChipWidth(
          selectedAgentModel?.providerId === 'opencode'
            ? selectedOpenCodeReasoningLabel
            : selectedAgentModel?.providerId === 'grok'
            ? selectedGrokReasoningLabel
            : selectedAgentModel?.providerId === 'muse'
              ? selectedMuseReasoningLabel
              : selectedAgentModel?.providerId === 'antigravity'
                ? selectedAntigravitySettingsSummary
                : selectedAgentModel?.providerId === 'claude'
                ? `${selectedClaudeReasoningLabel} · ${selectedClaudeContextWindowLabel}`
                : `${selectedCodexReasoningLabel} · ${selectedCodexServiceTierLabel}`,
          7.4,
          52
        )
      );
    }
    widths.push(estimateChipWidth(selectedAccessModeLabel, 7.4, 60));
    if (!isTerminalThread) widths.push(34);
    if (!isTerminalThread && selectedThreadSkillProvider) widths.push(34);
    if ((selectedThreadCodex || (selectedThreadClaudeBacked && !isTerminalThread)) && !selectedThread?.remote) {
      widths.push(34); // Context usage.
    }
    widths.push(34); // File attachment picker.
    widths.push(36); // Send, or stop while a run is in flight.
    if (isSending && composerHasDraft) {
      widths.push(36); // Queue.
      if (steerSupported) widths.push(36);
    }
    return widths.reduce((total, width) => total + width, 0) + (widths.length - 1) * 8;
  })();

  // Keep the latest needed-width threshold in sync with the ResizeObserver ref
  // and recompute compact mode only when the threshold itself changes.
  composerControlsNeededWidthRef.current = composerControlsNeededWidth;
  useEffect(() => {
    const width = composerControlsWidthRef.current;
    const nextCompact = width !== null && width < composerControlsNeededWidth;
    setComposerControlsCompact((prev) => (prev === nextCompact ? prev : nextCompact));
  }, [composerControlsNeededWidth]);

  useEffect(() => {
    // The chips and the overflow menu own separate open state; whichever form
    // just went away should not come back expanded.
    if (composerControlsCompact) {
      setCodexSettingsOpen(false);
      setAccessModeOpen(false);
      setSkillsPopoverOpen(false);
    } else {
      setComposerMenuOpen(false);
      setComposerMenuSection(null);
    }
  }, [composerControlsCompact]);

  useEffect(() => {
    if (!composerMenuOpen) return undefined;

    const close = () => {
      setComposerMenuOpen(false);
      setComposerMenuSection(null);
    };
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        !composerMenuRef.current?.contains(target) &&
        !composerMenuPopoverRef.current?.contains(target)
      ) {
        close();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [composerMenuOpen]);

  useLayoutEffect(() => {
    if (!composerMenuOpen) return undefined;
    const anchor = composerMenuRef.current;
    const menu = composerMenuPopoverRef.current;
    if (!anchor || !menu) return undefined;

    const fit = () => {
      const margin = 12;
      const gap = 8;
      const anchorRect = anchor.getBoundingClientRect();
      const width = Math.min(300, window.innerWidth - margin * 2);
      const roomAbove = Math.max(0, anchorRect.top - margin - gap);
      const roomBelow = Math.max(0, window.innerHeight - anchorRect.bottom - margin - gap);
      const placeAbove = roomAbove >= roomBelow;
      const maxHeight = Math.min(520, placeAbove ? roomAbove : roomBelow);
      const left = Math.min(
        Math.max(anchorRect.right - width, margin),
        Math.max(margin, window.innerWidth - margin - width)
      );

      menu.style.left = `${Math.round(left)}px`;
      menu.style.width = `${Math.round(width)}px`;
      menu.style.maxHeight = `${Math.floor(maxHeight)}px`;
      if (placeAbove) {
        menu.style.top = 'auto';
        menu.style.bottom = `${Math.round(window.innerHeight - anchorRect.top + gap)}px`;
      } else {
        menu.style.top = `${Math.round(anchorRect.bottom + gap)}px`;
        menu.style.bottom = 'auto';
      }
    };

    let rafId = 0;
    const scheduleFit = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        fit();
      });
    };

    fit();
    const observer = new ResizeObserver(scheduleFit);
    observer.observe(anchor);
    window.addEventListener('resize', scheduleFit, { passive: true });
    window.addEventListener('scroll', scheduleFit, { capture: true, passive: true });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer.disconnect();
      window.removeEventListener('resize', scheduleFit);
      window.removeEventListener('scroll', scheduleFit, true);
    };
  }, [composerMenuOpen]);

  const updateSelectedThreadAgentSetting = (
    patch: Partial<
      Pick<
        Thread,
        | 'openCodeReasoningEffort'
        | 'museReasoningEffort'
        | 'antigravityReasoningEffort'
        | 'antigravityOverrides'
        | 'grokReasoningEffort'
        | 'grokServiceTier'
        | 'claudeReasoningEffort'
        | 'claudeContextWindow'
        | 'codexReasoningEffort'
        | 'codexServiceTier'
      >
    >
  ) => {
    if (!selectedThread || isNativeSubagentThread) return;
    const fresh = useOrionStore.getState().threads.find((candidate) => candidate.id === selectedThread.id);
    if (!fresh || fresh.subagent) return;
    if ('antigravityOverrides' in patch && fresh.remote) return;
    if ('codexReasoningEffort' in patch && selectedAgentModel?.providerId === 'codex') {
      const state = useOrionStore.getState();
      if (patch.codexReasoningEffort) {
        state.rememberCodexEffort(selectedAgentModel.id, patch.codexReasoningEffort);
      } else if (fresh.codexReasoningEffort === 'persistent') {
        patch = { ...patch, codexReasoningEffort: preferredCodexEffort(state, fresh.projectId, selectedAgentModel.id) };
      }
    }
    updateThread(selectedThread.id, patch);
  };
  const updateSelectedThreadAgentSettingStable = useLatestCallback(updateSelectedThreadAgentSetting);

  const agentSettingsPopoverOpen =
    !isNativeSubagentThread &&
    (composerControlsCompact
      ? composerMenuOpen && composerMenuSection === 'agent'
      : codexSettingsOpen);
  const accessModePopoverOpen =
    !accessModeLocked &&
    (composerControlsCompact
      ? composerMenuOpen && composerMenuSection === 'access'
      : accessModeOpen);
  const activeSkillsPopoverOpen =
    !isTerminalThread &&
    Boolean(selectedThreadSkillProvider) &&
    (composerControlsCompact
      ? composerMenuOpen && composerMenuSection === 'skills'
      : skillsPopoverOpen);

  // Popover bodies, lifted out of their chips so the overflow menu can show the
  // same options inline instead of duplicating them. Memoized and kept null
  // while closed so unrelated App renders do not defeat Composer's React.memo.
  const agentSettingsOptions = useMemo(() => {
    if (!agentSettingsPopoverOpen || !selectedThread || !shouldShowAgentSettings || isNativeSubagentThread) {
      return null;
    }
    const agentSettingsOptionsBody =
      selectedAgentModel?.providerId === 'opencode' ? (
        <div className="codex-settings-section">
          <div className="codex-settings-heading">Variant</div>
          <div className="codex-settings-options">
            {selectedOpenCodeReasoningOptions.map((option) => {
              const selected = selectedOpenCodeReasoning === option.value;
              return (
                <button
                  key={option.value}
                  className={`codex-settings-row ${selected ? 'selected' : ''}`}
                  disabled={isNativeSubagentThread}
                  onClick={() =>
                    updateSelectedThreadAgentSettingStable({
                      openCodeReasoningEffort: option.value,
                    })
                  }
                >
                  <span className="settings-check">{selected && <Check size={17} />}</span>
                  <span>{option.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : selectedAgentModel?.providerId === 'muse' ? (
        <div className="codex-settings-section">
          <div className="codex-settings-heading">Reasoning</div>
          <div className="codex-settings-options">
            {selectedMuseReasoningOptions.map((option) => {
              const selected = selectedMuseReasoning === option.value;
              return (
                <button
                  key={option.value}
                  className={`codex-settings-row ${selected ? 'selected' : ''}`}
                  disabled={isNativeSubagentThread}
                  onClick={() =>
                    updateSelectedThreadAgentSettingStable({
                      museReasoningEffort: option.value as MuseReasoningEffort,
                    })
                  }
                >
                  <span className="settings-check">{selected && <Check size={17} />}</span>
                  <span>
                    {option.label}
                    {option.default ? ' (default)' : ''}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ) : selectedAgentModel?.providerId === 'antigravity' ? (
        <>
          {selectedAntigravityReasoningOptions.length > 0 && (
            <>
              <div className="codex-settings-section">
                <div className="codex-settings-heading">Reasoning</div>
                <div className="codex-settings-options">
                  {selectedAntigravityReasoningOptions.map((option) => {
                    const selected = selectedAntigravityReasoning === option.value;
                    return (
                      <button
                        key={option.value}
                        className={`codex-settings-row ${selected ? 'selected' : ''}`}
                        disabled={isNativeSubagentThread}
                        onClick={() =>
                          updateSelectedThreadAgentSettingStable({
                            antigravityReasoningEffort: option.value as AntigravityReasoningEffort,
                          })
                        }
                      >
                        <span className="settings-check">{selected && <Check size={17} />}</span>
                        <span>
                          {option.label}
                          {option.default ? ' (default)' : ''}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="codex-settings-divider" />
            </>
          )}
          <React.Suspense fallback={null}>
            <AntigravityThreadOverrides
              threadId={selectedThread.id}
              globalOptions={normalizedProviderSettings.antigravity?.options}
              projectOverrides={activeThreadProject?.antigravityOverrides}
              threadOverrides={selectedThread.remote ? undefined : selectedThread.antigravityOverrides}
              disabled={isNativeSubagentThread || Boolean(selectedThread.remote)}
              disabledNotice={
                selectedThread.remote
                  ? 'Per-thread Antigravity overrides apply to local threads only.'
                  : undefined
              }
              onChange={(nextOverrides) => {
                if (selectedThread.remote) return;
                updateSelectedThreadAgentSettingStable({ antigravityOverrides: nextOverrides });
              }}
            />
          </React.Suspense>
        </>
      ) : selectedAgentModel?.providerId === 'grok' ? (
        <>
          <div className="codex-settings-section">
            <div className="codex-settings-heading">Reasoning</div>
            <div className="codex-settings-options">
              {selectedGrokReasoningOptions.map((option) => {
                const selected = selectedGrokReasoning === option.value;
                return (
                  <button
                    key={option.value}
                    className={`codex-settings-row ${selected ? 'selected' : ''}`}
                    disabled={isNativeSubagentThread}
                    onClick={() =>
                      updateSelectedThreadAgentSettingStable({
                        grokReasoningEffort: option.value as GrokReasoningEffort,
                      })
                    }
                  >
                    <span className="settings-check">{selected && <Check size={17} />}</span>
                    <span>
                      {option.label}
                      {option.default ? ' (default)' : ''}
                      {option.description && (
                        <span className="codex-settings-row-description">{option.description}</span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          {selectedGrokServiceTierOptions.length > 1 && (
            <>
              <div className="codex-settings-divider" />
              <div className="codex-settings-section">
                <div className="codex-settings-heading">Speed</div>
                <div className="codex-settings-options">
                  {selectedGrokServiceTierOptions.map((option) => {
                    const selected = selectedGrokServiceTier === option.value;
                    return (
                      <button
                        key={option.value}
                        className={`codex-settings-row ${selected ? 'selected' : ''}`}
                        disabled={isNativeSubagentThread}
                        onClick={() =>
                          updateSelectedThreadAgentSettingStable({
                            grokServiceTier: option.value as GrokServiceTier,
                          })
                        }
                      >
                        <span className="settings-check">{selected && <Check size={17} />}</span>
                        <span>
                          {option.label}
                          {option.description && (
                            <span className="codex-settings-row-description">{option.description}</span>
                          )}
                          {option.default ? ' (default)' : ''}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </>
      ) : selectedAgentModel?.providerId === 'claude' ? (
        <>
          <div className="codex-settings-section">
            <div className="codex-settings-heading">Reasoning</div>
            <div className="codex-settings-options">
              {selectedClaudeReasoningOptions.map((option) => {
                const selected = selectedClaudeReasoning === option.value;
                const isDefault = option.value === defaultClaudeReasoningEffort;
                return (
                  <button
                    key={option.value}
                    className={`codex-settings-row ${selected ? 'selected' : ''}`}
                    disabled={isNativeSubagentThread}
                    onClick={() =>
                      updateSelectedThreadAgentSettingStable({
                        claudeReasoningEffort: option.value as ClaudeReasoningEffort,
                      })
                    }
                  >
                    <span className="settings-check">{selected && <Check size={17} />}</span>
                    <span>
                      {option.label}
                      {isDefault ? ' (default)' : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="codex-settings-divider" />

          <div className="codex-settings-section">
            <div className="codex-settings-heading">Context Window</div>
            <div className="codex-settings-options">
              {claudeContextWindowOptions.map((option) => {
                const selected = effectiveClaudeContextWindow === option.value;
                const oneMillionOnly =
                  !!selectedAgentModel && claudeOneMillionOnlyModelSlugs.has(selectedAgentModel.slug);
                const disabled = isNativeSubagentThread || (oneMillionOnly && option.value === '200k');
                return (
                  <button
                    key={option.value}
                    className={`codex-settings-row ${selected ? 'selected' : ''}`}
                    onClick={() =>
                      updateSelectedThreadAgentSettingStable({
                        claudeContextWindow: option.value as ClaudeContextWindow,
                      })
                    }
                    disabled={disabled}
                    title={
                      oneMillionOnly && option.value === '200k' && selectedAgentModel
                        ? `${selectedAgentModel.label} uses 1M context unless limited by Claude configuration or your provider`
                        : undefined
                    }
                  >
                    <span className="settings-check">{selected && <Check size={17} />}</span>
                    <span>
                      {option.label}
                      {option.value === defaultClaudeContextWindow && !oneMillionOnly
                        ? ' (default)'
                        : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="codex-settings-section">
            <div className="codex-settings-heading">Reasoning</div>
            <div className="codex-settings-options">
              {selectedCodexReasoningOptions.map((option) => {
                const selected = selectedCodexReasoning === option.value;
                return (
                  <button
                    key={option.value}
                    className={`codex-settings-row ${selected ? 'selected' : ''}`}
                    disabled={isNativeSubagentThread}
                    onClick={() =>
                      updateSelectedThreadAgentSettingStable({
                        codexReasoningEffort: option.value as CodexReasoningEffort,
                      })
                    }
                  >
                    <span className="settings-check">{selected && <Check size={17} />}</span>
                    <span>
                      {option.label}
                      {option.default ? ' (default)' : ''}
                      {option.description && (
                        <span className="codex-settings-row-description">{option.description}</span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="codex-settings-divider" />

          <div className="codex-settings-section">
            <div className="codex-settings-heading">Service Tier</div>
            <div className="codex-settings-options">
              {codexServiceTierOptions.map((option) => {
                const selected = selectedCodexServiceTier === option.value;
                return (
                  <button
                    key={option.value}
                    className={`codex-settings-row ${selected ? 'selected' : ''}`}
                    disabled={isNativeSubagentThread}
                    onClick={() =>
                      updateSelectedThreadAgentSettingStable({
                        codexServiceTier: option.value as CodexServiceTier,
                      })
                    }
                  >
                    <span className="settings-check">{selected && <Check size={17} />}</span>
                    <span>
                      {option.label}
                      {option.description && (
                        <span className="codex-settings-row-description">{option.description}</span>
                      )}
                      {option.default ? ' (default)' : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </>
      );

    return (
      <>
        {composerIsSending && (
          <div className="codex-settings-hint" role="note">
            {MID_TURN_PICKER_HINT}
          </div>
        )}
        {agentSettingsOptionsBody}
        {composerIsSending && activeRunId && !selectedThread.remote &&
          selectedAgentModel?.providerId === 'codex' && normalizedProviderSettings.codex?.options?.codexStepSwitching &&
          activeRunMetaRef.current.get(activeRunId)?.modelId?.startsWith('codex:') &&
          activeRunMetaRef.current.get(activeRunId)?.steerSupported &&
          !activeRunMetaRef.current.get(activeRunId)?.isCodexGoal && (
          <button className="codex-settings-row" onClick={async () => {
            const result = await window.orion?.codexStepSettings({
              threadId: selectedThread.id, runId: activeRunId, modelId: selectedAgentModel.id,
              effort: selectedCodexReasoning, tier: selectedCodexServiceTier,
            }).catch(() => null);
            if (result?.ok) toast.success('Applied to the next step of this turn.');
            else toast.error(result?.error || 'Could not change the running turn.');
          }}>Apply to this turn too</button>
        )}
      </>
    );
  }, [
    activeRunId,
    activeThreadProject?.antigravityOverrides,
    agentSettingsPopoverOpen,
    codexServiceTierOptions,
    composerIsSending,
    effectiveClaudeContextWindow,
    isNativeSubagentThread,
    normalizedProviderSettings.antigravity?.options,
    normalizedProviderSettings.codex?.options?.codexStepSwitching,
    selectedAgentModel,
    selectedAntigravityReasoning,
    selectedAntigravityReasoningOptions,
    selectedClaudeReasoning,
    selectedClaudeReasoningOptions,
    selectedCodexReasoning,
    selectedCodexReasoningOptions,
    selectedCodexServiceTier,
    selectedGrokReasoning,
    selectedGrokReasoningOptions,
    selectedGrokServiceTier,
    selectedGrokServiceTierOptions,
    selectedMuseReasoning,
    selectedMuseReasoningOptions,
    selectedOpenCodeReasoning,
    selectedOpenCodeReasoningOptions,
    selectedThread,
    shouldShowAgentSettings,
    updateSelectedThreadAgentSettingStable,
  ]);

  const agentSettingsBaseTitle =
    selectedAgentModel?.providerId === 'claude'
      ? 'Claude reasoning and context window'
      : selectedAgentModel?.providerId === 'grok'
        ? selectedGrokServiceTierOptions.length > 1
          ? 'Grok reasoning and speed'
          : 'Grok reasoning effort'
        : selectedAgentModel?.providerId === 'muse'
          ? 'Muse reasoning effort'
          : selectedAgentModel?.providerId === 'antigravity'
            ? 'Antigravity reasoning and thread overrides'
            : selectedAgentModel?.providerId === 'opencode'
              ? 'OpenCode model variant'
              : 'Codex reasoning and service tier';

  const selectedThreadIdForComposer = selectedThread?.id ?? null;
  const accessModeList = useMemo(() => {
    if (!accessModePopoverOpen || !selectedThreadIdForComposer) return null;
    return (
      <div className="codex-settings-options">
        {selectedAccessModeOptions.map((option) => {
          const selected = selectedAccessMode === option.value;
          return (
            <button
              key={option.value}
              type="button"
              className={`codex-settings-row ${selected ? 'selected' : ''}`}
              disabled={accessModeLocked}
              onClick={() => {
                if (accessModeLocked) return;
                const fresh = useOrionStore
                  .getState()
                  .threads.find((candidate) => candidate.id === selectedThreadIdForComposer);
                if (
                  !fresh ||
                  fresh.subagent ||
                  Boolean(activeRunsByThreadRef.current[fresh.id]) ||
                  (Boolean(fresh.remote) && fresh.status === 'running')
                ) {
                  return;
                }
                updateThread(selectedThreadIdForComposer, { accessMode: option.value });
                setAccessModeOpen(false);
                setComposerMenuSection(null);
              }}
            >
              <span className="settings-check">{selected && <Check size={17} />}</span>
              <span>{option.label}</span>
            </button>
          );
        })}
      </div>
    );
  }, [
    accessModeLocked,
    accessModePopoverOpen,
    selectedAccessMode,
    selectedAccessModeOptions,
    selectedThreadIdForComposer,
    updateThread,
  ]);

  const agentSettingsSummary =
    selectedAgentModel?.providerId === 'opencode'
      ? selectedOpenCodeReasoningLabel
      : selectedAgentModel?.providerId === 'grok'
      ? selectedGrokServiceTierOptions.length > 1
        ? `${selectedGrokReasoningLabel} · ${selectedGrokServiceTierLabel}`
        : selectedGrokReasoningLabel
      : selectedAgentModel?.providerId === 'muse'
        ? selectedMuseReasoningLabel
        : selectedAgentModel?.providerId === 'antigravity'
          ? selectedAntigravitySettingsSummary
          : selectedAgentModel?.providerId === 'claude'
          ? `${selectedClaudeReasoningLabel} · ${selectedClaudeContextWindowLabel}`
          : `${selectedCodexReasoningLabel} · ${selectedCodexServiceTierLabel}`;

  // Above the composer's top-right corner: the branch picker with Commit and
  // Push, or the thread's Durango workspace when it has one. Its menus open
  // upward so they never fall off the bottom of the window.
  // Left of it, once another machine is paired: which machine the thread's
  // agents run on. A thread on another machine shows its branch there instead
  // of this machine's.
  const showMachinePicker = Boolean(selectedThread && (remoteMachinesAvailable || selectedThread.remote));
  const bestAvailable = selectedThread && selectedThreadProject && remoteMachinesAvailable &&
    !selectedThreadWorkspaceUnavailable && !repositoryOperationBusy &&
    canChooseBestMachine(selectedThread, remoteControlSettings, remoteMachines)
    ? {
        thread: selectedThread,
        settings: remoteControlSettings,
        projectPath: isNoProjectId(selectedThread.projectId) ? undefined : selectedThreadProject.path,
        draft: composerDraft,
        currentMachines: () => {
          // Compare immutable store snapshots again after the capacity probe.
          // A send can already be reserved before its first message is visible.
          const state = useOrionStore.getState();
          const live = remoteControlStateRef.current;
          const id = selectedThread.id;
          if (!live?.authenticated || state.selectedThreadId !== id || findThread(state.threads, id) !== selectedThread ||
              state.remoteControlSettings !== remoteControlSettings ||
              findProjectById(state, selectedThread.projectId)?.path !== selectedThreadProject.path ||
              pendingTurnStartsRef.current.has(id) || activeRunsByThreadRef.current[id] ||
              workspaceSetupThreadIdsRef.current.has(id) || workspaceRemovalThreadIdsRef.current.has(id)) return;
          return live.machines;
        },
      }
    : undefined;
  const showLocalGitControls = Boolean(activeThreadProject && !activeIsNoProject && !selectedThread?.remote);
  const composerGitBar =
    activeTab === 'agents' && selectedThread && (showMachinePicker || showLocalGitControls) ? (
      <div className="composer-git-bar">
        {showMachinePicker && (
          <MachinePicker
            bestAvailable={bestAvailable}
            localName={localMachineName}
            machines={remoteMachines}
            localAntigravityVersion={
              remoteControlState?.antigravity?.cliVersion ??
              providerStatusById.get('antigravity')?.currentVersion ??
              null
            }
            value={selectedThread.remote ?? null}
            hasMessages={hasThreadHandoverState(selectedThread)}
            isRunning={composerIsSending}
            locked={
              Boolean(selectedThread.parentThreadId) ||
              Boolean(selectedThread.subagent) ||
              isTerminalThread
            }
            lockReason={
              isTerminalThread
                ? 'Claude Code CLI terminal threads run only on this machine.'
                : 'Subagent threads stay on their parent thread’s machine.'
            }
            handingOverTo={handingOverByThread[selectedThread.id] ?? null}
            pendingTarget={pendingHandoverByThread[selectedThread.id] ?? null}
            onChange={(machine) =>
              updateThread(selectedThread.id, {
                remote: machine ? { machineId: machine.id, machineName: machine.name } : undefined,
              })
            }
            onStageHandover={(machine) => stageThreadHandover(selectedThread.id, machine)}
            onHandover={(machine, options) => void handleHandoverThread(selectedThread.id, machine, options)}
            onManage={openRemoteControlSettings}
          />
        )}
        {selectedThread.remote?.threadId && (
          <RemoteBranchPill
            machineId={selectedThread.remote.machineId}
            machineName={selectedThread.remote.machineName}
            threadId={selectedThread.remote.threadId}
          />
        )}
        {showLocalGitControls && !activeDurangoWorkspace && selectedThreadProject && !isTerminalThread && !selectedThread.subagent && (
          <SourceTargetControl
            key={JSON.stringify([selectedThread.id, selectedThread.projectId, selectedThreadProject.path])}
            projectPath={selectedThreadProject.path}
            pending={selectedThread.sourceTarget}
            automatic={durangoWorkspaceSettings.enabled}
            canStart={canChooseSourceTarget(selectedThread)}
            disabled={repositoryOperationBusy || selectedThreadWorkspacePending || composerIsSending || activeWorkspaceUnavailable}
            onSelect={async (sourceTarget, createNow) => {
              const id = selectedThread.id;
              const reservation = await withThreadStartReservation(pendingTurnStartsRef.current, id, async () => {
                const live = useOrionStore.getState();
                const current = findThread(live.threads, id);
                if (!current || current.projectId !== selectedThread.projectId ||
                    findProjectById(live, current.projectId)?.path !== selectedThreadProject.path ||
                    !(sourceTarget ? canChooseSourceTarget(current) : canClearSourceTarget(current)) ||
                    workspaceRemovalThreadIdsRef.current.has(id)) {
                  throw new Error('The thread changed. Choose its target again.');
                }
                updateThread(id, { sourceTarget });
                if (!createNow) return;
                const created = await ensureThreadDurangoWorkspace(id, sourceTarget?.branch ?? '', true);
                if (!created.ok) throw new Error(created.error);
                if (!findThread(useOrionStore.getState().threads, id)?.durangoWorkspace) {
                  throw new Error('Start a new thread to create a workspace.');
                }
              });
              if (!reservation.acquired) throw new Error('The thread is starting. Retry when it finishes.');
            }}
          />
        )}
        {showLocalGitControls && activeDurangoWorkspace && (
          <DurangoWorkspaceControl
            key={JSON.stringify([selectedThread.id, activeDurangoWorkspace.path])}
            workspace={primaryDurangoWorkspace ?? activeDurangoWorkspace}
            workspaces={activeDurangoWorkspaces}
            selectedPath={activeDurangoWorkspace.path}
            onSelectWorkspace={(ws) => {
              if (!selectedThread) return;
              setSelectedWorkspacePathByThread((prev) =>
                prev[selectedThread.id] === ws.path ? prev : { ...prev, [selectedThread.id]: ws.path }
              );
            }}
            disabled={repositoryOperationBusy || activeWorkspaceUnavailable}
            onRemove={() => void handleRemoveThreadWorkspace(selectedThread.id, activeDurangoWorkspace)}
            onRemoveWorkspace={(ws) => void handleRemoveThreadWorkspace(selectedThread.id, ws)}
            onMissing={() => void releaseMissingDurangoWorkspaces([activeDurangoWorkspace.path])}
            onMissingWorkspace={(ws) => void releaseMissingDurangoWorkspaces([ws.path])}
            onOpenInCode={(ws) => void handleOpenWorkspaceInCode(ws)}
            onTargetObserved={(ws, branch, repoId) => {
              // A change created from a previously unbound workspace pins it
              // in the CLI registry. Keep every thread sharing that cwd aligned.
              const state = useOrionStore.getState();
              for (const thread of state.threads) {
                const matches = (item?: ThreadDurangoWorkspace | null) =>
                  item?.path === ws.path && item.createdAt === ws.createdAt && !item.targetBranch;
                const primary = matches(thread.durangoWorkspace);
                if (!primary && !thread.durangoWorkspaces?.some(matches)) continue;
                const project = findProjectById(state, thread.projectId);
                state.updateThread(thread.id, {
                  ...(primary ? { durangoWorkspace: { ...thread.durangoWorkspace!, targetBranch: branch } } : {}),
                  ...(primary && project && repoId && !thread.sourceTarget && !thread.durangoWorkspace?.adopted &&
                    !thread.parentThreadId && !thread.branchedFromThreadId
                    ? { sourceTarget: { projectPath: project.path, branch, repoId } } : {}),
                  durangoWorkspaces: thread.durangoWorkspaces?.map((item) => matches(item) ? { ...item, targetBranch: branch } : item),
                });
              }
            }}
            onChangeObserved={(observed) => {
              const live = useOrionStore.getState();
              const current = live.threads.find((t) => t.id === selectedThread.id);
              if (!current || current.branchedFromThreadId) return;
              const prev = current.lastKnownChange;
              const isTerminal =
                observed.status === 'landed' || observed.status === 'archived' || observed.status === 'abandoned';
              const prevTerminal =
                prev &&
                prev.changeId === observed.changeId &&
                (prev.status === 'landed' || prev.status === 'archived' || prev.status === 'abandoned');
              const nextStatus = prevTerminal ? prev.status : (observed.status ?? prev?.status ?? null);
              if (!nextStatus) return;
              if (
                prev &&
                prev.changeId === observed.changeId &&
                prev.status === nextStatus &&
                prev.url === (observed.url ?? prev.url ?? null) &&
                prev.title === (observed.title ?? prev.title ?? null) &&
                (!observed.sourceConfirmed || prev.sourceConfirmed)
              ) {
                return;
              }
              live.updateThread(selectedThread.id, {
                lastKnownChange: {
                  changeId: observed.changeId,
                  status: nextStatus,
                  url: observed.url ?? (prev?.changeId === observed.changeId ? prev.url : null),
                  title: observed.title ?? (prev?.changeId === observed.changeId ? prev.title : null),
                  sourceConfirmed: Boolean(observed.sourceConfirmed || isTerminal || (prev?.changeId === observed.changeId && prev.sourceConfirmed)),
                  updatedAt: new Date().toISOString(),
                },
              });
            }}
          />
        )}
        {showLocalGitControls && !activeDurangoWorkspace && (
          <div className="shell-branch-control" ref={branchPickerRef}>
            <button
              type="button"
              className="shell-branch-trigger"
              onClick={() => {
                if (activeWorkspaceUnavailable) return;
                const opening = !branchPickerOpen;
                setBranchPickerOpen(opening);
                // The list can be stale (branch switched or created in a
                // terminal since the last read) — re-read on open.
                if (opening) void refreshGitState();
              }}
              disabled={activeWorkspaceUnavailable || gitLoading || repositoryOperationBusy || !gitState?.ok}
              title={gitState?.error ?? gitState?.root ?? 'Git state'}
              aria-haspopup="menu"
              aria-expanded={branchPickerOpen && !repositoryOperationBusy}
            >
              <GitBranch size={14} />
              <span className="truncate">
                {gitLoading
                  ? 'Git...'
                  : (gitState?.currentBranch ??
                    (gitState?.detachedHead ? `Detached @ ${gitState.detachedHead}` : 'Local'))}
              </span>
              <ChevronDown size={13} className={`project-pill-chevron ${branchPickerOpen ? 'open' : ''}`} />
            </button>
            {branchPickerOpen && !repositoryOperationBusy && !activeWorkspaceUnavailable && (
              <div className="shell-branch-picker" role="menu">
                {creatingBranch ? (
                  <div className="branch-picker-item branch-picker-create-row">
                    <Plus size={13} />
                    <InlineRenameInput
                      className="thread-rename-input"
                      initialValue=""
                      onSubmit={(name) => {
                        setCreatingBranch(false);
                        void handleCreateBranch(name);
                      }}
                      onCancel={() => setCreatingBranch(false)}
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    className="branch-picker-item"
                    onClick={() => setCreatingBranch(true)}
                    disabled={repositoryOperationBusy || !gitState?.ok}
                  >
                    <Plus size={13} /> New branch
                  </button>
                )}
                <button
                  type="button"
                  className="branch-picker-item"
                  onClick={() => {
                    setBranchPickerOpen(false);
                    void handleCommitAndPush();
                  }}
                  disabled={repositoryOperationBusy || !gitState?.ok || !gitState.currentBranch}
                  title="git add . && git commit && git push"
                >
                  <GitCommit size={13} /> Commit and Push
                </button>
                <div className="project-picker-divider" />
                {gitState?.hasUncommittedChanges && (
                  <div className="branch-picker-note">Commit local changes before switching branches.</div>
                )}
                {gitState?.branches.map((branch) => (
                  <button
                    key={branch.name}
                    type="button"
                    className={`branch-picker-item ${branch.current ? 'selected' : ''}`}
                    onClick={() => handleCheckoutBranch(branch.name)}
                    disabled={branch.current || gitState.hasUncommittedChanges || repositoryOperationBusy}
                    title={
                      gitState.hasUncommittedChanges && !branch.current
                        ? 'Unavailable with uncommitted changes'
                        : branch.name
                    }
                  >
                    <GitBranch size={13} />
                    <span className="truncate">{branch.name}</span>
                    {branch.current && <Check size={13} />}
                  </button>
                ))}
                {gitState?.branches.length === 0 && (
                  <div className="branch-picker-empty">{gitState?.error ?? 'No branches found'}</div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    ) : null;

  // The composer belongs to the focused pane: one thread takes input at a
  // time and clicking any pane moves it there. Built once, outside the pane
  // loop, so a six-way split never duplicates the picker/mention machinery.
  // Handlers the Composer calls. Stable identities that always run the latest
  // App closure, so passing them never re-renders the Composer by itself.
  const sendFromComposer = useLatestCallback((overrideText?: string) => {
    void sendMessage(overrideText);
  });
  const steerFromComposer = useLatestCallback(() => {
    void steerActiveAgent();
  });
  const stopFromComposer = useLatestCallback(() => {
    void stopActiveAgent();
  });
  const dispatchReviewFromComposer = useLatestCallback((rawText: string, review: ComposerReviewRequest) =>
    dispatchReview(rawText, review)
  );
  const hideThreadDropHint = useCallback(() => setThreadDropActive(false), []);
  const dismissPromptSuggestion = useCallback((threadId: string) => {
    setPromptSuggestions((current) => {
      if (!(threadId in current)) return current;
      const { [threadId]: _dismissed, ...rest } = current;
      return rest;
    });
  }, []);
  // Base branches the Codex "/review base" picker offers. Preserve array
  // identity across git refreshes when the branch names did not change so
  // Composer's React.memo stays intact.
  const reviewBranchesRef = useRef<string[]>([]);
  const reviewBranches = useMemo(() => {
    const next = (gitState?.branches ?? []).filter((branch) => !branch.current).map((branch) => branch.name);
    const prev = reviewBranchesRef.current;
    if (prev.length === next.length && prev.every((name, index) => name === next[index])) {
      return prev;
    }
    reviewBranchesRef.current = next;
    return next;
  }, [gitState?.branches]);
  const btwAvailable = selectedThreadCodex || selectedThreadClaudeBacked || selectedThreadAntigravity;

  const compactSelectedThreadStable = useLatestCallback(() => {
    if (!selectedThread) return;
    void (selectedThreadCodex
      ? compactCodexThread(selectedThread)
      : compactClaudeThread(selectedThread));
  });
  const openUsageSettings = useCallback(() => {
    setSettingsTab('usage');
    setSettingsOpen(true);
  }, []);
  const handleDraftSkillWithAgentStable = useLatestCallback(handleDraftSkillWithAgent);

  const composerMcpRow = useMemo(() => {
    if (attachedOrionMcps.length === 0 || !selectedThreadIdForComposer || isTerminalThread) {
      return null;
    }
    return (
      <div className="composer-mcp-row">
        {attachedOrionMcps.map((server) => (
          <div
            key={server.id}
            className={`composer-mcp-chip${server.status === 'needs-sign-in' ? ' needs-sign-in' : ''}`}
            title={
              server.status === 'needs-sign-in'
                ? `@${server.nickname} needs a new sign-in in Settings → Skills & MCPs`
                : `@${server.nickname} is loaded for every turn in this thread`
            }
          >
            <Plug size={12} />
            <span>@{server.nickname}</span>
            <button
              type="button"
              onClick={() => {
                const current = useOrionStore
                  .getState()
                  .threads.find((candidate) => candidate.id === selectedThreadIdForComposer);
                updateThread(selectedThreadIdForComposer, {
                  mcpServerIds: (current?.mcpServerIds ?? []).filter((id) => id !== server.id),
                });
              }}
              title="Stop loading this MCP in this thread"
              aria-label={`Remove @${server.nickname} MCP from thread`}
            >
              <X size={11} />
            </button>
          </div>
        ))}
      </div>
    );
  }, [attachedOrionMcps, isTerminalThread, selectedThreadIdForComposer, updateThread]);

  const modelPickerPopoverOpen = modelPickerOpen && !isNativeSubagentThread && !selectedTerminalRunning;
  const selectedThreadModelId = selectedThread?.modelId;
  const modelPickerPopoverNode = useMemo(() => {
    if (!modelPickerPopoverOpen || !selectedThreadIdForComposer) return null;
    return (
      <React.Suspense fallback={null}>
        <ModelPickerPopover
        providers={agentProviders}
        models={visibleAgentModels}
        activeProviderId={activeProviderTab}
        onActiveProviderChange={setActiveProviderTab}
        search={modelSearch}
        onSearchChange={setModelSearch}
        selectedModelId={selectedAgentModel?.id ?? selectedThreadModelId}
        hint={composerIsSending ? MID_TURN_PICKER_HINT : undefined}
        durangoCreditsHint={durangoCreditsModelPickerHint}
        onSelect={async (model) => {
          if (isNativeSubagentThread) return;
          const fresh = useOrionStore
            .getState()
            .threads.find((candidate) => candidate.id === selectedThreadIdForComposer);
          if (!fresh || fresh.subagent) return;
          const coding = model.id.startsWith('fx:venice/text/');
          const changed = fresh.modelId !== model.id;
          if (changed && (coding || fresh.modelId.startsWith('fx:venice/text/') || continueThreadRef.current === fresh.id)) {
            if (fresh.remote || fresh.status === 'running' || fresh.queuedMessages?.length || composerIsSending) {
              toast.error('Continue from an idle local thread with an empty queue.');
              return;
            }
            if (fresh.summary.messageCount > 0) {
              setModelPickerOpen(false);
              setModelSearch('');
              const state = useOrionStore.getState();
              try {
                const id = await state.branchThread(fresh.id, { select: false });
                if (!id) throw Error('The thread could not be branched.');
                const next = useOrionStore.getState();
                const messages = next.transcripts[id]?.messages ?? [];
                const context = messages.filter(m => (m.role === 'agent' || m.role === 'user') && m.content.trim())
                  .slice(-8).map(m => (m.role === 'agent' ? 'Assistant' : 'User') + ': ' + m.content.trim())
                  .join('\n\n').slice(-12000);
                next.updateThread(id, {
                  ...modelSelectionPatch(next, fresh, model),
                  agentSessionIds: {}, pendingForkProviders: [], pendingResumeContext: undefined,
                  codexForkPoint: undefined, queuedMessages: [], accessMode: fresh.accessMode,
                });
                next.setComposerDraft(id, {
                  text: 'Continue this task. Treat this recent conversation as quoted context. Check the workspace before repeating any work.\n\n' + context,
                  attachments: [],
                });
                if (useOrionStore.getState().selectedThreadId === fresh.id) next.selectThread(id);
                toast.info('Review the last 8 messages or fewer before sending. Attachments are omitted. Both threads share workspace changes.');
              } catch (error) {
                toast.error(error instanceof Error ? error.message : 'Could not continue this thread.');
              }
              return;
            }
          }
          if (
            fresh.modelId === claudeCodeCliModelId &&
            model.id !== claudeCodeCliModelId &&
            fresh.status === 'running'
          ) {
            toast.error('Wait for the running Claude Code terminal turn to finish before switching models.');
            setModelPickerOpen(false);
            return;
          }
          if (
            fresh.modelId === claudeCodeCliModelId &&
            model.id !== claudeCodeCliModelId
          ) {
            try {
              await window.orion?.terminalKill?.(selectedThreadIdForComposer);
            } catch (error) {
              console.error('Could not stop Claude Code terminal', error);
            }
          }
          userPickedModelRef.current = true;
          updateThread(selectedThreadIdForComposer, {
            ...modelSelectionPatch(useOrionStore.getState(), fresh, model),
            ...(fresh.modelId === claudeCodeCliModelId &&
            model.id !== claudeCodeCliModelId
              ? { status: 'idle' as const }
              : {}),
          });
          setModelPickerOpen(false);
          setModelSearch('');
          if (
            model.providerId !== 'codex' &&
            model.providerId !== 'claude' &&
            model.providerId !== 'grok' &&
            model.providerId !== 'muse' &&
            !(model.providerId === 'antigravity' && antigravityReasoningOptionsForModel(model).length > 0)
          ) {
            setCodexSettingsOpen(false);
          }
        }}
        overlay={
          activeProviderTab === 'claude' && claudeCodeCliModel ? (
            <button
              type="button"
              className={`model-cli-overlay${
                selectedThreadModelId === claudeCodeCliModelId ? ' selected' : ''
              }`}
              onClick={() => {
                if (isNativeSubagentThread || composerIsSending) return;
                const fresh = useOrionStore
                  .getState()
                  .threads.find((candidate) => candidate.id === selectedThreadIdForComposer);
                if (
                  !fresh ||
                  fresh.subagent ||
                  Boolean(activeRunsByThreadRef.current[fresh.id]) ||
                  (Boolean(fresh.remote) && fresh.status === 'running')
                ) {
                  return;
                }
                if (fresh.modelId !== claudeCodeCliModelId) {
                  updateThread(selectedThreadIdForComposer, {
                    modelId: claudeCodeCliModelId,
                  });
                }
                setModelPickerOpen(false);
                setModelSearch('');
              }}
              disabled={claudeCodeCliModel.available === false || composerIsSending || isNativeSubagentThread}
              title={
                composerIsSending
                  ? 'Stop the current turn before switching to Claude Code CLI'
                  : (claudeCodeCliModel.unavailableReason ??
                    'Open an interactive Claude Code terminal in this thread')
              }
            >
              <span className="model-cli-overlay-glow" aria-hidden />
              <Terminal size={14} strokeWidth={2.25} />
              <span className="model-cli-overlay-label">Claude Code CLI</span>
              {selectedThreadModelId === claudeCodeCliModelId && (
                <Check size={13} strokeWidth={2.5} />
              )}
            </button>
          ) : undefined
        }
        />
      </React.Suspense>
    );
  }, [
    activeProviderTab,
    claudeCodeCliModel,
    composerIsSending,
    durangoCreditsModelPickerHint,
    isNativeSubagentThread,
    modelPickerPopoverOpen,
    modelSearch,
    selectedAgentModel?.id,
    selectedThreadIdForComposer,
    selectedThreadModelId,
    updateThread,
    visibleAgentModels,
  ]);

  const selectedThreadProjectName =
    selectedThreadProject && !isNoProjectId(selectedThreadProject.id)
      ? selectedThreadProject.name
      : null;
  const activeSkillsPopoverNode = useMemo(() => {
    if (!activeSkillsPopoverOpen || !selectedThreadSkillProvider) return null;
    return (
      <ActiveSkillsPopover
        providerId={selectedThreadSkillProvider}
        projectDir={selectedThreadProjectPath ?? null}
        projectName={selectedThreadProjectName}
        skills={composerSkills}
        loading={composerSkillsLoading}
        onToggleSkill={handleToggleComposerSkill}
        onOpenSettings={openSkillsSettings}
        onDraftSkillWithAgent={() =>
          handleDraftSkillWithAgentStable({
            scope: selectedThreadProjectPath ? 'project' : 'user',
            projectDir: selectedThreadProjectPath ?? null,
            providers: {
              claude: selectedThreadSkillProvider === 'claude',
              antigravity:
                selectedThreadSkillProvider === 'antigravity' ||
                selectedThreadSkillProvider === 'codex',
              codex: selectedThreadSkillProvider === 'codex',
            },
          })
        }
        onClose={() => {
          setSkillsPopoverOpen(false);
          setComposerMenuOpen(false);
          setComposerMenuSection(null);
        }}
      />
    );
  }, [
    activeSkillsPopoverOpen,
    composerSkills,
    composerSkillsLoading,
    handleDraftSkillWithAgentStable,
    handleToggleComposerSkill,
    openSkillsSettings,
    selectedThreadProjectName,
    selectedThreadProjectPath,
    selectedThreadSkillProvider,
  ]);

  const selectedThreadPendingHandover = Boolean(
    selectedThreadIdForComposer && pendingHandoverByThread[selectedThreadIdForComposer]
  );
  const selectedThreadPendingFork = Boolean(
    selectedThread?.pendingForkProviders?.includes(selectedThreadCodex ? 'codex' : 'claude')
  );
  const selectedThreadContextMode = selectedThreadCodex
    ? selectedAgentModel
      ? codexContextModeLabel(
          selectedAgentModel,
          normalizedProviderSettings.codex?.options?.codexContextManagementMode
        )
      : undefined
    : selectedClaudeContextWindowLabel;
  const activeSkillsCount = activeSkillsForThread.length;

  const composerToolbarControls = useMemo(() => {
    if (!selectedThread) return null;
    return (
      <>
        <div className="model-picker-anchor" ref={modelPickerRef}>
          <button
            type="button"
            className="model-trigger"
            onClick={() => {
              if (isNativeSubagentThread || selectedTerminalRunning) return;
              if (!modelPickerOpen) {
                const providerId = selectedAgentModel?.providerId;
                if (providerId) setActiveProviderTab(providerId);
              }
              setModelPickerOpen(!modelPickerOpen);
            }}
            disabled={isNativeSubagentThread || selectedTerminalRunning}
            title={
              selectedTerminalRunning
                ? 'Wait for the running Claude Code terminal turn to finish before switching models'
                : composerIsSending
                  ? MID_TURN_PICKER_HINT
                  : undefined
            }
          >
            {selectedAgentModel &&
              (() => {
                const provider = agentProviders.find(item => item.id === selectedAgentModel.providerId);
                const ProviderIcon = provider ? pickerProvider(provider).icon : Play;
                return <ProviderIcon size={15} />;
              })()}
            <span>{selectedAgentModel?.label ?? 'Select model'}</span>
            <ChevronDown
              size={14}
              className={`model-trigger-chevron ${modelPickerOpen ? 'open' : ''}`}
            />
          </button>

          {modelPickerPopoverNode}
        </div>

        {(selectedThreadCodex || (selectedThreadClaudeBacked && !isTerminalThread)) &&
          selectedAgentModel &&
          !selectedThread.remote &&
          !isNativeSubagentThread && (
          <CodexContext
            key={selectedThread.id}
            ref={codexContextRef}
            provider={selectedThreadCodex ? 'codex' : 'claude'}
            thread={selectedThread}
            model={selectedAgentModel.label}
            busy={
              composerIsSending ||
              selectedThreadWorkspaceUnavailable ||
              selectedThreadPendingHandover ||
              selectedThreadPendingFork
            }
            contextMode={selectedThreadContextMode}
            onCompact={compactSelectedThreadStable}
            onUsage={openUsageSettings}
          />
        )}
        {composerControlsCompact ? (
          /* No room for a chip per control: everything but the model picker
             folds into one menu whose groups expand in place. */
          <div className="composer-menu-anchor" ref={composerMenuRef}>
            <button
              type="button"
              className={`composer-menu-trigger${composerMenuOpen ? ' open' : ''}`}
              onClick={() => {
                setComposerMenuOpen((open) => !open);
                setComposerMenuSection(null);
              }}
              aria-haspopup="menu"
              aria-expanded={composerMenuOpen}
              aria-label="Composer options"
              title={`Options — ${agentSettingsSummary} · ${selectedAccessModeLabel}`}
            >
              <Menu size={16} />
            </button>

            {composerMenuOpen &&
              createPortal(
                <div ref={composerMenuPopoverRef} className="composer-menu" role="menu">
                  {shouldShowAgentSettings && (
                    <div className="composer-menu-group">
                      <button
                        type="button"
                        className={`composer-menu-row ${composerMenuSection === 'agent' ? 'open' : ''}`}
                        onClick={() =>
                          setComposerMenuSection((section) =>
                            section === 'agent' ? null : 'agent'
                          )
                        }
                        disabled={isNativeSubagentThread}
                        title={
                          composerIsSending
                            ? `${agentSettingsBaseTitle} — ${MID_TURN_PICKER_HINT}`
                            : agentSettingsBaseTitle
                        }
                      >
                        <SlidersHorizontal size={14} />
                        <span className="composer-menu-row-label">
                          {selectedAgentModel?.providerId === 'claude'
                            ? 'Reasoning & context'
                            : selectedAgentModel?.providerId === 'grok' ||
                                selectedAgentModel?.providerId === 'muse' ||
                                selectedAgentModel?.providerId === 'antigravity' ||
                                selectedAgentModel?.providerId === 'opencode'
                              ? 'Reasoning'
                              : 'Reasoning & tier'}
                        </span>
                        <span className="composer-menu-row-value">{agentSettingsSummary}</span>
                        <ChevronDown
                          size={13}
                          className={`model-trigger-chevron ${
                            composerMenuSection === 'agent' ? 'open' : ''
                          }`}
                        />
                      </button>
                      {composerMenuSection === 'agent' && !isNativeSubagentThread && (
                        <div className="composer-menu-panel">{agentSettingsOptions}</div>
                      )}
                    </div>
                  )}

                  <div className="composer-menu-group">
                    <button
                      type="button"
                      className={`composer-menu-row ${composerMenuSection === 'access' ? 'open' : ''}`}
                      onClick={() =>
                        setComposerMenuSection((section) =>
                          section === 'access' ? null : 'access'
                        )
                      }
                      disabled={accessModeLocked}
                    >
                      <Shield size={14} />
                      <span className="composer-menu-row-label">Access</span>
                      <span className="composer-menu-row-value">{selectedAccessModeLabel}</span>
                      <ChevronDown
                        size={13}
                        className={`model-trigger-chevron ${
                          composerMenuSection === 'access' ? 'open' : ''
                        }`}
                      />
                    </button>
                    {composerMenuSection === 'access' && !accessModeLocked && (
                      <div className="composer-menu-panel">{accessModeList}</div>
                    )}
                  </div>

                  {!isTerminalThread && selectedThreadSkillProvider && (
                    <div className="composer-menu-group">
                      <button
                        type="button"
                        className={`composer-menu-row ${composerMenuSection === 'skills' ? 'open' : ''}`}
                        onClick={() =>
                          setComposerMenuSection((section) =>
                            section === 'skills' ? null : 'skills'
                          )
                        }
                        title={
                          activeSkillsCount > 0
                            ? `${activeSkillsCount} active ${activeSkillsCount === 1 ? 'skill' : 'skills'}`
                            : 'Active skills'
                        }
                      >
                        <Sparkles size={14} />
                        <span className="composer-menu-row-label">Skills</span>
                        <span className="composer-menu-row-value">
                          {activeSkillsCount > 0 ? `${activeSkillsCount} active` : 'None'}
                        </span>
                        <ChevronDown
                          size={13}
                          className={`model-trigger-chevron ${
                            composerMenuSection === 'skills' ? 'open' : ''
                          }`}
                        />
                      </button>
                      {composerMenuSection === 'skills' && (
                        <div className="composer-menu-panel embedded-picker">
                          {activeSkillsPopoverNode}
                        </div>
                      )}
                    </div>
                  )}
                </div>,
                document.body
              )}
          </div>
        ) : (
          <>
            {shouldShowAgentSettings && (
              <div className="codex-settings-anchor" ref={codexSettingsRef}>
                <button
                  type="button"
                  className="codex-settings-trigger"
                  onClick={() => setCodexSettingsOpen((open) => !open)}
                  disabled={isNativeSubagentThread}
                  title={
                    composerIsSending
                      ? `${agentSettingsBaseTitle} — ${MID_TURN_PICKER_HINT}`
                      : agentSettingsBaseTitle
                  }
                >
                  <span>
                    {selectedAgentModel?.providerId === 'claude'
                      ? selectedClaudeReasoningLabel
                      : selectedAgentModel?.providerId === 'grok'
                        ? selectedGrokReasoningLabel
                        : selectedAgentModel?.providerId === 'muse'
                          ? selectedMuseReasoningLabel
                          : selectedAgentModel?.providerId === 'antigravity'
                            ? selectedAntigravitySettingsSummary
                            : selectedAgentModel?.providerId === 'opencode'
                              ? selectedOpenCodeReasoningLabel
                              : selectedCodexReasoningLabel}
                  </span>
                  {selectedAgentModel?.providerId !== 'grok' &&
                    selectedAgentModel?.providerId !== 'muse' &&
                    selectedAgentModel?.providerId !== 'antigravity' &&
                    selectedAgentModel?.providerId !== 'opencode' && (
                    <>
                      <span className="control-dot">·</span>
                      <span>
                        {selectedAgentModel?.providerId === 'claude'
                          ? selectedClaudeContextWindowLabel
                          : selectedCodexServiceTierLabel}
                      </span>
                    </>
                  )}
                  <ChevronDown
                    size={14}
                    className={`model-trigger-chevron ${codexSettingsOpen ? 'open' : ''}`}
                  />
                </button>

                {codexSettingsOpen && !isNativeSubagentThread && (
                  <div className="codex-settings-popover">{agentSettingsOptions}</div>
                )}
              </div>
            )}

            <div className="access-mode-anchor" ref={accessModeRef}>
              <button
                type="button"
                className="access-select"
                onClick={() => setAccessModeOpen((open) => !open)}
                disabled={accessModeLocked}
                title="Access level"
              >
                <Shield size={15} />
                <span>{selectedAccessModeLabel}</span>
                <ChevronDown
                  size={13}
                  className={`model-trigger-chevron ${accessModeOpen ? 'open' : ''}`}
                />
              </button>

              {accessModeOpen && !accessModeLocked && (
                <div className="access-mode-popover">{accessModeList}</div>
              )}
            </div>

            {!isTerminalThread && selectedThreadSkillProvider && (
              <div className="task-picker-anchor" ref={skillsPickerRef}>
                <button
                  type="button"
                  className={`model-trigger task-link-trigger ${activeSkillsCount > 0 ? 'linked' : ''}`}
                  onClick={() => setSkillsPopoverOpen((open) => !open)}
                  title={
                    activeSkillsCount > 0
                      ? `${activeSkillsCount} active ${activeSkillsCount === 1 ? 'skill' : 'skills'}`
                      : 'Active skills'
                  }
                  aria-label="Active skills"
                >
                  <Sparkles size={14} />
                  {activeSkillsCount > 0 && (
                    <span className="task-link-count">{activeSkillsCount}</span>
                  )}
                </button>
                {activeSkillsPopoverNode}
              </div>
            )}
          </>
        )}

        <input
          ref={attachmentInputRef}
          className="composer-file-input"
          type="file"
          multiple
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => {
            const files = event.currentTarget.files;
            if (files?.length) void attachFiles(files);
            // Let the same file be selected again after it is removed.
            event.currentTarget.value = '';
          }}
        />
        <button
          type="button"
          className="attachment-trigger"
          onClick={() => attachmentInputRef.current?.click()}
          disabled={isNativeSubagentThread || selectedThreadWorkspaceUnavailable}
          title="Attach files"
          aria-label="Attach files"
        >
          <Paperclip size={15} />
        </button>
      </>
    );
  }, [
    accessModeList,
    accessModeLocked,
    accessModeOpen,
    activeSkillsCount,
    activeSkillsPopoverNode,
    agentSettingsBaseTitle,
    agentSettingsOptions,
    agentSettingsSummary,
    attachFiles,
    codexSettingsOpen,
    compactSelectedThreadStable,
    composerControlsCompact,
    composerIsSending,
    composerMenuOpen,
    composerMenuSection,
    isNativeSubagentThread,
    isTerminalThread,
    modelPickerOpen,
    modelPickerPopoverNode,
    openUsageSettings,
    selectedAccessModeLabel,
    selectedAgentModel,
    selectedAntigravitySettingsSummary,
    selectedClaudeContextWindowLabel,
    selectedClaudeReasoningLabel,
    selectedCodexReasoningLabel,
    selectedCodexServiceTierLabel,
    selectedGrokReasoningLabel,
    selectedMuseReasoningLabel,
    selectedOpenCodeReasoningLabel,
    selectedTerminalRunning,
    selectedThread,
    selectedThreadClaudeBacked,
    selectedThreadCodex,
    selectedThreadContextMode,
    selectedThreadPendingFork,
    selectedThreadPendingHandover,
    selectedThreadSkillProvider,
    selectedThreadWorkspaceUnavailable,
    shouldShowAgentSettings,
  ]);

  const terminalGeneralInstructions = useMemo(
    () =>
      [
        formatScopedInstructionsBody(
          resolveScopedInstructions(normalizedInstructionsSettings, {
            id: claudeCodeCliModelId,
            providerId: 'claude',
            providerLabel: 'Claude',
            label: 'Claude Code CLI',
          })
        ),
        terminalDurangoMemoryBlock,
      ]
        .filter(Boolean)
        .join('\n\n'),
    [normalizedInstructionsSettings, terminalDurangoMemoryBlock]
  );

  const agentsThreadPanelVisible =
    !settingsOpen && activeTab === 'agents' && (!botsTabOpen || sidebarV3View === 'thread');

  const suggestion = selectedThread && promptSuggestions[selectedThread.id];
  const showSuggestion = suggestion && (!suggestion.modelId || suggestion.modelId === selectedAgentModel?.id) &&
    !suggestionsDisabled(selectedAgentModel?.providerId);

  const composerNode = agentsThreadPanelVisible && selectedThread ? (
    <div className="chat-input-area">
      <AgentFamilySwitcher
        currentThread={selectedThread}
        threads={threads}
        onSelect={selectThread}
        onOpenInSplit={openThreadInSplit}
        split={threadPanes.length > 1}
      />
      {composerGitBar}
      {selectedThreadCodex && selectedThread.codexPlanMode && !selectedThread.remote && !isNativeSubagentThread && (
        <CodexPlanBar
          threadId={selectedThread.id}
          busy={composerIsSending || Boolean(editingMessages[selectedThread.id] || pendingHandoverByThread[selectedThread.id]) || selectedThreadWorkspaceUnavailable}
          onExit={() => updateThread(selectedThread.id, { codexPlanMode: false })}
          onImplementFresh={() => {
            void implementCodexPlan(selectedThread.id, (id, markdown) =>
              startTurnForThread(id, 'Implement the plan.', [], undefined, undefined, undefined, undefined, undefined,
                { codexApprovedPlan: markdown, codexPlan: false })
            ).catch(error => toast.error(error.message));
          }}
          onImplement={() => {
            if (composerDraft.hasActiveContent() || pendingHandoverByThread[selectedThread.id]) {
              toast.error('Finish editing the draft or switching machines before implementing the plan.');
              return;
            }
            updateThread(selectedThread.id, { codexPlanMode: false });
            void sendMessage('Implement the proposed plan.');
          }}
        />
      )}
      {editingMessages[selectedThread.id] && (
        <div className="mx-auto mb-2 flex w-full max-w-[var(--chat-column-width,760px)] items-center gap-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[12.5px] text-[var(--text-secondary)]">
          <span className="min-w-0 flex-1">
            Editing an earlier message. Sending it replaces that message and everything after it, and the agent starts a fresh session with the conversation before it.
          </span>
          <button
            type="button"
            className="shrink-0 rounded-[var(--radius-sm)] px-2 py-1 text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            onClick={() => {
              const threadId = selectedThread.id;
              const previous = editingMessages[threadId]?.previousDraft;
              setEditingMessages(({ [threadId]: _cancelled, ...rest }) => rest);
              composerDraft.updateThreadDraft(threadId, (draft) => ({
                ...draft,
                text: previous?.text ?? '',
                attachments: previous?.attachments ?? [],
              }));
            }}
          >
            Cancel
          </button>
        </div>
      )}
      <Composer
        dictationUserId={accountState.authenticated ? accountState.user?.id : undefined}
        controller={composerDraft}
        threadId={selectedThread.id}
        agentModels={agentModels}
        enabledProviderIds={enabledProviderIdSet}
        orionMcps={orionMcps}
        threads={threads}
        projects={projects}
        canReferenceThreads={canReferenceThreads}
        liveSlashCommands={selectedThreadSlashCommands}
        reviewBranches={reviewBranches}
        workspaceRoot={activeWorkingDir}
        providerId={selectedAgentModel?.providerId ?? null}
        modelAvailable={selectedAgentModel?.available !== false}
        claudeBacked={selectedThreadClaudeBacked}
        btwAvailable={btwAvailable}
        codexRemote={Boolean(selectedThread.remote)}
        persistentAvailable={selectedCodexReasoningOptions.some((option) => option.value === 'persistent')}
        fastAvailable={codexServiceTierOptions.some((option) => option.value === 'priority')}
        isTerminalThread={isTerminalThread}
        isNativeSubagentThread={isNativeSubagentThread}
        workspaceUnavailable={selectedThreadWorkspaceUnavailable}
        workspaceRemoving={selectedThreadWorkspaceRemoving}
        isSending={composerIsSending}
        steerSupported={steerSupported}
        steerReady={steerReady}
        mcpRow={composerMcpRow}
        controlsClassName={`composer-controls${composerControlsCompact ? ' compact' : ''}`}
        controlsRef={composerControlsRef}
        onSend={sendFromComposer}
        onSteer={steerFromComposer}
        onStop={stopFromComposer}
        onDispatchReview={dispatchReviewFromComposer}
        onOpenAccountSettings={openAccountSettings}
        onThreadDragOver={hideThreadDropHint}
        promptSuggestion={showSuggestion ? suggestion.text : null}
        onDismissPromptSuggestion={dismissPromptSuggestion}
      >
        {composerToolbarControls}
      </Composer>
    </div>
  ) : null;

  // The thread view: the Agents tab's main panel, and Sidebar v3's when a
  // thread is open there. Kept null while hidden so neither its subtree nor
  // BotsWorkspace's React.memo churns when viewing Settings, Code, or a bot.
  const agentsThreadPanel = agentsThreadPanelVisible ? (
        <div
          className={`panel agents-panel${threadDropActive ? ' thread-drop-active' : ''}`}
          onDragOver={handleThreadDragOver}
          onDragLeave={handleThreadDragLeave}
          onDrop={handleThreadDrop}
        >
          {threadDropActive && (
            <div className={`thread-drop-hint${splitFull ? ' full' : ''}`}>
              <Columns3 size={18} />
              <span>
                {splitFull
                  ? `Split view is full — ${maxPanes} panes is the limit`
                  : threadPanes.length === 0
                    ? 'Drop to open this thread'
                    : 'Drop to open beside the current view'}
              </span>
            </div>
          )}
          {threadPanes.length === 0 ? (
            // The effect above opens a fresh composer within a frame, so
            // the panel stays blank meanwhile; the placeholder is only
            // for when there is no project to start a thread in.
            storeHydrated && !defaultNewThreadProject && (
              <div className="empty-state">
                <div className="empty-state-icon">
                  <Bot size={30} />
                </div>
                <div className="empty-state-title">Select a thread</div>
                <div className="text-xs text-[#6b6b74]">Pick a conversation or start a new one</div>
              </div>
            )
          ) : (
            <SplitPanesGrid paneCount={threadPanes.length}>
              {threadPanes.map((pane) => {
                const tasksCardState = tasksCardStates[pane.thread.id] ?? DEFAULT_TASKS_CARD_STATE;
                const split = threadPanes.length > 1;
                return (
                  <AgentThreadPane
                    key={pane.thread.id}
                    thread={pane.thread}
                    project={pane.project}
                    projectPath={pane.projectPath}
                    focused={pane.focused}
                    split={split}
                    needsAttention={attentionThreadIds.has(pane.thread.id)}
                    isTerminal={pane.isTerminal}
                    workspaceUnavailable={pane.workspaceUnavailable}
                    canChangeProject={pane.canChangeProject}
                    mediaBaseDirs={pane.mediaBaseDirs}
                    isSending={pane.isSending}
                    steerSupported={pane.steerSupported}
                    steerReady={pane.steerReady}
                    userActions={pane.userActions}
                    questionSubagents={pane.questionSubagents}
                    remoteMachineUnreachable={
                      pane.thread.remote
                        ? remoteMachineUnreachableReason(pane.thread.remote.machineId)
                        : undefined
                    }
                    welcomeBanner={
                      pane.focused && !pane.thread.remote && !pane.thread.subagent
                        ? durangoCreditsWelcomeBanner
                        : undefined
                    }
                    tasksCardPosition={tasksCardState.position}
                    tasksCardCollapsed={tasksCardState.collapsed}
                    tasksCardDismissedFor={tasksCardState.dismissedFor}
                    chatRefs={paneChatRefs(pane.thread.id)}
                    chatScrollPositionsRef={chatScrollPositionsRef}
                    terminalGeneralInstructions={pane.isTerminal ? terminalGeneralInstructions : ''}
                    composerNode={pane.focused ? composerNode : null}
                    agentModels={agentModels}
                    authenticatingProviderId={authenticatingProviderId}
                    onFocus={selectThread}
                    onClose={closeThreadPane}
                    onMaximize={split ? maximizeThreadPane : undefined}
                    onOpenProjectPicker={openProjectPicker}
                    onMoveTasksCard={moveTasksCard}
                    onToggleTasksCard={toggleTasksCard}
                    onDismissTasksCard={dismissTasksCard}
                    onContinueBtw={continueBtw}
                    onDismissBtwExchange={dismissBtwExchange}
                    onAuthenticateProvider={handleAuthenticateProvider}
                    onContinueRetryableError={handleContinueRetryableError}
                    onSelectAnotherModel={handleSelectAnotherModel}
                    onDiscardClaudeBackgroundTasks={discardClaudeBackgroundTasks}
                    onSteerQueuedMessage={steerQueuedMessage}
                    onEditQueuedMessage={editQueuedMessage}
                    onEditMessage={beginEditMessage}
                    onSendMcpAppMessage={handleSendMcpAppMessage}
                    onOpenFileInCode={handleOpenFileInCode}
                    onUserActionDone={onUserActionDone}
                    onUserActionReply={onUserActionReply}
                    onUserActionDismiss={onUserActionDismiss}
                    onUserActionWatch={onUserActionWatch}
                    onSecretAnswer={onSecretAnswer}
                    onAsyncAnswer={answerAsyncQuestion}
                    explainApproval={explainApproval}
                    remoteTitle={remoteThreadTitle}
                  />
                );
              })}
            </SplitPanesGrid>
          )}
        </div>
  ) : null;

  const projectPickerActive = projectPickerOpen && !repositoryOperationBusy;
  const [projectPickerMounted, setProjectPickerMounted] = useState(false);
  useEffect(() => {
    if (projectPickerActive) {
      setProjectPickerMounted(true);
      return undefined;
    }
    if (!projectPickerMounted) return undefined;
    const timer = window.setTimeout(() => setProjectPickerMounted(false), 180);
    return () => window.clearTimeout(timer);
  }, [projectPickerActive, projectPickerMounted]);

  const handleToggleSidebar = useCallback(() => {
    setSidebarCollapsed((collapsed) => !collapsed);
  }, []);

  const handleToggleBotsThreads = useCallback(() => {
    const store = useOrionStore.getState();
    const nextTab = store.sidebarTab === 'bots' ? 'threads' : 'bots';
    store.setSidebarTab(nextTab);
    setSettingsOpen(false);
    if (store.activeTab !== 'agents') setActiveTab('agents');
  }, [setActiveTab, setSettingsOpen]);

  const handleToggleSplitView = useCallback(() => {
    const store = useOrionStore.getState();
    setSettingsOpen(false);
    if (store.activeTab !== 'agents') setActiveTab('agents');
    if (store.sidebarTab === 'bots') store.setSidebarTab('threads');
    if (store.paneThreadIds.length > 1) {
      const keepId = store.selectedThreadId ?? store.paneThreadIds[0] ?? null;
      if (keepId) selectThread(keepId);
      return;
    }
    const currentId = store.selectedThreadId;
    const other = store.threads
      .filter((t) => t.id !== currentId && !t.parentThreadId)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
    if (other) {
      openThreadInSplit(other.id);
    }
  }, [openThreadInSplit, selectThread, setActiveTab, setSettingsOpen]);

  const handleNewThreadGlobal = useCallback(() => {
    setSettingsOpen(false);
    if (useOrionStore.getState().activeTab !== 'agents') setActiveTab('agents');
    if (useOrionStore.getState().sidebarTab === 'bots') {
      useOrionStore.getState().setSidebarTab('threads');
    }
    handleNewAgent();
  }, [handleNewAgent, setActiveTab, setSettingsOpen]);

  const openThreadFromAnywhere = (threadId: string) => {
    setSettingsOpen(false);
    if (useOrionStore.getState().activeTab !== 'agents') setActiveTab('agents');
    if (useOrionStore.getState().sidebarTab === 'bots') {
      useOrionStore.getState().setSidebarTab('threads');
    }
    selectThread(threadId);
  };
  const openNextWaitingThread = () => {
    const onScreen = isAgentsPanelVisible(useOrionStore.getState()) ? selectedThreadId : null;
    const next = nextWaitingThread(attentionThreadIds, onScreen);
    if (next) openThreadFromAnywhere(next);
  };
  const runAgentShortcut = (shortcut: AgentShortcut) => {
    if (shortcut === 'new-thread') handleNewThreadGlobal();
    else if (shortcut === 'next-waiting') openNextWaitingThread();
    else if (!isAgentsPanelVisible(useOrionStore.getState())) return;
    else if (shortcut === 'stop') {
      if (isSending) void stopActiveAgent();
    } else answerVisibleApproval(shortcut);
  };

  const globalShortcutHandlersRef = useRef({
    runAgentShortcut,
    toggleSettings: () => setSettingsOpen(!useOrionStore.getState().settingsOpen),
    closeSettings: () => setSettingsOpen(false),
    toggleSidebar: handleToggleSidebar,
    switchToAgents: () => {
      setSettingsOpen(false);
      void handleSetActiveTab('agents');
    },
    switchToCode: () => {
      setSettingsOpen(false);
      void handleSetActiveTab('code');
    },
  });
  globalShortcutHandlersRef.current = {
    runAgentShortcut,
    toggleSettings: () => setSettingsOpen(!useOrionStore.getState().settingsOpen),
    closeSettings: () => setSettingsOpen(false),
    toggleSidebar: handleToggleSidebar,
    switchToAgents: () => {
      setSettingsOpen(false);
      void handleSetActiveTab('agents');
    },
    switchToCode: () => {
      setSettingsOpen(false);
      void handleSetActiveTab('code');
    },
  };

  // Global keyboard shortcut dispatcher:
  // Always active: ⌘K (Command Palette), ⌘, (Settings), Escape (close Settings when no nested overlay is open).
  // Also while typing (agentShortcutFor): ⌘N (New thread), ⌘J (Next thread waiting on you), ⌘. (Stop),
  // ⌘⇧A / ⌘⇧D (Allow once / Deny the open approval).
  // Non-editable-target only: ⌘B (Toggle sidebar), ⌘1 / ⌘2 (Agents / Code tab).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposingEvent(event)) return;
      const key = event.key.toLowerCase();

      if (isPrimaryMod(event) && !event.shiftKey) {
        if (key === 'k') {
          event.preventDefault();
          event.stopPropagation();
          setCommandPaletteOpen((open) => !open);
          return;
        }
        if (key === ',') {
          event.preventDefault();
          event.stopPropagation();
          setCommandPaletteOpen(false);
          globalShortcutHandlersRef.current.toggleSettings();
          return;
        }
      }

      if (event.key === 'Escape') {
        if (
          shouldCloseSettingsOnEscape({
            settingsOpen: useOrionStore.getState().settingsOpen,
            commandPaletteOpen,
            defaultPrevented: event.defaultPrevented,
            isComposing: isImeComposingEvent(event),
            nestedOverlayOpen: hasOpenModalOrPopover(),
          })
        ) {
          event.preventDefault();
          globalShortcutHandlersRef.current.closeSettings();
        }
        return;
      }

      if (commandPaletteOpen) return;
      const agentShortcut = agentShortcutFor(event);
      if (agentShortcut) {
        if (hasOpenModalOrPopover()) return;
        event.preventDefault();
        globalShortcutHandlersRef.current.runAgentShortcut(agentShortcut);
        return;
      }

      if (!isPrimaryMod(event) || event.shiftKey) return;
      if (hasOpenModalOrPopover() || isEditableTarget(event.target)) return;

      if (key === 'b') {
        event.preventDefault();
        globalShortcutHandlersRef.current.toggleSidebar();
      } else if (key === '1') {
        event.preventDefault();
        globalShortcutHandlersRef.current.switchToAgents();
      } else if (key === '2') {
        event.preventDefault();
        globalShortcutHandlersRef.current.switchToCode();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [commandPaletteOpen]);

  return (
    <div
      className={`app-container ${draggingFiles && rootFileDropLabel ? 'dragging-files' : ''}${sidebarCollapsed ? ' sidebar-collapsed' : ''}`}
      onDragEnter={handleRootDragEnter}
      onDragOver={handleRootDragOver}
      onDragLeave={handleRootDragLeave}
      onDrop={handleRootDrop}
    >
      <Toaster position="top-center" richColors closeButton />
      <ThemeLayer />
      <CommunityInstallDialogHost />
      {commandPaletteOpen && (
        <React.Suspense fallback={null}>
          <CommandPalette
            open={commandPaletteOpen}
            onClose={() => setCommandPaletteOpen(false)}
            projects={sortedProjects}
            activeTab={activeTab}
            settingsOpen={settingsOpen}
            botsTabOpen={botsTabOpen}
            sidebarCollapsed={sidebarCollapsed}
            splitActive={paneThreadIds.length > 1}
            canToggleSplit={threads.length > 1}
            waitingCount={attentionThreadIds.size}
            agentRunning={isSending}
            onNextWaiting={openNextWaitingThread}
            onStopAgent={() => void stopActiveAgent()}
            onSelectThread={openThreadFromAnywhere}
            onSelectProject={(projectId) => {
              setSettingsOpen(false);
              if (useOrionStore.getState().activeTab !== 'agents') setActiveTab('agents');
              if (useOrionStore.getState().sidebarTab === 'bots') {
                useOrionStore.getState().setSidebarTab('threads');
              }
              stableAgentsSidebarActions.handleCreateThread(projectId);
            }}
            onNewThread={handleNewThreadGlobal}
            onOpenProjectPicker={() => {
              setSettingsOpen(false);
              openProjectPicker();
            }}
            onToggleSettings={() => setSettingsOpen(!useOrionStore.getState().settingsOpen)}
            onToggleSidebar={handleToggleSidebar}
            onToggleAgentsCode={() => {
              setSettingsOpen(false);
              void handleSetActiveTab(activeTab === 'code' ? 'agents' : 'code');
            }}
            onToggleBotsThreads={handleToggleBotsThreads}
            onToggleSplitView={handleToggleSplitView}
          />
        </React.Suspense>
      )}
      {projectPickerMounted && (
        <React.Suspense fallback={null}>
          <ProjectPickerModal
            open={projectPickerActive}
            initialView={projectPickerView}
            projects={sortedProjects}
            selectedProjectId={activeThreadProject?.id ?? null}
            onSelect={projectPickerView === 'projects' ? handleChangeSelectedThreadProject : undefined}
            onAddProjectPath={(path) => void handleAddProject({ path })}
            onAddProjectWithDialog={() => void handleAddProject()}
            onRemoveProject={(project) => {
              void confirmDialog({
                title: `Remove "${project.name}"?`,
                description: 'This removes the project and its threads from Durango Code. Files on disk are not affected.',
                confirmLabel: 'Remove',
                tone: 'danger',
              }).then((confirmed) => {
                if (confirmed) void removeProjectWithRuntimes(project.id);
              });
            }}
            onClose={closeProjectPicker}
          />
        </React.Suspense>
      )}
      <ImageLightbox />
      <LinkPreviewHost />
      <ConfirmDialogHost />
      {draggingFiles && rootFileDropLabel && (
        <div className="file-drop-overlay" data-drop-target={rootFileDropTarget}>
          <div className="file-drop-target">
            <Paperclip size={28} />
            <span>{rootFileDropLabel}</span>
          </div>
        </div>
      )}

      <div className="app-shellbar">
        <div className="shell-sidebar-chrome">
          <div className="shell-brand">
            <img src={orionIconUrl} alt="Durango Code" className="shell-brand-logo" width={28} height={28} draggable={false} />
            <span className="shell-brand-name">Code</span>
          </div>
          {sidebarCollapsed && !settingsOpen && (
            <button
              type="button"
              className="ml-1 inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
              onClick={handleToggleSidebar}
              title={`Show sidebar (${formatShortcut('B')})`}
              aria-label="Show sidebar"
            >
              <PanelLeft size={15} />
            </button>
          )}
          <ThemeSlot name="titlebar-left" />
        </div>

        <div className="shell-main-chrome">
          <div className="shell-title-group">
            {activeTab === 'agents' && !v3AwayFromThread && activeThreadProject && (
              <>
                <div className="shell-project-control shell-breadcrumb-project" ref={projectPickerRef}>
                  <button
                    type="button"
                    className="shell-project-trigger"
                    onClick={() => {
                      if (repositoryOperationBusy || activeWorkspaceUnavailable) return;
                      if (selectedThread && !canChangeSelectedThreadProject) return;
                      openProjectPicker();
                    }}
                    disabled={
                      repositoryOperationBusy ||
                      activeWorkspaceUnavailable ||
                      (!!selectedThread && !canChangeSelectedThreadProject)
                    }
                    title={`${breadcrumbProjectName}\n${
                      repositoryOperationBusy
                        ? 'Repository operation in progress'
                        : activeWorkspaceUnavailable
                          ? 'Wait for the thread’s Durango workspace to become available'
                          : selectedThread && !canChangeSelectedThreadProject
                            ? selectedThread.durangoWorkspace
                              ? 'Project is locked to the thread’s Durango workspace'
                              : 'Project is locked after an agent runs'
                            : activeIsNoProject
                              ? 'Not tied to a project'
                              : activeThreadProject.path
                    }`}
                    aria-haspopup="dialog"
                  >
                    {activeIsNoProject ? (
                      <MessageSquare size={14} />
                    ) : (
                      <ProjectBadge project={activeThreadProject} size={16} />
                    )}
                    <span className="truncate">{breadcrumbProjectName}</span>
                    {(!selectedThread || canChangeSelectedThreadProject) && (
                      <ChevronDown size={13} className={`project-pill-chevron ${projectPickerOpen ? 'open' : ''}`} />
                    )}
                  </button>
                </div>
                {/* T3-style breadcrumb: project / thread. */}
                {selectedThread && <span className="shell-breadcrumb-separator">/</span>}
              </>
            )}
            {activeTab === 'agents' && !v3AwayFromThread && selectedThread ? (
              <div className="thread-title-menu shell-thread-title-menu" ref={threadMenuRef}>
                {threadRenameKey === `shell:${selectedThread.id}` ? (
                  <InlineRenameInput
                    className="shell-title-rename-input"
                    initialValue={selectedThread.title}
                    onSubmit={(title) => {
                      updateThread(selectedThread.id, { title });
                      setThreadRenameKey(null);
                    }}
                    onCancel={() => setThreadRenameKey(null)}
                  />
                ) : (
                  <span className="shell-title truncate" title={shellTitle}>{shellTitle}</span>
                )}
                {selectedThread.importedFrom?.providerId === 'antigravity' &&
                  getLocalAntigravitySessionId(selectedThread) &&
                  selectedThread.status !== 'running' && (
                    <button
                      type="button"
                      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                      onClick={() => void handleSyncAntigravityThreadTurns(selectedThread)}
                      disabled={syncingAntigravityThreadId === selectedThread.id}
                      title="Pull newly added turns from local Antigravity storage"
                    >
                      <RefreshCw
                        size={11}
                        className={syncingAntigravityThreadId === selectedThread.id ? 'animate-spin' : ''}
                      />
                      <span>
                        {syncingAntigravityThreadId === selectedThread.id ? 'Syncing…' : 'Sync latest turns'}
                      </span>
                    </button>
                  )}
                <button
                  type="button"
                  className="thread-title-menu-trigger"
                  onClick={() => setThreadMenuOpen((open) => !open)}
                  aria-label="Thread options"
                  aria-haspopup="menu"
                  aria-expanded={threadMenuOpen}
                  title="Thread options"
                >
                  <Ellipsis size={14} />
                </button>
                {threadMenuOpen && (
                  <div className="thread-menu" role="menu">
                    <button
                      type="button"
                      className="project-menu-item"
                      role="menuitem"
                      onClick={() => {
                        setThreadMenuOpen(false);
                        if (!selectedThread) return;
                        setThreadRenameKey(`shell:${selectedThread.id}`);
                      }}
                    >
                      <SquarePen size={13} /> Rename
                    </button>
                    {localCodexSessionId(selectedThread) && (
                      <button
                        type="button"
                        className="project-menu-item"
                        role="menuitem"
                        title="Open the local Codex session in the ChatGPT desktop app to use its browser"
                        onClick={() => {
                          setThreadMenuOpen(false);
                          const id = localCodexSessionId(selectedThread);
                          if (!id) return;
                          void window.orion.openCodexThread(id).then((result) => {
                            if (!result.ok) toast.error(result.error || 'Could not open this Codex thread.');
                          }).catch(() => toast.error('Could not open this Codex thread.'));
                        }}
                      >
                        <SquareArrowOutUpRight size={13} /> Open in ChatGPT Desktop
                      </button>
                    )}
                    {getLocalAntigravitySessionId(selectedThread) && selectedThread.status !== 'running' && (
                      <button
                        type="button"
                        className="project-menu-item"
                        role="menuitem"
                        disabled={syncingAntigravityThreadId === selectedThread.id}
                        onClick={() => {
                          setThreadMenuOpen(false);
                          void handleSyncAntigravityThreadTurns(selectedThread);
                        }}
                      >
                        <RefreshCw
                          size={13}
                          className={syncingAntigravityThreadId === selectedThread.id ? 'animate-spin' : ''}
                        />{' '}
                        Sync latest turns
                      </button>
                    )}
                    <button
                      type="button"
                      className="project-menu-item"
                      role="menuitem"
                      onClick={() => {
                        setThreadMenuOpen(false);
                        if (selectedThread) void branchThreadWithFeedback(selectedThread.id);
                      }}
                    >
                      <GitBranch size={13} /> Branch
                    </button>
                    <button
                      type="button"
                      className="project-menu-item"
                      role="menuitem"
                      onClick={() => {
                        setThreadMenuOpen(false);
                        if (selectedThread) void handleCopyThreadReference(selectedThread.id);
                      }}
                    >
                      <AtSign size={13} /> Copy thread ID
                    </button>
                    <button
                      type="button"
                      className="project-menu-item"
                      role="menuitem"
                      onClick={() => {
                        setThreadMenuOpen(false);
                        if (selectedThread) void handleCopyThreadMarkdown(selectedThread);
                      }}
                    >
                      <Copy size={13} /> Copy as Markdown
                    </button>
                    <button
                      type="button"
                      className="project-menu-item"
                      role="menuitem"
                      onClick={() => {
                        setThreadMenuOpen(false);
                        if (selectedThread) void handleExportThreadMarkdown(selectedThread);
                      }}
                    >
                      <Download size={13} /> Export transcript
                    </button>
                    <button
                      type="button"
                      className="project-menu-item danger"
                      role="menuitem"
                      onClick={() => {
                        setThreadMenuOpen(false);
                        const threadId = selectedThread.id;
                        void confirmDeleteThreadDialog(threadId).then(
                          ({ confirmed, deleteAntigravitySession, cleanSessionIds }) => {
                            if (confirmed) {
                              void deleteThreadWithRuntime(threadId, {
                                deleteAntigravitySession,
                                cleanSessionIds,
                              });
                            }
                          }
                        );
                      }}
                    >
                      <Trash2 size={13} /> Delete
                    </button>
                  </div>
                )}
              </div>
            ) : v3BotOnScreen ? (
              // Sidebar v3 showing a bot: its pane fills this spot with its own header.
              <div ref={setBotsShellSlot} className="shell-bot-slot bots-font" />
            ) : (
              <span className="shell-title truncate" title={shellTitle}>{shellTitle}</span>
            )}
            {activeTab === 'agents' && !v3AwayFromThread && selectedThread?.goal && (
              <div className="goal-chip-wrap" ref={goalMenuRef}>
                <button
                  type="button"
                  className={`goal-chip status-${selectedThread.goal.status}`}
                  onClick={() => setGoalMenuOpen((open) => !open)}
                  aria-haspopup="menu"
                  aria-expanded={goalMenuOpen}
                  title={goalSummaryLine(selectedThread.goal)}
                >
                  <Target size={12} />
                  <span className="goal-chip-status">
                    {goalStatusLabels[selectedThread.goal.status] ?? selectedThread.goal.status}
                  </span>
                  <span className="goal-chip-objective truncate">{selectedThread.goal.objective}</span>
                  {goalUsageSummary(selectedThread.goal) && (
                    <span className="goal-chip-usage">{goalUsageSummary(selectedThread.goal)}</span>
                  )}
                </button>
                {goalMenuOpen && (
                  <div className="thread-menu goal-menu" role="menu">
                    {selectedThread.goal.status === 'active' ? (
                      <button
                        type="button"
                        className="project-menu-item"
                        role="menuitem"
                        onClick={() => {
                          setGoalMenuOpen(false);
                          void handleGoalCommand('/goal pause', 'pause');
                        }}
                      >
                        <Pause size={13} /> Pause goal
                      </button>
                    ) : selectedThread.goal.status !== 'complete' ? (
                      <button
                        type="button"
                        className="project-menu-item"
                        role="menuitem"
                        onClick={() => {
                          setGoalMenuOpen(false);
                          void handleGoalCommand('/goal resume', 'resume');
                        }}
                      >
                        <Play size={13} /> Resume goal
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="project-menu-item danger"
                      role="menuitem"
                      onClick={() => {
                        setGoalMenuOpen(false);
                        void handleGoalCommand('/goal clear', 'clear');
                      }}
                    >
                      <X size={13} /> Clear goal
                    </button>
                  </div>
                )}
              </div>
            )}
            {shellSubtitle && (
              <>
                <span className="shell-title-divider" />
                <span className="shell-subtitle truncate">{shellSubtitle}</span>
              </>
            )}

            {activeTab === 'agents' && !v3AwayFromThread && selectedThread && (
              <span className={`status-dot shell-status-dot ${selectedThread.status}`} />
            )}
            <ThemeSlot name="titlebar-center" />
          </div>

          <div className="shell-right-group">
            <ThemeSlot name="titlebar-right" />
            {openWithApps.length > 0 && activeWorkingDir && (
              <div className="shell-openwith-control" ref={openWithRef}>
                <button
                  type="button"
                  className="shell-openwith-trigger"
                  onClick={() => setOpenWithOpen((open) => !open)}
                  title={`Open ${activeWorkingDir.split(/[\\/]/).pop() || activeWorkingDir} in another app`}
                  aria-label="Open with"
                  aria-haspopup="menu"
                  aria-expanded={openWithOpen}
                >
                  <SquareArrowOutUpRight size={14} />
                  <ChevronDown size={13} className={`project-pill-chevron ${openWithOpen ? 'open' : ''}`} />
                </button>
                {openWithOpen && (
                  <div className="shell-openwith-menu" role="menu">
                    {openWithApps.map((appOption) => (
                      <button
                        key={appOption.id}
                        type="button"
                        className="openwith-item"
                        role="menuitem"
                        onClick={() => {
                          setOpenWithOpen(false);
                          void window.orion
                            ?.openProjectWith?.({
                              appId: appOption.id,
                              projectPath: activeWorkingDir,
                            })
                            .then((result) => {
                              if (result && !result.ok && result.error) {
                                toast.error(result.error);
                              }
                            });
                        }}
                      >
                        {appOption.icon ? (
                          <img
                            src={appOption.icon}
                            alt=""
                            className="openwith-item-icon"
                            width={18}
                            height={18}
                            draggable={false}
                          />
                        ) : (
                          <AppWindow size={16} className="openwith-item-icon" />
                        )}
                        <span className="truncate">{appOption.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="shell-mode-tabs" role="tablist" aria-label="Mode">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'agents'}
                className={`shell-mode-tab ${activeTab === 'agents' ? 'active' : ''}`}
                onClick={() => void handleSetActiveTab('agents')}
                title={`Agents (${formatShortcut('1')})`}
              >
                <MessageSquare size={15} /> Agents
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'code'}
                className={`shell-mode-tab ${activeTab === 'code' ? 'active' : ''}`}
                onClick={() => void handleSetActiveTab('code')}
                title={`Code (${formatShortcut('2')})`}
              >
                <Code2 size={15} /> Code
              </button>
            </div>
          </div>
        </div>
      </div>

      <StorageRecoveryBanner />

      {!settingsOpen && !storageStartupBlocked && (availableProviderUpdates.length > 0 || providerUpdatesRunning) && (
        <div className="provider-update-banner" role="status">
          <button
            type="button"
            className="provider-update-copy"
            title={providerUpdatesRunning ? 'Open provider update progress' : providerUpdateTooltip}
            onClick={openProviderSettings}
          >
            <RefreshCw size={14} className={providerUpdatesRunning ? 'spinning' : ''} />
            <span>
              {providerUpdatesRunning
                ? (providerUpdateProgress?.message ?? 'Updating provider CLIs…')
                : providerUpdateSummary}
            </span>
          </button>
          <button
            type="button"
            className="provider-update-button"
            onClick={providerUpdatesRunning ? openProviderSettings : handleUpdateProviders}
            aria-busy={providerUpdatesRunning}
          >
            {providerUpdatesRunning ? 'View progress' : 'Update providers'}
          </button>
        </div>
      )}

      {showOnboardingModal && (
        <React.Suspense fallback={null}>
          <OnboardingModal
            providers={detectedProvidersState?.providers ?? null}
            checking={detectingProviders}
            authenticatingProviderId={authenticatingProviderId}
            verifyingProviderId={verifyingProviderId}
            providerVersions={providerUpdateState?.providers}
            updatingProviderId={updatingProviderId}
            updatesRunning={providerUpdatesRunning}
            updateProgress={providerUpdateProgress}
            onCancelUpdate={() => void handleCancelProviderUpdate()}
            onUpdateProvider={(providerId) => void handleUpdateProvider(providerId)}
            onAuthenticateProvider={(providerId) => void handleAuthenticateProvider(providerId)}
            onRecheck={handleRecheckOnboardingProviders}
            onOpenProviderSettings={handleOnboardingOpenProviderSettings}
            onContinue={() => handleCompleteOnboarding(false)}
            onDismiss={() => handleCompleteOnboarding(true)}
            accountAuthenticated={accountState.authenticated}
            accountBusy={accountBusy}
            fxInstalled={fxInstalled}
            installError={fxInstall.error}
            durangoCreditsDismissed={durangoCreditsOnRampDismissed}
            recommendedValueModels={recommendedDurangoValueModels}
            webOrigin={cloudState?.webUrl}
            onSignInToDurango={() => void handleStartAccountAuth()}
            onOpenDurangoCredits={handleOpenDurangoCredits}
            onSelectStarterModel={(model) => void handleSelectDurangoStarterModel(model)}
            onDismissDurangoCredits={handleDismissDurangoCreditsOnRamp}
          />
        </React.Suspense>
      )}

      {showOnboardingSettingsHint && !showOnboardingModal && !settingsOpen && (
        <React.Suspense fallback={null}>
          <OnboardingSettingsHint
            onOpenProviderSettings={handleOnboardingOpenProviderSettings}
            onDismiss={() => setShowOnboardingSettingsHint(false)}
          />
        </React.Suspense>
      )}

      {showTextGenerationModelPrompt && (
        <React.Suspense fallback={null}>
          <TextGenerationModelPrompt
            providers={utilityProviders}
            models={utilityCandidateModels}
            onSelect={(model) => setTextGenerationSettings({ modelId: model.id })}
            onDismiss={() => setTextGenerationPromptDismissed(true)}
          />
        </React.Suspense>
      )}

      {providerUpdatePrompt && (
        <React.Suspense fallback={null}>
          <ProviderUpdatePrompt
            prompt={providerUpdatePrompt}
            providerLabel={providerLabel(providerUpdatePrompt.providerId)}
            progressMessage={providerUpdateProgress?.message}
            onUpdate={() => void confirmProviderUpdatePrompt()}
            onCancel={cancelProviderUpdatePrompt}
          />
        </React.Suspense>
      )}

      {providerSignIn && (
        <React.Suspense fallback={null}>
          <ProviderSignInPrompt
            key={providerSignIn.attemptId}
            signIn={providerSignIn}
            providerLabel={providerLabel(providerSignIn.providerId)}
            onCancel={cancelProviderSignIn}
            onUpdate={providerSignIn.providerId === 'codex' && !providerUpdatesRunning &&
              providerUpdateState?.providers.some((item) => item.id === 'codex' && item.installed &&
                (item.updateAvailable || item.updateRequired || !item.currentVersion))
              ? () => {
                  cancelProviderSignIn();
                  void handleUpdateProvider('codex');
                }
              : undefined}
            onRetry={() => {
              cancelProviderSignIn();
              void handleAuthenticateProvider(providerSignIn.providerId);
            }}
          />
        </React.Suspense>
      )}

      {providerAuthCodePrompt && (
        <React.Suspense fallback={null}>
          <ProviderAuthCodePrompt
            key={providerAuthCodePrompt.attemptId || providerAuthCodePrompt.url}
            providerId={providerAuthCodePrompt.providerId}
            providerLabel={
              agentProviders.find((provider) => provider.id === providerAuthCodePrompt.providerId)?.label ??
              providerAuthCodePrompt.providerId
            }
            attemptId={providerAuthCodePrompt.attemptId}
            url={providerAuthCodePrompt.url}
            headless={providerAuthCodePrompt.headless}
            noDisplay={providerAuthCodePrompt.noDisplay}
            ssh={providerAuthCodePrompt.ssh}
            onDone={(signedIn) => {
              setProviderAuthCodePrompt(null);
              if (signedIn) toast.success('Signed in');
            }}
          />
        </React.Suspense>
      )}

      {whatsNew?.unseen && !showOnboardingModal && !showWorkspaceSyncConsentPrompt && (
        <WhatsNewNotice version={whatsNew.version} notes={whatsNew.notes} onDismiss={dismissWhatsNew} />
      )}

      {restartToUpdateConfirmOpen && appUpdateState?.status === 'downloaded' && (
        <RestartToUpdateDialog
          version={appUpdateState.availableVersion}
          runningThreadCount={runningThreadCount}
          onCancel={cancelRestartToUpdate}
          onConfirm={() => void confirmRestartToUpdate()}
        />
      )}

      {showWorkspaceSyncConsentPrompt && !showOnboardingModal && (
        <React.Suspense fallback={null}>
          <WorkspaceSyncConsentDialog
            onDecline={declineWorkspaceSyncConsent}
            onAccept={acceptWorkspaceSyncConsent}
          />
        </React.Suspense>
      )}

      {settingsOpen && settingsPageModel && (
        <PaneErrorBoundary name="Settings" resetKey={settingsTab}>
          <React.Suspense fallback={<div className="settings-page flex-1 bg-[var(--bg-base)]" />}>
            <SettingsPage {...settingsPageModel} />
          </React.Suspense>
        </PaneErrorBoundary>
      )}

      {!settingsOpen && (
        <div className="main-content">
          {/* ========== AGENTS TAB ========== */}
          {/* The sidebar's Bots tab: bots, the projects window, and a bot's conversation. */}
          {activeTab === 'agents' && botsTabOpen && (
            <PaneErrorBoundary name="Bots">
              <React.Suspense
                fallback={
                  <BotsTabLoading
                    sidebarFooterProps={sidebarFooterProps}
                    attentionThreadCount={sidebarThreadStatusCounts.attentionCount}
                    runningThreadCount={sidebarThreadStatusCounts.runningCount}
                  />
                }
              >
                <BotsWorkspace
                  sidebarFooterProps={sidebarFooterProps}
                  threadPanel={agentsThreadPanel}
                  onNewThread={stableAgentsSidebarActions.handleCreateThread}
                  threadActions={sidebarV2Actions}
                  attentionThreadIds={attentionThreadIds}
                  paneThreadIds={paneThreadIds}
                  userActionHandlers={botUserActionHandlers}
                  attentionThreadCount={sidebarThreadStatusCounts.attentionCount}
                  runningThreadCount={sidebarThreadStatusCounts.runningCount}
                />
              </React.Suspense>
            </PaneErrorBoundary>
          )}
          {/* The Threads tab: the flat thread list and the thread view. */}
          {activeTab === 'agents' && !botsTabOpen && (
            <>
              <SidebarV2
                actions={sidebarV2Actions}
                projects={projects}
                noProject={noProject}
                selectedThreadId={selectedThreadId}
                paneThreadIds={paneThreadIds}
                threadsByView={sidebarV2Lists}
                views={sidebarV2Views}
                setViewVisible={setSidebarV2ViewVisible}
                placeThreads={placeSidebarThreads}
                attentionThreadIds={attentionThreadIds}
                selectProject={stableAgentsSidebarActions.handleCreateThread}
                handleNewAgent={stableAgentsSidebarActions.handleNewAgent}
                handleAddProject={handleSidebarV2AddProject}
                threadSearchOpen={threadSearchOpen}
                setThreadSearchOpen={setThreadSearchOpen}
                threadSearchRef={threadSearchRef}
                extraSections={sidebarV2ExtraSections}
                sidebarFooterProps={sidebarFooterProps}
              />

              {/* Main Panel: Thread view (also the Bots tab's when a thread is open there) */}
              {agentsThreadPanel}
            </>
          )}

          {/* Built-in browser stays mounted across Threads <-> Bots switches while on the Agents tab. */}
          {activeTab === 'agents' && browserVisible && (
            <React.Suspense fallback={null}>
              <BrowserPanel
                tabs={browserPanelTabs}
                selectedTabId={browserActiveTabId}
                onSelectTab={setBrowserSelectedTabId}
                focusedThreadId={selectedThreadId}
                focusedProjectPath={activeWorkingDir}
                ownerLabel={browserOwnerLabel}
                expanded={browserExpanded}
                onExpand={expandBrowser}
                onCollapse={collapseBrowser}
                minimized={browserMinimized}
                onMinimizedChange={setBrowserMinimized}
                onClose={closeBrowser}
              />
            </React.Suspense>
          )}
          {!(activeTab === 'agents' && browserVisible) && (
            <React.Suspense fallback={null}>
              <BrowserHandoffOverlay />
            </React.Suspense>
          )}

          {/* ========== CODE TAB ========== */}
          {activeTab === 'code' && (
            <PaneErrorBoundary name="Code">
              <React.Suspense
                fallback={
                  <>
                    <div className="sidebar code-sidebar" />
                    <div className="panel" />
                  </>
                }
              >
                <CodeWorkspace
                  runningAgentCount={runningAgentCount}
                  turnRefreshTick={treeTurnRefreshTick}
                  sidebarFooterProps={sidebarFooterProps}
                />
              </React.Suspense>
            </PaneErrorBoundary>
          )}
        </div>
      )}
    </div>
  );
};

export default App;
