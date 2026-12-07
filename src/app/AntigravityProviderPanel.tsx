import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FolderOpen, Info, Plus, RefreshCw, RotateCcw, Terminal, X } from 'lucide-react';
import { toast } from 'sonner';
import type { AgentModel } from '../agentCatalog';
import {
  normalizeAntigravityScopeOverrides,
  useOrionStore,
  type AntigravityScopeOverrides,
  type ProviderRuntimeOptions,
} from '../store';
import type {
  AntigravityAuthMethod,
  AntigravityEnvironmentInfo,
  AntigravityOrchestratorConfig,
  AntigravityPlanTier,
} from './appTypes';
import {
  ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES,
  countEffectiveAdditionalDirectories,
  defaultOrchestratorEffortForModel,
  formatOrchestratorWireValue,
  hasAntigravityScopeOverrides,
  normalizeDirectoryForDedupe,
  orchestratorEffortLabel,
  parseOrchestratorSelection,
  resolveAntigravityPreview,
  resolveOrchestratorExecutionMode,
  selectableOrchestratorModels,
  validateAntigravityAgentInput,
  validateAntigravityDirectoryInput,
} from './antigravityOverrides';
import { SelectMenu } from './SelectMenu';

export type AntigravityPanelInfo = {
  ok: boolean;
  planTier: AntigravityPlanTier | null;
  authMethods: AntigravityAuthMethod[];
  supportsLogout: boolean;
  environment?: AntigravityEnvironmentInfo;
  error?: string | null;
  loading?: boolean;
};

type AntigravityProviderPanelProps = {
  options: ProviderRuntimeOptions;
  setOptions: (patch: Partial<ProviderRuntimeOptions>) => void;
  models: AgentModel[];
  enabled: boolean;
  installed: boolean;
  authenticated: boolean;
  info: AntigravityPanelInfo | null;
  authenticating: boolean;
  remoteControlEnabled?: boolean;
  onAuthenticate: (methodId?: string, opts?: { headless?: boolean }) => Promise<void>;
  onRefreshStatus: () => Promise<void>;
  onRefreshInfo: (force?: boolean) => Promise<void>;
};

const ANTIGRAVITY_AUTO_COMPACT_MAX = 10_000_000;
const ANTIGRAVITY_AUTO_COMPACT_MIN_PERCENT = 0.01;
const ANTIGRAVITY_AUTO_COMPACT_MIN_NUMERIC = 0.0001;
const ANTIGRAVITY_AUTO_COMPACT_MIN_TOKENS = 1;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const POSITIVE_DECIMAL_PATTERN = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const AUTO_COMPACT_PERCENT_PATTERN = /^(\d+(?:\.\d+)?|\.\d+)%$/;
const AUTO_COMPACT_SHORTHAND_PATTERN = /^(\d+(?:\.\d+)?|\.\d+)([kKmM])$/;

const formatAutoCompactValue = (value: number | string | null | undefined): string => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim()) return value.trim();
  return '';
};

const isSafeHttpsUrl = (value: string | null | undefined): value is string => {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

export const validateAutoCompactInput = (
  raw: string
): { ok: true; value: number | string | null } | { ok: false; error: string } => {
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    return { ok: false, error: 'Threshold cannot contain control characters.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };

  const percentMatch = AUTO_COMPACT_PERCENT_PATTERN.exec(trimmed);
  if (percentMatch) {
    const pct = Number(percentMatch[1]);
    if (!Number.isFinite(pct) || pct < ANTIGRAVITY_AUTO_COMPACT_MIN_PERCENT || pct > 100) {
      return { ok: false, error: 'Enter a percentage between 0.01% and 100%.' };
    }
    return { ok: true, value: `${pct}%` };
  }

  const shorthandMatch = AUTO_COMPACT_SHORTHAND_PATTERN.exec(trimmed);
  if (shorthandMatch) {
    const num = Number(shorthandMatch[1]);
    const unit = shorthandMatch[2].toUpperCase();
    const resolved = num * (unit === 'K' ? 1_000 : 1_000_000);
    if (
      !Number.isFinite(num) ||
      num < ANTIGRAVITY_AUTO_COMPACT_MIN_NUMERIC ||
      !Number.isFinite(resolved) ||
      resolved < ANTIGRAVITY_AUTO_COMPACT_MIN_TOKENS ||
      resolved > ANTIGRAVITY_AUTO_COMPACT_MAX
    ) {
      return {
        ok: false,
        error: `Enter a token count between ${ANTIGRAVITY_AUTO_COMPACT_MIN_TOKENS} and ${ANTIGRAVITY_AUTO_COMPACT_MAX.toLocaleString('en-US')}.`,
      };
    }
    return { ok: true, value: `${num}${unit}` };
  }

  if (!POSITIVE_DECIMAL_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: 'Enter a percentage (e.g. 80%), token shorthand (e.g. 800K, 0.5M), or number (e.g. 0.8 or 700000).',
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < ANTIGRAVITY_AUTO_COMPACT_MIN_NUMERIC || parsed > ANTIGRAVITY_AUTO_COMPACT_MAX) {
    return {
      ok: false,
      error: `Enter a number between ${ANTIGRAVITY_AUTO_COMPACT_MIN_NUMERIC} and ${ANTIGRAVITY_AUTO_COMPACT_MAX.toLocaleString('en-US')}.`,
    };
  }
  return { ok: true, value: parsed };
};

type ProjectAgentMode = 'inherit' | 'default' | 'custom';

const projectAgentModeFromOverride = (override: AntigravityScopeOverrides | undefined): ProjectAgentMode => {
  if (typeof override?.agent !== 'string') return 'inherit';
  return override.agent.trim() ? 'custom' : 'default';
};

export const AntigravityProviderPanel = ({
  options,
  setOptions,
  models,
  enabled,
  installed,
  authenticated,
  info,
  authenticating,
  remoteControlEnabled = false,
  onAuthenticate,
  onRefreshStatus,
  onRefreshInfo,
}: AntigravityProviderPanelProps) => {
  const planTier = enabled && authenticated ? (info?.planTier ?? null) : null;
  const authMethods = info?.authMethods ?? [];
  const supportsLogout = Boolean(info?.supportsLogout);
  const environment = info?.environment;
  const isHeadlessEnv = Boolean(environment?.headless);
  const infoError = info && info.ok === false ? (info.error || 'Could not load Antigravity ACP details.') : null;
  const infoLoading = Boolean(info?.loading);

  const projects = useOrionStore((state) => state.projects);
  const setProjectAntigravityOverrides = useOrionStore((state) => state.setProjectAntigravityOverrides);

  const preferredDefaultMethodId = useMemo(() => {
    if (isHeadlessEnv) {
      const terminalMethod = authMethods.find(
        (method) => method.id === 'terminal-login' || method.type === 'terminal' || Boolean(method.terminalAuth)
      );
      if (terminalMethod) return terminalMethod.id;
    }
    return authMethods[0]?.id ?? (isHeadlessEnv ? 'terminal-login' : 'oauth-personal');
  }, [authMethods, isHeadlessEnv]);

  const [selectedMethodId, setSelectedMethodId] = useState<string>(preferredDefaultMethodId);
  const [loggingOut, setLoggingOut] = useState(false);

  // Global defaults state
  const [agentDraft, setAgentDraft] = useState<string>(
    typeof options.antigravityAgent === 'string' ? options.antigravityAgent : ''
  );
  const [agentError, setAgentError] = useState<string | null>(null);

  const [dirDraft, setDirDraft] = useState('');
  const [dirError, setDirError] = useState<string | null>(null);

  const [autoCompactDraft, setAutoCompactDraft] = useState<string>(() =>
    formatAutoCompactValue(options.antigravityAutoCompactOverride)
  );
  const [autoCompactError, setAutoCompactError] = useState<string | null>(null);

  // Orchestrator Planner / Executor state (persisted to ~/.gemini/antigravity-cli/settings.json)
  const orchestratorModels = useMemo(() => selectableOrchestratorModels(models), [models]);
  const [orchestratorConfig, setOrchestratorConfig] = useState<AntigravityOrchestratorConfig | null>(null);
  const [orchestratorLoading, setOrchestratorLoading] = useState(false);
  const [orchestratorSaving, setOrchestratorSaving] = useState(false);
  const [orchestratorError, setOrchestratorError] = useState<string | null>(null);

  // Project-level overrides state (mode + draft scoped per selected project ID)
  const [selectedProjectId, setSelectedProjectId] = useState<string>(projects[0]?.id ?? '');
  const [projectAgentMode, setProjectAgentMode] = useState<ProjectAgentMode>(() =>
    projectAgentModeFromOverride(projects[0]?.antigravityOverrides)
  );
  const [projectAgentDraft, setProjectAgentDraft] = useState('');
  const [projectAgentError, setProjectAgentError] = useState<string | null>(null);
  const [projectDirDraft, setProjectDirDraft] = useState('');
  const [projectDirError, setProjectDirError] = useState<string | null>(null);
  const projectAgentInputRef = useRef<HTMLInputElement | null>(null);
  const lastProjectIdRef = useRef<string>(projects[0]?.id ?? '');

  useEffect(() => {
    if (authMethods.length === 0) {
      setSelectedMethodId('');
      return;
    }
    setSelectedMethodId((current) =>
      authMethods.some((method) => method.id === current) ? current : preferredDefaultMethodId
    );
  }, [authMethods, preferredDefaultMethodId]);

  useEffect(() => {
    const persisted = typeof options.antigravityAgent === 'string' ? options.antigravityAgent : '';
    setAgentDraft((current) => (validateAntigravityAgentInput(current).ok ? persisted : current));
  }, [options.antigravityAgent]);

  useEffect(() => {
    const persisted = formatAutoCompactValue(options.antigravityAutoCompactOverride);
    setAutoCompactDraft((current) => {
      const checked = validateAutoCompactInput(current);
      if (!checked.ok) return current;
      return formatAutoCompactValue(checked.value) === persisted ? current : persisted;
    });
  }, [options.antigravityAutoCompactOverride]);

  useEffect(() => {
    if (projects.length === 0) {
      setSelectedProjectId('');
      return;
    }
    setSelectedProjectId((current) =>
      projects.some((project) => project.id === current) ? current : projects[0].id
    );
  }, [projects]);

  const selectedProject = useMemo(
    () => projects.find((project) => project.id === selectedProjectId) ?? null,
    [projects, selectedProjectId]
  );

  useEffect(() => {
    const nextId = selectedProject?.id ?? '';
    const persisted =
      typeof selectedProject?.antigravityOverrides?.agent === 'string'
        ? selectedProject.antigravityOverrides.agent
        : '';
    const derivedMode = projectAgentModeFromOverride(selectedProject?.antigravityOverrides);
    if (lastProjectIdRef.current !== nextId) {
      lastProjectIdRef.current = nextId;
      setProjectAgentMode(derivedMode);
      setProjectAgentDraft(persisted);
      setProjectAgentError(null);
      setProjectDirDraft('');
      setProjectDirError(null);
      return;
    }
    setProjectAgentMode((currentMode) => {
      if (currentMode === 'custom' && derivedMode !== 'default') return 'custom';
      return derivedMode;
    });
    setProjectAgentDraft((currentDraft) => {
      if (!validateAntigravityAgentInput(currentDraft).ok) return currentDraft;
      if (currentDraft.trim() === persisted.trim()) return currentDraft;
      return persisted;
    });
  }, [selectedProject?.id, selectedProject?.antigravityOverrides]);

  const loadOrchestratorConfig = useCallback(async () => {
    const read = window.orion?.getAntigravityOrchestratorConfig;
    if (!read) return;
    setOrchestratorLoading(true);
    try {
      const result = await read();
      setOrchestratorConfig(result);
      setOrchestratorError(result.ok ? null : (result.error ?? 'Could not read Orchestrator settings.'));
    } catch (error) {
      setOrchestratorError(error instanceof Error ? error.message : 'Could not read Orchestrator settings.');
    } finally {
      setOrchestratorLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled || !installed) return;
    void loadOrchestratorConfig();
  }, [enabled, installed, loadOrchestratorConfig]);

  const saveOrchestratorConfig = async (patch: {
    planner?: string | null;
    executor?: string | null;
  }) => {
    const write = window.orion?.setAntigravityOrchestratorConfig;
    if (!write || orchestratorSaving) return;
    setOrchestratorSaving(true);
    setOrchestratorError(null);
    try {
      const result = await write(patch);
      if (result.ok) {
        setOrchestratorConfig({
          ok: true,
          path: result.path,
          planner: result.planner ?? null,
          executor: result.executor ?? null,
          executionMode: result.executionMode,
          singleAgentFastPath: Boolean(result.singleAgentFastPath),
        });
      } else {
        const msg = result.error ?? 'Could not save Orchestrator settings.';
        setOrchestratorError(msg);
        toast.error(msg);
        if (result.conflict) {
          void loadOrchestratorConfig();
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Could not save Orchestrator settings.';
      setOrchestratorError(msg);
      toast.error(msg);
    } finally {
      setOrchestratorSaving(false);
    }
  };

  const plannerSelection = useMemo(
    () => parseOrchestratorSelection(orchestratorConfig?.planner, orchestratorModels),
    [orchestratorConfig?.planner, orchestratorModels]
  );
  const executorSelection = useMemo(
    () => parseOrchestratorSelection(orchestratorConfig?.executor, orchestratorModels),
    [orchestratorConfig?.executor, orchestratorModels]
  );
  const plannerModel = useMemo(
    () => orchestratorModels.find((model) => model.slug === plannerSelection.modelSlug),
    [orchestratorModels, plannerSelection.modelSlug]
  );
  const executorModel = useMemo(
    () => orchestratorModels.find((model) => model.slug === executorSelection.modelSlug),
    [orchestratorModels, executorSelection.modelSlug]
  );
  const orchestratorExecutionMode = useMemo(
    () =>
      resolveOrchestratorExecutionMode(
        orchestratorConfig?.planner,
        orchestratorConfig?.executor,
        orchestratorModels
      ),
    [orchestratorConfig?.planner, orchestratorConfig?.executor, orchestratorModels]
  );
  const hasCustomOrchestrator = Boolean(orchestratorConfig?.planner || orchestratorConfig?.executor);

  const buildOrchestratorModelMenuOptions = (selection: ReturnType<typeof parseOrchestratorSelection>) => [
    { value: '', label: 'Default (Antigravity managed)' },
    ...orchestratorModels.map((model) => ({
      value: model.slug,
      label: model.label,
    })),
    ...(selection.customRaw
      ? [{ value: '__custom__', label: `Custom (${selection.customRaw})` }]
      : []),
  ];

  const handlePlannerModelChange = (nextSlug: string) => {
    if (nextSlug === '__custom__') return;
    if (!nextSlug) {
      void saveOrchestratorConfig({ planner: null });
      return;
    }
    const model = orchestratorModels.find((candidate) => candidate.slug === nextSlug);
    const wireValue = formatOrchestratorWireValue(model, defaultOrchestratorEffortForModel(model));
    void saveOrchestratorConfig({ planner: wireValue });
  };

  const handlePlannerEffortChange = (nextEffort: string) => {
    const wireValue = formatOrchestratorWireValue(plannerModel, nextEffort);
    void saveOrchestratorConfig({ planner: wireValue });
  };

  const handleExecutorModelChange = (nextSlug: string) => {
    if (nextSlug === '__custom__') return;
    if (!nextSlug) {
      void saveOrchestratorConfig({ executor: null });
      return;
    }
    const model = orchestratorModels.find((candidate) => candidate.slug === nextSlug);
    const wireValue = formatOrchestratorWireValue(model, defaultOrchestratorEffortForModel(model));
    void saveOrchestratorConfig({ executor: wireValue });
  };

  const handleExecutorEffortChange = (nextEffort: string) => {
    const wireValue = formatOrchestratorWireValue(executorModel, nextEffort);
    void saveOrchestratorConfig({ executor: wireValue });
  };

  const activeMethod = authMethods.find((method) => method.id === selectedMethodId) ?? authMethods[0] ?? null;
  const additionalDirs = Array.isArray(options.antigravityAdditionalDirectories)
    ? options.antigravityAdditionalDirectories
    : [];

  const handleLogout = async () => {
    if (!window.orion?.logoutProvider || loggingOut) return;
    setLoggingOut(true);
    try {
      const result = await window.orion.logoutProvider('antigravity');
      if (result.ok) {
        toast.success('Signed out of Antigravity');
        await Promise.all([onRefreshStatus(), onRefreshInfo(true)]);
      } else {
        toast.error(result.error ?? 'Could not sign out of Antigravity');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not sign out of Antigravity');
    } finally {
      setLoggingOut(false);
    }
  };

  const handleAgentChange = (raw: string) => {
    setAgentDraft(raw);
    const checked = validateAntigravityAgentInput(raw);
    if (!checked.ok) {
      setAgentError(checked.error);
      return;
    }
    setAgentError(null);
    setOptions({ antigravityAgent: checked.value });
  };

  const addDirectory = (rawPath: string) => {
    const checked = validateAntigravityDirectoryInput(rawPath);
    if (!checked.ok) {
      setDirError(checked.error);
      return;
    }
    const candidateKey = normalizeDirectoryForDedupe(checked.value);
    if (additionalDirs.some((dir) => normalizeDirectoryForDedupe(dir) === candidateKey)) {
      setDirError(null);
      setDirDraft('');
      return;
    }
    const nextCount = countEffectiveAdditionalDirectories({
      localDirs: additionalDirs,
      candidate: checked.value,
    });
    if (nextCount > ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES) {
      setDirError(`At most ${ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES} additional directories are allowed.`);
      return;
    }
    setDirError(null);
    setOptions({ antigravityAdditionalDirectories: [...additionalDirs, checked.value] });
    setDirDraft('');
  };

  const removeDirectory = (target: string) => {
    setOptions({
      antigravityAdditionalDirectories: additionalDirs.filter((dir) => dir !== target),
    });
  };

  const browseDirectory = async () => {
    const picked = await window.orion?.openDirectory?.().catch(() => null);
    if (typeof picked === 'string' && picked.trim()) {
      addDirectory(picked);
    }
  };

  const handleAutoCompactChange = (raw: string) => {
    setAutoCompactDraft(raw);
    const checked = validateAutoCompactInput(raw);
    if (!checked.ok) {
      setAutoCompactError(checked.error);
      return;
    }
    setAutoCompactError(null);
    setOptions({ antigravityAutoCompactOverride: checked.value });
  };

  // Project-level override helpers
  const selectedProjectOverrides = selectedProject?.antigravityOverrides;
  const projectLocalDirs = Array.isArray(selectedProjectOverrides?.additionalDirectories)
    ? selectedProjectOverrides.additionalDirectories
    : [];
  const projectReplaceInherited = selectedProjectOverrides?.replaceAdditionalDirectories === true;
  const projectPreview = useMemo(
    () =>
      resolveAntigravityPreview({
        globalOptions: options,
        projectOverrides: selectedProjectOverrides,
        scope: 'project',
      }),
    [options, selectedProjectOverrides]
  );

  const commitProjectOverrides = (patch: Partial<AntigravityScopeOverrides> & { clearAgent?: boolean }) => {
    if (!selectedProject) return;
    const base: AntigravityScopeOverrides = { ...(selectedProjectOverrides ?? {}) };
    if (patch.clearAgent) {
      delete base.agent;
    } else if ('agent' in patch) {
      base.agent = patch.agent;
    }
    if ('additionalDirectories' in patch) {
      base.additionalDirectories = patch.additionalDirectories;
    }
    if ('replaceAdditionalDirectories' in patch) {
      base.replaceAdditionalDirectories = patch.replaceAdditionalDirectories;
    }
    setProjectAntigravityOverrides(selectedProject.id, normalizeAntigravityScopeOverrides(base));
  };

  const handleProjectAgentModeChange = (nextMode: string) => {
    setProjectAgentError(null);
    if (nextMode === 'inherit') {
      setProjectAgentMode('inherit');
      setProjectAgentDraft('');
      commitProjectOverrides({ clearAgent: true });
    } else if (nextMode === 'default') {
      setProjectAgentMode('default');
      setProjectAgentDraft('');
      commitProjectOverrides({ agent: '' });
    } else if (nextMode === 'custom') {
      setProjectAgentMode('custom');
      const seed = projectAgentDraft.trim() || projectPreview.inheritedAgent || '';
      setProjectAgentDraft(seed);
      // Only commit immediately when a non-empty agent name already exists;
      // never prematurely commit `agent: ''` (which means "Default (no agent)").
      if (seed) {
        commitProjectOverrides({ agent: seed });
      }
      requestAnimationFrame(() => projectAgentInputRef.current?.focus());
    }
  };

  const handleProjectAgentChange = (raw: string) => {
    setProjectAgentDraft(raw);
    const checked = validateAntigravityAgentInput(raw);
    if (!checked.ok) {
      setProjectAgentError(checked.error);
      return;
    }
    setProjectAgentError(null);
    if (checked.value) {
      commitProjectOverrides({ agent: checked.value });
    } else if (typeof selectedProjectOverrides?.agent === 'string' && selectedProjectOverrides.agent.trim()) {
      // Keep the editor in 'custom' mode while clearing the previously saved custom name.
      commitProjectOverrides({ clearAgent: true });
    }
  };

  const addProjectDirectory = (rawPath: string) => {
    const checked = validateAntigravityDirectoryInput(rawPath);
    if (!checked.ok) {
      setProjectDirError(checked.error);
      return;
    }
    const candidateKey = normalizeDirectoryForDedupe(checked.value);
    if (projectLocalDirs.some((dir) => normalizeDirectoryForDedupe(dir) === candidateKey)) {
      setProjectDirError(null);
      setProjectDirDraft('');
      return;
    }
    const nextEffectiveCount = countEffectiveAdditionalDirectories({
      inheritedDirs: projectPreview.inheritedDirs.map((entry) => entry.path),
      localDirs: projectLocalDirs,
      replaceInherited: projectReplaceInherited,
      candidate: checked.value,
    });
    if (nextEffectiveCount > ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES) {
      setProjectDirError(`At most ${ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES} additional directories are allowed.`);
      return;
    }
    setProjectDirError(null);
    commitProjectOverrides({ additionalDirectories: [...projectLocalDirs, checked.value] });
    setProjectDirDraft('');
  };

  const removeProjectDirectory = (target: string) => {
    commitProjectOverrides({
      additionalDirectories: projectLocalDirs.filter((dir) => dir !== target),
    });
  };

  const browseProjectDirectory = async () => {
    const picked = await window.orion?.openDirectory?.().catch(() => null);
    if (typeof picked === 'string' && picked.trim()) {
      addProjectDirectory(picked);
    }
  };

  const upgradeUri = isSafeHttpsUrl(planTier?.upgradeUri) ? planTier.upgradeUri : null;
  const hasTerminalAuthMethod = authMethods.some(
    (method) => method.id === 'terminal-login' || method.type === 'terminal' || Boolean(method.terminalAuth)
  );

  return (
    <>
      {enabled && installed && (
        <>
          {planTier?.name && (
            <div className="provider-option">
              <span className="provider-option-text">
                <span className="provider-option-label">Plan</span>
                <span className="provider-option-description">
                  Reported by Antigravity for your active sign-in.
                </span>
              </span>
              <div className="flex items-center gap-2">
                <span className="usage-pill">{planTier.name}</span>
                {upgradeUri && (
                  <button
                    type="button"
                    className="provider-auth-button compact"
                    onClick={() => void window.orion?.openExternalUrl?.(upgradeUri)}
                  >
                    Upgrade
                  </button>
                )}
              </div>
            </div>
          )}

          {infoError && (
            <div className="provider-option">
              <span className="provider-option-text">
                <span className="provider-option-label">Antigravity ACP status</span>
                <span className="provider-option-description text-[var(--danger)]">{infoError}</span>
              </span>
              <button
                type="button"
                className="provider-auth-button compact"
                disabled={infoLoading}
                onClick={() => void onRefreshInfo(true)}
              >
                <RefreshCw size={12} className={infoLoading ? 'spinning' : ''} />
                Retry
              </button>
            </div>
          )}

          {(authMethods.length > 0 || (authenticated && supportsLogout) || (info?.ok && authMethods.length === 0)) && (
            <div className="provider-option column">
              <div className="flex w-full flex-wrap items-start justify-between gap-3">
                <span className="provider-option-text">
                  <span className="provider-option-label flex items-center gap-2">
                    Authentication
                    {isHeadlessEnv && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-px text-[10.5px] font-medium text-[var(--text-secondary)]">
                        <Terminal size={10} />
                        {environment?.ssh ? 'SSH / Remote' : 'Headless'}
                      </span>
                    )}
                  </span>
                  <span className="provider-option-description">
                    {activeMethod?.description ||
                      (info?.ok && authMethods.length === 0
                        ? 'This Antigravity installation advertised no ACP authentication methods.'
                        : 'Sign in with an Antigravity ACP authentication method or sign out of the active session.')}
                  </span>
                </span>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {authMethods.length > 0 && (
                    <>
                      <SelectMenu
                        label="Antigravity authentication method"
                        value={selectedMethodId}
                        options={authMethods.map((method) => ({
                          value: method.id,
                          label: method.terminalAuth?.label || method.name,
                        }))}
                        onChange={setSelectedMethodId}
                      />
                      <button
                        type="button"
                        className="provider-auth-button compact"
                        disabled={authenticating || loggingOut}
                        onClick={() =>
                          void onAuthenticate(selectedMethodId, {
                            headless:
                              isHeadlessEnv ||
                              selectedMethodId === 'terminal-login' ||
                              activeMethod?.type === 'terminal' ||
                              Boolean(activeMethod?.terminalAuth),
                          })
                        }
                      >
                        {authenticating ? 'Signing in…' : authenticated ? 'Switch' : 'Sign in'}
                      </button>
                    </>
                  )}
                  {(!hasTerminalAuthMethod || isHeadlessEnv) && (
                    <button
                      type="button"
                      className="provider-auth-button compact"
                      disabled={authenticating || loggingOut}
                      title="Copy the Google sign-in link and paste the verification code (works over SSH or without a local browser)"
                      onClick={() => void onAuthenticate('terminal-login', { headless: true })}
                    >
                      <Terminal size={12} />
                      Terminal Sign-In
                    </button>
                  )}
                  {authenticated && supportsLogout && (
                    <button
                      type="button"
                      className="provider-auth-button compact"
                      disabled={authenticating || loggingOut}
                      onClick={() => void handleLogout()}
                    >
                      {loggingOut ? 'Signing out…' : 'Sign out'}
                    </button>
                  )}
                </div>
              </div>
              {(isHeadlessEnv || remoteControlEnabled) && (
                <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)]/60 px-2.5 py-1.5 text-[11.5px] text-[var(--text-secondary)]">
                  {isHeadlessEnv ? (
                    <>
                      Headless / SSH host detected. <strong>Terminal Sign-In</strong> authenticates{' '}
                      <strong>this machine</strong>: copy the Google login link into your local browser and paste
                      the verification code back here.
                      {remoteControlEnabled && (
                        <>
                          {' '}
                          To sign in on a separate paired remote host, run <code>agy acp --login</code> on that
                          remote host.
                        </>
                      )}
                    </>
                  ) : (
                    <>
                      Sign-in here authenticates <strong>this machine</strong>. To authenticate a separate paired
                      remote host, run <code>agy acp --login</code> directly on that remote host.
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Orchestrator Planner & Executor selector (saved to ~/.gemini/antigravity-cli/settings.json) */}
          <div className="provider-option column" data-testid="antigravity-orchestrator-config">
            <div className="flex w-full items-start justify-between gap-2">
              <span className="provider-option-text">
                <span className="provider-option-label">Orchestrator Planner &amp; Executor</span>
                <span className="provider-option-description">
                  Configure the Planner and Executor models used by Antigravity&apos;s Orchestrator (`settings.json`).
                </span>
              </span>
              {hasCustomOrchestrator && (
                <button
                  type="button"
                  className="provider-auth-button compact"
                  disabled={orchestratorSaving || orchestratorLoading}
                  onClick={() => void saveOrchestratorConfig({ planner: null, executor: null })}
                >
                  <RotateCcw size={12} />
                  Reset
                </button>
              )}
            </div>

            <div className="flex w-full flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)]/50 px-3 py-2">
                <div className="min-w-0">
                  <div className="text-[12px] font-medium text-[var(--text-primary)]">Planner</div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    Plans architecture, delegates steps, and reviews progress.
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <SelectMenu
                    label="Orchestrator planner model"
                    value={plannerSelection.modelSlug}
                    disabled={orchestratorSaving || orchestratorLoading}
                    options={buildOrchestratorModelMenuOptions(plannerSelection)}
                    onChange={handlePlannerModelChange}
                  />
                  {plannerModel?.reasoningEfforts && plannerModel.reasoningEfforts.length > 0 && (
                    <SelectMenu
                      label="Orchestrator planner thinking effort"
                      value={plannerSelection.effort ?? defaultOrchestratorEffortForModel(plannerModel)}
                      disabled={orchestratorSaving || orchestratorLoading}
                      options={plannerModel.reasoningEfforts.map((effort) => ({
                        value: effort,
                        label: orchestratorEffortLabel(effort),
                      }))}
                      onChange={handlePlannerEffortChange}
                    />
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)]/50 px-3 py-2">
                <div className="min-w-0">
                  <div className="text-[12px] font-medium text-[var(--text-primary)]">Executor</div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    Implements file changes, runs commands, and executes the plan.
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <SelectMenu
                    label="Orchestrator executor model"
                    value={executorSelection.modelSlug}
                    disabled={orchestratorSaving || orchestratorLoading}
                    options={buildOrchestratorModelMenuOptions(executorSelection)}
                    onChange={handleExecutorModelChange}
                  />
                  {executorModel?.reasoningEfforts && executorModel.reasoningEfforts.length > 0 && (
                    <SelectMenu
                      label="Orchestrator executor thinking effort"
                      value={executorSelection.effort ?? defaultOrchestratorEffortForModel(executorModel)}
                      disabled={orchestratorSaving || orchestratorLoading}
                      options={executorModel.reasoningEfforts.map((effort) => ({
                        value: effort,
                        label: orchestratorEffortLabel(effort),
                      }))}
                      onChange={handleExecutorEffortChange}
                    />
                  )}
                </div>
              </div>
            </div>

            {orchestratorExecutionMode === 'single-agent' ? (
              <div
                className="flex items-start gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)]/70 px-2.5 py-2 text-[11.5px] text-[var(--text-secondary)]"
                data-testid="antigravity-orchestrator-fast-path"
                role="status"
              >
                <Info size={13} className="mt-0.5 shrink-0 text-[var(--accent)]" />
                <div>
                  <span className="mr-1.5 inline-flex rounded-full bg-[var(--accent-soft)] px-1.5 py-px text-[10.5px] font-semibold text-[var(--accent)]">
                    Single-agent fast path
                  </span>
                  Planner and Executor match (same model and thinking effort) — Antigravity runs single-agent
                  directly on that model. Pick distinct models or distinct effort levels to run two-phase
                  plan-and-execute.
                </div>
              </div>
            ) : orchestratorExecutionMode === 'two-phase' ? (
              <div
                className="flex items-start gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)]/50 px-2.5 py-2 text-[11.5px] text-[var(--text-muted)]"
                data-testid="antigravity-orchestrator-two-phase"
                role="status"
              >
                <Info size={13} className="mt-0.5 shrink-0" />
                <div>
                  <span className="mr-1.5 inline-flex rounded-full bg-[var(--bg-hover)] px-1.5 py-px text-[10.5px] font-medium text-[var(--text-secondary)]">
                    Two-phase plan &amp; execute
                  </span>
                  Planner and Executor differ (or use distinct effort levels of the same model family) — Antigravity
                  runs two-phase plan-and-execute.
                </div>
              </div>
            ) : orchestratorExecutionMode === 'unknown' ? (
              <div
                className="flex items-start gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)]/50 px-2.5 py-2 text-[11.5px] text-[var(--text-muted)]"
                data-testid="antigravity-orchestrator-partial"
                role="status"
              >
                <Info size={13} className="mt-0.5 shrink-0" />
                <div>
                  <span className="mr-1.5 inline-flex rounded-full bg-[var(--bg-hover)] px-1.5 py-px text-[10.5px] font-medium text-[var(--text-secondary)]">
                    Partially customized (other role managed by Antigravity)
                  </span>
                  Only one role is explicitly set while the other uses Antigravity&apos;s managed default. Set both
                  roles explicitly to guarantee single-agent fast path or two-phase plan-and-execute.
                </div>
              </div>
            ) : null}

            {orchestratorError && (
              <span className="text-[11.5px] text-[var(--danger)]" role="alert">
                {orchestratorError}
              </span>
            )}
          </div>
        </>
      )}

      <div className="provider-option">
        <span className="provider-option-text">
          <span className="provider-option-label">Sandbox</span>
          <span className="provider-option-description">
            Run Antigravity in a sandbox with terminal restrictions enabled (`--sandbox`).
          </span>
        </span>
        <label className="provider-toggle">
          <input
            type="checkbox"
            checked={options.antigravitySandbox === true}
            onChange={(event) => setOptions({ antigravitySandbox: event.target.checked })}
          />
          <span />
        </label>
      </div>

      <div className="provider-option column">
        <span className="provider-option-text">
          <span className="provider-option-label">Agent (global default)</span>
          <span className="provider-option-description">
            Optional named Antigravity agent for ACP sessions (`--agent`). Can be overridden per project below or per
            thread in the composer.
          </span>
        </span>
        <input
          type="text"
          className="provider-option-input"
          placeholder="Default agent"
          aria-invalid={agentError ? true : undefined}
          value={agentDraft}
          onChange={(event) => handleAgentChange(event.target.value)}
        />
        {agentError && (
          <span className="text-[11.5px] text-[var(--danger)]" role="alert">
            {agentError}
          </span>
        )}
      </div>

      <div className="provider-option column">
        <span className="provider-option-text">
          <span className="provider-option-label">Additional directories (global default)</span>
          <span className="provider-option-description">
            Extra directories granted to Antigravity workspaces (`--add-dir` &amp; ACP `additionalDirectories`).
            Projects and threads inherit and can extend or override these.
          </span>
        </span>
        {additionalDirs.length > 0 && (
          <div className="flex flex-col gap-1.5">
            {additionalDirs.map((dir) => (
              <div
                key={dir}
                className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2.5 py-1.5"
              >
                <span className="min-w-0 truncate font-mono text-[12px] text-[var(--text-primary)]" title={dir}>
                  {dir}
                </span>
                <button
                  type="button"
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  title={`Remove ${dir}`}
                  aria-label={`Remove ${dir}`}
                  onClick={() => removeDirectory(dir)}
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="flex w-full items-center gap-2">
          <input
            type="text"
            className="provider-option-input min-w-0 flex-1"
            placeholder="/path/to/directory"
            aria-invalid={dirError ? true : undefined}
            value={dirDraft}
            onChange={(event) => {
              setDirDraft(event.target.value);
              if (dirError) setDirError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                addDirectory(dirDraft);
              }
            }}
          />
          <button
            type="button"
            className="provider-auth-button compact"
            disabled={!dirDraft.trim()}
            onClick={() => addDirectory(dirDraft)}
          >
            <Plus size={12} />
            Add
          </button>
          <button
            type="button"
            className="provider-auth-button compact"
            onClick={() => void browseDirectory()}
          >
            <FolderOpen size={12} />
            Browse
          </button>
        </div>
        {dirError && (
          <span className="text-[11.5px] text-[var(--danger)]" role="alert">
            {dirError}
          </span>
        )}
      </div>

      {/* Per-project overrides */}
      {projects.length > 0 && (
        <div className="provider-option column" data-testid="antigravity-project-overrides">
          <div className="flex w-full flex-wrap items-start justify-between gap-2">
            <span className="provider-option-text">
              <span className="provider-option-label">Project overrides</span>
              <span className="provider-option-description">
                Layer project-specific `--agent` and `--add-dir` settings over the global defaults above.
              </span>
            </span>
            <div className="flex items-center gap-2">
              <SelectMenu
                label="Select project for Antigravity overrides"
                value={selectedProjectId}
                options={projects.map((project) => ({
                  value: project.id,
                  label: hasAntigravityScopeOverrides(project.antigravityOverrides)
                    ? `${project.name} (custom)`
                    : project.name,
                }))}
                onChange={setSelectedProjectId}
              />
              {selectedProject && hasAntigravityScopeOverrides(selectedProjectOverrides) && (
                <button
                  type="button"
                  className="provider-auth-button compact"
                  onClick={() => {
                    setProjectAntigravityOverrides(selectedProject.id, undefined);
                    setProjectAgentMode('inherit');
                    setProjectAgentDraft('');
                    setProjectAgentError(null);
                    setProjectDirDraft('');
                    setProjectDirError(null);
                  }}
                >
                  <RotateCcw size={12} />
                  Reset
                </button>
              )}
            </div>
          </div>

          {selectedProject && (
            <div className="flex w-full flex-col gap-3 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)]/40 p-3">
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[12px] font-medium text-[var(--text-primary)]">
                    Project agent (`--agent`)
                  </span>
                  <SelectMenu
                    label="Project Antigravity agent override"
                    value={projectAgentMode}
                    options={[
                      {
                        value: 'inherit',
                        label: projectPreview.inheritedAgent
                          ? `Inherit global (${projectPreview.inheritedAgent})`
                          : 'Inherit global (Default agent)',
                      },
                      { value: 'default', label: 'Default agent (none)' },
                      { value: 'custom', label: 'Custom agent…' },
                    ]}
                    onChange={handleProjectAgentModeChange}
                  />
                </div>
                {projectAgentMode === 'custom' && (
                  <>
                    <input
                      ref={projectAgentInputRef}
                      type="text"
                      className="provider-option-input"
                      placeholder="Project agent name"
                      aria-label="Project custom Antigravity agent name"
                      aria-invalid={projectAgentError ? true : undefined}
                      value={projectAgentDraft}
                      onChange={(event) => handleProjectAgentChange(event.target.value)}
                    />
                    {projectAgentError && (
                      <span className="text-[11.5px] text-[var(--danger)]" role="alert">
                        {projectAgentError}
                      </span>
                    )}
                  </>
                )}
              </div>

              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[12px] font-medium text-[var(--text-primary)]">
                    Project additional directories (`--add-dir`)
                  </span>
                  {projectPreview.inheritedDirs.length > 0 && (
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
                      <input
                        type="checkbox"
                        checked={projectReplaceInherited}
                        onChange={(event) =>
                          commitProjectOverrides({ replaceAdditionalDirectories: event.target.checked })
                        }
                        className="h-3.5 w-3.5 accent-[var(--accent)]"
                      />
                      <span>Replace inherited global directories</span>
                    </label>
                  )}
                </div>

                {!projectReplaceInherited && projectPreview.inheritedDirs.length > 0 && (
                  <div className="flex flex-col gap-1">
                    {projectPreview.inheritedDirs.map((entry) => (
                      <div
                        key={`proj-inherited:${entry.path}`}
                        className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)]/60 px-2.5 py-1 text-[11.5px] text-[var(--text-muted)]"
                      >
                        <span className="min-w-0 truncate font-mono" title={entry.path}>
                          {entry.path}
                        </span>
                        <span className="shrink-0 rounded bg-[var(--bg-hover)] px-1.5 py-px text-[10px]">
                          Inherited
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {projectLocalDirs.length > 0 && (
                  <div className="flex flex-col gap-1">
                    {projectLocalDirs.map((dir) => (
                      <div
                        key={`proj-local:${dir}`}
                        className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2.5 py-1.5"
                      >
                        <span className="min-w-0 truncate font-mono text-[12px] text-[var(--text-primary)]" title={dir}>
                          {dir}
                        </span>
                        <button
                          type="button"
                          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          title={`Remove ${dir}`}
                          aria-label={`Remove ${dir}`}
                          onClick={() => removeProjectDirectory(dir)}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="flex w-full items-center gap-2">
                  <input
                    type="text"
                    className="provider-option-input min-w-0 flex-1"
                    placeholder="/path/to/project/extra-dir"
                    aria-label="Add project Antigravity directory"
                    aria-invalid={projectDirError ? true : undefined}
                    value={projectDirDraft}
                    onChange={(event) => {
                      setProjectDirDraft(event.target.value);
                      if (projectDirError) setProjectDirError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        addProjectDirectory(projectDirDraft);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="provider-auth-button compact"
                    disabled={!projectDirDraft.trim()}
                    onClick={() => addProjectDirectory(projectDirDraft)}
                  >
                    <Plus size={12} />
                    Add
                  </button>
                  <button
                    type="button"
                    className="provider-auth-button compact"
                    onClick={() => void browseProjectDirectory()}
                  >
                    <FolderOpen size={12} />
                    Browse
                  </button>
                </div>
                {projectDirError && (
                  <span className="text-[11.5px] text-[var(--danger)]" role="alert">
                    {projectDirError}
                  </span>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="provider-option column">
        <span className="provider-option-text">
          <span className="provider-option-label">Auto-compact threshold</span>
          <span className="provider-option-description">
            Optional override for `AGY_CLI_AUTO_COMPACT_OVERRIDE` (e.g. 80%, 800K, 0.5M, or 700000). Leave blank to use
            Antigravity&apos;s default.
          </span>
        </span>
        <input
          type="text"
          className="provider-option-input"
          placeholder="Default (e.g. 80%, 800K, 0.5M, or 700000)"
          aria-invalid={autoCompactError ? true : undefined}
          value={autoCompactDraft}
          onChange={(event) => handleAutoCompactChange(event.target.value)}
        />
        {autoCompactError && (
          <span className="text-[11.5px] text-[var(--danger)]" role="alert">
            {autoCompactError}
          </span>
        )}
      </div>
    </>
  );
};
