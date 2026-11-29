import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Folder, Loader2, MoreHorizontal, RefreshCw, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import type { AgentModel } from '../agentCatalog';
import { AntigravityBrandIcon, ClaudeBrandIcon, CodexBrandIcon, OrionBrandIcon } from '../providerIcons';
import {
  detectImportedSessionUpdate,
  distinctImportProjects,
  filterImportableSessions,
  IMPORT_DATE_RANGES,
  importFolderName,
  importPathComparisonKey,
  indexLinkedImportThreads,
  providerSessionKey,
  type ImportDateRangeId,
} from '../session-import-helpers.js';
import {
  ensureThreadTranscript,
  findProjectById,
  type Project,
  type Thread,
  type ThreadRecord,
  useOrionStore,
} from '../store';
import type { ImportableSessionSummary, ImportedSessionTranscript, SessionImportWarning } from '../types';
import { SelectMenu } from './SelectMenu';

type ImportProviderId = ImportableSessionSummary['providerId'];

const PROVIDER_LABELS: Record<ImportProviderId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

// Transcripts are read a few sessions per IPC round trip so no single
// response carries a large slice of history, and the sidebar fills in as it
// goes.
const READ_BATCH_SIZE = 8;

type Phase =
  | { kind: 'idle' }
  | { kind: 'scanning' }
  | {
      kind: 'ready';
      sessions: ImportableSessionSummary[];
      warnings: SessionImportWarning[];
      refreshing: boolean;
    }
  | { kind: 'importing'; done: number; total: number; mode: 'import' | 'resync' }
  | { kind: 'done'; imported: number; resynced: number; projectsAdded: number };

const plural = (count: number, noun: string) => `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;

const formatRelativeUpdated = (iso: string) => {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const diff = Date.now() - ms;
  if (diff < 60_000) return 'just now';
  if (diff < 60 * 60_000) return `${Math.max(1, Math.round(diff / 60_000))}m ago`;
  if (diff < 24 * 60 * 60_000) return `${Math.max(1, Math.round(diff / (60 * 60_000)))}h ago`;
  const days = Math.round(diff / (24 * 60 * 60_000));
  if (days < 30) return `${days}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};

/**
 * Per-thread re-sync serializer + monotonic generation guard so concurrent or
 * out-of-order re-syncs for the same thread never race or commit stale reads.
 */
const inFlightSyncByThreadId = new Map<string, Promise<unknown>>();
const syncGenerationByThreadId = new Map<string, number>();

const runSerializedThreadSync = <T,>(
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

const deriveTranscriptSourceCounts = (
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
 * Only exclude native non-Antigravity sessions that were NOT imported externally
 * (so previously imported sessions and Antigravity sessions remain visible for
 * update detection and one-click re-sync). Provider-qualified to avoid cross-
 * provider ID collisions.
 */
const scanExcludeSessionIds = (threads: Thread[]) => {
  const excluded = new Set<string>();
  for (const thread of threads) {
    if (thread.remote) continue;
    if (thread.importedFrom?.sessionId) continue;
    for (const [providerId, sessionId] of Object.entries(thread.agentSessionIds ?? {})) {
      if (providerId !== 'antigravity' && sessionId) {
        excluded.add(providerSessionKey(providerId, sessionId));
      }
    }
  }
  return [...excluded];
};

// The thread resumes the provider session, so it must run on a model of that
// provider — an unknown id would silently fall back to the global default.
const resolveImportedModelId = (
  models: AgentModel[],
  providerId: ImportProviderId,
  slug: string | null
) => {
  const providerModels = models.filter(
    (model) => model.providerId === providerId && model.id !== 'claude:claude-code-cli'
  );
  if (slug) {
    const candidates = [
      slug,
      slug.replace(/-\d{8}$/, ''),
      ...(providerId === 'antigravity'
        ? [slug.replace(/-(?:none|minimal|low|medium|high|xhigh|max|ultra)$/i, '')]
        : []),
    ];
    for (const candidate of candidates) {
      const match = providerModels.find((model) => model.slug === candidate);
      if (match) return match.id;
    }
  }
  return (providerModels.find((model) => model.favorite) ?? providerModels[0])?.id ?? `${providerId}:${slug ?? 'default'}`;
};

const toThread = (
  transcript: ImportedSessionTranscript,
  projectId: string,
  models: AgentModel[],
  sourceSummary?: Pick<ImportableSessionSummary, 'turnCount' | 'messageCount' | 'updatedAt'> | null
): ThreadRecord => {
  const syncedAt = transcript.updatedAt ?? sourceSummary?.updatedAt ?? new Date().toISOString();
  const { sourceTurnCount, sourceMessageCount, sourceUpdatedAt } = deriveTranscriptSourceCounts(
    transcript,
    sourceSummary
  );
  return {
    id: crypto.randomUUID(),
    projectId,
    title: transcript.title || `${PROVIDER_LABELS[transcript.providerId]} conversation`,
    status: 'done',
    modelId: resolveImportedModelId(models, transcript.providerId, transcript.model),
    accessMode: 'full-access',
    createdAt: transcript.createdAt ?? transcript.messages[0]?.ts ?? new Date().toISOString(),
    agentSessionIds: { [transcript.providerId]: transcript.sessionId },
    importedFrom: {
      providerId: transcript.providerId,
      sessionId: transcript.sessionId,
      importedAt: new Date().toISOString(),
      lastSyncedAt: syncedAt,
      syncedMessageCount: transcript.messages.length,
      sourceTurnCount,
      sourceMessageCount,
      ...(sourceUpdatedAt ? { sourceUpdatedAt } : {}),
    },
    importedUnseen: true,
    messages: transcript.messages,
  };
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

const ProviderBadgeIcon = ({ providerId }: { providerId: ImportProviderId }) => {
  if (providerId === 'claude') return <ClaudeBrandIcon size={12} />;
  if (providerId === 'codex') return <CodexBrandIcon size={12} />;
  return <AntigravityBrandIcon size={12} />;
};

type EnrichedSession = {
  session: ImportableSessionSummary;
  linkedThread: Thread | null;
  hasUpdates: boolean;
  newMessagesEstimate: number;
};

export const SessionImportCard: React.FC<{ agentModels: AgentModel[] }> = ({ agentModels }) => {
  const threads = useOrionStore((state) => state.threads);
  const projects = useOrionStore((state) => state.projects);
  const noProject = useOrionStore((state) => state.noProject);
  const selectedProjectId = useOrionStore((state) => state.selectedProjectId);

  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [searchQuery, setSearchQuery] = useState('');
  const [projectCwd, setProjectCwd] = useState('all');
  const [dateRange, setDateRange] = useState<ImportDateRangeId>('30d');
  const [providerFilter, setProviderFilter] = useState<'all' | ImportProviderId>('all');
  const [showUpToDate, setShowUpToDate] = useState(false);
  const [busySessionKeys, setBusySessionKeys] = useState<Record<string, boolean>>({});
  const scanSeqRef = useRef(0);

  useEffect(
    () => () => {
      scanSeqRef.current += 1;
    },
    []
  );

  const closePanel = () => {
    scanSeqRef.current += 1;
    setPhase({ kind: 'idle' });
  };

  const currentProject = useMemo(
    () => findProjectById({ projects, noProject }, selectedProjectId),
    [projects, noProject, selectedProjectId]
  );

  const linkedByProviderSession = useMemo(() => indexLinkedImportThreads(threads), [threads]);

  const scan = async ({ keepOpen = false }: { keepOpen?: boolean } = {}) => {
    if (!window.orion?.scanImportableSessions) return;
    const seq = ++scanSeqRef.current;
    if (keepOpen) {
      setPhase((current) =>
        current.kind === 'ready' ? { ...current, refreshing: true } : { kind: 'scanning' }
      );
    } else {
      setPhase({ kind: 'scanning' });
    }
    const excludeSessionIds = scanExcludeSessionIds(useOrionStore.getState().threads);
    const result = await window.orion
      .scanImportableSessions({ excludeSessionIds })
      .catch((error: unknown) => ({ ok: false as const, error: String(error) }));
    if (seq !== scanSeqRef.current) return;
    if (!result.ok) {
      toast.error('Could not look for conversations', { description: result.error });
      setPhase((current) =>
        keepOpen && current.kind === 'ready' ? { ...current, refreshing: false } : { kind: 'idle' }
      );
      return;
    }
    const warnings = Array.isArray(result.warnings) ? result.warnings : [];
    const currentLinked = indexLinkedImportThreads(useOrionStore.getState().threads);
    const actionableCount = result.sessions.filter((session) => {
      const linked = currentLinked.get(providerSessionKey(session.providerId, session.sessionId))?.thread;
      if (!linked) return true;
      return detectImportedSessionUpdate(session, linked).hasUpdates;
    }).length;

    if (!keepOpen && result.sessions.length === 0) {
      if (warnings.length > 0) {
        toast.warning('Could not check all providers', {
          description: warnings.map((warning) => warning.message).join(' '),
        });
      } else {
        toast('Everything is already imported', {
          description: 'No new Claude Code, Codex, or Antigravity conversations were found.',
        });
      }
      setPhase({ kind: 'idle' });
      return;
    }

    if (!keepOpen) {
      const hasRecent = filterImportableSessions(result.sessions, { dateRange: '30d' }).length > 0;
      setDateRange(hasRecent ? '30d' : 'any');
      setProjectCwd('all');
      setProviderFilter('all');
      setSearchQuery('');
      setShowUpToDate(actionableCount === 0 && result.sessions.length > 0);
    }

    setPhase({
      kind: 'ready',
      sessions: result.sessions,
      warnings,
      refreshing: false,
    });
  };

  const applyImportedBatch = async (
    batch: ImportableSessionSummary[],
    mode: 'import' | 'resync'
  ): Promise<{ imported: number; resynced: number; projectsAdded: number; failed: number }> => {
    if (!window.orion?.readImportableSessions || batch.length === 0) {
      return { imported: 0, resynced: 0, projectsAdded: 0, failed: 0 };
    }
    const result = await window.orion
      .readImportableSessions({
        sessions: batch.map(({ providerId, filePath, sessionId, cwd, title, createdAt, updatedAt }) => ({
          providerId,
          filePath,
          sessionId,
          ...(providerId === 'antigravity' ? { cwd, title, createdAt, updatedAt } : {}),
        })),
      })
      .catch((error: unknown) => ({ ok: false as const, error: String(error) }));

    if (!result.ok) {
      return { imported: 0, resynced: 0, projectsAdded: 0, failed: batch.length };
    }

    const state = useOrionStore.getState();
    const linked = indexLinkedImportThreads(state.threads);
    const projectsByPath = new Map(
      state.projects.map((project) => [importPathComparisonKey(project.path), project])
    );
    const newProjects: Project[] = [];
    const newThreads: ThreadRecord[] = [];
    let resynced = 0;
    let failed = 0;

    for (let index = 0; index < result.sessions.length; index += 1) {
      const transcript = result.sessions[index];
      const source = batch[index];
      if (!transcript) {
        failed += 1;
        continue;
      }
      const sessionKey = providerSessionKey(transcript.providerId, transcript.sessionId);
      const existingThread = linked.get(sessionKey)?.thread ?? null;
      if (existingThread) {
        if (mode === 'resync' || detectImportedSessionUpdate(source, existingThread).hasUpdates) {
          const expectedAgentSessionId = existingThread.agentSessionIds?.[transcript.providerId] ?? null;
          const expectedImportedSessionId =
            existingThread.importedFrom?.providerId === transcript.providerId
              ? existingThread.importedFrom.sessionId
              : null;
          const syncedOk = await runSerializedThreadSync(existingThread.id, async (isCurrent) => {
            try {
              await ensureThreadTranscript(existingThread.id);
            } catch {
              return false;
            }
            if (!isCurrent()) return false;
            const { sourceTurnCount, sourceMessageCount, sourceUpdatedAt } = deriveTranscriptSourceCounts(
              transcript,
              source
            );
            const outcome = useOrionStore.getState().syncImportedThread(existingThread.id, {
              providerId: transcript.providerId,
              sessionId: transcript.sessionId,
              messages: transcript.messages,
              title: transcript.title,
              updatedAt: transcript.updatedAt ?? source?.updatedAt,
              sourceTurnCount,
              sourceMessageCount,
              sourceUpdatedAt,
              expectedAgentSessionId,
              expectedImportedSessionId,
            });
            return !outcome.skippedReason;
          });
          if (syncedOk) {
            resynced += 1;
          } else {
            failed += 1;
          }
        }
        continue;
      }
      if (!transcript.cwd) {
        failed += 1;
        continue;
      }
      const key = importPathComparisonKey(transcript.cwd);
      let project = projectsByPath.get(key);
      if (!project) {
        project = { id: crypto.randomUUID(), name: importFolderName(transcript.cwd), path: transcript.cwd };
        projectsByPath.set(key, project);
        newProjects.push(project);
      }
      const record = toThread(transcript, project.id, agentModels, source);
      const syntheticThread: Thread = {
        ...record,
        summary: {
          messageCount: record.messages.length,
          lastMessage: null,
          lastAgentRun: null,
          agentRunCount: 0,
          hasUserMessage: false,
          workingSince: null,
          workedMs: 0,
          runningRunStarts: [],
        },
      };
      linked.set(sessionKey, {
        thread: syntheticThread,
        explicitOwner: true,
        ambiguous: false,
        candidates: [syntheticThread],
      });
      newThreads.push(record);
    }

    if (newProjects.length > 0 || newThreads.length > 0) {
      useOrionStore.getState().importThreads({ projects: newProjects, threads: newThreads });
    }
    return {
      imported: newThreads.length,
      resynced,
      projectsAdded: newProjects.length,
      failed,
    };
  };

  const runBatch = async (sessions: ImportableSessionSummary[], mode: 'import' | 'resync') => {
    if (sessions.length === 0) return;
    const priorReady = phase.kind === 'ready' ? { ...phase, refreshing: false } : null;
    setPhase({ kind: 'importing', done: 0, total: sessions.length, mode });
    let imported = 0;
    let resynced = 0;
    let projectsAdded = 0;
    let failed = 0;
    let fatalError: unknown = null;
    try {
      for (let offset = 0; offset < sessions.length; offset += READ_BATCH_SIZE) {
        const batch = sessions.slice(offset, offset + READ_BATCH_SIZE);
        const outcome = await applyImportedBatch(batch, mode);
        imported += outcome.imported;
        resynced += outcome.resynced;
        projectsAdded += outcome.projectsAdded;
        failed += outcome.failed;
        setPhase({
          kind: 'importing',
          done: Math.min(offset + batch.length, sessions.length),
          total: sessions.length,
          mode,
        });
      }
    } catch (error) {
      fatalError = error;
    } finally {
      if (fatalError) {
        toast.error(`Could not finish ${mode === 'resync' ? 're-syncing' : 'importing'} conversations`, {
          description: fatalError instanceof Error ? fatalError.message : String(fatalError),
        });
      } else if (failed > 0) {
        toast.error(`${plural(failed, 'conversation')} could not be ${mode === 'resync' ? 're-synced' : 'imported'}`);
      }
      if (mode === 'resync' && resynced > 0) {
        toast.success(`Re-synced ${plural(resynced, 'conversation')}`);
      }
      if (fatalError && imported === 0 && resynced === 0) {
        setPhase(priorReady ?? { kind: 'idle' });
      } else {
        setPhase({ kind: 'done', imported, resynced, projectsAdded });
      }
    }
  };

  const handleSingleAction = async (entry: EnrichedSession) => {
    const { session, linkedThread } = entry;
    const rowKey = providerSessionKey(session.providerId, session.sessionId);
    setBusySessionKeys((prev) => ({ ...prev, [rowKey]: true }));
    try {
      if (linkedThread) {
        const readFn = window.orion?.readImportableSessions;
        if (!readFn) return;
        const expectedAgentSessionId = linkedThread.agentSessionIds?.[session.providerId] ?? null;
        const expectedImportedSessionId =
          linkedThread.importedFrom?.providerId === session.providerId
            ? linkedThread.importedFrom.sessionId
            : null;
        await runSerializedThreadSync(linkedThread.id, async (isCurrent) => {
          const result = await readFn({
            sessions: [
              {
                providerId: session.providerId,
                filePath: session.filePath,
                sessionId: session.sessionId,
                ...(session.providerId === 'antigravity'
                  ? {
                      cwd: session.cwd,
                      title: session.title,
                      createdAt: session.createdAt,
                      updatedAt: session.updatedAt,
                    }
                  : {}),
              },
            ],
          }).catch((error: unknown) => ({ ok: false as const, error: String(error) }));
          if (!isCurrent()) return;
          if (!result.ok || !result.sessions[0]) {
            toast.error('Could not re-sync conversation', {
              description: result.ok ? 'Transcript was not available on disk.' : result.error,
            });
            return;
          }
          const transcript = result.sessions[0];
          try {
            await ensureThreadTranscript(linkedThread.id);
          } catch (error) {
            toast.error('Could not load local thread transcript', {
              description: error instanceof Error ? error.message : String(error),
            });
            return;
          }
          if (!isCurrent()) return;
          const { sourceTurnCount, sourceMessageCount, sourceUpdatedAt } = deriveTranscriptSourceCounts(
            transcript,
            session
          );
          const syncResult = useOrionStore.getState().syncImportedThread(linkedThread.id, {
            providerId: transcript.providerId,
            sessionId: transcript.sessionId,
            messages: transcript.messages,
            title: transcript.title,
            updatedAt: transcript.updatedAt ?? session.updatedAt,
            sourceTurnCount,
            sourceMessageCount,
            sourceUpdatedAt,
            expectedAgentSessionId,
            expectedImportedSessionId,
          });
          if (syncResult.skippedReason) {
            toast.warning('Could not re-sync conversation', {
              description:
                syncResult.skippedReason === 'active-run'
                  ? `"${linkedThread.title}" is currently running. Try again after the turn finishes.`
                  : syncResult.skippedReason === 'binding-changed'
                    ? `"${linkedThread.title}" is no longer bound to this external session.`
                    : `"${linkedThread.title}" is no longer available.`,
            });
            return;
          }
          if (syncResult.addedCount > 0 || syncResult.updatedCount > 0) {
            toast.success('Synced latest turns', {
              description:
                syncResult.addedCount > 0
                  ? `Added ${plural(syncResult.addedCount, 'new message')} to "${linkedThread.title}".`
                  : `Updated the latest turn in "${linkedThread.title}".`,
            });
          } else {
            toast('Already up to date', {
              description: `"${linkedThread.title}" already has all turns from this conversation.`,
            });
          }
        });
      } else {
        const outcome = await applyImportedBatch([session], 'import');
        if (outcome.imported > 0) {
          toast.success('Imported conversation', {
            description: session.title || `${PROVIDER_LABELS[session.providerId]} conversation`,
          });
        } else if (outcome.failed > 0) {
          toast.error('Could not import conversation');
        }
      }
    } finally {
      setBusySessionKeys((prev) => {
        const next = { ...prev };
        delete next[rowKey];
        return next;
      });
    }
  };

  const viewModel = useMemo(() => {
    if (phase.kind !== 'ready') return null;

    const projectOptions = distinctImportProjects(phase.sessions, currentProject?.path ?? null);
    const providerSet = new Set<ImportProviderId>(phase.sessions.map((session) => session.providerId));
    const availableProviders = (['claude', 'codex', 'antigravity'] as ImportProviderId[]).filter((id) =>
      providerSet.has(id)
    );

    const filtered = filterImportableSessions(phase.sessions, {
      query: searchQuery,
      projectCwd,
      dateRange,
      providerId: providerFilter,
    });

    const enriched: EnrichedSession[] = filtered.map((session) => {
      const linkedThread =
        linkedByProviderSession.get(providerSessionKey(session.providerId, session.sessionId))?.thread ?? null;
      const updateCheck = linkedThread
        ? detectImportedSessionUpdate(session, linkedThread)
        : { hasUpdates: false, newMessagesEstimate: 0, reason: null };
      return {
        session,
        linkedThread,
        hasUpdates: updateCheck.hasUpdates,
        newMessagesEstimate: updateCheck.newMessagesEstimate,
      };
    });

    const newEntries = enriched.filter((item) => !item.linkedThread);
    const updatedEntries = enriched.filter((item) => item.linkedThread && item.hasUpdates);
    const upToDateEntries = enriched.filter((item) => item.linkedThread && !item.hasUpdates);
    const visibleEntries =
      showUpToDate || searchQuery.trim().length > 0
        ? [...updatedEntries, ...newEntries, ...upToDateEntries]
        : [...updatedEntries, ...newEntries];

    const projectPaths = new Set(projects.map((project) => importPathComparisonKey(project.path)));
    const newFolders = new Set(
      newEntries
        .map((item) => importPathComparisonKey(item.session.cwd))
        .filter((cwd) => cwd && !projectPaths.has(cwd))
    );

    return {
      projectOptions,
      availableProviders,
      newEntries,
      updatedEntries,
      upToDateEntries,
      visibleEntries,
      newFolders,
    };
  }, [
    phase,
    currentProject?.path,
    searchQuery,
    projectCwd,
    dateRange,
    providerFilter,
    linkedByProviderSession,
    showUpToDate,
    projects,
  ]);

  if (!window.orion?.scanImportableSessions) return null;

  const busy = phase.kind === 'scanning' || phase.kind === 'importing';
  const subtitle =
    phase.kind === 'scanning'
      ? 'Looking for conversations…'
      : phase.kind === 'importing'
        ? `${phase.mode === 'resync' ? 'Re-syncing' : 'Importing'} ${phase.done.toLocaleString()} of ${plural(
            phase.total,
            'conversation'
          )}…`
        : phase.kind === 'done'
          ? [
              phase.imported > 0 ? `Imported ${plural(phase.imported, 'conversation')}` : null,
              phase.resynced > 0 ? `Re-synced ${plural(phase.resynced, 'conversation')}` : null,
              phase.projectsAdded > 0 ? `added ${plural(phase.projectsAdded, 'project')}` : null,
            ]
              .filter(Boolean)
              .join(' · ') || 'Up to date'
          : 'Sync your chats and continue them in Durango Code';

  const projectMenuOptions = useMemo(() => {
    const items: Array<{ value: string; label: string; hint?: string }> = [
      { value: 'all', label: 'All projects' },
    ];
    for (const option of viewModel?.projectOptions ?? []) {
      items.push({
        value: option.cwd,
        label: option.isCurrent ? `${option.name} (current)` : option.name,
        hint: `${plural(option.count, 'session')} · ${option.cwd}`,
      });
    }
    return items;
  }, [viewModel?.projectOptions]);

  const dateRangeOptions = useMemo(
    () => IMPORT_DATE_RANGES.map((item) => ({ value: item.value, label: item.label })),
    []
  );

  const providerMenuOptions = useMemo(
    () => [
      { value: 'all', label: 'All providers' },
      ...(viewModel?.availableProviders ?? []).map((id) => ({
        value: id,
        label: PROVIDER_LABELS[id],
      })),
    ],
    [viewModel?.availableProviders]
  );

  return (
    <div className={`session-import ${phase.kind === 'ready' ? 'expanded' : ''}`}>
      <button
        type="button"
        className="session-import-trigger"
        onClick={() => {
          if (phase.kind === 'ready') closePanel();
          else if (!busy) void scan();
        }}
        disabled={busy}
        aria-expanded={phase.kind === 'ready'}
      >
        <span className="session-import-logos" aria-hidden>
          <span className="session-import-logo claude">
            <ClaudeBrandIcon size={13} />
          </span>
          <span className="session-import-logo codex">
            <CodexBrandIcon size={13} />
          </span>
          <span className="session-import-logo antigravity">
            <AntigravityBrandIcon size={13} />
          </span>
          <MoreHorizontal size={14} className="session-import-dots" />
          <span className="session-import-logo orion">
            <OrionBrandIcon size={18} />
          </span>
        </span>
        <span className="session-import-copy">
          <span className="session-import-title">Import Claude Code, Codex &amp; Antigravity conversations</span>
          <span className="session-import-subtitle">
            {busy && <Loader2 size={12} className="animate-spin" />}
            {phase.kind === 'done' && <Check size={12} />}
            {subtitle}
          </span>
        </span>
      </button>

      {phase.kind === 'ready' && viewModel && (
        <div className="session-import-panel">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[180px] flex-1">
              <Search
                size={13}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
              />
              <input
                type="text"
                aria-label="Search external sessions"
                placeholder="Search title, snippet, session ID, or folder…"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                className="h-7 w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] pl-7 pr-6 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--border-strong)]"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => void scan({ keepOpen: true })}
              disabled={phase.refreshing}
              title="Refresh sessions"
              aria-label="Refresh sessions"
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[12px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RefreshCw size={12} className={phase.refreshing ? 'animate-spin' : ''} />
              <span>{phase.refreshing ? 'Refreshing…' : 'Refresh'}</span>
            </button>
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-2">
            <SelectMenu
              label="Filter by project folder"
              value={projectCwd}
              options={projectMenuOptions}
              onChange={setProjectCwd}
              compact
              align="left"
            />
            <SelectMenu
              label="Filter by date range"
              value={dateRange}
              options={dateRangeOptions}
              onChange={(value) => setDateRange(value as ImportDateRangeId)}
              compact
              align="left"
            />
            {viewModel.availableProviders.length > 1 && (
              <SelectMenu
                label="Filter by provider"
                value={providerFilter}
                options={providerMenuOptions}
                onChange={(value) => setProviderFilter(value as 'all' | ImportProviderId)}
                compact
                align="left"
              />
            )}
          </div>

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-secondary)]">
            <span>
              {viewModel.newEntries.length === 0 && viewModel.updatedEntries.length === 0
                ? 'No new or updated conversations match these filters.'
                : [
                    viewModel.newEntries.length > 0 ? `${plural(viewModel.newEntries.length, 'new conversation')}` : null,
                    viewModel.updatedEntries.length > 0
                      ? `${plural(viewModel.updatedEntries.length, 'updated conversation')}`
                      : null,
                    viewModel.newFolders.size > 0
                      ? `${plural(viewModel.newFolders.size, 'new project folder')}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
            </span>
            {viewModel.upToDateEntries.length > 0 && !searchQuery.trim() && (
              <button
                type="button"
                onClick={() => setShowUpToDate((prev) => !prev)}
                className="text-[11px] text-[var(--text-muted)] underline decoration-dotted underline-offset-2 hover:text-[var(--text-primary)]"
              >
                {showUpToDate
                  ? 'Hide already imported'
                  : `Show ${plural(viewModel.upToDateEntries.length, 'already imported')}`}
              </button>
            )}
          </div>

          {phase.warnings.length > 0 && (
            <p className="session-import-summary text-[var(--warning)]" role="status">
              {phase.warnings.map((warning) => warning.message).join(' ')}
            </p>
          )}

          {viewModel.visibleEntries.length > 0 && (
            <ul className="mt-2 max-h-64 space-y-1.5 overflow-y-auto pr-0.5">
              {viewModel.visibleEntries.slice(0, 50).map((entry) => {
                const { session, linkedThread, hasUpdates } = entry;
                const rowKey = providerSessionKey(session.providerId, session.sessionId);
                const rowBusy = Boolean(busySessionKeys[rowKey]);
                const displayTitle =
                  session.title ||
                  linkedThread?.title ||
                  session.preview ||
                  `${PROVIDER_LABELS[session.providerId]} conversation`;
                return (
                  <li
                    key={`${session.providerId}:${session.sessionId}`}
                    className="flex items-start justify-between gap-2.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[12px]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="shrink-0 opacity-80" title={PROVIDER_LABELS[session.providerId]}>
                          <ProviderBadgeIcon providerId={session.providerId} />
                        </span>
                        <span className="min-w-0 truncate font-medium text-[var(--text-primary)]" title={displayTitle}>
                          {displayTitle}
                        </span>
                        {linkedThread && hasUpdates && (
                          <span className="shrink-0 rounded-full border border-amber-400/35 bg-amber-400/15 px-1.5 py-px text-[10px] font-medium text-amber-200">
                            Updated · Re-sync
                          </span>
                        )}
                        {linkedThread && !hasUpdates && (
                          <span className="shrink-0 rounded-full bg-[var(--bg-hover)] px-1.5 py-px text-[10px] text-[var(--text-muted)]">
                            Imported
                          </span>
                        )}
                      </div>
                      {session.preview && session.preview !== displayTitle && (
                        <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]" title={session.preview}>
                          {session.preview}
                        </div>
                      )}
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
                        <span className="inline-flex min-w-0 items-center gap-1 truncate" title={session.cwd}>
                          <Folder size={10} className="shrink-0" />
                          <span className="truncate">{importFolderName(session.cwd)}</span>
                        </span>
                        <span>·</span>
                        <span>{formatRelativeUpdated(session.updatedAt)}</span>
                      </div>
                    </div>

                    <div className="shrink-0 pt-0.5">
                      {linkedThread ? (
                        <button
                          type="button"
                          disabled={rowBusy || phase.refreshing}
                          onClick={() => void handleSingleAction(entry)}
                          className={
                            hasUpdates
                              ? 'inline-flex h-6 items-center gap-1 rounded-md border border-amber-400/40 bg-amber-400/15 px-2 text-[11px] font-medium text-amber-100 transition-colors hover:bg-amber-400/25 disabled:opacity-50'
                              : 'inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-default)] bg-transparent px-2 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50'
                          }
                        >
                          <RefreshCw size={10} className={rowBusy ? 'animate-spin' : ''} />
                          <span>{rowBusy ? 'Syncing…' : 'Re-sync'}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={rowBusy || phase.refreshing}
                          onClick={() => void handleSingleAction(entry)}
                          className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-hover)] px-2 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-strong)] disabled:opacity-50"
                        >
                          <span>{rowBusy ? 'Importing…' : 'Import'}</span>
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
              {viewModel.visibleEntries.length > 50 && (
                <li className="px-1 text-[11px] text-[var(--text-muted)]">
                  Showing first 50 of {viewModel.visibleEntries.length.toLocaleString()} matching conversations. Refine
                  your search or filters to narrow results.
                </li>
              )}
            </ul>
          )}

          <div className="session-import-actions">
            <button type="button" className="btn secondary small" onClick={closePanel}>
              Close
            </button>
            {viewModel.updatedEntries.length > 0 && (
              <button
                type="button"
                className="btn secondary small"
                disabled={phase.refreshing}
                onClick={() =>
                  void runBatch(
                    viewModel.updatedEntries.map((item) => item.session),
                    'resync'
                  )
                }
              >
                Re-sync {viewModel.updatedEntries.length.toLocaleString()} updated
              </button>
            )}
            <button
              type="button"
              className="btn small"
              disabled={viewModel.newEntries.length === 0 || phase.refreshing}
              onClick={() =>
                void runBatch(
                  viewModel.newEntries.map((item) => item.session),
                  'import'
                )
              }
            >
              Import {viewModel.newEntries.length > 0 ? viewModel.newEntries.length.toLocaleString() : ''}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
