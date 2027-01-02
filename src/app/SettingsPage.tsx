import { resolveInstructionConflict } from './instructionSync';
import { DictationSettings } from './VoiceDictation';
import React from 'react';
import '../styles/settings-extras.css';
import '../styles/settings.css';
import { keepThemeStylesLastInHead } from './themes/ThemeLayer';
import { setSteerByDefault, useSteerByDefault } from './followUpBehavior';

// Vite appends SettingsPage's lazy stylesheet to the end of <head>, after
// #durango-theme-style. Re-anchor theme styles last so custom themes keep
// winning equal-specificity rules inside Settings.
keepThemeStylesLastInHead();
import {
  ChartColumn,
  Check,
  ChevronDown,
  Cloud,
  Columns2,
  Copy,
  FileText,
  FlaskConical,
  FolderGit2,
  LogIn,
  LogOut,
  MousePointerClick,
  Network,
  Palette,
  PawPrint,
  Play,
  Plug,
  RefreshCw,
  Rocket,
  Search,
  Server,
  Smartphone,
  Settings,
  Sparkles,
  Square,
  SquareArrowOutUpRight,
  UserRound,
  X,
} from 'lucide-react';
import {
  defaultDurangoSettings,
  defaultAppearanceSettings,
  UI_SCALE_OPTIONS,
  useOrionStore,
  defaultSplitViewSettings,
  MAX_THREAD_PANES,
  type BrowserUseMode,
  type DeploymentSettings,
  type InstructionsSettings,
  type NotificationSettings,
  type ProviderId,
  type ProviderRuntimeOptions,
  type ProviderSettings,
  type RemoteControlSettings as RemoteControlSettingsValue,
  type SavedView,
  type SplitViewSettings,
  type TextGenerationSettings,
  type WorkspaceSyncSettings,
} from '../store';
import {
  agentProviders,
  providerOptionDefs,
  type AgentModel,
  type AgentProvider,
  type AgentProviderId,
} from '../agentCatalog';
import { ModelPickerPopover } from './ModelPickerPopover';
import { SelectMenu } from './SelectMenu';
import { codexBrowserUseMode } from '../shared/browser-mode.js';
import type { AntigravityPanelInfo } from './AntigravityProviderPanel';
import { createFocusCooldown } from './focusCooldown';
import { filterUtilityOneShotModels, filterUtilityOneShotProviders } from './utilityModels';

const InstructionsSetting = React.lazy(() =>
  import('./InstructionsSetting').then((m) => ({ default: m.InstructionsSetting }))
);
const BuiltinBrowserSettings = React.lazy(() =>
  import('./BrowserSettings').then((m) => ({ default: m.BuiltinBrowserSettings }))
);
const AntigravityProviderPanel = React.lazy(() =>
  import('./AntigravityProviderPanel').then((m) => ({ default: m.AntigravityProviderPanel }))
);
const FxConnectionsPanel = React.lazy(() =>
  import('./FxConnectionsPanel').then((m) => ({ default: m.FxConnectionsPanel }))
);
const DurangoDispatchSettings = React.lazy(() =>
  import('./DurangoDispatchSettings').then((m) => ({ default: m.DurangoDispatchSettings }))
);
const DurangoDeployWatcherSetting = React.lazy(() =>
  import('./DurangoDeployWatcherSetting').then((m) => ({ default: m.DurangoDeployWatcherSetting }))
);
const DurangoBotsSetting = React.lazy(() =>
  import('./DurangoBotsSetting').then((m) => ({ default: m.DurangoBotsSetting }))
);
const DurangoChatInferenceSetting = React.lazy(() =>
  import('./DurangoChatInferenceSetting').then((m) => ({ default: m.DurangoChatInferenceSetting }))
);
const SkillsSettings = React.lazy(() => import('./SkillsSettings'));
const McpsSettings = React.lazy(() => import('./McpsSettings'));
const DeploymentsSettings = React.lazy(() => import('./DeploymentsSettings'));
const DevServersSettings = React.lazy(() => import('./DevServersSettings'));
const DevicesSettings = React.lazy(() => import('./DevicesSettings'));
const WorkspacesSettings = React.lazy(() => import('./WorkspacesSettings'));
const RemoteControlSettings = React.lazy(() => import('./RemoteControlSettings'));
const UsageSettings = React.lazy(() => import('./UsageSettings'));
const CompanionSettingsPanel = React.lazy(() =>
  import('./CompanionSettings').then((m) => ({ default: m.CompanionSettingsPanel }))
);
const SnapShotSettingsPanel = React.lazy(() =>
  import('./SnapShotSettings').then((m) => ({ default: m.SnapShotSettingsPanel }))
);
const DesktopControlSettingsPanel = React.lazy(() =>
  import('./DesktopControlSettings').then((m) => ({ default: m.DesktopControlSettingsPanel }))
);
const CustomizationsSettings = React.lazy(() =>
  import('./themes/CustomizationsSettings').then((m) => ({ default: m.CustomizationsSettings }))
);
import type {
  AppUpdateState,
  OrionAccountState,
  ProviderUpdateItem,
  ProviderUpdateProgress,
  ProviderUpdateState,
  SettingsTab,
  WhatsNewState,
  WorkspaceSyncStatus,
} from './appTypes';
import { ReleaseNotesList } from './AppUpdateUi';
import { WorkSummarySetting } from './WorkSummarySetting';
import { WORKSPACE_SYNC_CONSENT_VERSION } from './workspaceSyncConsent';
import {
  evaluateStorageThreshold,
  nextAntigravityStorageStatusSeq,
} from '../antigravity-storage-helpers.js';
import type {
  AntigravityConversationsListResult,
  SkillProviderId,
  SkillScope,
} from '../types';

const CODEX_BROWSER_EXTENSION_URL =
  'https://chromewebstore.google.com/detail/chatgpt/hehggadaopoacecdllhhajmbjkdcmajg';
const TELEMETRY_DOCS_URL = 'https://durango.sh/telemetry';

type ProviderInstallGuidance = {
  command?: string;
  docsUrl: string;
  docsLabel?: string;
};

const PROVIDER_INSTALL_GUIDANCE: Partial<Record<AgentProviderId, ProviderInstallGuidance>> = {
  claude: {
    command: 'npm install -g @anthropic-ai/claude-code',
    docsUrl: 'https://docs.anthropic.com/en/docs/claude-code',
    docsLabel: 'Install docs',
  },
  codex: {
    command: 'npm install -g @openai/codex',
    docsUrl: 'https://github.com/openai/codex',
    docsLabel: 'Install docs',
  },
  grok: {
    command: 'curl -fsSL https://x.ai/cli/install.sh | bash',
    docsUrl: 'https://docs.x.ai',
    docsLabel: 'Install docs',
  },
  opencode: {
    command: 'npm install -g opencode-ai',
    docsUrl: 'https://opencode.ai/docs',
    docsLabel: 'Install docs',
  },
  cursor: {
    command: 'curl https://cursor.com/install -fsS | bash',
    docsUrl: 'https://docs.cursor.com/cli',
    docsLabel: 'Install docs',
  },
  kimi: {
    command: 'npm install -g @moonshot-ai/kimi-code',
    docsUrl: 'https://code.kimi.com',
    docsLabel: 'Install docs',
  },
  antigravity: {
    docsUrl: 'https://antigravity.google',
    docsLabel: 'Get Antigravity CLI',
  },
  muse: {
    docsUrl: 'https://meta.ai',
    docsLabel: 'Muse docs',
  },
  fx: {
    docsUrl: 'https://fx.sh',
    docsLabel: 'fx docs',
  },
};

type SettingsNavTabMeta = {
  id: SettingsTab;
  label: string;
  Icon: typeof Palette;
  keywords: string[];
};

type SettingsNavSection = {
  title: string;
  tabs: SettingsNavTabMeta[];
};

const SETTINGS_NAV_SECTIONS: SettingsNavSection[] = [
  {
    title: 'App',
    tabs: [
      {
        id: 'general',
        label: 'General',
        Icon: Settings,
        keywords: [
          'dictation', 'voice', 'microphone', 'speech', 'cohere', 'notifications', 'queue', 'steer', 'follow-up',
          'sound',
          'text generation',
          'titles',
          'commit messages',
          'updates',
          'about',
          'version',
          'release notes',
          'whats new',
          'theme',
        ],
      },
      ...(typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent)
        ? [{
            id: 'companion' as const,
            label: 'Companion',
            Icon: PawPrint,
            keywords: ['pet', 'live', 'meeting', 'audio', 'screen', 'assistant', 'transcript', 'microphone', 'suggestions'],
          }]
        : []),
      {
        id: 'cosmetics',
        label: 'Themes',
        Icon: Palette,
        keywords: ['appearance', 'theme', 'colors', 'backdrop', 'text size', 'ui scale', 'zoom', 'font', 'custom'],
      },
      {
        id: 'split-view',
        label: 'Split View',
        Icon: Columns2,
        keywords: ['panes', 'auto-save', 'saved views', 'multi-agent', 'columns'],
      },
      {
        id: 'usage',
        label: 'Usage',
        Icon: ChartColumn,
        keywords: ['tokens', 'cost', 'limits', 'spend', 'storage', 'antigravity'],
      },
    ],
  },
  {
    title: 'Agents & Models',
    tabs: [
      {
        id: 'providers',
        label: 'Providers',
        Icon: Plug,
        keywords: [
          'claude',
          'codex',
          'grok',
          'opencode',
          'cursor',
          'kimi',
          'antigravity',
          'fx',
          'muse',
          'cli',
          'authenticate',
          'install',
          'updates',
          'models',
        ],
      },
      {
        id: 'instructions',
        label: 'Instructions',
        Icon: FileText,
        keywords: ['instructions', 'system prompt', 'global', 'machine', 'provider', 'model', 'standing instructions'],
      },
      {
        id: 'skills',
        label: 'Skills & MCPs',
        Icon: Sparkles,
        keywords: ['skills', 'mcp', 'servers', 'tools', 'connectors', 'slash commands'],
      },
      {
        id: 'computer-use',
        label: 'Computer Use',
        Icon: MousePointerClick,
        keywords: [
          'permissions',
          'accessibility',
          'screen recording',
          'automation',
          'browser use',
          'chrome',
          'desktop control',
          'computer_repl',
          'snapshot',
        ],
      },
    ],
  },
  {
    title: 'Account & Cloud',
    tabs: [
      {
        id: 'account',
        label: 'Account',
        Icon: UserRound,
        keywords: ['sign in', 'sign out', 'profile', 'email', 'session', 'login', 'privacy', 'screen share', 'mask', 'hide'],
      },
      {
        id: 'cloud-sync',
        label: 'Durango',
        Icon: Cloud,
        keywords: ['sync', 'share', 'memory', 'bots', 'dispatch', 'deploy watcher', 'telemetry', 'cloud'],
      },
      {
        id: 'deployments',
        label: 'Deployments',
        Icon: Rocket,
        keywords: ['deploy', 'publish', 'cloud app', 'release', 'preview'],
      },
      {
        id: 'remote-control',
        label: 'Fleet',
        Icon: Network,
        keywords: ['remote control', 'machines', 'relay', 'pairing', 'phone', 'web', 'jobs', 'compute', 'load balancing'],
      },
    ],
  },
  {
    title: 'Workspace & System',
    tabs: [
      {
        id: 'workspaces',
        label: 'Workspaces',
        Icon: FolderGit2,
        keywords: ['durango workspaces', 'worktree', 'seeds', 'binary cache', 'prune', 'stale', 'cli'],
      },
      {
        id: 'dev-servers',
        label: 'Dev Servers',
        Icon: Server,
        keywords: ['ports', 'servers', 'preview', 'local', 'processes'],
      },
      {
        id: 'devices',
        label: 'Devices',
        Icon: Smartphone,
        keywords: ['ios', 'android', 'simulator', 'emulator', 'mobile', 'xcode'],
      },
      {
        id: 'experimental',
        label: 'Experimental',
        Icon: FlaskConical,
        keywords: ['labs', 'beta', 'flags'],
      },
    ],
  },
];

export const filterSettingsNavSections = (query: string) => {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return SETTINGS_NAV_SECTIONS;
  return SETTINGS_NAV_SECTIONS.map((section) => ({
    ...section,
    tabs: section.tabs.filter((tab) => {
      const haystack = `${section.title} ${tab.label} ${tab.keywords.join(' ')}`.toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    }),
  })).filter((section) => section.tabs.length > 0);
};

// Settings remains controlled by App because its asynchronous account and
// update operations are shared with the shell. Keeping that integration in a
// single view model avoids creating a second set of store subscriptions here.
// The session's expiry is in the future; formatCheckedTime only does "… ago"
// and turned every expiry into "until just now".
const formatSessionExpiry = (iso: string | null | undefined) => {
  const time = iso ? new Date(iso) : null;
  if (!time || Number.isNaN(time.getTime())) return '';
  return ` until ${time.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;
};

export type SettingsPageProps = {
  notificationSettings: NotificationSettings;
  setNotificationSettings: (updates: Partial<NotificationSettings>) => void;
  setTextGenerationSettings: (updates: Partial<TextGenerationSettings>) => void;
  splitViewSettings: SplitViewSettings;
  setSplitViewSettings: (updates: Partial<SplitViewSettings>) => void;
  savedViews: SavedView[];
  deleteSavedView: (id: string) => void;
  providerSettings: ProviderSettings;
  setProviderEnabled: (id: ProviderId, enabled: boolean) => void;
  setProviderOptions: (id: ProviderId, options: Partial<ProviderRuntimeOptions>) => void;
  setGeneralInstructions: (text: string) => void;
  setProviderInstructions: (providerId: ProviderId, text: string) => void;
  setModelInstructions: (modelId: string, text: string) => void;
  workspaceSyncSettings: WorkspaceSyncSettings;
  setWorkspaceSyncSettings: (updates: Partial<WorkspaceSyncSettings>) => void;
  remoteControlSettings: RemoteControlSettingsValue;
  setRemoteControlSettings: (updates: Partial<RemoteControlSettingsValue>) => void;
  deploymentSettings: DeploymentSettings;
  setDeploymentSettings: (updates: Partial<DeploymentSettings>) => void;
  resolvedDeploymentModel: AgentModel | null;
  resolvedDeploymentModelId: string | null;
  deploymentReasoningOptions: Array<{ value: string; label: string }>;
  resolvedDeploymentReasoningEffort: string | null;
  cloudApp: OrionCloudApp | null;
  handleOpenCloudApp: () => void;
  workspaceSyncStatus: WorkspaceSyncStatus | null;
  handleWorkspaceSyncNow: () => void;
  setUtilityModelPickerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  utilityModelPickerOpen: boolean;
  setUtilityModelSearch: React.Dispatch<React.SetStateAction<string>>;
  utilityModelSearch: string;
  setUtilityModelTab: React.Dispatch<React.SetStateAction<AgentProviderId>>;
  utilityModelTab: AgentProviderId;
  providerUpdateState: ProviderUpdateState | null;
  providerUpdatesChecking: boolean;
  providerUpdatesRunning: boolean;
  providerUpdateProgress: ProviderUpdateProgress | null;
  appUpdateState: AppUpdateState | null;
  appUpdateBusy: boolean;
  whatsNew: WhatsNewState | null;
  setSettingsOpen: (open: boolean) => void;
  settingsTab: SettingsTab;
  initialSkillsSubtab?: 'skills' | 'mcps';
  setSettingsTab: React.Dispatch<React.SetStateAction<SettingsTab>>;
  /** Opens a skill's folder in the Code tab with its SKILL.md active. */
  handleOpenSkillInEditor: (skill: {
    path: string;
    skillFile?: string | null;
    name: string;
    readOnly?: boolean;
    readOnlyReason?: string;
  }) => void;
  /** Skills: open a thread prefilled with a skill-authoring prompt. */
  onDraftSkillWithAgent?: (input: {
    name?: string;
    description?: string;
    scope: SkillScope;
    projectDir: string | null;
    providers: Record<SkillProviderId, boolean>;
  }) => void;
  /** Themes: a new thread with this prompt in its composer. */
  handleCustomizeWithAgent?: (prompt: string) => void;
  /** Themes: open the thread a theme was made in. */
  handleOpenThreadFromSettings?: (threadId: string) => void;
  hasThread?: (threadId: string) => boolean;
  authenticatingProviderId: string | null;
  accountState: OrionAccountState;
  accountLoading: boolean;
  accountBusy: boolean;
  computerUsePerms: OrionComputerUsePermissions | null;
  computerUseBusyKind: OrionComputerUsePermissionKind | null;
  revealedProviderEmails: Record<string, boolean>;
  setRevealedProviderEmails: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setRevealedAccountIdentity: React.Dispatch<React.SetStateAction<string | null>>;
  expandedProviderOptions: Record<string, boolean>;
  setExpandedProviderOptions: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  utilityModelPickerRef: React.RefObject<HTMLDivElement | null>;
  normalizedProviderSettings: ProviderSettings;
  instructionSyncError: boolean;
  normalizedInstructionsSettings: InstructionsSettings;
  agentModelGroups: Array<{ provider: AgentProvider; models: AgentModel[] }>;
  instructionModelGroups: Array<{ provider: AgentProvider; models: AgentModel[] }>;
  providerStatusById: Map<string, ProviderUpdateItem>;
  accountName: string;
  accountEmail: string | null;
  accountIdentity: string | null;
  accountEmailRevealed: boolean;
  accountInitials: string;
  utilityCandidateModels: AgentModel[];
  utilityProviders: AgentProvider[];
  resolvedUtilityModelId: string | null;
  resolvedUtilityModel: AgentModel | null;
  utilityModelProviderId: AgentProviderId | null;
  utilityReasoningOptions: Array<{ value: string; label: string }>;
  resolvedUtilityReasoningEffort: string | null;
  refreshProviderUpdates: () => Promise<void>;
  handleUpdateProviders: () => Promise<void>;
  handleCancelProviderUpdate: () => Promise<void>;
  handleDismissProviderUpdateProgress: () => void;
  handleAppUpdateClick: () => Promise<void>;
  handleRequestComputerUsePermission: (kind: OrionComputerUsePermissionKind) => Promise<void>;
  handleOpenChromeDebugSetup: () => Promise<void>;
  handleStartAccountAuth: () => Promise<void>;
  handleSignOutAccount: () => Promise<void>;
  handleOpenDurangoCredits: () => void;
  handleUpdateProvider: (providerId: string) => Promise<void>;
  updatingProviderId: string | null;
  handleAuthenticateProvider: (providerId: string, methodId?: string, opts?: { headless?: boolean }) => Promise<void>;
  formatCheckedTime: (iso: string) => string;
  formatBytes: (bytes: number | null | undefined) => string;
};

const THEMES_SEEN_KEY = 'durango.settings.themesSeen';

const SettingsPage = React.memo(function SettingsPage(props: SettingsPageProps) {
  const steerByDefault = useSteerByDefault();
  const {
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
    settingsTab,
    setSettingsTab,
    handleOpenSkillInEditor,
    onDraftSkillWithAgent,
    handleCustomizeWithAgent,
    handleOpenThreadFromSettings,
    hasThread,
    authenticatingProviderId,
    accountState,
    accountLoading,
    accountBusy,
    computerUsePerms,
    computerUseBusyKind,
    revealedProviderEmails,
    setRevealedProviderEmails,
    setRevealedAccountIdentity,
    expandedProviderOptions,
    setExpandedProviderOptions,
    utilityModelPickerRef,
    normalizedProviderSettings,
    instructionSyncError,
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
    handleOpenChromeDebugSetup,
    handleStartAccountAuth,
    handleSignOutAccount,
    handleOpenDurangoCredits,
    handleUpdateProvider,
    updatingProviderId,
    handleAuthenticateProvider,
    formatCheckedTime,
    formatBytes,
  } = props;
  const antigravityModels = React.useMemo(
    () => agentModelGroups.find((group) => group.provider.id === 'antigravity')?.models ?? [],
    [agentModelGroups]
  );
  const textGenerationModels = React.useMemo(
    () => filterUtilityOneShotModels(utilityCandidateModels),
    [utilityCandidateModels]
  );
  const textGenerationProviders = React.useMemo(
    () => filterUtilityOneShotProviders(utilityProviders, textGenerationModels),
    [textGenerationModels, utilityProviders]
  );
  const resolvedTextGenModel = React.useMemo(
    () =>
      resolvedUtilityModel && textGenerationModels.some((m) => m.id === resolvedUtilityModel.id)
        ? resolvedUtilityModel
        : null,
    [resolvedUtilityModel, textGenerationModels]
  );
  const resolvedTextGenModelId = resolvedTextGenModel?.id ?? null;
  const textGenProviderId = resolvedTextGenModel?.providerId ?? null;
  const hideAccountDetails = useOrionStore((state) => state.hideAccountDetails);
  const setHideAccountDetails = useOrionStore((state) => state.setHideAccountDetails);
  const [computerUseSubtab, setComputerUseSubtab] = React.useState<
    'permissions' | 'browser-use' | 'desktop-control' | 'snapshot'
  >(
    'permissions'
  );
  const [skillsAndMcpsSubtab, setSkillsAndMcpsSubtab] = React.useState<'skills' | 'mcps'>(props.initialSkillsSubtab ?? 'skills');
  const [settingsSearch, setSettingsSearch] = React.useState('');
  const [diagnosticsError, setDiagnosticsError] = React.useState<string | null>(null);
  const [copiedInstallProviderId, setCopiedInstallProviderId] = React.useState<string | null>(null);
  const copyInstallTimerRef = React.useRef<number | null>(null);
  React.useEffect(
    () => () => {
      if (copyInstallTimerRef.current !== null) window.clearTimeout(copyInstallTimerRef.current);
    },
    []
  );
  const filteredNavSections = React.useMemo(
    () => filterSettingsNavSections(settingsSearch),
    [settingsSearch]
  );
  const copyProviderInstallCommand = React.useCallback((providerId: string, command: string) => {
    void navigator.clipboard?.writeText(command);
    setCopiedInstallProviderId(providerId);
    if (copyInstallTimerRef.current !== null) window.clearTimeout(copyInstallTimerRef.current);
    copyInstallTimerRef.current = window.setTimeout(() => {
      copyInstallTimerRef.current = null;
      setCopiedInstallProviderId((current) => (current === providerId ? null : current));
    }, 1800);
  }, []);
  // "New" on the Themes tab until the user has opened it once (this computer).
  const [themesNew, setThemesNew] = React.useState(() => {
    try {
      return window.localStorage.getItem(THEMES_SEEN_KEY) !== '1';
    } catch {
      return false;
    }
  });
  React.useEffect(() => {
    if (settingsTab !== 'cosmetics' || !themesNew) return;
    setThemesNew(false);
    try {
      window.localStorage.setItem(THEMES_SEEN_KEY, '1');
    } catch {}
  }, [settingsTab, themesNew]);
  // The fx row's Install button opens fx's options and starts the install
  // in its setup card.
  const [fxInstallOnOpen, setFxInstallOnOpen] = React.useState(false);
  const clearFxInstallOnOpen = React.useCallback(() => setFxInstallOnOpen(false), []);
  // Live Antigravity ACP metadata (plan tier + advertised authMethods / logout),
  // fetched once here (never duplicated inside AntigravityProviderPanel) and
  // strictly gated on Antigravity being enabled in Settings.
  const antigravityEnabled = normalizedProviderSettings.antigravity?.enabled !== false;
  const antigravityStorageThresholdBytes =
    typeof normalizedProviderSettings.antigravity?.options?.antigravityStorageThresholdBytes === 'number' &&
    Number.isFinite(normalizedProviderSettings.antigravity.options.antigravityStorageThresholdBytes) &&
    normalizedProviderSettings.antigravity.options.antigravityStorageThresholdBytes > 0
      ? normalizedProviderSettings.antigravity.options.antigravityStorageThresholdBytes
      : null;
  const [antigravityStorageStatus, setAntigravityStorageStatus] =
    React.useState<AntigravityConversationsListResult | null>(null);
  const antigravityStorageSeqRef = React.useRef(0);
  const publishAntigravityStorageStatus = React.useCallback(
    (nextStatus: AntigravityConversationsListResult | null, seq: number) => {
      if (seq < antigravityStorageSeqRef.current) return;
      antigravityStorageSeqRef.current = seq;
      setAntigravityStorageStatus(nextStatus);
    },
    []
  );
  const antigravityStorageThresholdEval = React.useMemo(
    () =>
      antigravityEnabled
        ? evaluateStorageThreshold(antigravityStorageStatus, antigravityStorageThresholdBytes)
        : null,
    [antigravityEnabled, antigravityStorageStatus, antigravityStorageThresholdBytes]
  );

  React.useEffect(() => {
    if (!antigravityEnabled || antigravityStorageThresholdBytes === null) {
      publishAntigravityStorageStatus(null, nextAntigravityStorageStatusSeq());
      return undefined;
    }
    const listFn = window.orion?.listAntigravityConversations;
    if (!listFn) return undefined;
    let cancelled = false;
    const seq = nextAntigravityStorageStatusSeq();
    void listFn({ limit: 1, sort: 'size' })
      .then((result) => {
        if (!cancelled) publishAntigravityStorageStatus(result, seq);
      })
      .catch(() => {
        if (!cancelled) publishAntigravityStorageStatus(null, seq);
      });
    return () => {
      cancelled = true;
    };
  }, [antigravityEnabled, antigravityStorageThresholdBytes, publishAntigravityStorageStatus]);

  const [antigravityInfo, setAntigravityInfo] = React.useState<AntigravityPanelInfo | null>(null);
  const antigravityFocusCooldownRef = React.useRef(createFocusCooldown(3_000));
  const antigravityInfoSeqRef = React.useRef(0);

  const refreshAntigravityInfo = React.useCallback(
    async (force = false) => {
      if (!antigravityEnabled) {
        setAntigravityInfo(null);
        return;
      }
      const read = window.orion?.getAntigravityInfo;
      if (!read) return;
      const seq = ++antigravityInfoSeqRef.current;
      antigravityFocusCooldownRef.current.mark();
      setAntigravityInfo((current) => (current ? { ...current, loading: true } : current));
      const info = await read({ force }).catch((error) => ({
        ok: false,
        installed: true,
        planTier: null,
        authMethods: [],
        supportsLogout: false,
        error: error instanceof Error ? error.message : 'Could not load Antigravity ACP details.',
      }));
      if (seq !== antigravityInfoSeqRef.current) return;
      if ('stale' in info && info.stale) {
        void refreshAntigravityInfo(true);
        return;
      }
      setAntigravityInfo({
        ok: info.ok !== false,
        planTier: info.planTier ?? null,
        authMethods: Array.isArray(info.authMethods) ? info.authMethods : [],
        supportsLogout: Boolean(info.supportsLogout),
        environment: 'environment' in info ? info.environment : undefined,
        error: info.ok === false ? (info.error ?? 'Could not load Antigravity ACP details.') : null,
        loading: false,
      });
    },
    [antigravityEnabled]
  );

  React.useEffect(() => {
    if (!antigravityEnabled) {
      antigravityInfoSeqRef.current += 1;
      setAntigravityInfo(null);
      return undefined;
    }
    if (settingsTab !== 'providers') return undefined;
    void refreshAntigravityInfo(false);
    const unsubscribe = window.orion?.onProviderAuthenticated?.((event) => {
      if (event.providerId === 'antigravity') void refreshAntigravityInfo(true);
    });
    const onFocus = () => {
      antigravityFocusCooldownRef.current.trigger(() => {
        void refreshAntigravityInfo(false);
      });
    };
    window.addEventListener('focus', onFocus);
    return () => {
      antigravityFocusCooldownRef.current.cancel();
      unsubscribe?.();
      window.removeEventListener('focus', onFocus);
    };
  }, [settingsTab, antigravityEnabled, refreshAntigravityInfo]);
  const [chromeExtensionConnected, setChromeExtensionConnected] = React.useState(false);
  React.useEffect(() => {
    let active = true;
    void window.orion?.browser?.chromeStatus?.().then((status) => {
      if (active && status) setChromeExtensionConnected(Boolean(status.connected));
    }).catch(() => {});
    const unsubscribe = window.orion?.onBrowserChromeState?.((bridgeState) => {
      setChromeExtensionConnected(Boolean(bridgeState?.connected));
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);
  const codexBrowserMode: BrowserUseMode = codexBrowserUseMode(providerSettings.codex?.options, {
    chromeConnected: chromeExtensionConnected,
  });
  const codexBrowserIntegration = computerUsePerms?.browserUse.codex ?? null;
  const chromeDebugStatus = computerUsePerms?.chromeDebug.status ?? 'disabled';
  const appUpdatePercent = Math.max(0, Math.min(100, Math.round(appUpdateState?.progress?.percent ?? 0)));
  const appUpdateStatus =
    appUpdateState?.status === 'checking'
      ? 'Checking for updates...'
      : appUpdateState?.status === 'available'
        ? `Durango Code v${appUpdateState.availableVersion ?? 'next'} is available.`
        : appUpdateState?.status === 'downloading'
          ? `Downloading Durango Code v${appUpdateState.availableVersion ?? 'next'} — ${appUpdatePercent}%`
          : appUpdateState?.status === 'downloaded'
            ? `Durango Code v${appUpdateState.availableVersion ?? 'next'} is ready to install.`
            : appUpdateState?.status === 'restarting'
              ? 'Restarting Durango Code to install the update...'
              : appUpdateState?.status === 'not-available'
                ? `Durango Code is up to date.${
                    appUpdateState.checkedAt ? ` Checked ${formatCheckedTime(appUpdateState.checkedAt)}.` : ''
                  }`
                : appUpdateState?.status === 'error'
                  ? (appUpdateState.error ?? 'Could not check for updates.')
                  : 'Check for a newer version of Durango Code.';
  const appUpdateActionLabel =
    appUpdateState?.status === 'checking'
      ? 'Checking...'
      : appUpdateState?.status === 'available'
        ? appUpdateState.availableVersion
          ? `Update to v${appUpdateState.availableVersion}`
          : 'Update Durango Code'
        : appUpdateState?.status === 'downloading'
          ? `Downloading ${appUpdatePercent}%`
          : appUpdateState?.status === 'downloaded'
            ? 'Restart to update'
            : appUpdateState?.status === 'restarting'
              ? 'Restarting...'
              : appUpdateState?.status === 'error'
                ? 'Try again'
                : 'Check for updates';
  const appUpdateActionDisabled =
    !appUpdateState ||
    appUpdateBusy ||
    appUpdateState.status === 'checking' ||
    appUpdateState.status === 'downloading' ||
    appUpdateState.status === 'restarting';
  const providerUpdateActive =
    providerUpdateProgress?.status === 'running' || providerUpdateProgress?.status === 'cancelling';
  const providerUpdateCancellable = providerUpdateActive;
  const providerProgressPercent =
    typeof providerUpdateProgress?.percent === 'number'
      ? Math.max(0, Math.min(100, providerUpdateProgress.percent))
      : null;
  const providerBatchProgress = providerUpdateProgress?.total
    ? `${Math.min(providerUpdateProgress.current + (providerUpdateActive ? 1 : 0), providerUpdateProgress.total)} of ${providerUpdateProgress.total}`
    : null;
  const providerProgressActivityLabel =
    providerUpdateProgress?.phase === 'checking'
      ? 'Checking…'
      : providerUpdateProgress?.phase === 'starting'
        ? 'Preparing…'
        : providerUpdateProgress?.phase === 'installing'
          ? 'Installing…'
          : providerUpdateProgress?.phase === 'verifying'
            ? 'Verifying…'
            : providerUpdateProgress?.phase === 'downloading'
              ? 'Downloading…'
              : 'Updating…';

  return (
    <div className="settings-page">
      <div className="settings-sidebar">
        <div className="settings-sidebar-header">
          <Settings size={16} />
          <span>Settings</span>
        </div>
        <div className="settings-sidebar-search">
          <Search size={13} className="settings-sidebar-search-icon" aria-hidden="true" />
          <input
            type="text"
            value={settingsSearch}
            onChange={(event) => setSettingsSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && settingsSearch) {
                event.preventDefault();
                event.stopPropagation();
                setSettingsSearch('');
              }
            }}
            placeholder="Search settings…"
            aria-label="Search settings"
            className="settings-sidebar-search-input"
          />
          {settingsSearch && (
            <button
              type="button"
              className="settings-sidebar-search-clear"
              onClick={() => setSettingsSearch('')}
              aria-label="Clear settings search"
              title="Clear search"
            >
              <X size={12} />
            </button>
          )}
        </div>
        <div className="settings-nav">
          {filteredNavSections.length === 0 ? (
            <div className="px-2.5 py-3 text-[12px] text-[var(--text-muted)]">
              No settings match &ldquo;{settingsSearch.trim()}&rdquo;
            </div>
          ) : (
            filteredNavSections.map((section) => (
              <div key={section.title} className="settings-nav-section">
                <div className="settings-nav-section-label">{section.title}</div>
                {section.tabs.map(({ id, label, Icon }) => {
                  const isNew = id === 'cosmetics' && themesNew;
                  const alertTitle =
                    id === 'usage' && antigravityStorageThresholdEval?.exceeded
                      ? `Antigravity storage (${antigravityStorageThresholdEval.totalLabel}) exceeds your ${antigravityStorageThresholdEval.thresholdLabel} threshold`
                      : undefined;
                  return (
                    <button
                      key={id}
                      type="button"
                      className={`settings-nav-item ${settingsTab === id ? 'active' : ''}`}
                      onClick={() => setSettingsTab(id)}
                      title={alertTitle}
                    >
                      <Icon size={15} />
                      <span>{label}</span>
                      {isNew ? (
                        <span className="ml-auto rounded-full bg-[var(--accent-soft)] px-1.5 py-px text-[10px] font-semibold uppercase tracking-[0.04em] text-[var(--accent)]">
                          New
                        </span>
                      ) : alertTitle ? (
                        <span
                          className="ml-auto h-2 w-2 rounded-full bg-amber-400"
                          aria-label={alertTitle}
                        />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
        <div className="settings-sidebar-footer">
          <button
            type="button"
            className="settings-back-button flex w-full items-center justify-between"
            onClick={() => setSettingsOpen(false)}
            title="Close Settings (Esc)"
          >
            <span>← Back</span>
            <kbd className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-sans text-[10px] font-normal text-[var(--text-muted)]">
              Esc
            </kbd>
          </button>
        </div>
      </div>

      <div className="settings-content">
        <div className="settings-content-header">
          {settingsTab === 'account' && 'ACCOUNT'}
          {settingsTab === 'cloud-sync' && 'DURANGO'}
          {settingsTab === 'deployments' && 'DEPLOYMENTS'}
          {settingsTab === 'remote-control' && 'FLEET'}
          {settingsTab === 'general' && 'GENERAL'}
          {settingsTab === 'providers' && 'PROVIDERS'}
          {settingsTab === 'instructions' && 'INSTRUCTIONS'}
          {settingsTab === 'skills' && 'SKILLS & MCPS'}
          {settingsTab === 'split-view' && 'SPLIT VIEW'}
          {settingsTab === 'computer-use' && 'COMPUTER USE'}
          {settingsTab === 'devices' && 'DEVICES'}
          {settingsTab === 'dev-servers' && 'DEV SERVERS'}
          {settingsTab === 'workspaces' && 'WORKSPACES'}
          {settingsTab === 'companion' && 'COMPANION'}
          {settingsTab === 'cosmetics' && 'THEMES'}
          {settingsTab === 'usage' && 'USAGE'}
          {settingsTab === 'experimental' && 'EXPERIMENTAL'}
        </div>

        <div
          className={`settings-panel${settingsTab === 'companion' || settingsTab === 'general' || settingsTab === 'experimental' || settingsTab === 'usage' || settingsTab === 'cosmetics' || settingsTab === 'workspaces' || settingsTab === 'skills' || settingsTab === 'dev-servers' || settingsTab === 'devices' || settingsTab === 'remote-control' ? ' settings-panel-grouped' : ''}`}
        >
          {settingsTab === 'companion' && (
            <React.Suspense fallback={null}>
              <CompanionSettingsPanel />
            </React.Suspense>
          )}
          {settingsTab === 'account' && (
            <>
              <div className="account-row">
                <div className="account-card-main">
                  {!hideAccountDetails && accountState.user?.imageUrl ? (
                    <img className="account-avatar" src={accountState.user.imageUrl} alt="" aria-hidden />
                  ) : (
                    <div className="account-avatar account-avatar-fallback" aria-hidden>
                      {hideAccountDetails ? <UserRound size={16} /> : accountInitials || 'D'}
                    </div>
                  )}
                  <div className="account-card-text">
                    <div className="account-card-title">
                      {hideAccountDetails
                        ? accountState.authenticated
                          ? 'Account hidden'
                          : 'Not signed in'
                        : accountName}
                    </div>
                    <div className="account-card-subtitle">
                      {accountLoading ? (
                        'Checking Durango account...'
                      ) : accountState.authenticated ? (
                        accountEmail ? (
                          hideAccountDetails ? (
                            <span
                              className="account-email-masked"
                              title="Hidden while “Hide name and email” is on"
                            >
                              ••••@••••
                            </span>
                          ) : (
                            <button
                              type="button"
                              className={`account-email-toggle${accountEmailRevealed ? ' revealed' : ''}`}
                              onClick={() =>
                                setRevealedAccountIdentity((current) =>
                                  current === accountIdentity ? null : accountIdentity
                                )
                              }
                              title={accountEmailRevealed ? 'Click to hide email' : 'Click to reveal email'}
                              aria-label={accountEmailRevealed ? 'Hide email address' : 'Reveal email address'}
                            >
                              {accountEmail}
                            </button>
                          )
                        ) : (
                          'Signed in to your Durango account'
                        )
                      ) : (
                        'Sign in to your Durango account to authorize this desktop app.'
                      )}
                    </div>
                  </div>
                </div>
                <span className={`account-status-chip ${accountState.authenticated ? 'signed-in' : ''}`}>
                  {accountLoading ? 'Checking' : accountState.authenticated ? 'Signed in' : 'Signed out'}
                </span>
              </div>

              <div className="setting-row">
                <div className="setting-label">
                  <div className="setting-label-title">Hide name and email</div>
                  <div className="setting-label-desc">
                    Mask your display name, email address, and profile photo across Settings for
                    screen-sharing or streaming.
                  </div>
                </div>
                <label
                  className="provider-toggle"
                  title="Mask your display name, email address, and profile photo across Settings"
                >
                  <input
                    type="checkbox"
                    checked={hideAccountDetails}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setHideAccountDetails(next);
                      if (next) {
                        setRevealedAccountIdentity(null);
                        setRevealedProviderEmails({});
                      }
                    }}
                  />
                  <span />
                </label>
              </div>

              {accountState.authenticated && (
                <div className="setting-row">
                  <div className="setting-label">
                    <div className="setting-label-title">Desktop session</div>
                    <div className="setting-label-desc">
                      Authorized by Durango Code web
                      {formatSessionExpiry(accountState.expiresAt)}.
                    </div>
                  </div>
                  <button
                    type="button"
                    className="provider-auth-button"
                    onClick={handleSignOutAccount}
                    disabled={accountBusy}
                  >
                    <LogOut size={13} />
                    Sign out
                  </button>
                </div>
              )}

              {!accountState.authenticated && (
                <div className="setting-row">
                  <div className="setting-label">
                    <div className="setting-label-title">Sign in to your Durango account</div>
                    <div className="setting-label-desc">
                      Opens Durango Code web in your browser and returns here after approval.
                    </div>
                  </div>
                  <button
                    type="button"
                    className="provider-auth-button account-primary-button"
                    onClick={handleStartAccountAuth}
                    disabled={accountBusy || accountLoading}
                  >
                    <LogIn size={13} />
                    {accountBusy ? 'Opening...' : 'Sign in'}
                  </button>
                </div>
              )}
            </>
          )}

          {settingsTab === 'cloud-sync' && (
            <>
              <div className="setting-row">
                <div className="setting-label">
                  <div className="setting-label-title">Share coding work with Durango</div>
                  <div className="setting-label-desc">
                    Off by default. When on, your projects, threads (full transcripts including
                    every agent step and tool call), and token usage sync to your Durango account.
                    This powers Durango Chat memory, Usage on durango.sh, and your Durango Source
                    profile stats. Code stays local unless you also turn on code sync below. Turn
                    this off to stop all syncing from this device immediately.
                    {!accountState.authenticated &&
                      (workspaceSyncSettings.enabled
                        ? ' Sharing is paused while signed out. You can turn it off now or sign in to resume.'
                        : ' Sign in on the Account tab to turn it on.')}
                  </div>
                </div>
                <label
                  className="provider-toggle"
                  title={
                    accountState.authenticated
                      ? 'Share projects, threads, transcripts, and token usage with your Durango account'
                      : workspaceSyncSettings.enabled
                        ? 'Turn off sharing coding work with Durango'
                        : 'Sign in to your Durango account first'
                  }
                >
                  <input
                    type="checkbox"
                    checked={workspaceSyncSettings.enabled}
                    disabled={!accountState.authenticated && !workspaceSyncSettings.enabled}
                    onChange={(e) =>
                      // Any explicit choice also settles the one-time opt-in prompt;
                      // turning sharing off resets code sync so re-enabling sharing
                      // never resumes code uploads without a separate opt-in.
                      setWorkspaceSyncSettings({
                        enabled: e.target.checked,
                        ...(e.target.checked ? {} : { syncCode: false }),
                        consentVersion: WORKSPACE_SYNC_CONSENT_VERSION,
                        consentNoticeSeen: true,
                      })
                    }
                  />
                  <span />
                </label>
              </div>

              <div className="setting-row">
                <div className="setting-label">
                  <div className="setting-label-title">Sync code to Durango Cloud</div>
                  <div className="setting-label-desc">
                    Off by default. Only applies when “Share coding work with Durango” is on.
                    Auto-publishes each git project as a private Durango Cloud repo and pushes new
                    commits as immutable save points with full history and diffs; uncommitted file
                    changes are never uploaded or deployed.
                  </div>
                </div>
                <label
                  className="provider-toggle"
                  title={
                    !accountState.authenticated
                      ? 'Sign in to your Durango account first'
                      : !workspaceSyncSettings.enabled
                        ? 'Turn on “Share coding work with Durango” first'
                        : 'Auto-publish and push git projects as private Durango Cloud repos'
                  }
                >
                  <input
                    type="checkbox"
                    checked={workspaceSyncSettings.enabled && workspaceSyncSettings.syncCode}
                    disabled={!accountState.authenticated || !workspaceSyncSettings.enabled}
                    onChange={(e) => setWorkspaceSyncSettings({ syncCode: e.target.checked })}
                  />
                  <span />
                </label>
              </div>

              <WorkSummarySetting
                models={textGenerationModels}
                providers={textGenerationProviders}
                defaultModel={resolvedTextGenModel}
                sharing={workspaceSyncSettings.enabled && accountState.authenticated}
                error={workspaceSyncStatus?.summaryError ?? null}
              />

              {workspaceSyncSettings.enabled && accountState.authenticated && (
                <div className="setting-row">
                  <div className="setting-label">
                    <div className="setting-label-title">Status</div>
                    <div className="setting-label-desc">
                      {workspaceSyncStatus?.lastError
                        ? `Last sync failed: ${workspaceSyncStatus.lastError}`
                        : workspaceSyncStatus?.syncing
                          ? workspaceSyncStatus.backfillDone
                            ? 'Syncing…'
                            : 'Backfilling existing projects and threads…'
                          : workspaceSyncStatus?.lastSyncAt
                            ? `Synced ${formatCheckedTime(workspaceSyncStatus.lastSyncAt)}${
                                workspaceSyncStatus.counts
                                  ? ` — ${workspaceSyncStatus.counts.threads} threads, ${workspaceSyncStatus.counts.projects} projects`
                                  : ''
                              }`
                            : 'Waiting for first sync.'}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="provider-auth-button"
                    onClick={handleWorkspaceSyncNow}
                    disabled={Boolean(workspaceSyncStatus?.syncing)}
                  >
                    <RefreshCw size={13} />
                    {workspaceSyncStatus?.syncing ? 'Syncing…' : 'Sync now'}
                  </button>
                </div>
              )}

              <div className="setting-row">
                <div className="setting-label">
                  <div className="setting-label-title">What Durango Code sends</div>
                  <div className="setting-label-desc">
                    No analytics or crash-reporting SDKs. Read the full breakdown of sync, update
                    checks, and third-party agent CLI telemetry.
                  </div>
                </div>
                <button
                  type="button"
                  className="provider-auth-button"
                  onClick={() => {
                    void window.orion.openExternalUrl(TELEMETRY_DOCS_URL);
                  }}
                >
                  <SquareArrowOutUpRight size={13} />
                  Telemetry &amp; data
                </button>
              </div>

              <DurangoProfileMemorySetting authenticated={accountState.authenticated} />
              <React.Suspense fallback={null}>
                <DurangoDispatchSettings
                  authenticated={accountState.authenticated}
                  modelGroups={agentModelGroups}
                />
                <DurangoBotsSetting />
                <DurangoChatInferenceSetting authenticated={accountState.authenticated} />
                <DurangoDeployWatcherSetting authenticated={accountState.authenticated} />
              </React.Suspense>
            </>
          )}

          {settingsTab === 'general' && (
            <>
              <div className="settings-group-label">Appearance</div>
              <div className="settings-group">
                <div className="setting-row">
                  <div className="setting-label">
                    <div className="setting-label-title">Theme &amp; text size</div>
                    <div className="setting-label-desc">
                      Customize colors, backdrops, community themes, and window text scale in Themes.
                    </div>
                  </div>
                  <button
                    type="button"
                    className="provider-auth-button"
                    onClick={() => setSettingsTab('cosmetics')}
                  >
                    <Palette size={13} />
                    Open Themes
                  </button>
                </div>
              </div>

              <DictationSettings userId={accountState.authenticated ? accountState.user?.id : undefined} />
              <div className="settings-group-label">Follow-ups</div>
              <div className="settings-group">
                <div className="setting-row">
                  <div className="setting-label">
                    <div className="setting-label-title">Steer by default</div>
                    <div className="setting-label-desc">
                      Press Enter to steer a running agent when supported. Hold Command or Ctrl to queue instead.
                    </div>
                  </div>
                  <label className="provider-toggle" title="Steer by default">
                    <input type="checkbox" aria-label="Steer by default" checked={steerByDefault}
                      onChange={(event) => setSteerByDefault(event.target.checked)} />
                    <span />
                  </label>
                </div>
              </div>

              <div className="settings-group-label">Notifications</div>
              <div className="settings-group">
                <div className="setting-row">
                  <div className="setting-label">
                    <div className="setting-label-title">Thread notifications</div>
                    <div className="setting-label-desc">
                      Show a desktop notification when an agent thread finishes while you're looking elsewhere.
                    </div>
                  </div>
                  <label className="provider-toggle" title="Thread notifications">
                    <input
                      type="checkbox"
                      checked={notificationSettings?.enabled ?? true}
                      onChange={(e) => setNotificationSettings({ enabled: e.target.checked })}
                    />
                    <span />
                  </label>
                </div>

                <div className="setting-row">
                  <div className="setting-label">
                    <div className="setting-label-title">Needs-you notifications</div>
                    <div className="setting-label-desc">Show a desktop notification when an agent asks a question or needs an approval.</div>
                  </div>
                  <label className="provider-toggle" title="Needs-you notifications">
                    <input
                      type="checkbox"
                      checked={notificationSettings?.needsYou ?? true}
                      onChange={(e) => setNotificationSettings({ needsYou: e.target.checked })}
                    />
                    <span />
                  </label>
                </div>

                <div className="setting-row">
                  <div className="setting-label">
                    <div className="setting-label-title">Dock badge</div>
                    <div className="setting-label-desc">Show how many threads need you on the Dock icon.</div>
                  </div>
                  <label className="provider-toggle" title="Dock badge">
                    <input
                      type="checkbox"
                      checked={notificationSettings?.badge ?? true}
                      onChange={(e) => setNotificationSettings({ badge: e.target.checked })}
                    />
                    <span />
                  </label>
                </div>

                <div className="setting-row">
                  <div className="setting-label">
                    <div className="setting-label-title">Notification sound</div>
                    <div className="setting-label-desc">Play the system sound with these notifications.</div>
                  </div>
                  <label className="provider-toggle" title="Notification sound">
                    <input
                      type="checkbox"
                      checked={notificationSettings?.sound ?? true}
                      disabled={!(notificationSettings?.enabled ?? true) && !(notificationSettings?.needsYou ?? true)}
                      onChange={(e) => setNotificationSettings({ sound: e.target.checked })}
                    />
                    <span />
                  </label>
                </div>
              </div>

              <div className="settings-group-label">Text generation</div>
              <div className="settings-group settings-group-overflowing">
                <div className="setting-row">
                  <div className="setting-label">
                    <div className="setting-label-title">Model</div>
                    <div className="setting-label-desc">
                      Writes Durango Code's short generated text: thread titles, commit messages from staged changes, and
                      PR descriptions from branch changes. Defaults to GPT-6 Luna, then Claude Haiku 5.5, when
                      installed.
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <div className="model-picker-anchor" ref={utilityModelPickerRef}>
                      <button
                        type="button"
                        className="model-trigger"
                        onClick={() => {
                          setUtilityModelPickerOpen((open) => {
                            if (!open) {
                              setUtilityModelSearch('');
                              // Open on the resolved model's provider, or the
                              // first one with rows if nothing resolved.
                              setUtilityModelTab(textGenProviderId ?? textGenerationProviders[0]?.id ?? 'codex');
                            }
                            return !open;
                          });
                        }}
                      >
                        {resolvedTextGenModel &&
                          (() => {
                            const ProviderIcon =
                              agentProviders.find((provider) => provider.id === resolvedTextGenModel.providerId)
                                ?.icon ?? Play;
                            return <ProviderIcon size={15} />;
                          })()}
                        <span>{resolvedTextGenModel?.label ?? 'Choose a model'}</span>
                        <ChevronDown
                          size={14}
                          className={`model-trigger-chevron ${utilityModelPickerOpen ? 'open' : ''}`}
                        />
                      </button>

                      {utilityModelPickerOpen && (
                        <ModelPickerPopover
                          placement="below"
                          className="compact"
                          providers={textGenerationProviders}
                          models={textGenerationModels}
                          activeProviderId={utilityModelTab}
                          onActiveProviderChange={setUtilityModelTab}
                          search={utilityModelSearch}
                          onSearchChange={setUtilityModelSearch}
                          selectedModelId={resolvedTextGenModelId}
                          onSelect={(model) => {
                            setTextGenerationSettings({ modelId: model.id });
                            setUtilityModelPickerOpen(false);
                            setUtilityModelSearch('');
                          }}
                        />
                      )}
                    </div>

                    {utilityReasoningOptions.length > 0 && (
                      <SelectMenu
                        label="Reasoning effort"
                        value={resolvedUtilityReasoningEffort}
                        options={utilityReasoningOptions}
                        onChange={(value) => setTextGenerationSettings({ reasoningEffort: value })}
                      />
                    )}
                  </div>
                </div>
              </div>

              <div className="settings-group-label">About</div>
              <div className="settings-group">
                <div className="setting-row">
                  <div className="setting-label">
                    <div className="setting-label-title">Durango Code v{appUpdateState?.currentVersion ?? '—'}</div>
                    <div
                      className={`setting-label-desc${
                        appUpdateState?.status === 'error' ? ' setting-update-error' : ''
                      }`}
                      role={appUpdateState?.status === 'error' ? 'alert' : 'status'}
                    >
                      {appUpdateStatus}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="provider-auth-button settings-update-button"
                    onClick={() => {
                      void handleAppUpdateClick();
                    }}
                    disabled={appUpdateActionDisabled}
                    aria-busy={
                      appUpdateState?.status === 'checking' ||
                      appUpdateState?.status === 'downloading' ||
                      appUpdateState?.status === 'restarting'
                    }
                  >
                    <RefreshCw
                      size={13}
                      className={
                        appUpdateState?.status === 'checking' || appUpdateState?.status === 'restarting'
                          ? 'spinning'
                          : ''
                      }
                    />
                    {appUpdateActionLabel}
                  </button>
                </div>
                {(appUpdateState?.status === 'available' ||
                  appUpdateState?.status === 'downloading' ||
                  appUpdateState?.status === 'downloaded') &&
                  (appUpdateState.releaseNotes?.length ?? 0) > 0 && (
                    <div className="setting-row setting-row-stacked">
                      <div className="setting-label-title">
                        What&apos;s changed in v{appUpdateState.availableVersion ?? 'next'}
                      </div>
                      <ReleaseNotesList notes={appUpdateState.releaseNotes ?? []} />
                    </div>
                  )}
                <div className="setting-row setting-row-stacked" data-testid="settings-whats-new">
                  <div className="setting-label-title">
                    What&apos;s new in v{whatsNew?.version ?? appUpdateState?.currentVersion ?? '—'}
                  </div>
                  {whatsNew && whatsNew.notes.length > 0 ? (
                    <ReleaseNotesList notes={whatsNew.notes} />
                  ) : (
                    <div className="setting-label-desc">No release notes were published with this version.</div>
                  )}
                </div>
                <div className="setting-row">
                  <div className="setting-label">
                    <div className="setting-label-title">Diagnostics</div>
                    <div
                      className={`setting-label-desc${diagnosticsError ? ' setting-update-error' : ''}`}
                      role={diagnosticsError ? 'alert' : undefined}
                    >
                      {diagnosticsError ??
                        'Save app versions and recent errors to a text file. Read it before sharing: errors can name files and projects.'}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="provider-auth-button"
                    onClick={() => {
                      setDiagnosticsError(null);
                      void window.orion
                        ?.exportDiagnostics?.()
                        .then((result) => {
                          if (!result.ok) setDiagnosticsError(`Could not save the file. ${result.error ?? ''}`.trim());
                        })
                        .catch(() => setDiagnosticsError('Could not save the file. Try again.'));
                    }}
                  >
                    Export…
                  </button>
                </div>
              </div>
            </>
          )}

          {settingsTab === 'providers' && (
            <>
              <div className="providers-toolbar">
                <div className="providers-toolbar-actions">
                  {providerUpdateState?.checkedAt && (
                    <span className="providers-checked">
                      Checked {formatCheckedTime(providerUpdateState.checkedAt)}
                    </span>
                  )}
                  <button
                    type="button"
                    className="providers-action-btn"
                    title="Check installed provider CLIs for updates"
                    onClick={() => {
                      void refreshProviderUpdates();
                    }}
                    disabled={providerUpdatesChecking || providerUpdatesRunning}
                    aria-busy={providerUpdatesChecking}
                  >
                    <RefreshCw size={13} className={providerUpdatesChecking ? 'spinning' : ''} />
                    <span>{providerUpdatesChecking ? 'Checking...' : 'Check for updates'}</span>
                  </button>
                  {!providerUpdateActive && (providerUpdateState?.updatesAvailable ?? 0) > 0 && (
                    <button
                      type="button"
                      className="providers-action-btn primary"
                      onClick={() => {
                        void handleUpdateProviders();
                      }}
                    >
                      <RefreshCw size={13} />
                      <span>Update providers</span>
                    </button>
                  )}
                </div>
              </div>
              {(providerUpdatesRunning ||
                (providerUpdateProgress &&
                  providerUpdateProgress.status !== 'completed' &&
                  providerUpdateProgress.status !== 'cancelled')) && (
                <section
                  className={`provider-update-progress-card ${providerUpdateProgress?.status ?? 'running'}`}
                >
                  <div className="provider-update-progress-head">
                    <div className="provider-update-progress-title">
                      <RefreshCw size={15} className={providerUpdateActive ? 'spinning' : ''} />
                      <div>
                        <strong>
                          {providerUpdateProgress?.providerLabel ??
                            (providerUpdateActive ? 'Updating providers' : 'Provider update')}
                        </strong>
                        <span aria-live="polite">
                          {providerUpdateProgress?.message ?? 'Starting provider update…'}
                        </span>
                      </div>
                    </div>
                    {providerUpdateCancellable ? (
                      <button
                        type="button"
                        className="provider-update-abort"
                        onClick={() => {
                          void handleCancelProviderUpdate();
                        }}
                        disabled={providerUpdateProgress?.status === 'cancelling'}
                      >
                        <Square size={11} fill="currentColor" />
                        {providerUpdateProgress?.status === 'cancelling' ? 'Stopping…' : 'Abort update'}
                      </button>
                    ) : (
                      !providerUpdatesRunning && (
                        <button
                          type="button"
                          className="provider-update-dismiss"
                          aria-label="Dismiss update status"
                          title="Dismiss"
                          onClick={handleDismissProviderUpdateProgress}
                        >
                          <X size={13} />
                        </button>
                      )
                    )}
                  </div>
                  {providerUpdateProgress?.status !== 'failed' && (
                    <div
                      className={`provider-update-progress-track${providerProgressPercent === null && providerUpdateActive ? ' indeterminate' : ''}`}
                      role="progressbar"
                      aria-label="Provider download progress"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      {...(providerProgressPercent !== null ? { 'aria-valuenow': providerProgressPercent } : {})}
                    >
                      <span
                        style={
                          providerProgressPercent !== null
                            ? { width: `${providerProgressPercent}%` }
                            : undefined
                        }
                      />
                    </div>
                  )}
                  <div className="provider-update-progress-meta">
                    <span>{providerBatchProgress ?? 'Preparing update'}</span>
                    <span>
                      {providerProgressPercent !== null
                        ? `${Math.round(providerProgressPercent)}%`
                        : providerUpdateActive
                          ? providerProgressActivityLabel
                          : providerUpdateProgress?.status === 'completed'
                            ? 'Complete'
                            : providerUpdateProgress?.status === 'cancelled'
                              ? 'Cancelled'
                              : providerUpdateProgress?.status === 'failed'
                                ? 'Failed'
                                : ''}
                    </span>
                  </div>
                  {providerUpdateProgress?.output && (
                    <pre className="provider-update-output">{providerUpdateProgress.output}</pre>
                  )}
                </section>
              )}
              {agentProviders
                .map((provider) => {
                  const Icon = provider.icon;
                  const status = providerStatusById.get(provider.id);
                  const providerEnabled = normalizedProviderSettings[provider.id as ProviderId]?.enabled !== false;
                  const authenticated = status?.auth?.authenticated === true;
                  // fx connects several providers from its own options panel.
                  const canAuthenticate =
                    provider.id !== 'fx' && status?.installed !== false && status?.auth?.status !== 'missing';
                  const version = status?.currentVersion ? status.currentVersion.replace(/^v/i, '') : null;
                  const hasUpdate = !!status?.updateAvailable;

                  // Determine subtitle
                  let subtitle = '';
                  if (!providerEnabled) {
                    subtitle = `Disabled – ${provider.label} is disabled in settings.`;
                  } else if (status?.updateRequired && !authenticated) {
                    subtitle = version
                      ? `Outdated – ${version} is too old to sign in. Update it to continue.`
                      : 'Needs an update – The installed version doesn’t run on this computer.';
                  } else if (status?.installed === false) {
                    const cmd = status?.command || provider.id;
                    subtitle = `Not found – ${provider.label} CLI (${cmd}) is not installed or not on PATH.`;
                  } else if (authenticated) {
                    const raw = status?.auth?.detail || 'Authenticated';
                    subtitle =
                      provider.id === 'opencode' || provider.id === 'fx' || provider.id === 'antigravity'
                        ? raw
                        : /authenticated/i.test(raw)
                          ? raw
                          : `Authenticated as ${raw}`;
                  } else if (status?.auth?.authenticated === false) {
                    subtitle =
                      provider.id === 'claude'
                        ? 'Not signed in – Claude Code CLI uses a separate sign-in from the Claude desktop app.'
                        : 'Available – Installed and ready, but authentication could not be verified.';
                  } else if (status?.installed) {
                    subtitle = 'Available – Installed and ready.';
                  } else {
                    subtitle = status?.auth?.label || 'Unknown';
                  }

                  const revealed = !hideAccountDetails && !!revealedProviderEmails[provider.id];
                  const emailPattern = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g;
                  const displaySubtitle =
                    hideAccountDetails && authenticated
                      ? subtitle
                          .replace(/\b(?:authenticated|signed in)\s+as\s+.+$/i, 'Authenticated (hidden)')
                          .replace(emailPattern, '••••@••••')
                      : subtitle.replace(emailPattern, (email) =>
                          hideAccountDetails
                            ? '••••@••••'
                            : revealed
                              ? email
                              : email.replace(/^(.{1,2}).*?(@.*)$/, '$1••••$2')
                        );
                  const hasEmailInSubtitle = /\S+@\S+/.test(subtitle);
                  const subtitleHiddenByPrivacy = hideAccountDetails && displaySubtitle !== subtitle;

                  const statusColor = !providerEnabled ? 'yellow' : status?.installed === false ? 'red' : 'green';

                  const optionDefs = providerOptionDefs[provider.id] ?? [];
                  const optionsExpanded = !!expandedProviderOptions[provider.id];
                  const optionValues = providerSettings[provider.id as ProviderId]?.options ?? {};
                  const installGuidance = PROVIDER_INSTALL_GUIDANCE[provider.id];
                  const showInstallGuidance = providerEnabled && status?.installed === false && Boolean(installGuidance);
                  const antigravityPlanTier =
                    provider.id === 'antigravity' && providerEnabled && status?.installed !== false && status?.auth?.authenticated !== false
                      ? (antigravityInfo?.planTier ?? status?.planTier ?? null)
                      : null;

                  return (
                    <div key={provider.id} className="provider-row-wrap">
                      <div className="provider-row">
                        <div className="provider-left">
                          <span className={`provider-status-dot ${statusColor}`} />
                          <span className="provider-icon-wrap">
                            <Icon size={18} />
                          </span>
                          <div className="provider-meta">
                            <div className="provider-head">
                              <span className="provider-name">{provider.label}</span>
                              {version && <span className="provider-version">v{version}</span>}
                              {antigravityPlanTier?.name && (
                                <span className="usage-pill">{antigravityPlanTier.name}</span>
                              )}
                              {hasUpdate && (
                                <span className="provider-update-arrow" title="Update available">
                                  ↑
                                </span>
                              )}
                            </div>
                            {hasEmailInSubtitle && !hideAccountDetails ? (
                              <button
                                type="button"
                                className="provider-subtitle provider-subtitle-btn"
                                onClick={() => {
                                  setRevealedProviderEmails((prev) => ({
                                    ...prev,
                                    [provider.id]: !prev[provider.id],
                                  }));
                                }}
                                title={revealed ? 'Click to hide email' : 'Click to reveal email'}
                                aria-label={
                                  revealed
                                    ? `Hide ${provider.label} account email`
                                    : `Reveal ${provider.label} account email`
                                }
                              >
                                {displaySubtitle}
                              </button>
                            ) : (
                              <div
                                className="provider-subtitle"
                                title={
                                  subtitleHiddenByPrivacy
                                    ? 'Hidden while “Hide name and email” is on'
                                    : undefined
                                }
                              >
                                {displaySubtitle}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="provider-right">
                          <button
                            type="button"
                            className={`provider-menu-btn ${optionsExpanded ? 'open' : ''}`}
                            title={optionsExpanded ? 'Hide options' : 'Provider options'}
                            aria-label={optionsExpanded ? `Hide ${provider.label} options` : `${provider.label} options`}
                            aria-expanded={optionsExpanded}
                            onClick={() => {
                              setExpandedProviderOptions((prev) => ({
                                ...prev,
                                [provider.id]: !prev[provider.id],
                              }));
                            }}
                          >
                            <ChevronDown size={14} />
                          </button>

                          {provider.id === 'fx' && status?.installed === false && (
                            <button
                              type="button"
                              className="provider-auth-button compact"
                              onClick={() => {
                                setFxInstallOnOpen(true);
                                setExpandedProviderOptions((prev) => ({ ...prev, fx: true }));
                              }}
                            >
                              Install
                            </button>
                          )}

                          {providerEnabled && (hasUpdate || status?.updateRequired) && (
                            <button
                              type="button"
                              className="provider-auth-button compact"
                              title={status?.latestVersion ? `Update to ${status.latestVersion}` : undefined}
                              onClick={() => void handleUpdateProvider(provider.id)}
                              disabled={providerUpdatesRunning}
                            >
                              {updatingProviderId === provider.id ? 'Updating…' : 'Update'}
                            </button>
                          )}

                          {canAuthenticate && (
                            <button
                              type="button"
                              className="provider-auth-button compact"
                              onClick={() => handleAuthenticateProvider(provider.id)}
                              disabled={authenticatingProviderId === provider.id}
                            >
                              {authenticated ? 'Re-authenticate' : 'Authenticate'}
                            </button>
                          )}

                          <label className="provider-toggle" title={providerEnabled ? 'Enabled' : 'Disabled'}>
                            <input
                              type="checkbox"
                              checked={providerEnabled}
                              onChange={(event) => {
                                setProviderEnabled(provider.id as ProviderId, event.target.checked);
                              }}
                            />
                            <span />
                          </label>
                        </div>
                      </div>

                      {showInstallGuidance && installGuidance && (
                        <div className="provider-install-bar">
                          {installGuidance.command ? (
                            <div className="provider-install-cmd-wrap">
                              <code className="provider-install-cmd">{installGuidance.command}</code>
                              <button
                                type="button"
                                className="provider-install-copy"
                                onClick={() => copyProviderInstallCommand(provider.id, installGuidance.command!)}
                                title={
                                  copiedInstallProviderId === provider.id
                                    ? 'Copied install command'
                                    : 'Copy install command'
                                }
                                aria-label={`Copy ${provider.label} install command`}
                              >
                                {copiedInstallProviderId === provider.id ? <Check size={12} /> : <Copy size={12} />}
                              </button>
                            </div>
                          ) : (
                            <span className="text-[11.5px] text-[var(--text-muted)]">
                              Install the {provider.label} CLI and ensure it is on your PATH.
                            </span>
                          )}
                          <div className="provider-install-actions">
                            <button
                              type="button"
                              className="provider-auth-button compact"
                              onClick={() => void window.orion?.openExternalUrl?.(installGuidance.docsUrl)}
                            >
                              <SquareArrowOutUpRight size={12} />
                              {installGuidance.docsLabel ?? 'Docs'}
                            </button>
                            <button
                              type="button"
                              className="provider-auth-button compact"
                              disabled={providerUpdatesChecking || providerUpdatesRunning}
                              onClick={() => void refreshProviderUpdates()}
                              title={`Re-check whether ${provider.label} is installed`}
                            >
                              <RefreshCw size={12} className={providerUpdatesChecking ? 'spinning' : ''} />
                              Re-check
                            </button>
                          </div>
                        </div>
                      )}

                      {optionsExpanded && optionDefs.length > 0 && (
                        <div className="provider-options">
                          {provider.id === 'fx' && (
                            <React.Suspense fallback={null}>
                              <FxConnectionsPanel
                                options={optionValues}
                                setOptions={(patch) => setProviderOptions('fx', patch)}
                                accountAuthenticated={accountState.authenticated}
                                onSignInToDurango={() => void handleStartAccountAuth()}
                                onOpenDurangoCredits={handleOpenDurangoCredits}
                                installOnOpen={fxInstallOnOpen}
                                onInstallStarted={clearFxInstallOnOpen}
                              />
                            </React.Suspense>
                          )}
                          {provider.id === 'antigravity' && (
                            <React.Suspense fallback={null}>
                              <AntigravityProviderPanel
                              options={optionValues}
                              setOptions={(patch) => setProviderOptions('antigravity', patch)}
                              models={antigravityModels}
                              enabled={providerEnabled}
                              installed={status?.installed !== false}
                              authenticated={authenticated}
                              info={
                                antigravityInfo ??
                                (status
                                  ? {
                                      ok: true,
                                      planTier: antigravityPlanTier,
                                      authMethods: status.authMethods ?? [],
                                      supportsLogout: Boolean(status.supportsLogout),
                                    }
                                  : null)
                              }
                              authenticating={authenticatingProviderId === 'antigravity'}
                              remoteControlEnabled={Boolean(remoteControlSettings?.enabled)}
                              onAuthenticate={(methodId, opts) =>
                                handleAuthenticateProvider('antigravity', methodId, opts)
                              }
                              onRefreshStatus={refreshProviderUpdates}
                              onRefreshInfo={refreshAntigravityInfo}
                            />
                            </React.Suspense>
                          )}
                          {optionDefs.map((option) => {
                            if (option.type === 'boolean') {
                              const checked = optionValues[option.key] === undefined
                                ? option.defaultChecked === true
                                : optionValues[option.key] === true;
                              return (
                                <div key={option.key} className="provider-option">
                                  <span className="provider-option-text">
                                    <span className="provider-option-label">{option.label}</span>
                                    <span className="provider-option-description">{option.description}</span>
                                  </span>
                                  <label className="provider-toggle">
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      aria-label={option.label}
                                      onChange={(event) => {
                                        setProviderOptions(
                                          provider.id as ProviderId,
                                          {
                                            [option.key]: event.target.checked,
                                          } as Partial<ProviderRuntimeOptions>
                                        );
                                      }}
                                    />
                                    <span />
                                  </label>
                                </div>
                              );
                            }

                            const value = optionValues[option.key];
                            if (option.type === 'select') {
                              return (
                                <div key={option.key} className="provider-option">
                                  <span className="provider-option-text">
                                    <span className="provider-option-label">{option.label}</span>
                                    <span className="provider-option-description">{option.description}</span>
                                  </span>
                                  <SelectMenu
                                    label={option.label}
                                    value={typeof value === 'string' ? value : 'inherit'}
                                    options={option.options ?? []}
                                    onChange={(nextValue) => {
                                      setProviderOptions(
                                        provider.id as ProviderId,
                                        {
                                          [option.key]: nextValue,
                                        } as Partial<ProviderRuntimeOptions>
                                      );
                                    }}
                                  />
                                </div>
                              );
                            }

                            if (option.type === 'textarea') {
                              return (
                                <div key={option.key} className="provider-option column">
                                  <span className="provider-option-text">
                                    <span className="provider-option-label">{option.label}</span>
                                    <span className="provider-option-description">{option.description}</span>
                                  </span>
                                  <textarea
                                    className="provider-option-input provider-option-textarea"
                                    placeholder={option.placeholder}
                                    value={typeof value === 'string' ? value : ''}
                                    onChange={(event) => {
                                      setProviderOptions(
                                        provider.id as ProviderId,
                                        {
                                          [option.key]: event.target.value,
                                        } as Partial<ProviderRuntimeOptions>
                                      );
                                    }}
                                  />
                                </div>
                              );
                            }

                            return (
                              <div key={option.key} className="provider-option column">
                                <span className="provider-option-text">
                                  <span className="provider-option-label">{option.label}</span>
                                  <span className="provider-option-description">{option.description}</span>
                                </span>
                                <input
                                  type="text"
                                  className="provider-option-input"
                                  placeholder={option.placeholder}
                                  value={typeof value === 'string' ? value : ''}
                                  onChange={(event) => {
                                    setProviderOptions(
                                      provider.id as ProviderId,
                                      {
                                        [option.key]: event.target.value,
                                      } as Partial<ProviderRuntimeOptions>
                                    );
                                  }}
                                />
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
            </>
          )}

          {settingsTab === 'instructions' && (
            <React.Suspense fallback={null}>
              <InstructionsSetting
                settings={normalizedInstructionsSettings}
                authenticated={accountState.authenticated}
                syncError={instructionSyncError}
                modelGroups={instructionModelGroups}
                onChangeGlobal={setGeneralInstructions}
                onChangeMachine={machineInstructions => useOrionStore.setState(state => ({
                  instructionsSettings: { ...state.instructionsSettings, machineInstructions },
                }))}
                onResolve={(key, useRemote) => useOrionStore.setState(state => ({
                  instructionsSettings: resolveInstructionConflict(state.instructionsSettings, key, useRemote),
                }))}
                onChangeProvider={setProviderInstructions}
                onChangeModel={setModelInstructions}
              />
            </React.Suspense>
          )}

          {settingsTab === 'skills' && (
            <>
              <div className="skills-mcps-subtabs" role="tablist" aria-label="Skills and MCP settings">
                <button
                  type="button"
                  role="tab"
                  aria-selected={skillsAndMcpsSubtab === 'skills'}
                  className={`skills-mcps-subtab ${skillsAndMcpsSubtab === 'skills' ? 'active' : ''}`}
                  onClick={() => setSkillsAndMcpsSubtab('skills')}
                >
                  Skills
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={skillsAndMcpsSubtab === 'mcps'}
                  className={`skills-mcps-subtab ${skillsAndMcpsSubtab === 'mcps' ? 'active' : ''}`}
                  onClick={() => setSkillsAndMcpsSubtab('mcps')}
                >
                  MCPs
                </button>
              </div>
              <React.Suspense fallback={null}>
                {skillsAndMcpsSubtab === 'skills' ? (
                  <SkillsSettings
                    formatBytes={formatBytes}
                    onOpenInEditor={handleOpenSkillInEditor}
                    onDraftSkillWithAgent={onDraftSkillWithAgent}
                  />
                ) : (
                  <McpsSettings />
                )}
              </React.Suspense>
            </>
          )}

          {settingsTab === 'devices' && (
            <React.Suspense fallback={null}>
              <DevicesSettings />
            </React.Suspense>
          )}

          {settingsTab === 'dev-servers' && (
            <React.Suspense fallback={null}>
              <DevServersSettings formatBytes={formatBytes} />
            </React.Suspense>
          )}

          {settingsTab === 'deployments' && (
            <React.Suspense fallback={null}>
              <DeploymentsSettings
                deploymentSettings={deploymentSettings}
                setDeploymentSettings={setDeploymentSettings}
                deploymentCandidateModels={utilityCandidateModels}
                deploymentProviders={utilityProviders}
                resolvedDeploymentModel={resolvedDeploymentModel}
                resolvedDeploymentModelId={resolvedDeploymentModelId}
                deploymentReasoningOptions={deploymentReasoningOptions}
                resolvedDeploymentReasoningEffort={resolvedDeploymentReasoningEffort}
                cloudApp={cloudApp}
                onOpenCloudApp={handleOpenCloudApp}
              />
            </React.Suspense>
          )}

          {settingsTab === 'remote-control' && (
            <React.Suspense fallback={null}>
              <RemoteControlSettings
                remoteControlSettings={remoteControlSettings}
                setRemoteControlSettings={setRemoteControlSettings}
                accountState={accountState}
                formatCheckedTime={formatCheckedTime}
                localAntigravityVersion={
                  providerUpdateState?.providers?.find((provider) => provider.id === 'antigravity')?.currentVersion ??
                  null
                }
                localAntigravityStorageThresholdBytes={antigravityStorageThresholdBytes}
              />
            </React.Suspense>
          )}

          {settingsTab === 'split-view' && (
            <>
              <div className="setting-row">
                <div className="setting-label">
                  <div className="settings-panel-title">Split view</div>
                  <div className="settings-muted">
                    Drag a thread from the sidebar into the main view to open it beside the one already
                    there. Drag the dividers to resize panes.
                  </div>
                </div>
              </div>

              <div className="setting-row">
                <div className="setting-label">
                  <div className="setting-label-title">Large split views</div>
                  <div className="setting-label-desc">
                    Allow up to {MAX_THREAD_PANES} panes instead of six. Each extra pane uses more memory.
                    Turning this off keeps existing and saved views intact.
                  </div>
                </div>
                <label className="provider-toggle">
                  <input
                    type="checkbox"
                    aria-label="Large split views"
                    checked={splitViewSettings?.largeGrid === true}
                    onChange={(e) => setSplitViewSettings({ largeGrid: e.target.checked })}
                  />
                  <span />
                </label>
              </div>

              <div className="setting-row">
                <div className="setting-label">
                  <div className="setting-label-title">Auto-save split views</div>
                  <div className="setting-label-desc">
                    Keep every split you open in the sidebar's Saved views section, so you can come back
                    to it in one click. Off means splits are never recorded — close one and it's gone.
                  </div>
                </div>
                <label className="provider-toggle" title="Auto-save split views">
                  <input
                    type="checkbox"
                    checked={splitViewSettings?.autoSave ?? defaultSplitViewSettings.autoSave}
                    onChange={(e) => setSplitViewSettings({ autoSave: e.target.checked })}
                  />
                  <span />
                </label>
              </div>

              {savedViews.length > 0 && (
                <div className="setting-row setting-row-stacked">
                  <div className="setting-label">
                    <div className="setting-label-title">Saved views</div>
                    <div className="setting-label-desc">
                      Delete one here or from the sidebar. Its threads are untouched either way.
                    </div>
                  </div>
                  <div className="settings-item-list">
                    {savedViews.map((view) => (
                      <div key={view.id} className="settings-item-row">
                        <Columns2 size={13} />
                        <span className="settings-item-name truncate" title={view.name}>
                          {view.name}
                        </span>
                        <span className="settings-item-meta">{view.threadIds.length} threads</span>
                        <button
                          type="button"
                          className="settings-item-action"
                          onClick={() => deleteSavedView(view.id)}
                        >
                          Delete
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {settingsTab === 'computer-use' && (
            <>
              <div className="computer-use-subtabs" role="tablist" aria-label="Computer Use settings">
                <button
                  type="button"
                  role="tab"
                  aria-selected={computerUseSubtab === 'permissions'}
                  className={`computer-use-subtab ${computerUseSubtab === 'permissions' ? 'active' : ''}`}
                  onClick={() => setComputerUseSubtab('permissions')}
                >
                  Permissions
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={computerUseSubtab === 'browser-use'}
                  className={`computer-use-subtab ${computerUseSubtab === 'browser-use' ? 'active' : ''}`}
                  onClick={() => setComputerUseSubtab('browser-use')}
                >
                  Browser use
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={computerUseSubtab === 'desktop-control'}
                  className={`computer-use-subtab ${computerUseSubtab === 'desktop-control' ? 'active' : ''}`}
                  onClick={() => setComputerUseSubtab('desktop-control')}
                >
                  Desktop Control
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={computerUseSubtab === 'snapshot'}
                  className={`computer-use-subtab ${computerUseSubtab === 'snapshot' ? 'active' : ''}`}
                  onClick={() => setComputerUseSubtab('snapshot')}
                >
                  SnapShot
                </button>
              </div>

              {computerUseSubtab === 'desktop-control' && (
                <React.Suspense fallback={null}>
                  <DesktopControlSettingsPanel
                    computerUsePerms={computerUsePerms}
                    computerUseBusyKind={computerUseBusyKind}
                    handleRequestComputerUsePermission={handleRequestComputerUsePermission}
                  />
                </React.Suspense>
              )}

              {computerUseSubtab === 'snapshot' && (
                <React.Suspense fallback={null}>
                  <SnapShotSettingsPanel
                    computerUsePerms={computerUsePerms}
                    computerUseBusyKind={computerUseBusyKind}
                    handleRequestComputerUsePermission={handleRequestComputerUsePermission}
                  />
                </React.Suspense>
              )}

              {computerUseSubtab === 'permissions' &&
                (computerUsePerms && !computerUsePerms.supported ? (
                  <div className="settings-empty-panel">
                    <div className="settings-panel-title">Computer use</div>
                    <div className="settings-muted">
                      Computer use permissions only apply on macOS. Nothing to configure on this platform.
                    </div>
                  </div>
                ) : (
                  <>
                <div className="setting-row">
                  <div className="setting-label">
                    <div className="setting-label-title">macOS permissions</div>
                    <div className="setting-label-desc">
                      Agents that control the mouse, keyboard, and screen (Codex computer use and similar) need Durango Code to
                      hold these macOS permissions. macOS attributes every CLI Durango Code launches — codex, claude, grok,
                      cursor — back to Durango Code, so granting them here covers all providers.
                    </div>
                  </div>
                </div>

                {(
                  [
                    {
                      kind: 'accessibility',
                      title: 'Accessibility',
                      desc: 'Lets agents read app windows and send clicks and keystrokes. After requesting, enable Durango Code in the Accessibility list.',
                      status: computerUsePerms?.accessibility ?? 'not-determined',
                    },
                    {
                      kind: 'screen-recording',
                      title: 'Screen Recording',
                      desc: 'Lets agent screenshots include other apps’ window contents. Without it, captures show only the wallpaper.',
                      status: computerUsePerms?.screenRecording ?? 'not-determined',
                    },
                    {
                      kind: 'automation',
                      title: 'Automation (Apple Events)',
                      desc: 'Lets agents drive apps through AppleScript and System Events. macOS asks once per app an agent controls; the status here reflects the System Events grant.',
                      status: computerUsePerms?.automation ?? 'not-determined',
                    },
                  ] as Array<{
                    kind: OrionComputerUsePermissionKind;
                    title: string;
                    desc: string;
                    status: OrionComputerUsePermissionStatus;
                  }>
                ).map((row) => {
                  const granted = row.status === 'granted';
                  const chip =
                    row.status === 'granted'
                      ? { className: 'authenticated', label: 'Granted' }
                      : row.status === 'denied' || row.status === 'restricted'
                        ? { className: 'unauthenticated', label: 'Not granted' }
                        : row.status === 'not-determined'
                          ? { className: '', label: 'Not requested' }
                          : null;
                  return (
                    <div className="setting-row" key={row.kind}>
                      <div className="setting-label">
                        <div className="setting-label-title">{row.title}</div>
                        <div className="setting-label-desc">{row.desc}</div>
                      </div>
                      <div className="setting-row-actions">
                        {chip && <span className={`provider-status-chip ${chip.className}`}>{chip.label}</span>}
                        <button
                          type="button"
                          className="provider-auth-button"
                          onClick={() => {
                            void handleRequestComputerUsePermission(row.kind);
                          }}
                          disabled={computerUseBusyKind !== null}
                        >
                          <SquareArrowOutUpRight size={13} />
                          {computerUseBusyKind === row.kind
                            ? 'Requesting...'
                            : granted
                              ? 'System Settings'
                              : row.kind === 'automation'
                                ? 'Request access'
                                : 'Grant access'}
                        </button>
                      </div>
                    </div>
                  );
                })}

                <div className="setting-row">
                  <div className="setting-label">
                    <div className="setting-label-title">Apply new grants</div>
                    <div className="setting-label-desc">
                      macOS applies Screen Recording (and sometimes Accessibility) to an already-running app only after
                      it relaunches. Restart Durango Code once you’ve granted access.
                    </div>
                  </div>
                  <button
                    type="button"
                    className="provider-auth-button"
                    onClick={() => {
                      void window.orion?.relaunchApp?.();
                    }}
                  >
                    <RefreshCw size={13} />
                    Relaunch Durango Code
                  </button>
                </div>
                  </>
                ))}

              {computerUseSubtab === 'browser-use' && (
                <>
                  <div className="setting-row">
                    <div className="setting-label">
                      <div className="setting-label-title">Browser use by provider</div>
                      <div className="setting-label-desc">
                        Choose browser access separately for each provider. Every choice but Off includes Durango
                        Code's built-in browser for local dev servers and previews. Choosing your Chrome adds it for
                        anything behind a login, so agents use your signed-in sessions instead of asking you to sign
                        in to the built-in browser. In Read only mode agents can only list and read built-in tabs.
                      </div>
                    </div>
                  </div>

                  <div className="setting-row setting-row-stacked">
                    <div className="setting-label">
                      <div className="setting-label-title">Codex</div>
                      <div className="setting-label-desc">
                        Auto picks one extension per run, preferring Durango. Choose Both Chrome extensions to use
                        Durango and ChatGPT in the same run. Each extension handles its own permissions.
                      </div>
                    </div>
                    <div className="browser-use-mode-options" role="group" aria-label="Codex browser use mode">
                      {(
                        [
                          { value: 'disabled', label: 'Off' },
                          { value: 'builtin', label: 'Built-in only' },
                          { value: 'auto', label: 'Auto' },
                          { value: 'dual', label: 'Both Chrome extensions' },
                          { value: 'durango-chrome', label: 'Your Chrome (Durango Extension) + Built-in' },
                          { value: 'extension', label: 'Your Chrome (ChatGPT ext) + built-in' },
                          { value: 'mcp', label: 'Your Chrome (MCP) + built-in' },
                        ] as Array<{ value: BrowserUseMode; label: string }>
                      ).map((option) => (
                        <button
                          key={option.value}
                          type="button"
                          className={`browser-use-mode-button ${codexBrowserMode === option.value ? 'active' : ''}`}
                          aria-pressed={codexBrowserMode === option.value}
                          onClick={() =>
                            setProviderOptions('codex', {
                              browserUseMode: option.value,
                              browserControl: option.value === 'extension' || option.value === 'mcp',
                              browserAutoConnect: option.value === 'mcp',
                            })
                          }
                        >
                          {option.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {(codexBrowserMode === 'extension' || codexBrowserMode === 'auto' || codexBrowserMode === 'dual') && (
                    <div className="setting-row">
                      <div className="setting-label">
                        <div className="setting-label-title">OpenAI ChatGPT extension setup (Codex only)</div>
                        <div className="setting-label-desc">
                          {codexBrowserMode === 'auto' && (
                            <>{chromeExtensionConnected ? 'Durango Chrome is connected.' : codexBrowserIntegration?.ready
                              ? 'Auto will use ChatGPT for signed-in Chrome.'
                              : 'No connected Durango Chrome extension detected.'} <br /></>
                          )}
                          {codexBrowserIntegration?.detail ?? 'Checking OpenAI’s Codex browser plugin and ChatGPT Chrome extension setup…'}
                        </div>
                      </div>
                      <div className="setting-row-actions">
                        <span
                          className={`provider-status-chip ${
                            codexBrowserIntegration?.ready
                              ? 'authenticated'
                              : codexBrowserIntegration
                                ? 'unauthenticated'
                                : ''
                          }`}
                        >
                          {codexBrowserIntegration?.ready
                            ? 'Setup detected'
                            : codexBrowserIntegration
                              ? 'Setup needed'
                              : 'Checking…'}
                        </span>
                        <button
                          type="button"
                          className="provider-auth-button"
                          onClick={() => {
                            void window.orion.openExternalUrl(CODEX_BROWSER_EXTENSION_URL);
                          }}
                        >
                          <SquareArrowOutUpRight size={13} />
                          {codexBrowserIntegration?.extensionInstalled ? 'View ChatGPT extension' : 'Install ChatGPT extension'}
                        </button>
                      </div>
                    </div>
                  )}

                  {codexBrowserMode === 'mcp' && (
                    <div className="setting-row">
                      <div className="setting-label">
                        <div className="setting-label-title">Codex signed-in Chrome via MCP</div>
                        <div className="setting-label-desc">
                          Durango Code starts chrome-devtools-mcp with <code>--autoConnect</code> so it controls your existing
                          Chrome tabs, logins, and cookies through Chrome’s public debugging server.
                          {chromeDebugStatus !== 'enabled' && (
                            <>
                              <br />
                              One-time setup: click “Set up in Chrome”, turn on “Enable remote debugging”, then quit
                              Chrome fully and reopen it. The server only starts when Chrome launches.
                            </>
                          )}
                        </div>
                      </div>
                      <div className="setting-row-actions">
                        <span
                          className={`provider-status-chip ${
                            chromeDebugStatus === 'enabled'
                              ? 'authenticated'
                              : chromeDebugStatus === 'disabled'
                                ? 'unauthenticated'
                                : ''
                          }`}
                        >
                          {chromeDebugStatus === 'enabled'
                            ? 'Ready'
                            : chromeDebugStatus === 'stale'
                              ? 'Restart Chrome'
                              : chromeDebugStatus === 'unsupported'
                                ? 'Unsupported'
                                : 'Setup needed'}
                        </span>
                        <button
                          type="button"
                          className="provider-auth-button"
                          onClick={() => {
                            void handleOpenChromeDebugSetup();
                          }}
                          disabled={chromeDebugStatus === 'unsupported'}
                        >
                          <SquareArrowOutUpRight size={13} />
                          Set up in Chrome
                        </button>
                      </div>
                    </div>
                  )}

                <React.Suspense fallback={null}>
                  <BuiltinBrowserSettings
                    providerSettings={providerSettings}
                    setProviderOptions={setProviderOptions}
                  />
                </React.Suspense>
                </>
              )}
            </>
          )}

          {settingsTab === 'workspaces' && (
            <React.Suspense fallback={null}>
              <WorkspacesSettings onOpenThread={handleOpenThreadFromSettings} />
            </React.Suspense>
          )}

          {settingsTab === 'usage' && (
            <React.Suspense fallback={null}>
              <UsageSettings onAntigravityStorageStatusChange={publishAntigravityStorageStatus} />
            </React.Suspense>
          )}

          {settingsTab === 'cosmetics' && (
            <>
              <React.Suspense fallback={null}>
                <CustomizationsSettings
                  onCustomizeWithAgent={handleCustomizeWithAgent}
                  onOpenThread={handleOpenThreadFromSettings}
                  hasThread={hasThread}
                />
              </React.Suspense>
              <div className="settings-group-label">Text</div>
              <div className="settings-group">
                <TextSizeSetting />
              </div>
            </>
          )}
          {settingsTab === 'experimental' && (
            <div className="settings-empty-panel">
              <FlaskConical size={22} aria-hidden />
              <div className="settings-panel-title">Nothing experimental right now</div>
              <div className="settings-muted">
                Threads and Bots are both in the sidebar now: switch between them with the tabs under Projects.
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

export default SettingsPage;

// Text size: zooms the whole window, so text, icons and spacing grow together.
const TextSizeSetting: React.FC = () => {
  const uiScale = useOrionStore((state) => state.appearanceSettings?.uiScale ?? defaultAppearanceSettings.uiScale);
  const setAppearanceSettings = useOrionStore((state) => state.setAppearanceSettings);
  return (
    <div className="setting-row">
      <div className="setting-label">
        <div className="setting-label-title">Text size</div>
        <div className="setting-label-desc">Scales the whole window: sidebar, threads, chat and settings.</div>
      </div>
      <div role="radiogroup" aria-label="Text size" className="flex shrink-0 rounded-lg border border-white/10 bg-white/[0.03] p-0.5">
        {UI_SCALE_OPTIONS.map((scale) => (
          <button
            key={scale}
            type="button"
            role="radio"
            aria-checked={uiScale === scale}
            className={`min-w-[52px] rounded-md px-2.5 py-1 text-[12px] font-medium tabular-nums transition-colors ${
              uiScale === scale ? 'bg-white/[0.1] text-neutral-100' : 'text-neutral-400 hover:text-neutral-200'
            }`}
            onClick={() => setAppearanceSettings({ uiScale: scale })}
          >
            {Math.round(scale * 100)}%
          </button>
        ))}
      </div>
    </div>
  );
};

// Optional: add what Durango remembers about the user to agent instructions
// at thread start. Off by default — agents can always pull memory on demand
// with the recall_memory tool.
const DurangoProfileMemorySetting: React.FC<{ authenticated: boolean }> = ({ authenticated }) => {
  const durangoSettings = useOrionStore((state) => state.durangoSettings ?? defaultDurangoSettings);
  const setDurangoSettings = useOrionStore((state) => state.setDurangoSettings);
  return (
    <div className="setting-row">
      <div className="setting-label">
        <div className="setting-label-title">Include my Durango profile in agent instructions</div>
        <div className="setting-label-desc">
          Off by default. When on, each new thread starts with a short summary of what Durango
          remembers about you (preferences, working style, tools), up to about 1,200 characters.
          Agents can always look things up with the recall_memory tool, and you can ask them to
          remember something for Durango Chat.
          {!authenticated && ' Requires signing in to your Durango account.'}
        </div>
      </div>
      <label className="provider-toggle" title="Add your Durango profile to new threads">
        <input
          type="checkbox"
          checked={durangoSettings.includeProfileMemory}
          onChange={(e) => setDurangoSettings({ includeProfileMemory: e.target.checked })}
        />
        <span />
      </label>
    </div>
  );
};
