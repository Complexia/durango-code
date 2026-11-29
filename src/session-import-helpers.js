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

export const normalizeImportPath = (value) =>
  typeof value === 'string' ? value.replace(/\\/g, '/').replace(/\/+$/, '') : '';

export const importFolderName = (value) => {
  const normalized = normalizeImportPath(value);
  return normalized.split('/').filter(Boolean).at(-1) ?? value ?? '';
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
    // "Today" matches since local midnight (or within the last 24h if midnight is < 24h ago).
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
  { query = '', projectCwd = 'all', dateRange = 'any', providerId = 'all', nowMs = Date.now() } = {}
) => {
  const list = Array.isArray(sessions) ? sessions : [];
  const normalizedProject =
    projectCwd && projectCwd !== 'all' ? normalizeImportPath(projectCwd).toLowerCase() : '';
  const tokens = String(query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  return list.filter((session) => {
    if (!session) return false;
    if (providerId && providerId !== 'all' && session.providerId !== providerId) return false;
    if (!isSessionInDateRange(session, dateRange, nowMs)) return false;
    if (normalizedProject && normalizeImportPath(session.cwd).toLowerCase() !== normalizedProject) {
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
 * `currentProjectPath` first when present.
 */
export const distinctImportProjects = (sessions, currentProjectPath = null) => {
  const counts = new Map();
  const displayPaths = new Map();
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const normalized = normalizeImportPath(session?.cwd ?? '');
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (!displayPaths.has(key)) displayPaths.set(key, normalized);
  }

  const currentNorm = normalizeImportPath(currentProjectPath ?? '');
  const currentKey = currentNorm ? currentNorm.toLowerCase() : '';

  const entries = [...counts.entries()].map(([key, count]) => ({
    cwd: displayPaths.get(key),
    name: importFolderName(displayPaths.get(key)),
    count,
    isCurrent: Boolean(currentKey && key === currentKey),
  }));

  entries.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if (b.count !== a.count) return b.count - a.count;
    return a.name.localeCompare(b.name);
  });
  return entries;
};

const isResumeOnlyPlaceholderMessage = (message) =>
  Boolean(
    message &&
      message.role === 'agent' &&
      typeof message.content === 'string' &&
      message.content.trim() === ANTIGRAVITY_RESUME_PLACEHOLDER_TEXT &&
      (!Array.isArray(message.activities) || message.activities.length === 0)
  );

const parseIsoMs = (value) => {
  if (typeof value !== 'string' || !value.trim()) return Number.NaN;
  return Date.parse(value);
};

/**
 * Detects whether an already-imported external session has newer turns or a
 * newer updated timestamp compared to its local Durango thread.
 */
export const detectImportedSessionUpdate = (summary, thread) => {
  if (!summary || !thread) {
    return { hasUpdates: false, newMessagesEstimate: 0, reason: null };
  }

  const localMessageCount = thread.summary?.messageCount ?? 0;
  const localAgentRunCount = thread.summary?.agentRunCount ?? 0;
  const localSyncedCount = thread.importedFrom?.syncedMessageCount;
  const baselineMessageCount =
    typeof localSyncedCount === 'number' && Number.isFinite(localSyncedCount)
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

  // Higher explicit message count reported by the external transcript.
  if (typeof summary.messageCount === 'number' && summary.messageCount > baselineMessageCount) {
    return {
      hasUpdates: true,
      newMessagesEstimate: summary.messageCount - baselineMessageCount,
      reason: 'message-count',
    };
  }

  // Higher explicit turn count (each user+agent exchange or user prompt turn).
  if (
    typeof summary.turnCount === 'number' &&
    summary.turnCount > 0 &&
    localAgentRunCount > 0 &&
    summary.turnCount > localAgentRunCount
  ) {
    return {
      hasUpdates: true,
      newMessagesEstimate: summary.turnCount - localAgentRunCount,
      reason: 'turn-count',
    };
  }

  // Newer updatedAt timestamp compared to local thread's last sync / last message.
  const remoteUpdatedMs = parseIsoMs(summary.updatedAt);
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
  if (Number.isFinite(remoteUpdatedMs) && Number.isFinite(localLatestMs) && remoteUpdatedMs > localLatestMs + 2_000) {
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

const normalizeMessageText = (text) =>
  String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();

const activitySignature = (activity) =>
  `${activity?.type ?? ''}|${activity?.kind ?? ''}|${normalizeMessageText(activity?.title ?? '')}|${normalizeMessageText(activity?.detail ?? '')}`;

const activitiesMatch = (left, right) => {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (activitySignature(a[i]) !== activitySignature(b[i])) return false;
  }
  return true;
};

const messagesSemanticallyMatch = (existing, incoming) => {
  if (!existing || !incoming) return false;
  if (existing.role !== incoming.role) return false;
  const aText = normalizeMessageText(existing.content);
  const bText = normalizeMessageText(incoming.content);
  if (aText !== bText) return false;
  if (existing.role === 'agent') {
    // If both are text-empty (tool-only agent turns), compare activities.
    if (!aText && !bText) {
      return activitiesMatch(existing.activities, incoming.activities);
    }
  }
  return true;
};

const isInPlaceAgentTurnExtension = (existing, incoming) => {
  if (!existing || !incoming) return false;
  if (existing.role !== 'agent' || incoming.role !== 'agent') return false;
  const aText = normalizeMessageText(existing.content);
  const bText = normalizeMessageText(incoming.content);
  const aActs = Array.isArray(existing.activities) ? existing.activities : [];
  const bActs = Array.isArray(incoming.activities) ? incoming.activities : [];

  const textExtended = Boolean(bText) && (!aText || (bText.length > aText.length && bText.startsWith(aText)));
  const actsExtended = bActs.length > aActs.length && aActs.every((act, idx) => activitySignature(act) === activitySignature(bActs[idx]));
  if (!textExtended && !actsExtended) return false;

  // Same starting timestamp if both present, or compatible prefix.
  const aStart = parseIsoMs(existing.startedAt ?? existing.ts);
  const bStart = parseIsoMs(incoming.startedAt ?? incoming.ts);
  if (Number.isFinite(aStart) && Number.isFinite(bStart) && Math.abs(aStart - bStart) > 5 * 60_000) {
    return false;
  }
  return true;
};

/**
 * Monotonically reconciles an existing thread's messages with a freshly read
 * external transcript:
 * - Replaces a lone resume-only placeholder once real transcript turns exist.
 * - Aligns existing messages forward by semantic role/content (survives fresh UUIDs
 *   generated on each read, and handles repeated short user prompts like "ok").
 * - Preserves all existing messages and their IDs (never truncates local history).
 * - Updates the final agent message in-place if the external turn gained extra text/tools.
 * - Appends only the strictly newer tail of incoming messages.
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

  // Walk monotonically forward matching existing messages against incoming messages.
  let incomingCursor = 0;
  let lastMatchedIncomingIndex = -1;
  let matchedCount = 0;
  let updatedCount = 0;
  const merged = existing.slice();

  for (let existingIndex = 0; existingIndex < existing.length; existingIndex += 1) {
    const current = existing[existingIndex];
    let foundIndex = -1;
    for (let j = incomingCursor; j < incoming.length; j += 1) {
      if (messagesSemanticallyMatch(current, incoming[j])) {
        foundIndex = j;
        break;
      }
    }
    if (foundIndex !== -1) {
      matchedCount += 1;
      lastMatchedIncomingIndex = foundIndex;
      incomingCursor = foundIndex + 1;
      continue;
    }

    // Check if the final existing message is an agent turn that was extended externally.
    if (
      existingIndex === existing.length - 1 &&
      incomingCursor < incoming.length &&
      isInPlaceAgentTurnExtension(current, incoming[incomingCursor])
    ) {
      const ext = incoming[incomingCursor];
      merged[existingIndex] = {
        ...ext,
        id: current.id,
      };
      matchedCount += 1;
      updatedCount += 1;
      lastMatchedIncomingIndex = incomingCursor;
      incomingCursor += 1;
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

  const tail = incoming.slice(lastMatchedIncomingIndex + 1);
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
