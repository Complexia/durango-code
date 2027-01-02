import React from 'react';
import { ArrowRightLeft, Check, ChevronDown, Loader2, Monitor, MonitorSmartphone, Network, Settings } from 'lucide-react';
import { toast } from 'sonner';
import type { RemoteControlSettings, Thread, ThreadRemote } from '../store';
import type { RemoteMachineEntry } from '../types';
import type { ComposerDraftController } from './composerDraft';
import { remoteThreadRunError } from './remote-control-policy';
import {
  evaluateAntigravityVersionLag,
  formatRemoteAntigravityBackupDetail,
  formatRemoteAntigravityStorageSummary,
} from '../remote-antigravity-health.js';
import { hasThreadHandoverState, resolvePendingHandoverTarget, type PendingHandoverTarget } from './threadHandover';

// Above the prompt box, left of the branch picker: which machine the thread's
// agents run on. This machine, or any machine paired under Remote control.
// - Before the first message: pick any machine to run on.
// - While a turn is actively running: open the list and click "Hand over" on
//   any online machine to seamlessly transfer and continue running there.
// - When idle/finished: click any online machine in the list to stage the
//   switch; the thread hands over when the user sends their next message.

const statusLabels: Record<RemoteMachineEntry['status'], string> = {
  connected: 'Online',
  connecting: 'Connecting…',
  offline: 'Offline',
  error: 'Unreachable',
};

// The real reason when Durango knows it (its tooltip has the full sentence).
const statusLabel = (machine: RemoteMachineEntry) =>
  machine.reason === 'signed_out' ? 'Signed out' : machine.reason === 'offline' ? 'Offline' : statusLabels[machine.status];

const machineTooltip = (
  machine: RemoteMachineEntry,
  localAntigravityVersion: string | null,
  extra?: string
): string | undefined => {
  const parts: string[] = [];
  if (extra) parts.push(extra);
  if (machine.error) {
    parts.push(machine.error);
    return parts.join(' · ');
  }
  const health = machine.status === 'connected' ? machine.antigravity : null;
  if (health) {
    if (!health.installed) {
      parts.push('Antigravity: Not installed');
    } else {
      parts.push(health.cliVersion ? `Antigravity v${health.cliVersion}` : 'Antigravity installed');
      if (health.planTier?.name) parts.push(health.planTier.name);
      const storage = formatRemoteAntigravityStorageSummary(health.storage);
      if (storage) parts.push(storage);
      const backupDetail = formatRemoteAntigravityBackupDetail(health.storage);
      if (backupDetail) parts.push(backupDetail);
      const lag = evaluateAntigravityVersionLag(health.cliVersion, {
        localVersion: localAntigravityVersion,
      });
      if (lag.lagging) parts.push(`Update recommended (v${lag.recommendedVersion}+)`);
    }
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
};

function automaticMember(settings: RemoteControlSettings, id: string) {
  const preference = settings.fleet?.machines?.[id];
  return preference === 'prefer' || preference === 'normal' || preference === 'spare';
}

// Placement is a one-shot suggestion for a fresh thread. Started threads and
// explicit source choices must keep using the existing handover path.
export function canChooseBestMachine(thread: Thread, settings: RemoteControlSettings, machines: RemoteMachineEntry[]) {
  const fleet = settings.fleet;
  if (!settings.enabled || !fleet?.enabled || thread.status !== 'idle' || hasThreadHandoverState(thread)) return false;
  if (
    thread.remote?.threadId || thread.parentThreadId || thread.subagent || thread.spawnedBy ||
    thread.importedFrom || thread.branchedFromThreadId || thread.handedOverTo || thread.queuedMessages?.length ||
    thread.summary.lastAgentRun || thread.pendingResumeContext || Object.keys(thread.agentSessionIds ?? {}).length ||
    remoteThreadRunError(thread.modelId)
  ) return false;
  return machines.some(({ id }) => automaticMember(settings, id));
}

type FleetPlacement = {
  thread: Thread;
  settings: RemoteControlSettings;
  projectPath?: string;
  draft: ComposerDraftController;
  // Undefined if the thread, project, settings, or current selection changed.
  currentMachines: () => RemoteMachineEntry[] | undefined;
};

function draftAllowsPlacement({ thread, draft }: FleetPlacement) {
  const snapshot = draft.getSnapshot();
  return snapshot.key === thread.id && snapshot.attachments.length === 0 && !snapshot.starting.has(thread.id);
}

export async function chooseBestMachine(
  context: FleetPlacement,
  choose: Window['orion']['fleetChoose'],
  active: () => boolean
) {
  const available = () => {
    const hosts = active() && draftAllowsPlacement(context) ? context.currentMachines() : undefined;
    return hosts && canChooseBestMachine(context.thread, context.settings, hosts) ? hosts : undefined;
  };
  if (!available()?.length) return;
  const result = await choose({ projectPath: context.projectPath, modelId: context.thread.modelId }).catch(
    (error: unknown): Awaited<ReturnType<typeof choose>> => ({
      ok: false, error: error instanceof Error ? error.message : 'Could not choose a machine.',
    })
  );
  const machines = available();
  if (!machines?.length) return;
  if (!result.ok || !result.machineId) throw new Error(result.error || 'No available machine found.');
  const machine = result.machineId === 'local'
    ? null
    : machines.find((host) =>
        host.id === result.machineId && host.status === 'connected' && automaticMember(context.settings, host.id)
      );
  if (machine === undefined) throw new Error('The selected machine is no longer available.');
  return { machine, reason: result.reason };
}

function BestAvailable({ context, localName, onSelect }: {
  context: FleetPlacement;
  localName: string;
  onSelect: (machine: RemoteMachineEntry | null) => void;
}) {
  const [busy, setBusy] = React.useState(false);
  const active = React.useRef(true);
  // Closing the menu (including a manual choice) discards the request.
  React.useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  // Keep draft subscriptions out of the app shell and the closed picker.
  const ready = React.useSyncExternalStore(context.draft.subscribe, () => draftAllowsPlacement(context));
  if (!ready) return null;

  const selectBest = async () => {
    setBusy(true);
    try {
      const selection = await chooseBestMachine(context, window.orion.fleetChoose, () => active.current);
      if (!selection || !active.current) return;
      onSelect(selection.machine);
      toast.success(`Selected ${selection.machine?.name ?? localName}`, { description: selection.reason });
    } catch (error) {
      if (active.current) toast.error(error instanceof Error ? error.message : 'Could not choose a machine.');
    } finally {
      if (active.current) setBusy(false);
    }
  };
  return (
    <button
      type="button"
      role="menuitem"
      className="branch-picker-item"
      title="Choose a machine for this thread based on available capacity, project and model"
      disabled={busy}
      onClick={() => void selectBest()}
    >
      {busy ? <Loader2 size={13} className="machine-picker-spinner" /> : <Network size={13} />}
      <span className="truncate">{busy ? 'Checking machines…' : 'Best available'}</span>
      <span className="machine-picker-hint">Fleet</span>
    </button>
  );
}

type Props = {
  bestAvailable?: FleetPlacement;
  localName: string;
  machines: RemoteMachineEntry[];
  /** Local machine's `agy` CLI version, used as version-lag baseline parity with Settings. */
  localAntigravityVersion?: string | null;
  /** The thread's machine; null = this machine. */
  value: ThreadRemote | null;
  /** True when the thread already has messages (idle or running). */
  hasMessages: boolean;
  /** True when a turn is actively running on the current machine. */
  isRunning: boolean;
  /** Hard lock (e.g. subagent thread or terminal-only CLI thread). */
  locked: boolean;
  /** Optional tooltip explaining why the picker is locked. */
  lockReason?: string;
  /** Target machine display name while a handover is actively in flight. */
  handingOverTo?: string | null;
  /** Staged machine switch for an idle started thread (executes on next send). */
  pendingTarget?: PendingHandoverTarget | null;
  /** Called for a fresh (empty) thread to change the target machine. */
  onChange: (machine: RemoteMachineEntry | null) => void;
  /** Called on an idle started thread to stage (or clear) a deferred handover. */
  onStageHandover: (machine: RemoteMachineEntry | null) => void;
  /**
   * Called to transfer a running thread immediately to another machine (`null`
   * = this machine). `autoContinue` is true when triggered from "Hand over" on
   * a running thread.
   */
  onHandover: (machine: RemoteMachineEntry | null, options: { autoContinue: boolean }) => void;
  onManage: () => void;
};

const MachinePicker = React.memo(function MachinePicker({
  bestAvailable,
  localName,
  machines,
  localAntigravityVersion = null,
  value,
  hasMessages,
  isRunning,
  locked,
  lockReason,
  handingOverTo = null,
  pendingTarget = null,
  onChange,
  onStageHandover,
  onHandover,
  onManage,
}: Props) {
  const [open, setOpen] = React.useState(false);
  const rootRef = React.useRef<HTMLDivElement>(null);

  const isBusy = Boolean(handingOverTo);
  const effectiveLocked = locked || isBusy;
  const isStarted = hasMessages || Boolean(value?.threadId) || isRunning;

  React.useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  React.useEffect(() => {
    if (effectiveLocked && open) setOpen(false);
  }, [effectiveLocked, open]);

  const actualMachineId = value?.machineId ?? null;
  const actualMachine = value ? machines.find((machine) => machine.id === value.machineId) ?? null : null;
  const actualLabel = value ? (actualMachine?.name ?? value.machineName) : localName;

  const activePendingTarget = resolvePendingHandoverTarget(actualMachineId, pendingTarget, {
    isStarted,
    isRunning,
  });

  const displayMachineId = activePendingTarget ? activePendingTarget.machineId : actualMachineId;
  const displayMachine = displayMachineId
    ? machines.find((machine) => machine.id === displayMachineId) ?? null
    : null;
  const displayLabel = activePendingTarget
    ? displayMachineId
      ? (displayMachine?.name ?? activePendingTarget.machineName)
      : localName
    : actualLabel;
  const displayIsRemote = Boolean(displayMachineId);
  const Icon = displayIsRemote ? MonitorSmartphone : Monitor;
  const title = isBusy
    ? `Handing over thread to ${handingOverTo}…`
    : locked
      ? (lockReason ?? `This thread runs on ${actualLabel}.`)
      : isRunning
        ? `Running on ${actualLabel} — click to hand over to another online machine`
        : activePendingTarget
          ? `Will hand over from ${actualLabel} to ${displayLabel} when you send your next message`
          : isStarted
            ? `On ${actualLabel} — click to continue this thread on another machine`
            : 'Machine this thread’s agents run on';

  const headerNote = isRunning
    ? 'Hand over running thread'
    : activePendingTarget
      ? 'Hand over on next message'
      : isStarted
        ? 'Continue this thread on'
        : 'Run this thread’s agents on';

  const isActualLocal = actualMachineId === null;
  const isLocalSelected = displayMachineId === null;
  // Remote -> Local requires the current source remote host to be online so we
  // can export its latest transcript & git state.
  const sourceRemoteOnline = !value || actualMachine?.status === 'connected';

  const triggerHandover = (machine: RemoteMachineEntry | null, autoContinue: boolean) => {
    setOpen(false);
    onHandover(machine, { autoContinue });
  };

  return (
    <div className="shell-branch-control machine-picker" ref={rootRef}>
      <button
        type="button"
        className={`shell-branch-trigger machine-picker-trigger${displayIsRemote ? ' remote' : ''}${isBusy ? ' handing-over' : ''}`}
        onClick={() => {
          if (!effectiveLocked) setOpen((wasOpen) => !wasOpen);
        }}
        aria-disabled={effectiveLocked}
        title={title}
        aria-haspopup={effectiveLocked ? undefined : 'menu'}
        aria-expanded={open}
      >
        {isBusy ? <Loader2 size={13} className="machine-picker-spinner" /> : <Icon size={14} />}
        <span className="truncate">{isBusy ? `Handing over to ${handingOverTo}…` : displayLabel}</span>
        {!isBusy && displayIsRemote && displayMachine && (
          <span className={`machine-status-dot ${displayMachine.status}`} />
        )}
        {!effectiveLocked && <ChevronDown size={13} className={`project-pill-chevron ${open ? 'open' : ''}`} />}
      </button>
      {open && !effectiveLocked && (
        <div className="shell-branch-picker machine-picker-menu" role="menu">
          <div className="branch-picker-note">{headerNote}</div>

          {bestAvailable && !isStarted && !pendingTarget && (
            <BestAvailable
              key={bestAvailable.thread.id}
              context={bestAvailable}
              localName={localName}
              onSelect={(machine) => {
                setOpen(false);
                onChange(machine);
              }}
            />
          )}

          {/* Local machine ("This machine") row */}
          {isRunning && !isActualLocal ? (
            <div
              role="menuitem"
              className={`branch-picker-item machine-picker-handover-row${sourceRemoteOnline ? '' : ' disabled'}`}
              title={
                sourceRemoteOnline
                  ? `Hand over running thread to ${localName}`
                  : `${actualLabel} must be online to hand over this thread`
              }
            >
              <Monitor size={13} />
              <span className="truncate">{localName}</span>
              {sourceRemoteOnline ? (
                <button
                  type="button"
                  className="machine-handover-btn"
                  onClick={() => triggerHandover(null, true)}
                >
                  <ArrowRightLeft size={11} />
                  <span>Hand over</span>
                </button>
              ) : (
                <span className="machine-picker-hint">This machine</span>
              )}
            </div>
          ) : (
            <button
              type="button"
              role="menuitem"
              className={`branch-picker-item ${isLocalSelected ? 'selected' : ''}`}
              disabled={!isActualLocal && isStarted && !sourceRemoteOnline}
              title={
                !isActualLocal && isStarted && !sourceRemoteOnline
                  ? `${actualLabel} must be online to move this thread here`
                  : undefined
              }
              onClick={() => {
                if (isLocalSelected) {
                  setOpen(false);
                  return;
                }
                setOpen(false);
                if (isStarted) {
                  onStageHandover(null);
                } else {
                  onChange(null);
                }
              }}
            >
              <Monitor size={13} />
              <span className="truncate">{localName}</span>
              <span className="machine-picker-hint">
                {isActualLocal && isRunning ? (
                  <>
                    <span className="machine-status-dot connected" />
                    Running
                  </>
                ) : (
                  'This machine'
                )}
              </span>
              {isLocalSelected && <Check size={13} />}
            </button>
          )}

          {/* Paired remote machines */}
          {machines.map((machine) => {
            const isActual = actualMachineId === machine.id;
            const selected = displayMachineId === machine.id;
            const online = machine.status === 'connected';
            const canTransferTo = !isActual && online && sourceRemoteOnline;
            const disabledReason = !isActual && isStarted
              ? !online
                ? `${machine.name} must be online to ${isRunning ? 'hand over' : 'continue'} this thread there`
                : !sourceRemoteOnline
                  ? `${actualLabel} must be online to move this thread`
                  : undefined
              : undefined;

            if (isRunning && !isActual) {
              return (
                <div
                  key={machine.id}
                  role="menuitem"
                  className={`branch-picker-item machine-picker-handover-row${canTransferTo ? '' : ' disabled'}`}
                  title={machineTooltip(
                    machine,
                    localAntigravityVersion,
                    disabledReason ?? (canTransferTo ? `Hand over running thread to ${machine.name}` : undefined)
                  )}
                >
                  <MonitorSmartphone size={13} />
                  <span className="truncate">{machine.name}</span>
                  {canTransferTo ? (
                    <button
                      type="button"
                      className="machine-handover-btn"
                      onClick={() => triggerHandover(machine, true)}
                    >
                      <ArrowRightLeft size={11} />
                      <span>Hand over</span>
                    </button>
                  ) : (
                    <span className="machine-picker-hint">
                      <span className={`machine-status-dot ${machine.status}`} />
                      {statusLabel(machine)}
                    </span>
                  )}
                </div>
              );
            }

            return (
              <button
                key={machine.id}
                type="button"
                role="menuitem"
                className={`branch-picker-item ${selected ? 'selected' : ''}`}
                disabled={!isActual && isStarted && !canTransferTo}
                title={machineTooltip(machine, localAntigravityVersion, disabledReason)}
                onClick={() => {
                  if (selected) {
                    setOpen(false);
                    return;
                  }
                  setOpen(false);
                  if (isStarted) {
                    onStageHandover(machine);
                  } else {
                    onChange(machine);
                  }
                }}
              >
                <MonitorSmartphone size={13} />
                <span className="truncate">{machine.name}</span>
                <span className="machine-picker-hint">
                  <span className={`machine-status-dot ${machine.status}`} />
                  {isActual && isRunning ? 'Running' : statusLabel(machine)}
                </span>
                {selected && <Check size={13} />}
              </button>
            );
          })}

          <div className="project-picker-divider" />
          <button
            type="button"
            role="menuitem"
            className="branch-picker-item"
            onClick={() => {
              setOpen(false);
              onManage();
            }}
          >
            <Settings size={13} />
            <span className="truncate">Pair a machine…</span>
          </button>
        </div>
      )}
    </div>
  );
});

export default MachinePicker;
