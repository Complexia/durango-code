import { isThreadsPersistenceBlocked } from './persistence';
import { adoptRemoteSettings, remoteSettingsOf } from '../app/remoteThreads';
import type { OrionSliceCreator, OrionState, ProviderId, RemoteThreadListing, Thread } from './types';
import {
  listedMirrorSummary,
  NO_PROJECT_ID,
  REMOTE_SETTING_KEYS,
  remoteAttentionPatch,
  remoteListingParentOf,
  remoteListingParentsFirst,
  remoteListingSummary,
  remoteSidebarStatePatch,
  withThreadUpdates,
} from './defaults';

// That machine's thread ids missing from its last listing, per machine: a
// mirror goes only when its thread is missing twice in a row, so one odd
// listing (a host mid-write) can't drop it.
const remoteMissingLastTime = new Map<string, Set<string>>();

export type RemoteMirrorsSlice = Pick<OrionState, 'syncRemoteMachineThreads'>;

export const createRemoteMirrorsSlice: OrionSliceCreator<RemoteMirrorsSlice> = (set, get) => ({
  syncRemoteMachineThreads: (machine, listed, { skip, dismissed }) => {
    // Without the manifest a listing would recreate existing mirrors with
    // fresh local ids. The next listing after recovery reconciles them.
    if (isThreadsPersistenceBlocked()) return;
    const removed: string[] = [];
    set((state) => {
      const mirrors = new Map<string, number>();
      state.threads.forEach((thread, index) => {
        if (thread.remote?.machineId === machine.id && thread.remote.threadId) {
          mirrors.set(thread.remote.threadId, index);
        }
      });
      let threads = state.threads;
      const write = (index: number, next: Thread) => {
        if (threads === state.threads) threads = [...state.threads];
        threads[index] = next;
      };
      const added: Thread[] = [];
      const listedIds = new Set<string>();
      // Started there by an agent here (machine_run_agent): that agent's
      // thread is its parent, so it shows among the thread's subagents
      // and not in the sidebar. Only while that thread is still here.
      const localIds = new Set(state.threads.map((thread) => thread.id));
      const localParentOf = (entry: RemoteThreadListing) =>
        typeof entry.localParentThreadId === 'string' && localIds.has(entry.localParentThreadId)
          ? entry.localParentThreadId
          : undefined;
      // A subagent of a thread there goes under that thread's mirror
      // here (in its subagent switcher, not the sidebar), so parents are
      // handled before their subagents. `mirrorOf`: a thread's mirror
      // here by its id there, those added below included.
      const mirrorOf = new Map<string, Thread>();
      for (const [hostId, index] of mirrors) mirrorOf.set(hostId, state.threads[index]);
      for (const entry of remoteListingParentsFirst(listed)) {
        listedIds.add(entry.id);
        const hostParentId = remoteListingParentOf(entry);
        const parentMirror = hostParentId ? mirrorOf.get(hostParentId) : undefined;
        // Its parent isn't listed here (deleted here, a draft there):
        // neither is it.
        if (hostParentId && !parentMirror) continue;
        const nativeSubagent =
          parentMirror && entry.subagent
            ? {
                id: entry.id,
                providerId: (entry.modelId?.split(':')[0] || 'claude') as ProviderId,
                ...(entry.subagentKind ? { kind: entry.subagentKind } : {}),
              }
            : undefined;
        const index = mirrors.get(entry.id);
        if (index !== undefined) {
          const current = threads[index];
          // Settled, snoozed or pinned there since last seen: the same
          // here, open or not.
          const sidebar = remoteSidebarStatePatch(current, entry);
          const withSidebar = (next: Thread): Thread =>
            sidebar.hostSidebarState
              ? {
                  ...next,
                  ...sidebar.patch,
                  remote: { ...next.remote!, hostSidebarState: sidebar.hostSidebarState },
                }
              : next;
          if (skip.has(current.id)) {
            if (sidebar.hostSidebarState) write(index, withSidebar(current));
            continue;
          }
          const patch: Partial<Thread> = {};
          // A subagent there follows its parent's mirror here (which may
          // have been replaced since: a duplicate dropped after a turn
          // started from here).
          if (parentMirror && current.parentThreadId !== parentMirror.id && parentMirror.id !== current.id) {
            patch.parentThreadId = parentMirror.id;
          }
          const parentThreadId = localParentOf(entry);
          if (!parentMirror && parentThreadId && !current.parentThreadId && parentThreadId !== current.id) {
            patch.parentThreadId = parentThreadId;
          }
          if (nativeSubagent && !current.subagent) patch.subagent = nativeSubagent;
          if (entry.startedByBot && !current.startedByBot) patch.startedByBot = entry.startedByBot;
          if (entry.startedByBotId && !current.startedByBotId) patch.startedByBotId = entry.startedByBotId;
          // A rename here stands until that machine renames it.
          if (
            entry.title &&
            entry.title !== current.title &&
            entry.title !== current.remote?.hostTitle &&
            !/^Thread \d{1,2}:\d{2}/i.test(entry.title)
          ) {
            patch.title = entry.title;
          }
          if (entry.status && entry.status !== current.status) patch.status = entry.status;
          // That machine's summary places the row (and says how long it
          // has worked). A loaded transcript here is only a cache of that
          // machine's: it isn't open (open ones are skipped), so it may
          // be behind, and it is fetched again when the thread opens.
          const summary = listedMirrorSummary(entry, current.summary);
          if (summary) patch.summary = summary;
          // That machine's settings for the thread, unless changed here.
          const hostSettings = remoteSettingsOf({ ...entry.settings, modelId: entry.modelId });
          const adopted = adoptRemoteSettings(current, hostSettings);
          Object.assign(patch, adopted.patch);
          const nextLocalEdits = adopted.localEditedSettings.length > 0 ? adopted.localEditedSettings : undefined;
          const sameKnown =
            JSON.stringify(adopted.hostSettings) === JSON.stringify(current.remote?.hostSettings ?? {}) &&
            JSON.stringify(nextLocalEdits ?? []) === JSON.stringify(current.remote?.localEditedSettings ?? []);
          if (
            current.remote?.machineName !== machine.name ||
            !sameKnown ||
            current.remote?.hostTitle !== entry.title ||
            Object.keys(adopted.patch).length > 0
          ) {
            patch.remote = {
              ...current.remote!,
              machineName: machine.name,
              hostSettings: adopted.hostSettings,
              localEditedSettings: nextLocalEdits,
              ...(entry.title ? { hostTitle: entry.title } : {}),
            };
          }
          // What it waits on the user for there (actions, questions).
          if (Array.isArray(entry.userActions) || typeof entry.waitingOnQuestion === 'boolean' || current.userActions) {
            const attention = remoteAttentionPatch(
              { userActions: current.userActions, remote: patch.remote ?? current.remote },
              entry.userActions,
              entry.waitingOnQuestion === true
            );
            if ('userActions' in attention) patch.userActions = attention.userActions;
            if (attention.remote) patch.remote = attention.remote;
          }
          // A run that ended there wakes and flags the thread here like
          // one that ran here (and it un-snoozes there too: nothing left
          // to apply then).
          if (Object.keys(patch).length > 0 || sidebar.hostSidebarState) {
            write(index, withSidebar(Object.keys(patch).length > 0 ? withThreadUpdates(state, current, patch) : current));
          }
          continue;
        }
        // That machine's untouched drafts stay there; so do threads
        // deleted here. (A subagent there is listed from its start.)
        if ((entry.messageCount === 0 && !parentMirror) || dismissed.has(entry.id)) continue;
        const settings = Object.fromEntries(
          REMOTE_SETTING_KEYS.filter((key) => typeof entry.settings?.[key] === 'string').map((key) => [
            key,
            entry.settings![key],
          ])
        ) as Partial<Thread>;
        const shell = {
          // An older host doesn't list settings; nothing here is sent
          // unless changed here (hostSettings below), and opening the
          // thread brings that machine's values.
          accessMode: 'read-only' as const,
          ...settings,
          id: crypto.randomUUID(),
          projectId: parentMirror?.projectId ?? entry.localProjectId ?? NO_PROJECT_ID,
          title: entry.title || 'Thread',
          status: entry.status ?? 'idle',
          modelId: entry.modelId,
          createdAt: entry.createdAt,
          summary: remoteListingSummary(entry),
          // Filed as it is there; later changes there follow
          // (remoteSidebarStatePatch).
          ...(entry.settledAt ? { settledAt: entry.settledAt } : {}),
          ...(entry.snoozedAt && !entry.settledAt ? { snoozedAt: entry.snoozedAt } : {}),
          ...(entry.pinnedAt ? { pinnedAt: entry.pinnedAt } : {}),
          ...(entry.hiddenFromRecent || parentMirror ? { hiddenFromRecent: true } : {}),
          ...(entry.startedByBot ? { startedByBot: entry.startedByBot } : {}),
          ...(entry.startedByBotId ? { startedByBotId: entry.startedByBotId } : {}),
          ...(parentMirror
            ? { parentThreadId: parentMirror.id }
            : localParentOf(entry)
              ? { parentThreadId: localParentOf(entry) }
              : {}),
          ...(nativeSubagent ? { subagent: nativeSubagent } : {}),
          ...(entry.userActions?.length ? { userActions: entry.userActions } : {}),
          remote: {
            machineId: machine.id,
            machineName: machine.name,
            threadId: entry.id,
            projectId: entry.projectId,
            ...(entry.projectName ? { projectName: entry.projectName } : {}),
            ...(entry.waitingOnQuestion ? { needsInputSince: new Date().toISOString() } : {}),
            ...(entry.title ? { hostTitle: entry.title } : {}),
            ...(() => {
              const { hostSidebarState } = remoteSidebarStatePatch({}, entry);
              return hostSidebarState ? { hostSidebarState } : {};
            })(),
            imported: true,
          },
        } satisfies Thread;
        const mirror = { ...shell, remote: { ...shell.remote, hostSettings: remoteSettingsOf(shell) } };
        added.push(mirror);
        mirrorOf.set(entry.id, mirror);
      }
      // A thread that machine deleted goes here too, unless it is open or
      // running (kept current one by one) or was started from here. An
      // empty listing is more likely a failed read than a machine with
      // no threads left: it removes nothing.
      const missingBefore = remoteMissingLastTime.get(machine.id) ?? new Set<string>();
      const missingNow = new Set<string>();
      if (listedIds.size > 0) {
        for (const [hostId, index] of mirrors) {
          const thread = state.threads[index];
          if (listedIds.has(hostId) || !thread.remote?.imported || skip.has(thread.id)) continue;
          if (missingBefore.has(hostId)) removed.push(thread.id);
          else missingNow.add(hostId);
        }
      }
      if (listedIds.size > 0) remoteMissingLastTime.set(machine.id, missingNow);
      if (threads === state.threads && added.length === 0) return {};
      return { threads: added.length > 0 ? [...threads, ...added] : threads };
    });
    for (const id of removed) get().deleteThread(id);
  },
});
