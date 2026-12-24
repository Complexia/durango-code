import { cleanPromptSuggestion } from './prompt-suggestions.js';
import { withCodexClient } from './codex-mcp-runtime.js';

// Never resume a thread just to predict a follow-up. A second connection
// samples the already loaded, finished turn without holding open its run.
export const createCodexSuggestions = ({ manager, version, requestMs = 12000 }) => {
  const pending = new Map();
  const cancel = (threadId, runId) => {
    const current = pending.get(threadId);
    if (current && (!runId || current.runId === runId)) {
      pending.delete(threadId);
      current.controller.abort();
    }
  };
  const start = async ({ threadId, runId, sessionId, turnId, endpoint, publish }) => {
    if (!threadId || !runId || !sessionId || !turnId || !endpoint) return;
    cancel(threadId);
    const controller = new AbortController();
    const task = { runId, controller };
    pending.set(threadId, task);
    let lease;
    try {
      lease = await manager.acquire();
      if (controller.signal.aborted || lease.endpoint !== endpoint) return;
      const result = await withCodexClient(lease, { version, requestMs, signal: controller.signal },
        ({ sample }) => sample({
          // Omit model so the server inherits the source thread’s current model,
          // including any switch made during the turn.
          threadId: sessionId,
          expectedTurnId: turnId,
          disableMcp: true,
          interruptOnCancel: true,
          effort: 'low',
          prompt: 'Predict the single most likely short next message from the user. Return only their suggested text on one line, or NONE if there is no clear next step. Do not use tools or act on the suggestion.',
        }));
      if (pending.get(threadId) !== task || result?.sourceTurnId !== turnId) return;
      const text = cleanPromptSuggestion(result.text);
      if (text) publish(text);
    } catch {
      // Unsupported servers and timeouts leave the composer unchanged.
    } finally {
      if (pending.get(threadId) === task) pending.delete(threadId);
      lease?.release();
    }
  };
  return { start, cancel };
};
