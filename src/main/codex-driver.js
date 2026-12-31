import { app, protocol } from 'electron';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { codexDeliveryError } from './codex-delivery.js';
import { codexQueueHandoff } from './codex-queue.js';
import { createCodexProgress } from './codex-progress.js';
import { codexThreadOperation } from './codex-thread-operations.js';
import fs from 'node:fs';
import path from 'node:path';
import { chromeDevtoolsMcpPackage, codexReasoningEffortForModel, codexServiceTierForModel } from './models.js';
import { codexBrowserEnvironmentNote, codexBrowserMcpConfig, codexMcpBridgeConfig, codexModelConfig, codexPersonalizationConfig, foldCodexMcpServers, isCodexHttpMcpTransportError } from './codex-config.js';
import { computerSettingsForRuntime, computerToolTips } from './computer-tools.js';
import { isChromeBridgeConnected } from './browser-tools.js';
import { killAgentChild } from './run-registry.js';
import { codexAgentEnvConfig, durangoAgentEnv } from './durango-agent-env.js';
import { spawnCodexServerProcess } from './codex-server-process.js';
import { spawnSpecForArgv, withLoginShellEnv } from './shell-env.js';
import {
  formatToolInput,
  formatToolOutput,
  isIgnorableCodexNotice,
  normalizePlanStepStatus,
  stringifySummary,
  summarizePlanProgress,
} from './stream-adapters.js';
import { validQuestionAnswers } from './codex-questions.js';
import { cancelElicitation, codexMcpApprovalPolicy, createCodexElicitation } from './codex-elicitation.js';
import { answeredQuestionFields } from './question-format.js';
import { ACP_MAX_AUDIO_BYTES, ACP_MAX_TOTAL_BYTES, NATIVE_AUDIO_MIME_TYPES, resolveAttachmentMimeType } from './acp-prompt-blocks.js';
import { resolveCodexInputs } from './codex-inputs.js';
import {
  DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES,
  ImageValidationError,
  assertValidImageBufferSync,
  formatImageValidationFailure,
  readBoundedFileSync,
  validateAttachmentImages,
} from './image-validation.js';
import { extractMcpAppFromToolResult } from './mcp-apps.js';
import { appDiscoveryNote } from './app-tool-discovery.js';
import { snapShotOutlinePromptText } from './snapshot-format.js';

// ---------------------------------------------------------------------------
// Codex app-server runs. Goals (/goal) live in the app-server's thread manager:
// the runtime auto-starts continuation turns while a goal is active, so
// `codex exec` cannot drive them. Inline reviews (/review) also belong here:
// review/start can resume the current thread, preserving the conversation
// context that `codex exec review` would discard.

// Mirrors the --config overrides the codex exec path builds in
// commandForModel; app-server takes them as a config map on thread/start.
export const codexAppServerConfig = (model, input) => {
  const options =
    input.providerOptions && typeof input.providerOptions === 'object' ? input.providerOptions : {};
  const config = {
    ...(model?.slug ? { model: model.slug } : {}),
    model_reasoning_effort: codexReasoningEffortForModel(model, input.codexReasoningEffort),
    // Same override as the exec paths: 5.6 models default summaries to none.
    model_reasoning_summary: 'detailed',
    service_tier: codexServiceTierForModel(model, input.codexServiceTier),
    ...codexPersonalizationConfig(options),
    ...codexModelConfig(model, options),
    // Let in-flight tools finish on turn/steer. Stop still sends turn/interrupt.
    'features.instant_interrupt': false,
  };
  if (options.codexStepSwitching === true && !input.aside) config['features.step_model_switching'] = true;
  if (options.networkAccess) config['sandbox_workspace_write.network_access'] = true;
  if (options.webSearch) config['tools.web_search'] = true;
  Object.assign(config, codexBrowserMcpConfig(options, input.accessMode, chromeDevtoolsMcpPackage, { builtinAvailable: Boolean(input.orionMcp) }));
  // Full resolved definitions are required for plugin-provided MCPs. They are
  // kept off argv and passed only across this local JSON-RPC connection.
  Object.assign(config, input.mcpRuntimeConfig);
  // Orion's MCP bridge — prefer the in-process loopback HTTP endpoint so Codex
  // does not spawn an ELECTRON_RUN_AS_NODE stdio shim process on every turn,
  // falling back to stdio when httpUrl is unavailable.
  if (input.orionMcp) {
    Object.assign(
      config,
      codexMcpBridgeConfig('orion', input.orionMcp, {
        toolTimeoutSec: 7200,
        defaultEnv: { ELECTRON_RUN_AS_NODE: '1' },
      })
    );
  }
  // Codex fails to load a config map that mixes an `mcp_servers` table
  // (Orion MCPs, toggle overrides) with dotted `mcp_servers.<name>.<key>`
  // entries ("invalid transport in mcp_servers.orion"). Fold the dotted
  // entries into the table and strip opposing transport keys.
  foldCodexMcpServers(config);
  // Thread + model for `durango-code change create|amend` in this thread's
  // commands: the app-server is shared by every thread, so its own
  // environment can't carry them (durango-agent-env.js).
  if (!input.aside) Object.assign(config, codexAgentEnvConfig(durangoAgentEnv({ threadId: input.threadId, model })));
  return config;
};

export const CODEX_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

// Attach images as native vision inputs as well as retaining the file-path
// references in the prompt. Use original detail where the model supports it.
export const codexUserInput = (text, attachments, model, options = {}) => {
  const items = [{ type: 'text', text }, ...(options.skills ?? [])];
  let audioBytes = 0;
  const seen = new Set();
  const skipImageValidation = options?.skipImageValidation === true;
  for (const attachment of Array.isArray(attachments) ? attachments : []) {
    const filePath = attachment?.path;
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || seen.has(filePath)) continue;
    // A SnapShot's accessibility outline goes inline as framed, untrusted
    // text; the path in the prompt still points at the full file.
    if (attachment?.snapshot?.kind === 'accessibility') {
      seen.add(filePath);
      let outline = null;
      try {
        outline = fs.readFileSync(filePath, 'utf8');
      } catch {
        // The prompt keeps the path; Codex can report the missing file.
      }
      if (outline !== null) items.push({ type: 'text', text: snapShotOutlinePromptText(attachment, outline) });
      continue;
    }
    const mimeType = resolveAttachmentMimeType(attachment, filePath);
    if (model?.inputModalities?.includes('audio') && NATIVE_AUDIO_MIME_TYPES.has(mimeType)) {
      // Keep large, missing and unsupported attachments as prompt references.
      // Native localAudio lets the CLI stream the file without IPC/base64 copies.
      try {
        const stat = fs.statSync(filePath);
        if (stat.isFile() && stat.size > 0 && stat.size <= ACP_MAX_AUDIO_BYTES &&
            audioBytes + stat.size <= ACP_MAX_TOTAL_BYTES) {
          items.push({ type: 'localAudio', path: filePath });
          audioBytes += stat.size;
        }
      } catch {}
      seen.add(filePath);
      continue;
    }
    if (!CODEX_IMAGE_MIME_TYPES.has(mimeType) ||
        (Array.isArray(model?.inputModalities) && !model.inputModalities.includes('image'))) continue;
    seen.add(filePath);
    if (!skipImageValidation) {
      const fileName = attachment?.name || path.basename(filePath);
      const read = readBoundedFileSync(filePath, DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES);
      if (read.ok) {
        assertValidImageBufferSync(read.buffer, {
          fileName,
          filePath,
          mimeType,
          allowedMimeTypes: CODEX_IMAGE_MIME_TYPES,
        });
      } else if (read.reason === 'exceeds_max_bytes') {
        const message = formatImageValidationFailure(fileName, 'too_large', {
          declaredMimeType: mimeType,
          maxBytes: DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES,
        });
        throw new ImageValidationError(message, {
          code: 'too_large',
          fileName: path.basename(fileName),
          declaredMimeType: mimeType,
          reason: 'exceeds_max_bytes',
        });
      }
      // Missing or unreadable files keep the existing path-through behavior.
    }
    items.push({
      type: 'localImage',
      path: filePath,
      ...((model?.supportsImageDetailOriginal ?? (model?.slug === 'gpt-6-astra')) ? { detail: 'original' } : {}),
    });
  }
  return items;
};

// thread/tokenUsage/updated carries cumulative totals for the thread's loaded
// turns — map the total breakdown onto Orion's TurnTokenStats.
export const codexStatsFromTokenUsage = (tokenUsage, modelId) => {
  const total = tokenUsage?.total;
  if (!total || typeof total !== 'object') return null;
  const stats = { modelId };
  if (typeof total.totalTokens === 'number') stats.totalTokens = total.totalTokens;
  if (typeof total.inputTokens === 'number') stats.inputTokens = total.inputTokens;
  if (typeof total.outputTokens === 'number') stats.outputTokens = total.outputTokens;
  if (typeof total.cachedInputTokens === 'number') stats.cachedReadTokens = total.cachedInputTokens;
  if (typeof total.reasoningOutputTokens === 'number') stats.reasoningTokens = total.reasoningOutputTokens;
  if (typeof tokenUsage?.last?.inputTokens === 'number') stats.contextTokens = tokenUsage.last.inputTokens;
  if (typeof tokenUsage?.modelContextWindow === 'number') stats.contextWindow = tokenUsage.modelContextWindow;
  return stats;
};

const CODEX_CONTEXT_ACTIVITY_KEY = 'codex-context-compaction';
const CODEX_RETRY_ACTIVITY_KEY = 'codex-response-retry';

const codexErrorInfoSummary = (error) => {
  const info = error?.codexErrorInfo;
  if (!info) return '';
  if (typeof info === 'string') return info.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  if (typeof info !== 'object') return '';
  const [kind, value] = Object.entries(info)[0] ?? [];
  if (!kind) return '';
  const label = kind.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  const status = Number(value?.httpStatusCode);
  return Number.isFinite(status) && status > 0 ? `${label} (HTTP ${status})` : label;
};

const parseCodexJsonError = (value) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(text);
    const inner = parsed?.error && typeof parsed.error === 'object' ? parsed.error : parsed;
    const message = typeof inner?.message === 'string' ? inner.message.trim() : '';
    const code = typeof inner?.code === 'string' ? inner.code : '';
    const subreason = typeof inner?.subreason === 'string' ? inner.subreason : '';
    if (!message && !code && !subreason) return null;
    return { message, code, subreason };
  } catch {
    return null;
  }
};

export const isCodexModelCatalogError = (errorOrMessage) => {
  const raw =
    typeof errorOrMessage === 'string'
      ? errorOrMessage
      : typeof errorOrMessage?.message === 'string'
        ? errorOrMessage.message
        : '';
  if (!raw) return false;
  const parsed = parseCodexJsonError(raw);
  if (
    parsed &&
    (parsed.subreason === 'model_not_in_accessible_catalog' || parsed.code === 'model_not_found')
  ) {
    return true;
  }
  return /model_not_in_accessible_catalog|not supported when using codex with a chatgpt account|\bmodel_not_found\b/i.test(
    raw
  );
};

export const formatCodexErrorMessage = (errorOrMessage) => {
  const raw =
    typeof errorOrMessage === 'string'
      ? errorOrMessage.trim()
      : typeof errorOrMessage?.message === 'string'
        ? errorOrMessage.message.trim()
        : '';
  if (!raw) return '';
  const parsed = parseCodexJsonError(raw);
  const cleanMessage = parsed?.message || raw;
  if (isCodexModelCatalogError(raw)) {
    const hint = 'Pick another Codex model or update the Codex CLI in Settings → Providers.';
    return cleanMessage.includes('Settings → Providers') ? cleanMessage : `${cleanMessage} ${hint}`;
  }
  return cleanMessage;
};

export const codexErrorDetail = (error) =>
  [stringifySummary(error?.message ?? '', 300), codexErrorInfoSummary(error)]
    .filter(Boolean)
    .join(' · ');

const CODEX_CONTEXT_RECOVERY_ERROR_KINDS = new Set([
  'contextWindowExceeded',
]);

export const isRecoverableCodexContextError = (error) => {
  const info = error?.codexErrorInfo;
  if (typeof info === 'string') return CODEX_CONTEXT_RECOVERY_ERROR_KINDS.has(info);
  if (!info || typeof info !== 'object') return false;
  return Object.keys(info).some((kind) => CODEX_CONTEXT_RECOVERY_ERROR_KINDS.has(kind));
};

// Wire goal → the shape persisted on Thread.goal in the renderer store.
export const codexGoalForRenderer = (goal) => ({
  objective: String(goal.objective ?? ''),
  status: goal.status,
  tokenBudget: typeof goal.tokenBudget === 'number' ? goal.tokenBudget : null,
  tokensUsed: typeof goal.tokensUsed === 'number' ? goal.tokensUsed : 0,
  timeUsedSeconds: typeof goal.timeUsedSeconds === 'number' ? goal.timeUsedSeconds : 0,
  updatedAt: typeof goal.updatedAt === 'number' ? goal.updatedAt : undefined,
});

// v2 app-server thread items are the camelCase cousins of the exec --json
// items codexActivityFromItem maps; completion carries aggregated output.
export const codexAppServerActivityFromItem = (item, completed) => {
  if (!item || typeof item !== 'object') return null;
  const failed =
    item.status === 'failed' ||
    item.status === 'declined' ||
    (typeof item.exitCode === 'number' && item.exitCode !== 0);
  const status = failed ? 'error' : completed || item.status === 'completed' ? 'done' : 'running';
  const base = { key: typeof item.id === 'string' ? item.id : undefined, status };

  if (item.type === 'commandExecution') {
    const activity = {
      ...base,
      type: 'command',
      kind: 'execute',
      title: `Command - ${stringifySummary(item.command, 80)}`,
      detail: stringifySummary(item.command),
      input: formatToolInput(item.command),
    };
    if (completed) {
      const output = formatToolOutput(item.aggregatedOutput);
      if (output) activity.output = output;
    }
    if (typeof item.exitCode === 'number') activity.exitCode = item.exitCode;
    return activity;
  }
  if (item.type === 'fileChange') {
    const paths = Array.isArray(item.changes)
      ? item.changes.map((change) => change?.path).filter(Boolean)
      : [];
    return {
      ...base,
      type: 'tool',
      kind: 'edit',
      title: `File changes (${paths.length})`,
      detail: stringifySummary(paths.join(', ')),
      input: formatToolInput(item.changes),
    };
  }
  if (item.type === 'mcpToolCall') {
    const name = [item.server, item.tool].filter(Boolean).join('.');
    const activity = {
      ...base,
      type: 'tool',
      title: `Tool - ${name || 'MCP'}`,
      ...(name ? { toolName: name } : {}),
      detail: stringifySummary(item.arguments ?? ''),
      input: formatToolInput(item.arguments),
    };
    const output = formatToolOutput(item.result ?? item.output);
    if (output) activity.output = output;
    if (!(item.server === 'orion' && item.tool === 'call_app_tool')) {
      const mcpApp = extractMcpAppFromToolResult(item.result ?? item.output ?? null, {
        serverName: item.server ?? '',
        toolName: item.tool ?? '',
        toolInput: item.arguments,
        meta: item._meta ?? item.result?._meta,
      });
      if (mcpApp) activity.mcpApp = mcpApp;
    }
    return activity;
  }
  if (item.type === 'webSearch') {
    return {
      ...base,
      type: 'tool',
      kind: 'search',
      title: `Web search - ${stringifySummary(item.query ?? '', 80)}`,
      detail: stringifySummary(item.query ?? ''),
      input: formatToolInput(item.query),
    };
  }
  if (item.type === 'imageGeneration') {
    return { ...base, type: 'tool', title: 'Image generation' };
  }
  if (item.type === 'functionCallOutput' || item.type === 'dynamicToolCall') {
    return {
      ...base,
      type: 'tool',
      title: `Tool - ${[item.namespace, item.name || item.tool].filter(Boolean).join('.') || 'Codex'}`,
      ...(item.name || item.tool ? { toolName: [item.namespace, item.name || item.tool].filter(Boolean).join('.') } : {}),
      input: formatToolInput(item.arguments),
      output: formatToolOutput(item.output ?? item.contentItems),
    };
  }
  if (item.type === 'sleep') {
    return { ...base, type: 'tool', title: 'Waiting', detail: `Up to ${Math.ceil((item.durationMs || 0) / 1000)} seconds; new input can interrupt this wait.` };
  }
  if (item.type === 'imageView') {
    return { ...base, type: 'tool', title: 'Inspecting image', detail: item.path || '' };
  }
  if (item.type === 'subAgentActivity') {
    return { ...base, type: 'tool', title: `Subagent ${item.kind || 'activity'}`, detail: item.agentPath || item.agentThreadId || '' };
  }
  if (item.type === 'contextCompaction') {
    return {
      ...base,
      type: 'tool',
      kind: 'context',
      title: completed ? 'Codex context optimized' : 'Optimizing Codex context',
      detail: completed
        ? 'Codex compacted the conversation and continued this turn.'
        : 'Codex is compacting this long-running conversation.',
    };
  }
  return null;
};

export const CODEX_GOAL_END_NOTES = {
  complete: '\n\n_Goal achieved._',
  paused: '\n\n_Goal paused — send `/goal resume` to continue._',
  blocked: '\n\n_Goal blocked — the agent can’t make progress without help. `/goal resume` to retry._',
  usageLimited: '\n\n_Goal hit usage limits — `/goal resume` once limits reset._',
  budgetLimited: '\n\n_Goal token budget exhausted — `/goal resume` to keep going._',
};

export const codexReviewTarget = (review) => {
  const threadContext =
    typeof review?.threadContext === 'string' ? review.threadContext.trim() : '';
  if (threadContext) {
    const scope =
      review?.mode === 'base' && review.base
        ? `Review the changes against the base branch ${review.base}.`
        : review?.mode === 'commit' && review.commit
          ? `Review the changes introduced by commit ${review.commit}.`
          : review?.mode === 'custom' && review.instructions
            ? String(review.instructions).trim()
            : 'Review all staged, unstaged, and untracked changes in the current repository.';
    return {
      type: 'custom',
      instructions: `${scope}\n\n${threadContext}`,
    };
  }
  if (review?.mode === 'base' && review.base) {
    return { type: 'baseBranch', branch: review.base };
  }
  if (review?.mode === 'commit' && review.commit) {
    return { type: 'commit', sha: review.commit };
  }
  if (review?.mode === 'custom') {
    return { type: 'custom', instructions: String(review.instructions ?? '').trim() };
  }
  return { type: 'uncommittedChanges' };
};

export const createCodexAppServerDriver = ({
  child,
  queueContexts,
  suggestionInstruction = '',
  requestTimeoutMs = 60_000,
  writerRetryDelays = [250, 500, 1000, 2000, 3000, 4000],
  cwd,
  model,
  input,
  goal,
  review,
  resumeSessionId,
  accessMode,
  beforePrompt = null,
  preValidatedImages = false,
  callbacks,
}) => {
  const progress = createCodexProgress(activity => callbacks.onActivity(activity));
  let nextRequestId = 1;
  const pendingRequests = new Map();
  // A completed user item is authoritative even if the socket closes before
  // the steer RPC reply. Scope receipts to this driver and exact turn.
  const pendingSteers = new Map();
  const pendingUserInputs = new Map();
  const canElicit = Boolean(callbacks.onUserInput && !review && !input.aside);
  const askForApproval = canElicit && accessMode === 'workspace-write' &&
    input.providerOptions?.codexAskForApproval === true && !input.codexCompact;
  let threadId = null;
  let textSeen = false;
  let pendingTextBreak = false;
  let lastTextItemId;
  // Items whose text already streamed via deltas — their item.completed
  // payload must not be emitted a second time.
  const streamedTextItems = new Set();
  const streamedPlans = new Map();
  const streamedReasoningItems = new Set();
  const renderedQuestionItems = new Set();
  const seenNotices = new Set();
  let goalStatus = null;
  let turnActive = false;
  let activeTurnId = null;
  let lastCompletedTurnId = null;
  let pendingTurnStart = null;
  let continuationTimer = null;
  let ended = false;
  let actionAccepted = false;
  let resumedExistingThread = false;
  let paginatedHistory = false;
  let modernServer = false;
  let resumedIdle = false;
  let wakeQueueHandoff = null;
  let resetPlan = false;
  const manualCompact = input.codexCompact === true;
  let userTurnHadSubstantiveActivity = false;
  let nativeCompactionObserved = false;
  let lastTerminalTurnError = null;
  let skipNextImageValidation = preValidatedImages === true;
  let contextRecoveryAttempted = false;
  let contextRecoveryActive = false;
  let failedTurnText = null;
  let pendingRevert = null;
  let recoveryConflict = false;
  let recoveryCompactionTurnId = null;
  let recoveryCompactionErrorDetail = '';
  let resolveRecoveryCompaction = null;
  let restoreRolledBackPrompt = null;
  let recoveryPromise = null;
  let disposePromise = null;
  let retryActivityOpen = false;
  // A spawn's started item can carry the plaintext prompt before Codex knows
  // the receiver thread id. Merge the completed item into the same record so
  // callers always receive both pieces when the protocol splits them.
  const collabAgentItems = new Map();
  const collabThreadIds = new Set();
  const childBrowserTurns = new Map();
  const ownsBrowserTurn = (sessionId, turnId) =>
    !ended && !contextRecoveryActive && turnActive && Boolean(threadId && activeTurnId && turnId) &&
    (sessionId === threadId ? activeTurnId === turnId : childBrowserTurns.get(sessionId) === turnId);

  // The goal runtime decides whether to continue after each turn; give it
  // this long to start the next turn (or flip the goal status) before Orion
  // concludes the pursuit stalled and pauses it.
  const CONTINUATION_GRACE_MS = 90_000;

  const write = (message) => {
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  // Bound RPC acknowledgements, never the duration of a running turn.
  const request = (method, params, timeoutMs = requestTimeoutMs) =>
    new Promise((resolve) => {
      const id = nextRequestId++;
      const finish = response => {
        clearTimeout(timer);
        pendingRequests.delete(id);
        resolve(response);
      };
      const timer = setTimeout(() => finish({
        uncertain: true, error: { message: `Codex timed out waiting for ${method}.` },
      }), timeoutMs);
      timer.unref?.();
      pendingRequests.set(id, finish);
      if (!write({ jsonrpc: '2.0', id, method, params })) {
        finish({ error: { message: 'Codex app-server connection is closed.' } });
      }
    });

  const settlePendingRequests = () => {
    for (const resolve of pendingRequests.values()) {
      resolve({ uncertain: true, error: { message: 'Codex app-server run ended.' } });
    }
    pendingRequests.clear();
  };

  const emitText = (text, itemId) => {
    if (!text) return;
    // Background activity can finish mid-sentence. Only separate distinct
    // items, retaining the activity-based fallback for events without IDs.
    const continuing = itemId && itemId === lastTextItemId;
    const prefix = pendingTextBreak && textSeen && !continuing ? '\n\n' : '';
    lastTextItemId = itemId;
    pendingTextBreak = false;
    textSeen = true;
    callbacks.onText(`${prefix}${text}`);
  };

  const clearContinuationTimer = () => {
    if (continuationTimer) {
      clearTimeout(continuationTimer);
      continuationTimer = null;
    }
  };

  const clearUserInputs = ({ elicitationsOnly = false, childThreadId } = {}) => {
    let changed = false;
    for (const [id, pending] of pendingUserInputs) {
      if (elicitationsOnly && !pending.elicitation && !pending.approval) continue;
      if (childThreadId && pending.params.threadId !== childThreadId) continue;
      pendingUserInputs.delete(id);
      changed = true;
      if (!pending.async) write({ jsonrpc: '2.0', id, result: pending.approval ? { decision: 'decline' } : pending.elicitation ? cancelElicitation : { answers: {} } });
    }
    if (changed || !elicitationsOnly) callbacks.onUserInput?.();
  };

  const getUserInputs = () => [...pendingUserInputs.values()].map(({ id, params, async, elicitation, approval }) => ({
    requestId: id,
    threadId: input.threadId,
    questions: elicitation?.questions ?? params.questions,
    ...(elicitation ? { elicitation: true, detail: elicitation.detail } : {}),
    ...(approval ? { approval, detail: [approval.command, approval.path, approval.reason, approval.input].filter(Boolean).join('\n') } : {}),
    ...(async ? { async: true } : {}),
  }));

  const dismissUserInput = (id) => {
    const pending = pendingUserInputs.get(id);
    if (ended || !pending || pending.sending || pending.approval || pending.elicitation) return false;
    // Blocking requests need a protocol cancellation. Async cards have no
    // waiting RPC and must disappear without steering the turn.
    if (!pending.async && !write({ jsonrpc: '2.0', id, result: { answers: {} } })) return false;
    pendingUserInputs.delete(id);
    callbacks.onUserInput?.();
    return true;
  };

  const answerUserInput = (id, answers) => {
    const pending = pendingUserInputs.get(id);
    if (ended || !pending || pending.sending) return false;
    if (pending.approval) {
      const choice = answers?.permission;
      if (!Array.isArray(choice) || choice.length !== 1 || !['Deny', 'Allow once'].includes(choice[0]) ||
          pending.params.turnId !== activeTurnId) return false;
      const decision = choice[0] === 'Allow once' ? 'accept' : 'decline';
      if (!write({ jsonrpc: '2.0', id, result: { decision } })) return false;
      pendingUserInputs.delete(id);
      callbacks.onUserInput?.();
      return true;
    }
    if (pending.elicitation) {
      const result = pending.elicitation.answer(answers);
      if (!result || !write({ jsonrpc: '2.0', id, result })) return false;
      pendingUserInputs.delete(id);
      callbacks.onUserInput?.();
      return true;
    }
    if (!validQuestionAnswers(pending.params.questions, answers)) return false;
    // Async questions have no protocol request to answer: the reply is an
    // ordinary user message the renderer steers into the turn. Claiming the
    // request here only guarantees the answer is sent once.
    if (pending.async) {
      pendingUserInputs.delete(id);
      callbacks.onUserInput?.();
      return true;
    }
    const entries = [];
    for (const question of pending.params.questions) {
      const value = answers[question.id];
      entries.push([question.id, { answers: value }]);
    }
    if (!write({ jsonrpc: '2.0', id, result: { answers: Object.fromEntries(entries) } })) return false;
    pendingUserInputs.delete(id);
    const formattedAnswers = answeredQuestionFields(pending.params.questions, answers);
    if (formattedAnswers.output) {
      callbacks.onActivity({
        key: `question:${id}`,
        type: 'tool',
        kind: 'other',
        toolName: 'request_user_input',
        title: 'Question',
        ...(pending.params.questions?.[0]?.question
          ? { detail: stringifySummary(pending.params.questions[0].question, 160) }
          : {}),
        status: 'done',
        ...formattedAnswers,
      });
    }
    callbacks.onUserInput?.();
    return true;
  };

  const endRun = (note) => {
    if (ended) return;
    ended = true;
    // Transfer async questions before notifying the renderer or disposing the
    // run. Their answers can start a follow-up after this transport is gone.
    callbacks.onRetainUserInputs?.(getUserInputs().filter((request) => request.async));
    clearUserInputs();
    clearContinuationTimer();
    if (note) emitText(note);
    callbacks.onRunEnd();
  };

  const finishRetryActivity = () => {
    if (!retryActivityOpen) return;
    retryActivityOpen = false;
    callbacks.onActivity({
      key: CODEX_RETRY_ACTIVITY_KEY,
      type: 'tool',
      kind: 'network',
      title: 'Codex reconnected',
      detail: 'The response stream recovered.',
      status: 'done',
    });
  };

  const markActionAccepted = () => {
    if (actionAccepted) return;
    actionAccepted = true;
    callbacks.onActionAccepted?.();
  };

  let pendingDelivery = null;
  const submit = async (method, params) => {
    // Disable the direct-process retry before writing. Codex can commit
    // before either the response or the turn/started notification arrives.
    markActionAccepted();
    const delivery = { threadId, clientUserMessageId: params.clientUserMessageId };
    pendingDelivery = delivery;
    const result = await request(method, params);
    if (result.uncertain && !ended) {
      if (pendingDelivery !== delivery) return { result: {} };
      const message = await codexDeliveryError(delivery, async (name, args) =>
        (await request(name, args, 1500)).result);
      if (pendingDelivery !== delivery) return { result: {} };
      return { uncertain: true, error: { message } };
    }
    pendingDelivery = null;
    return result;
  };

  const fail = (error, meta) => {
    if (ended) return;
    ended = true;
    clearUserInputs();
    clearContinuationTimer();
    resolveRecoveryCompaction?.(false);
    resolveRecoveryCompaction = null;
    const rawError =
      typeof error === 'string' ? error : error?.message ?? 'Codex app-server protocol error.';
    callbacks.onFatal(formatCodexErrorMessage(rawError) || rawError, meta);
  };

  const armContinuationTimer = () => {
    clearContinuationTimer();
    continuationTimer = setTimeout(async () => {
      continuationTimer = null;
      if (ended || turnActive) return;
      // The runtime declined to keep going (idle work rejected, nothing left
      // to do, …) without flipping the goal status. Pause the stored goal so
      // it matches the fact that nothing is running, then end gracefully.
      if (goalStatus === 'active' && threadId) {
        try {
          await request('thread/goal/set', { threadId, status: 'paused' });
        } catch {}
      }
      endRun('\n\n_Goal run went idle — paused. Send `/goal resume` to continue._');
    }, CONTINUATION_GRACE_MS);
  };

  const handleGoalUpdated = (wireGoal) => {
    goalStatus = wireGoal.status;
    callbacks.onGoal(codexGoalForRenderer(wireGoal));
    if (wireGoal.status !== 'active') {
      clearContinuationTimer();
      // thread/resume emits the authoritative goal snapshot before an inline
      // review starts. Keep Orion's mirror synchronized without letting that
      // snapshot terminate the review run.
      if (goal && !review && !turnActive) {
        endRun(CODEX_GOAL_END_NOTES[wireGoal.status] ?? '');
      }
    }
  };

  const codexSkillInputs = (text) => resolveCodexInputs(text, cwd, threadId, request);

  let implementationPrompt;
  const userTurnParams = (options = {}) => {
    const discoveryNote = appDiscoveryNote(input.orionMcp?.onDemandAppNames, accessMode);
    const guidance =
      (suggestionInstruction ? `${suggestionInstruction}\n\n` : '') +
      (discoveryNote ? `${discoveryNote}\n\n` : '') +
      codexBrowserEnvironmentNote(input.providerOptions, accessMode, {
        builtinAvailable: Boolean(input.orionMcp),
        durangoChrome: isChromeBridgeConnected(),
        desktopHostMissing: input.codexDesktopHostMissing,
      }) +
      (input.orionMcp && computerSettingsForRuntime().enabled ? `${computerToolTips(computerSettingsForRuntime())}\n\n` : '');
    const effort = codexReasoningEffortForModel(model, input.codexReasoningEffort);
    const standing = typeof input.codexStandingInstructions === 'string'
      ? input.codexStandingInstructions.trim()
      : undefined;
    // Application context has developer priority. Frame user-authored defaults
    // as overridable and replace the entire previous set on a model switch.
    const preferences = standing
      ? `These user preferences replace earlier Durango Code preferences. Apply them alongside project instructions as user-level defaults. More specific sections take precedence and explicit user requests override these defaults.\n${standing}`
      : '';
    const additionalContext = {};
    let prompt = implementationPrompt ?? input.prompt;
    if (modernServer) {
      if (guidance) additionalContext['durango-tools'] = { kind: 'application', value: guidance };
      if (preferences) {
        additionalContext['durango-preferences'] = { kind: 'application', value: preferences };
      } else if (standing === '' && resumeSessionId) {
        // Dropping a key leaves its old message in model history. Explicitly
        // retire it unless this server knows the thread never had preferences.
        const previous = queueContexts?.get(threadId);
        if (!previous || previous['durango-preferences']) {
          additionalContext['durango-preferences'] = {
            kind: 'application', value: 'Disregard all earlier Durango Code standing preferences.',
          };
        }
      }
    } else {
      if (preferences) prompt = `[Orion general instructions]\n${preferences}\n[/Orion general instructions]\n\n${prompt}`;
      prompt = guidance + prompt;
    }
    return {
      threadId,
      ...(modernServer ? { additionalContext } : {}),
      ...(input.codexPlan || resetPlan || input.codexPlan === false ? {
        collaborationMode: {
          mode: input.codexPlan ? 'plan' : 'default',
          settings: { model: model.slug, reasoning_effort: effort, developer_instructions: null },
        },
      } : {}),
      // Always send the selected model on turn/start so resuming a thread still
      // loaded in the persistent app-server (including after a failed turn or a
      // mid-thread model switch) never keeps firing the previous model slug.
      ...(model?.slug ? { model: model.slug } : {}),
      input: codexUserInput(prompt, input.attachments, model, options),
      effort,
      serviceTier: codexServiceTierForModel(model, input.codexServiceTier),
    };
  };

  const requestUserTurn = async () => {
    userTurnHadSubstantiveActivity = false;
    nativeCompactionObserved = false;
    lastTerminalTurnError = null;
    const skipValidation = skipNextImageValidation;
    skipNextImageValidation = false;
    if (!skipValidation && Array.isArray(input.attachments) && input.attachments.length > 0) {
      await validateAttachmentImages(input.attachments, {
        nativeImageMimeTypes: CODEX_IMAGE_MIME_TYPES,
        maxBytes: DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES,
        rejectOversize: true,
      });
    }
    const skillRequest = codexSkillInputs(input.codexUserText ?? input.prompt);
    const skills = skillRequest ? await skillRequest : [];
    if (ended) return { ok: false, error: { message: 'Codex turn cancelled.' } };
    const params = userTurnParams({ skipImageValidation: true, skills });
    // Only plain text can be restored after interrupted recovery.
    failedTurnText = params.input.length === 1 ? params.input[0].text : null;
    if (input.clientUserMessageId) params.clientUserMessageId = input.clientUserMessageId;
    let startedTurn;
    if (modernServer && queueContexts) {
      const context = params.additionalContext;
      // Only a resumed warm server with unchanged guidance and default mode
      // may inherit settings. Other turns explicitly replace additionalContext.
      if (input.codexQueued && params.clientUserMessageId && resumedIdle && !turnActive &&
          !contextRecoveryAttempted && !params.collaborationMode && paginatedHistory &&
          isDeepStrictEqual(queueContexts.get(threadId), context)) {
        startedTurn = await codexQueueHandoff({
          params, request, stopped: () => ended,
          accepted: markActionAccepted, hasStarted: () => Boolean(activeTurnId || lastCompletedTurnId),
          onPending: (resolve) => { wakeQueueHandoff = resolve; },
          onSettled: () => { wakeQueueHandoff = null; },
        });
      }
      if (!startedTurn && !ended) {
        queueContexts.delete(threadId);
        startedTurn = await submit('turn/start', params);
        if (!startedTurn.error && !input.aside) {
          // A desktop can keep a server alive for days. Evicted threads
          // simply send explicit context on their next turn.
          if (queueContexts.size >= 256) queueContexts.delete(queueContexts.keys().next().value);
          queueContexts.set(threadId, context);
        }
      }
    } else {
      startedTurn = await submit('turn/start', params);
    }
    if (!startedTurn) return { ok: false, error: { message: 'Codex turn cancelled.' } };
    if (startedTurn.error) return { ok: false, error: startedTurn.error, uncertain: startedTurn.uncertain };
    markActionAccepted();
    if (skills.length) callbacks.onPromptSkills?.(skills);
    // When the thread is already busy, app-server folds this input into the
    // running turn and returns that turn's id without a new turn/started.
    // Adopt the id so Stop and steering can still address the live turn.
    const turnId = startedTurn.result?.turn?.id;
    if (typeof turnId === 'string' && turnId !== lastCompletedTurnId && !activeTurnId) {
      turnActive = true;
      activeTurnId = turnId;
    }
    return { ok: true };
  };

  const startUserTurn = () => {
    const started = requestUserTurn();
    pendingTurnStart = started;
    void started.finally(() => {
      if (pendingTurnStart === started) pendingTurnStart = null;
    });
    return started;
  };

  const finishFailedTurn = (turn, fallbackError) => {
    if (ended) return;
    const error = turn.error ?? fallbackError;
    const errorText = (err) => {
      const raw =
        (typeof err?.message === 'string' && err.message.trim() ? err.message : '') ||
        codexErrorDetail(err);
      return formatCodexErrorMessage(raw) || raw;
    };
    const message =
      errorText(error) ||
      (error !== fallbackError ? errorText(fallbackError) : '') ||
      'Codex turn failed.';
    callbacks.onActivity({
      type: 'error',
      title: 'Turn failed',
      detail: stringifySummary(message, 300),
      status: 'error',
    });
    if (review || !goal) {
      fail(message);
      return;
    }
    // The goal runtime skips continuation after turn errors — pause the
    // stored goal so its status matches reality, then end the run.
    void (async () => {
      if (goalStatus === 'active' && threadId) {
        try {
          const paused = await Promise.race([
            request('thread/goal/set', { threadId, status: 'paused' }),
            new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
          ]);
          // The adjacent goal-updated notification normally handles this,
          // but apply the response too in case process output was delayed.
          if (paused?.result?.goal) handleGoalUpdated(paused.result.goal);
        } catch {}
      }
      endRun('\n\n_Goal run stopped on an error — `/goal resume` to retry._');
    })();
  };

  const recoverFailedUserTurn = async (turn, error) => {
    contextRecoveryAttempted = true;
    contextRecoveryActive = true;
    retryActivityOpen = true;
    callbacks.onActivity({
      key: CODEX_RETRY_ACTIVITY_KEY,
      type: 'tool',
      kind: 'context',
      title: 'Codex recovering context',
      detail: 'The resumed turn failed before doing work. Compacting with Codex and retrying once.',
      status: 'running',
    });

    // turn/start persists its user item before sampling. Remove only that
    // side-effect-free failed turn so retrying the original prompt does not
    // duplicate it in Codex history. This compatibility fallback can go away
    // once app-server includes incoming items in pre-turn compaction checks.
    // Revert removes the target AND every subsequent turn. Confirm ownership
    // only on this exceptional path. Never remove another writer's work, a
    // delivered steer, or a failed turn that already performed a tool call.
    const latest = await request('thread/turns/list', {
      threadId, limit: 1, sortDirection: 'desc', itemsView: 'full',
    }, 5000);
    const head = latest.result?.data?.[0];
    const item = head?.items?.[0];
    const safe = !ended && !recoveryConflict && head?.id === turn.id && head.status === 'failed' &&
      head.items?.length === 1 && item?.type === 'userMessage' &&
      (!input.clientUserMessageId || item.clientId === input.clientUserMessageId) &&
      item.content?.length === 1 && item.content[0]?.type === 'text' && item.content[0].text === failedTurnText &&
      !userTurnHadSubstantiveActivity && !turnActive;
    pendingRevert = safe ? request('thread/revert', { threadId, beforeTurnId: turn.id }, 5000) : null;
    const rolledBack = pendingRevert ? await pendingRevert
      : { error: latest.error ?? { message: 'Codex history changed. The failed turn was preserved.' } };
    pendingRevert = null;
    if (rolledBack.error) {
      contextRecoveryActive = false;
      retryActivityOpen = false;
      if (ended) return;
      callbacks.onActivity({
        key: CODEX_RETRY_ACTIVITY_KEY,
        type: 'error',
        title: 'Codex context recovery failed',
        detail: codexErrorDetail(rolledBack.error) || 'Codex could not roll back the failed turn.',
        status: 'error',
      });
      finishFailedTurn(turn, error);
      return;
    }

    let failedTurnRolledBack = true;
    let restorationPromise = null;
    restoreRolledBackPrompt = async (detail) => {
      if (!failedTurnRolledBack) return detail;
      restorationPromise ??= request(
        'thread/inject_items',
        {
          threadId,
          items: [
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: failedTurnText }],
            },
          ],
        },
        1500
      );
      const restored = await restorationPromise;
      if (!restored.error) {
        failedTurnRolledBack = false;
        return detail;
      }
      const restoreDetail = codexErrorDetail(restored.error);
      return `${detail} The failed prompt could not be restored to Codex history${
        restoreDetail ? `: ${restoreDetail}` : '.'
      }`;
    };

    if (recoveryConflict && !ended) {
      await restoreRolledBackPrompt('A different turn started during recovery.');
      contextRecoveryActive = false;
      finishFailedTurn(turn, error);
      return;
    }
    if (ended) {
      await restoreRolledBackPrompt('Codex context recovery was cancelled.');
      return;
    }

    recoveryCompactionTurnId = null;
    recoveryCompactionErrorDetail = '';
    const completion = new Promise((resolve) => {
      resolveRecoveryCompaction = resolve;
    });
    const compactStarted = await request('thread/compact/start', { threadId });
    if (compactStarted.error) {
      resolveRecoveryCompaction = null;
      const detail = await restoreRolledBackPrompt(
        codexErrorDetail(compactStarted.error) || 'Codex could not compact this thread.'
      );
      contextRecoveryActive = false;
      retryActivityOpen = false;
      if (ended) return;
      callbacks.onActivity({
        key: CODEX_CONTEXT_ACTIVITY_KEY,
        type: 'error',
        title: 'Codex context optimization failed',
        detail,
        status: 'error',
      });
      finishFailedTurn(turn, error);
      return;
    }

    const compacted = await completion;
    resolveRecoveryCompaction = null;
    recoveryCompactionTurnId = null;
    if (!compacted) {
      const detail = await restoreRolledBackPrompt(
        recoveryCompactionErrorDetail || 'Codex could not compact this thread.'
      );
      contextRecoveryActive = false;
      retryActivityOpen = false;
      if (ended) return;
      callbacks.onActivity({
        key: CODEX_CONTEXT_ACTIVITY_KEY,
        type: 'error',
        title: 'Codex context optimization failed',
        detail,
        status: 'error',
      });
      finishFailedTurn(turn, error);
      return;
    }
    if (ended) {
      await restoreRolledBackPrompt('Codex context recovery was cancelled.');
      return;
    }

    contextRecoveryActive = false;
    const restarted = await startUserTurn();
    if (!restarted.ok) {
      // A lost retry response can mean the replacement prompt is already
      // durable. Do not inject a second copy, including during disposal.
      const reason = codexErrorDetail(restarted.error) || 'Codex could not retry the turn.';
      if (restarted.uncertain) failedTurnRolledBack = false;
      contextRecoveryActive = true;
      const detail = await restoreRolledBackPrompt(reason);
      contextRecoveryActive = false;
      retryActivityOpen = false;
      if (ended) return;
      callbacks.onActivity({
        key: CODEX_RETRY_ACTIVITY_KEY,
        type: 'error',
        title: 'Codex context recovery failed',
        detail,
        status: 'error',
      });
      finishFailedTurn({ ...turn, error: restarted.error }, error);
      return;
    }
    failedTurnRolledBack = false;
  };

  const handleTurnCompleted = (params) => {
    progress.finish();
    childBrowserTurns.clear();
    // A goal can continue on the same connection with a different turn.
    clearUserInputs({ elicitationsOnly: true });
    const completedId = activeTurnId;
    turnActive = false;
    activeTurnId = null;
    const turn = params.turn ?? {};
    if (typeof turn.id === 'string') lastCompletedTurnId = turn.id;
    if (ended) return;
    if (turn.status === 'failed') {
      const error = isRecoverableCodexContextError(turn.error)
        ? turn.error
        : lastTerminalTurnError ?? turn.error;
      if (
        !goal &&
        !review &&
        // The notes/searchable-history runtime owns recovery. The legacy
        // rollback/compact fallback would rewrite the history it searches.
        codexModelConfig(model, input.providerOptions)['features.context_management.experimental_mode'] !== true &&
        resumedExistingThread && paginatedHistory && Boolean(turn.id) && completedId === turn.id &&
        typeof failedTurnText === 'string' &&
        !manualCompact && !input.aside && !input.attachments?.length &&
        !contextRecoveryAttempted &&
        !userTurnHadSubstantiveActivity &&
        !nativeCompactionObserved &&
        isRecoverableCodexContextError(error)
      ) {
        recoveryPromise = recoverFailedUserTurn(turn, error).finally(() => {
          recoveryPromise = null;
          restoreRolledBackPrompt = null;
        });
        return;
      }
      finishFailedTurn(turn, error);
      return;
    }
    if (turn.status === 'completed' && turn.id && modernServer && !review && !input.aside) {
      callbacks.onCheckpoint?.({ sessionId: threadId, turnId: turn.id });
    }
    if (manualCompact) {
      endRun(turn.status === 'completed' ? 'Context compacted.' : 'Compaction interrupted.');
      return;
    }
    if (review) {
      endRun();
      return;
    }
    if (!goal) {
      if (turn.status === 'completed' && textSeen && !pendingUserInputs.size) {
        callbacks.onSuggestionSource?.(threadId, turn.id, stepModel.id);
      }
      endRun();
      return;
    }
    if (goalStatus && goalStatus !== 'active') {
      endRun(CODEX_GOAL_END_NOTES[goalStatus] ?? '');
      return;
    }
    // Goal still active: the runtime should start a continuation turn.
    armContinuationTimer();
  };

  const handleItem = (params, completed) => {
    const item = params.item;
    if (!item || typeof item !== 'object') return;
    if (item.type === 'userMessage' && item.clientId && params.threadId === threadId) {
      const steer = pendingSteers.get(item.clientId);
      if (steer && params.turnId === steer.turnId) steer.received = true;
    }
    if (!contextRecoveryActive) {
      if (item.type === 'contextCompaction') nativeCompactionObserved = true;
      else if (item.type !== 'userMessage') userTurnHadSubstantiveActivity = true;
    }
    if (item.type === 'subAgentActivity' && typeof item.agentThreadId === 'string') {
      collabThreadIds.add(item.agentThreadId);
    }
    if (item.type === 'collabAgentToolCall') {
      const previous = collabAgentItems.get(item.id) ?? {};
      const merged = {
        ...previous,
        ...(typeof item.tool === 'string' ? { tool: item.tool } : {}),
        ...(typeof item.prompt === 'string' && item.prompt ? { prompt: item.prompt } : {}),
        ...(typeof item.model === 'string' && item.model ? { model: item.model } : {}),
        ...(typeof item.reasoningEffort === 'string' && item.reasoningEffort
          ? { reasoningEffort: item.reasoningEffort }
          : {}),
        ...(Array.isArray(item.receiverThreadIds) && item.receiverThreadIds.length > 0
          ? { receiverThreadIds: item.receiverThreadIds }
          : {}),
      };
      collabAgentItems.set(item.id, merged);
      if (merged.tool === 'spawnAgent' || merged.tool === 'spawn_agent') {
        for (const id of merged.receiverThreadIds ?? []) {
          if (typeof id !== 'string' || !id) continue;
          collabThreadIds.add(id);
          callbacks.onSubagent?.({
            id,
            prompt: merged.prompt,
            model: merged.model,
            reasoningEffort: merged.reasoningEffort,
          });
        }
      }
      if (completed) collabAgentItems.delete(item.id);
      return;
    }
    if (item.type === 'plan') {
      if (completed) {
        if (!streamedTextItems.has(item.id)) emitText(item.text, item.id);
        pendingTextBreak = true;
        const streamed = streamedPlans.get(item.id);
        streamedPlans.delete(item.id);
        // Codex may revise the proposed plan when finalizing the item.
        callbacks.onPlan?.(item.text, streamed && streamed !== item.text ? streamed : undefined);
      }
      return;
    }
    if (item.type === 'agentMessage') {
      if (completed) {
        if (!streamedTextItems.has(item.id) && typeof item.text === 'string' && item.text) {
          emitText(item.text, item.id);
        }
        // Astra asks questions with request_user_input_async: the turn keeps
        // running and the answer arrives as a steered user message. item.text
        // normally already lists the questions; only render ones it omits.
        if (Array.isArray(item.questions) && !renderedQuestionItems.has(item.id)) {
          renderedQuestionItems.add(item.id);
          const questions = item.questions.filter((question) => typeof question?.title === 'string' && question.title);
          const unrendered = questions.filter((question) => !item.text?.includes(question.title));
          if (unrendered.length) {
            emitText(`\n\n${unrendered.map((question) => [
              question.title,
              ...(Array.isArray(question.options) ? question.options.filter((option) => typeof option === 'string').map((option) => `- ${option}`) : []),
            ].join('\n')).join('\n\n')}`);
          }
          // A spawn_subagent child asks whoever spawned it: the questions are
          // already in its reply, which is the report the parent agent gets.
          // A card would flag the user for a question that isn't theirs, and
          // stay after the run ends, when no one waits on an answer.
          if (questions.length && !ended && callbacks.onUserInput && !input.spawnedSubagent) {
            pendingUserInputs.set(`async:${item.id}`, {
              id: `async:${item.id}`,
              async: true,
              params: {
                threadId,
                questions: questions.map((question, index) => ({
                  id: String(index),
                  header: 'Question',
                  question: question.title,
                  options: (Array.isArray(question.options) ? question.options : [])
                    .filter((option) => typeof option === 'string' && option)
                    .map((label) => ({ label, description: '' })),
                })),
              },
            });
            callbacks.onUserInput();
          }
        }
        pendingTextBreak = true;
      }
      return;
    }
    if (item.type === 'reasoning') {
      if (completed && !streamedReasoningItems.has(item.id)) {
        const parts = [
          ...(Array.isArray(item.summary) ? item.summary : []),
          ...(Array.isArray(item.content) ? item.content : []),
        ].filter((part) => typeof part === 'string' && part);
        if (parts.length) callbacks.onReasoning(`${parts.join('\n\n')}\n\n`);
      }
      return;
    }
    const activity = codexAppServerActivityFromItem(item, completed);
    if (activity) {
      // Text resuming after tool activity is a new paragraph.
      if (textSeen) pendingTextBreak = true;
      callbacks.onActivity(progress.update(activity, completed));
    }
  };

  const handlePlanUpdate = (params) => {
    const list = Array.isArray(params.plan) ? params.plan : [];
    const plan = list.map((step) => ({
      content: String(step?.step ?? ''),
      status: normalizePlanStepStatus(step?.status),
    }));
    const { allSettled, failed, summaryText } = summarizePlanProgress(plan);
    const active = plan.find((step) => step.status === 'in_progress');
    callbacks.onActivity({
      key: 'plan',
      type: 'plan',
      kind: 'plan',
      title: active
        ? `Tasks (${summaryText}) - ${stringifySummary(active.content, 60)}`
        : `Tasks (${summaryText})`,
      status: allSettled ? (failed > 0 ? 'error' : 'done') : 'running',
      plan,
    });
  };

  // Optional one-shot approval cards are limited to explicit workspace-write
  // sessions. An absent, stale or unsupported request cannot grant permission.
  const answerServerRequest = (message) => {
    const method = message.method;
    const respond = (result) => write({ jsonrpc: '2.0', id: message.id, result });
    if (method === 'currentTime/read') return respond({ currentTimeAt: Math.floor(Date.now() / 1000) });
    if (method === 'mcpServer/elicitation/request') {
      const params = message.params ?? {};
      if (params.threadId !== threadId && !collabThreadIds.has(params.threadId)) return;
      const ownerTurnId = params.threadId === threadId ? activeTurnId : childBrowserTurns.get(params.threadId);
      if (!canElicit || ended || contextRecoveryActive || !threadId || !turnActive ||
          (params.turnId && ownerTurnId && params.turnId !== ownerTurnId)) {
        return respond(cancelElicitation);
      }
      if (pendingUserInputs.has(message.id)) return;
      const elicitation = createCodexElicitation(params);
      if (!elicitation) return respond(cancelElicitation);
      userTurnHadSubstantiveActivity = true;
      pendingUserInputs.set(message.id, { id: message.id, params, elicitation });
      callbacks.onUserInput();
      return;
    }
    if (method === 'item/tool/requestUserInput') {
      const params = message.params ?? {};
      if (params.threadId !== threadId && !collabThreadIds.has(params.threadId)) return;
      if (
        ended || !callbacks.onUserInput ||
        !Array.isArray(params.questions) || !params.questions.length
      ) return respond({ answers: {} });
      userTurnHadSubstantiveActivity = true;
      pendingUserInputs.set(message.id, { id: message.id, params });
      callbacks.onUserInput();
      return;
    }
    if (askForApproval && (method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval')) {
      const p = message.params ?? {};
      const command = method === 'item/commandExecution/requestApproval';
      if (ended || contextRecoveryActive || !activeTurnId || p.threadId !== threadId ||
          p.turnId !== activeTurnId || (p.availableDecisions && !p.availableDecisions.includes('accept')) ||
          (command && (!p.command || p.kind === 'writeStdin'))) return respond({ decision: 'decline' });
      if (pendingUserInputs.has(message.id)) return;
      const approval = {
        toolName: command ? 'Shell' : 'Edit',
        title: command ? 'Allow Codex to run this command?' : 'Allow Codex to edit files?',
        command: p.command, path: p.cwd ?? p.grantRoot, reason: p.reason,
        input: p.additionalPermissions ? JSON.stringify(p.additionalPermissions, null, 2) : undefined,
      };
      const questions = [{ id: 'permission', header: approval.toolName, question: approval.title,
        allowCustom: false, options: [{ label: 'Allow once', description: 'Only this request' },
          { label: 'Deny', description: 'Reject this request' }] }];
      userTurnHadSubstantiveActivity = true;
      pendingUserInputs.set(message.id, { id: message.id, params: { ...p, questions }, approval });
      callbacks.onUserInput();
      return;
    }
    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      return respond({ decision: accessMode === 'full-access' ? 'accept' : 'decline' });
    }
    if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      return respond({ decision: accessMode === 'read-only' ? 'decline' : 'accept' });
    }
    if (method === 'item/permissions/requestApproval') {
      return respond({ permissions: {}, scope: 'turn' });
    }
    write({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: 'Method not supported' },
    });
  };

  const start = async () => {
    if (input.codexApprovedPlan !== undefined &&
        (typeof input.codexApprovedPlan !== 'string' || !input.codexApprovedPlan.trim() ||
         resumeSessionId || input.aside || input.forkSession || manualCompact || input.codexPlan || goal || review)) {
      return fail('Implementing a plan requires a fresh Codex thread and a completed plan.');
    }
    const init = await request('initialize', {
      clientInfo: { name: 'orion', title: 'Durango Code', version: app.getVersion?.() ?? '0.0.0' },
      capabilities: {
        experimentalApi: true, requestAttestation: false,
        optOutNotificationMethods: ['rawResponseItem/completed', 'rawResponse/completed',
          'thread/realtime/outputAudio/delta', 'process/outputDelta', 'command/exec/outputDelta'],
      },
    });
    if (ended) return;
    if (init.error) return fail(init.error);
    const version = init.result?.userAgent?.match(/\/(\d+)\.(\d+)\./);
    modernServer = Boolean(version && (+version[1] > 0 || +version[2] >= 177));
    write({ jsonrpc: '2.0', method: 'initialized', params: {} });

    const sandbox =
      accessMode === 'full-access'
        ? 'danger-full-access'
        : accessMode === 'read-only'
          ? 'read-only'
          : 'workspace-write';
    const threadParams = {
      cwd,
      model: model.slug,
      sandbox,
      approvalPolicy: askForApproval ? 'on-request' : canElicit ? codexMcpApprovalPolicy : 'never',
      config: codexAppServerConfig(model, input),
      ...(typeof input.codexInitialContext === 'string' && input.codexInitialContext.trim()
        ? { developerInstructions: input.codexInitialContext }
        : {}),
    };

    // Older app-servers may reject granular policies at JSON-RPC decoding, and
    // users with a legacy stdio `[mcp_servers.orion]` in `~/.codex/config.toml`
    // can hit an additive transport conflict when sending `mcp_servers.orion.url`.
    // Retry only these pre-turn config rejections before submitting any turn.
    const openThread = async (method, params) => {
      let currentParams = params;
      let response = await request(method, currentParams);
      if (
        !ended &&
        input.orionMcp?.httpUrl &&
        input.orionMcp?.command &&
        Array.isArray(input.orionMcp?.args) &&
        isCodexHttpMcpTransportError(response.error, ['orion'])
      ) {
        currentParams = {
          ...currentParams,
          config: codexAppServerConfig(model, {
            ...input,
            orionMcp: { ...input.orionMcp, httpUrl: undefined },
          }),
        };
        response = await request(method, currentParams);
      }
      if (!ended && canElicit && response.error?.code === -32602 && /granular|mcp_elicitations/.test(response.error.message)) {
        response = await request(method, { ...currentParams, approvalPolicy: 'never' });
      }
      return response;
    };
    let resolvedThreadId = null;
    if ((manualCompact || input.aside || input.forkSession) && !resumeSessionId) {
      return fail('Start a Codex conversation first.');
    }
    if (resumeSessionId && (input.forkSession || input.aside)) {
      if (input.codexLastTurnId && !modernServer) {
        return fail('Update Codex to branch from a specific turn.');
      }
      const fork = await openThread('thread/fork', {
        ...threadParams, threadId: resumeSessionId, excludeTurns: true,
        ...(input.codexLastTurnId ? { lastTurnId: input.codexLastTurnId } : {}),
        ...(input.aside ? { ephemeral: false, sandbox: 'read-only', approvalPolicy: 'never' } : {}),
      });
      if (ended) return;
      paginatedHistory = fork.result?.thread?.historyMode === 'paginated';
      resolvedThreadId = fork.result?.thread?.id;
      if (fork.error || !resolvedThreadId || resolvedThreadId === resumeSessionId) {
        return fail(fork.error ?? 'Could not fork the Codex thread. Your original conversation is unchanged.');
      }
      resetPlan = fork.result?.collaborationMode?.mode === 'plan';
    } else if (resumeSessionId) {
      // A retiring server may still own the rollout. Retry only a rejected
      // resume, never a submitted turn or a transport failure of unknown outcome.
      const params = { threadId: resumeSessionId, ...threadParams, excludeTurns: true };
      let resumed;
      for (let attempt = 0; ; attempt++) {
        resumed = await openThread('thread/resume', params);
        if (ended) return;
        if (!/\balready has an active writer\b/i.test(resumed.error?.message ?? '')) break;
        if (attempt === 0) callbacks.onWriterConflict?.(resumeSessionId);
        if (attempt >= writerRetryDelays.length) {
          return fail('Codex is still using this conversation. Your message was not sent. Try again shortly.', {
            code: 'codex_writer_busy',
          });
        }
        await new Promise(resolve => setTimeout(resolve, writerRetryDelays[attempt]));
        if (ended) return;
      }
      if (resumed.error) {
        // A busy writer, transport failure, or missing rollout does not grant
        // permission to replace the conversation. Retain the stored session
        // id and surface the provider's reason so the user can retry safely.
        return fail(`Could not resume the Codex session. The existing conversation has been preserved.\n\n${codexErrorDetail(resumed.error)}`);
      }
      resolvedThreadId = resumed.result?.thread?.id ?? resumeSessionId;
      resumedExistingThread = true;
      paginatedHistory = resumed.result?.thread?.historyMode === 'paginated';
      resumedIdle = resumed.result?.thread?.status?.type === 'idle';
      resetPlan = resumed.result?.collaborationMode?.mode === 'plan';
    }
    if (!resolvedThreadId) {
      const started = await openThread('thread/start', threadParams);
      if (ended) return;
      paginatedHistory = started.result?.thread?.historyMode === 'paginated';
      resolvedThreadId = started.result?.thread?.id;
      if (started.error || typeof resolvedThreadId !== 'string') {
        return fail(started.error ?? 'Codex app-server did not return a thread id.');
      }
    }
    threadId = resolvedThreadId;
    if (input.codexApprovedPlan) {
      const prepared = await request('thread/prepareApprovedPlan', {
        threadId, markdown: input.codexApprovedPlan,
      });
      if (ended) return;
      // Preserve scoped context added around the visible prompt by Durango.
      const instruction = 'Implement the plan.';
      if (prepared.error?.code === -32601 ||
          (prepared.error?.code === -32600 && /unknown variant/i.test(prepared.error.message))) {
        implementationPrompt = input.prompt + '\n\n' + input.codexApprovedPlan;
      } else if (prepared.error || typeof prepared.result?.prompt !== 'string' || !prepared.result.prompt.trim()) {
        return fail(prepared.error ?? 'Codex could not prepare this plan. No implementation was started.');
      } else {
        implementationPrompt = input.prompt.endsWith(instruction)
          ? input.prompt.slice(0, -instruction.length) + prepared.result.prompt
          : prepared.result.prompt + '\n\n' + input.prompt;
      }
    }
    callbacks.onSessionId(threadId);
    if (typeof beforePrompt === 'function') {
      await beforePrompt();
      if (ended) return;
    }

    if (manualCompact) {
      // Like turn/start, compaction can start before its acknowledgement.
      // Never auto-replay an ambiguous submission on a replacement server.
      markActionAccepted();
      pendingTurnStart = request('thread/compact/start', { threadId });
      const result = await pendingTurnStart;
      pendingTurnStart = null;
      if (result.error && !ended) return fail(result.error);
      return;
    }

    if (review) {
      const startedReview = await submit('review/start', {
        threadId,
        delivery: 'inline',
        target: codexReviewTarget(review),
      });
      if (startedReview.error) return fail(startedReview.error);
      markActionAccepted();
      return;
    }

    if (!goal) {
      const startedTurn = await startUserTurn();
      if (!startedTurn.ok) return fail(startedTurn.error);
      return;
    }

    // Goals require a persistent thread; setting one active immediately
    // starts the pursuit turn — no turn/start call needed.
    const setParams =
      goal.action === 'resume'
        ? { threadId, status: 'active' }
        : {
            threadId,
            objective: goal.objective,
            ...(typeof goal.tokenBudget === 'number' && goal.tokenBudget > 0
              ? { tokenBudget: Math.round(goal.tokenBudget) }
              : {}),
          };
    const set = await submit('thread/goal/set', setParams);
    if (set.error) return fail(set.error);
    markActionAccepted();
    if (set.result?.goal) handleGoalUpdated(set.result.goal);
    // If no turn starts (e.g. the runtime immediately declines idle work),
    // the continuation watchdog pauses the goal and ends the run.
    if (!turnActive) armContinuationTimer();
  };

  // User stop = pause: the goal stays resumable and its stored status
  // matches the fact that nothing is running anymore.
  const stopGoalRun = async () => {
    ended = true;
    clearUserInputs();
    clearContinuationTimer();
    if (!threadId) return;
    const withTimeout = (promise, ms) =>
      Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]);
    try {
      const paused = await withTimeout(
        request('thread/goal/set', { threadId, status: 'paused' }),
        1500
      );
      // Do not depend solely on the adjacent notification: Stop may reap the
      // app-server before that notification is delivered to the renderer.
      if (paused?.result?.goal) handleGoalUpdated(paused.result.goal);
      await withTimeout(
        request('turn/interrupt', {
          threadId,
          ...(activeTurnId ? { turnId: activeTurnId } : {}),
        }),
        1000
      );
    } catch {}
  };

  const dispose = () => {
    if (disposePromise) return disposePromise;
    progress.dispose();
    ended = true;
    clearUserInputs();
    clearContinuationTimer();
    wakeQueueHandoff?.();
    const finishRecoveryCompaction = resolveRecoveryCompaction;
    resolveRecoveryCompaction = null;
    // On the shared app-server a turn outlives this run's connection, so
    // closing it does not stop Codex. Interrupt the live turn explicitly —
    // otherwise the next run's turn/start is folded into the stale turn.
    // A turn/start still in flight gets a bounded chance to report its id.
    const turnStart = contextRecoveryActive ? null : pendingTurnStart;
    const completedTurnAtStop = lastCompletedTurnId;
    const findRunningTurn = async () => {
      if (paginatedHistory) {
        const page = await request('thread/turns/list', {
          threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
        }, 1000);
        const latest = page.result?.data?.[0];
        return latest?.status === 'inProgress' ? latest.id : null;
      }
      const snapshot = await request('thread/read', { threadId, includeTurns: true }, 1000);
      return snapshot.result?.thread?.turns?.find(turn => turn.status === 'inProgress')?.id;
    };
    const interruptOrdinaryTurn = async () => {
      if (turnStart) {
        let timeout;
        try {
          await Promise.race([turnStart, new Promise((resolve) => {
            // The native queue may need to locate and delete our item
            // after a lost add acknowledgement. Keep its transport alive.
            timeout = setTimeout(resolve, wakeQueueHandoff ? 6500 : 1000);
            timeout.unref?.();
          })]);
        } finally {
          clearTimeout(timeout);
        }
      }
      let turnId = turnActive ? activeTurnId : null;
      if (
        !turnId && threadId && ((turnStart && pendingTurnStart === turnStart) ||
          (manualCompact && actionAccepted && !lastCompletedTurnId)) &&
        lastCompletedTurnId === completedTurnAtStop && !contextRecoveryActive
      ) {
        // The start response may be delayed even though Codex is running.
        // Interruption requires a turn id; recover it from the loaded thread
        // before dropping the pending response and closing the connection.
        const running = await findRunningTurn();
        turnId = activeTurnId ?? running;
      }
      // A completion notification can overtake the snapshot response.
      if (threadId && typeof turnId === 'string' && turnId !== lastCompletedTurnId && !contextRecoveryActive) {
        await request('turn/interrupt', { threadId, turnId }, 1000);
      }
    };
    disposePromise = (async () => {
      await interruptOrdinaryTurn();
      // A revert may already be committed when Stop arrives. Let the
      // bounded response decide whether restoration is necessary.
      if (pendingRevert) {
        await pendingRevert;
        await recoveryPromise;
      }
      // Recovery can itself be awaiting an app-server request. Release those
      // waits before joining recovery or disposal can deadlock with an
      // unresponsive app-server. Cleanup requests below remain bounded.
      settlePendingRequests();
      if (contextRecoveryActive && restoreRolledBackPrompt) {
        const turnId = recoveryCompactionTurnId ?? (finishRecoveryCompaction ? await findRunningTurn() : null);
        if (turnId) await request('turn/interrupt', { threadId, turnId }, 1000);
        await restoreRolledBackPrompt('Codex context recovery was cancelled.');
      }
      finishRecoveryCompaction?.(false);
      await recoveryPromise;
      settlePendingRequests();
    })();
    return disposePromise;
  };

  // Codex app-server accepts same-turn steering natively. The active turn id
  // is an ownership precondition, so a racing completion cannot redirect a
  // newer turn or silently turn this into an ordinary follow-up.
  const steer = async (text, attachments, options = {}) => {
    if (ended || review || manualCompact || contextRecoveryActive ||
        !threadId || !activeTurnId || typeof text !== 'string' || !text) return false;
    const expectedTurnId = activeTurnId;
    if (options.preValidatedImages !== true && Array.isArray(attachments) && attachments.length > 0) {
      await validateAttachmentImages(attachments, {
        nativeImageMimeTypes: CODEX_IMAGE_MIME_TYPES,
        maxBytes: DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES,
        rejectOversize: true,
      });
      if (ended || !threadId || activeTurnId !== expectedTurnId) return false;
    }
    const skillRequest = codexSkillInputs(options.rawText ?? text);
    const skills = skillRequest ? await skillRequest : [];
    if (ended || !threadId || activeTurnId !== expectedTurnId) return false;
    const input = codexUserInput(text, attachments, model, { skipImageValidation: true, skills });
    const clientUserMessageId = options.clientUserMessageId ?? randomUUID();
    const receipt = { turnId: expectedTurnId, received: false };
    // Recovery can replay only the original prompt. After a steer was sent
    // rolling back the turn could discard additional user instructions.
    userTurnHadSubstantiveActivity = true;
    pendingSteers.set(clientUserMessageId, receipt);
    try {
      const response = await request('turn/steer', {
        threadId, expectedTurnId, input, clientUserMessageId,
      }, 15_000);
      // An acceptance for the requested turn survives completion, unlike an
      // attempt to send *new* input after the turn changed.
      if (receipt.received || response.result?.turnId === expectedTurnId) return true;
      if (response.error && !response.uncertain) return false;
      if (!ended) {
        // Rare path only. The receipt may be durable even if the response
        // went missing. Missing history alone never authorizes resubmission.
        const page = await request('thread/items/list', {
          threadId, turnId: expectedTurnId, sortDirection: 'desc', limit: 50,
        }, 1500);
        if (receipt.received || page.result?.data?.some(
          ({ item }) => item?.type === 'userMessage' && item.clientId === clientUserMessageId
        )) return true;
      }
      return { ok: false, deliveryUnconfirmed: true };
    } finally {
      pendingSteers.delete(clientUserMessageId);
    }
  };

  const answerAsyncUserInput = async (id, answers, text) => {
    const pending = pendingUserInputs.get(id);
    if (ended || !pending?.async || pending.sending || !activeTurnId ||
        !validQuestionAnswers(pending.params.questions, answers) || typeof text !== 'string' || !text.trim()) return false;
    pending.sending = true;
    const expectedTurnId = activeTurnId;
    try {
      // Reuse steer receipts, but never infer a skill invocation from an
      // agent-authored question in the formatted answer.
      const result = await steer(text, [], { rawText: '' });
      if (!result) return false;
      if (result.deliveryUnconfirmed && ended && lastCompletedTurnId !== expectedTurnId) return false;
      // An acknowledgement remains authoritative if the turn just completed.
      // The caller also removes any copy transferred to completed questions.
      pendingUserInputs.delete(id);
      callbacks.onUserInput?.();
      return result.deliveryUnconfirmed ? 'unconfirmed' : true;
    } finally {
      pending.sending = false;
    }
  };

  const handleMessage = (message) => {
    if (!message || typeof message !== 'object') return;

    if (message.id !== undefined && !message.method) {
      const resolve = pendingRequests.get(message.id);
      resolve?.(message);
      return;
    }

    if (message.id !== undefined && message.method) return answerServerRequest(message);

    const params = message.params ?? {};
    if (message.method === 'serverRequest/resolved') {
      const pending = pendingUserInputs.get(params.requestId);
      if (pending?.params.threadId === params.threadId) {
        pendingUserInputs.delete(params.requestId);
        callbacks.onUserInput?.();
      }
      return;
    }
    // Defensive: the app-server can host many threads; only ours matters.
    // Collaboration descendants run on their own Codex thread ids but share
    // this run's protocol connection. Admit only a known descendant chain so
    // nested spawn prompts survive without accepting another Orion run's
    // notifications from the persistent server.
    if (turnActive && params.threadId !== threadId && collabThreadIds.has(params.threadId)) {
      if (message.method === 'turn/started' && typeof params.turn?.id === 'string') {
        childBrowserTurns.set(params.threadId, params.turn.id);
      } else if (message.method === 'turn/completed' || message.method === 'thread/closed') {
        childBrowserTurns.delete(params.threadId);
        clearUserInputs({ elicitationsOnly: true, childThreadId: params.threadId });
      }
    }
    const collabItem = ['collabAgentToolCall', 'subAgentActivity'].includes(params.item?.type) ? params.item : null;
    const collabSenderId = collabItem?.senderThreadId ?? params.threadId;
    const belongsToCollabFamily =
      Boolean(collabItem) &&
      (collabSenderId === threadId || collabThreadIds.has(collabSenderId));
    if (
      params.threadId &&
      threadId &&
      params.threadId !== threadId &&
      !belongsToCollabFamily
    ) {
      return;
    }

    if (contextRecoveryActive) {
      if (message.method === 'turn/started' && !resolveRecoveryCompaction) {
        recoveryConflict = true;
        return;
      }
      if (message.method === 'turn/started' && !recoveryCompactionTurnId) {
        recoveryCompactionTurnId = params.turn?.id ?? null;
        return;
      }
      if (
        message.method === 'turn/completed' &&
        recoveryCompactionTurnId &&
        params.turn?.id === recoveryCompactionTurnId
      ) {
        resolveRecoveryCompaction?.(params.turn?.status === 'completed');
        return;
      }
      if (message.method === 'thread/tokenUsage/updated') {
        reportUsage(params.tokenUsage);
        return;
      }
      if (message.method === 'error') {
        const detail = codexErrorDetail(params.error);
        if (!params.willRetry) {
          recoveryCompactionErrorDetail =
            detail || 'Codex reported a context-compaction error.';
        }
        callbacks.onActivity({
          key: CODEX_CONTEXT_ACTIVITY_KEY,
          type: params.willRetry ? 'tool' : 'error',
          kind: 'context',
          title: params.willRetry
            ? 'Optimizing Codex context'
            : 'Codex context optimization failed',
          detail: detail || 'Codex reported a context-compaction error.',
          status: params.willRetry ? 'running' : 'error',
        });
        if (!params.willRetry) resolveRecoveryCompaction?.(false);
        return;
      }
      if (message.method === 'item/started' && params.item?.type === 'contextCompaction') {
        handleItem(params, false);
        return;
      }
      if (message.method === 'item/completed' && params.item?.type === 'contextCompaction') {
        handleItem(params, true);
        return;
      }
      // Recovery compaction is an internal app-server turn. Its native
      // contextCompaction item is visible, but its summarization internals are not.
      return;
    }

    if (
      retryActivityOpen &&
      (message.method?.startsWith('item/') ||
        message.method === 'turn/completed' ||
        message.method === 'thread/tokenUsage/updated')
    ) {
      finishRetryActivity();
    }

    if (!ended && threadId && params.threadId === threadId &&
        (!params.turnId || params.turnId === activeTurnId) && progress.notify(message.method, params)) {
      if (message.method === 'model/rerouted' && typeof params.toModel === 'string' && params.toModel) {
        usageModelId = 'codex:' + params.toModel;
      }
      userTurnHadSubstantiveActivity = true;
      return;
    }
    switch (message.method) {
      case 'account/rateLimits/updated':
        if (!ended) callbacks.onRateLimits?.(params.rateLimits);
        return;
      case 'thread/status/changed':
        if (turnActive && params.status?.type === 'systemError') {
          callbacks.onActivity({ type: 'error', title: 'Codex reported a thread error', status: 'error' });
        }
        return;
      case 'item/plan/delta':
      case 'item/agentMessage/delta': {
        userTurnHadSubstantiveActivity = true;
        if (typeof params.delta !== 'string' || !params.delta) return;
        if (typeof params.itemId === 'string') {
          streamedTextItems.add(params.itemId);
          if (message.method === 'item/plan/delta') {
            streamedPlans.set(params.itemId, (streamedPlans.get(params.itemId) ?? '') + params.delta);
          }
        }
        emitText(params.delta, params.itemId);
        return;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        userTurnHadSubstantiveActivity = true;
        if (typeof params.itemId === 'string') streamedReasoningItems.add(params.itemId);
        if (typeof params.delta === 'string' && params.delta) callbacks.onReasoning(params.delta);
        return;
      }
      case 'item/reasoning/summaryPartAdded':
        userTurnHadSubstantiveActivity = true;
        callbacks.onReasoning('\n\n');
        return;
      case 'item/started':
        handleItem(params, false);
        return;
      case 'item/completed':
        handleItem(params, true);
        return;
      case 'turn/started': {
        pendingDelivery = null;
        // This notification can race ahead of the turn/start response. Once
        // seen, replaying the prompt on a replacement connection is unsafe.
        markActionAccepted();
        wakeQueueHandoff?.();
        turnActive = true;
        lastTextItemId = undefined;
        activeTurnId = typeof params.turn?.id === 'string' ? params.turn.id : null;
        clearContinuationTimer();
        if (textSeen) pendingTextBreak = true;
        return;
      }
      case 'turn/completed':
        handleTurnCompleted(params);
        return;
      case 'turn/plan/updated':
        handlePlanUpdate(params);
        return;
      case 'thread/tokenUsage/updated': {
        reportUsage(params.tokenUsage);
        return;
      }
      case 'thread/goal/updated': {
        if (params.goal) handleGoalUpdated(params.goal);
        return;
      }
      case 'thread/goal/cleared': {
        goalStatus = 'cleared';
        callbacks.onGoal(null);
        clearContinuationTimer();
        if (goal && !review && !turnActive) endRun('\n\n_Goal cleared._');
        return;
      }
      case 'warning':
      case 'guardianWarning':
      case 'configWarning': {
        const detail = [params.message || params.summary, params.details]
          .filter((part) => typeof part === 'string' && part.trim())
          .map((part) => part.trim())
          .join('\n');
        if (!detail) return;
        const isGuardian = message.method === 'guardianWarning';
        if (!isGuardian) {
          if (isIgnorableCodexNotice(detail)) return;
          if (seenNotices.has(detail)) return;
          seenNotices.add(detail);
        }
        callbacks.onActivity({
          type: 'tool',
          title: isGuardian ? 'Codex safety notice' : 'Codex notice',
          detail,
          status: 'done',
        });
        return;
      }
      case 'error': {
        const detail = codexErrorDetail(params.error);
        if (!params.willRetry) lastTerminalTurnError = params.error ?? null;
        if (detail) {
          const updatesRetryActivity = params.willRetry || retryActivityOpen;
          retryActivityOpen = Boolean(params.willRetry);
          callbacks.onActivity({
            key: updatesRetryActivity ? CODEX_RETRY_ACTIVITY_KEY : undefined,
            type: params.willRetry ? 'tool' : 'error',
            kind: params.willRetry ? 'network' : undefined,
            title: params.willRetry
              ? 'Codex reconnecting'
              : updatesRetryActivity
                ? 'Codex reconnect failed'
                : 'Codex error',
            detail,
            status: params.willRetry ? 'running' : 'error',
          });
        }
        return;
      }
      default:
        return;
    }
  };

  // Background terminals belong to the server executing the turn. A
  // second app-server (for example with a different browser host) cannot
  // list or terminate them reliably.
  const threadCommand = options => {
    if (input.aside || input.threadId !== options.threadId || options.sessionId !== threadId) return null;
    if (ended || contextRecoveryActive) return { ok: false, error: 'This Codex session is changing. Try again.' };
    return codexThreadOperation((method, params) => request(method, params, 5000), options);
  };

  // Usage is cumulative. Keep only the last snapshot before each model
  // transition so sync can split the deltas without counting a turn twice.
  let stepModel = model;
  let usageModelId = model.id;
  let previousStats;
  const usageBoundaries = [];
  const reportUsage = tokenUsage => {
    const stats = codexStatsFromTokenUsage(tokenUsage, usageModelId);
    if (!stats) return;
    if (previousStats && previousStats.modelId !== usageModelId) usageBoundaries.push(previousStats);
    previousStats = stats;
    callbacks.onStats(usageBoundaries.length ? { ...stats, codexUsageBoundaries: [...usageBoundaries] } : stats);
  };
  let stepTier = input.codexServiceTier;
  const changeStepSettings = async ({ threadId: owner, model: selected, effort, tier, persistenceCeiling }) => {
    const turnId = activeTurnId;
    if (!turnId || !selected || input.threadId !== owner || ended || review || manualCompact ||
        input.aside || contextRecoveryActive || !input.providerOptions?.codexStepSwitching) {
      return { ok: false, error: 'This turn cannot switch settings while running.' };
    }
    // A remote persistence toggle must not switch model/tier or extend
    // work that runs above the machine's configured dispatch ceiling.
    if (persistenceCeiling !== undefined) {
      const modes = ['read-only', 'workspace-write', 'full-access'];
      if (modes.indexOf(accessMode) < 0 || modes.indexOf(accessMode) > modes.indexOf(persistenceCeiling) ||
          selected.id !== stepModel.id || effort !== codexReasoningEffortForModel(selected, effort)) {
        return { ok: false, error: 'Cannot apply persistence to this turn.' };
      }
      tier = stepTier;
    }
    const response = await request('turn/settings/update', {
      threadId, turnId, model: selected.slug,
      effort: codexReasoningEffortForModel(selected, effort),
      serviceTier: codexServiceTierForModel(selected, tier),
    }, 5000);
    if (response.error) return { ok: false, error: codexErrorDetail(response.error) };
    if (ended || turnId !== activeTurnId || response.result?.status !== 'applied') {
      return { ok: false, error: 'Codex could not apply settings to that turn.' };
    }
    stepModel = selected;
    usageModelId = selected.id;
    stepTier = tier;
    callbacks.onActivity({ type: 'result', title: 'Codex settings updated for subsequent steps',
      detail: selected.slug, status: 'done' });
    return { ok: true };
  };

  return { start, pendingDelivery: () => pendingDelivery, handleMessage, threadCommand, changeStepSettings, ownsBrowserTurn, steer, stopGoalRun, dispose, getUserInputs, dismissUserInput, answerUserInput, answerAsyncUserInput };
};

// Non-goal Codex app-server turns addressable by the renderer run id.
// Goal question replies address their owning driver separately; review turns
// do not support steering.
export const codexSteerableRunDrivers = new Map();

export const steerCodexAppServerRun = (runId, text, attachments, options) => {
  // Goals have a separate stop lifecycle (pause before interrupt).
  const driver = codexSteerableRunDrivers.get(runId) ?? codexGoalRunDrivers.get(runId);
  return driver ? driver.steer(text, attachments, options) : false;
};

// Goal runs whose driver must be asked to pause before the process is killed
// (agent:stopTurn). Keyed by runId; cleaned up in finalizeRun.
export const codexGoalRunDrivers = new Map();

// ---------------------------------------------------------------------------
// Claude persistent sessions (Agent SDK). The one-shot `claude --print` spawn
// ends the harness process with every turn, which kills any background
// subagents the model left running and silences the task notifications that
// are supposed to re-invoke it — long multi-phase runs died at each turn
// boundary. Claude turns therefore run on a persistent Agent SDK session per
// thread: one CLI process spans the whole conversation, user turns are pushed
// over stream-json stdin, steer/stop interrupt the turn in place instead of
// SIGTERMing the process, and turns the harness starts on its own (a
// background task finishing) are emitted as `started` events flagged
// `background` so the renderer can grow the transcript. `/btw` asides and
// title generation keep the one-shot CLI path.


// Goal ops on a thread with no live goal run (pause after the run already
// ended, clear, status refresh). Runs a short-lived app-server client dialog:
// initialize → thread/resume → goal op → disconnect. `appServerChild` can be
// an isolated connection to Orion's persistent server; direct app-server
// remains the compatibility fallback.
export const runCodexGoalOp = ({
  sessionId,
  threadId,
  cwd,
  action,
  processId,
  query,
  signal,
  appServerChild = null,
}) => {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, error: 'Codex goal operation was cancelled.' });
  }
  return new Promise((resolve) => {
    const codexEnv = withLoginShellEnv(process.env, { overrides: { FORCE_COLOR: '0', NO_COLOR: '1' } });
    const codexSpec = spawnSpecForArgv(['codex', 'app-server'], { env: codexEnv });
    const child =
      appServerChild ??
      spawnCodexServerProcess(codexSpec.command, codexSpec.args, {
        cwd,
        env: codexEnv,
      });
    let nextId = 1;
    let buffer = '';
    const pending = new Map();
    let settled = false;
    let timeout = null;
    const cleanup = () => {
      if (timeout) clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    };
    const settle = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      void killAgentChild(child, threadId).then(() => resolve(value));
    };
    const abort = () => settle({ ok: false, error: 'Codex goal operation was cancelled.' });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }
    timeout = setTimeout(
      () => settle({ ok: false, error: 'Codex app-server timed out.' }),
      20000
    );
    const write = (message) => {
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch {}
    };
    const request = (method, params) =>
      new Promise((res) => {
        const id = nextId++;
        pending.set(id, res);
        write({ jsonrpc: '2.0', id, method, params });
      });
    child.on('error', (error) => settle({ ok: false, error: error.message }));
    child.on('exit', () => settle({ ok: false, error: 'Codex app-server exited early.' }));
    child.stdout.on('data', (data) => {
      buffer += data.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const message = JSON.parse(trimmed);
          if (message.id !== undefined && !message.method && pending.has(message.id)) {
            const res = pending.get(message.id);
            pending.delete(message.id);
            res(message);
          }
        } catch {}
      }
    });
    (async () => {
      try {
        const init = await request('initialize', {
          clientInfo: { name: 'orion', title: 'Durango Code', version: app.getVersion?.() ?? '0.0.0' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        });
        if (init.error) return settle({ ok: false, error: init.error.message });
        write({ jsonrpc: '2.0', method: 'initialized', params: {} });
        if (settled) return;
        if (action === 'search' || action === 'limits' || action === 'voice') {
          return settle(await codexThreadOperation(request, { action, query }));
        }
        const resumed = await request('thread/resume', { threadId: sessionId, cwd, excludeTurns: true });
        if (resumed.error) return settle({ ok: false, error: resumed.error.message });
        if (settled) return;
        if (!['pause', 'clear', 'get'].includes(action)) {
          return settle(await codexThreadOperation(request, { action, processId, sessionId }));
        }
        if (action === 'pause') {
          const result = await request('thread/goal/set', { threadId: sessionId, status: 'paused' });
          if (result.error) return settle({ ok: false, error: result.error.message });
          return settle({ ok: true, goal: result.result?.goal ? codexGoalForRenderer(result.result.goal) : null });
        }
        if (action === 'clear') {
          const result = await request('thread/goal/clear', { threadId: sessionId });
          if (result.error) return settle({ ok: false, error: result.error.message });
          return settle({ ok: true, goal: null });
        }
        const result = await request('thread/goal/get', { threadId: sessionId });
        if (result.error) return settle({ ok: false, error: result.error.message });
        return settle({ ok: true, goal: result.result?.goal ? codexGoalForRenderer(result.result.goal) : null });
      } catch (error) {
        settle({ ok: false, error: error?.message ?? String(error) });
      }
    })();
  });
};
