import { ensureThreadTranscript, type Thread, useOrionStore } from '../store';
import type { ImportableSessionSummary, ImportedSessionTranscript } from '../types';

/**
 * Per-thread re-sync serializer + monotonic generation guard so concurrent or
 * out-of-order re-syncs for the same thread never race or commit stale reads.
 */
const inFlightSyncByThreadId = new Map<string, Promise<unknown>>();
const syncGenerationByThreadId = new Map<string, number>();

export const runSerializedThreadSync = <T,>(
  threadId: string,
  task: (isCurrent: () => boolean) => Promise<T>
): Promise<T> => {
  const gen = (syncGenerationByThreadId.get(threadId) ?? 0) + 1;
  syncGenerationByThreadId.set(threadId, gen);
  const previous = inFlightSyncByThreadId.get(threadId) ?? Promise.resolve();
  const isCurrent = () => syncGenerationByThreadId.get(threadId) === gen;
  const next = previous
    .catch(() => {})
    .then(() => task(isCurrent));
  inFlightSyncByThreadId.set(threadId, next);
  void next.finally(() => {
    if (inFlightSyncByThreadId.get(threadId) === next) {
      inFlightSyncByThreadId.delete(threadId);
    }
  });
  return next;
};

export const deriveTranscriptSourceCounts = (
  transcript: ImportedSessionTranscript,
  fallback?: Pick<ImportableSessionSummary, 'turnCount' | 'messageCount' | 'updatedAt'> | null
) => {
  const sourceMessageCount =
    typeof transcript.sourceMessageCount === 'number' && Number.isFinite(transcript.sourceMessageCount)
      ? transcript.sourceMessageCount
      : typeof fallback?.messageCount === 'number' && Number.isFinite(fallback.messageCount)
        ? fallback.messageCount
        : transcript.messages.length;
  const userCount = transcript.messages.filter((m) => m.role === 'user').length;
  const agentCount = transcript.messages.filter((m) => m.role === 'agent').length;
  const sourceTurnCount =
    typeof transcript.sourceTurnCount === 'number' && Number.isFinite(transcript.sourceTurnCount)
      ? transcript.sourceTurnCount
      : typeof fallback?.turnCount === 'number' && Number.isFinite(fallback.turnCount)
        ? fallback.turnCount
        : Math.max(userCount, agentCount);
  const sourceUpdatedAt = transcript.updatedAt ?? fallback?.updatedAt ?? undefined;
  return { sourceTurnCount, sourceMessageCount, sourceUpdatedAt };
};

/**
 * Reads the latest local Antigravity transcript for an existing thread and
 * smoothly reconciles newly added turns into that thread without creating a
 * duplicate thread, duplicating messages, or clobbering local draft text.
 * Serialized per thread and guarded against active runs / binding changes.
 */
export const syncAntigravityThreadLatestTurns = async (
  thread: Thread,
  projectPath: string | null | undefined,
  options?: { isThreadBusy?: () => boolean }
): Promise<{
  ok: boolean;
  addedCount: number;
  updatedCount: number;
  skippedReason?: 'active-run' | 'binding-changed' | 'stale' | 'not-found';
  error?: string;
}> => {
  const readFn = window.orion?.readImportableSessions;
  const expectedAgentSessionId = thread.agentSessionIds?.antigravity ?? null;
  const expectedImportedSessionId =
    thread.importedFrom?.providerId === 'antigravity' ? thread.importedFrom.sessionId : null;
  const sessionId = expectedAgentSessionId || expectedImportedSessionId;
  if (!readFn || !sessionId) {
    return { ok: false, addedCount: 0, updatedCount: 0, error: 'This thread has no local Antigravity session to sync.' };
  }

  return runSerializedThreadSync(thread.id, async (isCurrent) => {
    if (options?.isThreadBusy?.()) {
      return {
        ok: false,
        addedCount: 0,
        updatedCount: 0,
        skippedReason: 'active-run' as const,
        error: 'Wait for the active run to finish before syncing turns.',
      };
    }

    const result = await readFn({
      sessions: [
        {
          providerId: 'antigravity',
          filePath: '',
          sessionId,
          cwd: projectPath ?? '',
          title: thread.title,
          createdAt: thread.createdAt,
        },
      ],
    }).catch((error: unknown) => ({ ok: false as const, error: String(error) }));

    if (!isCurrent()) {
      return {
        ok: false,
        addedCount: 0,
        updatedCount: 0,
        skippedReason: 'stale' as const,
        error: 'A newer sync superseded this read.',
      };
    }
    if (!result.ok) {
      return { ok: false, addedCount: 0, updatedCount: 0, error: result.error };
    }
    const transcript = result.sessions[0];
    if (!transcript) {
      return { ok: false, addedCount: 0, updatedCount: 0, error: 'No local Antigravity transcript was found for this thread.' };
    }

    try {
      await ensureThreadTranscript(thread.id);
    } catch (error) {
      return {
        ok: false,
        addedCount: 0,
        updatedCount: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    if (!isCurrent()) {
      return {
        ok: false,
        addedCount: 0,
        updatedCount: 0,
        skippedReason: 'stale' as const,
        error: 'A newer sync superseded this read.',
      };
    }
    if (options?.isThreadBusy?.()) {
      return {
        ok: false,
        addedCount: 0,
        updatedCount: 0,
        skippedReason: 'active-run' as const,
        error: 'Wait for the active run to finish before syncing turns.',
      };
    }

    const { sourceTurnCount, sourceMessageCount, sourceUpdatedAt } = deriveTranscriptSourceCounts(transcript);
    const outcome = useOrionStore.getState().syncImportedThread(thread.id, {
      providerId: 'antigravity',
      sessionId: transcript.sessionId,
      messages: transcript.messages,
      title: transcript.title,
      updatedAt: transcript.updatedAt,
      sourceTurnCount,
      sourceMessageCount,
      sourceUpdatedAt,
      expectedAgentSessionId,
      expectedImportedSessionId,
    });

    if (outcome.skippedReason) {
      const error =
        outcome.skippedReason === 'active-run'
          ? 'Skipped sync because this thread is currently running.'
          : outcome.skippedReason === 'binding-changed'
            ? 'Skipped sync because this thread’s session binding changed.'
            : 'Thread is no longer available.';
      return {
        ok: false,
        addedCount: 0,
        updatedCount: 0,
        skippedReason: outcome.skippedReason,
        error,
      };
    }

    return { ok: true, addedCount: outcome.addedCount, updatedCount: outcome.updatedCount };
  });
};
