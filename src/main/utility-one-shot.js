// Hidden utility one-shot text generation policy (thread titles, commit
// messages, approval explanations).
//
// Antigravity (`agy acp`) is excluded from hidden utility one-shots: using the
// interactive agent harness strictly as a stateless, tool-free completion proxy
// sits on the raw-model-proxy boundary and wastes cold-cache quota. Requests
// naming an Antigravity model fall back to a supported non-Antigravity local
// provider, or — when the user has explicitly set `GEMINI_API_KEY` and no
// supported local provider CLI is available — to Google's direct Gemini API.

export const UTILITY_ONE_SHOT_DISALLOWED_PROVIDERS = new Set(['opencode', 'antigravity']);

export const UTILITY_ONE_SHOT_FALLBACK_PREFERENCE = [
  'codex:gpt-6-luna',
  'claude:claude-haiku-5-5',
];

const GEMINI_DIRECT_API_MODEL = 'gemini-2.5-flash';
const GEMINI_DIRECT_TIMEOUT_MS = 30_000;

/** Whether a model is eligible for hidden utility one-shot text generation. */
export const isUtilityOneShotModelAllowed = (model) => {
  if (!model || typeof model !== 'object') return false;
  if (typeof model.id !== 'string' || !model.id) return false;
  if (model.id === 'claude:claude-code-cli') return false;
  if (UTILITY_ONE_SHOT_DISALLOWED_PROVIDERS.has(model.providerId)) return false;
  return true;
};

/**
 * Resolve a model for a hidden utility one-shot turn.
 * - If `requestedModelId` names an allowed, installed model, returns it.
 * - If `requestedModelId` names a disallowed provider (such as Antigravity),
 *   never returns it; instead picks the first available allowed local model
 *   (preferring `UTILITY_ONE_SHOT_FALLBACK_PREFERENCE`), or `null` if none is
 *   installed.
 */
export const resolveUtilityOneShotModel = async (
  models,
  requestedModelId,
  { checkCommandAvailable = async () => true } = {}
) => {
  const list = Array.isArray(models) ? models : [];
  const isInstalled = async (model) => {
    if (!isUtilityOneShotModelAllowed(model)) return false;
    if (model.available === false) return false;
    if (!model.command) return true;
    return Boolean(await Promise.resolve(checkCommandAvailable(model.command)).catch(() => false));
  };

  if (requestedModelId) {
    const requested = list.find((candidate) => candidate?.id === requestedModelId) ?? null;
    if (requested && (await isInstalled(requested))) {
      return { model: requested, fallback: false };
    }
    const isAntigravityRequest =
      requested?.providerId === 'antigravity' ||
      String(requestedModelId).startsWith('antigravity:');
    if (!isAntigravityRequest) {
      return null;
    }
  }

  for (const preferredId of UTILITY_ONE_SHOT_FALLBACK_PREFERENCE) {
    const candidate = list.find((item) => item?.id === preferredId);
    if (candidate && (await isInstalled(candidate))) {
      return { model: candidate, fallback: true };
    }
  }

  for (const candidate of list) {
    if (await isInstalled(candidate)) {
      return { model: candidate, fallback: true };
    }
  }

  return null;
};

/**
 * Direct Gemini API fallback for users who explicitly configured `GEMINI_API_KEY`
 * in their environment and have no other non-Antigravity utility CLI available.
 * Never uses Antigravity CLI, OAuth credentials, or internal endpoints.
 */
export const runDirectGeminiApiOneShot = async (
  prompt,
  { apiKey = process.env.GEMINI_API_KEY, signal, fetchImpl = fetch, timeoutMs = GEMINI_DIRECT_TIMEOUT_MS } = {}
) => {
  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!cleanKey || !prompt || signal?.aborted) return '';
  try {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_DIRECT_API_MODEL}:generateContent`;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': cleanKey,
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: String(prompt) }] }],
        generationConfig: { maxOutputTokens: 512 },
      }),
      signal: combinedSignal,
    });
    if (!response?.ok) return '';
    const data = await response.json().catch(() => null);
    const parts = data?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return '';
    return parts
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('')
      .trim();
  } catch {
    return '';
  }
};
