import { appendFileSync, createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { mkdir, open, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DEFAULT_PACKAGED_WEB_URL, isSameWebOrigin } from './web-origin.js';

// Durango (durango.sh) access for the desktop: a scoped `dgo_` API key minted
// with the desktop session (/api/desktop-auth/durango-key, contracts.md §8)
// and a small client for the Durango public API (/api/v1, contracts.md §7):
// chats/memory and the dispatch endpoints the Durango Chat
// dispatch worker polls. Both live on the desktop's web origin (web-origin.js).
//
// The key is a device credential like the repository token: only the main
// process ever sees it, it is stored next to the account session (safeStorage
// in packaged builds), sign-in replaces it, and sign-out revokes and wipes it.
// Nothing here runs on its own (the only background caller is the opt-in
// dispatch worker, src/main/durango-dispatch.js), and every failure surfaces
// as a typed DurangoError.

export const DEFAULT_DURANGO_URL = DEFAULT_PACKAGED_WEB_URL;
export const DURANGO_REQUEST_TIMEOUT_MS = 15_000;
const MINT_TIMEOUT_MS = 20_000;
const REVOKE_TIMEOUT_MS = 10_000;
// Durango allows 10 mints per user per hour (429 + Retry-After).
// After a failed mint, callers get the same error without a new request until
// the cooldown ends, so nothing (startup warm-up, tool calls, @chat search)
// can re-mint in a loop.
const MINT_RATE_LIMIT_FALLBACK_MS = 10 * 60 * 1000;
const MINT_FAILURE_COOLDOWN_MS = 60 * 1000;
const MINT_NETWORK_COOLDOWN_MS = 15 * 1000;

const retryAfterMs = (response) => {
  const header = response.headers?.get?.('retry-after');
  if (!header) return MINT_RATE_LIMIT_FALLBACK_MS;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 60 * 60 * 1000);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.min(Math.max(0, date - Date.now()), 60 * 60 * 1000) : MINT_RATE_LIMIT_FALLBACK_MS;
};

/**
 * Error codes:
 * - `not_signed_in`: no desktop account session (or it expired / was revoked).
 * - `not_connected`: signed in, but no usable Durango key (Durango cannot
 *   mint one yet, or rejects the device's key).
 * - `network`: Durango is unreachable or timed out.
 * - `api`: Durango answered with an error (bad request, not found, …).
 */
export class DurangoError extends Error {
  constructor(code, message, { status = null, apiCode = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'DurangoError';
    this.code = code;
    this.status = status;
    // Durango's machine-readable `error.code` (`stale_link`,
    // `machine_not_registered`, `invalid_transition`, …) when it sent one.
    this.apiCode = apiCode;
  }
}

const notSignedIn = () =>
  new DurangoError('not_signed_in', 'Sign in to your Durango account in Durango Code to use Durango Chat.');

const isTimeout = (error) => error?.name === 'TimeoutError' || error?.name === 'AbortError';

const formatTransportErrorDetail = (error) => {
  const parts = [];
  const seen = new Set();
  let cur = error;
  for (let depth = 0; depth < 4 && cur && !seen.has(cur); depth += 1) {
    seen.add(cur);
    const code = typeof cur?.code === 'string' && cur.code.trim() ? cur.code.trim() : '';
    const message = typeof cur?.message === 'string' && cur.message.trim() ? cur.message.trim() : '';
    const piece = code && message && !message.includes(code) ? `${code}: ${message}` : message || code;
    if (piece && !parts.includes(piece)) parts.push(piece);
    cur = cur?.cause;
  }
  if (parts.length === 0) return String(error);
  if (parts.length > 1 && /^fetch failed$/i.test(parts[0])) {
    return `${parts[0]} — ${parts.slice(1).join(' → ')}`;
  }
  return parts.join(' → ');
};

const networkError = (what, error, { code = 'network' } = {}) =>
  new DurangoError(
    code,
    isTimeout(error) ? `${what} timed out.` : `Could not reach ${what} (${formatTransportErrorDetail(error)}).`,
    { cause: error }
  );

const readExactSlice = async (fileHandle, start, length) => {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fileHandle.read(buffer, offset, length - offset, start + offset);
    if (bytesRead <= 0) {
      throw new DurangoError(
        'api',
        `Unexpected end of file while reading upload slice at offset ${start + offset} (expected ${length} bytes).`
      );
    }
    offset += bytesRead;
  }
  return buffer;
};

const readJson = async (response) => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

// Durango's /api/v1 envelope is `{ error: { message, type, code } }`; the
// desktop-auth routes answer `{ error: "message" }`. Accept both.
const errorMessageFrom = (data) => {
  if (typeof data?.error === 'string') return data.error;
  if (typeof data?.error?.message === 'string') return data.error.message;
  return null;
};
const errorCodeFrom = (data) =>
  typeof data?.error?.code === 'string' ? data.error.code : typeof data?.code === 'string' ? data.code : null;

/** Origin of the desktop's web URL; the Durango API is served from it. */
export const resolveDurangoBaseUrl = (webOrigin) => {
  try {
    return new URL(String(webOrigin)).origin;
  } catch {
    return DEFAULT_DURANGO_URL;
  }
};

/**
 * The device's Durango key. `get()` returns the stored key or mints one with
 * the desktop session; `refresh(keyId)` re-mints after Durango rejected that
 * key; `clear()` wipes it locally and (optionally) revokes it remotely.
 */
export const createDurangoCredentials = ({
  readSession,
  readStored,
  writeStored,
  removeStored,
  webOrigin,
  deviceName,
  getDeviceId = async () => null,
  fetchImpl = fetch,
  now = () => Date.now(),
}) => {
  let generation = 0;
  let cached = null;
  let pending = null;
  let mintBlocked = null; // { until, error }
  let storageQueue = Promise.resolve();
  const serialize = (operation) => {
    const next = storageQueue.then(operation, operation);
    storageQueue = next.catch(() => {});
    return next;
  };
  const changed = () => new DurangoError('not_signed_in', 'The Durango account changed. Try again.');

  const withBaseUrl = (stored) => ({ ...stored, baseUrl: resolveDurangoBaseUrl(webOrigin()) });

  const revoke = async (credential, session) => {
    if (!credential?.keyId || !session?.token) return;
    try {
      await fetchImpl(new URL('/api/desktop-auth/durango-key', credential.origin ?? webOrigin()), {
        method: 'DELETE',
        headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ keyId: credential.keyId }),
        signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
        redirect: 'error',
      });
    } catch {
      // Best effort: local sign-out must work offline. The key stays listed
      // (and revocable) under Durango → Settings → API keys.
    }
  };

  const blockMinting = (version, error, ms) => {
    if (version === generation) mintBlocked = { until: now() + ms, error };
    return error;
  };

  const mint = async (version) => {
    const session = await readSession();
    if (!session?.token) throw notSignedIn();
    if (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) throw notSignedIn();
    if (mintBlocked && now() < mintBlocked.until) throw mintBlocked.error;
    mintBlocked = null;
    const base = new URL(webOrigin()).origin;
    const deviceId = await Promise.resolve(getDeviceId()).catch(() => null);
    let response;
    try {
      // Durango labels the key "Durango Code · <deviceName>" (contracts §8).
      response = await fetchImpl(new URL('/api/desktop-auth/durango-key', base), {
        method: 'POST',
        headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(deviceName ? { deviceName } : {}),
          ...(deviceId ? { deviceId } : {}),
        }),
        signal: AbortSignal.timeout(MINT_TIMEOUT_MS),
        redirect: 'error',
      });
    } catch (error) {
      throw blockMinting(version, networkError('Durango', error), MINT_NETWORK_COOLDOWN_MS);
    }
    const data = await readJson(response);
    if (response.status === 401) throw notSignedIn();
    if (response.status === 429) {
      const wait = retryAfterMs(response);
      throw blockMinting(
        version,
        new DurangoError(
          'not_connected',
          `Too many Durango connection attempts from this account; try again in ${Math.max(1, Math.ceil(wait / 60_000))} min.`,
          { status: 429 }
        ),
        wait
      );
    }
    if (!response.ok) {
      throw blockMinting(
        version,
        new DurangoError(
          'not_connected',
          response.status === 404
            ? 'Durango cannot connect this device to Durango Chat yet.'
            : response.status === 503 && /not_configured/.test(JSON.stringify(data ?? ''))
              ? 'the Durango Chat connection is not enabled on Durango yet.'
              : errorMessageFrom(data) || `Could not connect Durango Code to Durango Chat (${response.status}).`,
          { status: response.status }
        ),
        MINT_FAILURE_COOLDOWN_MS
      );
    }
    if (typeof data?.key !== 'string' || !/^dgo_\S+$/.test(data.key) || typeof data?.keyId !== 'string' || !data.keyId) {
      throw new DurangoError('not_connected', 'Durango returned an invalid Durango key.');
    }
    const credential = {
      origin: base,
      key: data.key,
      keyId: data.keyId,
      createdAt: new Date().toISOString(),
    };
    await serialize(async () => {
      if (version !== generation) {
        void revoke(credential, session);
        throw changed();
      }
      await writeStored(credential);
      if (version !== generation) {
        void revoke(credential, session);
        throw changed();
      }
      cached = credential;
    });
    return credential;
  };

  const get = () => {
    if (pending) return pending;
    const version = generation;
    const operation = (async () => {
      const stored = cached ?? (await serialize(readStored));
      if (version !== generation) throw changed();
      // A key minted through a retired origin (code.durango.sh) is still
      // valid on durango.sh, so it is reused (web-origin.js).
      if (stored?.key && stored?.keyId && isSameWebOrigin(stored.origin, new URL(webOrigin()).origin)) {
        cached = stored;
        return withBaseUrl(stored);
      }
      return withBaseUrl(await mint(version));
    })();
    pending = operation;
    void operation.finally(() => {
      if (pending === operation) pending = null;
    }).catch(() => {});
    return operation;
  };

  /** Durango rejected `keyId` (401): forget it and mint a replacement once. */
  const refresh = async (keyId) => {
    const version = generation;
    await serialize(async () => {
      const stored = cached ?? (await readStored());
      if (stored?.keyId && stored.keyId !== keyId) return; // Already replaced.
      cached = null;
      await removeStored();
    });
    if (version !== generation) throw changed();
    return get();
  };

  /**
   * Sign-out / account switch. `session` is the session to authorize the
   * remote revoke with — capture it before the account session is dropped.
   */
  const clear = ({ revokeRemote = false, session = null } = {}) => {
    generation += 1;
    pending = null;
    mintBlocked = null;
    const previous = cached;
    cached = null;
    return serialize(async () => {
      const stored = previous ?? (await readStored().catch(() => null));
      const revokeSession = session ?? (revokeRemote ? await readSession().catch(() => null) : null);
      await removeStored();
      if (revokeRemote) void revoke(stored, revokeSession);
    });
  };

  /** Non-minting peek for status displays. */
  const peek = async () => {
    const stored = cached ?? (await serialize(readStored).catch(() => null));
    return stored?.key ? withBaseUrl(stored) : null;
  };

  return { get, refresh, clear, peek };
};

// ---------------------------------------------------------------------------
// Public API client

const clampInt = (value, min, max, fallback) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
};

const str = (value) => (typeof value === 'string' ? value : '');

const normalizeChat = (chat) => ({
  id: str(chat?.id),
  projectId: typeof chat?.projectId === 'string' ? chat.projectId : null,
  title: str(chat?.title).trim() || 'Untitled chat',
  updatedAt: typeof chat?.updatedAt === 'string' || typeof chat?.updatedAt === 'number' ? chat.updatedAt : null,
  snippet: str(chat?.snippet),
  url: typeof chat?.url === 'string' ? chat.url : null,
  ...(chat?.archived === true ? { archived: true } : {}),
});

// Chat links seen in search results (any caller: composer, agents), so an
// @chat reference written later can open the exact chat URL. Bounded LRU.
const KNOWN_CHAT_URLS_LIMIT = 1_000;
const createChatUrlMemory = () => {
  const urls = new Map();
  return {
    record(chats) {
      for (const chat of chats) {
        if (!chat.id || !chat.url) continue;
        urls.delete(chat.id);
        urls.set(chat.id, chat.url);
      }
      while (urls.size > KNOWN_CHAT_URLS_LIMIT) urls.delete(urls.keys().next().value);
    },
    get: (chatId) => urls.get(chatId) ?? null,
  };
};

const normalizeMessage = (message) => ({
  id: str(message?.id),
  role: message?.role === 'user' ? 'user' : 'assistant',
  content: str(message?.content),
  createdAt: typeof message?.createdAt === 'string' || typeof message?.createdAt === 'number' ? message.createdAt : null,
});

const normalizeFact = (fact) => ({
  id: str(fact?.id),
  text: str(fact?.text),
  kind: typeof fact?.kind === 'string' ? fact.kind : null,
  source: fact?.source === 'code' ? 'code' : 'chat',
});

// Long-poll claims wait up to 25 s on the server (contracts §7); allow for
// the round trip on top.
export const DISPATCH_CLAIM_WAIT_MS = 25_000;
const DISPATCH_CLAIM_TIMEOUT_MS = DISPATCH_CLAIM_WAIT_MS + 15_000;

// An account connector (durango.sh Settings → Connectors) as an MCP server.
// Only Durango's connector proxy path is accepted, rebuilt on the origin this
// device's key belongs to: the key rides along as the server's Authorization
// header and must never go anywhere else (or be lost to a host alias).
const CONNECTOR_PROXY_PATH = /^\/api\/v1\/connectors\/[A-Za-z0-9_-]{1,64}\/mcp$/;
const normalizeConnector = (connector, baseUrl) => {
  const serverName = str(connector?.serverName).trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(serverName)) return null;
  let pathname;
  try {
    pathname = new URL(str(connector?.url)).pathname;
  } catch {
    return null;
  }
  if (!CONNECTOR_PROXY_PATH.test(pathname)) return null;
  return {
    id: str(connector.id),
    kind: str(connector.kind) || 'custom',
    name: str(connector.name) || serverName,
    serverName,
    url: new URL(pathname, baseUrl).toString(),
  };
};

/** The models a bot can be set to (GET /api/v1/bots modelChoices / modelCatalog), or null when Durango sent none. */
const normalizeBotModelChoices = (value) => {
  if (!Array.isArray(value)) return null;
  const choices = value
    .filter((choice) => choice && typeof choice.id === 'string' && choice.id && typeof choice.label === 'string')
    .map((choice) => ({
      id: choice.id,
      label: choice.label,
      note: typeof choice.note === 'string' ? choice.note : '',
      claude: typeof choice.claude === 'boolean' ? choice.claude : undefined,
      ...(typeof choice.provider === 'string' && choice.provider ? { provider: choice.provider } : {}),
      ...(typeof choice.lab === 'string' && choice.lab ? { lab: choice.lab } : {}),
      ...(typeof choice.recommended === 'boolean' ? { recommended: choice.recommended } : {}),
      ...(choice.legacy === true ? { legacy: true } : {}),
      ...(typeof choice.local === 'boolean' ? { local: choice.local } : {}),
      ...(Array.isArray(choice.efforts)
        ? { efforts: choice.efforts.filter((effort) => typeof effort === 'string' && effort).slice(0, 10) }
        : {}),
      ...(typeof choice.defaultEffort === 'string' && choice.defaultEffort ? { defaultEffort: choice.defaultEffort } : {}),
    }));
  return choices.length ? choices : null;
};

const WIRE_DISPATCH_ACCESS_MODES = new Set(['ask', 'auto-edit', 'read-only', 'workspace-write', 'full-access']);

const normalizeDispatch = (dispatch) => {
  if (!dispatch || typeof dispatch !== 'object' || typeof dispatch.id !== 'string' || !dispatch.id) return null;
  const project = dispatch.project && typeof dispatch.project === 'object' ? dispatch.project : {};
  const optional = (value) => (typeof value === 'string' && value.trim() ? value : null);
  const source = dispatch.sourceChat && typeof dispatch.sourceChat === 'object' ? dispatch.sourceChat : null;
  return {
    id: dispatch.id,
    ...(Number.isSafeInteger(dispatch.claimAttempt) && dispatch.claimAttempt > 0 ? { claimAttempt: dispatch.claimAttempt } : {}),
    origin: dispatch.origin === 'api' ? 'api' : 'chat',
    ...(dispatch.ownerAccessChange === true && dispatch.origin === 'chat' ? { ownerAccessChange: true } : {}),
    prompt: str(dispatch.prompt),
    project: { id: optional(project.id), name: optional(project.name), repoId: optional(project.repoId) },
    modelId: optional(dispatch.modelId),
    /** Provider-agnostic effort ("low" … "max"); the renderer checks it against the turn's model. */
    reasoningEffort: optional(dispatch.reasoningEffort),
    ...(typeof dispatch.persistent === 'boolean' ? { persistent: dispatch.persistent } : {}),
    ...(dispatch.settingsOnly === true ? { settingsOnly: true, applyNow: dispatch.applyNow === true, liveDispatchId: optional(dispatch.liveDispatchId) } : {}),
    accessMode:
      dispatch.accessMode === null || dispatch.accessMode === undefined
        ? null
        : WIRE_DISPATCH_ACCESS_MODES.has(dispatch.accessMode)
          ? dispatch.accessMode
          : 'read-only',
    sourceChat:
      source && typeof source.threadId === 'string'
        ? { threadId: source.threadId, messageId: optional(source.messageId), url: optional(source.url) }
        : null,
    /** Follow-up: continue this thread instead of starting one. */
    threadId: optional(dispatch.threadId),
    /** Who started an `api` run (the API key's name, e.g. "Grok (MCP)"). */
    sourceLabel: optional(dispatch.sourceLabel),
    /** Started by one of the person's bots: its name. */
    bot: optional(dispatch.bot)?.slice(0, 80) ?? null,
    /** Started by one of the person's bots: its id. */
    botId: optional(dispatch.botId)?.slice(0, 128) ?? null,
    createdAt: optional(dispatch.createdAt),
  };
};

// --- Bot replies: a Durango bot's reply run on this machine's Claude Code ------------

export const BOT_LANE_DEFAULT_HEARTBEAT_MS = 10_000;
// Bot tools can take a while (searches, generations); the default 15 s is too short.
const BOT_TOOL_TIMEOUT_MS = 180_000;
const BOT_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

const normalizeBotTool = (tool) => {
  const name = str(tool?.name).trim();
  if (!BOT_TOOL_NAME.test(name)) return null;
  return {
    name,
    description: str(tool?.description),
    inputSchema: tool?.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} },
  };
};

const BOT_TRUST_TIERS = new Set(['supervised', 'workspace-write', 'full-access']);

export const normalizeBotLane = (lane) => {
  if (!lane || typeof lane !== 'object') return null;
  const laneId = str(lane.laneId).trim();
  const botId = str(lane.botId).trim();
  if (!laneId || !botId) return null;
  const seen = new Set();
  const tools = [];
  for (const tool of Array.isArray(lane.tools) ? lane.tools : []) {
    const normalized = normalizeBotTool(tool);
    if (!normalized || seen.has(normalized.name)) continue;
    seen.add(normalized.name);
    tools.push(normalized);
  }
  const rawTrustTier = str(lane.trustTier).trim();
  const trustTier = BOT_TRUST_TIERS.has(rawTrustTier) ? rawTrustTier : null;
  const triggerSource = str(lane.triggerSource || lane.source).trim() || null;
  const takeId = str(lane.takeId).trim() || null;
  return {
    laneId,
    botId,
    botName: str(lane.botName).trim() || 'Bot',
    threadId: str(lane.threadId),
    replyMessageId: str(lane.replyMessageId),
    ...(takeId ? { takeId } : {}),
    /** Claude Code model id ("claude-opus-5-5"); null = Claude Code's default. */
    model: str(lane.model).trim() || null,
    /** The Durango model id the reply runs on ("openai/gpt-6.1-sol"): a non-Claude one runs on this machine's harness for it. */
    modelId: str(lane.modelId).trim() || null,
    /** Reasoning effort for Claude Code ("low" … "max"); null = CLI default. */
    reasoningEffort: str(lane.reasoningEffort).trim() || null,
    /** Scoped trust tier for local execution ('supervised' | 'workspace-write' | 'full-access'). */
    ...(trustTier ? { trustTier } : {}),
    /** True when triggered by an external agent/webhook turn (never runs with Full access). */
    ...(lane.externalAgentTurn === true ? { externalAgentTurn: true } : {}),
    /** Origin trigger ('person' | 'routine' | 'webhook' | 'bot' | 'agent' | …). */
    ...(triggerSource ? { triggerSource } : {}),
    /** True when the turn is an unattended automated trigger (routine/webhook/bot-to-bot). */
    ...(lane.unattendedTrigger === true ? { unattendedTrigger: true } : {}),
    /** Appended to Claude Code's system prompt. */
    systemPrompt: str(lane.systemPrompt),
    prompt: str(lane.prompt),
    /** The conversation, structured (bot-sessions.js normalizeLaneSession): the machine keeps a session per bot. */
    ...(lane.session && typeof lane.session === 'object' ? { session: lane.session } : {}),
    tools,
    heartbeatMs: clampInt(lane.heartbeatMs, 2_000, 60_000, BOT_LANE_DEFAULT_HEARTBEAT_MS),
    /** The reply goes out as messages (claim feature "reply-messages"): sendBotLaneMessage, then the final answer. */
    ...(lane.messages === true ? { messages: true } : {}),
    /** Files attached in the conversation: download links or local staged copies (saved for Claude Code). */
    attachments: (Array.isArray(lane.attachments) ? lane.attachments : [])
      .filter((item) => item && ((typeof item.url === 'string' && /^https:\/\//.test(item.url)) || (item.local === true && str(item.pendingId || item.id))))
      .slice(0, 10)
      .map((item) => ({
        id: str(item.id || item.pendingId),
        ...(str(item.pendingId) ? { pendingId: str(item.pendingId) } : {}),
        name: str(item.name) || 'file',
        contentType: str(item.contentType),
        ...(typeof item.url === 'string' && /^https:\/\//.test(item.url) ? { url: item.url } : {}),
        ...(item.local === true ? { local: true } : {}),
      })),
  };
};

const BOT_INBOX_SOURCES = new Set(['person', 'routine', 'task', 'bot', 'agent']);
export const normalizeBotInbox = (inbox) =>
  (Array.isArray(inbox) ? inbox : [])
    .filter((item) => item && typeof item === 'object' && typeof item.content === 'string')
    .map((item) => {
      const attachments = Array.isArray(item.attachments)
        ? item.attachments
            .filter((att) => att && typeof att === 'object' && typeof att.name === 'string' && att.name)
            .slice(0, 10)
            .map((att) => ({
              name: att.name,
              ...(str(att.pendingId) ? { pendingId: str(att.pendingId), id: str(att.pendingId) } : {}),
              ...(str(att.assetId) ? { assetId: str(att.assetId), ...(!str(att.pendingId) ? { id: str(att.assetId) } : {}) } : {}),
              ...(str(att.status) ? { status: str(att.status) } : {}),
              ...(str(att.machineId) ? { machineId: str(att.machineId) } : {}),
            }))
        : [];
      return {
        seq: Number.isFinite(Number(item.seq)) ? Number(item.seq) : null,
        source: BOT_INBOX_SOURCES.has(item.source) ? item.source : 'person',
        label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : null,
        content: item.content,
        ...(attachments.length ? { attachments } : {}),
      };
    });

const botLanePath = (laneId, action) => {
  const id = str(laneId).trim();
  if (!id) throw new DurangoError('api', 'A lane id is required.');
  return `/code/bots/lanes/${encodeURIComponent(id)}/${action}`;
};

const chatInferenceJobPath = (jobId, action) => {
  const id = str(jobId).trim();
  if (!id) throw new DurangoError('api', 'A chat inference job id is required.');
  return `/code/chat-inference/jobs/${encodeURIComponent(id)}/${action}`;
};

const CHAT_INFERENCE_PROVIDERS = new Set(['codex', 'claude', 'antigravity', 'grok', 'muse']);

export const normalizeChatInferenceJob = (job) => {
  if (!job || typeof job !== 'object') return null;
  const jobId = str(job.jobId).trim();
  const leaseId = str(job.leaseId).trim();
  const provider = str(job.provider).trim().toLowerCase();
  const modelId = str(job.modelId).trim();
  if (!jobId || !leaseId || !CHAT_INFERENCE_PROVIDERS.has(provider) || !modelId) return null;
  const reasoningEffort = str(job.reasoningEffort).trim() || null;
  const promptPayload = typeof job.promptPayload === 'string' ? job.promptPayload : '';
  const attempt = Number.isSafeInteger(job.attempt) && job.attempt > 0 ? job.attempt : 1;
  return {
    jobId,
    leaseId,
    provider,
    modelId,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    promptPayload,
    attempt,
  };
};

/**
 * The account a desktop session belongs to (its user id, else its token), for
 * requests pinned to one account (`account` below): a sync started for one
 * account never sends to another, even across a key refresh.
 */
export const accountKeyOf = (session) =>
  session?.token ? (session.user?.id ? `user:${session.user.id}` : `token:${session.token}`) : null;

export const createDurangoClient = ({
  credentials,
  readSession,
  fetchImpl = fetch,
  timeoutMs = DURANGO_REQUEST_TIMEOUT_MS,
  isPackaged = () => false,
  webOrigin = () => DEFAULT_DURANGO_URL,
}) => {
  const chatUrls = createChatUrlMemory();
  // Advertised by GET /api/v1/bots (`pendingAttachments: true`): null until known.
  let pendingBotAttachmentsSupported = null;
  // Public model metadata only. The server validates the version on each roster poll.
  let botCatalog = null;
  const request = async (method, apiPath, { query, body, form, timeout = timeoutMs, signal, headers: extraHeaders, account, pinAccount = false } = {}) => {
    const session = await readSession();
    if (!session?.token) throw notSignedIn();
    if (pinAccount) account ??= accountKeyOf(session);
    // Pinned to an account: checked again once the key is in hand (and after
    // a refresh), so a switch midway never sends this to the other account.
    const checkAccount = async () => {
      if (account && accountKeyOf(await readSession()) !== account) {
        throw new DurangoError('account_changed', 'The Durango account changed.');
      }
    };
    let credential = await credentials.get();
    await checkAccount();
    for (let attempt = 0; ; attempt += 1) {
      const url = new URL(`/api/v1${apiPath}`, credential.baseUrl);
      for (const [key, value] of Object.entries(query ?? {})) {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
      }
      let response;
      try {
        const timeoutSignal = AbortSignal.timeout(timeout);
        response = await fetchImpl(url, {
          method,
          headers: {
            authorization: `Bearer ${credential.key}`,
            accept: 'application/json',
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...(extraHeaders ?? {}),
          },
          // `form` (multipart, e.g. a file) sets its own content type.
          ...(form !== undefined ? { body: form } : body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
          redirect: 'error',
        });
      } catch (error) {
        throw networkError('Durango', error);
      }
      const data = await readJson(response);
      const apiCode = errorCodeFrom(data);
      if (response.status === 401) {
        // The key was revoked (for example from Durango's API keys page) or
        // expired: re-mint once with the desktop session, then give up.
        if (attempt === 0) {
          credential = await credentials.refresh(credential.keyId);
          await checkAccount();
          continue;
        }
        throw new DurangoError('not_connected', 'Durango rejected this device\'s key. Sign out and back in to reconnect.', {
          status: 401,
        });
      }
      if (response.status === 403 && apiCode === 'device_key_required' && attempt === 0) {
        // An older unbound key works for dispatch/bots, but Chat inference
        // requires a device-bound key: re-mint once with deviceId and retry.
        credential = await credentials.refresh(credential.keyId);
        await checkAccount();
        continue;
      }
      if (!response.ok) {
        throw new DurangoError(
          'api',
          errorMessageFrom(data) || `Durango request failed (${response.status}).`,
          { status: response.status, apiCode }
        );
      }
      // A long poll can finish after the desktop has switched accounts.
      if (pinAccount && (data?.dispatch || data?.steer || data?.job || data?.ok)) await checkAccount();
      return data ?? {};
    }
  };

  // /api/v1 calls without a key (community themes): public reads, so installing
  // works signed out, and sharing without an account (`headers` carries the
  // device's anonymous theme owner key).
  const keylessRequest = async (method, apiPath, { query, body, timeout = timeoutMs, signal, headers: extraHeaders } = {}) => {
    const credential = await credentials.peek().catch(() => null);
    const url = new URL(`/api/v1${apiPath}`, credential?.baseUrl ?? resolveDurangoBaseUrl(webOrigin()));
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
    let response;
    try {
      const timeoutSignal = AbortSignal.timeout(timeout);
      response = await fetchImpl(url, {
        method,
        headers: {
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(extraHeaders ?? {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
        redirect: 'error',
      });
    } catch (error) {
      throw networkError('Durango', error);
    }
    const data = await readJson(response);
    if (!response.ok) {
      throw new DurangoError('api', errorMessageFrom(data) || `Durango request failed (${response.status}).`, {
        status: response.status,
        apiCode: errorCodeFrom(data),
      });
    }
    return data ?? {};
  };
  const publicGet = (apiPath, options) => keylessRequest('GET', apiPath, options);

  // Community theme writes: the signed-in account, or (`anonymousKey`) the
  // device's own owner key, for sharing without an account.
  const themeRequest = (method, apiPath, { anonymousKey, ...options } = {}) =>
    anonymousKey
      ? keylessRequest(method, apiPath, { ...options, headers: { 'x-durango-theme-owner': anonymousKey } })
      : request(method, apiPath, options);

  const baseUrl = async () => {
    const credential = await credentials.peek().catch(() => null);
    return credential?.baseUrl ?? resolveDurangoBaseUrl(webOrigin());
  };

  return {
    async prepareDictation(signal, userId) {
      const account = accountKeyOf(await readSession());
      if (!userId || account !== 'user:' + userId) throw notSignedIn();
      const result = await request('POST', '/audio/transcriptions', {
        query: { dictation: 'check' }, account, signal, pinAccount: true,
      });
      if (!result.ok || !result.account) throw new Error('Dictation unavailable.');
      return { account, workspace: result.account };
    },
    async transcribeDictation({ account, workspace }, pcm, signal) {
      const result = await request('POST', '/audio/transcriptions', {
        query: { dictation: 'record' }, account, signal, pinAccount: true, timeout: 130000,
        headers: { 'x-durango-account': workspace, 'content-type': 'application/octet-stream' },
        form: new Uint8Array(pcm),
      });
      if (!result.ok || typeof result.text !== 'string') throw new Error('Dictation unavailable.');
      return result.text;
    },
    /** Durango origin for links (chats, notes); never mints a key. */
    baseUrl,
    // --- Dispatch: agents started from Durango Chat (contracts §7) -----------
    async registerMachine({ machineId, name, platform, projects, capabilities, models, modelsTruncated, listener }) {
      const result = await request('POST', '/code/machines', {
        body: {
          machineId,
          ...(listener ? { listener } : {}),
          name,
          platform,
          projects: (projects ?? []).map((project) => ({
            id: project.id,
            name: project.name,
            repoId: project.repoId ?? null,
          })),
          ...(Array.isArray(capabilities) ? { capabilities } : {}),
          ...(Array.isArray(models) ? { models } : {}),
          ...(modelsTruncated ? { modelsTruncated: true } : {}),
        },
      });
      return { ok: true, ...(result?.settingsOnlyClaims === true ? { settingsOnlyClaims: true } : {}) };
    },
    /** Long-poll for the next dispatch for this machine; `{ dispatch: null }` when none arrived. */
    currentAccount: async () => accountKeyOf(await readSession()),
    async claimDispatch({ machineId, waitMs = DISPATCH_CLAIM_WAIT_MS, signal, listener, settingsOnly, account } = {}) {
      const wait = clampInt(waitMs, 0, DISPATCH_CLAIM_WAIT_MS, DISPATCH_CLAIM_WAIT_MS);
      const data = await request('POST', '/code/dispatches/claim', {
        pinAccount: true, account,
        body: { machineId, waitMs: wait, fenced: true, ...(listener ? { listener } : {}), supportsPersistence: true, supportsThreadAccessChange: true, ...(settingsOnly ? { settingsOnly: true } : {}) },
        timeout: wait + (DISPATCH_CLAIM_TIMEOUT_MS - DISPATCH_CLAIM_WAIT_MS),
        signal,
      });
      return { dispatch: normalizeDispatch(data.dispatch) };
    },
    /** `{ status, codeThreadId?, summary?, error?, machineId? }`; 409 = cancelled from chat or already settled. */
    async reportDispatch(dispatchId, report, account) {
      const id = str(dispatchId).trim();
      if (!id) throw new DurangoError('api', 'A dispatch id is required.');
      const data = await request('POST', `/code/dispatches/${encodeURIComponent(id)}`, {
        body: report, account, pinAccount: !!report.steerRunId,
      });
      if (report.status === 'authorize' && data?.ok !== true) {
        throw new DurangoError('api', 'Durango did not confirm launch authorization.');
      }
      return { ok: true, ...(data?.steer ? { steer: data.steer } : {}) };
    },
    async dispatchSteer(dispatchId, body, account) {
      const data = await request('POST', `/code/dispatches/${encodeURIComponent(dispatchId)}/steer`, {
        body, account, pinAccount: true,
      });
      return data?.ok === true;
    },
    /**
     * The dispatched thread (a bot's machine task) still runs but needs the
     * person or looks stuck: `{ machineId, codeThreadId?, notice: { kind, key, seq, detail } }`
     * → `{ ok, stale? }`. Its own route: a Durango without it answers 404, never a report.
     */
    async noticeDispatch(dispatchId, body) {
      const id = str(dispatchId).trim();
      if (!id) throw new DurangoError('api', 'A dispatch id is required.');
      const data = await request('POST', `/code/dispatches/${encodeURIComponent(id)}/notice`, { body });
      return { ok: data.ok === true, ...(data.stale === true ? { stale: true } : {}) };
    },
    // --- Bot replies on this machine's Claude Code (bot-replies.js) -----------
    /** Long-poll for a bot reply to run here; `{ lane: null }` when none arrived. Polling marks this machine available. */
    /** `machine`: `{ name, projects: string[], models: string[] }`, this machine's bot presence. */
    async claimBotLane({ machineId, platform, machine, ackStopTasks, ackSettleThreads, ackThreadActions, features, waitMs = DISPATCH_CLAIM_WAIT_MS, signal } = {}) {
      const wait = clampInt(waitMs, 0, DISPATCH_CLAIM_WAIT_MS, DISPATCH_CLAIM_WAIT_MS);
      const data = await request('POST', '/code/bots/claim', {
        body: {
          machineId,
          platform,
          ...(machine ? { machine } : {}),
          ...(ackStopTasks?.length ? { ackStopTasks } : {}),
          ...(ackSettleThreads?.length ? { ackSettleThreads } : {}),
          ...(ackThreadActions?.length ? { ackThreadActions } : {}),
          ...(features?.length ? { features } : {}),
          waitMs: wait,
        },
        timeout: wait + (DISPATCH_CLAIM_TIMEOUT_MS - DISPATCH_CLAIM_WAIT_MS),
        signal,
      });
      return {
        lane: normalizeBotLane(data.lane),
        // Cancelled bot tasks whose threads run here: stop them.
        stopTasks: Array.isArray(data.stopTasks) ? data.stopTasks.filter((id) => typeof id === 'string' && id).slice(0, 20) : [],
        // Legacy queued settles from Durango.
        settleThreads: Array.isArray(data.settleThreads) ? data.settleThreads.filter((id) => typeof id === 'string' && id).slice(0, 20) : [],
        // Thread actions a bot requested from elsewhere (manage_thread): run them if the thread is here.
        threadActions: Array.isArray(data.threadActions)
          ? data.threadActions
              .filter(
                (item) =>
                  item &&
                  typeof item === 'object' &&
                  typeof item.id === 'string' &&
                  item.id &&
                  typeof item.threadId === 'string' &&
                  item.threadId &&
                  typeof item.action === 'string' &&
                  item.action
              )
              .slice(0, 20)
              .map((item) => ({
                id: item.id,
                threadId: item.threadId,
                action: item.action,
                ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
                ...(typeof item.modelId === 'string' && item.modelId ? { modelId: item.modelId } : {}),
                ...(typeof item.reasoningEffort === 'string' && item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {}),
                ...(typeof item.accessMode === 'string' && item.accessMode ? { accessMode: item.accessMode } : {}),
                // answer_request: the card button to press for the person (answer_thread_request from elsewhere).
                ...(typeof item.answer === 'string' && item.answer ? { answer: item.answer } : {}),
                ...(typeof item.requestId === 'string' && item.requestId ? { requestId: item.requestId } : {}),
                ...(typeof item.reply === 'string' && item.reply ? { reply: item.reply } : {}),
                ...(typeof item.botName === 'string' && item.botName ? { botName: item.botName } : {}),
              }))
          : [],
        // Thread tools a bot's reply elsewhere (the cloud) runs here: list_threads,
        // read_thread, locate_thread, steer_thread, manage_thread, answer_thread_request.
        threadCalls: Array.isArray(data.threadCalls)
          ? data.threadCalls
              .filter((item) => item && typeof item === 'object' && typeof item.id === 'string' && item.id && typeof item.tool === 'string' && item.tool)
              .slice(0, 10)
              .map((item) => ({
                id: item.id,
                tool: item.tool,
                input: item.input && typeof item.input === 'object' && !Array.isArray(item.input) ? item.input : {},
                botName: typeof item.botName === 'string' ? item.botName.slice(0, 80) : '',
                skipHosts: Array.isArray(item.skipHosts) ? item.skipHosts.filter((name) => typeof name === 'string').slice(0, 20) : [],
              }))
          : [],
        // Cancelled bot lanes or takes to abort immediately.
        cancelledLaneIds: Array.isArray(data.cancelledLaneIds)
          ? data.cancelledLaneIds.filter((id) => typeof id === 'string' && id).slice(0, 40)
          : [],
        cancelledTakeIds: Array.isArray(data.cancelledTakeIds)
          ? data.cancelledTakeIds.filter((id) => typeof id === 'string' && id).slice(0, 40)
          : [],
        // The account has no bots: ask again only after this long.
        ...(Number.isFinite(data.idleMs) && data.idleMs > 0 ? { idleMs: Math.min(data.idleMs, 60 * 60_000) } : {}),
      };
    },
    /** `{ botId, machineId, text, activeTool?, takeInbox }` → `{ stop, cancelled, cancelledTakeIds, cancelledLaneIds, inbox }`. */
    async reportBotLaneProgress({ laneId, signal, ...body } = {}) {
      const data = await request('POST', botLanePath(laneId, 'progress'), { body, signal });
      return {
        stop: data.stop === true,
        cancelled: data.cancelled === true,
        cancelledTakeIds: Array.isArray(data.cancelledTakeIds)
          ? data.cancelledTakeIds.filter((id) => typeof id === 'string' && id).slice(0, 40)
          : [],
        cancelledLaneIds: Array.isArray(data.cancelledLaneIds)
          ? data.cancelledLaneIds.filter((id) => typeof id === 'string' && id).slice(0, 40)
          : [],
        inbox: normalizeBotInbox(data.inbox),
      };
    },
    /**
     * Machine-level bot heartbeat carrying quota health and active harness
     * cooldowns: `POST /api/v1/code/bots/heartbeat`. Returns any cancellation
     * signals from the backend.
     */
    async sendBotHeartbeat({
      machineId,
      platform,
      machine,
      quotaHealth,
      harnessCooldowns,
      activeLaneIds,
      activeTakeIds,
      signal,
    } = {}) {
      const data = await request('POST', '/code/bots/heartbeat', {
        body: {
          machineId,
          ...(platform ? { platform } : {}),
          ...(machine ? { machine } : {}),
          ...(quotaHealth && typeof quotaHealth === 'object' ? { quotaHealth } : {}),
          ...(harnessCooldowns && typeof harnessCooldowns === 'object' ? { harnessCooldowns } : {}),
          ...(Array.isArray(activeLaneIds) && activeLaneIds.length ? { activeLaneIds } : {}),
          ...(Array.isArray(activeTakeIds) && activeTakeIds.length ? { activeTakeIds } : {}),
        },
        signal,
      });
      return {
        ok: data.ok !== false,
        cancelled: data.cancelled === true,
        cancelledLaneIds: Array.isArray(data.cancelledLaneIds)
          ? data.cancelledLaneIds.filter((id) => typeof id === 'string' && id).slice(0, 40)
          : [],
        cancelledTakeIds: Array.isArray(data.cancelledTakeIds)
          ? data.cancelledTakeIds.filter((id) => typeof id === 'string' && id).slice(0, 40)
          : [],
      };
    },
    /**
     * Best-effort proactive offline beacon on OS suspend or app quit:
     * `POST /api/v1/code/bots/offline` with `{ machineId }`. Ignores 404 and
     * network errors gracefully so suspend/quit never blocks.
     */
    async reportBotMachineOffline({ machineId, reason, timeoutMs: beaconTimeoutMs = 2_000 } = {}) {
      const id = str(machineId).trim();
      if (!id) return { ok: false };
      try {
        await request('POST', '/code/bots/offline', {
          body: {
            machineId: id,
            ...(typeof reason === 'string' && reason ? { reason } : {}),
          },
          timeout: beaconTimeoutMs,
        });
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },
    /**
     * One of a reply's messages before its final answer (the text it wrote
     * before a tool call): `{ botId, machineId, index, text, modelId? }` →
     * `{ ok, stop }` (`stop`: the reply was handed elsewhere; `ok` false: refused).
     */
    async sendBotLaneMessage({ laneId, signal, ...body } = {}) {
      const data = await request('POST', botLanePath(laneId, 'message'), { body, signal });
      return { ok: data.stop !== true && !data.refused, stop: data.stop === true };
    },
    /** `{ botId, machineId, name, input, toolCallId, message? }` → `{ result }` (`message`: the index of the message the call was made with). */
    async callBotLaneTool({ laneId, signal, ...body } = {}) {
      const data = await request('POST', botLanePath(laneId, 'tool'), { body, signal, timeout: BOT_TOOL_TIMEOUT_MS });
      return { result: data.result ?? null };
    },
    /** `{ botId, machineId, text, modelId?, failure?, retryElsewhere?, usage?, compact? }` → `{ ok, stored }`. */
    async finishBotLane({ laneId, signal, ...body } = {}) {
      const data = await request('POST', botLanePath(laneId, 'finish'), { body, signal });
      return { ok: data.ok !== false, stored: data.stored === true };
    },
    /** A task the reply runs as a Durango Code thread here: `{ botId, machineId, title, instructions }` → `{ taskId, title }`. */
    async createBotLaneTask({ laneId, signal, ...body } = {}) {
      const data = await request('POST', botLanePath(laneId, 'tasks'), { body, signal });
      if (!str(data.taskId)) throw new DurangoError('api', errorMessageFrom(data) || 'Durango did not record the task.');
      return { taskId: str(data.taskId), title: str(data.title) };
    },
    /** That thread ended: `{ machineId, outcome: 'finished' | 'failed', summary?, error? }` → `{ ok }`. */
    async reportBotTask({ taskId, ...body } = {}) {
      const data = await request('POST', `/code/bots/tasks/${encodeURIComponent(str(taskId))}/report`, { body });
      return { ok: data.ok === true };
    },
    /**
     * That thread still runs but needs the person or looks stuck:
     * `{ machineId, notice: { kind, key, seq, detail } }` → `{ ok, stale? }`.
     * Never on /report: a Durango from before notices would take it for a
     * report without an outcome and fail the task ("the thread stopped").
     */
    async noticeBotTask({ taskId, ...body } = {}) {
      const data = await request('POST', `/code/bots/tasks/${encodeURIComponent(str(taskId))}/notice`, { body });
      return { ok: data.ok === true, ...(data.stale === true ? { stale: true } : {}) };
    },
    /** Outcome of a person- or Ship-button-started turn in a bot-started thread → `{ ok }`. */
    async reportBotThreadTurn(body = {}) {
      const data = await request('POST', '/code/bots/threads/report', { body });
      return { ok: data.ok === true };
    },
    /** A thread call's result (claim `threadCalls`): `{ machineId, callId, result }` → `{ ok }`. */
    async completeBotThreadCall({ signal, ...body } = {}) {
      const data = await request('POST', '/code/bots/threads/calls', { body, signal });
      return { ok: data.ok === true };
    },
    /** Notice while a person- or Ship-button-started turn in a bot-started thread needs the person or looks stuck. */
    async noticeBotThreadTurn(body = {}) {
      const data = await request('POST', '/code/bots/threads/notice', { body });
      return { ok: data.ok === true, ...(data.stale === true ? { stale: true } : {}) };
    },
    // --- Durango Chat local inference (chat-inference-worker.js) ---------------
    /**
     * Heartbeat advertising this computer's opted-in local CLI providers for
     * isolated Durango Chat turns (`POST /api/v1/code/chat-inference/heartbeat`).
     */
    async sendChatInferenceHeartbeat({
      machineId,
      name,
      platform,
      protocolVersion = 1,
      capabilities = ['isolated-text-only'],
      providers = [],
      signal,
      account,
    } = {}) {
      const id = str(machineId).trim();
      if (!id) throw new DurangoError('api', 'A machine id is required.');
      const data = await request('POST', '/code/chat-inference/heartbeat', {
        body: {
          machineId: id,
          name: str(name).trim() || 'Computer',
          platform: str(platform).trim() || 'unknown',
          protocolVersion,
          capabilities: Array.isArray(capabilities) ? capabilities : ['isolated-text-only'],
          providers: Array.isArray(providers) ? providers : [],
        },
        headers: { 'x-durango-machine-id': id },
        signal,
        ...(account ? { account, pinAccount: true } : {}),
      });
      return {
        ok: data.ok !== false,
        now: typeof data.now === 'number' && Number.isFinite(data.now) ? data.now : Date.now(),
        cancelledJobIds: Array.isArray(data.cancelledJobIds)
          ? data.cancelledJobIds.filter((entry) => typeof entry === 'string' && entry).slice(0, 64)
          : [],
      };
    },
    /**
     * Best-effort proactive offline beacon on disable, OS suspend, or app quit:
     * `POST /api/v1/code/chat-inference/offline`. Never throws so teardown never blocks.
     */
    async reportChatInferenceOffline({ machineId, timeoutMs: beaconTimeoutMs = 2_000 } = {}) {
      const id = str(machineId).trim();
      if (!id) return { ok: false };
      try {
        await request('POST', '/code/chat-inference/offline', {
          body: { machineId: id },
          headers: { 'x-durango-machine-id': id },
          timeout: beaconTimeoutMs,
        });
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },
    /**
     * Long-poll for the next isolated Durango Chat turn queued for this computer
     * (`POST /api/v1/code/chat-inference/claim`).
     */
    async claimChatInferenceJob({ machineId, waitMs = DISPATCH_CLAIM_WAIT_MS, signal, account } = {}) {
      const id = str(machineId).trim();
      if (!id) throw new DurangoError('api', 'A machine id is required.');
      const wait = clampInt(waitMs, 0, DISPATCH_CLAIM_WAIT_MS, DISPATCH_CLAIM_WAIT_MS);
      const data = await request('POST', '/code/chat-inference/claim', {
        pinAccount: true,
        account,
        body: { machineId: id, waitMs: wait },
        headers: { 'x-durango-machine-id': id },
        timeout: wait + (DISPATCH_CLAIM_TIMEOUT_MS - DISPATCH_CLAIM_WAIT_MS),
        signal,
      });
      return { job: normalizeChatInferenceJob(data.job) };
    },
    /**
     * Stream accumulated text/reasoning progress for an active isolated chat job
     * (`POST /api/v1/code/chat-inference/jobs/:jobId/progress`).
     */
    async reportChatInferenceProgress({ jobId, machineId, leaseId, seq, text, reasoning, activity, signal, account } = {}) {
      const id = str(machineId).trim();
      const data = await request('POST', chatInferenceJobPath(jobId, 'progress'), {
        body: {
          machineId: id,
          leaseId: str(leaseId).trim(),
          seq: Number.isFinite(Number(seq)) ? Math.floor(Number(seq)) : 0,
          text: typeof text === 'string' ? text : '',
          ...(typeof reasoning === 'string' && reasoning ? { reasoning } : {}),
          ...(Array.isArray(activity) && activity.length > 0 ? { activity } : {}),
        },
        headers: id ? { 'x-durango-machine-id': id } : undefined,
        signal,
        ...(account ? { account, pinAccount: true } : {}),
      });
      return {
        ok: data.ok !== false,
        cancelled: data.cancelled === true,
      };
    },
    /**
     * Execute one Durango Chat server tool on behalf of an active local chat job
     * (`POST /api/v1/code/chat-inference/jobs/:jobId/tool`).
     */
    async callChatInferenceTool({ jobId, machineId, leaseId, toolCallId, name, input, accessMode, signal, account } = {}) {
      const id = str(machineId).trim();
      const data = await request('POST', chatInferenceJobPath(jobId, 'tool'), {
        body: {
          machineId: id,
          leaseId: str(leaseId).trim(),
          toolCallId: str(toolCallId).trim(),
          name: str(name).trim(),
          accessMode,
          input: input ?? {},
        },
        headers: id ? { 'x-durango-machine-id': id } : undefined,
        timeout: 130_000,
        signal,
        ...(account ? { account, pinAccount: true } : {}),
      });
      return {
        ok: data.ok !== false,
        result: data.result,
      };
    },
    /**
     * Report completion, cancellation, or error for a chat inference job
     * (`POST /api/v1/code/chat-inference/jobs/:jobId/finish`).
     */
    async finishChatInferenceJob({
      jobId,
      machineId,
      leaseId,
      ok,
      text,
      reasoning,
      activity,
      usage,
      errorCode,
      errorMessage,
      cancelled,
      signal,
      account,
    } = {}) {
      const id = str(machineId).trim();
      const data = await request('POST', chatInferenceJobPath(jobId, 'finish'), {
        body: {
          machineId: id,
          leaseId: str(leaseId).trim(),
          ok: ok === true,
          ...(typeof text === 'string' ? { text } : {}),
          ...(typeof reasoning === 'string' && reasoning ? { reasoning } : {}),
          ...(Array.isArray(activity) && activity.length > 0 ? { activity } : {}),
          ...(usage && typeof usage === 'object' ? { usage } : {}),
          ...(typeof errorCode === 'string' && errorCode ? { errorCode } : {}),
          ...(typeof errorMessage === 'string' && errorMessage ? { errorMessage } : {}),
          ...(cancelled === true ? { cancelled: true } : {}),
        },
        headers: id ? { 'x-durango-machine-id': id } : undefined,
        signal,
        ...(account ? { account, pinAccount: true } : {}),
      });
      return { ok: data.ok !== false };
    },
    // --- Bots (Sidebar v3): the person's Durango bots and their threads ---------
    /** Whether the connected Durango server supports non-blocking pending bot attachments (null before listBots). */
    supportsPendingBotAttachments() {
      return pendingBotAttachmentsSupported;
    },
    /** → `{ allowed, bots, projectOrder, modelChoices, modelCatalog, pendingAttachments }` (the primary first; modelChoices: null from an older Durango). */
    async listBots() {
      const cached = botCatalog;
      const data = await request('GET', '/bots', { query: { catalogVersion: cached?.version } });
      const catalog = cached && data.modelCatalogVersion === cached.version ? cached : {
        version: data.modelCatalogVersion,
        choices: normalizeBotModelChoices(data.modelChoices),
        models: normalizeBotModelChoices(data.modelCatalog),
      };
      botCatalog = data.allowed && catalog.version && catalog.models ? catalog : null;
      pendingBotAttachmentsSupported = data.pendingAttachments === true;
      return {
        allowed: data.allowed === true,
        bots: Array.isArray(data.bots) ? data.bots : [],
        projectOrder: Array.isArray(data.projectOrder) ? data.projectOrder.filter((key) => typeof key === 'string') : [],
        modelChoices: catalog.choices,
        modelCatalog: catalog.models,
        pendingAttachments: pendingBotAttachmentsSupported,
      };
    },
    /**
     * What this machine's bot-started threads wait on the person for, as a
     * whole set (Durango drops the ones not listed), so their bots' chats show
     * the cards: `{ machineId, machineName?, threads, failed? }` → `{ answers }`:
     * the person's answers given in a bot's chat, for this machine to apply.
     */
    async syncBotThreadRequests({ signal, ...body } = {}) {
      const data = await request('POST', '/code/bots/thread-requests', { body, signal });
      return { ok: data.ok === true, answers: Array.isArray(data.answers) ? data.answers : [] };
    },
    /** The person answers a bot-started thread's request from the bot's chat: `{ requestId, op, reply?, sealed? }` → `{ ok, machineName, online }`. */
    async answerBotThreadRequest(body = {}) {
      const data = await request('POST', '/bots/thread-requests/answer', { body });
      return {
        ok: data.ok === true,
        machineName: typeof data.machineName === 'string' ? data.machineName : null,
        online: data.online === true,
        ...(Number.isFinite(data.at) ? { at: data.at } : {}),
      };
    },
    /** Saves the person's manual Bots sidebar ordering (project groups and/or bots within one project) → `{ ok, projectOrder }`. */
    async reorderBots({ projectOrder, projectKey, botIds } = {}) {
      const body = {
        ...(Array.isArray(projectOrder) ? { projectOrder: projectOrder.map(str).filter(Boolean) } : {}),
        ...(typeof projectKey === 'string' && projectKey.trim() && Array.isArray(botIds)
          ? { projectKey: projectKey.trim(), botIds: botIds.map(str).filter(Boolean) }
          : {}),
      };
      const data = await request('PUT', '/bots/order', { body });
      return {
        ok: true,
        ...(Array.isArray(data?.projectOrder) ? { projectOrder: data.projectOrder.filter((key) => typeof key === 'string') } : {}),
      };
    },
    /** Sets a bot's reply model and/or reasoning effort → `{ model?, reasoningEffort?, bot? }`. */
    async setBotModel(botId, model, reasoningEffort) {
      const body = {
        ...(model ? { model: str(model) } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      };
      const data = await request('PATCH', `/bots/${encodeURIComponent(str(botId))}`, { body });
      return {
        model: typeof data.model === 'string' ? data.model : str(model),
        ...(data.reasoningEffort === null || typeof data.reasoningEffort === 'string'
          ? { reasoningEffort: data.reasoningEffort }
          : reasoningEffort !== undefined
            ? { reasoningEffort }
            : {}),
        ...(data.bot && typeof data.bot === 'object' ? { bot: data.bot } : {}),
      };
    },
    /** Renames a bot → `{ name, bot? }`. */
    async renameBot(botId, name) {
      const data = await request('PATCH', `/bots/${encodeURIComponent(str(botId))}`, { body: { name: str(name) } });
      return {
        name: typeof data.name === 'string' ? data.name : str(name),
        ...(data.bot && typeof data.bot === 'object' ? { bot: data.bot } : {}),
      };
    },
    /** Updates a bot's name, job and/or emoji (`emoji: null` clears it back to auto) → `{ name?, bot? }`. */
    async updateBot(botId, { name, job, emoji } = {}) {
      const body = {
        ...(name !== undefined ? { name: str(name) } : {}),
        ...(job !== undefined ? { job: str(job) } : {}),
        ...(emoji !== undefined ? { emoji: emoji === null ? null : str(emoji) } : {}),
      };
      const data = await request('PATCH', `/bots/${encodeURIComponent(str(botId))}`, { body });
      return {
        ...(typeof data.name === 'string' ? { name: data.name } : name !== undefined ? { name: str(name) } : {}),
        ...(data.bot && typeof data.bot === 'object' ? { bot: data.bot } : {}),
      };
    },
    /** Makes a project bot its project's primary → `{ ok: true, bot? }`. */
    async setBotProjectPrimary(botId) {
      const data = await request('PATCH', `/bots/${encodeURIComponent(str(botId))}`, { body: { projectPrimary: true } });
      return {
        ok: true,
        ...(data.bot && typeof data.bot === 'object' ? { bot: data.bot } : {}),
      };
    },
    /** Deletes (archives) a non-primary bot → `{ ok: true }`. */
    async deleteBot(botId) {
      await request('DELETE', `/bots/${encodeURIComponent(str(botId))}`);
      return { ok: true };
    },
    /** Clears all past conversation for a bot → `{ ok: true, bot? }`. */
    async clearBot(botId) {
      const data = await request('DELETE', `/bots/${encodeURIComponent(str(botId))}/messages`);
      return {
        ok: true,
        ...(data.bot && typeof data.bot === 'object' ? { bot: data.bot } : {}),
      };
    },
    /**
     * → `{ bot, messages, live, hasMore, hasNewer? }`: the newest page, the page
     * before `beforeSeq`, or the new messages after `afterSeq`. `read` marks the bot read.
     */
    async botThread(botId, { limit, read, beforeSeq, afterSeq } = {}) {
      return await request('GET', `/bots/${encodeURIComponent(str(botId))}/messages`, {
        query: {
          limit: clampInt(limit, 1, 200, 80),
          ...(Number.isSafeInteger(beforeSeq) ? { beforeSeq: String(beforeSeq) } : {}),
          ...(Number.isSafeInteger(afterSeq) ? { afterSeq: String(afterSeq) } : {}),
          ...(read ? { read: '1' } : {}),
          // Replies' cards (files, HTML pages, buttons): this version shows them.
          cards: '1',
        },
      });
    },
    /** `{ messageId, content, timeZone? }` → `{ seq }`. Never blocked by a reply in progress. */
    async sendBotMessage(botId, body, { account } = {}) {
      return await request('POST', `/bots/${encodeURIComponent(str(botId))}/messages`, { body, ...(account ? { account } : {}) });
    },
    /** Dismisses an ask_user question card without answering or starting a bot turn → `{ ok, dismissed, needsYou }`. */
    async dismissBotAsk(botId, body = {}, { account } = {}) {
      const data = await request('POST', `/bots/${encodeURIComponent(str(botId))}/ask/dismiss`, {
        body,
        ...(account ? { account } : {}),
      });
      return {
        ok: data?.ok !== false,
        dismissed: data?.dismissed !== false,
        needsYou: data?.needsYou === true,
      };
    },
    /**
     * A file for a bot message, saved to the person's library → `{ part, attachment, attached? }`.
     * When `botId`, `messageId` and `pendingId` are provided, Durango also resolves that pending
     * attachment on the already-sent message in one round trip.
     */
    async uploadBotAttachment({ name, bytes, contentType, account, botId, messageId, pendingId }) {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: contentType || 'application/octet-stream' }), str(name) || 'file');
      if (botId) form.append('botId', str(botId));
      if (messageId) form.append('messageId', str(messageId));
      if (pendingId) form.append('pendingId', str(pendingId));
      return await request('POST', '/bots/attachments', { form, timeout: Math.max(timeoutMs, 180_000), ...(account ? { account } : {}) });
    },
    /** Updates a background-uploaded attachment on an already-sent bot message (status: included | failed | uploading). */
    async updateBotMessageAttachment({ botId, messageId, pendingId, status, part, error, account }) {
      return await request(
        'PATCH',
        `/bots/${encodeURIComponent(str(botId))}/messages/${encodeURIComponent(str(messageId))}/attachments`,
        {
          body: {
            pendingId: str(pendingId),
            status: str(status),
            ...(part ? { part } : {}),
            ...(error ? { error: str(error) } : {}),
          },
          ...(account ? { account } : {}),
        }
      );
    },
    /** Read links (an hour) for files in the person's bot threads, by library id → `[{ id, name, contentType, byteSize, url }]`. */
    async botFileLinks(ids) {
      const data = await request('GET', '/bots/files', { query: { ids: (Array.isArray(ids) ? ids : []).map(str).filter(Boolean).join(',') } });
      return (Array.isArray(data.files) ? data.files : [])
        .filter((file) => str(file?.id) && /^https?:\/\//.test(str(file?.url)))
        .map((file) => ({ id: str(file.id), name: str(file.name), contentType: str(file.contentType), byteSize: Number(file.byteSize) || 0, url: str(file.url) }));
    },
    /**
     * Titles for the changes and threads bot replies name: `{ changes: [chg_…], threads: [id] }` →
     * `{ changes: { [id]: { title, status, url } }, threads: { [id]: { title } } }` (only what the account can read).
     */
    async botRefs({ changes = [], threads = [] } = {}) {
      const query = {};
      if (changes.length) query.changes = changes.join(',');
      if (threads.length) query.threads = threads.join(',');
      const data = await request('GET', '/bots/refs', { query });
      const out = { changes: {}, threads: {} };
      for (const [id, ref] of Object.entries(data?.changes && typeof data.changes === 'object' ? data.changes : {})) {
        const url = str(ref?.url);
        if (str(ref?.title) && /^https?:\/\//.test(url)) out.changes[id] = { title: str(ref.title), status: str(ref.status), url };
      }
      for (const [id, ref] of Object.entries(data?.threads && typeof data.threads === 'object' ? data.threads : {})) {
        if (str(ref?.title)) out.threads[id] = { title: str(ref.title) };
      }
      return out;
    },
    /** Creates a new standalone (projectless) bot: `{ name, job?, emoji?, model?, timeZone? }` → the bot. */
    async createBot(body) {
      const data = await request('POST', '/bots', { body });
      if (!data.bot || typeof data.bot !== 'object') throw new DurangoError('api', errorMessageFrom(data) || 'Durango did not return the new bot.');
      return data.bot;
    },
    /** A project's bot, created the first time: `{ name, repoId?, machineId?, projectId?, timeZone? }` → the bot. */
    async ensureProjectBot(body) {
      const data = await request('POST', '/bots/projects', { body });
      if (!data.bot || typeof data.bot !== 'object') throw new DurangoError('api', errorMessageFrom(data) || 'Durango did not return the project bot.');
      return data.bot;
    },
    /** Creates a new bot in a project: `{ name, repoId?, machineId?, projectId?, projectKey?, botName?, job?, emoji?, model?, timeZone? }` → the bot. */
    async createProjectBot(body) {
      const data = await request('POST', '/bots/projects', { body: { ...body, createNew: true } });
      if (!data.bot || typeof data.bot !== 'object') throw new DurangoError('api', errorMessageFrom(data) || 'Durango did not return the new project bot.');
      return data.bot;
    },
    /** A project bot's notes and files (contract v2: Durango viewer links) → the project, or null for a bot without one. */
    async botProject(botId) {
      const data = await request('GET', `/bots/${encodeURIComponent(str(botId))}/project`, { query: { v: '2' } });
      return data.project ?? null;
    },
    /**
     * A project file: Durango's server stores the bytes (no client storage
     * ids). `{ botId | key, name, bytes, contentType }` → `{ ok, fileId, name, replaced }`.
     */
    async uploadProjectFile({ botId, key, name, bytes, contentType, account }) {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: contentType || 'application/octet-stream' }), str(name));
      if (botId) form.append('botId', str(botId));
      if (key) form.append('key', str(key));
      return await request('POST', '/bots/project-files', { form, timeout: Math.max(timeoutMs, 120_000), ...(account ? { account } : {}) });
    },
    /** A project's notes and files by its key (contract v2: Durango viewer links) → the project. */
    async projectMemory(key) {
      const data = await request('GET', '/bots/projects/memory', {
        query: { key: str(key), v: '2' },
      });
      return data.project ?? null;
    },
    /** Reads one project file server-side (returns text content, or Durango viewer link for binary files). */
    async readProjectFile(key, name) {
      return await request('GET', '/bots/projects/memory/file', {
        query: { key: str(key), name: str(name) },
      });
    },
    /** Changes a project's notes and files by its key (actions as botProjectAction). */
    async projectMemoryAction(key, body, { account } = {}) {
      return await request('POST', '/bots/projects/memory', { body: { ...body, key: str(key) }, timeout: Math.max(timeoutMs, 60_000), ...(account ? { account } : {}) });
    },
    /** Changes a project bot's notes and files: `{ action: 'add_note' | 'delete_note' | 'delete_file', … }` (files upload with uploadProjectFile). */
    async botProjectAction(botId, body, { account } = {}) {
      return await request('POST', `/bots/${encodeURIComponent(str(botId))}/project`, { body, timeout: Math.max(timeoutMs, 60_000), ...(account ? { account } : {}) });
    },
    /** Bots made on this device while signed out (local-bots.js exportForSync) → `{ ok, bots: [{ localId, botId }] }`. */
    async importBots(payload, { account } = {}) {
      const data = await request('POST', '/bots/import', { body: payload, timeout: Math.max(timeoutMs, 60_000), ...(account ? { account } : {}) });
      if (data.ok !== true) throw new DurangoError('api', errorMessageFrom(data) || 'Durango did not accept the bots.');
      return {
        ok: true,
        // false: part of it was deferred (retry later; the import is idempotent).
        complete: data.complete !== false,
        bots: (Array.isArray(data.bots) ? data.bots : [])
          .filter((bot) => bot && typeof bot === 'object')
          .map((bot) => ({ localId: str(bot.localId), botId: str(bot.botId) })),
      };
    },
    async searchChats(q, { limit, cursor } = {}) {
      const data = await request('GET', '/chats', {
        query: { q: str(q).trim(), limit: clampInt(limit, 1, 50, 20), cursor },
      });
      const chats = (Array.isArray(data.data) ? data.data : []).map(normalizeChat).filter((chat) => chat.id);
      chatUrls.record(chats);
      return {
        data: chats,
        nextCursor: typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null,
      };
    },
    /** Best URL for a chat: one Durango returned for it, else Durango's by-id redirect (`/c/<chatId>`). */
    async chatUrl(chatId) {
      const known = chatUrls.get(chatId);
      if (known) return known;
      const credential = await credentials.peek().catch(() => null);
      const base = credential?.baseUrl ?? resolveDurangoBaseUrl(webOrigin());
      const id = str(chatId).trim();
      return new URL(id ? `/c/${encodeURIComponent(id)}` : '/chats', base).toString();
    },
    async readChat(chatId, { cursor, limit } = {}) {
      const id = str(chatId).trim();
      if (!id) throw new DurangoError('api', 'A chat id is required.');
      const data = await request('GET', `/chats/${encodeURIComponent(id)}/messages`, {
        query: { cursor, limit: clampInt(limit, 1, 100, 30) },
      });
      return {
        data: (Array.isArray(data.data) ? data.data : []).map(normalizeMessage),
        nextCursor: typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null,
        total: Number.isFinite(Number(data.total)) ? Number(data.total) : null,
      };
    },
    /**
     * The account's connectors as MCP servers, plus the Authorization header
     * that reaches them (this device's key; durango.sh holds the upstream
     * credentials).
     */
    async listConnectors({ timeout } = {}) {
      const data = await request('GET', '/connectors', timeout ? { timeout } : {});
      const credential = await credentials.get();
      return {
        connectors: (Array.isArray(data.connectors) ? data.connectors : [])
          .map((connector) => normalizeConnector(connector, credential.baseUrl))
          .filter(Boolean),
        authorization: `Bearer ${credential.key}`,
      };
    },
    async recallMemory(query) {
      const data = await request('POST', '/memory/recall', { body: { query: str(query).trim() } });
      return { facts: (Array.isArray(data.facts) ? data.facts : []).map(normalizeFact).filter((fact) => fact.text) };
    },
    async remember(fact) {
      const text = str(fact).trim();
      if (!text) throw new DurangoError('api', 'A non-empty fact is required.');
      const data = await request('POST', '/memory/remember', { body: { fact: text } });
      return { id: str(data.id) };
    },
    // --- Durango inference media (theme backdrops, theme-tools.js) ----------
    /**
     * One generated image's bytes: POST /images/generations with b64_json, so
     * no second download. Spends the user's Durango credits.
     */
    async generateImage({ model, prompt, aspectRatio, imageSize, signal }) {
      const data = await request('POST', '/images/generations', {
        body: {
          model,
          prompt,
          n: 1,
          response_format: 'b64_json',
          ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
          ...(imageSize ? { image_size: imageSize } : {}),
        },
        timeout: MEDIA_REQUEST_TIMEOUT_MS,
        signal,
      });
      const entry = Array.isArray(data.data) ? data.data[0] : null;
      const b64 = typeof entry?.b64_json === 'string' ? entry.b64_json : '';
      if (!b64) throw new DurangoError('api', 'Durango returned no image.');
      return {
        data: Buffer.from(b64, 'base64'),
        mimeType: str(entry.content_type) || 'image/png',
        creditsUsed: Number(data.usage?.credits_used ?? data.credits_used ?? 0) || null,
      };
    },
    /** Starts a video generation; resolves `{ runId }` to poll with videoGeneration. */
    async startVideoGeneration({ model, prompt, aspectRatio, duration, resolution, signal }) {
      const data = await request('POST', '/videos/generations', {
        body: {
          model,
          prompt,
          generate_audio: false,
          ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
          ...(duration ? { duration } : {}),
          ...(resolution ? { resolution } : {}),
        },
        timeout: 60_000,
        signal,
      });
      const runId = str(data.id ?? data.run_id);
      if (!runId) throw new DurangoError('api', 'Durango did not start the video generation.');
      return { runId };
    },
    /** `{ status: running|completed|failed, videoUrls, error, creditsUsed }`. */
    async videoGeneration(runId, { signal } = {}) {
      const data = await request('GET', `/videos/generations/${encodeURIComponent(str(runId))}`, { signal });
      const urls = Array.isArray(data.data) ? data.data.map((video) => str(video?.url)).filter(Boolean) : [];
      return {
        status: str(data.status) || 'running',
        videoUrls: urls,
        error: typeof data.error === 'string' ? data.error : str(data.error?.message) || null,
        creditsUsed: Number(data.usage?.credits_used ?? data.credits_used ?? 0) || null,
      };
    },
    /** Bytes of a generated image or video on Durango (an /api/v1 URL from above). */
    async downloadGeneratedMedia(mediaUrl, { signal } = {}) {
      const session = await readSession();
      if (!session?.token) throw notSignedIn();
      const credential = await credentials.get();
      const url = new URL(mediaUrl, credential.baseUrl);
      if (url.origin !== new URL(credential.baseUrl).origin || !url.pathname.startsWith('/api/v1/')) {
        throw new DurangoError('api', 'Refusing to download media from outside Durango.');
      }
      let response;
      try {
        const timeoutSignal = AbortSignal.timeout(MEDIA_REQUEST_TIMEOUT_MS);
        response = await fetchImpl(url, {
          headers: { authorization: `Bearer ${credential.key}` },
          signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
        });
      } catch (error) {
        throw networkError('Durango', error);
      }
      if (!response.ok) {
        throw new DurangoError('api', `Media download failed (${response.status}).`, { status: response.status });
      }
      return {
        data: Buffer.from(await response.arrayBuffer()),
        mimeType: response.headers.get('content-type') || 'application/octet-stream',
      };
    },
    // --- Community themes (durango.sh/code/themes, theme-community.js) --------
    // Writes take `{ anonymousKey }` to act as the device's anonymous owner
    // instead of the signed-in account (sharing needs no account).
    /** Whether a Durango account is signed in on this device. */
    async signedIn() {
      return Boolean((await readSession().catch(() => null))?.token);
    },
    /** `assets: [{ name, sha256, size }]` → `[{ name, sha256, contentType, uploadUrl | null }]`. */
    async prepareThemeUploads(assets, { signal, anonymousKey } = {}) {
      const data = await themeRequest('POST', '/themes/uploads', { body: { assets }, signal, anonymousKey });
      return Array.isArray(data.uploads) ? data.uploads : [];
    },
    /** Shares a theme (or updates the shared one: `slug`); resolves its summary. */
    async publishTheme(body, { signal, anonymousKey } = {}) {
      return themeRequest('POST', '/themes', { body, timeout: 60_000, signal, anonymousKey });
    },
    async setSharedThemeListed(slug, listed, { anonymousKey } = {}) {
      return themeRequest('PATCH', `/themes/${encodeURIComponent(str(slug))}`, { body: { listed: listed === true }, anonymousKey });
    },
    async deleteSharedTheme(slug, { anonymousKey } = {}) {
      return themeRequest('DELETE', `/themes/${encodeURIComponent(str(slug))}`, { anonymousKey });
    },
    async listOwnSharedThemes({ anonymousKey } = {}) {
      const data = await themeRequest('GET', '/themes/mine', { anonymousKey });
      return Array.isArray(data.themes) ? data.themes : [];
    },
    /** Counts an install for the signed-in account (once per account). */
    async recordThemeInstall(slug) {
      return request('POST', `/themes/${encodeURIComponent(str(slug))}/installs`);
    },
    /** A shared theme with its files' download URLs; public, no account needed. */
    async communityTheme(slug, { signal } = {}) {
      return publicGet(`/themes/${encodeURIComponent(str(slug))}`, { signal });
    },
    /** The public gallery: `{ themes, nextOffset }`. */
    async communityThemes({ q, sort, limit } = {}, { signal } = {}) {
      return publicGet('/themes', { query: { q, sort, limit }, signal });
    },
    /** Durango Notes (/notes): list or full-text search. */
    async listNotes({ q, kind, parentId, projectName, tag, favorite, includeArchived, limit } = {}, { signal } = {}) {
      return request('GET', '/notes', {
        query: {
          q,
          kind,
          parentId,
          projectName,
          tag,
          favorite: favorite === undefined ? undefined : String(favorite),
          includeArchived: includeArchived ? 'true' : undefined,
          limit,
        },
        signal,
      });
    },
    /** Durango Notes: read full note detail by id. */
    async getNote(noteId, { signal } = {}) {
      const id = str(noteId).trim();
      if (!id) throw new DurangoError('api', 'A note id is required.');
      return request('GET', `/notes/${encodeURIComponent(id)}`, { signal });
    },
    /** Durango Notes: exact case-insensitive title lookup. */
    async getNoteByTitle(title, { signal } = {}) {
      const clean = str(title).trim();
      if (!clean) throw new DurangoError('api', 'A note title is required.');
      return request('GET', '/notes', { query: { title: clean }, signal });
    },
    /** Durango Notes: get or create a dated Daily Note ('today' or 'YYYY-MM-DD'). */
    async getDailyNote(date, { signal } = {}) {
      return request('GET', '/notes/daily', { query: { date }, signal });
    },
    /** Durango Notes: create a page or subpage. */
    async createNote(payload, { signal } = {}) {
      return request('POST', '/notes', { body: payload ?? {}, signal });
    },
    /** Durango Notes: update metadata, body, or a heading section. */
    async updateNote(noteId, payload, { signal } = {}) {
      const id = str(noteId).trim();
      if (!id) throw new DurangoError('api', 'A note id is required.');
      return request('PATCH', `/notes/${encodeURIComponent(id)}`, { body: payload ?? {}, signal });
    },
    /** Durango Notes: get-or-create a Daily Note and append/replace a section. */
    async appendDailyNote(payload, { signal } = {}) {
      return request('POST', '/notes/daily', { body: payload ?? {}, signal });
    },
    /** Durango Notes: move/re-parent/reorder a page. */
    async moveNote(noteId, payload, { signal } = {}) {
      const id = str(noteId).trim();
      if (!id) throw new DurangoError('api', 'A note id is required.');
      return request('POST', `/notes/${encodeURIComponent(id)}/move`, { body: payload ?? {}, signal });
    },
    /** Durango Notes: archive a note (and subpages), or permanently purge. */
    async archiveNote(noteId, { permanent = false } = {}, { signal } = {}) {
      const id = str(noteId).trim();
      if (!id) throw new DurangoError('api', 'A note id is required.');
      return request('DELETE', `/notes/${encodeURIComponent(id)}`, {
        query: permanent ? { permanent: 'true' } : undefined,
        signal,
      });
    },
    /** Durango Notes: restore an archived note. */
    async restoreNote(noteId, { signal } = {}) {
      const id = str(noteId).trim();
      if (!id) throw new DurangoError('api', 'A note id is required.');
      return request('POST', `/notes/${encodeURIComponent(id)}/restore`, { signal });
    },
    /** Durango Notes: idempotent batch import. */
    async importNotes(payload, { signal } = {}) {
      return request('POST', '/notes/import', { body: payload ?? {}, signal });
    },
    // --- Creator Studio Movie Editor (/api/v1/studio/movie/canvases) --------
    /** Creator Studio Movie Editor: list the signed-in user's movie canvases. */
    async listMovieCanvases({ signal } = {}) {
      return request('GET', '/studio/movie/canvases', { signal });
    },
    /** Creator Studio Movie Editor: get a movie canvas detail by id or "latest". */
    async getMovieCanvas(canvasId = 'latest', { signal } = {}) {
      const id = str(canvasId).trim() || 'latest';
      return request('GET', `/studio/movie/canvases/${encodeURIComponent(id)}`, { signal });
    },
    /** Creator Studio Movie Editor: create a new movie canvas. */
    async createMovieCanvas({ name, aspect, fps } = {}, { signal } = {}) {
      return request('POST', '/studio/movie/canvases', {
        body: {
          ...(name !== undefined ? { name } : {}),
          ...(aspect !== undefined ? { aspect } : {}),
          ...(fps !== undefined ? { fps } : {}),
        },
        signal,
      });
    },
    /** Creator Studio Movie Editor: apply canvas ops and/or rename a canvas. */
    async patchMovieCanvas(canvasId, { name, ops, expectedRevision } = {}, { signal } = {}) {
      const id = str(canvasId).trim();
      if (!id) throw new DurangoError('api', 'A movie canvas id is required.');
      return request('PATCH', `/studio/movie/canvases/${encodeURIComponent(id)}`, {
        body: {
          ...(name !== undefined ? { name } : {}),
          ...(ops !== undefined ? { ops } : {}),
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        },
        signal,
      });
    },
    /** Creator Studio Movie Editor: delete a movie canvas. */
    async deleteMovieCanvas(canvasId, { signal } = {}) {
      const id = str(canvasId).trim();
      if (!id) throw new DurangoError('api', 'A movie canvas id is required.');
      return request('DELETE', `/studio/movie/canvases/${encodeURIComponent(id)}`, { signal });
    },
    /**
     * Creator Studio Movie Editor: download a canvas media asset directly to
     * `destFilePath` via an atomic `.part` file, verifying Content-Length when
     * present and cleaning up `.part` on any error.
     */
    async downloadMovieCanvasMedia(downloadPath, destFilePath, { signal, timeout = MOVIE_MEDIA_DOWNLOAD_TIMEOUT_MS } = {}) {
      const rawPath = str(downloadPath).trim();
      if (!rawPath) throw new DurangoError('api', 'A media download path is required.');
      const dest = str(destFilePath).trim();
      if (!dest) throw new DurangoError('api', 'A destination file path is required.');
      const session = await readSession();
      if (!session?.token) throw notSignedIn();
      let credential = await credentials.get();
      for (let attempt = 0; ; attempt += 1) {
        const url = new URL(rawPath, credential.baseUrl);
        if (
          url.origin !== new URL(credential.baseUrl).origin ||
          !url.pathname.startsWith('/api/v1/studio/movie/canvases/')
        ) {
          throw new DurangoError('api', 'Refusing to download movie canvas media from outside Durango.');
        }
        let response;
        try {
          const timeoutSignal = AbortSignal.timeout(timeout);
          response = await fetchImpl(url, {
            method: 'GET',
            headers: { authorization: `Bearer ${credential.key}` },
            signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
            redirect: 'follow',
          });
        } catch (error) {
          throw networkError('Durango', error);
        }
        if (response.status === 401) {
          if (attempt === 0) {
            credential = await credentials.refresh(credential.keyId);
            continue;
          }
          throw new DurangoError('not_connected', "Durango rejected this device's key. Sign out and back in to reconnect.", {
            status: 401,
          });
        }
        if (!response.ok) {
          const data = await readJson(response);
          throw new DurangoError(
            'api',
            errorMessageFrom(data) || `Movie media download failed (${response.status}).`,
            { status: response.status, apiCode: errorCodeFrom(data) }
          );
        }
        await mkdir(path.dirname(dest), { recursive: true });
        const partPath = `${dest}.part`;
        try {
          if (response.body && typeof response.body.getReader === 'function') {
            await pipeline(Readable.fromWeb(response.body), createWriteStream(partPath));
          } else {
            await writeFile(partPath, Buffer.from(await response.arrayBuffer()));
          }
          const written = await stat(partPath);
          const expectedLengthHeader = response.headers?.get?.('content-length');
          if (expectedLengthHeader !== null && expectedLengthHeader !== undefined && expectedLengthHeader !== '') {
            const expectedLength = Number(expectedLengthHeader);
            if (Number.isFinite(expectedLength) && expectedLength >= 0 && written.size !== expectedLength) {
              throw new DurangoError(
                'network',
                `Incomplete media download (expected ${expectedLength} bytes, got ${written.size}).`
              );
            }
          }
          await rename(partPath, dest);
          return {
            path: dest,
            bytes: written.size,
            contentType: response.headers?.get?.('content-type') || 'application/octet-stream',
          };
        } catch (error) {
          await unlink(partPath).catch(() => {});
          if (error instanceof DurangoError) throw error;
          throw networkError('Durango media stream', error);
        }
      }
    },
    /**
     * Creator Studio Movie Editor: upload a rendered local video file directly
     * to object storage via presigned multipart URLs (no overall time cap, with
     * per-part retries and live progress reporting), then commit it via
     * `POST /api/v1/studio/movie/canvases/:id/publish` (falling back to direct
     * streaming on older servers without `/publish/presign`).
     */
    async publishMovieCanvasRender(
      canvasId,
      { filePath, name, place, filename, expectedRevision } = {},
      {
        signal,
        timeout,
        partTimeout = timeout ?? MOVIE_PUBLISH_PART_TIMEOUT_MS,
        rpcTimeout = MOVIE_PUBLISH_RPC_TIMEOUT_MS,
        completeTimeout = MOVIE_PUBLISH_COMPLETE_TIMEOUT_MS,
        maxPartAttempts = MOVIE_PUBLISH_PART_MAX_ATTEMPTS,
        concurrency = MOVIE_PUBLISH_CONCURRENCY,
        retryBaseDelayMs = MOVIE_PUBLISH_RETRY_BASE_DELAY_MS,
        resumeState,
        onCheckpoint,
        onProgress,
      } = {}
    ) {
      const id = str(canvasId).trim() || 'latest';
      const sourcePath = str(filePath).trim();
      if (!sourcePath) throw new DurangoError('api', 'A local video filePath is required.');
      let fileInfo;
      try {
        fileInfo = await stat(sourcePath);
      } catch (error) {
        throw new DurangoError('api', `Could not read render file "${sourcePath}": ${error?.message ?? error}`);
      }
      if (!fileInfo.isFile() || fileInfo.size <= 0) {
        throw new DurangoError('api', `Render file "${sourcePath}" must be a non-empty file.`);
      }
      const uploadFilename = (typeof filename === 'string' && filename.trim()) || path.basename(sourcePath);
      const ext = path.extname(uploadFilename).toLowerCase();
      const contentType =
        ext === '.mov'
          ? 'video/quicktime'
          : ext === '.webm'
            ? 'video/webm'
            : ext === '.mkv'
              ? 'video/x-matroska'
              : ext === '.mp4' || ext === '.m4v'
                ? 'video/mp4'
                : 'application/octet-stream';
      const normalizedRevision =
        expectedRevision !== undefined && expectedRevision !== null && Number.isFinite(Number(expectedRevision))
          ? Math.trunc(Number(expectedRevision))
          : undefined;
      const trimmedName = typeof name === 'string' && name.trim() ? name.trim() : undefined;
      const trimmedPlace = typeof place === 'string' && place.trim() ? place.trim() : undefined;

      const session = await readSession();
      if (!session?.token) throw notSignedIn();
      let credential = await credentials.get();

      const buildSignal = (timeoutMs, extraSignal) => {
        const signals = [];
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
        if (signal) signals.push(signal);
        if (extraSignal) signals.push(extraSignal);
        if (signals.length === 0) return undefined;
        return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
      };

      const sleepWithSignal = (ms, extraSignal) =>
        new Promise((resolve, reject) => {
          if (signal?.aborted) return reject(signal.reason ?? new Error('Aborted'));
          if (extraSignal?.aborted) return reject(extraSignal.reason ?? new Error('Aborted'));
          const timer = setTimeout(() => {
            cleanup();
            resolve();
          }, ms);
          const onAbort = () => {
            clearTimeout(timer);
            cleanup();
            reject(signal?.reason ?? extraSignal?.reason ?? new Error('Aborted'));
          };
          const cleanup = () => {
            signal?.removeEventListener('abort', onAbort);
            extraSignal?.removeEventListener('abort', onAbort);
          };
          signal?.addEventListener('abort', onAbort, { once: true });
          extraSignal?.addEventListener('abort', onAbort, { once: true });
        });

      const isRetryablePartStatus = (status) => status === 408 || status === 429 || status >= 500;
      const retryDelayMsFor = (attemptNumber, retryAfterHeader) => {
        if (retryAfterHeader) {
          const secs = Number(retryAfterHeader);
          if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 60_000);
          const at = Date.parse(retryAfterHeader);
          if (Number.isFinite(at)) return Math.min(Math.max(0, at - Date.now()), 60_000);
        }
        const exp = Math.min(30_000, Math.max(0, retryBaseDelayMs) * 2 ** (attemptNumber - 1));
        return Math.round(exp * (0.75 + Math.random() * 0.5));
      };

      const emitProgress = (payload) => {
        if (typeof onProgress !== 'function') return;
        try {
          onProgress(payload);
        } catch {
          // Never break an upload because a progress listener threw.
        }
      };

      const emitCheckpoint = async (state) => {
        if (typeof onCheckpoint !== 'function') return;
        try {
          await onCheckpoint(state);
        } catch {
          // Checkpoint persistence is best-effort and must not abort an active upload.
        }
      };

      const fileHandle = await open(sourcePath, 'r');
      try {
        const putSlice = async ({ url, start, length, partNumber, totalParts, sliceContentType, extraSignal }) => {
          const attempts = Math.max(1, Math.trunc(maxPartAttempts) || 1);
          const partLabel = totalParts > 1 ? `Storage (part ${partNumber}/${totalParts})` : 'Storage';
          // Read exact part bytes once into a Buffer so Undici sends a deterministic
          // fixed-length body without lazy Blob.stream() socket/retry fragility.
          const bodyBuffer = await readExactSlice(fileHandle, start, length);
          let lastError;
          for (let partAttempt = 1; partAttempt <= attempts; partAttempt += 1) {
            if (signal?.aborted || extraSignal?.aborted) {
              throw networkError(
                partLabel,
                signal?.reason ?? extraSignal?.reason ?? new Error('Upload cancelled'),
                { code: 'storage_network' }
              );
            }
            const headers = { 'content-length': String(length) };
            if (sliceContentType) headers['content-type'] = sliceContentType;
            // On retries, force a fresh TCP connection so we don't reuse a wedged/reset keep-alive socket.
            if (partAttempt > 1) headers.connection = 'close';
            let response;
            try {
              response = await fetchImpl(new URL(url), {
                method: 'PUT',
                headers,
                body: bodyBuffer,
                signal: buildSignal(partTimeout, extraSignal),
                redirect: 'error',
              });
            } catch (error) {
              lastError = networkError(partLabel, error, { code: 'storage_network' });
              if (signal?.aborted || extraSignal?.aborted || partAttempt >= attempts) {
                throw lastError;
              }
              await sleepWithSignal(retryDelayMsFor(partAttempt), extraSignal);
              continue;
            }
            if (!response.ok) {
              const detail = await response.text().catch(() => '');
              lastError = new DurangoError(
                'api',
                `Direct render upload to ${partLabel.toLowerCase()} failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ''}`,
                { status: response.status }
              );
              if (!isRetryablePartStatus(response.status) || partAttempt >= attempts) {
                throw lastError;
              }
              await sleepWithSignal(
                retryDelayMsFor(partAttempt, response.headers?.get?.('retry-after')),
                extraSignal
              );
              continue;
            }
            return (response.headers?.get?.('etag') ?? response.headers?.get?.('ETag') ?? '').trim();
          }
          throw lastError;
        };

        const parseValidResume = (candidate) => {
          if (!candidate || typeof candidate !== 'object') return null;
          const uploadToken = typeof candidate.uploadToken === 'string' ? candidate.uploadToken.trim() : '';
          const partUrls = Array.isArray(candidate.partUrls)
            ? candidate.partUrls.filter((u) => typeof u === 'string' && u.length > 0)
            : [];
          const partSize = typeof candidate.partSize === 'number' && candidate.partSize > 0 ? candidate.partSize : 0;
          const expiresAt = typeof candidate.expiresAt === 'number' ? candidate.expiresAt : 0;
          if (!uploadToken || partUrls.length < 2 || !partSize) return null;
          if (Math.ceil(fileInfo.size / partSize) !== partUrls.length) return null;
          // Require at least 5 minutes left on the presigned session before resuming.
          if (expiresAt > 0 && expiresAt <= Date.now() + 5 * 60 * 1000) return null;
          const completedMap = {};
          if (candidate.completedParts && typeof candidate.completedParts === 'object') {
            for (const [k, v] of Object.entries(candidate.completedParts)) {
              const pn = Number(k);
              if (Number.isInteger(pn) && pn >= 1 && pn <= partUrls.length && typeof v === 'string' && v.trim()) {
                completedMap[pn] = v.trim();
              }
            }
          }
          if (Object.keys(completedMap).length === 0) return null;
          return {
            uploadToken,
            partUrls,
            partSize,
            isMultipart: true,
            signedContentType:
              typeof candidate.contentType === 'string' && candidate.contentType ? candidate.contentType : contentType,
            resolvedCanvasId:
              typeof candidate.canvasId === 'string' && candidate.canvasId.trim() ? candidate.canvasId.trim() : id,
            expiresAt,
            completedMap,
          };
        };

        const uploadMultipartAndComplete = async (sessionState, { allowExpiredReset }) => {
          const {
            uploadToken,
            partUrls,
            partSize,
            isMultipart,
            signedContentType,
            resolvedCanvasId,
            expiresAt,
            completedMap,
          } = sessionState;
          const totalParts = isMultipart ? partUrls.length : 1;
          const results = new Array(totalParts);
          let uploadedBytes = 0;
          let completedParts = 0;
          const pendingIndices = [];

          if (isMultipart) {
            for (let index = 0; index < totalParts; index += 1) {
              const partNumber = index + 1;
              const existingEtag = completedMap?.[partNumber];
              const start = index * partSize;
              const length = Math.min(partSize, fileInfo.size - start);
              if (existingEtag) {
                results[index] = { partNumber, etag: existingEtag };
                completedParts += 1;
                uploadedBytes += length;
              } else {
                pendingIndices.push(index);
              }
            }
          }
          const resumedBytes = uploadedBytes;
          const resumedParts = completedParts;

          emitProgress({
            phase: 'uploading',
            uploadedBytes,
            totalBytes: fileInfo.size,
            completedParts,
            totalParts,
            resumedBytes,
            resumedParts,
            canvasId: resolvedCanvasId,
          });

          const checkpointSnapshot = () => {
            const completedRecord = {};
            for (const entry of results) {
              if (entry?.partNumber && entry?.etag) completedRecord[entry.partNumber] = entry.etag;
            }
            return {
              uploadToken,
              partUrls,
              partSize,
              contentType: signedContentType,
              canvasId: resolvedCanvasId,
              expiresAt,
              completedParts: completedRecord,
            };
          };

          let parts;
          if (isMultipart) {
            if (completedParts === 0) {
              await emitCheckpoint(checkpointSnapshot());
            }
            const abort = new AbortController();
            let cursor = 0;
            const workerCount = Math.min(Math.max(1, Math.trunc(concurrency) || 1), Math.max(1, pendingIndices.length));
            const worker = async () => {
              while (!abort.signal.aborted && !signal?.aborted && cursor < pendingIndices.length) {
                const index = pendingIndices[cursor];
                cursor += 1;
                const start = index * partSize;
                const length = Math.min(partSize, fileInfo.size - start);
                const etag = await putSlice({
                  url: partUrls[index],
                  start,
                  length,
                  partNumber: index + 1,
                  totalParts,
                  extraSignal: abort.signal,
                });
                results[index] = { partNumber: index + 1, etag };
                completedParts += 1;
                uploadedBytes += length;
                await emitCheckpoint(checkpointSnapshot());
                emitProgress({
                  phase: 'uploading',
                  uploadedBytes,
                  totalBytes: fileInfo.size,
                  completedParts,
                  totalParts,
                  resumedBytes,
                  resumedParts,
                  canvasId: resolvedCanvasId,
                });
              }
            };
            try {
              if (pendingIndices.length > 0) {
                await Promise.all(Array.from({ length: workerCount }, () => worker()));
              }
            } catch (error) {
              abort.abort();
              if (allowExpiredReset && error instanceof DurangoError && (error.status === 403 || error.status === 404)) {
                await emitCheckpoint(null);
                return null;
              }
              throw error;
            }
            if (results.every((part) => Boolean(part?.etag))) {
              parts = results;
            }
          } else {
            await putSlice({
              url: partUrls[0],
              start: 0,
              length: fileInfo.size,
              partNumber: 1,
              totalParts: 1,
              sliceContentType: signedContentType,
            });
            completedParts = 1;
            uploadedBytes = fileInfo.size;
            emitProgress({
              phase: 'uploading',
              uploadedBytes,
              totalBytes: fileInfo.size,
              completedParts,
              totalParts,
              resumedBytes: 0,
              resumedParts: 0,
              canvasId: resolvedCanvasId,
            });
          }

          emitProgress({
            phase: 'finalizing',
            uploadedBytes: fileInfo.size,
            totalBytes: fileInfo.size,
            completedParts: totalParts,
            totalParts,
            resumedBytes,
            resumedParts,
            canvasId: resolvedCanvasId,
          });

          const completeBody = JSON.stringify({
            uploadToken,
            ...(parts ? { parts } : {}),
            ...(trimmedName ? { name: trimmedName } : {}),
            ...(trimmedPlace ? { place: trimmedPlace } : {}),
            filename: uploadFilename,
            ...(normalizedRevision !== undefined ? { expectedRevision: normalizedRevision } : {}),
          });
          for (let completeAttempt = 0; ; completeAttempt += 1) {
            const publishUrl = new URL(
              `/api/v1/studio/movie/canvases/${encodeURIComponent(resolvedCanvasId)}/publish`,
              credential.baseUrl
            );
            let completeRes;
            try {
              completeRes = await fetchImpl(publishUrl, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${credential.key}`,
                  accept: 'application/json',
                  'content-type': 'application/json',
                },
                body: completeBody,
                signal: buildSignal(completeTimeout),
                redirect: 'error',
              });
            } catch (error) {
              throw networkError('Durango', error);
            }
            if (completeRes.status === 401) {
              if (completeAttempt === 0) {
                credential = await credentials.refresh(credential.keyId);
                continue;
              }
              throw new DurangoError('not_connected', "Durango rejected this device's key. Sign out and back in to reconnect.", {
                status: 401,
              });
            }
            const completeData = await readJson(completeRes);
            if (!completeRes.ok) {
              const apiCode = errorCodeFrom(completeData);
              if (allowExpiredReset && (completeRes.status === 400 || completeRes.status === 404) && apiCode === 'upload_expired') {
                await emitCheckpoint(null);
                return null;
              }
              throw new DurangoError(
                'api',
                errorMessageFrom(completeData) || `Movie render publish failed (${completeRes.status}).`,
                { status: completeRes.status, apiCode }
              );
            }
            await emitCheckpoint(null);
            return completeData ?? {};
          }
        };

        // Try resuming an unexpired multipart checkpoint before requesting a new presign.
        const validResume = parseValidResume(resumeState);
        if (validResume) {
          const resumedResult = await uploadMultipartAndComplete(validResume, { allowExpiredReset: true });
          if (resumedResult) return resumedResult;
        }

        emitProgress({
          phase: 'presigning',
          uploadedBytes: 0,
          totalBytes: fileInfo.size,
          completedParts: 0,
          totalParts: 0,
          resumedBytes: 0,
          resumedParts: 0,
          canvasId: id,
        });

        for (let attempt = 0; ; attempt += 1) {
          const presignUrl = new URL(
            `/api/v1/studio/movie/canvases/${encodeURIComponent(id)}/publish/presign`,
            credential.baseUrl
          );
          let presignRes;
          try {
            presignRes = await fetchImpl(presignUrl, {
              method: 'POST',
              headers: {
                authorization: `Bearer ${credential.key}`,
                accept: 'application/json',
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                filename: uploadFilename,
                byteSize: fileInfo.size,
                contentType,
                ...(trimmedName ? { name: trimmedName } : {}),
                ...(trimmedPlace ? { place: trimmedPlace } : {}),
                ...(normalizedRevision !== undefined ? { expectedRevision: normalizedRevision } : {}),
              }),
              signal: buildSignal(rpcTimeout),
              redirect: 'error',
            });
          } catch (error) {
            throw networkError('Durango', error);
          }

          if (presignRes.status === 401) {
            if (attempt === 0) {
              credential = await credentials.refresh(credential.keyId);
              continue;
            }
            throw new DurangoError('not_connected', "Durango rejected this device's key. Sign out and back in to reconnect.", {
              status: 401,
            });
          }

          if (presignRes.status !== 404 && presignRes.status !== 405) {
            const presignData = await readJson(presignRes);
            if (!presignRes.ok) {
              throw new DurangoError(
                'api',
                errorMessageFrom(presignData) || `Movie render presign failed (${presignRes.status}).`,
                { status: presignRes.status, apiCode: errorCodeFrom(presignData) }
              );
            }

            const uploadToken = typeof presignData?.uploadToken === 'string' ? presignData.uploadToken : '';
            const partUrls = Array.isArray(presignData?.partUrls)
              ? presignData.partUrls.filter((u) => typeof u === 'string')
              : [];
            const partSize = typeof presignData?.partSize === 'number' ? presignData.partSize : fileInfo.size;
            const isMultipart = presignData?.method === 'multipart' || partUrls.length > 1;
            const signedContentType =
              typeof presignData?.contentType === 'string' && presignData.contentType
                ? presignData.contentType
                : contentType;
            const resolvedCanvasId =
              typeof presignData?.canvasId === 'string' && presignData.canvasId.trim()
                ? presignData.canvasId.trim()
                : id;
            const expiresAt =
              typeof presignData?.expiresAt === 'number' && Number.isFinite(presignData.expiresAt)
                ? presignData.expiresAt
                : Date.now() + 11.5 * 60 * 60 * 1000;

            if (uploadToken && partUrls.length > 0) {
              return await uploadMultipartAndComplete(
                {
                  uploadToken,
                  partUrls,
                  partSize,
                  isMultipart,
                  signedContentType,
                  resolvedCanvasId,
                  expiresAt,
                  completedMap: {},
                },
                { allowExpiredReset: false }
              );
            }
          }

          // Fallback for older servers that do not expose /publish/presign.
          const url = new URL(`/api/v1/studio/movie/canvases/${encodeURIComponent(id)}/publish`, credential.baseUrl);
          if (trimmedName) url.searchParams.set('name', trimmedName);
          if (trimmedPlace) url.searchParams.set('place', trimmedPlace);
          if (uploadFilename) url.searchParams.set('filename', uploadFilename);
          if (normalizedRevision !== undefined) {
            url.searchParams.set('expectedRevision', String(normalizedRevision));
          }
          const stream = createReadStream(sourcePath);
          let response;
          try {
            response = await fetchImpl(url, {
              method: 'POST',
              headers: {
                authorization: `Bearer ${credential.key}`,
                accept: 'application/json',
                'content-type': 'application/octet-stream',
                'content-length': String(fileInfo.size),
              },
              body: stream,
              duplex: 'half',
              signal: buildSignal(partTimeout),
              redirect: 'error',
            });
          } catch (error) {
            stream.destroy();
            throw networkError('Durango', error);
          }
          const data = await readJson(response);
          if (response.status === 401) {
            if (attempt === 0) {
              credential = await credentials.refresh(credential.keyId);
              continue;
            }
            throw new DurangoError('not_connected', "Durango rejected this device's key. Sign out and back in to reconnect.", {
              status: 401,
            });
          }
          if (!response.ok) {
            throw new DurangoError(
              'api',
              errorMessageFrom(data) || `Movie render publish failed (${response.status}).`,
              { status: response.status, apiCode: errorCodeFrom(data) }
            );
          }
          return data ?? {};
        }
      } finally {
        await fileHandle.close().catch(() => {});
      }
    },
  };
};

const MEDIA_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const MOVIE_MEDIA_DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
// Multipart uploads have no overall wall-clock cap; each 16 MiB part gets a
// bounded stall timeout (catches wedged sockets fast while still allowing slow
// links down to ~90 KB/s), 2 concurrent workers (avoids bufferbloat on typical
// home uplinks), and up to 8 retries (~2–2.5 min transient-outage budget) over
// fresh connections, with resumable per-part checkpointing.
const MOVIE_PUBLISH_PART_TIMEOUT_MS = 3 * 60 * 1000;
const MOVIE_PUBLISH_RPC_TIMEOUT_MS = 60 * 1000;
const MOVIE_PUBLISH_COMPLETE_TIMEOUT_MS = 10 * 60 * 1000;
const MOVIE_PUBLISH_PART_MAX_ATTEMPTS = 8;
const MOVIE_PUBLISH_CONCURRENCY = 2;
const MOVIE_PUBLISH_RETRY_BASE_DELAY_MS = 1_500;

// ---------------------------------------------------------------------------
// DURANGO_MOCK=1: fixture client for development, GUI verification and tests.
// Never talks to the network and needs no account.

const MOCK_CHATS = [
  {
    id: 'jd7mockchat0001billingrewrite',
    projectId: 'mockproject01',
    title: 'Billing rewrite plan',
    updatedAt: '2026-10-12T16:20:00.000Z',
    snippet: 'Move metered usage to credits, keep Stripe only for top-ups…',
    url: 'https://durango.sh/chats/mockproject01?node=jd7mockchat0001billingrewrite',
  },
  {
    id: 'jd7mockchat0002futuremaildeploy',
    projectId: 'mockproject01',
    title: 'futuremail deploy checklist',
    updatedAt: '2026-10-11T09:05:00.000Z',
    snippet: 'Railway service, pnpm build, run migrations before switching traffic.',
    url: 'https://durango.sh/chats/mockproject01?node=jd7mockchat0002futuremaildeploy',
  },
  {
    id: 'jd7mockchat0003onboardingcopy',
    projectId: 'mockproject02',
    title: 'Onboarding copy ideas',
    updatedAt: '2026-10-02T13:45:00.000Z',
    snippet: 'Short, friendly, no exclamation marks. Lead with the outcome.',
    url: 'https://durango.sh/chats/mockproject02?node=jd7mockchat0003onboardingcopy',
  },
];

const MOCK_MESSAGES = {
  jd7mockchat0001billingrewrite: [
    { id: 'm1', role: 'user', content: 'Plan the billing rewrite: credits for usage, Stripe only for top-ups.', createdAt: '2026-10-12T16:00:00.000Z' },
    { id: 'm2', role: 'assistant', content: 'Phase 1: ledger table. Phase 2: metering. Phase 3: migrate plans.', createdAt: '2026-10-12T16:20:00.000Z' },
  ],
};

// DURANGO_MOCK_BOT_LANES=<file.json> (with DURANGO_MOCK=1): bot replies to
// offer, one after the other, for checking machine replies end to end on real
// harnesses without an account: `{ log: <file.jsonl>, bots?: [...], lanes:
// [{ ...lane, inbox?: [[item…]…], beforeFinish?: [[item…]…], toolResults?: { name: result } }] }`.
// Everything the app sends back (claims with its presence, progress, tool
// calls, messages, finishes) is appended to `log`.
const readMockBotLanes = (file) => {
  if (!file) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    console.warn('[durango mock] bot lanes file unreadable:', error?.message ?? error);
    return null;
  }
};

export const createMockDurangoClient = ({ dispatchDelayMs = 4_000, botLanesFile = process.env.DURANGO_MOCK_BOT_LANES } = {}) => {
  const remembered = [];
  const mockNotes = [
    {
      id: 'mock-note-roadmap',
      parentId: null,
      title: 'Roadmap',
      icon: '🗺️',
      kind: 'page',
      dailyDate: null,
      isFavorite: true,
      projectName: 'durango',
      tags: ['plan'],
      properties: { Status: 'Active' },
      excerpt: 'Quarterly priorities and architecture specs.',
      markdown: '## Priorities\n\n- Ship full Durango Notes support',
      revision: 1,
      children: [],
      ancestors: [],
      backlinks: [],
      linkedTasks: [],
      archivedAt: null,
      updatedAt: Date.now(),
      path: '/notes/mock-note-roadmap',
      url: `${DEFAULT_DURANGO_URL}/notes/mock-note-roadmap`,
    },
  ];
  const mockMovieCanvases = [
    {
      id: 'mock-canvas-launch-trailer',
      name: 'Launch Trailer',
      revision: 2,
      updatedAt: '2026-12-08T12:00:00.000Z',
      summary: { aspect: '16:9', fps: 30, shotCount: 2, clipCount: 1, audioClipCount: 0, duration: 8.5 },
      url: `${DEFAULT_DURANGO_URL}/studio/movie-editor/mock-canvas-launch-trailer`,
      project: {
        aspect: '16:9',
        fps: 30,
        shots: [
          { id: 'shot_intro', kind: 'video', name: 'Intro Hero', duration: 5.0, aspectRatio: '16:9' },
          { id: 'shot_card', kind: 'image', name: 'Logo Card', duration: 3.5, aspectRatio: '16:9' },
        ],
        clips: [{ id: 'clip_1', itemId: 'shot_intro', duration: 5.0, start: 0 }],
        audioClips: [],
        groups: [],
      },
      assets: [
        {
          itemId: 'shot_intro',
          kind: 'video',
          name: 'Intro Hero',
          src: 'https://cdn.durango.sh/mock/intro-hero.mp4',
          downloadable: true,
          downloadPath: '/api/v1/studio/movie/canvases/mock-canvas-launch-trailer/media/shot_intro',
          extension: '.mp4',
          suggestedFilename: 'shot_intro-intro-hero.mp4',
          duration: 5.0,
          aspectRatio: '16:9',
        },
        {
          itemId: 'shot_card',
          kind: 'image',
          name: 'Logo Card',
          src: 'https://cdn.durango.sh/mock/logo-card.png',
          downloadable: true,
          downloadPath: '/api/v1/studio/movie/canvases/mock-canvas-launch-trailer/media/shot_card',
          extension: '.png',
          suggestedFilename: 'shot_card-logo-card.png',
          duration: 3.5,
          aspectRatio: '16:9',
        },
      ],
    },
  ];
  const mockBots = readMockBotLanes(botLanesFile);
  const mockLanes = Array.isArray(mockBots?.lanes) ? [...mockBots.lanes] : [];
  const mockRunning = new Map(); // laneId -> its fixture (inbox to hand out)
  const mockLog = (entry) => {
    if (!mockBots?.log) return;
    try {
      appendFileSync(mockBots.log, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
    } catch {}
  };
  const machines = new Map();
  // One fake dispatch per process (DURANGO_MOCK=1): offered to the first
  // registered machine a few seconds after it starts polling.
  let mockDispatch = { offered: false, firstClaimAt: null };
  const reports = [];
  const waitFor = (ms, signal) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  return {
    mock: true,
    reports,
    async baseUrl() {
      return DEFAULT_DURANGO_URL;
    },
    async registerMachine(machine) {
      machines.set(machine.machineId, machine);
      return { ok: true };
    },
    async claimDispatch({ machineId, waitMs = DISPATCH_CLAIM_WAIT_MS, signal } = {}) {
      const machine = machines.get(machineId);
      if (!machine) {
        throw new DurangoError('api', 'Register this machine with POST /api/v1/code/machines first.', {
          status: 404,
          apiCode: 'machine_not_registered',
        });
      }
      mockDispatch.firstClaimAt ??= Date.now();
      const project = machine.projects?.[0] ?? null;
      if (!mockDispatch.offered && project) {
        const wait = Math.max(0, mockDispatch.firstClaimAt + dispatchDelayMs - Date.now());
        await waitFor(Math.min(wait, waitMs), signal);
        if (!signal?.aborted && Date.now() >= mockDispatch.firstClaimAt + dispatchDelayMs) {
          mockDispatch.offered = true;
          return {
            dispatch: normalizeDispatch({
              id: 'mock_dispatch_1',
              prompt: 'Look around this project and summarize what it does in three bullet points. Do not change any files.',
              project: { id: project.id, name: project.name, repoId: project.repoId ?? null },
              modelId: null,
              accessMode: 'ask',
              sourceChat: { threadId: 'mockchat01', messageId: 'm1', url: `${DEFAULT_DURANGO_URL}/c/mockchat01` },
              createdAt: new Date().toISOString(),
            }),
          };
        }
        return { dispatch: null };
      }
      await waitFor(Math.min(waitMs, 25_000), signal);
      return { dispatch: null };
    },
    async noticeDispatch() {
      return { ok: false };
    },
    async reportDispatch(dispatchId, report) {
      reports.push({ dispatchId, ...report });
      console.log(`[durango mock] dispatch ${dispatchId} → ${report?.status}${report?.error ? ` (${report.error})` : ''}`);
      return { ok: true };
    },
    // Without DURANGO_MOCK_BOT_LANES the claim just waits, like an idle Durango.
    // With it, the next fixture lane is offered once the previous one finished.
    async claimBotLane({ waitMs = DISPATCH_CLAIM_WAIT_MS, signal, ...body } = {}) {
      mockLog({ kind: 'claim', machine: body.machine ?? null, features: body.features ?? [] });
      if (mockLanes.length && mockRunning.size === 0) {
        const fixture = mockLanes.shift();
        const lane = normalizeBotLane(fixture);
        if (lane) {
          mockRunning.set(lane.laneId, { inbox: [...(fixture.inbox ?? [])], beforeFinish: [...(fixture.beforeFinish ?? [])], toolResults: fixture.toolResults ?? {} });
          mockLog({ kind: 'offered', laneId: lane.laneId, modelId: lane.modelId });
          return { lane };
        }
      }
      await waitFor(Math.min(clampInt(waitMs, 0, DISPATCH_CLAIM_WAIT_MS, DISPATCH_CLAIM_WAIT_MS), mockRunning.size ? 2_000 : 25_000), signal);
      return { lane: null };
    },
    async reportBotLaneProgress({ laneId, text, activeTool, takeInbox, beforeFinish } = {}) {
      const fixture = mockRunning.get(laneId);
      const inbox = fixture && takeInbox ? ((beforeFinish ? fixture.beforeFinish : fixture.inbox).shift() ?? []) : [];
      mockLog({ kind: 'progress', laneId, text, activeTool: activeTool ?? null, takeInbox: Boolean(takeInbox), beforeFinish: Boolean(beforeFinish), inbox });
      return { stop: false, inbox: normalizeBotInbox(inbox) };
    },
    async callBotLaneTool({ laneId, name, input, message } = {}) {
      const result = mockRunning.get(laneId)?.toolResults?.[str(name)];
      mockLog({ kind: 'tool', laneId, name, input, message: message ?? null, answered: result !== undefined });
      return { result: result ?? { ok: false, error: `Mock Durango has no bot tool ${str(name)}.` } };
    },
    async sendBotLaneMessage({ laneId, ...body } = {}) {
      reports.push({ laneId, message: true, ...body });
      mockLog({ kind: 'message', laneId, ...body });
      return { ok: true, stop: false };
    },
    async finishBotLane({ laneId, ...body } = {}) {
      reports.push({ laneId, ...body });
      mockRunning.delete(laneId);
      mockLog({ kind: 'finish', laneId, ...body });
      return { ok: true, stored: true };
    },
    async createBotLaneTask() {
      throw new DurangoError('api', 'Mock Durango has no bot tasks.');
    },
    async reportBotTask() {
      return { ok: false };
    },
    async noticeBotTask() {
      return { ok: false };
    },
    async reportBotThreadTurn() {
      return { ok: false };
    },
    async completeBotThreadCall(body = {}) {
      mockLog({ kind: 'threadCall', ...body });
      return { ok: true };
    },
    async noticeBotThreadTurn() {
      return { ok: false };
    },
    async chatUrl(chatId) {
      return MOCK_CHATS.find((chat) => chat.id === chatId)?.url ?? `${DEFAULT_DURANGO_URL}/chats`;
    },
    async listBots() {
      return {
        allowed: true,
        bots: Array.isArray(mockBots?.bots) ? mockBots.bots : [],
        projectOrder: [],
        modelChoices: mockBots?.modelChoices ?? null,
        modelCatalog: mockBots?.modelCatalog ?? null,
      };
    },
    async syncBotThreadRequests() {
      return { ok: true, answers: [] };
    },
    async answerBotThreadRequest() {
      return { ok: true, machineName: null, online: true };
    },
    async reorderBots({ projectOrder } = {}) {
      return { ok: true, ...(Array.isArray(projectOrder) ? { projectOrder } : {}) };
    },
    async setBotModel(_botId, model, reasoningEffort) {
      return {
        ...(model ? { model: str(model) } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      };
    },
    async renameBot(_botId, name) {
      return { name: str(name) };
    },
    async updateBot(_botId, { name } = {}) {
      return { ...(name !== undefined ? { name: str(name) } : {}) };
    },
    async setBotProjectPrimary() {
      return { ok: true };
    },
    async deleteBot() {
      return { ok: true };
    },
    async clearBot() {
      return { ok: true };
    },
    async botFileLinks() {
      return [];
    },
    async botRefs() {
      return { changes: {}, threads: {} };
    },
    async botThread(botId) {
      const bot = (Array.isArray(mockBots?.bots) ? mockBots.bots : []).find((item) => item?.id === botId) ?? null;
      return { bot, messages: [], live: [], hasMore: false };
    },
    async createBot() {
      throw new DurangoError('api', 'Mock Durango cannot create bots.');
    },
    async ensureProjectBot() {
      throw new DurangoError('api', 'Mock Durango has no project bots.');
    },
    async createProjectBot() {
      throw new DurangoError('api', 'Mock Durango has no project bots.');
    },
    async botProject() {
      return null;
    },
    async botProjectAction() {
      throw new DurangoError('api', 'Mock Durango has no project bots.');
    },
    async projectMemory() {
      return null;
    },
    async readProjectFile() {
      return null;
    },
    async uploadProjectFile() {
      throw new DurangoError('api', 'Mock Durango has no project files.');
    },
    async projectMemoryAction() {
      throw new DurangoError('api', 'Mock Durango has no project bots.');
    },
    supportsPendingBotAttachments() {
      return false;
    },
    async sendBotMessage() {
      return { seq: 0 };
    },
    async dismissBotAsk() {
      return { ok: true, dismissed: true, needsYou: false };
    },
    async updateBotMessageAttachment() {
      return { ok: true };
    },
    async importBots(payload) {
      const bots = Array.isArray(payload?.bots) ? payload.bots : [];
      return { ok: true, bots: bots.map((bot, index) => ({ localId: str(bot?.localId), botId: `mockbot${index}` })) };
    },
    async searchChats(q, { limit } = {}) {
      const query = str(q).trim().toLowerCase();
      const data = MOCK_CHATS.filter(
        (chat) => !query || chat.title.toLowerCase().includes(query) || chat.snippet.toLowerCase().includes(query)
      ).slice(0, clampInt(limit, 1, 50, 20));
      return { data: data.map(normalizeChat), nextCursor: null };
    },
    async readChat(chatId) {
      const id = str(chatId).trim();
      if (!MOCK_CHATS.some((chat) => chat.id === id)) {
        throw new DurangoError('api', `Chat ${id} was not found.`, { status: 404 });
      }
      const data = (MOCK_MESSAGES[id] ?? [
        { id: 'm1', role: 'user', content: 'Mock chat message.', createdAt: '2026-10-01T00:00:00.000Z' },
      ]).map(normalizeMessage);
      return { data, nextCursor: null, total: data.length };
    },
    async listConnectors() {
      return { connectors: [], authorization: 'Bearer dgo_mock' };
    },
    async recallMemory() {
      return {
        facts: [
          { id: 'f1', text: 'Prefers bun over npm and yarn.', kind: 'preference', source: 'chat' },
          { id: 'f2', text: 'futuremail deploys on Railway.', kind: 'fact', source: 'code' },
          ...remembered,
        ],
      };
    },
    async remember(fact) {
      const id = `mock-fact-${remembered.length + 1}`;
      remembered.push({ id, text: str(fact).trim(), kind: 'fact', source: 'code' });
      return { id };
    },
    async listNotes({ q } = {}) {
      const query = str(q).trim().toLowerCase();
      const notes = mockNotes.filter(
        (n) => !n.archivedAt && (!query || n.title.toLowerCase().includes(query) || n.markdown.toLowerCase().includes(query))
      );
      return { notes, archivedCount: mockNotes.filter((n) => n.archivedAt).length };
    },
    async getNote(noteId) {
      const found = mockNotes.find((n) => n.id === str(noteId).trim());
      if (!found) throw new DurangoError('api', 'Note not found.', { status: 404, apiCode: 'note_not_found' });
      return { note: found };
    },
    async getNoteByTitle(title) {
      const needle = str(title).trim().toLowerCase();
      const found = mockNotes.find((n) => !n.archivedAt && n.title.toLowerCase() === needle);
      if (!found) throw new DurangoError('api', `Note "${title}" not found.`, { status: 404, apiCode: 'note_not_found' });
      return { note: found };
    },
    async getDailyNote(date) {
      const d = !date || date === 'today' ? '2026-12-05' : String(date);
      let found = mockNotes.find((n) => n.kind === 'daily' && n.dailyDate === d);
      if (!found) {
        found = {
          id: `mock-daily-${d}`,
          parentId: null,
          title: `Daily ${d}`,
          icon: '📅',
          kind: 'daily',
          dailyDate: d,
          isFavorite: false,
          projectName: null,
          tags: [],
          properties: {},
          markdown: '## Focus\n\n## Notes\n\n## Log\n',
          revision: 1,
          children: [],
          ancestors: [],
          backlinks: [],
          linkedTasks: [],
          archivedAt: null,
          updatedAt: Date.now(),
          path: `/notes/mock-daily-${d}`,
          url: `${DEFAULT_DURANGO_URL}/notes/mock-daily-${d}`,
        };
        mockNotes.push(found);
      }
      return { note: found };
    },
    async createNote(payload = {}) {
      const id = `mock-note-${mockNotes.length + 1}`;
      const note = {
        id,
        parentId: payload.parentId ?? null,
        title: str(payload.title) || 'Untitled',
        icon: payload.icon ?? null,
        kind: 'page',
        dailyDate: null,
        isFavorite: Boolean(payload.isFavorite),
        projectName: payload.projectName ?? null,
        tags: Array.isArray(payload.tags) ? payload.tags : [],
        properties: payload.properties ?? {},
        markdown: str(payload.markdown),
        revision: 1,
        children: [],
        ancestors: [],
        backlinks: [],
        linkedTasks: [],
        archivedAt: null,
        updatedAt: Date.now(),
        path: `/notes/${id}`,
        url: `${DEFAULT_DURANGO_URL}/notes/${id}`,
      };
      mockNotes.push(note);
      return { note };
    },
    async updateNote(noteId, payload = {}) {
      const found = mockNotes.find((n) => n.id === str(noteId).trim());
      if (!found) throw new DurangoError('api', 'Note not found.', { status: 404, apiCode: 'note_not_found' });
      if (payload.title !== undefined) found.title = str(payload.title);
      if (payload.markdown !== undefined) found.markdown = str(payload.markdown);
      if (payload.sectionContent !== undefined) {
        found.markdown = `${found.markdown}\n\n${payload.sectionHeading ? `## ${payload.sectionHeading}\n\n` : ''}${payload.sectionContent}`.trim();
      }
      found.revision += 1;
      found.updatedAt = Date.now();
      return { note: found };
    },
    async appendDailyNote(payload = {}) {
      const { note } = await this.getDailyNote(payload.date);
      note.markdown = `${note.markdown}\n${payload.heading ? `## ${payload.heading}\n` : ''}${str(payload.content)}`.trim();
      note.revision += 1;
      note.updatedAt = Date.now();
      return { note };
    },
    async moveNote(noteId, payload = {}) {
      const found = mockNotes.find((n) => n.id === str(noteId).trim());
      if (!found) throw new DurangoError('api', 'Note not found.', { status: 404, apiCode: 'note_not_found' });
      found.parentId = payload.parentId ?? null;
      return { note: found };
    },
    async archiveNote(noteId, { permanent = false } = {}) {
      const idx = mockNotes.findIndex((n) => n.id === str(noteId).trim());
      if (idx === -1) throw new DurangoError('api', 'Note not found.', { status: 404, apiCode: 'note_not_found' });
      if (permanent) {
        const [removed] = mockNotes.splice(idx, 1);
        return { deleted: true, deletedId: removed.id };
      }
      mockNotes[idx].archivedAt = Date.now();
      return { archived: true, archivedIds: [mockNotes[idx].id] };
    },
    async restoreNote(noteId) {
      const found = mockNotes.find((n) => n.id === str(noteId).trim());
      if (!found) throw new DurangoError('api', 'Note not found.', { status: 404, apiCode: 'note_not_found' });
      found.archivedAt = null;
      return { note: found };
    },
    async linkNoteTask(noteId, taskId) {
      return { ok: true, noteId: str(noteId), taskId: str(taskId) };
    },
    async unlinkNoteTask(noteId, taskId) {
      return { ok: true, noteId: str(noteId), taskId: str(taskId) };
    },
    async importNotes(payload = {}) {
      const items = Array.isArray(payload.items) ? payload.items : [];
      const createdNotes = items.map((item, i) => ({
        id: `mock-imported-${i + 1}`,
        externalId: item.externalId ?? null,
        title: str(item.title) || 'Untitled',
        status: 'created',
      }));
      return { created: createdNotes.length, updated: 0, notes: createdNotes };
    },
    async listMovieCanvases() {
      return {
        canvases: mockMovieCanvases.map((canvas) => ({
          id: canvas.id,
          name: canvas.name,
          revision: canvas.revision,
          updatedAt: canvas.updatedAt,
          summary: canvas.summary,
          url: canvas.url,
        })),
      };
    },
    async getMovieCanvas(canvasId = 'latest') {
      const id = str(canvasId).trim() || 'latest';
      const found = id === 'latest' ? mockMovieCanvases[0] : mockMovieCanvases.find((c) => c.id === id);
      if (!found) throw new DurangoError('api', `Movie canvas "${id}" was not found.`, { status: 404, apiCode: 'canvas_not_found' });
      return { canvas: structuredClone(found) };
    },
    async createMovieCanvas({ name, aspect = '16:9', fps = 30 } = {}) {
      const id = `mock-canvas-${mockMovieCanvases.length + 1}`;
      const canvas = {
        id,
        name: str(name).trim() || 'Untitled Movie',
        revision: 1,
        updatedAt: new Date().toISOString(),
        summary: { aspect, fps, shotCount: 0, clipCount: 0, audioClipCount: 0, duration: 0 },
        url: `${DEFAULT_DURANGO_URL}/studio/movie-editor/${id}`,
        project: { aspect, fps, shots: [], clips: [], audioClips: [], groups: [] },
        assets: [],
      };
      mockMovieCanvases.unshift(canvas);
      return { canvas: structuredClone(canvas) };
    },
    async patchMovieCanvas(canvasId, { name, ops, expectedRevision } = {}) {
      const id = str(canvasId).trim() || 'latest';
      const found = id === 'latest' ? mockMovieCanvases[0] : mockMovieCanvases.find((c) => c.id === id);
      if (!found) throw new DurangoError('api', `Movie canvas "${id}" was not found.`, { status: 404, apiCode: 'canvas_not_found' });
      if (expectedRevision !== undefined && expectedRevision !== found.revision) {
        throw new DurangoError('api', `Revision conflict: expected ${expectedRevision}, actual ${found.revision}.`, {
          status: 409,
          apiCode: 'revision_conflict',
        });
      }
      if (typeof name === 'string' && name.trim()) found.name = name.trim();
      const appliedOps = Array.isArray(ops) ? ops.length : 0;
      found.revision += 1;
      found.updatedAt = new Date().toISOString();
      return { canvas: structuredClone(found), appliedOps };
    },
    async deleteMovieCanvas(canvasId) {
      const id = str(canvasId).trim();
      const idx = mockMovieCanvases.findIndex((c) => c.id === id);
      if (idx === -1) throw new DurangoError('api', `Movie canvas "${id}" was not found.`, { status: 404, apiCode: 'canvas_not_found' });
      mockMovieCanvases.splice(idx, 1);
      return { deleted: true, id };
    },
    async downloadMovieCanvasMedia(downloadPath, destFilePath) {
      await mkdir(path.dirname(destFilePath), { recursive: true });
      const payload = Buffer.from(`mock-media:${str(downloadPath)}`);
      await writeFile(destFilePath, payload);
      return { path: destFilePath, bytes: payload.length, contentType: 'application/octet-stream' };
    },
    async publishMovieCanvasRender(canvasId, { filePath, name, place = 'board', filename, expectedRevision } = {}) {
      const id = str(canvasId).trim() || 'latest';
      const found = id === 'latest' ? mockMovieCanvases[0] : mockMovieCanvases.find((c) => c.id === id);
      if (!found) throw new DurangoError('api', `Movie canvas "${id}" was not found.`, { status: 404, apiCode: 'canvas_not_found' });
      if (expectedRevision !== undefined && expectedRevision !== found.revision) {
        throw new DurangoError('api', `Revision conflict: expected ${expectedRevision}, actual ${found.revision}.`, {
          status: 409,
          apiCode: 'revision_conflict',
        });
      }
      const fileInfo = await stat(filePath);
      if (!fileInfo.isFile() || fileInfo.size <= 0) {
        throw new DurangoError('api', `Render file "${filePath}" must be a non-empty file.`);
      }
      const shotId = `shot_render_${found.revision + 1}`;
      const shotName = str(name).trim() || path.basename(filename || filePath, path.extname(filename || filePath));
      const shot = { id: shotId, kind: 'video', name: shotName, duration: 10, aspectRatio: found.project.aspect || '16:9' };
      found.project.shots.push(shot);
      let clipId = null;
      if (place === 'cut_end' || place === 'replace_cut') {
        clipId = `clip_render_${found.revision + 1}`;
        const clip = { id: clipId, itemId: shotId, duration: 10 };
        if (place === 'replace_cut') found.project.clips = [clip];
        else found.project.clips.push(clip);
      }
      found.revision += 1;
      found.updatedAt = new Date().toISOString();
      return {
        ok: true,
        canvasId: found.id,
        revision: found.revision,
        shot,
        clipId,
        uploadId: `upload_${shotId}`,
        mediaUrl: `${DEFAULT_DURANGO_URL}/api/v1/studio/movie/canvases/${found.id}/media/${shotId}`,
        url: found.url,
        duration: 10,
        width: 1920,
        height: 1080,
        aspectRatio: '16:9',
        hasAudio: true,
      };
    },
  };
};
