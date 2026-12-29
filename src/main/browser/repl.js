// Sandboxed, persistent per-owner JS REPL (`browser_repl`) for browser automation.
// Executes agent scripts inside an isolated child worker process (`repl-worker.cjs`)
// with a hardened `node:vm` realm and narrow JSON-RPC over IPC. Every browser
// operation is routed through the injected `runTool` callback in the main process
// so read-only mode, Take Over / Revoke, URL/upload boundaries, and secret-ref
// resolution + redaction are enforced centrally and never bypassed by the worker.

import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownerKeyFor } from './policy.js';
import { matchesQueryClauses, parseQueryClauses } from './snapshot.js';
import { redactSecrets } from '../secret-requests.js';

export const DEFAULT_BROWSER_REPL_TIMEOUT_MS = 30_000;
export const MIN_BROWSER_REPL_TIMEOUT_MS = 500;
export const MAX_BROWSER_REPL_TIMEOUT_MS = 120_000;

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
const WORKER_READY_TIMEOUT_MS = 5_000;
const MAX_LOGS_PER_CALL = 200;
const MAX_LOG_LINE_CHARS = 2_000;
const MAX_VALUE_CHARS = 16_000;
const MAX_SLEEP_MS = MAX_BROWSER_REPL_TIMEOUT_MS;

const ALLOWED_TOOLS = new Set([
  'browser_status',
  'browser_open',
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_scroll',
  'browser_hover',
  'browser_drag',
  'browser_upload',
  'browser_fill',
  'browser_type',
  'browser_press',
  'browser_select',
  'browser_evaluate',
  'browser_console',
  'browser_network',
  'browser_clipboard',
  'browser_api',
  'browser_parallel',
  'browser_wait_for',
  'browser_dialog',
  'browser_resize',
  'browser_close',
]);

const STRING_RETURN_TOOLS = new Set([
  'browser_status',
  'browser_console',
  'browser_resize',
  'browser_close',
]);

const TEXT_AND_REFS_TOOLS = new Set([
  'browser_navigate',
  'browser_click',
  'browser_drag',
  'browser_fill',
  'browser_type',
  'browser_select',
  'browser_press',
  'browser_dialog',
]);

const CAMEL_TO_SNAKE = Object.freeze({
  newTab: 'new_tab',
  submitRef: 'submit_ref',
  submitQuery: 'submit_query',
  interactiveOnly: 'interactive_only',
  maxChars: 'max_chars',
  maxLines: 'max_lines',
  waitUntil: 'wait_until',
  timeoutMs: 'timeout_ms',
  intoView: 'into_view',
  textGone: 'text_gone',
  urlIncludes: 'url_includes',
  failedOnly: 'failed_only',
  jsonOnly: 'json_only',
  requestId: 'request_id',
  includeBody: 'include_body',
  allPages: 'all_pages',
  autoCsrf: 'auto_csrf',
  dryRun: 'dry_run',
  readOnly: 'read_only',
  toolName: 'tool_name',
  allowImages: 'allow_images',
  snapshotMode: 'snapshot_mode',
  matchText: 'match_text',
  matchUrl: 'match_url',
  matchQuery: 'match_query',
  promptText: 'prompt_text',
  includeUserTabs: 'include_user_tabs',
  captureClipboard: 'capture_clipboard',
  fromRef: 'from_ref',
  fromQuery: 'from_query',
  fromRole: 'from_role',
  fromName: 'from_name',
  fromNth: 'from_nth',
  fromWithin: 'from_within',
  fromStrict: 'from_strict',
  fromX: 'from_x',
  fromY: 'from_y',
  toRef: 'to_ref',
  toQuery: 'to_query',
  toRole: 'to_role',
  toName: 'to_name',
  toNth: 'to_nth',
  toWithin: 'to_within',
  toStrict: 'to_strict',
  toX: 'to_x',
  toY: 'to_y',
});

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'slider',
  'spinbutton',
  'treeitem',
  'textarea',
  'select',
  'input',
  'summary',
  'disclosuretriangle',
  'colorwell',
  'date',
  'datetime',
  'time',
]);

const clampTimeout = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_BROWSER_REPL_TIMEOUT_MS;
  return Math.min(MAX_BROWSER_REPL_TIMEOUT_MS, Math.max(MIN_BROWSER_REPL_TIMEOUT_MS, Math.round(num)));
};

const abortableSleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const duration = Math.min(MAX_SLEEP_MS, Math.max(0, Number(ms) || 0));
    if (signal?.aborted) {
      const err = new Error(signal.reason?.message || 'browser_repl cancelled.');
      err.code = signal.reason?.code || 'ABORTED';
      reject(err);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error(signal.reason?.message || 'browser_repl cancelled.');
      err.code = signal.reason?.code || 'ABORTED';
      reject(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, duration);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * Parses `[ref=eN]` lines from a browser accessibility outline into structured
 * `{ ref, role, name, line }` objects so scripts can locate elements cleanly.
 */
export const parseSnapshotRefs = (text) => {
  if (typeof text !== 'string' || !text) return [];
  const refs = [];
  const lines = text.split('\n');
  for (const rawLine of lines) {
    const refMatch = /\[ref=(e\d+)\]/.exec(rawLine);
    if (!refMatch) continue;
    const trimmed = rawLine.trim();
    const roleNameMatch = /^-\s+([^\s"[]+)(?:\s+("(?:[^"\\]|\\.)*"))?/.exec(trimmed);
    const role = roleNameMatch ? roleNameMatch[1] : '';
    let name = '';
    if (roleNameMatch && roleNameMatch[2]) {
      try {
        name = JSON.parse(roleNameMatch[2]);
      } catch {
        name = roleNameMatch[2].slice(1, -1);
      }
    }
    refs.push({
      ref: refMatch[1],
      role,
      name,
      line: trimmed,
    });
  }
  return refs;
};

/**
 * Extracts the opened or reused tab id (`tN` or `cN`) from a `browser_open` reply.
 */
export const extractOpenedTabId = (text) => {
  if (typeof text !== 'string' || !text) return null;
  const opened = /Opened (?:Chrome )?tab ([tc]\d+)\b/i.exec(text);
  if (opened) return opened[1];
  const reused = /reused your (?:Chrome )?tab ([tc]\d+)\b/i.exec(text);
  if (reused) return reused[1];
  const header = /^Tab ([tc]\d+)\b/m.exec(text);
  if (header) return header[1];
  return null;
};

const extractNewlyOpenedTabId = (text) => {
  if (typeof text !== 'string' || !text) return null;
  const opened = /\bOpened (?:Chrome )?tab ([tc]\d+)\b/i.exec(text);
  return opened ? opened[1] : null;
};

const extractClosedTabId = (text) => {
  if (typeof text !== 'string' || !text) return null;
  const closed = /\bClosed tab ([tc]\d+)\b/i.exec(text);
  return closed ? closed[1] : null;
};

const MAX_RETURNED_IMAGES = 4;

const extractReturnedImages = (value, capturedImages) => {
  const images = [];
  const seenImageIds = new Set();
  const seenObjects = new WeakSet();

  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return node;
    if (seenObjects.has(node)) return node;
    seenObjects.add(node);

    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }

    if (typeof node.__browserReplImageId === 'string') {
      const id = node.__browserReplImageId;
      const stored = capturedImages?.get(id);
      if (stored && !seenImageIds.has(id) && images.length < MAX_RETURNED_IMAGES) {
        seenImageIds.add(id);
        images.push(stored);
      }
      return {
        mimeType: stored?.mimeType || node.mimeType || 'image/jpeg',
        attached: Boolean(stored && seenImageIds.has(id)),
      };
    }

    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = walk(v);
    }
    return out;
  };

  return { cleanedValue: walk(value), images };
};

const coerceQueryMatcher = (query) => {
  if (query === undefined || query === null || query === '') return null;
  if (typeof query === 'object' && query.__regex === true && typeof query.source === 'string') {
    try {
      const re = new RegExp(query.source, typeof query.flags === 'string' ? query.flags : '');
      return (candidate) => {
        re.lastIndex = 0;
        return re.test(String(candidate ?? ''));
      };
    } catch {
      return null;
    }
  }
  const clauses = parseQueryClauses(String(query));
  if (clauses.length === 0) return null;
  return (candidate) => matchesQueryClauses(candidate, clauses);
};

const filterSnapshotResult = (text, refs, { interactiveOnly = false, query = undefined } = {}) => {
  const matcher = coerceQueryMatcher(query);
  if (!interactiveOnly && !matcher) return { text, refs };

  const filteredRefs = refs.filter((item) => {
    if (interactiveOnly && !INTERACTIVE_ROLES.has(String(item.role || '').toLowerCase())) {
      return false;
    }
    if (matcher) {
      return (
        matcher(item.line) ||
        matcher(item.name) ||
        matcher(item.role) ||
        matcher(item.ref)
      );
    }
    return true;
  });

  const allowedRefIds = new Set(filteredRefs.map((item) => item.ref));
  const rawLines = String(text ?? '').split('\n');
  const headerLines = [];
  const bodyLines = [];
  let inBody = false;

  for (const line of rawLines) {
    if (!inBody && /^\s*-\s+/.test(line)) {
      inBody = true;
    }
    if (!inBody) {
      headerLines.push(line);
      continue;
    }
    const refMatch = /\[ref=(e\d+)\]/.exec(line);
    if (refMatch) {
      if (allowedRefIds.has(refMatch[1])) bodyLines.push(line);
    } else if (!interactiveOnly && matcher && matcher(line)) {
      bodyLines.push(line);
    }
  }

  if (bodyLines.length === 0) {
    bodyLines.push('- (no matching elements)');
  }
  const filteredText = [...headerLines, ...bodyLines].join('\n');
  return { text: filteredText, refs: filteredRefs };
};

const normalizeToolArgs = (rawArgs) => {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return {};
  const out = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    if (value === undefined) continue;
    const mapped = CAMEL_TO_SNAKE[key];
    if (mapped) {
      if (rawArgs[mapped] === undefined) {
        out[mapped] = value;
      }
    } else {
      out[key] = value;
    }
  }
  // If `query` came across IPC as a serialized RegExp descriptor, convert to its
  // source string before forwarding to `runTool`, while preserving the original
  // descriptor separately for host-side filtering.
  if (out.query && typeof out.query === 'object' && out.query.__regex === true) {
    out.query = String(out.query.source ?? '');
  }
  return out;
};

const parseEvaluateResult = (text) => {
  if (text === 'undefined') return undefined;
  if (typeof text !== 'string') return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

// ---- Worker process staging & spawning --------------------------------------

const resolvedWorkerPaths = new Map(); // cacheKey -> Promise<string>

const resolveWorkerPath = async (explicitWorkerSource = null, explicitUserDataDir = null) => {
  const resolvedSource =
    typeof explicitWorkerSource === 'function' ? await explicitWorkerSource() : explicitWorkerSource;
  const sourceStr =
    typeof resolvedSource === 'string' && resolvedSource ? resolvedSource : null;
  const dirKey = typeof explicitUserDataDir === 'string' && explicitUserDataDir ? explicitUserDataDir : '';
  const srcHash = sourceStr
    ? crypto.createHash('sha256').update(sourceStr).digest('hex').slice(0, 16)
    : 'default';
  const cacheKey = `${dirKey}:${srcHash}`;
  if (resolvedWorkerPaths.has(cacheKey)) return resolvedWorkerPaths.get(cacheKey);

  const pending = (async () => {
    let electronUserDataDir = null;
    let appPath = null;
    try {
      const electron = await import('electron');
      appPath = electron?.app?.getAppPath?.() ?? null;
      electronUserDataDir = electron?.app?.getPath?.('userData') ?? null;
    } catch {
      // Plain Node environment
    }

    if (!sourceStr) {
      try {
        const sibling = path.join(path.dirname(fileURLToPath(import.meta.url)), 'repl-worker.cjs');
        if (existsSync(sibling)) return sibling;
      } catch {
        // ignore URL resolution edge cases in bundled builds
      }
      if (appPath) {
        const devCandidate = path.join(appPath, 'src', 'main', 'browser', 'repl-worker.cjs');
        if (existsSync(devCandidate)) return devCandidate;
      }
    }

    const baseDir =
      (typeof explicitUserDataDir === 'string' && explicitUserDataDir) ||
      electronUserDataDir ||
      path.join(os.tmpdir(), 'durango-browser-worker');
    await fs.mkdir(baseDir, { recursive: true });
    const targetPath = path.join(baseDir, 'durango-browser-repl-worker.cjs');
    let source = sourceStr;
    if (!source) {
      const mod = await import('./repl-worker.cjs');
      source = (mod.default ?? mod).getWorkerSource();
    }
    let existing = null;
    try {
      existing = await fs.readFile(targetPath, 'utf8');
    } catch {
      // file does not exist yet
    }
    if (existing !== source) {
      await fs.writeFile(targetPath, source, { encoding: 'utf8', mode: 0o600 });
    }
    return targetPath;
  })().catch((err) => {
    resolvedWorkerPaths.delete(cacheKey);
    throw err;
  });

  resolvedWorkerPaths.set(cacheKey, pending);
  return pending;
};

const spawnDefaultBrowserReplWorker = async (workerSource = null, userDataDir = null) => {
  const workerPath = await resolveWorkerPath(workerSource, userDataDir);
  const child = fork(workerPath, [], {
    execArgv: [],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      NODE_NO_WARNINGS: '1',
    },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });

  await new Promise((resolve, reject) => {
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('message', onReadyMsg);
      child.off('error', onErr);
      child.off('exit', onExit);
      if (err) {
        try {
          if (child.exitCode === null) child.kill('SIGKILL');
        } catch {
          // ignore
        }
        reject(err);
      } else {
        resolve();
      }
    };
    const timer = setTimeout(() => {
      done(new Error('browser_repl worker did not start in time.'));
    }, WORKER_READY_TIMEOUT_MS);
    timer.unref?.();

    const onReadyMsg = (msg) => {
      if (msg && msg.type === 'ready') done(null);
    };
    const onErr = (error) =>
      done(new Error(`Could not start browser_repl worker: ${error?.message ?? error}`));
    const onExit = (code, sig) =>
      done(
        new Error(
          `browser_repl worker exited during startup (code=${code ?? 'null'}, signal=${sig ?? 'null'}).`
        )
      );

    child.on('message', onReadyMsg);
    child.on('error', onErr);
    child.on('exit', onExit);
  });

  return {
    send(msg) {
      if (child.connected && child.exitCode === null) {
        child.send(msg);
      }
    },
    onMessage(handler) {
      child.on('message', handler);
      return () => child.off('message', handler);
    },
    onExit(handler) {
      child.on('exit', handler);
      return () => child.off('exit', handler);
    },
    kill(sig = 'SIGKILL') {
      try {
        if (child.exitCode === null) child.kill(sig);
      } catch {
        // ignore
      }
    },
    isAlive() {
      return child.exitCode === null && child.connected;
    },
  };
};

// ---- Main Browser REPL Manager ----------------------------------------------

/**
 * Creates a manager for persistent per-owner `browser_repl` sessions backed
 * by isolated child worker processes.
 *
 * @param {object} [options]
 * @param {(name: string, args: object, callerContext: object) => Promise<{ ok: boolean, text: string, images?: Array }>} options.runTool
 * @param {string|null} [options.workerSource]   Optional `?raw` worker script source for bundled builds
 * @param {string|null} [options.userDataDir]    Optional directory for staging the worker script
 * @param {number} [options.idleTimeoutMs]       Idle cleanup timeout (default 10 minutes)
 * @param {Function|null} [options.createWorker] Optional worker factory override for tests
 */
export const createBrowserReplManager = ({
  runTool,
  workerSource = null,
  userDataDir = null,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  createWorker = null,
} = {}) => {
  const sessions = new Map(); // ownerKey -> session

  const clearIdleTimer = (session) => {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
  };

  const disposeSession = (ownerKey) => {
    const session = sessions.get(ownerKey);
    if (!session) return false;
    clearIdleTimer(session);
    for (const call of [...session.activeCalls.values()]) {
      const err = new Error('browser_repl session was disposed.');
      err.code = 'DISPOSED';
      call.abortController.abort(err);
    }
    session.activeCalls.clear();
    session.killWorker();
    sessions.delete(ownerKey);
    return true;
  };

  const scheduleIdleCleanup = (session) => {
    clearIdleTimer(session);
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
    session.idleTimer = setTimeout(() => {
      if (session.activeCalls.size === 0 && sessions.get(session.ownerKey) === session) {
        disposeSession(session.ownerKey);
      }
    }, idleTimeoutMs);
    session.idleTimer.unref?.();
  };

  const createSession = (ownerKey, threadId = '') => {
    const session = {
      ownerKey,
      threadId: String(threadId ?? ''),
      activeCalls: new Map(), // callId -> call
      runChain: Promise.resolve(),
      worker: null,
      workerListenersCleanup: null,
      idleTimer: null,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };

    const killWorker = () => {
      const cleanup = session.workerListenersCleanup;
      session.workerListenersCleanup = null;
      if (cleanup) {
        try {
          cleanup();
        } catch {
          // ignore
        }
      }
      const w = session.worker;
      session.worker = null;
      if (w) {
        try {
          w.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    };

    const assertActive = (call) => {
      if (!call || !session.activeCalls.has(call.callId)) {
        const err = new Error('browser/page SDK can only be called during an active browser_repl invocation.');
        err.code = 'NO_ACTIVE_CALL';
        throw err;
      }
      if (call.signal.aborted) {
        const err = new Error(call.signal.reason?.message || 'browser_repl call aborted.');
        err.code = call.signal.reason?.code || 'ABORTED';
        throw err;
      }
    };

    const dispatchRpc = async (call, method, payload) => {
      assertActive(call);

      if (method === 'sleep') {
        const ms = payload && typeof payload === 'object' ? payload.ms : 0;
        await abortableSleep(ms, call.signal);
        assertActive(call);
        return undefined;
      }

      if (method !== 'run_tool') {
        throw new Error(`Unknown browser_repl RPC method: "${method}".`);
      }

      if (typeof runTool !== 'function') {
        throw new Error('browser_repl is not configured with a runTool handler.');
      }

      const toolName = String(payload?.tool ?? '');
      if (!ALLOWED_TOOLS.has(toolName)) {
        throw new Error(`Disallowed or unknown browser tool: "${toolName}".`);
      }

      const rawArgs = payload?.args && typeof payload.args === 'object' ? payload.args : {};
      const canonicalArgs = normalizeToolArgs(rawArgs);
      // Synthesized scripts cannot opt into screenshot inference.
      if (toolName === 'browser_click') delete canonicalArgs.spatial_model;

      const rawResult = await runTool(toolName, canonicalArgs, {
        ...call.callerContext,
        signal: call.signal,
      });
      assertActive(call);
      call.toolCalls += 1;

      // Scrub secrets BEFORE anything is forwarded back to the worker process.
      const scrubbedResult = redactSecrets(rawResult);
      const text = typeof scrubbedResult?.text === 'string' ? scrubbedResult.text : '';

      if (scrubbedResult?.ok === false) {
        const err = new Error(text || `${toolName} failed.`);
        err.code = 'TOOL_ERROR';
        throw err;
      }

      if (toolName === 'browser_close') {
        const closedId = extractClosedTabId(text);
        if (closedId) call.openedTabs.delete(closedId);
      }

      if (STRING_RETURN_TOOLS.has(toolName)) {
        return text;
      }

      if (toolName === 'browser_network') {
        const data = scrubbedResult?.data && typeof scrubbedResult.data === 'object' ? scrubbedResult.data : null;
        const entries = Array.isArray(data?.entries)
          ? data.entries.map((entry) => {
              const mapped = {
                requestId: entry.requestId ?? '',
                method: entry.method ?? 'GET',
                url: entry.url ?? '',
                status: entry.status ?? null,
                statusText: entry.statusText ?? '',
                type: entry.type ?? '',
                mimeType: entry.mimeType ?? '',
                ok: entry.ok ?? null,
                failed: entry.failed === true,
                ...(entry.errorText ? { errorText: entry.errorText } : {}),
                hasJsonBody: entry.hasJsonBody === true,
                hasTextBody: entry.hasTextBody === true,
                ...(entry.jsonShape ? { shape: entry.jsonShape, jsonShape: entry.jsonShape } : {}),
                ...(entry.byteLength !== undefined ? { byteLength: entry.byteLength } : {}),
                ...(entry.slice ? { slice: entry.slice } : {}),
                ...(entry.pathFound !== undefined ? { pathFound: entry.pathFound } : {}),
                ...(entry.bodyUnavailableReason ? { bodyUnavailableReason: entry.bodyUnavailableReason } : {}),
                ...(entry.bodyUnavailableDetail ? { bodyUnavailableDetail: entry.bodyUnavailableDetail } : {}),
              };
              if (entry.jsonBody !== undefined) {
                mapped.json = entry.jsonBody;
                mapped.body = entry.jsonBody;
              } else if (typeof entry.textBody === 'string') {
                mapped.textBody = entry.textBody;
                mapped.body = entry.textBody;
              }
              return mapped;
            })
          : [];
        const out = {
          text,
          mode: data?.mode || 'list',
          entries,
          totalCount: data?.totalCount ?? entries.length,
          matchedCount: data?.matchedCount ?? entries.length,
        };
        if (entries.length === 1) {
          if (entries[0].json !== undefined) {
            out.json = entries[0].json;
            out.body = entries[0].body;
          } else if (typeof entries[0].textBody === 'string') {
            out.textBody = entries[0].textBody;
            out.body = entries[0].textBody;
          } else if (entries[0].bodyUnavailableReason) {
            out.bodyUnavailableReason = entries[0].bodyUnavailableReason;
            if (entries[0].bodyUnavailableDetail) {
              out.bodyUnavailableDetail = entries[0].bodyUnavailableDetail;
            }
          }
        }
        return out;
      }

      if (toolName === 'browser_clipboard') {
        const data = scrubbedResult?.data && typeof scrubbedResult.data === 'object' ? scrubbedResult.data : null;
        return {
          text: typeof data?.text === 'string' ? data.text : '',
          summary: text,
          captured: data?.captured === true,
          ...(data?.armed === true ? { armed: true } : {}),
          ...(data?.cleared === true ? { cleared: true } : {}),
          ...(data?.json !== undefined ? { json: data.json } : {}),
          isJson: data?.isJson === true,
          mimeType: data?.mimeType ?? null,
          source: data?.source ?? null,
          ts: data?.ts ?? null,
          byteLength: data?.byteLength ?? 0,
          truncated: data?.truncated === true,
          ...(data?.slice ? { slice: data.slice } : {}),
          ...(data?.pathFound !== undefined ? { pathFound: data.pathFound } : {}),
        };
      }

      if (toolName === 'browser_api') {
        const data = scrubbedResult?.data && typeof scrubbedResult.data === 'object' ? scrubbedResult.data : null;
        return {
          text,
          ok: scrubbedResult?.ok !== false,
          ...(data ? data : {}),
          ...(data?.json !== undefined ? { body: data.json } : {}),
        };
      }

      if (toolName === 'browser_parallel') {
        const data = scrubbedResult?.data && typeof scrubbedResult.data === 'object' ? scrubbedResult.data : null;
        return {
          text,
          ok: scrubbedResult?.ok !== false,
          ...(data ? data : {}),
        };
      }

      if (toolName === 'browser_open') {
        const newlyOpenedId = extractNewlyOpenedTabId(text);
        if (newlyOpenedId) call.openedTabs.add(newlyOpenedId);
        const tabId = extractOpenedTabId(text);
        const refs = parseSnapshotRefs(text);
        return { tabId, text, refs };
      }

      if (toolName === 'browser_snapshot') {
        const nextCursor = scrubbedResult?.data?.nextCursor;
        const continuation = nextCursor ? { nextCursor } : {};
        if (rawArgs.mode === 'text') {
          const hasImage = Array.isArray(scrubbedResult?.images) && scrubbedResult.images.length > 0;
          if (hasImage) {
            const lastImg = scrubbedResult.images[scrubbedResult.images.length - 1];
            if (lastImg && typeof lastImg.data === 'string' && lastImg.data) {
              const imageId = `img_${call.nextImageId++}`;
              const mimeType = lastImg.mimeType || 'image/jpeg';
              call.capturedImages.set(imageId, { data: lastImg.data, mimeType });
              return { ...continuation, text, refs: [], image: { __browserReplImageId: imageId, mimeType } };
            }
          }
          return { ...continuation, text, refs: [] };
        }
        const parsedRefs = parseSnapshotRefs(text);
        const interactiveOnly =
          rawArgs.interactiveOnly === true || rawArgs.interactive_only === true;
        const query = rawArgs.query;
        // String queries have already been applied to the full tree. Reapplying
        // them line-by-line drops controls with a matching sibling cell, as well
        // as the continuation marker. Regex queries are REPL-only.
        const filtered = typeof query === 'object' && query?.__regex
          ? filterSnapshotResult(text, parsedRefs, { interactiveOnly, query })
          : { text, refs: interactiveOnly ? parsedRefs.filter((r) => INTERACTIVE_ROLES.has(r.role.toLowerCase())) : parsedRefs };
        const hasImage = Array.isArray(scrubbedResult?.images) && scrubbedResult.images.length > 0;
        if (hasImage) {
          const lastImg = scrubbedResult.images[scrubbedResult.images.length - 1];
          if (lastImg && typeof lastImg.data === 'string' && lastImg.data) {
            const imageId = `img_${call.nextImageId++}`;
            const mimeType = lastImg.mimeType || 'image/jpeg';
            call.capturedImages.set(imageId, {
              data: lastImg.data,
              mimeType,
            });
            return {
              ...continuation,
              text: filtered.text,
              refs: filtered.refs,
              image: {
                __browserReplImageId: imageId,
                mimeType,
              },
            };
          }
        }
        return { ...continuation, text: filtered.text, refs: filtered.refs };
      }

      if (TEXT_AND_REFS_TOOLS.has(toolName)) {
        const out = { text, refs: parseSnapshotRefs(text) };
        if (toolName === 'browser_click' && scrubbedResult?.data?.clipboard) {
          out.clipboard = scrubbedResult.data.clipboard;
        }
        return out;
      }

      if (toolName === 'browser_evaluate') {
        return parseEvaluateResult(text);
      }

      // browser_hover, browser_scroll, browser_upload, browser_wait_for
      return { text };
    };

    const ensureWorker = async () => {
      if (session.worker && session.worker.isAlive()) return session.worker;
      killWorker();
      const worker = createWorker
        ? await createWorker()
        : await spawnDefaultBrowserReplWorker(workerSource, userDataDir);
      session.worker = worker;

      const offMsg = worker.onMessage((msg) => {
        if (!msg || typeof msg !== 'object') return;
        const call = session.activeCalls.get(msg.callId);

        if (msg.type === 'log') {
          if (!call || call.logs.length >= MAX_LOGS_PER_CALL) return;
          // Scrub secrets BEFORE truncating so a truncated secret prefix cannot escape redaction.
          const scrubbed = redactSecrets(String(msg.message ?? ''));
          const message =
            scrubbed.length > MAX_LOG_LINE_CHARS
              ? `${scrubbed.slice(0, MAX_LOG_LINE_CHARS - 1)}…`
              : scrubbed;
          call.logs.push({ level: String(msg.level || 'log'), message });
          return;
        }

        if (msg.type === 'rpc') {
          if (!call) {
            worker.send({
              type: 'rpc-result',
              callId: msg.callId,
              rpcId: msg.rpcId,
              ok: false,
              error: 'browser/page SDK can only be called during an active browser_repl invocation.',
              errorCode: 'NO_ACTIVE_CALL',
            });
            return;
          }
          call.inFlightRpcs += 1;
          let payload = {};
          try {
            payload = JSON.parse(msg.payloadJson || '{}');
          } catch {
            payload = {};
          }
          void Promise.resolve()
            .then(() => dispatchRpc(call, msg.method, payload))
            .then(
              (result) => {
                call.inFlightRpcs = Math.max(0, call.inFlightRpcs - 1);
                if (!session.activeCalls.has(call.callId) || !worker.isAlive()) return;
                const safeResult = redactSecrets(result);
                worker.send({
                  type: 'rpc-result',
                  callId: msg.callId,
                  rpcId: msg.rpcId,
                  ok: true,
                  valueJson: safeResult === undefined ? '' : JSON.stringify(safeResult),
                });
              },
              (error) => {
                call.inFlightRpcs = Math.max(0, call.inFlightRpcs - 1);
                if (!session.activeCalls.has(call.callId) || !worker.isAlive()) return;
                const safeErr = redactSecrets(String(error?.message ?? error));
                worker.send({
                  type: 'rpc-result',
                  callId: msg.callId,
                  rpcId: msg.rpcId,
                  ok: false,
                  error: safeErr,
                  errorCode: error?.code ? String(error.code) : undefined,
                });
              }
            );
          return;
        }

        if (msg.type === 'result') {
          if (!call || !call.resolveWorkerResult) return;
          const finish = call.resolveWorkerResult;
          call.resolveWorkerResult = null;
          finish(msg);
        }
      });

      const offExit = worker.onExit((code, sig) => {
        if (session.worker === worker) {
          session.worker = null;
          session.workerListenersCleanup = null;
        }
        for (const call of [...session.activeCalls.values()]) {
          if (call.resolveWorkerResult) {
            const finish = call.resolveWorkerResult;
            call.resolveWorkerResult = null;
            finish({
              type: 'result',
              callId: call.callId,
              ok: false,
              error: call.signal.aborted
                ? call.signal.reason?.message || 'browser_repl aborted.'
                : `browser_repl worker exited unexpectedly (code=${code ?? 'null'}, signal=${sig ?? 'null'}).`,
              errorCode: call.signal.aborted
                ? call.signal.reason?.code || 'ABORTED'
                : 'WORKER_EXITED',
            });
          }
        }
      });

      session.workerListenersCleanup = () => {
        offMsg?.();
        offExit?.();
      };
      return worker;
    };

    session.ensureWorker = ensureWorker;
    session.killWorker = killWorker;
    sessions.set(ownerKey, session);
    return session;
  };

  const getOrCreateSession = (ownerKey, threadId) => {
    const existing = sessions.get(ownerKey);
    if (existing) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    return createSession(ownerKey, threadId);
  };

  const waitForQueueTurn = (session, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error('browser_repl cancelled.');
        err.code = 'ABORTED';
        reject(err);
        return;
      }
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const err = new Error('browser_repl cancelled.');
        err.code = 'ABORTED';
        reject(err);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      const prev = session.runChain;
      let releaseTurn;
      const myTurnDone = new Promise((r) => {
        releaseTurn = r;
      });
      session.runChain = prev.then(
        () => myTurnDone,
        () => myTurnDone
      );

      prev.then(
        () => {
          if (signal) signal.removeEventListener('abort', onAbort);
          if (settled) {
            releaseTurn();
            return;
          }
          settled = true;
          resolve(releaseTurn);
        },
        () => {
          if (signal) signal.removeEventListener('abort', onAbort);
          if (settled) {
            releaseTurn();
            return;
          }
          settled = true;
          resolve(releaseTurn);
        }
      );
    });

  const formatLogs = (logs) =>
    logs
      .map((entry) => (entry.level === 'log' ? entry.message : `[${entry.level}] ${entry.message}`))
      .join('\n');

  const run = async (
    { code, tab, reset = false, timeout_ms, timeoutMs } = {},
    callerContext = {},
    { signal } = {}
  ) => {
    const ownerKey = ownerKeyFor(callerContext) || 'default';
    const threadId = callerContext?.threadId ?? '';
    let session = getOrCreateSession(ownerKey, threadId);
    let releaseTurn;
    try {
      releaseTurn = await waitForQueueTurn(session, signal);
    } catch (err) {
      return {
        ok: false,
        text: redactSecrets(`Error: ${err?.message ?? String(err)}`),
      };
    }

    // If the session was disposed while queued, re-bind cleanly.
    if (sessions.get(ownerKey) !== session) {
      releaseTurn();
      session = getOrCreateSession(ownerKey, threadId);
      try {
        releaseTurn = await waitForQueueTurn(session, signal);
      } catch (err) {
        return {
          ok: false,
          text: redactSecrets(`Error: ${err?.message ?? String(err)}`),
        };
      }
    }

    clearIdleTimer(session);
    if (reset === true) {
      session.killWorker();
    }
    session.lastUsedAt = Date.now();

    const clampedTimeout = clampTimeout(timeout_ms ?? timeoutMs);
    const callId = crypto.randomUUID();
    const abortController = new AbortController();
    let forceKilledWorker = false;

    const abortWith = (message, codeName, { killWorkerNow = false } = {}) => {
      if (!abortController.signal.aborted) {
        const err = new Error(message);
        err.code = codeName;
        abortController.abort(err);
      }
      if (killWorkerNow) {
        forceKilledWorker = true;
        session.killWorker();
      }
    };

    const onExternalAbort = () =>
      abortWith(
        signal?.reason?.message || 'browser_repl cancelled.',
        signal?.reason?.code || 'ABORTED',
        { killWorkerNow: true }
      );
    if (signal?.aborted) {
      onExternalAbort();
    } else if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timeoutTimer = setTimeout(() => {
      abortWith(`browser_repl timed out after ${clampedTimeout}ms.`, 'REPL_TIMEOUT', {
        killWorkerNow: true,
      });
    }, clampedTimeout);
    timeoutTimer.unref?.();

    const call = {
      callId,
      callerContext,
      abortController,
      signal: abortController.signal,
      logs: [],
      capturedImages: new Map(),
      nextImageId: 1,
      openedTabs: new Set(),
      toolCalls: 0,
      inFlightRpcs: 0,
      resolveWorkerResult: null,
    };
    session.activeCalls.set(callId, call);

    try {
      const worker = await session.ensureWorker();
      if (call.signal.aborted) {
        throw call.signal.reason || new Error('browser_repl aborted.');
      }

      const workerOutcome = await new Promise((resolve) => {
        call.resolveWorkerResult = resolve;
        const onAbort = () => {
          if (call.resolveWorkerResult) {
            const finish = call.resolveWorkerResult;
            call.resolveWorkerResult = null;
            finish({
              type: 'result',
              callId,
              ok: false,
              error: call.signal.reason?.message || 'browser_repl aborted.',
              errorCode: call.signal.reason?.code || 'ABORTED',
            });
          }
        };
        if (call.signal.aborted) {
          onAbort();
          return;
        }
        call.signal.addEventListener('abort', onAbort, { once: true });
        worker.send({
          type: 'run',
          callId,
          code: String(code ?? ''),
          tab: typeof tab === 'string' && tab.trim() ? tab.trim() : undefined,
          timeoutMs: clampedTimeout,
        });
      });

      if (!workerOutcome?.ok) {
        const err = new Error(workerOutcome?.error || 'browser_repl failed.');
        if (workerOutcome?.errorCode) err.code = workerOutcome.errorCode;
        throw err;
      }

      const rawValue =
        workerOutcome.hasValue && workerOutcome.valueJson
          ? JSON.parse(workerOutcome.valueJson)
          : undefined;
      const { cleanedValue, images: returnedImages } = extractReturnedImages(rawValue, call.capturedImages);
      // Scrub secrets BEFORE truncating rendered output so partial secrets cannot escape.
      const value = redactSecrets(cleanedValue);

      const parts = [];
      if (call.logs.length > 0) {
        parts.push(formatLogs(call.logs));
      }
      if (value !== undefined) {
        let rendered = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
        rendered = redactSecrets(rendered);
        if (rendered.length > MAX_VALUE_CHARS) {
          rendered = `${rendered.slice(0, MAX_VALUE_CHARS - 1)}… (truncated)`;
        }
        parts.push(rendered);
      } else if (parts.length === 0) {
        parts.push(
          call.toolCalls > 0
            ? `Completed (${call.toolCalls} browser call${call.toolCalls === 1 ? '' : 's'}).`
            : 'Completed (undefined).'
        );
      }

      const result = {
        ok: true,
        text: parts.join('\n\n'),
        ...(returnedImages.length > 0 ? { images: returnedImages } : {}),
      };
      return redactSecrets(result);
    } catch (error) {
      let errMsg = redactSecrets(error?.message ?? String(error));
      if (
        /^(?:ReferenceError:\s*)?(document|window|navigator|location|localStorage|sessionStorage) is not defined\b/.test(
          errMsg
        ) &&
        !/page\.evaluate/.test(errMsg)
      ) {
        const cleaned = errMsg.replace(/^ReferenceError:\s*/, '');
        errMsg = `ReferenceError: ${cleaned} (browser_repl runs in an isolated sandbox outside the page DOM — wrap DOM/window access in \`await page.evaluate(() => ...)\`.)`;
      }
      const parts = [];
      if (call.logs.length > 0) {
        parts.push(formatLogs(call.logs));
      }
      const isTimeout = error?.code === 'REPL_TIMEOUT';
      const hasErrorPrefix = /^(?:[A-Z][A-Za-z]*Error): /.test(errMsg);
      parts.push(isTimeout || hasErrorPrefix ? errMsg : `Error: ${errMsg}`);

      // Clean up any tabs newly opened during this failed invocation so failed
      // scripts do not leak orphan browser tabs.
      if (call.openedTabs.size > 0 && typeof runTool === 'function') {
        const closedTabs = [];
        const stillOpenTabs = [];
        for (const openedTabId of [...call.openedTabs]) {
          let closeTimer = null;
          try {
            const closeRes = await Promise.race([
              runTool('browser_close', { tab: openedTabId }, call.callerContext),
              new Promise((resolve) => {
                closeTimer = setTimeout(() => resolve({ ok: false }), 3_000);
                closeTimer.unref?.();
              }),
            ]);
            if (closeRes?.ok !== false) {
              closedTabs.push(openedTabId);
              call.openedTabs.delete(openedTabId);
            } else {
              stillOpenTabs.push(openedTabId);
            }
          } catch {
            stillOpenTabs.push(openedTabId);
          } finally {
            if (closeTimer) clearTimeout(closeTimer);
          }
        }
        if (closedTabs.length > 0 && session.worker?.isAlive?.()) {
          try {
            session.worker.send({ type: 'tabs-closed', tabIds: closedTabs });
          } catch {}
        }
        if (closedTabs.length > 0) {
          parts.push(
            `(Closed tab${closedTabs.length === 1 ? '' : 's'} opened before the error: ${closedTabs.join(', ')}.)`
          );
        }
        if (stillOpenTabs.length > 0) {
          parts.push(
            `(Tab${stillOpenTabs.length === 1 ? '' : 's'} opened before the error remain${stillOpenTabs.length === 1 ? 's' : ''} open: ${stillOpenTabs.join(', ')}; close with browser_close.)`
          );
        }
      }

      const result = {
        ok: false,
        text: parts.join('\n\n'),
      };
      return redactSecrets(result);
    } finally {
      clearTimeout(timeoutTimer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
      if (!abortController.signal.aborted) {
        const endErr = new Error('browser_repl invocation ended.');
        endErr.code = 'CALL_ENDED';
        abortController.abort(endErr);
      }
      if (forceKilledWorker || call.inFlightRpcs > 0) {
        session.killWorker();
      }
      session.activeCalls.delete(callId);
      session.lastUsedAt = Date.now();
      if (sessions.get(ownerKey) === session) {
        scheduleIdleCleanup(session);
      }
      releaseTurn();
    }
  };

  const disposeForThread = (threadId) => {
    const id = String(threadId ?? '');
    if (!id) return 0;
    let removed = 0;
    for (const [key, session] of [...sessions.entries()]) {
      if (key === id || key.startsWith(`${id}:`) || session.threadId === id) {
        if (disposeSession(key)) removed += 1;
      }
    }
    return removed;
  };

  const disposeAll = () => {
    for (const key of [...sessions.keys()]) {
      disposeSession(key);
    }
  };

  const disposeForOwner = (callerContext) => {
    const key = ownerKeyFor(callerContext);
    return key ? disposeSession(key) : false;
  };

  return {
    run,
    disposeForOwner,
    disposeForThread,
    disposeAll,
    get activeSessionCount() {
      return sessions.size;
    },
  };
};
