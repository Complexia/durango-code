import { useCallback, useRef } from 'react';
import { toast } from 'sonner';
import {
  useOrionStore,
  findProjectById,
  type LinkedBoardTask,
  type Thread,
} from '../../store';
import { linkedTaskFromBoardTask } from '../promptContext';
import { isDefaultTitle } from '../titles';

export interface UseBoardTasksParams {
  updateThread: (threadId: string, patch: Partial<Thread>) => void;
}

export function useBoardTasks({ updateThread }: UseBoardTasksParams) {
  const linkedTaskRefreshesRef = useRef(new Map<string, Promise<void>>());
  const linkedTaskUnlinksRef = useRef(new Map<string, Promise<boolean>>());

  // Replace one card in place, keeping its position in the list.
  const updateLinkedTask = useCallback(
    (threadId: string, taskId: string, next: LinkedBoardTask) => {
      const thread = useOrionStore.getState().threads.find((t) => t.id === threadId);
      const linkedTasks = thread?.linkedTasks;
      if (!linkedTasks?.some((task) => task.id === taskId)) return;
      updateThread(threadId, {
        linkedTasks: linkedTasks.map((task) => (task.id === taskId ? next : task)),
      });
    },
    [updateThread]
  );

  // Forget one card locally (the web side unlinked or deleted it, or the user
  // unlinked it here). `undefined` rather than an empty array once the last one
  // goes, so a thread that never linked anything looks the same as one that
  // unlinked everything.
  const dropLinkedTask = useCallback(
    (threadId: string, taskId: string) => {
      const thread = useOrionStore.getState().threads.find((t) => t.id === threadId);
      const remaining = (thread?.linkedTasks ?? []).filter((task) => task.id !== taskId);
      if (remaining.length === (thread?.linkedTasks?.length ?? 0)) return;
      updateThread(threadId, {
        linkedTasks: remaining.length > 0 ? remaining : undefined,
      });
    },
    [updateThread]
  );

  // Rename a linked card's id in place (legacy board id → Durango Tasks id).
  const migrateLinkedTaskId = useCallback(
    (threadId: string, fromId: string, toId: string) => {
      const thread = useOrionStore.getState().threads.find((t) => t.id === threadId);
      const linkedTasks = thread?.linkedTasks;
      if (!linkedTasks?.some((task) => task.id === fromId)) return;
      updateThread(threadId, {
        linkedTasks: linkedTasks.some((task) => task.id === toId)
          ? linkedTasks.filter((task) => task.id !== fromId)
          : linkedTasks.map((task) => (task.id === fromId ? { ...task, id: toId } : task)),
      });
    },
    [updateThread]
  );

  // Push a status to the thread's injected cards by default, or just `taskIds`
  // when the action targets one chip (e.g. "mark done"). Pending cards have
  // not been sent to the agent and must not inherit the active run's lifecycle.
  const pushLinkedTaskStatus = useCallback(
    (threadId: string, status: 'running' | 'finished' | 'done' | 'error', notes?: string, taskIds?: string[]) => {
      const thread = useOrionStore.getState().threads.find((t) => t.id === threadId);
      const linkedTasks = thread?.linkedTasks ?? [];
      const targets = taskIds
        ? linkedTasks.filter((task) => taskIds.includes(task.id))
        : linkedTasks.filter((task) => task.injected);
      if (targets.length === 0 || !window.orion?.updateBoardTaskThreadStatus) return;
      const targetIds = new Set(targets.map((task) => task.id));
      updateThread(threadId, {
        linkedTasks: linkedTasks.map((task) => (targetIds.has(task.id) ? { ...task, lastStatus: status } : task)),
      });
      for (const linked of targets) {
        void window.orion
          .updateBoardTaskThreadStatus({
            taskId: linked.id,
            threadId,
            status,
            notes,
          })
          .then((result) => {
            if (result.ok) {
              // Durango Tasks resolves pre-migration board ids but always
              // answers with the task's Durango id: adopt it.
              const nextId = result.task?.id;
              if (nextId && nextId !== linked.id) migrateLinkedTaskId(threadId, linked.id, nextId);
              return;
            }
            if (!result.stale) return;
            // The card was unlinked or relinked on the web — drop our side.
            dropLinkedTask(threadId, linked.id);
          })
          .catch(() => {});
      }
    },
    [dropLinkedTask, migrateLinkedTaskId, updateThread]
  );

  const unlinkTaskFromThread = useCallback(
    async (threadId: string, taskId: string): Promise<boolean> => {
      const thread = useOrionStore.getState().threads.find((t) => t.id === threadId);
      if (!thread?.linkedTasks?.some((task) => task.id === taskId)) return true;

      const key = `${threadId}:${taskId}`;
      const existing = linkedTaskUnlinksRef.current.get(key);
      if (existing) return existing;

      const unlink = (async () => {
        if (!window.orion?.unlinkBoardTask) {
          toast.error('Durango Tasks are unavailable in this build.');
          return false;
        }
        try {
          const result = await window.orion.unlinkBoardTask({
            taskId,
            threadId,
          });
          if (!result.ok && !result.stale) {
            toast.error(result.error ?? 'Could not unlink the task');
            return false;
          }
          dropLinkedTask(threadId, taskId);
          return true;
        } catch (error) {
          toast.error(error instanceof Error ? error.message : 'Could not unlink the task');
          return false;
        }
      })();
      linkedTaskUnlinksRef.current.set(key, unlink);
      try {
        return await unlink;
      } finally {
        if (linkedTaskUnlinksRef.current.get(key) === unlink) {
          linkedTaskUnlinksRef.current.delete(key);
        }
      }
    },
    [dropLinkedTask]
  );

  const markLinkedTaskDone = useCallback(
    (threadId: string, taskId: string) => {
      pushLinkedTaskStatus(threadId, 'done', undefined, [taskId]);
      toast.success('Task moved to Done in Durango Tasks');
    },
    [pushLinkedTaskStatus]
  );

  // Picking a task in the popover links it; picking one that is already linked
  // unlinks it, so the popover doubles as the multi-select list.
  const toggleTaskOnSelectedThread = useCallback(
    async (task: Parameters<typeof linkedTaskFromBoardTask>[0] & { legacyId?: string | null }) => {
      const state = useOrionStore.getState();
      const thread = state.threads.find((t) => t.id === state.selectedThreadId);
      if (!thread) return;
      const linkedTasks = thread.linkedTasks ?? [];
      // Threads linked before the Durango Tasks switch hold the task's old
      // board id (Durango returns it as `legacyId`).
      const alreadyLinked = linkedTasks.find(
        (linked) => linked.id === task.id || (task.legacyId != null && linked.id === task.legacyId)
      );
      if (alreadyLinked) {
        await unlinkTaskFromThread(thread.id, alreadyLinked.id);
        return;
      }
      if (!window.orion?.linkBoardTask) return;
      const project = findProjectById(state, thread.projectId);
      // A fresh, untitled thread adopts the first task's title.
      const adoptTitle = linkedTasks.length === 0 && thread.summary.messageCount === 0 && isDefaultTitle(thread.title);

      const result = await window.orion.linkBoardTask({
        taskId: task.id,
        threadId: thread.id,
        threadTitle: adoptTitle ? task.title : thread.title,
        projectName: project?.name,
      });
      if (!result.ok) {
        toast.error(result.error ?? 'Could not link the task');
        return;
      }
      const linkedTask = linkedTaskFromBoardTask(result.task ?? task);
      // Re-read: the link round-trip is async, so the list may have moved.
      const current = useOrionStore.getState().threads.find((t) => t.id === thread.id)?.linkedTasks ?? [];
      updateThread(thread.id, {
        linkedTasks: current.some((linked) => linked.id === linkedTask.id) ? current : [...current, linkedTask],
        ...(adoptTitle ? { title: task.title } : {}),
      });
      const unavailableCount = linkedTask.attachments?.filter((attachment) => !attachment.path).length ?? 0;
      if (unavailableCount > 0) {
        toast.warning(
          `${unavailableCount} task attachment${unavailableCount === 1 ? '' : 's'} could not be downloaded.`
        );
      }
    },
    [unlinkTaskFromThread, updateThread]
  );

  // Refresh and locally download the linked-task snapshot (and detect web-side
  // unlink or deletion) whenever a thread whose context has not been injected
  // is selected, so the agent gets current text and attachments.
  const refreshLinkedTaskSnapshot = useCallback(
    (threadId: string, linked: LinkedBoardTask): Promise<void> => {
      if (!window.orion?.getBoardTask) return Promise.resolve();

      const key = `${threadId}:${linked.id}`;
      const existing = linkedTaskRefreshesRef.current.get(key);
      if (existing) return existing;

      const refresh = window.orion
        .getBoardTask(linked.id)
        .then((result) => {
          const current = useOrionStore
            .getState()
            .threads.find((thread) => thread.id === threadId)
            ?.linkedTasks?.find((task) => task.id === linked.id);
          if (!current || current.injected) return;

          if (!result.ok) {
            if (result.stale) dropLinkedTask(threadId, linked.id);
            return;
          }

          const fresh = result.task;
          if (!fresh || fresh.linked?.threadId !== threadId) {
            dropLinkedTask(threadId, linked.id);
            return;
          }
          updateLinkedTask(threadId, linked.id, {
            ...linkedTaskFromBoardTask(fresh),
            lastStatus: current.lastStatus,
          });
        })
        .catch(() => {});
      const sharedRefresh = refresh.finally(() => {
        if (linkedTaskRefreshesRef.current.get(key) === sharedRefresh) {
          linkedTaskRefreshesRef.current.delete(key);
        }
      });
      linkedTaskRefreshesRef.current.set(key, sharedRefresh);
      return sharedRefresh;
    },
    [dropLinkedTask, updateLinkedTask]
  );

  const refreshLinkedTasksBeforeDispatch = useCallback(
    async (threadId: string) => {
      const pending = (
        useOrionStore.getState().threads.find((thread) => thread.id === threadId)?.linkedTasks ?? []
      ).filter((task) => !task.injected);
      if (pending.length === 0) return;
      await Promise.all(pending.map((task) => refreshLinkedTaskSnapshot(threadId, task)));
    },
    [refreshLinkedTaskSnapshot]
  );

  return {
    updateLinkedTask,
    dropLinkedTask,
    migrateLinkedTaskId,
    pushLinkedTaskStatus,
    unlinkTaskFromThread,
    markLinkedTaskDone,
    toggleTaskOnSelectedThread,
    refreshLinkedTaskSnapshot,
    refreshLinkedTasksBeforeDispatch,
  };
}
