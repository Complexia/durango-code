import { useEffect, useMemo, useState } from 'react';
import { FolderOpen, Plus, RotateCcw, X } from 'lucide-react';
import {
  normalizeAntigravityScopeOverrides,
  type AntigravityScopeOverrides,
  type ProviderRuntimeOptions,
} from '../store';
import {
  ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES,
  hasAntigravityScopeOverrides,
  resolveAntigravityPreview,
  validateAntigravityAgentInput,
  validateAntigravityDirectoryInput,
} from './antigravityOverrides';
import { SelectMenu } from './SelectMenu';

type AntigravityThreadOverridesProps = {
  globalOptions?: ProviderRuntimeOptions | null;
  projectOverrides?: AntigravityScopeOverrides | null;
  threadOverrides?: AntigravityScopeOverrides | null;
  disabled?: boolean;
  onChange: (next: AntigravityScopeOverrides | undefined) => void;
};

type AgentOverrideMode = 'inherit' | 'default' | 'custom';

const agentModeFromOverride = (override: AntigravityScopeOverrides | undefined | null): AgentOverrideMode => {
  if (typeof override?.agent !== 'string') return 'inherit';
  return override.agent.trim() ? 'custom' : 'default';
};

export const AntigravityThreadOverrides = ({
  globalOptions,
  projectOverrides,
  threadOverrides,
  disabled = false,
  onChange,
}: AntigravityThreadOverridesProps) => {
  const mode = agentModeFromOverride(threadOverrides);
  const [agentDraft, setAgentDraft] = useState(
    typeof threadOverrides?.agent === 'string' ? threadOverrides.agent : ''
  );
  const [agentError, setAgentError] = useState<string | null>(null);
  const [dirDraft, setDirDraft] = useState('');
  const [dirError, setDirError] = useState<string | null>(null);

  useEffect(() => {
    const persisted = typeof threadOverrides?.agent === 'string' ? threadOverrides.agent : '';
    setAgentDraft((current) => (validateAntigravityAgentInput(current).ok ? persisted : current));
  }, [threadOverrides?.agent]);

  const preview = useMemo(
    () =>
      resolveAntigravityPreview({
        globalOptions,
        projectOverrides,
        threadOverrides,
        scope: 'thread',
      }),
    [globalOptions, projectOverrides, threadOverrides]
  );

  const localDirs = Array.isArray(threadOverrides?.additionalDirectories)
    ? threadOverrides.additionalDirectories
    : [];
  const replaceInherited = threadOverrides?.replaceAdditionalDirectories === true;
  const hasAnyOverride = hasAntigravityScopeOverrides(threadOverrides);

  const commit = (patch: Partial<AntigravityScopeOverrides> & { clearAgent?: boolean }) => {
    const base: AntigravityScopeOverrides = { ...(threadOverrides ?? {}) };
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
    onChange(normalizeAntigravityScopeOverrides(base));
  };

  const handleAgentModeChange = (nextMode: string) => {
    setAgentError(null);
    if (nextMode === 'inherit') {
      setAgentDraft('');
      commit({ clearAgent: true });
    } else if (nextMode === 'default') {
      setAgentDraft('');
      commit({ agent: '' });
    } else if (nextMode === 'custom') {
      const seed = agentDraft.trim() || preview.inheritedAgent || '';
      setAgentDraft(seed);
      commit({ agent: seed });
    }
  };

  const handleAgentInput = (raw: string) => {
    setAgentDraft(raw);
    const checked = validateAntigravityAgentInput(raw);
    if (!checked.ok) {
      setAgentError(checked.error);
      return;
    }
    setAgentError(null);
    commit({ agent: checked.value });
  };

  const addDirectory = (rawPath: string) => {
    const checked = validateAntigravityDirectoryInput(rawPath);
    if (!checked.ok) {
      setDirError(checked.error);
      return;
    }
    if (localDirs.includes(checked.value)) {
      setDirError(null);
      setDirDraft('');
      return;
    }
    const nextEffectiveCount = (replaceInherited ? 0 : preview.inheritedDirs.length) + localDirs.length + 1;
    if (nextEffectiveCount > ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES) {
      setDirError(`At most ${ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES} additional directories are allowed.`);
      return;
    }
    setDirError(null);
    commit({ additionalDirectories: [...localDirs, checked.value] });
    setDirDraft('');
  };

  const removeDirectory = (target: string) => {
    commit({ additionalDirectories: localDirs.filter((dir) => dir !== target) });
  };

  const browseDirectory = async () => {
    const picked = await window.orion?.openDirectory?.().catch(() => null);
    if (typeof picked === 'string' && picked.trim()) {
      addDirectory(picked);
    }
  };

  const inheritedAgentLabel = preview.inheritedAgent
    ? `Inherit (${preview.inheritedAgent})`
    : 'Inherit (Default agent)';

  return (
    <div className="codex-settings-section" data-testid="antigravity-thread-overrides">
      <div className="flex items-center justify-between gap-2">
        <div className="codex-settings-heading">Thread overrides</div>
        {hasAnyOverride && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              setAgentDraft('');
              setAgentError(null);
              setDirDraft('');
              setDirError(null);
              onChange(undefined);
            }}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45"
            title="Clear thread-specific Antigravity overrides"
          >
            <RotateCcw size={11} />
            Reset
          </button>
        )}
      </div>

      <div className="mt-1.5 flex flex-col gap-2.5 px-1">
        {/* --agent override */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">Agent (`--agent`)</span>
            <SelectMenu
              label="Thread Antigravity agent override"
              value={mode}
              disabled={disabled}
              options={[
                { value: 'inherit', label: inheritedAgentLabel },
                { value: 'default', label: 'Default agent (none)' },
                { value: 'custom', label: 'Custom agent…' },
              ]}
              onChange={handleAgentModeChange}
            />
          </div>
          {mode === 'custom' && (
            <>
              <input
                type="text"
                disabled={disabled}
                className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-base)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                placeholder="Agent name"
                aria-label="Thread custom Antigravity agent name"
                aria-invalid={agentError ? true : undefined}
                value={agentDraft}
                onChange={(event) => handleAgentInput(event.target.value)}
              />
              {agentError && (
                <span className="text-[11px] text-[var(--danger)]" role="alert">
                  {agentError}
                </span>
              )}
            </>
          )}
        </div>

        {/* --add-dir / ACP additionalDirectories override */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
              Extra directories (`--add-dir`)
            </span>
            {preview.inheritedDirs.length > 0 && (
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                <input
                  type="checkbox"
                  disabled={disabled}
                  checked={replaceInherited}
                  onChange={(event) => commit({ replaceAdditionalDirectories: event.target.checked })}
                  className="h-3 w-3 accent-[var(--accent)]"
                />
                <span>Replace inherited</span>
              </label>
            )}
          </div>

          {!replaceInherited && preview.inheritedDirs.length > 0 && (
            <div className="flex flex-col gap-1">
              {preview.inheritedDirs.map((entry) => (
                <div
                  key={`inherited:${entry.path}`}
                  className="flex items-center justify-between gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-base)]/60 px-2 py-1 text-[11px] text-[var(--text-muted)]"
                >
                  <span className="min-w-0 truncate font-mono" title={entry.path}>
                    {entry.path}
                  </span>
                  <span className="shrink-0 rounded bg-[var(--bg-hover)] px-1.5 py-px text-[10px] capitalize">
                    {entry.source}
                  </span>
                </div>
              ))}
            </div>
          )}

          {localDirs.length > 0 && (
            <div className="flex flex-col gap-1">
              {localDirs.map((dir) => (
                <div
                  key={`thread:${dir}`}
                  className="flex items-center justify-between gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1 text-[11.5px]"
                >
                  <span className="min-w-0 truncate font-mono text-[var(--text-primary)]" title={dir}>
                    {dir}
                  </span>
                  <button
                    type="button"
                    disabled={disabled}
                    className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    title={`Remove ${dir}`}
                    aria-label={`Remove ${dir}`}
                    onClick={() => removeDirectory(dir)}
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-center gap-1.5">
            <input
              type="text"
              disabled={disabled}
              className="min-w-0 flex-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-base)] px-2 py-1 text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              placeholder="/path/to/extra/dir"
              aria-label="Add thread Antigravity directory"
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
              disabled={disabled || !dirDraft.trim()}
              className="inline-flex h-[26px] items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
              onClick={() => addDirectory(dirDraft)}
            >
              <Plus size={11} />
              Add
            </button>
            <button
              type="button"
              disabled={disabled}
              className="inline-flex h-[26px] items-center justify-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45"
              title="Browse for directory"
              aria-label="Browse for directory"
              onClick={() => void browseDirectory()}
            >
              <FolderOpen size={11} />
            </button>
          </div>
          {dirError && (
            <span className="text-[11px] text-[var(--danger)]" role="alert">
              {dirError}
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
