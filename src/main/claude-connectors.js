// ---------------------------------------------------------------------------
// Remote MCP / claude.ai connector readiness for Claude Agent SDK sessions
// (shared by regular Durango Code threads in claude-driver.js and bot replies
// in bot-replies.js).
//
// When a Claude Code process starts (including --resume after idle eviction,
// restart, or settings change), claude.ai connectors (Gmail, Calendar, Drive,
// Docs...) connect asynchronously and only appear in mcpServerStatus() after
// ~1-1.7s. Because Claude Code does not hold streaming-input sessions' first
// message for them, pushing a user turn immediately on a resumed session causes
// Claude Code to emit a deferred_tools_delta / mcp_instructions_delta telling
// the model those connectors "have disconnected" and their tools were removed.
//
// Pure Node (no Electron imports) so both desktop drivers and unit tests use
// the exact same code.
// ---------------------------------------------------------------------------

import { readJsonSync, writeJsonAtomic } from './lib/fs-json.js';
import { trimmedString as str } from './lib/strings.js';

/** The longest a resumed session waits for its remote connectors before its first message. */
export const CLAUDE_CONNECTOR_WAIT_MS = 10_000;
/** Shorter wait budget for brand-new (non-resumed) thread sessions. */
export const CLAUDE_FRESH_CONNECTOR_WAIT_MS = 4_000;
export const CLAUDE_CONNECTOR_POLL_MS = 150;
export const CLAUDE_CONNECTORS_MAX = 40;
const REMOTE_MCP_TYPES = new Set(['http', 'sse', 'claudeai-proxy']);

/**
 * Standing 2-line system prompt hint for regular Claude threads (matches the
 * compact tip style of CLAUDE_USER_ACTION_TIP / CLAUDE_SECRET_TIP).
 */
export const CLAUDE_CONNECTORS_TIP = [
  '# Remote connectors (Durango Code)',
  'When a Claude session reports a claude.ai connector (such as Gmail, Calendar, or Drive) as removed or disconnected right after startup or resume, it is usually still reconnecting — call ToolSearch for its tools and retry before telling the user it is disconnected.',
].join('\n');

export const isClaudeAiConnector = (status) =>
  status?.scope === 'claudeai' ||
  /^claude\.ai /.test(str(status?.name)) ||
  str(status?.config?.type) === 'claudeai-proxy';

/**
 * Remote MCP servers (claude.ai connectors, http/sse servers): they connect over
 * the network when a process starts. Local (stdio) servers aren't waited for:
 * they're listed as connecting from the start and some take many seconds.
 */
export const isRemoteMcpServer = (status) =>
  isClaudeAiConnector(status) || REMOTE_MCP_TYPES.has(str(status?.config?.type));

const sanitizeConnectorNames = (names, max = CLAUDE_CONNECTORS_MAX) =>
  Array.isArray(names)
    ? [...new Set(names.filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim()))]
        .sort()
        .slice(0, max)
    : [];

/** The names of the connected remote MCP servers in a mcpServerStatus() list (excluding on-demand servers loaded via load_tools). Pure. */
export const connectedConnectorsOf = (statuses, { exclude = null, claudeAiOnly = false } = {}) => {
  const skip = exclude instanceof Set ? exclude : Array.isArray(exclude) ? new Set(exclude) : null;
  return Array.isArray(statuses)
    ? [
        ...new Set(
          statuses
            .filter(
              (status) =>
                status?.status === 'connected' &&
                (claudeAiOnly ? isClaudeAiConnector(status) : isRemoteMcpServer(status)) &&
                (!skip || !skip.has(str(status?.name)))
            )
            .map((status) => str(status.name))
            .filter(Boolean)
        ),
      ]
        .sort()
        .slice(0, CLAUDE_CONNECTORS_MAX)
    : [];
};

export const abortableSleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

/**
 * `promise`'s value, or `fallback` after `ms` or once `signal` aborts (a status
 * call to a process that died never answers).
 */
export const within = async (promise, ms, fallback, signal = null) => {
  let timer;
  let onAbort;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback), Math.max(0, ms));
        if (signal) {
          onAbort = () => resolve(fallback);
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
};

/** Raw mcpServerStatus() array of a running query, or null (no answer within timeoutMs, an older SDK). */
export const readMcpServerStatuses = async (query, { timeoutMs = 1_000, signal = null } = {}) => {
  if (typeof query?.mcpServerStatus !== 'function') return null;
  try {
    const statuses = await within(Promise.resolve(query.mcpServerStatus()), timeoutMs, null, signal);
    return Array.isArray(statuses) ? statuses : null;
  } catch {
    return null;
  }
};

/** The connected remote MCP servers of a running query, or null (no answer within a second, an older SDK). */
export const readConnectors = async (query, { exclude = null, timeoutMs = 1_000, signal = null } = {}) => {
  const statuses = await readMcpServerStatuses(query, { timeoutMs, signal });
  return statuses ? connectedConnectorsOf(statuses, { exclude }) : null;
};

/**
 * Waits until each named server is listed by query.mcpServerStatus() and no
 * longer connecting (connected, failed, needs sign-in…), or `timeoutMs` passes.
 * → { waitedMs, missing, aborted }: `missing` are the names not connected when
 * it stopped, from the last status it read. Nothing read at all (an older SDK
 * without mcpServerStatus, a first call that fails or never answers) ends the
 * wait with nothing known missing. A read that doesn't answer in time (at
 * least `pollMs`), or fails, after one answered ends it with what the last
 * answer said. `signal` ends it at once (`aborted`).
 */
export const waitForConnectors = async ({
  query,
  names,
  timeoutMs = CLAUDE_CONNECTOR_WAIT_MS,
  pollMs = CLAUDE_CONNECTOR_POLL_MS,
  signal,
  now = () => Date.now(),
  sleep = abortableSleep,
}) => {
  const wanted = Array.isArray(names) ? names.filter(Boolean) : [];
  if (signal?.aborted) return { waitedMs: 0, missing: [], aborted: true };
  if (!wanted.length || typeof query?.mcpServerStatus !== 'function') return { waitedMs: 0, missing: [], aborted: false };
  const started = now();
  const elapsed = () => now() - started;
  let byName = null; // the last status read
  for (;;) {
    if (signal?.aborted) return { waitedMs: elapsed(), missing: [], aborted: true };
    // Each read gets at least one poll's time to answer, so the last one (at
    // the limit) isn't cut off by the call's own latency.
    let statuses = null;
    try {
      statuses = await within(
        Promise.resolve(query.mcpServerStatus()),
        Math.max(pollMs, timeoutMs - elapsed()),
        null,
        signal
      );
    } catch {}
    if (signal?.aborted) return { waitedMs: elapsed(), missing: [], aborted: true };
    if (!Array.isArray(statuses)) {
      if (!byName) return { waitedMs: elapsed(), missing: [], aborted: false };
      break;
    }
    byName = new Map(statuses.map((status) => [str(status?.name), str(status?.status)]));
    const unsettled = wanted.filter((name) => !byName.has(name) || byName.get(name) === 'pending');
    if (!unsettled.length || elapsed() >= timeoutMs) break;
    await sleep(Math.min(pollMs, Math.max(0, timeoutMs - elapsed())), signal);
  }
  return { waitedMs: elapsed(), missing: wanted.filter((name) => byName.get(name) !== 'connected'), aborted: false };
};

/** For a turn whose connectors weren't up when it started (waitForConnectors' `missing`). Pure. */
export const connectorsStillConnectingNote = (missing, { context = 'reply' } = {}) => {
  if (!Array.isArray(missing) || !missing.length) return '';
  if (context === 'session') {
    return `(Connectors not connected yet as this session starts: ${missing.join(', ')}. They reconnect when a Claude Code session restarts and usually come back within seconds, so their tools may be listed as removed or their servers as disconnected for now. Before telling the user one is unavailable, call ToolSearch for its tools, which waits for servers that are still connecting, and try again.)`;
  }
  return `(Connectors not connected yet as this reply starts: ${missing.join(', ')}. They connect again at the start of every reply and usually come back within seconds, so their tools may be listed as removed or their servers as disconnected for now. Before you tell the person one is unavailable, call ToolSearch for its tools, which waits for servers that are still connecting, and try again.)`;
};

const listsEqual = (a, b) =>
  Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => item === b[index]);

/**
 * Tracks remote MCP servers observed on Claude thread sessions so cold starts
 * (idle eviction, app restart, model/effort switch) know which connectors to
 * wait for before sending the first user prompt:
 * - Account-wide claude.ai connectors are shared across all threads and
 *   persisted to `getFilePath()` (when provided), surviving app restarts.
 * - Non-claude.ai remote HTTP/SSE MCP servers (e.g. project `.mcp.json`) are
 *   tracked per thread in memory (bounded LRU).
 */
export const createClaudeConnectorStore = ({
  getFilePath = null,
  maxThreads = 200,
  maxConnectors = CLAUDE_CONNECTORS_MAX,
} = {}) => {
  const otherRemoteByThread = new Map(); // threadId -> string[]
  let claudeAi = null;
  let diskLoaded = false;
  let writeChain = Promise.resolve();

  const resolveFilePath = () => {
    if (typeof getFilePath !== 'function') return null;
    try {
      const resolved = getFilePath();
      return typeof resolved === 'string' && resolved.trim() ? resolved.trim() : null;
    } catch {
      return null;
    }
  };

  const ensureDiskLoaded = () => {
    if (diskLoaded) return;
    diskLoaded = true;
    const filePath = resolveFilePath();
    if (!filePath) return;
    const data = readJsonSync(filePath, null);
    if (Array.isArray(data?.claudeAi)) {
      claudeAi = sanitizeConnectorNames(data.claudeAi, maxConnectors);
    }
  };

  const persistClaudeAi = (names) => {
    const filePath = resolveFilePath();
    if (!filePath) return;
    const payload = { version: 1, claudeAi: names };
    writeChain = writeChain
      .then(() => writeJsonAtomic(filePath, payload))
      .catch(() => {});
  };

  return {
    expectedFor(threadId) {
      ensureDiskLoaded();
      const perThread = threadId ? otherRemoteByThread.get(threadId) ?? [] : [];
      const combined = [...(claudeAi ?? []), ...perThread];
      return sanitizeConnectorNames(combined, maxConnectors);
    },

    record(threadId, statuses, { exclude = null } = {}) {
      if (!Array.isArray(statuses)) return;
      ensureDiskLoaded();
      const nextClaudeAi = connectedConnectorsOf(statuses, { exclude, claudeAiOnly: true }).slice(0, maxConnectors);
      const claudeAiSet = new Set(nextClaudeAi);
      const allRemote = connectedConnectorsOf(statuses, { exclude }).slice(0, maxConnectors);
      const nextOther = allRemote.filter((name) => !claudeAiSet.has(name));

      if (threadId) {
        otherRemoteByThread.delete(threadId);
        if (nextOther.length > 0) {
          otherRemoteByThread.set(threadId, nextOther);
          while (otherRemoteByThread.size > Math.max(1, maxThreads)) {
            otherRemoteByThread.delete(otherRemoteByThread.keys().next().value);
          }
        }
      }

      if (claudeAi === null || !listsEqual(claudeAi, nextClaudeAi)) {
        claudeAi = nextClaudeAi;
        persistClaudeAi(nextClaudeAi);
      }
    },

    flush() {
      return writeChain;
    },

    reset() {
      otherRemoteByThread.clear();
      claudeAi = null;
      diskLoaded = false;
      writeChain = Promise.resolve();
    },
  };
};
