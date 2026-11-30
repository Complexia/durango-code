import type { AgentActivity, BtwExchange, Message, OrionSliceCreator, OrionState } from './types';
import { mapMessage, SUMMARY_MESSAGE_FIELDS } from './defaults';
import { transcriptChange } from './persistence';

export type TranscriptSlice = Pick<
  OrionState,
  | 'transcripts'
  | 'addMessageToThread'
  | 'appendToThreadMessage'
  | 'updateThreadMessage'
  | 'updateThreadTranscript'
  | 'addActivityToThreadMessage'
  | 'completeInProgressPlanEntries'
  | 'addBtwExchange'
  | 'appendToBtwExchange'
  | 'updateBtwExchange'
  | 'removeBtwExchange'
>;

export const createTranscriptSlice: OrionSliceCreator<TranscriptSlice> = (set) => ({
  transcripts: {},

  addMessageToThread: (threadId, message) => {
    const msg: Message = {
      ...message,
      id: message.id ?? crypto.randomUUID(),
      ts: new Date().toISOString(),
    };
    set((state) =>
      transcriptChange(
        state,
        threadId,
        (transcript) => ({ ...transcript, messages: [...transcript.messages, msg] }),
        {
          // New activity puts a thread back in Recent agents even if it was
          // removed — except subagent children, which render nested under
          // their parent and never as top-level Recent rows, and threads an
          // agent on another machine started here (that agent's subagents).
          shellPatch: (thread) => ({
            hiddenFromRecent: thread.parentThreadId || thread.spawnedBy ? thread.hiddenFromRecent : false,
          }),
        }
      )
    );
    return msg.id;
  },

  appendToThreadMessage: (threadId, messageId, chunk) => {
    if (!chunk) return;
    set((state) =>
      transcriptChange(
        state,
        threadId,
        (transcript) =>
          mapMessage(transcript, messageId, (message) => ({ ...message, content: `${message.content}${chunk}` })),
        // Streamed text changes nothing the shell shows.
        { summary: false }
      )
    );
  },

  updateThreadMessage: (threadId, messageId, updates) =>
    set((state) =>
      transcriptChange(
        state,
        threadId,
        (transcript) => mapMessage(transcript, messageId, (message) => ({ ...message, ...updates })),
        { summary: Object.keys(updates).some((key) => SUMMARY_MESSAGE_FIELDS.has(key)) }
      )
    ),

  updateThreadTranscript: (threadId, recipe) => set((state) => transcriptChange(state, threadId, recipe)),

  addActivityToThreadMessage: (threadId, messageId, activity) =>
    set((state) => {
      const { detailDelta, ...activityFields } = activity;
      const nextActivity: AgentActivity = {
        ...activityFields,
        ...(detailDelta ? { detail: `${activity.detail ?? ''}${detailDelta}` } : {}),
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
      };
      // Providers re-emit a keyed step as it progresses, and an update can
      // omit a field it reported earlier (a tool's input is only in the
      // call, its output only in the result). An explicit undefined must
      // not erase what the row already knows.
      const patch = Object.fromEntries(
        Object.entries(activityFields).filter(([, value]) => value !== undefined)
      ) as Partial<AgentActivity>;

      return transcriptChange(
        state,
        threadId,
        (transcript) =>
          mapMessage(transcript, messageId, (message) => {
            const existingActivities = message.activities ?? [];
            const existingIndex = activity.key
              ? existingActivities.findIndex((existing) => existing.key === activity.key)
              : -1;

            if (existingIndex >= 0) {
              return {
                ...message,
                activities: existingActivities.map((existing, index) =>
                  index === existingIndex
                    ? {
                        ...existing,
                        ...patch,
                        ...(detailDelta ? { detail: `${existing.detail ?? ''}${detailDelta}` } : {}),
                        ts: nextActivity.ts,
                        contentOffset: existing.contentOffset,
                      }
                    : existing
                ),
              };
            }

            return {
              ...message,
              activities: [...existingActivities, { ...nextActivity, contentOffset: message.content.length }],
            };
          }),
        // Tool activity changes nothing the shell shows.
        { summary: false }
      );
    }),

  completeInProgressPlanEntries: (threadId, messageId) =>
    set((state) =>
      transcriptChange(
        state,
        threadId,
        (transcript) =>
          mapMessage(transcript, messageId, (message) => {
            if (!message.activities?.length) return message;
            let changed = false;
            const activities = message.activities.map((activity) => {
              if (activity.type !== 'plan' || !activity.plan?.some((entry) => entry.status === 'in_progress')) {
                return activity;
              }
              changed = true;
              const plan = activity.plan.map((entry) =>
                entry.status === 'in_progress' ? { ...entry, status: 'completed' as const } : entry
              );
              const completed = plan.filter((entry) => entry.status === 'completed').length;
              const skipped = plan.filter((entry) => entry.status === 'skipped').length;
              const failed = plan.filter((entry) => entry.status === 'failed').length;
              const allSettled = plan.length > 0 && completed + skipped + failed === plan.length;
              const parts = [`${completed}/${plan.length}`];
              if (failed > 0) parts.push(`${failed} failed`);
              if (skipped > 0) parts.push(`${skipped} skipped`);
              return {
                ...activity,
                plan,
                ...(allSettled ? { status: (failed > 0 ? 'error' : 'done') as 'error' | 'done' } : {}),
                title: `Tasks (${parts.join(' · ')})`,
              };
            });
            return changed ? { ...message, activities } : message;
          }),
        { summary: false }
      )
    ),

  addBtwExchange: (threadId, question) => {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    set((state) =>
      transcriptChange(
        state,
        threadId,
        (transcript) => {
          const anchorMessage = transcript.messages.at(-1);
          const afterMessageId = anchorMessage?.id;
          const exchange: BtwExchange = {
            id,
            question,
            answer: '',
            status: 'running',
            createdAt,
            ...(afterMessageId ? { afterMessageId } : {}),
            ...(anchorMessage?.kind === 'agent-run' ? { contentOffset: anchorMessage.content.length } : {}),
          };
          return { ...transcript, btwExchanges: [...(transcript.btwExchanges ?? []), exchange] };
        },
        { summary: false }
      )
    );
    return id;
  },

  appendToBtwExchange: (threadId, exchangeId, chunk) => {
    if (!chunk) return;
    set((state) =>
      transcriptChange(
        state,
        threadId,
        (transcript) => ({
          ...transcript,
          btwExchanges: (transcript.btwExchanges ?? []).map((exchange) =>
            exchange.id === exchangeId ? { ...exchange, answer: `${exchange.answer}${chunk}` } : exchange
          ),
        }),
        { summary: false }
      )
    );
  },

  updateBtwExchange: (threadId, exchangeId, updates) =>
    set((state) =>
      transcriptChange(
        state,
        threadId,
        (transcript) => ({
          ...transcript,
          btwExchanges: (transcript.btwExchanges ?? []).map((exchange) =>
            exchange.id === exchangeId ? { ...exchange, ...updates } : exchange
          ),
        }),
        { summary: false }
      )
    ),

  removeBtwExchange: (threadId, exchangeId) =>
    set((state) =>
      transcriptChange(
        state,
        threadId,
        (transcript) => ({
          ...transcript,
          btwExchanges: (transcript.btwExchanges ?? []).filter((e) => e.id !== exchangeId),
        }),
        { summary: false }
      )
    ),
});
