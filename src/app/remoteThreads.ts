import type { Message, Thread, ThreadRecord, ThreadTranscript } from '../store';
import { isDefaultTitle } from './titles';

// Threads that run on another machine (remote control). The thread lives in
// this machine's sidebar like any other; its turns are started on the paired
// machine (Thread.remote) and its transcript mirrors that machine's copy
// (useRemoteThreadSync). The pure parts live here so they can be tested.

type ProviderId = 'claude' | 'codex' | 'grok' | 'muse' | 'antigravity' | 'opencode' | string;

/** The thread's reasoning effort for its model's provider, as remote runTurn takes it. */
export const remoteReasoningEffort = (thread: Thread, providerId: ProviderId | null | undefined) => {
  switch (providerId) {
    case 'claude':
      return thread.claudeReasoningEffort;
    case 'codex':
      return thread.codexReasoningEffort;
    case 'grok':
      return thread.grokReasoningEffort;
    case 'muse':
      return thread.museReasoningEffort;
    case 'antigravity':
      return thread.antigravityReasoningEffort;
    case 'opencode':
      return thread.openCodeReasoningEffort;
    default:
      return undefined;
  }
};

/** The agent settings a remote turn carries: what the prompt box shows for the thread. */
export const remoteTurnSettings = (thread: Thread, providerId: ProviderId | null | undefined) => {
  const reasoningEffort = remoteReasoningEffort(thread, providerId);
  return {
    modelId: thread.modelId,
    accessMode: thread.accessMode,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(providerId === 'codex' && thread.codexServiceTier ? { codexServiceTier: thread.codexServiceTier } : {}),
    ...(providerId === 'grok' && thread.grokServiceTier ? { grokServiceTier: thread.grokServiceTier } : {}),
    ...(providerId === 'claude' && thread.claudeContextWindow
      ? { claudeContextWindow: thread.claudeContextWindow }
      : {}),
  };
};

const sameMessage = (left: Message | undefined, right: Message | undefined) =>
  left === right ||
  (!!left &&
    !!right &&
    left.id === right.id &&
    left.status === right.status &&
    left.statusText === right.statusText &&
    left.content.length === right.content.length &&
    (left.activities?.length ?? 0) === (right.activities?.length ?? 0) &&
    (left.activities?.at(-1)?.status ?? null) === (right.activities?.at(-1)?.status ?? null));

/**
 * Whether the other machine's transcript differs from the mirror. Cheap: a
 * transcript only grows at its end, so the count and the last two messages
 * tell (a refresh replaces it whole when they differ).
 */
export const remoteTranscriptChanged = (mirror: ThreadTranscript | undefined, host: Pick<ThreadRecord, 'messages' | 'btwExchanges'>) => {
  const mirrored = mirror?.messages ?? [];
  const incoming = Array.isArray(host.messages) ? host.messages : [];
  if (mirrored.length !== incoming.length) return true;
  if (!sameMessage(mirrored.at(-1), incoming.at(-1)) || !sameMessage(mirrored.at(-2), incoming.at(-2))) return true;
  // Concurrent side questions finish independently, even on an idle thread.
  const asides = mirror?.btwExchanges ?? [];
  const incomingAsides = host.btwExchanges ?? [];
  return asides.length !== incomingAsides.length || asides.some((aside, index) => {
    const next = incomingAsides[index];
    return aside.id !== next.id || aside.status !== next.status || aside.answer !== next.answer ||
      aside.askedAt !== next.askedAt || aside.fork?.sessionId !== next.fork?.sessionId;
  });
};

// What a mirror's shell says about where its thread is there (from a listing,
// or a copy read): a change in it means that machine's copy moved on.
const readAheadSignature = (thread: Thread) =>
  [
    thread.status,
    thread.summary.messageCount,
    thread.summary.lastMessage?.id ?? '',
    thread.summary.lastMessage?.ts ?? '',
    thread.summary.lastMessage?.completedAt ?? '',
    thread.remote?.needsInputSince ? 'input' : '',
    thread.userActions?.length ?? 0,
  ].join('|');

/** Whether a mirror's thread waits on the user there (a question, approval or action). */
export const remoteThreadWaitsOnUser = (thread: Thread) =>
  Boolean(thread.remote?.needsInputSince) || (thread.userActions?.length ?? 0) > 0;

/**
 * The mirrors whose copy to read ahead, before the user opens them: those not
 * open whose shell moved on since `seen` (updated here) and that finished
 * there or wait on the user. A subagent there only while its parent is open.
 * Until `seeded`, this only records where each one is. At most `limit`, the
 * ones waiting on the user first, then the latest.
 */
export const remoteThreadsToReadAhead = (
  threads: Thread[],
  seen: Map<string, string>,
  seeded: boolean,
  openIds: ReadonlySet<string>,
  limit: number
): Thread[] => {
  const candidates: Thread[] = [];
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  for (const thread of threads) {
    if (!thread.remote?.threadId) continue;
    const signature = readAheadSignature(thread);
    const before = seen.get(thread.id);
    seen.set(thread.id, signature);
    if (!seeded || before === signature || openIds.has(thread.id)) continue;
    if (thread.status === 'running' && !remoteThreadWaitsOnUser(thread)) continue;
    if (thread.summary.messageCount === 0) continue;
    const parent = thread.parentThreadId ? byId.get(thread.parentThreadId) : undefined;
    if (parent?.remote && !openIds.has(parent.id)) continue;
    candidates.push(thread);
  }
  const latest = (thread: Thread) =>
    Date.parse(thread.summary.lastMessage?.completedAt ?? thread.summary.lastMessage?.ts ?? '') || 0;
  candidates.sort(
    (a, b) => Number(remoteThreadWaitsOnUser(b)) - Number(remoteThreadWaitsOnUser(a)) || latest(b) - latest(a)
  );
  return candidates.slice(0, limit);
};

/**
 * How long after this machine started a turn there a refresh that doesn't
 * show it yet is ignored: the other machine saves its threads shortly after a
 * turn starts, so a read in between still has the old transcript and status.
 */
export const REMOTE_START_GRACE_MS = 15_000;

/**
 * What a refresh changes in the mirror, given the other machine's copy, or
 * null to wait (a turn was just started here and the copy predates it).
 */
export const remoteMirrorUpdate = (
  local: Pick<Thread, 'status' | 'title'> & { remote?: Pick<NonNullable<Thread['remote']>, 'hostTitle'> },
  mirrorMessageCount: number,
  host: Pick<ThreadRecord, 'status' | 'title' | 'messages'>,
  startedAt: number | null,
  now = Date.now(),
  // That machine reported the turn's run ended (its events): a copy that
  // has the turn may show it finished.
  runEnded = false
): { status?: Thread['status']; title?: string } | null => {
  const hostMessages = Array.isArray(host.messages) ? host.messages.length : 0;
  if (
    startedAt !== null &&
    now - startedAt < REMOTE_START_GRACE_MS &&
    ((host.status !== 'running' && !runEnded) || hostMessages < mirrorMessageCount)
  ) {
    return null;
  }
  const patch: { status?: Thread['status']; title?: string } = {};
  if (host.status && host.status !== local.status) patch.status = host.status;
  // The other machine names the thread once its agent has worked a little;
  // until then this machine's title (from the first prompt) stands.
  // A rename here stands until that machine renames it.
  if (
    typeof host.title === 'string' &&
    host.title.trim() &&
    !isDefaultTitle(host.title) &&
    host.title !== local.title &&
    host.title !== local.remote?.hostTitle
  ) {
    patch.title = host.title;
  }
  return patch;
};

/**
 * Marks an attachment path that is the other machine's and has no copy here:
 * this machine must never read (or send on) a file of its own that happens to
 * live at the same path. Such a path shows as a file that isn't there.
 */
export const REMOTE_ONLY_PATH_PREFIX = 'remote-only:';
// Mirrors only copy files up to MAX_MIRRORED_ATTACHMENT_BYTES on the host.
export const REMOTE_COPY_LIMIT_MIB = 100;
export const remoteAttachmentTooLarge = (size: number) => size > REMOTE_COPY_LIMIT_MIB * 1024 ** 2;
const hostPathOf = (value: string) =>
  value.startsWith(REMOTE_ONLY_PATH_PREFIX) ? value.slice(REMOTE_ONLY_PATH_PREFIX.length) : value;

/**
 * The other machine's messages with their attachments pointing at this
 * machine's copies (`paths`: its path → local path), the rest marked
 * remote-only, and the ones this machine has no copy of yet.
 */
export const mapRemoteAttachments = (
  messages: Message[],
  paths: Record<string, string> | undefined,
  source: 'host' | 'mirror' = 'host'
): { messages: Message[]; missing: string[] } => {
  const missing = new Set<string>();
  const mapped = messages.map((message) => {
    if (!message.attachments?.length) return message;
    let changed = false;
    const attachments = message.attachments.map((attachment) => {
      // A later batch must not turn an already-local attachment back into a
      // remote-only path, including files the user attached while syncing.
      if (source === 'mirror' && !attachment.path?.startsWith(REMOTE_ONLY_PATH_PREFIX)) return attachment;
      const hostPath = hostPathOf(attachment.path ?? '');
      const local = paths?.[hostPath];
      if (local) {
        if (local === attachment.path) return attachment;
        changed = true;
        return { ...attachment, path: local };
      }
      if (!hostPath) return attachment;
      if (!remoteAttachmentTooLarge(attachment.size)) missing.add(hostPath);
      const remoteOnly = `${REMOTE_ONLY_PATH_PREFIX}${hostPath}`;
      if (remoteOnly === attachment.path) return attachment;
      changed = true;
      return { ...attachment, path: remoteOnly };
    });
    return changed ? { ...message, attachments } : message;
  });
  return { messages: mapped, missing: [...missing] };
};

/** That machine's thread ids deleted here, per machine (not listed again). */
const DISMISSED_KEY = 'durango.remoteDismissedThreads';

export const readDismissedRemoteThreads = (machineId: string): Set<string> => {
  try {
    const all = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '{}') as Record<string, string[]>;
    return new Set(Array.isArray(all[machineId]) ? all[machineId] : []);
  } catch {
    return new Set();
  }
};

export const dismissRemoteThread = (machineId: string, threadId: string) => {
  try {
    const all = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '{}') as Record<string, string[]>;
    const ids = new Set(Array.isArray(all[machineId]) ? all[machineId] : []);
    ids.add(threadId);
    // Bounded: the oldest dismissals go first.
    all[machineId] = [...ids].slice(-2000);
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(all));
  } catch {}
};

/** The thread fields that are the agent's settings (what a remote turn may change there). */
export const REMOTE_SETTING_FIELDS = [
  'modelId',
  'accessMode',
  'codexReasoningEffort',
  'codexServiceTier',
  'claudeReasoningEffort',
  'claudeContextWindow',
  'grokReasoningEffort',
  'grokServiceTier',
  'museReasoningEffort',
  'antigravityReasoningEffort',
  'openCodeReasoningEffort',
] as const;
export type RemoteSettingField = (typeof REMOTE_SETTING_FIELDS)[number];
export type RemoteSettings = Partial<Record<RemoteSettingField, string>>;

export const remoteSettingsOf = (source: object | null | undefined): RemoteSettings => {
  const settings: RemoteSettings = {};
  for (const field of REMOTE_SETTING_FIELDS) {
    const value = (source as Record<string, unknown> | null | undefined)?.[field];
    if (typeof value === 'string' && value) settings[field] = value;
  }
  return settings;
};

/**
 * Bring a mirror's settings in line with that machine's (`host`): every field
 * the user hasn't changed here since the last sync takes that machine's value.
 * Returns the thread patch and the host settings to remember.
 */
export const adoptRemoteSettings = (
  thread: Pick<Thread, RemoteSettingField> & { remote?: Thread['remote'] },
  host: RemoteSettings
): { patch: Partial<Thread>; hostSettings: RemoteSettings; localEditedSettings: RemoteSettingField[] } => {
  const known = thread.remote?.hostSettings;
  const localEdits = new Set<RemoteSettingField>(
    (thread.remote?.localEditedSettings ?? []).filter((field): field is RemoteSettingField =>
      (REMOTE_SETTING_FIELDS as readonly string[]).includes(field)
    )
  );
  const patch: Record<string, string> = {};
  for (const field of REMOTE_SETTING_FIELDS) {
    const hostValue = host[field];
    const localValue = thread[field] as string | undefined;
    // Once the host reports the same value we edited locally, consider it acknowledged.
    if (hostValue !== undefined && localValue === hostValue) {
      localEdits.delete(field);
    }
    if (hostValue === undefined) continue;
    const changedHere =
      localEdits.has(field) ||
      (known?.[field] !== undefined && localValue !== known[field]);
    if (!changedHere && localValue !== hostValue) patch[field] = hostValue;
  }
  for (const field of [...localEdits]) {
    if ((thread[field] as string | undefined) === undefined) localEdits.delete(field);
  }
  return {
    patch: patch as Partial<Thread>,
    hostSettings: { ...known, ...host },
    localEditedSettings: [...localEdits],
  };
};

const effortFieldOf = (providerId: ProviderId | null | undefined): RemoteSettingField | null =>
  providerId === 'claude'
    ? 'claudeReasoningEffort'
    : providerId === 'codex'
      ? 'codexReasoningEffort'
      : providerId === 'grok'
        ? 'grokReasoningEffort'
        : providerId === 'muse'
          ? 'museReasoningEffort'
          : providerId === 'antigravity'
            ? 'antigravityReasoningEffort'
            : providerId === 'opencode'
              ? 'openCodeReasoningEffort'
              : null;

/**
 * The settings a remote turn sends: all of them when it starts the thread
 * there, else only those changed here since that machine last reported them
 * (so a stale value here never overrides a change made there).
 */
export const remoteTurnSettingsToSend = (thread: Thread, providerId: ProviderId | null | undefined) => {
  const all = remoteTurnSettings(thread, providerId) as Record<string, string | undefined>;
  const known = thread.remote?.hostSettings;
  if (!thread.remote?.threadId || !known) return thread.remote?.threadId ? {} : all;
  const fieldFor: Record<string, RemoteSettingField | null> = {
    modelId: 'modelId',
    accessMode: 'accessMode',
    reasoningEffort: effortFieldOf(providerId),
    codexServiceTier: 'codexServiceTier',
    grokServiceTier: 'grokServiceTier',
    claudeContextWindow: 'claudeContextWindow',
  };
  const localEdits = new Set(thread.remote?.localEditedSettings ?? []);
  return Object.fromEntries(
    Object.entries(all).filter(([key, value]) => {
      const field = fieldFor[key];
      return (
        value !== undefined &&
        field !== null &&
        field !== undefined &&
        (known[field] !== value || localEdits.has(field))
      );
    })
  );
};

/**
 * A message that machine is streaming here (its turn events), shown before
 * that machine has saved it. `streamed` is this machine's copy as it stands.
 */
const isAhead = (streamed: Message, saved: Message) =>
  streamed.content.length >= saved.content.length &&
  streamed.content.startsWith(saved.content) &&
  (streamed.activities?.length ?? 0) >= (saved.activities?.length ?? 0);

/**
 * That machine's saved copy of a thread, with the messages streamed here
 * (`live`: their ids) kept as they show here where the saved copy is behind
 * them: that machine saves a running thread only every few seconds, so its
 * copy must not roll back text that already streamed in. A streamed message
 * the saved copy settled (not running any more), or that is not ahead of
 * the saved copy, takes the saved copy and is returned in `settled`: it is
 * no longer streamed into (as is one missing from a copy saved when nothing
 * runs there, after it ended here). `predatesRun`: the copy was saved before
 * a run streaming here started, so its status is out of date too.
 */
export const keepStreamedMessages = (
  incoming: Message[],
  mirrored: Message[] | undefined,
  live: ReadonlySet<string>,
  hostRunning: boolean
): { messages: Message[]; settled: string[]; predatesRun: boolean } => {
  if (live.size === 0 || !mirrored?.length) return { messages: incoming, settled: [], predatesRun: false };
  const here = new Map(mirrored.filter((message) => live.has(message.id)).map((message) => [message.id, message]));
  const settled: string[] = [];
  const seen = new Set<string>();
  const messages = incoming.map((message) => {
    if (!live.has(message.id)) return message;
    seen.add(message.id);
    const streamed = here.get(message.id);
    if (streamed && message.status === 'running' && isAhead(streamed, message)) return { ...message, ...streamed };
    // Finished there, or the copies went apart: the saved copy from now on.
    settled.push(message.id);
    return message;
  });
  // Started there after its copy was saved: still only here while it runs
  // (that copy predates the run, whatever status it shows). Once it ended
  // here, a copy saved when nothing runs there and without it means it is
  // gone.
  let predatesRun = false;
  for (const [id, streamed] of here) {
    if (seen.has(id)) continue;
    if (streamed.status === 'running') predatesRun = true;
    if (hostRunning || streamed.status === 'running') messages.push(streamed);
    else settled.push(id);
  }
  return { messages, settled, predatesRun };
};

/**
 * Whether a host's stopTurn error explicitly reports that no turn is running
 * on that thread (already stopped or finished before the stop arrived), rather
 * than a reachability or stop-execution failure.
 */
export const isRemoteTurnAlreadyStoppedError = (error: string | null | undefined): boolean =>
  typeof error === 'string' && /^no running turn on that thread\.?$/i.test(error.trim());

/**
 * Classifies a remoteStopTurn response for the controller UI:
 * - `stopped`: the host stopped the run or confirmed nothing is running there.
 * - `failed`: the host could not be reached or failed to confirm the stop.
 */
export const classifyRemoteStopOutcome = (
  result: { ok?: boolean; error?: string } | null | undefined
): { kind: 'stopped' | 'failed'; alreadyStopped?: boolean; error?: string } => {
  if (result?.ok) return { kind: 'stopped' };
  if (isRemoteTurnAlreadyStoppedError(result?.error)) {
    return { kind: 'stopped', alreadyStopped: true };
  }
  return { kind: 'failed', error: result?.error };
};
