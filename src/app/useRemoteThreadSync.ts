import { remoteReadError, setRemoteReadFailure, useRemoteReadFailures } from './remoteThreadErrors';
import React from 'react';
import {
  allThreadsLoaded,
  onAllThreadsLoaded,
  remoteAttentionPatch,
  remoteSidebarStatePatch,
  useOrionStore,
  type Thread,
  type ThreadRecord,
} from '../store';
import type { RemoteEvent, RemoteMachineEntry } from '../types';
import { preserveCompletedReplyImages } from './markdown';
import {
  REMOTE_START_GRACE_MS,
  adoptRemoteSettings,
  keepStreamedMessages,
  mapRemoteAttachments,
  readDismissedRemoteThreads,
  remoteMirrorUpdate,
  remoteThreadWaitsOnUser,
  remoteThreadsToReadAhead,
  remoteSettingsOf,
  remoteTranscriptChanged,
} from './remoteThreads';

// Keeps the threads that run on other machines (Thread.remote) in step with
// those machines. The other machine is the authority: a refresh reads its copy
// of the thread (remoteFetchThread) and replaces the mirror's transcript,
// status and title. Refreshes follow that machine's push events (turn events
// while an agent streams, workspaceChanged after it saves), with a slow poll
// for open running threads in case an event is missed. Only threads open here
// are fetched that way (and their streams followed: `follow`); the rest are
// kept current by the machine's thread listing and refresh when opened.
//
// It also lists each connected machine's threads in this machine's sidebar
// (syncRemoteMachineThreads), so threads started there show here like local
// ones, and keeps every paired machine connected while remote control is on.

const EVENT_REFRESH_DELAY_MS = 1_000;
// Streamed text is applied in small batches (one store update per batch).
const STREAM_FLUSH_MS = 50;
const NO_LIVE_MESSAGES: ReadonlySet<string> = new Set();
const RUNNING_POLL_MS = 8_000;
// Rate-limit workspaceChanged / 8 s poll refreshes while contiguous live
// turnEvents are arriving, while still delivering non-turnEvent updates
// (/btw asides, request_user_action cards, sidebar state) promptly via delta.
const LIVE_STREAM_QUIET_MS = 12_000;
const LIVE_STREAM_WORKSPACE_COOLDOWN_MS = 5_000;
const LIVE_STREAM_POLL_QUIET_MS = 15_000;
const LIVE_STREAM_RECONCILE_MS = 16_000;
const ATTACHMENT_FETCH_CONCURRENCY = 4;
// Right after a turn starts there, poll quickly until its copy shows it.
const STARTING_POLL_MS = 1_500;
// Machine thread lists: after its push events (at most this often), and a
// slow poll besides.
const LIST_MIN_INTERVAL_MS = 4_000;
const LIST_POLL_MS = 60_000;
const RECONNECT_MS = 60_000;
// Reading ahead (see below): how many threads one change may queue, and how
// long a copy read ahead stays current enough that hovering its row doesn't
// read it again. One copy is read ahead at a time: a host keeps only two large
// transfers per connection (remote-control.js MAX_THREAD_TRANSFERS), and the
// thread being opened must have one.
const READ_AHEAD_BURST = 12;
// An open thread whose transfer the host dropped asks again this many times.
const TRANSFER_RETRIES = 3;
const READ_AHEAD_FRESH_MS = 5_000;

type Options = {
  enabled: boolean;
  threads: Thread[];
  openThreadIds: string[];
  machines: RemoteMachineEntry[];
};

export type RemoteThreadSync = {
  listMachine: (machineId: string) => Promise<void>;
  /**
   * A turn is being started (or was just started) on the other machine for
   * this thread: copies of it that predate the turn are ignored for a while.
   */
  markStarted: (threadId: string) => void;
  /** The start failed (or a new one begins): forget the one marked. */
  clearStarted: (threadId: string) => void;
  /**
   * A remote stopTurn is in flight for this thread: clear any active start
   * grace and hold off stale "running" refreshes/listings until it settles.
   */
  markStopping: (threadId: string) => void;
  /** The remote stopTurn settled: resume applying refreshes/listings. */
  clearStopping: (threadId: string) => void;
  /**
   * Refresh this thread soon (after a stop, say). `force` fetches it whole
   * even if that machine's copy didn't change (to undo a change shown here
   * that didn't go through). `immediate` skips the coalescing delay.
   */
  refreshSoon: (threadId: string, options?: { force?: boolean; immediate?: boolean }) => void;
  /**
   * The user is likely to open this thread (its sidebar row is hovered):
   * read that machine's copy now, so it opens as it is there.
   */
  readAhead: (threadId: string) => void;
};

/** A turn event the mirror applies itself (text and activity of a run with a known message). */
const isStreamedEvent = (event: RemoteEvent) =>
  Boolean(event.payload?.outputMessageId) && (event.payload?.type === 'chunk' || event.payload?.type === 'activity');

export const useRemoteThreadSync = ({ enabled, threads, openThreadIds, machines }: Options): RemoteThreadSync => {
  const timersRef = React.useRef(new Map<string, number>());
  const inflightRef = React.useRef(new Set<string>());
  const againRef = React.useRef(new Set<string>());
  const immediateAgainRef = React.useRef(new Set<string>());
  const startedAtRef = React.useRef(new Map<string, number>());
  // Mirrors whose stopTurn is in flight to that machine: stale pre-stop
  // refreshes and listings must not flip them back to running meanwhile.
  const stoppingRef = React.useRef(new Set<string>());
  // Mirrors whose just-started turn already ended there (its done event).
  const endedRef = React.useRef(new Set<string>());
  // The storedVersion and settled prefix deltaAnchor of each mirror's last
  // fetched copy: unchanged threads skip transfer, and appended turns send
  // only the tail messages.
  const versionsRef = React.useRef(
    new Map<
      string,
      {
        machineId: string;
        hostThreadId: string;
        version?: string;
        deltaAnchor?: { keepCount: number; lastMessageId: string; prefixDigest: string };
      }
    >()
  );
  // Last completed refresh timestamp per mirror (used to throttle safety polls
  // during contiguous live turnEvent streaming).
  const lastFetchedAtRef = React.useRef(new Map<string, number>());
  // Timestamp of the last contiguous turnEvent applied to liveRef per mirror.
  const liveStreamLastEventAtRef = React.useRef(new Map<string, number>());
  const enabledRef = React.useRef(enabled);
  enabledRef.current = enabled;
  // Back on after being off: nothing here is known current any more.
  React.useEffect(() => {
    if (enabled) {
      versionsRef.current.clear();
      lastFetchedAtRef.current.clear();
      liveStreamLastEventAtRef.current.clear();
    }
  }, [enabled]);
  // Unmounting (or turned off): fetches under way apply nothing and start
  // nothing after them. First of the effects, so a remount (StrictMode
  // replays effects without rendering again) is enabled again before the
  // effects below schedule anything.
  React.useEffect(() => {
    enabledRef.current = enabled;
    return () => {
      enabledRef.current = false;
      useRemoteReadFailures.setState(new Map(), true);
    };
  }, [enabled]);

  const refreshRef = React.useRef<(threadId: string) => Promise<void>>(async () => {});
  // Reading ahead (below): the mirrors being read ahead now, and the pump that
  // starts the next one once nothing else is being fetched.
  const readingAheadRef = React.useRef(new Set<string>());
  const pumpReadAheadRef = React.useRef<() => void>(() => {});
  // Set where the threads open here are known (below); refresh reads it.
  const openIdsRef = React.useRef<ReadonlySet<string>>(new Set());
  const transferRetriesRef = React.useRef(new Map<string, number>());
  const clearStarted = (threadId: string) => {
    startedAtRef.current.delete(threadId);
    endedRef.current.delete(threadId);
  };
  // Per mirror: the messages streaming in from that machine's turn events,
  // ahead of its saved copy (see keepStreamedMessages), each with the number
  // of the next event it expects (streamSeq).
  const liveRef = React.useRef(new Map<string, Map<string, number>>());
  const flushStreamRef = React.useRef<() => void>(() => {});
  const preservedRemoteRepliesRef = React.useRef(new Set<string>());

  const schedule = React.useCallback((threadId: string, delay = EVENT_REFRESH_DELAY_MS) => {
    if (!enabledRef.current) return;
    const timers = timersRef.current;
    if (timers.has(threadId)) {
      if (delay > 0) return;
      window.clearTimeout(timers.get(threadId));
      timers.delete(threadId);
    }
    timers.set(
      threadId,
      window.setTimeout(() => {
        timers.delete(threadId);
        void refreshRef.current(threadId);
      }, delay)
    );
  }, []);

  refreshRef.current = async (threadId: string) => {
    if (stoppingRef.current.has(threadId)) return;
    if (inflightRef.current.has(threadId)) {
      againRef.current.add(threadId);
      return;
    }
    const shell = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
    const remote = shell?.remote;
    if (!remote?.threadId || !window.orion?.remoteFetchThread) return;
    inflightRef.current.add(threadId);
    let retrySoon = false;
    const hostThreadId = remote.threadId;
    const stillCurrent = () => {
      if (!enabledRef.current || stoppingRef.current.has(threadId)) return false;
      const latest = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId)?.remote;
      return latest?.machineId === remote.machineId && latest.threadId === hostThreadId;
    };
    const reportFailure = (error?: string) => {
      if (!stillCurrent() || !openIdsRef.current.has(threadId)) return;
      setRemoteReadFailure(threadId, {
        machineId: remote.machineId, hostThreadId, message: remoteReadError(error),
        retry: () => {
          if (!stillCurrent()) return;
          versionsRef.current.delete(threadId);
          unavailableRef.current.clear();
          transferRetriesRef.current.delete(threadId);
          setRemoteReadFailure(threadId);
          schedule(threadId, 0);
        },
      });
    };
    try {
      const prior = versionsRef.current.get(threadId);
      const priorMatches = prior?.machineId === remote.machineId && prior.hostThreadId === hostThreadId;
      const knownVersion = priorMatches ? prior.version : undefined;
      const loadedMirror = useOrionStore.getState().transcripts[threadId];
      const deltaAnchor =
        priorMatches &&
        prior.deltaAnchor &&
        loadedMirror &&
        loadedMirror.messages.length >= prior.deltaAnchor.keepCount &&
        loadedMirror.messages[prior.deltaAnchor.keepCount - 1]?.id === prior.deltaAnchor.lastMessageId
          ? prior.deltaAnchor
          : undefined;
      // (A forced refresh dropped the version & anchor, so the copy comes whole.)
      const result = await window.orion.remoteFetchThread({
        machineId: remote.machineId,
        threadId: remote.threadId,
        ...(knownVersion ? { knownVersion } : {}),
        ...(deltaAnchor ? { deltaAnchor } : {}),
      });
      // Remote control turned off (or the app closing), or a remote Stop
      // started while this fetch was in flight (this copy predates the stop).
      if (!stillCurrent()) return;
      if (result?.ok && result.unchanged) {
        lastFetchedAtRef.current.set(threadId, Date.now());
        setRemoteReadFailure(threadId);
        transferRetriesRef.current.delete(threadId);
        // Just started there and not saved yet: look again soon (for a while).
        const startedAt = startedAtRef.current.get(threadId);
        if (startedAt !== undefined && Date.now() - startedAt < REMOTE_START_GRACE_MS) retrySoon = true;
        else clearStarted(threadId);
        return;
      }
      const isDelta = Boolean(result?.ok && result.threadDelta);
      if (!result?.ok || (!result.thread && !result.threadDelta)) {
        // The host keeps only a couple of large transfers per connection and
        // drops the oldest (more open panes, or a read ahead): an open
        // thread asks again, a few times.
        if (result?.error && /thread transfer expired/i.test(result.error) && openIdsRef.current.has(threadId)) {
          const attempts = (transferRetriesRef.current.get(threadId) ?? 0) + 1;
          transferRetriesRef.current.set(threadId, attempts);
          if (attempts <= TRANSFER_RETRIES) {
            retrySoon = true;
            return;
          }
        }
        reportFailure(result?.error);
        // Started here, then deleted there: it isn't running anywhere.
        if (result?.error && /not found on the host/i.test(result.error) && !startedAtRef.current.has(threadId)) {
          const gone = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
          if (gone?.status === 'running') useOrionStore.getState().updateThread(threadId, { status: 'idle' });
        }
        return;
      }
      const state = useOrionStore.getState();
      const current = state.threads.find((candidate) => candidate.id === threadId);
      if (current?.remote?.machineId !== remote.machineId || current.remote.threadId !== remote.threadId) return;
      const mirror = state.transcripts[threadId];
      let host: ThreadRecord;
      let messages: ThreadRecord['messages'];
      let missing: string[];
      let replyCandidates: ThreadRecord['messages'];
      if (isDelta && result.threadDelta) {
        const { keepCount, tailMessages, ...shellFields } = result.threadDelta;
        if (
          !deltaAnchor ||
          keepCount !== deltaAnchor.keepCount ||
          !mirror ||
          mirror.messages.length < keepCount ||
          mirror.messages[keepCount - 1]?.id !== deltaAnchor.lastMessageId
        ) {
          // Local transcript was evicted or modified while the delta fetch was
          // in flight: fall back immediately to a full authoritative fetch.
          versionsRef.current.delete(threadId);
          immediateAgainRef.current.add(threadId);
          return;
        }
        const retainedPrefix = mirror.messages.slice(0, keepCount);
        const mappedPrefix = mapRemoteAttachments(retainedPrefix, current.remote.attachmentPaths, 'mirror');
        const mappedTail = mapRemoteAttachments(
          Array.isArray(tailMessages) ? tailMessages : [],
          current.remote.attachmentPaths,
          'host'
        );
        messages = [...mappedPrefix.messages, ...mappedTail.messages];
        missing = mappedPrefix.missing.length > 0
          ? [...new Set([...mappedPrefix.missing, ...mappedTail.missing])]
          : mappedTail.missing;
        replyCandidates = Array.isArray(tailMessages) ? tailMessages : [];
        host = { ...(shellFields as Omit<ThreadRecord, 'messages'>), messages };
      } else {
        host = result.thread!;
        const hostMessages = Array.isArray(host.messages) ? host.messages : [];
        const mapped = mapRemoteAttachments(hostMessages, current.remote.attachmentPaths);
        messages = mapped.messages;
        missing = mapped.missing;
        replyCandidates = hostMessages;
      }
      setRemoteReadFailure(threadId);
      const startedAt = startedAtRef.current.get(threadId) ?? null;
      const update = remoteMirrorUpdate(
        current,
        mirror?.messages.length ?? current.summary.messageCount,
        host,
        startedAt,
        Date.now(),
        endedRef.current.has(threadId)
      );
      if (!update) {
        retrySoon = true;
        return;
      }
      lastFetchedAtRef.current.set(threadId, Date.now());
      startedAtRef.current.delete(threadId);
      endedRef.current.delete(threadId);
      transferRetriesRef.current.delete(threadId);
      const anchorChanged = Boolean(
        result.deltaAnchor && prior?.deltaAnchor?.prefixDigest !== result.deltaAnchor.prefixDigest
      );
      if (result.storedVersion || result.deltaAnchor) {
        versionsRef.current.set(threadId, {
          machineId: remote.machineId,
          hostThreadId,
          ...(result.storedVersion ? { version: result.storedVersion } : {}),
          ...(result.deltaAnchor ? { deltaAnchor: result.deltaAnchor } : {}),
        });
      } else {
        versionsRef.current.delete(threadId);
      }
      // A new version or changed delta anchor means the thread changed anywhere
      // in its history (the cheap check only looks at its end, for hosts without versions).
      let copyPredatesRun = false;
      if (isDelta || result.storedVersion || anchorChanged || remoteTranscriptChanged(mirror, host)) {
        // Text streamed in since that copy was saved stays.
        flushStreamRef.current();
        const live = liveRef.current.get(threadId);
        const kept = keepStreamedMessages(
          messages,
          useOrionStore.getState().transcripts[threadId]?.messages,
          live ? new Set(live.keys()) : NO_LIVE_MESSAGES,
          host.status === 'running'
        );
        // Settled, or the saved copy took over: no longer streamed into.
        for (const id of kept.settled) live?.delete(id);
        copyPredatesRun = kept.predatesRun;
        if (live?.size === 0) {
          liveRef.current.delete(threadId);
          liveStreamLastEventAtRef.current.delete(threadId);
        }
        state.updateThreadTranscript(threadId, (transcript) => ({
          ...transcript,
          messages: kept.messages,
          btwExchanges: host.btwExchanges,
        }));
      }
      if (missing.length > 0) void fetchAttachmentsRef.current(threadId, remote.machineId, hostThreadId, missing);
      // Snapshot completed remote agent reply images locally while the host
      // still has them (or before its workspace is swept), so reopening or
      // going offline never breaks screenshots.
      const remoteTarget = {
        machineId: remote.machineId,
        threadId: hostThreadId,
        ...(remote.projectId ? { projectId: remote.projectId } : {}),
      };
      for (const message of replyCandidates) {
        if (message.role !== 'agent' || message.status === 'running' || !message.content) continue;
        const key = `${remote.machineId}:${hostThreadId}:${message.id}:${message.content.length}`;
        if (preservedRemoteRepliesRef.current.has(key)) continue;
        if (preservedRemoteRepliesRef.current.size >= 512) {
          const oldest = preservedRemoteRepliesRef.current.values().next().value;
          if (oldest !== undefined) preservedRemoteRepliesRef.current.delete(oldest);
        }
        preservedRemoteRepliesRef.current.add(key);
        void preserveCompletedReplyImages(message.content, [], message.id, remoteTarget);
      }
      // That machine's model, access and effort for the thread (a model it
      // lacks falls back there), unless changed here since.
      const adopted = adoptRemoteSettings(current, remoteSettingsOf(host));
      const settingsPatch: Partial<typeof current> = { ...adopted.patch };
      const nextLocalEdits =
        adopted.localEditedSettings.length > 0 ? adopted.localEditedSettings : undefined;
      const hostTitle = typeof host.title === 'string' && host.title ? host.title : current.remote.hostTitle;
      if (
        JSON.stringify(adopted.hostSettings) !== JSON.stringify(current.remote.hostSettings ?? {}) ||
        JSON.stringify(nextLocalEdits ?? []) !== JSON.stringify(current.remote.localEditedSettings ?? []) ||
        Object.keys(adopted.patch).length > 0 ||
        hostTitle !== current.remote.hostTitle
      ) {
        const latestRemote = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId)?.remote;
        if (latestRemote) {
          settingsPatch.remote = {
            ...latestRemote,
            hostSettings: adopted.hostSettings,
            localEditedSettings: nextLocalEdits,
            hostTitle,
          };
        }
      }
      // A provider-native subagent there (listed under its parent's mirror):
      // its type, prompt and report, which the listing leaves out.
      const hostSubagent = (host as { subagent?: Thread['subagent'] }).subagent;
      if (
        current.parentThreadId &&
        hostSubagent &&
        typeof hostSubagent.id === 'string' &&
        typeof hostSubagent.providerId === 'string' &&
        JSON.stringify(hostSubagent) !== JSON.stringify(current.subagent ?? null)
      ) {
        settingsPatch.subagent = hostSubagent;
      }
      const hostStartedByBot =
        typeof (host as { startedByBot?: unknown }).startedByBot === 'string'
          ? (host as { startedByBot: string }).startedByBot.trim()
          : '';
      const hostStartedByBotId =
        typeof (host as { startedByBotId?: unknown }).startedByBotId === 'string'
          ? (host as { startedByBotId: string }).startedByBotId.trim()
          : '';
      if (hostStartedByBot && !current.startedByBot) settingsPatch.startedByBot = hostStartedByBot;
      if (hostStartedByBotId && !current.startedByBotId) settingsPatch.startedByBotId = hostStartedByBotId;
      // The actions it waits on the user for there (request_user_action).
      // Its subagents' too, as that machine rolls them up (older hosts: its own).
      // A subagent there whose parent is mirrored here keeps none: that
      // machine rolls them up to the thread it lists, whose mirror has them,
      // and a second copy would show every card twice.
      const parentMirror = current.parentThreadId
        ? state.threads.find((candidate) => candidate.id === current.parentThreadId)
        : undefined;
      const rolledUpThere = parentMirror?.remote?.machineId === remote.machineId;
      const attention = remoteAttentionPatch(
        { userActions: current.userActions, remote: settingsPatch.remote ?? current.remote },
        rolledUpThere
          ? undefined
          : Array.isArray(result.pendingUserActions)
            ? result.pendingUserActions
            : Array.isArray(host.userActions)
              ? host.userActions
              : undefined,
        Boolean(current.remote.needsInputSince)
      );
      // A run that ended there lets the thread's queued follow-ups go out
      // (App's queued-message effect).
      const patch = { ...update, ...settingsPatch, ...attention };
      // Saved before a run that is streaming here: it runs, whatever that
      // copy says.
      if (copyPredatesRun) {
        if (current.status === 'running') delete patch.status;
        else patch.status = 'running';
      }
      if (Object.keys(patch).length > 0) state.updateThread(threadId, patch);
      // Settled, snoozed or pinned there, as of the status just applied: on
      // top of what that status did here (a run ending wakes a snoozed
      // thread, one starting restores a settled one), and recorded even when
      // this response is older than the last listing, so the next report
      // puts right anything it got wrong.
      if (result.sidebarState) {
        const latest = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
        if (latest?.remote) {
          const sidebar = remoteSidebarStatePatch(latest, result.sidebarState);
          if (sidebar.hostSidebarState) {
            state.updateThread(threadId, {
              ...sidebar.patch,
              remote: { ...latest.remote, hostSidebarState: sidebar.hostSidebarState },
            });
          }
        }
      }
    } catch (error) {
      reportFailure(error instanceof Error ? error.message : undefined);
    } finally {
      inflightRef.current.delete(threadId);
      const immediateAgain = immediateAgainRef.current.delete(threadId);
      if (againRef.current.delete(threadId) || immediateAgain) {
        schedule(threadId, immediateAgain ? 0 : EVENT_REFRESH_DELAY_MS);
      } else if (retrySoon) schedule(threadId, STARTING_POLL_MS);
      // A fetch for a thread on screen held reading ahead back.
      if (!readingAheadRef.current.has(threadId)) pumpReadAheadRef.current();
    }
  };

  // That machine's attachments in the mirror: fetch a copy of each once, then
  // point the transcript at it.
  const fetchingRef = React.useRef(new Set<string>());
  // Avoid retrying unavailable attachments on every streaming update. A new
  // connection or explicit retry clears these failures.
  const unavailableRef = React.useRef(new Set<string>());
  const fetchAttachmentsRef = React.useRef(async (threadId: string, machineId: string, hostThreadId: string, hostPaths: string[]) => {
    if (!window.orion?.remoteFetchAttachment) return;
    const queued: { hostPath: string; key: string }[] = [];
    for (const hostPath of hostPaths) {
      const key = `${machineId}:${hostPath}`;
      if (fetchingRef.current.has(key) || unavailableRef.current.has(key)) continue;
      fetchingRef.current.add(key);
      queued.push({ hostPath, key });
    }
    if (queued.length === 0) return;
    const fetched: Record<string, string> = {};
    let cursor = 0;
    const worker = async () => {
      while (cursor < queued.length) {
        const item = queued[cursor++];
        if (!enabledRef.current) {
          fetchingRef.current.delete(item.key);
          continue;
        }
        try {
          const result = await window.orion!.remoteFetchAttachment!({ machineId, path: item.hostPath });
          if (result?.ok && result.path) fetched[item.hostPath] = result.path;
          else unavailableRef.current.add(item.key);
        } catch {
          unavailableRef.current.add(item.key);
        } finally {
          fetchingRef.current.delete(item.key);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(queued.length, ATTACHMENT_FETCH_CONCURRENCY) }, () => worker())
    );
    if (Object.keys(fetched).length === 0) return;
    const state = useOrionStore.getState();
    const current = state.threads.find((candidate) => candidate.id === threadId);
    if (!enabledRef.current || current?.remote?.machineId !== machineId || current.remote.threadId !== hostThreadId) return;
    const attachmentPaths = { ...current.remote.attachmentPaths, ...fetched };
    state.updateThread(threadId, { remote: { ...current.remote, attachmentPaths } });
    state.updateThreadTranscript(threadId, (transcript) => ({
      ...transcript,
      messages: mapRemoteAttachments(transcript.messages, fetched, 'mirror').messages,
    }));
  });

  // A failed connection changes the machine's status, which reruns the effects
  // that connect: at most one attempt per machine per RECONNECT_MS, unless it
  // is connected (then connecting again is free).
  const connectAttemptsRef = React.useRef(new Map<string, number>());
  const machinesRef = React.useRef(machines);
  machinesRef.current = machines;
  const connectThrottled = React.useCallback((machineId: string) => {
    const status = machinesRef.current.find((machine) => machine.id === machineId)?.status;
    if (status === 'connected' || status === 'connecting') return;
    const last = connectAttemptsRef.current.get(machineId) ?? 0;
    if (Date.now() - last < RECONNECT_MS) return;
    connectAttemptsRef.current.set(machineId, Date.now());
    void window.orion?.remoteConnectMachine?.({ machineId }).catch(() => {});
  }, []);

  // Which mirrored threads to keep current, and the machines they need.
  const openIds = React.useMemo(() => new Set(openThreadIds), [openThreadIds]);
  const watched = React.useMemo(
    () =>
      enabled
        ? threads.filter((thread) => thread.remote?.threadId && openIds.has(thread.id))
        : [],
    [enabled, openIds, threads]
  );
  const watchedKey = watched
    .map((thread) => `${thread.id}:${thread.remote?.machineId}:${thread.remote?.threadId}:${thread.status}`)
    .join('|');
  const connectedKey = machines
    .filter((machine) => machine.status === 'connected')
    .map((machine) => machine.id)
    .sort()
    .join('|');

  const prevConnectedMachinesRef = React.useRef<Set<string>>(new Set());
  React.useEffect(() => {
    unavailableRef.current.clear();
    const currentConnected = new Set(connectedKey ? connectedKey.split('|') : []);
    const changedMachines = new Set<string>();
    for (const id of prevConnectedMachinesRef.current) {
      if (!currentConnected.has(id)) changedMachines.add(id);
    }
    for (const id of currentConnected) {
      if (!prevConnectedMachinesRef.current.has(id)) changedMachines.add(id);
    }
    prevConnectedMachinesRef.current = currentConnected;
    if (changedMachines.size === 0) return;
    // A host that disconnected or reconnected may have restarted: drop any
    // pre-disconnect streamed messages and cached versions so the reconnect
    // refresh always adopts the host's authoritative copy (and never pins a
    // restarted idle thread back to 'running' via keepStreamedMessages).
    for (const thread of useOrionStore.getState().threads) {
      const machineId = thread.remote?.machineId;
      if (!machineId || !changedMachines.has(machineId)) continue;
      liveRef.current.delete(thread.id);
      liveStreamLastEventAtRef.current.delete(thread.id);
      versionsRef.current.delete(thread.id);
    }
    for (const machineId of changedMachines) {
      if (currentConnected.has(machineId)) lastListedRef.current.delete(machineId);
    }
  }, [connectedKey, enabled]);

  // Connect to their machines and refresh them whenever the set changes or a
  // machine (re)connects.
  React.useEffect(() => {
    if (!enabled) return;
    for (const [id, failure] of useRemoteReadFailures.getState()) {
      if (!watched.some((item) => item.id === id && item.remote?.machineId === failure.machineId &&
          item.remote.threadId === failure.hostThreadId)) setRemoteReadFailure(id);
    }
    const machineIds = new Set(watched.map((thread) => thread.remote!.machineId));
    for (const machineId of machineIds) connectThrottled(machineId);
    for (const thread of watched) schedule(thread.id, 0);
    // Each connected machine streams the threads open here (and nothing else
    // beyond run and question events).
    for (const machine of machinesRef.current) {
      if (machine.status !== 'connected') continue;
      const threadIds = watched
        .filter((thread) => thread.remote!.machineId === machine.id)
        .map((thread) => thread.remote!.threadId!);
      void window.orion?.remoteFollowThreads?.({ machineId: machine.id, threadIds }).catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, watchedKey, connectedKey, schedule]);

  // Unified push event listener from paired machines (replaces 5 separate
  // onRemoteEvent subscriptions so high-frequency streaming events only
  // dispatch once and share mirror lookups).
  const watchedRef = React.useRef(watched);
  watchedRef.current = watched;
  const queueReadAheadRef = React.useRef<(threadId: string, options?: { delay?: number; first?: boolean }) => void>(
    () => {}
  );
  const hasFreshContiguousStream = (threadId: string, now: number, maxQuietMs: number) => {
    const live = liveRef.current.get(threadId);
    if (!live || live.size === 0 || startedAtRef.current.has(threadId)) return false;
    const lastEventAt = liveStreamLastEventAtRef.current.get(threadId) ?? 0;
    return now - lastEventAt < maxQuietMs;
  };
  React.useEffect(() => {
    if (!enabled) return undefined;
    const buffers = new Map<string, { threadId: string; messageId: string; text: string }>();
    const checkingQuestions = new Set<string>();
    let timer: number | null = null;
    const flush = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      const pending = [...buffers.values()];
      buffers.clear();
      const store = useOrionStore.getState();
      for (const { threadId, messageId, text } of pending) store.appendToThreadMessage(threadId, messageId, text);
    };
    flushStreamRef.current = flush;

    const unsubscribe = window.orion?.onRemoteEvent?.((event: RemoteEvent) => {
      if (event.kind === 'systemResume') {
        // Laptop woke from sleep: drop cached versions for watched threads on
        // this machine and refresh + re-follow immediately so running or
        // finished remote turns reflect their true state without delay.
        const machineThreadIds: string[] = [];
        for (const thread of watchedRef.current) {
          if (thread.remote?.machineId !== event.machineId || !thread.remote.threadId) continue;
          versionsRef.current.delete(thread.id);
          liveStreamLastEventAtRef.current.delete(thread.id);
          machineThreadIds.push(thread.remote.threadId);
          schedule(thread.id, 0);
        }
        if (machineThreadIds.length > 0) {
          void window.orion?.remoteFollowThreads?.({
            machineId: event.machineId,
            threadIds: machineThreadIds,
          }).catch(() => {});
        }
        scheduleListRef.current(event.machineId);
        return;
      }

      if (event.kind === 'workspaceChanged') {
        scheduleListRef.current(event.machineId);
        const now = Date.now();
        const transcripts = useOrionStore.getState().transcripts;
        for (const thread of watchedRef.current) {
          if (thread.remote?.machineId !== event.machineId) continue;
          // Rate-limit autosave-driven refreshes during contiguous live
          // streaming while never delaying running /btw asides or letting
          // non-turnEvent updates (userActions, sidebar state) wait long.
          const hasRunningAside = Boolean(
            transcripts[thread.id]?.btwExchanges?.some((aside) => aside.status === 'running')
          );
          if (
            !hasRunningAside &&
            thread.status === 'running' &&
            hasFreshContiguousStream(thread.id, now, LIVE_STREAM_QUIET_MS) &&
            now - (lastFetchedAtRef.current.get(thread.id) ?? 0) < LIVE_STREAM_WORKSPACE_COOLDOWN_MS
          ) {
            continue;
          }
          schedule(thread.id);
        }
        return;
      }

      if (event.kind !== 'turnEvent' || !event.payload) return;
      const { type, threadId: hostThreadId, outputMessageId: messageId, streamSeq } = event.payload;

      // Non-streamed turn events schedule a watched refresh.
      if (!isStreamedEvent(event)) {
        for (const thread of watchedRef.current) {
          if (thread.remote?.machineId !== event.machineId) continue;
          if (hostThreadId === thread.remote.threadId) schedule(thread.id);
        }
      }

      if (!hostThreadId) return;
      const store = useOrionStore.getState();

      // Streamed text/activity & turn completion into the mirror's message.
      if (type === 'chunk' || type === 'activity' || type === 'done' || type === 'error') {
        if (type === 'done' || type === 'error') {
          for (const thread of store.threads) {
            if (thread.remote?.machineId !== event.machineId || thread.remote.threadId !== hostThreadId) continue;
            // Clear live-stream freshness even if done/error arrived without outputMessageId.
            liveStreamLastEventAtRef.current.delete(thread.id);
            if (startedAtRef.current.has(thread.id)) {
              endedRef.current.add(thread.id);
            }
          }
        }
        if (messageId) {
          const loadedMirror = store.threads.find(
            (thread) =>
              thread.remote?.machineId === event.machineId &&
              thread.remote.threadId === hostThreadId &&
              Boolean(store.transcripts[thread.id])
          );
          const transcript = loadedMirror ? store.transcripts[loadedMirror.id] : undefined;
          if (loadedMirror && transcript && !stoppingRef.current.has(loadedMirror.id)) {
            const live = liveRef.current.get(loadedMirror.id);
            if (type === 'done' || type === 'error') {
              liveStreamLastEventAtRef.current.delete(loadedMirror.id);
              if (live?.has(messageId)) {
                flush();
                store.updateThreadMessage(loadedMirror.id, messageId, {
                  status: type === 'done' ? 'done' : 'error',
                  completedAt: new Date().toISOString(),
                });
              }
            } else {
              const fallBack = () => {
                live?.delete(messageId);
                if (live?.size === 0) {
                  liveRef.current.delete(loadedMirror.id);
                  liveStreamLastEventAtRef.current.delete(loadedMirror.id);
                }
                schedule(loadedMirror.id);
              };
              if (typeof streamSeq !== 'number') {
                fallBack();
              } else {
                let expected = live?.get(messageId);
                let ok = true;
                if (expected === undefined) {
                  const existing = transcript.messages.find((message) => message.id === messageId);
                  if (streamSeq !== 0 || existing?.content || existing?.activities?.length) {
                    fallBack();
                    ok = false;
                  } else {
                    if (!existing) {
                      const nowIso = new Date().toISOString();
                      store.updateThreadTranscript(loadedMirror.id, (current) =>
                        current.messages.some((message) => message.id === messageId)
                          ? current
                          : {
                              ...current,
                              messages: [
                                ...current.messages,
                                {
                                  id: messageId,
                                  role: 'agent',
                                  kind: 'agent-run',
                                  content: '',
                                  ts: nowIso,
                                  status: 'running',
                                  statusText: "I'm working on this now.",
                                  startedAt: nowIso,
                                  activities: [],
                                },
                              ],
                            }
                      );
                    }
                    expected = 0;
                  }
                }
                if (ok) {
                  if (streamSeq !== expected) {
                    flush();
                    fallBack();
                  } else {
                    let streams = live;
                    if (!streams) {
                      streams = new Map();
                      liveRef.current.set(loadedMirror.id, streams);
                    }
                    streams.set(messageId, expected + 1);
                    liveStreamLastEventAtRef.current.set(loadedMirror.id, Date.now());
                    if (type === 'chunk' && typeof event.payload.chunk === 'string' && event.payload.chunk) {
                      const key = `${loadedMirror.id}\n${messageId}`;
                      const buffer = buffers.get(key);
                      if (buffer) buffer.text += event.payload.chunk;
                      else buffers.set(key, { threadId: loadedMirror.id, messageId, text: event.payload.chunk });
                      if (timer === null) timer = window.setTimeout(flush, STREAM_FLUSH_MS);
                    } else if (type === 'activity' && event.payload.activity) {
                      flush();
                      store.addActivityToThreadMessage(loadedMirror.id, messageId, event.payload.activity);
                    }
                  }
                }
              }
            }
          }
        }
      }

      // A question/approval asked or a run finished: update sidebar "Needs you"
      // and queue read-ahead for closed mirrors (single mirror lookup).
      if (type === 'user-input' || type === 'done' || type === 'error') {
        const threadsNow = useOrionStore.getState().threads;
        const mirror = threadsNow.find(
          (thread) => thread.remote?.machineId === event.machineId && thread.remote.threadId === hostThreadId
        );
        if (!mirror) return;
        if (!checkingQuestions.has(mirror.id) && window.orion?.remoteListQuestions) {
          checkingQuestions.add(mirror.id);
          void window.orion
            .remoteListQuestions({ machineId: event.machineId, threadId: hostThreadId })
            .then((result) => {
              if (!result?.ok) return;
              const latestState = useOrionStore.getState();
              const current = latestState.threads.find((thread) => thread.id === mirror.id);
              if (!current?.remote) return;
              const patch = remoteAttentionPatch(current, current.userActions, (result.questions ?? []).length > 0);
              if (Object.keys(patch).length > 0) latestState.updateThread(current.id, patch);
            })
            .catch(() => {})
            .finally(() => checkingQuestions.delete(mirror.id));
        }
        if (mirror.parentThreadId) {
          const parent = threadsNow.find((candidate) => candidate.id === mirror.parentThreadId);
          if (parent?.remote && !openIdsRef.current.has(parent.id)) return;
        }
        queueReadAheadRef.current(mirror.id, { delay: EVENT_REFRESH_DELAY_MS, first: type === 'user-input' });
      }
    });

    return () => {
      unsubscribe?.();
      flush();
      flushStreamRef.current = () => {};
    };
  }, [enabled, schedule]);

  // A missed event must not leave a run looking stuck.
  const anyRunning = watched.some((thread) => thread.status === 'running');
  React.useEffect(() => {
    if (!enabled || !anyRunning) return undefined;
    const tick = () => {
      if (document.hidden) return;
      const now = Date.now();
      const transcripts = useOrionStore.getState().transcripts;
      for (const thread of watchedRef.current) {
        if (thread.status !== 'running') continue;
        const hasRunningAside = Boolean(
          transcripts[thread.id]?.btwExchanges?.some((aside) => aside.status === 'running')
        );
        // Skip one 8 s safety poll while live turnEvents are flowing smoothly,
        // unless a /btw aside is running or LIVE_STREAM_RECONCILE_MS elapsed.
        if (
          !hasRunningAside &&
          hasFreshContiguousStream(thread.id, now, LIVE_STREAM_POLL_QUIET_MS) &&
          now - (lastFetchedAtRef.current.get(thread.id) ?? 0) < LIVE_STREAM_RECONCILE_MS
        ) {
          continue;
        }
        schedule(thread.id);
      }
    };
    const timer = window.setInterval(tick, RUNNING_POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [anyRunning, enabled, schedule]);

  // --- Reading ahead ---------------------------------------------------
  // Only open mirrors are fetched (above); the rest have just the listing's
  // status and summary, over the transcript stored when they were last open.
  // Opening one would show that old copy (a run long finished still working)
  // until the fetch lands. So a mirror the user is likely to open next has its
  // copy read ahead, into the transcript stored here: one that finished there,
  // or now waits on the user, and one whose row is hovered. A subagent there
  // only while its parent is open (its switcher is on screen).
  openIdsRef.current = openIds;
  const readAheadQueueRef = React.useRef<string[]>([]);
  const readAheadAtRef = React.useRef(new Map<string, number>());
  // When each read ahead ended: a listing asked for before then may be older
  // than its copy.
  const readAheadDoneAtRef = React.useRef(new Map<string, number>());
  const readAheadTimersRef = React.useRef(new Map<string, number>());
  // Read ahead while a listing skipped them: that machine is listed again
  // once they are read, so what the listing had for them isn't lost.
  const relistAfterReadRef = React.useRef(new Set<string>());
  const scheduleListRef = React.useRef<(machineId: string) => void>(() => {});
  const pumpReadAhead = React.useCallback(() => {
    const queue = readAheadQueueRef.current;
    if (!enabledRef.current) {
      queue.length = 0;
      return;
    }
    // One at a time, and never alongside a fetch for a thread on screen.
    if (readingAheadRef.current.size > 0) return;
    if ([...inflightRef.current].some((id) => !readingAheadRef.current.has(id))) return;
    while (queue.length > 0) {
      const threadId = queue.shift()!;
      const thread = useOrionStore.getState().threads.find((candidate) => candidate.id === threadId);
      const machineId = thread?.remote?.threadId ? thread.remote.machineId : null;
      // Open ones are kept current already; an unreachable machine waits for
      // the next change.
      if (!machineId || openIdsRef.current.has(threadId) || inflightRef.current.has(threadId)) continue;
      if (machinesRef.current.find((machine) => machine.id === machineId)?.status !== 'connected') continue;
      readingAheadRef.current.add(threadId);
      readAheadAtRef.current.set(threadId, Date.now());
      void refreshRef.current(threadId).finally(() => {
        readAheadDoneAtRef.current.set(threadId, Date.now());
        readingAheadRef.current.delete(threadId);
        if (relistAfterReadRef.current.delete(threadId) && enabledRef.current) scheduleListRef.current(machineId);
        pumpReadAheadRef.current();
      });
      return;
    }
  }, []);
  pumpReadAheadRef.current = pumpReadAhead;
  const queueReadAhead = React.useCallback(
    (threadId: string, options: { delay?: number; first?: boolean } = {}) => {
      if (!enabledRef.current || openIdsRef.current.has(threadId) || startedAtRef.current.has(threadId)) return;
      const enqueue = () => {
        const queue = readAheadQueueRef.current;
        if (queue.includes(threadId)) return;
        if (options.first) queue.unshift(threadId);
        else queue.push(threadId);
        pumpReadAhead();
      };
      if (!options.delay) {
        enqueue();
        return;
      }
      const timers = readAheadTimersRef.current;
      if (timers.has(threadId)) return;
      timers.set(
        threadId,
        window.setTimeout(() => {
          timers.delete(threadId);
          enqueue();
        }, options.delay)
      );
    },
    [pumpReadAhead]
  );
  queueReadAheadRef.current = queueReadAhead;

  // A mirror that finished there or now waits on the user (its listing, or a
  // copy read, says so). The shells as they are when this starts are the
  // baseline: only changes from there on are read ahead.
  React.useEffect(() => {
    if (!enabled) return undefined;
    const seen = new Map<string, string>();
    let seeded = false;
    const consider = (threads: Thread[]) => {
      if (!allThreadsLoaded()) return;
      const picked = remoteThreadsToReadAhead(threads, seen, seeded, openIdsRef.current, READ_AHEAD_BURST);
      seeded = true;
      for (const thread of picked) queueReadAhead(thread.id, { first: remoteThreadWaitsOnUser(thread) });
    };
    const stopWaiting = onAllThreadsLoaded(() => consider(useOrionStore.getState().threads));
    const unsubscribe = useOrionStore.subscribe((state, previous) => {
      if (state.threads !== previous.threads) consider(state.threads);
    });
    return () => {
      stopWaiting();
      unsubscribe();
    };
  }, [enabled, queueReadAhead]);

  // --- Machine thread lists --------------------------------------------
  const listTimersRef = React.useRef(new Map<string, number>());
  const lastListedRef = React.useRef(new Map<string, number>());
  const listingRef = React.useRef(new Set<string>());
  const relistAfterListRef = React.useRef(new Set<string>());
  const listMachineRef = React.useRef<(machineId: string) => Promise<void>>(async () => {});
  listMachineRef.current = async (machineId: string) => {
    const machine = machines.find((candidate) => candidate.id === machineId);
    if (!enabledRef.current || !machine || !window.orion?.remoteListThreads) return;
    if (listingRef.current.has(machineId)) return;
    listingRef.current.add(machineId);
    // Failed or not, the next listing waits its turn (no tight retry loop).
    lastListedRef.current.set(machineId, Date.now());
    try {
      const listedFrom = Date.now();
      const result = await window.orion.remoteListThreads({ machineId });
      if (!result?.ok || !Array.isArray(result.threads) || !enabledRef.current) return;
      // Being read ahead, or read ahead after this listing was asked for:
      // their copy may be newer than the listing, so it leaves them, and that
      // machine is listed again once they are read.
      const readingAhead: string[] = [...readingAheadRef.current];
      for (const threadId of readingAhead) relistAfterReadRef.current.add(threadId);
      let relistNow = false;
      for (const [threadId, doneAt] of readAheadDoneAtRef.current) {
        if (doneAt < listedFrom || readingAheadRef.current.has(threadId)) continue;
        readingAhead.push(threadId);
        relistNow = true;
      }
      if (relistNow) relistAfterListRef.current.add(machineId);
      useOrionStore.getState().syncRemoteMachineThreads({ id: machine.id, name: machine.name }, result.threads, {
        // Kept current one by one, or just started here (the listing may
        // predate the turn): left alone.
        // Being read ahead: that copy is applied as it lands, so the listing
        // must not apply an older or newer state under it (listed again
        // after it, below).
        skip: new Set([
          ...watchedRef.current.map((thread) => thread.id),
          ...startedAtRef.current.keys(),
          ...stoppingRef.current,
          ...readingAhead,
        ]),
        dismissed: readDismissedRemoteThreads(machineId),
      });
    } catch {
      // Unreachable for now: its next event or the poll tries again.
    } finally {
      listingRef.current.delete(machineId);
      if (relistAfterListRef.current.delete(machineId)) scheduleListRef.current(machineId);
    }
  };
  const scheduleList = React.useCallback((machineId: string) => {
    if (!enabledRef.current || listTimersRef.current.has(machineId)) return;
    const since = Date.now() - (lastListedRef.current.get(machineId) ?? 0);
    listTimersRef.current.set(
      machineId,
      window.setTimeout(() => {
        listTimersRef.current.delete(machineId);
        void listMachineRef.current(machineId);
      }, Math.max(0, LIST_MIN_INTERVAL_MS - since))
    );
  }, []);
  scheduleListRef.current = scheduleList;

  // List a machine as soon as it is connected, and on a slow poll.
  React.useEffect(() => {
    if (!enabled || !connectedKey) return undefined;
    const ids = connectedKey.split('|');
    for (const machineId of ids) scheduleList(machineId);
    const tick = () => {
      if (document.hidden) return;
      for (const machineId of ids) scheduleList(machineId);
    };
    const timer = window.setInterval(tick, LIST_POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [connectedKey, enabled, scheduleList]);

  // Keep every paired machine connected while remote control is on (an
  // offline one is tried again now and then).
  const pairedKey = machines
    .map((machine) => `${machine.id}:${machine.status}`)
    .sort()
    .join('|');
  React.useEffect(() => {
    if (!enabled) return undefined;
    const connectAll = () => {
      if (document.hidden) return;
      for (const machine of machines) {
        if (machine.status === 'offline' || machine.status === 'error') connectThrottled(machine.id);
      }
    };
    connectAll();
    const timer = window.setInterval(connectAll, RECONNECT_MS);
    document.addEventListener('visibilitychange', connectAll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', connectAll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, pairedKey]);

  // Turned off: nothing waits to be read ahead.
  React.useEffect(() => {
    if (enabled) return;
    readAheadQueueRef.current.length = 0;
    for (const timer of readAheadTimersRef.current.values()) window.clearTimeout(timer);
    readAheadTimersRef.current.clear();
  }, [enabled]);

  React.useEffect(
    () => () => {
      readAheadQueueRef.current.length = 0;
      for (const timer of timersRef.current.values()) window.clearTimeout(timer);
      timersRef.current.clear();
      for (const timer of listTimersRef.current.values()) window.clearTimeout(timer);
      listTimersRef.current.clear();
      for (const timer of readAheadTimersRef.current.values()) window.clearTimeout(timer);
      readAheadTimersRef.current.clear();
    },
    []
  );

  return React.useMemo(
    () => ({
      listMachine: (machineId: string) => listMachineRef.current(machineId),
      markStarted: (threadId: string) => {
        stoppingRef.current.delete(threadId);
        startedAtRef.current.set(threadId, Date.now());
        schedule(threadId, STARTING_POLL_MS);
      },
      clearStarted: (threadId: string) => {
        startedAtRef.current.delete(threadId);
        endedRef.current.delete(threadId);
      },
      markStopping: (threadId: string) => {
        stoppingRef.current.add(threadId);
        startedAtRef.current.delete(threadId);
        endedRef.current.delete(threadId);
        liveRef.current.delete(threadId);
        liveStreamLastEventAtRef.current.delete(threadId);
        const timer = timersRef.current.get(threadId);
        if (timer !== undefined) {
          window.clearTimeout(timer);
          timersRef.current.delete(threadId);
        }
      },
      clearStopping: (threadId: string) => {
        stoppingRef.current.delete(threadId);
      },
      refreshSoon: (threadId: string, options?: { force?: boolean; immediate?: boolean }) => {
        if (options?.force) versionsRef.current.delete(threadId);
        if (options?.immediate && inflightRef.current.has(threadId)) {
          immediateAgainRef.current.add(threadId);
        }
        schedule(threadId, options?.immediate ? 0 : EVENT_REFRESH_DELAY_MS);
      },
      readAhead: (threadId: string) => {
        // Read a moment ago (or reading now): that copy is current enough.
        if (Date.now() - (readAheadAtRef.current.get(threadId) ?? 0) < READ_AHEAD_FRESH_MS) return;
        queueReadAhead(threadId, { first: true });
      },
    }),
    [queueReadAhead, schedule]
  );
};
