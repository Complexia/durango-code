export type GitBranchInfo = {
  name: string;
  current: boolean;
  hasUpstream: boolean;
};

export type GitRepoState = {
  ok: boolean;
  isGitRepository?: boolean;
  root?: string;
  originUrl?: string | null;
  sourceProvider?: 'github' | 'orion' | 'other' | 'none';
  githubMirrorUrl?: string | null;
  currentBranch?: string | null;
  detachedHead?: string | null;
  branches: GitBranchInfo[];
  hasUncommittedChanges: boolean;
  ahead?: number;
  behind?: number;
  error?: string;
};

export type AntigravityPlanTier = {
  name: string;
  id?: string | null;
  upgradeUri?: string | null;
};

export type AntigravityTerminalAuthMeta = {
  command?: string;
  args?: string[];
  label?: string;
};

export type AntigravityAuthMethod = {
  id: string;
  name: string;
  description?: string;
  type?: string;
  terminalAuth?: AntigravityTerminalAuthMeta;
};

export type AntigravityEnvironmentInfo = {
  headless: boolean;
  ssh: boolean;
  noDisplay: boolean;
};

export type AntigravityOrchestratorConfig = {
  ok: boolean;
  exists?: boolean;
  path?: string;
  planner: string | null;
  executor: string | null;
  executionMode?: 'default' | 'single-agent' | 'two-phase' | 'unknown';
  singleAgentFastPath: boolean;
  error?: string;
};

export type ProviderAuthProgressEvent = {
  providerId: string;
  attemptId?: string;
  methodId?: string;
  status:
    | 'starting'
    | 'waiting_for_browser'
    | 'waiting_for_code'
    | 'authenticating'
    | 'authenticated'
    | 'cancelled'
    | 'failed';
  message?: string;
  headless?: boolean;
  noDisplay?: boolean;
  ssh?: boolean;
  url?: string;
  error?: string;
  superseded?: boolean;
};

export type DetectedProviderItem = {
  id: string;
  label: string;
  command: string;
  enabled: boolean;
  installed: boolean;
  path?: string | null;
  currentVersion?: string | null;
  packageVersion?: string | null;
  updateRequired?: boolean;
  auth: {
    authenticated: boolean | null;
    status: 'authenticated' | 'unauthenticated' | 'unknown' | 'missing' | 'error';
    label: string;
    detail?: string;
  };
};

export type ProviderDetectionState = {
  checkedAt: string;
  providers: DetectedProviderItem[];
};

export type ProviderUpdateItem = {
  id: string;
  label: string;
  command: string;
  enabled: boolean;
  installed: boolean;
  path?: string | null;
  currentVersion?: string | null;
  latestVersion?: string | null;
  updateAvailable: boolean;
  /** Can't be used as installed: too old to sign in, or it doesn't run. */
  updateRequired?: boolean;
  status: 'available' | 'current' | 'unknown' | 'missing' | 'error';
  auth: {
    authenticated: boolean | null;
    status: 'authenticated' | 'unauthenticated' | 'unknown' | 'missing' | 'error';
    label: string;
    detail?: string;
  };
  planTier?: AntigravityPlanTier | null;
  authMethods?: AntigravityAuthMethod[];
  supportsLogout?: boolean;
  error?: string;
};

export type ProviderUpdateState = {
  checkedAt: string;
  updatesAvailable: number;
  providers: ProviderUpdateItem[];
};

export type ProviderUpdateProgress = {
  operationId: string;
  status: 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled';
  phase: 'checking' | 'starting' | 'updating' | 'downloading' | 'installing' | 'verifying' | 'complete' | 'error' | 'cancelled';
  message: string;
  output: string;
  providerId: string | null;
  providerLabel: string | null;
  current: number;
  total: number;
  percent: number | null;
  updatedAt: string;
};

export type AppUpdateState = {
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'restarting' | 'not-available' | 'error';
  currentVersion: string;
  checkedAt?: string | null;
  availableVersion?: string | null;
  /** What changed in availableVersion, one line per change. */
  releaseNotes?: string[] | null;
  progress?: {
    percent: number;
    transferred: number;
    total: number;
    bytesPerSecond: number;
  } | null;
  error?: string | null;
};

/** This version's release notes, and whether its "What's new" is still due. */
export type WhatsNewState = {
  version: string;
  notes: string[];
  unseen: boolean;
};

export type OrionAccountState = {
  authenticated: boolean;
  user: {
    id: string;
    email?: string | null;
    name?: string | null;
    imageUrl?: string | null;
  } | null;
  expiresAt: string | null;
};

/**
 * Workspace sync engine status pushed from main (sync:state). Null until the
 * first status arrives; the engine is inert while the setting is off.
 */
export type WorkspaceSyncStatus = {
  enabled: boolean;
  authenticated: boolean;
  syncing: boolean;
  lastSyncAt: string | null;
  lastError: string | null;
  backfillDone: boolean;
  counts: {
    projects: number;
    threads: number;
    transcriptsUploaded: number;
    codePushes: number;
  } | null;
  summaryError?: string | null;
};

export type SettingsTab =
  | 'account'
  | 'cloud-sync'
  | 'deployments'
  | 'remote-control'
  | 'general'
  | 'providers'
  | 'instructions'
  | 'skills'
  | 'split-view'
  | 'companion'
  | 'computer-use'
  | 'devices'
  | 'dev-servers'
  | 'workspaces'
  | 'cosmetics'
  | 'usage'
  | 'experimental';
