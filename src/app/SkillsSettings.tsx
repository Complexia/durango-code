import React from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  Download,
  Eye,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  GitCompare,
  Globe,
  Info,
  Laptop,
  Layers,
  Link2,
  Plus,
  RefreshCw,
  Search,
  Server,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useOrionStore } from '../store';
import { AntigravityBrandIcon, ClaudeBrandIcon, CodexBrandIcon } from '../providerIcons';
import { SelectMenu } from './SelectMenu';
import {
  ALL_PROVIDERS_SELECTION,
  SkillProviderDropdown,
  summarizeProviderSelection,
  type SkillProviderSelection,
} from './SkillProviderDropdown';
import { SkillDrawer } from './SkillDrawer';
import { SkillCreateModal } from './SkillCreateModal';
import { SkillImportUrlModal } from './SkillImportUrlModal';
import type {
  RemoteControlState,
  RemoteMachineEntry,
  SkillConflictDiffResult,
  SkillConflictEntry,
  SkillDiagnostic,
  SkillEntry,
  SkillImportResult,
  SkillProviderId,
  SkillScope,
} from '../types';

export type SkillsSettingsProps = {
  formatBytes: (bytes: number | null | undefined) => string;
  onOpenInEditor: (skill: {
    path: string;
    skillFile?: string | null;
    name: string;
    readOnly?: boolean;
    readOnlyReason?: string;
  }) => void;
  onDraftSkillWithAgent?: (input: {
    name?: string;
    description?: string;
    scope: SkillScope;
    projectDir: string | null;
    providers: Record<SkillProviderId, boolean>;
  }) => void;
};

type ScopeFilter = 'all' | 'user' | 'project';
type ProviderFilter = 'all' | 'global' | SkillProviderId;

const SKILL_PROVIDER_LABELS: Record<SkillProviderId, string> = {
  claude: 'Claude',
  antigravity: 'Antigravity',
  codex: 'Codex',
};

const shortenHomePath = (inputPath: string | null | undefined, homeDir?: string | null): string => {
  if (!inputPath) return '';
  if (homeDir) {
    const trimmedHome = homeDir.replace(/[\\/]+$/, '');
    if (trimmedHome) {
      if (inputPath === trimmedHome) return '~';
      if (inputPath.startsWith(`${trimmedHome}/`) || inputPath.startsWith(`${trimmedHome}\\`)) {
        return `~${inputPath.slice(trimmedHome.length)}`;
      }
    }
  }
  return inputPath.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
};

const formatPromptTokens = (tokens: number): string => {
  if (tokens >= 1000) {
    return `~${(tokens / 1000).toFixed(tokens >= 10000 ? 0 : 1)}k`;
  }
  return `~${tokens}`;
};

const formatSkillPathTooltip = (skill: SkillEntry, homeDir?: string | null) => {
  const locations = skill.locations;
  if (!Array.isArray(locations) || locations.length === 0) return shortenHomePath(skill.path, homeDir);
  const lines = locations.map((loc) => {
    const suffix = loc.isSymlink ? ' (symlink)' : '';
    const state = loc.enabled ? '' : ' [inactive]';
    return `${shortenHomePath(loc.path, homeDir)}${suffix}${state}`;
  });
  if (skill.isExternalSymlink && skill.canonicalPath) {
    lines.push(`Target: ${shortenHomePath(skill.canonicalPath, homeDir)}`);
  }
  return lines.join('\n');
};

const isProviderEnabled = (skill: SkillEntry, provider: SkillProviderId) => {
  if (skill.providerStates?.[provider]) {
    return skill.providerStates[provider].enabled;
  }
  if (skill.locations?.length) {
    return skill.locations.some(
      (loc) => (loc.providers ?? [loc.provider]).includes(provider) && loc.enabled
    );
  }
  return Boolean(skill.enabled && skill.providers?.includes(provider));
};

const getSkillProviderSelection = (skill: SkillEntry): SkillProviderSelection => ({
  claude: isProviderEnabled(skill, 'claude'),
  antigravity: isProviderEnabled(skill, 'antigravity'),
  codex: isProviderEnabled(skill, 'codex'),
});

const isGlobalSkill = (skill: SkillEntry) => {
  const sel = getSkillProviderSelection(skill);
  return sel.claude && sel.antigravity && sel.codex;
};

const getShadowedProviders = (skill: SkillEntry): SkillProviderId[] => [
  ...new Set((skill.shadowedBy ?? []).map((ref) => ref.provider)),
];

const getWorstDiagnosticLevel = (diagnostics: SkillDiagnostic[]): SkillDiagnostic['level'] => {
  if (diagnostics.some((d) => d.level === 'error')) return 'error';
  if (diagnostics.some((d) => d.level === 'warning')) return 'warning';
  return 'info';
};

const getConflictSummaryBadge = (skill: SkillEntry, homeDir?: string | null) => {
  const shadowedBy = skill.shadowedBy ?? [];
  const shadows = skill.shadows ?? [];
  const conflicts = skill.conflicts ?? [];
  const divergent = conflicts.filter((entry) => entry.kind === 'divergent');

  if (shadowedBy.length > 0) {
    const providers = [...new Set(shadowedBy.map((ref) => SKILL_PROVIDER_LABELS[ref.provider]))];
    return {
      tone: 'warning' as const,
      icon: 'warning' as const,
      label: providers.length === 1 ? `Shadowed · ${providers[0]}` : `Shadowed (${providers.length})`,
      tooltip: shadowedBy.map((ref) => `${ref.reason} (${shortenHomePath(ref.path, homeDir)})`).join('\n'),
    };
  }
  if (divergent.length > 0) {
    return {
      tone: 'warning' as const,
      icon: 'warning' as const,
      label: divergent.length === 1 ? 'Divergent copy' : `${divergent.length} divergent copies`,
      tooltip: divergent.map((entry) => `${entry.reason} (${shortenHomePath(entry.path, homeDir)})`).join('\n'),
    };
  }
  if (shadows.length > 0) {
    const providers = [...new Set(shadows.map((ref) => SKILL_PROVIDER_LABELS[ref.provider]))];
    return {
      tone: 'info' as const,
      icon: 'layers' as const,
      label: providers.length === 1 ? `Overrides · ${providers[0]}` : `Overrides (${providers.length})`,
      tooltip: shadows.map((ref) => `${ref.reason} (${shortenHomePath(ref.path, homeDir)})`).join('\n'),
    };
  }
  return null;
};

const formatConflictKindLabel = (kind: SkillConflictEntry['kind']) => {
  if (kind === 'shadowed') return 'Shadowed';
  if (kind === 'shadows') return 'Wins';
  return 'Divergent';
};

const summarizeImport = (results: SkillImportResult[]) => {
  const imported = results.filter((entry) => entry.status === 'imported');
  const replaced = results.filter((entry) => entry.status === 'replaced');
  const skipped = results.filter((entry) => entry.status === 'skipped');
  const failed = results.filter((entry) => entry.status === 'error');
  const parts: string[] = [];
  if (imported.length > 0) parts.push(`Imported ${imported.length} skill${imported.length === 1 ? '' : 's'}`);
  if (replaced.length > 0) parts.push(`replaced ${replaced.length}`);
  if (skipped.length > 0) parts.push(`skipped ${skipped.length}`);
  const summary = parts.length > 0 ? `${parts.join(', ')}.` : '';
  const warnings = results
    .filter((entry) => entry.warning)
    .map((entry) => `${entry.id}: ${entry.warning}`);
  const errors = failed.map((entry) => `${entry.id}: ${entry.error || 'Import failed.'}`);
  return [summary, ...warnings, ...errors].filter(Boolean).join(' ');
};

const matchesProviderFilter = (skill: SkillEntry, filter: ProviderFilter) => {
  if (filter === 'all') return true;
  if (filter === 'global') return isGlobalSkill(skill);
  return isProviderEnabled(skill, filter);
};

const filterSkills = (items: SkillEntry[], query: string, providerFilter: ProviderFilter) => {
  return items.filter((skill) => {
    if (!matchesProviderFilter(skill, providerFilter)) return false;
    if (!query) return true;
    const selectionSummary = summarizeProviderSelection(getSkillProviderSelection(skill)).label;
    const providerNames = (skill.providers ?? []).map((provider) => SKILL_PROVIDER_LABELS[provider]).join(' ');
    const conflictText = (skill.conflicts ?? []).map((entry) => entry.reason).join(' ');
    const diagText = (skill.diagnostics ?? []).map((d) => d.message).join(' ');
    return `${skill.name} ${skill.id} ${skill.description} ${providerNames} ${selectionSummary} ${skill.scope} ${conflictText} ${diagText}`
      .toLowerCase()
      .includes(query);
  });
};

type DiffLine = {
  text: string;
  changed: boolean;
};

const buildSideBySideLines = (leftText: string, rightText: string): { left: DiffLine[]; right: DiffLine[] } => {
  const leftRaw = leftText.split(/\r?\n/);
  const rightRaw = rightText.split(/\r?\n/);
  const maxLen = Math.max(leftRaw.length, rightRaw.length);
  const left: DiffLine[] = [];
  const right: DiffLine[] = [];
  for (let i = 0; i < maxLen; i += 1) {
    const l = leftRaw[i] ?? '';
    const r = rightRaw[i] ?? '';
    const changed = l !== r;
    left.push({ text: l, changed });
    right.push({ text: r, changed });
  }
  return { left, right };
};

const SkillsSettings = React.memo(function SkillsSettings({
  formatBytes,
  onOpenInEditor,
  onDraftSkillWithAgent,
}: SkillsSettingsProps) {
  const projects = useOrionStore((state) => state.projects);
  const selectedStoreProjectId = useOrionStore((state) => state.selectedProjectId);

  const uniqueProjects = React.useMemo(() => {
    const seen = new Set<string>();
    return projects.filter((project) => {
      if (!project.path || seen.has(project.path)) return false;
      seen.add(project.path);
      return true;
    });
  }, [projects]);

  const defaultProjectPath = React.useMemo(() => {
    const active = uniqueProjects.find((project) => project.id === selectedStoreProjectId);
    return active?.path ?? uniqueProjects[0]?.path ?? null;
  }, [uniqueProjects, selectedStoreProjectId]);

  const [selectedProjectPath, setSelectedProjectPath] = React.useState<string | null>(defaultProjectPath);
  const [loadedProjectDir, setLoadedProjectDir] = React.useState<string | null>(null);
  const [homeDir, setHomeDir] = React.useState<string | null>(null);
  const [remoteMachines, setRemoteMachines] = React.useState<RemoteMachineEntry[]>([]);
  const [selectedMachineId, setSelectedMachineId] = React.useState<string | null>(null);
  const [scopeFilter, setScopeFilter] = React.useState<ScopeFilter>('all');
  const [providerFilter, setProviderFilter] = React.useState<ProviderFilter>('all');
  const [skills, setSkills] = React.useState<SkillEntry[]>([]);
  const [skillsPath, setSkillsPath] = React.useState('~/.claude/skills');
  const [projectDirError, setProjectDirError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [importingScope, setImportingScope] = React.useState<SkillScope | null>(null);
  const [busyKeys, setBusyKeys] = React.useState<Set<string>>(() => new Set());
  const [expandedConflicts, setExpandedConflicts] = React.useState<Record<string, boolean>>({});
  const [sourcesOpen, setSourcesOpen] = React.useState(false);
  const [importMenuOpen, setImportMenuOpen] = React.useState(false);
  const [createModalScope, setCreateModalScope] = React.useState<SkillScope | null>(null);
  const [importUrlModalScope, setImportUrlModalScope] = React.useState<SkillScope | null>(null);
  const [inspectedSkillKey, setInspectedSkillKey] = React.useState<string | null>(null);
  const [diffModal, setDiffModal] = React.useState<{
    loading: boolean;
    title: string;
    error?: string | null;
    data?: SkillConflictDiffResult | null;
  } | null>(null);
  const [dragActive, setDragActive] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [search, setSearch] = React.useState('');

  const mountedRef = React.useRef(true);
  const requestSeqRef = React.useRef(0);
  const lastRefreshAtRef = React.useRef(0);
  const dragDepthRef = React.useRef(0);
  const importMenuRef = React.useRef<HTMLDivElement | null>(null);
  const selectedProjectPathRef = React.useRef<string | null>(selectedProjectPath);
  selectedProjectPathRef.current = selectedProjectPath;
  const selectedMachineIdRef = React.useRef<string | null>(selectedMachineId);
  selectedMachineIdRef.current = selectedMachineId;

  const isRemote = selectedMachineId !== null;

  const setRowBusy = React.useCallback((key: string, busy: boolean) => {
    setBusyKeys((current) => {
      const hasKey = current.has(key);
      if (busy === hasKey) return current;
      const next = new Set(current);
      if (busy) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  React.useEffect(() => {
    if (!selectedProjectPath && defaultProjectPath) {
      setSelectedProjectPath(defaultProjectPath);
      return;
    }
    if (selectedProjectPath && !uniqueProjects.some((project) => project.path === selectedProjectPath)) {
      setSelectedProjectPath(defaultProjectPath);
    }
  }, [selectedProjectPath, defaultProjectPath, uniqueProjects]);

  React.useEffect(() => {
    let cancelled = false;
    const applyState = (state: RemoteControlState | null | undefined) => {
      if (cancelled) return;
      setRemoteMachines(state?.machines ?? []);
    };
    void window.orion?.remoteControlGetState?.().then(applyState).catch(() => {});
    const unsubscribe = window.orion?.onRemoteState?.(applyState);
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  React.useEffect(() => {
    if (selectedMachineId && !remoteMachines.some((machine) => machine.id === selectedMachineId)) {
      setSelectedMachineId(null);
    }
  }, [selectedMachineId, remoteMachines]);

  const selectedProject = React.useMemo(
    () => uniqueProjects.find((project) => project.path === selectedProjectPath) ?? null,
    [uniqueProjects, selectedProjectPath]
  );

  const selectedRemoteMachine = React.useMemo(
    () => (selectedMachineId ? remoteMachines.find((m) => m.id === selectedMachineId) ?? null : null),
    [remoteMachines, selectedMachineId]
  );

  const projectOptions = React.useMemo(
    () =>
      uniqueProjects.map((project) => ({
        value: project.path,
        label: project.name || shortenHomePath(project.path, homeDir),
      })),
    [uniqueProjects, homeDir]
  );

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  React.useEffect(() => {
    if (!importMenuOpen) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      if (!importMenuRef.current?.contains(event.target as Node)) {
        setImportMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setImportMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [importMenuOpen]);

  React.useEffect(() => {
    if (!diffModal) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setDiffModal(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [diffModal]);

  const refresh = React.useCallback(
    async (options?: {
      preserveMessage?: boolean;
      projectDir?: string | null;
      machineId?: string | null;
      silent?: boolean;
    }) => {
      const targetMachineId = options && 'machineId' in options ? options.machineId : selectedMachineIdRef.current;
      const targetProjectDir = options && 'projectDir' in options ? options.projectDir : selectedProjectPathRef.current;
      const seq = ++requestSeqRef.current;
      lastRefreshAtRef.current = Date.now();
      if (!options?.silent) setLoading(true);

      try {
        if (targetMachineId) {
          if (!window.orion?.remoteListSkills) {
            if (!mountedRef.current || seq !== requestSeqRef.current) return;
            setError('Remote skill management is not available in this build.');
            setSkills([]);
            return;
          }
          const result = await window.orion.remoteListSkills({ machineId: targetMachineId });
          if (!mountedRef.current || seq !== requestSeqRef.current) return;
          setSkills(result?.skills ?? []);
          setLoadedProjectDir(null);
          if (result?.homeDir) setHomeDir(result.homeDir);
          if (result?.skillsPath) setSkillsPath(result.skillsPath);
          setProjectDirError(null);
          if (result?.ok === false) {
            setError(result.error ?? 'Could not read skills from this remote machine.');
          } else if (!options?.preserveMessage) {
            setError(null);
          }
          return;
        }

        if (!window.orion?.listSkills) {
          if (!mountedRef.current || seq !== requestSeqRef.current) return;
          setError('This build of Durango Code cannot manage skills. Restart the app after updating.');
          return;
        }

        const result = await window.orion.listSkills(targetProjectDir ? { projectDir: targetProjectDir } : undefined);
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        setSkills(result?.skills ?? []);
        setLoadedProjectDir(targetProjectDir ?? null);
        if (result?.homeDir) setHomeDir(result.homeDir);
        if (result?.skillsPath) setSkillsPath(result.skillsPath);
        setProjectDirError(result?.projectDirError ?? null);
        if (result?.ok === false) setError(result.error ?? 'Could not read your skills folder.');
        else if (!options?.preserveMessage) setError(null);
      } catch (caught) {
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (mountedRef.current && seq === requestSeqRef.current && !options?.silent) {
          setLoading(false);
        }
      }
    },
    []
  );

  React.useEffect(() => {
    setInspectedSkillKey(null);
    void refresh({ projectDir: selectedProjectPath, machineId: selectedMachineId });
  }, [refresh, selectedProjectPath, selectedMachineId]);

  // Live auto-refresh: watch skills folders on disk + refresh on focus.
  React.useEffect(() => {
    if (isRemote || !window.orion?.watchSkills) return undefined;
    void window.orion.watchSkills({ projectDir: selectedProjectPath });
    return () => {
      void window.orion?.unwatchSkills?.();
    };
  }, [selectedProjectPath, isRemote]);

  React.useEffect(() => {
    const unsubscribe = window.orion?.onSkillsChanged?.(() => {
      if (selectedMachineIdRef.current) return;
      void refresh({ preserveMessage: true, silent: true });
    });
    const handleFocus = () => {
      if (selectedMachineIdRef.current) return;
      if (Date.now() - lastRefreshAtRef.current < 1500) return;
      void refresh({ preserveMessage: true, silent: true });
    };
    window.addEventListener('focus', handleFocus);
    return () => {
      unsubscribe?.();
      window.removeEventListener('focus', handleFocus);
    };
  }, [refresh]);

  React.useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(null), 8000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const rowKeyOf = (skill: SkillEntry) => `${skill.scope}:${skill.path}`;

  const defaultActionScope: SkillScope =
    scopeFilter === 'project' && selectedProject && !isRemote ? 'project' : 'user';

  const handleImportFromDisk = React.useCallback(
    async (scope: SkillScope, paths?: string[]) => {
      if (selectedMachineIdRef.current || !window.orion?.importSkills) return;
      const targetProjectDir = selectedProjectPathRef.current;
      if (scope === 'project' && !targetProjectDir) {
        setError('Select a project first to import a project-scoped skill.');
        return;
      }
      setImportingScope(scope);
      try {
        const result = await window.orion.importSkills({
          ...(paths && paths.length > 0 ? { paths } : {}),
          scope,
          ...(scope === 'project' ? { projectDir: targetProjectDir } : {}),
          providers: ALL_PROVIDERS_SELECTION,
        });
        if (!mountedRef.current) return;
        if (result?.cancelled) return;
        if (result?.ok === false && result?.error) {
          setError(result.error);
          return;
        }
        const summary = summarizeImport(result?.results ?? []);
        setNotice(summary || 'Nothing to import.');
        setError(null);
        await refresh({ preserveMessage: true });
      } catch (caught) {
        if (mountedRef.current) setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (mountedRef.current) setImportingScope(null);
      }
    },
    [refresh]
  );

  const handleGlobalToggle = React.useCallback(
    async (skill: SkillEntry, enabled: boolean) => {
      const machineId = selectedMachineIdRef.current;
      if (machineId ? !window.orion?.remoteSetSkillEnabled : !window.orion?.setSkillEnabled) return;
      const key = rowKeyOf(skill);
      const targetProjectDir = skill.projectDir ?? selectedProjectPathRef.current;
      setRowBusy(key, true);
      setSkills((current) =>
        current.map((entry) => {
          if (rowKeyOf(entry) !== key) return entry;
          if (!enabled) {
            return {
              ...entry,
              enabled: false,
              providerStates: {
                claude: {
                  enabled: false,
                  installed: entry.providerStates?.claude?.installed ?? false,
                  roots: entry.providerStates?.claude?.roots ?? [],
                },
                antigravity: {
                  enabled: false,
                  installed: entry.providerStates?.antigravity?.installed ?? false,
                  roots: entry.providerStates?.antigravity?.roots ?? [],
                },
                codex: {
                  enabled: false,
                  installed: entry.providerStates?.codex?.installed ?? false,
                  roots: entry.providerStates?.codex?.roots ?? [],
                },
              },
            };
          }
          return { ...entry, enabled: true };
        })
      );
      let failed = false;
      try {
        const result = machineId
          ? await window.orion!.remoteSetSkillEnabled!({
              machineId,
              id: skill.id,
              path: skill.path,
              enabled,
              scope: skill.scope,
              ...(skill.scope === 'project' ? { projectDir: targetProjectDir } : {}),
            })
          : await window.orion!.setSkillEnabled!({
              id: skill.id,
              path: skill.path,
              enabled,
              scope: skill.scope,
              ...(skill.scope === 'project' ? { projectDir: targetProjectDir } : {}),
            });
        if (!mountedRef.current) return;
        failed = !result?.ok;
        if (failed) setError(result?.error ?? `Could not ${enabled ? 'activate' : 'deactivate'} ${skill.name}.`);
        else setError(null);
      } catch (caught) {
        failed = true;
        if (mountedRef.current) setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (mountedRef.current) setRowBusy(key, false);
        await refresh({ preserveMessage: failed, silent: true });
      }
    },
    [refresh, setRowBusy]
  );

  const handleProviderSelectionChange = React.useCallback(
    async (skill: SkillEntry, nextSelection: SkillProviderSelection) => {
      const machineId = selectedMachineIdRef.current;
      if (machineId ? !window.orion?.remoteSetSkillEnabled : !window.orion?.setSkillEnabled) return;
      const key = rowKeyOf(skill);
      const anyEnabled = Boolean(nextSelection.claude || nextSelection.antigravity || nextSelection.codex);
      const targetProjectDir = skill.projectDir ?? selectedProjectPathRef.current;

      setRowBusy(key, true);
      setSkills((current) =>
        current.map((entry) => {
          if (rowKeyOf(entry) !== key) return entry;
          return {
            ...entry,
            enabled: anyEnabled,
            providerStates: {
              claude: {
                enabled: nextSelection.claude,
                installed: entry.providerStates?.claude?.installed || nextSelection.claude,
                roots: entry.providerStates?.claude?.roots ?? [],
              },
              antigravity: {
                enabled: nextSelection.antigravity,
                installed: entry.providerStates?.antigravity?.installed || nextSelection.antigravity,
                roots: entry.providerStates?.antigravity?.roots ?? [],
              },
              codex: {
                enabled: nextSelection.codex,
                installed: entry.providerStates?.codex?.installed || nextSelection.codex,
                roots: entry.providerStates?.codex?.roots ?? [],
              },
            },
          };
        })
      );

      let failed = false;
      try {
        const result = machineId
          ? await window.orion!.remoteSetSkillEnabled!({
              machineId,
              id: skill.id,
              path: skill.path,
              enabled: anyEnabled,
              providers: nextSelection,
              scope: skill.scope,
              ...(skill.scope === 'project' ? { projectDir: targetProjectDir } : {}),
            })
          : await window.orion!.setSkillEnabled!({
              id: skill.id,
              path: skill.path,
              enabled: anyEnabled,
              providers: nextSelection,
              scope: skill.scope,
              ...(skill.scope === 'project' ? { projectDir: targetProjectDir } : {}),
            });
        if (!mountedRef.current) return;
        failed = !result?.ok;
        if (failed) {
          setError(result?.error ?? `Could not update providers for ${skill.name}.`);
        } else {
          setError(null);
        }
      } catch (caught) {
        failed = true;
        if (mountedRef.current) setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (mountedRef.current) setRowBusy(key, false);
        await refresh({ preserveMessage: failed, silent: true });
      }
    },
    [refresh, setRowBusy]
  );

  const handleUpdateBundled = React.useCallback(
    async (skill: SkillEntry) => {
      if (selectedMachineIdRef.current || !window.orion?.updateBundledSkill) return;
      const key = rowKeyOf(skill);
      setRowBusy(key, true);
      let failed = false;
      try {
        const result = await window.orion.updateBundledSkill({ id: skill.id });
        if (!mountedRef.current) return;
        failed = !result?.ok;
        if (failed) {
          setError(result?.error ?? `Could not update bundled skill ${skill.name}.`);
        } else {
          setError(null);
          setNotice(`Updated bundled skill “${skill.name}”.`);
        }
      } catch (caught) {
        failed = true;
        if (mountedRef.current) setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (mountedRef.current) setRowBusy(key, false);
        await refresh({ preserveMessage: true, silent: true });
      }
    },
    [refresh, setRowBusy]
  );

  const handleDelete = React.useCallback(
    async (skill: SkillEntry) => {
      if (selectedMachineIdRef.current || !window.orion?.deleteSkill) return;
      const key = rowKeyOf(skill);
      const targetProjectDir = skill.projectDir ?? selectedProjectPathRef.current;
      setRowBusy(key, true);
      let failed = false;
      try {
        const result = await window.orion.deleteSkill({
          id: skill.id,
          path: skill.path,
          enabled: skill.enabled,
          scope: skill.scope,
          ...(skill.scope === 'project' ? { projectDir: targetProjectDir } : {}),
        });
        if (!mountedRef.current) return;
        if (result?.cancelled) return;
        failed = !result?.ok;
        if (failed) setError(result?.error ?? `Could not delete ${skill.name}.`);
        else {
          setError(null);
          if (inspectedSkillKey === key) setInspectedSkillKey(null);
          if (result?.disposition === 'unlinked') {
            setNotice(`Removed symlink for “${skill.name}”.`);
          } else if (result?.disposition === 'removed') {
            setNotice(`Permanently removed “${skill.name}”.`);
          } else {
            setNotice(`Moved “${skill.name}” to the Trash.`);
          }
        }
      } catch (caught) {
        failed = true;
        if (mountedRef.current) setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (mountedRef.current) setRowBusy(key, false);
        await refresh({ preserveMessage: true, silent: true });
      }
    },
    [inspectedSkillKey, refresh, setRowBusy]
  );

  const handleReveal = React.useCallback(async (skill: SkillEntry) => {
    if (selectedMachineIdRef.current || !window.orion?.revealSkill) return;
    try {
      const result = await window.orion.revealSkill({
        id: skill.id,
        path: skill.path,
        enabled: skill.enabled,
        scope: skill.scope,
        ...(skill.scope === 'project' ? { projectDir: skill.projectDir ?? selectedProjectPathRef.current } : {}),
      });
      if (!mountedRef.current) return;
      if (result?.ok === false) {
        setError(result.error ?? `Could not reveal ${skill.name}.`);
      } else {
        setError(null);
      }
    } catch (caught) {
      if (mountedRef.current) setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  const handleOpenFolder = React.useCallback(async (scope: SkillScope, projectDir?: string | null) => {
    if (selectedMachineIdRef.current || !window.orion?.openSkillsFolder) return;
    try {
      const result = await window.orion.openSkillsFolder({
        scope,
        ...(scope === 'project' ? { projectDir: projectDir ?? selectedProjectPathRef.current } : {}),
      });
      if (!mountedRef.current) return;
      if (result?.ok === false) {
        setError(result.error ?? 'Could not open skills folder.');
      } else {
        setError(null);
      }
    } catch (caught) {
      if (mountedRef.current) setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  const handleCopyToScope = React.useCallback(
    async (skill: SkillEntry, toScope: SkillScope, move?: boolean) => {
      if (selectedMachineIdRef.current || !window.orion?.copySkillToScope) return;
      const targetProjectDir = skill.projectDir ?? selectedProjectPathRef.current;
      if (toScope === 'project' && !targetProjectDir) {
        setError('Select a project first to copy this skill into a project.');
        return;
      }
      const key = rowKeyOf(skill);
      setRowBusy(key, true);
      try {
        const result = await window.orion.copySkillToScope({
          id: skill.id,
          path: skill.path,
          enabled: skill.enabled,
          fromScope: skill.scope,
          toScope,
          projectDir: targetProjectDir,
          providers: getSkillProviderSelection(skill),
          move: Boolean(move),
          overwrite: true,
        });
        if (!mountedRef.current) return;
        if (!result?.ok) {
          setError(result?.error ?? `Could not ${move ? 'move' : 'copy'} ${skill.name}.`);
        } else {
          setError(null);
          setNotice(
            `${move ? 'Moved' : 'Copied'} “${skill.name}” to ${toScope === 'project' ? 'project' : 'user'} skills.`
          );
          if (move && inspectedSkillKey === key) setInspectedSkillKey(null);
        }
      } catch (caught) {
        if (mountedRef.current) setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (mountedRef.current) setRowBusy(key, false);
        await refresh({ preserveMessage: true, silent: true });
      }
    },
    [inspectedSkillKey, refresh, setRowBusy]
  );

  const handleExportZip = React.useCallback(
    async (skill: SkillEntry) => {
      if (selectedMachineIdRef.current || !window.orion?.exportSkillZip) return;
      try {
        const result = await window.orion.exportSkillZip({
          id: skill.id,
          path: skill.path,
          enabled: skill.enabled,
          scope: skill.scope,
          ...(skill.scope === 'project' ? { projectDir: skill.projectDir ?? selectedProjectPathRef.current } : {}),
        });
        if (!mountedRef.current || result?.cancelled) return;
        if (!result?.ok) {
          setError(result?.error ?? `Could not export ${skill.name}.`);
        } else {
          setError(null);
          setNotice(
            result.outputPath
              ? `Exported “${skill.name}” to ${shortenHomePath(result.outputPath, homeDir)}.`
              : `Exported “${skill.name}”.`
          );
        }
      } catch (caught) {
        if (mountedRef.current) setError(caught instanceof Error ? caught.message : String(caught));
      }
    },
    [homeDir]
  );

  const handlePushToRemote = React.useCallback(
    async (skill: SkillEntry, machineId: string) => {
      if (selectedMachineIdRef.current || !window.orion?.pushSkillToRemote) return;
      const machine = remoteMachines.find((m) => m.id === machineId);
      const key = rowKeyOf(skill);
      setRowBusy(key, true);
      try {
        const result = await window.orion.pushSkillToRemote({
          machineId,
          id: skill.id,
          path: skill.path,
          enabled: skill.enabled,
          scope: skill.scope,
          ...(skill.scope === 'project' ? { projectDir: skill.projectDir ?? selectedProjectPathRef.current } : {}),
          targetScope: 'user',
          providers: getSkillProviderSelection(skill),
          overwrite: true,
        });
        if (!mountedRef.current) return;
        if (!result?.ok) {
          setError(result?.error ?? `Could not push ${skill.name} to ${machine?.name ?? 'remote machine'}.`);
        } else {
          setError(null);
          setNotice(`Pushed “${skill.name}” to ${machine?.name ?? 'remote machine'}.`);
        }
      } catch (caught) {
        if (mountedRef.current) setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (mountedRef.current) setRowBusy(key, false);
      }
    },
    [remoteMachines, setRowBusy]
  );

  const handleDisableShadowed = React.useCallback(
    async (skill: SkillEntry, conflict: SkillConflictEntry) => {
      if (selectedMachineIdRef.current || !window.orion?.resolveSkillConflict) return;
      const key = rowKeyOf(skill);
      const target =
        conflict.kind === 'shadows'
          ? { id: conflict.id, path: conflict.path, scope: conflict.scope }
          : { id: skill.id, path: skill.path, scope: skill.scope };
      setRowBusy(key, true);
      try {
        const result = await window.orion.resolveSkillConflict({
          action: 'disable-shadowed',
          id: target.id,
          path: target.path,
          scope: target.scope,
          projectDir: skill.projectDir ?? selectedProjectPathRef.current,
          provider: conflict.provider,
        });
        if (!mountedRef.current) return;
        if (!result?.ok) {
          setError(result?.error ?? 'Could not disable shadowed skill.');
        } else {
          setError(null);
          setNotice(`Disabled shadowed copy of “${target.id}” for ${SKILL_PROVIDER_LABELS[conflict.provider]}.`);
        }
      } catch (caught) {
        if (mountedRef.current) setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (mountedRef.current) setRowBusy(key, false);
        await refresh({ preserveMessage: true, silent: true });
      }
    },
    [refresh, setRowBusy]
  );

  const handleCompareDiff = React.useCallback(
    async (skill: SkillEntry, conflict: SkillConflictEntry) => {
      if (selectedMachineIdRef.current || !window.orion?.resolveSkillConflict) return;
      setDiffModal({
        loading: true,
        title: `${skill.name} · ${SKILL_PROVIDER_LABELS[conflict.provider]}`,
        error: null,
        data: null,
      });
      try {
        const result = await window.orion.resolveSkillConflict({
          action: 'read-diff',
          id: skill.id,
          path: skill.path,
          enabled: skill.enabled,
          scope: skill.scope,
          projectDir: skill.projectDir ?? selectedProjectPathRef.current,
          otherPath: conflict.path,
          otherScope: conflict.scope,
          provider: conflict.provider,
        });
        if (!mountedRef.current) return;
        if (!result?.ok) {
          setDiffModal({
            loading: false,
            title: `${skill.name} · ${SKILL_PROVIDER_LABELS[conflict.provider]}`,
            error: result?.error ?? 'Could not load SKILL.md files to compare.',
            data: null,
          });
          return;
        }
        setDiffModal({
          loading: false,
          title: `${skill.name} · ${SKILL_PROVIDER_LABELS[conflict.provider]}`,
          error: null,
          data: result,
        });
      } catch (caught) {
        if (!mountedRef.current) return;
        setDiffModal({
          loading: false,
          title: `${skill.name} · ${SKILL_PROVIDER_LABELS[conflict.provider]}`,
          error: caught instanceof Error ? caught.message : String(caught),
          data: null,
        });
      }
    },
    []
  );

  const toggleConflictDetails = React.useCallback((key: string) => {
    setExpandedConflicts((current) => ({ ...current, [key]: !current[key] }));
  }, []);

  // Drag-and-drop handlers for importing folders, SKILL.md, or .zip archives.
  const hasFileDrag = (event: React.DragEvent) =>
    !isRemote && Array.from(event.dataTransfer?.types ?? []).includes('Files');

  const handleDragEnter = (event: React.DragEvent) => {
    if (!hasFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current += 1;
    setDragActive(true);
  };

  const handleDragOver = (event: React.DragEvent) => {
    if (!hasFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (event: React.DragEvent) => {
    if (!hasFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  };

  const handleDrop = (event: React.DragEvent) => {
    if (!hasFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setDragActive(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    const paths = files
      .map((file) => window.orion?.getPathForFile?.(file) || (file as File & { path?: string }).path || '')
      .filter(Boolean);
    if (paths.length === 0) {
      setError('Could not read dropped file path. Use the Import button instead.');
      return;
    }
    void handleImportFromDisk(defaultActionScope, paths);
  };

  const projectSkillsReady = isRemote || !selectedProjectPath || loadedProjectDir === selectedProjectPath;
  const userSkills = React.useMemo(() => skills.filter((skill) => skill.scope !== 'project'), [skills]);
  const projectSkills = React.useMemo(
    () =>
      !isRemote && selectedProjectPath && loadedProjectDir === selectedProjectPath
        ? skills.filter((skill) => skill.scope === 'project')
        : [],
    [skills, isRemote, selectedProjectPath, loadedProjectDir]
  );
  const displaySkills = React.useMemo(() => [...userSkills, ...projectSkills], [userSkills, projectSkills]);

  const scopeScopedSkills = React.useMemo(() => {
    if (scopeFilter === 'user') return userSkills;
    if (scopeFilter === 'project') return projectSkills;
    return displaySkills;
  }, [scopeFilter, userSkills, projectSkills, displaySkills]);

  const providerCounts = React.useMemo(
    () => ({
      all: scopeScopedSkills.length,
      global: scopeScopedSkills.filter(isGlobalSkill).length,
      claude: scopeScopedSkills.filter((skill) => isProviderEnabled(skill, 'claude')).length,
      antigravity: scopeScopedSkills.filter((skill) => isProviderEnabled(skill, 'antigravity')).length,
      codex: scopeScopedSkills.filter((skill) => isProviderEnabled(skill, 'codex')).length,
    }),
    [scopeScopedSkills]
  );

  const query = search.trim().toLowerCase();
  const visibleUserSkills = React.useMemo(
    () => filterSkills(userSkills, query, providerFilter),
    [userSkills, query, providerFilter]
  );
  const visibleProjectSkills = React.useMemo(
    () => filterSkills(projectSkills, query, providerFilter),
    [projectSkills, query, providerFilter]
  );

  const totalActiveCount = displaySkills.filter((skill) => skill.enabled).length;
  const userActiveCount = userSkills.filter((skill) => skill.enabled).length;
  const projectActiveCount = projectSkills.filter((skill) => skill.enabled).length;
  const conflictCount = displaySkills.filter((skill) => (skill.conflicts?.length ?? 0) > 0).length;
  const totalActivePromptTokens = React.useMemo(
    () => displaySkills.reduce((sum, skill) => sum + (skill.enabled ? skill.promptTokens ?? 0 : 0), 0),
    [displaySkills]
  );

  const inspectedSkill = React.useMemo(
    () => (inspectedSkillKey ? displaySkills.find((skill) => rowKeyOf(skill) === inspectedSkillKey) ?? null : null),
    [inspectedSkillKey, displaySkills]
  );

  const shortSkillsPath = shortenHomePath(skillsPath, homeDir);
  const shortProjectPath = selectedProject ? shortenHomePath(selectedProject.path, homeDir) : '';

  const renderSkillRow = (skill: SkillEntry) => {
    const key = rowKeyOf(skill);
    const busy = busyKeys.has(key);
    const isReadOnly = Boolean(skill.readOnly);
    const conflictBadge = getConflictSummaryBadge(skill, homeDir);
    const conflictsExpanded = Boolean(expandedConflicts[key]);
    const conflicts = skill.conflicts ?? [];
    const diagnostics = skill.diagnostics ?? [];
    const locationsTooltip = formatSkillPathTooltip(skill, homeDir);
    const selection = getSkillProviderSelection(skill);
    const shadowedProviders = getShadowedProviders(skill);

    return (
      <div key={key} className={`skills-row skills-row-skill${skill.enabled ? '' : ' inactive'}`}>
        <div className="skills-row-main">
          <div className="skills-row-head">
            <button
              type="button"
              className="skills-row-name truncate"
              title={`Inspect ${skill.name}`}
              onClick={() => setInspectedSkillKey(key)}
            >
              {skill.name}
            </button>
            {skill.version && <span className="provider-version">v{skill.version}</span>}
            {isReadOnly && (
              <span className="provider-status-chip" title={skill.readOnlyReason}>
                Read-only
              </span>
            )}
            {!skill.enabled && <span className="provider-status-chip">Inactive</span>}
            {skill.bundledUpdateAvailable && !isRemote && (
              <button
                type="button"
                className="skills-update-badge"
                disabled={busy}
                title="Update this bundled skill to the latest version shipped with Durango Code"
                onClick={() => void handleUpdateBundled(skill)}
              >
                <Download size={10} />
                <span>Update available</span>
              </button>
            )}
            {diagnostics.length > 0 && (
              <button
                type="button"
                className={`skills-diag-badge ${getWorstDiagnosticLevel(diagnostics)}`}
                title={diagnostics.map((d) => d.message).join('\n')}
                onClick={() => setInspectedSkillKey(key)}
              >
                {getWorstDiagnosticLevel(diagnostics) === 'info' ? (
                  <AlertCircle size={11} />
                ) : (
                  <AlertTriangle size={11} />
                )}
                {diagnostics.length > 1 && <span>{diagnostics.length}</span>}
              </button>
            )}
            {conflictBadge && (
              <button
                type="button"
                className={`skills-conflict-badge ${conflictBadge.tone}`}
                title={`${conflictBadge.tooltip}\nClick for details`}
                aria-expanded={conflictsExpanded}
                onClick={() => toggleConflictDetails(key)}
              >
                {conflictBadge.icon === 'warning' ? <AlertTriangle size={11} /> : <Layers size={11} />}
                <span>{conflictBadge.label}</span>
                <ChevronDown size={11} className={`skills-conflict-chevron${conflictsExpanded ? ' open' : ''}`} />
              </button>
            )}
          </div>

          <div className="skills-row-desc" title={skill.description || skill.readOnlyReason || undefined}>
            {isReadOnly
              ? skill.readOnlyReason || 'Points outside the project directory and cannot be read or modified.'
              : skill.description || 'No description in SKILL.md — agents will rarely pick this skill.'}
          </div>

          <div className="skills-row-meta truncate" title={locationsTooltip}>
            {skill.id} · {skill.files} file{skill.files === 1 ? '' : 's'} · {formatBytes(skill.bytes)}
            {typeof skill.promptTokens === 'number' && skill.promptTokens > 0
              ? ` · ${formatPromptTokens(skill.promptTokens)} tok`
              : ''}
            {typeof skill.usageCount === 'number' && skill.usageCount > 0 ? ` · Used ${skill.usageCount}×` : ''}
            {skill.isExternalSymlink ? ' · linked' : ''}
          </div>

          {conflictsExpanded && conflicts.length > 0 && (
            <div className="skills-conflict-panel">
              {conflicts.map((conflict, index) => (
                <div
                  key={`${conflict.kind}-${conflict.provider}-${conflict.path}-${index}`}
                  className="skills-conflict-item"
                >
                  <span className={`skills-conflict-kind ${conflict.kind}`}>
                    {formatConflictKindLabel(conflict.kind)}
                  </span>
                  <span className="skills-conflict-provider">{SKILL_PROVIDER_LABELS[conflict.provider]}</span>
                  <span className="skills-conflict-reason">{conflict.reason}</span>
                  <span className="skills-conflict-path truncate" title={shortenHomePath(conflict.path, homeDir)}>
                    {shortenHomePath(conflict.path, homeDir)}
                  </span>
                  {!isRemote && !isReadOnly && (
                    <div className="skills-conflict-actions">
                      <button
                        type="button"
                        className="skills-conflict-action-btn"
                        disabled={busy}
                        onClick={() => void handleDisableShadowed(skill, conflict)}
                        title={`Disable the shadowed copy for ${SKILL_PROVIDER_LABELS[conflict.provider]}`}
                      >
                        Disable shadowed
                      </button>
                      <button
                        type="button"
                        className="skills-conflict-action-btn"
                        disabled={busy}
                        onClick={() => void handleCompareDiff(skill, conflict)}
                        title="Compare SKILL.md side-by-side"
                      >
                        <GitCompare size={11} />
                        <span>Compare diff</span>
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="skills-row-actions">
          <SkillProviderDropdown
            selection={selection}
            onChange={(next) => void handleProviderSelectionChange(skill, next)}
            disabled={busy || isReadOnly}
            shadowedProviders={shadowedProviders}
            compact
            align="right"
            label={`Providers for ${skill.name}`}
          />
          <label
            className="provider-toggle"
            title={
              isReadOnly
                ? skill.readOnlyReason || 'Read-only skill cannot be modified'
                : skill.enabled
                  ? 'Deactivate for all providers'
                  : 'Activate for all installed providers'
            }
          >
            <input
              type="checkbox"
              checked={skill.enabled}
              disabled={busy || isReadOnly}
              onChange={(event) => void handleGlobalToggle(skill, event.target.checked)}
            />
            <span />
          </label>
          <button
            type="button"
            className="settings-item-action"
            title={`Inspect ${skill.name}`}
            aria-label={`Inspect ${skill.name}`}
            disabled={busy}
            onClick={() => setInspectedSkillKey(key)}
          >
            <Eye size={13} />
          </button>
          {!isRemote && (
            <>
              <button
                type="button"
                className="settings-item-action"
                title={isReadOnly ? skill.readOnlyReason || 'Cannot reveal outside project directory' : 'Reveal in folder'}
                aria-label={`Reveal ${skill.name}`}
                disabled={busy || isReadOnly}
                onClick={() => void handleReveal(skill)}
              >
                <FolderOpen size={13} />
              </button>
              <button
                type="button"
                className="settings-item-action danger"
                title={
                  isReadOnly
                    ? skill.readOnlyReason || 'Read-only skill cannot be deleted'
                    : skill.isExternalSymlink
                      ? 'Remove symlink'
                      : 'Delete this skill'
                }
                aria-label={`Delete ${skill.name}`}
                disabled={busy || isReadOnly}
                onClick={() => void handleDelete(skill)}
              >
                <Trash2 size={13} />
              </button>
            </>
          )}
        </div>
      </div>
    );
  };

  const renderUserSection = () => (
    <React.Fragment key="user-skills-section">
      <div className="settings-group-label skills-section-header">
        <span>
          {isRemote && selectedRemoteMachine ? `User skills · ${selectedRemoteMachine.name}` : 'User skills'}
        </span>
        <span className="skills-section-meta">
          {loading && userSkills.length === 0
            ? 'Reading…'
            : `${userSkills.length} total · ${userActiveCount} active`}
        </span>
      </div>
      <div className="settings-group">
        {!loading && userSkills.length === 0 && !error && (
          <div className="setting-row">
            <div className="setting-label">
              <div className="setting-label-desc">
                {isRemote
                  ? `No user skills found on ${selectedRemoteMachine?.name ?? 'this machine'}.`
                  : 'No user skills installed yet. Create a new skill, import from disk or URL, or drop a folder here.'}
              </div>
            </div>
          </div>
        )}

        {userSkills.length > 0 && visibleUserSkills.length === 0 && (
          <div className="setting-row">
            <div className="setting-label">
              <div className="setting-label-desc">
                No user skills match the current filter
                {search.trim() ? ` (“${search.trim()}”)` : ''}.
              </div>
            </div>
          </div>
        )}

        {visibleUserSkills.length > 0 && <div className="skills-list skills-list-flush">{visibleUserSkills.map(renderSkillRow)}</div>}
      </div>
    </React.Fragment>
  );

  const renderProjectSection = (compactEmpty: boolean) => {
    if (isRemote) return null;

    if (compactEmpty && !projectDirError && projectSkillsReady && projectSkills.length === 0) {
      return (
        <div key="project-skills-compact" className="skills-compact-empty-bar">
          <div className="skills-compact-empty-info">
            <FolderGit2 size={13} className="shrink-0 opacity-70" />
            <span className="truncate">
              {selectedProject
                ? `0 project skills in ${selectedProject.name}`
                : 'No project open — add a project to manage project-scoped skills'}
            </span>
          </div>
          {selectedProject && (
            <div className="skills-compact-empty-actions">
              <button
                type="button"
                className="btn secondary small"
                onClick={() => setCreateModalScope('project')}
                title={`Create a new skill in ${selectedProject.name}`}
              >
                <Plus size={12} />
                New
              </button>
              <button
                type="button"
                className="btn secondary small"
                disabled={importingScope !== null}
                onClick={() => void handleImportFromDisk('project')}
                title={`Import a skill into ${selectedProject.name}`}
              >
                <FolderPlus size={12} />
                {importingScope === 'project' ? 'Importing…' : 'Import'}
              </button>
              <button
                type="button"
                className="btn secondary small"
                onClick={() => void handleOpenFolder('project', selectedProject.path)}
                title="Open project .claude/skills folder"
              >
                <FolderOpen size={12} />
                Open folder
              </button>
            </div>
          )}
        </div>
      );
    }

    return (
      <React.Fragment key="project-skills-section">
        <div className="settings-group-label skills-section-header">
          <span>Project skills{selectedProject ? ` · ${selectedProject.name}` : ''}</span>
          <div className="skills-section-header-right">
            <span className="skills-section-meta">
              {!selectedProject
                ? 'No project selected'
                : !projectSkillsReady
                  ? 'Reading…'
                  : `${projectSkills.length} total · ${projectActiveCount} active`}
            </span>
            {selectedProject && (
              <div className="skills-section-quick-actions">
                <button
                  type="button"
                  className="skills-inline-action"
                  onClick={() => setCreateModalScope('project')}
                  title={`New skill in ${selectedProject.name}`}
                >
                  <Plus size={11} />
                  New
                </button>
                <button
                  type="button"
                  className="skills-inline-action"
                  disabled={importingScope !== null}
                  onClick={() => void handleImportFromDisk('project')}
                  title={`Import skill into ${selectedProject.name}`}
                >
                  <FolderPlus size={11} />
                  Import
                </button>
                <button
                  type="button"
                  className="skills-inline-action"
                  onClick={() => void handleOpenFolder('project', selectedProject.path)}
                  title="Open project skills folder"
                >
                  <FolderOpen size={11} />
                  Folder
                </button>
              </div>
            )}
          </div>
        </div>
        <div className="settings-group">
          {projectSkillsReady && projectDirError && <div className="skills-message error">{projectDirError}</div>}

          {!selectedProject && (
            <div className="setting-row">
              <div className="setting-label">
                <div className="setting-label-desc">
                  No project is currently open. Add a project in the sidebar to inspect or import project-scoped skills.
                </div>
              </div>
            </div>
          )}

          {selectedProject && !projectSkillsReady && (
            <div className="setting-row">
              <div className="setting-label">
                <div className="setting-label-desc">Reading project skills for {selectedProject.name}…</div>
              </div>
            </div>
          )}

          {selectedProject && projectSkillsReady && !loading && projectSkills.length === 0 && !projectDirError && (
            <div className="setting-row">
              <div className="setting-label">
                <div className="setting-label-desc">
                  No project skills in {selectedProject.name} yet. Create one or import a folder,{' '}
                  <span className="skills-path">SKILL.md</span>, or <span className="skills-path">.zip</span> archive.
                </div>
              </div>
            </div>
          )}

          {selectedProject && projectSkillsReady && projectSkills.length > 0 && visibleProjectSkills.length === 0 && (
            <div className="setting-row">
              <div className="setting-label">
                <div className="setting-label-desc">
                  No project skills match the current filter
                  {search.trim() ? ` (“${search.trim()}”)` : ''}.
                </div>
              </div>
            </div>
          )}

          {selectedProject && projectSkillsReady && visibleProjectSkills.length > 0 && (
            <div className="skills-list skills-list-flush">{visibleProjectSkills.map(renderSkillRow)}</div>
          )}
        </div>
      </React.Fragment>
    );
  };

  const showUserGroup = scopeFilter === 'all' || scopeFilter === 'user' || isRemote;
  const showProjectGroup = !isRemote && (scopeFilter === 'all' || scopeFilter === 'project');
  const userFirst = !isRemote && scopeFilter === 'all' && projectSkills.length === 0;

  const sideBySideDiff = React.useMemo(() => {
    if (!diffModal?.data?.primary || !diffModal?.data?.other) return null;
    return buildSideBySideLines(diffModal.data.primary.content, diffModal.data.other.content);
  }, [diffModal]);

  return (
    <div
      className={`skills-settings-root${dragActive ? ' drag-active' : ''}`}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {dragActive && (
        <div className="skills-dropzone-overlay" aria-live="polite">
          <div className="skills-dropzone-card">
            <Upload size={18} />
            <span>
              Drop skill folders, <strong>SKILL.md</strong>, or <strong>.zip</strong> archives to import into{' '}
              {defaultActionScope === 'project' && selectedProject ? selectedProject.name : 'user skills'}
            </span>
          </div>
        </div>
      )}

      <div className="settings-group settings-group-overflowing">
        {/* Single sleek Overview & Controls header */}
        <div className="skills-toolbar skills-overview-toolbar">
          <div className="skills-toolbar-main">
            <div className="skills-overview-stats">
              <span className="skills-toolbar-total">
                {loading && displaySkills.length === 0
                  ? 'Reading skills…'
                  : `${displaySkills.length} skill${displaySkills.length === 1 ? '' : 's'} · ${totalActiveCount} active`}
              </span>
              {totalActivePromptTokens > 0 && (
                <span
                  className="skills-stat-pill"
                  title="Estimated per-turn prompt overhead from active skill names and descriptions"
                >
                  <Sparkles size={11} />
                  <span>{formatPromptTokens(totalActivePromptTokens)} prompt tokens</span>
                </span>
              )}
              {conflictCount > 0 && (
                <span
                  className="skills-stat-pill warning"
                  title={`${conflictCount} skill${conflictCount === 1 ? ' has' : 's have'} overrides or shadowing across roots`}
                >
                  <AlertTriangle size={11} />
                  <span>
                    {conflictCount} override{conflictCount === 1 ? '' : 's'}
                  </span>
                </span>
              )}
              {!isRemote && (
                <button
                  type="button"
                  className={`skills-sources-toggle${sourcesOpen ? ' active' : ''}`}
                  aria-expanded={sourcesOpen}
                  onClick={() => setSourcesOpen((current) => !current)}
                  title="Show skill discovery paths"
                >
                  <Info size={11} />
                  <span>Sources</span>
                  <ChevronDown size={11} className={`skills-conflict-chevron${sourcesOpen ? ' open' : ''}`} />
                </button>
              )}
            </div>
          </div>

          <div className="skills-toolbar-actions">
            {!isRemote && (
              <>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => setCreateModalScope(defaultActionScope)}
                  title="Create a new skill"
                >
                  <Plus size={13} />
                  New skill
                </button>

                <div className="skills-import-menu-wrap" ref={importMenuRef}>
                  <button
                    type="button"
                    className="btn secondary small"
                    disabled={importingScope !== null}
                    aria-haspopup="menu"
                    aria-expanded={importMenuOpen}
                    onClick={() => setImportMenuOpen((current) => !current)}
                    title="Import skills from disk or URL"
                  >
                    <FolderPlus size={13} />
                    <span>{importingScope ? 'Importing…' : 'Import'}</span>
                    <ChevronDown size={11} className={`skills-conflict-chevron${importMenuOpen ? ' open' : ''}`} />
                  </button>
                  {importMenuOpen && (
                    <div className="skills-import-menu" role="menu">
                      <button
                        type="button"
                        role="menuitem"
                        className="skills-import-menu-item"
                        onClick={() => {
                          setImportMenuOpen(false);
                          void handleImportFromDisk(defaultActionScope);
                        }}
                      >
                        <FolderPlus size={13} />
                        <span>Folder, SKILL.md, or .zip…</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="skills-import-menu-item"
                        onClick={() => {
                          setImportMenuOpen(false);
                          setImportUrlModalScope(defaultActionScope);
                        }}
                      >
                        <Link2 size={13} />
                        <span>From GitHub or URL…</span>
                      </button>
                    </div>
                  )}
                </div>
              </>
            )}

            <button
              type="button"
              className="btn secondary small skills-icon-btn"
              disabled={loading}
              onClick={() => void refresh()}
              title="Refresh skills"
              aria-label="Refresh skills"
            >
              <RefreshCw size={13} className={loading ? 'spinning' : ''} />
            </button>
          </div>
        </div>

        {/* Collapsible Sources info bar */}
        {sourcesOpen && !isRemote && (
          <div className="skills-sources-panel">
            <div className="skills-sources-row">
              <span className="skills-sources-label">User</span>
              <span className="skills-sources-paths">
                <span className="skills-path">{shortSkillsPath}</span>
                {' · '}
                <span className="skills-path">~/.agents/skills</span>
                {' · '}
                <span className="skills-path">~/.gemini/config/skills</span>
                {' · '}
                <span className="skills-path">~/.gemini/skills</span>
              </span>
              <button
                type="button"
                className="skills-inline-action"
                onClick={() => void handleOpenFolder('user')}
              >
                <FolderOpen size={11} />
                Open
              </button>
            </div>
            {selectedProject && (
              <div className="skills-sources-row">
                <span className="skills-sources-label">Project</span>
                <span className="skills-sources-paths">
                  <span className="skills-path">{shortProjectPath}</span>
                  {' → '}
                  <span className="skills-path">.claude/skills</span>
                  {' · '}
                  <span className="skills-path">.agents/skills</span>
                  {' · '}
                  <span className="skills-path">.gemini/skills</span>
                </span>
                <button
                  type="button"
                  className="skills-inline-action"
                  onClick={() => void handleOpenFolder('project', selectedProject.path)}
                >
                  <FolderOpen size={11} />
                  Open
                </button>
              </div>
            )}
          </div>
        )}

        {/* Machine selector strip (only when paired remote machines exist) */}
        {remoteMachines.length > 0 && (
          <div className="skills-machine-bar" role="tablist" aria-label="Machine">
            <button
              type="button"
              role="tab"
              aria-selected={selectedMachineId === null}
              className={`skills-machine-pill${selectedMachineId === null ? ' active' : ''}`}
              onClick={() => setSelectedMachineId(null)}
            >
              <Laptop size={12} />
              <span>This machine</span>
              <span className="machine-status-dot local" aria-hidden />
            </button>
            {remoteMachines.map((machine) => (
              <button
                key={machine.id}
                type="button"
                role="tab"
                aria-selected={selectedMachineId === machine.id}
                className={`skills-machine-pill${selectedMachineId === machine.id ? ' active' : ''}`}
                title={`${machine.name} (${machine.status})`}
                onClick={() => setSelectedMachineId(machine.id)}
              >
                <Server size={12} />
                <span className="truncate">{machine.name}</span>
                <span className={`machine-status-dot ${machine.status}`} aria-hidden />
              </button>
            ))}
          </div>
        )}

        {/* Filter bar: scope + project picker, provider filter pills, and search */}
        <div className="skills-filter-bar">
          {!isRemote && (
            <div className="skills-scope-bar skills-scope-bar-inline">
              <div className="mcp-add-segmented" role="group" aria-label="Skill scope filter">
                {(
                  [
                    { id: 'all', label: `All (${displaySkills.length})` },
                    { id: 'user', label: `User (${userSkills.length})` },
                    {
                      id: 'project',
                      label: projectSkillsReady ? `Project (${projectSkills.length})` : 'Project (…)',
                    },
                  ] as Array<{ id: ScopeFilter; label: string }>
                ).map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={scopeFilter === option.id}
                    className={`skills-scope-pill${scopeFilter === option.id ? ' active' : ''}`}
                    onClick={() => setScopeFilter(option.id)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>

              <div className="skills-project-picker">
                {projectOptions.length > 0 ? (
                  <>
                    <span className="skills-project-picker-label">
                      <FolderGit2 size={13} />
                      Project
                    </span>
                    <SelectMenu
                      label="Select project for project-scoped skills"
                      value={selectedProjectPath}
                      options={projectOptions}
                      compact
                      onChange={(nextPath) => setSelectedProjectPath(nextPath)}
                    />
                  </>
                ) : (
                  <span className="skills-project-picker-empty">No project open</span>
                )}
              </div>
            </div>
          )}

          {/* Per-Provider Filter Bar */}
          <div className="skills-provider-filter" role="group" aria-label="Filter skills by provider">
            {(
              [
                { id: 'all', label: 'All', count: providerCounts.all, icon: null },
                { id: 'global', label: 'Global', count: providerCounts.global, icon: <Globe size={12} /> },
                { id: 'claude', label: 'Claude', count: providerCounts.claude, icon: <ClaudeBrandIcon size={12} /> },
                {
                  id: 'antigravity',
                  label: 'Antigravity',
                  count: providerCounts.antigravity,
                  icon: <AntigravityBrandIcon size={12} />,
                },
                { id: 'codex', label: 'Codex', count: providerCounts.codex, icon: <CodexBrandIcon size={12} /> },
              ] as Array<{ id: ProviderFilter; label: string; count: number; icon: React.ReactNode }>
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={providerFilter === item.id}
                className={`skills-provider-filter-pill${providerFilter === item.id ? ' active' : ''}`}
                onClick={() => setProviderFilter(item.id)}
              >
                {item.icon}
                <span>{item.label}</span>
                <span className="skills-provider-filter-count">{item.count}</span>
              </button>
            ))}
          </div>

          {displaySkills.length > 0 && (
            <div className="skills-search-wrap">
              <Search size={13} className="skills-search-icon" aria-hidden />
              <input
                type="text"
                className="skills-filter-input skills-search-input"
                placeholder="Filter by name, description, provider, or override…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              {search && (
                <button
                  type="button"
                  className="skills-search-clear"
                  aria-label="Clear filter"
                  onClick={() => setSearch('')}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          )}
        </div>

        {(error || notice) && (
          <div className={`skills-message${error ? ' error' : ''}`}>{error || notice}</div>
        )}
      </div>

      {/* Smart ordering: User first when 0 project skills; Project first when project skills exist */}
      {userFirst ? (
        <>
          {showUserGroup && renderUserSection()}
          {showProjectGroup && renderProjectSection(true)}
        </>
      ) : (
        <>
          {showProjectGroup && renderProjectSection(false)}
          {showUserGroup && renderUserSection()}
        </>
      )}

      {/* Inline Skill Drawer */}
      {inspectedSkill && (
        <SkillDrawer
          skill={inspectedSkill}
          projectDir={selectedProjectPath}
          projectName={selectedProject?.name ?? null}
          homeDir={homeDir}
          remoteMachines={remoteMachines}
          isRemote={isRemote}
          formatBytes={formatBytes}
          onClose={() => setInspectedSkillKey(null)}
          onProviderChange={handleProviderSelectionChange}
          onGlobalToggle={handleGlobalToggle}
          onSaved={() => {
            setNotice(`Saved “${inspectedSkill.name}”.`);
            void refresh({ preserveMessage: true, silent: true });
          }}
          onCopyToScope={handleCopyToScope}
          onExportZip={handleExportZip}
          onPushToRemote={handlePushToRemote}
          onUpdateBundled={handleUpdateBundled}
          onOpenInEditor={onOpenInEditor}
          onReveal={handleReveal}
          onDelete={handleDelete}
        />
      )}

      {/* Create Skill Modal */}
      <SkillCreateModal
        open={createModalScope !== null}
        defaultScope={createModalScope ?? defaultActionScope}
        projectDir={selectedProjectPath}
        projectName={selectedProject?.name ?? null}
        onClose={() => setCreateModalScope(null)}
        onCreated={(created) => {
          setCreateModalScope(null);
          setNotice(created?.id ? `Created skill “${created.id}”.` : 'Created skill.');
          setError(null);
          void refresh({ preserveMessage: true });
        }}
        onDraftWithAgent={onDraftSkillWithAgent}
      />

      {/* Import from URL Modal */}
      <SkillImportUrlModal
        open={importUrlModalScope !== null}
        defaultScope={importUrlModalScope ?? defaultActionScope}
        projectDir={selectedProjectPath}
        projectName={selectedProject?.name ?? null}
        onClose={() => setImportUrlModalScope(null)}
        onImported={(summary) => {
          setImportUrlModalScope(null);
          setNotice(summary || 'Imported skill from URL.');
          setError(null);
          void refresh({ preserveMessage: true });
        }}
      />

      {/* Conflict Diff Modal */}
      {diffModal && (
        <div
          className="skills-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Compare skill versions"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setDiffModal(null);
          }}
        >
          <div className="skills-modal skills-modal-wide">
            <div className="skills-modal-header">
              <div className="skills-modal-title-wrap">
                <GitCompare size={15} />
                <h3>Compare SKILL.md · {diffModal.title}</h3>
              </div>
              <button
                type="button"
                className="settings-item-action"
                aria-label="Close diff"
                onClick={() => setDiffModal(null)}
              >
                <X size={14} />
              </button>
            </div>
            <div className="skills-modal-body">
              {diffModal.loading && <div className="skills-modal-status">Loading SKILL.md files…</div>}
              {diffModal.error && <div className="skills-message error">{diffModal.error}</div>}
              {!diffModal.loading && !diffModal.error && diffModal.data?.primary && diffModal.data?.other && sideBySideDiff && (
                <div className="skills-diff-grid">
                  <div className="skills-diff-pane">
                    <div className="skills-diff-pane-head">
                      <span className="provider-status-chip">{diffModal.data.primary.scope}</span>
                      <span
                        className="skills-path truncate"
                        title={shortenHomePath(diffModal.data.primary.skillFile, homeDir)}
                      >
                        {shortenHomePath(diffModal.data.primary.skillFile, homeDir)}
                      </span>
                    </div>
                    <pre className="skills-diff-pre">
                      {sideBySideDiff.left.map((line, i) => (
                        <div key={i} className={`skills-diff-line${line.changed ? ' changed' : ''}`}>
                          <span className="skills-diff-ln">{i + 1}</span>
                          <span className="skills-diff-text">{line.text || ' '}</span>
                        </div>
                      ))}
                    </pre>
                  </div>
                  <div className="skills-diff-pane">
                    <div className="skills-diff-pane-head">
                      <span className="provider-status-chip">{diffModal.data.other.scope}</span>
                      <span
                        className="skills-path truncate"
                        title={shortenHomePath(diffModal.data.other.skillFile, homeDir)}
                      >
                        {shortenHomePath(diffModal.data.other.skillFile, homeDir)}
                      </span>
                    </div>
                    <pre className="skills-diff-pre">
                      {sideBySideDiff.right.map((line, i) => (
                        <div key={i} className={`skills-diff-line${line.changed ? ' changed' : ''}`}>
                          <span className="skills-diff-ln">{i + 1}</span>
                          <span className="skills-diff-text">{line.text || ' '}</span>
                        </div>
                      ))}
                    </pre>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

export default SkillsSettings;
