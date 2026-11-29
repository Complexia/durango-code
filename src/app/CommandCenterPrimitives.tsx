import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  Folder,
  GitMerge,
  Loader2,
  Sparkles,
  UserRound,
} from 'lucide-react';
import { toast } from 'sonner';
import { botFaceDataUrl, botFaceSeed } from './botFace';
import { botShipRequestText, type DesktopBot, type ThreadStarter } from './bots';
import type { ThreadChangeInfo, ThreadPipelineStage } from './commandCenter';
import { ProjectBadge, ProjectMonogram } from './ProjectBadge';
import { ProjectIcon } from './ProjectIcon';

export type StageVisual = {
  label: string;
  shortLabel: string;
  card: string;
  dot: string;
  text: string;
  tint: string;
  ring: string;
  pillBg: string;
};

export const PIPELINE_STAGES: Record<ThreadPipelineStage, StageVisual> = {
  needs: {
    label: 'needs you',
    shortLabel: 'needs you',
    card: 'Needs you',
    dot: 'bg-amber-400',
    text: 'text-amber-300',
    tint: 'bg-amber-400/[0.075]',
    ring: 'ring-amber-400/25',
    pillBg: 'bg-amber-400/12 text-amber-300 ring-amber-400/25',
  },
  ready: {
    label: 'ready to ship',
    shortLabel: 'ready to ship',
    card: 'Ready to ship',
    dot: 'bg-emerald-400',
    text: 'text-emerald-300',
    tint: 'bg-emerald-400/[0.075]',
    ring: 'ring-emerald-400/25',
    pillBg: 'bg-emerald-400/12 text-emerald-300 ring-emerald-400/25',
  },
  working: {
    label: 'working now',
    shortLabel: 'working',
    card: 'Working',
    dot: 'bg-sky-400 animate-pulse',
    text: 'text-sky-300',
    tint: 'bg-sky-400/[0.075]',
    ring: 'ring-sky-400/25',
    pillBg: 'bg-sky-400/12 text-sky-300 ring-sky-400/25',
  },
  done: {
    label: 'done, unsettled',
    shortLabel: 'done',
    card: 'Done',
    dot: 'bg-neutral-400',
    text: 'text-neutral-200',
    tint: 'bg-white/[0.035]',
    ring: 'ring-white/[0.09]',
    pillBg: 'bg-white/[0.07] text-neutral-300 ring-white/[0.1]',
  },
  snoozed: {
    label: 'snoozed',
    shortLabel: 'snoozed',
    card: 'Snoozed',
    dot: 'bg-violet-400',
    text: 'text-violet-300',
    tint: 'bg-violet-400/[0.07]',
    ring: 'ring-violet-400/25',
    pillBg: 'bg-violet-400/12 text-violet-300 ring-violet-400/25',
  },
  settled: {
    label: 'settled',
    shortLabel: 'settled',
    card: 'Settled',
    dot: 'bg-neutral-600',
    text: 'text-neutral-400',
    tint: 'bg-white/[0.025]',
    ring: 'ring-white/[0.07]',
    pillBg: 'bg-white/[0.05] text-neutral-400 ring-white/[0.08]',
  },
};

export type FaceBotLike = Pick<DesktopBot, 'emoji' | 'name' | 'role'> & {
  id?: string;
  project?: { key: string } | null;
  faceSeed?: string;
};

export const BotFaceMini: React.FC<{ bot: FaceBotLike; px?: number; projectPath?: string | null }> = ({
  bot,
  px = 16,
  projectPath,
}) => {
  if (bot.emoji) return <span className="leading-none">{bot.emoji}</span>;
  const seed = bot.faceSeed ?? (bot.id ? botFaceSeed({ id: bot.id, project: bot.project }) : bot.name);
  const face = <img src={botFaceDataUrl(seed)} width={px} height={px} alt="" draggable={false} className="block" />;
  if (!projectPath) return face;
  return (
    <ProjectIcon
      projectPath={projectPath}
      size={px}
      className="block rounded-[22%] !bg-transparent object-contain"
      fallback={face}
    />
  );
};

export const ProjectAvatarGlyph: React.FC<{
  name: string;
  path: string | null;
  bot?: FaceBotLike | null;
  projectKey?: string | null;
  size?: 'sm' | 'md';
}> = ({ name, path, bot, projectKey, size = 'md' }) => {
  const px = size === 'md' ? 24 : 16;
  const box = size === 'md' ? 'h-9 w-9 rounded-xl text-[17px]' : 'h-6 w-6 rounded-lg text-[13px]';
  if (bot) {
    return (
      <span className={`relative inline-flex shrink-0 items-center justify-center bg-white/[0.055] ring-1 ring-white/[0.09] ${box}`}>
        <BotFaceMini bot={bot} px={px} projectPath={path} />
      </span>
    );
  }
  if (projectKey) {
    return (
      <span className={`relative inline-flex shrink-0 items-center justify-center bg-white/[0.055] ring-1 ring-white/[0.09] ${box}`}>
        <BotFaceMini bot={{ emoji: null, name, role: 'bot', faceSeed: projectKey }} px={px} projectPath={path} />
      </span>
    );
  }
  return (
    <span className={`inline-flex shrink-0 items-center justify-center bg-white/[0.055] text-neutral-300 ring-1 ring-white/[0.09] ${box}`}>
      {path ? <ProjectIcon projectPath={path} size={px} className="block rounded-[22%] !bg-transparent object-contain" fallback={<Folder size={size === 'md' ? 15 : 12} />} /> : <Folder size={size === 'md' ? 15 : 12} />}
    </span>
  );
};

export const ProjectChip: React.FC<{
  name: string;
  path: string | null;
  onClick?: () => void;
}> = ({ name, path, onClick }) => {
  const inner = (
    <>
      {path ? <ProjectBadge project={{ name, path }} size={13} /> : <ProjectMonogram name={name} size={13} />}
      <span className="max-w-[140px] truncate">{name}</span>
    </>
  );
  if (onClick) {
    return (
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
        className="inline-flex h-5 items-center gap-1 rounded-md bg-white/[0.045] px-1.5 text-[11px] font-medium text-neutral-300 ring-1 ring-white/[0.07] transition-colors duration-75 hover:bg-white/[0.09] hover:text-neutral-100"
      >
        {inner}
      </button>
    );
  }
  return (
    <span className="inline-flex h-5 items-center gap-1 rounded-md bg-white/[0.045] px-1.5 text-[11px] font-medium text-neutral-300 ring-1 ring-white/[0.07]">
      {inner}
    </span>
  );
};

export const StarterBadge: React.FC<{
  starter: ThreadStarter;
  projectPath?: string | null;
  compact?: boolean;
}> = ({ starter, projectPath, compact = false }) => (
  <span
    className={`inline-flex min-w-0 items-center gap-1 text-neutral-400 ${compact ? 'text-[11px]' : 'text-[12px]'}`}
    title={starter.kind === 'bot' ? `Started by ${starter.name}` : starter.kind === 'durango' ? 'Started by Durango' : 'Started by you'}
  >
    {starter.kind === 'bot' ? (
      <>
        <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-[11px]" aria-hidden>
          {starter.bot ? <BotFaceMini bot={starter.bot} px={14} projectPath={projectPath} /> : <Bot size={12} />}
        </span>
        <span className="truncate">{starter.name}</span>
      </>
    ) : starter.kind === 'durango' ? (
      <>
        <Sparkles size={11} className="shrink-0 text-amber-300/80" />
        <span className="truncate">Durango</span>
      </>
    ) : (
      <>
        <UserRound size={11} className="shrink-0 text-neutral-500" />
        <span className="truncate">You</span>
      </>
    )}
  </span>
);

/** Crisp badge showing a thread's Durango Source change ID, state, and check/conflict status. */
export const ChangeStatusPill: React.FC<{
  change: ThreadChangeInfo;
  compact?: boolean;
}> = ({ change, compact = false }) => {
  const shortId = change.changeId.length > 14 ? `${change.changeId.slice(0, 12)}…` : change.changeId;
  const hasProblem = Boolean(change.rejection || change.conflictCount > 0);
  const tone = change.isLanded
    ? 'bg-white/[0.05] text-neutral-400 ring-white/[0.08]'
    : hasProblem
      ? 'bg-amber-400/12 text-amber-200 ring-amber-400/25'
      : change.isQueued
        ? 'bg-sky-400/12 text-sky-300 ring-sky-400/25'
        : 'bg-emerald-400/12 text-emerald-300 ring-emerald-400/25';

  const statusText = change.landing
    ? 'Landing…'
    : change.isQueued
      ? 'Queued'
      : change.isLanded
        ? 'Landed'
        : change.conflictCount > 0
          ? 'Conflict'
          : change.rejection
            ? 'Sent back'
            : 'Open';

  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 font-mono ring-1 ${tone} ${
        compact ? 'h-[19px] text-[10.5px]' : 'h-[21px] text-[11px]'
      }`}
      title={
        change.title
          ? `${change.changeId} · ${change.title}${change.checksPassed ? ' · Fast checks passed' : ''}`
          : `${change.changeId} · ${statusText}${change.checksPassed ? ' · Fast checks passed' : ''}`
      }
    >
      {change.landing ? (
        <Loader2 size={10} className="shrink-0 animate-spin" />
      ) : hasProblem ? (
        <AlertTriangle size={10} className="shrink-0" />
      ) : change.checksPassed && !change.isLanded ? (
        <CheckCircle2 size={10} className="shrink-0 text-emerald-300" />
      ) : (
        <GitMerge size={10} className="shrink-0 opacity-80" />
      )}
      <span>{shortId}</span>
      <span className="font-sans text-[10.5px] opacity-80">· {statusText}</span>
    </span>
  );
};

// Track in-flight / recently sent ships across renders so UI stays responsive.
const shippedChanges = new Map<string, 'shipping' | 'sent'>();

export const ViewChangeButton: React.FC<{
  change: ThreadChangeInfo;
  compact?: boolean;
}> = ({ change, compact = false }) => {
  const [opening, setOpening] = useState(false);
  const open = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (opening) return;
    setOpening(true);
    try {
      const result = await window.orion?.openBotChange?.({
        changeId: change.changeId,
        ...(change.url ? { url: change.url } : {}),
      });
      if (result && !result.ok) {
        toast.error(result.error ?? `Couldn't open ${change.changeId}`);
      }
    } finally {
      setOpening(false);
    }
  };
  return (
    <button
      type="button"
      onClick={(event) => void open(event)}
      disabled={opening}
      title={`View ${change.changeId} on Durango Source`}
      className={`inline-flex shrink-0 items-center gap-1 rounded-md bg-white/[0.05] font-medium text-neutral-200 ring-1 ring-white/[0.09] transition-colors duration-75 hover:bg-white/[0.1] hover:text-white disabled:opacity-50 ${
        compact ? 'h-6 px-2 text-[11px]' : 'h-7 px-2.5 text-[12px]'
      }`}
    >
      {opening ? <Loader2 size={11} className="animate-spin" /> : <ExternalLink size={11} />}
      <span>View</span>
    </button>
  );
};

/**
 * Ships an open change following Durango's Shipping rule: confirms inline,
 * then sends the confirmed ship request to the thread that made the change.
 */
export const ShipChangeButton: React.FC<{
  change: ThreadChangeInfo;
  threadId: string;
  onOpenThread?: (threadId: string) => void;
  onShipped?: () => void;
  compact?: boolean;
}> = ({ change, threadId, onOpenThread, onShipped, compact = false }) => {
  const [state, setState] = useState<'idle' | 'confirm' | 'shipping' | 'sent'>(
    () => shippedChanges.get(change.changeId) ?? (change.landing ? 'shipping' : 'idle')
  );

  useEffect(() => {
    if (change.isLanded) {
      shippedChanges.delete(change.changeId);
      setState('idle');
    }
  }, [change.changeId, change.isLanded]);

  if (!change.isReadyToShip || change.isLanded) return null;

  const runShip = async (event: React.MouseEvent) => {
    event.stopPropagation();
    setState('shipping');
    shippedChanges.set(change.changeId, 'shipping');
    const result = await window.orion
      ?.shipBotChange?.({ changeId: change.changeId, threadId })
      .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));

    if (result?.ok) {
      shippedChanges.set(change.changeId, 'sent');
      setState('sent');
      toast.success(`Shipping ${change.changeId} via its thread`, {
        description: 'The thread will land and verify it the way its project ships.',
        ...(onOpenThread ? { action: { label: 'Open thread', onClick: () => onOpenThread(threadId) } } : {}),
      });
      onShipped?.();
      return;
    }

    shippedChanges.delete(change.changeId);
    setState('idle');
    if (result && 'notHere' in result && result.notHere) {
      toast.message(`That thread runs on another computer`, {
        description: botShipRequestText({ change_id: change.changeId, thread_id: threadId }),
      });
      return;
    }
    toast.error(`Couldn't ship ${change.changeId}`, {
      description: result?.error ?? 'Could not send the ship request to its thread.',
    });
  };

  if (state === 'confirm') {
    return (
      <span
        className="inline-flex shrink-0 items-center gap-1"
        onClick={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          onClick={(event) => void runShip(event)}
          className={`inline-flex items-center gap-1 rounded-md bg-emerald-500/90 font-medium text-neutral-950 transition-colors hover:bg-emerald-400 ${
            compact ? 'h-6 px-2 text-[11px]' : 'h-7 px-2.5 text-[12px]'
          }`}
        >
          <GitMerge size={11} />
          <span>Confirm ship</span>
        </button>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            setState('idle');
          }}
          className={`inline-flex items-center rounded-md bg-white/[0.06] text-neutral-300 ring-1 ring-white/[0.09] hover:bg-white/[0.1] ${
            compact ? 'h-6 px-1.5 text-[11px]' : 'h-7 px-2 text-[12px]'
          }`}
        >
          Cancel
        </button>
      </span>
    );
  }

  if (state === 'shipping') {
    return (
      <span
        className={`inline-flex shrink-0 items-center gap-1 rounded-md bg-sky-400/12 font-medium text-sky-300 ring-1 ring-sky-400/25 ${
          compact ? 'h-6 px-2 text-[11px]' : 'h-7 px-2.5 text-[12px]'
        }`}
      >
        <Loader2 size={11} className="animate-spin" />
        <span>Shipping…</span>
      </span>
    );
  }

  if (state === 'sent') {
    return (
      <span
        className={`inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-400/12 font-medium text-emerald-300 ring-1 ring-emerald-400/25 ${
          compact ? 'h-6 px-2 text-[11px]' : 'h-7 px-2.5 text-[12px]'
        }`}
      >
        <Check size={11} />
        <span>Sent to ship</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        setState('confirm');
      }}
      title={`Ship ${change.changeId} through the thread that made it`}
      className={`inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-400/15 font-medium text-emerald-200 ring-1 ring-emerald-400/30 transition-colors duration-75 hover:bg-emerald-400/25 hover:text-emerald-100 ${
        compact ? 'h-6 px-2 text-[11px]' : 'h-7 px-2.5 text-[12px]'
      }`}
    >
      <GitMerge size={11} />
      <span>Ship</span>
    </button>
  );
};

export type DropdownOption<T extends string> = {
  value: T;
  label: string;
  hint?: string;
};

/** Clean Tailwind dropdown menu (replaces native <select> everywhere in the Command Center). */
export function CommandDropdown<T extends string>({
  label,
  value,
  options,
  onChange,
  icon,
  align = 'right',
}: {
  label: string;
  value: T;
  options: readonly DropdownOption<T>[];
  onChange: (next: T) => void;
  icon?: React.ReactNode;
  align?: 'left' | 'right';
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const selected = options.find((opt) => opt.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-white/[0.04] px-2.5 text-[12.5px] font-medium text-neutral-200 ring-1 ring-white/[0.08] transition-colors duration-75 hover:bg-white/[0.08] hover:text-white"
      >
        {icon}
        <span className="truncate">{selected?.label}</span>
        <ChevronDown size={12} className={`shrink-0 text-neutral-500 transition-transform duration-100 ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div
          role="listbox"
          className={`absolute top-[calc(100%+6px)] z-40 min-w-[170px] rounded-xl bg-[#1b1b1e] p-1 shadow-2xl ring-1 ring-white/[0.1] ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          {options.map((option) => {
            const active = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors duration-75 ${
                  active ? 'bg-white/[0.09] font-medium text-white' : 'text-neutral-300 hover:bg-white/[0.05] hover:text-white'
                }`}
              >
                <span className="min-w-0">
                  <span className="block truncate">{option.label}</span>
                  {option.hint && <span className="block truncate text-[11px] font-normal text-neutral-500">{option.hint}</span>}
                </span>
                {active && <Check size={13} className="shrink-0 text-neutral-200" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
