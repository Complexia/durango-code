import React from 'react';
import {
  Check,
  ChevronDown,
  Database,
  FileDiff,
  FolderOpen,
  GitBranch,
  HardDrive,
  LogIn,
  MessageSquare,
  Play,
  RefreshCw,
  Search,
  Square,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { defaultDurangoWorkspaceSettings, useOrionStore, type Thread } from '../store';
import type {
  DurangoBinaryCacheSummary,
  DurangoCliStatus,
  DurangoLegacyDebris,
  DurangoWorkspaceListItem,
  DurangoWorkspacePruneVerdict,
  DurangoWorkspaceSeedSummary,
} from '../types';
import { confirmDialog } from './ConfirmDialog';
import { normalizeWorkspacePath, threadDurangoWorkspaces } from './durangoWorkspace';
import { pendingTurns } from './pendingTurns';

const STALE_THRESHOLD_MS = 3 * 24 * 60 * 60 * 1000;

const formatBytes = (bytes: number | null | undefined) => {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return null;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
};

const formatRelativeAge = (iso: string | null | undefined): string | null => {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const diffMs = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
};

const changeStatusLabel: Record<string, string> = {
  open: 'open',
  queued: 'on train',
  landed: 'merged',
  archived: 'archived',
  abandoned: 'abandoned',
};

const isStaleKept = (verdict: DurangoWorkspacePruneVerdict): boolean => {
  if (verdict.remove) return false;
  if ('stale' in verdict && verdict.stale) return true;
  if (!verdict.lastUsedAt) return false;
  const age = Date.now() - Date.parse(verdict.lastUsedAt);
  if (!Number.isFinite(age) || age < STALE_THRESHOLD_MS) return false;
  // On older bundled CLIs without `stale`, match only explicit unlanded-edit or
  // open-change reasons — never process-inspection failures (e.g. on Windows).
  return /^has \d+ edit|^change chg_|^has edits that/.test(verdict.reason);
};

const removableLabel: Record<string, string> = {
  merged: 'change merged',
  abandoned: 'change abandoned',
  'in-main': 'edits already in main',
  idle: 'idle with no edits',
  interrupted: 'interrupted setup',
  missing: 'directory missing',
};

const debrisTitle = (item: DurangoLegacyDebris): string => {
  switch (item.kind) {
    case 'legacy-backup':
      return 'Legacy backup';
    case 'rifts':
      return 'Legacy .rifts directory';
    case 'release-cache':
      return 'Old release artifacts & logs';
    case 'stale-tmp':
      return `Stale temporary files${item.count ? ` (${item.count})` : ''}`;
    case 'empty-ws-dirs':
      return `Empty workspace repo folders${item.count ? ` (${item.count})` : ''}`;
  }
};

const debrisDescription = (item: DurangoLegacyDebris): string => {
  if (item.kind === 'stale-tmp') return 'Orphaned atomic-write .tmp files left under ~/.durango/ by exited processes.';
  if (item.kind === 'empty-ws-dirs') return 'Empty repository directories left under ~/.durango/ws/ with no active workspaces.';
  return item.path;
};

type Props = {
  onOpenThread?: (threadId: string) => void;
};

// Settings → Workspaces: automatic Durango workspaces (docs/workspaces.md),
// live active workspace inventory across repositories, cleanup & stale
// workspace checks, and the bundled durango-code CLI.
const WorkspacesSettings = React.memo(function WorkspacesSettings({ onOpenThread }: Props) {
  const settings = useOrionStore((state) => state.durangoWorkspaceSettings ?? defaultDurangoWorkspaceSettings);
  const setSettings = useOrionStore((state) => state.setDurangoWorkspaceSettings);
  const threads = useOrionStore((state) => state.threads);
  const [cli, setCli] = React.useState<DurangoCliStatus | null>(null);
  const [signingIn, setSigningIn] = React.useState(false);
  const [signInError, setSignInError] = React.useState<string | null>(null);
  const [debris, setDebris] = React.useState<DurangoLegacyDebris[]>([]);
  const [cleaningDebrisPath, setCleaningDebrisPath] = React.useState<string | null>(null);

  // Managed dependency seeds & shared binary cache state
  const [seeds, setSeeds] = React.useState<DurangoWorkspaceSeedSummary[]>([]);
  const [binaryCache, setBinaryCache] = React.useState<DurangoBinaryCacheSummary | null>(null);
  const [loadingCaches, setLoadingCaches] = React.useState(false);
  const [busySeedAction, setBusySeedAction] = React.useState<Record<string, 'refresh' | 'clean'>>({});
  const [cleaningBinaryCache, setCleaningBinaryCache] = React.useState(false);

  // Active workspace manager state (M5)
  const [activeWorkspaces, setActiveWorkspaces] = React.useState<DurangoWorkspaceListItem[]>([]);
  const [loadingWorkspaces, setLoadingWorkspaces] = React.useState(false);
  const [hydratingSizes, setHydratingSizes] = React.useState(false);
  const [listError, setListError] = React.useState<string | null>(null);
  const [repoFilter, setRepoFilter] = React.useState<string>('all');
  const [repoDropdownOpen, setRepoDropdownOpen] = React.useState(false);
  const repoDropdownRef = React.useRef<HTMLDivElement | null>(null);
  const [searchQuery, setSearchQuery] = React.useState<string>('');
  const [busyWorkspaceAction, setBusyWorkspaceAction] = React.useState<
    Record<string, 'server' | 'sync' | 'remove'>
  >({});
  const listGenRef = React.useRef(0);

  // Stale / cleanup state
  const [scanning, setScanning] = React.useState(false);
  const [pruning, setPruning] = React.useState(false);
  const [scanError, setScanError] = React.useState<string | null>(null);
  const [scanResult, setScanResult] = React.useState<{
    removable: Array<DurangoWorkspacePruneVerdict & { remove: true }>;
    stale: Array<DurangoWorkspacePruneVerdict & { remove: false }>;
    totalKept: number;
    checkMainUnsupported: boolean;
  } | null>(null);
  const [diffByPath, setDiffByPath] = React.useState<
    Record<string, { loading: boolean; text?: string; error?: string; fingerprint?: string | null; truncated?: boolean }>
  >({});
  const [discardingPath, setDiscardingPath] = React.useState<string | null>(null);

  const runningThreadIds = React.useCallback(() => {
    const liveThreads = useOrionStore.getState().threads;
    return new Set(
      liveThreads
        .filter((thread) => thread.status === 'running' || pendingTurns.has(thread.id))
        .map((thread) => thread.id)
    );
  }, []);

  const runningWorkspacePaths = React.useCallback(() => {
    const liveThreads = useOrionStore.getState().threads;
    const busyIds = new Set<string>();
    const paths = new Set<string>();
    for (const thread of liveThreads) {
      if (thread.status !== 'running' && !pendingTurns.has(thread.id)) continue;
      busyIds.add(thread.id);
      for (const ws of threadDurangoWorkspaces(thread)) {
        paths.add(ws.path);
      }
    }
    for (const ws of activeWorkspaces) {
      if (ws.threadId && busyIds.has(ws.threadId)) {
        paths.add(ws.path);
      }
    }
    return [...paths];
  }, [activeWorkspaces]);

  const threadLookup = React.useMemo(() => {
    const byId = new Map<string, Thread>();
    const byPath = new Map<string, Thread>();
    for (const thread of threads) {
      byId.set(thread.id, thread);
      for (const ws of threadDurangoWorkspaces(thread)) {
        const key = normalizeWorkspacePath(ws.path);
        if (!byPath.has(key)) byPath.set(key, thread);
      }
    }
    return { byId, byPath };
  }, [threads]);

  const findLinkedThread = React.useCallback(
    (ws: DurangoWorkspaceListItem): Thread | null => {
      if (ws.threadId) {
        const byId = threadLookup.byId.get(ws.threadId);
        if (byId) return byId;
      }
      return threadLookup.byPath.get(normalizeWorkspacePath(ws.path)) ?? null;
    },
    [threadLookup]
  );

  const isWorkspaceInUseByRunningThread = React.useCallback(
    (ws: { path: string; threadId?: string | null }) => {
      const busyIds = runningThreadIds();
      if (ws.threadId && busyIds.has(ws.threadId)) return true;
      const targetKey = normalizeWorkspacePath(ws.path);
      for (const thread of useOrionStore.getState().threads) {
        if (!busyIds.has(thread.id)) continue;
        if (threadDurangoWorkspaces(thread).some((item) => normalizeWorkspacePath(item.path) === targetKey)) {
          return true;
        }
      }
      return false;
    },
    [runningThreadIds]
  );

  const refreshActiveWorkspaces = React.useCallback(async () => {
    if (!window.orion?.listDurangoWorkspaces) return;
    const gen = ++listGenRef.current;
    setLoadingWorkspaces(true);
    setListError(null);
    try {
      const fast = await window.orion.listDurangoWorkspaces({ includeSizes: false });
      if (gen !== listGenRef.current) return;
      if (!fast?.ok) {
        setListError(fast?.error ?? 'Could not list active workspaces.');
        setLoadingWorkspaces(false);
        return;
      }
      setActiveWorkspaces(fast.workspaces ?? []);
      setLoadingWorkspaces(false);

      // Hydrate apparent disk usage asynchronously without blocking the list.
      if ((fast.workspaces ?? []).some((ws) => ws.exists && ws.sizeBytes === null)) {
        setHydratingSizes(true);
        try {
          const sized = await window.orion.listDurangoWorkspaces({ includeSizes: true });
          if (gen === listGenRef.current && sized?.ok) {
            setActiveWorkspaces(sized.workspaces ?? []);
          }
        } finally {
          if (gen === listGenRef.current) setHydratingSizes(false);
        }
      } else {
        setHydratingSizes(false);
      }
    } catch (error) {
      if (gen === listGenRef.current) {
        setListError(error instanceof Error ? error.message : String(error));
        setLoadingWorkspaces(false);
        setHydratingSizes(false);
      }
    }
  }, []);

  const refreshDebris = React.useCallback(async () => {
    const result = await window.orion?.inspectDurangoWorkspaceDebris?.().catch(() => null);
    if (result?.ok && Array.isArray(result.items)) setDebris(result.items);
  }, []);

  const refreshCaches = React.useCallback(async () => {
    if (!window.orion?.inspectDurangoWorkspaceCaches) return;
    setLoadingCaches(true);
    try {
      const fast = await window.orion.inspectDurangoWorkspaceCaches({ includeSizes: false }).catch(() => null);
      if (fast?.ok) {
        setSeeds(fast.seeds);
        setBinaryCache(fast.binaryCache);
      }
      const sized = await window.orion.inspectDurangoWorkspaceCaches({ includeSizes: true }).catch(() => null);
      if (sized?.ok) {
        setSeeds(sized.seeds);
        setBinaryCache(sized.binaryCache);
      }
    } finally {
      setLoadingCaches(false);
    }
  }, []);

  const refresh = React.useCallback(async () => {
    const status = await window.orion?.durangoCliStatus?.().catch(() => null);
    setCli(status ?? null);
    await Promise.all([refreshActiveWorkspaces(), refreshDebris(), refreshCaches()]);
  }, [refreshActiveWorkspaces, refreshDebris, refreshCaches]);

  React.useEffect(() => {
    if (!repoDropdownOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (repoDropdownRef.current && !repoDropdownRef.current.contains(event.target as Node)) {
        setRepoDropdownOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setRepoDropdownOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [repoDropdownOpen]);

  React.useEffect(() => {
    void refresh();
    const unsubChanged = window.orion?.onDurangoWorkspaceChanged?.(() => {
      void refreshActiveWorkspaces();
    });
    const unsubExited = window.orion?.onDurangoWorkspaceServerExited?.(() => {
      void refreshActiveWorkspaces();
    });
    return () => {
      listGenRef.current += 1;
      unsubChanged?.();
      unsubExited?.();
    };
  }, [refresh, refreshActiveWorkspaces]);

  const setRowBusy = (workspacePath: string, action: 'server' | 'sync' | 'remove' | null) => {
    setBusyWorkspaceAction((current) => {
      const next = { ...current };
      if (action === null) delete next[workspacePath];
      else next[workspacePath] = action;
      return next;
    });
  };

  const openWorkspaceFolder = async (ws: DurangoWorkspaceListItem) => {
    if (window.orion?.openDurangoWorkspaceFolder) {
      const result = await window.orion.openDurangoWorkspaceFolder({ path: ws.path });
      if (!result.ok) toast.error('Could not open workspace folder', { description: result.error });
      return;
    }
    if (window.orion?.openProjectWith) {
      const result = await window.orion.openProjectWith({ appId: 'finder', projectPath: ws.path });
      if (!result.ok) toast.error('Could not open workspace folder', { description: result.error });
    }
  };

  const toggleWorkspaceServer = async (ws: DurangoWorkspaceListItem) => {
    const isRunningOrPending = ws.server === 'running' || ws.server === 'queued' || ws.server === 'starting';
    setRowBusy(ws.path, 'server');
    try {
      if (isRunningOrPending) {
        const result = await window.orion?.stopDurangoWorkspaceServer?.({
          path: ws.path,
          name: ws.name,
          repo: ws.repo || undefined,
        });
        if (result && !result.ok) toast.error(`Could not stop ${ws.name} dev server`, { description: result.error });
      } else {
        const result = await window.orion?.serveDurangoWorkspace?.({
          path: ws.path,
          name: ws.name,
          repo: ws.repo || undefined,
        });
        if (result && !result.ok) toast.error(`Could not start ${ws.name} dev server`, { description: result.error });
      }
    } finally {
      setRowBusy(ws.path, null);
      void refreshActiveWorkspaces();
    }
  };

  const syncWorkspace = async (ws: DurangoWorkspaceListItem) => {
    if (!window.orion?.syncDurangoWorkspace) return;
    if (isWorkspaceInUseByRunningThread(ws)) {
      toast.warning(`Workspace ${ws.name} is currently in use by a running thread.`);
      return;
    }
    setRowBusy(ws.path, 'sync');
    try {
      const result = await window.orion.syncDurangoWorkspace({
        path: ws.path,
        name: ws.name,
        repo: ws.repo || undefined,
      });
      if (result.ok) {
        if (result.upToDate) {
          toast.info(`${ws.name} is already up to date with main`);
        } else {
          toast.success(`Synced ${ws.name} with main`, {
            description: result.hints?.length ? result.hints[0] : undefined,
          });
        }
      } else if (result.unsupported) {
        toast.warning('Workspace sync requires a newer durango-code CLI', {
          description: 'The bundled CLI version predates `durango-code ws sync`.',
        });
      } else if (result.conflict) {
        toast.error(`Sync conflict in ${ws.name}`, {
          description: result.conflictFiles?.length
            ? `Conflicting files: ${result.conflictFiles.slice(0, 5).join(', ')}`
            : result.error,
        });
      } else {
        toast.error(`Could not sync ${ws.name}`, { description: result.error });
      }
    } finally {
      setRowBusy(ws.path, null);
      void refreshActiveWorkspaces();
    }
  };

  const removeActiveWorkspace = async (ws: DurangoWorkspaceListItem) => {
    if (!window.orion?.removeDurangoWorkspace) return;
    if (isWorkspaceInUseByRunningThread(ws)) {
      toast.warning(`Workspace ${ws.name} is currently in use by a running thread.`);
      return;
    }
    const confirmed = await confirmDialog({
      title: `Remove workspace ${ws.name}?`,
      description: `Deletes ${ws.path}. Any unlanded work will be checked before discarding.`,
      confirmLabel: 'Remove',
      tone: 'danger',
    });
    if (!confirmed) return;
    if (isWorkspaceInUseByRunningThread(ws)) {
      toast.warning(`Workspace ${ws.name} became active while confirming; keeping it.`);
      return;
    }
    setRowBusy(ws.path, 'remove');
    try {
      let result = await window.orion.removeDurangoWorkspace({
        name: ws.name,
        repo: ws.repo || undefined,
        path: ws.path,
        expectedPath: ws.path,
        expectedCreatedAt: ws.createdAt ?? undefined,
      });
      if (!result.ok && result.unlanded) {
        const forceConfirmed = await confirmDialog({
          title: `${ws.name} has unlanded work`,
          description: 'Discard the unlanded work and permanently delete this workspace?',
          detail: result.error?.trim() || undefined,
          confirmLabel: 'Discard and remove',
          tone: 'danger',
        });
        if (!forceConfirmed) return;
        if (isWorkspaceInUseByRunningThread(ws)) {
          toast.warning(`Workspace ${ws.name} became active while confirming; keeping it.`);
          return;
        }
        result = await window.orion.removeDurangoWorkspace({
          name: ws.name,
          repo: ws.repo || undefined,
          path: ws.path,
          force: true,
          expectedPath: ws.path,
          expectedCreatedAt: ws.createdAt ?? undefined,
        });
      }
      if (!result.ok) {
        toast.error(`Could not remove ${ws.name}`, { description: result.error });
      } else {
        toast.success(`Removed workspace ${ws.name}`);
      }
    } finally {
      setRowBusy(ws.path, null);
      void refreshActiveWorkspaces();
    }
  };

  const scanWorkspaces = React.useCallback(async () => {
    if (!window.orion?.pruneDurangoWorkspaces) return;
    setScanning(true);
    setScanError(null);
    setDiffByPath({});
    try {
      const [plan] = await Promise.all([
        window.orion.pruneDurangoWorkspaces({
          dryRun: true,
          checkMain: true,
          keep: runningWorkspacePaths(),
        }),
        refreshDebris(),
      ]);
      if (!plan.ok) {
        setScanError(plan.error ?? 'Could not inspect workspaces.');
        return;
      }
      setScanResult({
        removable: plan.removed.filter((item): item is DurangoWorkspacePruneVerdict & { remove: true } => item.remove),
        stale: plan.kept.filter((item): item is DurangoWorkspacePruneVerdict & { remove: false } => !item.remove && isStaleKept(item)),
        totalKept: plan.kept.length,
        checkMainUnsupported: plan.checkMainUnsupported === true,
      });
    } catch (error) {
      setScanError(error instanceof Error ? error.message : String(error));
    } finally {
      setScanning(false);
    }
  }, [refreshDebris, runningWorkspacePaths]);

  const pruneSafe = async () => {
    if (!window.orion?.pruneDurangoWorkspaces || !scanResult?.removable.length) return;
    setPruning(true);
    try {
      const result = await window.orion.pruneDurangoWorkspaces({
        dryRun: false,
        checkMain: true,
        only: scanResult.removable.map((item) => item.path),
        keep: runningWorkspacePaths(),
      });
      if (!result.ok) {
        toast.error('Could not prune workspaces', { description: result.error });
      } else if (result.removed.length > 0) {
        toast.success(`Removed ${result.removed.length} workspace${result.removed.length === 1 ? '' : 's'}`);
      }
      await Promise.all([scanWorkspaces(), refreshActiveWorkspaces()]);
    } finally {
      setPruning(false);
    }
  };

  const toggleDiff = async (workspacePath: string) => {
    if (diffByPath[workspacePath] && !diffByPath[workspacePath].loading) {
      setDiffByPath((current) => {
        const next = { ...current };
        delete next[workspacePath];
        return next;
      });
      return;
    }
    if (!window.orion?.diffDurangoWorkspace) return;
    setDiffByPath((current) => ({ ...current, [workspacePath]: { loading: true } }));
    try {
      const res = await window.orion.diffDurangoWorkspace({ path: workspacePath });
      if (!res.ok) {
        const error = 'error' in res ? res.error : undefined;
        setDiffByPath((current) => ({ ...current, [workspacePath]: { loading: false, error: error || 'Could not load diff.' } }));
        return;
      }
      const parts = [res.status, res.stat, res.diff].filter((part) => part.trim().length > 0);
      setDiffByPath((current) => ({
        ...current,
        [workspacePath]: {
          loading: false,
          text: parts.join('\n\n') || '(no diff against base)',
          fingerprint: res.fingerprint,
          truncated: res.truncated,
        },
      }));
    } catch (error) {
      setDiffByPath((current) => ({
        ...current,
        [workspacePath]: { loading: false, error: error instanceof Error ? error.message : String(error) },
      }));
    }
  };

  const discardWorkspace = async (verdict: DurangoWorkspacePruneVerdict) => {
    if (!window.orion?.removeDurangoWorkspace) return;
    if (isWorkspaceInUseByRunningThread({ path: verdict.path, threadId: verdict.threadId })) {
      toast.warning(`Workspace ${verdict.name} is currently in use by a running thread.`);
      return;
    }
    const confirmed = await confirmDialog({
      title: `Discard workspace ${verdict.name}?`,
      description: `This permanently deletes ${verdict.path} and any unlanded edits inside it.`,
      confirmLabel: 'Discard workspace',
    });
    if (!confirmed) return;
    if (isWorkspaceInUseByRunningThread({ path: verdict.path, threadId: verdict.threadId })) {
      toast.warning(`Workspace ${verdict.name} became active while confirming; keeping it.`);
      return;
    }
    const reviewedFingerprint = diffByPath[verdict.path]?.fingerprint ?? undefined;
    setDiscardingPath(verdict.path);
    try {
      const result = await window.orion.removeDurangoWorkspace({
        name: verdict.name,
        repo: verdict.repo,
        path: verdict.path,
        force: true,
        expectedPath: verdict.path,
        expectedCreatedAt: verdict.createdAt ?? undefined,
        expectedFingerprint: reviewedFingerprint ?? undefined,
      });
      if (!result.ok) {
        toast.error(`Could not remove ${verdict.name}`, { description: result.error });
        if (result.changed) await scanWorkspaces();
      } else {
        toast.success(`Removed workspace ${verdict.name}`);
        await Promise.all([scanWorkspaces(), refreshActiveWorkspaces()]);
      }
    } finally {
      setDiscardingPath(null);
    }
  };

  const cleanDebris = async (item: DurangoLegacyDebris) => {
    if (!window.orion?.cleanDurangoWorkspaceDebris) return;
    const sizeLabel = formatBytes(item.bytes);
    const title = debrisTitle(item);
    const confirmed = await confirmDialog({
      title: `Remove ${title.toLowerCase()}?`,
      description:
        item.kind === 'stale-tmp' || item.kind === 'empty-ws-dirs'
          ? `${debrisDescription(item)}${sizeLabel ? ` (${sizeLabel})` : ''}`
          : `Permanently delete ${item.path}${sizeLabel ? ` (${sizeLabel})` : ''}.`,
      confirmLabel: 'Remove',
    });
    if (!confirmed) return;
    setCleaningDebrisPath(item.path);
    try {
      const result = await window.orion.cleanDurangoWorkspaceDebris({ targetPath: item.path });
      if (!result.ok) {
        toast.error(`Could not remove ${title.toLowerCase()}`, { description: result.error });
      } else {
        toast.success(`Removed ${title.toLowerCase()}`);
        await refreshDebris();
      }
    } finally {
      setCleaningDebrisPath(null);
    }
  };

  const setSeedBusy = (key: string, action: 'refresh' | 'clean' | null) => {
    setBusySeedAction((current) => {
      const next = { ...current };
      if (action === null) delete next[key];
      else next[key] = action;
      return next;
    });
  };

  const refreshSeed = async (repoPath: string, key: string, repoName: string) => {
    if (!window.orion?.refreshDurangoWorkspaceSeed) return;
    setSeedBusy(key, 'refresh');
    try {
      const result = await window.orion.refreshDurangoWorkspaceSeed({ repoPath });
      if (!result.ok) {
        if (result.unsupported) {
          toast.warning('Dependency seeds require a newer durango-code CLI', {
            description: 'The bundled CLI version predates `durango-code ws seed`.',
          });
        } else {
          toast.error(`Could not refresh seed for ${repoName}`, { description: result.error });
        }
      } else {
        toast.success(`Seed for ${repoName} refreshed`, {
          description: `${result.updated ?? 0} updated, ${result.upToDate ?? 0} up to date.`,
        });
        await refreshCaches();
      }
    } finally {
      setSeedBusy(key, null);
    }
  };

  const cleanSeed = async (seed: DurangoWorkspaceSeedSummary) => {
    if (!window.orion?.cleanDurangoWorkspaceSeed) return;
    const sizeLabel = formatBytes(seed.bytes);
    const confirmed = await confirmDialog({
      title: `Remove dependency seed for ${seed.repoName}?`,
      description: `Deletes ${seed.seedDir}${sizeLabel ? ` (${sizeLabel} apparent)` : ''}. New workspaces will still clone from sibling workspaces or the base checkout.`,
      confirmLabel: 'Remove',
    });
    if (!confirmed) return;
    setSeedBusy(seed.key, 'clean');
    try {
      const result = await window.orion.cleanDurangoWorkspaceSeed({
        repoPath: seed.repoExists && seed.repo ? seed.repo : undefined,
        seedDir: seed.seedDir,
      });
      if (!result.ok) {
        toast.error(`Could not remove seed for ${seed.repoName}`, { description: result.error });
      } else {
        toast.success(`Removed seed for ${seed.repoName}`);
        await refreshCaches();
      }
    } finally {
      setSeedBusy(seed.key, null);
    }
  };

  const cleanBinaryCache = async () => {
    if (!window.orion?.cleanDurangoBinaryCache || !binaryCache) return;
    const sizeLabel = formatBytes(binaryCache.bytes);
    const confirmed = await confirmDialog({
      title: 'Clear shared binary cache?',
      description: `Deletes ${binaryCache.path}${sizeLabel ? ` (${sizeLabel})` : ''}. Cached Electron and ffmpeg-static binaries will repopulate automatically on future seed refreshes.`,
      confirmLabel: 'Clear cache',
    });
    if (!confirmed) return;
    setCleaningBinaryCache(true);
    try {
      const result = await window.orion.cleanDurangoBinaryCache();
      if (!result.ok) {
        toast.error('Could not clear binary cache', { description: result.error });
      } else {
        toast.success('Cleared shared binary cache');
        await refreshCaches();
      }
    } finally {
      setCleaningBinaryCache(false);
    }
  };

  const signIn = async () => {
    if (!window.orion?.durangoCliSignIn) return;
    setSigningIn(true);
    setSignInError(null);
    try {
      const result = await window.orion.durangoCliSignIn();
      if (!result.signedIn) setSignInError(result.error ?? 'The CLI could not be signed in.');
      await refresh();
    } finally {
      setSigningIn(false);
    }
  };

  const cliUser = cli?.user?.name ?? cli?.user?.email ?? null;
  const repoNames = React.useMemo(
    () => [...new Set(activeWorkspaces.map((ws) => ws.repoName).filter(Boolean))].sort(),
    [activeWorkspaces]
  );
  const unseededRepos = React.useMemo(() => {
    const seededRepoPaths = new Set(
      seeds
        .map((seed) => (seed.repo ? normalizeWorkspacePath(seed.repo) : null))
        .filter((value): value is string => Boolean(value))
    );
    const byRepo = new Map<string, { repo: string; repoName: string }>();
    for (const ws of activeWorkspaces) {
      if (!ws.repo) continue;
      const key = normalizeWorkspacePath(ws.repo);
      if (seededRepoPaths.has(key) || byRepo.has(key)) continue;
      byRepo.set(key, { repo: ws.repo, repoName: ws.repoName });
    }
    return [...byRepo.values()].sort((a, b) => a.repoName.localeCompare(b.repoName));
  }, [activeWorkspaces, seeds]);
  const runningServerCount = React.useMemo(
    () => activeWorkspaces.filter((ws) => ws.server === 'running').length,
    [activeWorkspaces]
  );
  const totalApparentBytes = React.useMemo(() => {
    let sum = 0;
    let any = false;
    for (const ws of activeWorkspaces) {
      if (typeof ws.sizeBytes === 'number' && Number.isFinite(ws.sizeBytes)) {
        sum += ws.sizeBytes;
        any = true;
      }
    }
    return any ? sum : null;
  }, [activeWorkspaces]);

  const filteredWorkspaces = React.useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return activeWorkspaces.filter((ws) => {
      if (repoFilter !== 'all' && ws.repoName !== repoFilter) return false;
      if (!query) return true;
      const linked = findLinkedThread(ws);
      return (
        ws.name.toLowerCase().includes(query) ||
        ws.repoName.toLowerCase().includes(query) ||
        ws.path.toLowerCase().includes(query) ||
        (ws.change?.changeId?.toLowerCase().includes(query) ?? false) ||
        (linked?.title?.toLowerCase().includes(query) ?? false)
      );
    });
  }, [activeWorkspaces, findLinkedThread, repoFilter, searchQuery]);

  const totalSizeLabel = formatBytes(totalApparentBytes);

  return (
    <>
      <div className="settings-group-label">Durango workspaces</div>
      <div className="settings-group">
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">Create a workspace before each new thread starts</div>
            <div className="setting-label-desc">
              In repositories with a durango.toml, agents create their own workspace (<code>durango-code ws new</code>
              , the bundled durango-workspaces skill) once they start changing code: an instant copy of the repository
              with its dependencies and its own port block, so parallel threads never edit the same checkout. Questions
              and quick look-ups get an answer right away. Turn this on to have Durango Code create one before every
              new thread&apos;s first message instead. Threads that already ran keep their directory.
            </div>
          </div>
          <label className="provider-toggle" title="Create a workspace before each new thread starts">
            <input
              type="checkbox"
              checked={settings.enabled}
              onChange={(e) => setSettings({ enabled: e.target.checked })}
            />
            <span />
          </label>
        </div>
      </div>

      <div className="settings-group-label">Durango Code CLI</div>
      <div className="settings-group">
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">Bundled CLI{cli?.version ? ` v${cli.version}` : ''}</div>
            <div className="setting-label-desc">
              {cli && !cli.available
                ? 'This build does not include the durango-code CLI.'
                : 'Agents and the terminal can run durango-code (also ds) without installing it: Durango Code adds it to their PATH. A CLI you installed yourself takes precedence.'}
              {cli?.binDir && (
                <>
                  {' '}
                  <code>{cli.binDir}</code>
                </>
              )}
            </div>
          </div>
        </div>
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">CLI sign-in</div>
            <div className="setting-label-desc">
              {cli?.signedIn
                ? cli.credentialSource === 'environment'
                  ? 'The CLI uses the DURANGO_CODE_TOKEN from your environment.'
                  : `The CLI is signed in${cliUser ? ` as ${cliUser}` : ''}. Sign it out with durango-code logout.`
                : 'Agents need a signed-in CLI to open and land changes. Sign it in with your Durango Code account — the same as running durango-code login.'}
              {signInError && <span className="block text-[var(--danger)]">{signInError}</span>}
            </div>
          </div>
          {cli && !cli.signedIn && (
            <div className="setting-row-actions">
              <button
                type="button"
                className="provider-auth-button"
                disabled={signingIn || !cli.available}
                onClick={() => void signIn()}
              >
                <LogIn size={13} />
                {signingIn ? 'Signing in…' : 'Sign in the CLI'}
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="settings-group-label">Active workspaces</div>
      <div className="settings-group">
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">
              {activeWorkspaces.length} active workspace{activeWorkspaces.length === 1 ? '' : 's'}
              {runningServerCount > 0 && (
                <span className="ml-2 inline-flex items-center gap-1 rounded-full bg-[var(--bg-hover)] px-2 py-0.5 text-[11px] font-normal text-[var(--success)]">
                  <span className="size-1.5 rounded-full bg-[var(--success)]" />
                  {runningServerCount} server{runningServerCount === 1 ? '' : 's'} running
                </span>
              )}
            </div>
            <div className="setting-label-desc">
              {totalSizeLabel
                ? `${totalSizeLabel} apparent size${hydratingSizes ? ' (updating…)' : ''} — copy-on-write clones share disk blocks on APFS/btrfs.`
                : hydratingSizes
                  ? 'Calculating apparent disk usage (copy-on-write clones share blocks on APFS/btrfs)…'
                  : activeWorkspaces.length === 0
                    ? 'No registered workspaces yet. Agents create them automatically when editing Durango repositories.'
                    : 'Live registry across all Durango repositories. Sizes reflect apparent usage (CoW clones share blocks).'}
              {listError && <span className="block text-[var(--danger)]">{listError}</span>}
            </div>
          </div>
          <div className="setting-row-actions">
            <button
              type="button"
              className="provider-auth-button"
              disabled={loadingWorkspaces}
              onClick={() => void refreshActiveWorkspaces()}
            >
              <RefreshCw size={13} className={loadingWorkspaces ? 'animate-spin' : ''} />
              {loadingWorkspaces ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </div>

        {activeWorkspaces.length > 3 && (
          <div className="setting-row flex-wrap gap-2">
            <div className="relative flex min-w-[200px] flex-1 items-center">
              <Search size={13} className="pointer-events-none absolute left-2.5 text-[var(--text-muted)]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter by workspace, repo, change, or thread…"
                className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-primary)] py-1.5 pl-8 pr-2.5 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
            {repoNames.length > 1 && (
              <div ref={repoDropdownRef} className="relative">
                <button
                  type="button"
                  aria-haspopup="listbox"
                  aria-expanded={repoDropdownOpen}
                  aria-label="Filter workspaces by repository"
                  onClick={() => setRepoDropdownOpen((open) => !open)}
                  className="flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] transition-colors hover:border-[var(--border-strong)] focus:border-[var(--accent)] focus:outline-none"
                >
                  <span>
                    {repoFilter === 'all' ? `All repos (${activeWorkspaces.length})` : repoFilter}
                  </span>
                  <ChevronDown
                    size={13}
                    className={`text-[var(--text-muted)] transition-transform ${repoDropdownOpen ? 'rotate-180' : ''}`}
                  />
                </button>
                {repoDropdownOpen && (
                  <div
                    role="listbox"
                    aria-label="Filter workspaces by repository"
                    className="absolute right-0 z-30 mt-1 min-w-[180px] rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated,var(--bg-secondary))] p-1 shadow-lg"
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={repoFilter === 'all'}
                      onClick={() => {
                        setRepoFilter('all');
                        setRepoDropdownOpen(false);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-[12px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      <span>All repos ({activeWorkspaces.length})</span>
                      {repoFilter === 'all' && <Check size={13} className="text-[var(--accent)]" />}
                    </button>
                    {repoNames.map((repoName) => (
                      <button
                        key={repoName}
                        type="button"
                        role="option"
                        aria-selected={repoFilter === repoName}
                        onClick={() => {
                          setRepoFilter(repoName);
                          setRepoDropdownOpen(false);
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-[12px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        <span className="truncate">{repoName}</span>
                        {repoFilter === repoName && <Check size={13} className="text-[var(--accent)]" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {filteredWorkspaces.map((ws) => {
          const linkedThread = findLinkedThread(ws);
          const rowBusy = busyWorkspaceAction[ws.path] ?? null;
          const inUse = isWorkspaceInUseByRunningThread(ws);
          const serverActive = ws.server === 'running' || ws.server === 'queued' || ws.server === 'starting';
          const sizeLabel = formatBytes(ws.sizeBytes);
          const ageLabel = formatRelativeAge(ws.lastUsedAt ?? ws.createdAt);
          const statusDotColor =
            !ws.exists || ws.status === 'missing'
              ? 'bg-[var(--danger)]'
              : ws.landing || ws.status === 'creating' || ws.server === 'queued' || ws.server === 'starting'
                ? 'bg-[var(--warning)]'
                : ws.server === 'running'
                  ? 'bg-[var(--success)]'
                  : 'bg-[var(--text-muted)]/40';
          const statusLabel =
            !ws.exists || ws.status === 'missing'
              ? 'missing'
              : ws.landing
                ? 'landing'
                : ws.status === 'creating'
                  ? 'interrupted'
                  : ws.server === 'running'
                    ? 'server running'
                    : ws.server === 'queued'
                      ? 'server queued'
                      : ws.server === 'starting'
                        ? 'server starting'
                        : ws.abandoned
                          ? 'abandoned'
                          : null;

          return (
            <div key={`active:${ws.path}`} className="setting-row flex-wrap gap-2">
              <div className="setting-label min-w-0 flex-1">
                <div className="setting-label-title flex flex-wrap items-center gap-1.5">
                  <span
                    className={`size-2 shrink-0 rounded-full ${statusDotColor}`}
                    title={statusLabel ?? 'ready'}
                    aria-hidden="true"
                  />
                  <span className="truncate font-medium">{ws.name}</span>
                  <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[11px] font-normal text-[var(--text-secondary)]">
                    {ws.repoName}
                  </span>
                  {statusLabel && (
                    <span
                      className={`rounded px-1.5 py-0.5 text-[11px] font-normal ${
                        !ws.exists || ws.status === 'missing'
                          ? 'bg-[var(--danger)]/15 text-[var(--danger)]'
                          : ws.server === 'running'
                            ? 'bg-[var(--success)]/15 text-[var(--success)]'
                            : 'bg-[var(--warning)]/15 text-[var(--warning)]'
                      }`}
                    >
                      {statusLabel}
                    </span>
                  )}
                  {inUse && (
                    <span className="rounded bg-[var(--accent)]/15 px-1.5 py-0.5 text-[11px] font-normal text-[var(--accent)]">
                      running thread
                    </span>
                  )}
                </div>
                <div className="setting-label-desc flex flex-wrap items-center gap-x-2 gap-y-1">
                  {ws.ports && (
                    <span>
                      ports {ws.ports[0]}–{ws.ports[1]}
                    </span>
                  )}
                  {sizeLabel ? (
                    <span title="Apparent size (CoW clones share blocks on APFS/btrfs)">{sizeLabel} apparent</span>
                  ) : ws.exists && hydratingSizes ? (
                    <span>sizing…</span>
                  ) : null}
                  {ageLabel && <span>used {ageLabel}</span>}
                  {ws.change && (
                    <span className="inline-flex items-center gap-1 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)]">
                      <GitBranch size={11} />
                      <code>{ws.change.changeId}</code>
                      {ws.change.status && <span>· {changeStatusLabel[ws.change.status] ?? ws.change.status}</span>}
                    </span>
                  )}
                  {linkedThread && (
                    onOpenThread ? (
                      <button
                        type="button"
                        onClick={() => onOpenThread(linkedThread.id)}
                        className="inline-flex max-w-[220px] items-center gap-1 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
                        title={`Open thread: ${linkedThread.title}`}
                      >
                        <MessageSquare size={11} className="shrink-0" />
                        <span className="truncate">{linkedThread.title || 'Untitled thread'}</span>
                      </button>
                    ) : (
                      <span
                        className="inline-flex max-w-[220px] items-center gap-1 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)]"
                        title={linkedThread.title}
                      >
                        <MessageSquare size={11} className="shrink-0" />
                        <span className="truncate">{linkedThread.title || 'Untitled thread'}</span>
                      </span>
                    )
                  )}
                </div>
              </div>
              <div className="setting-row-actions flex-wrap">
                {ws.exists && (
                  <button
                    type="button"
                    className="provider-auth-button"
                    disabled={rowBusy !== null}
                    onClick={() => void openWorkspaceFolder(ws)}
                    title={`Open ${ws.path}`}
                  >
                    <FolderOpen size={13} />
                    Open
                  </button>
                )}
                {ws.exists && (
                  <button
                    type="button"
                    className="provider-auth-button"
                    disabled={rowBusy !== null || cli?.available === false}
                    onClick={() => void toggleWorkspaceServer(ws)}
                    title={serverActive ? 'Stop workspace dev server' : 'Start workspace dev server'}
                  >
                    {serverActive ? <Square size={13} /> : <Play size={13} />}
                    {rowBusy === 'server'
                      ? serverActive
                        ? 'Stopping…'
                        : 'Starting…'
                      : serverActive
                        ? 'Stop'
                        : 'Serve'}
                  </button>
                )}
                {ws.exists && typeof window.orion?.syncDurangoWorkspace === 'function' && (
                  <button
                    type="button"
                    className="provider-auth-button"
                    disabled={rowBusy !== null || ws.landing || inUse || cli?.available === false}
                    onClick={() => void syncWorkspace(ws)}
                    title={
                      inUse
                        ? 'Cannot sync while a linked thread is running'
                        : 'durango-code ws sync: rebase/fast-forward onto latest main'
                    }
                  >
                    <RefreshCw size={13} className={rowBusy === 'sync' ? 'animate-spin' : ''} />
                    {rowBusy === 'sync' ? 'Syncing…' : 'Sync'}
                  </button>
                )}
                <button
                  type="button"
                  className="provider-auth-button"
                  disabled={rowBusy !== null || ws.landing || inUse}
                  onClick={() => void removeActiveWorkspace(ws)}
                  title={inUse ? 'Cannot remove while a linked thread is running' : `Remove workspace ${ws.name}`}
                >
                  <Trash2 size={13} />
                  {rowBusy === 'remove' ? 'Removing…' : 'Remove'}
                </button>
              </div>
            </div>
          );
        })}

        {activeWorkspaces.length > 0 && filteredWorkspaces.length === 0 && (
          <div className="setting-row">
            <div className="setting-label">
              <div className="setting-label-desc">No workspaces match the current filter.</div>
            </div>
          </div>
        )}
      </div>

      <div className="settings-group-label">Shared seeds &amp; binary cache</div>
      <div className="settings-group">
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">Copy-on-write dependency seeds &amp; binaries</div>
            <div className="setting-label-desc">
              Managed seeds (<code>~/.durango/seeds</code>) and deduplicated Electron / <code>ffmpeg-static</code>{' '}
              binaries warm automatically so new workspaces start fast without installing in the base checkout.
            </div>
          </div>
          <div className="setting-row-actions">
            <button
              type="button"
              className="provider-auth-button"
              disabled={loadingCaches}
              onClick={() => void refreshCaches()}
            >
              <RefreshCw size={13} className={loadingCaches ? 'animate-spin' : ''} />
              {loadingCaches ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </div>

        {seeds.map((seed) => {
          const sizeLabel = formatBytes(seed.bytes);
          const ageLabel = formatRelativeAge(seed.updatedAt);
          const busy = busySeedAction[seed.key] ?? null;
          return (
            <div key={`seed:${seed.key}`} className="setting-row">
              <div className="setting-label">
                <div className="setting-label-title flex items-center gap-1.5">
                  <Database size={13} className="text-[var(--text-muted)]" />
                  <span>{seed.repoName}</span>
                  <span className="text-[var(--text-muted)]">
                    · {seed.entryCount} {seed.entryCount === 1 ? 'package' : 'packages'}
                    {sizeLabel ? ` · ${sizeLabel} apparent` : ''}
                  </span>
                </div>
                <div className="setting-label-desc">
                  <code>{seed.seedDir}</code>
                  {ageLabel ? ` · updated ${ageLabel}` : ''}
                  {!seed.repoExists && ' · repository directory missing'}
                </div>
              </div>
              <div className="setting-row-actions">
                {seed.repoExists && seed.repo && (
                  <button
                    type="button"
                    className="provider-auth-button"
                    disabled={busy !== null || cli?.available === false}
                    onClick={() => void refreshSeed(seed.repo!, seed.key, seed.repoName)}
                    title={`durango-code ws seed refresh --repo ${seed.repo}`}
                  >
                    <RefreshCw size={13} className={busy === 'refresh' ? 'animate-spin' : ''} />
                    {busy === 'refresh' ? 'Refreshing…' : 'Refresh'}
                  </button>
                )}
                <button
                  type="button"
                  className="provider-auth-button"
                  disabled={busy !== null}
                  onClick={() => void cleanSeed(seed)}
                >
                  <Trash2 size={13} />
                  {busy === 'clean' ? 'Removing…' : 'Remove'}
                </button>
              </div>
            </div>
          );
        })}

        {unseededRepos.map((item) => {
          const busy = busySeedAction[`warm:${item.repo}`] ?? null;
          return (
            <div key={`unseeded:${item.repo}`} className="setting-row">
              <div className="setting-label">
                <div className="setting-label-title flex items-center gap-1.5">
                  <Database size={13} className="text-[var(--text-muted)]" />
                  <span>{item.repoName}</span>
                  <span className="text-[var(--text-muted)]">· no seed yet</span>
                </div>
                <div className="setting-label-desc">
                  Seed will warm automatically on the next workspace or install, or warm it now via CoW clone.
                </div>
              </div>
              <div className="setting-row-actions">
                <button
                  type="button"
                  className="provider-auth-button"
                  disabled={busy !== null || cli?.available === false}
                  onClick={() => void refreshSeed(item.repo, `warm:${item.repo}`, item.repoName)}
                >
                  <RefreshCw size={13} className={busy === 'refresh' ? 'animate-spin' : ''} />
                  {busy === 'refresh' ? 'Warming…' : 'Warm seed'}
                </button>
              </div>
            </div>
          );
        })}

        {seeds.length === 0 && unseededRepos.length === 0 && (
          <div className="setting-row">
            <div className="setting-label">
              <div className="setting-label-desc">No managed dependency seeds yet.</div>
            </div>
          </div>
        )}

        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title flex items-center gap-1.5">
              <HardDrive size={13} className="text-[var(--text-muted)]" />
              <span>Shared binary cache</span>
              <span className="text-[var(--text-muted)]">
                {binaryCache?.exists
                  ? `· ${binaryCache.entryCount} cached${formatBytes(binaryCache.bytes) ? ` · ${formatBytes(binaryCache.bytes)}` : ''}`
                  : '· empty'}
              </span>
            </div>
            <div className="setting-label-desc">
              {binaryCache?.exists ? (
                <>
                  <code>{binaryCache.path}</code>
                  {binaryCache.entries.length > 0 ? ` (${binaryCache.entries.slice(0, 3).join(', ')}${binaryCache.entries.length > 3 ? '…' : ''})` : ''}
                </>
              ) : (
                'Deduplicates heavy Electron and ffmpeg-static postinstall binaries across workspaces via copy-on-write.'
              )}
            </div>
          </div>
          {binaryCache?.exists && (
            <div className="setting-row-actions">
              <button
                type="button"
                className="provider-auth-button"
                disabled={cleaningBinaryCache}
                onClick={() => void cleanBinaryCache()}
              >
                <Trash2 size={13} />
                {cleaningBinaryCache ? 'Clearing…' : 'Clear'}
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="settings-group-label">Cleanup &amp; stale workspaces</div>
      <div className="settings-group">
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">Check for stale or already-shipped workspaces</div>
            <div className="setting-label-desc">
              Checks for merged, idle, or already-in-main workspaces (<code>ws prune --check-main</code>) and flags
              dirty workspaces untouched for 3+ days so you can inspect their diff or discard them.
              {scanError && <span className="block text-[var(--danger)]">{scanError}</span>}
              {scanResult?.checkMainUnsupported && (
                <span className="block text-[var(--warning)]">
                  Bundled CLI{cli?.version ? ` v${cli.version}` : ''} predates <code>--check-main</code>; edits
                  already shipped to <code>main</code> were not checked.
                </span>
              )}
              {scanResult && scanResult.removable.length === 0 && scanResult.stale.length === 0 && (
                <span className="block text-[var(--text-secondary)]">
                  No removable or stale workspaces found ({scanResult.totalKept} active kept).
                </span>
              )}
            </div>
          </div>
          <div className="setting-row-actions">
            {scanResult && scanResult.removable.length > 0 && (
              <button
                type="button"
                className="provider-auth-button"
                disabled={pruning || scanning}
                onClick={() => void pruneSafe()}
              >
                <Trash2 size={13} />
                {pruning ? 'Pruning…' : `Prune ${scanResult.removable.length} safe`}
              </button>
            )}
            <button
              type="button"
              className="provider-auth-button"
              disabled={scanning || pruning || cli?.available === false}
              onClick={() => void scanWorkspaces()}
            >
              <RefreshCw size={13} className={scanning ? 'animate-spin' : ''} />
              {scanning ? 'Scanning…' : 'Scan'}
            </button>
          </div>
        </div>
        {scanResult?.removable.map((item) => (
          <div key={`rm:${item.path}`} className="setting-row">
            <div className="setting-label">
              <div className="setting-label-title">
                {item.name} <span className="text-[var(--text-muted)]">({item.repoName})</span>
              </div>
              <div className="setting-label-desc">
                Safe to remove: {removableLabel[item.reason] ?? item.reason}
              </div>
            </div>
          </div>
        ))}
        {scanResult?.stale.map((item) => {
          const diff = diffByPath[item.path];
          return (
            <div key={`stale:${item.path}`} className="setting-row flex-col items-stretch gap-2">
              <div className="flex items-center justify-between gap-3">
                <div className="setting-label">
                  <div className="setting-label-title">
                    {item.name} <span className="text-[var(--text-muted)]">({item.repoName})</span>
                  </div>
                  <div className="setting-label-desc">
                    Stale: {item.reason}
                    {item.lastUsedAt ? ` · last touched ${new Date(item.lastUsedAt).toLocaleDateString()}` : ''}
                  </div>
                </div>
                <div className="setting-row-actions">
                  <button
                    type="button"
                    className="provider-auth-button"
                    disabled={diff?.loading || discardingPath === item.path}
                    onClick={() => void toggleDiff(item.path)}
                  >
                    <FileDiff size={13} />
                    {diff?.loading ? 'Loading…' : diff ? 'Hide diff' : 'Diff'}
                  </button>
                  <button
                    type="button"
                    className="provider-auth-button"
                    disabled={discardingPath === item.path}
                    onClick={() => void discardWorkspace(item)}
                  >
                    <Trash2 size={13} />
                    {discardingPath === item.path ? 'Discarding…' : 'Discard'}
                  </button>
                </div>
              </div>
              {diff && !diff.loading && (
                <pre className="max-h-56 overflow-auto rounded bg-[var(--bg-primary)] p-2 text-[11px] leading-snug text-[var(--text-secondary)]">
                  {diff.error ?? diff.text}
                </pre>
              )}
            </div>
          );
        })}
        {debris.map((item) => {
          const sizeLabel = formatBytes(item.bytes);
          return (
            <div key={`debris:${item.path}`} className="setting-row">
              <div className="setting-label">
                <div className="setting-label-title">
                  {debrisTitle(item)}
                  {sizeLabel ? ` (${sizeLabel})` : ''}
                </div>
                <div className="setting-label-desc">
                  {item.kind === 'stale-tmp' || item.kind === 'empty-ws-dirs' ? (
                    debrisDescription(item)
                  ) : (
                    <code>{item.path}</code>
                  )}
                </div>
              </div>
              <div className="setting-row-actions">
                <button
                  type="button"
                  className="provider-auth-button"
                  disabled={cleaningDebrisPath === item.path}
                  onClick={() => void cleanDebris(item)}
                >
                  <Trash2 size={13} />
                  {cleaningDebrisPath === item.path ? 'Removing…' : 'Remove'}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
});

export default WorkspacesSettings;
