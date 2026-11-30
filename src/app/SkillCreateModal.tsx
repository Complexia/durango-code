import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
// @ts-ignore -- @types/react-dom is not installed in code/
import { createPortal } from 'react-dom';
import { AlertTriangle, FolderGit2, Globe, Loader2, Sparkles, X } from 'lucide-react';
import {
  ALL_PROVIDERS_SELECTION,
  SkillProviderDropdown,
  type SkillProviderSelection,
} from './SkillProviderDropdown';
import type { SkillScope } from '../types';

export type SkillCreateModalProps = {
  open: boolean;
  defaultScope: SkillScope;
  projectDir: string | null;
  projectName: string | null;
  onClose: () => void;
  onCreated: (result: { id: string; scope: SkillScope }) => Promise<void> | void;
  onDraftWithAgent?: (input: {
    name: string;
    description: string;
    scope: SkillScope;
    projectDir: string | null;
    providers: SkillProviderSelection;
  }) => void;
};

const toSkillSlug = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);

const estimateTokens = (text: string): number => {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
};

const STARTER_PLACEHOLDER = `## When to use
Describe the exact situations where an agent should follow this skill.

## Steps
1. Inspect the relevant files first.
2. Apply the conventions and verify the result.`;

export const SkillCreateModal: React.FC<SkillCreateModalProps> = ({
  open,
  defaultScope,
  projectDir,
  projectName,
  onClose,
  onCreated,
  onDraftWithAgent,
}) => {
  const titleId = useId();
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [scope, setScope] = useState<SkillScope>('user');
  const [providers, setProviders] = useState<SkillProviderSelection>({ ...ALL_PROVIDERS_SELECTION });
  const [instructions, setInstructions] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName('');
    setDescription('');
    setScope(defaultScope === 'project' && projectDir ? 'project' : 'user');
    setProviders({ ...ALL_PROVIDERS_SELECTION });
    setInstructions('');
    setSubmitting(false);
    setError(null);
    const frame = window.requestAnimationFrame(() => {
      nameInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, defaultScope, projectDir]);

  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [open, submitting, onClose]);

  const slug = useMemo(() => toSkillSlug(name), [name]);
  const descTrimmed = description.trim();
  const descChars = descTrimmed.length;
  const descTokens = useMemo(() => estimateTokens(descTrimmed), [descTrimmed]);

  const descWarning =
    descChars > 0 && descChars < 15
      ? 'Add a bit more context (15+ chars) so agents know when to trigger this skill.'
      : descChars > 500
        ? 'Descriptions over 500 characters add extra prompt tokens on every turn.'
        : null;

  const canSubmit = Boolean(name.trim() && slug && !submitting);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    if (!window.orion?.createSkill) {
      setError('This build of Durango Code cannot create skills directly.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const effectiveScope: SkillScope = scope === 'project' && projectDir ? 'project' : 'user';
      const result = await window.orion.createSkill({
        name: name.trim(),
        id: slug,
        description: descTrimmed,
        instructions: instructions.trim(),
        scope: effectiveScope,
        projectDir: effectiveScope === 'project' ? projectDir : null,
        providers,
      });
      if (!result?.ok) {
        setError(result?.error || 'Could not create skill.');
        setSubmitting(false);
        return;
      }
      const createdId = result.id ?? slug;
      setSubmitting(false);
      onClose();
      await onCreated({ id: createdId, scope: effectiveScope });
    } catch (caught) {
      setSubmitting(false);
      setError(caught instanceof Error ? caught.message : 'Failed to create skill.');
    }
  };

  if (!open) return null;

  const modal = (
    <div
      className="skills-modal-backdrop fixed inset-0 z-[1100] flex items-center justify-center bg-[rgb(8_8_10_/_0.62)] p-6 backdrop-blur-[4px] [-webkit-app-region:no-drag]"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="skills-modal flex max-h-[88vh] w-full max-w-[540px] flex-col overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[color-mix(in_srgb,var(--bg-elevated)_94%,var(--bg-base))] text-[var(--text-primary)] [box-shadow:var(--shadow-lg),0_0_0_1px_rgb(255_255_255_/_0.04)]"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <div>
            <h2 id={titleId} className="m-0 text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
              New skill
            </h2>
            <p className="m-0 mt-0.5 text-[11.5px] text-[var(--text-muted)]">
              Create a reusable SKILL.md that agents automatically discover when relevant.
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close modal"
            className="settings-item-action"
          >
            <X size={15} />
          </button>
        </div>

        <form onSubmit={(event) => void handleSubmit(event)} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            {error && (
              <div className="rounded-[var(--radius-sm)] border border-red-500/35 bg-red-500/10 px-3 py-2 text-[12px] text-red-200">
                {error}
              </div>
            )}

            {/* Name + slug preview */}
            <div className="space-y-1.5">
              <div className="flex items-baseline justify-between gap-2">
                <label htmlFor="skill-create-name" className="text-[12px] font-medium text-[var(--text-primary)]">
                  Skill name <span className="text-red-400">*</span>
                </label>
                {slug && (
                  <span className="font-[family-name:var(--font-mono)] text-[11px] text-[var(--text-muted)]">
                    id: <span className="text-[var(--text-secondary)]">{slug}</span>
                  </span>
                )}
              </div>
              <input
                ref={nameInputRef}
                id="skill-create-name"
                type="text"
                required
                value={name}
                disabled={submitting}
                onChange={(event) => {
                  setName(event.target.value);
                  if (error) setError(null);
                }}
                placeholder="e.g. React Performance Audit"
                className="skills-filter-input"
              />
            </div>

            {/* Description */}
            <div className="space-y-1.5">
              <div className="flex items-baseline justify-between gap-2">
                <label htmlFor="skill-create-desc" className="text-[12px] font-medium text-[var(--text-primary)]">
                  Description
                </label>
                <span
                  className={`text-[10.5px] tabular-nums ${
                    descChars > 500 ? 'text-amber-300' : 'text-[var(--text-muted)]'
                  }`}
                >
                  {descChars} chars · ~{descTokens} tokens
                </span>
              </div>
              <textarea
                id="skill-create-desc"
                rows={2}
                value={description}
                disabled={submitting}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="When should agents pick this skill? e.g. Use when profiling React render performance or investigating slow UI updates."
                className="skills-filter-input resize-y leading-relaxed"
              />
              {descWarning && (
                <div className="flex items-center gap-1.5 text-[11px] text-amber-300">
                  <AlertTriangle size={11} className="shrink-0" />
                  <span>{descWarning}</span>
                </div>
              )}
            </div>

            {/* Scope + Enabled models */}
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <div className="space-y-1.5">
                <span className="block text-[12px] font-medium text-[var(--text-primary)]">Scope</span>
                <div className="mcp-add-segmented flex w-full">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => setScope('user')}
                    className={`flex-1 justify-center ${scope === 'user' ? 'active' : ''}`}
                  >
                    <Globe size={12} />
                    <span>User (all projects)</span>
                  </button>
                  <button
                    type="button"
                    disabled={submitting || !projectDir}
                    title={
                      projectDir
                        ? `Save inside ${projectName || projectDir}`
                        : 'Select a project to create project-scoped skills'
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
                <span className="block text-[12px] font-medium text-[var(--text-primary)]">Enabled models</span>
                <div>
                  <SkillProviderDropdown
                    selection={providers}
                    onChange={setProviders}
                    disabled={submitting}
                    align="left"
                    label="Enabled models"
                  />
                </div>
              </div>
            </div>

            {/* Instructions */}
            <div className="space-y-1.5">
              <label
                htmlFor="skill-create-instructions"
                className="block text-[12px] font-medium text-[var(--text-primary)]"
              >
                Instructions (Markdown)
              </label>
              <textarea
                id="skill-create-instructions"
                rows={7}
                value={instructions}
                disabled={submitting}
                spellCheck={false}
                onChange={(event) => setInstructions(event.target.value)}
                placeholder={STARTER_PLACEHOLDER}
                className="skills-filter-input resize-y font-[family-name:var(--font-mono)] text-[11.5px] leading-[1.55]"
              />
            </div>
          </div>

          {/* Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-white/[0.015] px-5 py-3.5">
            <div>
              {onDraftWithAgent && (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    const effectiveScope: SkillScope = scope === 'project' && projectDir ? 'project' : 'user';
                    onDraftWithAgent({
                      name: name.trim(),
                      description: descTrimmed,
                      scope: effectiveScope,
                      projectDir: effectiveScope === 'project' ? projectDir : null,
                      providers,
                    });
                    onClose();
                  }}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[color-mix(in_srgb,var(--accent)_38%,transparent)] bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[color-mix(in_srgb,var(--accent)_18%,transparent)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <Sparkles size={13} className="text-[var(--accent)]" />
                  <span>Draft with agent</span>
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={onClose}
                className="cursor-pointer rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-transparent px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-white/[0.06] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!canSubmit}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border-0 bg-[linear-gradient(135deg,var(--accent-strong),var(--accent-deep))] px-4 py-1.5 text-[12px] font-medium text-[var(--on-accent)] transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-45"
              >
                {submitting && <Loader2 size={12} className="animate-spin" />}
                <span>Create skill</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
};
