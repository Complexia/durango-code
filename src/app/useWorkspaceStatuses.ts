import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Thread } from '../store';
import type { DurangoWorkspaceStatus } from '../types';
import { createFocusCooldown } from './focusCooldown';

// Batch local workspace status poller for the Projects Command Center, Project
// Delivery Pipeline, Fleet Radar rail, and CEO Sweep queue.
// Uses the zero-subprocess-spawn `durangoWorkspaceStatuses` IPC so polling
// dozens of workspaces takes < 1ms and never triggers shell/CLI overhead.

const POLL_MS = 8_000;
const isDocumentVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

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
    change?.checksPassed ? '1' : '0',
    change?.checkedTargets?.join(',') ?? '',
    change?.conflictCount ?? 0,
    change?.updatedAt ?? '',
  ].join('|');
};

export const useWorkspaceStatuses = (
  threads: readonly Thread[],
  enabled = true
): {
  statuses: ReadonlyMap<string, DurangoWorkspaceStatus>;
  refresh: () => Promise<void>;
  refreshRemote: (thread: Thread) => Promise<DurangoWorkspaceStatus | null>;
} => {
  const [statuses, setStatuses] = useState<ReadonlyMap<string, DurangoWorkspaceStatus>>(() => new Map());
  // Preserve any remote-enriched metadata (url, title, rejection) across fast local polls.
  const remoteCacheRef = useRef<
    Map<string, { changeId: string; url: string | null; title: string | null; rejection: string | null; status: NonNullable<DurangoWorkspaceStatus['change']>['status'] }>
  >(new Map());

  const targets = useMemo(() => {
    const out: Array<{ id: string; path: string; name?: string; repo?: string }> = [];
    for (const thread of threads) {
      if (thread.parentThreadId || !thread.durangoWorkspace?.path) continue;
      // Include open threads and recently settled ones with workspaces so Changes tab stays accurate.
      if (thread.settledAt) continue;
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
  const targetsRef = useRef(targets);
  targetsRef.current = targets;

  const mergeWithRemoteCache = useCallback(
    (id: string, next: DurangoWorkspaceStatus): DurangoWorkspaceStatus => {
      if (!next.ok || !next.change) return next;
      const cached = remoteCacheRef.current.get(id);
      if (!cached || cached.changeId !== next.change.changeId) return next;
      return {
        ...next,
        change: {
          ...next.change,
          url: next.change.url ?? cached.url,
          title: next.change.title ?? cached.title,
          rejection: next.change.rejection ?? cached.rejection,
          status: next.change.status ?? cached.status,
        },
      };
    },
    []
  );

  const refresh = useCallback(async () => {
    const currentTargets = targetsRef.current;
    if (currentTargets.length === 0) {
      setStatuses((current) => (current.size === 0 ? current : new Map()));
      return;
    }
    let rawStatuses: Record<string, DurangoWorkspaceStatus> = {};
    if (window.orion?.durangoWorkspaceStatuses) {
      const result = await window.orion
        .durangoWorkspaceStatuses({ workspaces: currentTargets })
        .catch(() => null);
      if (result?.ok && result.statuses) rawStatuses = result.statuses;
    } else if (window.orion?.durangoWorkspaceStatus) {
      // Fallback for older preload bridges.
      const entries = await Promise.all(
        currentTargets.slice(0, 30).map(async (item) => {
          const res = await window.orion
            ?.durangoWorkspaceStatus?.({ path: item.path, name: item.name, repo: item.repo, remote: false })
            .catch(() => null);
          return res ? ([item.id, res] as const) : null;
        })
      );
      for (const entry of entries) {
        if (entry) rawStatuses[entry[0]] = entry[1];
      }
    }

    setStatuses((current) => {
      let changed = current.size !== Object.keys(rawStatuses).length;
      const next = new Map<string, DurangoWorkspaceStatus>();
      for (const [id, raw] of Object.entries(rawStatuses)) {
        const merged = mergeWithRemoteCache(id, raw);
        next.set(id, merged);
        if (!changed && statusSignature(current.get(id)) !== statusSignature(merged)) {
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [mergeWithRemoteCache]);

  const refreshRemote = useCallback(async (thread: Thread): Promise<DurangoWorkspaceStatus | null> => {
    const ws = thread.durangoWorkspace;
    if (!ws?.path || !window.orion?.durangoWorkspaceStatus) return null;
    const next = await window.orion
      .durangoWorkspaceStatus({ path: ws.path, name: ws.name, repo: ws.repo, remote: true })
      .catch(() => null);
    if (!next?.ok) return null;
    if (next.change) {
      remoteCacheRef.current.set(thread.id, {
        changeId: next.change.changeId,
        url: next.change.url ?? null,
        title: next.change.title ?? null,
        rejection: next.change.rejection ?? null,
        status: next.change.status ?? null,
      });
    }
    setStatuses((current) => {
      const updated = new Map(current);
      updated.set(thread.id, next);
      return updated;
    });
    return next;
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    const focusCooldown = createFocusCooldown(3_000);
    const run = () => {
      focusCooldown.mark();
      void refresh();
    };
    run();
    const timer = window.setInterval(() => {
      if (isDocumentVisible()) run();
    }, POLL_MS);
    const onResume = () => {
      if (!isDocumentVisible()) return;
      focusCooldown.trigger(() => {
        if (isDocumentVisible()) void refresh();
      });
    };
    window.addEventListener('focus', onResume);
    document.addEventListener('visibilitychange', onResume);
    return () => {
      focusCooldown.cancel();
      window.clearInterval(timer);
      window.removeEventListener('focus', onResume);
      document.removeEventListener('visibilitychange', onResume);
    };
  }, [enabled, targetsKey, refresh]);

  return { statuses, refresh, refreshRemote };
};
