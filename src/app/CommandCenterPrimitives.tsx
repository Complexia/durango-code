import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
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
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { useOrionStore } from '../store';
import { botFaceDataUrl, botFaceSeed } from './botFace';
import { botShipRequestText, newBotMessageId, type DesktopBot, type ThreadStarter } from './bots';
import { liveTranscriptPreview, type EnrichedThread, type RemoteShipTarget, type ShipEligibility, type ThreadChangeInfo, type ThreadPipelineStage } from './commandCenter';
import { formatWorkedDuration } from './threadLists';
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
    dot: 'bg-amber-500',
    text: 'text-amber-500 dark:text-amber-300',
    tint: 'bg-amber-500/[0.08]',
    ring: 'ring-amber-500/25',
    pillBg: 'bg-amber-500/15 text-amber-600 dark:text-amber-300 ring-amber-500/30',
  },
  ready: {
    label: 'ready to ship',
    shortLabel: 'ready to ship',
    card: 'Ready to ship',
    dot: 'bg-emerald-500',
    text: 'text-emerald-600 dark:text-emerald-300',
    tint: 'bg-emerald-500/[0.08]',
    ring: 'ring-emerald-500/25',
    pillBg: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 ring-emerald-500/30',
  },
  working: {
    label: 'working now',
    shortLabel: 'working',
    card: 'Working',
    dot: 'bg-sky-500 animate-pulse',
    text: 'text-sky-600 dark:text-sky-300',
    tint: 'bg-sky-500/[0.08]',
    ring: 'ring-sky-500/25',
    pillBg: 'bg-sky-500/15 text-sky-600 dark:text-sky-300 ring-sky-500/30',
  },
  done: {
    label: 'done, unsettled',
    shortLabel: 'done',
    card: 'Done',
    dot: 'bg-[var(--text-muted)]',
    text: 'text-[var(--text-primary)]',
    tint: 'bg-[color-mix(in_srgb,var(--text-primary)_4%,transparent)]',
    ring: 'ring-[var(--border-default)]',
    pillBg: 'bg-[color-mix(in_srgb,var(--text-primary)_7%,transparent)] text-[var(--text-secondary)] ring-[var(--border-default)]',
  },
  draft: {
    label: 'draft',
    shortLabel: 'draft',
    card: 'Draft',
    dot: 'bg-[var(--text-muted)] opacity-60',
    text: 'text-[var(--text-muted)]',
    tint: 'bg-[color-mix(in_srgb,var(--text-primary)_2.5%,transparent)]',
    ring: 'ring-[var(--border-subtle)]',
    pillBg: 'bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)] text-[var(--text-muted)] ring-[var(--border-subtle)]',
  },
  snoozed: {
    label: 'snoozed',
    shortLabel: 'snoozed',
    card: 'Snoozed',
    dot: 'bg-violet-500',
    text: 'text-violet-600 dark:text-violet-300',
    tint: 'bg-violet-500/[0.08]',
    ring: 'ring-violet-500/25',
    pillBg: 'bg-violet-500/15 text-violet-600 dark:text-violet-300 ring-violet-500/30',
  },
  settled: {
    label: 'settled',
    shortLabel: 'settled',
    card: 'Settled',
    dot: 'bg-[var(--text-muted)]',
    text: 'text-[var(--text-muted)]',
    tint: 'bg-[color-mix(in_srgb,var(--text-primary)_2.5%,transparent)]',
    ring: 'ring-[var(--border-subtle)]',
    pillBg: 'bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)] text-[var(--text-muted)] ring-[var(--border-subtle)]',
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
  const surface = 'bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] ring-1 ring-[var(--border-default)]';
  if (bot) {
    return (
      <span className={`relative inline-flex shrink-0 items-center justify-center ${surface} ${box}`}>
        <BotFaceMini bot={bot} px={px} projectPath={path} />
      </span>
    );
  }
  if (projectKey) {
    return (
      <span className={`relative inline-flex shrink-0 items-center justify-center ${surface} ${box}`}>
        <BotFaceMini bot={{ emoji: null, name, role: 'bot', faceSeed: projectKey }} px={px} projectPath={path} />
      </span>
    );
  }
  return (
    <span className={`inline-flex shrink-0 items-center justify-center text-[var(--text-secondary)] ${surface} ${box}`}>
      {path ? (
        <ProjectIcon
          projectPath={path}
          size={px}
          className="block rounded-[22%] !bg-transparent object-contain"
          fallback={<Folder size={size === 'md' ? 15 : 12} />}
        />
      ) : (
        <Folder size={size === 'md' ? 15 : 12} />
      )}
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
        className="inline-flex h-5 items-center gap-1 rounded-md bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] px-1.5 text-[11px] font-medium text-[var(--text-secondary)] ring-1 ring-[var(--border-default)] transition-colors duration-75 hover:bg-[color-mix(in_srgb,var(--text-primary)_11%,transparent)] hover:text-[var(--text-primary)]"
      >
        {inner}
      </button>
    );
  }
  return (
    <span className="inline-flex h-5 items-center gap-1 rounded-md bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] px-1.5 text-[11px] font-medium text-[var(--text-secondary)] ring-1 ring-[var(--border-default)]">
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
    className={`inline-flex min-w-0 items-center gap-1 text-[var(--text-secondary)] ${compact ? 'text-[11px]' : 'text-[12px]'}`}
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
        <Sparkles size={11} className="shrink-0 text-amber-500 dark:text-amber-300" />
        <span className="truncate">Durango</span>
      </>
    ) : (
      <>
        <UserRound size={11} className="shrink-0 text-[var(--text-muted)]" />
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
  const isTerminal = change.isLanded || change.isArchived || change.isAbandoned;
  const tone = isTerminal
    ? 'bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] text-[var(--text-secondary)] ring-[var(--border-default)]'
    : hasProblem
      ? 'bg-amber-500/15 text-amber-600 dark:text-amber-200 ring-amber-500/30'
      : change.isQueued
        ? 'bg-sky-500/15 text-sky-600 dark:text-sky-300 ring-sky-500/30'
        : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 ring-emerald-500/30';

  const statusText = change.landing
    ? 'Landing…'
    : change.isQueued
      ? 'Queued'
      : change.isLanded
        ? 'Landed'
        : change.isArchived
          ? 'Archived'
          : change.isAbandoned
            ? 'Abandoned'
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
      ) : change.isArchived ? (
        <Archive size={10} className="shrink-0 opacity-80" />
      ) : change.isAbandoned ? (
        <XCircle size={10} className="shrink-0 opacity-80" />
      ) : hasProblem ? (
        <AlertTriangle size={10} className="shrink-0" />
      ) : change.checksPassed && !isTerminal ? (
        <CheckCircle2 size={10} className="shrink-0 text-emerald-500 dark:text-emerald-300" />
      ) : (
        <GitMerge size={10} className="shrink-0 opacity-80" />
      )}
      <span>{shortId}</span>
      <span className="font-sans text-[10.5px] opacity-85">· {statusText}</span>
    </span>
  );
};

// Track in-flight / recently sent ships keyed by `(ownerThreadId, changeId)` so
// a new change in the same workspace or a different thread never inherits stale state.
type ShipTrackRecord = {
  state: 'shipping' | 'sent';
  sentAt: number;
};
const shippedChanges = new Map<string, ShipTrackRecord>();

export type ShipButtonPhase = 'idle' | 'confirm' | 'shipping' | 'sent';

export const shipStateKey = (ownerThreadId: string | null | undefined, changeId: string) =>
  `${ownerThreadId ?? ''}\0${changeId}`;

/**
 * Pure render-time phase resolver: binds confirmation and in-flight state strictly
 * to `activeKey = (ownerThreadId, changeId)`. If `entry.key !== activeKey`, confirmation
 * resets immediately on the same render frame (never showing Confirm for a replaced change).
 */
export const resolveShipButtonPhase = ({
  entry,
  activeKey,
  trackedRecord,
  change,
  threadStatus,
  lastRunCompletedAtMs,
}: {
  entry: { key: string; phase: ShipButtonPhase };
  activeKey: string;
  trackedRecord: ShipTrackRecord | undefined;
  change: Pick<
    ThreadChangeInfo,
    'isLanded' | 'isArchived' | 'isAbandoned' | 'isOpen' | 'landing' | 'conflictCount' | 'rejection'
  >;
  threadStatus?: string;
  lastRunCompletedAtMs?: number | null;
}): ShipButtonPhase => {
  if (change.isLanded || change.isArchived || change.isAbandoned) return 'idle';
  const resetTracked =
    trackedRecord &&
    shouldResetShipSentState({ record: trackedRecord, change, threadStatus, lastRunCompletedAtMs });
  if (entry.key !== activeKey) {
    if (trackedRecord && !resetTracked) return trackedRecord.state;
    return change.landing ? 'shipping' : 'idle';
  }
  if (entry.phase === 'sent' && resetTracked) return 'idle';
  if (entry.phase === 'idle' && trackedRecord && !resetTracked) return trackedRecord.state;
  return entry.phase;
};

/**
 * Row keyboard activation guard: only activates on Enter/Space when focus is on
 * the row itself (`target === currentTarget`), never when Enter/Space bubbles up
 * from a nested button (Ship / View / Settle / menu) inside the row.
 */
export const shouldActivateRowKeyDown = (event: {
  key: string;
  target: unknown;
  currentTarget: unknown;
}): boolean => event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ');

/**
 * Pure reconciliation helper: clears a stale `'sent'` lock if the change reached
 * terminal state, failed its turn, encountered a conflict/rejection, or completed
 * a run after `sentAt` while the change is still open (so the user can retry Ship).
 */
export const shouldResetShipSentState = ({
  record,
  change,
  threadStatus,
  lastRunCompletedAtMs,
}: {
  record: ShipTrackRecord | undefined;
  change: Pick<ThreadChangeInfo, 'isLanded' | 'isArchived' | 'isAbandoned' | 'isOpen' | 'conflictCount' | 'rejection'>;
  threadStatus?: string;
  lastRunCompletedAtMs?: number | null;
}): boolean => {
  if (!record || record.state !== 'sent') return false;
  if (change.isLanded || change.isArchived || change.isAbandoned) return true;
  if (threadStatus === 'error') return true;
  if (change.conflictCount > 0 || Boolean(change.rejection)) return true;
  if (
    change.isOpen &&
    threadStatus !== 'running' &&
    typeof lastRunCompletedAtMs === 'number' &&
    Number.isFinite(lastRunCompletedAtMs) &&
    lastRunCompletedAtMs > record.sentAt
  ) {
    return true;
  }
  return false;
};

/** Test helper to clear module-level ship tracking between unit test cases. */
export const clearShippedChangesCache = () => {
  shippedChanges.clear();
};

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
      className={`inline-flex shrink-0 items-center gap-1 rounded-md bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] font-medium text-[var(--text-primary)] ring-1 ring-[var(--border-default)] transition-colors duration-75 hover:bg-[color-mix(in_srgb,var(--text-primary)_11%,transparent)] disabled:opacity-50 ${
        compact ? 'h-6 px-2 text-[11px]' : 'h-7 px-2.5 text-[12px]'
      }`}
    >
      {opening ? <Loader2 size={11} className="animate-spin" /> : <ExternalLink size={11} />}
      <span>View</span>
    </button>
  );
};

/**
 * Ships an open change following Durango's Shipping rule: confirms inline (bound
 * strictly to `(ownerThreadId, changeId)`), routes local ships through the owning
 * thread, dispatches remote mirrored ships through the bot relay (marking sent
 * only after delivery is acknowledged), and cleanly disables ineligible changes.
 */
export const ShipChangeButton: React.FC<{
  change: ThreadChangeInfo;
  ownerThreadId: string | null;
  eligibility: ShipEligibility;
  remoteShipTarget?: RemoteShipTarget | null;
  threadStatus?: string;
  lastRunCompletedAt?: string | null;
  onOpenThread?: (threadId: string) => void;
  onShipped?: () => void;
  compact?: boolean;
}> = ({
  change,
  ownerThreadId,
  eligibility,
  remoteShipTarget,
  threadStatus,
  lastRunCompletedAt,
  onOpenThread,
  onShipped,
  compact = false,
}) => {
  const key = shipStateKey(ownerThreadId, change.changeId);
  const completedAtMs = lastRunCompletedAt ? Date.parse(lastRunCompletedAt) : null;

  const initialForKey = (k: string): ShipButtonPhase => {
    const rec = shippedChanges.get(k);
    if (
      rec &&
      shouldResetShipSentState({ record: rec, change, threadStatus, lastRunCompletedAtMs: completedAtMs })
    ) {
      shippedChanges.delete(k);
      return 'idle';
    }
    if (rec) return rec.state;
    return change.landing ? 'shipping' : 'idle';
  };

  const [stateEntry, setStateEntry] = useState<{ key: string; phase: ShipButtonPhase }>(() => ({
    key,
    phase: initialForKey(key),
  }));
  const activeKeyRef = useRef(key);
  activeKeyRef.current = key;

  const setPhaseForKey = (targetKey: string, phase: ShipButtonPhase) => {
    setStateEntry({ key: targetKey, phase });
  };

  const trackedRecord = shippedChanges.get(key);
  const state = resolveShipButtonPhase({
    entry: stateEntry,
    activeKey: key,
    trackedRecord,
    change,
    threadStatus,
    lastRunCompletedAtMs: completedAtMs,
  });

  // Sync local state entry & evict stale module-level sent lock after turn outcomes or target swaps.
  useEffect(() => {
    const rec = shippedChanges.get(key);
    if (
      rec &&
      shouldResetShipSentState({ record: rec, change, threadStatus, lastRunCompletedAtMs: completedAtMs })
    ) {
      shippedChanges.delete(key);
      setStateEntry({ key, phase: 'idle' });
      return;
    }
    if (change.isLanded || change.isArchived || change.isAbandoned) {
      shippedChanges.delete(key);
      if (stateEntry.key !== key || stateEntry.phase !== 'idle') {
        setStateEntry({ key, phase: 'idle' });
      }
      return;
    }
    if (stateEntry.key !== key) {
      setStateEntry({ key, phase: initialForKey(key) });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [change, completedAtMs, key, stateEntry.key, stateEntry.phase, threadStatus]);

  // Terminal states don't render a Ship button.
  if (change.isLanded || change.isArchived || change.isAbandoned) return null;

  // Queued or actively landing shows live progress instead of a Ship button.
  if (change.landing || change.isQueued) {
    return (
      <span
        className={`inline-flex shrink-0 items-center gap-1 rounded-md bg-sky-500/15 font-medium text-sky-600 dark:text-sky-300 ring-1 ring-sky-500/30 ${
          compact ? 'h-6 px-2 text-[11px]' : 'h-7 px-2.5 text-[12px]'
        }`}
      >
        <Loader2 size={11} className="animate-spin" />
        <span>{change.landing ? 'Landing…' : 'Queued'}</span>
      </span>
    );
  }

  // Ineligible open change (conflict, rejection, ambiguous/inherited ownership, running, error, un-routable remote):
  if (!eligibility.eligible) {
    return (
      <button
        type="button"
        disabled
        onClick={(event) => event.stopPropagation()}
        title={eligibility.reason ?? 'Cannot ship right now'}
        className={`inline-flex shrink-0 cursor-not-allowed items-center gap-1 rounded-md bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)] font-medium text-[var(--text-muted)] ring-1 ring-[var(--border-subtle)] opacity-65 ${
          compact ? 'h-6 px-2 text-[11px]' : 'h-7 px-2.5 text-[12px]'
        }`}
      >
        <GitMerge size={11} />
        <span>Ship</span>
      </button>
    );
  }

  const dispatchViaBotRelay = async (target: RemoteShipTarget, requestKey: string) => {
    if (!window.orion?.sendBotMessage) {
      shippedChanges.delete(requestKey);
      if (activeKeyRef.current === requestKey) setPhaseForKey(requestKey, 'idle');
      toast.error(`Couldn't relay ship request for ${change.changeId}`, {
        description: 'Bot messaging bridge is unavailable.',
      });
      return;
    }
    const content = botShipRequestText({
      change_id: change.changeId,
      thread_id: target.hostThreadId ?? ownerThreadId ?? undefined,
    });
    let timeZone: string | undefined;
    try {
      timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      timeZone = undefined;
    }
    const sent = await window.orion
      .sendBotMessage({
        botId: target.botId,
        messageId: newBotMessageId(),
        content,
        ...(timeZone ? { timeZone } : {}),
      })
      .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));

    if (sent?.ok) {
      shippedChanges.set(requestKey, { state: 'sent', sentAt: Date.now() });
      if (activeKeyRef.current === requestKey) setPhaseForKey(requestKey, 'sent');
      toast.success(`Sent ${change.changeId} to ${target.botName}`, {
        description: `Relaying ship request to ${target.machineName}.`,
      });
      onShipped?.();
      return;
    }

    shippedChanges.delete(requestKey);
    if (activeKeyRef.current === requestKey) setPhaseForKey(requestKey, 'idle');
    toast.error(`Couldn't relay ship request for ${change.changeId}`, {
      description: sent?.error ?? `${target.botName} did not acknowledge the request.`,
    });
  };

  const runShip = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (!ownerThreadId) return;
    const requestKey = key;
    setPhaseForKey(requestKey, 'shipping');
    shippedChanges.set(requestKey, { state: 'shipping', sentAt: Date.now() });

    if (eligibility.mode === 'remote-bot' && remoteShipTarget) {
      await dispatchViaBotRelay(remoteShipTarget, requestKey);
      return;
    }

    const result = await window.orion
      ?.shipBotChange?.({ changeId: change.changeId, threadId: ownerThreadId })
      .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));

    if (result?.ok) {
      shippedChanges.set(requestKey, { state: 'sent', sentAt: Date.now() });
      if (activeKeyRef.current === requestKey) setPhaseForKey(requestKey, 'sent');
      toast.success(`Shipping ${change.changeId} via its thread`, {
        description: 'The thread will land and verify it the way its project ships.',
        ...(onOpenThread ? { action: { label: 'Open thread', onClick: () => onOpenThread(ownerThreadId) } } : {}),
      });
      onShipped?.();
      return;
    }

    if (result && 'notHere' in result && result.notHere) {
      if (remoteShipTarget) {
        await dispatchViaBotRelay(remoteShipTarget, requestKey);
        return;
      }
      shippedChanges.delete(requestKey);
      if (activeKeyRef.current === requestKey) setPhaseForKey(requestKey, 'idle');
      toast.error(`Couldn't ship ${change.changeId}`, {
        description: 'That thread runs on another computer and has no bot relay available.',
      });
      return;
    }

    shippedChanges.delete(requestKey);
    if (activeKeyRef.current === requestKey) setPhaseForKey(requestKey, 'idle');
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
          className={`inline-flex items-center gap-1 rounded-md bg-emerald-500 font-medium text-neutral-950 transition-colors hover:bg-emerald-400 ${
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
            setPhaseForKey(key, 'idle');
          }}
          className={`inline-flex items-center rounded-md bg-[color-mix(in_srgb,var(--text-primary)_7%,transparent)] text-[var(--text-secondary)] ring-1 ring-[var(--border-default)] hover:bg-[color-mix(in_srgb,var(--text-primary)_12%,transparent)] hover:text-[var(--text-primary)] ${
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
        className={`inline-flex shrink-0 items-center gap-1 rounded-md bg-sky-500/15 font-medium text-sky-600 dark:text-sky-300 ring-1 ring-sky-500/30 ${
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
        className={`inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-500/15 font-medium text-emerald-700 dark:text-emerald-300 ring-1 ring-emerald-500/30 ${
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
        setPhaseForKey(key, 'confirm');
      }}
      title={
        eligibility.mode === 'remote-bot' && remoteShipTarget
          ? `Confirm & relay shipping ${change.changeId} via ${remoteShipTarget.botName}`
          : `Ship ${change.changeId} through the thread that made it`
      }
      className={`inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-500/15 font-medium text-emerald-700 dark:text-emerald-200 ring-1 ring-emerald-500/35 transition-colors duration-75 hover:bg-emerald-500/25 ${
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

/** Accessible custom Tailwind dropdown menu (replaces native select elements across the Command Center). */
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
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = Math.max(0, options.findIndex((opt) => opt.value === value));
  const selected = options[selectedIndex];
  const [focusedIndex, setFocusedIndex] = useState(selectedIndex);

  useEffect(() => {
    if (!open) return undefined;
    setFocusedIndex(selectedIndex);
    // Move keyboard focus into the listbox on open.
    const raf = window.requestAnimationFrame(() => {
      optionRefs.current[selectedIndex]?.focus();
    });
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open, selectedIndex]);

  const closeAndRestoreFocus = () => {
    setOpen(false);
    window.requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const handleListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = (focusedIndex + 1) % options.length;
      setFocusedIndex(next);
      optionRefs.current[next]?.focus();
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      const next = (focusedIndex - 1 + options.length) % options.length;
      setFocusedIndex(next);
      optionRefs.current[next]?.focus();
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      setFocusedIndex(0);
      optionRefs.current[0]?.focus();
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      const last = options.length - 1;
      setFocusedIndex(last);
      optionRefs.current[last]?.focus();
      return;
    }
    if (event.key === 'Tab') {
      setOpen(false);
    }
  };

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
          }
        }}
        className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)] px-2.5 text-[12.5px] font-medium text-[var(--text-primary)] ring-1 ring-[var(--border-default)] transition-colors duration-75 hover:bg-[color-mix(in_srgb,var(--text-primary)_9%,transparent)]"
      >
        {icon}
        <span className="truncate">{selected?.label}</span>
        <ChevronDown
          size={12}
          className={`shrink-0 text-[var(--text-muted)] transition-transform duration-100 ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {open && (
        <div
          role="listbox"
          aria-label={label}
          onKeyDown={handleListKeyDown}
          className={`absolute top-[calc(100%+6px)] z-40 min-w-[178px] rounded-xl bg-[var(--bg-elevated)] p-1 shadow-2xl ring-1 ring-[var(--border-strong)] ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          {options.map((option, index) => {
            const active = option.value === value;
            return (
              <button
                key={option.value}
                ref={(el) => {
                  optionRefs.current[index] = el;
                }}
                type="button"
                role="option"
                aria-selected={active}
                tabIndex={index === focusedIndex ? 0 : -1}
                onMouseEnter={() => setFocusedIndex(index)}
                onClick={() => {
                  onChange(option.value);
                  closeAndRestoreFocus();
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] outline-none transition-colors duration-75 focus-visible:bg-[var(--bg-hover)] ${
                  active
                    ? 'bg-[color-mix(in_srgb,var(--text-primary)_10%,transparent)] font-medium text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] hover:text-[var(--text-primary)]'
                }`}
              >
                <span className="min-w-0">
                  <span className="block truncate">{option.label}</span>
                  {option.hint && (
                    <span className="block truncate text-[11px] font-normal text-[var(--text-muted)]">{option.hint}</span>
                  )}
                </span>
                {active && <Check size={13} className="shrink-0 text-[var(--text-primary)]" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Isolated leaf component for an enriched thread's preview line. Static rows
 * render `item.preview` with zero timers; actively working rows tick locally
 * every 4s (while the window is visible) so elapsed duration and live step
 * text stay fresh without re-rendering BotsWorkspace or recomputing fleet memos.
 */
export const EnrichedThreadPreview: React.FC<{ item: EnrichedThread }> = React.memo(function EnrichedThreadPreview({
  item,
}) {
  const isWorking = item.stage === 'working';
  const workingSince = isWorking ? item.thread.summary.workingSince : null;
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!isWorking) return undefined;
    const timer = window.setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) setTick((value) => value + 1);
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [isWorking]);

  if (!isWorking || tick === 0) return <>{item.preview}</>;
  const elapsed =
    workingSince !== null && Number.isFinite(workingSince)
      ? formatWorkedDuration(Math.max(0, Date.now() - workingSince))
      : null;
  const transcript = useOrionStore.getState().transcripts[item.thread.id];
  const liveActivity = liveTranscriptPreview(transcript, 'working');
  if (liveActivity) return <>{elapsed ? `Working ${elapsed} · ${liveActivity}` : liveActivity}</>;
  if (item.change?.landing) return <>{`Landing ${item.change.changeId}…`}</>;
  return <>{elapsed ? `Working for ${elapsed}` : 'Working…'}</>;
});
