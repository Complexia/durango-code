import React from 'react';
import { ArrowRightLeft, Check, ChevronDown, Loader2, Monitor, MonitorSmartphone, Settings } from 'lucide-react';
import type { ThreadRemote } from '../store';
import type { RemoteMachineEntry } from '../types';
import {
  evaluateAntigravityVersionLag,
  formatRemoteAntigravityBackupDetail,
  formatRemoteAntigravityStorageSummary,
} from '../remote-antigravity-health.js';

// Above the prompt box, left of the branch picker: which machine the thread's
// agents run on. This machine, or any machine paired under Remote control.
// - Before the first message: pick any machine to run on.
// - While a turn is actively running: open the list and click "Hand over" on
//   any online machine to seamlessly transfer and continue running there.
// - When idle/finished: click any online machine in the list to switch and
//   continue the same thread there (conversation, branch, uncommitted changes).

const statusLabel: Record<RemoteMachineEntry['status'], string> = {
  connected: 'Online',
  connecting: 'Connecting…',
  offline: 'Offline',
  error: 'Unreachable',
};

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

type Props = {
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
  /** Called for a fresh (empty) thread to change the target machine. */
  onChange: (machine: RemoteMachineEntry | null) => void;
  /**
   * Called to transfer a started thread to another machine (`null` = this
   * machine). `autoContinue` is true when triggered from "Hand over" on a
   * running thread.
   */
  onHandover: (machine: RemoteMachineEntry | null, options: { autoContinue: boolean }) => void;
  onManage: () => void;
};

const MachinePicker = React.memo(function MachinePicker({
  localName,
  machines,
  localAntigravityVersion = null,
  value,
  hasMessages,
  isRunning,
  locked,
  lockReason,
  handingOverTo = null,
  onChange,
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

  const current = value ? machines.find((machine) => machine.id === value.machineId) : null;
  const label = value ? (current?.name ?? value.machineName) : localName;
  const Icon = value ? MonitorSmartphone : Monitor;
  const title = isBusy
    ? `Handing over thread to ${handingOverTo}…`
    : locked
      ? (lockReason ?? `This thread runs on ${label}.`)
      : isRunning
        ? `Running on ${label} — click to hand over to another online machine`
        : isStarted
          ? `On ${label} — click to continue this thread on another machine`
          : 'Machine this thread’s agents run on';

  const headerNote = isRunning
    ? 'Hand over running thread'
    : isStarted
      ? 'Continue this thread on'
      : 'Run this thread’s agents on';

  const isLocalSelected = !value;
  // Remote -> Local requires the current source remote host to be online so we
  // can export its latest transcript & git state.
  const sourceRemoteOnline = !value || current?.status === 'connected';

  const triggerHandover = (machine: RemoteMachineEntry | null, autoContinue: boolean) => {
    setOpen(false);
    onHandover(machine, { autoContinue });
  };

  return (
    <div className="shell-branch-control machine-picker" ref={rootRef}>
      <button
        type="button"
        className={`shell-branch-trigger machine-picker-trigger${value ? ' remote' : ''}${isBusy ? ' handing-over' : ''}`}
        onClick={() => {
          if (!effectiveLocked) setOpen((wasOpen) => !wasOpen);
        }}
        aria-disabled={effectiveLocked}
        title={title}
        aria-haspopup={effectiveLocked ? undefined : 'menu'}
        aria-expanded={open}
      >
        {isBusy ? <Loader2 size={13} className="machine-picker-spinner" /> : <Icon size={14} />}
        <span className="truncate">{isBusy ? `Handing over to ${handingOverTo}…` : label}</span>
        {!isBusy && value && current && <span className={`machine-status-dot ${current.status}`} />}
        {!effectiveLocked && <ChevronDown size={13} className={`project-pill-chevron ${open ? 'open' : ''}`} />}
      </button>
      {open && !effectiveLocked && (
        <div className="shell-branch-picker machine-picker-menu" role="menu">
          <div className="branch-picker-note">{headerNote}</div>

          {/* Local machine ("This machine") row */}
          {isRunning && !isLocalSelected ? (
            <div
              role="menuitem"
              className={`branch-picker-item machine-picker-handover-row${sourceRemoteOnline ? '' : ' disabled'}`}
              title={
                sourceRemoteOnline
                  ? `Hand over running thread to ${localName}`
                  : `${label} must be online to hand over this thread`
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
              disabled={!isLocalSelected && isStarted && !sourceRemoteOnline}
              title={
                !isLocalSelected && isStarted && !sourceRemoteOnline
                  ? `${label} must be online to move this thread here`
                  : undefined
              }
              onClick={() => {
                if (isLocalSelected) {
                  setOpen(false);
                  return;
                }
                if (isStarted) {
                  triggerHandover(null, false);
                } else {
                  setOpen(false);
                  onChange(null);
                }
              }}
            >
              <Monitor size={13} />
              <span className="truncate">{localName}</span>
              <span className="machine-picker-hint">
                {isLocalSelected && isRunning ? (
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
            const selected = value?.machineId === machine.id;
            const online = machine.status === 'connected';
            const canTransferTo = !selected && online && sourceRemoteOnline;
            const disabledReason = !selected && isStarted
              ? !online
                ? `${machine.name} must be online to ${isRunning ? 'hand over' : 'continue'} this thread there`
                : !sourceRemoteOnline
                  ? `${label} must be online to move this thread`
                  : undefined
              : undefined;

            if (isRunning && !selected) {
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
                      {statusLabel[machine.status]}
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
                disabled={!selected && isStarted && !canTransferTo}
                title={machineTooltip(machine, localAntigravityVersion, disabledReason)}
                onClick={() => {
                  if (selected) {
                    setOpen(false);
                    return;
                  }
                  if (isStarted) {
                    triggerHandover(machine, false);
                  } else {
                    setOpen(false);
                    onChange(machine);
                  }
                }}
              >
                <MonitorSmartphone size={13} />
                <span className="truncate">{machine.name}</span>
                <span className="machine-picker-hint">
                  <span className={`machine-status-dot ${machine.status}`} />
                  {selected && isRunning ? 'Running' : statusLabel[machine.status]}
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
