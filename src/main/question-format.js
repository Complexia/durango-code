// Formats user answers to inline agent question cards (Antigravity elicitation
// / permission-question, Codex requestUserInput) so they are preserved on the
// transcript activity for UI inspection, read_thread, and machine handover.

const MAX_QUESTION_CHARS = 1_000;
const MAX_ANSWER_CHARS = 1_500;

const trimBounded = (value, maxChars) => {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
};

/**
 * Formats answered question/answer pairs as readable `Q: ...\nA: ...` blocks.
 * Secret answers (`question.isSecret === true`) are replaced with `[redacted]`.
 */
export const formatAnsweredQuestions = (questions, answers) => {
  if (!Array.isArray(questions) || questions.length === 0 || !answers || typeof answers !== 'object') {
    return '';
  }
  const blocks = [];
  for (const question of questions) {
    if (!question || typeof question !== 'object') continue;
    const rawValues = answers[question.id];
    const values = Array.isArray(rawValues)
      ? rawValues.map((value) => String(value ?? '').trim()).filter(Boolean)
      : typeof rawValues === 'string' && rawValues.trim()
        ? [rawValues.trim()]
        : [];
    if (values.length === 0) continue;
    const prompt = trimBounded(question.question || question.header || question.id, MAX_QUESTION_CHARS);
    const answerText = question.isSecret
      ? '[redacted]'
      : trimBounded(values.join(', '), MAX_ANSWER_CHARS);
    if (!prompt || !answerText) continue;
    blocks.push(`Q: ${prompt}\nA: ${answerText}`);
  }
  return blocks.join('\n\n');
};
