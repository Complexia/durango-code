import type { AgentActivity, BtwExchange, Message, OrionSliceCreator, OrionState } from './types';
import { mapMessage, SUMMARY_MESSAGE_FIELDS } from './defaults';
import { transcriptChange } from './persistence';
import {
  appendBoundedActivityDetail,
  clampActivityDetailTail,
  MAX_ACTIVITY_DETAIL_CHARS,
} from '../app/activityBuffer';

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
      const nowIso = new Date().toISOString();

      return transcriptChange(
        state,
        threadId,
        (transcript) =>
          mapMessage(transcript, messageId, (message) => {
            const existingActivities = message.activities ?? [];
            let existingIndex = -1;
            if (activity.key) {
              // Live tool steps are appended at the tail; reverse-scan for O(1) hit.
              for (let i = existingActivities.length - 1; i >= 0; i -= 1) {
                if (existingActivities[i].key === activity.key) {
                  existingIndex = i;
                  break;
                }
              }
            }

            if (existingIndex >= 0) {
              const existing = existingActivities[existingIndex];
              // Providers re-emit a keyed step as it progresses, and an update can
              // omit a field it reported earlier (a tool's input is only in the
              // call, its output only in the result). An explicit undefined must
              // not erase what the row already knows.
              const updated: AgentActivity = { ...existing };
              for (const [fieldKey, value] of Object.entries(activityFields)) {
                if (value !== undefined) {
                  (updated as unknown as Record<string, unknown>)[fieldKey] = value;
                }
              }
              if (detailDelta) {
                updated.detail = appendBoundedActivityDetail(
                  activityFields.detail !== undefined ? activityFields.detail : existing.detail,
                  detailDelta
                );
              } else if (
                updated.type === 'thought' &&
                typeof updated.detail === 'string' &&
                updated.detail.length > MAX_ACTIVITY_DETAIL_CHARS
              ) {
                updated.detail = clampActivityDetailTail(updated.detail);
              }
              updated.ts = nowIso;
              updated.contentOffset = existing.contentOffset;
              const nextActivities = existingActivities.slice();
              nextActivities[existingIndex] = updated;
              return { ...message, activities: nextActivities };
            }

            const initialDetail = detailDelta
              ? appendBoundedActivityDetail(activity.detail, detailDelta)
              : activityFields.type === 'thought' &&
                  typeof activityFields.detail === 'string' &&
                  activityFields.detail.length > MAX_ACTIVITY_DETAIL_CHARS
                ? clampActivityDetailTail(activityFields.detail)
                : activityFields.detail;
            const nextActivity: AgentActivity = {
              ...activityFields,
              ...(initialDetail !== undefined ? { detail: initialDetail } : {}),
              id: crypto.randomUUID(),
              ts: nowIso,
              contentOffset: message.content.length,
            };
            return {
              ...message,
              activities: [...existingActivities, nextActivity],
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
            ...(anchorMessage?.kind === 'agent-run' ? { contentOffset: anchorMessage.content.length, activityCount: anchorMessage.activities?.length ?? 0 } : {}),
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
        (transcript) => {
          const exchanges = transcript.btwExchanges;
          if (!exchanges?.length) return transcript;
          const idx = exchanges.findIndex((exchange) => exchange.id === exchangeId);
          if (idx === -1) return transcript;
          const next = exchanges.slice();
          next[idx] = { ...exchanges[idx], answer: `${exchanges[idx].answer}${chunk}` };
          return { ...transcript, btwExchanges: next };
        },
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
