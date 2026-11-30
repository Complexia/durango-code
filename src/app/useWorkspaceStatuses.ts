import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useOrionStore, type Thread, type ThreadLastKnownChange } from '../store';
import type { DurangoWorkspaceStatus } from '../types';
import { resolveWorkspaceOwnership, TERMINAL_CHANGE_STATUSES } from './commandCenter';
import { createFocusCooldown } from './focusCooldown';

// Hardened batch workspace status poller for the Command Center, Project
// Delivery Pipeline, Fleet Radar rail, and CEO Sweep queue.
// - Pure controller (`createWorkspaceStatusController`) is unit-tested with
//   deferred promises & fake timers (coalescing, out-of-order generation guards,
//   failure retention, eviction, chunking, unmount safety).
// - Preserves authoritative terminal Source statuses (`landed`/`archived`/`abandoned`)
//   for the same changeId so stale local `.durango/change.json` cannot regress them,
//   while immediately invalidating cached state when the workspace switches to a
//   new changeId.

const POLL_MS = 30_000;
export const WORKSPACE_BATCH_CHUNK_SIZE = 100;
export const REMOTE_SYNC_CONCURRENCY = 6;

const isDocumentVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

export type WorkspaceTarget = {
  id: string;
  path: string;
  name?: string;
  repo?: string;
};

export type RemoteCachedChange = {
  changeId: string;
  status: NonNullable<DurangoWorkspaceStatus['change']>['status'];
  url: string | null;
  title: string | null;
  rejection: string | null;
  confirmedAt: number;
};

export type RemoteRefreshResult = {
  ok: boolean;
  status?: DurangoWorkspaceStatus;
  error?: string;
};

export type RemoteSyncBatchResult = {
  total: number;
  succeeded: number;
  failed: number;
  firstError: string | null;
};

export const isTerminalChangeStatus = (
  status: string | null | undefined
): status is 'landed' | 'archived' | 'abandoned' =>
  typeof status === 'string' && (TERMINAL_CHANGE_STATUSES as ReadonlySet<string>).has(status);

/**
 * Merges a fast local workspace poll result with cached remote Source metadata.
 * - Different changeId → invalidates the old cache entry completely.
 * - Same changeId with a confirmed terminal Source status (`landed`/`archived`/`abandoned`)
 *   → preserves the terminal status even if local `.durango/change.json` still says `open`.
 */
export const mergeWorkspaceStatusWithRemoteCache = (
  next: DurangoWorkspaceStatus,
  cached: RemoteCachedChange | undefined
): { status: DurangoWorkspaceStatus; invalidated: boolean } => {
  if (!cached) return { status: next, invalidated: false };
  if (!next.ok || !next.change?.changeId) {
    // Workspace no longer reports a local change (e.g. cleaned up): drop cache.
    return { status: next, invalidated: true };
  }
  if (cached.changeId !== next.change.changeId) {
    return { status: next, invalidated: true };
  }
  const mergedStatus = isTerminalChangeStatus(cached.status)
    ? cached.status
    : (next.change.status ?? cached.status);
  return {
    invalidated: false,
    status: {
      ...next,
      change: {
        ...next.change,
        status: mergedStatus,
        url: next.change.url ?? cached.url,
        title: next.change.title ?? cached.title,
        rejection: next.change.rejection ?? cached.rejection,
      },
    },
  };
};

const statusSignature = (status: DurangoWorkspaceStatus | undefined): string => {
  if (!status) return '';
  const change = status.change;
  return [
    status.ok ? '1' : '0',
    status.exists ? '1' : '0',
    status.server ?? '',
    status.landing ? '1' : '0',
    change?.changeId ?? '',
    change?.status ?? '',
    change?.url ?? '',
    change?.title ?? '',
    change?.rejection ?? '',
    change?.error ?? '',
    change?.checksPassed ? '1' : '0',
    change?.checkedTargets?.join(',') ?? '',
    change?.conflictCount ?? 0,
    change?.updatedAt ?? '',
  ].join('|');
};

export type WorkspaceStatusTransport = {
  fetchBatch?: (workspaces: WorkspaceTarget[]) => Promise<{ ok: boolean; statuses?: Record<string, DurangoWorkspaceStatus>; error?: string } | null | undefined>;
  fetchSingle?: (input: { path: string; name?: string; repo?: string; remote?: boolean }) => Promise<DurangoWorkspaceStatus | null | undefined>;
};

export type WorkspaceStatusSnapshot = {
  statuses: ReadonlyMap<string, DurangoWorkspaceStatus>;
  staleError: string | null;
};

/**
 * Pure, framework-independent controller for polling & reconciling workspace
 * statuses. Supports deterministic unit testing with deferred promises.
 */
export const createWorkspaceStatusController = ({
  transport,
  onChange,
  onObservedStatuses,
  chunkSize = WORKSPACE_BATCH_CHUNK_SIZE,
  now = () => Date.now(),
}: {
  transport: WorkspaceStatusTransport;
  onChange: (snapshot: WorkspaceStatusSnapshot) => void;
  onObservedStatuses?: (statuses: ReadonlyMap<string, DurangoWorkspaceStatus>) => void;
  chunkSize?: number;
  now?: () => number;
}) => {
  let disposed = false;
  let targets: WorkspaceTarget[] = [];
  let statuses: ReadonlyMap<string, DurangoWorkspaceStatus> = new Map();
  let staleError: string | null = null;
  const remoteCache = new Map<string, RemoteCachedChange>();
  let generation = 0;
  let inFlight = false;
  let rerunPending = false;

  const emit = () => {
    if (!disposed) onChange({ statuses, staleError });
  };

  const setTargets = (nextTargets: WorkspaceTarget[]) => {
    targets = nextTargets;
    const activeIds = new Set(nextTargets.map((item) => item.id));
    let evicted = false;
    const pruned = new Map<string, DurangoWorkspaceStatus>();
    for (const [id, value] of statuses) {
      if (activeIds.has(id)) pruned.set(id, value);
      else evicted = true;
    }
    for (const id of [...remoteCache.keys()]) {
      if (!activeIds.has(id)) remoteCache.delete(id);
    }
    if (evicted) {
      statuses = pruned;
      if (pruned.size === 0) staleError = null;
      emit();
    }
  };

  const fetchTargetsChunked = async (batchTargets: WorkspaceTarget[]) => {
    const merged: Record<string, DurangoWorkspaceStatus> = {};
    let hadFailure = false;
    let firstError: string | null = null;

    if (transport.fetchBatch) {
      for (let offset = 0; offset < batchTargets.length; offset += chunkSize) {
        const chunk = batchTargets.slice(offset, offset + chunkSize);
        try {
          const result = await transport.fetchBatch(chunk);
          if (result?.ok && result.statuses) {
            Object.assign(merged, result.statuses);
          } else {
            hadFailure = true;
            firstError ??= result?.error ?? 'Could not refresh workspace statuses.';
          }
        } catch (error) {
          hadFailure = true;
          firstError ??= error instanceof Error ? error.message : String(error);
        }
      }
    } else if (transport.fetchSingle) {
      const singleConcurrency = Math.min(8, Math.max(1, chunkSize));
      let cursor = 0;
      const workers = Array.from({ length: Math.min(singleConcurrency, batchTargets.length) }, async () => {
        while (cursor < batchTargets.length) {
          const item = batchTargets[cursor];
          cursor += 1;
          try {
            const res = await transport.fetchSingle!({
              path: item.path,
              name: item.name,
              repo: item.repo,
              remote: false,
            });
            if (res?.ok) merged[item.id] = res;
            else {
              hadFailure = true;
              firstError ??= res?.error ?? 'Could not refresh workspace status.';
            }
          } catch (error) {
            hadFailure = true;
            firstError ??= error instanceof Error ? error.message : String(error);
          }
        }
      });
      await Promise.all(workers);
    }

    return { merged, hadFailure, firstError };
  };

  const refresh = async (): Promise<void> => {
    if (disposed) return;
    if (inFlight) {
      rerunPending = true;
      return;
    }
    const snapshotTargets = targets;
    if (snapshotTargets.length === 0) {
      if (statuses.size > 0 || staleError !== null) {
        statuses = new Map();
        staleError = null;
        emit();
      }
      return;
    }

    inFlight = true;
    const reqGen = ++generation;
    try {
      const { merged, hadFailure, firstError } = await fetchTargetsChunked(snapshotTargets);
      if (disposed || reqGen !== generation) return;

      const activeIds = new Set(targets.map((item) => item.id));
      const nextMap = new Map<string, DurangoWorkspaceStatus>();

      // Retain previous entries for any target whose chunk failed (never wipe to empty on error).
      for (const id of activeIds) {
        if (Object.prototype.hasOwnProperty.call(merged, id)) {
          const raw = merged[id];
          const reconciled = mergeWorkspaceStatusWithRemoteCache(raw, remoteCache.get(id));
          if (reconciled.invalidated) remoteCache.delete(id);
          nextMap.set(id, reconciled.status);
        } else if (hadFailure && statuses.has(id)) {
          nextMap.set(id, statuses.get(id)!);
        }
      }

      let mapChanged = nextMap.size !== statuses.size;
      if (!mapChanged) {
        for (const [id, val] of nextMap) {
          if (statusSignature(statuses.get(id)) !== statusSignature(val)) {
            mapChanged = true;
            break;
          }
        }
      }

      const nextError = hadFailure ? (firstError ?? 'Workspace status refresh failed — showing last known state.') : null;
      const errorChanged = nextError !== staleError;

      if (mapChanged) statuses = nextMap;
      staleError = nextError;
      if (mapChanged || errorChanged) emit();
      if (mapChanged) onObservedStatuses?.(statuses);
    } finally {
      inFlight = false;
      if (rerunPending && !disposed) {
        rerunPending = false;
        void refresh();
      }
    }
  };

  const refreshRemote = async (target: WorkspaceTarget): Promise<RemoteRefreshResult> => {
    if (disposed) return { ok: false, error: 'Unmounted.' };
    if (!transport.fetchSingle) return { ok: false, error: 'Source lookup is unavailable.' };
    const reqGen = ++generation;
    let next: DurangoWorkspaceStatus | null | undefined;
    try {
      next = await transport.fetchSingle({
        path: target.path,
        name: target.name,
        repo: target.repo,
        remote: true,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (disposed) return { ok: false, error: 'Unmounted.' };
    if (!next?.ok) {
      return { ok: false, error: next?.error ?? 'Could not fetch status from Durango Source.' };
    }
    if (next.change?.error) {
      return { ok: false, status: next, error: next.change.error };
    }
    if (next.change?.changeId) {
      remoteCache.set(target.id, {
        changeId: next.change.changeId,
        status: next.change.status ?? null,
        url: next.change.url ?? null,
        title: next.change.title ?? null,
        rejection: next.change.rejection ?? null,
        confirmedAt: now(),
      });
    } else {
      remoteCache.delete(target.id);
    }

    // Apply only if this target is still active (even if a local poll overlapped,
    // remoteCache ensures future local polls preserve terminal status).
    if (reqGen <= generation) {
      const updated = new Map(statuses);
      updated.set(target.id, next);
      statuses = updated;
      emit();
      onObservedStatuses?.(statuses);
    }
    return { ok: true, status: next };
  };

  const refreshRemoteMany = async (list: WorkspaceTarget[], concurrency = REMOTE_SYNC_CONCURRENCY): Promise<RemoteSyncBatchResult> => {
    if (list.length === 0) return { total: 0, succeeded: 0, failed: 0, firstError: null };
    let cursor = 0;
    let succeeded = 0;
    let failed = 0;
    let firstError: string | null = null;
    const workers = Array.from({ length: Math.min(concurrency, list.length) }, async () => {
      while (cursor < list.length && !disposed) {
        const item = list[cursor];
        cursor += 1;
        const res = await refreshRemote(item);
        if (res.ok) succeeded += 1;
        else {
          failed += 1;
          firstError ??= res.error ?? 'Could not sync change status from Durango Source.';
        }
      }
    });
    await Promise.all(workers);
    return { total: list.length, succeeded, failed, firstError };
  };

  const dispose = () => {
    disposed = true;
    rerunPending = false;
  };

  return {
    setTargets,
    refresh,
    refreshRemote,
    refreshRemoteMany,
    dispose,
    getSnapshot: (): WorkspaceStatusSnapshot => ({ statuses, staleError }),
  };
};

const syncPersistedThreadChanges = (observed: ReadonlyMap<string, DurangoWorkspaceStatus>) => {
  const state = useOrionStore.getState();
  const ownership = resolveWorkspaceOwnership(state.threads);
  const nowIso = new Date().toISOString();

  for (const [threadId, status] of observed) {
    if (!status.ok || !status.change?.changeId || !status.change.status) continue;
    const thread = state.threads.find((candidate) => candidate.id === threadId);
    if (!thread || thread.parentThreadId) continue;

    const wsPathKey = thread.durangoWorkspace?.path?.replace(/[\\/]+$/, '') ?? null;
    const wsOwner = wsPathKey ? ownership.get(wsPathKey) : undefined;
    if (wsPathKey && wsOwner && (wsOwner.ambiguous || wsOwner.ownerThreadId !== thread.id)) continue;

    const nextRecord: ThreadLastKnownChange = {
      changeId: status.change.changeId,
      status: status.change.status,
      url: status.change.url ?? thread.lastKnownChange?.url ?? null,
      title: status.change.title ?? (thread.lastKnownChange?.changeId === status.change.changeId ? thread.lastKnownChange.title : null) ?? null,
      updatedAt: status.change.updatedAt ?? nowIso,
    };

    const prev = thread.lastKnownChange;
    const changed =
      !prev ||
      prev.changeId !== nextRecord.changeId ||
      prev.status !== nextRecord.status ||
      (prev.url ?? null) !== (nextRecord.url ?? null) ||
      (prev.title ?? null) !== (nextRecord.title ?? null);

    if (changed) {
      state.updateThread(thread.id, { lastKnownChange: nextRecord });
    }
  }
};

export const useWorkspaceStatuses = (
  threads: readonly Thread[],
  enabled = true
): {
  statuses: ReadonlyMap<string, DurangoWorkspaceStatus>;
  staleError: string | null;
  refresh: () => Promise<void>;
  refreshRemote: (thread: Thread) => Promise<RemoteRefreshResult>;
  refreshRemoteMany: (threadsToSync: readonly Thread[]) => Promise<RemoteSyncBatchResult>;
} => {
  const [snapshot, setSnapshot] = useState<WorkspaceStatusSnapshot>(() => ({ statuses: new Map(), staleError: null }));

  const controllerRef = useRef<ReturnType<typeof createWorkspaceStatusController> | null>(null);
  if (!controllerRef.current) {
    const hasBatch = typeof window !== 'undefined' && typeof window.orion?.durangoWorkspaceStatuses === 'function';
    controllerRef.current = createWorkspaceStatusController({
      transport: {
        ...(hasBatch
          ? {
              fetchBatch: (workspaces) => window.orion!.durangoWorkspaceStatuses!({ workspaces }),
            }
          : {}),
        fetchSingle: (input) =>
          window.orion?.durangoWorkspaceStatus
            ? window.orion.durangoWorkspaceStatus(input)
            : Promise.resolve(null),
      },
      onChange: (next) => setSnapshot(next),
      onObservedStatuses: syncPersistedThreadChanges,
    });
  }

  // Dispose controller on unmount so post-unmount completions are safely dropped.
  useEffect(() => {
    const controller = controllerRef.current!;
    return () => controller.dispose();
  }, []);

  const targets = useMemo<WorkspaceTarget[]>(() => {
    const out: WorkspaceTarget[] = [];
    for (const thread of threads) {
      if (thread.parentThreadId || !thread.durangoWorkspace?.path || thread.settledAt) continue;
      out.push({
        id: thread.id,
        path: thread.durangoWorkspace.path,
        name: thread.durangoWorkspace.name,
        repo: thread.durangoWorkspace.repo,
      });
    }
    return out;
  }, [threads]);

  const targetsKey = useMemo(
    () => targets.map((item) => `${item.id}:${item.path}`).join('\n'),
    [targets]
  );

  useEffect(() => {
    controllerRef.current?.setTargets(targets);
  }, [targets, targetsKey]);

  const refresh = useCallback(async () => {
    await controllerRef.current?.refresh();
  }, []);

  const refreshRemote = useCallback(async (thread: Thread): Promise<RemoteRefreshResult> => {
    const ws = thread.durangoWorkspace;
    if (!ws?.path) return { ok: false, error: 'This thread has no local workspace to sync.' };
    return (
      (await controllerRef.current?.refreshRemote({
        id: thread.id,
        path: ws.path,
        name: ws.name,
        repo: ws.repo,
      })) ?? { ok: false, error: 'Sync unavailable.' }
    );
  }, []);

  const refreshRemoteMany = useCallback(async (threadsToSync: readonly Thread[]): Promise<RemoteSyncBatchResult> => {
    const list: WorkspaceTarget[] = threadsToSync
      .filter((thread) => Boolean(thread.durangoWorkspace?.path))
      .map((thread) => ({
        id: thread.id,
        path: thread.durangoWorkspace!.path,
        name: thread.durangoWorkspace!.name,
        repo: thread.durangoWorkspace!.repo,
      }));
    return (
      (await controllerRef.current?.refreshRemoteMany(list)) ?? {
        total: 0,
        succeeded: 0,
        failed: 0,
        firstError: null,
      }
    );
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    const focusCooldown = createFocusCooldown(3_000);
    const run = () => {
      focusCooldown.mark();
      void controllerRef.current?.refresh();
    };
    run();
    const timer = window.setInterval(() => {
      if (isDocumentVisible()) run();
    }, POLL_MS);
    const onResume = () => {
      if (!isDocumentVisible()) return;
      focusCooldown.trigger(() => {
        if (isDocumentVisible()) void controllerRef.current?.refresh();
      });
    };
    window.addEventListener('focus', onResume);
    document.addEventListener('visibilitychange', onResume);
    const unsubscribeChanged = window.orion?.onDurangoWorkspaceChanged?.(() => {
      if (isDocumentVisible()) run();
    });
    return () => {
      focusCooldown.cancel();
      window.clearInterval(timer);
      window.removeEventListener('focus', onResume);
      document.removeEventListener('visibilitychange', onResume);
      unsubscribeChanged?.();
    };
  }, [enabled, targetsKey]);

  return {
    statuses: snapshot.statuses,
    staleError: snapshot.staleError,
    refresh,
    refreshRemote,
    refreshRemoteMany,
  };
};
