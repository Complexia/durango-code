import type { ActionCompletion, Thread } from '../store';
import type { InitialAgentActivity } from '../subagent-reports.js';

// Keep acknowledgements out of the editable follow-up queue, including when
// Claude hands back notices it never read. Batch them into one wake-up.
export function appendActionCompletions(thread: Pick<Thread, 'pendingActionCompletions'>, completions: ActionCompletion[]) {
  return { pendingActionCompletions: [...(thread.pendingActionCompletions ?? []), ...completions] };
}

export function actionCompletionTurn(completions: ActionCompletion[]) {
  return {
    prompt: completions.map(({ text }) => text).join('\n\n'),
    options: {
      omitUserMessage: true,
      continuation: true,
      preserveRemoteHop: true,
      actionCompletions: completions,
      initialStatusText: 'Continuing after the action was completed.',
      initialActivities: completions.map(({ title, text }, index): InitialAgentActivity => ({
        key: `action-completed-${index}`,
        type: 'tool',
        title,
        output: text,
        status: 'done',
      })),
    },
  };
}

// The host keeps this batch through preflight. Stop clears it, and a second
// action can finish while the first turn is loading its transcript.
export async function deliverActionCompletions(
  batch: ActionCompletion[],
  current: () => ActionCompletion[] | undefined,
  start: (prompt: string, options: ReturnType<typeof actionCompletionTurn>['options'] & {
    shouldCancel: () => boolean;
  }) => Promise<{ ok: boolean; error?: string }>,
  acknowledge: (remaining: ActionCompletion[] | undefined) => void,
  retry: (error: string) => void
) {
  const shouldCancel = () => current()?.[0] !== batch[0];
  if (!batch.length || shouldCancel()) return;
  const { prompt, options } = actionCompletionTurn(batch);
  try {
    const result = await start(prompt, { ...options, shouldCancel });
    if (shouldCancel()) return;
    if (!result.ok) {
      retry(result.error || 'The agent turn could not start.');
      return;
    }
    const remaining = current()?.slice(batch.length);
    acknowledge(remaining?.length ? remaining : undefined);
  } catch (error) {
    if (!shouldCancel()) retry(error instanceof Error ? error.message : String(error));
  }
}
