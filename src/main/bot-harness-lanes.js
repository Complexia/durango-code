import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { codexMcpBridgeConfig, foldCodexMcpServers } from './codex-config.js';
import {
  BOT_FINAL_INBOX_MAX_ROUNDS,
  BOT_REPLY_MESSAGES_MAX,
  botProjectsForLane,
  botProjectsNote,
  botReplyMessageId,
  botToolLabel,
  botWorkDir,
  formatBotFinalInbox,
  formatBotInbox,
  isRetryElsewhereError,
  loadableAppsNote,
  normalizeSilentReason,
  saveLaneAttachments,
  SILENT_BREAKING_TOOLS,
} from './bot-replies.js';
import {
  ATTACH_FILES_TOOL,
  createReplyFiles,
  finishReplyFiles,
  messageMediaOf,
  normalizeBotReplyForDedup,
  stripBotCardHistoryNotes,
} from './bot-reply-extras.js';
import {
  BOT_SESSION_MAX_TOKENS,
  BOT_SESSION_RESET_TOKENS,
  cutMiddle,
  estimateTextTokens,
  maxPromptTokensFromEnv,
  normalizeLaneSession,
  planBotPrompt,
  sessionBasis,
  splitMemorySection,
} from './bot-sessions.js';
import { selectFinalMessage } from '../report-clip.js';
import { closeAntigravitySession } from './antigravity-protocol.js';
import { ANTIGRAVITY_MIN_VERSION, antigravityVersionError, isAntigravityUnknownModelError } from './antigravity-driver.js';
import { removeAntigravitySessionFiles } from './antigravity-session-files.js';
import { getAntigravityClientVersion } from './antigravity-models-probe.js';
import { grokPermissionModeForAccessMode, grokSessionModeForAccessMode } from './grok-access-mode.js';
import { grokToolKindForName } from './grok-driver.js';
import { createWorkspaceBoundary } from './workspace-boundary.js';
import { validateAntigravityAgent } from './command-for-model.js';

// Bot replies on this machine's other harnesses: Codex (GPT), Antigravity
// (Gemini), Grok and Muse Code, the ones Durango Code threads already use.
// Claude models keep running on Claude Code (bot-replies.js
// createClaudeLaneRunner); this runner takes every other model a machine
// advertises (bot-harness-models.js).
//
// A reply behaves like a Claude Code one: the bot's tools come from a local
// MCP server (`durango_bot`, mcp-bridge.js registerBotToolsBridge) handed to
// the harness through its own supported intake; the reply streams as it is
// written and goes out as messages (the text before a tool call is a message
// of its own); messages that reach the bot meanwhile are handed to the
// running turn where the harness can take them mid-turn (Codex turn/steer,
// an Antigravity ACP session/prompt), and otherwise, and always before the
// final answer is posted, as a follow-up prompt in the same session; each
// bot keeps its harness session (bot-sessions.js), resumed by its next
// reply; a reply that can't run here (not installed, signed out, a usage
// limit, an error before anything was written) moves to the next place.
//
// Each harness is driven only through its documented interface:
// - Codex: `codex app-server` JSON-RPC (thread/start|resume, turn/start,
//   turn/steer; bot tools as an `mcp_servers.durango_bot` config entry).
// - Antigravity: `agy acp`, the Agent Client Protocol only (initialize,
//   session/new|resume|load with `mcpServers`, session/set_model,
//   session/prompt, session/cancel; the bot's instructions through the
//   `_meta.antigravity.systemPrompt.append` extension agy advertises in
//   initialize). Nothing else: no reading of agy's files, tokens or session
//   databases, no Google endpoints.
// - Grok: `grok agent stdio` ACP, the same way (no steering: its ACP has none).
// - Muse: `muse exec --json` (one run per prompt, `--session-id` to go on;
//   bot tools through Muse's settings file in a private config root).

export const HARNESS_HANDSHAKE_TIMEOUT_MS = 60_000;
/** Turn inactivity watchdog: abort a hung ACP/Codex turn after this long with no output or tool progress. */
export const HARNESS_TURN_INACTIVITY_TIMEOUT_MS = 5 * 60_000;
/** How long warm `agy acp` / `codex app-server` bot processes stay parked between turns (3–5 min). */
export const BOT_WARM_HARNESS_PROCESS_MS = 4 * 60_000;
/** Maximum warm harness processes kept alive concurrently on this machine. */
export const BOT_WARM_HARNESS_PROCESSES_MAX = 3;
/** Default concurrency cap for Antigravity bot lanes on one machine to avoid quota thrashing. */
export const BOT_ANTIGRAVITY_MAX_CONCURRENT = 2;
const WARM_HARNESS_PROVIDERS = new Set(['antigravity', 'codex']);
const FAILURE_MAX_CHARS = 500;
const STDERR_TAIL_CHARS = 4_000;
const BOT_TOOLS_SERVER = 'durango_bot';

/**
 * Effective local execution access mode for a bot lane, honoring `trustTier`
 * (`'supervised' | 'workspace-write' | 'full-access'`) and `externalAgentTurn`.
 * External webhook turns and `supervised` bots never run with Full access.
 */
export const effectiveLaneAccessMode = ({ accessMode = 'full-access', trustTier = null, externalAgentTurn = false } = {}) => {
  if (externalAgentTurn === true || trustTier === 'supervised') return 'read-only';
  if (trustTier === 'workspace-write') return 'workspace-write';
  if (trustTier === 'full-access') return 'full-access';
  return accessMode === 'read-only' || accessMode === 'workspace-write' || accessMode === 'full-access'
    ? accessMode
    : 'full-access';
};

/** Pool key for warm harness processes: keyed by (botId, providerId, modelId, cwd). */
export const warmHarnessPoolKey = ({ botId, providerId, modelId, cwd }) => {
  const safeBot = String(botId ?? '').trim() || 'bot';
  const safeProvider = String(providerId ?? '').trim() || 'harness';
  const safeModel = String(modelId ?? '').replace(/[^A-Za-z0-9_.-]/g, '_') || 'default';
  const cwdHash = crypto.createHash('sha256').update(String(cwd ?? '')).digest('hex').slice(0, 12);
  return `${safeBot}__${safeProvider}__${safeModel}__${cwdHash}`;
};

/**
 * Warm process pool for `agy acp` and `codex app-server` bot lanes, mirroring
 * `createWarmClaudeProcesses` in bot-replies.js. Keeps up to `maxSize` warm
 * processes alive for `idleMs` (3–5 minutes) so repeat replies reuse the warm
 * process & in-memory session cache instead of cold-spawning every turn.
 */
export const createWarmHarnessProcesses = ({
  idleMs = BOT_WARM_HARNESS_PROCESS_MS,
  maxSize = BOT_WARM_HARNESS_PROCESSES_MAX,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = () => Date.now(),
  log = () => {},
} = {}) => {
  const parked = new Map(); // key -> { proc, timer, parkedAt, unsubExit }
  let epoch = 0;
  const botEpochs = new Map(); // botId -> epoch
  const providerEpochs = new Map(); // providerId -> epoch

  const drop = (key, why) => {
    const entry = parked.get(key);
    if (!entry) return;
    parked.delete(key);
    clearTimer(entry.timer);
    try {
      entry.unsubExit?.();
    } catch {}
    void Promise.resolve(entry.proc.close?.()).catch(() => {});
    log(`closed the warm ${entry.proc.providerId || 'harness'} process of ${key} (${why})`);
  };

  const current = (ticket) =>
    !ticket ||
    (ticket.epoch === epoch &&
      ticket.botEpoch === (botEpochs.get(ticket.botId) ?? 0) &&
      ticket.providerEpoch === (providerEpochs.get(ticket.providerId) ?? 0));

  return {
    ticket(botId, providerId = '') {
      const id = str(botId);
      const pid = str(providerId);
      return {
        botId: id,
        providerId: pid,
        epoch,
        botEpoch: botEpochs.get(id) ?? 0,
        providerEpoch: providerEpochs.get(pid) ?? 0,
      };
    },
    park(key, proc, ticket = null) {
      drop(key, 'replaced');
      if (!current(ticket) || proc.session?.isClosed?.()) {
        void Promise.resolve(proc.close?.()).catch(() => {});
        log(`closed the ${proc.providerId || 'harness'} process of ${key} (${!current(ticket) ? 'forgotten during its reply' : 'already closed'})`);
        return false;
      }
      while (parked.size >= Math.max(1, maxSize)) {
        drop(parked.keys().next().value, 'too many warm processes');
      }
      if (proc.bindings) proc.bindings.current = null;
      const entry = { proc, timer: null, parkedAt: now(), unsubExit: null };
      parked.set(key, entry);
      entry.timer = setTimer(() => {
        if (parked.get(key) === entry) drop(key, 'idle');
      }, idleMs);
      entry.timer?.unref?.();
      if (typeof proc.session?.onExit === 'function') {
        entry.unsubExit = proc.session.onExit(() => {
          if (parked.get(key) === entry) drop(key, 'exited while idle');
        });
      }
      return true;
    },
    take(key, { sessionId, optionsKey }) {
      const entry = parked.get(key);
      if (!entry) return null;
      if (now() - entry.parkedAt >= idleMs) {
        drop(key, 'idle (the timer was asleep)');
        return null;
      }
      if (entry.proc.session?.isClosed?.()) {
        drop(key, 'closed while idle');
        return null;
      }
      parked.delete(key);
      clearTimer(entry.timer);
      try {
        entry.unsubExit?.();
      } catch {}
      if (entry.proc.sessionId !== sessionId || entry.proc.optionsKey !== optionsKey) {
        void Promise.resolve(entry.proc.close?.()).catch(() => {});
        log(`closed the warm ${entry.proc.providerId || 'harness'} process of ${key} (${entry.proc.sessionId !== sessionId ? 'another session' : 'other settings'})`);
        return null;
      }
      return entry.proc;
    },
    forget(key) {
      drop(key, 'forgotten');
    },
    forgetBot(botId) {
      const id = str(botId);
      if (!id) return;
      botEpochs.set(id, (botEpochs.get(id) ?? 0) + 1);
      for (const [key, entry] of [...parked.entries()]) {
        if (entry.proc.botId === id || key === id || key.startsWith(`${id}__`)) drop(key, 'forgotten');
      }
    },
    forgetProvider(providerId, why = 'provider unavailable') {
      const pid = str(providerId);
      if (!pid) return;
      providerEpochs.set(pid, (providerEpochs.get(pid) ?? 0) + 1);
      for (const [key, entry] of [...parked.entries()]) {
        if (entry.proc.providerId === pid) drop(key, why);
      }
    },
    closeAll(why = 'shutting down') {
      epoch += 1;
      for (const key of [...parked.keys()]) drop(key, why);
    },
    get size() {
      return parked.size;
    },
  };
};

/**
 * Appended to non-Claude machine bot replies' instructions: Durango account
 * connectors and Durango Code MCP servers load on demand through `load_tools`
 * and `call_app_tool` on the `durango_bot` MCP server, next to this machine's
 * files.
 */
export const BOT_HARNESS_CONNECTORS_NOTE = [
  '## Connectors',
  "Your Durango account's connected apps (such as `durango-notion` and others) and any MCP servers connected to Durango Code are available directly in your replies on this machine, next to its files, through `load_tools` and `call_app_tool` on your `durango_bot` MCP server. Use `load_tools({})` to list apps or `load_tools({ apps: [app], query: \"keywords\" })` for matching tool schemas, then `call_app_tool({ app, tool, arguments })`. Use them directly here — don't hand work that uses them to a Durango Code thread or a cloud task just for connector access.",
].join('\n\n');

const str = (value) => (typeof value === 'string' ? value : '');
const shorten = (value, max = FAILURE_MAX_CHARS) => {
  const text = String(value ?? '').trim();
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
};

/** A harness that can't take this reply: `retryElsewhere` → the next place runs it; `resumeFailed` → start over fresh. */
export class HarnessError extends Error {
  constructor(message, { retryElsewhere = false, resumeFailed = false } = {}) {
    super(message);
    this.name = 'HarnessError';
    this.retryElsewhere = retryElsewhere;
    this.resumeFailed = resumeFailed;
  }
}

const errorText = (error) =>
  typeof error === 'string' ? error : str(error?.message) || str(error?.data?.message) || (error ? JSON.stringify(error).slice(0, 400) : '');

// An upstream API failure Antigravity reports as a turn's text (either the whole
// answer or the trailing assistant segment after the last tool call) with a clean
// end_turn: one error line in agy's own shape ("Error 429, Message: …, Status:
// RESOURCE_EXHAUSTED" or "UNAVAILABLE (code 503): …"). A reply that merely talks
// about such an error in prose isn't one.
const API_ERROR_TEXT = /^\s*(?:Error \d{3}, Message: [^\n]+, Status: [A-Z_0-9]+[^\n]*|[A-Z_]{4,} \(code \d{3}\): [^\n]+)\s*$/;
const API_ERROR_MAX_CHARS = 2_000;
/**
 * Is this assistant text segment (whole answer or trailing segment after tool
 * calls) an upstream API error line?
 */
export const isApiErrorAnswer = (text, _toolsRan = 0) => {
  const value = String(text ?? '');
  return value.length > 0 && value.length <= API_ERROR_MAX_CHARS && API_ERROR_TEXT.test(value);
};
/** An upstream error that means "not now" (quota, rate limit, overloaded): the harness is left out for a while. */
export const isApiLimitError = (text) => /\b(?:429|503)\b|RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|UNAVAILABLE|rate.?limit|quota/i.test(String(text ?? ''));

/** The instructions folded into a fresh session's first prompt, for a harness with no system prompt of its own. */
export const botInstructionsBlock = (instructions) =>
  instructions.trim()
    ? `<bot_instructions>\nYou are answering as a Durango bot. Follow these instructions for this whole conversation:\n\n${instructions.trim()}\n</bot_instructions>\n\n`
    : '';

// --- a line-delimited JSON-RPC peer over a child's stdio -------------------------------

/**
 * child: { stdin, stdout, stderr, on('exit'|'error'), kill() }.
 * onRequest(message) → result (or a Promise of it; throw for an error reply);
 * onNotification(message). → { request(method, params, { timeoutMs }), notify, close, closed, stderrTail }
 */
export const createJsonRpcPeer = (child, { onRequest = () => null, onNotification = () => {}, onExit = () => {} } = {}) => {
  let nextId = 1;
  const pending = new Map();
  let buffer = '';
  let closed = false;
  let stderrTail = '';
  const write = (message) => {
    if (closed) return false;
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  };
  const settleAll = (reason) => {
    for (const resolve of pending.values()) resolve({ error: { message: reason } });
    pending.clear();
  };
  const handleLine = (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.id !== undefined && message.id !== null && !message.method) {
      const resolve = pending.get(message.id);
      if (resolve) {
        pending.delete(message.id);
        resolve(message);
      }
      return;
    }
    if (message.id !== undefined && message.id !== null && message.method) {
      Promise.resolve()
        .then(() => onRequest(message))
        .then(
          (result) =>
            result === undefined
              ? write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not supported' } })
              : write({ jsonrpc: '2.0', id: message.id, result }),
          (error) => write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: errorText(error) || 'failed' } })
        );
      return;
    }
    if (message.method) onNotification(message);
  };
  child.stdout?.on('data', (data) => {
    buffer += data.toString();
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) handleLine(line);
    }
  });
  child.stderr?.on('data', (data) => {
    stderrTail = `${stderrTail}${data}`.slice(-STDERR_TAIL_CHARS);
  });
  const ended = (reason) => {
    if (closed) return;
    closed = true;
    settleAll(reason);
    onExit(reason);
  };
  // 'close' comes once stdout is drained (its last lines handled); 'exit' alone
  // only after a moment, for a process whose pipes a child of its holds open.
  child.on?.('close', (code) => ended(`The process exited (${code ?? 'signal'}).`));
  child.on?.('exit', (code) => {
    const timer = setTimeout(() => ended(`The process exited (${code ?? 'signal'}).`), 1_500);
    timer.unref?.();
  });
  child.on?.('error', (error) => ended(error?.message ?? 'The process failed to start.'));
  return {
    request: (method, params, { timeoutMs = 0 } = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        let timer = null;
        pending.set(id, (message) => {
          if (timer) clearTimeout(timer);
          resolve(message);
        });
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            if (pending.delete(id)) resolve({ error: { message: `${method} timed out.` } });
          }, timeoutMs);
          timer.unref?.();
        }
        if (!write({ jsonrpc: '2.0', id, method, params })) {
          pending.delete(id);
          if (timer) clearTimeout(timer);
          resolve({ error: { message: 'The connection is closed.' } });
        }
      }),
    notify: (method, params) => write({ jsonrpc: '2.0', method, params }),
    get closed() {
      return closed;
    },
    stderrTail: () => stderrTail,
    close: () => {
      ended('Closed.');
      try {
        child.stdin?.end?.();
      } catch {}
      try {
        child.kill?.();
      } catch {}
    },
  };
};

/**
 * While a harness opens (a handshake can take a minute): an abort closes the
 * connection, and every step after an await checks it. → { check(), done() }
 */
const abortWhileOpening = (signal, close) => {
  const onAbort = () => close();
  signal?.addEventListener?.('abort', onAbort, { once: true });
  return {
    check: () => {
      if (signal?.aborted) {
        close();
        throw new HarnessError('The reply was stopped while the harness was starting.');
      }
    },
    done: () => signal?.removeEventListener?.('abort', onAbort),
  };
};

const signInText = /not (?:logged|signed) in|log ?in|sign ?in|authenticat|auth(?:entication)? required|unauthori[sz]ed|credentials|oauth|api key/i;

/** Does a harness error mean "not here, now" (move the reply) rather than "this reply failed"? */
export const isHarnessUnavailableError = (text) => isRetryElsewhereError(text) || signInText.test(String(text ?? ''));

// --- Codex: `codex app-server` -------------------------------------------------------

const CODEX_TEXTLESS_ITEMS = new Set(['agentMessage', 'reasoning', 'userMessage', 'contextCompaction', 'plan', 'hookPrompt']);

/**
 * deps: spawnProcess(argv, { cwd, env }) → child. open() → a session (see
 * createHarnessLaneRunner). Full access: danger-full-access sandbox and no
 * approvals (nobody is at the machine during a bot reply; the person's choice).
 */
export const createCodexBotHarness = ({
  spawnProcess,
  clientVersion = '0.0.0',
  handshakeTimeoutMs = HARNESS_HANDSHAKE_TIMEOUT_MS,
  turnInactivityTimeoutMs = HARNESS_TURN_INACTIVITY_TIMEOUT_MS,
  getMcpRuntimeConfig = null,
}) => ({
  id: 'codex',
  steers: true,
  async open({ cwd, model, effort, accessMode = 'full-access', trustTier = null, externalAgentTurn = false, instructions, resumeSessionId, mcp, onEvent, signal }) {
    if (signal?.aborted) throw new HarnessError('The reply was stopped before Codex started.');
    const effectiveMode = effectiveLaneAccessMode({ accessMode, trustTier, externalAgentTurn });
    const sandbox =
      effectiveMode === 'read-only'
        ? 'read-only'
        : effectiveMode === 'workspace-write'
          ? 'workspace-write'
          : 'danger-full-access';
    let emitEvent = typeof onEvent === 'function' ? onEvent : () => {};
    const exitListeners = new Set();
    let inactivityTouch = () => {};
    let threadId = null;
    let activeTurnId = null;
    let turnWaiter = null;
    let lastError = null;
    let contextTokens = 0;
    let usage = null;
    const child = spawnProcess(['codex', 'app-server'], { cwd: os.homedir() });
    const peer = createJsonRpcPeer(child, {
      onRequest: (message) => {
        inactivityTouch();
        const method = message.method;
        if (method === 'currentTime/read') return { currentTimeAt: Math.floor(Date.now() / 1000) };
        if (method === 'item/tool/requestUserInput') return { answers: {} };
        if (/requestApproval$|Approval$/.test(method)) {
          return { decision: effectiveMode === 'read-only' ? 'decline' : 'accept' };
        }
        return undefined;
      },
      onNotification: (message) => {
        inactivityTouch();
        const params = message.params ?? {};
        if (params.threadId && threadId && params.threadId !== threadId) return;
        switch (message.method) {
          case 'item/agentMessage/delta':
            if (typeof params.delta === 'string' && params.delta) emitEvent({ type: 'text', delta: params.delta });
            return;
          case 'item/started': {
            const item = params.item ?? {};
            if (item.type === 'agentMessage') emitEvent({ type: 'text-break' });
            else if (item.type && !CODEX_TEXTLESS_ITEMS.has(item.type) && item.id) {
              emitEvent({ type: 'tool-start', id: String(item.id), name: str(item.tool) || str(item.server && `${item.server}.${item.tool}`) || item.type });
            }
            return;
          }
          case 'item/completed': {
            const item = params.item ?? {};
            if (item.type && !CODEX_TEXTLESS_ITEMS.has(item.type) && item.id) emitEvent({ type: 'tool-end', id: String(item.id) });
            return;
          }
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
                ? { ok: true, contextTokens, usage }
                : { ok: false, error: errorText(turn.error) || lastError || `Codex turn ${turn.status || 'ended'}.`, cancelled: turn.status === 'interrupted' }
            );
            return;
          }
          case 'thread/tokenUsage/updated': {
            const last = params.tokenUsage?.last ?? params.tokenUsage?.total ?? null;
            if (last) {
              contextTokens = Number(last.inputTokens ?? 0) + Number(last.outputTokens ?? 0) || contextTokens;
              usage = {
                input: Math.max(0, Number(last.inputTokens ?? 0) - Number(last.cachedInputTokens ?? 0)),
                cacheRead: Number(last.cachedInputTokens ?? 0),
                output: Number(last.outputTokens ?? 0),
              };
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
        for (const listener of [...exitListeners]) {
          try {
            listener(reason);
          } catch {}
        }
        const waiter = turnWaiter;
        turnWaiter = null;
        waiter?.({ ok: false, error: lastError || `Codex stopped: ${reason}\n${peer.stderrTail()}` });
      },
    });
    const fail = (error, options) => {
      const text = errorText(error) || 'Codex did not start.';
      peer.close();
      throw new HarnessError(`${text}\n${peer.stderrTail()}`.trim(), { retryElsewhere: isHarnessUnavailableError(`${text}\n${peer.stderrTail()}`), ...options });
    };
    const opening = abortWhileOpening(signal, () => peer.close());
    let resumed = false;
    try {
    const init = await peer.request(
      'initialize',
      { clientInfo: { name: 'durango-code-bots', title: 'Durango Code bots', version: clientVersion }, capabilities: { experimentalApi: true } },
      { timeoutMs: handshakeTimeoutMs }
    );
    opening.check();
    if (init.error) fail(init.error, { retryElsewhere: true });
    peer.notify('initialized', {});
    const runtimeMcpConfig =
      typeof getMcpRuntimeConfig === 'function'
        ? await Promise.resolve(getMcpRuntimeConfig({ cwd })).catch(() => ({}))
        : {};
    opening.check();
    const config = {
      ...(effort ? { model_reasoning_effort: effort } : {}),
      'tools.web_search': true,
      ...(runtimeMcpConfig && typeof runtimeMcpConfig === 'object' ? runtimeMcpConfig : {}),
      // Prefer the loopback HTTP bridge when available; the bot's own tools are
      // pre-approved because nobody is present to answer approval prompts.
      ...codexMcpBridgeConfig(BOT_TOOLS_SERVER, mcp, { toolTimeoutSec: 3600 }),
    };
    // Codex rejects a config map mixing an `mcp_servers` table with dotted
    // `mcp_servers.<name>.<key>` entries or mixed stdio/HTTP keys. Fold safely.
    foldCodexMcpServers(config);
    const threadParams = {
      cwd,
      model: model.slug,
      sandbox,
      approvalPolicy: 'never',
      config: { ...(model?.slug ? { model: model.slug } : {}), ...config },
      ...(instructions ? { developerInstructions: instructions } : {}),
    };
    if (resumeSessionId) {
      const response = await peer.request('thread/resume', { threadId: resumeSessionId, ...threadParams, excludeTurns: true }, { timeoutMs: handshakeTimeoutMs });
      opening.check();
      // Signed out is the machine's problem, not the session's: move the reply.
      if (response.error) fail(response.error, isHarnessUnavailableError(errorText(response.error)) ? {} : { resumeFailed: true });
      threadId = response.result?.thread?.id ?? resumeSessionId;
      resumed = true;
    } else {
      const response = await peer.request('thread/start', threadParams, { timeoutMs: handshakeTimeoutMs });
      opening.check();
      threadId = response.result?.thread?.id ?? null;
      if (response.error || typeof threadId !== 'string') fail(response.error ?? 'Codex did not return a thread id.');
    }
    } finally {
      opening.done();
    }
    const input = (text) => [{ type: 'text', text }];
    return {
      sessionId: threadId,
      resumed,
      instructionsApplied: true,
      async prompt(text) {
        lastError = null;
        let inactivityTimer = null;
        const clearInactivity = () => {
          if (inactivityTimer) clearTimeout(inactivityTimer);
          inactivityTimer = null;
        };
        const armInactivity = () => {
          clearInactivity();
          if (!(turnInactivityTimeoutMs > 0)) return;
          inactivityTimer = setTimeout(() => {
            inactivityTimer = null;
            const waiter = turnWaiter;
            turnWaiter = null;
            if (activeTurnId) {
              void peer.request('turn/interrupt', { threadId, turnId: activeTurnId }, { timeoutMs: 2_000 }).catch(() => {});
            }
            peer.close();
            waiter?.({ ok: false, timedOut: true, error: 'Codex turn timed out after inactivity.' });
          }, turnInactivityTimeoutMs);
        };
        inactivityTouch = armInactivity;
        armInactivity();
        try {
          const done = new Promise((resolve) => {
            turnWaiter = resolve;
          });
          const started = await peer.request(
            'turn/start',
            {
              threadId,
              ...(model?.slug ? { model: model.slug } : {}),
              input: input(text),
              ...(effort ? { effort } : {}),
            },
            { timeoutMs: handshakeTimeoutMs }
          );
          if (started.error) {
            turnWaiter = null;
            return { ok: false, error: errorText(started.error) };
          }
          if (typeof started.result?.turn?.id === 'string' && !activeTurnId) activeTurnId = started.result.turn.id;
          return await done;
        } finally {
          clearInactivity();
          inactivityTouch = () => {};
        }
      },
      async steer(text) {
        if (!activeTurnId) return false;
        inactivityTouch();
        const expectedTurnId = activeTurnId;
        const response = await peer.request('turn/steer', { threadId, expectedTurnId, input: input(text) });
        return !response.error && response.result?.turnId === expectedTurnId;
      },
      async cancel() {
        if (activeTurnId) await peer.request('turn/interrupt', { threadId, turnId: activeTurnId }, { timeoutMs: 3_000 });
      },
      touch: () => inactivityTouch(),
      setEventHandler: (fn) => {
        emitEvent = typeof fn === 'function' ? fn : () => {};
      },
      isClosed: () => peer.closed,
      onExit: (fn) => {
        if (typeof fn !== 'function') return () => {};
        exitListeners.add(fn);
        return () => exitListeners.delete(fn);
      },
      close: () => peer.close(),
    };
  },
});

// --- ACP: Antigravity (`agy acp`) and Grok (`grok agent stdio`) ------------------------

/**
 * deps: spawnProcess(argv, { cwd, env }) → child; provider 'antigravity' | 'grok'.
 * The lane's model is set with session/set_model (`model.acpModelId`, e.g.
 * agy's "gemini-4-neon-high") or, for Grok, its `-m` flag.
 */
export const createAcpBotHarness = ({
  provider,
  spawnProcess,
  clientVersion = null,
  handshakeTimeoutMs = HARNESS_HANDSHAKE_TIMEOUT_MS,
  turnInactivityTimeoutMs = HARNESS_TURN_INACTIVITY_TIMEOUT_MS,
  getAntigravityOptions = null,
  minAntigravityVersion = ANTIGRAVITY_MIN_VERSION,
  maxAntigravityCatalogRetries = 2,
  antigravityCatalogRetryDelayMs = 300,
}) => ({
  id: provider,
  // Antigravity takes a session/prompt during a running turn and carries the
  // turn on under it (its ACP steering); Grok's ACP has no such thing.
  steers: provider === 'antigravity',
  async open({
    cwd,
    model,
    effort,
    accessMode = 'full-access',
    trustTier = null,
    externalAgentTurn = false,
    antigravitySandbox,
    antigravityAgent,
    instructions,
    resumeSessionId,
    mcp,
    projects = [],
    onEvent,
    signal,
  }) {
    if (signal?.aborted) throw new HarnessError(`The reply was stopped before ${provider} started.`);
    const effectiveMode = effectiveLaneAccessMode({ accessMode, trustTier, externalAgentTurn });
    const configuredAgyOptions =
      provider === 'antigravity' && typeof getAntigravityOptions === 'function'
        ? await Promise.resolve(getAntigravityOptions()).catch(() => ({}))
        : {};
    const effectiveSandbox =
      typeof antigravitySandbox === 'boolean'
        ? antigravitySandbox
        : configuredAgyOptions?.antigravitySandbox === true;
    const rawAgent =
      typeof antigravityAgent === 'string'
        ? antigravityAgent
        : typeof configuredAgyOptions?.antigravityAgent === 'string'
          ? configuredAgyOptions.antigravityAgent
          : '';
    const checkedAgent = validateAntigravityAgent(rawAgent);
    const grokPermissionMode =
      provider === 'grok' ? grokPermissionModeForAccessMode(effectiveMode) : null;
    const argv =
      provider === 'antigravity'
        ? [
            'agy',
            'acp',
            '--process-per-session',
            ...(effectiveMode === 'full-access' ? ['--dangerously-skip-permissions'] : []),
            ...(effectiveSandbox ? ['--sandbox'] : []),
            ...(checkedAgent.ok && checkedAgent.value ? ['--agent', checkedAgent.value] : []),
          ]
        : [
            'grok',
            ...(grokPermissionMode
              ? ['--permission-mode', grokPermissionMode]
              : ['--always-approve']),
            'agent',
            '-m',
            model.slug,
            ...(effort ? ['--reasoning-effort', effort] : []),
            'stdio',
          ];
    const allowedWorkspaceBoundaries = [
      cwd,
      ...(Array.isArray(projects) ? projects.filter((dir) => typeof dir === 'string' && dir) : []),
    ].map((root) => createWorkspaceBoundary(root).isInsideWorkspace);
    // Resolve relative paths once against `cwd` (the directory Grok executes
    // tools in) so a symlink inside `cwd` cannot be checked relative to a
    // different project root where the symlink does not exist.
    const isInsideAllowedWorkspace = (candidate) => {
      if (typeof candidate !== 'string' || !candidate) return false;
      const resolved = path.resolve(cwd, candidate);
      return allowedWorkspaceBoundaries.some((check) => check(resolved));
    };
    const openOnce = async () => {
    const child = spawnProcess(argv, { cwd });
    let emitEvent = typeof onEvent === 'function' ? onEvent : () => {};
    const exitListeners = new Set();
    let inactivityTouch = () => {};
    let replaying = false;
    let turnText = '';
    let segmentText = ''; // trailing assistant text since the last tool call / text-break
    let turnTools = 0; // tool calls this turn
    let usage = null;
    let contextTokens = 0;
    const tools = new Set();
    const knownToolCalls = new Map();
    const grokMutationTargets = (toolCall, known) => {
      const targets = [];
      const record = toolCall?.rawInput;
      if (record && typeof record === 'object') {
        for (const key of ['file_path', 'path', 'old_path', 'new_path', 'source', 'destination', 'target_path', 'target']) {
          if (typeof record[key] === 'string' && record[key]) targets.push(record[key]);
        }
      }
      for (const location of Array.isArray(toolCall?.locations) ? toolCall.locations : []) {
        if (typeof location?.path === 'string' && location.path) targets.push(location.path);
      }
      if (!targets.length && typeof known?.filePath === 'string' && known.filePath) {
        targets.push(known.filePath);
      }
      return targets;
    };
    const isBotToolsMcpCall = (toolCall, known) => {
      const metaName = toolCall?._meta?.['x.ai/tool']?.name;
      const outerName =
        typeof metaName === 'string' && metaName
          ? metaName
          : typeof known?.toolName === 'string' && known.toolName
            ? known.toolName
            : null;
      // Only trust `rawInput.tool_name` when the outer tool is `use_tool` so
      // unrelated tools cannot spoof a pre-approved bot MCP name.
      const candidates =
        outerName === 'use_tool'
          ? [toolCall?.rawInput?.tool_name, known?.rawInputToolName]
          : [metaName];
      return candidates.some(
        (name) =>
          typeof name === 'string' &&
          (name.startsWith(`${BOT_TOOLS_SERVER}__`) || name.startsWith(`mcp__${BOT_TOOLS_SERVER}__`))
      );
    };
    const peer = createJsonRpcPeer(child, {
      onRequest: (message) => {
        inactivityTouch();
        if (message.method === 'session/request_permission') {
          const toolCall = message.params?.toolCall ?? {};
          const toolCallId = str(toolCall.toolCallId);
          // agy asks the person multiple-choice questions this way (an
          // `interaction_` call, its options are answers): nobody is there
          // during a bot reply, so it's cancelled, never answered for them.
          if (toolCallId.startsWith('interaction_')) return { outcome: { outcome: 'cancelled' } };
          const known = toolCallId ? knownToolCalls.get(toolCallId) : null;
          const meta = toolCall?._meta?.['x.ai/tool'] ?? null;
          const outerName = meta?.name ?? known?.toolName;
          const rawKind = str(
            toolCall.kind || meta?.kind || known?.kind || grokToolKindForName(outerName)
          ).toLowerCase();
          const toolKind = rawKind === 'write' ? 'edit' : rawKind;
          const rawOptions = Array.isArray(message.params?.options) ? message.params.options : [];
          if (provider === 'grok') {
            const readOnly =
              meta?.read_only === true ||
              toolKind === 'read' ||
              toolKind === 'search' ||
              toolKind === 'fetch';
            const isBotTool = isBotToolsMcpCall(toolCall, known);
            let allow;
            if (isBotTool || effectiveMode === 'full-access') {
              allow = true;
            } else if (effectiveMode === 'read-only') {
              allow = readOnly;
            } else if (readOnly) {
              allow = true;
            } else if (toolKind === 'edit' || toolKind === 'move') {
              const targets = grokMutationTargets(toolCall, known);
              allow = targets.length > 0 && targets.every(isInsideAllowedWorkspace);
            } else {
              allow = false;
            }
            const pathGated = allow && effectiveMode === 'workspace-write' && !readOnly && !isBotTool;
            const filteredOptions = rawOptions.filter(
              (option) =>
                !pathGated ||
                (option?.kind !== 'allow_always' &&
                  !/always/i.test(`${option?.optionId ?? ''} ${option?.name ?? ''}`))
            );
            const pick = (kinds, pattern) =>
              kinds.map((wanted) => filteredOptions.find((option) => option?.kind === wanted)).find(Boolean) ??
              filteredOptions.find((option) => pattern.test(`${option?.optionId ?? ''} ${option?.name ?? ''}`));
            const chosen = allow
              ? pick(pathGated ? ['allow_once'] : ['allow_once', 'allow_always'], /allow|approve|yes/i) ??
                (pathGated ? undefined : filteredOptions[0])
              : pick(['reject_once', 'reject_always'], /reject|deny|no/i);
            return chosen
              ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
              : { outcome: { outcome: 'cancelled' } };
          }
          if (effectiveMode === 'read-only') {
            // Supervised or external-agent turns never auto-approve mutating/shell calls.
            if (toolKind !== 'read') return { outcome: { outcome: 'cancelled' } };
          } else if (effectiveMode === 'workspace-write') {
            if (toolKind === 'execute' || toolKind === 'delete') return { outcome: { outcome: 'cancelled' } };
          }
          const chosen = rawOptions.find((option) => option?.kind === 'allow_once') ?? rawOptions.find((option) => option?.kind === 'allow_always');
          return chosen ? { outcome: { outcome: 'selected', optionId: chosen.optionId } } : { outcome: { outcome: 'cancelled' } };
        }
        return undefined;
      },
      onNotification: (message) => {
        if (replaying) return;
        inactivityTouch();
        const update = message.method === 'session/update' || message.method === '_x.ai/session_notification' ? message.params?.update : null;
        if (!update || typeof update !== 'object') return;
        const kind = update.sessionUpdate;
        if (kind === 'agent_message_chunk') {
          const text = update.content?.text;
          if (typeof text === 'string' && text) {
            turnText += text;
            segmentText += text;
            emitEvent({ type: 'text', delta: text });
          }
          return;
        }
        if (kind === 'tool_call' || kind === 'tool_call_update') {
          const id = str(update.toolCallId);
          if (!id) return;
          const prev = knownToolCalls.get(id) ?? {};
          const rawInput = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : null;
          const filePath = rawInput?.file_path ?? rawInput?.path ?? prev.filePath;
          const rawInputToolName =
            typeof rawInput?.tool_name === 'string' ? rawInput.tool_name : prev.rawInputToolName;
          const nextKind = update.kind ?? update._meta?.['x.ai/tool']?.kind ?? prev.kind;
          const nextToolName =
            typeof update._meta?.['x.ai/tool']?.name === 'string'
              ? update._meta['x.ai/tool'].name
              : prev.toolName;
          knownToolCalls.set(id, {
            ...(typeof filePath === 'string' ? { filePath } : {}),
            ...(typeof rawInputToolName === 'string' ? { rawInputToolName } : {}),
            ...(typeof nextKind === 'string' ? { kind: nextKind } : {}),
            ...(typeof nextToolName === 'string' ? { toolName: nextToolName } : {}),
          });
          if (!tools.has(id) && update.status !== 'completed' && update.status !== 'failed') {
            tools.add(id);
            turnTools += 1;
            segmentText = '';
            emitEvent({ type: 'tool-start', id, name: str(update.title) || str(update.kind) || 'tool' });
          }
          if (tools.has(id) && (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled')) {
            tools.delete(id);
            segmentText = '';
            emitEvent({ type: 'tool-end', id });
          }
          return;
        }
        if (kind === 'usage_update' && Number.isFinite(update.used)) contextTokens = update.used;
      },
      onExit: (reason) => {
        for (const listener of [...exitListeners]) {
          try {
            listener(reason);
          } catch {}
        }
      },
    });
    let sessionClosed = false;
    let caps;
    let sessionId = null;
    let resumed = false;
    let nativeInstructions = false;
    let setupResult = null;
    const closeSessionAndPeer = async () => {
      if ((provider === 'antigravity' || (provider === 'grok' && caps?.sessionCapabilities?.close)) && sessionId && !sessionClosed && !peer.closed) {
        sessionClosed = true;
        await closeAntigravitySession({ sessionId, request: peer.request });
      }
      peer.close();
    };
    const fail = async (error, options = {}) => {
      const text = `${errorText(error) || `${provider} did not start.`}\n${peer.stderrTail()}`.trim();
      await closeSessionAndPeer();
      throw new HarnessError(text, { retryElsewhere: isHarnessUnavailableError(text), ...options });
    };
    const handshake = { timeoutMs: handshakeTimeoutMs };
    const opening = abortWhileOpening(signal, () => {
      void closeSessionAndPeer();
    });
    try {
    const resolvedClientVersion =
      (typeof clientVersion === 'string' && clientVersion.trim()) || getAntigravityClientVersion();
    const init = await peer.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        clientInfo: { name: 'durango-code-bots', version: resolvedClientVersion },
      },
      handshake
    );
    opening.check();
    if (init.error) await fail(init.error, { retryElsewhere: true });
    if (provider === 'antigravity') {
      const agentVersion = init.result?.agentInfo?.version ?? null;
      const versionError = antigravityVersionError(agentVersion, minAntigravityVersion);
      if (versionError) await fail(versionError, { retryElsewhere: true });
    }
    caps = init.result?.agentCapabilities ?? {};
    const useHttp = caps.mcpCapabilities?.http === true && mcp?.httpUrl;
    const mcpServers = mcp
      ? useHttp
        ? [{ type: 'http', name: BOT_TOOLS_SERVER, url: mcp.httpUrl, headers: mcp.httpHeaders ?? [] }]
        : [{ name: BOT_TOOLS_SERVER, command: mcp.command, args: mcp.args, env: Object.entries(mcp.env ?? {}).map(([name, value]) => ({ name, value })) }]
      : [];
    // agy advertises a system-prompt extension in initialize; elsewhere the
    // instructions open the session's first prompt.
    nativeInstructions = provider === 'antigravity' && caps._meta?.antigravity?.systemPrompt?.append === true && Boolean(instructions);
    const extraDirs = caps.sessionCapabilities?.additionalDirectories && projects.length ? { additionalDirectories: projects } : {};
    if (resumeSessionId) {
      // session/resume (no replay) where advertised, else session/load (replays; ignored).
      if (caps.sessionCapabilities?.resume) {
        const response = await peer.request('session/resume', { sessionId: resumeSessionId, cwd, mcpServers, ...extraDirs }, handshake);
        if (!response.error) {
          sessionId = resumeSessionId;
          setupResult = response.result ?? null;
        }
        opening.check();
        if (response.error && signInText.test(errorText(response.error))) await fail(response.error, { retryElsewhere: true });
      }
      if (!sessionId && caps.loadSession) {
        replaying = true;
        const response = await peer.request('session/load', { sessionId: resumeSessionId, cwd, mcpServers, ...extraDirs }, handshake);
        replaying = false;
        if (!response.error) {
          sessionId = resumeSessionId;
          setupResult = response.result ?? null;
        }
        opening.check();
        if (response.error && signInText.test(errorText(response.error))) await fail(response.error, { retryElsewhere: true });
      }
      if (!sessionId) await fail(`${provider} could not resume the bot's session.`, { resumeFailed: true });
      resumed = true;
    } else {
      const response = await peer.request(
        'session/new',
        {
          cwd,
          mcpServers,
          ...extraDirs,
          ...(nativeInstructions ? { _meta: { antigravity: { systemPrompt: { append: instructions } } } } : {}),
        },
        handshake
      );
      sessionId = response.result?.sessionId ?? null;
      setupResult = response.result ?? null;
      opening.check();
      if (response.error || typeof sessionId !== 'string') await fail(response.error ?? `${provider} did not return a session id.`);
    }
    if (provider === 'antigravity' && effectiveMode !== 'full-access') {
      const availableModes = Array.isArray(setupResult?.modes?.availableModes)
        ? setupResult.modes.availableModes.map((mode) => (typeof mode?.id === 'string' ? mode.id : '')).filter(Boolean)
        : [];
      const wantedMode =
        effectiveMode === 'read-only'
          ? (availableModes.includes('plan') ? 'plan' : availableModes.includes('default') ? 'default' : null)
          : availableModes.includes('accept-edits')
            ? 'accept-edits'
            : null;
      if (wantedMode) {
        await peer.request('session/set_mode', { sessionId, modeId: wantedMode }, handshake).catch(() => {});
        opening.check();
      }
    }
    if (provider === 'grok') {
      const grokSessionMode = grokSessionModeForAccessMode(effectiveMode);
      if (grokSessionMode) {
        await peer.request('session/set_mode', { sessionId, modeId: grokSessionMode }, handshake).catch(() => {});
        opening.check();
      }
    }
    if (provider === 'antigravity' && model.acpModelId) {
      // ACP session/set_model with agy's `<model>-<effort>` id; an agy that
      // takes the model and thinking level as ACP config options instead gets
      // session/set_config_option (`model`, `thought_level`).
      const response = await peer.request('session/set_model', { sessionId, modelId: model.acpModelId }, handshake);
      opening.check();
      if (response.error) {
        const setModel = await peer.request('session/set_config_option', { sessionId, configId: 'model', value: model.slug }, handshake);
        opening.check();
        if (setModel.error) {
          const isUnknownModel =
            isAntigravityUnknownModelError(response.error) || isAntigravityUnknownModelError(setModel.error);
          if (isUnknownModel) {
            const emptySessionId = !resumeSessionId && sessionId ? sessionId : null;
            const text = `${errorText(response.error) || `${provider} rejected model "${model.acpModelId}".`}\n${peer.stderrTail()}`.trim();
            await closeSessionAndPeer();
            if (emptySessionId) {
              await removeAntigravitySessionFiles({ sessionId: emptySessionId, cwd }).catch(() => {});
            }
            const err = new HarnessError(text, { retryElsewhere: isHarnessUnavailableError(text) });
            err.antigravityUnknownModel = true;
            throw err;
          }
          await fail(response.error);
        }
        if (effort) {
          const value = model.antigravityThoughtLevelValues?.[effort] ?? effort;
          const setEffort = await peer.request('session/set_config_option', { sessionId, configId: 'thought_level', value }, handshake);
          opening.check();
          if (setEffort.error) await fail(setEffort.error);
        }
      }
    }
    } catch (error) {
      await closeSessionAndPeer();
      throw error;
    } finally {
      opening.done();
    }
    // Every session/prompt of a turn, steers included: agy ends a running
    // prompt as soon as a newer one arrives and carries the turn on under the
    // newest, so only that one's response ends the turn.
    // Superseded prompts answer at once (end_turn), a refused steer with an
    // error, the newest at the turn's end: the turn's outcome is the newest
    // answer that isn't an error.
    // A steer that fails (refused at once, or an error later) is reported as
    // not taken by steer(), which resolves only once its prompt is answered:
    // the runner then folds its messages into the final answer instead.
    let prompts = [];
    let turnActive = false;
    const send = (text) => {
      const entry = { settled: false, failed: false, value: null };
      entry.done = peer.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }).then((response) => {
        entry.settled = true;
        entry.value = { response };
        if (response.error) entry.failed = true;
        return entry.value;
      });
      prompts.push(entry);
      return entry;
    };
    const runTurn = async (text) => {
      turnText = '';
      segmentText = '';
      turnTools = 0;
      prompts = [];
      turnActive = true;
      let timedOut = false;
      let inactivityTimer = null;
      const clearInactivity = () => {
        if (inactivityTimer) clearTimeout(inactivityTimer);
        inactivityTimer = null;
      };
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
      };
      inactivityTouch = armInactivity;
      armInactivity();
      try {
        const first = send(text);
        while (prompts.some((entry) => !entry.settled)) await Promise.all(prompts.map((entry) => entry.done));
        turnActive = false;
        // The turn's outcome: the newest prompt that was answered (a failed
        // steer's messages go back to the runner; the first prompt's own error is the turn's).
        const outcome = (prompts.filter((entry) => !entry.failed).pop() ?? first).value;
        prompts = [];
        if (timedOut) {
          return { ok: false, timedOut: true, error: `${provider} turn timed out after inactivity.` };
        }
        const { response } = outcome;
        if (response.error) return { ok: false, error: errorText(response.error) };
        const result = response.result ?? {};
        const meta = result.usage ?? result._meta?.usage ?? result._meta ?? null;
        if (meta) {
          const input = Number(meta.inputTokens ?? 0);
          const cached = Number(meta.cachedReadTokens ?? 0);
          const output = Number(meta.outputTokens ?? 0);
          // agy counts cached tokens apart from inputTokens (its total is their
          // sum); Grok's inputTokens include them.
          const separate = cached > 0 && Number(meta.totalTokens ?? 0) >= input + cached;
          usage = { input: separate ? input : Math.max(0, input - cached), cacheRead: cached, output };
          if (!contextTokens) contextTokens = Number(meta.totalTokens ?? 0);
        }
        if (result.stopReason === 'cancelled') return { ok: false, cancelled: true, error: `${provider} turn was cancelled.` };
        if (result.stopReason === 'refusal') return { ok: false, error: `${provider} refused the prompt.` };
        // An upstream failure reported as the answer (whole answer or trailing segment after tool calls).
        const trailingText = turnTools > 0 ? segmentText : turnText;
        if (isApiErrorAnswer(trailingText, turnTools)) {
          return { ok: false, error: trailingText.trim(), apiError: true, errorText: trailingText };
        }
        return { ok: true, usage, contextTokens };
      } finally {
        turnActive = false;
        clearInactivity();
        inactivityTouch = () => {};
      }
    };
    return {
      sessionId,
      resumed,
      instructionsApplied: nativeInstructions,
      prompt: runTurn,
      ...(provider === 'antigravity'
        ? {
            async steer(text) {
              if (!turnActive) return false;
              inactivityTouch();
              // Its answer is a new paragraph of the reply (agy may also take it as the next turn).
              segmentText = '';
              emitEvent({ type: 'text-break' });
              const entry = send(text);
              // Taken only once agy answered it: a refusal (at once) or a later error is not taken.
              await entry.done;
              return !entry.failed;
            },
          }
        : {}),
      async cancel() {
        peer.notify('session/cancel', { sessionId });
      },
      touch: () => inactivityTouch(),
      setEventHandler: (fn) => {
        emitEvent = typeof fn === 'function' ? fn : () => {};
      },
      isClosed: () => peer.closed,
      onExit: (fn) => {
        if (typeof fn !== 'function') return () => {};
        exitListeners.add(fn);
        return () => exitListeners.delete(fn);
      },
      async close() {
        await closeSessionAndPeer();
      },
    };
    };

    const maxRetries = provider === 'antigravity' ? Math.max(0, maxAntigravityCatalogRetries) : 0;
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await openOnce();
      } catch (error) {
        lastError = error;
        if (error?.antigravityUnknownModel && attempt < maxRetries && !signal?.aborted) {
          if (antigravityCatalogRetryDelayMs > 0) {
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, antigravityCatalogRetryDelayMs);
              timer.unref?.();
            });
          }
          if (signal?.aborted) throw new HarnessError(`The reply was stopped before ${provider} started.`);
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  },
});

// --- Muse Code: `muse exec --json` -----------------------------------------------------

/**
 * deps: spawnProcess(argv, { cwd, env }) → child; writePromptFile(text) → path;
 * museEnv(mcp) → extra env (XDG_CONFIG_HOME with the bot tools entry,
 * mcp-bridge.js writeMuseMcpConfigRoot). One `muse exec` per prompt; the
 * session goes on with `--session-id`.
 */
export const createMuseBotHarness = ({ spawnProcess, museEnv = async () => ({}) }) => ({
  id: 'muse',
  steers: false,
  async open({ cwd, model, effort, resumeSessionId, mcp, onEvent, signal }) {
    if (signal?.aborted) throw new HarnessError('The reply was stopped before Muse started.');
    let sessionId = resumeSessionId || null;
    const env = await museEnv(mcp);
    if (signal?.aborted) throw new HarnessError('The reply was stopped before Muse started.');
    let running = null;
    const promptDir = await fs.mkdtemp(path.join(os.tmpdir(), 'durango-bot-muse-'));
    let promptCount = 0;
    return {
      get sessionId() {
        return sessionId;
      },
      resumed: Boolean(resumeSessionId),
      instructionsApplied: false,
      async prompt(text) {
        const file = path.join(promptDir, `prompt-${(promptCount += 1)}.txt`);
        await fs.writeFile(file, text, { mode: 0o600 });
        const argv = [
          'muse',
          'exec',
          '--json',
          '--model',
          model.slug,
          ...(effort ? ['--reasoning-effort', effort] : []),
          '--yolo',
          ...(sessionId ? ['--session-id', sessionId] : []),
          '--prompt-file',
          file,
        ];
        const child = spawnProcess(argv, { cwd, env });
        running = child;
        let buffer = '';
        let stderr = '';
        let textSeen = false;
        let terminal = null;
        const toolTasks = new Set();
        const handle = (value) => {
          if (value?.stream?.kind === 'session' && typeof value.stream.id === 'string' && value.stream.id) sessionId ||= value.stream.id;
          const type = str(value?.payload_type);
          const payload = value?.payload ?? {};
          if (type === 'run.output.delta' && typeof payload.text === 'string' && payload.text) {
            textSeen = true;
            onEvent({ type: 'text', delta: payload.text });
          } else if (type === 'task.lifecycle.proposed' && str(payload.event?.task_kind).startsWith('tool.') && payload.task_id) {
            toolTasks.add(payload.task_id);
            onEvent({ type: 'tool-start', id: String(payload.task_id), name: str(payload.event.task_kind).slice('tool.'.length) });
          } else if (type.startsWith('task.lifecycle.') && type !== 'task.lifecycle.proposed' && toolTasks.has(payload.task_id) && /completed|failed|output|cancel/.test(type)) {
            toolTasks.delete(payload.task_id);
            onEvent({ type: 'tool-end', id: String(payload.task_id) });
          } else if (type.startsWith('run.terminal')) {
            terminal = { ok: payload.terminal === 'completed' || type === 'run.terminal.completed', text: str(payload.text), reason: str(payload.reason) };
            if (terminal.ok && !textSeen && terminal.text) onEvent({ type: 'text', delta: terminal.text });
          }
        };
        return await new Promise((resolve) => {
          child.stdout?.on('data', (data) => {
            buffer += data.toString();
            let newline;
            while ((newline = buffer.indexOf('\n')) !== -1) {
              const line = buffer.slice(0, newline).trim();
              buffer = buffer.slice(newline + 1);
              if (!line) continue;
              try {
                handle(JSON.parse(line));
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
            if (running === child) running = null;
            // A last line without a newline.
            const rest = buffer.trim();
            buffer = '';
            if (rest) {
              try {
                handle(JSON.parse(rest));
              } catch {}
            }
            if (terminal?.ok) resolve({ ok: true });
            else resolve({ ok: false, error: terminal?.reason || terminal?.text || `${stderr.trim() || `muse exited (${code ?? 'signal'})`}` });
          };
          // 'close': stdout drained (the run's last events read). 'exit' alone
          // only after a moment (a child of muse's holding the pipes).
          child.on?.('close', finish);
          child.on?.('exit', (code) => {
            const timer = setTimeout(() => finish(code), 1_500);
            timer.unref?.();
          });
          child.on?.('error', (error) => {
            finished = true;
            resolve({ ok: false, error: error?.message ?? 'muse failed to start.' });
          });
        });
      },
      async cancel() {
        try {
          running?.kill?.();
        } catch {}
      },
      close: () => {
        try {
          running?.kill?.();
        } catch {}
        void fs.rm(promptDir, { recursive: true, force: true }).catch(() => {});
      },
    };
  },
});

// --- the lane runner -------------------------------------------------------------------

/**
 * Runs lanes whose model is on one of this machine's other harnesses. deps:
 * - resolveModel(lane): { providerId, model: { slug, acpModelId? }, effort } | null
 * - harnesses: { codex, antigravity, grok, muse } (create*BotHarness)
 * - registerTools({ tools, call }): the bot tools' MCP server (mcp-bridge.js
 *   registerBotToolsBridge) → { command, args, env, httpUrl?, httpHeaders?, release() } | null
 * - botsDir, getProjects, mkdir, downloadAttachment, resolveLocalAttachment: as createClaudeLaneRunner's
 * - sessions: createBotSessionStore (each bot's harness session, resumed by its next reply)
 * - onUnavailable(providerId, reason): the harness can't take replies now (signed out, a limit)
 * - log(...)
 * → (lane, ctx) => outcome, the same contract as createClaudeLaneRunner.
 */
export const createHarnessLaneRunner = ({
  resolveModel,
  harnesses,
  registerTools,
  botsDir,
  getProjects = () => [],
  getMcpServers = null,
  getAntigravityOptions = null,
  mkdir = (dir) => fs.mkdir(dir, { recursive: true }),
  randomId = () => crypto.randomUUID(),
  downloadAttachment,
  resolveLocalAttachment = null,
  sessions = null,
  warmProcesses = null,
  providerConcurrencyLimits = { antigravity: BOT_ANTIGRAVITY_MAX_CONCURRENT },
  maxPromptTokens = maxPromptTokensFromEnv(),
  sessionResetTokens = BOT_SESSION_RESET_TOKENS,
  sessionMaxTokens = BOT_SESSION_MAX_TOKENS,
  sessionColdMs = 55 * 60_000,
  maxFinalInboxRounds = BOT_FINAL_INBOX_MAX_ROUNDS,
  onUnavailable = () => {},
  log = (...args) => console.info('[bot replies]', ...args),
}) => {
  const activeByProvider = new Map(); // providerId -> count
  const providerWaiters = new Map(); // providerId -> Array<() => void>

  const acquireProviderSlot = async (providerId, signal) => {
    const limit = Number(providerConcurrencyLimits?.[providerId] ?? 0);
    if (!(limit > 0)) return () => {};
    while ((activeByProvider.get(providerId) ?? 0) >= limit) {
      if (signal?.aborted) return null;
      await new Promise((resolve) => {
        let done = false;
        const list = providerWaiters.get(providerId) ?? [];
        const finish = () => {
          if (done) return;
          done = true;
          signal?.removeEventListener?.('abort', finish);
          const idx = list.indexOf(finish);
          if (idx !== -1) list.splice(idx, 1);
          resolve();
        };
        list.push(finish);
        providerWaiters.set(providerId, list);
        signal?.addEventListener?.('abort', finish, { once: true });
      });
    }
    if (signal?.aborted) return null;
    activeByProvider.set(providerId, (activeByProvider.get(providerId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = Math.max(0, (activeByProvider.get(providerId) ?? 1) - 1);
      if (next === 0) activeByProvider.delete(providerId);
      else activeByProvider.set(providerId, next);
      const waiters = providerWaiters.get(providerId);
      const wake = waiters?.shift?.();
      if (waiters && waiters.length === 0) providerWaiters.delete(providerId);
      wake?.();
    };
  };

  return async (lane, ctx) => {
  const resolved = await Promise.resolve(resolveModel(lane)).catch(() => null);
  const harness = resolved ? harnesses?.[resolved.providerId] : null;
  if (!resolved || !harness) {
    return { text: '', retryElsewhere: true, failure: shorten(`No harness on this machine runs ${lane.modelId || lane.model || 'this model'}.`) };
  }
  const providerId = resolved.providerId;
  const modelId = lane.modelId || null;
  const releaseProviderSlot = await acquireProviderSlot(providerId, ctx.signal);
  if (!releaseProviderSlot) return { text: '', aborted: true };
  try {
  let projects = [];
  try {
    projects = botProjectsForLane(await getProjects());
  } catch {}
  const trustTier = lane.trustTier ?? null;
  const externalAgentTurn = lane.externalAgentTurn === true;
  const accessMode = effectiveLaneAccessMode({
    accessMode: ctx.accessMode || 'full-access',
    trustTier,
    externalAgentTurn,
  });
  const projectsNote = botProjectsNote({ projects, accessMode, threads: lane.threads === 'machine' || lane.threads === 'local' ? lane.threads : null });
  let cwd;
  try {
    cwd = botWorkDir(typeof botsDir === 'function' ? botsDir() : botsDir, lane.botId);
    await mkdir(cwd);
  } catch (error) {
    return { text: '', retryElsewhere: true, failure: shorten(`The bot's folder could not be made: ${error?.message ?? error}`) };
  }
  if (ctx.signal?.aborted) return { text: '', aborted: true };
  const agyOptions =
    providerId === 'antigravity' && typeof getAntigravityOptions === 'function'
      ? await Promise.resolve(getAntigravityOptions()).catch(() => ({}))
      : {};
  const antigravitySandbox = agyOptions?.antigravitySandbox === true;
  const antigravityAgent = typeof agyOptions?.antigravityAgent === 'string' ? agyOptions.antigravityAgent : '';
  // On-demand MCP servers (Durango account connectors like durango-notion, plus
  // Durango Code's enabled MCP servers): served on `durango_bot` through
  // `load_tools` and `call_app_tool` (mcp-on-demand.js), matching threads.
  let mcpServers = [];
  if (typeof getMcpServers === 'function') {
    try {
      const raw = await getMcpServers({ providerId, cwd, signal: ctx.signal });
      if (Array.isArray(raw)) {
        mcpServers = raw.filter((server) => server?.name && server.name !== BOT_TOOLS_SERVER);
      }
    } catch {}
  }
  if (ctx.signal?.aborted) return { text: '', aborted: true };
  const mcpServerNames = mcpServers.map((server) => server.name);
  const attachmentsDir = path.join(cwd, 'attachments');
  const attachmentsNote = await saveLaneAttachments(lane.attachments, attachmentsDir, {
    ...(downloadAttachment ? { download: downloadAttachment } : {}),
    resolveLocalPath: resolveLocalAttachment,
  }).catch(() => '');
  const systemAppend = [lane.systemPrompt, projectsNote, BOT_HARNESS_CONNECTORS_NOTE].filter(Boolean).join('\n\n');
  const withAttachments = (prompt) => (attachmentsNote ? `${prompt}\n\n${attachmentsNote}` : prompt);

  // --- the reply's messages ------------------------------------------------------------
  const sendsMessages = typeof ctx.sendMessage === 'function';
  const replyFiles = createReplyFiles();
  const attaches = lane.replyFiles !== false;
  let blocks = []; // finished text blocks of the message being written
  let partial = ''; // the block streaming now
  let segments = []; // without messages: the text between tool calls (finalMessageOnly)
  let sentCount = 0;
  let lastSentIndex = null;
  let lastSentText = null;
  const unsent = [];
  let sending = Promise.resolve();
  const fileLookups = [];
  let stepMessage = null; // the message the current tool step's text went out as
  let afterTool = false; // text arriving now starts a new step
  const runningTools = new Map(); // id -> name
  let usedTools = false;
  // stay_silent (like the Claude Code lane): once the server accepts it, text the
  // harness writes afterwards is never sent or shown, until something breaks the
  // silence (new inbox input, or a tool that puts something in front of the person).
  let silent = false;
  let silentReason = null;
  const clearSilent = () => {
    silent = false;
    silentReason = null;
  };
  const pendingText = () => [...blocks, partial].map((part) => String(part ?? '').trim()).filter(Boolean).join('\n\n');
  const activeTool = () => {
    const names = [...runningTools.values()];
    return names.length ? botToolLabel(names[names.length - 1]) : null;
  };
  const update = (toolEvent = null) =>
    ctx.update({
      text: silent ? '' : stripBotCardHistoryNotes(pendingText(), { streaming: true }),
      activeTool: activeTool(),
      ...(toolEvent ? { toolEvent } : {}),
    });
  // The message written so far goes out as one of its own → its index, or null.
  const sendPending = () => {
    const raw = pendingText();
    blocks = [];
    partial = '';
    if (!raw || silent) return null;
    const text = stripBotCardHistoryNotes(raw);
    if (!text) return null;
    if (!sendsMessages || sentCount >= BOT_REPLY_MESSAGES_MAX) {
      segments.push(text);
      return null;
    }
    const media = attaches ? messageMediaOf(text) : { text, paths: [] };
    if (media.paths.length) fileLookups.push(replyFiles.add(media.paths, { quiet: true }).catch(() => []));
    const dedupKey = normalizeBotReplyForDedup(media.text);
    if (lastSentIndex !== null && lastSentText !== null && dedupKey && dedupKey === lastSentText) {
      return lastSentIndex;
    }
    const index = sentCount;
    sentCount += 1;
    lastSentIndex = index;
    lastSentText = dedupKey || null;
    let result;
    try {
      result = Promise.resolve(ctx.sendMessage({ index, text: media.text, ...(modelId ? { modelId } : {}) }));
    } catch {
      result = Promise.resolve(false);
    }
    sending = Promise.all([
      sending,
      result.then(
        (ok) => {
          if (ok === false) {
            unsent[index] = text;
            if (lastSentIndex === index) {
              lastSentIndex = null;
              lastSentText = null;
            }
          }
        },
        () => {
          unsent[index] = text;
          if (lastSentIndex === index) {
            lastSentIndex = null;
            lastSentText = null;
          }
        }
      ),
    ]);
    return index;
  };
  // A tool step starts: the text written before it (if any) is a message of
  // its own, sent now; more calls in the same step go with that message.
  const startStep = () => {
    if (pendingText()) stepMessage = sendPending();
    afterTool = true;
  };

  // --- inbox -----------------------------------------------------------------------------
  const pendingInbox = [];
  const deliveredSeqs = [];
  const deliveredItems = [];
  let inboxRequest = null;
  let finalRounds = 0;
  // Files attached to a new message, from a local copy here: saved like the lane's.
  const enrichInboxItem = async (item) => {
    if (!resolveLocalAttachment || !Array.isArray(item?.attachments) || !item.attachments.length) return item;
    const local = item.attachments.filter((att) => Boolean(resolveLocalAttachment(att)));
    if (!local.length) return item;
    const note = await saveLaneAttachments(local, attachmentsDir, {
      ...(downloadAttachment ? { download: downloadAttachment } : {}),
      resolveLocalPath: resolveLocalAttachment,
    }).catch(() => '');
    return note ? { ...item, content: [item.content, note].filter(Boolean).join('\n\n') } : item;
  };
  const requestInbox = (options) => {
    if (inboxRequest) return inboxRequest;
    inboxRequest = Promise.resolve()
      .then(() => ctx.takeInbox(options))
      .then(
        async (items) => {
          if (Array.isArray(items) && items.length) pendingInbox.push(...(await Promise.all(items.map(enrichInboxItem))));
        },
        () => {}
      )
      .finally(() => {
        inboxRequest = null;
      });
    return inboxRequest;
  };
  const takePending = () => {
    const items = pendingInbox.splice(0);
    if (items.length) clearSilent();
    for (const item of items) if (Number.isInteger(item?.seq)) deliveredSeqs.push(item.seq);
    deliveredItems.push(...items);
    return items;
  };
  const giveBack = (items) => {
    for (const item of items) {
      const at = deliveredItems.indexOf(item);
      if (at >= 0) deliveredItems.splice(at, 1);
      if (Number.isInteger(item?.seq)) {
        const seqAt = deliveredSeqs.lastIndexOf(item.seq);
        if (seqAt >= 0) deliveredSeqs.splice(seqAt, 1);
      }
    }
    pendingInbox.unshift(...items);
  };

  let current = null; // the open harness session

  // --- the bot's tools, served to the harness over MCP -------------------------------
  const toolDefinitions = [
    ...lane.tools,
    ...(attaches && !lane.tools.some((definition) => definition.name === ATTACH_FILES_TOOL.name) ? [ATTACH_FILES_TOOL] : []),
  ].map((definition) => ({ name: definition.name, description: definition.description || definition.name, inputSchema: definition.inputSchema ?? { type: 'object', properties: {} } }));
  const callBotTool = async (name, args) => {
    usedTools = true;
    current?.touch?.();
    if (name === ATTACH_FILES_TOOL.name && !lane.tools.some((definition) => definition.name === name)) {
      clearSilent();
      const lines = await replyFiles.add(Array.isArray(args?.paths) ? args.paths : []);
      current?.touch?.();
      return { ok: true, text: lines.join('\n') || 'Nothing to attach.' };
    }
    if (SILENT_BREAKING_TOOLS.has(name)) clearSilent();
    // The text written before this call goes out first; a card it shows goes on it.
    if (pendingText()) startStep();
    await sending;
    try {
      const { result } = await ctx.callTool({ name, input: args ?? {}, toolCallId: randomId(), message: sendsMessages ? stepMessage : null });
      current?.touch?.();
      if (name === 'stay_silent' && result?.ok === true && result?.silent === true) {
        silent = true;
        silentReason = normalizeSilentReason(args?.reason);
        blocks = [];
        partial = '';
        segments = [];
        update();
      }
      return { ok: true, text: typeof result === 'string' ? result : JSON.stringify(result ?? null) };
    } catch (error) {
      current?.touch?.();
      return { ok: false, text: `The ${name} tool failed: ${error?.message ?? error}` };
    }
  };

  // --- the prompt: a kept session's next message, or a fresh session's whole conversation --
  const session = normalizeLaneSession(lane.session);
  const keptSessions = session && sessions ? sessions : null;
  const sessionKey = `${lane.botId}__${providerId}__${String(modelId || resolved.model.slug).replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const { steady: steadyPrompt, memory } = splitMemorySection(lane.systemPrompt);
  const basis = sessionBasis({
    systemPrompt: [steadyPrompt, projectsNote, BOT_HARNESS_CONNECTORS_NOTE].filter(Boolean).join('\n\n'),
    model: `${providerId}:${modelId}`,
    tools: lane.tools,
  });
  const canWarmPool = Boolean(warmProcesses && WARM_HARNESS_PROVIDERS.has(providerId));
  const poolKey = warmHarnessPoolKey({
    botId: lane.botId,
    providerId,
    modelId: modelId || resolved.model.slug,
    cwd,
  });
  const optionsKey = JSON.stringify({
    basis,
    accessMode,
    effort: resolved.effort ?? null,
    projects: projects.map((project) => project.path),
    mcpServerNames,
    ...(providerId === 'antigravity' ? { antigravitySandbox, antigravityAgent } : {}),
  });
  const warmTicket = canWarmPool ? warmProcesses.ticket(lane.botId, providerId) : null;

  const claimed = keptSessions ? await keptSessions.begin(sessionKey) : { state: null, busy: false };
  const planFor = (state, budget = maxPromptTokens) =>
    session
      ? planBotPrompt({
          botName: lane.botName,
          session,
          state,
          basis,
          threadId: lane.threadId,
          busy: claimed.busy || !keptSessions,
          systemTokens: estimateTextTokens(systemAppend),
          maxPromptTokens: budget,
          sessionResetTokens,
          sessionMaxTokens,
          coldAfterMs: sessionColdMs,
          memory,
        })
      : { mode: 'fresh', keep: false, reason: 'legacy', prompt: cutMiddle(lane.prompt, Math.max(4_000, budget - estimateTextTokens(systemAppend))), compact: false };
  let plan;
  try {
    plan = planFor(claimed.state);
  } catch (error) {
    if (keptSessions && !claimed.busy) await keptSessions.end(sessionKey, null).catch(() => {});
    throw error;
  }

  const onEvent = (event) => {
    if (!event || ctx.signal?.aborted) return;
    if (event.type === 'text') {
      if (afterTool && !runningTools.size) {
        // New text after the tool calls: the next step (its own message).
        afterTool = false;
        stepMessage = null;
      }
      partial += event.delta;
      update();
    } else if (event.type === 'text-break') {
      if (partial.trim()) blocks.push(partial);
      partial = '';
    } else if (event.type === 'tool-start') {
      usedTools = true;
      if (partial.trim()) blocks.push(partial);
      partial = '';
      // Every earlier call ended and nothing was written since: a step of its
      // own with no text, so a card it shows goes with the next message.
      if (afterTool && !runningTools.size && !pendingText()) stepMessage = null;
      startStep();
      runningTools.set(event.id, event.name);
      update({ type: 'tool-start', id: event.id, name: event.name, label: botToolLabel(event.name) || event.name });
      // New messages are taken mid-turn only where the harness can be given
      // them now; elsewhere the check before the final answer takes them.
      if (harness.steers && finalRounds < maxFinalInboxRounds) void requestInbox();
    } else if (event.type === 'tool-end') {
      const finishedName = runningTools.get(event.id) ?? null;
      if (!runningTools.delete(event.id)) return;
      update(finishedName ? { type: 'tool-end', id: event.id, name: finishedName, label: botToolLabel(finishedName) || finishedName } : null);
      void steerInbox();
    }
  };
  let steering = Promise.resolve();
  // Like a steer in an agent thread: what arrived reaches the running turn after a tool result.
  const steerInbox = () => {
    steering = steering.then(async () => {
      if (!current?.steer || ctx.signal?.aborted) return;
      // The take started at this tool call may still be on its way.
      if (inboxRequest) await inboxRequest;
      if (!current?.steer || !pendingInbox.length || ctx.signal?.aborted) return;
      const items = takePending();
      const ok = await current.steer(formatBotInbox(items)).catch(() => false);
      log(`bot ${lane.botId} ${providerId} steer: ${ok ? 'taken into the running turn' : 'refused, kept for the final answer'}`);
      if (ok) lastSentText = null;
      else giveBack(items);
    });
    return steering;
  };

  // --- one attempt (a broken kept session gets a second, fresh one) -----------------
  const runAttempt = async (attemptPlan) => {
    const attempt = {
      ok: false,
      error: null,
      opened: false,
      unavailable: false,
      timedOut: false,
      reusedWarm: false,
      sessionId: null,
      systemAppend,
      contextTokens: 0,
      usage: null,
      apiError: false,
    };
    const resume = attemptPlan.mode === 'resume';
    if (resume && typeof attemptPlan.systemAppend === 'string') attempt.systemAppend = attemptPlan.systemAppend;

    let activeMcp = null;
    let activeBindings = null;
    let parkedInPool = false;

    const closeProcess = async (sessionToClose, mcpToRelease) => {
      await Promise.resolve(sessionToClose?.close?.()).catch(() => {});
      try {
        mcpToRelease?.release?.();
      } catch {}
    };

    const warmProc =
      canWarmPool && resume && attemptPlan.sessionId
        ? warmProcesses.take(poolKey, { sessionId: attemptPlan.sessionId, optionsKey })
        : null;

    if (warmProc) {
      current = warmProc.session;
      activeMcp = warmProc.mcp;
      activeBindings = warmProc.bindings;
      activeBindings.current = { callBotTool, onEvent };
      current.setEventHandler?.((ev) => activeBindings.current?.onEvent?.(ev));
      attempt.reusedWarm = true;
      attempt.sessionId = warmProc.sessionId;
    } else {
      activeBindings = { current: { callBotTool, onEvent } };
      if ((toolDefinitions.length || mcpServers.length) && registerTools) {
        activeMcp = await registerTools({
          tools: toolDefinitions,
          call: (name, args) =>
            activeBindings.current
              ? activeBindings.current.callBotTool(name, args)
              : Promise.resolve({ ok: false, text: 'No active bot reply.' }),
          userServers: mcpServers,
        }).catch(() => null);
      }
      // Without its tools it isn't the same bot: the next place answers.
      if (toolDefinitions.length && registerTools && !activeMcp) {
        attempt.error = "The bot's tools couldn't be served to the harness here.";
        attempt.unavailable = true;
        return attempt;
      }
      if (ctx.signal?.aborted) {
        await closeProcess(null, activeMcp);
        attempt.error = 'The reply was stopped.';
        return attempt;
      }
      try {
        current = await harness.open({
          cwd,
          model: resolved.model,
          effort: resolved.effort ?? null,
          accessMode,
          trustTier,
          externalAgentTurn,
          ...(providerId === 'antigravity' ? { antigravitySandbox, antigravityAgent } : {}),
          instructions: attempt.systemAppend,
          resumeSessionId: resume ? attemptPlan.sessionId : null,
          mcp: activeMcp,
          projects: projects.map((project) => project.path),
          onEvent: (ev) => activeBindings.current?.onEvent?.(ev),
          signal: ctx.signal,
        });
      } catch (error) {
        await closeProcess(null, activeMcp);
        attempt.error = error;
        attempt.unavailable = Boolean(error?.retryElsewhere);
        attempt.resumeFailed = Boolean(error?.resumeFailed);
        return attempt;
      }
    }
    // Stopped (or moved elsewhere) while it opened: nothing is sent.
    if (ctx.signal?.aborted) {
      await closeProcess(current, activeMcp);
      current = null;
      attempt.error = 'The reply was stopped.';
      return attempt;
    }
    attempt.opened = true;
    const activeSession = current;
    const onAbort = () => {
      void activeSession.cancel?.().catch(() => {});
      setTimeout(() => {
        void closeProcess(activeSession, activeMcp);
      }, 1_500).unref?.();
    };
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const appsNote = loadableAppsNote(mcpServerNames, { viaCallAppTool: true });
      const firstText = [withAttachments(attemptPlan.prompt), appsNote].filter(Boolean).join('\n\n');
      let result = await current.prompt(
        resume || current.instructionsApplied ? firstText : `${botInstructionsBlock(attempt.systemAppend)}${firstText}`
      );
      for (;;) {
        await steering;
        attempt.sessionId = current.sessionId ?? attempt.sessionId;
        if (Number.isFinite(result?.contextTokens) && result.contextTokens) attempt.contextTokens = result.contextTokens;
        if (result?.usage) attempt.usage = result.usage;
        if (!result?.ok) {
          attempt.error = result?.error || 'The harness ended the reply.';
          attempt.apiError = Boolean(result?.apiError);
          attempt.timedOut = Boolean(result?.timedOut);
          // The error line it wrote as its answer is not the bot's reply.
          if (attempt.apiError) dropTrailingText(result.errorText ?? result.error);
          break;
        }
        // Before the final answer is posted: messages that arrived meanwhile
        // (unless some are waiting already: they get the next round as they are).
        if (inboxRequest) await inboxRequest;
        if (!pendingInbox.length && finalRounds < maxFinalInboxRounds && !ctx.signal?.aborted) await requestInbox({ beforeFinish: true });
        if (ctx.signal?.aborted) break;
        const items = takePending();
        if (!items.length) {
          attempt.ok = true;
          break;
        }
        finalRounds += 1;
        if (items.some((item) => item?.source === 'person')) {
          // The draft final answer isn't posted: one answer covers everything.
          const hadDraft = Boolean(pendingText());
          blocks = [];
          partial = '';
          afterTool = false;
          lastSentText = null;
          update();
          result = await current.prompt(formatBotFinalInbox(items, { replacedDraft: hadDraft }));
        } else {
          // Not from the person (a routine, a task report): flush the pre-inbox
          // draft first (preserving dedup), then clear dedup before delivering items.
          sendPending();
          lastSentText = null;
          afterTool = false;
          stepMessage = null;
          update();
          result = await current.prompt(formatBotInbox(items));
        }
      }
    } catch (error) {
      attempt.error = error;
    } finally {
      ctx.signal?.removeEventListener('abort', onAbort);
      attempt.sessionId = current?.sessionId ?? attempt.sessionId;
      const shouldPark =
        canWarmPool &&
        attempt.ok &&
        attemptPlan.keep &&
        !ctx.signal?.aborted &&
        Boolean(attempt.sessionId) &&
        !attempt.timedOut &&
        !activeSession?.isClosed?.() &&
        !(attempt.contextTokens && attempt.contextTokens > sessionResetTokens);
      if (shouldPark) {
        parkedInPool = warmProcesses.park(
          poolKey,
          {
            session: activeSession,
            mcp: activeMcp,
            bindings: activeBindings,
            sessionId: attempt.sessionId,
            optionsKey,
            providerId,
            botId: lane.botId,
            close: () => closeProcess(activeSession, activeMcp),
          },
          warmTicket
        );
      }
      if (!parkedInPool) {
        if (activeBindings) activeBindings.current = null;
        await closeProcess(activeSession, activeMcp);
      }
      current = null;
    }
    return attempt;
  };

  // Removes `text` from the end of what the reply wrote (its streamed error line).
  function dropTrailingText(text) {
    const wanted = String(text ?? '').trim();
    if (!wanted) return;
    if (partial.trim() === wanted || partial.trim().endsWith(wanted)) partial = partial.trim().slice(0, -wanted.length);
    else if (blocks.length && String(blocks[blocks.length - 1]).trim().endsWith(wanted)) {
      const last = String(blocks.pop()).trim().slice(0, -wanted.length);
      if (last.trim()) blocks.push(last);
    }
    update();
  }
  const failureOf = (attempt) => errorText(attempt.error) || 'The harness ended before finishing the reply.';
  const nothingDone = () => !pendingText() && sentCount === 0 && !usedTools && segments.length === 0;
  const retryableHere = (attempt) => !attempt.ok && !ctx.signal?.aborted && nothingDone() && !attempt.unavailable && !attempt.timedOut && !isHarnessUnavailableError(failureOf(attempt));
  let attempt;
  let resumeFailed = false;
  try {
    attempt = await runAttempt(plan.mode === 'resume' ? { ...plan, sessionId: claimed.state.sessionId, systemAppend: claimed.state.systemAppend } : plan);
    if (plan.mode === 'resume' && !ctx.signal?.aborted && !attempt.unavailable && (attempt.resumeFailed || retryableHere(attempt))) {
      resumeFailed = true;
      clearSilent();
      lastSentIndex = null;
      lastSentText = null;
      pendingInbox.unshift(...deliveredItems.splice(0));
      deliveredSeqs.length = 0;
      finalRounds = 0;
      plan = planFor(null);
      attempt = await runAttempt(plan);
    }
  } finally {
    if (keptSessions && !claimed.busy) {
      const keep = plan.keep && attempt?.ok && !ctx.signal?.aborted && attempt.sessionId;
      await keptSessions
        .end(
          sessionKey,
          keep
            ? {
                sessionId: attempt.sessionId,
                basis,
                ...(lane.threadId ? { threadId: lane.threadId } : {}),
                systemAppend: attempt.systemAppend,
                memoryKey: plan.memoryKey,
                model: modelId,
                seenSeqs: [...plan.seenSeqs, ...deliveredSeqs].slice(-4_000),
                seenIds: [
                  ...plan.seenIds,
                  ...Array.from({ length: sentCount }, (_, index) => botReplyMessageId(lane.replyMessageId || lane.laneId, index)),
                  lane.replyMessageId || lane.laneId,
                ]
                  .filter(Boolean)
                  .slice(-4_000),
                contextKeys: plan.contextKeys,
                contextTokens: attempt.contextTokens,
                replies: plan.mode === 'resume' ? (claimed.state?.replies ?? 0) + 1 : 1,
              }
            : null
        )
        .catch(() => {});
    }
  }

  const sessionInfo = { mode: plan.mode, reason: resumeFailed ? 'broken' : plan.reason, contextTokens: attempt.contextTokens, harness: providerId, ...(attempt.reusedWarm ? { warm: true } : {}) };
  if (attempt.usage) log(`bot ${lane.botId} reply usage`, JSON.stringify({ model: modelId, ...sessionInfo, ...attempt.usage }));
  const compact = Boolean(plan.compact || (attempt.contextTokens && attempt.contextTokens > sessionResetTokens));
  const extras = {
    ...(attempt.usage ? { usage: { input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, costUsd: null, turns: null, ...attempt.usage, ...sessionInfo } } : {}),
    ...(compact ? { compact: true } : {}),
  };
  await sending;
  await Promise.all(fileLookups);
  const rawWritten =
    lane.finalMessageOnly && !sendsMessages
      ? selectFinalMessage([...segments, pendingText()].filter((text) => text.trim()))
      : [...segments, ...unsent.filter(Boolean), pendingText()].filter((text) => text.trim()).join('\n\n');
  const written = stripBotCardHistoryNotes(rawWritten);
  const withModel = modelId ? { modelId } : {};
  const withSent = sentCount ? { sent: sentCount } : {};
  if (ctx.signal?.aborted) return { text: written, aborted: true, ...withSent, ...withModel, ...extras };
  const finished = attaches
    ? await finishReplyFiles(written, replyFiles).catch(() => ({ text: written, files: replyFiles.list() }))
    : { text: written, files: [] };
  const files = finished.files;
  let text = stripBotCardHistoryNotes(finished.text);
  if (
    attempt.ok &&
    sendsMessages &&
    sentCount > 0 &&
    lastSentIndex !== null &&
    lastSentText !== null &&
    !unsent.some(Boolean) &&
    text &&
    normalizeBotReplyForDedup(text) === lastSentText
  ) {
    text = '';
  }
  const withFiles = files.length ? { files } : {};
  if (attempt.ok && silent && sentCount === 0) {
    return { text: '', silent: true, ...(silentReason ? { silentReason } : {}), ...withModel, ...extras };
  }
  if (attempt.ok) return { text, ...withSent, ...withFiles, ...withModel, ...extras };
  const reason = failureOf(attempt);
  const quotaExhausted = isApiLimitError(reason);
  const unavailable = attempt.unavailable || isHarnessUnavailableError(reason) || quotaExhausted;
  let cooldownInfo = null;
  if (unavailable) {
    warmProcesses?.forgetProvider?.(providerId, quotaExhausted ? 'quota exhausted' : 'provider unavailable');
    cooldownInfo = onUnavailable(providerId, reason) ?? null;
  }
  const retryElsewhere = (!text.trim() && sentCount === 0) || unavailable;
  const retryReason = quotaExhausted
    ? 'provider_quota_exhausted'
    : unavailable
      ? 'machine_unavailable'
      : undefined;
  const cooldownUntil =
    Number.isFinite(cooldownInfo?.until) ? cooldownInfo.until : undefined;
  return {
    text,
    failure: shorten(reason),
    retryElsewhere,
    ...(retryElsewhere && retryReason ? { retryReason } : {}),
    ...(unavailable ? { cooldownProvider: providerId } : {}),
    ...(unavailable && cooldownUntil ? { cooldownUntil } : {}),
    ...withSent,
    ...withFiles,
    ...withModel,
    ...extras,
  };
  } finally {
    releaseProviderSlot();
  }
  };
};
