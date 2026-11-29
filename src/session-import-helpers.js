// Pure helpers for searchable/filterable external session import and monotonic
// transcript reconciliation when re-syncing previously imported conversations.

export const ANTIGRAVITY_RESUME_PLACEHOLDER_TEXT =
  'Imported Antigravity conversation. Send a message below to resume it.';

export const IMPORT_DATE_RANGES = [
  { value: 'any', label: 'Any time', days: null },
  { value: 'today', label: 'Today', days: 1 },
  { value: '7d', label: 'Past 7 days', days: 7 },
  { value: '30d', label: 'Past 30 days', days: 30 },
  { value: '90d', label: 'Past 90 days', days: 90 },
];

const defaultCaseInsensitivePaths = () => {
  if (typeof process !== 'undefined' && typeof process.platform === 'string') {
    return process.platform === 'win32' || process.platform === 'darwin';
  }
  if (typeof navigator !== 'undefined' && typeof navigator.platform === 'string') {
    return /mac|win/i.test(navigator.platform);
  }
  return false;
};

export const normalizeImportPath = (value) => {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const slashed = trimmed.replace(/\\/g, '/');
  if (/^\/+$/.test(slashed)) return '/';
  if (/^[A-Za-z]:\/+$/.test(slashed)) return `${slashed.slice(0, 2)}/`;
  return slashed.replace(/\/+$/, '');
};

export const importPathComparisonKey = (
  value,
  { caseInsensitive = defaultCaseInsensitivePaths() } = {}
) => {
  const normalized = normalizeImportPath(value);
  if (!normalized) return '';
  return caseInsensitive ? normalized.toLowerCase() : normalized;
};

export const importFolderName = (value) => {
  const normalized = normalizeImportPath(value);
  if (!normalized) return typeof value === 'string' ? value : '';
  if (normalized === '/' || /^[A-Za-z]:\/$/.test(normalized)) return normalized;
  return normalized.split('/').filter(Boolean).at(-1) ?? normalized;
};

const startOfLocalTodayMs = (nowMs) => {
  const date = new Date(nowMs);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

export const isSessionInDateRange = (session, dateRange, nowMs = Date.now()) => {
  if (!dateRange || dateRange === 'any' || dateRange === 'all') return true;
  const parsed = Date.parse(session?.updatedAt ?? '');
  if (!Number.isFinite(parsed)) return false;
  if (dateRange === 'today') {
    // "Today" matches since local midnight.
    return parsed >= startOfLocalTodayMs(nowMs);
  }
  const entry = IMPORT_DATE_RANGES.find((item) => item.value === dateRange);
  if (!entry || entry.days === null) return true;
  return parsed >= nowMs - entry.days * 24 * 60 * 60 * 1000;
};

/**
 * Filters external sessions by keyword query (title, preview, sessionId, cwd),
 * project folder path, date range, and provider.
 */
export const filterImportableSessions = (
  sessions,
  {
    query = '',
    projectCwd = 'all',
    dateRange = 'any',
    providerId = 'all',
    nowMs = Date.now(),
    caseInsensitive = defaultCaseInsensitivePaths(),
  } = {}
) => {
  const list = Array.isArray(sessions) ? sessions : [];
  const normalizedProject =
    projectCwd && projectCwd !== 'all' ? importPathComparisonKey(projectCwd, { caseInsensitive }) : '';
  const tokens = String(query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  return list.filter((session) => {
    if (!session) return false;
    if (providerId && providerId !== 'all' && session.providerId !== providerId) return false;
    if (!isSessionInDateRange(session, dateRange, nowMs)) return false;
    if (
      normalizedProject &&
      importPathComparisonKey(session.cwd, { caseInsensitive }) !== normalizedProject
    ) {
      return false;
    }
    if (tokens.length > 0) {
      const haystack = [
        session.title ?? '',
        session.preview ?? '',
        session.sessionId ?? '',
        session.cwd ?? '',
      ]
        .join('\n')
        .toLowerCase();
      if (!tokens.every((token) => haystack.includes(token))) return false;
    }
    return true;
  });
};

/**
 * Returns distinct project folders from `sessions` with counts, placing
 * `currentProjectPath` first when present. Preserves filesystem root `/` and
 * uses platform-aware case sensitivity consistently with filtering.
 */
export const distinctImportProjects = (
  sessions,
  currentProjectPath = null,
  { caseInsensitive = defaultCaseInsensitivePaths() } = {}
) => {
  const counts = new Map();
  const displayPaths = new Map();
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const normalized = normalizeImportPath(session?.cwd ?? '');
    if (!normalized) continue;
    const key = importPathComparisonKey(normalized, { caseInsensitive });
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (!displayPaths.has(key)) displayPaths.set(key, normalized);
  }

  const currentKey = currentProjectPath
    ? importPathComparisonKey(currentProjectPath, { caseInsensitive })
    : '';

  const entries = [...counts.entries()].map(([key, count]) => ({
    cwd: displayPaths.get(key),
    name: importFolderName(displayPaths.get(key)),
    count,
    isCurrent: Boolean(currentKey && key === currentKey),
  }));

  entries.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if (b.count !== a.count) return b.count - a.count;
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    return a.cwd.localeCompare(b.cwd);
  });
  return entries;
};

export const providerSessionKey = (providerId, sessionId) =>
  providerId && sessionId ? `${providerId}:${sessionId}` : '';

const parseIsoMs = (value) => {
  if (typeof value !== 'string' || !value.trim()) return Number.NaN;
  return Date.parse(value);
};

const comparableTimestampMs = (iso) => {
  const ms = parseIsoMs(iso);
  return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
};

/**
 * Indexes local Durango threads by `(providerId, sessionId)` with strict owner
 * priority so picker targeting and re-sync never collide across providers or
 * pick a prepended branched thread over the original imported owner:
 * 1. Explicit `importedFrom` matching `(providerId, sessionId)` on an unbranched
 *    thread still bound to the session (earliest `importedAt` wins).
 * 2. Explicit `importedFrom` matching `(providerId, sessionId)` on an unbranched
 *    thread (earliest `importedAt` wins).
 * 3. Explicit `importedFrom` matching `(providerId, sessionId)` (other).
 * 4. Unimported, unbranched thread actively bound via `agentSessionIds[providerId]`.
 * 5. Branched / pending-fork thread inheriting `agentSessionIds[providerId]`.
 */
export const indexLinkedImportThreads = (threads) => {
  const buckets = new Map();

  const addCandidate = (providerId, sessionId, thread, isExplicit) => {
    const key = providerSessionKey(providerId, sessionId);
    if (!key) return;
    const isBranched = Boolean(thread.branchedFromThreadId);
    const isPendingFork =
      Array.isArray(thread.pendingForkProviders) && thread.pendingForkProviders.includes(providerId);
    const hasActiveBinding = thread.agentSessionIds?.[providerId] === sessionId;

    let tier;
    if (isExplicit) {
      if (!isBranched && !isPendingFork && hasActiveBinding) tier = 0;
      else if (!isBranched && !isPendingFork) tier = 1;
      else tier = 2;
    } else if (!isBranched && !isPendingFork) {
      tier = 3;
    } else {
      tier = 4;
    }

    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    const existing = list.find((entry) => entry.thread.id === thread.id);
    if (existing) {
      if (tier < existing.tier) existing.tier = tier;
      if (isExplicit) existing.isExplicit = true;
      return;
    }
    list.push({
      thread,
      tier,
      isExplicit,
      rankMs: comparableTimestampMs(
        isExplicit ? (thread.importedFrom?.importedAt ?? thread.createdAt) : thread.createdAt
      ),
    });
  };

  for (const thread of Array.isArray(threads) ? threads : []) {
    if (!thread || thread.remote) continue;
    const importedProvider = thread.importedFrom?.providerId;
    const importedSession = thread.importedFrom?.sessionId;
    if (importedProvider && importedSession) {
      addCandidate(importedProvider, importedSession, thread, true);
    }
    for (const [providerId, sessionId] of Object.entries(thread.agentSessionIds ?? {})) {
      if (providerId && sessionId) {
        addCandidate(providerId, sessionId, thread, false);
      }
    }
  }

  const resolved = new Map();
  for (const [key, list] of buckets) {
    list.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.rankMs !== b.rankMs) return a.rankMs - b.rankMs;
      return String(a.thread.id ?? '').localeCompare(String(b.thread.id ?? ''));
    });
    const explicitOwners = list.filter((entry) => entry.isExplicit);
    resolved.set(key, {
      thread: list[0].thread,
      explicitOwner: list[0].isExplicit,
      ambiguous: explicitOwners.length > 1,
      candidates: list.map((entry) => entry.thread),
    });
  }
  return resolved;
};

export const findLinkedImportThread = (threads, providerId, sessionId) => {
  const key = providerSessionKey(providerId, sessionId);
  if (!key) return null;
  return indexLinkedImportThreads(threads).get(key)?.thread ?? null;
};

const isResumeOnlyPlaceholderMessage = (message) =>
  Boolean(
    message &&
      message.role === 'agent' &&
      typeof message.content === 'string' &&
      message.content.trim() === ANTIGRAVITY_RESUME_PLACEHOLDER_TEXT &&
      (!Array.isArray(message.activities) || message.activities.length === 0)
  );

/**
 * Detects whether an already-imported external session has newer turns or a
 * newer updated timestamp compared to its local Durango thread, comparing
 * source counts like-for-like so unanswered trailing prompts never cause
 * sticky "Updated" badges.
 */
export const detectImportedSessionUpdate = (summary, thread) => {
  if (!summary || !thread) {
    return { hasUpdates: false, newMessagesEstimate: 0, reason: null };
  }

  const localMessageCount = thread.summary?.messageCount ?? 0;
  const localAgentRunCount = thread.summary?.agentRunCount ?? 0;
  const savedSourceMessageCount = thread.importedFrom?.sourceMessageCount;
  const savedSourceTurnCount = thread.importedFrom?.sourceTurnCount;
  const localSyncedCount = thread.importedFrom?.syncedMessageCount;

  const hasSavedSourceMessageCount =
    typeof savedSourceMessageCount === 'number' && Number.isFinite(savedSourceMessageCount);
  const baselineMessageCount = hasSavedSourceMessageCount
    ? savedSourceMessageCount
    : typeof localSyncedCount === 'number' && Number.isFinite(localSyncedCount)
      ? Math.max(localMessageCount, localSyncedCount)
      : localMessageCount;

  // Placeholder-only imported thread now has real transcript messages on disk.
  if (
    localMessageCount <= 1 &&
    !thread.summary?.hasUserMessage &&
    typeof summary.messageCount === 'number' &&
    summary.messageCount > 0
  ) {
    return {
      hasUpdates: true,
      newMessagesEstimate: summary.messageCount,
      reason: 'transcript-available',
    };
  }

  // Higher explicit message count reported by the external transcript (like-for-like).
  if (typeof summary.messageCount === 'number' && summary.messageCount > baselineMessageCount) {
    return {
      hasUpdates: true,
      newMessagesEstimate: summary.messageCount - baselineMessageCount,
      reason: 'message-count',
    };
  }

  // Higher explicit turn count compared like-for-like against saved `sourceTurnCount`.
  if (typeof summary.turnCount === 'number' && summary.turnCount > 0) {
    if (typeof savedSourceTurnCount === 'number' && Number.isFinite(savedSourceTurnCount)) {
      if (summary.turnCount > savedSourceTurnCount) {
        return {
          hasUpdates: true,
          newMessagesEstimate: summary.turnCount - savedSourceTurnCount,
          reason: 'turn-count',
        };
      }
    } else if (
      typeof summary.messageCount !== 'number' &&
      localAgentRunCount > 0 &&
      summary.turnCount > localAgentRunCount
    ) {
      return {
        hasUpdates: true,
        newMessagesEstimate: summary.turnCount - localAgentRunCount,
        reason: 'turn-count',
      };
    }
  }

  // Newer updatedAt timestamp compared like-for-like against saved `sourceUpdatedAt`
  // or local thread's last sync / last message.
  const remoteUpdatedMs = parseIsoMs(summary.updatedAt);
  const savedSourceUpdatedMs = parseIsoMs(thread.importedFrom?.sourceUpdatedAt);
  if (Number.isFinite(remoteUpdatedMs) && Number.isFinite(savedSourceUpdatedMs)) {
    if (remoteUpdatedMs > savedSourceUpdatedMs + 2_000) {
      return {
        hasUpdates: true,
        newMessagesEstimate:
          typeof summary.messageCount === 'number' && summary.messageCount > baselineMessageCount
            ? summary.messageCount - baselineMessageCount
            : 0,
        reason: 'timestamp',
      };
    }
    return { hasUpdates: false, newMessagesEstimate: 0, reason: null };
  }

  const localCandidates = [
    parseIsoMs(thread.importedFrom?.lastSyncedAt),
    parseIsoMs(thread.importedFrom?.importedAt),
    parseIsoMs(thread.summary?.lastMessage?.completedAt),
    parseIsoMs(thread.summary?.lastMessage?.ts),
    parseIsoMs(thread.summary?.lastAgentRun?.completedAt),
    parseIsoMs(thread.createdAt),
  ].filter((ms) => Number.isFinite(ms));

  const localLatestMs = localCandidates.length > 0 ? Math.max(...localCandidates) : Number.NaN;
  // Require > 2s skew to avoid false positives from filesystem/clock rounding.
  if (
    Number.isFinite(remoteUpdatedMs) &&
    Number.isFinite(localLatestMs) &&
    remoteUpdatedMs > localLatestMs + 2_000
  ) {
    return {
      hasUpdates: true,
      newMessagesEstimate:
        typeof summary.messageCount === 'number' && summary.messageCount > baselineMessageCount
          ? summary.messageCount - baselineMessageCount
          : 0,
      reason: 'timestamp',
    };
  }

  return { hasUpdates: false, newMessagesEstimate: 0, reason: null };
};

// Preserve internal/code-block whitespace verbatim; normalize only CRLF and outer edges.
const normalizeMessageText = (text) =>
  String(text ?? '')
    .replace(/\r\n/g, '\n')
    .trim();

const normalizeActivityText = (value) =>
  typeof value === 'string' ? value.replace(/\r\n/g, '\n') : '';

const activityIdentityKey = (activity) =>
  JSON.stringify([
    activity?.type ?? '',
    activity?.kind ?? '',
    normalizeActivityText(activity?.title),
    normalizeActivityText(activity?.detail),
    normalizeActivityText(activity?.input),
  ]);

const activityPayloadSignature = (activity) =>
  JSON.stringify([
    activity?.type ?? '',
    activity?.kind ?? '',
    normalizeActivityText(activity?.title),
    normalizeActivityText(activity?.detail),
    normalizeActivityText(activity?.input),
    normalizeActivityText(activity?.output),
    activity?.status ?? '',
    typeof activity?.exitCode === 'number' ? activity.exitCode : null,
    typeof activity?.contentOffset === 'number' ? activity.contentOffset : null,
  ]);

const activitiesEqual = (left, right) => {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (activityPayloadSignature(a[i]) !== activityPayloadSignature(b[i])) return false;
  }
  return true;
};

const mergeActivities = (existingActivities, incomingActivities) => {
  const existing = Array.isArray(existingActivities) ? existingActivities : [];
  const incoming = Array.isArray(incomingActivities) ? incomingActivities : [];
  if (incoming.length === 0) return existing;
  return incoming.map((act, index) => {
    const prev = existing[index];
    if (prev && prev.id && activityIdentityKey(prev) === activityIdentityKey(act)) {
      return {
        ...prev,
        ...act,
        id: prev.id,
      };
    }
    return act;
  });
};

const attachmentsSignature = (attachments) => {
  const list = Array.isArray(attachments) ? attachments : [];
  return JSON.stringify(
    list.map((item) => [
      item?.name ?? '',
      item?.path ?? '',
      item?.mimeType ?? '',
      typeof item?.size === 'number' ? item.size : null,
    ])
  );
};

const toolCallsSignature = (toolCalls) => {
  const list = Array.isArray(toolCalls) ? toolCalls : [];
  if (list.length === 0) return '';
  try {
    return JSON.stringify(list);
  } catch {
    return String(list.length);
  }
};

const messagesHaveSameExternalId = (existing, incoming) =>
  Boolean(
    existing &&
      incoming &&
      existing.role === incoming.role &&
      typeof existing.externalId === 'string' &&
      existing.externalId &&
      existing.externalId === incoming.externalId
  );

const messagesTextMatch = (existing, incoming) => {
  if (!existing || !incoming || existing.role !== incoming.role) return false;
  const aText = normalizeMessageText(existing.content);
  const bText = normalizeMessageText(incoming.content);
  if (aText !== bText) return false;
  if (!aText && !bText && existing.role === 'agent') {
    const aActs = Array.isArray(existing.activities) ? existing.activities : [];
    const bActs = Array.isArray(incoming.activities) ? incoming.activities : [];
    if (aActs.length === 0 && bActs.length === 0) return true;
    return (
      aActs.length > 0 &&
      bActs.length >= aActs.length &&
      aActs.every((act, idx) => activityIdentityKey(act) === activityIdentityKey(bActs[idx]))
    );
  }
  return true;
};

/**
 * Merges an aligned incoming message into an existing local message while
 * preserving the local message `id`, local activity IDs, and local-only
 * metadata. Detects content edits (whitespace-sensitive), newly available tool
 * outputs/activities/toolCalls, attachments, and error status updates.
 */
const mergeAlignedMessage = (existing, incoming) => {
  const aText = normalizeMessageText(existing.content);
  const bText = normalizeMessageText(incoming.content);
  const incomingHasActivities = Array.isArray(incoming.activities) && incoming.activities.length > 0;
  const incomingHasError =
    incoming.status === 'error' || Boolean(normalizeMessageText(incoming.error));

  const contentChanged =
    aText !== bText && (Boolean(bText) || incomingHasActivities || incomingHasError);

  const activitiesChanged =
    Array.isArray(incoming.activities) &&
    (incoming.activities.length > 0 || (Array.isArray(existing.activities) && existing.activities.length > 0)) &&
    !activitiesEqual(existing.activities, incoming.activities);

  const toolCallsChanged =
    Array.isArray(incoming.toolCalls) &&
    incoming.toolCalls.length > 0 &&
    toolCallsSignature(existing.toolCalls) !== toolCallsSignature(incoming.toolCalls);

  const attachmentsChanged =
    Array.isArray(incoming.attachments) &&
    incoming.attachments.length > 0 &&
    attachmentsSignature(existing.attachments) !== attachmentsSignature(incoming.attachments);

  const statusChanged =
    typeof incoming.status === 'string' &&
    incoming.status !== existing.status &&
    incoming.status !== 'running';

  const errorChanged =
    normalizeMessageText(incoming.error) !== normalizeMessageText(existing.error) &&
    (Boolean(normalizeMessageText(incoming.error)) || statusChanged);

  const updated =
    contentChanged ||
    activitiesChanged ||
    toolCallsChanged ||
    attachmentsChanged ||
    statusChanged ||
    errorChanged;

  if (!updated) {
    return { message: existing, updated: false };
  }

  const nextActivities = activitiesChanged
    ? mergeActivities(existing.activities, incoming.activities)
    : existing.activities;

  const nextMessage = {
    ...existing,
    ...(contentChanged ? { content: incoming.content } : {}),
    ...(activitiesChanged ? { activities: nextActivities } : {}),
    ...(toolCallsChanged ? { toolCalls: incoming.toolCalls } : {}),
    ...(attachmentsChanged ? { attachments: incoming.attachments } : {}),
    ...(statusChanged ? { status: incoming.status } : {}),
    ...(errorChanged
      ? normalizeMessageText(incoming.error)
        ? { error: incoming.error }
        : { error: undefined }
      : {}),
    ...(incoming.completedAt ? { completedAt: incoming.completedAt } : {}),
    ...(incoming.modelId ? { modelId: incoming.modelId } : {}),
    ...(incoming.externalId && !existing.externalId ? { externalId: incoming.externalId } : {}),
    ...(typeof incoming.sourceTurnIndex === 'number'
      ? { sourceTurnIndex: incoming.sourceTurnIndex }
      : {}),
    id: existing.id,
  };

  return { message: nextMessage, updated: true };
};

/**
 * Monotonically reconciles an existing thread's messages with a freshly read
 * external transcript:
 * - Replaces a lone resume-only placeholder once real transcript turns exist.
 * - Aligns positionally (using provider `externalId`, role sequence, and index)
 *   so repeated short exchanges like `ok / partial` never jump forward and drop
 *   intermediate turns.
 * - Updates rewritten/extended agent replies and newly available tool outputs,
 *   attachments, or error status in place while preserving local IDs and
 *   local-only metadata (never appending duplicate consecutive agent bubbles).
 * - Compares message content without collapsing significant code/text whitespace.
 * - Preserves all existing messages (never truncates local history).
 */
export const reconcileImportedMessages = (existingMessages, incomingMessages) => {
  const existing = Array.isArray(existingMessages) ? existingMessages : [];
  const incoming = Array.isArray(incomingMessages) ? incomingMessages : [];

  if (incoming.length === 0) {
    return { messages: existing, addedCount: 0, updatedCount: 0, changed: false };
  }

  // Incoming is itself just the synthetic resume-only placeholder: never append/overwrite real history.
  if (incoming.length === 1 && isResumeOnlyPlaceholderMessage(incoming[0])) {
    if (existing.length > 0) {
      return { messages: existing, addedCount: 0, updatedCount: 0, changed: false };
    }
    return { messages: incoming, addedCount: 1, updatedCount: 0, changed: true };
  }

  // Existing thread only had the synthetic resume-only placeholder: replace cleanly with real turns.
  if (existing.length === 0 || (existing.length === 1 && isResumeOnlyPlaceholderMessage(existing[0]))) {
    return {
      messages: incoming,
      addedCount: incoming.length,
      updatedCount: 0,
      changed: true,
    };
  }

  let incomingCursor = 0;
  let lastAlignedExistingIndex = -1;
  let lastAlignedIncomingIndex = -1;
  let matchedCount = 0;
  let updatedCount = 0;
  const merged = existing.slice();

  for (let existingIndex = 0; existingIndex < existing.length; existingIndex += 1) {
    if (incomingCursor >= incoming.length) break;
    const current = existing[existingIndex];
    // Local system banners do not exist in provider transcripts; preserve in place.
    if (current.role === 'system') continue;

    // 1. Authoritative provider identity match (`externalId`) at or ahead of cursor.
    if (typeof current.externalId === 'string' && current.externalId) {
      let idMatchIndex = -1;
      for (let j = incomingCursor; j < incoming.length; j += 1) {
        if (messagesHaveSameExternalId(current, incoming[j])) {
          idMatchIndex = j;
          break;
        }
      }
      if (idMatchIndex !== -1) {
        const res = mergeAlignedMessage(current, incoming[idMatchIndex]);
        merged[existingIndex] = res.message;
        if (res.updated) updatedCount += 1;
        matchedCount += 1;
        lastAlignedExistingIndex = existingIndex;
        lastAlignedIncomingIndex = idMatchIndex;
        incomingCursor = idMatchIndex + 1;
        continue;
      }
    }

    // 2. Positional alignment at `incomingCursor` (never jump forward across turns).
    const candidate = incoming[incomingCursor];
    if (current.role === candidate.role) {
      if (messagesTextMatch(current, candidate)) {
        const res = mergeAlignedMessage(current, candidate);
        merged[existingIndex] = res.message;
        if (res.updated) updatedCount += 1;
        matchedCount += 1;
        lastAlignedExistingIndex = existingIndex;
        lastAlignedIncomingIndex = incomingCursor;
        incomingCursor += 1;
        continue;
      }

      if (current.role === 'agent') {
        const followsAlignedTurn =
          (existingIndex === 0 && incomingCursor === 0) ||
          (lastAlignedExistingIndex >= 0 &&
            lastAlignedIncomingIndex === incomingCursor - 1 &&
            existing
              .slice(lastAlignedExistingIndex + 1, existingIndex)
              .every((msg) => msg.role === 'system'));
        const nextPositionalMatches =
          existingIndex + 1 < existing.length &&
          incomingCursor + 1 < incoming.length &&
          (messagesHaveSameExternalId(existing[existingIndex + 1], incoming[incomingCursor + 1]) ||
            messagesTextMatch(existing[existingIndex + 1], incoming[incomingCursor + 1]));

        if (followsAlignedTurn || nextPositionalMatches) {
          const res = mergeAlignedMessage(current, candidate);
          merged[existingIndex] = res.message;
          if (res.updated) updatedCount += 1;
          matchedCount += 1;
          lastAlignedExistingIndex = existingIndex;
          lastAlignedIncomingIndex = incomingCursor;
          incomingCursor += 1;
          continue;
        }
      }
    }
  }

  // If nothing matched at all, avoid duplicating an already-present prefix by
  // checking if incoming is actually shorter or identical in length to existing.
  if (matchedCount === 0) {
    if (incoming.length <= existing.length) {
      return { messages: existing, addedCount: 0, updatedCount: 0, changed: false };
    }
    const tail = incoming.slice(existing.length);
    return {
      messages: [...merged, ...tail],
      addedCount: tail.length,
      updatedCount,
      changed: tail.length > 0 || updatedCount > 0,
    };
  }

  const tail = incoming.slice(lastAlignedIncomingIndex + 1);
  if (tail.length === 0 && updatedCount === 0) {
    return { messages: existing, addedCount: 0, updatedCount: 0, changed: false };
  }

  return {
    messages: tail.length > 0 ? [...merged, ...tail] : merged,
    addedCount: tail.length,
    updatedCount,
    changed: true,
  };
};

const DEFAULT_IMPORT_TITLES = new Set([
  '',
  'new thread',
  'untitled',
  '(untitled)',
  'antigravity conversation',
  'claude code conversation',
  'codex conversation',
]);

/** Only update a thread's title on re-sync if the existing title is empty/generic. */
export const shouldUpdateImportedTitle = (currentTitle, incomingTitle) => {
  const next = typeof incomingTitle === 'string' ? incomingTitle.trim() : '';
  if (!next || DEFAULT_IMPORT_TITLES.has(next.toLowerCase())) return false;
  const current = typeof currentTitle === 'string' ? currentTitle.trim() : '';
  return DEFAULT_IMPORT_TITLES.has(current.toLowerCase());
};
