import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'sonner';
import { Bot, Check, ChevronDown, Folder, Loader2, Plus, Shield, X } from 'lucide-react';
import type { BotTrustTier } from '../../store';
import { botFaceDataUrl, botFaceSeed } from '../botFace';
import { ProjectBadge, ProjectMonogram } from '../ProjectBadge';
import type { DesktopBot } from '../bots';
import { patchBotSettings } from './botApiClient';
import {
  BOT_ICON_OPTIONS,
  projectOptionId,
  suggestProjectBotName,
  type BotModalState,
  type NewBotProjectOption,
} from './botCaches';
import { BotIcon } from './BotSidebarItems';

const TRUST_TIER_OPTIONS: ReadonlyArray<{
  value: BotTrustTier;
  label: string;
  desc: string;
}> = [
  {
    value: 'supervised',
    label: 'Supervised',
    desc: 'Asks before destructive commands or delegated coding changes.',
  },
  {
    value: 'workspace-write',
    label: 'Workspace Write',
    desc: 'Can edit files inside allowed projects; escalates high-risk actions.',
  },
  {
    value: 'full-access',
    label: 'Full Access',
    desc: 'Runs commands and delegated threads without asking.',
  },
];

export const BotFormModal: React.FC<{
  state: BotModalState;
  projectOptions: NewBotProjectOption[];
  onClose: () => void;
  onSaved: (bot: DesktopBot) => void;
}> = ({ state, projectOptions, onClose, onSaved }) => {
  const editingBot = state.mode === 'edit' ? state.bot : null;
  const editingProjectPath = state.mode === 'edit' ? state.projectPath : null;
  const isEditing = editingBot !== null;
  const isPrimary = editingBot?.role === 'primary';
  const initialProject = state.mode === 'create' ? state.project : null;

  // Include initialProject in selectable options if it wasn't already in projectOptions.
  const options = useMemo(() => {
    if (!initialProject) return projectOptions;
    const targetId = projectOptionId(initialProject);
    if (projectOptions.some((item) => projectOptionId(item) === targetId)) return projectOptions;
    return [initialProject, ...projectOptions];
  }, [initialProject, projectOptions]);

  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(() =>
    initialProject ? projectOptionId(initialProject) : null
  );
  const selectedProject = useMemo(
    () => (selectedProjectId ? options.find((item) => projectOptionId(item) === selectedProjectId) ?? null : null),
    [options, selectedProjectId]
  );
  const suggestedName = useMemo(
    () => (selectedProject ? suggestProjectBotName(selectedProject.name, selectedProject.existingNames) : ''),
    [selectedProject]
  );

  // If an existing bot uses an emoji outside the curated palette (e.g. ✨ on the primary bot),
  // include it so the current choice is visibly selected and can be restored while editing.
  const initialCustomEmoji = useMemo(() => {
    const existing = editingBot?.emoji ?? null;
    if (!existing) return null;
    return (BOT_ICON_OPTIONS as readonly string[]).includes(existing) ? null : existing;
  }, [editingBot?.emoji]);
  const iconOptions = useMemo<readonly string[]>(
    () => (initialCustomEmoji ? [initialCustomEmoji, ...BOT_ICON_OPTIONS] : BOT_ICON_OPTIONS),
    [initialCustomEmoji]
  );

  const [emoji, setEmoji] = useState<string | null>(() => editingBot?.emoji ?? null);
  const [name, setName] = useState(() => editingBot?.name ?? '');
  const [job, setJob] = useState(() => editingBot?.job ?? '');
  const initialTrustTier: BotTrustTier = editingBot?.trustTier ?? 'full-access';
  const [trustTier, setTrustTier] = useState<BotTrustTier>(() => initialTrustTier);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    nameRef.current?.focus();
    if (isEditing) nameRef.current?.select();
  }, [isEditing]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || busy) return;
      if (projectMenuOpen) {
        setProjectMenuOpen(false);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose, projectMenuOpen]);

  useEffect(() => {
    if (!projectMenuOpen) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (!projectMenuRef.current?.contains(event.target as Node)) setProjectMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [projectMenuOpen]);

  const trimmedName = name.trim().slice(0, 40);
  const trimmedJob = job.trim().slice(0, 8_000);
  const profileDirty = editingBot
    ? trimmedName !== editingBot.name || emoji !== (editingBot.emoji ?? null) || trimmedJob !== (editingBot.job ?? '').trim()
    : true;
  const trustTierDirty = editingBot ? trustTier !== initialTrustTier : trustTier !== 'full-access';
  const dirty = editingBot ? profileDirty || trustTierDirty : true;
  const canSubmit = !busy && (isEditing ? trimmedName.length > 0 && dirty : Boolean(selectedProject) || trimmedName.length > 0);
  const previewName = trimmedName || (editingBot ? editingBot.name : selectedProject ? suggestedName : 'New bot');
  const previewSeed = editingBot
    ? botFaceSeed({ id: editingBot.id, project: editingBot.project })
    : selectedProject?.key ?? (trimmedName || 'new-bot');
  const previewProjectPath =
    state.mode === 'edit'
      ? state.isSoleProjectBot
        ? state.projectPath
        : null
      : selectedProject && selectedProject.existingNames.length === 0
        ? selectedProject.path
        : null;

  const modalTitle = isEditing
    ? editingBot.project
      ? `Edit bot in ${editingBot.project.name}`
      : isPrimary
        ? 'Edit primary bot'
        : 'Edit bot'
    : selectedProject
      ? `New bot in ${selectedProject.name}`
      : 'New bot';

  const modalSubtitle = isEditing
    ? isPrimary
      ? 'Your main bot, across all projects.'
      : editingBot.project
        ? `Shares ${editingBot.project.name}’s notes and files, with its own conversation.`
        : 'An always-on assistant with its own conversation and instructions.'
    : selectedProject
      ? `Shares ${selectedProject.name}’s notes and files, with its own conversation.`
      : 'An always-on assistant with its own conversation and instructions.';

  const submit = async () => {
    if (busy) return;
    if (isEditing) {
      if (!trimmedName) {
        setError('Enter a name for the bot.');
        return;
      }
      if (!dirty) {
        onClose();
        return;
      }
      setBusy(true);
      setError(null);
      let savedBot: DesktopBot = { ...editingBot };
      if (profileDirty) {
        const result = await window.orion?.updateBot?.({
          botId: editingBot.id,
          name: trimmedName,
          job: trimmedJob,
          emoji,
        });
        if (!result?.ok) {
          setBusy(false);
          setError(result?.error ?? 'Couldn’t save changes.');
          return;
        }
        savedBot = result.bot ?? { ...savedBot, name: result.name ?? trimmedName, job: trimmedJob, emoji };
      }
      if (trustTierDirty) {
        const tierResult = await patchBotSettings(editingBot.id, { trustTier });
        if (!tierResult.ok) {
          if (tierResult.unavailable) {
            toast.message('Trust tier saved locally — syncs once Durango server supports trust tiers.');
            savedBot = { ...savedBot, trustTier };
          } else {
            setBusy(false);
            setError(tierResult.error ?? 'Couldn’t update trust tier.');
            return;
          }
        } else {
          savedBot = tierResult.bot ?? { ...savedBot, trustTier };
        }
      }
      setBusy(false);
      onSaved(savedBot);
      return;
    }
    if (!canSubmit) {
      if (!selectedProject && !trimmedName) setError('Enter a name for the bot.');
      return;
    }
    setBusy(true);
    setError(null);
    const result = selectedProject
      ? await window.orion?.createProjectBot?.({
          ...(selectedProject.projectId ? { projectId: selectedProject.projectId } : {}),
          ...(!selectedProject.projectId && selectedProject.key
            ? { project: { key: selectedProject.key, name: selectedProject.name, repoId: selectedProject.repoId } }
            : {}),
          ...(trimmedName ? { name: trimmedName } : {}),
          ...(trimmedJob ? { job: trimmedJob } : {}),
          ...(emoji ? { emoji } : {}),
        })
      : await window.orion?.createBot?.({
          name: trimmedName,
          ...(trimmedJob ? { job: trimmedJob } : {}),
          ...(emoji ? { emoji } : {}),
        });
    if (!result?.ok || !result.bot) {
      setBusy(false);
      setError(result?.error ?? 'Couldn’t create this bot.');
      return;
    }
    let createdBot = result.bot;
    if (trustTier !== 'full-access') {
      const tierResult = await patchBotSettings(createdBot.id, { trustTier });
      if (tierResult.ok && tierResult.bot) createdBot = tierResult.bot;
      else createdBot = { ...createdBot, trustTier };
    }
    setBusy(false);
    onSaved(createdBot);
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px] bots-font"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={modalTitle}
        className="relative w-full max-w-[680px] rounded-2xl border border-white/10 bg-[#18181b] p-6 text-neutral-100 shadow-[0_24px_64px_rgb(0_0_0_/_0.65)]"
      >
        <button
          type="button"
          aria-label="Close"
          disabled={busy}
          onClick={onClose}
          className="absolute right-4 top-4 inline-flex h-7 w-7 items-center justify-center rounded-lg text-neutral-400 hover:bg-white/[0.07] hover:text-neutral-100 disabled:opacity-40"
        >
          <X size={15} />
        </button>

        {/* Centered avatar preview */}
        <div className="flex flex-col items-center pt-1 text-center">
          <span
            className="relative inline-flex h-14 w-14 items-center justify-center rounded-2xl bg-white/[0.06] text-[28px] ring-1 ring-white/15"
            aria-hidden
          >
            <BotIcon
              bot={
                editingBot
                  ? { id: editingBot.id, emoji, name: previewName, role: editingBot.role, project: editingBot.project }
                  : { emoji, name: previewName, role: 'bot', faceSeed: previewSeed }
              }
              px={38}
              projectPath={emoji ? null : previewProjectPath}
            />
            {isPrimary && <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-amber-400 ring-2 ring-[#18181b]" />}
          </span>
          <h2 className="mt-2.5 text-[15px] font-semibold text-neutral-100">{modalTitle}</h2>
          <p className="mt-0.5 text-[12px] text-neutral-500">{modalSubtitle}</p>
        </div>

        <div className="mt-4 space-y-3.5">
          {/* Icon picker */}
          <div>
            <span className="mb-1.5 block text-[11.5px] font-medium text-neutral-400">Icon</span>
            <div className="grid grid-cols-10 gap-1" role="radiogroup" aria-label="Bot icon">
              <button
                type="button"
                role="radio"
                aria-checked={emoji === null}
                title="Auto icon"
                onClick={() => setEmoji(null)}
                className={`flex h-9 items-center justify-center rounded-lg transition-colors duration-75 ${
                  emoji === null
                    ? 'bg-white/[0.14] ring-1 ring-white/35'
                    : 'bg-white/[0.03] hover:bg-white/[0.08]'
                }`}
              >
                {editingBot ? (
                  <BotIcon
                    bot={{ id: editingBot.id, emoji: null, name: previewName, role: editingBot.role, project: editingBot.project }}
                    px={20}
                    projectPath={previewProjectPath}
                  />
                ) : (
                  <img
                    src={botFaceDataUrl(previewSeed)}
                    width={20}
                    height={20}
                    alt="Auto"
                    draggable={false}
                    className="block"
                  />
                )}
              </button>
              {iconOptions.map((option) => {
                const active = emoji === option;
                return (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    title={option}
                    onClick={() => setEmoji(active ? null : option)}
                    className={`flex h-9 items-center justify-center rounded-lg text-[17px] leading-none transition-colors duration-75 ${
                      active
                        ? 'bg-white/[0.14] ring-1 ring-white/35'
                        : 'bg-white/[0.03] hover:bg-white/[0.08]'
                    }`}
                  >
                    {option}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Name */}
          <div>
            <label className="mb-1 block text-[11.5px] font-medium text-neutral-400" htmlFor="bot-form-name">
              Name {!isEditing && selectedProject && <span className="font-normal text-neutral-500">(optional)</span>}
            </label>
            <input
              id="bot-form-name"
              ref={nameRef}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                if (error) setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void submit();
                }
              }}
              maxLength={40}
              placeholder={
                isEditing
                  ? 'Bot name'
                  : selectedProject
                    ? `e.g. Frontend, Reviewer (default: ${suggestedName})`
                    : 'e.g. X Reply Scout, Job Hunter, Daily Digest'
              }
              className="h-9 w-full rounded-lg bg-white/[0.04] px-3 text-[13.5px] text-neutral-100 ring-1 ring-white/10 outline-none placeholder:text-neutral-500 focus:ring-white/25"
            />
          </div>

          {/* Project association (custom Tailwind dropdown in create mode; read-only in edit mode) */}
          {isEditing ? (
            <div>
              <span className="mb-1 block text-[11.5px] font-medium text-neutral-400">Project</span>
              <div
                aria-disabled="true"
                className="flex h-9 w-full items-center gap-2 rounded-lg bg-white/[0.025] px-3 text-[13px] text-neutral-400 ring-1 ring-white/[0.08]"
              >
                {editingBot.project ? (
                  editingProjectPath ? (
                    <ProjectBadge project={{ name: editingBot.project.name, path: editingProjectPath }} size={15} />
                  ) : (
                    <ProjectMonogram name={editingBot.project.name} size={15} />
                  )
                ) : (
                  <Bot size={14} className="shrink-0 text-neutral-500" />
                )}
                <span className="min-w-0 flex-1 truncate">
                  {isPrimary ? 'All projects' : editingBot.project ? editingBot.project.name : 'None (projectless)'}
                </span>
              </div>
            </div>
          ) : (
            options.length > 0 && (
              <div ref={projectMenuRef} className="relative">
                <span className="mb-1 block text-[11.5px] font-medium text-neutral-400">Project</span>
                <button
                  type="button"
                  aria-haspopup="listbox"
                  aria-expanded={projectMenuOpen}
                  disabled={busy}
                  onClick={() => setProjectMenuOpen((open) => !open)}
                  className="flex h-9 w-full items-center gap-2 rounded-lg bg-white/[0.04] px-3 text-left text-[13px] text-neutral-100 ring-1 ring-white/10 transition-colors hover:bg-white/[0.06] focus:ring-white/25 disabled:opacity-40"
                >
                  {selectedProject ? (
                    selectedProject.path ? (
                      <ProjectBadge project={{ name: selectedProject.name, path: selectedProject.path }} size={15} />
                    ) : (
                      <ProjectMonogram name={selectedProject.name} size={15} />
                    )
                  ) : (
                    <Bot size={14} className="shrink-0 text-neutral-400" />
                  )}
                  <span className="min-w-0 flex-1 truncate">
                    {selectedProject ? selectedProject.name : 'None (projectless)'}
                  </span>
                  <ChevronDown
                    size={14}
                    className={`shrink-0 text-neutral-400 transition-transform duration-150 ${projectMenuOpen ? 'rotate-180' : ''}`}
                  />
                </button>
                {projectMenuOpen && (
                  <div
                    role="listbox"
                    aria-label="Project"
                    className="absolute left-0 right-0 top-[calc(100%+4px)] z-20 max-h-[220px] overflow-y-auto rounded-xl border border-white/10 bg-[#1f1f23] p-1 shadow-[0_16px_48px_rgb(0_0_0_/_0.65)]"
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={selectedProjectId === null}
                      onClick={() => {
                        setSelectedProjectId(null);
                        setProjectMenuOpen(false);
                      }}
                      className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors ${
                        selectedProjectId === null
                          ? 'bg-white/[0.09] text-neutral-50'
                          : 'text-neutral-300 hover:bg-white/[0.06]'
                      }`}
                    >
                      <Bot size={14} className="shrink-0 text-neutral-400" />
                      <span className="min-w-0 flex-1 truncate">None (projectless)</span>
                      {selectedProjectId === null && <Check size={13} className="shrink-0 text-neutral-200" />}
                    </button>
                    <div className="my-1 border-t border-white/[0.06]" />
                    {options.map((project) => {
                      const id = projectOptionId(project);
                      const active = selectedProjectId === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          role="option"
                          aria-selected={active}
                          onClick={() => {
                            setSelectedProjectId(id);
                            setProjectMenuOpen(false);
                          }}
                          className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors ${
                            active ? 'bg-white/[0.09] text-neutral-50' : 'text-neutral-300 hover:bg-white/[0.06]'
                          }`}
                        >
                          {project.path ? (
                            <ProjectBadge project={{ name: project.name, path: project.path }} size={14} />
                          ) : (
                            <ProjectMonogram name={project.name} size={14} />
                          )}
                          <span className="min-w-0 flex-1 truncate">{project.name}</span>
                          {active && <Check size={13} className="shrink-0 text-neutral-200" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )
          )}

          {/* Trust tier */}
          <div>
            <span className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-medium text-neutral-400">
              <Shield size={12} className="text-neutral-400" />
              Trust tier
            </span>
            <div className="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="Bot trust tier">
              {TRUST_TIER_OPTIONS.map((option) => {
                const active = trustTier === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={busy}
                    onClick={() => setTrustTier(option.value)}
                    className={`rounded-lg px-2.5 py-2 text-left transition-colors ${
                      active
                        ? 'bg-white/[0.11] text-neutral-100 ring-1 ring-white/30'
                        : 'bg-white/[0.03] text-neutral-300 ring-1 ring-white/[0.08] hover:bg-white/[0.06]'
                    }`}
                  >
                    <div className="text-[12px] font-medium">{option.label}</div>
                    <div className="mt-0.5 text-[10.5px] leading-snug text-neutral-400">{option.desc}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Description / system prompt */}
          <div>
            <label className="mb-1 block text-[11.5px] font-medium text-neutral-400" htmlFor="bot-form-job">
              {isPrimary ? 'Standing instructions' : 'Description / System prompt'}{' '}
              <span className="font-normal text-neutral-500">(optional)</span>
            </label>
            <textarea
              id="bot-form-job"
              value={job}
              onChange={(event) => {
                setJob(event.target.value);
                if (error) setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void submit();
                }
              }}
              rows={4}
              maxLength={8_000}
              placeholder={
                isPrimary
                  ? 'Anything you always want your primary bot to keep in mind…'
                  : editingBot?.project
                    ? `What should this bot focus on in ${editingBot.project.name}? Leave blank for general project help.`
                    : selectedProject
                      ? `What should this bot focus on in ${selectedProject.name}? Leave blank for general project help.`
                      : 'Describe what this bot does, its role, tone, or any standing instructions…'
              }
              className="w-full resize-none rounded-lg bg-white/[0.04] px-3 py-2 text-[13px] leading-relaxed text-neutral-100 ring-1 ring-white/10 outline-none placeholder:text-neutral-500 focus:ring-white/25"
            />
          </div>

          {error && <div className="rounded-lg bg-red-500/10 px-3 py-2 text-[12px] text-red-300 ring-1 ring-red-400/20">{error}</div>}
        </div>

        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="h-8 rounded-lg px-3 text-[13px] text-neutral-400 hover:bg-white/[0.06] hover:text-neutral-100 disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => void submit()}
            className="flex h-8 items-center gap-1.5 rounded-lg bg-neutral-100 px-3.5 text-[13px] font-medium text-neutral-900 hover:bg-white disabled:opacity-45"
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : isEditing ? <Check size={13} /> : <Plus size={13} />}
            {isEditing ? (busy ? 'Saving…' : 'Save changes') : busy ? 'Creating…' : 'Create bot'}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
