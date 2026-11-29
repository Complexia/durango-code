import React from 'react';
import {
  AlertTriangle,
  ChevronDown,
  FileCode2,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Layers,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useOrionStore } from '../store';
import { SelectMenu } from './SelectMenu';
import type {
  SkillConflictEntry,
  SkillEntry,
  SkillImportResult,
  SkillProviderId,
  SkillScope,
} from '../types';

// Skills are managed straight on disk (user roots: ~/.claude/skills,
// ~/.agents/skills, ~/.gemini/config/skills, ~/.gemini/skills; project roots:
// <project>/.claude/skills, <project>/.agents/skills, <project>/.gemini/skills),
// so this panel keeps its own state instead of routing through App.
export type SkillsSettingsProps = {
  formatBytes: (bytes: number | null | undefined) => string;
  onOpenInEditor: (skill: {
    path: string;
    skillFile?: string | null;
    name: string;
    readOnly?: boolean;
    readOnlyReason?: string;
  }) => void;
};

type ScopeFilter = 'all' | 'user' | 'project';

const SKILL_PROVIDERS: SkillProviderId[] = ['claude', 'antigravity', 'codex'];

const SKILL_PROVIDER_LABELS: Record<SkillProviderId, string> = {
  claude: 'Claude',
  antigravity: 'Antigravity',
  codex: 'Codex',
};

const formatSkillPathTooltip = (skill: SkillEntry) => {
  const locations = skill.locations;
  if (!Array.isArray(locations) || locations.length === 0) return skill.path;
  const lines = locations.map((loc) => {
    const suffix = loc.isSymlink ? ' (symlink)' : '';
    const state = loc.enabled ? '' : ' [inactive]';
    return `${loc.path}${suffix}${state}`;
  });
  if (skill.isExternalSymlink && skill.canonicalPath) {
    lines.push(`Target: ${skill.canonicalPath}`);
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

const isProviderShadowed = (skill: SkillEntry, provider: SkillProviderId) =>
  Boolean(skill.shadowedBy?.some((ref) => ref.provider === provider));

const getConflictSummaryBadge = (skill: SkillEntry) => {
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
      tooltip: shadowedBy.map((ref) => `${ref.reason} (${ref.path})`).join('\n'),
    };
  }
  if (divergent.length > 0) {
    return {
      tone: 'warning' as const,
      icon: 'warning' as const,
      label: divergent.length === 1 ? 'Divergent copy' : `${divergent.length} divergent copies`,
      tooltip: divergent.map((entry) => `${entry.reason} (${entry.path})`).join('\n'),
    };
  }
  if (shadows.length > 0) {
    const providers = [...new Set(shadows.map((ref) => SKILL_PROVIDER_LABELS[ref.provider]))];
    return {
      tone: 'info' as const,
      icon: 'layers' as const,
      label: providers.length === 1 ? `Overrides · ${providers[0]}` : `Overrides (${providers.length})`,
      tooltip: shadows.map((ref) => `${ref.reason} (${ref.path})`).join('\n'),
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

const filterSkillsByQuery = (items: SkillEntry[], query: string) => {
  if (!query) return items;
  return items.filter((skill) => {
    const providerNames = (skill.providers ?? []).map((provider) => SKILL_PROVIDER_LABELS[provider]).join(' ');
    const conflictText = (skill.conflicts ?? []).map((entry) => entry.reason).join(' ');
    return `${skill.name} ${skill.id} ${skill.description} ${providerNames} ${skill.scope} ${conflictText}`
      .toLowerCase()
      .includes(query);
  });
};

const SkillsSettings = React.memo(function SkillsSettings({ formatBytes, onOpenInEditor }: SkillsSettingsProps) {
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
  const [scopeFilter, setScopeFilter] = React.useState<ScopeFilter>('all');
  const [skills, setSkills] = React.useState<SkillEntry[]>([]);
  const [skillsPath, setSkillsPath] = React.useState('~/.claude/skills');
  const [projectDirError, setProjectDirError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [importingScope, setImportingScope] = React.useState<SkillScope | null>(null);
  const [busyKeys, setBusyKeys] = React.useState<Set<string>>(() => new Set());
  const [expandedConflicts, setExpandedConflicts] = React.useState<Record<string, boolean>>({});
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [search, setSearch] = React.useState('');
  const mountedRef = React.useRef(true);
  const requestSeqRef = React.useRef(0);
  const selectedProjectPathRef = React.useRef<string | null>(selectedProjectPath);
  selectedProjectPathRef.current = selectedProjectPath;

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

  // Keep selectedProjectPath synced if the store's projects change or the
  // previously chosen project was removed.
  React.useEffect(() => {
    if (!selectedProjectPath && defaultProjectPath) {
      setSelectedProjectPath(defaultProjectPath);
      return;
    }
    if (selectedProjectPath && !uniqueProjects.some((project) => project.path === selectedProjectPath)) {
      setSelectedProjectPath(defaultProjectPath);
    }
  }, [selectedProjectPath, defaultProjectPath, uniqueProjects]);

  const selectedProject = React.useMemo(
    () => uniqueProjects.find((project) => project.path === selectedProjectPath) ?? null,
    [uniqueProjects, selectedProjectPath]
  );

  const projectOptions = React.useMemo(
    () =>
      uniqueProjects.map((project) => ({
        value: project.path,
        label: project.name || project.path,
      })),
    [uniqueProjects]
  );

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // `preserveMessage` keeps an action's failure on screen: every mutation
  // re-lists afterwards, and a bare refresh would otherwise clear the error it
  // was called to report. Always read the latest `selectedProjectPathRef` so a
  // finishing mutation never refreshes a stale project after switching.
  const refresh = React.useCallback(
    async (options?: { preserveMessage?: boolean; projectDir?: string | null }) => {
      if (!window.orion?.listSkills) {
        setLoading(false);
        setError('This build of Durango Code cannot manage skills. Restart the app after updating.');
        return;
      }
      const targetProjectDir = options && 'projectDir' in options ? options.projectDir : selectedProjectPathRef.current;
      const seq = ++requestSeqRef.current;
      setLoading(true);
      try {
        const result = await window.orion.listSkills(targetProjectDir ? { projectDir: targetProjectDir } : undefined);
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        setSkills(result?.skills ?? []);
        setLoadedProjectDir(targetProjectDir ?? null);
        if (result?.skillsPath) setSkillsPath(result.skillsPath);
        setProjectDirError(result?.projectDirError ?? null);
        if (result?.ok === false) setError(result.error ?? 'Could not read your skills folder.');
        else if (!options?.preserveMessage) setError(null);
      } catch (caught) {
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (mountedRef.current && seq === requestSeqRef.current) setLoading(false);
      }
    },
    []
  );

  React.useEffect(() => {
    void refresh({ projectDir: selectedProjectPath });
  }, [refresh, selectedProjectPath]);

  // Notices report a finished action; they shouldn't linger over the next one.
  React.useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(null), 8000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const rowKeyOf = (skill: SkillEntry) => `${skill.scope}:${skill.path}`;

  const handleImport = React.useCallback(
    async (scope: SkillScope) => {
      if (!window.orion?.importSkills) return;
      const targetProjectDir = selectedProjectPathRef.current;
      if (scope === 'project' && !targetProjectDir) {
        setError('Select a project first to import a project-scoped skill.');
        return;
      }
      setImportingScope(scope);
      try {
        const result = await window.orion.importSkills({
          scope,
          ...(scope === 'project' ? { projectDir: targetProjectDir } : {}),
        });
        if (!mountedRef.current) return;
        if (result?.cancelled) return;
        if (result?.ok === false && result?.error) {
          setError(result.error);
          return;
        }
        const summary = summarizeImport(result?.results ?? []);
        setNotice(summary || 'Nothing to import.');
        await refresh();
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
      if (!window.orion?.setSkillEnabled) return;
      const key = rowKeyOf(skill);
      const targetProjectDir = skill.projectDir ?? selectedProjectPathRef.current;
      setRowBusy(key, true);
      setSkills((current) =>
        current.map((entry) => (rowKeyOf(entry) === key ? { ...entry, enabled } : entry))
      );
      let failed = false;
      try {
        const result = await window.orion.setSkillEnabled({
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
        await refresh({ preserveMessage: failed });
      }
    },
    [refresh, setRowBusy]
  );

  const handleProviderToggle = React.useCallback(
    async (skill: SkillEntry, provider: SkillProviderId) => {
      if (!window.orion?.setSkillEnabled) return;
      const key = rowKeyOf(skill);
      const nextEnabled = !isProviderEnabled(skill, provider);
      const targetProjectDir = skill.projectDir ?? selectedProjectPathRef.current;
      setRowBusy(key, true);
      setSkills((current) =>
        current.map((entry) => {
          if (rowKeyOf(entry) !== key) return entry;
          const prevClaude = isProviderEnabled(entry, 'claude');
          const prevAntigravity = isProviderEnabled(entry, 'antigravity');
          const prevCodex = isProviderEnabled(entry, 'codex');
          const nextClaude = provider === 'claude' ? nextEnabled : prevClaude;
          const nextAntigravity =
            provider === 'antigravity'
              ? nextEnabled
              : provider === 'codex' && nextEnabled
                ? true
                : prevAntigravity;
          const nextCodex =
            provider === 'codex'
              ? nextEnabled
              : provider === 'antigravity' && !nextEnabled
                ? false
                : prevCodex;
          return {
            ...entry,
            enabled: nextClaude || nextAntigravity || nextCodex,
            providerStates: {
              claude: {
                enabled: nextClaude,
                installed: entry.providerStates?.claude?.installed || nextClaude,
                roots: entry.providerStates?.claude?.roots ?? [],
              },
              antigravity: {
                enabled: nextAntigravity,
                installed: entry.providerStates?.antigravity?.installed || nextAntigravity,
                roots: entry.providerStates?.antigravity?.roots ?? [],
              },
              codex: {
                enabled: nextCodex,
                installed: entry.providerStates?.codex?.installed || nextCodex,
                roots: entry.providerStates?.codex?.roots ?? [],
              },
            },
          };
        })
      );
      let failed = false;
      try {
        const result = await window.orion.setSkillEnabled({
          id: skill.id,
          path: skill.path,
          enabled: nextEnabled,
          provider,
          scope: skill.scope,
          ...(skill.scope === 'project' ? { projectDir: targetProjectDir } : {}),
        });
        if (!mountedRef.current) return;
        failed = !result?.ok;
        if (failed) {
          setError(
            result?.error ??
              `Could not ${nextEnabled ? 'enable' : 'disable'} ${skill.name} for ${SKILL_PROVIDER_LABELS[provider]}.`
          );
        } else {
          setError(null);
        }
      } catch (caught) {
        failed = true;
        if (mountedRef.current) setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (mountedRef.current) setRowBusy(key, false);
        await refresh({ preserveMessage: failed });
      }
    },
    [refresh, setRowBusy]
  );

  const handleDelete = React.useCallback(
    async (skill: SkillEntry) => {
      if (!window.orion?.deleteSkill) return;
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
        await refresh({ preserveMessage: failed });
      }
    },
    [refresh, setRowBusy]
  );

  const handleReveal = React.useCallback(async (skill: SkillEntry) => {
    if (!window.orion?.revealSkill) return;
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
    if (!window.orion?.openSkillsFolder) return;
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

  const toggleConflictDetails = React.useCallback((key: string) => {
    setExpandedConflicts((current) => ({ ...current, [key]: !current[key] }));
  }, []);

  const projectSkillsReady = !selectedProjectPath || loadedProjectDir === selectedProjectPath;
  const userSkills = React.useMemo(() => skills.filter((skill) => skill.scope !== 'project'), [skills]);
  const projectSkills = React.useMemo(
    () => (selectedProjectPath && loadedProjectDir === selectedProjectPath ? skills.filter((skill) => skill.scope === 'project') : []),
    [skills, selectedProjectPath, loadedProjectDir]
  );
  const displaySkills = React.useMemo(() => [...userSkills, ...projectSkills], [userSkills, projectSkills]);

  const query = search.trim().toLowerCase();
  const visibleUserSkills = React.useMemo(() => filterSkillsByQuery(userSkills, query), [userSkills, query]);
  const visibleProjectSkills = React.useMemo(() => filterSkillsByQuery(projectSkills, query), [projectSkills, query]);

  const totalActiveCount = displaySkills.filter((skill) => skill.enabled).length;
  const userActiveCount = userSkills.filter((skill) => skill.enabled).length;
  const projectActiveCount = projectSkills.filter((skill) => skill.enabled).length;
  const conflictCount = displaySkills.filter((skill) => (skill.conflicts?.length ?? 0) > 0).length;

  const renderSkillRow = (skill: SkillEntry) => {
    const key = rowKeyOf(skill);
    const busy = busyKeys.has(key);
    const isReadOnly = Boolean(skill.readOnly);
    const canOpenInEditor = Boolean(skill.skillFile) && !isReadOnly;
    const conflictBadge = getConflictSummaryBadge(skill);
    const conflictsExpanded = Boolean(expandedConflicts[key]);
    const conflicts = skill.conflicts ?? [];
    const locationsTooltip = formatSkillPathTooltip(skill);

    return (
      <div key={key} className={`skills-row skills-row-skill${skill.enabled ? '' : ' inactive'}`}>
        <div className="skills-row-main">
          <div className="skills-row-head">
            <button
              type="button"
              className="skills-row-name truncate"
              disabled={!canOpenInEditor}
              title={
                canOpenInEditor
                  ? `Edit ${skill.id}/SKILL.md in the Code tab`
                  : skill.readOnlyReason || 'Cannot open SKILL.md because it points outside the project directory'
              }
              onClick={() => {
                if (canOpenInEditor) onOpenInEditor(skill);
              }}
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
          <div className="skills-row-subbar">
            <div className="skills-provider-toggles" role="group" aria-label={`Providers for ${skill.name}`}>
              {SKILL_PROVIDERS.map((provider) => {
                const active = isProviderEnabled(skill, provider);
                const shadowed = active && isProviderShadowed(skill, provider);
                const providerLabel = SKILL_PROVIDER_LABELS[provider];
                const title = isReadOnly
                  ? skill.readOnlyReason || 'Read-only skill cannot be modified'
                  : shadowed
                    ? `${providerLabel}: enabled here, but overridden by a higher-priority skill — click to disable for ${providerLabel}`
                    : active
                      ? `Enabled for ${providerLabel} — click to disable for ${providerLabel} only`
                      : `Disabled for ${providerLabel} — click to enable for ${providerLabel}`;
                return (
                  <button
                    key={provider}
                    type="button"
                    disabled={busy || isReadOnly}
                    aria-pressed={active}
                    title={title}
                    onClick={() => void handleProviderToggle(skill, provider)}
                    className={`skills-provider-toggle${active ? ' active' : ''}${shadowed ? ' shadowed' : ''}`}
                  >
                    <span className="skills-provider-dot" aria-hidden />
                    <span>{providerLabel}</span>
                    {shadowed && <AlertTriangle size={10} className="shrink-0 opacity-85" aria-hidden />}
                  </button>
                );
              })}
            </div>
            <div className="skills-row-meta truncate" title={locationsTooltip}>
              {skill.id} · {skill.files} file{skill.files === 1 ? '' : 's'} · {formatBytes(skill.bytes)}
              {skill.isExternalSymlink ? ' · linked' : ''}
            </div>
          </div>
          {conflictsExpanded && conflicts.length > 0 && (
            <div className="skills-conflict-panel">
              {conflicts.map((conflict, index) => (
                <div key={`${conflict.kind}-${conflict.provider}-${conflict.path}-${index}`} className="skills-conflict-item">
                  <span className={`skills-conflict-kind ${conflict.kind}`}>
                    {formatConflictKindLabel(conflict.kind)}
                  </span>
                  <span className="skills-conflict-provider">{SKILL_PROVIDER_LABELS[conflict.provider]}</span>
                  <span className="skills-conflict-reason">{conflict.reason}</span>
                  <span className="skills-conflict-path truncate" title={conflict.path}>
                    {conflict.path}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="skills-row-actions">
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
            title={
              canOpenInEditor
                ? 'Open in the Code tab'
                : skill.readOnlyReason || 'Cannot open SKILL.md because it points outside the project directory'
            }
            disabled={busy || !canOpenInEditor}
            onClick={() => {
              if (canOpenInEditor) onOpenInEditor(skill);
            }}
          >
            <FileCode2 size={13} />
          </button>
          <button
            type="button"
            className="settings-item-action"
            title={isReadOnly ? skill.readOnlyReason || 'Cannot reveal outside project directory' : 'Reveal'}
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
            disabled={busy || isReadOnly}
            onClick={() => void handleDelete(skill)}
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>
    );
  };

  const showUserGroup = scopeFilter === 'all' || scopeFilter === 'user';
  const showProjectGroup = scopeFilter === 'all' || scopeFilter === 'project';

  return (
    <>
      <div className="settings-group-label">Skills overview</div>
      <div className="settings-group settings-group-overflowing">
        <div className="skills-toolbar">
          <div className="skills-toolbar-main">
            <div className="skills-toolbar-total">
              {loading && displaySkills.length === 0
                ? 'Reading skills...'
                : `${displaySkills.length} skill${displaySkills.length === 1 ? '' : 's'} · ${totalActiveCount} active${
                    conflictCount > 0 ? ` · ${conflictCount} with overrides` : ''
                  }`}
            </div>
            <div className="skills-toolbar-caption">
              Toggle each skill globally or independently for <strong>Claude</strong>, <strong>Antigravity</strong>,
              and <strong>Codex</strong>. Disabling a single provider cleanly preserves other enabled providers without
              dangling symlinks.
            </div>
          </div>
          <div className="skills-toolbar-actions">
            <button
              type="button"
              className="btn secondary small"
              disabled={loading}
              onClick={() => void refresh()}
              title="Re-read user and project skills folders"
            >
              <RefreshCw size={13} className={loading ? 'spinning' : ''} />
              Refresh
            </button>
          </div>
        </div>

        <div className="skills-scope-bar">
          <div className="mcp-add-segmented" role="group" aria-label="Skill scope filter">
            {(
              [
                { id: 'all', label: `All (${displaySkills.length})` },
                { id: 'user', label: `User (${userSkills.length})` },
                { id: 'project', label: projectSkillsReady ? `Project (${projectSkills.length})` : 'Project (...)' },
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
                  onChange={(nextPath) => setSelectedProjectPath(nextPath)}
                />
              </>
            ) : (
              <span className="skills-project-picker-empty">No project open</span>
            )}
          </div>
        </div>

        {(error || notice) && (
          <div className={`skills-message${error ? ' error' : ''}`}>{error || notice}</div>
        )}

        {displaySkills.length > 0 && (
          <div className="skills-filter">
            <input
              type="text"
              className="skills-filter-input"
              placeholder="Filter skills by name, provider, or override..."
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        )}
      </div>

      {showProjectGroup && (
        <>
          <div className="settings-group-label">
            Project skills{selectedProject ? ` · ${selectedProject.name}` : ''}
          </div>
          <div className="settings-group">
            <div className="skills-toolbar skills-toolbar-compact">
              <div className="skills-toolbar-main">
                <div className="skills-toolbar-total skills-toolbar-subtitle">
                  {!selectedProject
                    ? 'No project selected'
                    : !projectSkillsReady
                      ? `Reading skills for ${selectedProject.name}...`
                      : `${projectSkills.length} project skill${projectSkills.length === 1 ? '' : 's'} · ${projectActiveCount} active`}
                </div>
                <div className="skills-toolbar-caption">
                  {selectedProject ? (
                    <>
                      Discovered from <span className="skills-path">.claude/skills</span>,{' '}
                      <span className="skills-path">.agents/skills</span>, and{' '}
                      <span className="skills-path">.gemini/skills</span> inside{' '}
                      <span className="skills-path">{selectedProject.path}</span>.
                    </>
                  ) : (
                    'Open or add a project to discover and manage project-scoped skills in .claude/skills, .agents/skills, and .gemini/skills.'
                  )}
                </div>
              </div>
              {selectedProject && (
                <div className="skills-toolbar-actions">
                  <button
                    type="button"
                    className="btn small"
                    disabled={importingScope !== null}
                    onClick={() => void handleImport('project')}
                    title="Import a skill folder, SKILL.md, or .zip archive into this project"
                  >
                    <FolderPlus size={13} />
                    {importingScope === 'project' ? 'Importing...' : 'Import to project'}
                  </button>
                  <button
                    type="button"
                    className="btn secondary small"
                    onClick={() => void handleOpenFolder('project', selectedProject.path)}
                    title="Open this project's .claude/skills folder"
                  >
                    <FolderOpen size={13} />
                    Open folder
                  </button>
                </div>
              )}
            </div>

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
                  <div className="setting-label-desc">Reading project skills for {selectedProject.name}...</div>
                </div>
              </div>
            )}

            {selectedProject && projectSkillsReady && !loading && projectSkills.length === 0 && !projectDirError && (
              <div className="setting-row">
                <div className="setting-label">
                  <div className="setting-label-desc">
                    No project skills in {selectedProject.name} yet. Import a skill to store it in{' '}
                    <span className="skills-path">.claude/skills</span> and link it into{' '}
                    <span className="skills-path">.agents/skills</span>.
                  </div>
                </div>
              </div>
            )}

            {selectedProject && projectSkillsReady && projectSkills.length > 0 && visibleProjectSkills.length === 0 && (
              <div className="setting-row">
                <div className="setting-label">
                  <div className="setting-label-desc">No project skill matches “{search.trim()}”.</div>
                </div>
              </div>
            )}

            {selectedProject && projectSkillsReady && visibleProjectSkills.length > 0 && (
              <div className="skills-list">{visibleProjectSkills.map(renderSkillRow)}</div>
            )}
          </div>
        </>
      )}

      {showUserGroup && (
        <>
          <div className="settings-group-label">User skills</div>
          <div className="settings-group">
            <div className="skills-toolbar skills-toolbar-compact">
              <div className="skills-toolbar-main">
                <div className="skills-toolbar-total skills-toolbar-subtitle">
                  {loading && userSkills.length === 0
                    ? 'Reading user skills...'
                    : `${userSkills.length} user skill${userSkills.length === 1 ? '' : 's'} · ${userActiveCount} active`}
                </div>
                <div className="skills-toolbar-caption">
                  Discovered from <span className="skills-path">{skillsPath}</span>,{' '}
                  <span className="skills-path">~/.agents/skills</span>,{' '}
                  <span className="skills-path">~/.gemini/config/skills</span>, and{' '}
                  <span className="skills-path">~/.gemini/skills</span>. Imported skills are stored in{' '}
                  <span className="skills-path">{skillsPath}</span> and linked for Antigravity and Codex.
                </div>
              </div>
              <div className="skills-toolbar-actions">
                <button
                  type="button"
                  className="btn small"
                  disabled={importingScope !== null}
                  onClick={() => void handleImport('user')}
                  title="Import a skill folder, its SKILL.md, or a .zip archive into user skills"
                >
                  <FolderPlus size={13} />
                  {importingScope === 'user' ? 'Importing...' : 'Import skill'}
                </button>
                <button
                  type="button"
                  className="btn secondary small"
                  onClick={() => void handleOpenFolder('user')}
                  title="Open your user skills folder"
                >
                  <FolderOpen size={13} />
                  Open folder
                </button>
              </div>
            </div>

            {!loading && userSkills.length === 0 && !error && (
              <div className="setting-row">
                <div className="setting-label">
                  <div className="setting-label-desc">
                    No user skills installed yet. Import a skill folder (or a .zip of one) to make it available across all
                    projects.
                  </div>
                </div>
              </div>
            )}

            {userSkills.length > 0 && visibleUserSkills.length === 0 && (
              <div className="setting-row">
                <div className="setting-label">
                  <div className="setting-label-desc">No user skill matches “{search.trim()}”.</div>
                </div>
              </div>
            )}

            {visibleUserSkills.length > 0 && (
              <div className="skills-list">{visibleUserSkills.map(renderSkillRow)}</div>
            )}
          </div>
        </>
      )}
    </>
  );
});

export default SkillsSettings;
