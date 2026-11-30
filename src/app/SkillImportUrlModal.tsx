import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
// @ts-ignore -- @types/react-dom is not installed in code/
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  Download,
  FolderGit2,
  Globe,
  Link2,
  Loader2,
  Search,
  X,
} from 'lucide-react';
import {
  ALL_PROVIDERS_SELECTION,
  SkillProviderDropdown,
  type SkillProviderSelection,
} from './SkillProviderDropdown';
import type { SkillImportResult, SkillScope, SkillUrlPreviewEntry } from '../types';

export type SkillImportUrlModalProps = {
  open: boolean;
  defaultScope: SkillScope;
  projectDir: string | null;
  projectName: string | null;
  onClose: () => void;
  onImported: (summary: string) => Promise<void> | void;
};

const formatCompactBytes = (bytes: number | null | undefined): string => {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const summarizeImportResults = (results: SkillImportResult[], sourceLabel?: string | null): string => {
  const imported = results.filter((entry) => entry.status === 'imported');
  const replaced = results.filter((entry) => entry.status === 'replaced');
  const skipped = results.filter((entry) => entry.status === 'skipped');
  const failed = results.filter((entry) => entry.status === 'error');

  const parts: string[] = [];
  if (imported.length > 0) parts.push(`Imported ${imported.length} skill${imported.length === 1 ? '' : 's'}`);
  if (replaced.length > 0) parts.push(`replaced ${replaced.length}`);
  if (skipped.length > 0) parts.push(`skipped ${skipped.length}`);

  const prefix = parts.length > 0 ? `${parts.join(', ')}${sourceLabel ? ` from ${sourceLabel}` : ''}.` : '';
  const warnings = results
    .filter((entry) => entry.warning)
    .map((entry) => `${entry.id}: ${entry.warning}`);
  const errors = failed.map((entry) => `${entry.id}: ${entry.error || 'Import failed.'}`);

  return [prefix, ...warnings, ...errors].filter(Boolean).join(' ') || 'Import finished.';
};

export const SkillImportUrlModal: React.FC<SkillImportUrlModalProps> = ({
  open,
  defaultScope,
  projectDir,
  projectName,
  onClose,
  onImported,
}) => {
  const titleId = useId();
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const previewSeqRef = useRef(0);

  const [url, setUrl] = useState('');
  const [previewedUrl, setPreviewedUrl] = useState<string | null>(null);
  const [sourceLabel, setSourceLabel] = useState<string | null>(null);
  const [previewSkills, setPreviewSkills] = useState<SkillUrlPreviewEntry[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [scope, setScope] = useState<SkillScope>('user');
  const [providers, setProviders] = useState<SkillProviderSelection>({ ...ALL_PROVIDERS_SELECTION });
  const [overwrite, setOverwrite] = useState(false);

  const [previewing, setPreviewing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    previewSeqRef.current += 1;
    setUrl('');
    setPreviewedUrl(null);
    setSourceLabel(null);
    setPreviewSkills([]);
    setSelectedIds(new Set());
    setScope(defaultScope === 'project' && projectDir ? 'project' : 'user');
    setProviders({ ...ALL_PROVIDERS_SELECTION });
    setOverwrite(false);
    setPreviewing(false);
    setImporting(false);
    setError(null);
    const frame = window.requestAnimationFrame(() => {
      urlInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, defaultScope, projectDir]);

  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !importing) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [open, importing, onClose]);

  const trimmedUrl = url.trim();
  const isUrlStale = Boolean(previewedUrl && trimmedUrl !== previewedUrl);
  const busy = previewing || importing;

  const handlePreview = useCallback(async () => {
    if (!trimmedUrl || busy) return;
    if (!window.orion?.previewSkillUrl) {
      setError('This build of Durango Code does not support importing skills from a URL.');
      return;
    }
    const seq = ++previewSeqRef.current;
    setPreviewing(true);
    setError(null);
    try {
      const result = await window.orion.previewSkillUrl({ url: trimmedUrl });
      if (seq !== previewSeqRef.current) return;
      setPreviewing(false);
      if (!result?.ok) {
        setPreviewSkills([]);
        setSelectedIds(new Set());
        setPreviewedUrl(null);
        setSourceLabel(null);
        setError(result?.error || 'Could not inspect skills at that URL.');
        return;
      }
      const discovered = result.skills ?? [];
      setPreviewedUrl(trimmedUrl);
      setSourceLabel(result.sourceLabel ?? null);
      setPreviewSkills(discovered);
      setSelectedIds(new Set(discovered.map((entry) => entry.id)));
      if (discovered.length === 0) {
        setError('No valid SKILL.md files were found at this URL.');
      }
    } catch (caught) {
      if (seq !== previewSeqRef.current) return;
      setPreviewing(false);
      setPreviewSkills([]);
      setSelectedIds(new Set());
      setPreviewedUrl(null);
      setSourceLabel(null);
      setError(caught instanceof Error ? caught.message : 'Failed to preview URL.');
    }
  }, [trimmedUrl, busy]);

  const toggleSkillId = (id: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectedList = useMemo(
    () => previewSkills.filter((entry) => selectedIds.has(entry.id)).map((entry) => entry.id),
    [previewSkills, selectedIds]
  );

  const canImport = Boolean(
    previewedUrl && !isUrlStale && previewSkills.length > 0 && selectedList.length > 0 && !busy
  );

  const handleImport = async () => {
    if (!canImport || !previewedUrl) return;
    if (!window.orion?.importSkillFromUrl) {
      setError('This build of Durango Code does not support importing skills from a URL.');
      return;
    }
    setImporting(true);
    setError(null);
    try {
      const effectiveScope: SkillScope = scope === 'project' && projectDir ? 'project' : 'user';
      const result = await window.orion.importSkillFromUrl({
        url: previewedUrl,
        scope: effectiveScope,
        projectDir: effectiveScope === 'project' ? projectDir : null,
        providers,
        selectedIds: selectedList,
        overwrite,
      });
      setImporting(false);
      if (!result?.ok) {
        const detail =
          result?.results?.length
            ? summarizeImportResults(result.results, result.sourceLabel ?? sourceLabel)
            : result?.error || 'Could not import skills from this URL.';
        setError(detail);
        return;
      }
      const summary = summarizeImportResults(result.results ?? [], result.sourceLabel ?? sourceLabel);
      onClose();
      await onImported(summary);
    } catch (caught) {
      setImporting(false);
      setError(caught instanceof Error ? caught.message : 'Failed to import skills.');
    }
  };

  if (!open) return null;

  const allSelected = previewSkills.length > 0 && selectedList.length === previewSkills.length;

  const modal = (
    <div
      className="skills-modal-backdrop fixed inset-0 z-[1100] flex items-center justify-center bg-[rgb(8_8_10_/_0.62)] p-6 backdrop-blur-[4px] [-webkit-app-region:no-drag]"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !importing) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="skills-modal flex max-h-[88vh] w-full max-w-[560px] flex-col overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[color-mix(in_srgb,var(--bg-elevated)_94%,var(--bg-base))] text-[var(--text-primary)] [box-shadow:var(--shadow-lg),0_0_0_1px_rgb(255_255_255_/_0.04)]"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <div>
            <h2 id={titleId} className="m-0 text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
              Import skills from URL
            </h2>
            <p className="m-0 mt-0.5 text-[11.5px] text-[var(--text-muted)]">
              Paste a GitHub repo (<code className="font-[family-name:var(--font-mono)]">owner/repo</code>), tree URL,
              raw <code className="font-[family-name:var(--font-mono)]">SKILL.md</code>, or{' '}
              <code className="font-[family-name:var(--font-mono)]">.zip</code> link.
            </p>
          </div>
          <button
            type="button"
            disabled={importing}
            onClick={onClose}
            aria-label="Close modal"
            className="settings-item-action"
          >
            <X size={15} />
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* URL input + Preview button */}
          <div className="space-y-1.5">
            <label htmlFor="skill-import-url" className="block text-[12px] font-medium text-[var(--text-primary)]">
              Source URL or GitHub shorthand
            </label>
            <div className="flex items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <Link2
                  size={13}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
                />
                <input
                  ref={urlInputRef}
                  id="skill-import-url"
                  type="text"
                  value={url}
                  disabled={busy}
                  onChange={(event) => {
                    setUrl(event.target.value);
                    if (error) setError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void handlePreview();
                    }
                  }}
                  placeholder="owner/repo or https://github.com/owner/repo"
                  className="skills-filter-input !pl-8"
                />
              </div>
              <button
                type="button"
                disabled={!trimmedUrl || busy}
                onClick={() => void handlePreview()}
                className="inline-flex h-[32px] shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                {previewing ? <Loader2 size={12} className="animate-spin" /> : <Search size={12} />}
                <span>Preview</span>
              </button>
            </div>
            {isUrlStale && (
              <p className="m-0 text-[11px] text-amber-300">
                URL changed — click Preview to inspect skills from the updated source.
              </p>
            )}
          </div>

          {error && (
            <div className="rounded-[var(--radius-sm)] border border-red-500/35 bg-red-500/10 px-3 py-2 text-[12px] text-red-200">
              {error}
            </div>
          )}

          {/* Discovered skills list */}
          {previewSkills.length > 0 && (
            <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-base)_48%,transparent)] overflow-hidden">
              <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
                <div className="min-w-0 truncate text-[11.5px] font-medium text-[var(--text-secondary)]">
                  {sourceLabel ? (
                    <>
                      Found {previewSkills.length} skill{previewSkills.length === 1 ? '' : 's'} in{' '}
                      <span className="text-[var(--text-primary)]">{sourceLabel}</span>
                    </>
                  ) : (
                    <>
                      Found {previewSkills.length} skill{previewSkills.length === 1 ? '' : 's'}
                    </>
                  )}
                </div>
                {previewSkills.length > 1 && (
                  <button
                    type="button"
                    disabled={importing}
                    onClick={() => {
                      if (allSelected) setSelectedIds(new Set());
                      else setSelectedIds(new Set(previewSkills.map((entry) => entry.id)));
                    }}
                    className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-[var(--accent)] hover:underline disabled:opacity-45"
                  >
                    {allSelected ? 'Select none' : 'Select all'}
                  </button>
                )}
              </div>

              <div className="max-h-[220px] divide-y divide-[var(--border-subtle)] overflow-y-auto">
                {previewSkills.map((entry) => {
                  const checked = selectedIds.has(entry.id);
                  const warningCount = entry.diagnostics?.filter((d) => d.level !== 'info').length ?? 0;
                  return (
                    <label
                      key={entry.id}
                      className={`flex cursor-pointer items-start gap-2.5 px-3 py-2.5 transition-colors hover:bg-white/[0.035] ${
                        checked ? '' : 'opacity-65'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={importing}
                        onChange={() => toggleSkillId(entry.id)}
                        className="sr-only"
                      />
                      <span
                        className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors ${
                          checked
                            ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]'
                            : 'border-[var(--border-strong)] bg-transparent'
                        }`}
                      >
                        {checked && <Check size={11} strokeWidth={2.8} />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[12.5px] font-medium text-[var(--text-primary)]">{entry.name}</span>
                          {entry.id !== entry.name && (
                            <span className="font-[family-name:var(--font-mono)] text-[10.5px] text-[var(--text-muted)]">
                              {entry.id}
                            </span>
                          )}
                          {entry.version && <span className="provider-version">v{entry.version}</span>}
                          {warningCount > 0 && (
                            <span
                              className="inline-flex items-center gap-0.5 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300"
                              title={entry.diagnostics.map((d) => d.message).join('\n')}
                            >
                              <AlertTriangle size={9} />
                              {warningCount} warning{warningCount === 1 ? '' : 's'}
                            </span>
                          )}
                        </span>
                        {entry.description && (
                          <span className="mt-0.5 line-clamp-2 block text-[11.5px] leading-snug text-[var(--text-secondary)]">
                            {entry.description}
                          </span>
                        )}
                        <span className="mt-1 block text-[10.5px] tabular-nums text-[var(--text-muted)]">
                          {entry.files} file{entry.files === 1 ? '' : 's'} · {formatCompactBytes(entry.bytes)} · ~
                          {entry.promptTokens} tokens
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {/* Destination options */}
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <div className="space-y-1.5">
              <span className="block text-[12px] font-medium text-[var(--text-primary)]">Scope</span>
              <div className="mcp-add-segmented flex w-full">
                <button
                  type="button"
                  disabled={importing}
                  onClick={() => setScope('user')}
                  className={`flex-1 justify-center ${scope === 'user' ? 'active' : ''}`}
                >
                  <Globe size={12} />
                  <span>User</span>
                </button>
                <button
                  type="button"
                  disabled={importing || !projectDir}
                  title={
                    projectDir
                      ? `Import into ${projectName || projectDir}`
                      : 'Select a project to import project-scoped skills'
                  }
                  onClick={() => setScope('project')}
                  className={`flex-1 justify-center disabled:cursor-not-allowed disabled:opacity-40 ${
                    scope === 'project' ? 'active' : ''
                  }`}
                >
                  <FolderGit2 size={12} />
                  <span className="truncate">Project{projectName ? ` (${projectName})` : ''}</span>
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <span className="block text-[12px] font-medium text-[var(--text-primary)]">Enable for</span>
              <div>
                <SkillProviderDropdown
                  selection={providers}
                  onChange={setProviders}
                  disabled={importing}
                  align="left"
                  label="Enable imported skills for"
                />
              </div>
            </div>
          </div>

          {/* Overwrite checkbox */}
          <label className="flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-white/[0.02] px-3 py-2 text-[12px] text-[var(--text-secondary)] hover:border-[var(--border-default)]">
            <input
              type="checkbox"
              checked={overwrite}
              disabled={importing}
              onChange={(event) => setOverwrite(event.target.checked)}
              className="h-3.5 w-3.5 cursor-pointer rounded border border-[var(--border-strong)] accent-[var(--accent)]"
            />
            <span>Overwrite existing skills with the same ID</span>
          </label>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-white/[0.015] px-5 py-3.5">
          <button
            type="button"
            disabled={importing}
            onClick={onClose}
            className="cursor-pointer rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-transparent px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-white/[0.06] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!canImport}
            onClick={() => void handleImport()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border-0 bg-[linear-gradient(135deg,var(--accent-strong),var(--accent-deep))] px-4 py-1.5 text-[12px] font-medium text-[var(--on-accent)] transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {importing ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
            <span>
              Import {selectedList.length} skill{selectedList.length === 1 ? '' : 's'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
};
