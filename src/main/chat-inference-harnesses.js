import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withClaudeEnv } from './claude-env.js';
import { codexPersonalizationConfig, codexUtilityPrivacyOptions } from './codex-config.js';
import { closeAntigravitySession } from './antigravity-protocol.js';
import { ANTIGRAVITY_MIN_VERSION, antigravityVersionError } from './antigravity-driver.js';
import { removeAntigravitySessionFiles } from './antigravity-session-files.js';
import { getAntigravityClientVersion } from './antigravity-models-probe.js';
import { createJsonRpcPeer, isApiErrorAnswer, isApiLimitError } from './bot-harness-lanes.js';
import { activeHarnessCooldowns, BOT_QUOTA_EXHAUSTED_PERCENT, BOT_QUOTA_LOW_PERCENT } from './bot-quota-health.js';
import {
  extractClaudeReasoningFromJsonEvent,
  extractClaudeTextFromJsonEvent,
  extractMuseReasoningFromJsonEvent,
} from './stream-adapters.js';

// Isolated local CLI harnesses for "Durango Chat on this computer".
//
// Strictly separate from Bots (bot-replies.js / bot-harness-lanes.js) and
// Agent Dispatch (durango-dispatch.js):
// - Every turn runs in a fresh empty temp directory (deleted in `finally`).
// - Tools, MCP servers, file writes, shell commands, and project instructions
//   are disabled across every harness.
// - Every CLI is driven exclusively through its official local interface:
//   - Claude Code: `@anthropic-ai/claude-agent-sdk` `query` (unmodified CLI)
//   - Codex: `codex app-server` JSON-RPC (`ephemeral: true`, read-only)
//   - Antigravity: `agy acp` JSON-RPC (never reads OAuth tokens or calls internal endpoints)
//   - Grok: `grok agent -m <slug> stdio` ACP
//   - Muse: `muse exec --json --disable-approval --disable-write --disable-shell`

export const CHAT_INFERENCE_PROVIDERS = Object.freeze(['codex', 'claude', 'antigravity', 'grok', 'muse']);

export const CHAT_INFERENCE_PROVIDER_LABELS = Object.freeze({
  codex: 'Codex',
  claude: 'Claude Code',
  antigravity: 'Antigravity',
  grok: 'Grok',
  muse: 'Muse',
});

export const DEFAULT_CHAT_INFERENCE_ALLOWED_PROVIDERS = Object.freeze({
  codex: true,
  claude: true,
  antigravity: true,
  grok: true,
  muse: true,
});

const HANDSHAKE_TIMEOUT_MS = 60_000;
const TURN_INACTIVITY_TIMEOUT_MS = 4 * 60_000;
const STDERR_TAIL_CHARS = 4_000;
const ERROR_MESSAGE_MAX_CHARS = 500;
const STALE_LIMIT_MS = 30 * 60_000;

const MUSE_LOCAL_ALIASES = Object.freeze({
  'meta/muse-wonder': 'muse-wonder-1.0',
  'muse-wonder': 'muse-wonder-1.0',
});

const str = (value) => (typeof value === 'string' ? value : '');

const shorten = (value, max = ERROR_MESSAGE_MAX_CHARS) => {
  const text = String(value ?? '').trim();
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
};

const titleCase = (value) => {
  const text = str(value).trim();
  return text ? `${text[0].toUpperCase()}${text.slice(1)}` : undefined;
};

const errorText = (error) => {
  if (typeof error === 'string') return error;
  if (typeof error?.message === 'string' && error.message) return error.message;
  if (typeof error?.data?.message === 'string' && error.data.message) return error.data.message;
  try {
    return error ? JSON.stringify(error).slice(0, 400) : '';
  } catch {
    return String(error ?? '');
  }
};

export const normalizeAllowedChatInferenceProviders = (raw) => {
  if (Array.isArray(raw)) {
    const allowed = new Set(raw.filter((id) => typeof id === 'string'));
    return Object.fromEntries(CHAT_INFERENCE_PROVIDERS.map((id) => [id, allowed.has(id)]));
  }
  const map = raw && typeof raw === 'object' ? raw : {};
  return Object.fromEntries(CHAT_INFERENCE_PROVIDERS.map((id) => [id, map[id] !== false]));
};

export const normalizeChatInferenceSettings = (raw) => {
  const value = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: value.enabled === true,
    allowedProviders: normalizeAllowedChatInferenceProviders(value.allowedProviders),
  };
};

// --- Error classification ----------------------------------------------------

const QUOTA_ERROR_RE =
  /\b429\b|RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|rate[ _-]?limit|quota(?: has been)? (?:exceeded|exhausted|reached)|usage limit|too many requests|credit balance|hit your limit|out of (?:credits|usage|quota)|overloaded/i;

const AUTH_OR_UNAVAILABLE_ERROR_RE =
  /\b(?:401|403)\b|not (?:logged|signed) in|log ?in|sign ?in|authenticat|auth(?:entication)? required|unauthori[sz]ed|invalid api key|expired.*(?:token|session|sign-?in)|credentials|ENOENT|command not found|not installed|cannot find (?:module|binary)|VALIDATION_REQUIRED/i;

const TIMEOUT_ERROR_RE = /timed out|timeout|ETIMEDOUT/i;

export const classifyChatInferenceError = (error, { aborted = false, timedOut = false } = {}) => {
  if (aborted) {
    return {
      ok: false,
      cancelled: true,
      errorCode: 'machine_stopped',
      errorMessage: 'Turn was cancelled.',
    };
  }
  const message = shorten(errorText(error) || 'Local CLI turn failed.');
  if (timedOut || TIMEOUT_ERROR_RE.test(message)) {
    return {
      ok: false,
      errorCode: 'machine_timeout',
      errorMessage: message,
    };
  }
  if (QUOTA_ERROR_RE.test(message) || isApiLimitError(message)) {
    return {
      ok: false,
      errorCode: 'machine_quota_exhausted',
      errorMessage: message,
      isQuota: true,
    };
  }
  if (AUTH_OR_UNAVAILABLE_ERROR_RE.test(message)) {
    return {
      ok: false,
      errorCode: 'machine_provider_disabled',
      errorMessage: message,
      isAuthOrUnavailable: true,
    };
  }
  return {
    ok: false,
    errorCode: 'machine_execution_failed',
    errorMessage: message,
  };
};

// --- Provider discovery ------------------------------------------------------

const inferCodexQuotaHealth = (report, now) => {
  const value = report?.value;
  if (!value || typeof value !== 'object') return null;
  if (Number.isFinite(report?.at) && now - report.at > STALE_LIMIT_MS) return null;
  let maxPct = null;
  for (const win of [value.primary, value.secondary]) {
    if (!win || typeof win !== 'object') continue;
    const resetsAt = typeof win.resets_at === 'number'
      ? (win.resets_at < 1e12 ? win.resets_at * 1000 : win.resets_at)
      : null;
    if (resetsAt && resetsAt <= now) continue;
    const pct = Number(win.used_percent);
    if (!Number.isFinite(pct)) continue;
    if (maxPct === null || pct > maxPct) maxPct = pct;
  }
  if (maxPct === null) return null;
  if (maxPct >= BOT_QUOTA_EXHAUSTED_PERCENT) return 'exhausted';
  if (maxPct >= BOT_QUOTA_LOW_PERCENT) return 'low';
  return 'ok';
};

/**
 * Derive `{ authMode, planLabel }` from cached usage limits + env + optional hints.
 * Never reads Antigravity OAuth tokens directly — relies only on `limits.antigravity`
 * (from `agy usage --json`) and `env.GEMINI_API_KEY`.
 */
export const detectProviderAuthInfo = (providerId, { limits = null, env = process.env, authHints = null } = {}) => {
  const hint = authHints?.[providerId];
  if (hint && (hint.authMode === 'subscription' || hint.authMode === 'api_key')) {
    return {
      authMode: hint.authMode,
      ...(typeof hint.planLabel === 'string' && hint.planLabel.trim() ? { planLabel: hint.planLabel.trim().slice(0, 60) } : {}),
    };
  }
  const report = limits?.[providerId] ?? null;
  const detail = str(report?.detail);

  if (providerId === 'codex') {
    if (report?.value && typeof report.value === 'object') {
      const planLabel = titleCase(report.value.plan_type);
      return { authMode: 'subscription', ...(planLabel ? { planLabel } : {}) };
    }
    if (report?.status === 'ok') {
      const planLabel = titleCase(report.plan);
      return { authMode: 'subscription', ...(planLabel ? { planLabel } : {}) };
    }
    if (report?.status === 'expired') return { authMode: 'subscription' };
    if (report?.status === 'unavailable' && /api key|OPENAI_API_KEY/i.test(detail)) return { authMode: 'api_key' };
    if (env?.OPENAI_API_KEY) return { authMode: 'api_key' };
    return { authMode: 'unknown' };
  }

  if (providerId === 'claude') {
    if (report?.status === 'ok') {
      const planLabel = titleCase(report.plan);
      return { authMode: 'subscription', ...(planLabel ? { planLabel } : {}) };
    }
    if (report?.status === 'expired') return { authMode: 'subscription' };
    if (report?.status === 'unavailable' && /api key|ANTHROPIC_API_KEY/i.test(detail)) return { authMode: 'api_key' };
    if (env?.ANTHROPIC_API_KEY) return { authMode: 'api_key' };
    return { authMode: 'unknown' };
  }

  if (providerId === 'antigravity') {
    if (report?.status === 'ok') {
      const planLabel = titleCase(report.plan);
      return { authMode: 'subscription', ...(planLabel ? { planLabel } : {}) };
    }
    if (report?.status === 'expired') return { authMode: 'subscription' };
    if (report?.status === 'unavailable' && /api key/i.test(detail)) return { authMode: 'api_key' };
    if (env?.GEMINI_API_KEY && report?.status === 'signed-out') return { authMode: 'api_key' };
    return { authMode: 'unknown' };
  }

  if (providerId === 'grok') {
    if (report?.status === 'ok') {
      const planLabel = titleCase(report.plan);
      return { authMode: 'subscription', ...(planLabel ? { planLabel } : {}) };
    }
    if (report?.status === 'expired') return { authMode: 'subscription' };
    if (report?.status === 'unavailable' && /api key|XAI_API_KEY/i.test(detail)) return { authMode: 'api_key' };
    if (env?.XAI_API_KEY) return { authMode: 'api_key' };
    return { authMode: 'unknown' };
  }

  if (providerId === 'muse') {
    if (env?.META_API_KEY) return { authMode: 'api_key' };
    if (report?.status === 'ok') {
      const planLabel = titleCase(report.plan);
      return { authMode: 'subscription', ...(planLabel ? { planLabel } : {}) };
    }
    return { authMode: 'unknown' };
  }

  return { authMode: 'unknown' };
};

/**
 * Build the `providers[]` list for `POST /api/v1/code/chat-inference/heartbeat`
 * and local Settings observability.
 */
export const discoverChatInferenceProviders = ({
  models = [],
  allowedProviders = null,
  quotaHealth = null,
  cooldowns = null,
  limits = null,
  authHints = null,
  env = process.env,
  now = Date.now(),
  forHeartbeat = false,
} = {}) => {
  const normalizedAllowed = normalizeAllowedChatInferenceProviders(allowedProviders);
  const activeCooldowns = activeHarnessCooldowns(cooldowns, now);

  const modelsByProvider = new Map(CHAT_INFERENCE_PROVIDERS.map((id) => [id, []]));
  const seenByProvider = new Map(CHAT_INFERENCE_PROVIDERS.map((id) => [id, new Set()]));

  for (const model of Array.isArray(models) ? models : []) {
    if (!model || model.available === false) continue;
    const providerId = str(model.providerId).trim().toLowerCase();
    if (!modelsByProvider.has(providerId)) continue;
    const slug = str(model.slug).trim() || str(model.id).trim();
    if (!slug) continue;
    if (providerId === 'claude' && slug === 'claude-code-cli') continue;
    const seen = seenByProvider.get(providerId);
    if (seen.has(slug)) continue;
    seen.add(slug);

    const rawEfforts = Array.isArray(model.efforts)
      ? model.efforts
      : Array.isArray(model.reasoningEfforts)
        ? model.reasoningEfforts
        : [];
    const reasoningEfforts = rawEfforts
      .filter((effort) => typeof effort === 'string' && effort.trim().length > 0)
      .map((effort) => effort.trim())
      .slice(0, 8);

    modelsByProvider.get(providerId).push({
      id: slug,
      label: str(model.label).trim() || slug,
      ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
    });
  }

  return CHAT_INFERENCE_PROVIDERS.map((id) => {
    const detectedModels = modelsByProvider.get(id) ?? [];
    const allowed = normalizedAllowed[id] === true;
    const cooldown = activeCooldowns[id] ?? null;
    const { authMode, planLabel } = detectProviderAuthInfo(id, { limits, env, authHints });

    let health = quotaHealth?.[id];
    if (cooldown) {
      health = 'exhausted';
    } else if (!health && id === 'codex') {
      health = inferCodexQuotaHealth(limits?.codex, now) ?? undefined;
    } else if (id === 'codex' && health === 'ok') {
      const codexHealth = inferCodexQuotaHealth(limits?.codex, now);
      if (codexHealth === 'low' || codexHealth === 'exhausted') health = codexHealth;
    }

    const available = allowed && !cooldown && detectedModels.length > 0;
    const advertisedModels = forHeartbeat && !allowed ? [] : detectedModels;

    return {
      id,
      label: CHAT_INFERENCE_PROVIDER_LABELS[id] ?? id,
      available,
      authMode,
      ...(planLabel ? { planLabel } : {}),
      ...(health === 'ok' || health === 'low' || health === 'exhausted' ? { quotaHealth: health } : {}),
      ...(cooldown ? { cooldownUntil: cooldown.until, cooldownReason: cooldown.reason } : {}),
      tosMode: 'official_cli_local',
      models: advertisedModels,
    };
  });
};

// --- Prompt formatting & model slug normalization ----------------------------

export const normalizeModelSlugForProvider = (provider, modelId) => {
  let raw = str(modelId).trim();
  if (!raw) return '';
  if (provider === 'muse' && MUSE_LOCAL_ALIASES[raw.toLowerCase()]) {
    return MUSE_LOCAL_ALIASES[raw.toLowerCase()];
  }
  const colonPrefix = `${provider}:`;
  if (raw.toLowerCase().startsWith(colonPrefix)) {
    raw = raw.slice(colonPrefix.length).trim();
  }
  const slashMatch = raw.match(/^(?:openai|anthropic|google|x-ai|xai|meta)\/(.+)$/i);
  if (slashMatch) {
    raw = slashMatch[1].trim();
  }
  if (provider === 'muse' && MUSE_LOCAL_ALIASES[raw.toLowerCase()]) {
    return MUSE_LOCAL_ALIASES[raw.toLowerCase()];
  }
  return raw;
};

/**
 * Split `messages` (`[{ role: 'system'|'user'|'assistant', content }]`) into a
 * `systemPrompt` and a single text `prompt` for local CLI harnesses.
 */
export const formatIsolatedChatPrompt = (messages, { includeSystem = false } = {}) => {
  const list = Array.isArray(messages) ? messages : [];
  const systemParts = [];
  const turns = [];
  for (const msg of list) {
    if (!msg || typeof msg !== 'object') continue;
    const role = str(msg.role).trim().toLowerCase();
    const content = str(msg.content);
    if (!content.trim()) continue;
    if (role === 'system') {
      systemParts.push(content.trim());
    } else if (role === 'user' || role === 'assistant') {
      turns.push({ role, content });
    }
  }
  const systemPrompt = systemParts.join('\n\n');
  let conversation = '';
  if (turns.length === 0) {
    conversation = '';
  } else if (turns.length === 1 && turns[0].role === 'user') {
    conversation = turns[0].content;
  } else {
    const last = turns[turns.length - 1];
    const history = last.role === 'user' ? turns.slice(0, -1) : turns;
    const historyLines = history.map((turn) =>
      `${turn.role === 'user' ? 'User' : 'Assistant'}:\n${turn.content}`
    );
    if (last.role === 'user') {
      conversation = [
        'Here is the conversation so far:',
        '',
        historyLines.join('\n\n'),
        '',
        'Respond to the latest user message below:',
        '',
        last.content,
      ].join('\n');
    } else {
      conversation = ['Here is the conversation so far:', '', historyLines.join('\n\n')].join('\n');
    }
  }
  const prompt =
    includeSystem && systemPrompt
      ? `<system_instructions>\n${systemPrompt}\n</system_instructions>\n\n${conversation}`
      : conversation;
  return { systemPrompt, prompt };
};

// --- Individual isolated CLI runners -----------------------------------------

const runClaudeIsolatedTurn = async ({
  tmpDir,
  modelSlug,
  reasoningEffort,
  messages,
  signal,
  onProgress,
  loadClaudeSdk,
  resolveClaudeBinary,
  env = process.env,
}) => {
  if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });
  const [sdk, binary] = await Promise.all([
    loadClaudeSdk(),
    typeof resolveClaudeBinary === 'function' ? resolveClaudeBinary() : Promise.resolve(null),
  ]);
  if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });

  const { systemPrompt, prompt } = formatIsolatedChatPrompt(messages, { includeSystem: false });
  const abortController = new AbortController();
  const onAbort = () => abortController.abort();
  signal?.addEventListener?.('abort', onAbort, { once: true });

  let query = null;
  let text = '';
  let reasoning = '';
  let usage = null;
  let failure = null;
  let stderrTail = '';
  const textCtx = {};
  const reasoningCtx = {};

  try {
    query = sdk.query({
      prompt,
      options: {
        cwd: tmpDir,
        ...(modelSlug ? { model: modelSlug } : {}),
        ...(reasoningEffort ? { effort: reasoningEffort } : {}),
        ...(systemPrompt ? { systemPrompt } : {}),
        tools: [],
        maxTurns: 1,
        persistSession: false,
        settingSources: [],
        mcpServers: {},
        includePartialMessages: true,
        canUseTool: async () => ({
          behavior: 'deny',
          message: 'Tools are disabled in isolated Durango Chat mode.',
        }),
        ...(binary ? { pathToClaudeCodeExecutable: binary } : {}),
        abortController,
        stderr: (chunk) => {
          stderrTail = `${stderrTail}${chunk}`.slice(-STDERR_TAIL_CHARS);
        },
        env: withClaudeEnv({ ...env, FORCE_COLOR: '0', NO_COLOR: '1' }),
      },
    });

    for await (const message of query) {
      if (signal?.aborted) break;
      const textDelta = extractClaudeTextFromJsonEvent(message, textCtx);
      const reasoningDelta = extractClaudeReasoningFromJsonEvent(message, reasoningCtx);
      if (textDelta) {
        textCtx.textSeen = true;
        text += textDelta;
      }
      if (reasoningDelta) {
        reasoning += reasoningDelta;
      }
      if (textDelta || reasoningDelta) {
        onProgress?.({ text, ...(reasoning ? { reasoning } : {}) });
      }
      if (message?.type === 'result') {
        const msgUsage = message.usage;
        if (msgUsage && typeof msgUsage === 'object') {
          const inputTokens =
            Number(msgUsage.input_tokens ?? 0) +
            Number(msgUsage.cache_read_input_tokens ?? 0) +
            Number(msgUsage.cache_creation_input_tokens ?? 0);
          const outputTokens = Number(msgUsage.output_tokens ?? 0);
          if (inputTokens > 0 || outputTokens > 0) {
            usage = { inputTokens, outputTokens };
          }
        }
        if (message.subtype === 'success' && !message.is_error) {
          if (!text && typeof message.result === 'string') {
            text = message.result;
            onProgress?.({ text, ...(reasoning ? { reasoning } : {}) });
          }
        } else {
          failure =
            (Array.isArray(message.errors) && message.errors.filter(Boolean).join('; ')) ||
            (typeof message.result === 'string' && message.result) ||
            `Claude Code stopped (${message.subtype || 'error'}).`;
        }
        break;
      }
    }
  } catch (error) {
    if (signal?.aborted) return classifyChatInferenceError(error, { aborted: true });
    const detail = `${errorText(error)}\n${stderrTail}`.trim();
    return classifyChatInferenceError(detail);
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
    try {
      query?.close?.();
    } catch {}
    try {
      abortController.abort();
    } catch {}
  }

  if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });
  if (failure) {
    return classifyChatInferenceError(`${failure}\n${stderrTail}`.trim());
  }
  return {
    ok: true,
    text,
    ...(reasoning ? { reasoning } : {}),
    ...(usage ? { usage } : {}),
  };
};

const runCodexIsolatedTurn = async ({
  tmpDir,
  modelSlug,
  reasoningEffort,
  messages,
  signal,
  onProgress,
  spawnProcess,
  clientVersion = '0.0.0',
  handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
  turnInactivityTimeoutMs = TURN_INACTIVITY_TIMEOUT_MS,
}) => {
  if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });
  const { systemPrompt, prompt } = formatIsolatedChatPrompt(messages, { includeSystem: false });

  let text = '';
  let reasoning = '';
  let usage = null;
  let threadId = null;
  let activeTurnId = null;
  let turnWaiter = null;
  let lastError = null;
  let inactivityTouch = () => {};

  const child = spawnProcess(['codex', 'app-server'], { cwd: tmpDir });
  const peer = createJsonRpcPeer(child, {
    onRequest: (message) => {
      inactivityTouch();
      const method = message.method;
      if (method === 'currentTime/read') return { currentTimeAt: Math.floor(Date.now() / 1000) };
      if (method === 'item/tool/requestUserInput') return { answers: {} };
      if (/requestApproval$|Approval$/.test(method)) return { decision: 'decline' };
      return undefined;
    },
    onNotification: (message) => {
      inactivityTouch();
      const params = message.params ?? {};
      if (params.threadId && threadId && params.threadId !== threadId) return;
      switch (message.method) {
        case 'item/agentMessage/delta':
          if (typeof params.delta === 'string' && params.delta) {
            text += params.delta;
            onProgress?.({ text, ...(reasoning ? { reasoning } : {}) });
          }
          return;
        case 'item/reasoning/summaryTextDelta':
        case 'item/reasoning/textDelta':
          if (typeof params.delta === 'string' && params.delta) {
            reasoning += params.delta;
            onProgress?.({ text, ...(reasoning ? { reasoning } : {}) });
          }
          return;
        case 'item/reasoning/summaryPartAdded':
          if (reasoning && !reasoning.endsWith('\n\n')) {
            reasoning += '\n\n';
          }
          return;
        case 'turn/started':
          activeTurnId = typeof params.turn?.id === 'string' ? params.turn.id : activeTurnId;
          return;
        case 'turn/completed': {
          const turn = params.turn ?? {};
          if (activeTurnId && turn.id && turn.id !== activeTurnId) return;
          activeTurnId = null;
          const waiter = turnWaiter;
          turnWaiter = null;
          waiter?.(
            turn.status === 'completed'
              ? { ok: true }
              : {
                  ok: false,
                  cancelled: turn.status === 'interrupted',
                  error: errorText(turn.error) || lastError || `Codex turn ${turn.status || 'ended'}.`,
                }
          );
          return;
        }
        case 'thread/tokenUsage/updated': {
          const last = params.tokenUsage?.last ?? params.tokenUsage?.total ?? null;
          if (last) {
            const inputTokens = Number(last.inputTokens ?? 0);
            const outputTokens = Number(last.outputTokens ?? 0);
            if (inputTokens > 0 || outputTokens > 0) {
              usage = { inputTokens, outputTokens };
            }
          }
          return;
        }
        case 'error':
          if (!params.willRetry) lastError = errorText(params.error) || lastError;
          return;
        default:
      }
    },
    onExit: (reason) => {
      const waiter = turnWaiter;
      turnWaiter = null;
      waiter?.({ ok: false, error: lastError || `Codex stopped: ${reason}\n${peer.stderrTail()}` });
    },
  });

  const onAbort = () => {
    if (threadId && activeTurnId) {
      void peer.request('turn/interrupt', { threadId, turnId: activeTurnId }, { timeoutMs: 2_000 }).catch(() => {});
    }
    peer.close();
  };
  signal?.addEventListener?.('abort', onAbort, { once: true });

  let inactivityTimer = null;
  const clearInactivity = () => {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    inactivityTimer = null;
  };

  try {
    const init = await peer.request(
      'initialize',
      {
        clientInfo: { name: 'durango-chat-inference', title: 'Durango Chat Inference', version: clientVersion },
        capabilities: { experimentalApi: true },
      },
      { timeoutMs: handshakeTimeoutMs }
    );
    if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });
    if (init.error) return classifyChatInferenceError(`${errorText(init.error)}\n${peer.stderrTail()}`.trim());
    peer.notify('initialized', {});

    const threadRes = await peer.request(
      'thread/start',
      {
        cwd: tmpDir,
        ephemeral: true,
        ...(modelSlug ? { model: modelSlug } : {}),
        sandbox: 'read-only',
        approvalPolicy: 'never',
        config: {
          ...(modelSlug ? { model: modelSlug } : {}),
          ...(reasoningEffort ? { model_reasoning_effort: reasoningEffort } : {}),
          model_reasoning_summary: 'detailed',
          ...codexPersonalizationConfig(codexUtilityPrivacyOptions),
          tools: { web_search: false },
          mcp_servers: {},
        },
        ...(systemPrompt ? { developerInstructions: systemPrompt } : {}),
      },
      { timeoutMs: handshakeTimeoutMs }
    );
    if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });
    threadId = threadRes.result?.thread?.id ?? null;
    if (threadRes.error || typeof threadId !== 'string') {
      return classifyChatInferenceError(
        `${errorText(threadRes.error) || 'Codex did not return a thread id.'}\n${peer.stderrTail()}`.trim()
      );
    }

    let timedOut = false;
    const armInactivity = () => {
      clearInactivity();
      if (!(turnInactivityTimeoutMs > 0)) return;
      inactivityTimer = setTimeout(() => {
        inactivityTimer = null;
        timedOut = true;
        const waiter = turnWaiter;
        turnWaiter = null;
        if (activeTurnId) {
          void peer.request('turn/interrupt', { threadId, turnId: activeTurnId }, { timeoutMs: 2_000 }).catch(() => {});
        }
        peer.close();
        waiter?.({ ok: false, timedOut: true, error: 'Codex turn timed out after inactivity.' });
      }, turnInactivityTimeoutMs);
      inactivityTimer.unref?.();
    };
    inactivityTouch = armInactivity;
    armInactivity();

    const done = new Promise((resolve) => {
      turnWaiter = resolve;
    });

    const started = await peer.request(
      'turn/start',
      {
        threadId,
        ...(modelSlug ? { model: modelSlug } : {}),
        input: [{ type: 'text', text: prompt }],
        ...(reasoningEffort ? { effort: reasoningEffort } : {}),
      },
      { timeoutMs: handshakeTimeoutMs }
    );
    if (started.error) {
      turnWaiter = null;
      if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });
      return classifyChatInferenceError(`${errorText(started.error)}\n${peer.stderrTail()}`.trim());
    }
    if (typeof started.result?.turn?.id === 'string' && !activeTurnId) {
      activeTurnId = started.result.turn.id;
    }

    const outcome = await done;
    if (signal?.aborted || outcome.cancelled) return classifyChatInferenceError(null, { aborted: true });
    if (!outcome.ok) {
      return classifyChatInferenceError(outcome.error, { timedOut: timedOut || outcome.timedOut });
    }
    return {
      ok: true,
      text,
      ...(reasoning ? { reasoning } : {}),
      ...(usage ? { usage } : {}),
    };
  } finally {
    clearInactivity();
    inactivityTouch = () => {};
    signal?.removeEventListener?.('abort', onAbort);
    peer.close();
  }
};

const runAcpIsolatedTurn = async ({
  provider,
  tmpDir,
  modelSlug,
  wireModelId,
  reasoningEffort,
  thoughtLevelValue,
  messages,
  signal,
  onProgress,
  spawnProcess,
  clientVersion = null,
  handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
  turnInactivityTimeoutMs = TURN_INACTIVITY_TIMEOUT_MS,
  minAntigravityVersion = ANTIGRAVITY_MIN_VERSION,
}) => {
  if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });

  const argv =
    provider === 'antigravity'
      ? ['agy', 'acp', '--process-per-session']
      : [
          'grok',
          'agent',
          '-m',
          modelSlug,
          ...(reasoningEffort ? ['--reasoning-effort', reasoningEffort] : []),
          'stdio',
        ];

  let text = '';
  let reasoning = '';
  let usage = null;
  let sessionId = null;
  let sessionClosed = false;
  let inactivityTouch = () => {};

  const child = spawnProcess(argv, { cwd: tmpDir });
  const peer = createJsonRpcPeer(child, {
    onRequest: (message) => {
      inactivityTouch();
      // Isolated chat-only mode: deny every permission request unconditionally.
      if (message.method === 'session/request_permission') {
        return { outcome: { outcome: 'cancelled' } };
      }
      return undefined;
    },
    onNotification: (message) => {
      inactivityTouch();
      const update =
        message.method === 'session/update' || message.method === '_x.ai/session_notification'
          ? message.params?.update
          : null;
      if (!update || typeof update !== 'object') return;
      const kind = update.sessionUpdate;
      if (kind === 'agent_message_chunk') {
        const chunk = update.content?.text;
        if (typeof chunk === 'string' && chunk) {
          text += chunk;
          onProgress?.({ text, ...(reasoning ? { reasoning } : {}) });
        }
        return;
      }
      if (kind === 'agent_thought_chunk') {
        const chunk = update.content?.text;
        if (typeof chunk === 'string' && chunk) {
          reasoning += chunk;
          onProgress?.({ text, ...(reasoning ? { reasoning } : {}) });
        }
      }
    },
  });

  const closeSessionAndPeer = async () => {
    if (provider === 'antigravity' && sessionId && !sessionClosed && !peer.closed) {
      sessionClosed = true;
      await closeAntigravitySession({ sessionId, request: peer.request }).catch(() => {});
    }
    peer.close();
    if (provider === 'antigravity' && sessionId) {
      await removeAntigravitySessionFiles({ sessionId, cwd: tmpDir }).catch(() => {});
    }
  };

  const onAbort = () => {
    if (sessionId && !peer.closed) {
      try {
        peer.notify('session/cancel', { sessionId });
      } catch {}
    }
    peer.close();
  };
  signal?.addEventListener?.('abort', onAbort, { once: true });

  let inactivityTimer = null;
  const clearInactivity = () => {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    inactivityTimer = null;
  };

  try {
    const handshake = { timeoutMs: handshakeTimeoutMs };
    const resolvedClientVersion =
      (typeof clientVersion === 'string' && clientVersion.trim()) || getAntigravityClientVersion();

    const init = await peer.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        clientInfo: { name: 'durango-chat-inference', version: resolvedClientVersion },
      },
      handshake
    );
    if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });
    if (init.error) return classifyChatInferenceError(`${errorText(init.error)}\n${peer.stderrTail()}`.trim());

    if (provider === 'antigravity') {
      const versionError = antigravityVersionError(init.result?.agentInfo?.version ?? null, minAntigravityVersion);
      if (versionError) return classifyChatInferenceError(versionError);
    }

    const caps = init.result?.agentCapabilities ?? {};
    const { systemPrompt } = formatIsolatedChatPrompt(messages, { includeSystem: false });
    const nativeInstructions =
      provider === 'antigravity' &&
      caps._meta?.antigravity?.systemPrompt?.append === true &&
      Boolean(systemPrompt);

    const sessionRes = await peer.request(
      'session/new',
      {
        cwd: tmpDir,
        mcpServers: [],
        ...(nativeInstructions ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } } : {}),
      },
      handshake
    );
    if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });
    sessionId = sessionRes.result?.sessionId ?? null;
    if (sessionRes.error || typeof sessionId !== 'string') {
      return classifyChatInferenceError(
        `${errorText(sessionRes.error) || `${provider} did not return a session id.`}\n${peer.stderrTail()}`.trim()
      );
    }

    const modeId = provider === 'antigravity' ? 'plan' : 'default';
    await peer.request('session/set_mode', { sessionId, modeId }, handshake).catch(() => {});
    if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });

    if (provider === 'antigravity' && (wireModelId || modelSlug)) {
      const targetModelId = wireModelId || modelSlug;
      const setModelRes = await peer.request('session/set_model', { sessionId, modelId: targetModelId }, handshake);
      if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });
      if (setModelRes.error) {
        const fallbackModel = await peer.request(
          'session/set_config_option',
          { sessionId, configId: 'model', value: modelSlug },
          handshake
        );
        if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });
        if (fallbackModel.error) {
          return classifyChatInferenceError(`${errorText(setModelRes.error)}\n${peer.stderrTail()}`.trim());
        }
        if (reasoningEffort) {
          const effortVal = thoughtLevelValue || reasoningEffort;
          await peer
            .request('session/set_config_option', { sessionId, configId: 'thought_level', value: effortVal }, handshake)
            .catch(() => {});
        }
      }
    }

    const { prompt } = formatIsolatedChatPrompt(messages, { includeSystem: !nativeInstructions });
    let timedOut = false;
    const armInactivity = () => {
      clearInactivity();
      if (!(turnInactivityTimeoutMs > 0)) return;
      inactivityTimer = setTimeout(() => {
        inactivityTimer = null;
        timedOut = true;
        try {
          peer.notify('session/cancel', { sessionId });
        } catch {}
        peer.close();
      }, turnInactivityTimeoutMs);
      inactivityTimer.unref?.();
    };
    inactivityTouch = armInactivity;
    armInactivity();

    const response = await peer.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: prompt }],
    });

    if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });
    if (timedOut) {
      return classifyChatInferenceError(`${provider} turn timed out after inactivity.`, { timedOut: true });
    }
    if (response.error) {
      return classifyChatInferenceError(`${errorText(response.error)}\n${peer.stderrTail()}`.trim());
    }

    const result = response.result ?? {};
    const meta = result.usage ?? result._meta?.usage ?? result._meta ?? null;
    if (meta && typeof meta === 'object') {
      const inputTokens = Number(meta.inputTokens ?? 0) + Number(meta.cachedReadTokens ?? 0);
      const outputTokens = Number(meta.outputTokens ?? 0);
      if (inputTokens > 0 || outputTokens > 0) {
        usage = { inputTokens, outputTokens };
      }
    }
    if (result.stopReason === 'cancelled') return classifyChatInferenceError(null, { aborted: true });
    if (result.stopReason === 'refusal') return classifyChatInferenceError(`${provider} refused the prompt.`);
    if (isApiErrorAnswer(text, 0)) {
      return classifyChatInferenceError(text.trim());
    }

    return {
      ok: true,
      text,
      ...(reasoning ? { reasoning } : {}),
      ...(usage ? { usage } : {}),
    };
  } finally {
    clearInactivity();
    inactivityTouch = () => {};
    signal?.removeEventListener?.('abort', onAbort);
    await closeSessionAndPeer();
  }
};

const runMuseIsolatedTurn = async ({
  tmpDir,
  modelSlug,
  reasoningEffort,
  messages,
  signal,
  onProgress,
  spawnProcess,
  museAuthPath = null,
  env = process.env,
}) => {
  if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });

  const { prompt } = formatIsolatedChatPrompt(messages, { includeSystem: true });
  const promptFile = path.join(tmpDir, 'prompt.txt');
  await fs.writeFile(promptFile, prompt, { mode: 0o600 });

  // Empty private XDG_CONFIG_HOME so no user MCP configs load.
  const xdgConfigHome = path.join(tmpDir, 'xdg-config');
  const museConfigDir = path.join(xdgConfigHome, 'muse');
  await fs.mkdir(museConfigDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(museConfigDir, 'settings.json'),
    `${JSON.stringify({ schema_version: 1, mcp_servers: {} }, null, 2)}\n`,
    { mode: 0o600 }
  );

  const realAuthPath =
    museAuthPath ||
    env?.MUSE_AUTH_PATH ||
    path.join(env?.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'muse', 'auth.json');
  const childEnv = {
    XDG_CONFIG_HOME: xdgConfigHome,
    ...(realAuthPath && fsSync.existsSync(realAuthPath) ? { MUSE_AUTH_PATH: realAuthPath } : {}),
  };

  const argv = [
    'muse',
    'exec',
    '--json',
    '--disable-approval',
    '--disable-write',
    '--disable-shell',
    ...(modelSlug ? ['--model', modelSlug] : []),
    ...(reasoningEffort ? ['--reasoning-effort', reasoningEffort] : []),
    '--prompt-file',
    promptFile,
  ];

  const child = spawnProcess(argv, { cwd: tmpDir, env: childEnv });
  let buffer = '';
  let stderr = '';
  let text = '';
  let reasoning = '';
  let textSeen = false;
  let terminal = null;

  const onAbort = () => {
    try {
      child.kill?.();
    } catch {}
  };
  signal?.addEventListener?.('abort', onAbort, { once: true });

  const handleEvent = (value) => {
    const type = str(value?.payload_type);
    const payload = value?.payload ?? {};
    if (type === 'run.output.delta' && typeof payload.text === 'string' && payload.text) {
      textSeen = true;
      text += payload.text;
      onProgress?.({ text, ...(reasoning ? { reasoning } : {}) });
      return;
    }
    const reasoningDelta = extractMuseReasoningFromJsonEvent(value);
    if (reasoningDelta) {
      reasoning += reasoningDelta;
      onProgress?.({ text, ...(reasoning ? { reasoning } : {}) });
      return;
    }
    if (type.startsWith('run.terminal')) {
      terminal = {
        ok: payload.terminal === 'completed' || type === 'run.terminal.completed',
        text: str(payload.text),
        reason: str(payload.reason),
      };
      if (terminal.ok && !textSeen && terminal.text) {
        text = terminal.text;
        onProgress?.({ text, ...(reasoning ? { reasoning } : {}) });
      }
    }
  };

  try {
    const outcome = await new Promise((resolve) => {
      child.stdout?.on('data', (data) => {
        buffer += data.toString();
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          try {
            handleEvent(JSON.parse(line));
          } catch {}
        }
      });
      child.stderr?.on('data', (data) => {
        stderr = `${stderr}${data}`.slice(-STDERR_TAIL_CHARS);
      });
      let finished = false;
      const finish = (code) => {
        if (finished) return;
        finished = true;
        const rest = buffer.trim();
        buffer = '';
        if (rest) {
          try {
            handleEvent(JSON.parse(rest));
          } catch {}
        }
        if (terminal?.ok) resolve({ ok: true });
        else {
          resolve({
            ok: false,
            error: terminal?.reason || terminal?.text || stderr.trim() || `muse exited (${code ?? 'signal'})`,
          });
        }
      };
      child.on?.('close', finish);
      child.on?.('exit', (code) => {
        const timer = setTimeout(() => finish(code), 1_500);
        timer.unref?.();
      });
      child.on?.('error', (error) => {
        if (finished) return;
        finished = true;
        resolve({ ok: false, error: error?.message ?? 'muse failed to start.' });
      });
    });

    if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });
    if (!outcome.ok) return classifyChatInferenceError(outcome.error);
    return {
      ok: true,
      text,
      ...(reasoning ? { reasoning } : {}),
    };
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
    try {
      child.kill?.();
    } catch {}
  }
};

// --- Public isolated turn entrypoint -----------------------------------------

/**
 * Execute one isolated text-only Durango Chat turn on a local official CLI
 * harness in a fresh temporary directory (always removed in `finally`).
 */
export const runIsolatedChatTurn = async ({
  provider,
  modelId,
  reasoningEffort = null,
  messages = [],
  signal,
  onProgress,
  loadClaudeSdk,
  resolveClaudeBinary,
  spawnProcess,
  resolveAntigravityModel = null,
  clientVersion = '0.0.0',
  museAuthPath = null,
  env = process.env,
  handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
  turnInactivityTimeoutMs = TURN_INACTIVITY_TIMEOUT_MS,
  minAntigravityVersion = ANTIGRAVITY_MIN_VERSION,
} = {}) => {
  if (signal?.aborted) return classifyChatInferenceError(null, { aborted: true });
  const providerId = str(provider).trim().toLowerCase();
  if (!CHAT_INFERENCE_PROVIDERS.includes(providerId)) {
    return {
      ok: false,
      errorCode: 'machine_provider_disabled',
      errorMessage: `Unsupported local provider "${providerId || 'unknown'}".`,
    };
  }

  const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'durango-chat-'));
  try {
    const modelSlug = normalizeModelSlugForProvider(providerId, modelId);
    if (providerId === 'claude') {
      if (typeof loadClaudeSdk !== 'function') {
        return {
          ok: false,
          errorCode: 'machine_provider_disabled',
          errorMessage: 'Claude Code SDK loader is unavailable on this computer.',
        };
      }
      return await runClaudeIsolatedTurn({
        tmpDir,
        modelSlug,
        reasoningEffort,
        messages,
        signal,
        onProgress,
        loadClaudeSdk,
        resolveClaudeBinary,
        env,
      });
    }

    if (typeof spawnProcess !== 'function') {
      return {
        ok: false,
        errorCode: 'machine_provider_disabled',
        errorMessage: `Process spawner is unavailable for ${providerId}.`,
      };
    }

    if (providerId === 'codex') {
      return await runCodexIsolatedTurn({
        tmpDir,
        modelSlug,
        reasoningEffort,
        messages,
        signal,
        onProgress,
        spawnProcess,
        clientVersion,
        handshakeTimeoutMs,
        turnInactivityTimeoutMs,
      });
    }

    if (providerId === 'antigravity' || providerId === 'grok') {
      let wireModelId = modelSlug;
      let thoughtLevelValue = reasoningEffort;
      if (providerId === 'antigravity' && typeof resolveAntigravityModel === 'function') {
        const resolved = await Promise.resolve(resolveAntigravityModel(modelSlug, reasoningEffort)).catch(() => null);
        if (resolved?.wireModelId) wireModelId = resolved.wireModelId;
        if (resolved?.thoughtLevelValue) thoughtLevelValue = resolved.thoughtLevelValue;
      }
      return await runAcpIsolatedTurn({
        provider: providerId,
        tmpDir,
        modelSlug,
        wireModelId,
        reasoningEffort,
        thoughtLevelValue,
        messages,
        signal,
        onProgress,
        spawnProcess,
        clientVersion,
        handshakeTimeoutMs,
        turnInactivityTimeoutMs,
        minAntigravityVersion,
      });
    }

    if (providerId === 'muse') {
      return await runMuseIsolatedTurn({
        tmpDir,
        modelSlug,
        reasoningEffort,
        messages,
        signal,
        onProgress,
        spawnProcess,
        museAuthPath,
        env,
      });
    }

    return {
      ok: false,
      errorCode: 'machine_provider_disabled',
      errorMessage: `Unsupported local provider "${providerId}".`,
    };
  } catch (error) {
    return classifyChatInferenceError(error, { aborted: signal?.aborted === true });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
};
