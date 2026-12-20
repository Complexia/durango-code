import React from 'react';
import {
  Check,
  ChevronDown,
  Code2,
  Copy,
  FolderGit2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Play,
  RefreshCw,
  Square,
  SquareArrowOutUpRight,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import type { ThreadDurangoWorkspace } from '../store';
import type { DurangoWorkspaceStatus } from '../types';
import { SourceBranchesDialog } from './SourceBranchesDialog';
import { SourceTargetDialog } from './SourceTarget';
import { confirmDialog } from './ConfirmDialog';
import { createFocusCooldown } from './focusCooldown';

// Thread header pill for the thread's Durango workspace(s) (docs/workspaces.md):
// where they are, the change held, dev server, sync with its target, landing, and
// removal. Local status refreshes instantaneously on main-process
// `~/.durango/` watch events (with a 60s fallback while visible and immediate
// refresh on focus/visibility return), and asks Durango Source for the
// change's own status only when mounted, switched, or when the menu opens.

const STATUS_POLL_MS = 60_000;
const VISIBILITY_REFRESH_COOLDOWN_MS = 2_000;
const FOCUS_REFRESH_COOLDOWN_MS = 5_000;

const isDocumentVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

const changeStatusLabel: Record<string, string> = {
  open: 'Open',
  queued: 'On the train',
  landed: 'Merged',
  archived: 'Archived',
  abandoned: 'Abandoned',
};

type Props = {
  workspace: ThreadDurangoWorkspace;
  /** All workspaces associated with this thread (defaults to `[workspace]`). */
  workspaces?: ThreadDurangoWorkspace[];
  /** Controlled viewed workspace path (lifted to App.tsx so header controls follow selection). */
  selectedPath?: string;
  /** Called when the user switches the viewed workspace in the header switcher. */
  onSelectWorkspace?: (ws: ThreadDurangoWorkspace) => void;
  /** Repository work is running or the workspace is changing. */
  disabled: boolean;
  onRemove: () => void;
  /** Remove a specific workspace when a thread owns multiple workspaces. */
  onRemoveWorkspace?: (ws: ThreadDurangoWorkspace) => void;
  /** The workspace directory is gone (removed by the agent or outside the app). */
  onMissing: () => void;
  /** Specific workspace directory is gone when a thread owns multiple workspaces. */
  onMissingWorkspace?: (ws: ThreadDurangoWorkspace) => void;
  /** Observed change status (e.g. from Source lookup or successful land) so the owning thread retains terminal status after workspace cleanup. */
  onTargetObserved?: (workspace: ThreadDurangoWorkspace, branch: string, repoId?: string) => void;
  onChangeObserved?: (change: {
    changeId: string;
    status: NonNullable<DurangoWorkspaceStatus['change']>['status'];
    url: string | null;
    title: string | null;
    sourceConfirmed?: boolean;
  }) => void;
  /** Switch to the Code tab focused on this workspace. */
  onOpenInCode?: (ws: ThreadDurangoWorkspace) => void;
};

const TERMINAL_STATUSES = new Set(['landed', 'archived', 'abandoned']);

const DurangoWorkspaceControl = React.memo(function DurangoWorkspaceControl({
  workspace,
  workspaces,
  selectedPath: controlledSelectedPath,
  onSelectWorkspace,
  disabled,
  onRemove,
  onRemoveWorkspace,
  onMissing,
  onMissingWorkspace,
  onChangeObserved,
  onTargetObserved,
  onOpenInCode,
}: Props) {
  const workspaceList = React.useMemo(() => {
    const source = workspaces && workspaces.length > 0 ? workspaces : [workspace];
    const seen = new Set<string>();
    const out: ThreadDurangoWorkspace[] = [];
    for (const item of source) {
      if (!item?.path || seen.has(item.path)) continue;
      seen.add(item.path);
      out.push(item);
    }
    return out.length > 0 ? out : [workspace];
  }, [workspace, workspaces]);

  const [internalSelectedPath, setInternalSelectedPath] = React.useState<string>(workspace.path);
  const effectiveSelectedPath = controlledSelectedPath ?? internalSelectedPath;
  const activeWorkspace = React.useMemo(
    () => workspaceList.find((item) => item.path === effectiveSelectedPath) ?? workspaceList[0] ?? workspace,
    [effectiveSelectedPath, workspace, workspaceList]
  );

  React.useEffect(() => {
    if (!workspaceList.some((item) => item.path === effectiveSelectedPath)) {
      if (onSelectWorkspace) onSelectWorkspace(workspace);
      else setInternalSelectedPath(workspace.path);
    }
  }, [effectiveSelectedPath, onSelectWorkspace, workspace, workspaceList]);

  const selectWorkspace = (item: ThreadDurangoWorkspace) => {
    setInternalSelectedPath(item.path);
    onSelectWorkspace?.(item);
  };

  const [open, setOpen] = React.useState(false);
  const [creatingChange, setCreatingChange] = React.useState(false);
  const [browsing, setBrowsing] = React.useState(false);
  const [copiedPath, setCopiedPath] = React.useState(false);
  const copiedPathTimerRef = React.useRef<number | null>(null);
  const [status, setStatus] = React.useState<DurangoWorkspaceStatus | null>(null);
  const [busy, setBusy] = React.useState<'land' | 'serve' | 'stop' | 'sync' | null>(null);
  const syncInFlightRef = React.useRef(false);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const onMissingRef = React.useRef(onMissing);
  onMissingRef.current = onMissing;
  const onMissingWorkspaceRef = React.useRef(onMissingWorkspace);
  onMissingWorkspaceRef.current = onMissingWorkspace;
  const onChangeObservedRef = React.useRef(onChangeObserved);
  onChangeObservedRef.current = onChangeObserved;
  const onTargetObservedRef = React.useRef(onTargetObserved);
  onTargetObservedRef.current = onTargetObserved;
  const activeWorkspaceRef = React.useRef(activeWorkspace);
  activeWorkspaceRef.current = activeWorkspace;
  const focusCooldownRef = React.useRef(createFocusCooldown(FOCUS_REFRESH_COOLDOWN_MS));
  const visibilityCooldownRef = React.useRef(createFocusCooldown(VISIBILITY_REFRESH_COOLDOWN_MS));
  const lastPorts = activeWorkspace.portBase + activeWorkspace.portBlock - 1;
  const localUrl = `http://127.0.0.1:${activeWorkspace.portBase}`;

  const refresh = React.useCallback(
    async (remote = false) => {
      focusCooldownRef.current.mark();
      visibilityCooldownRef.current.mark();
      const target = activeWorkspaceRef.current;
      const next = await window.orion
        ?.durangoWorkspaceStatus?.({ path: target.path, name: target.name, repo: target.repo, remote })
        .catch(() => null);
      if (activeWorkspaceRef.current.path !== target.path) return;
      if (next?.ok && !next.exists) {
        if (onMissingWorkspaceRef.current) onMissingWorkspaceRef.current(target);
        else onMissingRef.current();
      }
      if (next?.ok) {
        if (next.targetBranch && !target.targetBranch) {
          onTargetObservedRef.current?.(target, next.targetBranch, next.sourceRepoId);
        }
        if (next.change) {
          onChangeObservedRef.current?.({
            changeId: next.change.changeId,
            status: next.change.status,
            url: next.change.url,
            title: next.change.title,
            sourceConfirmed: remote,
          });
        }
        // A local poll keeps the URL, title, and any confirmed terminal status the last remote lookup found.
        setStatus((current) =>
          !remote && next.change && current?.change?.changeId === next.change.changeId
            ? {
                ...next,
                change: {
                  ...next.change,
                  branch: current.change.branch,
                  url: current.change.url,
                  title: current.change.title,
                  status:
                    current.change.status && TERMINAL_STATUSES.has(current.change.status)
                      ? current.change.status
                      : (next.change.status ?? current.change.status),
                },
              }
            : next
        );
      }
    },
    [activeWorkspace.name, activeWorkspace.path, activeWorkspace.repo]
  );

  React.useEffect(() => {
    setStatus(null);
    focusCooldownRef.current.reset();
    visibilityCooldownRef.current.reset();
    void refresh(true);
    const timer = window.setInterval(() => {
      if (isDocumentVisible()) void refresh(false);
    }, STATUS_POLL_MS);
    const onVisibilityChange = () => {
      if (!isDocumentVisible()) return;
      visibilityCooldownRef.current.trigger(() => {
        if (isDocumentVisible()) void refresh(false);
      });
    };
    const onFocus = () => {
      if (!isDocumentVisible()) return;
      focusCooldownRef.current.trigger(() => {
        if (isDocumentVisible()) void refresh(false);
      });
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocus);
    const unsubscribeExited = window.orion?.onDurangoWorkspaceServerExited?.(({ path, code, error }) => {
      if (path !== activeWorkspace.path) return;
      if (code) toast.error(`The ${activeWorkspace.name} dev server stopped`, { description: error ?? undefined });
      void refresh(false);
    });
    const unsubscribeChanged = window.orion?.onDurangoWorkspaceChanged?.(() => {
      if (isDocumentVisible()) void refresh(false);
    });
    return () => {
      focusCooldownRef.current.cancel();
      visibilityCooldownRef.current.cancel();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
      unsubscribeExited?.();
      unsubscribeChanged?.();
    };
  }, [refresh, activeWorkspace.name, activeWorkspace.path]);

  React.useEffect(() => {
    return () => {
      if (copiedPathTimerRef.current !== null) window.clearTimeout(copiedPathTimerRef.current);
    };
  }, []);

  React.useEffect(() => {
    if (!open) return undefined;
    void refresh(true);
    const handlePointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, refresh]);

  const copyWorkspacePath = async () => {
    try {
      await navigator.clipboard.writeText(activeWorkspace.path);
      setCopiedPath(true);
      toast.success('Copied workspace path');
      if (copiedPathTimerRef.current !== null) window.clearTimeout(copiedPathTimerRef.current);
      copiedPathTimerRef.current = window.setTimeout(() => {
        copiedPathTimerRef.current = null;
        setCopiedPath(false);
      }, 1600);
    } catch {
      toast.error('Could not copy workspace path');
    }
  };

  const change = status?.change ?? null;
  const targetBranch = activeWorkspace.targetBranch ?? status?.targetBranch;
  const destination = targetBranch ?? change?.branch ?? (change ? 'the change’s target' : 'the default branch');
  const targetMismatch = Boolean(targetBranch && (
    (change?.branch && targetBranch !== change.branch) || (status && targetBranch !== status.targetBranch)
  ));
  const landing = busy === 'land' || status?.landing === true;
  const syncing = busy === 'sync';
  const serverRunning = status?.server === 'running';
  const serverPending = status?.server === 'queued' || status?.server === 'starting';

  const land = async () => {
    if (!change || !window.orion?.landDurangoWorkspace) return;
    setOpen(false);
    const confirmed = await confirmDialog({
      title: `Land ${change.changeId} on ${destination}?`,
      description:
        `This checks the workspace’s current edits and queues them for ${destination}. ` +
        (targetBranch ? 'Landing here does not deploy.' : 'Only the default branch can deploy, according to repository settings.'),
      confirmLabel: 'Land',
    });
    if (!confirmed) return;
    setBusy('land');
    toast.info(`Landing ${change.changeId} — it is on the train`);
    try {
      const result = await window.orion.landDurangoWorkspace({ path: activeWorkspace.path, targetBranch: targetBranch ?? change.branch, changeId: change.changeId });
      if (result.ok) {
        onChangeObservedRef.current?.({
          changeId: result.changeId ?? change.changeId,
          status: 'landed',
          url: result.url ?? change.url ?? null,
          title: change.title ?? null,
          sourceConfirmed: true,
        });
        toast.success(`${result.changeId ?? change.changeId} merged into ${destination}`, {
          ...(result.url
            ? { action: { label: 'Open', onClick: () => void window.orion?.openExternalUrl(result.url!) } }
            : {}),
        });
      } else {
        toast.error(
          result.exitCode === 3 ? `The change conflicts with ${destination}` : `Could not land ${change.changeId}`,
          { description: result.error }
        );
      }
    } finally {
      setBusy(null);
      void refresh(true);
    }
  };

  const syncWithTarget = async () => {
    if (disabled || busy !== null || landing || syncInFlightRef.current || !window.orion?.syncDurangoWorkspace) return;
    syncInFlightRef.current = true;
    setOpen(false);
    setBusy('sync');
    try {
      const result = await window.orion.syncDurangoWorkspace({
        targetBranch: targetBranch ?? change?.branch,
        path: activeWorkspace.path,
        name: activeWorkspace.name,
        repo: activeWorkspace.repo,
      });
      if (result.ok) {
        if (result.upToDate) {
          toast.info(`${activeWorkspace.name} is already up to date with ${result.branch ?? destination}`);
        } else {
          toast.success(`Synced ${activeWorkspace.name} with ${result.branch ?? destination}`, {
            description: result.hints?.length ? result.hints[0] : undefined,
          });
        }
      } else if (result.unsupported) {
        toast.warning('Workspace sync requires a newer durango-code CLI', {
          description: 'The bundled CLI version predates `durango-code ws sync`.',
        });
      } else if (result.conflict) {
        toast.error(`Sync conflict in ${activeWorkspace.name}`, {
          description: result.conflictFiles?.length
            ? `Conflicting files: ${result.conflictFiles.slice(0, 5).join(', ')}`
            : result.error,
        });
      } else {
        toast.error(`Could not sync ${activeWorkspace.name}`, { description: result.error });
      }
    } finally {
      syncInFlightRef.current = false;
      setBusy(null);
      void refresh(false);
    }
  };

  const toggleServer = async () => {
    setOpen(false);
    if (serverRunning || serverPending) {
      setBusy('stop');
      const result = await window.orion?.stopDurangoWorkspaceServer?.({
        path: activeWorkspace.path,
        name: activeWorkspace.name,
        repo: activeWorkspace.repo,
      });
      if (result && !result.ok) toast.error('Could not stop the dev server', { description: result.error });
    } else {
      setBusy('serve');
      const result = await window.orion?.serveDurangoWorkspace?.({
        path: activeWorkspace.path,
        name: activeWorkspace.name,
        repo: activeWorkspace.repo,
      });
      if (result && !result.ok) toast.error('Could not start the dev server', { description: result.error });
    }
    setBusy(null);
    void refresh(false);
  };

  const extraCount = workspaceList.length - 1;

  return (
    <div className="shell-branch-control" ref={rootRef}>
      {browsing && <SourceBranchesDialog key={activeWorkspace.path} projectPath={activeWorkspace.path}
        initialBranch={targetBranch ?? change?.branch} repoId={status?.sourceRepoId} onClose={() => setBrowsing(false)} />}
      {creatingChange && <SourceTargetDialog
        projectPath={activeWorkspace.path}
        initialBranch={targetBranch}
        onClose={() => setCreatingChange(false)}
        onCreated={() => void refresh(true)}
      />}
      <button
        type="button"
        className="shell-branch-trigger"
        onClick={() => setOpen((current) => !current)}
        disabled={disabled}
        title={
          extraCount > 0
            ? `${workspaceList.length} Durango workspaces · ${activeWorkspace.path}`
            : `Durango workspace · ${activeWorkspace.path}`
        }
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <FolderGit2 size={14} />
        <span className="truncate">{activeWorkspace.name}</span>
        {targetBranch && <span title={targetBranch} className="truncate text-[var(--text-secondary)]">→ {targetBranch}</span>}
        {extraCount > 0 && (
          <span
            className="shrink-0 rounded bg-[var(--bg-hover)] px-1 py-px text-[10px] font-medium leading-none text-[var(--text-secondary)]"
            title={`${workspaceList.length} workspaces attached to this thread`}
          >
            +{extraCount}
          </span>
        )}
        {(landing || serverRunning) && (
          <span
            className={`size-1.5 shrink-0 rounded-full ${landing ? 'bg-[var(--warning)]' : 'bg-[var(--success)]'}`}
            aria-hidden="true"
          />
        )}
        <ChevronDown size={13} className={`project-pill-chevron ${open ? 'open' : ''}`} />
      </button>
      {open && !disabled && (
        <div className="shell-branch-picker" role="menu">
          {workspaceList.length > 1 && (
            <>
              <div className="branch-picker-note">
                <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                  Thread workspaces ({workspaceList.length})
                </div>
              </div>
              <div className="max-h-40 overflow-y-auto">
                {workspaceList.map((item) => {
                  const selected = item.path === activeWorkspace.path;
                  return (
                    <button
                      key={item.path}
                      type="button"
                      className={`branch-picker-item justify-between ${selected ? 'bg-[var(--bg-hover)] font-medium' : ''}`}
                      role="menuitemradio"
                      aria-checked={selected}
                      onClick={() => selectWorkspace(item)}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <FolderGit2 size={12} className="shrink-0 opacity-75" />
                        <span className="truncate">{item.name}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                        <span>:{item.portBase}</span>
                        {selected && <Check size={12} className="text-[var(--accent)]" />}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="project-picker-divider" />
            </>
          )}
          <div className="branch-picker-note">
            <button
              type="button"
              onClick={() => void copyWorkspacePath()}
              className="group flex w-full items-center gap-1.5 rounded px-1 py-0.5 -mx-1 text-left text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title={`Click to copy path: ${activeWorkspace.path}`}
            >
              <span className="min-w-0 flex-1 truncate">{activeWorkspace.path}</span>
              {copiedPath ? (
                <Check size={12} className="shrink-0 text-[var(--success)]" />
              ) : (
                <Copy size={11} className="shrink-0 opacity-50 transition-opacity group-hover:opacity-100" />
              )}
            </button>
            <div className="break-all">Target · {destination}</div>
            {targetMismatch && <div role="alert" className="text-[var(--danger)]">Source targets disagree. Check this workspace before continuing.</div>}
            <div>
              Ports {activeWorkspace.portBase}–{lastPorts} · <code>.durango/ws.env</code>
            </div>
            {status && !status.exists && <div className="text-[var(--danger)]">The workspace directory is missing.</div>}
            {status?.exists && (status.staleDays ?? 0) >= 3 && status.change?.status !== 'landed' && (
              <div className="text-[var(--warning)]">
                No recorded git/change activity for {status.staleDays}d — inspect or remove if no longer needed.
              </div>
            )}
          </div>
          <div className="project-picker-divider" />
          {change ? (
            <>
              <div className="branch-picker-note">
                <div className="truncate text-[var(--text-secondary)]" title={change.title ?? change.changeId}>
                  {change.title ?? change.changeId}
                </div>
                <div>
                  {change.changeId} · {landing ? 'Landing…' : changeStatusLabel[change.status ?? ''] ?? 'Change'}
                </div>
                {change.rejection && change.status === 'open' && (
                  <div className="text-[var(--danger)]">Sent back: {change.rejection}</div>
                )}
              </div>
              {change.url && (
                <button
                  type="button"
                  className="branch-picker-item"
                  role="menuitem"
                  onClick={() => {
                    setOpen(false);
                    void window.orion?.openExternalUrl(change.url!);
                  }}
                >
                  <SquareArrowOutUpRight size={13} /> Open change
                </button>
              )}
              {(change.status === 'open' || landing) && (
                <button
                  type="button"
                  className="branch-picker-item"
                  role="menuitem"
                  disabled={landing || targetMismatch || busy !== null || !status?.registered}
                  onClick={() => void land()}
                  title={`Land the current workspace edits on ${destination}`}
                >
                  <GitMerge size={13} /> {landing ? 'Landing…' : 'Land'}
                </button>
              )}
            </>
          ) : (
            <button type="button" className="branch-picker-item" role="menuitem"
              disabled={!status?.registered || !status.exists || busy !== null}
              onClick={() => { setOpen(false); setCreatingChange(true); }}>
              <GitPullRequest size={13} /> Create change
            </button>
          )}
          <div className="project-picker-divider" />
          <button type="button" className="branch-picker-item" role="menuitem" aria-haspopup="dialog"
            disabled={busy !== null || status?.exists === false}
            onClick={() => { setOpen(false); setBrowsing(true); }}>
            <GitBranch size={13} /> Source branches
          </button>
          {onOpenInCode && (
            <button
              type="button"
              className="branch-picker-item"
              role="menuitem"
              disabled={disabled || status?.exists === false}
              onClick={() => {
                setOpen(false);
                onOpenInCode(activeWorkspace);
              }}
              title="Open this workspace in the Code explorer"
            >
              <Code2 size={13} /> Open in Code
            </button>
          )}
          {typeof window.orion?.syncDurangoWorkspace === 'function' && (
            <button
              type="button"
              className="branch-picker-item"
              role="menuitem"
              disabled={disabled || busy !== null || landing || targetMismatch || !status?.exists || !status.registered}
              onClick={() => void syncWithTarget()}
              title={`Rebase this workspace onto ${destination}`}
            >
              <RefreshCw size={13} className={syncing ? 'animate-spin' : ''} />
              <span className="truncate">{syncing ? `Syncing with ${destination}…` : `Sync with ${destination}`}</span>
            </button>
          )}
          <button
            type="button"
            className="branch-picker-item"
            role="menuitem"
            disabled={busy === 'serve' || busy === 'stop' || status?.exists === false}
            onClick={() => void toggleServer()}
            title={
              serverRunning || serverPending
                ? 'durango-code ws stop'
                : 'durango-code ws serve: run [workspace] serve from durango.toml on this workspace’s ports'
            }
          >
            {serverRunning || serverPending ? <Square size={13} /> : <Play size={13} />}
            {serverRunning
              ? 'Stop dev server'
              : serverPending
                ? 'Waiting for a server slot… (stop)'
                : 'Run dev server'}
          </button>
          {serverRunning && (
            <button
              type="button"
              className="branch-picker-item"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                void window.orion?.openExternalUrl(localUrl);
              }}
            >
              <SquareArrowOutUpRight size={13} /> Open {localUrl.replace('http://', '')}
            </button>
          )}
          <div className="project-picker-divider" />
          <button
            type="button"
            className="branch-picker-item project-picker-item danger"
            role="menuitem"
            disabled={landing || syncing}
            onClick={() => {
              setOpen(false);
              if (onRemoveWorkspace) onRemoveWorkspace(activeWorkspace);
              else onRemove();
            }}
          >
            <Trash2 size={13} /> Remove workspace
          </button>
        </div>
      )}
    </div>
  );
});

export default DurangoWorkspaceControl;
