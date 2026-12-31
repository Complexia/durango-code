export const validQuestionAnswers = (questions, answers) =>
  answers && typeof answers === 'object' && questions.every((question) => {
    const values = answers[question.id];
    return Array.isArray(values) && values.length > 0 &&
      values.every((value) => typeof value === 'string' && value.trim());
  });

const COMPLETED_QUESTIONS_MAX_RUNS = 128;
const COMPLETED_QUESTIONS_TTL_MS = 24 * 60 * 60 * 1000;

// Keep only question data after a run ends, never its driver or transport.
export const createCompletedCodexQuestions = () => {
  const runs = new Map();
  const retainedAt = new Map();
  const sending = new Set();
  const prune = (now = Date.now()) => {
    for (const [runId, at] of retainedAt) {
      if (now - at > COMPLETED_QUESTIONS_TTL_MS) {
        runs.delete(runId);
        retainedAt.delete(runId);
      }
    }
    while (runs.size > COMPLETED_QUESTIONS_MAX_RUNS) {
      const oldest = runs.keys().next().value;
      runs.delete(oldest);
      retainedAt.delete(oldest);
    }
  };
  const take = (runId, requestId, accept) => {
    const requests = runs.get(runId);
    const request = requests?.find((entry) => entry.requestId === requestId);
    if (!request || !accept(request)) return null;
    const remaining = requests.filter((entry) => entry !== request);
    if (remaining.length) runs.set(runId, remaining);
    else {
      runs.delete(runId);
      retainedAt.delete(runId);
    }
    return request;
  };
  return {
    retain(runId, requests) {
      const pending = requests.filter((request) => request.async);
      if (pending.length) {
        runs.delete(runId);
        runs.set(runId, pending.map((request) => ({ ...request, runId })));
        retainedAt.set(runId, Date.now());
        prune();
      }
    },
    list(threadId) {
      prune();
      return [...runs.values()].flat().filter((request) => threadId === undefined || request.threadId === threadId);
    },
    dismiss(runId, requestId) {
      // Completion can retain a copy while a steer is awaiting its receipt.
      if (sending.has(JSON.stringify([runId, requestId]))) return null;
      return take(runId, requestId, () => true);
    },
    answer(runId, requestId, answers) {
      return take(runId, requestId, (request) => validQuestionAnswers(request.questions, answers));
    },
    async deliver(runId, requestId, answers, text, driver) {
      const key = JSON.stringify([runId, requestId]);
      if (sending.has(key)) return false;
      sending.add(key);
      try {
        // true asks the renderer to send a follow-up; 'delivered' records an
        // accepted native reply without sending it a second time.
        if (this.answer(runId, requestId, answers)) return true;
        const result = await driver?.answerAsyncUserInput?.(requestId, answers, text);
        if (result) {
          this.answer(runId, requestId, answers);
          return result === 'unconfirmed' ? result : 'delivered';
        }
        // Completion may have transferred the question during the RPC.
        return Boolean(this.answer(runId, requestId, answers));
      } finally {
        sending.delete(key);
      }
    },
    clear() {
      runs.clear();
      retainedAt.clear();
    },
  };
};
