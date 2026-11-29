import { collectAntigravityCleanupTargets } from '../antigravity-storage-helpers.js';
import { useOrionStore } from '../store';
import { confirmDialogWithChoice } from './ConfirmDialog';

export type DeleteThreadConfirmResult = {
  confirmed: boolean;
  deleteAntigravitySession: boolean;
  cleanSessionIds: string[];
};

/**
 * Prompts to confirm deleting `threadId` (and any spawned child threads).
 * When the deleted subtree owns a local Antigravity session not shared by any
 * other active thread, includes an opt-in checkbox (pre-ticked only if the
 * user enabled thread-delete sync in Settings) to also clean it via
 * `agy conversations clean`.
 */
export const confirmDeleteThreadDialog = async (threadId: string): Promise<DeleteThreadConfirmResult> => {
  const state = useOrionStore.getState();
  const threadIds = new Set([threadId]);
  let foundChild = true;
  while (foundChild) {
    foundChild = false;
    for (const candidate of state.threads) {
      if (candidate.parentThreadId && threadIds.has(candidate.parentThreadId) && !threadIds.has(candidate.id)) {
        threadIds.add(candidate.id);
        foundChild = true;
      }
    }
  }

  const removedThreads = state.threads.filter((candidate) => threadIds.has(candidate.id));
  const remainingThreads = state.threads.filter((candidate) => !threadIds.has(candidate.id));
  const { cleanableSessionIds, skippedSharedSessionIds } = collectAntigravityCleanupTargets(
    removedThreads,
    remainingThreads
  );

  const defaultSyncDelete =
    state.providerSettings?.antigravity?.options?.antigravitySyncDeleteOnThreadDelete === true;

  const hasCleanable = cleanableSessionIds.length > 0;
  const hasSharedOnly = !hasCleanable && skippedSharedSessionIds.length > 0;

  const description = hasSharedOnly
    ? 'This permanently removes the thread and its conversation.\n\nAnother active thread still uses the same Antigravity session, so local Antigravity storage will be kept.'
    : 'This permanently removes the thread and its conversation.';

  const result = await confirmDialogWithChoice({
    title: 'Delete this thread?',
    description,
    ...(hasCleanable
      ? {
          checkbox: {
            label:
              cleanableSessionIds.length === 1
                ? 'Also delete local Antigravity conversation'
                : `Also delete ${cleanableSessionIds.length} local Antigravity conversations`,
            description:
              skippedSharedSessionIds.length > 0
                ? 'Runs `agy conversations clean` for this thread. Sessions shared with other active threads will be kept.'
                : 'Runs `agy conversations clean` to remove this session from local Antigravity storage.',
            defaultChecked: defaultSyncDelete,
            testId: 'delete-thread-antigravity-checkbox',
          },
        }
      : {}),
    confirmLabel: 'Delete',
    tone: 'danger',
  });

  const shouldClean = result.confirmed && hasCleanable && result.checked;
  return {
    confirmed: result.confirmed,
    deleteAntigravitySession: shouldClean,
    cleanSessionIds: shouldClean ? [...cleanableSessionIds] : [],
  };
};
