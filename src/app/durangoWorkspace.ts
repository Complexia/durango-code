// Naming and multi-workspace helpers for Durango workspaces (docs/workspaces.md).
// `durango-code ws` names are 1-48 lowercase letters, digits, '-' or '_',
// starting with a letter or digit.

import type { Thread, ThreadDurangoWorkspace } from '../store';

const NAME_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'can', 'could', 'do', 'for', 'from', 'how', 'i', 'in', 'is',
  'it', 'its', 'me', 'my', 'of', 'on', 'or', 'our', 'please', 'so', 'that', 'the', 'this', 'to', 'we',
  'what', 'when', 'with', 'would', 'you', 'your',
]);

/** A readable, unique-enough workspace name from the thread's first message (or title). */
export const durangoWorkspaceName = (seed: string, random: () => number = Math.random) => {
  const words = seed
    .toLowerCase()
    .replace(/[^a-z0-9\s-]+/g, ' ')
    .split(/[\s-]+/)
    .filter((word) => word && !NAME_STOPWORDS.has(word))
    .slice(0, 4);
  const base = words.join('-').slice(0, 36).replace(/-+$/, '') || 'thread';
  const suffix = Math.floor(random() * 36 ** 4)
    .toString(36)
    .padStart(4, '0');
  return `${base}-${suffix}`;
};

/** Normalizes a workspace path for deduplication across trailing slashes. */
export const normalizeWorkspacePath = (value: string): string => {
  const trimmed = value.trim();
  if (trimmed === '/' || trimmed === '\\') return trimmed;
  return trimmed.replace(/[\\/]+$/, '');
};

/**
 * Deduplicated list of every Durango workspace associated with a thread
 * (union of `thread.durangoWorkspace` and `thread.durangoWorkspaces ?? []`),
 * preserving `thread.durangoWorkspace` first when present.
 */
export const threadDurangoWorkspaces = (
  thread: Pick<Thread, 'durangoWorkspace' | 'durangoWorkspaces'> | null | undefined
): ThreadDurangoWorkspace[] => {
  if (!thread) return [];
  const out: ThreadDurangoWorkspace[] = [];
  const seen = new Set<string>();
  const add = (ws: ThreadDurangoWorkspace | null | undefined) => {
    if (!ws || typeof ws.path !== 'string' || !ws.path.trim()) return;
    const key = normalizeWorkspacePath(ws.path);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(ws);
  };
  add(thread.durangoWorkspace);
  if (Array.isArray(thread.durangoWorkspaces)) {
    for (const ws of thread.durangoWorkspaces) add(ws);
  }
  return out;
};

/**
 * Merges newly discovered workspaces into an existing list, deduplicating by
 * normalized path while preserving earlier entries' order and non-adopted flag.
 */
export const mergeThreadDurangoWorkspaces = (
  existing: readonly ThreadDurangoWorkspace[],
  added: readonly ThreadDurangoWorkspace[]
): ThreadDurangoWorkspace[] => {
  const out: ThreadDurangoWorkspace[] = [];
  const indexByKey = new Map<string, number>();
  for (const ws of existing) {
    if (!ws || typeof ws.path !== 'string' || !ws.path.trim()) continue;
    const key = normalizeWorkspacePath(ws.path);
    if (indexByKey.has(key)) continue;
    indexByKey.set(key, out.length);
    out.push(ws);
  }
  for (const ws of added) {
    if (!ws || typeof ws.path !== 'string' || !ws.path.trim()) continue;
    const key = normalizeWorkspacePath(ws.path);
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      const prev = out[existingIdx]!;
      out[existingIdx] = {
        ...prev,
        ...ws,
        // Never downgrade a primary app-managed workspace to adopted.
        adopted: prev.adopted === false || prev.adopted === undefined ? prev.adopted : ws.adopted,
      };
    } else {
      indexByKey.set(key, out.length);
      out.push(ws);
    }
  }
  return out;
};

/**
 * Returns the thread's app-managed (`!adopted`) Durango workspace, if any.
 * Adopted workspaces created mid-thread by agents or subagents are never the
 * thread's primary execution workspace.
 */
export const managedThreadDurangoWorkspace = (
  thread: Pick<Thread, 'durangoWorkspace' | 'durangoWorkspaces'> | null | undefined
): ThreadDurangoWorkspace | undefined => {
  if (!thread) return undefined;
  if (thread.durangoWorkspace && !thread.durangoWorkspace.adopted) return thread.durangoWorkspace;
  if (Array.isArray(thread.durangoWorkspaces)) {
    return thread.durangoWorkspaces.find((ws) => ws && !ws.adopted);
  }
  return undefined;
};

/** A resumed session must keep the directory in which it was recorded. */
export const canStartSourceWorkspace = (thread: Thread) =>
  !thread.remote && !thread.fleetWorkingDir && !thread.parentThreadId && !thread.branchedFromThreadId && !thread.subagent &&
  !managedThreadDurangoWorkspace(thread) && !Object.values(thread.agentSessionIds ?? {}).some(Boolean) &&
  (!thread.summary.lastAgentRun || Boolean(thread.durangoWorkspaceRemovedAt));

export const canChooseSourceTarget = (thread: Thread) =>
  thread.status !== 'running' && !threadDurangoWorkspaces(thread).length && canStartSourceWorkspace(thread);

export const canClearSourceTarget = (thread: Thread) =>
  Boolean(thread.sourceTarget) && !thread.remote && thread.status !== 'running' && !managedThreadDurangoWorkspace(thread);

// Handover resets sessions and restores the transcript first. A prior run
// without a transferred workspace needs the same restart as a local removal.
export const handoverSourceTargetPatch = (
  sourceTarget: Thread['sourceTarget'],
  workspace: Thread['durangoWorkspace'],
  thread: Thread | undefined
) => ({
  sourceTarget,
  durangoWorkspaceRemovedAt: sourceTarget && !workspace && thread?.summary.lastAgentRun
    ? new Date().toISOString()
    : undefined,
});

/**
 * Computes the next `durangoWorkspace` and `durangoWorkspaces` fields after
 * detaching `removedPath`. When detaching the managed (`!adopted`) workspace,
 * never promote an `adopted: true` workspace into `durangoWorkspace` (so
 * `ensureThreadDurangoWorkspace` creates a fresh managed workspace on the next
 * turn while preserving any remaining adopted workspaces in `durangoWorkspaces`).
 */
export const detachThreadDurangoWorkspace = (
  thread: Pick<Thread, 'durangoWorkspace' | 'durangoWorkspaces'>,
  removedPath: string
): {
  changed: boolean;
  removedWasPrimaryNonAdopted: boolean;
  durangoWorkspace: ThreadDurangoWorkspace | undefined;
  durangoWorkspaces: ThreadDurangoWorkspace[] | undefined;
} => {
  const targetKey = normalizeWorkspacePath(removedPath);
  const all = threadDurangoWorkspaces(thread);
  const removed = all.find((ws) => normalizeWorkspacePath(ws.path) === targetKey);
  const remaining = all.filter((ws) => normalizeWorkspacePath(ws.path) !== targetKey);
  if (!removed || remaining.length === all.length) {
    return {
      changed: false,
      removedWasPrimaryNonAdopted: false,
      durangoWorkspace: thread.durangoWorkspace ?? undefined,
      durangoWorkspaces: thread.durangoWorkspaces,
    };
  }
  const primaryMatches =
    Boolean(thread.durangoWorkspace?.path) &&
    normalizeWorkspacePath(thread.durangoWorkspace!.path) === targetKey;
  const removedWasPrimaryNonAdopted = Boolean(!removed.adopted);
  const nextManaged = remaining.find((ws) => !ws.adopted);
  let nextPrimary: ThreadDurangoWorkspace | undefined;
  if (removedWasPrimaryNonAdopted) {
    // Only promote another managed workspace; leave `durangoWorkspace` undefined
    // when only adopted workspaces remain so the next turn creates a new managed workspace.
    nextPrimary = nextManaged;
  } else if (primaryMatches) {
    nextPrimary = nextManaged ?? remaining[0] ?? undefined;
  } else {
    nextPrimary = thread.durangoWorkspace ?? undefined;
  }
  const nextList = remaining.length > 0 ? remaining : undefined;
  return {
    changed: true,
    removedWasPrimaryNonAdopted,
    durangoWorkspace: nextPrimary,
    durangoWorkspaces: nextList,
  };
};

/**
 * Builds the thread update patch for detaching `removedPath`. When removing a
 * primary app-managed (`!adopted`) workspace, `agentSessionIds` are cleared so
 * the next turn starts cleanly in the project or a new workspace, while
 * preserving `pendingResumeContext` (existing or freshly built from the
 * thread's transcript) so conversation history is not lost.
 */
export const buildDetachedWorkspaceThreadPatch = ({
  thread,
  removedPath,
  removedAt,
  resumeContext,
}: {
  thread: Pick<Thread, 'durangoWorkspace' | 'durangoWorkspaces' | 'pendingResumeContext'>;
  removedPath: string;
  removedAt: string;
  resumeContext?: string | null;
}): { changed: false } | { changed: true; removedWasPrimaryNonAdopted: boolean; patch: Partial<Thread> } => {
  const detached = detachThreadDurangoWorkspace(thread, removedPath);
  if (!detached.changed) return { changed: false };
  if (!detached.removedWasPrimaryNonAdopted) {
    return {
      changed: true,
      removedWasPrimaryNonAdopted: false,
      patch: {
        durangoWorkspace: detached.durangoWorkspace,
        durangoWorkspaces: detached.durangoWorkspaces,
      },
    };
  }
  const preservedResumeContext = thread.pendingResumeContext?.trim()
    ? thread.pendingResumeContext
    : resumeContext?.trim()
      ? resumeContext
      : undefined;
  return {
    changed: true,
    removedWasPrimaryNonAdopted: true,
    patch: {
      durangoWorkspace: detached.durangoWorkspace,
      durangoWorkspaces: detached.durangoWorkspaces,
      durangoWorkspaceRemovedAt: removedAt,
      agentSessionIds: undefined,
      pendingForkProviders: undefined,
      ...(preservedResumeContext ? { pendingResumeContext: preservedResumeContext } : {}),
    },
  };
};
