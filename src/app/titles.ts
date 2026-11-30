export const isDefaultTitle = (title: string) =>
  /^Thread \d{1,2}:\d{2}/i.test(title) || /^New thread$/i.test(title.trim());

export const getGoalTitleSeed = (
  thread: { title: string; summary: { messageCount: number } },
  goalAction: { action: 'set' | 'resume'; objective?: string }
): string | null => {
  if (goalAction.action !== 'set' || !goalAction.objective) return null;
  if (thread.summary.messageCount > 0 || !isDefaultTitle(thread.title)) return null;
  return goalAction.objective;
};

export const isPlausibleTitle = (title: string) => {
  if (!title) return false;
  const s = title.trim();
  if (s.length < 3 || s.length > 80) return false;
  if (/^\s*[{[]/.test(s)) return false;
  if (/"type"\s*:/i.test(s) || /"data"\s*:/i.test(s)) return false;
  if (/\btype["\s]*:["\s]*thought\b/i.test(s)) return false;
  // Don't let defaults or raw protocol leak in
  if (/^thread\s+\d{1,2}:\d{2}/i.test(s)) return false;
  return true;
};

export const deriveTitle = (prompt: string): string => {
  let t = prompt.trim().replace(/\s+/g, ' ');
  // First line or first sentence
  t = t.split(/[\n.!?]\s/)[0] || t;
  // Strip polite prefixes
  t = t.replace(/^(please\s+|can you\s+|could you\s+|i want (you )?to\s+|i need (you )?to\s+|help me\s+|let's\s+|pls\s+)/i, '');
  t = t.trim();
  const MAX = 58;
  if (t.length > MAX) {
    t = t.slice(0, MAX).trim();
    const lastSpace = t.lastIndexOf(' ');
    if (lastSpace > 18) t = t.slice(0, lastSpace);
    t = t.replace(/[,:;\s]+$/g, '') + '…';
  }
  // Basic title casing
  t = t.replace(/\b\w/g, (c) => c.toUpperCase());
  t = t.replace(/[,:;.\s…]+$/g, '').trim();
  return t || 'New thread';
};

export const isExactDefaultTitle = (title: string) =>
  /^Thread \d{1,2}:\d{2}(?:\s*[AP]M)?$/i.test(title.trim()) || /^New thread$/i.test(title.trim());

export const cleanThreadTitle = (raw: string): string =>
  String(raw ?? '')
    .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '')
    .trim()
    .split(/[\n\r]/)[0]
    .trim();

export type NativeSessionTitleDecision =
  | { action: 'apply'; title: string; consumePending: true }
  | { action: 'ignore'; consumePending: boolean };

/**
 * Decides whether a provider-native session title (`session_info_update`) should
 * update a thread and whether its pending-title record should be consumed.
 *
 * - Compares strictly against `expectedTitle` when present (so manual renames
 *   like `Thread 09:22 incident report` are never overwritten).
 * - Without `expectedTitle`, only exact default titles (`Thread 09:22 PM`,
 *   `New thread`) may be replaced.
 * - Retains the pending record when an incoming title is implausible (e.g. `OK`)
 *   so a later valid native title or deferred fallback can still run.
 */
export const decideNativeSessionTitle = (
  currentTitle: string | undefined,
  expectedTitle: string | undefined,
  incomingTitle: string
): NativeSessionTitleDecision => {
  if (currentTitle === undefined) return { action: 'ignore', consumePending: true };
  const matchesUnedited =
    expectedTitle !== undefined ? currentTitle === expectedTitle : isExactDefaultTitle(currentTitle);
  if (!matchesUnedited) {
    // The user manually renamed the thread; consume the pending record so
    // neither later native titles nor the deferred fallback overwrite it.
    return { action: 'ignore', consumePending: true };
  }
  const cleaned = cleanThreadTitle(incomingTitle);
  if (!isPlausibleTitle(cleaned)) {
    // Reject implausible titles without consuming the pending record.
    return { action: 'ignore', consumePending: false };
  }
  return { action: 'apply', title: cleaned, consumePending: true };
};

export const shouldApplyNativeSessionTitle = (
  currentTitle: string | undefined,
  expectedTitle: string | undefined,
  incomingTitle: string
): string | null => {
  const decision = decideNativeSessionTitle(currentTitle, expectedTitle, incomingTitle);
  return decision.action === 'apply' ? decision.title : null;
};

export const tryGenerateBetterTitle = async (
  threadId: string,
  prompt: string,
  turn: { modelId: string | null; reasoningEffort: string | null },
  projectPath: string,
  update: (id: string, updates: { title: string }) => void,
  expectedTitle: string,
  getCurrentTitle: (id: string) => string | undefined
) => {
  if (!window.orion?.generateThreadTitle || !turn.modelId) return;
  try {
    const title = await window.orion.generateThreadTitle({
      threadId,
      prompt,
      modelId: turn.modelId,
      reasoningEffort: turn.reasoningEffort,
      projectPath,
    });
    if (title && typeof title === 'string') {
      const cleaned = cleanThreadTitle(title);
      if (isPlausibleTitle(cleaned) && getCurrentTitle(threadId) === expectedTitle) {
        update(threadId, { title: cleaned });
      }
      // If the title is no longer the heuristic we started with, the user
      // renamed it while generation was pending, so preserve their choice.
    }
  } catch {
    // ignore failures, heuristic title remains
  }
};
